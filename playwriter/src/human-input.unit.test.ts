import { describe, expect, it, test } from 'vitest'
import { aimOffset, createHumanInput, isHumanizedSite, trajectory } from './human-input.js'

test('input is humanized on listed sites, their subdomains and country sites', () => {
  const urls = [
    'https://x.com/home',
    'https://mobile.twitter.com/',
    'https://www.amazon.com/dp/B0',
    'https://www.amazon.co.uk/',
    'https://www.amazon.com.au/',
    'https://accounts.google.com/signin',
    'https://www.google.de/search?q=1',
    'https://it.pinterest.com/pin/1',
    'https://www.pinterest.it/',
    'https://www.ebay.de/itm/1',
    'https://www.linkedin.com/feed',
    'https://max.com/',
    'https://amazonaws.com/',
    'https://amazon.example.org/',
    'https://google.github.io/',
    'https://xcom.dev/',
    'http://127.0.0.1:3000/',
    'about:blank',
    'not a url',
  ]
  expect(Object.fromEntries(urls.map((url) => [url, isHumanizedSite(url)]))).toMatchInlineSnapshot(`
    {
      "about:blank": false,
      "http://127.0.0.1:3000/": false,
      "https://accounts.google.com/signin": true,
      "https://amazon.example.org/": false,
      "https://amazonaws.com/": false,
      "https://google.github.io/": false,
      "https://it.pinterest.com/pin/1": true,
      "https://max.com/": false,
      "https://mobile.twitter.com/": true,
      "https://www.amazon.co.uk/": true,
      "https://www.amazon.com.au/": true,
      "https://www.amazon.com/dp/B0": true,
      "https://www.ebay.de/itm/1": true,
      "https://www.google.de/search?q=1": true,
      "https://www.linkedin.com/feed": true,
      "https://www.pinterest.it/": true,
      "https://x.com/home": true,
      "https://xcom.dev/": false,
      "not a url": false,
    }
  `)
})

test('idle pointer drift sends curved moves near the last action and stops on forget', async () => {
  const events: { type: string; x: number; y: number }[] = []
  let actionDone = false
  let resolveFirstIdle: () => void = () => {}
  let resolveIdleDone: () => void = () => {}
  const firstIdle = new Promise<void>((resolve) => { resolveFirstIdle = resolve })
  const idleDone = new Promise<void>((resolve) => { resolveIdleDone = resolve })
  const send = async (method: string, params: any) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssLayoutViewport: { clientWidth: 320, clientHeight: 240 } }
    }
    if (method === 'Input.dispatchMouseEvent') {
      events.push(params)
      if (actionDone) resolveFirstIdle()
    }
    return {}
  }
  const humanInput = createHumanInput({
    idleDelayRange: { minMs: 20, maxMs: 20 },
    log: (message) => {
      if (message.includes('[HumanInput] idle:')) resolveIdleDone()
    },
  })
  await humanInput.beforeInput({
    extensionId: 'ext',
    sessionId: 'tab',
    root: true,
    send,
    input: { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 160, y: 120 } },
  })
  const actionMoves = events.length
  actionDone = true
  await firstIdle
  await idleDone
  const idleMoves = events.slice(actionMoves)
  expect(idleMoves.length).toBeGreaterThan(1)
  expect(idleMoves.every((event) => event.type === 'mouseMoved')).toBe(true)
  for (const event of idleMoves) {
    expect(Number.isInteger(event.x)).toBe(true)
    expect(Number.isInteger(event.y)).toBe(true)
    expect(event.x).toBeGreaterThanOrEqual(0)
    expect(event.x).toBeLessThan(320)
    expect(event.y).toBeGreaterThanOrEqual(0)
    expect(event.y).toBeLessThan(240)
    expect(Math.hypot(event.x - 160, event.y - 120)).toBeLessThan(30)
  }
  humanInput.forget({ extensionId: 'ext', sessionId: 'tab' })
  const countAfterForget = events.length
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(events.length).toBe(countAfterForget)
})

test('idle drift waits for every held mouse button to be released', async () => {
  const events: { type: string; x: number; y: number }[] = []
  let resolveIdleDone: () => void = () => {}
  const idleDone = new Promise<void>((resolve) => { resolveIdleDone = resolve })
  const send = async (method: string, params: any) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssLayoutViewport: { clientWidth: 320, clientHeight: 240 } }
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') events.push(params)
    return {}
  }
  const humanInput = createHumanInput({
    idleDelayRange: { minMs: 25, maxMs: 25 },
    log: (message) => {
      if (message.includes('[HumanInput] idle:')) resolveIdleDone()
    },
  })
  const call = (params: Record<string, unknown>) => {
    return humanInput.beforeInput({
      extensionId: 'ext',
      sessionId: 'tab',
      root: true,
      send,
      clientId: 'client',
      input: { method: 'Input.dispatchMouseEvent', params: params as any },
    })
  }
  await call({ type: 'mouseMoved', x: 160, y: 120 })
  await call({ type: 'mousePressed', x: 160, y: 120, button: 'left' })
  await call({ type: 'mousePressed', x: 160, y: 120, button: 'right' })
  await call({ type: 'mouseReleased', x: 160, y: 120, button: 'right' })
  await call({ type: 'mousePressed', x: 160, y: 120, button: 'back' })
  await call({ type: 'mouseReleased', x: 160, y: 120, button: 'back' })
  await call({ type: 'mousePressed', x: 160, y: 120, button: 'forward' })
  await call({ type: 'mouseReleased', x: 160, y: 120, button: 'forward' })
  const countWithLeftHeld = events.length
  await new Promise((resolve) => setTimeout(resolve, 70))
  expect(events.length).toBe(countWithLeftHeld)
  await call({ type: 'mouseReleased', x: 160, y: 120, button: 'left' })
  await idleDone
  expect(events.length).toBeGreaterThan(countWithLeftHeld)
  const countAfterIdle = events.length
  humanInput.cancelClient({ clientId: 'client' })
  await new Promise((resolve) => setTimeout(resolve, 70))
  expect(events.length).toBe(countAfterIdle)
})

