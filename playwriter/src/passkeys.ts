/**
 * Playwriter as a passkey (WebAuthn) provider for agents.
 *
 * `enablePasskeys({ page })` replaces `navigator.credentials.create/get` in that tab's
 * frames with a script that calls a Playwright binding. Node signs with P-256 keys kept in
 * ~/.playwriter/passkeys.json. Chrome's own WebAuthn code never runs, so this works in
 * background tabs (Chrome rejects native `create()` there with "page does not have
 * focus"), shows no dialog and steals no focus.
 *
 * page script ──binding──► handleRequest (origin from the Playwright frame, never from the
 * page) ──► makeCredential / getAssertion ──► passkeys.json (written before answering)
 *
 * Rules that keep keys safe:
 * - A new key is fsynced to disk before the site gets its public key, so a site never
 *   stores a key we do not hold. Keys are never deleted automatically, only by the CLI.
 * - The origin comes from the frame URL, so a page cannot ask for another site's signature.
 * - Sign counter is always 0, like synced passkeys, so restoring a backup cannot break it.
 * - `get()` with no Playwriter key for the site falls back to Chrome (Apple Passwords etc).
 *
 * The encoding follows Playwright's virtual authenticator (server/credentials.ts in the
 * fork), which keeps keys only in memory and trusts the origin the page sends.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dedent from 'string-dedent'
import { parse as parseDomain } from 'tldts'
import type { Frame, Page } from '@xmorse/playwright-core'
import { PLAYWRITER_WORLD_NAME, getCDPSessionForPage } from './cdp-session.js'

export const PASSKEYS_FILE = path.join(os.homedir(), '.playwriter', 'passkeys.json')

const BINDING_NAME = '__playwriterPasskey'
const PRIVATE_FILE_MODE = 0o600
const PRIVATE_DIR_MODE = 0o700
const LOCK_TIMEOUT_MS = 10_000
const LOCK_STALE_MS = 30_000
const LOCK_RETRY_MS = 20
const ES256 = -7
const CREDENTIAL_ID_BYTES = 16
// All-zero AAGUID: no authenticator model is claimed, attestation is "none".
const AAGUID = Buffer.alloc(16)
const FLAG_USER_PRESENT = 0x01
const FLAG_USER_VERIFIED = 0x04
const FLAG_BACKUP_ELIGIBLE = 0x08
const FLAG_BACKED_UP = 0x10
const FLAG_ATTESTED_DATA = 0x40
// UV is set because enabling passkeys on a tab is the user's approval.
const ASSERTION_FLAGS = FLAG_USER_PRESENT | FLAG_USER_VERIFIED | FLAG_BACKUP_ELIGIBLE | FLAG_BACKED_UP

export type StoredPasskey = {
  /** base64url credential id */
  id: string
  rpId: string
  /** base64url user.id from the site */
  userHandle: string
  userName: string
  userDisplayName: string
  /** base64url PKCS#8 DER P-256 private key */
  privateKey: string
  createdAt: string
}

type PasskeysFile = { passkeys: StoredPasskey[] }

// Wire format between the page script and Node. Binary values are base64url.
export type PasskeyRequest =
  | {
      type: 'create'
      challenge: string
      rp: { id?: string; name: string }
      user: { id: string; name: string; displayName: string }
      pubKeyCredParams: { type: string; alg: number }[]
      excludeCredentials: string[]
      credProps: boolean
    }
  | {
      type: 'get'
      challenge: string
      rpId?: string
      allowCredentials: string[]
    }

export type PasskeyResult =
  | { fallback: true }
  | { error: { name: string; message: string } }
  | {
      create: {
        id: string
        clientDataJSON: string
        attestationObject: string
        authenticatorData: string
        publicKey: string
        publicKeyAlgorithm: number
        transports: string[]
        clientExtensionResults: { credProps?: { rk: boolean } }
      }
    }
  | {
      get: {
        id: string
        clientDataJSON: string
        authenticatorData: string
        signature: string
        userHandle: string
      }
    }

