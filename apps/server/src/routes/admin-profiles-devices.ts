import type { AppContext } from '../app-context.ts'
import { bindingTarget, parseBoundedInt, parseJsonUnknown, redactProfileSpec, str } from '../app-helpers.ts'
import { isSerializationFailure } from '../db.ts'
import { HttpError, readJson, type Router, sendJson } from '../http.ts'
import { type ProfileSpec, validateProfileSpec } from '@dsmatrix/protocol'

export function registerAdminProfilesDevicesRoutes(router: Router, app: AppContext): void {
  const { db, revisionNotifier, store, auth, market, knowledgeStore, webWorkspaceStore, composer, browserGateway, automationStore, webProxy } = app
  const { requireSecurityWrite, admin, assertProfileSpecCompatibleWithServiceAccounts, assertBindingsCompatibleWithServiceAccounts, currentProfileSpec } = app.guards
  const { cancelPendingEscalationForWorkspace } = app.workspace

  router.get('/admin/api/profiles', async (ctx) => {
    await admin(ctx, false)
    const profiles = await store.profiles({ includeArchived: ctx.url.searchParams.get('includeArchived') === '1' })
    sendJson(ctx.res, 200, profiles.map(profile => ({ ...profile, spec: redactProfileSpec(profile.spec) })))
  })

  router.post('/admin/api/profiles', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { name?: unknown; description?: unknown; spec?: unknown }
    if (body.spec !== undefined && typeof body.spec === 'object' && body.spec !== null && !Array.isArray(body.spec)) {
      const checked = validateProfileSpec(body.spec)
      if (checked.ok) await knowledgeStore.assertProfileKnowledgeAllowed(checked.value.knowledgeLibrary)
    }
    const profile = await store.createProfile({ name: str(body.name, 'name'), ...typeof body.description === 'string' && { description: body.description }, spec: body.spec ?? {} }, me.id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.created', target: profile.id })
    sendJson(ctx.res, 200, profile)
  })

  router.get('/admin/api/profiles/:id', async (ctx) => {
    await admin(ctx, false)
    const profile = await store.profile(ctx.params['id'] ?? '')
    if (profile === undefined) throw new HttpError(404, 'profile_not_found')
    const versions = await store.profileVersions(profile.id)
    sendJson(ctx.res, 200, { ...profile, versions: versions.map(version => ({ ...version, spec: redactProfileSpec(version.spec) })) })
  })

  function profileKnowledgeSpaceIds(spec: ProfileSpec | undefined): string[] {
    if (spec?.knowledgeLibrary === undefined) return []
    return spec.knowledgeLibrary.map(entry => typeof entry === 'string' ? entry : entry.spaceId)
  }

  router.put('/admin/api/profiles/:id', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const body = await readJson(ctx.req) as { spec?: unknown; note?: unknown; name?: unknown; description?: unknown; baseVersion?: unknown }
    if (body.baseVersion !== undefined && (typeof body.baseVersion !== 'number' || !Number.isInteger(body.baseVersion) || body.baseVersion < 1)) {
      throw new HttpError(400, 'invalid_base_version')
    }
    let nextKnowledgeLibrary: ProfileSpec['knowledgeLibrary']
    let nextValidatedSpec: ProfileSpec | undefined
    if (body.spec !== undefined && typeof body.spec === 'object' && body.spec !== null && !Array.isArray(body.spec)) {
      const checked = validateProfileSpec(body.spec)
      if (checked.ok) {
        await knowledgeStore.assertProfileKnowledgeAllowed(checked.value.knowledgeLibrary)
        nextKnowledgeLibrary = checked.value.knowledgeLibrary
        nextValidatedSpec = checked.value
      }
    }
    if (nextValidatedSpec !== undefined) {
      await assertProfileSpecCompatibleWithServiceAccounts(profileId, nextValidatedSpec)
    }
    const prevSpec = await currentProfileSpec(profileId)
    const profile = await store.updateProfile(profileId, {
      spec: body.spec ?? {}, ...typeof body.note === 'string' && { note: body.note.slice(0, 500) },
      ...typeof body.name === 'string' && { name: body.name }, ...typeof body.description === 'string' && { description: body.description },
      ...body.baseVersion !== undefined && { baseVersion: body.baseVersion },
    }, me.id, { restoreMcpCredentials: true })
    if (JSON.stringify(prevSpec?.knowledgeLibrary ?? []) !== JSON.stringify(nextKnowledgeLibrary ?? [])) {
      const affectedSpaceIds = [
        ...profileKnowledgeSpaceIds(prevSpec),
        ...profileKnowledgeSpaceIds(nextKnowledgeLibrary !== undefined ? { knowledgeLibrary: nextKnowledgeLibrary } : undefined),
      ]
      await knowledgeStore.bumpMinIncrementalRevisions(affectedSpaceIds)
    }
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.updated', target: profile.id, detail: { version: profile.current_version } })
    sendJson(ctx.res, 200, profile)
  })

  router.post('/admin/api/profiles/:id/rollback', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const body = await readJson(ctx.req) as { version?: unknown }
    const [prevSpec, versions] = await Promise.all([currentProfileSpec(profileId), store.profileVersions(profileId)])
    const target = versions.find(entry => entry.version === body.version)
    if (target === undefined) throw new HttpError(404, 'version_not_found')
    await knowledgeStore.assertProfileKnowledgeAllowed(target.spec.knowledgeLibrary)
    await assertProfileSpecCompatibleWithServiceAccounts(profileId, target.spec)
    const profile = await store.updateProfile(profileId, { spec: target.spec, note: 'rollback to v' + String(target.version) }, me.id)
    if (JSON.stringify(prevSpec?.knowledgeLibrary ?? []) !== JSON.stringify(target.spec.knowledgeLibrary ?? [])) {
      await knowledgeStore.bumpMinIncrementalRevisions([
        ...profileKnowledgeSpaceIds(prevSpec),
        ...profileKnowledgeSpaceIds(target.spec),
      ])
    }
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.rolled-back', target: profile.id, detail: { to: target.version, version: profile.current_version } })
    sendJson(ctx.res, 200, profile)
  })

  router.post('/admin/api/profiles/:id/archive', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const prevSpec = await currentProfileSpec(profileId)
    const profile = await store.archiveProfile(profileId)
    await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(prevSpec))
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.archived', target: profile.id, detail: { name: profile.name } })
    sendJson(ctx.res, 200, profile)
  })

  router.post('/admin/api/profiles/:id/restore', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const candidateSpec = await currentProfileSpec(profileId)
    await assertProfileSpecCompatibleWithServiceAccounts(profileId, candidateSpec)
    const profile = await store.restoreProfile(profileId)
    await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(candidateSpec))
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.restored', target: profile.id, detail: { name: profile.name } })
    sendJson(ctx.res, 200, profile)
  })

  router.post('/admin/api/profiles/validate', async (ctx) => {
    await admin(ctx, false)
    const result = validateProfileSpec(await readJson(ctx.req))
    sendJson(ctx.res, 200, result.ok ? { ok: true } : result)
  })

  router.get('/admin/api/bindings', async (ctx) => { await admin(ctx, false); sendJson(ctx.res, 200, await store.bindings()) })

  router.post('/admin/api/bindings', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { profileId?: unknown; targetType?: unknown; targetId?: unknown; priority?: unknown }
    const target = bindingTarget(body.targetType, body.targetId)
    const profileId = str(body.profileId, 'profile')
    await assertBindingsCompatibleWithServiceAccounts([profileId], [target])
    const spec = await currentProfileSpec(profileId)
    const binding = await store.bind({
      profileId, targetType: target.type, targetId: target.id,
      ...typeof body.priority === 'number' && { priority: body.priority },
    }, me.id)
    await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(spec))
    sendJson(ctx.res, 200, binding)
  })

  router.put('/admin/api/bindings', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { profileId?: unknown; targets?: unknown; target?: { type?: unknown; id?: unknown }; profileIds?: unknown; baseIds?: unknown }
    if (!Array.isArray(body.baseIds)) throw new HttpError(400, 'invalid_bindings')
    const baseIds = body.baseIds.map(id => str(id, 'binding_id'))
    const selection = Array.isArray(body.targets) && body.profileIds === undefined
      ? { profileId: str(body.profileId, 'profile'), targets: body.targets.map((target: { type?: unknown; id?: unknown } | null) => bindingTarget(target?.type, target?.id)) }
      : Array.isArray(body.profileIds) && body.targets === undefined && body.target?.type !== 'tenant'
        ? { target: bindingTarget(body.target?.type, body.target?.id), profileIds: body.profileIds.map(id => str(id, 'profile')) }
        : undefined
    if (selection === undefined) throw new HttpError(400, 'invalid_bindings')
    if (selection.profileId !== undefined) {
      await assertBindingsCompatibleWithServiceAccounts([selection.profileId], selection.targets)
    } else {
      await assertBindingsCompatibleWithServiceAccounts(selection.profileIds, [selection.target])
    }
    const affectedProfileIds = new Set<string>()
    if (selection.profileId !== undefined) {
      affectedProfileIds.add(selection.profileId)
    } else {
      for (const pid of selection.profileIds) affectedProfileIds.add(pid)
      const currentBindings = await store.bindings()
      for (const b of currentBindings) {
        if (b.target_type === selection.target.type && b.target_id === selection.target.id) affectedProfileIds.add(b.profile_id)
      }
    }
    try {
      await store.replaceBindings(selection, baseIds, me.id)
    } catch (error) {
      if (isSerializationFailure(error)) throw new HttpError(409, 'binding_conflict')
      throw error
    }
    const affectedSpaces: string[] = []
    for (const pid of affectedProfileIds) {
      const spec = await currentProfileSpec(pid)
      affectedSpaces.push(...profileKnowledgeSpaceIds(spec))
    }
    await knowledgeStore.bumpMinIncrementalRevisions(affectedSpaces)
    sendJson(ctx.res, 200, { ok: true })
  })

  router.delete('/admin/api/bindings/:id', async (ctx) => {
    const me = await admin(ctx)
    const bindingId = ctx.params['id'] ?? ''
    const existingBinding = (await store.bindings()).find(b => b.id === bindingId)
    await store.unbind(bindingId, me.id)
    if (existingBinding !== undefined) {
      const spec = await currentProfileSpec(existingBinding.profile_id)
      await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(spec))
    }
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/devices', async (ctx) => {
    await admin(ctx, false)
    const paged = ctx.url.searchParams.get('paged') === '1'
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 1_000_000)
    const statusFilter = ctx.url.searchParams.get('status')?.trim() ?? ''
    const stateFilter = ctx.url.searchParams.get('state')?.trim() ?? ''
    const userIdFilter = ctx.url.searchParams.get('userId')?.trim() ?? ''
    const includeSummary = ctx.url.searchParams.get('includeSummary') === '1'
    const q = ctx.url.searchParams.get('q')?.trim().toLowerCase() ?? ''
    const offlineCutoff = Date.now() - 3 * 86_400_000
    const params: Array<string | number> = [store.tenantId]
    let whereSql = 'd.tenant_id = $1'
    const needsInSyncFilter = paged && (stateFilter === 'current' || stateFilter === 'pending')
    if (paged) {
      if (stateFilter === 'left') {
        whereSql += " AND d.status = 'left'"
      } else if (stateFilter === 'evicted') {
        whereSql += " AND d.status = 'evicted'"
      } else if (stateFilter === 'revoked') {
        whereSql += " AND d.status NOT IN ('active', 'left', 'evicted')"
      } else if (stateFilter === 'personal') {
        whereSql += " AND d.status = 'active' AND d.mode = 'personal'"
      } else if (stateFilter === 'attention') {
        whereSql += " AND d.status = 'active' AND (d.mode IS NULL OR d.mode <> 'personal') AND d.applied_result IN ('failed', 'partial')"
      } else if (stateFilter === 'offline') {
        params.push(offlineCutoff)
        whereSql += " AND d.status = 'active' AND (d.mode IS NULL OR d.mode <> 'personal') AND (d.applied_result IS NULL OR d.applied_result NOT IN ('failed', 'partial')) AND d.last_seen_at < $" + String(params.length)
      } else if (stateFilter === 'current' || stateFilter === 'pending') {
        params.push(offlineCutoff)
        whereSql += " AND d.status = 'active' AND (d.mode IS NULL OR d.mode <> 'personal') AND (d.applied_result IS NULL OR d.applied_result NOT IN ('failed', 'partial')) AND d.last_seen_at >= $" + String(params.length)
      } else if (statusFilter === 'active' || statusFilter === 'revoked' || statusFilter === 'left' || statusFilter === 'evicted') {
        params.push(statusFilter)
        whereSql += ' AND d.status = $' + String(params.length)
      }
      if (userIdFilter !== '') {
        params.push(userIdFilter)
        whereSql += ' AND d.user_id = $' + String(params.length)
      }
      if (q !== '') {
        const escaped = q.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')
        params.push('%' + escaped + '%')
        const p = '$' + String(params.length)
        whereSql += ` AND (LOWER(COALESCE(d.hostname, '')) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(u.name, '')) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(u.email, '')) LIKE ${p} ESCAPE '!')`
      }
    }
    const baseSelect = 'SELECT d.id AS id, d.user_id AS user_id, u.name AS user_name, d.platform AS platform, d.arch AS arch, d.hostname AS hostname, d.client_version AS client_version, d.dsh_version AS dsh_version, d.status AS status, d.applied_revision AS applied_revision, d.applied_result AS applied_result, d.applied_problems AS applied_problems, d.applied_at AS applied_at, d.served_revision AS served_revision, d.last_seen_at AS last_seen_at, d.created_at AS created_at, d.mode AS mode, d.protocol AS protocol, d.device_kind AS device_kind, d.remote_dispatch_enabled AS remote_dispatch_enabled, d.agent_runtime AS agent_runtime, d.applied_fingerprint AS applied_fingerprint FROM devices d LEFT JOIN users u ON u.id = d.user_id AND u.tenant_id = d.tenant_id WHERE ' + whereSql
    let rawRows: Array<Record<string, unknown>>
    let totalCount = 0
    let precomputedExpected: Map<string, string> | undefined
    if (needsInSyncFilter) {
      const candidates = await db.all<Record<string, unknown>>(`${baseSelect} ORDER BY d.last_seen_at DESC, d.id ASC`, params)
      const fpInputs = candidates.map(row => ({
        id: String(row['id']),
        user_id: String(row['user_id']),
        protocol: row['protocol'] === null || row['protocol'] === undefined ? null : Number(row['protocol']),
        device_kind: row['device_kind'] === null || row['device_kind'] === undefined ? null : String(row['device_kind']),
        remote_dispatch_enabled: row['remote_dispatch_enabled'] === null || row['remote_dispatch_enabled'] === undefined ? 0 : Number(row['remote_dispatch_enabled']),
        applied_fingerprint: row['applied_fingerprint'] === null || row['applied_fingerprint'] === undefined ? null : String(row['applied_fingerprint']),
      }))
      precomputedExpected = await composer.expected(fpInputs)
      const matched = candidates.filter((row) => {
        const isCurrent = row['applied_result'] === 'applied'
          && row['applied_fingerprint'] !== null
          && row['applied_fingerprint'] === precomputedExpected?.get(String(row['id']))
        return stateFilter === 'current' ? isCurrent : !isCurrent
      })
      totalCount = matched.length
      rawRows = matched.slice(offset, offset + limit)
    } else {
      const [fetchedRows, countRow] = await Promise.all([
        db.all<Record<string, unknown>>(
          paged ? `${baseSelect} ORDER BY d.last_seen_at DESC, d.id ASC LIMIT ${String(limit)} OFFSET ${String(offset)}` : `${baseSelect} ORDER BY d.last_seen_at DESC`,
          params,
        ),
        paged ? db.get<{ n: number }>('SELECT COUNT(*) AS n FROM devices d LEFT JOIN users u ON u.id = d.user_id AND u.tenant_id = d.tenant_id WHERE ' + whereSql, params) : Promise.resolve(undefined),
      ])
      rawRows = fetchedRows
      totalCount = paged ? Number(countRow?.n ?? 0) : fetchedRows.length
    }
    const computeRolloutSummary = async () => {
      const activeRows = await db.all<{
        id: string; user_id: string; mode: string | null; protocol: number | null; device_kind: string | null; remote_dispatch_enabled: number | null; applied_result: string | null; applied_fingerprint: string | null; last_seen_at: number
      }>(
        "SELECT id, user_id, mode, protocol, device_kind, remote_dispatch_enabled, applied_result, applied_fingerprint, last_seen_at FROM devices WHERE tenant_id = $1 AND status = 'active'",
        [store.tenantId],
      )
      const summary = { current: 0, pending: 0, attention: 0, offline: 0, personal: 0 }
      const onlineCandidates: Array<{ id: string; user_id: string; protocol: number | null; device_kind: string | null; remote_dispatch_enabled: number | null; applied_result: string | null; applied_fingerprint: string | null }> = []
      for (const row of activeRows) {
        if (row.mode === 'personal') { summary.personal += 1; continue }
        if (row.applied_result === 'failed' || row.applied_result === 'partial') { summary.attention += 1; continue }
        if (Number(row.last_seen_at) < offlineCutoff) { summary.offline += 1; continue }
        onlineCandidates.push(row)
      }
      if (onlineCandidates.length > 0) {
        const expectedMap = await composer.expected(onlineCandidates)
        for (const row of onlineCandidates) {
          if (row.applied_result === 'applied' && row.applied_fingerprint !== null && row.applied_fingerprint === expectedMap.get(row.id)) {
            summary.current += 1
          } else {
            summary.pending += 1
          }
        }
      }
      return summary
    }
    const fingerprints = rawRows
      .filter(row => row['status'] === 'active')
      .map(row => ({
        id: String(row['id']),
        user_id: String(row['user_id']),
        protocol: row['protocol'] === null || row['protocol'] === undefined ? null : Number(row['protocol']),
        device_kind: row['device_kind'] === null || row['device_kind'] === undefined ? null : String(row['device_kind']),
        remote_dispatch_enabled: row['remote_dispatch_enabled'] === null || row['remote_dispatch_enabled'] === undefined ? 0 : Number(row['remote_dispatch_enabled']),
        applied_fingerprint: row['applied_fingerprint'] === null || row['applied_fingerprint'] === undefined ? null : String(row['applied_fingerprint']),
      }))
    const rows = rawRows.map(({ applied_fingerprint: _fp, ...rest }) => rest)
    const activeUserIds = [...new Set(
      rows
        .filter(r => r['status'] === 'active' && r['mode'] !== 'personal')
        .map(r => String(r['user_id'] ?? ''))
        .filter(Boolean),
    )]
    const [expected, users, allBindings, allDepartments, profileSummaries, rolloutSummary] = await Promise.all([
      precomputedExpected !== undefined ? Promise.resolve(precomputedExpected) : composer.expected(fingerprints),
      paged ? (activeUserIds.length === 0 ? Promise.resolve([]) : store.usersByIds(activeUserIds)) : store.users(),
      store.bindings(),
      store.departments(),
      db.all<{ id: string; name: string; current_version: number }>(
        'SELECT id, name, current_version FROM profiles WHERE tenant_id = $1 AND archived_at IS NULL', [store.tenantId]),
      paged && includeSummary ? computeRolloutSummary() : Promise.resolve(undefined),
    ])
    const inSync = new Map(fingerprints.map(row => [row.id, row.applied_fingerprint !== null && row.applied_fingerprint === expected.get(row.id)]))
    const userById = new Map(users.map(u => [u.id, u]))
    const departmentById = new Map(allDepartments.map(d => [d.id, d]))
    const profileById = new Map(profileSummaries.map(p => [p.id, { id: p.id, name: p.name, version: p.current_version }]))
    const tenantBindings = allBindings.filter(b => b.target_type === 'tenant')
    const bindingsByDept = new Map<string, typeof allBindings>()
    const bindingsByUser = new Map<string, typeof allBindings>()
    for (const binding of allBindings) {
      if (binding.target_type === 'department') {
        const list = bindingsByDept.get(binding.target_id) ?? []
        list.push(binding)
        bindingsByDept.set(binding.target_id, list)
      } else if (binding.target_type === 'user') {
        const list = bindingsByUser.get(binding.target_id) ?? []
        list.push(binding)
        bindingsByUser.set(binding.target_id, list)
      }
    }
    const profilesByUser = new Map<string, Array<{ id: string; name: string; version: number }>>()
    for (const userId of activeUserIds) {
      const person = userById.get(userId)
      if (!person) continue
      const chain: string[] = []
      let current = person.department_id
      while (current !== null && departmentById.has(current) && !chain.includes(current)) {
        chain.unshift(current)
        current = departmentById.get(current)?.parent_id ?? null
      }
      const ordered = [
        ...tenantBindings,
        ...chain.flatMap(dep => bindingsByDept.get(dep) ?? []),
        ...(bindingsByUser.get(person.id) ?? []),
      ]
      const resolved: Array<{ id: string; name: string; version: number }> = []
      const seen = new Set<string>()
      for (const binding of ordered) {
        if (seen.has(binding.profile_id)) continue
        const entry = profileById.get(binding.profile_id)
        if (entry === undefined) continue
        seen.add(binding.profile_id)
        resolved.push(entry)
      }
      profilesByUser.set(userId, resolved)
    }
    const formatted = rows.map(row => ({
      ...row,
      applied_problems: typeof row['applied_problems'] === 'string' ? parseJsonUnknown(row['applied_problems']) : [],
      agent_runtime: typeof row['agent_runtime'] === 'string' ? parseJsonUnknown(row['agent_runtime']) : null,
      in_sync: inSync.get(String(row['id'])) === true,
      profiles: row['status'] === 'active' && row['mode'] !== 'personal' && typeof row['user_id'] === 'string'
        ? (profilesByUser.get(row['user_id']) ?? [])
        : [],
    }))
    if (paged) {
      sendJson(ctx.res, 200, {
        items: formatted,
        total: totalCount,
        hasMore: offset + formatted.length < totalCount,
        ...(rolloutSummary !== undefined ? { rolloutSummary } : {}),
      })
      return
    }
    sendJson(ctx.res, 200, formatted)
  })

  router.post('/admin/api/devices/:id/revoke', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const devRow = await db.get<{ device_kind: string | null; user_id: string }>(
      'SELECT device_kind, user_id FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, id],
    )
    if ((await db.run("UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2", [store.tenantId, id])) === 0) throw new HttpError(404, 'device_not_found')
    await auth.revokeDeviceSessions(id, 'device_revoked')
    await automationStore.cancelRunsForWorkspaceOrDevice({ deviceId: id, reason: 'device_revoked' })
    await browserGateway.closeByDevice(id).catch(() => undefined)
    if (devRow?.device_kind === 'web_managed') {
      const ws = await webWorkspaceStore.getWorkspaceByUser(devRow.user_id)
      if (ws !== undefined && ws.device_id === id) {
        await cancelPendingEscalationForWorkspace(ws.id, 'device_revoked')
        await webProxy.sleepWorkspace(ws).catch(() => undefined)
        await webWorkspaceStore.updateWorkspace(ws.id, { deviceId: null, pendingWorkspaceKind: null })
      }
    }
    // The device's gateway key stops working now, wherever a copy of it went.
    await composer.revokeDeviceKey(id)
    await knowledgeStore.revokeDeviceToken(id)
    await market.revokeSkillDeviceToken(id)
    revisionNotifier.notify('device_revoked')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'device.revoked', target: id })
    sendJson(ctx.res, 200, { ok: true })
  })
}
