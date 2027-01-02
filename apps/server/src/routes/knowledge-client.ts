import type { AppContext } from '../app-context.ts'
import { truncateAuditTarget } from '../app-helpers.ts'
import { resolveKnowledgeCreationPolicy } from '../compose.ts'
import { HttpError, readJsonObject, type Router, sendJson, sendJsonCompressed } from '../http.ts'
import { decodeKbHeader, formatRfc5987Attachment, type KbPermissionInput, matchesIfNoneMatch, normalizeFolderPrefix, normalizeRelPath } from '../knowledge-store.ts'
import type { User } from '../store.ts'
import type { KnowledgeRouteHelpers } from './knowledge-shared.ts'
import { API } from '@dsmatrix/protocol'

export function registerKnowledgeClientRoutes(router: Router, app: AppContext, kbHelpers: KnowledgeRouteHelpers): void {
  const { store, knowledgeStore } = app
  const { authenticateKnowledgeToken, parseExpectedVersionHeader, parseExpectedRevisionHeader, parseOptionalSafeIntBody, parseTagsHeader, serveDocumentPreview, formatDocAdmin, assertRunAllowedSpace, assertNotRunKnowledgeToken, isClientGlobalKbAdmin, buildClientOrgPicker } = kbHelpers

  router.get(API.knowledgeSpaces, async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const [allSpaces, limits] = await Promise.all([
      knowledgeStore.resolveUserSpaces(person),
      knowledgeStore.tenantLimits(),
    ])
    const spaces = allowedSpaceIds === undefined ? allSpaces : allSpaces.filter(s => allowedSpaceIds.has(s.id))
    let creationPolicy: ReturnType<typeof resolveKnowledgeCreationPolicy> | undefined
    if (runId === undefined && person.account_kind === 'human' && person.status === 'active' && person.role !== 'auditor') {
      const [tenant, createdCount] = await Promise.all([
        store.tenant(),
        knowledgeStore.countActiveSpacesCreatedBy(person.id),
      ])
      creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    }
    sendJson(ctx.res, 200, {
      spaces,
      limits: { maxFileBytes: limits.maxFileBytes, autoSyncMaxFileBytes: limits.autoSyncMaxFileBytes },
      ...(creationPolicy !== undefined ? { creationPolicy } : {}),
    })
  })

  router.get(API.knowledgeOrgPicker, async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    if (person.account_kind !== 'human' || person.status !== 'active' || person.role === 'auditor') {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeOrgPicker, detail: { reason: 'org_picker_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'not allowed to list organization targets')
    }
    const [tenant, createdCount, managed] = await Promise.all([
      store.tenant(),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
      knowledgeStore.managedActiveSpaceIds(person),
    ])
    const creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    if (!creationPolicy.enabled && managed.size === 0) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeOrgPicker, detail: { reason: 'org_picker_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'not allowed to list organization targets')
    }
    sendJson(ctx.res, 200, await buildClientOrgPicker(person, tenant))
  })

  router.post(API.knowledgeSpaces, async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    if (person.account_kind !== 'human' || person.status !== 'active') {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeSpaces, detail: { reason: 'create_space_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'permission to create knowledge spaces is required')
    }
    const [tenant, createdCount] = await Promise.all([
      store.tenant(),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
    ])
    const creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    if (!creationPolicy.enabled) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeSpaces, detail: { reason: 'create_space_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'permission to create knowledge spaces is required')
    }
    const body = await readJsonObject(ctx.req)
    const rawSpaceType = body['spaceType']
    if (rawSpaceType !== undefined && rawSpaceType !== null && rawSpaceType !== '' && rawSpaceType !== 'project') {
      throw new HttpError(400, 'kb_client_project_space_only', 'only project knowledge spaces can be created from the client')
    }
    let initialMembers: Array<{ userId: unknown; permission: unknown }> | undefined
    if (body['initialMembers'] !== undefined) {
      if (!Array.isArray(body['initialMembers'])) {
        throw new HttpError(400, 'invalid_kb_permission', 'initialMembers must be an array')
      }
      initialMembers = body['initialMembers'].map((item) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          throw new HttpError(400, 'invalid_kb_permission', 'each initialMembers entry must be an object')
        }
        const rec = item as Record<string, unknown>
        return { userId: rec['userId'], permission: rec['permission'] }
      })
    }
    const isGlobalAdmin = isClientGlobalKbAdmin(person, tenant)
    const created = await knowledgeStore.createSpace(
      {
        slug: body['slug'],
        name: body['name'],
        description: body['description'],
        spaceType: 'project',
        syncPolicy: body['syncPolicy'],
        allowContributions: body['allowContributions'],
      },
      person.id,
      {
        autoGrantManagerUserId: person.id,
        maxSpacesForCreator: isGlobalAdmin ? 0 : tenant.kb_max_spaces_per_creator,
        ...(initialMembers !== undefined ? { initialMembers } : {}),
        actor: person,
        allowCrossDept: creationPolicy.crossDeptAllowed,
      },
    )
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.space.created',
      target: created.id,
      detail: {
        slug: created.slug,
        name: created.name,
        spaceType: 'project',
        selfCreated: true,
        source: 'client',
        initialMemberCount: initialMembers?.length ?? 0,
      },
    })
    const [spaces, nextCreatedCount] = await Promise.all([
      knowledgeStore.resolveUserSpaces(person),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
    ])
    const summary = spaces.find(s => s.id === created.id)
    const nextCreationPolicy = resolveKnowledgeCreationPolicy(person, tenant, nextCreatedCount)
    sendJson(ctx.res, 201, {
      space: summary ?? {
        id: created.id,
        slug: created.slug,
        name: created.name,
        ...(created.description !== null && created.description !== '' ? { description: created.description } : {}),
        spaceType: 'project',
        isManager: true,
        permission: 'maintain',
        syncPolicy: created.sync_policy,
        effectiveSyncMode: created.sync_policy,
        subscribed: created.sync_policy === 'auto',
        allowContributions: Number(created.allow_contributions) !== 0,
        manifestRevision: Number(created.manifest_revision),
        manifestHash: created.manifest_hash,
        fileCount: 0,
        totalBytes: 0,
        updatedAt: new Date(Number(created.updated_at)).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      },
      creationPolicy: nextCreationPolicy,
    })
  })

  router.put(API.knowledgeSpaces + '/:spaceId/subscription', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    let space
    try {
      space = await knowledgeStore.setSubscription(person, spaceId, true)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'subscription_forbidden' } })
      }
      throw error
    }
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.subscription.added', target: spaceId })
    sendJson(ctx.res, 200, space)
  })

  router.delete(API.knowledgeSpaces + '/:spaceId/subscription', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    let space
    try {
      space = await knowledgeStore.setSubscription(person, spaceId, false)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'subscription_forbidden' } })
      }
      throw error
    }
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.subscription.removed', target: spaceId })
    sendJson(ctx.res, 200, space)
  })

  router.get(API.knowledgeSpaces + '/:spaceId/manifest', async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const spaceId = ctx.params['spaceId'] ?? ''
    await assertRunAllowedSpace(allowedSpaceIds, spaceId, person.id, runId)
    let access: Awaited<ReturnType<typeof knowledgeStore.requireSpaceAccess>>
    try {
      access = await knowledgeStore.requireSpaceAccess(person, spaceId, 'read')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'manifest_forbidden' } })
      throw error
    }
    const ifNoneMatch = ctx.req.headers['if-none-match']
    if (ifNoneMatch !== undefined && access.readPrefixes?.length === 1 && access.readPrefixes[0] === '') {
      const space = await knowledgeStore.getSpaceRow(spaceId)
      if (space !== undefined && space.archived_at === null) {
        const fastEtag = `W/"${space.manifest_hash}"`
        if (matchesIfNoneMatch(ifNoneMatch, fastEtag)) {
          ctx.res.writeHead(304, { etag: fastEtag, 'cache-control': 'no-store' })
          ctx.res.end()
          return
        }
      }
    }
    const manifest = await knowledgeStore.buildManifest(spaceId, person)
    const etag = `W/"${manifest.manifestHash}"`
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      ctx.res.writeHead(304, { etag, 'cache-control': 'no-store' })
      ctx.res.end()
      return
    }
    ctx.res.setHeader('etag', etag)
    await sendJsonCompressed(ctx.req, ctx.res, 200, manifest)
  })

  router.get(API.knowledgeSpaces + '/:spaceId/changes', async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const spaceId = ctx.params['spaceId'] ?? ''
    await assertRunAllowedSpace(allowedSpaceIds, spaceId, person.id, runId)
    const rawSince = ctx.url.searchParams.get('sinceRevision')
    const parsedSince = rawSince !== null && rawSince !== '' ? Number.parseInt(rawSince, 10) : 0
    if (rawSince !== null && rawSince !== '' && (!Number.isSafeInteger(parsedSince) || parsedSince < 0)) {
      throw new HttpError(400, 'invalid_since_revision', 'sinceRevision must be a non-negative integer')
    }
    const rawLimit = ctx.url.searchParams.get('limit')
    const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number.parseInt(rawLimit, 10) : 1000
    if (rawLimit !== null && rawLimit !== '' && (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1)) {
      throw new HttpError(400, 'invalid_limit', 'limit must be a positive integer')
    }
    const cursor = ctx.url.searchParams.get('cursor') ?? undefined
    if (cursor !== undefined && (cursor.includes('\0') || cursor.length > 256)) {
      throw new HttpError(400, 'invalid_cursor', 'invalid changes cursor')
    }
    try {
      const changes = await knowledgeStore.getSpaceChanges(spaceId, {
        sinceRevision: parsedSince,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: Math.min(1000, parsedLimit),
        person,
      })
      await sendJsonCompressed(ctx.req, ctx.res, 200, changes)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'changes_forbidden' } })
      }
      throw error
    }
  })

  router.get(API.knowledgeSearch, async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const rawQuery = ctx.url.searchParams.get('q') ?? ''
    if (rawQuery.includes('\0') || rawQuery.length > 1024) {
      throw new HttpError(400, 'invalid_query', 'search query is invalid or too long')
    }
    const query = rawQuery.trim().slice(0, 256)
    const rawSpaceId = ctx.url.searchParams.get('spaceId') ?? undefined
    if (rawSpaceId !== undefined && (rawSpaceId.includes('\0') || rawSpaceId.length > 128)) {
      throw new HttpError(400, 'invalid_space_id', 'spaceId is invalid or too long')
    }
    if (rawSpaceId !== undefined && rawSpaceId !== '') {
      await assertRunAllowedSpace(allowedSpaceIds, rawSpaceId, person.id, runId)
    }
    const rawPathPrefix = ctx.url.searchParams.get('pathPrefix') ?? undefined
    if (rawPathPrefix !== undefined && (rawPathPrefix.includes('\0') || rawPathPrefix.length > 512)) {
      throw new HttpError(400, 'invalid_path_prefix', 'pathPrefix is invalid or too long')
    }
    const pathPrefix = rawPathPrefix !== undefined && rawPathPrefix.trim() !== ''
      ? normalizeFolderPrefix(rawPathPrefix)
      : undefined
    const rawLimit = ctx.url.searchParams.get('limit')
    const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number.parseInt(rawLimit, 10) : 20
    const limit = Number.isSafeInteger(parsedLimit) && parsedLimit >= 1 ? Math.min(50, parsedLimit) : 20
    const payload = await knowledgeStore.searchDocuments(person, {
      query,
      ...(rawSpaceId !== undefined && rawSpaceId !== '' ? { spaceId: rawSpaceId } : {}),
      ...(pathPrefix !== undefined && pathPrefix !== '' ? { pathPrefix } : {}),
      ...(allowedSpaceIds !== undefined ? { allowedSpaceIds } : {}),
      limit,
    })
    sendJson(ctx.res, 200, payload)
  })

  router.get(API.knowledgeBlobs + '/:sha256', async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const digest = ctx.params['sha256'] ?? ''
    const allowed = await knowledgeStore.canReadBlob(person, digest, allowedSpaceIds)
    if (!allowed) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(digest), detail: { reason: 'blob_forbidden', ...(runId !== undefined ? { runId } : {}) } })
      throw new HttpError(403, 'kb_forbidden', 'access to blob denied')
    }
    await knowledgeStore.streamBlob(ctx.req, ctx.res, digest, {
      contentType: 'application/octet-stream',
      contentDisposition: 'attachment',
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })

  router.post(API.knowledgeSpaces + '/:spaceId/documents', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true, resumeOnReject: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const relPath = decodeKbHeader(ctx.req.headers['x-kb-rel-path']) ?? ctx.url.searchParams.get('relPath') ?? ''
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, relPath, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      ctx.req.resume()
      throw error
    }
    normalizeRelPath(relPath)
    await knowledgeStore.assertSpaceWritable(spaceId)
    const title = decodeKbHeader(ctx.req.headers['x-kb-title']) ?? ctx.url.searchParams.get('title') ?? undefined
    const note = decodeKbHeader(ctx.req.headers['x-kb-note']) ?? ctx.url.searchParams.get('note') ?? undefined
    const summary = decodeKbHeader(ctx.req.headers['x-kb-summary']) ?? undefined
    const tags = parseTagsHeader(ctx)
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const staged = await knowledgeStore.stageStreamToTemp(ctx.req, { spaceId, relPath })
    try {
      const { person: latestPerson } = await authenticateKnowledgeToken(ctx, false, { write: true })
      await knowledgeStore.assertPathPermission(latestPerson, spaceId, relPath, 'maintain')
      const { document, created } = await knowledgeStore.saveUploadedDocument({
        spaceId,
        relPath,
        ...(title !== undefined ? { title } : {}),
        ...(note !== undefined ? { changeNote: note } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        staged,
        actorId: latestPerson.id,
        bumpRevision: true,
      })
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: created ? 'kb.document.uploaded' : 'kb.document.updated',
        target: document.id,
        detail: { spaceId, relPath: document.rel_path, version: Number(document.current_version), sizeBytes: staged.sizeBytes },
      })
      sendJson(ctx.res, created ? 201 : 200, formatDocAdmin(document))
    } finally {
      await knowledgeStore.cleanupStagedBlob(staged)
    }
  })

  router.patch(API.knowledgeSpaces + '/:spaceId/documents/:docId', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const docId = ctx.params['docId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null || existing.document.space_id !== spaceId) {
      throw new HttpError(404, 'kb_document_not_found', 'document not found')
    }
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : spaceId
    const crossSpace = targetSpaceId !== spaceId
    const targetRelPath = body['relPath'] !== undefined ? body['relPath'] : existing.document.rel_path
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, existing.document.rel_path, 'maintain')
      if (crossSpace || body['relPath'] !== undefined) {
        await knowledgeStore.assertPathPermission(person, targetSpaceId, targetRelPath, 'maintain')
      }
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(crossSpace ? targetSpaceId : spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const expectedVersion = parseOptionalSafeIntBody(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parseOptionalSafeIntBody(body['expectedRevision'], 'invalid_expected_revision')
    const { document, moved } = await knowledgeStore.updateDocument({
      docId,
      spaceId,
      expectedRelPathLower: existing.document.rel_path_lower,
      ...(crossSpace ? { targetSpaceId } : {}),
      ...(body['relPath'] !== undefined ? { relPath: body['relPath'] } : {}),
      ...(body['title'] !== undefined ? { title: body['title'] } : {}),
      ...(body['tags'] !== undefined ? { tags: body['tags'] } : {}),
      ...(body['summary'] !== undefined ? { summary: body['summary'] } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      actorId: person.id,
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: moved ? 'kb.document.moved' : 'kb.document.updated',
      target: document.id,
      detail: {
        spaceId: document.space_id,
        ...(crossSpace ? { fromSpaceId: spaceId } : {}),
        relPath: document.rel_path,
      },
    })
    sendJson(ctx.res, 200, formatDocAdmin(document))
  })

  router.delete(API.knowledgeSpaces + '/:spaceId/documents/:docId', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const docId = ctx.params['docId'] ?? ''
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null || existing.document.space_id !== spaceId) {
      throw new HttpError(404, 'kb_document_not_found', 'document not found')
    }
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, existing.document.rel_path, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const deleted = await knowledgeStore.deleteDocument(
      docId,
      spaceId,
      expectedVersion,
      {
        expectedRelPathLower: existing.document.rel_path_lower,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    )
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.document.deleted',
      target: deleted.id,
      detail: { spaceId, relPath: deleted.rel_path },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.knowledgeSubmissions, async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const submissions = await knowledgeStore.listSubmissions({ userId: person.id })
    sendJson(ctx.res, 200, { submissions })
  })

  router.post(API.knowledgeSubmissions, async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true, resumeOnReject: true })
    const spaceId = decodeKbHeader(ctx.req.headers['x-kb-space-id']) ?? ctx.url.searchParams.get('spaceId') ?? ''
    const relPath = decodeKbHeader(ctx.req.headers['x-kb-rel-path']) ?? ctx.url.searchParams.get('relPath') ?? ''
    const title = decodeKbHeader(ctx.req.headers['x-kb-title']) ?? ctx.url.searchParams.get('title') ?? undefined
    const note = decodeKbHeader(ctx.req.headers['x-kb-note']) ?? ctx.url.searchParams.get('note') ?? undefined
    try {
      await knowledgeStore.precheckSubmission(person, spaceId, relPath)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: error.code } })
      }
      ctx.req.resume()
      throw error
    }
    const staged = await knowledgeStore.stageStreamToTemp(ctx.req, {
      spaceId,
      relPath,
      submissionUserId: person.id,
    })
    try {
      const { person: latestPerson } = await authenticateKnowledgeToken(ctx, false, { write: true })
      await knowledgeStore.precheckSubmission(latestPerson, spaceId, relPath)
      const created = await knowledgeStore.createSubmission({
        person: latestPerson,
        spaceId,
        relPath,
        ...(title !== undefined ? { title } : {}),
        ...(note !== undefined ? { note } : {}),
        staged,
      })
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'kb.submission.created',
        target: created.id,
        detail: { spaceId, relPath: created.rel_path, sizeBytes: staged.sizeBytes },
      })
      sendJson(ctx.res, 201, {
        id: created.id,
        userId: created.user_id,
        spaceId: created.space_id,
        relPath: created.rel_path,
        title: created.title,
        mimeType: created.mime_type,
        sha256: created.sha256,
        sizeBytes: Number(created.size_bytes),
        status: created.status,
        ...(created.note !== null ? { note: created.note } : {}),
        createdAt: new Date(Number(created.created_at)).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      })
    } finally {
      await knowledgeStore.cleanupStagedBlob(staged)
    }
  })

  router.get(API.knowledgeSpaces + '/:spaceId/submissions', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    try {
      await knowledgeStore.requireSpaceAccess(person, spaceId, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const status = ctx.url.searchParams.get('status') ?? undefined
    const access = await knowledgeStore.requireSpaceAccess(person, spaceId, 'maintain')
    const submissions = await knowledgeStore.listSubmissions({ spaceId, ...(status !== undefined ? { status } : {}), pathPrefixes: access.maintainPrefixes })
    sendJson(ctx.res, 200, { submissions })
  })

  router.post(API.knowledgeSubmissions + '/:id/review', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const submissionId = ctx.params['id'] ?? ''
    const existing = await knowledgeStore.getSubmission(submissionId)
    if (existing === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    try {
      await knowledgeStore.assertPathPermission(person, existing.space_id, existing.rel_path, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: submissionId, detail: { reason: 'review_forbidden' } })
      throw error
    }
    const body = await readJsonObject(ctx.req)
    const decision = body['decision'] === 'approve' ? 'approve' : body['decision'] === 'reject' ? 'reject' : undefined
    if (decision === undefined) throw new HttpError(400, 'invalid_review_decision', 'decision must be approve or reject')
    const reviewNote = typeof body['reviewNote'] === 'string' ? body['reviewNote'] : undefined
    const result = await knowledgeStore.reviewSubmission({
      submissionId,
      decision,
      ...(reviewNote !== undefined ? { reviewNote } : {}),
      reviewerId: person.id,
      expectedSpaceId: existing.space_id,
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: decision === 'approve' ? 'kb.submission.approved' : 'kb.submission.rejected',
      target: submissionId,
      detail: { spaceId: existing.space_id, relPath: existing.rel_path },
    })
    sendJson(ctx.res, 200, {
      id: result.submission.id,
      status: result.submission.status,
      ...(result.document !== undefined ? { document: formatDocAdmin(result.document) } : {}),
    })
  })

  router.get(API.knowledgeSubmissions + '/:id/preview', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!await knowledgeStore.canAccessSubmission(person, sub)) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: id, detail: { reason: 'submission_preview_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    ctx.res.setHeader('x-kb-rel-path', encodeURIComponent(sub.rel_path))
    ctx.res.setHeader('x-kb-size-bytes', String(Number(sub.size_bytes)))
    ctx.res.setHeader('x-kb-mime-type', sub.mime_type || 'application/octet-stream')
    await serveDocumentPreview(ctx, sub.sha256, sub.rel_path)
  })

  router.get(API.knowledgeSubmissions + '/:id/download', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!await knowledgeStore.canAccessSubmission(person, sub)) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: id, detail: { reason: 'submission_download_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    const fileName = sub.rel_path.split('/').at(-1) ?? sub.title
    ctx.res.setHeader('x-kb-rel-path', encodeURIComponent(sub.rel_path))
    ctx.res.setHeader('x-kb-size-bytes', String(Number(sub.size_bytes)))
    ctx.res.setHeader('x-kb-mime-type', sub.mime_type || 'application/octet-stream')
    await knowledgeStore.streamBlob(ctx.req, ctx.res, sub.sha256, {
      contentType: sub.mime_type || 'application/octet-stream',
      contentDisposition: formatRfc5987Attachment(fileName),
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })

  router.delete(API.knowledgeSubmissions + '/:id', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const id = ctx.params['id'] ?? ''
    const withdrawn = await knowledgeStore.withdrawSubmission(id, person.id)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.submission.withdrawn',
      target: withdrawn.id,
      detail: { spaceId: withdrawn.space_id, relPath: withdrawn.rel_path },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  async function requireClientSpaceManager(person: User, spaceId: string): Promise<void> {
    const managed = await knowledgeStore.managedSpaceIds(person)
    if (!managed.has(spaceId)) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'space_manager_required' } })
      throw new HttpError(403, 'kb_forbidden', 'space manager permission required')
    }
  }

  router.post(API.knowledgeSpaces + '/:spaceId/folders', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const rawPath = typeof body['path'] === 'string' ? body['path'] : ''
    const cleanPath = normalizeFolderPrefix(rawPath)
    if (cleanPath === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    try {
      await knowledgeStore.assertFolderParentPermission(person, spaceId, cleanPath, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const created = await knowledgeStore.createFolder(spaceId, cleanPath, person.id)
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.folder.created', target: truncateAuditTarget(spaceId), detail: { spaceId, path: created.path } })
    sendJson(ctx.res, created.created ? 201 : 200, created)
  })

  router.post(API.knowledgeSpaces + '/:spaceId/folders/rename', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const body = await readJsonObject(ctx.req)
    if (typeof body['fromPrefix'] !== 'string' || typeof body['toPrefix'] !== 'string') {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix are required')
    }
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : spaceId
    const crossSpace = targetSpaceId !== spaceId
    const fromPrefix = normalizeFolderPrefix(body['fromPrefix'])
    const toPrefix = normalizeFolderPrefix(body['toPrefix'])
    if (fromPrefix === '' || toPrefix === '') {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix must be non-empty')
    }
    try {
      await knowledgeStore.assertFolderParentPermission(person, spaceId, fromPrefix, 'maintain')
      await knowledgeStore.assertFolderParentPermission(person, targetSpaceId, toPrefix, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(crossSpace ? targetSpaceId : spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const result = await knowledgeStore.renameFolder(
      spaceId,
      fromPrefix,
      toPrefix,
      person.id,
      { ...(crossSpace ? { targetSpaceId } : {}), allowCrossSpaceProfileRewrite: false },
    )
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.folder.renamed', target: truncateAuditTarget(spaceId), detail: { spaceId, ...result } })
    if (result.updatedProfileIds.length > 0) {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'profile.knowledge_rewritten',
        target: truncateAuditTarget(spaceId),
        detail: { sourceSpaceId: spaceId, targetSpaceId: result.targetSpaceId, fromPrefix: result.fromPrefix, toPrefix: result.toPrefix, profileIds: result.updatedProfileIds },
      })
    }
    sendJson(ctx.res, 200, result)
  })

  router.delete(API.knowledgeSpaces + '/:spaceId/folders', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const rawPath = ctx.url.searchParams.get('path') ?? ''
    const cleanPath = normalizeFolderPrefix(rawPath)
    if (cleanPath === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const recursive = ctx.url.searchParams.get('recursive') === '1' || ctx.url.searchParams.get('recursive') === 'true'
    try {
      await knowledgeStore.assertFolderParentPermission(person, spaceId, cleanPath, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const result = await knowledgeStore.deleteFolder(spaceId, cleanPath, { recursive })
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.folder.deleted', target: truncateAuditTarget(spaceId), detail: { spaceId, ...result, recursive } })
    sendJson(ctx.res, 200, result)
  })

  router.patch(API.knowledgeSpaces + '/:spaceId', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const body = await readJsonObject(ctx.req)
    const hasUpdate = body['name'] !== undefined
      || body['description'] !== undefined
      || body['syncPolicy'] !== undefined
      || body['allowContributions'] !== undefined
    if (!hasUpdate) {
      throw new HttpError(400, 'invalid_kb_update', 'at least one editable field is required')
    }
    const updated = await knowledgeStore.updateSpace(
      spaceId,
      {
        ...(body['name'] !== undefined ? { name: body['name'] } : {}),
        ...(body['description'] !== undefined ? { description: body['description'] } : {}),
        ...(body['syncPolicy'] !== undefined ? { syncPolicy: body['syncPolicy'] } : {}),
        ...(body['allowContributions'] !== undefined ? { allowContributions: body['allowContributions'] } : {}),
      },
      { requireActive: true },
    )
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.space.updated',
      target: truncateAuditTarget(spaceId),
      detail: {
        name: updated.name,
        syncPolicy: updated.sync_policy,
        allowContributions: Number(updated.allow_contributions) !== 0,
        source: 'client',
      },
    })
    const spaces = await knowledgeStore.resolveUserSpaces(person)
    const summary = spaces.find(s => s.id === spaceId)
    sendJson(ctx.res, 200, { space: summary })
  })

  router.post(API.knowledgeSpaces + '/:spaceId/archive', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const archived = await knowledgeStore.archiveSpace(spaceId, { requireActive: true })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.space.archived',
      target: truncateAuditTarget(spaceId),
      detail: { name: archived.name, source: 'client' },
    })
    const [tenant, createdCount] = await Promise.all([
      store.tenant(),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
    ])
    const creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    sendJson(ctx.res, 200, { ok: true, creationPolicy })
  })

  router.get(API.knowledgeSpaces + '/:spaceId/members', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const tenant = await store.tenant()
    const crossDeptAllowed = isClientGlobalKbAdmin(person, tenant) || tenant.kb_space_manager_cross_dept !== 0
    const members = await knowledgeStore.listSpaceMembers(spaceId, { actor: person, crossDeptAllowed })
    sendJson(ctx.res, 200, { members })
  })

  router.put(API.knowledgeSpaces + '/:spaceId/members', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const body = await readJsonObject(ctx.req)
    if (!Array.isArray(body['members'])) {
      throw new HttpError(400, 'invalid_kb_permission', 'members must be an array')
    }
    if (body['members'].length > 500) {
      throw new HttpError(400, 'invalid_kb_permission', 'members cannot exceed 500 entries')
    }
    const rules: KbPermissionInput[] = body['members'].map((item) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new HttpError(400, 'invalid_kb_permission', 'each members entry must be an object')
      }
      const entry = item as Record<string, unknown>
      return {
        targetType: 'user',
        targetId: typeof entry['userId'] === 'string' ? entry['userId'] : '',
        permission: entry['permission'] as KbPermissionInput['permission'],
        pathPrefix: '',
      }
    })
    const tenant = await store.tenant()
    const crossDeptAllowed = isClientGlobalKbAdmin(person, tenant) || tenant.kb_space_manager_cross_dept !== 0
    const saved = await knowledgeStore.replacePermissions(spaceId, rules, person.id, undefined, {
      actor: person,
      isGlobalSecurityAdmin: false,
      allowCrossDept: crossDeptAllowed,
      source: 'client_space_members',
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.permissions.updated',
      target: truncateAuditTarget(spaceId),
      detail: { source: 'client_members', memberCount: rules.length, rules: saved.length },
    })
    const members = await knowledgeStore.listSpaceMembers(spaceId, { actor: person, crossDeptAllowed })
    sendJson(ctx.res, 200, { members })
  })

  router.get(API.knowledgeSpaces + '/:spaceId/folder-permissions', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const permissions = await knowledgeStore.listFolderPermissions(spaceId)
    sendJson(ctx.res, 200, { permissions })
  })

  router.put(API.knowledgeSpaces + '/:spaceId/folder-permissions', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const body = await readJsonObject(ctx.req)
    const rawPrefix = typeof body['pathPrefix'] === 'string' ? body['pathPrefix'] : ''
    const pathPrefix = normalizeFolderPrefix(rawPrefix)
    if (pathPrefix === '') throw new HttpError(400, 'invalid_kb_folder_path', 'pathPrefix is required')
    if (!Array.isArray(body['userIds']) || !body['userIds'].every(item => typeof item === 'string')) {
      throw new HttpError(400, 'invalid_kb_permission', 'userIds must be an array of user ids')
    }
    const rules: KbPermissionInput[] = body['userIds'].map(userId => ({
      targetType: 'user',
      targetId: userId,
      permission: 'maintain',
      pathPrefix,
    }))
    const tenant = await store.tenant()
    const crossDeptAllowed = isClientGlobalKbAdmin(person, tenant) || tenant.kb_space_manager_cross_dept !== 0
    await knowledgeStore.replacePermissions(spaceId, rules, person.id, pathPrefix, {
      actor: person,
      isGlobalSecurityAdmin: false,
      allowCrossDept: crossDeptAllowed,
      source: 'client_folder',
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.permissions.updated',
      target: truncateAuditTarget(spaceId),
      detail: { scopePathPrefix: pathPrefix, sharerCount: rules.length, source: 'client' },
    })
    const permissions = await knowledgeStore.listFolderPermissions(spaceId)
    sendJson(ctx.res, 200, { permissions })
  })
}
