import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { API } from '@dsmatrix/protocol'
import { createKnowledgeStore } from '../../../apps/server/src/knowledge-store.ts'
import { createSealer } from '../../../apps/server/src/crypto.ts'
import { kbDir, tenantId, secret, sha256Hex, enrollDevice } from './harness.mjs'

export async function runIsolationAndFoldersPhase(ctx) {
  const { adminCall, app, audCookie2, auditor, base, callAs, cfg, db, peerA, peerB, rootDept, secCookie, secUser, selfSpace, spaceA, sysCookie, sysDoc, sysUser } = ctx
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

    // Admin folder-permissions API mirrors client validation, RBAC, audit, ancestor conflict, and cascade rules.
    const adminFpSpace = (await callAs(sysCookie, 'POST', '/admin/api/kb/spaces', { name: 'AdminFolderPerms', slug: 'admin-folder-perms', syncPolicy: 'auto' })).body
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: peerA.id, permission: 'read' }],
    })).status, 200)
    const fpSeedFile = await fetch(base + `/admin/api/kb/spaces/${adminFpSpace.id}/documents`, {
      method: 'POST',
      headers: { cookie: sysCookie, 'content-type': 'application/octet-stream', 'X-KB-Rel-Path': encodeURIComponent('blocking-file') },
      body: Buffer.from('not-a-directory'),
    })
    assert.equal(fpSeedFile.status, 201)
    assert.equal((await callAs(sysCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerA.id],
    })).status, 200)
    const fpReadback = await callAs(sysCookie, 'GET', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`)
    assert.equal(fpReadback.status, 200)
    assert.deepEqual(fpReadback.body.permissions.map(p => ({ pathPrefix: p.pathPrefix, targetId: p.targetId })), [{ pathPrefix: 'team/sub', targetId: peerA.id }])
    const fpNonMember = await callAs(sysCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerB.id],
    })
    assert.equal(fpNonMember.status, 403)
    assert.equal(fpNonMember.body.error, 'kb_target_not_space_member')
    assert.equal((await callAs(sysCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: '',
      userIds: [peerA.id],
    })).status, 400)
    assert.equal((await callAs(sysCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [123],
    })).status, 400)
    assert.equal((await callAs(audCookie2, 'GET', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`)).status, 200)
    assert.equal((await callAs(audCookie2, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerA.id],
    })).status, 403)
    assert.equal((await callAs(secCookie, 'GET', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`)).status, 403)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerA.id],
    })).status, 403)
    assert.equal((await callAs(sysCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'blocking-file/child',
      userIds: [peerA.id],
    })).status, 409)
    const fpAudit = await db.get(
      "SELECT detail FROM audit_events WHERE tenant_id = $1 AND action = 'kb.permissions.updated' AND target = $2 ORDER BY seq DESC LIMIT 1",
      [tenantId, adminFpSpace.id],
    )
    assert.ok(fpAudit !== undefined && JSON.parse(fpAudit.detail).source === 'admin', 'admin folder permission update must audit source=admin')
    // Grant peerB space manage and peerA read; verify delegated space manager RBAC, clearing with [], archived space consistency, and cascade removal.
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/permissions`, {
      permissions: [
        { targetType: 'user', targetId: peerA.id, permission: 'read' },
        { targetType: 'user', targetId: peerB.id, permission: 'manage' },
      ],
    })).status, 200)
    const fpPeerBPerson = await app.store.user(peerB.id)
    const peerBCookie = 'dsmatrix_console=' + await app.auth.consoleSession(fpPeerBPerson)
    assert.equal((await callAs(peerBCookie, 'GET', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`)).status, 200, 'delegated space manager must read own space folder permissions')
    assert.equal((await callAs(peerBCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerA.id],
    })).status, 200, 'delegated space manager must update own space folder permissions')
    assert.equal((await callAs(peerBCookie, 'GET', `/admin/api/kb/spaces/${spaceA.id}/folder-permissions`)).status, 403, 'delegated space manager must be denied unmanaged space folder permissions')
    assert.equal((await callAs(peerBCookie, 'PUT', `/admin/api/kb/spaces/${spaceA.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerA.id],
    })).status, 403, 'delegated space manager must be denied writing unmanaged space folder permissions')
    assert.equal((await callAs(peerBCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [],
    })).status, 200, 'empty userIds must clear existing folder sharer rules')
    assert.deepEqual((await callAs(peerBCookie, 'GET', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`)).body.permissions, [])
    assert.equal((await callAs(peerBCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerA.id],
    })).status, 200)
    assert.equal((await callAs(secCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: peerB.id, permission: 'manage' }],
    })).status, 200)
    const fpAfterCascade = await callAs(sysCookie, 'GET', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`)
    assert.equal(fpAfterCascade.status, 200)
    assert.deepEqual(fpAfterCascade.body.permissions, [], 'removing user from space root must cascade remove folder sharer rule')
    assert.equal((await callAs(sysCookie, 'POST', `/admin/api/kb/spaces/${adminFpSpace.id}/archive`)).status, 200)
    assert.equal((await callAs(sysCookie, 'GET', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`)).status, 200, 'admin GET folder-permissions must allow inspecting archived spaces')
    assert.equal((await callAs(sysCookie, 'PUT', `/admin/api/kb/spaces/${adminFpSpace.id}/folder-permissions`, {
      pathPrefix: 'team/sub',
      userIds: [peerB.id],
    })).status, 409, 'admin PUT folder-permissions must return 409 on archived space')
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
    const { isSafeDirectOpenExtension } = await import('../../../packages/knowledge-plugin/src/shared/types.ts')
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


  Object.assign(ctx, { audKbTok, gcStore, ksBackfill, makeZip, outsiderSpace, projMember, projMemberToken, projMgr, projMgrToken, projOutsider, searchSpace })
}
