import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { MAX_QUESTION_REPLY_CHARS, parseQuestionTextReplyToAnswers } from '@dsmatrix/protocol'
import { parseImCommand } from '@dsmatrix/im-adapters'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import {
  WS_GUID,
  closeHttpServer,
  decodeWsFrames,
  encodePbFrame,
  encodeWsBinaryFrame,
  encodeWsTextFrame,
  reqJson,
  restoreEnvVar,
  startGatewayWithDeferredServer,
  waitFor,
} from './stubs.mjs'

const POSTER_QUESTIONS = [
  {
    id: 'topic',
    header: '主题',
    question: '海报的主题/用途是什么？',
    options: [
      { label: '活动宣传（如活动/讲座/聚会）', description: '需要活动名称、时间、地点、主办方等文案' },
      { label: '产品/业务推广', description: '需要产品或服务亮点、联系方式' },
      { label: '招聘/招募', description: '需要岗位、要求、投递方式' },
      { label: '节日/问候/个人展示', description: '偏视觉表达，文案较少' },
    ],
  },
  {
    id: 'audience',
    header: '受众',
    question: '目标受众是谁？',
    options: [
      { label: '企业客户' },
      { label: '开发者' },
      { label: '大众消费者' },
    ],
  },
  {
    id: 'channels',
    header: '渠道',
    question: '计划投放哪些渠道？',
    multiSelect: true,
    options: [
      { label: '朋友圈' },
      { label: '公众号' },
      { label: '线下易拉宝' },
    ],
  },
  {
    id: 'notes',
    header: '补充',
    question: '还有其他文案或尺寸要求吗？',
  },
]

