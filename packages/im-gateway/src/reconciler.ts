/**
 * Desired-state reconciler managing isolated long-lived IM channel accounts.
 * Periodically pulls desired account state & leases from `apps/server` via
 * `POST /internal/im/reconcile`, disconnects revoked/stale accounts immediately,
 * and reports connection status + cursor updates in throttled batches.
 * @module @dsmatrix/im-gateway/reconciler
 */

import {
  getImChannelDriver,
  type AccountConnection,
  type CanonicalInboundEvent,
  type DeliveryOutcome,
  type OutboundTarget,
  type SemanticOutboundEnvelope,
} from '@dsmatrix/im-adapters'

export interface ReconcileAccountAssignment {
  readonly accountId: string
  readonly provider: string
  readonly revision: number
  readonly credentials: Record<string, string>
  readonly cursor?: Record<string, string>
  readonly endpoints?: Record<string, string>
}

export interface ReconcileResponse {
  readonly startAccounts: readonly ReconcileAccountAssignment[]
  readonly stopAccountIds: readonly string[]
  readonly renewedAccountIds?: readonly string[]
  readonly leaseTtlMs?: number
}

export interface AccountStatusReport {
  readonly accountId: string
  readonly status: 'connecting' | 'connected' | 'disconnected' | 'error'
  readonly lastError?: string | null
  readonly cursor?: Record<string, string>
}

export interface AccountReconcilerOptions {
  readonly instanceId: string
  readonly poolTag: string
  readonly maxAccounts: number
  readonly serverCallbackUrl: string
  readonly token: string
  readonly reconcileIntervalMs?: number
  readonly statusFlushIntervalMs?: number
  readonly fetchImpl?: typeof fetch
}

interface RunningEntry {
  readonly accountId: string
  readonly provider: string
  readonly revision: number
  conn: AccountConnection | undefined
  status: 'connecting' | 'connected' | 'disconnected' | 'error'
  lastError: string | null
  cursor: Record<string, string> | undefined
  stopped: boolean
  readonly stopAbort: AbortController
  evictTimer: ReturnType<typeof setTimeout> | undefined
  leaseDeadlineMono: number
  leaseTimer: ReturnType<typeof setTimeout> | undefined
}

const DEFAULT_LOCAL_LEASE_TTL_MS = 60_000

export class AccountReconciler {
  private readonly opts: AccountReconcilerOptions
  private readonly fetchImpl: typeof fetch
  private readonly callbackBase: string
  private readonly running = new Map<string, RunningEntry>()
  private readonly pendingStatus = new Map<string, AccountStatusReport>()
  private readonly pendingStops = new Set<Promise<void>>()
  private readonly pendingInbound = new Set<Promise<void>>()
  private readonly closeAbort = new AbortController()
  private reconcileTimer: ReturnType<typeof setInterval> | undefined
  private statusTimer: ReturnType<typeof setInterval> | undefined
  private wakeTimer: ReturnType<typeof setTimeout> | undefined
  private reconcileChain: Promise<void> = Promise.resolve()
  private inFlightStatusFlush: Promise<void> | undefined
  private closed = false

  constructor(opts: AccountReconcilerOptions) {
    this.opts = opts
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.callbackBase = opts.serverCallbackUrl.replace(/\/+$/u, '')
  }

  start(): void {
    if (this.closed) return
    const reconcileMs = Math.max(200, this.opts.reconcileIntervalMs ?? 20_000)
    const statusMs = Math.max(200, this.opts.statusFlushIntervalMs ?? 5_000)
    this.wake()
    this.reconcileTimer = setInterval(() => {
      if (!this.closed) this.wake()
    }, reconcileMs)
    this.reconcileTimer.unref?.()
    this.statusTimer = setInterval(() => {
      if (!this.closed) void this.flushStatuses().catch(() => undefined)
    }, statusMs)
    this.statusTimer.unref?.()
  }

  private trackStop(task: Promise<void>): void {
    this.pendingStops.add(task)
    void task.finally(() => {
      this.pendingStops.delete(task)
    })
  }

