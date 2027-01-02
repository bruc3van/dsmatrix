/**
 * Built-in Streamable HTTP MCP proxy (`DSMATRIX_GATEWAY=direct`): exposes
 * `<public URL>/mcp/<mcpId>` so upstream API keys and URLs stay on the server.
 *
 * For each request it:
 * 1. Authenticates the device's personal gateway key (`sk-dsmatrix-...`), rejecting
 *    disabled users or revoked devices immediately;
 * 2. Verifies the target MCP exists, has proxy mode enabled, is enabled, and
 *    the caller currently has permission (everyone / subscribed / profile);
 * 3. Inspects JSON-RPC POST payloads (`tools/list`, `tools/call`, etc.) and
 *    checks per-MCP / global-MCP call quotas before forwarding `tools/call`;
 * 4. Strips client auth headers, injects the server-stored upstream headers,
 *    and streams JSON or SSE responses back with backpressure;
 * 5. Records every `tools/call` (and permission/quota refusals) in `mcp_requests`.
 * @module @dsmatrix/server/mcp-proxy
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { renderIdentityHeaderValue } from './attributes.ts'
import type { Auth } from './auth.ts'
import type { ServerConfig } from './config.ts'
import { cancelResponseBody, readText, type Context, type Router } from './http.ts'
import { isOutboundBlockedError, outboundGuardOptions, safeOutboundFetch } from './outbound-guard.ts'
import {
  containsBinaryBytes,
  createResponseDlpObserver,
  extractMcpMessageSlots,
  extractMcpResponseSlots,
  inspectGatewaySlots,
  isEmergencyDlpBypassEnabled,
  type GatewayDlpTextSlot,
} from './gateway-dlp.ts'
import type { LibraryMcp, Market } from './market.ts'
import type { McpRequestRecord, Metering } from './metering.ts'
import { authenticateDeviceKeyDetailed, clientName, createIdleTimer, createSharedGatewayBudget, PERIOD_TEXT, type SharedGatewayBudget } from './proxy.ts'
import type { EffectiveGatewayDlp, SecurityStore } from './security-store.ts'
import type { Store, User } from './store.ts'

export const MCP_PROXY_PREFIX = '/mcp'

const MAX_BODY_BYTES = 16_000_000
const MAX_SSE_FRAME_BYTES = 4_000_000
const MAX_JSONRPC_BATCH = 64
const UNRECORDED_LIMIT = 3
const NEEDS_DEPARTMENT_PATH_RE = /\{\{\s*user\.department\s*\}\}/

type RpcId = string | number | null | undefined

interface ToolCallEntry {
  id: RpcId
  toolName: string
}

interface ParsedJsonRpc {
  isBatch: boolean
  messages: Array<Record<string, unknown>>
  toolCalls: ToolCallEntry[]
  primaryMethod: string
}

function sendJsonError(res: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message, data: { type: code } } }))
}

function sendToolQuotaRefusal(res: ServerResponse, parsed: ParsedJsonRpc, message: string, retrySeconds: number): void {
  if (res.headersSent) { res.end(); return }
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'x-dsmatrix-mcp-refused': 'quota_exceeded',
    'retry-after': String(retrySeconds),
  }
  if (!parsed.isBatch && parsed.toolCalls.length === 1 && parsed.toolCalls[0]?.id !== undefined) {
    res.writeHead(200, headers)
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: parsed.toolCalls[0].id,
      result: { isError: true, content: [{ type: 'text', text: message }] },
    }))
    return
  }
  if (parsed.isBatch && parsed.toolCalls.length === parsed.messages.length && parsed.toolCalls.every(call => call.id !== undefined)) {
    res.writeHead(200, headers)
    res.end(JSON.stringify(parsed.toolCalls.map(call => ({
      jsonrpc: '2.0',
      id: call.id,
      result: { isError: true, content: [{ type: 'text', text: message }] },
    }))))
    return
  }
  res.writeHead(429, headers)
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32029, message, data: { type: 'quota_exceeded' } } }))
}

function parseJsonRpc(text: string): ParsedJsonRpc | 'batch_too_large' | null {
  let raw: unknown
  try { raw = JSON.parse(text) as unknown } catch { return null }
  const isBatch = Array.isArray(raw)
  const items: unknown[] = Array.isArray(raw) ? raw : [raw]
  if (items.length === 0) return null
  if (isBatch && items.length > MAX_JSONRPC_BATCH) return 'batch_too_large'
  const messages: Array<Record<string, unknown>> = []
  const toolCalls: ToolCallEntry[] = []
  let firstMethod = ''
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null
    const msg = item as Record<string, unknown>
    messages.push(msg)
    const method = typeof msg['method'] === 'string' ? msg['method'] : ''
    if (firstMethod === '' && method !== '') firstMethod = method
    if (method === 'tools/call') {
      const params = msg['params']
      const toolName = params !== null && typeof params === 'object' && !Array.isArray(params) && typeof (params as Record<string, unknown>)['name'] === 'string'
        ? String((params as Record<string, unknown>)['name']).slice(0, 200)
        : ''
      const rawId = msg['id']
      const id: RpcId = rawId === undefined ? undefined : (typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null)
      toolCalls.push({ id, toolName })
    }
  }
  return {
    isBatch,
    messages,
    toolCalls,
    primaryMethod: toolCalls.length > 0 ? 'tools/call' : (firstMethod || 'unknown'),
  }
}

function inspectRpcMessage(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = inspectRpcMessage(item)
      if (found !== null) return found
    }
    return null
  }
  const msg = value as Record<string, unknown>
  const err = msg['error']
  if (err !== null && typeof err === 'object' && !Array.isArray(err)) {
    const code = (err as Record<string, unknown>)['code']
    return 'rpc_' + String(typeof code === 'number' || typeof code === 'string' ? code : 'error')
  }
  const result = msg['result']
  if (result !== null && typeof result === 'object' && !Array.isArray(result) && (result as Record<string, unknown>)['isError'] === true) {
    return 'tool_error'
  }
  return null
}

function collectRpcResponseIds(value: unknown, ids: Set<string | number | null>): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectRpcResponseIds(item, ids)
    return
  }
  const msg = value as Record<string, unknown>
  if (!Object.hasOwn(msg, 'result') && !Object.hasOwn(msg, 'error')) return
  const rawId = msg['id']
  if (typeof rawId === 'string' || typeof rawId === 'number' || rawId === null) ids.add(rawId)
}

function readRpcReply(tail: string, contentType: string, expectedIds: ReadonlyArray<string | number | null>): { error: string | null; completed: boolean } {
  if (!contentType.toLowerCase().includes('event-stream')) {
    try { return { error: inspectRpcMessage(JSON.parse(tail) as unknown), completed: false } } catch { return { error: null, completed: false } }
  }
  let rpcError: string | null = null
  let seenDone = false
  const respondedIds = new Set<string | number | null>()
  for (const rawLine of tail.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('data:')) continue
    const data = trimmed.slice(5).trim()
    if (data === '') continue
    if (data === '[DONE]') {
      seenDone = true
      continue
    }
    try {
      const parsed = JSON.parse(data) as unknown
      collectRpcResponseIds(parsed, respondedIds)
      if (rpcError === null) rpcError = inspectRpcMessage(parsed)
    } catch { /* partial line at start of tail */ }
  }
  const allResponded = expectedIds.length > 0 && expectedIds.every(id => respondedIds.has(id))
  return { error: rpcError, completed: seenDone || allResponded }
}

