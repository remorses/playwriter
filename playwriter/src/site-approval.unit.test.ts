import { describe, expect, test } from 'vitest'
import { getCommandKind, getNamedUrls, getSite, getSiteDecision, type SiteApprovals } from './site-approval.js'

describe('site approval', () => {
  test('names the site of a URL', () => {
    const urls = ['https://www.example.com/a?b', 'http://localhost:3000/', 'https://mail.google.com/', 'file:///etc/hosts', 'blob:https://example.com/id', 'about:blank', 'data:text/html,hi', 'not a url', undefined]
    expect(urls.map(getSite)).toEqual(['example.com', 'localhost', 'mail.google.com', 'local files', 'example.com', null, null, null, null])
  })

  test('applies decisions to subdomains, but not to parents or similar names', () => {
    const approvals: SiteApprovals = { sites: { 'example.com': 'allow', 'admin.example.com': 'deny', 'mail.google.com': 'allow' }, tabs: {} }
    const decide = (site: string) => getSiteDecision({ approvals, site })
    expect({
      same: decide('example.com'),
      subdomain: decide('docs.example.com'),
      deniedSubdomain: decide('eu.admin.example.com'),
      parent: decide('google.com'),
      sibling: decide('accounts.google.com'),
      similar: decide('notexample.com'),
    }).toEqual({ same: 'allow', subdomain: 'allow', deniedSubdomain: 'deny', parent: null, sibling: null, similar: null })
  })

  test('an approval in one tab applies only to that tab and wins over a denial', () => {
    const approvals: SiteApprovals = { sites: { 'example.com': 'deny' }, tabs: { 1: ['example.com'] } }
    expect(getSiteDecision({ approvals, site: 'example.com', tabId: 1 })).toBe('allow')
    expect(getSiteDecision({ approvals, site: 'example.com', tabId: 2 })).toBe('deny')
  })

  test('only setup commands can skip the question, unknown methods are agent actions', () => {
    const methods = ['Page.enable', 'Page.createIsolatedWorld', 'Runtime.runIfWaitingForDebugger', 'Runtime.evaluate', 'Page.navigate', 'Some.newMethod']
    expect(methods.map(getCommandKind)).toEqual(['setup', 'setup', 'free', 'action', 'action', 'action'])
  })

  test('finds each site that a command names, also when a cookie has a URL and a domain', () => {
    const cookies = [{ url: 'https://a.com/', domain: '.b.com' }, { domain: 'c.com' }]
    expect(getNamedUrls('Network.setCookies', { cookies }).map(getSite)).toEqual(['a.com', 'b.com', 'c.com'])
    expect(getNamedUrls('Network.getCookies', { urls: ['wss://d.com/'] }).map(getSite)).toEqual(['d.com'])
    expect(getNamedUrls('Runtime.evaluate', { url: 'https://a.com/' })).toEqual([])
  })
})
