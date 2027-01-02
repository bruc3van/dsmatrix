/**
 * The built-in model gateway (`DSMATRIX_GATEWAY=direct`): an OpenAI-compatible
 * endpoint at `<public URL>/llm/v1`. For each request it
 *
 * 1. checks the key of the person's device — a revoked device or a disabled
 *    person is refused at once;
 * 2. allows only the models their profiles route through the gateway;
 * 3. checks the limits that cover them — a spent limit refuses the request,
 *    or sends it to a cheaper model when the limit says so;
 * 4. looks the model up in the catalog to find its upstream and the name that
 *    upstream knows it by (a model not in the catalog goes to the
 *    `DSMATRIX_UPSTREAM_URL` upstream unchanged);
 * 5. forwards it with the organisation's key and passes the reply through,
 *    streamed or not;
 * 6. records the request: tokens, cost, time to first token, how it ended.
 *
 * Limits are only as good as the record they are checked against, so the
 * gateway stops forwarding while requests cannot be recorded. Each person may
 * run a bounded number of requests at once, and a slow reader slows the
 * upstream read instead of filling this process's memory.
 * @module @dsmatrix/server/proxy
 */

import { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { ServerResponse } from 'node:http'
import { mergeProfiles } from '@dsmatrix/protocol'
import type { Auth } from './auth.ts'
import type { ServerConfig } from './config.ts'
import { sha256 } from './crypto.ts'
import { bearer, cancelResponseBody, readText, type Context, type Router } from './http.ts'
import { isOutboundBlockedError, outboundGuardOptions, safeOutboundFetch } from './outbound-guard.ts'
import { createResponseDlpObserver, extractLlmSlotsWithMeta, inspectGatewaySlots } from './gateway-dlp.ts'
import { costOf, tokensFrom, type DailyUsageDelta, type Metering, type RequestRecord } from './metering.ts'
import { evaluateGatewayOutcome, extractSseParsedMeta } from './proxy-sse-status.ts'
import type { EffectiveGatewayDlp, SecurityStore } from './security-store.ts'
import { toUser, USER_COLUMNS, type Store, type User, type UserRow } from './store.ts'

export const PROXY_PREFIX = '/llm/v1'

/** Model API paths forwarded upstream; each needs a permitted `model`. */
const FORWARDED = ['chat/completions', 'completions', 'responses', 'embeddings']

const NO_TOKENS = { input: 0, cacheRead: 0, output: 0, reasoning: 0 }

function openAiError(res: ServerResponse, status: number, type: string, message: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): void {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify({ error: { message, type, code: type, ...extra } }))
}

export function createIdleTimer(abort: AbortController, idleTimeoutMs: number): {
  arm(): void
  disarm(): void
  dispose(): void
  hasTimedOut(): boolean
} {
  let timer: ReturnType<typeof setTimeout> | undefined
  let armed = false
  let lastActivityAt = 0
  let timedOut = false
  const onTick = (): void => {
    timer = undefined
    if (!armed) return
    const remaining = lastActivityAt + idleTimeoutMs - Date.now()
    if (remaining > 0) {
      timer = setTimeout(onTick, remaining)
      timer.unref()
      return
    }
    armed = false
    timedOut = true
    abort.abort(new Error('upstream_stream_idle_timeout'))
  }
  const arm = (): void => {
    armed = true
    lastActivityAt = Date.now()
    if (timer === undefined) {
      timer = setTimeout(onTick, idleTimeoutMs)
      timer.unref()
    }
  }
  const disarm = (): void => {
    armed = false
  }
  const dispose = (): void => {
    armed = false
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }
  return { arm, disarm, dispose, hasTimedOut: () => timedOut }
}

/** A short name for what sent the request: the first product in its User-Agent. */
export function clientName(userAgent: string | undefined): string | null {
  const first = (userAgent ?? '').trim().split(/\s+/)[0] ?? ''
  return first === '' ? null : first.slice(0, 60)
}

export const PERIOD_TEXT: Record<string, string> = { minute: 'per minute', '5h': 'per 5 hours', day: 'per day', week: 'per week', month: 'per month' }

const PERIOD_TEXT_ZH: Record<string, string> = { minute: '每分钟', '5h': '每 5 小时', day: '每天', week: '每周', month: '每月' }

function formatResetZh(resetMs: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(resetMs)) + '（' + timeZone + '）'
  } catch {
    return new Date(resetMs).toISOString()
  }
}

const USER_JOIN_COLUMNS = USER_COLUMNS.split(', ').map(col => 'u.' + col).join(', ')

function parseStringListJson(raw: string | null | undefined): string[] | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    if (!parsed.every((item): item is string => typeof item === 'string')) return null
    return parsed
  } catch {
    return null
  }
}

export type DeviceKeyAuthResult =
  | {
      ok: true
      person: User
      deviceId: string | null
      runId?: string
      allowedModels?: readonly string[] | null
      allowedMcpIds?: readonly string[] | null
    }
  | { ok: false; code: 'invalid_api_key' | 'session_idle_expired' | 'session_expired'; message: string }

