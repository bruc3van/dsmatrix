import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { createSealer, sha256 } from '../../../apps/server/src/crypto.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { createKnowledgeStore } from '../../../apps/server/src/knowledge-store.ts'
import { SERVER_SECRET } from './harness.mjs'

export function registerReviewRc14WebPlatformTests() {
  test('Review rc.14 regressions (01, 05, 08, 17, 18, 23): volume retention, 404 fail-closed, exited docker reconcile, workspace paging, device session filter & turnCount authority', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-rc14-web-'))
    const secret = SERVER_SECRET
    const boot = randomBytes(24).toString('hex')
    let orchMode = 'ok'
    let runtimes = []
    let volumes = []
    const deleteCalls = []
    const orchStub = createServer((req, res) => {
      req.resume()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'DELETE') deleteCalls.push(url.pathname + url.search)
      if (orchMode === 'missing') {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('No matching route')
        return
      }
      if (orchMode === 'route_404') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'route_not_found' }))
        return
      }
      const statusMatch = /^\/v1\/workspaces\/([^/]+)\/status$/u.exec(url.pathname)
      if (req.method === 'GET' && statusMatch !== null) {
        const wsId = decodeURIComponent(statusMatch[1] ?? '')
        const found = runtimes.find((r) => r.workspaceId === wsId)
        if (found === undefined) {
          res.writeHead(404, { 'content-type': 'application/json', 'x-dsmatrix-orchestrator': '1' })
          res.end(JSON.stringify({ error: 'workspace_not_found' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(found))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.method === 'GET' && url.pathname === '/v1/workspaces') {
        res.end(JSON.stringify({ workspaces: runtimes }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/volumes') {
        res.end(JSON.stringify({ volumes }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise((ok, fail) => orchStub.once('error', fail).listen(0, '127.0.0.1', ok))
    const orchUrl = `http://127.0.0.1:${String(orchStub.address().port)}`
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'web.sqlite')}`
    const tenantId = `rc14-web-${randomBytes(4).toString('hex')}`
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
        DSMATRIX_BOOTSTRAP_TOKEN: boot,
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: orchUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: secret,
        DSMATRIX_VIRTUAL_DESKTOP_IMAGE: 'dsmatrix-vd:test',
        DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb'),
        DSMATRIX_ARTIFACTS_DIR: join(work, 'art'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'rel'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'pack'),
      })
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const loginRes = await fetch(base + '/admin/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: boot }),
      })
      assert.equal(loginRes.status, 200)
      const cookie = loginRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')

      const user = await app.store.createUser({ name: 'alice', role: 'admin' })
      const now = Date.now()
      const limits = { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 }
      const ws = await app.webWorkspaceStore.getOrCreateWorkspace(user.id, limits, now - 400_000)

      // Issue 08: Docker exited container listed as sleeping must reconcile DB running -> sleeping.
      await app.webWorkspaceStore.updateWorkspace(ws.id, {
        status: 'running',
        internalEndpoint: 'http://127.0.0.1:1',
        startedAt: now - 300_000,
      }, now - 300_000)
      runtimes = [{ workspaceId: ws.id, tenantId, status: 'sleeping', volumeRef: ws.volume_ref, createdAt: now - 300_000 }]
      const rec08 = await app.reconcileWorkspacesNow(now)
      assert.equal(rec08.syncedToSleeping, 1, 'Issue 08: exited Docker runtime listed as sleeping must sync DB to sleeping')
      assert.equal((await app.webWorkspaceStore.getWorkspace(ws.id))?.status, 'sleeping')

      // Issue 05: plain-text 404 or route_not_found must fail closed on reconcile and delete without dropping DB row.
      await app.webWorkspaceStore.updateWorkspace(ws.id, {
        status: 'running',
        internalEndpoint: 'http://127.0.0.1:1',
        startedAt: now - 300_000,
      }, now - 300_000)
      orchMode = 'missing'
      await assert.rejects(() => app.reconcileWorkspacesNow(now), /404/u, 'Issue 05: 404 route failure must abort reconcile')
      assert.equal((await app.webWorkspaceStore.getWorkspace(ws.id))?.status, 'running', 'Issue 05: reconcile 404 must not flip running workspace to sleeping')
      const badDel = await fetch(`${base}/admin/api/workspaces/${encodeURIComponent(ws.id)}?removeVolume=1`, {
        method: 'DELETE',
        headers: { cookie },
      })
      assert.ok(badDel.status >= 500, `Issue 05: DELETE must fail on orchestrator 404, got ${badDel.status}`)
      assert.ok(await app.webWorkspaceStore.getWorkspace(ws.id), 'Issue 05: failed DELETE must keep workspace DB row')

      orchMode = 'route_404'
      await assert.rejects(() => app.reconcileWorkspacesNow(now), /route_not_found/u, 'Issue 05: route_not_found JSON 404 must fail closed')
      orchMode = 'ok'

      // Issue 01: removeVolume=0 must persist retained state so old volume is never purged by orphan GC.
      volumes = [
        { workspaceId: ws.id, volumeRef: ws.volume_ref, tenantId, createdAt: now - 48 * 3_600_000 },
        { workspaceId: 'ws_real_orphan', volumeRef: 'dsmatrix-workspace-real-orphan', tenantId, createdAt: now - 48 * 3_600_000 },
      ]
      runtimes = []
      const keepDel = await fetch(`${base}/admin/api/workspaces/${encodeURIComponent(ws.id)}?removeVolume=0`, {
        method: 'DELETE',
        headers: { cookie },
      })
      assert.equal(keepDel.status, 200)
      const gc1 = await app.runWorkspaceRetentionNow(now + 10_000)
      assert.equal(gc1.purgedOrphanVolumes, 0, 'Issue 01: retained volume must not be purged and newly observed orphan starts grace from observation time')
      const gc2 = await app.runWorkspaceRetentionNow(now + 10_000 + 25 * 3_600_000)
      assert.equal(gc2.purgedOrphanVolumes, 1, 'Issue 01: true orphan volume past observation grace must be purged')
      assert.equal(deleteCalls.some((c) => c.includes(ws.volume_ref) && c.startsWith('/v1/volumes/')), false, 'Issue 01: retained volume must never receive DELETE /v1/volumes')
      assert.equal(deleteCalls.some((c) => c.includes('dsmatrix-workspace-real-orphan') && c.startsWith('/v1/volumes/')), true)

      // Issue 17: 101 workspaces paginate deterministically with total and hasMore even on equal updated_at.
      for (let i = 0; i < 101; i += 1) {
        const u = await app.store.createUser({ name: `member-${String(i)}`, role: 'member' })
        const wRow = await app.webWorkspaceStore.getOrCreateWorkspace(u.id, limits, now)
        await app.webWorkspaceStore.updateWorkspace(wRow.id, { status: 'sleeping' }, now)
      }
      const p1 = await (await fetch(`${base}/admin/api/workspaces?status=sleeping&limit=100&offset=0`, { headers: { cookie } })).json()
      const p2 = await (await fetch(`${base}/admin/api/workspaces?status=sleeping&limit=100&offset=100`, { headers: { cookie } })).json()
      assert.equal(p1.total, 101)
      assert.equal(p1.workspaces.length, 100)
      assert.equal(p1.hasMore, true)
      assert.equal(p2.workspaces.length, 1)
      assert.equal(p2.hasMore, false)
      const combinedIds = new Set([...p1.workspaces.map((r) => r.id), ...p2.workspaces.map((r) => r.id)])
      assert.equal(combinedIds.size, 101, 'Issue 17: pages must be disjoint and cover all 101 rows')

      // Issue 18 & 23: device-filtered session catalog avoids global truncation & turnCount respects device authority.
      const prof = await app.store.createProfile({
        name: 'rc14-prof',
        spec: {
          models: {
            providers: { gw: { api: 'openai-completions', baseURL: 'http://127.0.0.1/llm/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'm1' }] } },
            default: { provider: 'gw', model: 'm1' },
          },
          workspace: {
            defaultKind: 'web',
            allowedKinds: ['web', 'virtual_desktop'],
            autoEscalateMode: 'enabled',
          },
        },
      }, user.id)
      await app.store.bind({ profileId: prof.id, targetType: 'user', targetId: user.id }, user.id)
      for (const devId of ['dev_rc14_a', 'dev_rc14_b']) {
        await db.run(
          "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, 'pk', 'linux', 'x64', $1, 'desktop', 1, 'active', $4, $4)",
          [devId, tenantId, user.id, now],
        )
      }
      const run23 = await app.automationStore.createMemberRun({
        userId: user.id,
        triggeredBy: user.id,
        targetDeviceId: 'dev_rc14_a',
        prompt: 'turn check',
        now,
      })
      const lease23 = await app.automationStore.pollNextDeviceRun('dev_rc14_a', user.id)
      assert.ok(lease23 !== null)
      await app.webWorkspaceStore.upsertSessionCatalog(user.id, 'dev_rc14_a', [
        { dshSessionId: 'sess_a_1', title: 'Device A', turnCount: 1, updatedAt: now + 100, revision: 1 },
      ])
      await app.automationStore.completeRun(run23.id, { kind: 'device', id: 'dev_rc14_a' }, lease23.leaseToken, {
        exitCode: 0,
        exitSignal: null,
        timedOut: false,
        cancelled: false,
        dshSessionId: 'sess_a_1',
      })
      await app.webWorkspaceStore.upsertSessionCatalog(user.id, 'dev_rc14_a', [
        { dshSessionId: 'sess_a_1', title: 'Device A', turnCount: 1, updatedAt: now + 200, revision: 2 },
      ])
      const catA1 = await app.webWorkspaceStore.listSessionCatalog(user.id, { deviceId: 'dev_rc14_a' })
      assert.equal(catA1[0]?.turnCount, 1, 'Issue 23: same turn synced then completed must keep turnCount=1')

      await app.webWorkspaceStore.upsertSessionCatalog(
        user.id,
        'dev_rc14_b',
        Array.from({ length: 60 }, (_, idx) => ({
          dshSessionId: `sess_b_${String(idx)}`,
          title: `B ${String(idx)}`,
          turnCount: 1,
          updatedAt: now + 5_000 + idx,
          revision: 1,
        })),
      )
      const scopedA = await app.webWorkspaceStore.listSessionCatalog(user.id, { deviceId: 'dev_rc14_a', limit: 50 })
      assert.equal(scopedA.length, 1, 'Issue 18: device-scoped query must return device A history despite 60 newer device B sessions')
      assert.equal(scopedA[0]?.dshSessionId, 'sess_a_1')

      // Blind-review Issue 3: escalation_resume child run must inherit archive_kb_space_id, archive_kb_prefix, and queue_entered_at.
      const escUser = await app.store.createUser({ name: 'esc-human', role: 'admin' })
      const escSvc = await app.store.createServiceAccount({ name: 'esc-svc', ownerUserId: escUser.id })
      await app.store.bind({ profileId: prof.id, targetType: 'user', targetId: escUser.id }, user.id)
      const escKb = createKnowledgeStore(app.store, config, createSealer(config.secret))
      const escSpace = await escKb.createSpace({ name: '升级归档库', slug: 'rc14-esc-arch' }, user.id, { autoGrantManagerUserId: user.id })
      const escKeys = generateKeyPairSync('ed25519')
      const escPubB64 = escKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      const escDeviceId = 'dev_esc_rc14'
      const escAccessToken = 'tok_esc_' + randomBytes(12).toString('hex')
      await db.run(
        "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, 'linux', 'x64', 'esc-ws', 'web_managed', 1, 'active', $5, $5)",
        [escDeviceId, tenantId, escUser.id, escPubB64, now],
      )
      await db.run(
        "INSERT INTO sessions (id, tenant_id, user_id, kind, refresh_hash, created_at, expires_at, revoked) VALUES ('sess_esc_auth', $1, $2, 'client', NULL, $3, $4, 0)",
        [tenantId, escUser.id, now, now + 3_600_000],
      )
      await db.run(
        "INSERT INTO access_tokens (token_hash, tenant_id, session_id, user_id, expires_at) VALUES ($1, $2, 'sess_esc_auth', $3, $4)",
        [sha256(escAccessToken), tenantId, escUser.id, now + 3_600_000],
      )
      const escWs = await app.webWorkspaceStore.getOrCreateWorkspace(escUser.id, limits, now)
      await app.webWorkspaceStore.updateWorkspace(escWs.id, { deviceId: escDeviceId, status: 'running', internalEndpoint: 'http://127.0.0.1:1', startedAt: now }, now)
      const escJob = await app.automationStore.saveJob(undefined, {
        name: 'esc-archive-job',
        ownerUserId: escSvc.id,
        prompt: 'run with escalation',
        scheduleKind: 'daily',
        scheduleExpr: '12:00',
        timeZone: 'UTC',
        archiveKbSpaceId: escSpace.id,
        archiveKbPrefix: 'reports/vd',
      }, user.id, user)
      const parentRun = await app.automationStore.enqueueRunForJob(escJob, 'manual', escUser.id, now)
      await db.run('UPDATE task_runs SET user_id = $1, device_id = $2 WHERE tenant_id = $3 AND id = $4', [escUser.id, escDeviceId, tenantId, parentRun.id])
      const escLease = await app.automationStore.pollNextDeviceRun(escDeviceId, escUser.id)
      assert.equal(escLease?.runId, parentRun.id)
      const escBody = JSON.stringify({
        targetKind: 'virtual_desktop',
        sessionId: 'sess_esc_rc14',
        reason: 'Need browser GUI',
        currentRunId: parentRun.id,
      })
      const escRes = await fetch(base + API.workspaceEscalate, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${escAccessToken}`,
          'content-type': 'application/json',
          [DEVICE_ID_HEADER]: escDeviceId,
          [DEVICE_PROOF_HEADER]: createDeviceProof(escKeys.privateKey, 'POST', API.workspaceEscalate, Date.now(), escBody),
        },
        body: escBody,
      })
      assert.equal(escRes.status, 202, 'Blind-review #3: escalation request must be accepted (202)')
      const escJson = await escRes.json()
      const childRun = await app.automationStore.getRun(escJson.resumeRunId)
      assert.equal(childRun?.archive_kb_space_id, escSpace.id, 'Blind-review #3: escalation_resume child run must inherit archive_kb_space_id')
      assert.equal(childRun?.archive_kb_prefix, 'reports/vd', 'Blind-review #3: escalation_resume child run must inherit archive_kb_prefix')
      assert.ok(childRun?.queue_entered_at !== null && childRun?.queue_entered_at !== undefined, 'Blind-review #3: escalation_resume child run must record queue_entered_at')

      console.log('✓ Review rc.14 web-platform regressions (01, 05, 08, 17, 18, 23 + blind-review #3) verified')
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      orchStub.closeAllConnections?.()
      await new Promise((ok) => orchStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
