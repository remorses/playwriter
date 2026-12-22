// "Ask before agents use a new site" mode: settings, saved decisions and the approval window.
// The rules are in playwriter/src/site-approval.ts.
import { getSite, getSiteDecision, type SiteApprovals } from 'playwriter/src/site-approval'

const SETTING_KEY = 'playwriterAskBeforeNewSite'
const APPROVALS_KEY = 'playwriterSiteApprovals'
const APPROVAL_PAGE_PATH = 'src/approval.html'
// Shorter than the default execute timeout (10 s), so the agent reads the reason, not a timeout.
const ACTION_WAIT_MS = 8000

export type ApprovalAnswer = 'tab' | 'chrome' | 'deny' | 'dismiss'
type Question = { site: string; tabId?: number } | { listTabs: true }

let enabled = false
let approvals: SiteApprovals = { sites: {}, tabs: {} }
let listTabsAllowed: 'once' | 'chrome' | null = null
/** Sites allowed once for a tab that does not exist yet (Target.createTarget with a URL). */
const newTabSites = new Set<string>()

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
  if (!approvals.tabs[tabId]) return
  delete approvals.tabs[tabId]
  await saveApprovals()
}

/** Forgets every answer, so the next action asks again. */
export async function forgetSiteApprovals(): Promise<void> {
  await loaded
  approvals = { sites: {}, tabs: {} }
  listTabsAllowed = null
  newTabSites.clear()
  await saveApprovals()
}

// ---- Approval window ----

const openQuestions = new Map<string, { question: Question; windowId?: number; answer: (answer: ApprovalAnswer) => void }>()
const pendingAnswers = new Map<string, Promise<ApprovalAnswer>>()
// One window at a time, like system permission prompts.
let windowQueue: Promise<unknown> = Promise.resolve()

async function showApprovalWindow(question: Question): Promise<ApprovalAnswer> {
  const id = crypto.randomUUID()
  const answered = new Promise<ApprovalAnswer>((resolve) => {
    openQuestions.set(id, { question, answer: resolve })
  })
  const size = { width: 360, height: 'site' in question ? 330 : 300 }
  const opener = await chrome.windows.getLastFocused().catch(() => undefined)
  const position =
    opener?.left === undefined || opener.top === undefined || opener.width === undefined
      ? {}
      : { left: Math.round(opener.left + (opener.width - size.width) / 2), top: opener.top + 80 }
  try {
    const created = await chrome.windows.create({
      url: `${APPROVAL_PAGE_PATH}#${id}`,
      type: 'popup',
      focused: true,
      ...size,
      ...position,
    })
    const open = openQuestions.get(id)
    if (open) open.windowId = created?.id
    return await answered
  } finally {
    openQuestions.delete(id)
  }
}

function ask(question: Question): Promise<ApprovalAnswer> {
  const key = JSON.stringify(question)
  const pending = pendingAnswers.get(key)
  if (pending) return pending
  const answer = windowQueue
    .then(async (): Promise<ApprovalAnswer> => {
      // An earlier window can have answered this question
      if ('site' in question) {
        const decision = getSiteDecision({ approvals, ...question })
        if (decision) return decision === 'allow' ? 'chrome' : 'deny'
      }
      const result = await showApprovalWindow(question)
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

async function saveAnswer(question: Question, answer: ApprovalAnswer): Promise<void> {
  if ('listTabs' in question) {
    listTabsAllowed = answer === 'chrome' ? 'chrome' : answer === 'tab' ? 'once' : null
    return
  }
  const { site, tabId } = question
  if (answer === 'chrome') approvals.sites[site] = 'allow'
  if (answer === 'deny') approvals.sites[site] = 'deny'
  if (answer === 'tab' && tabId === undefined) newTabSites.add(site)
  if (answer === 'tab' && tabId !== undefined) approvals.tabs[tabId] = [...(approvals.tabs[tabId] ?? []), site]
  await saveApprovals()
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const question of openQuestions.values()) {
    if (question.windowId === windowId) question.answer('dismiss')
  }
})

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Content scripts can also send messages. Only the approval page can answer.
  if (!sender.url?.startsWith(chrome.runtime.getURL(APPROVAL_PAGE_PATH))) return false
  const open = openQuestions.get(message.id)
  if (message.action === 'approvalQuestion') {
    sendResponse(open?.question)
    return false
  }
  if (message.action === 'approvalAnswer') {
    open?.answer(message.answer)
  }
  return false
})

// ---- Checks ----

const deniedMessage = (target: string) => `The user did not allow agents to use ${target}. Do not try again unless the user asks for it.`

/** Resolves with the answer, or throws after ACTION_WAIT_MS. The window stays open, so a later retry works. */
async function askForAction(question: Question, target: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<'waiting'>((resolve) => {
    timer = setTimeout(() => resolve('waiting'), ACTION_WAIT_MS)
  })
  const answer = await Promise.race([ask(question), waited])
  clearTimeout(timer)
  if (answer === 'waiting') {
    throw new Error(`Chrome is asking the user to allow ${target}. Tell the user, then try again after they answer.`)
  }
  if (answer === 'deny' || answer === 'dismiss') throw new Error(deniedMessage(target))
}

/** Checks an action that names its URL, before Chrome loads the URL. */
export async function requireSite(options: { url: string | undefined; tabId?: number }): Promise<void> {
  const site = getSite(options.url)
  if (!(await isAskingBeforeNewSite()) || !site) return
  const decision = getSiteDecision({ approvals, site, tabId: options.tabId })
  if (decision === 'allow') return
  if (decision === 'deny') throw new Error(deniedMessage(site))
  if (options.tabId === undefined && newTabSites.delete(site)) return
  await askForAction({ site, tabId: options.tabId }, site)
  newTabSites.delete(site)
}

export async function requireTabList(): Promise<void> {
  if (!(await isAskingBeforeNewSite())) return
  if (!listTabsAllowed) await askForAction({ listTabs: true }, 'the list of open tabs')
  if (listTabsAllowed === 'once') listTabsAllowed = null
}

/**
 * Checks the site that a connected tab shows now. This covers links, redirects and popups, which
 * the agent can start from page code. Returns false when the agent must lose the tab.
 */
export async function isTabSiteAllowed(tabId: number): Promise<boolean> {
  if (!(await isAskingBeforeNewSite())) return true
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  const site = getSite(tab?.url)
  if (!site) return true
  const decision = getSiteDecision({ approvals, site, tabId })
  if (decision) return decision === 'allow'
  const answer = await ask({ site, tabId })
  if (answer === 'deny' || answer === 'dismiss') return false
  // The page can move to another site while the window is open
  return isTabSiteAllowed(tabId)
}
