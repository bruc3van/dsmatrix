import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API } from '@dsmatrix/protocol'
import { createImGatewayServer } from '@dsmatrix/im-gateway'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { WS_GUID, closeHttpServer, restoreEnvVar, reqJson, waitFor, encodeWsTextFrame, decodeWsFrames } from './stubs.mjs'

export function registerPrivacyAndRegressionsTests(sharedServerSecret) {
  test('2.3.0-rc.7 regression matrix: privacy, cross-group isolation, concurrency, webhook allowlist, dedup, queue recovery, lease enforcement, rebinding & prompt limits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-reg-'))
    const gatewayToken = 'reg-im-gateway-secret-token-0123456789abcdef'
    const prevAllowedHosts = process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS']

    const deliveredLog = []
    const leaseWsSockets = new Set()
    let fakeGw
    let orchStub
    let leaseStubServer
    let leaseWsServer
    let db
    let app
    let leaseGateway
    try {
      process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'] = '127.0.0.1'

      fakeGw = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (req.url === '/gateway/deliver') {
            const parsed = JSON.parse(raw || '{}')
            deliveredLog.push(parsed)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ outcome: 'sent', messageId: `msg_${deliveredLog.length}` }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        })
      })
      await new Promise((r) => fakeGw.listen(0, '127.0.0.1', r))
      const fakeGwUrl = `http://127.0.0.1:${fakeGw.address().port}`

      orchStub = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, workspaceId: 'ws_reg', tier: 'web', status: 'running' }))
      })
      await new Promise((r) => orchStub.listen(0, '127.0.0.1', r))
      const orchStubUrl = `http://127.0.0.1:${orchStub.address().port}`

      // Lease-expiry stub for Issue 13 real gateway reconciler test
      let leaseReconcileCalls = 0
      leaseWsServer = createServer((_req, res) => { res.writeHead(426); res.end() })
      leaseWsServer.on('upgrade', (req, socket) => {
        const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        leaseWsSockets.add(socket)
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
              const frame = JSON.parse(f.payload.toString('utf8'))
              if (frame.cmd === 'aibot_subscribe') {
                socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: frame.headers?.req_id }, errcode: 0, errmsg: 'ok' })))
              }
            }
          }
        })
        socket.on('close', () => leaseWsSockets.delete(socket))
      })
      await new Promise((r) => leaseWsServer.listen(0, '127.0.0.1', r))
      const leaseWsPort = leaseWsServer.address().port
      leaseStubServer = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          if (req.url === '/internal/im/reconcile') {
            leaseReconcileCalls += 1
            if (leaseReconcileCalls === 1) {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({
                leaseTtlMs: 1500,
                renewedAccountIds: ['ima_lease_exp'],
                startAccounts: [{
                  accountId: 'ima_lease_exp',
                  provider: 'wecom',
                  ownerUserId: null,
                  credentials: { botId: 'bot_lease', secret: 'sec_lease' },
                  endpoints: { wsUrl: `ws://127.0.0.1:${leaseWsPort}/ws` },
                  cursor: null,
                  revision: 1,
                }],
              }))
              return
            }
            res.writeHead(503, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'server_unavailable' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        })
      })
      await new Promise((r) => leaseStubServer.listen(0, '127.0.0.1', r))
      const leaseStubUrl = `http://127.0.0.1:${leaseStubServer.address().port}`

      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(dir, 'reg.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.reg.local',
        DSMATRIX_TENANT_ID: `t_im_reg_${randomUUID().slice(0, 8)}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-im-reg',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: orchStubUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: 'reg-orch-token-0123456789abcdef0123456789',
        DSMATRIX_IM_GATEWAY_URL: fakeGwUrl,
        DSMATRIX_IM_GATEWAY_TOKEN: gatewayToken,
        FEISHU_VERIFICATION_TOKEN: 'fs-verify-reg-123',
        DSMATRIX_ARTIFACTS_DIR: join(dir, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const serverUrl = await app.listen()
      config.publicUrl = serverUrl
      const tenantId = app.store.tenantId

      const boot = await reqJson(serverUrl, 'POST', '/admin/api/session', { token: 'boot-im-reg' })
      assert.equal(boot.status, 200)
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')

      const userA = (await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '成员甲', email: 'a@reg.test', role: 'member' }, { cookie: adminCookie })).json
      const userB = (await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '成员乙', email: 'b@reg.test', role: 'member' }, { cookie: adminCookie })).json
      const svc = (await reqJson(serverUrl, 'POST', '/admin/api/service-accounts', { name: '研发服务号', ownerUserId: userA.id }, { cookie: adminCookie })).json
      const prof = (await reqJson(serverUrl, 'POST', '/admin/api/profiles', {
        name: 'Reg IM Policy',
        spec: {
          workspace: { cloudExecutionEnabled: true, defaultKind: 'web' },
          im: { personalDmMode: 'enabled', replyBodyMode: 'summary' },
        },
      }, { cookie: adminCookie })).json
      await reqJson(serverUrl, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant' }, { cookie: adminCookie })

      // Register active device for userA and userB so P2P runs target active devices without orchestrator.
      const enrollDevice = async (u, hostname) => {
        const kp = generateKeyPairSync('ed25519')
        const tok = await app.auth.issueWorkspaceBootstrapToken(u.id, `ws_${hostname}`)
        const consumed = await app.auth.consumeWorkspaceBootstrapToken(tok, `ws_${hostname}`)
        const res = await reqJson(serverUrl, 'POST', API.devices, {
          publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
          deviceKind: 'desktop',
          platform: 'linux',
          arch: 'x64',
          hostname,
          clientVersion: '2.3.0',
          remoteDispatchEnabled: true,
        }, { authorization: `Bearer ${consumed.accessToken}` })
        assert.ok(res.status === 200 || res.status === 201, res.text)
        await db.run('UPDATE devices SET remote_dispatch_enabled = 1 WHERE tenant_id = $1 AND id = $2', [tenantId, res.json.deviceId])
        return { deviceId: res.json.deviceId, accessToken: consumed.accessToken, privateKey: kp.privateKey }
      }
      const devA = await enrollDevice(userA, 'host-a')
      await enrollDevice(userB, 'host-b')

      // --- Issue 1: Admin personal run privacy (final_reply_text, prompt, error_summary, artifacts stripped) ---
      const personalRun = await app.automationStore.createMemberRun({
        userId: userA.id,
        triggeredBy: userA.id,
        targetDeviceId: devA.deviceId,
        prompt: '个人机密提示词-SECRET-PROMPT',
      })
      await db.run(
        "UPDATE task_runs SET status = 'failed', final_reply_text = $1, error_summary = $2, finished_at = $3 WHERE tenant_id = $4 AND id = $5",
        ['个人机密完整回复-SECRET-REPLY', '个人机密错误摘要-SECRET-ERR', Date.now(), tenantId, personalRun.id],
      )
      const adminListRes = await reqJson(serverUrl, 'GET', '/admin/api/runs', undefined, { cookie: adminCookie })
      assert.equal(adminListRes.status, 200)
      const adminPersonalRow = adminListRes.json.find((r) => r.id === personalRun.id)
      assert.ok(adminPersonalRow)
      assert.equal(adminPersonalRow.contentPrivate, true)
      assert.equal(adminPersonalRow.final_reply_text, null, 'Issue 1: admin list must redact personal final_reply_text')
      assert.equal(adminPersonalRow.prompt, null, 'Issue 1: admin list must redact personal prompt')
      assert.equal(adminPersonalRow.error_summary, null, 'Issue 1: admin list must redact personal error_summary')
      const adminDetailRes = await reqJson(serverUrl, 'GET', `/admin/api/runs/${encodeURIComponent(personalRun.id)}`, undefined, { cookie: adminCookie })
      assert.equal(adminDetailRes.status, 200)
      assert.equal(adminDetailRes.json.run.final_reply_text, null, 'Issue 1: admin detail must redact personal final_reply_text')
      assert.equal(adminDetailRes.json.run.prompt, null, 'Issue 1: admin detail must redact personal prompt')
      assert.equal(adminDetailRes.json.run.error_summary, null, 'Issue 1: admin detail must redact personal error_summary')
      assert.deepEqual(adminDetailRes.json.artifacts, [], 'Issue 1: admin detail must not expose personal artifacts')

      // Create WeCom gateway channel and lease it to 'gw-reg-owner'
      const wcCreate = await reqJson(serverUrl, 'POST', '/admin/api/im-channels', {
        provider: 'wecom',
        label: '测试企微通道',
        credentials: { botId: 'bot_reg_1', secret: 'sec_reg_1' },
        endpoints: { wsUrl: 'wss://127.0.0.1:9443/ws' },
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(wcCreate.status, 201, wcCreate.text)
      const wcAccountId = wcCreate.json.id
      const reconcileRes = await reqJson(serverUrl, 'POST', '/internal/im/reconcile', {
        instanceId: 'gw-reg-owner',
        poolTag: 'default',
        maxAccounts: 10,
      }, { authorization: `Bearer ${gatewayToken}` })
      assert.equal(reconcileRes.status, 200)
      assert.ok(reconcileRes.json.leaseTtlMs > 0, 'reconcile must return leaseTtlMs')
      assert.ok(reconcileRes.json.renewedAccountIds.includes(wcAccountId))

      // --- Issue 4: Gateway group binding rejects web_workspace with 400; legacy webhook allows it ---
      const badGwBind = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'wecom',
        accountId: wcAccountId,
        externalChatId: 'grp_ws_reject',
        targetKind: 'web_workspace',
        targetUserId: userA.id,
        allowedUserIds: [userA.id],
      }, { cookie: adminCookie })
      assert.equal(badGwBind.status, 400, 'Issue 4: gateway group binding to web_workspace must return 400')
      assert.equal(badGwBind.json.error, 'unsupported_gateway_group_target')

      const badAccountBind = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'wecom',
        accountId: 'im_nonexistent_channel',
        externalChatId: 'grp_bad_acc',
        targetKind: 'service_job',
        targetUserId: userA.id,
        allowedUserIds: [userA.id],
      }, { cookie: adminCookie })
      assert.equal(badAccountBind.status, 400, 'non-existent accountId must be rejected with 400')
      assert.equal(badAccountBind.json.error, 'invalid_im_account')

      const crossProviderBind = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'feishu',
        accountId: wcAccountId,
        externalChatId: 'grp_cross_provider',
        targetKind: 'service_job',
        targetUserId: userA.id,
        allowedUserIds: [userA.id],
      }, { cookie: adminCookie })
      assert.equal(crossProviderBind.status, 400, 'cross-provider accountId must be rejected with 400')
      assert.equal(crossProviderBind.json.error, 'invalid_im_account')

      const okWebhookWsBind = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'feishu',
        accountId: '',
        externalChatId: 'legacy_ws_chat',
        externalUserId: 'fs_user_pinned',
        targetKind: 'web_workspace',
        targetUserId: userA.id,
      }, { cookie: adminCookie })
      assert.equal(okWebhookWsBind.status, 201, okWebhookWsBind.text)
      const pinnedBindingId = okWebhookWsBind.json.id

      // --- Issue 6: Editing binding omitting externalUserId preserves it; explicit null clears it ---
      const putKeepRes = await reqJson(serverUrl, 'PUT', `/admin/api/im-bindings/${encodeURIComponent(pinnedBindingId)}`, {
        provider: 'feishu',
        accountId: '',
        externalChatId: 'legacy_ws_chat',
        targetKind: 'web_workspace',
        targetUserId: userA.id,
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(putKeepRes.status, 200, putKeepRes.text)
      assert.equal(putKeepRes.json.externalUserId, 'fs_user_pinned', 'Issue 6: omitting externalUserId on PUT must preserve existing value')
      const putClearRes = await reqJson(serverUrl, 'PUT', `/admin/api/im-bindings/${encodeURIComponent(pinnedBindingId)}`, {
        provider: 'feishu',
        accountId: '',
        externalChatId: 'legacy_ws_chat',
        externalUserId: null,
        targetKind: 'web_workspace',
        targetUserId: userA.id,
        enabled: true,
      }, { cookie: adminCookie })
      assert.equal(putClearRes.status, 200, putClearRes.text)
      assert.equal(putClearRes.json.externalUserId, null, 'Issue 6: explicit null externalUserId must clear it')

      // --- Issue 2: Cross-group notification isolation for multiple service jobs owned by same human ---
      const jobA = (await reqJson(serverUrl, 'POST', '/admin/api/schedules', {
        name: '群A任务',
        ownerUserId: svc.id,
        prompt: '群A基础指令',
        scheduleKind: 'daily',
        scheduleExpr: '23:50',
        timeZone: 'UTC',
      }, { cookie: adminCookie })).json
      const jobB = (await reqJson(serverUrl, 'POST', '/admin/api/schedules', {
        name: '群B任务',
        ownerUserId: svc.id,
        prompt: '群B基础指令',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
      }, { cookie: adminCookie })).json
      const jobUnbound = (await reqJson(serverUrl, 'POST', '/admin/api/schedules', {
        name: '未绑定群任务',
        ownerUserId: svc.id,
        prompt: '未绑定基础指令',
        scheduleKind: 'daily',
        scheduleExpr: '23:59',
        timeZone: 'UTC',
      }, { cookie: adminCookie })).json
      const bindGroupA = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'wecom',
        accountId: wcAccountId,
        externalChatId: 'chat_group_a',
        targetKind: 'service_job',
        targetJobId: jobA.id,
        allowedUserIds: [userA.id],
      }, { cookie: adminCookie })
      const bindGroupB = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'wecom',
        accountId: wcAccountId,
        externalChatId: 'chat_group_b',
        targetKind: 'service_job',
        targetJobId: jobB.id,
        allowedUserIds: [userA.id],
      }, { cookie: adminCookie })
      assert.equal(bindGroupA.status, 201, bindGroupA.text)
      assert.equal(bindGroupB.status, 201, bindGroupB.text)

      deliveredLog.length = 0
      const trigJobA = (await reqJson(serverUrl, 'POST', `/admin/api/schedules/${encodeURIComponent(jobA.id)}/trigger`, {}, { cookie: adminCookie })).json
      await app.automationStore.cancelRun(trigJobA.id, 'sys', 'done_test')
      await waitFor(() => deliveredLog.some((d) => d.target?.externalChatId === 'chat_group_a'), 'Group A terminal notification delivered')
      assert.equal(deliveredLog.some((d) => d.target?.externalChatId === 'chat_group_b'), false, 'Issue 2: Group A run must never notify Group B')

      deliveredLog.length = 0
      const trigUnbound = (await reqJson(serverUrl, 'POST', `/admin/api/schedules/${encodeURIComponent(jobUnbound.id)}/trigger`, {}, { cookie: adminCookie })).json
      await app.approvalStore.createApproval(svc.id, { runId: trigUnbound.id, kind: 'tool_approval', toolName: 'bash', reason: '未绑定任务审批', payload: {} })
      await app.automationStore.cancelRun(trigUnbound.id, 'sys', 'done_unbound')
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(deliveredLog.some((d) => d.target?.externalChatId === 'chat_group_a' || d.target?.externalChatId === 'chat_group_b'), false, 'Issue 2: unbound service job must never leak notifications to group bindings')

      // --- Issue 5: Legacy webhook service_job enforces allowedUserIds allowlist ---
      await db.run(
        'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [tenantId, 'feishu', 'fs_user_a', userA.id, Date.now()],
      )
      await db.run(
        'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [tenantId, 'feishu', 'fs_user_b', userB.id, Date.now()],
      )
      const hookJobBind = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'feishu',
        accountId: '',
        externalChatId: 'oc_hook_allowlist',
        targetKind: 'service_job',
        targetJobId: jobA.id,
        allowedUserIds: [userA.id],
      }, { cookie: adminCookie })
      assert.equal(hookJobBind.status, 201, hookJobBind.text)
      const runsBeforeHook = (await db.all('SELECT id FROM task_runs WHERE tenant_id = $1 AND job_id = $2', [tenantId, jobA.id])).length
      const deniedHook = await reqJson(serverUrl, 'POST', '/v1/im/feishu/webhook', {
        header: { event_id: 'ev_hook_deny_b', token: 'fs-verify-reg-123' },
        event: {
          sender: { sender_id: { union_id: 'fs_user_b', open_id: 'ou_b' } },
          message: { message_id: 'm_deny_b', chat_id: 'oc_hook_allowlist', content: JSON.stringify({ text: '越权触发' }) },
        },
      })
      assert.equal(deniedHook.status, 200)
      assert.equal(deniedHook.json.dispatched, false, 'Issue 5: unauthorized legacy webhook sender must be blocked')
      assert.equal((await db.all('SELECT id FROM task_runs WHERE tenant_id = $1 AND job_id = $2', [tenantId, jobA.id])).length, runsBeforeHook)
      const allowedHook = await reqJson(serverUrl, 'POST', '/v1/im/feishu/webhook', {
        header: { event_id: 'ev_hook_allow_a', token: 'fs-verify-reg-123' },
        event: {
          sender: { sender_id: { union_id: 'fs_user_a', open_id: 'ou_a' } },
          message: { message_id: 'm_allow_a', chat_id: 'oc_hook_allowlist', content: JSON.stringify({ text: '授权触发' }) },
        },
      })
      assert.equal(allowedHook.status, 200)
      assert.equal(allowedHook.json.dispatched, true, 'Issue 5: allowlisted legacy webhook sender must succeed')
      assert.equal((await db.all('SELECT id FROM task_runs WHERE tenant_id = $1 AND job_id = $2', [tenantId, jobA.id])).length, runsBeforeHook + 1)

      // --- Issue 32: 64,000-char job prompt + group append preserved intact; >8,000-char append rejected ---
      const longBasePrompt = '基'.repeat(64_000)
      const longJob = (await reqJson(serverUrl, 'POST', '/admin/api/schedules', {
        name: '超长提示词任务',
        ownerUserId: svc.id,
        prompt: longBasePrompt,
        scheduleKind: 'daily',
        scheduleExpr: '23:40',
        timeZone: 'UTC',
      }, { cookie: adminCookie })).json
      assert.ok(longJob.id)
      const bindLongJob = await reqJson(serverUrl, 'POST', '/admin/api/im-bindings', {
        provider: 'wecom',
        accountId: wcAccountId,
        externalChatId: 'chat_long_prompt',
        targetKind: 'service_job',
        targetJobId: longJob.id,
        allowedUserIds: [userA.id],
        allowPromptOverride: true,
      }, { cookie: adminCookie })
      assert.equal(bindLongJob.status, 201, bindLongJob.text)
      await db.run(
        'INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [tenantId, 'wecom', 'wc_user_a', userA.id, Date.now()],
      )
      const sendGatewayInbound = (payload) => reqJson(serverUrl, 'POST', '/internal/im/inbound', {
        instanceId: payload.instanceId ?? 'gw-reg-owner',
        accountId: wcAccountId,
        provider: 'wecom',
        kind: 'message',
        messageId: payload.messageId,
        externalChatId: payload.externalChatId,
        chatType: payload.chatType,
        sender: { externalUserId: payload.senderExternalId },
        text: payload.text,
        occurredAt: Date.now(),
      }, { authorization: `Bearer ${gatewayToken}` })

      const appendNote = '补'.repeat(500)
      const longOkRes = await sendGatewayInbound({
        messageId: 'msg_long_ok',
        externalChatId: 'chat_long_prompt',
        chatType: 'group',
        senderExternalId: 'wc_user_a',
        text: appendNote,
      })
      assert.equal(longOkRes.status, 200, longOkRes.text)
      assert.equal(longOkRes.json.dispatched, true, longOkRes.text)
      const longRunRow = await db.get('SELECT prompt FROM task_runs WHERE tenant_id = $1 AND job_id = $2 ORDER BY queued_at DESC LIMIT 1', [tenantId, longJob.id])
      assert.ok(longRunRow.prompt.startsWith(longBasePrompt), 'Issue 32: full 64,000-char job prompt must be preserved')
      assert.ok(longRunRow.prompt.includes(appendNote), 'Issue 32: appended group note must be preserved')

      const oversizedRes = await sendGatewayInbound({
        messageId: 'msg_long_reject',
        externalChatId: 'chat_long_prompt',
        chatType: 'group',
        senderExternalId: 'wc_user_a',
        text: '超'.repeat(8_500),
      })
      assert.equal(oversizedRes.status, 200)
      assert.equal(oversizedRes.json.dispatched, false, 'Issue 32: >8000-char group append must be rejected')
      assert.equal(oversizedRes.json.reason, 'prompt_append_too_long')

      // --- Issue 3: Concurrent burst on idle P2P session serializes via pending claim; /stop clears all ---
      const [burst1, burst2] = await Promise.all([
        sendGatewayInbound({
          messageId: 'msg_burst_1',
          externalChatId: 'p2p_burst_a',
          chatType: 'p2p',
          senderExternalId: 'wc_user_a',
          text: '并发消息一',
        }),
        sendGatewayInbound({
          messageId: 'msg_burst_2',
          externalChatId: 'p2p_burst_a',
          chatType: 'p2p',
          senderExternalId: 'wc_user_a',
          text: '并发消息二',
        }),
      ])
      const burstKinds = [burst1.json, burst2.json].map((r) => (r.queued ? 'queued' : (r.dispatched ? 'dispatched' : `other:${String(r.reason)}`))).sort()
      assert.deepEqual(burstKinds, ['dispatched', 'queued'], 'Issue 3: concurrent burst must dispatch 1 and queue 1')
      const stopRes = await sendGatewayInbound({
        messageId: 'msg_burst_stop',
        externalChatId: 'p2p_burst_a',
        chatType: 'p2p',
        senderExternalId: 'wc_user_a',
        text: '/stop',
      })
      assert.equal(stopRes.status, 200)
      const activeBurstRuns = await db.all(
        "SELECT id FROM task_runs WHERE tenant_id = $1 AND user_id = $2 AND prompt IN ('并发消息一', '并发消息二') AND status IN ('queued', 'leased', 'running')",
        [tenantId, userA.id],
      )
      assert.equal(activeBurstRuns.length, 0, 'Issue 3: /stop must leave zero active or queued runs from burst')

      // --- Issue 11: Two-phase inbound dedup releases on transient failure and allows retry ---
      const claim1 = await app.imStore.claimInboundDedup('wecom', 'transient_dedup_key_1')
      assert.equal(claim1.kind, 'claimed')
      const claim2 = await app.imStore.claimInboundDedup('wecom', 'transient_dedup_key_1')
      assert.equal(claim2.kind, 'in_progress')
      await app.imStore.releaseInboundDedup('wecom', 'transient_dedup_key_1')
      const claim3 = await app.imStore.claimInboundDedup('wecom', 'transient_dedup_key_1')
      assert.equal(claim3.kind, 'claimed', 'Issue 11: released dedup claim must allow retry')
      await app.imStore.completeInboundDedup('wecom', 'transient_dedup_key_1', { status: 'dispatched' })
      const claim4 = await app.imStore.claimInboundDedup('wecom', 'transient_dedup_key_1')
      assert.equal(claim4.kind, 'duplicate')
      assert.equal(claim4.cachedResult?.status, 'dispatched')

      // --- Issue 12: Non-destructive queue claim retries after transient failure via drainIdleSessionQueues ---
      const qStart = await sendGatewayInbound({
        messageId: 'msg_q_1',
        externalChatId: 'p2p_q_retry',
        chatType: 'p2p',
        senderExternalId: 'wc_user_a',
        text: '主任务一',
      })
      assert.equal(qStart.json.dispatched, true, qStart.text)
      const qFollow = await sendGatewayInbound({
        messageId: 'msg_q_2',
        externalChatId: 'p2p_q_retry',
        chatType: 'p2p',
        senderExternalId: 'wc_user_a',
        text: '排队任务二',
      })
      assert.equal(qFollow.json.queued, true, qFollow.text)
      const qSess = await db.get("SELECT id, active_run_id FROM im_chat_sessions WHERE tenant_id = $1 AND external_chat_id = 'p2p_q_retry'", [tenantId])
      // Non-destructive claim retains row in 'dispatching'; requeue retains row with attempts>=1; drainIdleSessionQueues recovers it.
      const claimedQ = await app.imStore.completeSessionRunAndClaimNext({ sessionId: qSess.id, runId: qSess.active_run_id, dshSessionId: null })
      assert.ok(claimedQ?.nextMsg !== undefined && claimedQ.claimToken !== undefined, 'Issue 12: completeSessionRunAndClaimNext must claim queued message')
      const midRow = await db.get('SELECT state, attempts FROM im_session_queue WHERE tenant_id = $1 AND id = $2', [tenantId, claimedQ.nextMsg.id])
      assert.equal(midRow?.state, 'dispatching', 'Issue 12: claimed queue row must stay persisted in dispatching state until acked')
      assert.equal(Number(midRow?.attempts), 1)
      await app.imStore.releaseSessionClaim(qSess.id, claimedQ.claimToken)
      await app.imStore.requeueSessionQueueMessage(claimedQ.nextMsg.id, Date.now() - 1000, 'transient_orch_503')
      const requeuedRow = await db.get('SELECT state, attempts, last_error FROM im_session_queue WHERE tenant_id = $1 AND id = $2', [tenantId, claimedQ.nextMsg.id])
      assert.equal(requeuedRow?.state, 'queued')
      assert.equal(Number(requeuedRow?.attempts), 1)
      assert.equal(requeuedRow?.last_error, 'transient_orch_503')
      await app.imDispatch.drainIdleSessionQueues()
      await waitFor(async () => {
        const r2 = await db.get("SELECT id FROM task_runs WHERE tenant_id = $1 AND prompt = '排队任务二' LIMIT 1", [tenantId])
        const qLeft = await db.get('SELECT id FROM im_session_queue WHERE tenant_id = $1 AND id = $2', [tenantId, claimedQ.nextMsg.id])
        return r2 !== undefined && qLeft === undefined
      }, 'Issue 12: drainIdleSessionQueues retries and dispatches retained queue message and acks row')

      // --- Issue 19: Disabling IM account clears queued DM messages ---
      const qBeforeDisable = await sendGatewayInbound({
        messageId: 'msg_q_disable',
        externalChatId: 'p2p_q_retry',
        chatType: 'p2p',
        senderExternalId: 'wc_user_a',
        text: '停用后不应执行的排队消息',
      })
      assert.equal(qBeforeDisable.json.queued, true, qBeforeDisable.text)
      await app.imStore.updateAccount(wcAccountId, { enabled: false })
      const remainingAfterDisable = await db.all('SELECT id FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [tenantId, qSess.id])
      assert.equal(remainingAfterDisable.length, 0, 'Issue 19: disabling IM account must clear queued DM messages')

      // --- Issue 29: Re-linking external sender from userA to userB clears userA's queue and resets session ---
      await app.imStore.updateAccount(wcAccountId, { enabled: true })
      await reqJson(serverUrl, 'POST', '/internal/im/reconcile', { instanceId: 'gw-reg-owner', poolTag: 'default', maxAccounts: 10 }, { authorization: `Bearer ${gatewayToken}` })
      await app.imStore.upsertUserLink('wecom', 'wc_rebind_sub', userA.id, 'bind_code')
      const rb1 = await sendGatewayInbound({
        messageId: 'msg_rb_1',
        externalChatId: 'p2p_rebind_chat',
        chatType: 'p2p',
        senderExternalId: 'wc_rebind_sub',
        text: '用户甲消息一',
      })
      assert.equal(rb1.json.dispatched, true, rb1.text)
      const rb2 = await sendGatewayInbound({
        messageId: 'msg_rb_2',
        externalChatId: 'p2p_rebind_chat',
        chatType: 'p2p',
        senderExternalId: 'wc_rebind_sub',
        text: '用户甲排队消息二',
      })
      assert.equal(rb2.json.queued, true, rb2.text)
      const sessBeforeRebind = await db.get("SELECT id, user_id FROM im_chat_sessions WHERE tenant_id = $1 AND external_chat_id = 'p2p_rebind_chat'", [tenantId])
      assert.equal(sessBeforeRebind.user_id, userA.id)
      await app.imStore.upsertUserLink('wecom', 'wc_rebind_sub', userB.id, 'bind_code')
      const rb3 = await sendGatewayInbound({
        messageId: 'msg_rb_3',
        externalChatId: 'p2p_rebind_chat',
        chatType: 'p2p',
        senderExternalId: 'wc_rebind_sub',
        text: '用户乙新会话消息',
      })
      assert.equal(rb3.json.dispatched, true, rb3.text)
      const sessAfterRebind = await db.get("SELECT id, user_id FROM im_chat_sessions WHERE tenant_id = $1 AND external_chat_id = 'p2p_rebind_chat'", [tenantId])
      assert.notEqual(sessAfterRebind.id, sessBeforeRebind.id, 'Issue 29: re-linked sender must receive a fresh session ID')
      assert.equal(sessAfterRebind.user_id, userB.id)
      const oldQueueRows = await db.all('SELECT id FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [tenantId, sessBeforeRebind.id])
      assert.equal(oldQueueRows.length, 0, 'Issue 29: old user queue must be purged on sender re-link')

      // --- Issue 13: Server rejects stale instanceId with 409 im_lease_lost; Gateway enforces local monotonic lease expiry ---
      const staleInbound = await sendGatewayInbound({
        instanceId: 'gw-stale-other-replica',
        messageId: 'msg_stale_lease',
        externalChatId: 'p2p_rebind_chat',
        chatType: 'p2p',
        senderExternalId: 'wc_rebind_sub',
        text: '过期租约消息',
      })
      assert.equal(staleInbound.status, 409, 'Issue 13: stale gateway instanceId must be rejected with 409')
      assert.equal(staleInbound.json.error, 'im_lease_lost')

      leaseGateway = await createImGatewayServer({
        host: '127.0.0.1',
        port: 0,
        token: gatewayToken,
        poolTag: 'default',
        maxAccounts: 5,
        serverCallbackUrl: leaseStubUrl,
        instanceId: 'gw-lease-expiry-test',
        reconcileIntervalMs: 200,
        statusFlushIntervalMs: 500,
      })
      await waitFor(() => leaseWsSockets.size >= 1, 'Issue 13: gateway connects before lease expiry')
      await waitFor(() => leaseWsSockets.size === 0, 'Issue 13: gateway disconnects account once local monotonic lease expires', 5_000)
      const expiredDeliver = await reqJson(leaseGateway.url, 'POST', '/gateway/deliver', {
        accountId: 'ima_lease_exp',
        target: { externalChatId: 'u1', threadId: '' },
        envelope: { kind: 'notice', title: 't', body: 'b' },
      }, { authorization: `Bearer ${gatewayToken}` })
      assert.equal(expiredDeliver.json.outcome, 'retryable')
      assert.ok(expiredDeliver.json.errorCode === 'lease_expired' || expiredDeliver.json.errorCode === 'account_not_connected')

      // --- Blind-review regressions (Issues 1, 5, 11, 12, 14) ---
      // Issue 1a: When senderUnionId is unbound and fallback matches externalUserId, queued sender_subject records actual matched externalUserId.
      await app.imStore.upsertUserLink('wecom', 'wc_ext_fallback_only', userA.id, 'bind_code')
      const fb1 = await sendGatewayInbound({
        messageId: 'msg_fb_1',
        externalChatId: 'p2p_fb_subject',
        chatType: 'p2p',
        senderExternalId: 'wc_ext_fallback_only',
        senderUnionId: 'wc_unbound_union_xyz',
        text: '兜底主题任务一',
      })
      assert.equal(fb1.json.dispatched, true, fb1.text)
      const fb2 = await sendGatewayInbound({
        messageId: 'msg_fb_2',
        externalChatId: 'p2p_fb_subject',
        chatType: 'p2p',
        senderExternalId: 'wc_ext_fallback_only',
        senderUnionId: 'wc_unbound_union_xyz',
        text: '兜底主题排队任务二',
      })
      assert.equal(fb2.json.queued, true, fb2.text)
      const fbSess = await db.get("SELECT id, active_run_id, sender_subject FROM im_chat_sessions WHERE tenant_id = $1 AND external_chat_id = 'p2p_fb_subject'", [tenantId])
      assert.equal(fbSess?.sender_subject, 'wc_ext_fallback_only', 'Issue 1: chat session sender_subject must record actual matched subject, not unmatched unionId')
      await db.run("UPDATE task_runs SET status = 'succeeded', finished_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), tenantId, fbSess.active_run_id])
      const fbFinishedRun = await app.automationStore.getRun(fbSess.active_run_id)
      await app.imDispatch.onSessionRunTerminal(fbFinishedRun)
      await waitFor(async () => {
        const dispatched2 = await db.get("SELECT id FROM task_runs WHERE tenant_id = $1 AND prompt = '兜底主题排队任务二' LIMIT 1", [tenantId])
        return dispatched2 !== undefined
      }, 'Issue 1: queued message with fallback-matched sender_subject must pass authorization and dispatch')

      // Issue 1b: Feishu authoritative IdP unionId overrides stale im_user_links consistently on both resolveSenderDetailed and verifyTenantSenderSubject.
      const { createImIdentityResolver } = await import('../../../apps/server/src/im/identity.ts')
      const idResolver = createImIdentityResolver(app.store, app.imStore)
      await app.store.linkIdentity(userA.id, 'feishu', 'fs_idp_auth_union')
      await app.imStore.upsertUserLink('feishu', 'fs_idp_auth_union', userB.id, 'bind_code')
      const resolvedAuth = await idResolver.resolveSenderDetailed({
        provider: 'feishu',
        accountId: '',
        messageId: 'msg_fs_idp_prio',
        externalChatId: 'p2p_fs_prio',
        chatType: 'p2p',
        sender: { externalUserId: 'fs_ext_other', unionId: 'fs_idp_auth_union' },
        text: 'hi',
        receivedAt: Date.now(),
      })
      assert.equal(resolvedAuth?.person.id, userA.id, 'Issue 1: Feishu authoritative IdP unionId must take precedence over stale im_user_links')
      assert.equal(resolvedAuth?.matchedSubject, 'fs_idp_auth_union')
      assert.deepEqual(
        await idResolver.verifyTenantSenderSubject('feishu', 'fs_idp_auth_union', userA.id),
        { ok: true },
        'Issue 1: verifyTenantSenderSubject must authorize IdP owner userA',
      )
      assert.deepEqual(
        await idResolver.verifyTenantSenderSubject('feishu', 'fs_idp_auth_union', userB.id),
        { ok: false, reason: 'identity_rebound' },
        'Issue 1: verifyTenantSenderSubject must reject stale im_user_links userB when IdP unionId belongs to userA',
      )

      // Issue 5: Token-owned claimInboundDedup prevents stale coroutine A from releasing/overwriting coroutine B's reclaimed processing row.
      const claimA = await app.imStore.claimInboundDedup('wecom', 'dedup_token_race_1')
      assert.equal(claimA.kind, 'claimed')
      assert.ok(typeof claimA.claimToken === 'string' && claimA.claimToken.length >= 16)
      await db.run(
        "UPDATE im_webhook_dedup SET updated_at = $1 WHERE tenant_id = $2 AND provider = 'wecom' AND dedup_key = 'dedup_token_race_1'",
        [Date.now() - 120_000, tenantId],
      )
      const claimB = await app.imStore.claimInboundDedup('wecom', 'dedup_token_race_1')
      assert.equal(claimB.kind, 'claimed')
      assert.notEqual(claimB.claimToken, claimA.claimToken)
      await app.imStore.releaseInboundDedup('wecom', 'dedup_token_race_1', claimA.claimToken)
      await app.imStore.completeInboundDedup('wecom', 'dedup_token_race_1', { stale: true }, Date.now(), claimA.claimToken)
      const afterStaleA = await db.get(
        "SELECT status, result_json FROM im_webhook_dedup WHERE tenant_id = $1 AND provider = 'wecom' AND dedup_key = 'dedup_token_race_1'",
        [tenantId],
      )
      assert.equal(afterStaleA?.status, 'processing', 'Issue 5: stale worker A must not delete or finalize worker B processing row')
      assert.equal(JSON.parse(afterStaleA.result_json).claimToken, claimB.claimToken)
      await app.imStore.completeInboundDedup('wecom', 'dedup_token_race_1', { winner: 'B' }, Date.now(), claimB.claimToken)
      const afterB = await db.get(
        "SELECT status, result_json FROM im_webhook_dedup WHERE tenant_id = $1 AND provider = 'wecom' AND dedup_key = 'dedup_token_race_1'",
        [tenantId],
      )
      assert.equal(afterB?.status, 'completed')
      assert.deepEqual(JSON.parse(afterB.result_json), { winner: 'B' })

      // Issue 14: Private DM /new during an active pending:* claim replies session_busy instead of resetting.
      const pendingSess = await app.imStore.getOrCreateChatSession({
        provider: 'wecom',
        accountId: wcAccountId,
        externalChatId: 'p2p_pending_new_test',
        userId: userA.id,
      })
      await db.run(
        'UPDATE im_chat_sessions SET active_run_id = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4',
        ['pending:claim_in_flight_1', Date.now(), tenantId, pendingSess.id],
      )
      const delivBeforeNew = deliveredLog.length
      const pendingNewRes = await sendGatewayInbound({
        messageId: 'msg_pending_new_1',
        externalChatId: 'p2p_pending_new_test',
        chatType: 'p2p',
        senderExternalId: 'wc_user_a',
        text: '/new',
      })
      assert.equal(pendingNewRes.status, 200, pendingNewRes.text)
      assert.equal(pendingNewRes.json.dispatched, false)
      assert.equal(pendingNewRes.json.reason, 'session_busy', 'Issue 14: /new during fresh pending:* claim must report session_busy')
      const pendingSessAfter = await db.get('SELECT active_run_id FROM im_chat_sessions WHERE tenant_id = $1 AND id = $2', [tenantId, pendingSess.id])
      assert.equal(pendingSessAfter?.active_run_id, 'pending:claim_in_flight_1', 'Issue 14: active pending:* claim must not be cleared by /new')
      assert.ok(deliveredLog.length > delivBeforeNew, 'Issue 14: /new busy reply must be delivered to user')

      // Issue 12: AccountReconciler only stops account on 409 { error: 'im_lease_lost' }, not other 409 errors.
      let inbound409Mode = 'other_409'
      let inboundHits = 0
      const narrow409WsSockets = new Set()
      let narrow409WsServer
      let narrow409Stub
      let narrow409Gateway
      try {
        narrow409WsServer = createServer((_req, res) => { res.writeHead(426); res.end() })
        narrow409WsServer.on('upgrade', (req, socket) => {
          const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + WS_GUID).digest('base64')
          socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
          narrow409WsSockets.add(socket)
          let buf = Buffer.alloc(0)
          socket.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk])
            const parsed = decodeWsFrames(buf)
            buf = parsed.rest
            for (const f of parsed.frames) {
              if (f.opcode === 0x8) { socket.end(); return }
              if (f.opcode === 0x1) {
                const frame = JSON.parse(f.payload.toString('utf8'))
                if (frame.cmd === 'aibot_subscribe') {
                  socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: frame.headers?.req_id }, errcode: 0, errmsg: 'ok' })))
                }
              }
            }
          })
          socket.on('close', () => narrow409WsSockets.delete(socket))
        })
        await new Promise((r) => narrow409WsServer.listen(0, '127.0.0.1', r))
        const narrow409WsPort = narrow409WsServer.address().port
        narrow409Stub = createServer((req, res) => {
          const chunks = []
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => {
            if (req.url === '/internal/im/reconcile') {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({
                leaseTtlMs: 15_000,
                renewedAccountIds: ['ima_409_narrow'],
                startAccounts: [{
                  accountId: 'ima_409_narrow',
                  provider: 'wecom',
                  ownerUserId: null,
                  credentials: { botId: 'bot_409', secret: 'sec_409' },
                  endpoints: { wsUrl: `ws://127.0.0.1:${narrow409WsPort}/ws` },
                  cursor: null,
                  revision: 1,
                }],
              }))
              return
            }
            if (req.url === '/internal/im/inbound') {
              inboundHits += 1
              res.writeHead(409, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: inbound409Mode === 'other_409' ? 'session_conflict' : 'im_lease_lost' }))
              return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          })
        })
        await new Promise((r) => narrow409Stub.listen(0, '127.0.0.1', r))
        const narrow409StubUrl = `http://127.0.0.1:${narrow409Stub.address().port}`
        narrow409Gateway = await createImGatewayServer({
          host: '127.0.0.1',
          port: 0,
          token: gatewayToken,
          poolTag: 'default',
          maxAccounts: 5,
          serverCallbackUrl: narrow409StubUrl,
          instanceId: 'gw-409-narrow-test',
          reconcileIntervalMs: 5_000,
          statusFlushIntervalMs: 5_000,
        })
        await waitFor(() => narrow409WsSockets.size === 1, 'Issue 12: gateway connects for narrow-409 test')
        const [wsSock] = [...narrow409WsSockets]
        wsSock.write(encodeWsTextFrame(JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'r1' },
          body: { msgid: 'm1', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'ping1' } },
        })))
        await waitFor(() => inboundHits === 1, 'Issue 12: first inbound triggers non-lease 409')
        await new Promise((r) => setTimeout(r, 150))
        assert.equal(narrow409WsSockets.size, 1, 'Issue 12: non-im_lease_lost 409 must NOT stop account')

        inbound409Mode = 'im_lease_lost'
        wsSock.write(encodeWsTextFrame(JSON.stringify({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'r2' },
          body: { msgid: 'm2', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'ping2' } },
        })))
        await waitFor(() => narrow409WsSockets.size === 0, 'Issue 12: 409 im_lease_lost must stop account immediately')
      } finally {
        await narrow409Gateway?.close().catch(() => undefined)
        for (const s of narrow409WsSockets) s.destroy()
        await closeHttpServer(narrow409Stub)
        await closeHttpServer(narrow409WsServer)
      }

      console.log('✓ 2.3.0-rc.7 IM & privacy regression matrix verified (Issues 1-6, 11-13, 19, 29, 31-32 + blind-review 1, 5, 11, 12, 14)')
    } finally {
      await leaseGateway?.close().catch(() => undefined)
      restoreEnvVar('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', prevAllowedHosts)
      if (app !== undefined) await app.close().catch(() => undefined)
      else await db?.close().catch(() => undefined)
      for (const s of leaseWsSockets) s.destroy()
      await closeHttpServer(fakeGw)
      await closeHttpServer(orchStub)
      await closeHttpServer(leaseStubServer)
      await closeHttpServer(leaseWsServer)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
