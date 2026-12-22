// "Ask before agents use a new site" mode: settings, saved answers, the question window and the checks.
// The rules are in playwriter/src/site-approval.ts.
import {
  getCommandKind,
  getSite,
  getSiteDecision,
  type SiteApprovals,
  type SiteQuestion,
} from 'playwriter/src/site-approval'

const SETTING_KEY = 'playwriterAskBeforeNewSite'
const APPROVALS_KEY = 'playwriterSiteApprovals'
const QUESTION_PAGE_PATH = 'src/approval.html'
// Shorter than the default execute timeout (10 s), so the agent reads the reason, not a timeout.
const ACTION_WAIT_MS = 8000
// A tab that received an agent action this recently is in use. See checkTabCommand.
const IN_USE_MS = 30000

/** `moved`: the tab closed or left the site, so the question no longer applies. */
export type ApprovalAnswer = 'tab' | 'chrome' | 'deny' | 'dismiss' | 'moved'

let enabled = false
let approvals: SiteApprovals = { sites: {}, tabs: {} }
let listTabsOnce = false
/** Sites allowed once for a tab that does not exist yet (Target.createTarget with a URL). */
const newTabSites = new Set<string>()
const lastActions = new Map<number, number>()

// Every check waits for this, so a restarted service worker never runs a command too early.
const loaded = Promise.all([chrome.storage.local.get(SETTING_KEY), chrome.storage.session.get(APPROVALS_KEY)]).then(
  ([settings, session]) => {
    enabled = settings[SETTING_KEY] === true
    approvals = session[APPROVALS_KEY] ?? approvals
  },
)

export async function isAskingBeforeNewSite(): Promise<boolean> {
  await loaded
  return enabled
}

export async function setAskBeforeNewSite(value: boolean): Promise<void> {
  await loaded
  enabled = value
  await chrome.storage.local.set({ [SETTING_KEY]: value })
}

async function saveApprovals(): Promise<void> {
  await chrome.storage.session.set({ [APPROVALS_KEY]: approvals })
}

/** Call this only for a user action, such as an icon click, or after the user allowed the site. */
export async function approveSiteInTab(options: { tabId: number; url: string | undefined }): Promise<void> {
  await loaded
  const site = getSite(options.url)
  const tabSites = approvals.tabs[options.tabId] ?? []
  if (!site || tabSites.includes(site)) return
  approvals.tabs[options.tabId] = [...tabSites, site]
  await saveApprovals()
}

export async function forgetTabApprovals(tabId: number): Promise<void> {
  await loaded
  lastActions.delete(tabId)
  if (!approvals.tabs[tabId]) return
  delete approvals.tabs[tabId]
  await saveApprovals()
}

/** Forgets every answer, so the next action asks again. */
export async function forgetSiteAnswers(): Promise<void> {
  await loaded
  approvals = { sites: {}, tabs: {} }
  listTabsOnce = false
  newTabSites.clear()
  await saveApprovals()
}

async function getTabSite(tabId: number): Promise<string | null> {
  return getSite((await chrome.tabs.get(tabId).catch(() => undefined))?.url)
}

// ---- Question window ----

type OpenQuestion = { question: SiteQuestion; windowId?: number; answer: (answer: ApprovalAnswer) => void }
const openQuestions = new Map<string, OpenQuestion>()
const pendingAnswers = new Map<string, Promise<ApprovalAnswer>>()
// One window at a time, like system permission prompts.
let windowQueue: Promise<unknown> = Promise.resolve()

async function showQuestionWindow(question: SiteQuestion): Promise<ApprovalAnswer> {
  const id = crypto.randomUUID()
  const answered = new Promise<ApprovalAnswer>((resolve) => {
    openQuestions.set(id, { question, answer: resolve })
  })
  // The page sets its height to fit its text
  const size = { width: 340, height: 380 }
  const opener = await chrome.windows.getLastFocused().catch(() => undefined)
  const position =
    opener?.left === undefined || opener.top === undefined || opener.width === undefined
      ? {}
      : { left: Math.round(opener.left + (opener.width - size.width) / 2), top: opener.top + 80 }
  try {
    const url = `${QUESTION_PAGE_PATH}#${id}`
    const created = await chrome.windows.create({ url, type: 'popup', focused: true, ...size, ...position })
    const open = openQuestions.get(id)
    if (open) open.windowId = created?.id
    return await answered
  } finally {
    const windowId = openQuestions.get(id)?.windowId
    openQuestions.delete(id)
    if (windowId !== undefined) void chrome.windows.remove(windowId).catch(() => {})
  }
}

