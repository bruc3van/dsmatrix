/**
 * Storage behind one small interface, with two engines: PostgreSQL for
 * deployments and SQLite (Node's built-in `node:sqlite`) for evaluation and
 * tests.
 *
 * Queries are written once, in the subset both engines share: `$1` style
 * parameters, TEXT / BIGINT / INTEGER columns, no engine-specific functions,
 * no RETURNING, no JSON operators. Timestamps are epoch milliseconds,
 * booleans are 0/1 integers, structured values are JSON text. Keeping to that
 * subset is what lets other relational databases be added later.
 * @module @dsmatrix/server/db
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export type Row = Record<string, unknown>
export type Param = string | number | null

export interface TransactionOptions {
  isolation?: 'serializable' | 'read_committed' | 'repeatable_read_ro'
}

export interface Db {
  readonly engine: 'sqlite' | 'postgres'
  all<T extends object = Row>(sql: string, params?: Param[]): Promise<T[]>
  get<T extends object = Row>(sql: string, params?: Param[]): Promise<T | undefined>
  run(sql: string, params?: Param[]): Promise<number>
  /** SQLite serializes transactions. PostgreSQL defaults to serializable isolation. */
  transaction<T>(work: (db: Db) => Promise<T>, options?: TransactionOptions): Promise<T>
  /** Register a callback invoked after the enclosing transaction commits (discarded on rollback). */
  onCommit?(callback: () => void): void
  /**
   * Non-blocking leader lock across replicas (PostgreSQL session advisory lock on a dedicated
   * connection) or in-process mutex on SQLite. Returns false immediately when another worker holds it.
   */
  withLeaderLock?(lockId: number, work: () => Promise<void>): Promise<boolean>
  /**
   * Blocking advisory lock across replicas (PostgreSQL session advisory lock on a dedicated
   * connection). Used to serialize schema migrations during concurrent replica startup.
   */
  withBlockingLock?(lockId: number, work: () => Promise<void>): Promise<void>
  close(): Promise<void>
}

/** Deterministic 32-bit signed integer advisory lock key for a tenant + task name. */
export function leaderLockId(tenantId: string, task: string): number {
  const digest = createHash('sha256').update('dsmatrix:lock:' + tenantId + ':' + task).digest()
  return digest.readInt32BE(0)
}

/**
 * Acquire a transaction-scoped advisory lock across replicas on PostgreSQL.
 * SQLite transactions already run under BEGIN IMMEDIATE with in-process serialization.
 */
export async function acquireXactAdvisoryLock(tx: Db, lockId: number): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get('SELECT pg_advisory_xact_lock($1)', [lockId])
  }
}

/**
 * Portable SQL predicate verifying that every element in a JSON string-array column
 * (case-insensitively) belongs to `normalizedLowerLabels`.
 */
export function buildJsonLabelSubsetPredicate(
  engine: Db['engine'],
  columnSql: string,
  normalizedLowerLabels: readonly string[],
  startParamIndex: number,
): { sql: string; params: Param[] } {
  if (normalizedLowerLabels.length === 0) {
    return { sql: `${columnSql} = '[]'`, params: [] }
  }
  const params: Param[] = []
  const placeholders: string[] = []
  for (const label of normalizedLowerLabels) {
    placeholders.push(`$${String(startParamIndex + params.length)}`)
    params.push(label)
  }
  const inClause = placeholders.join(', ')
  if (engine === 'postgres') {
    const jsonStringArrayRe = '^\\s*\\[(\\s*"([^"\\\\\\x01-\\x1f]|\\\\(["\\\\/bfnrt]|u([0-9A-Ca-cEeFf][0-9A-Fa-f]{3}|[Dd][0-7][0-9A-Fa-f]{2})))*"\\s*(,\\s*"([^"\\\\\\x01-\\x1f]|\\\\(["\\\\/bfnrt]|u([0-9A-Ca-cEeFf][0-9A-Fa-f]{3}|[Dd][0-7][0-9A-Fa-f]{2})))*"\\s*)*)?\\]\\s*$'
    return {
      sql: `(CASE WHEN ${columnSql} = '[]' THEN TRUE WHEN ${columnSql} ~ '${jsonStringArrayRe}' THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${columnSql}::jsonb) AS elem WHERE LOWER(elem) NOT IN (${inClause})) ELSE FALSE END)`,
      params,
    }
  }
  return {
    sql: `(${columnSql} = '[]' OR (json_valid(${columnSql}) = 1 AND json_type(${columnSql}) = 'array' AND NOT EXISTS (SELECT 1 FROM json_each(${columnSql}) WHERE LOWER(CAST(value AS TEXT)) NOT IN (${inClause}))))`,
    params,
  }
}

function postgresErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export function isSerializationFailure(error: unknown): boolean {
  return postgresErrorCode(error) === '40001'
}

/**
 * PostgreSQL SERIALIZABLE often surfaces unique_violation (23505) when two
 * sessions insert the same primary key after reading one snapshot — the audit
 * chain tip is the usual case. Retry once; a genuine duplicate still fails the
 * second attempt. This is not a blanket swallow of unique constraints.
 */
export function isRetryable(error: unknown): boolean {
  const code = postgresErrorCode(error)
  return code === '40001' || code === '40P01' || code === '23505'
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

/** Retry a database-only transaction on PostgreSQL SSI / deadlock / unique conflicts. */
export async function retryTransaction<T>(db: Db, work: (tx: Db) => Promise<T>, options?: TransactionOptions): Promise<T> {
  const MAX_RETRIES = 4
  const MAX_UNIQUE_RETRIES = 1
  let uniqueRetries = 0
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.transaction(work, options)
    } catch (error) {
      if (!isRetryable(error) || attempt >= MAX_RETRIES) throw error
      if (postgresErrorCode(error) === '23505') {
        uniqueRetries += 1
        if (uniqueRetries > MAX_UNIQUE_RETRIES) throw error
      }
      const baseDelayMs = Math.min(50, 5 * (attempt + 1))
      const jitterMs = Math.floor(Math.random() * baseDelayMs)
      await sleepMs(baseDelayMs + jitterMs)
    }
  }
}

/** PostgreSQL returns BIGINT as a string; every number here fits a double. */
function normalise<T extends object>(row: Row): T {
  const out: Row = {}
  for (const [key, value] of Object.entries(row)) out[key] = typeof value === 'bigint' ? Number(value) : value
  return out as T
}

