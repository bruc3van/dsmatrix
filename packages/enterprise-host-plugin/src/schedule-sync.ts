/**
 * `scheduleSync` sub-module for `@dsmatrix/plugin-enterprise-host`.
 *
 * Subscribes to upstream `'schedule/changed'`, calls `ctx.schedule.catalog()`,
 * maps all 7 upstream `ScheduleCatalogEntry` kinds strictly (`active` ->
 * `enabled=true` & `scheduledAt`, `paused`/`ended` -> `enabled=false` &
 * `scheduledAt=null`, `rrule` `TZID` extraction with `'UTC'` fallback), syncs
 * through the local control bridge (`PUT /schedules/sync`), and applies remote
 * admin disable directives via `ctx.schedule.edit(...)` while reporting real
 * `ScheduleInputError` / `schedule_not_found` / `schedule_conflict` outcomes.
 */

import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type {
  EnterpriseHostScheduleSyncConfig,
  HostContextLike,
  ScheduleCatalogEntryLike,
  ScheduleServiceLike,
} from './types.ts'

export interface MappedPersonalSchedule {
  externalScheduleId: string
  name: string
  prompt: string
  scheduleKind: ScheduleCatalogEntryLike['kind']
  scheduleExpr: string
  timeZone: string
  status: 'active' | 'paused' | 'ended'
  scheduledAt: string | null
  lastDeliveryAt: string | null
}

export interface DisableDirectiveOutcome {
  externalScheduleId: string
  ok: boolean
  code?: string
  error?: string
}

export interface ScheduleSyncHandle {
  syncNow(): Promise<{ synced: number; disableOutcomes: DisableDirectiveOutcome[] }>
  cleanup(): Promise<void>
}

const DEFAULT_DEBOUNCE_MS = 500
const DEFAULT_PERIODIC_MS = 60_000
const CHUNK_TARGET_BYTES = 512 * 1024

