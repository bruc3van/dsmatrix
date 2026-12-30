import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { MAX_RFB_BUFFER_BYTES, MAX_WS_FRAME_BYTES, MAX_WS_QUEUE_BYTES, RFB_3_8_VERSION } from './tickets.ts'

export function writeMaskedWsBinaryFrame(socket: Duplex, payload: Buffer): boolean {
  if (socket.destroyed || payload.byteLength === 0) return true
  const len = payload.byteLength
  let headerLen = 2
  if (len >= 65_536) headerLen = 10
  else if (len >= 126) headerLen = 4
  const mask = randomBytes(4)
  const frame = Buffer.allocUnsafe(headerLen + 4 + len)
  frame[0] = 0x82
  if (len < 126) {
    frame[1] = 0x80 | len
  } else if (len < 65_536) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
  }
  mask.copy(frame, headerLen)
  const payloadOffset = headerLen + 4
  for (let i = 0; i < len; i += 1) {
    frame[payloadOffset + i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0)
  }
  return socket.write(frame)
}

const MAX_READONLY_VNC_BACKLOG_BYTES = 4 * 1024 * 1024

export function createReadOnlyRfbClientFilter(
  upstreamSocket: Duplex,
  onProtocolError: () => void,
  onForwardedFrame?: () => void,
  clientSocket?: Duplex,
): (chunk: Buffer) => void {
  let drainAttached = false
  const handleBackpressure = (ok: boolean): void => {
    if (upstreamSocket.writableLength > MAX_READONLY_VNC_BACKLOG_BYTES) {
      fail()
      return
    }
    if (!ok && clientSocket !== undefined && !clientSocket.destroyed && !drainAttached) {
      drainAttached = true
      clientSocket.pause()
      upstreamSocket.once('drain', () => {
        drainAttached = false
        if (!failed && !clientSocket.destroyed) clientSocket.resume()
      })
    }
  }
  let wsQueue: Buffer[] = []
  let wsQueueBytes = 0
  let rfbBuf: Buffer = Buffer.alloc(0)
  let stage: 'version' | 'security' | 'client-init' | 'normal' = 'version'
  let failed = false

  const fail = (): void => {
    if (failed) return
    failed = true
    wsQueue = []
    wsQueueBytes = 0
    rfbBuf = Buffer.alloc(0)
    onProtocolError()
  }

  const peekWsBytes = (length: number): Buffer => {
    const first = wsQueue[0]
    if (first !== undefined && first.byteLength >= length) {
      return first.subarray(0, length)
    }
    const out = Buffer.allocUnsafe(length)
    let copied = 0
    for (const part of wsQueue) {
      const need = length - copied
      if (need <= 0) break
      const take = Math.min(part.byteLength, need)
      part.copy(out, copied, 0, take)
      copied += take
    }
    return out
  }

  const takeWsBytes = (length: number): Buffer => {
    const first = wsQueue[0]
    if (first !== undefined && first.byteLength >= length) {
      wsQueueBytes -= length
      if (first.byteLength === length) {
        wsQueue.shift()
        return first
      }
      const out = first.subarray(0, length)
      wsQueue[0] = first.subarray(length)
      return out
    }
    const out = Buffer.allocUnsafe(length)
    let copied = 0
    while (copied < length && wsQueue.length > 0) {
      const head = wsQueue[0] as Buffer
      const need = length - copied
      if (head.byteLength <= need) {
        head.copy(out, copied, 0, head.byteLength)
        copied += head.byteLength
        wsQueue.shift()
      } else {
        head.copy(out, copied, 0, need)
        wsQueue[0] = head.subarray(need)
        copied += need
      }
    }
    wsQueueBytes -= copied
    return out
  }

  const forwardRfb = (msg: Buffer): void => {
    handleBackpressure(writeMaskedWsBinaryFrame(upstreamSocket, msg))
    onForwardedFrame?.()
  }

  const processRfb = (): void => {
    while (!failed) {
      if (stage === 'version') {
        if (rfbBuf.byteLength < 12) return
        const msg = rfbBuf.subarray(0, 12)
        if (!msg.equals(RFB_3_8_VERSION)) {
          fail()
          return
        }
        rfbBuf = rfbBuf.subarray(12)
        forwardRfb(msg)
        stage = 'security'
        continue
      }
      if (stage === 'security') {
        if (rfbBuf.byteLength < 1) return
        const secType = rfbBuf[0]
        if (secType !== 1) {
          fail()
          return
        }
        const msg = rfbBuf.subarray(0, 1)
        rfbBuf = rfbBuf.subarray(1)
        forwardRfb(msg)
        stage = 'client-init'
        continue
      }
      if (stage === 'client-init') {
        if (rfbBuf.byteLength < 1) return
        const sharedFlag = rfbBuf[0]
        if (sharedFlag !== 0x00 && sharedFlag !== 0x01) {
          fail()
          return
        }
        const msg = rfbBuf.subarray(0, 1)
        rfbBuf = rfbBuf.subarray(1)
        forwardRfb(msg)
        stage = 'normal'
        continue
      }
      if (rfbBuf.byteLength < 1) return
      const msgType = rfbBuf[0]
      if (msgType === 0) {
        // SetPixelFormat (20 bytes)
        if (rfbBuf.byteLength < 20) return
        const msg = rfbBuf.subarray(0, 20)
        rfbBuf = rfbBuf.subarray(20)
        forwardRfb(msg)
      } else if (msgType === 2) {
        // SetEncodings (4 + 4 * count bytes)
        if (rfbBuf.byteLength < 4) return
        const count = rfbBuf.readUInt16BE(2)
        if (count > 1024) {
          fail()
          return
        }
        const total = 4 + count * 4
        if (rfbBuf.byteLength < total) return
        const msg = rfbBuf.subarray(0, total)
        rfbBuf = rfbBuf.subarray(total)
        forwardRfb(msg)
      } else if (msgType === 3) {
        // FramebufferUpdateRequest (10 bytes)
        if (rfbBuf.byteLength < 10) return
        const msg = rfbBuf.subarray(0, 10)
        rfbBuf = rfbBuf.subarray(10)
        forwardRfb(msg)
      } else if (msgType === 4) {
        // KeyEvent (8 bytes) — dropped in read-only mode
        if (rfbBuf.byteLength < 8) return
        rfbBuf = rfbBuf.subarray(8)
      } else if (msgType === 5) {
        // PointerEvent (6 bytes) — dropped in read-only mode
        if (rfbBuf.byteLength < 6) return
        rfbBuf = rfbBuf.subarray(6)
      } else if (msgType === 6) {
        // ClientCutText (8 + len bytes) — dropped in read-only mode
        if (rfbBuf.byteLength < 8) return
        const len = rfbBuf.readUInt32BE(4)
        if (len > MAX_RFB_BUFFER_BYTES) {
          fail()
          return
        }
        const total = 8 + len
        if (rfbBuf.byteLength < total) return
        rfbBuf = rfbBuf.subarray(total)
      } else {
        fail()
        return
      }
    }
  }

  return (chunk: Buffer): void => {
    if (failed || chunk.byteLength === 0) return
    if (wsQueueBytes + chunk.byteLength > MAX_WS_QUEUE_BYTES) {
      fail()
      return
    }
    wsQueue.push(chunk)
    wsQueueBytes += chunk.byteLength
    while (!failed && wsQueueBytes >= 2) {
      const hdr2 = peekWsBytes(2)
      const b0 = hdr2[0] ?? 0
      const b1 = hdr2[1] ?? 0
      if ((b0 & 0x70) !== 0) {
        fail()
        return
      }
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      if (!masked) {
        fail()
        return
      }
      let offset = 2
      let payloadLen = b1 & 0x7f
      if (payloadLen === 126) {
        if (wsQueueBytes < 4) return
        payloadLen = peekWsBytes(4).readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (wsQueueBytes < 10) return
        const bigLen = peekWsBytes(10).readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          fail()
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) {
        fail()
        return
      }
      if (opcode >= 8) {
        if ((opcode !== 8 && opcode !== 9 && opcode !== 10) || !fin || payloadLen > 125) {
          fail()
          return
        }
      } else if (opcode !== 0 && opcode !== 2) {
        fail()
        return
      }
      const frameLen = offset + 4 + payloadLen
      if (wsQueueBytes < frameLen) return
      const frame = takeWsBytes(frameLen)

      if (opcode >= 8) {
        if (!upstreamSocket.destroyed) handleBackpressure(upstreamSocket.write(frame))
        continue
      }
      const mask0 = frame[offset] ?? 0
      const mask1 = frame[offset + 1] ?? 0
      const mask2 = frame[offset + 2] ?? 0
      const mask3 = frame[offset + 3] ?? 0
      const masks = [mask0, mask1, mask2, mask3]
      const payloadStart = offset + 4
      const unmasked = Buffer.allocUnsafe(payloadLen)
      for (let i = 0; i < payloadLen; i += 1) {
        unmasked[i] = (frame[payloadStart + i] ?? 0) ^ (masks[i & 3] ?? 0)
      }
      if (rfbBuf.byteLength + unmasked.byteLength > MAX_RFB_BUFFER_BYTES) {
        fail()
        return
      }
      rfbBuf = rfbBuf.byteLength === 0 ? unmasked : Buffer.concat([rfbBuf, unmasked])
      processRfb()
      if (rfbBuf.byteLength === 0) rfbBuf = Buffer.alloc(0)
    }
  }
}