function ask(question: SiteQuestion): Promise<ApprovalAnswer> {
  const key = JSON.stringify(question)
  const pending = pendingAnswers.get(key)
  if (pending) return pending
  const answer = windowQueue
    .then(async (): Promise<ApprovalAnswer> => {
      // An earlier window can have answered this question
      if (question.action !== 'listTabs') {
        const decision = getSiteDecision({ approvals, ...question })
        if (decision) return decision === 'allow' ? 'chrome' : 'deny'
      }
      // The tab can close or leave the site while another window is open
      if (question.action === 'use' && question.tabId !== undefined && (await getTabSite(question.tabId)) !== question.site) return 'moved'
      const result = await showQuestionWindow(question)
      await saveAnswer(question, result)
      return result
    })
    .finally(() => {
      pendingAnswers.delete(key)
    })
  pendingAnswers.set(key, answer)
  windowQueue = answer.catch(() => {})
  return answer
}

async function saveAnswer(question: SiteQuestion, answer: ApprovalAnswer): Promise<void> {
  if (question.action === 'listTabs') {
    listTabsOnce = answer === 'tab'
    if (answer === 'chrome') approvals.listTabs = 'allow'
    if (answer === 'deny') approvals.listTabs = 'deny'
    return saveApprovals()
  }
  const { site, tabId } = question
  if (answer === 'chrome') approvals.sites[site] = 'allow'
  if (answer === 'deny') approvals.sites[site] = 'deny'
  if (answer === 'tab' && tabId === undefined) newTabSites.add(site)
  if (answer === 'tab' && tabId !== undefined) approvals.tabs[tabId] = [...(approvals.tabs[tabId] ?? []), site]
  await saveApprovals()
}

/** Brings a waiting question to the front. Returns false when no question waits. */
export async function focusQuestion(): Promise<boolean> {
  const windowId = [...openQuestions.values()].find((open) => open.windowId !== undefined)?.windowId
  if (windowId === undefined) return false
  await chrome.windows.update(windowId, { focused: true })
  return true
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const open of openQuestions.values()) {
    if (open.windowId === windowId) open.answer('dismiss')
  }
})

// A question about a tab ends when the tab closes or leaves the site
function endQuestionsForTab(tabId: number, url?: string): void {
  for (const { question, answer } of openQuestions.values()) {
    if (question.action === 'listTabs' || question.tabId !== tabId) continue
    if (url === undefined || (question.action === 'use' && getSite(url) !== question.site)) answer('moved')
  }
}
chrome.tabs.onRemoved.addListener((tabId) => endQuestionsForTab(tabId))
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url) endQuestionsForTab(tabId, change.url)
})

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Content scripts can also send messages. Only the question page can answer.
  if (!sender.url?.startsWith(chrome.runtime.getURL(QUESTION_PAGE_PATH))) return false
  const open = openQuestions.get(message.id)
  if (message.action === 'approvalQuestion') {
    sendResponse(open?.question)
    return false
  }
  if (message.action === 'approvalAnswer' && ['tab', 'chrome', 'deny'].includes(message.answer)) {
    open?.answer(message.answer)
  }
  return false
})

// ---- Checks ----

const deniedMessage = (target: string) =>
  `The user did not allow agents to use ${target}. Do not try again unless the user asks you to. ` +
  'The user can forget this answer in the Playwriter icon menu.'
const dismissedMessage = (target: string) =>
  `The user closed the question and did not allow agents to use ${target}. Do not try again unless the user asks you to.`
const waitingMessage = (target: string) =>
  `Chrome is asking the user to allow agents to use ${target}. Tell the user to answer the Playwriter window, then try again.`

/** Resolves with the answer, or throws after ACTION_WAIT_MS. The window stays open, so a later retry works. */
async function askForAction(question: SiteQuestion, target: string): Promise<ApprovalAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<'waiting'>((resolve) => {
    timer = setTimeout(() => resolve('waiting'), ACTION_WAIT_MS)
  })
  const answer = await Promise.race([ask(question), waited])
  clearTimeout(timer)
  if (answer === 'waiting') throw new Error(waitingMessage(target))
  return answer
}

function requireAllowed(answer: ApprovalAnswer, target: string): void {
  if (answer === 'moved') throw new Error(`The tab closed or left ${target} before the user answered.`)
  if (answer === 'deny') throw new Error(deniedMessage(target))
  if (answer === 'dismiss') throw new Error(dismissedMessage(target))
}

