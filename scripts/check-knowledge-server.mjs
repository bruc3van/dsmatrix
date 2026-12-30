/**
 * Integration tests for enterprise knowledge base server APIs (SQLite default,
 * PostgreSQL when DSMATRIX_CHECK_DATABASE_URL is set).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { API, PROTOCOL_HEADER, PROTOCOL_VERSION, verifyDocument } from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { verifyAudit } from '../apps/server/src/audit.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { createKnowledgeStore } from '../apps/server/src/knowledge-store.ts'
import { extractSearchableTextFromBuffer, MAX_SEARCH_BODY_BYTES } from '../apps/server/src/kb-text-extract.ts'
import { createSealer } from '../apps/server/src/crypto.ts'
import { createStore } from '../apps/server/src/store.ts'

const work = mkdtempSync(join(tmpdir(), 'dsmatrix-kb-server-'))
const pgUrl = process.env['DSMATRIX_CHECK_DATABASE_URL']
const dbUrl = pgUrl || ('sqlite:' + join(work, 'server.sqlite'))
const kbDir = join(work, 'knowledge-blobs')
const tenantId = 'kb-check-' + Date.now()
const secret = 'k'.repeat(40)

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function createUpstreamStub() {
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url?.includes('/key/generate')) {
      res.end(JSON.stringify({ key: 'sk-litellm-stub-' + Date.now() }))
      return
    }
    res.end(JSON.stringify({ ok: true, choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(resolve)) }
}

async function enrollDevice(base, email, protocol = PROTOCOL_VERSION) {
  const { generateKeyPairSync } = await import('node:crypto')
  const { createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, pkceChallenge } = await import('@dsmatrix/protocol')
  const verifier = 'v'.repeat(48)
  const start = await fetch(base + `${API.authorize}?response_type=code&client_id=dsmatrix&redirect_uri=${encodeURIComponent('http://127.0.0.1:43210/callback')}&state=st1&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256`, { redirect: 'manual' })
  const flowCookie = start.headers.get('set-cookie')?.split(';')[0] ?? ''
  const html = await start.text()
  const flowId = /name="flow" value="([^"]+)"/.exec(html)?.[1] ?? ''
  assert.ok(flowId !== '', `expected flow id in authorize HTML (${start.status}): ${html.slice(0, 300)}`)
  const loginRes = await fetch(base + '/v1/auth/dev', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: flowCookie },
    body: new URLSearchParams({ flow: flowId, email }),
    redirect: 'manual',
  })
  const loc = loginRes.headers.get('location')
  assert.ok(loc, `dev login failed: ${loginRes.status} ${await loginRes.text()}`)
  const code = new URL(loc).searchParams.get('code')
  const tokenRes = await fetch(base + API.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:43210/callback', client_id: 'dsmatrix' }),
  })
  const tokens = await tokenRes.json()
  assert.equal(tokenRes.status, 200, JSON.stringify(tokens))
  const kp = generateKeyPairSync('ed25519')
  const pub = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const enrollBody = JSON.stringify({ publicKey: pub, platform: 'darwin', arch: 'arm64', clientVersion: '2.0.3', hostname: 'kb-host' })
  const enrollRes = await fetch(base + API.devices, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + tokens.access_token,
      [PROTOCOL_HEADER]: String(protocol),
    },
    body: enrollBody,
  })
  const enrolled = await enrollRes.json()
  assert.equal(enrollRes.status, 200, JSON.stringify(enrolled))
  const signedFetch = (method, path, body = '') => {
    const proof = createDeviceProof(kp.privateKey, method, path, Date.now(), body)
    return fetch(base + path, {
      method,
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        [DEVICE_ID_HEADER]: enrolled.deviceId,
        [DEVICE_PROOF_HEADER]: proof,
        [PROTOCOL_HEADER]: String(protocol),
        ...(body !== '' ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== '' ? { body } : {}),
    })
  }
  return { deviceId: enrolled.deviceId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, user: tokens.user, signedFetch }
}

const upstream = await createUpstreamStub()
let db

try {
  // 1. Verify all 3 gateway modes issue independent kb-dsmatrix-* tokens and enforce cross-plane separation.
  for (const kind of ['none', 'litellm', 'direct']) {
    const modeTenant = `${tenantId}-${kind}`
    const modeDir = join(work, `blobs-${kind}`)
    const modeDbUrl = pgUrl || ('sqlite:' + join(work, `${kind}.sqlite`))
    const cfg = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: secret,
      DATABASE_URL: modeDbUrl,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: modeTenant,
      DSMATRIX_TENANT_NAME: 'KB Mode ' + kind,
      DSMATRIX_GATEWAY: kind,
      ...(kind === 'litellm' ? { LITELLM_URL: upstream.url, LITELLM_MASTER_KEY: 'sk-master' } : {}),
      ...(kind === 'direct' ? { DSMATRIX_UPSTREAM_URL: upstream.url + '/v1', DSMATRIX_UPSTREAM_KEY: 'sk-up' } : {}),
      DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-' + kind,
      DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_KNOWLEDGE_DIR: modeDir,
    })
    const modeDb = await openDb(modeDbUrl)
    const app = await createApp({ config: cfg, db: modeDb })
    try {
      const base = await app.listen()
      cfg.publicUrl = base
      const login = await fetch(base + '/admin/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'boot-kb-' + kind }) })
      const cookie = login.headers.get('set-cookie').split(';')[0]
      const adminCall = async (method, path, body) => {
        const res = await fetch(base + path, {
          method,
          headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) }
      }
      const user = (await adminCall('POST', '/admin/api/users', { name: 'Alice', email: `alice-${kind}@acme.test`, role: 'member' })).body
      const space = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'Spec', slug: 'spec-' + kind, syncPolicy: 'auto' })).body
      assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${space.id}/permissions`, {
        permissions: [{ targetType: 'user', targetId: user.id, permission: 'read' }],
      })).status, 200)

      if (kind === 'direct') {
        const gwProfile = (await adminCall('POST', '/admin/api/profiles', {
          name: 'Direct Gateway',
          spec: {
            models: {
              providers: {
                company: {
                  api: 'openai-completions',
                  baseURL: base + '/llm/v1',
                  credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                  models: [{ id: 'deepseek-chat' }],
                },
              },
              default: { provider: 'company', model: 'deepseek-chat' },
            },
          },
        })).body
        assert.equal((await adminCall('POST', '/admin/api/bindings', { profileId: gwProfile.id, targetType: 'tenant' })).status, 200)
      }

      const dev = await enrollDevice(base, `alice-${kind}@acme.test`, 9)
      const dsRes = await dev.signedFetch('GET', API.desiredState)
      assert.equal(dsRes.status, 200)
      const ds = await dsRes.json()
      const keys = (await adminCall('GET', '/admin/api/enrollment')).body.keys
      const verified = verifyDocument(ds, keys)
      assert.equal(verified.ok, true)
      const kbToken = verified.value.credentials?.DSMATRIX_KB_TOKEN
      assert.ok(typeof kbToken === 'string' && kbToken.startsWith('kb-dsmatrix-'), `${kind}: expected independent kb-dsmatrix-* token`)
      const realGatewayToken = verified.value.credentials?.DSMATRIX_ORG_GATEWAY_KEY

      const listSpaces = await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + kbToken } })
      assert.equal(listSpaces.status, 200)

      const badKb = await fetch(base + API.knowledgeSpaces, {
        headers: { authorization: 'Bearer ' + (realGatewayToken ?? 'sk-dsmatrix-fake') },
      })
      assert.equal(badKb.status, 401, `${kind}: real gateway token rejected by /v1/knowledge/*`)

      if (kind === 'direct') {
        assert.ok(typeof realGatewayToken === 'string' && realGatewayToken.startsWith('sk-dsmatrix-'), 'direct mode issues real gateway key')
        const badProxy = await fetch(base + '/llm/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + kbToken, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'x', messages: [] }),
        })
        assert.equal(badProxy.status, 401, 'kb token rejected by model proxy')
        const badMcp = await fetch(base + '/mcp/test', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + kbToken, 'content-type': 'application/json' },
          body: '{}',
        })
        assert.equal(badMcp.status, 401, 'kb token rejected by MCP proxy')
      }
    } finally {
      await app.close()
    }
  }
  console.log('✓ all 3 gateway modes (none/litellm/direct) issue kb-dsmatrix-* tokens with cross-plane isolation')

  // 2. Full functional, security, ACL, Range, preview, submission, idle timeout, and GC suite.
  const cfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: secret,
    DATABASE_URL: dbUrl,
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: tenantId,
    DSMATRIX_TENANT_NAME: 'KB Full Test',
    DSMATRIX_GATEWAY: 'none',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-full',
    DSMATRIX_DEV_LOGIN: '1',
    DSMATRIX_KNOWLEDGE_DIR: kbDir,
    DSMATRIX_KNOWLEDGE_MAX_FILE_MB: '2',
    DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB: '1',
    DSMATRIX_KNOWLEDGE_MAX_VERSIONS: '3',
    DSMATRIX_KNOWLEDGE_TRASH_RETENTION_DAYS: '1',
  })
  db = await openDb(dbUrl)
  const app = await createApp({ config: cfg, db })
  try {
    const base = await app.listen()
    cfg.publicUrl = base
    const login = await fetch(base + '/admin/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'boot-kb-full' }) })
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
      const ct = res.headers.get('content-type') ?? ''
      return {
        status: res.status,
        headers: res.headers,
        body: ct.includes('application/json') ? await res.json().catch(() => null) : await res.arrayBuffer(),
      }
    }

    // Create departments, users, profile, spaces
    const rootDept = (await adminCall('POST', '/admin/api/departments', { name: 'Engineering' })).body
    const childDept = (await adminCall('POST', '/admin/api/departments', { name: 'Platform', parentId: rootDept.id })).body
    const alice = (await adminCall('POST', '/admin/api/users', { name: 'Alice', email: 'alice@kb.test', role: 'member', departmentId: childDept.id })).body
    const bob = (await adminCall('POST', '/admin/api/users', { name: 'Bob', email: 'bob@kb.test', role: 'member' })).body
    assert.ok(bob.id)
    const maint = (await adminCall('POST', '/admin/api/users', { name: 'Maintainer', email: 'maint@kb.test', role: 'member' })).body
    const folderReader = (await adminCall('POST', '/admin/api/users', { name: 'Folder reader', email: 'folder-reader@kb.test', role: 'member' })).body

    const spaceA = (await adminCall('POST', '/admin/api/kb/spaces', { name: '研发规范', slug: 'eng-specs', syncPolicy: 'auto' })).body
    const spaceOpt = (await adminCall('POST', '/admin/api/kb/spaces', { name: '可选资料', slug: 'opt-docs', syncPolicy: 'optional' })).body
    const spaceB = (await adminCall('POST', '/admin/api/kb/spaces', { name: '财务资料', slug: 'fin-docs', syncPolicy: 'auto' })).body
    const folderSpace = (await adminCall('POST', '/admin/api/kb/spaces', { name: '目录权限', slug: 'folder-acl', syncPolicy: 'auto' })).body
    assert.equal(spaceA.id.startsWith('kbs_'), true)
    assert.equal('allowDownload' in spaceA, false, 'admin space create omits allowDownload')

    // PATCH /admin/api/kb/spaces/:id updates metadata, persists, audits, and omits allowDownload
    const patchedA = await adminCall('PATCH', `/admin/api/kb/spaces/${spaceA.id}`, {
      name: '研发规范（已更新）',
      description: '核心研发文档库',
      allowContributions: false,
    })
    assert.equal(patchedA.status, 200)
    assert.equal(patchedA.body.name, '研发规范（已更新）')
    assert.equal(patchedA.body.description, '核心研发文档库')
    assert.equal(patchedA.body.allowContributions, false)
    assert.equal('allowDownload' in patchedA.body, false, 'admin space patch omits allowDownload')
    const fetchedA = await adminCall('GET', `/admin/api/kb/spaces/${spaceA.id}`)
    assert.equal(fetchedA.status, 200)
    assert.equal(fetchedA.body.description, '核心研发文档库')
    assert.equal(fetchedA.body.allowContributions, false)
    assert.equal('allowDownload' in fetchedA.body, false, 'admin space get omits allowDownload')
    const restoreA = await adminCall('PATCH', `/admin/api/kb/spaces/${spaceA.id}`, {
      name: '研发规范',
      description: '',
      allowContributions: true,
    })
    assert.equal(restoreA.status, 200)
    assert.equal(restoreA.body.allowContributions, true)

    // Archive and recreate same slug
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceB.id}/archive`, {})).status, 200)
    const spaceB2 = (await adminCall('POST', '/admin/api/kb/spaces', { name: '财务新空间', slug: 'fin-docs', syncPolicy: 'auto' })).body
    assert.equal(spaceB2.slug, 'fin-docs')

    // Permissions: dept inherits to childDept; maint maintains spaceA
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${spaceA.id}/permissions`, {
      permissions: [
        { targetType: 'department', targetId: rootDept.id, permission: 'read' },
        { targetType: 'user', targetId: maint.id, permission: 'maintain' },
      ],
    })).status, 200)
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${spaceOpt.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: alice.id, permission: 'read' }],
    })).status, 200)

    // Profile knowledgeLibrary linkage + archive 409 guard returns { id, name }
    const profile = (await adminCall('POST', '/admin/api/profiles', { name: 'KB Profile', spec: { knowledgeLibrary: [spaceB2.id] } })).body
    const archBlocked = await adminCall('POST', `/admin/api/kb/spaces/${spaceB2.id}/archive`, {})
    assert.equal(archBlocked.status, 409)
    assert.equal(archBlocked.body.error, 'kb_space_in_use')
    assert.deepEqual(archBlocked.body.profiles, [{ id: profile.id, name: 'KB Profile' }])
    assert.equal((await adminCall('POST', '/admin/api/bindings', { profileId: profile.id, targetType: 'user', targetId: alice.id })).status, 200)

    // Console refuses folder-level permission edits (managed in desktop client); legacy folder-scoped read rows still enforce boundaries.
    await adminCall('POST', `/admin/api/kb/spaces/${folderSpace.id}/documents`, Buffer.from('hr'), { 'X-KB-Rel-Path': encodeURIComponent('hr/policy.md') })
    await adminCall('POST', `/admin/api/kb/spaces/${folderSpace.id}/documents`, Buffer.from('ops'), { 'X-KB-Rel-Path': encodeURIComponent('hr-ops/notes.md') })
    await adminCall('POST', `/admin/api/kb/spaces/${folderSpace.id}/documents`, Buffer.from('root'), { 'X-KB-Rel-Path': encodeURIComponent('root.md') })
    const consoleFolderPermBlocked = await adminCall('PUT', `/admin/api/kb/spaces/${folderSpace.id}/permissions`, {
      pathPrefix: 'hr', permissions: [{ targetType: 'user', targetId: folderReader.id, permission: 'read', pathPrefix: 'hr' }],
    })
    assert.equal(consoleFolderPermBlocked.status, 400)
    assert.equal(consoleFolderPermBlocked.body.error, 'kb_folder_perms_client_managed')
    await db.run(
      'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      ['kbp_legacy_hr', tenantId, folderSpace.id, 'user', folderReader.id, 'hr', 'hr', 'read', Date.now()],
    )
    const folderDevice = await enrollDevice(base, 'folder-reader@kb.test', 9)
    const folderDesired = await (await folderDevice.signedFetch('GET', API.desiredState)).json()
    const folderToken = folderDesired.payload.credentials.DSMATRIX_KB_TOKEN
    const folderManifest = await fetch(base + `${API.knowledgeSpaces}/${folderSpace.id}/manifest`, { headers: { authorization: 'Bearer ' + folderToken } })
    assert.equal(folderManifest.status, 200)
    assert.deepEqual((await folderManifest.json()).documents.map(document => document.relPath), ['hr/policy.md'])
    const folderBlob = await fetch(base + `${API.knowledgeBlobs}/${sha256Hex(Buffer.from('ops'))}`, { headers: { authorization: 'Bearer ' + folderToken } })
    assert.equal(folderBlob.status, 403)

    // Permissions validation: non-array -> 400, tenant+maintain -> 400
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${spaceA.id}/permissions`, { permissions: 'bad' })).status, 400)
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${spaceA.id}/permissions`, {
      permissions: [{ targetType: 'tenant', targetId: '', permission: 'maintain' }],
    })).status, 400)

    // Admin desired-state preview includes knowledge & masked DSMATRIX_KB_TOKEN
    const adminPreview = await adminCall('GET', `/admin/api/users/${alice.id}/desired-state`)
    assert.equal(adminPreview.status, 200)
    assert.ok(adminPreview.body.knowledge !== undefined)
    assert.equal(adminPreview.body.credentials?.DSMATRIX_KB_TOKEN, '••••••')

    // Auditor is strictly read-only
    const auditor = (await adminCall('POST', '/admin/api/users', { name: 'Auditor', email: 'auditor@kb.test', role: 'auditor', password: 'Password123' })).body
    assert.ok(auditor.id)
    const audLogin = await fetch(base + '/admin/api/login/dev', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'auditor@kb.test' }),
    })
    assert.equal(audLogin.status, 200, 'auditor dev login should succeed')
    const audCookie = audLogin.headers.get('set-cookie').split(';')[0]
    const audWrite = await fetch(base + '/admin/api/kb/spaces', {
      method: 'POST',
      headers: { cookie: audCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Nope', slug: 'nope' }),
    })
    assert.equal(audWrite.status, 403)

    // Protocol < 9 does not receive knowledge config or token
    const devV8 = await enrollDevice(base, 'alice@kb.test', 8)
    const dsV8 = await (await devV8.signedFetch('GET', API.desiredState)).json()
    assert.equal(dsV8.payload.knowledge, undefined)
    assert.equal(dsV8.payload.credentials?.DSMATRIX_KB_TOKEN, undefined)

    // Protocol 9 receives knowledge spaces; optional unsubscribed omits manifestHash
    const devAlice = await enrollDevice(base, 'alice@kb.test', 9)
    const devMaint = await enrollDevice(base, 'maint@kb.test', 9)
    const devBob = await enrollDevice(base, 'bob@kb.test', 9)
    const dsAlice = await (await devAlice.signedFetch('GET', API.desiredState)).json()
    const dsMaint = await (await devMaint.signedFetch('GET', API.desiredState)).json()
    const aliceKbToken = dsAlice.payload.credentials.DSMATRIX_KB_TOKEN
    const maintKbToken = dsMaint.payload.credentials.DSMATRIX_KB_TOKEN
    assert.ok(aliceKbToken.startsWith('kb-dsmatrix-'))
    const optEntry = dsAlice.payload.knowledge.spaces.find(s => s.id === spaceOpt.id)
    assert.equal(optEntry.subscribed, false)
    assert.equal(optEntry.manifestHash, undefined)
    assert.equal(dsAlice.payload.knowledge.spaces.every(s => !('allowDownload' in s)), true, 'desired-state omits allowDownload')
    const kbSpacesList = await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + aliceKbToken } })
    assert.equal(kbSpacesList.status, 200)
    const kbSpacesBody = await kbSpacesList.json()
    assert.ok(Array.isArray(kbSpacesBody.spaces) && kbSpacesBody.spaces.some(s => s.id === spaceOpt.id), 'GET /v1/knowledge/spaces returns space list')
    assert.equal(kbSpacesBody.spaces.every(s => !('allowDownload' in s)), true, 'GET /v1/knowledge/spaces omits allowDownload')
    const b2Entry = dsAlice.payload.knowledge.spaces.find(s => s.id === spaceB2.id)
    assert.equal(b2Entry.syncPolicy, 'auto', 'profile-linked space forces auto sync')

    // Upload documents: PDF, PNG, HTML (downgraded to text/plain), Chinese filename, and test collision/invalid path
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    const htmlBytes = Buffer.from('<script>alert(1)</script>')
    const docPdf = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, pdfBytes, {
      'X-KB-Rel-Path': encodeURIComponent('policy/报销制度.pdf'),
      'X-KB-Title': encodeURIComponent('报销制度'),
    })).body
    assert.equal(docPdf.currentVersion, 1)
    const docPng = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, pngBytes, { 'X-KB-Rel-Path': encodeURIComponent('img/logo.png') })).body
    const docHtml = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, htmlBytes, { 'X-KB-Rel-Path': encodeURIComponent('web/page.html') })).body

    // Path collision (PG collation-safe) and cross-platform invalid path rejection
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('policy/报销制度.pdf/child.md') })).status, 409)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('policy') })).status, 409)
    // Sibling file with `+` must NOT falsely collide with `report`
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('plus'), { 'X-KB-Rel-Path': encodeURIComponent('report+1.pdf') })).status, 201)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('base'), { 'X-KB-Rel-Path': encodeURIComponent('report') })).status, 201)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('CON.txt') })).status, 400)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('CON .txt') })).status, 400)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('a:b.txt') })).status, 400)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('a"b.txt') })).status, 400)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('长'.repeat(90) + '.md') })).status, 400)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('../escape.txt') })).status, 400)

    // Archived space rejects document mutations (409)
    const archivedDoc = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('fake'), { 'X-KB-Rel-Path': encodeURIComponent('fake.pdf') })).body
    assert.equal((await adminCall('GET', `/admin/api/kb/documents/${archivedDoc.id}/preview`)).status, 415, 'spoofed PDF magic rejected')
    assert.equal((await adminCall('DELETE', `/admin/api/kb/documents/${archivedDoc.id}`)).status, 200)
    assert.equal((await adminCall('PATCH', `/admin/api/kb/documents/${docPdf.id}`, { relPath: 'policy/moved.pdf', title: '报销制度' })).status, 200)
    assert.equal((await adminCall('PATCH', `/admin/api/kb/documents/${docPdf.id}`, { relPath: 'policy/报销制度.pdf', title: '报销制度' })).status, 200)

    // Weak ETag If-None-Match returns 304 on manifest
    const manRes = await fetch(base + `${API.knowledgeSpaces}/${spaceA.id}/manifest`, {
      headers: { authorization: 'Bearer ' + aliceKbToken },
    })
    assert.equal(manRes.status, 200)
    const manEtag = manRes.headers.get('etag')
    assert.ok(manEtag && manEtag.startsWith('W/"'))
    const man304 = await fetch(base + `${API.knowledgeSpaces}/${spaceA.id}/manifest`, {
      headers: { authorization: 'Bearer ' + aliceKbToken, 'if-none-match': manEtag },
    })
    assert.equal(man304.status, 304)

    // Archived space refuses modifying docs inside it
    const archTemp = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'Arch Temp', slug: 'arch-temp', syncPolicy: 'auto' })).body
    const archTempDoc = (await adminCall('POST', `/admin/api/kb/spaces/${archTemp.id}/documents`, Buffer.from('x'), { 'X-KB-Rel-Path': encodeURIComponent('a.txt') })).body
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${archTemp.id}/archive`, {})).status, 200)
    assert.equal((await adminCall('DELETE', `/admin/api/kb/documents/${archTempDoc.id}`)).status, 409)

    // Delete and recreate same path
    assert.equal((await adminCall('DELETE', `/admin/api/kb/documents/${docHtml.id}`)).status, 200)
    const docHtml2 = (await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, htmlBytes, { 'X-KB-Rel-Path': encodeURIComponent('web/page.html') })).body
    assert.equal(docHtml2.relPath, 'web/page.html')

    // Preview headers & Magic Bytes
    const pdfPrev = await adminCall('GET', `/admin/api/kb/documents/${docPdf.id}/preview`)
    assert.equal(pdfPrev.status, 200)
    assert.equal(pdfPrev.headers.get('content-type'), 'application/pdf')
    assert.equal(pdfPrev.headers.get('x-frame-options'), 'SAMEORIGIN')
    assert.match(pdfPrev.headers.get('content-security-policy'), /frame-ancestors 'self'/)
    const pngPrev = await adminCall('GET', `/admin/api/kb/documents/${docPng.id}/preview`)
    assert.equal(pngPrev.headers.get('content-type'), 'image/png')
    assert.equal(pngPrev.headers.get('x-frame-options'), 'DENY')
    const htmlPrev = await adminCall('GET', `/admin/api/kb/documents/${docHtml2.id}/preview`)
    assert.equal(htmlPrev.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(htmlPrev.headers.get('content-security-policy'), /sandbox/)

    // RFC 5987 download header & crossSiteDownload rejection
    const dl = await adminCall('GET', `/admin/api/kb/documents/${docPdf.id}/download`)
    assert.equal(dl.status, 200)
    assert.match(dl.headers.get('content-disposition'), /filename\*=UTF-8''/)
    const crossSite = await fetch(base + `/admin/api/kb/documents/${docPdf.id}/download`, {
      headers: { cookie, 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(crossSite.status, 403)

    // Single-segment Range 206, 416, and multi-range fallback 200
    const r206 = await fetch(base + `${API.knowledgeBlobs}/${docPdf.sha256}`, {
      headers: { authorization: 'Bearer ' + aliceKbToken, range: 'bytes=0-4' },
    })
    assert.equal(r206.status, 206)
    assert.equal(Buffer.from(await r206.arrayBuffer()).toString('ascii'), '%PDF-')
    const r416 = await fetch(base + `${API.knowledgeBlobs}/${docPdf.sha256}`, {
      headers: { authorization: 'Bearer ' + aliceKbToken, range: 'bytes=99999-100000' },
    })
    assert.equal(r416.status, 416)
    const rMulti = await fetch(base + `${API.knowledgeBlobs}/${docPdf.sha256}`, {
      headers: { authorization: 'Bearer ' + aliceKbToken, range: 'bytes=0-1, 2-3' },
    })
    assert.equal(rMulti.status, 200)

    // Cross-space IDOR check by maintainer
    const docInB2 = (await adminCall('POST', `/admin/api/kb/spaces/${spaceB2.id}/documents`, Buffer.from('fin'), { 'X-KB-Rel-Path': encodeURIComponent('secret.txt') })).body
    const idor = await fetch(base + `${API.knowledgeSpaces}/${spaceA.id}/documents/${docInB2.id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + maintKbToken },
    })
    assert.equal(idor.status, 404)

    // Version pruning (max 3) & rollback optimistic lock 409
    await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('v2'), { 'X-KB-Rel-Path': encodeURIComponent('web/page.html'), 'X-KB-Expected-Version': '1' })
    await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('v3'), { 'X-KB-Rel-Path': encodeURIComponent('web/page.html') })
    await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents`, Buffer.from('v4'), { 'X-KB-Rel-Path': encodeURIComponent('web/page.html') })
    const docDetail = (await adminCall('GET', `/admin/api/kb/documents/${docHtml2.id}`)).body
    assert.equal(docDetail.versions.length, 3, 'version history pruned to max 3')
    assert.equal((await adminCall('POST', `/admin/api/kb/documents/${docHtml2.id}/rollback`, { version: 2, expectedVersion: 1 })).status, 409)
    assert.equal((await adminCall('POST', `/admin/api/kb/documents/${docHtml2.id}/rollback`, { version: 2, expectedVersion: 4 })).status, 200)

    // Pure document upload does not wake protocol < 9 or unsubscribed optional spaces (sample BEFORE upload!)
    const beforeOptRev = (await db.get('SELECT config_revision FROM tenants WHERE id = $1', [tenantId])).config_revision
    const dsAliceAfterOpt = await adminCall('POST', `/admin/api/kb/spaces/${spaceOpt.id}/documents`, Buffer.from('opt-content'), { 'X-KB-Rel-Path': encodeURIComponent('opt.md') })
    assert.equal(dsAliceAfterOpt.status, 201)
    const dsAlice2 = await (await devAlice.signedFetch('GET', API.desiredState)).json()
    assert.equal(dsAlice2.payload.revision, beforeOptRev, 'doc upload must not bump config_revision')
    assert.equal(dsAlice2.payload.knowledge.spaces.find(s => s.id === spaceOpt.id).manifestHash, undefined)

    // Batch commit endpoint bumps kb_revision explicitly
    const kbRevBefore = Number((await db.get('SELECT kb_revision FROM tenants WHERE id = $1', [tenantId])).kb_revision)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${spaceOpt.id}/commit`, {})).status, 200)
    const kbRevAfter = Number((await db.get('SELECT kb_revision FROM tenants WHERE id = $1', [tenantId])).kb_revision)
    assert.ok(kbRevAfter > kbRevBefore, 'commit endpoint bumps kb_revision')

    // Submission rate limit (10 pending per user) & review approval
    for (let i = 0; i < 10; i += 1) {
      const sRes = await fetch(base + API.knowledgeSubmissions, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + aliceKbToken,
          'content-type': 'application/octet-stream',
          'x-kb-space-id': spaceA.id,
          'x-kb-rel-path': encodeURIComponent(`shared/s${i}.md`),
        },
        body: Buffer.from(`submission ${i}`),
      })
      assert.equal(sRes.status, 201)
    }
    const s11 = await fetch(base + API.knowledgeSubmissions, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + aliceKbToken,
        'content-type': 'application/octet-stream',
        'x-kb-space-id': spaceA.id,
        'x-kb-rel-path': encodeURIComponent('shared/s10.md'),
      },
      body: Buffer.from('overflow'),
    })
    assert.equal(s11.status, 429)

    // Unauthorized/over-limit submissions must NOT leak bytes into kb_blobs
    const quotaBeforeLeak = (await adminCall('GET', '/admin/api/kb/quota')).body.physicalUsedBytes
    const deniedSub = await fetch(base + API.knowledgeSubmissions, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + aliceKbToken,
        'content-type': 'application/octet-stream',
        'x-kb-space-id': spaceA.id,
        'x-kb-rel-path': encodeURIComponent('shared/leak.bin'),
      },
      body: Buffer.from('must-not-persist-' + Date.now()),
    })
    assert.equal(deniedSub.status, 429)
    const quotaAfterLeak = (await adminCall('GET', '/admin/api/kb/quota')).body.physicalUsedBytes
    assert.equal(quotaAfterLeak, quotaBeforeLeak, 'rejected submission must not consume kb_blobs quota')

    // Submission binary download endpoint & crossSiteDownload guard
    const subsForA = await (await fetch(base + `${API.knowledgeSpaces}/${spaceA.id}/submissions?status=pending`, {
      headers: { authorization: 'Bearer ' + maintKbToken },
    })).json()
    assert.equal(subsForA.submissions.length, 10)
    const subDl = await adminCall('GET', `/admin/api/kb/submissions/${subsForA.submissions[0].id}/download`)
    assert.equal(subDl.status, 200)
    assert.match(subDl.headers.get('content-disposition'), /filename\*=UTF-8''/)
    const subCross = await fetch(base + `/admin/api/kb/submissions/${subsForA.submissions[0].id}/download`, {
      headers: { cookie, 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(subCross.status, 403)
    const approveRes = await fetch(base + `${API.knowledgeSubmissions}/${subsForA.submissions[0].id}/review`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + maintKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', reviewNote: 'ok' }),
    })
    assert.equal(approveRes.status, 200)

    // With idle timeout DISABLED (default), revoking session (email change) blocks write endpoints too
    const emailChangeUser = (await adminCall('POST', '/admin/api/users', { name: 'EmailTest', email: 'email1@kb.test', role: 'member' })).body
    await adminCall('PUT', `/admin/api/kb/spaces/${spaceA.id}/permissions`, {
      permissions: [
        { targetType: 'department', targetId: rootDept.id, permission: 'read' },
        { targetType: 'user', targetId: maint.id, permission: 'maintain' },
        { targetType: 'user', targetId: emailChangeUser.id, permission: 'maintain' },
      ],
    })
    const devEmail = await enrollDevice(base, 'email1@kb.test', 9)
    const dsEmail = await (await devEmail.signedFetch('GET', API.desiredState)).json()
    const emailKbToken = dsEmail.payload.credentials.DSMATRIX_KB_TOKEN
    await adminCall('PATCH', `/admin/api/users/${emailChangeUser.id}`, { email: 'email2@kb.test' })
    const writeAfterEmailChange = await fetch(base + `${API.knowledgeSpaces}/${spaceA.id}/documents`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + emailKbToken,
        'content-type': 'application/octet-stream',
        'x-kb-rel-path': encodeURIComponent('evil.txt'),
      },
      body: Buffer.from('should fail'),
    })
    assert.equal(writeAfterEmailChange.status, 401, 'email change revokes kb token on write endpoints even with idle timeout off')

    // Logout immediately revokes the device's kb token
    const logoutUser = (await adminCall('POST', '/admin/api/users', { name: 'LogoutTest', email: 'logout@kb.test', role: 'member' })).body
    await adminCall('PUT', `/admin/api/kb/spaces/${spaceA.id}/permissions`, {
      permissions: [
        { targetType: 'department', targetId: rootDept.id, permission: 'read' },
        { targetType: 'user', targetId: maint.id, permission: 'maintain' },
        { targetType: 'user', targetId: emailChangeUser.id, permission: 'maintain' },
        { targetType: 'user', targetId: logoutUser.id, permission: 'read' },
      ],
    })
    const devLogout = await enrollDevice(base, 'logout@kb.test', 9)
    const dsLogout = await (await devLogout.signedFetch('GET', API.desiredState)).json()
    const logoutKbToken = dsLogout.payload.credentials.DSMATRIX_KB_TOKEN
    assert.equal((await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + logoutKbToken } })).status, 200)
    assert.equal((await fetch(base + API.logout, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ refresh_token: devLogout.refreshToken }),
    })).status, 200)
    assert.equal((await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + logoutKbToken } })).status, 401, 'logout revokes device kb token immediately')

    // Idle timeout: background read-only endpoints do not refresh last_active_at and return 401 when expired
    await adminCall('PATCH', '/admin/api/organization', { idleTimeoutEnabled: true, idleTimeoutMinutes: 15 })
    const oldTime = Date.now() - 20 * 60_000
    await db.run('UPDATE sessions SET last_active_at = $1 WHERE tenant_id = $2 AND user_id = $3', [oldTime, tenantId, alice.id])
    const idleRead = await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + aliceKbToken } })
    assert.equal(idleRead.status, 401)
    const stillOld = await db.get('SELECT last_active_at FROM sessions WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1', [tenantId, alice.id])
    assert.equal(Number(stillOld.last_active_at), oldTime, 'background read must not touch last_active_at')

    // Revoking device immediately revokes kb token
    assert.equal((await adminCall('POST', `/admin/api/devices/${devMaint.deviceId}/revoke`, {})).status, 200)
    const revokedCall = await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + maintKbToken } })
    assert.equal(revokedCall.status, 401)

    // Delayed CAS GC: protect blob inside grace window, remove orphan past grace window
    const freshBytes = Buffer.from('fresh-gc-payload')
    const freshHash = sha256Hex(freshBytes)
    const freshDir = join(kbDir, tenantId, freshHash.slice(0, 2))
    mkdirSync(freshDir, { recursive: true })
    const freshPath = join(freshDir, freshHash + '.bin')
    writeFileSync(freshPath, freshBytes)
    await db.run(
      'INSERT INTO kb_blobs (tenant_id, sha256, size_bytes, created_at, last_referenced_at) VALUES ($1, $2, $3, $4, $4)',
      [tenantId, freshHash, freshBytes.length, Date.now()],
    )
    const orphanBytes = Buffer.from('orphan-gc-payload')
    const orphanHash = sha256Hex(orphanBytes)
    const orphanDir = join(kbDir, tenantId, orphanHash.slice(0, 2))
    mkdirSync(orphanDir, { recursive: true })
    const orphanPath = join(orphanDir, orphanHash + '.bin')
    writeFileSync(orphanPath, orphanBytes)
    const tmpOrphan = join(kbDir, tenantId, '.tmp-old.bin')
    writeFileSync(tmpOrphan, 'stale')
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000)
    utimesSync(tmpOrphan, twoDaysAgo, twoDaysAgo)
    await db.run(
      'INSERT INTO kb_blobs (tenant_id, sha256, size_bytes, created_at, last_referenced_at) VALUES ($1, $2, $3, $4, $4)',
      [tenantId, orphanHash, orphanBytes.length, Date.now() - 2 * 3_600_000],
    )
    const store = createStore(db, tenantId, createSealer(secret))
    const ks = createKnowledgeStore(store, cfg, createSealer(secret))
    const gc = await ks.runRetention(Date.now())
    assert.ok(gc.removedTmp >= 1 && gc.removedBlobs >= 1)
    assert.equal(existsSync(orphanPath), false)
    assert.equal(existsSync(tmpOrphan), false)
    assert.equal(existsSync(freshPath), true, 'blob inside grace window must be kept')

    // migrateLegacy clears kb_device_tokens on --force-clear-sessions
    if (!pgUrl) {
      const { migrateLegacy } = await import('../apps/server/src/migrate-legacy.ts')
      const migDbPath = join(work, 'mig-test.sqlite')
      const migDb = await openDb('sqlite:' + migDbPath)
      const { migrate } = await import('../apps/server/src/migrations.ts')
      await migrate(migDb)
      const sealer = createSealer(secret)
      await migDb.run(
        'INSERT INTO kb_device_tokens (tenant_id, device_id, user_id, token_hash, token_sealed, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, NULL)',
        ['t1', 'd1', 'u1', sha256Hex('tok'), sealer.seal('kb-dsmatrix-tok'), Date.now()],
      )
      await migDb.close()
      const migRes = await migrateLegacy({ databaseUrl: 'sqlite:' + migDbPath, secret, forceClearSessions: true })
      assert.equal(migRes.kbDeviceTokensDeleted, 1)
    }

    // Verify batch folder upload with Chinese folder name and book-title marks
    const batchFiles = [
      '国标/GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf',
      '国标/GBT 45652-2025 《网络安全技术 生成式人工智能预训练和优化训练数据安全规范》.pdf',
      '国标/GBT 45654-2025《网络安全技术 生成式人工智能服务安全基本要求》.pdf',
    ]
    for (let i = 0; i < batchFiles.length; i += 1) {
      const relPath = batchFiles[i]
      const fileName = relPath.split('/').at(-1)
      const payload = Buffer.from(`%PDF-1.4\n% batch file ${i}\n%%EOF\n`)
      const upRes = await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/documents?batchCommit=0`, payload, {
        'X-KB-Rel-Path': encodeURIComponent(relPath),
        'X-KB-Title': encodeURIComponent(fileName),
      })
      assert.equal(upRes.status, 201, `batch upload failed for ${relPath}: ${JSON.stringify(upRes.body)}`)
    }
    const commitRes = await adminCall('POST', `/admin/api/kb/spaces/${spaceA.id}/commit`, {})
    assert.equal(commitRes.status, 200)
    const listedRes = await adminCall('GET', `/admin/api/kb/spaces/${spaceA.id}/documents`)
    assert.equal(listedRes.status, 200)
    const listedPaths = new Set(listedRes.body.map(doc => doc.relPath))
    for (const relPath of batchFiles) {
      assert.equal(listedPaths.has(relPath), true, `expected uploaded document ${relPath} in space listing`)
    }

    // Verify bob (no grants) receives no knowledge config or token and audit chain stays intact
    const dsBob = await (await devBob.signedFetch('GET', API.desiredState)).json()
    assert.equal(dsBob.payload.knowledge, undefined)
    assert.equal(dsBob.payload.credentials?.DSMATRIX_KB_TOKEN, undefined)
    assert.equal((await adminCall('GET', `/admin/api/kb/spaces/${spaceA.id}`)).status, 200)

    // P0: storageVolume telemetry, space-level quota (with overwrite diff), retentionDays expiry,
    // single-file permission & move migration, and folder-scoped submissions SQL fix.
    const quotaResp = await adminCall('GET', '/admin/api/kb/quota')
    assert.equal(quotaResp.status, 200)
    assert.ok(quotaResp.body.storageVolume && quotaResp.body.storageVolume.totalBytes > 0, 'quotaInfo includes storageVolume')
    assert.ok(typeof quotaResp.body.storageVolume.freeBytes === 'number' && quotaResp.body.storageVolume.freeBytes >= 0)
    assert.ok(typeof quotaResp.body.storageVolume.path === 'string' && quotaResp.body.storageVolume.path.length > 0)

    const quotaSpace = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: '配额空间',
      slug: 'quota-space',
      syncPolicy: 'auto',
      quotaBytes: 1024 * 1024,
      retentionDays: 1,
    })).body
    assert.equal(quotaSpace.quotaBytes, 1024 * 1024)
    assert.equal(quotaSpace.retentionDays, 1)
    const bigBuf = Buffer.alloc(600 * 1024, 0x61)
    const firstBig = await adminCall('POST', `/admin/api/kb/spaces/${quotaSpace.id}/documents`, bigBuf, {
      'X-KB-Rel-Path': encodeURIComponent('report/day1.bin'),
    })
    assert.equal(firstBig.status, 201)
    const secondBig = await adminCall('POST', `/admin/api/kb/spaces/${quotaSpace.id}/documents`, bigBuf, {
      'X-KB-Rel-Path': encodeURIComponent('report/day2.bin'),
    })
    assert.equal(secondBig.status, 413)
    assert.equal(secondBig.body.error, 'kb_space_quota_exceeded')
    // Overwriting existing file replaces its size rather than double-counting.
    const overwriteBig = await adminCall('POST', `/admin/api/kb/spaces/${quotaSpace.id}/documents`, Buffer.alloc(700 * 1024, 0x62), {
      'X-KB-Rel-Path': encodeURIComponent('report/day1.bin'),
    })
    assert.equal(overwriteBig.status, 200)
    // Shrink to 100 KB (v3), upload another 600 KB file, then rollback to v2 (700 KB) -> exceeds 1 MB space quota.
    const shrinkDoc = await adminCall('POST', `/admin/api/kb/spaces/${quotaSpace.id}/documents`, Buffer.alloc(100 * 1024, 0x63), {
      'X-KB-Rel-Path': encodeURIComponent('report/day1.bin'),
    })
    assert.equal(shrinkDoc.status, 200)
    const fillerDoc = await adminCall('POST', `/admin/api/kb/spaces/${quotaSpace.id}/documents`, Buffer.alloc(600 * 1024, 0x64), {
      'X-KB-Rel-Path': encodeURIComponent('report/filler.bin'),
    })
    assert.equal(fillerDoc.status, 201)
    const badRollback = await adminCall('POST', `/admin/api/kb/documents/${firstBig.body.id}/rollback`, { version: 2 })
    assert.equal(badRollback.status, 413)
    assert.equal(badRollback.body.error, 'kb_space_quota_exceeded')
    // Attach legacy single-file permission to filler doc and verify retention cleans it up on expiry.
    await db.run(
      'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      ['kbp_legacy_filler', tenantId, quotaSpace.id, 'user', bob.id, 'report/filler.bin', 'report/filler.bin', 'read', Date.now()],
    )
    // Backdate updated_at past retentionDays and verify automatic expiry in retention.
    await db.run('UPDATE kb_documents SET updated_at = $1 WHERE tenant_id = $2 AND space_id = $3', [Date.now() - 3 * 86_400_000, tenantId, quotaSpace.id])
    const retentionOut = await ks.runRetention(Date.now(), { blobGraceMs: 0, tmpMaxAgeMs: 0 })
    assert.ok(retentionOut.expiredDocs >= 2, 'expired active document count must be >= 2')
    const afterExpireDocs = await adminCall('GET', `/admin/api/kb/spaces/${quotaSpace.id}/documents`)
    assert.equal(afterExpireDocs.body.length, 0, 'expired active document must be soft-deleted by retention')
    const afterExpirePerms = await adminCall('GET', `/admin/api/kb/spaces/${quotaSpace.id}/permissions`)
    assert.equal(afterExpirePerms.body.some(p => p.pathPrefix === 'report/filler.bin'), false, 'retention expiry must delete single-file permissions')

    // Single-file permission & move migration + directory-scoped submission listing.
    const singleFileSpace = (await adminCall('POST', '/admin/api/kb/spaces', { name: '单文件授权', slug: 'single-file-acl', syncPolicy: 'auto' })).body
    const secretFile = (await adminCall('POST', `/admin/api/kb/spaces/${singleFileSpace.id}/documents`, Buffer.from('only-this'), {
      'X-KB-Rel-Path': encodeURIComponent('reports/public-one.md'),
    })).body
    await adminCall('POST', `/admin/api/kb/spaces/${singleFileSpace.id}/documents`, Buffer.from('sibling-secret'), {
      'X-KB-Rel-Path': encodeURIComponent('reports/private-two.md'),
    })
    const singleReader = (await adminCall('POST', '/admin/api/users', { name: 'Single', email: 'single@kb.test', role: 'member' })).body
    await db.run(
      'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      ['kbp_legacy_single', tenantId, singleFileSpace.id, 'user', singleReader.id, 'reports/public-one.md', 'reports/public-one.md', 'read', Date.now()],
    )
    const effSingle = await adminCall('GET', `/admin/api/kb/spaces/${singleFileSpace.id}/effective-access?userId=${encodeURIComponent(singleReader.id)}`)
    assert.equal(effSingle.status, 200)
    assert.equal(effSingle.body.sources.some(s => s.kind === 'file' && s.pathPrefix === 'reports/public-one.md'), true)
    const singleDev = await enrollDevice(base, 'single@kb.test', 9)
    const singleDs = await (await singleDev.signedFetch('GET', API.desiredState)).json()
    const singleToken = singleDs.payload.credentials.DSMATRIX_KB_TOKEN
    const singleMan1 = await (await fetch(base + `${API.knowledgeSpaces}/${singleFileSpace.id}/manifest`, { headers: { authorization: 'Bearer ' + singleToken } })).json()
    assert.deepEqual(singleMan1.documents.map(d => d.relPath), ['reports/public-one.md'])
    const blockedSibling = await fetch(base + `${API.knowledgeBlobs}/${sha256Hex(Buffer.from('sibling-secret'))}`, { headers: { authorization: 'Bearer ' + singleToken } })
    assert.equal(blockedSibling.status, 403)
    // Move single file -> permission migrates automatically.
    assert.equal((await adminCall('PATCH', `/admin/api/kb/documents/${secretFile.id}`, { relPath: 'archive/public-renamed.md' })).status, 200)
    const singleMan2 = await (await fetch(base + `${API.knowledgeSpaces}/${singleFileSpace.id}/manifest`, { headers: { authorization: 'Bearer ' + singleToken } })).json()
    assert.deepEqual(singleMan2.documents.map(d => d.relPath), ['archive/public-renamed.md'])
    // Delete single file -> single-file permission cleaned up, recreating at same path does not restore old grant.
    assert.equal((await adminCall('DELETE', `/admin/api/kb/documents/${secretFile.id}`)).status, 200)
    assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${singleFileSpace.id}/documents`, Buffer.from('recreated-secret'), {
      'X-KB-Rel-Path': encodeURIComponent('archive/public-renamed.md'),
    })).status, 201)
    const afterDeletePerms = await adminCall('GET', `/admin/api/kb/spaces/${singleFileSpace.id}/permissions`)
    assert.equal(afterDeletePerms.body.some(p => p.pathPrefix.toLowerCase() === 'archive/public-renamed.md'), false, 'deleteDocument must clean up exact single-file permission')
    const singleMan3Res = await fetch(base + `${API.knowledgeSpaces}/${singleFileSpace.id}/manifest`, { headers: { authorization: 'Bearer ' + singleToken } })
    assert.equal(singleMan3Res.status, 403, 'recreated file must not inherit deleted single-file grant')
    // Directory-scoped maintainer can list submissions (LOWER(rel_path) SQL fix).
    const dirMaint = (await adminCall('POST', '/admin/api/users', { name: 'DirMaint', email: 'dirmaint@kb.test', role: 'member' })).body
    await db.run(
      'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      ['kbp_legacy_inbox', tenantId, singleFileSpace.id, 'user', dirMaint.id, 'inbox', 'inbox', 'maintain', Date.now()],
    )
    const dirMaintDev = await enrollDevice(base, 'dirmaint@kb.test', 9)
    const dirMaintToken = (await (await dirMaintDev.signedFetch('GET', API.desiredState)).json()).payload.credentials.DSMATRIX_KB_TOKEN
    const dirSubs = await fetch(base + `${API.knowledgeSpaces}/${singleFileSpace.id}/submissions`, { headers: { authorization: 'Bearer ' + dirMaintToken } })
    assert.equal(dirSubs.status, 200, 'directory maintainer listing submissions must succeed')

    // P1: space manager (`manage`) delegation, scoped console, cross-dept toggle, and self-service space creation limit.
    const deptA = (await adminCall('POST', '/admin/api/departments', { name: 'DeptA' })).body
    const deptB = (await adminCall('POST', '/admin/api/departments', { name: 'DeptB' })).body
    const mgrA = (await adminCall('POST', '/admin/api/users', { name: 'MgrA', email: 'mgra@kb.test', role: 'member', departmentId: deptA.id, canCreateKbSpace: true })).body
    const peerA = (await adminCall('POST', '/admin/api/users', { name: 'PeerA', email: 'peera@kb.test', role: 'member', departmentId: deptA.id })).body
    const peerB = (await adminCall('POST', '/admin/api/users', { name: 'PeerB', email: 'peerb@kb.test', role: 'member', departmentId: deptB.id })).body
    assert.equal((await adminCall('PATCH', '/admin/api/organization', { kbSpaceManagerCrossDept: false, kbMaxSpacesPerCreator: 1 })).status, 200)
    const mgrLogin = await fetch(base + '/admin/api/login/dev', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'mgra@kb.test' }),
    })
    assert.equal(mgrLogin.status, 200, 'member with canCreateKbSpace should sign in to scoped console')
    const mgrCookie = mgrLogin.headers.get('set-cookie').split(';')[0]
    const mgrCall = async (method, path, body) => {
      const res = await fetch(base + path, {
        method,
        headers: { cookie: mgrCookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }
    assert.equal((await mgrCall('GET', '/admin/api/users')).status, 403)
    assert.equal((await mgrCall('GET', '/admin/api/profiles')).status, 403)
    assert.equal((await mgrCall('GET', '/admin/api/audit')).status, 403)
    const selfSpace = await mgrCall('POST', '/admin/api/kb/spaces', { name: '部门A空间', slug: 'dept-a-space' })
    assert.equal(selfSpace.status, 201)
    const selfSpace2 = await mgrCall('POST', '/admin/api/kb/spaces', { name: '超限空间', slug: 'dept-a-over' })
    assert.equal(selfSpace2.status, 409)
    assert.equal(selfSpace2.body.error, 'kb_creator_space_limit')
    const mgrSpaces = await mgrCall('GET', '/admin/api/kb/spaces')
    assert.deepEqual(mgrSpaces.body.map(s => s.id), [selfSpace.body.id])
    // Scoped org-picker only returns DeptA when cross-dept is disabled.
    const scopedPicker = await mgrCall('GET', '/admin/api/kb/org-picker')
    assert.equal(scopedPicker.status, 200)
    assert.equal(scopedPicker.body.allowTenant, false)
    assert.equal(scopedPicker.body.users.some(u => u.id === peerB.id), false)
    assert.equal(scopedPicker.body.users.some(u => u.id === peerA.id), true)
    // Cross-dept and manage delegation refused.
    assert.equal((await mgrCall('PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: peerB.id, permission: 'read' }],
    })).body.error, 'kb_cross_dept_forbidden')
    assert.equal((await mgrCall('PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: peerA.id, permission: 'manage' }],
    })).body.error, 'kb_manage_delegation_forbidden')
    // Same-dept grant succeeds while preserving existing manage rule.
    assert.equal((await mgrCall('PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      pathPrefix: '',
      permissions: [{ targetType: 'user', targetId: peerA.id, permission: 'read' }],
    })).status, 200)
    const keptPerms = await mgrCall('GET', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`)
    assert.equal(keptPerms.body.some(p => p.targetId === mgrA.id && p.permission === 'manage'), true)
    // Enabling cross-dept toggle allows granting DeptB.
    assert.equal((await adminCall('PATCH', '/admin/api/organization', { kbSpaceManagerCrossDept: true })).status, 200)
    assert.equal((await mgrCall('PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      pathPrefix: '',
      permissions: [{ targetType: 'user', targetId: peerB.id, permission: 'read' }],
    })).status, 200)
    // Add tenant read + subfolder rule, disable cross-dept, then verify space manager preserves out-of-scope and subfolder rules.
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      pathPrefix: '',
      permissions: [
        { targetType: 'user', targetId: mgrA.id, permission: 'manage', pathPrefix: '' },
        { targetType: 'tenant', targetId: '', permission: 'read', pathPrefix: '' },
        { targetType: 'department', targetId: deptB.id, permission: 'read', pathPrefix: '' },
      ],
    })).status, 200)
    await db.run(
      'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      ['kbp_legacy_secret', tenantId, selfSpace.body.id, 'user', peerB.id, 'secret', 'secret', 'read', Date.now()],
    )
    assert.equal((await adminCall('PATCH', '/admin/api/organization', { kbSpaceManagerCrossDept: false })).status, 200)
    // Manager saves same-dept grant without pathPrefix -> preserves manage, tenant, deptB, and secret subfolder rules.
    assert.equal((await mgrCall('PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: peerA.id, permission: 'read' }],
    })).status, 200)
    const preservedPerms = await mgrCall('GET', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`)
    assert.equal(preservedPerms.body.some(p => p.targetType === 'tenant' && p.permission === 'read'), true, 'tenant rule must be preserved')
    assert.equal(preservedPerms.body.some(p => p.targetType === 'department' && p.targetId === deptB.id && p.permission === 'read'), true, 'out-of-scope dept rule must be preserved')
    assert.equal(preservedPerms.body.some(p => p.pathPrefix === 'secret' && p.targetId === peerB.id), true, 'subfolder rule must be preserved')
    assert.equal(preservedPerms.body.some(p => p.targetId === peerA.id && p.permission === 'read'), true, 'same-dept grant must be saved')
    // Manager still cannot add a brand-new cross-dept grant.
    assert.equal((await mgrCall('PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      pathPrefix: '',
      permissions: [{ targetType: 'user', targetId: peerB.id, permission: 'maintain' }],
    })).body.error, 'kb_cross_dept_forbidden')

    // P2: Three-admin separation mode (`sysadmin` / `secadmin` / `auditor`).
    const incomplete = await adminCall('PATCH', '/admin/api/organization', { threeAdminMode: true })
    assert.equal(incomplete.status, 409)
    assert.equal(incomplete.body.error, 'three_admin_roles_incomplete')
    const sysUser = (await adminCall('POST', '/admin/api/users', { name: 'SysAdmin', email: 'sys@kb.test', role: 'sysadmin', password: 'Password123' })).body
    const secUser = (await adminCall('POST', '/admin/api/users', { name: 'SecAdmin', email: 'sec@kb.test', role: 'secadmin', password: 'Password123' })).body
    // Atomic rollback: invalid passwordLoginMode alongside threeAdminMode must not convert caller role.
    const legacyAdmin = (await adminCall('POST', '/admin/api/users', { name: 'LegacyAdmin', email: 'legacy@kb.test', role: 'admin', password: 'Password123' })).body
    const roleCookie = async (email) => {
      const loginRes = await fetch(base + '/admin/api/login/dev', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      assert.equal(loginRes.status, 200)
      return loginRes.headers.get('set-cookie').split(';')[0]
    }
    const callAs = async (c, method, path, body) => {
      const isText = typeof body === 'string'
      const res = await fetch(base + path, {
        method,
        headers: { cookie: c, ...(body !== undefined ? { 'content-type': isText ? 'text/csv' : 'application/json' } : {}) },
        ...(body !== undefined ? { body: isText ? body : JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }
    const legacyCookie = await roleCookie('legacy@kb.test')
    const badSwitch = await callAs(legacyCookie, 'PATCH', '/admin/api/organization', {
      threeAdminMode: true,
      selfRole: 'secadmin',
      passwordLoginMode: 'not_a_valid_mode',
    })
    assert.equal(badSwitch.status, 400)
    const legacyAfterFail = (await adminCall('GET', '/admin/api/users')).body.find(u => u.id === legacyAdmin.id)
    assert.equal(legacyAfterFail.role, 'admin', 'failed three-admin toggle must not leave caller role converted')
    // Restore legacyAdmin to member so enabling threeAdminMode succeeds cleanly.
    assert.equal((await adminCall('PATCH', `/admin/api/users/${legacyAdmin.id}`, { role: 'member' })).status, 200)
    assert.equal((await adminCall('PATCH', '/admin/api/organization', { threeAdminMode: true })).status, 200)
    const sysCookie = await roleCookie('sys@kb.test')
    const secCookie = await roleCookie('sec@kb.test')
    const audCookie2 = await roleCookie('auditor@kb.test')
    // CSV import security in three-admin mode.
    assert.equal((await callAs(sysCookie, 'POST', '/admin/api/users/import', 'name,email,role\n,peera@kb.test,secadmin')).status, 403, 'empty name + existing email role escalation must be blocked')
    assert.equal((await callAs(sysCookie, 'POST', '/admin/api/users/import', 'name,email,role\nEvil,evil@kb.test,SECADMIN')).status, 403, 'uppercase role escalation must be blocked')
    assert.equal((await callAs(sysCookie, 'POST', '/admin/api/users/import', 'name,email,role\nEvil2,evil2@kb.test,ADMIN')).status, 403, 'uppercase legacy admin must be blocked')
    assert.equal((await callAs(sysCookie, 'POST', '/admin/api/users/import?generatePasswords=1', 'name,email\nPwUser,pwuser@kb.test')).status, 403, 'sysadmin cannot generate initial passwords via CSV')
    assert.equal((await callAs(sysCookie, 'POST', '/admin/api/users/import', 'name,email,attr:team\nPeerA,peera@kb.test,engineering')).status, 200, 'sysadmin updating non-role attr on member without role column must succeed')
    assert.equal((await callAs(secCookie, 'POST', '/admin/api/users/import', 'name,email,role\nSysAdmin,sys@kb.test,member')).body.error, 'last_sysadmin')
    assert.equal((await callAs(secCookie, 'POST', '/admin/api/users/import', 'name,email,role\nAuditor,auditor@kb.test,member')).body.error, 'last_auditor')
    assert.equal((await callAs(secCookie, 'POST', '/admin/api/users/import', 'name,email,role\nEvil3,evil3@kb.test,ADMIN')).body.error, 'admin_role_disabled_in_three_admin_mode')
    // sysadmin: can update KB quota, cannot update roles / view audit.
    assert.equal((await callAs(sysCookie, 'PATCH', '/admin/api/kb/quota', { maxFileBytes: 40 * 1024 * 1024 })).status, 200)
    assert.equal((await callAs(sysCookie, 'PATCH', `/admin/api/users/${peerA.id}`, { role: 'auditor' })).status, 403)
    assert.equal((await callAs(sysCookie, 'GET', '/admin/api/audit')).status, 403)
    // secadmin: can delegate KB space managers, cannot update KB quota / view audit / assign legacy admin.
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: peerA.id, permission: 'manage' }],
    })).status, 200)
    // S5-2 / M10-2: secadmin cannot self-grant read/maintain/manage, cannot grant manage to own department,
    // and cannot read/download/write/search KB content via console or client API even if department holds manage.
    for (const perm of ['read', 'maintain', 'manage']) {
      const secSelfGrant = await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
        permissions: [{ targetType: 'user', targetId: secUser.id, permission: perm }],
      })
      assert.equal(secSelfGrant.status, 403, `secadmin self-grant ${perm} must be refused`)
      assert.equal(secSelfGrant.body.error, 'kb_self_delegation_forbidden')
    }
    const sysDocRes = await fetch(base + `/admin/api/kb/spaces/${selfSpace.body.id}/documents`, {
      method: 'POST',
      headers: {
        cookie: sysCookie,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent('secret/three-admin.txt'),
        'X-KB-Title': encodeURIComponent('three-admin.txt'),
      },
      body: Buffer.from('confidential-kb-payload'),
    })
    assert.equal(sysDocRes.status, 201)
    const sysDoc = await sysDocRes.json()
    assert.equal((await callAs(secCookie, 'GET', `/admin/api/kb/spaces/${selfSpace.body.id}/documents`)).status, 403, 'secadmin cannot list KB documents')
    assert.equal((await callAs(secCookie, 'GET', `/admin/api/kb/documents/${sysDoc.id}`)).status, 403, 'secadmin cannot get KB document metadata')
    assert.equal((await callAs(secCookie, 'GET', `/admin/api/kb/documents/${sysDoc.id}/download`)).status, 403, 'secadmin cannot download KB documents')
    assert.equal((await callAs(secCookie, 'GET', `/admin/api/kb/documents/${sysDoc.id}/preview`)).status, 403, 'secadmin cannot preview KB documents')
    assert.equal((await callAs(secCookie, 'GET', '/admin/api/kb/submissions')).status, 403, 'secadmin cannot list KB submissions')
    // M10-11: Sec-Fetch-Site: same-site must be rejected on cookie-authenticated downloads.
    const sameSiteDl = await fetch(base + `/admin/api/kb/documents/${sysDoc.id}/download`, {
      headers: { cookie: sysCookie, 'sec-fetch-site': 'same-site' },
    })
    assert.equal(sameSiteDl.status, 403, 'same-site download navigation must be blocked')
    assert.equal((await sameSiteDl.json()).error, 'cross_site_request')
    const secDept = (await callAs(sysCookie, 'POST', '/admin/api/departments', { name: 'SecDept' })).body
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${secUser.id}`, { departmentId: secDept.id })).status, 200)
    const secOwnDeptManage = await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      pathPrefix: '',
      permissions: [{ targetType: 'department', targetId: secDept.id, permission: 'manage', pathPrefix: '' }],
    })
    assert.equal(secOwnDeptManage.status, 403, 'secadmin cannot delegate manage to own department')
    assert.equal(secOwnDeptManage.body.error, 'kb_self_delegation_forbidden')
    // Even if a pre-existing department manage row exists in DB, secadmin stays isolated across console, store, compose, and client APIs.
    await db.run(
      "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, 'department', $4, '', '', 'manage', $5)",
      ['kbp_sec_dept_inherited', tenantId, selfSpace.body.id, secDept.id, Date.now()],
    )
    const secWriteAttempt = await fetch(base + `/admin/api/kb/spaces/${selfSpace.body.id}/documents`, {
      method: 'POST',
      headers: {
        cookie: secCookie,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent('secret/sec-evil.txt'),
      },
      body: Buffer.from('nope'),
    })
    assert.equal(secWriteAttempt.status, 403, 'secadmin cannot upload KB documents even with inherited department manage')
    assert.equal((await callAs(secCookie, 'GET', `/admin/api/kb/documents/${sysDoc.id}/download`)).status, 403, 'secadmin cannot download KB documents even with inherited department manage')
    // M10-3: Single space detail must also hide folders for secadmin.
    const secSpaceDetail = await callAs(secCookie, 'GET', `/admin/api/kb/spaces/${selfSpace.body.id}`)
    assert.equal(secSpaceDetail.status, 200)
    assert.deepEqual(secSpaceDetail.body.folders, [], 'secadmin GET /admin/api/kb/spaces/:id must receive empty folders array')
    // M10-2: secadmin content isolation in knowledgeStore & compose & client /v1/knowledge/*.
    const secPerson = await app.store.user(secUser.id)
    const secStoreCheck = createKnowledgeStore(app.store, cfg, createSealer(secret))
    assert.deepEqual(await secStoreCheck.resolveUserSpaces(secPerson), [], 'secadmin must receive empty spaces')
    assert.equal(await secStoreCheck.canReadBlob(secPerson, sysDoc.sha256), false, 'secadmin cannot read blobs')
    assert.equal((await secStoreCheck.managedSpaceIds(secPerson)).size, 0, 'secadmin has no managed spaces')
    assert.deepEqual((await secStoreCheck.searchDocuments(secPerson, { query: 'confidential' })).results, [], 'secadmin search returns empty')
    const secComposed = await app.composer.compose(secPerson, undefined, { knowledge: true, knowledgeWorkspace: true })
    assert.equal(secComposed.knowledge, undefined, 'secadmin desired state must omit knowledge section')
    const secClientDev = await enrollDevice(base, 'sec@kb.test')
    const secKbTok = await secStoreCheck.ensureDeviceToken(secClientDev.deviceId, secUser.id)
    assert.equal((await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + secKbTok.token } })).status, 403, 'secadmin client /v1/knowledge/spaces must return 403')
    assert.equal((await fetch(base + `${API.knowledgeSearch}?q=confidential`, { headers: { authorization: 'Bearer ' + secKbTok.token } })).status, 403, 'secadmin client /v1/knowledge/search must return 403')
    assert.equal((await fetch(base + `${API.knowledgeBlobs}/${sysDoc.sha256}`, { headers: { authorization: 'Bearer ' + secKbTok.token } })).status, 403, 'secadmin client /v1/knowledge/blobs must return 403')
    // S2-3: sysadmin cannot mutate secadmin email or privileged attributes.
    assert.equal((await callAs(sysCookie, 'PATCH', `/admin/api/users/${secUser.id}`, { email: 'evil@kb.test' })).status, 403)
    assert.equal((await callAs(sysCookie, 'PATCH', `/admin/api/users/${secUser.id}`, { attributes: { employee_id: 'E-HIJACK' } })).status, 403)
    // CSV import by sysadmin attempting to mutate secadmin attributes must fail upfront without committing earlier rows.
    const csvBeforeCount = (await callAs(sysCookie, 'GET', '/admin/api/users')).body.length
    const csvSecHijack = await fetch(base + '/admin/api/users/import', {
      method: 'POST',
      headers: { cookie: sysCookie, 'content-type': 'text/csv' },
      body: [
        'name,email,department,employee_id',
        'CsvShouldNotCommit,csv-no-commit@kb.test,,E-OK',
        `SecUser,${secUser.email},,E-HIJACK-CSV`,
      ].join('\n'),
    })
    assert.equal(csvSecHijack.status, 403, 'sysadmin CSV import must not mutate privileged user attributes')
    assert.equal((await csvSecHijack.json()).error, 'security_role_required')
    assert.equal((await callAs(sysCookie, 'GET', '/admin/api/users')).body.length, csvBeforeCount, 'rejected CSV import must not commit earlier rows')
    // S5-1: concurrent uploads respect space/tenant quota BEFORE staging temp files and leave no .tmp-* orphans.
    const quotaBeforeRace = (await callAs(sysCookie, 'GET', '/admin/api/kb/quota')).body
    assert.equal((await callAs(sysCookie, 'PATCH', '/admin/api/kb/quota', { quotaBytes: quotaBeforeRace.physicalUsedBytes + 2 * 1024 * 1024, maxFileBytes: 1024 * 1024 })).status, 200)
    const bigSpace = (await callAs(sysCookie, 'POST', '/admin/api/kb/spaces', { name: 'QuotaRace', slug: 'quota-race', syncPolicy: 'auto', quotaBytes: 1024 * 1024 })).body
    const payload900k = Buffer.alloc(900 * 1024, 0x41)
    const raceUploads = await Promise.all([0, 1, 2].map((idx) => {
      const body = Buffer.concat([payload900k, Buffer.from([idx])])
      return fetch(base + `/admin/api/kb/spaces/${bigSpace.id}/documents`, {
        method: 'POST',
        headers: {
          cookie: sysCookie,
          'content-type': 'application/octet-stream',
          'content-length': String(body.length),
          'X-KB-Rel-Path': encodeURIComponent(`race/file-${idx}.bin`),
        },
        body,
      }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))
    }))
    assert.equal(raceUploads.filter(r => r.status === 201).length, 1, 'only one concurrent 900KB upload fits within 1MB space quota')
    assert.equal(raceUploads.filter(r => r.status === 413).length, 2, 'concurrent over-quota uploads must be rejected with 413')
    const tmpLeftovers = readdirSync(join(kbDir, tenantId)).filter(name => name.startsWith('.tmp-'))
    assert.equal(tmpLeftovers.length, 0, 'rejected concurrent uploads must leave no .tmp-* files')
    // Pending submissions do not consume logical space quota until approved, so full space quota must not block submission upload.
    assert.equal((await callAs(sysCookie, 'PATCH', `/admin/api/kb/spaces/${bigSpace.id}`, { allowContributions: true })).status, 200)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${bigSpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: peerA.id, permission: 'read' }],
    })).status, 200)
    const peerADev = await enrollDevice(base, peerA.email, 10)
    const peerAToken = (await (await peerADev.signedFetch('GET', API.desiredState)).json()).payload.credentials.DSMATRIX_KB_TOKEN
    const subWhileFull = await fetch(base + API.knowledgeSubmissions, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + peerAToken,
        'content-type': 'application/octet-stream',
        'content-length': String(200 * 1024),
        'X-KB-Space-Id': encodeURIComponent(bigSpace.id),
        'X-KB-Rel-Path': encodeURIComponent('shared/proposal.bin'),
      },
      body: Buffer.alloc(200 * 1024, 0x42),
    })
    assert.equal(subWhileFull.status, 201, 'pending submission must not be blocked by full space logical quota')
    // secadmin navigation counts must not expose pending KB submissions badge.
    const secNav = await callAs(secCookie, 'GET', '/admin/api/navigation')
    assert.equal(secNav.status, 200)
    assert.equal(secNav.body.counts.kbPendingSubmissions, 0, 'secadmin must receive 0 kbPendingSubmissions in /admin/api/navigation')
    // Concurrent chunked uploads (no Content-Length) must not over-reserve the entire space quota.
    const chunkSpaceRes = await callAs(sysCookie, 'POST', '/admin/api/kb/spaces', { name: 'ChunkRace', slug: 'chunk-race', syncPolicy: 'auto', quotaBytes: 1024 * 1024 })
    assert.equal(chunkSpaceRes.status, 201)
    const chunkSpace = chunkSpaceRes.body
    const makeChunkedBody = (size, byteVal) => new ReadableStream({
      start(controller) {
        const half = Math.floor(size / 2)
        controller.enqueue(Buffer.alloc(half, byteVal))
        setTimeout(() => {
          controller.enqueue(Buffer.alloc(size - half, byteVal))
          controller.close()
        }, 20)
      },
    })
    const chunkedUploads = await Promise.all([0, 1].map((idx) => fetch(base + `/admin/api/kb/spaces/${chunkSpace.id}/documents`, {
      method: 'POST',
      duplex: 'half',
      headers: {
        cookie: sysCookie,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent(`chunked/part-${idx}.bin`),
      },
      body: makeChunkedBody(300 * 1024, 0x50 + idx),
    }).then(r => r.status)))
    assert.deepEqual(chunkedUploads, [201, 201], 'concurrent 300KB chunked uploads must both succeed within 1MB quota')
    const chunkedOverQuota = await fetch(base + `/admin/api/kb/spaces/${chunkSpace.id}/documents`, {
      method: 'POST',
      duplex: 'half',
      headers: {
        cookie: sysCookie,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent('chunked/too-big.bin'),
      },
      body: makeChunkedBody(500 * 1024, 0x55),
    })
    assert.equal(chunkedOverQuota.status, 413, 'chunked upload exceeding remaining space quota must still fail with 413')
    await chunkedOverQuota.text()
    // S5-3: GC overlapping with same-hash re-upload must not delete the newly committed blob file.
    const gcSpace = (await callAs(sysCookie, 'POST', '/admin/api/kb/spaces', { name: 'GcRace', slug: 'gc-race', syncPolicy: 'auto' })).body
    const gcPayload = Buffer.from('gc-reupload-race-content-2026')
    const gcDigest = sha256Hex(gcPayload)
    const gcFirst = await fetch(base + `/admin/api/kb/spaces/${gcSpace.id}/documents`, {
      method: 'POST',
      headers: { cookie: sysCookie, 'content-type': 'application/octet-stream', 'X-KB-Rel-Path': encodeURIComponent('gc/item.txt') },
      body: gcPayload,
    })
    assert.equal(gcFirst.status, 201)
    const gcDoc = await gcFirst.json()
    assert.equal((await callAs(sysCookie, 'DELETE', `/admin/api/kb/documents/${gcDoc.id}`)).status, 200)
    await db.run('DELETE FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2', [tenantId, gcDoc.id])
    await db.run('DELETE FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, gcDoc.id])
    await db.run('UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3', [Date.now() - 2 * 3_600_000, tenantId, gcDigest])
    const gcStore = createKnowledgeStore(app.store, cfg, createSealer(secret))
    const [, gcReupload] = await Promise.all([
      gcStore.runRetention(Date.now(), { blobGraceMs: 60_000 }),
      fetch(base + `/admin/api/kb/spaces/${gcSpace.id}/documents`, {
        method: 'POST',
        headers: { cookie: sysCookie, 'content-type': 'application/octet-stream', 'X-KB-Rel-Path': encodeURIComponent('gc/item-reborn.txt') },
        body: gcPayload,
      }),
    ])
    assert.equal(gcReupload.status, 201)
    const gcReborn = await gcReupload.json()
    const gcDownload = await fetch(base + `/admin/api/kb/documents/${gcReborn.id}/download`, { headers: { cookie: sysCookie } })
    assert.equal(gcDownload.status, 200, 're-uploaded blob must survive concurrent GC')
    assert.deepEqual(Buffer.from(await gcDownload.arrayBuffer()), gcPayload)
    assert.equal(existsSync(gcStore.blobPath(gcDigest)), true)
    assert.equal((await callAs(secCookie, 'PATCH', '/admin/api/kb/quota', { maxFileBytes: 20 * 1024 * 1024 })).status, 403)
    assert.equal((await callAs(secCookie, 'GET', '/admin/api/audit')).status, 403)
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${peerB.id}`, { role: 'admin' })).body.error, 'admin_role_disabled_in_three_admin_mode')
    // Last role protection in three-admin mode.
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${sysUser.id}`, { role: 'member' })).body.error, 'last_sysadmin')
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${auditor.id}`, { role: 'member' })).body.error, 'last_auditor')
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${secUser.id}`, { status: 'disabled' })).body.error, 'cannot_disable_self')
    // Auditor inheriting space manage via department still gets false write capability flags.
    const audDept = (await callAs(sysCookie, 'POST', '/admin/api/departments', { name: 'AudDept' })).body
    assert.equal((await callAs(sysCookie, 'PATCH', `/admin/api/users/${auditor.id}`, { departmentId: audDept.id })).status, 200)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      pathPrefix: '',
      permissions: [{ targetType: 'department', targetId: audDept.id, permission: 'manage', pathPrefix: '' }],
    })).status, 200)
    const audSpaceDetail = await callAs(audCookie2, 'GET', `/admin/api/kb/spaces/${selfSpace.body.id}`)
    assert.equal(audSpaceDetail.status, 200)
    assert.equal(audSpaceDetail.body.canManage, false)
    assert.equal(audSpaceDetail.body.canManagePermissions, false)
    assert.equal(audSpaceDetail.body.canDelegateManagers, false)
    // auditor: can read audit log, cannot write.
    assert.equal((await callAs(audCookie2, 'GET', '/admin/api/audit')).status, 200)
    assert.equal((await callAs(audCookie2, 'PATCH', '/admin/api/kb/quota', { maxFileBytes: 10 * 1024 * 1024 })).status, 403)
    // Regression: includeFolders=1 returns folder lists for normal admin and [] for secadmin; canReadBlob enforces space permissions.
    const sysSpacesWithFolders = await callAs(sysCookie, 'GET', '/admin/api/kb/spaces?includeArchived=0&includeFolders=1')
    assert.equal(sysSpacesWithFolders.status, 200)
    const sysSelfSpace = sysSpacesWithFolders.body.find(s => s.id === selfSpace.body.id)
    assert.ok(sysSelfSpace && Array.isArray(sysSelfSpace.folders), 'sysadmin space response must include folders array')
    assert.ok(sysSelfSpace.folders.includes('secret'), 'sysadmin must see secret folder in includeFolders=1')
    const secSpacesWithFolders = await callAs(secCookie, 'GET', '/admin/api/kb/spaces?includeArchived=0&includeFolders=1')
    assert.equal(secSpacesWithFolders.status, 200)
    const secSelfSpace = secSpacesWithFolders.body.find(s => s.id === selfSpace.body.id)
    assert.ok(secSelfSpace && Array.isArray(secSelfSpace.folders), 'secadmin space response must explicitly include folders array')
    assert.deepEqual(secSelfSpace.folders, [], 'secadmin must receive empty folders array')

    const sysPerson = await app.store.user(sysUser.id)
    const auditorPerson = await app.store.user(auditor.id)
    const peerBPerson = await app.store.user(peerB.id)
    assert.ok(sysPerson && auditorPerson && peerBPerson)
    assert.equal(await gcStore.canReadBlob(auditorPerson, sysDoc.sha256), true, 'authorized member can read blob')
    assert.equal((await gcStore.managedSpaceIds(auditorPerson)).size, 0, 'auditor has no managed spaces even with department manage')
    // M10-2: Auditor retains read-only access on client /v1/knowledge/* but is rejected on all write endpoints.
    const audClientDev = await enrollDevice(base, 'auditor@kb.test')
    const audKbTok = await gcStore.ensureDeviceToken(audClientDev.deviceId, auditor.id)
    assert.equal((await fetch(base + API.knowledgeSpaces, { headers: { authorization: 'Bearer ' + audKbTok.token } })).status, 200, 'auditor can read /v1/knowledge/spaces')
    const audClientUpload = await fetch(base + `${API.knowledgeSpaces}/${selfSpace.body.id}/documents`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + audKbTok.token,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent('secret/auditor-write.txt'),
      },
      body: Buffer.from('blocked'),
    })
    assert.equal(audClientUpload.status, 403, 'auditor must be blocked from client document upload')
    const audClientFolder = await fetch(base + `${API.knowledgeSpaces}/${selfSpace.body.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + audKbTok.token, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'aud-folder' }),
    })
    assert.equal(audClientFolder.status, 403, 'auditor must be blocked from client folder creation')
    assert.equal(await gcStore.canReadBlob(peerBPerson, sysDoc.sha256), false, 'unauthorized member cannot read blob')
    assert.equal(await gcStore.canReadBlob(sysPerson, '0'.repeat(64)), false, 'unknown sha256 returns false')

    // Prefix-scoped access (legacy read row): manifestHash from resolveUserSpaces must match buildManifest, and canReadBlob must enforce prefix.
    const pubDocRes = await fetch(base + `/admin/api/kb/spaces/${selfSpace.body.id}/documents`, {
      method: 'POST',
      headers: {
        cookie: sysCookie,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent('public/open.txt'),
        'X-KB-Title': encodeURIComponent('open.txt'),
      },
      body: Buffer.from('public-kb-payload'),
    })
    assert.equal(pubDocRes.status, 201)
    const pubDoc = await pubDocRes.json()
    await db.run(
      'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      ['kbp_legacy_pub', tenantId, selfSpace.body.id, 'user', peerB.id, 'public', 'public', 'read', Date.now()],
    )
    assert.equal(await gcStore.canReadBlob(peerBPerson, pubDoc.sha256), true, 'prefix-scoped member can read allowed prefix blob')
    assert.equal(await gcStore.canReadBlob(peerBPerson, sysDoc.sha256), false, 'prefix-scoped member cannot read disallowed prefix blob')
    const scopedSpaces = await gcStore.resolveUserSpaces(peerBPerson, undefined, { includeDocuments: true })
    const scopedSummary = scopedSpaces.find(s => s.id === selfSpace.body.id)
    const scopedManifest = await gcStore.buildManifest(selfSpace.body.id, peerBPerson)
    assert.ok(scopedSummary, 'prefix-scoped member must see space in resolveUserSpaces')
    assert.equal(scopedSummary.manifestHash, scopedManifest.manifestHash, 'resolveUserSpaces manifestHash must match buildManifest for prefix-scoped space')

    // Single secadmin must NOT be able to disable three-admin mode over HTTP; only offline CLI can.
    const disableRefused = await callAs(secCookie, 'PATCH', '/admin/api/organization', { threeAdminMode: false })
    assert.equal(disableRefused.status, 403, 'single secadmin must be refused when disabling three-admin mode over HTTP')
    assert.equal(disableRefused.body.error, 'three_admin_disable_requires_cli')
    assert.equal(await app.store.disableThreeAdminMode(), true)

    // ---- Dual space model (department vs project), client folder governance, sharers, submission preview & withdraw ----
    const projRes = await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'Alpha Project',
      slug: 'alpha-project',
      spaceType: 'project',
      syncPolicy: 'auto',
      allowContributions: true,
    })
    assert.equal(projRes.status, 201)
    const projSpace = projRes.body
    assert.equal(projSpace.spaceType, 'project')
    assert.equal(spaceA.spaceType, 'department')

    // Project space rejects tenant & department permissions and cannot be linked to profiles
    const projTenantErr = await adminCall('PUT', `/admin/api/kb/spaces/${projSpace.id}/permissions`, {
      permissions: [{ targetType: 'tenant', targetId: '', permission: 'read' }],
    })
    assert.equal(projTenantErr.status, 400)
    assert.equal(projTenantErr.body.error, 'kb_project_space_user_only')
    const projDeptErr = await adminCall('PUT', `/admin/api/kb/spaces/${projSpace.id}/permissions`, {
      permissions: [{ targetType: 'department', targetId: rootDept.id, permission: 'read' }],
    })
    assert.equal(projDeptErr.status, 400)
    assert.equal(projDeptErr.body.error, 'kb_project_space_user_only')
    const projProfileErr = await adminCall('POST', '/admin/api/profiles', {
      name: 'Forbidden Project Profile',
      spec: { knowledgeLibrary: [projSpace.id] },
    })
    assert.equal(projProfileErr.status, 400)
    assert.equal(projProfileErr.body.error, 'kb_project_space_profile_forbidden')

    // Assign project space manager + member; keep outsider outside project space
    const projMgr = (await adminCall('POST', '/admin/api/users', { name: 'ProjMgr', email: 'proj-mgr@kb.test', role: 'member' })).body
    const projMember = (await adminCall('POST', '/admin/api/users', { name: 'ProjMember', email: 'proj-member@kb.test', role: 'member' })).body
    const projOutsider = (await adminCall('POST', '/admin/api/users', { name: 'ProjOutsider', email: 'proj-outsider@kb.test', role: 'member' })).body
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${projSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: projMgr.id, permission: 'manage' },
        { targetType: 'user', targetId: projMember.id, permission: 'read' },
      ],
    })).status, 200)

    // Protocol v11 strips spaceType + isManager; protocol v12 receives both
    const devProjMgr11 = await enrollDevice(base, 'proj-mgr@kb.test', 11)
    const dsMgr11Res = await devProjMgr11.signedFetch('GET', API.desiredState)
    assert.equal(dsMgr11Res.status, 200)
    const dsMgr11 = await dsMgr11Res.json()
    const mgrSpace11 = dsMgr11.payload.knowledge.spaces.find(s => s.id === projSpace.id)
    assert.equal('spaceType' in mgrSpace11, false, 'protocol < 12 must strip spaceType')
    assert.equal('isManager' in mgrSpace11, false, 'protocol < 12 must strip isManager')

    const devProjMgr12 = await enrollDevice(base, 'proj-mgr@kb.test', 12)
    const dsMgr12Res = await devProjMgr12.signedFetch('GET', API.desiredState)
    assert.equal(dsMgr12Res.status, 200)
    const dsMgr12 = await dsMgr12Res.json()
    const mgrSpace12 = dsMgr12.payload.knowledge.spaces.find(s => s.id === projSpace.id)
    assert.equal(mgrSpace12.spaceType, 'project')
    assert.equal(mgrSpace12.isManager, true)

    const projMgrToken = dsMgr12.payload.credentials.DSMATRIX_KB_TOKEN
    const devProjMember = await enrollDevice(base, 'proj-member@kb.test', 12)
    const projMemberToken = (await (await devProjMember.signedFetch('GET', API.desiredState)).json()).payload.credentials.DSMATRIX_KB_TOKEN
    // Give outsider read access to an unrelated space so they hold a valid kb token while remaining outside projSpace
    const outsiderSpace = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'Outsider Space', slug: 'outsider-space', syncPolicy: 'auto' })).body
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${outsiderSpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: projOutsider.id, permission: 'read' }],
    })).status, 200)
    const devProjOutsider = await enrollDevice(base, 'proj-outsider@kb.test', 12)
    const projOutsiderToken = (await (await devProjOutsider.signedFetch('GET', API.desiredState)).json()).payload.credentials.DSMATRIX_KB_TOKEN
    assert.ok(projOutsiderToken && projOutsiderToken.startsWith('kb-dsmatrix-'))

    // Client folder CRUD (explicit empty folder + rename + non-empty 409 + recursive delete)
    const mkFolderRes = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'design/specs' }),
    })
    assert.equal(mkFolderRes.status, 201)
    const projMan1 = await (await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/manifest`, {
      headers: { authorization: 'Bearer ' + projMgrToken },
    })).json()
    assert.ok(Array.isArray(projMan1.folders) && projMan1.folders.includes('design/specs'), 'manifest must include explicit empty folders')

    const rnFolderRes = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'design/specs', toPrefix: 'design/v2' }),
    })
    assert.equal(rnFolderRes.status, 200)
    const projMan2 = await (await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/manifest`, {
      headers: { authorization: 'Bearer ' + projMgrToken },
    })).json()
    assert.ok(projMan2.folders.includes('design/v2') && !projMan2.folders.includes('design/specs'))

    // Space members & folder sharers (rejects non-member with 403)
    const membersRes = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/members`, {
      headers: { authorization: 'Bearer ' + projMgrToken },
    })
    assert.equal(membersRes.status, 200)
    const membersBody = await membersRes.json()
    assert.deepEqual(membersBody.members.map(m => m.id).sort(), [projMgr.id, projMember.id].sort())
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/members`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).status, 403, 'non-manager cannot list space members')

    const badSharerRes = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folder-permissions`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ pathPrefix: 'design/v2', userIds: [projOutsider.id] }),
    })
    assert.equal(badSharerRes.status, 403)
    assert.equal((await badSharerRes.json()).error, 'kb_target_not_space_member')

    const setSharerRes = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folder-permissions`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ pathPrefix: 'design/v2', userIds: [projMember.id] }),
    })
    assert.equal(setSharerRes.status, 200)

    // Sharer can upload directly to assigned folder, blocked on unassigned folder
    const sharerUpOk = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/documents`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + projMemberToken,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent('design/v2/spec.md'),
      },
      body: Buffer.from('# Spec v2'),
    })
    assert.equal(sharerUpOk.status, 201)
    const sharerUpDenied = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/documents`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + projMemberToken,
        'content-type': 'application/octet-stream',
        'X-KB-Rel-Path': encodeURIComponent('other/nope.md'),
      },
      body: Buffer.from('# Nope'),
    })
    assert.equal(sharerUpDenied.status, 403)

    // Client submission preview, download, outsider 403, and author withdraw
    const projSubRes = await fetch(base + API.knowledgeSubmissions, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + projMemberToken,
        'content-type': 'application/octet-stream',
        'x-kb-space-id': projSpace.id,
        'x-kb-rel-path': encodeURIComponent('other/draft.md'),
        'x-kb-title': encodeURIComponent('Draft Doc'),
      },
      body: Buffer.from('# Draft Content'),
    })
    assert.equal(projSubRes.status, 201)
    const projSub = await projSubRes.json()

    const mgrPreview = await fetch(base + `${API.knowledgeSubmissions}/${projSub.id}/preview`, {
      headers: { authorization: 'Bearer ' + projMgrToken },
    })
    assert.equal(mgrPreview.status, 200)
    assert.equal(await mgrPreview.text(), '# Draft Content')
    const authorPreview = await fetch(base + `${API.knowledgeSubmissions}/${projSub.id}/preview`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })
    assert.equal(authorPreview.status, 200)
    assert.equal((await fetch(base + `${API.knowledgeSubmissions}/${projSub.id}/preview`, {
      headers: { authorization: 'Bearer ' + projOutsiderToken },
    })).status, 403)
    const mgrDownload = await fetch(base + `${API.knowledgeSubmissions}/${projSub.id}/download`, {
      headers: { authorization: 'Bearer ' + projMgrToken },
    })
    assert.equal(mgrDownload.status, 200)
    assert.equal(await mgrDownload.text(), '# Draft Content')
    assert.equal((await fetch(base + `${API.knowledgeSubmissions}/${projSub.id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + projMgrToken },
    })).status, 403, 'only author may withdraw submission')
    assert.equal((await fetch(base + `${API.knowledgeSubmissions}/${projSub.id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).status, 200)

    // Non-empty folder delete returns 409; recursive=1 deletes documents and folder
    const delNonEmpty = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folders?path=${encodeURIComponent('design/v2')}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + projMgrToken },
    })
    assert.equal(delNonEmpty.status, 409)
    // Ancestor file collision guard on empty-folder rename and client folder-permissions
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'empty-src' }),
    })).status, 201)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folders/rename`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ fromPrefix: 'empty-src', toPrefix: 'design/v2/spec.md/nested' }),
    })).status, 409, 'renaming empty folder beneath existing file path must fail with 409')
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folder-permissions`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ pathPrefix: 'design/v2/spec.md/nested', userIds: [projMember.id] }),
    })).status, 409, 'setting folder sharers beneath existing file path must fail with 409')
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folders?path=${encodeURIComponent('empty-src')}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + projMgrToken },
    })).status, 200)
    const delRecursive = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folders?path=${encodeURIComponent('design/v2')}&recursive=1`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + projMgrToken },
    })
    assert.equal(delRecursive.status, 200)

    // Removing space member from console cascades removal of their folder sharer rows while preserving remaining members
    const setSharerAgain = await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folder-permissions`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ pathPrefix: 'shared', userIds: [projMember.id] }),
    })
    assert.equal(setSharerAgain.status, 200)
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${projSpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: projMgr.id, permission: 'manage' }],
    })).status, 200)
    const folderPermsAfterKick = await (await fetch(base + `${API.knowledgeSpaces}/${projSpace.id}/folder-permissions`, {
      headers: { authorization: 'Bearer ' + projMgrToken },
    })).json()
    assert.equal(folderPermsAfterKick.permissions.some(p => p.targetId === projMember.id), false, 'removing space member must cascade-revoke folder sharer rows')

    // Regression: legacy department/tenant folder permissions are cascade-revoked when root access is removed
    const legacyDept = (await adminCall('POST', '/admin/api/departments', { name: 'LegacyFolderDept' })).body
    const legacySpace = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'LegacyFolderSpace', slug: 'legacy-folder-space', spaceType: 'department' })).body
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${legacySpace.id}/permissions`, {
      permissions: [
        { targetType: 'department', targetId: legacyDept.id, permission: 'read' },
        { targetType: 'tenant', targetId: tenantId, permission: 'read' },
      ],
    })).status, 200)
    await db.run(
      `INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at)
       VALUES ($1, $2, $3, 'department', $4, 'maintain', 'legacy-sub', 'legacy-sub', 'migration', $5)`,
      ['kbp_legacy_dept', tenantId, legacySpace.id, legacyDept.id, Date.now()],
    )
    await db.run(
      `INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at)
       VALUES ($1, $2, $3, 'tenant', $4, 'maintain', 'legacy-all', 'legacy-all', 'migration', $5)`,
      ['kbp_legacy_tenant', tenantId, legacySpace.id, tenantId, Date.now()],
    )
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${legacySpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: projMgr.id, permission: 'manage' }],
    })).status, 200)
    const remainingLegacySubPerms = await db.all(
      "SELECT id FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower <> ''",
      [tenantId, legacySpace.id],
    )
    assert.equal(remainingLegacySubPerms.length, 0, 'legacy department/tenant folder rules must be cascade-revoked when root grants are removed')

    // Regression: safe direct open whitelist blocks executable/script submissions while permitting safe docs
    const { isSafeDirectOpenExtension } = await import('../packages/knowledge-plugin/src/shared/types.ts')
    assert.equal(isSafeDirectOpenExtension('guide.pdf'), true)
    assert.equal(isSafeDirectOpenExtension('report.docx'), true)
    assert.equal(isSafeDirectOpenExtension('notes.md'), true)
    assert.equal(isSafeDirectOpenExtension('payload.bat'), false)
    assert.equal(isSafeDirectOpenExtension('installer.exe'), false)
    assert.equal(isSafeDirectOpenExtension('run.ps1'), false)
    assert.equal(isSafeDirectOpenExtension('evil.lnk'), false)
    assert.equal(isSafeDirectOpenExtension('script.command'), false)
    assert.equal(isSafeDirectOpenExtension('macro.docm'), false)
    assert.equal(isSafeDirectOpenExtension('xss.svg'), false)

    // 2.9 Incremental /changes pagination, folder tombstones, OpenXML extraction, and ACL-scoped FTS search
    function makeZip(entries) {
      const localParts = []
      const centralParts = []
      let offset = 0
      for (const [name, content] of entries) {
        const nameBuf = Buffer.from(name, 'utf8')
        const rawBuf = Buffer.from(content, 'utf8')
        const deflated = deflateRawSync(rawBuf)
        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(0, 6)
        local.writeUInt16LE(8, 8)
        local.writeUInt32LE(deflated.length, 18)
        local.writeUInt32LE(rawBuf.length, 22)
        local.writeUInt16LE(nameBuf.length, 26)
        local.writeUInt16LE(0, 28)
        localParts.push(local, nameBuf, deflated)

        const central = Buffer.alloc(46)
        central.writeUInt32LE(0x02014b50, 0)
        central.writeUInt16LE(20, 4)
        central.writeUInt16LE(20, 6)
        central.writeUInt16LE(0, 8)
        central.writeUInt16LE(8, 10)
        central.writeUInt32LE(deflated.length, 20)
        central.writeUInt32LE(rawBuf.length, 24)
        central.writeUInt16LE(nameBuf.length, 28)
        central.writeUInt16LE(0, 30)
        central.writeUInt16LE(0, 32)
        central.writeUInt32LE(offset, 42)
        centralParts.push(central, nameBuf)
        offset += local.length + nameBuf.length + deflated.length
      }
      const centralBuf = Buffer.concat(centralParts)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0)
      eocd.writeUInt16LE(entries.length, 8)
      eocd.writeUInt16LE(entries.length, 10)
      eocd.writeUInt32LE(centralBuf.length, 12)
      eocd.writeUInt32LE(offset, 16)
      eocd.writeUInt16LE(0, 20)
      return Buffer.concat([...localParts, centralBuf, eocd])
    }

    const searchSpace = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'Searchable Optional Space',
      slug: 'searchable-optional',
      syncPolicy: 'optional',
    })).body
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${searchSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: projMgr.id, permission: 'manage' },
        { targetType: 'user', targetId: projMember.id, permission: 'read' },
      ],
    })).status, 200)

    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'handbook/alpha' }),
    })).status, 201)

    const uploadKb = async (relPath, title, body) => {
      const res = await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/documents`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + projMgrToken,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent(relPath),
          'X-KB-Title': encodeURIComponent(title),
        },
        body,
      })
      assert.equal(res.status, 201, `upload ${relPath} failed: ${res.status}`)
      return res.json()
    }

    const docMd = await uploadKb(
      'handbook/alpha/onboarding.md',
      '新员工入职手册',
      Buffer.from('# 入职指南\n\n报销流程审批与企业差旅规范：QuantumLedgerOnboardingToken'),
    )
    const docDocx = await uploadKb(
      'handbook/alpha/policy.docx',
      '差旅政策',
      makeZip([['word/document.xml', '<w:document><w:body><w:p><w:r><w:t>季度差旅补贴 DocxUniqueKeyword &amp; 报销标准</w:t></w:r></w:p></w:body></w:document>']]),
    )
    const docXlsx = await uploadKb(
      'handbook/budget.xlsx',
      '年度预算表',
      makeZip([['xl/sharedStrings.xml', '<sst><si><t>XlsxBudgetKeyword 研发经费核算</t></si></sst>']]),
    )
    const docPptx = await uploadKb(
      'handbook/roadmap.pptx',
      '季度路线图',
      makeZip([['ppt/slides/slide1.xml', '<p:sld><a:t>PptxRoadmapKeyword 产品架构演进</a:t></p:sld>']]),
    )

    // Initial paginated /changes?sinceRevision=0&limit=2
    const page1Res = await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=0&limit=2`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })
    assert.equal(page1Res.status, 200)
    const page1 = await page1Res.json()
    assert.equal(page1.incremental, false)
    assert.equal(page1.documents.length, 2)
    assert.equal(page1.hasMore, true)
    assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0)
    assert.ok(page1.folders.includes('handbook/alpha'))

    const page2Res = await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=0&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })
    assert.equal(page2Res.status, 200)
    const page2 = await page2Res.json()
    assert.equal(page2.documents.length, 2)
    assert.equal(page2.hasMore, false)
    assert.equal(page2.nextCursor, null)
    const initialRev = page2.manifestRevision
    assert.ok(initialRev >= 4)

    // Incremental /changes with no changes returns empty
    const noChange = await (await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=${initialRev}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(noChange.incremental, true)
    assert.equal(noChange.documents.length, 0)
    assert.equal(noChange.deletedDocumentIds.length, 0)

    // Delete docPptx + create & delete folder -> incremental /changes surfaces tombstones
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/documents/${docPptx.id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + projMgrToken },
    })).status, 200)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'temp-folder' }),
    })).status, 201)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/folders?path=temp-folder`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + projMgrToken },
    })).status, 200)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/folders`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'new-folder' }),
    })).status, 201)

    const deltaRes = await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=${initialRev}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })
    assert.equal(deltaRes.status, 200)
    const delta = await deltaRes.json()
    assert.equal(delta.incremental, true)
    assert.ok(delta.manifestRevision > initialRev)
    assert.ok(delta.deletedDocumentIds.includes(docPptx.id), 'incremental changes must include deleted document tombstone')
    assert.ok(delta.folders?.includes('new-folder'), 'incremental changes must include created folder')
    assert.ok(delta.deletedFolders?.includes('temp-folder'), 'incremental changes must include deleted folder tombstone')

    // Full-text + CJK + OpenXML search across unsubscribed optional space (projMember has not subscribed)
    const searchEn = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('QuantumLedgerOnboardingToken')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(searchEn.results.length, 1)
    assert.equal(searchEn.results[0].documentId, docMd.id)
    assert.equal(searchEn.results[0].synced, false, 'unsubscribed optional space must report synced=false')
    assert.ok(searchEn.results[0].snippet.includes('QuantumLedgerOnboardingToken'))

    // On-demand blob download works for unsubscribed optional space hits
    const onDemandBlob = await fetch(base + `${API.knowledgeBlobs}/${searchEn.results[0].sha256}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })
    assert.equal(onDemandBlob.status, 200)
    assert.ok((await onDemandBlob.text()).includes('QuantumLedgerOnboardingToken'))

    // CJK substring search + Office OpenXML body search (.docx & .xlsx)
    const searchCjk = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('企业差旅规范')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.ok(searchCjk.results.some(hit => hit.documentId === docMd.id), 'CJK body substring search must match')

    const searchDocx = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('DocxUniqueKeyword')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.ok(searchDocx.results.some(hit => hit.documentId === docDocx.id), '.docx body text must be indexed')

    const searchXlsx = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('XlsxBudgetKeyword')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.ok(searchXlsx.results.some(hit => hit.documentId === docXlsx.id), '.xlsx sharedStrings text must be indexed')

    // Deleted .pptx document must not appear in search results
    const searchDeleted = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('PptxRoadmapKeyword')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(searchDeleted.results.length, 0, 'deleted document must be removed from search index')

    // pathPrefix filter scopes results
    const searchScoped = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('XlsxBudgetKeyword')}&spaceId=${searchSpace.id}&pathPrefix=${encodeURIComponent('handbook/alpha')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(searchScoped.results.length, 0, 'pathPrefix must exclude documents outside prefix')

    // ACL isolation: outsider without space access gets zero hits
    const searchOutsider = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('QuantumLedgerOnboardingToken')}`, {
      headers: { authorization: 'Bearer ' + projOutsiderToken },
    })).json()
    assert.equal(searchOutsider.results.length, 0, 'unauthorized user must receive zero search hits')

    // Hardening regressions: NUL byte query rejected 400, invalid cursor rejected 400, OpenXML split <w:r><w:t> runs, backfillSearchIndexBatch, and prefix-scoped ACL revocation
    const nulSearchRes = await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('abc\0def')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })
    assert.equal(nulSearchRes.status, 400, 'NUL byte in search query must return 400')

    const badCursorRes = await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=0&cursor=bad-cursor`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })
    assert.equal(badCursorRes.status, 400, 'malformed /changes cursor must return 400')
    assert.ok(page1.nextCursor.startsWith('v1:'), '/changes cursor must carry structured v1:<upperRevision>:<lastId> format')

    const splitDocx = await uploadKb(
      'handbook/alpha/split-runs.docx',
      '拆分词组测试',
      makeZip([['word/document.xml', '<w:document><w:body><w:p><w:r><w:t>SplitWord</w:t></w:r><w:r><w:t>ConcatToken</w:t></w:r></w:p></w:body></w:document>']]),
    )
    const searchSplit = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('SplitWordConcatToken')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.ok(searchSplit.results.some(hit => hit.documentId === splitDocx.id), 'split <w:r><w:t> runs must concatenate without inserting stray spaces')

    // Backfill search index for legacy rows with empty indexed_sha256
    const ksBackfill = createKnowledgeStore(app.store, cfg, createSealer(secret))
    await db.run(
      "UPDATE kb_document_search SET body_text = '', indexed_sha256 = '' WHERE tenant_id = $1 AND document_id = $2",
      [tenantId, docMd.id],
    )
    const backfilledCount = await ksBackfill.backfillSearchIndexBatch(50)
    assert.ok(backfilledCount >= 1, 'backfillSearchIndexBatch must re-index rows with empty indexed_sha256')
    const searchAfterBackfill = await (await fetch(base + `${API.knowledgeSearch}?q=${encodeURIComponent('QuantumLedgerOnboardingToken')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.ok(searchAfterBackfill.results.some(hit => hit.documentId === docMd.id), 'backfilled document must be searchable again')

    // Trash purge advances min_incremental_revision so old revisions fall back to full sync (incremental=false)
    const prePurgeRev = (await (await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=0`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()).manifestRevision
    await db.run(
      'UPDATE kb_documents SET deleted_at = $1 WHERE tenant_id = $2 AND id = $3',
      [Date.now() - 40 * 86_400_000, tenantId, docPptx.id],
    )
    const purgeResult = await ksBackfill.runRetention(Date.now())
    assert.ok(purgeResult.trashedDocs >= 1)
    const postPurgeChanges = await (await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=${Math.max(1, prePurgeRev - 1)}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(postPurgeChanges.incremental, false, 'sinceRevision behind min_incremental_revision must downgrade to incremental=false')

    // M10-5: Ahead-of-server sinceRevision downgrades to full sync (incremental=false).
    const aheadChanges = await (await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=999999`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(aheadChanges.incremental, false, 'sinceRevision > manifestRevision must downgrade to full sync')
    assert.ok(aheadChanges.documents.length > 0)

    // M10-4: Permission expansion advances min_incremental_revision so prefix-scoped user sees pre-existing docs on next /changes.
    const aclExpSpace = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'ACL Expand Space',
      slug: 'acl-expand-space',
      syncPolicy: 'optional',
    })).body
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${aclExpSpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: projMgr.id, permission: 'manage' }],
    })).status, 200)
    const expDocPub = await fetch(base + `/admin/api/kb/spaces/${aclExpSpace.id}/documents`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'text/plain', 'X-KB-Rel-Path': encodeURIComponent('public/a.txt') },
      body: Buffer.from('pub'),
    })
    assert.equal(expDocPub.status, 201)
    const expDocPriv = await fetch(base + `/admin/api/kb/spaces/${aclExpSpace.id}/documents`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'text/plain', 'X-KB-Rel-Path': encodeURIComponent('private/b.txt') },
      body: Buffer.from('priv'),
    })
    assert.equal(expDocPriv.status, 201)
    await db.run(
      "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, path_prefix, path_prefix_lower, permission, created_at) VALUES ($1, $2, $3, 'user', $4, 'public', 'public', 'read', $5)",
      ['kbp_exp_pub_only', tenantId, aclExpSpace.id, projMember.id, Date.now()],
    )
    const beforeExp = await (await fetch(base + `${API.knowledgeSpaces}/${aclExpSpace.id}/changes?sinceRevision=0`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(beforeExp.documents.length, 1)
    // Expand member to full space access via replacePermissions -> min_incremental_revision advances!
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${aclExpSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: projMgr.id, permission: 'manage' },
        { targetType: 'user', targetId: projMember.id, permission: 'read' },
      ],
    })).status, 200)
    const afterExp = await (await fetch(base + `${API.knowledgeSpaces}/${aclExpSpace.id}/changes?sinceRevision=${beforeExp.manifestRevision}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.equal(afterExp.incremental, false, 'ACL expansion must advance min_incremental_revision to trigger full sync')
    assert.equal(afterExp.documents.length, 2, 'expanded user must receive pre-existing private/b.txt')

    // M10-7: NUL bytes in cursor/spaceId/pathPrefix/admin q/prefix return 400 (not 500), and pathPrefix normalizes backslashes.
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${searchSpace.id}/changes?sinceRevision=0&cursor=${encodeURIComponent('v1:1:abc\0def')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).status, 400, 'cursor with NUL byte must return 400')
    assert.equal((await fetch(base + `${API.knowledgeSearch}?q=test&spaceId=${encodeURIComponent('sp\0x')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).status, 400, 'spaceId with NUL byte must return 400')
    assert.equal((await fetch(base + `${API.knowledgeSearch}?q=test&pathPrefix=${encodeURIComponent('dir\0sub')}`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).status, 400, 'pathPrefix with NUL byte must return 400')
    assert.equal((await fetch(base + `/admin/api/kb/spaces/${searchSpace.id}/documents?q=${encodeURIComponent('a\0b')}`, {
      headers: { cookie },
    })).status, 400, 'admin documents q with NUL byte must return 400')
    assert.equal((await fetch(base + `/admin/api/kb/spaces/${searchSpace.id}/documents?prefix=${encodeURIComponent('a\0b')}`, {
      headers: { cookie },
    })).status, 400, 'admin documents prefix with NUL byte must return 400')

    // M10-1: 2MB unclosed XML tags in OpenXML must finish linearly in well under 500ms (no O(N^2) ReDoS).
    const redosXmlA = '<w:br '.repeat(300_000)
    const redosDocx = makeZip([['word/document.xml', redosXmlA]])
    const t0 = performance.now()
    await extractSearchableTextFromBuffer(redosDocx, 'redos.docx')
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 500, `2MB unclosed XML tag extraction must complete linearly (< 500ms), took ${elapsedMs.toFixed(1)}ms`)

    // M10-9: Plain text > 512KB with a 3-byte UTF-8 character straddling the 512KB boundary must not emit trailing U+FFFD.
    const cjkPad = Buffer.concat([Buffer.alloc(MAX_SEARCH_BODY_BYTES - 1, 0x61), Buffer.from('中', 'utf8'), Buffer.from('tail', 'utf8')])
    const extractedBoundary = await extractSearchableTextFromBuffer(cjkPad, 'boundary.txt')
    assert.equal(extractedBoundary.includes('\uFFFD'), false, '512KB boundary cut inside multi-byte UTF-8 must not produce U+FFFD')
    assert.equal(extractedBoundary.length, MAX_SEARCH_BODY_BYTES - 1)

    // M10-12: Renaming a .bin document to .md resets indexed_sha256 so backfill extracts its body text.
    const binUpload = await fetch(base + `/admin/api/kb/spaces/${aclExpSpace.id}/documents`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/octet-stream', 'X-KB-Rel-Path': encodeURIComponent('rename-ext/data.bin') },
      body: Buffer.from('UniqueRenamedMarkdownBodyToken9988'),
    })
    assert.equal(binUpload.status, 201)
    const binDoc = await binUpload.json()
    assert.equal((await adminCall('PATCH', `/admin/api/kb/documents/${binDoc.id}`, { relPath: 'rename-ext/data.md' })).status, 200)
    const afterRenameRow = await db.get('SELECT indexed_sha256 FROM kb_document_search WHERE tenant_id = $1 AND document_id = $2', [tenantId, binDoc.id])
    assert.equal(afterRenameRow?.indexed_sha256, '', 'renaming across file extensions must reset indexed_sha256')
    await ksBackfill.backfillSearchIndexBatch(50)
    const afterRenameSearch = await (await fetch(base + `${API.knowledgeSearch}?q=UniqueRenamedMarkdownBodyToken9988`, {
      headers: { authorization: 'Bearer ' + projMemberToken },
    })).json()
    assert.ok(afterRenameSearch.results.some(hit => hit.documentId === binDoc.id), 'backfill after .bin->.md rename must index text body')

    // ---- 2.10 Protocol v17 client project space self-service ----
    const selfDeptA = (await adminCall('POST', '/admin/api/departments', { name: 'ClientSelfDeptA' })).body
    const selfDeptASub = (await adminCall('POST', '/admin/api/departments', { name: 'ClientSelfDeptASub', parentId: selfDeptA.id })).body
    const selfDeptB = (await adminCall('POST', '/admin/api/departments', { name: 'ClientSelfDeptB' })).body
    const zeroCreator = (await adminCall('POST', '/admin/api/users', {
      name: 'ZeroCreator', email: 'zero-creator@kb.test', role: 'member', departmentId: selfDeptA.id, canCreateKbSpace: true,
    })).body
    const peerDeptASub = (await adminCall('POST', '/admin/api/users', {
      name: 'PeerDeptASub', email: 'peer-a-sub@kb.test', role: 'member', departmentId: selfDeptASub.id,
    })).body
    const peerDeptB = (await adminCall('POST', '/admin/api/users', {
      name: 'PeerDeptB', email: 'peer-b@kb.test', role: 'member', departmentId: selfDeptB.id,
    })).body
    const noCreateMember = (await adminCall('POST', '/admin/api/users', {
      name: 'NoCreateMember', email: 'no-create@kb.test', role: 'member', departmentId: selfDeptA.id,
    })).body
    const kbServiceAccountRes = await adminCall('POST', '/admin/api/service-accounts', {
      name: 'KB Bot Service', ownerUserId: zeroCreator.id, departmentId: selfDeptA.id,
    })
    assert.equal(kbServiceAccountRes.status, 201)
    const kbServiceAccount = kbServiceAccountRes.body
    assert.equal(kbServiceAccount.account_kind, 'service')

    // Restrict cross-department sharing and set creator quota to 1.
    assert.equal((await adminCall('PATCH', '/admin/api/organization', {
      kbSpaceManagerCrossDept: false,
      kbMaxSpacesPerCreator: 1,
    })).status, 200)

    // Protocol v16 client: zero-space creator gets NO knowledge section, and legacy spaces strip description & creationPolicy.
    const devZero16 = await enrollDevice(base, 'zero-creator@kb.test', 16)
    const dsZero16 = await (await devZero16.signedFetch('GET', API.desiredState)).json()
    assert.equal(dsZero16.payload.knowledge, undefined, 'protocol 16 zero-space creator must not receive state.knowledge')

    // Protocol v17 client: zero-space authorized creator receives state.knowledge with spaces=[] + creationPolicy + KB token.
    const devZero17 = await enrollDevice(base, 'zero-creator@kb.test', 17)
    const dsZero17Res = await devZero17.signedFetch('GET', API.desiredState)
    assert.equal(dsZero17Res.status, 200)
    const dsZero17 = await dsZero17Res.json()
    assert.ok(dsZero17.payload.knowledge, 'protocol 17 zero-space creator must receive state.knowledge')
    assert.deepEqual(dsZero17.payload.knowledge.spaces, [])
    assert.deepEqual(dsZero17.payload.knowledge.creationPolicy, {
      enabled: true,
      allowedSpaceTypes: ['project'],
      crossDeptAllowed: false,
      maxSpacesPerCreator: 1,
      createdCount: 0,
    })
    const zeroCreatorToken = dsZero17.payload.credentials.DSMATRIX_KB_TOKEN
    assert.ok(zeroCreatorToken && zeroCreatorToken.startsWith('kb-dsmatrix-'))

    // GET /v1/knowledge/spaces returns creationPolicy alongside spaces.
    const listZeroSpaces = await (await fetch(base + API.knowledgeSpaces, {
      headers: { authorization: 'Bearer ' + zeroCreatorToken },
    })).json()
    assert.deepEqual(listZeroSpaces.spaces, [])
    assert.equal(listZeroSpaces.creationPolicy?.enabled, true)

    // Unauthorized normal member cannot call org-picker or create space.
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${outsiderSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: projOutsider.id, permission: 'read' },
        { targetType: 'user', targetId: noCreateMember.id, permission: 'read' },
      ],
    })).status, 200)
    const devNoCreate = await enrollDevice(base, 'no-create@kb.test', 17)
    const noCreateToken = (await (await devNoCreate.signedFetch('GET', API.desiredState)).json()).payload.credentials.DSMATRIX_KB_TOKEN
    assert.equal((await fetch(base + API.knowledgeOrgPicker, {
      headers: { authorization: 'Bearer ' + noCreateToken },
    })).status, 403, 'normal member without create/manage permission cannot call org-picker')
    assert.equal((await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + noCreateToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Denied', slug: 'denied-space' }),
    })).status, 403, 'normal member without canCreateKbSpace cannot create space')

    // org-picker with crossDept=false returns only own department + sub-departments, excluding secadmin and service accounts.
    const pickerRes = await fetch(base + API.knowledgeOrgPicker, {
      headers: { authorization: 'Bearer ' + zeroCreatorToken },
    })
    assert.equal(pickerRes.status, 200)
    const pickerBody = await pickerRes.json()
    assert.equal(pickerBody.crossDeptAllowed, false)
    assert.equal(pickerBody.selfUserId, zeroCreator.id, 'client org-picker must return selfUserId')
    assert.ok(pickerBody.users.some(u => u.id === peerDeptASub.id), 'sub-department human member must be included')
    assert.equal(pickerBody.users.some(u => u.id === peerDeptB.id), false, 'other-department member must be excluded')
    assert.equal(pickerBody.users.some(u => u.id === kbServiceAccount.id), false, 'service accounts must be excluded from client org-picker')
    assert.equal(pickerBody.users.some(u => u.id === secUser.id), false, 'secadmin must be excluded from client org-picker')

    // Reject NUL bytes in description even past the 500-char truncation boundary.
    const nulDescRes = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Nul Desc', slug: 'nul-desc', description: 'a'.repeat(510) + '\0' }),
    })
    assert.equal(nulDescRes.status, 400)
    assert.equal((await nulDescRes.json()).error, 'invalid_kb_description')

    // Reject department space creation from client.
    const deptCreateErr = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad Dept', slug: 'bad-client-dept', spaceType: 'department' }),
    })
    assert.equal(deptCreateErr.status, 400)
    assert.equal((await deptCreateErr.json()).error, 'kb_client_project_space_only')

    // Atomic rollback: cross-department initialMember fails entire creation with zero leftover space.
    const rollbackCreateRes = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Rollback Proj',
        slug: 'rollback-proj',
        initialMembers: [{ userId: peerDeptB.id, permission: 'read' }],
      }),
    })
    assert.equal(rollbackCreateRes.status, 403)
    assert.equal((await rollbackCreateRes.json()).error, 'kb_cross_dept_forbidden')
    const afterRollbackList = await (await fetch(base + API.knowledgeSpaces, {
      headers: { authorization: 'Bearer ' + zeroCreatorToken },
    })).json()
    assert.equal(afterRollbackList.spaces.length, 0, 'failed initialMembers validation must roll back space creation')
    assert.equal(afterRollbackList.creationPolicy.createdCount, 0)

    // Atomic creation with valid sub-department initialMember succeeds and grants creator manage.
    const createOkRes = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Client Alpha Space',
        slug: 'client-alpha-space',
        description: 'Initial client project description',
        syncPolicy: 'optional',
        allowContributions: true,
        initialMembers: [{ userId: peerDeptASub.id, permission: 'maintain' }],
      }),
    })
    assert.equal(createOkRes.status, 201)
    const createdClientSpace = await createOkRes.json()
    const clientSpaceId = createdClientSpace.space.id
    assert.equal(createdClientSpace.space.spaceType, 'project')
    assert.equal(createdClientSpace.space.isManager, true)
    assert.equal(createdClientSpace.space.description, 'Initial client project description')
    assert.equal(createdClientSpace.creationPolicy.createdCount, 1)

    // Protocol v16 strips spaces[].description & creationPolicy; protocol v17 includes both.
    const devPeer16 = await enrollDevice(base, 'peer-a-sub@kb.test', 16)
    const dsPeer16Res = await devPeer16.signedFetch('GET', API.desiredState)
    const dsPeer16 = await dsPeer16Res.json()
    assert.equal(dsPeer16Res.status, 200, JSON.stringify(dsPeer16))
    assert.equal('creationPolicy' in dsPeer16.payload.knowledge, false, 'protocol 16 must strip creationPolicy')
    const sp16 = dsPeer16.payload.knowledge.spaces.find(s => s.id === clientSpaceId)
    assert.ok(sp16 && !('description' in sp16), 'protocol 16 must strip description from managed spaces')
    const dsZero17AfterRes = await devZero17.signedFetch('GET', API.desiredState)
    const dsZero17After = await dsZero17AfterRes.json()
    assert.equal(dsZero17AfterRes.status, 200, JSON.stringify(dsZero17After))
    const sp17 = dsZero17After.payload.knowledge.spaces.find(s => s.id === clientSpaceId)
    assert.equal(sp17?.description, 'Initial client project description')

    // composeForRun strips creationPolicy and description.
    const zeroCreatorUser = await app.store.user(zeroCreator.id)
    assert.ok(zeroCreatorUser)
    const runProfRes = await adminCall('POST', '/admin/api/profiles', {
      name: 'KB v17 Run Profile',
      spec: {
        models: {
          providers: {
            corp: {
              api: 'openai-completions',
              baseURL: `${base}/llm/v1`,
              credential: 'DSMATRIX_ORG_GATEWAY_KEY',
              models: [{ id: 'kb-v17-test-model' }],
            },
          },
          default: { provider: 'corp', model: 'kb-v17-test-model' },
        },
      },
    })
    assert.ok(runProfRes.status === 200 || runProfRes.status === 201, `profile create failed: ${JSON.stringify(runProfRes.body)}`)
    const runBindRes = await adminCall('POST', '/admin/api/bindings', {
      profileId: runProfRes.body.id,
      targetType: 'user',
      targetId: zeroCreator.id,
    })
    assert.ok(runBindRes.status === 200 || runBindRes.status === 201, `binding create failed: ${JSON.stringify(runBindRes.body)}`)
    const runComposed = await app.composer.composeForRun(zeroCreatorUser, {
      runId: 'run-kb-v17-test',
      allowedKbSpaceIds: [clientSpaceId],
      kbRunToken: 'kb-dsmatrix-run-test-token',
    })
    assert.equal(runComposed.ok, true, `composeForRun failed: ${JSON.stringify(runComposed)}`)
    assert.ok(runComposed.state.knowledge !== undefined, 'composeForRun must include knowledge section when kbRunToken and allowedKbSpaceIds are set')
    assert.equal('creationPolicy' in runComposed.state.knowledge, false, 'composeForRun must strip creationPolicy')
    assert.equal('description' in (runComposed.state.knowledge.spaces[0] ?? {}), false, 'composeForRun must strip description')

    // Run-scoped KB token can read allowed spaces (200) but is rejected on org-picker and all write endpoints (403 kb_run_read_only).
    const runNow = Date.now()
    await db.run(
      `INSERT INTO task_runs (id, tenant_id, trigger_kind, user_id, prompt, status, lease_expires_at, cancelled, queued_at, started_at)
       VALUES ($1, $2, 'manual', $3, 'kb v17 test', 'running', $4, 0, $5, $5)`,
      ['run-kb-v17-ro', tenantId, zeroCreator.id, runNow + 60_000, runNow],
    )
    const issuedRunKb = await gcStore.issueRunToken('run-kb-v17-ro', zeroCreator.id, [clientSpaceId], runNow + 60_000)
    assert.equal((await fetch(base + API.knowledgeSpaces, {
      headers: { authorization: 'Bearer ' + issuedRunKb.token },
    })).status, 200, 'run token must still read allowed spaces')
    assert.equal((await fetch(base + API.knowledgeOrgPicker, {
      headers: { authorization: 'Bearer ' + issuedRunKb.token },
    })).status, 403, 'run token must be rejected on org-picker')
    assert.equal((await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + issuedRunKb.token, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Run Denied', slug: 'run-denied' }),
    })).status, 403, 'run token must be rejected on POST /v1/knowledge/spaces')
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}`, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + issuedRunKb.token, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Run Patch' }),
    })).status, 403, 'run token must be rejected on PATCH space')
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + issuedRunKb.token, 'content-type': 'application/json' },
      body: JSON.stringify({ members: [] }),
    })).status, 403, 'run token must be rejected on PUT members')
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/archive`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + issuedRunKb.token },
    })).status, 403, 'run token must be rejected on archive')

    // Auditor is rejected on client write endpoints.
    assert.equal((await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + audKbTok.token, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Aud Denied', slug: 'aud-denied' }),
    })).status, 403, 'auditor must be blocked from creating spaces')

    // Creator quota limit (max=1) blocks second active space.
    const quotaHitRes = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Second Blocked', slug: 'second-blocked' }),
    })
    assert.equal(quotaHitRes.status, 409)
    assert.equal((await quotaHitRes.json()).error, 'kb_creator_space_limit')

    // Admin adds cross-department user + service account via console; client PUT .../members preserves both, blocks manage changes, and cascades folder sharer removal.
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${clientSpaceId}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: zeroCreator.id, permission: 'manage' },
        { targetType: 'user', targetId: peerDeptASub.id, permission: 'read' },
        { targetType: 'user', targetId: peerDeptB.id, permission: 'read' },
        { targetType: 'user', targetId: kbServiceAccount.id, permission: 'read' },
      ],
    })).status, 200)
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/folder-permissions`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ pathPrefix: 'team-docs', userIds: [peerDeptASub.id] }),
    })).status, 200)

    const membersWithScope = await (await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/members`, {
      headers: { authorization: 'Bearer ' + zeroCreatorToken },
    })).json()
    assert.equal(membersWithScope.members.find(m => m.id === peerDeptB.id)?.protectedOutOfScope, true, 'cross-dept member must be flagged protectedOutOfScope')
    assert.equal(membersWithScope.members.some(m => m.id === kbServiceAccount.id), false, 'service account must not be returned in client space members list')

    // Round-tripping editable members returned by GET .../members succeeds even when a same-dept service account is attached.
    const roundTripEditable = membersWithScope.members
      .filter(m => m.spacePermission !== 'manage' && m.protectedOutOfScope !== true)
      .map(m => ({ userId: m.id, permission: m.spacePermission }))
    const roundTripRes = await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ members: roundTripEditable }),
    })
    assert.equal(roundTripRes.status, 200, 'round-tripping GET .../members editable list must succeed with same-dept service account present')
    const rawPermsAfterRoundTrip = await gcStore.listPermissions(clientSpaceId)
    assert.equal(
      rawPermsAfterRoundTrip.some(p => p.target_type === 'user' && p.target_id === kbServiceAccount.id),
      true,
      'service account permission must remain preserved after round-trip update',
    )

    // Attempting to assign manage via client members endpoint fails with 403 kb_manage_delegation_forbidden.
    const manageAttempt = await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ members: [{ userId: peerDeptASub.id, permission: 'manage' }] }),
    })
    assert.equal(manageAttempt.status, 403)
    assert.equal((await manageAttempt.json()).error, 'kb_manage_delegation_forbidden')

    // Updating project space members to remove peerDeptASub and add noCreateMember preserves manage, cross-dept peerDeptB, and service account, and cascades folder sharer removal.
    const updateMembersRes = await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ members: [{ userId: noCreateMember.id, permission: 'maintain' }] }),
    })
    assert.equal(updateMembersRes.status, 200)
    const updatedMembersBody = await updateMembersRes.json()
    assert.equal(updatedMembersBody.members.some(m => m.id === zeroCreator.id && m.spacePermission === 'manage'), true)
    assert.equal(updatedMembersBody.members.some(m => m.id === peerDeptB.id), true, 'cross-dept member must be preserved')
    assert.equal(updatedMembersBody.members.some(m => m.id === noCreateMember.id && m.spacePermission === 'maintain'), true)
    assert.equal(updatedMembersBody.members.some(m => m.id === peerDeptASub.id), false)
    const rawPermsAfterClientUpdate = await gcStore.listPermissions(clientSpaceId)
    assert.equal(
      rawPermsAfterClientUpdate.some(p => p.target_type === 'user' && p.target_id === kbServiceAccount.id),
      true,
      'service account permission must be preserved when updating project members from client',
    )
    assert.equal(
      rawPermsAfterClientUpdate.some(p => p.path_prefix_lower !== '' && p.target_id === peerDeptASub.id),
      false,
      'removed member folder sharer permissions must be cascade-revoked',
    )

    // PUT .../members on a department space must be rejected with 400 kb_project_space_only.
    const deptSpaceForMgr = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'Dept Space For Client Guard', slug: 'dept-client-guard', spaceType: 'department', syncPolicy: 'auto',
    })).body
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${deptSpaceForMgr.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: zeroCreator.id, permission: 'manage' }],
    })).status, 200)
    const deptMembersErr = await fetch(base + `${API.knowledgeSpaces}/${deptSpaceForMgr.id}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ members: [{ userId: noCreateMember.id, permission: 'read' }] }),
    })
    assert.equal(deptMembersErr.status, 400)
    assert.equal((await deptMembersErr.json()).error, 'kb_project_space_only')

    // PATCH space updates name, description, syncPolicy (optional -> auto), allowContributions.
    const patchSpaceRes = await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}`, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Client Alpha Space v2',
        description: 'Updated description',
        syncPolicy: 'auto',
        allowContributions: false,
      }),
    })
    assert.equal(patchSpaceRes.status, 200)
    const patchedSpaceBody = await patchSpaceRes.json()
    assert.equal(patchedSpaceBody.space.name, 'Client Alpha Space v2')
    assert.equal(patchedSpaceBody.space.description, 'Updated description')
    assert.equal(patchedSpaceBody.space.syncPolicy, 'auto')
    assert.equal(patchedSpaceBody.space.allowContributions, false)

    // POST archive archives the space, releases creator quota, and blocks subsequent PATCH / PUT members.
    const archiveRes = await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/archive`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken },
    })
    assert.equal(archiveRes.status, 200)
    const archiveBody = await archiveRes.json()
    assert.equal(archiveBody.ok, true)
    assert.equal(archiveBody.creationPolicy.createdCount, 0)
    const reArchiveRes = await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}/archive`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken },
    })
    assert.equal(reArchiveRes.status, 409, 're-archiving an already archived space from client must return 409')
    assert.equal((await reArchiveRes.json()).error, 'kb_space_archived')
    assert.equal((await fetch(base + `${API.knowledgeSpaces}/${clientSpaceId}`, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Should Fail' }),
    })).status, 409, 'PATCH on archived space must return 409')

    // Quota is released: creator can create a new space again.
    const recreateRes = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + zeroCreatorToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'After Archive Space', slug: 'after-archive-space' }),
    })
    assert.equal(recreateRes.status, 201)

    // Strict three-admin mode: neither legacy admin nor sysadmin bypasses client space creation / cross-dept policies.
    const legacyAdminUser = (await adminCall('POST', '/admin/api/users', {
      name: 'LegacyAdminKB', email: 'legacy-admin@kb.test', role: 'member', departmentId: selfDeptA.id,
    })).body
    assert.equal((await adminCall('PATCH', `/admin/api/users/${sysUser.id}`, {
      departmentId: selfDeptA.id, canCreateKbSpace: false,
    })).status, 200)
    const sysDelegatedSpace = (await adminCall('POST', '/admin/api/kb/spaces', {
      name: 'Sys Delegated Space', slug: 'sys-delegated-space', spaceType: 'project', syncPolicy: 'auto',
    })).body
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${deptSpaceForMgr.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: zeroCreator.id, permission: 'manage' },
        { targetType: 'user', targetId: legacyAdminUser.id, permission: 'read' },
      ],
    })).status, 200)
    assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${sysDelegatedSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: sysUser.id, permission: 'manage' },
        { targetType: 'user', targetId: noCreateMember.id, permission: 'read' },
      ],
    })).status, 200)
    // Enable three-admin mode first (no active legacy admin allowed while toggling), then demote/seed a legacy admin row via SQL to verify fail-closed guard.
    assert.equal((await callAs(secCookie, 'PATCH', '/admin/api/organization', { threeAdminMode: true })).status, 200)
    await db.run("UPDATE users SET role = 'admin' WHERE tenant_id = $1 AND id = $2", [tenantId, legacyAdminUser.id])
    const devLegacyAdmin17 = await enrollDevice(base, 'legacy-admin@kb.test', 17)
    const dsLegacyAdmin17 = await (await devLegacyAdmin17.signedFetch('GET', API.desiredState)).json()
    assert.equal(dsLegacyAdmin17.payload.knowledge?.creationPolicy?.enabled, false, 'legacy admin must have creationPolicy.enabled=false in three-admin mode')
    const legacyAdminKbToken = dsLegacyAdmin17.payload.credentials.DSMATRIX_KB_TOKEN
    assert.ok(legacyAdminKbToken && legacyAdminKbToken.startsWith('kb-dsmatrix-'))
    const legacyAdminCreateRes = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + legacyAdminKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Legacy Admin Denied', slug: 'legacy-admin-denied' }),
    })
    assert.equal(legacyAdminCreateRes.status, 403, 'legacy admin must be blocked from creating spaces in three-admin mode')
    assert.equal((await legacyAdminCreateRes.json()).error, 'kb_forbidden')
    const devSys17 = await enrollDevice(base, 'sys@kb.test', 17)
    const dsSys17 = await (await devSys17.signedFetch('GET', API.desiredState)).json()
    assert.equal(dsSys17.payload.knowledge?.creationPolicy?.enabled, false, 'sysadmin must follow creationPolicy in strict three-admin mode')
    assert.equal(dsSys17.payload.knowledge?.creationPolicy?.crossDeptAllowed, false, 'sysadmin must follow crossDeptAllowed in strict three-admin mode')
    const sysKbToken = dsSys17.payload.credentials.DSMATRIX_KB_TOKEN
    assert.ok(sysKbToken && sysKbToken.startsWith('kb-dsmatrix-'))
    const sysCreateDenied = await fetch(base + API.knowledgeSpaces, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + sysKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Sys Denied In Three Admin', slug: 'sys-denied-three-admin' }),
    })
    assert.equal(sysCreateDenied.status, 403, 'sysadmin without canCreateKbSpace must be blocked from creating spaces in strict three-admin mode')
    assert.equal((await sysCreateDenied.json()).error, 'kb_forbidden')
    const sysPickerRes = await fetch(base + API.knowledgeOrgPicker, {
      headers: { authorization: 'Bearer ' + sysKbToken },
    })
    assert.equal(sysPickerRes.status, 200)
    const sysPickerBody = await sysPickerRes.json()
    assert.equal(sysPickerBody.crossDeptAllowed, false)
    assert.equal(sysPickerBody.users.some(u => u.id === peerDeptB.id), false, 'sysadmin org-picker must exclude cross-dept users when crossDeptAllowed is false')
    const sysCrossDeptRes = await fetch(base + `${API.knowledgeSpaces}/${sysDelegatedSpace.id}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + sysKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ members: [{ userId: peerDeptB.id, permission: 'read' }] }),
    })
    assert.equal(sysCrossDeptRes.status, 403, 'sysadmin must be blocked from adding cross-dept members when crossDeptAllowed is false')
    assert.equal((await sysCrossDeptRes.json()).error, 'kb_cross_dept_forbidden')

    // Regression: demoting an existing space member to secadmin hides them from client GET .../members and keeps PUT round-trip valid.
    const demoteTempUser = (await callAs(sysCookie, 'POST', '/admin/api/users', {
      name: 'TempDemoteSec', email: 'temp-demote-sec@kb.test', role: 'member', departmentId: selfDeptA.id,
    })).body
    assert.ok(demoteTempUser?.id)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${sysDelegatedSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: sysUser.id, permission: 'manage' },
        { targetType: 'user', targetId: noCreateMember.id, permission: 'read' },
        { targetType: 'user', targetId: demoteTempUser.id, permission: 'read' },
      ],
    })).status, 200)
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${demoteTempUser.id}`, { role: 'secadmin' })).status, 200)
    const membersAfterDemote = await (await fetch(base + `${API.knowledgeSpaces}/${sysDelegatedSpace.id}/members`, {
      headers: { authorization: 'Bearer ' + sysKbToken },
    })).json()
    assert.equal(membersAfterDemote.members.some(m => m.id === demoteTempUser.id), false, 'demoted secadmin must be hidden from client space members')
    const roundTripDemotedRes = await fetch(base + `${API.knowledgeSpaces}/${sysDelegatedSpace.id}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + sysKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        members: membersAfterDemote.members
          .filter(m => m.spacePermission !== 'manage' && m.protectedOutOfScope !== true)
          .map(m => ({ userId: m.id, permission: m.spacePermission })),
      }),
    })
    assert.equal(roundTripDemotedRes.status, 200, 'round-tripping GET .../members list must succeed when a member was demoted to secadmin')

    // Regression (M3): disabling an in-scope project space member hides them from GET .../members and preserves their permission on PUT .../members.
    const disableTempUser = (await callAs(sysCookie, 'POST', '/admin/api/users', {
      name: 'TempDisableMember', email: 'temp-disable-member@kb.test', role: 'member', departmentId: selfDeptA.id,
    })).body
    assert.ok(disableTempUser?.id)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${sysDelegatedSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: sysUser.id, permission: 'manage' },
        { targetType: 'user', targetId: noCreateMember.id, permission: 'read' },
        { targetType: 'user', targetId: disableTempUser.id, permission: 'read' },
      ],
    })).status, 200)
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${disableTempUser.id}`, { status: 'disabled' })).status, 200)
    const membersAfterDisable = await (await fetch(base + `${API.knowledgeSpaces}/${sysDelegatedSpace.id}/members`, {
      headers: { authorization: 'Bearer ' + sysKbToken },
    })).json()
    assert.equal(membersAfterDisable.members.some(m => m.id === disableTempUser.id), false, 'disabled member must be hidden from client space members')
    const saveAfterDisableRes = await fetch(base + `${API.knowledgeSpaces}/${sysDelegatedSpace.id}/members`, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + sysKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        members: membersAfterDisable.members
          .filter(m => m.spacePermission !== 'manage' && m.protectedOutOfScope !== true)
          .map(m => ({ userId: m.id, permission: m.spacePermission })),
      }),
    })
    assert.equal(saveAfterDisableRes.status, 200, 'saving members while an in-scope member is disabled must succeed')
    const permsAfterDisableSave = (await callAs(secCookie, 'GET', `/admin/api/kb/spaces/${sysDelegatedSpace.id}/permissions`)).body
    assert.equal(
      permsAfterDisableSave.some(p => p.targetType === 'user' && p.targetId === disableTempUser.id && p.permission === 'read'),
      true,
      'disabled in-scope member permission must be preserved when saving client space members',
    )

    // Regression (L3): PATCH /v1/knowledge/spaces/:id rejects non-boolean allowContributions.
    const badAllowContribRes = await fetch(base + `${API.knowledgeSpaces}/${sysDelegatedSpace.id}`, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + sysKbToken, 'content-type': 'application/json' },
      body: JSON.stringify({ allowContributions: 'false' }),
    })
    assert.equal(badAllowContribRes.status, 400)
    assert.equal((await badAllowContribRes.json()).error, 'invalid_kb_update')

    // Regression (M1): org-picker denies users who only manage archived project spaces or department spaces (without canCreateKbSpace).
    assert.equal((await callAs(sysCookie, 'POST', `/admin/api/kb/spaces/${sysDelegatedSpace.id}/archive`)).status, 200)
    const sysPickerAfterArchive = await fetch(base + API.knowledgeOrgPicker, {
      headers: { authorization: 'Bearer ' + sysKbToken },
    })
    assert.equal(sysPickerAfterArchive.status, 403, 'user managing only an archived project space must not access org-picker')

    const deptOnlyMgr = (await callAs(sysCookie, 'POST', '/admin/api/users', {
      name: 'DeptOnlyMgr', email: 'dept-only-mgr@kb.test', role: 'member', departmentId: selfDeptA.id, canCreateKbSpace: false,
    })).body
    assert.ok(deptOnlyMgr?.id)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${deptSpaceForMgr.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: deptOnlyMgr.id, permission: 'manage' }],
    })).status, 200)
    const devDeptOnlyMgr = await enrollDevice(base, 'dept-only-mgr@kb.test', 17)
    const deptOnlyMgrToken = (await (await devDeptOnlyMgr.signedFetch('GET', API.desiredState)).json()).payload.credentials.DSMATRIX_KB_TOKEN
    const deptOnlyPickerRes = await fetch(base + API.knowledgeOrgPicker, {
      headers: { authorization: 'Bearer ' + deptOnlyMgrToken },
    })
    assert.equal(deptOnlyPickerRes.status, 403, 'user managing only a department space without create permission must not access org-picker')

    assert.equal((await callAs(secCookie, 'PATCH', '/admin/api/organization', { threeAdminMode: false })).status, 403)
    assert.equal(await app.store.disableThreeAdminMode(), true)

    // 2.10 Empty-folder path collision guard, admin folder create, and cross-space document & folder moves
    {
      const moveSrc = (await adminCall('POST', '/admin/api/kb/spaces', {
        name: 'Move Source Space',
        slug: 'move-src-space',
        spaceType: 'department',
      })).body
      const moveDst = (await adminCall('POST', '/admin/api/kb/spaces', {
        name: 'Move Dest Space',
        slug: 'move-dst-space',
        spaceType: 'department',
        quotaBytes: 1024 * 1024,
      })).body
      const moveProj = (await adminCall('POST', '/admin/api/kb/spaces', {
        name: 'Move Project Space',
        slug: 'move-proj-space',
        spaceType: 'project',
      })).body
      assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${moveSrc.id}/permissions`, {
        permissions: [
          { targetType: 'user', targetId: projMgr.id, permission: 'manage' },
          { targetType: 'user', targetId: projMember.id, permission: 'maintain' },
        ],
      })).status, 200)
      assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${moveDst.id}/permissions`, {
        permissions: [
          { targetType: 'user', targetId: projMgr.id, permission: 'manage' },
          { targetType: 'user', targetId: projMember.id, permission: 'read' },
        ],
      })).status, 200)
      assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${moveProj.id}/permissions`, {
        permissions: [
          { targetType: 'user', targetId: projMgr.id, permission: 'manage' },
        ],
      })).status, 200)

      // Admin create folder endpoint creates persistent nested folder
      const adminMkdir = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders`, { path: 'empty-target/nested' })
      assert.equal(adminMkdir.status, 201)
      assert.equal(adminMkdir.body.path, 'empty-target/nested')

      // Uploading or moving a document onto an active empty folder or its ancestor must return 409 kb_path_conflict
      const uploadOnEmpty = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('empty-target/nested'),
          'X-KB-Title': encodeURIComponent('conflict'),
        },
        body: Buffer.from('conflict content'),
      })
      assert.equal(uploadOnEmpty.status, 409)
      assert.equal((await uploadOnEmpty.json()).error, 'kb_path_conflict')

      const uploadOnAncestor = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('empty-target'),
          'X-KB-Title': encodeURIComponent('conflict-ancestor'),
        },
        body: Buffer.from('conflict content'),
      })
      assert.equal(uploadOnAncestor.status, 409)
      assert.equal((await uploadOnAncestor.json()).error, 'kb_path_conflict')

      // Upload a root-level document with 2 versions
      const upDocV1 = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('pmc-state.json'),
          'X-KB-Title': encodeURIComponent('PMC State'),
        },
        body: Buffer.from('{"stage":"v1","token":"crossSpaceNeedle"}'),
      })
      assert.equal(upDocV1.status, 201)
      const movedDoc = await upDocV1.json()
      const upDocV2 = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('pmc-state.json'),
          'X-KB-Title': encodeURIComponent('PMC State'),
        },
        body: Buffer.from('{"stage":"v2","token":"crossSpaceNeedle"}'),
      })
      assert.equal(upDocV2.status, 200)

      // Moving root document onto empty folder or ancestor folder must fail 409
      const moveToEmptyFolder = await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/documents/${movedDoc.id}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ relPath: 'empty-target/nested' }),
      })
      assert.equal(moveToEmptyFolder.status, 409)
      assert.equal((await moveToEmptyFolder.json()).error, 'kb_path_conflict')

      const moveToAncestorFolder = await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/documents/${movedDoc.id}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ relPath: 'empty-target' }),
      })
      assert.equal(moveToAncestorFolder.status, 409)
      assert.equal((await moveToAncestorFolder.json()).error, 'kb_path_conflict')

      // Cross-space move requires maintain permission on destination space
      const forbiddenCrossMove = await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/documents/${movedDoc.id}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + projMemberToken, 'content-type': 'application/json' },
        body: JSON.stringify({ relPath: 'moved/pmc-state.json', targetSpaceId: moveDst.id }),
      })
      assert.equal(forbiddenCrossMove.status, 403, 'cross-space move without target maintain permission must return 403')

      // Record revisions before cross-space document move
      const srcManifestBefore = await (await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/manifest`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()
      const dstManifestBefore = await (await fetch(base + `${API.knowledgeSpaces}/${moveDst.id}/manifest`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()

      // Authorized cross-space document move succeeds, preserves versions, updates search, and forces full refresh on source /changes
      const okCrossMove = await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/documents/${movedDoc.id}`, {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ relPath: 'moved/pmc-state.json', targetSpaceId: moveDst.id }),
      })
      assert.equal(okCrossMove.status, 200)
      const movedMeta = await okCrossMove.json()
      assert.equal(movedMeta.spaceId, moveDst.id)
      assert.equal(movedMeta.relPath, 'moved/pmc-state.json')

      const docDetailAfter = (await adminCall('GET', `/admin/api/kb/documents/${movedDoc.id}`)).body
      assert.equal(docDetailAfter.spaceId, moveDst.id)
      assert.equal(docDetailAfter.versions.length, 2, 'cross-space move must preserve document version history')

      const searchInDst = await (await fetch(base + `${API.knowledgeSearch}?q=crossSpaceNeedle&spaceId=${encodeURIComponent(moveDst.id)}`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()
      assert.equal(searchInDst.results.some(r => r.documentId === movedDoc.id), true, 'moved document must be searchable in target space')
      const searchInSrc = await (await fetch(base + `${API.knowledgeSearch}?q=crossSpaceNeedle&spaceId=${encodeURIComponent(moveSrc.id)}`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()
      assert.equal(searchInSrc.results.some(r => r.documentId === movedDoc.id), false, 'moved document must no longer be searchable in source space')

      const srcChangesAfter = await (await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/changes?sinceRevision=${srcManifestBefore.manifestRevision}`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()
      assert.equal(srcChangesAfter.incremental, false, 'source space /changes must fall back to full snapshot after cross-space move')
      assert.equal(srcChangesAfter.documents.some(d => d.id === movedDoc.id), false, 'source space snapshot must exclude moved-out document')

      const dstChangesAfter = await (await fetch(base + `${API.knowledgeSpaces}/${moveDst.id}/changes?sinceRevision=${dstManifestBefore.manifestRevision}`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()
      assert.equal(dstChangesAfter.documents.some(d => d.id === movedDoc.id && d.relPath === 'moved/pmc-state.json'), true, 'target space /changes must include moved-in document')

      // Destination space quota enforcement on cross-space move (ensure tenant quota has headroom, then exceed 1 MB space quota)
      assert.equal((await adminCall('PATCH', '/admin/api/kb/quota', { quotaBytes: 100 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024 })).status, 200)
      const fillerUp = await fetch(base + `/admin/api/kb/spaces/${moveDst.id}/documents`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('quota-filler.txt'),
          'X-KB-Title': encodeURIComponent('Quota Filler'),
        },
        body: Buffer.alloc(600 * 1024, 'f'),
      })
      assert.equal(fillerUp.status, 201)
      const bigUp = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('too-large.txt'),
          'X-KB-Title': encodeURIComponent('Too Large'),
        },
        body: Buffer.alloc(600 * 1024, 'x'),
      })
      assert.equal(bigUp.status, 201)
      const bigDoc = await bigUp.json()
      const quotaFail = await adminCall('PATCH', `/admin/api/kb/documents/${bigDoc.id}`, {
        relPath: 'too-large.txt',
        targetSpaceId: moveDst.id,
      })
      assert.equal(quotaFail.status, 413)
      assert.equal(quotaFail.body.error, 'kb_space_quota_exceeded')

      // Cross-space folder move: profile link blocked into project space, rewritten into department space, source folder permissions pruned
      assert.equal((await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders`, { path: 'linked-dir/sub' })).status, 201)
      const folderDocUp = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'X-KB-Rel-Path': encodeURIComponent('linked-dir/spec.md'),
          'X-KB-Title': encodeURIComponent('Linked Spec'),
        },
        body: Buffer.from('# Linked Folder Spec'),
      })
      assert.equal(folderDocUp.status, 201)
      assert.equal((await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/folder-permissions`, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ pathPrefix: 'linked-dir', userIds: [projMember.id] }),
      })).status, 200)
      const linkedProfile = (await adminCall('POST', '/admin/api/profiles', {
        name: 'Cross Move Linked Profile',
        spec: {
          knowledgeLibrary: [
            { spaceId: moveSrc.id, pathPrefix: 'linked-dir' },
            { spaceId: moveDst.id, pathPrefix: 'imported/linked-dir' },
          ],
        },
      })).body
      assert.ok(linkedProfile?.id)

      // Client non-admin must be blocked from moving profile-linked folders across spaces (403)
      const clientMoveLinkedToProject = await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/folders/rename`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ fromPrefix: 'linked-dir', toPrefix: 'linked-dir', targetSpaceId: moveProj.id }),
      })
      assert.equal(clientMoveLinkedToProject.status, 403)
      assert.equal((await clientMoveLinkedToProject.json()).error, 'kb_folder_profile_rewrite_forbidden')

      const clientMoveLinkedToDept = await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/folders/rename`, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ fromPrefix: 'linked-dir', toPrefix: 'imported/linked-dir', targetSpaceId: moveDst.id }),
      })
      assert.equal(clientMoveLinkedToDept.status, 403)
      assert.equal((await clientMoveLinkedToDept.json()).error, 'kb_folder_profile_rewrite_forbidden')

      // Full admin cannot move profile-linked folder into a project space (400)
      const adminMoveLinkedToProject = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders/rename`, {
        fromPrefix: 'linked-dir',
        toPrefix: 'linked-dir',
        targetSpaceId: moveProj.id,
      })
      assert.equal(adminMoveLinkedToProject.status, 400)
      assert.equal(adminMoveLinkedToProject.body.error, 'kb_project_space_profile_forbidden')

      // Full admin cross-space move rewrites & deduplicates knowledgeLibrary and emits profile.knowledge_rewritten audit
      const moveLinkedToDept = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders/rename`, {
        fromPrefix: 'linked-dir',
        toPrefix: 'imported/linked-dir',
        targetSpaceId: moveDst.id,
      })
      assert.equal(moveLinkedToDept.status, 200)
      const moveFolderBody = moveLinkedToDept.body
      assert.equal(moveFolderBody.targetSpaceId, moveDst.id)
      assert.equal(moveFolderBody.movedDocuments, 1)
      assert.ok(moveFolderBody.updatedProfiles >= 1)
      assert.ok(Array.isArray(moveFolderBody.updatedProfileIds) && moveFolderBody.updatedProfileIds.includes(linkedProfile.id))

      const dstManifestAfterFolder = await (await fetch(base + `${API.knowledgeSpaces}/${moveDst.id}/manifest`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()
      assert.equal(dstManifestAfterFolder.documents.some(d => d.relPath === 'imported/linked-dir/spec.md'), true)
      assert.equal(dstManifestAfterFolder.folders.includes('imported/linked-dir/sub'), true)

      const srcPermsAfterFolder = await (await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/folder-permissions`, {
        headers: { authorization: 'Bearer ' + projMgrToken },
      })).json()
      assert.equal(srcPermsAfterFolder.permissions.some(p => p.pathPrefix.toLowerCase().startsWith('linked-dir')), false, 'source folder sharer rules must be removed after cross-space folder move')

      const updatedProf = (await adminCall('GET', `/admin/api/profiles/${linkedProfile.id}`)).body
      const latestVer = updatedProf.versions.find(v => v.version === updatedProf.current_version)
      assert.deepEqual(latestVer?.spec?.knowledgeLibrary, [{ spaceId: moveDst.id, pathPrefix: 'imported/linked-dir' }], 'profile knowledgeLibrary must be deduplicated after cross-space folder move')
      const profileRewriteAudit = (await adminCall('GET', '/admin/api/audit?action=profile.knowledge_rewritten&limit=10')).body
      assert.ok(Array.isArray(profileRewriteAudit) && profileRewriteAudit.some(e => e.action === 'profile.knowledge_rewritten'), 'profile rewrite must record profile.knowledge_rewritten audit')

      // P0 regression: renameFolder & deleteFolder must reject active file paths with 404 kb_folder_not_found
      const activeFilePath = 'imported/linked-dir/spec.md'
      const renameActiveFileAsFolder = await adminCall('POST', `/admin/api/kb/spaces/${moveDst.id}/folders/rename`, {
        fromPrefix: activeFilePath,
        toPrefix: 'imported/linked-dir/should-not-exist',
      })
      assert.equal(renameActiveFileAsFolder.status, 404)
      assert.equal(renameActiveFileAsFolder.body.error, 'kb_folder_not_found')

      const deleteActiveFileAsFolder = await fetch(
        base + `${API.knowledgeSpaces}/${moveDst.id}/folders?path=${encodeURIComponent(activeFilePath)}&recursive=1`,
        { method: 'DELETE', headers: { authorization: 'Bearer ' + projMgrToken } },
      )
      assert.equal(deleteActiveFileAsFolder.status, 404)
      assert.equal((await deleteActiveFileAsFolder.json()).error, 'kb_folder_not_found')

      // P1 regression: same-space upward move (a/b -> a) with nested docs & permissions must succeed without 500 or false 409
      const upFile1 = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'X-KB-Rel-Path': encodeURIComponent('up/sub/doc.md'), 'X-KB-Title': encodeURIComponent('Up Doc 1') },
        body: Buffer.from('up1'),
      })
      assert.equal(upFile1.status, 201)
      const upFile2 = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'X-KB-Rel-Path': encodeURIComponent('up/sub/sub/doc.md'), 'X-KB-Title': encodeURIComponent('Up Doc 2') },
        body: Buffer.from('up2'),
      })
      assert.equal(upFile2.status, 201)
      assert.equal((await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/folder-permissions`, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ pathPrefix: 'up/sub', userIds: [projMember.id] }),
      })).status, 200)
      assert.equal((await fetch(base + `${API.knowledgeSpaces}/${moveSrc.id}/folder-permissions`, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + projMgrToken, 'content-type': 'application/json' },
        body: JSON.stringify({ pathPrefix: 'up/sub/sub', userIds: [projMember.id] }),
      })).status, 200)
      // Simulate legacy implicit ancestor directory (`up` absent from kb_folders) to test ordered upward move `up/sub -> up`
      await db.run(
        "DELETE FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND path_lower = 'up'",
        [tenantId, moveSrc.id],
      )
      const upwardMoveRes = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders/rename`, {
        fromPrefix: 'up/sub',
        toPrefix: 'up',
      })
      assert.equal(upwardMoveRes.status, 200, 'same-space upward folder move must succeed')
      assert.equal(upwardMoveRes.body.movedDocuments, 2)

      // P2 regression: admin folder create rejects Windows reserved names with spaces (CON .txt) and >240-char paths
      const badReservedFolder = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders`, { path: 'CON .txt' })
      assert.equal(badReservedFolder.status, 400)
      const badLongFolder = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders`, { path: `${'a'.repeat(120)}/${'b'.repeat(125)}` })
      assert.equal(badLongFolder.status, 400)

      // Cross-space folder quota (413) & conflict (409)
      const heavyFolderDoc = await fetch(base + `/admin/api/kb/spaces/${moveSrc.id}/documents`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'X-KB-Rel-Path': encodeURIComponent('heavy-dir/big.bin'), 'X-KB-Title': encodeURIComponent('Big Bin') },
        body: Buffer.alloc(600 * 1024, 'h'),
      })
      assert.equal(heavyFolderDoc.status, 201)
      const folderQuotaFail = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders/rename`, {
        fromPrefix: 'heavy-dir',
        toPrefix: 'heavy-dir',
        targetSpaceId: moveDst.id,
      })
      assert.equal(folderQuotaFail.status, 413)
      assert.equal(folderQuotaFail.body.error, 'kb_space_quota_exceeded')

      const folderConflictFail = await adminCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders/rename`, {
        fromPrefix: 'up',
        toPrefix: 'imported/linked-dir',
        targetSpaceId: moveDst.id,
      })
      assert.equal(folderConflictFail.status, 409)
      assert.equal(folderConflictFail.body.error, 'kb_path_conflict')

      // Delegated space manager (manage only on moveSrc) cannot move doc/folder into unauthorized moveDst via admin API (403)
      assert.equal((await adminCall('PUT', `/admin/api/kb/spaces/${moveSrc.id}/permissions`, {
        permissions: [
          { targetType: 'user', targetId: projMgr.id, permission: 'maintain' },
          { targetType: 'user', targetId: mgrA.id, permission: 'manage' },
        ],
      })).status, 200)
      const mgrCrossDocFail = await mgrCall('PATCH', `/admin/api/kb/documents/${bigDoc.id}`, {
        relPath: 'too-large.txt',
        targetSpaceId: moveDst.id,
      })
      assert.equal(mgrCrossDocFail.status, 403)
      assert.equal(mgrCrossDocFail.body.error, 'kb_forbidden')
      const mgrCrossFolderFail = await mgrCall('POST', `/admin/api/kb/spaces/${moveSrc.id}/folders/rename`, {
        fromPrefix: 'up',
        toPrefix: 'up-mgr',
        targetSpaceId: moveDst.id,
      })
      assert.equal(mgrCrossFolderFail.status, 403)
      assert.equal(mgrCrossFolderFail.body.error, 'kb_forbidden')

      // Stale spaceId passed to knowledgeStore.deleteDocument / rollbackDocument after cross-space move must reject with 404
      const { createKnowledgeStore } = await import('../apps/server/src/knowledge-store.ts')
      const { createSealer } = await import('../apps/server/src/crypto.ts')
      const directKbStore = createKnowledgeStore(app.store, cfg, createSealer(secret))
      await assert.rejects(
        () => directKbStore.deleteDocument(movedDoc.id, moveSrc.id),
        (err) => err?.status === 404 && err?.code === 'kb_document_not_found',
      )
      await assert.rejects(
        () => directKbStore.rollbackDocument(movedDoc.id, 1, undefined, 'admin', moveSrc.id),
        (err) => err?.status === 404 && err?.code === 'kb_document_not_found',
      )

      console.log('✓ empty-folder collision guard, admin folder create, cross-space document/folder moves, active-file 404, upward move, and profile rewrite guards verified')
    }

    // Review Issue 01 & 32: unified doc_revision concurrency, expectedSpaceId 409 guard, and rollback MIME recomputation.
    {
      const revSpaceA = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'Rev Space A', slug: 'rev-space-a', syncPolicy: 'auto' })).body
      const revSpaceB = (await adminCall('POST', '/admin/api/kb/spaces', { name: 'Rev Space B', slug: 'rev-space-b', syncPolicy: 'auto' })).body
      const created = await adminCall('POST', `/admin/api/kb/spaces/${revSpaceA.id}/documents`, Buffer.from('# v1 markdown\n'), {
        'x-kb-rel-path': 'notes/text.md',
        'content-type': 'text/markdown',
      })
      assert.equal(created.status, 201)
      assert.equal(created.body.currentVersion, 1)
      assert.equal(created.body.docRevision, 1)

      // Stale page rename conflict: two concurrent pages both holding docRevision=1
      const rename1 = await adminCall('PATCH', `/admin/api/kb/documents/${created.body.id}`, {
        relPath: 'notes/text-renamed.md',
        expectedSpaceId: revSpaceA.id,
        expectedVersion: 1,
        expectedRevision: 1,
      })
      assert.equal(rename1.status, 200)
      assert.equal(rename1.body.currentVersion, 1)
      assert.equal(rename1.body.docRevision, 2)

      const staleRename = await adminCall('PATCH', `/admin/api/kb/documents/${created.body.id}`, {
        relPath: 'notes/text-stale.md',
        expectedSpaceId: revSpaceA.id,
        expectedVersion: 1,
        expectedRevision: 1,
      })
      assert.equal(staleRename.status, 409, 'Issue 01: stale docRevision rename must return 409')
      assert.equal(staleRename.body.error, 'kb_version_conflict')

      // Upload v2, move doc from A -> B, then stale page holding space A + v2 attempts delete -> 409 and B doc stays intact
      const v2 = await adminCall('POST', `/admin/api/kb/spaces/${revSpaceA.id}/documents`, Buffer.from('# v2 markdown\n'), {
        'x-kb-rel-path': 'notes/text-renamed.md',
        'content-type': 'text/markdown',
      })
      assert.equal(v2.status, 200)
      assert.equal(v2.body.currentVersion, 2)
      const movedRevBefore = v2.body.docRevision

      const movedToB = await adminCall('PATCH', `/admin/api/kb/documents/${created.body.id}`, {
        targetSpaceId: revSpaceB.id,
        relPath: 'notes/text.txt',
        expectedSpaceId: revSpaceA.id,
        expectedVersion: 2,
        expectedRevision: movedRevBefore,
      })
      assert.equal(movedToB.status, 200)
      assert.equal(movedToB.body.spaceId, revSpaceB.id)
      assert.equal(movedToB.body.mimeType, 'text/plain')
      assert.equal(movedToB.body.docRevision, movedRevBefore + 1)

      const staleDeleteFromA = await adminCall(
        'DELETE',
        `/admin/api/kb/documents/${created.body.id}?expectedSpaceId=${encodeURIComponent(revSpaceA.id)}&expectedVersion=2`,
      )
      assert.equal(staleDeleteFromA.status, 409, 'Issue 01: stale space delete after cross-space move must return 409')
      assert.equal(staleDeleteFromA.body.error, 'kb_version_conflict')

      const stillInB = await adminCall('GET', `/admin/api/kb/documents/${created.body.id}`)
      assert.equal(stillInB.status, 200)
      assert.equal(stillInB.body.spaceId, revSpaceB.id)
      assert.equal(stillInB.body.deletedAt, null)

      // Issue 32: rollback text.txt (originally text.md v1) must keep text/plain matching current .txt extension
      const rolled = await adminCall('POST', `/admin/api/kb/documents/${created.body.id}/rollback`, {
        version: 1,
        expectedSpaceId: revSpaceB.id,
        expectedVersion: 2,
        expectedRevision: movedToB.body.docRevision,
      })
      assert.equal(rolled.status, 200)
      assert.equal(rolled.body.relPath, 'notes/text.txt')
      assert.equal(rolled.body.mimeType, 'text/plain', 'Issue 32: rollback must re-infer MIME type from current relPath')
      assert.equal(rolled.body.currentVersion, 3)

      const rolledDetail = await adminCall('GET', `/admin/api/kb/documents/${created.body.id}`)
      assert.equal(rolledDetail.status, 200)
      assert.equal(rolledDetail.body.versions[0].mimeType, 'text/plain', 'Issue 32: rollback version row must also store text/plain')

      const dlRes = await fetch(base + `/admin/api/kb/documents/${created.body.id}/download`, {
        headers: { cookie },
      })
      assert.equal(dlRes.status, 200)
      assert.ok((dlRes.headers.get('content-type') ?? '').startsWith('text/plain'), 'Issue 32: download content-type must match text/plain')
      await dlRes.arrayBuffer()
      console.log('✓ Review Issues 01 & 32: unified doc_revision, expectedSpaceId 409 guard, and rollback MIME recomputation verified')
    }

    assert.equal((await verifyAudit(db, tenantId)).ok, true)
  } finally {
    await app.close()
  }

  // 3. Issue 23 regression: collectDepartmentSubtreeIds scales linearly O(D) for 10,000 sub-departments.
  {
    const { collectDepartmentSubtreeIds } = await import('../apps/server/src/knowledge-store.ts')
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
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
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
  console.log(`✓ enterprise knowledge base server integration checks passed (${pgUrl ? 'postgres' : 'sqlite'})`)
} finally {
  await upstream.close()
  rmSync(work, { recursive: true, force: true })
}
