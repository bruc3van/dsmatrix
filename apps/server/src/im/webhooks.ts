/**
 * Legacy Enterprise IM webhook verification & normalization (Feishu, DingTalk, WeCom)
 * plus fallback outbound HTTP push for deployments without `im-gateway`.
 * Normalizes every verified callback into `CanonicalInboundEvent(transportMode: 'webhook')`
 * so all routing, security, DLP, approval, and session logic run through `dispatch.ts`.
 * @module @dsmatrix/server/im/webhooks
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { DecideApprovalRequestInput, ImProvider } from '@dsmatrix/protocol'
import {
  buildMultipartFormData,
  formatActionLinkMarkdown,
  formatApprovalShortCodeHints,
  formatMarkdownForDingTalk,
  formatMarkdownForFeishu,
  formatMarkdownForWeCom,
  type CanonicalInboundEvent,
  type DeliveryOutcome,
  type SemanticOutboundEnvelope,
} from '@dsmatrix/im-adapters'
import type { ServerConfig } from '../config.ts'
import { HttpError } from '../http.ts'

const MAX_WEBHOOK_SKEW_SECONDS = 300
const MAX_WEBHOOK_RESPONSE_BYTES = 2 * 1024 * 1024

function combineWebhookSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
}

async function readBoundedResponseText(res: Response, maxBytes = MAX_WEBHOOK_RESPONSE_BYTES): Promise<string> {
  const contentLengthRaw = res.headers?.get('content-length')
  if (contentLengthRaw !== null && contentLengthRaw !== undefined) {
    const contentLength = Number(contentLengthRaw)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      if (typeof res.body?.cancel === 'function') void res.body.cancel().catch(() => undefined)
      throw new Error('webhook_response_too_large')
    }
  }
  if (res.body === null || res.body === undefined || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('webhook_response_too_large')
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('webhook_response_too_large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readBoundedJsonObject(res: Response, maxBytes = MAX_WEBHOOK_RESPONSE_BYTES): Promise<Record<string, unknown>> {
  let raw: string
  if (res.body === undefined && typeof res.text !== 'function' && typeof res.json === 'function') {
    try {
      const parsed: unknown = await res.json()
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {}
    } catch (_badMockJson) {
      // Malformed upstream JSON falls back to empty object.
      return {}
    }
  }
  try {
    raw = await readBoundedResponseText(res, maxBytes)
  } catch (_readErr) {
    // Oversized or aborted webhook response falls back to empty object.
    return {}
  }
  if (raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_badJson) {
    // Non-JSON webhook response falls back to empty object.
    return {}
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {}
}

function discardResponseBody(res: Response): void {
  if (typeof res.body?.cancel === 'function') {
    void res.body.cancel().catch(() => undefined)
  }
}

export interface InboundApprovalCallback {
  readonly approvalId: string
  readonly action: DecideApprovalRequestInput['action']
  readonly note?: string
}

export interface VerifiedWebhookMessage {
  provider: ImProvider
  externalChatId: string
  externalUserId: string | null
  externalUnionId?: string
  chatType: 'p2p' | 'group'
  messageId: string | null
  dedupKey: string | null
  text: string
  challenge?: string
  approvalCallback?: InboundApprovalCallback
}

function safeTimingEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.byteLength !== bb.byteLength) return false
  return timingSafeEqual(ba, bb)
}

function parsePlainJsonObject(raw: string, errorCode = 'invalid_json'): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, errorCode)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, errorCode)
  }
  return parsed as Record<string, unknown>
}

function parseTimestampSeconds(raw: string): number {
  if (!/^\d{9,13}$/u.test(raw.trim())) return Number.NaN
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return Number.NaN
  return raw.trim().length >= 12 ? n / 1000 : n
}

export function decryptFeishuPayload(encryptBase64: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const raw = Buffer.from(encryptBase64, 'base64')
  if (raw.byteLength < 32 || (raw.byteLength - 16) % 16 !== 0) {
    throw new HttpError(400, 'invalid_im_cipher')
  }
  const iv = raw.subarray(0, 16)
  const cipherText = raw.subarray(16)
  try {
    const decipher = createDecipheriv('aes-256-cbc', key, iv)
    const decrypted = Buffer.concat([decipher.update(cipherText), decipher.final()])
    return decrypted.toString('utf8')
  } catch {
    throw new HttpError(400, 'invalid_im_cipher')
  }
}

export function encryptFeishuPayloadForTest(plainJson: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  const enc = Buffer.concat([cipher.update(Buffer.from(plainJson, 'utf8')), cipher.final()])
  return Buffer.concat([iv, enc]).toString('base64')
}

export function computeWeComSignature(token: string, timestamp: string, nonce: string, encrypted: string): string {
  const parts = [token, timestamp, nonce, encrypted].sort()
  return createHash('sha1').update(parts.join(''), 'utf8').digest('hex')
}

export function decryptWeComPayload(encryptedBase64: string, encodingAesKey: string, expectedCorpId?: string): string {
  if (expectedCorpId === undefined || expectedCorpId.trim() === '') {
    throw new HttpError(403, 'wecom_corpid_not_configured')
  }
  const aesKey = Buffer.from(encodingAesKey + '=', 'base64')
  if (aesKey.byteLength !== 32) throw new HttpError(400, 'invalid_wecom_aes_key')
  const iv = aesKey.subarray(0, 16)
  const raw = Buffer.from(encryptedBase64, 'base64')
  if (raw.byteLength < 32 || raw.byteLength % 16 !== 0) {
    throw new HttpError(400, 'invalid_wecom_cipher')
  }
  let decrypted: Buffer
  try {
    const decipher = createDecipheriv('aes-256-cbc', aesKey, iv)
    decipher.setAutoPadding(false)
    decrypted = Buffer.concat([decipher.update(raw), decipher.final()])
  } catch {
    throw new HttpError(400, 'invalid_wecom_cipher')
  }
  const pad = decrypted[decrypted.byteLength - 1] ?? 0
  if (pad < 1 || pad > 32 || pad > decrypted.byteLength) {
    throw new HttpError(400, 'invalid_wecom_padding')
  }
  let badPad = 0
  for (let i = decrypted.byteLength - pad; i < decrypted.byteLength; i += 1) {
    badPad |= (decrypted[i] ?? 0) ^ pad
  }
  if (badPad !== 0) {
    throw new HttpError(400, 'invalid_wecom_padding')
  }
  const unpadded = decrypted.subarray(0, decrypted.byteLength - pad)
  if (unpadded.byteLength < 20) throw new HttpError(400, 'invalid_wecom_payload')
  const msgLen = unpadded.readUInt32BE(16)
  if (20 + msgLen > unpadded.byteLength) throw new HttpError(400, 'invalid_wecom_length')
  const msg = unpadded.subarray(20, 20 + msgLen).toString('utf8')
  const corpId = unpadded.subarray(20 + msgLen).toString('utf8')
  if (!safeTimingEqual(corpId, expectedCorpId.trim())) {
    throw new HttpError(403, 'invalid_wecom_corpid')
  }
  return msg
}

export function encryptWeComPayloadForTest(plainText: string, encodingAesKey: string, corpId: string): string {
  const aesKey = Buffer.from(encodingAesKey + '=', 'base64')
  const iv = aesKey.subarray(0, 16)
  const random16 = randomBytes(16)
  const msgBuf = Buffer.from(plainText, 'utf8')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(msgBuf.byteLength, 0)
  const corpBuf = Buffer.from(corpId, 'utf8')
  const raw = Buffer.concat([random16, lenBuf, msgBuf, corpBuf])
  const padLen = 32 - (raw.byteLength % 32)
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-256-cbc', aesKey, iv)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64')
}

export function parseTopLevelWeComXml(xml: string): Record<string, string> {
  const fields: Record<string, string> = {}
  const trimmed = xml.trim()
  const openIdx = trimmed.indexOf('<xml>')
  const closeIdx = trimmed.lastIndexOf('</xml>')
  if (openIdx < 0 || closeIdx <= openIdx) return fields
  const body = trimmed.slice(openIdx + 5, closeIdx)
  let pos = 0
  const len = body.length
  while (pos < len) {
    const lt = body.indexOf('<', pos)
    if (lt < 0) break
    if (body.startsWith('<!--', lt)) {
      const endComment = body.indexOf('-->', lt + 4)
      if (endComment < 0) break
      pos = endComment + 3
      continue
    }
    const gt = body.indexOf('>', lt + 1)
    if (gt < 0) break
    const tagRaw = body.slice(lt + 1, gt).trim()
    if (tagRaw === '' || tagRaw.startsWith('/') || tagRaw.startsWith('!') || tagRaw.startsWith('?') || tagRaw.endsWith('/')) {
      pos = gt + 1
      continue
    }
    const tagName = tagRaw.split(/\s+/u)[0] ?? ''
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/u.test(tagName)) {
      pos = gt + 1
      continue
    }
    const contentStart = gt + 1
    let cursor = contentStart
    let value = ''
    let matchedEnd = -1
    const closeToken = `</${tagName}>`
    while (cursor < len) {
      if (body.startsWith('<![CDATA[', cursor)) {
        const cdataEnd = body.indexOf(']]>', cursor + 9)
        if (cdataEnd < 0) break
        value += body.slice(cursor + 9, cdataEnd)
        cursor = cdataEnd + 3
        continue
      }
      if (body.startsWith(closeToken, cursor)) {
        matchedEnd = cursor + closeToken.length
        break
      }
      const nextLt = body.indexOf('<', cursor)
      if (nextLt < 0) break
      if (nextLt > cursor) {
        value += body.slice(cursor, nextLt)
        cursor = nextLt
      } else {
        const nextGt = body.indexOf('>', cursor + 1)
        if (nextGt < 0) break
        cursor = nextGt + 1
      }
    }
    if (matchedEnd < 0) break
    if (fields[tagName] === undefined) {
      fields[tagName] = value
    }
    pos = matchedEnd
  }
  return fields
}

function parseApprovalCallbackValue(val: unknown): InboundApprovalCallback | undefined {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return undefined
  const rec = val as Record<string, unknown>
  const approvalId = typeof rec['approvalId'] === 'string' ? rec['approvalId'].trim() : ''
  const action = typeof rec['action'] === 'string' ? rec['action'].trim() : ''
  if (approvalId === '') return undefined
  if (action !== 'approve' && action !== 'deny' && action !== 'resume' && action !== 'cancel' && action !== 'answer') {
    return undefined
  }
  const note = typeof rec['note'] === 'string' && rec['note'].trim() !== '' ? rec['note'].trim().slice(0, 1000) : undefined
  return {
    approvalId,
    action,
    ...(note !== undefined ? { note } : {}),
  }
}

export function verifyFeishuWebhook(
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
  cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['feishu']>,
  now = Date.now(),
): VerifiedWebhookMessage {
  const hasEncryptKey = cfg.encryptKey !== undefined && cfg.encryptKey !== ''
  const hasVerifyToken = cfg.verificationToken !== undefined && cfg.verificationToken !== ''
  if (!hasEncryptKey && !hasVerifyToken) {
    throw new HttpError(403, 'feishu_webhook_not_configured')
  }
  const outer = parsePlainJsonObject(rawBody)
  const ts = typeof headers['x-lark-request-timestamp'] === 'string' ? headers['x-lark-request-timestamp'].trim() : ''
  const nonce = typeof headers['x-lark-request-nonce'] === 'string' ? headers['x-lark-request-nonce'].trim() : ''
  const sig = typeof headers['x-lark-signature'] === 'string' ? headers['x-lark-signature'].trim() : ''

  if (hasEncryptKey) {
    if (sig === '' || ts === '' || nonce === '') {
      throw new HttpError(401, 'missing_im_signature')
    }
    const tsSec = parseTimestampSeconds(ts)
    if (!Number.isFinite(tsSec) || Math.abs(now / 1000 - tsSec) > MAX_WEBHOOK_SKEW_SECONDS) {
      throw new HttpError(401, 'invalid_im_timestamp')
    }
    const expected = createHash('sha256').update(ts + nonce + (cfg.encryptKey as string) + rawBody, 'utf8').digest('hex')
    if (!safeTimingEqual(sig, expected)) {
      throw new HttpError(401, 'invalid_im_signature')
    }
  }

  let payload = outer
  if (typeof outer['encrypt'] === 'string') {
    if (!hasEncryptKey) {
      throw new HttpError(400, 'feishu_encrypt_key_missing')
    }
    const plain = decryptFeishuPayload(outer['encrypt'], cfg.encryptKey as string)
    payload = parsePlainJsonObject(plain, 'invalid_im_cipher')
  }
  const headerObj = payload['header'] !== null && typeof payload['header'] === 'object' && !Array.isArray(payload['header'])
    ? payload['header'] as Record<string, unknown>
    : undefined
  const tokenVal = typeof payload['token'] === 'string'
    ? payload['token']
    : typeof headerObj?.['token'] === 'string'
      ? headerObj['token']
      : ''
  if (hasVerifyToken) {
    if (tokenVal === '' || !safeTimingEqual(tokenVal, cfg.verificationToken as string)) {
      throw new HttpError(401, 'invalid_im_token')
    }
  }
  if (payload['type'] === 'url_verification' && typeof payload['challenge'] === 'string') {
    return {
      provider: 'feishu',
      externalChatId: '',
      externalUserId: null,
      chatType: 'p2p',
      messageId: null,
      dedupKey: null,
      text: '',
      challenge: payload['challenge'],
    }
  }

  const eventId = typeof headerObj?.['event_id'] === 'string' && headerObj['event_id'].trim() !== ''
    ? headerObj['event_id'].trim()
    : null

  const actionObj = payload['action'] !== null && typeof payload['action'] === 'object' && !Array.isArray(payload['action'])
    ? payload['action'] as Record<string, unknown>
    : undefined
  const approvalCallback = parseApprovalCallbackValue(actionObj?.['value'])
  if (approvalCallback !== undefined) {
    const openChatId = typeof payload['open_chat_id'] === 'string' ? payload['open_chat_id'].trim() : ''
    const openId = typeof payload['open_id'] === 'string'
      ? payload['open_id'].trim()
      : (typeof payload['user_id'] === 'string' ? payload['user_id'].trim() : null)
    const unionId = typeof payload['union_id'] === 'string' && payload['union_id'].trim() !== ''
      ? payload['union_id'].trim()
      : undefined
    const callbackDedup = eventId ?? (nonce !== '' ? `${ts}:${nonce}` : `card:${approvalCallback.approvalId}:${approvalCallback.action}:${ts}`)
    return {
      provider: 'feishu',
      externalChatId: openChatId,
      externalUserId: openId || null,
      ...(unionId !== undefined ? { externalUnionId: unionId } : {}),
      chatType: 'group',
      messageId: eventId,
      dedupKey: callbackDedup,
      text: '',
      approvalCallback,
    }
  }

  const event = payload['event'] !== null && typeof payload['event'] === 'object' && !Array.isArray(payload['event'])
    ? payload['event'] as Record<string, unknown>
    : {}
  const msg = event['message'] !== null && typeof event['message'] === 'object' && !Array.isArray(event['message'])
    ? event['message'] as Record<string, unknown>
    : {}
  const sender = event['sender'] !== null && typeof event['sender'] === 'object' && !Array.isArray(event['sender'])
    ? event['sender'] as Record<string, unknown>
    : {}
  const senderId = sender['sender_id'] !== null && typeof sender['sender_id'] === 'object' && !Array.isArray(sender['sender_id'])
    ? sender['sender_id'] as Record<string, unknown>
    : {}
  const chatId = typeof msg['chat_id'] === 'string' ? msg['chat_id'].trim() : ''
  const unionId = typeof senderId['union_id'] === 'string' && senderId['union_id'].trim() !== ''
    ? senderId['union_id'].trim()
    : undefined
  const extUserId = typeof senderId['open_id'] === 'string'
    ? senderId['open_id']
    : typeof senderId['user_id'] === 'string'
      ? senderId['user_id']
      : null
  const hasChatType = msg['chat_type'] !== undefined && msg['chat_type'] !== null
  const rawChatType = typeof msg['chat_type'] === 'string'
    ? msg['chat_type'].trim().toLowerCase()
    : (hasChatType ? '__invalid__' : '')
  const chatType: 'p2p' | 'group' = rawChatType === '' || rawChatType === 'p2p' ? 'p2p' : 'group'
  const messageId = typeof msg['message_id'] === 'string' && msg['message_id'].trim() !== ''
    ? msg['message_id'].trim()
    : null
  let text = ''
  if (typeof msg['content'] === 'string') {
    let parsedContent: unknown
    try {
      parsedContent = JSON.parse(msg['content'])
    } catch (_plainTextContent) {
      // Non-JSON content falls back to raw string.
      parsedContent = undefined
    }
    if (parsedContent !== null && typeof parsedContent === 'object' && !Array.isArray(parsedContent) && typeof (parsedContent as Record<string, unknown>)['text'] === 'string') {
      text = String((parsedContent as Record<string, unknown>)['text']).trim()
    } else {
      text = msg['content'].trim()
    }
  }
  const bodyFingerprint = createHash('sha256').update(`${ts}:${nonce}:${rawBody}`, 'utf8').digest('hex').slice(0, 16)
  const dedupKey = messageId ?? eventId ?? (nonce !== '' && ts !== '' ? `${ts}:${nonce}` : `fs_sig:${bodyFingerprint}`)
  return {
    provider: 'feishu',
    externalChatId: chatId,
    externalUserId: extUserId,
    ...(unionId !== undefined ? { externalUnionId: unionId } : {}),
    chatType,
    messageId,
    dedupKey,
    text,
  }
}

export function verifyDingTalkWebhook(
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
  cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['dingtalk']>,
  now = Date.now(),
): VerifiedWebhookMessage {
  const tsRaw = typeof headers['timestamp'] === 'string' ? headers['timestamp'].trim() : ''
  const signRaw = typeof headers['sign'] === 'string' ? headers['sign'].trim() : ''
  if (cfg.signSecret === undefined || cfg.signSecret === '') {
    throw new HttpError(403, 'dingtalk_sign_secret_not_configured')
  }
  const tsSec = parseTimestampSeconds(tsRaw)
  if (!Number.isFinite(tsSec) || Math.abs(now / 1000 - tsSec) > MAX_WEBHOOK_SKEW_SECONDS) {
    throw new HttpError(401, 'invalid_im_timestamp')
  }
  const expected = createHmac('sha256', cfg.signSecret).update(`${tsRaw}\n${cfg.signSecret}`, 'utf8').digest('base64')
  if (signRaw === '' || !safeTimingEqual(signRaw, expected)) {
    throw new HttpError(401, 'invalid_im_signature')
  }
  const payload = parsePlainJsonObject(rawBody)
  const chatId = typeof payload['conversationId'] === 'string' ? payload['conversationId'].trim() : ''
  const unionId = typeof payload['senderUnionId'] === 'string' && payload['senderUnionId'].trim() !== ''
    ? payload['senderUnionId'].trim()
    : undefined
  const extUserId = typeof payload['senderStaffId'] === 'string'
    ? payload['senderStaffId']
    : typeof payload['senderId'] === 'string'
      ? payload['senderId']
      : null
  const messageId = typeof payload['msgId'] === 'string' && payload['msgId'].trim() !== ''
    ? payload['msgId'].trim()
    : null
  // DingTalk legacy robot signature only covers timestamp+secret, never rawBody:
  // disallow synthetic approvalCallback injection over unsigned webhook bodies.
  const textObj = payload['text'] !== null && typeof payload['text'] === 'object' && !Array.isArray(payload['text'])
    ? payload['text'] as Record<string, unknown>
    : undefined
  const text = typeof textObj?.['content'] === 'string' ? textObj['content'].trim() : ''
  const sigFingerprint = createHash('sha256').update(`${tsRaw}:${signRaw}:${rawBody}`, 'utf8').digest('hex').slice(0, 16)
  const dedupKey = messageId !== null ? `dt:${messageId}` : `dt_sig:${sigFingerprint}`
  const convType = String(payload['conversationType'] ?? '').trim().toLowerCase()
  const chatType: 'p2p' | 'group' = convType === '' || convType === '1' || convType === 'p2p' || convType === 'single' ? 'p2p' : 'group'
  return {
    provider: 'dingtalk',
    externalChatId: chatId,
    externalUserId: extUserId,
    ...(unionId !== undefined ? { externalUnionId: unionId } : {}),
    chatType,
    messageId,
    dedupKey,
    text,
  }
}

export function verifyWeComWebhook(
  rawBody: string,
  query: URLSearchParams,
  cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['wecom']>,
  now = Date.now(),
): VerifiedWebhookMessage {
  const token = cfg.callbackToken ?? ''
  const aesKey = cfg.callbackAesKey ?? ''
  if (token === '' || aesKey === '' || cfg.corpId === undefined || cfg.corpId.trim() === '') {
    throw new HttpError(403, 'wecom_callback_not_configured')
  }
  const msgSig = (query.get('msg_signature') ?? '').trim()
  const timestamp = (query.get('timestamp') ?? '').trim()
  const nonce = (query.get('nonce') ?? '').trim()
  if (msgSig === '' || nonce === '') {
    throw new HttpError(401, 'missing_im_signature')
  }
  const tsSec = parseTimestampSeconds(timestamp)
  if (!Number.isFinite(tsSec) || Math.abs(now / 1000 - tsSec) > MAX_WEBHOOK_SKEW_SECONDS) {
    throw new HttpError(401, 'invalid_im_timestamp')
  }
  const echostr = query.get('echostr')
  if (echostr !== null && echostr !== '') {
    const expected = computeWeComSignature(token, timestamp, nonce, echostr)
    if (!safeTimingEqual(msgSig, expected)) throw new HttpError(401, 'invalid_im_signature')
    const plain = decryptWeComPayload(echostr, aesKey, cfg.corpId)
    return { provider: 'wecom', externalChatId: '', externalUserId: null, chatType: 'p2p', messageId: null, dedupKey: null, text: '', challenge: plain }
  }
  const outerXml = parseTopLevelWeComXml(rawBody)
  let encrypted = outerXml['Encrypt']
  if (encrypted === undefined && rawBody.trim().startsWith('{')) {
    const parsed = parsePlainJsonObject(rawBody, 'missing_wecom_encrypt')
    if (typeof parsed['Encrypt'] === 'string') encrypted = parsed['Encrypt']
  }
  if (encrypted === undefined || encrypted === '') {
    throw new HttpError(400, 'missing_wecom_encrypt')
  }
  const expected = computeWeComSignature(token, timestamp, nonce, encrypted)
  if (!safeTimingEqual(msgSig, expected)) throw new HttpError(401, 'invalid_im_signature')
  const decrypted = decryptWeComPayload(encrypted, aesKey, cfg.corpId)
  if (decrypted.trim().startsWith('{')) {
    const obj = parsePlainJsonObject(decrypted, 'invalid_wecom_payload')
    const messageId = typeof obj['MsgId'] === 'string' && obj['MsgId'].trim() !== '' ? obj['MsgId'].trim() : null
    const approvalCallback = parseApprovalCallbackValue(obj['approvalCallback'])
    const fromUserJson = typeof obj['FromUserName'] === 'string' ? obj['FromUserName'].trim() : ''
    const rawChatJson = typeof obj['ChatId'] === 'string' ? obj['ChatId'].trim() : ''
    const jsonChatType: 'p2p' | 'group' = rawChatJson !== '' && rawChatJson !== fromUserJson ? 'group' : 'p2p'
    return {
      provider: 'wecom',
      externalChatId: rawChatJson || fromUserJson,
      externalUserId: fromUserJson || null,
      chatType: jsonChatType,
      messageId,
      dedupKey: messageId ?? `${timestamp}:${nonce}:${msgSig.slice(0, 16)}`,
      text: typeof obj['Content'] === 'string' ? obj['Content'].trim() : '',
      ...(approvalCallback !== undefined ? { approvalCallback } : {}),
    }
  }
  const fields = parseTopLevelWeComXml(decrypted)
  const fromUser = (fields['FromUserName'] ?? '').trim()
  const rawChatXml = (fields['ChatId'] ?? '').trim()
  const chatId = rawChatXml || fromUser
  const xmlChatType: 'p2p' | 'group' = rawChatXml !== '' && rawChatXml !== fromUser ? 'group' : 'p2p'
  const messageId = fields['MsgId'] !== undefined && fields['MsgId'].trim() !== '' ? fields['MsgId'].trim() : null
  const text = (fields['Content'] ?? '').trim()
  const dedupKey = messageId ?? `${timestamp}:${nonce}:${msgSig.slice(0, 16)}`
  return { provider: 'wecom', externalChatId: chatId, externalUserId: fromUser || null, chatType: xmlChatType, messageId, dedupKey, text }
}

export function webhookToCanonicalEvent(msg: VerifiedWebhookMessage): CanonicalInboundEvent {
  return {
    provider: msg.provider,
    accountId: '',
    transportMode: 'webhook',
    kind: msg.approvalCallback !== undefined ? 'card_action' : 'message',
    chatType: msg.chatType,
    externalChatId: msg.externalChatId,
    threadId: '',
    sender: {
      externalUserId: msg.externalUserId ?? '',
      ...(msg.externalUnionId !== undefined ? { unionId: msg.externalUnionId } : {}),
    },
    messageId: msg.dedupKey ?? msg.messageId ?? '',
    text: msg.text,
    mentionedBot: true,
    ...(msg.approvalCallback !== undefined ? { cardAction: msg.approvalCallback } : {}),
    occurredAt: Date.now(),
  }
}

export function createWebhookSender(config: ServerConfig, fetchImpl: typeof fetch = fetch) {
  const tokenCache = new Map<string, { token: string; expiresAt: number }>()

  async function getFeishuAccessToken(
    cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['feishu']>,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (cfg.appId === undefined || cfg.appSecret === undefined) return undefined
    const cached = tokenCache.get('feishu')
    if (cached !== undefined && cached.expiresAt > Date.now() + 60_000) return cached.token
    const res = await fetchImpl(`${cfg.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
      redirect: 'error',
      signal: combineWebhookSignal(5_000, signal),
    })
    if (!res.ok) {
      discardResponseBody(res)
      return undefined
    }
    const data = await readBoundedJsonObject(res)
    const token = typeof data['tenant_access_token'] === 'string' ? data['tenant_access_token'] : ''
    const expire = typeof data['expire'] === 'number' && Number.isFinite(data['expire']) ? data['expire'] : 3600
    if (token === '') return undefined
    tokenCache.set('feishu', { token, expiresAt: Date.now() + Math.max(120, expire - 120) * 1000 })
    return token
  }

  async function getDingTalkAccessToken(
    cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['dingtalk']>,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (cfg.clientId === undefined || cfg.clientSecret === undefined) return undefined
    const cached = tokenCache.get('dingtalk')
    if (cached !== undefined && cached.expiresAt > Date.now() + 60_000) return cached.token
    const res = await fetchImpl(`${cfg.apiBase}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: cfg.clientId, appSecret: cfg.clientSecret }),
      redirect: 'error',
      signal: combineWebhookSignal(5_000, signal),
    })
    if (!res.ok) {
      discardResponseBody(res)
      return undefined
    }
    const data = await readBoundedJsonObject(res)
    const token = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    const expire = typeof data['expireIn'] === 'number' && Number.isFinite(data['expireIn']) ? data['expireIn'] : 3600
    if (token === '') return undefined
    tokenCache.set('dingtalk', { token, expiresAt: Date.now() + Math.max(120, expire - 120) * 1000 })
    return token
  }

  async function getWeComAccessToken(
    cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['wecom']>,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (cfg.corpId === undefined || cfg.secret === undefined) return undefined
    const cached = tokenCache.get('wecom')
    if (cached !== undefined && cached.expiresAt > Date.now() + 60_000) return cached.token
    const url = `${cfg.apiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpId)}&corpsecret=${encodeURIComponent(cfg.secret)}`
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      signal: combineWebhookSignal(5_000, signal),
    })
    if (!res.ok) {
      discardResponseBody(res)
      return undefined
    }
    const data = await readBoundedJsonObject(res)
    const token = typeof data['access_token'] === 'string' ? data['access_token'] : ''
    const expire = typeof data['expires_in'] === 'number' && Number.isFinite(data['expires_in']) ? data['expires_in'] : 3600
    if (token === '') return undefined
    tokenCache.set('wecom', { token, expiresAt: Date.now() + Math.max(120, expire - 120) * 1000 })
    return token
  }

  async function sendWebhookEnvelope(
    provider: ImProvider,
    externalChatId: string,
    envelope: SemanticOutboundEnvelope,
    signal?: AbortSignal,
  ): Promise<DeliveryOutcome> {
    const imCfg = config.imWebhook
    if (imCfg === undefined) return { outcome: 'permanent_error', errorCode: 'webhook_not_configured' }
    if (envelope.kind === 'progress' && envelope.notifyNonStreaming !== true) {
      return { outcome: 'sent' }
    }
    if (envelope.kind === 'attachment') {
      if (provider === 'feishu' && imCfg.feishu !== undefined && typeof envelope.dataBase64 === 'string' && envelope.dataBase64 !== '') {
        try {
          const token = await getFeishuAccessToken(imCfg.feishu, signal)
          if (token === undefined) return { outcome: 'retryable', errorCode: 'feishu_webhook_token_unavailable' }
          const rawBuf = Buffer.from(envelope.dataBase64, 'base64')
          const safeName = (envelope.fileName.split(/[\\/]/u).at(-1) ?? 'attachment').replace(/[\r\n\0]/gu, '').trim().slice(0, 180) || 'attachment'
          const classifyFeishuWebhookSend = async (sendRes: Response): Promise<DeliveryOutcome> => {
            if (sendRes.status === 429 || sendRes.status >= 500) {
              discardResponseBody(sendRes)
              return { outcome: 'retryable', errorCode: `feishu_${String(sendRes.status)}` }
            }
            const sendBody = await readBoundedJsonObject(sendRes)
            const code = Number(sendBody['code'] ?? (sendRes.ok ? 0 : -1))
            if (sendRes.ok && code === 0) return { outcome: 'sent' }
            if (code === 99991400) return { outcome: 'retryable', errorCode: `feishu_${String(code)}` }
            return { outcome: 'permanent_error', errorCode: `feishu_${String(code)}` }
          }
          if (envelope.mediaKind === 'image') {
            const form = buildMultipartFormData(
              [{ name: 'image_type', value: 'message' }],
              [{ name: 'image', fileName: safeName, contentType: envelope.mimeType || 'image/png', data: rawBuf }],
            )
            const upRes = await fetchImpl(`${imCfg.feishu.apiBase}/open-apis/im/v1/images`, {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': form.contentType },
              body: new Uint8Array(form.body),
              redirect: 'error',
              signal: combineWebhookSignal(20_000, signal),
            })
            const upData = await readBoundedJsonObject(upRes)
            const upCode = Number(upData['code'] ?? -1)
            const upPayload = upData['data'] !== null && typeof upData['data'] === 'object' ? upData['data'] as Record<string, unknown> : undefined
            const imageKey = typeof upPayload?.['image_key'] === 'string' ? upPayload['image_key'].trim() : ''
            if (!upRes.ok || upCode !== 0 || imageKey === '') {
              const retryable = upRes.status === 429 || upRes.status >= 500 || upCode === 99991400
              return { outcome: retryable ? 'retryable' : 'permanent_error', errorCode: `feishu_webhook_image_${String(upCode)}` }
            }
            const sendRes = await fetchImpl(`${imCfg.feishu.apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ receive_id: externalChatId, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) }),
              redirect: 'error',
              signal: combineWebhookSignal(10_000, signal),
            })
            return classifyFeishuWebhookSend(sendRes)
          }
          const dot = safeName.lastIndexOf('.')
          const ext = dot > 0 && dot < safeName.length - 1 ? safeName.slice(dot + 1).toLowerCase() : ''
          let feishuFileType = 'stream'
          if (ext === 'opus' || ext === 'mp4' || ext === 'pdf') feishuFileType = ext
          else if (ext === 'doc' || ext === 'docx') feishuFileType = 'doc'
          else if (ext === 'xls' || ext === 'xlsx') feishuFileType = 'xls'
          else if (ext === 'ppt' || ext === 'pptx') feishuFileType = 'ppt'
          const form = buildMultipartFormData(
            [{ name: 'file_type', value: feishuFileType }, { name: 'file_name', value: safeName }],
            [{ name: 'file', fileName: safeName, contentType: envelope.mimeType || 'application/octet-stream', data: rawBuf }],
          )
          const upRes = await fetchImpl(`${imCfg.feishu.apiBase}/open-apis/im/v1/files`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': form.contentType },
            body: new Uint8Array(form.body),
            redirect: 'error',
            signal: combineWebhookSignal(20_000, signal),
          })
          const upData = await readBoundedJsonObject(upRes)
          const upCode = Number(upData['code'] ?? -1)
          const upPayload = upData['data'] !== null && typeof upData['data'] === 'object' ? upData['data'] as Record<string, unknown> : undefined
          const fileKey = typeof upPayload?.['file_key'] === 'string' ? upPayload['file_key'].trim() : ''
          if (!upRes.ok || upCode !== 0 || fileKey === '') {
            const retryable = upRes.status === 429 || upRes.status >= 500 || upCode === 99991400
            return { outcome: retryable ? 'retryable' : 'permanent_error', errorCode: `feishu_webhook_file_${String(upCode)}` }
          }
          const sendRes = await fetchImpl(`${imCfg.feishu.apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ receive_id: externalChatId, msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) }),
            redirect: 'error',
            signal: combineWebhookSignal(10_000, signal),
          })
          return classifyFeishuWebhookSend(sendRes)
        } catch (err) {
          return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'webhook_attachment_error' }
        }
      }
      return { outcome: 'permanent_error', errorCode: 'webhook_attachment_unsupported' }
    }
    let title: string
    if (envelope.kind === 'ack') {
      title = 'DSMatrix'
    } else if ((envelope.kind === 'approval' || envelope.kind === 'takeover') && envelope.hideShortCodeHints === true) {
      title = ''
    } else {
      title = envelope.title
    }
    const actionUrl = envelope.kind === 'ack' || envelope.kind === 'progress' ? undefined : envelope.actionUrl
    const actionLink = actionUrl !== undefined && actionUrl !== '' && envelope.kind !== 'ack' && envelope.kind !== 'progress'
      ? formatActionLinkMarkdown(envelope.kind, actionUrl)
      : ''
    const isInteractiveQuestion = envelope.kind === 'approval'
      && envelope.allowedActions.includes('answer')
      && !envelope.allowedActions.includes('approve')
    let rawBody: string
    if (envelope.kind === 'ack') {
      rawBody = envelope.text
    } else if (envelope.kind === 'approval' || envelope.kind === 'takeover') {
      const hints = envelope.hideShortCodeHints === true
        ? ''
        : formatApprovalShortCodeHints(envelope.shortCode, envelope.allowedActions)
      rawBody = hints !== '' ? `${envelope.body}\n\n快捷回复：${hints}` : envelope.body
    } else {
      rawBody = envelope.body
    }
    try {
      if (provider === 'feishu' && imCfg.feishu !== undefined) {
        const token = await getFeishuAccessToken(imCfg.feishu, signal)
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (token !== undefined) headers['authorization'] = `Bearer ${token}`
        const feishuBody = formatMarkdownForFeishu(
          rawBody + (actionLink !== '' ? `\n\n${actionLink}` : ''),
        )
        const elements: Array<Record<string, unknown>> = [
          { tag: 'markdown', content: feishuBody },
        ]
        if ((envelope.kind === 'approval' || envelope.kind === 'takeover') && envelope.approvalId !== '' && !isInteractiveQuestion) {
          const btnDefs: Array<Record<string, unknown>> = []
          for (const act of envelope.allowedActions) {
            if (act === 'answer') continue
            const isDanger = act === 'deny' || act === 'cancel'
            const label = act === 'approve' ? '批准' : act === 'deny' ? '拒绝' : act === 'resume' ? '恢复执行' : '取消'
            btnDefs.push({
              tag: 'button',
              type: isDanger ? 'danger' : 'primary',
              text: { tag: 'plain_text', content: label },
              value: { approvalId: envelope.approvalId, action: act },
            })
          }
          if (btnDefs.length > 0) {
            elements.push({ tag: 'action', actions: btnDefs })
          }
        }
        const res = await fetchImpl(`${imCfg.feishu.apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            receive_id: externalChatId,
            msg_type: 'interactive',
            content: JSON.stringify({
              ...(title !== '' ? { header: { title: { tag: 'plain_text', content: title } } } : {}),
              elements,
            }),
          }),
          redirect: 'error',
          signal: combineWebhookSignal(5_000, signal),
        })
        discardResponseBody(res)
        return res.ok ? { outcome: 'sent' } : { outcome: res.status === 429 || res.status >= 500 ? 'retryable' : 'permanent_error', errorCode: `feishu_${String(res.status)}` }
      }
      if (provider === 'dingtalk' && imCfg.dingtalk !== undefined) {
        const token = await getDingTalkAccessToken(imCfg.dingtalk, signal)
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (token !== undefined) headers['x-acs-dingtalk-access-token'] = token
        const dingBody = formatMarkdownForDingTalk(
          rawBody + (actionLink !== '' ? `\n\n${actionLink}` : ''),
        )
        const res = await fetchImpl(`${imCfg.dingtalk.apiBase}/v1.0/robot/groupMessages/send`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            ...(imCfg.dingtalk.clientId !== undefined ? { robotCode: imCfg.dingtalk.clientId } : {}),
            openConversationId: externalChatId,
            msgKey: 'sampleMarkdown',
            msgParam: JSON.stringify({
              title: title || 'DSMatrix',
              text: dingBody,
            }),
          }),
          redirect: 'error',
          signal: combineWebhookSignal(5_000, signal),
        })
        discardResponseBody(res)
        return res.ok ? { outcome: 'sent' } : { outcome: res.status === 429 || res.status >= 500 ? 'retryable' : 'permanent_error', errorCode: `dingtalk_${String(res.status)}` }
      }
      if (provider === 'wecom' && imCfg.wecom !== undefined) {
        const token = await getWeComAccessToken(imCfg.wecom, signal)
        const qs = token !== undefined ? `?access_token=${encodeURIComponent(token)}` : ''
        const isGroupChat = externalChatId.startsWith('wr') || externalChatId.startsWith('chat_')
        const endpoint = isGroupChat
          ? `${imCfg.wecom.apiBase}/cgi-bin/appchat/send${qs}`
          : `${imCfg.wecom.apiBase}/cgi-bin/message/send${qs}`
        const titlePrefix = title !== '' ? `**${title}**\n` : ''
        const wecomBody = formatMarkdownForWeCom(
          `${titlePrefix}${rawBody}` + (actionLink !== '' ? `\n\n${actionLink}` : ''),
        )
        const bodyObj = isGroupChat
          ? {
              chatid: externalChatId,
              msgtype: 'markdown',
              markdown: { content: wecomBody },
            }
          : {
              touser: externalChatId,
              agentid: imCfg.wecom.agentId ?? '1000001',
              msgtype: 'markdown',
              markdown: { content: wecomBody },
            }
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodyObj),
          redirect: 'error',
          signal: combineWebhookSignal(5_000, signal),
        })
        discardResponseBody(res)
        return res.ok ? { outcome: 'sent' } : { outcome: res.status === 429 || res.status >= 500 ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(res.status)}` }
      }
      return { outcome: 'permanent_error', errorCode: 'provider_not_configured' }
    } catch (err) {
      return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'webhook_network_error' }
    }
  }

  return { sendWebhookEnvelope }
}

export type WebhookSender = ReturnType<typeof createWebhookSender>