/**
 * Checks an action that names its URL, before Chrome loads the URL. `use` is a tab that shows the
 * URL already (attachTab, closeTab), `open` loads it, `data` uses it without a tab.
 */
export async function requireSite(options: {
  url: string | undefined
  tabId?: number
  action?: 'open' | 'use' | 'data'
}): Promise<void> {
  const { url, tabId, action = 'open' } = options
  const site = getSite(url)
  if (!(await isAskingBeforeNewSite()) || !site) return
  const decision = getSiteDecision({ approvals, site, tabId })
  if (decision === 'allow') return
  if (decision === 'deny') throw new Error(deniedMessage(site))
  if (tabId === undefined && newTabSites.delete(site)) return
  requireAllowed(await askForAction({ action, site, tabId }, site), site)
  newTabSites.delete(site)
}

export async function requireTabList(): Promise<void> {
  if (!(await isAskingBeforeNewSite())) return
  const target = 'the list of open tabs'
  if (approvals.listTabs === 'deny') throw new Error(deniedMessage(target))
  if (!approvals.listTabs && !listTabsOnce) requireAllowed(await askForAction({ action: 'listTabs' }, target), target)
  listTabsOnce = false
}

/**
 * A new session connects: releases a tab on a site that the user did not allow, before the relay
 * shows it. The setup commands of the new session would wait for the answer, and the connection
 * would time out. If a question about the tab waits, the tab connects again after an approval.
 */
export async function releaseTabForNewSession(options: {
  tabId: number
  release: (tabId: number) => Promise<void>
  reconnect: () => Promise<void>
}): Promise<boolean> {
  const { tabId, release, reconnect } = options
  if (!(await isAskingBeforeNewSite())) return false
  const site = await getTabSite(tabId)
  if (!site || getSiteDecision({ approvals, site, tabId }) === 'allow') return false
  const question: SiteQuestion = { action: 'use', site, tabId }
  void pendingAnswers.get(JSON.stringify(question))?.then((answer) => {
    if (answer === 'tab' || answer === 'chrome') return reconnect()
  })
  await release(tabId)
  return true
}

function isInUse(tabId: number | undefined): boolean {
  return tabId !== undefined && Date.now() - (lastActions.get(tabId) ?? 0) < IN_USE_MS
}

/**
 * Checks a command for a connected tab against the site that the tab shows now. This covers links,
 * redirects and popups, which page code can start. Agent actions ask the user. Setup commands ask
 * only when an agent used the tab or its opener recently: this is the case after a link click. Else
 * nobody asked for the site, for example an advertising popup or a tab that the user moved to
 * another site, so `release` disconnects the tab without a question.
 */
export async function checkTabCommand(options: {
  tabId: number
  method: string
  release: (tabId: number) => Promise<void>
  waitForRelease: (tabId: number) => Promise<void> | null
}): Promise<void> {
  const { tabId, method, release, waitForRelease } = options
  if (!(await isAskingBeforeNewSite())) return
  const kind = getCommandKind(method)
  if (kind === 'free') return
  if (kind === 'action') lastActions.set(tabId, Date.now())
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  const site = getSite(tab?.url)
  if (!site) return
  const decision = getSiteDecision({ approvals, site, tabId })
  if (decision === 'allow') return
  const refuse = async (message: string): Promise<never> => {
    await release(tabId)
    throw new Error(message)
  }
  if (decision === 'deny') return refuse(deniedMessage(site))
  const question: SiteQuestion = { action: 'use', site, tabId }
  const asked = pendingAnswers.has(JSON.stringify(question))
  if (kind === 'setup' && !asked && !isInUse(tabId) && !isInUse(tab?.openerTabId)) {
    return refuse(
      `Playwriter released this tab: it shows ${site}, which the user did not allow yet. ` +
        `To use ${site}, open its URL with page.goto(), and Chrome asks the user.`,
    )
  }
  // Setup commands wait for the answer, so the page works after an approval. Actions time out with a reason.
  // A release ends the wait: Playwright sends some commands to all tabs and waits for every reply.
  const released = waitForRelease(tabId)?.then(() => 'released' as const)
  if (!released) throw new Error('Playwriter released this tab.')
  const answer = await (kind === 'setup' ? Promise.race([ask(question), released]) : askForAction(question, site))
  if (answer === 'released') throw new Error('Playwriter released this tab.')
  if (answer === 'deny') return refuse(deniedMessage(site))
  if (answer === 'dismiss') return refuse(dismissedMessage(site))
  // The tab can move to another site while the window is open
  return checkTabCommand(options)
}
