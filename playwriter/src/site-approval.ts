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
}

export const LOCAL_FILES = 'local files'

/** Returns the name to approve for a URL, or null when the URL has no site, for example about:blank. */
export function getSite(url: string | undefined): string | null {
  if (!url || !URL.canParse(url)) return null
  const { protocol, hostname, pathname } = new URL(url)
  if (protocol === 'file:') return LOCAL_FILES
  if (protocol === 'blob:' || protocol === 'view-source:') return getSite(pathname)
  if (protocol !== 'http:' && protocol !== 'https:') return null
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