type Caller = {
  origin: string
  host: string
  crossOrigin: boolean
  topOrigin: string
  /** Permissions Policy of the document: publickey-credentials-create / -get */
  allows: { create: boolean; get: boolean }
}

// ── store ────────────────────────────────────────────────────────────────────

/** Missing file means no passkeys. A broken file throws, so a write never replaces keys we could not read. */
export function readPasskeys({ file = PASSKEYS_FILE }: { file?: string } = {}): StoredPasskey[] {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return parsePasskeys({ data: JSON.parse(text), source: file })
}

/** Validates a passkeys file or `playwriter passkey export` output. Throws on any unusable entry. */
export function parsePasskeys({ data, source }: { data: Partial<PasskeysFile> | undefined; source: string }): StoredPasskey[] {
  const passkeys = data?.passkeys
  if (!Array.isArray(passkeys)) throw new Error(`${source} has no "passkeys" array`)
  for (const passkey of passkeys) {
    const missing = PASSKEY_STRING_FIELDS.filter((field) => typeof passkey?.[field] !== 'string')
    if (missing.length) throw new Error(`${source}: passkey ${passkey?.id ?? '?'} has no ${missing.join(', ')}`)
    if (!isBase64Url(passkey.id) || !passkey.id || !isBase64Url(passkey.userHandle) || !passkey.userHandle) {
      throw new Error(`${source}: passkey ${passkey.id} has an id or userHandle that is not base64url`)
    }
    if (!isP256PrivateKey(passkey.privateKey)) throw new Error(`${source}: passkey ${passkey.id} has no P-256 privateKey`)
  }
  return passkeys
}

const PASSKEY_STRING_FIELDS = ['id', 'rpId', 'userHandle', 'userName', 'userDisplayName', 'privateKey', 'createdAt'] as const
const BASE64URL = /^[A-Za-z0-9_-]*$/

function isBase64Url(value: string): boolean {
  return typeof value === 'string' && BASE64URL.test(value)
}

function isP256PrivateKey(value: string): boolean {
  if (!isBase64Url(value)) return false
  try {
    const key = crypto.createPrivateKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'pkcs8' })
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
  } catch {
    return false
  }
}

/**
 * The binding is a page global, so any page script can call it with any value. Returns a
 * request with only known fields of the right type, or undefined.
 */
export function parseRequest(value: PasskeyRequest | undefined): PasskeyRequest | undefined {
  const isString = (v: string | undefined) => typeof v === 'string'
  const isBase64UrlList = (v: string[] | undefined) => Array.isArray(v) && v.every((item) => isBase64Url(item))
  if (value?.type === 'create') {
    const { challenge, rp, user, pubKeyCredParams, excludeCredentials, credProps } = value
    const valid =
      isBase64Url(challenge) &&
      (rp?.id === undefined || isString(rp.id)) &&
      isString(rp?.name) &&
      isBase64Url(user?.id) &&
      user.id.length > 0 &&
      isString(user.name) &&
      isString(user.displayName) &&
      Array.isArray(pubKeyCredParams) &&
      pubKeyCredParams.every((p) => isString(p?.type) && typeof p.alg === 'number') &&
      isBase64UrlList(excludeCredentials) &&
      typeof credProps === 'boolean'
    if (!valid) return undefined
    return {
      type: 'create',
      challenge,
      rp: { id: rp.id, name: rp.name },
      user: { id: user.id, name: user.name, displayName: user.displayName },
      pubKeyCredParams: pubKeyCredParams.map((p) => ({ type: p.type, alg: p.alg })),
      excludeCredentials,
      credProps,
    }
  }
  if (value?.type === 'get') {
    const { challenge, rpId, allowCredentials } = value
    if (!isBase64Url(challenge) || (rpId !== undefined && !isString(rpId)) || !isBase64UrlList(allowCredentials)) return undefined
    return { type: 'get', challenge, rpId, allowCredentials }
  }
  return undefined
}

