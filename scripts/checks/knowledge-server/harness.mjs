import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@dsmatrix/protocol'

export let work = ''
export const pgUrl = process.env['DSMATRIX_CHECK_DATABASE_URL']
export let dbUrl = ''
export let kbDir = ''
export const tenantId = 'kb-check-' + Date.now()
export const secret = 'k'.repeat(40)

export function initHarness() {
  if (work !== '') return
  work = mkdtempSync(join(tmpdir(), 'dsmatrix-kb-server-'))
  dbUrl = pgUrl || ('sqlite:' + join(work, 'server.sqlite'))
  kbDir = join(work, 'knowledge-blobs')
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export async function createUpstreamStub() {
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url?.includes('/key/generate')) {
      res.end(JSON.stringify({ key: 'sk-litellm-stub-' + Date.now() }))
      return
    }
    res.end(JSON.stringify({ ok: true, choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(resolve)) }
}

export async function enrollDevice(base, email, protocol = PROTOCOL_VERSION) {
  const { generateKeyPairSync } = await import('node:crypto')
  const { createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, pkceChallenge } = await import('@dsmatrix/protocol')
  const verifier = 'v'.repeat(48)
  const start = await fetch(base + `${API.authorize}?response_type=code&client_id=dsmatrix&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&state=st1&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256`, { redirect: 'manual' })
  const flowCookie = start.headers.get('set-cookie')?.split(';')[0] ?? ''
  const html = await start.text()
  const flowId = /name="flow" value="([^"]+)"/.exec(html)?.[1] ?? ''
  assert.ok(flowId !== '', `expected flow id in authorize HTML (${start.status}): ${html.slice(0, 300)}`)
  const loginRes = await fetch(base + '/v1/auth/dev', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: flowCookie },
    body: new URLSearchParams({ flow: flowId, email }),
    redirect: 'manual',
  })
  const loc = loginRes.headers.get('location')
  assert.ok(loc, `dev login failed: ${loginRes.status} ${await loginRes.text()}`)
  const code = new URL(loc).searchParams.get('code')
  const tokenRes = await fetch(base + API.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:43210/callback', client_id: 'dsmatrix' }),
  })
  const tokens = await tokenRes.json()
  assert.equal(tokenRes.status, 200, JSON.stringify(tokens))
  const kp = generateKeyPairSync('ed25519')
  const pub = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const enrollBody = JSON.stringify({ publicKey: pub, platform: 'darwin', arch: 'arm64', clientVersion: '2.0.3', hostname: 'kb-host' })
  const enrollRes = await fetch(base + API.devices, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + tokens.access_token,
      [PROTOCOL_HEADER]: String(protocol),
    },
    body: enrollBody,
  })
  const enrolled = await enrollRes.json()
  assert.equal(enrollRes.status, 200, JSON.stringify(enrolled))
  const signedFetch = (method, path, body = '') => {
    const proof = createDeviceProof(kp.privateKey, method, path, Date.now(), body)
    return fetch(base + path, {
      method,
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        [DEVICE_ID_HEADER]: enrolled.deviceId,
        [DEVICE_PROOF_HEADER]: proof,
        [PROTOCOL_HEADER]: String(protocol),
        ...(body !== '' ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== '' ? { body } : {}),
    })
  }
  return { deviceId: enrolled.deviceId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, user: tokens.user, signedFetch }
}
