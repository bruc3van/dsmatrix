import assert from 'node:assert/strict'
import { createCipheriv, createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION, RUNNER_LEASE_HEADER } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import {
  WS_GUID,
  closeHttpServer,
  createWeComWsStub,
  createWeixinStub,
  decodeWsFrames,
  encodePbFrame,
  encodeWsBinaryFrame,
  encodeWsTextFrame,
  makeDeviceClient,
  reqJson,
  restoreEnvVar,
  startGatewayWithDeferredServer,
  waitFor,
} from './stubs.mjs'

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=',
  'base64',
)
const PNG_SHA256 = createHash('sha256').update(PNG_1X1).digest('hex')

function encryptWeComAes256Cbc(plain, key32) {
  const blockSize = 32
  const padLen = blockSize - (plain.byteLength % blockSize)
  const padded = Buffer.concat([plain, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-256-cbc', key32, key32.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

function encryptWeixinAes128Ecb(plain, key16) {
  const cipher = createCipheriv('aes-128-ecb', key16, null)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

export function registerInboundImagesTests(sharedServerSecret) {
  test('Inbound images E2E: Feishu (image, post, queued P2P rebind, missing scope), DingTalk (picture), WeCom (AES-256-CBC), Weixin iLink (AES-128-ECB)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-images-'))
    const gatewayToken = randomBytes(32).toString('hex')
    const prevAllowedHosts = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']
    const prevWeixinApiBase = process.env['DSMATRIX_WEIXIN_ILINK_API_BASE']

    const wecomKey = randomBytes(32)
    const wecomEncryptedPng = encryptWeComAes256Cbc(PNG_1X1, wecomKey)
    const weixinKey = randomBytes(16)
    const weixinHexKey = weixinKey.toString('hex')
    const weixinEncryptedPng = encryptWeixinAes128Ecb(PNG_1X1, weixinKey)

    const feishuState = { wsSockets: new Set(), sentMessages: [], denyResourceScope: false }
    const dtState = { wsSockets: new Set() }
    let feishuServer
    let dtServer
    let mediaServer
    let orchServer
    let weixinStub
    let weixinCdnServer
    let wecomStub
    let gatewayServer
    let app
    let db

    try {
      mediaServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/dt-img.png') {
          res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG_1X1.length) })
          res.end(PNG_1X1)
          return
        }
        if (url.pathname === '/wecom-img.enc') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(wecomEncryptedPng.length) })
          res.end(wecomEncryptedPng)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => mediaServer.listen(0, '127.0.0.1', r))
      const mediaBase = `http://127.0.0.1:${String(mediaServer.address().port)}`

      feishuServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const send = (status, obj) => {
            const body = Buffer.from(JSON.stringify(obj), 'utf8')
            res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) })
            res.end(body)
          }
          if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
            send(200, { code: 0, tenant_access_token: 't_fs_img_tok', expire: 7200 })
            return
          }
          if (url.pathname === '/callback/ws/endpoint') {
            const addr = feishuServer.address()
            send(200, { code: 0, data: { URL: `ws://127.0.0.1:${String(addr.port)}/fs-ws?service_id=7`, ClientConfig: { PingInterval: 60 } } })
            return
          }
          if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
            const parsed = JSON.parse(raw || '{}')
            const msgId = `om_fs_img_${String(feishuState.sentMessages.length + 1)}`
            feishuState.sentMessages.push({ msgId, ...parsed })
            send(200, { code: 0, data: { message_id: msgId } })
            return
          }
          if (/^\/open-apis\/im\/v1\/messages\/[^/]+$/u.test(url.pathname) && req.method === 'PATCH') {
            send(200, { code: 0, data: {} })
            return
          }
          if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/reactions$/u.test(url.pathname)) {
            send(200, { code: 0, data: {} })
            return
          }
          if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/resources\/[^/]+$/u.test(url.pathname)) {
            if (feishuState.denyResourceScope) {
              send(403, { code: 99991672, msg: 'no permission' })
              return
            }
            res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG_1X1.length) })
            res.end(PNG_1X1)
            return
          }
          send(404, { code: 404, msg: 'not found' })
        })
      })
      feishuServer.on('upgrade', (req, socket) => {
        const key = req.headers['sec-websocket-key']
        const accept = createHash('sha1').update(String(key) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        feishuState.wsSockets.add(socket)
        socket.on('close', () => feishuState.wsSockets.delete(socket))
      })
      await new Promise((r) => feishuServer.listen(0, '127.0.0.1', r))
      const feishuBase = `http://127.0.0.1:${String(feishuServer.address().port)}`

      dtServer = createServer((req, res) => {
        req.resume()
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const send = (status, obj) => {
          const body = Buffer.from(JSON.stringify(obj), 'utf8')
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) })
          res.end(body)
        }
        if (url.pathname === '/v1.0/oauth2/accessToken') {
          send(200, { accessToken: 'dt_img_tok', expireIn: 7200 })
          return
        }
        if (url.pathname === '/v1.0/gateway/connections/open') {
          const addr = dtServer.address()
          send(200, { endpoint: `ws://127.0.0.1:${String(addr.port)}/dt-ws`, ticket: 'dt_img_ticket' })
          return
        }
        if (url.pathname === '/v1.0/robot/messageFiles/download') {
          send(200, { downloadUrl: `${mediaBase}/dt-img.png` })
          return
        }
        if (url.pathname === '/v1.0/robot/oToMessages/batchSend') {
          send(200, { processQueryKey: 'pqk_img' })
          return
        }
        send(404, { message: 'not found' })
      })
      dtServer.on('upgrade', (req, socket) => {
        const key = req.headers['sec-websocket-key']
        const accept = createHash('sha1').update(String(key) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        dtState.wsSockets.add(socket)
        let buf = Buffer.alloc(0)
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk])
          buf = decodeWsFrames(buf).rest
        })
        socket.on('close', () => dtState.wsSockets.delete(socket))
      })
      await new Promise((r) => dtServer.listen(0, '127.0.0.1', r))
      const dtBase = `http://127.0.0.1:${String(dtServer.address().port)}`

      // Custom Weixin stub serving AES-128-ECB encrypted PNG at /download.
      weixinStub = createWeixinStub()
      const weixinBase = await weixinStub.start()
      weixinCdnServer = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/download') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(weixinEncryptedPng.length) })
          res.end(weixinEncryptedPng)
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((r) => weixinCdnServer.listen(0, '127.0.0.1', r))
      const weixinCdnBase = `http://127.0.0.1:${String(weixinCdnServer.address().port)}`

      wecomStub = createWeComWsStub()
      const wecomWsUrl = await wecomStub.start()

      orchServer = createServer((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, workspaceId: 'ws_img', tier: 'web', status: 'running' }))
      })
      await new Promise((r) => orchServer.listen(0, '127.0.0.1', r))
      const orchUrl = `http://127.0.0.1:${String(orchServer.address().port)}`

      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
      process.env['DSMATRIX_WEIXIN_ILINK_API_BASE'] = weixinBase
      const gwHandle = await startGatewayWithDeferredServer({
        host: '127.0.0.1',
        token: gatewayToken,
        instanceId: 'im-gw-img-1',
        reconcileIntervalMs: 200,
        statusFlushIntervalMs: 120,
      })
      gatewayServer = gwHandle.gatewayServer

      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'server.db')}`,
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.test.local',
        DSMATRIX_TENANT_ID: 't_img',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-im-img',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: orchUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: randomBytes(32).toString('hex'),
        DSMATRIX_IM_GATEWAY_URL: gatewayServer.url,
        DSMATRIX_IM_GATEWAY_TOKEN: gatewayToken,
        DSMATRIX_ARTIFACTS_DIR: join(dir, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const serverUrl = await app.listen()
      config.publicUrl = serverUrl
      gwHandle.bindServerUrl(serverUrl)

      const boot = await reqJson(serverUrl, 'POST', '/admin/api/session', { token: 'boot-im-img' })
        assert.equal(boot.status, 200, boot.text)
        const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')
        const memberResp = await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '张三', email: 'zhangsan@dsmatrix.test', role: 'member' }, { cookie: adminCookie })
        assert.ok(memberResp.status === 200 || memberResp.status === 201, memberResp.text)
        const member = memberResp.json
        const tenantId = app.store.tenantId

        for (const [provider, subject] of [
          ['feishu', 'fs_union_img'],
          ['dingtalk', 'dt_union_img'],
          ['wecom', 'wc_user_img'],
        ]) {
          await db.run(
            'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
            [tenantId, provider, subject, member.id, Date.now()],
          )
        }

        const profileResp = await reqJson(serverUrl, 'POST', '/admin/api/profiles', {
          name: '图片测试策略',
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
            workspace: { cloudExecutionEnabled: true, defaultKind: 'web' },
            im: { personalDmMode: 'enabled', personalWeixinMode: 'enabled', replyBodyMode: 'summary' },
          },
        }, { cookie: adminCookie })
        assert.ok(profileResp.status === 200 || profileResp.status === 201, profileResp.text)
        const bindResp = await reqJson(serverUrl, 'POST', '/admin/api/bindings', { profileId: profileResp.json.id, targetType: 'tenant' }, { cookie: adminCookie })
        assert.ok(bindResp.status === 200 || bindResp.status === 201, bindResp.text)

        const { publicKey: devPub, privateKey: devPriv } = generateKeyPairSync('ed25519')
        const wsTok = await app.auth.issueWorkspaceBootstrapToken(member.id, 'ws-img-1')
        const consumed = await app.auth.consumeWorkspaceBootstrapToken(wsTok, 'ws-img-1')
        const enrolled = await reqJson(serverUrl, 'POST', API.devices, {
          publicKey: devPub.export({ type: 'spki', format: 'der' }).toString('base64'),
          deviceKind: 'web_cli',
          platform: 'darwin',
          arch: 'arm64',
          clientVersion: '2.3.0',
          hostname: 'ws-img-host',
        }, { authorization: `Bearer ${consumed.accessToken}` })
        assert.ok(enrolled.status === 200 || enrolled.status === 201, enrolled.text)
        const deviceId = enrolled.json.deviceId
        const devCall = makeDeviceClient(serverUrl, consumed.accessToken, deviceId, devPriv)
        const wsCreated = await app.webWorkspaceStore.getOrCreateWorkspace(member.id, {
          diskQuotaBytes: 1024 * 1024 * 1024,
          memoryLimitBytes: 1024 * 1024 * 1024,
          deviceId,
          workspaceKind: 'web',
        })
        const wsRecord = await app.webWorkspaceStore.updateWorkspace(wsCreated.id, {
          status: 'running',
          deviceId,
          internalEndpoint: 'http://127.0.0.1:18888',
        })
        assert.ok(wsRecord?.id)

        // Create Feishu channel
        const fsCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
          provider: 'feishu',
          label: '图片飞书机器人',
          credentials: { appId: 'cli_fs_img', appSecret: 'sec_fs_img' },
          endpoints: { apiBase: feishuBase },
        }, { cookie: adminCookie })
        assert.equal(fsCreate.status, 201, fsCreate.text)
        const fsAccountId = fsCreate.json.id
        await waitFor(() => feishuState.wsSockets.size >= 1 && gatewayServer.reconciler.accountState(fsAccountId)?.healthy === true, 'Feishu WS connects')

        // 1a. Pure image message -> synthesized default prompt, stored in run_input_attachments, polled & downloaded with SHA-256 check
        const pushFeishuEvent = (eventId, message) => {
          const payload = Buffer.from(JSON.stringify({
            header: { app_id: 'cli_fs_img', event_type: 'im.message.receive_v1', event_id: eventId },
            event: {
              sender: { sender_type: 'user', sender_id: { union_id: 'fs_union_img', open_id: 'ou_img' } },
              message: { ...message, chat_id: 'oc_p2p_img', chat_type: 'p2p', create_time: String(Date.now()) },
            },
          }), 'utf8')
          for (const sock of feishuState.wsSockets) {
            sock.write(encodeWsBinaryFrame(encodePbFrame({
              seqId: 1, logId: 1, service: 7, method: 1,
              headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: `pb_${eventId}` }, { key: 'sum', value: '1' }, { key: 'seq', value: '0' }],
              payload,
            })))
          }
        }
        pushFeishuEvent('ev_fs_img_1', {
          message_id: 'om_img_1',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_v3_only' }),
        })
        await waitFor(async () => {
          const rows = await db.all('SELECT * FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])
          return rows.length === 1
        }, 'Feishu pure-image message creates task_run')
        const run1 = await db.get('SELECT * FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])
        assert.ok(String(run1.prompt).includes('用户发送了 1 张图片'), `unexpected default prompt: ${run1.prompt}`)
        const att1 = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, run1.id])
        assert.ok(att1, 'run_input_attachments row must exist for pure image run')
        assert.equal(att1.mime_type, 'image/png')
        assert.equal(att1.sha256, PNG_SHA256)
        const artRows = await db.all('SELECT * FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2', [tenantId, run1.id])
        assert.equal(artRows.length, 0, 'inbound image must not be stored in task_run_artifacts')

        // Device poll returns inputAttachments and download route returns exact PNG bytes with SHA-256 header
        const poll1 = await devCall('POST', API.deviceRunsPoll, {})
        assert.equal(poll1.status, 200, poll1.text)
        const leased1 = poll1.json.run
        assert.equal(leased1?.runId, run1.id, poll1.text)
        assert.equal(leased1?.inputAttachments?.length, 1)
        assert.equal(leased1.inputAttachments[0].id, att1.id)
        assert.equal(leased1.inputAttachments[0].sha256, PNG_SHA256)

        const dlPath = `${API.deviceRuns}/${encodeURIComponent(run1.id)}/input-attachments/${encodeURIComponent(att1.id)}`
        const dlProof = createDeviceProof(devPriv, 'GET', dlPath, Date.now(), '')
        const dlRes = await fetch(serverUrl + dlPath, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${consumed.accessToken}`,
            [DEVICE_ID_HEADER]: deviceId,
            [DEVICE_PROOF_HEADER]: dlProof,
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            [RUNNER_LEASE_HEADER]: leased1.leaseToken,
          },
        })
        assert.equal(dlRes.status, 200)
        assert.equal(dlRes.headers.get('x-dsmatrix-content-sha256'), PNG_SHA256)
        assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), PNG_1X1)

        // 1b. While run1 is active, send a Feishu `post` rich text + img message -> queued under queue_item_id, then rebound on run1 completion
        pushFeishuEvent('ev_fs_post_2', {
          message_id: 'om_post_2',
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              title: '',
              content: [[{ tag: 'text', text: '请分析这张图' }, { tag: 'img', image_key: 'img_v3_post' }]],
            },
          }),
        })
        await waitFor(async () => {
          const q = await db.all('SELECT * FROM im_session_queue WHERE tenant_id = $1', [tenantId])
          return q.length === 1
        }, 'Feishu post image message enters im_session_queue while run1 is active')
        const qRow = await db.get('SELECT * FROM im_session_queue WHERE tenant_id = $1 LIMIT 1', [tenantId])
        const queuedAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND queue_item_id = $2', [tenantId, qRow.id])
        assert.ok(queuedAtt, 'queued attachment must reference queue_item_id')
        assert.equal(queuedAtt.run_id, null)

        const done1 = await devCall('POST', `${API.deviceRuns}/${encodeURIComponent(run1.id)}/complete`, { exitCode: 0, finalReason: 'completed' }, { [RUNNER_LEASE_HEADER]: leased1.leaseToken })
        assert.equal(done1.status, 200, done1.text)
        await waitFor(async () => {
          const runs = await db.all('SELECT * FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])
          return runs.length === 2
        }, 'queued post image message dispatches as run2 after run1 completes')
        const run2 = await db.get("SELECT * FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2 AND prompt = '请分析这张图'", [tenantId, fsAccountId])
        assert.ok(run2, 'run2 must preserve post text prompt')
        const reboundAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND id = $2', [tenantId, queuedAtt.id])
        assert.equal(reboundAtt?.run_id, run2.id)
        assert.equal(reboundAtt?.queue_item_id, null)

        // 1c. Missing scope (99991672) sends notice mentioning im:message:readonly and creates no run
        feishuState.denyResourceScope = true
        const sentBefore = feishuState.sentMessages.length
        pushFeishuEvent('ev_fs_img_denied', {
          message_id: 'om_img_denied',
          message_type: 'image',
          content: JSON.stringify({ image_key: 'img_v3_denied' }),
        })
        await waitFor(() => feishuState.sentMessages.slice(sentBefore).some((m) => JSON.stringify(m).includes('im:message:readonly')), 'missing scope notice sent')
        const runsAfterDenied = await db.all('SELECT * FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])
        assert.equal(runsAfterDenied.length, 2, 'denied image must not create a broken run')

        // 1d. Text + image where all images fail download still preserves failure notice in prompt
        pushFeishuEvent('ev_fs_post_denied_with_text', {
          message_id: 'om_post_denied_with_text',
          message_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              title: '',
              content: [[{ tag: 'text', text: '请帮我看图分析' }, { tag: 'img', image_key: 'img_v3_denied_text' }]],
            },
          }),
        })
        await waitFor(async () => {
          const rows = await db.all('SELECT prompt FROM im_session_queue WHERE tenant_id = $1 AND message_id = $2', [tenantId, 'om_post_denied_with_text'])
          return rows.length === 1
        }, 'text + denied image still queues with download failure notice')
        const deniedTextQueueRow = await db.get('SELECT prompt FROM im_session_queue WHERE tenant_id = $1 AND message_id = $2', [tenantId, 'om_post_denied_with_text'])
        assert.ok(String(deniedTextQueueRow?.prompt ?? '').includes('请帮我看图分析'), `missing text in prompt: ${deniedTextQueueRow?.prompt}`)
        assert.ok(String(deniedTextQueueRow?.prompt ?? '').includes('未能成功下载'), `missing failure notice in prompt: ${deniedTextQueueRow?.prompt}`)
        assert.ok(String(deniedTextQueueRow?.prompt ?? '').includes('missing_scope:im:message:readonly'), `missing error detail in prompt: ${deniedTextQueueRow?.prompt}`)
        feishuState.denyResourceScope = false

        // 2a. DingTalk `picture` inbound image
        const dtCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
          provider: 'dingtalk',
          label: '图片钉钉机器人',
          credentials: { clientId: 'dt_cli_img', clientSecret: 'dt_sec_img', robotCode: 'dt_robot_img' },
          endpoints: { apiBase: dtBase },
        }, { cookie: adminCookie })
        assert.equal(dtCreate.status, 201, dtCreate.text)
        const dtAccountId = dtCreate.json.id
        await waitFor(() => dtState.wsSockets.size >= 1 && gatewayServer.reconciler.accountState(dtAccountId)?.healthy === true, 'DingTalk WS connects')
        for (const sock of dtState.wsSockets) {
          sock.write(encodeWsTextFrame(JSON.stringify({
            type: 'CALLBACK',
            headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'dt_img_cb_1' },
            data: JSON.stringify({
              conversationType: '1',
              conversationId: 'cidDtImg==',
              msgId: 'dt_img_msg_1',
              senderStaffId: 'dt_staff_img',
              senderUnionId: 'dt_union_img',
              msgtype: 'picture',
              content: { downloadCode: 'dt_dl_code_1' },
            }),
          })))
        }
        await waitFor(async () => {
          const r = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, dtAccountId])
          return Boolean(r)
        }, 'DingTalk picture creates task_run')
        const dtRun = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, dtAccountId])
        const dtAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, dtRun.id])
        assert.equal(dtAtt?.sha256, PNG_SHA256)

        // 2b. WeCom `image` AES-256-CBC encrypted inbound image
        const wcCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
          provider: 'wecom',
          label: '图片企微机器人',
          credentials: { botId: 'wc_bot_img', secret: 'wc_sec_img' },
          endpoints: { wsUrl: wecomWsUrl },
        }, { cookie: adminCookie })
        assert.equal(wcCreate.status, 201, wcCreate.text)
        const wcAccountId = wcCreate.json.id
        await waitFor(() => wecomStub.getSubscribeCount() >= 1 && gatewayServer.reconciler.accountState(wcAccountId)?.healthy === true, 'WeCom WS subscribes')
        wecomStub.broadcast({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'wc_req_img_1' },
          body: {
            msgid: 'wc_img_msg_1',
            chattype: 'single',
            from: { userid: 'wc_user_img' },
            msgtype: 'image',
            image: { url: `${mediaBase}/wecom-img.enc`, aeskey: wecomKey.toString('base64').replace(/=+$/u, '') },
          },
        })
        await waitFor(async () => {
          const r = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wcAccountId])
          return Boolean(r)
        }, 'WeCom encrypted image creates task_run')
        const wcRun = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wcAccountId])
        const wcAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, wcRun.id])
        assert.equal(wcAtt?.sha256, PNG_SHA256)

        // 2c. Weixin iLink `image_item` AES-128-ECB CDN inbound image
        const wxAccount = await app.imStore.createAccount({
          provider: 'weixin',
          scope: 'user',
          ownerUserId: member.id,
          label: '个人微信图片测试',
          transportMode: 'plugin_gateway',
          externalBotId: 'wx_bot_img',
          credentials: { botToken: 'wx_tok_img', ilinkUserId: 'wx_sender_img' },
          endpoints: { apiBase: weixinBase, cdnBase: weixinCdnBase },
        })
        gwHandle.gatewayServer.reconciler.wake()
        weixinStub.pushInbound({
          message_id: 'wx_img_msg_1',
          from_user_id: 'wx_sender_img',
          context_token: 'wx_ctx_img_1',
          item_list: [{
            type: 2,
            image_item: {
              media: {
                encrypt_query_param: 'enc_param_1',
                aes_key: Buffer.from(weixinHexKey, 'utf8').toString('base64'),
              },
            },
          }],
        })
        await waitFor(async () => {
          const r = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wxAccount.id])
          return Boolean(r)
        }, 'Weixin iLink AES-128-ECB image creates task_run')
        const wxRun = await db.get('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, wxAccount.id])
        const wxAtt = await db.get('SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2', [tenantId, wxRun.id])
        assert.equal(wxAtt?.sha256, PNG_SHA256)
    } finally {
      await gatewayServer?.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowedHosts)
      restoreEnvVar('DSMATRIX_WEIXIN_ILINK_API_BASE', prevWeixinApiBase)
      if (app !== undefined) {
        await app.close().catch(() => undefined)
      } else {
        await db?.close().catch(() => undefined)
      }
      for (const s of feishuState.wsSockets) s.destroy()
      for (const s of dtState.wsSockets) s.destroy()
      await weixinStub?.close().catch(() => undefined)
      await wecomStub?.close().catch(() => undefined)
      await closeHttpServer(weixinCdnServer)
      await closeHttpServer(feishuServer)
      await closeHttpServer(dtServer)
      await closeHttpServer(mediaServer)
      await closeHttpServer(orchServer)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
