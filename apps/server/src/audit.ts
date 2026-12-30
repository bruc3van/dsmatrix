/**
 * The append-only audit log, hash-chained.
 *
 * Each event stores the hash of the one before it and its own hash over a
 * canonical encoding of its fields, so deleting, reordering or editing any
 * stored event breaks verification from that point on. Events are appended
 * inside a transaction that reads the current tip, so concurrent writers
 * cannot fork the chain.
 * @module @dsmatrix/server/audit
 */

import { canonicalJson } from '@dsmatrix/protocol'
import { sha256 } from './crypto.ts'
import { retryTransaction, type Db, type Param } from './db.ts'

export interface AuditInput {
  actorType: 'user' | 'admin' | 'system' | 'device'
  actorId?: string
  action: string
  target?: string
  detail?: Record<string, unknown>
  /** `server` for events the server observed, `client` for events a device reported. */
  source?: 'server' | 'client'
  at?: number
}

interface StoredEvent {
  seq: number
  at: number
  actor_type: string
  actor_id: string | null
  action: string
  target: string | null
  detail: string | null
  source: string
  prev_hash: string
  hash: string
}

const GENESIS = '0'.repeat(64)

function eventHash(tenantId: string, event: Omit<StoredEvent, 'hash'>): string {
  return sha256(canonicalJson({
    tenantId, seq: event.seq, at: event.at, actorType: event.actor_type, actorId: event.actor_id, action: event.action,
    target: event.target, detail: event.detail, source: event.source, prev: event.prev_hash,
  }))
}

const AUDIT_BATCH_LIMIT = 200

export async function lockAuditChain(tx: Db, tenantId: string): Promise<void> {
  if (tx.engine !== 'postgres') return
  await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:audit:' || $1))", [tenantId])
}

interface PreparedAuditInput {
  actorType: AuditInput['actorType']
  actorId: string | null
  action: string
  target: string | null
  detail: string | null
  source: 'server' | 'client'
  at: number | undefined
}

function prepareAuditInput(input: AuditInput): PreparedAuditInput {
  return {
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    action: input.action,
    target: input.target ?? null,
    detail: input.detail === undefined ? null : JSON.stringify(input.detail),
    source: input.source ?? 'server',
    at: input.at,
  }
}

async function writeAuditBatch(tx: Db, tenantId: string, inputs: readonly PreparedAuditInput[]): Promise<void> {
  if (inputs.length === 0) return
  // Advisory lock prevents concurrent PostgreSQL writers from racing on the hash-chain tip.
  await lockAuditChain(tx, tenantId)
  const tip = await tx.get<{ seq: number; hash: string }>(
    'SELECT seq, hash FROM audit_events WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1', [tenantId])
  if (tip === undefined) {
    const checkpoint = await tx.get<{ seq: number; hash: string }>(
      'SELECT seq, hash FROM audit_checkpoints WHERE tenant_id = $1', [tenantId])
    if (checkpoint !== undefined) {
      throw new Error('audit_chain_truncated_after_checkpoint: refusing to restart audit sequence from 1')
    }
  }
  let prevSeq = tip?.seq ?? 0
  let prevHash = tip?.hash ?? GENESIS
  const receivedAt = Date.now()
  const params: Param[] = []
  const valuesSql: string[] = []
  for (const input of inputs) {
    const seq = prevSeq + 1
    const event: Omit<StoredEvent, 'hash'> = {
      seq,
      at: input.at ?? receivedAt,
      actor_type: input.actorType,
      actor_id: input.actorId,
      action: input.action,
      target: input.target,
      detail: input.detail,
      source: input.source,
      prev_hash: prevHash,
    }
    const hash = eventHash(tenantId, event)
    const offset = params.length
    params.push(
      event.seq, tenantId, event.at, event.actor_type, event.actor_id, event.action,
      event.target, event.detail, event.source, event.prev_hash, hash, receivedAt,
    )
    valuesSql.push(
      '($' + String(offset + 1) + ', $' + String(offset + 2) + ', $' + String(offset + 3)
      + ', $' + String(offset + 4) + ', $' + String(offset + 5) + ', $' + String(offset + 6)
      + ', $' + String(offset + 7) + ', $' + String(offset + 8) + ', $' + String(offset + 9)
      + ', $' + String(offset + 10) + ', $' + String(offset + 11) + ', $' + String(offset + 12) + ')',
    )
    prevSeq = seq
    prevHash = hash
  }
  await tx.run(
    'INSERT INTO audit_events (seq, tenant_id, at, actor_type, actor_id, action, target, detail, source, prev_hash, hash, received_at) VALUES '
      + valuesSql.join(', '),
    params,
  )
}

interface PendingAuditEntry {
  input: PreparedAuditInput
  resolve: () => void
  reject: (error: unknown) => void
}

interface AuditQueue {
  pending: PendingAuditEntry[]
  flushing: boolean
  waiters: Array<() => void>
}

const AUDIT_QUEUE_LIMIT = 10_000

