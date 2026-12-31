// Playwriter passkeys against a real WebAuthn server library (@simplewebauthn/server):
// register, then sign in from a fresh tab that only has the key file. Also checks that a
// page cannot get a signature for another site. Background tabs in the user's Chrome are
// not covered here: headless pages are always visible.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from '@xmorse/playwright-core'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { enablePasskeys, readPasskeys } from './passkeys.js'

const RP_ID = 'localhost'

describe('passkeys', () => {
  let browser: Browser
  let server: http.Server
  let origin: string
  let file: string

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      if (req.url === '/sandboxed') return res.end('<!doctype html><iframe sandbox="allow-scripts" src="/"></iframe>')
      res.end('<!doctype html><title>passkey test</title>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server has no port')
    origin = `http://localhost:${address.port}`
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-passkeys-')), 'passkeys.json')
    browser = await chromium.launch({ headless: true })
  })

  afterAll(async () => {
    await browser?.close()
    server?.close()
  })

  async function newPasskeyPage(): Promise<Page> {
    const page = await browser.newPage()
    await page.goto(origin)
    await enablePasskeys({ page, file })
    return page
  }

  it('registers, then signs in from another background tab with the key from disk', async () => {
    const registration = await generateRegistrationOptions({
      rpName: 'Test',
      rpID: RP_ID,
      userName: 'agent@example.com',
      attestationType: 'direct',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    })
    const first = await newPasskeyPage()
    const created = await first.evaluate(async (json) => {
      const credential: any = await (navigator as any).credentials.create({
        publicKey: (globalThis as any).PublicKeyCredential.parseCreationOptionsFromJSON(json as any),
      })
      return {
        json: credential.toJSON(),
        isCredential: credential instanceof (globalThis as any).PublicKeyCredential,
        transports: credential.response.getTransports(),
      }
    }, registration)
    expect({ isCredential: created.isCredential, transports: created.transports }).toMatchInlineSnapshot(`
      {
        "isCredential": true,
        "transports": [
          "hybrid",
          "internal",
        ],
      }
    `)
    const verified = await verifyRegistrationResponse({
      response: created.json,
      expectedChallenge: registration.challenge,
      expectedOrigin: origin,
      expectedRPID: RP_ID,
      requireUserVerification: true,
    })
    expect(verified.verified).toBe(true)
    await first.close()

    const stored = readPasskeys({ file })
    expect(stored.map((p) => ({ rpId: p.rpId, userName: p.userName, id: p.id === created.json.id }))).toMatchInlineSnapshot(`
      [
        {
          "id": true,
          "rpId": "localhost",
          "userName": "agent@example.com",
        },
      ]
    `)
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600)

    // A fresh tab knows nothing but the file
    const second = await newPasskeyPage()
    const credential = verified.registrationInfo!.credential
    for (const allowCredentials of [[], [{ id: credential.id }]]) {
      const authentication = await generateAuthenticationOptions({ rpID: RP_ID, allowCredentials, userVerification: 'required' })
      const asserted = await second.evaluate(async (json) => {
        const result: any = await (navigator as any).credentials.get({
          publicKey: (globalThis as any).PublicKeyCredential.parseRequestOptionsFromJSON(json as any),
        })
        return { json: result.toJSON() }
      }, authentication)
      const signedIn = await verifyAuthenticationResponse({
        response: asserted.json,
        expectedChallenge: authentication.challenge,
        expectedOrigin: origin,
        expectedRPID: RP_ID,
        credential,
        requireUserVerification: true,
      })
      expect(signedIn.verified).toBe(true)
    }

    // Autofill (conditional) sign-in is answered after the first click, like picking from autofill
    const conditional = await generateAuthenticationOptions({ rpID: RP_ID })
    await second.evaluate((json) => {
      ;(window as any).conditional = (navigator as any).credentials.get({
        mediation: 'conditional',
        publicKey: (globalThis as any).PublicKeyCredential.parseRequestOptionsFromJSON(json as any),
      })
    }, conditional)
    await second.mouse.click(1, 1)
    const fromAutofill = await second.evaluate(async () => ((await (window as any).conditional) as any).toJSON())
    const autofillVerified = await verifyAuthenticationResponse({
      response: fromAutofill,
      expectedChallenge: conditional.challenge,
      expectedOrigin: origin,
      expectedRPID: RP_ID,
      credential,
    })
    expect(autofillVerified.verified).toBe(true)

    // Registering the same account again is refused, like a real authenticator
    const again = await generateRegistrationOptions({
      rpName: 'Test',
      rpID: RP_ID,
      userName: 'agent@example.com',
      excludeCredentials: [{ id: credential.id }],
    })
    const excluded = await second.evaluate(async (json) => {
      return (navigator as any).credentials
        .create({ publicKey: (globalThis as any).PublicKeyCredential.parseCreationOptionsFromJSON(json as any) })
        .then(() => 'created', (error: DOMException) => error.name)
    }, again)
    expect(excluded).toBe('InvalidStateError')
    await second.close()
  })

  it('never signs for a site other than the document origin', async () => {
    const page = await newPasskeyPage()
    const results = await page.evaluate(async () => {
      const challenge = new Uint8Array(32)
      const otherSite = await (navigator as any).credentials
        .get({ publicKey: { challenge, rpId: 'npmjs.com' } })
        .then(() => 'signed', (error: DOMException) => error.name)
      // Calling the binding directly with a forged origin changes nothing: Node reads the frame
      const forged = await (window as any).__playwriterPasskey({
        type: 'get',
        origin: 'https://www.npmjs.com',
        challenge: 'AAAA',
        rpId: 'npmjs.com',
        allowCredentials: [],
      })
      return { otherSite, forged: forged.error?.name }
    })
    expect(results).toMatchInlineSnapshot(`
      {
        "forged": "SecurityError",
        "otherSite": "SecurityError",
      }
    `)

    // A sandboxed document has an opaque origin, even though its URL is localhost
    await page.goto(`${origin}/sandboxed`)
    const sandboxed = page.frames().find((frame) => frame !== page.mainFrame())!
    await sandboxed.waitForLoadState()
    const fromSandbox = await sandboxed.evaluate(async () => {
      return (navigator as any).credentials
        .get({ publicKey: { challenge: new Uint8Array(32) } })
        .then(() => 'signed', (error: DOMException) => `${error.name}: ${error.message}`)
    })
    expect(fromSandbox.replace(origin, '<origin>')).toMatchInlineSnapshot(`"SecurityError: Playwriter passkeys: document origin null differs from <origin>"`)
    await page.close()
  })
})
