import type { AppContext } from '../app-context.ts'
import { str } from '../app-helpers.ts'
import { normalizeUserAttributes } from '../attributes.ts'
import { isRunnerOnline } from '../automation-store.ts'
import { HttpError, readJsonObject, type Router, sendJson } from '../http.ts'
import type { Store } from '../store.ts'

export function registerAdminServiceAccountsRoutes(router: Router, app: AppContext): void {
  const { store, knowledgeStore, composer, automationStore } = app
  const { requireFullRead, requireSystemWrite, assertServiceAccountEmailHeadersCompatible } = app.guards

  router.get('/admin/api/service-accounts', async (ctx) => {
    await requireFullRead(ctx)
    const [accounts, jobs, humans, depts] = await Promise.all([
      store.listServiceAccounts(),
      automationStore.listJobs(),
      store.users(),
      store.departments(),
    ])
    const humanById = new Map(humans.map(u => [u.id, u]))
    const deptById = new Map(depts.map(d => [d.id, d.name]))
    const jobCountByOwner = new Map<string, number>()
    for (const job of jobs) jobCountByOwner.set(job.owner_user_id, (jobCountByOwner.get(job.owner_user_id) ?? 0) + 1)
    sendJson(ctx.res, 200, accounts.map(acc => ({
      ...acc,
      ownerName: acc.owner_user_id !== null ? humanById.get(acc.owner_user_id)?.name ?? acc.owner_user_id : null,
      departmentName: acc.department_id !== null ? deptById.get(acc.department_id) ?? null : null,
      departmentMissing: acc.department_id !== null && !deptById.has(acc.department_id),
      jobCount: jobCountByOwner.get(acc.id) ?? 0,
    })))
  })

  router.post('/admin/api/service-accounts', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const name = str(body['name'], 'name')
    const ownerUserId = str(body['ownerUserId'], 'ownerUserId')
    const departmentId = typeof body['departmentId'] === 'string' && body['departmentId'].trim() !== '' ? body['departmentId'].trim() : null
    const attributes = body['attributes'] !== undefined ? normalizeUserAttributes(body['attributes']) : undefined
    await assertServiceAccountEmailHeadersCompatible({
      id: '__pending_service_account__',
      department_id: departmentId,
      account_kind: 'service',
    })
    const created = await store.createServiceAccount({
      name,
      ownerUserId,
      departmentId,
      ...(attributes !== undefined ? { attributes } : {}),
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'service_account.created', target: created.id, detail: { name, ownerUserId, departmentId } })
    sendJson(ctx.res, 201, created)
  })

  router.patch('/admin/api/service-accounts/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const before = await store.user(id)
    if (before === undefined || before.account_kind !== 'service') throw new HttpError(404, 'service_account_not_found')
    const body = await readJsonObject(ctx.req)
    const patch: Parameters<Store['updateServiceAccount']>[1] = {}
    if (body['name'] !== undefined) patch.name = str(body['name'], 'name')
    if (body['departmentId'] !== undefined) patch.departmentId = typeof body['departmentId'] === 'string' && body['departmentId'].trim() !== '' ? body['departmentId'].trim() : null
    if (body['ownerUserId'] !== undefined) patch.ownerUserId = str(body['ownerUserId'], 'ownerUserId')
    if (body['status'] !== undefined) {
      if (body['status'] !== 'active' && body['status'] !== 'disabled') throw new HttpError(400, 'invalid_status')
      patch.status = body['status']
    }
    if (body['attributes'] !== undefined) patch.attributes = normalizeUserAttributes(body['attributes'])
    const nextStatus = patch.status ?? before.status
    if (nextStatus === 'active') {
      await assertServiceAccountEmailHeadersCompatible({
        id: before.id,
        department_id: patch.departmentId !== undefined ? patch.departmentId : before.department_id,
        account_kind: 'service',
      })
    }
    const updated = await store.updateServiceAccount(id, patch)
    if (patch.status === 'disabled') {
      await automationStore.pauseAndRevokeForOffboard(id)
    }
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'service_account.updated', target: id, detail: { status: updated.status, ownerUserId: updated.owner_user_id } })
    sendJson(ctx.res, 200, updated)
  })

  router.post('/admin/api/service-accounts/:id/transfer', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const body = await readJsonObject(ctx.req)
    const newOwnerUserId = str(body['ownerUserId'], 'ownerUserId')
    const updated = await store.updateServiceAccount(id, { ownerUserId: newOwnerUserId })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'service_account.transferred', target: id, detail: { ownerUserId: newOwnerUserId } })
    sendJson(ctx.res, 200, updated)
  })

  router.get('/admin/api/service-accounts/:id/summary', async (ctx) => {
    await requireFullRead(ctx)
    const id = ctx.params['id'] ?? ''
    const acc = await store.user(id)
    if (acc === undefined || acc.account_kind !== 'service') {
      throw new HttpError(404, 'service_account_not_found')
    }
    const now = Date.now()
    const [
      depts,
      owner,
      allProfiles,
      allBindings,
      ownerJobs,
      kbSpaces,
      allRunners,
      activeByRunner,
      desired,
      dispatch,
    ] = await Promise.all([
      store.departments(),
      acc.owner_user_id !== null ? store.user(acc.owner_user_id) : Promise.resolve(undefined),
      store.profiles(),
      store.bindings(),
      automationStore.listJobs({ ownerUserId: acc.id }),
      knowledgeStore.listEffectiveSpacePermissions(acc),
      automationStore.listRunners(),
      automationStore.listActiveRunCountsByRunner(),
      composer.compose(acc).catch((_composeErr: unknown) => {
        // Preview composition may fail when no model routes exist; summary still returns profile & KB metadata.
        return undefined
      }),
      automationStore.diagnoseRunnerDispatch({
        ownerDeptId: acc.department_id,
        ownerStatus: acc.status,
        requiredLabels: [],
        now,
      }),
    ])
    const deptById = new Map(depts.map((d) => [d.id, d]))
    const deptChain = acc.department_id !== null ? await store.departmentChain(acc.department_id) : []
    const deptChainSet = new Set(deptChain)
    const profileById = new Map(allProfiles.map((p) => [p.id, p]))
    const effectiveProfiles: Array<{ id: string; name: string; sourceType: 'tenant' | 'department' | 'user'; sourceName: string | null }> = []
    const seenProfileIds = new Set<string>()
    for (const b of allBindings) {
      const prof = profileById.get(b.profile_id)
      if (prof === undefined || prof.archived_at !== null) continue
      let matched = false
      let sourceName: string | null = null
      if (b.target_type === 'tenant') {
        matched = true
      } else if (b.target_type === 'department' && b.target_id !== null && deptChainSet.has(b.target_id)) {
        matched = true
        sourceName = deptById.get(b.target_id)?.name ?? b.target_id
      } else if (b.target_type === 'user' && b.target_id === acc.id) {
        matched = true
      }
      if (!matched || seenProfileIds.has(prof.id)) continue
      seenProfileIds.add(prof.id)
      effectiveProfiles.push({
        id: prof.id,
        name: prof.name,
        sourceType: b.target_type,
        sourceName,
      })
    }

    const matchedRunners = allRunners
      .filter((r) => r.status !== 'revoked' && (r.department_id === null || r.department_id === '' || deptChainSet.has(r.department_id)))
      .map((r) => ({
        id: r.id,
        name: r.name,
        status: r.status,
        online: isRunnerOnline(r, now),
        departmentId: r.department_id,
        departmentName: r.department_id !== null ? (deptById.get(r.department_id)?.name ?? null) : null,
        labels: JSON.parse(r.labels_json) as string[],
        maxConcurrency: r.max_concurrency,
        activeRuns: activeByRunner.get(r.id) ?? 0,
      }))

    const jobs = ownerJobs.map((j) => ({
      id: j.id,
      name: j.name,
      enabled: j.enabled === 1,
      scheduleKind: j.schedule_kind,
      scheduleExpr: j.schedule_expr,
      timeZone: j.time_zone,
      nextRunAt: j.next_run_at,
      lastRunStatus: j.last_run_status,
    }))

    const modelIds = desired?.models?.providers !== undefined
      ? [...new Set(Object.values(desired.models.providers).flatMap((route) => route.models.map((m) => m.id)))]
      : []
    const mcpNames = (desired?.mcp ?? []).map((m) => m.name)
    const skillIds = (desired?.skills ?? []).map((s) => s.name)

    sendJson(ctx.res, 200, {
      account: {
        ...acc,
        ownerName: owner?.name ?? acc.owner_user_id,
        departmentName: acc.department_id !== null ? (deptById.get(acc.department_id)?.name ?? null) : null,
        departmentMissing: acc.department_id !== null && acc.department_id !== '' && !deptById.has(acc.department_id),
        jobCount: jobs.length,
      },
      effectiveProfiles,
      capabilities: {
        models: modelIds,
        mcps: mcpNames,
        skills: skillIds,
      },
      kbSpaces,
      jobs,
      dispatch,
      runners: matchedRunners,
    })
  })
}