test('cancelling idle drift releases the action queue even when viewport metrics are pending', async () => {
  let layoutCalls = 0
  let resolveMetrics: (value: unknown) => void = () => {}
  let resolveSecondMetrics: () => void = () => {}
  const secondMetrics = new Promise<void>((resolve) => { resolveSecondMetrics = resolve })
  const send = async (method: string, params: any) => {
    if (method === 'Page.getLayoutMetrics') {
      layoutCalls++
      if (layoutCalls === 1) return { cssLayoutViewport: { clientWidth: 320, clientHeight: 240 } }
      resolveSecondMetrics()
      return new Promise((resolve) => { resolveMetrics = resolve })
    }
    return {}
  }
  const humanInput = createHumanInput({ idleDelayRange: { minMs: 5, maxMs: 5 } })
  await humanInput.beforeInput({
    extensionId: 'ext',
    sessionId: 'tab',
    root: true,
    send,
    clientId: 'client',
    input: { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 160, y: 120 } },
  })
  await secondMetrics
  const keyDone = humanInput.beforeInput({
    extensionId: 'ext',
    sessionId: 'tab',
    root: true,
    send,
    clientId: 'client',
    input: { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' } as any },
  })
  await Promise.race([
    keyDone,
    new Promise((_, reject) => setTimeout(() => reject(new Error('key input blocked by idle viewport request')), 200)),
  ])
  resolveMetrics({ cssLayoutViewport: { clientWidth: 320, clientHeight: 240 } })
  humanInput.cancelClient({ clientId: 'client' })
})

test('trajectory samples are whole pixels and never repeat', () => {
  for (let attempt = 0; attempt < 30; attempt++) {
    const path = trajectory({ x: 10, y: 10 }, { x: 400, y: 300 })
    expect(path.length).toBeGreaterThan(5)
    for (let i = 0; i < path.length; i++) {
      const { point } = path[i]
      expect(Number.isInteger(point.x)).toBe(true)
      expect(Number.isInteger(point.y)).toBe(true)
      if (i > 0) {
        expect(point).not.toEqual(path[i - 1].point)
      }
    }
  }
})

test('chord key releases keep a flight gap between them', async () => {
  const send = async () => ({})
  const humanInput = createHumanInput()
  const key = (type: string) => {
    return humanInput.beforeInput({
      extensionId: 'ext',
      sessionId: 'tab',
      root: true,
      send,
      input: { method: 'Input.dispatchKeyEvent', params: { type } as any },
    })
  }
  await key('keyDown')
  await key('keyDown')
  await key('keyUp')
  const firstRelease = Date.now()
  await key('keyUp')
  expect(Date.now() - firstRelease).toBeGreaterThanOrEqual(5)
  humanInput.forget({ extensionId: 'ext', sessionId: 'tab' })
})

test('rounded aim stays inside a one-pixel-wide quad', async () => {
  const humanInput = createHumanInput()
  const send = async (method: string) => {
    if (method === 'Page.getLayoutMetrics') {
      return { cssLayoutViewport: { clientWidth: 320, clientHeight: 240 } }
    }
    return {}
  }
  const quad = [100, 70, 101, 70, 101, 90, 100, 90]
  for (let attempt = 0; attempt < 40; attempt++) {
    const params: any = { type: 'mouseMoved', x: 100.5, y: 80 }
    humanInput.rememberQuads({ extensionId: 'ext', sessionId: 'tab', quads: [quad] })
    await humanInput.beforeInput({
      extensionId: 'ext',
      sessionId: 'tab',
      root: true,
      send,
      clientId: 'client',
      input: { method: 'Input.dispatchMouseEvent', params },
    })
    expect(params.x).toBeGreaterThanOrEqual(100)
    expect(params.x).toBeLessThan(101)
    expect(params.y).toBeGreaterThanOrEqual(70)
    expect(params.y).toBeLessThan(90)
  }
  humanInput.forget({ extensionId: 'ext', sessionId: 'tab' })
})

describe('aimOffset', () => {
  it('stays inside a thin rotated element and skips other points', () => {
    // 200x4 px element rotated 45 degrees, as DOM.getContentQuads reports it
    const s = Math.SQRT1_2
    const corners = [
      [-100 * s + 2 * s, -100 * s - 2 * s],
      [100 * s + 2 * s, 100 * s - 2 * s],
      [100 * s - 2 * s, 100 * s + 2 * s],
      [-100 * s - 2 * s, -100 * s + 2 * s],
    ].map(([x, y]) => [x + 300, y + 300])
    const quad = corners.flat()
    const along = { x: s, y: s }
    const across = { x: -s, y: s }
    for (let i = 0; i < 2000; i++) {
      const offset = aimOffset({ point: { x: 300, y: 300 }, quads: [quad] })
      // Distance from the center along each element axis
      expect(Math.abs(offset.x * along.x + offset.y * along.y)).toBeLessThanOrEqual(10)
      expect(Math.abs(offset.x * across.x + offset.y * across.y)).toBeLessThanOrEqual(0.8 + 1e-9)
    }
    expect(aimOffset({ point: { x: 310, y: 300 }, quads: [quad] })).toEqual({ x: 0, y: 0 })
  })
})
