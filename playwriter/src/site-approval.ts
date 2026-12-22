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

/** Returns the name to approve for a URL, or null without a site (about:blank). Chrome gives cookies for ws: URLs too. */
export function getSite(url: string | undefined): string | null {
  if (!url || !URL.canParse(url)) return null
  const { protocol, hostname, pathname } = new URL(url)
  if (protocol === 'file:') return LOCAL_FILES
  if (protocol === 'blob:' || protocol === 'view-source:') return getSite(pathname)
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(protocol)) return null
  return hostname.replace(/^www\./, '')
}

/** An approved site covers its subdomains. A subdomain does not cover its parent. */
function covers(approved: string, site: string): boolean {
  return site === approved || site.endsWith(`.${approved}`)
}

export function getSiteDecision(options: { approvals: SiteApprovals; site: string; tabId?: number }): SiteDecision | null {
  const { approvals, site, tabId } = options
  // First: an approval in one tab, such as an icon click, is newer or more specific than a denial
  if (tabId !== undefined && approvals.tabs[tabId]?.some((approved) => covers(approved, site))) return 'allow'
  // The longest name is the most specific decision
  const match = Object.keys(approvals.sites)
    .filter((name) => covers(name, site))
    .sort((a, b) => b.length - a.length)[0]
  return match === undefined ? null : approvals.sites[match]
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
export function getCommandKind(method: string): 'free' | 'setup' | 'action' {
  if (FREE_COMMANDS.has(method)) return 'free'
  return SETUP_COMMANDS.has(method) ? 'setup' : 'action'
}

/** URLs that a command reaches without a tab that shows them. A cookie domain also gives a URL. */
export function getNamedUrls(method: string, params: any): string[] {
  if (!/^Network\.(getCookies|setCookies?|deleteCookies|loadNetworkResource)$/.test(method)) return []
  const named = [params, ...(params?.cookies ?? [])].flatMap((item) => [item?.url, item?.domain && `http://${item.domain.replace(/^\./, '')}`])
  return [...(params?.urls ?? []), ...named].filter(Boolean)
}
