// "Ask before agents use a new site" mode: settings, saved answers, the question window and the checks.
// The rules are in playwriter/src/site-approval.ts.
import {
  filterAllowedCookies,
  getAllowedSites,
  getCommandKind,
  getNamedUrls,
  getSite,
  getSiteDecision,
  type SiteApprovals,
  type SiteQuestion,
  usesPausedRequest,
} from 'playwriter/src/site-approval'

const SETTING_KEY = 'playwriterAskBeforeNewSite'
const APPROVALS_KEY = 'playwriterSiteApprovals'
const QUESTION_PAGE_PATH = 'src/approval.html'
// Shorter than the default execute timeout (10 s), so the agent reads the reason, not a timeout.
const ACTION_WAIT_MS = 8000
// A tab that received an agent action this recently is in use. See checkTabCommand.
const IN_USE_MS = 30000

/** `moved`: the tab closed, left the site or was disconnected, or the mode is off, so the question no longer applies. */
export type ApprovalAnswer = 'tab' | 'chrome' | 'deny' | 'dismiss' | 'moved'

let enabled = false
let approvals: SiteApprovals = { sites: {}, tabs: {} }
let listTabsOnce = false
/** Sites allowed once for a tab that does not exist yet (Target.createTarget with a URL). */
const newTabSites = new Set<string>()
const lastActions = new Map<number, number>()
/** The last check of a setup command, by tab id. */
const setupChecks = new Map<number, Promise<void>>()
/** The tab whose page opened each tab. Not tab.openerTabId: that is the active tab when a background tab opens one. */
const openers = new Map<number, number>()
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ tabId, sourceTabId }) => {
  openers.set(tabId, sourceTabId)
})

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
  if (!value) for (const { answer } of openQuestions.values()) answer('moved')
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
  endQuestionsForTab(tabId)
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

/**
 * The sites that a tab shows. An iframe counts as part of the page that embeds it. A page without a
 * site, such as about:blank, has no approval that covers its iframes, so each of them counts.
 */
async function getTabSites(tabId: number): Promise<string[]> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  const site = getSite(tab?.url)
  if (site || !tab) return site ? [site] : []
  const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? []
  return [...new Set(frames.flatMap((frame) => getSite(frame.url) ?? []))]
}

/** The first site in the tab that the user did not allow. */
async function getSiteToCheck(tabId: number): Promise<string | undefined> {
  const sites = await getTabSites(tabId)
  return sites.find((site) => getSiteDecision({ approvals, site, tabId }) !== 'allow')
}

// ---- Question window ----

type OpenQuestion = { question: SiteQuestion; windowId?: number; answer: (answer: ApprovalAnswer) => void }
const openQuestions = new Map<string, OpenQuestion>()
const pendingAnswers = new Map<string, Promise<ApprovalAnswer>>()
// One window at a time, like system permission prompts.
let windowQueue: Promise<unknown> = Promise.resolve()

async function showQuestionWindow(id: string, answered: Promise<ApprovalAnswer>): Promise<ApprovalAnswer> {
  // The page sets its height to fit its text
  const size = { width: 340, height: 380 }
  const opener = await chrome.windows.getLastFocused().catch(() => undefined)
  const { left, top, width } = opener ?? {}
  const position = left !== undefined && top !== undefined && width ? { left: Math.round(left + (width - size.width) / 2), top: top + 80 } : {}
  try {
    const url = `${QUESTION_PAGE_PATH}#${id}`
    const created = await chrome.windows.create({ url, type: 'popup', focused: true, ...size, ...position })
    const open = openQuestions.get(id)
    if (open) open.windowId = created?.id
    return await answered
  } finally {
    const windowId = openQuestions.get(id)?.windowId
    if (windowId !== undefined) void chrome.windows.remove(windowId).catch(() => {})
  }
}

