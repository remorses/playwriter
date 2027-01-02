import { describe, expect, test } from 'vitest'
import { filterAllowedCookies, getCommandKind, getNamedUrls, getSite, getSiteDecision, type SiteApprovals } from './site-approval.js'

describe('site approval', () => {
  test('names the site of a URL', () => {
    const urls = ['https://www.example.com/a?b', 'http://localhost:3000/', 'https://mail.google.com/', 'file:///etc/hosts', 'blob:https://example.com/id', 'about:blank', 'data:text/html,hi', 'not a url', undefined]
    expect(urls.map(getSite)).toEqual(['example.com', 'localhost', 'mail.google.com', 'local files', 'example.com', null, null, null, null])
  })

  test('a decision covers only its own site, in the tab of the approval or in all tabs', () => {
    const approvals: SiteApprovals = { sites: { 'example.com': 'deny', 'mail.google.com': 'deny' }, tabs: { 1: ['example.com', 'google.com'] } }
    const decide = (url: string, tabId?: number) => getSiteDecision({ approvals, site: getSite(url)!, tabId })
    expect({
      approvedTab: decide('https://example.com', 1),
      otherTab: decide('https://example.com', 2),
      www: decide('https://www.google.com', 1),
      deniedSubdomain: decide('https://mail.google.com', 1),
      otherSubdomain: decide('https://drive.google.com', 1),
    }).toEqual({ approvedTab: 'allow', otherTab: 'deny', www: 'allow', deniedSubdomain: 'deny', otherSubdomain: null })
  })

  test('keeps only the cookies that Chrome sends to an allowed site', () => {
    const approvals: SiteApprovals = { sites: { 'example.com': 'allow', 'bank.com': 'deny' }, tabs: { 1: ['app.shop.com'] } }
    const domains = ['example.com', '.example.com', 'www.example.com', 'admin.example.com', '.bank.com', '.shop.com', 'shop.com', '.pay.shop.com', 'notexample.com']
    const kept = filterAllowedCookies({ approvals, cookies: domains.map((domain) => ({ domain })) })
    expect(kept.map(({ domain }) => domain)).toEqual(['example.com', '.example.com', 'www.example.com', '.shop.com'])
  })

  test('only setup commands can skip the question, unknown methods are agent actions', () => {
    const methods = ['Page.enable', 'Page.createIsolatedWorld', 'Runtime.runIfWaitingForDebugger', 'Runtime.evaluate', 'Page.navigate', 'Some.newMethod']
    expect(methods.map(getCommandKind)).toEqual(['setup', 'setup', 'free', 'action', 'action', 'action'])
  })

  test('finds each site that a command names, also when a cookie has a URL and a domain', () => {
    const cookies = [{ url: 'https://a.com/', domain: '.b.com' }, { domain: 'c.com' }]
    const sites = (method: string, params: any) =>
      getNamedUrls({ method, params, pausedUrl: 'https://e.com/' }).map(getSite)
    expect(sites('Network.setCookies', { cookies })).toEqual(['a.com', 'b.com', 'c.com'])
    expect(sites('Network.getCookies', { urls: ['wss://d.com/'] })).toEqual(['d.com'])
    expect(sites('Network.getCookies', { url: 'https://a.com/' })).toEqual([])
    expect(sites('Runtime.evaluate', { url: 'https://a.com/' })).toEqual([])
    expect(sites('Fetch.getResponseBody', { requestId: '1' })).toEqual(['e.com'])
    expect(sites('Fetch.continueResponse', { requestId: '1' })).toEqual([])
    expect(sites('Fetch.continueResponse', { requestId: '1', responseHeaders: [] })).toEqual(['e.com'])
    expect(sites('Fetch.continueRequest', { requestId: '1', url: 'https://f.com/' })).toEqual(['e.com', 'f.com'])
    expect(sites('Fetch.fulfillRequest', { requestId: '1', authChallengeResponse: { response: 'Default' } })).toEqual(['e.com'])
    expect(sites('Fetch.continueWithAuth', { requestId: '1', authChallengeResponse: { response: 'ProvideCredentials' } })).toEqual(['e.com'])
  })
})
