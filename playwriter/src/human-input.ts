/**
 * Human-like pointer, wheel and keyboard timing for input that Playwright sends through the relay.
 * Ported from anomalyco/browse (cli/src/execute/human-input.ts).
 *
 * Playwright teleports the mouse: one mouseMoved straight to the exact center of the target, then press and
 * release a few ms apart. Real users move along a path and pause.
 * For each Input.dispatchMouseEvent that moves the pointer, the relay first sends a curved, eased path from the
 * last pointer position: cubic Bezier with a sideways bow, minimum-jerk speed, ~60-120 Hz samples, tremor that
 * fades near the target, sometimes an overshoot and correction, and a duration that grows with distance
 * (Fitts' law). Element clicks land a few px off the exact center Playwright aims at, inside the element.
 * Clicks settle 45-130 ms before the press and hold 60-140 ms. Keys are held 35-85 ms, with skewed 50-180 ms
 * key-down interval targets and an 8-26 ms flight gap after release. Wheel events glide in ~60 Hz bursts, and
 * scrolling an element into view happens in wheel flicks instead of a one-frame jump.
 *
 * Every action gets slower, so it is on for Patchright connections (`session new --patchright`, the /cdp URL
 * has ?patchright=1) and for pages on the sites in isHumanizedSite. Old extensions work because only existing
 * CDP commands are sent.
 */

import type { Protocol } from './cdp-types.js'

type Point = { x: number; y: number }
type MouseParams = Protocol.Input.DispatchMouseEventRequest
type Send = (method: string, params: object) => Promise<unknown>

/** The commands human input paces, as Playwright sends them. */
export type PacedInput =
  | { method: 'Input.dispatchMouseEvent'; params: MouseParams }
  | { method: 'Input.dispatchKeyEvent'; params: Protocol.Input.DispatchKeyEventRequest }
  | { method: 'DOM.scrollIntoViewIfNeeded'; params: Protocol.DOM.ScrollIntoViewIfNeededRequest }

type TabState = {
  pointer?: Point
  /** Quads of the last DOM.getContentQuads answer: the element Playwright is about to click. */
  quads?: number[][]
  /** Offset and final target for the point Playwright aims at, kept for the move, press and release on it. */
  aim?: Point & { dx: number; dy: number; tx: number; ty: number }
  arrivedAt: number
  pressedAt?: number
  lastKeyAt: number
  lastKeyUpAt: number
  queue: Promise<void>
  /** Last completed pointer position; idle drift stays within a small radius of it. */
  idleAnchor?: Point
  idleTimer?: ReturnType<typeof setTimeout>
  idleAbort?: AbortController
  send?: Send
  ownerClientId?: string
  root: boolean
  buttons: number
  pendingActions: number
  idleAllowed: boolean
  forgotten: boolean
}

const PACED_METHODS = new Set<string>(['Input.dispatchKeyEvent', 'Input.dispatchMouseEvent', 'DOM.scrollIntoViewIfNeeded'])

/** Narrows a CDP command by method. Playwright builds the params, so they match the method. */
export function isPacedInput(command: { method: string; params?: object }): command is PacedInput {
  return PACED_METHODS.has(command.method) && command.params !== undefined
}

/** Sites where input is always humanized, matched with their subdomains. */
const HUMANIZED_DOMAINS = [
  'x.com',
  'twitter.com',
  'instagram.com',
  'facebook.com',
  'threads.net',
  'linkedin.com',
  'tiktok.com',
  'reddit.com',
  'youtube.com',
  'walmart.com',
  'etsy.com',
  'aliexpress.com',
  'temu.com',
  'ticketmaster.com',
  'airbnb.com',
  'booking.com',
  'zillow.com',
  'indeed.com',
]
/** Brands with one site per country: amazon.de, google.co.uk, ebay.com.au. */
const HUMANIZED_BRANDS = ['amazon', 'google', 'ebay', 'pinterest']
const COUNTRY_SUFFIX = /^(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/

/** True for pages where input is humanized also without Patchright. */
export function isHumanizedSite(url: string | undefined): boolean {
  if (!url || !URL.canParse(url)) return false
  const hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, '')
  if (HUMANIZED_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) return true
  const labels = hostname.split('.')
  return labels.some((label, index) => {
    return HUMANIZED_BRANDS.includes(label) && COUNTRY_SUFFIX.test(labels.slice(index + 1).join('.'))
  })
}

