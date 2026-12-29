/**
 * Enterprise IM channel bindings (`im_channel_bindings`) and unified webhook
 * ingress/egress for Feishu, DingTalk, and WeCom (Phase 3).
 * Uses Node `node:crypto` exclusively for signature verification and AES decryption.
 * @module @dsmatrix/server/im-gateway
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  IM_BINDING_TARGET_KINDS,
  IM_PROVIDERS,
  type DecideApprovalRequestInput,
  type ImBindingTargetKind,
  type ImChannelBindingRecord,
  type ImProvider,
} from '@dsmatrix/protocol'
import type { ServerConfig } from './config.ts'
import { newId } from './crypto.ts'
import type { Db, Param } from './db.ts'
import { HttpError } from './http.ts'

const MAX_WEBHOOK_SKEW_SECONDS = 300
const DEFAULT_DEDUP_TTL_MS = 10 * 60_000

export interface ImChannelBindingRow {
  id: string
  tenant_id: string
  provider: ImProvider
  external_chat_id: string
  external_user_id: string | null
  target_kind: ImBindingTargetKind
  target_user_id: string
  target_device_id: string | null
  target_job_id: string | null
  enabled: number
  created_by: string | null
  created_at: number
  updated_at: number
}

export interface ImBindingInput {
  provider: ImProvider
  externalChatId: string
  externalUserId?: string | null
  targetKind: ImBindingTargetKind
  targetUserId: string
  targetDeviceId?: string | null
  targetJobId?: string | null
  enabled?: boolean
}

export interface InboundApprovalCallback {
  readonly approvalId: string
  readonly action: DecideApprovalRequestInput['action']
  readonly note?: string
}

export interface InboundImMessage {
  provider: ImProvider
  externalChatId: string
  externalUserId: string | null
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

function isUniqueConstraintError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown }
  if (rec.code === '23505' || rec.code === 'SQLITE_CONSTRAINT_UNIQUE' || rec.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return true
  }
  const msg = typeof rec.message === 'string' ? rec.message : ''
  return /UNIQUE constraint failed|duplicate key value violates unique constraint/iu.test(msg)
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
  // Verify every PKCS#7 padding byte matches `pad` to prevent padding-manipulation issues.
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

/**
 * Strictly parses direct child elements of a single `<xml>...</xml>` document while
 * skipping `<![CDATA[...]]>` interiors verbatim so message text inside `<Content>`
 * cannot smuggle sibling routing tags such as `<ChatId>`.
 */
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
        // Nested non-CDATA element inside a child element; scan to matching close of outer tag.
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
): InboundImMessage {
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
      messageId: null,
      dedupKey: null,
      text: '',
      challenge: payload['challenge'],
    }
  }

  const eventId = typeof headerObj?.['event_id'] === 'string' && headerObj['event_id'].trim() !== ''
    ? headerObj['event_id'].trim()
    : null

  // Interactive card action callback (approval decision via IM card).
  const actionObj = payload['action'] !== null && typeof payload['action'] === 'object' && !Array.isArray(payload['action'])
    ? payload['action'] as Record<string, unknown>
    : undefined
  const approvalCallback = parseApprovalCallbackValue(actionObj?.['value'])
  if (approvalCallback !== undefined) {
    const openChatId = typeof payload['open_chat_id'] === 'string' ? payload['open_chat_id'].trim() : ''
    const openId = typeof payload['open_id'] === 'string'
      ? payload['open_id'].trim()
      : (typeof payload['user_id'] === 'string' ? payload['user_id'].trim() : null)
    const callbackDedup = eventId ?? (nonce !== '' ? `${ts}:${nonce}` : `card:${approvalCallback.approvalId}:${approvalCallback.action}:${ts}`)
    return {
      provider: 'feishu',
      externalChatId: openChatId,
      externalUserId: openId || null,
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
  const extUserId = typeof senderId['open_id'] === 'string'
    ? senderId['open_id']
    : typeof senderId['user_id'] === 'string'
      ? senderId['user_id']
      : null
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
  const dedupKey = messageId ?? eventId ?? (nonce !== '' && ts !== '' ? `${ts}:${nonce}` : null)
  return { provider: 'feishu', externalChatId: chatId, externalUserId: extUserId, messageId, dedupKey, text }
}

export function verifyDingTalkWebhook(
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
  cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['dingtalk']>,
  now = Date.now(),
): InboundImMessage {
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
  const extUserId = typeof payload['senderStaffId'] === 'string'
    ? payload['senderStaffId']
    : typeof payload['senderId'] === 'string'
      ? payload['senderId']
      : null
  const messageId = typeof payload['msgId'] === 'string' && payload['msgId'].trim() !== ''
    ? payload['msgId'].trim()
    : null
  const approvalCallback = parseApprovalCallbackValue(payload['approvalCallback'])
  const textObj = payload['text'] !== null && typeof payload['text'] === 'object' && !Array.isArray(payload['text'])
    ? payload['text'] as Record<string, unknown>
    : undefined
  const text = typeof textObj?.['content'] === 'string' ? textObj['content'].trim() : ''
  const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex').slice(0, 16)
  const dedupKey = messageId ?? `${tsRaw}:${bodyHash}`
  return {
    provider: 'dingtalk',
    externalChatId: chatId,
    externalUserId: extUserId,
    messageId,
    dedupKey,
    text,
    ...(approvalCallback !== undefined ? { approvalCallback } : {}),
  }
}

export function verifyWeComWebhook(
  rawBody: string,
  query: URLSearchParams,
  cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['wecom']>,
  now = Date.now(),
): InboundImMessage {
  const token = cfg.callbackToken ?? ''
  const aesKey = cfg.callbackAesKey ?? ''
  if (token === '' || aesKey === '' || cfg.corpId === undefined || cfg.corpId.trim() === '') {
    throw new HttpError(403, 'wecom_callback_not_configured')
  }
  const msgSig = (query.get('msg_signature') ?? '').trim()
  const timestamp = (query.get('timestamp') ?? '').trim()
  const nonce = (query.get('nonce') ?? '').trim()
  const tsSec = parseTimestampSeconds(timestamp)
  if (!Number.isFinite(tsSec) || Math.abs(now / 1000 - tsSec) > MAX_WEBHOOK_SKEW_SECONDS) {
    throw new HttpError(401, 'invalid_im_timestamp')
  }
  const echostr = query.get('echostr')
  if (echostr !== null && echostr !== '') {
    const expected = computeWeComSignature(token, timestamp, nonce, echostr)
    if (!safeTimingEqual(msgSig, expected)) throw new HttpError(401, 'invalid_im_signature')
    const plain = decryptWeComPayload(echostr, aesKey, cfg.corpId)
    return { provider: 'wecom', externalChatId: '', externalUserId: null, messageId: null, dedupKey: null, text: '', challenge: plain }
  }
  const outerXml = parseTopLevelWeComXml(rawBody)
  let encrypted = outerXml['Encrypt']
  if (encrypted === undefined && rawBody.trim().startsWith('{')) {
    const parsed = parsePlainJsonObject(rawBody, 'missing_wecom_encrypt')
    if (typeof parsed['Encrypt'] === 'string') {
      encrypted = parsed['Encrypt']
    }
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
    return {
      provider: 'wecom',
      externalChatId: String(obj['ChatId'] ?? obj['FromUserName'] ?? '').trim(),
      externalUserId: typeof obj['FromUserName'] === 'string' ? obj['FromUserName'] : null,
      messageId,
      dedupKey: messageId ?? `${timestamp}:${nonce}:${msgSig.slice(0, 16)}`,
      text: typeof obj['Content'] === 'string' ? obj['Content'].trim() : '',
      ...(approvalCallback !== undefined ? { approvalCallback } : {}),
    }
  }
  const fields = parseTopLevelWeComXml(decrypted)
  const fromUser = (fields['FromUserName'] ?? '').trim()
  const chatId = (fields['ChatId'] ?? fromUser).trim()
  const messageId = fields['MsgId'] !== undefined && fields['MsgId'].trim() !== '' ? fields['MsgId'].trim() : null
  const text = (fields['Content'] ?? '').trim()
  const dedupKey = messageId ?? `${timestamp}:${nonce}:${msgSig.slice(0, 16)}`
  return { provider: 'wecom', externalChatId: chatId, externalUserId: fromUser || null, messageId, dedupKey, text }
}

export interface ImGatewayOptions {
  readonly redactText?: (text: string) => string
}

export function createImGateway(
  db: Db,
  tenantId: string,
  config: ServerConfig,
  fetchImpl: typeof fetch = fetch,
  options: ImGatewayOptions = {},
) {
  const tokenCache = new Map<string, { token: string; expiresAt: number }>()

  async function hydrateBindings(rows: readonly ImChannelBindingRow[]): Promise<ImChannelBindingRecord[]> {
    if (rows.length === 0) return []
    const userIds = [...new Set(rows.map((r) => r.target_user_id))]
    const deviceIds = [...new Set(rows.map((r) => r.target_device_id).filter((v): v is string => v !== null))]
    const jobIds = [...new Set(rows.map((r) => r.target_job_id).filter((v): v is string => v !== null))]

    const userNames = new Map<string, string>()
    if (userIds.length > 0) {
      const ph = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const uRows = await db.all<{ id: string; name: string }>(
        `SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...userIds],
      )
      for (const u of uRows) userNames.set(u.id, u.name)
    }
    const deviceNames = new Map<string, string>()
    if (deviceIds.length > 0) {
      const ph = deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const dRows = await db.all<{ id: string; hostname: string }>(
        `SELECT id, hostname FROM devices WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...deviceIds],
      )
      for (const d of dRows) deviceNames.set(d.id, d.hostname)
    }
    const jobNames = new Map<string, string>()
    if (jobIds.length > 0) {
      const ph = jobIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const jRows = await db.all<{ id: string; name: string }>(
        `SELECT id, name FROM scheduled_jobs WHERE tenant_id = $1 AND id IN (${ph})`,
        [tenantId, ...jobIds],
      )
      for (const j of jRows) jobNames.set(j.id, j.name)
    }
    return rows.map((row) => {
      const targetUserName = userNames.get(row.target_user_id)
      const targetDeviceName = row.target_device_id !== null ? (deviceNames.get(row.target_device_id) ?? null) : null
      const targetJobName = row.target_job_id !== null ? (jobNames.get(row.target_job_id) ?? null) : null
      return {
        id: row.id,
        provider: row.provider,
        externalChatId: row.external_chat_id,
        externalUserId: row.external_user_id,
        targetKind: row.target_kind,
        targetUserId: row.target_user_id,
        ...(targetUserName !== undefined ? { targetUserName } : {}),
        targetDeviceId: row.target_device_id,
        targetDeviceName,
        targetJobId: row.target_job_id,
        targetJobName,
        enabled: row.enabled !== 0,
        createdBy: row.created_by,
        createdAt: new Date(Number(row.created_at)).toISOString(),
        updatedAt: new Date(Number(row.updated_at)).toISOString(),
      }
    })
  }

  async function listBindings(provider?: ImProvider): Promise<ImChannelBindingRecord[]> {
    const params: Param[] = [tenantId]
    let where = 'WHERE tenant_id = $1'
    if (provider !== undefined) {
      params.push(provider)
      where += ` AND provider = $${String(params.length)}`
    }
    const rows = await db.all<ImChannelBindingRow>(
      `SELECT * FROM im_channel_bindings ${where} ORDER BY updated_at DESC LIMIT 200`,
      params,
    )
    return hydrateBindings(rows)
  }

  async function findActiveBindingsForUser(userId: string): Promise<ImChannelBindingRow[]> {
    return db.all<ImChannelBindingRow>(
      'SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND target_user_id = $2 AND enabled = 1 ORDER BY updated_at DESC LIMIT 20',
      [tenantId, userId],
    )
  }

  async function findActiveBindingsForJob(jobId: string): Promise<ImChannelBindingRow[]> {
    return db.all<ImChannelBindingRow>(
      "SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND target_kind = 'service_job' AND target_job_id = $2 AND enabled = 1 ORDER BY updated_at DESC LIMIT 20",
      [tenantId, jobId],
    )
  }

  async function disableBindingsForUser(userId: string, now = Date.now()): Promise<number> {
    return db.run(
      'UPDATE im_channel_bindings SET enabled = 0, updated_at = $1 WHERE tenant_id = $2 AND target_user_id = $3 AND enabled = 1',
      [now, tenantId, userId],
    )
  }

  async function recordWebhookDedup(provider: ImProvider, dedupKey: string, ttlMs = DEFAULT_DEDUP_TTL_MS, now = Date.now()): Promise<boolean> {
    const normalized = dedupKey.trim().slice(0, 256)
    if (normalized === '') return true
    await db.run(
      'DELETE FROM im_webhook_dedup WHERE tenant_id = $1 AND expires_at <= $2',
      [tenantId, now],
    )
    const expiresAt = now + ttlMs
    const inserted = await db.run(
      `INSERT INTO im_webhook_dedup (tenant_id, provider, dedup_key, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, provider, dedup_key) DO NOTHING`,
      [tenantId, provider, normalized, expiresAt],
    )
    return inserted === 1
  }

  async function getBinding(id: string): Promise<ImChannelBindingRecord | undefined> {
    const row = await db.get<ImChannelBindingRow>(
      'SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    )
    if (row === undefined) return undefined
    const [hydrated] = await hydrateBindings([row])
    return hydrated
  }

  async function resolveBinding(provider: ImProvider, externalChatId: string): Promise<ImChannelBindingRow | undefined> {
    return db.get<ImChannelBindingRow>(
      'SELECT * FROM im_channel_bindings WHERE tenant_id = $1 AND provider = $2 AND external_chat_id = $3 AND enabled = 1',
      [tenantId, provider, externalChatId],
    )
  }

  async function hasAnyBinding(provider: ImProvider, externalChatId: string): Promise<boolean> {
    const row = await db.get<{ id: string }>(
      'SELECT id FROM im_channel_bindings WHERE tenant_id = $1 AND provider = $2 AND external_chat_id = $3',
      [tenantId, provider, externalChatId],
    )
    return row !== undefined
  }

  async function saveBinding(input: ImBindingInput, actorId: string | null, existingId?: string, now = Date.now()): Promise<ImChannelBindingRecord> {
    if (!(IM_PROVIDERS as readonly string[]).includes(input.provider)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    if (!(IM_BINDING_TARGET_KINDS as readonly string[]).includes(input.targetKind)) {
      throw new HttpError(400, 'invalid_target_kind')
    }
    const externalChatId = input.externalChatId.trim()
    if (externalChatId === '' || externalChatId.length > 256) {
      throw new HttpError(400, 'invalid_external_chat_id')
    }
    const targetDeviceId = input.targetDeviceId !== undefined && input.targetDeviceId !== null && input.targetDeviceId.trim() !== ''
      ? input.targetDeviceId.trim()
      : null
    const targetJobId = input.targetJobId !== undefined && input.targetJobId !== null && input.targetJobId.trim() !== ''
      ? input.targetJobId.trim()
      : null
    if (input.targetKind === 'computer_node' && targetDeviceId === null) {
      throw new HttpError(400, 'target_device_required')
    }
    if (input.targetKind === 'service_job' && targetJobId === null) {
      throw new HttpError(400, 'target_job_required')
    }
    let targetUserId = input.targetUserId.trim()
    if (targetJobId !== null) {
      const jobRow = await db.get<{ id: string; source_kind: string; owner_user_id: string }>(
        'SELECT id, source_kind, owner_user_id FROM scheduled_jobs WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetJobId],
      )
      if (jobRow === undefined || jobRow.source_kind !== 'managed') {
        throw new HttpError(400, 'invalid_im_binding', 'target job must be an existing managed scheduled job')
      }
      if (input.targetKind === 'service_job' && targetUserId === '') {
        const svcRow = await db.get<{ id: string; owner_user_id: string | null }>(
          'SELECT id, owner_user_id FROM users WHERE tenant_id = $1 AND id = $2',
          [tenantId, jobRow.owner_user_id],
        )
        const ownerId = svcRow?.owner_user_id?.trim() ?? ''
        if (ownerId === '') {
          throw new HttpError(400, 'service_account_owner_required', 'service account has no active human owner')
        }
        targetUserId = ownerId
      }
    }
    if (targetUserId === '') throw new HttpError(400, 'invalid_target_user')
    const userRow = await db.get<{ id: string; account_kind: string; status: string; role: string }>(
      'SELECT id, account_kind, status, role FROM users WHERE tenant_id = $1 AND id = $2',
      [tenantId, targetUserId],
    )
    if (userRow === undefined) throw new HttpError(404, 'user_not_found')
    if (
      userRow.account_kind !== 'human'
      || userRow.status !== 'active'
      || userRow.role === 'secadmin'
      || userRow.role === 'auditor'
    ) {
      throw new HttpError(400, 'invalid_target_user', 'IM binding target user must be an active non-secadmin, non-auditor human member')
    }

    if (targetDeviceId !== null) {
      const devRow = await db.get<{ id: string; user_id: string; status: string }>(
        'SELECT id, user_id, status FROM devices WHERE tenant_id = $1 AND id = $2',
        [tenantId, targetDeviceId],
      )
      if (devRow === undefined || devRow.status !== 'active') {
        throw new HttpError(400, 'target_device_not_found', 'target device not found or revoked')
      }
      if (devRow.user_id !== targetUserId) {
        throw new HttpError(400, 'invalid_im_binding', 'target device does not belong to target user')
      }
    }

    const externalUserId = input.externalUserId !== undefined && input.externalUserId !== null && input.externalUserId.trim() !== ''
      ? input.externalUserId.trim().slice(0, 256)
      : null
    const enabled = input.enabled === false ? 0 : 1

    try {
      if (existingId !== undefined) {
        const updated = await db.run(
          `UPDATE im_channel_bindings
           SET provider = $1, external_chat_id = $2, external_user_id = $3,
               target_kind = $4, target_user_id = $5, target_device_id = $6, target_job_id = $7,
               enabled = $8, updated_at = $9
           WHERE tenant_id = $10 AND id = $11`,
          [
            input.provider, externalChatId, externalUserId,
            input.targetKind, targetUserId, targetDeviceId, targetJobId,
            enabled, now, tenantId, existingId,
          ],
        )
        if (updated !== 1) throw new HttpError(404, 'im_binding_not_found')
        const out = await getBinding(existingId)
        if (out === undefined) throw new Error('failed to reload updated im binding')
        return out
      }

      const id = newId('imb')
      await db.run(
        `INSERT INTO im_channel_bindings (
           id, tenant_id, provider, external_chat_id, external_user_id,
           target_kind, target_user_id, target_device_id, target_job_id,
           enabled, created_by, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
        [
          id, tenantId, input.provider, externalChatId, externalUserId,
          input.targetKind, targetUserId, targetDeviceId, targetJobId,
          enabled, actorId, now,
        ],
      )
      const out = await getBinding(id)
      if (out === undefined) throw new Error('failed to reload created im binding')
      return out
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new HttpError(409, 'im_binding_conflict', 'this provider chat is already bound')
      }
      throw err
    }
  }

  async function deleteBinding(id: string): Promise<boolean> {
    const deleted = await db.run('DELETE FROM im_channel_bindings WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    return deleted === 1
  }

  async function getFeishuAccessToken(cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['feishu']>): Promise<string | undefined> {
    if (cfg.appId === undefined || cfg.appSecret === undefined) return undefined
    const cached = tokenCache.get('feishu')
    if (cached !== undefined && cached.expiresAt > Date.now() + 60_000) return cached.token
    const res = await fetchImpl(`${cfg.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return undefined
    const data = await res.json().catch(() => ({})) as Record<string, unknown>
    const token = typeof data['tenant_access_token'] === 'string' ? data['tenant_access_token'] : ''
    const expire = typeof data['expire'] === 'number' && Number.isFinite(data['expire']) ? data['expire'] : 3600
    if (token === '') return undefined
    tokenCache.set('feishu', { token, expiresAt: Date.now() + Math.max(120, expire - 120) * 1000 })
    return token
  }

  async function getDingTalkAccessToken(cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['dingtalk']>): Promise<string | undefined> {
    if (cfg.clientId === undefined || cfg.clientSecret === undefined) return undefined
    const cached = tokenCache.get('dingtalk')
    if (cached !== undefined && cached.expiresAt > Date.now() + 60_000) return cached.token
    const res = await fetchImpl(`${cfg.apiBase}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: cfg.clientId, appSecret: cfg.clientSecret }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return undefined
    const data = await res.json().catch(() => ({})) as Record<string, unknown>
    const token = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    const expire = typeof data['expireIn'] === 'number' && Number.isFinite(data['expireIn']) ? data['expireIn'] : 3600
    if (token === '') return undefined
    tokenCache.set('dingtalk', { token, expiresAt: Date.now() + Math.max(120, expire - 120) * 1000 })
    return token
  }

  async function getWeComAccessToken(cfg: NonNullable<NonNullable<ServerConfig['imWebhook']>['wecom']>): Promise<string | undefined> {
    if (cfg.corpId === undefined || cfg.secret === undefined) return undefined
    const cached = tokenCache.get('wecom')
    if (cached !== undefined && cached.expiresAt > Date.now() + 60_000) return cached.token
    const url = `${cfg.apiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpId)}&corpsecret=${encodeURIComponent(cfg.secret)}`
    const res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(5_000) })
    if (!res.ok) return undefined
    const data = await res.json().catch(() => ({})) as Record<string, unknown>
    const token = typeof data['access_token'] === 'string' ? data['access_token'] : ''
    const expire = typeof data['expires_in'] === 'number' && Number.isFinite(data['expires_in']) ? data['expires_in'] : 3600
    if (token === '') return undefined
    tokenCache.set('wecom', { token, expiresAt: Date.now() + Math.max(120, expire - 120) * 1000 })
    return token
  }

  async function sendNotification(
    provider: ImProvider,
    externalChatId: string,
    payload: { title: string; body: string; actionUrl?: string; kind: 'approval' | 'run_result' | 'takeover'; approvalId?: string; lang?: 'zh' | 'en' },
  ): Promise<boolean> {
    const imCfg = config.imWebhook
    if (imCfg === undefined) return false
    const safeTitle = options.redactText !== undefined ? options.redactText(payload.title) : payload.title
    const safeBody = options.redactText !== undefined ? options.redactText(payload.body) : payload.body
    try {
      if (provider === 'feishu' && imCfg.feishu !== undefined) {
        const token = await getFeishuAccessToken(imCfg.feishu)
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (token !== undefined) headers['authorization'] = `Bearer ${token}`
        const elements: Array<Record<string, unknown>> = [
          { tag: 'markdown', content: safeBody + (payload.actionUrl !== undefined ? `\n\n${payload.actionUrl}` : '') },
        ]
        if (payload.kind === 'approval' && payload.approvalId !== undefined && payload.approvalId !== '') {
          const isEn = payload.lang === 'en'
          elements.push({
            tag: 'action',
            actions: [
              {
                tag: 'button',
                type: 'primary',
                text: { tag: 'plain_text', content: isEn ? 'Approve' : '批准' },
                value: { approvalId: payload.approvalId, action: 'approve' },
              },
              {
                tag: 'button',
                type: 'danger',
                text: { tag: 'plain_text', content: isEn ? 'Deny' : '拒绝' },
                value: { approvalId: payload.approvalId, action: 'deny' },
              },
            ],
          })
        }
        const res = await fetchImpl(`${imCfg.feishu.apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            receive_id: externalChatId,
            msg_type: 'interactive',
            content: JSON.stringify({
              header: { title: { tag: 'plain_text', content: safeTitle } },
              elements,
            }),
          }),
          signal: AbortSignal.timeout(5_000),
        })
        return res.ok
      }
      if (provider === 'dingtalk' && imCfg.dingtalk !== undefined) {
        const token = await getDingTalkAccessToken(imCfg.dingtalk)
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (token !== undefined) headers['x-acs-dingtalk-access-token'] = token
        const res = await fetchImpl(`${imCfg.dingtalk.apiBase}/v1.0/robot/groupMessages/send`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            ...(imCfg.dingtalk.clientId !== undefined ? { robotCode: imCfg.dingtalk.clientId } : {}),
            openConversationId: externalChatId,
            msgKey: 'sampleMarkdown',
            msgParam: JSON.stringify({
              title: safeTitle,
              text: safeBody + (payload.actionUrl !== undefined ? `\n\n${payload.actionUrl}` : ''),
            }),
          }),
          signal: AbortSignal.timeout(5_000),
        })
        return res.ok
      }
      if (provider === 'wecom' && imCfg.wecom !== undefined) {
        const token = await getWeComAccessToken(imCfg.wecom)
        const qs = token !== undefined ? `?access_token=${encodeURIComponent(token)}` : ''
        const isGroupChat = externalChatId.startsWith('wr') || externalChatId.startsWith('chat_')
        const endpoint = isGroupChat
          ? `${imCfg.wecom.apiBase}/cgi-bin/appchat/send${qs}`
          : `${imCfg.wecom.apiBase}/cgi-bin/message/send${qs}`
        const bodyObj = isGroupChat
          ? {
              chatid: externalChatId,
              msgtype: 'markdown',
              markdown: { content: `**${safeTitle}**\n${safeBody}` + (payload.actionUrl !== undefined ? `\n${payload.actionUrl}` : '') },
            }
          : {
              touser: externalChatId,
              agentid: imCfg.wecom.agentId ?? '1000001',
              msgtype: 'markdown',
              markdown: { content: `**${safeTitle}**\n${safeBody}` + (payload.actionUrl !== undefined ? `\n${payload.actionUrl}` : '') },
            }
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodyObj),
          signal: AbortSignal.timeout(5_000),
        })
        return res.ok
      }
    } catch (err) {
      console.warn('[im-gateway] notification delivery failed:', provider, err instanceof Error ? err.message : String(err))
    }
    return false
  }

  return {
    listBindings,
    findActiveBindingsForUser,
    findActiveBindingsForJob,
    disableBindingsForUser,
    recordWebhookDedup,
    getBinding,
    resolveBinding,
    hasAnyBinding,
    saveBinding,
    deleteBinding,
    sendNotification,
  }
}

export type ImGateway = ReturnType<typeof createImGateway>
