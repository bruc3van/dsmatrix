/**
 * What the built-in gateway knows about models and money: the model catalog
 * (the names people use, the upstream each goes to, and its price), one record
 * per request, the totals the console reads, and the limits checked before a
 * request is forwarded.
 *
 * Money is kept as integers: prices in micro-yuan per million tokens, costs in
 * micro-yuan. A model without a price is "unpriced": its calls add no cost and
 * are counted apart, never as free.
 * @module @dsmatrix/server/metering
 */

import {
  DEFAULT_REASONING_EFFORTS, Invalid, parseModelInput, parseModelReasoningEfforts,
  type ModelInputModality, type ModelReasoningEfforts,
} from '@dsmatrix/protocol'
import type { ServerConfig } from './config.ts'
import { newId, sha256, type Sealer } from './crypto.ts'
import type { Db, Param } from './db.ts'
import { HttpError } from './http.ts'

export const PERIODS = ['minute', '5h', 'day', 'week', 'month'] as const
export const METRICS = ['tokens', 'cost', 'requests'] as const
export const SCOPES = ['tenant', 'department', 'member_default', 'user'] as const
export const QUOTA_ACTIONS = ['block', 'fallback'] as const
export const QUOTA_TARGETS = ['llm', 'mcp'] as const
export type Period = typeof PERIODS[number]
export type Metric = typeof METRICS[number]
export type Scope = typeof SCOPES[number]
export type QuotaAction = typeof QUOTA_ACTIONS[number]
export type QuotaTarget = typeof QUOTA_TARGETS[number]

const MILLION = 1_000_000
const HOUR = 3_600_000
const DAY = 86_400_000

// ---------- time ----------

const zoneFormats = new Map<string, Intl.DateTimeFormat>()

/** Milliseconds to add to a UTC instant to read the wall clock in `timeZone`. */
function zoneOffset(at: number, timeZone: string): number {
  let format = zoneFormats.get(timeZone)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    zoneFormats.set(timeZone, format)
  }
  const parts: Record<string, string> = {}
  for (const part of format.formatToParts(at)) parts[part.type] = part.value
  const wall = Date.UTC(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']), Number(parts['hour']), Number(parts['minute']), Number(parts['second']))
  return wall - Math.floor(at / 1000) * 1000
}

/** Resolve a wall-clock midnight using the offsets on both sides of its date. */
function calendarBoundary(wall: number, timeZone: string): number {
  const before = wall - zoneOffset(wall - DAY, timeZone)
  const after = wall - zoneOffset(wall + DAY, timeZone)
  if (before === after || before + zoneOffset(before, timeZone) === wall) return before
  if (after + zoneOffset(after, timeZone) === wall) return after
  // If the clock jumps over midnight, advance by the size of the gap.
  return Math.max(before, after)
}

const localDayCache = new Map<string, { start: number; end: number; day: string }>()

/** The local calendar day of an instant, `YYYY-MM-DD`. */
export function localDay(at: number, timeZone: string): string {
  const cached = localDayCache.get(timeZone)
  if (cached !== undefined && at >= cached.start && at < cached.end) return cached.day
  const day = new Date(at + zoneOffset(at, timeZone)).toISOString().slice(0, 10)
  const window = periodWindow('day', at, timeZone)
  if (window.reset !== undefined && at >= window.start && at < window.reset) {
    localDayCache.set(timeZone, { start: window.start, end: window.reset, day })
  }
  return day
}

/**
 * Where a limit's current window starts, and when it next resets. Day, week
 * (from Monday) and month follow the local calendar; minute and 5h roll.
 */
export function periodWindow(period: Period, now: number, timeZone: string): { start: number; reset?: number; rolling: boolean; length?: number } {
  if (period === 'minute') return { start: now - 60_000, rolling: true, length: 60_000 }
  if (period === '5h') return { start: now - 5 * HOUR, rolling: true, length: 5 * HOUR }
  const local = now + zoneOffset(now, timeZone)
  const midnight = Math.floor(local / DAY) * DAY
  if (period === 'day') return { start: calendarBoundary(midnight, timeZone), reset: calendarBoundary(midnight + DAY, timeZone), rolling: false }
  if (period === 'week') {
    const sinceMonday = (new Date(midnight).getUTCDay() + 6) % 7
    const monday = midnight - sinceMonday * DAY
    return { start: calendarBoundary(monday, timeZone), reset: calendarBoundary(monday + 7 * DAY, timeZone), rolling: false }
  }
  const date = new Date(midnight)
  const first = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
  return { start: calendarBoundary(first, timeZone), reset: calendarBoundary(next, timeZone), rolling: false }
}

// ---------- tokens and cost ----------

export interface Tokens { input: number; cacheRead: number; output: number; reasoning: number }

/**
 * Token counts from an OpenAI-style `usage` object. Chat Completions,
 * Responses and DeepSeek's cache fields are all read; `input` is the part of
 * the prompt that was not served from the provider's cache.
 */
export function tokensFrom(usage: Record<string, unknown> | undefined): Tokens {
  const num = (value: unknown): number => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0 }
  const nested = (key: string, field: string): unknown => (usage?.[key] as Record<string, unknown> | undefined)?.[field]
  const prompt = num(usage?.['prompt_tokens'] ?? usage?.['input_tokens'])
  const cached = num(nested('prompt_tokens_details', 'cached_tokens') ?? nested('input_tokens_details', 'cached_tokens') ?? usage?.['prompt_cache_hit_tokens'])
  const cacheRead = Math.min(cached, prompt)
  return {
    input: prompt - cacheRead,
    cacheRead,
    output: num(usage?.['completion_tokens'] ?? usage?.['output_tokens']),
    reasoning: num(nested('completion_tokens_details', 'reasoning_tokens') ?? nested('output_tokens_details', 'reasoning_tokens')),
  }
}

export interface Prices { input: number | null; output: number | null; cacheRead: number | null }

/** Cost in micro-yuan, or null when the model has no price. Cache reads fall back to the input price. */
export function costOf(tokens: Tokens, prices: Prices): number | null {
  if (prices.input === null || prices.output === null) return null
  const cacheRead = prices.cacheRead ?? prices.input
  return Math.round((tokens.input * prices.input + tokens.cacheRead * cacheRead + tokens.output * prices.output) / MILLION)
}

// ---------- shapes ----------

export interface Upstream { id: string; name: string; baseUrl: string; hasKey: boolean; builtin: boolean; models: number }

export interface CatalogModel {
  id: string
  name: string
  upstreamId: string
  upstreamModel: string
  /** Yuan per million tokens. */
  prices: { input: number | null; output: number | null; cacheRead: number | null }
  contextWindow: number | null
  maxTokens: number | null
  input: ModelInputModality[]
  reasoningEfforts: false | ModelReasoningEfforts | null
  tags: string[]
  recommended: boolean
  enabled: boolean
  updatedAt: number
}

export interface Quota {
  id: string
  targetType: QuotaTarget
  targetId: string | null
  scopeType: Scope
  scopeId: string | null
  period: Period
  metric: Metric
  /** Tokens, requests, or micro-yuan for cost. */
  amount: number
  action: QuotaAction
  fallbackModel: string | null
  updatedAt: number
}

export interface RequestRecord {
  userId: string
  /** The device whose key sent the request. */
  deviceId?: string | null
  /** The task run whose key sent the request. */
  runId?: string | null
  departmentId: string | null
  startedAt: number
  endpoint: string
  model: string
  servedModel?: string | null
  upstreamId?: string | null
  fallbackFrom?: string | null
  client?: string | null
  stream: boolean
  status: 'ok' | 'error' | 'refused'
  httpStatus: number
  error?: string | null
  stopReason?: string | null
  tokens: Tokens
  costMicros: number | null
  ttftMs?: number | null
  durationMs: number
}

export interface UsageFilter { from: string; to: string; userId?: string; departmentIds?: string[]; model?: string; status?: string; client?: string }

export interface McpRequestRecord {
  userId: string
  deviceId?: string | null
  runId?: string | null
  departmentId: string | null
  startedAt: number
  mcpId: string
  method: string
  toolName?: string | null
  client?: string | null
  status: 'ok' | 'error' | 'refused'
  httpStatus: number
  error?: string | null
  durationMs: number
}

export interface McpUsageFilter { from: string; to: string; userId?: string; departmentIds?: string[]; mcpId?: string; toolName?: string; status?: string }

interface ModelRow {
  id: string; name: string; upstream_id: string; upstream_model: string; input_price: number | null; output_price: number | null
  cache_read_price: number | null; context_window: number | null; max_tokens?: number | null
  input_modalities?: string | null; reasoning_efforts?: string | null; tags: string; recommended: number; enabled: number; updated_at: number
}
interface QuotaRow {
  id: string; target_type: QuotaTarget | null; target_id: string | null; scope_type: Scope; scope_id: string | null
  period: Period; metric: Metric; amount: number; action: QuotaAction; fallback_model: string | null; updated_at: number
}

