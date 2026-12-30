/**
 * Integration tests for `@dsmatrix/plugin-knowledge` and shell reconcile/wipe hooks
 * against a real HTTP knowledge server and real filesystem (zero mocks for I/O).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { API, generateOrganizationKey, PROTOCOL_HEADER, signDocument } from '@dsmatrix/protocol'
import { build } from 'esbuild'
import { _electron as electron } from 'playwright-core'
import { sanitizedElectronEnv } from './lib/electron-env.mjs'
import { hasOnePxNeutralBorder, scanJsxOpeningTags } from './lib/ui-guard-utils.mjs'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { resolveShareTargetPath } from '../packages/knowledge-plugin/src/client/context-menu.ts'
import { canMaintainKnowledgePath, canUploadToKnowledgePrefix, defaultKnowledgeUploadPrefix } from '../packages/knowledge-plugin/src/shared/types.ts'
import { createEnterpriseController } from '../src/pro/enterprise/controller.ts'
import { prepareManagedDesktopProfile } from '../src/pro/enterprise/managed-boot.ts'
import {
  applyDesiredState, cleanupPendingKnowledgeWipe, KNOWLEDGE_DESIRED_FILE, KNOWLEDGE_DIRNAME,
  KNOWLEDGE_PLUGIN_ID, KNOWLEDGE_WIPE_PENDING_FILE, LOCKED_OVERLAY_FILENAME, removeManagedConfiguration,
} from '../src/pro/enterprise/reconcile.ts'
import { PLAIN_CODEC } from '../src/pro/enterprise/server-session.ts'
import { Context as CordisContext } from '../upstream/deepseek-harness/vendor/cordis/lib/index.js'
import { TypertRegistry } from '../upstream/deepseek-harness/packages/typert/registry/lib/index.js'
import TypertGatewayService from '../upstream/deepseek-harness/packages/api/gateway/lib/index.js'
import * as TypertRegistryClient from '../upstream/deepseek-harness/packages/typert/registry/lib/client.node.js'
import * as GatewayClient from '../upstream/deepseek-harness/packages/api/gateway/lib/client.node.js'
import { assertObjectJsonSchema, assertSupportedJsonSchema } from '../upstream/deepseek-harness/packages/core/tools/lib/index.js'

const root = process.cwd()
const pluginDir = join(root, '.build', 'knowledge-plugin')
assert.ok(existsSync(join(pluginDir, 'package.json')), 'missing .build/knowledge-plugin/package.json')
assert.ok(existsSync(join(pluginDir, 'lib', 'index.js')), 'missing .build/knowledge-plugin/lib/index.js')
assert.ok(existsSync(join(pluginDir, 'lib', 'client.js')), 'missing .build/knowledge-plugin/lib/client.js')

const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
assert.equal(manifest.name, '@dsmatrix/plugin-knowledge')
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-gateway'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-commands'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-input-trigger'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-commands'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-input-trigger'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-session-panel'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))

const hostSource = readFileSync(join(pluginDir, 'lib', 'index.js'), 'utf8')
assert.doesNotMatch(hostSource, /from\s+["']@deepseek-ai\//, 'host bundle must have zero bare @deepseek-ai imports')
assert.ok(hostSource.includes('submitDocumentFromSession(sessionId,filePath,spaceId,targetRelPath'), 'minifyIdentifiers must be false')

const clientSource = readFileSync(join(pluginDir, 'lib', 'client.js'), 'utf8')
assert.match(clientSource, /^window\.__ModuleLoader__\.load\(\{\s*id:\s*['"]@dsmatrix\/plugin-knowledge['"]/)

// CSS static guardrails for knowledge-plugin client styles (docs/ui-design-guide.md)
const stylesSource = readFileSync(join(root, 'packages', 'knowledge-plugin', 'src', 'client', 'styles.ts'), 'utf8')
const cssMatch = /const CSS = `([\s\S]*?)`/u.exec(stylesSource)
assert.ok(cssMatch !== null, 'styles.ts must define CSS template literal')
const rawCss = cssMatch[1]
assert.doesNotMatch(rawCss, /#[0-9a-fA-F]{3,8}\b/, 'styles.ts must not contain hardcoded hex colors')
assert.doesNotMatch(rawCss, /\brgba?\s*\(/i, 'styles.ts must not contain hardcoded rgb/rgba colors')
assert.doesNotMatch(rawCss, /--dsw-static-/i, 'styles.ts must not reference --dsw-static-*')
assert.doesNotMatch(rawCss, /data-ds-dark-theme|\.dark\b/i, 'styles.ts must not contain dark theme selectors')
assert.doesNotMatch(rawCss, /::-webkit-scrollbar/i, 'styles.ts must not customize ::-webkit-scrollbar')
assert.doesNotMatch(rawCss, /:has\(/i, 'styles.ts must use explicit state classes instead of :has()')
for (const cssLine of rawCss.split(/\r?\n/)) {
  assert.equal(hasOnePxNeutralBorder(cssLine), false, `styles.ts neutral borders must use 0.5px: ${cssLine.trim()}`)
}
assert.doesNotMatch(rawCss, /--(?:border-subtle|bg-elevated|bg-hover|bg-subtle|fg-primary)\b/, 'styles.ts must not use non-DSW legacy variables')
for (const m of rawCss.matchAll(/border-radius:\s*([^;}]+)/gi)) {
  const val = m[1].trim()
  if (val === '0' || val === 'inherit') continue
  assert.ok(val.includes('var(--dsw-radius-') || /(?:50%|100%|999px|9999px)/.test(val), `styles.ts border-radius must use --dsw-radius-* or circular/pill value, found ${val}`)
}
for (const block of rawCss.matchAll(/\{([^{}]*border-radius:\s*[^;}]*(?:50%|100%|999px|9999px)[^{}]*)\}/gi)) {
  assert.match(block[1], /corner-shape:\s*round/, 'styles.ts circular/pill radii must pair with corner-shape: round')
}
{
  const kbClientDir = join(root, 'packages', 'knowledge-plugin', 'src', 'client')
  const collectKbTsx = (dir, prefix = '') => {
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...collectKbTsx(full, rel))
      else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push({ rel, full })
    }
    return out
  }
  const kbRawSelects = []
  const kbNativeTitles = []
  for (const { rel, full } of collectKbTsx(kbClientDir)) {
    const src = readFileSync(full, 'utf8')
    if (/<select\b/.test(src)) kbRawSelects.push(rel)
    for (const tag of scanJsxOpeningTags(src)) {
      if (tag.tagName !== 'iframe' && /(?<![.\w-])title\s*=(?!=)/.test(tag.attrsText)) {
        kbNativeTitles.push(`${rel}:L${tag.line}: <${tag.tagName} title=...>`)
      }
    }
  }
  assert.deepEqual(kbRawSelects, [], 'knowledge-plugin TSX must not use raw <select>:\n' + kbRawSelects.join('\n'))
  assert.deepEqual(kbNativeTitles, [], 'knowledge-plugin HTML elements must use Tooltip instead of native title:\n' + kbNativeTitles.join('\n'))
}
assert.match(rawCss, /\.dsh_kb_searchSnippet\s*\{[^}]*font-size:\s*11px;[^}]*line-height:\s*14px;/u, 'M6-14: .dsh_kb_searchSnippet must use paired 11px/14px typography scale')
for (const m of rawCss.matchAll(/font-weight\s*:\s*(\d+)/gi)) {
  assert.ok(Number(m[1]) <= 500, `styles.ts font-weight must be <= 500, found ${m[1]}`)
}
{
  // Strip @media (hover: hover) { ... } blocks and verify zero bare :hover remain.
  let stripped = ''
  let i = 0
  while (i < rawCss.length) {
    const idx = rawCss.indexOf('@media (hover: hover)', i)
    if (idx === -1) { stripped += rawCss.slice(i); break }
    stripped += rawCss.slice(i, idx)
    const open = rawCss.indexOf('{', idx)
    if (open === -1) break
    let depth = 0
    let j = open
    for (; j < rawCss.length; j += 1) {
      if (rawCss[j] === '{') depth += 1
      else if (rawCss[j] === '}') {
        depth -= 1
        if (depth === 0) { j += 1; break }
      }
    }
    i = j
  }
  assert.doesNotMatch(stripped, /:hover\b/, 'all :hover rules in styles.ts must be wrapped inside @media (hover: hover)')
}
// Verify resolveShareTargetPath prefers direct-write maintainPrefixes for directory maintainers and skips single-file prefixes
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: [] }, 'report.xlsx'), 'shared/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: ['finance/daily'] }, 'report.xlsx'), 'finance/daily/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'read', maintainPrefixes: [] }, 'report.xlsx'), 'shared/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: ['reports/spec.md'] }, 'report.xlsx', new Set(['reports/spec.md'])), 'shared/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: ['reports/spec.md', 'finance/daily'] }, 'report.xlsx', new Set(['reports/spec.md'])), 'finance/daily/report.xlsx')
// C5-2: single-file maintainPrefixes must not become default upload directory or subtree maintain root
const singleFileSpace = { permission: 'read', maintainPrefixes: ['reports/spec.md'], allowContributions: false }
const knownSingleFiles = new Set(['reports/spec.md'])
assert.equal(canMaintainKnowledgePath(singleFileSpace, 'reports/spec.md', knownSingleFiles), true)
assert.equal(canMaintainKnowledgePath(singleFileSpace, 'reports/spec.md/child.txt', knownSingleFiles), false)
assert.equal(canUploadToKnowledgePrefix(singleFileSpace, 'reports/spec.md', knownSingleFiles), false)
assert.equal(defaultKnowledgeUploadPrefix(singleFileSpace, knownSingleFiles), null)
assert.equal(defaultKnowledgeUploadPrefix({ permission: 'read', maintainPrefixes: ['reports/spec.md', 'finance/daily'], allowContributions: false }, knownSingleFiles), 'finance/daily')

console.log('✓ .build/knowledge-plugin manifest, ModuleLoader handshake, minifyIdentifiers: false, and CSS guardrails verified')

const work = mkdtempSync(join(tmpdir(), 'dsmatrix-kb-plugin-'))
let db
let app

try {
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
  db = await openDb(cfg.databaseUrl)
  app = await createApp({ config: cfg, db })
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
  // Mount TypertRegistry + TypertGatewayService after the knowledge plugin to verify deferred ctx.inject(['typert'])
  const typertFiber = hostCtx.plugin(TypertRegistry)
  const gatewayFiber = hostCtx.plugin(TypertGatewayService)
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
    const { formatRemoteError } = await import('../packages/knowledge-plugin/src/client/format.ts')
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

  const { canMaintainKnowledgePath, createKnowledgeRemoteDescriptors } = await import('../packages/knowledge-plugin/src/shared/types.ts')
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
  await new Promise(r => setTimeout(r, 40))
  const clientFiber2 = clientCtx.plugin(clientMod)
  await new Promise(r => setTimeout(r, 80))
  assert.ok(clientCtx.get('remote:knowledge'), 'hot remount succeeded without duplicate mount error')
  await clientFiber2.dispose()

  await hostFiber.dispose()
  await gatewayFiber.dispose()
  await typertFiber.dispose()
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
  const selectionMod = await import('../packages/knowledge-plugin/src/client/selection.ts')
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
    const storeMod = await import('../packages/knowledge-plugin/src/client/store.ts')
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

  // 6. Real Electron + Playwright E2E UI test for Plan A (commandUi -> modal -> active chip -> SessionPanel section -> KnowledgePanel quick-attach)
  {
    const uiThemeDir = join(root, 'upstream', 'deepseek-harness', 'packages', 'client', 'ui-theme', 'src', 'styles')
    const themeCss = ['base.css', 'design-platform.css', 'corner-shape.css', 'focus.css', 'scrollbar.css']
      .map(name => readFileSync(join(uiThemeDir, name), 'utf8'))
      .join('\n')
    const sessionPanelCss = readFileSync(
      join(root, 'upstream', 'deepseek-harness', 'packages', 'client', 'ui-session-panel', 'src', 'client', 'SessionPanel.module.css'),
      'utf8',
    )
    const upstreamReq = createRequire(join(root, 'upstream', 'deepseek-harness', 'packages', 'client', 'ui-primitives', 'package.json'))
    const reactEntry = upstreamReq.resolve('react')
    const reactDomEntry = upstreamReq.resolve('react-dom')
    const reactDomClientEntry = upstreamReq.resolve('react-dom/client')
    const reactJsxRuntimeEntry = upstreamReq.resolve('react/jsx-runtime')
    const uiBundleOut = join(work, 'kb-ui-harness.js')
    await build({
      stdin: {
        contents: `
          import React, { useMemo } from 'react'
          import { createRoot } from 'react-dom/client'
          import { Context as CordisContext, Service as CordisService } from './upstream/deepseek-harness/vendor/cordis/lib/index.js'
          import { AttachModal } from './packages/knowledge-plugin/src/client/components/AttachModal.tsx'
          import { AttachPicker } from './packages/knowledge-plugin/src/client/components/AttachPicker.tsx'
          import { KnowledgePanel } from './packages/knowledge-plugin/src/client/components/KnowledgePanel.tsx'
          import { SessionKnowledgeSection, SessionKnowledgeSectionActions } from './packages/knowledge-plugin/src/client/components/SessionKnowledgeSection.tsx'
          import { ensureStyles } from './packages/knowledge-plugin/src/client/styles.ts'
          import { KnowledgeClientStore } from './packages/knowledge-plugin/src/client/store.ts'
          import { zh } from './packages/knowledge-plugin/src/client/locales.ts'

          ensureStyles()
          const spaces = [
            {
              id: 'sp-1',
              slug: 'product-c1',
              name: '产品材料',
              spaceType: 'project',
              isManager: true,
              permission: 'maintain',
              syncPolicy: 'auto',
              subscribed: true,
              status: 'synced',
              fileCount: 4,
              totalBytes: 68000000,
              syncedFiles: 4,
            },
            {
              id: 'sp-2',
              slug: 'specs',
              name: '研发规范',
              permission: 'read',
              syncPolicy: 'auto',
              subscribed: true,
              allowContributions: false,
              maintainPrefixes: ['backend'],
              status: 'synced',
              fileCount: 55,
              totalBytes: 1200000,
              syncedFiles: 55,
            },
            {
              id: 'sp-3',
              slug: 'single-acl',
              name: '单文件授权',
              permission: 'read',
              syncPolicy: 'auto',
              subscribed: true,
              allowContributions: false,
              maintainPrefixes: ['reports/spec.md'],
              status: 'synced',
              fileCount: 1,
              totalBytes: 256,
              syncedFiles: 1,
            },
            {
              id: 'sp-4',
              slug: 'opt-cloud',
              name: '云端可选库',
              permission: 'read',
              syncPolicy: 'optional',
              subscribed: false,
              allowContributions: false,
              status: 'idle',
              fileCount: 0,
              totalBytes: 0,
              syncedFiles: 0,
            },
          ]
          const noiseEntries = Array.from({ length: 55 }, (_, idx) => ({
            kind: 'file',
            id: 'd-noise-' + idx,
            spaceId: 'sp-2',
            slug: 'specs',
            relPath: 'backend/spec-45652-' + idx + '.md',
            absPath: '/kb/specs/backend/spec-45652-' + idx + '.md',
            name: 'spec-45652-' + idx + '.md',
            sizeBytes: 1024,
          }))
          const tree = {
            'sp-1:': [
              { kind: 'directory', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标', absPath: '/kb/product-c1/国标', name: '国标', sizeBytes: 0 },
              { kind: 'file', id: 'd-wp', spaceId: 'sp-1', slug: 'product-c1', relPath: '产品白皮书.pdf', absPath: '/kb/product-c1/产品白皮书.pdf', name: '产品白皮书.pdf', sizeBytes: 2457600 },
            ],
            'sp-1:国标': [
              { kind: 'file', id: 'd-1', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf', absPath: '/kb/product-c1/国标/1.pdf', name: 'GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf', sizeBytes: 15400000 },
              { kind: 'file', id: 'd-2', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45652-2025《网络安全技术 生成式人工智能预训练和优化训练数据安全规范》.pdf', absPath: '/kb/product-c1/国标/2.pdf', name: 'GBT 45652-2025《网络安全技术 生成式人工智能预训练和优化训练数据安全规范》.pdf', sizeBytes: 560000 },
              { kind: 'file', id: 'd-3', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45654-2025《网络安全技术 生成式人工智能服务安全基本要求》.pdf', absPath: '/kb/product-c1/国标/3.pdf', name: 'GBT 45654-2025《网络安全技术 生成式人工智能服务安全基本要求》.pdf', sizeBytes: 38800000 },
            ],
            'sp-2:': [
              { kind: 'directory', spaceId: 'sp-2', slug: 'specs', relPath: 'backend', absPath: '/kb/specs/backend', name: 'backend', sizeBytes: 0 },
            ],
            'sp-2:backend': noiseEntries.slice(0, 5),
            'sp-3:': [
              { kind: 'directory', spaceId: 'sp-3', slug: 'single-acl', relPath: 'reports', absPath: '/kb/single-acl/reports', name: 'reports', sizeBytes: 0 },
            ],
            'sp-3:reports': [
              { kind: 'file', id: 'd-single', spaceId: 'sp-3', slug: 'single-acl', relPath: 'reports/spec.md', absPath: '/kb/single-acl/reports/spec.md', name: 'spec.md', sizeBytes: 256 },
            ],
          }
          const db = { workspace: new Map(), session: new Map() }
          const dedupe = (items) => {
            const seen = new Map()
            for (const item of items) seen.set(item.spaceId + '\\0' + item.kind + '\\0' + item.relPath, item)
            return [...seen.values()]
          }
          const t = (key, params) => {
            let text = zh[key] ?? key
            if (params) {
              for (const [k, v] of Object.entries(params)) text = text.replaceAll('{' + k + '}', String(v))
            }
            return text
          }
          const snapshot = {
            enabled: true,
            knowledgeDir: '/kb',
            syncing: false,
            spaces,
            creationPolicy: {
              enabled: true,
              allowedSpaceTypes: ['project'],
              crossDeptAllowed: false,
              maxSpacesPerCreator: 10,
              createdCount: 1,
            },
            updatedAt: 1,
          }
          const rpcCounts = {
            listEntries: 0,
            listSpaceDocuments: 0,
            searchFiles: 0,
            abortUpload: 0,
            setFolderSharers: 0,
            getOrgPicker: 0,
            createSpace: 0,
            updateSpace: 0,
            archiveSpace: 0,
            updateSpaceMembers: 0,
          }
          window.__kbRpcCounts = rpcCounts
          window.__kbLastSharersPayload = null
          window.__kbLastCreateSpacePayload = null
          window.__kbLastUpdateMembersPayload = null
          window.__kbLastUpdateSpacePayload = null
          let failNextSetSharers = true
          let failNextListMembers = false
          const snapshotListeners = new Set()
          const pushSnapshot = (nextSnap) => {
            Object.assign(snapshot, nextSnap, { updatedAt: snapshot.updatedAt + 1 })
            for (const notify of snapshotListeners) notify({ ...snapshot })
          }
          window.__kbFailNextListMembers = () => { failNextListMembers = true }
          window.__kbSetMaxSpaces = (max) => {
            pushSnapshot({ creationPolicy: { ...snapshot.creationPolicy, maxSpacesPerCreator: max } })
          }
          let folderPermsState = [
            { id: 'fp-stale', pathPrefix: '国标', targetType: 'user', targetId: 'u-removed', permission: 'maintain' },
            { id: 'fp-promoted', pathPrefix: '国标', targetType: 'user', targetId: 'u-mnt', permission: 'maintain' },
          ]
          let spaceMembersFixture = [
            { id: 'u-mgr', name: '王五', email: 'wang@test.local', departmentId: 'd-1', departmentName: '产品部', spacePermission: 'manage' },
            { id: 'u-mnt', name: '李四', email: 'li@test.local', departmentId: 'd-1', departmentName: '产品部', spacePermission: 'maintain' },
            { id: 'u-mem', name: '张三', email: 'zhang@test.local', departmentId: 'd-2', departmentName: '研发部', spacePermission: 'read' },
          ]
          const orgPickerFixture = {
            departments: [
              { id: 'd-1', name: '产品部', parentId: null },
              { id: 'd-2', name: '研发部', parentId: null },
            ],
            users: [
              { id: 'u-mnt', name: '李四', email: 'li@test.local', departmentId: 'd-1' },
              { id: 'u-mem', name: '张三', email: 'zhang@test.local', departmentId: 'd-2' },
              { id: 'u-new', name: '赵六', email: 'zhao@test.local', departmentId: 'd-1' },
            ],
            crossDeptAllowed: false,
          }
          const remote = {
            getSnapshot: async () => ({ ok: true, value: { ...snapshot } }),
            watch: async function* (signal) {
              yield { ...snapshot }
              while (!signal?.aborted) {
                const next = await new Promise((resolveFn) => {
                  const onUpdate = (val) => {
                    snapshotListeners.delete(onUpdate)
                    resolveFn(val)
                  }
                  snapshotListeners.add(onUpdate)
                  signal?.addEventListener('abort', () => {
                    snapshotListeners.delete(onUpdate)
                    resolveFn(null)
                  }, { once: true })
                })
                if (next !== null) yield next
              }
            },
            listEntries: async (spaceId, prefix = '') => {
              rpcCounts.listEntries += 1
              return { ok: true, value: tree[spaceId + ':' + prefix] ?? [] }
            },
            listSpaceDocuments: async (spaceId) => {
              rpcCounts.listSpaceDocuments += 1
              return {
                ok: true,
                value: spaceId === 'sp-3'
                  ? [{ id: 'd-single', relPath: 'reports/spec.md', title: 'spec.md', mimeType: 'text/markdown', sizeBytes: 256, version: 1 }]
                  : [],
              }
            },
            listSubmissions: async () => ({ ok: true, value: [] }),
            listSpaceMembers: async () => {
              if (failNextListMembers) {
                failNextListMembers = false
                return { ok: false, error: { code: 'kb_load_fail', message: '成员加载失败' } }
              }
              return { ok: true, value: spaceMembersFixture }
            },
            listFolderPermissions: async () => ({ ok: true, value: folderPermsState }),
            setFolderSharers: async (spaceId, pathPrefix, userIds) => {
              rpcCounts.setFolderSharers += 1
              window.__kbLastSharersPayload = { spaceId, pathPrefix, userIds: [...userIds] }
              if (failNextSetSharers) {
                failNextSetSharers = false
                return { ok: false, error: { code: 'kb_save_conflict', message: '目录分享人保存冲突' } }
              }
              folderPermsState = [
                ...folderPermsState.filter(p => p.pathPrefix !== pathPrefix),
                ...userIds.map((uid, idx) => ({
                  id: 'fp-' + idx,
                  pathPrefix,
                  targetType: 'user',
                  targetId: uid,
                  permission: 'maintain',
                })),
              ]
              return { ok: true, value: { ok: true } }
            },
            getOrgPicker: async () => {
              rpcCounts.getOrgPicker += 1
              return { ok: true, value: orgPickerFixture }
            },
            createSpace: async (payload) => {
              rpcCounts.createSpace += 1
              window.__kbLastCreateSpacePayload = payload
              const created = {
                id: 'sp-created',
                slug: payload.slug,
                name: payload.name,
                description: payload.description,
                spaceType: 'project',
                isManager: true,
                permission: 'maintain',
                syncPolicy: payload.syncPolicy ?? 'auto',
                subscribed: true,
                allowContributions: payload.allowContributions !== false,
                status: 'synced',
                fileCount: 0,
                totalBytes: 0,
                syncedFiles: 0,
              }
              tree['sp-created:'] = []
              pushSnapshot({
                spaces: [...snapshot.spaces, created],
                creationPolicy: { ...snapshot.creationPolicy, createdCount: snapshot.creationPolicy.createdCount + 1 },
              })
              return { ok: true, value: { space: created, snapshot: { ...snapshot } } }
            },
            updateSpace: async (spaceId, patch) => {
              rpcCounts.updateSpace += 1
              window.__kbLastUpdateSpacePayload = { spaceId, patch }
              const nextSpaces = snapshot.spaces.map(s => (s.id === spaceId ? {
                ...s,
                ...(patch.name !== undefined ? { name: patch.name } : {}),
                ...(patch.description !== undefined ? { description: patch.description ?? undefined } : {}),
                ...(patch.syncPolicy !== undefined ? { syncPolicy: patch.syncPolicy } : {}),
                ...(patch.allowContributions !== undefined ? { allowContributions: patch.allowContributions } : {}),
              } : s))
              pushSnapshot({ spaces: nextSpaces })
              const updated = nextSpaces.find(s => s.id === spaceId)
              return { ok: true, value: { space: updated, snapshot: { ...snapshot } } }
            },
            archiveSpace: async (spaceId) => {
              rpcCounts.archiveSpace += 1
              pushSnapshot({
                spaces: snapshot.spaces.filter(s => s.id !== spaceId),
                creationPolicy: { ...snapshot.creationPolicy, createdCount: Math.max(0, snapshot.creationPolicy.createdCount - 1) },
              })
              return { ok: true, value: { ok: true, snapshot: { ...snapshot } } }
            },
            updateSpaceMembers: async (spaceId, members) => {
              rpcCounts.updateSpaceMembers += 1
              window.__kbLastUpdateMembersPayload = { spaceId, members }
              spaceMembersFixture = [
                spaceMembersFixture[0],
                ...members.map((m) => {
                  const u = orgPickerFixture.users.find(item => item.id === m.userId)
                  return {
                    id: m.userId,
                    name: u?.name ?? m.userId,
                    email: u?.email,
                    departmentId: u?.departmentId ?? null,
                    spacePermission: m.permission,
                  }
                }),
              ]
              return { ok: true, value: spaceMembersFixture }
            },
            abortUpload: async () => {
              rpcCounts.abortUpload += 1
              return { ok: true, value: true }
            },
            searchFiles: async (q, limit = 50, spaceId) => {
              rpcCounts.searchFiles += 1
              const ql = q.toLowerCase()
              const unsyncedCloudEntry = {
                kind: 'file',
                id: 'd-cloud-1',
                spaceId: 'sp-4',
                slug: 'opt-cloud',
                relPath: 'handbook/cloud-guide.md',
                absPath: '/kb/opt-cloud/handbook/cloud-guide.md',
                name: 'cloud-guide.md',
                sizeBytes: 512,
                snippet: 'CloudOnlySearchToken excerpt',
                synced: false,
              }
              const all = [...noiseEntries, ...tree['sp-1:'].filter(e => e.kind === 'file'), ...tree['sp-1:国标'], unsyncedCloudEntry]
              return {
                ok: true,
                value: all
                  .filter(e => (!spaceId || e.spaceId === spaceId) && (e.name.toLowerCase().includes(ql) || e.relPath.toLowerCase().includes(ql) || (e.snippet && e.snippet.toLowerCase().includes(ql))))
                  .slice(0, limit),
              }
            },
            getAttachments: async (sid, ws) => {
              const w = ws ? (db.workspace.get(ws) ?? []) : []
              const s = sid ? (db.session.get(sid) ?? []) : []
              return { ok: true, value: { workspace: w, session: s, effective: dedupe([...w, ...s]) } }
            },
            setAttachments: async (scope, key, items) => {
              const bucket = scope === 'workspace' ? db.workspace : db.session
              if (items.length === 0) bucket.delete(key)
              else bucket.set(key, items)
              return { ok: true, value: items }
            },
          }
          const rootCtx = new CordisContext()
          class RemoteSvc extends CordisService {
            constructor(c) {
              super(c, 'remote')
              this.$stream = (opts) => {
                const controller = new AbortController()
                return {
                  dispose() {
                    controller.abort()
                  },
                  async *[Symbol.asyncIterator]() {
                    const source = opts.open(controller.signal)
                    for await (const value of source) {
                      if (controller.signal.aborted) break
                      yield { value, accept() {} }
                    }
                  },
                }
              }
            }
          }
          class KnowledgeRemoteSvc extends CordisService {
            constructor(c) {
              super(c, 'remote:knowledge')
              Object.assign(this, remote)
            }
          }
          class SessionsSvc extends CordisService {
            constructor(c) {
              super(c, 'sessions')
              this.list = { getSnapshot: () => ({ ids: ['s-1'], byId: { 's-1': { cwd: '/repo/demo' } }, projectionsBySession: {} }) }
            }
          }
          class SidebarRightSvc extends CordisService {
            constructor(c) {
              super(c, 'sidebarRight')
              this.openResource = () => {}
              this.mounted = { getSnapshot: () => 's-1' }
            }
          }
          new RemoteSvc(rootCtx)
          new KnowledgeRemoteSvc(rootCtx)
          new SessionsSvc(rootCtx)
          new SidebarRightSvc(rootCtx)
          const ctx = rootCtx.extend({})
          window.__kbCordisProxyVerified = (ctx.remote.knowledge !== ctx.remote.knowledge) && (ctx.get('sidebarRight') !== ctx.get('sidebarRight'))
          const store = new KnowledgeClientStore(ctx)
          void store.start()
          function App() {
            const stableCtx = useMemo(() => ctx, [])
            return (
              <div className="host-layout">
                <div className="host-main">
                  <aside className="panel" data-session-panel="docked">
                    <section className="section" data-session-panel-section="environment">
                      <div className="head"><h2 className="titleHeading"><span className="title">环境</span></h2></div>
                      <div className="body"><div data-slot="env"><div data-session-panel-row=""><span data-row-part="body"><span data-row-part="content">demo</span></span></div></div></div>
                    </section>
                    <section className="section" data-session-panel-section="dsmatrix-knowledge">
                      <div className="head">
                        <h2 className="titleHeading"><span className="title">{t('section.title')}</span></h2>
                        <div className="actions"><div data-slot="actions"><SessionKnowledgeSectionActions sessionId="s-1" ctx={stableCtx} store={store} t={t} /></div></div>
                        <span className="grip" aria-hidden="true" data-session-panel-grip="">≡</span>
                      </div>
                      <div className="body">
                        <div data-slot="kb"><SessionKnowledgeSection sessionId="s-1" ctx={stableCtx} store={store} t={t} /></div>
                      </div>
                    </section>
                    <section className="section" data-session-panel-section="subagents">
                      <div className="head">
                        <h2 className="titleHeading"><span className="title">Subagents</span></h2>
                        <span className="grip" aria-hidden="true" data-session-panel-grip="">≡</span>
                      </div>
                      <div className="body">
                        <div data-session-panel-activities=""><div data-session-panel-row=""><span data-row-part="body"><span data-row-part="content">worker-1</span></span></div></div>
                      </div>
                    </section>
                  </aside>
                  <div className="composer-bar">
                    <div className="composer-tools">
                      <button type="button" className="composer-plus" aria-label="添加命令" onClick={() => store.openAttachModal('s-1')}>+</button>
                      <span className="composer-fake-pill">工作区内修改</span>
                      <AttachPicker sessionId="s-1" ctx={stableCtx} store={store} t={t} />
                    </div>
                  </div>
                </div>
                <div className="host-rightbar">
                  <KnowledgePanel sessionId="s-1" ctx={stableCtx} store={store} t={t} />
                </div>
                <AttachModal ctx={stableCtx} store={store} t={t} />
              </div>
            )
          }
          createRoot(document.getElementById('root')).render(<App />)
        `,
        resolveDir: root,
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      alias: {
        react: reactEntry,
        'react-dom': reactDomEntry,
        'react-dom/client': reactDomClientEntry,
        'react/jsx-runtime': reactJsxRuntimeEntry,
      },
      outfile: uiBundleOut,
      logLevel: 'silent',
    })
    const uiJs = readFileSync(uiBundleOut, 'utf8')
    const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>${themeCss}
${sessionPanelCss}
body { margin: 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); }
.host-layout { display: grid; grid-template-columns: minmax(0, 1fr) 360px; height: 100vh; width: 100vw; overflow: hidden; }
.host-main { position: relative; display: flex; flex-direction: column; justify-content: flex-end; padding: 20px; background: var(--dsw-alias-bg-base); }
.host-main .panel { position: absolute; top: 16px; right: 16px; width: 300px; max-height: calc(100vh - 160px); }
.host-rightbar { border-left: 0.5px solid var(--dsw-alias-border-l3); height: 100vh; overflow: hidden; background: var(--dsw-alias-bg-base); }
.composer-bar { border-radius: var(--dsw-radius-panel); background: var(--dsw-specific-input-major); box-shadow: var(--dsw-elevation-soft); padding: 44px 14px 10px; }
.composer-tools { display: flex; align-items: center; gap: 10px; container-type: inline-size; }
.composer-plus { width: 32px; height: 32px; border: 0; border-radius: 999px; corner-shape: round; background: var(--dsw-specific-selector); color: var(--dsw-alias-label-primary); font-size: 16px; cursor: pointer; }
.composer-fake-pill { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-secondary); padding: 4px 8px; }
</style></head><body><div id="root"></div><script>${uiJs}</script></body></html>`
    const uiServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    })
    await new Promise(resolveFn => uiServer.listen(0, '127.0.0.1', resolveFn))
    const uiPort = uiServer.address().port
    const mainScript = join(work, 'kb-ui-main.cjs')
    writeFileSync(mainScript, `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(work, 'kb-ui-chromium'))});
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1280, height: 800, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(${JSON.stringify(`http://127.0.0.1:${uiPort}/`)});
});
`)
    let uiBrowser
    try {
      const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
      uiBrowser = await electron.launch({
        args: headlessLinux ? ['--ozone-platform=headless', mainScript] : [mainScript],
        env: sanitizedElectronEnv({}),
        cwd: root,
      })
      const page = await uiBrowser.firstWindow()
      const pageErrors = []
      page.on('pageerror', err => pageErrors.push(err))

      const plusBtn = page.getByRole('button', { name: '添加命令' })
      await plusBtn.waitFor({ timeout: 20_000 })

      // Initial state: zero references -> NO button in input.left, NO rows in session panel
      assert.equal(await page.getByRole('button', { name: '附加企业知识库引用' }).count(), 0, 'input.left must render nothing when 0 references are attached')
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 0, 'session panel section must render no rows when empty')

      // Open modal via command menu entry -> select root -> expand 国标 -> uncheck 1 -> session scope add 产品白皮书.pdf -> apply
      await plusBtn.click()
      const dialog = page.getByRole('dialog', { name: '附加知识库引用' })
      await dialog.waitFor()
      const spaceCb = dialog.getByRole('checkbox', { name: '产品材料' })
      await spaceCb.waitFor()
      await spaceCb.check()
      await dialog.locator('[data-kb-node="space:sp-1"]').getByRole('button', { name: '展开' }).click()
      await dialog.locator('[data-kb-node="dir:sp-1:国标"]').getByRole('button', { name: '展开' }).click()
      const gb1Cb = dialog.getByRole('checkbox', { name: 'GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf' })
      await gb1Cb.waitFor()
      await gb1Cb.uncheck()
      await dialog.getByRole('tab', { name: /仅当前会话/ }).click()
      await dialog.getByRole('checkbox', { name: '产品白皮书.pdf' }).check()
      await dialog.getByRole('button', { name: '应用附加' }).click()
      await dialog.waitFor({ state: 'hidden' })

      // Active-state chip appears with deduped count 3, session panel shows 3 native rows + read-only count 3
      const activeChip = page.getByRole('button', { name: '附加企业知识库引用' })
      await activeChip.waitFor()
      assert.equal(await activeChip.locator('[data-kb-count]').textContent(), '3')
      await page.locator('[data-kb-panel-row]').nth(2).waitFor()
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 3)
      assert.equal(await page.locator('[data-kb-section-count]').textContent(), '3')

      // Verify hovering section header hides read-only .actions in multi-section panel while bottom manage row stays visible & clickable
      const kbSection = page.locator('[data-session-panel-section="dsmatrix-knowledge"]')
      await kbSection.locator('.head').hover()
      const actionsVisibility = await kbSection.locator('.actions').evaluate(el => getComputedStyle(el).visibility)
      assert.equal(actionsVisibility, 'hidden', 'upstream SessionPanel hides .actions on hover when multiple sortable sections exist')
      assert.equal(await kbSection.locator('[data-kb-panel-manage] button').isVisible(), true, 'bottom manage row stays reachable on hover')

      // Remove one item from SessionPanel -> chip count updates to 2
      await page.getByRole('button', { name: '移除引用: 产品材料/产品白皮书.pdf' }).click()
      await page.waitForFunction(() => document.querySelector('[data-kb-count]')?.textContent === '2')
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 2)
      assert.equal(await page.locator('[data-kb-section-count]').textContent(), '2')

      // Right sidebar KnowledgePanel: verify project space & manager role badges, folder sharer modal, expand 国标, and quick-attach
      const rightbar = page.locator('.host-rightbar')
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge', { hasText: '项目空间' }).waitFor()
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge.is-ok', { hasText: '空间管理员' }).waitFor()
      const dirSharersBtn = rightbar.getByRole('button', { name: '配置分享人（已指定 2 人）: 国标' })
      await dirSharersBtn.waitFor()
      await dirSharersBtn.click()
      const sharersModal = page.getByRole('dialog', { name: '配置文件夹分享人' })
      await sharersModal.waitFor()
      assert.equal(
        await sharersModal.evaluate(el => el.closest('.host-rightbar') === null && el.parentElement?.parentElement === document.body),
        true,
        'sharers modal must mount into document.body via createPortal outside rightbar stacking context',
      )
      await sharersModal.getByText('王五').waitFor()
      await sharersModal.locator('.dsh_kb_badge.is-ok', { hasText: '空间管理员' }).waitFor()
      await sharersModal.locator('.dsh_kb_badge', { hasText: '可维护' }).waitFor()
      assert.equal(
        await sharersModal.locator('.dsh_kb_footerSummary').textContent(),
        '已选 0 项',
        'stale/removed and promoted space-maintainer IDs must be filtered out from selectedIds',
      )
      // First save fails -> error renders visibly inside modal alert without closing dialog
      const memberCb = sharersModal.locator('label.dsh_kb_memberRow', { hasText: '张三' }).locator('input[type="checkbox"]')
      await memberCb.check()
      await sharersModal.getByRole('button', { name: '保存' }).click()
      await sharersModal.getByRole('alert').filter({ hasText: '目录分享人保存冲突' }).waitFor()
      assert.equal(await sharersModal.isVisible(), true, 'sharers modal stays open when save fails')
      // Retry save succeeds -> payload only contains active read-only member u-mem
      await sharersModal.getByRole('button', { name: '保存' }).click()
      await sharersModal.waitFor({ state: 'hidden' })
      await rightbar.locator('[data-kb-panel-node="dir:sp-1:国标"] .dsh_kb_sharerCount', { hasText: '1' }).waitFor()
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.setFolderSharers), 2, 'KnowledgePanel sharers modal retries setFolderSharers')
      assert.deepEqual(
        await page.evaluate(() => window.__kbLastSharersPayload),
        { spaceId: 'sp-1', pathPrefix: '国标', userIds: ['u-mem'] },
        'setFolderSharers must submit target spaceId and filtered selectable userIds only',
      )

      await rightbar.locator('[data-kb-panel-node="dir:sp-1:国标"]').getByRole('button', { name: '国标', exact: true }).click()
      const folderUploadBtn = rightbar.getByRole('button', { name: '上传到此目录: 国标' })
      await folderUploadBtn.waitFor()
      const quickAttachBtn = rightbar.getByRole('button', { name: '附加到当前对话: GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf' })
      await quickAttachBtn.waitFor()

      // Verify self-contained Tooltip renders on hover of pure icon button
      const searchToggleBtn = rightbar.getByRole('button', { name: '搜索文档' })
      await searchToggleBtn.hover()
      const tooltipEl = page.getByRole('tooltip', { name: '搜索文档' })
      await tooltipEl.waitFor()

      // Save optional screenshots showing active chip, populated SessionPanel, and attached/unattached KnowledgePanel rows
      const shotsDir = process.env.DSMATRIX_KB_UI_SHOTS_DIR
      if (shotsDir) {
        mkdirSync(shotsDir, { recursive: true })
        await page.waitForTimeout(200)
        await page.screenshot({ path: join(shotsDir, 'kb-plan-a-light.png') })
        await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
        await page.waitForTimeout(200)
        await page.screenshot({ path: join(shotsDir, 'kb-plan-a-dark.png') })
        await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
      }

      await quickAttachBtn.click()
      await page.waitForFunction(() => document.querySelector('[data-kb-count]')?.textContent === '1')
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 1)
      assert.ok((await page.locator('[data-kb-panel-row]').textContent())?.includes('国标'))

      // Right sidebar inline search filters by activeSpaceId (finds sp-1 result even though sp-2 has 55 matching files)
      await searchToggleBtn.click()
      const rightSearch = rightbar.getByRole('textbox', { name: '搜索文档…' })
      await rightSearch.fill('45652')
      await rightbar.locator('[data-kb-search-node="sp-1:国标/GBT 45652-2025《网络安全技术 生成式人工智能预训练和优化训练数据安全规范》.pdf"] .dsh_kb_panelRowMain').waitFor()
      await rightbar.getByRole('button', { name: '清空搜索' }).click()
      await searchToggleBtn.click()

      // Verify maintainPrefixes-only read space (sp-2) shows department + read badges, exposes toolbar upload button, and hides folder sharers
      await rightbar.getByRole('tab', { name: '研发规范' }).click()
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge', { hasText: '部门空间' }).waitFor()
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge', { hasText: '只读' }).waitFor()
      await rightbar.getByRole('button', { name: '上传文档' }).waitFor()
      assert.equal(await rightbar.getByRole('button', { name: /配置分享人/ }).count(), 0, 'non-manager space must not render folder sharers button')
      const fileInputMultiple = await rightbar.locator('input[type="file"]').getAttribute('multiple')
      assert.notEqual(fileInputMultiple, null, 'knowledge panel file input must allow multiple files')

      // C5-2: single-file maintainPrefixes (sp-3: reports/spec.md) must NOT expose toolbar upload button
      await rightbar.getByRole('tab', { name: '单文件授权' }).click()
      await rightbar.locator('[data-kb-panel-node="dir:sp-3:reports"]').waitFor()
      assert.equal(await rightbar.getByRole('button', { name: '上传文档' }).count(), 0, 'C5-2: single-file maintainPrefixes must not become default upload directory')

      // Unsynced optional space (sp-4): inline search must render server hits with unsynced badge and NO Pin button
      await rightbar.getByRole('tab', { name: '云端可选库' }).click()
      await rightbar.getByText('该可选知识空间尚未同步到本地').waitFor()
      await rightbar.getByRole('button', { name: '搜索文档' }).click()
      await rightbar.getByRole('textbox', { name: '搜索文档…' }).fill('CloudOnlySearchToken')
      const unsyncedRow = rightbar.locator('[data-kb-search-node="sp-4:handbook/cloud-guide.md"]')
      await unsyncedRow.waitFor()
      await unsyncedRow.locator('.dsh_kb_unsyncedBadge').waitFor()
      assert.equal(await unsyncedRow.locator('.dsh_kb_rowActBtn').count(), 0, 'unsynced search hit must not render Pin or Delete buttons')
      await rightbar.getByRole('button', { name: '清空搜索' }).click()
      await rightbar.getByRole('button', { name: '搜索文档' }).click()

      // Open modal via SessionPanel bottom manage row, verify drag-out release does not close, then Escape closes
      await kbSection.locator('[data-kb-panel-manage]').getByRole('button', { name: '管理知识库引用' }).click()
      await dialog.waitFor()
      const overflow = await dialog.evaluate(el => el.scrollWidth > el.clientWidth + 1)
      assert.equal(overflow, false, 'attach modal must not overflow horizontally')
      const box = await dialog.boundingBox()
      assert.ok(box !== null)
      await page.mouse.move(box.x + box.width / 2, box.y + 24)
      await page.mouse.down()
      await page.mouse.move(4, 4)
      await page.mouse.up()
      assert.equal(await dialog.isVisible(), true, 'dragging from inside modal to backdrop must not close modal')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })

      // Self-service project space UI flow: dirty close guard -> create -> members load failure guard -> members save -> settings -> archive confirm -> quota tooltip reachability
      await rightbar.getByRole('button', { name: '新建项目空间' }).click()
      const createDialog = page.getByRole('dialog', { name: '新建项目空间' })
      await createDialog.waitFor()
      await createDialog.getByPlaceholder('例如：Q4 客户交付项目').fill('待放弃草稿')
      await page.keyboard.press('Escape')
      await createDialog.getByRole('button', { name: '放弃更改' }).waitFor()
      assert.equal(await createDialog.isVisible(), true, 'Escape on dirty create form must show discard bar instead of closing immediately')
      await createDialog.getByRole('button', { name: '放弃更改' }).click()
      await createDialog.waitFor({ state: 'hidden' })

      await rightbar.getByRole('button', { name: '新建项目空间' }).click()
      await createDialog.waitFor()
      await createDialog.getByPlaceholder('例如：Q4 客户交付项目').fill('客户交付方案')
      assert.equal(await createDialog.getByPlaceholder('小写字母、数字和连字符').count(), 0, 'slug input must stay collapsed under advanced options by default')
      await createDialog.getByRole('button', { name: /高级选项：目录标识与同步策略/u }).click()
      const autoSlugVal = await createDialog.getByPlaceholder('小写字母、数字和连字符').inputValue()
      assert.ok(autoSlugVal.length > 0 && /^[a-z0-9-]+$/.test(autoSlugVal), `expected valid auto slug, got "${autoSlugVal}"`)
      await createDialog.getByRole('button', { name: '创建项目空间' }).click()
      await createDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.createSpace), 1)
      await rightbar.getByRole('tab', { name: '客户交付方案' }).waitFor()

      await page.evaluate(() => window.__kbFailNextListMembers())
      await rightbar.getByRole('button', { name: '空间成员' }).click()
      const membersDialog = page.getByRole('dialog', { name: '管理项目空间成员' })
      await membersDialog.waitFor()
      await membersDialog.getByRole('alert').waitFor()
      assert.equal(await membersDialog.getByRole('button', { name: '保存' }).isDisabled(), true, 'members Save button must stay disabled when loading members fails')
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.updateSpaceMembers), 0)
      await membersDialog.getByRole('button', { name: '取消' }).click()
      await membersDialog.waitFor({ state: 'hidden' })

      await rightbar.getByRole('button', { name: '空间成员' }).click()
      await membersDialog.waitFor()
      await membersDialog.getByRole('checkbox', { name: '赵六' }).check()
      await membersDialog.getByRole('button', { name: '保存' }).click()
      await membersDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.updateSpaceMembers), 1)
      assert.ok((await page.evaluate(() => window.__kbLastUpdateMembersPayload.members)).some(m => m.userId === 'u-new'))

      await page.evaluate(() => window.__kbSetMaxSpaces(2))
      const createQuotaBtn = rightbar.getByRole('button', { name: '新建项目空间' })
      assert.equal(await createQuotaBtn.getAttribute('aria-disabled'), 'true')
      assert.equal(await createQuotaBtn.getAttribute('disabled'), null, 'quota-disabled create button must remain hoverable for Tooltip')
      await createQuotaBtn.hover()
      await page.getByRole('tooltip').filter({ hasText: '上限' }).waitFor()
      await page.mouse.move(10, 10)
      await page.evaluate(() => window.__kbSetMaxSpaces(10))

      await rightbar.getByRole('button', { name: '空间设置' }).click()
      const settingsDialog = page.getByRole('dialog', { name: '空间设置' })
      await settingsDialog.waitFor()
      await settingsDialog.getByLabel('空间名称').fill('客户交付方案 v2')
      await settingsDialog.getByPlaceholder('简要说明项目目标或资料范围（最多 500 字）').fill('更新后的说明')
      await settingsDialog.getByRole('button', { name: '保存' }).click()
      await settingsDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.updateSpace), 1)
      assert.equal(await page.evaluate(() => window.__kbLastUpdateSpacePayload.patch.name), '客户交付方案 v2')
      assert.equal(await page.evaluate(() => window.__kbLastUpdateSpacePayload.patch.description), '更新后的说明')
      await rightbar.getByRole('tab', { name: '客户交付方案 v2' }).waitFor()

      await rightbar.getByRole('button', { name: '空间设置' }).click()
      await settingsDialog.waitFor()
      await settingsDialog.getByRole('button', { name: '归档此空间' }).click()
      const archiveDialog = page.getByRole('dialog', { name: '确认归档知识空间？' })
      await archiveDialog.waitFor()
      await archiveDialog.getByRole('button', { name: '确认归档' }).click()
      await archiveDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.archiveSpace), 1)
      assert.equal(await rightbar.getByRole('tab', { name: '客户交付方案 v2' }).count(), 0)

      assert.equal(await page.evaluate(() => window.__kbCordisProxyVerified), true, 'E2E harness must exercise real Cordis non-identical Service proxies')
      const countsBeforeIdle = await page.evaluate(() => ({ ...window.__kbRpcCounts }))
      await page.waitForTimeout(300)
      const countsAfterIdle = await page.evaluate(() => ({ ...window.__kbRpcCounts }))
      assert.ok(countsAfterIdle.listEntries <= 25, `unexpected listEntries RPC storm: ${countsAfterIdle.listEntries}`)
      assert.ok(countsAfterIdle.listSpaceDocuments <= 10, `unexpected listSpaceDocuments RPC storm: ${countsAfterIdle.listSpaceDocuments}`)
      assert.ok(countsAfterIdle.searchFiles <= 10, `unexpected searchFiles RPC storm: ${countsAfterIdle.searchFiles}`)
      assert.equal(countsAfterIdle.abortUpload, 0, `unexpected abortUpload call: ${countsAfterIdle.abortUpload}`)
      assert.equal(countsAfterIdle.listEntries, countsBeforeIdle.listEntries, 'listEntries must not keep firing during idle period')
      assert.equal(countsAfterIdle.listSpaceDocuments, countsBeforeIdle.listSpaceDocuments, 'listSpaceDocuments must not keep firing during idle period')

      assert.equal(pageErrors.length, 0, `unexpected UI page errors: ${pageErrors.map(e => e.message).join('; ')}`)
    } finally {
      await uiBrowser?.close()
      await new Promise(resolveFn => uiServer.close(resolveFn))
    }
  }
  console.log('✓ Playwright E2E UI test (Plan A: commandUi, active chip, SessionPanel section, KnowledgePanel quick-attach & search) verified')

  // Phase 1: onDemandOnly mode must skip eager full sync on start() and syncNow() while keeping on-demand search/read intact.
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
} finally {
  if (app !== undefined) await app.close()
  else if (db !== undefined) await db.close()
  rmSync(work, { recursive: true, force: true })
}
