import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@dsmatrix/protocol'
import { createImGatewayServer } from '@dsmatrix/im-gateway'

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export async function closeHttpServer(server) {
  if (server === undefined) return
  server.closeAllConnections?.()
  if (!server.listening) return
  await new Promise((r) => server.close(r))
}

export function restoreEnvVar(name, prevValue) {
  if (prevValue === undefined) Reflect.deleteProperty(process.env, name)
  else process.env[name] = prevValue
}

export async function startGatewayWithDeferredServer(opts) {
  let serverCallbackBase = ''
  const callbackPlaceholder = 'http://127.0.0.1:1'
  const gatewayServer = await createImGatewayServer({
    ...opts,
    port: 0,
    serverCallbackUrl: callbackPlaceholder,
    fetchImpl: (input, init) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (raw.startsWith(callbackPlaceholder)) {
        if (serverCallbackBase === '') {
          return Promise.resolve(new Response(JSON.stringify({ startAccounts: [], stopAccountIds: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }))
        }
        return fetch(`${serverCallbackBase}${raw.slice(callbackPlaceholder.length)}`, init)
      }
      return fetch(input, init)
    },
  })
  return {
    gatewayServer,
    bindServerUrl(url) {
      serverCallbackBase = url.replace(/\/+$/u, '')
    },
  }
}

export async function reqJson(baseUrl, method, path, body, headers = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  if (text.trim() !== '') {
    try { json = JSON.parse(text) } catch { json = text }
  }
  const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  return { status: res.status, json, text, setCookie, headers: res.headers }
}

export function makeDeviceClient(baseUrl, accessToken, deviceId, privateKey) {
  return async function call(method, pathWithQuery, body, extraHeaders = {}) {
    const rawBody = body === undefined ? '' : JSON.stringify(body)
    const pathname = new URL(pathWithQuery, 'http://localhost').pathname
    const proof = createDeviceProof(privateKey, method, pathname, Date.now(), rawBody)
    const res = await fetch(baseUrl + pathWithQuery, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        [DEVICE_ID_HEADER]: deviceId,
        [DEVICE_PROOF_HEADER]: proof,
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: rawBody } : {}),
    })
    const text = await res.text()
    let json = null
    if (text.trim() !== '') {
      try { json = JSON.parse(text) } catch { json = text }
    }
    return { status: res.status, json, text }
  }
}

export async function waitFor(predicate, label, timeoutMs = 8_000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs
  let lastErr
  while (Date.now() < deadline) {
    try {
      const val = await predicate()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ''}`)
}

export function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x81
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

export function decodeWsFrames(buf) {
  const frames = []
  let offset = 0
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset]
    const b1 = buf[offset + 1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let pos = offset + 2
    if (len === 126) {
      if (pos + 2 > buf.length) break
      len = buf.readUInt16BE(pos)
      pos += 2
    } else if (len === 127) {
      if (pos + 8 > buf.length) break
      len = Number(buf.readBigUInt64BE(pos))
      pos += 8
    }
    const maskLen = masked ? 4 : 0
    if (pos + maskLen + len > buf.length) break
    let payload = buf.subarray(pos + maskLen, pos + maskLen + len)
    if (masked) {
      const mask = buf.subarray(pos, pos + 4)
      const unmasked = Buffer.alloc(len)
      for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3]
      payload = unmasked
    }
    frames.push({ opcode, payload, text: opcode === 0x01 ? payload.toString('utf8') : '' })
    offset = pos + maskLen + len
  }
  return { frames, rest: buf.subarray(offset) }
}

export function encodeVarint(raw) {
  let n = BigInt.asUintN(64, BigInt(raw))
  const out = []
  while (n >= 0x80n) { out.push(Number((n & 0x7fn) | 0x80n)); n >>= 7n }
  out.push(Number(n))
  return Buffer.from(out)
}

export function encBytes(num, buf) {
  return Buffer.concat([encodeVarint((num << 3) | 2), encodeVarint(buf.length), buf])
}

export function encStr(num, s) {
  return encBytes(num, Buffer.from(s, 'utf8'))
}

export function encodePbFrame({ seqId = 0, logId = 0, service = 1, method = 1, headers = [], payload = null }) {
  const parts = [
    encodeVarint(1 << 3), encodeVarint(seqId),
    encodeVarint(2 << 3), encodeVarint(logId),
    encodeVarint(3 << 3), encodeVarint(service),
    encodeVarint(4 << 3), encodeVarint(method),
  ]
  for (const h of headers) parts.push(encBytes(5, Buffer.concat([encStr(1, h.key), encStr(2, h.value)])))
  if (payload !== null) parts.push(encBytes(8, payload))
  return Buffer.concat(parts)
}

export function encodeWsBinaryFrame(payload) {
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2); header[0] = 0x82; header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4); header[0] = 0x82; header[1] = 126; header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10); header[0] = 0x82; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

export function createWeixinStub() {
  let qrSeq = 0
  const qrStates = new Map()
  const inboundQueue = []
  const sentMessages = []
  const typingCalls = []
  let expireNextSend = false
  let pollCounter = 0

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = {}
    if (raw.trim() !== '') {
      try { body = JSON.parse(raw) } catch { body = {} }
    }
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }

    if (url.pathname === '/ilink/bot/get_bot_qrcode') {
      const qrcode = `wx_qr_${String(++qrSeq)}`
      qrStates.set(qrcode, { status: 'wait', botToken: `wx_tok_${String(qrSeq)}`, botId: `wx_bot_${String(qrSeq)}`, userId: `wx_user_01` })
      send(200, {
        qrcode,
        qrcode_img_content: `https://ilinkai.weixin.qq.com/qr/${qrcode}`,
        expires_in: 300,
      })
      return
    }
    if (url.pathname === '/ilink/bot/get_qrcode_status') {
      const qrcode = url.searchParams.get('qrcode') ?? ''
      const entry = qrStates.get(qrcode)
      if (!entry) {
        send(200, { status: 'expired' })
        return
      }
      if (entry.status === 'confirmed') {
        send(200, {
          status: 'confirmed',
          bot_token: entry.botToken,
          ilink_bot_id: entry.botId,
          ilink_user_id: entry.userId,
          baseurl: stubUrl,
        })
        return
      }
      send(200, { status: entry.status })
      return
    }
    if (url.pathname === '/ilink/bot/getupdates') {
      pollCounter += 1
      if (inboundQueue.length > 0) {
        const msg = inboundQueue.shift()
        send(200, { ret: 0, get_updates_buf: `cursor_${String(pollCounter)}`, msgs: [msg] })
        return
      }
      setTimeout(() => {
        if (!res.writableEnded) send(200, { ret: 0, get_updates_buf: `cursor_${String(pollCounter)}`, msgs: [] })
      }, 120)
      return
    }
    if (url.pathname === '/ilink/bot/sendtyping') {
      typingCalls.push(body)
      send(200, { ret: 0 })
      return
    }
    if (url.pathname === '/ilink/bot/sendmessage') {
      sentMessages.push(body)
      if (expireNextSend) {
        expireNextSend = false
        send(200, { errcode: -14001, errmsg: 'context_token expired' })
        return
      }
      send(200, { ret: 0, message_id: `wx_out_${String(sentMessages.length)}` })
      return
    }
    send(404, { errcode: 404 })
  })

  let stubUrl = ''
  return {
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const addr = server.address()
      stubUrl = `http://127.0.0.1:${String(addr.port)}`
      return stubUrl
    },
    async close() {
      await closeHttpServer(server)
    },
    setQrStatus(qrcode, status) {
      const entry = qrStates.get(qrcode)
      if (entry) entry.status = status
    },
    pushInbound(msg) {
      inboundQueue.push(msg)
    },
    expireNext() {
      expireNextSend = true
    },
    sentMessages,
    typingCalls,
    getQrCount: () => qrSeq,
  }
}

