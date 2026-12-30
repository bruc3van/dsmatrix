import { randomBytes } from 'node:crypto'
import {
  normalizeKnowledgeLibrary,
  type KnowledgeLibraryEntry,
  type KnowledgeSpaceSummary,
} from '@dsmatrix/protocol'
import { newId } from '../crypto.ts'
import { deleteKbDocumentSearch, upsertKbDocumentSearch, type Param } from '../db.ts'
import { HttpError } from '../http.ts'
import type { User } from '../store.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import {
  assertNoNul,
  emptyManifestHash,
  isUniqueConstraintError,
  lockCreatorSpaces,
  lockSlug,
  lockSpace,
  matchPathPrefix,
  normalizeFolderPrefix,
  normalizeRelPath,
  normalizeSpaceType,
  normalizeSyncPolicy,
  parseTags,
  permRank,
  rowSpaceType,
  validateSpaceSlug,
} from './path-mime.ts'
import type { KnowledgePermissionOps } from './permissions.ts'
import {
  MAX_DOCUMENTS_PER_SPACE,
  type KbDocumentRow,
  type KbFolderRow,
  type KbPermissionRow,
  type KbSpaceAdminView,
  type KbSpaceRow,
  type KnowledgeBaseContext,
} from './types.ts'

export function createKnowledgeSpaceOps(
  base: KnowledgeBaseContext,
  core: KnowledgeCoreHelpers,
  perms: KnowledgePermissionOps,
) {
  const { db, tenantId, store } = base
  const {
    activeProfileKnowledgeMap,
    assertFolderAncestorsNoFileCollision,
    assertNoPathCollision,
    assertSpaceActiveForWrite,
    assertSpaceLimit,
    collectDeptSubtree,
    countActiveSpacesCreatedBy,
    ensureFoldersInTx,
    nextSpaceRevision,
    parseAutoSyncMaxFileBytes,
    parseRetentionDays,
    parseSpaceQuotaBytes,
    recomputeSpaceManifest,
  } = core
  const { requireSpaceAccess } = perms

  async function listSpacesAdmin(includeArchived = true, filterSpaceIds?: ReadonlySet<string>): Promise<KbSpaceAdminView[]> {
    const filterIds = filterSpaceIds === undefined ? undefined : [...filterSpaceIds]
    if (filterIds !== undefined && filterIds.length === 0) return []
    const spaceFilterSql = filterIds === undefined
      ? ''
      : ` AND id IN (${filterIds.map((_, index) => '$' + String(index + 2)).join(', ')})`
    const childFilterSql = filterIds === undefined
      ? ''
      : ` AND space_id IN (${filterIds.map((_, index) => '$' + String(index + 2)).join(', ')})`
    const childParams: Param[] = filterIds === undefined ? [tenantId] : [tenantId, ...filterIds]
    const [spaces, perms, users, departments, profileMap, statsRows, profileBindings] = await Promise.all([
      db.all<KbSpaceRow>(
        includeArchived
          ? `SELECT * FROM kb_spaces WHERE tenant_id = $1${spaceFilterSql} ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END ASC, updated_at DESC, id ASC`
          : `SELECT * FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL${spaceFilterSql} ORDER BY updated_at DESC, id ASC`,
        childParams,
      ),
      db.all<KbPermissionRow>(`SELECT * FROM kb_permissions WHERE tenant_id = $1${childFilterSql}`, childParams),
      store.users(),
      store.departments(),
      activeProfileKnowledgeMap(),
      db.all<{ space_id: string; file_count: number; total_bytes: number }>(
        `SELECT space_id, COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL${childFilterSql} GROUP BY space_id`,
        childParams,
      ),
      store.bindings(),
    ])
    const activeUserIds = new Set<string>()
    const activeUsersByDept = new Map<string, string[]>()
    for (const u of users) {
      if (u.status !== 'active') continue
      activeUserIds.add(u.id)
      if (u.department_id !== null) {
        const list = activeUsersByDept.get(u.department_id) ?? []
        list.push(u.id)
        activeUsersByDept.set(u.department_id, list)
      }
    }
    const childrenByParent = new Map<string, string[]>()
    for (const dep of departments) {
      if (dep.parent_id !== null) {
        const list = childrenByParent.get(dep.parent_id) ?? []
        list.push(dep.id)
        childrenByParent.set(dep.parent_id, list)
      }
    }
    const descendantsCache = new Map<string, string[]>()
    const descendants = (rootId: string): string[] => {
      const cached = descendantsCache.get(rootId)
      if (cached !== undefined) return cached
      const seen = new Set<string>([rootId])
      const stack = [rootId]
      while (stack.length > 0) {
        const id = stack.pop()
        if (id === undefined) continue
        for (const child of childrenByParent.get(id) ?? []) {
          if (!seen.has(child)) {
            seen.add(child)
            stack.push(child)
          }
        }
      }
      const list = [...seen]
      descendantsCache.set(rootId, list)
      return list
    }
    const addDeptMembers = (deptId: string, reached: Set<string>): void => {
      for (const id of descendants(deptId)) {
        const members = activeUsersByDept.get(id)
        if (members === undefined) continue
        for (const uid of members) reached.add(uid)
      }
    }
    const bindingsByProfile = new Map<string, typeof profileBindings>()
    for (const binding of profileBindings) {
      const list = bindingsByProfile.get(binding.profile_id) ?? []
      list.push(binding)
      bindingsByProfile.set(binding.profile_id, list)
    }
    const statsBySpace = new Map(statsRows.map(r => [r.space_id, { count: Number(r.file_count), bytes: Number(r.total_bytes) }]))
    const permsBySpace = new Map<string, KbPermissionRow[]>()
    for (const perm of perms) {
      const list = permsBySpace.get(perm.space_id) ?? []
      list.push(perm)
      permsBySpace.set(perm.space_id, list)
    }
    return spaces.map((space) => {
      const stats = statsBySpace.get(space.id) ?? { count: 0, bytes: 0 }
      const spacePerms = permsBySpace.get(space.id) ?? []
      const spaceType = rowSpaceType(space)
      const profileEntries = spaceType === 'project' ? [] : (profileMap.get(space.id) ?? [])
      const profileIds = profileEntries.map(p => p.id)
      const reached = new Set<string>()
      let allTenant = false
      for (const perm of spacePerms) {
        if (perm.target_type === 'tenant') { allTenant = true; break }
        if (perm.target_type === 'user') {
          if (activeUserIds.has(perm.target_id)) reached.add(perm.target_id)
        } else if (perm.target_type === 'department') {
          addDeptMembers(perm.target_id, reached)
        }
      }
      if (!allTenant && profileIds.length > 0) {
        outer: for (const profileId of profileIds) {
          for (const binding of bindingsByProfile.get(profileId) ?? []) {
            if (binding.target_type === 'tenant') { allTenant = true; break outer }
            if (binding.target_type === 'user') {
              if (activeUserIds.has(binding.target_id)) reached.add(binding.target_id)
            } else if (binding.target_type === 'department') {
              addDeptMembers(binding.target_id, reached)
            }
          }
        }
      }
      return {
        id: space.id,
        slug: space.slug,
        name: space.name,
        description: space.description,
        spaceType: rowSpaceType(space),
        syncPolicy: space.sync_policy,
        allowContributions: Number(space.allow_contributions) !== 0,
        quotaBytes: space.quota_bytes === null || space.quota_bytes === undefined ? null : Number(space.quota_bytes),
        retentionDays: space.retention_days === null || space.retention_days === undefined ? null : Number(space.retention_days),
        autoSyncMaxFileBytes: space.auto_sync_max_file_bytes === null || space.auto_sync_max_file_bytes === undefined ? null : Number(space.auto_sync_max_file_bytes),
        manifestRevision: Number(space.manifest_revision),
        manifestHash: space.manifest_hash,
        fileCount: stats.count,
        logicalBytes: stats.bytes,
        reachCount: allTenant ? activeUserIds.size : reached.size,
        profileIds,
        createdBy: space.created_by,
        createdAt: Number(space.created_at),
        updatedAt: Number(space.updated_at),
        archivedAt: space.archived_at === null ? null : Number(space.archived_at),
      }
    })
  }

  async function listFoldersBySpace(spaceIds: readonly string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>()
    if (spaceIds.length === 0) return out
    const sets = new Map<string, Set<string>>()
    const addFolderWithAncestors = (spaceId: string, rawFolder: string): void => {
      const parts = normalizeFolderPrefix(rawFolder).split('/').filter(Boolean)
      if (parts.length === 0) return
      let folderSet = sets.get(spaceId)
      if (folderSet === undefined) {
        folderSet = new Set<string>()
        sets.set(spaceId, folderSet)
      }
      let acc = ''
      for (const seg of parts) {
        acc = acc === '' ? seg : acc + '/' + seg
        folderSet.add(acc)
      }
    }
    const BATCH_SIZE = 500
    for (let offset = 0; offset < spaceIds.length; offset += BATCH_SIZE) {
      const slice = spaceIds.slice(offset, offset + BATCH_SIZE)
      const placeholders = slice.map((_, index) => '$' + String(index + 2)).join(', ')
      const [docRows, explicitRows] = await Promise.all([
        db.all<{ space_id: string; rel_path: string }>(
          `SELECT DISTINCT space_id, rel_path FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND space_id IN (${placeholders})`,
          [tenantId, ...slice],
        ),
        db.all<{ space_id: string; path: string }>(
          `SELECT space_id, path FROM kb_folders WHERE tenant_id = $1 AND deleted_at IS NULL AND space_id IN (${placeholders})`,
          [tenantId, ...slice],
        ),
      ])
      for (const row of docRows) {
        const parts = row.rel_path.split('/')
        if (parts.length > 1) addFolderWithAncestors(row.space_id, parts.slice(0, -1).join('/'))
      }
      for (const row of explicitRows) {
        addFolderWithAncestors(row.space_id, row.path)
      }
    }
    for (const [spaceId, folderSet] of sets) {
      out.set(spaceId, [...folderSet].sort())
    }
    return out
  }

  async function createSpace(
    input: {
      slug: unknown
      name: unknown
      description?: unknown
      spaceType?: unknown
      syncPolicy?: unknown
      allowContributions?: unknown
      quotaBytes?: unknown
      retentionDays?: unknown
      autoSyncMaxFileBytes?: unknown
    },
    actorId: string,
    options?: {
      autoGrantManagerUserId?: string
      maxSpacesForCreator?: number
      initialMembers?: ReadonlyArray<{ userId: unknown; permission: unknown }>
      actor?: User
      allowCrossDept?: boolean
    },
  ): Promise<KbSpaceRow> {
    const slug = validateSpaceSlug(input.slug)
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    assertNoNul(name, 'invalid_kb_name')
    if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_kb_name', 'space name must be 1..120 chars')
    const rawDescription = typeof input.description === 'string' ? input.description.trim() : ''
    assertNoNul(rawDescription, 'invalid_kb_description')
    const description = rawDescription !== '' ? rawDescription.slice(0, 500) : null
    const spaceType = normalizeSpaceType(input.spaceType)
    const syncPolicy = normalizeSyncPolicy(input.syncPolicy, 'auto')
    if (input.allowContributions !== undefined && typeof input.allowContributions !== 'boolean') {
      throw new HttpError(400, 'invalid_kb_allow_contributions', 'allowContributions must be a boolean')
    }
    const allowContributions = input.allowContributions === false ? 0 : 1
    const quotaBytes = input.quotaBytes === undefined ? null : parseSpaceQuotaBytes(input.quotaBytes)
    const retentionDays = input.retentionDays === undefined ? null : parseRetentionDays(input.retentionDays)
    const autoSyncMaxFileBytes = input.autoSyncMaxFileBytes === undefined ? null : parseAutoSyncMaxFileBytes(input.autoSyncMaxFileBytes)
    const normalizedInitialMembers = new Map<string, 'read' | 'maintain'>()
    if (options?.initialMembers !== undefined) {
      if (options.initialMembers.length > 200) {
        throw new HttpError(400, 'invalid_kb_permission', 'initialMembers cannot exceed 200 entries')
      }
      for (const entry of options.initialMembers) {
        const userId = typeof entry.userId === 'string' ? entry.userId.trim() : ''
        if (userId === '') throw new HttpError(400, 'invalid_kb_permission', 'member userId is required')
        if (entry.permission === 'manage') {
          throw new HttpError(403, 'kb_manage_delegation_forbidden', 'only security administrators can assign space managers')
        }
        if (entry.permission !== 'read' && entry.permission !== 'maintain') {
          throw new HttpError(400, 'invalid_kb_permission', 'member permission must be read or maintain')
        }
        if (userId === options.autoGrantManagerUserId) continue
        const existingPerm = normalizedInitialMembers.get(userId)
        if (existingPerm === undefined || permRank(entry.permission) > permRank(existingPerm)) {
          normalizedInitialMembers.set(userId, entry.permission)
        }
      }
    }
    const id = 'kbs_' + randomBytes(8).toString('base64url')
    const now = Date.now()
    const hash = emptyManifestHash()
    let created: KbSpaceRow
    try {
      created = await db.transaction(async (tx) => {
        if (options?.autoGrantManagerUserId !== undefined) {
          await lockCreatorSpaces(tx, tenantId, options.autoGrantManagerUserId)
        }
        await lockSlug(tx, tenantId, slug)
        await assertSpaceLimit(tx)
        if (options?.autoGrantManagerUserId !== undefined && options.maxSpacesForCreator !== undefined && options.maxSpacesForCreator > 0) {
          const currentCreated = await countActiveSpacesCreatedBy(options.autoGrantManagerUserId, tx)
          if (currentCreated >= options.maxSpacesForCreator) {
            throw new HttpError(409, 'kb_creator_space_limit', `maximum of ${options.maxSpacesForCreator} active self-created knowledge spaces reached`)
          }
        }
        const dup = await tx.get<{ id: string }>(
          "SELECT id FROM kb_spaces WHERE tenant_id = $1 AND slug = $2 AND archive_key = 'active'",
          [tenantId, slug],
        )
        if (dup !== undefined) throw new HttpError(409, 'kb_slug_exists', `space slug "${slug}" already exists`)
        const initialMemberIds = [...normalizedInitialMembers.keys()]
        if (initialMemberIds.length > 0) {
          const placeholders = initialMemberIds.map((_, i) => '$' + String(i + 2)).join(', ')
          const foundUsers = await tx.all<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }>(
            `SELECT id, department_id, status, role, account_kind FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
            [tenantId, ...initialMemberIds],
          )
          const foundById = new Map(foundUsers.map(u => [u.id, u]))
          for (const uid of initialMemberIds) {
            const target = foundById.get(uid)
            if (target === undefined) throw new HttpError(404, 'user_not_found', `user "${uid}" not found`)
            if (target.status !== 'active' || target.account_kind !== 'human' || target.role === 'secadmin') {
              throw new HttpError(400, 'invalid_kb_member', `user "${uid}" cannot be added as a project space member`)
            }
          }
          if (options?.allowCrossDept === false) {
            const actorDeptId = options.actor?.department_id ?? null
            if (actorDeptId === null) {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'space creator must belong to a department to add members when cross-department sharing is disabled')
            }
            const allowedDepts = await collectDeptSubtree(tx, actorDeptId)
            for (const uid of initialMemberIds) {
              const target = foundById.get(uid)
              if (target?.department_id === null || target?.department_id === undefined || !allowedDepts.has(target.department_id)) {
                throw new HttpError(403, 'kb_cross_dept_forbidden', 'cannot grant permission to users outside your department')
              }
            }
          }
        }
        await tx.run(
          `INSERT INTO kb_spaces (id, tenant_id, slug, name, description, space_type, sync_policy, allow_contributions, quota_bytes, retention_days, auto_sync_max_file_bytes, manifest_revision, manifest_hash, created_by, created_at, updated_at, archived_at, archive_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, $12, $13, $14, $14, NULL, 'active')`,
          [id, tenantId, slug, name, description, spaceType, syncPolicy, allowContributions, quotaBytes, retentionDays, autoSyncMaxFileBytes, hash, actorId, now],
        )
        if (options?.autoGrantManagerUserId !== undefined) {
          await tx.run(
            "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, 'user', $4, 'manage', '', '', $5, $6)",
            [newId('kbp'), tenantId, id, options.autoGrantManagerUserId, actorId, now],
          )
        }
        for (const [uid, perm] of normalizedInitialMembers.entries()) {
          await tx.run(
            "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, 'user', $4, $5, '', '', $6, $7)",
            [newId('kbp'), tenantId, id, uid, perm, actorId, now],
          )
        }
        await store.bumpConfigAndKbRevision(tx)
        const row = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, id])
        if (row === undefined) throw new Error('failed to load created space')
        return row
      }, { isolation: 'read_committed' })
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new HttpError(409, 'kb_slug_exists', `space slug "${slug}" already exists`)
      throw error
    }
    store.invalidateCache()
    return created
  }

  async function updateSpace(
    spaceId: string,
    patch: { name?: unknown; description?: unknown; syncPolicy?: unknown; allowContributions?: unknown; quotaBytes?: unknown; retentionDays?: unknown; autoSyncMaxFileBytes?: unknown },
    options?: { requireActive?: boolean },
  ): Promise<KbSpaceRow> {
    const updated = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      const existing = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (existing === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      if (options?.requireActive === true && existing.archived_at !== null) {
        throw new HttpError(409, 'kb_space_archived', 'knowledge space is archived')
      }
      const name = patch.name === undefined ? existing.name : (typeof patch.name === 'string' ? patch.name.trim() : '')
      assertNoNul(name, 'invalid_kb_name')
      if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_kb_name', 'space name must be 1..120 chars')
      let description: string | null = existing.description
      if (patch.description !== undefined) {
        const rawDescription = typeof patch.description === 'string' ? patch.description.trim() : ''
        assertNoNul(rawDescription, 'invalid_kb_description')
        description = rawDescription !== '' ? rawDescription.slice(0, 500) : null
      }
      const syncPolicy = patch.syncPolicy === undefined
        ? existing.sync_policy
        : normalizeSyncPolicy(patch.syncPolicy)
      let allowContributions = Number(existing.allow_contributions)
      if (patch.allowContributions !== undefined) {
        if (typeof patch.allowContributions !== 'boolean') {
          throw new HttpError(400, 'invalid_kb_update', 'allowContributions must be a boolean')
        }
        allowContributions = patch.allowContributions ? 1 : 0
      }
      const quotaBytes = patch.quotaBytes === undefined
        ? (existing.quota_bytes === null || existing.quota_bytes === undefined ? null : Number(existing.quota_bytes))
        : parseSpaceQuotaBytes(patch.quotaBytes)
      const retentionDays = patch.retentionDays === undefined
        ? (existing.retention_days === null || existing.retention_days === undefined ? null : Number(existing.retention_days))
        : parseRetentionDays(patch.retentionDays)
      const autoSyncMaxFileBytes = patch.autoSyncMaxFileBytes === undefined
        ? (existing.auto_sync_max_file_bytes === null || existing.auto_sync_max_file_bytes === undefined ? null : Number(existing.auto_sync_max_file_bytes))
        : parseAutoSyncMaxFileBytes(patch.autoSyncMaxFileBytes)
      await tx.run(
        'UPDATE kb_spaces SET name = $1, description = $2, sync_policy = $3, allow_contributions = $4, quota_bytes = $5, retention_days = $6, auto_sync_max_file_bytes = $7, updated_at = $8 WHERE tenant_id = $9 AND id = $10',
        [name, description, syncPolicy, allowContributions, quotaBytes, retentionDays, autoSyncMaxFileBytes, Date.now(), tenantId, spaceId],
      )
      if (existing.sync_policy === 'optional' && syncPolicy === 'auto') {
        await tx.run('DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId])
      }
      await store.bumpConfigAndKbRevision(tx)
      const row = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (row === undefined) throw new Error('failed to load updated space')
      return row
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return updated
  }

  async function archiveSpace(spaceId: string, options?: { requireActive?: boolean }): Promise<KbSpaceRow> {
    const archived = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      const existing = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (existing === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      const profileMap = await activeProfileKnowledgeMap(tx)
      const usedBy = (profileMap.get(spaceId) ?? []).map(({ id, name }) => ({ id, name }))
      if (usedBy.length > 0) {
        throw new HttpError(409, 'kb_space_in_use', 'knowledge space is referenced by active profile(s)', { profiles: usedBy })
      }
      if (existing.archived_at !== null) {
        if (options?.requireActive === true) {
          throw new HttpError(409, 'kb_space_archived', 'knowledge space is already archived')
        }
        return existing
      }
      const now = Date.now()
      await tx.run(
        'UPDATE kb_spaces SET archived_at = $1, archive_key = id, updated_at = $1 WHERE tenant_id = $2 AND id = $3',
        [now, tenantId, spaceId],
      )
      await tx.run('DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId])
      await store.bumpConfigAndKbRevision(tx)
      return { ...existing, archived_at: now, archive_key: spaceId, updated_at: now }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return archived
  }

  async function restoreSpace(spaceId: string): Promise<KbSpaceRow> {
    let restored: KbSpaceRow
    try {
      restored = await db.transaction(async (tx) => {
        await lockSpace(tx, tenantId, spaceId)
        const existing = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
        if (existing === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
        if (existing.archived_at === null) return existing
        await lockSlug(tx, tenantId, existing.slug)
        await assertSpaceLimit(tx)
        const dup = await tx.get<{ id: string }>(
          "SELECT id FROM kb_spaces WHERE tenant_id = $1 AND slug = $2 AND archive_key = 'active' AND id <> $3",
          [tenantId, existing.slug, spaceId],
        )
        if (dup !== undefined) throw new HttpError(409, 'kb_slug_exists', `active space with slug "${existing.slug}" already exists`)
        await tx.run(
          "UPDATE kb_spaces SET archived_at = NULL, archive_key = 'active', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
          [Date.now(), tenantId, spaceId],
        )
        await store.bumpConfigAndKbRevision(tx)
        const row = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
        if (row === undefined) throw new Error('failed to load restored space')
        return row
      }, { isolation: 'read_committed' })
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new HttpError(409, 'kb_slug_exists', 'active space with this slug already exists')
      throw error
    }
    store.invalidateCache()
    return restored
  }

  async function createFolder(spaceId: string, rawPath: string, actorId: string): Promise<{ path: string; created: boolean }> {
    const clean = normalizeFolderPrefix(rawPath)
    if (clean === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      await assertSpaceActiveForWrite(tx, spaceId)
      await assertFolderAncestorsNoFileCollision(tx, spaceId, clean)
      const already = await tx.get<{ id: string; path: string }>(
        'SELECT id, path FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND path_lower = $3 AND deleted_at IS NULL',
        [tenantId, spaceId, clean.toLowerCase()],
      )
      const nextRev = already === undefined ? await nextSpaceRevision(tx, spaceId) : undefined
      await ensureFoldersInTx(tx, spaceId, clean, actorId, now, nextRev ?? 1)
      if (already === undefined) {
        await recomputeSpaceManifest(tx, spaceId, now, nextRev)
        await store.bumpConfigAndKbRevision(tx)
      }
      return { path: already?.path ?? clean, created: already === undefined }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  async function deleteFolder(
    spaceId: string,
    rawPath: string,
    options?: { recursive?: boolean },
  ): Promise<{ path: string; deletedDocuments: number; deletedFolders: number; removedPermissions: number }> {
    const clean = normalizeFolderPrefix(rawPath)
    if (clean === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const cleanLower = clean.toLowerCase()
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      await assertSpaceActiveForWrite(tx, spaceId)
      const [docs, folders] = await Promise.all([
        tx.all<KbDocumentRow>(
          'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
        tx.all<KbFolderRow>(
          'SELECT * FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
      ])
      if (docs.some(doc => doc.rel_path_lower === cleanLower)) {
        throw new HttpError(404, 'kb_folder_not_found', 'folder not found')
      }
      const matchedDocs = docs.filter(doc => doc.rel_path_lower.startsWith(cleanLower + '/'))
      const matchedFolders = folders.filter(folder => matchPathPrefix(folder.path_lower, cleanLower))
      if (matchedDocs.length === 0 && matchedFolders.length === 0) {
        throw new HttpError(404, 'kb_folder_not_found', 'folder not found')
      }
      if (matchedDocs.length > 0 && options?.recursive !== true) {
        throw new HttpError(409, 'kb_folder_not_empty', `folder still contains ${matchedDocs.length} document(s)`)
      }
      const nextRev = await nextSpaceRevision(tx, spaceId)
      for (const doc of matchedDocs) {
        await tx.run(
          'UPDATE kb_documents SET deleted_at = $1, deleted_flag_key = $2, updated_at = $1, change_revision = $3, doc_revision = doc_revision + 1 WHERE tenant_id = $4 AND id = $5',
          [now, doc.id, nextRev, tenantId, doc.id],
        )
        await deleteKbDocumentSearch(tx, tenantId, doc.id)
      }
      for (const folder of matchedFolders) {
        await tx.run(
          'UPDATE kb_folders SET deleted_at = $1, change_revision = $2, updated_at = $1 WHERE tenant_id = $3 AND id = $4',
          [now, nextRev, tenantId, folder.id],
        )
      }
      const perms = await tx.all<KbPermissionRow>(
        "SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower <> ''",
        [tenantId, spaceId],
      )
      const removedPerms = perms.filter(rule => matchPathPrefix(rule.path_prefix_lower ?? '', cleanLower))
      for (const rule of removedPerms) {
        await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
      }
      await recomputeSpaceManifest(tx, spaceId, now, nextRev)
      await store.bumpConfigAndKbRevision(tx)
      return {
        path: clean,
        deletedDocuments: matchedDocs.length,
        deletedFolders: matchedFolders.length,
        removedPermissions: removedPerms.length,
      }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  async function renameFolder(
    spaceId: string,
    fromRaw: string,
    toRaw: string,
    actorId: string,
    options?: { targetSpaceId?: string; allowCrossSpaceProfileRewrite?: boolean },
  ): Promise<{ fromPrefix: string; toPrefix: string; targetSpaceId: string; movedDocuments: number; updatedRules: number; updatedProfiles: number; updatedProfileIds: string[] }> {
    const fromPrefix = normalizeFolderPrefix(fromRaw)
    const toPrefix = normalizeFolderPrefix(toRaw)
    const destSpaceId = options?.targetSpaceId !== undefined && options.targetSpaceId.trim() !== ''
      ? options.targetSpaceId.trim()
      : spaceId
    const crossSpace = destSpaceId !== spaceId
    if (fromPrefix === '' || toPrefix === '') {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix must be non-empty prefixes')
    }
    if (!crossSpace && fromPrefix.toLowerCase() === toPrefix.toLowerCase()) {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix must be different non-empty prefixes')
    }
    if (!crossSpace && matchPathPrefix(toPrefix.toLowerCase(), fromPrefix.toLowerCase())) {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'cannot move a folder into itself')
    }
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      const lockIds = crossSpace ? [spaceId, destSpaceId].sort() : [spaceId]
      for (const sid of lockIds) {
        await lockSpace(tx, tenantId, sid)
      }
      await assertSpaceActiveForWrite(tx, spaceId)
      const destSpace = crossSpace ? await assertSpaceActiveForWrite(tx, destSpaceId) : undefined
      const [docs, folders] = await Promise.all([
        tx.all<KbDocumentRow>(
          'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
        tx.all<KbFolderRow>(
          'SELECT * FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
      ])
      const fromLower = fromPrefix.toLowerCase()
      if (docs.some(doc => doc.rel_path_lower === fromLower)) {
        throw new HttpError(404, 'kb_folder_not_found', 'source folder not found')
      }
      const sourceDocs = docs
        .filter(doc => doc.rel_path_lower.startsWith(fromLower + '/'))
        .sort((a, b) => a.rel_path_lower.length - b.rel_path_lower.length || a.rel_path_lower.localeCompare(b.rel_path_lower))
      const sourceFolders = folders.filter(folder => matchPathPrefix(folder.path_lower, fromLower))
      if (sourceDocs.length === 0 && sourceFolders.length === 0) throw new HttpError(404, 'kb_folder_not_found', 'source folder not found')
      const sourceDocIdSet = new Set(sourceDocs.map(doc => doc.id))
      const destinationLower = toPrefix.toLowerCase()
      if (crossSpace) {
        const [destDocs, destFolders] = await Promise.all([
          tx.all<KbDocumentRow>(
            'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
            [tenantId, destSpaceId],
          ),
          tx.all<KbFolderRow>(
            'SELECT * FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
            [tenantId, destSpaceId],
          ),
        ])
        if (destDocs.length + sourceDocs.length > MAX_DOCUMENTS_PER_SPACE) {
          throw new HttpError(400, 'kb_space_doc_limit', `knowledge space reached maximum document limit (${String(MAX_DOCUMENTS_PER_SPACE)})`)
        }
        if (destSpace !== undefined && destSpace.quota_bytes !== null && destSpace.quota_bytes !== undefined) {
          const destUsedBytes = destDocs.reduce((sum, doc) => sum + Number(doc.size_bytes), 0)
          const movingBytes = sourceDocs.reduce((sum, doc) => sum + Number(doc.size_bytes), 0)
          if (destUsedBytes + movingBytes > Number(destSpace.quota_bytes)) {
            throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
          }
        }
        await assertFolderAncestorsNoFileCollision(tx, destSpaceId, toPrefix)
        if (destDocs.some(doc => doc.rel_path_lower === destinationLower || doc.rel_path_lower.startsWith(destinationLower + '/'))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder conflicts with existing documents')
        }
        if (destFolders.some(folder => folder.path_lower === destinationLower || folder.path_lower.startsWith(destinationLower + '/'))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder already exists')
        }
      } else {
        await assertFolderAncestorsNoFileCollision(tx, spaceId, toPrefix, sourceDocIdSet)
        if (docs.some(doc => !sourceDocs.includes(doc) && (doc.rel_path_lower === destinationLower || doc.rel_path_lower.startsWith(destinationLower + '/')))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder conflicts with existing documents')
        }
        if (folders.some(folder => !sourceFolders.includes(folder) && (folder.path_lower === destinationLower || folder.path_lower.startsWith(destinationLower + '/')))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder already exists')
        }
      }
      const sourceNextRev = await nextSpaceRevision(tx, spaceId)
      const destNextRev = crossSpace ? await nextSpaceRevision(tx, destSpaceId) : sourceNextRev
      const renamePath = (path: string): string => path.slice(fromPrefix.length) === '' ? toPrefix : toPrefix + path.slice(fromPrefix.length)
      // Soft-delete source folders before moving documents so same-space upward moves do not collide with old folder rows.
      for (const folder of sourceFolders) {
        await tx.run(
          'UPDATE kb_folders SET deleted_at = $1, change_revision = $2, updated_at = $1 WHERE tenant_id = $3 AND id = $4',
          [now, sourceNextRev, tenantId, folder.id],
        )
      }
      for (const doc of sourceDocs) {
        const nextPath = normalizeRelPath(renamePath(doc.rel_path)).relPath
        const nextLower = nextPath.toLowerCase()
        await assertNoPathCollision(tx, destSpaceId, nextLower, crossSpace ? undefined : sourceDocIdSet)
        await tx.run(
          'UPDATE kb_documents SET space_id = $1, rel_path = $2, rel_path_lower = $3, updated_at = $4, change_revision = $5, doc_revision = doc_revision + 1 WHERE tenant_id = $6 AND id = $7',
          [destSpaceId, nextPath, nextLower, now, destNextRev, tenantId, doc.id],
        )
        const prevSearch = await tx.get<{ body_text: string; indexed_sha256: string }>(
          'SELECT body_text, indexed_sha256 FROM kb_document_search WHERE tenant_id = $1 AND document_id = $2',
          [tenantId, doc.id],
        )
        await upsertKbDocumentSearch(tx, {
          tenantId,
          documentId: doc.id,
          spaceId: destSpaceId,
          relPath: nextPath,
          title: doc.title,
          tagsText: parseTags(doc.tags).join(' '),
          summaryText: doc.summary ?? '',
          bodyText: prevSearch?.body_text ?? '',
          indexedSha256: prevSearch?.indexed_sha256 ?? '',
          updatedAt: now,
        })
      }
      if (sourceFolders.length > 0) {
        for (const folder of sourceFolders) {
          await ensureFoldersInTx(tx, destSpaceId, renamePath(folder.path), actorId, now, destNextRev)
        }
      } else {
        await ensureFoldersInTx(tx, destSpaceId, toPrefix, actorId, now, destNextRev)
      }
      const permissions = await tx.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId])
      const movedRules = permissions.filter(rule => matchPathPrefix(rule.path_prefix_lower ?? '', fromLower))
      if (crossSpace) {
        for (const rule of movedRules) {
          await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
        }
      } else {
        const untouchedRules = permissions.filter(rule => !movedRules.includes(rule))
        const merged = new Map<string, { row: KbPermissionRow; pathPrefix: string }>()
        for (const rule of [...untouchedRules, ...movedRules]) {
          const pathPrefix = movedRules.includes(rule)
            ? (rule.path_prefix_lower === fromLower ? toPrefix : toPrefix + rule.path_prefix.slice(fromPrefix.length))
            : (rule.path_prefix ?? '')
          const key = pathPrefix.toLowerCase() + ':' + rule.target_type + ':' + rule.target_id
          const existing = merged.get(key)
          if (existing === undefined || permRank(rule.permission) > permRank(existing.row.permission)) merged.set(key, { row: rule, pathPrefix })
        }
        const keptIds = new Set([...merged.values()].map(item => item.row.id))
        for (const rule of permissions) {
          if (!keptIds.has(rule.id)) {
            await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
          }
        }
        const orderedMerged = [...merged.values()].sort(
          (a, b) => (a.row.path_prefix_lower ?? '').length - (b.row.path_prefix_lower ?? '').length
            || (a.row.path_prefix_lower ?? '').localeCompare(b.row.path_prefix_lower ?? ''),
        )
        for (const item of orderedMerged) {
          const nextLower = item.pathPrefix.toLowerCase()
          if (item.row.path_prefix === item.pathPrefix && item.row.path_prefix_lower === nextLower) continue
          await tx.run(
            'UPDATE kb_permissions SET permission = $1, path_prefix = $2, path_prefix_lower = $3 WHERE tenant_id = $4 AND id = $5',
            [item.row.permission, item.pathPrefix, nextLower, tenantId, item.row.id],
          )
        }
      }
      const profiles = await tx.all<{ id: string; current_version: number; spec: string }>(
        `SELECT p.id, p.current_version, v.spec FROM profiles p
         JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version
         WHERE p.tenant_id = $1 AND p.archived_at IS NULL`, [tenantId],
      )
      const updatedProfileIds: string[] = []
      const destIsProject = destSpace !== undefined && rowSpaceType(destSpace) === 'project'
      const allowCrossSpaceProfileRewrite = options?.allowCrossSpaceProfileRewrite !== false
      for (const profile of profiles.sort((a, b) => a.id.localeCompare(b.id))) {
        let spec: Record<string, unknown>
        try { spec = JSON.parse(profile.spec) as Record<string, unknown> } catch { continue }
        const entries = spec['knowledgeLibrary']
        if (!Array.isArray(entries)) continue
        let changed = false
        const mappedEntries: KnowledgeLibraryEntry[] = []
        for (const entry of entries) {
          if (typeof entry === 'string') {
            mappedEntries.push(entry)
            continue
          }
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
          const ref = entry as Record<string, unknown>
          const entrySpaceId = typeof ref['spaceId'] === 'string' ? ref['spaceId'] : ''
          const rawPrefix = typeof ref['pathPrefix'] === 'string' ? ref['pathPrefix'] : ''
          if (entrySpaceId === '') continue
          if (entrySpaceId !== spaceId || typeof ref['pathPrefix'] !== 'string') {
            mappedEntries.push(rawPrefix === '' ? entrySpaceId : { spaceId: entrySpaceId, pathPrefix: rawPrefix })
            continue
          }
          const prefix = normalizeFolderPrefix(rawPrefix)
          if (!matchPathPrefix(prefix.toLowerCase(), fromLower)) {
            mappedEntries.push(prefix === '' ? entrySpaceId : { spaceId: entrySpaceId, pathPrefix: prefix })
            continue
          }
          if (crossSpace && !allowCrossSpaceProfileRewrite) {
            throw new HttpError(
              403,
              'kb_folder_profile_rewrite_forbidden',
              'folder is linked to active profiles and requires a full administrator to move across spaces',
            )
          }
          if (crossSpace && destIsProject) {
            throw new HttpError(
              400,
              'kb_project_space_profile_forbidden',
              'cannot move a folder linked to active profiles into a project knowledge space',
            )
          }
          changed = true
          mappedEntries.push({ spaceId: destSpaceId, pathPrefix: toPrefix + prefix.slice(fromPrefix.length) })
        }
        if (!changed) continue
        const normalizedEntries = normalizeKnowledgeLibrary(mappedEntries)
        const version = Number(profile.current_version) + 1
        const updated = await tx.run('UPDATE profiles SET current_version = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND current_version = $5', [version, now, tenantId, profile.id, profile.current_version])
        if (updated !== 1) throw new HttpError(409, 'profile_conflict', 'profile changed while knowledge folder was being renamed')
        await tx.run('INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [tenantId, profile.id, version, JSON.stringify({ ...spec, knowledgeLibrary: normalizedEntries }), crossSpace ? 'knowledge folder moved across spaces' : 'knowledge folder renamed', actorId, now])
        updatedProfileIds.push(profile.id)
      }
      await recomputeSpaceManifest(tx, spaceId, now, sourceNextRev)
      if (crossSpace) {
        await tx.run(
          'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
          [sourceNextRev, tenantId, spaceId],
        )
        await recomputeSpaceManifest(tx, destSpaceId, now, destNextRev)
      }
      await store.bumpConfigAndKbRevision(tx)
      return {
        fromPrefix,
        toPrefix,
        targetSpaceId: destSpaceId,
        movedDocuments: sourceDocs.length,
        updatedRules: movedRules.length,
        updatedProfiles: updatedProfileIds.length,
        updatedProfileIds,
      }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  async function setSubscription(person: User, spaceId: string, subscribed: boolean): Promise<KnowledgeSpaceSummary> {
    const access = await requireSpaceAccess(person, spaceId, 'read')
    if (subscribed) {
      if (access.effectiveSyncMode === 'optional') {
        await db.run(
          'INSERT INTO kb_subscriptions (tenant_id, user_id, space_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, user_id, space_id) DO NOTHING',
          [tenantId, person.id, spaceId, Date.now()],
        )
      }
    } else {
      await db.run(
        'DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND space_id = $3',
        [tenantId, person.id, spaceId],
      )
    }
    await store.bumpConfigAndKbRevision()
    return requireSpaceAccess(person, spaceId, 'read')
  }

  return {
    listSpacesAdmin,
    listFoldersBySpace,
    createSpace,
    updateSpace,
    archiveSpace,
    restoreSpace,
    createFolder,
    deleteFolder,
    renameFolder,
    setSubscription,
  }
}

export type KnowledgeSpaceOps = ReturnType<typeof createKnowledgeSpaceOps>