  wake(): void {
    if (this.closed || this.wakeTimer !== undefined) return
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined
      this.reconcileChain = this.reconcileChain.then(() => this.reconcileOnce()).catch((err: unknown) => {
        console.warn('[im-gateway] reconcile failed:', err instanceof Error ? err.message : String(err))
      })
    }, 25)
    this.wakeTimer.unref?.()
  }

  async reconcileNow(): Promise<void> {
    if (this.wakeTimer !== undefined) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = undefined
    }
    const next = this.reconcileChain.then(() => this.reconcileOnce())
    this.reconcileChain = next.catch(() => undefined)
    await next
  }

  activeAccountCount(): number {
    return this.running.size
  }

  accountState(accountId: string): { status: 'connecting' | 'connected' | 'disconnected' | 'error'; lastError: string | null; healthy: boolean } | undefined {
    const entry = this.running.get(accountId)
    if (entry === undefined || entry.stopped) return undefined
    return {
      status: entry.status,
      lastError: entry.lastError,
      healthy: this.hasHealthyConnection(accountId),
    }
  }

  async syncAccountStatusNow(accountId: string): Promise<void> {
    const entry = this.running.get(accountId)
    if (entry === undefined || entry.stopped) return
    this.queueStatus(accountId, { status: entry.status, lastError: entry.lastError })
    await this.flushStatuses()
  }

  hasHealthyConnection(accountId: string): boolean {
    const entry = this.running.get(accountId)
    return entry !== undefined
      && !entry.stopped
      && entry.conn !== undefined
      && entry.status === 'connected'
      && performance.now() < entry.leaseDeadlineMono
  }

  private scheduleLeaseExpiryCheck(entry: RunningEntry): void {
    if (entry.leaseTimer !== undefined) {
      clearTimeout(entry.leaseTimer)
      entry.leaseTimer = undefined
    }
    const delayMs = Math.max(1, Math.ceil(entry.leaseDeadlineMono - performance.now()) + 5)
    entry.leaseTimer = setTimeout(() => {
      entry.leaseTimer = undefined
      if (entry.stopped || this.closed) return
      if (this.running.get(entry.accountId) !== entry) return
      if (performance.now() < entry.leaseDeadlineMono) {
        this.scheduleLeaseExpiryCheck(entry)
        return
      }
      this.trackStop(this.stopAccount(entry.accountId, entry))
    }, delayMs)
    entry.leaseTimer.unref?.()
  }

  private armLeaseTimer(entry: RunningEntry, ttlMs: number, anchorMono = performance.now()): void {
    const effectiveTtl = Math.max(500, ttlMs)
    entry.leaseDeadlineMono = anchorMono + effectiveTtl
    this.scheduleLeaseExpiryCheck(entry)
  }

  accountStatuses(): Array<{ accountId: string; provider: string; revision: number; status: string; lastError: string | null }> {
    return [...this.running.values()].map((e) => ({
      accountId: e.accountId,
      provider: e.provider,
      revision: e.revision,
      status: e.status,
      lastError: e.lastError,
    }))
  }

  private queueStatus(accountId: string, patch: Partial<AccountStatusReport> & Pick<AccountStatusReport, 'status'>): void {
    const prev = this.pendingStatus.get(accountId)
    this.pendingStatus.set(accountId, {
      accountId,
      status: patch.status,
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : prev?.lastError !== undefined ? { lastError: prev.lastError } : {}),
      ...(patch.cursor !== undefined ? { cursor: patch.cursor } : prev?.cursor !== undefined ? { cursor: prev.cursor } : {}),
    })
  }

  private async flushStatusesOnce(): Promise<void> {
    if (this.pendingStatus.size === 0) return
    const reports = [...this.pendingStatus.values()]
    this.pendingStatus.clear()
    try {
      const res = await this.fetchImpl(`${this.callbackBase}/internal/im/status`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.opts.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ instanceId: this.opts.instanceId, reports }),
        signal: AbortSignal.timeout(8_000),
      })
      if (!res.ok) {
        console.warn('[im-gateway] status flush failed:', res.status)
        for (const r of reports) {
          if (!this.pendingStatus.has(r.accountId)) this.pendingStatus.set(r.accountId, r)
        }
      }
    } catch (flushErr) {
      // Restore failed status batch for next periodic flush.
      console.warn('[im-gateway] status flush error:', flushErr instanceof Error ? flushErr.message : String(flushErr))
      for (const r of reports) {
        if (!this.pendingStatus.has(r.accountId)) this.pendingStatus.set(r.accountId, r)
      }
    }
  }

  async flushStatuses(): Promise<void> {
    if (this.inFlightStatusFlush !== undefined) {
      await this.inFlightStatusFlush
    }
    if (this.pendingStatus.size === 0) return
    const run = this.flushStatusesOnce()
    this.inFlightStatusFlush = run
    try {
      await run
    } finally {
      if (this.inFlightStatusFlush === run) this.inFlightStatusFlush = undefined
    }
  }

  private async postInbound(event: CanonicalInboundEvent, entry: RunningEntry): Promise<void> {
    let lastError: Error | undefined
    const hasInlineMedia = Array.isArray(event.attachments)
      && event.attachments.some((a) => typeof a.dataBase64 === 'string' && a.dataBase64 !== '')
    const timeoutMs = hasInlineMedia ? 30_000 : 15_000
    const body = JSON.stringify({ ...event, instanceId: this.opts.instanceId })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (entry.stopped || this.closed) {
        throw new Error('im_account_lease_expired_or_stopped')
      }
      try {
        const res = await this.fetchImpl(`${this.callbackBase}/internal/im/inbound`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.opts.token}`,
            'content-type': 'application/json',
          },
          body,
          signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), this.closeAbort.signal, entry.stopAbort.signal]),
        })
        if (res.ok) {
          void res.body?.cancel().catch(() => undefined)
          return
        }
        if (res.status === 409) {
          let errCode = ''
          let parsed409: unknown
          try {
            parsed409 = await res.json()
          } catch (_bad409Json) {
            // Non-JSON 409 body does not indicate im_lease_lost.
          }
          if (parsed409 !== null && typeof parsed409 === 'object') {
            const rawCode = (parsed409 as { error?: unknown }).error
            if (typeof rawCode === 'string') errCode = rawCode
          }
          if (errCode === 'im_lease_lost' && event.accountId !== '') {
            this.trackStop(this.stopAccount(event.accountId, entry))
          }
          throw new Error(errCode !== '' ? `inbound_http_409:${errCode}` : 'inbound_http_409')
        }
        void res.body?.cancel().catch(() => undefined)
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw new Error(`inbound_http_${String(res.status)}`)
        }
        lastError = new Error(`inbound_http_${String(res.status)}`)
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        if (entry.stopped || this.closed) throw lastError
        if (lastError.message.startsWith('inbound_http_4') && !lastError.message.startsWith('inbound_http_429')) {
          throw lastError
        }
      }
      if (attempt < 2) {
        await new Promise<void>((resolveDelay) => {
          if (entry.stopped || this.closed) {
            resolveDelay()
            return
          }
          const onAbort = (): void => {
            clearTimeout(delayTimer)
            this.closeAbort.signal.removeEventListener('abort', onAbort)
            entry.stopAbort.signal.removeEventListener('abort', onAbort)
            resolveDelay()
          }
          const delayTimer = setTimeout(() => {
            this.closeAbort.signal.removeEventListener('abort', onAbort)
            entry.stopAbort.signal.removeEventListener('abort', onAbort)
            resolveDelay()
          }, 200 * (attempt + 1))
          delayTimer.unref?.()
          this.closeAbort.signal.addEventListener('abort', onAbort, { once: true })
          entry.stopAbort.signal.addEventListener('abort', onAbort, { once: true })
        })
      }
    }
    throw lastError ?? new Error('inbound_delivery_failed')
  }

  private async stopAccount(accountId: string, expectedEntry?: RunningEntry): Promise<void> {
    const existing = this.running.get(accountId)
    if (existing === undefined) return
    if (expectedEntry !== undefined && existing !== expectedEntry) return
    existing.stopped = true
    existing.stopAbort.abort()
    if (existing.evictTimer !== undefined) {
      clearTimeout(existing.evictTimer)
      existing.evictTimer = undefined
    }
    if (existing.leaseTimer !== undefined) {
      clearTimeout(existing.leaseTimer)
      existing.leaseTimer = undefined
    }
    this.running.delete(accountId)
    const conn = existing.conn
    existing.conn = undefined
    if (conn !== undefined) {
      await conn.disconnect().catch(() => undefined)
    }
  }

  private async startAccount(
    spec: ReconcileAccountAssignment,
    leaseTtlMs: number,
    anchorMono = performance.now(),
  ): Promise<void> {
    const driver = getImChannelDriver(spec.provider)
    if (driver === undefined) {
      this.queueStatus(spec.accountId, { status: 'error', lastError: `unsupported_provider:${spec.provider}` })
      return
    }
    const entry: RunningEntry = {
      accountId: spec.accountId,
      provider: spec.provider,
      revision: spec.revision,
      conn: undefined,
      status: 'connecting',
      lastError: null,
      cursor: spec.cursor,
      stopped: false,
      stopAbort: new AbortController(),
      evictTimer: undefined,
      leaseDeadlineMono: anchorMono + Math.max(500, leaseTtlMs),
      leaseTimer: undefined,
    }
    this.running.set(spec.accountId, entry)
    this.armLeaseTimer(entry, leaseTtlMs, anchorMono)
    this.queueStatus(spec.accountId, { status: 'connecting', lastError: null })
    try {
      const conn = await driver.connect(
        {
          accountId: spec.accountId,
          credentials: spec.credentials,
          ...(spec.cursor !== undefined ? { cursor: spec.cursor } : {}),
          ...(spec.endpoints !== undefined ? { endpoints: spec.endpoints } : {}),
        },
        {
          onInbound: async (event) => {
            const leaseExpired = performance.now() >= entry.leaseDeadlineMono
            if (entry.stopped || this.closed || leaseExpired) {
              if (leaseExpired && !entry.stopped) {
                this.trackStop(this.stopAccount(spec.accountId, entry))
              }
              throw new Error('im_account_lease_expired_or_stopped')
            }
            const task = this.postInbound(event, entry)
            this.pendingInbound.add(task)
            try {
              await task
            } finally {
              this.pendingInbound.delete(task)
            }
          },
          onCursor: (cursor) => {
            if (entry.stopped || this.closed || performance.now() >= entry.leaseDeadlineMono) return
            entry.cursor = cursor
            this.queueStatus(spec.accountId, { status: entry.status, cursor })
          },
          onStatus: (status, detail) => {
            if (entry.stopped || this.closed) return
            entry.status = status
            entry.lastError = detail ?? null
            if (status === 'connected') {
              if (entry.evictTimer !== undefined) {
                clearTimeout(entry.evictTimer)
                entry.evictTimer = undefined
              }
            } else if (status === 'error' && detail !== undefined && /auth|token|unauthorized|forbidden|invalid_credential|kicked/iu.test(detail)) {
              if (entry.evictTimer !== undefined) {
                clearTimeout(entry.evictTimer)
                entry.evictTimer = undefined
              }
              entry.evictTimer = setTimeout(() => {
                entry.evictTimer = undefined
                if (entry.stopped || this.closed) return
                if (entry.status === 'error' && this.running.get(spec.accountId) === entry) {
                  this.trackStop(this.stopAccount(spec.accountId, entry))
                }
              }, 5_000)
              entry.evictTimer.unref?.()
            } else if (status === 'disconnected' && entry.evictTimer === undefined) {
              // Evict persistently disconnected entries without cutting off the driver's 60s backoff prematurely.
              entry.evictTimer = setTimeout(() => {
                entry.evictTimer = undefined
                if (entry.stopped || this.closed) return
                if ((entry.status === 'disconnected' || entry.status === 'error') && this.running.get(spec.accountId) === entry) {
                  this.trackStop(this.stopAccount(spec.accountId, entry))
                }
              }, 90_000)
              entry.evictTimer.unref?.()
            }
            this.queueStatus(spec.accountId, { status, lastError: entry.lastError })
          },
        },
      )
      if (entry.stopped || this.closed) {
        await conn.disconnect().catch(() => undefined)
        return
      }
      entry.conn = conn
    } catch (err) {
      if (entry.stopped || this.closed) return
      entry.stopped = true
      entry.stopAbort.abort()
      const message = err instanceof Error ? err.message : String(err)
      if (entry.leaseTimer !== undefined) {
        clearTimeout(entry.leaseTimer)
        entry.leaseTimer = undefined
      }
      if (entry.evictTimer !== undefined) {
        clearTimeout(entry.evictTimer)
        entry.evictTimer = undefined
      }
      // Remove failed entry so subsequent reconciles can retry instead of pinning the lease slot.
      this.running.delete(spec.accountId)
      this.queueStatus(spec.accountId, { status: 'error', lastError: message.slice(0, 200) })
    }
  }

  private async reconcileOnce(): Promise<void> {
    if (this.closed) return
    const runningRevisions: Record<string, number> = {}
    for (const [id, entry] of this.running.entries()) {
      runningRevisions[id] = entry.revision
    }
    const reqStartedMono = performance.now()
    const res = await this.fetchImpl(`${this.callbackBase}/internal/im/reconcile`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.opts.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        instanceId: this.opts.instanceId,
        poolTag: this.opts.poolTag,
        maxAccounts: this.opts.maxAccounts,
        runningRevisions,
      }),
      signal: AbortSignal.any([AbortSignal.timeout(10_000), this.closeAbort.signal]),
    })
    if (this.closed) return
    if (!res.ok) {
      throw new Error(`reconcile_http_${String(res.status)}`)
    }
    const payload = await res.json() as Partial<ReconcileResponse>
    if (this.closed) return
    const stopIds = Array.isArray(payload.stopAccountIds) ? payload.stopAccountIds : []
    const startAccounts = Array.isArray(payload.startAccounts) ? payload.startAccounts : []
    const leaseTtlMs = typeof payload.leaseTtlMs === 'number' && Number.isFinite(payload.leaseTtlMs) && payload.leaseTtlMs > 0
      ? payload.leaseTtlMs
      : DEFAULT_LOCAL_LEASE_TTL_MS
    const renewedSet = Array.isArray(payload.renewedAccountIds)
      ? new Set(payload.renewedAccountIds.filter((id): id is string => typeof id === 'string'))
      : undefined
    const startingSet = new Set(
      startAccounts
        .filter((s): s is ReconcileAccountAssignment => s !== null && typeof s === 'object' && typeof s.accountId === 'string')
        .map((s) => s.accountId),
    )

    for (const id of stopIds) {
      if (typeof id === 'string') await this.stopAccount(id)
    }
    for (const [id, entry] of [...this.running.entries()]) {
      if (renewedSet !== undefined) {
        if (renewedSet.has(id) || startingSet.has(id)) {
          this.armLeaseTimer(entry, leaseTtlMs, reqStartedMono)
        } else {
          await this.stopAccount(id)
        }
      } else {
        this.armLeaseTimer(entry, leaseTtlMs, reqStartedMono)
      }
    }
    const toStart: ReconcileAccountAssignment[] = []
    for (const spec of startAccounts) {
      if (spec === null || typeof spec !== 'object' || typeof spec.accountId !== 'string') continue
      const existing = this.running.get(spec.accountId)
      if (existing !== undefined && existing.revision === spec.revision) {
        this.armLeaseTimer(existing, leaseTtlMs, reqStartedMono)
        continue
      }
      if (existing !== undefined) await this.stopAccount(spec.accountId)
      toStart.push(spec)
    }
    const START_CONCURRENCY = 4
    for (let i = 0; i < toStart.length; i += START_CONCURRENCY) {
      const batch = toStart.slice(i, i + START_CONCURRENCY)
      await Promise.allSettled(batch.map((spec) => this.startAccount(spec, leaseTtlMs, reqStartedMono)))
    }
    await this.flushStatuses()
  }

  async deliver(
    accountId: string,
    target: OutboundTarget,
    envelope: SemanticOutboundEnvelope,
    signal?: AbortSignal,
  ): Promise<DeliveryOutcome> {
    const entry = this.running.get(accountId)
    if (entry === undefined || entry.conn === undefined || entry.stopped) {
      return { outcome: 'retryable', errorCode: 'account_not_connected' }
    }
    if (performance.now() >= entry.leaseDeadlineMono) {
      this.trackStop(this.stopAccount(accountId, entry))
      return { outcome: 'retryable', errorCode: 'lease_expired' }
    }
    return entry.conn.deliver(target, envelope, signal)
  }

  async listGroups(accountId: string): Promise<ReadonlyArray<{ readonly chatId: string; readonly name: string }>> {
    const entry = this.running.get(accountId)
    if (entry === undefined || entry.conn === undefined || entry.conn.listGroups === undefined) {
      return []
    }
    return entry.conn.listGroups()
  }

  async close(): Promise<void> {
    this.closed = true
    this.closeAbort.abort()
    if (this.reconcileTimer !== undefined) {
      clearInterval(this.reconcileTimer)
      this.reconcileTimer = undefined
    }
    if (this.statusTimer !== undefined) {
      clearInterval(this.statusTimer)
      this.statusTimer = undefined
    }
    if (this.wakeTimer !== undefined) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = undefined
    }
    await this.reconcileChain.catch(() => undefined)
    for (const [id, entry] of [...this.running.entries()]) {
      this.trackStop(this.stopAccount(id, entry))
    }
    if (this.pendingStops.size > 0) {
      await Promise.allSettled([...this.pendingStops])
    }
    if (this.pendingInbound.size > 0) {
      await Promise.allSettled([...this.pendingInbound])
    }
    if (this.inFlightStatusFlush !== undefined) {
      await this.inFlightStatusFlush.catch(() => undefined)
    }
    await this.flushStatuses().catch(() => undefined)
  }
}