export function createWeComWsStub() {
  const frames = []
  const sockets = new Set()
  let expireRespond = false
  let subscribeCount = 0
  let pingCount = 0
  const sendMsgErrorQueue = []

  const server = createServer((_req, res) => {
    res.writeHead(426)
    res.end('Upgrade Required')
  })

  server.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'))
    sockets.add(socket)
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const decoded = decodeWsFrames(buf)
      buf = decoded.rest
      for (const f of decoded.frames) {
        if (f.opcode === 0x08) {
          socket.end()
          return
        }
        if (f.opcode !== 0x01) continue
        const msg = JSON.parse(f.text)
        frames.push(msg)
        const reqId = msg?.headers?.req_id ?? ''
        if (msg.cmd === 'aibot_subscribe') {
          subscribeCount += 1
          socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' })))
        } else if (msg.cmd === 'ping') {
          pingCount += 1
          socket.write(encodeWsTextFrame(JSON.stringify({ cmd: 'pong', headers: { req_id: reqId } })))
        } else if (msg.cmd === 'aibot_respond_msg') {
          if (expireRespond) {
            expireRespond = false
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 40014, errmsg: 'req_id expired' })))
          } else {
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' })))
          }
        } else if (msg.cmd === 'aibot_send_msg') {
          const matchIdx = sendMsgErrorQueue.findIndex((rule) => rule.predicate(msg))
          if (matchIdx >= 0) {
            const [rule] = sendMsgErrorQueue.splice(matchIdx, 1)
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: rule.errcode, errmsg: 'injected_error' })))
          } else {
            socket.write(encodeWsTextFrame(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' })))
          }
        }
      }
    })
    socket.on('close', () => { sockets.delete(socket) })
    socket.on('error', () => { sockets.delete(socket) })
  })

  return {
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      const addr = server.address()
      return `ws://127.0.0.1:${String(addr.port)}`
    },
    async close() {
      for (const s of sockets) s.destroy()
      await closeHttpServer(server)
    },
    broadcast(obj) {
      const encoded = encodeWsTextFrame(JSON.stringify(obj))
      for (const s of sockets) s.write(encoded)
    },
    expireNextRespond() {
      expireRespond = true
    },
    injectSendErrorOnce(predicate, errcode = -1) {
      sendMsgErrorQueue.push({ predicate, errcode })
    },
    frames,
    getSubscribeCount: () => subscribeCount,
    getPingCount: () => pingCount,
  }
}
