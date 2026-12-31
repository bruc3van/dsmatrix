/**
 * A deliberately small HTTP layer on `node:http`: a path router, bounded JSON
 * and form bodies, cookies, and security headers on every response.
 * @module @dsmatrix/server/http
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGzip, gzip } from 'node:zlib'

const gzipAsync = promisify(gzip)

export class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly detail: Record<string, unknown> | undefined
  constructor(status: number, code: string, message?: string, detail?: Record<string, unknown>) {
    super(message ?? code)
    this.status = status
    this.code = code
    this.detail = detail
  }
}

export interface Context {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  params: Record<string, string>
  method: string
}

export type Handler = (ctx: Context) => Promise<void> | void

interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler }

export function createRouter() {
  const staticRoutes = new Map<string, Map<string, Handler>>()
  const dynamicRoutes: Route[] = []
  function add(method: string, path: string, handler: Handler): void {
    if (!path.includes(':')) {
      let methods = staticRoutes.get(path)
      if (methods === undefined) {
        methods = new Map()
        staticRoutes.set(path, methods)
      }
      methods.set(method, handler)
      return
    }
    const keys: string[] = []
    const pattern = new RegExp('^' + path.replace(/:(\w+)/g, (_match, key: string) => { keys.push(key); return '([^/]+)' }) + '$')
    dynamicRoutes.push({ method, pattern, keys, handler })
  }
  function match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | 'method' | 'bad_request' | undefined {
    let pathMatched = false
    const staticMethods = staticRoutes.get(pathname)
    if (staticMethods !== undefined) {
      pathMatched = true
      const handler = staticMethods.get(method) ?? (method === 'HEAD' ? staticMethods.get('GET') : undefined)
      if (handler !== undefined) return { handler, params: {} }
    }
    for (const route of dynamicRoutes) {
      const found = route.pattern.exec(pathname)
      if (found === null) continue
      pathMatched = true
      if (route.method !== method && !(route.method === 'GET' && method === 'HEAD')) continue
      const params: Record<string, string> = {}
      try {
        route.keys.forEach((key, index) => { params[key] = decodeURIComponent(found[index + 1] ?? '') })
      } catch {
        return 'bad_request'
      }
      return { handler: route.handler, params }
    }
    return pathMatched ? 'method' : undefined
  }
  return {
    get: (path: string, handler: Handler) => { add('GET', path, handler) },
    post: (path: string, handler: Handler) => { add('POST', path, handler) },
    put: (path: string, handler: Handler) => { add('PUT', path, handler) },
    patch: (path: string, handler: Handler) => { add('PATCH', path, handler) },
    delete: (path: string, handler: Handler) => { add('DELETE', path, handler) },
    match,
  }
}

export type Router = ReturnType<typeof createRouter>

export function securityHeaders(res: ServerResponse, options?: { isHttps?: boolean }): void {
  res.setHeader('x-content-type-options', 'nosniff')
  // Same-origin preserves Origin on HTML form POSTs (no-referrer makes browsers send Origin: null).
  res.setHeader('referrer-policy', 'same-origin')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()')
  res.setHeader('cross-origin-opener-policy', 'same-origin')
  res.setHeader('cross-origin-resource-policy', 'same-origin')
  res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
  if (options?.isHttps === true) {
    res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains')
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function acceptsGzip(req: IncomingMessage): boolean {
  const header = req.headers['accept-encoding']
  if (typeof header !== 'string') return false
  return header.split(',').some((part) => {
    const pieces = part.split(';').map(item => item.trim())
    if (pieces[0] !== 'gzip' && pieces[0] !== '*') return false
    const quality = pieces.slice(1).find(item => item.startsWith('q='))
    return quality === undefined || Number(quality.slice(2)) !== 0
  })
}

export async function sendJsonCompressed(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, minimumBytes = 1024): Promise<void> {
  const text = JSON.stringify(body)
  const size = Buffer.byteLength(text)
  if (size < minimumBytes || !acceptsGzip(req)) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(size), vary: 'accept-encoding' })
    res.end(text)
    return
  }
  if (size >= 64 * 1024) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      vary: 'accept-encoding',
    })
    try {
      await pipeline(Readable.from([text]), createGzip(), res)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (res.destroyed || res.closed || code === 'ERR_STREAM_PREMATURE_CLOSE') return
      throw error
    }
    return
  }
  const compressed = await gzipAsync(Buffer.from(text, 'utf8'))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-encoding': 'gzip',
    'content-length': String(compressed.length),
    vary: 'accept-encoding',
  })
  res.end(compressed)
}

export function sendHtml(
  res: ServerResponse,
  status: number,
  html: string,
  options?: { allowLoopbackFormRedirect?: boolean },
): void {
  const formAction = options?.allowLoopbackFormRedirect === true
    ? "form-action 'self' http://127.0.0.1:*"
    : "form-action 'self'"
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; style-src 'self'; img-src 'self' data:; ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
  })
  res.end(html)
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location })
  res.end()
}

export interface ReadBodyOptions {
  onChunk?: (chunkBytes: number) => void
}

async function readBody(req: IncomingMessage, limit: number, options?: ReadBodyOptions): Promise<string> {
  const declared = req.headers['content-length']
  if (typeof declared === 'string' && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > limit) {
    throw new HttpError(413, 'body_too_large')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limit) {
      req.pause()
      throw new HttpError(413, 'body_too_large')
    }
    if (options?.onChunk !== undefined) {
      try {
        options.onChunk(buf.length)
      } catch (error) {
        req.pause()
        throw error
      }
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

export async function readJson(req: IncomingMessage, limit = 1_000_000): Promise<unknown> {
  const text = await readBody(req, limit)
  if (text === '') return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new HttpError(400, 'invalid_json')
  }
}

export async function readJsonObject(req: IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  const value = await readJson(req, limit)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'invalid_json')
  }
  return value as Record<string, unknown>
}

export async function readForm(req: IncomingMessage, limit = 64_000): Promise<URLSearchParams> {
  return new URLSearchParams(await readBody(req, limit))
}

export async function readText(req: IncomingMessage, limit = 5_000_000, options?: ReadBodyOptions): Promise<string> {
  return readBody(req, limit, options)
}

export async function readBuffer(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = req.headers['content-length']
  if (typeof declared === 'string' && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > limit) {
    throw new HttpError(413, 'body_too_large')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > limit) {
      req.pause()
      throw new HttpError(413, 'body_too_large')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, size)
}

export interface MultipartData {
  fields: Record<string, string>
  files: Record<string, { filename: string; data: Buffer }>
}

export async function readMultipart(req: IncomingMessage, limit: number): Promise<MultipartData> {
  const contentType = req.headers['content-type'] ?? ''
  const boundaryMatch = /\bboundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2]
  if (boundary === undefined || boundary === '') throw new HttpError(400, 'invalid_multipart')
  const raw = await readBuffer(req, limit)
  const delimiter = Buffer.from('--' + boundary)
  const fields: Record<string, string> = {}
  const files: Record<string, { filename: string; data: Buffer }> = {}
  let pos = raw.indexOf(delimiter)
  if (pos < 0) throw new HttpError(400, 'invalid_multipart')
  while (pos >= 0) {
    pos += delimiter.length
    if (raw.subarray(pos, pos + 2).equals(Buffer.from('--'))) break
    if (raw.subarray(pos, pos + 2).equals(Buffer.from('\r\n'))) pos += 2
    else if (raw[pos] === 0x0a) pos += 1
    const next = raw.indexOf(delimiter, pos)
    if (next < 0) throw new HttpError(400, 'invalid_multipart')
    const partEnd = raw.subarray(next - 2, next).equals(Buffer.from('\r\n'))
      ? next - 2
      : raw[next - 1] === 0x0a
        ? next - 1
        : next
    const headerSep = raw.indexOf('\r\n\r\n', pos)
    if (headerSep < 0 || headerSep > partEnd) throw new HttpError(400, 'invalid_multipart')
    const headerText = raw.subarray(pos, headerSep).toString('utf8')
    const body = raw.subarray(headerSep + 4, partEnd)
    const dispMatch = /content-disposition:\s*form-data\b[^\r\n]*;\s*name="([^"]+)"/i.exec(headerText)
    if (dispMatch?.[1] !== undefined) {
      const name = dispMatch[1]
      const fileMatch = /;\s*filename="([^"]*)"/i.exec(headerText)
      if (fileMatch !== null) {
        files[name] = { filename: fileMatch[1] ?? '', data: body }
      } else {
        fields[name] = body.toString('utf8')
      }
    }
    pos = next
  }
  return { fields, files }
}

export async function cancelResponseBody(res: Response | undefined): Promise<void> {
  if (res === undefined || res.body === null) return
  try {
    await res.body.cancel()
  } catch {
    // Ignore already-closed or errored streams during cleanup.
  }
}

export async function readBoundedText(res: Response, maxBytes: number, what: string): Promise<string> {
  const rawLen = res.headers.get('content-length')
  if (rawLen !== null) {
    const parsed = Number(rawLen)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await cancelResponseBody(res)
      throw new Error(what + ' response exceeded ' + String(maxBytes) + ' bytes')
    }
  }
  if (res.body === null) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(what + ' response exceeded ' + String(maxBytes) + ' bytes')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const key = part.slice(0, index).trim()
    const rawValue = part.slice(index + 1).trim()
    try {
      out[key] = decodeURIComponent(rawValue)
    } catch {
      out[key] = rawValue
    }
  }
  return out
}

export function setCookie(
  res: ServerResponse,
  name: string,
  value: string,
  options: { maxAge?: number; secure: boolean; path?: string; sameSite?: 'Lax' | 'Strict' },
): void {
  const parts = [name + '=' + encodeURIComponent(value), 'Path=' + (options.path ?? '/'), 'HttpOnly', 'SameSite=' + (options.sameSite ?? 'Lax')]
  if (options.secure) parts.push('Secure')
  if (options.maxAge !== undefined) parts.push('Max-Age=' + String(options.maxAge))
  res.appendHeader('set-cookie', parts.join('; '))
}

export function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  return header?.startsWith('Bearer ') === true ? header.slice(7).trim() : undefined
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char)
}

export type ParsedRange =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'invalid' }

/** Parse a single-segment HTTP Range header; multi-segment ranges fall back to full 200 OK. */
export function parseSingleRange(header: string | undefined, totalBytes: number): ParsedRange {
  if (header === undefined || header.trim() === '') return { kind: 'full' }
  const trimmed = header.trim()
  if (!trimmed.toLowerCase().startsWith('bytes=')) return { kind: 'full' }
  const spec = trimmed.slice(6).trim()
  if (spec.includes(',')) return { kind: 'full' }
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (match === null) return { kind: 'invalid' }
  const startRaw = match[1] ?? ''
  const endRaw = match[2] ?? ''
  if (startRaw === '' && endRaw === '') return { kind: 'invalid' }
  if (totalBytes <= 0) return { kind: 'invalid' }
  if (startRaw === '') {
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' }
    const start = Math.max(0, totalBytes - suffix)
    return { kind: 'partial', start, end: totalBytes - 1 }
  }
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) return { kind: 'invalid' }
  if (endRaw === '') return { kind: 'partial', start, end: totalBytes - 1 }
  const end = Number(endRaw)
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'invalid' }
  return { kind: 'partial', start, end: Math.min(end, totalBytes - 1) }
}
