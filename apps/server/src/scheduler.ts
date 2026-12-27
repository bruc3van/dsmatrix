/**
 * Leader-locked automation scheduler loop: dispatches due `scheduled_jobs`
 * and reclaims expired `task_runs` leases across PostgreSQL replicas.
 * @module @dsmatrix/server/scheduler
 */

import type { AutomationStore } from './automation-store.ts'
import { leaderLockId, type Db } from './db.ts'

const DEFAULT_INTERVAL_MS = 5_000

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
    onWorkspaceMaintenance?: (now: number) => Promise<{ woken: number; slept: number }>
  },
): SchedulerHandle {
  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS
  const lockId = leaderLockId(tenantId, 'automation-scheduler')
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight: Promise<unknown> = Promise.resolve()

  const runTickBody = async (now: number): Promise<SchedulerTickSummary> => {
    const base = await automationStore.schedulerTick(now)
    let wokenWorkspaces = 0
    let sleptWorkspaces = 0
    if (options?.onWorkspaceMaintenance !== undefined) {
      const ws = await options.onWorkspaceMaintenance(now)
      wokenWorkspaces = ws.woken
      sleptWorkspaces = ws.slept
    }
    return { ...base, wokenWorkspaces, sleptWorkspaces }
  }

  const tickNow = async (now = Date.now()): Promise<SchedulerTickSummary> => {
    let result: SchedulerTickSummary = {
      enqueued: 0,
      skipped: 0,
      reclaimed: 0,
      timedOut: 0,
      wokenWorkspaces: 0,
      sleptWorkspaces: 0,
    }
    if (db.withLeaderLock !== undefined) {
      await db.withLeaderLock(lockId, async () => {
        result = await runTickBody(now)
      })
    } else {
      result = await runTickBody(now)
    }
    return result
  }

  const schedule = (): void => {
    if (stopped) return
    timer = setTimeout(runOnce, intervalMs)
    timer.unref()
  }

  const runOnce = (): void => {
    if (stopped) return
    inflight = tickNow()
      .catch((err: unknown) => { console.error('[automation-scheduler]', err) })
      .finally(() => { schedule() })
  }

  schedule()

  return {
    tickNow,
    async stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      await inflight
    },
  }
}
