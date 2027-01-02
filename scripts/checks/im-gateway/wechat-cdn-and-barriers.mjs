import assert from 'node:assert/strict'
import { createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { WS_GUID, closeHttpServer, restoreEnvVar, startGatewayWithDeferredServer, reqJson, waitFor, encodeWsTextFrame, decodeWsFrames, encodePbFrame, encodeWsBinaryFrame } from './stubs.mjs'

export function registerWechatCdnAndBarriersTests(sharedServerSecret) {
  test('WeChat native typing + AES-128-ECB CDN attachments, cross-platform progress/terminal barrier, SSRF & DLP hardening', async () => {
    const {
      assertSafeImEndpointUrl,
      buildMultipartFormData,
      getImChannelDriver,
      isSafeWeixinCdnUrl,
    } = await import('@dsmatrix/im-adapters')

    // 1. SSRF trailing-dot FQDN, IPv6 reserved ranges, opaque origin & multipart hardening (P0 #3, P2 #1).
    const prevAllowed = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    delete process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    try {
      for (const bad of [
        'https://localhost./api',
        'https://metadata.google.internal./computeMetadata/v1/',
        'https://sub.localhost./x',
        'https://[::7f00:1]/x',
        'https://[::ffff:0:7f00:1]/x',
        'https://[64:ff9b::7f00:1]/x',
        'https://[ff02::1]/x',
      ]) {
        assert.throws(() => assertSafeImEndpointUrl(bad, { allowedProtocols: ['https:'] }), `must block SSRF URL: ${bad}`)
      }
      assert.equal(isSafeWeixinCdnUrl('data:text/plain,abc', 'data:text/plain,xyz'), false, 'opaque null origin must be rejected')
      assert.equal(
        isSafeWeixinCdnUrl('http://169.254.169.254/latest', 'https://ilinkai.weixin.qq.com', 'http://169.254.169.254'),
        false,
        'unvalidated configuredCdnBase must not authorize metadata IP',
      )
      const wecomDrv = getImChannelDriver('wecom')
      const wxDrv = getImChannelDriver('weixin')
      const wcBadDoc = await wecomDrv.doctor({ botId: 'b', secret: 's', wsUrl: 'ws://localhost./ws' })
      assert.equal(wcBadDoc.status, 'error', 'wecom doctor must reject SSRF wsUrl')
      const wxBadDoc = await wxDrv.doctor({ botToken: 't', apiBase: 'https://localhost.' })
      assert.equal(wxBadDoc.status, 'error', 'weixin doctor must reject SSRF apiBase')

      // Multipart header sanitization (P2 #1).
      const mp = buildMultipartFormData(
        [{ name: 'a";\r\n\\x', value: 'v' }],
        [{ name: 'f', fileName: 'bad\\";name\u0007.txt', contentType: 'text/plain; evil=1\r\nX-Inject: 1', data: Buffer.from('hi') }],
      )
      const mpStr = mp.body.toString('latin1')
      assert.equal(mpStr.includes('X-Inject'), false, 'multipart Content-Type must not allow header injection')
      assert.ok(mpStr.includes('Content-Type: text/plain\r\n'), 'multipart Content-Type must strip parameters cleanly')
      const mpBadCt = buildMultipartFormData([], [{ name: 'f', fileName: 'a.bin', contentType: 'not a mime', data: Buffer.from('x') }])
      assert.ok(mpBadCt.body.toString('latin1').includes('Content-Type: application/octet-stream\r\n'))
    } finally {
      if (prevAllowed === undefined) delete process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
      else process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = prevAllowed
    }

    // 2. Real WeChat iLink stub + real server + real im-gateway for typing, AES-128-ECB CDN, DLP, terminal barrier & approval resume.
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-hardening-'))
    const gatewayToken = 'hardening-gateway-token-0123456789abcdef'
    const prevAllowedHosts = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    const prevTypingMs = process.env['DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS']

    const wxState = {
      getConfigCalls: [],
      sendTypingCalls: [],
      getUploadUrlCalls: [],
      cdnUploads: [],
      sendMessages: [],
      nextSendError: null,
    }
    const wcReceived = []
    let wcInitFailOnce = true
    const wcSockets = new Set()
    const fsCalls = { reactionsAdd: [], reactionsDel: [], fileTypes: [], messages: [] }
    let delayReactionAdd = false
    const fsWsSockets = new Set()
    const dtCalls = { mediaTypes: [], sends: [], cardCreateAttempts: 0 }
    const dtWsSockets = new Set()

    let wxServer
    let wcWsServer
    let fsStub
    let dtStub
    let db
    let app
    let gatewayServer
    let wcConn
    let fsConn
    let dtConn
    try {
      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
      process.env['DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS'] = '250'

      wxServer = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const rawBuf = Buffer.concat(chunks)
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const sendJsonResp = (status, obj, extraHdrs = {}) => {
          const b = Buffer.from(JSON.stringify(obj), 'utf8')
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.byteLength), ...extraHdrs })
          res.end(b)
        }
        if (url.pathname === '/ilink/bot/getupdates') {
          sendJsonResp(200, { ret: 0, msgs: [], get_updates_buf: 'buf_1' })
          return
        }
        if (url.pathname === '/ilink/bot/getconfig') {
          wxState.getConfigCalls.push({ headers: req.headers, body: JSON.parse(rawBuf.toString('utf8') || '{}') })
          sendJsonResp(200, { ret: 0, typing_ticket: 'tkt_wx_123' })
          return
        }
        if (url.pathname === '/ilink/bot/sendtyping') {
          wxState.sendTypingCalls.push({ headers: req.headers, body: JSON.parse(rawBuf.toString('utf8') || '{}') })
          sendJsonResp(200, { ret: 0 })
          return
        }
        if (url.pathname === '/ilink/bot/getuploadurl') {
          const body = JSON.parse(rawBuf.toString('utf8') || '{}')
          wxState.getUploadUrlCalls.push(body)
          sendJsonResp(200, { ret: 0, upload_full_url: `http://127.0.0.1:${String(wxServer.address().port)}/cdn/upload?fk=${encodeURIComponent(body.filekey)}` })
          return
        }
        if (url.pathname === '/cdn/upload') {
          const fk = url.searchParams.get('fk') ?? ''
          wxState.cdnUploads.push({ filekey: fk, encrypted: rawBuf })
          res.writeHead(200, { 'x-encrypted-param': `enc_param_${fk}` })
          res.end('ok')
          return
        }
        if (url.pathname === '/ilink/bot/sendmessage') {
          const body = JSON.parse(rawBuf.toString('utf8') || '{}')
          if (wxState.nextSendError !== null) {
            const errObj = wxState.nextSendError
            wxState.nextSendError = null
            sendJsonResp(200, errObj)
            return
          }
          wxState.sendMessages.push(body)
          sendJsonResp(200, { ret: 0, message_id: `wx_msg_${String(wxState.sendMessages.length)}` })
          return
        }
        sendJsonResp(404, { ret: -1 })
      })
    })
    await new Promise((r) => wxServer.listen(0, '127.0.0.1', r))
    const wxBase = `http://127.0.0.1:${String(wxServer.address().port)}`

    // Real WeCom WS stub to test concurrent same-req_id serialization & media upload retryable -1.
    wcWsServer = createServer((_req, res) => { res.writeHead(426); res.end() })
    wcWsServer.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      wcSockets.add(socket)
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const parsed = decodeWsFrames(buf)
        buf = parsed.rest
        for (const f of parsed.frames) {
          if (f.opcode === 0x8) { socket.end(); return }
          if (f.opcode !== 0x1) continue
          const frame = JSON.parse(f.payload.toString('utf8'))
          wcReceived.push(frame)
          const reqId = frame.headers?.req_id
          if (frame.cmd === 'aibot_subscribe') {
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' })))
          } else if (frame.cmd === 'aibot_respond_msg') {
            setTimeout(() => {
              if (!socket.destroyed) socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' })))
            }, 30)
          } else if (frame.cmd === 'aibot_upload_media_init') {
            if (wcInitFailOnce) {
              wcInitFailOnce = false
              socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: -1, errmsg: 'system busy' })))
            } else {
              socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, body: { upload_id: 'up_wc_1' } })))
            }
          } else if (frame.cmd === 'aibot_upload_media_chunk') {
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 })))
          } else if (frame.cmd === 'aibot_upload_media_finish') {
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, body: { media_id: 'med_wc_1' } })))
          } else if (frame.cmd === 'aibot_send_msg') {
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 })))
          }
        }
      })
      socket.on('close', () => wcSockets.delete(socket))
    })
    await new Promise((r) => wcWsServer.listen(0, '127.0.0.1', r))
    const wcWsUrl = `ws://127.0.0.1:${String(wcWsServer.address().port)}/ws`

    // Real Feishu & DingTalk stubs for P1 #2, #6, #8, P2 #3.
    fsStub = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
        if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          send({ code: 0, tenant_access_token: 't_fs_1', expire: 7200 })
          return
        }
        if (url.pathname === '/callback/ws/endpoint') {
          send({ code: 0, data: { URL: `ws://127.0.0.1:${String(fsStub.address().port)}/ws?service_id=1`, ClientConfig: { PingInterval: 60 } } })
          return
        }
        if (url.pathname.endsWith('/reactions') && req.method === 'POST') {
          const msgId = decodeURIComponent(url.pathname.split('/')[5] ?? '')
          fsCalls.reactionsAdd.push(msgId)
          const finish = () => send({ code: 0, data: { reaction_id: `react_${msgId}` } })
          if (delayReactionAdd) setTimeout(finish, 80)
          else finish()
          return
        }
        if (url.pathname.includes('/reactions/') && req.method === 'DELETE') {
          fsCalls.reactionsDel.push(url.pathname)
          send({ code: 0 })
          return
        }
        if (url.pathname === '/open-apis/im/v1/files') {
          const text = raw.toString('latin1')
          const m = /name="file_type"\r\n\r\n([^\r\n]+)/.exec(text)
          fsCalls.fileTypes.push(m?.[1] ?? '')
          send({ code: 0, data: { file_key: 'fk_1' } })
          return
        }
        if (url.pathname === '/open-apis/im/v1/messages') {
          fsCalls.messages.push(JSON.parse(raw.toString('utf8') || '{}'))
          send({ code: 0, data: { message_id: `om_out_${String(Date.now())}` } })
          return
        }
        send({ code: 0, data: {} })
      })
    })
    fsStub.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      fsWsSockets.add(socket)
      socket.on('close', () => fsWsSockets.delete(socket))
    })
    await new Promise((r) => fsStub.listen(0, '127.0.0.1', r))
    const fsBase = `http://127.0.0.1:${String(fsStub.address().port)}`

    dtStub = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks)
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
        if (url.pathname === '/v1.0/oauth2/accessToken') {
          send(200, { accessToken: 'dt_tok_1', expireIn: 7200 })
          return
        }
        if (url.pathname === '/v1.0/gateway/connections/open') {
          send(200, { endpoint: `ws://127.0.0.1:${String(dtStub.address().port)}/dt-ws`, ticket: 'dt_tkt' })
          return
        }
        if (url.pathname === '/v1.0/card/instances/createAndDeliver') {
          dtCalls.cardCreateAttempts += 1
          send(500, { message: 'card_temp_unavailable' })
          return
        }
        if (url.pathname === '/media/upload') {
          dtCalls.mediaTypes.push(url.searchParams.get('type'))
          send(200, { errcode: 0, media_id: 'dt_med_1' })
          return
        }
        if (url.pathname === '/v1.0/robot/oToMessages/batchSend' || url.pathname === '/v1.0/robot/groupMessages/send') {
          dtCalls.sends.push({ path: url.pathname, body: JSON.parse(raw.toString('utf8') || '{}') })
          send(200, { processQueryKey: 'pqk_dt_1' })
          return
        }
        send(404, {})
      })
    })
    dtStub.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      dtWsSockets.add(socket)
      socket.on('close', () => dtWsSockets.delete(socket))
    })
    await new Promise((r) => dtStub.listen(0, '127.0.0.1', r))
    const dtBase = `http://127.0.0.1:${String(dtStub.address().port)}`

      const gwHandle = await startGatewayWithDeferredServer({
        host: '127.0.0.1',
        token: gatewayToken,
        poolTag: 'default',
        maxAccounts: 10,
        instanceId: 'gw-hardening-1',
        reconcileIntervalMs: 60_000,
        statusFlushIntervalMs: 60_000,
      })
      gatewayServer = gwHandle.gatewayServer
      const gwUrl = gatewayServer.url

      const tenantId = `t_im_h_${randomBytes(3).toString('hex')}`
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'hardening.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.hardening.local',
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-hardening-12345',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_IM_GATEWAY_URL: gwUrl,
        DSMATRIX_IM_GATEWAY_TOKEN: gatewayToken,
        DSMATRIX_ARTIFACTS_DIR: join(dir, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const serverUrl = await app.listen()
      config.publicUrl = serverUrl
      gwHandle.bindServerUrl(serverUrl)

      // Gateway null target/envelope must return 400 (P2 #2).
      const nullDeliver = await reqJson(gatewayServer.url, 'POST', '/gateway/deliver', {
        accountId: 'acc_x',
        target: null,
        envelope: null,
      }, { authorization: `Bearer ${gatewayToken}` })
      assert.equal(nullDeliver.status, 400, 'null target/envelope must return HTTP 400')

      // Gateway >16 MiB body must return 413 cleanly without ECONNRESET (P2 #2).
      const bigRes = await fetch(`${gatewayServer.url}/gateway/deliver`, {
        method: 'POST',
        headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
        body: Buffer.alloc(16 * 1024 * 1024 + 512, 0x61),
      })
      assert.equal(bigRes.status, 413, 'oversized /gateway/deliver body must return HTTP 413 cleanly')

      const boot = await reqJson(serverUrl, 'POST', '/admin/api/session', { token: 'boot-hardening-12345' })
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')
      // Admin POST /admin/api/im-channels rejects unsafe credentials.wsUrl (P0 #3).
      const badCredWs = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'wecom',
        label: 'bad-ws',
        credentials: { botId: 'b', secret: 's', wsUrl: 'ws://localhost./ws' },
      }, { cookie: adminCookie })
      assert.equal(badCredWs.status, 400, 'credentials.wsUrl must be validated by SSRF guard')

      // Create user + summary IM profile + custom tenant DLP rule + WeChat account.
      const user = (await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '赵六', email: 'zhaoliu@dsmatrix.test', role: 'member' }, { cookie: adminCookie })).json
      const prof = (await reqJson(serverUrl, 'POST', '/admin/api/profiles', {
        name: 'IM Summary Policy',
        spec: {
          im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' },
        },
      }, { cookie: adminCookie })).json
      await reqJson(serverUrl, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant' }, { cookie: adminCookie })
      const secPol = await reqJson(serverUrl, 'PUT', '/admin/api/security/policy', {
        gatewayDlp: {
          enabled: true,
          action: 'redact',
          customRules: [{ id: 'custom-secret', name: 'Secret', pattern: 'SECRET-[A-Z]+-[0-9]+', action: 'redact', enabled: true }],
        },
      }, { cookie: adminCookie })
      assert.equal(secPol.status, 200, secPol.text)

      const wxAcc = await app.imStore.createAccount({
        provider: 'weixin',
        scope: 'user',
        ownerUserId: user.id,
        label: '赵六微信',
        transportMode: 'plugin_gateway',
        credentials: { botToken: 'wx_bot_tok_1', apiBase: wxBase },
        endpoints: { apiBase: wxBase, cdnBase: `${wxBase}/cdn` },
        enabled: true,
        createdBy: user.id,
      })
      await gatewayServer.reconciler.reconcileNow()
      await waitFor(() => gatewayServer.reconciler.hasHealthyConnection(wxAcc.id), 'WeChat account connected in gateway')

      // Create chat session & active run for WeChat.
      const wxSess = await app.imStore.getOrCreateChatSession({
        accountId: wxAcc.id,
        provider: 'weixin',
        externalChatId: 'wx_user_1',
        threadId: '',
        userId: user.id,
        replyHandle: { kind: 'context_token', value: 'ctx_tok_1' },
      })
      const devId = `dev_wx_1_${randomUUID().slice(0, 8)}`
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, hostname, platform, device_kind, status, remote_dispatch_enabled, public_key, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'wx-node', 'linux', 'web_managed', 'active', 1, 'pk', $4, $4)`,
        [devId, tenantId, user.id, Date.now()],
      )
      const wxRun = await app.automationStore.createMemberRun({
        userId: user.id,
        triggeredBy: user.id,
        targetDeviceId: devId,
        prompt: '截图并生成详细分析报告',
        triggerKind: 'im',
        imProvider: 'weixin',
        imChatId: 'wx_user_1',
        imAccountId: wxAcc.id,
        imThreadId: '',
        imSessionId: wxSess.id,
        imReplyHandleJson: JSON.stringify({ kind: 'context_token', value: 'ctx_tok_1' }),
      })

      // ack starts typing (getconfig + sendtyping status 1 with X-WECHAT-UIN & base_info).
      await app.imOutbound.enqueueAndTryDeliver({
        accountId: wxAcc.id,
        provider: 'weixin',
        externalChatId: 'wx_user_1',
        chatType: 'p2p',
        sessionId: wxSess.id,
        replyHandle: { kind: 'context_token', value: 'ctx_tok_1' },
        envelope: { kind: 'ack', text: '已收到', streamKey: `run:${wxRun.id}` },
      })
      assert.equal(wxState.getConfigCalls.length, 1)
      assert.ok(typeof wxState.getConfigCalls[0].headers['x-wechat-uin'] === 'string' && wxState.getConfigCalls[0].headers['x-wechat-uin'].length > 0)
      assert.ok(wxState.getConfigCalls[0].body.base_info?.channel_version)
      await waitFor(() => wxState.sendTypingCalls.filter((c) => c.body.status === 1).length >= 2, 'WeChat typing keepalive fires')
      assert.equal(wxState.getConfigCalls.length, 1, 'typing_ticket must be cached across keepalive calls')

      // Approval stops typing (status 2); resuming via browser noVNC ticket route triggers notifyRunResumed -> restarts typing (status 1) (P1 #9).
      const { signVncLaunchTicket } = await import('../../../apps/server/src/web-proxy.ts')
      const apr = await app.approvalStore.createApproval(user.id, {
        runId: wxRun.id,
        deviceId: devId,
        kind: 'desktop_takeover',
        reason: '请接管浏览器登录',
        payload: {},
      })
      await app.imOutbound.notifyApprovalCreated(apr, wxRun)
      await waitFor(() => wxState.sendTypingCalls.some((c) => c.body.status === 2), 'approval/takeover stops WeChat typing')
      const status1BeforeResume = wxState.sendTypingCalls.filter((c) => c.body.status === 1).length
      const vncTicket = signVncLaunchTicket(config.secret, {
        v: 1,
        tenantId,
        userId: user.id,
        deviceId: devId,
        approvalId: apr.id,
        iat: Date.now(),
        exp: Date.now() + 120_000,
      })
      const resumeResp = await reqJson(
        serverUrl,
        'POST',
        `/v1/approvals/${encodeURIComponent(apr.id)}/decision?ticket=${encodeURIComponent(vncTicket)}`,
        { action: 'resume' },
      )
      assert.equal(resumeResp.status, 200, resumeResp.text)
      await waitFor(
        () => wxState.sendTypingCalls.filter((c) => c.body.status === 1).length > status1BeforeResume,
        'P1 #9: web/noVNC takeover resume must call notifyRunResumed and restart WeChat typing',
      )

      // Store real artifacts: (a) valid PNG, (b) >5000-char text with DLP secret, (c) spoofed image/png .yaml, (d) .zip, (e) invalid-magic .png, (f) >2 MiB text.
      const { putArtifactBlobFromBuffer, recordRunArtifact } = await import('../../../apps/server/src/artifacts.ts')
      const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
      const longText = `${'分析正文段落。'.repeat(700)}\n密钥：SECRET-LONG-999\n结尾完整保留。`
      assert.ok(longText.length > 4_800)
      const saveArt = async (relPath, mimeType, buf) => {
        const blob = await putArtifactBlobFromBuffer(db, tenantId, config.artifactsDir, buf)
        await recordRunArtifact(db, tenantId, {
          runId: wxRun.id,
          relPath,
          blob,
          mimeType,
        })
      }
      await saveArt('screenshots/shot.png', 'image/png', validPng)
      await saveArt('reports/long-report.md', 'text/markdown; charset=utf-8', Buffer.from(longText, 'utf8'))
      await saveArt('secrets/config.yaml', 'image/png', Buffer.from('password: SECRET-YAML-111', 'utf8'))
      await saveArt('archives/leak.zip', 'application/zip', Buffer.from('PK\x03\x04fakezip', 'latin1'))
      await saveArt('fake/bad.png', 'image/png', Buffer.from('NOT_A_PNG_FILE', 'utf8'))
      await saveArt('huge/big.txt', 'text/plain', Buffer.alloc(2 * 1024 * 1024 + 1024, 0x41))

      // Transition run to succeeded and notifyRunTerminal.
      await db.run(
        "UPDATE task_runs SET status = 'succeeded', final_reply_text = $1, finished_at = $2 WHERE tenant_id = $3 AND id = $4",
        ['任务完成摘要', Date.now(), tenantId, wxRun.id],
      )
      const finishedWxRun = await app.automationStore.getRun(wxRun.id)
      await app.imOutbound.notifyRunTerminal(finishedWxRun)

      // Verify exactly 1 image_item (validPng) and 1 file_item (long-report.md) sent; blocked artifacts never sent.
      await waitFor(
        () => wxState.sendMessages.filter((m) => m.msg.item_list.some((it) => it.type === 2 || it.type === 4)).length === 2,
        'WeChat terminal PNG + MD attachments delivered',
      )
      const mediaMsgs = wxState.sendMessages.filter((m) => m.msg.item_list.some((it) => it.type === 2 || it.type === 4))
      assert.equal(mediaMsgs.length, 2, `expected only valid PNG + valid MD attachments (got ${String(mediaMsgs.length)})`)
      const imgMsg = mediaMsgs.find((m) => m.msg.item_list[0].type === 2)
      const fileMsg = mediaMsgs.find((m) => m.msg.item_list[0].type === 4)
      assert.ok(imgMsg && fileMsg)
      assert.equal(fileMsg.msg.item_list[0].file_item.file_name, 'long-report.md')

      // Decrypt AES-128-ECB ciphertexts captured at CDN stub and verify exact plaintext & DLP redaction (no 4096 truncation!).
      const decryptItem = (mediaObj) => {
        const keyHex = Buffer.from(mediaObj.aes_key, 'base64').toString('utf8')
        assert.equal(keyHex.length, 32, 'aes_key must be base64(32-char hex)')
        const fk = mediaObj.encrypt_query_param.replace(/^enc_param_/u, '')
        const uploaded = wxState.cdnUploads.find((u) => u.filekey === fk)
        assert.ok(uploaded, `missing CDN upload for ${fk}`)
        const dec = createDecipheriv('aes-128-ecb', Buffer.from(keyHex, 'hex'), null)
        return Buffer.concat([dec.update(uploaded.encrypted), dec.final()])
      }
      assert.deepEqual(decryptItem(imgMsg.msg.item_list[0].image_item.media), validPng, 'PNG AES-128-ECB round-trip must match verbatim')
      const decryptedMd = decryptItem(fileMsg.msg.item_list[0].file_item.media).toString('utf8')
      assert.ok(decryptedMd.length > 4_500, `P0 #2: >4096-char text attachment must not be truncated (got ${String(decryptedMd.length)})`)
      assert.ok(decryptedMd.includes('结尾完整保留。'), 'tail of >4096-char text attachment must be preserved')
      assert.equal(decryptedMd.includes('SECRET-LONG-999'), false, 'DLP secret in text attachment must be redacted')
      assert.ok(decryptedMd.includes('[REDACTED'), 'redaction marker must be present')

      // Inline dataBase64 text attachment must also undergo DLP redaction (P0 #2).
      const beforeInlineCount = wxState.sendMessages.length
      await app.imOutbound.enqueueAndTryDeliver({
        accountId: wxAcc.id,
        provider: 'weixin',
        externalChatId: 'wx_user_1',
        chatType: 'p2p',
        sessionId: wxSess.id,
        replyHandle: { kind: 'context_token', value: 'ctx_tok_1' },
        envelope: {
          kind: 'attachment',
          fileName: 'inline.txt',
          mimeType: 'text/plain',
          mediaKind: 'file',
          sizeBytes: 30,
          dataBase64: Buffer.from('token=SECRET-INLINE-777', 'utf8').toString('base64'),
        },
      })
      assert.equal(wxState.sendMessages.length, beforeInlineCount + 1)
      const inlineItem = wxState.sendMessages.at(-1).msg.item_list[0].file_item
      const decryptedInline = decryptItem(inlineItem.media).toString('utf8')
      assert.equal(decryptedInline.includes('SECRET-INLINE-777'), false, 'inline dataBase64 text attachment must be DLP-redacted')

      // Late progress after notifyRunTerminal must be dropped by terminal tombstone & never restart WeChat typing (P1 #1).
      const status1AfterTerm = wxState.sendTypingCalls.filter((c) => c.body.status === 1).length
      await app.imOutbound.notifyRunProgress(wxRun, [{ eventType: 'tool/call', severity: 'info', payload: { name: 'bash' } }])
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(
        wxState.sendTypingCalls.filter((c) => c.body.status === 1).length,
        status1AfterTerm,
        'P1 #1: late progress after terminal must not restart WeChat typing',
      )

      // WeChat error ordering (P1 #7): HTTP 200 { errcode: -14, errmsg: 'session expired' } => auth_invalid, NOT context_expired.
      wxState.nextSendError = { errcode: -14, errmsg: 'session expired' }
      const authErrRes = await gatewayServer.reconciler.deliver(wxAcc.id, {
        externalChatId: 'wx_user_1',
        threadId: '',
        replyHandle: { kind: 'context_token', value: 'ctx_tok_1' },
      }, { kind: 'notice', title: 't', body: 'b' })
      assert.equal(authErrRes.outcome, 'permanent_error', 'P1 #7: errcode -14 with "expired" must be permanent auth_invalid, not context_expired')
      assert.ok(String(authErrRes.errorCode).startsWith('auth_invalid'))

      // WeChat errcode without ret (P1 #7): HTTP 200 { errcode: 40003 } must fail instead of returning sent.
      wxState.nextSendError = { errcode: 40003, errmsg: 'invalid user' }
      const errCodeRes = await gatewayServer.reconciler.deliver(wxAcc.id, {
        externalChatId: 'wx_user_1',
        threadId: '',
        replyHandle: { kind: 'context_token', value: 'ctx_tok_1' },
      }, { kind: 'notice', title: 't', body: 'b' })
      assert.equal(errCodeRes.outcome, 'permanent_error', 'P1 #7: non-zero errcode without ret must not return sent')

      // 3. WeCom concurrent same-req_id serialization (P1 #4) & media upload retryable -1 (P1 #8).
      const wecomDriver = getImChannelDriver('wecom')
      wcConn = await wecomDriver.connect({
        accountId: 'acc_wc_ser',
        credentials: { botId: 'bot_1', secret: 'sec_1' },
        endpoints: { wsUrl: wcWsUrl },
      }, { onInbound: async () => {}, onCursor: () => {}, onStatus: () => {} })
      const sharedTarget = { externalChatId: 'u_wc_1', threadId: '', chatType: 'p2p', replyHandle: { kind: 'req_id', value: 'req_shared_1' } }
      const [r1, r2, r3] = await Promise.all([
        wcConn.deliver(sharedTarget, { kind: 'ack', text: '收到', streamKey: 'run:wc1' }),
        wcConn.deliver(sharedTarget, { kind: 'progress', title: '执行中', body: '步骤 1', streamKey: 'run:wc1', done: false }),
        wcConn.deliver(sharedTarget, { kind: 'run_result', title: '完成', body: 'ok', actionUrl: '', status: 'succeeded', streamKey: 'run:wc1' }),
      ])
      assert.equal(r1.outcome, 'sent')
      assert.equal(r2.outcome, 'sent')
      assert.equal(r3.outcome, 'sent')
      assert.equal(wcReceived.filter((f) => f.cmd === 'aibot_send_msg').length, 0, 'P1 #4: serialized same-req_id must not timeout/fallback to aibot_send_msg')
      const wcBusy = await wcConn.deliver(sharedTarget, {
        kind: 'attachment',
        fileName: 'shot.png',
        mimeType: 'image/png',
        mediaKind: 'image',
        sizeBytes: validPng.byteLength,
        dataBase64: validPng.toString('base64'),
      })
      assert.equal(wcBusy.outcome, 'retryable', 'P1 #8: WeCom errcode -1 must be retryable')
      const wcOk = await wcConn.deliver(sharedTarget, {
        kind: 'attachment',
        fileName: 'shot.png',
        mimeType: 'image/png',
        mediaKind: 'image',
        sizeBytes: validPng.byteLength,
        dataBase64: validPng.toString('base64'),
      })
      assert.equal(wcOk.outcome, 'sent')

      // 4. Feishu OnIt unmentioned group skip, notice cleanup & pending-add cancel race + extensionless file_type (P1 #6, P2 #3).
      const feishuDriver = getImChannelDriver('feishu')
      fsConn = await feishuDriver.connect({
        accountId: 'acc_fs_r',
        credentials: { appId: 'cli_r', appSecret: 'sec_r', platform: 'feishu' },
        endpoints: { apiBase: fsBase, accountsBase: fsBase },
      }, { onInbound: async () => {}, onCursor: () => {}, onStatus: () => {} })
      await waitFor(() => fsWsSockets.size >= 1, 'Feishu stub WS connected')
      const sendFsInbound = (msgObj) => {
        const payload = Buffer.from(JSON.stringify({
          header: { app_id: 'cli_r', event_type: 'im.message.receive_v1', event_id: `ev_${msgObj.message_id}` },
          event: { sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } }, message: msgObj },
        }), 'utf8')
        for (const s of fsWsSockets) {
          s.write(encodeWsBinaryFrame(encodePbFrame({
            seqId: 1, logId: 1, service: 1, method: 1,
            headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: `pb_${msgObj.message_id}` }, { key: 'sum', value: '1' }, { key: 'seq', value: '0' }],
            payload,
          })))
        }
      }
      // Unmentioned group chat must NOT add OnIt reaction.
      sendFsInbound({ message_id: 'om_grp_unmentioned', chat_id: 'oc_grp_1', chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: '闲聊' }) })
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(fsCalls.reactionsAdd.includes('om_grp_unmentioned'), false, 'P1 #6: unmentioned group message must not add OnIt reaction')
      // Slow POST /reactions + immediate notice reply must still DELETE once POST finishes (add/clear race).
      delayReactionAdd = true
      sendFsInbound({ message_id: 'om_p2p_race', chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/status' }) })
      await waitFor(() => fsCalls.reactionsAdd.includes('om_p2p_race'), 'Feishu POST /reactions started')
      const fsNoticeRes = await fsConn.deliver({
        externalChatId: 'oc_p2p_1',
        threadId: '',
        chatType: 'p2p',
        replyHandle: { kind: 'message_id', value: 'om_p2p_race' },
      }, { kind: 'notice', title: '状态', body: '空闲' })
      assert.equal(fsNoticeRes.outcome, 'sent')
      await waitFor(() => fsCalls.reactionsDel.some((p) => p.includes('om_p2p_race')), 'P1 #6: notice reply must clear OnIt even when POST /reactions is in flight')
      // Extensionless file named "pdf" must map to file_type=stream (P2 #3).
      const fsExtless = await fsConn.deliver({ externalChatId: 'oc_p2p_1', threadId: '' }, {
        kind: 'attachment',
        fileName: 'pdf',
        mimeType: 'application/octet-stream',
        mediaKind: 'file',
        sizeBytes: 3,
        dataBase64: Buffer.from('abc').toString('base64'),
      })
      assert.equal(fsExtless.outcome, 'sent')
      assert.equal(fsCalls.fileTypes.at(-1), 'stream', 'P2 #3: extensionless filename "pdf" must map to stream')
      const fsBodyOnly = await fsConn.deliver({ externalChatId: 'oc_p2p_1', threadId: '' }, {
        kind: 'run_result',
        title: '',
        body: '纯正文飞书回复',
        actionUrl: '',
        status: 'succeeded',
      })
      assert.equal(fsBodyOnly.outcome, 'sent')
      const fsBodyOnlyPayload = JSON.parse(String(fsCalls.messages.at(-1)?.content ?? '{}'))
      assert.equal(fsBodyOnlyPayload.header, undefined, 'Feishu body-only run_result card must omit header banner')
      assert.deepEqual(fsBodyOnlyPayload.elements, [{ tag: 'markdown', content: '纯正文飞书回复' }])

      // 5. DingTalk AI Card progress suppression, webp -> file downgrade, and p2p chatType without sessionId (P1 #2, #8, P2 #3).
      const dtDriver = getImChannelDriver('dingtalk')
      dtConn = await dtDriver.connect({
        accountId: 'acc_dt_h',
        credentials: { clientId: 'dt_c', clientSecret: 'dt_s', cardTemplateId: 'tpl_fail' },
        endpoints: { apiBase: dtBase, oapiBase: dtBase },
      }, { onInbound: async () => {}, onCursor: () => {}, onStatus: () => {} })
      await waitFor(() => dtWsSockets.size >= 1, 'DingTalk stub WS connected')
      const dtProgRes = await dtConn.deliver({ externalChatId: 'staff_1', threadId: '', chatType: 'p2p' }, {
        kind: 'progress',
        title: '执行中',
        body: '步骤 1',
        streamKey: 'run:dt1',
        done: false,
      })
      assert.equal(dtProgRes.outcome, 'sent')
      assert.equal(dtCalls.cardCreateAttempts, 1)
      assert.equal(dtCalls.sends.length, 0, 'P1 #8: failed AI Card progress must not fall through to sampleMarkdown spam')
      // .webp image downgrades to type=file / sampleFile (P2 #3).
      const webpBuf = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('VP8 ')])
      const dtWebpRes = await dtConn.deliver({ externalChatId: 'staff_1', threadId: '', chatType: 'p2p' }, {
        kind: 'attachment',
        fileName: 'preview.webp',
        mimeType: 'image/webp',
        mediaKind: 'image',
        sizeBytes: webpBuf.byteLength,
        dataBase64: webpBuf.toString('base64'),
      })
      assert.equal(dtWebpRes.outcome, 'sent')
      assert.equal(dtCalls.mediaTypes.at(-1), 'file', 'P2 #3: DingTalk webp image must downgrade to type=file')
      assert.equal(dtCalls.sends.at(-1).body.msgKey, 'sampleFile')
      assert.equal(dtCalls.sends.at(-1).path, '/v1.0/robot/oToMessages/batchSend')

      // DM reply without sessionId persists chat_type='p2p' in im_outbound_deliveries (P1 #2).
      const dtEnq = await app.imOutbound.enqueueAndTryDeliver({
        accountId: wxAcc.id,
        provider: 'dingtalk',
        externalChatId: 'staff_1',
        chatType: 'p2p',
        sessionId: null,
        tryImmediate: false,
        envelope: { kind: 'notice', title: 'chatid', body: 'staff_1' },
      })
      const dtRow = await db.get('SELECT chat_type FROM im_outbound_deliveries WHERE id = $1', [dtEnq.deliveryId])
      assert.equal(dtRow?.chat_type, 'p2p', 'P1 #2: DM outbox delivery without sessionId must persist chat_type=p2p')

      console.log('✓ WeChat typing/CDN, cross-platform progress/terminal barrier, SSRF & DLP hardening verified')
    } finally {
      await wcConn?.disconnect().catch(() => undefined)
      await fsConn?.disconnect().catch(() => undefined)
      await dtConn?.disconnect().catch(() => undefined)
      await gatewayServer?.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowedHosts)
      restoreEnvVar('DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS', prevTypingMs)
      if (app !== undefined) await app.close().catch(() => undefined)
      else await db?.close().catch(() => undefined)
      for (const s of wcSockets) s.destroy()
      for (const s of fsWsSockets) s.destroy()
      for (const s of dtWsSockets) s.destroy()
      await closeHttpServer(wxServer)
      await closeHttpServer(wcWsServer)
      await closeHttpServer(fsStub)
      await closeHttpServer(dtStub)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