/** Atomic write: temp file, fsync, rename, then fsync the folder so the rename survives a crash. Hold the lock. */
function writePasskeys({ file, passkeys }: { file: string; passkeys: StoredPasskey[] }): void {
  const dir = path.dirname(file)
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  const data: PasskeysFile = { passkeys }
  const fd = fs.openSync(tmp, 'w', PRIVATE_FILE_MODE)
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
  // Windows cannot open a folder to fsync it
  if (process.platform === 'win32') return
  const dirFd = fs.openSync(dir, 'r')
  try {
    fs.fsyncSync(dirFd)
  } finally {
    fs.closeSync(dirFd)
  }
}

/**
 * Runs a read-modify-write of the file while holding `<file>.lock`, so the relay and the CLI
 * (or two relays) never drop each other's keys. Blocks the thread while waiting: writes are rare
 * and take milliseconds.
 */
function withPasskeysLock<T>({ file, fn }: { file: string; fn: () => T }): T {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE })
  const lock = `${file}.lock`
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', PRIVATE_FILE_MODE))
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const lockedAt = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()
      // A holder that crashed leaves the lock behind
      if (Date.now() - lockedAt > LOCK_STALE_MS) {
        fs.rmSync(lock, { force: true })
        continue
      }
      if (Date.now() > deadline) throw new Error(`${lock} is held by another process. Delete it if no Playwriter process is running.`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmSync(lock, { force: true })
  }
}

/** Adds the passkeys of an export whose id is not stored yet. Returns how many were added. */
export function importPasskeys({ file = PASSKEYS_FILE, data, source }: { file?: string; data: Partial<PasskeysFile> | undefined; source: string }): {
  added: number
  total: number
} {
  const passkeys = parsePasskeys({ data, source })
  return withPasskeysLock({
    file,
    fn: () => {
      const current = readPasskeys({ file })
      const known = new Set(current.map((p) => p.id))
      const added = passkeys.filter((p) => {
        if (known.has(p.id)) return false
        known.add(p.id)
        return true
      })
      if (added.length) writePasskeys({ file, passkeys: [...current, ...added] })
      return { added: added.length, total: passkeys.length }
    },
  })
}

export function deletePasskey({ file = PASSKEYS_FILE, id }: { file?: string; id: string }): boolean {
  return withPasskeysLock({
    file,
    fn: () => {
      const current = readPasskeys({ file })
      const rest = current.filter((p) => p.id !== id)
      if (rest.length === current.length) return false
      writePasskeys({ file, passkeys: rest })
      return true
    },
  })
}

// ── authenticator ────────────────────────────────────────────────────────────

/** WebAuthn "is a registrable domain suffix of or equal to", with the public suffix list. */
export function isValidRpId({ rpId, host }: { rpId: string; host: string }): boolean {
  if (host !== rpId && !host.endsWith(`.${rpId}`)) return false
  if (rpId === 'localhost') return true
  const parsed = parseDomain(rpId, { allowPrivateDomains: true })
  // a public suffix (com, github.io) or an IP address cannot be an rpId
  return !parsed.isIp && parsed.domain !== null
}

function webAuthnError(name: string, message: string): PasskeyResult {
  return { error: { name, message: `Playwriter passkeys: ${message}` } }
}

function clientDataJSON({ type, challenge, caller }: { type: string; challenge: string; caller: Caller }): Buffer {
  // Key order follows the spec's serialization, some servers compare it byte for byte
  const topOrigin = caller.crossOrigin ? caller.topOrigin : undefined
  return Buffer.from(JSON.stringify({ type, challenge, origin: caller.origin, crossOrigin: caller.crossOrigin, topOrigin }))
}

export function makeCredential({
  request,
  caller,
  file = PASSKEYS_FILE,
}: {
  request: Extract<PasskeyRequest, { type: 'create' }>
  caller: Caller
  file?: string
}): { result: PasskeyResult; passkey?: StoredPasskey } {
  if (caller.crossOrigin) {
    return { result: webAuthnError('NotAllowedError', 'registering from a cross-origin iframe is not supported') }
  }
  const rpId = request.rp.id || caller.host
  if (!isValidRpId({ rpId, host: caller.host })) {
    return { result: webAuthnError('SecurityError', `rp.id "${rpId}" is not valid for ${caller.origin}`) }
  }
  // An empty list means the defaults (ES256 and RS256)
  const supportsEs256 =
    request.pubKeyCredParams.length === 0 || request.pubKeyCredParams.some((p) => p.type === 'public-key' && p.alg === ES256)
  if (!supportsEs256) {
    return { result: webAuthnError('NotSupportedError', 'the site does not accept ES256 keys') }
  }
  return withPasskeysLock({ file, fn: () => createAndStore({ request, caller, rpId, file }) })
}

