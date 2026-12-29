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
  evictTimer: ReturnType<typeof setTimeout> | undefined
}

export class AccountReconciler {
  private readonly opts: AccountReconcilerOptions
  private readonly fetchImpl: typeof fetch
  private readonly callbackBase: string
  private readonly running = new Map<string, RunningEntry>()
  private readonly pendingStatus = new Map<string, AccountStatusReport>()
  private reconcileTimer: ReturnType<typeof setInterval> | undefined
  private statusTimer: ReturnType<typeof setInterval> | undefined
  private wakeTimer: ReturnType<typeof setTimeout> | undefined
  private reconcileChain: Promise<void> = Promise.resolve()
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
      if (!this.closed) void this.flushStatuses()
    }, statusMs)
    this.statusTimer.unref?.()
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

  hasHealthyConnection(accountId: string): boolean {
    const entry = this.running.get(accountId)
    return entry !== undefined && !entry.stopped && entry.conn !== undefined && entry.status === 'connected'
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

  async flushStatuses(): Promise<void> {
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
        for (const r of reports) {
          if (!this.pendingStatus.has(r.accountId)) this.pendingStatus.set(r.accountId, r)
        }
      }
    } catch (_flushErr) {
      // Restore failed status batch for next periodic flush.
      for (const r of reports) {
        if (!this.pendingStatus.has(r.accountId)) this.pendingStatus.set(r.accountId, r)
      }
    }
  }

  private async postInbound(event: CanonicalInboundEvent): Promise<void> {
    let lastError: Error | undefined
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await this.fetchImpl(`${this.callbackBase}/internal/im/inbound`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.opts.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(event),
          signal: AbortSignal.timeout(15_000),
        })
        if (res.ok) return
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw new Error(`inbound_http_${String(res.status)}`)
        }
        lastError = new Error(`inbound_http_${String(res.status)}`)
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        if (lastError.message.startsWith('inbound_http_4') && !lastError.message.startsWith('inbound_http_429')) {
          throw lastError
        }
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)))
      }
    }
    throw lastError ?? new Error('inbound_delivery_failed')
  }

  private async stopAccount(accountId: string): Promise<void> {
    const existing = this.running.get(accountId)
    if (existing === undefined) return
    existing.stopped = true
    if (existing.evictTimer !== undefined) {
      clearTimeout(existing.evictTimer)
      existing.evictTimer = undefined
    }
    this.running.delete(accountId)
    const conn = existing.conn
    existing.conn = undefined
    if (conn !== undefined) {
      await conn.disconnect().catch(() => undefined)
    }
  }

  private async startAccount(spec: ReconcileAccountAssignment): Promise<void> {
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
      evictTimer: undefined,
    }
    this.running.set(spec.accountId, entry)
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
            if (entry.stopped || this.closed) return
            await this.postInbound(event)
          },
          onCursor: (cursor) => {
            if (entry.stopped || this.closed) return
            entry.cursor = cursor
            this.queueStatus(spec.accountId, { status: entry.status, cursor })
          },
          onStatus: (status, detail) => {
            if (entry.stopped || this.closed) return
            entry.status = status
            entry.lastError = detail ?? null
            if (status === 'connected' || status === 'connecting') {
              if (entry.evictTimer !== undefined) {
                clearTimeout(entry.evictTimer)
                entry.evictTimer = undefined
              }
            } else if (status === 'disconnected' && entry.evictTimer === undefined) {
              // Evict persistently disconnected entries so periodic reconcile re-acquires and restarts them.
              entry.evictTimer = setTimeout(() => {
                entry.evictTimer = undefined
                if (entry.stopped || this.closed) return
                if (entry.status === 'disconnected' && this.running.get(spec.accountId) === entry) {
                  void this.stopAccount(spec.accountId)
                }
              }, 10_000)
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
      const message = err instanceof Error ? err.message : String(err)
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
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      throw new Error(`reconcile_http_${String(res.status)}`)
    }
    const payload = await res.json() as Partial<ReconcileResponse>
    const stopIds = Array.isArray(payload.stopAccountIds) ? payload.stopAccountIds : []
    const startAccounts = Array.isArray(payload.startAccounts) ? payload.startAccounts : []

    for (const id of stopIds) {
      if (typeof id === 'string') await this.stopAccount(id)
    }
    const toStart: ReconcileAccountAssignment[] = []
    for (const spec of startAccounts) {
      if (spec === null || typeof spec !== 'object' || typeof spec.accountId !== 'string') continue
      const existing = this.running.get(spec.accountId)
      if (existing !== undefined && existing.revision === spec.revision) continue
      if (existing !== undefined) await this.stopAccount(spec.accountId)
      toStart.push(spec)
    }
    const START_CONCURRENCY = 4
    for (let i = 0; i < toStart.length; i += START_CONCURRENCY) {
      const batch = toStart.slice(i, i + START_CONCURRENCY)
      await Promise.allSettled(batch.map((spec) => this.startAccount(spec)))
    }
    await this.flushStatuses()
  }

  async deliver(
    accountId: string,
    target: OutboundTarget,
    envelope: SemanticOutboundEnvelope,
  ): Promise<DeliveryOutcome> {
    const entry = this.running.get(accountId)
    if (entry === undefined || entry.conn === undefined || entry.stopped) {
      return { outcome: 'retryable', errorCode: 'account_not_connected' }
    }
    return entry.conn.deliver(target, envelope)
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
    const ids = [...this.running.keys()]
    await Promise.allSettled(ids.map((id) => this.stopAccount(id)))
    await this.flushStatuses().catch(() => undefined)
  }
}
