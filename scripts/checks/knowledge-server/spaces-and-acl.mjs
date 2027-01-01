import assert from 'node:assert/strict'
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { API } from '@dsmatrix/protocol'
import { openDb } from '../../../apps/server/src/db.ts'
import { createKnowledgeStore } from '../../../apps/server/src/knowledge-store.ts'
import { createSealer } from '../../../apps/server/src/crypto.ts'
import { createStore } from '../../../apps/server/src/store.ts'
import { work, pgUrl, kbDir, tenantId, secret, sha256Hex, enrollDevice } from './harness.mjs'

export async function runSpacesAndAclPhase(ctx) {
  const { app, cfg, db } = ctx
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
      const { migrateLegacy } = await import('../../../apps/server/src/migrate-legacy.ts')
      const migDbPath = join(work, 'mig-test.sqlite')
      const migDb = await openDb('sqlite:' + migDbPath)
      const { migrate } = await import('../../../apps/server/src/migrations.ts')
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
    // M03-06 regression: user with canCreateKbSpace can call org-picker even before creating their first space.
    const preCreatePicker = await mgrCall('GET', '/admin/api/kb/org-picker')
    assert.equal(preCreatePicker.status, 200)
    assert.equal(preCreatePicker.body.allowTenant, false)
    assert.equal(preCreatePicker.body.users.some(u => u.id === peerB.id), false)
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

  Object.assign(ctx, { adminCall, audCookie2, auditor, base, callAs, cookie, mgrA, mgrCall, peerA, peerB, rootDept, secCookie, secUser, selfSpace, spaceA, store, sysCookie, sysDoc, sysUser })
}