function createAndStore({
  request,
  caller,
  rpId,
  file,
}: {
  request: Extract<PasskeyRequest, { type: 'create' }>
  caller: Caller
  rpId: string
  file: string
}): { result: PasskeyResult; passkey?: StoredPasskey } {
  const stored = readPasskeys({ file })
  const excluded = new Set(request.excludeCredentials)
  if (stored.some((p) => p.rpId === rpId && excluded.has(p.id))) {
    return { result: webAuthnError('InvalidStateError', 'a Playwriter passkey for this account already exists') }
  }

  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const credentialId = crypto.randomBytes(CREDENTIAL_ID_BYTES)
  const passkey: StoredPasskey = {
    id: credentialId.toString('base64url'),
    rpId,
    userHandle: request.user.id,
    userName: request.user.name,
    userDisplayName: request.user.displayName,
    privateKey: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    createdAt: new Date().toISOString(),
  }
  const attestedCredentialData = Buffer.concat([
    AAGUID,
    u16(credentialId.length),
    credentialId,
    coseEs256PublicKey(pair.publicKey),
  ])
  const authData = Buffer.concat([
    sha256(Buffer.from(rpId)),
    Buffer.from([ASSERTION_FLAGS | FLAG_ATTESTED_DATA]),
    u32(0),
    attestedCredentialData,
  ])
  const attestationObject = cborMap([
    [cborText('fmt'), cborText('none')],
    [cborText('attStmt'), cborMap([])],
    [cborText('authData'), cborBytes(authData)],
  ])

  // Disk first: if this fails the site gets an error and never stores a key we lack.
  // Validated like a file read, so a bad entry can never make the whole file unreadable.
  writePasskeys({ file, passkeys: [...stored, ...parsePasskeys({ data: { passkeys: [passkey] }, source: 'new passkey' })] })

  return {
    passkey,
    result: {
      create: {
        id: passkey.id,
        clientDataJSON: clientDataJSON({ type: 'webauthn.create', challenge: request.challenge, caller }).toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        publicKeyAlgorithm: ES256,
        transports: ['hybrid', 'internal'],
        clientExtensionResults: request.credProps ? { credProps: { rk: true } } : {},
      },
    },
  }
}

export function getAssertion({
  request,
  caller,
  file = PASSKEYS_FILE,
}: {
  request: Extract<PasskeyRequest, { type: 'get' }>
  caller: Caller
  file?: string
}): { result: PasskeyResult; passkey?: StoredPasskey } {
  const rpId = request.rpId || caller.host
  if (!isValidRpId({ rpId, host: caller.host })) {
    return { result: webAuthnError('SecurityError', `rpId "${rpId}" is not valid for ${caller.origin}`) }
  }
  const forSite = readPasskeys({ file }).filter((p) => p.rpId === rpId)
  const allowed = new Set(request.allowCredentials)
  // Newest first: with several accounts and no allow list, the last registered one signs
  const passkey = forSite.reverse().find((p) => allowed.size === 0 || allowed.has(p.id))
  if (!passkey) return { result: { fallback: true } }

  const authData = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([ASSERTION_FLAGS]), u32(0)])
  const clientData = clientDataJSON({ type: 'webauthn.get', challenge: request.challenge, caller })
  const privateKey = crypto.createPrivateKey({ key: Buffer.from(passkey.privateKey, 'base64url'), format: 'der', type: 'pkcs8' })
  // Node signs ECDSA as DER, the encoding WebAuthn expects for ES256
  const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientData)]), privateKey)
  return {
    passkey,
    result: {
      get: {
        id: passkey.id,
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
        userHandle: passkey.userHandle,
      },
    },
  }
}

