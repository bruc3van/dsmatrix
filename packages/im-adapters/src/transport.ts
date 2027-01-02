/**
 * Proxy- and custom-CA-aware HTTP & RFC 6455 WebSocket transport helpers
 * using Node built-in modules only (zero third-party runtime dependencies).
 * Honors `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, and `NODE_EXTRA_CA_CERTS`.
 * @module @dsmatrix/im-adapters/transport
 */

import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { createSafeDnsLookup, isImEndpointHostAllowlisted } from './endpoint-guard.ts'

const MAX_HTTP_BODY_BYTES = 8 * 1024 * 1024
const MAX_WS_FRAME_BYTES = 8 * 1024 * 1024

function stripIpv6Brackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/gu, '')
}

function toBodyBuffer(body: string | Buffer | Uint8Array | undefined): Buffer | undefined {
  if (body === undefined) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (Buffer.isBuffer(body)) return body
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
}

let cachedExtraCa: { path: string; pem: string } | undefined

function loadExtraCaPem(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const caPath = env['NODE_EXTRA_CA_CERTS']?.trim() || env['DSMATRIX_TLS_CA_FILE']?.trim()
  if (caPath === undefined || caPath === '') return undefined
  if (cachedExtraCa?.path === caPath) return cachedExtraCa.pem
  try {
    const pem = readFileSync(caPath, 'utf8')
    cachedExtraCa = { path: caPath, pem }
    return pem
  } catch (_missingCaFile) {
    // Missing CA file falls back to system trust store.
    return undefined
  }
}

function shouldBypassProxy(hostname: string, noProxyRaw: string | undefined): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'))) {
    return true
  }
  if (noProxyRaw === undefined || noProxyRaw.trim() === '') return false
  for (const raw of noProxyRaw.split(',')) {
    const entry = raw.trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    const normalized = entry.startsWith('.') ? entry.slice(1) : entry
    if (host === normalized || host.endsWith('.' + normalized)) return true
  }
  return false
}