export const CATALOG_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/
const toYuan = (micros: number | null): number | null => (micros === null || micros === undefined ? null : Number(micros) / MILLION)
const toMicros = (value: unknown, field: string): number | null => {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000) throw new HttpError(400, 'invalid_' + field)
  return Math.round(n * MILLION)
}

function derivedModelTags(input: readonly ModelInputModality[], reasoningEfforts: false | ModelReasoningEfforts | null): string[] {
  const out: string[] = []
  if (reasoningEfforts !== null && reasoningEfforts !== false) out.push('reasoning')
  if (input.includes('image')) out.push('vision')
  return out
}

function modelFromRow(row: ModelRow): CatalogModel {
  let legacyTags: string[] = []
  try { legacyTags = (JSON.parse(row.tags) as unknown[]).filter((tag): tag is string => typeof tag === 'string') } catch { legacyTags = [] }
  let input: ModelInputModality[] | undefined
  if (typeof row.input_modalities === 'string' && row.input_modalities !== '') {
    try { input = parseModelInput(JSON.parse(row.input_modalities), 'input') } catch { input = undefined }
  }
  input ??= legacyTags.includes('vision') ? ['text', 'image'] : ['text']

  let reasoningEfforts: false | ModelReasoningEfforts | null = null
  if (typeof row.reasoning_efforts === 'string' && row.reasoning_efforts !== '') {
    try { reasoningEfforts = parseModelReasoningEfforts(JSON.parse(row.reasoning_efforts), 'reasoningEfforts') } catch { reasoningEfforts = null }
  } else if ((row.reasoning_efforts === null || row.reasoning_efforts === undefined) && legacyTags.includes('reasoning')) {
    reasoningEfforts = { ...DEFAULT_REASONING_EFFORTS }
  }

  return {
    id: row.id, name: row.name, upstreamId: row.upstream_id, upstreamModel: row.upstream_model,
    prices: { input: toYuan(row.input_price), output: toYuan(row.output_price), cacheRead: toYuan(row.cache_read_price) },
    contextWindow: row.context_window === null ? null : Number(row.context_window),
    maxTokens: row.max_tokens === null || row.max_tokens === undefined ? null : Number(row.max_tokens),
    input,
    reasoningEfforts,
    tags: derivedModelTags(input, reasoningEfforts),
    recommended: Number(row.recommended) === 1, enabled: Number(row.enabled) === 1, updatedAt: Number(row.updated_at),
  }
}

function quotaFromRow(row: QuotaRow): Quota {
  return {
    id: row.id, targetType: row.target_type === 'mcp' ? 'mcp' : 'llm', targetId: row.target_id ?? null,
    scopeType: row.scope_type, scopeId: row.scope_id, period: row.period, metric: row.metric, amount: Number(row.amount),
    action: row.action, fallbackModel: row.fallback_model, updatedAt: Number(row.updated_at),
  }
}

/** The SQL aggregate for one metric over `gateway_requests`, including interrupted or timed-out streams that already consumed tokens. */
function metricSql(metric: Metric): string {
  if (metric === 'tokens') return "SUM(CASE WHEN status = 'ok' OR error IN ('stream_interrupted', 'upstream_timeout', 'client_aborted') THEN input_tokens + cache_read_tokens + output_tokens ELSE 0 END)"
  if (metric === 'cost') return "SUM(CASE WHEN status = 'ok' OR error IN ('stream_interrupted', 'upstream_timeout', 'client_aborted') THEN COALESCE(cost_micros, 0) ELSE 0 END)"
  return "SUM(CASE WHEN status <> 'refused' THEN 1 ELSE 0 END)"
}

export interface DailyUsageDelta {
  userId: string
  promptTokens: number
  completionTokens: number
}

interface PendingGatewayRecord {
  entry: RequestRecord
  day: string
  daily?: DailyUsageDelta
  onCommitted?: () => void
  resolve: () => void
  reject: (error: unknown) => void
}

const GATEWAY_RECORD_BATCH_LIMIT = 200

