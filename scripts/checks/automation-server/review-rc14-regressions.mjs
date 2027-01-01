import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createApp } from '../../../apps/server/src/app.ts'
import { putArtifactBlobFromBuffer, runAutomationRetention } from '../../../apps/server/src/artifacts.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { createSealer } from '../../../apps/server/src/crypto.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { createKnowledgeStore } from '../../../apps/server/src/knowledge-store.ts'
import { MIGRATIONS_POST44 } from '../../../apps/server/src/migrations-post44.ts'
import { resolveNextRunAt } from '../../../apps/server/src/schedule-calendar.ts'

const SUCCESS = { exitCode: 0, exitSignal: null, timedOut: false, cancelled: false }

export function registerReviewRc14AutomationTests() {
  test('Review rc.14 automation regressions (02, 04, 09, 10, 16, 20, 24): one-shot race, archive retry, reclaim timeout, archive snapshot, cron perf/DST, cancel status, post-action retention', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-rc14-auto-'))
    const secret = 's'.repeat(48)
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'auto.sqlite')}`
    const tenantId = `rc14-auto-${randomBytes(4).toString('hex')}`
    let db
    let app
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
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES: '1',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb'),
        DSMATRIX_ARTIFACTS_DIR: join(work, 'art'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'rel'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'pack'),
      })
      app = await createApp({ db, config })
      const { store, automationStore: a } = app
      const admin = await store.createUser({ name: 'admin', role: 'admin' })
      const svc = await store.createServiceAccount({ name: 'svc', ownerUserId: admin.id })
      const prof = await store.createProfile({
        name: 'rc14-auto-prof',
        spec: {
          models: {
            providers: { gw: { api: 'openai-completions', baseURL: 'http://127.0.0.1/llm/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'm1' }] } },
            default: { provider: 'gw', model: 'm1' },
          },
        },
      }, admin.id)
      await store.bind({ profileId: prof.id, targetType: 'user', targetId: svc.id }, admin.id)
      const kb = createKnowledgeStore(store, config, createSealer(config.secret))
      const space = await kb.createSpace({ name: '归档空间', slug: 'archive-rc14' }, admin.id, { autoGrantManagerUserId: admin.id })
      await kb.replacePermissions(space.id, [
        { targetType: 'user', targetId: admin.id, permission: 'manage' },
        { targetType: 'user', targetId: svc.id, permission: 'maintain' },
      ], admin.id)

      const makeRunner = async (name) => {
        const tok = await a.createRunnerToken({ name, createdBy: admin.id })
        return a.registerRunner({
          name,
          token: tok.token,
          publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        })
      }
      const runner = await makeRunner('r1')

      // Issue 02: concurrent rename + schedulerTick on one-shot schedule must not resurrect enabled/next_run_at.
      const oneShot = await a.saveJob(undefined, {
        name: 'oneshot',
        ownerUserId: svc.id,
        prompt: 'once',
        scheduleKind: 'after',
        scheduleExpr: '1s',
        timeZone: 'UTC',
        overlapPolicy: 'queue',
      }, admin.id, admin)
      await delay(1100)
      const fireAt = Date.now()
      const [tick1, edited] = await Promise.all([
        a.schedulerTick(fireAt),
        a.saveJob(oneShot.id, { name: 'oneshot-renamed' }, admin.id, admin),
      ])
      const tick2 = await a.schedulerTick(fireAt + 10)
      assert.equal(tick1.enqueued + tick2.enqueued, 1, 'Issue 02: one-shot schedule must enqueue only once under concurrent rename')
      const reloadedOneShot = await a.getJob(oneShot.id)
      assert.equal(reloadedOneShot?.enabled, 0, 'Issue 02: one-shot schedule must remain disabled after concurrent rename')
      assert.equal(reloadedOneShot?.name, 'oneshot-renamed')
      assert.ok(edited !== undefined)
      // Drain the one-shot run.
      const drained = await a.pollNextRun(runner)
      assert.ok(drained !== null)
      await a.completeRun(drained.runId, runner.id, drained.leaseToken, SUCCESS)
      assert.equal(await a.pollNextRun(runner), null)

      // Issue 09: reclaimed run resets queue_entered_at so it is not immediately timed out on the same tick.
      const retryJob = await a.saveJob(undefined, {
        name: 'retry-job',
        ownerUserId: svc.id,
        prompt: 'retry',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
        maxAttempts: 2,
      }, admin.id, admin)
      const t0 = Date.now()
      const run09 = await a.enqueueRunForJob(retryJob, 'manual', admin.id, t0)
      const lease09 = await a.pollNextRun(runner)
      assert.equal(lease09?.runId, run09.id)
      const tick09 = await a.schedulerTick(t0 + 130_000)
      assert.equal(tick09.reclaimed, 1)
      assert.equal(tick09.timedOut, 0, 'Issue 09: reclaimed run must not time out immediately in the same tick')
      assert.equal((await a.getRun(run09.id))?.status, 'queued')
      const lease09Second = await a.pollNextRun(runner)
      assert.equal(lease09Second?.runId, run09.id, 'Issue 09: reclaimed run must be leaseable for attempt 2')
      assert.equal(lease09Second?.attempt, 2)
      await a.completeRun(run09.id, runner.id, lease09Second.leaseToken, SUCCESS)

      // Issue 04: missing artifact blob keeps kb_archive pending with warning and recovers cleanly after restore.
      const archJob = await a.saveJob(undefined, {
        name: 'archive-job',
        ownerUserId: svc.id,
        prompt: 'archive',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
        archiveKbSpaceId: space.id,
        archiveKbPrefix: 'daily',
      }, admin.id, admin)
      const run04 = await a.enqueueRunForJob(archJob, 'manual', admin.id)
      const lease04 = await a.pollNextRun(runner)
      assert.ok(lease04 !== null)
      const blob04 = await putArtifactBlobFromBuffer(db, tenantId, config.artifactsDir, Buffer.from('report-04'))
      await a.attachRunArtifact(run04.id, runner.id, lease04.leaseToken, 'r04.txt', blob04, 'text/plain')
      const blobFullPath = join(config.artifactsDir, blob04.storageKey)
      renameSync(blobFullPath, blobFullPath + '.bak')
      const comp04 = await a.completeRun(run04.id, runner.id, lease04.leaseToken, SUCCESS)
      assert.equal(comp04.archivedCount, 0)
      assert.ok(typeof comp04.archiveWarning === 'string' && comp04.archiveWarning.includes('archive_retry_pending'), 'Issue 04: missing artifact must report retry warning')
      const pa04Before = await db.get("SELECT status FROM task_run_post_actions WHERE tenant_id = $1 AND run_id = $2 AND action_kind = 'kb_archive'", [tenantId, run04.id])
      assert.equal(pa04Before?.status, 'pending', 'Issue 04: missing artifact must remain pending for retry')
      // Also verify Issue 24 protection: retention does not purge a run with a pending post-action.
      const retProtected = await runAutomationRetention(db, tenantId, config.artifactsDir, 1, Date.now() + 2 * 86_400_000)
      assert.ok(await a.getRun(run04.id), 'Issue 24: run with pending post-action must not be deleted by retention')
      assert.ok(retProtected !== undefined)
      renameSync(blobFullPath + '.bak', blobFullPath)
      assert.equal(existsSync(blobFullPath), true)
      await a.schedulerTick(Date.now() + 180_000)
      const docs04 = await kb.listDocuments(space.id)
      assert.equal(docs04.filter((d) => d.rel_path.endsWith('/r04.txt')).length, 1, 'Issue 04: restored artifact must archive on retry')
      const pa04After = await db.get("SELECT status FROM task_run_post_actions WHERE tenant_id = $1 AND run_id = $2 AND action_kind = 'kb_archive'", [tenantId, run04.id])
      assert.equal(pa04After?.status, 'done')

      // Issue 10 & 24: editing schedule prefix mid-flight keeps queued snapshot prefix; retention cleans done post-actions.
      const run10 = await a.enqueueRunForJob(archJob, 'manual', admin.id)
      const lease10 = await a.pollNextRun(runner)
      assert.ok(lease10 !== null)
      const blob10 = await putArtifactBlobFromBuffer(db, tenantId, config.artifactsDir, Buffer.from('report-10'))
      await a.attachRunArtifact(run10.id, runner.id, lease10.leaseToken, 'r10.txt', blob10, 'text/plain')
      await a.saveJob(archJob.id, { archiveKbPrefix: 'monthly' }, admin.id, admin)
      await a.completeRun(run10.id, runner.id, lease10.leaseToken, SUCCESS)
      const docs10 = await kb.listDocuments(space.id)
      const archived10 = docs10.find((d) => d.rel_path.endsWith('/r10.txt'))
      assert.ok(archived10 !== undefined && archived10.rel_path.startsWith('daily/'), `Issue 10: expected daily/ prefix, got ${archived10?.rel_path}`)
      await delay(50)
      const ret24 = await runAutomationRetention(db, tenantId, config.artifactsDir, 1, Date.now() + 2 * 86_400_000)
      assert.ok(ret24.deletedRuns >= 2)
      const leftoverPa = await db.all('SELECT id FROM task_run_post_actions WHERE tenant_id = $1 AND run_id IN ($2, $3)', [tenantId, run04.id, run10.id])
      assert.equal(leftoverPa.length, 0, 'Issue 24: completed post-actions must be deleted alongside expired runs')

      // Issue 20: revoking runner and cancelling queued run update scheduled_jobs.last_run_status.
      const runner2 = await makeRunner('r2-revoke')
      const statusJob = await a.saveJob(undefined, {
        name: 'status-job',
        ownerUserId: svc.id,
        prompt: 'status',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
      }, admin.id, admin)
      const run20a = await a.enqueueRunForJob(statusJob, 'manual', admin.id, Date.now())
      const lease20a = await a.pollNextRun(runner2)
      assert.ok(lease20a !== null)
      await a.completeRun(run20a.id, runner2.id, lease20a.leaseToken, SUCCESS)
      assert.equal((await a.getJob(statusJob.id))?.last_run_status, 'succeeded')
      await a.enqueueRunForJob(statusJob, 'manual', admin.id, Date.now() + 10)
      await a.pollNextRun(runner2)
      await a.updateRunnerStatus(runner2.id, 'revoked', admin.id)
      assert.equal((await a.getJob(statusJob.id))?.last_run_status, 'cancelled', 'Issue 20: runner revoke must update job last_run_status to cancelled')
      const queued20 = await a.enqueueRunForJob(statusJob, 'manual', admin.id, Date.now() + 20)
      await a.cancelRun(queued20.id, admin.id, 'admin_cancelled')
      assert.equal((await a.getJob(statusJob.id))?.last_run_status, 'cancelled', 'Issue 20: queued cancel must update job last_run_status')

      // Issue 16: high-frequency cron at 23:59 must stay fast and preserve DST spring-forward/fall-back semantics.
      await db.run('UPDATE scheduled_jobs SET enabled = 0 WHERE tenant_id = $1', [tenantId])
      for (let i = 0; i < 50; i += 1) {
        await a.saveJob(undefined, {
          name: `cron-${String(i)}`,
          ownerUserId: svc.id,
          prompt: 'tick',
          scheduleKind: 'cron',
          scheduleExpr: '* * * * *',
          timeZone: 'UTC',
        }, admin.id, admin)
      }
      const nextYear = new Date().getUTCFullYear() + 1
      const lateMs = Date.parse(`${String(nextYear)}-01-05T23:59:00Z`)
      await db.run("UPDATE scheduled_jobs SET next_run_at = $1 WHERE tenant_id = $2 AND schedule_kind = 'cron'", [lateMs, tenantId])
      const tStart = performance.now()
      const cronTick = await a.schedulerTick(lateMs)
      const elapsedMs = performance.now() - tStart
      assert.equal(cronTick.enqueued, 50)
      assert.ok(elapsedMs < 250, `Issue 16: 50 minute-cron jobs at 23:59 must complete quickly, took ${elapsedMs.toFixed(1)}ms`)
      // DST spring-forward in America/New_York: 2026-03-08 02:30 does not exist -> must jump to 2026-03-09 02:30 EDT (06:30Z).
      const springRes = resolveNextRunAt('cron', '30 2 * * *', 'America/New_York', Date.parse('2026-03-08T06:00:00Z'))
      assert.equal(springRes.status, 'ok')
      assert.equal(new Date(springRes.nextRunAt).toISOString(), '2026-03-09T06:30:00.000Z')
      // DST fall-back in America/New_York: 2026-11-01 01:30 occurs twice -> must pick first occurrence (EDT, 05:30Z).
      const fallRes = resolveNextRunAt('cron', '30 1 * * *', 'America/New_York', Date.parse('2026-11-01T04:00:00Z'))
      assert.equal(fallRes.status, 'ok')
      assert.equal(new Date(fallRes.nextRunAt).toISOString(), '2026-11-01T05:30:00.000Z')

      // Blind-review Issue 4: Migration 47 backfill must cover succeeded historical runs with pending kb_archive post-actions.
      const brNow = Date.now()
      const m47 = MIGRATIONS_POST44.find((m) => m.id === 47)
      const m47BackfillSql = m47?.statements.find((s) => s.includes('UPDATE task_runs') && s.includes('archive_kb_space_id'))
      assert.ok(m47BackfillSql !== undefined, 'Blind-review #4: Migration 47 must contain task_runs archive backfill SQL')
      const m47Job = await a.saveJob(undefined, {
        name: 'm47-pending-archive',
        ownerUserId: svc.id,
        prompt: 'archive me',
        scheduleKind: 'daily',
        scheduleExpr: '10:00',
        timeZone: 'UTC',
        archiveKbSpaceId: space.id,
        archiveKbPrefix: 'legacy-pending',
      }, admin.id, admin)
      const m47Run = await a.enqueueRunForJob(m47Job, 'manual', admin.id, brNow)
      await db.run(
        "UPDATE task_runs SET status = 'succeeded', finished_at = $1, archive_kb_space_id = NULL, archive_kb_prefix = NULL WHERE tenant_id = $2 AND id = $3",
        [brNow, tenantId, m47Run.id],
      )
      await db.run(
        `INSERT INTO task_run_post_actions (id, tenant_id, run_id, action_kind, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES ($1, $2, $3, 'kb_archive', 'pending', 1, $4, $4, $4)`,
        ['pa_m47_' + randomBytes(4).toString('hex'), tenantId, m47Run.id, brNow],
      )
      await db.run(m47BackfillSql)
      const m47Fixed = await a.getRun(m47Run.id)
      assert.equal(m47Fixed?.archive_kb_space_id, space.id, 'Blind-review #4: succeeded run with pending kb_archive must be backfilled')
      assert.equal(m47Fixed?.archive_kb_prefix, 'legacy-pending')

      // Blind-review Issue 6: concurrent name-only edit must not overwrite a concurrent schedule_expr update.
      const job6 = await a.saveJob(undefined, {
        name: 'concurrent-rule-job',
        ownerUserId: svc.id,
        prompt: 'hello',
        scheduleKind: 'daily',
        scheduleExpr: '09:00',
        timeZone: 'UTC',
      }, admin.id, admin)
      const [ruleResult, nameResult] = await Promise.allSettled([
        a.saveJob(job6.id, { scheduleKind: 'daily', scheduleExpr: '18:30', timeZone: 'UTC' }, admin.id, admin),
        a.saveJob(job6.id, { name: 'concurrent-rule-job-renamed' }, admin.id, admin),
      ])
      assert.equal(nameResult.status, 'fulfilled', 'Blind-review #6: name-only edit must succeed')
      if (ruleResult.status === 'rejected') {
        // Under async PG interleaving, name-only edit can commit first and bump schedule_version;
        // the rule edit must fail with 409 schedule_conflict rather than clobbering the new name.
        assert.equal(ruleResult.reason?.status, 409)
        assert.equal(ruleResult.reason?.code, 'schedule_conflict')
        await a.saveJob(job6.id, { scheduleKind: 'daily', scheduleExpr: '18:30', timeZone: 'UTC' }, admin.id, admin)
      }
      const job6After = await a.getJob(job6.id)
      assert.equal(job6After?.schedule_expr, '18:30', 'Blind-review #6: name-only edit must preserve concurrent schedule_expr update')
      assert.equal(job6After?.name, 'concurrent-rule-job-renamed')

      // Blind-review Issue 7: pauseAndRevokeForOffboard increments schedule_version & updates last_run_status;
      // compose failure in pollNextDeviceRun updates both last_run_status='failed' and last_run_at.
      const offUser = await store.createUser({ name: 'offboard-target', role: 'member' })
      const offSvc = await store.createServiceAccount({ name: 'offboard-svc', ownerUserId: offUser.id })
      await store.bind({ profileId: prof.id, targetType: 'user', targetId: offSvc.id }, admin.id)
      const offJob = await a.saveJob(undefined, {
        name: 'offboard-job',
        ownerUserId: offSvc.id,
        prompt: 'offboard test',
        scheduleKind: 'daily',
        scheduleExpr: '11:00',
        timeZone: 'UTC',
      }, admin.id, admin)
      const offRun = await a.enqueueRunForJob(offJob, 'manual', admin.id, brNow)
      assert.equal(offRun.status, 'queued')
      const offVersionBefore = Number(offJob.schedule_version ?? 1)
      await a.pauseAndRevokeForOffboard(offUser.id)
      const offJobAfter = await a.getJob(offJob.id)
      assert.equal(offJobAfter?.enabled, 0)
      assert.equal(Number(offJobAfter?.schedule_version), offVersionBefore + 1, 'Blind-review #7: pauseAndRevokeForOffboard must bump schedule_version')
      assert.equal(offJobAfter?.last_run_status, 'cancelled', 'Blind-review #7: pauseAndRevokeForOffboard must update last_run_status to cancelled')

      const unboundSvc = await store.createServiceAccount({ name: 'no-profile-svc', ownerUserId: admin.id })
      const unboundDevId = 'dev_unbound_rc14'
      await db.run(
        "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'unbound', 'desktop', 1, 'active', $4, $4)",
        [unboundDevId, tenantId, unboundSvc.id, brNow],
      )
      const failComposeJob = await a.saveJob(undefined, {
        name: 'compose-fail-job',
        ownerUserId: unboundSvc.id,
        prompt: 'fail compose',
        scheduleKind: 'daily',
        scheduleExpr: '14:00',
        timeZone: 'UTC',
        targetDeviceId: unboundDevId,
      }, admin.id, admin)
      const failComposeRun = await a.enqueueRunForJob(failComposeJob, 'manual', admin.id, brNow)
      const polledFail = await a.pollNextDeviceRun(unboundDevId, unboundSvc.id)
      assert.equal(polledFail, null)
      const failComposeRunAfter = await a.getRun(failComposeRun.id)
      assert.equal(failComposeRunAfter?.status, 'failed')
      const failComposeJobAfter = await a.getJob(failComposeJob.id)
      assert.equal(failComposeJobAfter?.last_run_status, 'failed', 'Blind-review #7: device compose failure must update job last_run_status')
      assert.ok(failComposeJobAfter?.last_run_at !== null, 'Blind-review #7: device compose failure must also update job last_run_at')

      console.log(`✓ Review rc.14 automation regressions (02, 04, 09, 10, 16 [${elapsedMs.toFixed(1)}ms], 20, 24 + blind-review #4, #6, #7) verified`)
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('PUT /admin/api/schedules/:id optimistic locking (expectedScheduleVersion / scheduleVersion) rejects stale sequential edits', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-sched-lock-'))
    const secret = 's'.repeat(48)
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'sched.sqlite')}`
    const tenantId = `sched-lock-${randomBytes(4).toString('hex')}`
    let db
    let app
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
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb'),
        DSMATRIX_ARTIFACTS_DIR: join(work, 'art'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'rel'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'pack'),
      })
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const admin = await app.store.createUser({ name: 'admin', email: 'admin@sched-lock.example', role: 'admin' })
      const svc = await app.store.createServiceAccount({ name: 'svc', ownerUserId: admin.id })
      const adminCookie = 'dsmatrix_console=' + await app.auth.consoleSession(admin)

      const apiCall = async (method, path, body) => {
        const res = await fetch(base + path, {
          method,
          headers: { cookie: adminCookie, origin: base, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        return { status: res.status, body: await res.json().catch(() => null) }
      }

      const created = await apiCall('POST', '/admin/api/schedules', {
        name: 'opt-lock-job',
        ownerUserId: svc.id,
        prompt: 'check versions',
        scheduleKind: 'daily',
        scheduleExpr: '09:00',
        timeZone: 'UTC',
      })
      assert.equal(created.status, 201)
      assert.equal(created.body.scheduleVersion, 1)
      assert.equal(created.body.schedule_version, 1)
      const jobId = created.body.id

      const listed = await apiCall('GET', '/admin/api/schedules')
      assert.equal(listed.status, 200)
      const listedJob = listed.body.find((j) => j.id === jobId)
      assert.equal(listedJob?.scheduleVersion, 1)
      assert.equal(listedJob?.schedule_version, 1)

      // Latest expectedScheduleVersion succeeds and increments to 2.
      const okRuleUpdate = await apiCall('PUT', `/admin/api/schedules/${jobId}`, {
        scheduleKind: 'daily',
        scheduleExpr: '10:30',
        timeZone: 'UTC',
        expectedScheduleVersion: 1,
      })
      assert.equal(okRuleUpdate.status, 200)
      assert.equal(okRuleUpdate.body.scheduleVersion, 2)
      assert.equal(okRuleUpdate.body.schedule_version, 2)
      assert.equal(okRuleUpdate.body.schedule_expr, '10:30')

      // Stale expectedScheduleVersion on schedule rule update returns 409 schedule_conflict.
      const staleRule = await apiCall('PUT', `/admin/api/schedules/${jobId}`, {
        scheduleKind: 'daily',
        scheduleExpr: '12:00',
        timeZone: 'UTC',
        expectedScheduleVersion: 1,
      })
      assert.equal(staleRule.status, 409)
      assert.equal(staleRule.body.error, 'schedule_conflict')
      assert.equal(staleRule.body.currentVersion, 2)
      assert.equal((await app.automationStore.getJob(jobId))?.schedule_expr, '10:30')

      // Stale scheduleVersion on name-only update (!shouldTouchScheduleState) also returns 409.
      const staleName = await apiCall('PUT', `/admin/api/schedules/${jobId}`, {
        name: 'stale-rename',
        scheduleVersion: 1,
      })
      assert.equal(staleName.status, 409)
      assert.equal(staleName.body.error, 'schedule_conflict')
      assert.equal(staleName.body.currentVersion, 2)
      assert.equal((await app.automationStore.getJob(jobId))?.name, 'opt-lock-job')

      // Latest scheduleVersion on name-only update succeeds and increments to 3.
      const okName = await apiCall('PUT', `/admin/api/schedules/${jobId}`, {
        name: 'opt-lock-job-v3',
        scheduleVersion: 2,
      })
      assert.equal(okName.status, 200)
      assert.equal(okName.body.scheduleVersion, 3)
      assert.equal(okName.body.name, 'opt-lock-job-v3')

      // Omitted version remains backward-compatible and increments to 4.
      const compatUpdate = await apiCall('PUT', `/admin/api/schedules/${jobId}`, {
        name: 'opt-lock-job-v4',
      })
      assert.equal(compatUpdate.status, 200)
      assert.equal(compatUpdate.body.scheduleVersion, 4)
      assert.equal(compatUpdate.body.name, 'opt-lock-job-v4')

      // Invalid version inputs return 400 invalid_schedule_version.
      for (const badBody of [
        { name: 'bad', expectedScheduleVersion: 0 },
        { name: 'bad', expectedScheduleVersion: -1 },
        { name: 'bad', expectedScheduleVersion: 'abc' },
        { name: 'bad', expectedScheduleVersion: null },
        { name: 'bad', expectedScheduleVersion: 4, scheduleVersion: 3 },
      ]) {
        const badRes = await apiCall('PUT', `/admin/api/schedules/${jobId}`, badBody)
        assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badBody)}`)
        assert.equal(badRes.body.error, 'invalid_schedule_version')
      }

      console.log('✓ Schedule PUT optimistic locking (expectedScheduleVersion / scheduleVersion) verified')
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
