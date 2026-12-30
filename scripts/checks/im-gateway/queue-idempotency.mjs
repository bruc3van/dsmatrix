import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { reqJson } from './stubs.mjs'

export function registerQueueIdempotencyTests(sharedServerSecret) {
  test('Review Issues 04, 21, 22, 23: queue idempotency, strict FIFO, /new version guard, and idle drain anti-starvation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsmatrix-im-review-'))
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || ('sqlite:' + join(dir, 'im-review.sqlite'))
    let db
    let app
    try {
      db = await openDb(dbUrl)
      const cfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:0',
        DSMATRIX_SERVER_SECRET: sharedServerSecret,
        DATABASE_URL: dbUrl,
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_TENANT_ID: `im-review-${randomBytes(4).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-im-review',
        DSMATRIX_ORCHESTRATOR_URL: 'http://127.0.0.1:19999',
        DSMATRIX_ORCHESTRATOR_TOKEN: 'review-orch-token-0123456789abcdef0123456789',
      })
      app = await createApp({ config: cfg, db })
      const base = await app.listen()
      cfg.publicUrl = base

      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-im-review' })
      assert.equal(boot.status, 200)
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')
      const profRes = await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'Review IM Policy',
        spec: {
          workspace: { cloudExecutionEnabled: true, defaultKind: 'web' },
          im: { personalDmMode: 'enabled', replyBodyMode: 'summary' },
        },
      }, { cookie: adminCookie })
      assert.ok(profRes.status === 200 || profRes.status === 201)
      const prof = profRes.json
      const bindRes = await reqJson(base, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant' }, { cookie: adminCookie })
      assert.ok(bindRes.status === 200 || bindRes.status === 201)

      const person = await app.store.createUser({ name: 'Alice IM', email: 'alice-im-review@example.com', role: 'member' })
      const devId = `dev_im_rev_${randomUUID().slice(0, 8)}`
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, hostname, platform, device_kind, status, remote_dispatch_enabled, public_key, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'ws-im-review', 'linux', 'web_managed', 'active', 1, 'pk', $4, $4)`,
        [devId, app.store.tenantId, person.id, Date.now()],
      )
      const dev = { id: devId }
      const ws = await app.webWorkspaceStore.getOrCreateWorkspace(person.id, {
        workspaceKind: 'web',
        diskQuotaBytes: 1024 * 1024 * 1024,
        memoryLimitBytes: 1024 * 1024 * 1024,
      })
      await db.run(
        `UPDATE web_workspaces SET device_id = $1, status = 'running', internal_endpoint = 'http://127.0.0.1:19999' WHERE tenant_id = $2 AND id = $3`,
        [dev.id, app.store.tenantId, ws.id],
      )
      const acc = await app.imStore.createAccount({
        provider: 'feishu',
        scope: 'tenant',
        label: 'Review Bot',
        transportMode: 'plugin_gateway',
        credentials: { appId: 'cli_rev', appSecret: 'sec_rev' },
        createdBy: 'admin',
      })
      await app.imStore.upsertUserLink('feishu', 'ou_alice_rev', person.id, 'bind_code')
      const ACTIVE = new Set(['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover'])

      // Issue 04: createMemberRun with imQueueItemId is idempotent and bind+ack commits atomically;
      // retrying a stale unacked queue item after the created run already entered terminal state never creates a 2nd run.
      const s04 = await app.imStore.getOrCreateChatSession({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: 'chat_04',
        threadId: '',
        userId: person.id,
      })
      const busyRun04 = await app.automationStore.createMemberRun({
        userId: person.id,
        triggeredBy: person.id,
        targetDeviceId: dev.id,
        targetWorkspaceId: ws.id,
        prompt: 'occupy session',
        triggerKind: 'im',
        imSessionId: s04.id,
      })
      await app.imStore.updateChatSession(s04.id, { activeRunId: busyRun04.id, deviceId: dev.id })
      const q04 = await app.imStore.checkOrQueueSessionMessage({
        sessionId: s04.id,
        activeStatuses: ACTIVE,
        messageId: 'msg_04_1',
        prompt: 'idempotent queued work',
        userId: person.id,
      })
      assert.equal(q04.kind, 'queued')
      const q04Rows = await db.all('SELECT * FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2', [app.store.tenantId, s04.id])
      assert.equal(q04Rows.length, 1)
      const q04Id = q04Rows[0].id

      const createdFirst = await app.automationStore.createMemberRun({
        userId: person.id,
        triggeredBy: person.id,
        targetDeviceId: dev.id,
        targetWorkspaceId: ws.id,
        prompt: 'idempotent queued work',
        triggerKind: 'im',
        imSessionId: s04.id,
        imQueueItemId: q04Id,
      })
      const createdSecond = await app.automationStore.createMemberRun({
        userId: person.id,
        triggeredBy: person.id,
        targetDeviceId: dev.id,
        targetWorkspaceId: ws.id,
        prompt: 'idempotent queued work',
        triggerKind: 'im',
        imSessionId: s04.id,
        imQueueItemId: q04Id,
      })
      assert.equal(createdSecond.id, createdFirst.id, 'Issue 04: duplicate createMemberRun for same imQueueItemId must return original run')
      // Simulate crash after run entered terminal state while queue row remained unacked.
      await db.run("UPDATE task_runs SET status = 'succeeded', finished_at = $1 WHERE tenant_id = $2 AND id IN ($3, $4)", [Date.now(), app.store.tenantId, busyRun04.id, createdFirst.id])
      await db.run('UPDATE im_chat_sessions SET active_run_id = NULL WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, s04.id])
      await db.run("UPDATE im_session_queue SET state = 'dispatching', claimed_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now() - 40_000, app.store.tenantId, q04Id])
      await app.imDispatch.drainIdleSessionQueues(20, Date.now())
      const runsForQueue04 = await db.all('SELECT id FROM task_runs WHERE tenant_id = $1 AND im_queue_item_id = $2', [app.store.tenantId, q04Id])
      assert.equal(runsForQueue04.length, 1, 'Issue 04: stale unacked queue item must never spawn a second run')
      assert.equal(await app.imStore.countSessionQueue(s04.id), 0, 'Issue 04: stale unacked queue item must be acked after terminal recovery')

      // Issue 21: strict FIFO — backed-off head B must not be overtaken by C or newly arriving D.
      const s21 = await app.imStore.getOrCreateChatSession({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: 'chat_21',
        threadId: '',
        userId: person.id,
      })
      const runA21 = await app.automationStore.createMemberRun({
        userId: person.id,
        triggeredBy: person.id,
        targetDeviceId: dev.id,
        targetWorkspaceId: ws.id,
        prompt: 'A',
        triggerKind: 'im',
        imSessionId: s21.id,
      })
      await app.imStore.updateChatSession(s21.id, { activeRunId: runA21.id, deviceId: dev.id })
      const now21 = Date.now()
      const enqB = await app.imStore.checkOrQueueSessionMessage({ sessionId: s21.id, activeStatuses: ACTIVE, messageId: 'mB', prompt: 'B', userId: person.id, now: now21 })
      const enqC = await app.imStore.checkOrQueueSessionMessage({ sessionId: s21.id, activeStatuses: ACTIVE, messageId: 'mC', prompt: 'C', userId: person.id, now: now21 })
      assert.equal(enqB.kind, 'queued')
      assert.equal(enqC.kind, 'queued')
      const q21Rows = await db.all('SELECT * FROM im_session_queue WHERE tenant_id = $1 AND session_id = $2 ORDER BY created_at ASC, id ASC', [app.store.tenantId, s21.id])
      assert.equal(q21Rows[0].prompt, 'B')
      assert.equal(q21Rows[1].prompt, 'C')
      assert.ok(Number(q21Rows[1].created_at) > Number(q21Rows[0].created_at), 'Issue 21: same-ms enqueues must get strictly monotonic created_at')
      await app.imStore.requeueSessionQueueMessage(q21Rows[0].id, now21 + 5_000, 'transient_err')
      // Complete A while B is backed off: C must NOT be claimed!
      const afterA = await app.imStore.completeSessionRunAndClaimNext({ sessionId: s21.id, runId: runA21.id, now: now21 + 100 })
      assert.equal(afterA?.nextMsg, undefined, 'Issue 21: C must not overtake backed-off head B')
      // Now session is idle (active_run_id = NULL) while B, C are queued: arriving D must enqueue behind C, NOT become ready!
      const enqD = await app.imStore.checkOrQueueSessionMessage({ sessionId: s21.id, activeStatuses: ACTIVE, messageId: 'mD', prompt: 'D', userId: person.id, now: now21 + 200 })
      assert.equal(enqD.kind, 'queued', 'Issue 21: newly arriving D must queue behind existing backlog')
      assert.equal(enqD.position, 3)
      // Once B becomes due, draining claims B first, then C, then D.
      const claimB = await app.imStore.claimNextDueQueueForIdleSession(s21.id, ACTIVE, now21 + 6_000)
      assert.equal(claimB?.nextMsg.prompt, 'B')
      await app.imStore.releaseSessionClaimAndAckQueue(s21.id, claimB.claimToken, claimB.nextMsg.id, now21 + 6_001)
      const claimC = await app.imStore.claimNextDueQueueForIdleSession(s21.id, ACTIVE, now21 + 6_002)
      assert.equal(claimC?.nextMsg.prompt, 'C')
      await app.imStore.releaseSessionClaimAndAckQueue(s21.id, claimC.claimToken, claimC.nextMsg.id, now21 + 6_003)
      const claimD = await app.imStore.claimNextDueQueueForIdleSession(s21.id, ACTIVE, now21 + 6_004)
      assert.equal(claimD?.nextMsg.prompt, 'D')
      await app.imStore.releaseSessionClaimAndAckQueue(s21.id, claimD.claimToken, claimD.nextMsg.id, now21 + 6_005)

      // Issue 22: /new increments session_version so late terminal callback (both succeeded and auto_reset) cannot resurrect or pollute context.
      const s22 = await app.imStore.getOrCreateChatSession({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: 'chat_22',
        threadId: '',
        userId: person.id,
      })
      const run22Old = await app.automationStore.createMemberRun({
        userId: person.id,
        triggeredBy: person.id,
        targetDeviceId: dev.id,
        targetWorkspaceId: ws.id,
        prompt: 'old turn',
        triggerKind: 'im',
        imSessionId: s22.id,
        imSessionVersion: Number(s22.session_version ?? 0),
      })
      await app.imStore.updateChatSession(s22.id, { activeRunId: run22Old.id, dshSessionId: 'dsh-old-ctx', deviceId: dev.id })
      await db.run("UPDATE task_runs SET status = 'succeeded', dsh_session_id = 'dsh-old-ctx', finished_at = $1 WHERE tenant_id = $2 AND id = $3", [Date.now(), app.store.tenantId, run22Old.id])
      // /new runs before late terminal callback arrives
      const resetRes = await app.imStore.resetChatSessionContext({ sessionId: s22.id, activeStatuses: ACTIVE })
      assert.equal(resetRes.ok, true)
      assert.equal(resetRes.session.dsh_session_id, null)
      assert.equal(Number(resetRes.session.session_version), 1)
      const oldRunLoaded = await app.automationStore.getRun(run22Old.id)
      await app.imDispatch.onSessionRunTerminal(oldRunLoaded)
      const afterLateSuccess = await app.imStore.getChatSessionById(s22.id)
      assert.equal(afterLateSuccess?.dsh_session_id, null, 'Issue 22: late terminal callback after /new must NOT restore old dsh_session_id')

      // Even after a new run starts on v1 and sets a new context, a late corrupt failure from v0 must NOT clear new context or log bogus auto_reset
      await app.imStore.updateChatSession(s22.id, { dshSessionId: 'dsh-new-ctx' })
      const fakeLateCorrupt = { ...oldRunLoaded, status: 'failed', final_reason: 'host_session_corrupt', error_summary: 'corrupt', dsh_session_id: null }
      const auditsBefore = await db.get("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = $1 AND action = 'im_session.auto_reset'", [app.store.tenantId])
      await app.imDispatch.onSessionRunTerminal(fakeLateCorrupt)
      const afterLateCorrupt = await app.imStore.getChatSessionById(s22.id)
      const auditsAfter = await db.get("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = $1 AND action = 'im_session.auto_reset'", [app.store.tenantId])
      assert.equal(afterLateCorrupt?.dsh_session_id, 'dsh-new-ctx', 'Issue 22: stale corrupt callback must NOT clear newer session context')
      assert.equal(Number(auditsAfter?.n ?? 0), Number(auditsBefore?.n ?? 0), 'Issue 22: rejected stale corrupt callback must NOT emit auto_reset audit')

      // Issue 23: 20 busy sessions + 1 backed-off head session must NOT starve the 22nd idle due session.
      const now23 = Date.now()
      for (let i = 0; i < 20; i += 1) {
        const busySess = await app.imStore.getOrCreateChatSession({
          accountId: acc.id,
          provider: 'feishu',
          externalChatId: `chat_busy_${i}`,
          threadId: '',
          userId: person.id,
        })
        const busyRun = await app.automationStore.createMemberRun({
          userId: person.id,
          triggeredBy: person.id,
          targetDeviceId: dev.id,
          targetWorkspaceId: ws.id,
          prompt: `busy-${i}`,
          triggerKind: 'im',
          imSessionId: busySess.id,
        })
        await app.imStore.updateChatSession(busySess.id, { activeRunId: busyRun.id, deviceId: dev.id })
        await app.imStore.checkOrQueueSessionMessage({
          sessionId: busySess.id,
          activeStatuses: ACTIVE,
          messageId: `busy_q_${i}`,
          prompt: `queued-busy-${i}`,
          userId: person.id,
          now: now23 - 10_000 + i,
        })
      }
      // 21st session: idle, head is backed off, 2nd item is due -> must NOT consume idle scan slot
      const backoffSess = await app.imStore.getOrCreateChatSession({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: 'chat_backoff_21',
        threadId: '',
        userId: person.id,
      })
      const qSuffix = randomBytes(4).toString('hex')
      await db.run(
        `INSERT INTO im_session_queue (id, tenant_id, session_id, message_id, prompt, created_at, state, attempts, next_retry_at, user_id)
         VALUES ($1, $2, $3, 'bk1', 'head-backoff', $4, 'queued', 1, $5, $6)`,
        [`imq_bk1_${qSuffix}`, app.store.tenantId, backoffSess.id, now23 - 9_000, now23 + 60_000, person.id],
      )
      await db.run(
        `INSERT INTO im_session_queue (id, tenant_id, session_id, message_id, prompt, created_at, state, attempts, next_retry_at, user_id)
         VALUES ($1, $2, $3, 'bk2', 'tail-due', $4, 'queued', 0, 0, $5)`,
        [`imq_bk2_${qSuffix}`, app.store.tenantId, backoffSess.id, now23 - 8_999, person.id],
      )
      // 22nd session: idle and due
      const idleSess = await app.imStore.getOrCreateChatSession({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: 'chat_idle_22',
        threadId: '',
        userId: person.id,
      })
      await db.run(
        `INSERT INTO im_session_queue (id, tenant_id, session_id, message_id, prompt, created_at, state, attempts, next_retry_at, user_id)
         VALUES ($1, $2, $3, 'idle22', 'dispatch-me-now', $4, 'queued', 0, 0, $5)`,
        [`imq_idle22_${qSuffix}`, app.store.tenantId, idleSess.id, now23 - 100, person.id],
      )
      const drained = await app.imDispatch.drainIdleSessionQueues(20, now23)
      assert.equal(drained, 1, 'Issue 23: single drain pass must dispatch the 22nd idle session despite 20 busy sessions and 1 backed-off session')
      assert.equal(await app.imStore.countSessionQueue(idleSess.id), 0)
      const idleAfter = await app.imStore.getChatSessionById(idleSess.id)
      assert.ok(idleAfter?.active_run_id !== null && !idleAfter.active_run_id.startsWith('pending:'), 'Issue 23: idle session must be bound to dispatched run')

      // --- Blind-review regressions (#7, #8, #38) ---
      // #7: late original worker bindClaimedSessionRunAndAckQueue returns 'taken_over' and preserves queue item
      const takeoverSess = await app.imStore.getOrCreateChatSession({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: `chat_takeover_${qSuffix}`,
        threadId: '',
        userId: person.id,
      })
      await app.imStore.updateChatSession(takeoverSess.id, { activeRunId: 'pending:winner_claim' })
      const qTakeoverId = `imq_takeover_${qSuffix}`
      await db.run(
        `INSERT INTO im_session_queue (id, tenant_id, session_id, message_id, prompt, created_at, state, attempts, next_retry_at, user_id)
         VALUES ($1, $2, $3, 'tk1', 'takeover-msg', $4, 'dispatching', 2, 0, $5)`,
        [qTakeoverId, app.store.tenantId, takeoverSess.id, now23, person.id],
      )
      const bindOutcome = await app.imStore.bindClaimedSessionRunAndAckQueue(
        takeoverSess.id,
        'pending:expired_loser',
        'run_loser',
        qTakeoverId,
        {},
      )
      assert.equal(bindOutcome, 'taken_over', 'Blind #7: stale worker losing lease must receive taken_over')
      assert.equal(await app.imStore.countSessionQueue(takeoverSess.id), 1, 'Blind #7: stale worker must not delete queue item owned by takeover worker')

      // #8: checkOrQueueSessionMessage converges dsh_session_id from terminal succeeded run before async im_session_advance
      const convSess = await app.imStore.getOrCreateChatSession({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: `chat_conv_${qSuffix}`,
        threadId: '',
        userId: person.id,
      })
      const convRunId = `run_conv_${qSuffix}`
      await db.run(
        `INSERT INTO task_runs (
           id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id,
           dsh_session_id, im_session_version,
           required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
           allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
           security_profile, permission_mode, timeout_seconds, prompt, status, attempt, max_attempts, queued_at
         ) VALUES ($1, $2, NULL, 'im', $3, $3, NULL, $4, 'dsh_sess_converged_1', $5, '[]', NULL, NULL, '[]', NULL, '[]', 0, 'strict', 'workspace-write', 600, 'prev', 'succeeded', 1, 1, $6)`,
        [convRunId, app.store.tenantId, person.id, ws.device_id, convSess.session_version, now23 - 5_000],
      )
      await app.imStore.updateChatSession(convSess.id, { activeRunId: convRunId })
      const convCheck = await app.imStore.checkOrQueueSessionMessage({
        sessionId: convSess.id,
        messageId: `msg_conv_${qSuffix}`,
        prompt: 'follow-up',
        userId: person.id,
        activeStatuses: new Set(['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover']),
        now: now23,
      })
      assert.equal(convCheck.kind, 'ready')
      assert.equal(convCheck.session.dsh_session_id, 'dsh_sess_converged_1', 'Blind #8: checkOrQueueSessionMessage must converge dsh_session_id from terminal succeeded run')

      // #38: dedupKey > 256 chars hashes suffix instead of colliding on 256-char prefix truncation
      const longPrefix = 'run_att:' + 'x'.repeat(250) + ':'
      const d1 = await app.imStore.enqueueOutboundDelivery({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: 'chat_dedup_long',
        envelope: { kind: 'text', text: 'first' },
        dedupKey: `${longPrefix}art_1`,
      })
      const d2 = await app.imStore.enqueueOutboundDelivery({
        accountId: acc.id,
        provider: 'feishu',
        externalChatId: 'chat_dedup_long',
        envelope: { kind: 'text', text: 'second' },
        dedupKey: `${longPrefix}art_2`,
      })
      assert.equal(d1.alreadyExisted, false)
      assert.equal(d2.alreadyExisted, false, 'Blind #38: long dedupKeys differing past 256 chars must not collide')
      assert.notEqual(d1.id, d2.id)

      console.log('✓ Review Issues 04, 21, 22, 23 & blind-review regressions (#7, #8, #19, #38) verified')
    } finally {
      if (app !== undefined) await app.close().catch(() => undefined)
      else await db?.close().catch(() => undefined)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
