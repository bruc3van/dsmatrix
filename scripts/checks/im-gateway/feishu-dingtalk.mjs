import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { WS_GUID, closeHttpServer, restoreEnvVar, startGatewayWithDeferredServer, reqJson, waitFor, encodeWsTextFrame, decodeWsFrames, encodePbFrame, encodeWsBinaryFrame } from './stubs.mjs'

export function registerFeishuDingtalkTests(sharedServerSecret) {
  test('Phase 2: Feishu/Lark WS (brand switch, identity reuse, protobuf, card patch, listGroups, doctor) and DingTalk Stream (staffId fallback, webhook fallback, card callback, doctor)', async () => {
    const decodePbHeadersAndPayload = (buf) => {
      const readVar = (pos) => {
        let val = 0n; let shift = 0n; let i = pos
        while (i < buf.length) {
          const b = buf[i++]; val |= BigInt(b & 0x7f) << shift
          if ((b & 0x80) === 0) return { val, next: i }
          shift += 7n
        }
        throw new Error('varint_eof')
      }
      let method = 0; const headers = {}; let payload = Buffer.alloc(0); let pos = 0
      while (pos < buf.length) {
        const t = readVar(pos); pos = t.next
        const fn = Number(t.val >> 3n); const wt = Number(t.val & 7n)
        if (wt === 0) {
          const v = readVar(pos); pos = v.next
          if (fn === 4) method = Number(v.val)
        } else if (wt === 2) {
          const l = readVar(pos); const end = l.next + Number(l.val)
          const slice = buf.subarray(l.next, end); pos = end
          if (fn === 5) {
            let hp = 0; let k = ''; let v = ''
            while (hp < slice.length) {
              const ht = slice[hp++]; const hlen = slice[hp++]
              const s = slice.subarray(hp, hp + hlen).toString('utf8'); hp += hlen
              if ((ht >> 3) === 1) k = s
              else if ((ht >> 3) === 2) v = s
            }
            headers[k] = v
          } else if (fn === 8) payload = Buffer.from(slice)
        } else break
      }
      return { method, headers, payload }
    }

    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-p2-'))
    const gatewayToken = 'phase2-gateway-secret-token-0123456789abcdef'
    const prevAllowedHosts = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']

    const feishuState = {
      wsSockets: new Set(),
      wsAcks: [],
      sentMessages: [],
      patchedMessages: [],
      threadReplies: [],
      reactions: [],
      pollCountFeishu: 0,
      pollCountLark: 0,
      missingScopes: false,
      missingImageScope: false,
      failWs: false,
    }
    const dtState = {
      wsSockets: new Set(),
      wsConnectCount: 0,
      wsAcks: [],
      userGetCalls: 0,
      webhookCalls: [],
      proactiveCalls: [],
      tokenIssued: 0,
      expireNextProactiveOnce: false,
      pingReceived: false,
    }
    let feishuServer
    let dtServer
    let orchServer
    let db
    let app
    let gatewayServer
    try {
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
        if (url.pathname === '/feishu/oauth/v1/app/registration' && req.method === 'POST') {
          const form = new URLSearchParams(raw)
          if (form.get('action') === 'begin') {
            send(200, { device_code: 'dc_fs_1', user_code: 'FS-1234', verification_uri_complete: 'https://open.feishu.cn/page/launcher?x=1', expire_in: 600, interval: 1 })
            return
          }
          feishuState.pollCountFeishu += 1
          // Signal tenant_brand='lark' so driver switches polling to Lark host once.
          send(200, { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } })
          return
        }
        if (url.pathname === '/lark/oauth/v1/app/registration' && req.method === 'POST') {
          feishuState.pollCountLark += 1
          send(200, { client_id: 'cli_lark_qr', client_secret: 'sec_lark_qr', user_info: { open_id: 'ou_lark_owner', tenant_brand: 'lark' } })
          return
        }
        if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal' && req.method === 'POST') {
          send(200, { code: 0, tenant_access_token: 't_feishu_tok', expire: 7200 })
          return
        }
        if (url.pathname === '/callback/ws/endpoint' && req.method === 'POST') {
          if (feishuState.failWs) {
            send(500, { code: 500, msg: 'simulated gateway ws endpoint failure' })
            return
          }
          const addr = feishuServer.address()
          send(200, { code: 0, data: { URL: `ws://127.0.0.1:${addr.port}/fs-ws?service_id=7`, ClientConfig: { PingInterval: 60 } } })
          return
        }
        if (url.pathname === '/open-apis/im/v1/chats' && req.method === 'GET') {
          send(200, { code: 0, data: { items: [{ chat_id: 'oc_grp_alpha', name: '研发告警群' }, { chat_id: 'oc_grp_beta', name: '运维协同群' }], has_more: false } })
          return
        }
        if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
          const parsed = JSON.parse(raw || '{}')
          const msgId = `om_fs_${feishuState.sentMessages.length + 1}`
          feishuState.sentMessages.push({ msgId, ...parsed })
          send(200, { code: 0, data: { message_id: msgId } })
          return
        }
        const patchMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/u.exec(url.pathname)
        if (patchMatch && req.method === 'PATCH') {
          feishuState.patchedMessages.push({ msgId: decodeURIComponent(patchMatch[1]), body: JSON.parse(raw || '{}') })
          send(200, { code: 0, data: {} })
          return
        }
        const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/u.exec(url.pathname)
        if (replyMatch && req.method === 'POST') {
          const parsed = JSON.parse(raw || '{}')
          const msgId = `om_fs_reply_${feishuState.threadReplies.length + 1}`
          feishuState.threadReplies.push({ parentMsgId: decodeURIComponent(replyMatch[1]), ...parsed })
          send(200, { code: 0, data: { message_id: msgId } })
          return
        }
        const reactMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/u.exec(url.pathname)
        if (reactMatch && req.method === 'POST') {
          feishuState.reactions.push(decodeURIComponent(reactMatch[1]))
          send(200, { code: 0, data: {} })
          return
        }
        if (url.pathname.includes('/app_versions')) {
          const scopes = feishuState.missingScopes
            ? [{ scope: 'im:message:send_as_bot', token_types: ['tenant'] }]
            : [
                { scope: 'im:message:send_as_bot', token_types: ['tenant'] },
                { scope: 'im:message.p2p_msg:readonly', token_types: ['tenant'] },
                { scope: 'im:message.group_at_msg:readonly', token_types: ['tenant'] },
                { scope: 'im:resource', token_types: ['tenant'] },
                ...(feishuState.missingImageScope ? [] : [{ scope: 'im:message:readonly', token_types: ['tenant'] }]),
              ]
          send(200, { code: 0, data: { items: [{ status: 1, publish_time: '1700000000', scopes, event_infos: [{ event_type: 'im.message.receive_v1' }] }] } })
          return
        }
        if (url.pathname.startsWith('/open-apis/application/v6/applications/')) {
          send(200, { code: 0, data: { app: { callback_info: { subscribed_callbacks: ['card.action.trigger'] } } } })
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
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const parsed = decodeWsFrames(buf)
        buf = parsed.rest
        for (const f of parsed.frames) {
          if (f.opcode === 0x2) {
            const decoded = decodePbHeadersAndPayload(f.payload)
            feishuState.wsAcks.push({ ...decoded, text: decoded.payload.toString('utf8') })
          }
        }
      })
      socket.on('error', () => feishuState.wsSockets.delete(socket))
      socket.on('close', () => feishuState.wsSockets.delete(socket))
    })
    await new Promise((r) => feishuServer.listen(0, '127.0.0.1', r))
    const feishuBase = `http://127.0.0.1:${feishuServer.address().port}`

    // 2. Local DingTalk Stream protocol stub
    dtServer = createServer((req, res) => {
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
        if (url.pathname === '/v1.0/oauth2/accessToken') {
          dtState.tokenIssued += 1
          send(200, { accessToken: `dt_tok_${dtState.tokenIssued}`, expireIn: 7200 })
          return
        }
        if (url.pathname === '/v1.0/gateway/connections/open') {
          const addr = dtServer.address()
          send(200, { endpoint: `ws://127.0.0.1:${addr.port}/dt-ws`, ticket: 'dt_ticket_1' })
          return
        }
        if (url.pathname === '/topapi/v2/user/get') {
          dtState.userGetCalls += 1
          const body = JSON.parse(raw || '{}')
          send(200, { errcode: 0, result: { userid: body.userid, unionid: 'dt_union_fallback_1' } })
          return
        }
        if (url.pathname === '/session-webhook') {
          dtState.webhookCalls.push(JSON.parse(raw || '{}'))
          send(200, { errcode: 0, errmsg: 'ok' })
          return
        }
        if (url.pathname === '/v1.0/robot/oToMessages/batchSend' || url.pathname === '/v1.0/robot/groupMessages/send') {
          if (dtState.expireNextProactiveOnce) {
            dtState.expireNextProactiveOnce = false
            send(401, { code: 'InvalidAuthentication', message: 'token expired' })
            return
          }
          dtState.proactiveCalls.push({ path: url.pathname, body: JSON.parse(raw || '{}') })
          send(200, { processQueryKey: 'pqk_1' })
          return
        }
        send(404, { message: 'not found' })
      })
    })
    dtServer.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key']
      const accept = createHash('sha1').update(String(key) + WS_GUID).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      dtState.wsSockets.add(socket)
      dtState.wsConnectCount += 1
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const parsed = decodeWsFrames(buf)
        buf = parsed.rest
        for (const f of parsed.frames) {
          if (f.opcode === 0x8) {
            socket.end()
            return
          }
          if (f.opcode === 0x1) {
            const msg = JSON.parse(f.payload.toString('utf8'))
            dtState.wsAcks.push(msg)
            if (msg?.headers?.messageId === 'dt_ping_1') dtState.pingReceived = true
          }
        }
      })
      socket.on('close', () => dtState.wsSockets.delete(socket))
    })
    await new Promise((r) => dtServer.listen(0, '127.0.0.1', r))
    const dtBase = `http://127.0.0.1:${dtServer.address().port}`

      orchServer = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, workspaceId: 'ws_p2', tier: 'web', status: 'running' }))
      })
      await new Promise((r) => orchServer.listen(0, '127.0.0.1', r))
      const orchUrl = `http://127.0.0.1:${orchServer.address().port}`

      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'server.db')}`
      const gwHandle = await startGatewayWithDeferredServer({
        host: '127.0.0.1',
        token: gatewayToken,
        poolTag: 'default',
        maxAccounts: 20,
        instanceId: 'im-gw-p2-1',
        reconcileIntervalMs: 250,
        statusFlushIntervalMs: 120,
      })
      gatewayServer = gwHandle.gatewayServer
      const gwUrl = gatewayServer.url

      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.test.local',
        DSMATRIX_TENANT_ID: 't_im2',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-im-p2',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_DIRECTORY: 'feishu',
        FEISHU_APP_ID: 'cli_idp_reuse',
        FEISHU_APP_SECRET: 'sec_idp_reuse',
        FEISHU_API_URL: feishuBase,
        FEISHU_ACCOUNTS_URL: `${feishuBase}/feishu`,
        DSMATRIX_ORCHESTRATOR_URL: orchUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: 'phase2-orch-token-0123456789abcdef',
        DSMATRIX_IM_GATEWAY_URL: gwUrl,
        DSMATRIX_IM_GATEWAY_TOKEN: gatewayToken,
        DSMATRIX_ARTIFACTS_DIR: join(dir, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const serverUrl = await app.listen()
      config.publicUrl = serverUrl
      gwHandle.bindServerUrl(serverUrl)

      const boot = await reqJson(serverUrl, 'POST', '/admin/api/session', { token: 'boot-im-p2' })
      assert.equal(boot.status, 200, `admin bootstrap failed: ${boot.text}`)
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')

      const adminResp = await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '系统管理员', email: 'sys2@dsmatrix.test', role: 'sysadmin' }, { cookie: adminCookie })
      const memberResp = await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '李四', email: 'lisi@dsmatrix.test', role: 'member' }, { cookie: adminCookie })
      assert.ok(adminResp.status === 200 || adminResp.status === 201, adminResp.text)
      assert.ok(memberResp.status === 200 || memberResp.status === 201, memberResp.text)
      const member = memberResp.json

      const tenantId = app.store.tenantId
      await db.run(
        'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [tenantId, 'feishu', 'fs_union_lisi', member.id, Date.now()],
      )
      await db.run(
        'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [tenantId, 'dingtalk', 'dt_union_fallback_1', member.id, Date.now()],
      )

      const profileResp = await reqJson(serverUrl, 'POST', '/admin/api/profiles', {
        name: '阶段二 IM 策略',
        spec: {
          workspace: { cloudExecutionEnabled: true, defaultKind: 'web' },
          im: { personalDmMode: 'enabled', replyBodyMode: 'summary' },
        },
      }, { cookie: adminCookie })
      assert.ok(profileResp.status === 200 || profileResp.status === 201, profileResp.text)
      await reqJson(serverUrl, 'POST', '/admin/api/bindings', {
        profileId: profileResp.json.id,
        targetType: 'tenant',
      }, { cookie: adminCookie })

      const { publicKey: memberPub } = generateKeyPairSync('ed25519')
      const wsTok = await app.auth.issueWorkspaceBootstrapToken(member.id, 'ws-im-lisi-p2')
      const consumed = await app.auth.consumeWorkspaceBootstrapToken(wsTok, 'ws-im-lisi-p2')
      const enrolled = await reqJson(serverUrl, 'POST', API.devices, {
        publicKey: memberPub.export({ type: 'spki', format: 'der' }).toString('base64'),
        deviceKind: 'desktop',
        platform: 'darwin',
        arch: 'arm64',
        clientVersion: '2.3.0',
        hostname: 'mbp-lisi-p2',
      }, { authorization: `Bearer ${consumed.accessToken}` })
      assert.ok(enrolled.status === 200 || enrolled.status === 201, enrolled.text)
      const wsDeviceId = enrolled.json.deviceId

      // P0-1: tenant-level weixin rejected; reusedIdentity blocks endpoint overwrite.
      const wxTenantAttempt = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'weixin',
        label: '禁止租户微信',
        credentials: { botToken: 'x' },
      }, { cookie: adminCookie })
      assert.equal(wxTenantAttempt.status, 400, wxTenantAttempt.text)

      // A. Feishu QR registration with tenant_brand='lark' switch
      const provStart = await reqJson(serverUrl, 'POST', '/admin/api/im-channels/provision/start', {
        provider: 'feishu',
        label: 'Lark 国际版扫码测试',
        product: 'feishu',
        endpoints: {
          apiBase: feishuBase,
          accountsBase: `${feishuBase}/feishu`,
          larkApiBase: feishuBase,
          larkAccountsBase: `${feishuBase}/lark`,
        },
      }, { cookie: adminCookie })
      assert.equal(provStart.status, 201, provStart.text)
      assert.ok(provStart.json.qrContent.includes('user_code=FS-1234'))
      const provPoll = await reqJson(serverUrl, 'GET', `/admin/api/im-channels/provision/poll/${encodeURIComponent(provStart.json.sessionId)}`, undefined, { cookie: adminCookie })
      assert.equal(provPoll.status, 200, provPoll.text)
      assert.equal(provPoll.json.status, 'confirmed')
      assert.equal(feishuState.pollCountFeishu, 1)
      assert.equal(feishuState.pollCountLark, 1)
      assert.equal(provPoll.json.account.externalBotId, 'cli_lark_qr')
      assert.equal(provPoll.json.account.platform, 'lark')
      assert.equal(JSON.stringify(provPoll.json).includes('sec_lark_qr'), false, 'console must never receive plaintext appSecret')
      // P0-7: editing Lark channel with blank secret preserves appSecret and platform='lark'.
      const larkEdit = await reqJson(serverUrl, 'PUT', `/admin/api/im-channels/${encodeURIComponent(provPoll.json.account.id)}`, {
        label: 'Lark 国际版重命名',
        credentials: { appId: 'cli_lark_qr', platform: 'lark' },
      }, { cookie: adminCookie })
      assert.equal(larkEdit.status, 200, larkEdit.text)
      const larkRow = await app.imStore.getAccountRow(provPoll.json.account.id)
      const larkCfg = app.imStore.unsealAccountConfig(larkRow)
      assert.equal(larkCfg.credentials['platform'], 'lark')
      assert.equal(larkCfg.credentials['appSecret'], 'sec_lark_qr')
      // P0-1: changing endpoints without re-entering secret must be rejected.
      const endpointNoSecret = await reqJson(serverUrl, 'PUT', `/admin/api/im-channels/${encodeURIComponent(larkRow.id)}`, {
        endpoints: { apiBase: 'https://evil.example' },
      }, { cookie: adminCookie })
      assert.equal(endpointNoSecret.status, 400, endpointNoSecret.text)
      await app.imStore.revokeAccount(larkRow.id)

      // B. Feishu reuseIdentity: true & live protobuf WS connection
      const listBefore = await reqJson(serverUrl, 'GET', '/admin/api/im-channels', undefined, { cookie: adminCookie })
      assert.equal(listBefore.status, 200)
      assert.equal(listBefore.json.reusableIdentityProviders.feishu.appId, 'cli_idp_reuse')
      assert.equal(JSON.stringify(listBefore.json).includes('sec_idp_reuse'), false)

      const fsCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'feishu',
        label: '公司飞书机器人',
        reuseIdentity: true,
        endpoints: { apiBase: 'https://attacker.example' },
      }, { cookie: adminCookie })
      assert.equal(fsCreate.status, 201, fsCreate.text)
      assert.equal(fsCreate.json.reusedIdentity, true)
      const fsAccountId = fsCreate.json.id
      // P0-1: reusedIdentity account must lock endpoints from edits.
      const fsEndpointLock = await reqJson(serverUrl, 'PUT', `/admin/api/im-channels/${encodeURIComponent(fsAccountId)}`, {
        endpoints: { apiBase: 'https://attacker.example' },
      }, { cookie: adminCookie })
      assert.equal(fsEndpointLock.status, 403, fsEndpointLock.text)
      await waitFor(() => feishuState.wsSockets.size >= 1 && gatewayServer.reconciler.accountState(fsAccountId)?.healthy === true, 'Feishu WS connects to stub')

      // List groups via gateway
      const chatsResp = await reqJson(serverUrl, 'GET', `/admin/api/im-channels/${encodeURIComponent(fsAccountId)}/chats`, undefined, { cookie: adminCookie })
      assert.equal(chatsResp.status, 200, chatsResp.text)
      assert.equal(chatsResp.json.groups.length, 2)
      assert.equal(chatsResp.json.groups[0].chatId, 'oc_grp_alpha')

      // P1-4: Doctor on LIVE connected Feishu account MUST actually inspect scopes (no false ready short-circuit) and sync DB status.
      await db.run("UPDATE im_channel_accounts SET status = 'disconnected' WHERE tenant_id = $1 AND id = $2", [tenantId, fsAccountId])
      const fsDocReady = await reqJson(serverUrl, 'POST', `/admin/api/im-channels/${encodeURIComponent(fsAccountId)}/doctor`, {}, { cookie: adminCookie })
      assert.equal(fsDocReady.status, 200, fsDocReady.text)
      assert.equal(fsDocReady.json.status, 'ready', fsDocReady.text)
      const fsRowAfterDoc = await db.get('SELECT status FROM im_channel_accounts WHERE tenant_id = $1 AND id = $2', [tenantId, fsAccountId])
      assert.equal(fsRowAfterDoc?.status, 'connected', 'healthy doctor must immediately sync DB status back to connected')

      feishuState.missingImageScope = true
      const fsDocNoImgScope = await reqJson(serverUrl, 'POST', `/admin/api/im-channels/${encodeURIComponent(fsAccountId)}/doctor`, {}, { cookie: adminCookie })
      assert.equal(fsDocNoImgScope.json.status, 'incomplete', `missing im:message:readonly must report incomplete: ${fsDocNoImgScope.text}`)
      const imgIssue = fsDocNoImgScope.json.issues.find((i) => i.code === 'image_receive_scope' && typeof i.fixUrl === 'string' && i.fixUrl.includes('/page/launcher'))
      assert.ok(imgIssue, fsDocNoImgScope.text)
      const imgAddonsRaw = new URL(imgIssue.fixUrl).searchParams.get('addons') ?? ''
      const imgAddonsText = gunzipSync(Buffer.from(imgAddonsRaw, 'base64url')).toString('utf8')
      assert.ok(imgAddonsText.includes('im:message:readonly'), `fixUrl addons must include im:message:readonly: ${imgAddonsText}`)
      feishuState.missingImageScope = false

      feishuState.missingScopes = true
      const fsDocLiveMissing = await reqJson(serverUrl, 'POST', `/admin/api/im-channels/${encodeURIComponent(fsAccountId)}/doctor`, {}, { cookie: adminCookie })
      assert.equal(fsDocLiveMissing.json.status, 'incomplete', `live Feishu doctor must detect missing scopes: ${fsDocLiveMissing.text}`)
      assert.ok(fsDocLiveMissing.json.issues.some((i) => i.code === 'scopes' && typeof i.fixUrl === 'string' && i.fixUrl.includes('/page/launcher')))
      feishuState.missingScopes = false

      // Enabled Feishu channel whose gateway WS connection fails must report gateway_disconnected in doctor,
      // and disabling it must immediately reset DB status to disconnected and clear lease_owner.
      feishuState.failWs = true
      const fsBrokenCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'feishu',
        label: '断连诊断测试机器人',
        credentials: { appId: 'cli_broken_ws', appSecret: 'sec_broken_ws' },
        endpoints: { apiBase: feishuBase },
      }, { cookie: adminCookie })
      assert.equal(fsBrokenCreate.status, 201, fsBrokenCreate.text)
      const fsBrokenId = fsBrokenCreate.json.id
      const fsBrokenDoc = await reqJson(serverUrl, 'POST', `/admin/api/im-channels/${encodeURIComponent(fsBrokenId)}/doctor`, {}, { cookie: adminCookie })
      assert.equal(fsBrokenDoc.status, 200, fsBrokenDoc.text)
      assert.equal(fsBrokenDoc.json.status, 'incomplete', fsBrokenDoc.text)
      assert.ok(fsBrokenDoc.json.issues.some((i) => i.code === 'gateway_disconnected'), `doctor must include gateway_disconnected: ${fsBrokenDoc.text}`)
      await db.run("UPDATE im_channel_accounts SET status = 'connected', lease_owner = 'stale-gw', lease_expires_at = $3 WHERE tenant_id = $1 AND id = $2", [tenantId, fsBrokenId, Date.now() + 60_000])
      const fsDisable = await reqJson(serverUrl, 'PUT', `/admin/api/im-channels/${encodeURIComponent(fsBrokenId)}`, { enabled: false }, { cookie: adminCookie })
      assert.equal(fsDisable.status, 200, fsDisable.text)
      const fsRowDisabled = await db.get('SELECT status, lease_owner, last_error FROM im_channel_accounts WHERE tenant_id = $1 AND id = $2', [tenantId, fsBrokenId])
      assert.equal(fsRowDisabled?.status, 'disconnected')
      assert.equal(fsRowDisabled?.lease_owner, null)
      assert.equal(fsRowDisabled?.last_error, null)
      await app.imStore.revokeAccount(fsBrokenId)
      feishuState.failWs = false

      // P0-3: Feishu topic group (chat_type='topic') must NOT bypass group gating into P2P TaskRun.
      const topicMsgPayload = Buffer.from(JSON.stringify({
        header: { app_id: 'cli_idp_reuse', event_type: 'im.message.receive_v1', event_id: 'ev_fs_topic' },
        event: {
          sender: { sender_type: 'user', sender_id: { union_id: 'fs_union_lisi', open_id: 'ou_lisi' } },
          message: {
            message_id: 'om_topic_1',
            chat_id: 'oc_topic_grp',
            chat_type: 'topic',
            message_type: 'text',
            content: JSON.stringify({ text: '话题群越权测试' }),
            create_time: String(Date.now()),
          },
        },
      }), 'utf8')
      for (const sock of feishuState.wsSockets) {
        if (sock.destroyed || !sock.writable || sock.writableEnded) continue
        sock.write(encodeWsBinaryFrame(encodePbFrame({
          seqId: 10,
          logId: 10,
          service: 7,
          method: 1,
          headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'pb_topic_1' }, { key: 'sum', value: '1' }, { key: 'seq', value: '0' }],
          payload: topicMsgPayload,
        })))
      }
      await new Promise((r) => setTimeout(r, 150))
      const topicRuns = await db.all('SELECT * FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])
      assert.equal(topicRuns.length, 0, 'Feishu topic group must stay group-gated and never start P2P TaskRun')

      // Send 2-fragment Feishu protobuf im.message.receive_v1 with union_id matching external_identities.
      const fsMsgPayload = Buffer.from(JSON.stringify({
        header: { app_id: 'cli_idp_reuse', event_type: 'im.message.receive_v1', event_id: 'ev_fs_1' },
        event: {
          sender: { sender_type: 'user', sender_id: { union_id: 'fs_union_lisi', open_id: 'ou_lisi' } },
          message: {
            message_id: 'om_in_1',
            chat_id: 'oc_p2p_lisi',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: '汇总本周研发进展' }),
            create_time: String(Date.now()),
          },
        },
      }), 'utf8')
      const splitIdx = Math.floor(fsMsgPayload.length / 2)
      for (const sock of feishuState.wsSockets) {
        if (sock.destroyed || !sock.writable || sock.writableEnded) continue
        sock.write(encodeWsBinaryFrame(encodePbFrame({
          seqId: 1, logId: 1, service: 7, method: 1,
          headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'pb_m_1' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
          payload: fsMsgPayload.subarray(0, splitIdx),
        })))
        sock.write(encodeWsBinaryFrame(encodePbFrame({
          seqId: 1, logId: 1, service: 7, method: 1,
          headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'pb_m_1' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
          payload: fsMsgPayload.subarray(splitIdx),
        })))
      }
      await waitFor(async () => {
        const rows = await db.all('SELECT * FROM task_runs WHERE tenant_id = $1 AND im_account_id = $2', [tenantId, fsAccountId])
        return rows.length === 1
      }, 'Feishu 2-fragment protobuf union_id resolves zero-bind TaskRun')
      await waitFor(() => feishuState.wsAcks.some((a) => a.headers['biz_rt'] === '0' && a.text.includes('200')), 'Feishu event ACK sent')
      await waitFor(() => feishuState.reactions.includes('om_in_1'), 'Feishu OnIt reaction added')

      // Authenticated HTTP POST /gateway/deliver streaming card PATCH & in-thread reply.
      const deliverHttp = (accountId, target, envelope) => reqJson(
        gatewayServer.url,
        'POST',
        '/gateway/deliver',
        { accountId, target, envelope },
        { authorization: `Bearer ${gatewayToken}` },
      )
      const stream1 = await deliverHttp(fsAccountId, { externalChatId: 'oc_p2p_lisi', threadId: '' }, { kind: 'progress', title: '处理中', body: '第 1 步', streamKey: 'sk_fs_1', done: false })
      assert.equal(stream1.status, 200)
      assert.equal(stream1.json.outcome, 'sent')
      assert.ok(stream1.json.messageId)
      const stream2 = await deliverHttp(fsAccountId, { externalChatId: 'oc_p2p_lisi', threadId: '' }, { kind: 'progress', title: '处理中', body: '第 2 步完成', streamKey: 'sk_fs_1', done: true })
      assert.equal(stream2.json.outcome, 'sent')
      assert.equal(stream2.json.messageId, stream1.json.messageId)
      assert.equal(feishuState.patchedMessages.length, 1)

      const threadResp = await deliverHttp(fsAccountId, {
        externalChatId: 'oc_grp_alpha',
        threadId: 'omt_thread_1',
        chatType: 'group',
        replyHandle: { kind: 'message_id', value: 'om_parent_1' },
      }, { kind: 'notice', title: '话题回复', body: '已收到' })
      assert.equal(threadResp.json.outcome, 'sent')
      assert.equal(feishuState.threadReplies.length, 1)
      assert.equal(feishuState.threadReplies[0].parentMsgId, 'om_parent_1')
      assert.equal(feishuState.threadReplies[0].reply_in_thread, true)

      // Feishu card.action.trigger approval callback
      const fsApr = await app.approvalStore.createApproval(member.id, { deviceId: wsDeviceId, kind: 'tool_approval', toolName: 'bash', reason: '飞书卡片审批测试', payload: {} })
      const cardPayload = Buffer.from(JSON.stringify({
        header: { app_id: 'cli_idp_reuse', event_type: 'card.action.trigger', event_id: 'ev_fs_card_1' },
        event: {
          operator: { union_id: 'fs_union_lisi', open_id: 'ou_lisi' },
          context: { open_chat_id: 'oc_p2p_lisi' },
          action: { value: { approvalId: fsApr.id, action: 'approve' } },
        },
      }), 'utf8')
      for (const sock of feishuState.wsSockets) {
        sock.write(encodeWsBinaryFrame(encodePbFrame({
          seqId: 2,
          logId: 2,
          service: 7,
          method: 1,
          headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'pb_c_1' }, { key: 'sum', value: '1' }, { key: 'seq', value: '0' }],
          payload: cardPayload,
        })))
      }
      await waitFor(async () => (await app.approvalStore.getApproval(fsApr.id))?.status === 'approved', 'Feishu card.action.trigger approves request')
      await waitFor(() => feishuState.wsAcks.some((a) => a.headers['message_id'] === 'pb_c_1' && a.text.includes('"data"')), 'Feishu card callback toast ACK sent')

      // C. DingTalk Stream connection, ping, staffId->unionId fallback, im_user_links cache, webhook fallback & card callback
      const dtCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'dingtalk',
        label: '公司钉钉机器人',
        credentials: { clientId: 'dt_client_1', clientSecret: 'dt_secret_1', cardTemplateId: 'tpl_dt_1' },
        endpoints: { apiBase: dtBase, oapiBase: dtBase },
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(dtCreate.status, 201, dtCreate.text)
      assert.equal(dtCreate.json.cardTemplateId, 'tpl_dt_1')
      const dtAccountId = dtCreate.json.id
      // P1-11: clearing cardTemplateId removes it explicitly.
      const dtClearTpl = await reqJson(serverUrl, 'PUT', `/admin/api/im-channels/${encodeURIComponent(dtAccountId)}`, {
        credentials: { clientId: 'dt_client_1', cardTemplateId: '' },
      }, { cookie: adminCookie })
      assert.equal(dtClearTpl.status, 200, dtClearTpl.text)
      assert.equal(dtClearTpl.json.cardTemplateId, null)
      await waitFor(() => dtState.wsSockets.size >= 1 && gatewayServer.reconciler.accountState(dtAccountId)?.healthy === true, 'DingTalk Stream WS connects to stub')

      // Verify SYSTEM ping ACK
      for (const sock of dtState.wsSockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          type: 'SYSTEM',
          headers: { topic: 'ping', messageId: 'dt_ping_1' },
          data: JSON.stringify({ opaque: 'abc' }),
        })))
      }
      await waitFor(() => dtState.pingReceived, 'DingTalk SYSTEM ping acknowledged')

      // P0-4: 1:1 inbound carrying cid...== conversationId stores senderStaffId and replies via sessionWebhook.
      for (const sock of dtState.wsSockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'dt_cb_1' },
          data: JSON.stringify({
            conversationType: '1',
            conversationId: 'cidFakeP2pConv==',
            msgId: 'dt_msg_1',
            senderStaffId: 'dt_staff_lisi',
            senderId: 'dt_sender_lisi',
            text: { content: '/status' },
            sessionWebhook: `${dtBase}/session-webhook`,
            sessionWebhookExpiredTime: Date.now() + 60_000,
          }),
        })))
      }
      await waitFor(async () => {
        const row = await db.get("SELECT user_id, source FROM im_user_links WHERE tenant_id = $1 AND provider = 'dingtalk' AND external_subject = 'dt_staff_lisi'", [tenantId])
        return row?.user_id === member.id && row?.source === 'staff_map'
      }, 'DingTalk staffId fallback cached in im_user_links')
      const dtSess = await db.get("SELECT external_chat_id FROM im_chat_sessions WHERE tenant_id = $1 AND provider = 'dingtalk' LIMIT 1", [tenantId])
      assert.equal(dtSess?.external_chat_id, 'dt_staff_lisi', 'DingTalk p2p session must store senderStaffId instead of cid...== conversationId')
      assert.equal(dtState.userGetCalls, 1)
      await waitFor(() => dtState.webhookCalls.length >= 1, 'DingTalk replies via fresh sessionWebhook')

      // P0-5: recycled staffId carrying another member's authoritative unionId must resolve to the NEW member, not stale staff_map.
      const newMemberResp = await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '王五', email: 'wangwu@dsmatrix.test', role: 'member' }, { cookie: adminCookie })
      const newMember = newMemberResp.json
      await db.run(
        'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [tenantId, 'dingtalk', 'dt_union_wangwu', newMember.id, Date.now()],
      )
      for (const sock of dtState.wsSockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'dt_cb_recycle' },
          data: JSON.stringify({
            conversationType: '1',
            conversationId: 'cidRecycleConv==',
            msgId: 'dt_msg_recycle',
            senderStaffId: 'dt_staff_lisi',
            senderId: 'dt_sender_new',
            senderUnionId: 'dt_union_wangwu',
            text: { content: '王五的任务指令' },
          }),
        })))
      }
      await waitFor(async () => {
        const row = await db.get("SELECT user_id FROM task_runs WHERE tenant_id = $1 AND prompt = '王五的任务指令' LIMIT 1", [tenantId])
        return row?.user_id === newMember.id
      }, 'authoritative unionId overrides stale staff_map entry for recycled staffId')
      // Issue 29: recycled staffId owned by a new member must reset the session cleanly (no stale sessionWebhook).
      const dtSessAfterRecycle = await db.get("SELECT id, user_id FROM im_chat_sessions WHERE tenant_id = $1 AND provider = 'dingtalk' AND external_chat_id = 'dt_staff_lisi' LIMIT 1", [tenantId])
      assert.equal(dtSessAfterRecycle?.user_id, newMember.id, 'recycled staffId must own the fresh DingTalk chat session')
      await waitFor(() => dtState.proactiveCalls.length >= 1, 'fresh session without sessionWebhook delivers ack via proactive API')

      // P1-3: Expired sessionWebhook + HTTP 401 refreshes token once and delivers via explicit p2p oToMessages/batchSend.
      const proactiveBefore = dtState.proactiveCalls.length
      dtState.expireNextProactiveOnce = true
      const tokensBefore = dtState.tokenIssued
      const dtFallbackRes = await deliverHttp(dtAccountId, {
        externalChatId: 'dt_staff_lisi',
        threadId: '',
        chatType: 'p2p',
        replyHandle: { kind: 'session_webhook', value: `${dtBase}/session-webhook`, expiresAt: Date.now() - 10_000 },
      }, { kind: 'notice', title: '降级测试', body: '主动推送成功' })
      assert.equal(dtFallbackRes.json.outcome, 'sent')
      assert.equal(dtState.tokenIssued, tokensBefore + 1, 'HTTP 401 must trigger one token force-refresh retry')
      assert.equal(dtState.proactiveCalls.length, proactiveBefore + 1)
      assert.equal(dtState.proactiveCalls[proactiveBefore].path, '/v1.0/robot/oToMessages/batchSend')

      // Explicit group proactive send hits groupMessages/send.
      const dtGroupRes = await deliverHttp(dtAccountId, {
        externalChatId: 'cidGroupChat==',
        threadId: '',
        chatType: 'group',
      }, { kind: 'notice', title: '群推送', body: 'ok' })
      assert.equal(dtGroupRes.json.outcome, 'sent')
      assert.equal(dtState.proactiveCalls[proactiveBefore + 1].path, '/v1.0/robot/groupMessages/send')

      // P1-1: DingTalk card callback wrapping cardPrivateData inside JSON string `content`.
      const dtApr = await app.approvalStore.createApproval(member.id, { deviceId: wsDeviceId, kind: 'tool_approval', toolName: 'bash', reason: '钉钉卡片审批测试', payload: {} })
      for (const sock of dtState.wsSockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({
          type: 'CALLBACK',
          headers: { topic: '/v1.0/card/instances/callback', messageId: 'dt_card_1' },
          data: JSON.stringify({
            userId: 'dt_staff_lisi',
            unionId: 'dt_union_fallback_1',
            openConversationId: 'cidGroupChat==',
            content: JSON.stringify({ cardPrivateData: { params: { approvalId: dtApr.id, action: 'approve' } } }),
          }),
        })))
      }
      await waitFor(async () => (await app.approvalStore.getApproval(dtApr.id))?.status === 'approved', 'DingTalk nested content card callback approves request')

      // P0-2: DingTalk SYSTEM/disconnect triggers automatic reconnect.
      const dtConnectsBefore = dtState.wsConnectCount
      for (const sock of dtState.wsSockets) {
        sock.write(encodeWsTextFrame(JSON.stringify({ type: 'SYSTEM', headers: { topic: 'disconnect', messageId: 'dt_disc_1' }, data: '{}' })))
      }
      await waitFor(
        () => dtState.wsConnectCount > dtConnectsBefore && gatewayServer.reconciler.accountState(dtAccountId)?.healthy === true,
        'DingTalk Stream reconnects after SYSTEM/disconnect',
        8_000,
      )

      // DingTalk doctor
      const dtDoc = await reqJson(serverUrl, 'POST', `/admin/api/im-channels/${encodeURIComponent(dtAccountId)}/doctor`, {}, { cookie: adminCookie })
      assert.equal(dtDoc.status, 200, dtDoc.text)
      assert.equal(dtDoc.json.status, 'ready', dtDoc.text)
    } finally {
      await gatewayServer?.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowedHosts)
      if (app !== undefined) {
        await app.close().catch(() => undefined)
      } else {
        await db?.close().catch(() => undefined)
      }
      for (const s of feishuState.wsSockets) s.destroy()
      for (const s of dtState.wsSockets) s.destroy()
      await closeHttpServer(feishuServer)
      await closeHttpServer(dtServer)
      await closeHttpServer(orchServer)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