/**
 * Origin and ancestors come from Playwright's frame tree, which the page cannot fake. The URL
 * origin must also equal the document's real origin, read in an isolated world: a sandboxed
 * document (iframe sandbox, CSP sandbox) has an opaque origin despite its https URL.
 */
async function callerFromFrame(frame: Frame): Promise<Caller | Error> {
  const url = safeUrl(frame.url())
  if (!url || url.origin === 'null') return new Error(`frame has no origin (${frame.url()})`)
  const isLocalhost = url.hostname === 'localhost' || url.hostname.endsWith('.localhost')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
    return new Error(`${url.origin} is not a secure context`)
  }
  const doc = await readDocument(frame)
  if (doc.origin !== url.origin) return new Error(`document origin ${doc.origin} differs from ${url.origin}`)
  if (!doc.secure) return new Error(`${url.origin} is not a secure context`)
  let top = frame
  let crossOrigin = false
  for (let parent = frame.parentFrame(); parent; parent = parent.parentFrame()) {
    top = parent
    if (safeUrl(parent.url())?.origin !== url.origin) crossOrigin = true
  }
  return { origin: url.origin, host: url.hostname, crossOrigin, topOrigin: safeUrl(top.url())?.origin ?? 'null', allows: doc.allows }
}

type FrameSession = { send(method: string, params?: object): Promise<any> }
// Cached: each getExistingCDPSession call adds an event forwarder for good
const frameSessions = new WeakMap<Frame, Promise<FrameSession>>()

// document.featurePolicy is Chrome's API for the Permissions Policy of a document
const READ_DOCUMENT_JS = dedent`
  ({
    origin: self.origin,
    secure: self.isSecureContext,
    allows: {
      create: document.featurePolicy?.allowsFeature('publickey-credentials-create') ?? true,
      get: document.featurePolicy?.allowsFeature('publickey-credentials-get') ?? true,
    },
  })
`

async function readDocument(frame: Frame): Promise<{ origin: string; secure: boolean; allows: Caller['allows'] }> {
  let session = frameSessions.get(frame)
  if (!session) {
    const page = frame.page()
    // Only out-of-process iframes have their own session, the other frames use the page's one
    session = (page.context().getExistingCDPSession(frame) as Promise<FrameSession>).catch(() => getCDPSessionForPage({ page }))
    frameSessions.set(frame, session)
  }
  const cdp = await session
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: frame.frameId(),
    worldName: PLAYWRITER_WORLD_NAME,
  })
  const { result } = await cdp.send('Runtime.evaluate', { expression: READ_DOCUMENT_JS, contextId: executionContextId, returnByValue: true })
  return result.value
}

function safeUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

// ── page wiring ──────────────────────────────────────────────────────────────

const enabledPages = new WeakSet<Page>()

/**
 * Makes Playwriter the passkey provider for this tab and its iframes, until the tab
 * closes. `create()` always makes a Playwriter passkey. `get()` signs with a stored
 * Playwriter passkey for the site, or falls back to Chrome when there is none.
 */
export async function enablePasskeys({
  page,
  file = PASSKEYS_FILE,
  log = () => {},
}: {
  page: Page
  file?: string
  log?: (message: string) => void
}): Promise<void> {
  if (enabledPages.has(page)) return
  enabledPages.add(page)
  await page.exposeBinding(BINDING_NAME, async ({ frame }: { frame: Frame }, raw: PasskeyRequest | undefined) => {
    const request = parseRequest(raw)
    if (!request) return webAuthnError('TypeError', 'invalid request')
    const caller = await callerFromFrame(frame).catch((error: Error) => error)
    if (caller instanceof Error) return webAuthnError('SecurityError', caller.message)
    if (!caller.allows[request.type]) {
      return webAuthnError('NotAllowedError', `publickey-credentials-${request.type} is disabled by the Permissions Policy of ${caller.origin}`)
    }
    try {
      if (request.type === 'create') {
        const { result, passkey } = makeCredential({ request, caller, file })
        if (passkey) log(`[passkeys] created passkey ${passkey.id} for ${passkey.rpId} user "${passkey.userName}" on ${caller.origin}`)
        return result
      }
      const { result, passkey } = getAssertion({ request, caller, file })
      if (passkey) log(`[passkeys] signed in with passkey ${passkey.id} for ${passkey.rpId} on ${caller.origin}`)
      return result
    } catch (error) {
      log(`[passkeys] ${caller.origin}: ${error instanceof Error ? error.message : String(error)}`)
      return webAuthnError('NotAllowedError', error instanceof Error ? error.message : String(error))
    }
  })
  const script = `(${PASSKEY_OVERRIDE_JS})(${JSON.stringify(BINDING_NAME)})`
  await page.addInitScript({ content: script })
  // The init script only runs on the next navigation, so patch the documents already open
  await Promise.all(
    page.frames().map((frame) => {
      return frame.evaluate(script).catch((error) => {
        if (!frame.isDetached()) log(`[passkeys] could not patch frame ${frame.url()}: ${error.message}`)
      })
    }),
  )
}