function partitionScheduleEntries(
  entries: readonly MappedPersonalSchedule[],
  maxChunkBytes = CHUNK_TARGET_BYTES,
): MappedPersonalSchedule[][] {
  if (entries.length === 0) return [[]]
  const chunks: MappedPersonalSchedule[][] = []
  let current: MappedPersonalSchedule[] = []
  let currentBytes = 2
  for (const entry of entries) {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (current.length > 0 && currentBytes + entryBytes > maxChunkBytes) {
      chunks.push(current)
      current = []
      currentBytes = 2
    }
    current.push(entry)
    currentBytes += entryBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export function extractRRuleTimeZone(rrule: string | undefined): string {
  if (typeof rrule !== 'string' || rrule === '') return 'UTC'
  const match = /DTSTART;[^:\r\n]*TZID=([^:;\r\n]+)/iu.exec(rrule)
  const zone = match?.[1]?.trim()
  if (zone !== undefined && zone !== '' && isValidTimeZone(zone)) return zone
  return 'UTC'
}

export function mapScheduleCatalogEntry(entry: ScheduleCatalogEntryLike): MappedPersonalSchedule {
  const isActive = entry.status === 'active'
  let timeZone = 'UTC'
  let exprObj: Record<string, unknown>
  switch (entry.kind) {
    case 'after':
      exprObj = { afterSeconds: entry.afterSeconds ?? 0 }
      break
    case 'at':
      exprObj = { at: entry.scheduledAt }
      break
    case 'every':
      exprObj = { everySeconds: entry.everySeconds ?? 60 }
      break
    case 'daily':
      timeZone = typeof entry.timeZone === 'string' && isValidTimeZone(entry.timeZone) ? entry.timeZone : 'UTC'
      exprObj = { time: entry.time ?? '09:00:00', timeZone }
      break
    case 'weekly':
      timeZone = typeof entry.timeZone === 'string' && isValidTimeZone(entry.timeZone) ? entry.timeZone : 'UTC'
      exprObj = { time: entry.time ?? '09:00:00', weekdays: Array.isArray(entry.weekdays) ? [...entry.weekdays] : [1], timeZone }
      break
    case 'cron':
      timeZone = typeof entry.timeZone === 'string' && isValidTimeZone(entry.timeZone) ? entry.timeZone : 'UTC'
      exprObj = { expression: entry.expression ?? '* * * * *', timeZone }
      break
    case 'rrule':
      timeZone = extractRRuleTimeZone(entry.rrule)
      exprObj = { rrule: entry.rrule ?? '' }
      break
  }
  return {
    externalScheduleId: entry.id,
    name: entry.title,
    prompt: entry.prompt,
    scheduleKind: entry.kind,
    scheduleExpr: JSON.stringify(exprObj),
    timeZone,
    status: entry.status,
    scheduledAt: isActive ? entry.scheduledAt : null,
    lastDeliveryAt: entry.lastDelivery?.deliveredAt ?? null,
  }
}

function safeGet<T>(ctx: HostContextLike, key: string): T | undefined {
  if (typeof ctx.get === 'function') return ctx.get(key) as T | undefined
  return (ctx as Record<string, unknown>)[key] as T | undefined
}

function disposeResource(resource: unknown): Promise<void> | void {
  if (typeof resource === 'function') {
    const out = (resource as () => unknown)()
    return out instanceof Promise ? out.then(() => undefined) : undefined
  }
  if (resource !== null && typeof resource === 'object' && 'dispose' in resource) {
    const fn = (resource as { dispose?: unknown }).dispose
    if (typeof fn === 'function') {
      const out = fn.call(resource)
      return out instanceof Promise ? out.then(() => undefined) : undefined
    }
  }
  return undefined
}

async function sendJsonViaBridgeOrHttp(
  endpoint: string,
  payload: unknown,
  bridgeToken?: string,
  socketPathOverride?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const jsonText = JSON.stringify(payload)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(jsonText, 'utf8')),
  }
  if (bridgeToken !== undefined && bridgeToken !== '') {
    headers['authorization'] = `Bearer ${bridgeToken}`
  }
  const isHttp = endpoint.startsWith('http://') || endpoint.startsWith('https://')
  const isHttps = endpoint.startsWith('https://')
  return new Promise((resolveReq, rejectReq) => {
    const reqOpts: http.RequestOptions = isHttp
      ? (() => {
          const url = new URL(endpoint)
          return {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port,
            path: url.pathname + url.search,
            method: 'PUT',
            headers,
          }
        })()
      : {
          socketPath: endpoint,
          path: socketPathOverride ?? '/schedules/sync',
          method: 'PUT',
          headers,
        }
    const requester = isHttps ? https.request : http.request
    const req = requester(reqOpts, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        let body: Record<string, unknown> = {}
        if (raw !== '') {
          let parsed: unknown
          try {
            parsed = JSON.parse(raw)
          } catch (_nonJson) {
            // Non-JSON response body leaves empty object.
          }
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          }
        }
        resolveReq({ status: res.statusCode ?? 500, body })
      })
    })
    req.setTimeout(15_000, () => req.destroy(new Error('schedule sync request timed out')))
    req.on('error', rejectReq)
    req.write(jsonText)
    req.end()
  })
}