async function openSqlite(file: string): Promise<Db> {
  const { DatabaseSync } = await import('node:sqlite')
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const database = new DatabaseSync(file)
  database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  const sqliteSql = (sql: string): string => sql.replace(/\$(\d+)/g, '?$1')
  const MAX_STMT_CACHE = 512
  const MAX_CACHED_SQL_LEN = 4096
  type StatementLike = ReturnType<typeof database.prepare>
  const stmtCache = new Map<string, StatementLike>()
  const prepare = (sql: string): StatementLike => {
    if (sql.length > MAX_CACHED_SQL_LEN) return database.prepare(sqliteSql(sql))
    const cached = stmtCache.get(sql)
    if (cached !== undefined) {
      stmtCache.delete(sql)
      stmtCache.set(sql, cached)
      return cached
    }
    const stmt = database.prepare(sqliteSql(sql))
    if (stmtCache.size >= MAX_STMT_CACHE) {
      const oldest = stmtCache.keys().next().value
      if (oldest !== undefined) stmtCache.delete(oldest)
    }
    stmtCache.set(sql, stmt)
    return stmt
  }
  // Keep outside statements out of a transaction even when its callback yields.
  let chain: Promise<unknown> = Promise.resolve()
  const advisoryLocks = new Map<number, { held: boolean; waiters: Array<() => void> }>()
  const releaseAdvisoryLock = (lockId: number): void => {
    const entry = advisoryLocks.get(lockId)
    if (entry === undefined) return
    const next = entry.waiters.shift()
    if (next !== undefined) {
      next()
    } else {
      entry.held = false
      advisoryLocks.delete(lockId)
    }
  }
  const inner: Db = {
    engine: 'sqlite',
    all: <T extends object>(sql: string, params: Param[] = []) => Promise.resolve(prepare(sql).all(...params).map(row => normalise<T>(row as Row))),
    get: <T extends object>(sql: string, params: Param[] = []) => {
      const row = prepare(sql).get(...params) as Row | undefined
      return Promise.resolve(row === undefined ? undefined : normalise<T>(row))
    },
    run: (sql, params = []) => Promise.resolve(Number(prepare(sql).run(...params).changes)),
    transaction: () => Promise.reject(new Error('nested transactions are not supported')),
    close: () => { stmtCache.clear(); database.close(); return Promise.resolve() },
  }
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(work)
    chain = next.catch(() => undefined)
    return next
  }
  return {
    engine: 'sqlite',
    all: <T extends object>(sql: string, params: Param[] = []) => enqueue(() => inner.all<T>(sql, params)),
    get: <T extends object>(sql: string, params: Param[] = []) => enqueue(() => inner.get<T>(sql, params)),
    run: (sql, params) => enqueue(() => inner.run(sql, params)),
    transaction: (work, txOptions) => enqueue(async () => {
      const commitCallbacks: Array<() => void> = []
      const txDb: Db = {
        ...inner,
        onCommit(callback) { commitCallbacks.push(callback) },
      }
      database.exec(txOptions?.isolation === 'repeatable_read_ro' ? 'BEGIN' : 'BEGIN IMMEDIATE')
      let result: Awaited<ReturnType<typeof work>>
      try {
        result = await work(txDb)
        database.exec('COMMIT')
      } catch (error) {
        database.exec('ROLLBACK')
        throw error
      }
      for (const callback of commitCallbacks) {
        try { callback() } catch (_cbErr) { /* post-commit callbacks must not fail committed transaction */ }
      }
      return result
    }),
    async withLeaderLock(lockId: number, work: () => Promise<void>): Promise<boolean> {
      const existing = advisoryLocks.get(lockId)
      if (existing?.held === true) return false
      advisoryLocks.set(lockId, { held: true, waiters: [] })
      try {
        await work()
        return true
      } finally {
        releaseAdvisoryLock(lockId)
      }
    },
    async withBlockingLock(lockId: number, work: () => Promise<void>): Promise<void> {
      let entry = advisoryLocks.get(lockId)
      if (entry === undefined) {
        entry = { held: true, waiters: [] }
        advisoryLocks.set(lockId, entry)
      } else if (entry.held) {
        const queuedEntry = entry
        await new Promise<void>(resolve => {
          queuedEntry.waiters.push(resolve)
        })
      } else {
        entry.held = true
      }
      try {
        await work()
      } finally {
        releaseAdvisoryLock(lockId)
      }
    },
    close: () => enqueue(() => inner.close()),
  }
}

/** Describe the PostgreSQL host/port/database for startup logs without exposing credentials. */
export function describePostgresTarget(url: string): string {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname || 'localhost'
    const port = parsed.port || '5432'
    const dbName = parsed.pathname.replace(/^\//, '')
    return host + ':' + port + (dbName ? '/' + dbName : '')
  } catch {
    return 'postgres'
  }
}

