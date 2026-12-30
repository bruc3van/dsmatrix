/**
 * Lightweight session-catalog collector mounted in `src/workbench-plugin` Host.
 * Tracks only session metadata (title, workspace folder basename, preset, turn
 * count, monotonic revision, timestamps) — never message contents — and flushes
 * incrementally over the parent local control bridge (`PUT /sessions/index`),
 * draining remaining batches on dispose and spooling unsent deltas to disk.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { callLocalControlBridge } from './workbench-rpc.ts'

export interface AttachSessionCatalogSyncOptions {
  readonly spoolDir?: string
  readonly clientHome?: string
  readonly scopeKey?: string
  readonly drainTimeoutMs?: number
}

interface SessionCatalogContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  effect?(fn: () => void | (() => void | Promise<void>), label?: string): () => void
}

interface SessionHeaderLike {
  cwd?: unknown
  agentPreset?: unknown
  kind?: unknown
  origin?: unknown
  parentId?: unknown
}

interface SessionEventLike {
  type?: unknown
  data?: Record<string, unknown>
  time?: unknown
}

interface SessionLike {
  id?: unknown
  parentId?: unknown
  header?: SessionHeaderLike
  readEvents?(): Promise<readonly SessionEventLike[]> | readonly SessionEventLike[]
}

interface SessionTitleServiceLike {
  get?(session: unknown): unknown
}

interface AgentsServiceLike {
  turnBoundaryOf?(session: unknown): { lastTurn?: unknown; openTurnStartSeq?: unknown } | undefined
}

interface SessionProjectionsServiceLike {
  getProjections?(session: unknown, keys?: readonly string[]): { values?: Record<string, unknown> } | undefined
}

interface TrackedSessionMeta {
  dshSessionId: string
  title: string
  hasRealTitle: boolean
  workspaceLabel: string | null
  preset: string | null
  turnCount: number
  updatedAt: number
  deletedAt: number | null
  revision: number
}

const FLUSH_DEBOUNCE_MS = 1_500
const BACKOFF_INITIAL_MS = 2_000
const BACKOFF_MAX_MS = 60_000
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000
const MAX_BATCH_SIZE = 100
const MAX_SPOOL_ENTRIES = 2_000
const PENDING_SPOOL_FILENAME = 'session-catalog-pending.json'

function isSubagentSession(session: SessionLike): boolean {
  if (session.header?.kind === 'subagent') return true
  if (session.header?.origin === 'subagent') return true
  if (typeof session.parentId === 'string' && session.parentId.trim() !== '') return true
  if (typeof session.header?.parentId === 'string' && session.header.parentId.trim() !== '') return true
  return false
}

function isUserMessageSource(source: unknown): boolean {
  if (source === undefined || source === 'user') return true
  if (typeof source === 'object' && source !== null && !Array.isArray(source)) {
    return (source as { kind?: unknown }).kind === 'user'
  }
  return false
}

function extractTitleString(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim().slice(0, 200)
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const titleField = (raw as { title?: unknown }).title
    if (typeof titleField === 'string' && titleField.trim() !== '') {
      return titleField.trim().slice(0, 200)
    }
  }
  return undefined
}

function toNonNegSafeInt(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : undefined
}

function readSpoolJson(spoolPath: string): unknown {
  try {
    return JSON.parse(readFileSync(spoolPath, 'utf8'))
  } catch (_corruptSpool) {
    // Corrupt or unreadable pending spool is ignored so startup stays clean.
    return undefined
  }
}

function removeSpoolFile(spoolPath: string): void {
  try {
    rmSync(spoolPath, { force: true })
  } catch (_removeSpoolErr) {
    // Best-effort cleanup of empty session-catalog spool file.
  }
}

function writeSpoolAtomic(
  spoolPath: string,
  entries: readonly TrackedSessionMeta[],
  scopeKey: string | undefined,
): void {
  const dir = dirname(spoolPath)
  const tmpPath = join(dir, `.session-catalog-pending.${randomBytes(6).toString('hex')}.tmp`)
  const payload = JSON.stringify({
    version: 1,
    scopeKey: scopeKey ?? null,
    entries: entries.map(({ hasRealTitle: _ignored, ...rest }) => rest),
  })
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(tmpPath, payload, { mode: 0o600 })
    renameSync(tmpPath, spoolPath)
  } catch (writeSpoolErr) {
    console.warn('[session-catalog] failed to write pending spool:', writeSpoolErr)
    try {
      rmSync(tmpPath, { force: true })
    } catch (_cleanupTmpErr) {
      // Best-effort cleanup of temporary spool file on write error.
    }
  }
}

function parseSpoolEntry(raw: unknown): TrackedSessionMeta | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const dshSessionId = typeof rec['dshSessionId'] === 'string' ? rec['dshSessionId'].trim() : ''
  const title = typeof rec['title'] === 'string' ? rec['title'].trim().slice(0, 200) : ''
  if (dshSessionId === '' || title === '') return undefined
  const workspaceLabel = typeof rec['workspaceLabel'] === 'string' && rec['workspaceLabel'].trim() !== ''
    ? rec['workspaceLabel'].trim().slice(0, 120)
    : null
  const preset = typeof rec['preset'] === 'string' && rec['preset'].trim() !== ''
    ? rec['preset'].trim().slice(0, 64)
    : null
  const turnCount = toNonNegSafeInt(rec['turnCount']) ?? 0
  const updatedAt = typeof rec['updatedAt'] === 'number' && Number.isFinite(rec['updatedAt']) && rec['updatedAt'] > 0
    ? Math.floor(rec['updatedAt'])
    : Date.now()
  const deletedAt = typeof rec['deletedAt'] === 'number' && Number.isFinite(rec['deletedAt']) && rec['deletedAt'] > 0
    ? Math.floor(rec['deletedAt'])
    : null
  const revision = toNonNegSafeInt(rec['revision']) ?? updatedAt
  return {
    dshSessionId,
    title,
    hasRealTitle: title !== 'Untitled' && title !== dshSessionId,
    workspaceLabel,
    preset,
    turnCount,
    updatedAt,
    deletedAt,
    revision,
  }
}

function waitWithTimeout(promise: Promise<unknown>, remainingMs: number): Promise<'done' | 'timeout'> {
  if (remainingMs <= 0) return Promise.resolve('timeout')
  return new Promise<'done' | 'timeout'>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve('timeout')
    }, remainingMs)
    timer.unref()
    void promise.then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve('done')
    }, () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve('done')
    })
  })
}

export function attachSessionCatalogSync(
  ctx: SessionCatalogContextLike,
  options?: AttachSessionCatalogSyncOptions,
): void {
  const effectiveSpoolDir = typeof options?.spoolDir === 'string' && options.spoolDir.trim() !== ''
    ? options.spoolDir.trim()
    : (typeof options?.clientHome === 'string' && options.clientHome.trim() !== ''
        ? options.clientHome.trim()
        : undefined)
  const scopeKey = typeof options?.scopeKey === 'string' && options.scopeKey.trim() !== ''
    ? options.scopeKey.trim()
    : undefined
  const spoolPath = effectiveSpoolDir !== undefined ? join(effectiveSpoolDir, PENDING_SPOOL_FILENAME) : undefined
  const drainTimeoutMs = typeof options?.drainTimeoutMs === 'number' && Number.isFinite(options.drainTimeoutMs) && options.drainTimeoutMs > 0
    ? Math.floor(options.drainTimeoutMs)
    : DEFAULT_DRAIN_TIMEOUT_MS

  const tracked = new Map<string, TrackedSessionMeta>()
  const dirtyIds = new Set<string>()
  const inFlightEntries = new Map<string, TrackedSessionMeta>()
  const hydratedTurnSessionIds = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | null = null
  let disposed = false
  let backoffMs = 0
  let pausedByStatus = false
  let lastRevision = 0

  const nextRevision = (): number => {
    lastRevision = Math.max(lastRevision + 1, Date.now())
    return lastRevision
  }

  const collectUnsentEntries = (): TrackedSessionMeta[] => {
    const merged = new Map<string, TrackedSessionMeta>()
    for (const [id, entry] of inFlightEntries) {
      merged.set(id, entry)
    }
    for (const id of dirtyIds) {
      const latest = tracked.get(id)
      if (latest !== undefined) merged.set(id, latest)
    }
    return [...merged.values()]
      .sort((a, b) => b.revision - a.revision || b.updatedAt - a.updatedAt)
      .slice(0, MAX_SPOOL_ENTRIES)
  }

  const syncSpoolFile = (): void => {
    if (spoolPath === undefined) return
    const unsent = collectUnsentEntries()
    if (unsent.length === 0) {
      removeSpoolFile(spoolPath)
      return
    }
    writeSpoolAtomic(spoolPath, unsent, scopeKey)
  }

  const flushBatchOnce = async (): Promise<boolean> => {
    if (inFlight !== null) {
      await inFlight
      return !pausedByStatus
    }
    if (pausedByStatus || dirtyIds.size === 0) return false
    const bridgeSocket = process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim()
    if (bridgeSocket === undefined || bridgeSocket === '') {
      return false
    }
    const batchIds = [...dirtyIds].slice(0, MAX_BATCH_SIZE)
    for (const id of batchIds) dirtyIds.delete(id)
    const batchMetas: TrackedSessionMeta[] = []
    for (const id of batchIds) {
      const item = tracked.get(id)
      if (item !== undefined) {
        const snapshot: TrackedSessionMeta = { ...item }
        batchMetas.push(snapshot)
        inFlightEntries.set(id, snapshot)
      }
    }
    if (batchMetas.length === 0) return false

    let batchSucceeded = false
    const work = (async () => {
      const payloadEntries = batchMetas.map(({ hasRealTitle: _ignored, ...rest }) => rest)
      let res: { status: number; data: unknown }
      try {
        res = await callLocalControlBridge('PUT', '/sessions/index', { entries: payloadEntries })
      } catch (_bridgeErr) {
        res = { status: 0, data: null }
      }
      for (const item of batchMetas) {
        const active = inFlightEntries.get(item.dshSessionId)
        if (active === item) inFlightEntries.delete(item.dshSessionId)
      }
      if (res.status >= 200 && res.status < 300) {
        backoffMs = 0
        pausedByStatus = false
        batchSucceeded = true
        if (dirtyIds.size === 0 && inFlightEntries.size === 0 && spoolPath !== undefined) {
          removeSpoolFile(spoolPath)
        }
      } else if ((res.status >= 400 && res.status < 500) || res.status === 503) {
        // Stop tight retry loops on auth/permission/unavailable errors until next local session event.
        pausedByStatus = true
        for (const item of batchMetas) dirtyIds.add(item.dshSessionId)
        syncSpoolFile()
      } else {
        backoffMs = backoffMs === 0 ? BACKOFF_INITIAL_MS : Math.min(backoffMs * 2, BACKOFF_MAX_MS)
        for (const item of batchMetas) dirtyIds.add(item.dshSessionId)
        syncSpoolFile()
      }
    })().finally(() => {
      if (inFlight === work) inFlight = null
      if (!disposed && !pausedByStatus && dirtyIds.size > 0) {
        scheduleFlush(backoffMs > 0 ? backoffMs : FLUSH_DEBOUNCE_MS)
      }
    })
    inFlight = work
    await work
    return batchSucceeded
  }

  const scheduleFlush = (delayMs = FLUSH_DEBOUNCE_MS): void => {
    if (disposed || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flushBatchOnce()
    }, delayMs)
    timer.unref()
  }

  const hydratePendingSpool = (): void => {
    if (spoolPath === undefined || !existsSync(spoolPath)) return
    const parsed = readSpoolJson(spoolPath)
    let rawEntries: unknown[] | undefined
    if (scopeKey !== undefined) {
      if (
        parsed !== null
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && (parsed as Record<string, unknown>)['version'] === 1
        && (parsed as Record<string, unknown>)['scopeKey'] === scopeKey
        && Array.isArray((parsed as Record<string, unknown>)['entries'])
      ) {
        rawEntries = (parsed as { entries: unknown[] }).entries
      } else {
        // Fail-closed: discard spool file written for a different org/device/account or legacy unscoped format.
        removeSpoolFile(spoolPath)
        return
      }
    } else if (Array.isArray(parsed)) {
      rawEntries = parsed
    } else if (
      parsed !== null
      && typeof parsed === 'object'
      && (parsed as Record<string, unknown>)['version'] === 1
      && ((parsed as Record<string, unknown>)['scopeKey'] === null || (parsed as Record<string, unknown>)['scopeKey'] === undefined)
      && Array.isArray((parsed as Record<string, unknown>)['entries'])
    ) {
      rawEntries = (parsed as { entries: unknown[] }).entries
    } else {
      return
    }
    let restored = 0
    for (const raw of rawEntries) {
      const entry = parseSpoolEntry(raw)
      if (entry === undefined) continue
      const existing = tracked.get(entry.dshSessionId)
      if (existing === undefined || entry.revision > existing.revision) {
        tracked.set(entry.dshSessionId, entry)
      }
      if (entry.revision > lastRevision) lastRevision = entry.revision
      dirtyIds.add(entry.dshSessionId)
      restored += 1
    }
    if (restored > 0) scheduleFlush(0)
  }

  const safeGetService = <T>(name: string): T | undefined => {
    if (typeof ctx.get !== 'function') return undefined
    try {
      return ctx.get(name) as T | undefined
    } catch (_serviceLookupErr) {
      // Optional upstream service is absent in this host composition.
      return undefined
    }
  }

  const resolveServiceTitle = (rawSession: unknown): string | undefined => {
    const titleSvc = safeGetService<SessionTitleServiceLike>('sessionTitle')
    if (titleSvc !== undefined && typeof titleSvc.get === 'function') {
      let value: unknown
      try {
        value = titleSvc.get(rawSession)
      } catch (_titleLookupErr) {
        // Ignore optional sessionTitle service lookup failure.
      }
      const extracted = extractTitleString(value)
      if (extracted !== undefined) return extracted
    }
    const projSvc = safeGetService<SessionProjectionsServiceLike>('sessionProjections')
    if (projSvc !== undefined && typeof projSvc.getProjections === 'function') {
      let snapshot: { values?: Record<string, unknown> } | undefined
      try {
        snapshot = projSvc.getProjections(rawSession, ['title'])
      } catch (_projTitleErr) {
        // Ignore optional sessionProjections title lookup failure.
      }
      const extracted = extractTitleString(snapshot?.values?.['title'])
      if (extracted !== undefined) return extracted
    }
    return undefined
  }

  const resolveSyncTurnCount = (rawSession: unknown): number | undefined => {
    const agentsSvc = safeGetService<AgentsServiceLike>('agents')
    if (agentsSvc !== undefined && typeof agentsSvc.turnBoundaryOf === 'function') {
      let boundary: { lastTurn?: unknown } | undefined
      try {
        boundary = agentsSvc.turnBoundaryOf(rawSession)
      } catch (_boundaryErr) {
        // Ignore optional turnBoundaryOf lookup failure.
      }
      const lastTurn = toNonNegSafeInt(boundary?.lastTurn)
      if (lastTurn !== undefined) return lastTurn
    }
    const projSvc = safeGetService<SessionProjectionsServiceLike>('sessionProjections')
    if (projSvc !== undefined && typeof projSvc.getProjections === 'function') {
      let snapshot: { values?: Record<string, unknown> } | undefined
      try {
        snapshot = projSvc.getProjections(rawSession)
      } catch (_projTurnErr) {
        // Ignore optional sessionProjections lookup failure.
      }
      const fromProj = toNonNegSafeInt(snapshot?.values?.['turnCount'])
        ?? toNonNegSafeInt(snapshot?.values?.['lastTurn'])
      if (fromProj !== undefined) return fromProj
    }
    return undefined
  }

  const hydrateTurnCountFromEvents = (sessionId: string, session: SessionLike): void => {
    if (hydratedTurnSessionIds.has(sessionId) || typeof session.readEvents !== 'function') return
    hydratedTurnSessionIds.add(sessionId)
    void Promise.resolve()
      .then(() => session.readEvents?.())
      .then((events) => {
        if (disposed || !Array.isArray(events)) return
        let maxTurn = 0
        let count = 0
        for (const ev of events) {
          if (ev?.type !== 'turn/start') continue
          count += 1
          const explicitTurn = toNonNegSafeInt(ev.data?.['turn'])
          if (explicitTurn !== undefined && explicitTurn > maxTurn) maxTurn = explicitTurn
        }
        const resolved = Math.max(maxTurn, count)
        const meta = tracked.get(sessionId)
        if (meta === undefined || resolved <= meta.turnCount) return
        meta.turnCount = resolved
        meta.revision = nextRevision()
        pausedByStatus = false
        dirtyIds.add(sessionId)
        scheduleFlush()
      }, () => {
        // Ignore optional readEvents failure; live turn/start events continue tracking.
      })
  }

  const upsertTracked = (session: SessionLike): TrackedSessionMeta | undefined => {
    if (isSubagentSession(session)) return undefined
    const id = typeof session?.id === 'string' ? session.id.trim() : ''
    if (id === '') return undefined
    let meta = tracked.get(id)
    const cwd = typeof session.header?.cwd === 'string' && session.header.cwd.trim() !== ''
      ? basename(session.header.cwd.trim())
      : null
    const preset = typeof session.header?.agentPreset === 'string' && session.header.agentPreset.trim() !== ''
      ? session.header.agentPreset.trim()
      : null
    const serviceTitle = resolveServiceTitle(session)
    const syncTurnCount = resolveSyncTurnCount(session)
    if (meta === undefined) {
      meta = {
        dshSessionId: id,
        title: serviceTitle ?? 'Untitled',
        hasRealTitle: serviceTitle !== undefined,
        workspaceLabel: cwd,
        preset,
        turnCount: syncTurnCount ?? 0,
        updatedAt: Date.now(),
        deletedAt: null,
        revision: nextRevision(),
      }
      tracked.set(id, meta)
      if (syncTurnCount === undefined) {
        hydrateTurnCountFromEvents(id, session)
      }
    } else {
      if (serviceTitle !== undefined) {
        meta.title = serviceTitle
        meta.hasRealTitle = true
      }
      if (cwd !== null) meta.workspaceLabel = cwd
      if (preset !== null) meta.preset = preset
      if (syncTurnCount !== undefined && syncTurnCount > meta.turnCount) {
        meta.turnCount = syncTurnCount
      } else if (syncTurnCount === undefined) {
        hydrateTurnCountFromEvents(id, session)
      }
      meta.updatedAt = Date.now()
      meta.revision = nextRevision()
    }
    pausedByStatus = false
    dirtyIds.add(id)
    scheduleFlush()
    return meta
  }

  const register = (): (() => Promise<void>) => {
    hydratePendingSpool()
    const unsubs: Array<() => void> = []
    if (typeof ctx.on === 'function') {
      const u1 = ctx.on('session/created', (rawSession) => {
        if (rawSession !== null && typeof rawSession === 'object') {
          upsertTracked(rawSession as SessionLike)
        }
      })
      if (typeof u1 === 'function') unsubs.push(u1)

      const u2 = ctx.on('session/event', (rawSession, rawEvent) => {
        if (rawSession === null || typeof rawSession !== 'object' || rawEvent === null || typeof rawEvent !== 'object') return
        const ev = rawEvent as SessionEventLike
        if (ev.type !== 'session/title' && ev.type !== 'turn/start' && ev.type !== 'user/message') return
        if (ev.type === 'user/message') {
          const role = ev.data?.['role']
          const source = ev.data?.['source']
          if ((role !== undefined && role !== 'user') || !isUserMessageSource(source)) return
        }
        const meta = upsertTracked(rawSession as SessionLike)
        if (meta === undefined) return
        if (ev.type === 'session/title' && typeof ev.data?.['title'] === 'string' && ev.data['title'].trim() !== '') {
          meta.title = ev.data['title'].trim().slice(0, 200)
          meta.hasRealTitle = true
        } else if (ev.type === 'turn/start') {
          const explicitTurn = toNonNegSafeInt(ev.data?.['turn'])
          meta.turnCount = explicitTurn !== undefined && explicitTurn > 0
            ? Math.max(meta.turnCount, explicitTurn)
            : meta.turnCount + 1
        }
        meta.updatedAt = typeof ev.time === 'number' && Number.isFinite(ev.time) ? Math.floor(ev.time) : Date.now()
        meta.revision = nextRevision()
        pausedByStatus = false
        dirtyIds.add(meta.dshSessionId)
        scheduleFlush()
      })
      if (typeof u2 === 'function') unsubs.push(u2)

      const u3 = ctx.on('session/disposed', () => {
        if (dirtyIds.size > 0 && !pausedByStatus) void flushBatchOnce()
      })
      if (typeof u3 === 'function') unsubs.push(u3)
    }
    return async () => {
      disposed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      for (const u of unsubs.reverse()) u()
      const deadline = Date.now() + drainTimeoutMs
      if (inFlight !== null) {
        const status = await waitWithTimeout(inFlight, deadline - Date.now())
        if (status === 'timeout') {
          syncSpoolFile()
          return
        }
      }
      while (!pausedByStatus && dirtyIds.size > 0 && Date.now() < deadline) {
        const flushPromise = flushBatchOnce()
        const status = await waitWithTimeout(flushPromise, deadline - Date.now())
        if (status === 'timeout') break
        const ok = await flushPromise
        if (!ok) break
      }
      syncSpoolFile()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'dsmatrix-workbench: session-catalog-sync')
  } else {
    register()
  }
}
