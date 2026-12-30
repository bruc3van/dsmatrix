import assert from 'node:assert/strict'
import { API } from '@dsmatrix/protocol'
import { verifyAudit } from '../../../apps/server/src/audit.ts'
import { tenantId, secret } from './harness.mjs'

export async function runMovesAndRegressionsPhase(ctx) {
  const { adminCall, app, base, cfg, cookie, db, mgrA, mgrCall, projMember, projMemberToken, projMgr, projMgrToken } = ctx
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
      const { createKnowledgeStore } = await import('../../../apps/server/src/knowledge-store.ts')
      const { createSealer } = await import('../../../apps/server/src/crypto.ts')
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
}