async function openPostgres(url: string, options?: { poolMax?: number }): Promise<Db> {
  console.log('[db] connecting to database at ' + describePostgresTarget(url))
  const pg = await import('pg')
  const rawStatementTimeout = process.env['DSMATRIX_DB_STATEMENT_TIMEOUT_MS']
  const parsedStatementTimeout = rawStatementTimeout === undefined || rawStatementTimeout.trim() === ''
    ? 60_000
    : Number.parseInt(rawStatementTimeout, 10)
  const statementTimeout = Number.isSafeInteger(parsedStatementTimeout) && parsedStatementTimeout > 0
    ? parsedStatementTimeout
    : undefined
  const pool = new pg.default.Pool({
    connectionString: url,
    max: options?.poolMax ?? 25,
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 30_000,
    ...(statementTimeout !== undefined ? { statement_timeout: statementTimeout } : {}),
  })
  pool.on('error', (error: unknown) => {
    console.error('[db] idle pool client error', error)
  })
  const wrap = (query: (sql: string, params: Param[]) => Promise<{ rows: Row[]; rowCount: number | null }>): Omit<Db, 'transaction' | 'close' | 'engine'> => ({
    all: async <T extends object>(sql: string, params: Param[] = []) => (await query(sql, params)).rows.map(row => normalise<T>(row)),
    get: async <T extends object>(sql: string, params: Param[] = []) => {
      const row = (await query(sql, params)).rows[0]
      return row === undefined ? undefined : normalise<T>(row)
    },
    run: async (sql: string, params: Param[] = []) => (await query(sql, params)).rowCount ?? 0,
  })
  // Numeric columns arrive as numbers: BIGINT (20) and NUMERIC (1700).
  pg.default.types.setTypeParser(20, value => Number(value))
  const beginSqlForIsolation = (isolation: TransactionOptions['isolation']): string => {
    if (isolation === 'read_committed') return 'BEGIN'
    if (isolation === 'repeatable_read_ro') return 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
    return 'BEGIN ISOLATION LEVEL SERIALIZABLE'
  }
  return {
    engine: 'postgres',
    ...wrap((sql, params) => pool.query(sql, params)),
    async transaction<T>(work: (inner: Db) => Promise<T>, txOptions?: TransactionOptions): Promise<T> {
      const client = await pool.connect()
      let broken = false
      const onError = (): void => { broken = true }
      client.on('error', onError)
      const commitCallbacks: Array<() => void> = []
      let committed = false
      let rollbackFailed = false
      try {
        await client.query(beginSqlForIsolation(txOptions?.isolation))
        const inner: Db = {
          engine: 'postgres',
          ...wrap((sql, params) => client.query(sql, params)),
          transaction: () => Promise.reject(new Error('nested transactions are not supported')),
          onCommit(callback) { commitCallbacks.push(callback) },
          close: () => Promise.resolve(),
        }
        const result = await work(inner)
        await client.query('COMMIT')
        committed = true
        return result
      } catch (error) {
        if (!committed) {
          await client.query('ROLLBACK').catch(() => {
            rollbackFailed = true
          })
        }
        throw error
      } finally {
        client.off('error', onError)
        client.release(rollbackFailed || broken)
        if (committed) {
          for (const callback of commitCallbacks) {
            try { callback() } catch (_cbErr) { /* post-commit callbacks must not fail committed transaction */ }
          }
        }
      }
    },
    async withLeaderLock(lockId: number, work: () => Promise<void>): Promise<boolean> {
      const client = await pool.connect()
      let broken = false
      const onError = (): void => { broken = true }
      client.on('error', onError)
      let locked = false
      let releaseDestroy = false
      try {
        const res = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [lockId])
        locked = res.rows[0]?.locked === true
        if (!locked) return false
        await work()
        return true
      } catch (error) {
        // Destroy the connection on any lock or query failure so a session advisory lock never leaks back into the pool.
        releaseDestroy = true
        throw error
      } finally {
        if (locked && !broken) {
          try {
            await client.query('SELECT pg_advisory_unlock($1)', [lockId])
          } catch (_unlockErr) {
            // Destroy connection so a session-level advisory lock cannot leak back into the pool.
            releaseDestroy = true
          }
        }
        client.off('error', onError)
        client.release(releaseDestroy || broken)
      }
    },
    async withBlockingLock(lockId: number, work: () => Promise<void>): Promise<void> {
      const client = await pool.connect()
      let broken = false
      const onError = (): void => { broken = true }
      client.on('error', onError)
      let locked = false
      let releaseDestroy = false
      try {
        await client.query('SELECT pg_advisory_lock($1)', [lockId])
        locked = true
        await work()
      } catch (error) {
        releaseDestroy = true
        throw error
      } finally {
        if (locked && !broken) {
          try {
            await client.query('SELECT pg_advisory_unlock($1)', [lockId])
          } catch (_unlockErr) {
            // Destroy connection so a session-level advisory lock cannot leak back into the pool.
            releaseDestroy = true
          }
        }
        client.off('error', onError)
        client.release(releaseDestroy || broken)
      }
    },
    close: () => pool.end(),
  }
}

/** `sqlite:<path>` (or `sqlite::memory:`) or a `postgres://` URL. */
export function openDb(url: string, options?: { poolMax?: number }): Promise<Db> {
  if (url.startsWith('sqlite:')) return openSqlite(url.slice('sqlite:'.length) || ':memory:')
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) return openPostgres(url, options)
  throw new Error('DATABASE_URL must start with sqlite: or postgres://')
}

export interface RevisionNotificationMeta {
  readonly remote: boolean
}

export type RevisionListener = (reason: string, meta: RevisionNotificationMeta) => void