const auditQueues = new WeakMap<Db, Map<string, AuditQueue>>()

function getAuditQueue(db: Db, tenantId: string): AuditQueue {
  let byTenant = auditQueues.get(db)
  if (byTenant === undefined) {
    byTenant = new Map()
    auditQueues.set(db, byTenant)
  }
  let queue = byTenant.get(tenantId)
  if (queue === undefined) {
    queue = { pending: [], flushing: false, waiters: [] }
    byTenant.set(tenantId, queue)
  }
  return queue
}

async function flushAuditQueue(db: Db, tenantId: string, queue: AuditQueue): Promise<void> {
  queue.flushing = true
  try {
    while (queue.pending.length > 0) {
      const batch = queue.pending.splice(0, AUDIT_BATCH_LIMIT)
      try {
        // READ COMMITTED is required so the statement after pg_advisory_xact_lock sees the just-committed chain tip.
        await retryTransaction(db, tx => writeAuditBatch(tx, tenantId, batch.map(item => item.input)), { isolation: 'read_committed' })
        for (const item of batch) item.resolve()
      } catch (batchError) {
        if (batch.length === 1) {
          batch[0]?.reject(batchError)
          continue
        }
        // Fall back to single-row commits so one bad event does not drop healthy events in the same batch.
        for (const item of batch) {
          try {
            await retryTransaction(db, tx => writeAuditBatch(tx, tenantId, [item.input]), { isolation: 'read_committed' })
            item.resolve()
          } catch (itemError) {
            item.reject(itemError)
          }
        }
      }
    }
  } finally {
    queue.flushing = false
    if (queue.pending.length > 0) {
      void flushAuditQueue(db, tenantId, queue)
    } else if (queue.waiters.length > 0) {
      const waiters = queue.waiters
      queue.waiters = []
      for (const resolve of waiters) resolve()
    }
  }
}

export async function appendAuditInTransaction(db: Db, tenantId: string, input: AuditInput): Promise<void> {
  await writeAuditBatch(db, tenantId, [prepareAuditInput(input)])
}

export function appendAudit(db: Db, tenantId: string, input: AuditInput): Promise<void> {
  let prepared: PreparedAuditInput
  try {
    prepared = prepareAuditInput(input)
  } catch (error) {
    return Promise.reject(error)
  }
  const queue = getAuditQueue(db, tenantId)
  if (queue.pending.length >= AUDIT_QUEUE_LIMIT) {
    return Promise.reject(new Error('audit queue capacity reached (' + String(AUDIT_QUEUE_LIMIT) + ')'))
  }
  return new Promise<void>((resolve, reject) => {
    queue.pending.push({ input: prepared, resolve, reject })
    if (!queue.flushing) {
      void flushAuditQueue(db, tenantId, queue)
    }
  })
}

export function appendAuditBatch(db: Db, tenantId: string, inputs: readonly AuditInput[]): Promise<void> {
  if (inputs.length === 0) return Promise.resolve()
  let prepared: PreparedAuditInput[]
  try {
    prepared = inputs.map(input => prepareAuditInput(input))
  } catch (error) {
    return Promise.reject(error)
  }
  const queue = getAuditQueue(db, tenantId)
  if (queue.pending.length + prepared.length > AUDIT_QUEUE_LIMIT) {
    return Promise.reject(new Error('audit queue capacity reached (' + String(AUDIT_QUEUE_LIMIT) + ')'))
  }
  const promises = prepared.map(input => new Promise<void>((resolve, reject) => {
    queue.pending.push({ input, resolve, reject })
  }))
  if (!queue.flushing) {
    void flushAuditQueue(db, tenantId, queue)
  }
  return Promise.all(promises).then(() => undefined)
}

export function flushAudit(db: Db, tenantId: string): Promise<void> {
  const queue = auditQueues.get(db)?.get(tenantId)
  if (queue === undefined || (!queue.flushing && queue.pending.length === 0)) return Promise.resolve()
  return new Promise<void>((resolve) => { queue.waiters.push(resolve) })
}

/**
 * Walk the whole chain. Returns the first broken sequence number, if any.
 * After pruning, the chain starts from the recorded checkpoint instead of the
 * genesis: removing events from the start without one still breaks it.
 */
const VERIFY_AUDIT_BATCH_SIZE = 1_000

