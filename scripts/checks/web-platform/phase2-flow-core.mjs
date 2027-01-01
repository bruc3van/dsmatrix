import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { API, DEVICE_CODE_GRANT_TYPE, OAUTH_CLIENT_ID, PROTOCOL_HEADER, PROTOCOL_VERSION, verifyDocument, WEB_TICKET_HEADER } from '@dsmatrix/protocol'
import { createOrchestratorServer } from '@dsmatrix/orchestrator'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { ORCHESTRATOR_TOKEN, SERVER_SECRET, extractCookies, mergeCookies, extractFlowId, adminJson, signedApiCall, encodeWsTextFrame, decodeWsTextFrame } from './harness.mjs'
import { runPhase2ProxyAndScheduleFlow } from './phase2-flow-proxy.mjs'

export function registerPhase2FlowTests() {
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
        ifNoneMatch: req.headers['if-none-match'] ?? '',
        acceptEncoding: req.headers['accept-encoding'] ?? '',
      })
      if (req.url === '/' || req.url === '/index.html' || req.url === '/preview.html') {
        const etag = '"upstream-html-v1"'
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag })
          res.end()
          return
        }
        const html = '<!doctype html><html><head>'
          + '<link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />'
          + '<link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />'
          + '<title lang="en">DSH Local Build</title></head><body><div id="root"></div></body></html>'
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag, 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' })
        if (req.method === 'HEAD') {
          res.end()
        } else {
          res.end(html)
        }
        return
      }
      if (req.url === '/?large=1') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        const chunk = '<!--' + 'a'.repeat(65_536) + '-->'
        res.write('<!doctype html><html><head><title>DSH Local Build</title></head><body>')
        for (let i = 0; i < 5; i += 1) res.write(chunk)
        res.end('</body></html>')
        return
      }
      if (req.url === '/?gzip=1') {
        const gz = gzipSync(Buffer.from('<!doctype html><html><head><title>DSH Local Build</title></head><body>gzip-ok</body></html>', 'utf8'))
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-encoding': 'gzip',
          'content-length': String(gz.byteLength),
        })
        res.end(gz)
        return
      }
      if (req.url === '/report.html') {
        const html = '<!doctype html><html><head><title>DSH Local Build</title></head><body>report</body></html>'
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag: '"report-v1"' })
        res.end(html)
        return
      }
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

      await runPhase2ProxyAndScheduleFlow({
        adminCookie, aliceId, base, db, liveWorkspaces, orchestratorEvents,
        orgKeys, receivedBackendRequests, server, tok2, verifiedV15, webCliDeviceId, webCliKp, work,
        getCapturedBootstrapToken: () => capturedBootstrapToken,
        setHoldNextEnsure: (v) => { holdNextEnsure = v },
        setWakeGatePromise: (v) => { wakeGatePromise = v },
        getReleaseWakeGate: () => releaseWakeGate,
        setReleaseWakeGate: (v) => { releaseWakeGate = v },
        setRevoked401Entered: (v) => { revoked401Entered = v },
        getReleaseRevoked401Gate: () => releaseRevoked401Gate,
        setReleaseRevoked401Gate: (v) => { releaseRevoked401Gate = v },
      })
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
}
