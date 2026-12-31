import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { createSealer } from '../../../apps/server/src/crypto.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { createKnowledgeStore } from '../../../apps/server/src/knowledge-store.ts'
import { MIGRATIONS_POST44 } from '../../../apps/server/src/migrations-post44.ts'

export async function runReviewRc14KnowledgeRegressions() {
  const work = mkdtempSync(join(tmpdir(), 'dsmatrix-rc14-kb-'))
  const secret = randomBytes(32).toString('hex')
  const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'kb.sqlite')}`
  const tenantId = `rc14-kb-${randomBytes(4).toString('hex')}`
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
    const admin = await app.store.createUser({ name: 'kb-admin', role: 'admin' })
    const kb = createKnowledgeStore(app.store, config, createSealer(config.secret))
    const space = await kb.createSpace({ name: '审查知识库', slug: 'rc14-kb', allowContributions: true }, admin.id, { autoGrantManagerUserId: admin.id })
    const actor = { actorType: 'admin', userId: admin.id }

    const stageUpload = async (relPath, content, opts = {}) => {
      const buf = Buffer.from(content)
      const { uploadId } = await kb.initChunkedUpload({
        spaceId: opts.spaceId ?? space.id,
        targetKind: opts.targetKind ?? 'document',
        actor,
        ...(opts.person ? { person: opts.person } : {}),
        relPath,
        totalBytes: buf.length,
      })
      await kb.uploadChunkedPart(
        uploadId,
        actor,
        0,
        Object.assign(Readable.from([buf]), { headers: { 'content-length': String(buf.length) } }),
      )
      return uploadId
    }

    // Issue 03: abort racing with complete during text extraction must be strictly mutually exclusive.
    const upload03 = await stageUpload('race/group.txt', 'Meeting summary '.repeat(2000))
    let abortPromise
    const hook = createHook({
      init(_id, type) {
        if (type !== 'FSREQPROMISE' || !String(new Error().stack).includes('extractSearchableText')) return
        hook.disable()
        abortPromise = Promise.resolve().then(() => kb.abortChunkedUpload(upload03, actor))
      },
    })
    hook.enable()
    const complete03 = await kb.completeChunkedUpload(upload03, actor).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, code: err?.code }),
    )
    hook.disable()
    const abort03 = await (abortPromise ?? kb.abortChunkedUpload(upload03, actor)).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, code: err?.code }),
    )
    assert.notEqual(complete03.ok, abort03.ok, 'Issue 03: exactly one of abort or complete must succeed')
    if (abort03.ok) {
      const docs03 = await kb.listDocuments(space.id)
      assert.equal(docs03.some((d) => d.rel_path === 'race/group.txt'), false, 'Issue 03: aborted upload must not create document')
    }

    // Issue 06: retrying completeChunkedUpload on an already completed uploadId is idempotent and does not bump version.
    const upload06 = await stageUpload('idem/report.md', 'Version 1 body')
    const first06 = await kb.completeChunkedUpload(upload06, actor)
    const second06 = await kb.completeChunkedUpload(upload06, actor)
    assert.equal(first06.targetKind, 'document')
    assert.equal(second06.targetKind, 'document')
    assert.equal(first06.document.current_version, 1)
    assert.equal(second06.document.current_version, 1, 'Issue 06: duplicate complete on same uploadId must not bump version')
    await assert.rejects(
      () => kb.abortChunkedUpload(upload06, actor),
      (err) => err?.code === 'kb_upload_already_completed',
      'Issue 03/06: aborting already-completed upload must fail with 409',
    )

    // Issue 11: transient blob read error during backfill must not mark indexed_sha256; restoring file allows indexing.
    const upload11 = await stageUpload('index/sailboat.txt', 'UniqueSailboatToken')
    const comp11 = await kb.completeChunkedUpload(upload11, actor)
    assert.equal((await kb.searchDocuments(admin, { query: 'UniqueSailboatToken' })).results.length, 1)
    await db.run("UPDATE kb_document_search SET indexed_sha256 = '' WHERE tenant_id = $1 AND document_id = $2", [tenantId, comp11.document.id])
    const blob11Path = kb.blobPath(comp11.document.sha256)
    renameSync(blob11Path, blob11Path + '.bak')
    const failCount = await kb.backfillSearchIndexBatch()
    assert.equal(failCount, 0, 'Issue 11: unreadable blob must not be marked indexed')
    renameSync(blob11Path + '.bak', blob11Path)
    const recoverCount = await kb.backfillSearchIndexBatch()
    assert.equal(recoverCount, 1, 'Issue 11: restored blob must be indexed on next backfill pass')
    assert.equal((await kb.searchDocuments(admin, { query: 'UniqueSailboatToken' })).results.length, 1)

    // Issue 12: concurrent initChunkedUpload against space quota must reject second reservation upfront.
    const quotaSpace = await kb.createSpace({ slug: 'quota-rc14', name: 'Quota Space', quotaBytes: 1024 * 1024 }, admin.id, { autoGrantManagerUserId: admin.id })
    const initResults = await Promise.allSettled([
      kb.initChunkedUpload({ spaceId: quotaSpace.id, targetKind: 'document', actor, relPath: 'a.txt', totalBytes: 700_000 }),
      kb.initChunkedUpload({ spaceId: quotaSpace.id, targetKind: 'document', actor, relPath: 'b.txt', totalBytes: 700_000 }),
    ])
    const fulfilled = initResults.filter((r) => r.status === 'fulfilled')
    const rejected = initResults.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'Issue 12: only one 700 KB reservation should fit in 1 MiB space quota')
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0]?.reason?.code, 'kb_space_quota_exceeded')

    // Issue 13: Unicode accented directory prefix (Études) matches in both searchDocuments and listSubmissions.
    const upload13 = await stageUpload('Études/notes.md', '年度规划审查')
    await kb.completeChunkedUpload(upload13, actor)
    for (const prefix of ['Études', 'études']) {
      const hits = await kb.searchDocuments(admin, { query: '年度规划审查', pathPrefix: prefix })
      assert.equal(hits.results.length, 1, `Issue 13: searchDocuments must match Études with prefix ${prefix}`)
    }
    const sub13Upload = await stageUpload('Études/contrib.md', '投稿正文', { targetKind: 'submission', person: admin })
    await kb.completeChunkedUpload(sub13Upload, actor, admin)
    const subs = await kb.listSubmissions({ spaceId: space.id, pathPrefixes: ['Études'] })
    assert.equal(subs.some((s) => s.relPath === 'Études/contrib.md'), true, 'Issue 13: listSubmissions must match accented directory prefix')

    // Blind-review Issue 1: lockSpace must be acquired before lockQuota in initChunkedUpload (matching documents.ts)
    // and concurrent initChunkedUpload + uploadDocument on the same space must complete without deadlock.
    const chunkedSrc = readFileSync(resolve('apps/server/src/knowledge/chunked-uploads.ts'), 'utf8')
    const txIdx = chunkedSrc.indexOf('await db.transaction(async (tx) => {\n          if (input.targetKind')
    assert.ok(txIdx >= 0, 'Blind-review #1: initChunkedUpload transaction must lock space before quota')
    const spaceLockIdx = chunkedSrc.indexOf('await lockSpace(tx, tenantId, input.spaceId)', txIdx)
    const quotaLockIdx = chunkedSrc.indexOf('await lockQuota(tx, tenantId)', txIdx)
    assert.ok(spaceLockIdx > txIdx && quotaLockIdx > spaceLockIdx, 'Blind-review #1: lockSpace must precede lockQuota')
    const uploadB = await stageUpload('concurrent/b.txt', 'hello world!')
    await Promise.all([
      kb.initChunkedUpload({ spaceId: space.id, targetKind: 'document', actor, relPath: 'concurrent/a.txt', totalBytes: 12 }),
      kb.completeChunkedUpload(uploadB, actor),
    ])

    // Blind-review Issue 5: Migration 47 SQLite postApply must normalize non-ASCII uppercase submission paths in JS
    // so historical rows with SQLite ASCII-only LOWER() values become searchable by accented prefix.
    if (db.engine === 'sqlite') {
      const m47 = MIGRATIONS_POST44.find((m) => m.id === 47)
      assert.ok(m47?.postApply !== undefined, 'Blind-review #5: Migration 47 must define postApply hook')
      const legacySubId = 'sub_legacy_accent_' + randomBytes(4).toString('hex')
      await db.run(
        `INSERT INTO kb_submissions (
          id, tenant_id, user_id, space_id, rel_path, rel_path_lower, title, mime_type, sha256, size_bytes, note, status, review_note, reviewed_by, created_at, reviewed_at
        ) VALUES ($1, $2, $3, $4, 'Études/legacy.md', 'Études/legacy.md', 'Legacy Accent', 'text/markdown', 'abc', 10, NULL, 'pending', NULL, NULL, $5, NULL)`,
        [legacySubId, tenantId, admin.id, space.id, Date.now()],
      )
      await db.transaction(async (tx) => {
        await m47.postApply(tx)
      })
      const fixedRow = await db.get('SELECT rel_path_lower FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, legacySubId])
      assert.equal(fixedRow?.rel_path_lower, 'études/legacy.md', 'Blind-review #5: SQLite Migration 47 postApply must normalize non-ASCII rel_path_lower')
      const matchedSubs = await kb.listSubmissions({ spaceId: space.id, pathPrefixes: ['Études'] })
      assert.ok(matchedSubs.some((s) => s.id === legacySubId), 'Blind-review #5: legacy accented submission must match prefix query after Migration 47')
    }

    console.log('✓ Review rc.14 knowledge-server regressions (03, 06, 11, 12, 13 + blind-review #1, #5) verified')
  } finally {
    await app?.close().catch(() => undefined)
    if (!app && db) await db.close().catch(() => undefined)
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