function buildUpstreamHeaders(
  req: IncomingMessage,
  item: LibraryMcp,
  method: string,
  person: User,
  departmentPath: string | null,
): { headers: Headers } | { missing: { header: string; missingKeys: string[] } } {
  const headers = new Headers()
  const accept = req.headers['accept']
  headers.set('accept', typeof accept === 'string' && accept !== '' ? accept : (method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream'))
  if (method === 'POST') {
    const contentType = req.headers['content-type']
    headers.set('content-type', typeof contentType === 'string' && contentType !== '' ? contentType : 'application/json')
  }
  for (const name of ['mcp-session-id', 'mcp-protocol-version', 'last-event-id'] as const) {
    const val = req.headers[name]
    if (typeof val === 'string' && val !== '') headers.set(name, val)
  }
  for (const [key, val] of Object.entries(item.config.headers ?? {})) {
    // Strip custom accept-encoding so Undici only negotiates encodings it transparently decompresses before DLP.
    if (key.toLowerCase() === 'accept-encoding') continue
    headers.set(key, val)
  }
  for (const rule of item.identityHeaders) {
    const rendered = renderIdentityHeaderValue(rule.value, { user: person, departmentPath })
    if (rendered.value === undefined) {
      if (rule.required === true) return { missing: { header: rule.header, missingKeys: rendered.missingKeys } }
      continue
    }
    headers.set(rule.header, rendered.value)
  }
  return { headers }
}

async function streamUpstreamResponse(
  ctx: Context,
  upstream: Response,
  abort: AbortController,
  idle: ReturnType<typeof createIdleTimer>,
): Promise<{ tail: string; cut: boolean; type: string }> {
  const type = upstream.headers.get('content-type') ?? 'application/json'
  const sessionId = upstream.headers.get('mcp-session-id')
  ctx.res.writeHead(upstream.status, {
    'content-type': type,
    'cache-control': 'no-store',
    ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
  })
  const TAIL_LIMIT_BYTES = 24_000
  const tailChunks: Buffer[] = []
  let tailBytes = 0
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
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        tailChunks.push(buf)
        tailBytes += buf.length
        while (tailChunks.length > 1 && tailBytes - (tailChunks[0]?.length ?? 0) >= TAIL_LIMIT_BYTES) {
          tailBytes -= tailChunks.shift()?.length ?? 0
        }
        if (!ctx.res.write(chunk)) {
          idle.arm()
          try { await waitForDrain() } finally { idle.disarm() }
        }
      }
    } catch {
      cut = true
    } finally {
      idle.dispose()
      await iterator.return?.().catch(() => undefined)
    }
  } else {
    idle.dispose()
  }
  const joinedTail = tailChunks.length === 0 ? Buffer.alloc(0) : (tailChunks.length === 1 ? (tailChunks[0] as Buffer) : Buffer.concat(tailChunks, tailBytes))
  let tailSlice = joinedTail.length > TAIL_LIMIT_BYTES ? joinedTail.subarray(joinedTail.length - TAIL_LIMIT_BYTES) : joinedTail
  if (joinedTail.length > TAIL_LIMIT_BYTES) {
    let start = 0
    while (start < tailSlice.length && ((tailSlice[start] ?? 0) & 0xc0) === 0x80) start += 1
    if (start > 0) tailSlice = tailSlice.subarray(start)
  }
  return { tail: tailSlice.toString('utf8'), cut, type }
}

function isDlpEnforcing(dlp: EffectiveGatewayDlp): boolean {
  if (isEmergencyDlpBypassEnabled()) return false
  return dlp.action === 'redact'
    || dlp.action === 'block'
    || dlp.engine.rules.some(rule => rule.enabled && (rule.action === 'redact' || rule.action === 'block'))
}

function buildOutboundRefusalItem(
  item: unknown,
  toolCallIds: ReadonlySet<string | number | null> | undefined,
  message: string,
  code: string,
  eventId: string | undefined,
): Record<string, unknown> {
  if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
    const rec = item as Record<string, unknown>
    const rawId = rec['id']
    const id = typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : undefined
    if (id !== undefined) {
      if (toolCallIds !== undefined && toolCallIds.has(id)) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: message }] },
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message,
          data: { type: code, ...(eventId !== undefined ? { eventId } : {}) },
        },
      }
    }
  }
  return {
    jsonrpc: '2.0',
    method: 'notifications/dsmatrix/dlp_blocked',
    params: { code, message, ...(eventId !== undefined ? { eventId } : {}) },
  }
}

function buildOutboundRefusalPayload(
  parsed: unknown,
  toolCallIds: ReadonlySet<string | number | null> | undefined,
  message: string,
  code: string,
  eventId: string | undefined,
): unknown {
  if (Array.isArray(parsed)) {
    return parsed.map(entry => buildOutboundRefusalItem(entry, toolCallIds, message, code, eventId))
  }
  return buildOutboundRefusalItem(parsed, toolCallIds, message, code, eventId)
}

interface OutboundDlpContext {
  store: Store
  securityStore: SecurityStore
  dlp: EffectiveGatewayDlp
  person: User
  deviceId: string | null
  runId?: string
  endpoint: string
  budget: SharedGatewayBudget
  toolCallIds?: ReadonlySet<string | number | null>
  expectedIds?: ReadonlyArray<string | number | null>
}

interface DlpStreamResult {
  tail: string
  cut: boolean
  type: string
  dlpBlocked: boolean
  responseHttpStatus?: number
  rpcSummary?: { error: string | null; completed: boolean }
  sendResponse?: () => void
}

const KNOWN_TEXT_MEDIA_TYPES = new Set([
  'application/xml', 'application/javascript', 'application/x-javascript', 'application/ecmascript',
  'application/x-ndjson', 'application/ndjson', 'application/yaml', 'application/x-yaml',
  'application/toml', 'application/sql', 'application/x-www-form-urlencoded',
])
const TRANSPARENT_CONTENT_ENCODINGS = new Set(['identity', 'gzip', 'x-gzip', 'deflate', 'br'])

const SSE_FRAME_DELIM_RE = /\r\n\r\n|\n\n|\r\r|\r\n\n|\n\r\n/u

