import assert from 'node:assert/strict'
import { API } from '@dsmatrix/protocol'
import { extractSearchableTextFromBuffer, MAX_SEARCH_BODY_BYTES } from '../../../apps/server/src/kb-text-extract.ts'
import { tenantId, enrollDevice } from './harness.mjs'

export async function runSearchAndV17Phase(ctx) {
  const { adminCall, app, audKbTok, base, callAs, cookie, db, gcStore, ksBackfill, makeZip, outsiderSpace, projMember, projMemberToken, projMgr, projOutsider, searchSpace, secCookie, secUser, sysCookie, sysUser } = ctx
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

    // Regression (M1 / M03-06): org-picker denies users who only manage archived spaces (without canCreateKbSpace),
    // while active department space managers are allowed with the same department scoping as project space managers.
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
    assert.equal(deptOnlyPickerRes.status, 200, 'active department space manager must be allowed to call client org-picker')
    const deptOnlyPickerBody = await deptOnlyPickerRes.json()
    assert.equal(deptOnlyPickerBody.crossDeptAllowed, false)
    assert.equal(deptOnlyPickerBody.selfUserId, deptOnlyMgr.id)
    assert.equal(deptOnlyPickerBody.users.some(u => u.id === peerDeptB.id), false, 'department space manager org-picker must respect crossDeptAllowed=false')
    assert.equal(deptOnlyPickerBody.users.some(u => u.id === secUser.id), false, 'secadmin must be excluded from department space manager org-picker')
    assert.equal(deptOnlyPickerBody.users.some(u => u.id === kbServiceAccount.id), false, 'service accounts must be excluded from department space manager org-picker')

    // Archiving the department space immediately revokes client org-picker access when user manages no other active spaces.
    assert.equal((await callAs(sysCookie, 'POST', `/admin/api/kb/spaces/${deptSpaceForMgr.id}/archive`)).status, 200)
    const deptOnlyPickerAfterArchive = await fetch(base + API.knowledgeOrgPicker, {
      headers: { authorization: 'Bearer ' + deptOnlyMgrToken },
    })
    assert.equal(deptOnlyPickerAfterArchive.status, 403, 'user managing only an archived department space must not access org-picker')

    assert.equal((await callAs(secCookie, 'PATCH', '/admin/api/organization', { threeAdminMode: false })).status, 403)
    assert.equal(await app.store.disableThreeAdminMode(), true)

    // 2.10 Empty-folder path collision guard, admin folder create, and cross-space document & folder moves

  Object.assign(ctx, { elapsedMs, t0 })
}
