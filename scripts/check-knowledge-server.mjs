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
    // S5-2: secadmin cannot self-delegate manage or read/download/write KB content even if department holds manage.
    const secSelfDelegate = await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: secUser.id, permission: 'manage' }],
    })
    assert.equal(secSelfDelegate.status, 403)
    assert.equal(secSelfDelegate.body.error, 'kb_self_delegation_forbidden')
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
    const secDept = (await callAs(sysCookie, 'POST', '/admin/api/departments', { name: 'SecDept' })).body
    assert.equal((await callAs(secCookie, 'PATCH', `/admin/api/users/${secUser.id}`, { departmentId: secDept.id })).status, 200)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${selfSpace.body.id}/permissions`, {
      pathPrefix: '',
      permissions: [{ targetType: 'department', targetId: secDept.id, permission: 'manage', pathPrefix: '' }],
    })).status, 200)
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

    // secadmin disables three-admin mode cleanly.
    assert.equal((await callAs(secCookie, 'PATCH', '/admin/api/organization', { threeAdminMode: false })).status, 200)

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

    assert.equal((await verifyAudit(db, tenantId)).ok, true)
  } finally {
    await app.close()
  }

  // 3. Static deployment config assertions for persistent storage defaults.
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
