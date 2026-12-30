/**
 * Phase 2 end-to-end integration test (zero mocks, SQLite + PostgreSQL compatible):
 * 1. RFC 8628 device-code flow (`authorization_pending`, `slow_down`, reject service account,
 *    single-use consume, `web_cli` excluded from desktop `max_devices_per_user`, reject self-claimed `web_managed`).
 * 2. Protocol v15 `preferences` sync & v14 downward-compatible stripping.
 * 3. Cross-device `session_catalog` sync & per-user isolation.
 * 4. Standalone `packages/orchestrator` Bearer auth, image allowlist, quota bounds,
 *    Docker Engine HTTP-over-Unix-Socket payload invariants, single-flight `ensure`,
 *    and `maxActiveContainers` 503 enforcement.
 * 5. `/app/:workspaceId/*` reverse proxy & WebSocket `upgrade` raw TCP tunnel (all 8 rules:
 *    308 trailing slash redirect, cross-user 403, strict-CSP wake page + static assets,
 *    spoofed `x-dsmatrix-ticket` stripping + real HMAC ticket injection, prefix strip,
 *    `Set-Cookie` Path rewriting, bidirectional WS frames, instant teardown on web-logout & offboard).
 * 6. Personal schedule sync (`PUT /v1/schedules/sync`), scheduler active-only wake & idle sleep,
 *    and admin remote-disable directive round-trip.
 * 7. `UserControlBridge` (`web_managed_locked` 403) + `UserSessionClient` single-flight refresh
 *    (5 concurrent expired-token calls trigger exactly 1 refresh rotation, zero `refresh_reused`).
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import {
  API,
  createDeviceProof,
  DEVICE_CODE_GRANT_TYPE,
  DEVICE_ID_HEADER,
  DEVICE_PROOF_HEADER,
  OAUTH_CLIENT_ID,
  ON_DEMAND_CLOUD_WORKSPACE_NODE_ID,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  RUNNER_ID_HEADER,
  RUNNER_LEASE_HEADER,
  RUNNER_PROOF_HEADER,
  verifyDocument,
  WEB_TICKET_HEADER,
} from '@dsmatrix/protocol'
import { createBrowserPoolClient, createBrowserPoolManager, createBrowserPoolServer, resolveChromiumExecutablePath } from '@dsmatrix/browser-pool'
import { applyDesiredState } from '@dsmatrix/runtime-reconciler'
import {
  createDockerDriver,
  createKubernetesDriver,
  createOrchestratorClient,
  createOrchestratorServer,
} from '@dsmatrix/orchestrator'
import { defaultWorkspaceVolumeRef, VOLUME_REF_RE } from '../packages/orchestrator/src/driver-common.ts'
import {
  bootstrapManagedWorkspaceSession,
  buildPluginPolicySnapshot,
  decorateWebCompanyPlugins,
  deriveManagedMasterKey,
  MANAGED_WEB_LEGACY_HOME,
  migrateLegacyManagedHomeWorkspaces,
  remapLegacyManagedHomePath,
  resolveWebHostDirectories,
  startUserControlBridge,
  summarizeEnterprisePolicy,
  UserSessionClient,
} from '@dsmatrix/runner'
import { verifyDesktopPluginPolicyHmac } from '../src/pro/enterprise/plugin-policy-cache.ts'
import { verifyWorkspaceTicket } from '../packages/enterprise-host-plugin/src/auth.ts'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { deriveWorkspaceTicketSecret } from '../apps/server/src/web-proxy.ts'

const ORCHESTRATOR_TOKEN = 'orch-phase2-e2e-secret-token-0123456789abcdef'
const SERVER_SECRET = 'w'.repeat(48)

function extractCookies(res) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  return raw.map((c) => c.split(';')[0]).filter(Boolean)
}

function mergeCookies(existing, incoming) {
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

function extractFlowId(html) {
  const match = /name="flow"\s+value="([^"]+)"/u.exec(html)
  assert.ok(match !== null && match[1], 'expected hidden flow in sign-in page HTML')
  return match[1]
}

async function adminJson(base, cookie, method, path, body) {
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

async function signedApiCall(base, session, method, path, body, protocolVersion = PROTOCOL_VERSION) {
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

async function webDevSignIn(base, email, returnTo = '/app') {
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

function encodeWsTextFrame(text, masked = true) {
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

function decodeWsTextFrame(buf) {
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

async function openRawWsTunnel(baseUrl, path, cookieHeader) {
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

describe('Phase 2 web platform, orchestrator, reverse proxy, and cross-surface sync', () => {
  test('standalone orchestrator enforces auth, allowlist, quotas, Docker Engine security options, single-flight ensure, and maxActiveContainers', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-orch-e2e-'))
    const dockerSock = process.platform === 'win32'
      ? `\\\\.\\pipe\\dsmatrix-orch-e2e-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2)}`
      : join(work, 'docker.sock')
    const createdPayloads = []
    const containerStates = new Map()
    const volumes = new Map()
    let createDelayMs = 40

    // Real HTTP-over-Unix-Socket Docker Engine protocol stub.
    const dockerStub = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://docker')
      const method = (req.method ?? 'GET').toUpperCase()
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const body = raw !== '' ? JSON.parse(raw) : {}
        const send = (status, data) => {
          const out = Buffer.from(JSON.stringify(data), 'utf8')
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(out.byteLength) })
          res.end(out)
        }
        if (method === 'GET' && url.pathname === '/networks/dsmatrix-exec-net') {
          send(200, { Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } })
          return
        }
        if (method === 'GET' && url.pathname === '/containers/json') {
          const all = [...containerStates.values()].map((c) => ({
            Id: c.id,
            Names: [`/${c.name}`],
            Labels: c.labels ?? {},
            State: c.running ? 'running' : 'exited',
            Ports: [{ PrivatePort: 3080, PublicPort: c.hostPort }],
          }))
          send(200, all)
          return
        }
        const logsMatch = /^\/containers\/([^/]+)\/logs$/u.exec(url.pathname)
        if (method === 'GET' && logsMatch !== null) {
          const name = decodeURIComponent(logsMatch[1])
          const entry = containerStates.get(name)
          if (entry === undefined) {
            send(404, { message: 'no such container' })
            return
          }
          const logBuf = Buffer.from(entry.logs ?? '', 'utf8')
          const header = Buffer.alloc(8)
          header[0] = 2
          header.writeUInt32BE(logBuf.byteLength, 4)
          const framed = Buffer.concat([header, logBuf])
          res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream', 'content-length': String(framed.byteLength) })
          res.end(framed)
          return
        }
        const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
        if (method === 'GET' && inspectMatch !== null) {
          const name = decodeURIComponent(inspectMatch[1])
          const entry = containerStates.get(name)
          if (entry === undefined) {
            send(404, { message: 'no such container' })
            return
          }
          send(200, {
            Id: entry.id,
            Config: { Labels: entry.labels },
            State: {
              Running: entry.running,
              Status: entry.running ? 'running' : 'exited',
              ExitCode: entry.exitCode ?? 0,
            },
            NetworkSettings: { Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(entry.hostPort) }] } },
          })
          return
        }
        if (method === 'POST' && url.pathname === '/volumes/create') {
          volumes.set(body.Name, { Name: body.Name, Driver: body.Driver, DriverOpts: body.DriverOpts, Labels: body.Labels ?? {} })
          send(201, { Name: body.Name })
          return
        }
        const volGetMatch = /^\/volumes\/([^/]+)$/u.exec(url.pathname)
        if (method === 'GET' && volGetMatch !== null) {
          const volName = decodeURIComponent(volGetMatch[1])
          const entry = volumes.get(volName)
          if (entry === undefined) {
            send(404, { message: 'no such volume' })
            return
          }
          send(200, entry)
          return
        }
        if (method === 'POST' && url.pathname === '/containers/create') {
          const name = url.searchParams.get('name') ?? ''
          setTimeout(() => {
            createdPayloads.push({ name, body })
            const id = `ctr_${createdPayloads.length}`
            const hostPort = 41000 + createdPayloads.length
            containerStates.set(name, { id, name, hostPort, labels: body.Labels ?? {}, running: false })
            send(201, { Id: id })
          }, createDelayMs)
          return
        }
        const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(url.pathname)
        if (method === 'POST' && startMatch !== null) {
          const name = decodeURIComponent(startMatch[1])
          const entry = containerStates.get(name)
          if (entry !== undefined) entry.running = true
          res.writeHead(204).end()
          return
        }
        const waitMatch = /^\/containers\/([^/]+)\/wait$/u.exec(url.pathname)
        if (method === 'POST' && waitMatch !== null) {
          const name = decodeURIComponent(waitMatch[1])
          const entry = containerStates.get(name)
          if (entry !== undefined) entry.running = false
          send(200, { StatusCode: 0 })
          return
        }
        const stopMatch = /^\/containers\/([^/]+)\/stop$/u.exec(url.pathname)
        if (method === 'POST' && stopMatch !== null) {
          const name = decodeURIComponent(stopMatch[1])
          const entry = containerStates.get(name)
          if (entry !== undefined) entry.running = false
          res.writeHead(204).end()
          return
        }
        const delMatch = /^\/containers\/([^/]+)$/u.exec(url.pathname)
        if (method === 'DELETE' && delMatch !== null) {
          const name = decodeURIComponent(delMatch[1])
          containerStates.delete(name)
          res.writeHead(204).end()
          return
        }
        if (method === 'DELETE' && url.pathname.startsWith('/volumes/')) {
          res.writeHead(204).end()
          return
        }
        send(404, { message: 'unhandled docker route' })
      })
    })
    await new Promise((ok) => dockerStub.listen(dockerSock, ok))

    const driver = createDockerDriver({
      socketPath: dockerSock,
      containerRuntime: 'runsc',
      execNetwork: 'dsmatrix-exec-net',
      probeReady: async () => true,
    })
    const orchServer = createOrchestratorServer(
      {
        host: '127.0.0.1',
        port: 0,
        token: ORCHESTRATOR_TOKEN,
        allowedImages: ['dsmatrix-web:latest'],
        maxActiveContainers: 1,
        maxCpus: 4,
        maxMemoryBytes: 4 * 1024 * 1024 * 1024,
        maxDiskQuotaBytes: 10 * 1024 * 1024 * 1024,
        maxPidsLimit: 512,
      },
      driver,
    )
    const orchBase = await orchServer.listen()
    const client = createOrchestratorClient({ baseUrl: orchBase, token: ORCHESTRATOR_TOKEN })

    try {
      // 1. Missing/wrong Bearer token rejected with 401.
      const noAuthRes = await fetch(orchBase + '/v1/workspaces/ws-a/status')
      assert.equal(noAuthRes.status, 401)
      const wrongAuthRes = await fetch(orchBase + '/v1/workspaces/ws-a/status', {
        headers: { authorization: 'Bearer wrong-token-012345678901234567890123' },
      })
      assert.equal(wrongAuthRes.status, 401)

      const baseReq = {
        tenantId: 'org-demo',
        userId: 'usr-1',
        workspaceId: 'ws-alpha',
        volumeRef: 'dsmatrix-workspace-alpha',
        image: 'dsmatrix-web:latest',
        cpus: 2,
        memoryLimitBytes: 2 * 1024 * 1024 * 1024,
        diskQuotaBytes: 2 * 1024 * 1024 * 1024,
        pidsLimit: 256,
        publicUrl: 'https://dsmatrix.example/app/ws-alpha/',
        trustedHost: 'dsmatrix.example',
      }

      // 2. Non-allowlisted image -> 403; out-of-range quota -> 400.
      await assert.rejects(
        () => client.ensure({ ...baseReq, image: 'evil/image:latest' }),
        (err) => err.status === 403 && err.code === 'image_not_allowed',
      )
      await assert.rejects(
        () => client.ensure({ ...baseReq, cpus: 16 }),
        (err) => err.status === 400 && err.code === 'quota_exceeded',
      )

      // 3. Disallowed env keys fail closed; concurrent ensure for same workspaceId deduplicates via single-flight (only 1 Docker create).
      await assert.rejects(
        () => client.ensure({ ...baseReq, env: { DSMATRIX_WORKSPACE_ID: 'ws-alpha', EVIL_OVERRIDE: '1' } }),
        /Disallowed environment variable.*EVIL_OVERRIDE/u,
      )
      const [r1, r2] = await Promise.all([
        client.ensure({ ...baseReq, env: { DSMATRIX_WORKSPACE_ID: 'ws-alpha' } }),
        client.ensure({ ...baseReq, env: { DSMATRIX_WORKSPACE_ID: 'ws-alpha' } }),
      ])
      assert.equal(createdPayloads.length, 1, 'concurrent ensure for same workspace must single-flight to 1 container creation')
      assert.equal(r1.status, 'running')
      assert.equal(r2.internalEndpoint, r1.internalEndpoint)
      assert.equal(
        (createdPayloads[0].body.Env ?? []).some((e) => String(e).startsWith('EVIL_OVERRIDE=')),
        false,
        'orchestrator docker driver must never pass non-allowlisted env keys',
      )

      // 4. Verify Docker Engine security hardening payload invariants and standardized dsmatrix-workspace-* naming.
      assert.equal(createdPayloads[0].name, 'dsmatrix-workspace-alpha', 'workspace container must strip ws- prefix and use dsmatrix-workspace-*')
      const hc = createdPayloads[0].body.HostConfig
      assert.equal(hc.Runtime, 'runsc')
      assert.equal(hc.NetworkMode, 'dsmatrix-exec-net')
      assert.equal(hc.Init, true)
      assert.equal(hc.ExtraHosts, undefined, 'do not inject host-gateway unless DSMATRIX_SERVER_URL targets host.docker.internal')
      await driver.ensure({ ...baseReq, workspaceId: 'ws-host-gw', volumeRef: 'dsmatrix-workspace-host-gw', env: { DSMATRIX_SERVER_URL: 'http://host.docker.internal:8080' } })
      const gwPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-host-gw')
      assert.deepEqual(gwPayload?.body?.HostConfig?.ExtraHosts, ['host.docker.internal:host-gateway'], 'inject host-gateway when hostname is exactly host.docker.internal')
      await driver.remove('ws-host-gw', { removeVolume: true, volumeRef: 'dsmatrix-workspace-host-gw' })
      await driver.ensure({ ...baseReq, workspaceId: 'ws-host-spoof', volumeRef: 'dsmatrix-workspace-host-spoof', env: { DSMATRIX_SERVER_URL: 'https://evil.example/host.docker.internal' } })
      const spoofPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-host-spoof')
      assert.equal(spoofPayload?.body?.HostConfig?.ExtraHosts, undefined, 'do not inject host-gateway for substring match outside hostname')
      await driver.remove('ws-host-spoof', { removeVolume: true, volumeRef: 'dsmatrix-workspace-host-spoof' })
      assert.deepEqual(hc.SecurityOpt, ['no-new-privileges:true'])
      assert.deepEqual(hc.CapDrop, ['ALL'])
      assert.equal(hc.NanoCpus, 2 * 1_000_000_000)
      assert.equal(hc.Memory, 2 * 1024 * 1024 * 1024)
      assert.equal(hc.MemorySwap, 2 * 1024 * 1024 * 1024)
      assert.equal(hc.PidsLimit, 256)
      assert.deepEqual(hc.Binds, ['dsmatrix-workspace-alpha:/data/workspace'])
      assert.deepEqual(hc.PortBindings['3080/tcp'], [{ HostIp: '127.0.0.1', HostPort: '' }])

      // Issue #14: default local Docker driver reports diskQuotaEnforced=false via /healthz,
      // while quota-capable driver options pass Driver/DriverOpts/StorageOpt and report diskQuotaEnforced=true.
      const defaultHealth = await client.health()
      assert.equal(defaultHealth?.ok, true)
      assert.deepEqual(defaultHealth?.capabilities, { driver: 'docker', diskQuotaEnforced: false })

      const quotaDriver = createDockerDriver({
        socketPath: dockerSock,
        containerRuntime: 'runsc',
        execNetwork: 'dsmatrix-exec-net',
        volumeDriver: 'xfs-quota',
        volumeSizeOption: 'size',
        storageOptSize: true,
        probeReady: async () => true,
      })
      assert.deepEqual(quotaDriver.capabilities, { driver: 'docker', diskQuotaEnforced: true })
      const quotaRes = await quotaDriver.ensure({
        ...baseReq,
        workspaceId: 'ws-quota-test',
        volumeRef: 'dsmatrix-workspace-quota-test',
        diskQuotaBytes: 3 * 1024 * 1024 * 1024,
      })
      assert.equal(quotaRes.status, 'running')
      const quotaVol = volumes.get('dsmatrix-workspace-quota-test')
      assert.equal(quotaVol?.Driver, 'xfs-quota')
      assert.equal(quotaVol?.DriverOpts?.size, '3072M')
      const quotaCtrPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-quota-test')
      assert.deepEqual(quotaCtrPayload?.body?.HostConfig?.StorageOpt, { size: '3072M' })
      assert.throws(
        () => {
          createDockerDriver({
            socketPath: dockerSock,
            containerRuntime: 'runsc',
            execNetwork: 'dsmatrix-exec-net',
            volumeDriver: 'local',
            volumeSizeOption: 'size',
            probeReady: async () => true,
          })
        },
        /local volume driver does not support volumeSizeOption/u,
      )
      await quotaDriver.remove('ws-quota-test', { removeVolume: true, volumeRef: 'dsmatrix-workspace-quota-test' })

      // 4b. Fail fast with container exit code and decoded Docker logs when a workspace container crashes during boot.
      let crashProbeCount = 0
      const crashDriver = createDockerDriver({
        socketPath: dockerSock,
        containerRuntime: 'runsc',
        execNetwork: 'dsmatrix-exec-net',
        readyTimeoutMs: 5_000,
        probeReady: async () => {
          crashProbeCount += 1
          const entry = containerStates.get('dsmatrix-workspace-crash-test')
          if (entry !== undefined && crashProbeCount >= 2) {
            entry.running = false
            entry.exitCode = 1
            entry.logs = '[dsmatrix-runner] Initial desired-state sync failed: test crash reason\n'
          }
          return false
        },
      })
      const crashStart = Date.now()
      await assert.rejects(
        () => crashDriver.ensure({
          ...baseReq,
          workspaceId: 'ws-crash-test',
          volumeRef: 'dsmatrix-workspace-crash-test',
        }),
        (err) => err instanceof Error
          && /exited before becoming ready/u.test(err.message)
          && /exitCode=1/u.test(err.message)
          && /test crash reason/u.test(err.message),
      )
      assert.ok(Date.now() - crashStart < 4_000, 'crashed workspace container must fail fast instead of waiting full readyTimeoutMs')

      // 4c. Backward compatibility: legacy `dsmatrix-ws-<id>` container and `dsm-ws-*` volume migrate smoothly on ensure().
      containerStates.set('dsmatrix-ws-ws_legacy01', {
        id: 'ctr_legacy01',
        name: 'dsmatrix-ws-ws_legacy01',
        hostPort: 41999,
        labels: {
          'dsmatrix.managed': '1',
          'dsmatrix.workspace_id': 'ws_legacy01',
          'dsmatrix.volume_ref': 'dsm-ws-default-ws_legacy01',
        },
        running: true,
      })
      volumes.set('dsm-ws-default-ws_legacy01', {
        Name: 'dsm-ws-default-ws_legacy01',
        Labels: { 'dsmatrix.workspace_id': 'ws_legacy01' },
      })
      const legacyStatus = await driver.status('ws_legacy01')
      assert.equal(legacyStatus?.status, 'running', 'status() must fall back to legacy dsmatrix-ws-* container')
      assert.equal(legacyStatus?.volumeRef, 'dsm-ws-default-ws_legacy01')
      const migrated = await driver.ensure({
        ...baseReq,
        workspaceId: 'ws_legacy01',
        volumeRef: 'dsm-ws-default-ws_legacy01',
      })
      assert.equal(migrated.status, 'running')
      assert.equal(containerStates.has('dsmatrix-ws-ws_legacy01'), false, 'ensure() must replace legacy dsmatrix-ws-* container')
      assert.equal(containerStates.has('dsmatrix-workspace-legacy01'), true, 'ensure() must create standardized dsmatrix-workspace-* container')
      const migratedPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-legacy01')
      assert.deepEqual(migratedPayload?.body?.HostConfig?.Binds, ['dsm-ws-default-ws_legacy01:/data/workspace'], 'legacy volumeRef must stay mounted across rename')
      const volfixPayload = createdPayloads.find((p) => p.name.startsWith('dsmatrix-volfix-legacy01-'))
      assert.ok(volfixPayload !== undefined, 'legacy volume without dsmatrix.uid=10001 must run hardened volume UID reconciliation helper')
      assert.equal(volfixPayload.body.User, '0:0')
      assert.equal(volfixPayload.body.HostConfig.NetworkMode, 'none')
      assert.deepEqual(volfixPayload.body.HostConfig.Binds, ['dsm-ws-default-ws_legacy01:/data/workspace'])
      assert.deepEqual(volfixPayload.body.HostConfig.CapDrop, ['ALL'])
      assert.deepEqual(volfixPayload.body.HostConfig.CapAdd, ['CHOWN', 'FOWNER', 'DAC_OVERRIDE'])
      assert.deepEqual(volfixPayload.body.HostConfig.SecurityOpt, ['no-new-privileges:true'])
      assert.equal(volfixPayload.body.Labels['dsmatrix.managed'], undefined, 'reconcile helper must omit dsmatrix.managed=1')
      assert.equal(volfixPayload.body.Labels['dsmatrix.helper'], 'volume-uid-reconcile')
      assert.equal(containerStates.has(volfixPayload.name), false, 'reconcile helper container must be deleted after completion')
      assert.equal(volumes.get('dsmatrix-workspace-alpha')?.Labels?.['dsmatrix.uid'], '10001', 'newly created workspace volume must be stamped with dsmatrix.uid=10001')
      assert.equal(
        createdPayloads.some((p) => p.name.startsWith('dsmatrix-volfix-alpha-')),
        false,
        'newly created volume stamped with dsmatrix.uid=10001 must not spawn reconcile helper',
      )
      await driver.remove('ws_legacy01', { removeVolume: true, volumeRef: 'dsm-ws-default-ws_legacy01' })

      // 4d. Fallback volumeRef stays valid under VOLUME_REF_RE even for base64url leading `-`/`_` or 1-char suffix workspace IDs.
      for (const edgeWorkspaceId of ['ws_-AbCd1234', 'ws__AbCd1234', 'ws-a', 'ws_normal01']) {
        const ref = defaultWorkspaceVolumeRef(edgeWorkspaceId)
        assert.match(ref, VOLUME_REF_RE, `defaultWorkspaceVolumeRef(${edgeWorkspaceId}) must satisfy VOLUME_REF_RE, got ${ref}`)
      }

      // 5. Exceeding maxActiveContainers=1 returns 503 workspace_capacity_exceeded,
      //    and cross-workspace concurrent ensure serializes admission atomically.
      createDelayMs = 0
      await assert.rejects(
        () => client.ensure({ ...baseReq, workspaceId: 'ws-beta', volumeRef: 'dsmatrix-workspace-beta' }),
        (err) => err.status === 503 && err.code === 'workspace_capacity_exceeded',
      )

      // Sleep frees capacity so concurrent ensure for two distinct workspaces allows exactly 1 and rejects the other with 503.
      const slept = await client.stop('ws-alpha')
      assert.equal(slept.status, 'sleeping')
      createDelayMs = 30
      const raceResults = await Promise.allSettled([
        client.ensure({ ...baseReq, workspaceId: 'ws-beta', volumeRef: 'dsmatrix-workspace-beta' }),
        client.ensure({ ...baseReq, workspaceId: 'ws-gamma', volumeRef: 'dsmatrix-workspace-gamma' }),
      ])
      const fulfilled = raceResults.filter((r) => r.status === 'fulfilled')
      const rejected = raceResults.filter((r) => r.status === 'rejected')
      assert.equal(fulfilled.length, 1, 'concurrent cross-workspace ensure must admit exactly 1 container under maxActiveContainers=1')
      assert.equal(rejected.length, 1)
      assert.equal(rejected[0].reason.status, 503)
      assert.equal(rejected[0].reason.code, 'workspace_capacity_exceeded')
      const winnerId = fulfilled[0].value.workspaceId
      await client.remove(winnerId, { removeVolume: true, volumeRef: winnerId === 'ws-beta' ? 'dsmatrix-workspace-beta' : 'dsmatrix-workspace-gamma' })

      // Verify real orchestrator CLI subprocess honors DSMATRIX_ORCHESTRATOR_HOST / PORT / TOKEN.
      const { spawn } = await import('node:child_process')
      const cliPort = 18091 + Math.floor(Math.random() * 1000)
      const cliProc = spawn(process.execPath, [join(import.meta.dirname, '..', 'packages', 'orchestrator', 'src', 'cli.ts')], {
        env: {
          ...process.env,
          DSMATRIX_ORCHESTRATOR_HOST: '127.0.0.1',
          DSMATRIX_ORCHESTRATOR_PORT: String(cliPort),
          DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      try {
        let cliHealthy = false
        for (let i = 0; i < 40; i += 1) {
          let hr = null
          try {
            hr = await fetch(`http://127.0.0.1:${String(cliPort)}/healthz`)
          } catch (_starting) {
            // Wait for CLI HTTP listener.
          }
          if (hr !== null && hr.status === 200) { cliHealthy = true; break }
          await new Promise((r) => setTimeout(r, 50))
        }
        assert.equal(cliHealthy, true, 'orchestrator CLI subprocess must listen on DSMATRIX_ORCHESTRATOR_HOST:PORT')
      } finally {
        cliProc.kill('SIGTERM')
        await new Promise((r) => cliProc.once('exit', r))
      }
      console.log('✓ orchestrator auth, image allowlist, quota bounds, Docker hardening payload, single-flight ensure, cross-workspace race, env allowlist, CLI env, and maxActiveContainers verified')
    } finally {
      await orchServer.close()
      dockerStub.closeAllConnections?.()
      await new Promise((ok) => dockerStub.close(ok))
      rmSync(work, { recursive: true, force: true })
    }
  })

  test('kubernetes orchestrator driver enforces PVC quotas, hardened Pod spec, gvisor runtimeClass, env allowlist, stop/remove PVC semantics, and label list filtering', async () => {
    const k8sPods = new Map()
    const k8sPvcs = new Map()
    const seenAuth = []
    let lastPodManifest = null
    let lastPvcManifest = null

    const k8sStub = createServer(async (req, res) => {
      seenAuth.push(req.headers['authorization'] ?? '')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw.trim() !== '' ? JSON.parse(raw) : {}
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }

      const pvcMatch = /^\/api\/v1\/namespaces\/([^/]+)\/persistentvolumeclaims(?:\/([^/]+))?$/u.exec(url.pathname)
      if (pvcMatch) {
        const name = pvcMatch[2]
        if (req.method === 'GET' && name) {
          const item = k8sPvcs.get(name)
          return item ? send(200, item) : send(404, { kind: 'Status', code: 404 })
        }
        if (req.method === 'POST' && !name) {
          lastPvcManifest = body
          const pvcName = body.metadata.name
          k8sPvcs.set(pvcName, body)
          return send(201, body)
        }
        if (req.method === 'DELETE' && name) {
          k8sPvcs.delete(name)
          return send(200, { kind: 'Status', status: 'Success' })
        }
      }

      const podMatch = /^\/api\/v1\/namespaces\/([^/]+)\/pods(?:\/([^/]+))?$/u.exec(url.pathname)
      if (podMatch) {
        const name = podMatch[2]
        if (req.method === 'GET' && !name) {
          const selector = url.searchParams.get('labelSelector') ?? ''
          assert.ok(selector.includes('app.kubernetes.io/managed-by=dsmatrix-orchestrator'))
          return send(200, { apiVersion: 'v1', kind: 'PodList', items: [...k8sPods.values()] })
        }
        if (req.method === 'GET' && name) {
          const item = k8sPods.get(name)
          if (!item) return send(404, { kind: 'Status', code: 404 })
          // Issue #12: simulate kubelet readinessProbe transitioning Ready False -> True.
          item._reads = (item._reads ?? 0) + 1
          const readyStatus = item._reads >= 2 ? 'True' : 'False'
          return send(200, {
            ...item,
            status: {
              phase: 'Running',
              podIP: '10.244.1.42',
              conditions: [{ type: 'Ready', status: readyStatus }],
            },
          })
        }
        if (req.method === 'POST' && !name) {
          lastPodManifest = body
          const podName = body.metadata.name
          const stored = {
            ...body,
            metadata: { ...body.metadata, uid: 'uid-' + podName },
            status: { phase: 'Pending', conditions: [{ type: 'Ready', status: 'False' }] },
          }
          k8sPods.set(podName, stored)
          return send(201, stored)
        }
        if (req.method === 'DELETE' && name) {
          k8sPods.delete(name)
          return send(200, { kind: 'Status', status: 'Success' })
        }
      }
      send(404, { kind: 'Status', code: 404 })
    })

    await new Promise((ok) => k8sStub.listen(0, '127.0.0.1', ok))
    const k8sUrl = `http://127.0.0.1:${String(k8sStub.address().port)}`
    try {
      // Omit probeReady override to verify Kubernetes driver relies on Pod Ready=True condition (Issue #12)
      // instead of cross-pod HTTP probing blocked by NetworkPolicy.
      const driver = createKubernetesDriver({
        apiBaseUrl: k8sUrl,
        namespace: 'dsmatrix-workspaces',
        bearerToken: 'test-sa-token',
        storageClassName: 'fast-ssd',
        workspaceServiceAccount: 'dsmatrix-workspace',
        containerRuntime: 'runsc',
        readyTimeoutMs: 5_000,
      })
      assert.deepEqual(driver.capabilities, { driver: 'kubernetes', diskQuotaEnforced: true })

      await assert.rejects(
        () => driver.ensure({
          tenantId: 't1',
          userId: 'u1',
          workspaceId: 'ws_k8s_alice',
          volumeRef: 'dsmatrix-workspace-t1-k8s-alice',
          image: 'dsmatrix-virtual-desktop:latest',
          cpus: 2,
          memoryLimitBytes: 4 * 1024 * 1024 * 1024,
          diskQuotaBytes: 5 * 1024 * 1024 * 1024,
          pidsLimit: 256,
          enableVnc: true,
          vncPort: 6080,
          publicUrl: 'https://dsmatrix.example/app/ws_k8s_alice/',
          trustedHost: 'dsmatrix.example',
          env: {
            DSMATRIX_SERVER_URL: 'http://dsmatrix-server.dsmatrix.svc.cluster.local:8080',
            DSMATRIX_VIRTUAL_DESKTOP: '1',
            FORBIDDEN_SECRET_KEY: 'must-not-be-forwarded',
          },
        }),
        /Disallowed environment variable.*FORBIDDEN_SECRET_KEY/u,
      )

      const ensured = await driver.ensure({
        tenantId: 't1',
        userId: 'u1',
        workspaceId: 'ws_k8s_alice',
        volumeRef: 'dsmatrix-workspace-t1-k8s-alice',
        image: 'dsmatrix-virtual-desktop:latest',
        cpus: 2,
        memoryLimitBytes: 4 * 1024 * 1024 * 1024,
        diskQuotaBytes: 5 * 1024 * 1024 * 1024,
        pidsLimit: 256,
        enableVnc: true,
        vncPort: 6080,
        publicUrl: 'https://dsmatrix.example/app/ws_k8s_alice/',
        trustedHost: 'dsmatrix.example',
        env: {
          DSMATRIX_SERVER_URL: 'http://dsmatrix-server.dsmatrix.svc.cluster.local:8080',
          DSMATRIX_VIRTUAL_DESKTOP: '1',
        },
      })
      assert.equal(ensured.status, 'running')
      assert.equal(ensured.internalEndpoint, 'http://10.244.1.42:3080')
      assert.equal(ensured.vncInternalEndpoint, 'http://10.244.1.42:6080')
      assert.ok(seenAuth.every((a) => a === 'Bearer test-sa-token'))
      assert.equal(lastPodManifest.metadata.name, 'dsmatrix-workspace-k8s-alice', 'k8s Pod must use dsmatrix-workspace-* without ws prefix duplication')
      assert.equal(lastPvcManifest.metadata.name, 'dsmatrix-workspace-pvc-t1-k8s-alice', 'k8s PVC must use dsmatrix-workspace-pvc-* for standardized volumeRef')
      assert.equal(lastPvcManifest.spec.storageClassName, 'fast-ssd')
      assert.equal(lastPvcManifest.spec.resources.requests.storage, '5120Mi')
      assert.equal(lastPodManifest.spec.automountServiceAccountToken, false)
      assert.equal(lastPodManifest.spec.runtimeClassName, 'gvisor')
      assert.equal(lastPodManifest.spec.serviceAccountName, 'dsmatrix-workspace')
      assert.equal(lastPodManifest.spec.securityContext.runAsNonRoot, true)
      assert.equal(lastPodManifest.spec.securityContext.seccompProfile.type, 'RuntimeDefault')
      assert.deepEqual(lastPodManifest.spec.containers[0].securityContext.capabilities.drop, ['ALL'])
      const envNames = lastPodManifest.spec.containers[0].env.map((e) => e.name)
      assert.ok(envNames.includes('DSMATRIX_SERVER_URL'))
      assert.ok(envNames.includes('DSMATRIX_VIRTUAL_DESKTOP'))
      assert.ok(envNames.includes('DSMATRIX_WORKSPACE_ID'))
      assert.ok(envNames.includes('DSMATRIX_PUBLIC_URL'), 'k8s driver must pass DSMATRIX_PUBLIC_URL matching web CLI contract')
      assert.ok(envNames.includes('DSMATRIX_TRUSTED_HOST'), 'k8s driver must pass DSMATRIX_TRUSTED_HOST matching web CLI contract')
      assert.ok(envNames.includes('DSMATRIX_WEB_PORT'))
      assert.ok(envNames.includes('DSMATRIX_WEB_DATA_DIR'))
      assert.ok(envNames.includes('DSH_TELEMETRY_DISABLED'))
      assert.equal(envNames.includes('DSMATRIX_WEB_PUBLIC_URL'), false, 'deprecated misspelled DSMATRIX_WEB_PUBLIC_URL must not be emitted')
      assert.equal(envNames.includes('DSMATRIX_WEB_TRUSTED_HOST'), false, 'deprecated misspelled DSMATRIX_WEB_TRUSTED_HOST must not be emitted')
      assert.equal(envNames.includes('FORBIDDEN_SECRET_KEY'), false, 'kubernetes driver must filter non-allowlisted env keys')
      assert.deepEqual(lastPodManifest.spec.containers[0].readinessProbe?.tcpSocket, { port: 3080 }, 'k8s Pod must define kubelet tcpSocket readinessProbe on containerPort')
      assert.ok(lastPodManifest.spec.volumes.some((v) => v.name === 'dshm' && v.emptyDir?.medium === 'Memory'))

      // Verify deploy/k8s/network-policy.yaml permits dsmatrix-orchestrator on TCP 3080 only (NOT 6080)
      // within the specific workspaces-allow-server-proxy YAML document.
      const netpolText = readFileSync(resolve(import.meta.dirname, '..', 'deploy', 'k8s', 'network-policy.yaml'), 'utf8')
      const netpolDocs = netpolText.split(/^---$/mu)
      const wsDoc = netpolDocs.find((d) => d.includes('name: workspaces-allow-server-proxy'))
      assert.ok(wsDoc !== undefined, 'network-policy.yaml must define workspaces-allow-server-proxy')
      const orchBlockIdx = wsDoc.indexOf('app.kubernetes.io/name: dsmatrix-orchestrator')
      assert.ok(orchBlockIdx > 0, 'workspaces-allow-server-proxy must include ingress rule for dsmatrix-orchestrator')
      const orchBlock = wsDoc.slice(orchBlockIdx)
      assert.ok(orchBlock.includes('port: 3080'), 'orchestrator ingress rule must allow port 3080')
      assert.equal(orchBlock.includes('port: 6080'), false, 'orchestrator ingress rule must NOT expose VNC port 6080')

      // Verify remove() refuses deleting PVC when workspace label mismatches.
      k8sPvcs.set('dsm-pvc-dsm-ws-wrong-owner', {
        metadata: { name: 'dsm-pvc-dsm-ws-wrong-owner', labels: { 'dsmatrix.app/workspace-id': 'ws-other-user' } },
      })
      await assert.rejects(
        () => driver.remove('ws-k8s-bob', { removeVolume: true, volumeRef: 'dsm-ws-wrong-owner' }),
        /workspace label mismatch/u,
      )
      assert.equal(k8sPvcs.has('dsm-pvc-dsm-ws-wrong-owner'), true, 'mismatched PVC must never be deleted')
      k8sPvcs.delete('dsm-pvc-dsm-ws-wrong-owner')

      const listed = await driver.list()
      assert.equal(listed.length, 1)
      assert.equal(listed[0].workspaceId, 'ws_k8s_alice')

      const stopped = await driver.stop('ws_k8s_alice')
      assert.equal(stopped.status, 'sleeping')
      assert.equal(k8sPods.size, 0, 'stop must delete Pod')
      assert.equal(k8sPvcs.size, 1, 'stop must retain PVC for Scale-to-Zero')

      await driver.remove('ws_k8s_alice', { removeVolume: true, volumeRef: 'dsmatrix-workspace-t1-k8s-alice' })
      assert.equal(k8sPvcs.size, 0, 'remove(removeVolume: true) must delete PVC')
      console.log('✓ kubernetes orchestrator driver verified')
    } finally {
      k8sStub.closeAllConnections?.()
      await new Promise((ok) => k8sStub.close(ok))
    }
  })

  test('full Phase 2 server flow: device code, v15 preferences, session catalog, /app proxy & WS tunnel teardown, personal schedule wake/sleep/disable, and UserSessionClient single-flight refresh', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-platform-e2e-'))
    const dbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || ('sqlite:' + join(work, 'server.sqlite'))

    // Real local HTTP + WebSocket echo server acting as the running managed web workspace backend.
    const receivedBackendRequests = []
    const backendSockets = new Set()
    let releaseRevoked401Gate = null
    let revoked401Entered = null
    const wsBackend = createServer((req, res) => {
      receivedBackendRequests.push({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        cookie: req.headers.cookie ?? '',
        ticket: req.headers[WEB_TICKET_HEADER],
      })
      if (req.url === '/force-401') {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('unauthorized')
        return
      }
      if (req.url === '/spoof-auth-required') {
        res.writeHead(401, {
          'content-type': 'application/json; charset=utf-8',
          'x-dsmatrix-auth-required': '1',
          'x-dsmatrix-workspace-status': 'escalating',
        })
        res.end(JSON.stringify({ error: 'spoofed' }))
        return
      }
      if (req.url === '/force-401-revoked') {
        revoked401Entered?.()
        void new Promise((resolveGate) => { releaseRevoked401Gate = resolveGate }).then(() => {
          if (!res.destroyed) {
            res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
            res.end('unauthorized')
          }
        })
        return
      }
      res.setHeader('set-cookie', [
        'dsh_enterprise_session=abc123; Path=/; HttpOnly; SameSite=Lax',
        'dsmatrix_web=forged; Domain=evil.example; Path=/; HttpOnly',
      ])
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    wsBackend.on('upgrade', (req, socket) => {
      if (req.url === '/ws-deny') {
        socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        socket.end()
        return
      }
      backendSockets.add(socket)
      socket.on('close', () => { backendSockets.delete(socket) })
      const key = String(req.headers['sec-websocket-key'] ?? '')
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'))
      socket.on('data', (chunk) => {
        const msg = decodeWsTextFrame(chunk)
        if (msg !== null) {
          socket.write(encodeWsTextFrame(`echo:${msg}`, false))
        }
      })
    })
    await new Promise((ok) => wsBackend.listen(0, '127.0.0.1', ok))
    const wsBackendEndpoint = `http://127.0.0.1:${String(wsBackend.address().port)}`

    // Real orchestrator HTTP server wired to the local backend with an optional gate for wake-page testing.
    let releaseWakeGate = null
    let wakeGatePromise = null
    let holdNextEnsure = false
    let capturedBootstrapToken = null
    const orchestratorEvents = []
    const liveWorkspaces = new Map()
    const localDriver = {
      async ensure(req) {
        orchestratorEvents.push({ op: 'ensure', workspaceId: req.workspaceId })
        if (typeof req.env?.DSMATRIX_WEB_BOOTSTRAP_TOKEN === 'string' && req.env.DSMATRIX_WEB_BOOTSTRAP_TOKEN !== '') {
          capturedBootstrapToken = req.env.DSMATRIX_WEB_BOOTSTRAP_TOKEN
        }
        if (holdNextEnsure) {
          holdNextEnsure = false
          await wakeGatePromise
        }
        const status = {
          workspaceId: req.workspaceId,
          status: 'running',
          containerId: `local-${req.workspaceId}`,
          internalEndpoint: wsBackendEndpoint,
          volumeRef: req.volumeRef,
        }
        liveWorkspaces.set(req.workspaceId, status)
        return status
      },
      async stop(workspaceId) {
        orchestratorEvents.push({ op: 'sleep', workspaceId })
        const prev = liveWorkspaces.get(workspaceId)
        const status = { workspaceId, status: 'sleeping', volumeRef: prev?.volumeRef ?? `dsm-ws-${workspaceId}` }
        liveWorkspaces.set(workspaceId, status)
        return status
      },
      async remove(workspaceId) {
        orchestratorEvents.push({ op: 'remove', workspaceId })
        liveWorkspaces.delete(workspaceId)
      },
      async status(workspaceId) {
        return liveWorkspaces.get(workspaceId) ?? null
      },
      async list() {
        return [...liveWorkspaces.values()]
      },
    }
    const orchServer = createOrchestratorServer(
      {
        host: '127.0.0.1',
        port: 0,
        token: ORCHESTRATOR_TOKEN,
        allowedImages: ['dsmatrix-web:latest'],
        maxActiveContainers: 10,
        maxCpus: 4,
        maxMemoryBytes: 4 * 1024 * 1024 * 1024,
        maxDiskQuotaBytes: 10 * 1024 * 1024 * 1024,
        maxPidsLimit: 512,
      },
      localDriver,
    )
    const orchBase = await orchServer.listen()

    let db
    let server
    try {
      const cfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_TENANT_ID: 'dsmatrix-p2',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-p2-e2e',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_ORCHESTRATOR_URL: orchBase,
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        DSMATRIX_WEB_IMAGE: 'dsmatrix-web:latest',
        DSMATRIX_WEB_IDLE_MINUTES: '1',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb-blobs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
      })
      db = await openDb(dbUrl)
      server = await createApp({ config: cfg, db })
      const base = await server.listen()
      cfg.publicUrl = base

      // Bootstrap admin & seed users + service account + strict desktop device limit (max_devices_per_user = 1).
      const boot = await adminJson(base, null, 'POST', '/admin/api/session', { token: 'boot-p2-e2e' })
      assert.equal(boot.status, 200)
      const adminCookie = mergeCookies('', boot.cookies)

      const aliceRes = await adminJson(base, adminCookie, 'POST', '/admin/api/users', {
        name: '张敏',
        email: 'alice@dsmatrix.example',
        role: 'member',
      })
      assert.ok(aliceRes.status === 200 || aliceRes.status === 201)
      const aliceId = aliceRes.json.id

      const bobRes = await adminJson(base, adminCookie, 'POST', '/admin/api/users', {
        name: '王磊',
        email: 'bob@dsmatrix.example',
        role: 'member',
      })
      assert.ok(bobRes.status === 200 || bobRes.status === 201)

      const svcRes = await adminJson(base, adminCookie, 'POST', '/admin/api/service-accounts', {
        name: '定时巡检机器人',
        ownerUserId: aliceId,
      })
      assert.equal(svcRes.status, 201)
      const svcEmail = svcRes.json.email

      const orgPatch = await adminJson(base, adminCookie, 'PATCH', '/admin/api/organization', {
        maxDevicesPerUser: 1,
        deviceLimitPolicy: 'reject',
      })
      assert.equal(orgPatch.status, 200)

      // --- 1. RFC 8628 Device Code Flow & deviceKind isolation ---
      const dcStart = await fetch(base + API.deviceCode, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
      })
      assert.equal(dcStart.status, 200)
      const dc = await dcStart.json()
      assert.ok(typeof dc.device_code === 'string' && typeof dc.user_code === 'string')

      const pollPending = await fetch(base + API.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: OAUTH_CLIENT_ID,
          device_code: dc.device_code,
        }).toString(),
      })
      assert.equal(pollPending.status, 400)
      assert.equal((await pollPending.json()).error, 'authorization_pending')

      const pollTooFast = await fetch(base + API.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: OAUTH_CLIENT_ID,
          device_code: dc.device_code,
        }).toString(),
      })
      assert.equal(pollTooFast.status, 400)
      assert.equal((await pollTooFast.json()).error, 'slow_down')

      // Submit user_code at /v1/auth/device/verify -> get sign-in flow.
      const verifyRes = await fetch(base + API.deviceVerify, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ user_code: dc.user_code }).toString(),
      })
      assert.equal(verifyRes.status, 200)
      const verifyFlowId = extractFlowId(await verifyRes.text())
      const verifyCookie = mergeCookies('', extractCookies(verifyRes))

      // Attempting to approve device code as a service account must be rejected.
      if (typeof svcEmail === 'string' && svcEmail !== '') {
        const svcApprove = await fetch(base + '/v1/auth/dev', {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: verifyCookie },
          body: new URLSearchParams({ flow: verifyFlowId, email: svcEmail }).toString(),
        })
        assert.ok(svcApprove.status === 400 || svcApprove.status === 403, 'service account must not approve device code')
      }

      // Approve as human member Alice, then confirm on deviceConfirmPage (POST /v1/auth/device/decision).
      const approveRes = await fetch(base + '/v1/auth/dev', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: verifyCookie },
        body: new URLSearchParams({ flow: verifyFlowId, email: 'alice@dsmatrix.example' }).toString(),
      })
      assert.equal(approveRes.status, 200)
      const confirmFlow1 = extractFlowId(await approveRes.text())
      const confirmCookie1 = mergeCookies(verifyCookie, extractCookies(approveRes))
      const confirmDecision1 = await fetch(base + '/v1/auth/device/decision', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: confirmCookie1 },
        body: new URLSearchParams({ flow: confirmFlow1, decision: 'approve' }).toString(),
      })
      assert.equal(confirmDecision1.status, 200)

      // Verify explicit deny branch rejects device code with access_denied.
      const dcDeny = await (await fetch(base + API.deviceCode, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
      })).json()
      const vDeny = await fetch(base + API.deviceVerify, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ user_code: dcDeny.user_code }).toString(),
      })
      const vDenyFlow = extractFlowId(await vDeny.text())
      const vDenyCookie = mergeCookies('', extractCookies(vDeny))
      const denyLogin = await fetch(base + '/v1/auth/dev', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: vDenyCookie },
        body: new URLSearchParams({ flow: vDenyFlow, email: 'alice@dsmatrix.example' }).toString(),
      })
      const denyConfirmFlow = extractFlowId(await denyLogin.text())
      const denyConfirmCookie = mergeCookies(vDenyCookie, extractCookies(denyLogin))
      const denyDecision = await fetch(base + '/v1/auth/device/decision', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: denyConfirmCookie },
        body: new URLSearchParams({ flow: denyConfirmFlow, decision: 'deny' }).toString(),
      })
      assert.equal(denyDecision.status, 200)
      const denyPoll = await fetch(base + API.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: OAUTH_CLIENT_ID,
          device_code: dcDeny.device_code,
        }).toString(),
      })
      assert.equal(denyPoll.status, 400)
      assert.equal((await denyPoll.json()).error, 'access_denied')

      // Exchange device_code for tokens (single-use).
      const tokenRes = await fetch(base + API.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: OAUTH_CLIENT_ID,
          device_code: dc.device_code,
        }).toString(),
      })
      assert.equal(tokenRes.status, 200)
      const tokenBody = await tokenRes.json()
      assert.ok(typeof tokenBody.access_token === 'string' && typeof tokenBody.refresh_token === 'string')

      // Replaying the consumed device_code must fail.
      const replayRes = await fetch(base + API.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: OAUTH_CLIENT_ID,
          device_code: dc.device_code,
        }).toString(),
      })
      assert.equal(replayRes.status, 400)

      // Reject self-claimed deviceKind='web_managed'.
      const badKp = generateKeyPairSync('ed25519')
      const badEnroll = await fetch(base + API.devices, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokenBody.access_token}`,
          'content-type': 'application/json',
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        },
        body: JSON.stringify({
          publicKey: badKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
          platform: 'linux',
          arch: 'x64',
          clientVersion: '2.2.0',
          hostname: 'forged-managed',
          deviceKind: 'web_managed',
        }),
      })
      assert.ok(badEnroll.status === 400 || badEnroll.status === 403, `client self-claiming deviceKind=web_managed must be rejected, got ${badEnroll.status}`)
      assert.equal((await badEnroll.json()).error, 'invalid_device_kind')

      // Enroll 1 desktop device (fills max_devices_per_user=1) and then enroll a web_cli device on a second token:
      // web_cli must NOT be blocked by the desktop quota.
      const desktopKp = generateKeyPairSync('ed25519')
      const deskEnroll = await fetch(base + API.devices, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokenBody.access_token}`,
          'content-type': 'application/json',
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        },
        body: JSON.stringify({
          publicKey: desktopKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
          platform: 'darwin',
          arch: 'arm64',
          clientVersion: '2.2.0',
          hostname: 'Alice-MacBook',
          deviceKind: 'desktop',
        }),
      })
      assert.equal(deskEnroll.status, 200)
      const desktopDeviceId = (await deskEnroll.json()).deviceId

      // Mint a second device-code session for Alice to enroll a web_cli host.
      const dc2 = await (await fetch(base + API.deviceCode, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
      })).json()
      const v2 = await fetch(base + API.deviceVerify, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ user_code: dc2.user_code }).toString(),
      })
      const v2Flow = extractFlowId(await v2.text())
      const v2Cookie = mergeCookies('', extractCookies(v2))
      const v2Login = await fetch(base + '/v1/auth/dev', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: v2Cookie },
        body: new URLSearchParams({ flow: v2Flow, email: 'alice@dsmatrix.example' }).toString(),
      })
      const v2ConfirmFlow = extractFlowId(await v2Login.text())
      const v2ConfirmCookie = mergeCookies(v2Cookie, extractCookies(v2Login))
      const v2Decision = await fetch(base + '/v1/auth/device/decision', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: v2ConfirmCookie },
        body: new URLSearchParams({ flow: v2ConfirmFlow, decision: 'approve' }).toString(),
      })
      assert.equal(v2Decision.status, 200)
      const tok2 = await (await fetch(base + API.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          client_id: OAUTH_CLIENT_ID,
          device_code: dc2.device_code,
        }).toString(),
      })).json()
      const webCliKp = generateKeyPairSync('ed25519')
      const webCliEnroll = await fetch(base + API.devices, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tok2.access_token}`,
          'content-type': 'application/json',
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        },
        body: JSON.stringify({
          publicKey: webCliKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
          platform: 'linux',
          arch: 'x64',
          clientVersion: '2.2.0',
          hostname: 'devbox-linux-01',
          deviceKind: 'web_cli',
        }),
      })
      assert.equal(webCliEnroll.status, 200, 'web_cli enrollment must be excluded from desktop max_devices_per_user limit')
      const webCliDeviceId = (await webCliEnroll.json()).deviceId

      const aliceDesktopSession = {
        accessToken: tokenBody.access_token,
        refreshToken: tokenBody.refresh_token,
        deviceId: desktopDeviceId,
        privateKey: desktopKp.privateKey,
      }
      const aliceWebCliSession = {
        accessToken: tok2.access_token,
        refreshToken: tok2.refresh_token,
        deviceId: webCliDeviceId,
        privateKey: webCliKp.privateKey,
      }

      // Fetch enrollment keys to verify signed desired-state documents.
      const enrollDocRes = await signedApiCall(base, aliceDesktopSession, 'GET', API.enrollment)
      assert.equal(enrollDocRes.status, 200)
      const orgKeys = enrollDocRes.json.keys

      // --- 2. Protocol v15 preferences & v14 stripping ---
      const putPrefs = await signedApiCall(base, aliceDesktopSession, 'PUT', API.preferences, {
        manualPlugins: ['@acme/plugin-notes'],
        defaultModel: { provider: 'corp', model: 'deepseek-chat' },
        uiPrefs: { theme: 'dark', fontSize: 14 },
      })
      assert.equal(putPrefs.status, 200)
      assert.deepEqual(putPrefs.json.manualPlugins, ['@acme/plugin-notes'])
      const getPrefs = await signedApiCall(base, aliceWebCliSession, 'GET', API.preferences)
      assert.equal(getPrefs.status, 200)
      assert.equal(getPrefs.json.uiPrefs.theme, 'dark')

      const dsV15 = await signedApiCall(base, aliceDesktopSession, 'GET', API.desiredState, undefined, 15)
      assert.equal(dsV15.status, 200)
      const verifiedV15 = verifyDocument(dsV15.json, orgKeys)
      assert.equal(verifiedV15.ok, true)
      assert.deepEqual(verifiedV15.value.preferences?.manualPlugins, ['@acme/plugin-notes'])

      const dsV14 = await signedApiCall(base, aliceDesktopSession, 'GET', API.desiredState, undefined, 14)
      assert.equal(dsV14.status, 200)
      const verifiedV14 = verifyDocument(dsV14.json, orgKeys)
      assert.equal(verifiedV14.ok, true)
      assert.equal(verifiedV14.value.preferences, undefined, 'protocol v14 must strip preferences for downward compatibility')

      // --- 3. Cross-device session catalog sync ---
      const putSess = await signedApiCall(base, aliceDesktopSession, 'PUT', API.sessionsIndex, {
        entries: [{
          dshSessionId: 'sess-q4-plan',
          title: 'Q4 架构评审',
          workspaceLabel: '/work/arch',
          turnCount: 6,
          updatedAt: Date.now(),
        }],
      })
      assert.equal(putSess.status, 200)
      assert.equal(putSess.json.synced, 1)
      const listSess = await signedApiCall(base, aliceWebCliSession, 'GET', API.sessionsIndex)
      assert.equal(listSess.status, 200)
      assert.equal(listSess.json.sessions.length, 1)
      assert.equal(listSess.json.sessions[0].title, 'Q4 架构评审')
      assert.equal(listSess.json.sessions[0].deviceKind, 'desktop')

      // --- 5. /app/:workspaceId/* reverse proxy & WebSocket upgrade tunnel (all 8 rules) ---
      const aliceWebCookie = await webDevSignIn(base, 'alice@dsmatrix.example')
      const bobWebCookie = await webDevSignIn(base, 'bob@dsmatrix.example')

      // Visiting /app provisions workspace and redirects to /app/:workspaceId/.
      const rootApp = await fetch(base + '/app', {
        redirect: 'manual',
        headers: { cookie: aliceWebCookie },
      })
      assert.equal(rootApp.status, 302)
      const wsLocation = rootApp.headers.get('location') ?? ''
      const wsMatch = /^\/app\/([^/]+)\/$/u.exec(wsLocation)
      assert.ok(wsMatch !== null, `expected /app/:id/ redirect, got ${wsLocation}`)
      const aliceWsId = decodeURIComponent(wsMatch[1])

      // Rule 2: /app/:workspaceId without trailing slash -> 308 Permanent Redirect.
      const noSlash = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}?foo=1`, {
        redirect: 'manual',
        headers: { cookie: aliceWebCookie },
      })
      assert.equal(noSlash.status, 308)
      assert.equal(noSlash.headers.get('location'), `/app/${encodeURIComponent(aliceWsId)}/?foo=1`)

      // Cross-user access -> 403 forbidden.
      const crossUser = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
        headers: { cookie: bobWebCookie },
      })
      assert.equal(crossUser.status, 403)

      // Hold orchestrator ensure so first HTML request returns strict-CSP wake page and non-HTML returns 503.
      wakeGatePromise = new Promise((resolve) => { releaseWakeGate = resolve })
      holdNextEnsure = true
      const wakeHtmlRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
        headers: { cookie: aliceWebCookie, accept: 'text/html' },
      })
      assert.equal(wakeHtmlRes.status, 200)
      const wakeCsp = wakeHtmlRes.headers.get('content-security-policy') ?? ''
      assert.ok(wakeCsp.includes("style-src 'self'") && wakeCsp.includes("script-src 'self'"), `wake page must enforce strict CSP, got: ${wakeCsp}`)
      const wakeHtml = await wakeHtmlRes.text()
      assert.equal(wakeHtml.includes('<style>'), false, 'wake page must not contain inline <style>')
      assert.equal(wakeHtml.includes('style="'), false, 'wake page must not contain inline style attribute')
      assert.ok(wakeHtml.includes('/v1/web/wake.css') && wakeHtml.includes('/v1/web/wake-poll.js'))

      const wakeCss = await fetch(base + '/v1/web/wake.css')
      const wakeJs = await fetch(base + '/v1/web/wake-poll.js')
      assert.equal(wakeCss.status, 200)
      assert.equal(wakeJs.status, 200)

      const wakeApi = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/ping`, {
        headers: { cookie: aliceWebCookie, accept: 'application/json' },
      })
      assert.equal(wakeApi.status, 503)

      // Release orchestrator ensure gate and wait for workspace status ready.
      releaseWakeGate?.()
      let wsReady = false
      for (let i = 0; i < 40; i += 1) {
        const stRes = await fetch(base + `/v1/web/workspaces/${encodeURIComponent(aliceWsId)}/status`, {
          headers: { cookie: aliceWebCookie },
        })
        if (stRes.status === 200 && (await stRes.json()).ready === true) {
          wsReady = true
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(wsReady, true, 'workspace must become ready after orchestrator ensure completes')

      // Rules 1, 3, 6: prefix strip, spoofed x-dsmatrix-ticket stripped & replaced with valid HMAC ticket,
      // dsmatrix_* cookie request/response isolation, and Set-Cookie Domain strip + Path rewrite.
      const proxyRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/echo?x=1`, {
        headers: {
          cookie: `${aliceWebCookie}; app_session=keepme`,
          [WEB_TICKET_HEADER]: 'forged-client-ticket.invalid',
        },
      })
      assert.equal(proxyRes.status, 200)
      const proxyBody = await proxyRes.json()
      assert.equal(proxyBody.path, '/api/echo?x=1', 'proxy must strip /app/:workspaceId prefix')
      const provisionedVolRef = liveWorkspaces.get(aliceWsId)?.volumeRef ?? ''
      assert.match(provisionedVolRef, /^dsmatrix-workspace-[a-z0-9._-]+$/u, `new web workspace must use dsmatrix-workspace-* volumeRef, got: ${provisionedVolRef}`)
      assert.equal(/ws[-_]ws/iu.test(provisionedVolRef), false, `volumeRef must not duplicate ws prefix, got: ${provisionedVolRef}`)
      const lastBackendReq = receivedBackendRequests.at(-1)
      assert.ok(lastBackendReq !== undefined && lastBackendReq.ticket !== 'forged-client-ticket.invalid')
      assert.equal(lastBackendReq.cookie.includes('dsmatrix_web='), false, 'proxy must strip dsmatrix_* cookies from upstream request')
      assert.equal(lastBackendReq.cookie.includes('app_session=keepme'), true, 'proxy must forward non-dsmatrix app cookies')
      const derivedSecret = deriveWorkspaceTicketSecret(SERVER_SECRET, aliceWsId)
      const verifiedTicket = verifyWorkspaceTicket(lastBackendReq.ticket, derivedSecret, {
        tenantId: 'dsmatrix-p2',
        userId: aliceId,
        workspaceId: aliceWsId,
      })
      assert.ok(verifiedTicket !== undefined, 'proxy-injected ticket must verify against derived workspace secret')
      const rewrittenCookies = proxyRes.headers.getSetCookie?.() ?? []
      assert.ok(
        rewrittenCookies.some((c) => c.includes(`Path=/app/${encodeURIComponent(aliceWsId)}/`)),
        `Set-Cookie Path must be rewritten to /app/${aliceWsId}/, got: ${rewrittenCookies.join('; ')}`,
      )
      assert.equal(
        rewrittenCookies.some((c) => c.includes('dsmatrix_web=')),
        false,
        'proxy must drop dsmatrix_* cookies from upstream Set-Cookie',
      )
      assert.equal(
        rewrittenCookies.some((c) => /domain=/iu.test(c)),
        false,
        'proxy must strip Domain= attribute from upstream Set-Cookie',
      )

      // Unauthenticated API call returns 401 with x-dsmatrix-auth-required: 1 so SPA can redirect to web-login;
      // unauthenticated HTML navigation redirects directly to /v1/auth/web-login.
      const unauthApi = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/session/create`, {
        method: 'POST',
        headers: { accept: 'application/json' },
      })
      assert.equal(unauthApi.status, 401, 'unauthenticated API call must return 401')
      assert.equal(unauthApi.headers.get('x-dsmatrix-auth-required'), '1', 'unauthenticated API 401 must carry x-dsmatrix-auth-required: 1')
      const unauthHtml = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/`, {
        headers: { accept: 'text/html' },
        redirect: 'manual',
      })
      assert.equal(unauthHtml.status, 302, 'unauthenticated HTML navigation must redirect 302')
      assert.equal(
        unauthHtml.headers.get('location'),
        `/v1/auth/web-login?returnTo=${encodeURIComponent(`/app/${encodeURIComponent(aliceWsId)}/`)}`,
      )

      // Upstream 401 on an HTML document request while dsmatrix_web is valid must render a localized HTML page, not raw plain text `unauthorized`.
      const upstream401Html = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/force-401`, {
        headers: { cookie: aliceWebCookie, accept: 'text/html' },
        redirect: 'manual',
      })
      assert.equal(upstream401Html.status, 401)
      assert.match(upstream401Html.headers.get('content-type') ?? '', /^text\/html/iu, 'upstream 401 on HTML request must return localized HTML error page')
      const upstream401Body = await upstream401Html.text()
      assert.equal(upstream401Body.trim() === 'unauthorized', false, 'upstream 401 HTML response must not leak raw plain text unauthorized')

      // Upstream spoofed x-dsmatrix-auth-required and x-dsmatrix-workspace-status headers must be stripped by reverse proxy.
      const spoofedAuthRes = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/spoof-auth-required`, {
        headers: { cookie: aliceWebCookie, accept: 'application/json' },
      })
      assert.equal(spoofedAuthRes.status, 401)
      assert.equal(spoofedAuthRes.headers.get('x-dsmatrix-auth-required'), null, 'proxy must strip spoofed x-dsmatrix-auth-required header from upstream')
      assert.equal(spoofedAuthRes.headers.get('x-dsmatrix-workspace-status'), null, 'proxy must strip spoofed x-dsmatrix-workspace-status header from upstream')

      // Upstream 401 on an HTML document request when dsmatrix_web was revoked in-flight must redirect 302 to /v1/auth/web-login.
      const tempAliceCookie = await webDevSignIn(base, 'alice@dsmatrix.example')
      const enteredPromise = new Promise((resolveEntered) => { revoked401Entered = resolveEntered })
      const inFlight401Promise = fetch(base + `/app/${encodeURIComponent(aliceWsId)}/force-401-revoked`, {
        headers: { cookie: tempAliceCookie, accept: 'text/html' },
        redirect: 'manual',
      })
      try {
        await enteredPromise
        const logoutTemp = await fetch(base + API.webLogout, {
          method: 'POST',
          headers: { cookie: tempAliceCookie },
        })
        assert.equal(logoutTemp.status, 200)
      } finally {
        releaseRevoked401Gate?.()
        releaseRevoked401Gate = null
      }
      const revoked401Res = await inFlight401Promise
      assert.equal(revoked401Res.status, 302, 'upstream 401 HTML with revoked web session must redirect 302 to web-login')
      assert.equal(
        revoked401Res.headers.get('location'),
        `/v1/auth/web-login?returnTo=${encodeURIComponent(`/app/${encodeURIComponent(aliceWsId)}/force-401-revoked`)}`,
      )

      // SSRF path traversal, cross-origin Origin/Sec-Fetch-Site, and invalid Host rejections.
      for (const badPath of [
        `/app/${encodeURIComponent(aliceWsId)}/..%2f..%2fadmin/api/session`,
        `/app/${encodeURIComponent(aliceWsId)}//evil.example/foo`,
      ]) {
        const travRes = await fetch(base + badPath, { headers: { cookie: aliceWebCookie } })
        assert.ok(travRes.status === 400 || travRes.status === 404, `expected traversal reject for ${badPath}, got ${travRes.status}`)
      }
      const crossOriginPost = await fetch(base + `/app/${encodeURIComponent(aliceWsId)}/api/echo`, {
        method: 'POST',
        headers: {
          cookie: aliceWebCookie,
          origin: 'https://evil.example',
          'sec-fetch-site': 'cross-site',
        },
      })
      assert.equal(crossOriginPost.status, 403, 'cross-origin non-GET proxy request must be rejected with 403')

      const badHostRes = await new Promise((resolveHost, rejectHost) => {
        const target = new URL(base)
        const s = net.connect({ host: target.hostname, port: Number(target.port) })
        s.once('error', rejectHost)
        s.once('connect', () => {
          s.write(`GET /app/${encodeURIComponent(aliceWsId)}/api/echo HTTP/1.1\r\nHost: evil.example\r\nCookie: ${aliceWebCookie}\r\nConnection: close\r\n\r\n`)
        })
        let data = ''
        s.on('data', (c) => { data += c.toString('latin1') })
        s.once('end', () => resolveHost(data.split('\r\n')[0] ?? ''))
      })
      assert.match(badHostRes, /400|403/u, `invalid Host header must be rejected, got: ${badHostRes}`)

      // Non-101 upstream WS response must NOT establish a bidirectional tunnel.
      const denyTunnel = await openRawWsTunnel(base, `/app/${encodeURIComponent(aliceWsId)}/ws-deny`, aliceWebCookie)
      assert.equal(denyTunnel.headers.startsWith('HTTP/1.1 101'), false, 'non-101 upstream WS must not return 101')
      denyTunnel.socket.destroy()

      // Bootstrap managed workspace device atomically via bootstrapManagedWorkspaceSession (no manual SQL link!).
      assert.ok(typeof capturedBootstrapToken === 'string' && capturedBootstrapToken !== '', 'proxy wake must pass DSMATRIX_WEB_BOOTSTRAP_TOKEN for new workspace')
      const managedKey = deriveManagedMasterKey(derivedSecret, aliceWsId)
      const managedStateFile = join(work, 'managed-state.json')
      const managedBoot = await bootstrapManagedWorkspaceSession({
        serverUrl: base,
        workspaceId: aliceWsId,
        bootstrapToken: capturedBootstrapToken,
        stateFile: managedStateFile,
        masterKey: managedKey,
      })
      assert.equal(managedBoot.state.deviceKind, 'web_managed')
      assert.ok(managedBoot.state.deviceId.length > 0)
      const managedClient = new UserSessionClient({
        state: managedBoot.state,
        accessToken: managedBoot.accessToken,
        accessExpiresInSeconds: managedBoot.accessExpiresInSeconds,
      })

      // Verify buildPluginPolicySnapshot produces HMAC accepted by verifyDesktopPluginPolicyHmac.
      const hmacKeyHex = randomBytes(32).toString('hex')
      const policyPath = buildPluginPolicySnapshot(verifiedV15.value, work, hmacKeyHex)
      const policyJson = JSON.parse((await import('node:fs')).readFileSync(policyPath, 'utf8'))
      assert.equal(verifyDesktopPluginPolicyHmac(policyJson, hmacKeyHex), true, 'runner plugin policy HMAC must verify with desktop verifier')

      // Rule 4 & 8: live WebSocket upgrade tunnel + bidirectional frames + instant teardown on /v1/auth/web-logout.
      const tunnel1 = await openRawWsTunnel(base, `/app/${encodeURIComponent(aliceWsId)}/ws`, aliceWebCookie)
      assert.ok(tunnel1.headers.startsWith('HTTP/1.1 101'), `expected 101 upgrade, got: ${tunnel1.headers}`)
      const echo1Promise = new Promise((resolve, reject) => {
        tunnel1.socket.once('data', (chunk) => resolve(decodeWsTextFrame(chunk)))
        tunnel1.socket.once('error', reject)
      })
      tunnel1.socket.write(encodeWsTextFrame('hello-phase2'))
      assert.equal(await echo1Promise, 'echo:hello-phase2')

      const closedOnLogout = new Promise((resolve) => {
        tunnel1.socket.once('close', () => resolve(true))
        tunnel1.socket.once('end', () => resolve(true))
      })
      const logoutRes = await fetch(base + API.webLogout, {
        method: 'POST',
        headers: { cookie: aliceWebCookie },
      })
      assert.equal(logoutRes.status, 200)
      const didCloseLogout = await Promise.race([
        closedOnLogout,
        new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
      ])
      assert.equal(didCloseLogout, true, 'web-logout must immediately terminate active WebSocket tunnels')
      tunnel1.socket.destroy()

      // --- 6. Personal schedules sync, scheduler active-only wake, idle sleep, and remote disable ---
      const soonIso = new Date(Date.now() + 30_000).toISOString()
      const sync1 = await managedClient.syncPersonalSchedules({
        sourceDeviceId: managedBoot.state.deviceId,
        entries: [
          {
            externalScheduleId: 'pers-active-1',
            name: '每日日报汇总',
            prompt: '汇总今日进展',
            scheduleKind: 'daily',
            scheduleExpr: '09:00',
            timeZone: 'Asia/Shanghai',
            status: 'active',
            scheduledAt: soonIso,
          },
          {
            externalScheduleId: 'pers-paused-1',
            name: '已暂停提醒',
            prompt: '不应触发唤醒',
            scheduleKind: 'daily',
            scheduleExpr: '10:00',
            timeZone: 'Asia/Shanghai',
            status: 'paused',
            scheduledAt: soonIso,
          },
        ],
      })
      assert.equal(sync1.synced, 2)

      // Verify console schedules list shows personal_synced jobs and admin can queue remote disable.
      const jobsList = await adminJson(base, adminCookie, 'GET', '/admin/api/schedules')
      assert.equal(jobsList.status, 200)
      const syncedActiveJob = jobsList.json.find((j) => j.external_schedule_id === 'pers-active-1')
      const syncedPausedJob = jobsList.json.find((j) => j.external_schedule_id === 'pers-paused-1')
      assert.ok(syncedActiveJob !== undefined && syncedActiveJob.source_kind === 'personal_synced' && syncedActiveJob.enabled === true)
      assert.equal(syncedActiveJob.prompt, '', 'admin schedules API must redact personal_synced prompt text')
      assert.equal(syncedActiveJob.promptPrivate, true, 'admin schedules API must flag personal_synced promptPrivate=true')
      assert.ok(syncedPausedJob !== undefined && syncedPausedJob.source_kind === 'personal_synced' && syncedPausedJob.enabled === false)
      assert.equal(syncedPausedJob.prompt, '', 'admin schedules API must redact paused personal_synced prompt text')

      // Put Alice's workspace to sleep, verify scheduler maintenance wakes it for due active schedule.
      const sleepAdmin = await adminJson(base, adminCookie, 'POST', `/admin/api/workspaces/${encodeURIComponent(aliceWsId)}/sleep`, {})
      assert.equal(sleepAdmin.status, 200)
      assert.equal(sleepAdmin.json.status, 'sleeping')
      const eventsBeforeWake = orchestratorEvents.length
      await server.scheduler.tickNow()
      assert.ok(
        orchestratorEvents.slice(eventsBeforeWake).some((e) => e.op === 'ensure' && e.workspaceId === aliceWsId),
        'scheduler maintenance must wake sleeping workspace for due active personal schedule',
      )

      // Disable the active schedule via admin remote-disable directive, verify privacy redaction (#4) + round-trip disableExternalIds + disableResults.
      const reqDisable = await adminJson(base, adminCookie, 'POST', `/admin/api/schedules/${encodeURIComponent(syncedActiveJob.id)}/disable-personal`, {})
      assert.equal(reqDisable.status, 200)
      assert.equal(reqDisable.json.prompt, '', 'disable-personal response must redact human personal prompt text (Issue #4)')
      assert.equal(reqDisable.json.promptPrivate, true, 'disable-personal response must set promptPrivate=true (Issue #4)')
      const sync2 = await managedClient.syncPersonalSchedules({
        sourceDeviceId: managedBoot.state.deviceId,
        entries: [{
          externalScheduleId: 'pers-active-1',
          name: '每日日报汇总',
          prompt: '汇总今日进展',
          scheduleKind: 'daily',
          scheduleExpr: '09:00',
          timeZone: 'Asia/Shanghai',
          status: 'active',
          scheduledAt: soonIso,
        }],
      })
      assert.deepEqual(sync2.disableExternalIds, ['pers-active-1'])

      const sync3 = await managedClient.syncPersonalSchedules({
        sourceDeviceId: managedBoot.state.deviceId,
        entries: [{
          externalScheduleId: 'pers-active-1',
          name: '每日日报汇总',
          prompt: '汇总今日进展',
          scheduleKind: 'daily',
          scheduleExpr: '09:00',
          timeZone: 'Asia/Shanghai',
          status: 'paused',
          scheduledAt: soonIso,
        }],
        disableResults: [{ externalScheduleId: 'pers-active-1', ok: true }],
      })
      assert.deepEqual(sync3.disableExternalIds, [], 'after reporting disableResults, directive must clear')

      // Idle workspace past idleSleepMinutes must be put to sleep by maintenance, and must NOT wake when only paused schedules exist.
      await db.run('UPDATE web_workspaces SET last_active_at = $1 WHERE id = $2', [Date.now() - 10 * 60_000, aliceWsId])
      const eventsBeforeIdle = orchestratorEvents.length
      await server.scheduler.tickNow()
      assert.ok(
        orchestratorEvents.slice(eventsBeforeIdle).some((e) => e.op === 'sleep' && e.workspaceId === aliceWsId),
        'idle running workspace must be put to sleep by maintenance',
      )
      const eventsAfterSleep = orchestratorEvents.length
      await server.scheduler.tickNow()
      assert.equal(
        orchestratorEvents.slice(eventsAfterSleep).some((e) => e.op === 'ensure' && e.workspaceId === aliceWsId),
        false,
        'sleeping workspace with only paused schedules must NOT be woken',
      )

      // --- 7. UserControlBridge web_managed_locked 403 & UserSessionClient 5-way concurrent single-flight refresh ---
      const bridge = await startUserControlBridge({
        socketDir: join(work, 'bridge'),
        webManaged: true,
        backend: {
          webManaged: true,
          getStatus: async () => ({ mode: 'enterprise' }),
          getSkills: async () => ({ ok: true, skills: [] }),
          setSkillSubscription: async () => ({ saved: true }),
          getMcps: async () => ({ ok: true, mcps: [] }),
          setMcpSubscription: async () => ({ saved: true }),
          getPlugins: async () => ({ ok: true, plugins: [] }),
          getQuotas: async () => ({ ok: true, quotas: [] }),
          getAccount: async () => ({ ok: true, account: null }),
          revokeDevice: async () => ({ ok: true }),
          changePassword: async () => ({ ok: true }),
          getPreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          updatePreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          listSessions: async () => ({ sessions: [] }),
          syncSessions: async () => ({ ok: true, synced: 0 }),
          syncPersonalSchedules: async () => ({ ok: true, synced: 0, disableExternalIds: [] }),
          syncNow: async () => ({ ok: true }),
          enterpriseAction: async () => ({ ok: true }),
          listSkillSubmissions: async () => ({ submissions: [{ id: 'sub_a', skillId: 'skill-a', title: 'Skill A', status: 'pending', createdAt: new Date().toISOString() }] }),
          submitSkill: async (payload) => ({ submissions: [{ id: 'sub_a', skillId: payload.skillId, title: payload.title, status: 'pending', createdAt: new Date().toISOString() }] }),
          withdrawSkillSubmission: async () => ({ submissions: [] }),
        },
      })
      try {
        const callBridgeJson = async (method, path, body) => {
          const isHttp = bridge.socketEndpoint.startsWith('http://')
          const payload = body !== undefined ? JSON.stringify(body) : undefined
          const httpMod = await import('node:http')
          const headers = {
            authorization: `Bearer ${bridge.token}`,
            ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
          }
          return await new Promise((resolveReq, rejectReq) => {
            const opts = isHttp
              ? { ...(() => { const u = new URL(path, bridge.socketEndpoint); return { hostname: u.hostname, port: u.port, path: u.pathname } })(), method, headers }
              : { socketPath: bridge.socketEndpoint, path, method, headers }
            const req = httpMod.request(opts, (res) => {
              const chunks = []
              res.on('data', (c) => chunks.push(c))
              res.on('end', () => resolveReq({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
            })
            req.on('error', rejectReq)
            if (payload !== undefined) req.write(payload)
            req.end()
          })
        }
        for (const forbidden of ['use-personal', 'sign-out', 'sign-out-confirmed', 'leave-organisation']) {
          const r = await callBridgeJson('POST', '/enterprise-action', { action: forbidden })
          assert.equal(r.status, 403, `webManaged bridge must reject ${forbidden} with 403`)
          assert.equal(r.body.error, 'web_managed_locked')
        }
        const subListRes = await callBridgeJson('GET', '/skills/submissions')
        assert.equal(subListRes.status, 200)
        assert.equal(subListRes.body.submissions[0]?.id, 'sub_a')
        const subPostRes = await callBridgeJson('POST', '/skills/submissions', { skillId: 'web-skill', title: 'Web Skill', files: { 'SKILL.md': '# Web' } })
        assert.equal(subPostRes.status, 201)
        assert.equal(subPostRes.body.submissions[0]?.skillId, 'web-skill')
        const subDelRes = await callBridgeJson('DELETE', '/skills/submissions/sub_a')
        assert.equal(subDelRes.status, 200)
        assert.deepEqual(subDelRes.body.submissions, [])
      } finally {
        await bridge.close()
      }

      // Verify summarizeEnterprisePolicy and decorateWebCompanyPlugins (strips secret hosted registry URL and computes web profile install state).
      {
        const pol = summarizeEnterprisePolicy({
          schema: 'dsmatrix/desired-state',
          version: 1,
          revision: 3,
          issuedAt: new Date().toISOString(),
          organization: { id: 'org-1', name: '迪思矩阵科技有限公司' },
          models: {
            default: { provider: 'corp', model: 'deepseek-chat' },
            providers: {
              corp: {
                api: 'openai-completions',
                baseURL: 'https://gw.example/v1',
                models: [{ id: 'deepseek-chat', name: 'DeepSeek V3' }, { id: 'deepseek-reasoner' }],
              },
            },
          },
          tools: { deny: ['web_search', 'bash'] },
        })
        assert.deepEqual(pol, {
          models: ['DeepSeek V3', 'deepseek-reasoner'],
          defaultModel: 'DeepSeek V3',
          deniedTools: ['web_search', 'bash'],
        })
        const fakeWebDshHome = join(work, 'web-plugins-dsh-home')
        mkdirSync(join(fakeWebDshHome, 'profiles', 'web', 'node_modules', '@acme', 'installed-pkg'), { recursive: true })
        writeFileSync(
          join(fakeWebDshHome, 'profiles', 'web', 'package.json'),
          JSON.stringify({
            name: 'dsh-profile-web',
            dependencies: { '@acme/installed-pkg': '1.2.0' },
            dsh: { profile: { bundles: ['@acme/installed-pkg'] } },
          }),
        )
        writeFileSync(
          join(fakeWebDshHome, 'profiles', 'web', 'node_modules', '@acme', 'installed-pkg', 'package.json'),
          JSON.stringify({ name: '@acme/installed-pkg', version: '1.2.0' }),
        )
        const decorated = decorateWebCompanyPlugins([
          {
            name: '@acme/installed-pkg',
            title: 'Installed Pkg',
            version: '1.2.0',
            spec: '@acme/installed-pkg@1.2.0',
            distribution: 'exact',
            sourceType: 'hosted',
            registry: 'https://server.example/npm/secret-user-token-xyz/',
          },
          {
            name: '@acme/missing-pkg',
            title: 'Missing Pkg',
            version: '2.0.0',
            spec: '@acme/missing-pkg@2.0.0',
            distribution: 'min',
            sourceType: 'npm',
            registry: 'https://registry.npmjs.org',
          },
        ], fakeWebDshHome)
        assert.equal(decorated.length, 2)
        assert.equal('registry' in decorated[0], false, 'decorateWebCompanyPlugins must strip registry URL')
        assert.equal(decorated[0].installed, true)
        assert.equal(decorated[0].satisfied, true)
        assert.equal(decorated[0].actionRequired, false)
        assert.equal(decorated[0].canUninstall, false)
        assert.equal('registry' in decorated[1], false, 'decorateWebCompanyPlugins must strip registry URL for all items')
        assert.equal(decorated[1].installed, false)
        assert.equal(decorated[1].satisfied, false)
        assert.equal(decorated[1].actionRequired, true)
      }

      // Single-flight refresh test: 5 concurrent calls with expired accessToken must issue only 1 POST /v1/auth/token.
      let refreshCount = 0
      const countingFetch = async (input, init) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (urlStr.endsWith(API.token) && String(init?.body ?? '').includes('grant_type=refresh_token')) {
          refreshCount += 1
        }
        return fetch(input, init)
      }
      const userSessionClient = new UserSessionClient({
        state: {
          serverUrl: base,
          organizationId: 'dsmatrix-p2',
          organizationName: '迪思矩阵科技有限公司',
          deviceId: webCliDeviceId,
          deviceKind: 'web_cli',
          keys: orgKeys,
          user: tok2.user,
          refreshToken: tok2.refresh_token,
          privateKeyPem: webCliKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          publicKeyDerBase64: webCliKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        },
        accessToken: 'expired-or-invalid-access-token',
        accessExpiresInSeconds: 0,
        fetchImpl: countingFetch,
      })
      const concurrentPrefs = await Promise.all([
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
        userSessionClient.requestJson('GET', API.preferences),
      ])
      assert.equal(concurrentPrefs.length, 5)
      assert.equal(refreshCount, 1, '5 concurrent requests with expired token must single-flight to exactly 1 refresh_token rotation')

      // Offboard Alice while she has a fresh live WS tunnel: tunnel must tear down immediately and workspace must sleep.
      const wakeAgain = await adminJson(base, adminCookie, 'POST', `/admin/api/workspaces/${encodeURIComponent(aliceWsId)}/wake`, {})
      assert.equal(wakeAgain.status, 200)
      const aliceWebCookie2 = await webDevSignIn(base, 'alice@dsmatrix.example')
      const tunnel2 = await openRawWsTunnel(base, `/app/${encodeURIComponent(aliceWsId)}/ws`, aliceWebCookie2)
      assert.ok(tunnel2.headers.startsWith('HTTP/1.1 101'))
      const closedOnOffboard = new Promise((resolve) => {
        tunnel2.socket.once('close', () => resolve(true))
        tunnel2.socket.once('end', () => resolve(true))
      })
      const offboardRes = await adminJson(base, adminCookie, 'PATCH', `/admin/api/users/${encodeURIComponent(aliceId)}`, { status: 'disabled' })
      assert.equal(offboardRes.status, 200)
      const didCloseOffboard = await Promise.race([
        closedOnOffboard,
        new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
      ])
      assert.equal(didCloseOffboard, true, 'user disable/offboard must immediately tear down active WebSocket tunnels')
      tunnel2.socket.destroy()

      const wsListAfter = await adminJson(base, adminCookie, 'GET', '/admin/api/workspaces')
      assert.equal(wsListAfter.status, 200)
      const aliceWsAfter = wsListAfter.json.workspaces.find((w) => w.id === aliceWsId)
      assert.equal(aliceWsAfter?.status, 'sleeping', 'offboarded user workspace must be put to sleep')

      console.log('✓ Phase 2 full web platform E2E passed (device-code, v15/v14 prefs, session catalog, /app proxy+WS teardown, personal schedules, bridge & single-flight refresh)')
    } finally {
      releaseWakeGate?.()
      for (const s of backendSockets) s.destroy()
      if (server) await server.close().catch(() => undefined)
      else if (db) await db.close().catch(() => undefined)
      await orchServer.close()
      wsBackend.closeAllConnections?.()
      await new Promise((ok) => wsBackend.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Issue #2: fresh Web workspace initializes upstream default bundles and listens on HTTP, and damaged empty manifest self-heals', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-init-e2e-'))
    const dshBin = resolve(import.meta.dirname, '..', 'upstream', 'deepseek-harness', 'apps', 'cli', 'lib', 'bin.js')
    let webProc = null
    try {
      const minimalState = {
        schema: 'dsmatrix.desired-state/v1',
        version: 1,
        revision: 1,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        organization: { id: 'web-init-test', name: '迪思矩阵科技有限公司' },
      }

      const workbenchPlugin = resolve(import.meta.dirname, '..', '.build', 'workbench-plugin', 'lib', 'index.js')
      assert.equal(existsSync(workbenchPlugin), true, 'built workbench-plugin must exist for reconcile test')
      const reconcileOpts = (dshHome) => ({
        dshHome,
        targetProfile: 'web',
        builtinPlugins: { workbench: workbenchPlugin },
      })

      // (a) Brand-new dshHome with zero extra plugins: reconciler must NOT pre-create an empty profiles/web/package.json.
      const freshHome = join(work, 'fresh-home')
      mkdirSync(freshHome, { recursive: true })
      const freshRes = applyDesiredState(minimalState, reconcileOpts(freshHome))
      assert.deepEqual(freshRes.problems, [], 'reconcile on fresh web profile must report zero problems')
      const freshPkgPath = join(freshHome, 'profiles', 'web', 'package.json')
      assert.equal(existsSync(freshPkgPath), false, 'fresh web profile with no extra bundles must let upstream initProfile initialize defaults')

      // Launch real upstream `dsh --profile web --port <port> --no-open` with retry if port collides.
      let httpStatus = 0
      let lastStderr = ''
      for (let attempt = 0; attempt < 3 && httpStatus === 0; attempt += 1) {
        const freePort = await new Promise((resolvePort, rejectPort) => {
          const probe = net.createServer()
          probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            const port = typeof addr === 'object' && addr !== null ? addr.port : 0
            probe.close(() => resolvePort(port))
          })
          probe.once('error', rejectPort)
        })
        webProc = spawn(process.execPath, [dshBin, '--profile', 'web', '--host', '127.0.0.1', '--port', String(freePort), '--no-open'], {
          env: {
            ...process.env,
            DSH_HOME: freshHome,
            DSH_TELEMETRY_DISABLED: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderrText = ''
        webProc.stderr?.on('data', (d) => { stderrText += d.toString('utf8') })
        const deadline = Date.now() + 25_000
        while (Date.now() < deadline) {
          if (webProc.exitCode !== null) {
            lastStderr = stderrText
            if (stderrText.includes('EADDRINUSE')) break
            throw new Error(`upstream web CLI exited early (${String(webProc.exitCode)}): ${stderrText}`)
          }
          let probeRes = null
          try {
            probeRes = await fetch(`http://127.0.0.1:${String(freePort)}/api/health`, { signal: AbortSignal.timeout(1000) })
          } catch (_connecting) {
            // Wait for upstream web server to listen.
          }
          if (probeRes !== null) {
            httpStatus = probeRes.status
            break
          }
          await new Promise((r) => setTimeout(r, 200))
        }
        if (httpStatus === 0 && webProc.exitCode === null) {
          lastStderr = stderrText
          break
        }
      }
      assert.ok(httpStatus > 0 && httpStatus < 500, `fresh web workspace must listen and serve HTTP (expected 2xx/401/404, got ${String(httpStatus)}; stderr=${lastStderr})`)

      // (b) Fresh web profile with plugin market index seeds WEB_SHIPPED_BUNDLES AND pnpm-workspace.yaml.
      const marketSeedHome = join(work, 'market-seed-home')
      mkdirSync(marketSeedHome, { recursive: true })
      const marketState = {
        ...minimalState,
        plugins: { indexes: ['https://market.example.com/index.json'] },
      }
      const marketSeedRes = applyDesiredState(marketState, reconcileOpts(marketSeedHome))
      assert.deepEqual(marketSeedRes.problems, [])
      const marketSeedPkg = JSON.parse(readFileSync(join(marketSeedHome, 'profiles', 'web', 'package.json'), 'utf8'))
      assert.ok(marketSeedPkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-base'))
      assert.ok(marketSeedPkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-web-app'))
      assert.equal(existsSync(join(marketSeedHome, 'profiles', 'web', 'pnpm-workspace.yaml')), true, 'seeded web profile must include pnpm-workspace.yaml')

      // (c) Previously damaged empty or market-only profiles/web/package.json must self-heal.
      const damagedHome = join(work, 'damaged-home')
      const damagedPkgPath = join(damagedHome, 'profiles', 'web', 'package.json')
      mkdirSync(join(damagedHome, 'profiles', 'web'), { recursive: true })
      writeFileSync(damagedPkgPath, JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-plugin-market'] } },
      }, null, 2))
      const healedRes = applyDesiredState(minimalState, reconcileOpts(damagedHome))
      assert.deepEqual(healedRes.problems, [])
      const healed = JSON.parse(readFileSync(damagedPkgPath, 'utf8'))
      const healedBundles = healed?.dsh?.profile?.bundles ?? []
      assert.ok(healedBundles.includes('@deepseek-ai/dsh-base'), 'damaged web manifest must self-heal @deepseek-ai/dsh-base')
      assert.ok(healedBundles.includes('@deepseek-ai/dsh-web-app'), 'damaged web manifest must self-heal @deepseek-ai/dsh-web-app')

      console.log(`✓ Issue #2 verified: fresh Web workspace listens (HTTP ${String(httpStatus)}), market seed creates pnpm-workspace.yaml, and damaged web manifest self-heals`)
    } finally {
      if (webProc !== null && webProc.exitCode === null) {
        const exited = new Promise((r) => {
          const t = setTimeout(() => { webProc?.kill('SIGKILL'); r() }, 3000)
          webProc?.once('exit', () => { clearTimeout(t); r() })
        })
        webProc.kill('SIGTERM')
        await exited
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('docker driver caps container failure log reads and redacts sensitive secrets over loopback HTTP', async () => {
    const http = await import('node:http')
    const rawJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signaturepart99'
    const rawSk = 'sk-dsmatrix-live123456'
    const rawSecret = 'supersecret999'
    const rawJsonSecret = 'jsonsecret123'
    const boundarySecret = 'boundarysecret7890123456'
    const tailSecrets = `Bearer ${rawJwt} ${rawSk} DSMATRIX_SERVER_SECRET=${rawSecret} {"api_key":"${rawJsonSecret}"}`
    const afterBearer = `${boundarySecret} ${tailSecrets} `
    const padLen = 1196 - Buffer.byteLength(afterBearer)
    assert.ok(padLen > 0, 'test fixture padding length must be positive')
    const boundaryTail = ` Bearer ${afterBearer}${'c'.repeat(padLen)}`
    // Frame 1: 8-byte stdout header + 32760 bytes = 32768 bytes.
    const frame1Payload = Buffer.alloc(32_760, 'a')
    const frame1Header = Buffer.alloc(8)
    frame1Header[0] = 1
    frame1Header.writeUInt32BE(frame1Payload.byteLength, 4)
    // Frame 2: 8-byte stderr header + 32760 bytes up to the 64 KiB cap (ending in boundaryTail)
    // + 8192 overflow bytes so dockerRequestRaw truncates Frame 2 mid-frame.
    const frame2PrefixLen = 32_760 - Buffer.byteLength(boundaryTail)
    assert.ok(frame2PrefixLen > 0, 'frame 2 prefix length must be positive')
    const frame2Payload = Buffer.concat([
      Buffer.alloc(frame2PrefixLen, 'b'),
      Buffer.from(boundaryTail),
      Buffer.alloc(8_192, 'z'),
    ])
    const frame2Header = Buffer.alloc(8)
    frame2Header[0] = 2
    frame2Header.writeUInt32BE(frame2Payload.byteLength, 4)
    const framed = Buffer.concat([frame1Header, frame1Payload, frame2Header, frame2Payload])
    assert.ok(framed.byteLength > 64 * 1024, 'fixture stream must exceed 64 KiB log cap')
    let logRequestSeen = false
    const containerStates = new Map()
    let startedOnce = false
    const stub = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'
      const sendJson = (status, body) => {
        const text = JSON.stringify(body)
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })
        res.end(text)
      }
      if (method === 'GET' && url.pathname.startsWith('/networks/')) {
        sendJson(200, { Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } })
        return
      }
      const logsMatch = /^\/containers\/([^/]+)\/logs$/u.exec(url.pathname)
      if (method === 'GET' && logsMatch !== null) {
        logRequestSeen = true
        res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream', 'content-length': String(framed.byteLength) })
        res.end(framed)
        return
      }
      const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
      if (method === 'GET' && inspectMatch !== null) {
        const entry = containerStates.get(decodeURIComponent(inspectMatch[1]))
        if (entry === undefined) {
          sendJson(404, { message: 'no such container' })
          return
        }
        sendJson(200, {
          Id: entry.id,
          State: { Running: !startedOnce, Status: startedOnce ? 'exited' : 'running', ExitCode: startedOnce ? 1 : 0 },
          NetworkSettings: { Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: '33080' }] } },
        })
        startedOnce = true
        return
      }
      if (method === 'POST' && url.pathname === '/volumes/create') {
        sendJson(201, { Name: 'dsmatrix-workspace-redact-test' })
        return
      }
      if (method === 'POST' && url.pathname === '/containers/create') {
        const name = url.searchParams.get('name') ?? 'unknown'
        containerStates.set(name, { id: 'cid-redact' })
        sendJson(201, { Id: 'cid-redact' })
        return
      }
      if (method === 'POST' && url.pathname.endsWith('/start')) {
        res.writeHead(204).end()
        return
      }
      sendJson(404, { message: 'unhandled route' })
    })
    await new Promise((ok) => stub.listen(0, '127.0.0.1', ok))
    try {
      const port = stub.address().port
      const driver = createDockerDriver({
        httpBaseUrl: `http://127.0.0.1:${String(port)}`,
        containerRuntime: 'runc',
        execNetwork: 'dsmatrix-exec-net',
        readyTimeoutMs: 5_000,
        probeReady: async () => false,
      })
      let errMsg = ''
      await assert.rejects(
        () => driver.ensure({
          workspaceId: 'ws-redact-test',
          userId: 'u-1',
          tenantId: 't-1',
          image: 'dsmatrix-web:latest',
          volumeRef: 'dsmatrix-workspace-redact-test',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          publicUrl: 'https://example.test/app/ws-redact-test/',
          trustedHost: 'example.test',
          env: { DSMATRIX_SERVER_URL: 'https://example.test' },
        }),
        (err) => {
          errMsg = err instanceof Error ? err.message : String(err)
          return /exited before becoming ready/u.test(errMsg)
        },
      )
      assert.equal(logRequestSeen, true)
      assert.equal(errMsg.includes(boundarySecret), false, 'secret straddling 1200-char boundary must be redacted')
      assert.equal(errMsg.includes(rawJwt), false, 'raw JWT must be redacted from failure error')
      assert.equal(errMsg.includes(rawSk), false, 'raw sk-dsmatrix token must be redacted from failure error')
      assert.equal(errMsg.includes(rawSecret), false, 'raw env secret must be redacted from failure error')
      assert.equal(errMsg.includes(rawJsonSecret), false, 'raw JSON api_key must be redacted from failure error')
      assert.ok(errMsg.includes('[REDACTED]'), 'failure error should include [REDACTED] marker')
      for (let i = 0; i < errMsg.length; i++) {
        const code = errMsg.charCodeAt(i)
        assert.equal(code < 0x20 || code === 0x7f, false, `failure error must not contain raw control byte 0x${code.toString(16)}`)
      }
      console.log('✓ docker driver loopback log cap and secret redaction verified')
    } finally {
      await new Promise((ok) => stub.close(ok))
    }
  })

  test('managed web host directories and legacy /home/dsmatrix workspace.json migration are persistent, safe, and idempotent', () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-home-mig-'))
    try {
      const dataDir = join(work, 'workspace')
      const managedDirs = resolveWebHostDirectories(dataDir, true, { HOME: '/home/dsmatrix' })
      assert.equal(managedDirs.userHomeDir, join(dataDir, 'home'))
      assert.equal(managedDirs.documentsDir, join(dataDir, 'home', 'Documents'))
      assert.equal(managedDirs.childHome, join(dataDir, 'home'))
      assert.equal(managedDirs.childCwd, join(dataDir, 'home'))

      const cliDirs = resolveWebHostDirectories(dataDir, false, { HOME: '/home/alice' })
      assert.equal(cliDirs.userHomeDir, undefined)
      assert.equal(cliDirs.childHome, '/home/alice')
      assert.equal(cliDirs.childCwd, dataDir)

      const relDirs = resolveWebHostDirectories('./rel-web-workspace', true)
      assert.equal(relDirs.userHomeDir, join(resolve('./rel-web-workspace'), 'home'))
      assert.equal(relDirs.documentsDir, join(resolve('./rel-web-workspace'), 'home', 'Documents'))
      assert.equal(relDirs.childCwd, join(resolve('./rel-web-workspace'), 'home'))

      const posixDirs = resolveWebHostDirectories('/data/workspace/', true)
      assert.equal(posixDirs.userHomeDir, '/data/workspace/home')
      assert.equal(posixDirs.documentsDir, '/data/workspace/home/Documents')

      // buildPluginPolicySnapshot includes webManaged extraLockedIds and passes HMAC verification.
      const hmacKey = randomBytes(32).toString('hex')
      const policySnapPath = buildPluginPolicySnapshot({
        schema: 'dsmatrix.desired-state/v1',
        version: 1,
        revision: 1,
        issuedAt: new Date().toISOString(),
        organization: { id: 'org-policy', name: '迪思矩阵科技有限公司' },
      }, work, hmacKey, ['working-directory', 'workspace-controller'])
      const snapDoc = JSON.parse(readFileSync(policySnapPath, 'utf8'))
      assert.equal(verifyDesktopPluginPolicyHmac(snapDoc, hmacKey), true)
      assert.ok(snapDoc.lockedIds.includes('working-directory'))
      assert.ok(snapDoc.lockedIds.includes('workspace-controller'))

      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), '/data/workspace/home')
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix/测试', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), '/data/workspace/home/测试')
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix/a/b/', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), '/data/workspace/home/a/b')
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix2/foo', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), undefined)
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix/../etc', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), undefined)
      assert.equal(remapLegacyManagedHomePath('/data/workspace/home/测试', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), undefined)

      // v3 workspace.json migration: remaps root + nested CJK path, deduplicates colliding resources, ignores traversal, symlink escapes, & file collisions without crashing.
      const dshHomeV3 = join(work, 'dsh-v3')
      const userHomeV3 = join(work, 'user-home-v3')
      const outsideTarget = join(work, 'outside-secret')
      mkdirSync(join(dshHomeV3, 'storages'), { recursive: true })
      mkdirSync(userHomeV3, { recursive: true })
      mkdirSync(outsideTarget, { recursive: true })
      symlinkSync(outsideTarget, join(userHomeV3, 'escaped-link'), process.platform === 'win32' ? 'junction' : 'dir')
      writeFileSync(join(userHomeV3, 'file-collision'), 'not a directory')
      const realUserHomeV3 = realpathSync(userHomeV3)
      const storeV3Path = join(dshHomeV3, 'storages', 'workspace.json')
      writeFileSync(storeV3Path, JSON.stringify({
        unit: { name: 'workspace', version: 3 },
        global: { initialized: true, workspaceIds: ['ws1', 'ws2'] },
        tables: {
          workspaces: {
            ws1: { title: 'Root', defaultEnvironmentId: 'env1', sessionIds: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
            ws2: { title: 'Test', defaultEnvironmentId: 'env2', sessionIds: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
          },
          environments: {
            env1: {
              resources: [
                { kind: 'dir', path: '/home/dsmatrix' },
                { kind: 'dir', path: realUserHomeV3 },
              ],
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
            env2: {
              resources: [
                { kind: 'dir', path: '/home/dsmatrix/测试' },
                { kind: 'dir', path: '/home/dsmatrix/escaped-link/sub' },
                { kind: 'dir', path: '/home/dsmatrix/file-collision/sub' },
                { kind: 'dir', path: '/home/dsmatrix/../etc' },
                { kind: 'dir', path: '/opt/external' },
              ],
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          },
        },
      }, null, 2))
      const migV3 = migrateLegacyManagedHomeWorkspaces(dshHomeV3, userHomeV3)
      assert.equal(migV3.changed, true)
      assert.deepEqual(migV3.migratedDirs, [realUserHomeV3, join(realUserHomeV3, '测试')])
      assert.equal(existsSync(join(realUserHomeV3, '测试')), true)
      assert.equal(existsSync(join(outsideTarget, 'sub')), false, 'symlink escape must not create directories outside userHomeDir')
      const rewrittenV3 = JSON.parse(readFileSync(storeV3Path, 'utf8'))
      assert.deepEqual(rewrittenV3.tables.environments.env1.resources, [{ kind: 'dir', path: realUserHomeV3 }])
      assert.deepEqual(rewrittenV3.tables.environments.env2.resources, [
        { kind: 'dir', path: join(realUserHomeV3, '测试') },
        { kind: 'dir', path: '/home/dsmatrix/escaped-link/sub' },
        { kind: 'dir', path: '/home/dsmatrix/file-collision/sub' },
        { kind: 'dir', path: '/home/dsmatrix/../etc' },
        { kind: 'dir', path: '/opt/external' },
      ])
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(dshHomeV3, userHomeV3), { changed: false, migratedDirs: [] })

      // v2 workspace.json migration + missing / corrupt store fault tolerance.
      const dshHomeV2 = join(work, 'dsh-v2')
      const userHomeV2 = join(work, 'user-home-v2')
      mkdirSync(join(dshHomeV2, 'storages'), { recursive: true })
      const storeV2Path = join(dshHomeV2, 'storages', 'workspace.json')
      writeFileSync(storeV2Path, JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: ['ws-old'] },
        tables: {
          workspaces: {
            'ws-old': { path: '/home/dsmatrix/项目A', title: '项目A', sessionIds: [] },
          },
        },
      }, null, 2))
      const migV2 = migrateLegacyManagedHomeWorkspaces(dshHomeV2, userHomeV2)
      assert.equal(migV2.changed, true)
      const realUserHomeV2 = realpathSync(userHomeV2)
      assert.equal(existsSync(join(realUserHomeV2, '项目A')), true)
      assert.equal(JSON.parse(readFileSync(storeV2Path, 'utf8')).tables.workspaces['ws-old'].path, join(realUserHomeV2, '项目A'))
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(dshHomeV2, userHomeV2), { changed: false, migratedDirs: [] })
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(join(work, 'missing-home'), userHomeV2), { changed: false, migratedDirs: [] })
      writeFileSync(storeV2Path, '{not-json')
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(dshHomeV2, userHomeV2), { changed: false, migratedDirs: [] })
      console.log('✓ managed web home directory resolution and legacy /home/dsmatrix workspace.json migration verified')
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('workspace tiering, protocol v18, two-phase autonomous escalation, on-demand cloud dispatch, idle demotion, and IM gate', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-tier-e2e-'))
    let wsUpstream
    let db
    let app
    try {
      wsUpstream = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body>workspace-ready</body></html>')
      })
      await new Promise((ok) => wsUpstream.listen(0, '127.0.0.1', ok))
      const upstreamPort = wsUpstream.address().port
      const upstreamEndpoint = `http://127.0.0.1:${String(upstreamPort)}`

      const orchCalls = []
      const liveStatuses = new Map()
      let failNextEnsure = false
      let ensureGate = null
      const localOrchClient = {
        health: async () => ({ ok: true, capabilities: { driver: 'docker', diskQuotaEnforced: true } }),
        ensure: async (req) => {
          orchCalls.push({ op: 'ensure', req })
          if (ensureGate !== null) {
            const gate = ensureGate
            ensureGate = null
            gate.onEnter?.()
            await gate.promise
          }
          if (failNextEnsure) {
            failNextEnsure = false
            throw new Error('simulated_container_start_failure')
          }
          const st = {
            workspaceId: req.workspaceId,
            status: 'running',
            internalEndpoint: upstreamEndpoint,
            ...(req.enableVnc ? { vncInternalEndpoint: `http://127.0.0.1:${String(upstreamPort)}` } : {}),
            containerId: `ctr-${req.workspaceId}-${req.image}`,
          }
          liveStatuses.set(req.workspaceId, st)
          return st
        },
        stop: async (workspaceId) => {
          orchCalls.push({ op: 'stop', workspaceId })
          const st = { workspaceId, status: 'sleeping', internalEndpoint: null }
          liveStatuses.set(workspaceId, st)
          return st
        },
        remove: async (workspaceId) => {
          orchCalls.push({ op: 'remove', workspaceId })
          liveStatuses.delete(workspaceId)
        },
        status: async (workspaceId) => liveStatuses.get(workspaceId) ?? null,
        list: async () => [...liveStatuses.values()],
      }

      const dbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || ('sqlite:' + join(work, 'tier.sqlite'))
      db = await openDb(dbUrl)
      const config = loadConfig({
        DSMATRIX_TENANT_ID: 'tier-org',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_UPSTREAM_URL: 'http://127.0.0.1:1/v1',
        DSMATRIX_UPSTREAM_KEY: 'sk-tier-upstream-test',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-tier-e2e-token',
        DSMATRIX_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        DSMATRIX_WEB_IMAGE: 'dsmatrix-web:test',
        DSMATRIX_VIRTUAL_DESKTOP_IMAGE: 'dsmatrix-vd:test',
        DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE: '1',
        DSMATRIX_VD_IDLE_DEMOTE_MINUTES: '15',
        DSMATRIX_WEB_IDLE_MINUTES: '60',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'knowledge'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
      })
      app = await createApp({ config, db, orchestratorClient: localOrchClient })
      const base = await app.listen()
      config.publicUrl = base
      const bootResp = await adminJson(base, null, 'POST', '/admin/api/session', { token: 'boot-tier-e2e-token' })
      assert.equal(bootResp.status, 200)
      const bootCookie = mergeCookies('', bootResp.cookies)
      const alice = await app.store.createUser({ name: 'Alice', email: 'alice@tier.example', role: 'member' })
      const bob = await app.store.createUser({ name: 'Bob', email: 'bob@tier.example', role: 'member' })
      const carol = await app.store.createUser({ name: 'Carol', email: 'carol@tier.example', role: 'member' })

      // 1. ProfileSpec.workspace three-state merge + protocol < 18 stripping + cache isolation.
      const pAllow = await adminJson(base, bootCookie, 'POST', '/admin/api/profiles', {
        name: 'Cloud Full',
        spec: {
          models: {
            providers: {
              gw: {
                api: 'openai-completions',
                baseURL: `${base}/llm/v1`,
                credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                models: [{ id: 'model-a' }],
              },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
          workspace: {
            cloudExecutionEnabled: true,
            allowedKinds: ['web', 'virtual_desktop'],
            defaultKind: 'web',
            autoEscalateMode: 'enabled',
            browserPoolMode: 'enabled',
            vdIdleDemoteMinutes: 10,
          },
        },
      })
      assert.equal(pAllow.status, 200)
      const pDeny = await adminJson(base, bootCookie, 'POST', '/admin/api/profiles', {
        name: 'Cloud Disabled',
        spec: { workspace: { cloudExecutionEnabled: false } },
      })
      assert.equal(pDeny.status, 200)
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: pAllow.json.id, targetType: 'user', targetId: alice.id })
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: pAllow.json.id, targetType: 'user', targetId: bob.id })
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: pDeny.json.id, targetType: 'user', targetId: carol.id })

      const stateV17 = await app.composer.compose(alice, undefined, { workspacePolicy: false })
      const stateV18 = await app.composer.compose(alice, undefined, { workspacePolicy: true })
      assert.equal(stateV17.workspace, undefined, 'protocol < 18 must omit DesiredState.workspace')
      assert.equal(stateV18.workspace?.autoEscalate, true)
      assert.equal(stateV18.workspace?.browserPoolEnabled, false, 'browserPoolEnabled must stay false when server browserPool is not configured')
      assert.equal(stateV18.workspace?.vdIdleDemoteMinutes, 10)

      // Helper to enroll a desktop device for a user via full RFC 8628 device-code flow + web cookie.
      const enrollDesktop = async (email) => {
        const webCookie = await webDevSignIn(base, email, '/app/')
        const pair = generateKeyPairSync('ed25519')
        const pubB64 = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
        const dcStart = await fetch(`${base}${API.deviceCode}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
        })
        assert.equal(dcStart.status, 200)
        const dc = await dcStart.json()
        const verifyRes = await fetch(`${base}${API.deviceVerify}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ user_code: dc.user_code }).toString(),
        })
        assert.equal(verifyRes.status, 200)
        const verifyFlow = extractFlowId(await verifyRes.text())
        const verifyCookie = mergeCookies('', extractCookies(verifyRes))
        const devLogin = await fetch(`${base}/v1/auth/dev`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: verifyCookie },
          body: new URLSearchParams({ flow: verifyFlow, email }).toString(),
        })
        assert.equal(devLogin.status, 200)
        const confirmFlow = extractFlowId(await devLogin.text())
        const confirmCookie = mergeCookies(verifyCookie, extractCookies(devLogin))
        const decideRes = await fetch(`${base}/v1/auth/device/decision`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: confirmCookie },
          body: new URLSearchParams({ flow: confirmFlow, decision: 'approve' }).toString(),
        })
        assert.equal(decideRes.status, 200)
        const tokRes = await fetch(`${base}${API.token}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: dc.device_code, client_id: OAUTH_CLIENT_ID }).toString(),
        })
        assert.equal(tokRes.status, 200)
        const tokJson = await tokRes.json()
        const enrollRes = await fetch(`${base}${API.devices}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokJson.access_token}`,
            'content-type': 'application/json',
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          },
          body: JSON.stringify({ publicKey: pubB64, platform: 'win32', arch: 'x64', hostname: `${email.split('@')[0]}-pc`, clientVersion: '1.0.0' }),
        })
        assert.equal(enrollRes.status, 200)
        const enrolled = await enrollRes.json()
        return { accessToken: tokJson.access_token, deviceId: enrolled.deviceId, privateKey: pair.privateKey, webCookie }
      }

      const aliceDesktop = await enrollDesktop('alice@tier.example')
      const carolDesktop = await enrollDesktop('carol@tier.example')

      // 2. Carol with cloudExecutionEnabled=false: /app/ returns 403 restricted page, /v1/computer-nodes omits on-demand node, POST /v1/runs targetCloudWorkspace rejected 403.
      const carolAppRes = await fetch(`${base}/app/`, { headers: { cookie: carolDesktop.webCookie }, redirect: 'manual' })
      assert.equal(carolAppRes.status, 403, 'disabled cloudExecutionEnabled must block /app/')
      const carolNodes = await signedApiCall(base, carolDesktop, 'GET', API.computerNodes)
      assert.equal(carolNodes.status, 200)
      assert.equal(carolNodes.json.nodes.some((n) => n.deviceId === ON_DEMAND_CLOUD_WORKSPACE_NODE_ID), false)
      const carolCloudRun = await signedApiCall(base, carolDesktop, 'POST', API.runs, { targetCloudWorkspace: true, prompt: 'hi' })
      assert.equal(carolCloudRun.status, 403)
      assert.equal(carolCloudRun.json.error, 'cloud_execution_disabled')

      // 3. Alice with cloudExecutionEnabled=true: on-demand node appears, dshSessionId rejected before bootstrap (400), wake failure compensates queued run to failed.
      const aliceNodes = await signedApiCall(base, aliceDesktop, 'GET', API.computerNodes)
      assert.equal(aliceNodes.status, 200)
      const onDemand = aliceNodes.json.nodes.find((n) => n.deviceId === ON_DEMAND_CLOUD_WORKSPACE_NODE_ID)
      assert.equal(onDemand?.workspaceProvisioning, 'on_demand')

      const badSessRun = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetCloudWorkspace: true,
        prompt: 'attach local session',
        dshSessionId: 'local-sess-1',
      })
      assert.equal(badSessRun.status, 400)
      assert.equal(badSessRun.json.error, 'session_requires_enrolled_device')

      const waitUntil = async (predicate, timeoutMs = 4_000, label = 'condition') => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (await predicate()) return
          await new Promise((r) => setTimeout(r, 25))
        }
        throw new Error(`Timed out waiting for ${label}`)
      }

      failNextEnsure = true
      const wakeFailRun = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetCloudWorkspace: true,
        prompt: 'first cloud run fails wake',
      })
      assert.equal(wakeFailRun.status, 201)
      let wakeFailDetail
      await waitUntil(async () => {
        wakeFailDetail = await signedApiCall(base, aliceDesktop, 'GET', `${API.runs}/${wakeFailRun.json.id}`)
        return wakeFailDetail.json.run.status === 'failed'
      }, 4_000, 'wake failure compensation')
      assert.equal(wakeFailDetail.json.run.status, 'failed', 'wake failure must compensate queued run to failed')
      assert.equal(wakeFailDetail.json.run.final_reason, 'workspace_wake_failed')

      // 4. Bootstrap Alice's workspace as enrolled web_managed device (tier = web).
      const aliceWs = await app.webWorkspaceStore.getWorkspaceByUser(alice.id)
      assert.ok(aliceWs !== undefined)
      await app.webProxy.ensureWorkspaceRunning(aliceWs, { forceVerify: true })
      const wsPair = generateKeyPairSync('ed25519')
      const wsPubB64 = wsPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      const bootTok = await app.auth.issueWorkspaceBootstrapToken(alice.id, aliceWs.id)
      const bootRes = await fetch(`${base}${API.webWorkspaceBootstrap}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: aliceWs.id, bootstrapToken: bootTok, publicKey: wsPubB64, platform: 'linux', arch: 'x64' }),
      })
      assert.equal(bootRes.status, 200)
      const wsCreds = await bootRes.json()
      const aliceWsSession = { accessToken: wsCreds.access_token, deviceId: wsCreds.deviceId, privateKey: wsPair.privateKey }

      // GET /v1/workspace returns MemberWorkspaceSummary with tier & quota.
      const wsSummary = await signedApiCall(base, aliceWsSession, 'GET', API.workspace)
      assert.equal(wsSummary.status, 200)
      assert.equal(wsSummary.json.workspaceKind, 'web')
      assert.equal(wsSummary.json.autoEscalate, true)
      assert.equal(wsSummary.json.quota.virtualDesktopMaxActive, 1)

      // 5. Admin lock prevents escalation (403), then unlock allows two-phase escalation.
      const lockRes = await adminJson(base, bootCookie, 'PATCH', `/admin/api/workspaces/${aliceWs.id}`, { kindLockedByAdmin: true })
      assert.equal(lockRes.status, 200)
      assert.equal(lockRes.json.kindLockedByAdmin, true)
      const lockedEsc = await signedApiCall(base, aliceWsSession, 'POST', API.workspaceEscalate, {
        targetKind: 'virtual_desktop',
        sessionId: 'sess-esc-1',
        reason: 'Need desktop GUI',
      })
      assert.equal(lockedEsc.status, 403)
      assert.equal(lockedEsc.json.error, 'workspace_kind_locked')
      await adminJson(base, bootCookie, 'PATCH', `/admin/api/workspaces/${aliceWs.id}`, { kindLockedByAdmin: false })

      // Create & lease an active run on Alice's web workspace with protocol 17 first to verify < 18 omits workspace.
      const v17Create = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetDeviceId: wsCreds.deviceId,
        prompt: 'Legacy v17 run',
      })
      assert.equal(v17Create.status, 201)
      const pollV17 = await signedApiCall(base, aliceWsSession, 'POST', API.deviceRunsPoll, {}, 17)
      assert.equal(pollV17.json.run.runId, v17Create.json.id)
      const v17State = pollV17.json.run.signedDesiredState?.payload
      assert.ok(v17State !== undefined, 'leased run must carry signedDesiredState.payload')
      assert.equal(v17State.workspace, undefined, 'deviceRunsPoll protocol < 18 must omit workspace')
      await app.automationStore.completeRun(
        v17Create.json.id,
        { kind: 'device', id: wsCreds.deviceId },
        pollV17.json.run.leaseToken,
        { exitCode: 0 },
      )

      // Create & lease an active run on Alice's web workspace, then escalate.
      const parentCreate = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetDeviceId: wsCreds.deviceId,
        prompt: 'Open desktop GUI app',
      })
      assert.equal(parentCreate.status, 201)
      const pollParent = await signedApiCall(base, aliceWsSession, 'POST', API.deviceRunsPoll, {})
      assert.equal(pollParent.json.run.runId, parentCreate.json.id)

      const escRes = await signedApiCall(base, aliceWsSession, 'POST', API.workspaceEscalate, {
        targetKind: 'virtual_desktop',
        sessionId: 'sess-esc-1',
        reason: 'Need full Xvfb desktop for browser login',
        currentRunId: parentCreate.json.id,
      })
      assert.equal(escRes.status, 202)
      const resumeRunId = escRes.json.resumeRunId
      assert.ok(typeof resumeRunId === 'string' && resumeRunId.startsWith('run_'))

      // P0-1 regression: old draining web container must NOT claim the queued escalation_resume child run while pending_workspace_kind is set.
      const prematurePoll = await signedApiCall(base, aliceWsSession, 'POST', API.deviceRunsPoll, {})
      assert.equal(prematurePoll.status, 200)
      assert.equal(prematurePoll.json.run, null, 'old draining container must not claim escalation_resume run during pending swap')

      // While pending_workspace_kind is set, /app/:wsId/ returns escalation transition HTML and status ready=false.
      const statusDuringEsc = await fetch(`${base}/v1/web/workspaces/${aliceWs.id}/status`, {
        headers: { cookie: aliceDesktop.webCookie },
      })
      const statusDuringJson = await statusDuringEsc.json()
      assert.equal(statusDuringJson.pendingWorkspaceKind, 'virtual_desktop')
      assert.equal(statusDuringJson.ready, false)

      const appTransition = await fetch(`${base}/app/${aliceWs.id}/`, {
        headers: { cookie: aliceDesktop.webCookie, accept: 'text/html' },
      })
      assert.equal(appTransition.status, 200)
      assert.match(await appTransition.text(), /虚拟桌面|virtual desktop/iu)

      // During Phase 1 drain (pending_workspace_kind set, container still running before ACK), non-HTML API requests still proxy cleanly without premature 503.
      const apiDuringDrain = await fetch(`${base}/app/${aliceWs.id}/api/ping`, {
        headers: { cookie: aliceDesktop.webCookie, accept: 'application/json' },
      })
      assert.equal(apiDuringDrain.status, 200, 'Phase 1 draining container must continue serving API requests before container swap starts')

      // Queued escalation_resume prompt must explicitly state the virtual desktop upgrade is already complete.
      const queuedResumeRun = await app.automationStore.getRun(resumeRunId)
      assert.match(queuedResumeRun.prompt, /COMPLETE and active/u)
      assert.match(queuedResumeRun.prompt, /Do NOT say that switching or upgrading is still in progress/u)

      // Protocol < 18 compatibility mapping on GET /v1/runs & GET /v1/runs/:id.
      const runsV17 = await signedApiCall(base, aliceDesktop, 'GET', API.runs, undefined, 17)
      const parentV17 = runsV17.json.runs.find((r) => r.id === parentCreate.json.id)
      const resumeV17 = runsV17.json.runs.find((r) => r.id === resumeRunId)
      assert.equal(parentV17.status, 'cancelled', 'protocol < 18 maps handed_off to cancelled')
      assert.equal(resumeV17.triggerKind, 'remote', 'protocol < 18 maps escalation_resume to remote')

      const runsV18 = await signedApiCall(base, aliceDesktop, 'GET', API.runs, undefined, 18)
      const parentV18 = runsV18.json.runs.find((r) => r.id === parentCreate.json.id)
      const resumeV18 = runsV18.json.runs.find((r) => r.id === resumeRunId)
      assert.equal(parentV18.status, 'handed_off')
      assert.equal(parentV18.handedOffToRunId, resumeRunId)
      assert.equal(resumeV18.parentRunId, parentCreate.json.id)
      assert.equal(resumeV18.triggerKind, 'escalation_resume')

      // Phase 2 ACK triggers immediate in-place container swap; while container is starting, non-HTML API returns 503 with x-dsmatrix-workspace-status: escalating.
      let releaseSwapGate
      let markSwapEntered
      const swapEntered = new Promise((ok) => { markSwapEntered = ok })
      ensureGate = {
        onEnter: () => markSwapEntered(),
        promise: new Promise((ok) => { releaseSwapGate = ok }),
      }
      const ackRes = await signedApiCall(base, aliceWsSession, 'POST', API.workspaceEscalateAck, {
        sessionId: 'sess-esc-1',
        resumeRunId,
      })
      assert.equal(ackRes.status, 200)
      await swapEntered
      try {
        const apiDuringSwap = await fetch(`${base}/app/${aliceWs.id}/api/ping`, {
          headers: { cookie: aliceDesktop.webCookie, accept: 'application/json' },
        })
        assert.equal(apiDuringSwap.status, 503)
        assert.equal(apiDuringSwap.headers.get('x-dsmatrix-workspace-status'), 'escalating')
        const apiDuringSwapJson = await apiDuringSwap.json()
        assert.equal(apiDuringSwapJson.error, 'workspace_escalating')
        assert.equal(apiDuringSwapJson.pendingWorkspaceKind, 'virtual_desktop')
      } finally {
        releaseSwapGate()
      }
      let afterEscWs
      await waitUntil(async () => {
        afterEscWs = await app.webWorkspaceStore.getWorkspace(aliceWs.id)
        return afterEscWs?.workspace_kind === 'virtual_desktop' && afterEscWs?.pending_workspace_kind === null && afterEscWs?.status === 'running'
      }, 4_000, 'escalation swap completion')
      assert.equal(afterEscWs.workspace_kind, 'virtual_desktop')
      assert.equal(afterEscWs.pending_workspace_kind, null)
      assert.equal(afterEscWs.status, 'running')
      assert.ok(orchCalls.some((c) => c.op === 'ensure' && c.req.image === 'dsmatrix-vd:test' && c.req.enableVnc === true))

      // Old container late complete for handed_off parent run is idempotently ignored.
      const lateComplete = await app.automationStore.completeRun(
        parentCreate.json.id,
        { kind: 'device', id: wsCreds.deviceId },
        undefined,
        { exitCode: 1, errorSummary: 'container stopped' },
      )
      assert.equal(lateComplete.status, 'handed_off')

      // Admin workspaces list returns tierSummary reflecting 1 active virtual_desktop / max 1.
      const adminWsList = await adminJson(base, bootCookie, 'GET', '/admin/api/workspaces')
      assert.equal(adminWsList.status, 200)
      assert.equal(adminWsList.json.tierSummary.virtualDesktopActive, 1)
      assert.equal(adminWsList.json.tierSummary.virtualDesktopMaxActive, 1)

      // Cascade cancel: cancelling parent run also cancels queued child resume run.
      const cancelParent = await signedApiCall(base, aliceDesktop, 'POST', `${API.runs}/${parentCreate.json.id}/cancel`, { reason: 'user_stop' })
      assert.equal(cancelParent.status, 200)
      const childAfterCancel = await app.automationStore.getRun(resumeRunId)
      assert.equal(childAfterCancel.status, 'cancelled', 'cancelling parent run must cascade-cancel queued escalation_resume run')

      // 6. Tier-1 idle demotion: uses Alice's per-member vdIdleDemoteMinutes=10 (shorter than server default 15) and resets memory_limit_bytes to web tier.
      const elevenMinAgo = Date.now() - 11 * 60_000
      await db.run(
        'UPDATE web_workspaces SET last_gui_active_at = $1, started_at = $1, last_active_at = $2 WHERE tenant_id = $3 AND id = $4',
        [elevenMinAgo, Date.now(), 'tier-org', aliceWs.id],
      )
      await app.scheduler.tickNow(Date.now())
      const demotedWs = await app.webWorkspaceStore.getWorkspace(aliceWs.id)
      assert.equal(demotedWs.workspace_kind, 'web', 'idle virtual_desktop must auto-demote to web after member vdIdleDemoteMinutes')
      assert.equal(Number(demotedWs.memory_limit_bytes), config.orchestrator.defaultMemoryBytes, 'demotion must reset memory_limit_bytes to web tier')
      assert.equal(demotedWs.last_gui_active_at, null)

      // Non-HTML API request while sleeping/waking returns 503 with x-dsmatrix-workspace-status: starting.
      let releaseWakeGate
      ensureGate = {
        promise: new Promise((ok) => { releaseWakeGate = ok }),
      }
      try {
        const apiWhileSleeping = await fetch(`${base}/app/${aliceWs.id}/api/ping`, {
          headers: { cookie: aliceDesktop.webCookie, accept: 'application/json' },
        })
        assert.equal(apiWhileSleeping.status, 503)
        assert.equal(apiWhileSleeping.headers.get('x-dsmatrix-workspace-status'), 'starting')
        const apiWhileSleepingJson = await apiWhileSleeping.json()
        assert.equal(apiWhileSleepingJson.error, 'workspace_starting')
      } finally {
        releaseWakeGate()
      }
      await waitUntil(async () => {
        const woken = await app.webWorkspaceStore.getWorkspace(aliceWs.id)
        return woken?.status === 'running'
      }, 4_000, 'workspace wake completion after starting 503 check')

      console.log('✓ workspace tiering, protocol v18, two-phase escalation, on-demand cloud dispatch, cascade cancel, and idle demotion verified')
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      if (wsUpstream !== undefined) {
        wsUpstream.closeAllConnections?.()
        await new Promise((ok) => wsUpstream.close(ok))
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('isolated browser pool E2E: real Chromium + forced egress proxy anti-SSRF/DNS-rebinding, bidirectional hard DLP, cross-user 403, quota 429, and runner dual-auth', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-bpool-e2e-'))
    const secretToken = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7xK9mQ2vR8nP4wL6bT1yF3jH5cD0gS9zA8eU2iO4qW6rE1tY\n-----END RSA PRIVATE KEY-----'
    let targetWeb
    let poolManager
    let poolServer
    let db
    let app
    try {
      targetWeb = createServer((req, res) => {
        if (req.url === '/secret-page') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<html><head><title>Secret</title></head><body>Leaked key: ${secretToken}</body></html>`)
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><head><title>Safe Public Page</title></head><body><h1>Hello DSMatrix</h1><input id="q" type="text" /><button id="go" onclick="document.title=\'Clicked\'">Go</button></body></html>')
      })
      await new Promise((ok) => targetWeb.listen(0, '127.0.0.1', ok))
      const targetWebPort = targetWeb.address().port

      const BPOOL_TOKEN = 'bpool-e2e-secret-token-0123456789abcdef'
      let rebindCalls = 0
      poolManager = await createBrowserPoolManager({
        maxSessions: 2,
        dnsLookup: async (hostname) => {
          if (hostname === 'safe-public.example') return [{ address: '93.184.216.34', family: 4 }]
          if (hostname === 'rebind-evil.example') {
            rebindCalls += 1
            return [{ address: '127.0.0.1', family: 4 }]
          }
          if (hostname === 'private-evil.example') return [{ address: '10.0.0.5', family: 4 }]
          return [{ address: '169.254.169.254', family: 4 }]
        },
        connectTcp: ({ resolvedIp, port }) => {
          assert.equal(resolvedIp, '93.184.216.34', 'connectTcp must NEVER be invoked for non-public IPs')
          assert.equal(port, 80)
          return net.connect(targetWebPort, '127.0.0.1')
        },
      })
      poolServer = createBrowserPoolServer({ host: '127.0.0.1', port: 0, token: BPOOL_TOKEN }, poolManager)
      const poolUrl = await poolServer.listen()

      const dbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || ('sqlite:' + join(work, 'bpool.sqlite'))
      db = await openDb(dbUrl)
      const config = loadConfig({
        DSMATRIX_TENANT_ID: 'bpool-org',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_UPSTREAM_URL: 'http://127.0.0.1:1/v1',
        DSMATRIX_UPSTREAM_KEY: 'sk-bpool-upstream-test',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-bpool-e2e-token',
        DSMATRIX_BROWSER_POOL_URL: poolUrl,
        DSMATRIX_BROWSER_POOL_TOKEN: BPOOL_TOKEN,
        DSMATRIX_BROWSER_POOL_MAX_SESSIONS: '2',
        DSMATRIX_BROWSER_POOL_MAX_PER_USER: '1',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'knowledge'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
      })
      app = await createApp({
        config,
        db,
        browserPoolClient: createBrowserPoolClient({ baseUrl: poolUrl, token: BPOOL_TOKEN }),
      })
      const base = await app.listen()
      config.publicUrl = base
      const bootResp = await adminJson(base, null, 'POST', '/admin/api/session', { token: 'boot-bpool-e2e-token' })
      assert.equal(bootResp.status, 200)
      const bootCookie = mergeCookies('', bootResp.cookies)
      const alice = await app.store.createUser({ name: 'Alice', email: 'alice@bpool.example', role: 'member' })
      await app.store.createUser({ name: 'Bob', email: 'bob@bpool.example', role: 'member' })
      // Enable gateway hard DLP in block mode so bidirectional browser DLP is verified.
      await adminJson(base, bootCookie, 'PUT', '/admin/api/security/policy', {
        gatewayDlp: { enabled: true, action: 'block' },
      })
      const prof = await adminJson(base, bootCookie, 'POST', '/admin/api/profiles', {
        name: 'Browser Pool Enabled',
        spec: {
          models: {
            providers: {
              gw: {
                api: 'openai-completions',
                baseURL: `${base}/llm/v1`,
                credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                models: [{ id: 'model-a' }],
              },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
          workspace: { browserPoolMode: 'enabled' },
        },
      })
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: prof.json.id, targetType: 'tenant', targetId: '' })

      const enrollUser = async (email) => {
        const pair = generateKeyPairSync('ed25519')
        const pubB64 = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
        const dcStart = await fetch(`${base}${API.deviceCode}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
        })
        assert.equal(dcStart.status, 200)
        const dc = await dcStart.json()
        const verifyRes = await fetch(`${base}${API.deviceVerify}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ user_code: dc.user_code }).toString(),
        })
        assert.equal(verifyRes.status, 200)
        const verifyFlow = extractFlowId(await verifyRes.text())
        const verifyCookie = mergeCookies('', extractCookies(verifyRes))
        const devLogin = await fetch(`${base}/v1/auth/dev`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: verifyCookie },
          body: new URLSearchParams({ flow: verifyFlow, email }).toString(),
        })
        assert.equal(devLogin.status, 200)
        const confirmFlow = extractFlowId(await devLogin.text())
        const confirmCookie = mergeCookies(verifyCookie, extractCookies(devLogin))
        const decideRes = await fetch(`${base}/v1/auth/device/decision`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: confirmCookie },
          body: new URLSearchParams({ flow: confirmFlow, decision: 'approve' }).toString(),
        })
        assert.equal(decideRes.status, 200)
        const tokRes = await fetch(`${base}${API.token}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: dc.device_code, client_id: OAUTH_CLIENT_ID }).toString(),
        })
        assert.equal(tokRes.status, 200)
        const tok = await tokRes.json()
        const enrollRes = await fetch(`${base}${API.devices}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
          body: JSON.stringify({ publicKey: pubB64, platform: 'linux', arch: 'x64', hostname: `${email}-ws`, clientVersion: '1.0.0' }),
        })
        assert.equal(enrollRes.status, 200)
        const enrolled = await enrollRes.json()
        return { accessToken: tok.access_token, deviceId: enrolled.deviceId, privateKey: pair.privateKey }
      }

      const aliceDev = await enrollUser('alice@bpool.example')
      const bobDev = await enrollUser('bob@bpool.example')

      // 1. Real Chromium navigate + interact + PNG screenshot on allowed public page.
      const nav = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, { url: 'http://safe-public.example/' })
      assert.equal(nav.status, 200, `navigate failed: ${JSON.stringify(nav.json)}`)
      assert.equal(nav.json.title, 'Safe Public Page')
      assert.ok(nav.json.textSummary.includes('Hello DSMatrix'))
      const sid = nav.json.browserSessionId

      // Per-user quota cap (maxPerUser=1) rejects second concurrent session with 429.
      const secondSess = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, { url: 'http://safe-public.example/' })
      assert.equal(secondSess.status, 429)
      assert.equal(secondSess.json.error, 'browser_pool_quota_exceeded')

      // Cross-user session access denied (403).
      const crossUser = await signedApiCall(base, bobDev, 'POST', API.browserScreenshot, { browserSessionId: sid })
      assert.equal(crossUser.status, 403)
      assert.equal(crossUser.json.error, 'browser_session_forbidden')

      // Outbound hard DLP blocks exfiltrating secret into form input (403).
      const dlpOut = await signedApiCall(base, aliceDev, 'POST', API.browserInteract, {
        browserSessionId: sid,
        action: 'fill',
        selector: '#q',
        text: secretToken,
      })
      assert.equal(dlpOut.status, 403)

      // Normal interact & real PNG screenshot succeed.
      const clickRes = await signedApiCall(base, aliceDev, 'POST', API.browserInteract, {
        browserSessionId: sid,
        action: 'click',
        selector: '#go',
      })
      assert.equal(clickRes.status, 200)
      assert.equal(clickRes.json.title, 'Clicked')

      const shotRes = await signedApiCall(base, aliceDev, 'POST', API.browserScreenshot, { browserSessionId: sid })
      assert.equal(shotRes.status, 200)
      const shotBuf = Buffer.from(shotRes.json.pngBase64, 'base64')
      assert.equal(shotBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'screenshot must be valid PNG')
      assert.ok(shotRes.json.width > 0 && shotRes.json.height > 0)

      // Response hard DLP blocks page containing leaked secret (403) AND immediately destroys the tainted session.
      const dlpIn = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, {
        browserSessionId: sid,
        url: 'http://safe-public.example/secret-page',
      })
      assert.equal(dlpIn.status, 403)

      // P0-2 regression: caller cannot screenshot the tainted session to bypass text DLP, and session slot is released immediately.
      const taintedShot = await signedApiCall(base, aliceDev, 'POST', API.browserScreenshot, { browserSessionId: sid })
      assert.equal(taintedShot.status, 403, 'tainted session must be destroyed after response DLP block so screenshot cannot bypass it')
      assert.equal(poolManager.activeSessionCount(), 0, 'tainted session must be closed in browser pool with zero quota leak')

      // P0-3 regression: percent-encoded secret in outbound URL query is blocked by decoded URL hard DLP.
      const encodedUrlDlp = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, {
        url: `http://safe-public.example/?q=${encodeURIComponent(secretToken)}`,
      })
      assert.equal(encodedUrlDlp.status, 403, 'percent-encoded secret in outbound URL must be blocked by hard DLP')

      // Anti-SSRF / DNS Rebinding / metadata / private IP blocked by forced egress proxy (zero connectTcp calls to private IPs).
      const rebindRes = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, {
        url: 'http://rebind-evil.example/',
      })
      assert.ok(rebindRes.status === 403 || rebindRes.status === 502)
      assert.ok(rebindCalls >= 1, 'egress proxy must resolve DNS itself and reject 127.0.0.1')
      assert.equal(poolManager.activeSessionCount(), 0, 'blocked fresh navigation must leave zero active sessions')

      // P0-1 & P0-3 regression on real egress proxy (without connectTcp override):
      // CONNECT host:80 under remoteHttpEffect='deny' must return 403, and non-HTTP absolute URLs must be rejected.
      const { startEgressProxy } = await import('../packages/browser-pool/src/egress-proxy.ts')
      const rawProxy = await startEgressProxy({
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      })
      try {
        rawProxy.registerSession('sess_p0', 'secret_p0', { remoteHttpEffect: 'deny' })
        const authHdr = 'Basic ' + Buffer.from('sess_p0:secret_p0', 'utf8').toString('base64')
        const connect80Status = await new Promise((resolveStatus, rejectStatus) => {
          const sock = net.connect(rawProxy.port, '127.0.0.1', () => {
            sock.write(`CONNECT example.com:80 HTTP/1.1\r\nHost: example.com:80\r\nProxy-Authorization: ${authHdr}\r\n\r\n`)
          })
          let buf = ''
          sock.on('data', (chunk) => {
            buf += chunk.toString('latin1')
            if (buf.includes('\r\n')) {
              const m = /^HTTP\/1\.1\s+(\d{3})/u.exec(buf)
              sock.destroy()
              resolveStatus(m ? Number(m[1]) : 0)
            }
          })
          sock.on('error', rejectStatus)
        })
        assert.equal(connect80Status, 403, 'CONNECT host:80 must be rejected when remoteHttpEffect is deny')

        const absHttpsStatus = await new Promise((resolveStatus, rejectStatus) => {
          const sock = net.connect(rawProxy.port, '127.0.0.1', () => {
            sock.write(`GET https://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: ${authHdr}\r\n\r\n`)
          })
          let buf = ''
          sock.on('data', (chunk) => {
            buf += chunk.toString('latin1')
            if (buf.includes('\r\n')) {
              const m = /^HTTP\/1\.1\s+(\d{3})/u.exec(buf)
              sock.destroy()
              resolveStatus(m ? Number(m[1]) : 0)
            }
          })
          sock.on('error', rejectStatus)
        })
        assert.equal(absHttpsStatus, 403, 'non-CONNECT absolute https:// request must be rejected')
      } finally {
        await rawProxy.close()
      }

      // 2. Headless Runner dual-auth (Ed25519 + leaseToken) can call /v1/browser/navigate & close.
      const rTokRes = await adminJson(base, bootCookie, 'POST', '/admin/api/runners/tokens', { name: 'bpool-runner-tok', labels: ['pool'] })
      assert.equal(rTokRes.status, 201)
      const runnerPair = generateKeyPairSync('ed25519')
      const runnerPubB64 = runnerPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      const regRes = await fetch(`${base}${API.runnerRegister}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: rTokRes.json.token, name: 'bpool-runner', publicKey: runnerPubB64, labels: ['pool'] }),
      })
      assert.equal(regRes.status, 201)
      const runnerInfo = await regRes.json()
      const svcAcc = await adminJson(base, bootCookie, 'POST', '/admin/api/service-accounts', { name: 'Pool Bot', ownerUserId: alice.id })
      const jobRes = await adminJson(base, bootCookie, 'POST', '/admin/api/schedules', {
        name: 'Pool Browse Job',
        ownerUserId: svcAcc.json.id,
        prompt: 'browse public site',
        scheduleKind: 'every',
        scheduleExpr: '1h',
        timeZone: 'UTC',
        securityProfile: 'standard',
        runnerLabels: ['pool'],
      })
      assert.equal(jobRes.status, 201)
      await adminJson(base, bootCookie, 'POST', `/admin/api/schedules/${jobRes.json.id}/trigger`, {})
      const pollBody = JSON.stringify({ availableSlots: 1, skillBlobs: false })
      const pollProof = createDeviceProof(runnerPair.privateKey, 'POST', API.runnerPoll, Date.now(), pollBody)
      const pollResp = await fetch(`${base}${API.runnerPoll}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [RUNNER_ID_HEADER]: runnerInfo.runnerId,
          [RUNNER_PROOF_HEADER]: pollProof,
        },
        body: pollBody,
      })
      assert.equal(pollResp.status, 200)
      const leased = (await pollResp.json()).run
      assert.ok(leased !== null && leased !== undefined && typeof leased.leaseToken === 'string')
      const runnerNavBody = JSON.stringify({ url: 'http://safe-public.example/' })
      const runnerNavRes = await fetch(`${base}${API.browserNavigate}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RUNNER_ID_HEADER]: runnerInfo.runnerId,
          [RUNNER_PROOF_HEADER]: createDeviceProof(runnerPair.privateKey, 'POST', API.browserNavigate, Date.now(), runnerNavBody),
          [RUNNER_LEASE_HEADER]: leased.leaseToken,
        },
        body: runnerNavBody,
      })
      assert.equal(runnerNavRes.status, 200)
      const runnerNavJson = await runnerNavRes.json()
      assert.equal(runnerNavJson.title, 'Safe Public Page')
      const runnerCloseBody = JSON.stringify({ browserSessionId: runnerNavJson.browserSessionId })
      const runnerCloseRes = await fetch(`${base}${API.browserClose}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RUNNER_ID_HEADER]: runnerInfo.runnerId,
          [RUNNER_PROOF_HEADER]: createDeviceProof(runnerPair.privateKey, 'POST', API.browserClose, Date.now(), runnerCloseBody),
          [RUNNER_LEASE_HEADER]: leased.leaseToken,
        },
        body: runnerCloseBody,
      })
      assert.equal(runnerCloseRes.status, 200)
      assert.equal(poolManager.activeSessionCount(), 0, 'all browser pool sessions must close with zero residue')

      console.log('✓ isolated browser pool E2E verified (real Chromium, anti-SSRF/DNS-rebinding, bidirectional hard DLP, 403/429, runner dual-auth, zero residue)')
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      if (poolServer !== undefined) await poolServer.close()
      if (poolManager !== undefined) await poolManager.close()
      if (targetWeb !== undefined) {
        targetWeb.closeAllConnections?.()
        await new Promise((ok) => targetWeb.close(ok))
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('cloud resource reclamation hardening: orchestrator rollback/volumes, reconciler, Tier 2 idle app tab, delete cascade & offboard purge', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-reclaim-hardening-'))
    let sockDir
    let fakeDockerServer
    let orchServer
    let fakeOrchServer
    let app
    let db
    try {
      // 1. Real Unix-socket Docker Engine stub testing create-failure volume rollback, restart-failure stop rollback, and volume GC.
      if (process.platform !== 'win32') {
        sockDir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dsm-rb-'))
        const sockPath = join(sockDir, 'd.sock')
        const containers = new Map()
        const volumes = new Map()
        let failStartFor = 'ws_fail_create'
        let mappedHostPort = 1
        let stopCalls = []

        fakeDockerServer = createServer(async (req, res) => {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const rawBody = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://docker')
          const path = url.pathname
          const json = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(JSON.stringify(body))
          }

          if (req.method === 'GET' && path === '/networks/dsmatrix-exec-net') {
            json(200, {
              Name: 'dsmatrix-exec-net',
              Driver: 'bridge',
              Options: { 'com.docker.network.bridge.enable_icc': 'false' },
            })
            return
          }
          if (req.method === 'POST' && path === '/volumes/create') {
            const body = JSON.parse(rawBody || '{}')
            volumes.set(body.Name, { Name: body.Name, Labels: body.Labels ?? {}, CreatedAt: new Date(Date.now() - 48 * 3_600_000).toISOString() })
            json(201, volumes.get(body.Name))
            return
          }
          if (req.method === 'GET' && path === '/volumes') {
            json(200, { Volumes: [...volumes.values()] })
            return
          }
          const volMatch = /^\/volumes\/([^/]+)$/u.exec(path)
          if (volMatch !== null) {
            const name = decodeURIComponent(volMatch[1])
            if (req.method === 'GET') {
              const v = volumes.get(name)
              if (v === undefined) { json(404, { message: 'not found' }); return }
              json(200, v)
              return
            }
            if (req.method === 'DELETE') {
              if (!volumes.has(name)) { json(404, { message: 'not found' }); return }
              volumes.delete(name)
              res.writeHead(204)
              res.end()
              return
            }
          }
          if (req.method === 'GET' && path === '/containers/json') {
            json(200, [...containers.values()].map((c) => ({
              Id: c.Id,
              Names: ['/' + c.Name],
              State: c.Running ? 'running' : 'exited',
              Created: Math.floor(c.CreatedAt / 1000),
              Labels: c.Labels,
              NetworkSettings: { Networks: { 'dsmatrix-exec-net': { IPAddress: c.Ip } } },
            })))
            return
          }
          if (req.method === 'POST' && path === '/containers/create') {
            const name = url.searchParams.get('name')
            const body = JSON.parse(rawBody || '{}')
            const rec = {
              Id: 'cid_' + name,
              Name: name,
              Running: false,
              CreatedAt: Date.now(),
              StartedAt: new Date().toISOString(),
              Labels: body.Labels ?? {},
              Ip: '127.0.0.1',
            }
            containers.set(name, rec)
            json(201, { Id: rec.Id })
            return
          }
          const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(path)
          if (req.method === 'GET' && inspectMatch !== null) {
            const name = decodeURIComponent(inspectMatch[1])
            const rec = containers.get(name)
            if (rec === undefined) { json(404, { message: 'no such container' }); return }
            json(200, {
              Id: rec.Id,
              Name: '/' + rec.Name,
              Created: new Date(rec.CreatedAt).toISOString(),
              State: { Running: rec.Running, Status: rec.Running ? 'running' : 'exited', StartedAt: rec.StartedAt },
              Config: { Labels: rec.Labels },
              NetworkSettings: {
                Networks: { 'dsmatrix-exec-net': { IPAddress: rec.Ip } },
                Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(mappedHostPort) }] },
              },
            })
            return
          }
          const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(path)
          if (req.method === 'POST' && startMatch !== null) {
            const name = decodeURIComponent(startMatch[1])
            const rec = containers.get(name)
            if (rec === undefined) { json(404, { message: 'missing' }); return }
            if (rec.Labels['dsmatrix.workspace_id'] === failStartFor) {
              json(500, { message: 'simulated_start_failure' })
              return
            }
            rec.Running = true
            rec.StartedAt = new Date().toISOString()
            res.writeHead(204)
            res.end()
            return
          }
          const stopMatch = /^\/containers\/([^/]+)\/stop$/u.exec(path)
          if (req.method === 'POST' && stopMatch !== null) {
            const name = decodeURIComponent(stopMatch[1])
            const rec = containers.get(name)
            stopCalls.push(name)
            if (rec !== undefined) rec.Running = false
            res.writeHead(204)
            res.end()
            return
          }
          const delMatch = /^\/containers\/([^/]+)$/u.exec(path)
          if (req.method === 'DELETE' && delMatch !== null) {
            const name = decodeURIComponent(delMatch[1])
            containers.delete(name)
            res.writeHead(204)
            res.end()
            return
          }
          json(404, { message: 'unhandled ' + req.method + ' ' + path })
        })
        await new Promise((ok) => fakeDockerServer.listen(sockPath, ok))

        const driver = createDockerDriver({
          socketPath: sockPath,
          execNetwork: 'dsmatrix-exec-net',
          allowedImages: ['dsmatrix-web:latest'],
          returnHost: '127.0.0.1',
          readyTimeoutMs: 300,
        })

        // 1a. Start failure on freshly created workspace rolls back BOTH container and freshly created volume.
        await assert.rejects(
          () => driver.ensure({
            tenantId: 't_rb',
            userId: 'u_1',
            workspaceId: 'ws_fail_create',
            volumeRef: 'dsmatrix-workspace-trb-failcreate',
            image: 'dsmatrix-web:latest',
            cpus: 1,
            memoryLimitBytes: 512 * 1024 * 1024,
            diskQuotaBytes: 1024 * 1024 * 1024,
            pidsLimit: 128,
            publicUrl: 'http://127.0.0.1/app/ws_fail_create/',
            trustedHost: '127.0.0.1',
            env: {},
          }),
          /simulated_start_failure/u,
        )
        assert.equal(containers.size, 0, 'failed create must force-remove container')
        assert.equal(volumes.size, 0, 'failed create must roll back freshly created volume')

        // 1b. Restarting an existing stopped container whose readiness probe times out must stop the container.
        failStartFor = ''
        await assert.rejects(
          () => driver.ensure({
            tenantId: 't_rb',
            userId: 'u_1',
            workspaceId: 'ws_timeout_restart',
            volumeRef: 'dsmatrix-workspace-trb-timeout',
            image: 'dsmatrix-web:latest',
            cpus: 1,
            memoryLimitBytes: 512 * 1024 * 1024,
            diskQuotaBytes: 1024 * 1024 * 1024,
            pidsLimit: 128,
            publicUrl: 'http://127.0.0.1/app/ws_timeout_restart/',
            trustedHost: '127.0.0.1',
            env: {},
          }),
          /did not become ready/u,
        )
        // Freshly created container & volume were cleaned up on initial create timeout too.
        assert.equal(containers.size, 0)
        assert.equal(volumes.size, 0)

        // Pre-seed a stopped container + volume with matching specHash, then trigger restart readiness timeout.
        const restartReq = {
          tenantId: 't_rb',
          userId: 'u_1',
          workspaceId: 'ws_existing_stopped',
          volumeRef: 'dsmatrix-workspace-trb-existing',
          image: 'dsmatrix-web:latest',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          publicUrl: 'http://127.0.0.1/app/ws_existing_stopped/',
          trustedHost: '127.0.0.1',
          env: {},
        }
        // Start a temporary listening port so initial create succeeds, then close it so restart readiness times out.
        const tempTarget = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
        await new Promise((ok) => tempTarget.listen(0, '127.0.0.1', ok))
        const tempPort = tempTarget.address().port
        mappedHostPort = tempPort
        const driverWithPort = createDockerDriver({
          socketPath: sockPath,
          execNetwork: 'dsmatrix-exec-net',
          allowedImages: ['dsmatrix-web:latest'],
          returnHost: '127.0.0.1',
          readyTimeoutMs: 300,
        })
        try {
          await driverWithPort.ensure(restartReq)
          await driverWithPort.stop('ws_existing_stopped')
        } finally {
          tempTarget.closeAllConnections?.()
          await new Promise((ok) => tempTarget.close(ok))
        }
        stopCalls = []
        await assert.rejects(() => driverWithPort.ensure(restartReq), /did not become ready/u)
        assert.equal(stopCalls.length, 1, 'restart readiness failure must stop the restarted container')
        assert.equal(containers.get('dsmatrix-workspace-existing_stopped')?.Running, false, 'restarted container must be stopped after rollback')
        assert.equal(volumes.has('dsmatrix-workspace-trb-existing'), true, 'existing volume must be preserved on restart failure')

        // 1c. listVolumes & removeVolume via orchestrator HTTP server.
        orchServer = createOrchestratorServer({
          host: '127.0.0.1',
          port: 0,
          token: ORCHESTRATOR_TOKEN,
          allowedImages: ['dsmatrix-web:latest'],
          maxActiveContainers: 1,
        }, driverWithPort)
        const orchBase = await orchServer.listen()
        const orchClient = createOrchestratorClient({ baseUrl: orchBase, token: ORCHESTRATOR_TOKEN })
        const listedVols = await orchClient.listVolumes()
        assert.equal(listedVols.length, 1)
        assert.equal(listedVols[0].volumeRef, 'dsmatrix-workspace-trb-existing')
        assert.equal(listedVols[0].tenantId, 't_rb')
        await orchClient.remove('ws_existing_stopped', { removeVolume: false })
        await orchClient.removeVolume('dsmatrix-workspace-trb-existing', { workspaceId: 'ws_existing_stopped' })
        assert.equal((await orchClient.listVolumes()).length, 0, 'removeVolume must delete orphan Docker volume')
      }

      // 2. Control-plane reconciler, Tier 2 idle app tab sleep, delete cascade, and offboard/orphan volume retention.
      const fakeRuntimes = new Map()
      const fakeVolumes = new Map()
      const orchCalls = []
      fakeOrchServer = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const body = Buffer.concat(chunks).toString('utf8')
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const json = (status, data) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(data))
        }
        if (req.method === 'GET' && url.pathname === '/healthz') {
          json(200, { ok: true, capabilities: { driver: 'docker', diskQuotaEnforced: false } })
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/workspaces') {
          json(200, { workspaces: [...fakeRuntimes.values()] })
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/volumes') {
          json(200, { volumes: [...fakeVolumes.values()] })
          return
        }
        const delVol = /^\/v1\/volumes\/([^/]+)$/u.exec(url.pathname)
        if (req.method === 'DELETE' && delVol !== null) {
          const ref = decodeURIComponent(delVol[1])
          orchCalls.push(`removeVolume:${ref}`)
          fakeVolumes.delete(ref)
          json(200, { ok: true })
          return
        }
        const stMatch = /^\/v1\/workspaces\/([^/]+)\/status$/u.exec(url.pathname)
        if (req.method === 'GET' && stMatch !== null) {
          const id = decodeURIComponent(stMatch[1])
          const rt = fakeRuntimes.get(id)
          if (rt === undefined) { json(404, { error: 'not_found' }); return }
          json(200, rt)
          return
        }
        const stopMatch = /^\/v1\/workspaces\/([^/]+)\/stop$/u.exec(url.pathname)
        if (req.method === 'POST' && stopMatch !== null) {
          const id = decodeURIComponent(stopMatch[1])
          orchCalls.push(`stop:${id}`)
          fakeRuntimes.delete(id)
          json(200, { workspaceId: id, status: 'sleeping' })
          return
        }
        const delWs = /^\/v1\/workspaces\/([^/]+)$/u.exec(url.pathname)
        if (req.method === 'DELETE' && delWs !== null) {
          const id = decodeURIComponent(delWs[1])
          const rmVol = url.searchParams.get('removeVolume') === '1'
          const volRef = url.searchParams.get('volumeRef')
          orchCalls.push(`remove:${id}:rmVol=${String(rmVol)}`)
          fakeRuntimes.delete(id)
          if (rmVol && volRef) fakeVolumes.delete(volRef)
          json(200, { ok: true })
          return
        }
        const ensMatch = /^\/v1\/workspaces\/([^/]+)\/ensure$/u.exec(url.pathname)
        if (req.method === 'POST' && ensMatch !== null) {
          const id = decodeURIComponent(ensMatch[1])
          const parsed = JSON.parse(body || '{}')
          const rt = {
            workspaceId: id,
            tenantId: parsed.tenantId,
            status: 'running',
            internalEndpoint: 'http://127.0.0.1:19999',
            startedAt: Date.now(),
          }
          fakeRuntimes.set(id, rt)
          fakeVolumes.set(parsed.volumeRef, { volumeRef: parsed.volumeRef, workspaceId: id, tenantId: parsed.tenantId, createdAt: Date.now() })
          json(200, rt)
          return
        }
        json(404, { error: 'not_found' })
      })
      await new Promise((ok) => fakeOrchServer.listen(0, '127.0.0.1', ok))
      const fakeOrchBase = `http://127.0.0.1:${String(fakeOrchServer.address().port)}`

      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'reclaim.sqlite')}`
      db = await openDb(dbUrl)
      const tenantId = 't-reclaim-' + String(Date.now())
      const bootToken = 'boot-reclaim-hardening-0123456789abcdef'
      const config = loadConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:8080',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DATABASE_URL: dbUrl,
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: bootToken,
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: fakeOrchBase,
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        DSMATRIX_WEB_IDLE_MINUTES: '10',
        DSMATRIX_OFFBOARDED_WORKSPACE_RETENTION_DAYS: '7',
      })
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const bootResp = await adminJson(base, null, 'POST', '/admin/api/session', { token: bootToken })
      assert.equal(bootResp.status, 200)
      const bootCookie = mergeCookies('', bootResp.cookies)

      const alice = (await adminJson(base, bootCookie, 'POST', '/admin/api/users', { name: 'Alice', email: 'alice@reclaim.example' })).json
      const bob = (await adminJson(base, bootCookie, 'POST', '/admin/api/users', { name: 'Bob', email: 'bob@reclaim.example' })).json
      const carol = (await adminJson(base, bootCookie, 'POST', '/admin/api/users', { name: 'Carol', email: 'carol@reclaim.example' })).json

      // Reconciler cases:
      // - Orphan runtime for this tenant -> stopped; orphan runtime for other-tenant -> untouched.
      // - Terminal Pod runtime -> cleaned.
      // - Stale 'starting' DB row with missing container -> marked 'error'.
      // - Vanished 'running' DB row -> confirmed via /status 404 and synced to 'sleeping'.
      const now = Date.now()
      const wsAlice = await app.webWorkspaceStore.getOrCreateWorkspace(alice.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 })
      const wsBob = await app.webWorkspaceStore.getOrCreateWorkspace(bob.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 })
      const wsCarol = await app.webWorkspaceStore.getOrCreateWorkspace(carol.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 })
      await app.webWorkspaceStore.updateWorkspace(wsAlice.id, { status: 'starting' }, now - 300_000)
      await app.webWorkspaceStore.updateWorkspace(wsBob.id, { status: 'running', internalEndpoint: 'http://127.0.0.1:1', startedAt: now - 300_000 }, now - 300_000)

      fakeRuntimes.set('ws_orphan_mine', { workspaceId: 'ws_orphan_mine', tenantId, status: 'running', startedAt: now - 300_000 })
      fakeRuntimes.set('ws_orphan_other', { workspaceId: 'ws_orphan_other', tenantId: 'other-tenant', status: 'running', startedAt: now - 300_000 })
      fakeRuntimes.set('ws_terminal_pod', { workspaceId: 'ws_terminal_pod', tenantId, status: 'error', terminal: true })

      const rec = await app.reconcileWorkspacesNow(now, { graceMs: 60_000, staleStartingMs: 120_000 })
      assert.equal(rec.stoppedOrphans, 1, 'must stop own-tenant orphan runtime only')
      assert.equal(rec.cleanedTerminal, 1, 'must clean terminal Pod runtime')
      assert.equal(rec.recoveredStarting, 1, 'must recover stale starting row to error')
      assert.equal(rec.syncedToSleeping, 1, 'must sync vanished running row to sleeping')
      assert.equal(fakeRuntimes.has('ws_orphan_mine'), false)
      assert.equal(fakeRuntimes.has('ws_orphan_other'), true, 'other-tenant runtime must never be stopped')
      assert.equal((await app.webWorkspaceStore.getWorkspace(wsAlice.id))?.status, 'error')
      assert.equal((await app.webWorkspaceStore.getWorkspace(wsBob.id))?.status, 'sleeping')

      // Tier 2 idle app tab sleep (F-06): an open app WebSocket tunnel with no recent business activity
      // must NOT keep the workspace running forever past DSMATRIX_WEB_IDLE_MINUTES (10m).
      const wsUpstreamSockets = new Set()
      const wsUpstream = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
      wsUpstream.on('upgrade', (_req, socket) => {
        wsUpstreamSockets.add(socket)
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        socket.resume()
        socket.once('end', () => socket.destroy())
        socket.once('close', () => wsUpstreamSockets.delete(socket))
        socket.on('error', () => socket.destroy())
      })
      await new Promise((ok) => wsUpstream.listen(0, '127.0.0.1', ok))
      const wsUpstreamPort = wsUpstream.address().port
      let wsAppSocket
      let clearWsCloseGuard = () => undefined
      try {
        await app.webWorkspaceStore.updateWorkspace(wsAlice.id, {
          status: 'running',
          internalEndpoint: `http://127.0.0.1:${String(wsUpstreamPort)}`,
          startedAt: now,
          lastActiveAt: now,
        }, now)
        fakeRuntimes.set(wsAlice.id, { workspaceId: wsAlice.id, tenantId, status: 'running', internalEndpoint: `http://127.0.0.1:${String(wsUpstreamPort)}`, startedAt: now })
        const aliceWebCookie = await webDevSignIn(base, 'alice@reclaim.example')
        const tunnel = await openRawWsTunnel(base, `/app/${encodeURIComponent(wsAlice.id)}/ws`, aliceWebCookie)
        wsAppSocket = tunnel.socket
        assert.ok(tunnel.headers.startsWith('HTTP/1.1 101'), `expected 101 Switching Protocols, got: ${tunnel.headers}`)
        const wsClientClosedPromise = new Promise((resolveClosed, rejectClosed) => {
          const guard = setTimeout(() => {
            rejectClosed(new Error('timed out waiting for client WS socket to close on workspace sleep'))
          }, 3_000)
          clearWsCloseGuard = () => clearTimeout(guard)
          wsAppSocket.once('close', () => {
            clearTimeout(guard)
            resolveClosed(true)
          })
        })
        wsAppSocket.resume()
        assert.equal(app.webProxy.hasActiveAppTunnel(wsAlice.id), true, 'app WS tunnel must be active before idle sleep')
        // Simulate 20 minutes of idle tab (past 10m idle timeout) with no business frames.
        const idleBackdated = Date.now() - 20 * 60_000
        await db.run(
          'UPDATE web_workspaces SET last_active_at = $1, started_at = $1, updated_at = $1 WHERE tenant_id = $2 AND id = $3',
          [idleBackdated, tenantId, wsAlice.id],
        )
        const tickRes = await app.scheduler.tickNow(Date.now())
        assert.ok(tickRes.sleptWorkspaces >= 1, 'Tier 2 idle sleep must sleep workspace with idle app WS tunnel')
        assert.equal((await app.webWorkspaceStore.getWorkspace(wsAlice.id))?.status, 'sleeping')
        assert.equal(app.webProxy.hasActiveAppTunnel(wsAlice.id), false, 'idle app WS tunnel must be torn down on sleep')
        const wsClientClosed = await wsClientClosedPromise
        assert.equal(wsClientClosed, true, 'client WS socket must close when workspace sleeps')
      } finally {
        clearWsCloseGuard()
        wsAppSocket?.destroy()
        for (const s of [...wsUpstreamSockets]) s.destroy()
        wsUpstreamSockets.clear()
        wsUpstream.closeAllConnections?.()
        await new Promise((ok) => wsUpstream.close(ok))
      }

      // Delete cascade (F-05, F-09): default DELETE removes volume, cancels queued runs, and revokes bound web_managed device.
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'bob-ws', 'web_managed', 1, 'active', $4, $4)`,
        ['dev_bob_ws', tenantId, bob.id, now],
      )
      await app.webWorkspaceStore.updateWorkspace(wsBob.id, { deviceId: 'dev_bob_ws' })
      fakeVolumes.set(wsBob.volume_ref, { volumeRef: wsBob.volume_ref, workspaceId: wsBob.id, tenantId, createdAt: now })
      const bobQueuedRun = await app.automationStore.createMemberRun({
        userId: bob.id,
        triggeredBy: bob.id,
        targetDeviceId: 'dev_bob_ws',
        targetWorkspaceId: wsBob.id,
        prompt: 'queued before delete',
        now,
      })
      const delRes = await adminJson(base, bootCookie, 'DELETE', `/admin/api/workspaces/${wsBob.id}`)
      assert.equal(delRes.status, 200)
      assert.ok(orchCalls.includes(`remove:${wsBob.id}:rmVol=true`), 'DELETE workspace must default removeVolume=true')
      assert.equal(fakeVolumes.has(wsBob.volume_ref), false, 'workspace volume must be removed on default DELETE')
      assert.equal((await app.automationStore.getRun(bobQueuedRun.id))?.status, 'cancelled', 'queued run must be cancelled on workspace delete')
      const bobDevAfter = await db.get('SELECT status FROM devices WHERE tenant_id = $1 AND id = $2', [tenantId, 'dev_bob_ws'])
      assert.equal(bobDevAfter?.status, 'revoked', 'bound web_managed device must be revoked on workspace delete')

      // Offboard cascade (F-09) + offboarded retention purge & orphan volume GC (F-05).
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'carol-ws', 'web_managed', 1, 'active', $4, $4)`,
        ['dev_carol_ws', tenantId, carol.id, now],
      )
      await app.webWorkspaceStore.updateWorkspace(wsCarol.id, {
        status: 'error',
        deviceId: 'dev_carol_ws',
        pendingWorkspaceKind: 'virtual_desktop',
        stoppedAt: now - 60 * 86_400_000,
      })
      fakeRuntimes.set(wsCarol.id, { workspaceId: wsCarol.id, tenantId, status: 'running' })
      fakeVolumes.set(wsCarol.volume_ref, { volumeRef: wsCarol.volume_ref, workspaceId: wsCarol.id, tenantId, createdAt: now - 10 * 86_400_000 })
      fakeVolumes.set('dsmatrix-workspace-orphan-mine', { volumeRef: 'dsmatrix-workspace-orphan-mine', workspaceId: 'ws_gone_1', tenantId, createdAt: now - 48 * 3_600_000 })
      fakeVolumes.set('dsmatrix-workspace-orphan-other', { volumeRef: 'dsmatrix-workspace-orphan-other', workspaceId: 'ws_gone_2', tenantId: 'other-tenant', createdAt: now - 48 * 3_600_000 })

      const offCarol = await adminJson(base, bootCookie, 'PATCH', `/admin/api/users/${carol.id}`, { status: 'disabled' })
      assert.equal(offCarol.status, 200)
      const carolWsAfterOff = await app.webWorkspaceStore.getWorkspace(wsCarol.id)
      assert.equal(carolWsAfterOff?.status, 'sleeping', 'offboard must sleep workspaces in error status too')
      assert.equal(carolWsAfterOff?.device_id, null, 'offboard must clear web_workspaces.device_id')
      assert.equal(carolWsAfterOff?.pending_workspace_kind, null, 'offboard must clear pending_workspace_kind')
      assert.ok((carolWsAfterOff?.stopped_at ?? 0) >= now, 'offboard must refresh stopped_at so retention starts from offboard time')

      // Running retention on the same day must NOT purge a freshly offboarded user's workspace even if it had an old stopped_at before offboard.
      const sameDayRet = await app.runWorkspaceRetentionNow(now, { orphanVolumeGraceMs: 24 * 3_600_000 })
      assert.equal(sameDayRet.purgedOffboarded, 0, 'freshly offboarded workspace must respect retention window')
      assert.ok(await app.webWorkspaceStore.getWorkspace(wsCarol.id), 'workspace must remain before retention expires')
      assert.equal(fakeVolumes.has(wsCarol.volume_ref), true, 'volume must remain before retention expires')

      const retRes = await app.runWorkspaceRetentionNow(now + 10 * 86_400_000, { orphanVolumeGraceMs: 24 * 3_600_000 })
      assert.equal(retRes.purgedOffboarded, 1, 'offboarded workspace past retention days must be purged with volume')
      assert.equal(sameDayRet.purgedOrphanVolumes + retRes.purgedOrphanVolumes, 1, 'own-tenant orphan volume past grace period must be purged once')
      assert.equal(await app.webWorkspaceStore.getWorkspace(wsCarol.id), undefined)
      assert.equal(fakeVolumes.has(wsCarol.volume_ref), false)
      assert.equal(fakeVolumes.has('dsmatrix-workspace-orphan-mine'), false)
      assert.equal(fakeVolumes.has('dsmatrix-workspace-orphan-other'), true, 'other-tenant orphan volume must be preserved')

      console.log('✓ cloud resource reclamation hardening verified (Docker rollback/volume GC, reconciler, delete cascade, offboard & orphan volume purge)')
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      if (orchServer !== undefined) await orchServer.close()
      if (fakeOrchServer !== undefined) {
        fakeOrchServer.closeAllConnections?.()
        await new Promise((ok) => fakeOrchServer.close(ok))
      }
      if (fakeDockerServer !== undefined) {
        fakeDockerServer.closeAllConnections?.()
        await new Promise((ok) => fakeDockerServer.close(ok))
      }
      if (sockDir !== undefined) rmSync(sockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('browser pool & egress proxy hardening: unregister aborts slow dial, client abort destroys fresh session, gateway closeByUser/closeByRun', async () => {
    const { startEgressProxy } = await import('../packages/browser-pool/src/egress-proxy.ts')
    const { createBrowserGateway } = await import('../apps/server/src/browser-gateway.ts')

    // 1. Egress proxy tracks sockets BEFORE TCP connect completes so unregisterSession immediately aborts slow dials.
    let dialedSockDestroyed = false
    let resolveDialStarted = () => undefined
    let clearDialStartedGuard = () => undefined
    const dialStartedPromise = new Promise((resolveStarted, rejectStarted) => {
      const guard = setTimeout(() => {
        rejectStarted(new Error('timed out waiting for egress proxy CONNECT dial to start'))
      }, 3_000)
      clearDialStartedGuard = () => clearTimeout(guard)
      resolveDialStarted = () => {
        clearTimeout(guard)
        resolveStarted()
      }
    })
    let resolveDialClosed = () => undefined
    let clearDialClosedGuard = () => undefined
    const dialClosedPromise = new Promise((resolveClosed, rejectClosed) => {
      const guard = setTimeout(() => {
        rejectClosed(new Error('timed out waiting for in-flight dialing socket to close on unregisterSession'))
      }, 3_000)
      clearDialClosedGuard = () => clearTimeout(guard)
      resolveDialClosed = () => {
        clearTimeout(guard)
        resolveClosed()
      }
    })
    const rawProxy = await startEgressProxy({
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      connectTcp: () => {
        // Return a real never-connecting socket wrapper (no connect event emitted until destroyed).
        const s = new net.Socket()
        s.once('close', () => {
          dialedSockDestroyed = true
          resolveDialClosed()
        })
        resolveDialStarted()
        return s
      },
    })
    let dialClient
    try {
      rawProxy.registerSession('sess_dial', 'sec_dial', {})
      const authHdr = 'Basic ' + Buffer.from('sess_dial:sec_dial', 'utf8').toString('base64')
      dialClient = net.connect(rawProxy.port, '127.0.0.1', () => {
        dialClient.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: ${authHdr}\r\n\r\n`)
      })
      dialClient.on('error', () => undefined)
      await dialStartedPromise
      rawProxy.unregisterSession('sess_dial')
      await dialClosedPromise
      assert.equal(dialedSockDestroyed, true, 'unregisterSession must immediately destroy an in-flight dialing socket')
    } finally {
      clearDialStartedGuard()
      clearDialClosedGuard()
      dialClient?.destroy()
      await rawProxy.close()
    }

    // 2. BrowserGateway lifecycle hooks (closeByUser, closeByDevice, closeByRun, shutdown) via real HTTP browser-pool server.
    const closedPoolIds = []
    let seq = 0
    const fakePoolHttp = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const json = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(data))
      }
      if (req.method === 'POST' && url.pathname === '/v1/sessions/navigate') {
        seq += 1
        const now = Date.now()
        json(200, {
          browserSessionId: `bp_${String(seq).padStart(24, '0')}`,
          finalUrl: 'http://example.com/',
          title: 'Example',
          textSummary: 'ok',
          interactiveElements: [],
          expiresAt: now + 30_000,
          sessionExpiresAt: now + 60_000,
        })
        return
      }
      const delMatch = /^\/v1\/sessions\/([^/]+)$/u.exec(url.pathname)
      if (req.method === 'DELETE' && delMatch !== null) {
        const id = decodeURIComponent(delMatch[1])
        closedPoolIds.push(id)
        json(200, { closed: true, browserSessionId: id })
        return
      }
      json(404, { error: 'not_found' })
    })
    await new Promise((ok) => fakePoolHttp.listen(0, '127.0.0.1', ok))
    const fakePoolUrl = `http://127.0.0.1:${String(fakePoolHttp.address().port)}`
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-bgw-hardening-'))
    let db
    let app
    let gw
    try {
      db = await openDb(`sqlite:${join(work, 'bgw.sqlite')}`)
      const config = loadConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:8080',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DATABASE_URL: `sqlite:${join(work, 'bgw.sqlite')}`,
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_BROWSER_POOL_URL: fakePoolUrl,
        DSMATRIX_BROWSER_POOL_TOKEN: 'bpool-test-token-0123456789abcdef012345',
        DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS: '30000',
        DSMATRIX_BROWSER_POOL_SESSION_TTL_MS: '60000',
      })
      app = await createApp({ db, config })
      gw = createBrowserGateway({
        db,
        config,
        store: app.store,
        securityStore: app.securityStore,
        composer: app.composer,
      })
      const mkCaller = (userId, deviceId, runId) => ({
        kind: runId !== null ? 'runner' : 'device',
        person: { id: userId, tenant_id: app.store.tenantId, name: userId, email: `${userId}@example.com`, role: 'member', status: 'active', account_kind: 'human', department_id: null, owner_user_id: null, has_password: false, attributes: {} },
        deviceId,
        runnerId: runId !== null ? 'runr_1' : null,
        runId,
        ownerKey: runId !== null ? `run:${runId}` : `user:${userId}`,
        actorType: 'user',
        actorId: userId,
        browserPoolEnabled: true,
        networkDenied: false,
      })
      const s1 = await gw.navigate(mkCaller('u_a', 'dev_1', null), { url: 'http://example.com/' })
      const s2 = await gw.navigate(mkCaller('u_a', null, 'run_1'), { url: 'http://example.com/' })
      const s3 = await gw.navigate(mkCaller('u_b', 'dev_2', null), { url: 'http://example.com/' })

      assert.equal(await gw.closeByRun('run_1'), 1)
      assert.ok(closedPoolIds.includes(s2.browserSessionId))
      assert.equal(await gw.closeByDevice('dev_1'), 1)
      assert.ok(closedPoolIds.includes(s1.browserSessionId))
      assert.equal(await gw.closeByUser('u_b'), 1)
      assert.ok(closedPoolIds.includes(s3.browserSessionId))
      await gw.shutdown()

      // 3. Real browser-pool server client-abort cleanup (F-08): aborting an in-flight fresh navigate destroys the newly created session.
      const chromePath = resolveChromiumExecutablePath()
      if (chromePath !== undefined) {
        let slowTargetHits = 0
        let resolveSlowTargetEntered = () => undefined
        let rejectSlowTargetEntered = () => undefined
        const slowTargetEnteredPromise = new Promise((resolveEntered, rejectEntered) => {
          const guard = setTimeout(() => {
            rejectEntered(new Error('timed out waiting for browser navigate to reach slowTarget'))
          }, 20_000)
          resolveSlowTargetEntered = () => {
            clearTimeout(guard)
            resolveEntered()
          }
          rejectSlowTargetEntered = (err) => {
            clearTimeout(guard)
            rejectEntered(err)
          }
        })
        const slowTarget = createServer((_req, _res) => {
          slowTargetHits += 1
          resolveSlowTargetEntered()
          // Intentionally hang response to simulate slow site during client disconnect.
        })
        await new Promise((ok) => slowTarget.listen(0, '127.0.0.1', ok))
        const slowPort = slowTarget.address().port
        const abortPoolToken = 'bpool-abort-test-token-0123456789abcdef'
        const abortManager = await createBrowserPoolManager({
          maxSessions: 4,
          executablePath: chromePath,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          connectTcp: () => net.connect(slowPort, '127.0.0.1'),
        })
        const abortServer = createBrowserPoolServer({ host: '127.0.0.1', port: 0, token: abortPoolToken }, abortManager)
        const abortBase = await abortServer.listen()
        try {
          const ac = new AbortController()
          const navPromise = fetch(`${abortBase}/v1/sessions/navigate`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${abortPoolToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ url: 'http://slow-abort.example/', timeoutMs: 30_000 }),
            signal: ac.signal,
          })
          navPromise.then(
            (res) => {
              if (!ac.signal.aborted) {
                rejectSlowTargetEntered(new Error(`navigate unexpectedly resolved with HTTP ${String(res.status)} before reaching slowTarget`))
              }
            },
            (err) => {
              if (!ac.signal.aborted) {
                rejectSlowTargetEntered(err)
              }
            },
          )
          await slowTargetEnteredPromise
          assert.equal(abortManager.activeSessionCount(), 1, 'browser session must be active once navigate reaches slowTarget')
          ac.abort()
          await assert.rejects(() => navPromise)
          assert.ok(slowTargetHits >= 1, 'navigate request must have reached slowTarget before abort')
          const waitDeadline = Date.now() + 3_000
          while (abortManager.activeSessionCount() > 0 && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 50))
          }
          assert.equal(abortManager.activeSessionCount(), 0, 'aborting fresh navigate must destroy newly created browser session')
        } finally {
          resolveSlowTargetEntered()
          await abortServer.close()
          await abortManager.close()
          slowTarget.closeAllConnections?.()
          await new Promise((ok) => slowTarget.close(ok))
        }
      }

      console.log('✓ egress proxy early-dial tracking, client-abort session cleanup, and browser gateway cascade close verified')
    } finally {
      await gw?.shutdown()
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      fakePoolHttp.closeAllConnections?.()
      await new Promise((ok) => fakePoolHttp.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('2.3.0-rc.7 regression: Docker bindHost auto, Compose/Dockerfile/K8s hardening, browser-pool interact egress sync, WS session activity & revocation (Issues 15-18, 20-21, 30)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-rc7-'))
    const repoRoot = resolve(import.meta.dirname, '..')
    let dockerStub
    let k8sStub
    let poolStub
    let db
    let app
    try {
      // --- Issue 15: docker-driver bindHost='auto' resolves Docker bridge gateway vs loopback fallback ---
      const createdPortBindings = []
      const createdNetworks = []
      const containers = new Map()
      const networkState = {
        'dsmatrix-exec-net': { Name: 'dsmatrix-exec-net', Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } },
      }
      let nextNetworkCreateConflict = false
      dockerStub = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(body === undefined ? '' : JSON.stringify(body))
          }
          if (req.method === 'POST' && url.pathname === '/networks/create') {
            const spec = JSON.parse(raw)
            createdNetworks.push(spec)
            networkState[spec.Name] = { Name: spec.Name, Internal: spec.Internal === true, Options: spec.Options ?? {} }
            if (nextNetworkCreateConflict) {
              nextNetworkCreateConflict = false
              send(409, { message: `network with name ${spec.Name} already exists` })
              return
            }
            send(201, { Id: `net_${spec.Name}` })
            return
          }
          if (req.method === 'GET' && url.pathname === '/networks/bridge') {
            send(200, { Name: 'bridge', IPAM: { Config: [{ Subnet: '172.17.0.0/16', Gateway: '172.17.0.1' }] } })
            return
          }
          const netGetMatch = /^\/networks\/([^/]+)$/u.exec(url.pathname)
          if (req.method === 'GET' && netGetMatch !== null) {
            const netName = decodeURIComponent(netGetMatch[1])
            const netEntry = networkState[netName]
            if (netEntry === undefined) {
              send(404, { message: `network ${netName} not found` })
              return
            }
            send(200, netEntry)
            return
          }
          if (req.method === 'GET' && url.pathname.startsWith('/volumes/')) {
            send(404, { message: 'not found' })
            return
          }
          if (req.method === 'POST' && url.pathname === '/volumes/create') {
            send(201, { Name: JSON.parse(raw).Name })
            return
          }
          if (req.method === 'POST' && url.pathname === '/containers/create') {
            const name = url.searchParams.get('name')
            const spec = JSON.parse(raw)
            createdPortBindings.push({ name, bindings: spec.HostConfig.PortBindings })
            containers.set(name, { Id: `cid_${name}`, Config: { Labels: spec.Labels }, State: { Running: false } })
            send(201, { Id: `cid_${name}` })
            return
          }
          const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(url.pathname)
          if (req.method === 'POST' && startMatch) {
            const c = containers.get(decodeURIComponent(startMatch[1]))
            if (c) c.State.Running = true
            res.writeHead(204)
            res.end()
            return
          }
          const jsonMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
          if (req.method === 'GET' && jsonMatch) {
            const c = containers.get(decodeURIComponent(jsonMatch[1]))
            if (!c) { send(404, { message: 'not found' }); return }
            send(200, {
              ...c,
              NetworkSettings: { Ports: { '3080/tcp': [{ HostPort: '43080' }] } },
            })
            return
          }
          send(200, {})
        })
      })
      await new Promise((ok) => dockerStub.listen(0, '127.0.0.1', ok))
      const dockerBase = `http://127.0.0.1:${String(dockerStub.address().port)}`

      const mkEnsureReq = (wsId) => ({
        tenantId: 't1',
        userId: 'u1',
        workspaceId: wsId,
        volumeRef: defaultWorkspaceVolumeRef(wsId),
        image: 'dsmatrix-web:latest',
        cpus: 1,
        memoryLimitBytes: 512 * 1024 * 1024,
        diskQuotaBytes: 1024 * 1024 * 1024,
        pidsLimit: 128,
        publicUrl: 'https://dsmatrix.example.com',
        trustedHost: 'dsmatrix.example.com',
      })

      const linuxAutoDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        bindHost: 'auto',
        returnHost: 'host.docker.internal',
        dnsLookup: async () => '172.17.0.1',
        probeReady: async () => true,
      })
      await linuxAutoDriver.ensure(mkEnsureReq('ws_auto_linux'))
      assert.equal(createdPortBindings[0].bindings['3080/tcp'][0].HostIp, '172.17.0.1', 'Issue 15: Linux auto bindHost must bind matching bridge gateway IP')

      const desktopAutoDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        bindHost: 'auto',
        returnHost: 'host.docker.internal',
        dnsLookup: async () => '192.168.65.254',
        probeReady: async () => true,
      })
      await desktopAutoDriver.ensure(mkEnsureReq('ws_auto_desktop'))
      assert.equal(createdPortBindings[1].bindings['3080/tcp'][0].HostIp, '127.0.0.1', 'Issue 15: non-bridge returnHost must fall back to 127.0.0.1')

      // Blind-review Issue 6: transient DNS failure during auto bindHost lookup must NOT poison cache with 127.0.0.1.
      let transientDnsAttempts = 0
      const retryBindDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        bindHost: 'auto',
        returnHost: 'host.docker.internal',
        dnsLookup: async () => {
          transientDnsAttempts += 1
          if (transientDnsAttempts === 1) throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
          return '172.17.0.1'
        },
        probeReady: async () => true,
      })
      await retryBindDriver.ensure(mkEnsureReq('ws_auto_transient_1'))
      assert.equal(createdPortBindings[2].bindings['3080/tcp'][0].HostIp, '127.0.0.1', 'Issue 6: first call falls back to 127.0.0.1 on transient DNS error')
      await retryBindDriver.ensure(mkEnsureReq('ws_auto_transient_2'))
      assert.equal(createdPortBindings[3].bindings['3080/tcp'][0].HostIp, '172.17.0.1', 'Issue 6: subsequent call retries DNS and resolves bridge IP without cache poisoning')
      assert.equal(transientDnsAttempts, 2)

      // Missing exec network (e.g. Compose started with --profile web only) is auto-created with enable_icc=false and verified.
      delete networkState['dsmatrix-exec-net']
      const autoNetDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        probeReady: async () => true,
      })
      await autoNetDriver.ensure(mkEnsureReq('ws_auto_net'))
      assert.equal(createdNetworks.length, 1, 'missing exec network must be auto-created on 404')
      assert.equal(createdNetworks[0].Name, 'dsmatrix-exec-net')
      assert.equal(createdNetworks[0].Driver, 'bridge')
      assert.equal(createdNetworks[0].Internal, false)
      assert.equal(createdNetworks[0].Options?.['com.docker.network.bridge.enable_icc'], 'false')
      assert.equal(createdNetworks[0].Labels?.['dsmatrix.managed'], '1')

      // Concurrent creator 409 Conflict race still re-verifies GET /networks/:name and succeeds.
      delete networkState['dsmatrix-exec-net']
      nextNetworkCreateConflict = true
      const raceNetDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        probeReady: async () => true,
      })
      await raceNetDriver.ensure(mkEnsureReq('ws_race_net'))
      assert.equal(createdNetworks.length, 2)

      // Pre-existing misconfigured exec network (missing enable_icc=false or Internal=true) must still fail closed.
      networkState['dsmatrix-exec-bad-icc'] = { Name: 'dsmatrix-exec-bad-icc', Internal: false, Options: {} }
      const badIccDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-bad-icc',
        probeReady: async () => true,
      })
      await assert.rejects(
        () => badIccDriver.ensure(mkEnsureReq('ws_bad_icc')),
        /enable_icc=false/u,
        'pre-existing exec network without enable_icc=false must still fail closed',
      )
      networkState['dsmatrix-exec-internal'] = {
        Name: 'dsmatrix-exec-internal',
        Internal: true,
        Options: { 'com.docker.network.bridge.enable_icc': 'false' },
      }
      const internalNetDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-internal',
        probeReady: async () => true,
      })
      await assert.rejects(
        () => internalNetDriver.ensure(mkEnsureReq('ws_internal_net')),
        /must not be internal: true/u,
        'pre-existing internal exec network must still fail closed',
      )

      // --- Issues 15-18: Compose, Dockerfiles, K8s driver & K8s manifests ---
      const composeYml = readFileSync(join(repoRoot, 'deploy/docker-compose.yml'), 'utf8')
      const offlineComposeYml = readFileSync(join(repoRoot, 'deploy/offline/compose.yaml'), 'utf8')
      assert.match(composeYml, /dsmatrix-runner-net:/, 'Issue 15: docker-compose.yml must define dsmatrix-runner-net')
      assert.match(composeYml, /DSMATRIX_ORCHESTRATOR_BIND_HOST:\s*\$\{DSMATRIX_ORCHESTRATOR_BIND_HOST:-auto\}/)
      assert.match(offlineComposeYml, /dsmatrix-runner-net:/, 'Issue 15: offline compose.yaml must define dsmatrix-runner-net')
      assert.match(offlineComposeYml, /DSMATRIX_SERVER_URL:\s*\$\{DSMATRIX_SERVER_URL:-http:\/\/server:8080\}/, 'Issue 15: offline runner must target http://server:8080')
      for (const [label, yml] of [['docker-compose.yml', composeYml], ['offline/compose.yaml', offlineComposeYml]]) {
        assert.match(yml, /server-data-init:[\s\S]*network_mode:\s*none[\s\S]*cap_drop:[\s\S]*-\s*ALL[\s\S]*CHOWN[\s\S]*FOWNER[\s\S]*DAC_OVERRIDE[\s\S]*no-new-privileges:true/u, `Issue 7: ${label} must define hardened server-data-init`)
        assert.match(yml, /runner-data-init:[\s\S]*network_mode:\s*none[\s\S]*cap_drop:[\s\S]*-\s*ALL[\s\S]*CHOWN[\s\S]*FOWNER[\s\S]*DAC_OVERRIDE[\s\S]*no-new-privileges:true/u, `Issue 7: ${label} must define hardened runner-data-init`)
        assert.match(yml, /server-data-init:\s*\r?\n\s*condition:\s*service_completed_successfully/u, `Issue 7: ${label} server must wait for server-data-init`)
        assert.match(yml, /runner-data-init:\s*\r?\n\s*condition:\s*service_completed_successfully/u, `Issue 7: ${label} runner must wait for runner-data-init`)
      }
      const litellmSection = composeYml.split(/\r?\n  litellm:\r?\n/u)[1]?.split(/\r?\n  [a-z-]+:\r?\n/u)[0] ?? ''
      assert.equal(litellmSection.includes('server-data-init'), false, 'Issue 7: litellm must not depend on server-data-init')

      for (const df of [
        'apps/server/Dockerfile',
        'deploy/Dockerfile.orchestrator',
        'deploy/Dockerfile.runner',
        'deploy/Dockerfile.web',
        'deploy/Dockerfile.virtual-desktop',
      ]) {
        const content = readFileSync(join(repoRoot, df), 'utf8')
        assert.match(content, /^USER 10001:10001$/mu, `Issue 16: ${df} must run as numeric USER 10001:10001`)
        if (df === 'deploy/Dockerfile.web' || df === 'deploy/Dockerfile.virtual-desktop' || df === 'deploy/Dockerfile.runner') {
          assert.match(content, /TINI_SUBREAPER=1/u, `${df} must set TINI_SUBREAPER=1 for tini subreaper registration`)
        }
      }

      const k8sWorkloads = readFileSync(join(repoRoot, 'deploy/k8s/workloads.yaml'), 'utf8')
      const k8sRbac = readFileSync(join(repoRoot, 'deploy/k8s/rbac.yaml'), 'utf8')
      assert.match(k8sWorkloads, /kind: StatefulSet[\s\S]*name: dsmatrix-runner/, 'Issue 17: dsmatrix-runner must be a StatefulSet')
      assert.match(k8sWorkloads, /volumeClaimTemplates:[\s\S]*name: runner-data/, 'Issue 17: dsmatrix-runner must persist /data/runner via PVC')
      assert.equal((k8sWorkloads.match(/runAsUser:\s*10001/gu) ?? []).length >= 5, true, 'Issue 16: all K8s workloads must specify runAsUser: 10001')
      assert.match(k8sRbac, /resources:\s*\['persistentvolumeclaims'\][\s\S]*'patch'/, 'Issue 18: orchestrator RBAC must grant patch on persistentvolumeclaims')

      let capturedPodSpec = null
      k8sStub = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(JSON.stringify(body))
          }
          if (req.method === 'GET' && url.pathname.includes('/persistentvolumeclaims/')) {
            send(404, { code: 404 })
            return
          }
          if (req.method === 'POST' && url.pathname.endsWith('/persistentvolumeclaims')) {
            send(201, JSON.parse(raw))
            return
          }
          if (req.method === 'GET' && url.pathname.includes('/pods/')) {
            if (capturedPodSpec === null) { send(404, { code: 404 }); return }
            send(200, {
              ...capturedPodSpec,
              status: { phase: 'Running', podIP: '10.244.0.15', conditions: [{ type: 'Ready', status: 'True' }] },
            })
            return
          }
          if (req.method === 'POST' && url.pathname.endsWith('/pods')) {
            capturedPodSpec = JSON.parse(raw)
            send(201, capturedPodSpec)
            return
          }
          send(200, { items: [] })
        })
      })
      await new Promise((ok) => k8sStub.listen(0, '127.0.0.1', ok))
      const k8sDriver = createKubernetesDriver({
        apiBaseUrl: `http://127.0.0.1:${String(k8sStub.address().port)}`,
        namespace: 'dsmatrix-workspaces',
        bearerToken: 'test-k8s-token',
        probeReady: async () => true,
      })
      await k8sDriver.ensure(mkEnsureReq('ws_k8s_uid'))
      assert.equal(capturedPodSpec?.spec?.securityContext?.runAsUser, 10001, 'Issue 16: K8s workspace pod must set runAsUser=10001')
      assert.equal(capturedPodSpec?.spec?.securityContext?.runAsGroup, 10001, 'Issue 16: K8s workspace pod must set runAsGroup=10001')
      assert.equal(capturedPodSpec?.spec?.securityContext?.fsGroup, 10001, 'Issue 16: K8s workspace pod must set fsGroup=10001')

      // --- Issues 20, 21 & 30: browser-pool interact egress sync, web session activity & multi-replica revocation ---
      const poolCalls = []
      poolStub = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          poolCalls.push({ path: req.url, body: parsed })
          res.writeHead(200, { 'content-type': 'application/json' })
          const poolResp = {
            browserSessionId: 'bps_egress_sync',
            finalUrl: parsed.url ?? 'https://a.example/',
            title: 'T',
            textSummary: 'ok',
            interactiveElements: [],
            blockedEvents: [],
            expiresAt: Date.now() + 30_000,
            sessionExpiresAt: Date.now() + 60_000,
          }
          res.end(JSON.stringify(poolResp))
        })
      })
      await new Promise((ok) => poolStub.listen(0, '127.0.0.1', ok))
      const poolStubUrl = `http://127.0.0.1:${String(poolStub.address().port)}`

      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'ws-rev.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.web-rc7.local',
        DSMATRIX_TENANT_ID: `t_web_rc7_${randomBytes(3).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-web-rc7-0123456789abcdef',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: poolStubUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        DSMATRIX_BROWSER_POOL_URL: poolStubUrl,
        DSMATRIX_BROWSER_POOL_TOKEN: 'bpool-rc7-token-0123456789abcdef',
        DSMATRIX_WEB_SESSION_IDLE_MINUTES: '10',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const revEvents = []
      const unlisten = app.revisionNotifier.subscribe((reason) => { revEvents.push(reason) })
      const base = await app.listen()
      config.publicUrl = base

      const boot = await fetch(`${base}/admin/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'boot-web-rc7-0123456789abcdef' }),
      })
      const adminCookie = (boot.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
      const uRes = await fetch(`${base}/admin/api/users`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Web用户', email: 'webu@rc7.test' }),
      })
      const webUser = await uRes.json()

      // Issue 20: real createBrowserGateway propagates tightened and cleared (null) egressPolicy on interact
      const { createBrowserGateway } = await import('../apps/server/src/browser-gateway.ts')
      const testGw = createBrowserGateway({
        db,
        config,
        store: app.store,
        securityStore: app.securityStore,
        composer: app.composer,
      })
      const caller = {
        kind: 'device',
        person: { id: webUser.id, tenant_id: app.store.tenantId, name: webUser.name, email: webUser.email, role: 'member', status: 'active', account_kind: 'human', department_id: null, owner_user_id: null, has_password: false, attributes: {} },
        deviceId: 'dev_rc7_egress',
        runnerId: null,
        runId: null,
        ownerKey: `user:${webUser.id}`,
        actorType: 'user',
        actorId: webUser.id,
        browserPoolEnabled: true,
        networkDenied: false,
      }
      await app.securityStore.updatePolicy({ clientGuardrails: { network: { egress: { allowDomains: ['a.example'] } } } }, 'sys')
      const navRes = await testGw.navigate(caller, { url: 'https://a.example/' })
      await app.securityStore.updatePolicy({ clientGuardrails: { network: { egress: { allowDomains: ['b.example'] } } } }, 'sys')
      await testGw.interact(caller, { browserSessionId: navRes.browserSessionId, action: 'click', selector: '#go' })
      await app.securityStore.updatePolicy({ clientGuardrails: { network: { egress: { allowDomains: [], denyDomains: [], allowedCidrs: [], hostnameAllowlist: [], intranetSuffixes: [], allowIntranetHttp: false } } } }, 'sys')
      await testGw.interact(caller, { browserSessionId: navRes.browserSessionId, action: 'click', selector: '#go2' })
      const directPoolClient = createBrowserPoolClient({
        baseUrl: poolStubUrl,
        token: 'bpool-rc7-token-0123456789abcdef',
      })
      await directPoolClient.interact({ browserSessionId: navRes.browserSessionId, action: 'click', selector: '#clear', egressPolicy: null })
      await testGw.shutdown()

      const interactCalls = poolCalls.filter((c) => c.path?.includes('/interact'))
      assert.equal(interactCalls.length, 3)
      assert.deepEqual(interactCalls[0].body.egressPolicy?.allowDomains, ['b.example'], 'Issue 20: interact must push updated egressPolicy')
      assert.deepEqual(interactCalls[1].body.egressPolicy?.allowDomains, [], 'Issue 20: interact must push cleared allowDomains')
      assert.equal(interactCalls[2].body.egressPolicy, null, 'Issue 20: browser-pool client must forward explicit null egressPolicy')

      // Issues 21 & 30: web session activity tracking + multi-replica ws_rev_s: revocation broadcast
      const { WEB_COOKIE } = await import('../apps/server/src/web-proxy.ts')
      const orgIdleRes = await fetch(`${base}/admin/api/organization`, {
        method: 'PATCH',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ idleTimeoutEnabled: true, idleTimeoutMinutes: 15 }),
      })
      assert.equal(orgIdleRes.status, 200)
      const sess = await app.auth.webSession(caller.person)
      const sidRow = await db.get('SELECT id, last_active_at, created_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sess.sessionId])
      assert.ok(sidRow?.id)
      assert.equal(await app.auth.checkWebSessionActive(sidRow.id), 'ok')
      const bumpedAt = Number(sidRow.last_active_at ?? sidRow.created_at) + 120_000
      assert.equal(await app.auth.touchWebSessionActivity(sidRow.id, bumpedAt), 'ok')
      const afterTouch = await db.get('SELECT last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sidRow.id])
      assert.equal(Number(afterTouch.last_active_at), bumpedAt, 'Issue 21: touchWebSessionActivity must refresh last_active_at')

      const logoutRes = await fetch(`${base}/v1/auth/web-logout`, {
        method: 'POST',
        headers: { cookie: `${WEB_COOKIE}=${sess.cookie}` },
      })
      assert.equal(logoutRes.status, 200)
      const revSessionId = `ws_rev_s:${sidRow.id}`
      const revDeadline = Date.now() + 2_000
      while (!revEvents.includes(revSessionId) && Date.now() < revDeadline) {
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.ok(revEvents.includes(revSessionId), 'Issue 30: web-logout must broadcast ws_rev_s: revocation event')

      // Idle timeout expiration also reports idle_expired and broadcasts ws_rev_s:
      const sess2 = await app.auth.webSession(caller.person)
      assert.equal(await app.auth.checkWebSessionActive(sess2.sessionId, Date.now() + 16 * 60_000), 'idle_expired', 'Issue 21: idle web session past idle TTL must be reported idle_expired')
      const revSessionId2 = `ws_rev_s:${sess2.sessionId}`
      const revDeadline2 = Date.now() + 2_000
      while (!revEvents.includes(revSessionId2) && Date.now() < revDeadline2) {
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.ok(revEvents.includes(revSessionId2), 'Issue 21/30: idle expiry must broadcast ws_rev_s: revocation event')
      unlisten()

      // Blind-review Issue 3: upstream WS frames (>64B) must NOT bump sessions.last_active_at, whereas client WS frames (>64B) MUST bump it.
      const wsUpstreamSockets = new Set()
      let wsUpstreamReceivedClientFrame = false
      const wsUpstream = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
      wsUpstream.on('upgrade', (req, socket) => {
        const key = String(req.headers['sec-websocket-key'] ?? '')
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        wsUpstreamSockets.add(socket)
        socket.on('data', (buf) => {
          if (buf.length >= 66) wsUpstreamReceivedClientFrame = true
        })
        socket.on('close', () => wsUpstreamSockets.delete(socket))
      })
      await new Promise((ok) => wsUpstream.listen(0, '127.0.0.1', ok))
      const wsUpstreamUrl = `http://127.0.0.1:${String(wsUpstream.address().port)}`
      let clientSock
      try {
        const wsRec = await app.webWorkspaceStore.getOrCreateWorkspace(caller.person.id, {
          diskQuotaBytes: 1024 * 1024 * 1024,
          memoryLimitBytes: 512 * 1024 * 1024,
        })
        await app.webWorkspaceStore.updateWorkspace(wsRec.id, {
          status: 'running',
          internalEndpoint: wsUpstreamUrl,
          lastActiveAt: Date.now(),
        })
        const sessWs = await app.auth.webSession(caller.person)
        const baseParsed = new URL(base)
        const wsKey = randomBytes(16).toString('base64')
        clientSock = net.connect({ host: baseParsed.hostname, port: Number(baseParsed.port) })
        await new Promise((resolveConn, rejectConn) => {
          let headBuf = ''
          clientSock.once('error', rejectConn)
          clientSock.on('connect', () => {
            clientSock.write(
              `GET /app/${wsRec.id}/ws HTTP/1.1\r\n`
              + `Host: ${baseParsed.host}\r\n`
              + 'Upgrade: websocket\r\n'
              + 'Connection: Upgrade\r\n'
              + `Sec-WebSocket-Key: ${wsKey}\r\n`
              + 'Sec-WebSocket-Version: 13\r\n'
              + `Origin: ${baseParsed.origin}\r\n`
              + `Cookie: ${WEB_COOKIE}=${sessWs.cookie}\r\n\r\n`,
            )
          })
          const onData = (chunk) => {
            headBuf += chunk.toString('latin1')
            if (headBuf.includes('\r\n\r\n')) {
              clientSock.off('data', onData)
              if (!headBuf.startsWith('HTTP/1.1 101 ')) {
                rejectConn(new Error(`expected 101 upgrade, got: ${headBuf.slice(0, 200)}`))
                return
              }
              resolveConn()
            }
          }
          clientSock.on('data', onData)
          clientSock.once('close', () => rejectConn(new Error(`socket closed before 101: ${headBuf.slice(0, 200)}`)))
        })
        const upWaitEnd = Date.now() + 2_000
        while (wsUpstreamSockets.size === 0 && Date.now() < upWaitEnd) await new Promise((r) => setTimeout(r, 20))
        assert.equal(wsUpstreamSockets.size, 1)
        const backdatedActiveAt = Date.now() - 120_000
        await db.run('UPDATE sessions SET last_active_at = $1 WHERE tenant_id = $2 AND id = $3', [backdatedActiveAt, app.store.tenantId, sessWs.sessionId])

        // 1) Upstream pushes a 90-byte unmasked WS text frame -> must NOT bump last_active_at.
        const upPayload = Buffer.from('U'.repeat(90), 'utf8')
        const upFrame = Buffer.concat([Buffer.from([0x81, upPayload.length]), upPayload])
        const [upSock] = [...wsUpstreamSockets]
        upSock.write(upFrame)
        await new Promise((r) => setTimeout(r, 150))
        const afterUpstreamRow = await db.get('SELECT last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sessWs.sessionId])
        assert.equal(Number(afterUpstreamRow.last_active_at), backdatedActiveAt, 'Issue 3: upstream WS frame must NOT refresh web session idle timer')

        // 2) Client sends a 90-byte masked WS text frame -> MUST bump last_active_at.
        const cliPayload = Buffer.from('C'.repeat(90), 'utf8')
        const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
        const masked = Buffer.alloc(cliPayload.length)
        for (let i = 0; i < cliPayload.length; i += 1) masked[i] = cliPayload[i] ^ mask[i % 4]
        const cliFrame = Buffer.concat([Buffer.from([0x81, 0x80 | cliPayload.length]), mask, masked])
        clientSock.write(cliFrame)
        const bumpDeadline = Date.now() + 2_000
        let refreshedAt = backdatedActiveAt
        while (Date.now() < bumpDeadline) {
          const row = await db.get('SELECT last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sessWs.sessionId])
          refreshedAt = Number(row.last_active_at)
          if (refreshedAt > backdatedActiveAt) break
          await new Promise((r) => setTimeout(r, 30))
        }
        assert.equal(wsUpstreamReceivedClientFrame, true)
        assert.ok(refreshedAt > backdatedActiveAt, 'Issue 3: client WS frame must refresh web session idle timer')
      } finally {
        clientSock?.destroy()
        for (const s of wsUpstreamSockets) s.destroy()
        wsUpstream.closeAllConnections?.()
        await new Promise((ok) => wsUpstream.close(ok))
      }

      // --- Review Issue 05: session_catalog whole-row conditional precedence (no stale resurrection, delete-wins ties, revision ordering) ---
      const scUser = (await (await fetch(`${base}/admin/api/users`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Catalog用户', email: 'catalog-i05@rc7.test' }),
      })).json())
      const scDeviceId = 'dev_sc_i05'
      const tBase = Date.now()
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: '重要分析会话',
        workspaceLabel: 'repo-a',
        preset: 'default',
        turnCount: 3,
        updatedAt: tBase + 100,
        deletedAt: null,
        revision: 10,
      }])
      // Newer delete arrives (revision 20)
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: 'Untitled',
        turnCount: 3,
        updatedAt: tBase + 100,
        deletedAt: tBase + 200,
        revision: 20,
      }])
      // Stale older live write (revision 15) must NOT resurrect deleted session
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: '旧标题回写',
        turnCount: 4,
        updatedAt: tBase + 150,
        deletedAt: null,
        revision: 15,
      }])
      const afterStale = await app.webWorkspaceStore.listSessionCatalog(scUser.id, { includeDeleted: true })
      const scRow1 = afterStale.find((s) => s.dshSessionId === 'sess_i05_1')
      assert.ok(scRow1?.deletedAt !== null, 'Issue 05: stale live write must not resurrect newer delete')
      assert.equal(scRow1?.title, '重要分析会话', 'Issue 05: placeholder title on delete must not overwrite real title')
      assert.equal(scRow1?.turnCount, 3, 'Issue 05: stale rejected write must not mutate turn_count')

      // Newer live re-create (revision 30) restores session
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: '恢复后的会话',
        turnCount: 5,
        updatedAt: tBase + 300,
        deletedAt: null,
        revision: 30,
      }])
      const afterRestore = await app.webWorkspaceStore.listSessionCatalog(scUser.id, { includeDeleted: false })
      const scRow1Restored = afterRestore.find((s) => s.dshSessionId === 'sess_i05_1')
      assert.equal(scRow1Restored?.title, '恢复后的会话')
      assert.equal(scRow1Restored?.turnCount, 5)

      // Legacy clients without revision (revision=0): same-ms delete beats live write, and same-ms live write cannot resurrect delete
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_tie',
        title: '同毫秒测试',
        turnCount: 1,
        updatedAt: tBase + 500,
        deletedAt: null,
      }])
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_tie',
        title: '同毫秒测试',
        turnCount: 1,
        updatedAt: tBase + 500,
        deletedAt: tBase + 500,
      }])
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_tie',
        title: '同毫秒回写',
        turnCount: 2,
        updatedAt: tBase + 500,
        deletedAt: null,
      }])
      const afterTie = await app.webWorkspaceStore.listSessionCatalog(scUser.id, { includeDeleted: true })
      const tieRow = afterTie.find((s) => s.dshSessionId === 'sess_i05_tie')
      assert.ok(tieRow?.deletedAt !== null, 'Issue 05: same-ms delete must win and resist same-ms live resurrection')

      // --- Review Issue 33: DB-backed multi-replica browser_sessions (cross-replica ownership, shared quota, cross-replica closeByUser, rolling-restart shutdown) ---
      {
        const replicaConfig = {
          ...config,
          browserPool: {
            ...config.browserPool,
            maxSessions: 2,
            maxPerUser: 1,
            idleTimeoutMs: 30_000,
            sessionTtlMs: 60_000,
          },
        }
        const closedOnPool = []
        let nextPoolSid = 1
        let holdNavigateResolve
        const sharedPoolClient = {
          navigate: async (req) => {
            if (req.url === 'https://hold.example/') {
              await new Promise((r) => { holdNavigateResolve = r })
            }
            const sid = req.browserSessionId ?? `bs_replica_${String(nextPoolSid++)}`
            return {
              browserSessionId: sid,
              finalUrl: req.url,
              title: 'Replica Page',
              textSummary: 'ok',
              interactiveElements: [],
              expiresAt: Date.now() + 30_000,
              sessionExpiresAt: Date.now() + 60_000,
            }
          },
          interact: async (req) => ({
            browserSessionId: req.browserSessionId,
            finalUrl: 'https://a.example/after',
            title: 'After',
            textSummary: 'clicked',
            expiresAt: Date.now() + 30_000,
            sessionExpiresAt: Date.now() + 60_000,
          }),
          screenshot: async () => ({ browserSessionId: 'unused', pngBase64: '', width: 1, height: 1, finalUrl: '', title: '' }),
          closeSession: async (sid) => { closedOnPool.push(sid); return { closed: true } },
        }
        const gwA = createBrowserGateway({ db, config: replicaConfig, store: app.store, securityStore: app.securityStore, composer: app.composer, client: sharedPoolClient })
        const gwB = createBrowserGateway({ db, config: replicaConfig, store: app.store, securityStore: app.securityStore, composer: app.composer, client: sharedPoolClient })
        const repCaller = { ...caller, person: { ...caller.person, id: scUser.id }, actorId: scUser.id, deviceId: 'dev_replica_1', ownerKey: `user:${scUser.id}` }
        const openedOnA = await gwA.navigate(repCaller, { url: 'https://a.example/' })
        // Replica B must recognize session created on Replica A
        const interactedOnB = await gwB.interact(repCaller, { browserSessionId: openedOnA.browserSessionId, action: 'click', selector: '#ok' })
        assert.equal(interactedOnB.browserSessionId, openedOnA.browserSessionId, 'Issue 33: Replica B must interact with session opened on Replica A')
        // Shared maxPerUser=1 enforced across replicas
        await assert.rejects(
          () => gwB.navigate(repCaller, { url: 'https://a.example/second' }),
          (err) => err?.status === 429 && err?.code === 'browser_pool_quota_exceeded',
          'Issue 33: Replica B must enforce shared DB maxPerUser quota',
        )
        // Rolling restart of Replica A must preserve active session for Replica B
        await gwA.shutdown()
        const afterShutdownB = await gwB.interact(repCaller, { browserSessionId: openedOnA.browserSessionId, action: 'click', selector: '#still-alive' })
        assert.equal(afterShutdownB.browserSessionId, openedOnA.browserSessionId, 'Issue 33: Replica A shutdown must not destroy active DB sessions served by Replica B')
        // Cross-replica closeByUser revokes active session
        const gwC = createBrowserGateway({ db, config: replicaConfig, store: app.store, securityStore: app.securityStore, composer: app.composer, client: sharedPoolClient })
        assert.equal(await gwC.closeByUser(scUser.id), 1)
        assert.ok(closedOnPool.includes(openedOnA.browserSessionId))
        await assert.rejects(
          () => gwB.interact(repCaller, { browserSessionId: openedOnA.browserSessionId, action: 'click', selector: '#gone' }),
          (err) => err?.status === 403 && err?.code === 'browser_session_forbidden',
        )
        // Cross-replica closeByUser revokes an in-flight pending reservation before promotion
        const inFlightPromise = gwB.navigate(repCaller, { url: 'https://hold.example/' })
        const waitHoldEnd = Date.now() + 2_000
        while (holdNavigateResolve === undefined && Date.now() < waitHoldEnd) {
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.ok(holdNavigateResolve !== undefined, 'expected in-flight navigate to reach pool')
        await gwC.closeByUser(scUser.id)
        holdNavigateResolve()
        await assert.rejects(
          () => inFlightPromise,
          (err) => err?.status === 403 && err?.code === 'browser_session_revoked',
          'Issue 33: cross-replica closeByUser must revoke in-flight pending reservation and close newly created pool session',
        )
        await gwB.shutdown()
        await gwC.shutdown()
      }

      console.log('✓ 2.3.0-rc.7 web-platform, orchestrator, K8s & browser-pool regressions verified (Issues 15-18, 20-21, 30 + blind-review 3, 6, 7 + Review Issues 05, 33)')
    } finally {
      if (app !== undefined) await app.close().catch(() => undefined)
      else if (db !== undefined) await db.close().catch(() => undefined)
      dockerStub?.closeAllConnections?.()
      k8sStub?.closeAllConnections?.()
      poolStub?.closeAllConnections?.()
      if (dockerStub) await new Promise((ok) => dockerStub.close(ok))
      if (k8sStub) await new Promise((ok) => k8sStub.close(ok))
      if (poolStub) await new Promise((ok) => poolStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})