export interface RevisionNotifier {
  readonly originId: string
  formatPayload(reason: string): string
  subscribe(listener: RevisionListener): () => void
  notify(reason?: string, options?: { localOnly?: boolean }): Promise<void>
  close(): Promise<void>
}

const REVISION_CHANNEL = 'dsmatrix_rev'

export function formatRevisionChannelPayload(tenantId: string | undefined, reason: string, originId: string): string {
  const tenantTag = tenantId !== undefined && tenantId !== ''
    ? createHash('sha256').update(tenantId).digest('hex').slice(0, 8)
    : ''
  return tenantTag !== ''
    ? tenantTag + '|' + reason.slice(0, 48) + '|' + originId
    : reason.slice(0, 48) + '|' + originId
}

/**
 * Portable revision change broadcaster: in-process listeners on SQLite, plus
 * a single dedicated LISTEN/NOTIFY connection on PostgreSQL with reconnect backoff.
 */
export function createRevisionNotifier(db: Db, databaseUrl: string, tenantId?: string): RevisionNotifier {
  const originId = randomBytes(6).toString('hex')
  const tenantTag = tenantId !== undefined && tenantId !== ''
    ? createHash('sha256').update(tenantId).digest('hex').slice(0, 8)
    : ''
  const listeners = new Set<RevisionListener>()
  let closed = false
  const pendingEvents = new Set<string>()
  let emitScheduled = false

  const formatPayload = (reason: string): string => formatRevisionChannelPayload(tenantId, reason, originId)

  const emitLocal = (reason = 'change', remote = false): void => {
    if (closed) return
    pendingEvents.add((remote ? '1:' : '0:') + reason)
    if (emitScheduled) return
    emitScheduled = true
    queueMicrotask(() => {
      emitScheduled = false
      if (closed) {
        pendingEvents.clear()
        return
      }
      const events = [...pendingEvents]
      pendingEvents.clear()
      for (const entry of events) {
        const isRemote = entry.startsWith('1:')
        const eventReason = entry.slice(2)
        const meta: RevisionNotificationMeta = { remote: isRemote }
        for (const listener of [...listeners]) {
          try { listener(eventReason, meta) } catch (_listenerError) { /* listener errors must not break other waiters */ }
        }
      }
    })
  }

  if (db.engine !== 'postgres') {
    return {
      originId,
      formatPayload,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      notify(reason = 'change') {
        emitLocal(reason, false)
        return Promise.resolve()
      },
      close() {
        closed = true
        pendingEvents.clear()
        listeners.clear()
        return Promise.resolve()
      },
    }
  }

  let activeClient: { end(): Promise<void>; removeAllListeners(): void } | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectDelayMs = 500
  let started = false
  let hasConnectedOnce = false

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== undefined) return
    const delay = reconnectDelayMs
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15_000)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void connect()
    }, delay)
    reconnectTimer.unref()
  }

  const connect = async (): Promise<void> => {
    if (closed || activeClient !== undefined) return
    try {
      const pg = await import('pg')
      if (closed) return
      const client = new pg.default.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 })
      activeClient = client
      const onDrop = (): void => {
        if (activeClient !== client) return
        activeClient = undefined
        client.removeAllListeners()
        client.end().catch(() => undefined)
        scheduleReconnect()
      }
      client.on('error', onDrop)
      client.on('end', onDrop)
      client.on('notification', (msg: { channel?: string; payload?: string }) => {
        if (msg.channel !== REVISION_CHANNEL) return
        const raw = typeof msg.payload === 'string' ? msg.payload : ''
        if (tenantTag !== '') {
          const parts = raw.split('|')
          if (parts.length < 3 || parts[0] !== tenantTag) return
          const reason = parts[1] || 'change'
          const sender = parts[2] ?? ''
          if (sender !== '' && sender === originId) return
          emitLocal(reason, true)
          return
        }
        const sep = raw.indexOf('|')
        const reason = (sep >= 0 ? raw.slice(0, sep) : raw) || 'change'
        const sender = sep >= 0 ? raw.slice(sep + 1) : ''
        if (sender !== '' && sender === originId) return
        emitLocal(reason, true)
      })
      await client.connect()
      if (closed) {
        client.removeAllListeners()
        await client.end().catch(() => undefined)
        activeClient = undefined
        return
      }
      await client.query('LISTEN ' + REVISION_CHANNEL)
      if (closed) {
        client.removeAllListeners()
        await client.end().catch(() => undefined)
        activeClient = undefined
        return
      }
      reconnectDelayMs = 500
      const isReconnect = hasConnectedOnce
      hasConnectedOnce = true
      // Wake waiters after connect/reconnect so notifications emitted while disconnected are not lost.
      emitLocal(isReconnect ? 'reconnect' : 'connect', true)
    } catch {
      if (activeClient !== undefined) {
        const stale = activeClient
        activeClient = undefined
        stale.removeAllListeners()
        stale.end().catch(() => undefined)
      }
      scheduleReconnect()
    }
  }

  return {
    originId,
    formatPayload,
    subscribe(listener) {
      listeners.add(listener)
      if (!started && !closed) {
        started = true
        void connect()
      }
      return () => { listeners.delete(listener) }
    },
    async notify(reason = 'change', options?: { localOnly?: boolean }) {
      emitLocal(reason, false)
      if (closed || options?.localOnly === true) return
      await db.run('SELECT pg_notify($1, $2)', [REVISION_CHANNEL, formatPayload(reason)]).catch(() => undefined)
    },
    async close() {
      closed = true
      pendingEvents.clear()
      listeners.clear()
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
      }
      const client = activeClient
      activeClient = undefined
      if (client !== undefined) {
        client.removeAllListeners()
        await client.end().catch(() => undefined)
      }
    },
  }
}