export function resolveProxyForUrl(target: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  if (shouldBypassProxy(target.hostname, env['NO_PROXY'] ?? env['no_proxy'])) return undefined
  const isSecure = target.protocol === 'https:' || target.protocol === 'wss:'
  const raw = isSecure
    ? (env['HTTPS_PROXY'] ?? env['https_proxy'] ?? env['HTTP_PROXY'] ?? env['http_proxy'])
    : (env['HTTP_PROXY'] ?? env['http_proxy'])
  if (raw === undefined || raw.trim() === '') return undefined
  try {
    return new URL(raw.trim())
  } catch (_invalidProxyUrl) {
    // Ignore malformed proxy URL rather than crashing startup.
    return undefined
  }
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function openConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise((resolveSock, rejectSock) => {
    if (signal?.aborted === true) {
      rejectSock(new Error('request_aborted'))
      return
    }
    let settled = false
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    const finishResolve = (sock: net.Socket): void => {
      if (settled) {
        sock.destroy()
        return
      }
      settled = true
      cleanup()
      resolveSock(sock)
    }
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      rejectSock(err)
    }

    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
    const headers: Record<string, string> = {
      host: `${targetHost}:${String(targetPort)}`,
    }
    if (proxyUrl.username !== '' || proxyUrl.password !== '') {
      const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      headers['proxy-authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`
    }
    const requester = proxyUrl.protocol === 'https:' ? https.request : http.request
    const proxyCleanHost = stripIpv6Brackets(proxyUrl.hostname)
    const req = requester({
      hostname: proxyCleanHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${String(targetPort)}`,
      headers,
      timeout: timeoutMs,
      ...(proxyUrl.protocol === 'https:' && net.isIP(proxyCleanHost) === 0 ? { servername: proxyCleanHost } : {}),
      ...(proxyUrl.protocol === 'https:' && loadExtraCaPem() !== undefined
        ? { ca: [...tls.rootCertificates, loadExtraCaPem() as string] }
        : {}),
    })
    req.once('error', (err) => finishReject(err))
    const onAbort = (): void => {
      req.destroy(new Error('request_aborted'))
      finishReject(new Error('request_aborted'))
    }
    if (isSignalAborted(signal)) {
      req.destroy(new Error('request_aborted'))
      finishReject(new Error('request_aborted'))
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.once('connect', (res, socket) => {
      if (settled || signal?.aborted === true) {
        socket.destroy()
        finishReject(new Error('request_aborted'))
        return
      }
      if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
        finishResolve(socket)
      } else {
        socket.destroy()
        finishReject(new Error(`proxy_connect_failed:${String(res.statusCode ?? 0)}`))
      }
    })
    req.once('timeout', () => {
      req.destroy(new Error('proxy_connect_timeout'))
    })
    req.end()
  })
}

export interface AdapterHttpResponse {
  readonly status: number
  readonly ok: boolean
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: string
  json(): Record<string, unknown>
}

export interface AdapterHttpBinaryResponse {
  readonly status: number
  readonly ok: boolean
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: Buffer
  json(): Record<string, unknown>
}

export interface AdapterHttpRequestOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer | Uint8Array
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
}

function preflightProxyTargetHost(target: URL, signal?: AbortSignal): Promise<string | undefined> {
  if (isImEndpointHostAllowlisted(target)) return Promise.resolve(undefined)
  const cleanHost = stripIpv6Brackets(target.hostname)
  const safeLookup = createSafeDnsLookup(target)
  return new Promise((resolveHost, rejectHost) => {
    if (signal?.aborted === true) {
      rejectHost(new Error('request_aborted'))
      return
    }
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      rejectHost(new Error('request_aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    safeLookup(cleanHost, { all: true }, (err, addresses) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (err !== null) {
        rejectHost(err)
        return
      }
      const first = Array.isArray(addresses) ? addresses[0]?.address : (typeof addresses === 'string' ? addresses : undefined)
      resolveHost(first)
    })
  })
}

async function adapterHttpRequestRaw(
  urlStr: string,
  options: AdapterHttpRequestOptions = {},
): Promise<AdapterHttpBinaryResponse> {
  if (options.signal?.aborted === true) {
    throw new Error('request_aborted')
  }
  const target = new URL(urlStr)
  const isHttps = target.protocol === 'https:'
  const port = Number(target.port) || (isHttps ? 443 : 80)
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxBytes = options.maxBytes ?? MAX_HTTP_BODY_BYTES
  const proxyUrl = resolveProxyForUrl(target)
  const extraCa = isHttps ? loadExtraCaPem() : undefined
  const cleanHost = stripIpv6Brackets(target.hostname)

  let tunnelSocket: net.Socket | undefined
  let resolvedProxyIp: string | undefined
  if (proxyUrl !== undefined) {
    resolvedProxyIp = await preflightProxyTargetHost(target, options.signal)
  }
  if (proxyUrl !== undefined && isHttps) {
    const connectHost = resolvedProxyIp !== undefined
      ? (net.isIPv6(resolvedProxyIp) ? `[${resolvedProxyIp}]` : resolvedProxyIp)
      : target.hostname
    tunnelSocket = await openConnectTunnel(proxyUrl, connectHost, port, timeoutMs, options.signal)
    if (isSignalAborted(options.signal)) {
      tunnelSocket.destroy()
      throw new Error('request_aborted')
    }
  }

  return new Promise((resolveRes, rejectRes) => {
    let settled = false
    let totalTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (err?: Error, res?: AdapterHttpBinaryResponse): void => {
      if (settled) return
      settled = true
      if (totalTimer !== undefined) {
        clearTimeout(totalTimer)
        totalTimer = undefined
      }
      options.signal?.removeEventListener('abort', onAbort)
      if (err !== undefined) {
        tunnelSocket?.destroy()
        rejectRes(err)
      } else {
        resolveRes(res as AdapterHttpBinaryResponse)
      }
    }

    const reqHeaders: Record<string, string> = { ...(options.headers ?? {}) }
    const bodyBuf = toBodyBuffer(options.body)
    if (bodyBuf !== undefined) {
      reqHeaders['content-length'] = String(bodyBuf.byteLength)
    }
    const useHttpProxy = proxyUrl !== undefined && !isHttps
    const pinnedHttpProxyPath = useHttpProxy && resolvedProxyIp !== undefined
      ? `http://${net.isIPv6(resolvedProxyIp) ? `[${resolvedProxyIp}]` : resolvedProxyIp}${target.port !== '' ? `:${target.port}` : ''}${target.pathname}${target.search}`
      : target.href
    const requester = isHttps ? https.request : http.request
    const reqOpts: http.RequestOptions & https.RequestOptions = useHttpProxy
      ? {
          hostname: stripIpv6Brackets(proxyUrl.hostname),
          port: Number(proxyUrl.port) || 80,
          method: options.method ?? 'GET',
          path: pinnedHttpProxyPath,
          headers: {
            ...reqHeaders,
            host: target.host,
            ...(proxyUrl.username !== '' || proxyUrl.password !== ''
              ? {
                  'proxy-authorization': `Basic ${Buffer.from(
                    `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
                    'utf8',
                  ).toString('base64')}`,
                }
              : {}),
          },
          timeout: timeoutMs,
        }
      : {
          hostname: cleanHost,
          port,
          method: options.method ?? 'GET',
          path: target.pathname + target.search,
          headers: reqHeaders,
          timeout: timeoutMs,
          ...(isHttps && extraCa !== undefined ? { ca: [...tls.rootCertificates, extraCa] } : {}),
          ...(tunnelSocket !== undefined
            ? {
                createConnection: () => tls.connect({
                  socket: tunnelSocket as net.Socket,
                  ...(net.isIP(cleanHost) === 0 ? { servername: cleanHost } : {}),
                  ...(extraCa !== undefined ? { ca: [...tls.rootCertificates, extraCa] } : {}),
                }),
              }
            : {
                lookup: createSafeDnsLookup(target),
                ...(isHttps && net.isIP(cleanHost) === 0 ? { servername: cleanHost } : {}),
              }),
        }

    const req = requester(reqOpts, (res) => {
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.byteLength
        if (total > maxBytes) {
          req.destroy(new Error('response_too_large'))
          return
        }
        chunks.push(chunk)
      })
      res.once('error', (err) => finish(err))
      res.once('end', () => {
        const body = Buffer.concat(chunks)
        const status = res.statusCode ?? 0
        finish(undefined, {
          status,
          ok: status >= 200 && status < 300,
          headers: res.headers,
          body,
          json() {
            const text = body.toString('utf8')
            if (text.trim() === '') return {}
            const parsed: unknown = JSON.parse(text)
            return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              ? parsed as Record<string, unknown>
              : {}
          },
        })
      })
    })
    req.once('error', (err) => finish(err))
    req.once('timeout', () => {
      req.destroy(new Error('request_timeout'))
    })
    const onAbort = (): void => {
      req.destroy(new Error('request_aborted'))
    }
    if (options.signal?.aborted === true) {
      req.destroy(new Error('request_aborted'))
      tunnelSocket?.destroy()
      finish(new Error('request_aborted'))
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // Enforce an overall request deadline to guard against slow trickle responses.
    totalTimer = setTimeout(() => {
      req.destroy(new Error('request_timeout'))
    }, timeoutMs)
    totalTimer.unref?.()
    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}

export async function adapterHttpRequest(
  urlStr: string,
  options: AdapterHttpRequestOptions = {},
): Promise<AdapterHttpResponse> {
  const res = await adapterHttpRequestRaw(urlStr, {
    ...options,
    maxBytes: options.maxBytes ?? MAX_HTTP_BODY_BYTES,
  })
  const text = res.body.toString('utf8')
  return {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    body: text,
    json: () => res.json(),
  }
}

export async function adapterHttpRequestBuffer(
  urlStr: string,
  options: AdapterHttpRequestOptions = {},
): Promise<AdapterHttpBinaryResponse> {
  return adapterHttpRequestRaw(urlStr, {
    ...options,
    maxBytes: options.maxBytes ?? 10 * 1024 * 1024,
  })
}

const SAFE_MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/iu

function sanitizeHeaderParam(raw: string): string {
  // Strip ASCII control characters, quotes, backslashes, and semicolons to prevent parameter injection.
  let out = ''
  for (const ch of raw) {
    const code = ch.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f || ch === '"' || ch === '\\' || ch === ';') {
      out += '_'
    } else {
      out += ch
    }
  }
  return out.trim()
}

function sanitizeMultipartContentType(raw: string): string {
  const firstPart = raw.split(';')[0] ?? ''
  let primary = ''
  for (const ch of firstPart) {
    const code = ch.charCodeAt(0)
    if (code > 0x1f && code !== 0x7f) primary += ch
  }
  const trimmed = primary.trim()
  if (SAFE_MIME_TYPE_RE.test(trimmed)) return trimmed
  return 'application/octet-stream'
}

export function buildMultipartFormData(
  fields: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  files: ReadonlyArray<{ readonly name: string; readonly fileName: string; readonly contentType: string; readonly data: Buffer }>,
): { readonly contentType: string; readonly body: Buffer } {
  const boundary = `----dsmatrixIm${randomBytes(12).toString('hex')}`
  const chunks: Buffer[] = []
  for (const field of fields) {
    const safeName = sanitizeHeaderParam(field.name)
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${field.value}\r\n`,
        'utf8',
      ),
    )
  }
  for (const file of files) {
    const safeName = sanitizeHeaderParam(file.name)
    const safeFileName = sanitizeHeaderParam(file.fileName) || 'attachment'
    const safeContentType = sanitizeMultipartContentType(file.contentType)
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${safeFileName}"\r\nContent-Type: ${safeContentType}\r\n\r\n`,
        'utf8',
      ),
    )
    chunks.push(file.data)
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  }
}

export interface AdapterWebSocket {
  sendText(text: string): void
  sendBinary(data: Uint8Array): void
  sendPing(): void
  close(code?: number, reason?: string): void
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const maskKey = randomBytes(4)
  const len = payload.byteLength
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2 + 4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | len
    maskKey.copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.alloc(4 + 4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    maskKey.copy(header, 4)
  } else {
    header = Buffer.alloc(10 + 4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    maskKey.copy(header, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) {
    masked[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0)
  }
  return Buffer.concat([header, masked])
}

/**
 * Minimal RFC 6455 WebSocket client supporting `ws://`, `wss://`, custom CA
 * certificates, `HTTP CONNECT` proxies, text messages, ping/pong, and close frames.
 */
export async function connectAdapterWebSocket(
  urlStr: string,
  handlers: {
    onText(text: string): void
    onBinary?(data: Buffer): void
    onPong?(): void
    onClose(code: number, reason: string): void
    onError(err: Error): void
  },
  options: { timeoutMs?: number; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<AdapterWebSocket> {
  if (options.signal?.aborted === true) {
    throw new Error('ws_aborted')
  }
  const target = new URL(urlStr)
  const isSecure = target.protocol === 'wss:'
  const port = Number(target.port) || (isSecure ? 443 : 80)
  const timeoutMs = options.timeoutMs ?? 15_000
  const proxyUrl = resolveProxyForUrl(target)
  const extraCa = isSecure ? loadExtraCaPem() : undefined
  const cleanHost = stripIpv6Brackets(target.hostname)

  let resolvedProxyIp: string | undefined
  if (proxyUrl !== undefined) {
    resolvedProxyIp = await preflightProxyTargetHost(target, options.signal)
  }
  const connectHost = resolvedProxyIp !== undefined
    ? (net.isIPv6(resolvedProxyIp) ? `[${resolvedProxyIp}]` : resolvedProxyIp)
    : target.hostname
  const baseSocket: net.Socket = proxyUrl !== undefined
    ? await openConnectTunnel(proxyUrl, connectHost, port, timeoutMs, options.signal)
    : await new Promise<net.Socket>((resolveSock, rejectSock) => {
        if (options.signal?.aborted === true) {
          rejectSock(new Error('ws_aborted'))
          return
        }
        let settled = false
        const sock = net.connect({
          host: cleanHost,
          port,
          lookup: createSafeDnsLookup(target),
        })
        const cleanup = (): void => {
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbortConnect)
        }
        const onAbortConnect = (): void => {
          if (settled) return
          settled = true
          cleanup()
          sock.destroy(new Error('ws_aborted'))
          rejectSock(new Error('ws_aborted'))
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          sock.destroy(new Error('ws_connect_timeout'))
          rejectSock(new Error('ws_connect_timeout'))
        }, timeoutMs)
        timer.unref?.()
        sock.once('error', (err) => {
          if (settled) return
          settled = true
          cleanup()
          rejectSock(err)
        })
        sock.once('connect', () => {
          if (settled) return
          settled = true
          cleanup()
          if (options.signal?.aborted === true) {
            sock.destroy(new Error('ws_aborted'))
            rejectSock(new Error('ws_aborted'))
            return
          }
          resolveSock(sock)
        })
        options.signal?.addEventListener('abort', onAbortConnect, { once: true })
      })

  if (isSignalAborted(options.signal)) {
    baseSocket.destroy()
    throw new Error('ws_aborted')
  }

  const socket: net.Socket = isSecure
    ? await new Promise<tls.TLSSocket>((resolveTls, rejectTls) => {
        if (isSignalAborted(options.signal)) {
          baseSocket.destroy()
          rejectTls(new Error('ws_aborted'))
          return
        }
        let settled = false
        const tlsSock = tls.connect({
          socket: baseSocket,
          ...(net.isIP(cleanHost) === 0 ? { servername: cleanHost } : {}),
          ...(extraCa !== undefined ? { ca: [...tls.rootCertificates, extraCa] } : {}),
        })
        const cleanup = (): void => {
          clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbortTls)
        }
        const onAbortTls = (): void => {
          if (settled) return
          settled = true
          cleanup()
          tlsSock.destroy(new Error('ws_aborted'))
          rejectTls(new Error('ws_aborted'))
        }
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          tlsSock.destroy(new Error('ws_tls_timeout'))
          rejectTls(new Error('ws_tls_timeout'))
        }, timeoutMs)
        timer.unref?.()
        tlsSock.once('error', (err) => {
          if (settled) return
          settled = true
          cleanup()
          rejectTls(err)
        })
        tlsSock.once('secureConnect', () => {
          if (settled) return
          settled = true
          cleanup()
          if (options.signal?.aborted === true) {
            tlsSock.destroy(new Error('ws_aborted'))
            rejectTls(new Error('ws_aborted'))
            return
          }
          resolveTls(tlsSock)
        })
        options.signal?.addEventListener('abort', onAbortTls, { once: true })
      })
    : baseSocket

  const key = randomBytes(16).toString('base64')
  const expectedAccept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11', 'utf8').digest('base64')
  const headerLines = [
    `GET ${target.pathname + target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
  ]
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    headerLines.push(`${k}: ${v}`)
  }
  const handshakeReq = headerLines.join('\r\n') + '\r\n\r\n'

  let closed = false
  let handshakeDone = false
  let buffer: Buffer = Buffer.alloc(0)
  let fragOpcode: number | null = null
  let fragChunks: Buffer[] = []
  let fragTotalBytes = 0

  const emitClose = (code: number, reason: string): void => {
    if (closed) return
    closed = true
    options.signal?.removeEventListener('abort', onAbort)
    handlers.onClose(code, reason)
  }

  const onAbort = (): void => {
    if (closed) return
    try {
      socket.write(encodeClientFrame(0x8, Buffer.alloc(0)))
    } catch (_writeErr) {
      // Socket already closed before abort close frame.
    }
    socket.destroy()
    emitClose(1000, 'aborted')
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const parseFrames = (): void => {
    while (buffer.byteLength >= 2) {
      const b0 = buffer[0] ?? 0
      const b1 = buffer[1] ?? 0
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (buffer.byteLength < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.byteLength < 10) return
        const bigLen = buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          socket.destroy(new Error('ws_frame_too_large'))
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) {
        socket.destroy(new Error('ws_frame_too_large'))
        return
      }
      if ((opcode & 0x08) !== 0 && (!fin || payloadLen > 125)) {
        socket.destroy(new Error('ws_invalid_control_frame'))
        return
      }
      const maskLen = masked ? 4 : 0
      if (buffer.byteLength < offset + maskLen + payloadLen) return
      const maskBytes = masked ? buffer.subarray(offset, offset + 4) : undefined
      offset += maskLen
      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen))
      buffer = buffer.subarray(offset + payloadLen)
      if (maskBytes !== undefined) {
        for (let i = 0; i < payload.byteLength; i += 1) {
          payload[i] = (payload[i] ?? 0) ^ (maskBytes[i & 3] ?? 0)
        }
      }

      if (opcode === 0x9) {
        if (!closed && !socket.destroyed) socket.write(encodeClientFrame(0xa, payload))
        continue
      }
      if (opcode === 0xa) {
        handlers.onPong?.()
        continue
      }
      if (opcode === 0x8) {
        const code = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1000
        const reason = payload.byteLength > 2 ? payload.subarray(2).toString('utf8') : ''
        socket.end()
        emitClose(code, reason)
        return
      }
      if (opcode === 0x0) {
        if (fragOpcode === null) continue
        fragTotalBytes += payload.byteLength
        if (fragTotalBytes > MAX_WS_FRAME_BYTES) {
          socket.destroy(new Error('ws_frame_too_large'))
          return
        }
        fragChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(fragChunks)
          const doneOpcode = fragOpcode
          fragOpcode = null
          fragChunks = []
          fragTotalBytes = 0
          if (doneOpcode === 0x1) handlers.onText(full.toString('utf8'))
          else if (doneOpcode === 0x2) handlers.onBinary?.(full)
        }
      } else if (!fin) {
        fragOpcode = opcode
        fragChunks = [payload]
        fragTotalBytes = payload.byteLength
      } else if (opcode === 0x1) {
        handlers.onText(payload.toString('utf8'))
      } else if (opcode === 0x2) {
        handlers.onBinary?.(payload)
      }
    }
  }

  try {
    await new Promise<void>((resolveHandshake, rejectHandshake) => {
      if (options.signal?.aborted === true) {
        socket.destroy()
        rejectHandshake(new Error('ws_aborted'))
        return
      }
      const onAbortHandshake = (): void => {
        cleanupHandshake()
        socket.destroy()
        rejectHandshake(new Error('ws_aborted'))
      }
      const cleanupHandshake = (): void => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbortHandshake)
      }
      const timer = setTimeout(() => {
        cleanupHandshake()
        socket.destroy()
        rejectHandshake(new Error('ws_handshake_timeout'))
      }, timeoutMs)
      timer.unref?.()
      options.signal?.addEventListener('abort', onAbortHandshake, { once: true })

      const onData = (chunk: Buffer): void => {
        buffer = Buffer.concat([buffer, chunk])
        if (handshakeDone) {
          parseFrames()
          return
        }
        const sep = buffer.indexOf('\r\n\r\n')
        if (sep < 0) {
          if (buffer.byteLength > 16 * 1024) {
            cleanupHandshake()
            socket.destroy()
            rejectHandshake(new Error('ws_handshake_too_large'))
          }
          return
        }
        const head = buffer.subarray(0, sep).toString('utf8')
        buffer = buffer.subarray(sep + 4)
        const statusLine = head.split('\r\n')[0] ?? ''
        if (!/^HTTP\/1\.[01] 101\b/u.test(statusLine)) {
          cleanupHandshake()
          socket.destroy()
          rejectHandshake(new Error(`ws_handshake_rejected:${statusLine.slice(0, 80)}`))
          return
        }
        const acceptMatch = /^sec-websocket-accept:\s*(\S+)/imu.exec(head)
        if (acceptMatch?.[1] !== expectedAccept) {
          cleanupHandshake()
          socket.destroy()
          rejectHandshake(new Error('ws_handshake_invalid_accept'))
          return
        }
        cleanupHandshake()
        handshakeDone = true
        resolveHandshake()
      }

      socket.on('data', onData)
      socket.on('error', (err) => {
        cleanupHandshake()
        if (!handshakeDone) rejectHandshake(err)
        else handlers.onError(err)
      })
      socket.on('close', () => {
        cleanupHandshake()
        if (!handshakeDone) rejectHandshake(new Error('ws_closed_during_handshake'))
        else emitClose(1006, 'closed')
      })
      socket.write(handshakeReq, 'utf8')
    })
  } catch (err) {
    options.signal?.removeEventListener('abort', onAbort)
    throw err
  }

  // Defer coalesced post-101 frames past the caller's await continuation so the returned handle is assigned first.
  if (!closed && buffer.byteLength > 0) {
    queueMicrotask(() => {
      queueMicrotask(() => {
        if (!closed) parseFrames()
      })
    })
  }

  return {
    sendText(text: string): void {
      if (closed || socket.destroyed) return
      socket.write(encodeClientFrame(0x1, Buffer.from(text, 'utf8')))
    },
    sendBinary(data: Uint8Array): void {
      if (closed || socket.destroyed) return
      const payload = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      socket.write(encodeClientFrame(0x2, payload))
    },
    sendPing(): void {
      if (closed || socket.destroyed) return
      socket.write(encodeClientFrame(0x9, Buffer.alloc(0)))
    },
    close(code = 1000, reason = ''): void {
      if (closed) return
      if (!socket.destroyed) {
        const reasonBuf = Buffer.from(reason.slice(0, 120), 'utf8')
        const payload = Buffer.alloc(2 + reasonBuf.byteLength)
        payload.writeUInt16BE(code, 0)
        reasonBuf.copy(payload, 2)
        try {
          socket.write(encodeClientFrame(0x8, payload))
        } catch (_writeCloseErr) {
          // Socket already closed while sending close frame.
        }
        socket.end()
      }
      emitClose(code, reason)
    },
  }
}
