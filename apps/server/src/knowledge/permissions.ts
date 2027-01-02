import type {
  KbSpaceType,
  KnowledgeSpaceSummary,
  ManagedKnowledgeSpace,
} from '@dsmatrix/protocol'
import type { Db, Param } from '../db.ts'
import { HttpError } from '../http.ts'
import type { User } from '../store.ts'
import type { KnowledgeCoreHelpers } from './core-helpers.ts'
import {
  computeManifestHash,
  escapeLike,
  isIsoDate,
  knowledgeRef,
  matchPathPrefix,
  normalizeFolderPrefix,
  normalizeRelPath,
  permRank,
  reducePrefixes,
  rowSpaceType,
} from './path-mime.ts'
import { createKnowledgePermissionManageOps } from './permissions-manage.ts'
import {
  MAX_ACTIVE_SPACES,
  SHA256_RE,
  type KbAccessPermission,
  type KbDocumentRow,
  type KbPermissionRow,
  type KbSpaceRow,
  type KnowledgeAccess,
  type KnowledgeBaseContext,
} from './types.ts'

export function createKnowledgePermissionOps(base: KnowledgeBaseContext, core: KnowledgeCoreHelpers) {
  const { db, tenantId, store } = base
  const {
    activeProfileKnowledgeMap,
    existingDocPaths,
    getSpaceRow,
  } = core
  const manage = createKnowledgePermissionManageOps(base, core)

  async function profileKnowledgeForUser(person: User): Promise<Map<string, string[]>> {
    const refs = new Map<string, string[]>()
    if (person.account_kind === 'service') {
      const directBindings = await db.all<{ profile_id: string }>(
        "SELECT profile_id FROM profile_bindings WHERE tenant_id = $1 AND target_type = 'user' AND target_id = $2",
        [tenantId, person.id],
      )
      if (directBindings.length === 0) return refs
      const directIds = new Set(directBindings.map(b => b.profile_id))
      const allProfiles = await store.profiles()
      for (const profile of allProfiles) {
        if (profile.archived_at !== null || !directIds.has(profile.id)) continue
        for (const entry of profile.spec.knowledgeLibrary ?? []) {
          const ref = knowledgeRef(entry)
          const prefixes = refs.get(ref.spaceId) ?? []
          prefixes.push(normalizeFolderPrefix(ref.pathPrefix ?? ''))
          refs.set(ref.spaceId, prefixes)
        }
      }
      for (const [spaceId, prefixes] of refs) refs.set(spaceId, reducePrefixes(prefixes))
      return refs
    }
    const layers = await store.profilesFor(person)
    for (const layer of layers) {
      for (const entry of layer.spec.knowledgeLibrary ?? []) {
        const ref = knowledgeRef(entry)
        const prefixes = refs.get(ref.spaceId) ?? []
        prefixes.push(normalizeFolderPrefix(ref.pathPrefix ?? ''))
        refs.set(ref.spaceId, prefixes)
      }
    }
    for (const [spaceId, prefixes] of refs) refs.set(spaceId, reducePrefixes(prefixes))
    return refs
  }

  async function resolveUserSpaces(
    person: User,
    suppliedProfileIds?: ReadonlyMap<string, string[]> | ReadonlySet<string>,
    options?: { includeDocuments?: boolean; includeStats?: boolean },
  ): Promise<KnowledgeSpaceSummary[]> {
    if (person.status !== 'active' || person.role === 'secadmin') return []
    const isReadOnlyAuditor = person.role === 'auditor'
    const includeDocuments = options?.includeDocuments !== false
    const includeStats = options?.includeStats !== false
    const [spaces, perms, subs, chain, _profileRefs, folderRows] = await Promise.all([
      db.all<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL ORDER BY name ASC, id ASC', [tenantId]),
      db.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1', [tenantId]),
      db.all<{ space_id: string }>('SELECT space_id FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2', [tenantId, person.id]),
      store.departmentChain(person.department_id),
      suppliedProfileIds instanceof Set
        ? Promise.resolve(new Map([...suppliedProfileIds].map(id => [id, ['']])))
        : suppliedProfileIds !== undefined ? Promise.resolve(suppliedProfileIds) : profileKnowledgeForUser(person),
      includeDocuments
        ? db.all<{ space_id: string; path: string; path_lower: string }>('SELECT space_id, path, path_lower FROM kb_folders WHERE tenant_id = $1 AND deleted_at IS NULL', [tenantId])
        : Promise.resolve([]),
    ])
    const deptSet = new Set(chain)
    const subSet = new Set(subs.map(s => s.space_id))
    const profileRefs: ReadonlyMap<string, string[]> = _profileRefs as ReadonlyMap<string, string[]>
    const foldersBySpaceAll = new Map<string, Array<{ path: string; path_lower: string }>>()
    for (const row of folderRows) {
      const list = foldersBySpaceAll.get(row.space_id) ?? []
      list.push(row)
      foldersBySpaceAll.set(row.space_id, list)
    }
    const permsBySpace = new Map<string, KbPermissionRow[]>()
    const isServiceAccount = person.account_kind === 'service'
    for (const perm of perms) {
      const hit = (!isServiceAccount && perm.target_type === 'tenant' && perm.target_id === tenantId)
        || (!isServiceAccount && perm.target_type === 'department' && deptSet.has(perm.target_id))
        || (perm.target_type === 'user' && perm.target_id === person.id)
      if (!hit) continue
      const list = permsBySpace.get(perm.space_id) ?? []
      list.push(perm)
      permsBySpace.set(perm.space_id, list)
    }
    const accessBySpace = new Map<string, { readPrefixes: string[]; maintainPrefixes: string[]; fromProfile: boolean; isManager: boolean }>()
    for (const space of spaces) {
      const read: string[] = []
      const maintain: string[] = []
      let isManager = false
      const spacePerms = permsBySpace.get(space.id) ?? []
      for (const perm of spacePerms) {
        const prefix = normalizeFolderPrefix(perm.path_prefix ?? '')
        if (!isReadOnlyAuditor) {
          if (perm.permission === 'manage') isManager = true
          if (perm.permission === 'maintain' || perm.permission === 'manage') maintain.push(prefix)
        }
        read.push(prefix)
      }
      // Project spaces never inherit profile bindings; membership stays strictly explicit.
      const profilePrefixes = rowSpaceType(space) === 'project' ? [] : (profileRefs.get(space.id) ?? [])
      for (const prefix of profilePrefixes) read.push(normalizeFolderPrefix(prefix))
      for (const prefix of maintain) read.push(prefix)
      const readPrefixes = reducePrefixes(read)
      const maintainPrefixes = reducePrefixes(maintain)
      if (readPrefixes.length === 0) continue
      accessBySpace.set(space.id, { readPrefixes, maintainPrefixes, fromProfile: profilePrefixes.length > 0, isManager })
    }
    const accessibleSpaceIds = [...accessBySpace.keys()]
    const fullSpaceIds: string[] = []
    const prefixFilteredSpaceIds: string[] = []
    if (includeDocuments) {
      for (const spaceId of accessibleSpaceIds) {
        const access = accessBySpace.get(spaceId)
        if (access === undefined) continue
        if (access.readPrefixes.length === 1 && access.readPrefixes[0] === '') fullSpaceIds.push(spaceId)
        else prefixFilteredSpaceIds.push(spaceId)
      }
    }
    const [fullStatsRows, filteredDocs] = includeDocuments
      ? await Promise.all([
          includeStats && fullSpaceIds.length > 0
            ? db.all<{ space_id: string; file_count: number; total_bytes: number }>(
                `SELECT space_id, COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND space_id IN (${fullSpaceIds.map((_, index) => '$' + String(index + 2)).join(', ')}) GROUP BY space_id`,
                [tenantId, ...fullSpaceIds],
              )
            : Promise.resolve([]),
          prefixFilteredSpaceIds.length > 0
            ? (async () => {
                type FilteredDocRow = Pick<KbDocumentRow, 'id' | 'space_id' | 'rel_path' | 'rel_path_lower' | 'title' | 'sha256' | 'size_bytes' | 'current_version' | 'tags' | 'summary'>
                const outDocs: FilteredDocRow[] = []
                let clauses: string[] = []
                let params: Param[] = [tenantId]
                const flush = async (): Promise<void> => {
                  if (clauses.length === 0) return
                  const batch = await db.all<FilteredDocRow>(
                    `SELECT id, space_id, rel_path, rel_path_lower, title, sha256, size_bytes, current_version, tags, summary FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND (${clauses.join(' OR ')})`,
                    params,
                  )
                  outDocs.push(...batch)
                  clauses = []
                  params = [tenantId]
                }
                for (const spaceId of prefixFilteredSpaceIds) {
                  const access = accessBySpace.get(spaceId)
                  const prefixes = (access?.readPrefixes ?? []).map(p => p.toLowerCase()).filter(Boolean)
                  if (prefixes.length === 0) continue
                  const MAX_BATCH_PARAMS = 180
                  for (let i = 0; i < prefixes.length; ) {
                    if (params.length >= MAX_BATCH_PARAMS - 3) await flush()
                    params.push(spaceId)
                    const sidParam = '$' + String(params.length)
                    const pChecks: string[] = []
                    while (i < prefixes.length && params.length < MAX_BATCH_PARAMS - 2) {
                      const prefix = prefixes[i] as string
                      i += 1
                      params.push(prefix)
                      const exactParam = '$' + String(params.length)
                      params.push(escapeLike(prefix) + '/%')
                      const likeParam = '$' + String(params.length)
                      pChecks.push(`(rel_path_lower = ${exactParam} OR rel_path_lower LIKE ${likeParam} ESCAPE '!')`)
                    }
                    if (pChecks.length > 0) {
                      clauses.push(`(space_id = ${sidParam} AND (${pChecks.join(' OR ')}))`)
                    }
                  }
                }
                await flush()
                return outDocs
              })()
            : Promise.resolve([]),
        ])
      : [[], []]
    const fullStatsBySpace = new Map(fullStatsRows.map(row => [row.space_id, { count: Number(row.file_count), bytes: Number(row.total_bytes) }]))
    const docsBySpace = new Map<string, typeof filteredDocs>()
    for (const doc of filteredDocs) {
      const list = docsBySpace.get(doc.space_id) ?? []
      list.push(doc)
      docsBySpace.set(doc.space_id, list)
    }
    const out: KnowledgeSpaceSummary[] = []
    for (const space of spaces) {
      const access = accessBySpace.get(space.id)
      if (access === undefined) continue
      const { readPrefixes, maintainPrefixes, fromProfile, isManager } = access
      const effectiveSyncMode: 'auto' | 'optional' = space.sync_policy === 'auto' || fromProfile ? 'auto' : 'optional'
      const isFullSpace = readPrefixes.length === 1 && readPrefixes[0] === ''
      const spaceExplicitFolders = (foldersBySpaceAll.get(space.id) ?? [])
        .filter(row => isFullSpace || readPrefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase())))
        .map(row => row.path)
        .sort()
      let filteredHash = space.manifest_hash
      let fileCount = 0
      let totalBytes = 0
      if (isFullSpace) {
        const stats = fullStatsBySpace.get(space.id)
        fileCount = stats?.count ?? 0
        totalBytes = stats?.bytes ?? 0
      } else if (includeDocuments) {
        const visibleDocs = (docsBySpace.get(space.id) ?? []).filter(doc => readPrefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase())))
        filteredHash = computeManifestHash(visibleDocs, spaceExplicitFolders)
        fileCount = visibleDocs.length
        totalBytes = visibleDocs.reduce((sum, doc) => sum + Number(doc.size_bytes), 0)
      }
      out.push({
        id: space.id,
        slug: space.slug,
        name: space.name,
        ...(space.description !== null && space.description !== '' ? { description: space.description } : {}),
        spaceType: rowSpaceType(space),
        isManager,
        permission: maintainPrefixes.length > 0 ? 'maintain' : 'read',
        syncPolicy: space.sync_policy,
        effectiveSyncMode,
        subscribed: effectiveSyncMode === 'auto' ? true : subSet.has(space.id),
        allowContributions: Number(space.allow_contributions) !== 0,
        manifestRevision: Number(space.manifest_revision),
        manifestHash: filteredHash,
        fileCount,
        totalBytes,
        updatedAt: isIsoDate(Number(space.updated_at)),
        readPrefixes,
        maintainPrefixes,
        ...(spaceExplicitFolders.length > 0 ? { folders: spaceExplicitFolders } : {}),
        ...(space.auto_sync_max_file_bytes !== null && space.auto_sync_max_file_bytes !== undefined
          ? { autoSyncMaxFileBytes: Number(space.auto_sync_max_file_bytes) }
          : {}),
      })
    }
    return out
  }

  function toManagedSpaces(summaries: ReadonlyArray<KnowledgeSpaceSummary>): ManagedKnowledgeSpace[] {
    return summaries.slice(0, MAX_ACTIVE_SPACES).map((space) => {
      const entry: ManagedKnowledgeSpace = {
        id: space.id,
        slug: space.slug,
        name: space.name,
        ...(space.description !== undefined && space.description !== '' ? { description: space.description } : {}),
        permission: space.permission,
        syncPolicy: space.effectiveSyncMode,
        subscribed: space.subscribed,
        spaceType: space.spaceType ?? 'department',
        ...(space.isManager === true ? { isManager: true } : {}),
        allowContributions: space.allowContributions,
      }
      if (space.effectiveSyncMode === 'auto' || space.subscribed) {
        entry.manifestRevision = space.manifestRevision
        entry.manifestHash = space.manifestHash
      }
      if (space.maintainPrefixes !== undefined && space.maintainPrefixes.some(prefix => prefix !== '')) entry.maintainPrefixes = space.maintainPrefixes.filter(prefix => prefix !== '')
      if (space.autoSyncMaxFileBytes !== undefined) entry.autoSyncMaxFileBytes = space.autoSyncMaxFileBytes
      return entry
    })
  }

  async function requireSpaceAccess(person: User, spaceId: string, minPermission: 'read' | 'maintain'): Promise<KnowledgeSpaceSummary> {
    const spaces = await resolveUserSpaces(person, undefined, { includeDocuments: false })
    const found = spaces.find(s => s.id === spaceId)
    if (found === undefined) throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    if (minPermission === 'maintain' && found.permission !== 'maintain') {
      throw new HttpError(403, 'kb_forbidden', 'maintain permission required')
    }
    return found
  }

  async function assertPathPermission(person: User, spaceId: string, relPath: unknown, permission: 'read' | 'maintain'): Promise<KnowledgeSpaceSummary> {
    const normalized = normalizeRelPath(relPath)
    const access = await requireSpaceAccess(person, spaceId, 'read')
    const prefixes = permission === 'maintain' ? (access.maintainPrefixes ?? []) : (access.readPrefixes ?? [''])
    if (!prefixes.some(prefix => matchPathPrefix(normalized.relPathLower, prefix.toLowerCase()))) {
      throw new HttpError(403, 'kb_forbidden', `${permission} permission does not cover this path`)
    }
    return access
  }

  /**
   * Structural operations on a folder itself (rename, move, delete) mutate its parent directory,
   * so the actor must hold permission covering the folder's parent rather than only the folder's own grant boundary.
   */
  async function assertFolderParentPermission(person: User, spaceId: string, folderPath: string, permission: 'read' | 'maintain'): Promise<KnowledgeSpaceSummary> {
    const clean = normalizeFolderPrefix(folderPath)
    if (clean === '') {
      throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    }
    const access = await requireSpaceAccess(person, spaceId, 'read')
    const prefixes = permission === 'maintain' ? (access.maintainPrefixes ?? []) : (access.readPrefixes ?? [''])
    const slash = clean.lastIndexOf('/')
    const parentLower = slash === -1 ? '' : clean.slice(0, slash).toLowerCase()
    if (!prefixes.some(prefix => matchPathPrefix(parentLower, prefix.toLowerCase()))) {
      throw new HttpError(403, 'kb_forbidden', `${permission} permission does not cover parent folder of this path`)
    }
    return access
  }

  async function managedSpaceIds(person: User): Promise<Set<string>> {
    if (person.account_kind !== 'human' || person.status !== 'active' || person.role === 'secadmin' || person.role === 'auditor') return new Set()
    const [perms, chain] = await Promise.all([
      db.all<{ space_id: string; target_type: string; target_id: string }>(
        "SELECT space_id, target_type, target_id FROM kb_permissions WHERE tenant_id = $1 AND permission = 'manage'",
        [tenantId],
      ),
      store.departmentChain(person.department_id),
    ])
    const deptSet = new Set(chain)
    const out = new Set<string>()
    for (const perm of perms) {
      if ((perm.target_type === 'user' && perm.target_id === person.id)
        || (perm.target_type === 'department' && deptSet.has(perm.target_id))) {
        out.add(perm.space_id)
      }
    }
    return out
  }

  async function managedActiveSpaceIds(person: User): Promise<Set<string>> {
    if (person.account_kind !== 'human' || person.status !== 'active' || person.role === 'secadmin' || person.role === 'auditor') return new Set()
    const [perms, chain] = await Promise.all([
      db.all<{ space_id: string; target_type: string; target_id: string }>(
        `SELECT p.space_id, p.target_type, p.target_id
         FROM kb_permissions p
         INNER JOIN kb_spaces s ON s.id = p.space_id AND s.tenant_id = p.tenant_id
         WHERE p.tenant_id = $1 AND p.permission = 'manage' AND s.archived_at IS NULL`,
        [tenantId],
      ),
      store.departmentChain(person.department_id),
    ])
    const deptSet = new Set(chain)
    const out = new Set<string>()
    for (const perm of perms) {
      if ((perm.target_type === 'user' && perm.target_id === person.id)
        || (perm.target_type === 'department' && deptSet.has(perm.target_id))) {
        out.add(perm.space_id)
      }
    }
    return out
  }

  async function effectiveAccess(person: User, spaceId: string): Promise<KnowledgeAccess> {
    const [perms, profileRefs, space, profileMap] = await Promise.all([
      db.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId]),
      profileKnowledgeForUser(person),
      getSpaceRow(spaceId),
      activeProfileKnowledgeMap(),
    ])
    if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const activeDocPathSet = await existingDocPaths(spaceId, perms.map(rule => normalizeFolderPrefix(rule.path_prefix ?? '')))
    const chain = new Set(await store.departmentChain(person.department_id))
    const read: string[] = []
    const maintain: string[] = []
    let canManage = false
    const sources: KnowledgeAccess['sources'] = []
    const isServiceAccount = person.account_kind === 'service'
    for (const rule of perms) {
      const hit = (!isServiceAccount && rule.target_type === 'tenant' && rule.target_id === tenantId)
        || (!isServiceAccount && rule.target_type === 'department' && chain.has(rule.target_id))
        || (rule.target_type === 'user' && rule.target_id === person.id)
      if (!hit) continue
      const prefix = normalizeFolderPrefix(rule.path_prefix ?? '')
      if (rule.permission === 'manage') {
        canManage = true
        maintain.push(prefix)
      } else if (rule.permission === 'maintain') {
        maintain.push(prefix)
      }
      read.push(prefix)
      const kind: 'space' | 'folder' | 'file' = prefix === '' ? 'space' : (activeDocPathSet.has(prefix.toLowerCase()) ? 'file' : 'folder')
      sources.push({ kind, targetType: rule.target_type, targetId: rule.target_id, pathPrefix: prefix, permission: rule.permission })
    }
    const spaceProfilePrefixes = rowSpaceType(space) === 'project' ? [] : (profileRefs.get(spaceId) ?? [])
    for (const prefix of spaceProfilePrefixes) {
      read.push(prefix)
      const profile = (profileMap.get(spaceId) ?? []).find(item => item.pathPrefix.toLowerCase() === prefix.toLowerCase())
      sources.push({ kind: 'profile', ...(profile === undefined ? {} : { profileId: profile.id, profileName: profile.name }), pathPrefix: prefix, permission: 'read' })
    }
    for (const prefix of maintain) read.push(prefix)
    const readPrefixes = reducePrefixes(read)
    const maintainPrefixes = reducePrefixes(maintain)
    return {
      readPrefixes,
      maintainPrefixes,
      effectiveSyncMode: space.sync_policy === 'auto' || spaceProfilePrefixes.length > 0 ? 'auto' : 'optional',
      hasFolderRules: perms.some(rule => (rule.path_prefix ?? '') !== '') || spaceProfilePrefixes.some(prefix => prefix !== ''),
      canManage,
      permission: canManage ? 'manage' : maintainPrefixes.length > 0 ? 'maintain' : readPrefixes.length > 0 ? 'read' : undefined,
      sources,
    }
  }

  async function listEffectiveSpacePermissions(person: User): Promise<Array<{ id: string; name: string; permission: KbAccessPermission }>> {
    const isServiceAccount = person.account_kind === 'service'
    const [spaces, perms, profileRefs, chain] = await Promise.all([
      db.all<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL ORDER BY name ASC, id ASC', [tenantId]),
      isServiceAccount
        ? db.all<Pick<KbPermissionRow, 'space_id' | 'target_type' | 'target_id' | 'permission'>>(
            "SELECT space_id, target_type, target_id, permission FROM kb_permissions WHERE tenant_id = $1 AND target_type = 'user' AND target_id = $2",
            [tenantId, person.id],
          )
        : db.all<Pick<KbPermissionRow, 'space_id' | 'target_type' | 'target_id' | 'permission'>>(
            'SELECT space_id, target_type, target_id, permission FROM kb_permissions WHERE tenant_id = $1',
            [tenantId],
          ),
      profileKnowledgeForUser(person),
      isServiceAccount ? Promise.resolve([] as string[]) : store.departmentChain(person.department_id),
    ])
    const deptSet = new Set(chain)
    const bestPermBySpace = new Map<string, KbAccessPermission>()
    const upgrade = (spaceId: string, perm: KbAccessPermission): void => {
      const cur = bestPermBySpace.get(spaceId)
      if (cur === undefined || permRank(perm) > permRank(cur)) bestPermBySpace.set(spaceId, perm)
    }
    for (const rule of perms) {
      const hit = (!isServiceAccount && rule.target_type === 'tenant' && rule.target_id === tenantId)
        || (!isServiceAccount && rule.target_type === 'department' && deptSet.has(rule.target_id))
        || (rule.target_type === 'user' && rule.target_id === person.id)
      if (hit) upgrade(rule.space_id, rule.permission)
    }
    const out: Array<{ id: string; name: string; permission: KbAccessPermission }> = []
    for (const space of spaces) {
      if (rowSpaceType(space) !== 'project' && (profileRefs.get(space.id)?.length ?? 0) > 0) {
        upgrade(space.id, 'read')
      }
      const perm = bestPermBySpace.get(space.id)
      if (perm !== undefined) {
        out.push({ id: space.id, name: space.name, permission: perm })
      }
    }
    return out
  }

  async function preloadBlobReadContext(person: User): Promise<{
    readonly deptChain: readonly string[]
    readonly profileRefs: ReadonlyMap<string, string[]>
  }> {
    const [deptChain, profileRefs] = await Promise.all([
      store.departmentChain(person.department_id),
      profileKnowledgeForUser(person),
    ])
    return { deptChain, profileRefs }
  }

  async function canReadBlob(
    person: User,
    digest: string,
    allowedSpaceIds?: ReadonlySet<string>,
    options?: {
      readonly queryDb?: Db
      readonly deptChain?: readonly string[]
      readonly profileRefs?: ReadonlyMap<string, string[]>
    },
  ): Promise<boolean> {
    if (!SHA256_RE.test(digest) || person.status !== 'active' || person.role === 'secadmin') return false
    const q = options?.queryDb ?? db
    if (options?.queryDb !== undefined) {
      const userRow = await q.get<{ status: string }>(
        'SELECT status FROM users WHERE tenant_id = $1 AND id = $2',
        [tenantId, person.id],
      )
      if (userRow?.status !== 'active') return false
    }
    const docSpaces = await q.all<{ space_id: string; rel_path_lower: string; space_type: string | null }>(
      `SELECT DISTINCT d.space_id, d.rel_path_lower, s.space_type
       FROM kb_documents d
       JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
       WHERE d.tenant_id = $1 AND d.sha256 = $2 AND d.deleted_at IS NULL AND s.archived_at IS NULL`,
      [tenantId, digest],
    )
    const scopedDocSpaces = allowedSpaceIds === undefined
      ? docSpaces
      : docSpaces.filter(row => allowedSpaceIds.has(row.space_id))
    if (scopedDocSpaces.length === 0) return false
    const spaceTypeById = new Map<string, KbSpaceType>()
    for (const row of scopedDocSpaces) spaceTypeById.set(row.space_id, row.space_type === 'project' ? 'project' : 'department')
    const candidateIds = [...spaceTypeById.keys()]
    const [perms, chain, profileRefs] = await Promise.all([
      q.all<KbPermissionRow>(
        `SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id IN (${candidateIds.map((_, index) => '$' + String(index + 2)).join(', ')})`,
        [tenantId, ...candidateIds],
      ),
      options?.deptChain !== undefined ? Promise.resolve(options.deptChain) : store.departmentChain(person.department_id),
      options?.profileRefs !== undefined ? Promise.resolve(options.profileRefs) : profileKnowledgeForUser(person),
    ])
    const deptSet = new Set(chain)
    const isService = person.account_kind === 'service'
    const prefixesBySpace = new Map<string, string[]>()
    for (const perm of perms) {
      const hit = (!isService && perm.target_type === 'tenant' && perm.target_id === tenantId)
        || (!isService && perm.target_type === 'department' && deptSet.has(perm.target_id))
        || (perm.target_type === 'user' && perm.target_id === person.id)
      if (!hit) continue
      const list = prefixesBySpace.get(perm.space_id) ?? []
      list.push(normalizeFolderPrefix(perm.path_prefix ?? ''))
      prefixesBySpace.set(perm.space_id, list)
    }
    for (const spaceId of candidateIds) {
      if (spaceTypeById.get(spaceId) === 'project') continue
      const profilePrefixes = profileRefs.get(spaceId)
      if (profilePrefixes !== undefined && profilePrefixes.length > 0) {
        const list = prefixesBySpace.get(spaceId) ?? []
        for (const prefix of profilePrefixes) list.push(normalizeFolderPrefix(prefix))
        prefixesBySpace.set(spaceId, list)
      }
    }
    for (const row of scopedDocSpaces) {
      const prefixes = prefixesBySpace.get(row.space_id)
      if (prefixes === undefined || prefixes.length === 0) continue
      if (prefixes.some(prefix => matchPathPrefix(row.rel_path_lower, prefix.toLowerCase()))) return true
    }
    return false
  }

  return {
    ...manage,
    resolveUserSpaces,
    effectiveAccess,
    listEffectiveSpacePermissions,
    managedSpaceIds,
    managedActiveSpaceIds,
    toManagedSpaces,
    requireSpaceAccess,
    assertPathPermission,
    assertFolderParentPermission,
    preloadBlobReadContext,
    canReadBlob,
  }
}

export type KnowledgePermissionOps = ReturnType<typeof createKnowledgePermissionOps>
