/**
 * Leader-locked automation scheduler loop: dispatches due `scheduled_jobs`
 * and reclaims expired `task_runs` leases across PostgreSQL replicas.
 * @module @dsmatrix/server/scheduler
 */

import type { AutomationStore } from './automation-store.ts'
import { leaderLockId, type Db } from './db.ts'

const DEFAULT_INTERVAL_MS = 5_000
const DEFAULT_MAINTENANCE_INTERVAL_MS = 15_000

export interface SchedulerTickSummary {
  enqueued: number
  skipped: number
  reclaimed: number
  timedOut: number
  wokenWorkspaces: number
  sleptWorkspaces: number
}

export interface SchedulerHandle {
  tickNow(now?: number): Promise<SchedulerTickSummary>
  stop(): Promise<void>
}

export function startAutomationScheduler(
  db: Db,
  tenantId: string,
  automationStore: AutomationStore,
  options?: {
    intervalMs?: number
    maintenanceIntervalMs?: number
    onWorkspaceMaintenance?: (now: number) => Promise<{ woken: number; slept: number }>
  },
): SchedulerHandle {
  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS
  const maintenanceIntervalMs = options?.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS
  const schedulerLockId = leaderLockId(tenantId, 'automation-scheduler')
  const maintenanceLockId = leaderLockId(tenantId, 'workspace-maintenance')
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let maintenanceTimer: ReturnType<typeof setTimeout> | undefined
  let inflight: Promise<unknown> = Promise.resolve()
  let maintenanceInflight: Promise<unknown> = Promise.resolve()
  const manualTicks = new Set<Promise<unknown>>()

  const runSchedulerOnly = async (now: number) => {
    let base = { enqueued: 0, skipped: 0, reclaimed: 0, timedOut: 0 }
    if (db.withLeaderLock !== undefined) {
      await db.withLeaderLock(schedulerLockId, async () => {
        base = await automationStore.schedulerTick(now)
      })
    } else {
      base = await automationStore.schedulerTick(now)
    }
    return base
  }

  const runMaintenanceOnly = async (now: number): Promise<{ woken: number; slept: number }> => {
    const maintenance = options?.onWorkspaceMaintenance
    if (maintenance === undefined) return { woken: 0, slept: 0 }
    let ws = { woken: 0, slept: 0 }
    if (db.withLeaderLock !== undefined) {
      await db.withLeaderLock(maintenanceLockId, async () => {
        ws = await maintenance(now)
      })
    } else {
      ws = await maintenance(now)
    }
    return ws
  }

  const tickNow = (now = Date.now()): Promise<SchedulerTickSummary> => {
    const promise = (async () => {
      const base = await runSchedulerOnly(now)
      const ws = await runMaintenanceOnly(now)
      return { ...base, wokenWorkspaces: ws.woken, sleptWorkspaces: ws.slept }
    })()
    const tracked = promise.then(() => undefined, () => undefined)
    manualTicks.add(tracked)
    void tracked.finally(() => { manualTicks.delete(tracked) })
    return promise
  }

  const schedule = (): void => {
    if (stopped) return
    timer = setTimeout(runOnce, intervalMs)
    timer.unref()
  }

  const runOnce = (): void => {
    if (stopped) return
    inflight = runSchedulerOnly(Date.now())
      .catch((err: unknown) => { console.error('[automation-scheduler]', err) })
      .finally(() => { schedule() })
  }

  const scheduleMaintenance = (): void => {
    if (stopped || options?.onWorkspaceMaintenance === undefined) return
    maintenanceTimer = setTimeout(runMaintenanceOnce, maintenanceIntervalMs)
    maintenanceTimer.unref()
  }

  const runMaintenanceOnce = (): void => {
    if (stopped || options?.onWorkspaceMaintenance === undefined) return
    maintenanceInflight = runMaintenanceOnly(Date.now())
      .catch((err: unknown) => { console.error('[workspace-maintenance]', err) })
      .finally(() => { scheduleMaintenance() })
  }

  schedule()
  scheduleMaintenance()

  return {
    tickNow,
    async stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      if (maintenanceTimer !== undefined) {
        clearTimeout(maintenanceTimer)
        maintenanceTimer = undefined
      }
      await Promise.all([inflight, maintenanceInflight, ...manualTicks])
    },
  }
}
