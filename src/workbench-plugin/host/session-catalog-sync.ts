/**
 * Lightweight session-catalog collector mounted in `src/workbench-plugin` Host.
 * Tracks only session metadata (title, workspace folder basename, preset, turn
 * count, timestamps) — never message contents — and flushes incrementally over
 * the parent local control bridge (`PUT /sessions/index`).
 */

import { basename } from 'node:path'
import { callLocalControlBridge } from './workbench-rpc.ts'

interface SessionCatalogContextLike {
  get?(name: string): unknown
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  effect?(fn: () => void | (() => void | Promise<void>), label?: string): () => void
}

interface SessionHeaderLike {
  cwd?: unknown
  agentPreset?: unknown
  kind?: unknown
  parentId?: unknown
}

interface SessionLike {
  id?: unknown
  parentId?: unknown
  header?: SessionHeaderLike
}

interface SessionTitleServiceLike {
  get?(session: unknown): string | undefined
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
}

const FLUSH_DEBOUNCE_MS = 1_500
const BACKOFF_INITIAL_MS = 2_000
const BACKOFF_MAX_MS = 60_000

function isSubagentSession(session: SessionLike): boolean {
  if (session.header?.kind === 'subagent') return true
  if (typeof session.parentId === 'string' && session.parentId.trim() !== '') return true
  if (typeof session.header?.parentId === 'string' && session.header.parentId.trim() !== '') return true
  return false
}

export function attachSessionCatalogSync(ctx: SessionCatalogContextLike): void {
  const tracked = new Map<string, TrackedSessionMeta>()
  const dirtyIds = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let flushing = false
  let disposed = false
  let backoffMs = 0
  let pausedByStatus = false

  const flush = async (): Promise<void> => {
    if (flushing || pausedByStatus || dirtyIds.size === 0) return
    const bridgeSocket = process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim()
    if (bridgeSocket === undefined || bridgeSocket === '') {
      dirtyIds.clear()
      return
    }
    flushing = true
    const batchIds = [...dirtyIds].slice(0, 100)
    for (const id of batchIds) dirtyIds.delete(id)
    const entries = batchIds
      .map((id) => tracked.get(id))
      .filter((item): item is TrackedSessionMeta => item !== undefined)
      .map(({ hasRealTitle: _ignored, ...rest }) => rest)
    try {
      if (entries.length > 0) {
        const res = await callLocalControlBridge('PUT', '/sessions/index', { entries })
        if (res.status >= 200 && res.status < 300) {
          backoffMs = 0
          pausedByStatus = false
        } else if ((res.status >= 400 && res.status < 500) || res.status === 503) {
          // Stop tight retry loops on auth/permission/unavailable errors until next local session event.
          pausedByStatus = true
          if (!disposed) {
            for (const item of entries) dirtyIds.add(item.dshSessionId)
          }
        } else if (!disposed) {
          backoffMs = backoffMs === 0 ? BACKOFF_INITIAL_MS : Math.min(backoffMs * 2, BACKOFF_MAX_MS)
          for (const item of entries) dirtyIds.add(item.dshSessionId)
        }
      }
    } finally {
      flushing = false
      if (!disposed && !pausedByStatus && dirtyIds.size > 0) {
        scheduleFlush(backoffMs > 0 ? backoffMs : FLUSH_DEBOUNCE_MS)
      }
    }
  }

  const scheduleFlush = (delayMs = FLUSH_DEBOUNCE_MS): void => {
    if (disposed || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, delayMs)
    timer.unref()
  }

  const resolveServiceTitle = (rawSession: unknown): string | undefined => {
    const titleSvc = typeof ctx.get === 'function' ? ctx.get('sessionTitle') as SessionTitleServiceLike | undefined : undefined
    if (titleSvc === undefined || typeof titleSvc.get !== 'function') return undefined
    let value: unknown
    try {
      value = titleSvc.get(rawSession)
    } catch (_titleLookupErr) {
      // Ignore optional sessionTitle service lookup failure.
    }
    if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 200)
    return undefined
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
    if (meta === undefined) {
      meta = {
        dshSessionId: id,
        title: serviceTitle ?? (cwd !== null ? `Session (${cwd})` : `Session ${id.slice(0, 8)}`),
        hasRealTitle: serviceTitle !== undefined,
        workspaceLabel: cwd,
        preset,
        turnCount: 0,
        updatedAt: Date.now(),
        deletedAt: null,
      }
      tracked.set(id, meta)
    } else {
      if (serviceTitle !== undefined) {
        meta.title = serviceTitle
        meta.hasRealTitle = true
      }
      if (cwd !== null) meta.workspaceLabel = cwd
      if (preset !== null) meta.preset = preset
      meta.updatedAt = Date.now()
    }
    pausedByStatus = false
    dirtyIds.add(id)
    scheduleFlush()
    return meta
  }

  const register = (): (() => Promise<void>) => {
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
        const ev = rawEvent as { type?: unknown; data?: Record<string, unknown>; time?: unknown }
        if (ev.type !== 'session/title' && ev.type !== 'turn/start' && ev.type !== 'user/message') return
        if (ev.type === 'user/message') {
          const role = ev.data?.['role']
          const source = ev.data?.['source']
          if ((role !== undefined && role !== 'user') || (source !== undefined && source !== 'user')) return
        }
        const meta = upsertTracked(rawSession as SessionLike)
        if (meta === undefined) return
        if (ev.type === 'session/title' && typeof ev.data?.['title'] === 'string' && ev.data['title'].trim() !== '') {
          meta.title = ev.data['title'].trim().slice(0, 200)
          meta.hasRealTitle = true
        } else if (ev.type === 'turn/start') {
          meta.turnCount += 1
        }
        meta.updatedAt = typeof ev.time === 'number' && Number.isFinite(ev.time) ? Math.floor(ev.time) : Date.now()
        pausedByStatus = false
        dirtyIds.add(meta.dshSessionId)
        scheduleFlush()
      })
      if (typeof u2 === 'function') unsubs.push(u2)

      const u3 = ctx.on('session/disposed', () => {
        if (dirtyIds.size > 0 && !pausedByStatus) void flush()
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
      if (!pausedByStatus) await flush()
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'dsmatrix-workbench: session-catalog-sync')
  } else {
    register()
  }
}