function ask(question: SiteQuestion): Promise<ApprovalAnswer> {
  const key = JSON.stringify(question)
  const pending = pendingAnswers.get(key)
  if (pending) return pending
  const id = crypto.randomUUID()
  const answered = new Promise<ApprovalAnswer>((resolve) => {
    openQuestions.set(id, { question, answer: resolve })
  })
  const answer = windowQueue
    .then(async (): Promise<ApprovalAnswer> => {
      // The question can end while another window is open
      const ended = await Promise.race([answered, undefined])
      if (ended) return ended
      // An earlier window can have answered this question
      if (question.action !== 'listTabs') {
        const decision = getSiteDecision({ approvals, ...question })
        if (decision) return decision === 'allow' ? 'chrome' : 'deny'
      }
      // The tab can close or leave the site while another window is open
      if (question.action === 'use' && question.tabId !== undefined && !(await getTabSites(question.tabId)).includes(question.site)) return 'moved'
      const result = await showQuestionWindow(id, answered)
      await saveAnswer(question, result)
      return result
    })
    .finally(() => openQuestions.delete(id))
  windowQueue = answer.catch(() => {})
  // A question that ends does not wait for its turn in the queue, so the same question can be asked again
  const ended = answered.then((value) => (value === 'moved' ? value : answer))
  const result = Promise.race([answer, ended]).finally(() => pendingAnswers.delete(key))
  pendingAnswers.set(key, result)
  return result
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
chrome.tabs.onRemoved.addListener((tabId) => {
  openers.delete(tabId)
  setupChecks.delete(tabId)
  endQuestionsForTab(tabId)
})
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
  // Questions stay after a timeout, so limit how many an agent can queue
  const full = pendingAnswers.size >= 3 && !pendingAnswers.has(JSON.stringify(question))
  const answer = full ? 'waiting' : await Promise.race([ask(question), waited])
  clearTimeout(timer)
  if (answer === 'waiting') throw new Error(waitingMessage(full ? 'other sites' : target))
  return answer
}

function requireAllowed(answer: ApprovalAnswer, target: string): void {
  if (!enabled) return
  if (answer === 'moved') throw new Error(`The question about ${target} no longer applies. Try again.`)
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
  const site = await getSiteToCheck(tabId)
  if (!site) return false
  const question: SiteQuestion = { action: 'use', site, tabId }
  void pendingAnswers.get(JSON.stringify(question))?.then((answer) => {
    if (answer === 'tab' || answer === 'chrome' || !enabled) return reconnect()
  })
  await release(tabId)
  return true
}

/** An agent used the tab, or the tab that opened it, a moment ago. */
function isInUse(tabId: number): boolean {
  const opener = openers.get(tabId)
  return [tabId, opener].some((id) => id !== undefined && Date.now() - (lastActions.get(id) ?? 0) < IN_USE_MS)
}

type TabReleaser = {
  release: (tabId: number) => Promise<void>
  waitForRelease: (tabId: number) => Promise<void> | null
}

/**
 * Checks a command for a connected tab against the site that the tab shows now. This covers links,
 * redirects and popups, which page code can start. Agent actions ask the user. Setup commands ask
 * only when an agent used the tab or its opener recently: this is the case after a link click. Else
 * nobody asked for the site, for example an advertising popup or a tab that the user moved to
 * another site, so `release` disconnects the tab without a question.
 */
export async function checkTabCommand(options: TabReleaser & { tabId: number; method: string; params: any }): Promise<void> {
  const { method, params, ...rest } = options
  const { tabId } = options
  const kind = getCommandKind(method, params)
  // Also while the mode is off, so that turning it on does not release a tab in use
  if (kind === 'action') lastActions.set(tabId, Date.now())
  if (kind === 'free' || !(await isAskingBeforeNewSite())) return
  if (kind === 'action') return checkTab({ ...rest, kind })
  // One at a time, so setup commands keep their order after the answer. Playwright misses the load
  // event when Page.setLifecycleEventsEnabled overtakes Page.getFrameTree.
  const previous = setupChecks.get(tabId) ?? Promise.resolve()
  const check = previous.catch(() => {}).then(() => checkTab({ ...rest, kind }))
  setupChecks.set(tabId, check)
  return check
}

/**
 * Checks a connected tab when its main frame goes to another site. Without this check, a tab that
 * gets no command stays connected, and the agent receives the network events of the new site.
 * `started` runs before the request, so an idle tab is released before the cookies are sent.
 * `committed` also sees redirects, and asks when an agent uses the tab.
 */
export async function checkTabNavigation(
  options: TabReleaser & { tabId: number; url: string; phase: 'started' | 'committed' },
): Promise<void> {
  const { url, phase, ...rest } = options
  const { tabId, release } = rest
  if (!(await isAskingBeforeNewSite())) return
  if (phase === 'committed') return checkTab({ ...rest, kind: 'setup' })
  const site = getSite(url)
  if (!site || getSiteDecision({ approvals, site, tabId }) === 'allow') return
  if (!isInUse(tabId)) await release(tabId)
}

