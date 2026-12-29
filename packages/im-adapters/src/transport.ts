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

const MAX_HTTP_BODY_BYTES = 8 * 1024 * 1024
const MAX_WS_FRAME_BYTES = 8 * 1024 * 1024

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

function openConnectTunnel(proxyUrl: URL, targetHost: string, targetPort: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolveSock, rejectSock) => {
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
    const headers: Record<string, string> = {
      host: `${targetHost}:${String(targetPort)}`,
    }
    if (proxyUrl.username !== '' || proxyUrl.password !== '') {
      const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      headers['proxy-authorization'] = `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`
    }
    const requester = proxyUrl.protocol === 'https:' ? https.request : http.request
    const req = requester({
      hostname: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${String(targetPort)}`,
      headers,
      timeout: timeoutMs,
      ...(proxyUrl.protocol === 'https:' && loadExtraCaPem() !== undefined
        ? { ca: [...tls.rootCertificates, loadExtraCaPem() as string] }
        : {}),
    })
    req.once('connect', (res, socket) => {
      if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
        resolveSock(socket)
      } else {
        socket.destroy()
        rejectSock(new Error(`proxy_connect_failed:${String(res.statusCode ?? 0)}`))
      }
    })
    req.once('timeout', () => {
      req.destroy(new Error('proxy_connect_timeout'))
    })
    req.once('error', rejectSock)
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

export async function adapterHttpRequest(
  urlStr: string,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string
    timeoutMs?: number
    signal?: AbortSignal
  } = {},
): Promise<AdapterHttpResponse> {
  const target = new URL(urlStr)
  const isHttps = target.protocol === 'https:'
  const port = Number(target.port) || (isHttps ? 443 : 80)
  const timeoutMs = options.timeoutMs ?? 15_000
  const proxyUrl = resolveProxyForUrl(target)
  const extraCa = isHttps ? loadExtraCaPem() : undefined

  let tunnelSocket: net.Socket | undefined
  if (proxyUrl !== undefined && isHttps) {
    tunnelSocket = await openConnectTunnel(proxyUrl, target.hostname, port, timeoutMs)
  }

  return new Promise((resolveRes, rejectRes) => {
    let settled = false
    const finish = (err?: Error, res?: AdapterHttpResponse): void => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      if (err !== undefined) rejectRes(err)
      else resolveRes(res as AdapterHttpResponse)
    }

    const reqHeaders: Record<string, string> = { ...(options.headers ?? {}) }
    if (options.body !== undefined) {
      reqHeaders['content-length'] = String(Buffer.byteLength(options.body, 'utf8'))
    }
    const useHttpProxy = proxyUrl !== undefined && !isHttps
    const requester = isHttps ? https.request : http.request
    const reqOpts: http.RequestOptions & https.RequestOptions = useHttpProxy
      ? {
          hostname: proxyUrl.hostname,
          port: Number(proxyUrl.port) || 80,
          method: options.method ?? 'GET',
          path: target.href,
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
          hostname: target.hostname,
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
                  servername: target.hostname,
                  ...(extraCa !== undefined ? { ca: [...tls.rootCertificates, extraCa] } : {}),
                }),
              }
            : {}),
        }

    const req = requester(reqOpts, (res) => {
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.byteLength
        if (total > MAX_HTTP_BODY_BYTES) {
          req.destroy(new Error('response_too_large'))
          return
        }
        chunks.push(chunk)
      })
      res.once('error', (err) => finish(err))
      res.once('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        const status = res.statusCode ?? 0
        finish(undefined, {
          status,
          ok: status >= 200 && status < 300,
          headers: res.headers,
          body,
          json() {
            if (body.trim() === '') return {}
            const parsed: unknown = JSON.parse(body)
            return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              ? parsed as Record<string, unknown>
              : {}
          },
        })
      })
    })
    const onAbort = (): void => {
      req.destroy(new Error('request_aborted'))
    }
    if (options.signal?.aborted === true) {
      tunnelSocket?.destroy()
      finish(new Error('request_aborted'))
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    req.once('timeout', () => {
      req.destroy(new Error('request_timeout'))
    })
    req.once('error', (err) => finish(err))
    if (options.body !== undefined) req.write(options.body, 'utf8')
    req.end()
  })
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
  const target = new URL(urlStr)
  const isSecure = target.protocol === 'wss:'
  const port = Number(target.port) || (isSecure ? 443 : 80)
  const timeoutMs = options.timeoutMs ?? 15_000
  const proxyUrl = resolveProxyForUrl(target)
  const extraCa = isSecure ? loadExtraCaPem() : undefined

  const baseSocket: net.Socket = proxyUrl !== undefined
    ? await openConnectTunnel(proxyUrl, target.hostname, port, timeoutMs)
    : await new Promise<net.Socket>((resolveSock, rejectSock) => {
        const sock = net.connect({ host: target.hostname, port })
        const timer = setTimeout(() => {
          sock.destroy(new Error('ws_connect_timeout'))
        }, timeoutMs)
        sock.once('connect', () => { clearTimeout(timer); resolveSock(sock) })
        sock.once('error', (err) => { clearTimeout(timer); rejectSock(err) })
      })

  const socket: net.Socket = isSecure
    ? await new Promise<tls.TLSSocket>((resolveTls, rejectTls) => {
        const tlsSock = tls.connect({
          socket: baseSocket,
          servername: target.hostname,
          ...(extraCa !== undefined ? { ca: [...tls.rootCertificates, extraCa] } : {}),
        })
        const timer = setTimeout(() => {
          tlsSock.destroy(new Error('ws_tls_timeout'))
        }, timeoutMs)
        tlsSock.once('secureConnect', () => { clearTimeout(timer); resolveTls(tlsSock) })
        tlsSock.once('error', (err) => { clearTimeout(timer); rejectTls(err) })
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
        if (buffer.byteLength > 0) parseFrames()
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
