import { parseJsonUnknown } from './app-helpers.ts'
import type { Composer } from './compose.ts'
import type { Db } from './db.ts'
import type { Store } from './store.ts'
import type { WebWorkspaceRecord } from '@dsmatrix/protocol'

export interface EffectiveProfileRef {
  id: string
  name: string
  version: number
}

export interface WorkspaceDeviceSyncSummary {
  deviceId: string
  status: string
  appliedRevision: number | null
  servedRevision: number | null
  appliedResult: string | null
  appliedProblems: string[]
  appliedAt: number | null
  lastSeenAt: number
  inSync: boolean
  profiles: EffectiveProfileRef[]
}

export async function resolveEffectiveProfilesByUserIds(
  db: Db,
  store: Store,
  userIds: readonly string[],
): Promise<Map<string, EffectiveProfileRef[]>> {
  const uniqueIds = [...new Set(userIds.filter(Boolean))]
  const profilesByUser = new Map<string, EffectiveProfileRef[]>()
  if (uniqueIds.length === 0) return profilesByUser

  const [users, allBindings, allDepartments, profileSummaries] = await Promise.all([
    store.usersByIds(uniqueIds),
    store.bindings(),
    store.departments(),
    db.all<{ id: string; name: string; current_version: number }>(
      'SELECT id, name, current_version FROM profiles WHERE tenant_id = $1 AND archived_at IS NULL',
      [store.tenantId],
    ),
  ])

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

  for (const userId of uniqueIds) {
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
    const resolved: EffectiveProfileRef[] = []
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

  return profilesByUser
}

interface LinkedWorkspaceDeviceRow {
  id: string
  user_id: string
  status: string
  applied_revision: number | null
  applied_result: string | null
  applied_problems: string | null
  applied_at: number | null
  served_revision: number | null
  last_seen_at: number
  protocol: number | null
  device_kind: string | null
  remote_dispatch_enabled: number | null
  applied_fingerprint: string | null
}

export async function attachWorkspaceDeviceSync<T extends WebWorkspaceRecord>(
  db: Db,
  store: Store,
  composer: Composer,
  workspaces: readonly T[],
): Promise<Array<T & { deviceSync: WorkspaceDeviceSyncSummary | null }>> {
  const linkedDeviceIds = [...new Set(
    workspaces.map(ws => ws.deviceId).filter((id): id is string => typeof id === 'string' && id !== ''),
  )]
  if (linkedDeviceIds.length === 0) {
    return workspaces.map(ws => ({ ...ws, deviceSync: null }))
  }

  const placeholders = linkedDeviceIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
  const linkedDevices = await db.all<LinkedWorkspaceDeviceRow>(
    `SELECT id, user_id, status, applied_revision, applied_result, applied_problems, applied_at, served_revision, last_seen_at, protocol, device_kind, remote_dispatch_enabled, applied_fingerprint
     FROM devices
     WHERE tenant_id = $1 AND id IN (${placeholders})`,
    [store.tenantId, ...linkedDeviceIds],
  )
  const deviceById = new Map(linkedDevices.map(d => [d.id, d]))
  const activeLinked = linkedDevices.filter(d => d.status === 'active')
  const [expectedMap, profilesByUser] = await Promise.all([
    activeLinked.length > 0
      ? composer.expected(activeLinked.map(d => ({
          id: d.id,
          user_id: d.user_id,
          protocol: d.protocol,
          device_kind: d.device_kind,
          remote_dispatch_enabled: d.remote_dispatch_enabled ?? 0,
          applied_fingerprint: d.applied_fingerprint,
        })))
      : Promise.resolve(new Map<string, string>()),
    resolveEffectiveProfilesByUserIds(db, store, activeLinked.map(d => d.user_id)),
  ])

  return workspaces.map((ws) => {
    const dev = ws.deviceId ? deviceById.get(ws.deviceId) : undefined
    if (!dev) return { ...ws, deviceSync: null }
    const rawProblems = typeof dev.applied_problems === 'string' ? parseJsonUnknown(dev.applied_problems) : []
    const appliedProblems = Array.isArray(rawProblems)
      ? rawProblems.filter((item): item is string => typeof item === 'string')
      : []
    const inSync = dev.status === 'active'
      && dev.applied_result === 'applied'
      && dev.applied_fingerprint !== null
      && dev.applied_fingerprint === expectedMap.get(dev.id)
    return {
      ...ws,
      deviceSync: {
        deviceId: dev.id,
        status: dev.status,
        appliedRevision: dev.applied_revision === null ? null : Number(dev.applied_revision),
        servedRevision: dev.served_revision === null ? null : Number(dev.served_revision),
        appliedResult: dev.applied_result,
        appliedProblems,
        appliedAt: dev.applied_at === null ? null : Number(dev.applied_at),
        lastSeenAt: Number(dev.last_seen_at),
        inSync,
        profiles: dev.status === 'active' ? (profilesByUser.get(dev.user_id) ?? []) : [],
      },
    }
  })
}