/** Detailed gateway-key check supporting both interactive device keys and run-scoped keys. */
export async function authenticateDeviceKeyDetailed(store: Store, ctx: Context, auth?: Auth): Promise<DeviceKeyAuthResult> {
  const key = bearer(ctx.req) ?? String(ctx.req.headers['x-api-key'] ?? '')
  if (!key.startsWith('sk-dsmatrix-')) {
    return { ok: false, code: 'invalid_api_key', message: 'Invalid or revoked DSMatrix gateway key' }
  }
  const row = await store.db.get<UserRow & {
    user_id: string
    device_id: string | null
    device_status: string | null
    run_id: string | null
    allowed_models_json: string | null
    allowed_mcp_ids_json: string | null
    run_status: string | null
    run_lease_expires_at: number | null
    run_cancelled: number | null
    run_user_id: string | null
  }>(
    'SELECT k.user_id AS user_id, k.device_id AS device_id, k.run_id AS run_id,'
      + ' k.allowed_models_json AS allowed_models_json, k.allowed_mcp_ids_json AS allowed_mcp_ids_json,'
      + ' d.status AS device_status, r.status AS run_status, r.lease_expires_at AS run_lease_expires_at,'
      + ' r.cancelled AS run_cancelled, r.user_id AS run_user_id, ' + USER_JOIN_COLUMNS
      + ' FROM proxy_keys k'
      + ' LEFT JOIN devices d ON d.id = k.device_id AND d.tenant_id = k.tenant_id'
      + ' LEFT JOIN task_runs r ON r.id = k.run_id AND r.tenant_id = k.tenant_id'
      + ' LEFT JOIN users u ON u.id = k.user_id AND u.tenant_id = k.tenant_id'
      + ' WHERE k.key_hash = $1 AND k.tenant_id = $2',
    [sha256(key), store.tenantId])
  if (row === undefined || row.id === null || row.id === undefined) {
    return { ok: false, code: 'invalid_api_key', message: 'Invalid or revoked DSMatrix gateway key' }
  }
  const found = toUser(row)
  if (found.status !== 'active') {
    return { ok: false, code: 'invalid_api_key', message: 'Invalid or revoked DSMatrix gateway key' }
  }
  // Branch 2: Run-scoped key (bound to active TaskRun lease; bypasses client sessions table).
  if (row.run_id !== null && row.run_id !== '') {
    const activeRunStatuses = new Set(['leased', 'running', 'awaiting_approval', 'awaiting_takeover'])
    if (
      row.run_status === null
      || !activeRunStatuses.has(row.run_status)
      || Number(row.run_cancelled ?? 0) !== 0
      || row.run_user_id !== row.user_id
      || row.run_lease_expires_at === null
      || Number(row.run_lease_expires_at) <= Date.now()
    ) {
      return { ok: false, code: 'invalid_api_key', message: 'Run-scoped gateway key expired or lease inactive' }
    }
    if (row.device_id !== null && row.device_status !== 'active') {
      return { ok: false, code: 'invalid_api_key', message: 'Bound device is no longer active' }
    }
    const allowedModels = parseStringListJson(row.allowed_models_json)
    const allowedMcpIds = parseStringListJson(row.allowed_mcp_ids_json)
    if (allowedModels === null || allowedMcpIds === null) {
      return { ok: false, code: 'invalid_api_key', message: 'Run-scoped gateway key allowlist is missing or corrupted' }
    }
    return {
      ok: true,
      person: found,
      deviceId: row.device_id,
      runId: row.run_id,
      allowedModels,
      allowedMcpIds,
    }
  }
  // Branch 1: Interactive device key.
  if (row.device_id === null || row.device_status !== 'active') {
    return { ok: false, code: 'invalid_api_key', message: 'Invalid or revoked DSMatrix gateway key' }
  }
  if (auth !== undefined) {
    const status = await auth.verifyAndTouchDeviceSession(row.device_id, row.user_id)
    if (status === 'idle_expired') {
      return { ok: false, code: 'session_idle_expired', message: 'Your session expired due to inactivity. Sign in again in DSMatrix.' }
    }
    if (status !== 'ok') {
      return { ok: false, code: 'session_expired', message: 'Your session is no longer active. Sign in again in DSMatrix.' }
    }
  }
  return { ok: true, person: found, deviceId: row.device_id }
}

/** The person behind a device gateway key; undefined when the key, the device, the person or its session is no longer active. */
export async function authenticateDeviceKey(store: Store, ctx: Context, auth?: Auth): Promise<{ person: User; deviceId: string | null; runId?: string } | undefined> {
  const result = await authenticateDeviceKeyDetailed(store, ctx, auth)
  return result.ok ? { person: result.person, deviceId: result.deviceId, ...(result.runId !== undefined ? { runId: result.runId } : {}) } : undefined
}

export interface SharedGatewayBudget {
  totalInFlight: number
  totalBufferedBytes: number
  readonly maxTotalConcurrent: number
  readonly maxTotalBufferBytes: number
}

export function createSharedGatewayBudget(gateway: ServerConfig['gateway']): SharedGatewayBudget {
  return {
    totalInFlight: 0,
    totalBufferedBytes: 0,
    maxTotalConcurrent: gateway.maxTotalConcurrent ?? Math.max(64, gateway.maxConcurrent * 16),
    maxTotalBufferBytes: gateway.maxTotalBufferBytes ?? 256 * 1024 * 1024,
  }
}

