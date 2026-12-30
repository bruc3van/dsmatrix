import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { API, PROTOCOL_HEADER } from '@dsmatrix/protocol'
import { build } from 'esbuild'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { applyDesiredState, KNOWLEDGE_DESIRED_FILE, KNOWLEDGE_DIRNAME, KNOWLEDGE_PLUGIN_ID, LOCKED_OVERLAY_FILENAME } from '../../../src/pro/enterprise/reconcile.ts'
import { Context as CordisContext } from '../../../upstream/deepseek-harness/vendor/cordis/lib/index.js'
import { TypertRegistry } from '../../../upstream/deepseek-harness/packages/typert/registry/lib/index.js'
import TypertGatewayService from '../../../upstream/deepseek-harness/packages/api/gateway/lib/index.js'
import * as TypertRegistryClient from '../../../upstream/deepseek-harness/packages/typert/registry/lib/client.node.js'
import * as GatewayClient from '../../../upstream/deepseek-harness/packages/api/gateway/lib/client.node.js'
import { assertObjectJsonSchema, assertSupportedJsonSchema } from '../../../upstream/deepseek-harness/packages/core/tools/lib/index.js'
import { root, pluginDir, work } from './harness.mjs'

export async function runSyncCorePhase(ctx) {
  const { clientSource } = ctx
  const cfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'p'.repeat(40),
    DATABASE_URL: 'sqlite:' + join(work, 'server.sqlite'),
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: 'kb-plugin-test',
    DSMATRIX_TENANT_NAME: 'KB Plugin Test',
    DSMATRIX_GATEWAY: 'none',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-plugin',
    DSMATRIX_DEV_LOGIN: '1',
    DSMATRIX_KNOWLEDGE_DIR: join(work, 'blobs'),
  })
  const db = await openDb(cfg.databaseUrl)
  ctx.db = db
  const app = await createApp({ config: cfg, db })
  ctx.app = app
  const base = await app.listen()
  cfg.publicUrl = base
  const login = await fetch(base + '/admin/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'boot-kb-plugin' }) })
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const adminCall = async (method, path, body, extraHeaders = {}) => {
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

  const alice = (await adminCall('POST', '/admin/api/users', { name: 'Alice', email: 'alice@plugin.test', role: 'member' })).body
  const space = (await adminCall('POST', '/admin/api/kb/spaces', { name: '规范库', slug: 'specs', syncPolicy: 'auto' })).body
  await adminCall('PUT', `/admin/api/kb/spaces/${space.id}/permissions`, {
    permissions: [{ targetType: 'user', targetId: alice.id, permission: 'maintain' }],
  })
  const docContent = Buffer.from('# Spec\nValue with ${VAR} and {{TOKEN}} literally.\n')
  await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, docContent, {
    'X-KB-Rel-Path': encodeURIComponent('guide/readme.md'),
  })

  // Enroll device to get real kb-dsmatrix-* token
  const { generateKeyPairSync } = await import('node:crypto')
  const { createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, pkceChallenge } = await import('@dsmatrix/protocol')
  const verifier = 'w'.repeat(48)
  const start = await fetch(base + `${API.authorize}?response_type=code&client_id=dsmatrix&redirect_uri=${encodeURIComponent('http://127.0.0.1:43211/callback')}&state=st1&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256`, { redirect: 'manual' })
  const flowCookie = start.headers.get('set-cookie')?.split(';')[0] ?? ''
  const html = await start.text()
  const flowId = /name="flow" value="([^"]+)"/.exec(html)?.[1] ?? ''
  assert.ok(flowId !== '', 'expected flow id in authorize HTML')
  const loginRes = await fetch(base + '/v1/auth/dev', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: flowCookie },
    body: new URLSearchParams({ flow: flowId, email: 'alice@plugin.test' }),
    redirect: 'manual',
  })
  const loc = loginRes.headers.get('location')
  assert.ok(loc, `dev login failed: ${loginRes.status}`)
  const code = new URL(loc).searchParams.get('code')
  const tokens = await (await fetch(base + API.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:43211/callback', client_id: 'dsmatrix' }),
  })).json()
  const kp = generateKeyPairSync('ed25519')
  const enrollBody = JSON.stringify({ publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), platform: 'darwin', arch: 'arm64', clientVersion: '2.0.3' })
  const enrolled = await (await fetch(base + API.devices, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.access_token, [PROTOCOL_HEADER]: '9' },
    body: enrollBody,
  })).json()
  const proof = createDeviceProof(kp.privateKey, 'GET', API.desiredState, Date.now(), '')
  const ds = await (await fetch(base + API.desiredState, {
    headers: { authorization: 'Bearer ' + tokens.access_token, [DEVICE_ID_HEADER]: enrolled.deviceId, [DEVICE_PROOF_HEADER]: proof, [PROTOCOL_HEADER]: '9' },
  })).json()
  const kbToken = ds.payload.credentials.DSMATRIX_KB_TOKEN
  assert.ok(kbToken.startsWith('kb-dsmatrix-'))

  // 1. Reconcile keeps enterprise-locked.patch.yml unchanged when only spaces change
  const dshHome = join(work, 'dsh-home')
  const lockedOverlayPath = join(work, LOCKED_OVERLAY_FILENAME)
  mkdirSync(join(dshHome, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(dshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
  applyDesiredState(ds.payload, { dshHome, lockedOverlayPath, policyPluginAvailable: true })
  const overlay1 = readFileSync(lockedOverlayPath, 'utf8')
  assert.ok(overlay1.includes(KNOWLEDGE_PLUGIN_ID))
  const desiredSpacesPath = join(dshHome, KNOWLEDGE_DIRNAME, KNOWLEDGE_DESIRED_FILE)
  assert.ok(existsSync(desiredSpacesPath))

  const updatedDoc = {
    ...ds.payload,
    revision: ds.payload.revision + 1,
    knowledge: {
      ...ds.payload.knowledge,
      spaces: ds.payload.knowledge.spaces.map(s => ({ ...s, manifestRevision: 99, manifestHash: 'b'.repeat(64) })),
    },
  }
  applyDesiredState(updatedDoc, { dshHome, lockedOverlayPath, policyPluginAvailable: true })
  assert.equal(readFileSync(lockedOverlayPath, 'utf8'), overlay1, 'space manifest updates must not alter enterprise-locked.patch.yml')
  console.log('✓ reconcile keeps enterprise-locked.patch.yml byte-identical across document/manifest updates')

  // 2. Load Host plugin into a REAL Cordis Context with strict ReflectService Proxy
  //    and mount TypertRegistry AFTER the plugin to verify deferred inject registration.
  const hostMod = await import(pathToFileURL(join(pluginDir, 'lib', 'index.js')).href)
  const workspaceDir = join(work, 'user-workspace')
  mkdirSync(workspaceDir, { recursive: true })
  const outsideFile = join(work, 'outside.txt')
  writeFileSync(outsideFile, 'secret')
  const wsFile = join(workspaceDir, 'report.md')
  writeFileSync(wsFile, '# Output Report\n')
  const escapeLink = join(workspaceDir, 'escape.md')
  let canTestSymlink = true
  try {
    symlinkSync(outsideFile, escapeLink)
  } catch (error) {
    if (process.platform === 'win32' && error?.code === 'EPERM') {
      canTestSymlink = false
      console.log('! skipping symlink escape check on Windows without symlink privilege (EPERM)')
    } else {
      throw error
    }
  }

  let promptEntry
  let activeToken = kbToken
  let kbIntercepted
  const registeredTools = new Map()
  const hostCtx = new CordisContext()
  hostCtx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
  hostCtx.provide('connection', {
    rpc: {
      intercept: (_base, claims, handler) => {
        kbIntercepted = { claims, handler }
        return () => {}
      },
    },
  })
  hostCtx.provide('credentials', { resolve: async () => activeToken })
  hostCtx.provide('sessions', { get: (id) => (id === 'sess-1' ? { id: 'sess-1' } : undefined) })
  hostCtx.provide('workingDirectory', { get: () => workspaceDir })
  hostCtx.provide('systemPrompt', { context: (entry) => { promptEntry = entry; return () => {} } })
  hostCtx.provide('tools', {
    register: (definition) => {
      assertObjectJsonSchema(definition.parameters)
      assertSupportedJsonSchema(definition.output.schema)
      assert.equal(typeof definition.output.render, 'function')
      registeredTools.set(definition.name, definition)
      return () => { registeredTools.delete(definition.name) }
    },
  })

  applyDesiredState(ds.payload, { dshHome, lockedOverlayPath, policyPluginAvailable: true })
  const hostFiber = hostCtx.plugin(hostMod, {
    enabled: true,
    serverUrl: base,
    credential: 'DSMATRIX_KB_TOKEN',
    knowledgeDir: join(dshHome, KNOWLEDGE_DIRNAME),
    desiredFile: desiredSpacesPath,
    dshHome,
    maxFileBytes: 10 * 1024 * 1024,
  })
  ctx.hostFiber = hostFiber
  // Mount TypertRegistry + TypertGatewayService after the knowledge plugin to verify deferred ctx.inject(['typert'])
  const typertFiber = hostCtx.plugin(TypertRegistry)
  ctx.typertFiber = typertFiber
  const gatewayFiber = hostCtx.plugin(TypertGatewayService)
  ctx.gatewayFiber = gatewayFiber
  await new Promise(r => setTimeout(r, 80))

  const providedService = hostCtx.get('dsmatrixKnowledge')
  const typertSvc = hostCtx.get('typert')
  const hostGateway = hostCtx.get('typertGateway')
  assert.ok(providedService, 'real Cordis provided dsmatrixKnowledge service')
  assert.ok(typertSvc, 'real TypertRegistry active')
  assert.ok(hostGateway && kbIntercepted, 'real TypertGatewayService active and intercepting connection.rpc')
  assert.ok(typertSvc.getPackage('@dsmatrix/plugin-knowledge', 'host') !== undefined, 'knowledge host package must register in TypertRegistry')
  assert.equal(promptEntry?.interpolate, false)

  const snap = await providedService.syncNow()
  assert.equal(snap.spaces[0].status, 'synced')
  const localFile = join(dshHome, KNOWLEDGE_DIRNAME, 'specs', 'guide', 'readme.md')
  assert.ok(existsSync(localFile))
  assert.equal(readFileSync(localFile, 'utf8'), docContent.toString('utf8'))
  const objDir = join(dshHome, KNOWLEDGE_DIRNAME, '.objects')
  const objFiles = readdirSync(objDir).filter(f => f.endsWith('.bin'))
  assert.ok(objFiles.length >= 1, '.objects must contain downloaded CAS blob')
  const firstObjPath = join(objDir, objFiles[0])
  if (process.platform !== 'win32') {
    assert.equal(statSync(localFile).mode & 0o222, 0, 'synced file must be read-only (0o444)')
    assert.equal(statSync(firstObjPath).mode & 0o222, 0, '.objects blob must be read-only (0o444)')
    assert.equal(statSync(localFile).ino, statSync(firstObjPath).ino, 'same-volume synced file must hardlink to .objects blob')
  }
  const perSpaceLedgerFile = join(dshHome, KNOWLEDGE_DIRNAME, '.ledger', `${space.id}.json`)
  assert.ok(existsSync(perSpaceLedgerFile), 'per-space ledger .ledger/<spaceId>.json must exist')
  assert.equal(existsSync(join(dshHome, KNOWLEDGE_DIRNAME, '.ledger.json')), false, 'legacy single .ledger.json must not be written')
  assert.ok(registeredTools.has('dsmatrix_kb_search'), 'dsmatrix_kb_search tool must be registered and pass upstream JSON Schema validation')
  assert.ok(registeredTools.has('dsmatrix_kb_read'), 'dsmatrix_kb_read tool must be registered and pass upstream JSON Schema validation')
  assert.equal(registeredTools.get('dsmatrix_kb_search').host, 'independent')
  assert.equal(registeredTools.get('dsmatrix_kb_search').isConcurrencySafe(), true)
  assert.equal(registeredTools.get('dsmatrix_kb_read').host, 'independent')
  assert.equal(registeredTools.get('dsmatrix_kb_read').isConcurrencySafe(), true)

  // Document listing, preview, and download
  const docList = await providedService.listSpaceDocuments(space.id)
  assert.ok(docList.some(d => d.relPath === 'guide/readme.md'), 'listSpaceDocuments returns synced document')
  const preview = await providedService.previewDocument(space.id, 'guide/readme.md')
  assert.equal(preview.kind, 'markdown')
  assert.equal('allowDownload' in preview, false, 'previewDocument omits allowDownload')
  assert.ok(preview.text?.includes(docContent.toString('utf8').trim()))
  const dlAllowed = await providedService.downloadDocument(space.id, 'guide/readme.md')
  assert.equal(Buffer.from(dlAllowed.base64, 'base64').toString('utf8'), docContent.toString('utf8'))

  // Missing binary returns document not found; fake PNG magic falls back to unsupported/binary; real PDF returns valid data URL (C5-1)
  await assert.rejects(() => providedService.previewDocument(space.id, 'missing/no-such.zip'), /document not found/)
  await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, Buffer.from('not a real png image'), {
    'X-KB-Rel-Path': encodeURIComponent('fake/pixel.png'),
  })
  const fakePngPreview = await providedService.previewDocument(space.id, 'fake/pixel.png')
  assert.equal(fakePngPreview.kind, 'unsupported')
  assert.equal(fakePngPreview.reason, 'binary')
  const pdfContent = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n')
  await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, pdfContent, {
    'X-KB-Rel-Path': encodeURIComponent('docs/sample.pdf'),
  })
  const pdfPreview = await providedService.previewDocument(space.id, 'docs/sample.pdf')
  assert.equal(pdfPreview.kind, 'pdf')
  assert.ok(pdfPreview.dataUrl?.startsWith('data:application/pdf;base64,'), 'C5-1: PDF preview.dataUrl must be a valid application/pdf data URL')
  assert.deepEqual(Buffer.from(pdfPreview.dataUrl.slice('data:application/pdf;base64,'.length), 'base64'), pdfContent)
  await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, Buffer.from('not a pdf'), {
    'X-KB-Rel-Path': encodeURIComponent('fake/bad.pdf'),
  })
  const fakePdfPreview = await providedService.previewDocument(space.id, 'fake/bad.pdf')
  assert.equal(fakePdfPreview.kind, 'unsupported')
  assert.equal(fakePdfPreview.reason, 'binary')
  console.log('✓ listSpaceDocuments, previewDocument (magic check + PDF dataUrl), and downloadDocument verified')

  // Tamper/delete and verify self-heal from .objects
  chmodSync(localFile, 0o644)
  rmSync(localFile)
  await providedService.syncNow()
  assert.ok(existsSync(localFile), 'missing synced file self-heals from .objects')

  // Strict directory reconciliation removes untracked files, empty nested dirs, and symlinks without touching targets
  const spaceDir = join(dshHome, KNOWLEDGE_DIRNAME, 'specs')
  const untrackedFile = join(spaceDir, 'guide', 'parsed.tmp.md')
  const emptyNestedDir = join(spaceDir, 'extra-empty', 'nested')
  writeFileSync(untrackedFile, 'stale parsed output')
  mkdirSync(emptyNestedDir, { recursive: true })
  const outsideTargetDir = join(work, 'outside-prune-target')
  const outsideTargetFile = join(outsideTargetDir, 'keep.txt')
  const externalSymlink = join(spaceDir, 'linked-outside')
  if (process.platform !== 'win32') {
    mkdirSync(outsideTargetDir, { recursive: true })
    writeFileSync(outsideTargetFile, 'must survive')
    symlinkSync(outsideTargetDir, externalSymlink, 'dir')
  }
  await providedService.syncNow()
  assert.equal(existsSync(untrackedFile), false, 'untracked file must be pruned during sync')
  assert.equal(existsSync(join(spaceDir, 'extra-empty')), false, 'empty nested directories must be pruned during sync')
  assert.ok(existsSync(localFile), 'tracked read-only file must remain intact after prune')
  if (process.platform !== 'win32') {
    assert.equal(existsSync(externalSymlink), false, 'symlink inside space must be removed during prune')
    assert.equal(readFileSync(outsideTargetFile, 'utf8'), 'must survive', 'prune must never delete symlink targets')
  }

  // Exercise !needsManifest patrol branch (including POSIX read-only untracked subdirectory cleanup)
  const patrolBundleOut = join(work, 'patrol-helpers.mjs')
  await build({
    stdin: {
      contents: `
        export { KnowledgeSyncEngine } from './packages/knowledge-plugin/src/host/sync.ts'
        export { KnowledgeAttachmentsStore } from './packages/knowledge-plugin/src/host/attachments.ts'
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: patrolBundleOut,
    logLevel: 'silent',
  })
  const { KnowledgeSyncEngine, KnowledgeAttachmentsStore } = await import(pathToFileURL(patrolBundleOut).href)
  const patrolEngine = new KnowledgeSyncEngine(
    {
      enabled: true,
      serverUrl: base,
      credential: 'DSMATRIX_KB_TOKEN',
      knowledgeDir: join(dshHome, KNOWLEDGE_DIRNAME),
      desiredFile: desiredSpacesPath,
      dshHome,
      maxFileBytes: 10 * 1024 * 1024,
    },
    async () => activeToken,
    new KnowledgeAttachmentsStore(join(dshHome, KNOWLEDGE_DIRNAME)),
  )
  const roUntrackedDir = join(spaceDir, 'ro-untracked')
  const roUntrackedFile = join(roUntrackedDir, 'stale.txt')
  const unreadableUntrackedDir = join(spaceDir, 'unreadable-untracked')
  const unreadableUntrackedFile = join(unreadableUntrackedDir, 'hidden.txt')
  mkdirSync(roUntrackedDir, { recursive: true })
  writeFileSync(roUntrackedFile, 'stale read-only output')
  if (process.platform !== 'win32') {
    mkdirSync(unreadableUntrackedDir, { recursive: true })
    writeFileSync(unreadableUntrackedFile, 'stale unreadable output')
    chmodSync(roUntrackedFile, 0o444)
    chmodSync(roUntrackedDir, 0o555)
    chmodSync(unreadableUntrackedDir, 0o000)
  }
  let patrolSnap
  try {
    patrolSnap = await patrolEngine.syncNow({ forceManifest: false })
  } finally {
    patrolEngine.dispose()
    if (process.platform !== 'win32' && existsSync(unreadableUntrackedDir)) {
      chmodSync(unreadableUntrackedDir, 0o755)
    }
  }
  assert.equal(patrolSnap.spaces[0].status, 'synced', '!needsManifest patrol must cleanly finish after pruning read-only and unreadable untracked subdirs')
  assert.equal(existsSync(roUntrackedDir), false, '!needsManifest patrol must remove read-only untracked subdir')
  if (process.platform !== 'win32') {
    assert.equal(existsSync(unreadableUntrackedDir), false, '!needsManifest patrol must recover and remove unreadable (0o000) untracked subdir')
  }
  assert.ok(existsSync(localFile), 'tracked read-only file must remain intact after !needsManifest patrol')
  console.log('✓ strict directory reconciliation (forceManifest and !needsManifest patrol + read-only/unreadable subdirs) verified')

  if (process.platform !== 'win32') {
    const outsideSyncDir = join(work, 'outside-sync')
    const linkedDir = join(dshHome, KNOWLEDGE_DIRNAME, 'specs', 'linked')
    mkdirSync(outsideSyncDir, { recursive: true })
    symlinkSync(outsideSyncDir, linkedDir, 'dir')
    const linkedContent = Buffer.from('must stay inside the knowledge space\n')
    await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, linkedContent, {
      'X-KB-Rel-Path': encodeURIComponent('linked/escape.md'),
    })
    const symlinkSnap = await providedService.syncNow()
    assert.equal(symlinkSnap.spaces[0].status, 'error', 'sync must reject a symlink parent directory')
    assert.equal(existsSync(join(outsideSyncDir, 'escape.md')), false, 'sync must not write through a symlink parent')
    rmSync(linkedDir, { force: true })
  }

  // Attachments & prompt context: double evaluation per step, runtime-context commit, workspace isolation, and session/disposed reset
  await providedService.setAttachments('workspace', workspaceDir, [
    { spaceId: space.id, slug: 'specs', relPath: 'guide/readme.md', kind: 'file' },
    { spaceId: space.id, slug: 'specs', relPath: 'guide', kind: 'directory' },
    { spaceId: space.id, slug: 'specs', relPath: '', kind: 'space' },
  ])
  const commitRuntimeContext = (sessionId) => {
    hostCtx.emit('session/event', { id: sessionId }, { type: 'user/message', data: { source: { kind: 'runtime-context' } } })
  }
  // Initial step: preStep() assemble + step() refreshContext() both stay static without update notice
  const initPass1 = promptEntry.text({ agent: { session: { id: 'sess-1' } } })
  const initPass2 = promptEntry.text({ agent: { session: { id: 'sess-1' } } })
  assert.equal(initPass1, initPass2)
  assert.ok(initPass1.includes('specs/guide/readme.md'))
  assert.ok(initPass1.includes('read-only'))
  assert.ok(initPass1.includes('system temp directory'))
  assert.equal(initPass1.includes('Knowledge updated since earlier in this session'), false, 'initial prompt must stay static without update notice')
  commitRuntimeContext('sess-1')
  // Initialize sess-2 baseline as well
  assert.equal(promptEntry.text({ agent: { session: { id: 'sess-2' } } }).includes('Knowledge updated since earlier in this session'), false)
  commitRuntimeContext('sess-2')

  // Upload v2: BOTH evaluations in the next step must include the update notice (preStep must not consume it!)
  const updatedDocV2 = Buffer.from('# Updated Guide\n\nVersion 2 content.\n')
  assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, updatedDocV2, {
    'X-KB-Rel-Path': encodeURIComponent('guide/readme.md'),
  })).status, 200)
  await providedService.syncNow()
  const v2PreStep = promptEntry.text({ agent: { session: { id: 'sess-1' } } })
  const v2Refresh = promptEntry.text({ agent: { session: { id: 'sess-1' } } })
  assert.equal(v2PreStep, v2Refresh, 'preStep and refreshContext in same step must yield identical prompt text')
  assert.ok(v2PreStep.includes('Knowledge updated since earlier in this session'), 'updated doc triggers notice on preStep')
  assert.ok(v2Refresh.includes('specs/guide/readme.md (v2)'), 'refreshContext must still include v2 update notice before commit')
  assert.ok(v2Refresh.includes('specs/guide ('), 'directory attachment must report updated digest')
  assert.ok(v2Refresh.includes('specs/ ('), 'space attachment must report updated digest')
  // A snapshot runtime-context event without dsmatrix:knowledge-attachments must NOT commit pending state
  assert.equal(promptEntry.text({ agent: { session: { id: 'sess-suppress' } } }).includes('Knowledge updated since earlier in this session'), false)
  hostCtx.emit('session/event', { id: 'sess-suppress' }, {
    type: 'user/message',
    data: {
      source: {
        kind: 'runtime-context',
        form: 'snapshot',
        sections: [{ name: 'other:context', text: 'unrelated' }],
      },
    },
  })
  // Commit sess-1 with a snapshot explicitly containing dsmatrix:knowledge-attachments
  hostCtx.emit('session/event', { id: 'sess-1' }, {
    type: 'user/message',
    data: {
      source: {
        kind: 'runtime-context',
        form: 'snapshot',
        sections: [{ name: 'dsmatrix:knowledge-attachments', text: v2Refresh }],
      },
    },
  })
  const v2Settled = promptEntry.text({ agent: { session: { id: 'sess-1' } } })
  assert.equal(v2Settled, v2Refresh, 'unchanged step after commit must keep exact text for projection dedupe')

  // Removing a previously noticed attachment must drop its stale entry from subsequent notices
  await providedService.setAttachments('workspace', workspaceDir, [
    { spaceId: space.id, slug: 'specs', relPath: 'guide', kind: 'directory' },
    { spaceId: space.id, slug: 'specs', relPath: '', kind: 'space' },
  ])
  const afterDetachFile = promptEntry.text({ agent: { session: { id: 'sess-1' } } })
  assert.equal(afterDetachFile.includes('specs/guide/readme.md (v2)'), false, 'detached attachment must not linger in update notice')
  assert.ok(afterDetachFile.includes('specs/guide (') && afterDetachFile.includes('specs/ ('), 'remaining attached entries keep their update notice')
  // Restore file attachment for remaining sess-2 v3 assertion
  await providedService.setAttachments('workspace', workspaceDir, [
    { spaceId: space.id, slug: 'specs', relPath: 'guide/readme.md', kind: 'file' },
    { spaceId: space.id, slug: 'specs', relPath: 'guide', kind: 'directory' },
    { spaceId: space.id, slug: 'specs', relPath: '', kind: 'space' },
  ])

  // Dispose sess-1, upload v3: reused sess-1 starts silently, suppressed sess-suppress stays silent (v2 never committed), while surviving sess-2 receives v3 notice
  hostCtx.emit('session/disposed', { id: 'sess-1' })
  const updatedDocV3 = Buffer.from('# Updated Guide\n\nVersion 3 content.\n')
  assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, updatedDocV3, {
    'X-KB-Rel-Path': encodeURIComponent('guide/readme.md'),
  })).status, 200)
  await providedService.syncNow()
  const sess1AfterDispose = promptEntry.text({ agent: { session: { id: 'sess-1' } } })
  const sessSuppressAfterV3 = promptEntry.text({ agent: { session: { id: 'sess-suppress' } } })
  const sess2AfterV3 = promptEntry.text({ agent: { session: { id: 'sess-2' } } })
  assert.equal(sess1AfterDispose.includes('Knowledge updated since earlier in this session'), false, 'disposed session resets baseline')
  assert.equal(sessSuppressAfterV3.includes('Knowledge updated since earlier in this session'), false, 'snapshot omitting dsmatrix:knowledge-attachments must not commit pending baseline')
  assert.ok(sess2AfterV3.includes('Knowledge updated since earlier in this session') && sess2AfterV3.includes('specs/guide/readme.md (v3)'), 'other active session still receives v3 update notice')
  console.log('✓ prompt temp-output guidance, double-eval commit semantics, dir/space digests, workspace isolation, and session/disposed reset verified')

  // Workspace confinement rejects outside path, symlink escape, and .credentials.yaml
  await assert.rejects(() => providedService.submitDocumentFromSession('sess-1', outsideFile, space.id, 'bad/out.txt'))
  if (canTestSymlink) {
    await assert.rejects(() => providedService.submitDocumentFromSession('sess-1', escapeLink, space.id, 'bad/link.txt'))
  }
  const credFile = join(workspaceDir, '.credentials.yaml')
  writeFileSync(credFile, 'refs: {}')
  await assert.rejects(() => providedService.submitDocumentFromSession('sess-1', credFile, space.id, 'bad/cred.yaml'))
  const shared = await providedService.submitDocumentFromSession('sess-1', wsFile, space.id, 'shared/report.md', 'Report')
  assert.equal(shared.ok, true)

  // Credential invalidation triggers auth_error on next remote fetch; restoring heals
  activeToken = 'kb-dsmatrix-invalid'
  writeFileSync(desiredSpacesPath, JSON.stringify({
    version: 1,
    spaces: ds.payload.knowledge.spaces.map(s => ({ ...s, manifestRevision: 99, manifestHash: 'c'.repeat(64) })),
  }))
  hostCtx.emit('credentials/reference-updated', 'DSMATRIX_KB_TOKEN')
  const authSnap = await providedService.syncNow()
  assert.equal(authSnap.authError, 'HTTP 401')

  // Credential hot-reload settle retry: stale token rotated + credentials/reference-updated emitted during settle window wakes and heals in the same syncNow()
  activeToken = 'kb-dsmatrix-stale-before-reload'
  setTimeout(() => {
    activeToken = kbToken
    hostCtx.emit('credentials/reference-updated', 'DSMATRIX_KB_TOKEN')
  }, 80)
  const settledSnap = await providedService.syncNow()
  assert.equal(settledSnap.authError, undefined, 'syncNow must recover when credential settles and emits reference-updated during debounce window')
  assert.equal(settledSnap.spaces[0]?.status, 'synced')

  // NULL expires_at on kb_device_tokens must also wake /v1/watch (matching ensureDeviceToken's non-null expiry requirement)
  await db.run(
    'UPDATE kb_device_tokens SET expires_at = NULL WHERE device_id = $1',
    [enrolled.deviceId],
  )
  const nullExpWatchProof = createDeviceProof(kp.privateKey, 'GET', API.watch, Date.now(), '')
  const nullExpWatchRes = await fetch(base + API.watch + `?revision=${String(ds.payload.revision)}`, {
    headers: {
      authorization: 'Bearer ' + tokens.access_token,
      [DEVICE_ID_HEADER]: enrolled.deviceId,
      [DEVICE_PROOF_HEADER]: nullExpWatchProof,
      [PROTOCOL_HEADER]: '9',
    },
  })
  assert.equal(nullExpWatchRes.status, 200)
  assert.equal((await nullExpWatchRes.json()).changed, true, '/v1/watch must wake device when kb_device_tokens.expires_at is NULL')

  // Near-expiry KB device token triggers /v1/watch wakeup and rotates on /v1/desired-state
  await db.run(
    'UPDATE kb_device_tokens SET expires_at = $1 WHERE device_id = $2',
    [Date.now() + 60_000, enrolled.deviceId],
  )
  const watchProof = createDeviceProof(kp.privateKey, 'GET', API.watch, Date.now(), '')
  const watchRes = await fetch(base + API.watch + `?revision=${String(ds.payload.revision)}`, {
    headers: {
      authorization: 'Bearer ' + tokens.access_token,
      [DEVICE_ID_HEADER]: enrolled.deviceId,
      [DEVICE_PROOF_HEADER]: watchProof,
      [PROTOCOL_HEADER]: '9',
    },
  })
  assert.equal(watchRes.status, 200)
  const watchBody = await watchRes.json()
  assert.equal(watchBody.changed, true, '/v1/watch must wake device when kb_device_tokens enters renewal window')
  const dsProof2 = createDeviceProof(kp.privateKey, 'GET', API.desiredState, Date.now(), '')
  const ds2 = await (await fetch(base + API.desiredState, {
    headers: {
      authorization: 'Bearer ' + tokens.access_token,
      [DEVICE_ID_HEADER]: enrolled.deviceId,
      [DEVICE_PROOF_HEADER]: dsProof2,
      [PROTOCOL_HEADER]: '9',
    },
  })).json()
  const rotatedKbToken = ds2.payload.credentials.DSMATRIX_KB_TOKEN
  assert.ok(rotatedKbToken.startsWith('kb-dsmatrix-') && rotatedKbToken !== kbToken, 'desired-state must rotate near-expiry KB token')
  activeToken = rotatedKbToken
  writeFileSync(desiredSpacesPath, JSON.stringify({ version: 1, spaces: ds.payload.knowledge.spaces }))
  hostCtx.emit('credentials/reference-updated', 'DSMATRIX_KB_TOKEN')
  await providedService.syncNow()

  // Deferred credentials mount: Host plugin mounted before credentials service must wait and sync cleanly once credentials arrives
  {
    const deferredDir = join(work, 'deferred-cred-kb')
    mkdirSync(deferredDir, { recursive: true })
    const deferredDesired = join(deferredDir, KNOWLEDGE_DESIRED_FILE)
    writeFileSync(deferredDesired, JSON.stringify({ version: 1, spaces: ds.payload.knowledge.spaces }))
    const deferredCtx = new CordisContext()
    const deferredTypert = deferredCtx.plugin(TypertRegistry)
    const deferredHost = deferredCtx.plugin(hostMod, {
      enabled: true,
      serverUrl: base,
      credential: 'DSMATRIX_KB_TOKEN',
      knowledgeDir: deferredDir,
      desiredFile: deferredDesired,
      dshHome,
      maxFileBytes: 10 * 1024 * 1024,
    })
    await new Promise(resolveFn => setTimeout(resolveFn, 80))
    const deferredSvc = deferredCtx.get('dsmatrixKnowledge')
    assert.ok(deferredSvc !== undefined, 'knowledge service registers even while waiting for credentials')
    assert.equal((await deferredSvc.getSnapshot()).authError, undefined, 'must not trigger spurious HTTP 401 before credentials service mounts')
    deferredCtx.provide('credentials', { resolve: async () => rotatedKbToken })
    const deadline = Date.now() + 5_000
    let deferredSnap = await deferredSvc.getSnapshot()
    while (Date.now() < deadline && deferredSnap.spaces[0]?.status !== 'synced') {
      await new Promise(resolveFn => setTimeout(resolveFn, 40))
      deferredSnap = await deferredSvc.getSnapshot()
    }
    assert.equal(deferredSnap.authError, undefined, 'deferred credentials mount must sync without authError')
    assert.equal(deferredSnap.spaces[0]?.status, 'synced', 'deferred credentials mount must reach synced state')
    deferredHost.dispose()
    deferredTypert.dispose()
    console.log('✓ deferred credentials mount, settle retry, and near-expiry KB token /v1/watch rotation verified')
  }

  // Verify formatRemoteError maps gateway transport and 401 failures to readable localized keys
  {
    const { formatRemoteError } = await import('../../../packages/knowledge-plugin/src/client/format.ts')
    assert.equal(
      formatRemoteError({ code: 'gateway/internal', message: 'client api: knowledge/listSpaceDocuments failed: Failed to fetch' }, 'fallback', k => k),
      'sync.connectionError',
    )
    assert.equal(
      formatRemoteError({ code: 'unauthorized', message: 'HTTP 401' }, 'fallback', k => k),
      'sync.authError',
    )
    assert.equal(
      formatRemoteError(new Error('kb_slug_exists'), 'fallback', k => k),
      'err.slugExists',
    )
    assert.equal(
      formatRemoteError(new Error('kb_space_in_use'), 'fallback', k => k),
      'err.spaceInUse',
    )
    assert.equal(
      formatRemoteError(new Error('kb_forbidden'), 'fallback', k => k),
      'browse.rangeForbidden',
    )
    assert.equal(
      formatRemoteError(new Error('kb_forbidden'), 'fallback', k => k, { forbiddenKey: 'err.spaceForbidden' }),
      'err.spaceForbidden',
    )
  }

  // Verify chunked upload + abortUpload flow
  const aborted = await providedService.beginUpload(space.id, 'aborted/doc.md', 'Aborted', 'test', 100)
  assert.equal((await providedService.abortUpload(aborted.uploadId)).ok, true)
  const chunkPayload = Buffer.from('# Chunked Upload\nHello knowledge base!\n')
  const started = await providedService.beginUpload(space.id, 'chunked/doc.md', 'Chunked Doc', 'test', chunkPayload.length)
  assert.ok(started.uploadId.startsWith('kbu_'))
  await providedService.appendUploadChunk(started.uploadId, chunkPayload.subarray(0, 12).toString('base64'))
  await providedService.appendUploadChunk(started.uploadId, chunkPayload.subarray(12).toString('base64'))
  const finished = await providedService.finishUpload(started.uploadId)
  assert.equal(finished.ok, true)

  // 3. Load Client bundle into a REAL Cordis Context + TypertRegistry + ClientRemoteService
  //    to enforce exact Gateway argument counts, strict inject, Fiber disposal, and hot remount!
  let loadedClient
  const fakeWin = { __ModuleLoader__: { load: (m) => { loadedClient = m } } }
  vm.runInNewContext(clientSource, { window: fakeWin, globalThis: fakeWin })
  const clientMod = loadedClient.factory((id) => {
    if (id === 'react') return {
      useId: () => 'kb-id',
      useState: x => [typeof x === 'function' ? x() : x, () => {}],
      useEffect: () => {},
      useRef: x => ({ current: x }),
      useCallback: fn => fn,
      useMemo: fn => fn(),
      useSyncExternalStore: (_s, g) => g(),
    }
    if (id === 'react-dom') return { createPortal: (c) => c }
    if (id === 'react/jsx-runtime') return { jsx: (t, p) => ({ t, p }), jsxs: (t, p) => ({ t, p }), Fragment: Symbol('F') }
    return {}
  })

  const { canMaintainKnowledgePath, createKnowledgeRemoteDescriptors } = await import('../../../packages/knowledge-plugin/src/shared/types.ts')
  assert.equal(canMaintainKnowledgePath({ permission: 'maintain', maintainPrefixes: ['eng/backend'] }, 'eng/backend/api.md'), true)
  assert.equal(canMaintainKnowledgePath({ permission: 'maintain', maintainPrefixes: ['eng/backend'] }, 'eng/frontend/ui.md'), false)
  assert.equal(canMaintainKnowledgePath({ permission: 'maintain' }, 'eng/frontend/ui.md'), true)
  const kbDescriptors = createKnowledgeRemoteDescriptors()
  assert.equal(typertSvc.local.list().length, kbDescriptors.length, 'all knowledge descriptors must be registered in host TypertRegistry.local')
  for (const desc of kbDescriptors) {
    const ep = `${desc.namespace}/${desc.method}`
    assert.ok(typertSvc.local.get(ep) !== undefined, `host TypertRegistry.local missing ${ep}`)
    assert.equal(kbIntercepted.claims(ep), true, `host TypertGatewayService must claim ${ep}`)
  }

  const kbOwnerPeer = { principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal }
  const clientCtx = new CordisContext()
  clientCtx.plugin(TypertRegistryClient)
  clientCtx.provide('connection', {
    interactions: 'answer',
    isLoopback: true,
    generation: { getSnapshot: () => ({ host: { home: work } }), subscribe: () => () => {} },
    registerGenerationSource: () => () => {},
    start: () => ({ stop() {} }),
    openWebSocket: () => { throw new Error('unused') },
    rpc: {
      call: async (_base, endpoint, payload, signal) => {
        assert.equal(kbIntercepted.claims(endpoint), true, `host gateway must claim ${endpoint}`)
        return kbIntercepted.handler(endpoint, payload, signal, kbOwnerPeer)
      },
      open: async function* (_base, endpoint, payload, signal, uplink) {
        assert.equal(kbIntercepted.claims(endpoint), true, `host gateway must claim stream ${endpoint}`)
        const stream = await hostGateway.wireStream.open(
          endpoint,
          payload,
          uplink ?? { async *[Symbol.asyncIterator]() {} },
          kbOwnerPeer,
          signal,
        )
        yield* stream
      },
    },
  })
  clientCtx.plugin(GatewayClient)

  const registered = { at: null, menu: null, tab: null, cmd: null, slots: [] }
  clientCtx.provide('locale', { register: () => () => {}, bind: () => (k) => k })
  clientCtx.provide('slots', { inject: (_k, cb) => cb(), register: (opts) => { registered.slots.push(opts.name); return () => {} } })
  clientCtx.provide('inputTriggers', { registerSource: (src) => { registered.at = src; return () => {} } })
  clientCtx.provide('commandUi', { register: (c) => { registered.cmd = c; return () => {} } })
  clientCtx.provide('contextMenus', { register: (m) => { registered.menu = m; return () => {} }, notify: () => {} })
  clientCtx.provide('sidebarRightTabs', { register: (t) => { registered.tab = t; return () => {} } })
  clientCtx.provide('sidebarRight', { mounted: { getSnapshot: () => 'sess-1' }, openResource: () => {}, openTab: () => {} })
  clientCtx.provide('sessions', {
    list: { getSnapshot: () => ({ ids: ['sess-1'], byId: { 'sess-1': { projectionValues: { workingDirectory: workspaceDir } } }, phase: 'ready', projectionsBySession: {} }) },
  })
  await new Promise(r => setTimeout(r, 80))

  // First mount via real Cordis fiber
  const clientFiber1 = clientCtx.plugin(clientMod)
  ctx.clientFiber1 = clientFiber1
  await new Promise(r => setTimeout(r, 80))
  assert.ok(registered.at, 'inputTriggers source registered under real Cordis')
  assert.equal(registered.at.name, 'knowledge')
  assert.ok(registered.cmd, 'commandUi knowledge action registered under real Cordis')
  assert.equal(registered.cmd.name, 'knowledge')
  assert.equal(registered.cmd.ui.kind, 'action')
  assert.ok(registered.slots.includes('conversation.input.left'))
  assert.ok(registered.slots.includes('shell.overlay'))
  assert.ok(registered.slots.includes('conversation.session.panel.section'))
  assert.ok(registered.slots.includes('conversation.session.panel.section.actions'))
  assert.equal(registered.slots.includes('conversation.input.dock'), false, 'conversation.input.dock must not be registered under Plan A')
  assert.equal(registered.tab.kind, 'knowledge')
  assert.equal(typeof registered.tab.guide[0].id, 'string', 'guide entry must define id')
  assert.equal(typeof registered.tab.guide[0].order, 'number', 'guide entry must define order')
  assert.equal(typeof registered.tab.guide[0].title, 'function', 'guide entry must define title()')
  assert.equal(typeof registered.tab.guide[0].description, 'function', 'guide entry must define description()')
  assert.equal(typeof registered.tab.guide[0].icon, 'function', 'guide entry must define icon')

  // Verify @ candidates shape & onPick({ candidate }) contract
  const cands = await registered.at.candidates({}, { query: 'readme' })
  assert.ok(cands.length >= 1)
  assert.equal(typeof cands[0].name, 'string', '@ candidate must include required name field')
  const picked = registered.at.onPick({ candidate: cands[0] })
  assert.ok(picked.insert.ref.includes('readme.md'))
  assert.ok(picked.insert.clipboardText.startsWith('@'))

  // Verify context menu excludes knowledgeDir and remote SSH files, and invokes 6-arg submitDocumentFromSession cleanly through real Gateway
  assert.equal(registered.menu.resolve({ sessionId: 'sess-1', path: join(dshHome, KNOWLEDGE_DIRNAME, 'specs', 'a.md') }).length, 0, 'context menu excludes knowledgeDir itself')
  assert.equal(registered.menu.resolve({ sessionId: 'sess-1', path: wsFile, hostId: 'ssh:remote-1' }).length, 0, 'context menu excludes remote host files')
  assert.ok(registered.menu.resolve({ sessionId: 'sess-1', path: wsFile, hostId: '' }).length >= 1, 'context menu keeps local files when hostId is empty')
  const menuItems = registered.menu.resolve({ sessionId: 'sess-1', path: wsFile })
  assert.ok(menuItems.length >= 1)
  await menuItems[0].run()

  // Verify real Gateway argument count rejection if an optional arg is omitted
  const remoteKb = clientCtx.get('remote:knowledge')
  assert.ok(remoteKb && typeof remoteKb.abortUpload === 'function')
  await assert.rejects(() => remoteKb.reviewSubmission('x', 'approve'), /expected 3 business argument/)
  await assert.rejects(() => remoteKb.searchFiles('readme'), /expected 3 business argument/)
  await assert.rejects(() => remoteKb.deleteDocument(space.id, 'doc-x'), /expected 3 business argument/)
  await assert.rejects(() => remoteKb.moveDocument(space.id, 'doc-x', 'a.md'), /expected 5 business argument/)
  await assert.rejects(() => remoteKb.renameFolder(space.id, 'a', 'b'), /expected 4 business argument/)
  const gwTree = await remoteKb.listSpaceTree(space.id)
  assert.ok(gwTree.ok && Array.isArray(gwTree.value.documents) && Array.isArray(gwTree.value.folders), 'remoteKb.listSpaceTree must return documents and folders via real Gateway')
  const filteredSearch = await remoteKb.searchFiles('readme', 50, space.id)
  assert.ok(filteredSearch.ok && filteredSearch.value.length >= 1, 'searchFiles filters matching spaceId')
  const emptySpaceSearch = await remoteKb.searchFiles('readme', 50, 'no-such-space')
  assert.ok(emptySpaceSearch.ok && emptySpaceSearch.value.length === 0, 'searchFiles excludes non-matching spaces')

  // Review Issue 02: deleteDocument via real Typert Gateway forwards expectedVersion/expectedRevision and surfaces kb_version_conflict
  {
    const delDocV1 = (await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, Buffer.from('v1 body'), {
      'x-kb-rel-path': 'conflict-delete.md',
      'content-type': 'text/markdown',
    })).body
    assert.equal(delDocV1.currentVersion, 1)
    const delDocV2 = (await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, Buffer.from('v2 body'), {
      'x-kb-rel-path': 'conflict-delete.md',
      'content-type': 'text/markdown',
    })).body
    assert.equal(delDocV2.currentVersion, 2)

    const staleDelRes = await remoteKb.deleteDocument(space.id, delDocV1.id, { expectedVersion: 1, expectedRevision: delDocV1.docRevision })
    assert.equal(staleDelRes.ok, false, 'Issue 02: stale expectedVersion delete via Gateway must fail')
    assert.match(String(staleDelRes.error?.message ?? ''), /kb_version_conflict/)

    const stillExists = await adminCall('GET', `/admin/api/kb/documents/${delDocV1.id}`)
    assert.equal(stillExists.status, 200)
    assert.equal(stillExists.body.currentVersion, 2)
    assert.equal(stillExists.body.deletedAt, null)

    const freshDelRes = await remoteKb.deleteDocument(space.id, delDocV1.id, { expectedVersion: 2, expectedRevision: delDocV2.docRevision })
    assert.equal(freshDelRes.ok, true, 'Issue 02: matching expectedVersion/expectedRevision delete via Gateway must succeed')
    console.log('✓ Review Issue 02: Gateway deleteDocument concurrency guard verified')
  }


  Object.assign(ctx, { DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, KnowledgeAttachmentsStore, KnowledgeSyncEngine, activeToken, adminCall, alice, app, base, clientCtx, clientFiber1, clientMod, code, cookie, createDeviceProof, db, ds, dshHome, enrolled, gatewayFiber, generateKeyPairSync, hostFiber, html, kp, lockedOverlayPath, patrolBundleOut, pkceChallenge, providedService, registeredTools, remoteKb, space, start, tokens, typertFiber })
}