export function createMetering(
  db: Db,
  tenantId: string,
  sealer: Sealer,
  config: ServerConfig,
  departmentsSource?: () => Promise<ReadonlyArray<{ id: string; parent_id: string | null }>>,
  storeCacheVersion?: () => number,
) {
  const timeZone = config.timeZone
  const builtin = config.gateway.upstreamUrl
  const CACHE_TTL_MS = 2_000
  const MAX_UPSTREAM_TARGETS_CACHE = 500
  let cacheVersion = 0
  let syncedStoreVersion = storeCacheVersion?.() ?? 0
  let modelsCache: { at: number; list: CatalogModel[]; byId: Map<string, CatalogModel> } | undefined
  let quotasCache: { at: number; list: Quota[] } | undefined
  const upstreamTargetsCache = new Map<string, { at: number; value: { url: string; key?: string } }>()
  let inFlightLlmTotal = 0
  const inFlightLlmByUser = new Map<string, number>()
  const inFlightLlmByDept = new Map<string, number>()
  let inFlightMcpTotal = 0
  const inFlightMcpByUser = new Map<string, number>()
  const inFlightMcpByDept = new Map<string, number>()
  const inFlightMcpById = new Map<string, number>()
  const inFlightMcpByIdUser = new Map<string, number>()
  const inFlightMcpByIdDept = new Map<string, number>()

  function addCount(map: Map<string, number>, key: string, delta: number): void {
    const next = (map.get(key) ?? 0) + delta
    if (next <= 0) map.delete(key)
    else map.set(key, next)
  }

  function inFlightForQuota(quota: Quota, personId: string, mcpId?: string): number {
    if (quota.targetType === 'mcp') {
      const targetId = mcpId ?? quota.targetId
      if (quota.targetId !== null && targetId !== null) {
        if (quota.scopeType === 'tenant') return inFlightMcpById.get(targetId) ?? 0
        if (quota.scopeType === 'department' && quota.scopeId !== null) return inFlightMcpByIdDept.get(targetId + '|' + quota.scopeId) ?? 0
        return inFlightMcpByIdUser.get(targetId + '|' + personId) ?? 0
      }
      if (quota.scopeType === 'tenant') return inFlightMcpTotal
      if (quota.scopeType === 'department' && quota.scopeId !== null) return inFlightMcpByDept.get(quota.scopeId) ?? 0
      return inFlightMcpByUser.get(personId) ?? 0
    }
    if (quota.metric !== 'requests') return 0
    if (quota.scopeType === 'tenant') return inFlightLlmTotal
    if (quota.scopeType === 'department' && quota.scopeId !== null) return inFlightLlmByDept.get(quota.scopeId) ?? 0
    return inFlightLlmByUser.get(personId) ?? 0
  }

  function reserveLlmInFlight(person: { id: string; department_id: string | null }, deptAncestors: readonly string[]): () => void {
    let released = false
    inFlightLlmTotal += 1
    addCount(inFlightLlmByUser, person.id, 1)
    for (const deptId of deptAncestors) addCount(inFlightLlmByDept, deptId, 1)
    return () => {
      if (released) return
      released = true
      inFlightLlmTotal = Math.max(0, inFlightLlmTotal - 1)
      addCount(inFlightLlmByUser, person.id, -1)
      for (const deptId of deptAncestors) addCount(inFlightLlmByDept, deptId, -1)
    }
  }

  function reserveMcpInFlight(person: { id: string; department_id: string | null }, mcpId: string, count: number, deptAncestors: readonly string[]): () => void {
    if (count <= 0) return () => undefined
    let released = false
    inFlightMcpTotal += count
    addCount(inFlightMcpByUser, person.id, count)
    addCount(inFlightMcpById, mcpId, count)
    addCount(inFlightMcpByIdUser, mcpId + '|' + person.id, count)
    for (const deptId of deptAncestors) {
      addCount(inFlightMcpByDept, deptId, count)
      addCount(inFlightMcpByIdDept, mcpId + '|' + deptId, count)
    }
    return () => {
      if (released) return
      released = true
      inFlightMcpTotal = Math.max(0, inFlightMcpTotal - count)
      addCount(inFlightMcpByUser, person.id, -count)
      addCount(inFlightMcpById, mcpId, -count)
      addCount(inFlightMcpByIdUser, mcpId + '|' + person.id, -count)
      for (const deptId of deptAncestors) {
        addCount(inFlightMcpByDept, deptId, -count)
        addCount(inFlightMcpByIdDept, mcpId + '|' + deptId, -count)
      }
    }
  }

  function invalidateCache(): void {
    cacheVersion += 1
    modelsCache = undefined
    quotasCache = undefined
    upstreamTargetsCache.clear()
  }

  function syncStoreCacheVersion(): void {
    if (storeCacheVersion === undefined) return
    const current = storeCacheVersion()
    if (current !== syncedStoreVersion) {
      syncedStoreVersion = current
      invalidateCache()
    }
  }

  // ---------- upstreams ----------

  async function upstreams(): Promise<Upstream[]> {
    const rows = await db.all<{ id: string; name: string; base_url: string; key_sealed: string | null }>(
      'SELECT id, name, base_url, key_sealed FROM upstreams WHERE tenant_id = $1 ORDER BY created_at', [tenantId])
    const counts = new Map((await db.all<{ upstream_id: string; n: number }>(
      'SELECT upstream_id, COUNT(*) AS n FROM catalog_models WHERE tenant_id = $1 GROUP BY upstream_id', [tenantId])).map(row => [row.upstream_id, Number(row.n)]))
    return [
      ...builtin !== undefined ? [{ id: 'default', name: 'DSMATRIX_UPSTREAM_URL', baseUrl: builtin, hasKey: config.gateway.upstreamKey !== undefined, builtin: true, models: counts.get('default') ?? 0 }] : [],
      ...rows.map(row => ({ id: row.id, name: row.name, baseUrl: row.base_url, hasKey: row.key_sealed !== null, builtin: false, models: counts.get(row.id) ?? 0 })),
    ]
  }

  /** Where to send a request for this upstream, with its key; undefined when it does not exist. */
  async function upstreamTarget(id: string): Promise<{ url: string; key?: string } | undefined> {
    if (id === 'default') return builtin === undefined ? undefined : { url: builtin, ...config.gateway.upstreamKey !== undefined && { key: config.gateway.upstreamKey } }
    syncStoreCacheVersion()
    const now = Date.now()
    const cached = upstreamTargetsCache.get(id)
    if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached.value
    const fetchedVersion = cacheVersion
    const row = await db.get<{ base_url: string; key_sealed: string | null }>('SELECT base_url, key_sealed FROM upstreams WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    const value = row === undefined ? undefined : { url: row.base_url, ...row.key_sealed !== null && { key: sealer.open(row.key_sealed) } }
    if (value !== undefined && cacheVersion === fetchedVersion) {
      if (upstreamTargetsCache.size >= MAX_UPSTREAM_TARGETS_CACHE && !upstreamTargetsCache.has(id)) {
        const oldest = upstreamTargetsCache.keys().next().value
        if (oldest !== undefined) upstreamTargetsCache.delete(oldest)
      }
      upstreamTargetsCache.set(id, { at: now, value })
    }
    return value
  }

  function baseUrl(value: unknown): string {
    if (typeof value !== 'string') throw new HttpError(400, 'invalid_base_url')
    let url: URL
    try { url = new URL(value.trim()) } catch { throw new HttpError(400, 'invalid_base_url') }
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') throw new HttpError(400, 'invalid_base_url')
    return url.href.replace(/\/+$/, '')
  }

  async function saveUpstream(id: string | undefined, input: { name?: unknown; baseUrl?: unknown; apiKey?: unknown }): Promise<Upstream> {
    if (id === 'default') throw new HttpError(400, 'builtin_upstream')
    const name = typeof input.name === 'string' && input.name.trim() !== '' && input.name.length <= 80 ? input.name.trim() : undefined
    const now = Date.now()
    const key = typeof input.apiKey === 'string' && input.apiKey.trim() !== '' ? sealer.seal(input.apiKey.trim()) : undefined
    if (id === undefined) {
      if (name === undefined) throw new HttpError(400, 'invalid_name')
      const created = newId('up')
      await db.run('INSERT INTO upstreams (id, tenant_id, name, base_url, key_sealed, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)',
        [created, tenantId, name, baseUrl(input.baseUrl), key ?? null, now])
      id = created
    } else {
      const existing = await db.get<{ id: string; base_url: string; key_sealed: string | null }>('SELECT id, base_url, key_sealed FROM upstreams WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (existing === undefined) throw new HttpError(404, 'upstream_not_found')
      const nextBaseUrl = input.baseUrl !== undefined ? baseUrl(input.baseUrl) : undefined
      if (nextBaseUrl !== undefined && nextBaseUrl !== existing.base_url && existing.key_sealed !== null && key === undefined) {
        throw new HttpError(400, 'upstream_credentials_changed_target', 'Changing upstream baseUrl requires re-entering the API key.')
      }
      if (name !== undefined) await db.run('UPDATE upstreams SET name = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4', [name, now, tenantId, id])
      if (nextBaseUrl !== undefined) await db.run('UPDATE upstreams SET base_url = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4', [nextBaseUrl, now, tenantId, id])
      if (key !== undefined) await db.run('UPDATE upstreams SET key_sealed = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4', [key, now, tenantId, id])
    }
    invalidateCache()
    const saved = (await upstreams()).find(item => item.id === id)
    if (saved === undefined) throw new HttpError(404, 'upstream_not_found')
    return saved
  }

  async function deleteUpstream(id: string): Promise<void> {
    if (id === 'default') throw new HttpError(400, 'builtin_upstream')
    const used = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM catalog_models WHERE tenant_id = $1 AND upstream_id = $2', [tenantId, id])
    if (Number(used?.n ?? 0) > 0) throw new HttpError(409, 'upstream_in_use')
    await db.run('DELETE FROM upstreams WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    invalidateCache()
  }

  // ---------- catalog ----------

  async function loadModelsSnapshot(): Promise<{ list: CatalogModel[]; byId: Map<string, CatalogModel> }> {
    syncStoreCacheVersion()
    const now = Date.now()
    if (modelsCache !== undefined && now - modelsCache.at < CACHE_TTL_MS) return modelsCache
    const fetchedVersion = cacheVersion
    const list = (await db.all<ModelRow>('SELECT * FROM catalog_models WHERE tenant_id = $1 ORDER BY recommended DESC, id', [tenantId])).map(modelFromRow)
    const byId = new Map(list.map(entry => [entry.id, entry]))
    const snapshot = { at: now, list, byId }
    if (cacheVersion === fetchedVersion) modelsCache = snapshot
    return snapshot
  }

  async function models(): Promise<CatalogModel[]> {
    return (await loadModelsSnapshot()).list
  }

  async function model(id: string): Promise<CatalogModel | undefined> {
    return (await loadModelsSnapshot()).byId.get(id)
  }

  function parsePositiveTokenLimit(value: unknown, fallback: number | null, errorCode: string): number | null {
    if (value === undefined) return fallback
    if (value === null || value === '') return null
    if (typeof value !== 'number' && typeof value !== 'string') throw new HttpError(400, errorCode)
    const raw = typeof value === 'string' ? value.trim() : value
    if (raw === '') return null
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1 || n > 100_000_000) throw new HttpError(400, errorCode)
    return n
  }

  async function saveModel(id: string, input: Record<string, unknown>, createOnly = false): Promise<CatalogModel> {
    if (!CATALOG_MODEL_ID.test(id)) throw new HttpError(400, 'invalid_model_id')
    const existing = await model(id)
    const upstreamId = typeof input['upstreamId'] === 'string' ? input['upstreamId'] : existing?.upstreamId
    if (upstreamId === undefined || await upstreamTarget(upstreamId) === undefined) throw new HttpError(400, 'upstream_not_found')
    const upstreamModel = typeof input['upstreamModel'] === 'string' && input['upstreamModel'].trim() !== '' ? input['upstreamModel'].trim() : existing?.upstreamModel ?? id
    const name = typeof input['name'] === 'string' && input['name'].trim() !== '' ? input['name'].trim().slice(0, 80) : existing?.name ?? id
    const prices = (input['prices'] ?? {}) as Record<string, unknown>
    const priceOf = (field: 'input' | 'output' | 'cacheRead'): number | null =>
      field in prices ? toMicros(prices[field], 'price') : existing?.prices[field] === null || existing === undefined ? null : Math.round((existing.prices[field] ?? 0) * MILLION)
    const contextWindow = parsePositiveTokenLimit(input['contextWindow'], existing?.contextWindow ?? null, 'invalid_context_window')
    const maxTokens = parsePositiveTokenLimit(input['maxTokens'], existing?.maxTokens ?? null, 'invalid_max_tokens')
    const legacyTags = Array.isArray(input['tags']) ? input['tags'].filter((tag): tag is string => typeof tag === 'string') : undefined
    let resolvedInput: ModelInputModality[]
    if (input['input'] !== undefined) {
      try {
        resolvedInput = parseModelInput(input['input'], 'input')
      } catch (error) {
        throw new HttpError(400, 'invalid_input', error instanceof Invalid ? error.message : 'invalid input modalities')
      }
    } else if (legacyTags !== undefined) {
      resolvedInput = legacyTags.includes('vision') ? ['text', 'image'] : ['text']
    } else {
      resolvedInput = existing?.input ?? ['text']
    }

    let reasoningEfforts: false | ModelReasoningEfforts | null
    if (input['reasoningEfforts'] !== undefined) {
      if (input['reasoningEfforts'] === null) {
        reasoningEfforts = null
      } else {
        try {
          reasoningEfforts = parseModelReasoningEfforts(input['reasoningEfforts'], 'reasoningEfforts')
        } catch (error) {
          throw new HttpError(400, 'invalid_reasoning_efforts', error instanceof Invalid ? error.message : 'invalid reasoning efforts')
        }
      }
    } else if (legacyTags !== undefined) {
      reasoningEfforts = legacyTags.includes('reasoning')
        ? (existing?.reasoningEfforts ? existing.reasoningEfforts : { ...DEFAULT_REASONING_EFFORTS })
        : null
    } else {
      reasoningEfforts = existing?.reasoningEfforts ?? null
    }

    const tags = derivedModelTags(resolvedInput, reasoningEfforts)
    const flag = (key: string, fallback: boolean): number => (typeof input[key] === 'boolean' ? (input[key] ? 1 : 0) : fallback ? 1 : 0)
    const now = Date.now()
    const values: Param[] = [
      name, upstreamId, upstreamModel, priceOf('input'), priceOf('output'), priceOf('cacheRead'),
      contextWindow, maxTokens, JSON.stringify(resolvedInput), reasoningEfforts === null ? null : JSON.stringify(reasoningEfforts),
      JSON.stringify(tags), flag('recommended', existing?.recommended ?? false), flag('enabled', existing?.enabled ?? true), now, tenantId, id,
    ]
    if (existing === undefined || createOnly) {
      if (existing !== undefined) throw new HttpError(409, 'model_id_taken')
      const written = await db.run('INSERT INTO catalog_models (name, upstream_id, upstream_model, input_price, output_price, cache_read_price, context_window, max_tokens, input_modalities, reasoning_efforts, tags, recommended, enabled, updated_at, tenant_id, id, created_at) '
        + 'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $14)'
        + (createOnly ? ' ON CONFLICT (tenant_id, id) DO NOTHING' : ''), values)
      if (written === 0) throw new HttpError(409, 'model_id_taken')
    } else {
      await db.run('UPDATE catalog_models SET name = $1, upstream_id = $2, upstream_model = $3, input_price = $4, output_price = $5, cache_read_price = $6, context_window = $7, '
        + 'max_tokens = $8, input_modalities = $9, reasoning_efforts = $10, tags = $11, recommended = $12, enabled = $13, updated_at = $14 WHERE tenant_id = $15 AND id = $16', values)
    }
    invalidateCache()
    const saved = await model(id)
    if (saved === undefined) throw new HttpError(500, 'model_not_saved')
    return saved
  }

  async function deleteModel(id: string): Promise<void> {
    await db.run('DELETE FROM catalog_models WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    invalidateCache()
  }

  /** Keep published IDs stable, even when a second provider offers the same model name. */
  async function addUpstreamModels(upstreamId: string, selected: unknown[]): Promise<CatalogModel[]> {
    const catalog = await models()
    const usedIds = new Set(catalog.map(entry => entry.id))
    const registered = new Set(catalog.filter(entry => entry.upstreamId === upstreamId).map(entry => entry.upstreamModel))
    const added: CatalogModel[] = []
    for (const entry of selected) {
      if (entry === null || typeof entry !== 'object' || !('upstreamModel' in entry) || typeof entry.upstreamModel !== 'string') {
        throw new HttpError(400, 'invalid_model_id')
      }
      const upstreamModel = entry.upstreamModel.trim()
      if (!upstreamModel) throw new HttpError(400, 'invalid_model_id')
      if (registered.has(upstreamModel)) continue
      const scoped = upstreamId + '/' + upstreamModel
      const alias = CATALOG_MODEL_ID.test(scoped) && !usedIds.has(scoped) ? scoped : upstreamId + '/' + sha256(upstreamModel).slice(0, 20)
      const id = CATALOG_MODEL_ID.test(upstreamModel) && !usedIds.has(upstreamModel) ? upstreamModel : alias
      added.push(await saveModel(id, { ...entry, upstreamId, upstreamModel, enabled: true }, true))
      usedIds.add(id)
      registered.add(upstreamModel)
    }
    return added
  }

  // ---------- requests ----------

  const pendingRecords: PendingGatewayRecord[] = []
  let flushingRecords = false
  let flushWaiters: Array<() => void> = []

  async function writeRecordBatch(batch: readonly PendingGatewayRecord[]): Promise<void> {
    const params: Param[] = []
    const valuesSql: string[] = []
    const dailyTotals = new Map<string, { userId: string; day: string; requests: number; promptTokens: number; completionTokens: number; costMicros: number }>()
    for (const item of batch) {
      const entry = item.entry
      const offset = params.length
      params.push(
        newId('req'), tenantId, entry.userId, entry.departmentId, entry.startedAt, item.day, entry.endpoint, entry.model,
        entry.servedModel ?? null, entry.upstreamId ?? null, entry.fallbackFrom ?? null, entry.client ?? null, entry.stream ? 1 : 0,
        entry.status, entry.httpStatus, entry.error ?? null, entry.stopReason ?? null,
        entry.tokens.input, entry.tokens.cacheRead, entry.tokens.output, entry.tokens.reasoning, entry.costMicros, entry.ttftMs ?? null, entry.durationMs, entry.deviceId ?? null, entry.runId ?? null,
      )
      valuesSql.push(
        '($' + String(offset + 1) + ', $' + String(offset + 2) + ', $' + String(offset + 3) + ', $' + String(offset + 4) + ', $' + String(offset + 5)
        + ', $' + String(offset + 6) + ', $' + String(offset + 7) + ', $' + String(offset + 8) + ', $' + String(offset + 9) + ', $' + String(offset + 10)
        + ', $' + String(offset + 11) + ', $' + String(offset + 12) + ', $' + String(offset + 13) + ', $' + String(offset + 14) + ', $' + String(offset + 15)
        + ', $' + String(offset + 16) + ', $' + String(offset + 17) + ', $' + String(offset + 18) + ', $' + String(offset + 19) + ', $' + String(offset + 20)
        + ', $' + String(offset + 21) + ', $' + String(offset + 22) + ', $' + String(offset + 23) + ', $' + String(offset + 24) + ', $' + String(offset + 25) + ', $' + String(offset + 26) + ')',
      )
      if (item.daily !== undefined) {
        const key = item.daily.userId + '|' + item.day
        const costMicros = entry.costMicros ?? 0
        const existing = dailyTotals.get(key)
        if (existing === undefined) {
          dailyTotals.set(key, {
            userId: item.daily.userId,
            day: item.day,
            requests: 1,
            promptTokens: item.daily.promptTokens,
            completionTokens: item.daily.completionTokens,
            costMicros,
          })
        } else {
          existing.requests += 1
          existing.promptTokens += item.daily.promptTokens
          existing.completionTokens += item.daily.completionTokens
          existing.costMicros += costMicros
        }
      }
    }
    const insertSql = 'INSERT INTO gateway_requests (id, tenant_id, user_id, department_id, started_at, day, endpoint, model, served_model, upstream_id, fallback_from, client, stream, '
      + 'status, http_status, error, stop_reason, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, cost_micros, ttft_ms, duration_ms, device_id, run_id) '
      + 'VALUES ' + valuesSql.join(', ')
    if (dailyTotals.size === 0) {
      await db.run(insertSql, params)
      return
    }
    // Sort keys so concurrent flushes acquire gateway_usage row locks in deterministic order.
    const sortedDaily = [...dailyTotals.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v)
    await db.transaction(async (tx) => {
      await tx.run(insertSql, params)
      for (const agg of sortedDaily) {
        await tx.run(
          `INSERT INTO gateway_usage (tenant_id, user_id, day, requests, prompt_tokens, completion_tokens, cost_micros)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (tenant_id, user_id, day) DO UPDATE SET
             requests = gateway_usage.requests + EXCLUDED.requests,
             prompt_tokens = gateway_usage.prompt_tokens + EXCLUDED.prompt_tokens,
             completion_tokens = gateway_usage.completion_tokens + EXCLUDED.completion_tokens,
             cost_micros = gateway_usage.cost_micros + EXCLUDED.cost_micros`,
          [tenantId, agg.userId, agg.day, agg.requests, agg.promptTokens, agg.completionTokens, agg.costMicros],
        )
      }
    }, { isolation: 'read_committed' })
  }

  async function runRecordFlush(): Promise<void> {
    flushingRecords = true
    try {
      while (pendingRecords.length > 0) {
        const batch = pendingRecords.splice(0, GATEWAY_RECORD_BATCH_LIMIT)
        try {
          await writeRecordBatch(batch)
          for (const item of batch) {
            item.onCommitted?.()
            item.resolve()
          }
        } catch (batchError) {
          if (batch.length === 1) {
            batch[0]?.reject(batchError)
            continue
          }
          // Fall back to single-row commits so one bad record does not drop healthy records in the same batch.
          for (const item of batch) {
            try {
              await writeRecordBatch([item])
              item.onCommitted?.()
              item.resolve()
            } catch (itemError) {
              item.reject(itemError)
            }
          }
        }
      }
    } finally {
      flushingRecords = false
      if (pendingRecords.length > 0) {
        void runRecordFlush()
      } else if (flushWaiters.length > 0) {
        const waiters = flushWaiters
        flushWaiters = []
        for (const resolve of waiters) resolve()
      }
    }
  }

  const PENDING_RECORDS_LIMIT = 10_000

  function recordWithDaily(entry: RequestRecord, daily?: DailyUsageDelta, onCommitted?: () => void): Promise<void> {
    if (pendingRecords.length >= PENDING_RECORDS_LIMIT) {
      return Promise.reject(new Error('metering queue capacity reached (' + String(PENDING_RECORDS_LIMIT) + ')'))
    }
    const day = localDay(entry.startedAt, timeZone)
    return new Promise<void>((resolve, reject) => {
      pendingRecords.push({ entry, day, daily, onCommitted, resolve, reject })
      if (!flushingRecords) {
        void runRecordFlush()
      }
    })
  }

  function flush(): Promise<void> {
    if (!flushingRecords && pendingRecords.length === 0) return Promise.resolve()
    return new Promise<void>((resolve) => { flushWaiters.push(resolve) })
  }

  async function record(entry: RequestRecord): Promise<void> {
    await recordWithDaily(entry, undefined)
  }

  function where(filter: UsageFilter): { sql: string; params: Param[] } {
    const params: Param[] = [tenantId, filter.from, filter.to]
    let sql = 'tenant_id = $1 AND day >= $2 AND day <= $3'
    if (filter.userId !== undefined) { params.push(filter.userId); sql += ' AND user_id = $' + String(params.length) }
    if (filter.departmentIds !== undefined) {
      if (filter.departmentIds.length === 0) sql += ' AND 1 = 0'
      else sql += ' AND department_id IN (' + filter.departmentIds.map(id => { params.push(id); return '$' + String(params.length) }).join(', ') + ')'
    }
    if (filter.model !== undefined) { params.push(filter.model); sql += ' AND model = $' + String(params.length) }
    if (filter.client !== undefined) { params.push(filter.client); sql += ' AND client = $' + String(params.length) }
    if (filter.status !== undefined) {
      if (filter.status === 'fallback') sql += ' AND fallback_from IS NOT NULL'
      else { params.push(filter.status); sql += ' AND status = $' + String(params.length) }
    }
    return { sql, params }
  }

  const SUMS = "COUNT(*) AS requests, SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors, "
    + "SUM(CASE WHEN status = 'refused' THEN 1 ELSE 0 END) AS refused, SUM(input_tokens) AS input, SUM(cache_read_tokens) AS cache_read, "
    + 'SUM(output_tokens) AS output, SUM(reasoning_tokens) AS reasoning, SUM(cost_micros) AS cost, '
    + "SUM(CASE WHEN status = 'ok' AND cost_micros IS NULL THEN 1 ELSE 0 END) AS unpriced, COUNT(DISTINCT user_id) AS people, "
    + 'SUM(CASE WHEN fallback_from IS NOT NULL THEN 1 ELSE 0 END) AS fallbacks'

  type Sums = { requests: number; ok: number; errors: number; refused: number; input: number; cacheRead: number; output: number; reasoning: number; tokens: number; costMicros: number; unpriced: number; people: number; fallbacks: number }
  const sums = (row: Record<string, unknown> | undefined): Sums => {
    const n = (key: string): number => Number(row?.[key] ?? 0) || 0
    return {
      requests: n('requests'), ok: n('ok'), errors: n('errors'), refused: n('refused'), input: n('input'), cacheRead: n('cache_read'), output: n('output'),
      reasoning: n('reasoning'), tokens: n('input') + n('cache_read') + n('output'), costMicros: n('cost'), unpriced: n('unpriced'), people: n('people'), fallbacks: n('fallbacks'),
    }
  }

  async function percentile(
    table: 'gateway_requests' | 'mcp_requests',
    clause: { sql: string; params: Param[] },
    column: string,
    fraction: number,
    extraSql = '',
    knownTotal?: number,
  ): Promise<number | null> {
    let total = knownTotal
    if (total === undefined) {
      const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ' + table + ' WHERE ' + clause.sql + ' AND ' + column + ' IS NOT NULL' + extraSql, clause.params)
      total = Number(count?.n ?? 0)
    }
    if (total === 0) return null
    const row = await db.get<{ v: number }>('SELECT ' + column + ' AS v FROM ' + table + ' WHERE ' + clause.sql + ' AND ' + column + ' IS NOT NULL' + extraSql + ' ORDER BY ' + column
      + ' LIMIT 1 OFFSET ' + String(Math.min(total - 1, Math.floor(total * fraction))), clause.params)
    return row === undefined ? null : Number(row.v)
  }

  const compareNullableKey = (a: string | null, b: string | null): number => (
    a === b ? 0 : a === null ? 1 : b === null ? -1 : (a < b ? -1 : 1)
  )

  async function summary(filter: UsageFilter, topN = 50) {
    const cap = Math.max(1, Math.min(Math.floor(topN) || 50, 200))
    const clause = where(filter)
    const group = async (column: string, limit?: number) => {
      const limitSql = limit === undefined
        ? ''
        : ' ORDER BY COALESCE(SUM(cost_micros), 0) DESC, COALESCE(SUM(input_tokens + cache_read_tokens + output_tokens), 0) DESC, COUNT(*) DESC, CASE WHEN '
          + column + ' IS NULL THEN 1 ELSE 0 END ASC, ' + column + ' ASC LIMIT ' + String(limit)
      return (await db.all<Record<string, unknown>>('SELECT ' + column + ' AS k, ' + SUMS + ' FROM gateway_requests WHERE ' + clause.sql
        + ' GROUP BY ' + column + limitSql, clause.params)).map(row => ({ key: row['k'] === null || row['k'] === undefined ? null : String(row['k']), ...sums(row) }))
        .sort((a, b) => b.costMicros - a.costMicros || b.tokens - a.tokens || b.requests - a.requests || compareNullableKey(a.key, b.key))
    }
    const [totalsRow, seriesRows, byUser, byDepartment, byModel, byClient, byStatus] = await Promise.all([
      db.get<Record<string, unknown>>(
        'SELECT ' + SUMS
        + ", COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.tenant_id = gateway_requests.tenant_id AND u.id = gateway_requests.user_id AND u.status = 'active' AND u.account_kind = 'human') THEN user_id END) AS active_members"
        + ", SUM(CASE WHEN status = 'ok' AND stream = 1 AND ttft_ms IS NOT NULL AND duration_ms - ttft_ms >= 1000 THEN output_tokens ELSE 0 END) AS speed_out"
        + ", SUM(CASE WHEN status = 'ok' AND stream = 1 AND ttft_ms IS NOT NULL AND duration_ms - ttft_ms >= 1000 THEN duration_ms - ttft_ms ELSE 0 END) AS speed_ms"
        + ', SUM(CASE WHEN ttft_ms IS NOT NULL THEN 1 ELSE 0 END) AS ttft_count FROM gateway_requests WHERE ' + clause.sql,
        clause.params,
      ),
      group('day'),
      group('user_id', cap),
      group('department_id', cap),
      group('model', cap),
      group('client', cap),
      group('error', cap),
    ])
    const totals = sums(totalsRow)
    const ttftCount = Number(totalsRow?.['ttft_count'] ?? 0)
    const [ttftP50, ttftP95] = ttftCount === 0
      ? [null, null]
      : await Promise.all([
          percentile('gateway_requests', clause, 'ttft_ms', 0.5, '', ttftCount),
          percentile('gateway_requests', clause, 'ttft_ms', 0.95, '', ttftCount),
        ])
    const speedMs = Number(totalsRow?.['speed_ms'] ?? 0)
    const speedOut = Number(totalsRow?.['speed_out'] ?? 0)
    const activeMembers = Number(totalsRow?.['active_members'] ?? 0) || 0
    return {
      from: filter.from, to: filter.to,
      totals: { ...totals, activeMembers, ttftP50, ttftP95, outputSpeed: speedMs > 0 ? Math.round(speedOut / (speedMs / 1000)) : null },
      series: seriesRows.sort((a, b) => String(a.key).localeCompare(String(b.key))),
      byUser, byDepartment, byModel, byClient, byStatus,
    }
  }

  /** Keyset cursor over (started_at, id), both descending, so equal timestamps cannot hide rows. */
  function addCursor(clause: { sql: string; params: Param[] }, cursor: { at: number; id: string }): void {
    clause.params.push(cursor.at)
    const atParam = '$' + String(clause.params.length)
    clause.params.push(cursor.id)
    const idParam = '$' + String(clause.params.length)
    clause.sql += ' AND (started_at, id) < (' + atParam + ', ' + idParam + ')'
  }

  async function requests(filter: UsageFilter, limit: number, before?: number, cursor?: { at: number; id: string }) {
    const clause = where(filter)
    if (cursor !== undefined) addCursor(clause, cursor)
    else if (before !== undefined) { clause.params.push(before); clause.sql += ' AND started_at < $' + String(clause.params.length) }
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(Math.floor(limit), 1_000)) : 50
    return db.all<Record<string, unknown>>('SELECT id, user_id, department_id, started_at, endpoint, model, served_model, upstream_id, fallback_from, client, stream, status, http_status, '
      + 'error, stop_reason, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, cost_micros, ttft_ms, duration_ms FROM gateway_requests WHERE '
      + clause.sql + ' ORDER BY started_at DESC, id DESC LIMIT ' + String(cap), clause.params)
  }

  // ---------- mcp requests ----------

  async function recordMcpBatch(entries: readonly McpRequestRecord[], onCommitted?: () => void): Promise<void> {
    if (entries.length === 0) return
    const BATCH_SIZE = 200
    for (let offset = 0; offset < entries.length; offset += BATCH_SIZE) {
      const slice = entries.slice(offset, offset + BATCH_SIZE)
      const valuesSql: string[] = []
      const params: Param[] = []
      for (const entry of slice) {
        const base = params.length
        valuesSql.push(
          '($' + String(base + 1) + ', $' + String(base + 2) + ', $' + String(base + 3) + ', $' + String(base + 4) + ', $' + String(base + 5)
          + ', $' + String(base + 6) + ', $' + String(base + 7) + ', $' + String(base + 8) + ', $' + String(base + 9) + ', $' + String(base + 10)
          + ', $' + String(base + 11) + ', $' + String(base + 12) + ', $' + String(base + 13) + ', $' + String(base + 14) + ', $' + String(base + 15) + ', $' + String(base + 16) + ')',
        )
        params.push(
          newId('mreq'), tenantId, entry.userId, entry.deviceId ?? null, entry.runId ?? null, entry.departmentId, entry.startedAt, localDay(entry.startedAt, timeZone),
          entry.mcpId, entry.method, entry.toolName ?? null, entry.client ?? null, entry.status, entry.httpStatus, entry.error ?? null, entry.durationMs,
        )
      }
      await db.run(
        'INSERT INTO mcp_requests (id, tenant_id, user_id, device_id, run_id, department_id, started_at, day, mcp_id, method, tool_name, client, status, http_status, error, duration_ms) VALUES '
        + valuesSql.join(', '),
        params,
      )
    }
    onCommitted?.()
  }

  async function recordMcp(entry: McpRequestRecord): Promise<void> {
    await recordMcpBatch([entry])
  }

  function mcpWhere(filter: McpUsageFilter): { sql: string; params: Param[] } {
    const params: Param[] = [tenantId, filter.from, filter.to]
    let sql = 'tenant_id = $1 AND day >= $2 AND day <= $3'
    if (filter.userId !== undefined) { params.push(filter.userId); sql += ' AND user_id = $' + String(params.length) }
    if (filter.departmentIds !== undefined) {
      if (filter.departmentIds.length === 0) sql += ' AND 1 = 0'
      else sql += ' AND department_id IN (' + filter.departmentIds.map(id => { params.push(id); return '$' + String(params.length) }).join(', ') + ')'
    }
    if (filter.mcpId !== undefined) { params.push(filter.mcpId); sql += ' AND mcp_id = $' + String(params.length) }
    if (filter.toolName !== undefined) { params.push(filter.toolName); sql += ' AND tool_name = $' + String(params.length) }
    if (filter.status !== undefined) { params.push(filter.status); sql += ' AND status = $' + String(params.length) }
    return { sql, params }
  }

  const MCP_SUMS = "COUNT(*) AS calls, SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors, "
    + "SUM(CASE WHEN status = 'refused' THEN 1 ELSE 0 END) AS refused, COUNT(DISTINCT user_id) AS people, "
    + "AVG(CASE WHEN status <> 'refused' THEN duration_ms ELSE NULL END) AS avg_ms"

  const mcpSums = (row: Record<string, unknown> | undefined) => {
    const n = (key: string): number => Number(row?.[key] ?? 0) || 0
    const avgRaw = row?.['avg_ms']
    return {
      calls: n('calls'), ok: n('ok'), errors: n('errors'), refused: n('refused'), people: n('people'),
      avgDurationMs: avgRaw === null || avgRaw === undefined ? null : Math.round(Number(avgRaw)),
    }
  }

  async function mcpSummary(filter: McpUsageFilter, topN = 50) {
    const cap = Math.max(1, Math.min(Math.floor(topN) || 50, 200))
    const clause = mcpWhere(filter)
    const group = async (column: string, extraSql = '', limit?: number) => {
      const limitSql = limit === undefined
        ? ''
        : " ORDER BY COUNT(*) DESC, SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) DESC, CASE WHEN "
          + column + ' IS NULL THEN 1 ELSE 0 END ASC, ' + column + ' ASC LIMIT ' + String(limit)
      return (await db.all<Record<string, unknown>>(
        'SELECT ' + column + ' AS k, ' + MCP_SUMS + ' FROM mcp_requests WHERE ' + clause.sql + extraSql + ' GROUP BY ' + column + limitSql, clause.params))
        .map(row => ({ key: row['k'] === null || row['k'] === undefined ? null : String(row['k']), ...mcpSums(row) }))
        .sort((a, b) => b.calls - a.calls || b.ok - a.ok || compareNullableKey(a.key, b.key))
    }
    const [totalsRow, toolRows, seriesRows, byMcp, byUser, byDepartment, byError] = await Promise.all([
      db.get<Record<string, unknown>>(
        'SELECT ' + MCP_SUMS
        + ", SUM(CASE WHEN status <> 'refused' AND duration_ms IS NOT NULL THEN 1 ELSE 0 END) AS dur_count"
        + ' FROM mcp_requests WHERE ' + clause.sql,
        clause.params,
      ),
      db.all<Record<string, unknown>>(
        'SELECT mcp_id, tool_name, ' + MCP_SUMS + ' FROM mcp_requests WHERE ' + clause.sql
        + " AND tool_name IS NOT NULL GROUP BY mcp_id, tool_name ORDER BY COUNT(*) DESC, SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) DESC, mcp_id ASC, tool_name ASC LIMIT "
        + String(cap), clause.params),
      group('day'),
      group('mcp_id', '', cap),
      group('user_id', '', cap),
      group('department_id', '', cap),
      group('error', ' AND error IS NOT NULL', cap),
    ])
    const totals = mcpSums(totalsRow)
    const durCount = Number(totalsRow?.['dur_count'] ?? 0)
    const [p50DurationMs, p95DurationMs] = durCount === 0
      ? [null, null]
      : await Promise.all([
          percentile('mcp_requests', clause, 'duration_ms', 0.5, " AND status <> 'refused'", durCount),
          percentile('mcp_requests', clause, 'duration_ms', 0.95, " AND status <> 'refused'", durCount),
        ])
    const byTool = toolRows.map(row => {
      const mcpId = String(row['mcp_id'])
      const toolName = String(row['tool_name'])
      return { key: mcpId + '/' + toolName, mcpId, toolName, ...mcpSums(row) }
    }).sort((a, b) => b.calls - a.calls || b.ok - a.ok || compareNullableKey(a.mcpId, b.mcpId) || compareNullableKey(a.toolName, b.toolName))
    return {
      from: filter.from,
      to: filter.to,
      totals: {
        ...totals,
        p50DurationMs,
        p95DurationMs,
      },
      series: seriesRows.sort((a, b) => String(a.key).localeCompare(String(b.key))),
      byMcp,
      byTool,
      byUser,
      byDepartment,
      byError,
    }
  }

  async function mcpRequests(filter: McpUsageFilter, limit: number, before?: number, cursor?: { at: number; id: string }) {
    const clause = mcpWhere(filter)
    if (cursor !== undefined) addCursor(clause, cursor)
    else if (before !== undefined) { clause.params.push(before); clause.sql += ' AND started_at < $' + String(clause.params.length) }
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(Math.floor(limit), 1_000)) : 50
    return db.all<Record<string, unknown>>(
      'SELECT id, user_id, device_id, department_id, started_at, mcp_id, method, tool_name, client, status, http_status, error, duration_ms FROM mcp_requests WHERE '
      + clause.sql + ' ORDER BY started_at DESC, id DESC LIMIT ' + String(cap), clause.params)
  }

  // ---------- departments ----------

  async function departmentTree(): Promise<Map<string, string | null>> {
    const rows = departmentsSource !== undefined
      ? await departmentsSource()
      : await db.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId])
    return new Map(rows.map(row => [row.id, row.parent_id]))
  }

  /** A department and everything under it (O(|departments|)). */
  async function subtree(departmentId: string): Promise<string[]> {
    const tree = await departmentTree()
    const children = new Map<string, string[]>()
    for (const [id, parent] of tree) {
      if (parent === null) continue
      let list = children.get(parent)
      if (list === undefined) {
        list = []
        children.set(parent, list)
      }
      list.push(id)
    }
    const seen = new Set<string>([departmentId])
    const out = [departmentId]
    for (let index = 0; index < out.length; index += 1) {
      const current = out[index]
      if (current === undefined) continue
      for (const childId of children.get(current) ?? []) {
        if (!seen.has(childId)) {
          seen.add(childId)
          out.push(childId)
        }
      }
    }
    return out
  }

  async function ancestors(departmentId: string | null): Promise<string[]> {
    if (departmentId === null) return []
    const tree = await departmentTree()
    const out: string[] = []
    for (let id: string | null | undefined = departmentId; id !== null && id !== undefined && !out.includes(id); id = tree.get(id)) out.push(id)
    return out
  }

  // ---------- quotas ----------

  async function quotas(): Promise<Quota[]> {
    syncStoreCacheVersion()
    const now = Date.now()
    if (quotasCache !== undefined && now - quotasCache.at < CACHE_TTL_MS) return quotasCache.list
    const fetchedVersion = cacheVersion
    const list = (await db.all<QuotaRow>('SELECT * FROM quotas WHERE tenant_id = $1 ORDER BY created_at', [tenantId])).map(quotaFromRow)
    if (cacheVersion === fetchedVersion) quotasCache = { at: now, list }
    return list
  }

  async function saveQuota(id: string | undefined, input: Record<string, unknown>): Promise<Quota> {
    const existing = id === undefined ? undefined : (await quotas()).find(quota => quota.id === id)
    if (id !== undefined && existing === undefined) throw new HttpError(404, 'quota_not_found')
    const pick = <T extends string>(list: readonly T[], value: unknown, fallback: T | undefined, field: string): T => {
      const chosen = value === undefined ? fallback : value
      if (!(list as readonly unknown[]).includes(chosen)) throw new HttpError(400, 'invalid_' + field)
      return chosen as T
    }
    const targetType = pick(QUOTA_TARGETS, input['targetType'], existing?.targetType ?? 'llm', 'target_type')
    let targetId: string | null = null
    if (targetType === 'mcp') {
      if (input['targetId'] === undefined) targetId = existing?.targetType === 'mcp' ? existing.targetId : null
      else if (input['targetId'] === null || input['targetId'] === '') targetId = null
      else if (typeof input['targetId'] === 'string') {
        if (await db.get('SELECT id FROM market_mcps WHERE tenant_id = $1 AND id = $2', [tenantId, input['targetId']]) === undefined) throw new HttpError(400, 'invalid_target_id')
        targetId = input['targetId']
      } else {
        throw new HttpError(400, 'invalid_target_id')
      }
    }
    const scopeType = pick(SCOPES, input['scopeType'], existing?.scopeType, 'scope')
    const scopeId = scopeType === 'tenant' || scopeType === 'member_default' ? null
      : typeof input['scopeId'] === 'string' && input['scopeId'] !== '' ? input['scopeId'] : existing?.scopeId ?? null
    if ((scopeType === 'department' || scopeType === 'user') && scopeId === null) throw new HttpError(400, 'invalid_scope_id')
    if (scopeType === 'department' && await db.get('SELECT id FROM departments WHERE tenant_id = $1 AND id = $2', [tenantId, scopeId]) === undefined) throw new HttpError(400, 'invalid_scope_id')
    if (scopeType === 'user' && await db.get('SELECT id FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, scopeId]) === undefined) throw new HttpError(400, 'invalid_scope_id')
    const period = pick(PERIODS, input['period'], existing?.period, 'period')
    const metricFallback = targetType === 'mcp' ? 'requests' : existing?.metric
    const metric = pick(METRICS, input['metric'], metricFallback, 'metric')
    if (targetType === 'mcp' && metric !== 'requests') throw new HttpError(400, 'invalid_metric')
    const action = pick(QUOTA_ACTIONS, input['action'], existing?.action ?? 'block', 'action')
    if (targetType === 'mcp' && action !== 'block') throw new HttpError(400, 'invalid_action')
    let amount = existing?.amount
    if (input['amount'] !== undefined) {
      const n = Number(input['amount'])
      if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, 'invalid_amount')
      amount = metric === 'cost' ? Math.round(n * MILLION) : Math.round(n)
    }
    if (amount === undefined) throw new HttpError(400, 'invalid_amount')
    const fallbackModel = targetType === 'llm' && action === 'fallback'
      ? (typeof input['fallbackModel'] === 'string' ? input['fallbackModel'] : existing?.fallbackModel ?? null)
      : null
    if (targetType === 'llm' && action === 'fallback' && (fallbackModel === null || await model(fallbackModel) === undefined)) throw new HttpError(400, 'invalid_fallback_model')
    const now = Date.now()
    if (existing === undefined) {
      id = newId('quota')
      await db.run('INSERT INTO quotas (id, tenant_id, target_type, target_id, scope_type, scope_id, period, metric, amount, action, fallback_model, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)',
        [id, tenantId, targetType, targetId, scopeType, scopeId, period, metric, amount, action, fallbackModel, now])
    } else {
      await db.run('UPDATE quotas SET target_type = $1, target_id = $2, scope_type = $3, scope_id = $4, period = $5, metric = $6, amount = $7, action = $8, fallback_model = $9, updated_at = $10 WHERE tenant_id = $11 AND id = $12',
        [targetType, targetId, scopeType, scopeId, period, metric, amount, action, fallbackModel, now, tenantId, id as string])
    }
    invalidateCache()
    const saved = (await quotas()).find(quota => quota.id === id)
    if (saved === undefined) throw new HttpError(500, 'quota_not_saved')
    return saved
  }

  async function deleteQuota(id: string): Promise<void> {
    await db.run('DELETE FROM quotas WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    invalidateCache()
  }

  /** The limits that cover one person: the organisation's, their departments', and their own or the member default. */
  async function quotasFor(person: { id: string; department_id: string | null; account_kind?: 'human' | 'service' }, filter?: { targetType?: QuotaTarget; targetId?: string | null }): Promise<Quota[]> {
    let all = await quotas()
    if (filter?.targetType !== undefined) {
      all = all.filter(quota => quota.targetType === filter.targetType)
      if (filter.targetType === 'mcp' && filter.targetId !== undefined) {
        all = all.filter(quota => quota.targetId === null || quota.targetId === filter.targetId)
      }
    }
    if (all.length === 0) return []
    const departments = await ancestors(person.department_id)
    const own = all.filter(quota => quota.scopeType === 'user' && quota.scopeId === person.id)
    const isService = person.account_kind === 'service'
    return all.filter(quota => quota.scopeType === 'tenant'
      || (quota.scopeType === 'department' && quota.scopeId !== null && departments.includes(quota.scopeId))
      || (quota.scopeType === 'user' && quota.scopeId === person.id)
      || (!isService && quota.scopeType === 'member_default' && !own.some(mine => mine.targetType === quota.targetType && mine.targetId === quota.targetId && mine.period === quota.period && mine.metric === quota.metric)))
  }

  /** What a limit has used in its current window, for one person when the limit is per person. */
  async function usedBy(quota: Quota, personId: string | undefined, now: number): Promise<{ used: number; reset: number | null }> {
    const window = periodWindow(quota.period, now, timeZone)
    const params: Param[] = [tenantId, window.start]
    let scope = ''
    if (quota.scopeType === 'department' && quota.scopeId !== null) {
      scope = ' AND department_id IN (' + (await subtree(quota.scopeId)).map(id => { params.push(id); return '$' + String(params.length) }).join(', ') + ')'
    } else if (quota.scopeType === 'user' || quota.scopeType === 'member_default') {
      params.push(personId ?? quota.scopeId ?? '')
      scope = ' AND user_id = $' + String(params.length)
    }
    let row: { used: number; oldest: number } | undefined
    if (quota.targetType === 'mcp') {
      let mcpClause = ''
      if (quota.targetId !== null) {
        params.push(quota.targetId)
        mcpClause = ' AND mcp_id = $' + String(params.length)
      }
      row = await db.get<{ used: number; oldest: number }>(
        "SELECT COUNT(*) AS used, MIN(started_at) AS oldest FROM mcp_requests WHERE tenant_id = $1 AND started_at >= $2 AND method = 'tools/call' AND status <> 'refused'"
        + scope + mcpClause, params)
    } else {
      row = await db.get<{ used: number; oldest: number }>('SELECT ' + metricSql(quota.metric) + ' AS used, MIN(started_at) AS oldest FROM gateway_requests WHERE tenant_id = $1 AND started_at >= $2'
        + scope + " AND status <> 'refused'", params)
    }
    const used = Number(row?.used ?? 0) || 0
    const reset = window.rolling ? (row?.oldest !== null && row?.oldest !== undefined ? Number(row.oldest) + (window.length ?? 0) : null) : window.reset ?? null
    return { used, reset }
  }

  /** Every limit that covers a person, with what is used and when it resets. */
  async function statusFor(person: { id: string; department_id: string | null; account_kind?: 'human' | 'service' }, now = Date.now()) {
    const out = []
    for (const quota of await quotasFor(person)) {
      const { used, reset } = await usedBy(quota, person.id, now)
      out.push({ quota, used, reset, spent: used >= quota.amount })
    }
    return out
  }

  async function usedByGroup(quotasInGroup: readonly Quota[], personId: string | undefined, now: number): Promise<Array<{ quota: Quota; used: number; reset: number | null }>> {
    const first = quotasInGroup[0]
    if (first === undefined) return []
    if (quotasInGroup.length === 1) {
      const { used, reset } = await usedBy(first, personId, now)
      return [{ quota: first, used, reset }]
    }
    const window = periodWindow(first.period, now, timeZone)
    const params: Param[] = [tenantId, window.start]
    let scope = ''
    if (first.scopeType === 'department' && first.scopeId !== null) {
      scope = ' AND department_id IN (' + (await subtree(first.scopeId)).map(id => { params.push(id); return '$' + String(params.length) }).join(', ') + ')'
    } else if (first.scopeType === 'user' || first.scopeType === 'member_default') {
      params.push(personId ?? first.scopeId ?? '')
      scope = ' AND user_id = $' + String(params.length)
    }
    if (first.targetType === 'mcp') {
      let mcpClause = ''
      if (first.targetId !== null) {
        params.push(first.targetId)
        mcpClause = ' AND mcp_id = $' + String(params.length)
      }
      const row = await db.get<{ used: number; oldest: number }>(
        "SELECT COUNT(*) AS used, MIN(started_at) AS oldest FROM mcp_requests WHERE tenant_id = $1 AND started_at >= $2 AND method = 'tools/call' AND status <> 'refused'"
        + scope + mcpClause, params)
      const used = Number(row?.used ?? 0) || 0
      const reset = window.rolling ? (row?.oldest !== null && row?.oldest !== undefined ? Number(row.oldest) + (window.length ?? 0) : null) : window.reset ?? null
      return quotasInGroup.map(quota => ({ quota, used, reset }))
    }
    const metrics = [...new Set(quotasInGroup.map(q => q.metric))]
    const selectCols = metrics.map((metric, idx) => metricSql(metric) + ' AS m' + String(idx)).join(', ')
    const row = await db.get<Record<string, unknown>>(
      'SELECT ' + selectCols + ", MIN(started_at) AS oldest FROM gateway_requests WHERE tenant_id = $1 AND started_at >= $2"
      + scope + " AND status <> 'refused'",
      params,
    )
    const oldest = row?.['oldest']
    const reset = window.rolling ? (oldest !== null && oldest !== undefined ? Number(oldest) + (window.length ?? 0) : null) : window.reset ?? null
    return quotasInGroup.map((quota) => {
      const idx = metrics.indexOf(quota.metric)
      const used = Number(row?.['m' + String(idx)] ?? 0) || 0
      return { quota, used, reset }
    })
  }

  async function usageForApplicable(applicable: readonly Quota[], personId: string, now: number): Promise<Array<{ quota: Quota; used: number; reset: number | null }>> {
    const groups = new Map<string, Quota[]>()
    for (const quota of applicable) {
      const key = quota.targetType + '|' + (quota.targetId ?? '') + '|' + quota.scopeType + '|' + (quota.scopeId ?? '') + '|' + quota.period
      const list = groups.get(key) ?? []
      list.push(quota)
      groups.set(key, list)
    }
    const nested = await Promise.all([...groups.values()].map(group => usedByGroup(group, personId, now)))
    return nested.flat()
  }

  /**
   * Whether a request may go ahead. A spent blocking limit refuses it; a
   * spent fallback limit sends it to its fallback model instead.
   */
  async function check(person: { id: string; department_id: string | null; account_kind?: 'human' | 'service' }, now = Date.now()) {
    const applicable = await quotasFor(person, { targetType: 'llm' })
    if (applicable.length === 0) return { kind: 'ok' as const, release: () => undefined }
    const [measured, deptAncestors] = await Promise.all([
      usageForApplicable(applicable, person.id, now),
      ancestors(person.department_id),
    ])
    const status = measured.map(item => {
      const effectiveUsed = item.used + inFlightForQuota(item.quota, person.id)
      return { ...item, used: effectiveUsed, spent: effectiveUsed >= item.quota.amount }
    })
    const blocking = status.filter(item => item.spent && item.quota.action === 'block').sort((a, b) => (b.reset ?? Infinity) - (a.reset ?? Infinity))[0]
    if (blocking !== undefined) return { kind: 'blocked' as const, ...blocking }
    const fallback = status.find(item => item.spent && item.quota.action === 'fallback' && item.quota.fallbackModel !== null)
    const release = reserveLlmInFlight(person, deptAncestors)
    if (fallback !== undefined) return { kind: 'fallback' as const, model: fallback.quota.fallbackModel as string, release, ...fallback }
    return { kind: 'ok' as const, release }
  }

  /** Whether an MCP tool call batch of `count` calls may go ahead. */
  async function checkMcp(person: { id: string; department_id: string | null; account_kind?: 'human' | 'service' }, mcpId: string, now = Date.now(), count = 1) {
    const applicable = await quotasFor(person, { targetType: 'mcp', targetId: mcpId })
    if (applicable.length === 0) return { kind: 'ok' as const, release: () => undefined }
    const [measured, deptAncestors] = await Promise.all([
      usageForApplicable(applicable, person.id, now),
      ancestors(person.department_id),
    ])
    const status = measured.map(item => {
      const effectiveUsed = item.used + inFlightForQuota(item.quota, person.id, mcpId)
      return { ...item, used: effectiveUsed, spent: effectiveUsed + count > item.quota.amount }
    })
    const blocking = status.filter(item => item.spent && item.quota.action === 'block').sort((a, b) => (b.reset ?? Infinity) - (a.reset ?? Infinity))[0]
    if (blocking !== undefined) return { kind: 'blocked' as const, ...blocking }
    const release = reserveMcpInFlight(person, mcpId, count, deptAncestors)
    return { kind: 'ok' as const, release }
  }

  /** Each limit with how much of it is used; per-person limits list the people at 80% or more. */
  async function overview(now = Date.now()) {
    const all = await quotas()
    const out = []
    let humanIds: Set<string> | undefined
    for (const quota of all) {
      if (quota.scopeType !== 'member_default') {
        const { used, reset } = await usedBy(quota, undefined, now)
        out.push({ quota, used, reset, people: [] as Array<{ userId: string; used: number }> })
        continue
      }
      if (humanIds === undefined) {
        const humans = await db.all<{ id: string }>("SELECT id FROM users WHERE tenant_id = $1 AND account_kind = 'human'", [tenantId])
        humanIds = new Set(humans.map(u => u.id))
      }
      const window = periodWindow(quota.period, now, timeZone)
      let rows: Array<{ user_id: string; used: number }>
      if (quota.targetType === 'mcp') {
        const params: Param[] = [tenantId, window.start]
        let mcpClause = ''
        if (quota.targetId !== null) {
          params.push(quota.targetId)
          mcpClause = ' AND mcp_id = $' + String(params.length)
        }
        rows = await db.all<{ user_id: string; used: number }>(
          "SELECT user_id, COUNT(*) AS used FROM mcp_requests WHERE tenant_id = $1 AND started_at >= $2 AND method = 'tools/call' AND status <> 'refused'"
          + mcpClause + ' GROUP BY user_id', params)
      } else {
        rows = await db.all<{ user_id: string; used: number }>('SELECT user_id, ' + metricSql(quota.metric) + " AS used FROM gateway_requests WHERE tenant_id = $1 AND started_at >= $2 AND status <> 'refused' GROUP BY user_id",
          [tenantId, window.start])
      }
      const overridden = new Set(all.filter(item => item.scopeType === 'user' && item.targetType === quota.targetType && item.targetId === quota.targetId && item.period === quota.period && item.metric === quota.metric).map(item => item.scopeId))
      const matchedPeople = rows.map(row => ({ userId: row.user_id, used: Number(row.used) || 0 }))
        .filter(row => humanIds?.has(row.userId) === true && !overridden.has(row.userId) && row.used >= quota.amount * 0.8).sort((a, b) => b.used - a.used)
      out.push({ quota, used: null, reset: window.rolling ? null : window.reset ?? null, people: matchedPeople.slice(0, 100), totalPeople: matchedPeople.length })
    }
    return out
  }

  return {
    timeZone, invalidateCache, flush, upstreams, upstreamTarget, baseUrl, saveUpstream, deleteUpstream, models, model, saveModel, deleteModel, addUpstreamModels,
    record, recordWithDaily, summary, requests, recordMcp, recordMcpBatch, mcpSummary, mcpRequests, subtree, quotas, saveQuota, deleteQuota, quotasFor, statusFor, check, checkMcp, overview,
  }
}

export type Metering = ReturnType<typeof createMetering>
