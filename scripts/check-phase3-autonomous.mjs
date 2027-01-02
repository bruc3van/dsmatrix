/**
 * Phase 3 zero-mock integration test suite (SQLite + PostgreSQL portable via `DSMATRIX_CHECK_DATABASE_URL`):
 * 1. Protocol v16 compose (`cua.mode`, `schedule`) vs Protocol v15 capability stripping.
 * 2. Member computer-node discovery/toggle, `POST /v1/runs`, strict per-device GUI serial FIFO via
 *    `POST /v1/device/runs/poll`, `awaiting_approval` & `awaiting_takeover` lease heartbeats,
 *    and member-owned artifact upload/download ACL (`200` owner, `403` non-owner).
 * 3. Remote approvals: DLP payload redaction, screenshot upload + `artifact_blobs` orphan GC protection,
 *    long-poll wakeup (`GET /v1/approvals/:id?waitMs=...`), `auditor` `403` enforcement, and member
 *    offboard reassignment (`approver_user_id = NULL` -> admin pool + `approval.reassigned` audit).
 * 4. Timed noVNC WebSocket proxy (`/v1/computer-nodes/:id/vnc`): real loopback TCP/WS upstream,
 *    HTTP `101 Switching Protocols` + bidirectional frames for authorized virtual-desktop initiator,
 *    `403` for `auditor` and physical desktop, instant tunnel termination on `resume`, and verified
 *    `takeover.vnc_connected` / `takeover.vnc_disconnected` hash-chain audit entries.
 * 5. Enterprise IM webhook ingress (`feishu`, `dingtalk`, `wecom`): real `node:crypto` encryption &
 *    signatures, tampered signature rejection, valid payload task dispatch, and outbound notification
 *    card delivery to a real local HTTP stub.
 */

import assert from 'node:assert/strict'
import { createCipheriv, createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  API,
  createDeviceProof,
  DEVICE_ID_HEADER,
  DEVICE_PROOF_HEADER,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  RUNNER_LEASE_HEADER,
  verifyDocument,
} from '@dsmatrix/protocol'
import {
  bootstrapManagedWorkspaceSession,
  deriveManagedMasterKey,
  UserSessionClient,
} from '@dsmatrix/runner'
import { createApp } from '../apps/server/src/app.ts'
import { putArtifactBlobFromBuffer, runAutomationRetention } from '../apps/server/src/artifacts.ts'
import { verifyAudit } from '../apps/server/src/audit.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { signVncLaunchTicket } from '../apps/server/src/web-proxy.ts'

function encodeMaskedWsBinary(payload) {
  const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d])
  const len = payload.byteLength
  const hdrLen = len < 126 ? 2 : 4
  const out = Buffer.allocUnsafe(hdrLen + 4 + len)
  out[0] = 0x82
  if (len < 126) {
    out[1] = 0x80 | len
  } else {
    out[1] = 0x80 | 126
    out.writeUInt16BE(len, 2)
  }
  mask.copy(out, hdrLen)
  for (let i = 0; i < len; i += 1) {
    out[hdrLen + 4 + i] = payload[i] ^ mask[i & 3]
  }
  return out
}

function decodeWsBinaryPayloads(raw) {
  const chunks = []
  let pos = 0
  while (pos + 2 <= raw.byteLength) {
    const b1 = raw[pos + 1]
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let off = pos + 2
    if (len === 126) {
      if (pos + 4 > raw.byteLength) break
      len = raw.readUInt16BE(pos + 2)
      off = pos + 4
    }
    const maskOff = off
    const dataOff = masked ? off + 4 : off
    if (dataOff + len > raw.byteLength) break
    const payload = Buffer.allocUnsafe(len)
    if (masked) {
      for (let i = 0; i < len; i += 1) {
        payload[i] = raw[dataOff + i] ^ raw[maskOff + (i & 3)]
      }
    } else {
      raw.copy(payload, 0, dataOff, dataOff + len)
    }
    chunks.push(payload)
    pos = dataOff + len
  }
  return Buffer.concat(chunks)
}

async function reqJson(baseUrl, method, path, body, headers = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  if (text.trim() !== '') {
    try { json = JSON.parse(text) } catch { json = text }
  }
  const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  return { status: res.status, json, text, setCookie, headers: res.headers }
}

function makeDeviceClient(baseUrl, accessToken, deviceId, privateKey, protocolVersion = PROTOCOL_VERSION) {
  async function call(method, pathWithQuery, body, extraHeaders = {}) {
    const rawBody = body === undefined ? '' : JSON.stringify(body)
    const pathname = new URL(pathWithQuery, 'http://localhost').pathname
    const proof = createDeviceProof(privateKey, method, pathname, Date.now(), rawBody)
    const res = await fetch(baseUrl + pathWithQuery, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        [DEVICE_ID_HEADER]: deviceId,
        [DEVICE_PROOF_HEADER]: proof,
        [PROTOCOL_HEADER]: String(protocolVersion),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: rawBody } : {}),
    })
    const text = await res.text()
    let json = null
    if (text.trim() !== '') {
      try { json = JSON.parse(text) } catch { json = text }
    }
    return { status: res.status, json, text, headers: res.headers }
  }

  async function uploadBinary(pathWithQuery, buf, contentType = 'application/octet-stream', extraHeaders = {}) {
    const digest = createHash('sha256').update(buf).digest('hex')
    const parsedUrl = new URL(pathWithQuery, 'http://localhost')
    const signedPath = parsedUrl.pathname + parsedUrl.search
    const proof = createDeviceProof(privateKey, 'POST', signedPath, Date.now(), digest)
    const res = await fetch(baseUrl + pathWithQuery, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        [DEVICE_ID_HEADER]: deviceId,
        [DEVICE_PROOF_HEADER]: proof,
        [PROTOCOL_HEADER]: String(protocolVersion),
        'content-type': contentType,
        'x-dsmatrix-content-sha256': digest,
        ...extraHeaders,
      },
      body: new Uint8Array(buf),
    })
    const text = await res.text()
    let json = null
    if (text.trim() !== '') {
      try { json = JSON.parse(text) } catch { json = text }
    }
    return { status: res.status, json, text }
  }

  return { call, uploadBinary }
}

function encryptWeCom(encodingAesKey, corpId, plaintext) {
  const aesKey = Buffer.from(`${encodingAesKey}=`, 'base64')
  const iv = aesKey.subarray(0, 16)
  const rand16 = randomBytes(16)
  const msgBuf = Buffer.from(plaintext, 'utf8')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(msgBuf.byteLength, 0)
  const corpBuf = Buffer.from(corpId, 'utf8')
  const raw = Buffer.concat([rand16, lenBuf, msgBuf, corpBuf])
  const padLen = 32 - (raw.byteLength % 32)
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-256-cbc', aesKey, iv)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64')
}

function encryptFeishu(encryptKey, plaintext) {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, encrypted]).toString('base64')
}