export interface KbSearchRow {
  readonly tenantId: string
  readonly documentId: string
  readonly spaceId: string
  readonly relPath: string
  readonly relPathLower?: string
  readonly title: string
  readonly tagsText: string
  readonly summaryText: string
  readonly bodyText: string
  readonly indexedSha256?: string
  readonly updatedAt: number
}

export interface KbSearchScope {
  readonly spaceId: string
  /** `null` or `['']` grants the entire space; otherwise exact file or directory prefixes (POSIX, lowercase). */
  readonly prefixes: readonly string[] | null
}

export interface KbSearchHit {
  readonly documentId: string
  readonly spaceId: string
  readonly relPath: string
  readonly title: string
  readonly snippet: string
  readonly updatedAt: number
}

function escapeSqlLike(value: string): string {
  return value.replace(/[!%_]/g, ch => '!' + ch)
}

const CJK_QUERY_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u

function buildSqliteFtsQuery(raw: string): string | undefined {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map(tok => tok.replace(/"/g, '').trim())
    .filter(tok => tok.length > 0)
    .slice(0, 8)
  if (tokens.length === 0) return undefined
  return tokens.map(tok => `"${tok}"`).join(' AND ')
}

function buildSearchSnippet(row: {
  title: string
  rel_path: string
  tags_text: string
  summary_text: string
  body_text: string
}, terms: readonly string[]): string {
  const candidates = [row.body_text, row.summary_text, row.title, row.tags_text, row.rel_path]
  for (const field of candidates) {
    if (field === '') continue
    const lower = field.toLowerCase()
    let matchIdx = -1
    for (const term of terms) {
      const idx = lower.indexOf(term)
      if (idx >= 0 && (matchIdx < 0 || idx < matchIdx)) matchIdx = idx
    }
    if (matchIdx >= 0) {
      const start = Math.max(0, matchIdx - 50)
      const end = Math.min(field.length, matchIdx + 130)
      const prefix = start > 0 ? '…' : ''
      const suffix = end < field.length ? '…' : ''
      return (prefix + field.slice(start, end).replace(/\s+/g, ' ').trim() + suffix).slice(0, 200)
    }
  }
  const fallback = (row.summary_text || row.body_text || row.title || row.rel_path).replace(/\s+/g, ' ').trim()
  return fallback.length > 180 ? fallback.slice(0, 180) + '…' : fallback
}

export async function upsertKbDocumentSearch(db: Db, row: KbSearchRow): Promise<void> {
  const indexedSha = row.indexedSha256 ?? ''
  const relPathLower = (row.relPathLower ?? row.relPath).toLowerCase()
  await db.run(
    `INSERT INTO kb_document_search (tenant_id, document_id, space_id, rel_path, rel_path_lower, title, tags_text, summary_text, body_text, indexed_sha256, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (tenant_id, document_id) DO UPDATE SET
       space_id = $3, rel_path = $4, rel_path_lower = $5, title = $6, tags_text = $7, summary_text = $8, body_text = $9, indexed_sha256 = $10, updated_at = $11`,
    [row.tenantId, row.documentId, row.spaceId, row.relPath, relPathLower, row.title, row.tagsText, row.summaryText, row.bodyText, indexedSha, row.updatedAt],
  )
  if (db.engine === 'sqlite') {
    await db.run('DELETE FROM kb_document_search_fts WHERE tenant_id = $1 AND document_id = $2', [row.tenantId, row.documentId])
    await db.run(
      `INSERT INTO kb_document_search_fts (tenant_id, document_id, space_id, rel_path, title, tags_text, summary_text, body_text)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.tenantId, row.documentId, row.spaceId, row.relPath, row.title, row.tagsText, row.summaryText, row.bodyText],
    )
  }
}

export async function deleteKbDocumentSearch(db: Db, tenantId: string, documentId: string): Promise<void> {
  await db.run('DELETE FROM kb_document_search WHERE tenant_id = $1 AND document_id = $2', [tenantId, documentId])
  if (db.engine === 'sqlite') {
    await db.run('DELETE FROM kb_document_search_fts WHERE tenant_id = $1 AND document_id = $2', [tenantId, documentId])
  }
}

interface KbSearchRawRow {
  document_id: string
  space_id: string
  rel_path: string
  title: string
  tags_text: string
  summary_text: string
  body_text: string
  updated_at: number
}

/**
 * Portable full-text + CJK substring knowledge search with SQL-level ACL scope filtering.
 * Uses index-backed PostgreSQL GIN `to_tsvector('simple', ...)` or SQLite FTS5 `unicode61`
 * first for space-segmented queries, falling back to bounded substring matching for CJK or partial tokens.
 */
export async function searchKbDocuments(
  db: Db,
  params: {
    readonly tenantId: string
    readonly query: string
    readonly scopes: readonly KbSearchScope[]
    readonly spaceId?: string | undefined
    readonly pathPrefix?: string | undefined
    readonly limit?: number | undefined
  },
): Promise<KbSearchHit[]> {
  const cleaned = params.query.split('\0').join('').trim()
  if (cleaned === '' || params.scopes.length === 0) return []
  const limit = Math.max(1, Math.min(50, Math.floor(params.limit ?? 20)))
  const filteredScopes = params.spaceId !== undefined && params.spaceId !== ''
    ? params.scopes.filter(scope => scope.spaceId === params.spaceId)
    : params.scopes
  if (filteredScopes.length === 0) return []

  const baseParams: Param[] = [params.tenantId]
  const pushBase = (val: Param): string => {
    baseParams.push(val)
    return '$' + String(baseParams.length)
  }

  const scopeClauses: string[] = []
  for (const scope of filteredScopes) {
    const spaceParam = pushBase(scope.spaceId)
    if (scope.prefixes === null || scope.prefixes.includes('')) {
      scopeClauses.push(`s.space_id = ${spaceParam}`)
      continue
    }
    if (scope.prefixes.length === 0) continue
    const prefixParts: string[] = []
    for (const rawPrefix of scope.prefixes) {
      const cleanPrefix = rawPrefix.replace(/^\/+|\/+$/g, '').toLowerCase()
      if (cleanPrefix === '') continue
      const exactParam = pushBase(cleanPrefix)
      const likeParam = pushBase(escapeSqlLike(cleanPrefix) + '/%')
      prefixParts.push(`(s.rel_path_lower = ${exactParam} OR s.rel_path_lower LIKE ${likeParam} ESCAPE '!')`)
    }
    if (prefixParts.length > 0) {
      scopeClauses.push(`(s.space_id = ${spaceParam} AND (${prefixParts.join(' OR ')}))`)
    }
  }
  if (scopeClauses.length === 0) return []

  let pathFilterSql = ''
  if (params.pathPrefix !== undefined && params.pathPrefix.trim() !== '') {
    const cleanPrefix = params.pathPrefix.trim().replace(/^\/+|\/+$/g, '').toLowerCase()
    if (cleanPrefix !== '') {
      const exactP = pushBase(cleanPrefix)
      const likeP = pushBase(escapeSqlLike(cleanPrefix) + '/%')
      pathFilterSql = ` AND (s.rel_path_lower = ${exactP} OR s.rel_path_lower LIKE ${likeP} ESCAPE '!')`
    }
  }

  const terms = cleaned.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)
  if (terms.length === 0) return []
  const likeOp = db.engine === 'postgres' ? 'ILIKE' : 'LIKE'
  const fetchLimit = Math.min(200, limit * 3)
  const titleBoostValue = '%' + escapeSqlLike(terms[0] ?? cleaned.toLowerCase()) + '%'
  const hasCjk = CJK_QUERY_RE.test(cleaned)

  const runFilteredQuery = async (buildMatch: (push: (val: Param) => string) => string | undefined, maxRows: number): Promise<KbSearchRawRow[]> => {
    const sqlParams: Param[] = [...baseParams]
    const push = (val: Param): string => {
      sqlParams.push(val)
      return '$' + String(sqlParams.length)
    }
    const matchClause = buildMatch(push)
    if (matchClause === undefined) return []
    const titleBoostPattern = push(titleBoostValue)
    return db.all<KbSearchRawRow>(
      `SELECT s.document_id, s.space_id, s.rel_path, s.title, s.tags_text, s.summary_text, s.body_text, s.updated_at
       FROM kb_document_search s
       WHERE s.tenant_id = $1
         AND (${scopeClauses.join(' OR ')})
         ${pathFilterSql}
         AND ${matchClause}
       ORDER BY
         CASE WHEN s.title ${likeOp} ${titleBoostPattern} ESCAPE '!' OR s.rel_path ${likeOp} ${titleBoostPattern} ESCAPE '!' THEN 0 ELSE 1 END ASC,
         s.updated_at DESC,
         s.document_id ASC
       LIMIT ${String(maxRows)}`,
      sqlParams,
    )
  }

  const combined: KbSearchRawRow[] = []
  const seenIds = new Set<string>()
  const appendRows = (rows: readonly KbSearchRawRow[]): void => {
    for (const row of rows) {
      if (seenIds.has(row.document_id)) continue
      seenIds.add(row.document_id)
      combined.push(row)
      if (combined.length >= limit) break
    }
  }

  if (!hasCjk) {
    const ftsRows = await runFilteredQuery((push) => {
      if (db.engine === 'postgres') {
        const ftsParam = push(terms.join(' '))
        return `to_tsvector('simple', coalesce(s.title, '') || ' ' || coalesce(s.rel_path, '') || ' ' || coalesce(s.tags_text, '') || ' ' || coalesce(s.summary_text, '') || ' ' || coalesce(s.body_text, '')) @@ plainto_tsquery('simple', ${ftsParam})`
      }
      const ftsQuery = buildSqliteFtsQuery(cleaned)
      if (ftsQuery === undefined) return undefined
      const ftsParam = push(ftsQuery)
      return `s.document_id IN (SELECT document_id FROM kb_document_search_fts WHERE tenant_id = $1 AND kb_document_search_fts MATCH ${ftsParam})`
    }, fetchLimit)
    appendRows(ftsRows)
  }

  if (combined.length === 0) {
    const subRows = await runFilteredQuery((push) => {
      const substringParts: string[] = []
      for (const term of terms) {
        const p = push('%' + escapeSqlLike(term) + '%')
        substringParts.push(
          `(s.title ${likeOp} ${p} ESCAPE '!' OR s.rel_path ${likeOp} ${p} ESCAPE '!' OR s.tags_text ${likeOp} ${p} ESCAPE '!' OR s.summary_text ${likeOp} ${p} ESCAPE '!' OR s.body_text ${likeOp} ${p} ESCAPE '!')`,
        )
      }
      return '(' + substringParts.join(' AND ') + ')'
    }, fetchLimit)
    appendRows(subRows)
  }

  return combined.slice(0, limit).map(row => ({
    documentId: row.document_id,
    spaceId: row.space_id,
    relPath: row.rel_path,
    title: row.title,
    snippet: buildSearchSnippet(row, terms),
    updatedAt: Number(row.updated_at),
  }))
}