// Runs in the page's main world. A plain JS string, not a serialized TS function: tsx and
// esbuild add `__name()` helpers to functions, which do not exist in the page.
const PASSKEY_OVERRIDE_JS = dedent`
  (bindingName) => {
    const binding = globalThis[bindingName]
    const credentials = globalThis.navigator?.credentials
    const marker = Symbol.for('playwriter.passkeys')
    if (typeof binding !== 'function' || !credentials || credentials[marker]) return
    Object.defineProperty(credentials, marker, { value: true })

    const nativeCreate = credentials.create.bind(credentials)
    const nativeGet = credentials.get.bind(credentials)

    const toB64 = (value) => {
      if (!value) return ''
      const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      let text = ''
      for (const byte of bytes) text += String.fromCharCode(byte)
      return btoa(text).split('+').join('-').split('/').join('_').split('=').join('')
    }
    const fromB64 = (text) => {
      const binary = atob(text.split('-').join('+').split('_').join('/'))
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return bytes.buffer
    }
    const withProto = (object, ctor) => {
      if (ctor?.prototype) Object.setPrototypeOf(object, ctor.prototype)
      return object
    }
    // Calls Node unless the site's signal aborts first
    const ask = (request, signal) => {
      if (signal?.aborted) return Promise.reject(signal.reason)
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        binding(request).then(resolve, reject)
      })
    }
    const fail = (error) => new DOMException(error.message, error.name)
    // Resolves on the next real click or key press, like a user picking a passkey from autofill.
    // Not navigator.userActivation: Playwright's evaluate (passkeys.enable itself) counts as one.
    const userActivation = (signal) => {
      return new Promise((resolve, reject) => {
        const done = (event) => {
          if (!event.isTrusted) return
          removeEventListener('pointerdown', done, true)
          removeEventListener('keydown', done, true)
          resolve()
        }
        addEventListener('pointerdown', done, true)
        addEventListener('keydown', done, true)
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    const credential = ({ id, response, extensionResults, json }) => {
      return withProto(
        {
          id,
          rawId: fromB64(id),
          type: 'public-key',
          authenticatorAttachment: 'platform',
          response,
          getClientExtensionResults: () => extensionResults,
          toJSON: () => json,
        },
        globalThis.PublicKeyCredential,
      )
    }

    credentials.create = async function create(options) {
      const pk = options?.publicKey
      // Conditional create (automatic passkey upgrade) stays with Chrome: it would make a key with no click
      if (!pk || options.mediation === 'conditional') return nativeCreate(options)
      const result = await ask(
        {
          type: 'create',
          challenge: toB64(pk.challenge),
          rp: { id: pk.rp?.id, name: pk.rp?.name ?? '' },
          user: { id: toB64(pk.user?.id), name: pk.user?.name ?? '', displayName: pk.user?.displayName ?? '' },
          pubKeyCredParams: (pk.pubKeyCredParams ?? []).map((p) => ({ type: p.type, alg: p.alg })),
          excludeCredentials: (pk.excludeCredentials ?? []).map((c) => toB64(c.id)),
          credProps: Boolean(pk.extensions?.credProps),
        },
        options.signal,
      )
      if (result.error) throw fail(result.error)
      const r = result.create
      const responseJSON = {
        clientDataJSON: r.clientDataJSON,
        attestationObject: r.attestationObject,
        authenticatorData: r.authenticatorData,
        publicKey: r.publicKey,
        publicKeyAlgorithm: r.publicKeyAlgorithm,
        transports: r.transports,
      }
      const response = withProto(
        {
          clientDataJSON: fromB64(r.clientDataJSON),
          attestationObject: fromB64(r.attestationObject),
          getTransports: () => [...r.transports],
          getAuthenticatorData: () => fromB64(r.authenticatorData),
          getPublicKey: () => fromB64(r.publicKey),
          getPublicKeyAlgorithm: () => r.publicKeyAlgorithm,
          toJSON: () => responseJSON,
        },
        globalThis.AuthenticatorAttestationResponse,
      )
      return credential({
        id: r.id,
        response,
        extensionResults: r.clientExtensionResults,
        json: { id: r.id, rawId: r.id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: r.clientExtensionResults, response: responseJSON },
      })
    }

    credentials.get = async function get(options) {
      const pk = options?.publicKey
      if (!pk) return nativeGet(options)
      // Autofill (conditional) requests wait for a click or key press, so a page load never signs in
      if (options.mediation === 'conditional') await userActivation(options.signal)
      const result = await ask(
        {
          type: 'get',
          challenge: toB64(pk.challenge),
          rpId: pk.rpId,
          allowCredentials: (pk.allowCredentials ?? []).map((c) => toB64(c.id)),
        },
        options.signal,
      )
      if (result.fallback) return nativeGet(options)
      if (result.error) throw fail(result.error)
      const r = result.get
      const responseJSON = {
        clientDataJSON: r.clientDataJSON,
        authenticatorData: r.authenticatorData,
        signature: r.signature,
        userHandle: r.userHandle,
      }
      const response = withProto(
        {
          clientDataJSON: fromB64(r.clientDataJSON),
          authenticatorData: fromB64(r.authenticatorData),
          signature: fromB64(r.signature),
          userHandle: fromB64(r.userHandle),
          toJSON: () => responseJSON,
        },
        globalThis.AuthenticatorAssertionResponse,
      )
      return credential({
        id: r.id,
        response,
        extensionResults: {},
        json: { id: r.id, rawId: r.id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {}, response: responseJSON },
      })
    }
  }
`

