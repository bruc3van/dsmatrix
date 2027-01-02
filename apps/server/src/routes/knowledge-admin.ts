import type { Admin, AdminCapabilities } from '../app-auth-guards.ts'
import type { AppContext } from '../app-context.ts'
import { parseBoundedInt } from '../app-helpers.ts'
import { HttpError, readJsonObject, type Router, sendJson } from '../http.ts'
import { collectDepartmentSubtreeIds, decodeKbHeader, formatRfc5987Attachment, type KbPermissionInput, normalizeFolderPrefix, normalizeRelPath } from '../knowledge-store.ts'
import type { KnowledgeRouteHelpers } from './knowledge-shared.ts'

export function registerKnowledgeAdminRoutes(router: Router, app: AppContext, kbHelpers: KnowledgeRouteHelpers): void {
  const { store, knowledgeStore } = app
  const { requireConsoleSession, requireSystemWrite } = app.guards
  const { parseExpectedVersionHeader, parseExpectedRevisionHeader, parseExpectedSpaceIdHeader, parseOptionalSafeIntBody, parseOptionalNonEmptyStringBody, parseTagsHeader, serveDocumentPreview, formatDocAdmin } = kbHelpers

  router.get('/admin/api/kb/org-picker', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const canPick = caps.canManageSecurity || caps.canManageKbGlobal || caps.canCreateKbSpace || caps.managedSpaceIds.length > 0 || caps.consoleScope === 'full'
    if (!canPick) throw new HttpError(403, 'kb_forbidden', 'not allowed to list organization targets')
    const [allDepts, allUsers, serviceAccounts] = await Promise.all([store.departments(), store.users(), store.listServiceAccounts()])
    const activeUsers = allUsers.filter(u => u.status === 'active')
    const activeServices = serviceAccounts.filter(u => u.status === 'active')
    const restrictToOwnDept = caps.consoleScope === 'kb_manager' && !caps.kbCrossDeptAllowed
    if (!restrictToOwnDept) {
      sendJson(ctx.res, 200, {
        departments: allDepts.map(d => ({ id: d.id, name: d.name, parent_id: d.parent_id })),
        users: activeUsers.map(u => ({ id: u.id, name: u.name, email: u.email, department_id: u.department_id, status: u.status })),
        serviceAccounts: activeServices.map(u => ({ id: u.id, name: u.name, department_id: u.department_id, owner_user_id: u.owner_user_id, status: u.status })),
        allowTenant: true,
        crossDeptAllowed: true,
      })
      return
    }
    const actorDeptId = me.person?.department_id ?? null
    if (actorDeptId === null) {
      sendJson(ctx.res, 200, { departments: [], users: [], serviceAccounts: [], allowTenant: false, crossDeptAllowed: false })
      return
    }
    const allowedDeptIds = collectDepartmentSubtreeIds(allDepts, actorDeptId)
    const scopedDepts = allDepts
      .filter(d => allowedDeptIds.has(d.id))
      .map(d => ({ id: d.id, name: d.name, parent_id: d.parent_id !== null && allowedDeptIds.has(d.parent_id) ? d.parent_id : null }))
    const scopedUsers = activeUsers
      .filter(u => u.department_id !== null && allowedDeptIds.has(u.department_id))
      .map(u => ({ id: u.id, name: u.name, email: u.email, department_id: u.department_id, status: u.status }))
    const scopedServices = activeServices
      .filter(u => u.department_id !== null && allowedDeptIds.has(u.department_id))
      .map(u => ({ id: u.id, name: u.name, department_id: u.department_id, owner_user_id: u.owner_user_id, status: u.status }))
    sendJson(ctx.res, 200, {
      departments: scopedDepts,
      users: scopedUsers,
      serviceAccounts: scopedServices,
      allowTenant: false,
      crossDeptAllowed: false,
    })
  })

  router.get('/admin/api/kb/quota', async (ctx) => {
    await requireConsoleSession(ctx)
    sendJson(ctx.res, 200, await knowledgeStore.quotaInfo())
  })

  router.patch('/admin/api/kb/quota', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const patch: { quotaBytes?: number | null; maxFileBytes?: number | null; autoSyncMaxFileBytes?: number | null } = {}
    if (body['quotaBytes'] === null || typeof body['quotaBytes'] === 'number') patch.quotaBytes = body['quotaBytes']
    if (body['maxFileBytes'] === null || typeof body['maxFileBytes'] === 'number') patch.maxFileBytes = body['maxFileBytes']
    if (body['autoSyncMaxFileBytes'] === null || typeof body['autoSyncMaxFileBytes'] === 'number') patch.autoSyncMaxFileBytes = body['autoSyncMaxFileBytes']
    const quota = await knowledgeStore.updateQuota(patch)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.quota.updated', detail: { quotaBytes: quota.quotaBytes, maxFileBytes: quota.maxFileBytes, autoSyncMaxFileBytes: quota.autoSyncMaxFileBytes } })
    sendJson(ctx.res, 200, quota)
  })

  router.get('/admin/api/kb/spaces', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const includeArchived = ctx.url.searchParams.get('includeArchived') !== '0'
    const includeFolders = ctx.url.searchParams.get('includeFolders') === '1'
    const filterIds = caps.consoleScope === 'full' ? undefined : new Set(caps.managedSpaceIds)
    const spaces = await knowledgeStore.listSpacesAdmin(includeArchived, filterIds)
    if (!includeFolders) {
      sendJson(ctx.res, 200, spaces)
      return
    }
    const readableIds = spaces.filter(s => canReadKbSpaceContent(me, caps, s.id)).map(s => s.id)
    const foldersBySpace = await knowledgeStore.listFoldersBySpace(readableIds)
    sendJson(ctx.res, 200, spaces.map(space => ({
      ...space,
      folders: foldersBySpace.get(space.id) ?? [],
    })))
  })

  router.post('/admin/api/kb/spaces', async (ctx) => {
    const { me, caps, tenant } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageKbGlobal && !caps.canCreateKbSpace) {
      throw new HttpError(403, 'kb_forbidden', 'permission to create knowledge spaces is required')
    }
    const body = await readJsonObject(ctx.req)
    const isSelfCreator = !caps.canManageKbGlobal
    const created = await knowledgeStore.createSpace(
      {
        slug: body['slug'],
        name: body['name'],
        description: body['description'],
        spaceType: body['spaceType'],
        syncPolicy: body['syncPolicy'],
        allowContributions: body['allowContributions'],
        ...(body['quotaBytes'] !== undefined ? { quotaBytes: body['quotaBytes'] } : {}),
        ...(body['retentionDays'] !== undefined ? { retentionDays: body['retentionDays'] } : {}),
        ...(body['autoSyncMaxFileBytes'] !== undefined ? { autoSyncMaxFileBytes: body['autoSyncMaxFileBytes'] } : {}),
      },
      me.id,
      isSelfCreator ? { autoGrantManagerUserId: me.id, maxSpacesForCreator: tenant.kb_max_spaces_per_creator } : undefined,
    )
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.created', target: created.id, detail: { slug: created.slug, name: created.name, spaceType: created.space_type, selfCreated: isSelfCreator } })
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([created.id]))
    sendJson(ctx.res, 201, all[0] ?? created)
  })

  const canReadKbContentGlobal = (me: Admin, caps: AdminCapabilities): boolean => (
    caps.canManageKbGlobal || me.role === 'auditor'
  )

  const canReadKbSpaceContent = (me: Admin, caps: AdminCapabilities, spaceId: string): boolean => (
    me.role !== 'secadmin' && (canReadKbContentGlobal(me, caps) || caps.managedSpaceIds.includes(spaceId))
  )

  const canManageKbSpaceContent = (me: Admin, caps: AdminCapabilities, spaceId: string): boolean => (
    me.role !== 'auditor' && me.role !== 'secadmin' && (caps.canManageKbGlobal || caps.managedSpaceIds.includes(spaceId))
  )

  router.get('/admin/api/kb/spaces/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    const isSpaceManager = caps.managedSpaceIds.includes(spaceId)
    if (caps.consoleScope !== 'full' && !isSpaceManager) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([spaceId]))
    const space = all[0]
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const canReadContent = canReadKbSpaceContent(me, caps, spaceId)
    const [permissions, allDepts, foldersBySpace] = await Promise.all([
      knowledgeStore.listPermissions(spaceId),
      store.departments(),
      canReadContent ? knowledgeStore.listFoldersBySpace([spaceId]) : Promise.resolve(new Map<string, string[]>()),
    ])
    const activeDocPaths = canReadContent
      ? await knowledgeStore.existingDocPaths(spaceId, permissions.map(p => normalizeFolderPrefix(p.path_prefix ?? '')))
      : new Set<string>()
    const userIds = [...new Set(permissions.filter(p => p.target_type === 'user').map(p => p.target_id))]
    const users = userIds.length === 0 ? [] : await store.usersByIds(userIds)
    const userById = new Map(users.map(u => [u.id, u]))
    const deptById = new Map(allDepts.map(d => [d.id, d]))
    const isAuditor = me.role === 'auditor'
    sendJson(ctx.res, 200, {
      ...space,
      folders: foldersBySpace.get(spaceId) ?? [],
      canManage: canManageKbSpaceContent(me, caps, spaceId),
      canManagePermissions: !isAuditor && (caps.canManageSecurity || isSpaceManager),
      canDelegateManagers: !isAuditor && caps.canManageSecurity,
      permissions: permissions.map((p) => {
        const pathPrefix = normalizeFolderPrefix(p.path_prefix ?? '')
        const pathKind: 'space' | 'folder' | 'file' = pathPrefix === ''
          ? 'space'
          : (activeDocPaths.has(pathPrefix.toLowerCase()) ? 'file' : 'folder')
        const targetUser = p.target_type === 'user' ? userById.get(p.target_id) : undefined
        const targetDept = p.target_type === 'department' ? deptById.get(p.target_id) : undefined
        const targetName = targetUser?.name ?? targetDept?.name
        return {
          id: p.id,
          targetType: p.target_type,
          targetId: p.target_id,
          permission: p.permission,
          pathPrefix,
          pathKind,
          ...(targetName !== undefined ? { targetName } : {}),
          ...(targetUser !== undefined ? { targetStatus: targetUser.status, targetAccountKind: targetUser.account_kind } : {}),
        }
      }),
    })
  })

  router.patch('/admin/api/kb/spaces/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    const updated = await knowledgeStore.updateSpace(spaceId, {
      ...(body['name'] !== undefined ? { name: body['name'] } : {}),
      ...(body['description'] !== undefined ? { description: body['description'] } : {}),
      ...(body['syncPolicy'] !== undefined ? { syncPolicy: body['syncPolicy'] } : {}),
      ...(body['allowContributions'] !== undefined ? { allowContributions: body['allowContributions'] } : {}),
      ...(body['quotaBytes'] !== undefined ? { quotaBytes: body['quotaBytes'] } : {}),
      ...(body['retentionDays'] !== undefined ? { retentionDays: body['retentionDays'] } : {}),
      ...(body['autoSyncMaxFileBytes'] !== undefined ? { autoSyncMaxFileBytes: body['autoSyncMaxFileBytes'] } : {}),
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.updated', target: spaceId, detail: { name: updated.name, quotaBytes: updated.quota_bytes, retentionDays: updated.retention_days, autoSyncMaxFileBytes: updated.auto_sync_max_file_bytes ?? null } })
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([spaceId]))
    sendJson(ctx.res, 200, all[0])
  })

  router.post('/admin/api/kb/spaces/:id/archive', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const archived = await knowledgeStore.archiveSpace(spaceId)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.archived', target: spaceId, detail: { name: archived.name } })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/kb/spaces/:id/restore', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const restored = await knowledgeStore.restoreSpace(spaceId)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.restored', target: spaceId, detail: { name: restored.name } })
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([spaceId]))
    sendJson(ctx.res, 200, all[0])
  })

  router.post('/admin/api/kb/spaces/:id/commit', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const space = await knowledgeStore.getSpaceRow(spaceId)
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    await knowledgeStore.commitBatchRevision()
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/kb/spaces/:id/permissions', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (caps.consoleScope !== 'full' && !caps.managedSpaceIds.includes(spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const permissions = await knowledgeStore.listPermissions(spaceId)
    sendJson(ctx.res, 200, permissions.map(p => ({
      id: p.id,
      targetType: p.target_type,
      targetId: p.target_id,
      permission: p.permission,
      pathPrefix: p.path_prefix ?? '',
      ...(p.target_account_kind === 'service' || p.target_account_kind === 'human' ? { targetAccountKind: p.target_account_kind } : {}),
    })))
  })

  router.put('/admin/api/kb/spaces/:id/permissions', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const isSpaceManager = caps.managedSpaceIds.includes(spaceId)
    if (!caps.canManageSecurity && !isSpaceManager) {
      throw new HttpError(403, 'kb_forbidden', 'security administrator or space manager permission required')
    }
    const body = await readJsonObject(ctx.req)
    if (!Array.isArray(body['permissions'])) {
      throw new HttpError(400, 'invalid_kb_permission', 'permissions must be an array')
    }
    const rules: KbPermissionInput[] = body['permissions'].map((item) => {
      const entry = (item ?? {}) as Record<string, unknown>
      return {
        targetType: entry['targetType'] as KbPermissionInput['targetType'],
        targetId: typeof entry['targetId'] === 'string' ? entry['targetId'] : '',
        permission: entry['permission'] as KbPermissionInput['permission'],
        ...(typeof entry['pathPrefix'] === 'string' ? { pathPrefix: entry['pathPrefix'] } : {}),
      }
    })
    const scopePathPrefix = typeof body['pathPrefix'] === 'string' ? body['pathPrefix'] : undefined
    const saved = await knowledgeStore.replacePermissions(spaceId, rules, me.id, scopePathPrefix, {
      actor: me.person,
      isGlobalSecurityAdmin: caps.canManageSecurity,
      source: 'console',
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.permissions.updated', target: spaceId, detail: { rules: saved.length, scopePathPrefix: scopePathPrefix ?? null } })
    sendJson(ctx.res, 200, saved.map(p => ({
      id: p.id,
      targetType: p.target_type,
      targetId: p.target_id,
      permission: p.permission,
      pathPrefix: p.path_prefix ?? '',
      ...(p.target_account_kind === 'service' || p.target_account_kind === 'human' ? { targetAccountKind: p.target_account_kind } : {}),
    })))
  })

  router.get('/admin/api/kb/spaces/:id/folder-permissions', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (!canReadKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const space = await knowledgeStore.getSpaceRow(spaceId)
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const permissions = await knowledgeStore.listFolderPermissions(spaceId, { includeArchived: true })
    sendJson(ctx.res, 200, { permissions })
  })

  router.put('/admin/api/kb/spaces/:id/folder-permissions', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    const rawPrefix = typeof body['pathPrefix'] === 'string' ? body['pathPrefix'] : ''
    const pathPrefix = normalizeFolderPrefix(rawPrefix)
    if (pathPrefix === '') throw new HttpError(400, 'invalid_kb_folder_path', 'pathPrefix is required')
    if (!Array.isArray(body['userIds']) || !body['userIds'].every((item): item is string => typeof item === 'string')) {
      throw new HttpError(400, 'invalid_kb_permission', 'userIds must be an array of user ids')
    }
    const rules: KbPermissionInput[] = body['userIds'].map(userId => ({
      targetType: 'user',
      targetId: userId,
      permission: 'maintain',
      pathPrefix,
    }))
    await knowledgeStore.replacePermissions(spaceId, rules, me.id, pathPrefix, {
      actor: me.person,
      isGlobalSecurityAdmin: false,
      allowCrossDept: caps.canManageKbGlobal || caps.kbCrossDeptAllowed,
      source: 'client_folder',
    })
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'kb.permissions.updated',
      target: spaceId,
      detail: { scopePathPrefix: pathPrefix, sharerCount: rules.length, source: 'admin' },
    })
    const permissions = await knowledgeStore.listFolderPermissions(spaceId, { includeArchived: true })
    sendJson(ctx.res, 200, { permissions })
  })

  router.post('/admin/api/kb/spaces/:id/folders', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    const rawPath = typeof body['path'] === 'string' ? body['path'] : ''
    const cleanPath = normalizeFolderPrefix(rawPath)
    if (cleanPath === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const created = await knowledgeStore.createFolder(spaceId, cleanPath, me.id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.folder.created', target: spaceId, detail: { spaceId, path: created.path } })
    sendJson(ctx.res, created.created ? 201 : 200, created)
  })

  router.post('/admin/api/kb/spaces/:id/folders/rename', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    if (typeof body['fromPrefix'] !== 'string' || typeof body['toPrefix'] !== 'string') throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix are required')
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : spaceId
    const crossSpace = targetSpaceId !== spaceId
    if (crossSpace && !canManageKbSpaceContent(me, caps, targetSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required for target space')
    }
    const result = await knowledgeStore.renameFolder(
      spaceId,
      body['fromPrefix'],
      body['toPrefix'],
      me.id,
      { ...(crossSpace ? { targetSpaceId } : {}), allowCrossSpaceProfileRewrite: caps.canManageSystem && caps.canManageKbGlobal },
    )
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.folder.renamed', target: spaceId, detail: result })
    if (result.updatedProfileIds.length > 0) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'profile.knowledge_rewritten',
        target: spaceId,
        detail: { sourceSpaceId: spaceId, targetSpaceId: result.targetSpaceId, fromPrefix: result.fromPrefix, toPrefix: result.toPrefix, profileIds: result.updatedProfileIds },
      })
    }
    sendJson(ctx.res, 200, result)
  })

  router.get('/admin/api/kb/spaces/:id/effective-access', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (caps.consoleScope !== 'full' && !caps.managedSpaceIds.includes(spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const userId = ctx.url.searchParams.get('userId') ?? ''
    const person = await store.user(userId)
    if (person === undefined) throw new HttpError(404, 'user_not_found', 'user not found')
    sendJson(ctx.res, 200, await knowledgeStore.effectiveAccess(person, spaceId))
  })

  router.get('/admin/api/kb/spaces/:id/documents', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (!canReadKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const rawSearch = ctx.url.searchParams.get('q') ?? undefined
    if (rawSearch !== undefined && (rawSearch.includes('\0') || rawSearch.length > 1024)) {
      throw new HttpError(400, 'invalid_query', 'search query is invalid or too long')
    }
    const rawPrefix = ctx.url.searchParams.get('prefix') ?? undefined
    if (rawPrefix !== undefined && (rawPrefix.includes('\0') || rawPrefix.length > 512)) {
      throw new HttpError(400, 'invalid_path_prefix', 'prefix is invalid or too long')
    }
    const search = rawSearch !== undefined ? rawSearch.slice(0, 256) : undefined
    const prefix = rawPrefix
    if (ctx.url.searchParams.get('paged') === '1') {
      const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 500)
      const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 1_000_000)
      const baseQuery = { ...(search !== undefined ? { search } : {}), ...(prefix !== undefined ? { prefix } : {}) }
      const [total, docs] = await Promise.all([
        knowledgeStore.countDocuments(spaceId, baseQuery),
        knowledgeStore.listDocuments(spaceId, { ...baseQuery, limit, offset }),
      ])
      sendJson(ctx.res, 200, { items: docs.map(formatDocAdmin), total, hasMore: offset + docs.length < total })
      return
    }
    const docs = await knowledgeStore.listDocuments(spaceId, {
      ...(search !== undefined ? { search } : {}),
      ...(prefix !== undefined ? { prefix } : {}),
    })
    sendJson(ctx.res, 200, docs.map(formatDocAdmin))
  })

  router.post('/admin/api/kb/spaces/:id/documents', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') { ctx.req.resume(); throw new HttpError(403, 'read_only') }
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      ctx.req.resume()
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const relPath = decodeKbHeader(ctx.req.headers['x-kb-rel-path']) ?? ctx.url.searchParams.get('relPath') ?? ''
    normalizeRelPath(relPath)
    await knowledgeStore.assertSpaceWritable(spaceId)
    const title = decodeKbHeader(ctx.req.headers['x-kb-title']) ?? ctx.url.searchParams.get('title') ?? undefined
    const note = decodeKbHeader(ctx.req.headers['x-kb-note']) ?? ctx.url.searchParams.get('note') ?? undefined
    const summary = decodeKbHeader(ctx.req.headers['x-kb-summary']) ?? undefined
    const tags = parseTagsHeader(ctx)
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const batchCommit = ctx.url.searchParams.get('batchCommit')
    const bumpRevision = batchCommit !== '0'
    const staged = await knowledgeStore.stageStreamToTemp(ctx.req, { spaceId, relPath })
    try {
      const { me: latestMe, caps: latestCaps } = await requireConsoleSession(ctx)
      if (!canManageKbSpaceContent(latestMe, latestCaps, spaceId)) {
        throw new HttpError(403, 'kb_forbidden', 'manage permission required')
      }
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
        actorId: latestMe.id,
        bumpRevision,
      })
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: created ? 'kb.document.uploaded' : 'kb.document.updated',
        target: document.id,
        detail: { spaceId, relPath: document.rel_path, version: Number(document.current_version), sizeBytes: staged.sizeBytes },
      })
      sendJson(ctx.res, created ? 201 : 200, formatDocAdmin(document))
    } finally {
      await knowledgeStore.cleanupStagedBlob(staged)
    }
  })

  router.get('/admin/api/kb/documents/:docId', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const docId = ctx.params['docId'] ?? ''
    const found = await knowledgeStore.getDocument(docId)
    if (found === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (!canReadKbSpaceContent(me, caps, found.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to document denied')
    }
    sendJson(ctx.res, 200, {
      ...formatDocAdmin(found.document),
      versions: found.versions.map(v => ({
        version: Number(v.version),
        sha256: v.sha256,
        sizeBytes: Number(v.size_bytes),
        mimeType: v.mime_type,
        changeNote: v.change_note,
        createdBy: v.created_by,
        createdAt: Number(v.created_at),
      })),
    })
  })

  router.patch('/admin/api/kb/documents/:docId', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const docId = ctx.params['docId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const expectedSpaceId = parseOptionalNonEmptyStringBody(body['expectedSpaceId'], 'invalid_kb_space')
    if (expectedSpaceId !== undefined && !canManageKbSpaceContent(me, caps, expectedSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (expectedSpaceId !== undefined && existing.document.space_id !== expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    if (!canManageKbSpaceContent(me, caps, existing.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : existing.document.space_id
    const crossSpace = targetSpaceId !== existing.document.space_id
    if (crossSpace && !canManageKbSpaceContent(me, caps, targetSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required for target space')
    }
    const expectedVersion = parseOptionalSafeIntBody(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parseOptionalSafeIntBody(body['expectedRevision'], 'invalid_expected_revision')
    const { document, moved } = await knowledgeStore.updateDocument({
      docId,
      ...(expectedSpaceId !== undefined ? { expectedSpaceId } : { spaceId: existing.document.space_id }),
      ...(crossSpace ? { targetSpaceId } : {}),
      ...(body['relPath'] !== undefined ? { relPath: body['relPath'] } : {}),
      ...(body['title'] !== undefined ? { title: body['title'] } : {}),
      ...(body['tags'] !== undefined ? { tags: body['tags'] } : {}),
      ...(body['summary'] !== undefined ? { summary: body['summary'] } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      actorId: me.id,
    })
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: moved ? 'kb.document.moved' : 'kb.document.updated',
      target: document.id,
      detail: {
        spaceId: document.space_id,
        ...(crossSpace ? { fromSpaceId: existing.document.space_id } : {}),
        relPath: document.rel_path,
      },
    })
    sendJson(ctx.res, 200, formatDocAdmin(document))
  })

  router.delete('/admin/api/kb/documents/:docId', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const docId = ctx.params['docId'] ?? ''
    const expectedSpaceId = parseExpectedSpaceIdHeader(ctx)
    if (expectedSpaceId !== undefined && !canManageKbSpaceContent(me, caps, expectedSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (expectedSpaceId !== undefined && existing.document.space_id !== expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    if (!canManageKbSpaceContent(me, caps, existing.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const deleted = await knowledgeStore.deleteDocument(
      docId,
      expectedSpaceId !== undefined ? undefined : existing.document.space_id,
      expectedVersion,
      {
        ...(expectedSpaceId !== undefined ? { expectedSpaceId } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    )
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'kb.document.deleted',
      target: deleted.id,
      detail: { spaceId: deleted.space_id, relPath: deleted.rel_path },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/kb/documents/:docId/preview', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const docId = ctx.params['docId'] ?? ''
    const found = await knowledgeStore.getDocument(docId)
    if (found === undefined || found.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (!canReadKbSpaceContent(me, caps, found.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to document denied')
    }
    await serveDocumentPreview(ctx, found.document.sha256, found.document.rel_path)
  })

  router.get('/admin/api/kb/documents/:docId/download', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const docId = ctx.params['docId'] ?? ''
    const found = await knowledgeStore.getDocument(docId)
    if (found === undefined || found.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (!canReadKbSpaceContent(me, caps, found.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to document denied')
    }
    const fileName = found.document.rel_path.split('/').at(-1) ?? found.document.title
    await knowledgeStore.streamBlob(ctx.req, ctx.res, found.document.sha256, {
      contentType: found.document.mime_type || 'application/octet-stream',
      contentDisposition: formatRfc5987Attachment(fileName),
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })

  router.post('/admin/api/kb/documents/:docId/rollback', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const docId = ctx.params['docId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const expectedSpaceId = parseOptionalNonEmptyStringBody(body['expectedSpaceId'], 'invalid_kb_space')
    if (expectedSpaceId !== undefined && !canManageKbSpaceContent(me, caps, expectedSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (expectedSpaceId !== undefined && existing.document.space_id !== expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    if (!canManageKbSpaceContent(me, caps, existing.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const targetVersion = body['version']
    if (typeof targetVersion !== 'number' || !Number.isInteger(targetVersion) || targetVersion < 1) {
      throw new HttpError(400, 'invalid_version', 'version must be a positive integer')
    }
    const expectedVersion = parseOptionalSafeIntBody(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parseOptionalSafeIntBody(body['expectedRevision'], 'invalid_expected_revision')
    const updated = await knowledgeStore.rollbackDocument(
      docId,
      targetVersion,
      expectedVersion,
      me.id,
      expectedSpaceId !== undefined ? undefined : existing.document.space_id,
      {
        ...(expectedSpaceId !== undefined ? { expectedSpaceId } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    )
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'kb.document.rolled_back',
      target: updated.id,
      detail: { spaceId: updated.space_id, relPath: updated.rel_path, targetVersion, newVersion: Number(updated.current_version) },
    })
    sendJson(ctx.res, 200, formatDocAdmin(updated))
  })

  router.get('/admin/api/kb/submissions', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'secadmin') {
      throw new HttpError(403, 'kb_forbidden', 'security administrators cannot access knowledge base submissions')
    }
    const status = ctx.url.searchParams.get('status') ?? undefined
    const spaceId = ctx.url.searchParams.get('spaceId') ?? undefined
    const globalRead = canReadKbContentGlobal(me, caps)
    if (!globalRead && spaceId !== undefined && !caps.managedSpaceIds.includes(spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const submissions = await knowledgeStore.listSubmissions({
      ...(status !== undefined ? { status } : {}),
      ...(spaceId !== undefined ? { spaceId } : {}),
      ...(!globalRead ? { spaceIds: caps.managedSpaceIds } : {}),
    })
    sendJson(ctx.res, 200, { submissions })
  })

  router.get('/admin/api/kb/submissions/:id/preview', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!canReadKbSpaceContent(me, caps, sub.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    await serveDocumentPreview(ctx, sub.sha256, sub.rel_path)
  })

  router.get('/admin/api/kb/submissions/:id/download', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!canReadKbSpaceContent(me, caps, sub.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    const fileName = sub.rel_path.split('/').at(-1) ?? sub.title
    await knowledgeStore.streamBlob(ctx.req, ctx.res, sub.sha256, {
      contentType: sub.mime_type || 'application/octet-stream',
      contentDisposition: formatRfc5987Attachment(fileName),
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })

  router.post('/admin/api/kb/submissions/:id/review', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const submissionId = ctx.params['id'] ?? ''
    const existing = await knowledgeStore.getSubmission(submissionId)
    if (existing === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!canManageKbSpaceContent(me, caps, existing.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    const decision = body['decision'] === 'approve' ? 'approve' : body['decision'] === 'reject' ? 'reject' : undefined
    if (decision === undefined) throw new HttpError(400, 'invalid_review_decision', 'decision must be approve or reject')
    const reviewNote = typeof body['reviewNote'] === 'string' ? body['reviewNote'] : undefined
    const result = await knowledgeStore.reviewSubmission({
      submissionId,
      decision,
      ...(reviewNote !== undefined ? { reviewNote } : {}),
      reviewerId: me.id,
      expectedSpaceId: existing.space_id,
    })
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: decision === 'approve' ? 'kb.submission.approved' : 'kb.submission.rejected',
      target: submissionId,
      detail: { spaceId: result.submission.space_id, relPath: result.submission.rel_path },
    })
    sendJson(ctx.res, 200, {
      id: result.submission.id,
      status: result.submission.status,
      ...(result.document !== undefined ? { document: formatDocAdmin(result.document) } : {}),
    })
  })
}
