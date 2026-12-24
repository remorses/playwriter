import { describe, expect, test } from 'vitest'
import type { ICDPSession } from './cdp-session.js'
import { Editor } from './editor.js'

const JS_URL = 'https://example.com/app.js'
const CSS_URL = 'https://example.com/app.css'

// Serves one script and one stylesheet and keeps the text the editor writes back.
function createEditor(sources: { js: string; css: string }) {
  const listeners = new Map<string, Set<(params: any) => void>>()
  const emit = (event: string, params: unknown) => {
    for (const listener of listeners.get(event) ?? []) {
      listener(params)
    }
  }
  const written: Record<string, string> = {}
  const cdp = {
    on(event: string, listener: (params: any) => void) {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener))
      return cdp
    },
    off(event: string, listener: (params: any) => void) {
      listeners.get(event)?.delete(listener)
      return cdp
    },
    async send(method: string, params?: any) {
      switch (method) {
        case 'Debugger.enable':
          emit('Debugger.scriptParsed', { url: JS_URL, scriptId: '1' })
          return {}
        case 'CSS.enable':
          emit('CSS.styleSheetAdded', { header: { sourceURL: CSS_URL, styleSheetId: '2' } })
          return {}
        case 'Debugger.getScriptSource':
          return { scriptSource: sources.js }
        case 'CSS.getStyleSheetText':
          return { text: sources.css }
        case 'Debugger.setScriptSource':
          written[JS_URL] = params.scriptSource
          return {}
        case 'CSS.setStyleSheetText':
          written[CSS_URL] = params.text
          return {}
        default:
          return {}
      }
    },
  }
  return { editor: new Editor({ cdp: cdp as unknown as ICDPSession }), written }
}

describe('Editor.edit', () => {
  test.each([
    ['dollar helper', "return $('#' + id)", "return $$('#' + id)"],
    ['template literal', "return 'USD ' + price", 'return `$${price}`'],
    ['matched text', 'return MATCH', "return s.replace(/[.*]/g, '\\\\$&')"],
    ['text before and after', 'return MATCH', "return ['$`', \"$'\"]"],
  ])('writes newString as is: %s', async (_name, oldString, newString) => {
    const { editor, written } = createEditor({ js: `function f() {\n  ${oldString}\n}\n`, css: '' })

    await editor.edit({ url: JS_URL, oldString, newString })

    expect(written[JS_URL]).toBe(`function f() {\n  ${newString}\n}\n`)
  })

  test('writes newString as is in a stylesheet', async () => {
    const { editor, written } = createEditor({ js: '', css: 'a::before { content: "old" }' })

    await editor.edit({ url: CSS_URL, oldString: '"old"', newString: '"$$ $&"' })

    expect(written[CSS_URL]).toBe('a::before { content: "$$ $&" }')
    const { content } = await editor.read({ url: CSS_URL })
    expect(content).toContain('"$$ $&"')
  })

  test('does not change a stylesheet on dryRun', async () => {
    const { editor, written } = createEditor({ js: '', css: 'a { color: red }' })

    const result = await editor.edit({ url: CSS_URL, oldString: 'red', newString: 'blue', dryRun: true })

    expect(result).toEqual({ success: true })
    expect(written[CSS_URL]).toBeUndefined()
  })
})

describe('Editor inline sources', () => {
  const PAGE_URL = 'https://example.com/'

  function createPageEditor() {
    const listeners = new Map<string, Array<(params: any) => void>>()
    const sources: Record<string, string> = {}
    const emit = (event: string, params: unknown) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(params)
      }
    }
    const cdp = {
      on(event: string, listener: (params: any) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener])
        return cdp
      },
      off(event: string, listener: (params: any) => void) {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((l) => l !== listener),
        )
        return cdp
      },
      async send(method: string, params?: any) {
        switch (method) {
          case 'Debugger.getScriptSource':
            return { scriptSource: sources[params.scriptId] }
          case 'CSS.getStyleSheetText':
            return { text: sources[params.styleSheetId] }
          default:
            return {}
        }
      },
    }
    return {
      editor: new Editor({ cdp: cdp as unknown as ICDPSession }),
      navigate: (frame: { id: string; parentId?: string }) => emit('Page.frameNavigated', { frame }),
      addScript(
        scriptId: string,
        source: string,
        script: { url?: string; startColumn?: number; hasSourceURL?: boolean },
      ) {
        sources[scriptId] = source
        emit('Debugger.scriptParsed', { scriptId, url: PAGE_URL, startLine: 0, startColumn: 0, ...script })
      },
      addStyle(styleSheetId: string, source: string) {
        sources[styleSheetId] = source
        emit('CSS.styleSheetAdded', { header: { styleSheetId, sourceURL: PAGE_URL, isInline: true } })
      },
    }
  }

  test('finds every inline script and style of a page', async () => {
    const { editor, addScript, addStyle } = createPageEditor()
    await editor.enable()
    addScript('1', 'var a = "needle"', { startColumn: 20 })
    addScript('2', 'var b = "needle"', { startColumn: 80 })
    addScript('3', 'var c = "needle"', { url: 'named.js', startColumn: 140, hasSourceURL: true })
    addScript('4', 'var d = "needle"', { url: 'https://example.com/app.js' })
    addStyle('5', '.needle { color: red }')
    addStyle('6', '.needle { color: blue }')

    const matches = await editor.grep({ regex: /needle/ })

    expect(matches.map((match) => match.url)).toEqual([
      'inline://1',
      'inline://2',
      'named.js',
      'https://example.com/app.js',
      'inline-css://5',
      'inline-css://6',
    ])
  })

  test('drops the sources of the previous page when the main frame navigates', async () => {
    const { editor, addScript, navigate } = createPageEditor()
    await editor.enable()
    addScript('1', 'var before', { startColumn: 20 })

    navigate({ id: 'child', parentId: 'main' })
    expect(await editor.list()).toEqual(['inline://1'])

    navigate({ id: 'main' })
    addScript('2', 'var after', { startColumn: 20 })
    expect(await editor.list()).toEqual(['inline://2'])
  })
})