async function handleUpstreamResponseWithDlp(
  ctx: Context,
  upstream: Response,
  abort: AbortController,
  idle: ReturnType<typeof createIdleTimer>,
  dlpCtx: OutboundDlpContext,
): Promise<DlpStreamResult> {
  const rawType = upstream.headers.get('content-type')
  const type = rawType !== null && rawType.trim() !== '' ? rawType : 'application/json'
  const mediaType = (rawType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  const rawEncoding = upstream.headers.get('content-encoding')?.trim().toLowerCase() ?? ''
  const encodingParts = rawEncoding === '' ? [] : rawEncoding.split(',').map(s => s.trim()).filter(s => s !== '' && s !== 'identity')
  const hasUnsupportedEncoding = encodingParts.length > 3
    || encodingParts.some(enc => !TRANSPARENT_CONTENT_ENCODINGS.has(enc))
  const sessionId = upstream.headers.get('mcp-session-id')
  const enforcing = isDlpEnforcing(dlpCtx.dlp)
  const emptyPassThrough = (extraHeaders: Record<string, string> = {}, cutFlag = false): DlpStreamResult => {
    const emptyHeaders = { ...(rawType !== null && rawType !== '' ? { 'content-type': rawType } : {}), ...extraHeaders, 'cache-control': 'no-store', ...(sessionId !== null && sessionId !== '' ? { 'mcp-session-id': sessionId } : {}) }
    return { tail: '', cut: cutFlag, type, dlpBlocked: false, sendResponse: () => { if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.closed) { ctx.res.writeHead(upstream.status, emptyHeaders); ctx.res.end() } } }
  }
  const sendJsonResult = (status: number, body: string, cutFlag: boolean, dlpBlocked: boolean, error: string, completed: boolean, extraHeaders: Record<string, string> = {}): DlpStreamResult => {
    const hdrs = { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(body, 'utf8')), 'cache-control': 'no-store', ...extraHeaders, ...(sessionId !== null && sessionId !== '' ? { 'mcp-session-id': sessionId } : {}) }
    return { tail: body.slice(-24_000), cut: cutFlag, type: 'application/json', dlpBlocked, responseHttpStatus: status, rpcSummary: { error, completed }, sendResponse: () => { if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.closed) { ctx.res.writeHead(status, hdrs); ctx.res.end(body) } } }
  }

  if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304) {
    idle.dispose()
    await cancelResponseBody(upstream)
    return emptyPassThrough()
  }

  if (hasUnsupportedEncoding && enforcing) {
    idle.dispose()
    await cancelResponseBody(upstream)
    const code = 'dlp_unsupported_content_type'
    const msg = `[服务端网关硬管控] 上游响应编码「${rawEncoding.slice(0, 64)}」不受安全扫描支持，已按强制策略拦截。 / [Server Gateway Hard Control] Upstream Content-Encoding "${rawEncoding.slice(0, 64)}" is not allowed under enforcing DLP policy.`
    const payload = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: msg, data: { type: code } } })
    await dlpCtx.store.audit({
      actorType: 'user',
      actorId: dlpCtx.person.id,
      action: 'gateway.dlp.blocked',
      target: code,
      detail: { ruleId: code, category: 'dlp', action: 'block', endpoint: dlpCtx.endpoint, contentEncoding: rawEncoding.slice(0, 64), deviceId: dlpCtx.deviceId, ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}) },
    }).catch(() => undefined)
    const hdrs = { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(payload, 'utf8')), 'cache-control': 'no-store', 'x-dsmatrix-mcp-refused': code, ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId } }
    return {
      tail: payload.slice(-24_000), cut: false, type: 'application/json', dlpBlocked: true, responseHttpStatus: 400, rpcSummary: { error: code, completed: true },
      sendResponse: () => { if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.closed) { ctx.res.writeHead(400, hdrs); ctx.res.end(payload) } },
    }
  }

  if (mediaType === 'text/event-stream') {
    ctx.res.writeHead(upstream.status, {
      'content-type': type,
      'cache-control': 'no-store',
      ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
    })
    const respondedIds = new Set<string | number | null>()
    const crossFrameTails = new Map<string, string>()
    let rpcError: string | null = null
    let seenDone = false
    let cut = false
    let dlpBlocked = false
    let dlpErrorCode = 'dlp_policy_blocked'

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

    const writeChunk = async (text: string): Promise<void> => {
      if (ctx.res.destroyed || ctx.res.writableEnded) return
      if (!ctx.res.write(text, 'utf8')) {
        idle.arm()
        try { await waitForDrain() } finally { idle.disarm() }
      }
    }

    const inspectFrameSlots = (slots: readonly GatewayDlpTextSlot[], preTruncated = false) => inspectGatewaySlots({
      store: dlpCtx.store,
      securityStore: dlpCtx.securityStore,
      dlp: dlpCtx.dlp,
      person: dlpCtx.person,
      deviceId: dlpCtx.deviceId,
      ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
      endpoint: dlpCtx.endpoint,
      slots,
      ...(preTruncated ? { preTruncated: true } : {}),
      crossFrameTails,
    })

    const writeBlockedFrame = async (payloadTarget: unknown, blockMessage?: string, errorCode?: string, eventId?: string): Promise<void> => {
      dlpBlocked = true
      const msg = blockMessage ?? 'Blocked by organisation DLP policy'
      const code = errorCode ?? 'dlp_policy_blocked'
      dlpErrorCode = code
      const refusal = payloadTarget === null
        ? buildOutboundRefusalItem(null, dlpCtx.toolCallIds, msg, code, eventId)
        : buildOutboundRefusalPayload(payloadTarget, dlpCtx.toolCallIds, msg, code, eventId)
      await writeChunk('data: ' + JSON.stringify(refusal) + '\n\n')
    }

    let terminatedByDlp = false
    const failClosedTerminate = (errorCode?: string): void => {
      terminatedByDlp = true
      dlpBlocked = true
      dlpErrorCode = errorCode ?? 'dlp_engine_unavailable'
      abort.abort()
    }

    const inspectAndWriteFrame = async (rawFrame: string, separator: string): Promise<void> => {
      const lines = rawFrame.split(/\r\n|\r|\n/u)
      const headerLines: string[] = []
      const dataLines: string[] = []
      for (const line of lines) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        else if (line !== '') headerLines.push(line)
      }
      const headerSlots: GatewayDlpTextSlot[] = headerLines.map((_line, idx) => ({
        get: () => headerLines[idx] ?? '',
        set: (next: string) => { headerLines[idx] = next },
        isHistorical: false,
        targetType: 'mcp.response.sse.header',
      }))

      if (dataLines.length === 0) {
        if (headerSlots.length === 0) { await writeChunk(rawFrame + separator); return }
        const headerOutcome = await inspectFrameSlots(headerSlots)
        if (headerOutcome.verdict === 'block' || headerOutcome.verdict === 'error_fail_closed') {
          await writeBlockedFrame(null, headerOutcome.blockMessage, headerOutcome.errorCode, headerOutcome.eventId)
          if (headerOutcome.verdict === 'error_fail_closed') failClosedTerminate(headerOutcome.errorCode)
          return
        }
        await writeChunk((headerOutcome.verdict === 'redact' && headerOutcome.rewroteBody ? headerLines.join('\n') : rawFrame) + separator)
        return
      }
      const dataText = dataLines.join('\n').trim()
      if (dataText === '' || dataText === '[DONE]') {
        if (dataText === '[DONE]') seenDone = true
        if (headerSlots.length > 0) {
          const headerOutcome = await inspectFrameSlots(headerSlots)
          if (headerOutcome.verdict === 'block' || headerOutcome.verdict === 'error_fail_closed') {
            await writeBlockedFrame(null, headerOutcome.blockMessage, headerOutcome.errorCode, headerOutcome.eventId)
            if (headerOutcome.verdict === 'error_fail_closed') failClosedTerminate(headerOutcome.errorCode)
            return
          }
          if (headerOutcome.verdict === 'redact' && headerOutcome.rewroteBody) {
            await writeChunk(headerLines.join('\n') + '\n' + dataLines.map(line => 'data: ' + line).join('\n') + separator)
            return
          }
        }
        await writeChunk(rawFrame + separator)
        return
      }
      let parsedFrame: unknown
      let parsedOk = false
      try {
        parsedFrame = JSON.parse(dataText)
        parsedOk = true
      } catch (_nonJsonFrame) {
        parsedOk = false
      }
      if (!parsedOk) {
        let plainText = dataText
        const plainOutcome = await inspectFrameSlots([
          ...headerSlots,
          { get: () => plainText, set: (next) => { plainText = next }, isHistorical: false, targetType: 'mcp.response.sse.raw' },
        ])
        if (plainOutcome.verdict === 'block' || plainOutcome.verdict === 'error_fail_closed') {
          await writeBlockedFrame(null, plainOutcome.blockMessage, plainOutcome.errorCode, plainOutcome.eventId)
          if (plainOutcome.verdict === 'error_fail_closed') failClosedTerminate(plainOutcome.errorCode)
          return
        }
        if (plainOutcome.verdict === 'redact' && plainOutcome.rewroteBody) {
          const prefix = headerLines.length > 0 ? headerLines.join('\n') + '\n' : ''
          await writeChunk(prefix + plainText.split('\n').map(line => 'data: ' + line).join('\n') + '\n\n')
          return
        }
        await writeChunk(rawFrame + separator)
        return
      }
      collectRpcResponseIds(parsedFrame, respondedIds)
      if (rpcError === null) {
        const inspectedErr = inspectRpcMessage(parsedFrame)
        if (inspectedErr !== null) rpcError = inspectedErr
      }
      const extracted = extractMcpResponseSlots(parsedFrame)
      const combinedSlots = headerSlots.length > 0 ? [...headerSlots, ...extracted.slots] : extracted.slots
      if (combinedSlots.length === 0 && !extracted.depthTruncated) {
        await writeChunk(rawFrame + separator)
        return
      }
      const outcome = await inspectFrameSlots(combinedSlots, extracted.depthTruncated)
      if (outcome.verdict === 'block' || outcome.verdict === 'error_fail_closed') {
        await writeBlockedFrame(parsedFrame, outcome.blockMessage, outcome.errorCode, outcome.eventId)
        if (outcome.verdict === 'error_fail_closed') failClosedTerminate(outcome.errorCode)
        return
      }
      if (outcome.verdict === 'redact' && outcome.rewroteBody) {
        const prefix = headerLines.length > 0 ? headerLines.join('\n') + '\n' : ''
        await writeChunk(prefix + 'data: ' + JSON.stringify(parsedFrame) + '\n\n')
        return
      }
      await writeChunk(rawFrame + separator)
    }

    const findFrameDelimiter = (buf: string): { index: number; len: number } | null => {
      const m = SSE_FRAME_DELIM_RE.exec(buf)
      return m === null ? null : { index: m.index, len: m[0].length }
    }

    const decoder = new StringDecoder('utf8')
    let frameBuf = ''
    let sseReservedBytes = 0
    let oversizedAuditMode = false
    let oversizedObserver: ReturnType<typeof createResponseDlpObserver> | undefined

    const releaseSseBytes = (): void => {
      if (sseReservedBytes === 0) return
      dlpCtx.budget.totalBufferedBytes = Math.max(0, dlpCtx.budget.totalBufferedBytes - sseReservedBytes)
      sseReservedBytes = 0
    }
    const syncSseBytes = (nextBytes: number): boolean => {
      const delta = nextBytes - sseReservedBytes
      if (delta > 0 && dlpCtx.budget.totalBufferedBytes + delta > dlpCtx.budget.maxTotalBufferBytes) {
        return false
      }
      dlpCtx.budget.totalBufferedBytes = Math.max(0, dlpCtx.budget.totalBufferedBytes + delta)
      sseReservedBytes = nextBytes
      return true
    }

    if (upstream.body !== null) {
      const iterator = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream<Uint8Array>)[Symbol.asyncIterator]()
      try {
        while (true) {
          idle.arm()
          const next = await iterator.next()
          idle.disarm()
          if (next.done) break
          const chunk = next.value as Uint8Array
          const textChunk = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
          frameBuf += textChunk

          if (oversizedAuditMode) {
            const delim = findFrameDelimiter(frameBuf)
            if (delim === null) {
              if (frameBuf.length > 4) {
                const flushPart = frameBuf.slice(0, frameBuf.length - 4)
                frameBuf = frameBuf.slice(frameBuf.length - 4)
                syncSseBytes(Buffer.byteLength(frameBuf, 'utf8'))
                oversizedObserver?.push(flushPart)
                await writeChunk(flushPart)
              }
              continue
            }
            const tailOfOversized = frameBuf.slice(0, delim.index + delim.len)
            frameBuf = frameBuf.slice(delim.index + delim.len)
            syncSseBytes(Buffer.byteLength(frameBuf, 'utf8'))
            oversizedObserver?.push(tailOfOversized)
            oversizedObserver?.flush()
            oversizedObserver = undefined
            oversizedAuditMode = false
            await writeChunk(tailOfOversized)
          }

          let delim = findFrameDelimiter(frameBuf)
          while (delim !== null) {
            const rawFrame = frameBuf.slice(0, delim.index)
            const sep = frameBuf.slice(delim.index, delim.index + delim.len)
            frameBuf = frameBuf.slice(delim.index + delim.len)
            await inspectAndWriteFrame(rawFrame, sep)
            if (terminatedByDlp) {
              frameBuf = ''
              releaseSseBytes()
              break
            }
            delim = findFrameDelimiter(frameBuf)
          }
          if (terminatedByDlp) break

          const remainingBytes = Buffer.byteLength(frameBuf, 'utf8')
          const withinGlobalBudget = syncSseBytes(remainingBytes)
          if (!withinGlobalBudget) {
            if (enforcing) {
              frameBuf = ''
              releaseSseBytes()
              terminatedByDlp = true
              dlpBlocked = true
              dlpErrorCode = 'dlp_buffer_budget_exceeded'
              const notice = {
                jsonrpc: '2.0',
                method: 'notifications/dsmatrix/dlp_blocked',
                params: {
                  code: 'dlp_buffer_budget_exceeded',
                  message: '[服务端网关硬管控] 安全扫描缓冲额度已满，已按强制策略中止转发，请稍后重试。 / [Server Gateway Hard Control] Gateway DLP response buffer budget exceeded; stream terminated fail-closed.',
                },
              }
              await writeChunk('data: ' + JSON.stringify(notice) + '\n\n')
              abort.abort()
              break
            }
            oversizedAuditMode = true
            oversizedObserver ??= createResponseDlpObserver({
              store: dlpCtx.store,
              securityStore: dlpCtx.securityStore,
              dlp: dlpCtx.dlp,
              person: dlpCtx.person,
              deviceId: dlpCtx.deviceId,
          ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
              endpoint: dlpCtx.endpoint,
            })
            if (frameBuf.length > 4) {
              const flushPart = frameBuf.slice(0, frameBuf.length - 4)
              frameBuf = frameBuf.slice(frameBuf.length - 4)
              releaseSseBytes()
              oversizedObserver.push(flushPart)
              await writeChunk(flushPart)
            }
            continue
          }

          if (remainingBytes > MAX_SSE_FRAME_BYTES) {
            if (enforcing) {
              // Discard the oversized buffer before aborting so trailing cleanup never flushes unredacted data.
              frameBuf = ''
              releaseSseBytes()
              terminatedByDlp = true
              const truncOutcome = await inspectGatewaySlots({
                store: dlpCtx.store,
                securityStore: dlpCtx.securityStore,
                dlp: dlpCtx.dlp,
                person: dlpCtx.person,
                deviceId: dlpCtx.deviceId,
          ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
                endpoint: dlpCtx.endpoint,
                slots: [],
                preTruncated: true,
              })
              dlpBlocked = true
              dlpErrorCode = truncOutcome.errorCode ?? 'dlp_scan_truncated'
              const notice = {
                jsonrpc: '2.0',
                method: 'notifications/dsmatrix/dlp_blocked',
                params: {
                  code: truncOutcome.errorCode ?? 'dlp_scan_truncated',
                  message: truncOutcome.blockMessage ?? 'MCP SSE event exceeded DLP frame buffer limit; stream terminated fail-closed',
                  ...(truncOutcome.eventId !== undefined ? { eventId: truncOutcome.eventId } : {}),
                },
              }
              await writeChunk('data: ' + JSON.stringify(notice) + '\n\n')
              abort.abort()
              break
            }
            oversizedAuditMode = true
            oversizedObserver = createResponseDlpObserver({
              store: dlpCtx.store,
              securityStore: dlpCtx.securityStore,
              dlp: dlpCtx.dlp,
              person: dlpCtx.person,
              deviceId: dlpCtx.deviceId,
          ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
              endpoint: dlpCtx.endpoint,
            })
            if (frameBuf.length > 4) {
              const flushPart = frameBuf.slice(0, frameBuf.length - 4)
              frameBuf = frameBuf.slice(frameBuf.length - 4)
              syncSseBytes(Buffer.byteLength(frameBuf, 'utf8'))
              oversizedObserver.push(flushPart)
              await writeChunk(flushPart)
            }
          }
        }
        if (!terminatedByDlp) {
          const trailing = decoder.end()
          if (trailing !== '') frameBuf += trailing
          if (oversizedAuditMode && frameBuf !== '') {
            oversizedObserver?.push(frameBuf)
            oversizedObserver?.flush()
            await writeChunk(frameBuf)
            frameBuf = ''
          } else if (frameBuf.trim() !== '') {
            await inspectAndWriteFrame(frameBuf, '\n\n')
            frameBuf = ''
          }
        }
      } catch (_streamErr) {
        cut = true
      } finally {
        frameBuf = ''
        releaseSseBytes()
        oversizedObserver?.flush()
        idle.dispose()
        await iterator.return?.().catch(() => undefined)
        if (terminatedByDlp && !ctx.res.writableEnded) ctx.res.end()
      }
    } else {
      idle.dispose()
    }
    const expectedIds = dlpCtx.expectedIds ?? []
    const completed = seenDone || (expectedIds.length > 0 && expectedIds.every(id => respondedIds.has(id)))
    return {
      tail: '',
      cut,
      type,
      dlpBlocked,
      rpcSummary: { error: dlpBlocked ? dlpErrorCode : rpcError, completed },
    }
  }

  // Pass through responses with no response body (null body or 204 No Content); do not trust Content-Length: 0 headers blindly.
  if (upstream.body === null) {
    idle.dispose()
    await cancelResponseBody(upstream)
    return emptyPassThrough()
  }

  const isExplicitJsonType = mediaType === 'application/json' || mediaType.endsWith('+json')
  const isJsonType = mediaType === '' || isExplicitJsonType
  const isKnownTextType = isExplicitJsonType
    || mediaType.startsWith('text/')
    || mediaType.endsWith('+xml')
    || KNOWN_TEXT_MEDIA_TYPES.has(mediaType)

  // Non-streaming response inspection (JSON, text/*, XML/YAML/NDJSON, and fail-closed bounded scan for unknown Content-Type).
  {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let respReservedBytes = 0
    let exceeded: 'body_limit' | 'budget' | null = null
    let cut = false
    let observer: ReturnType<typeof createResponseDlpObserver> | undefined
    let decoder: StringDecoder | undefined

    const releaseRespBytes = (): void => {
      if (respReservedBytes === 0) return
      dlpCtx.budget.totalBufferedBytes = Math.max(0, dlpCtx.budget.totalBufferedBytes - respReservedBytes)
      respReservedBytes = 0
    }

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

    const writeBufWithBackpressure = async (buf: Buffer): Promise<void> => {
      if (ctx.res.destroyed || ctx.res.writableEnded) return
      if (!ctx.res.write(buf)) {
        idle.arm()
        try { await waitForDrain() } finally { idle.disarm() }
      }
    }

    try {
      if (upstream.body !== null) {
        const iterator = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream<Uint8Array>)[Symbol.asyncIterator]()
        try {
          while (true) {
            idle.arm()
            const next = await iterator.next()
            idle.disarm()
            if (next.done) break
            const chunk = next.value as Uint8Array
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            if (exceeded === null) {
              const nextTotal = totalBytes + buf.length
              const overBody = nextTotal > MAX_BODY_BYTES
              const overBudget = dlpCtx.budget.totalBufferedBytes + buf.length > dlpCtx.budget.maxTotalBufferBytes
              if (!overBody && !overBudget) {
                totalBytes = nextTotal
                respReservedBytes += buf.length
                dlpCtx.budget.totalBufferedBytes += buf.length
                chunks.push(buf)
                continue
              }
              exceeded = overBody ? 'body_limit' : 'budget'
              releaseRespBytes()
              if (enforcing) {
                chunks.length = 0
                abort.abort()
                break
              }
              ctx.res.writeHead(upstream.status, {
                'content-type': type,
                'cache-control': 'no-store',
                ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
              })
              observer = createResponseDlpObserver({
                store: dlpCtx.store,
                securityStore: dlpCtx.securityStore,
                dlp: dlpCtx.dlp,
                person: dlpCtx.person,
                deviceId: dlpCtx.deviceId,
          ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
                endpoint: dlpCtx.endpoint,
              })
              decoder = new StringDecoder('utf8')
              for (const prev of chunks) {
                observer.push(decoder.write(prev))
                await writeBufWithBackpressure(prev)
              }
              chunks.length = 0
              observer.push(decoder.write(buf))
              await writeBufWithBackpressure(buf)
              continue
            }
            if (observer !== undefined && decoder !== undefined) {
              observer.push(decoder.write(buf))
            }
            await writeBufWithBackpressure(buf)
          }
        } catch (_readErr) {
          cut = true
        } finally {
          if (observer !== undefined && decoder !== undefined) {
            observer.push(decoder.end())
            observer.flush()
          }
          idle.dispose()
          await iterator.return?.().catch(() => undefined)
        }
      } else {
        idle.dispose()
      }

      if (exceeded !== null) {
        if (enforcing) {
          if (exceeded === 'budget') {
            const msg = '[服务端网关硬管控] 安全扫描缓冲额度已满，已按强制策略中止转发，请稍后重试。 / [Server Gateway Hard Control] Gateway DLP response buffer budget exceeded; retry shortly.'
            const code = 'dlp_buffer_budget_exceeded'
            const payload = JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32000, message: msg, data: { type: code } },
            })
            ctx.res.writeHead(503, {
              'content-type': 'application/json; charset=utf-8',
              'content-length': String(Buffer.byteLength(payload, 'utf8')),
              'cache-control': 'no-store',
              'retry-after': '2',
              'x-dsmatrix-mcp-refused': code,
              ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
            })
            ctx.res.end(payload)
            return { tail: payload, cut: false, type: 'application/json', dlpBlocked: true, responseHttpStatus: 503, rpcSummary: { error: code, completed: true } }
          }
          const truncOutcome = await inspectGatewaySlots({
            store: dlpCtx.store,
            securityStore: dlpCtx.securityStore,
            dlp: dlpCtx.dlp,
            person: dlpCtx.person,
            deviceId: dlpCtx.deviceId,
            ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
            endpoint: dlpCtx.endpoint,
            slots: [],
            preTruncated: true,
          })
          const msg = truncOutcome.blockMessage ?? 'MCP response exceeded DLP scan limit; blocked fail-closed'
          const code = truncOutcome.errorCode ?? 'dlp_scan_truncated'
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: msg, data: { type: code, ...(truncOutcome.eventId !== undefined ? { eventId: truncOutcome.eventId } : {}) } },
          })
          const truncStatus = truncOutcome.httpStatus ?? 413
          ctx.res.writeHead(truncStatus, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(payload, 'utf8')),
            'cache-control': 'no-store',
            'x-dsmatrix-mcp-refused': code,
            ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
          })
          ctx.res.end(payload)
          return { tail: payload, cut: false, type: 'application/json', dlpBlocked: true, responseHttpStatus: truncStatus, rpcSummary: { error: code, completed: true } }
        }
        return { tail: '', cut, type, dlpBlocked: false }
      }

      if (totalBytes === 0) {
        chunks.length = 0
        releaseRespBytes()
        if (cut && upstream.status >= 200 && upstream.status < 300 && upstream.status !== 202 && upstream.status !== 204 && upstream.status !== 205) {
          const errPayload = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Upstream MCP response stream terminated before any bytes were received', data: { type: 'upstream_stream_error' } } })
          return sendJsonResult(502, errPayload, true, false, 'upstream_stream_error', false)
        }
        return emptyPassThrough({ 'content-length': '0' }, cut)
      }

      const rawBuf = Buffer.concat(chunks, totalBytes)
      const rawBody = rawBuf.toString('utf8')
      chunks.length = 0
      releaseRespBytes()
      let parsedJson: unknown
      let parsedOk = false
      if (isJsonType && !hasUnsupportedEncoding) {
        try {
          parsedJson = JSON.parse(rawBody)
          parsedOk = true
        } catch (_nonJson) {
          parsedOk = false
        }
      }

      if (!parsedOk) {
        let plainBody = rawBody
        const plainOutcome = hasUnsupportedEncoding
          ? { verdict: 'allow' as const, rewroteBody: false }
          : await inspectGatewaySlots({
              store: dlpCtx.store,
              securityStore: dlpCtx.securityStore,
              dlp: dlpCtx.dlp,
              person: dlpCtx.person,
              deviceId: dlpCtx.deviceId,
              ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
              endpoint: dlpCtx.endpoint,
              slots: [{
                get: () => plainBody,
                set: (next) => { plainBody = next },
                isHistorical: false,
                targetType: 'mcp.response.raw',
              }],
            })
        if (plainOutcome.verdict === 'block' || plainOutcome.verdict === 'error_fail_closed') {
          const msg = plainOutcome.blockMessage ?? 'Blocked by organisation DLP policy'
          const code = plainOutcome.errorCode ?? 'dlp_policy_blocked'
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: msg, data: { type: code, ...(plainOutcome.eventId !== undefined ? { eventId: plainOutcome.eventId } : {}) } },
          })
          const status = plainOutcome.verdict === 'error_fail_closed' && plainOutcome.httpStatus !== undefined
            ? plainOutcome.httpStatus
            : 400
          const blockHeaders = {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(payload, 'utf8')),
            'cache-control': 'no-store',
            'x-dsmatrix-mcp-refused': code,
            ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
          }
          return {
            tail: payload.slice(-24_000),
            cut: false,
            type: 'application/json',
            dlpBlocked: true,
            responseHttpStatus: status,
            rpcSummary: { error: code, completed: true },
            sendResponse: () => {
              if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.closed) return
              ctx.res.writeHead(status, blockHeaders)
              ctx.res.end(payload)
            },
          }
        }
        const disguisedBinary = containsBinaryBytes(rawBuf)
        if ((hasUnsupportedEncoding || !isKnownTextType || disguisedBinary) && enforcing) {
          const code = 'dlp_unsupported_content_type'
          const msg = `[服务端网关硬管控] 上游响应媒体类型「${type}」不受安全扫描白名单支持，已按强制策略拦截。 / [Server Gateway Hard Control] Upstream Content-Type "${type}" is not allowed under enforcing DLP policy.`
          const payload = JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: msg, data: { type: code } },
          })
          await dlpCtx.store.audit({
            actorType: 'user',
            actorId: dlpCtx.person.id,
            action: 'gateway.dlp.blocked',
            target: code,
            detail: {
              ruleId: code,
              category: 'dlp',
              action: 'block',
              endpoint: dlpCtx.endpoint,
              contentType: type.slice(0, 120),
              deviceId: dlpCtx.deviceId,
              ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
            },
          }).catch(() => undefined)
          const unsupportedHeaders = {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(payload, 'utf8')),
            'cache-control': 'no-store',
            'x-dsmatrix-mcp-refused': code,
            ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
          }
          return {
            tail: payload.slice(-24_000),
            cut: false,
            type: 'application/json',
            dlpBlocked: true,
            responseHttpStatus: 400,
            rpcSummary: { error: code, completed: true },
            sendResponse: () => {
              if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.closed) return
              ctx.res.writeHead(400, unsupportedHeaders)
              ctx.res.end(payload)
            },
          }
        }
        if (plainOutcome.verdict === 'redact' && plainOutcome.rewroteBody) {
          const redactedHeaders = {
            'content-type': type,
            'content-length': String(Buffer.byteLength(plainBody, 'utf8')),
            'cache-control': 'no-store',
            ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
          }
          return {
            tail: plainBody.slice(-24_000),
            cut,
            type,
            dlpBlocked: false,
            sendResponse: () => {
              if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.closed) return
              ctx.res.writeHead(upstream.status, redactedHeaders)
              ctx.res.end(plainBody)
            },
          }
        }
        const rawHeaders = {
          'content-type': type,
          'content-length': String(rawBuf.byteLength),
          'cache-control': 'no-store',
          ...hasUnsupportedEncoding && { 'content-encoding': rawEncoding },
          ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
        }
        return {
          tail: rawBody.slice(-24_000),
          cut,
          type,
          dlpBlocked: false,
          sendResponse: () => {
            if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.closed) return
            ctx.res.writeHead(upstream.status, rawHeaders)
            ctx.res.end(rawBuf)
          },
        }
      }

      const extracted = extractMcpResponseSlots(parsedJson)
      const outcome = extracted.slots.length > 0 || extracted.depthTruncated
        ? await inspectGatewaySlots({
            store: dlpCtx.store,
            securityStore: dlpCtx.securityStore,
            dlp: dlpCtx.dlp,
            person: dlpCtx.person,
            deviceId: dlpCtx.deviceId,
            ...(dlpCtx.runId !== undefined ? { runId: dlpCtx.runId } : {}),
            endpoint: dlpCtx.endpoint,
            slots: extracted.slots,
            preTruncated: extracted.depthTruncated,
          })
        : { verdict: 'allow' as const, rewroteBody: false }

      if (outcome.verdict === 'block' || outcome.verdict === 'error_fail_closed') {
        const msg = outcome.blockMessage ?? 'Blocked by organisation DLP policy'
        const code = outcome.errorCode ?? 'dlp_policy_blocked'
        const refusal = buildOutboundRefusalPayload(parsedJson, dlpCtx.toolCallIds, msg, code, outcome.eventId)
        const bodyStr = JSON.stringify(refusal)
        const status = outcome.verdict === 'error_fail_closed' && outcome.httpStatus !== undefined
          ? outcome.httpStatus
          : 200
        const jsonBlockHeaders = {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(Buffer.byteLength(bodyStr, 'utf8')),
          'cache-control': 'no-store',
          'x-dsmatrix-mcp-refused': code,
          ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
        }
        return {
          tail: bodyStr.slice(-24_000),
          cut: false,
          type: 'application/json',
          dlpBlocked: true,
          responseHttpStatus: status,
          rpcSummary: { error: code, completed: true },
          sendResponse: () => {
            if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.closed) return
            ctx.res.writeHead(status, jsonBlockHeaders)
            ctx.res.end(bodyStr)
          },
        }
      }

      const outBody = outcome.verdict === 'redact' && outcome.rewroteBody
        ? JSON.stringify(parsedJson)
        : rawBody
      const outHeaders = {
        'content-type': type,
        'content-length': String(Buffer.byteLength(outBody, 'utf8')),
        'cache-control': 'no-store',
        ...sessionId !== null && sessionId !== '' && { 'mcp-session-id': sessionId },
      }
      return {
        tail: outBody.slice(-24_000),
        cut,
        type,
        dlpBlocked: false,
        sendResponse: () => {
          if (ctx.res.headersSent || ctx.res.destroyed || ctx.res.closed) return
          ctx.res.writeHead(upstream.status, outHeaders)
          ctx.res.end(outBody)
        },
      }
    } finally {
      releaseRespBytes()
    }
  }
}

