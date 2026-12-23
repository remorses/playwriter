/**
 * Pure rules of the "Ask before agents use a new site" mode of the extension.
 *
 * This mode is not a sandbox. Code still runs with the user's logins on an approved site.
 */

export type SiteDecision = 'allow' | 'deny'

/** Saved in chrome.storage.session, so every approval ends when Chrome closes. */
export interface SiteApprovals {
  /** Decisions for all tabs. */
  sites: Record<string, SiteDecision>
  /** Sites approved in one tab, by tab id. */
  tabs: Record<number, string[]>
  listTabs?: SiteDecision
}

/** `open` loads the site, `use` is a tab that already shows it, `data` is a cookie or file of the site without a tab. */
export type SiteQuestion = { action: 'open' | 'use' | 'data'; site: string; tabId?: number } | { action: 'listTabs' }

export const LOCAL_FILES = 'local files'

/**
 * Returns the name to approve for a URL, or null without a site (about:blank). Chrome gives cookies for ws: URLs too.
 * A name covers only itself and `www.`: an approval of google.com must not open mail.google.com.
 */
export function getSite(url: string | undefined): string | null {
  if (!url || !URL.canParse(url)) return null
  const { protocol, hostname, pathname } = new URL(url)
  if (protocol === 'file:') return LOCAL_FILES
  if (protocol === 'blob:' || protocol === 'view-source:') return getSite(pathname)
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(protocol)) return null
  return hostname.replace(/^www\./, '')
}

export function getSiteDecision(options: { approvals: SiteApprovals; site: string; tabId?: number }): SiteDecision | null {
  const { approvals, site, tabId } = options
  // First: an approval in one tab, such as an icon click, is more specific than a denial for all tabs
  if (tabId !== undefined && approvals.tabs[tabId]?.includes(site)) return 'allow'
  return approvals.sites[site] ?? null
}

/** Sites allowed in one tab or in all tabs. For cookies, because all tabs share them. */
export function getAllowedSites(approvals: SiteApprovals): string[] {
  const sites = Object.keys(approvals.sites).filter((site) => approvals.sites[site] === 'allow')
  return [...sites, ...Object.values(approvals.tabs).flat()]
}

/** Keeps the cookies that Chrome sends to an allowed site. */
export function filterAllowedCookies<T extends { domain: string }>(options: { approvals: SiteApprovals; cookies: T[] }): T[] {
  const { approvals, cookies } = options
  const allowed = getAllowedSites(approvals)
  return cookies.filter(({ domain }) => {
    const host = domain.replace(/^\./, '')
    // A domain that starts with a dot also covers the subdomains
    return allowed.some((site) => site === getSite(`http://${host}`) || (domain.startsWith('.') && site.endsWith(`.${host}`)))
  })
}

// Measured: Playwright sends these to every page when a session connects or a popup opens, and to
// iframes and new documents after a navigation. The relay sends Target.closeTarget when an idle session
// ends. Agent actions, and methods not listed, ask the user.
const SETUP_COMMANDS = new Set([
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setEmulatedMedia',
  'Emulation.setFocusEmulationEnabled',
  'Emulation.setUserAgentOverride',
  'Inspector.enable',
  'Log.enable',
  'Network.enable',
  'Network.setExtraHTTPHeaders',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.createIsolatedWorld',
  'Page.enable',
  'Page.getFrameTree',
  'Page.setDownloadBehavior',
  'Page.setInterceptFileChooserDialog',
  'Page.setLifecycleEventsEnabled',
  'Runtime.addBinding',
  'Runtime.enable',
  'Runtime.getIsolateId',
  'Target.closeTarget',
  'Target.setAutoAttach',
])

const FREE_COMMANDS = new Set(['IO.close', 'Page.stopScreenRecording', 'Runtime.runIfWaitingForDebugger', 'Target.detachFromTarget'])

/**
 * `free`: the command only resumes, detaches or ends something that the agent holds, so it runs on every
 * site. Without it, an iframe that Playwright paused at start stays frozen for the user too.
 */
export function getCommandKind(method: string, params?: any): 'free' | 'setup' | 'action' {
  const endsPause = /^Fetch\.(continue|fail)/.test(method) && !usesPausedRequest(method, params)
  if (FREE_COMMANDS.has(method) || endsPause) return 'free'
  return SETUP_COMMANDS.has(method) ? 'setup' : 'action'
}

/** The command reads, changes or answers a request that Fetch holds. Else the request only continues or fails. */
export function usesPausedRequest(method: string, params: any): boolean {
  if (method === 'Fetch.continueWithAuth') return !['Default', 'CancelAuth'].includes(params?.authChallengeResponse?.response)
  if (/^Fetch\.continue(Request|Response)$/.test(method)) return Object.keys(params ?? {}).some((key) => !['requestId', 'interceptResponse'].includes(key))
  return /^Fetch\.(fulfillRequest|getResponseBody|takeResponseBodyAsStream)$/.test(method)
}

/**
 * URLs that a command reaches without a tab that shows them. A cookie domain also gives a URL.
 * `pausedUrl` is the URL of the request that Fetch holds: the agent can answer it, read its response,
 * or open the response to page code with new headers, before the tab shows the site.
 */
export function getNamedUrls(options: { method: string; params: any; pausedUrl?: string }): string[] {
  const { method, params, pausedUrl } = options
  if (usesPausedRequest(method, params)) return [pausedUrl, params.url].filter(Boolean)
  // Chrome ignores `url` in getCookies
  if (method === 'Network.getCookies') return params?.urls ?? []
  if (!/^Network\.(setCookies?|deleteCookies)$/.test(method)) return []
  return [params, ...(params?.cookies ?? [])].flatMap((item) => [item?.url, item?.domain && `http://${item.domain.replace(/^\./, '')}`]).filter(Boolean)
}