export function registerUserQuestionsTests(sharedServerSecret) {
  test('IM user_question round-trip across WeChat, WeCom, Feishu, and DingTalk (full questions, P2P direct reply, context_token refresh, CUA approval guard)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-uq-'))
    const tenantId = `t_im_uq_${randomBytes(4).toString('hex')}`
    const gatewayToken = 'uq-gateway-token-0123456789abcdef0123'
    const prevAllowedHosts = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    const prevTypingMs = process.env['DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS']

    const wxState = {
      inboundQueue: [],
      sendMessages: [],
      sendTypingCalls: [],
      expireOnceSubstring: null,
    }
    const wcState = {
      sockets: new Set(),
      sentFrames: [],
    }
    const fsState = {
      sockets: new Set(),
      sentMessages: [],
      threadReplies: [],
    }
    const dtState = {
      sockets: new Set(),
      webhookCalls: [],
      expiredWebhookCalls: [],
      proactiveCalls: [],
    }

    const wxTimers = new Set()
    let wxServer
    let wcServer
    let fsServer
    let dtServer
    let orchServer
    let db
    let app
    let gatewayServer

    try {
      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
      process.env['DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS'] = '250'

      wxServer = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, obj) => {
            if (res.writableEnded) return
            const b = Buffer.from(JSON.stringify(obj), 'utf8')
            res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.byteLength) })
            res.end(b)
          }
          if (url.pathname === '/ilink/bot/getupdates') {
            if (wxState.inboundQueue.length > 0) {
              const msgs = wxState.inboundQueue.splice(0)
              send(200, { ret: 0, msgs, get_updates_buf: `buf_${String(Date.now())}` })
              return
            }
            const timer = setTimeout(() => {
              wxTimers.delete(timer)
              const msgs = wxState.inboundQueue.splice(0)
              send(200, { ret: 0, msgs, get_updates_buf: `buf_${String(Date.now())}` })
            }, 80)
            timer.unref?.()
            wxTimers.add(timer)
            res.once('close', () => {
              clearTimeout(timer)
              wxTimers.delete(timer)
            })
            return
          }
          if (url.pathname === '/ilink/bot/getconfig') {
            send(200, { ret: 0, typing_ticket: 'tkt_wx_uq_1' })
            return
          }
          if (url.pathname === '/ilink/bot/sendtyping') {
            wxState.sendTypingCalls.push(JSON.parse(raw || '{}'))
            send(200, { ret: 0 })
            return
          }
          if (url.pathname === '/ilink/bot/sendmessage') {
            const payload = JSON.parse(raw || '{}')
            wxState.sendMessages.push(payload)
            const msgText = payload?.msg?.item_list?.[0]?.text_item?.text ?? ''
            if (wxState.expireOnceSubstring !== null && msgText.includes(wxState.expireOnceSubstring)) {
              wxState.expireOnceSubstring = null
              send(200, { errcode: -14001, errmsg: 'context_token expired' })
              return
            }
            send(200, { ret: 0, message_id: `wx_out_${String(wxState.sendMessages.length)}` })
            return
          }
          send(404, { ret: 404 })
        })
      })
      await new Promise((r) => wxServer.listen(0, '127.0.0.1', r))
      const wxBase = `http://127.0.0.1:${wxServer.address().port}`

      wcServer = createServer((_req, res) => {
        res.writeHead(404).end()
      })
      wcServer.on('upgrade', (req, socket) => {
        const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        wcState.sockets.add(socket)
        let buf = Buffer.alloc(0)
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk])
          const parsed = decodeWsFrames(buf)
          buf = parsed.rest
          for (const f of parsed.frames) {
            if (f.opcode === 0x8) { socket.end(); return }
            if (f.opcode !== 0x1) continue
            const frame = JSON.parse(f.payload.toString('utf8'))
            wcState.sentFrames.push(frame)
            if (frame.cmd === 'aibot_subscribe') {
              socket.write(encodeWsTextFrame(JSON.stringify({ cmd: 'aibot_subscribe', headers: { req_id: frame.headers?.req_id }, errcode: 0, errmsg: 'ok' })))
            } else if (frame.cmd === 'ping') {
              socket.write(encodeWsTextFrame(JSON.stringify({ cmd: 'pong', headers: { req_id: frame.headers?.req_id } })))
            } else if (frame.cmd === 'aibot_send_msg' || frame.cmd === 'aibot_respond_msg') {
              socket.write(encodeWsTextFrame(JSON.stringify({ cmd: frame.cmd, headers: { req_id: frame.headers?.req_id }, errcode: 0, errmsg: 'ok' })))
            }
          }
        })
        socket.on('close', () => wcState.sockets.delete(socket))
      })
      await new Promise((r) => wcServer.listen(0, '127.0.0.1', r))
      const wcWsUrl = `ws://127.0.0.1:${wcServer.address().port}/wc-ws`

      fsServer = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, obj) => {
            const b = Buffer.from(JSON.stringify(obj), 'utf8')
            res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.byteLength) })
            res.end(b)
          }
          if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            send(200, { code: 0, tenant_access_token: 'fs_tok_uq', expire: 7200 })
            return
          }
          if (url.pathname === '/open-apis/bot/v3/info') {
            send(200, { code: 0, bot: { open_id: 'ou_bot_fs_uq' } })
            return
          }
          if (url.pathname === '/callback/ws/endpoint') {
            send(200, { code: 0, data: { URL: `ws://127.0.0.1:${fsServer.address().port}/fs-ws?service_id=1`, ClientConfig: { PingInterval: 60 } } })
            return
          }
          if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/u.test(url.pathname) && req.method === 'POST') {
            fsState.threadReplies.push({ path: url.pathname, body: JSON.parse(raw || '{}') })
            send(200, { code: 0, data: { message_id: `om_thread_${String(fsState.threadReplies.length)}` } })
            return
          }
          if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
            fsState.sentMessages.push({ query: url.search, body: JSON.parse(raw || '{}') })
            send(200, { code: 0, data: { message_id: `om_msg_${String(fsState.sentMessages.length)}` } })
            return
          }
          send(200, { code: 0, data: {} })
        })
      })
      fsServer.on('upgrade', (req, socket) => {
        const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        fsState.sockets.add(socket)
        socket.on('data', () => undefined)
        socket.on('close', () => fsState.sockets.delete(socket))
      })
      await new Promise((r) => fsServer.listen(0, '127.0.0.1', r))
      const fsBase = `http://127.0.0.1:${fsServer.address().port}`

      dtServer = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, obj) => {
            const b = Buffer.from(JSON.stringify(obj), 'utf8')
            res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.byteLength) })
            res.end(b)
          }
          if (url.pathname === '/v1.0/oauth2/accessToken') {
            send(200, { accessToken: 'dt_tok_uq', expireIn: 7200 })
            return
          }
          if (url.pathname === '/v1.0/gateway/connections/open') {
            send(200, { endpoint: `ws://127.0.0.1:${dtServer.address().port}/dt-ws`, ticket: 'dt_tkt_uq' })
            return
          }
          if (url.pathname === '/session-webhook') {
            dtState.webhookCalls.push(JSON.parse(raw || '{}'))
            send(200, { errcode: 0, errmsg: 'ok' })
            return
          }
          if (url.pathname === '/session-webhook-expired') {
            dtState.expiredWebhookCalls.push(JSON.parse(raw || '{}'))
            send(200, { errcode: 0, errmsg: 'ok' })
            return
          }
          if (url.pathname === '/v1.0/robot/messageFiles/download') {
            send(200, { downloadUrl: `http://127.0.0.1:${dtServer.address().port}/files/tiny.png` })
            return
          }
          if (url.pathname === '/files/tiny.png') {
            const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64')
            res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.byteLength) })
            res.end(png)
            return
          }
          if (url.pathname === '/v1.0/robot/oToMessages/batchSend' || url.pathname === '/v1.0/robot/groupMessages/send') {
            dtState.proactiveCalls.push({ path: url.pathname, body: JSON.parse(raw || '{}') })
            send(200, { processQueryKey: 'pqk_uq_1' })
            return
          }
          send(200, { errcode: 0 })
        })
      })
      dtServer.on('upgrade', (req, socket) => {
        const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        dtState.sockets.add(socket)
        socket.on('data', () => undefined)
        socket.on('close', () => dtState.sockets.delete(socket))
      })
      await new Promise((r) => dtServer.listen(0, '127.0.0.1', r))
      const dtBase = `http://127.0.0.1:${dtServer.address().port}`

      orchServer = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, status: 'running' }))
      })
      await new Promise((r) => orchServer.listen(0, '127.0.0.1', r))
      const orchUrl = `http://127.0.0.1:${orchServer.address().port}`

      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'server.db')}`
      const gwHandle = await startGatewayWithDeferredServer({
        host: '127.0.0.1',
        token: gatewayToken,
        poolTag: 'default',
        maxAccounts: 20,
        instanceId: 'im-gw-uq-1',
        reconcileIntervalMs: 250,
        statusFlushIntervalMs: 120,
      })
      gatewayServer = gwHandle.gatewayServer

      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.test.local',
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-im-uq',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: orchUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: 'orch-uq-token-0123456789abcdef0123456789abcdef',
        DSMATRIX_IM_GATEWAY_URL: gatewayServer.url,
        DSMATRIX_IM_GATEWAY_TOKEN: gatewayToken,
        DSMATRIX_DATA_DIR: join(dir, 'data'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const serverUrl = await app.listen()
      config.publicUrl = serverUrl
      gwHandle.bindServerUrl(serverUrl)

      const user = await app.store.createUser({ email: 'uq-member@example.com', name: '张晓明', role: 'member' })
      const devId = `dev_uq_${randomBytes(4).toString('hex')}`
      const nowMs = Date.now()
      await db.run(
        "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'ws-uq', 'web_managed', 1, 'active', $4, $4)",
        [devId, tenantId, user.id, nowMs],
      )
      const wsId = `ws_uq_${randomBytes(4).toString('hex')}`
      await db.run(
        "INSERT INTO web_workspaces (id, tenant_id, user_id, device_id, workspace_kind, status, volume_ref, internal_endpoint, disk_quota_bytes, memory_limit_bytes, last_active_at, started_at, updated_at) VALUES ($1, $2, $3, $4, 'web', 'running', $5, 'http://127.0.0.1:19999', 1000000, 1000000, $6, $6, $6)",
        [wsId, tenantId, user.id, devId, `dsmatrix-ws-${wsId}`, nowMs],
      )
      const boot = await reqJson(serverUrl, 'POST', '/admin/api/session', { token: 'boot-im-uq' })
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')
      const profRes = await reqJson(serverUrl, 'POST', '/admin/api/profiles', {
        name: 'IM User Question Policy',
        spec: {
          im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' },
        },
      }, { cookie: adminCookie })
      assert.equal(profRes.status, 200, profRes.text)
      await reqJson(serverUrl, 'POST', '/admin/api/bindings', { profileId: profRes.json.id, targetType: 'tenant' }, { cookie: adminCookie })

      // Register all 4 IM accounts & bind user links.
      const wxAcc = await app.imStore.createAccount({
        provider: 'weixin',
        scope: 'user',
        ownerUserId: user.id,
        label: '个人微信-张晓明',
        transportMode: 'plugin_gateway',
        credentials: { botToken: 'wx_tok_uq', apiBase: wxBase, ilinkUserId: 'wx_uq_user' },
        endpoints: { apiBase: wxBase, cdnBase: `${wxBase}/cdn` },
        enabled: true,
        createdBy: user.id,
      })
      const wcAcc = await app.imStore.createAccount({
        provider: 'wecom',
        scope: 'tenant',
        label: '企业微信问答机器人',
        transportMode: 'plugin_gateway',
        credentials: { botId: 'wc_bot_uq', secret: 'wc_sec_uq', wsUrl: wcWsUrl },
        enabled: true,
      })
      const fsAcc = await app.imStore.createAccount({
        provider: 'feishu',
        scope: 'tenant',
        label: '飞书问答机器人',
        transportMode: 'plugin_gateway',
        credentials: { appId: 'cli_fs_uq', appSecret: 'sec_fs_uq', platform: 'feishu' },
        endpoints: { apiBase: fsBase, accountsBase: fsBase },
        enabled: true,
      })
      const dtAcc = await app.imStore.createAccount({
        provider: 'dingtalk',
        scope: 'tenant',
        label: '钉钉问答机器人',
        transportMode: 'plugin_gateway',
        credentials: { clientId: 'dt_cid_uq', clientSecret: 'dt_csec_uq', robotCode: 'dt_cid_uq' },
        endpoints: { apiBase: dtBase, oapiBase: dtBase },
        enabled: true,
      })
      await app.imStore.upsertUserLink('wecom', 'wc_uq_user', user.id, 'bind_code')
      await app.imStore.upsertUserLink('feishu', 'ou_fs_uq_user', user.id, 'bind_code')
      await app.imStore.upsertUserLink('dingtalk', 'dt_uq_user', user.id, 'bind_code')

      await gatewayServer.reconciler.reconcileNow()
      await waitFor(() => wcState.sockets.size > 0 && fsState.sockets.size > 0 && dtState.sockets.size > 0, 'all WS channels connected')
      await waitFor(() => gatewayServer.reconciler.hasHealthyConnection(wxAcc.id), 'WeChat connected')

      // --- 1. WeChat P2P: multi-question delivery + direct text reply + typing restart + CUA approval guard + /answer context_token refresh ---
      const wxSess = await app.imStore.getOrCreateChatSession({
        accountId: wxAcc.id,
        provider: 'weixin',
        externalChatId: 'wx_uq_user',
        threadId: '',
        userId: user.id,
        replyHandle: { kind: 'context_token', value: 'ctx_wx_initial_1' },
      })
      const wxRun = await app.automationStore.createMemberRun({
        userId: user.id,
        triggeredBy: user.id,
        targetDeviceId: devId,
        prompt: '帮我设计一张活动海报',
        triggerKind: 'im',
        imProvider: 'weixin',
        imChatId: 'wx_uq_user',
        imAccountId: wxAcc.id,
        imSessionId: wxSess.id,
        imReplyHandleJson: JSON.stringify({ kind: 'context_token', value: 'ctx_wx_initial_1' }),
      })
      await app.imStore.updateChatSession(wxSess.id, { activeRunId: wxRun.id, lastRunId: wxRun.id })
      await db.run("UPDATE task_runs SET status = 'running', started_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), tenantId, wxRun.id])

      await app.imOutbound.enqueueAndTryDeliver({
        accountId: wxAcc.id,
        provider: 'weixin',
        externalChatId: 'wx_uq_user',
        chatType: 'p2p',
        sessionId: wxSess.id,
        replyHandle: { kind: 'context_token', value: 'ctx_wx_initial_1' },
        envelope: { kind: 'ack', text: '正在执行', streamKey: `run:${wxRun.id}` },
      })
      await waitFor(() => wxState.sendTypingCalls.some((c) => c.status === 1), 'WeChat typing started')

      const wxApr1 = await app.approvalStore.createApproval(user.id, {
        runId: wxRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: POSTER_QUESTIONS },
      })
      await app.imOutbound.notifyApprovalCreated(wxApr1, wxRun)

      await waitFor(() => wxState.sendMessages.length >= 1, 'WeChat received user_question message')
      const wxOutText = wxState.sendMessages[0]?.msg?.item_list?.[0]?.text_item?.text ?? ''
      assert.equal(wxState.sendMessages[0]?.msg?.context_token, 'ctx_wx_initial_1')
      assert.ok(wxOutText.includes('1/4') && wxOutText.includes('【主题】海报的主题/用途是什么？'), `WeChat must include Q1 header/text: ${wxOutText}`)
      assert.ok(wxOutText.includes('1. 活动宣传（如活动/讲座/聚会） — 需要活动名称、时间、地点、主办方等文案'), 'WeChat must include numbered options with descriptions')
      assert.ok(wxOutText.includes('2/4') && wxOutText.includes('目标受众是谁？'), 'WeChat must include Q2')
      assert.ok(wxOutText.includes('3/4') && wxOutText.includes('（可多选）'), 'WeChat must include Q3 multi-select hint')
      assert.ok(wxOutText.includes('4/4') && wxOutText.includes('还有其他文案或尺寸要求吗？'), 'WeChat must include Q4')
      assert.ok(wxOutText.includes('直接回复本消息即可作答'), 'WeChat P2P must tell user direct reply is supported')
      assert.equal(wxOutText.includes('快捷回复：'), false, 'WeChat P2P user_question must omit redundant slash-command hints')
      assert.equal(wxOutText.includes('/answer '), false, 'WeChat P2P user_question must omit /answer command')
      assert.equal(wxOutText.includes('/console/#/approvals'), false, 'WeChat P2P user_question must not leak admin console URL')
      assert.equal(wxOutText.includes('/app/'), false, 'WeChat P2P untruncated user_question must omit portal URL')
      await waitFor(() => wxState.sendTypingCalls.some((c) => c.status === 2), 'user_question stops WeChat typing while awaiting reply')

      // Direct P2P reply in WeChat (no /answer prefix): numbered + option index + multi-select + skip.
      const typing1BeforeDirect = wxState.sendTypingCalls.filter((c) => c.status === 1).length
      wxState.inboundQueue.push({
        from_user_id: 'wx_uq_user',
        message_id: 'wx_reply_direct_1',
        context_token: 'ctx_wx_fresh_2',
        text: '1. 1\n2. 2\n3. 1, 3\n4. 跳过',
      })
      await waitFor(async () => {
        const refreshed = await app.approvalStore.getApproval(wxApr1.id)
        return refreshed?.status === 'answered'
      }, 'WeChat direct reply answers pending user_question')
      const decidedWx1 = await app.approvalStore.getApproval(wxApr1.id)
      assert.deepEqual(decidedWx1?.decision?.['answers'], [
        { id: 'topic', selected: ['活动宣传（如活动/讲座/聚会）'] },
        { id: 'audience', selected: ['开发者'] },
        { id: 'channels', selected: ['朋友圈', '线下易拉宝'] },
        { id: 'notes', selected: [] },
      ])
      assert.equal(await app.imStore.countSessionQueue(wxSess.id), 0, 'direct question reply must not be queued as a new prompt')
      const updatedWxSess = await app.imStore.getChatSessionById(wxSess.id)
      assert.ok(updatedWxSess?.reply_handle_json?.includes('ctx_wx_fresh_2'), 'WeChat context_token must be updated on direct reply')
      await waitFor(
        () => wxState.sendTypingCalls.filter((c) => c.status === 1).length > typing1BeforeDirect,
        'WeChat typing restarts after direct question answer',
      )

      // Natural-language paragraph reply must NOT mark Q2..Q4 as skipped.
      // Natural-language paragraph with decimals & clock times must NOT be mis-split as numbered answers;
      // verify parser edge cases (O(n) ReDoS, full-width digits, literal "无" option, inline Q1/Q2, multi-select with "/").
      const parseStart = Date.now()
      const redosRes = parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, `a${' '.repeat(60_000)}b`)
      assert.ok(Date.now() - parseStart < 100, 'question text parser must run in linear time (<100ms on 60KB spaces)')
      assert.equal(redosRes.length, 4)
      const decimalRes = parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, '发布 v1 1.0 和 2.0，下午 3:30 评审')
      assert.equal(decimalRes[0]?.custom, '发布 v1 1.0 和 2.0，下午 3:30 评审', 'decimals and times must not split natural prose')
      const dunhaoRes = parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, '1. 选 2、3\n2. 开发者\n3. 朋友圈、公众号\n4. 无')
      assert.equal(dunhaoRes[0]?.custom, '选 2、3')
      assert.deepEqual(dunhaoRes[1]?.selected, ['开发者'])
      assert.deepEqual(dunhaoRes[2]?.selected, ['朋友圈', '公众号'])
      assert.deepEqual(dunhaoRes[3]?.selected, [])
      assert.deepEqual(
        parseQuestionTextReplyToAnswers([{ id: 'opt-none', question: '备注？', options: [{ label: '无' }, { label: '有' }] }], '无'),
        [{ id: 'opt-none', selected: ['无'] }],
        'exact option label "无" must match option instead of skipping',
      )
      assert.deepEqual(
        parseQuestionTextReplyToAnswers([{ id: 'fw', question: '选', options: [{ label: '甲' }, { label: '乙' }] }], '２'),
        [{ id: 'fw', selected: ['乙'] }],
        'full-width digits must match option index',
      )
      assert.deepEqual(
        parseQuestionTextReplyToAnswers([{ id: 'ms', question: '多选', multiSelect: true, options: [{ label: '招聘/招募' }, { label: 'Web App' }] }], '招聘/招募, Web App'),
        [{ id: 'ms', selected: ['招聘/招募', 'Web App'] }],
        'multi-select option labels containing slash and space must remain intact',
      )
      const inlineQ = parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, 'Q1: 1 Q2: 2')
      assert.deepEqual(inlineQ, [
        { id: 'topic', selected: ['活动宣传（如活动/讲座/聚会）'] },
        { id: 'audience', selected: ['开发者'] },
        { id: 'channels', selected: [] },
        { id: 'notes', selected: [] },
      ])
      assert.deepEqual(
        parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, '1. 1 2. 2'),
        [
          { id: 'topic', selected: ['活动宣传（如活动/讲座/聚会）'] },
          { id: 'audience', selected: ['开发者'] },
          { id: 'channels', selected: [] },
          { id: 'notes', selected: [] },
        ],
        'inline bare numbering "1. 1 2. 2" must parse all numbered questions',
      )
      assert.deepEqual(
        parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, '1. 1; 2. 2'),
        [
          { id: 'topic', selected: ['活动宣传（如活动/讲座/聚会）'] },
          { id: 'audience', selected: ['开发者'] },
          { id: 'channels', selected: [] },
          { id: 'notes', selected: [] },
        ],
        'inline bare numbering with semicolons "1. 1; 2. 2" must parse both questions',
      )
      assert.deepEqual(
        parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, '1. 1 2. 2 3. 1, 3 4. 预算2.5万 3:30开场'),
        [
          { id: 'topic', selected: ['活动宣传（如活动/讲座/聚会）'] },
          { id: 'audience', selected: ['开发者'] },
          { id: 'channels', selected: ['朋友圈', '线下易拉宝'] },
          { id: 'notes', selected: [], custom: '预算2.5万 3:30开场' },
        ],
        'inline bare numbering must ignore decimals and clock times inside answers',
      )
      const singleBareLine = parseQuestionTextReplyToAnswers(POSTER_QUESTIONS, '1. 只要一张春季技术沙龙海报')
      assert.equal(singleBareLine[0]?.custom, '1. 只要一张春季技术沙龙海报')
      assert.equal(singleBareLine[1]?.custom, '（见第1题综合回复）', 'single bare-numbered line must not silently drop questions 2..N')

      const longAnswerTail = '尾段第四题答案'
      const longAnswerBody = `${'甲'.repeat(1500)}\n${longAnswerTail}`
      const parsedLongCmd = parseImCommand(`/answer ABCD12 ${longAnswerBody}`)
      assert.equal(parsedLongCmd?.kind, 'approval')
      assert.equal(parsedLongCmd?.action, 'answer')
      assert.equal(parsedLongCmd?.note?.includes(longAnswerTail), true, '/answer must preserve replies longer than 1000 chars up to MAX_QUESTION_REPLY_CHARS')
      assert.equal(parseImCommand(`/answer ABCD12 ${'乙'.repeat(MAX_QUESTION_REPLY_CHARS + 200)}`)?.note?.length, MAX_QUESTION_REPLY_CHARS)

      const wxApr2 = await app.approvalStore.createApproval(user.id, {
        runId: wxRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: POSTER_QUESTIONS },
      })
      const wxMsgBeforeParaReply = wxState.sendMessages.length
      wxState.inboundQueue.push({
        from_user_id: 'wx_uq_user',
        message_id: 'wx_reply_direct_2',
        context_token: 'ctx_wx_fresh_3',
        text: '做一个春季技术沙龙海报，面向开发者，投朋友圈和公众号，竖版科技蓝',
      })
      await waitFor(async () => (await app.approvalStore.getApproval(wxApr2.id))?.status === 'answered', 'WeChat paragraph reply answered')
      await waitFor(() => wxState.sendMessages.length > wxMsgBeforeParaReply, 'WeChat paragraph reply acknowledgement delivered')
      const decidedWx2 = await app.approvalStore.getApproval(wxApr2.id)
      const paraAnswers = decidedWx2?.decision?.['answers']
      assert.equal(paraAnswers?.length, 4)
      assert.equal(paraAnswers?.[0]?.custom, '做一个春季技术沙龙海报，面向开发者，投朋友圈和公众号，竖版科技蓝')
      for (let i = 1; i < 4; i += 1) {
        assert.ok(typeof paraAnswers?.[i]?.custom === 'string' && paraAnswers[i].custom !== '', `Q${String(i + 1)} must not look skipped on paragraph reply`)
      }

      // Security invariant: CUA intent.kind === 'approval' user_question must emit approve/deny/cancel (NOT answer),
      // reject plain P2P text AND /answer bypasses, and only resolve via explicit /approve.
      const wxMsgBeforeCua = wxState.sendMessages.length
      const cuaApr = await app.approvalStore.createApproval(user.id, {
        runId: wxRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: 'Allow clicking submit?',
        payload: {
          questions: [{
            id: 'cua-1',
            question: 'Allow clicking submit?',
            detail: 'Click submit button on ERP',
            options: [{ label: 'Allow' }, { label: 'Deny' }],
            intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
          }],
        },
      })
      await app.imOutbound.notifyApprovalCreated(cuaApr, wxRun)
      await waitFor(() => wxState.sendMessages.length > wxMsgBeforeCua, 'WeChat received CUA approval notification')
      const cuaOutText = wxState.sendMessages.at(-1)?.msg?.item_list?.[0]?.text_item?.text ?? ''
      assert.ok(cuaOutText.includes(`/approve ${cuaApr.shortCode}`), `CUA approval must advertise /approve, got: ${cuaOutText}`)
      assert.ok(cuaOutText.includes(`/reject ${cuaApr.shortCode}`), `CUA approval must advertise /reject, got: ${cuaOutText}`)
      assert.equal(cuaOutText.includes(`/cancel ${cuaApr.shortCode}`), false, 'CUA approval should omit redundant /cancel hint when /reject is shown')
      assert.equal(cuaOutText.includes('/answer '), false, 'CUA approval must NOT advertise /answer')
      assert.equal(cuaOutText.includes('/console/#/approvals'), false, 'personal CUA approval must not leak admin console URL')

      wxState.inboundQueue.push({
        from_user_id: 'wx_uq_user',
        message_id: 'wx_plain_during_cua',
        context_token: 'ctx_wx_fresh_4',
        text: '好的继续',
      })
      await waitFor(async () => (await app.imStore.countSessionQueue(wxSess.id)) === 1, 'plain text during CUA approval must queue instead of approving')
      assert.equal((await app.approvalStore.getApproval(cuaApr.id))?.status, 'pending', 'CUA approval question must remain pending on plain text')
      await app.imStore.clearSessionQueue(wxSess.id)

      const wxMsgBeforeBadAnswer = wxState.sendMessages.length
      wxState.inboundQueue.push({
        from_user_id: 'wx_uq_user',
        message_id: 'wx_cmd_bad_answer_cua',
        context_token: 'ctx_wx_fresh_4b',
        text: `/answer ${cuaApr.shortCode} 1`,
      })
      await waitFor(() => wxState.sendMessages.length > wxMsgBeforeBadAnswer, 'WeChat rejects /answer against CUA approval')
      const badAnswerText = wxState.sendMessages.at(-1)?.msg?.item_list?.[0]?.text_item?.text ?? ''
      assert.equal(badAnswerText.includes('原因：'), false, 'approval error notice must not leak raw internal error code')
      assert.equal(/invalid_|approval_/u.test(badAnswerText), false, `approval error notice must be human-readable Chinese: ${badAnswerText}`)
      assert.ok(badAnswerText.includes('该请求不支持此操作。'), `invalid_decision_action must map to explicit unsupported-action message: ${badAnswerText}`)
      assert.equal((await app.approvalStore.getApproval(cuaApr.id))?.status, 'pending', '/answer must NOT decide CUA approval')

      wxState.inboundQueue.push({
        from_user_id: 'wx_uq_user',
        message_id: 'wx_cmd_approve_cua',
        context_token: 'ctx_wx_fresh_4c',
        text: `/approve ${cuaApr.shortCode}`,
      })
      await waitFor(async () => (await app.approvalStore.getApproval(cuaApr.id))?.status === 'approved', 'explicit /approve resolves CUA approval')

      // Handed-off child run (web -> virtual_desktop) question must still be answerable by P2P direct reply!
      const childRun = await app.automationStore.createMemberRun({
        userId: user.id,
        triggeredBy: user.id,
        targetDeviceId: devId,
        prompt: 'handoff child',
        triggerKind: 'escalation_resume',
        parentRunId: wxRun.id,
        imProvider: 'weixin',
        imChatId: 'wx_uq_user',
        imAccountId: wxAcc.id,
        imSessionId: wxSess.id,
      })
      await db.run("UPDATE task_runs SET status = 'handed_off', handed_off_to_run_id = $1 WHERE tenant_id = $2 AND id = $3", [childRun.id, tenantId, wxRun.id])
      await db.run("UPDATE task_runs SET status = 'running', started_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), tenantId, childRun.id])
      const handedOffApr = await app.approvalStore.createApproval(user.id, {
        runId: childRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: [POSTER_QUESTIONS[0]] },
      })
      wxState.inboundQueue.push({
        from_user_id: 'wx_uq_user',
        message_id: 'wx_reply_handoff_child',
        context_token: 'ctx_wx_handoff_tok',
        text: '1',
      })
      await waitFor(async () => (await app.approvalStore.getApproval(handedOffApr.id))?.status === 'answered', 'P2P direct reply resolves handed_off child run question')
      await db.run("UPDATE task_runs SET status = 'running', handed_off_to_run_id = NULL WHERE tenant_id = $1 AND id = $2", [tenantId, wxRun.id])

      // Explicit /answer <shortCode> must flush waiting_context deliveries BEFORE decision notice & typing restart,
      // refresh WeChat context_token, and parse structured answers.
      const wxApr3 = await app.approvalStore.createApproval(user.id, {
        runId: wxRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: [POSTER_QUESTIONS[0]] },
      })
      wxState.expireOnceSubstring = '挂起旧结果-等待恢复'
      const queuedOld = await app.imOutbound.enqueueAndTryDeliver({
        accountId: wxAcc.id,
        provider: 'weixin',
        externalChatId: 'wx_uq_user',
        chatType: 'p2p',
        sessionId: wxSess.id,
        replyHandle: { kind: 'context_token', value: 'ctx_wx_expired_old' },
        envelope: { kind: 'notice', title: '历史结果', body: '挂起旧结果-等待恢复' },
      })
      await waitFor(async () => {
        const row = await db.get(
          "SELECT status FROM im_outbound_deliveries WHERE tenant_id = $1 AND id = $2 AND status = 'waiting_context'",
          [tenantId, queuedOld.deliveryId],
        )
        return row !== undefined
      }, 'WeChat result transitions to waiting_context before /answer')
      const wxSendBeforeCmd = wxState.sendMessages.length
      const typing1BeforeCmd = wxState.sendTypingCalls.filter((c) => c.status === 1).length
      wxState.inboundQueue.push({
        from_user_id: 'wx_uq_user',
        message_id: 'wx_cmd_answer_3',
        context_token: 'ctx_wx_cmd_token_5',
        text: `/answer ${wxApr3.shortCode} 2`,
      })
      await waitFor(async () => (await app.approvalStore.getApproval(wxApr3.id))?.status === 'answered', 'WeChat /answer shortCode answered')
      const decidedWx3 = await app.approvalStore.getApproval(wxApr3.id)
      assert.deepEqual(decidedWx3?.decision?.['answers'], [{ id: 'topic', selected: ['产品/业务推广'] }])
      const sessAfterCmd = await app.imStore.getChatSessionById(wxSess.id)
      assert.ok(sessAfterCmd?.reply_handle_json?.includes('ctx_wx_cmd_token_5'), '/answer command must refresh WeChat context_token in session')
      await waitFor(() => {
        const recent = wxState.sendMessages.slice(wxSendBeforeCmd)
        const texts = recent.map((m) => m?.msg?.item_list?.[0]?.text_item?.text ?? '')
        return texts.some((t) => t.includes('挂起旧结果-等待恢复')) && texts.some((t) => t.includes('已收到回复'))
      }, 'WeChat /answer flushes waiting_context before sending decision notice')
      const recentWxCmdSends = wxState.sendMessages.slice(wxSendBeforeCmd)
      const flushedIdx = recentWxCmdSends.findIndex((m) => (m?.msg?.item_list?.[0]?.text_item?.text ?? '').includes('挂起旧结果-等待恢复'))
      const noticeIdx = recentWxCmdSends.findIndex((m) => (m?.msg?.item_list?.[0]?.text_item?.text ?? '').includes('已收到回复'))
      assert.ok(flushedIdx >= 0 && noticeIdx > flushedIdx, 'waiting_context delivery must flush strictly before decision notice')
      assert.equal(recentWxCmdSends[flushedIdx]?.msg?.context_token, 'ctx_wx_cmd_token_5')
      assert.equal(recentWxCmdSends[noticeIdx]?.msg?.context_token, 'ctx_wx_cmd_token_5')
      await waitFor(
        () => wxState.sendTypingCalls.filter((c) => c.status === 1).length > typing1BeforeCmd,
        'WeChat typing restarts after /answer flushes waiting_context',
      )

      // --- 2. WeCom P2P: single clean Markdown (no truncated template_card duplicate) + P2P direct reply ---
      const wcSess = await app.imStore.getOrCreateChatSession({
        accountId: wcAcc.id,
        provider: 'wecom',
        externalChatId: 'wc_uq_user',
        threadId: '',
        userId: user.id,
        replyHandle: { kind: 'req_id', value: 'req_wc_uq_1' },
      })
      const wcRun = await app.automationStore.createMemberRun({
        userId: user.id,
        triggeredBy: user.id,
        targetDeviceId: devId,
        prompt: '企微生成海报',
        triggerKind: 'im',
        imProvider: 'wecom',
        imChatId: 'wc_uq_user',
        imAccountId: wcAcc.id,
        imSessionId: wcSess.id,
        imReplyHandleJson: JSON.stringify({ kind: 'req_id', value: 'req_wc_uq_1' }),
      })
      await app.imStore.updateChatSession(wcSess.id, { activeRunId: wcRun.id, lastRunId: wcRun.id })
      await db.run("UPDATE task_runs SET status = 'running', started_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), tenantId, wcRun.id])

      const wcFramesBefore = wcState.sentFrames.length
      const wcApr = await app.approvalStore.createApproval(user.id, {
        runId: wcRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: POSTER_QUESTIONS },
      })
      await app.imOutbound.notifyApprovalCreated(wcApr, wcRun)
      await waitFor(() => wcState.sentFrames.slice(wcFramesBefore).some((f) => f.cmd === 'aibot_send_msg'), 'WeCom received user_question')
      const wcNewSends = wcState.sentFrames.slice(wcFramesBefore).filter((f) => f.cmd === 'aibot_send_msg')
      assert.equal(wcNewSends.length, 1, 'WeCom user_question must send a single Markdown message instead of truncated card + duplicate')
      assert.equal(wcNewSends[0]?.body?.msgtype, 'markdown')
      const wcMd = wcNewSends[0]?.body?.markdown?.content ?? ''
      assert.ok(wcMd.includes('1/4') && wcMd.includes('4/4') && wcMd.includes('活动宣传'), `WeCom markdown must include all questions: ${wcMd}`)
      assert.equal(wcMd.includes('快捷回复：'), false, 'WeCom P2P user_question must omit slash-command hints')
      assert.equal(wcMd.includes('/console/#/approvals'), false, 'WeCom P2P user_question must not leak console URL')
      assert.equal(wcMd.includes('/app/'), false, 'WeCom P2P untruncated user_question must omit portal URL')

      // Verify WeCom normal short tool_approval sends a single template_card without a duplicate markdown follow-up.
      const wcToolFramesBefore = wcState.sentFrames.length
      const wcToolApr = await app.approvalStore.createApproval(user.id, {
        runId: wcRun.id,
        deviceId: devId,
        kind: 'tool_approval',
        toolName: 'bash',
        reason: '执行构建检查脚本',
        payload: {},
      })
      await app.imOutbound.notifyApprovalCreated(wcToolApr, wcRun)
      await waitFor(
        () => wcState.sentFrames.slice(wcToolFramesBefore).some((f) => f.cmd === 'aibot_send_msg' && f.body?.msgtype === 'template_card'),
        'WeCom received tool_approval template_card',
      )
      await waitFor(async () => {
        const row = await db.get(
          "SELECT status FROM im_outbound_deliveries WHERE tenant_id = $1 AND dedup_key LIKE $2",
          [tenantId, `approval:${wcToolApr.id}:%`],
        )
        return row?.status === 'sent'
      }, 'WeCom tool_approval outbox row marked sent')
      const wcToolSends = wcState.sentFrames.slice(wcToolFramesBefore).filter((f) => f.cmd === 'aibot_send_msg')
      assert.equal(wcToolSends.length, 1, 'WeCom short tool_approval with buttons must not send a duplicate markdown message')
      await app.approvalStore.decideApproval(wcToolApr.id, { userId: user.id, canManageSystem: false }, { action: 'approve' })

      for (const sock of wcState.sockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'req_wc_reply_1' },
          body: { msgid: 'wc_msg_reply_1', chattype: 'single', from: { userid: 'wc_uq_user' }, text: { content: '2; 1; 2; 无' } },
        })))
      }
      await waitFor(async () => (await app.approvalStore.getApproval(wcApr.id))?.status === 'answered', 'WeCom P2P direct reply answered')
      const decidedWc = await app.approvalStore.getApproval(wcApr.id)
      assert.deepEqual(decidedWc?.decision?.['answers'], [
        { id: 'topic', selected: ['产品/业务推广'] },
        { id: 'audience', selected: ['企业客户'] },
        { id: 'channels', selected: ['公众号'] },
        { id: 'notes', selected: [] },
      ])

      // --- 3. Feishu P2P (with threadId): interactive card with full questions + thread replyHandle + P2P direct reply ---
      const fsSess = await app.imStore.getOrCreateChatSession({
        accountId: fsAcc.id,
        provider: 'feishu',
        externalChatId: 'oc_fs_uq_p2p',
        threadId: 'omt_fs_thread_1',
        userId: user.id,
        replyHandle: { kind: 'message_id', value: 'om_fs_origin_1' },
      })
      const fsRun = await app.automationStore.createMemberRun({
        userId: user.id,
        triggeredBy: user.id,
        targetDeviceId: devId,
        prompt: '飞书生成海报',
        triggerKind: 'im',
        imProvider: 'feishu',
        imChatId: 'oc_fs_uq_p2p',
        imAccountId: fsAcc.id,
        imThreadId: 'omt_fs_thread_1',
        imSessionId: fsSess.id,
        imReplyHandleJson: JSON.stringify({ kind: 'message_id', value: 'om_fs_origin_1' }),
      })
      await app.imStore.updateChatSession(fsSess.id, { activeRunId: fsRun.id, lastRunId: fsRun.id })
      await db.run("UPDATE task_runs SET status = 'running', started_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), tenantId, fsRun.id])

      const fsApr = await app.approvalStore.createApproval(user.id, {
        runId: fsRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: POSTER_QUESTIONS },
      })
      await app.imOutbound.notifyApprovalCreated(fsApr, fsRun)
      await waitFor(() => fsState.threadReplies.length >= 1, 'Feishu received thread card for user_question')
      const fsCardStr = fsState.threadReplies[0]?.body?.content ?? ''
      const fsCardObj = JSON.parse(fsCardStr || '{}')
      assert.equal(fsState.threadReplies[0]?.path, '/open-apis/im/v1/messages/om_fs_origin_1/reply', 'Feishu must preserve thread replyHandle')
      assert.ok(fsCardStr.includes('1/4') && fsCardStr.includes('4/4') && fsCardStr.includes('招聘/招募'), 'Feishu card must render all 4 questions and options')
      assert.equal(fsCardObj.header, undefined, 'Feishu P2P user_question card must omit ticket header')
      assert.equal(fsCardStr.includes('"tag":"action"'), false, 'Feishu P2P user_question card must omit danger/portal buttons')
      assert.equal(fsCardStr.includes('快捷回复：'), false, 'Feishu P2P user_question card must omit slash-command hints')
      assert.equal(fsCardStr.includes('/console/#/approvals'), false, 'Feishu P2P user_question card must not leak console URL')

      const fsInboundFrame = encodePbFrame({
        seqId: 1n,
        logId: 1n,
        service: 1,
        method: 1,
        headers: [
          { key: 'type', value: 'event' },
          { key: 'message_id', value: 'fs_pb_uq_1' },
          { key: 'sum', value: '1' },
          { key: 'seq', value: '0' },
        ],
        payload: Buffer.from(JSON.stringify({
          header: { event_id: 'ev_fs_uq_1', event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_fs_uq_user' } },
            message: {
              message_id: 'om_fs_reply_1',
              chat_id: 'oc_fs_uq_p2p',
              thread_id: 'omt_fs_thread_1',
              chat_type: 'p2p',
              message_type: 'text',
              content: JSON.stringify({ text: '<at user_id="ou_bot_fs_uq">@机器人</at>\n3\n2\n1\n需要二维码区域' }),
            },
          },
        }), 'utf8'),
      })
      for (const sock of fsState.sockets) {
        sock.write(encodeWsBinaryFrame(fsInboundFrame))
      }
      await waitFor(async () => (await app.approvalStore.getApproval(fsApr.id))?.status === 'answered', 'Feishu P2P direct reply answered')
      const decidedFs = await app.approvalStore.getApproval(fsApr.id)
      assert.deepEqual(decidedFs?.decision?.['answers'], [
        { id: 'topic', selected: ['招聘/招募'] },
        { id: 'audience', selected: ['开发者'] },
        { id: 'channels', selected: ['朋友圈'] },
        { id: 'notes', selected: [], custom: '需要二维码区域' },
      ])

      // Group-chat safety guard on Feishu: unmentioned `/answer` is ignored; mentioned `@bot /answer <CODE>` works; group chat does not accept bare plain-text answers.
      const fsGroupApr = await app.approvalStore.createApproval(user.id, {
        runId: fsRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: [POSTER_QUESTIONS[0]] },
      })
      const sendFsGroupMsg = (msgId, text, mentions = []) => {
        const frame = encodePbFrame({
          seqId: 2n,
          logId: 2n,
          service: 1,
          method: 1,
          headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: `pb_${msgId}` }, { key: 'sum', value: '1' }, { key: 'seq', value: '0' }],
          payload: Buffer.from(JSON.stringify({
            header: { event_id: `ev_${msgId}`, event_type: 'im.message.receive_v1' },
            event: {
              sender: { sender_type: 'user', sender_id: { open_id: 'ou_fs_uq_user' } },
              message: {
                message_id: msgId,
                chat_id: 'oc_fs_grp_guard',
                chat_type: 'group',
                message_type: 'text',
                content: JSON.stringify({ text }),
                mentions,
              },
            },
          }), 'utf8'),
        })
        for (const sock of fsState.sockets) sock.write(encodeWsBinaryFrame(frame))
      }
      sendFsGroupMsg('om_grp_unmentioned_ans', `/answer ${fsGroupApr.shortCode} 2`, [])
      await new Promise((r) => setTimeout(r, 120))
      assert.equal((await app.approvalStore.getApproval(fsGroupApr.id))?.status, 'pending', 'unmentioned group /answer must be ignored')
      sendFsGroupMsg('om_grp_mentioned_ans', `@_user_1 /answer ${fsGroupApr.shortCode} 2`, [{ id: { open_id: 'ou_bot_fs_uq' }, key: '@_user_1' }])
      await waitFor(async () => (await app.approvalStore.getApproval(fsGroupApr.id))?.status === 'answered', 'mentioned group /answer must succeed')

      // --- 4. DingTalk P2P: sessionWebhook actionCard + proactive sampleMarkdown + P2P direct reply ---
      const dtSess = await app.imStore.getOrCreateChatSession({
        accountId: dtAcc.id,
        provider: 'dingtalk',
        externalChatId: 'dt_uq_user',
        threadId: '',
        userId: user.id,
        replyHandle: { kind: 'session_webhook', value: `${dtBase}/session-webhook`, expiresAt: Date.now() + 60_000 },
      })
      const dtRun = await app.automationStore.createMemberRun({
        userId: user.id,
        triggeredBy: user.id,
        targetDeviceId: devId,
        prompt: '钉钉生成海报',
        triggerKind: 'im',
        imProvider: 'dingtalk',
        imChatId: 'dt_uq_user',
        imAccountId: dtAcc.id,
        imSessionId: dtSess.id,
        imReplyHandleJson: JSON.stringify({ kind: 'session_webhook', value: `${dtBase}/session-webhook`, expiresAt: Date.now() + 60_000 }),
      })
      await app.imStore.updateChatSession(dtSess.id, { activeRunId: dtRun.id, lastRunId: dtRun.id })
      await db.run("UPDATE task_runs SET status = 'running', started_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), tenantId, dtRun.id])

      const dtApr = await app.approvalStore.createApproval(user.id, {
        runId: dtRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: POSTER_QUESTIONS },
      })
      await app.imOutbound.notifyApprovalCreated(dtApr, dtRun)
      await waitFor(() => dtState.webhookCalls.length >= 1, 'DingTalk received sessionWebhook markdown for user_question')
      const dtHookPayload = dtState.webhookCalls[0]
      assert.equal(dtHookPayload?.msgtype, 'markdown', 'DingTalk P2P user_question without actionUrl must use clean markdown instead of actionCard')
      const dtCardText = dtHookPayload?.markdown?.text ?? ''
      assert.ok(dtCardText.includes('1/4') && dtCardText.includes('4/4') && dtCardText.includes('节日/问候/个人展示'), 'DingTalk markdown must include all questions and options')
      assert.equal(dtCardText.includes('快捷回复：'), false, 'DingTalk P2P user_question must omit slash-command hints')
      assert.equal(JSON.stringify(dtHookPayload).includes('dsmatrix.app'), false, 'DingTalk P2P user_question must not emit bogus dsmatrix.app fallback button')
      assert.equal(JSON.stringify(dtHookPayload).includes('/console/#/approvals'), false, 'DingTalk P2P user_question must not leak console URL')

      for (const sock of dtState.sockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'dt_cb_uq_1' },
          data: JSON.stringify({
            conversationType: '1',
            conversationId: 'cid_dt_p2p',
            senderStaffId: 'dt_uq_user',
            senderId: 'dt_uq_user',
            msgId: 'dt_msg_reply_1',
            msgtype: 'text',
            text: { content: '4\n3\n1、2\n极简风格' },
            sessionWebhook: `${dtBase}/session-webhook`,
            sessionWebhookExpiredTime: Date.now() + 60_000,
          }),
        })))
      }
      await waitFor(async () => (await app.approvalStore.getApproval(dtApr.id))?.status === 'answered', 'DingTalk P2P direct reply answered')
      await waitFor(
        () => dtState.webhookCalls.some((c) => JSON.stringify(c).includes('已收到回复')),
        'DingTalk reply acknowledgement delivered via sessionWebhook',
      )
      const decidedDt = await app.approvalStore.getApproval(dtApr.id)
      assert.deepEqual(decidedDt?.decision?.['answers'], [
        { id: 'topic', selected: ['节日/问候/个人展示'] },
        { id: 'audience', selected: ['大众消费者'] },
        { id: 'channels', selected: ['朋友圈', '公众号'] },
        { id: 'notes', selected: [], custom: '极简风格' },
      ])

      // Also verify DingTalk proactive fallback when sessionWebhook is expired.
      const dtAprProactive = await app.approvalStore.createApproval(user.id, {
        runId: dtRun.id,
        deviceId: devId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: [POSTER_QUESTIONS[0]] },
      })
      const expiredRun = { ...dtRun, im_reply_handle_json: JSON.stringify({ kind: 'session_webhook', value: `${dtBase}/session-webhook-expired`, expiresAt: Date.now() - 10_000 }) }
      await app.imStore.updateChatSession(dtSess.id, { replyHandle: { kind: 'session_webhook', value: `${dtBase}/session-webhook-expired`, expiresAt: Date.now() - 10_000 } })
      const dtWebhookCountBeforeExpired = dtState.webhookCalls.length
      await app.imOutbound.notifyApprovalCreated(dtAprProactive, expiredRun)
      await waitFor(() => dtState.proactiveCalls.length >= 1, 'DingTalk falls back to proactive sampleMarkdown when webhook expired')
      assert.equal(dtState.expiredWebhookCalls.length, 0, 'expired sessionWebhook must not be called')
      assert.equal(dtState.webhookCalls.length, dtWebhookCountBeforeExpired, 'sessionWebhook must not receive expired approval push')
      const proactiveText = JSON.parse(dtState.proactiveCalls[0]?.body?.msgParam || '{}').text ?? ''
      assert.ok(proactiveText.includes('【主题】海报的主题/用途是什么？') && proactiveText.includes('1. 活动宣传'), 'DingTalk proactive fallback must include full question and options')

      // P2P richText message with attachment must NOT consume pending user_question.
      await app.imStore.clearSessionQueue(dtSess.id)
      for (const sock of dtState.sockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'dt_cb_uq_att_1' },
          data: JSON.stringify({
            conversationType: '1',
            conversationId: 'cid_dt_p2p',
            senderStaffId: 'dt_uq_user',
            senderId: 'dt_uq_user',
            msgId: 'dt_msg_att_guard_1',
            msgtype: 'richText',
            content: {
              richText: [
                { text: '1' },
                { type: 'picture', downloadCode: 'dt_img_guard_1' },
              ],
            },
            sessionWebhook: `${dtBase}/session-webhook`,
            sessionWebhookExpiredTime: Date.now() + 60_000,
          }),
        })))
      }
      await waitFor(async () => (await app.imStore.countSessionQueue(dtSess.id)) === 1, 'P2P message with attachment queues instead of answering pending question')
      assert.equal((await app.approvalStore.getApproval(dtAprProactive.id))?.status, 'pending', 'pending user_question must not be consumed by message containing attachments')
      await app.imStore.clearSessionQueue(dtSess.id)

      // --- 5. Admin P2P personal chat must NEVER leak /console/#/approvals or /console/#/runs/ ---
      const adminUser = await app.store.createUser({ email: 'uq-sysadmin@example.com', name: '系统管理员', role: 'sysadmin' })
      const adminDevId = `dev_uq_adm_${randomBytes(4).toString('hex')}`
      await db.run(
        "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'ws-uq-adm', 'web_managed', 1, 'active', $4, $4)",
        [adminDevId, tenantId, adminUser.id, Date.now()],
      )
      const adminWxAcc = await app.imStore.createAccount({
        provider: 'weixin',
        scope: 'user',
        ownerUserId: adminUser.id,
        label: '个人微信-管理员',
        transportMode: 'plugin_gateway',
        credentials: { botToken: 'wx_tok_admin_uq', apiBase: wxBase, ilinkUserId: 'wx_admin_uq_user' },
        endpoints: { apiBase: wxBase, cdnBase: `${wxBase}/cdn` },
        enabled: true,
        createdBy: adminUser.id,
      })
      await gatewayServer.reconciler.reconcileNow()
      await waitFor(() => gatewayServer.reconciler.hasHealthyConnection(adminWxAcc.id), 'Admin WeChat connected')
      const adminSess = await app.imStore.getOrCreateChatSession({
        accountId: adminWxAcc.id,
        provider: 'weixin',
        externalChatId: 'wx_admin_uq_user',
        threadId: '',
        userId: adminUser.id,
        replyHandle: { kind: 'context_token', value: 'ctx_wx_admin_1' },
      })
      const adminRun = await app.automationStore.createMemberRun({
        userId: adminUser.id,
        triggeredBy: adminUser.id,
        targetDeviceId: adminDevId,
        prompt: '管理员私聊海报',
        triggerKind: 'im',
        imProvider: 'weixin',
        imChatId: 'wx_admin_uq_user',
        imAccountId: adminWxAcc.id,
        imSessionId: adminSess.id,
        imReplyHandleJson: JSON.stringify({ kind: 'context_token', value: 'ctx_wx_admin_1' }),
      })
      await db.run("UPDATE task_runs SET status = 'running', started_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), tenantId, adminRun.id])
      const adminApr = await app.approvalStore.createApproval(adminUser.id, {
        runId: adminRun.id,
        deviceId: adminDevId,
        kind: 'user_question',
        reason: '海报的主题/用途是什么？',
        payload: { questions: [POSTER_QUESTIONS[0]] },
      })
      const wxBeforeAdminQ = wxState.sendMessages.length
      await app.imOutbound.notifyApprovalCreated(adminApr, adminRun)
      await waitFor(() => wxState.sendMessages.length > wxBeforeAdminQ, 'Admin WeChat received user_question')
      const adminQText = wxState.sendMessages.at(-1)?.msg?.item_list?.[0]?.text_item?.text ?? ''
      assert.equal(adminQText.includes('/console/#/approvals'), false, 'admin P2P user_question must not leak /console/#/approvals')
      assert.equal(adminQText.includes('快捷回复：'), false, 'admin P2P user_question must not leak slash-command hints')

      // Truncated personal run_result for admin must link to /app/ (never /console/#/runs/) and strip <think> / ANSI.
      const wxBeforeAdminReply = wxState.sendMessages.length
      await db.run(
        "UPDATE task_runs SET status = 'succeeded', final_reply_text = $1, finished_at = $2 WHERE tenant_id = $3 AND id = $4",
        [`<think>内部推理不应暴露</think>\n\x1b[32m结论\x1b[0m：${'长'.repeat(4000)}`, Date.now(), tenantId, adminRun.id],
      )
      const finishedAdminRun = await app.automationStore.getRun(adminRun.id)
      await app.imOutbound.notifyRunTerminal(finishedAdminRun)
      await waitFor(() => wxState.sendMessages.length > wxBeforeAdminReply, 'Admin WeChat received truncated reply')
      const adminReplyJoined = wxState.sendMessages
        .slice(wxBeforeAdminReply)
        .map((m) => m?.msg?.item_list?.[0]?.text_item?.text ?? '')
        .join('\n')
      assert.equal(adminReplyJoined.includes('内部推理不应暴露'), false, 'IM reply must strip <think> blocks')
      assert.equal(adminReplyJoined.includes('\x1b['), false, 'IM reply must strip ANSI escape codes')
      assert.equal(adminReplyJoined.includes('/console/#/runs/'), false, 'admin personal chat must link to /app/, never /console/#/runs/')
      assert.ok(adminReplyJoined.includes('/app/'), 'truncated admin personal chat should link to /app/')
      assert.equal(adminReplyJoined.includes('Token：'), false, 'IM reply must not expose token telemetry')
    } finally {
      for (const sock of wcState.sockets) sock.destroy()
      for (const sock of fsState.sockets) sock.destroy()
      for (const sock of dtState.sockets) sock.destroy()
      await gatewayServer?.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowedHosts)
      restoreEnvVar('DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS', prevTypingMs)
      if (app !== undefined) await app.close().catch(() => undefined)
      else await db?.close().catch(() => undefined)
      for (const timer of wxTimers) clearTimeout(timer)
      wxTimers.clear()
      await closeHttpServer(wxServer)
      await closeHttpServer(wcServer)
      await closeHttpServer(fsServer)
      await closeHttpServer(dtServer)
      await closeHttpServer(orchServer)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