export function shouldHumanizeInput({ patchright, url }: { patchright: boolean; url: string | undefined }): boolean {
  return patchright || isHumanizedSite(url)
}

const IDLE_DRIFT_MIN_DELAY_MS = 3000
const IDLE_DRIFT_MAX_DELAY_MS = 7000
const IDLE_DRIFT_MIN_DISTANCE_PX = 4
const IDLE_DRIFT_MAX_DISTANCE_PX = 16
const IDLE_MOVES_MIN = 1
const IDLE_MOVES_MAX = 3
const IDLE_MOVE_PAUSE_MIN_MS = 120
const IDLE_MOVE_PAUSE_MAX_MS = 650
const KEY_DWELL_MIN_MS = 35
const KEY_DWELL_MAX_MS = 85
const KEY_INTERVAL_MIN_MS = 50
const KEY_INTERVAL_SKEW_MS = 130
const KEY_FLIGHT_MIN_MS = 8
const KEY_FLIGHT_MAX_MS = 26
const KEY_PAUSE_RESET_MS = 1000

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve())
const random = (min: number, max: number) => min + Math.random() * (max - min)
/** Normal-ish noise (sum of uniforms). */
const noise = (scale: number) => (Math.random() + Math.random() + Math.random() - 1.5) * scale
/** Minimum-jerk position profile: slow start, fast middle, slow arrival. */
const minimumJerk = (t: number) => t * t * t * (10 - 15 * t + 6 * t * t)
const round1 = (value: number) => Math.round(value * 10) / 10
const randomInt = (min: number, max: number) => Math.floor(random(min, max + 1))
/** Key hold duration (keydown to keyup) in ms: triangular 35-85 ms, median about 60 ms. */
const keyDwellMs = () => KEY_DWELL_MIN_MS + ((Math.random() + Math.random()) * 0.5) * (KEY_DWELL_MAX_MS - KEY_DWELL_MIN_MS)
/** Target keydown-to-keydown interval in ms: skewed 50-180 ms. */
const keyIntervalMs = () => {
  const unit = Math.random()
  return KEY_INTERVAL_MIN_MS + unit * unit * KEY_INTERVAL_SKEW_MS
}
function buttonMask(button: Protocol.Input.DispatchMouseEventRequest['button']): number {
  if (button === 'left') return 1
  if (button === 'right') return 2
  if (button === 'middle') return 4
  if (button === 'back') return 8
  if (button === 'forward') return 16
  return 0
}
function raceWithAbort<T>({ promise, signal }: { promise: Promise<T>; signal: AbortSignal }): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const settle = (value: T | undefined) => {
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = settle.bind(null, undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(settle, () => settle(undefined))
  })
}

