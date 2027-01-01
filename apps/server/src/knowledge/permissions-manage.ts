import type { KbSpaceType, KnowledgeLibraryEntry } from '@dsmatrix/protocol'
import { newId } from '../crypto.ts'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import type { User } from '../store.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import { lockSpace, normalizeFolderPrefix, permRank, rowSpaceType } from './path-mime.ts'
import type {
  KbAccessPermission,
  KbFolderPermissionView,
  KbPermissionInput,
  KbPermissionRow,
  KbSpaceMemberView,
  KbSpaceRow,
  KnowledgeBaseContext,
} from './types.ts'

export function createKnowledgePermissionManageOps(base: KnowledgeBaseContext, core: KnowledgeCoreHelpers) {
  const { db, tenantId, store } = base
  const {
    assertFolderAncestorsNoFileCollision,
    assertSpaceActiveForWrite,
    collectDeptSubtree,
    ensureFoldersInTx,
    getSpaceRow,
    nextSpaceRevision,
    pruneUnauthorizedSubscriptions,
    recomputeSpaceManifest,
  } = core

  async function listPermissions(spaceId: string): Promise<KbPermissionRow[]> {
    return db.all<KbPermissionRow>(
      `SELECT p.*, u.account_kind AS target_account_kind
       FROM kb_permissions p
       LEFT JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.target_id AND p.target_type = 'user'
       WHERE p.tenant_id = $1 AND p.space_id = $2
       ORDER BY p.target_type ASC, p.target_id ASC`,
      [tenantId, spaceId],
    )
  }

  async function resolveSpaceMemberRoles(
    conn: Db,
    space: KbSpaceRow,
    rootPerms: readonly KbPermissionRow[],
  ): Promise<Map<string, KbAccessPermission>> {
    const [allUsers, allDepts] = await Promise.all([
      conn.all<{ id: string; department_id: string | null; status: string; account_kind: string }>(
        "SELECT id, department_id, status, account_kind FROM users WHERE tenant_id = $1 AND status = 'active' AND role <> 'secadmin'",
        [tenantId],
      ),
      conn.all<{ id: string; parent_id: string | null }>(
        'SELECT id, parent_id FROM departments WHERE tenant_id = $1',
        [tenantId],
      ),
    ])
    const roles = new Map<string, KbAccessPermission>()
    const grant = (userId: string, perm: KbAccessPermission): void => {
      const cur = roles.get(userId)
      if (cur === undefined || permRank(perm) > permRank(cur)) roles.set(userId, perm)
    }
    const activeUserIds = new Set(allUsers.map(u => u.id))
    const activeHumanIds = new Set(allUsers.filter(u => u.account_kind !== 'service').map(u => u.id))
    const childrenByDept = new Map<string, string[]>()
    for (const dept of allDepts) {
      if (dept.parent_id !== null) {
        const list = childrenByDept.get(dept.parent_id) ?? []
        list.push(dept.id)
        childrenByDept.set(dept.parent_id, list)
      }
    }
    const usersByDept = new Map<string, string[]>()
    for (const user of allUsers) {
      if (user.account_kind === 'service') continue
      if (user.department_id !== null) {
        const list = usersByDept.get(user.department_id) ?? []
        list.push(user.id)
        usersByDept.set(user.department_id, list)
      }
    }
    const collectDeptUsers = (deptId: string): string[] => {
      const seen = new Set<string>()
      const stack = [deptId]
      const out: string[] = []
      while (stack.length > 0) {
        const cur = stack.pop()
        if (cur === undefined || seen.has(cur)) continue
        seen.add(cur)
        for (const uid of usersByDept.get(cur) ?? []) out.push(uid)
        for (const child of childrenByDept.get(cur) ?? []) stack.push(child)
      }
      return out
    }
    for (const perm of rootPerms) {
      if ((perm.path_prefix_lower ?? '') !== '') continue
      if (perm.target_type === 'tenant') {
        for (const uid of activeHumanIds) grant(uid, perm.permission)
      } else if (perm.target_type === 'user') {
        if (activeUserIds.has(perm.target_id)) grant(perm.target_id, perm.permission)
      } else if (perm.target_type === 'department') {
        for (const uid of collectDeptUsers(perm.target_id)) grant(uid, perm.permission)
      }
    }
    if (rowSpaceType(space) === 'department') {
      const [profiles, bindings] = await Promise.all([
        conn.all<{ id: string; spec: string }>(
          `SELECT p.id, v.spec FROM profiles p
           JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version
           WHERE p.tenant_id = $1 AND p.archived_at IS NULL`,
          [tenantId],
        ),
        conn.all<{ profile_id: string; target_type: string; target_id: string }>(
          'SELECT profile_id, target_type, target_id FROM profile_bindings WHERE tenant_id = $1',
          [tenantId],
        ),
      ])
      const referencingProfileIds = new Set<string>()
      for (const profile of profiles) {
        let spec: Record<string, unknown>
        try { spec = JSON.parse(profile.spec) as Record<string, unknown> } catch (_badSpec) { continue /* Skip malformed profile JSON when computing member reach. */ }
        const entries = spec['knowledgeLibrary']
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
          const sid = typeof entry === 'string'
            ? entry
            : (typeof entry === 'object' && entry !== null && !Array.isArray(entry) && typeof (entry as Record<string, unknown>)['spaceId'] === 'string'
                ? (entry as Record<string, unknown>)['spaceId'] as string
                : '')
          if (sid === space.id) {
            referencingProfileIds.add(profile.id)
            break
          }
        }
      }
      if (referencingProfileIds.size > 0) {
        for (const binding of bindings) {
          if (!referencingProfileIds.has(binding.profile_id)) continue
          if (binding.target_type === 'tenant') {
            for (const uid of activeHumanIds) grant(uid, 'read')
          } else if (binding.target_type === 'user') {
            if (activeUserIds.has(binding.target_id)) grant(binding.target_id, 'read')
          } else if (binding.target_type === 'department') {
            for (const uid of collectDeptUsers(binding.target_id)) grant(uid, 'read')
          }
        }
      }
    }
    return roles
  }

  async function assertProfileKnowledgeAllowed(entries: ReadonlyArray<KnowledgeLibraryEntry> | undefined): Promise<void> {
    if (entries === undefined || entries.length === 0) return
    const spaceIds = [...new Set(entries.map(entry => (typeof entry === 'string' ? entry : entry.spaceId)).filter(Boolean))]
    if (spaceIds.length === 0) return
    const placeholders = spaceIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
    const rows = await db.all<{ id: string; name: string; space_type: KbSpaceType }>(
      `SELECT id, name, space_type FROM kb_spaces WHERE tenant_id = $1 AND id IN (${placeholders})`,
      [tenantId, ...spaceIds],
    )
    const projectSpace = rows.find(row => rowSpaceType(row) === 'project')
    if (projectSpace !== undefined) {
      throw new HttpError(
        400,
        'kb_project_space_profile_forbidden',
        `project knowledge space "${projectSpace.name}" cannot be linked to a profile`,
      )
    }
  }

  async function listSpaceMembers(
    spaceId: string,
    options?: { actor?: User; crossDeptAllowed?: boolean },
  ): Promise<KbSpaceMemberView[]> {
    const space = await getSpaceRow(spaceId)
    if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const [perms, allUsers, allDepts] = await Promise.all([
      db.all<KbPermissionRow>("SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''", [tenantId, spaceId]),
      store.users(),
      store.departments(),
    ])
    const roles = await resolveSpaceMemberRoles(db, space, perms)
    const deptById = new Map(allDepts.map(d => [d.id, d.name]))
    let allowedDepts: Set<string> | undefined
    if (options?.crossDeptAllowed === false) {
      allowedDepts = await collectDeptSubtree(db, options.actor?.department_id ?? null)
    }
    const out: KbSpaceMemberView[] = []
    for (const user of allUsers) {
      if (user.status !== 'active' || user.account_kind !== 'human' || user.role === 'secadmin') continue
      const spacePermission = roles.get(user.id)
      if (spacePermission === undefined) continue
      const departmentName = user.department_id !== null ? deptById.get(user.department_id) : undefined
      const protectedOutOfScope = allowedDepts !== undefined
        && spacePermission !== 'manage'
        && (user.department_id === null || !allowedDepts.has(user.department_id))
      out.push({
        id: user.id,
        name: user.name,
        ...(user.email !== null && user.email !== '' ? { email: user.email } : {}),
        departmentId: user.department_id,
        ...(departmentName !== undefined ? { departmentName } : {}),
        spacePermission,
        ...(protectedOutOfScope ? { protectedOutOfScope: true } : {}),
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  }

  async function listFolderPermissions(spaceId: string, options?: { includeArchived?: boolean }): Promise<KbFolderPermissionView[]> {
    const space = await getSpaceRow(spaceId)
    if (space === undefined || (options?.includeArchived !== true && space.archived_at !== null)) {
      throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    }
    const [perms, allDepts] = await Promise.all([
      db.all<KbPermissionRow>("SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower <> '' ORDER BY path_prefix_lower ASC, created_at ASC", [tenantId, spaceId]),
      store.departments(),
    ])
    const userIds = [...new Set(perms.filter(p => p.target_type === 'user').map(p => p.target_id))]
    const users = userIds.length === 0 ? [] : await store.usersByIds(userIds)
    const userById = new Map(users.map(u => [u.id, u]))
    const deptById = new Map(allDepts.map(d => [d.id, d.name]))
    return perms.map((perm) => {
      const user = perm.target_type === 'user' ? userById.get(perm.target_id) : undefined
      const deptName = perm.target_type === 'department'
        ? deptById.get(perm.target_id)
        : (user?.department_id !== null && user?.department_id !== undefined ? deptById.get(user.department_id) : undefined)
      const targetName = user?.name ?? (perm.target_type === 'department' ? deptName : undefined)
      return {
        id: perm.id,
        pathPrefix: normalizeFolderPrefix(perm.path_prefix ?? ''),
        targetType: perm.target_type,
        targetId: perm.target_id,
        ...(targetName !== undefined ? { targetName } : {}),
        ...(user?.email !== null && user?.email !== undefined && user.email !== '' ? { targetEmail: user.email } : {}),
        ...(deptName !== undefined ? { departmentName: deptName } : {}),
        permission: perm.permission,
      }
    })
  }

  async function replacePermissions(
    spaceId: string,
    rules: ReadonlyArray<KbPermissionInput>,
    actorId: string,
    scopePathPrefix?: string,
    options?: {
      actor?: User
      isGlobalSecurityAdmin?: boolean
      allowCrossDept?: boolean
      source?: 'console' | 'client_folder' | 'client_space_members'
    },
  ): Promise<KbPermissionRow[]> {
    const source = options?.source ?? 'console'
    const scope = scopePathPrefix === undefined ? undefined : normalizeFolderPrefix(scopePathPrefix)
    if (source === 'console' && scope !== undefined && scope !== '') {
      throw new HttpError(400, 'kb_folder_perms_client_managed', 'folder-level permissions are managed by space managers in the desktop client')
    }
    if (source === 'client_folder' && (scope === undefined || scope === '')) {
      throw new HttpError(400, 'invalid_kb_folder_path', 'folder pathPrefix is required')
    }
    if (source === 'client_space_members' && scope !== undefined && scope !== '') {
      throw new HttpError(400, 'invalid_kb_permission', 'space member updates only apply at space root')
    }
    const isGlobalSecurityAdmin = options?.isGlobalSecurityAdmin !== false
    const normalized: KbPermissionInput[] = []
    const seen = new Set<string>()
    for (const rule of rules) {
      if (rule.targetType !== 'tenant' && rule.targetType !== 'department' && rule.targetType !== 'user') {
        throw new HttpError(400, 'invalid_kb_permission', 'invalid targetType')
      }
      if (rule.permission !== 'read' && rule.permission !== 'maintain' && rule.permission !== 'manage') {
        throw new HttpError(400, 'invalid_kb_permission', 'invalid permission')
      }
      if (rule.targetType === 'tenant' && rule.permission !== 'read') {
        throw new HttpError(400, 'invalid_kb_permission', 'tenant-wide maintain or manage permission is not allowed')
      }
      const targetId = rule.targetType === 'tenant' ? tenantId : rule.targetId.trim()
      if (targetId === '') throw new HttpError(400, 'invalid_kb_permission', 'targetId is required')
      const pathPrefix = normalizeFolderPrefix(rule.pathPrefix ?? scope ?? '')
      if (source === 'console' && pathPrefix !== '') {
        throw new HttpError(400, 'kb_folder_perms_client_managed', 'folder-level permissions are managed by space managers in the desktop client')
      }
      if (source === 'client_folder') {
        if (rule.targetType !== 'user') {
          throw new HttpError(400, 'invalid_kb_permission', 'folder sharers must be individual space members')
        }
        if (rule.permission !== 'maintain') {
          throw new HttpError(400, 'invalid_kb_permission', 'folder-level permissions only assign sharers (maintain)')
        }
      }
      if (source === 'client_space_members') {
        if (rule.targetType !== 'user') {
          throw new HttpError(400, 'kb_project_space_user_only', 'project space members must be individual users')
        }
        if (pathPrefix !== '') {
          throw new HttpError(400, 'invalid_kb_permission', 'space member updates only apply at space root')
        }
        if (rule.permission === 'manage') {
          throw new HttpError(403, 'kb_manage_delegation_forbidden', 'only security administrators can change space managers')
        }
      }
      if (rule.permission === 'manage' && pathPrefix !== '') {
        throw new HttpError(400, 'invalid_kb_permission', 'manage permission is only allowed at space root')
      }
      if (scope !== undefined && pathPrefix.toLowerCase() !== scope.toLowerCase()) throw new HttpError(400, 'invalid_kb_permission', 'rule pathPrefix must match scope')
      if (options?.actor?.role === 'secadmin' && rule.targetType === 'user' && targetId === options.actor.id) {
        throw new HttpError(403, 'kb_self_delegation_forbidden', 'security administrators cannot grant knowledge space permissions to themselves')
      }
      const key = pathPrefix.toLowerCase() + ':' + rule.targetType + ':' + targetId
      if (seen.has(key)) {
        const idx = normalized.findIndex(r => r.targetType === rule.targetType && r.targetId === targetId && (r.pathPrefix ?? '').toLowerCase() === pathPrefix.toLowerCase())
        if (idx >= 0) {
          const existing = normalized[idx]
          if (existing !== undefined && permRank(rule.permission) > permRank(existing.permission)) existing.permission = rule.permission
        }
        continue
      }
      seen.add(key)
      normalized.push({ targetType: rule.targetType, targetId, permission: rule.permission, pathPrefix })
    }
    if (options?.actor?.role === 'secadmin') {
      const actorDeptChain = new Set(await store.departmentChain(options.actor.department_id))
      for (const rule of normalized) {
        if (rule.permission === 'manage' && ((rule.targetType === 'department' && actorDeptChain.has(rule.targetId)) || rule.targetType === 'tenant')) {
          throw new HttpError(403, 'kb_self_delegation_forbidden', 'security administrators cannot delegate space manage permission to their own department')
        }
      }
    }
    const now = Date.now()
    await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      if (source === 'client_space_members') {
        if (space.archived_at !== null) {
          throw new HttpError(409, 'kb_space_archived', 'knowledge space is archived')
        }
        if (rowSpaceType(space) !== 'project') {
          throw new HttpError(400, 'kb_project_space_only', 'client member management is only available for project spaces')
        }
      }
      if (rowSpaceType(space) === 'project') {
        const disallowed = normalized.find(rule => rule.targetType !== 'user')
        if (disallowed !== undefined) {
          throw new HttpError(400, 'kb_project_space_user_only', 'project knowledge spaces only support explicit member permissions')
        }
      }
      const deptIds = [...new Set(normalized.filter(r => r.targetType === 'department').map(r => r.targetId))]
      const userIds = [...new Set(normalized.filter(r => r.targetType === 'user').map(r => r.targetId))]
      let targetUsers: Array<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }> = []
      if (deptIds.length > 0) {
        const placeholders = deptIds.map((_, i) => '$' + String(i + 2)).join(', ')
        const found = await tx.all<{ id: string }>(
          `SELECT id FROM departments WHERE tenant_id = $1 AND id IN (${placeholders})`,
          [tenantId, ...deptIds],
        )
        const foundSet = new Set(found.map(d => d.id))
        const missing = deptIds.find(id => !foundSet.has(id))
        if (missing !== undefined) throw new HttpError(404, 'department_not_found', `department "${missing}" not found`)
      }
      if (userIds.length > 0) {
        const placeholders = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
        const found = await tx.all<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }>(
          `SELECT id, department_id, status, role, account_kind FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
          [tenantId, ...userIds],
        )
        const foundById = new Map(found.map(u => [u.id, u]))
        for (const uid of userIds) {
          const target = foundById.get(uid)
          if (target === undefined) throw new HttpError(404, 'user_not_found', `user "${uid}" not found`)
          if (source === 'client_space_members' && (target.status !== 'active' || target.account_kind !== 'human' || target.role === 'secadmin')) {
            throw new HttpError(400, 'invalid_kb_member', `user "${uid}" cannot be assigned as a project space member`)
          }
        }
        targetUsers = found
      }
      if (source === 'client_folder') {
        const folderPath = scope as string
        const folderLower = folderPath.toLowerCase()
        await assertSpaceActiveForWrite(tx, spaceId)
        await assertFolderAncestorsNoFileCollision(tx, spaceId, folderPath)
        const rootPerms = await tx.all<KbPermissionRow>(
          "SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''",
          [tenantId, spaceId],
        )
        const memberRoles = await resolveSpaceMemberRoles(tx, space, rootPerms)
        // Folder sharers are bounded strictly to users already admitted to this space;
        // cross-department admission is enforced at space-membership time (PUT /members).
        for (const rule of normalized) {
          if (!memberRoles.has(rule.targetId)) {
            throw new HttpError(403, 'kb_target_not_space_member', 'folder sharers must already belong to this knowledge space')
          }
        }
        const nextRev = await nextSpaceRevision(tx, spaceId)
        await ensureFoldersInTx(tx, spaceId, folderPath, actorId, now, nextRev)
        await tx.run(
          'DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = $3',
          [tenantId, spaceId, folderLower],
        )
        for (const rule of normalized) {
          await tx.run(
            'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
            [newId('kbp'), tenantId, spaceId, rule.targetType, rule.targetId, rule.permission, folderPath, folderLower, actorId, now],
          )
        }
        const { revision: folderPermRev } = await recomputeSpaceManifest(tx, spaceId, now, nextRev)
        await tx.run(
          'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
          [folderPermRev, tenantId, spaceId],
        )
        await store.bumpConfigAndKbRevision(tx)
        return
      }
      let effectiveRules = normalized
      const allSpacePerms = await tx.all<KbPermissionRow>(
        'SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2',
        [tenantId, spaceId],
      )
      const enforceManageLock = !isGlobalSecurityAdmin || source === 'client_space_members'
      if (enforceManageLock) {
        const existingManage = allSpacePerms.filter(r => r.permission === 'manage')
        const scopeExisting = allSpacePerms.filter(r => (r.path_prefix_lower ?? '') === '')
        const existingManageSet = new Set(existingManage.map(r => `${r.target_type}:${r.target_id}`))
        const incomingManage = normalized.filter(r => r.permission === 'manage')
        if (incomingManage.length > 0) {
          const incomingManageSet = new Set(incomingManage.map(r => `${r.targetType}:${r.targetId}`))
          if (incomingManageSet.size !== existingManageSet.size || [...incomingManageSet].some(k => !existingManageSet.has(k))) {
            throw new HttpError(403, 'kb_manage_delegation_forbidden', 'only security administrators can change space managers')
          }
        }
        const preservedNonEditableRules: KbPermissionInput[] = []
        if (source === 'client_space_members') {
          const existingNonManageUserIds = [...new Set(
            scopeExisting
              .filter(r => r.permission !== 'manage' && r.target_type === 'user')
              .map(r => r.target_id),
          )]
          if (existingNonManageUserIds.length > 0) {
            const ph = existingNonManageUserIds.map((_, i) => '$' + String(i + 2)).join(', ')
            const existingUserMeta = await tx.all<{ id: string; status: string; account_kind: string; role: string }>(
              `SELECT id, status, account_kind, role FROM users WHERE tenant_id = $1 AND id IN (${ph})`,
              [tenantId, ...existingNonManageUserIds],
            )
            const nonEditableUserIds = new Set(
              existingUserMeta
                .filter(u => u.status !== 'active' || u.account_kind !== 'human' || u.role === 'secadmin')
                .map(u => u.id),
            )
            for (const row of scopeExisting) {
              if (row.permission !== 'manage' && row.target_type === 'user' && nonEditableUserIds.has(row.target_id)) {
                preservedNonEditableRules.push({
                  targetType: 'user',
                  targetId: row.target_id,
                  permission: row.permission,
                  pathPrefix: '',
                })
              }
            }
          }
        }
        const preservedOutOfScope: KbPermissionInput[] = []
        const tenant = await store.tenant()
        const enforceCrossDept = options?.allowCrossDept === false
          || (options?.allowCrossDept === undefined && !isGlobalSecurityAdmin && tenant.kb_space_manager_cross_dept === 0)
        if (enforceCrossDept) {
          const actorDeptId = options?.actor?.department_id ?? null
          const allowedDepts = await collectDeptSubtree(tx, actorDeptId)
          const userDeptMap = new Map(targetUsers.map(u => [u.id, u.department_id]))
          const missingExistingUserIds = [...new Set(
            scopeExisting
              .filter(r => r.permission !== 'manage' && r.target_type === 'user' && !userDeptMap.has(r.target_id))
              .map(r => r.target_id),
          )]
          if (missingExistingUserIds.length > 0) {
            const placeholders = missingExistingUserIds.map((_, i) => '$' + String(i + 2)).join(', ')
            const existingUsers = await tx.all<{ id: string; department_id: string | null }>(
              `SELECT id, department_id FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
              [tenantId, ...missingExistingUserIds],
            )
            for (const u of existingUsers) userDeptMap.set(u.id, u.department_id)
          }
          const isInActorDeptScope = (targetType: string, targetId: string): boolean => {
            if (targetType === 'tenant') return false
            if (targetType === 'department') return allowedDepts.has(targetId)
            const targetDept = userDeptMap.get(targetId) ?? null
            return targetDept !== null && allowedDepts.has(targetDept)
          }
          const preservedSignatures = new Set<string>()
          for (const row of scopeExisting) {
            if (row.permission === 'manage') continue
            if (!isInActorDeptScope(row.target_type, row.target_id)) {
              const pfx = row.path_prefix ?? ''
              preservedOutOfScope.push({
                targetType: row.target_type,
                targetId: row.target_id,
                permission: row.permission,
                pathPrefix: pfx,
              })
              preservedSignatures.add(`${pfx.toLowerCase()}:${row.target_type}:${row.target_id}:${row.permission}`)
            }
          }
          const rulesToCheck = normalized.filter(r => r.permission !== 'manage')
          for (const rule of rulesToCheck) {
            if (isInActorDeptScope(rule.targetType, rule.targetId)) continue
            const sig = `${(rule.pathPrefix ?? '').toLowerCase()}:${rule.targetType}:${rule.targetId}:${rule.permission}`
            if (preservedSignatures.has(sig)) continue
            if (actorDeptId === null) {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'space manager must belong to a department to grant permissions when cross-department sharing is disabled')
            }
            if (rule.targetType === 'tenant') {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'tenant-wide sharing requires cross-department permission')
            }
            if (rule.targetType === 'department') {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'cannot grant permission to another department')
            }
            throw new HttpError(403, 'kb_cross_dept_forbidden', 'cannot grant permission to users outside your department')
          }
        }
        const preservedManage: KbPermissionInput[] = existingManage.map(r => ({
          targetType: r.target_type,
          targetId: r.target_id,
          permission: 'manage',
          pathPrefix: '',
        }))
        const merged = new Map<string, KbPermissionInput>()
        for (const rule of [...preservedNonEditableRules, ...preservedOutOfScope, ...normalized.filter(r => r.permission !== 'manage'), ...preservedManage]) {
          const key = (rule.pathPrefix ?? '').toLowerCase() + ':' + rule.targetType + ':' + rule.targetId
          const cur = merged.get(key)
          if (cur === undefined || permRank(rule.permission) > permRank(cur.permission)) merged.set(key, rule)
        }
        effectiveRules = [...merged.values()]
      }
      await tx.run("DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''", [tenantId, spaceId])
      for (const rule of effectiveRules) {
        await tx.run(
          "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, '', '', $7, $8)",
          [newId('kbp'), tenantId, spaceId, rule.targetType, rule.targetId, rule.permission, actorId, now],
        )
      }
      // Cascade-revoke folder grants whose target lost space-level membership (including legacy department/tenant folder rules).
      const newRootPerms = await tx.all<KbPermissionRow>(
        "SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''",
        [tenantId, spaceId],
      )
      const remainingMembers = await resolveSpaceMemberRoles(tx, space, newRootPerms)
      const hasTenantRoot = newRootPerms.some(r => r.target_type === 'tenant' && r.target_id === tenantId)
      const coveredDeptIds = new Set<string>()
      if (!hasTenantRoot && allSpacePerms.some(r => (r.path_prefix_lower ?? '') !== '' && r.target_type === 'department')) {
        const allDepts = await tx.all<{ id: string; parent_id: string | null }>(
          'SELECT id, parent_id FROM departments WHERE tenant_id = $1',
          [tenantId],
        )
        const childrenByDept = new Map<string, string[]>()
        for (const dept of allDepts) {
          if (dept.parent_id !== null) {
            const list = childrenByDept.get(dept.parent_id) ?? []
            list.push(dept.id)
            childrenByDept.set(dept.parent_id, list)
          }
        }
        const stack = newRootPerms.filter(r => r.target_type === 'department').map(r => r.target_id)
        while (stack.length > 0) {
          const cur = stack.pop()
          if (cur === undefined || coveredDeptIds.has(cur)) continue
          coveredDeptIds.add(cur)
          for (const child of childrenByDept.get(cur) ?? []) stack.push(child)
        }
      }
      const subPerms = allSpacePerms.filter(r => (r.path_prefix_lower ?? '') !== '')
      for (const subPerm of subPerms) {
        const lostAccess = subPerm.target_type === 'user'
          ? !remainingMembers.has(subPerm.target_id)
          : subPerm.target_type === 'tenant'
            ? !hasTenantRoot
            : subPerm.target_type === 'department'
              ? !hasTenantRoot && !coveredDeptIds.has(subPerm.target_id)
              : false
        if (lostAccess) {
          await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, subPerm.id])
        }
      }
      await pruneUnauthorizedSubscriptions(tx, { spaceId })
      const { revision: permRev } = await recomputeSpaceManifest(tx, spaceId, now)
      await tx.run(
        'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
        [permRev, tenantId, spaceId],
      )
      await store.bumpConfigAndKbRevision(tx)
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return listPermissions(spaceId)
  }

  return {
    listPermissions,
    listSpaceMembers,
    listFolderPermissions,
    replacePermissions,
    assertProfileKnowledgeAllowed,
  }
}
