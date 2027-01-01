import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER } from '@dsmatrix/protocol'
import { launchConsoleWindow } from '../../lib/console-e2e-harness.mjs'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { sha256 } from '../../../apps/server/src/crypto.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { deriveWorkspaceTicketSecret } from '../../../apps/server/src/web-proxy/tickets.ts'
import { createVirtualDesktopVncController } from '../../../packages/runner/src/virtual-desktop-vnc.ts'
import { encryptVncAuthChallenge } from '../../../packages/runner/src/vnc-bridge.ts'
import { SERVER_SECRET } from './harness.mjs'

async function waitForTcpPort(host, port, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise((resolveProbe) => {
      const sock = net.connect(port, host)
      let done = false
      const finish = (v) => { if (!done) { done = true; sock.destroy(); resolveProbe(v) } }
      sock.once('connect', () => finish(true))
      sock.once('error', () => finish(false))
      sock.setTimeout(200, () => finish(false))
    })
    if (ok) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

function startSolidColorRfbServer(password, width, height, rgb) {
  const challenge = Buffer.from('0123456789abcdef', 'ascii')
  const expectedResponse = encryptVncAuthChallenge(challenge, password)
  const server = net.createServer((sock) => {
    sock.on('error', () => undefined)
    let stage = 'ver'
    let buf = Buffer.alloc(0)
    sock.write('RFB 003.008\n')
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        if (stage === 'ver') {
          if (buf.byteLength < 12) return
          buf = buf.subarray(12)
          sock.write(Buffer.from([1, 2]))
          stage = 'sec'
        } else if (stage === 'sec') {
          if (buf.byteLength < 1) return
          const chosen = buf[0]
          buf = buf.subarray(1)
          if (chosen !== 2) { sock.destroy(); return }
          sock.write(challenge)
          stage = 'auth'
        } else if (stage === 'auth') {
          if (buf.byteLength < 16) return
          const resp = buf.subarray(0, 16)
          buf = buf.subarray(16)
          if (!resp.equals(expectedResponse)) {
            const fail = Buffer.alloc(4)
            fail.writeUInt32BE(1, 0)
            sock.write(fail)
            sock.destroy()
            return
          }
          sock.write(Buffer.alloc(4, 0))
          stage = 'init'
        } else if (stage === 'init') {
          if (buf.byteLength < 1) return
          buf = buf.subarray(1)
          const nameBuf = Buffer.from('dsmatrix-vd', 'ascii')
          const init = Buffer.alloc(24 + nameBuf.byteLength)
          init.writeUInt16BE(width, 0)
          init.writeUInt16BE(height, 2)
          init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1
          init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12)
          init[14] = 16; init[15] = 8; init[16] = 0
          init.writeUInt32BE(nameBuf.byteLength, 20)
          nameBuf.copy(init, 24)
          sock.write(init)
          stage = 'normal'
        } else if (stage === 'normal') {
          if (buf.byteLength < 1) return
          const msgType = buf[0]
          if (msgType === 0) {
            if (buf.byteLength < 20) return
            buf = buf.subarray(20)
          } else if (msgType === 2) {
            if (buf.byteLength < 4) return
            const count = buf.readUInt16BE(2)
            if (buf.byteLength < 4 + count * 4) return
            buf = buf.subarray(4 + count * 4)
          } else if (msgType === 3) {
            if (buf.byteLength < 10) return
            const incremental = buf[1]
            buf = buf.subarray(10)
            if (incremental === 0) {
              const hdr = Buffer.alloc(16)
              hdr[0] = 0
              hdr.writeUInt16BE(1, 2)
              hdr.writeUInt16BE(0, 4); hdr.writeUInt16BE(0, 6)
              hdr.writeUInt16BE(width, 8); hdr.writeUInt16BE(height, 10)
              hdr.writeUInt32BE(0, 12)
              const pixels = Buffer.alloc(width * height * 4)
              for (let i = 0; i < pixels.byteLength; i += 4) {
                pixels[i] = rgb[2]
                pixels[i + 1] = rgb[1]
                pixels[i + 2] = rgb[0]
                pixels[i + 3] = 255
              }
              sock.write(Buffer.concat([hdr, pixels]))
            }
          } else {
            return
          }
        }
      }
    })
  })
  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart)
    server.listen(0, '127.0.0.1', () => {
      resolveStart({
        port: server.address().port,
        close: () => new Promise((ok) => {
          server.closeAllConnections?.()
          server.close(ok)
        }),
      })
    })
  })
}

