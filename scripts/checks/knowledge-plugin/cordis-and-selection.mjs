import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { API, generateOrganizationKey, PROTOCOL_HEADER, signDocument } from '@dsmatrix/protocol'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { prepareManagedDesktopProfile } from '../../../src/pro/enterprise/managed-boot.ts'
import { applyDesiredState, cleanupPendingKnowledgeWipe, KNOWLEDGE_DIRNAME, KNOWLEDGE_WIPE_PENDING_FILE, removeManagedConfiguration } from '../../../src/pro/enterprise/reconcile.ts'
import { PLAIN_CODEC } from '../../../src/pro/enterprise/server-session.ts'
import { work } from './harness.mjs'

export async function runCordisAndSelectionPhase(ctx) {
  const { DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, KnowledgeAttachmentsStore, KnowledgeSyncEngine, adminCall, alice, base, clientCtx, clientFiber1, clientMod, createDeviceProof, ds, dshHome, enrolled, gatewayFiber, hostFiber, kp, lockedOverlayPath, providedService, registeredTools, remoteKb, tokens, typertFiber } = ctx
  // Verify fused server FTS search + dsmatrix_kb_search / dsmatrix_kb_read across unsubscribed optional space
  const optSpace = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'Optional OnDemand', slug: 'opt-ondemand', syncPolicy: 'optional' })).body
  assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${optSpace.id}/permissions`, {
    permissions: [{ targetType: 'user', targetId: alice.id, permission: 'read' }],
  })).status, 200)
  const optBody = Buffer.from('# Optional Policy\n\nOnDemandUniqueToken9988 企业专项规范说明\n')
  assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${optSpace.id}/documents`, optBody, {
    'X-KB-Rel-Path': encodeURIComponent('policies/special.md'),
    'X-KB-Title': encodeURIComponent('专项规范'),
  })).status, 201)
  const optProof = createDeviceProof(kp.privateKey, 'GET', API.desiredState, Date.now(), '')
  const dsWithOpt = await (await fetch(base + API.desiredState, {
    headers: { authorization: 'Bearer ' + tokens.access_token, [DEVICE_ID_HEADER]: enrolled.deviceId, [DEVICE_PROOF_HEADER]: optProof, [PROTOCOL_HEADER]: '13' },
  })).json()
  applyDesiredState(dsWithOpt.payload, { dshHome, lockedOverlayPath, policyPluginAvailable: true })
  await providedService.syncNow()
  const fusedBodySearch = await remoteKb.searchFiles('OnDemandUniqueToken9988', 20, undefined)
  assert.ok(fusedBodySearch.ok && fusedBodySearch.value.some(h => h.spaceId === optSpace.id && h.synced === false && (h.snippet ?? '').includes('OnDemandUniqueToken9988')), 'fused searchFiles must include unsynced optional space FTS hits with snippet')
  const toolSearchOut = await registeredTools.get('dsmatrix_kb_search').execute({ query: 'OnDemandUniqueToken9988' })
  assert.ok(typeof toolSearchOut === 'string' && toolSearchOut.includes('policies/special.md') && toolSearchOut.includes('on-demand'), 'dsmatrix_kb_search must find unsynced optional space document')
  const toolReadOut = await registeredTools.get('dsmatrix_kb_read').execute({ spaceId: optSpace.id, relPath: 'policies/special.md' })
  assert.ok(typeof toolReadOut === 'string' && toolReadOut.includes('OnDemandUniqueToken9988') && toolReadOut.includes('.on-demand'), 'dsmatrix_kb_read must fetch and cache unsynced optional space document into .on-demand')

  // Verify legacy .ledger.json migration + physical maxLocalBytes dedup + 404 /changes -> /manifest fallback
  const fallbackWork = join(work, 'fallback-ledger-test')
  mkdirSync(fallbackWork, { recursive: true })
  const legacySpaceId = 'kbs_legacy_fallback'
  const fallbackBlob = Buffer.from('A'.repeat(2048))
  const fallbackSha = createHash('sha256').update(fallbackBlob).digest('hex')
  let sawChanges404 = false
  let sawManifestFallback = false
  const legacyServer = createServer((req, res) => {
    if (req.url?.includes('/changes')) {
      sawChanges404 = true
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }
    if (req.url?.includes('/manifest')) {
      sawManifestFallback = true
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        spaceId: legacySpaceId,
        slug: 'legacy-srv',
        manifestRevision: 2,
        manifestHash: 'c'.repeat(64),
        documents: [
          { id: 'd1', relPath: 'copy1.txt', title: 'copy1', mimeType: 'text/plain', sha256: fallbackSha, sizeBytes: fallbackBlob.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
          { id: 'd2', relPath: 'copy2.txt', title: 'copy2', mimeType: 'text/plain', sha256: fallbackSha, sizeBytes: fallbackBlob.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
        ],
      }))
      return
    }
    if (req.url?.includes(`/blobs/${fallbackSha}`)) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(fallbackBlob.length) })
      res.end(fallbackBlob)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolveFn => legacyServer.listen(0, '127.0.0.1', resolveFn))
  const legacyPort = legacyServer.address().port
  try {
    writeFileSync(join(fallbackWork, '.ledger.json'), JSON.stringify({
      version: 1,
      spaces: {
        [legacySpaceId]: { id: legacySpaceId, slug: 'legacy-srv', manifestRevision: 1, manifestHash: 'a'.repeat(64), files: {} },
      },
    }))
    const fallbackDesired = join(fallbackWork, '.desired-spaces.json')
    writeFileSync(fallbackDesired, JSON.stringify({
      version: 1,
      spaces: [{ id: legacySpaceId, slug: 'legacy-srv', name: 'Legacy', permission: 'read', syncPolicy: 'auto', subscribed: true, manifestRevision: 2, manifestHash: 'c'.repeat(64) }],
    }))
    // maxLocalBytes = 2500 (< 2 * 2048) succeeds because both files share one hardlinked CAS blob!
    const fallbackEngine = new KnowledgeSyncEngine(
      {
        enabled: true,
        serverUrl: `http://127.0.0.1:${legacyPort}`,
        credential: 'DSMATRIX_KB_TOKEN',
        knowledgeDir: fallbackWork,
        desiredFile: fallbackDesired,
        maxFileBytes: 1024 * 1024,
        maxLocalBytes: 2500,
      },
      async () => 'kb-dsmatrix-legacy-token',
      new KnowledgeAttachmentsStore(fallbackWork),
    )
    try {
      const fbSnap = await fallbackEngine.syncNow()
      assert.equal(sawChanges404, true, 'sync engine must try /changes first')
      assert.equal(sawManifestFallback, true, 'sync engine must fall back to /manifest on 404')
      assert.equal(fbSnap.spaces[0].status, 'synced', 'hardlink dedup must allow two identical 2KB files within 2500B maxLocalBytes')
      assert.equal(fbSnap.spaces[0].syncedFiles, 2)
      assert.ok(existsSync(join(fallbackWork, '.ledger', `${legacySpaceId}.json`)), 'legacy .ledger.json must migrate to .ledger/<spaceId>.json')
      assert.equal(existsSync(join(fallbackWork, '.ledger.json')), false, 'legacy .ledger.json must be removed after migration')
      if (process.platform !== 'win32') {
        assert.equal(fallbackEngine.getPhysicalBytes(), fallbackBlob.length, 'physical bytes must deduplicate identical hardlinked blobs')
        // Verify hardlinked workspace replacement/deletion never strips 0o444 from shared `.objects/<sha256>.bin`
        const objFile = join(fallbackWork, '.objects', `${fallbackSha}.bin`)
        assert.equal(lstatSync(objFile).mode & 0o222, 0, 'CAS object must remain read-only 0o444 after sync')
        const aFile = join(fallbackWork, 'legacy-srv', 'copy1.txt')
        rmSync(aFile, { force: true })
        await fallbackEngine.syncNow()
        assert.equal(lstatSync(objFile).mode & 0o222, 0, 'CAS object must stay 0o444 after workspace self-heal')
        // Tamper with `.objects/<sha256>.bin` and workspace file -> !needsManifest self-heal must detect SHA-256 mismatch and re-download
        chmodSync(objFile, 0o644)
        writeFileSync(objFile, Buffer.alloc(fallbackBlob.length, 0x58))
        chmodSync(objFile, 0o444)
        rmSync(aFile, { force: true })
        await fallbackEngine.syncNow()
        assert.equal(readFileSync(aFile).equals(fallbackBlob), true, 'tampered CAS object must be rejected by SHA-256 verification and re-downloaded')
      }
      // Verify synced local file reads prefix directly with synced=true without creating `.on-demand/` copy
      const bigFilePath = join(fallbackWork, 'legacy-srv', 'copy1.txt')
      const syncedRead = await fallbackEngine.readDocumentOnDemand({ spaceId: legacySpaceId, relPath: 'copy1.txt', maxChars: 300 })
      assert.equal(syncedRead.synced, true)
      assert.equal(syncedRead.localPath.endsWith('/legacy-srv/copy1.txt'), true)
      assert.equal(existsSync(join(fallbackWork, '.on-demand')), false, 'reading synced file must not populate .on-demand cache')
      assert.ok(existsSync(bigFilePath))
    } finally {
      await fallbackEngine.close()
    }
  } finally {
    await new Promise(resolveFn => legacyServer.close(resolveFn))
  }
  console.log('✓ hardlink dedup, read-only .objects, per-space ledger migration, 404 /changes fallback, fused FTS search, and Agent KB tools verified')

  // M6 regression suite: junction/symlink removal, /changes incremental drift retry, forceManifest CAS SHA-256 verify,
  // .on-demand revocation & manifestHash invalidation, quota-skipped old file prune, dir->file same-path replacement,
  // AbortSignal propagation, pure-ASCII PDF isBinary detection, on-demand manifest/blob caching + concurrent dedup,
  // and symlink-safe atomic stageSubmissionForOpen.
  {
    const m6Work = join(work, 'm6-regressions')
    mkdirSync(m6Work, { recursive: true })
    const m6SpaceId = 'kbs_m6_main'
    const m6OptId = 'kbs_m6_opt'
    const docV1 = Buffer.from('v1-content-abcdef0123456789')
    const docV1Sha = createHash('sha256').update(docV1).digest('hex')
    const docV2 = Buffer.from('v2-larger-' + 'Z'.repeat(2400))
    const docV2Sha = createHash('sha256').update(docV2).digest('hex')
    const fileReplacingDir = Buffer.from('now-a-file-not-dir')
    const fileReplacingDirSha = createHash('sha256').update(fileReplacingDir).digest('hex')
    const optText = Buffer.from('OnDemandBodyContent-' + 'X'.repeat(600))
    const optTextSha = createHash('sha256').update(optText).digest('hex')
    const asciiPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n')
    const asciiPdfSha = createHash('sha256').update(asciiPdf).digest('hex')
    const blobsBySha = new Map([
      [docV1Sha, docV1],
      [docV2Sha, docV2],
      [fileReplacingDirSha, fileReplacingDir],
      [optTextSha, optText],
      [asciiPdfSha, asciiPdf],
    ])

    let mode = 'initial'
    let driftChangesCalls = 0
    let optManifestCalls = 0
    let optBlobCalls = 0
    const m6Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === `/v1/knowledge/spaces/${m6SpaceId}/changes`) {
        if (mode === 'initial') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            spaceId: m6SpaceId,
            slug: 'm6-main',
            manifestRevision: 1,
            manifestHash: '1'.repeat(64),
            incremental: false,
            nextCursor: null,
            hasMore: false,
            folders: ['replaced'],
            documents: [
              { id: 'd-keep', relPath: 'keep.txt', title: 'keep', mimeType: 'text/plain', sha256: docV1Sha, sizeBytes: docV1.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
              { id: 'd-gone', relPath: 'gone.txt', title: 'gone', mimeType: 'text/plain', sha256: docV1Sha, sizeBytes: docV1.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
              { id: 'd-old-child', relPath: 'replaced/old.txt', title: 'old', mimeType: 'text/plain', sha256: docV1Sha, sizeBytes: docV1.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
            ],
            deletedDocumentIds: [],
          }))
          return
        }
        if (mode === 'drift-and-replace') {
          driftChangesCalls += 1
          const cursor = url.searchParams.get('cursor') ?? ''
          // First pass: page 0 incremental=true, page 1 flips to incremental=false with same rev/hash -> must trigger drift retry!
          if (driftChangesCalls === 1 && cursor === '') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              spaceId: m6SpaceId,
              slug: 'm6-main',
              manifestRevision: 2,
              manifestHash: '2'.repeat(64),
              incremental: true,
              nextCursor: 'page-2',
              hasMore: true,
              documents: [
                { id: 'd-keep', relPath: 'keep.txt', title: 'keep', mimeType: 'text/plain', sha256: docV1Sha, sizeBytes: docV1.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
              ],
              deletedDocumentIds: [],
            }))
            return
          }
          if (driftChangesCalls === 2 && cursor === 'page-2') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              spaceId: m6SpaceId,
              slug: 'm6-main',
              manifestRevision: 2,
              manifestHash: '2'.repeat(64),
              incremental: false,
              nextCursor: null,
              hasMore: false,
              documents: [
                { id: 'd-file-now', relPath: 'replaced', title: 'replaced', mimeType: 'text/plain', sha256: fileReplacingDirSha, sizeBytes: fileReplacingDir.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
              ],
              deletedDocumentIds: [],
            }))
            return
          }
          // Drift retry from page 0: authoritative full snapshot with gone.txt removed and replaced dir turned into a file.
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            spaceId: m6SpaceId,
            slug: 'm6-main',
            manifestRevision: 2,
            manifestHash: '2'.repeat(64),
            incremental: false,
            nextCursor: null,
            hasMore: false,
            folders: [],
            deletedFolders: ['replaced'],
            documents: [
              { id: 'd-keep', relPath: 'keep.txt', title: 'keep', mimeType: 'text/plain', sha256: docV1Sha, sizeBytes: docV1.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
              { id: 'd-file-now', relPath: 'replaced', title: 'replaced', mimeType: 'text/plain', sha256: fileReplacingDirSha, sizeBytes: fileReplacingDir.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
            ],
            deletedDocumentIds: [],
          }))
          return
        }
        if (mode === 'quota-skip') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            spaceId: m6SpaceId,
            slug: 'm6-main',
            manifestRevision: 3,
            manifestHash: '3'.repeat(64),
            incremental: false,
            nextCursor: null,
            hasMore: false,
            documents: [
              { id: 'd-keep', relPath: 'keep.txt', title: 'keep', mimeType: 'text/plain', sha256: docV2Sha, sizeBytes: docV2.length, version: 2, tags: [], updatedAt: new Date().toISOString() },
              { id: 'd-file-now', relPath: 'replaced', title: 'replaced', mimeType: 'text/plain', sha256: fileReplacingDirSha, sizeBytes: fileReplacingDir.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
            ],
            deletedDocumentIds: [],
          }))
          return
        }
      }
      if (url.pathname === `/v1/knowledge/spaces/${m6OptId}/manifest`) {
        optManifestCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          spaceId: m6OptId,
          slug: 'm6-opt',
          manifestRevision: 1,
          manifestHash: '9'.repeat(64),
          documents: [
            { id: 'd-opt-1', relPath: 'notes/info.md', title: 'info', mimeType: 'text/markdown', sha256: optTextSha, sizeBytes: optText.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
            { id: 'd-opt-pdf', relPath: 'docs/minimal.pdf', title: 'minimal', mimeType: 'application/pdf', sha256: asciiPdfSha, sizeBytes: asciiPdf.length, version: 1, tags: [], updatedAt: new Date().toISOString() },
          ],
        }))
        return
      }
      if (url.pathname.startsWith('/v1/knowledge/blobs/')) {
        const sha = decodeURIComponent(url.pathname.slice('/v1/knowledge/blobs/'.length))
        const body = blobsBySha.get(sha)
        if (body !== undefined) {
          if (sha === optTextSha) optBlobCalls += 1
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) })
          res.end(body)
          return
        }
      }
      if (url.pathname === '/v1/knowledge/submissions/sub_m6/download') {
        res.writeHead(200, {
          'content-type': 'text/markdown',
          'x-kb-rel-path': encodeURIComponent('review/doc.md'),
        })
        res.end(Buffer.from('# Safe Staged Submission\n'))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise(resolveFn => m6Server.listen(0, '127.0.0.1', resolveFn))
    const m6Port = m6Server.address().port
    const m6Desired = join(m6Work, '.desired-spaces.json')
    const writeM6Desired = (spaces) => writeFileSync(m6Desired, JSON.stringify({ version: 1, spaces }))
    writeM6Desired([
      { id: m6SpaceId, slug: 'm6-main', name: 'M6 Main', permission: 'read', syncPolicy: 'auto', subscribed: true, manifestRevision: 1, manifestHash: '1'.repeat(64) },
      { id: m6OptId, slug: 'm6-opt', name: 'M6 Opt', permission: 'read', syncPolicy: 'optional', subscribed: false, manifestRevision: 1, manifestHash: '9'.repeat(64) },
    ])
    const m6Engine = new KnowledgeSyncEngine(
      {
        enabled: true,
        serverUrl: `http://127.0.0.1:${m6Port}`,
        credential: 'DSMATRIX_KB_TOKEN',
        knowledgeDir: m6Work,
        desiredFile: m6Desired,
        maxFileBytes: 1024 * 1024,
        maxLocalBytes: 1500,
      },
      async () => 'kb-dsmatrix-m6-token',
      new KnowledgeAttachmentsStore(m6Work),
    )
    try {
      const snap1 = await m6Engine.syncNow()
      assert.equal(snap1.spaces.find(s => s.id === m6SpaceId)?.status, 'synced')
      assert.equal(existsSync(join(m6Work, 'm6-main', 'gone.txt')), true)
      assert.equal(existsSync(join(m6Work, 'm6-main', 'replaced', 'old.txt')), true)

      // M6-1: Directory junction (Windows) or directory symlink (POSIX) inside space is removed cleanly without touching target
      const externalTarget = join(m6Work, 'outside-target')
      mkdirSync(externalTarget, { recursive: true })
      writeFileSync(join(externalTarget, 'precious.txt'), 'do-not-delete')
      const linkInSpace = join(m6Work, 'm6-main', 'evil-dir-link')
      symlinkSync(externalTarget, linkInSpace, process.platform === 'win32' ? 'junction' : 'dir')
      const snapLink = await m6Engine.syncNow({ forceManifest: true })
      assert.equal(snapLink.spaces.find(s => s.id === m6SpaceId)?.status, 'synced', 'sync must succeed after removing space junction/symlink')
      assert.equal(existsSync(linkInSpace), false, 'junction/symlink inside space must be removed')
      assert.equal(readFileSync(join(externalTarget, 'precious.txt'), 'utf8'), 'do-not-delete', 'target directory outside space must remain intact')

      // M6-3: Tampered equal-length `.objects/<sha256>.bin` must be rejected by SHA-256 verify even on forceManifest path
      const keepObj = join(m6Work, '.objects', `${docV1Sha}.bin`)
      chmodSync(keepObj, 0o644)
      writeFileSync(keepObj, Buffer.alloc(docV1.length, 0x42))
      chmodSync(keepObj, 0o444)
      chmodSync(join(m6Work, 'm6-main', 'keep.txt'), 0o644)
      rmSync(join(m6Work, 'm6-main', 'keep.txt'), { force: true })
      await m6Engine.syncNow({ forceManifest: true })
      assert.equal(readFileSync(join(m6Work, 'm6-main', 'keep.txt')).equals(docV1), true, 'M6-3: tampered CAS blob must be re-downloaded on forceManifest')

      // M6-2 & M6-8: Multi-page /changes incremental->full drift retry + replacing directory `replaced` with same-name file in one pass
      mode = 'drift-and-replace'
      writeM6Desired([
        { id: m6SpaceId, slug: 'm6-main', name: 'M6 Main', permission: 'read', syncPolicy: 'auto', subscribed: true, manifestRevision: 2, manifestHash: '2'.repeat(64) },
        { id: m6OptId, slug: 'm6-opt', name: 'M6 Opt', permission: 'read', syncPolicy: 'optional', subscribed: false, manifestRevision: 1, manifestHash: '9'.repeat(64) },
      ])
      const snap2 = await m6Engine.syncNow()
      assert.equal(driftChangesCalls, 3, 'M6-2: incremental mode flip across pages must trigger drift retry from page 0')
      assert.equal(snap2.spaces.find(s => s.id === m6SpaceId)?.status, 'synced', 'M6-8: replacing deleted folder with same-name file must reach synced in a single pass')
      assert.equal(existsSync(join(m6Work, 'm6-main', 'gone.txt')), false, 'M6-2: deleted file must not remain after drift retry')
      assert.equal(lstatSync(join(m6Work, 'm6-main', 'replaced')).isFile(), true, 'M6-8: replaced path must now be a regular file')
      assert.equal(readFileSync(join(m6Work, 'm6-main', 'replaced')).equals(fileReplacingDir), true)

      // M6-5: When an updated version of an existing file exceeds maxLocalBytes, stale untracked file must be pruned from disk
      mode = 'quota-skip'
      writeM6Desired([
        { id: m6SpaceId, slug: 'm6-main', name: 'M6 Main', permission: 'read', syncPolicy: 'auto', subscribed: true, manifestRevision: 3, manifestHash: '3'.repeat(64) },
        { id: m6OptId, slug: 'm6-opt', name: 'M6 Opt', permission: 'read', syncPolicy: 'optional', subscribed: false, manifestRevision: 1, manifestHash: '9'.repeat(64) },
      ])
      await m6Engine.syncNow()
      assert.equal(existsSync(join(m6Work, 'm6-main', 'keep.txt')), false, 'M6-5: quota-skipped file absent from nextFiles must not remain stale on disk')

      // M6-10 & M6-11: AbortSignal propagation, pure-ASCII PDF isBinary=true, manifest/blob caching & concurrent dedup with independent maxChars
      const preAborted = new AbortController()
      preAborted.abort(new Error('caller-cancelled'))
      await assert.rejects(() => m6Engine.searchServer('anything', { signal: preAborted.signal }), /caller-cancelled/, 'M6-10: searchServer must rethrow AbortSignal cancellation')
      await assert.rejects(() => m6Engine.readDocumentOnDemand({ spaceId: m6OptId, relPath: 'notes/info.md', signal: preAborted.signal }), /caller-cancelled/, 'M6-10: readDocumentOnDemand must reject on aborted signal')

      const sigA = new AbortController().signal
      const sigB = new AbortController().signal
      const [readA, readB] = await Promise.all([
        m6Engine.readDocumentOnDemand({ spaceId: m6OptId, relPath: 'notes/info.md', maxChars: 260, signal: sigA }),
        m6Engine.readDocumentOnDemand({ spaceId: m6OptId, relPath: 'notes/info.md', maxChars: 500, signal: sigB }),
      ])
      assert.equal(readA.content.length, 260, 'M6-11: concurrent caller A gets its own maxChars truncation')
      assert.equal(readB.content.length, 500, 'M6-11: concurrent caller B gets its own maxChars truncation')
      const readRepeat = await m6Engine.readDocumentOnDemand({ spaceId: m6OptId, relPath: 'notes/info.md', maxChars: 300, signal: new AbortController().signal })
      assert.equal(readRepeat.content.length, 300)
      assert.equal(optManifestCalls, 1, 'M6-11: optional space manifest must be cached across concurrent & sequential reads')
      assert.equal(optBlobCalls, 1, 'M6-11: validated .on-demand file must be reused without redundant blob downloads')

      const pdfRead = await m6Engine.readDocumentOnDemand({ spaceId: m6OptId, relPath: 'docs/minimal.pdf' })
      assert.equal(pdfRead.isBinary, true, 'M6-10: pure-ASCII PDF without NUL bytes must still be detected as binary')
      assert.equal(pdfRead.content, '')

      // M6-4: Optional space manifestHash change & revocation immediately clear `.on-demand/<spaceId>/`
      const optOnDemandDir = join(m6Work, '.on-demand', m6OptId)
      assert.equal(existsSync(optOnDemandDir), true)
      writeM6Desired([
        { id: m6SpaceId, slug: 'm6-main', name: 'M6 Main', permission: 'read', syncPolicy: 'auto', subscribed: true, manifestRevision: 3, manifestHash: '3'.repeat(64) },
        { id: m6OptId, slug: 'm6-opt', name: 'M6 Opt', permission: 'read', syncPolicy: 'optional', subscribed: false, manifestRevision: 2, manifestHash: '8'.repeat(64) },
      ])
      await m6Engine.syncNow()
      assert.equal(existsSync(optOnDemandDir), false, 'M6-4: changing optional space manifestHash must clear .on-demand/<spaceId>/')
      await m6Engine.readDocumentOnDemand({ spaceId: m6OptId, relPath: 'notes/info.md' })
      assert.equal(existsSync(optOnDemandDir), true)
      writeM6Desired([
        { id: m6SpaceId, slug: 'm6-main', name: 'M6 Main', permission: 'read', syncPolicy: 'auto', subscribed: true, manifestRevision: 3, manifestHash: '3'.repeat(64) },
      ])
      await m6Engine.syncNow()
      assert.equal(existsSync(optOnDemandDir), false, 'M6-4: revoking optional space must immediately clear .on-demand/<spaceId>/')

      // M6-12: stageSubmissionForOpen clears pre-existing symlink and writes atomically without modifying external target
      const reviewCacheDir = join(m6Work, '.review-cache')
      mkdirSync(reviewCacheDir, { recursive: true })
      const victimFile = join(m6Work, 'victim.txt')
      writeFileSync(victimFile, 'untouched-secret')
      const stagedPath = join(reviewCacheDir, 'sub_m6-doc.md')
      let createdFileSymlink = false
      try {
        symlinkSync(victimFile, stagedPath)
        createdFileSymlink = true
      } catch (symErr) {
        if (process.platform !== 'win32' || symErr?.code !== 'EPERM') throw symErr
      }
      const staged = await m6Engine.stageSubmissionForOpen('sub_m6')
      if (createdFileSymlink) {
        assert.equal(lstatSync(stagedPath).isSymbolicLink(), false, 'M6-12: stageSubmissionForOpen must replace pre-existing symlink')
        assert.equal(readFileSync(victimFile, 'utf8'), 'untouched-secret', 'M6-12: symlink target must never be overwritten')
      }
      const stagedRepeat = await m6Engine.stageSubmissionForOpen('sub_m6')
      assert.equal(stagedRepeat.path, staged.path)
      assert.equal(readdirSync(reviewCacheDir).some(f => f.endsWith('.tmp')), false, 'M6-12: stageSubmissionForOpen must not leave .tmp files')
      assert.ok(staged.path.endsWith('sub_m6-doc.md'))
    } finally {
      await m6Engine.close()
      await new Promise(resolveFn => m6Server.close(resolveFn))
    }
    console.log('✓ M6 regressions (junction cleanup, /changes mode drift, CAS SHA-256 verify, .on-demand invalidation, quota prune, dir->file replace, AbortSignal, PDF isBinary, on-demand dedup/cache, atomic stageSubmission) verified')
  }

  // Dispose & hot remount cleanly (verifies Fiber disposal and remote $mount cleanup)
  await clientFiber1.dispose()
  ctx.clientFiber1 = undefined
  await new Promise(r => setTimeout(r, 40))
  const clientFiber2 = clientCtx.plugin(clientMod)
  await new Promise(r => setTimeout(r, 80))
  assert.ok(clientCtx.get('remote:knowledge'), 'hot remount succeeded without duplicate mount error')
  await clientFiber2.dispose()

  await hostFiber.dispose()
  ctx.hostFiber = undefined
  await gatewayFiber.dispose()
  ctx.gatewayFiber = undefined
  await typertFiber.dispose()
  ctx.typertFiber = undefined
  console.log('✓ real Cordis + Typert + Gateway host/client integration, strict inject, arg counts, and hot remount verified')

  // 3. Revoking all knowledge spaces (state.knowledge = undefined) clears synced files immediately
  applyDesiredState({ ...ds.payload, revision: ds.payload.revision + 5, knowledge: undefined }, { dshHome, lockedOverlayPath, policyPluginAvailable: true })
  assert.equal(existsSync(join(dshHome, KNOWLEDGE_DIRNAME)), false, 'revoking all spaces removes local knowledge directory')
  const disabledOverlay = readFileSync(lockedOverlayPath, 'utf8')
  assert.ok(disabledOverlay.includes('disabled: true'), 'locked overlay explicitly disables dsmatrix-knowledge when unauthorized')
  console.log('✓ revoking all spaces removes local knowledge directory and disables plugin')

  // 4. controller beforeWipe ordering + .knowledge-wipe-pending fallback + managed-boot cleanup
  const events = []
  const ctrlHome = join(work, 'ctrl-home')
  const ctrlManaged = join(work, 'ctrl-managed')
  mkdirSync(ctrlManaged, { recursive: true })
  const org = generateOrganizationKey()
  writeFileSync(join(ctrlManaged, 'organization-keys.json'), JSON.stringify({ keys: [org.record] }))
  writeFileSync(join(ctrlManaged, 'managed.json'), JSON.stringify(signDocument({
    schema: 'dsmatrix/desired-state', version: 1, revision: 1, issuedAt: '2026-12-20T00:00:00Z',
    organization: { id: 'acme', name: 'Acme' },
    knowledge: { serverUrl: base, credential: 'DSMATRIX_KB_TOKEN', spaces: [] },
  }, org.privateKeyPem)))
  let kbDirExistedDuringBeforeWipe
  const ctrl = createEnterpriseController({
    clientHome: ctrlHome,
    managedDir: ctrlManaged,
    clientVersion: '2.0.3',
    chinese: () => true,
    policyPluginAvailable: () => true,
    beforeWipe: async () => {
      kbDirExistedDuringBeforeWipe = existsSync(join(ctrl.dshHome(), KNOWLEDGE_DIRNAME))
      events.push('stopHost')
    },
    secrets: () => PLAIN_CODEC,
    openBrowser: async () => {},
    runPluginCommand: async () => ({ ok: true }),
    dshVersion: () => undefined,
    log: () => {},
  })
  await ctrl.prepare(false)
  const kbTestDir = join(ctrl.dshHome(), KNOWLEDGE_DIRNAME)
  mkdirSync(kbTestDir, { recursive: true })
  writeFileSync(join(kbTestDir, 'doc.txt'), 'hi')
  chmodSync(join(kbTestDir, 'doc.txt'), 0o444)

  // Real wipe: kbTestDir MUST still exist inside beforeWipe, and be gone AFTER prepare(false)
  writeFileSync(join(ctrlManaged, 'managed.json'), JSON.stringify(signDocument({
    schema: 'dsmatrix/desired-state', version: 1, revision: 2, issuedAt: '2026-12-20T00:00:01Z',
    organization: { id: 'acme', name: 'Acme' },
    wipe: true,
  }, org.privateKeyPem)))
  await ctrl.reloadManagedSource()
  await ctrl.prepare(false)
  assert.equal(events[0], 'stopHost', 'beforeWipe runs before file removal')
  assert.equal(kbDirExistedDuringBeforeWipe, true, 'knowledge dir must still exist when beforeWipe executes')
  assert.equal(existsSync(kbTestDir), false, 'wipe removes read-only knowledge dir after beforeWipe')

  // Pending marker cleanup via standalone helper & prepareManagedDesktopProfile
  mkdirSync(kbTestDir, { recursive: true })
  writeFileSync(join(kbTestDir, 'stale.txt'), 'stale')
  writeFileSync(join(ctrl.dshHome(), KNOWLEDGE_WIPE_PENDING_FILE), 'pending\n')
  const statePath = join(work, 'boot-state.json')
  writeFileSync(statePath, JSON.stringify({ state: { ...ds.payload, knowledge: undefined } }))
  prepareManagedDesktopProfile({ home: ctrl.dshHome(), statePath, lockedOverlayPath, policyPluginAvailable: true })
  assert.equal(existsSync(kbTestDir), false, 'managed-boot clears pending wipe before starting Host')
  assert.equal(existsSync(join(ctrl.dshHome(), KNOWLEDGE_WIPE_PENDING_FILE)), false)

  // Direct removeManagedConfiguration on read-only file
  mkdirSync(kbTestDir, { recursive: true })
  writeFileSync(join(kbTestDir, 'doc2.txt'), 'hi')
  chmodSync(join(kbTestDir, 'doc2.txt'), 0o444)
  removeManagedConfiguration({ dshHome: ctrl.dshHome(), lockedOverlayPath: ctrl.lockedOverlayPath() })
  assert.equal(existsSync(kbTestDir), false)
  assert.equal(cleanupPendingKnowledgeWipe(ctrl.dshHome()), false)
  ctrl.stop()
  console.log('✓ controller beforeWipe ordering, managed-boot cleanup, and .knowledge-wipe-pending recovery verified')

  // 5. Hierarchical selection pure logic tests
  const selectionMod = await import('../../../packages/knowledge-plugin/src/client/selection.ts')
  {
    const spaceMeta = { id: 'sp-1', slug: 'product-c1' }
    const spaceRef = { spaceId: 'sp-1', slug: 'product-c1', relPath: '', kind: 'space' }
    const dirRef = { spaceId: 'sp-1', slug: 'product-c1', relPath: '国标', kind: 'directory' }
    const f1Ref = { spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GB 45438-2025.pdf', kind: 'file' }
    const f2Ref = { spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45652-2025.pdf', kind: 'file' }
    const f3Ref = { spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45654-2025.pdf', kind: 'file' }
    const entriesByNode = {
      'sp-1:': [{ kind: 'directory', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标', absPath: '/k/国标', name: '国标', sizeBytes: 0 }],
      'sp-1:国标': [
        { kind: 'file', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GB 45438-2025.pdf', absPath: '/k/国标/1', name: 'GB 45438-2025.pdf', sizeBytes: 1024 },
        { kind: 'file', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45652-2025.pdf', absPath: '/k/国标/2', name: 'GBT 45652-2025.pdf', sizeBytes: 2048 },
        { kind: 'file', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45654-2025.pdf', absPath: '/k/国标/3', name: 'GBT 45654-2025.pdf', sizeBytes: 3072 },
      ],
    }

    // Selecting root marks root, dir, and all descendant files checked.
    let sel = selectionMod.toggleSelectionNode(new Map(), spaceRef, spaceMeta, entriesByNode)
    assert.equal(selectionMod.getNodeCheckState(spaceRef, sel), 'checked')
    assert.equal(selectionMod.getNodeCheckState(dirRef, sel), 'checked')
    assert.equal(selectionMod.getNodeCheckState(f1Ref, sel), 'checked')
    assert.equal(selectionMod.getNodeCheckState(f2Ref, sel), 'checked')

    // Missing ancestor dirs detection when splitting without loaded entries.
    const missing = selectionMod.getMissingAncestorDirsForSplit(f1Ref, sel, {})
    assert.deepEqual(missing, [
      { spaceId: 'sp-1', relPath: '' },
      { spaceId: 'sp-1', relPath: '国标' },
    ])

    // Unchecking one file splits space/dir into siblings and marks ancestors indeterminate.
    sel = selectionMod.toggleSelectionNode(sel, f1Ref, spaceMeta, entriesByNode)
    assert.equal(selectionMod.getNodeCheckState(spaceRef, sel), 'indeterminate')
    assert.equal(selectionMod.getNodeCheckState(dirRef, sel), 'indeterminate')
    assert.equal(selectionMod.getNodeCheckState(f1Ref, sel), 'unchecked')
    assert.equal(selectionMod.getNodeCheckState(f2Ref, sel), 'checked')
    assert.equal(selectionMod.getNodeCheckState(f3Ref, sel), 'checked')

    // Re-checking the last missing file rolls back up to the space root.
    sel = selectionMod.toggleSelectionNode(sel, f1Ref, spaceMeta, entriesByNode)
    assert.equal(sel.size, 1)
    assert.equal(selectionMod.getNodeCheckState(spaceRef, sel), 'checked')
    assert.equal(sel.has(selectionMod.attachmentKey(spaceRef)), true)

    // Ancestor dir paths resolve ordered parents for auto-expand.
    const dirs = selectionMod.getAncestorDirPaths([{ spaceId: 'sp-1', slug: 'product-c1', relPath: 'a/b/c.pdf', kind: 'file' }])
    assert.deepEqual(dirs, [
      { spaceId: 'sp-1', relPath: 'a' },
      { spaceId: 'sp-1', relPath: 'a/b' },
    ])
    assert.equal(selectionMod.areAttachmentMapsEqual(sel, new Map(sel)), true)
    assert.equal(selectionMod.areAttachmentMapsEqual(sel, new Map()), false)

    // Cross-bucket / indeterminate detach clears descendant references without touching unrelated entries.
    const unrelatedFile = { spaceId: 'sp-2', slug: 'specs', relPath: 'a.md', kind: 'file' }
    const indetMap = selectionMod.toAttachmentMap([f1Ref, unrelatedFile])
    assert.equal(selectionMod.getNodeCheckState(dirRef, indetMap), 'indeterminate')
    const afterDetachIndet = selectionMod.detachNodeFromBucket(indetMap, dirRef, spaceMeta, entriesByNode)
    assert.equal(afterDetachIndet.has(selectionMod.attachmentKey(f1Ref)), false)
    assert.equal(afterDetachIndet.has(selectionMod.attachmentKey(unrelatedFile)), true)

    // Direct detach on checked child of a covering ancestor splits into siblings.
    const rootSel = selectionMod.toAttachmentMap([spaceRef])
    const afterSplitDetach = selectionMod.detachNodeFromBucket(rootSel, f1Ref, spaceMeta, entriesByNode)
    assert.equal(selectionMod.getNodeCheckState(f1Ref, afterSplitDetach), 'unchecked')
    assert.equal(selectionMod.getNodeCheckState(f2Ref, afterSplitDetach), 'checked')
  }
  console.log('✓ hierarchical selection logic (root cascade, split/indeterminate, roll-up, ancestor expand, detachNodeFromBucket) verified')

  // 5b. Store consistency tests: failed split preserves selection, partial bucket save notifies, cross-bucket detach clears both
  {
    const storeMod = await import('../../../packages/knowledge-plugin/src/client/store.ts')
    const spaceMeta = { id: 'sp-1', slug: 'product-c1' }
    const spaceRef = { spaceId: 'sp-1', slug: 'product-c1', relPath: '', kind: 'space' }
    const dirRef = { spaceId: 'sp-1', slug: 'product-c1', relPath: '国标', kind: 'directory' }
    const f1Ref = { spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/a.pdf', kind: 'file' }
    const wsKey = '/repo/store-test'
    const buckets = { ws: [spaceRef], sess: [] }
    let failSessionWrite = false
    let failList = true
    const makeCtx = () => ({
      effect: () => () => {},
      inject: () => () => {},
      sessions: { list: { getSnapshot: () => ({ ids: ['s-1'], byId: { 's-1': { cwd: wsKey } }, projectionsBySession: {} }) } },
      remote: {
        $mount: async () => async () => {},
        $stream: () => ({ dispose() {}, async *[Symbol.asyncIterator]() {} }),
        knowledge: {
          listEntries: async () => (failList
            ? { ok: false, error: { message: 'boom listEntries' } }
            : { ok: true, value: [{ kind: 'file', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/a.pdf', absPath: '/k/a.pdf', name: 'a.pdf', sizeBytes: 1 }] }),
          getAttachments: async () => ({
            ok: true,
            value: { workspace: [...buckets.ws], session: [...buckets.sess], effective: [...buckets.ws, ...buckets.sess] },
          }),
          setAttachments: async (scope, _key, items) => {
            if (scope === 'session' && failSessionWrite) return { ok: false, error: { message: 'session save failed' } }
            if (scope === 'workspace') buckets.ws = [...items]
            else buckets.sess = [...items]
            return { ok: true, value: [...items] }
          },
        },
      },
    })
    const testCtx = makeCtx()
    const testStore = new storeMod.KnowledgeClientStore(testCtx)
    // Failed split keeps original root selection intact
    const splitFail = await storeMod.toggleQuickAttachment(testCtx, testStore, 's-1', f1Ref, spaceMeta, {})
    assert.equal(splitFail.ok, false)
    assert.equal(buckets.ws.length, 1)
    assert.equal(buckets.ws[0].kind, 'space')

    // Cross-bucket detach clears workspace dir AND session child file; partial save still bumps attachmentsVersion
    buckets.ws = [dirRef]
    buckets.sess = [f1Ref]
    failList = false
    failSessionWrite = true
    const beforeVer = testStore.getAttachmentsVersion()
    const partialRes = await storeMod.toggleQuickAttachment(testCtx, testStore, 's-1', dirRef, spaceMeta, {})
    assert.equal(partialRes.ok, false)
    assert.equal(buckets.ws.length, 0, 'workspace bucket cleared')
    assert.equal(buckets.sess.length, 1, 'session bucket unchanged on failure')
    assert.equal(testStore.getAttachmentsVersion(), beforeVer + 1, 'attachmentsVersion must bump after partial save')

    failSessionWrite = false
    buckets.ws = [dirRef]
    const fullRes = await storeMod.toggleQuickAttachment(testCtx, testStore, 's-1', dirRef, spaceMeta, {})
    assert.equal(fullRes.ok, true)
    assert.equal(buckets.ws.length, 0)
    assert.equal(buckets.sess.length, 0, 'cross-bucket indeterminate child file must be cleared')
  }
  console.log('✓ store consistency (split failure preservation, partial save notification, cross-bucket detach) verified')

  Object.assign(ctx, { optSpace })
}