export function installProxy(router: Router, store: Store, config: ServerConfig, fetchImpl: typeof fetch, metering: Metering, auth?: Auth, sharedBudget?: SharedGatewayBudget, securityStore?: SecurityStore): void {
  const gateway = config.gateway
  if (gateway.kind !== 'direct') return

  /** The person behind a device key; nobody when the key, the device or the person is no longer good. */
  const caller = (ctx: Context) => authenticateDeviceKeyDetailed(store, ctx, auth)

  /** Requests each person has in flight, plus shared process-wide concurrency and buffer budgets. */
  const inFlight = new Map<string, number>()
  const budget = sharedBudget ?? createSharedGatewayBudget(gateway)
  /** Requests in a row whose record could not be written. */
  let unrecorded = 0
  const UNRECORDED_LIMIT = 3
  const recorded = async (entry: RequestRecord, daily?: DailyUsageDelta, onCommitted?: () => void): Promise<boolean> => {
    try {
      await metering.recordWithDaily(entry, daily, onCommitted)
      unrecorded = 0
      return true
    } catch (error) {
      unrecorded += 1
      console.error('[gateway] could not record a request (' + String(unrecorded) + ' in a row)', error)
      return false
    }
  }

  const ALLOWED_MODELS_TTL_MS = 2_000
  const MAX_ALLOWED_MODELS_CACHE = 10_000
  const allowedModelsCache = new Map<string, { version: number; at: number; list: string[]; set: Set<string> }>()

  /** Models the person's profiles route through this gateway, read at request time with short TTL cache. */
  async function allowedModelsSnapshot(found: User): Promise<{ list: string[]; set: Set<string> }> {
    const key = found.id + '|' + (found.department_id ?? '')
    const now = Date.now()
    const currentVersion = store.cacheVersion()
    const cached = allowedModelsCache.get(key)
    if (cached !== undefined && cached.version === currentVersion && now - cached.at < ALLOWED_MODELS_TTL_MS) {
      return cached
    }
    const merged = mergeProfiles((await store.profilesFor(found)).map(layer => layer.spec))
    const routes = Object.values(merged.models?.providers ?? {}).filter(route => route.credential === gateway.credential)
    const list = [...new Set(routes.flatMap(route => route.models.map(model => model.id)))]
    const snapshot = { version: currentVersion, at: now, list, set: new Set(list) }
    if (store.cacheVersion() === currentVersion) {
      if (allowedModelsCache.size >= MAX_ALLOWED_MODELS_CACHE && !allowedModelsCache.has(key)) {
        const oldest = allowedModelsCache.keys().next().value
        if (oldest !== undefined) allowedModelsCache.delete(oldest)
      }
      allowedModelsCache.set(key, snapshot)
    }
    return snapshot
  }

  router.get(PROXY_PREFIX + '/models', async (ctx) => {
    const authRes = await caller(ctx)
    if (!authRes.ok) { openAiError(ctx.res, 401, authRes.code, authRes.message); return }
    const found = authRes.person
    const catalog = new Map((await metering.models()).map(model => [model.id, model]))
    const runModelSet = authRes.allowedModels !== undefined && authRes.allowedModels !== null
      ? new Set(authRes.allowedModels)
      : undefined
    const models = (await allowedModelsSnapshot(found)).list.filter(
      id => catalog.get(id)?.enabled === true && (runModelSet === undefined || runModelSet.has(id)),
    )
    ctx.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    ctx.res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id, object: 'model', created: 0, owned_by: 'organization', ...catalog.get(id) !== undefined && { name: catalog.get(id)?.name } })) }))
  })

  for (const path of FORWARDED) {
    router.post(PROXY_PREFIX + '/' + path, async (ctx) => {
      const startedAt = Date.now()
      const from = await caller(ctx)
      if (!from.ok) { openAiError(ctx.res, 401, from.code, from.message); return }
      const found = from.person
      const running = inFlight.get(found.id) ?? 0
      if (running >= gateway.maxConcurrent) {
        openAiError(ctx.res, 429, 'too_many_requests', 'You already have ' + String(running) + ' requests running through the organisation gateway; wait for one to finish', { 'retry-after': '5' })
        return
      }
      if (budget.totalInFlight >= budget.maxTotalConcurrent) {
        openAiError(ctx.res, 503, 'server_busy', 'The organisation gateway is at capacity; retry shortly', { 'retry-after': '2' })
        return
      }
      const declaredLen = ctx.req.headers['content-length']
      const reservedEstimate = typeof declaredLen === 'string' && /^\d+$/.test(declaredLen.trim())
        ? Math.min(Number(declaredLen.trim()), 32_000_000)
        : 0
      if (budget.totalBufferedBytes + reservedEstimate > budget.maxTotalBufferBytes) {
        openAiError(ctx.res, 503, 'server_busy', 'The organisation gateway request buffer budget is full; retry shortly', { 'retry-after': '2' })
        return
      }
      inFlight.set(found.id, running + 1)
      budget.totalInFlight += 1
      let reservedBytes = reservedEstimate
      let receivedBytes = 0
      budget.totalBufferedBytes += reservedBytes
      const releaseBytes = (): void => {
        if (reservedBytes === 0) return
        budget.totalBufferedBytes = Math.max(0, budget.totalBufferedBytes - reservedBytes)
        reservedBytes = 0
      }
      const adjustBytes = (actualBytes: number): boolean => {
        const delta = actualBytes - reservedBytes
        if (delta > 0 && budget.totalBufferedBytes + delta > budget.maxTotalBufferBytes) return false
        budget.totalBufferedBytes = Math.max(0, budget.totalBufferedBytes + delta)
        reservedBytes = actualBytes
        return true
      }
      const reserveChunk = (chunkBytes: number): boolean => {
        receivedBytes += chunkBytes
        if (receivedBytes <= reservedBytes) return true
        return adjustBytes(receivedBytes)
      }
      let releaseQuota: (() => void) | undefined
      let releaseNonStreamMeter: (() => void) | undefined
      try {
        await forward(
          ctx, path, found, from.deviceId, startedAt, reserveChunk, adjustBytes, releaseBytes,
          (fn) => { releaseQuota = fn },
          (fn) => { releaseNonStreamMeter = fn },
          () => { releaseQuota?.() },
          from.runId, from.allowedModels ?? null,
        )
      } finally {
        releaseQuota?.()
        releaseNonStreamMeter?.()
        releaseBytes()
        budget.totalInFlight = Math.max(0, budget.totalInFlight - 1)
        const left = (inFlight.get(found.id) ?? 1) - 1
        if (left <= 0) inFlight.delete(found.id)
        else inFlight.set(found.id, left)
      }
    })
  }

  class BufferBudgetExceededError extends Error {}

  async function forward(
    ctx: Context,
    path: string,
    found: User,
    deviceId: string | null,
    startedAt: number,
    reserveChunk: (chunkBytes: number) => boolean,
    adjustBytes: (actualBytes: number) => boolean,
    releaseBytes: () => void,
    setQuotaRelease: (fn: () => void) => void,
    setNonStreamMeterRelease: (fn: () => void) => void,
    triggerQuotaRelease: () => void,
    runId?: string,
    runAllowedModels?: readonly string[] | null,
  ): Promise<void> {
    {
      let text: string | undefined
      try {
        text = await readText(ctx.req, 32_000_000, {
          onChunk: (chunkBytes) => {
            if (!reserveChunk(chunkBytes)) throw new BufferBudgetExceededError()
          },
        })
      } catch (error) {
        if (error instanceof BufferBudgetExceededError) {
          openAiError(ctx.res, 503, 'server_busy', 'The organisation gateway request buffer budget is full; retry shortly', { 'retry-after': '2' })
          return
        }
        throw error
      }
      let requestByteLength = Buffer.byteLength(text, 'utf8')
      if (!adjustBytes(requestByteLength)) {
        text = undefined
        openAiError(ctx.res, 503, 'server_busy', 'The organisation gateway request buffer budget is full; retry shortly', { 'retry-after': '2' })
        return
      }
      let body: Record<string, unknown> & { model?: unknown; stream?: unknown; stream_options?: unknown }
      try {
        const parsedBody = JSON.parse(text) as unknown
        if (parsedBody === null || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
          openAiError(ctx.res, 400, 'invalid_request_error', 'Request body must be a JSON object')
          return
        }
        body = parsedBody as typeof body
      } catch {
        openAiError(ctx.res, 400, 'invalid_request_error', 'Request body is not JSON')
        return
      }
      const asked = typeof body.model === 'string' ? body.model : ''
      const stream = body.stream === true
      const base: Omit<RequestRecord, 'status' | 'httpStatus' | 'durationMs' | 'tokens' | 'costMicros'> = {
        userId: found.id, deviceId, ...(runId !== undefined ? { runId } : {}), departmentId: found.department_id, startedAt, endpoint: path, model: asked, client: clientName(ctx.req.headers['user-agent']), stream,
      }
      const refuse = async (status: number, type: string, message: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): Promise<void> => {
        await recorded({ ...base, status: 'refused', httpStatus: status, error: type, tokens: NO_TOKENS, costMicros: null, durationMs: Date.now() - startedAt })
        openAiError(ctx.res, status, type, message, headers, extra)
      }
      // Usage that cannot be written cannot be limited: stop forwarding until a
      // record goes through again. Writing this refusal is that probe.
      if (unrecorded >= UNRECORDED_LIMIT) {
        await refuse(503, 'metering_unavailable', 'The organisation gateway cannot record usage right now, so it is not forwarding requests. Try again shortly.', { 'retry-after': '30' })
        return
      }

      const allowed = await allowedModelsSnapshot(found)
      const runModelSet = runAllowedModels !== undefined && runAllowedModels !== null
        ? new Set(runAllowedModels)
        : undefined
      const effectiveList = runModelSet === undefined
        ? allowed.list
        : allowed.list.filter(id => runModelSet.has(id))
      if (!allowed.set.has(asked) || (runModelSet !== undefined && !runModelSet.has(asked))) {
        if (runId !== undefined) {
          await store.audit({
            actorType: 'user',
            actorId: found.id,
            action: 'gateway.model.denied',
            target: asked,
            detail: { runId, endpoint: PROXY_PREFIX + '/' + path, reason: 'model_not_allowed' },
          }).catch(() => undefined)
        }
        await refuse(400, 'model_not_allowed', '当前账号或任务未获授权使用模型「' + asked + '」' + (effectiveList.length > 0 ? '，可用模型：' + effectiveList.join('、') : '') + '。 (Model "' + asked + '" is not enabled for you by your organisation.)')
        return
      }
      let entry = await metering.model(asked)
      if (entry === undefined) {
        await refuse(400, 'model_not_in_catalog', '模型「' + asked + '」未在公司模型目录中配置，请联系管理员 / Model "' + asked + '" is not configured in the organisation catalog')
        return
      }
      if (!entry.enabled) {
        await refuse(400, 'model_disabled', '模型「' + asked + '」已被管理员停用，请切换其他可用模型。 (Model "' + asked + '" is turned off by your organisation.)')
        return
      }

      let activeDlp: EffectiveGatewayDlp | undefined
      let rewroteByDlp = false
      if (securityStore !== undefined) {
        activeDlp = await securityStore.effectiveGatewayDlp(found)
        if (activeDlp.enabled) {
          const extracted = extractLlmSlotsWithMeta(path, body)
          const dlpOutcome = await inspectGatewaySlots({
            store,
            securityStore,
            dlp: activeDlp,
            person: found,
            deviceId,
            ...(runId !== undefined ? { runId } : {}),
            endpoint: PROXY_PREFIX + '/' + path,
            slots: extracted.slots,
            ...(extracted.depthTruncated ? { preTruncated: true } : {}),
          })
          if (dlpOutcome.verdict === 'block') {
            await refuse(
              dlpOutcome.httpStatus ?? 400,
              dlpOutcome.errorCode ?? 'dlp_policy_blocked',
              dlpOutcome.blockMessage ?? 'Blocked by gateway DLP policy',
              {},
              {
                ...(dlpOutcome.eventId !== undefined ? { eventId: dlpOutcome.eventId } : {}),
                ...(dlpOutcome.primaryRuleId !== undefined ? { ruleId: dlpOutcome.primaryRuleId } : {}),
              },
            )
            return
          }
          if (dlpOutcome.verdict === 'error_fail_closed') {
            await refuse(
              dlpOutcome.httpStatus ?? 503,
              dlpOutcome.errorCode ?? 'dlp_engine_unavailable',
              dlpOutcome.blockMessage ?? 'Gateway DLP unavailable',
            )
            return
          }
          if (dlpOutcome.rewroteBody) rewroteByDlp = true
        }
      }

      // Limits: a spent blocking limit refuses; a spent fallback limit changes the model.
      let model = asked
      let fallbackFrom: string | null = null
      const verdict = await metering.check(found)
      if (verdict.kind === 'blocked') {
        const quota = verdict.quota
        const what = quota.metric === 'cost' ? (quota.amount / 1_000_000).toFixed(2) + ' yuan' : String(quota.amount) + (quota.metric === 'tokens' ? ' tokens' : ' requests')
        const whatZh = quota.metric === 'cost' ? '¥' + (quota.amount / 1_000_000).toFixed(2) : String(quota.amount) + (quota.metric === 'tokens' ? ' tokens' : ' 次')
        const resetAt = verdict.reset === null ? null : new Date(verdict.reset).toISOString()
        const reset = resetAt === null ? '' : '; it resets at ' + resetAt
        const resetZh = verdict.reset === null ? '，请稍后重试' : '，将于 ' + formatResetZh(verdict.reset, metering.timeZone) + ' 重置'
        const retry = verdict.reset === null ? 300 : Math.max(1, Math.ceil((verdict.reset - Date.now()) / 1000))
        const zhLine = '已达' + (PERIOD_TEXT_ZH[quota.period] ?? quota.period) + ' ' + whatZh + ' 上限' + resetZh
        const enLine = 'Your organisation\'s limit of ' + what + ' ' + (PERIOD_TEXT[quota.period] ?? quota.period) + ' is used up' + reset
        await refuse(429, 'quota_exceeded', zhLine + ' / ' + enLine, { 'retry-after': String(retry) }, {
          quota: {
            id: quota.id,
            scopeType: quota.scopeType,
            metric: quota.metric,
            amount: quota.amount,
            used: verdict.used,
            period: quota.period,
            resetAt,
            timeZone: metering.timeZone,
          },
        })
        return
      }
      const releaseQuota = verdict.release
      setQuotaRelease(releaseQuota)
      if (verdict.kind === 'fallback' && verdict.model !== asked) {
        if (runModelSet !== undefined && !runModelSet.has(verdict.model)) {
          const quota = verdict.quota
          const resetAt = verdict.reset === null ? null : new Date(verdict.reset).toISOString()
          const retry = verdict.reset === null ? 300 : Math.max(1, Math.ceil((verdict.reset - Date.now()) / 1000))
          if (runId !== undefined) {
            await store.audit({
              actorType: 'user',
              actorId: found.id,
              action: 'gateway.model.denied',
              target: verdict.model,
              detail: { runId, endpoint: PROXY_PREFIX + '/' + path, reason: 'fallback_model_not_allowed' },
            }).catch(() => undefined)
          }
          await refuse(429, 'quota_exceeded', '已达配额上限，且降级模型不在当前任务授权范围内' + (effectiveList.length > 0 ? '，可用模型：' + effectiveList.join('、') : '') + ' / Quota exceeded and fallback model is outside run allowlist', { 'retry-after': String(retry) }, {
            quota: {
              id: quota.id,
              scopeType: quota.scopeType,
              metric: quota.metric,
              amount: quota.amount,
              used: verdict.used,
              period: quota.period,
              resetAt,
              timeZone: metering.timeZone,
            },
          })
          return
        }
        const replacement = await metering.model(verdict.model)
        if (replacement !== undefined && replacement.enabled) { fallbackFrom = asked; model = verdict.model; entry = replacement }
      }

      const upstreamId = entry?.upstreamId ?? 'default'
      const target = await metering.upstreamTarget(upstreamId)
      if (target === undefined) {
        releaseQuota()
        await refuse(502, 'no_upstream', 'No model service is configured for "' + model + '". Ask your organisation to add it to the model catalog.')
        return
      }
      // Force streamed chat to emit a final usage chunk regardless of client stream_options.
      const buildOutgoingBody = (): string => {
        const outgoing: Record<string, unknown> = { ...body, model: entry?.upstreamModel ?? model }
        let rewroteStreamOptions = false
        if (path === 'chat/completions' && stream) {
          const rawOptions = body.stream_options
          const baseOptions = rawOptions !== null && typeof rawOptions === 'object' && !Array.isArray(rawOptions)
            ? (rawOptions as Record<string, unknown>)
            : {}
          outgoing['stream_options'] = { ...baseOptions, include_usage: true }
          rewroteStreamOptions = true
        }
        return entry?.upstreamModel === asked && fallbackFrom === null && !rewroteStreamOptions && !rewroteByDlp && text !== undefined
          ? text
          : JSON.stringify(outgoing)
      }
      let forwarded: string | undefined = buildOutgoingBody()
      if (rewroteByDlp) {
        requestByteLength = Buffer.byteLength(forwarded, 'utf8')
      }
      text = undefined
      body = {}
      const record = { ...base, model, fallbackFrom, upstreamId }

      if (ctx.res.destroyed || ctx.res.closed) return
      const abort = new AbortController()
      const onClose = (): void => { if (!ctx.res.writableFinished) abort.abort() }
      ctx.res.on('close', onClose)
      if (!ctx.res.writableFinished && (ctx.res.destroyed || ctx.res.closed)) abort.abort()
      const idle = createIdleTimer(abort, gateway.streamIdleTimeoutMs)
      let upstream: Response
      try {
        idle.arm()
        const bodyToSend = forwarded
        forwarded = undefined
        upstream = await safeOutboundFetch(target.url + '/' + path, {
          method: 'POST',
          headers: { ...target.key !== undefined && { authorization: 'Bearer ' + target.key }, 'content-type': 'application/json', accept: String(ctx.req.headers.accept ?? '*/*') },
          body: bodyToSend, redirect: 'manual', signal: abort.signal,
        }, outboundGuardOptions(config), fetchImpl)
      } catch (error) {
        releaseBytes()
        ctx.res.off('close', onClose)
        if (idle.hasTimedOut()) {
          idle.dispose()
          await recorded({ ...record, status: 'error', httpStatus: 504, error: 'upstream_timeout', tokens: NO_TOKENS, costMicros: null, durationMs: Date.now() - startedAt })
          openAiError(ctx.res, 504, 'upstream_timeout', 'The organisation model service timed out after ' + String(gateway.streamIdleTimeoutMs) + 'ms')
          return
        }
        idle.dispose()
        if (ctx.res.destroyed || ctx.res.closed) {
          const abortedTokens = { input: Math.max(1, Math.ceil(requestByteLength / 4)), cacheRead: 0, output: 0, reasoning: 0 }
          const abortedCost = entry === undefined
            ? null
            : costOf(abortedTokens, {
                input: entry.prices.input === null ? null : Math.round(entry.prices.input * 1_000_000),
                output: entry.prices.output === null ? null : Math.round(entry.prices.output * 1_000_000),
                cacheRead: entry.prices.cacheRead === null ? null : Math.round(entry.prices.cacheRead * 1_000_000),
              })
          await recorded(
            {
              ...record,
              status: 'error',
              httpStatus: 499,
              error: 'client_aborted',
              tokens: abortedTokens,
              costMicros: abortedCost,
              durationMs: Date.now() - startedAt,
            },
            { userId: found.id, promptTokens: abortedTokens.input, completionTokens: 0 },
          )
          return
        }
        const blocked = isOutboundBlockedError(error)
        const errCode = blocked ? 'upstream_blocked' : 'upstream_unreachable'
        await recorded({ ...record, status: 'error', httpStatus: 502, error: errCode, tokens: NO_TOKENS, costMicros: null, durationMs: Date.now() - startedAt })
        openAiError(ctx.res, 502, errCode, blocked ? 'The organisation model service address was blocked by outbound policy' : 'The organisation model service is unreachable')
        return
      } finally {
        releaseBytes()
        idle.disarm()
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        idle.dispose()
        ctx.res.off('close', onClose)
        await cancelResponseBody(upstream)
        await recorded({ ...record, status: 'error', httpStatus: 502, error: 'upstream_redirect_rejected', tokens: NO_TOKENS, costMicros: null, durationMs: Date.now() - startedAt })
        openAiError(ctx.res, 502, 'upstream_redirect_rejected', 'The organisation model service returned an unexpected redirect (HTTP ' + String(upstream.status) + ')')
        return
      }
      const type = upstream.headers.get('content-type') ?? 'application/json'
      const upstreamEncoding = upstream.headers.get('content-encoding')?.trim() ?? ''
      const hasUnsupportedEncoding = upstreamEncoding !== ''
      ctx.res.writeHead(upstream.status, {
        'content-type': type,
        'cache-control': 'no-store',
        ...(hasUnsupportedEncoding ? { 'content-encoding': upstreamEncoding } : {}),
        ...fallbackFrom !== null && { 'x-dsmatrix-fallback-model': model },
      })
      // Pass bytes through as they arrive; keep only the trailing ~24KB buffers to decode once at stream end.
      const TAIL_LIMIT_BYTES = 24_000
      const NON_STREAM_JSON_METERING_LIMIT = 4 * 1024 * 1024
      const tailChunks: Buffer[] = []
      let tailBytes = 0
      const nonStreamMeterChunks: Buffer[] = []
      let nonStreamMeterBytes = 0
      let nonStreamMeterOverflow = false
      const releaseNonStreamMeterBytes = (): void => {
        if (nonStreamMeterBytes > 0) {
          budget.totalBufferedBytes = Math.max(0, budget.totalBufferedBytes - nonStreamMeterBytes)
          nonStreamMeterBytes = 0
        }
        nonStreamMeterChunks.length = 0
      }
      setNonStreamMeterRelease(releaseNonStreamMeterBytes)
      let streamedBytes = 0
      let streamedTextBytes = 0
      let liveSseUsage: Record<string, unknown> | undefined
      let liveSseModel: string | undefined
      let liveSseStop: string | undefined
      let liveSseError: string | undefined
      let liveSseDone = false
      const isEventStream = stream && !hasUnsupportedEncoding && type.toLowerCase().includes('event-stream')
      const sseDecoder = !hasUnsupportedEncoding && type.toLowerCase().includes('event-stream') ? new StringDecoder('utf8') : undefined
      const observeEnabled = !hasUnsupportedEncoding && securityStore !== undefined && activeDlp !== undefined && activeDlp.enabled && activeDlp.config.observeResponses === true
      const MAX_OBSERVER_BUCKETS = 64
      const MAX_RESPONSE_JSON_OBSERVE_BYTES = 2 * 1024 * 1024
      const observerBuckets = new Map<string, ReturnType<typeof createResponseDlpObserver>>()
      const pushObserved = (bucket: string, text: string): void => {
        if (!observeEnabled || text.length === 0 || securityStore === undefined || activeDlp === undefined) return
        const key = observerBuckets.has(bucket) || observerBuckets.size < MAX_OBSERVER_BUCKETS ? bucket : 'overflow'
        let obs = observerBuckets.get(key)
        if (obs === undefined) {
          obs = createResponseDlpObserver({
            store,
            securityStore,
            dlp: activeDlp,
            person: found,
            deviceId,
            ...(runId !== undefined ? { runId } : {}),
            endpoint: PROXY_PREFIX + '/' + path,
          })
          observerBuckets.set(key, obs)
        }
        obs.push(text)
      }
      const flushAllObservers = (): void => {
        for (const obs of observerBuckets.values()) obs.flush()
      }
      const observeStructuredOutputItem = (item: unknown, bucketPrefix: string): boolean => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return false
        const rec = item as Record<string, unknown>
        let observed = false
        for (const [field, suffix] of [['arguments', 'args'], ['input', 'input'], ['text', 'text']] as const) {
          if (typeof rec[field] === 'string') { pushObserved(`${bucketPrefix}:${suffix}`, rec[field]); observed = true }
        }
        for (const [arrKey, suffix, fields] of [
          ['content', 'text', ['text', 'output_text']],
          ['summary', 'summary', ['text']],
        ] as const) {
          if (!Array.isArray(rec[arrKey])) continue
          for (const part of rec[arrKey]) {
            if (typeof part === 'string') { pushObserved(`${bucketPrefix}:${suffix}`, part); observed = true; continue }
            if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
            const partRec = part as Record<string, unknown>
            for (const f of fields) {
              if (typeof partRec[f] === 'string') { pushObserved(`${bucketPrefix}:${suffix}`, partRec[f]); observed = true }
            }
          }
        }
        return observed
      }
      const observeStructuredResponseBody = (parsed: unknown): boolean => {
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
        const rec = parsed as Record<string, unknown>
        let observedAny = false
        if (typeof rec['output_text'] === 'string') {
          pushObserved('responses:output_text', rec['output_text'])
          observedAny = true
        }
        if (Array.isArray(rec['output'])) {
          for (let i = 0; i < rec['output'].length; i += 1) {
            if (observeStructuredOutputItem(rec['output'][i], `responses:out:${String(i)}`)) {
              observedAny = true
            }
          }
        }
        if (Array.isArray(rec['choices'])) {
          for (let i = 0; i < rec['choices'].length; i += 1) {
            const choice = rec['choices'][i]
            if (choice === null || typeof choice !== 'object' || Array.isArray(choice)) continue
            const choiceRec = choice as Record<string, unknown>
            if (typeof choiceRec['text'] === 'string') {
              pushObserved(`choice:${String(i)}:text`, choiceRec['text'])
              observedAny = true
            }
            const message = choiceRec['message']
            if (message !== null && typeof message === 'object' && !Array.isArray(message)) {
              const msgRec = message as Record<string, unknown>
              const msgContent = msgRec['content']
              if (typeof msgContent === 'string') {
                pushObserved(`choice:${String(i)}:content`, msgContent)
                observedAny = true
              } else if (Array.isArray(msgContent)) {
                for (const part of msgContent) {
                  if (typeof part === 'string') {
                    pushObserved(`choice:${String(i)}:content`, part)
                    observedAny = true
                    continue
                  }
                  if (part === null || typeof part !== 'object' || Array.isArray(part)) continue
                  const partRec = part as Record<string, unknown>
                  if (typeof partRec['text'] === 'string') {
                    pushObserved(`choice:${String(i)}:content`, partRec['text'])
                    observedAny = true
                  }
                  if (typeof partRec['output_text'] === 'string') {
                    pushObserved(`choice:${String(i)}:content`, partRec['output_text'])
                    observedAny = true
                  }
                  if (typeof partRec['content'] === 'string') {
                    pushObserved(`choice:${String(i)}:content`, partRec['content'])
                    observedAny = true
                  }
                }
              }
              if (typeof msgRec['reasoning_content'] === 'string') {
                pushObserved(`choice:${String(i)}:reasoning`, msgRec['reasoning_content'])
                observedAny = true
              }
              if (Array.isArray(msgRec['tool_calls'])) {
                for (let j = 0; j < msgRec['tool_calls'].length; j += 1) {
                  const tc = msgRec['tool_calls'][j]
                  if (tc === null || typeof tc !== 'object' || Array.isArray(tc)) continue
                  const fn = (tc as Record<string, unknown>)['function']
                  if (fn !== null && typeof fn === 'object' && !Array.isArray(fn) && typeof (fn as Record<string, unknown>)['arguments'] === 'string') {
                    pushObserved(`choice:${String(i)}:tool:${String(j)}`, String((fn as Record<string, unknown>)['arguments']))
                    observedAny = true
                  }
                }
              }
              const legacyMsgFn = msgRec['function_call']
              if (legacyMsgFn !== null && typeof legacyMsgFn === 'object' && !Array.isArray(legacyMsgFn) && typeof (legacyMsgFn as Record<string, unknown>)['arguments'] === 'string') {
                pushObserved(`choice:${String(i)}:fn`, String((legacyMsgFn as Record<string, unknown>)['arguments']))
                observedAny = true
              }
            }
          }
        }
        return observedAny
      }
      const responseTextDecoder = observeEnabled && sseDecoder === undefined ? new StringDecoder('utf8') : undefined
      const responseBodyChunks: Buffer[] = []
      let responseBodyBytes = 0
      let responseObservedReservedBytes = 0
      let responseBodyOverflow = false
      const releaseObservedBytes = (): void => {
        if (responseObservedReservedBytes === 0) return
        budget.totalBufferedBytes = Math.max(0, budget.totalBufferedBytes - responseObservedReservedBytes)
        responseObservedReservedBytes = 0
      }
      let sseLineBuf = ''
      const maxSseLineChars = observeEnabled ? 2 * 1024 * 1024 : 65_536
      const accumulateSseDataLine = (rawLine: string): void => {
        const line = rawLine.trim()
        if (!line.startsWith('data:')) return
        if (line === 'data: [DONE]') {
          liveSseDone = true
          return
        }
        const payload = line.slice(5).trim()
        if (payload === '' || payload === '[DONE]') {
          if (payload === '[DONE]') liveSseDone = true
          return
        }
        let parsed: {
          type?: unknown
          item_id?: unknown
          output_index?: unknown
          content_index?: unknown
          summary_index?: unknown
          delta?: unknown
          item?: unknown
          model?: unknown
          usage?: unknown
          response?: { output?: unknown; output_text?: unknown; usage?: unknown; model?: unknown; status?: unknown }
          choices?: Array<{
            index?: unknown
            text?: unknown
            finish_reason?: unknown
            delta?: {
              content?: unknown
              reasoning_content?: unknown
              function_call?: { arguments?: unknown }
              tool_calls?: Array<{ index?: unknown; function?: { arguments?: unknown } }>
            }
          }>
        }
        try {
          parsed = JSON.parse(payload) as typeof parsed
        } catch (_parseErr) {
          // Ignore partial or non-JSON SSE lines.
          return
        }
        const u = parsed.usage ?? parsed.response?.usage
        if (u !== null && typeof u === 'object' && !Array.isArray(u) && Object.keys(u).length > 0) {
          liveSseUsage = u as Record<string, unknown>
        }
        if (liveSseModel === undefined) {
          const m = typeof parsed.model === 'string' ? parsed.model : (typeof parsed.response?.model === 'string' ? parsed.response.model : undefined)
          if (m !== undefined) liveSseModel = m
        }
        const meta = extractSseParsedMeta(parsed as Record<string, unknown>)
        if (meta.done === true) liveSseDone = true
        if (liveSseStop === undefined && meta.stop !== undefined) liveSseStop = meta.stop
        if (liveSseError === undefined && meta.error !== undefined) liveSseError = meta.error
        if (typeof parsed.delta === 'string') {
          streamedTextBytes += Buffer.byteLength(parsed.delta, 'utf8')
          const baseBucket = typeof parsed.item_id === 'string' && parsed.item_id !== ''
            ? 'item:' + parsed.item_id
            : typeof parsed.output_index === 'number'
              ? 'out:' + String(parsed.output_index)
              : 'delta'
          const subIdx = typeof parsed.content_index === 'number'
            ? ':c' + String(parsed.content_index)
            : typeof parsed.summary_index === 'number'
              ? ':s' + String(parsed.summary_index)
              : ''
          pushObserved(baseBucket + subIdx, parsed.delta)
        }
        // Scan completed Responses API output items without mutating streamedTextBytes (avoids double-counting delta tokens).
        if (observeEnabled) {
          if (parsed.type === 'response.completed' && parsed.response !== undefined && typeof parsed.response === 'object') {
            if (typeof parsed.response.output_text === 'string') {
              pushObserved('completed:output_text', parsed.response.output_text)
            }
            if (Array.isArray(parsed.response.output)) {
              for (let i = 0; i < parsed.response.output.length; i += 1) {
                observeStructuredOutputItem(parsed.response.output[i], `completed:out:${String(i)}`)
              }
            }
          } else if (parsed.type === 'response.output_item.done' && parsed.item !== undefined) {
            const doneKey = typeof parsed.output_index === 'number' ? `done:${String(parsed.output_index)}` : 'done'
            observeStructuredOutputItem(parsed.item, doneKey)
          }
        }
        if (Array.isArray(parsed.choices)) {
          for (let choicePos = 0; choicePos < parsed.choices.length; choicePos += 1) {
            const choice = parsed.choices[choicePos]
            if (choice === undefined) continue
            const choiceIndex = typeof choice.index === 'number' && Number.isInteger(choice.index) ? choice.index : choicePos
            const choicePrefix = 'c:' + String(choiceIndex)
            if (typeof choice.text === 'string') {
              streamedTextBytes += Buffer.byteLength(choice.text, 'utf8')
              pushObserved(choicePrefix + ':text', choice.text)
            }
            const delta = choice.delta
            if (delta === undefined) continue
            if (typeof delta.content === 'string') {
              streamedTextBytes += Buffer.byteLength(delta.content, 'utf8')
              pushObserved(choicePrefix + ':content', delta.content)
            }
            if (typeof delta.reasoning_content === 'string') {
              streamedTextBytes += Buffer.byteLength(delta.reasoning_content, 'utf8')
              pushObserved(choicePrefix + ':reasoning', delta.reasoning_content)
            }
            if (typeof delta.function_call?.arguments === 'string') {
              streamedTextBytes += Buffer.byteLength(delta.function_call.arguments, 'utf8')
              pushObserved(choicePrefix + ':fn', delta.function_call.arguments)
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const call of delta.tool_calls) {
                if (typeof call.function?.arguments === 'string') {
                  streamedTextBytes += Buffer.byteLength(call.function.arguments, 'utf8')
                  const toolIndex = typeof call.index === 'number' && Number.isInteger(call.index) ? call.index : 0
                  pushObserved(choicePrefix + ':tool:' + String(toolIndex), call.function.arguments)
                }
              }
            }
          }
        }
      }
      let ttftMs: number | null = null
      let cut = false
      if (upstream.body !== null) {
        const iterator = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream<Uint8Array>)[Symbol.asyncIterator]()
        const waitForDrain = (): Promise<void> => new Promise<void>((resolve, reject) => {
          const cleanup = (): void => {
            ctx.res.off('drain', onReady)
            ctx.res.off('close', onReady)
            abort.signal.removeEventListener('abort', onAbort)
          }
          const onReady = (): void => { cleanup(); resolve() }
          const onAbort = (): void => { cleanup(); reject(new Error('stream_aborted')) }
          if (abort.signal.aborted) { onAbort(); return }
          ctx.res.once('drain', onReady)
          ctx.res.once('close', onReady)
          abort.signal.addEventListener('abort', onAbort, { once: true })
        })
        try {
          while (true) {
            idle.arm()
            const next = await iterator.next()
            idle.disarm()
            if (next.done) break
            const chunk = next.value as Uint8Array
            ttftMs ??= Date.now() - startedAt
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            streamedBytes += buf.length
            if (sseDecoder !== undefined) {
              sseLineBuf += sseDecoder.write(buf)
              // Defer trailing CR so CRLF split across TCP chunks is not emitted as two lines.
              const holdCr = sseLineBuf.endsWith('\r')
              const scanBuf = holdCr ? sseLineBuf.slice(0, -1) : sseLineBuf
              const lines = scanBuf.split(/\r\n|\r|\n/u)
              const remainder = lines.pop() ?? ''
              for (const line of lines) accumulateSseDataLine(line)
              sseLineBuf = holdCr ? remainder + '\r' : remainder
              if (sseLineBuf.length > maxSseLineChars) {
                if (observeEnabled) pushObserved('raw', sseLineBuf)
                sseLineBuf = ''
              }
            } else if (responseTextDecoder !== undefined && observeEnabled) {
              if (!responseBodyOverflow) {
                const nextRespBytes = responseBodyBytes + buf.length
                const withinPerReq = nextRespBytes <= MAX_RESPONSE_JSON_OBSERVE_BYTES
                const withinGlobalBudget = budget.totalBufferedBytes + buf.length <= budget.maxTotalBufferBytes
                if (withinPerReq && withinGlobalBudget) {
                  responseBodyBytes = nextRespBytes
                  responseObservedReservedBytes += buf.length
                  budget.totalBufferedBytes += buf.length
                  responseBodyChunks.push(buf)
                } else {
                  responseBodyOverflow = true
                  for (const prev of responseBodyChunks) pushObserved('raw', responseTextDecoder.write(prev))
                  responseBodyChunks.length = 0
                  releaseObservedBytes()
                  pushObserved('raw', responseTextDecoder.write(buf))
                }
              } else {
                pushObserved('raw', responseTextDecoder.write(buf))
              }
            }
            if (!isEventStream && !hasUnsupportedEncoding && !nonStreamMeterOverflow) {
              if (nonStreamMeterBytes + buf.length <= NON_STREAM_JSON_METERING_LIMIT && budget.totalBufferedBytes + buf.length <= budget.maxTotalBufferBytes) {
                nonStreamMeterChunks.push(buf)
                nonStreamMeterBytes += buf.length
                budget.totalBufferedBytes += buf.length
              } else {
                nonStreamMeterOverflow = true
                releaseNonStreamMeterBytes()
              }
            }
            tailChunks.push(buf)
            tailBytes += buf.length
            while (tailChunks.length > 1 && tailBytes - (tailChunks[0]?.length ?? 0) >= TAIL_LIMIT_BYTES) {
              tailBytes -= tailChunks.shift()?.length ?? 0
            }
            // A reader slower than the upstream holds the upstream back instead of growing our buffer,
            // while keeping the idle timer armed so a stalled half-open client cannot pin concurrency slots.
            if (!ctx.res.write(chunk)) {
              idle.arm()
              try { await waitForDrain() } finally { idle.disarm() }
            }
          }
        } catch {
          // The person cancelled, timed out, or the upstream dropped; nothing more to send.
          cut = true
        } finally {
          idle.dispose()
          ctx.res.off('close', onClose)
          await iterator.return?.().catch(() => undefined)
        }
      } else {
        idle.dispose()
        ctx.res.off('close', onClose)
      }
      try {
        if (sseDecoder !== undefined) {
          sseLineBuf += sseDecoder.end()
          for (const line of sseLineBuf.split(/\r\n|\r|\n/u)) {
            if (line !== '') accumulateSseDataLine(line)
          }
        } else if (responseTextDecoder !== undefined && observeEnabled) {
          if (!responseBodyOverflow && responseBodyChunks.length > 0) {
            const fullText = Buffer.concat(responseBodyChunks, responseBodyBytes).toString('utf8')
            responseBodyChunks.length = 0
            releaseObservedBytes()
            let handledStructured = false
            try {
              const parsedBody: unknown = JSON.parse(fullText)
              handledStructured = observeStructuredResponseBody(parsedBody)
            } catch (_nonJsonResponse) {
              handledStructured = false
            }
            if (!handledStructured) pushObserved('raw', fullText)
          } else {
            pushObserved('raw', responseTextDecoder.end())
          }
        }
        flushAllObservers()
      } finally {
        responseBodyChunks.length = 0
        releaseObservedBytes()
      }
      let nonStreamFullReply: { usage?: Record<string, unknown>; model?: string; stop?: string; error?: string; done: boolean } | undefined
      try {
        if (!isEventStream && nonStreamMeterChunks.length > 0) {
          const fullBuf = nonStreamMeterChunks.length === 1 ? (nonStreamMeterChunks[0] as Buffer) : Buffer.concat(nonStreamMeterChunks, nonStreamMeterBytes)
          nonStreamFullReply = readReply(fullBuf.toString('utf8'), type)
        }
      } finally {
        releaseNonStreamMeterBytes()
      }
      const joinedTail = tailChunks.length === 0 ? Buffer.alloc(0) : (tailChunks.length === 1 ? (tailChunks[0] as Buffer) : Buffer.concat(tailChunks, tailBytes))
      let tailSlice = joinedTail.length > TAIL_LIMIT_BYTES ? joinedTail.subarray(joinedTail.length - TAIL_LIMIT_BYTES) : joinedTail
      if (joinedTail.length > TAIL_LIMIT_BYTES) {
        let start = 0
        while (start < tailSlice.length && start < 3 && ((tailSlice[start] ?? 0) & 0xc0) === 0x80) start += 1
        if (start > 0) tailSlice = tailSlice.subarray(start)
      }
      const tail = tailSlice.toString('utf8')
      const baseReply = nonStreamFullReply ?? readReply(tail, type)
      const reply = {
        usage: liveSseUsage ?? baseReply.usage,
        model: liveSseModel ?? baseReply.model,
        stop: liveSseStop ?? baseReply.stop,
        error: liveSseError ?? baseReply.error,
        done: liveSseDone || baseReply.done,
      }
      const interrupted = cut && !reply.done
      let tokens = tokensFrom(reply.usage)
      if (upstream.ok && reply.usage === undefined && (stream ? (streamedTextBytes > 0 || (interrupted && streamedBytes > 0)) : streamedBytes > 0)) {
        const estimatedOutput = streamedTextBytes > 0
          ? Math.max(1, Math.ceil(streamedTextBytes / 4))
          : Math.max(1, Math.ceil(streamedBytes / 16))
        tokens = { input: Math.max(1, Math.ceil(requestByteLength / 4)), cacheRead: 0, output: estimatedOutput, reasoning: 0 }
      }
      const outcome = evaluateGatewayOutcome({
        upstreamOk: upstream.ok, upstreamStatus: upstream.status, isEventStream, cut, idleTimedOut: idle.hasTimedOut(),
        done: reply.done, ...(reply.stop !== undefined ? { stop: reply.stop } : {}), ...(reply.error !== undefined ? { error: reply.error } : {}),
        totalTokens: tokens.input + tokens.cacheRead + tokens.output,
      })
      await recorded({
        ...record, status: outcome.ok ? 'ok' : 'error', httpStatus: upstream.status, error: outcome.failureReason,
        servedModel: reply.model ?? null, stopReason: reply.stop ?? null, tokens, costMicros: entry === undefined ? null : costOf(tokens, {
          input: entry.prices.input === null ? null : Math.round(entry.prices.input * 1_000_000),
          output: entry.prices.output === null ? null : Math.round(entry.prices.output * 1_000_000),
          cacheRead: entry.prices.cacheRead === null ? null : Math.round(entry.prices.cacheRead * 1_000_000),
        }),
        ttftMs: stream ? ttftMs : null, durationMs: Date.now() - startedAt,
      }, outcome.countUsage ? { userId: found.id, promptTokens: tokens.input + tokens.cacheRead, completionTokens: tokens.output } : undefined, triggerQuotaRelease)
      triggerQuotaRelease()
      // Ended only after the request is recorded, so the next request already sees it against the limits.
      if (!ctx.res.writableEnded) ctx.res.end()
    }
  }
}

