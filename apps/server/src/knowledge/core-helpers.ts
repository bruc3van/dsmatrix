import type { KnowledgeLibraryEntry } from '@dsmatrix/protocol'
import { newId } from '../crypto.ts'
import type { Db, Param } from '../db.ts'
import { HttpError } from '../http.ts'
import {
  collectDepartmentSubtreeIds,
  computeManifestHash,
  knowledgeRef,
  normalizeFolderPrefix,
  parentPrefixes,
} from './path-mime.ts'
import {
  MAX_ACTIVE_SPACES,
  type KbPermissionRow,
  type KbSpaceRow,
  type KnowledgeBaseContext,
} from './types.ts'

export function createKnowledgeCoreHelpers(base: KnowledgeBaseContext) {
  const { db, tenantId } = base

  async function activeProfileKnowledgeMap(conn: Db = db): Promise<Map<string, Array<{ id: string; name: string; pathPrefix: string }>>> {
    const rows = await conn.all<{ id: string; name: string; spec: string }>(
      `SELECT p.id, p.name, v.spec
       FROM profiles p
       JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version
       WHERE p.tenant_id = $1 AND p.archived_at IS NULL`,
      [tenantId],
    )
    const out = new Map<string, Array<{ id: string; name: string; pathPrefix: string }>>()
    for (const row of rows) {
      let list: KnowledgeLibraryEntry[] = []
      try {
        const spec = JSON.parse(row.spec) as { knowledgeLibrary?: unknown }
        if (Array.isArray(spec.knowledgeLibrary)) {
          list = spec.knowledgeLibrary.filter((item): item is KnowledgeLibraryEntry => typeof item === 'string' || (item !== null && typeof item === 'object'))
        }
      } catch {
        list = []
      }
      for (const entry of list) {
        const ref = knowledgeRef(entry)
        const pathPrefix = normalizeFolderPrefix(ref.pathPrefix ?? '')
        const current = out.get(ref.spaceId) ?? []
        if (!current.some(item => item.id === row.id && item.pathPrefix.toLowerCase() === pathPrefix.toLowerCase())) current.push({ id: row.id, name: row.name, pathPrefix })
        out.set(ref.spaceId, current)
      }
    }
    return out
  }

  async function assertNoPathCollision(tx: Db, spaceId: string, relPathLower: string, excludeDocIds?: string | ReadonlySet<string>): Promise<void> {
    const excludeList = excludeDocIds === undefined
      ? []
      : typeof excludeDocIds === 'string'
        ? [excludeDocIds]
        : [...excludeDocIds]
    const parents = parentPrefixes(relPathLower)
    if (parents.length > 0) {
      const parentPlaceholders = parents.map((_, i) => '$' + String(i + 3)).join(', ')
      let sql = `SELECT rel_path FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower IN (${parentPlaceholders})`
      const params: Param[] = [tenantId, spaceId, ...parents]
      if (excludeList.length > 0) {
        const excludePlaceholders = excludeList.map((_, i) => '$' + String(params.length + i + 1)).join(', ')
        sql += ` AND id NOT IN (${excludePlaceholders})`
        params.push(...excludeList)
      }
      sql += ' LIMIT 1'
      const conflict = await tx.get<{ rel_path: string }>(sql, params)
      if (conflict !== undefined) {
        throw new HttpError(409, 'kb_path_conflict', `path collides with existing file "${conflict.rel_path}"`)
      }
    }
    const pattern = relPathLower.replace(/[!%_]/g, '!$&') + '/%'
    let childSql = "SELECT rel_path FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower LIKE $3 ESCAPE '!'"
    const childParams: Param[] = [tenantId, spaceId, pattern]
    if (excludeList.length > 0) {
      const excludePlaceholders = excludeList.map((_, i) => '$' + String(childParams.length + i + 1)).join(', ')
      childSql += ` AND id NOT IN (${excludePlaceholders})`
      childParams.push(...excludeList)
    }
    childSql += ' LIMIT 1'
    const childConflict = await tx.get<{ rel_path: string }>(childSql, childParams)
    if (childConflict !== undefined) {
      throw new HttpError(409, 'kb_path_conflict', `path collides with existing directory prefix of "${childConflict.rel_path}"`)
    }
    const folderConflict = await tx.get<{ path: string }>(
      "SELECT path FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND (path_lower = $3 OR path_lower LIKE $4 ESCAPE '!') LIMIT 1",
      [tenantId, spaceId, relPathLower, pattern],
    )
    if (folderConflict !== undefined) {
      throw new HttpError(409, 'kb_path_conflict', `path collides with existing folder "${folderConflict.path}"`)
    }
  }

  async function nextSpaceRevision(tx: Db, spaceId: string): Promise<number> {
    const space = await tx.get<{ manifest_revision: number }>(
      'SELECT manifest_revision FROM kb_spaces WHERE tenant_id = $1 AND id = $2',
      [tenantId, spaceId],
    )
    return Number(space?.manifest_revision ?? 1) + 1
  }

  async function recomputeSpaceManifest(tx: Db, spaceId: string, now: number, fixedRevision?: number): Promise<{ revision: number; hash: string }> {
    const [docs, folderRows] = await Promise.all([
      tx.all<{ id: string; rel_path: string; rel_path_lower: string; current_version: number; sha256: string; size_bytes: number; title: string; tags: string; summary: string | null }>(
        'SELECT id, rel_path, rel_path_lower, current_version, sha256, size_bytes, title, tags, summary FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
        [tenantId, spaceId],
      ),
      tx.all<{ path: string }>(
        'SELECT path FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
        [tenantId, spaceId],
      ),
    ])
    const hash = computeManifestHash(docs, folderRows.map(row => row.path))
    const revision = fixedRevision ?? await nextSpaceRevision(tx, spaceId)
    await tx.run(
      'UPDATE kb_spaces SET manifest_revision = $1, manifest_hash = $2, updated_at = $3 WHERE tenant_id = $4 AND id = $5',
      [revision, hash, now, tenantId, spaceId],
    )
    return { revision, hash }
  }

  async function getSpaceRow(spaceId: string): Promise<KbSpaceRow | undefined> {
    return db.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
  }

  async function assertSpaceLimit(tx: Db): Promise<void> {
    const row = await tx.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL',
      [tenantId],
    )
    if (Number(row?.cnt ?? 0) >= MAX_ACTIVE_SPACES) {
      throw new HttpError(409, 'kb_space_limit_reached', `maximum of ${MAX_ACTIVE_SPACES} active knowledge spaces reached`)
    }
  }

  async function assertSpaceActiveForWrite(tx: Db, spaceId: string): Promise<KbSpaceRow> {
    const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    if (space.archived_at !== null) throw new HttpError(409, 'kb_space_archived', 'knowledge space is archived')
    return space
  }

  async function assertSpaceWritable(spaceId: string): Promise<KbSpaceRow> {
    return assertSpaceActiveForWrite(db, spaceId)
  }

  function parseSpaceQuotaBytes(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1024 * 1024 || raw > 100 * 1024 * 1024 * 1024 * 1024) {
      throw new HttpError(400, 'invalid_kb_space_quota', 'space quotaBytes must be null or between 1 MB and 100 TB')
    }
    return raw
  }

  function parseRetentionDays(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '' || raw === 0) return null
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 3650) {
      throw new HttpError(400, 'invalid_kb_retention_days', 'retentionDays must be null, 0, or an integer between 1 and 3650')
    }
    return raw
  }

  function parseAutoSyncMaxFileBytes(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1024 || raw > 500 * 1024 * 1024) {
      throw new HttpError(400, 'invalid_kb_auto_sync_max_file', 'autoSyncMaxFileBytes must be null or between 1 KB and 500 MB')
    }
    return raw
  }

  async function countActiveSpacesCreatedBy(userId: string, conn: Db = db): Promise<number> {
    const row = await conn.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM kb_spaces WHERE tenant_id = $1 AND created_by = $2 AND archived_at IS NULL',
      [tenantId, userId],
    )
    return Number(row?.cnt ?? 0)
  }

  async function collectDeptSubtree(conn: Db, rootDeptId: string | null): Promise<Set<string>> {
    if (rootDeptId === null) return new Set<string>()
    const allDepts = await conn.all<{ id: string; parent_id: string | null }>(
      'SELECT id, parent_id FROM departments WHERE tenant_id = $1',
      [tenantId],
    )
    return collectDepartmentSubtreeIds(allDepts, rootDeptId)
  }

  async function pruneUnauthorizedSubscriptions(conn: Db = db, filter?: { spaceId?: string; userId?: string }): Promise<number> {
    const clauses = ['tenant_id = $1']
    const params: Array<string | number> = [tenantId]
    if (filter?.spaceId !== undefined) {
      params.push(filter.spaceId)
      clauses.push('space_id = $' + String(params.length))
    }
    if (filter?.userId !== undefined) {
      params.push(filter.userId)
      clauses.push('user_id = $' + String(params.length))
    }
    const subs = await conn.all<{ user_id: string; space_id: string }>(
      'SELECT user_id, space_id FROM kb_subscriptions WHERE ' + clauses.join(' AND '),
      params,
    )
    if (subs.length === 0) return 0
    const userIds = [...new Set(subs.map(s => s.user_id))]
    const userPlaceholders = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
    const [spaces, perms, departments, users, bindings, profileMap] = await Promise.all([
      conn.all<{ id: string; sync_policy: string; space_type: string | null }>('SELECT id, sync_policy, space_type FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL', [tenantId]),
      conn.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1', [tenantId]),
      conn.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId]),
      conn.all<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }>(
        `SELECT id, department_id, status, role, account_kind FROM users WHERE tenant_id = $1 AND id IN (${userPlaceholders})`,
        [tenantId, ...userIds],
      ),
      conn.all<{ profile_id: string; target_type: string; target_id: string }>(
        'SELECT profile_id, target_type, target_id FROM profile_bindings WHERE tenant_id = $1',
        [tenantId],
      ),
      activeProfileKnowledgeMap(conn),
    ])
    const activeSpaceSet = new Set(spaces.filter(s => s.sync_policy === 'optional').map(s => s.id))
    const projectSpaceSet = new Set(spaces.filter(s => s.space_type === 'project').map(s => s.id))
    const depParent = new Map(departments.map(d => [d.id, d.parent_id]))
    const chainOf = (depId: string | null): Set<string> => {
      const seen = new Set<string>()
      let cur = depId
      while (cur !== null && cur !== undefined && !seen.has(cur)) {
        seen.add(cur)
        cur = depParent.get(cur) ?? null
      }
      return seen
    }
    const userMap = new Map(users.map(u => [u.id, u]))
    const profileSpacesByProfile = new Map<string, string[]>()
    for (const [spId, profs] of profileMap.entries()) {
      for (const p of profs) {
        const list = profileSpacesByProfile.get(p.id) ?? []
        list.push(spId)
        profileSpacesByProfile.set(p.id, list)
      }
    }
    const permsBySpace = new Map<string, KbPermissionRow[]>()
    for (const perm of perms) {
      const list = permsBySpace.get(perm.space_id) ?? []
      list.push(perm)
      permsBySpace.set(perm.space_id, list)
    }
    let removed = 0
    for (const sub of subs) {
      const person = userMap.get(sub.user_id)
      let allowed = false
      if (person !== undefined && person.status === 'active' && person.role !== 'secadmin' && activeSpaceSet.has(sub.space_id)) {
        const chain = chainOf(person.department_id)
        const isService = person.account_kind === 'service'
        const direct = (permsBySpace.get(sub.space_id) ?? []).some(perm => (
          (!isService && perm.target_type === 'tenant' && perm.target_id === tenantId)
          || (!isService && perm.target_type === 'department' && chain.has(perm.target_id))
          || (perm.target_type === 'user' && perm.target_id === person.id)
        ))
        const viaProfile = !projectSpaceSet.has(sub.space_id) && bindings.some(b => {
          const linked = profileSpacesByProfile.get(b.profile_id)
          if (linked === undefined || !linked.includes(sub.space_id)) return false
          return (!isService && b.target_type === 'tenant' && b.target_id === tenantId)
            || (!isService && b.target_type === 'department' && chain.has(b.target_id))
            || (b.target_type === 'user' && b.target_id === person.id)
        })
        allowed = direct && !viaProfile
      }
      if (!allowed) {
        await conn.run(
          'DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND space_id = $3',
          [tenantId, sub.user_id, sub.space_id],
        )
        removed += 1
      }
    }
    return removed
  }

  async function ensureFoldersInTx(tx: Db, spaceId: string, rawPath: string, actorId: string, now: number, changeRevision = 1): Promise<string> {
    const clean = normalizeFolderPrefix(rawPath)
    if (clean === '') return ''
    const parts = clean.split('/')
    let acc = ''
    for (const seg of parts) {
      acc = acc === '' ? seg : acc + '/' + seg
      const lower = acc.toLowerCase()
      const existing = await tx.get<{ id: string; deleted_at: number | null }>(
        'SELECT id, deleted_at FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND path_lower = $3',
        [tenantId, spaceId, lower],
      )
      if (existing === undefined) {
        await tx.run(
          'INSERT INTO kb_folders (id, tenant_id, space_id, path, path_lower, created_by, created_at, updated_at, change_revision, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, NULL)',
          [newId('kbf'), tenantId, spaceId, acc, lower, actorId, now, changeRevision],
        )
      } else if (existing.deleted_at !== null) {
        await tx.run(
          'UPDATE kb_folders SET path = $1, deleted_at = NULL, change_revision = $2, updated_at = $3 WHERE tenant_id = $4 AND id = $5',
          [acc, changeRevision, now, tenantId, existing.id],
        )
      }
    }
    return clean
  }

  async function assertFolderAncestorsNoFileCollision(
    tx: Db,
    spaceId: string,
    folderPath: string,
    excludeDocIds?: ReadonlySet<string>,
  ): Promise<void> {
    const parts = folderPath.split('/')
    let acc = ''
    for (const seg of parts) {
      acc = acc === '' ? seg : acc + '/' + seg
      const fileConflict = await tx.get<{ id: string; rel_path: string }>(
        'SELECT id, rel_path FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower = $3',
        [tenantId, spaceId, acc.toLowerCase()],
      )
      if (fileConflict !== undefined && excludeDocIds?.has(fileConflict.id) !== true) {
        throw new HttpError(409, 'kb_path_conflict', `path collides with existing file "${fileConflict.rel_path}"`)
      }
    }
  }

  async function existingDocPaths(spaceId: string, candidates: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(candidates.map(c => normalizeFolderPrefix(c).toLowerCase()).filter(Boolean))]
    const found = new Set<string>()
    for (let offset = 0; offset < unique.length; offset += 200) {
      const slice = unique.slice(offset, offset + 200)
      const placeholders = slice.map((_, idx) => '$' + String(idx + 3)).join(', ')
      const rows = await db.all<{ rel_path_lower: string }>(
        `SELECT rel_path_lower FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower IN (${placeholders})`,
        [tenantId, spaceId, ...slice],
      )
      for (const row of rows) found.add(row.rel_path_lower)
    }
    return found
  }

  return {
    getSpaceRow,
    assertSpaceActiveForWrite,
    assertSpaceWritable,
    assertSpaceLimit,
    parseSpaceQuotaBytes,
    parseRetentionDays,
    parseAutoSyncMaxFileBytes,
    nextSpaceRevision,
    recomputeSpaceManifest,
    existingDocPaths,
    assertNoPathCollision,
    assertFolderAncestorsNoFileCollision,
    ensureFoldersInTx,
    collectDeptSubtree,
    activeProfileKnowledgeMap,
    countActiveSpacesCreatedBy,
    pruneUnauthorizedSubscriptions,
  }
}

export type KnowledgeCoreHelpers = ReturnType<typeof createKnowledgeCoreHelpers>