// ── encoding ─────────────────────────────────────────────────────────────────

function sha256(data: Buffer): Buffer {
  return crypto.createHash('sha256').update(data).digest()
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(n)
  return b
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}

// Minimal CBOR: only what COSE keys and the attestation object need
function cborHead(major: number, value: number): Buffer {
  const m = major << 5
  if (value < 24) return Buffer.from([m | value])
  if (value < 0x100) return Buffer.from([m | 24, value])
  if (value < 0x10000) return Buffer.from([m | 25, value >> 8, value & 0xff])
  return Buffer.from([m | 26, value >>> 24, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff])
}
const cborUint = (v: number) => cborHead(0, v)
const cborNegative = (v: number) => cborHead(1, -1 - v)
const cborBytes = (b: Buffer) => Buffer.concat([cborHead(2, b.length), b])
function cborText(s: string): Buffer {
  const b = Buffer.from(s, 'utf8')
  return Buffer.concat([cborHead(3, b.length), b])
}
function cborMap(entries: [Buffer, Buffer][]): Buffer {
  return Buffer.concat([cborHead(5, entries.length), ...entries.flat()])
}

function coseEs256PublicKey(publicKey: crypto.KeyObject): Buffer {
  const jwk = publicKey.export({ format: 'jwk' })
  return cborMap([
    [cborUint(1), cborUint(2)], // kty: EC2
    [cborUint(3), cborNegative(ES256)], // alg: ES256
    [cborNegative(-1), cborUint(1)], // crv: P-256
    [cborNegative(-2), cborBytes(Buffer.from(jwk.x!, 'base64url'))],
    [cborNegative(-3), cborBytes(Buffer.from(jwk.y!, 'base64url'))],
  ])
}