async function checkTab(options: TabReleaser & { tabId: number; kind: 'setup' | 'action' }): Promise<void> {
  const { tabId, kind, release, waitForRelease } = options
  if (!enabled) return
  const site = await getSiteToCheck(tabId)
  if (!site) return
  const decision = getSiteDecision({ approvals, site, tabId })
  const refuse = async (message: string): Promise<never> => {
    await release(tabId)
    throw new Error(message)
  }
  if (decision === 'deny') return refuse(deniedMessage(site))
  const question: SiteQuestion = { action: 'use', site, tabId }
  const asked = pendingAnswers.has(JSON.stringify(question))
  if (kind === 'setup' && !asked && !isInUse(tabId)) {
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
  return checkTab(options)
}

// ---- Data without a tab ----

type SessionCommand = { session: chrome.debugger.DebuggerSession; method: string; params: any }

/** Requests and responses that Fetch holds. Each debugger session counts its own request ids. */
const pausedRequests = new Map<string, { url: string; method: string }>()
const pausedKey = ({ session, params }: SessionCommand) => `${session.tabId} ${session.sessionId ?? ''} ${params?.requestId}`

/** Call this for every debugger event, before a client sees it. */
export function trackPausedRequest(event: SessionCommand): void {
  if (event.method !== 'Fetch.requestPaused' && event.method !== 'Fetch.authRequired') return
  const { url, method } = event.params.request
  pausedRequests.set(pausedKey(event), { url, method })
  // Entries stay after an answer, so a second answer is checked too. An agent cannot use a request without an entry
  if (pausedRequests.size > 1000) pausedRequests.delete(pausedRequests.keys().next().value!)
}

/** Playwright answers CORS preflights itself. Before an approval, the site must answer them, without a question. */
export function answersPreflightOfNewSite(command: SessionCommand): boolean {
  const paused = pausedRequests.get(pausedKey(command))
  if (command.method !== 'Fetch.fulfillRequest' || paused?.method !== 'OPTIONS') return false
  const site = getSite(paused.url)
  return site !== null && getSiteDecision({ approvals, site, tabId: command.session.tabId }) !== 'allow'
}

/** Call this after a refusal. Playwright ignores the error, so without this the request waits for ever. */
export async function failPausedRequest({ session, method, params }: SessionCommand): Promise<void> {
  if (!usesPausedRequest(method, params) || method.includes('ResponseBody')) return
  const { requestId } = params
  const [failMethod, answer] =
    method === 'Fetch.continueWithAuth'
      ? [method, { authChallengeResponse: { response: 'CancelAuth' } }]
      : ['Fetch.failRequest', { errorReason: 'BlockedByClient' }]
  await chrome.debugger.sendCommand(session, failMethod, { requestId, ...answer }).catch(() => {})
}

/** Checks each site that a command names. */
export async function requireNamedSites(command: SessionCommand): Promise<void> {
  const { session, method, params } = command
  const { tabId } = session
  const pausedUrl = pausedRequests.get(pausedKey(command))?.url
  if (usesPausedRequest(method, params) && !pausedUrl) throw new Error('This request is not paused.')
  for (const url of getNamedUrls({ method, params, pausedUrl })) {
    // The relay picks the tab of a cookie command, so an approval in another tab counts too
    const site = getSite(url)
    if (site && isProfileCookieCommand(method, params) && getAllowedSites(approvals).includes(site)) continue
    await requireSite({ url, tabId, action: 'data' })
  }
}

/**
 * Cookie commands use the store of the whole profile, and the relay sends them to any connected tab.
 * So the site of that tab does not matter when the command names its sites or reads all cookies.
 */
export function isProfileCookieCommand(method: string, params: any): boolean {
  if (method === 'Network.getAllCookies') return true
  return method.includes('Cookie') && getNamedUrls({ method, params }).length > 0
}

/** Removes the cookies of sites that the user did not allow. */
export async function filterCookies<T extends { domain: string }>(cookies: T[]): Promise<T[]> {
  if (!(await isAskingBeforeNewSite())) return cookies
  return filterAllowedCookies({ approvals, cookies })
}