function openRawWebSocket(targetUrl, headers = {}) {
  const parsed = new URL(targetUrl)
  const wsKey = randomBytes(16).toString('base64')
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(parsed.port), parsed.hostname, () => {
      const lines = [
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
        `Host: ${parsed.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        `Origin: ${parsed.origin}`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ]
      sock.write(lines.join('\r\n'))
    })
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      sock.off('data', onData)
      const head = buf.subarray(0, idx).toString('utf8')
      const rest = buf.subarray(idx + 4)
      const statusMatch = /^HTTP\/1\.1\s+(\d+)/u.exec(head)
      const status = statusMatch ? Number(statusMatch[1]) : 0
      resolve({ status, head, rest, socket: sock })
    }
    sock.on('data', onData)
    sock.once('error', reject)
  })
}

describe('Phase 3 autonomous nodes, approvals, timed noVNC, and IM webhooks', () => {
  test('end-to-end Phase 3 control plane flows (SQLite / PostgreSQL)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-phase3-e2e-'))
    const dbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || `sqlite:${join(work, 'phase3.sqlite')}`
    const imOutboundHits = []
    const imStub = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        imOutboundHits.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 0, errcode: 0, tenant_access_token: 'stub-feishu-token', access_token: 'stub-wecom-token' }))
      })
    })
    await new Promise((ok) => imStub.listen(0, '127.0.0.1', ok))
    const imStubBase = `http://127.0.0.1:${String(imStub.address().port)}`

    // Real loopback HTTP orchestrator stub so web_workspace IM dispatch exercises wake-up gating.
    const orchestratorEnsures = []
    const orchestratorStub = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/healthz') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, runtime: 'runc', execNetwork: 'dsmatrix-exec-net', capabilities: { driver: 'docker', diskQuotaEnforced: false } }))
          return
        }
        const ensureMatch = /^\/v1\/workspaces\/([^/]+)\/ensure$/u.exec(url.pathname)
        if (req.method === 'POST' && ensureMatch) {
          const wsId = decodeURIComponent(ensureMatch[1])
          orchestratorEnsures.push({ workspaceId: wsId, body: Buffer.concat(chunks).toString('utf8') })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            workspaceId: wsId,
            status: 'running',
            internalEndpoint: 'http://127.0.0.1:3080',
          }))
          return
        }
        const statusMatch = /^\/v1\/workspaces\/([^/]+)\/status$/u.exec(url.pathname)
        if (req.method === 'GET' && statusMatch) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'not_found' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise((ok) => orchestratorStub.listen(0, '127.0.0.1', ok))
    const orchestratorBase = `http://127.0.0.1:${String(orchestratorStub.address().port)}`
    const orchestratorToken = 'o'.repeat(40)

    // Real loopback WebSocket echo server simulating websockify/noVNC inside virtual desktop container.
    const vncUpstreams = new Set()
    const vncServer = net.createServer((socket) => {
      vncUpstreams.add(socket)
      socket.on('close', () => { vncUpstreams.delete(socket) })
      let upgraded = false
      let acc = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        if (!upgraded) {
          acc = Buffer.concat([acc, chunk])
          const idx = acc.indexOf('\r\n\r\n')
          if (idx === -1) return
          upgraded = true
          const head = acc.subarray(0, idx).toString('utf8')
          const keyMatch = /sec-websocket-key:\s*([^\r\n]+)/iu.exec(head)
          const accept = createHash('sha1')
            .update((keyMatch?.[1]?.trim() ?? '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
            .digest('base64')
          socket.write(
            'HTTP/1.1 101 Switching Protocols\r\n'
            + 'Upgrade: websocket\r\n'
            + 'Connection: Upgrade\r\n'
            + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
          )
          const tail = acc.subarray(idx + 4)
          if (tail.byteLength > 0) socket.write(tail)
          return
        }
        socket.write(chunk)
      })
    })
    await new Promise((ok) => vncServer.listen(0, '127.0.0.1', ok))
    const vncEndpoint = `http://127.0.0.1:${String(vncServer.address().port)}`

    const feishuEncryptKey = 'feishu-test-encrypt-key-32bytes!'
    const feishuVerifyToken = 'feishu-verify-tok'
    const dingtalkSecret = 'dingtalk-app-secret-0123456789'
    const wecomToken = 'wecom-token-123'
    const wecomCorpId = 'ww_dsmatrix_demo'
    const wecomAesKey = randomBytes(32).toString('base64').replace(/=+$/u, '')

    let db
    let app
    try {
      const cfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: 'p'.repeat(48),
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_TENANT_ID: 'phase3-org',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-phase3',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb'),
        DSMATRIX_ORCHESTRATOR_URL: orchestratorBase,
        DSMATRIX_ORCHESTRATOR_TOKEN: orchestratorToken,
        FEISHU_ENCRYPT_KEY: feishuEncryptKey,
        FEISHU_VERIFICATION_TOKEN: feishuVerifyToken,
        FEISHU_APP_ID: 'cli_test_app',
        FEISHU_APP_SECRET: 'cli_test_secret',
        FEISHU_API_BASE: imStubBase,
        DINGTALK_WEBHOOK_SIGN_SECRET: dingtalkSecret,
        DINGTALK_CLIENT_ID: 'ding_client_id',
        DINGTALK_CLIENT_SECRET: dingtalkSecret,
        DINGTALK_API_BASE: imStubBase,
        WECOM_CALLBACK_TOKEN: wecomToken,
        WECOM_CALLBACK_AES_KEY: wecomAesKey,
        WECOM_CORP_ID: wecomCorpId,
        WECOM_AGENT_ID: '1000001',
        WECOM_SECRET: 'wecom-secret',
        WECOM_API_BASE: imStubBase,
      })
      db = await openDb(dbUrl)
      app = await createApp({ config: cfg, db })
      const base = await app.listen()
      cfg.publicUrl = base

      // Bootstrap admin + create alice (member), bob (member), auditor.
      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-phase3' })
      assert.equal(boot.status, 200)
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')
      await db.run("UPDATE tenants SET max_devices_per_user = 4 WHERE id = 'phase3-org'")

      const aliceRes = await reqJson(base, 'POST', '/admin/api/users', { name: 'Alice', email: 'alice@dsmatrix.example', role: 'member' }, { cookie: adminCookie })
      const bobRes = await reqJson(base, 'POST', '/admin/api/users', { name: 'Bob', email: 'bob@dsmatrix.example', role: 'member' }, { cookie: adminCookie })
      const auditorRes = await reqJson(base, 'POST', '/admin/api/users', { name: 'Auditor', email: 'auditor@dsmatrix.example', role: 'auditor' }, { cookie: adminCookie })
      assert.ok(aliceRes.status === 200 || aliceRes.status === 201)
      assert.ok(bobRes.status === 200 || bobRes.status === 201)
      assert.ok(auditorRes.status === 200 || auditorRes.status === 201)
      const aliceId = aliceRes.json.id
      const bobId = bobRes.json.id
      const auditorId = auditorRes.json.id

      const aliceUser = await app.store.user(aliceId)
      const bobUser = await app.store.user(bobId)
      const auditorUser = await app.store.user(auditorId)

      // 1. Protocol v16 compose vs Protocol v15 capability stripping.
      const profRes = await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'Phase 3 CUA & Schedule Policy',
        spec: {
          models: {
            providers: {
              corp: {
                api: 'openai-completions',
                baseURL: 'https://llm.dsmatrix.example/v1',
                models: [{ id: 'deepseek-chat' }],
              },
            },
            default: { provider: 'corp', model: 'deepseek-chat' },
          },
          cua: { mode: 'approval-required' },
          schedule: { personalEnabled: false },
        },
      }, { cookie: adminCookie })
      assert.ok(profRes.status === 200 || profRes.status === 201)
      const bindRes = await reqJson(base, 'POST', '/admin/api/bindings', {
        profileId: profRes.json.id,
        targetType: 'tenant',
      }, { cookie: adminCookie })
      assert.ok(bindRes.status === 200 || bindRes.status === 201)

      // Enroll 2 devices for Alice (virtual_desktop + physical desktop) and 1 device for Bob.
      const enrollDevice = async (user, kind, hostname) => {
        const keyPair = generateKeyPairSync('ed25519')
        const pubB64 = keyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
        const tok = await app.auth.issueWorkspaceBootstrapToken(user.id, `ws-${hostname}`)
        const consumed = await app.auth.consumeWorkspaceBootstrapToken(tok, `ws-${hostname}`)
        const enrolled = await reqJson(base, 'POST', API.devices, {
          publicKey: pubB64,
          deviceKind: kind,
          platform: 'linux',
          arch: 'x64',
          clientVersion: '2.4.0',
          hostname,
        }, { authorization: `Bearer ${consumed.accessToken}` })
        assert.ok(enrolled.status === 200 || enrolled.status === 201, `enroll failed: ${enrolled.text}`)
        return {
          deviceId: enrolled.json.deviceId,
          accessToken: consumed.accessToken,
          privateKey: keyPair.privateKey,
        }
      }

      const aliceVd = await enrollDevice(aliceUser, 'computer_node', 'alice-vd-01')
      const alicePhys = await enrollDevice(aliceUser, 'desktop', 'alice-mac-01')
      const bobDev = await enrollDevice(bobUser, 'desktop', 'bob-mac-01')

      const aliceVdV16 = makeDeviceClient(base, aliceVd.accessToken, aliceVd.deviceId, aliceVd.privateKey, 16)
      const aliceVdV15 = makeDeviceClient(base, aliceVd.accessToken, aliceVd.deviceId, aliceVd.privateKey, 15)
      const alicePhysClient = makeDeviceClient(base, alicePhys.accessToken, alicePhys.deviceId, alicePhys.privateKey, 16)
      const bobClient = makeDeviceClient(base, bobDev.accessToken, bobDev.deviceId, bobDev.privateKey, 16)

      const keys = await app.store.publicKeys()
      const ds16 = await aliceVdV16.call('GET', API.desiredState)
      assert.equal(ds16.status, 200)
      const v16Verified = verifyDocument(ds16.json, keys)
      assert.equal(v16Verified.ok, true)
      assert.equal(v16Verified.value.cua?.mode, 'approval-required', 'v16 client must receive cua.mode')
      assert.equal(v16Verified.value.schedule?.personalEnabled, false, 'v16 client must receive schedule.personalEnabled')

      const ds15 = await aliceVdV15.call('GET', API.desiredState)
      assert.equal(ds15.status, 200)
      const v15Verified = verifyDocument(ds15.json, keys)
      assert.equal(v15Verified.ok, true)
      assert.equal(v15Verified.value.cua?.mode, undefined, 'v15 client must strip cua.mode')
      assert.equal(v15Verified.value.schedule, undefined, 'v15 client must strip schedule')

      // Verify v15 compatibility when cua.mode === 'disabled' retains `{ disabled: true }`.
      const disabledProfRes = await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'V15 Disabled CUA Compat',
        spec: { cua: { mode: 'disabled' } },
      }, { cookie: adminCookie })
      assert.ok(disabledProfRes.status === 200 || disabledProfRes.status === 201)
      const disabledBindRes = await reqJson(base, 'POST', '/admin/api/bindings', {
        profileId: disabledProfRes.json.id,
        targetType: 'user',
        targetId: bobId,
      }, { cookie: adminCookie })
      assert.ok(disabledBindRes.status === 200 || disabledBindRes.status === 201)
      const bobV15 = makeDeviceClient(base, bobDev.accessToken, bobDev.deviceId, bobDev.privateKey, 15)
      const bobDs15 = await bobV15.call('GET', API.desiredState)
      assert.equal(bobDs15.status, 200)
      const bobV15Verified = verifyDocument(bobDs15.json, keys)
      assert.equal(bobV15Verified.ok, true)
      assert.equal(bobV15Verified.value.cua?.disabled, true, 'v15 client must retain cua.disabled=true when profile sets cua.mode=disabled')
      assert.equal(bobV15Verified.value.cua?.mode, undefined, 'v15 client must strip cua.mode')

      // Fail-closed IM config check: DingTalk webhook must stay disabled without explicit DINGTALK_WEBHOOK_SIGN_SECRET.
      const unconfiguredCfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: 'q'.repeat(48),
        DINGTALK_CLIENT_ID: 'only-oauth-id',
        DINGTALK_CLIENT_SECRET: 'only-oauth-secret',
        WECOM_CALLBACK_TOKEN: 'only-token-no-aes',
      })
      assert.equal(unconfiguredCfg.imWebhook?.dingtalk, undefined, 'dingtalk webhook must fail closed without explicit DINGTALK_WEBHOOK_SIGN_SECRET')
      assert.equal(unconfiguredCfg.imWebhook?.wecom, undefined, 'wecom webhook must fail closed without both token and AES key')
      assert.equal(unconfiguredCfg.imWebhook?.feishu, undefined, 'feishu webhook must fail closed without verification token or encrypt key')

      // Attach virtual_desktop workspace record to aliceVd with our real loopback VNC echo server.
      const nowMs = Date.now()
      await db.run(
        `INSERT INTO web_workspaces (
           id, tenant_id, user_id, device_id, workspace_kind, vnc_internal_endpoint, status, volume_ref,
           disk_quota_bytes, memory_limit_bytes, internal_endpoint,
           last_active_at, started_at, stopped_at, updated_at
         ) VALUES ($1, $2, $3, $4, 'virtual_desktop', $5, 'running', 'vol-alice-vd', 5368709120, 4294967296, 'http://127.0.0.1:3080', $6, $6, NULL, $6)`,
        ['ws-alice-vd', 'phase3-org', aliceId, aliceVd.deviceId, vncEndpoint, nowMs],
      )

      // 2. Computer nodes toggle, member dispatch, strict GUI serial FIFO polling, heartbeats, and member artifact download ACL.
      const enableRes = await aliceVdV16.call('PATCH', `${API.computerNodes}/${encodeURIComponent(aliceVd.deviceId)}`, {
        remoteDispatchEnabled: true,
      })
      assert.equal(enableRes.status, 200)
      const nodesRes = await aliceVdV16.call('GET', API.computerNodes)
      assert.equal(nodesRes.status, 200)
      const vdNode = nodesRes.json.nodes.find((n) => n.deviceId === aliceVd.deviceId)
      assert.equal(vdNode?.workspaceKind, 'virtual_desktop')
      assert.equal(vdNode?.vncAvailable, true)
      assert.equal(vdNode?.remoteDispatchEnabled, true)

      const run1Res = await aliceVdV16.call('POST', API.runs, { targetDeviceId: aliceVd.deviceId, prompt: 'First GUI task' })
      const run2Res = await aliceVdV16.call('POST', API.runs, { targetDeviceId: aliceVd.deviceId, prompt: 'Second GUI task' })
      assert.equal(run1Res.status, 201)
      assert.equal(run2Res.status, 201)
      const run1Id = run1Res.json.id
      const run2Id = run2Res.json.id

      const poll1 = await aliceVdV16.call('POST', API.deviceRunsPoll, {})
      assert.equal(poll1.status, 200)
      assert.equal(poll1.json.run?.runId, run1Id, 'first FIFO run must be claimed first')
      const lease1 = poll1.json.run.leaseToken
      assert.ok(typeof lease1 === 'string' && lease1.length > 10)

      // Strict GUI serial mutual exclusion: second poll while run1 is active must return null.
      const pollBlocked = await aliceVdV16.call('POST', API.deviceRunsPoll, {})
      assert.equal(pollBlocked.status, 200)
      assert.equal(pollBlocked.json.run, null, 'concurrent GUI run on same device must stay queued')

      // Heartbeat supports awaiting_approval and awaiting_takeover statuses.
      const hbApproval = await aliceVdV16.call('POST', `${API.deviceRuns}/${encodeURIComponent(run1Id)}/heartbeat`, {
        status: 'awaiting_approval',
      }, { [RUNNER_LEASE_HEADER]: lease1 })
      assert.equal(hbApproval.status, 200)
      const hbTakeover = await aliceVdV16.call('POST', `${API.deviceRuns}/${encodeURIComponent(run1Id)}/heartbeat`, {
        status: 'awaiting_takeover',
      }, { [RUNNER_LEASE_HEADER]: lease1 })
      assert.equal(hbTakeover.status, 200)

      // Upload artifact from device and verify member owner gets 200 while Bob gets 403.
      const artContent = Buffer.from('phase3-deliverable-report-content', 'utf8')
      const artUpload = await aliceVdV16.uploadBinary(
        `${API.deviceRuns}/${encodeURIComponent(run1Id)}/artifacts?relPath=${encodeURIComponent('reports/out.txt')}`,
        artContent,
        'text/plain',
        { [RUNNER_LEASE_HEADER]: lease1 },
      )
      assert.equal(artUpload.status, 201, `artifact upload failed: ${artUpload.text}`)
      const artId = artUpload.json.id
      const ownerDownload = await aliceVdV16.call('GET', `${API.artifacts}/${encodeURIComponent(artId)}`)
      assert.equal(ownerDownload.status, 200)
      assert.equal(ownerDownload.text, 'phase3-deliverable-report-content')
      const otherDownload = await bobClient.call('GET', `${API.artifacts}/${encodeURIComponent(artId)}`)
      assert.equal(otherDownload.status, 403, 'another member must not download Alice run artifact')

      // Complete run1 -> run2 becomes immediately claimable in FIFO order.
      const comp1 = await aliceVdV16.call('POST', `${API.deviceRuns}/${encodeURIComponent(run1Id)}/complete`, {
        exitCode: 0,
        timedOut: false,
        cancelled: false,
      }, { [RUNNER_LEASE_HEADER]: lease1 })
      assert.equal(comp1.status, 200)

      // Cross-member IDOR checks: Bob must not create a run on Alice's device.
      const bobIdorRun = await bobClient.call('POST', API.runs, { targetDeviceId: aliceVd.deviceId, prompt: 'IDOR attempt' })
      assert.equal(bobIdorRun.status, 403, 'Bob must not dispatch runs onto Alice device')

      // Member cancel run endpoint (`POST /v1/runs/:id/cancel`) + `GET /v1/schedules` + concurrent `pollNextDeviceRun` serial exclusion.
      const cancelMeRes = await aliceVdV16.call('POST', API.runs, { targetDeviceId: aliceVd.deviceId, prompt: 'Cancel me before claim' })
      assert.equal(cancelMeRes.status, 201)
      const cancelledRes = await aliceVdV16.call('POST', `${API.runs}/${encodeURIComponent(cancelMeRes.json.id)}/cancel`, { reason: 'user_cancelled' })
      assert.equal(cancelledRes.status, 200)

      const mySchedulesRes = await aliceVdV16.call('GET', API.schedules)
      assert.equal(mySchedulesRes.status, 200)
      assert.ok(Array.isArray(mySchedulesRes.json.schedules), 'GET /v1/schedules must return schedules array')

      // Queue an extra run so there are 2 queued runs for aliceVd, then poll concurrently -> strictly 1 leases a run!
      const run3Res = await aliceVdV16.call('POST', API.runs, { targetDeviceId: aliceVd.deviceId, prompt: 'Third GUI task' })
      assert.equal(run3Res.status, 201)
      const [concPollA, concPollB] = await Promise.all([
        aliceVdV16.call('POST', API.deviceRunsPoll, {}),
        aliceVdV16.call('POST', API.deviceRunsPoll, {}),
      ])
      assert.equal(concPollA.status, 200)
      assert.equal(concPollB.status, 200)
      const claimedRuns = [concPollA.json.run, concPollB.json.run].filter((r) => r !== null)
      assert.equal(claimedRuns.length, 1, 'concurrent pollNextDeviceRun on same device must lease strictly 1 run')
      assert.equal(claimedRuns[0].runId, run2Id, 'second FIFO run must be claimed after first completes')
      // Cancel run3 so it does not interfere with subsequent tests.
      await aliceVdV16.call('POST', `${API.runs}/${encodeURIComponent(run3Res.json.id)}/cancel`, { reason: 'cleanup' })

      // 3. Remote approvals: DLP redaction, screenshot GC protection, long-poll wakeup, auditor 403.
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
      const shotUp = await aliceVdV16.uploadBinary(`${API.approvals}/screenshot`, fakePng, 'image/png')
      assert.equal(shotUp.status, 201, `screenshot upload failed: ${shotUp.text}`)
      const shotSha = shotUp.json.sha256

      const aprRes = await aliceVdV16.call('POST', API.approvals, {
        runId: run2Id,
        deviceId: aliceVd.deviceId,
        kind: 'tool_approval',
        toolName: 'mcp__cua-driver-mcp__click',
        reason: 'Click button with key sk-dsmatrix-secret12345678',
        payload: {
          apiKey: 'plain-api-key-should-be-masked',
          note: 'Contains gateway token sk-dsmatrix-abcdef123456',
        },
        screenshotSha256: shotSha,
        timeoutSeconds: 120,
      })
      assert.equal(aprRes.status, 201, `create approval failed: ${aprRes.text}`)
      const aprId = aprRes.json.id
      assert.equal(aprRes.json.payload.apiKey, '[REDACTED]', 'sensitive key in approval payload must be redacted')
      assert.equal(String(aprRes.json.payload.note).includes('sk-dsmatrix-abcdef123456'), false, 'DLP must redact embedded sk-dsmatrix secret')
      assert.equal(String(aprRes.json.reason).includes('sk-dsmatrix-secret12345678'), false, 'DLP must redact embedded sk-dsmatrix secret in reason')

      // Cross-member IDOR on approvals: Bob cannot attach Alice's runId or screenshotSha256.
      const bobIdorRunApr = await bobClient.call('POST', API.approvals, {
        runId: run2Id,
        deviceId: bobDev.deviceId,
        kind: 'tool_approval',
        reason: 'Try attaching Alice runId',
      })
      assert.equal(bobIdorRunApr.status, 403, 'Bob must not attach Alice runId to an approval')
      const bobIdorShotApr = await bobClient.call('POST', API.approvals, {
        deviceId: bobDev.deviceId,
        kind: 'tool_approval',
        reason: 'Try attaching Alice screenshotSha256',
        screenshotSha256: shotSha,
      })
      assert.ok(bobIdorShotApr.status === 400 || bobIdorShotApr.status === 403, `Bob must not attach Alice screenshotSha256, got ${bobIdorShotApr.status}`)

      // Self-approval rejection when approver_user_id is delegated to another user.
      const delegatedAprRes = await aliceVdV16.call('POST', API.approvals, {
        deviceId: aliceVd.deviceId,
        kind: 'tool_approval',
        reason: 'Delegated approval check',
        timeoutSeconds: 120,
      })
      assert.equal(delegatedAprRes.status, 201)
      await db.run('UPDATE approval_requests SET approver_user_id = $1 WHERE tenant_id = $2 AND id = $3', [bobId, 'phase3-org', delegatedAprRes.json.id])
      const selfApproveRes = await aliceVdV16.call('POST', `${API.approvals}/${encodeURIComponent(delegatedAprRes.json.id)}/decision`, { action: 'approve' })
      assert.equal(selfApproveRes.status, 403, 'requester must not self-approve when approver_user_id is delegated to another user')
      const bobApproveRes = await bobClient.call('POST', `${API.approvals}/${encodeURIComponent(delegatedAprRes.json.id)}/decision`, { action: 'approve' })
      assert.equal(bobApproveRes.status, 200, 'designated approver must be able to approve')

      // Backdate artifact_blobs.last_referenced_at to simulate old blob and verify retention GC preserves referenced screenshot!
      await db.run('UPDATE artifact_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3', [Date.now() - 10 * 86_400_000, 'phase3-org', shotSha])
      await runAutomationRetention(db, 'phase3-org', cfg.artifactsDir, { runRetentionDays: 30, orphanBlobGraceHours: 1 })
      const blobRow = await db.get('SELECT sha256, storage_key FROM artifact_blobs WHERE tenant_id = $1 AND sha256 = $2', ['phase3-org', shotSha])
      assert.ok(blobRow !== undefined, 'artifact_blobs GC must preserve screenshot referenced by approval_requests')
      assert.equal(existsSync(join(cfg.artifactsDir, blobRow.storage_key)), true, 'screenshot blob file must still exist on disk after orphan GC')
      const shotFetch = await aliceVdV16.call('GET', `${API.approvals}/${encodeURIComponent(aprId)}/screenshot`)
      assert.equal(shotFetch.status, 200, 'preserved screenshot must remain downloadable after GC')

      // Privacy boundary check for active human member approval (aprId): hidden from admins and excluded from pendingApprovals badge.
      const adminListActive = await reqJson(base, 'GET', '/admin/api/approvals?status=pending', undefined, { cookie: adminCookie })
      assert.equal(adminListActive.status, 200)
      assert.equal(adminListActive.json.approvals.some((a) => a.id === aprId), false, 'active human member approval must be hidden from admin list')
      const adminDetailActive = await reqJson(base, 'GET', `/admin/api/approvals/${encodeURIComponent(aprId)}`, undefined, { cookie: adminCookie })
      assert.equal(adminDetailActive.status, 403, 'active human member approval detail must return 403 to admin')
      const adminShotActive = await fetch(`${base}/admin/api/approvals/${encodeURIComponent(aprId)}/screenshot`, { headers: { cookie: adminCookie } })
      assert.equal(adminShotActive.status, 403, 'active human member screenshot must return 403 to admin')
      const adminDecideActive = await reqJson(base, 'POST', `/admin/api/approvals/${encodeURIComponent(aprId)}/decision`, { action: 'approve' }, { cookie: adminCookie })
      assert.equal(adminDecideActive.status, 403, 'admin must not decide active human member approval')
      const adminNavBefore = await reqJson(base, 'GET', '/admin/api/navigation', undefined, { cookie: adminCookie })
      assert.equal(adminNavBefore.status, 200)
      assert.equal(adminNavBefore.json.counts.pendingApprovals, 0, 'active human member approval must not inflate admin pendingApprovals badge')

      // Long-poll wakeup test + auditor 403 check.
      const auditorLogin = await reqJson(base, 'POST', '/admin/api/login/dev', { email: 'auditor@dsmatrix.example' })
      assert.equal(auditorLogin.status, 200)
      const auditorCookie = auditorLogin.setCookie.map((c) => c.split(';')[0]).join('; ')
      const auditorDecide = await reqJson(base, 'POST', `/admin/api/approvals/${encodeURIComponent(aprId)}/decision`, { action: 'approve' }, { cookie: auditorCookie })
      assert.equal(auditorDecide.status, 403, 'auditor must be forbidden from deciding approvals')

      const waitPromise = aliceVdV16.call('GET', `${API.approvals}/${encodeURIComponent(aprId)}?waitMs=15000`)
      await Promise.resolve()
      const decideOk = await aliceVdV16.call('POST', `${API.approvals}/${encodeURIComponent(aprId)}/decision`, { action: 'approve', note: 'LGTM' })
      assert.equal(decideOk.status, 200)
      const waited = await waitPromise
      assert.equal(waited.status, 200)
      assert.equal(waited.json.status, 'approved', 'long-poll must wake immediately on approval decision')

      // 4. Timed noVNC WebSocket proxy: 101 for initiator on virtual desktop, 403 for auditor & physical desktop, instant close on resume.
      const vdTakeover = await aliceVdV16.call('POST', API.approvals, {
        runId: run2Id,
        deviceId: aliceVd.deviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'Please solve CAPTCHA in virtual desktop',
        payload: { category: 'captcha' },
        timeoutSeconds: 180,
      })
      assert.equal(vdTakeover.status, 201)
      const vdTakeoverId = vdTakeover.json.id

      const physTakeover = await alicePhysClient.call('POST', API.approvals, {
        deviceId: alicePhys.deviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'Physical desktop verification',
        payload: { category: 'login' },
        timeoutSeconds: 180,
      })
      assert.equal(physTakeover.status, 201)

      // Issue web session cookies for Alice, Bob & Auditor.
      const aliceWebToken = await app.auth.webSession(aliceUser)
      const bobWebToken = await app.auth.webSession(bobUser)
      const auditorWebToken = await app.auth.webSession(auditorUser)
      const aliceWebCookie = `dsmatrix_web=${aliceWebToken.cookie}`
      const bobWebCookie = `dsmatrix_web=${bobWebToken.cookie}`
      const auditorWebCookie = `dsmatrix_web=${auditorWebToken.cookie}`

      // HTML5 noVNC viewer page (`GET /v1/computer-nodes/:id/vnc`), static viewer assets, and desktop short-lived launch ticket.
      const vncHtmlRes = await fetch(`${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}`, {
        headers: { cookie: aliceWebCookie },
      })
      assert.equal(vncHtmlRes.status, 200, 'authenticated HTML5 noVNC viewer page must return 200')
      assert.match(String(vncHtmlRes.headers.get('content-type') ?? ''), /^text\/html/u)
      assert.match(String(vncHtmlRes.headers.get('content-security-policy') ?? ''), /script-src 'self'/u)
      const vncJsRes = await fetch(`${base}/v1/assets/vnc-viewer.js`)
      assert.equal(vncJsRes.status, 200)
      const vncCssRes = await fetch(`${base}/v1/assets/vnc-viewer.css`)
      assert.equal(vncCssRes.status, 200)

      const ticketRes = await aliceVdV16.call('POST', `${API.approvals}/${encodeURIComponent(vdTakeoverId)}/vnc-ticket`, {})
      assert.equal(ticketRes.status, 200, `vnc-ticket mint failed: ${ticketRes.text}`)
      assert.ok(typeof ticketRes.json.ticket === 'string' && typeof ticketRes.json.url === 'string')
      const ticketPageRes = await fetch(new URL(ticketRes.json.url, base))
      assert.equal(ticketPageRes.status, 200, 'short-lived vnc launch ticket must open HTML5 noVNC viewer without cookies')
      const ticketPageHtml = await ticketPageRes.text()
      assert.ok(!ticketPageHtml.includes(ticketRes.json.ticket), 'HTML5 viewer must rely on HttpOnly VNC session cookie instead of embedding short-lived ticket')
      assert.ok(ticketPageHtml.includes('data-ticket=""'), 'HTML5 viewer data-ticket attribute must be empty when VNC session cookie is issued')
      const vncSetCookies = typeof ticketPageRes.headers.getSetCookie === 'function' ? ticketPageRes.headers.getSetCookie() : []
      const vncCookieRaw = vncSetCookies.find((c) => c.startsWith(`dsmatrix_vnc_${vdTakeoverId}=`))
      assert.ok(vncCookieRaw !== undefined, 'opening VNC page with launch ticket must set approval-scoped dsmatrix_vnc session cookie')
      assert.match(vncCookieRaw, /HttpOnly/iu)
      assert.match(vncCookieRaw, /SameSite=Strict/iu)
      assert.match(vncCookieRaw, /Path=\/v1\//iu)
      const vncSessionCookie = vncCookieRaw.split(';')[0]

      // CSRF & Content-Type enforcement on Cookie-authenticated approval decision endpoint.
      const csrfCrossOriginRes = await fetch(`${base}${API.approvals}/${encodeURIComponent(vdTakeoverId)}/decision`, {
        method: 'POST',
        headers: {
          cookie: vncSessionCookie,
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'resume' }),
      })
      assert.equal(csrfCrossOriginRes.status, 403, 'cross-origin cookie approval decision must be rejected with 403')
      const badContentTypeRes = await fetch(`${base}${API.approvals}/${encodeURIComponent(vdTakeoverId)}/decision`, {
        method: 'POST',
        headers: {
          cookie: vncSessionCookie,
          origin: new URL(base).origin,
          'content-type': 'text/plain',
        },
        body: JSON.stringify({ action: 'resume' }),
      })
      assert.equal(badContentTypeRes.status, 415, 'non-JSON Content-Type on cookie approval decision must be rejected with 415')

      // Refreshing with an expired/invalid ?ticket= still succeeds via the full-lifetime dsmatrix_vnc cookie.
      const cookieRefreshRes = await fetch(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}&ticket=expired.invalid`,
        { headers: { cookie: vncSessionCookie } },
      )
      assert.equal(cookieRefreshRes.status, 200, 'dsmatrix_vnc cookie must keep VNC viewer working after launch ticket expires')

      // Launch ticket bound to a different deviceId must be rejected 403 on both HTML and WS.
      const wrongDeviceTicket = signVncLaunchTicket(cfg.secret, {
        v: 1,
        tenantId: 'phase3-org',
        userId: aliceId,
        deviceId: alicePhys.deviceId,
        approvalId: vdTakeoverId,
        iat: Date.now(),
        exp: Date.now() + 60_000,
      })
      const wrongDevHtml = await fetch(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}&ticket=${encodeURIComponent(wrongDeviceTicket)}`,
      )
      assert.equal(wrongDevHtml.status, 403, 'VNC launch ticket for another deviceId must be rejected 403')
      const wrongDevWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}&ticket=${encodeURIComponent(wrongDeviceTicket)}`,
      )
      assert.equal(wrongDevWs.status, 403, 'VNC WS launch ticket for another deviceId must be rejected 403')
      wrongDevWs.socket.destroy()

      // Read-only VNC observer (!canDecide): proxy must drop RFB KeyEvent(4), PointerEvent(5), ClientCutText(6)
      // while forwarding RFB handshake + FramebufferUpdateRequest(3), and fail-close on unknown opcodes.
      const roRunId = 'run-ro-vnc-observer'
      await db.run(
        `INSERT INTO task_runs (id, tenant_id, trigger_kind, triggered_by, user_id, device_id, required_labels_json, kb_preload_files, security_profile, permission_mode, timeout_seconds, prompt, status, attempt, max_attempts, queued_at)
         VALUES ($1, 'phase3-org', 'im', $2, $3, $4, '[]', 0, 'strict', 'workspace-write', 600, 'ro observer check', 'awaiting_takeover', 0, 1, $5)`,
        [roRunId, bobId, aliceId, aliceVd.deviceId, Date.now()],
      )
      const roTakeover = await aliceVdV16.call('POST', API.approvals, {
        runId: roRunId,
        deviceId: aliceVd.deviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'Read-only observer RFB filter check',
        timeoutSeconds: 60,
      })
      assert.equal(roTakeover.status, 201)
      const roHtmlRes = await fetch(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(roTakeover.json.id)}`,
        { headers: { cookie: bobWebCookie } },
      )
      assert.equal(roHtmlRes.status, 200, 'triggering observer Bob can open read-only VNC viewer')
      assert.ok((await roHtmlRes.text()).includes('data-read-only="1"'), 'read-only VNC page must mark data-read-only="1"')
      const roWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(roTakeover.json.id)}`,
        { Cookie: bobWebCookie },
      )
      assert.equal(roWs.status, 101, 'read-only observer VNC WS upgrade must succeed')
      const roReceived = []
      roWs.socket.on('data', (chunk) => { roReceived.push(chunk) })
      const rfbVer = Buffer.from('RFB 003.008\n', 'ascii')
      const rfbSecNone = Buffer.from([1])
      const rfbClientInit = Buffer.from([0])
      const rfbFbu1 = Buffer.from([3, 0, 0, 0, 0, 0, 0, 100, 0, 100])
      const rfbKey = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41])
      const rfbPtr = Buffer.from([5, 1, 0, 10, 0, 20])
      const rfbCut = Buffer.from([6, 0, 0, 0, 0, 0, 0, 4, 0x70, 0x77, 0x6e, 0x64])
      const rfbFbu2 = Buffer.from([3, 1, 0, 0, 0, 0, 0, 100, 0, 100])
      roWs.socket.write(encodeMaskedWsBinary(Buffer.concat([rfbVer, rfbSecNone, rfbClientInit, rfbFbu1, rfbKey, rfbPtr, rfbCut, rfbFbu2])))
      const expectedAllowedRfb = Buffer.concat([rfbVer, rfbSecNone, rfbClientInit, rfbFbu1, rfbFbu2])
      for (let i = 0; i < 40; i += 1) {
        if (decodeWsBinaryPayloads(Buffer.concat(roReceived)).byteLength >= expectedAllowedRfb.byteLength) break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.deepEqual(
        decodeWsBinaryPayloads(Buffer.concat(roReceived)),
        expectedAllowedRfb,
        'read-only VNC proxy must strip KeyEvent/PointerEvent/ClientCutText and forward only safe RFB frames',
      )
      const roClosed = new Promise((resolveClose) => { roWs.socket.once('close', () => resolveClose(true)) })
      roWs.socket.write(encodeMaskedWsBinary(Buffer.from([0x7f, 0x00])))
      assert.equal(
        await Promise.race([roClosed, new Promise((r) => setTimeout(() => r(false), 3000))]),
        true,
        'read-only VNC proxy must fail-close on unknown RFB client opcode',
      )

      // P0 regression: RFB 3.3 version downgrade must be rejected immediately so state machine cannot desync.
      const roDowngradeWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(roTakeover.json.id)}`,
        { Cookie: bobWebCookie },
      )
      assert.equal(roDowngradeWs.status, 101)
      const roDowngradeReceived = []
      roDowngradeWs.socket.on('data', (chunk) => { roDowngradeReceived.push(chunk) })
      const roDowngradeClosed = new Promise((resolveClose) => { roDowngradeWs.socket.once('close', () => resolveClose(true)) })
      roDowngradeWs.socket.write(encodeMaskedWsBinary(Buffer.concat([
        Buffer.from('RFB 003.003\n', 'ascii'),
        Buffer.from([1, 4, 2, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 2]),
      ])))
      assert.equal(
        await Promise.race([roDowngradeClosed, new Promise((r) => setTimeout(() => r(false), 3000))]),
        true,
        'read-only VNC proxy must reject RFB 3.3 downgrade and close immediately',
      )
      assert.equal(
        decodeWsBinaryPayloads(Buffer.concat(roDowngradeReceived)).byteLength,
        0,
        'read-only VNC proxy must not forward any payload after rejecting RFB 3.3 downgrade',
      )
      await aliceVdV16.call('POST', `${API.approvals}/${encodeURIComponent(roTakeover.json.id)}/decision`, { action: 'cancel' })
      await db.run('UPDATE task_runs SET status = $1 WHERE tenant_id = $2 AND id = $3', ['cancelled', 'phase3-org', roRunId])

      // Verify semantic run status filters (?status=active|completed|abnormal).
      const [activeRunsRes, completedRunsRes, abnormalRunsRes] = await Promise.all([
        aliceVdV16.call('GET', `${API.runs}?status=active`),
        aliceVdV16.call('GET', `${API.runs}?status=completed`),
        aliceVdV16.call('GET', `${API.runs}?status=abnormal`),
      ])
      assert.equal(activeRunsRes.status, 200)
      assert.equal(completedRunsRes.status, 200)
      assert.equal(abnormalRunsRes.status, 200)
      assert.ok(activeRunsRes.json.runs.every((r) => ['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover'].includes(r.status)))
      assert.ok(completedRunsRes.json.runs.every((r) => ['succeeded', 'handed_off'].includes(r.status)))
      assert.ok(abnormalRunsRes.json.runs.some((r) => r.id === roRunId) && abnormalRunsRes.json.runs.every((r) => ['failed', 'cancelled', 'timed_out'].includes(r.status)))

      // Bob (cross-member IDOR) must receive 403 on Alice VNC upgrade.
      const bobWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}`,
        { Cookie: bobWebCookie },
      )
      assert.equal(bobWs.status, 403, 'Bob must be rejected from Alice noVNC takeover WS')
      bobWs.socket.destroy()

      // Auditor must receive 403 on VNC upgrade.
      const auditorWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}`,
        { Cookie: auditorWebCookie },
      )
      assert.equal(auditorWs.status, 403, 'auditor must be rejected from noVNC takeover WS')
      auditorWs.socket.destroy()

      // Physical desktop must receive 403 on VNC upgrade.
      const physWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(alicePhys.deviceId)}/vnc?approvalId=${encodeURIComponent(physTakeover.json.id)}`,
        { Cookie: aliceWebCookie },
      )
      assert.equal(physWs.status, 403, 'physical desktop must never expose noVNC takeover')
      physWs.socket.destroy()

      // Sleeping workspace must receive 403 on VNC upgrade.
      await db.run("UPDATE web_workspaces SET status = 'sleeping' WHERE tenant_id = $1 AND id = $2", ['phase3-org', 'ws-alice-vd'])
      const sleepWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}`,
        { Cookie: aliceWebCookie },
      )
      assert.equal(sleepWs.status, 403, 'sleeping virtual desktop must reject noVNC takeover WS')
      sleepWs.socket.destroy()
      await db.run("UPDATE web_workspaces SET status = 'running' WHERE tenant_id = $1 AND id = $2", ['phase3-org', 'ws-alice-vd'])

      // Initiator Alice on virtual_desktop gets 101 + bidirectional echo + instant disconnect on resume!
      const okWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(vdTakeoverId)}`,
        { Cookie: aliceWebCookie },
      )
      assert.equal(okWs.status, 101, `initiator on virtual_desktop must get 101 Switching Protocols, got ${okWs.status}`)
      const echoPromise = new Promise((resolveEcho) => {
        okWs.socket.once('data', (d) => resolveEcho(d.toString('utf8')))
      })
      okWs.socket.write('PING-NOVNC')
      assert.equal(await echoPromise, 'PING-NOVNC', 'noVNC WS tunnel must relay bidirectional bytes')

      const closedPromise = new Promise((resolveClose) => {
        okWs.socket.once('close', () => resolveClose(true))
      })
      // Decision via dsmatrix_vnc cookie succeeds even after short-lived launch ticket would have expired.
      const resumeRes = await reqJson(base, 'POST', `${API.approvals}/${encodeURIComponent(vdTakeoverId)}/decision`, {
        action: 'resume',
        note: 'CAPTCHA completed',
      }, { cookie: vncSessionCookie })
      assert.equal(resumeRes.status, 200, `decision via dsmatrix_vnc cookie failed: ${resumeRes.text}`)
      assert.equal(await Promise.race([closedPromise, new Promise((r) => setTimeout(() => r(false), 3000))]), true, 'resuming takeover must immediately close active noVNC WS tunnel')

      // VNC auto-disconnect when takeover approval expires.
      const expiringTakeover = await aliceVdV16.call('POST', API.approvals, {
        deviceId: aliceVd.deviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'Expiring takeover check',
        timeoutSeconds: 60,
      })
      assert.equal(expiringTakeover.status, 201)
      const expWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(expiringTakeover.json.id)}`,
        { Cookie: aliceWebCookie },
      )
      assert.equal(expWs.status, 101)
      const expClosed = new Promise((resolveClose) => { expWs.socket.once('close', () => resolveClose(true)) })
      await db.run('UPDATE approval_requests SET expires_at = $1 WHERE tenant_id = $2 AND id = $3', [Date.now() - 1000, 'phase3-org', expiringTakeover.json.id])
      await app.approvalStore.expirePendingApprovals()
      assert.equal(await Promise.race([expClosed, new Promise((r) => setTimeout(() => r(false), 3000))]), true, 'expired takeover approval must auto-close active noVNC WS tunnel')

      // 5. Enterprise IM webhooks (Feishu, DingTalk, WeCom) + tampered signature rejection + outbound stub notification.
      const bindFeishu = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'feishu',
        externalChatId: 'oc_feishu_chat_1',
        targetKind: 'computer_node',
        targetUserId: aliceId,
        targetDeviceId: aliceVd.deviceId,
        enabled: true,
      }, { cookie: adminCookie })
      const bindDing = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'dingtalk',
        externalChatId: 'cid_ding_chat_1',
        targetKind: 'computer_node',
        targetUserId: aliceId,
        targetDeviceId: aliceVd.deviceId,
        enabled: true,
      }, { cookie: adminCookie })
      const bindWecom = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'wecom',
        externalChatId: 'wx_user_1',
        targetKind: 'computer_node',
        targetUserId: aliceId,
        targetDeviceId: aliceVd.deviceId,
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(bindFeishu.status, 201)
      assert.equal(bindDing.status, 201)
      assert.equal(bindWecom.status, 201)

      // Feishu encrypted event + signature + tampered rejection.
      const feishuPlain = JSON.stringify({
        schema: '2.0',
        header: { token: feishuVerifyToken, event_type: 'im.message.receive_v1' },
        event: { message: { chat_id: 'oc_feishu_chat_1', chat_type: 'p2p', content: JSON.stringify({ text: 'Generate Q4 summary' }) } },
      })
      const feishuBody = JSON.stringify({ encrypt: encryptFeishu(feishuEncryptKey, feishuPlain) })
      const feishuTs = String(Math.floor(Date.now() / 1000))
      const feishuNonce = 'nonce-123'
      const feishuSig = createHash('sha256').update(feishuTs + feishuNonce + feishuEncryptKey + feishuBody).digest('hex')

      const feishuMissingSig = await fetch(`${base}${API.imWebhookBase}/feishu/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': feishuTs, 'x-lark-request-nonce': feishuNonce },
        body: feishuBody,
      })
      assert.equal(feishuMissingSig.status, 401, 'Feishu webhook without x-lark-signature must be rejected')

      const feishuBad = await fetch(`${base}${API.imWebhookBase}/feishu/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': feishuTs, 'x-lark-request-nonce': feishuNonce, 'x-lark-signature': '0'.repeat(64) },
        body: feishuBody,
      })
      assert.equal(feishuBad.status, 401, 'tampered Feishu signature must be rejected')

      const feishuOk = await fetch(`${base}${API.imWebhookBase}/feishu/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-lark-request-timestamp': feishuTs, 'x-lark-request-nonce': feishuNonce, 'x-lark-signature': feishuSig },
        body: feishuBody,
      })
      assert.equal(feishuOk.status, 200)
      const feishuJson = await feishuOk.json()
      assert.equal(feishuJson.dispatched, true)
      assert.ok(typeof feishuJson.runId === 'string' && feishuJson.runId.length > 0)

      // DingTalk HMAC-SHA256 webhook + tampered signature + expired timestamp + replay 409 + external_user_id mismatch.
      let dingClockOffsetMs = 1
      const makeDingHeaders = () => {
        const ts = String(Date.now() + dingClockOffsetMs)
        dingClockOffsetMs += 1
        const sign = createHmac('sha256', dingtalkSecret).update(`${ts}\n${dingtalkSecret}`).digest('base64')
        return { timestamp: ts, sign }
      }
      const { timestamp: dingTs, sign: dingSig } = makeDingHeaders()
      const dingBad = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_ding_chat_1',
        msgId: 'ding-msg-bad-1',
        text: { content: 'Check DingTalk task' },
      }, { timestamp: dingTs, sign: 'bad-sign' })
      assert.equal(dingBad.status, 401, 'tampered DingTalk signature must be rejected')
      const staleTs = String(Date.now() - 400_000)
      const staleSig = createHmac('sha256', dingtalkSecret).update(`${staleTs}\n${dingtalkSecret}`).digest('base64')
      const dingStale = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_ding_chat_1',
        msgId: 'ding-msg-stale-1',
        text: { content: 'Stale DingTalk task' },
      }, { timestamp: staleTs, sign: staleSig })
      assert.equal(dingStale.status, 401, 'expired DingTalk timestamp (>300s) must be rejected')
      const dingOk = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_ding_chat_1', conversationType: '1',
        msgId: 'ding-msg-uniq-1',
        text: { content: 'Check DingTalk task' },
      }, { timestamp: dingTs, sign: dingSig })
      assert.equal(dingOk.status, 200)
      assert.equal(dingOk.json.dispatched, true)
      const dingReplay = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_ding_chat_1', conversationType: '1',
        msgId: 'ding-msg-uniq-1',
        text: { content: 'Check DingTalk task' },
      }, { timestamp: dingTs, sign: dingSig })
      assert.equal(dingReplay.status, 409, 'replayed DingTalk webhook msgId must be rejected with 409')

      // Sender-pinned external_user_id check + service_job and web_workspace IM dispatch checks.
      const svcAccRes = await reqJson(base, 'POST', '/admin/api/service-accounts', {
        name: 'IM 调度服务账号',
        ownerUserId: aliceId,
      }, { cookie: adminCookie })
      assert.equal(svcAccRes.status, 201)
      // Issue #7: managed service-account schedule must reject human member's targetDeviceId.
      const badTargetJobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '非法跨主体定向定时任务',
        ownerUserId: svcAccRes.json.id,
        prompt: '不应保存',
        scheduleKind: 'cron',
        scheduleExpr: '0 8 * * *',
        timeZone: 'Asia/Shanghai',
        targetDeviceId: aliceVd.deviceId,
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 2,
        timeoutSeconds: 600,
      }, { cookie: adminCookie })
      assert.equal(badTargetJobRes.status, 400, 'managed service-account schedule must reject human member targetDeviceId')
      assert.equal(badTargetJobRes.json.error, 'target_device_owner_mismatch')

      const imJobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: 'IM 触发定时任务',
        ownerUserId: svcAccRes.json.id,
        prompt: '默认任务指令',
        scheduleKind: 'cron',
        scheduleExpr: '0 8 * * *',
        timeZone: 'Asia/Shanghai',
        runnerLabels: ['linux'],
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 2,
        timeoutSeconds: 600,
      }, { cookie: adminCookie })
      assert.equal(imJobRes.status, 201)
      assert.equal(imJobRes.json.target_device_id, null)
      const bindSvcJob = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'dingtalk',
        externalChatId: 'cid_ding_svc_job',
        externalUserId: 'ding_sender_alice',
        targetKind: 'service_job',
        targetUserId: aliceId,
        targetJobId: imJobRes.json.id,
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(bindSvcJob.status, 201)
      const dingWrongSender = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_ding_svc_job',
        senderStaffId: 'ding_sender_intruder',
        msgId: 'ding-msg-wrong-sender',
        text: { content: 'Run service job' },
      }, makeDingHeaders())
      assert.equal(dingWrongSender.status, 200)
      assert.equal(dingWrongSender.json.dispatched, false)
      assert.equal(dingWrongSender.json.reason, 'sender_not_allowed', 'sender mismatch on external_user_id-pinned binding must be blocked')
      const dingSvcOk = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_ding_svc_job',
        senderStaffId: 'ding_sender_alice',
        msgId: 'ding-msg-svc-ok',
        text: { content: 'Run service job' },
      }, makeDingHeaders())
      assert.equal(dingSvcOk.status, 200)
      assert.equal(dingSvcOk.json.dispatched, true, 'service_job IM binding must dispatch run')

      // Unbound IM group sending /chatid receives a self-service chat ID reply without dispatching a run.
      const beforeChatIdNotifs = imOutboundHits.length
      const dingChatIdCmd = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_unbound_group_42',
        senderStaffId: 'ding_sender_any',
        msgId: 'ding-msg-chatid-42',
        text: { content: '@DSMatrix /chatid' },
      }, makeDingHeaders())
      assert.equal(dingChatIdCmd.status, 200)
      assert.equal(dingChatIdCmd.json.reason, 'chat_id_replied')
      assert.equal(dingChatIdCmd.json.externalChatId, 'cid_unbound_group_42')
      assert.ok(imOutboundHits.length > beforeChatIdNotifs, 'unbound /chatid command must reply with chat ID notification')

      // Disabled IM binding sending /chatid must return binding_disabled without replying.
      const disabledBind = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'dingtalk',
        externalChatId: 'cid_disabled_chatid_test',
        targetKind: 'service_job',
        targetUserId: aliceId,
        targetJobId: imJobRes.json.id,
        enabled: false,
      }, { cookie: adminCookie })
      assert.equal(disabledBind.status, 201)
      const disabledChatIdCmd = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_disabled_chatid_test',
        senderStaffId: 'ding_sender_any',
        msgId: 'ding-msg-chatid-disabled',
        text: { content: '/chatid' },
      }, makeDingHeaders())
      assert.equal(disabledChatIdCmd.status, 200)
      assert.equal(disabledChatIdCmd.json.reason, 'binding_disabled', 'disabled binding must return binding_disabled instead of chat_id_replied')

      // Creating a service_job IM binding with empty targetUserId auto-resolves the service account owner (aliceId),
      // and rejects with 400 service_account_owner_required when the service account has no active human owner.
      const bindAutoOwner = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'dingtalk',
        externalChatId: 'cid_ding_auto_owner',
        targetKind: 'service_job',
        targetUserId: '',
        targetJobId: imJobRes.json.id,
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(bindAutoOwner.status, 201, `service_job IM binding without targetUserId should auto-resolve owner: ${JSON.stringify(bindAutoOwner.json)}`)
      assert.equal(bindAutoOwner.json.targetUserId, aliceId, 'auto-resolved targetUserId must equal service account owner')

      const orphanSvcRes = await reqJson(base, 'POST', '/admin/api/service-accounts', {
        name: 'Orphan Svc For IM',
        ownerUserId: aliceId,
      }, { cookie: adminCookie })
      assert.equal(orphanSvcRes.status, 201)
      const orphanJobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: 'Orphan Svc Job',
        ownerUserId: orphanSvcRes.json.id,
        prompt: 'orphan check',
        scheduleKind: 'daily',
        scheduleExpr: '10:00',
        timeZone: 'UTC',
      }, { cookie: adminCookie })
      assert.equal(orphanJobRes.status, 201)
      await db.run('UPDATE users SET owner_user_id = NULL WHERE tenant_id = $1 AND id = $2', ['phase3-org', orphanSvcRes.json.id])
      const bindNoOwner = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'dingtalk',
        externalChatId: 'cid_ding_no_owner',
        targetKind: 'service_job',
        targetUserId: '',
        targetJobId: orphanJobRes.json.id,
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(bindNoOwner.status, 400)
      assert.equal(bindNoOwner.json.error, 'service_account_owner_required')

      // Trigger a service-account run via admin (triggered_by !== aliceId) + attach an artifact, then verify Alice (owner) vs Bob (non-owner).
      const adminTrigSvc = await reqJson(base, 'POST', `/admin/api/schedules/${encodeURIComponent(imJobRes.json.id)}/trigger`, {}, { cookie: adminCookie })
      assert.equal(adminTrigSvc.status, 201)
      const adminTrigRunId = adminTrigSvc.json.id
      const ownerArtBlob = await putArtifactBlobFromBuffer(db, 'phase3-org', cfg.artifactsDir, Buffer.from('owner-svc-artifact-data', 'utf8'))
      const ownerArtId = 'art-own-' + randomBytes(4).toString('hex')
      await db.run(
        `INSERT INTO task_run_artifacts (id, tenant_id, run_id, rel_path, sha256, size_bytes, mime_type, created_at)
         VALUES ($1, 'phase3-org', $2, 'out/owner-report.txt', $3, $4, 'text/plain', $5)`,
        [ownerArtId, adminTrigRunId, ownerArtBlob.sha256, ownerArtBlob.sizeBytes, Date.now()],
      )
      // Create a delegated approval on adminTrigRunId assigned exclusively to Bob to verify Alice's GET /v1/runs/:id does not leak it.
      const delegatedBobApr = await app.approvalStore.createApproval(svcAccRes.json.id, {
        runId: adminTrigRunId,
        approverUserId: bobId,
        kind: 'tool_approval',
        toolName: 'exec_delegated_only',
        reason: 'Delegated solely to Bob',
        payload: {},
        timeoutSeconds: 120,
      })

      // Service account owner (Alice) can view ownedServiceJobs, disjoint ownedServiceRuns, run detail, artifacts, cancel, and pool approvals; Bob remains forbidden.
      const aliceSchedulesRes = await aliceVdV16.call('GET', API.schedules)
      assert.equal(aliceSchedulesRes.status, 200)
      assert.ok(aliceSchedulesRes.json.ownedServiceJobs?.some((j) => j.id === imJobRes.json.id), 'service account owner must see ownedServiceJobs in GET /v1/schedules')
      const bobSchedulesRes = await bobClient.call('GET', API.schedules)
      assert.equal(bobSchedulesRes.status, 200)
      assert.equal(bobSchedulesRes.json.ownedServiceJobs?.length ?? 0, 0, 'non-owner member must see 0 ownedServiceJobs')

      const aliceRunsRes = await aliceVdV16.call('GET', API.runs)
      assert.equal(aliceRunsRes.status, 200)
      const ownedSvcIds = new Set((aliceRunsRes.json.ownedServiceRuns ?? []).map((r) => r.id))
      assert.equal(
        (aliceRunsRes.json.runs ?? []).some((r) => ownedSvcIds.has(r.id)),
        false,
        'GET /v1/runs must keep runs and ownedServiceRuns strictly disjoint',
      )
      const ownedSvcRun = aliceRunsRes.json.ownedServiceRuns?.find((r) => r.id === adminTrigRunId)
      assert.ok(ownedSvcRun, 'service account owner must see admin-triggered service run in ownedServiceRuns')
      assert.equal(ownedSvcRun.serviceAccountId, svcAccRes.json.id)
      const bobRunsRes = await bobClient.call('GET', API.runs)
      assert.equal(bobRunsRes.status, 200)
      assert.equal(bobRunsRes.json.ownedServiceRuns?.length ?? 0, 0, 'non-owner member must see 0 ownedServiceRuns')

      const aliceOwnedDetail = await aliceVdV16.call('GET', `${API.runs}/${encodeURIComponent(adminTrigRunId)}`)
      assert.equal(aliceOwnedDetail.status, 200, 'service account owner must be able to view owned service-account run detail')
      assert.equal(
        (aliceOwnedDetail.json.approvals ?? []).some((a) => a.id === delegatedBobApr.id),
        false,
        'GET /v1/runs/:id must not leak an approval delegated solely to another approver',
      )
      const bobOwnedDetail = await bobClient.call('GET', `${API.runs}/${encodeURIComponent(adminTrigRunId)}`)
      assert.equal(bobOwnedDetail.status, 403, 'non-owner member must receive 403 on service-account run detail')

      // Owner can request download ticket and download artifact of admin-triggered service run; Bob receives 403.
      const bobArtTicket = await bobClient.call('POST', `${API.artifacts}/${encodeURIComponent(ownerArtId)}/download-ticket`, {})
      assert.equal(bobArtTicket.status, 403, 'non-owner must receive 403 on service-account artifact download-ticket')
      const bobArtDirect = await bobClient.call('GET', `${API.artifacts}/${encodeURIComponent(ownerArtId)}`)
      assert.equal(bobArtDirect.status, 403, 'non-owner must receive 403 on direct service-account artifact download')
      const aliceArtTicket = await aliceVdV16.call('POST', `${API.artifacts}/${encodeURIComponent(ownerArtId)}/download-ticket`, {})
      assert.equal(aliceArtTicket.status, 200, 'service account owner must be able to mint download-ticket for owned service run artifact')
      const aliceArtFetch = await fetch(aliceArtTicket.json.url)
      assert.equal(aliceArtFetch.status, 200)
      assert.equal(await aliceArtFetch.text(), 'owner-svc-artifact-data')

      // Owner can cancel owned service-account run; Bob receives 403.
      const bobCancelOwned = await bobClient.call('POST', `${API.runs}/${encodeURIComponent(adminTrigRunId)}/cancel`, { reason: 'unauthorized' })
      assert.equal(bobCancelOwned.status, 403, 'non-owner must receive 403 cancelling service-account run')
      const aliceCancelOwned = await aliceVdV16.call('POST', `${API.runs}/${encodeURIComponent(adminTrigRunId)}/cancel`, { reason: 'owner_cancelled' })
      assert.equal(aliceCancelOwned.status, 200, 'service account owner must be able to cancel owned service-account run')
      assert.equal(aliceCancelOwned.json.status, 'cancelled')

      // Construct an unassigned (approver_user_id IS NULL) service-account approval to truly exercise ownedServiceAccountIds authorization.
      const svcOwnerApproval = await app.approvalStore.createApproval(svcAccRes.json.id, {
        runId: dingSvcOk.json.runId,
        approverUserId: null,
        kind: 'tool_approval',
        toolName: 'exec_finance_export',
        reason: 'Owner workbench pool approval check',
        payload: { command: 'export --month 2026-12' },
        timeoutSeconds: 120,
      })
      await db.run('UPDATE approval_requests SET approver_user_id = NULL WHERE tenant_id = $1 AND id = $2', ['phase3-org', svcOwnerApproval.id])
      const aliceAppsRes = await aliceVdV16.call('GET', `${API.approvals}?status=pending`)
      assert.equal(aliceAppsRes.status, 200)
      assert.ok(aliceAppsRes.json.approvals?.some((a) => a.id === svcOwnerApproval.id && a.canDecide === true), 'service account owner must see and be allowed to decide unassigned service-account approval via ownedServiceAccountIds')
      const bobAppsRes = await bobClient.call('GET', `${API.approvals}?status=pending`)
      assert.equal(bobAppsRes.status, 200)
      assert.equal(bobAppsRes.json.approvals?.some((a) => a.id === svcOwnerApproval.id), false, 'non-owner must not see service-account approval')
      const bobDecideSvc = await bobClient.call('POST', `${API.approvals}/${encodeURIComponent(svcOwnerApproval.id)}/decision`, { action: 'approve' })
      assert.equal(bobDecideSvc.status, 403, 'non-owner must be forbidden from deciding service-account approval')
      const aliceDecideSvc = await aliceVdV16.call('POST', `${API.approvals}/${encodeURIComponent(svcOwnerApproval.id)}/decision`, { action: 'approve', note: 'Approved by owner' })
      assert.equal(aliceDecideSvc.status, 200)
      assert.equal(aliceDecideSvc.json.status, 'approved')

      // Issue #11: web_workspace first-time IM dispatch (workspace exists with device_id=NULL) must NOT mint a fake device_id;
      // it queues with target_workspace_id so container bootstrap registers real Ed25519 device and atomically binds queued runs.
      await db.run(
        `INSERT INTO web_workspaces (
           id, tenant_id, user_id, device_id, workspace_kind, vnc_internal_endpoint, status, volume_ref,
           disk_quota_bytes, memory_limit_bytes, internal_endpoint,
           last_active_at, started_at, stopped_at, updated_at
         ) VALUES ($1, $2, $3, NULL, 'web', NULL, 'sleeping', 'vol-bob-first', 5368709120, 2147483648, NULL, $4, NULL, $4, $4)`,
        ['ws-bob-first', 'phase3-org', bobId, nowMs],
      )
      const bindWebWs = await reqJson(base, 'POST', '/admin/api/im-bindings', {
        provider: 'dingtalk',
        externalChatId: 'cid_ding_web_ws',
        targetKind: 'web_workspace',
        targetUserId: bobId,
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(bindWebWs.status, 201)
      const dingWsOk = await reqJson(base, 'POST', `${API.imWebhookBase}/dingtalk/webhook`, {
        conversationId: 'cid_ding_web_ws', conversationType: '1',
        msgId: 'ding-msg-ws-first',
        text: { content: 'First-time web_workspace dispatch' },
      }, makeDingHeaders())
      assert.equal(dingWsOk.status, 200)
      assert.equal(dingWsOk.json.dispatched, true, 'web_workspace IM binding must dispatch even on first-time workspace')
      const bobWsBeforeBoot = await db.get('SELECT device_id FROM web_workspaces WHERE tenant_id = $1 AND id = $2', ['phase3-org', 'ws-bob-first'])
      assert.equal(bobWsBeforeBoot?.device_id, null, 'first-time IM dispatch must keep web_workspaces.device_id=NULL until real container bootstrap')
      const queuedWsRun = await db.get('SELECT device_id, target_workspace_id FROM task_runs WHERE tenant_id = $1 AND id = $2', ['phase3-org', dingWsOk.json.runId])
      assert.equal(queuedWsRun?.device_id, null)
      assert.equal(queuedWsRun?.target_workspace_id, 'ws-bob-first')

      // Wait for the background wake triggered by IM dispatch to send the container bootstrap token to orchestratorStub,
      // avoiding a race where a manually issued token is invalidated by ensureWorkspaceRunning's DELETE+INSERT.
      let ensureCall
      const waitDeadline = Date.now() + 5000
      while (Date.now() < waitDeadline) {
        ensureCall = orchestratorEnsures.find((e) => e.workspaceId === 'ws-bob-first')
        if (ensureCall !== undefined) break
        await new Promise((ok) => setTimeout(ok, 25))
      }
      assert.ok(ensureCall !== undefined, 'IM dispatch for first-time web_workspace must trigger orchestrator ensure')
      const bobBootToken = JSON.parse(ensureCall.body).env?.DSMATRIX_WEB_BOOTSTRAP_TOKEN
      assert.ok(typeof bobBootToken === 'string' && bobBootToken !== '', 'orchestrator ensure must include DSMATRIX_WEB_BOOTSTRAP_TOKEN')
      const bobBoot = await bootstrapManagedWorkspaceSession({
        serverUrl: base,
        workspaceId: 'ws-bob-first',
        bootstrapToken: bobBootToken,
        stateFile: join(work, 'bob-ws-state.enc.json'),
        masterKey: deriveManagedMasterKey('ws-bob-first', 'test-machine'),
      })
      const bobWsAfterBoot = await db.get('SELECT device_id FROM web_workspaces WHERE tenant_id = $1 AND id = $2', ['phase3-org', 'ws-bob-first'])
      assert.equal(bobWsAfterBoot?.device_id, bobBoot.state.deviceId, 'bootstrap must register real workspace device_id')
      // Double-bootstrap on already bound workspace must fail with 409 workspace_already_bootstrapped.
      const duplicateBootTok = await app.auth.issueWorkspaceBootstrapToken(bobId, 'ws-bob-first')
      const dupKeyPair = generateKeyPairSync('ed25519')
      const dupBootRes = await reqJson(base, 'POST', API.webWorkspaceBootstrap, {
        workspaceId: 'ws-bob-first',
        bootstrapToken: duplicateBootTok,
        publicKey: dupKeyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      })
      assert.equal(dupBootRes.status, 409, 'duplicate bootstrap on already bound workspace must return 409')
      assert.equal(dupBootRes.json.error, 'workspace_already_bootstrapped')
      const bobWsClient = new UserSessionClient({
        state: bobBoot.state,
        accessToken: bobBoot.accessToken,
        accessExpiresInSeconds: bobBoot.accessExpiresInSeconds,
      })
      const bobPoll = await bobWsClient.pollDeviceRun()
      assert.equal(bobPoll.run?.runId, dingWsOk.json.runId, 'real bootstrapped workspace must immediately claim queued IM run')
      await bobWsClient.completeDeviceRun(bobPoll.run.runId, bobPoll.run.leaseToken, {
        exitCode: 0,
        exitSignal: null,
        timedOut: false,
        cancelled: false,
      })

      // WeCom GET echostr + POST encrypted XML including CDATA `<ChatId>` smuggling attempt.
      const wcTs = String(Math.floor(Date.now() / 1000))
      const wcNonce = 'wc-nonce-1'
      const wcEchoEnc = encryptWeCom(wecomAesKey, wecomCorpId, 'wecom-echo-ok')
      const wcEchoSig = createHash('sha1').update([wecomToken, wcTs, wcNonce, wcEchoEnc].sort().join('')).digest('hex')
      const wcGet = await fetch(`${base}${API.imWebhookBase}/wecom/webhook?msg_signature=${wcEchoSig}&timestamp=${wcTs}&nonce=${wcNonce}&echostr=${encodeURIComponent(wcEchoEnc)}`)
      assert.equal(wcGet.status, 200)
      assert.equal(await wcGet.text(), 'wecom-echo-ok')

      const wcXmlInner = '<xml><FromUserName><![CDATA[wx_user_1]]></FromUserName><MsgId>wc-msg-1</MsgId><Content><![CDATA[<ChatId>evil_smuggled_chat</ChatId> Run WeCom report]]></Content></xml>'
      const wcEnc = encryptWeCom(wecomAesKey, wecomCorpId, wcXmlInner)
      const wcSig = createHash('sha1').update([wecomToken, wcTs, wcNonce, wcEnc].sort().join('')).digest('hex')
      const wcPostBody = `<xml><Encrypt><![CDATA[${wcEnc}]]></Encrypt></xml>`
      const wcBad = await fetch(`${base}${API.imWebhookBase}/wecom/webhook?msg_signature=bad&timestamp=${wcTs}&nonce=${wcNonce}`, {
        method: 'POST',
        headers: { 'content-type': 'application/xml' },
        body: wcPostBody,
      })
      assert.equal(wcBad.status, 401, 'tampered WeCom signature must be rejected')
      const wcOk = await fetch(`${base}${API.imWebhookBase}/wecom/webhook?msg_signature=${wcSig}&timestamp=${wcTs}&nonce=${wcNonce}`, {
        method: 'POST',
        headers: { 'content-type': 'application/xml' },
        body: wcPostBody,
      })
      assert.equal(wcOk.status, 200)
      const wcJson = await wcOk.json()
      assert.equal(wcJson.dispatched, true, 'WeCom XML parser must ignore <ChatId> smuggled inside <Content> CDATA and match real FromUserName wx_user_1')

      // Wait briefly for async outbound IM notification calls to reach our local HTTP stub.
      for (let i = 0; i < 40 && imOutboundHits.length < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(imOutboundHits.length >= 3, `expected >= 3 outbound IM card requests to local stub, got ${imOutboundHits.length}`)

      // 5a. Verify unauthenticated browser navigation to VNC redirects 302 to /v1/auth/web-login?returnTo=...
      // and Feishu approval cards include interactive approve/deny action buttons.
      const unauthVncNav = await fetch(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(aprId)}`,
        { headers: { accept: 'text/html' }, redirect: 'manual' },
      )
      assert.equal(unauthVncNav.status, 302, 'unauthenticated HTML navigation to VNC must redirect to web-login')
      const locHeader = unauthVncNav.headers.get('location') ?? ''
      assert.ok(locHeader.startsWith('/v1/auth/web-login?returnTo='), `unexpected VNC login redirect: ${locHeader}`)
      assert.ok(decodeURIComponent(locHeader.split('returnTo=')[1] ?? '').startsWith('/v1/computer-nodes/'), 'returnTo must preserve VNC path')

      const hitsBeforeFeishuApr = imOutboundHits.length
      const feishuApr = await aliceVdV16.call('POST', API.approvals, {
        deviceId: aliceVd.deviceId,
        kind: 'tool_approval',
        toolName: 'mcp__erp__submit',
        reason: 'Feishu interactive card button test',
      })
      assert.equal(feishuApr.status, 201)
      let feishuAprCard
      for (let i = 0; i < 60; i += 1) {
        feishuAprCard = imOutboundHits.slice(hitsBeforeFeishuApr).find((h) => String(h.url ?? '').includes('/open-apis/im/v1/messages'))
        if (feishuAprCard !== undefined) break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(feishuAprCard, 'expected outbound Feishu approval card')
      const feishuPayload = JSON.parse(String(feishuAprCard.body))
      const cardContent = JSON.parse(String(feishuPayload.content))
      assert.ok(
        Array.isArray(cardContent.elements) && cardContent.elements.some((el) => el.tag === 'action' && Array.isArray(el.actions) && el.actions.length >= 2),
        'Feishu approval card must include native approve/deny action buttons',
      )

      // Verify signed artifact download ticket (200 with ticket, 401 tampered, 403 non-owner cannot mint).
      const artTicketRes = await aliceVdV16.call('POST', `${API.artifacts}/${encodeURIComponent(artId)}/download-ticket`, {})
      assert.equal(artTicketRes.status, 200, `artifact download-ticket failed: ${artTicketRes.text}`)
      assert.ok(typeof artTicketRes.json.url === 'string' && artTicketRes.json.url.includes('ticket='))
      const artByTicket = await fetch(artTicketRes.json.url)
      assert.equal(artByTicket.status, 200, 'artifact download via signed ticket must return 200')
      const artTampered = await fetch(`${base}${API.artifacts}/${encodeURIComponent(artId)}?ticket=bad.sig`)
      assert.equal(artTampered.status, 401, 'tampered artifact download ticket must return 401')
      const bobMintDenied = await bobClient.call('POST', `${API.artifacts}/${encodeURIComponent(artId)}/download-ticket`, {})
      assert.equal(bobMintDenied.status, 403, 'non-owner must be denied artifact download ticket')

      // 5b. Verify terminal TaskRun notifications honor scheduled_jobs.notify_policy ('on_failure' vs 'always')
      // and IM-triggered run completions push result cards back to the bound IM chat.
      const waitOutboundMatch = async (startIdx, needle) => {
        for (let i = 0; i < 60; i += 1) {
          if (imOutboundHits.slice(startIdx).some((h) => String(h.body).includes(needle))) {
            return true
          }
          await new Promise((r) => setTimeout(r, 25))
        }
        return false
      }
      const makeJobForNotify = async (name, notifyPolicy, chatId) => {
        const jobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
          name,
          ownerUserId: svcAccRes.json.id,
          prompt: 'notify policy check',
          scheduleKind: 'cron',
          scheduleExpr: '0 9 * * *',
          timeZone: 'Asia/Shanghai',
          runnerLabels: ['linux'],
          permissionMode: 'workspace-write',
          securityProfile: 'strict',
          notifyPolicy,
          maxConcurrency: 2,
          timeoutSeconds: 600,
        }, { cookie: adminCookie })
        assert.equal(jobRes.status, 201)
        const bindRes = await reqJson(base, 'POST', '/admin/api/im-bindings', {
          provider: 'dingtalk',
          externalChatId: chatId,
          targetKind: 'service_job',
          targetUserId: aliceId,
          targetJobId: jobRes.json.id,
          enabled: true,
        }, { cookie: adminCookie })
        assert.equal(bindRes.status, 201)
        return jobRes.json.id
      }
      const runJobToTerminal = async (jobId, exitCode, errorSummary) => {
        const trig = await reqJson(base, 'POST', `/admin/api/schedules/${jobId}/trigger`, {}, { cookie: adminCookie })
        assert.equal(trig.status, 201)
        const runId = trig.json.id
        const leaseToken = 'lease-notify-' + randomBytes(6).toString('hex')
        await db.run(
          "UPDATE task_runs SET status = 'running', device_id = $1, runner_id = NULL, lease_token = $2, lease_expires_at = $3, started_at = $4 WHERE tenant_id = $5 AND id = $6",
          [aliceVd.deviceId, leaseToken, Date.now() + 60_000, Date.now() - 1000, 'phase3-org', runId],
        )
        const done = await aliceVdV16.call(
          'POST',
          `/v1/device/runs/${encodeURIComponent(runId)}/complete`,
          { exitCode, exitSignal: null, timedOut: false, cancelled: false, ...(errorSummary ? { errorSummary } : {}) },
          { [RUNNER_LEASE_HEADER]: leaseToken },
        )
        assert.equal(done.status, 200)
        return runId
      }

      // on_failure + succeeded -> must NOT push to that chat
      const onFailJobId = await makeJobForNotify('仅失败告警任务', 'on_failure', 'cid_ding_notify_on_fail')
      const hitsBeforeOnFailOk = imOutboundHits.length
      await runJobToTerminal(onFailJobId, 0)
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(
        imOutboundHits.slice(hitsBeforeOnFailOk).some((h) => String(h.body).includes('cid_ding_notify_on_fail')),
        false,
        'notifyPolicy=on_failure must not push card when run succeeds',
      )

      // on_failure + failed -> MUST push failure alert card
      const hitsBeforeOnFailErr = imOutboundHits.length
      await runJobToTerminal(onFailJobId, 1, 'simulated_exit_error')
      assert.equal(
        await waitOutboundMatch(hitsBeforeOnFailErr, 'simulated_exit_error'),
        true,
        'notifyPolicy=on_failure must push alert card when run fails',
      )

      // always + succeeded -> MUST push completion card
      const alwaysJobId = await makeJobForNotify('总是通知任务', 'always', 'cid_ding_notify_always')
      const hitsBeforeAlwaysOk = imOutboundHits.length
      await runJobToTerminal(alwaysJobId, 0)
      assert.equal(
        await waitOutboundMatch(hitsBeforeAlwaysOk, 'cid_ding_notify_always'),
        true,
        'notifyPolicy=always must push completion card when run succeeds',
      )

      // IM-triggered standalone device run completion -> MUST push result card
      const hitsBeforeImRunDone = imOutboundHits.length
      const imLease = 'lease-im-done-' + randomBytes(6).toString('hex')
      await db.run(
        "UPDATE task_runs SET status = 'running', device_id = $1, runner_id = NULL, lease_token = $2, lease_expires_at = $3, started_at = $4 WHERE tenant_id = $5 AND id = $6",
        [aliceVd.deviceId, imLease, Date.now() + 60_000, Date.now() - 1000, 'phase3-org', feishuJson.runId],
      )
      const imRunDone = await aliceVdV16.call(
        'POST',
        `/v1/device/runs/${encodeURIComponent(feishuJson.runId)}/complete`,
        { exitCode: 0, exitSignal: null, timedOut: false, cancelled: false },
        { [RUNNER_LEASE_HEADER]: imLease },
      )
      assert.equal(imRunDone.status, 200)
      assert.equal(
        await waitOutboundMatch(hitsBeforeImRunDone, 'DSMatrix 任务已完成'),
        true,
        'IM-triggered run completion must push result card back to bound IM chat',
      )

      // 6. Privacy isolation across roles (admin / sysadmin / secadmin / auditor) for human vs service tasks,
      // plus member offboard reassigning pending approval to admin pool (cancel/deny only, no resume/screenshot).
      const sysRes = await reqJson(base, 'POST', '/admin/api/users', { name: 'SysAdmin', email: 'sysadmin@dsmatrix.example', role: 'sysadmin' }, { cookie: adminCookie })
      const secRes = await reqJson(base, 'POST', '/admin/api/users', { name: 'SecAdmin', email: 'secadmin@dsmatrix.example', role: 'secadmin' }, { cookie: adminCookie })
      assert.ok(sysRes.status === 200 || sysRes.status === 201)
      assert.ok(secRes.status === 200 || secRes.status === 201)
      const threeAdminOn = await reqJson(base, 'PATCH', '/admin/api/organization', { threeAdminMode: true }, { cookie: adminCookie })
      assert.equal(threeAdminOn.status, 200)
      const secLogin = await reqJson(base, 'POST', '/admin/api/login/dev', { email: 'secadmin@dsmatrix.example' })
      const sysLogin = await reqJson(base, 'POST', '/admin/api/login/dev', { email: 'sysadmin@dsmatrix.example' })
      assert.equal(secLogin.status, 200)
      assert.equal(sysLogin.status, 200)
      const secCookie = secLogin.setCookie.map((c) => c.split(';')[0]).join('; ')
      const sysCookie = sysLogin.setCookie.map((c) => c.split(';')[0]).join('; ')

      // Human personal TaskRun & artifact privacy for all admin roles.
      const humanRunAdmin = await reqJson(base, 'GET', `/admin/api/runs/${encodeURIComponent(run1Id)}`, undefined, { cookie: adminCookie })
      assert.equal(humanRunAdmin.status, 200)
      assert.equal(humanRunAdmin.json.run.subjectAccountKind, 'human')
      assert.equal(humanRunAdmin.json.run.contentPrivate, true)
      assert.equal(humanRunAdmin.json.run.prompt, null, 'admin run detail must hide human member prompt')
      assert.equal(humanRunAdmin.json.run.error_summary, null, 'admin run detail must hide human member error_summary')
      assert.deepEqual(humanRunAdmin.json.events, [], 'admin run detail must hide human member events')
      assert.deepEqual(humanRunAdmin.json.artifacts, [], 'admin run detail must hide human member artifact list')
      assert.ok(humanRunAdmin.json.artifactCount >= 1, 'admin run detail should still report artifactCount metadata')
      const adminHumanArt = await fetch(`${base}${API.artifacts}/${encodeURIComponent(artId)}`, { headers: { cookie: adminCookie } })
      assert.equal(adminHumanArt.status, 403, 'admin must be blocked from downloading human member task artifact')
      const adminHumanArtJson = await adminHumanArt.json()
      assert.equal(adminHumanArtJson.error, 'member_content_private')

      // Issues #4, #8, #13:
      // (#13) Validate dshSessionId ownership (404 unknown, 403 wrong device, 201 + pollDeviceRun delivery on target device).
      const syncSessAlice = await aliceVdV16.call('PUT', API.sessionsIndex, {
        entries: [
          { dshSessionId: 'sess-vd-owned', title: 'VD 会话', workspaceLabel: '/work', preset: 'default', updatedAt: Date.now() },
        ],
      })
      assert.equal(syncSessAlice.status, 200)
      const badUnknownSess = await aliceVdV16.call('POST', API.runs, {
        targetDeviceId: aliceVd.deviceId,
        prompt: 'resume unknown session',
        dshSessionId: 'sess-does-not-exist',
      })
      assert.equal(badUnknownSess.status, 404)
      assert.equal(badUnknownSess.json.error, 'session_not_found_on_target_device')
      const enablePhysRes = await alicePhysClient.call('PATCH', `${API.computerNodes}/${encodeURIComponent(alicePhys.deviceId)}`, {
        remoteDispatchEnabled: true,
      })
      assert.equal(enablePhysRes.status, 200)
      const badWrongDeviceSess = await aliceVdV16.call('POST', API.runs, {
        targetDeviceId: alicePhys.deviceId,
        prompt: 'resume session on wrong device',
        dshSessionId: 'sess-vd-owned',
      })
      assert.equal(badWrongDeviceSess.status, 403)
      assert.equal(badWrongDeviceSess.json.error, 'session_device_mismatch')
      // Cross-user session probing must return 404 (no 403 existence oracle).
      const crossUserProbe = await bobClient.call('PATCH', `${API.computerNodes}/${encodeURIComponent(bobDev.deviceId)}`, { remoteDispatchEnabled: true })
      assert.equal(crossUserProbe.status, 200)
      const probeRes = await bobClient.call('POST', API.runs, {
        targetDeviceId: bobDev.deviceId,
        prompt: 'probe alice session id',
        dshSessionId: 'sess-vd-owned',
      })
      assert.equal(probeRes.status, 404, 'cross-user dshSessionId probe must return 404 instead of 403 oracle')
      assert.equal(probeRes.json.error, 'session_not_found_on_target_device')

      const syncSessPhys = await alicePhysClient.call('PUT', API.sessionsIndex, {
        entries: [
          { dshSessionId: 'sess-phys-owned', title: '桌面会话', workspaceLabel: '/work', preset: 'default', updatedAt: Date.now() },
        ],
      })
      assert.equal(syncSessPhys.status, 200)

      const validSessRun = await alicePhysClient.call('POST', API.runs, {
        targetDeviceId: alicePhys.deviceId,
        prompt: 'SENSITIVE_PERSONAL_CANCEL_PROMPT',
        dshSessionId: 'sess-phys-owned',
      })
      assert.equal(validSessRun.status, 201)
      const validSessPoll = await alicePhysClient.call('POST', API.deviceRunsPoll, {})
      assert.equal(validSessPoll.status, 200)
      assert.equal(validSessPoll.json.run?.runId, validSessRun.json.id)
      assert.equal(validSessPoll.json.run?.dshSessionId, 'sess-phys-owned', 'pollDeviceRun must deliver dshSessionId (#13)')
      assert.equal(validSessPoll.json.run?.sessionPreset, 'default', 'pollDeviceRun must deliver sessionPreset (#13)')

      // (#8) Put run in awaiting_approval with pending approval, enqueue next run on same device,
      // cancel via admin API (checking #4 redaction!), then simulate disconnected node + expired lease -> schedulerTick reclaims slot!
      const stuckApr = await alicePhysClient.call('POST', API.approvals, {
        runId: validSessRun.json.id,
        deviceId: alicePhys.deviceId,
        kind: 'tool_approval',
        toolName: 'mcp__test__op',
        reason: 'Await approval before disconnect',
      })
      assert.equal(stuckApr.status, 201)
      const hbAwait = await alicePhysClient.call(
        'POST',
        `/v1/device/runs/${encodeURIComponent(validSessRun.json.id)}/heartbeat`,
        { status: 'awaiting_approval' },
        { [RUNNER_LEASE_HEADER]: validSessPoll.json.run.leaseToken },
      )
      assert.equal(hbAwait.status, 200)
      const nextQueuedRun = await alicePhysClient.call('POST', API.runs, {
        targetDeviceId: alicePhys.deviceId,
        prompt: 'next queued task after stuck awaiting_approval',
      })
      assert.equal(nextQueuedRun.status, 201)

      // (#4) Admin cancel response for human member run must redact prompt, error_summary, and gateway_key_hash.
      const cancelHumanRes = await reqJson(base, 'POST', `/admin/api/runs/${encodeURIComponent(validSessRun.json.id)}/cancel`, { reason: 'operator_cleanup' }, { cookie: adminCookie })
      assert.equal(cancelHumanRes.status, 200)
      assert.equal(cancelHumanRes.json.subjectAccountKind, 'human')
      assert.equal(cancelHumanRes.json.contentPrivate, true)
      assert.equal(cancelHumanRes.json.prompt, null, 'POST /admin/api/runs/:id/cancel must redact human member prompt (#4)')
      assert.equal(cancelHumanRes.json.error_summary, null, 'POST /admin/api/runs/:id/cancel must redact human member error_summary (#4)')
      assert.equal(cancelHumanRes.json.gateway_key_hash, undefined, 'cancel response must never expose gateway_key_hash (#4)')

      // Simulate disconnected device (never sends another heartbeat): lease expired 24h ago -> zombie reclaim finalizes awaiting_approval and frees device slot.
      await db.run('UPDATE task_runs SET lease_expires_at = $1 WHERE tenant_id = $2 AND id = $3', [Date.now() - 24 * 3_600_000, 'phase3-org', validSessRun.json.id])
      await app.automationStore.schedulerTick(Date.now())
      const reclaimedRow = await app.automationStore.getRun(validSessRun.json.id)
      assert.equal(reclaimedRow?.status, 'cancelled', 'cancelled awaiting_approval run with expired lease must finalize to cancelled (#8)')
      const stuckAprAfter = await app.approvalStore.getApprovalRow(stuckApr.json.id)
      assert.equal(stuckAprAfter?.status, 'cancelled', 'pending approval on cancelled run must be cancelled (#8)')
      const nextClaim = await alicePhysClient.call('POST', API.deviceRunsPoll, {})
      assert.equal(nextClaim.status, 200)
      assert.equal(nextClaim.json.run?.runId, nextQueuedRun.json.id, 'device must immediately claim next queued run once awaiting_approval slot is reclaimed (#8)')
      await alicePhysClient.call(
        'POST',
        `/v1/device/runs/${encodeURIComponent(nextQueuedRun.json.id)}/complete`,
        { exitCode: 0, exitSignal: null, timedOut: false, cancelled: false },
        { [RUNNER_LEASE_HEADER]: nextClaim.json.run.leaseToken },
      )

      // Service-account approval, screenshot, run detail, and artifact checks.
      const svcRunId = await runJobToTerminal(onFailJobId, 0)
      const svcArtBlob = await putArtifactBlobFromBuffer(db, 'phase3-org', cfg.artifactsDir, Buffer.from('svc-report-ok', 'utf8'))
      const svcArtId = 'art-svc-' + randomBytes(4).toString('hex')
      await db.run(
        `INSERT INTO task_run_artifacts (id, tenant_id, run_id, rel_path, sha256, size_bytes, mime_type, created_at)
         VALUES ($1, 'phase3-org', $2, 'out/svc-report.txt', $3, $4, 'text/plain', $5)`,
        [svcArtId, svcRunId, svcArtBlob.sha256, svcArtBlob.sizeBytes, Date.now()],
      )
      const svcRunAdmin = await reqJson(base, 'GET', `/admin/api/runs/${encodeURIComponent(svcRunId)}`, undefined, { cookie: adminCookie })
      assert.equal(svcRunAdmin.status, 200)
      assert.equal(svcRunAdmin.json.run.subjectAccountKind, 'service')
      assert.equal(svcRunAdmin.json.run.contentPrivate, false)
      assert.equal(svcRunAdmin.json.run.prompt, 'notify policy check')
      assert.ok(svcRunAdmin.json.artifacts.some((a) => a.id === svcArtId))
      const adminSvcArt = await fetch(`${base}${API.artifacts}/${encodeURIComponent(svcArtId)}`, { headers: { cookie: adminCookie } })
      assert.equal(adminSvcArt.status, 200, 'admin must be able to download service-account task artifact')
      const secSvcArt = await fetch(`${base}${API.artifacts}/${encodeURIComponent(svcArtId)}`, { headers: { cookie: secCookie } })
      assert.equal(secSvcArt.status, 403, 'secadmin must remain blocked from downloading service-account task artifact')
      // secadmin and auditor cannot be assigned as service account owner.
      const secOwnerReject = await reqJson(base, 'POST', '/admin/api/service-accounts', {
        name: 'SecAdmin Owned Svc',
        ownerUserId: secRes.json.id,
      }, { cookie: adminCookie })
      assert.equal(secOwnerReject.status, 400, 'secadmin must not be allowed as service account owner')
      assert.equal(secOwnerReject.json.error, 'invalid_owner_user')
      // Changing an active service account owner's role to secadmin must be rejected with 409.
      const demoteOwnerToSec = await reqJson(base, 'PATCH', `/admin/api/users/${encodeURIComponent(aliceId)}`, { role: 'secadmin' }, { cookie: adminCookie })
      assert.equal(demoteOwnerToSec.status, 409, 'user owning active service account must not be switched to secadmin')
      assert.equal(demoteOwnerToSec.json.error, 'owner_has_active_service_accounts')

      const svcAprId = 'apr-svc-' + randomBytes(4).toString('hex')
      await db.run(
        `INSERT INTO approval_requests (
           id, tenant_id, run_id, user_id, approver_user_id, device_id, runner_id, kind, tool_name,
           reason, payload_json, screenshot_sha256, status, decision_json, decided_by, created_at, expires_at, decided_at
         ) VALUES ($1, 'phase3-org', $2, $3, NULL, NULL, NULL, 'tool_approval', 'mcp__corp__deploy', 'Service account tool approval', '{}', $4, 'pending', NULL, NULL, $5, $6, NULL)`,
        [svcAprId, svcRunId, svcAccRes.json.id, shotSha, Date.now(), Date.now() + 300_000],
      )
      const navWithSvcApr = await reqJson(base, 'GET', '/admin/api/navigation', undefined, { cookie: sysCookie })
      assert.equal(navWithSvcApr.status, 200)
      assert.ok(navWithSvcApr.json.counts.pendingApprovals >= 1, 'service-account pool approval must be counted in pendingApprovals')
      const sysSvcShot = await fetch(`${base}/admin/api/approvals/${encodeURIComponent(svcAprId)}/screenshot`, { headers: { cookie: sysCookie } })
      assert.equal(sysSvcShot.status, 200, 'sysadmin must be able to view service-account approval screenshot')
      const secSvcShot = await fetch(`${base}/admin/api/approvals/${encodeURIComponent(svcAprId)}/screenshot`, { headers: { cookie: secCookie } })
      assert.equal(secSvcShot.status, 403, 'secadmin must be blocked from viewing service-account approval screenshot')
      // Even if approver_user_id points directly to secadmin, secadmin must still be blocked from viewing service-account screenshots.
      await db.run('UPDATE approval_requests SET approver_user_id = $1 WHERE tenant_id = $2 AND id = $3', [secRes.json.id, 'phase3-org', svcAprId])
      const secAssignedSvcShot = await fetch(`${base}/admin/api/approvals/${encodeURIComponent(svcAprId)}/screenshot`, { headers: { cookie: secCookie } })
      assert.equal(secAssignedSvcShot.status, 403, 'secadmin assigned as approver_user_id must still be blocked from viewing service-account screenshot')
      await db.run('UPDATE approval_requests SET approver_user_id = NULL WHERE tenant_id = $1 AND id = $2', ['phase3-org', svcAprId])
      const secDecideSvcTool = await reqJson(base, 'POST', `/admin/api/approvals/${encodeURIComponent(svcAprId)}/decision`, { action: 'approve', note: 'sec ok' }, { cookie: secCookie })
      assert.equal(secDecideSvcTool.status, 200, 'secadmin must be able to decide service-account tool_approval')

      const secShot = await fetch(`${base}/admin/api/approvals/${encodeURIComponent(aprId)}/screenshot`, { headers: { cookie: secCookie } })
      assert.equal(secShot.status, 403, 'secadmin must be blocked from viewing member approval screenshot')
      const sysShotHuman = await fetch(`${base}/admin/api/approvals/${encodeURIComponent(aprId)}/screenshot`, { headers: { cookie: sysCookie } })
      assert.equal(sysShotHuman.status, 403, 'sysadmin must also be blocked from viewing human member approval screenshot')
      const freshTakeover = await aliceVdV16.call('POST', API.approvals, {
        deviceId: aliceVd.deviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'Secadmin VNC isolation check',
        timeoutSeconds: 120,
      })
      assert.equal(freshTakeover.status, 201)
      const secVncWs = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(freshTakeover.json.id)}`,
        { Cookie: secCookie },
      )
      assert.equal(secVncWs.status, 403, 'secadmin must be blocked from opening member noVNC takeover')
      secVncWs.socket.destroy()

      const pendingBeforeOffboard = await app.approvalStore.getApprovalRow(physTakeover.json.id)
      assert.equal(pendingBeforeOffboard?.approver_user_id, aliceId)
      const offboardRes = await reqJson(base, 'PATCH', `/admin/api/users/${encodeURIComponent(aliceId)}`, { status: 'disabled' }, { cookie: secCookie })
      assert.equal(offboardRes.status, 200)
      const afterOffboard = await app.approvalStore.getApprovalRow(physTakeover.json.id)
      assert.equal(afterOffboard?.approver_user_id, null, 'offboarding user must reassign pending approvals to admin pool (NULL)')
      const aliceImBindings = await db.all('SELECT enabled FROM im_channel_bindings WHERE tenant_id = $1 AND target_user_id = $2', ['phase3-org', aliceId])
      assert.ok(aliceImBindings.length > 0 && aliceImBindings.every((r) => Number(r.enabled) === 0), 'offboarding user must disable all their IM channel bindings')
      const sysResumeOffboarded = await reqJson(base, 'POST', `/admin/api/approvals/${encodeURIComponent(physTakeover.json.id)}/decision`, { action: 'resume', note: 'should fail' }, { cookie: sysCookie })
      assert.equal(sysResumeOffboarded.status, 403, 'sysadmin must not resume an offboarded human member takeover approval')
      const sysVncOffboarded = await openRawWebSocket(
        `${base}/v1/computer-nodes/${encodeURIComponent(aliceVd.deviceId)}/vnc?approvalId=${encodeURIComponent(freshTakeover.json.id)}`,
        { Cookie: sysCookie },
      )
      assert.equal(sysVncOffboarded.status, 403, 'sysadmin must not open noVNC on an offboarded human member virtual desktop')
      sysVncOffboarded.socket.destroy()
      const sysDecidePool = await reqJson(base, 'POST', `/admin/api/approvals/${encodeURIComponent(physTakeover.json.id)}/decision`, { action: 'cancel', note: 'offboard cleanup' }, { cookie: sysCookie })
      assert.equal(sysDecidePool.status, 200, 'sysadmin must be able to cancel admin-pool approval after user offboard')

      // Review Issue 20: concurrent mixed-kind approvals (desktop_takeover + tool_approval) in both creation orders.
      const mixedRunId = 'run_issue20_mixed_' + randomBytes(4).toString('hex')
      await db.run(
        `INSERT INTO task_runs (
           id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id,
           required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
           allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
           security_profile, permission_mode, timeout_seconds, prompt, status, attempt, max_attempts, queued_at
         ) VALUES ($1, 'phase3-org', NULL, 'remote', $2, $2, NULL, $3, '[]', NULL, NULL, '[]', NULL, '[]', 0, 'strict', 'workspace-write', 600, 'mixed approval state', 'running', 1, 1, $4)`,
        [mixedRunId, svcAccRes.json.id, aliceVd.deviceId, Date.now()],
      )
      const adminActor = { userId: sysRes.json.id, isAdmin: true, canManageSystem: true, canManageSecurity: true }
      // Order A: desktop_takeover first, then tool_approval -> must stay awaiting_takeover; decide takeover -> awaiting_approval; decide tool -> running.
      const aprTakeoverA = await app.approvalStore.createApproval(svcAccRes.json.id, {
        runId: mixedRunId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'Issue 20 order A takeover',
        timeoutSeconds: 120,
      })
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'awaiting_takeover')
      const aprToolA = await app.approvalStore.createApproval(svcAccRes.json.id, {
        runId: mixedRunId,
        kind: 'tool_approval',
        toolName: 'bash',
        reason: 'Issue 20 order A tool',
        timeoutSeconds: 120,
      })
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'awaiting_takeover', 'Issue 20: creating tool_approval while desktop_takeover is pending must not downgrade run status')
      await app.approvalStore.decideApproval(aprTakeoverA.id, adminActor, { action: 'resume' })
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'awaiting_approval', 'Issue 20: resolving takeover with pending tool_approval must transition to awaiting_approval')
      await app.approvalStore.decideApproval(aprToolA.id, adminActor, { action: 'approve' })
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'running', 'Issue 20: resolving last pending approval must restore running')

      // Order B: tool_approval first, then desktop_takeover -> awaiting_takeover; decide tool -> stays awaiting_takeover; expire takeover -> running.
      const aprToolB = await app.approvalStore.createApproval(svcAccRes.json.id, {
        runId: mixedRunId,
        kind: 'tool_approval',
        toolName: 'bash',
        reason: 'Issue 20 order B tool',
        timeoutSeconds: 120,
      })
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'awaiting_approval')
      const aprTakeoverB = await app.approvalStore.createApproval(svcAccRes.json.id, {
        runId: mixedRunId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'Issue 20 order B takeover',
        timeoutSeconds: 120,
      })
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'awaiting_takeover')
      await app.approvalStore.decideApproval(aprToolB.id, adminActor, { action: 'approve' })
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'awaiting_takeover', 'Issue 20: resolving tool_approval while takeover is pending must stay awaiting_takeover')
      await db.run('UPDATE approval_requests SET expires_at = $1 WHERE tenant_id = $2 AND id = $3', [Date.now() - 1000, 'phase3-org', aprTakeoverB.id])
      await app.approvalStore.expirePendingApprovals(Date.now())
      assert.equal((await app.automationStore.getRun(mixedRunId))?.status, 'running', 'Issue 20: expiring last pending takeover must restore running')

      // Verify full hash-chain audit integrity & Phase 3 audit actions.
      const chain = await verifyAudit(db, 'phase3-org')
      assert.equal(chain.ok, true, `audit hash-chain must stay intact: ${JSON.stringify(chain)}`)
      const actionsRows = await db.all('SELECT DISTINCT action FROM audit_events WHERE tenant_id = $1', ['phase3-org'])
      const actions = new Set(actionsRows.map((r) => r.action))
      for (const expectedAction of [
        'approval.requested',
        'approval.decided',
        'takeover.requested',
        'takeover.vnc_connected',
        'takeover.vnc_disconnected',
        'takeover.resumed',
        'im_binding.created',
        'im_webhook.dispatched',
        'im_webhook.result_notified',
        'approval.approver_offboarded',
      ]) {
        assert.ok(actions.has(expectedAction), `expected Phase 3 audit action ${expectedAction}`)
      }

      console.log(`✓ Phase 3 autonomous E2E verified (${dbUrl.startsWith('postgres') ? 'PostgreSQL' : 'SQLite'})`)
    } finally {
      for (const sock of [...vncUpstreams]) sock.destroy()
      await new Promise((ok) => vncServer.close(ok))
      imStub.closeAllConnections?.()
      await new Promise((ok) => imStub.close(ok))
      orchestratorStub.closeAllConnections?.()
      await new Promise((ok) => orchestratorStub.close(ok))
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
})
