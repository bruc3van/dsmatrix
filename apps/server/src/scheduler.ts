/**
 * Leader-locked automation scheduler loop: dispatches due `scheduled_jobs`
 * and reclaims expired `task_runs` leases across PostgreSQL replicas.
 * @module @dsmatrix/server/scheduler
 */

import type { AutomationStore } from './automation-store.ts'
import { leaderLockId, type Db } from './db.ts'

const DEFAULT_INTERVAL_MS = 5_000

export interface SchedulerHandle {
  tickNow(now?: number): Promise<{ enqueued: number; skipped: number; reclaimed: number; timedOut: number }>
  stop(): Promise<void>
}

export function startAutomationScheduler(
  db: Db,
  tenantId: string,
  automationStore: AutomationStore,
  options?: { intervalMs?: number },
): SchedulerHandle {
  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS
  const lockId = leaderLockId(tenantId, 'automation-scheduler')
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inflight: Promise<unknown> = Promise.resolve()

  const tickNow = async (now = Date.now()) => {
    let result = { enqueued: 0, skipped: 0, reclaimed: 0, timedOut: 0 }
    if (db.withLeaderLock !== undefined) {
      await db.withLeaderLock(lockId, async () => {
        result = await automationStore.schedulerTick(now)
      })
    } else {
      result = await automationStore.schedulerTick(now)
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
