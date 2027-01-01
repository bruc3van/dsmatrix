import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../../../apps/server/src/app.ts'
import { putArtifactBlobFromBuffer } from '../../../apps/server/src/artifacts.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import {
  attachInputAttachmentsToRun,
  copyRunInputAttachments,
  listRunInputAttachments,
} from '../../../apps/server/src/im/inbound-attachments.ts'

export function registerReviewRc14ImTests(sharedServerSecret = randomBytes(32).toString('hex')) {
  test('Review rc.14 IM regressions (14, 25): deterministic attachment sort_order across lease/handoff & strict expires_at dedup window', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-rc14-im-'))
    const secret = sharedServerSecret
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'im.sqlite')}`
    const tenantId = `rc14-im-${randomBytes(4).toString('hex')}`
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
      const admin = await app.store.createUser({ name: 'im-admin', role: 'admin' })
      const svc = await app.store.createServiceAccount({ name: 'im-svc', ownerUserId: admin.id })
      const job = await app.automationStore.saveJob(undefined, {
        name: 'im-job',
        ownerUserId: svc.id,
        prompt: 'process files',
        scheduleKind: 'daily',
        scheduleExpr: '12:00',
        timeZone: 'UTC',
      }, admin.id, admin)

      // Issue 14: preserve exact attachment order across attach, list, and handoff copy.
      const runA = await app.automationStore.enqueueRunForJob(job, 'im', admin.id)
      const names = ['A.txt', 'B.txt', 'C.txt', 'D.txt', 'E.txt']
      const items = []
      for (const fileName of names) {
        const blob = await putArtifactBlobFromBuffer(db, tenantId, config.artifactsDir, Buffer.from('content ' + fileName))
        items.push({ fileName, mimeType: 'text/plain', sha256: blob.sha256, sizeBytes: blob.sizeBytes })
      }
      const fixedNow = Date.now()
      await attachInputAttachmentsToRun(db, tenantId, runA.id, items, fixedNow)
      const listedA = (await listRunInputAttachments(db, tenantId, runA.id)).map((x) => x.fileName)
      assert.deepEqual(listedA, names, 'Issue 14: listed input attachments must preserve original order')

      const runB = await app.automationStore.enqueueRunForJob(job, 'im', admin.id)
      await copyRunInputAttachments(db, tenantId, runA.id, runB.id, fixedNow)
      const listedB = (await listRunInputAttachments(db, tenantId, runB.id)).map((x) => x.fileName)
      assert.deepEqual(listedB, names, 'Issue 14: copied input attachments on handoff must preserve original order')

      // Issue 25: completed dedup record past expires_at must be atomically reclaimable without waiting for hourly cleanup.
      const key = 'bot:evt-rc14'
      const t0 = Date.now()
      const first = await app.imStore.claimInboundDedup('feishu', key, 10 * 60_000, t0)
      assert.equal(first.kind, 'claimed')
      await app.imStore.completeInboundDedup('feishu', key, { ok: true }, t0, first.claimToken)
      const withinWindow = await app.imStore.claimInboundDedup('feishu', key, 10 * 60_000, t0 + 5 * 60_000)
      assert.equal(withinWindow.kind, 'duplicate', 'Issue 25: within TTL must remain duplicate')
      const afterWindow = await app.imStore.claimInboundDedup('feishu', key, 10 * 60_000, t0 + 11 * 60_000)
      assert.equal(afterWindow.kind, 'claimed', 'Issue 25: past expires_at must be reclaimable before periodic prune')
      const concurrentSecond = await app.imStore.claimInboundDedup('feishu', key, 10 * 60_000, t0 + 11 * 60_000)
      assert.equal(concurrentSecond.kind, 'in_progress', 'Issue 25: concurrent claim while processing must return in_progress')

      console.log('✓ Review rc.14 IM regressions (14, 25) verified')
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
