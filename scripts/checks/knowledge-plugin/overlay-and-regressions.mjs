import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { API, PROTOCOL_HEADER } from '@dsmatrix/protocol'
import { KNOWLEDGE_DESIRED_FILE, KNOWLEDGE_DIRNAME } from '../../../src/pro/enterprise/reconcile.ts'
import { work } from './harness.mjs'

export async function runOverlayAndRegressionsPhase(ctx) {
  const { DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, KnowledgeAttachmentsStore, activeToken, base, cookie, createDeviceProof, generateKeyPairSync, optSpace, patrolBundleOut, pkceChallenge, space } = ctx
  {
    const { KnowledgeSyncEngine, KnowledgeAttachmentsStore } = await import(pathToFileURL(patrolBundleOut).href)
    const odHome = join(work, 'kb-on-demand-home')
    const odKbDir = join(odHome, KNOWLEDGE_DIRNAME)
    const odDesiredPath = join(odKbDir, KNOWLEDGE_DESIRED_FILE)
    mkdirSync(odKbDir, { recursive: true })
    writeFileSync(
      odDesiredPath,
      JSON.stringify({
        spaces: [
          { id: space.id, slug: 'specs', name: 'Specs', role: 'read', spaceType: 'tenant' },
          { id: optSpace.id, slug: 'opt-policies', name: 'Opt', role: 'read', spaceType: 'tenant' },
        ],
      }),
    )
    const odAttach = new KnowledgeAttachmentsStore(odKbDir)
    const odEngine = new KnowledgeSyncEngine(
      {
        enabled: true,
        serverUrl: base,
        credential: 'DSMATRIX_KB_TOKEN',
        knowledgeDir: odKbDir,
        desiredFile: odDesiredPath,
        dshHome: odHome,
        onDemandOnly: true,
        maxFileBytes: 10 * 1024 * 1024,
      },
      async () => activeToken,
      odAttach,
    )
    odEngine.start()
    const afterStart = await odEngine.syncNow()
    assert.equal(afterStart.spaces[0]?.status, 'idle', 'onDemandOnly syncNow must stay idle without eager download')
    assert.equal(existsSync(join(odKbDir, 'specs', 'guide', 'readme.md')), false, 'onDemandOnly must not eagerly materialize synced files')
    const hits = await odEngine.searchFilesFused('OnDemandUniqueToken9988', 20, optSpace.id)
    assert.ok(hits.length > 0, 'onDemandOnly must still serve on-demand fused search queries')
    odEngine.dispose()
    console.log('✓ knowledge-plugin onDemandOnly skips eager sync and serves on-demand search')
  }

  // Protocol v17 Host self-service: zero-space cold start -> createSpace immediate overlay refresh -> no rollback on unchanged desired file -> converge on updated desired file -> updateSpace -> updateSpaceMembers -> archiveSpace cleanup.
  {
    const { KnowledgeSyncEngine, KnowledgeAttachmentsStore } = await import(pathToFileURL(patrolBundleOut).href)
    const creatorUser = (await (await fetch(base + '/admin/api/users', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'PluginCreator', email: 'plugin-creator@kb.test', role: 'member', canCreateKbSpace: true }),
    })).json())
    assert.ok(creatorUser.id)
    const teammateUser = (await (await fetch(base + '/admin/api/users', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'PluginTeammate', email: 'plugin-teammate@kb.test', role: 'member' }),
    })).json())
    assert.equal((await fetch(base + '/admin/api/organization', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ kbSpaceManagerCrossDept: true, kbMaxSpacesPerCreator: 5 }),
    })).status, 200)
    const creatorVerifier = 'v'.repeat(48)
    const creatorStart = await fetch(base + `${API.authorize}?response_type=code&client_id=dsmatrix&redirect_uri=${encodeURIComponent('http://127.0.0.1:43211/callback')}&state=st-v17&code_challenge=${pkceChallenge(creatorVerifier)}&code_challenge_method=S256`, { redirect: 'manual' })
    const creatorFlowCookie = creatorStart.headers.get('set-cookie')?.split(';')[0] ?? ''
    const creatorFlowId = /name="flow" value="([^"]+)"/.exec(await creatorStart.text())?.[1] ?? ''
    assert.ok(creatorFlowId !== '', 'expected flow id for v17 creator login')
    const creatorLoginRes = await fetch(base + '/v1/auth/dev', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: creatorFlowCookie },
      body: new URLSearchParams({ flow: creatorFlowId, email: 'plugin-creator@kb.test' }),
      redirect: 'manual',
    })
    const creatorLoc = creatorLoginRes.headers.get('location')
    assert.ok(creatorLoc, `v17 creator dev login failed: ${creatorLoginRes.status}`)
    const creatorCode = new URL(creatorLoc).searchParams.get('code')
    const creatorTokens = await (await fetch(base + API.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: creatorCode, code_verifier: creatorVerifier, redirect_uri: 'http://127.0.0.1:43211/callback', client_id: 'dsmatrix' }),
    })).json()
    const creatorKp = generateKeyPairSync('ed25519')
    const creatorEnrolled = await (await fetch(base + API.devices, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + creatorTokens.access_token, [PROTOCOL_HEADER]: '17' },
      body: JSON.stringify({ publicKey: creatorKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), platform: 'darwin', arch: 'arm64', clientVersion: '2.5.0' }),
    })).json()
    const creatorProof = createDeviceProof(creatorKp.privateKey, 'GET', API.desiredState, Date.now(), '')
    const creatorDs = await (await fetch(base + API.desiredState, {
      headers: { authorization: 'Bearer ' + creatorTokens.access_token, [DEVICE_ID_HEADER]: creatorEnrolled.deviceId, [DEVICE_PROOF_HEADER]: creatorProof, [PROTOCOL_HEADER]: '17' },
    })).json()
    assert.equal(creatorDs.payload.knowledge?.creationPolicy?.enabled, true)
    assert.deepEqual(creatorDs.payload.knowledge?.spaces, [])
    const creatorKbToken = creatorDs.payload.credentials.DSMATRIX_KB_TOKEN

    const ssHome = join(work, 'kb-self-service-home')
    const ssKbDir = join(ssHome, KNOWLEDGE_DIRNAME)
    const ssDesiredPath = join(ssKbDir, KNOWLEDGE_DESIRED_FILE)
    mkdirSync(ssKbDir, { recursive: true })
    writeFileSync(ssDesiredPath, JSON.stringify({
      version: 1,
      spaces: [],
      creationPolicy: creatorDs.payload.knowledge.creationPolicy,
    }, null, 2) + '\n')

    const ssAttach = new KnowledgeAttachmentsStore(ssKbDir)
    const ssEngine = new KnowledgeSyncEngine(
      {
        enabled: true,
        serverUrl: base,
        credential: 'DSMATRIX_KB_TOKEN',
        knowledgeDir: ssKbDir,
        desiredFile: ssDesiredPath,
        dshHome: ssHome,
        maxFileBytes: 10 * 1024 * 1024,
      },
      async () => creatorKbToken,
      ssAttach,
    )
    ssEngine.start()
    const snap0 = ssEngine.getSnapshot()
    assert.equal(snap0.spaces.length, 0)
    assert.equal(snap0.creationPolicy?.enabled, true)

    const picker = await ssEngine.getOrgPicker()
    assert.equal(picker.crossDeptAllowed, true)
    assert.equal(picker.selfUserId, creatorUser.id, 'org picker must return selfUserId for current user')
    assert.ok(picker.users.some(u => u.id === teammateUser.id))

    const created = await ssEngine.createSpace({
      name: 'Host Self Project',
      slug: 'host-self-project',
      description: 'Created from KnowledgeSyncEngine',
      syncPolicy: 'auto',
      allowContributions: true,
      initialMembers: [{ userId: teammateUser.id, permission: 'read' }],
    })
    assert.equal(created.space.slug, 'host-self-project')
    assert.equal(created.space.description, 'Created from KnowledgeSyncEngine')
    assert.equal(created.snapshot.spaces.some(s => s.id === created.space.id), true)
    assert.equal(created.snapshot.creationPolicy?.createdCount, 1)

    // Without updating .desired-spaces.json yet, another syncNow must preserve the newly created space via serverCatalogOverlay.
    const snapStillPresent = await ssEngine.syncNow()
    assert.equal(snapStillPresent.spaces.some(s => s.id === created.space.id), true, 'unchanged desired file must not roll back newly created space')

    // Regression: unsubscribe on an optional space while serverCatalogOverlay is active and disk .desired-spaces.json still has subscribed=false must not roll back to true.
    const optSpace = await ssEngine.createSpace({
      name: 'Host Optional Overlay Space',
      slug: 'host-opt-overlay',
      syncPolicy: 'optional',
    })
    writeFileSync(ssDesiredPath, JSON.stringify({
      version: 1,
      spaces: [
        {
          id: created.space.id,
          slug: created.space.slug,
          name: created.space.name,
          spaceType: 'project',
          isManager: true,
          permission: 'maintain',
          syncPolicy: 'auto',
          subscribed: true,
        },
        {
          id: optSpace.space.id,
          slug: optSpace.space.slug,
          name: optSpace.space.name,
          spaceType: 'project',
          isManager: true,
          permission: 'maintain',
          syncPolicy: 'optional',
          subscribed: false,
        },
      ],
      creationPolicy: optSpace.snapshot.creationPolicy,
    }, null, 2) + '\n')
    const subOnSnap = await ssEngine.setSubscription(optSpace.space.id, true)
    assert.equal(subOnSnap.spaces.find(s => s.id === optSpace.space.id)?.subscribed, true)
    const overlaySnap = await ssEngine.syncNow({ forceManifest: true })
    assert.equal(overlaySnap.spaces.find(s => s.id === optSpace.space.id)?.subscribed, true)
    mkdirSync(join(ssKbDir, optSpace.space.slug), { recursive: true })
    const subOffSnap = await ssEngine.setSubscription(optSpace.space.id, false)
    assert.equal(
      subOffSnap.spaces.find(s => s.id === optSpace.space.id)?.subscribed,
      false,
      'unsubscribe must not be rolled back by stale disk subscribed=false while serverCatalogOverlay is active',
    )
    assert.equal(existsSync(join(ssKbDir, optSpace.space.slug)), false, 'unsubscribed optional space directory must be removed')
    await ssEngine.archiveSpace(optSpace.space.id)

    // Update space settings and members.
    const updated = await ssEngine.updateSpace(created.space.id, {
      name: 'Host Self Project Updated',
      description: 'Updated via sync engine',
    })
    assert.equal(updated.space.name, 'Host Self Project Updated')
    assert.equal(updated.space.description, 'Updated via sync engine')
    const updatedMembers = await ssEngine.updateSpaceMembers(created.space.id, [
      { userId: teammateUser.id, permission: 'maintain' },
    ])
    assert.equal(updatedMembers.some(m => m.id === teammateUser.id && m.spacePermission === 'maintain'), true)

    // Attach the space to a session, then archive it and verify space + attachments are cleaned up.
    mkdirSync(join(ssKbDir, created.space.slug), { recursive: true })
    await ssAttach.setForScope('session', 'sess-archive-check', [{
      spaceId: created.space.id,
      slug: created.space.slug,
      relPath: '',
      kind: 'space',
    }])
    assert.equal(ssAttach.getForScope('sess-archive-check').session.length, 1, 'session attachment must exist before archive')
    const archived = await ssEngine.archiveSpace(created.space.id)
    assert.equal(archived.ok, true)
    assert.equal(archived.snapshot.spaces.some(s => s.id === created.space.id), false)
    assert.equal(archived.snapshot.creationPolicy?.createdCount, 0)
    assert.equal(ssAttach.getForScope('sess-archive-check').session.length, 0, 'archived space must be pruned from session attachments')

    // Writing updated .desired-spaces.json clears overlay and converges cleanly.
    writeFileSync(ssDesiredPath, JSON.stringify({
      version: 1,
      spaces: [],
      creationPolicy: { ...creatorDs.payload.knowledge.creationPolicy, createdCount: 0 },
    }, null, 2) + '\n')
    const converged = await ssEngine.syncNow()
    assert.equal(converged.spaces.length, 0)
    ssEngine.dispose()
    console.log('✓ Protocol v17 knowledge-plugin Host self-service overlay refresh, update, members, archive cleanup verified')
  }

  // Protocol v17 Issue 4 regression: malformed non-JSON or missing-spaces HTTP 200 on /v1/knowledge/spaces must not deadlock syncing or wipe local spaces/attachments.
  {
    const { KnowledgeSyncEngine, KnowledgeAttachmentsStore } = await import(pathToFileURL(patrolBundleOut).href)
    let mode = 'invalid-json'
    const faultServer = createServer((req, res) => {
      if (req.url === '/v1/knowledge/spaces') {
        if (mode === 'invalid-json') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{not-valid-json')
          return
        }
        if (mode === 'missing-spaces') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (mode === 'malformed-entry') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            spaces: [{
              id: space.id,
              slug: 'specs',
              name: 'Specs',
              permission: 'read',
            }],
          }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          spaces: [{
            id: space.id,
            slug: 'specs',
            name: 'Specs',
            permission: 'read',
            syncPolicy: 'auto',
            subscribed: true,
          }],
        }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })
    await new Promise(resolveFn => faultServer.listen(0, '127.0.0.1', resolveFn))
    try {
      const faultBase = `http://127.0.0.1:${faultServer.address().port}`
      const faultHome = join(work, 'kb-fault-catalog-home')
      const faultKbDir = join(faultHome, KNOWLEDGE_DIRNAME)
      const faultDesiredPath = join(faultKbDir, KNOWLEDGE_DESIRED_FILE)
      const faultSpaceDir = join(faultKbDir, 'specs')
      mkdirSync(faultSpaceDir, { recursive: true })
      writeFileSync(join(faultSpaceDir, 'keep.md'), '# keep\n')
      writeFileSync(faultDesiredPath, JSON.stringify({
        spaces: [{ id: space.id, slug: 'specs', name: 'Specs', role: 'read', spaceType: 'department', syncPolicy: 'auto', subscribed: true }],
      }))
      const faultAttach = new KnowledgeAttachmentsStore(faultKbDir)
      await faultAttach.setForScope('session', 'sess-fault-keep', [{
        spaceId: space.id,
        slug: 'specs',
        relPath: '',
        kind: 'space',
      }])
      const faultEngine = new KnowledgeSyncEngine(
        {
          enabled: true,
          serverUrl: faultBase,
          credential: 'DSMATRIX_KB_TOKEN',
          knowledgeDir: faultKbDir,
          desiredFile: faultDesiredPath,
          dshHome: faultHome,
          maxFileBytes: 10 * 1024 * 1024,
        },
        async () => 'kb-dsmatrix-fault-test',
        faultAttach,
      )
      faultEngine.start()
      const snap1 = await faultEngine.syncNow({ forceManifest: true })
      assert.equal(snap1.syncing, false, 'malformed JSON response must not leave syncing=true deadlocked')
      assert.equal(snap1.spaces.some(s => s.id === space.id), true)
      assert.equal(existsSync(join(faultSpaceDir, 'keep.md')), true)
      assert.equal(faultAttach.getForScope('sess-fault-keep').session.length, 1)

      mode = 'missing-spaces'
      const snap2 = await faultEngine.syncNow({ forceManifest: true })
      assert.equal(snap2.syncing, false, 'missing spaces array must not leave syncing=true deadlocked')
      assert.equal(snap2.spaces.some(s => s.id === space.id), true, 'missing spaces array must not wipe existing spaces')
      assert.equal(existsSync(join(faultSpaceDir, 'keep.md')), true, 'missing spaces array must not delete local space directory')
      assert.equal(faultAttach.getForScope('sess-fault-keep').session.length, 1, 'missing spaces array must not prune session attachments')

      // Issue 22: malformed space entry missing syncPolicy/subscribed must be rejected without wiping local files.
      mode = 'malformed-entry'
      const snapMalformed = await faultEngine.syncNow({ forceManifest: true })
      assert.equal(snapMalformed.syncing, false)
      const malformedSpaceState = snapMalformed.spaces.find(s => s.id === space.id)
      assert.ok(malformedSpaceState !== undefined, 'Issue 22: malformed entry must keep previous space list')
      assert.equal(malformedSpaceState.status, 'error', 'Issue 22: malformed entry must mark space state as error')
      assert.ok(typeof malformedSpaceState.lastError === 'string' && malformedSpaceState.lastError.length > 0, 'Issue 22: malformed entry must record sync lastError')
      assert.equal(existsSync(join(faultSpaceDir, 'keep.md')), true, 'Issue 22: malformed entry must not delete local files')
      assert.equal(faultAttach.getForScope('sess-fault-keep').session.length, 1, 'Issue 22: malformed entry must not prune attachments')

      mode = 'ok'
      const snap3 = await faultEngine.syncNow({ forceManifest: true })
      assert.equal(snap3.syncing, false)
      assert.equal(snap3.spaces.some(s => s.id === space.id), true)
      faultEngine.dispose()
      console.log('✓ knowledge-plugin refreshCatalogFromServer handles malformed JSON and missing spaces without deadlock or wipe')
    } finally {
      await new Promise(resolveFn => faultServer.close(resolveFn))
    }
  }

  // Regression: dirty manifest with same-path file + empty folder must isolate error to that space (no stuck syncing, subsequent spaces still sync),
  // full sync must clean removed nested empty folders before materializing files, and listSpaceTree + cross-space moveDocument/renameFolder must work end-to-end.
  {
    const { KnowledgeSyncEngine, KnowledgeAttachmentsStore } = await import(pathToFileURL(patrolBundleOut).href)
    const { createHash } = await import('node:crypto')
    const blobContent = Buffer.from('{"ok":true}\n', 'utf8')
    const blobSha = createHash('sha256').update(blobContent).digest('hex')
    let nestedDirReplaced = false
    const moveCalls = []
    const dirtyServer = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/v1/knowledge/spaces') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          spaces: [
            { id: 'kbs_dirty', slug: 'dirty-space', name: 'Dirty', permission: 'maintain', syncPolicy: 'auto', subscribed: true, manifestRevision: 2, manifestHash: 'h-dirty-2' },
            { id: 'kbs_clean', slug: 'clean-space', name: 'Clean', permission: 'maintain', syncPolicy: 'auto', subscribed: true, manifestRevision: nestedDirReplaced ? 3 : 2, manifestHash: nestedDirReplaced ? 'h-clean-3' : 'h-clean-2' },
          ],
        }))
        return
      }
      if (url.pathname === '/v1/knowledge/spaces/kbs_dirty/changes' || url.pathname === '/v1/knowledge/spaces/kbs_dirty/manifest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          spaceId: 'kbs_dirty',
          slug: 'dirty-space',
          manifestRevision: 2,
          manifestHash: 'h-dirty-2',
          incremental: false,
          nextCursor: null,
          hasMore: false,
          deletedDocumentIds: [],
          folders: ['collide/sub'],
          documents: [{
            id: 'kbd_dirty_1',
            relPath: 'collide',
            title: 'collide',
            mimeType: 'application/json',
            sha256: blobSha,
            sizeBytes: blobContent.byteLength,
            version: 1,
            tags: [],
            updatedAt: '2026-12-29T00:00:00Z',
          }],
        }))
        return
      }
      if (url.pathname === '/v1/knowledge/spaces/kbs_clean/changes' || url.pathname === '/v1/knowledge/spaces/kbs_clean/manifest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          spaceId: 'kbs_clean',
          slug: 'clean-space',
          manifestRevision: nestedDirReplaced ? 3 : 2,
          manifestHash: nestedDirReplaced ? 'h-clean-3' : 'h-clean-2',
          incremental: false,
          nextCursor: null,
          hasMore: false,
          deletedDocumentIds: [],
          folders: nestedDirReplaced ? ['keep-folder'] : ['old-dir/nested', 'keep-folder'],
          documents: nestedDirReplaced
            ? [
                { id: 'kbd_clean_1', relPath: 'ok.md', title: 'ok.md', mimeType: 'text/markdown', sha256: blobSha, sizeBytes: blobContent.byteLength, version: 1, tags: [], updatedAt: '2026-12-29T00:00:00Z' },
                { id: 'kbd_clean_2', relPath: 'old-dir', title: 'old-dir', mimeType: 'text/plain', sha256: blobSha, sizeBytes: blobContent.byteLength, version: 1, tags: [], updatedAt: '2026-12-29T00:00:00Z' },
              ]
            : [
                { id: 'kbd_clean_1', relPath: 'ok.md', title: 'ok.md', mimeType: 'text/markdown', sha256: blobSha, sizeBytes: blobContent.byteLength, version: 1, tags: [], updatedAt: '2026-12-29T00:00:00Z' },
              ],
        }))
        return
      }
      if (url.pathname === `/v1/knowledge/blobs/${blobSha}`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(blobContent.byteLength) })
        res.end(blobContent)
        return
      }
      if (req.method === 'PATCH' && url.pathname === '/v1/knowledge/spaces/kbs_clean/documents/kbd_clean_1') {
        const chunks = []
        req.on('data', c => chunks.push(c))
        req.on('end', () => {
          moveCalls.push({ kind: 'doc', body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/knowledge/spaces/kbs_clean/folders/rename') {
        const chunks = []
        req.on('data', c => chunks.push(c))
        req.on('end', () => {
          moveCalls.push({ kind: 'folder', body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ fromPrefix: 'keep-folder', toPrefix: 'moved-folder', targetSpaceId: 'kbs_dirty', movedDocuments: 0 }))
        })
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })
    await new Promise(resolveFn => dirtyServer.listen(0, '127.0.0.1', resolveFn))
    let dirtyEngine
    let odEngine
    try {
      const dirtyBase = `http://127.0.0.1:${dirtyServer.address().port}`
      const dirtyHome = join(work, 'kb-dirty-isolation-home')
      const dirtyKbDir = join(dirtyHome, KNOWLEDGE_DIRNAME)
      const dirtyDesiredPath = join(dirtyKbDir, KNOWLEDGE_DESIRED_FILE)
      mkdirSync(dirtyKbDir, { recursive: true })
      writeFileSync(dirtyDesiredPath, JSON.stringify({
        spaces: [
          { id: 'kbs_dirty', slug: 'dirty-space', name: 'Dirty', permission: 'maintain', syncPolicy: 'auto', subscribed: true },
          { id: 'kbs_clean', slug: 'clean-space', name: 'Clean', permission: 'maintain', syncPolicy: 'auto', subscribed: true },
        ],
      }))
      const dirtyAttach = new KnowledgeAttachmentsStore(dirtyKbDir)
      dirtyEngine = new KnowledgeSyncEngine(
        {
          enabled: true,
          serverUrl: dirtyBase,
          credential: 'DSMATRIX_KB_TOKEN',
          knowledgeDir: dirtyKbDir,
          desiredFile: dirtyDesiredPath,
          dshHome: dirtyHome,
          maxFileBytes: 10 * 1024 * 1024,
        },
        async () => 'kb-dsmatrix-dirty-test',
        dirtyAttach,
      )
      dirtyEngine.start()
      const snapA = await dirtyEngine.syncNow({ forceManifest: true })
      assert.equal(snapA.syncing, false)
      const dirtyState = snapA.spaces.find(s => s.id === 'kbs_dirty')
      const cleanState = snapA.spaces.find(s => s.id === 'kbs_clean')
      assert.equal(dirtyState?.status, 'error', 'conflicting file+folder manifest must mark dirty space as error instead of stuck syncing')
      assert.ok(typeof dirtyState?.lastError === 'string' && dirtyState.lastError.includes('not a directory'), 'dirty space must surface parent-not-directory lastError')
      assert.equal(cleanState?.status, 'synced', 'subsequent healthy space must still sync even when an earlier space has folder collision')
      assert.equal(existsSync(join(dirtyKbDir, 'clean-space', 'ok.md')), true)
      assert.equal(existsSync(join(dirtyKbDir, 'clean-space', 'old-dir', 'nested')), true)

      // Full sync replacing nested empty folder tree `old-dir/nested` with file `old-dir` must succeed in one pass
      nestedDirReplaced = true
      const snapB = await dirtyEngine.syncNow({ forceManifest: true })
      const cleanAfterReplace = snapB.spaces.find(s => s.id === 'kbs_clean')
      assert.equal(cleanAfterReplace?.status, 'synced', 'full sync must clean removed nested empty folders before materializing file at same path')
      assert.equal(existsSync(join(dirtyKbDir, 'clean-space', 'old-dir')), true)

      // listSpaceTree returns documents + explicit folders, and moveDocument/renameFolder forward targetSpaceId
      const tree = await dirtyEngine.listSpaceTree('kbs_clean')
      assert.equal(tree.documents.some(d => d.relPath === 'ok.md'), true)
      assert.deepEqual(tree.folders, ['keep-folder'])
      await dirtyEngine.moveDocument('kbs_clean', 'kbd_clean_1', 'dest/ok.md', 'kbs_dirty')
      await dirtyEngine.renameFolder('kbs_clean', 'keep-folder', 'moved-folder', 'kbs_dirty')
      assert.deepEqual(moveCalls, [
        { kind: 'doc', body: { relPath: 'dest/ok.md', targetSpaceId: 'kbs_dirty' } },
        { kind: 'folder', body: { fromPrefix: 'keep-folder', toPrefix: 'moved-folder', targetSpaceId: 'kbs_dirty' } },
      ])

      // Verify onDemandOnly write invalidates onDemandManifestCache and .on-demand/<spaceId> immediately
      const odHome = join(work, 'kb-ondemand-invalidate-home')
      const odKbDir = join(odHome, KNOWLEDGE_DIRNAME)
      const odDesiredPath = join(odKbDir, KNOWLEDGE_DESIRED_FILE)
      mkdirSync(join(odKbDir, '.on-demand', 'kbs_clean'), { recursive: true })
      writeFileSync(join(odKbDir, '.on-demand', 'kbs_clean', 'stale.txt'), 'stale')
      writeFileSync(odDesiredPath, JSON.stringify({
        spaces: [{ id: 'kbs_clean', slug: 'clean-space', name: 'Clean', permission: 'maintain', syncPolicy: 'auto', subscribed: true }],
      }))
      odEngine = new KnowledgeSyncEngine(
        {
          enabled: true,
          onDemandOnly: true,
          serverUrl: dirtyBase,
          credential: 'DSMATRIX_KB_TOKEN',
          knowledgeDir: odKbDir,
          desiredFile: odDesiredPath,
          dshHome: odHome,
          maxFileBytes: 10 * 1024 * 1024,
        },
        async () => 'kb-dsmatrix-dirty-test',
        new KnowledgeAttachmentsStore(odKbDir),
      )
      odEngine.start()
      await odEngine.moveDocument('kbs_clean', 'kbd_clean_1', 'dest/ok2.md', undefined)
      assert.equal(existsSync(join(odKbDir, '.on-demand', 'kbs_clean', 'stale.txt')), false, 'onDemandOnly moveDocument must immediately purge .on-demand/<spaceId> cache')

      console.log('✓ knowledge-plugin sync error isolation (nested folder collision), full-sync empty-dir cleanup, listSpaceTree, cross-space move RPC, and onDemand cache invalidation verified')
    } finally {
      odEngine?.dispose()
      dirtyEngine?.dispose()
      dirtyServer.closeAllConnections?.()
      await new Promise(resolveFn => dirtyServer.close(resolveFn))
    }
  }

  // Review Issues 24 & 25: multi-instance attachment lock exclusivity and temporary local missing preservation
  {
    const { rename: fsRename } = await import('node:fs/promises')
    const attachDir = join(work, 'kb-attach-concurrency')
    mkdirSync(join(attachDir, 'alpha-space'), { recursive: true })
    writeFileSync(join(attachDir, 'alpha-space', 'doc.md'), '# hello')
    const storeA = new KnowledgeAttachmentsStore(attachDir)
    const storeB = new KnowledgeAttachmentsStore(attachDir)
    try {
      const refAlpha = { spaceId: 'kbs_alpha', slug: 'alpha-space', relPath: 'doc.md', kind: 'file' }
      await Promise.all([
        storeA.setForScope('session', 's1', [refAlpha]),
        storeB.setForScope('session', 's2', [refAlpha]),
      ])
      await storeA.setForScope('session', 's3', [refAlpha])
      const persisted = JSON.parse(readFileSync(join(attachDir, '.attachments.json'), 'utf8'))
      assert.deepEqual(Object.keys(persisted.bySession).sort(), ['s1', 's2', 's3'], 'Issue 24: concurrent + interleaved multi-instance writes must preserve all 3 sessions')
      assert.equal(storeA.getForScope('s2').session.length, 1)
      assert.equal(storeB.getForScope('s3').session.length, 1)

      // Issue 25: temporarily moving local directory away must NOT permanently prune attachments while space remains authorized
      const movedAway = join(work, 'kb-attach-moved-away')
      await fsRename(join(attachDir, 'alpha-space'), movedAway)
      await storeA.pruneRemovedSpaces(new Set(['kbs_alpha']))
      assert.equal(storeA.getForScope('s1').session.length, 0, 'Issue 25: missing local copy is hidden on read')
      const persistedWhileMissing = JSON.parse(readFileSync(join(attachDir, '.attachments.json'), 'utf8'))
      assert.equal(persistedWhileMissing.bySession.s1?.length, 1, 'Issue 25: authorized attachment stays persisted while local copy is temporarily absent')

      await fsRename(movedAway, join(attachDir, 'alpha-space'))
      assert.equal(storeA.getForScope('s1').session.length, 1, 'Issue 25: restoring local directory automatically restores visible attachment')

      // Authoritative revocation DOES permanently remove attachment
      await storeA.pruneRemovedSpaces(new Set())
      const persistedAfterRevoke = JSON.parse(readFileSync(join(attachDir, '.attachments.json'), 'utf8'))
      assert.equal(Object.keys(persistedAfterRevoke.bySession).length, 0, 'Issue 25: revoking space permanently prunes attachment')

      // Blind #20: corrupt .attachments.json must throw on mutate instead of silently overwriting with empty doc
      writeFileSync(join(attachDir, '.attachments.json'), '{broken-json', 'utf8')
      await assert.rejects(
        () => storeA.setForScope('session', 's_corrupt_test', [refAlpha]),
        'Blind #20: mutate() must refuse to overwrite corrupt .attachments.json',
      )
      assert.equal(readFileSync(join(attachDir, '.attachments.json'), 'utf8'), '{broken-json', 'Blind #20: corrupt .attachments.json content must remain intact on failed mutate')

      // Blind #10: dead-PID stale .attachments.json.lock is reclaimed safely
      writeFileSync(join(attachDir, '.attachments.json'), JSON.stringify({ version: 1, byWorkspace: {}, bySession: {} }), 'utf8')
      writeFileSync(join(attachDir, '.attachments.json.lock'), JSON.stringify({ pid: 99999999, token: 'dead', acquiredAt: Date.now() }), 'utf8')
      await storeA.setForScope('session', 's_reclaim', [refAlpha])
      assert.equal(storeA.getForScope('s_reclaim').session.length, 1, 'Blind #10: dead-PID lock must be reclaimed and write must succeed')

      console.log('✓ Review Issues 24 & 25 & blind-review regressions (#10, #20) verified')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  }
}
