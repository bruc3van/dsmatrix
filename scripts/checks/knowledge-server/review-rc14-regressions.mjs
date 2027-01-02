import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { API, PROTOCOL_VERSION, verifyDocument } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { createSealer } from '../../../apps/server/src/crypto.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { createKnowledgeStore } from '../../../apps/server/src/knowledge-store.ts'
import { MIGRATIONS_POST44 } from '../../../apps/server/src/migrations-post44.ts'
import { enrollDevice, secret } from './harness.mjs'

export async function runReviewRc14KnowledgeRegressions() {
  const work = mkdtempSync(join(tmpdir(), 'dsmatrix-rc14-kb-'))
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

    // ── Domain 3 Security & Concurrency Regressions ──────────────────────
    const base = await app.listen()
    config.publicUrl = base
    const loginAs = async (email) => {
      const res = await fetch(base + '/admin/api/login/dev', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      assert.equal(res.status, 200, `dev login for ${email} failed (${res.status})`)
      return res.headers.get('set-cookie').split(';')[0]
    }
    const callWithCookie = async (cookie, method, path, body, extraHeaders = {}) => {
      const isBuf = Buffer.isBuffer(body)
      const res = await fetch(base + path, {
        method,
        headers: {
          cookie,
          ...(isBuf ? { 'content-type': 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: isBuf ? body : JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }

    // 1. Cross-protocol quota reservation: active chunked upload blocks concurrent direct upload past space quota,
    //    and active chunked submission sessions count toward SUBMISSION_USER_PENDING_MAX (10).
    const crossQuotaSpace = await kb.createSpace({ slug: 'cross-quota-d3', name: 'Cross Quota Space', quotaBytes: 1024 * 1024, allowContributions: true }, admin.id, { autoGrantManagerUserId: admin.id })
    const heldSession = await kb.initChunkedUpload({
      spaceId: crossQuotaSpace.id,
      targetKind: 'document',
      actor,
      relPath: 'held/part.bin',
      totalBytes: 700 * 1024,
    })
    assert.equal(heldSession.instant, false)
    const directOverflow = Readable.from([Buffer.alloc(500 * 1024, 0x41)])
    Object.assign(directOverflow, { headers: { 'content-length': String(500 * 1024) } })
    await assert.rejects(
      () => kb.stageStreamToTemp(directOverflow, { spaceId: crossQuotaSpace.id, relPath: 'direct/overflow.bin' }),
      (err) => err?.code === 'kb_space_quota_exceeded',
      'direct upload must count active chunked upload sessions toward space quota',
    )
    await kb.abortChunkedUpload(heldSession.uploadId, actor)

    const subMember = await app.store.createUser({ name: 'SubMember', email: 'sub-member@d3.test', role: 'member' })
    await kb.replacePermissions(crossQuotaSpace.id, [
      { targetType: 'user', targetId: admin.id, permission: 'manage' },
      { targetType: 'user', targetId: subMember.id, permission: 'read' },
    ], admin.id)
    const subActor = { actorType: 'user', userId: subMember.id }
    const createdSubUploads = []
    for (let i = 0; i < 10; i += 1) {
      const initSub = await kb.initChunkedUpload({
        spaceId: crossQuotaSpace.id,
        targetKind: 'submission',
        actor: subActor,
        person: subMember,
        relPath: `contrib/s-${i}.txt`,
        totalBytes: 128,
      })
      assert.equal(initSub.instant, false)
      createdSubUploads.push(initSub.uploadId)
    }
    await assert.rejects(
      () => kb.initChunkedUpload({
        spaceId: crossQuotaSpace.id,
        targetKind: 'submission',
        actor: subActor,
        person: subMember,
        relPath: 'contrib/s-overflow.txt',
        totalBytes: 128,
      }),
      (err) => err?.code === 'kb_submission_limit',
      '11th concurrent chunked submission session must be rejected with kb_submission_limit',
    )
    const directSubStream = Readable.from([Buffer.alloc(128, 0x42)])
    Object.assign(directSubStream, { headers: { 'content-length': '128' } })
    await assert.rejects(
      () => kb.stageStreamToTemp(directSubStream, { spaceId: crossQuotaSpace.id, relPath: 'contrib/direct-overflow.txt', submissionUserId: subMember.id }),
      (err) => err?.code === 'kb_submission_limit',
      'direct submission upload must count active chunked submission sessions toward pending limit',
    )
    for (const uid of createdSubUploads) {
      await kb.abortChunkedUpload(uid, subActor)
    }

    // 2. Late part upload racing with abortChunkedUpload must not leave an orphaned .uploads/<id> directory.
    const orphanRaceInit = await kb.initChunkedUpload({
      spaceId: space.id,
      targetKind: 'document',
      actor,
      relPath: 'race/orphan-dir.txt',
      totalBytes: 64,
    })
    assert.equal(orphanRaceInit.instant, false)
    let signalPartReading
    const partReadingReady = new Promise(resolveReady => { signalPartReading = resolveReady })
    const slowPartStream = new Readable({
      read() {
        signalPartReading?.()
        signalPartReading = undefined
      },
    })
    Object.assign(slowPartStream, { headers: { 'content-length': '64' } })
    const partPromise = kb.uploadChunkedPart(orphanRaceInit.uploadId, actor, 0, slowPartStream)
    await partReadingReady
    await kb.abortChunkedUpload(orphanRaceInit.uploadId, actor)
    slowPartStream.push(Buffer.alloc(64, 0x55))
    slowPartStream.push(null)
    await assert.rejects(() => partPromise, (err) => err?.code === 'kb_upload_closed')
    assert.equal(
      existsSync(join(work, 'kb', tenantId, '.uploads', orphanRaceInit.uploadId)),
      false,
      'late part upload after abort must not leave an orphaned .uploads/<uploadId> directory',
    )

    // 3. Ticket version & space binding: overwriting or moving a document invalidates previously issued tickets (409 kb_ticket_stale).
    const ticketUser = await app.store.createUser({ name: 'TicketUser', email: 'ticket-user@d3.test', role: 'member' })
    const ticketSpaceA = await kb.createSpace({ slug: 'ticket-a-d3', name: 'Ticket Space A' }, admin.id, { autoGrantManagerUserId: admin.id })
    const ticketSpaceB = await kb.createSpace({ slug: 'ticket-b-d3', name: 'Ticket Space B' }, admin.id, { autoGrantManagerUserId: admin.id })
    await kb.replacePermissions(ticketSpaceA.id, [
      { targetType: 'user', targetId: admin.id, permission: 'manage' },
      { targetType: 'user', targetId: ticketUser.id, permission: 'maintain' },
    ], admin.id)
    await kb.replacePermissions(ticketSpaceB.id, [
      { targetType: 'user', targetId: admin.id, permission: 'manage' },
      { targetType: 'user', targetId: ticketUser.id, permission: 'maintain' },
    ], admin.id)
    const keys = (await callWithCookie(await loginAs((await app.store.createUser({ name: 'BootAdmin', email: 'boot-admin@d3.test', role: 'admin' })).email), 'GET', '/admin/api/enrollment')).body.keys
    const devTicketUser = await enrollDevice(base, 'ticket-user@d3.test', PROTOCOL_VERSION)
    const verifiedTicketUser = verifyDocument(await (await devTicketUser.signedFetch('GET', API.desiredState)).json(), keys)
    assert.equal(verifiedTicketUser.ok, true)
    const ticketUserKbToken = verifiedTicketUser.value.credentials?.DSMATRIX_KB_TOKEN
    assert.ok(typeof ticketUserKbToken === 'string')

    const v1Up = await stageUpload('tickets/secret.txt', 'REDACTED_V1_SECRET', { spaceId: ticketSpaceA.id })
    const v1Doc = (await kb.completeChunkedUpload(v1Up, actor)).document
    const t1Res = await fetch(base + `${API.knowledgeDocuments}/${encodeURIComponent(v1Doc.id)}/ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ticketUserKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'download' }),
    })
    assert.equal(t1Res.status, 200)
    const t1 = await t1Res.json()
    assert.equal((await fetch(base + t1.url)).status, 200)

    const v2Up = await stageUpload('tickets/secret.txt', 'CLEAN_V2_BODY', { spaceId: ticketSpaceA.id })
    await kb.completeChunkedUpload(v2Up, actor)
    const staleAfterOverwrite = await fetch(base + t1.url)
    assert.equal(staleAfterOverwrite.status, 409, 'ticket issued for v1 must be rejected with 409 after v2 overwrites document')
    assert.equal((await staleAfterOverwrite.json()).error, 'kb_ticket_stale')

    const t2Res = await fetch(base + `${API.knowledgeDocuments}/${encodeURIComponent(v1Doc.id)}/ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ticketUserKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'download' }),
    })
    assert.equal(t2Res.status, 200)
    const t2 = await t2Res.json()
    await kb.updateDocument({ docId: v1Doc.id, spaceId: ticketSpaceA.id, targetSpaceId: ticketSpaceB.id, relPath: 'moved/secret.txt', actorId: admin.id })
    const staleAfterMove = await fetch(base + t2.url)
    assert.equal(staleAfterMove.status, 409, 'ticket issued for Space A must be rejected with 409 after cross-space move to Space B')
    assert.equal((await staleAfterMove.json()).error, 'kb_ticket_stale')

    // 4. Idempotent complete retry MUST re-verify caller permission (revoked user gets 403) and must not emit duplicate audit entries.
    const idemPayload = Buffer.from('Idempotent permission check payload')
    const idemInitRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ticketUserKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ spaceId: ticketSpaceA.id, relPath: 'idem/perm.txt', totalBytes: idemPayload.length }),
    })
    assert.equal(idemInitRes.status, 201)
    const idemInit = await idemInitRes.json()
    assert.equal((await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(idemInit.uploadId)}/parts/0`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + ticketUserKbToken, 'content-type': 'application/octet-stream' },
      body: idemPayload,
    })).status, 200)
    const auditBefore = Number((await db.get("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = $1 AND action = 'kb.document.uploaded'", [tenantId]))?.n ?? 0)
    const comp1 = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(idemInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ticketUserKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(comp1.status, 201)
    const comp2 = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(idemInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ticketUserKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(comp2.status, 201)
    const auditAfter = Number((await db.get("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = $1 AND action = 'kb.document.uploaded'", [tenantId]))?.n ?? 0)
    assert.equal(auditAfter - auditBefore, 1, 'idempotent complete retry must not emit duplicate upload audit entries')

    await kb.replacePermissions(ticketSpaceA.id, [{ targetType: 'user', targetId: admin.id, permission: 'manage' }], admin.id)
    const compAfterRevoke = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(idemInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ticketUserKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(compAfterRevoke.status, 403, 'idempotent complete retry must fail with 403 after permission revocation')

    // 5. Cross-folder TOCTOU guard: expectedRelPathLower rejects stale path updates/deletes with 409.
    const toctouUp = await stageUpload('folder-a/doc.txt', 'toctou body', { spaceId: ticketSpaceA.id })
    const toctouDoc = (await kb.completeChunkedUpload(toctouUp, actor)).document
    await kb.updateDocument({ docId: toctouDoc.id, spaceId: ticketSpaceA.id, relPath: 'folder-b/doc.txt', actorId: admin.id })
    await assert.rejects(
      () => kb.updateDocument({ docId: toctouDoc.id, spaceId: ticketSpaceA.id, expectedRelPathLower: 'folder-a/doc.txt', title: 'Stale', actorId: admin.id }),
      (err) => err?.code === 'kb_version_conflict',
      'updateDocument with stale expectedRelPathLower must fail with 409 kb_version_conflict',
    )
    await assert.rejects(
      () => kb.deleteDocument(toctouDoc.id, ticketSpaceA.id, undefined, { expectedRelPathLower: 'folder-a/doc.txt' }),
      (err) => err?.code === 'kb_version_conflict',
      'deleteDocument with stale expectedRelPathLower must fail with 409 kb_version_conflict',
    )

    // 6. Three-admin mode legacy admin MUST NOT bypass cross-space CAS instant-upload check or profile rewrite guard.
    const legacyAdmin = await app.store.createUser({ name: 'LegacyAdmin', email: 'legacy-admin@d3.test', role: 'admin' })
    await app.store.createUser({ name: 'SysAdmin', email: 'sysadmin@d3.test', role: 'sysadmin' })
    await app.store.createUser({ name: 'SecAdmin', email: 'secadmin@d3.test', role: 'secadmin' })
    await app.store.createUser({ name: 'Auditor', email: 'auditor@d3.test', role: 'auditor' })
    const threeSpaceOwned = await kb.createSpace({ slug: 'three-owned-d3', name: 'Three Owned' }, admin.id, { autoGrantManagerUserId: legacyAdmin.id })
    const threeSpaceTarget = await kb.createSpace({ slug: 'three-target-d3', name: 'Three Target' }, admin.id, { autoGrantManagerUserId: legacyAdmin.id })
    const threeSpaceSecret = await kb.createSpace({ slug: 'three-secret-d3', name: 'Three Secret' }, admin.id, { autoGrantManagerUserId: admin.id })
    const threeSecretBuf = Buffer.from('THREE_ADMIN_CONFIDENTIAL_BLOB_' + randomBytes(16).toString('hex'))
    const threeSecretSha = createHash('sha256').update(threeSecretBuf).digest('hex')
    const secUp = await stageUpload('confidential/plan.txt', threeSecretBuf, { spaceId: threeSpaceSecret.id })
    await kb.completeChunkedUpload(secUp, actor)
    const linkedUp = await stageUpload('linked-dir/doc.txt', 'profile linked doc', { spaceId: threeSpaceOwned.id })
    await kb.completeChunkedUpload(linkedUp, actor)
    const sysCookie = await loginAs('sysadmin@d3.test')
    const profCreate = await callWithCookie(sysCookie, 'POST', '/admin/api/profiles', {
      name: 'ThreeAdminLinkedProfile',
      spec: { knowledgeLibrary: [{ spaceId: threeSpaceOwned.id, pathPrefix: 'linked-dir' }] },
    })
    assert.ok(profCreate.status === 200 || profCreate.status === 201)
    await db.run('UPDATE tenants SET three_admin_mode = 1 WHERE id = $1', [tenantId])
    app.store.invalidateCache()

    const legacyCookie = await loginAs('legacy-admin@d3.test')
    const legacyProbe = await callWithCookie(legacyCookie, 'POST', '/admin/api/kb/uploads', {
      spaceId: threeSpaceOwned.id,
      relPath: 'probe/cloned.txt',
      totalBytes: threeSecretBuf.length,
      expectedSha256: threeSecretSha,
    })
    assert.equal(legacyProbe.status, 201)
    assert.equal(legacyProbe.body.instant, false, 'legacy admin in three-admin mode must not get cross-space CAS instant-upload hit')
    await callWithCookie(legacyCookie, 'DELETE', `/admin/api/kb/uploads/${encodeURIComponent(legacyProbe.body.uploadId)}`)

    const legacyCrossMove = await callWithCookie(legacyCookie, 'POST', `/admin/api/kb/spaces/${threeSpaceOwned.id}/folders/rename`, {
      fromPrefix: 'linked-dir',
      toPrefix: 'stolen-dir',
      targetSpaceId: threeSpaceTarget.id,
    })
    assert.equal(legacyCrossMove.status, 403, 'legacy admin in three-admin mode must not rewrite active profiles via cross-space folder move')
    assert.equal(legacyCrossMove.body.error, 'kb_folder_profile_rewrite_forbidden')

    // 7. Expired kb_upload_sessions (expires_at <= now) MUST NOT block space/tenant quotas.
    const expiredSpace = await kb.createSpace({ slug: 'expired-quota-d3', name: 'Expired Quota Space', quotaBytes: 1024 * 1024 }, admin.id, { autoGrantManagerUserId: admin.id })
    const expSession = await kb.initChunkedUpload({
      spaceId: expiredSpace.id,
      targetKind: 'document',
      actor,
      relPath: 'exp/abandoned.bin',
      totalBytes: 900 * 1024,
    })
    assert.equal(expSession.instant, false)
    await db.run(
      'UPDATE kb_upload_sessions SET expires_at = $1 WHERE tenant_id = $2 AND id = $3',
      [Date.now() - 5000, tenantId, expSession.uploadId],
    )
    const afterExpiryDirect = Readable.from([Buffer.alloc(500 * 1024, 0x43)])
    Object.assign(afterExpiryDirect, { headers: { 'content-length': String(500 * 1024) } })
    const stagedAfterExpiry = await kb.stageStreamToTemp(afterExpiryDirect, { spaceId: expiredSpace.id, relPath: 'exp/fresh.bin' })
    await kb.cleanupStagedBlob(stagedAfterExpiry)
    const afterExpiryChunked = await kb.initChunkedUpload({
      spaceId: expiredSpace.id,
      targetKind: 'document',
      actor,
      relPath: 'exp/fresh-chunked.bin',
      totalBytes: 500 * 1024,
    })
    assert.equal(afterExpiryChunked.instant, false)
    await kb.abortChunkedUpload(afterExpiryChunked.uploadId, actor)

    // 8. Idempotent /complete retry on the 10th pending submission MUST return 201 (not 429 kb_submission_limit),
    //    and MUST still return 403 after contributions are disabled / permission revoked.
    const tenthMember = await app.store.createUser({ name: 'TenthSub', email: 'tenth-sub@d3.test', role: 'member' })
    const tenthSpace = await kb.createSpace({ slug: 'tenth-sub-d3', name: 'Tenth Sub Space', allowContributions: true }, admin.id, { autoGrantManagerUserId: admin.id })
    await kb.replacePermissions(tenthSpace.id, [
      { targetType: 'user', targetId: admin.id, permission: 'manage' },
      { targetType: 'user', targetId: tenthMember.id, permission: 'read' },
    ], admin.id)
    const devTenth = await enrollDevice(base, 'tenth-sub@d3.test', PROTOCOL_VERSION)
    const verifiedTenth = verifyDocument(await (await devTenth.signedFetch('GET', API.desiredState)).json(), keys)
    assert.equal(verifiedTenth.ok, true)
    const tenthKbToken = verifiedTenth.value.credentials?.DSMATRIX_KB_TOKEN
    assert.ok(typeof tenthKbToken === 'string')
    const tenthActor = { actorType: 'user', userId: tenthMember.id }
    for (let i = 0; i < 9; i += 1) {
      const staged = await stageUpload(`contrib/pre-${i}.txt`, `pre-${i}`, { spaceId: tenthSpace.id })
      await kb.createSubmission({ person: tenthMember, spaceId: tenthSpace.id, relPath: `contrib/pre-${i}.txt`, digest: (await kb.completeChunkedUpload(staged, actor)).document.sha256, sizeBytes: `pre-${i}`.length })
    }
    const tenthPayload = Buffer.from('tenth pending submission replay test')
    const tenthInitRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ targetKind: 'submission', spaceId: tenthSpace.id, relPath: 'contrib/tenth.txt', totalBytes: tenthPayload.length }),
    })
    assert.equal(tenthInitRes.status, 201)
    const tenthInit = await tenthInitRes.json()
    assert.equal((await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(tenthInit.uploadId)}/parts/0`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/octet-stream' },
      body: tenthPayload,
    })).status, 200)
    const tenthComp1 = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(tenthInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(tenthComp1.status, 201)
    const tenthComp2 = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(tenthInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(tenthComp2.status, 201, 'idempotent retry on 10th pending submission must succeed with 201, not 429')
    await kb.updateSpace(tenthSpace.id, { allowContributions: false })
    const tenthCompDisabled = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(tenthInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(tenthCompDisabled.status, 403, 'idempotent submission retry must return 403 when contributions are disabled')
    assert.equal(tenthActor.userId, tenthMember.id)

    // 9. Ticket redemption after same-space rename serves live relPath and mimeType.
    const renameSpace = await kb.createSpace({ slug: 'ticket-rename-d3', name: 'Ticket Rename Space' }, admin.id, { autoGrantManagerUserId: admin.id })
    await kb.replacePermissions(renameSpace.id, [
      { targetType: 'user', targetId: admin.id, permission: 'manage' },
      { targetType: 'user', targetId: tenthMember.id, permission: 'read' },
    ], admin.id)
    const renUp = await stageUpload('docs/original.txt', 'hello live rename', { spaceId: renameSpace.id })
    const renDoc = (await kb.completeChunkedUpload(renUp, actor)).document
    const renTicketRes = await fetch(base + `${API.knowledgeDocuments}/${encodeURIComponent(renDoc.id)}/ticket`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'download' }),
    })
    assert.equal(renTicketRes.status, 200)
    const renTicket = await renTicketRes.json()
    await kb.updateDocument({ docId: renDoc.id, spaceId: renameSpace.id, relPath: 'docs/renamed.md', actorId: admin.id })
    const renRedeem = await fetch(base + renTicket.url)
    assert.equal(renRedeem.status, 200)
    assert.equal(decodeURIComponent(renRedeem.headers.get('x-kb-rel-path') ?? ''), 'docs/renamed.md')
    assert.equal(renRedeem.headers.get('x-kb-mime-type'), 'text/markdown')

    // 10. Client chunked upload with batchCommit: false still advances kb_revision, and disabling user before /complete rejects with 403/401.
    const revBeforeClientBatch = Number((await app.store.tenant()).kb_revision ?? 0)
    await kb.replacePermissions(renameSpace.id, [
      { targetType: 'user', targetId: admin.id, permission: 'manage' },
      { targetType: 'user', targetId: tenthMember.id, permission: 'maintain' },
    ], admin.id)
    const bcPayload = Buffer.from('client batchCommit false must still bump revision')
    const bcInitRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'document',
        spaceId: renameSpace.id,
        relPath: 'docs/bc-check.txt',
        totalBytes: bcPayload.length,
        batchCommit: false,
      }),
    })
    assert.equal(bcInitRes.status, 201)
    const bcInit = await bcInitRes.json()
    assert.equal((await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(bcInit.uploadId)}/parts/0`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/octet-stream' },
      body: bcPayload,
    })).status, 200)
    assert.equal((await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(bcInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: '{}',
    })).status, 201)
    const revAfterClientBatch = Number((await app.store.tenant()).kb_revision ?? 0)
    assert.ok(revAfterClientBatch > revBeforeClientBatch, 'client upload passing batchCommit:false must still bump kb_revision')

    const disablePayload = Buffer.from('blocked when user disabled before complete')
    const disableInitRes = await fetch(base + API.knowledgeUploads, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'document',
        spaceId: renameSpace.id,
        relPath: 'docs/after-disable.txt',
        totalBytes: disablePayload.length,
      }),
    })
    assert.equal(disableInitRes.status, 201)
    const disableInit = await disableInitRes.json()
    assert.equal((await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(disableInit.uploadId)}/parts/0`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/octet-stream' },
      body: disablePayload,
    })).status, 200)
    await app.store.updateUser(tenthMember.id, { status: 'disabled' })
    const disableCompleteRes = await fetch(base + `${API.knowledgeUploads}/${encodeURIComponent(disableInit.uploadId)}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tenthKbToken, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.ok(
      disableCompleteRes.status === 401 || disableCompleteRes.status === 403,
      `disabled user completing chunked upload must be rejected (got ${String(disableCompleteRes.status)})`,
    )

    console.log('✓ Domain 3 knowledge-server security, ticket, quota, and concurrency regressions verified')
  } finally {
    await app?.close().catch(() => undefined)
    if (!app && db) await db.close().catch(() => undefined)
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