export function attachScheduleSyncModule(
  ctx: HostContextLike,
  config: EnterpriseHostScheduleSyncConfig,
): ScheduleSyncHandle {
  if (config.enabled === false) {
    return {
      syncNow: async () => ({ synced: 0, disableOutcomes: [] }),
      cleanup: async () => undefined,
    }
  }

  const debounceMs = config.syncDebounceMs ?? DEFAULT_DEBOUNCE_MS
  const periodicMs = config.periodicSyncMs ?? DEFAULT_PERIODIC_MS
  const sourceDeviceId = config.sourceDeviceId?.trim() || process.env['DSMATRIX_DEVICE_ID']?.trim() || ''
  let liveSchedule: ScheduleServiceLike | undefined = safeGet<ScheduleServiceLike>(ctx, 'schedule')
  let disposed = false
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let periodicTimer: ReturnType<typeof setInterval> | undefined
  let syncChain: Promise<unknown> = Promise.resolve()
  let pendingDisableOutcomes: DisableDirectiveOutcome[] = []
  let suppressDebounceDepth = 0
  const disposers: Array<() => Promise<void> | void> = []

  const resolveEndpoint = (): { endpoint: string; token?: string } | undefined => {
    const bridgeSocket = process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim()
    const bridgeToken = process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']?.trim()
    if (bridgeSocket !== undefined && bridgeSocket !== '' && bridgeToken !== undefined && bridgeToken !== '') {
      const endpoint = bridgeSocket.startsWith('http://') || bridgeSocket.startsWith('https://')
        ? new URL('/schedules/sync', bridgeSocket).href
        : bridgeSocket
      return { endpoint, token: bridgeToken }
    }
    if (config.syncEndpoint !== undefined && config.syncEndpoint.trim() !== '') {
      return { endpoint: config.syncEndpoint.trim() }
    }
    return undefined
  }

  const isCommittedSyncResponse = (res: { status: number; body: Record<string, unknown> } | undefined): boolean => (
    res !== undefined
    && res.status >= 200
    && res.status < 300
    && res.body['staged'] !== true
    && typeof res.body['synced'] === 'number'
  )

  const sendSnapshot = async (
    target: { endpoint: string; token?: string },
    entries: readonly MappedPersonalSchedule[],
    disableResults: readonly DisableDirectiveOutcome[],
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const singlePayload = {
      sourceDeviceId,
      entries,
      ...(disableResults.length > 0 ? { disableResults } : {}),
    }
    const singlePayloadBytes = Buffer.byteLength(JSON.stringify(singlePayload), 'utf8')
    if (entries.length === 0 || singlePayloadBytes <= CHUNK_TARGET_BYTES) {
      return sendJsonViaBridgeOrHttp(target.endpoint, singlePayload, target.token, '/schedules/sync')
    }
    const chunks = partitionScheduleEntries(entries, CHUNK_TARGET_BYTES)
    const syncId = randomUUID()
    const isHttp = target.endpoint.startsWith('http://') || target.endpoint.startsWith('https://')
    const chunkEndpoint = isHttp
      ? (target.endpoint.endsWith('/schedules/sync')
          ? `${target.endpoint}/chunks`
          : new URL('/schedules/sync/chunks', target.endpoint).href)
      : target.endpoint
    let lastRes: { status: number; body: Record<string, unknown> } = { status: 200, body: {} }
    for (let i = 0; i < chunks.length; i += 1) {
      const isLast = i === chunks.length - 1
      lastRes = await sendJsonViaBridgeOrHttp(
        chunkEndpoint,
        {
          sourceDeviceId,
          syncId,
          chunkIndex: i,
          totalChunks: chunks.length,
          entries: chunks[i],
          ...(isLast && disableResults.length > 0 ? { disableResults } : {}),
        },
        target.token,
        '/schedules/sync/chunks',
      )
      if (i === 0 && lastRes.status === 404 && singlePayloadBytes <= 950_000) {
        return sendJsonViaBridgeOrHttp(target.endpoint, singlePayload, target.token, '/schedules/sync')
      }
      if (lastRes.status < 200 || lastRes.status >= 300) {
        return lastRes
      }
    }
    return lastRes
  }

  const runSync = async (): Promise<{ synced: number; disableOutcomes: DisableDirectiveOutcome[] }> => {
    const scheduleSvc = liveSchedule ?? safeGet<ScheduleServiceLike>(ctx, 'schedule')
    const target = resolveEndpoint()
    if (disposed || scheduleSvc === undefined || target === undefined || typeof scheduleSvc.catalog !== 'function') {
      return { synced: 0, disableOutcomes: [] }
    }
    const rawEntries = await scheduleSvc.catalog()
    const mapped = rawEntries.map(mapScheduleCatalogEntry)
    const outcomesToSend = pendingDisableOutcomes
    pendingDisableOutcomes = []

    let res: { status: number; body: Record<string, unknown> }
    try {
      res = await sendSnapshot(target, mapped, outcomesToSend)
    } catch (err) {
      pendingDisableOutcomes = [...outcomesToSend, ...pendingDisableOutcomes]
      throw err
    }
    if (!isCommittedSyncResponse(res)) {
      pendingDisableOutcomes = [...outcomesToSend, ...pendingDisableOutcomes]
      return { synced: 0, disableOutcomes: [] }
    }

    const disableOutcomes: DisableDirectiveOutcome[] = []
    let nextDisableIds = Array.isArray(res.body['disableExternalIds'])
      ? res.body['disableExternalIds'].filter((item): item is string => typeof item === 'string' && item !== '')
      : []
    let currentEntries = rawEntries
    for (let round = 0; round < 3 && nextDisableIds.length > 0; round += 1) {
      const roundOutcomes: DisableDirectiveOutcome[] = []
      const entryStatusById = new Map(currentEntries.map((e) => [e.id, e.status]))
      for (const extId of nextDisableIds) {
        const curStatus = entryStatusById.get(extId)
        if (curStatus === 'paused' || curStatus === 'ended') {
          roundOutcomes.push({ externalScheduleId: extId, ok: true })
          continue
        }
        suppressDebounceDepth += 1
        try {
          const editRes = await scheduleSvc.edit({
            id: extId,
            action: 'update',
            patch: { active: false },
          })
          if (editRes !== null && typeof editRes === 'object' && 'code' in editRes && typeof editRes.code === 'string') {
            roundOutcomes.push({ externalScheduleId: extId, ok: false, code: editRes.code })
          } else {
            roundOutcomes.push({ externalScheduleId: extId, ok: true })
          }
        } catch (err) {
          const errCode = typeof (err as { code?: unknown })?.code === 'string'
            ? (err as { code: string }).code
            : 'edit_error'
          const errMsg = err instanceof Error ? err.message : String(err)
          roundOutcomes.push({ externalScheduleId: extId, ok: false, code: errCode, error: errMsg })
        } finally {
          suppressDebounceDepth = Math.max(0, suppressDebounceDepth - 1)
        }
      }
      disableOutcomes.push(...roundOutcomes)
      pendingDisableOutcomes.push(...roundOutcomes)
      currentEntries = await scheduleSvc.catalog()
      const refreshed = currentEntries.map(mapScheduleCatalogEntry)
      const ack = await sendSnapshot(target, refreshed, pendingDisableOutcomes).catch(() => undefined)
      if (isCommittedSyncResponse(ack) && ack !== undefined) {
        pendingDisableOutcomes = []
        nextDisableIds = Array.isArray(ack.body['disableExternalIds'])
          ? ack.body['disableExternalIds'].filter((item): item is string => typeof item === 'string' && item !== '')
          : []
      } else {
        break
      }
    }
    return { synced: mapped.length, disableOutcomes }
  }

  const syncNow = (): Promise<{ synced: number; disableOutcomes: DisableDirectiveOutcome[] }> => {
    const next = syncChain.then(() => runSync())
    syncChain = next.catch(() => undefined)
    return next
  }

  const scheduleDebouncedSync = (): void => {
    if (disposed || suppressDebounceDepth > 0) return
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void syncNow().catch(() => undefined)
    }, debounceMs)
    debounceTimer.unref()
  }

  const attachToSchedule = (schedCtx: HostContextLike): (() => void) => {
    liveSchedule = safeGet<ScheduleServiceLike>(schedCtx, 'schedule')
    const unsubs: Array<() => void> = []
    if (typeof schedCtx.on === 'function') {
      const unsub = schedCtx.on('schedule/changed', () => {
        scheduleDebouncedSync()
      })
      if (typeof unsub === 'function') unsubs.push(unsub)
    }
    scheduleDebouncedSync()
    return () => {
      liveSchedule = undefined
      for (const u of unsubs.reverse()) u()
    }
  }

  if (typeof ctx.inject === 'function') {
    const fork = ctx.inject(['schedule'], (s) => attachToSchedule(s))
    disposers.push(() => disposeResource(fork))
  } else {
    disposers.push(attachToSchedule(ctx))
  }

  if (periodicMs > 0) {
    periodicTimer = setInterval(() => {
      void syncNow().catch(() => undefined)
    }, periodicMs)
    periodicTimer.unref()
  }

  return {
    syncNow,
    async cleanup() {
      disposed = true
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer)
        debounceTimer = undefined
      }
      if (periodicTimer !== undefined) {
        clearInterval(periodicTimer)
        periodicTimer = undefined
      }
      for (const fn of disposers.reverse()) {
        await fn()
      }
      await syncChain
    },
  }
}