async function openRawWsStatus(httpUrl, headers = {}) {
  const target = new URL(httpUrl)
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
  const wsKey = randomBytes(16).toString('base64')
  return new Promise((resolveRes, rejectRes) => {
    const sock = net.connect(port, target.hostname)
    let buf = ''
    sock.once('error', rejectRes)
    sock.on('connect', () => {
      const lines = [
        `GET ${target.pathname}${target.search} HTTP/1.1`,
        `Host: ${target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        `Origin: ${target.origin}`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ]
      sock.write(lines.join('\r\n'))
    })
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1')
      const idx = buf.indexOf('\r\n\r\n')
      if (idx >= 0) {
        const m = /^HTTP\/1\.1\s+(\d{3})/u.exec(buf)
        sock.destroy()
        resolveRes(m ? Number(m[1]) : 0)
      }
    })
  })
}

export function registerNoVncTakeoverE2eTests() {
  test('HTML5 noVNC takeover connects lazily without pre-started /vnc/session, renders RFB canvas, disconnects on resume, and returns 403 afterwards', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-novnc-e2e-'))
    const tenantId = `novnc-e2e-${randomBytes(4).toString('hex')}`
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'novnc.sqlite')}`
    const secret = SERVER_SECRET
    const boot = randomBytes(24).toString('hex')
    let db
    let app
    let rfbServer
    let vncController
    let browser
    let backendStartCount = 0
    const vncPassword = 'pw' + randomBytes(3).toString('hex')
    const expectedRgb = [42, 168, 96]

    try {
      db = await openDb(dbUrl)
      const config = loadConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: dbUrl,
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: secret,
        DSMATRIX_BOOTSTRAP_TOKEN: boot,
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb'),
        DSMATRIX_ARTIFACTS_DIR: join(work, 'art'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'rel'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'pack'),
      })
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base

      const now = Date.now()
      const user = await app.store.createUser({ name: '接管测试员', role: 'admin' })
      const devKeys = generateKeyPairSync('ed25519')
      const deviceId = 'dev_novnc_e2e'
      const accessToken = 'tok_novnc_' + randomBytes(12).toString('hex')
      await db.run(
        "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, 'linux', 'x64', 'vd-e2e', 'web_managed', 1, 'active', $5, $5)",
        [deviceId, tenantId, user.id, devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), now],
      )
      await db.run(
        "INSERT INTO sessions (id, tenant_id, user_id, kind, refresh_hash, created_at, expires_at, revoked) VALUES ('sess_novnc_e2e', $1, $2, 'client', NULL, $3, $4, 0)",
        [tenantId, user.id, now, now + 3_600_000],
      )
      await db.run(
        "INSERT INTO access_tokens (token_hash, tenant_id, session_id, user_id, expires_at) VALUES ($1, $2, 'sess_novnc_e2e', $3, $4)",
        [sha256(accessToken), tenantId, user.id, now + 3_600_000],
      )
      const ws = await app.webWorkspaceStore.getOrCreateWorkspace(user.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 }, now)

      // Start the virtual-desktop VNC bridge with lazy RFB backend startup (NO prior acquireLease / /vnc/session start).
      vncController = createVirtualDesktopVncController({
        enabled: true,
        bindHost: '127.0.0.1',
        vncPort: 0,
        displayName: ':99',
        clientHome: work,
        ticketSecret: deriveWorkspaceTicketSecret(config.secret, ws.id),
        expectedTenantId: tenantId,
        expectedWorkspaceId: ws.id,
        stopChildGracefully: async () => undefined,
        waitForTcpPort,
        idleGraceMs: 200,
        backendFactory: {
          async ensure() {
            backendStartCount += 1
            if (rfbServer === undefined) {
              rfbServer = await startSolidColorRfbServer(vncPassword, 64, 64, expectedRgb)
            }
            return { host: '127.0.0.1', port: rfbServer.port, password: vncPassword }
          },
          async stop() {
            if (rfbServer !== undefined) {
              const cur = rfbServer
              rfbServer = undefined
              await cur.close()
            }
          },
        },
      })
      await vncController.startBridge()
      const bridgePort = vncController.bridgePort()
      assert.ok(bridgePort !== undefined && bridgePort > 0)
      await app.webWorkspaceStore.updateWorkspace(ws.id, {
        deviceId,
        workspaceKind: 'virtual_desktop',
        status: 'running',
        internalEndpoint: 'http://127.0.0.1:1',
        vncInternalEndpoint: `http://127.0.0.1:${String(bridgePort)}`,
        startedAt: now,
      }, now)

      const signedCall = async (method, path, payload) => {
        const body = payload === undefined ? '' : JSON.stringify(payload)
        const res = await fetch(base + path, {
          method,
          headers: {
            authorization: `Bearer ${accessToken}`,
            ...(body !== '' ? { 'content-type': 'application/json' } : {}),
            [DEVICE_ID_HEADER]: deviceId,
            [DEVICE_PROOF_HEADER]: createDeviceProof(devKeys.privateKey, method, path, Date.now(), body),
          },
          ...(body !== '' ? { body } : {}),
        })
        return { status: res.status, json: await res.json() }
      }

      const approval = await signedCall('POST', API.approvals, {
        deviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: '请完成登录验证码',
        timeoutSeconds: 120,
      })
      assert.equal(approval.status, 201)
      const ticketRes = await signedCall('POST', `${API.approvals}/${encodeURIComponent(approval.json.id)}/vnc-ticket`, {})
      assert.equal(ticketRes.status, 200)
      assert.equal(backendStartCount, 0, 'RFB backend must remain idle until an authenticated VNC upgrade connects')

      const launched = await launchConsoleWindow({
        work,
        consoleUrl: ticketRes.json.url,
        width: 1280,
        height: 800,
      })
      browser = launched.browser
      const { page, pageErrors, consoleErrors } = launched
      const serverErrors = []
      const failedUrls = []
      page.on('response', (res) => {
        if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`)
        else if (res.status() >= 400) failedUrls.push(`${res.status()} ${res.url()}`)
      })

      await page.waitForFunction(() => {
        const status = document.getElementById('vnc-status')
        return status !== null && status.classList.contains('ok')
      }, { timeout: 10_000 })
      const pageLang = await page.locator('#vnc-root').getAttribute('data-lang')
      const expectedConnected = pageLang === 'en' ? 'Connected' : '已连接'
      const expectedResumed = pageLang === 'en' ? 'Resumed' : '已恢复'
      const statusText = await page.locator('#vnc-status').textContent()
      assert.equal(statusText, expectedConnected)
      assert.equal(backendStartCount, 1, 'valid noVNC WS upgrade must lazily start the RFB backend once')

      await page.waitForFunction(() => {
        const canvas = document.getElementById('vnc-canvas')
        if (!canvas || canvas.width !== 64 || canvas.height !== 64) return false
        const ctx = canvas.getContext('2d')
        const px = ctx.getImageData(10, 10, 1, 1).data
        return px[0] === 42 && px[1] === 168 && px[2] === 96 && px[3] === 255
      }, { timeout: 10_000 })

      const bannerHidden = await page.locator('#vnc-banner').evaluate((el) => el.classList.contains('hidden'))
      assert.equal(bannerHidden, true, 'banner must be hidden once RFB frame renders')

      // Complete takeover via UI button; WS closes and subsequent access returns 403.
      await page.locator('#btn-resume').click()
      await page.waitForFunction((expected) => {
        const status = document.getElementById('vnc-status')
        return status !== null && status.textContent === expected
      }, expectedResumed, { timeout: 10_000 })

      assert.deepEqual(pageErrors.map((e) => e instanceof Error ? e.message : String(e)), [], 'noVNC takeover page must emit zero pageerror events')
      assert.deepEqual(failedUrls, [], 'noVNC takeover page must have zero unexpected 4xx asset/API failures')
      assert.deepEqual(
        consoleErrors,
        [],
        'noVNC takeover page must emit zero unexpected console errors',
      )
      assert.deepEqual(serverErrors, [], 'noVNC takeover page must trigger zero 5xx responses')

      const cookiesList = await page.context().cookies()
      const cookieHeader = cookiesList.map((c) => `${c.name}=${c.value}`).join('; ')
      const reopenHttp = await fetch(
        `${base}/v1/computer-nodes/${encodeURIComponent(deviceId)}/vnc?approvalId=${encodeURIComponent(approval.json.id)}`,
        { headers: { cookie: cookieHeader, accept: 'application/json' } },
      )
      assert.equal(reopenHttp.status, 403, 'reopening takeover page after resume must return 403')
      const reopenTicketHttp = await fetch(ticketRes.json.url, { headers: { accept: 'application/json' } })
      assert.equal(reopenTicketHttp.status, 403, 'reopening original ticket URL after resume must return 403')
      const reopenWsStatus = await openRawWsStatus(
        `${base}/v1/computer-nodes/${encodeURIComponent(deviceId)}/vnc?approvalId=${encodeURIComponent(approval.json.id)}`,
        { Cookie: cookieHeader },
      )
      assert.equal(reopenWsStatus, 403, 'reopening noVNC WS after resume must return 403')

      console.log('✓ Playwright HTML5 noVNC takeover E2E verified (lazy RFB startup, canvas RGB pixels, resume disconnect, 403 after close)')
    } finally {
      await browser?.close().catch(() => undefined)
      await vncController?.shutdown().catch(() => undefined)
      await rfbServer?.close().catch(() => undefined)
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
