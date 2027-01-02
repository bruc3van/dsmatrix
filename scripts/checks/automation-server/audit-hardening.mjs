import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { API } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import {
  openArtifactStream,
  putArtifactBlobFromBuffer,
  putArtifactBlobFromStream,
} from '../../../apps/server/src/artifacts.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { startAutomationScheduler } from '../../../apps/server/src/scheduler.ts'

export function registerAutomationAuditHardeningTests({ reqJson }) {
  test('artifacts.ts rejects shard-directory and final-blob symlinks on put and open', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-artifacts-audit-'))
    const artifactsDir = join(work, 'artifacts')
    const outsideDir = join(work, 'outside')
    mkdirSync(artifactsDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    let db
    let app
    try {
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'art-audit.db')}`
      const tenantId = `t_art_audit_${randomBytes(3).toString('hex')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: 's'.repeat(48),
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ARTIFACTS_DIR: artifactsDir,
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })

      // 1. Pre-create shard symlink pointing outside artifactsDir: both buffer and stream puts must reject.
      const payload1 = Buffer.from('shard-symlink-test-payload-1', 'utf8')
      const sha1 = createHash('sha256').update(payload1).digest('hex')
      const shard1 = sha1.slice(0, 2)
      symlinkSync(outsideDir, join(artifactsDir, shard1), process.platform === 'win32' ? 'junction' : 'dir')

      await assert.rejects(
        () => putArtifactBlobFromBuffer(db, tenantId, artifactsDir, payload1),
        (err) => err?.status === 400 && err?.code === 'invalid_storage_key',
        'putArtifactBlobFromBuffer must reject symlinked shard directory',
      )
      await assert.rejects(
        () => putArtifactBlobFromStream(db, tenantId, artifactsDir, Readable.from([payload1]), sha1),
        (err) => err?.status === 400 && err?.code === 'invalid_storage_key',
        'putArtifactBlobFromStream must reject symlinked shard directory',
      )
      assert.equal(existsSync(join(outsideDir, sha1)), false, 'must never write blob outside artifactsDir')
      const rejectedBlobRow = await db.get(
        'SELECT sha256 FROM artifact_blobs WHERE tenant_id = $1 AND sha256 = $2',
        [tenantId, sha1],
      )
      assert.equal(rejectedBlobRow, undefined, 'rejected symlinked shard directory must not leave an orphan artifact_blobs row')

      // 2. If an artifact_blobs row points through a symlinked shard dir to an outside file, openArtifactStream must return undefined.
      writeFileSync(join(outsideDir, sha1), payload1)
      const now = Date.now()
      await db.run(
        `INSERT INTO artifact_blobs (tenant_id, sha256, size_bytes, storage_key, created_at, last_referenced_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (tenant_id, sha256) DO NOTHING`,
        [tenantId, sha1, payload1.byteLength, `${shard1}/${sha1}`, now],
      )
      const opened = await openArtifactStream(db, tenantId, artifactsDir, sha1)
      assert.equal(opened, undefined, 'openArtifactStream must refuse to follow shard directory symlink')

      // 3. Regular shard dir containing a symlink at the final blob path must be rejected on EEXIST.
      const payload2 = Buffer.from('blob-symlink-test-payload-2', 'utf8')
      const sha2 = createHash('sha256').update(payload2).digest('hex')
      const shard2 = sha2.slice(0, 2)
      if (shard2 !== shard1) {
        mkdirSync(join(artifactsDir, shard2), { recursive: true })
        const outsideTarget = join(outsideDir, 'target-2')
        writeFileSync(outsideTarget, payload2)
        let fileSymlinkCreated = false
        try {
          symlinkSync(outsideTarget, join(artifactsDir, shard2, sha2))
          fileSymlinkCreated = true
        } catch (symlinkErr) {
          const code = typeof symlinkErr === 'object' && symlinkErr !== null && 'code' in symlinkErr ? symlinkErr.code : undefined
          if (!(process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))) {
            throw symlinkErr
          }
        }
        if (fileSymlinkCreated) {
          await assert.rejects(
            () => putArtifactBlobFromBuffer(db, tenantId, artifactsDir, payload2),
            (err) => err?.status === 409 && err?.code === 'artifact_blob_symlink_rejected',
            'putArtifactBlobFromBuffer must reject existing symlink at final blob path',
          )
          const orphanRow = await db.get('SELECT sha256 FROM artifact_blobs WHERE tenant_id = $1 AND sha256 = $2', [tenantId, sha2])
          assert.equal(orphanRow, undefined, 'failed physical blob placement must not leave an orphan artifact_blobs DB row')
        }
      }
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Lease expiry atomicity, concurrent schedule deduplication & schedule_version CAS, zombie-cancel finalization, and scheduler.stop() draining', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-sched-audit-'))
    const artifactsDir = join(work, 'artifacts')
    let db
    let app
    let customScheduler
    try {
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'sched-audit.db')}`
      const tenantId = `t_sched_audit_${randomBytes(3).toString('hex')}`
      const boot = 'boot-sched-audit-' + randomBytes(12).toString('hex')
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: 's'.repeat(48),
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: boot,
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ARTIFACTS_DIR: artifactsDir,
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base

      const adminLogin = await reqJson(base, 'POST', '/admin/api/session', { token: boot })
      assert.equal(adminLogin.status, 200)
      const adminHdr = { cookie: adminLogin.setCookie.map((c) => c.split(';')[0]).join('; ') }

      const owner = (await reqJson(base, 'POST', '/admin/api/users', { name: '赵工', email: 'zhaogong@sched-audit.example' }, adminHdr)).json
      const svc = (await reqJson(base, 'POST', '/admin/api/service-accounts', { name: 'SchedAuditSvc', ownerUserId: owner.id }, adminHdr)).json
      const tok = (await reqJson(base, 'POST', '/admin/api/runners/tokens', { name: 'SchedAuditTok', labels: ['linux'] }, adminHdr)).json
      const rKey = generateKeyPairSync('ed25519')
      const rReg = (await reqJson(base, 'POST', API.runnerRegister, {
        token: tok.token,
        name: 'sched-audit-runner',
        publicKey: rKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        labels: ['linux'],
      })).json
      const runner = await app.automationStore.getRunner(rReg.runnerId)
      const prof = (await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'SchedAuditProfile',
        spec: {
          models: {
            providers: {
              corp: { api: 'openai-completions', baseURL: 'https://llm.sched-audit.local/v1', models: [{ id: 'm1', name: 'M1' }] },
            },
            default: { provider: 'corp', model: 'm1' },
          },
        },
      }, adminHdr)).json
      assert.ok(prof.id)
      await reqJson(base, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant' }, adminHdr)

      // 1. Expired lease must fail atomically on heartbeatRun, attachRunArtifact, and completeRun.
      const leaseJob = await app.automationStore.saveJob(undefined, {
        name: 'lease-atomic-job',
        ownerUserId: svc.id,
        prompt: 'check lease',
        scheduleKind: 'every',
        scheduleExpr: '1h',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        enabled: true,
        maxAttempts: 2,
      }, 'bootstrap', undefined)
      const manualRun = await app.automationStore.enqueueRunForJob(leaseJob, 'manual', 'admin_test')
      const polled = await app.automationStore.pollNextRun(runner)
      assert.equal(polled?.runId, manualRun.id)
      const blob = await putArtifactBlobFromBuffer(db, tenantId, artifactsDir, Buffer.from('artifact-body', 'utf8'))

      await db.run('UPDATE task_runs SET lease_expires_at = $1 WHERE tenant_id = $2 AND id = $3', [Date.now() - 5, tenantId, manualRun.id])
      await assert.rejects(
        () => app.automationStore.heartbeatRun(manualRun.id, { kind: 'runner', id: runner.id }, polled.leaseToken),
        (err) => err?.status === 409 && err?.code === 'lease_expired_or_mismatch',
        'heartbeatRun must reject expired lease',
      )
      await assert.rejects(
        () => app.automationStore.attachRunArtifact(manualRun.id, { kind: 'runner', id: runner.id }, polled.leaseToken, 'out.txt', blob),
        (err) => err?.status === 409 && err?.code === 'lease_expired_or_mismatch',
        'attachRunArtifact must reject expired lease',
      )
      await assert.rejects(
        () => app.automationStore.completeRun(manualRun.id, { kind: 'runner', id: runner.id }, polled.leaseToken, { exitCode: 0 }),
        (err) => err?.status === 409 && err?.code === 'lease_expired_or_mismatch',
        'completeRun must reject expired lease',
      )

      // 2. Zombie reclaim at exact boundary (lease_expires_at === now) racing with cancellation finalizes terminal status & updates job.
      await db.run(
        'UPDATE task_runs SET lease_expires_at = $1, cancelled = 1, attempt = 1, max_attempts = 2 WHERE tenant_id = $2 AND id = $3',
        [Date.now(), tenantId, manualRun.id],
      )
      const boundaryNow = Number((await db.get('SELECT lease_expires_at FROM task_runs WHERE tenant_id = $1 AND id = $2', [tenantId, manualRun.id])).lease_expires_at)
      await app.automationStore.schedulerTick(boundaryNow)
      const afterBoundary = await app.automationStore.getRun(manualRun.id)
      assert.equal(afterBoundary?.status, 'cancelled', 'zombie with lease_expires_at === now and cancelled=1 must finalize to cancelled')
      assert.ok(afterBoundary?.finished_at !== null)
      const jobAfterCancel = await app.automationStore.getJob(leaseJob.id)
      assert.equal(jobAfterCancel?.last_run_status, 'cancelled')
      const cancelAudit = await db.get(
        "SELECT action FROM audit_events WHERE tenant_id = $1 AND target = $2 AND action = 'run.cancelled'",
        [tenantId, manualRun.id],
      )
      assert.equal(cancelAudit?.action, 'run.cancelled', 'zombie cancel must write run.cancelled audit entry')

      // 3. Concurrent schedulerTick deduplication for one-shot (`at`) and recurring (`every`) jobs.
      const baseNow = Date.now() + 60_000
      const oneShotAt = new Date(baseNow - 1_000).toISOString()
      const oneShotJob = await app.automationStore.saveJob(undefined, {
        name: 'oneshot-dedup-job',
        ownerUserId: svc.id,
        prompt: 'run once',
        scheduleKind: 'at',
        scheduleExpr: oneShotAt,
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        enabled: true,
      }, 'bootstrap', undefined)
      const recurringJob = await app.automationStore.saveJob(undefined, {
        name: 'recurring-dedup-job',
        ownerUserId: svc.id,
        prompt: 'run recurring',
        scheduleKind: 'every',
        scheduleExpr: '10m',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        enabled: true,
      }, 'bootstrap', undefined)
      await db.run(
        'UPDATE scheduled_jobs SET next_run_at = $1 WHERE tenant_id = $2 AND id IN ($3, $4)',
        [baseNow - 1_000, tenantId, oneShotJob.id, recurringJob.id],
      )
      const tickResults = await Promise.all([
        app.automationStore.schedulerTick(baseNow),
        app.automationStore.schedulerTick(baseNow),
        app.automationStore.schedulerTick(baseNow),
      ])
      const totalEnqueued = tickResults.reduce((acc, r) => acc + r.enqueued, 0)
      assert.equal(totalEnqueued, 2, 'concurrent ticks must enqueue exactly 1 run per due job')
      const oneShotRuns = await app.automationStore.listRuns({ jobId: oneShotJob.id })
      const recurringRuns = await app.automationStore.listRuns({ jobId: recurringJob.id })
      assert.equal(oneShotRuns.length, 1, 'one-shot job must enqueue exactly once under concurrent ticks')
      assert.equal(recurringRuns.length, 1, 'recurring job must enqueue exactly once under concurrent ticks')
      const oneShotAfter = await app.automationStore.getJob(oneShotJob.id)
      assert.equal(oneShotAfter?.enabled, 0, 'one-shot job must auto-disable after firing')
      assert.equal(oneShotAfter?.next_run_at, null)

      // 4. startAutomationScheduler().stop() must await an in-flight manual tickNow().
      let maintenanceCompleted = false
      let signalMaintenanceEntered
      const maintenanceEntered = new Promise((r) => { signalMaintenanceEntered = r })
      let releaseMaintenance
      const maintenanceGate = new Promise((r) => { releaseMaintenance = r })
      customScheduler = startAutomationScheduler(db, tenantId, app.automationStore, {
        intervalMs: 60_000,
        maintenanceIntervalMs: 60_000,
        onWorkspaceMaintenance: async () => {
          signalMaintenanceEntered()
          await maintenanceGate
          maintenanceCompleted = true
          return { woken: 0, slept: 0 }
        },
      })
      const manualTickPromise = customScheduler.tickNow(baseNow + 1_000)
      await maintenanceEntered
      const stopPromise = customScheduler.stop()
      let stopResolvedEarly = false
      void stopPromise.then(() => { stopResolvedEarly = true })
      await new Promise((r) => setImmediate(r))
      assert.equal(stopResolvedEarly, false, 'scheduler.stop() must not resolve while tickNow() is still in flight')
      releaseMaintenance()
      await Promise.all([stopPromise, manualTickPromise])
      assert.equal(maintenanceCompleted, true, 'in-flight tickNow() must complete before scheduler.stop() resolves')
    } finally {
      await customScheduler?.stop().catch(() => undefined)
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