export function installMcpProxy(router: Router, store: Store, config: ServerConfig, fetchImpl: typeof fetch, metering: Metering, market: Market, auth?: Auth, sharedBudget?: SharedGatewayBudget, securityStore?: SecurityStore): void {
  const gateway = config.gateway
  if (gateway.kind !== 'direct') return

  const inFlight = new Map<string, number>()
  const sseInFlight = new Map<string, number>()
  const budget = sharedBudget ?? createSharedGatewayBudget(gateway)
  let totalSseInFlight = 0
  const maxSseTotal = gateway.mcpMaxSseTotal ?? 1000
  const mcpAccessCache = new Map<string, { at: number; storeVersion: number; allowed: boolean }>()
  const MCP_ACCESS_CACHE_TTL_MS = 2_000
  const MAX_MCP_ACCESS_CACHE = 10_000
  let unrecorded = 0

  const recorded = async (entry: McpRequestRecord): Promise<boolean> => {
    try {
      await metering.recordMcp(entry)
      unrecorded = 0
      return true
    } catch (error) {
      unrecorded += 1
      console.error('[mcp-proxy] could not record a call (' + String(unrecorded) + ' in a row)', error)
      return false
    }
  }

  const recordedBatch = async (entries: readonly McpRequestRecord[], onCommitted?: () => void): Promise<boolean> => {
    if (entries.length === 0) return true
    try {
      await metering.recordMcpBatch(entries, onCommitted)
      unrecorded = 0
      return true
    } catch (error) {
      unrecorded += 1
      console.error('[mcp-proxy] could not record calls (' + String(unrecorded) + ' in a row)', error)
      return false
    }
  }

  /** Real-time permission check combining library distribution/subscription with bound profiles. */
  async function personCanUseMcp(person: User, item: LibraryMcp): Promise<boolean> {
    const now = Date.now()
    const storeVersion = store.cacheVersion()
    const cacheKey = person.id + '|' + (person.department_id ?? '') + '|' + item.id + '|' + String(item.version)
    const cached = mcpAccessCache.get(cacheKey)
    if (cached !== undefined && cached.storeVersion === storeVersion && now - cached.at < MCP_ACCESS_CACHE_TTL_MS) {
      return cached.allowed
    }
    let allowed = person.account_kind === 'service'
      ? false
      : item.distribution === 'everyone' || (item.distribution === 'optional' && await market.isSubscribedMcp(person.id, item.id))
    let enabled = item.config.enabled !== false
    for (const layer of await store.profilesFor(person)) {
      if (layer.spec.mcpLibrary?.includes(item.id) === true) {
        allowed = true
        enabled = item.config.enabled !== false
      }
      for (const entry of layer.spec.mcp ?? []) {
        if (entry.name === item.id) {
          allowed = true
          enabled = entry.enabled !== false
        }
      }
    }
    const verdict = allowed && enabled
    if (store.cacheVersion() === storeVersion) {
      if (mcpAccessCache.size >= MAX_MCP_ACCESS_CACHE && !mcpAccessCache.has(cacheKey)) {
        const oldest = mcpAccessCache.keys().next().value
        if (oldest !== undefined) mcpAccessCache.delete(oldest)
      }
      mcpAccessCache.set(cacheKey, { at: now, storeVersion, allowed: verdict })
    }
    return verdict
  }

  async function authorize(ctx: Context, recordRefusal: boolean): Promise<{ person: User; deviceId: string | null; runId?: string; item: LibraryMcp } | undefined> {
    const startedAt = Date.now()
    const from = await authenticateDeviceKeyDetailed(store, ctx, auth)
    if (!from.ok) {
      sendJsonError(ctx.res, 401, from.code, from.message)
      return undefined
    }
    const mcpId = ctx.params['id'] ?? ''
    const item = await market.mcpForProxy(mcpId)
    if (item === undefined) {
      sendJsonError(ctx.res, 404, 'mcp_not_found', 'MCP server "' + mcpId + '" was not found')
      return undefined
    }
    if (item.config.transport !== 'streamable-http' || !item.proxy || item.config.url === undefined) {
      sendJsonError(ctx.res, 403, 'mcp_not_proxied', 'MCP server "' + mcpId + '" is not enabled for gateway proxy')
      return undefined
    }
    const client = clientName(ctx.req.headers['user-agent'])
    if (from.runId !== undefined && (!Array.isArray(from.allowedMcpIds) || !from.allowedMcpIds.includes(mcpId))) {
      await store.audit({
        actorType: 'user',
        actorId: from.person.id,
        action: 'mcp.access.denied',
        target: mcpId,
        detail: { runId: from.runId, method: ctx.method, reason: 'mcp_not_allowed' },
      }).catch(() => undefined)
      if (recordRefusal) {
        await recorded({
          userId: from.person.id, deviceId: from.deviceId, runId: from.runId, departmentId: from.person.department_id,
          startedAt, mcpId, method: ctx.method, client, status: 'refused', httpStatus: 403, error: 'mcp_not_allowed',
          durationMs: Date.now() - startedAt,
        })
      }
      sendJsonError(ctx.res, 403, 'mcp_not_allowed', 'MCP server "' + mcpId + '" is outside this task run allowlist')
      return undefined
    }
    if (item.config.enabled === false) {
      if (recordRefusal) {
        await recorded({
          userId: from.person.id, deviceId: from.deviceId, ...(from.runId !== undefined ? { runId: from.runId } : {}), departmentId: from.person.department_id,
          startedAt, mcpId, method: ctx.method, client, status: 'refused', httpStatus: 403, error: 'mcp_disabled',
          durationMs: Date.now() - startedAt,
        })
      }
      sendJsonError(ctx.res, 403, 'mcp_disabled', 'MCP server "' + mcpId + '" is disabled by your organisation')
      return undefined
    }
    if (!(await personCanUseMcp(from.person, item))) {
      if (recordRefusal) {
        await recorded({
          userId: from.person.id, deviceId: from.deviceId, ...(from.runId !== undefined ? { runId: from.runId } : {}), departmentId: from.person.department_id,
          startedAt, mcpId, method: ctx.method, client, status: 'refused', httpStatus: 403, error: 'mcp_not_allowed',
          durationMs: Date.now() - startedAt,
        })
      }
      sendJsonError(ctx.res, 403, 'mcp_not_allowed', 'MCP server "' + mcpId + '" is not enabled for you by your organisation')
      return undefined
    }
    return { ...from, item }
  }

  async function forwardSimple(ctx: Context, method: 'GET' | 'DELETE'): Promise<void> {
    const auth = await authorize(ctx, false)
    if (auth === undefined) return
    const { person, deviceId, runId, item } = auth
    if (method === 'GET') {
      const running = sseInFlight.get(person.id) ?? 0
      if (running >= gateway.maxConcurrent * 4) {
        sendJsonError(ctx.res, 429, 'too_many_requests', 'Too many concurrent MCP SSE streams', { 'retry-after': '5' })
        return
      }
      if (totalSseInFlight >= maxSseTotal) {
        sendJsonError(ctx.res, 503, 'server_busy', 'The organisation MCP SSE stream budget is full; retry shortly', { 'retry-after': '2' })
        return
      }
      sseInFlight.set(person.id, running + 1)
      totalSseInFlight += 1
    }
    try {
      const needsDept = item.identityHeaders.some(rule => NEEDS_DEPARTMENT_PATH_RE.test(rule.value))
      const departmentPath = needsDept ? await store.departmentPath(person.department_id) : null
      const built = buildUpstreamHeaders(ctx.req, item, method, person, departmentPath)
      if ('missing' in built) {
        sendJsonError(
          ctx.res,
          403,
          'identity_attribute_missing',
          'Missing required user identity attribute (' + built.missing.missingKeys.join(', ') + ') for MCP "' + item.id + '" header "' + built.missing.header + '"',
        )
        return
      }
      const activeDlp = securityStore !== undefined
        ? await securityStore.effectiveGatewayDlp(person)
        : undefined
      if (ctx.res.destroyed || ctx.res.closed) return
      const abort = new AbortController()
      const onClose = (): void => { if (!ctx.res.writableFinished) abort.abort() }
      ctx.res.on('close', onClose)
      if (!ctx.res.writableFinished && (ctx.res.destroyed || ctx.res.closed)) abort.abort()
      const idle = createIdleTimer(abort, gateway.streamIdleTimeoutMs)
      let upstream: Response | undefined
      let upstreamConsumed = false
      try {
        try {
          idle.arm()
          upstream = await safeOutboundFetch(item.config.url as string, { method, headers: built.headers, redirect: 'manual', signal: abort.signal }, outboundGuardOptions(config), fetchImpl)
        } catch (error) {
          if (idle.hasTimedOut()) {
            sendJsonError(ctx.res, 504, 'upstream_timeout', 'The organisation MCP service timed out after ' + String(gateway.streamIdleTimeoutMs) + 'ms')
            return
          }
          if (ctx.res.destroyed || ctx.res.closed) return
          const blocked = isOutboundBlockedError(error)
          sendJsonError(ctx.res, 502, blocked ? 'upstream_blocked' : 'upstream_unreachable', blocked ? 'The organisation MCP service address was blocked by outbound policy' : 'The organisation MCP service is unreachable')
          return
        } finally {
          idle.disarm()
        }
        if (upstream.status >= 300 && upstream.status < 400) {
          sendJsonError(ctx.res, 502, 'upstream_redirect_rejected', 'The organisation MCP service returned an unexpected redirect (HTTP ' + String(upstream.status) + ')')
          return
        }
        upstreamConsumed = true
        if (activeDlp !== undefined && activeDlp.enabled && securityStore !== undefined) {
          const resStream = await handleUpstreamResponseWithDlp(ctx, upstream, abort, idle, {
            store,
            securityStore,
            dlp: activeDlp,
            person,
            deviceId,
            ...(runId !== undefined ? { runId } : {}),
            endpoint: MCP_PROXY_PREFIX + '/' + item.id,
            budget,
          })
          resStream.sendResponse?.()
        } else {
          await streamUpstreamResponse(ctx, upstream, abort, idle)
        }
        if (!ctx.res.writableEnded) ctx.res.end()
      } finally {
        idle.dispose()
        ctx.res.off('close', onClose)
        if (upstream !== undefined && !upstreamConsumed) {
          await cancelResponseBody(upstream)
        }
      }
    } finally {
      if (method === 'GET') {
        totalSseInFlight = Math.max(0, totalSseInFlight - 1)
        const left = (sseInFlight.get(person.id) ?? 1) - 1
        if (left <= 0) sseInFlight.delete(person.id)
        else sseInFlight.set(person.id, left)
      }
    }
  }

  router.get(MCP_PROXY_PREFIX + '/:id', ctx => forwardSimple(ctx, 'GET'))
  router.delete(MCP_PROXY_PREFIX + '/:id', ctx => forwardSimple(ctx, 'DELETE'))

  router.post(MCP_PROXY_PREFIX + '/:id', async (ctx) => {
    const startedAt = Date.now()
    const auth = await authorize(ctx, true)
    if (auth === undefined) return
    const { person, deviceId, runId, item } = auth
    const running = inFlight.get(person.id) ?? 0
    if (running >= gateway.maxConcurrent) {
      sendJsonError(ctx.res, 429, 'too_many_requests', 'You already have ' + String(running) + ' MCP requests running through the organisation gateway; wait for one to finish', { 'retry-after': '5' })
      return
    }
    if (budget.totalInFlight >= budget.maxTotalConcurrent) {
      sendJsonError(ctx.res, 503, 'server_busy', 'The organisation MCP gateway is at capacity; retry shortly', { 'retry-after': '2' })
      return
    }
    const declaredLen = ctx.req.headers['content-length']
    const reservedEstimate = typeof declaredLen === 'string' && /^\d+$/.test(declaredLen.trim())
      ? Math.min(Number(declaredLen.trim()), MAX_BODY_BYTES)
      : 0
    if (budget.totalBufferedBytes + reservedEstimate > budget.maxTotalBufferBytes) {
      sendJsonError(ctx.res, 503, 'server_busy', 'The organisation MCP request buffer budget is full; retry shortly', { 'retry-after': '2' })
      return
    }
    inFlight.set(person.id, running + 1)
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
    class BufferBudgetExceededError extends Error {}
    let releaseMcpQuota: (() => void) | undefined
    try {
      let text: string | undefined
      try {
        text = await readText(ctx.req, MAX_BODY_BYTES, {
          onChunk: (chunkBytes) => {
            receivedBytes += chunkBytes
            if (receivedBytes > reservedBytes && !adjustBytes(receivedBytes)) {
              throw new BufferBudgetExceededError()
            }
          },
        })
      } catch (error) {
        if (error instanceof BufferBudgetExceededError) {
          sendJsonError(ctx.res, 503, 'server_busy', 'The organisation MCP request buffer budget is full; retry shortly', { 'retry-after': '2' })
          return
        }
        throw error
      }
      const actualBytes = Buffer.byteLength(text, 'utf8')
      if (!adjustBytes(actualBytes)) {
        text = undefined
        sendJsonError(ctx.res, 503, 'server_busy', 'The organisation MCP request buffer budget is full; retry shortly', { 'retry-after': '2' })
        return
      }
      const parsed = parseJsonRpc(text)
      if (parsed === 'batch_too_large') {
        text = undefined
        sendJsonError(ctx.res, 400, 'batch_too_large', 'JSON-RPC batch exceeds maximum of ' + String(MAX_JSONRPC_BATCH) + ' items')
        return
      }
      if (parsed === null) {
        text = undefined
        sendJsonError(ctx.res, 400, 'invalid_json', 'Request body must be a valid JSON-RPC 2.0 object or non-empty batch')
        return
      }
      const client = clientName(ctx.req.headers['user-agent'])
      const mcpId = item.id
      const recordCalls = async (status: McpRequestRecord['status'], httpStatus: number, error: string | null): Promise<void> => {
        const durationMs = Date.now() - startedAt
        await recordedBatch(parsed.toolCalls.map(call => ({
          userId: person.id, deviceId, ...(runId !== undefined ? { runId } : {}), departmentId: person.department_id, startedAt,
          mcpId, method: 'tools/call', toolName: call.toolName || null, client,
          status, httpStatus, error, durationMs,
        })), () => { releaseMcpQuota?.() })
      }

      let rewroteByDlp = false
      let activeDlp: EffectiveGatewayDlp | undefined
      if (securityStore !== undefined) {
        activeDlp = await securityStore.effectiveGatewayDlp(person)
        if (activeDlp.enabled) {
          const blockedByMsgIndex = new Map<number, { message: string; eventId?: string }>()
          let failClosedOutcome: { status: number; code: string; message: string } | undefined
          for (let msgIdx = 0; msgIdx < parsed.messages.length; msgIdx += 1) {
            const msg = parsed.messages[msgIdx]
            if (msg === undefined) continue
            const extracted = extractMcpMessageSlots(msg)
            if (extracted.slots.length === 0 && !extracted.depthTruncated) continue
            const dlpOutcome = await inspectGatewaySlots({
              store,
              securityStore,
              dlp: activeDlp,
              person,
              deviceId,
              ...(runId !== undefined ? { runId } : {}),
              endpoint: MCP_PROXY_PREFIX + '/' + mcpId,
              slots: extracted.slots,
              preTruncated: extracted.depthTruncated,
            })
            if (dlpOutcome.verdict === 'error_fail_closed') {
              failClosedOutcome = {
                status: dlpOutcome.httpStatus ?? 503,
                code: dlpOutcome.errorCode ?? 'dlp_engine_unavailable',
                message: dlpOutcome.blockMessage ?? 'Gateway DLP unavailable',
              }
              break
            }
            if (dlpOutcome.verdict === 'block') {
              blockedByMsgIndex.set(msgIdx, {
                message: dlpOutcome.blockMessage ?? 'Blocked by gateway DLP policy',
                ...(dlpOutcome.eventId !== undefined ? { eventId: dlpOutcome.eventId } : {}),
              })
            } else if (dlpOutcome.rewroteBody) {
              rewroteByDlp = true
            }
          }

          if (failClosedOutcome !== undefined) {
            if (parsed.toolCalls.length > 0) await recordCalls('refused', failClosedOutcome.status, failClosedOutcome.code)
            sendJsonError(ctx.res, failClosedOutcome.status, failClosedOutcome.code, failClosedOutcome.message)
            return
          }

          if (blockedByMsgIndex.size > 0) {
            if (parsed.toolCalls.length > 0) await recordCalls('refused', 400, 'dlp_policy_blocked')
            const headers = {
              'content-type': 'application/json; charset=utf-8',
              'x-dsmatrix-mcp-refused': 'dlp_policy_blocked',
            }
            const firstHit = blockedByMsgIndex.values().next().value
            const siblingNotice = firstHit?.eventId !== undefined
              ? `同批请求因命中企业安全策略已整批取消执行（关联事件 ID: ${firstHit.eventId}）。 / Batch cancelled because another item matched gateway DLP policy (Event ID: ${firstHit.eventId}).`
              : '同批请求因命中企业安全策略已整批取消执行。 / Batch cancelled because another item matched gateway DLP policy.'

            const buildBlockedResponse = (msg: Record<string, unknown>, idx: number): Record<string, unknown> | undefined => {
              const rawId = msg['id']
              if (rawId === undefined) return undefined
              const id = typeof rawId === 'string' || typeof rawId === 'number' || rawId === null ? rawId : null
              const method = typeof msg['method'] === 'string' ? msg['method'] : ''
              const hit = blockedByMsgIndex.get(idx)
              const reasonText = hit !== undefined ? hit.message : siblingNotice
              if (method === 'tools/call') {
                return {
                  jsonrpc: '2.0',
                  id,
                  result: { isError: true, content: [{ type: 'text', text: reasonText }] },
                }
              }
              return {
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32000,
                  message: reasonText,
                  data: { type: 'dlp_policy_blocked', ...(hit?.eventId !== undefined ? { eventId: hit.eventId } : {}) },
                },
              }
            }

            if (parsed.isBatch) {
              const responses = parsed.messages
                .map((msg, idx) => buildBlockedResponse(msg, idx))
                .filter((item): item is Record<string, unknown> => item !== undefined)
              ctx.res.writeHead(200, headers)
              ctx.res.end(JSON.stringify(responses))
              return
            }
            const single = parsed.messages[0] !== undefined ? buildBlockedResponse(parsed.messages[0], 0) : undefined
            if (single !== undefined) {
              ctx.res.writeHead(200, headers)
              ctx.res.end(JSON.stringify(single))
              return
            }
            sendJsonError(ctx.res, 400, 'dlp_policy_blocked', firstHit?.message ?? 'Blocked by gateway DLP policy', { 'x-dsmatrix-mcp-refused': 'dlp_policy_blocked' })
            return
          }
        }
      }

      if (parsed.toolCalls.length > 0) {
        if (unrecorded >= UNRECORDED_LIMIT) {
          await recordCalls('refused', 503, 'metering_unavailable')
          sendJsonError(ctx.res, 503, 'metering_unavailable', 'The organisation gateway cannot record MCP usage right now, so it is not forwarding tool calls. Try again shortly.', { 'retry-after': '30' })
          return
        }
        const verdict = await metering.checkMcp(person, mcpId, startedAt, parsed.toolCalls.length)
        if (verdict.kind === 'blocked') {
          const quota = verdict.quota
          const targetLabel = quota.targetId === null ? 'MCP tool calls' : 'MCP "' + item.title + '" (' + mcpId + ')'
          const reset = verdict.reset === null ? '' : '; it resets at ' + new Date(verdict.reset).toISOString()
          const retry = verdict.reset === null ? 300 : Math.max(1, Math.ceil((verdict.reset - Date.now()) / 1000))
          const message = 'Your organisation\'s limit of ' + String(quota.amount) + ' requests ' + (PERIOD_TEXT[quota.period] ?? quota.period)
            + ' for ' + targetLabel + ' is used up' + reset
          await recordCalls('refused', 429, 'quota_exceeded')
          sendToolQuotaRefusal(ctx.res, parsed, message, retry)
          return
        }
        releaseMcpQuota = verdict.release
      }

      const needsDept = item.identityHeaders.some(rule => NEEDS_DEPARTMENT_PATH_RE.test(rule.value))
      const departmentPath = needsDept ? await store.departmentPath(person.department_id) : null
      const built = buildUpstreamHeaders(ctx.req, item, 'POST', person, departmentPath)
      if ('missing' in built) {
        if (parsed.toolCalls.length > 0) await recordCalls('refused', 403, 'identity_attribute_missing')
        sendJsonError(
          ctx.res,
          403,
          'identity_attribute_missing',
          'Missing required user identity attribute (' + built.missing.missingKeys.join(', ') + ') for MCP "' + item.id + '" header "' + built.missing.header + '"',
        )
        return
      }

      if (ctx.res.destroyed || ctx.res.closed) return
      const abort = new AbortController()
      const onClose = (): void => { if (!ctx.res.writableFinished) abort.abort() }
      ctx.res.on('close', onClose)
      if (!ctx.res.writableFinished && (ctx.res.destroyed || ctx.res.closed)) abort.abort()
      const idle = createIdleTimer(abort, gateway.streamIdleTimeoutMs)
      let upstream: Response
      try {
        idle.arm()
        const bodyToSend = rewroteByDlp
          ? JSON.stringify(parsed.isBatch ? parsed.messages : parsed.messages[0])
          : text
        text = undefined
        upstream = await safeOutboundFetch(item.config.url as string, { method: 'POST', headers: built.headers, body: bodyToSend, redirect: 'manual', signal: abort.signal }, outboundGuardOptions(config), fetchImpl)
      } catch (error) {
        releaseBytes()
        ctx.res.off('close', onClose)
        if (idle.hasTimedOut()) {
          idle.dispose()
          if (parsed.toolCalls.length > 0) await recordCalls('error', 504, 'upstream_timeout')
          sendJsonError(ctx.res, 504, 'upstream_timeout', 'The organisation MCP service timed out after ' + String(gateway.streamIdleTimeoutMs) + 'ms')
          return
        }
        idle.dispose()
        if (ctx.res.destroyed || ctx.res.closed) {
          if (parsed.toolCalls.length > 0) {
            await recordCalls('error', 499, 'client_aborted').catch(() => undefined)
          }
          return
        }
        const blocked = isOutboundBlockedError(error)
        const errCode = blocked ? 'upstream_blocked' : 'upstream_unreachable'
        if (parsed.toolCalls.length > 0) await recordCalls('error', 502, errCode)
        sendJsonError(ctx.res, 502, errCode, blocked ? 'The organisation MCP service address was blocked by outbound policy' : 'The organisation MCP service is unreachable')
        return
      } finally {
        releaseBytes()
        idle.disarm()
      }

      if (upstream.status >= 300 && upstream.status < 400) {
        idle.dispose()
        ctx.res.off('close', onClose)
        await cancelResponseBody(upstream)
        if (parsed.toolCalls.length > 0) await recordCalls('error', 502, 'upstream_redirect_rejected')
        sendJsonError(ctx.res, 502, 'upstream_redirect_rejected', 'The organisation MCP service returned an unexpected redirect (HTTP ' + String(upstream.status) + ')')
        return
      }

      const expectedIds = parsed.toolCalls.map(call => call.id).filter((id): id is string | number | null => id !== undefined)
      const toolCallIds = new Set<string | number | null>(expectedIds)
      let streamed: DlpStreamResult
      try {
        if (activeDlp !== undefined && activeDlp.enabled && securityStore !== undefined) {
          streamed = await handleUpstreamResponseWithDlp(ctx, upstream, abort, idle, {
            store,
            securityStore,
            dlp: activeDlp,
            person,
            deviceId,
            ...(runId !== undefined ? { runId } : {}),
            endpoint: MCP_PROXY_PREFIX + '/' + item.id,
            budget,
            toolCallIds,
            expectedIds,
          })
        } else {
          const direct = await streamUpstreamResponse(ctx, upstream, abort, idle)
          streamed = { ...direct, dlpBlocked: false }
        }
      } finally {
        ctx.res.off('close', onClose)
      }
      const { tail, cut, type, dlpBlocked, rpcSummary } = streamed
      if (parsed.toolCalls.length > 0) {
        const rpc = rpcSummary ?? readRpcReply(tail, type, expectedIds)
        const interrupted = cut && !rpc.completed
        const ok = upstream.ok && !interrupted && !dlpBlocked && rpc.error === null
        const error = ok
          ? null
          : dlpBlocked
            ? (rpc.error ?? 'dlp_policy_blocked')
            : idle.hasTimedOut()
              ? 'upstream_timeout'
              : interrupted
                ? 'stream_interrupted'
                : rpc.error ?? 'upstream_' + String(upstream.status)
        let recordStatus: McpRequestRecord['status'] = 'error'
        if (ok) recordStatus = 'ok'
        else if (dlpBlocked) recordStatus = 'refused'
        await recordCalls(recordStatus, streamed.responseHttpStatus ?? upstream.status, error)
      }
      streamed.sendResponse?.()
      if (!ctx.res.writableEnded) ctx.res.end()
    } finally {
      releaseMcpQuota?.()
      releaseBytes()
      budget.totalInFlight = Math.max(0, budget.totalInFlight - 1)
      const left = (inFlight.get(person.id) ?? 1) - 1
      if (left <= 0) inFlight.delete(person.id)
      else inFlight.set(person.id, left)
    }
  })
}