export async function verifyAudit(db: Db, tenantId: string): Promise<{ ok: true; events: number } | { ok: false; brokenAt: number; events: number }> {
  return db.transaction(async (tx) => {
    const checkpoint = await tx.get<{ seq: number; hash: string }>('SELECT seq, hash FROM audit_checkpoints WHERE tenant_id = $1', [tenantId])
    let previous = checkpoint?.hash ?? GENESIS
    let expectedSeq = (checkpoint?.seq ?? 0) + 1
    let lastSeq: number | undefined
    let seen = 0
    for (;;) {
      const rows = lastSeq === undefined
        ? await tx.all<StoredEvent>(
          'SELECT seq, at, actor_type, actor_id, action, target, detail, source, prev_hash, hash FROM audit_events WHERE tenant_id = $1 ORDER BY seq ASC LIMIT ' + String(VERIFY_AUDIT_BATCH_SIZE),
          [tenantId],
        )
        : await tx.all<StoredEvent>(
          'SELECT seq, at, actor_type, actor_id, action, target, detail, source, prev_hash, hash FROM audit_events WHERE tenant_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT ' + String(VERIFY_AUDIT_BATCH_SIZE),
          [tenantId, lastSeq],
        )
      if (rows.length === 0) break
      for (const row of rows) {
        if (row.seq !== expectedSeq || row.prev_hash !== previous || eventHash(tenantId, row) !== row.hash) {
          const countRow = await tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = $1', [tenantId])
          return { ok: false, brokenAt: row.seq, events: Number(countRow?.n ?? seen) }
        }
        previous = row.hash
        expectedSeq += 1
        lastSeq = row.seq
        seen += 1
      }
      if (rows.length < VERIFY_AUDIT_BATCH_SIZE) break
    }
    if (checkpoint !== undefined && seen === 0) {
      return { ok: false, brokenAt: checkpoint.seq + 1, events: 0 }
    }
    return { ok: true, events: seen }
  }, { isolation: 'repeatable_read_ro' })
}

export interface AuditQuery {
  action?: string
  actorId?: string
  source?: 'server' | 'client'
  search?: string
  riskOnly?: boolean
  since?: number
  until?: number
  limit?: number
  beforeSeq?: number
}

const HIGH_RISK_ACTIONS = [
  'login.refused',
  'login.email_unverified',
  'login.locked',
  'session.refresh_reused',
  'session.idle_expired',
  'bootstrap.closed',
  'device.revoked',
  'device.self_revoked',
  'device.evicted',
  'device.enroll_refused',
  'desired-state.partial',
  'desired-state.failed',
  'client.tool.denied',
  'directory.sync.blocked',
  'directory.sync.failed',
  'directory.user.disabled',
  'agent-runtime.corrupted',
  'user.password_change_failed',
  'kb.access.denied',
  'organization.three_admin_updated',
  'kb.permissions.updated',
  'kb.delegation.updated',
  'gateway.dlp.detected',
  'gateway.dlp.redacted',
  'gateway.dlp.blocked',
  'gateway.dlp.scan_timeout',
  'gateway.dlp.scan_truncated',
  'gateway.dlp.emergency_bypass',
  'security.policy.updated',
  'security.hmac_key.rotated',
  'client.security.blocked',
  'client.security.redacted',
  'client.security.detected',
  'client.security.prompted',
  'client.security.queue_dropped',
] as const

export async function queryAudit(db: Db, tenantId: string, query: AuditQuery): Promise<Array<Record<string, unknown>>> {
  const clauses = ['tenant_id = $1']
  const params: Array<string | number> = [tenantId]
  const add = (sql: string, value: string | number): void => { params.push(value); clauses.push(sql.replace('?', '$' + String(params.length))) }
  if (query.action !== undefined && query.action !== '') add("action LIKE ? ESCAPE '!'", query.action.replace(/[!%_]/g, '!$&') + '%')
  if (query.actorId !== undefined && query.actorId !== '') add('actor_id = ?', query.actorId)
  if (query.source === 'server' || query.source === 'client') add('source = ?', query.source)
  if (query.riskOnly === true) {
    const placeholders = HIGH_RISK_ACTIONS.map((action) => {
      params.push(action)
      return '$' + String(params.length)
    })
    clauses.push('action IN (' + placeholders.join(', ') + ')')
  }
  if (query.search !== undefined && query.search.trim() !== '') {
    const needle = '%' + query.search.trim().toLowerCase().replace(/[!%_]/g, '!$&') + '%'
    params.push(needle)
    const p = '$' + String(params.length)
    clauses.push(`(LOWER(action) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(target, '')) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(detail, '')) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(actor_id, '')) LIKE ${p} ESCAPE '!')`)
  }
  if (query.since !== undefined) add('at >= ?', query.since)
  if (query.until !== undefined) add('at <= ?', query.until)
  if (query.beforeSeq !== undefined) add('seq < ?', query.beforeSeq)
  const limit = Math.min(Math.max(query.limit ?? 100, 1), 1000)
  const rows = await db.all<StoredEvent>(
    'SELECT seq, at, actor_type, actor_id, action, target, detail, source, prev_hash, hash FROM audit_events WHERE '
      + clauses.join(' AND ') + ' ORDER BY seq DESC LIMIT ' + String(limit), params)
  return rows.map(row => ({
    seq: row.seq, at: row.at, actorType: row.actor_type, actorId: row.actor_id, action: row.action, target: row.target,
    detail: row.detail === null ? undefined : JSON.parse(row.detail) as unknown, source: row.source, hash: row.hash,
  }))
}
