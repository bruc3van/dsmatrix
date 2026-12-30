import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { work, pgUrl, tenantId, secret } from './harness.mjs'

export async function runSubtreeAndStoragePhase(_ctx) {
  {
    const { collectDepartmentSubtreeIds } = await import('../../../apps/server/src/knowledge-store.ts')
    const depts = [{ id: 'dept_root', parent_id: null }]
    for (let i = 1; i <= 10_000; i += 1) {
      depts.push({ id: `dept_${i}`, parent_id: i === 1 ? 'dept_root' : `dept_${Math.floor(i / 2)}` })
    }
    depts.push({ id: 'dept_other', parent_id: null }, { id: 'dept_other_child', parent_id: 'dept_other' })
    const t0 = performance.now()
    const subtree = collectDepartmentSubtreeIds(depts, 'dept_root')
    const elapsedMs = performance.now() - t0
    assert.equal(subtree.size, 10_001, 'Issue 23: collectDepartmentSubtreeIds must collect entire 10,001-node subtree')
    assert.equal(subtree.has('dept_other'), false)
    assert.equal(subtree.has('dept_other_child'), false)
    assert.ok(elapsedMs < 200, `Issue 23: 10k department subtree traversal must be O(D) (<200ms), got ${elapsedMs.toFixed(2)}ms`)
  }

  // 4. Static deployment config assertions for persistent storage defaults.
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
  const dockerfile = readFileSync(join(repoRoot, 'apps/server/Dockerfile'), 'utf8')
  const composeYml = readFileSync(join(repoRoot, 'deploy/docker-compose.yml'), 'utf8')
  assert.match(dockerfile, /DSMATRIX_RUNTIME_PACKS_DIR=\/data\/runtime-packs/, 'Dockerfile must set DSMATRIX_RUNTIME_PACKS_DIR')
  assert.match(dockerfile, /DSMATRIX_CLIENT_RELEASES_DIR=\/data\/client-releases/, 'Dockerfile must set DSMATRIX_CLIENT_RELEASES_DIR')
  assert.match(dockerfile, /DSMATRIX_KNOWLEDGE_DIR=\/data\/knowledge-blobs/, 'Dockerfile must set DSMATRIX_KNOWLEDGE_DIR')
  assert.match(composeYml, /DSMATRIX_KNOWLEDGE_DIR:\s*\/data\/knowledge-blobs/, 'docker-compose.yml must set DSMATRIX_KNOWLEDGE_DIR')

  // 4. Unwritable knowledge storage directory surfaces kb_storage_unwritable (POSIX non-root only).
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const readonlyDir = join(work, 'readonly-blobs')
    mkdirSync(readonlyDir, { recursive: true, mode: 0o700 })
    chmodSync(readonlyDir, 0o500)
    const roTenant = `${tenantId}-ro`
    const roDbUrl = pgUrl || ('sqlite:' + join(work, 'readonly.sqlite'))
    const roCfg = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: secret,
      DATABASE_URL: roDbUrl,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: roTenant,
      DSMATRIX_TENANT_NAME: 'KB Readonly Test',
      DSMATRIX_GATEWAY: 'none',
      DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-ro',
      DSMATRIX_KNOWLEDGE_DIR: readonlyDir,
    })
    const roDb = await openDb(roDbUrl)
    const roApp = await createApp({ config: roCfg, db: roDb })
    try {
      const roBase = await roApp.listen()
      roCfg.publicUrl = roBase
      const roLogin = await fetch(roBase + '/admin/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'boot-kb-ro' }),
      })
      const roCookie = roLogin.headers.get('set-cookie').split(';')[0]
      const spaceRes = await fetch(roBase + '/admin/api/kb/spaces', {
        method: 'POST',
        headers: { cookie: roCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Readonly', slug: 'readonly-kb', syncPolicy: 'auto' }),
      })
      assert.equal(spaceRes.status, 201)
      const roSpace = await spaceRes.json()
      const failRes = await fetch(roBase + `/admin/api/kb/spaces/${roSpace.id}/documents?batchCommit=0`, {
        method: 'POST',
        headers: {
          cookie: roCookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('test.pdf'),
          'X-KB-Title': encodeURIComponent('test.pdf'),
        },
        body: Buffer.from('%PDF-1.4\n%%EOF\n'),
      })
      assert.equal(failRes.status, 500)
      const failBody = await failRes.json()
      assert.equal(failBody.error, 'kb_storage_unwritable')
    } finally {
      await roApp.close()
      chmodSync(readonlyDir, 0o700)
    }
  }
}