function waitForDelay({ delay, signal }: { delay: number; signal: AbortSignal }): Promise<void> {
  if (delay <= 0 || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function bezier(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  }
}

/** Points with delays for one human-looking movement. Excludes `to`: the caller's own event lands there. */
export function trajectory(from: Point, to: Point): { point: Point; delay: number }[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const distance = Math.hypot(dx, dy)
  if (distance < 2) return []
  // Fitts' law with a ~40px target, plus personal variation.
  const duration = Math.min(1100, (90 + 110 * Math.log2(distance / 40 + 1)) * random(0.85, 1.25))
  // Bow the path to one side, more for longer moves, never past ~18% of the distance.
  const normal = { x: -dy / distance, y: dx / distance }
  const bow = (Math.random() < 0.5 ? -1 : 1) * random(0.04, 0.18) * distance
  const c1 = {
    x: from.x + dx * random(0.2, 0.35) + normal.x * bow,
    y: from.y + dy * random(0.2, 0.35) + normal.y * bow,
  }
  const c2 = {
    x: from.x + dx * random(0.65, 0.8) + normal.x * bow * 0.6,
    y: from.y + dy * random(0.65, 0.8) + normal.y * bow * 0.6,
  }
  // Long moves sometimes overshoot slightly and come back.
  const overshoot = distance > 250 && Math.random() < 0.25
  const end = overshoot
    ? { x: to.x + (dx / distance) * random(4, 12), y: to.y + (dy / distance) * random(4, 12) }
    : to
  const points: { point: Point; delay: number }[] = []
  let elapsed = 0
  while (elapsed < duration) {
    const step = random(8, 17)
    elapsed = Math.min(duration, elapsed + step)
    const s = minimumJerk(elapsed / duration)
    const p = bezier(from, c1, c2, end, s)
    // Tremor fades out as the hand settles on the target.
    const tremor = (1 - s) * 0.9
    points.push({ point: { x: p.x + noise(tremor), y: p.y + noise(tremor) }, delay: step })
  }
  if (overshoot) {
    const back = Math.max(3, Math.round(random(4, 7)))
    for (let i = 1; i <= back; i++) {
      const s = minimumJerk(i / back)
      points.push({
        point: { x: end.x + (to.x - end.x) * s, y: end.y + (to.y - end.y) * s },
        delay: random(10, 18),
      })
    }
  }
  points.pop()
  const samples: { point: Point; delay: number }[] = []
  for (const { point, delay } of points) {
    const sample = { x: Math.round(point.x), y: Math.round(point.y) }
    const last = samples.at(-1)
    if (last && last.point.x === sample.x && last.point.y === sample.y) {
      last.delay += delay
    } else {
      samples.push({ point: sample, delay })
    }
  }
  return samples
}

/** Keeps a pointer position on screen: never negative, and inside the viewport when it is known. */
export function clampPoint(point: Point, bounds?: { width: number; height: number }): Point {
  const clamp = (value: number, max: number | undefined) => {
    return Math.min(Math.max(value, 0), max === undefined ? Infinity : Math.max(0, max - 1))
  }
  return { x: clamp(point.x, bounds?.width), y: clamp(point.y, bounds?.height) }
}

const MAX_AIM_OFFSET_PX = 10

/**
 * Offset from the exact center Playwright aims at, so element clicks do not all hit the same pixel. Only when
 * `point` is the middle of a quad from the last DOM.getContentQuads (the element Playwright just measured),
 * and only inside its inner 40%, along the quad's own edges so rotated elements work too. Other points
 * (mouse.click(x, y), a click `position`, an element cut by the viewport edge, which Playwright clips first)
 * get no offset.
 */
function findAimQuad({ point, quads }: { point: Point; quads?: number[][] }): number[] | undefined {
  for (const quad of quads ?? []) {
    const middle = { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 }
    if (Math.hypot(middle.x - point.x, middle.y - point.y) <= 0.5) return quad
  }
  return undefined
}

function pointInQuad(point: Point, quad: number[]): boolean {
  let inside = false
  for (let i = 0, j = 3; i < 4; j = i++) {
    const xi = quad[i * 2]
    const yi = quad[i * 2 + 1]
    const xj = quad[j * 2]
    const yj = quad[j * 2 + 1]
    const crosses = yi > point.y !== yj > point.y
    if (crosses && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

export function aimOffset({ point, quads }: { point: Point; quads?: number[][] }): Point {
  const quad = findAimQuad({ point, quads })
  if (!quad) return { x: 0, y: 0 }
  // Half edges from the middle: middle + u * across + v * down stays inside for |u|, |v| <= 1
  const across = { x: (quad[2] - quad[0]) / 2, y: (quad[3] - quad[1]) / 2 }
  const down = { x: (quad[6] - quad[0]) / 2, y: (quad[7] - quad[1]) / 2 }
  // Fraction of the half edge to reach, at most 40% and 10 px. noise(s) stays within ±1.5 s.
  const fraction = (edge: Point) => {
    const length = Math.hypot(edge.x, edge.y)
    return length > 0 ? noise(Math.min(0.4, MAX_AIM_OFFSET_PX / length) / 1.5) : 0
  }
  const u = fraction(across)
  const v = fraction(down)
  return { x: u * across.x + v * down.x, y: u * across.y + v * down.y }
}

/** Per-frame wheel deltas for one scroll gesture: a quick start that eases out, at ~60 Hz. */
function glide(dx: number, dy: number): Point[] {
  const distance = Math.hypot(dx, dy)
  if (distance < 40) return [{ x: dx, y: dy }]
  const frames = Math.max(4, Math.round((Math.min(650, 140 + distance * 0.45) * random(0.85, 1.15)) / 16.7))
  const ease = (t: number) => 1 - (1 - t) ** 3
  return Array.from({ length: frames }, (_, i) => {
    const step = ease((i + 1) / frames) - ease(i / frames)
    return { x: dx * step, y: dy * step }
  })
}

/**
 * Sends one sample of a gesture and waits until the next is due: for the sample to land, but never past its gap.
 * Chrome can hold the reply to a pointer event for a background tab until its next frame, about a second, which
 * would turn a 30-sample move into a 30 s one. Chrome still delivers the samples in order.
 */
async function pace(gap: number, sendSample: () => Promise<unknown>) {
  const sent = Date.now()
  await Promise.race([sendSample().catch(() => undefined), sleep(gap)])
  await sleep(gap - (Date.now() - sent))
}

async function sendFrames(frames: Point[], send: (frame: Point) => Promise<unknown>) {
  for (const frame of frames) {
    await pace(random(15.5, 18), () => {
      return send({ x: Math.round(frame.x * 100) / 100, y: Math.round(frame.y * 100) / 100 })
    })
  }
}

/** The page viewport in CSS pixels, when Chrome reports it. */
async function viewportSize(send: Send): Promise<{ width: number; height: number } | undefined> {
  const metrics = (await send('Page.getLayoutMetrics', {}).catch(() => undefined)) as
    | { cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } }
    | undefined
  const width = metrics?.cssLayoutViewport?.clientWidth
  const height = metrics?.cssLayoutViewport?.clientHeight
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return undefined
  return { width, height }
}

/** One relay's human input state: pointer position and pacing per tab session. */
export function createHumanInput({
  log,
  idleDelayRange = { minMs: IDLE_DRIFT_MIN_DELAY_MS, maxMs: IDLE_DRIFT_MAX_DELAY_MS },
}: {
  log?: (message: string) => void
  idleDelayRange?: { minMs: number; maxMs: number }
} = {}) {
  const extensions = new Map<string, Map<string, TabState>>()

  function tabState({ extensionId, sessionId }: { extensionId: string; sessionId: string }): TabState {
    let tabs = extensions.get(extensionId)
    if (!tabs) {
      tabs = new Map()
      extensions.set(extensionId, tabs)
    }
    let tab = tabs.get(sessionId)
    if (!tab) {
      tab = {
        arrivedAt: 0,
        lastKeyAt: 0,
        lastKeyUpAt: 0,
        queue: Promise.resolve(),
        root: false,
        buttons: 0,
        pendingActions: 0,
        idleAllowed: true,
        forgotten: false,
      }
      tabs.set(sessionId, tab)
    }
    return tab
  }

  /** Sends the curved movement from the last pointer position to `to`, ending just short of it. */
  async function travel({ tab, to, params, send, root }: { tab: TabState; to: Point; params: MouseParams; send: Send; root: boolean }) {
    // The first move on a page starts somewhere plausible inside the viewport, not the corner or off screen.
    const bounds = root && !tab.pointer ? await viewportSize(send) : undefined
    const from = clampPoint(tab.pointer ?? { x: to.x + random(-260, 260), y: to.y + random(-180, 180) }, bounds)
    // The bow, tremor and overshoot can swing past an edge too.
    const path = trajectory(from, to).map((step) => ({ ...step, point: clampPoint(step.point, bounds) }))
    const started = Date.now()
    for (const { point, delay } of path) {
      await pace(delay, () => {
        return send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: point.x,
          y: point.y,
          ...(params.button !== undefined && params.type === 'mouseMoved' ? { button: params.button } : {}),
          ...(params.buttons !== undefined ? { buttons: params.buttons } : {}),
          ...(params.modifiers !== undefined ? { modifiers: params.modifiers } : {}),
        })
      })
    }
    tab.arrivedAt = Date.now()
    if (path.length) {
      log?.(`[HumanInput] ${params.type} move: ${path.length} points in ${tab.arrivedAt - started}ms`)
    }
  }

  async function paceMouse({ tab, params, send, root }: { tab: TabState; params: MouseParams; send: Send; root: boolean }) {
    const type = params.type
    // params is the object the relay forwards, so changes here are what Chrome receives.
    if (type === 'mouseWheel') {
      // One wheel event jumps the page; a hand scrolls in a burst that slows to a stop.
      const frames = glide(params.deltaX ?? 0, params.deltaY ?? 0)
      const last = frames.pop()
      await sendFrames(frames, (frame) => {
        return send('Input.dispatchMouseEvent', { ...params, deltaX: frame.x, deltaY: frame.y })
      })
      if (last) {
        params.deltaX = last.x
        params.deltaY = last.y
      }
      return
    }
    // People land a few px off center, the same way for the move, press and release on one target. browse
    // offsets every point blindly; here only element centers move, so mouse.click(x, y) and canvas apps stay exact.
    // Every Playwright pointer action starts with a move: it consumes the measured quads, so a later raw click at
    // the same point gets no offset. Press and release reuse the move's aim when they stay on its point.
    if (type === 'mouseMoved' || !tab.aim || tab.aim.x !== params.x || tab.aim.y !== params.y) {
      const quads = tab.quads
      const offset = type === 'mouseMoved' ? aimOffset({ point: params, quads }) : { x: 0, y: 0 }
      const rounded = { x: Math.round(params.x + offset.x), y: Math.round(params.y + offset.y) }
      const quad = offset.x || offset.y ? findAimQuad({ point: params, quads }) : undefined
      let target = offset.x || offset.y ? rounded : { x: params.x, y: params.y }
      if (quad && !pointInQuad(rounded, quad)) {
        const floored = { x: Math.floor(params.x + offset.x), y: Math.floor(params.y + offset.y) }
        target = pointInQuad(floored, quad) ? floored : { x: params.x, y: params.y }
      }
      tab.aim = { x: params.x, y: params.y, dx: offset.x, dy: offset.y, tx: target.x, ty: target.y }
      tab.quads = undefined
    }
    const target = tab.aim.dx || tab.aim.dy
      ? { x: tab.aim.tx, y: tab.aim.ty }
      : { x: params.x, y: params.y }
    params.x = target.x
    params.y = target.y
    if (typeof params.buttons === 'number') {
      tab.buttons = params.buttons
    } else if (type === 'mousePressed') {
      tab.buttons |= buttonMask(params.button)
    } else if (type === 'mouseReleased') {
      tab.buttons &= ~buttonMask(params.button)
    }
    const pressOrRelease = type === 'mousePressed' || type === 'mouseReleased'
    const awayFromTarget = tab.pointer && Math.hypot(tab.pointer.x - target.x, tab.pointer.y - target.y) >= 2
    if (type === 'mouseMoved' || (pressOrRelease && awayFromTarget)) {
      await travel({ tab, to: target, params, send, root })
    }
    if (type === 'mousePressed') {
      // People settle on a target for a moment before pressing.
      await sleep(random(45, 130) - (Date.now() - tab.arrivedAt))
      tab.pressedAt = Date.now()
    }
    if (type === 'mouseReleased') {
      if (tab.pressedAt !== undefined) {
        await sleep(random(60, 140) - (Date.now() - tab.pressedAt))
        tab.pressedAt = undefined
      }
    }
    tab.pointer = target
    tab.idleAnchor = target
  }

  /**
   * Playwright scrolls an element into view in one frame before acting on it. When the element is off screen,
   * scroll toward it with wheel flicks first; the command itself then only fine-tunes.
   */
  async function scrollToward({
    tab,
    params,
    send,
  }: {
    tab: TabState
    params: Protocol.DOM.ScrollIntoViewIfNeededRequest
    send: Send
  }) {
    const node: Protocol.DOM.GetContentQuadsRequest = {
      objectId: params.objectId,
      nodeId: params.nodeId,
      backendNodeId: params.backendNodeId,
    }
    const metrics = (await send('Page.getLayoutMetrics', {})) as Partial<Protocol.Page.GetLayoutMetricsResponse>
    const viewport = metrics.cssVisualViewport
    if (!viewport) return
    const started = Date.now()
    // Pick the goal once: the stall check below compares readings against the same target.
    const goal = viewport.clientHeight * random(0.35, 0.5)
    const offset = async () => {
      const result = (await send('DOM.getContentQuads', node)) as Partial<Protocol.DOM.GetContentQuadsResponse>
      const quad = result.quads?.[0]
      if (!quad) return undefined
      const ys = [quad[1], quad[3], quad[5], quad[7]]
      if (Math.min(...ys) >= 0 && Math.max(...ys) <= viewport.clientHeight) return 0
      return (Math.min(...ys) + Math.max(...ys)) / 2 - goal
    }
    const first = await offset()
    if (!first) return
    // The wheel scrolls whatever is under the pointer, so it rests over the page first.
    if (!tab.pointer) {
      const rest = { x: viewport.clientWidth * random(0.35, 0.65), y: viewport.clientHeight * random(0.35, 0.65) }
      await travel({ tab, to: rest, params: { type: 'mouseMoved', ...rest }, send, root: true })
      tab.pointer = rest
    }
    const pointer = tab.pointer
    let remaining = first
    let scrolled = 0
    for (let flick = 0; flick < 12 && Math.abs(remaining) > 2; flick++) {
      const amount = Math.sign(remaining) * Math.min(Math.abs(remaining), random(450, 900))
      await sendFrames(glide(0, amount), (frame) => {
        return send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: pointer.x,
          y: pointer.y,
          deltaX: frame.x,
          deltaY: frame.y,
        })
      })
      scrolled += amount
      const next = await offset()
      // Stop when the wheel did not move the element (page cannot scroll further, or something else holds it).
      if (next === undefined || Math.abs(next - remaining) < 1) break
      remaining = next
      if (Math.abs(remaining) > 2) await sleep(random(90, 240))
    }
    log?.(`[HumanInput] scroll: ${Math.round(first)}px, wheel ${Math.round(scrolled)}px in ${Date.now() - started}ms`)
  }

  function stopIdle(tab: TabState): void {
    clearIdleTimer(tab)
    tab.idleAbort?.abort()
    tab.idleAbort = undefined
  }

  function clearIdleTimer(tab: TabState): void {
    if (tab.idleTimer !== undefined) {
      clearTimeout(tab.idleTimer)
      tab.idleTimer = undefined
    }
  }

  /** Sends a few small curved moves near the last action, using the same CDP input path as real gestures. */
  async function driftPointer({
    tab,
    send,
    signal,
  }: {
    tab: TabState
    send: Send
    signal: AbortSignal
  }): Promise<void> {
    if (!tab.pointer || tab.buttons !== 0) return
    const bounds = await raceWithAbort({ promise: viewportSize(send), signal })
    if (!bounds || signal.aborted) return
    const anchor = clampPoint(tab.idleAnchor ?? tab.pointer, bounds)
    const moves = randomInt(IDLE_MOVES_MIN, IDLE_MOVES_MAX)
    let samples = 0
    for (let move = 0; move < moves; move++) {
      if (signal.aborted || tab.buttons !== 0) return
      const angle = random(0, Math.PI * 2)
      const distance = random(IDLE_DRIFT_MIN_DISTANCE_PX, IDLE_DRIFT_MAX_DISTANCE_PX)
      const target = clampPoint(
        {
          x: Math.round(anchor.x + Math.cos(angle) * distance),
          y: Math.round(anchor.y + Math.sin(angle) * distance),
        },
        bounds,
      )
      const from = clampPoint(tab.pointer ?? target, bounds)
      const path = trajectory(from, target)
      for (const { point, delay } of path) {
        if (signal.aborted || tab.buttons !== 0) return
        const sample = clampPoint(point, bounds)
        await pace(delay, () => {
          return send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sample.x, y: sample.y })
        })
        tab.pointer = sample
        samples++
      }
      if (signal.aborted || tab.buttons !== 0) return
      await pace(random(8, 17), () => {
        return send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y })
      })
      tab.pointer = target
      samples++
      if (move < moves - 1) {
        await waitForDelay({ delay: random(IDLE_MOVE_PAUSE_MIN_MS, IDLE_MOVE_PAUSE_MAX_MS), signal })
      }
    }
    log?.(`[HumanInput] idle: ${samples} points around ${round1(anchor.x)},${round1(anchor.y)}`)
  }

  function armIdle(tab: TabState): void {
    clearIdleTimer(tab)
    if (
      tab.forgotten ||
      !tab.idleAllowed ||
      !tab.root ||
      !tab.send ||
      !tab.pointer ||
      tab.buttons !== 0 ||
      tab.pendingActions > 0
    ) {
      return
    }
    const send = tab.send
    const delay = random(idleDelayRange.minMs, idleDelayRange.maxMs)
    tab.idleTimer = setTimeout(() => {
      tab.idleTimer = undefined
      if (
        tab.forgotten ||
        !tab.idleAllowed ||
        !tab.send ||
        !tab.pointer ||
        tab.buttons !== 0 ||
        tab.pendingActions > 0
      ) {
        return
      }
      const abort = new AbortController()
      tab.idleAbort = abort
      const run = tab.queue.then(() => {
        if (abort.signal.aborted) return
        return driftPointer({ tab, send, signal: abort.signal })
      })
      tab.queue = run.catch(() => undefined)
      void tab.queue.then(() => {
        if (tab.idleAbort === abort) tab.idleAbort = undefined
        if (
          abort.signal.aborted ||
          tab.forgotten ||
          !tab.idleAllowed ||
          tab.buttons !== 0 ||
          tab.pendingActions > 0
        ) {
          return
        }
        armIdle(tab)
      })
    }, delay)
  }

  function releaseTab(tab: TabState): void {
    tab.forgotten = true
    stopIdle(tab)
  }

  async function paceKey({ tab, params }: { tab: TabState; params: Protocol.Input.DispatchKeyEventRequest }) {
    if (params.type === 'keyUp') {
      // Hold a key briefly from its keydown, then keep a small gap between releases for chords.
      const sinceKeyDown = Date.now() - tab.lastKeyAt
      if (tab.lastKeyAt > 0 && sinceKeyDown < KEY_PAUSE_RESET_MS) {
        await sleep(keyDwellMs() - sinceKeyDown)
      }
      const sinceKeyUp = Date.now() - tab.lastKeyUpAt
      if (tab.lastKeyUpAt > 0 && sinceKeyUp < KEY_PAUSE_RESET_MS) {
        await sleep(random(KEY_FLIGHT_MIN_MS, KEY_FLIGHT_MAX_MS) - sinceKeyUp)
      }
      tab.lastKeyUpAt = Date.now()
      return
    }
    if (params.type !== 'keyDown' && params.type !== 'rawKeyDown') return
    const now = Date.now()
    const sinceLastKey = now - tab.lastKeyAt
    if (tab.lastKeyAt > 0 && sinceLastKey < KEY_PAUSE_RESET_MS) {
      const remaining = keyIntervalMs() - sinceLastKey
      const sinceKeyUp = now - tab.lastKeyUpAt
      const flight = tab.lastKeyUpAt > 0 && sinceKeyUp < KEY_PAUSE_RESET_MS
        ? random(KEY_FLIGHT_MIN_MS, KEY_FLIGHT_MAX_MS) - sinceKeyUp
        : 0
      await sleep(Math.max(remaining, flight))
    }
    tab.lastKeyAt = Date.now()
  }

  return {
    /**
     * Runs before an input or scroll command is forwarded: sends the movement or scrolling that leads up to it
     * and paces it. Only a mouse event's x/y and a wheel's remaining delta are changed in `params`, so
     * Playwright's own semantics (buttons, modifiers, frames) stay. `root` is false for a child frame session,
     * whose coordinates are not the page's.
     */
    beforeInput({
      extensionId,
      sessionId,
      input,
      root,
      send,
      clientId,
    }: {
      extensionId: string
      sessionId: string
      input: PacedInput
      root: boolean
      send: Send
      clientId?: string
    }): Promise<void> {
      if (input.method === 'DOM.scrollIntoViewIfNeeded' && !root) {
        return Promise.resolve()
      }
      // Playwright does not always wait for a move before pressing, so one tab's input runs in order.
      const tab = tabState({ extensionId, sessionId })
      stopIdle(tab)
      if (root) {
        tab.root = true
        tab.send = send
        tab.idleAllowed = true
        if (clientId) tab.ownerClientId = clientId
      }
      tab.pendingActions++
      const run = tab.queue
        .then(() => {
          if (input.method === 'Input.dispatchKeyEvent') return paceKey({ tab, params: input.params })
          if (input.method === 'DOM.scrollIntoViewIfNeeded') return scrollToward({ tab, params: input.params, send })
          return paceMouse({ tab, params: input.params, send, root })
        })
        .finally(() => {
          tab.pendingActions--
          if (tab.pendingActions === 0) armIdle(tab)
        })
      tab.queue = run.catch(() => undefined)
      return run
    },

    /** Stops idle drift for one tab until its next action, e.g. after navigation changes eligibility. */
    cancelIdle({ extensionId, sessionId }: { extensionId: string; sessionId: string }) {
      const tab = extensions.get(extensionId)?.get(sessionId)
      if (!tab) return
      tab.idleAllowed = false
      stopIdle(tab)
    },

    /** Stops idle drift for every tab last used by a disconnected Playwright client. */
    cancelClient({ clientId }: { clientId: string }) {
      for (const tabs of extensions.values()) {
        for (const tab of tabs.values()) {
          if (tab.ownerClientId !== clientId) continue
          tab.idleAllowed = false
          tab.ownerClientId = undefined
          stopIdle(tab)
        }
      }
    },

    /** Records a DOM.getContentQuads answer: Playwright measures an element right before it clicks it. */
    rememberQuads({ extensionId, sessionId, quads }: { extensionId: string; sessionId: string; quads: number[][] }) {
      const tab = tabState({ extensionId, sessionId })
      tab.quads = quads
      // A new measurement starts a new action, which gets its own offset.
      tab.aim = undefined
    },

    /** Drops state of one tab session, or of every tab of an extension connection. */
    forget({ extensionId, sessionId }: { extensionId: string; sessionId?: string }) {
      if (sessionId === undefined) {
        for (const tab of extensions.get(extensionId)?.values() ?? []) releaseTab(tab)
        extensions.delete(extensionId)
        return
      }
      const tab = extensions.get(extensionId)?.get(sessionId)
      if (tab) releaseTab(tab)
      extensions.get(extensionId)?.delete(sessionId)
    },
  }
}

export type HumanInput = ReturnType<typeof createHumanInput>
