import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@dsmatrix/protocol'

export const ORCHESTRATOR_TOKEN = 'orch-phase2-e2e-secret-token-0123456789abcdef'
export const SERVER_SECRET = 'w'.repeat(48)

export function extractCookies(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  return raw.map((c) => c.split(';')[0]).filter(Boolean)
}

export function mergeCookies(existing, incoming) {
  const map = new Map()
  for (const part of existing.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
  }
  for (const item of incoming) {
    const eq = item.indexOf('=')
    if (eq > 0) map.set(item.slice(0, eq), item.slice(eq + 1))
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

export function extractFlowId(html) {
  const match = /name="flow"\s+value="([^"]+)"/u.exec(html)
  assert.ok(match !== null && match[1], 'expected hidden flow in sign-in page HTML')
  return match[1]
}

export async function adminJson(base, cookie, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  if (text.trim() !== '') {
    try {
      json = JSON.parse(text)
    } catch (_nonJsonAdmin) {
      // Surface raw text when response is non-JSON.
    }
  }
  return { status: res.status, json, text, cookies: extractCookies(res) }
}

export async function signedApiCall(base, session, method, path, body, protocolVersion = PROTOCOL_VERSION) {
  const rawBody = body === undefined ? '' : JSON.stringify(body)
  const pathname = new URL(path, 'http://localhost').pathname
  const proof = createDeviceProof(session.privateKey, method, pathname, Date.now(), rawBody)
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      [DEVICE_ID_HEADER]: session.deviceId,
      [DEVICE_PROOF_HEADER]: proof,
      [PROTOCOL_HEADER]: String(protocolVersion),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: rawBody } : {}),
  })
  const text = await res.text()
  let json = null
  if (text.trim() !== '') {
    try {
      json = JSON.parse(text)
    } catch (_nonJsonApi) {
      // Non-JSON payload kept as text.
    }
  }
  return { status: res.status, json, text, headers: res.headers }
}

export async function webDevSignIn(base, email, returnTo = '/app') {
  const loginRes = await fetch(base + `/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`, {
    redirect: 'manual',
  })
  assert.equal(loginRes.status, 200, `web-login page should return 200 for ${email}`)
  const html = await loginRes.text()
  const flowId = extractFlowId(html)
  const flowCookie = mergeCookies('', extractCookies(loginRes))
  const postRes = await fetch(base + '/v1/auth/dev', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: flowCookie,
    },
    body: new URLSearchParams({ flow: flowId, email }).toString(),
  })
  assert.equal(postRes.status, 302, `web dev login for ${email} must redirect 302`)
  const webCookie = mergeCookies('', extractCookies(postRes))
  assert.ok(webCookie.includes('dsmatrix_web='), 'web dev login must set dsmatrix_web cookie')
  return webCookie
}

export function encodeWsTextFrame(text, masked = true) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.byteLength
  assert.ok(len < 126, 'test helper supports short frames (<126 bytes)')
  if (!masked) {
    return Buffer.concat([Buffer.from([0x81, len]), payload])
  }
  const mask = randomBytes(4)
  const maskedPayload = Buffer.alloc(len)
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = payload[i] ^ mask[i % 4]
  }
  return Buffer.concat([Buffer.from([0x81, 0x80 | len]), mask, maskedPayload])
}

export function decodeWsTextFrame(buf) {
  if (buf.byteLength < 2) return null
  const masked = (buf[1] & 0x80) !== 0
  const len = buf[1] & 0x7f
  const headerLen = 2 + (masked ? 4 : 0)
  if (buf.byteLength < headerLen + len) return null
  const data = Buffer.alloc(len)
  if (masked) {
    const mask = buf.subarray(2, 6)
    for (let i = 0; i < len; i += 1) {
      data[i] = buf[6 + i] ^ mask[i % 4]
    }
  } else {
    buf.copy(data, 0, 2, 2 + len)
  }
  return data.toString('utf8')
}

export async function openRawWsTunnel(baseUrl, path, cookieHeader) {
  const target = new URL(baseUrl)
  const key = randomBytes(16).toString('base64')
  const socket = net.connect({
    host: target.hostname,
    port: Number(target.port),
  })
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const reqText = [
    `GET ${path} HTTP/1.1`,
    `Host: ${target.host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    `Cookie: ${cookieHeader}`,
    '',
    '',
  ].join('\r\n')
  socket.write(reqText)

  let buf = Buffer.alloc(0)
  const headers = await new Promise((resolve, reject) => {
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx >= 0) {
        socket.off('data', onData)
        socket.off('error', onErr)
        const head = buf.subarray(0, idx).toString('latin1')
        buf = buf.subarray(idx + 4)
        resolve(head)
      }
    }
    const onErr = (err) => {
      socket.off('data', onData)
      reject(err)
    }
    socket.on('data', onData)
    socket.once('error', onErr)
  })
  return { socket, headers, initialTail: buf }
}
