/**
 * Authenticated WebSocket-to-RFB TCP bridge for Phase 3 virtual desktop containers.
 *
 * - Listens on concrete `${bindHost}:${vncPort}` (reachable through Docker port mapping).
 * - Verifies `x-dsmatrix-vnc-ticket` HMAC-SHA256 signed with `DSMATRIX_WEB_TICKET_SECRET`
 *   and bound to `{ tenantId, workspaceId, approvalId, exp }` before upgrading.
 * - Connects to loopback `127.0.0.1:5900` (`x11vnc -localhost -passwdfile <0o600>`) and
 *   transparently satisfies RFB 3.8 SecurityType=2 (VNCAuth DES challenge) using a
 *   self-contained bit-reversed DES implementation, while exposing SecurityType=1 (None)
 *   to the already-authenticated server tunnel.
 * @module @dsmatrix/runner/vnc-bridge
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage } from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export const VNC_TICKET_HEADER = 'x-dsmatrix-vnc-ticket'
const RFB_VERSION_3_8 = Buffer.from('RFB 003.008\n', 'ascii')
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const MAX_HANDSHAKE_BUF_BYTES = 64 * 1024
const MAX_PENDING_CLIENT_BYTES = 1024 * 1024
const MAX_WS_FRAME_BUF_BYTES = 16 * 1024 * 1024 + 64 * 1024

// Standard DES tables for RFB VNCAuth (16-byte challenge encrypted in two 8-byte ECB blocks).
const IP = [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7]
const FP = [40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25]
const E_TAB = [32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1]
const P_TAB = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25]
const PC1 = [57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4]
const PC2 = [14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32]
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
const SBOX: readonly (readonly number[])[] = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
]

function permuteBits(src: Uint8Array, table: readonly number[]): Uint8Array {
  const out = new Uint8Array(table.length)
  for (let i = 0; i < table.length; i += 1) {
    out[i] = src[(table[i] ?? 1) - 1] ?? 0
  }
  return out
}

function bytesToBits(bytes: Uint8Array): Uint8Array {
  const bits = new Uint8Array(bytes.length * 8)
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0
    for (let j = 0; j < 8; j += 1) bits[i * 8 + j] = (b >> (7 - j)) & 1
  }
  return bits
}

function bitsToBytes(bits: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(bits.length / 8)
  for (let i = 0; i < bytes.length; i += 1) {
    let v = 0
    for (let j = 0; j < 8; j += 1) v = (v << 1) | (bits[i * 8 + j] ?? 0)
    bytes[i] = v
  }
  return bytes
}

function reverseByteBits(b: number): number {
  let r = 0
  for (let i = 0; i < 8; i += 1) r = (r << 1) | ((b >> i) & 1)
  return r
}

function generateDesSubkeys(password: string): Uint8Array[] {
  const raw = Buffer.alloc(8, 0)
  Buffer.from(password, 'utf8').copy(raw, 0, 0, 8)
  for (let i = 0; i < 8; i += 1) raw[i] = reverseByteBits(raw[i] ?? 0)
  const keyBits = permuteBits(bytesToBits(raw), PC1)
  let c = keyBits.slice(0, 28)
  let d = keyBits.slice(28, 56)
  const subkeys: Uint8Array[] = []
  for (let r = 0; r < 16; r += 1) {
    const s = SHIFTS[r] ?? 1
    const nc = new Uint8Array(28)
    const nd = new Uint8Array(28)
    nc.set(c.subarray(s), 0); nc.set(c.subarray(0, s), 28 - s)
    nd.set(d.subarray(s), 0); nd.set(d.subarray(0, s), 28 - s)
    c = nc; d = nd
    const cd = new Uint8Array(56)
    cd.set(c, 0); cd.set(d, 28)
    subkeys.push(permuteBits(cd, PC2))
  }
  return subkeys
}

function desEncryptBlock(block8: Uint8Array, subkeys: readonly Uint8Array[]): Uint8Array {
  const permuted = permuteBits(bytesToBits(block8), IP)
  let l = permuted.slice(0, 32)
  let r = permuted.slice(32, 64)
  for (let round = 0; round < 16; round += 1) {
    const exp = permuteBits(r, E_TAB)
    const sk = subkeys[round] as Uint8Array
    const x = new Uint8Array(48)
    for (let i = 0; i < 48; i += 1) x[i] = (exp[i] ?? 0) ^ (sk[i] ?? 0)
    const sOut = new Uint8Array(32)
    for (let box = 0; box < 8; box += 1) {
      const off = box * 6
      const row = ((x[off] ?? 0) << 1) | (x[off + 5] ?? 0)
      const col = ((x[off + 1] ?? 0) << 3) | ((x[off + 2] ?? 0) << 2) | ((x[off + 3] ?? 0) << 1) | (x[off + 4] ?? 0)
      const val = SBOX[box]?.[row * 16 + col] ?? 0
      for (let b = 0; b < 4; b += 1) sOut[box * 4 + b] = (val >> (3 - b)) & 1
    }
    const pOut = permuteBits(sOut, P_TAB)
    const nextR = new Uint8Array(32)
    for (let i = 0; i < 32; i += 1) nextR[i] = (l[i] ?? 0) ^ (pOut[i] ?? 0)
    l = r
    r = nextR
  }
  const combined = new Uint8Array(64)
  combined.set(r, 0); combined.set(l, 32)
  return bitsToBytes(permuteBits(combined, FP))
}

export function encryptVncAuthChallenge(challenge16: Buffer, password: string): Buffer {
  const subkeys = generateDesSubkeys(password)
  const out = Buffer.alloc(16)
  out.set(desEncryptBlock(challenge16.subarray(0, 8), subkeys), 0)
  out.set(desEncryptBlock(challenge16.subarray(8, 16), subkeys), 8)
  return out
}

function verifyUpstreamVncTicket(
  ticketHeader: string | undefined,
  secret: string,
  expectedTenantId: string,
  expectedWorkspaceId: string,
  usedJtis?: Map<string, number>,
  now = Date.now(),
): boolean {
  if (typeof ticketHeader !== 'string' || ticketHeader === '') return false
  const dot = ticketHeader.indexOf('.')
  if (dot <= 0 || dot >= ticketHeader.length - 1) return false
  const encoded = ticketHeader.slice(0, dot)
  const sig = ticketHeader.slice(dot + 1)
  // Domain-separated HMAC prefix prevents ordinary HTTP workspace tickets from upgrading VNC.
  const expected = createHmac('sha256', secret).update(`vnc:${encoded}`).digest('base64url')
  const a = Buffer.from(sig, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const rec = parsed as Record<string, unknown>
  if (
    rec['v'] !== 1
    || rec['purpose'] !== 'vnc'
    || typeof rec['approvalId'] !== 'string' || rec['approvalId'].trim() === ''
    || typeof rec['jti'] !== 'string' || rec['jti'].trim() === ''
    || rec['tenantId'] !== expectedTenantId
    || rec['workspaceId'] !== expectedWorkspaceId
    || typeof rec['exp'] !== 'number'
    || rec['exp'] <= now
  ) {
    return false
  }
  if (usedJtis !== undefined) {
    for (const [k, expAt] of usedJtis) {
      if (expAt <= now) usedJtis.delete(k)
    }
    if (usedJtis.has(rec['jti'])) return false
    if (usedJtis.size >= 10_000) {
      const oldest = usedJtis.keys().next().value
      if (oldest !== undefined) usedJtis.delete(oldest)
    }
    usedJtis.set(rec['jti'], rec['exp'])
  }
  return true
}

function encodeWsBinaryFrame(payload: Buffer): Buffer {
  const len = payload.byteLength
  if (len < 126) {
    const hdr = Buffer.alloc(2)
    hdr[0] = 0x82
    hdr[1] = len
    return Buffer.concat([hdr, payload])
  }
  if (len < 65536) {
    const hdr = Buffer.alloc(4)
    hdr[0] = 0x82
    hdr[1] = 126
    hdr.writeUInt16BE(len, 2)
    return Buffer.concat([hdr, payload])
  }
  const hdr = Buffer.alloc(10)
  hdr[0] = 0x82
  hdr[1] = 127
  hdr.writeBigUInt64BE(BigInt(len), 2)
  return Buffer.concat([hdr, payload])
}

export interface VncBridgeHandle {
  readonly port: number
  activeConnectionCount(): number
  close(): Promise<void>
}

export interface VncBackendEndpoint {
  readonly host?: string
  readonly port?: number
  readonly password: string
}

export interface StartVncBridgeOptions {
  readonly bindHost: string
  readonly port: number
  readonly ticketSecret: string
  readonly expectedTenantId: string
  readonly expectedWorkspaceId: string
  readonly vncHost?: string
  readonly vncPort?: number
  readonly handshakeTimeoutMs?: number
  readonly getVncPassword?: () => string | undefined
  readonly ensureVncBackend?: () => Promise<VncBackendEndpoint | undefined>
  readonly onConnectionClosed?: () => void
  readonly usedJtis?: Map<string, number>
}

function selectBinarySubprotocol(headerValue: string | string[] | undefined): boolean {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue
  if (typeof raw !== 'string' || raw.trim() === '') return false
  return raw.split(',').some((item) => item.trim().toLowerCase() === 'binary')
}

export async function startAuthenticatedVncBridge(options: StartVncBridgeOptions): Promise<VncBridgeHandle> {
  const defaultVncHost = options.vncHost ?? '127.0.0.1'
  const defaultVncPort = options.vncPort ?? 5900
  const handshakeTimeoutMs = Math.max(200, options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS)
  const activeConnections = new Set<{ client: Duplex; tcp: net.Socket }>()

  const server = http.createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' })
    res.end('Upgrade Required')
  })

  const usedJtis = options.usedJtis ?? new Map<string, number>()

  const openBridgeTunnel = (
    req: IncomingMessage,
    clientSocket: Duplex,
    initialHead: Buffer,
    vncHost: string,
    vncPort: number,
    password: string,
  ): void => {
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''
    const acceptKey = createHash('sha1').update(wsKey + WS_MAGIC).digest('base64')
    const subprotoHeader = selectBinarySubprotocol(req.headers['sec-websocket-protocol'])
      ? 'Sec-WebSocket-Protocol: binary\r\n'
      : ''
    clientSocket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + subprotoHeader
      + `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`,
    )

    const tcpSocket = net.connect(vncPort, vncHost)
    const conn = { client: clientSocket, tcp: tcpSocket }
    activeConnections.add(conn)

    let closed = false
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined
    let halfCloseTimer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (closed) return
      closed = true
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
      }
      if (halfCloseTimer !== undefined) {
        clearTimeout(halfCloseTimer)
        halfCloseTimer = undefined
      }
      activeConnections.delete(conn)
      if (!clientSocket.destroyed) clientSocket.destroy()
      if (!tcpSocket.destroyed) tcpSocket.destroy()
      options.onConnectionClosed?.()
    }
    const armHalfCloseTimer = (): void => {
      if (closed || halfCloseTimer !== undefined) return
      halfCloseTimer = setTimeout(cleanup, 2_000)
      halfCloseTimer.unref()
    }
    handshakeTimer = setTimeout(() => {
      if (rfbStage !== 'passthrough' || clientStage !== 'passthrough') {
        cleanup()
      }
    }, handshakeTimeoutMs)
    handshakeTimer.unref()

    clientSocket.once('close', cleanup)
    clientSocket.once('end', () => {
      if (closed) return
      if (!tcpSocket.destroyed) tcpSocket.end()
      armHalfCloseTimer()
    })
    clientSocket.once('error', cleanup)
    tcpSocket.once('close', cleanup)
    tcpSocket.once('end', () => {
      if (closed) return
      if (!clientSocket.destroyed) {
        clientSocket.write(Buffer.from([0x88, 0x00]))
        clientSocket.end()
      }
      armHalfCloseTimer()
    })
    tcpSocket.once('error', cleanup)

    // RFB 3.8 server-side proxy state: satisfy VNCAuth (type 2) with x11vnc while presenting None (type 1) to client.
    let rfbStage: 'srv-ver' | 'srv-sec-types' | 'srv-challenge' | 'srv-sec-result' | 'passthrough' = 'srv-ver'
    let tcpBuf = Buffer.alloc(0)
    let clientStage: 'cli-ver' | 'cli-sec-choice' | 'passthrough' = 'cli-ver'
    let clientRawBuf = Buffer.alloc(0)
    let wsFrameBuf = initialHead.byteLength > 0 ? Buffer.from(initialHead) : Buffer.alloc(0)
    let inFragmentedMessage = false
    let pendingClientAfterAuth: Buffer[] = []
    let pendingClientBytes = 0
    let tcpPaused = false
    let clientPaused = false

    const maybeClearHandshakeTimer = (): void => {
      if (rfbStage === 'passthrough' && clientStage === 'passthrough' && handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer)
        handshakeTimer = undefined
      }
    }

    const sendToClient = (payload: Buffer): void => {
      if (clientSocket.destroyed) return
      const ok = clientSocket.write(encodeWsBinaryFrame(payload))
      if (!ok && !tcpPaused && !tcpSocket.destroyed) {
        tcpPaused = true
        tcpSocket.pause()
        clientSocket.once('drain', () => {
          tcpPaused = false
          if (!tcpSocket.destroyed) tcpSocket.resume()
        })
      }
    }

    const writeToTcp = (payload: Buffer): void => {
      if (tcpSocket.destroyed) return
      const ok = tcpSocket.write(payload)
      if (!ok && !clientPaused && !clientSocket.destroyed) {
        clientPaused = true
        clientSocket.pause()
        tcpSocket.once('drain', () => {
          clientPaused = false
          if (!clientSocket.destroyed) clientSocket.resume()
        })
      }
    }

    const enqueuePendingClient = (payload: Buffer): boolean => {
      if (pendingClientBytes + payload.byteLength > MAX_PENDING_CLIENT_BYTES) {
        cleanup()
        return false
      }
      pendingClientBytes += payload.byteLength
      pendingClientAfterAuth.push(payload)
      return true
    }

    const flushTcpRfb = (): void => {
      while (rfbStage !== 'passthrough') {
        if (rfbStage === 'srv-ver') {
          if (tcpBuf.byteLength < 12) return
          const ver = tcpBuf.subarray(0, 12)
          tcpBuf = tcpBuf.subarray(12)
          sendToClient(ver)
          writeToTcp(Buffer.from('RFB 003.008\n', 'latin1'))
          rfbStage = 'srv-sec-types'
        } else if (rfbStage === 'srv-sec-types') {
          if (tcpBuf.byteLength < 1) return
          const count = tcpBuf[0] ?? 0
          if (count === 0) {
            cleanup()
            return
          }
          if (tcpBuf.byteLength < 1 + count) return
          const types = tcpBuf.subarray(1, 1 + count)
          tcpBuf = tcpBuf.subarray(1 + count)
          if (types.includes(2)) {
            writeToTcp(Buffer.from([2]))
            rfbStage = 'srv-challenge'
          } else if (types.includes(1)) {
            writeToTcp(Buffer.from([1]))
            rfbStage = 'srv-sec-result'
          } else {
            cleanup()
            return
          }
        } else if (rfbStage === 'srv-challenge') {
          if (tcpBuf.byteLength < 16) return
          const challenge = tcpBuf.subarray(0, 16)
          tcpBuf = tcpBuf.subarray(16)
          writeToTcp(encryptVncAuthChallenge(challenge, password))
          rfbStage = 'srv-sec-result'
        } else if (rfbStage === 'srv-sec-result') {
          if (tcpBuf.byteLength < 4) return
          const res = tcpBuf.subarray(0, 4)
          tcpBuf = tcpBuf.subarray(4)
          if (res.readUInt32BE(0) !== 0) {
            cleanup()
            return
          }
          rfbStage = 'passthrough'
          maybeClearHandshakeTimer()
          // Advertise SecurityType=1 (None) to authenticated browser RFB client.
          sendToClient(Buffer.from([1, 1]))
          if (tcpBuf.byteLength > 0) {
            sendToClient(tcpBuf)
            tcpBuf = Buffer.alloc(0)
          }
          if (clientStage === 'passthrough' && pendingClientAfterAuth.length > 0) {
            for (const item of pendingClientAfterAuth) writeToTcp(item)
            pendingClientAfterAuth = []
            pendingClientBytes = 0
          }
        }
      }
    }

    tcpSocket.on('data', (chunk: Buffer) => {
      if (closed) return
      if (rfbStage === 'passthrough') {
        sendToClient(chunk)
        return
      }
      if (tcpBuf.byteLength + chunk.byteLength > MAX_HANDSHAKE_BUF_BYTES) {
        cleanup()
        return
      }
      tcpBuf = Buffer.concat([tcpBuf, chunk])
      flushTcpRfb()
    })

    const handleClientRfbPayload = (payload: Buffer): void => {
      if (closed) return
      if (clientStage === 'passthrough') {
        if (rfbStage === 'passthrough') writeToTcp(payload)
        else enqueuePendingClient(payload)
        return
      }
      if (clientRawBuf.byteLength + payload.byteLength > MAX_HANDSHAKE_BUF_BYTES) {
        cleanup()
        return
      }
      clientRawBuf = Buffer.concat([clientRawBuf, payload])
      while (clientStage !== 'passthrough') {
        if (clientStage === 'cli-ver') {
          if (clientRawBuf.byteLength < 12) return
          const clientVer = clientRawBuf.subarray(0, 12)
          if (!clientVer.equals(RFB_VERSION_3_8)) {
            cleanup()
            return
          }
          clientRawBuf = clientRawBuf.subarray(12)
          clientStage = 'cli-sec-choice'
        } else if (clientStage === 'cli-sec-choice') {
          if (clientRawBuf.byteLength < 1) return
          const chosen = clientRawBuf[0] ?? 0
          clientRawBuf = clientRawBuf.subarray(1)
          if (chosen !== 1) {
            cleanup()
            return
          }
          // Reply SecurityResult OK (0) to client; next byte is ClientInit which goes straight to x11vnc.
          sendToClient(Buffer.alloc(4, 0))
          clientStage = 'passthrough'
          maybeClearHandshakeTimer()
          if (clientRawBuf.byteLength > 0) {
            if (rfbStage === 'passthrough') writeToTcp(clientRawBuf)
            else enqueuePendingClient(clientRawBuf)
            clientRawBuf = Buffer.alloc(0)
          }
        }
      }
    }

    const processWsFrames = (): void => {
      while (!closed && wsFrameBuf.byteLength >= 2) {
        const b0 = wsFrameBuf[0] ?? 0
        const b1 = wsFrameBuf[1] ?? 0
        if ((b0 & 0x70) !== 0) {
          cleanup()
          return
        }
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const isKnownOpcode = opcode === 0x0 || opcode === 0x1 || opcode === 0x2 || opcode === 0x8 || opcode === 0x9 || opcode === 0xa
        if (!isKnownOpcode) {
          cleanup()
          return
        }
        const masked = (b1 & 0x80) !== 0
        let payloadLen = b1 & 0x7f
        // RFC 6455 §5.5: control frames must not be fragmented and must have payload length <= 125.
        if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
          cleanup()
          return
        }
        let offset = 2
        if (payloadLen === 126) {
          if (wsFrameBuf.byteLength < 4) return
          payloadLen = wsFrameBuf.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (wsFrameBuf.byteLength < 10) return
          const big = wsFrameBuf.readBigUInt64BE(2)
          if (big > 16_777_216n) {
            cleanup()
            return
          }
          payloadLen = Number(big)
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (wsFrameBuf.byteLength < offset + maskLen + payloadLen) return
        const mask = masked ? wsFrameBuf.subarray(offset, offset + 4) : undefined
        const data = Buffer.from(wsFrameBuf.subarray(offset + maskLen, offset + maskLen + payloadLen))
        wsFrameBuf = wsFrameBuf.subarray(offset + maskLen + payloadLen)
        if (mask !== undefined) {
          for (let i = 0; i < data.byteLength; i += 1) {
            data[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0)
          }
        }
        if (opcode === 0x8) {
          cleanup()
          return
        }
        if (opcode === 0x9) {
          const pong = Buffer.alloc(2 + data.byteLength)
          pong[0] = 0x8a
          pong[1] = data.byteLength & 0x7f
          data.copy(pong, 2)
          if (!clientSocket.destroyed) clientSocket.write(pong)
          continue
        }
        if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
          // RFC 6455 §5.4: continuation frames require an open fragmented message, and data frames cannot interrupt one.
          if (opcode === 0x0) {
            if (!inFragmentedMessage) {
              cleanup()
              return
            }
            if (fin) inFragmentedMessage = false
          } else {
            if (inFragmentedMessage) {
              cleanup()
              return
            }
            if (!fin) inFragmentedMessage = true
          }
          handleClientRfbPayload(data)
        }
      }
    }

    clientSocket.on('data', (chunk: Buffer) => {
      if (closed) return
      if (wsFrameBuf.byteLength + chunk.byteLength > MAX_WS_FRAME_BUF_BYTES) {
        cleanup()
        return
      }
      wsFrameBuf = Buffer.concat([wsFrameBuf, chunk])
      processWsFrames()
    })
    if (wsFrameBuf.byteLength > MAX_WS_FRAME_BUF_BYTES) {
      cleanup()
      return
    }
    if (wsFrameBuf.byteLength > 0) processWsFrames()
    clientSocket.resume()
  }

  const writeRawHttpReject = (socket: Duplex, status: number, text: string): void => {
    if (socket.destroyed) return
    const body = Buffer.from(text, 'utf8')
    socket.end([
      `HTTP/1.1 ${String(status)} ${text}`,
      'Connection: close',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${String(body.byteLength)}`,
      '',
      text,
    ].join('\r\n'))
  }

  server.on('upgrade', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    const rawTicket = Array.isArray(req.headers[VNC_TICKET_HEADER])
      ? req.headers[VNC_TICKET_HEADER][0]
      : req.headers[VNC_TICKET_HEADER]
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''
    if (
      wsKey === ''
      || !verifyUpstreamVncTicket(rawTicket, options.ticketSecret, options.expectedTenantId, options.expectedWorkspaceId, usedJtis)
    ) {
      writeRawHttpReject(clientSocket, 403, 'Forbidden')
      return
    }

    if (options.ensureVncBackend !== undefined) {
      let earlyClosed = false
      const earlyChunks: Buffer[] = head.byteLength > 0 ? [Buffer.from(head)] : []
      let earlyBytes = head.byteLength
      const onEarlyData = (chunk: Buffer): void => {
        if (earlyClosed) return
        earlyBytes += chunk.byteLength
        if (earlyBytes > MAX_WS_FRAME_BUF_BYTES) {
          earlyClosed = true
          if (!clientSocket.destroyed) clientSocket.destroy()
          return
        }
        earlyChunks.push(chunk)
      }
      const onEarlyEnd = (): void => { earlyClosed = true }
      const onEarlyClose = (): void => { earlyClosed = true }
      const onEarlyError = (): void => {
        earlyClosed = true
        if (!clientSocket.destroyed) clientSocket.destroy()
      }
      clientSocket.on('data', onEarlyData)
      clientSocket.once('end', onEarlyEnd)
      clientSocket.once('close', onEarlyClose)
      clientSocket.once('error', onEarlyError)
      const detachEarlyListeners = (): void => {
        clientSocket.off('data', onEarlyData)
        clientSocket.off('end', onEarlyEnd)
        clientSocket.off('close', onEarlyClose)
        clientSocket.off('error', onEarlyError)
      }
      void options.ensureVncBackend().then((backend) => {
        detachEarlyListeners()
        if (earlyClosed || clientSocket.destroyed) {
          if (!clientSocket.destroyed) clientSocket.destroy()
          options.onConnectionClosed?.()
          return
        }
        if (backend === undefined || backend.password === '') {
          writeRawHttpReject(clientSocket, 503, 'Service Unavailable')
          options.onConnectionClosed?.()
          return
        }
        const combinedHead = earlyChunks.length > 0 ? Buffer.concat(earlyChunks) : Buffer.alloc(0)
        openBridgeTunnel(req, clientSocket, combinedHead, backend.host ?? defaultVncHost, backend.port ?? defaultVncPort, backend.password)
      }, () => {
        detachEarlyListeners()
        if (earlyClosed || clientSocket.destroyed) {
          if (!clientSocket.destroyed) clientSocket.destroy()
          options.onConnectionClosed?.()
          return
        }
        writeRawHttpReject(clientSocket, 503, 'Service Unavailable')
        options.onConnectionClosed?.()
      })
      return
    }

    const password = options.getVncPassword?.()
    if (password === undefined || password === '') {
      writeRawHttpReject(clientSocket, 503, 'Service Unavailable')
      return
    }
    openBridgeTunnel(req, clientSocket, head, defaultVncHost, defaultVncPort, password)
  })

  const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(options.port, options.bindHost, () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        rejectPort(new Error('unexpected VNC bridge address'))
        return
      }
      resolvePort(addr.port)
    })
  })

  return {
    port: boundPort,
    activeConnectionCount() {
      return activeConnections.size
    },
    async close(): Promise<void> {
      for (const conn of [...activeConnections]) {
        if (!conn.client.destroyed) conn.client.destroy()
        if (!conn.tcp.destroyed) conn.tcp.destroy()
      }
      activeConnections.clear()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
      })
    },
  }
}