/** Usage, served model, end reason, error type and SSE completion from a JSON body or the last SSE events that carry them. */
function readReply(tail: string, type: string): { usage?: Record<string, unknown>; model?: string; stop?: string; error?: string; done: boolean } {
  const out: { usage?: Record<string, unknown>; model?: string; stop?: string; error?: string } = {}
  const take = (value: unknown): void => {
    const record = value as { usage?: unknown; model?: unknown; choices?: Array<{ finish_reason?: unknown }>; response?: { usage?: unknown; model?: unknown; status?: unknown }; error?: { type?: unknown; code?: unknown } } | null
    if (record === null || typeof record !== 'object') return
    const usage = record.usage ?? record.response?.usage
    if (out.usage === undefined && typeof usage === 'object' && usage !== null) out.usage = usage as Record<string, unknown>
    const model = record.model ?? record.response?.model
    if (out.model === undefined && typeof model === 'string') out.model = model
    const stop = record.choices?.find(choice => typeof choice.finish_reason === 'string')?.finish_reason ?? record.response?.status
    if (out.stop === undefined && typeof stop === 'string') out.stop = stop
    const error = record.error?.type ?? record.error?.code
    if (out.error === undefined && typeof error === 'string') out.error = error
  }
  if (!type.toLowerCase().includes('event-stream')) {
    try { take(JSON.parse(tail)) } catch { /* not JSON */ }
    return { ...out, done: false }
  }
  let done = false
  const events: string[] = []
  for (const rawLine of tail.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('data:')) continue
    const data = trimmed.slice(5).trim()
    if (data === '[DONE]') {
      done = true
      continue
    }
    if (data !== '') events.push(data)
  }
  for (const data of events.reverse()) {
    try {
      const parsed = JSON.parse(data) as unknown
      take(parsed)
      if (!done && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        && (parsed as { type?: unknown }).type === 'response.completed') {
        done = true
      }
      if (out.usage !== undefined && out.model !== undefined && out.stop !== undefined && (done || out.error !== undefined)) {
        break
      }
    } catch { /* a partial line at the start of the tail */ }
  }
  return { ...out, done }
}
