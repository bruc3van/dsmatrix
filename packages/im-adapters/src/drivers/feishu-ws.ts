/**
 * Official Feishu / Lark WebSocket long-connection driver (zero third-party runtime deps).
 * Implements:
 * - Device-flow QR app registration (`/oauth/v1/app/registration`) with automatic
 *   `tenant_brand` switch between `feishu` and `lark`, returning switched endpoints
 * - Zero-dependency `pbbp2` protobuf framing over RFC 6455 binary WebSocket with
 *   bounds-checked decoding, fragment total-byte caps, pong watchdog, and reconnect loop
 * - Inbound `im.message.receive_v1` (fail-closed `chatType`, exact bot `open_id` mention
 *   check, empty non-text filter, `union_id`, `thread_id`) and `card.action.trigger`
 * - Interactive card rendering, in-place `PATCH` streaming, and in-thread replies
 * - `listGroups()` and strict `doctor()` readiness diagnostics
 * @module @dsmatrix/im-adapters/drivers/feishu-ws
 */

import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { assertSafeImEndpointUrl } from '../endpoint-guard.ts'
import { formatApprovalShortCodeHints, formatMarkdownForProvider } from '../markdown.ts'
import { adapterHttpRequest, buildMultipartFormData, connectAdapterWebSocket, type AdapterWebSocket } from '../transport.ts'
import { downloadFeishuInboundMedia, extractFeishuMessageContent, tryParseFeishuObject as tryParseJsonObject } from './feishu-media.ts'
import { isMediaDownloadAborted } from './inbound-driver-media.ts'
import {
  assertNever,
  type AccountConnection,
  type ApprovalActionName,
  type CanonicalInboundEvent,
  type DeliveryOutcome,
  type DoctorIssue,
  type DoctorReport,
  type ImChannelCapabilities,
  type ImChannelDriver,
  type OutboundTarget,
  type ProvisionPollResult,
  type ProvisionSession,
  type SemanticOutboundEnvelope,
} from '../types.ts'

export type FeishuPlatform = 'feishu' | 'lark'

const DEFAULT_HOSTS: Readonly<Record<FeishuPlatform, { api: string; accounts: string }>> = {
  feishu: { api: 'https://open.feishu.cn', accounts: 'https://accounts.feishu.cn' },
  lark: { api: 'https://open.larksuite.com', accounts: 'https://accounts.larksuite.com' },
}

const REQUIRED_SCOPES = [
  'im:message:send_as_bot',
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:resource',
]
const RESOURCE_READ_SCOPES = [
  'im:message:readonly',
  'im:message',
  'im:message.history:readonly',
]
const REQUESTED_SCOPES = [
  ...REQUIRED_SCOPES,
  'im:message:readonly',
  'application:application.app_version:readonly',
  'im:chat:read',
  'im:message.reactions:write_only',
]
const RECEIVE_EVENT = 'im.message.receive_v1'
const CARD_CALLBACK = 'card.action.trigger'

const FRAME_CONTROL = 0
const FRAME_DATA = 1
const MAX_FRAME_PARTS = 32
const MAX_FRAME_BYTES = 4 * 1024 * 1024
const MAX_PENDING_FRAMES = 64
const FRAME_FRAGMENT_TTL_MS = 60_000
const MAX_STREAM_CARDS = 256
const MAX_PROVISION_SESSIONS = 256
const CARD_ACK_DEADLINE_MS = 2_500
const DEFAULT_PING_INTERVAL_MS = 120_000
const MIN_PING_INTERVAL_MS = 10_000
const MAX_PING_INTERVAL_MS = 600_000
const PONG_TIMEOUT_MS = 30_000
const DEFAULT_REGISTRATION_EXPIRY_S = 600
const DEFAULT_REGISTRATION_SOURCE = 'dsmatrix'

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const MAX_INBOUND_REACTIONS = 512

const FEISHU_CAPABILITIES: ImChannelCapabilities = {
  scopes: ['tenant'],
  provisionModes: ['reuse_identity', 'qr', 'credentials'],
  streamingMode: 'card_patch',
  supportsTyping: false,
  supportsAttachments: true,
  maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  interactiveButtons: true,
  proactivePush: true,
  listGroups: true,
  supportsThreads: true,
  maxTextBytes: 24_000,
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency pbbp2 Protobuf codec (Header & Frame)
// ---------------------------------------------------------------------------

interface PbHeader {
  key: string
  value: string
}

interface PbFrame {
  seqId: bigint
  logId: bigint
  service: number
  method: number
  headers: PbHeader[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Buffer
  logIdNew?: string
}

function encodeVarint(raw: bigint): Buffer {
  let n = BigInt.asUintN(64, raw)
  const out: number[] = []
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n))
    n >>= 7n
  }
  out.push(Number(n))
  return Buffer.from(out)
}

function encodeFieldTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint(BigInt((fieldNumber << 3) | wireType))
}

function encodeBytesField(fieldNumber: number, data: Buffer): Buffer {
  return Buffer.concat([encodeFieldTag(fieldNumber, 2), encodeVarint(BigInt(data.byteLength)), data])
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'))
}

function encodeHeader(h: PbHeader): Buffer {
  return Buffer.concat([encodeStringField(1, h.key), encodeStringField(2, h.value)])
}

function encodePbFrame(frame: PbFrame): Buffer {
  const parts: Buffer[] = [
    encodeFieldTag(1, 0), encodeVarint(frame.seqId),
    encodeFieldTag(2, 0), encodeVarint(frame.logId),
    encodeFieldTag(3, 0), encodeVarint(BigInt(frame.service)),
    encodeFieldTag(4, 0), encodeVarint(BigInt(frame.method)),
  ]
  for (const h of frame.headers) {
    parts.push(encodeBytesField(5, encodeHeader(h)))
  }
  if (frame.payloadEncoding !== undefined) parts.push(encodeStringField(6, frame.payloadEncoding))
  if (frame.payloadType !== undefined) parts.push(encodeStringField(7, frame.payloadType))
  if (frame.payload !== undefined && frame.payload.byteLength > 0) parts.push(encodeBytesField(8, frame.payload))
  if (frame.logIdNew !== undefined) parts.push(encodeStringField(9, frame.logIdNew))
  return Buffer.concat(parts)
}

function readVarint(buf: Buffer, offset: number): { value: bigint; next: number } {
  let result = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.byteLength) {
    const byte = buf[pos] ?? 0
    pos += 1
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: result, next: pos }
    shift += 7n
    if (shift >= 70n) throw new Error('pb_varint_overflow')
  }
  throw new Error('pb_varint_truncated')
}

function skipUnknownField(buf: Buffer, wireType: number, offset: number): number {
  let next: number
  if (wireType === 0) {
    next = readVarint(buf, offset).next
  } else if (wireType === 1) {
    next = offset + 8
  } else if (wireType === 5) {
    next = offset + 4
  } else if (wireType === 2) {
    const len = readVarint(buf, offset)
    next = len.next + Number(len.value)
  } else {
    throw new Error(`pb_unknown_wire_type:${String(wireType)}`)
  }
  if (!Number.isSafeInteger(next) || next < offset || next > buf.byteLength) {
    throw new Error('pb_field_truncated')
  }
  return next
}

function decodeHeader(buf: Buffer): PbHeader {
  let key = ''
  let value = ''
  let pos = 0
  while (pos < buf.byteLength) {
    const tag = readVarint(buf, pos)
    pos = tag.next
    const fieldNumber = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)
    if (wireType === 2 && (fieldNumber === 1 || fieldNumber === 2)) {
      const len = readVarint(buf, pos)
      const end = len.next + Number(len.value)
      if (!Number.isSafeInteger(end) || end > buf.byteLength) throw new Error('pb_header_truncated')
      const str = buf.subarray(len.next, end).toString('utf8')
      if (fieldNumber === 1) key = str
      else value = str
      pos = end
    } else {
      pos = skipUnknownField(buf, wireType, pos)
    }
  }
  return { key, value }
}

function decodePbFrame(buf: Buffer): PbFrame {
  let seqId = 0n
  let logId = 0n
  let service = 0
  let method = 0
  const headers: PbHeader[] = []
  let payloadEncoding: string | undefined
  let payloadType: string | undefined
  let payload: Buffer | undefined
  let logIdNew: string | undefined

  let pos = 0
  while (pos < buf.byteLength) {
    const tag = readVarint(buf, pos)
    pos = tag.next
    const fieldNumber = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)
    if (wireType === 0 && (fieldNumber === 1 || fieldNumber === 2 || fieldNumber === 3 || fieldNumber === 4)) {
      const val = readVarint(buf, pos)
      pos = val.next
      if (fieldNumber === 1) seqId = val.value
      else if (fieldNumber === 2) logId = val.value
      else if (fieldNumber === 3) service = Number(BigInt.asIntN(32, val.value))
      else method = Number(BigInt.asIntN(32, val.value))
    } else if (wireType === 2 && fieldNumber >= 5 && fieldNumber <= 9) {
      const len = readVarint(buf, pos)
      const end = len.next + Number(len.value)
      if (!Number.isSafeInteger(end) || end > buf.byteLength) throw new Error('pb_frame_truncated')
      const slice = buf.subarray(len.next, end)
      pos = end
      if (fieldNumber === 5) headers.push(decodeHeader(slice))
      else if (fieldNumber === 6) payloadEncoding = slice.toString('utf8')
      else if (fieldNumber === 7) payloadType = slice.toString('utf8')
      else if (fieldNumber === 8) payload = Buffer.from(slice)
      else logIdNew = slice.toString('utf8')
    } else {
      pos = skipUnknownField(buf, wireType, pos)
    }
  }
  return {
    seqId,
    logId,
    service,
    method,
    headers,
    ...(payloadEncoding !== undefined ? { payloadEncoding } : {}),
    ...(payloadType !== undefined ? { payloadType } : {}),
    ...(payload !== undefined ? { payload } : {}),
    ...(logIdNew !== undefined ? { logIdNew } : {}),
  }
}

// ---------------------------------------------------------------------------
// Helpers: endpoints, addons, JSON parsing, cards
// ---------------------------------------------------------------------------

function normalizePlatform(raw: string | undefined): FeishuPlatform {
  return raw?.trim().toLowerCase() === 'lark' ? 'lark' : 'feishu'
}

function clampPingIntervalMs(rawSeconds: number): number {
  if (!Number.isFinite(rawSeconds) || rawSeconds <= 0) return DEFAULT_PING_INTERVAL_MS
  return Math.min(MAX_PING_INTERVAL_MS, Math.max(MIN_PING_INTERVAL_MS, Math.round(rawSeconds * 1000)))
}

function resolveFeishuEndpoints(
  platform: FeishuPlatform,
  endpoints?: Record<string, string>,
): { apiBase: string; accountsBase: string; feishuAccountsBase: string; larkApiBase: string; larkAccountsBase: string } {
  const feishuApi = endpoints?.['apiBase']?.trim() || DEFAULT_HOSTS.feishu.api
  const feishuAccounts = endpoints?.['accountsBase']?.trim() || DEFAULT_HOSTS.feishu.accounts
  const larkApi = endpoints?.['larkApiBase']?.trim() || DEFAULT_HOSTS.lark.api
  const larkAccounts = endpoints?.['larkAccountsBase']?.trim() || DEFAULT_HOSTS.lark.accounts

  const safeUrl = (raw: string): string => assertSafeImEndpointUrl(raw, { allowedProtocols: ['https:'] }).href.replace(/\/+$/u, '')
  const resolvedFeishuApi = safeUrl(feishuApi)
  const resolvedFeishuAccounts = safeUrl(feishuAccounts)
  const resolvedLarkApi = safeUrl(larkApi)
  const resolvedLarkAccounts = safeUrl(larkAccounts)

  if (platform === 'lark') {
    return {
      apiBase: endpoints?.['apiBase']?.trim() ? resolvedFeishuApi : resolvedLarkApi,
      accountsBase: endpoints?.['accountsBase']?.trim() ? resolvedFeishuAccounts : resolvedLarkAccounts,
      feishuAccountsBase: resolvedFeishuAccounts,
      larkApiBase: resolvedLarkApi,
      larkAccountsBase: resolvedLarkAccounts,
    }
  }
  return {
    apiBase: resolvedFeishuApi,
    accountsBase: resolvedFeishuAccounts,
    feishuAccountsBase: resolvedFeishuAccounts,
    larkApiBase: resolvedLarkApi,
    larkAccountsBase: resolvedLarkAccounts,
  }
}

function encodeFeishuAddons(items: { scopes: string[]; events: string[]; callbacks: string[] }): string {
  const payload = {
    scopes: { tenant: items.scopes, user: [] },
    events: { items: { tenant: items.events, user: [] } },
    callbacks: { items: items.callbacks },
  }
  return gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')).toString('base64url')
}

function launcherUrl(openBase: string, appId: string, items: { scopes: string[]; events: string[]; callbacks: string[] }): string {
  const url = new URL('/page/launcher', openBase)
  url.searchParams.set('clientID', appId)
  url.searchParams.set('addons', encodeFeishuAddons(items))
  return url.href
}

function actionLabel(action: ApprovalActionName): string {
  switch (action) {
    case 'approve': return '批准'
    case 'deny': return '拒绝'
    case 'resume': return '恢复执行'
    case 'cancel': return '取消'
    case 'answer': return '回答'
    default: return assertNever(action)
  }
}

function actionButtonType(action: ApprovalActionName): 'primary' | 'danger' | 'default' {
  if (action === 'approve' || action === 'resume') return 'primary'
  if (action === 'deny' || action === 'cancel') return 'danger'
  return 'default'
}

function buildFeishuCard(envelope: SemanticOutboundEnvelope): Record<string, unknown> {
  switch (envelope.kind) {
    case 'ack':
      return {
        config: { wide_screen_mode: true },
        elements: [{ tag: 'markdown', content: envelope.text }],
      }
    case 'progress':
      return {
        config: { wide_screen_mode: true },
        ...(envelope.title !== '' ? { header: { template: envelope.done ? 'green' : 'blue', title: { tag: 'plain_text', content: envelope.title } } } : {}),
        elements: [{ tag: 'markdown', content: envelope.body }],
      }
    case 'approval':
    case 'takeover': {
      const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: envelope.body }]
      const actions: Record<string, unknown>[] = []
      for (const act of envelope.allowedActions) {
        if (act === 'answer') continue
        actions.push({
          tag: 'button',
          text: { tag: 'plain_text', content: actionLabel(act) },
          type: actionButtonType(act),
          value: { approvalId: envelope.approvalId, action: act },
        })
      }
      if (envelope.actionUrl !== '') {
        actions.push({
          tag: 'button',
          text: { tag: 'plain_text', content: envelope.kind === 'takeover' ? '打开远程接管' : '查看详情' },
          type: 'default',
          url: envelope.actionUrl,
        })
      }
      if (actions.length > 0) elements.push({ tag: 'action', actions })
      const hints = formatApprovalShortCodeHints(envelope.shortCode, envelope.allowedActions)
      if (hints !== '') {
        elements.push({ tag: 'markdown', content: `快捷回复：${hints}` })
      }
      return {
        config: { wide_screen_mode: true },
        header: { template: 'orange', title: { tag: 'plain_text', content: envelope.title } },
        elements,
      }
    }
    case 'run_result': {
      const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: envelope.body }]
      if (envelope.actionUrl !== '') {
        elements.push({
          tag: 'action',
          actions: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '打开工作台' },
            type: 'default',
            url: envelope.actionUrl,
          }],
        })
      }
      const template = envelope.status === 'succeeded' ? 'green' : envelope.status === 'failed' ? 'red' : 'grey'
      return {
        config: { wide_screen_mode: true },
        ...(envelope.title !== '' ? { header: { template, title: { tag: 'plain_text', content: envelope.title } } } : {}),
        elements,
      }
    }
    case 'notice': {
      const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: envelope.body }]
      if (envelope.actionUrl !== undefined && envelope.actionUrl !== '') {
        elements.push({
          tag: 'action',
          actions: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '查看详情' },
            type: 'default',
            url: envelope.actionUrl,
          }],
        })
      }
      return {
        config: { wide_screen_mode: true },
        header: { template: 'blue', title: { tag: 'plain_text', content: envelope.title } },
        elements,
      }
    }
    case 'attachment':
      return {
        config: { wide_screen_mode: true },
        elements: [{ tag: 'markdown', content: envelope.caption ? `${envelope.caption}\n📎 ${envelope.fileName}` : `📎 ${envelope.fileName}` }],
      }
    default:
      return assertNever(envelope)
  }
}

function resolveFeishuFileType(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return 'stream'
  const ext = fileName.slice(dot + 1).trim().toLowerCase()
  if (ext === 'opus' || ext === 'mp4' || ext === 'pdf') return ext
  if (ext === 'doc' || ext === 'docx') return 'doc'
  if (ext === 'xls' || ext === 'xlsx') return 'xls'
  if (ext === 'ppt' || ext === 'pptx') return 'ppt'
  return 'stream'
}

interface ProvisionState {
  deviceCode: string
  platform: FeishuPlatform
  polledPlatform: FeishuPlatform
  switched: boolean
  expiresAt: number
  feishuAccountsBase: string
  larkApiBase: string
  larkAccountsBase: string
  hasCustomEndpoints: boolean
}

const provisionSessions = new Map<string, ProvisionState>()

function pruneProvisionSessions(now = Date.now()): void {
  for (const [id, s] of provisionSessions.entries()) {
    if (s.expiresAt <= now) provisionSessions.delete(id)
  }
  while (provisionSessions.size >= MAX_PROVISION_SESSIONS) {
    const oldest = provisionSessions.keys().next().value
    if (oldest === undefined) break
    provisionSessions.delete(oldest)
  }
}

async function fetchTenantAccessToken(
  apiBase: string,
  appId: string,
  appSecret: string,
  signal?: AbortSignal,
): Promise<{ token: string; expiresAt: number }> {
  const res = await adapterHttpRequest(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    timeoutMs: 12_000,
    ...(signal !== undefined ? { signal } : {}),
  })
  const data = res.json()
  const code = Number(data['code'] ?? -1)
  const token = typeof data['tenant_access_token'] === 'string' ? data['tenant_access_token'].trim() : ''
  if (!res.ok || code !== 0 || token === '') {
    const msg = typeof data['msg'] === 'string' ? data['msg'] : `HTTP ${String(res.status)}`
    throw new Error(`feishu_token_error:${String(code)}:${msg}`)
  }
  const expireSec = typeof data['expire'] === 'number' && data['expire'] > 60 ? data['expire'] : 7200
  return { token, expiresAt: Date.now() + (expireSec - 60) * 1000 }
}

function isTokenExpiredCode(code: number): boolean {
  return code === 99991663 || code === 99991668 || code === 99991661
}

function isPermanentAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('feishu_token_error:10014')
    || msg.includes('feishu_token_error:10003')
    || msg.includes('feishu_token_error:20001')
    || msg.includes('feishu_missing_credentials')
    || msg.includes('invalid app_id')
    || msg.includes('app secret invalid')
}

function parseCardActionEvent(accountId: string, raw: Record<string, unknown>): CanonicalInboundEvent | undefined {
  const header = raw['header'] !== null && typeof raw['header'] === 'object' ? raw['header'] as Record<string, unknown> : {}
  const event = raw['event'] !== null && typeof raw['event'] === 'object' ? raw['event'] as Record<string, unknown> : {}
  const operator = event['operator'] !== null && typeof event['operator'] === 'object' ? event['operator'] as Record<string, unknown> : {}
  const context = event['context'] !== null && typeof event['context'] === 'object' ? event['context'] as Record<string, unknown> : {}
  const actionObj = event['action'] !== null && typeof event['action'] === 'object' ? event['action'] as Record<string, unknown> : {}
  const valueObj = actionObj['value'] !== null && typeof actionObj['value'] === 'object' ? actionObj['value'] as Record<string, unknown> : {}

  const approvalId = typeof valueObj['approvalId'] === 'string' ? valueObj['approvalId'].trim() : ''
  const action = typeof valueObj['action'] === 'string' ? valueObj['action'].trim() : ''
  if (approvalId === '') return undefined
  if (action !== 'approve' && action !== 'deny' && action !== 'resume' && action !== 'cancel' && action !== 'answer') {
    return undefined
  }
  const unionId = typeof operator['union_id'] === 'string' ? operator['union_id'].trim() : ''
  const openId = typeof operator['open_id'] === 'string' ? operator['open_id'].trim() : ''
  const userId = typeof operator['user_id'] === 'string' ? operator['user_id'].trim() : ''
  const openChatId = typeof context['open_chat_id'] === 'string' ? context['open_chat_id'].trim() : ''
  const externalChatId = openChatId !== '' ? openChatId : openId
  const messageId = typeof header['event_id'] === 'string' && header['event_id'].trim() !== ''
    ? header['event_id'].trim()
    : `fs_card_${randomBytes(6).toString('hex')}`
  const note = typeof valueObj['note'] === 'string' && valueObj['note'].trim() !== '' ? valueObj['note'].trim() : undefined

  return {
    provider: 'feishu',
    accountId,
    transportMode: 'gateway',
    kind: 'card_action',
    chatType: openChatId !== '' ? 'group' : 'p2p',
    externalChatId,
    threadId: '',
    sender: {
      externalUserId: openId !== '' ? openId : userId,
      ...(unionId !== '' ? { unionId } : {}),
    },
    messageId,
    text: '',
    mentionedBot: true,
    cardAction: { approvalId, action, ...(note !== undefined ? { note } : {}) },
    occurredAt: Date.now(),
  }
}

function parseReceiveMessageEvent(
  accountId: string,
  raw: Record<string, unknown>,
  botOpenId: string | undefined,
): CanonicalInboundEvent | undefined {
  const event = raw['event'] !== null && typeof raw['event'] === 'object' ? raw['event'] as Record<string, unknown> : {}
  const sender = event['sender'] !== null && typeof event['sender'] === 'object' ? event['sender'] as Record<string, unknown> : {}
  const senderIdObj = sender['sender_id'] !== null && typeof sender['sender_id'] === 'object' ? sender['sender_id'] as Record<string, unknown> : {}
  const senderType = typeof sender['sender_type'] === 'string' ? sender['sender_type'] : 'user'
  if (senderType === 'app' || senderType === 'bot') return undefined

  const message = event['message'] !== null && typeof event['message'] === 'object' ? event['message'] as Record<string, unknown> : {}
  const msgType = typeof message['message_type'] === 'string' ? message['message_type'] : ''
  const rawContent = typeof message['content'] === 'string' ? message['content'] : ''
  const { text: rawText, imageKeys, files } = extractFeishuMessageContent(msgType, rawContent)
  const cleanedText = rawText.replace(/\r\n?/gu, '\n').replace(/<at[^>]*>[\s\S]*?<\/at>/giu, ' ').replace(/@_user_\d+[ \t]*/gu, '')
  const finalText = cleanedText.split('\n').map((line) => line.replace(/[ \t]+/gu, ' ').trim()).join('\n').trim()
  if (finalText === '' && imageKeys.length === 0 && files.length === 0) return undefined

  // Fail-closed: only explicit `p2p` maps to private DM; `group` and `topic` stay group-gated.
  const chatType: 'p2p' | 'group' = message['chat_type'] === 'p2p' ? 'p2p' : 'group'
  const externalChatId = typeof message['chat_id'] === 'string' ? message['chat_id'].trim() : ''
  const messageId = typeof message['message_id'] === 'string' ? message['message_id'].trim() : ''
  if (externalChatId === '' || messageId === '') return undefined

  const threadId = typeof message['thread_id'] === 'string' ? message['thread_id'].trim() : ''
  const mentions = Array.isArray(message['mentions']) ? message['mentions'] : []
  let mentionedBot = chatType === 'p2p'
  if (!mentionedBot) {
    if (botOpenId !== undefined && botOpenId !== '') {
      mentionedBot = mentions.some((m) => {
        if (m === null || typeof m !== 'object') return false
        const idObj = (m as Record<string, unknown>)['id']
        if (idObj === null || typeof idObj !== 'object') return false
        return (idObj as Record<string, unknown>)['open_id'] === botOpenId
      })
    } else {
      mentionedBot = mentions.length > 0 || /@_user_\d+/u.test(rawText)
    }
  }

  const unionId = typeof senderIdObj['union_id'] === 'string' ? senderIdObj['union_id'].trim() : ''
  const openId = typeof senderIdObj['open_id'] === 'string' ? senderIdObj['open_id'].trim() : ''
  const userId = typeof senderIdObj['user_id'] === 'string' ? senderIdObj['user_id'].trim() : ''
  const createTimeRaw = Number(message['create_time'] ?? Date.now())
  const occurredAt = Number.isFinite(createTimeRaw) && createTimeRaw > 0
    ? (createTimeRaw < 1e12 ? createTimeRaw * 1000 : createTimeRaw)
    : Date.now()

  return {
    provider: 'feishu',
    accountId,
    transportMode: 'gateway',
    kind: 'message',
    chatType,
    externalChatId,
    threadId,
    sender: {
      externalUserId: openId !== '' ? openId : userId,
      ...(unionId !== '' ? { unionId } : {}),
    },
    messageId,
    text: finalText,
    mentionedBot,
    replyHandle: { kind: 'message_id', value: messageId },
    ...((imageKeys.length > 0 || files.length > 0) ? { attachments: [...imageKeys.map((ref) => ({ kind: 'image' as const, ref })), ...files.map((f) => ({ kind: 'file' as const, ref: f.fileKey, ...(f.fileName !== undefined ? { name: f.fileName } : {}) }))] } : {}),
    occurredAt,
  }
}

export const feishuWsDriver: ImChannelDriver = {
  id: 'feishu',
  capabilities: FEISHU_CAPABILITIES,

  async startProvision(opts): Promise<ProvisionSession> {
    pruneProvisionSessions()
    const platform = normalizePlatform(opts.product)
    const eps = resolveFeishuEndpoints(platform, opts.endpoints)
    const beginForm = new URLSearchParams({
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id tenant_brand',
    })
    const res = await adapterHttpRequest(`${eps.feishuAccountsBase}/oauth/v1/app/registration`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: beginForm.toString(),
      timeoutMs: 12_000,
    })
    const data = res.json()
    const deviceCode = typeof data['device_code'] === 'string' ? data['device_code'].trim() : ''
    const userCode = typeof data['user_code'] === 'string' ? data['user_code'].trim() : ''
    if (deviceCode === '' || userCode === '') {
      const reason = typeof data['error_description'] === 'string'
        ? data['error_description']
        : typeof data['error'] === 'string'
          ? data['error']
          : `HTTP ${String(res.status)}`
      throw new Error(`feishu_registration_begin_failed:${reason}`)
    }
    const expireRaw = Number(data['expire_in'] ?? data['expires_in'] ?? DEFAULT_REGISTRATION_EXPIRY_S)
    const expiresAt = Date.now() + (Number.isFinite(expireRaw) && expireRaw > 0 ? expireRaw : DEFAULT_REGISTRATION_EXPIRY_S) * 1000
    const completeRaw = typeof data['verification_uri_complete'] === 'string' ? data['verification_uri_complete'] : undefined
    const openHost = platform === 'lark' ? eps.larkApiBase : eps.apiBase
    const openOrigin = new URL(openHost).origin
    let page = new URL('/page/launcher', openHost)
    if (completeRaw !== undefined && completeRaw.trim() !== '') {
      let parsed: URL | undefined
      try {
        parsed = new URL(completeRaw)
      } catch (_badUri) {
        // Fallback to default launcher path when upstream omits or mangles URI.
      }
      if (parsed !== undefined) {
        const candidate = new URL(parsed.pathname + parsed.search, openHost)
        // Guard against protocol-relative paths (`//evil.example`) overriding openHost.
        if (candidate.origin === openOrigin) page = candidate
      }
    }
    page.searchParams.set('user_code', userCode)
    page.searchParams.set('from', 'sdk')
    page.searchParams.set('tp', 'sdk')
    page.searchParams.set('source', DEFAULT_REGISTRATION_SOURCE)
    page.searchParams.set('name', (opts.label?.trim() || 'DSMatrix').slice(0, 64))
    page.searchParams.set('createOnly', 'true')
    page.searchParams.set('addons', encodeFeishuAddons({
      scopes: REQUESTED_SCOPES,
      events: [RECEIVE_EVENT],
      callbacks: [CARD_CALLBACK],
    }))

    const sessionId = `fsp_${randomBytes(10).toString('hex')}`
    provisionSessions.set(sessionId, {
      deviceCode,
      platform,
      polledPlatform: 'feishu',
      switched: false,
      expiresAt,
      feishuAccountsBase: eps.feishuAccountsBase,
      larkApiBase: eps.larkApiBase,
      larkAccountsBase: eps.larkAccountsBase,
      hasCustomEndpoints: opts.endpoints !== undefined && Object.keys(opts.endpoints).length > 0,
    })
    return {
      sessionId,
      qrContent: page.href,
      userCode,
      expiresAt,
    }
  },

  async pollProvision(sessionId: string): Promise<ProvisionPollResult> {
    pruneProvisionSessions()
    const state = provisionSessions.get(sessionId)
    if (state === undefined) return { status: 'expired', reason: 'session_not_found' }
    if (Date.now() >= state.expiresAt) {
      provisionSessions.delete(sessionId)
      return { status: 'expired', reason: 'expired_token' }
    }

    const postPoll = async (targetPlatform: FeishuPlatform): Promise<Record<string, unknown>> => {
      const accountsBase = targetPlatform === 'lark' ? state.larkAccountsBase : state.feishuAccountsBase
      const form = new URLSearchParams({ action: 'poll', device_code: state.deviceCode })
      const res = await adapterHttpRequest(`${accountsBase}/oauth/v1/app/registration`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        timeoutMs: 12_000,
      })
      return res.json()
    }

    let answer = await postPoll(state.polledPlatform)
    const userInfo = answer['user_info'] !== null && typeof answer['user_info'] === 'object'
      ? answer['user_info'] as Record<string, unknown>
      : {}
    const brandRaw = typeof userInfo['tenant_brand'] === 'string' ? userInfo['tenant_brand'].trim().toLowerCase() : ''
    const brand: FeishuPlatform | undefined = brandRaw === 'feishu' || brandRaw === 'lark' ? brandRaw : undefined

    if (!state.switched && brand !== undefined && brand !== state.polledPlatform) {
      state.polledPlatform = brand
      state.switched = true
      answer = await postPoll(state.polledPlatform)
    }

    const errCode = typeof answer['error'] === 'string' ? answer['error'] : undefined
    if (errCode === undefined) {
      const appId = typeof answer['client_id'] === 'string' ? answer['client_id'].trim() : ''
      const appSecret = typeof answer['client_secret'] === 'string' ? answer['client_secret'].trim() : ''
      if (appId === '' || appSecret === '') return { status: 'pending' }
      const refreshedInfo = answer['user_info'] !== null && typeof answer['user_info'] === 'object'
        ? answer['user_info'] as Record<string, unknown>
        : userInfo
      const finalBrandRaw = typeof refreshedInfo['tenant_brand'] === 'string' ? refreshedInfo['tenant_brand'].trim().toLowerCase() : ''
      const finalBrand: FeishuPlatform | undefined = finalBrandRaw === 'feishu' || finalBrandRaw === 'lark' ? finalBrandRaw : undefined
      if (finalBrand !== undefined && finalBrand !== state.polledPlatform) {
        provisionSessions.delete(sessionId)
        return { status: 'denied', reason: 'tenant_brand_mismatch' }
      }
      const openId = typeof refreshedInfo['open_id'] === 'string' && refreshedInfo['open_id'].trim() !== ''
        ? refreshedInfo['open_id'].trim()
        : undefined
      provisionSessions.delete(sessionId)
      const switchedEndpoints = state.hasCustomEndpoints && state.polledPlatform === 'lark'
        ? { apiBase: state.larkApiBase, accountsBase: state.larkAccountsBase }
        : undefined
      return {
        status: 'confirmed',
        credentials: {
          appId,
          appSecret,
          platform: state.polledPlatform,
        },
        ...(switchedEndpoints !== undefined ? { endpoints: switchedEndpoints } : {}),
        externalBotId: appId,
        ...(openId !== undefined ? { externalOwnerId: openId } : {}),
        meta: { platform: state.polledPlatform },
      }
    }

    switch (errCode) {
      case 'authorization_pending':
      case 'slow_down':
        return { status: 'pending' }
      case 'access_denied':
        provisionSessions.delete(sessionId)
        return { status: 'denied', reason: 'access_denied' }
      case 'expired_token':
      case 'invalid_grant':
        provisionSessions.delete(sessionId)
        return { status: 'expired', reason: errCode }
      default: {
        const reason = typeof answer['error_description'] === 'string' ? answer['error_description'] : errCode
        provisionSessions.delete(sessionId)
        return { status: 'denied', reason }
      }
    }
  },

  async connect(account, handlers): Promise<AccountConnection> {
    const appId = (account.credentials['appId'] ?? '').trim()
    const appSecret = (account.credentials['appSecret'] ?? '').trim()
    if (appId === '' || appSecret === '') {
      handlers.onStatus('error', 'feishu_missing_credentials')
      throw new Error('feishu_missing_credentials')
    }
    const platform = normalizePlatform(account.credentials['platform'])
    const eps = resolveFeishuEndpoints(platform, account.endpoints)
    const apiBase = eps.apiBase

    let stopped = false
    let authFailed = false
    let ws: AdapterWebSocket | undefined
    let activeAbort = new AbortController()
    let establishTask: Promise<void> | undefined
    let pingTimer: ReturnType<typeof setTimeout> | undefined
    let pongTimer: ReturnType<typeof setTimeout> | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let backoffMs = 2_000
    let pingIntervalMs = DEFAULT_PING_INTERVAL_MS
    let serviceId = 0
    let botOpenId: string | undefined
    let tokenCache: { token: string; expiresAt: number } | undefined
    const streamCardMessages = new Map<string, string>()
    const inboundReactions = new Map<string, { state: 'pending' } | { state: 'cancelled' } | { state: 'added'; reactionId: string }>()
    const fragments = new Map<string, { parts: Map<number, Buffer>; sum: number; totalBytes: number; expiresAt: number }>()

    const clearHeartbeats = (): void => {
      clearTimeout(pingTimer)
      clearTimeout(pongTimer)
      pingTimer = undefined
      pongTimer = undefined
    }

    const getToken = async (forceRefresh = false, reqSignal?: AbortSignal): Promise<string> => {
      if (!forceRefresh && tokenCache !== undefined && tokenCache.expiresAt > Date.now()) {
        return tokenCache.token
      }
      tokenCache = await fetchTenantAccessToken(apiBase, appId, appSecret, reqSignal ?? activeAbort.signal)
      return tokenCache.token
    }

    const callOpenApi = async (
      method: string,
      path: string,
      body?: Record<string, unknown>,
      extraSignal?: AbortSignal,
    ): Promise<Record<string, unknown>> => {
      const reqSignal = extraSignal !== undefined ? AbortSignal.any([activeAbort.signal, extraSignal]) : activeAbort.signal
      const attempt = async (forceRefresh: boolean): Promise<Record<string, unknown>> => {
        const token = await getToken(forceRefresh, reqSignal)
        const res = await adapterHttpRequest(`${apiBase}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          timeoutMs: 12_000,
          signal: reqSignal,
        })
        return res.json()
      }
      const first = await attempt(false)
      if (isTokenExpiredCode(Number(first['code'] ?? 0))) {
        return attempt(true)
      }
      return first
    }

    const callOpenApiMultipart = async (
      path: string,
      contentType: string,
      body: Buffer,
      extraSignal?: AbortSignal,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const reqSignal = extraSignal !== undefined ? AbortSignal.any([activeAbort.signal, extraSignal]) : activeAbort.signal
      const attempt = async (forceRefresh: boolean): Promise<{ status: number; body: Record<string, unknown> }> => {
        const token = await getToken(forceRefresh, reqSignal)
        const res = await adapterHttpRequest(`${apiBase}${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': contentType,
          },
          body,
          timeoutMs: 30_000,
          signal: reqSignal,
        })
        return { status: res.status, body: res.json() }
      }
      const first = await attempt(false)
      if (isTokenExpiredCode(Number(first.body['code'] ?? 0))) {
        return attempt(true)
      }
      return first
    }

    const loadBotIdentity = async (): Promise<void> => {
      let info: Record<string, unknown> | undefined
      try {
        info = await callOpenApi('GET', '/open-apis/bot/v3/info')
      } catch (_botInfoErr) {
        // Optional bot open_id lookup falls back to generic mention check if unavailable.
      }
      if (info === undefined || Number(info['code'] ?? -1) !== 0) return
      const bot = info['bot'] !== null && typeof info['bot'] === 'object' ? info['bot'] as Record<string, unknown> : {}
      if (typeof bot['open_id'] === 'string' && bot['open_id'].trim() !== '') {
        botOpenId = bot['open_id'].trim()
      }
    }

    const sendFrameAck = (sock: AdapterWebSocket, frame: PbFrame, ackBody: Record<string, unknown>): void => {
      if (stopped || ws !== sock) return
      const encoded = encodePbFrame({
        ...frame,
        headers: [...frame.headers, { key: 'biz_rt', value: '0' }],
        payload: Buffer.from(JSON.stringify(ackBody), 'utf8'),
      })
      sock.sendBinary(encoded)
    }

    const reassemblePayload = (headers: Record<string, string>, payload: Buffer | undefined): Buffer | undefined => {
      const sum = Number(headers['sum'] ?? '1')
      const seq = Number(headers['seq'] ?? '0')
      const messageId = headers['message_id'] ?? ''
      if (payload === undefined) return undefined
      if (!Number.isInteger(sum) || sum <= 1) {
        return payload.byteLength <= MAX_FRAME_BYTES ? payload : undefined
      }
      if (messageId === '' || sum > MAX_FRAME_PARTS || !Number.isInteger(seq) || seq < 0 || seq >= sum) return undefined
      if (payload.byteLength > MAX_FRAME_BYTES) return undefined

      const now = Date.now()
      for (const [k, v] of fragments.entries()) {
        if (v.expiresAt <= now) fragments.delete(k)
      }
      let entry = fragments.get(messageId)
      if (entry === undefined) {
        if (fragments.size >= MAX_PENDING_FRAMES) {
          const oldest = fragments.keys().next().value
          if (oldest !== undefined) fragments.delete(oldest)
        }
        entry = { parts: new Map(), sum, totalBytes: 0, expiresAt: now + FRAME_FRAGMENT_TTL_MS }
        fragments.set(messageId, entry)
      }
      const prev = entry.parts.get(seq)
      const nextTotal = entry.totalBytes - (prev?.byteLength ?? 0) + payload.byteLength
      if (nextTotal > MAX_FRAME_BYTES) {
        fragments.delete(messageId)
        return undefined
      }
      entry.parts.set(seq, payload)
      entry.totalBytes = nextTotal
      if (entry.parts.size < entry.sum) return undefined
      const ordered: Buffer[] = []
      for (let i = 0; i < entry.sum; i += 1) {
        const part = entry.parts.get(i)
        if (part === undefined) return undefined
        ordered.push(part)
      }
      fragments.delete(messageId)
      return Buffer.concat(ordered)
    }

    const handleCardAction = async (sock: AdapterWebSocket, frame: PbFrame, raw: Record<string, unknown>): Promise<void> => {
      let answered = false
      const replyCard = (toastContent?: string): void => {
        if (answered) return
        answered = true
        clearTimeout(ackTimer)
        const responseObj = toastContent !== undefined
          ? { toast: { type: 'info', content: toastContent } }
          : {}
        sendFrameAck(sock, frame, {
          code: 200,
          data: Buffer.from(JSON.stringify(responseObj), 'utf8').toString('base64'),
        })
      }
      const ackTimer = setTimeout(() => { replyCard() }, CARD_ACK_DEADLINE_MS)
      ackTimer.unref?.()
      const ev = parseCardActionEvent(account.accountId, raw)
      if (ev !== undefined) {
        let accepted = false
        try {
          accepted = await handlers.onInbound(ev).then(() => true)
        } catch (_intakeErr) {
          // Always answer card click before platform 3s deadline.
        }
        replyCard(accepted ? '已收到处理指令' : '处理失败，请稍后重试')
      } else {
        replyCard()
      }
    }

    const handleBinaryFrame = async (sock: AdapterWebSocket, buf: Buffer): Promise<void> => {
      if (stopped || ws !== sock || buf.byteLength > MAX_FRAME_BYTES) return
      let frame: PbFrame
      try {
        frame = decodePbFrame(buf)
      } catch (_badFrame) {
        // Ignore malformed protobuf frames rather than crashing the connection loop.
        return
      }
      const headers: Record<string, string> = {}
      for (const h of frame.headers) headers[h.key] = h.value

      if (frame.method === FRAME_CONTROL) {
        if (headers['type'] === 'pong') {
          clearTimeout(pongTimer)
          pongTimer = undefined
          if (frame.payload !== undefined && frame.payload.byteLength > 0) {
            const cfg = tryParseJsonObject(frame.payload.toString('utf8'))
            const next = Number(cfg['PingInterval'])
            if (Number.isFinite(next) && next > 0) pingIntervalMs = clampPingIntervalMs(next)
          }
        } else if (headers['type'] === 'ping') {
          sock.sendBinary(encodePbFrame({
            seqId: 0n,
            logId: 0n,
            service: serviceId,
            method: FRAME_CONTROL,
            headers: [{ key: 'type', value: 'pong' }],
          }))
        }
        return
      }

      if (frame.method !== FRAME_DATA || headers['type'] !== 'event') return
      const payloadBuf = reassemblePayload(headers, frame.payload)
      if (payloadBuf === undefined) return
      const raw = tryParseJsonObject(payloadBuf.toString('utf8'))
      const header = raw['header'] !== null && typeof raw['header'] === 'object' ? raw['header'] as Record<string, unknown> : {}
      if (typeof header['app_id'] === 'string' && header['app_id'] !== appId) {
        sendFrameAck(sock, frame, { code: 200 })
        return
      }
      const eventType = typeof header['event_type'] === 'string' ? header['event_type'] : ''
      if (eventType === CARD_CALLBACK) {
        await handleCardAction(sock, frame, raw)
        return
      }
      if (eventType !== RECEIVE_EVENT) {
        sendFrameAck(sock, frame, { code: 200 })
        return
      }
      const inbound = parseReceiveMessageEvent(account.accountId, raw, botOpenId)
      if (inbound === undefined) {
        sendFrameAck(sock, frame, { code: 200 })
        return
      }
      if (inbound.chatType === 'p2p' || inbound.mentionedBot) {
        while (inboundReactions.size >= MAX_INBOUND_REACTIONS) {
          const oldest = inboundReactions.keys().next().value
          if (oldest === undefined) break
          inboundReactions.delete(oldest)
        }
        const pendingEntry: { state: 'pending' } = { state: 'pending' }
        inboundReactions.set(inbound.messageId, pendingEntry)
        // Best-effort processing reaction; state machine closes add/delete race when reply completes early.
        void callOpenApi('POST', `/open-apis/im/v1/messages/${encodeURIComponent(inbound.messageId)}/reactions`, {
          reaction_type: { emoji_type: 'OnIt' },
        }).then((res) => {
          const data = res['data'] !== null && typeof res['data'] === 'object' ? res['data'] as Record<string, unknown> : {}
          const reactionId = typeof data['reaction_id'] === 'string' ? data['reaction_id'].trim() : ''
          const current = inboundReactions.get(inbound.messageId)
          if (Number(res['code'] ?? -1) !== 0 || reactionId === '') {
            if (current === pendingEntry) inboundReactions.delete(inbound.messageId)
            return
          }
          if (current !== undefined && current.state === 'cancelled') {
            inboundReactions.delete(inbound.messageId)
            if (!stopped) {
              void callOpenApi(
                'DELETE',
                `/open-apis/im/v1/messages/${encodeURIComponent(inbound.messageId)}/reactions/${encodeURIComponent(reactionId)}`,
              ).catch(() => undefined)
            }
            return
          }
          if (!stopped && inboundReactions.get(inbound.messageId) === pendingEntry) {
            inboundReactions.set(inbound.messageId, { state: 'added', reactionId })
          }
        }).catch(() => {
          if (inboundReactions.get(inbound.messageId) === pendingEntry) {
            inboundReactions.delete(inbound.messageId)
          }
        })
      }
      let inboundToSend = inbound
      if (inbound.attachments !== undefined && inbound.attachments.length > 0) {
        const downloadSignal = activeAbort.signal
        if (stopped || ws !== sock || downloadSignal.aborted) return
        try {
          const downloaded = await downloadFeishuInboundMedia({
            apiBase, messageId: inbound.messageId, items: inbound.attachments.map((a) => ({ kind: a.kind, ref: a.ref, ...(a.name !== undefined ? { name: a.name } : {}) })), getToken, isTokenExpiredCode, signal: downloadSignal,
          })
          if (stopped || ws !== sock || downloadSignal.aborted) return
          inboundToSend = { ...inbound, attachments: downloaded }
        } catch (dlErr) {
          if (stopped || ws !== sock || isMediaDownloadAborted(dlErr, downloadSignal)) return
          throw dlErr
        }
      }
      let accepted = false
      try {
        accepted = await handlers.onInbound(inboundToSend).then(() => true)
      } catch (_dispatchErr) {
        // Leave ACK unsent when control-plane intake fails so Feishu can redeliver.
      }
      if (accepted) sendFrameAck(sock, frame, { code: 200 })
    }

    const schedulePing = (sock: AdapterWebSocket): void => {
      if (stopped || ws !== sock) return
      clearTimeout(pingTimer)
      pingTimer = setTimeout(() => {
        if (stopped || ws !== sock) return
        sock.sendBinary(encodePbFrame({
          seqId: 0n,
          logId: 0n,
          service: serviceId,
          method: FRAME_CONTROL,
          headers: [{ key: 'type', value: 'ping' }],
        }))
        clearTimeout(pongTimer)
        pongTimer = setTimeout(() => {
          if (stopped || ws !== sock) return
          sock.close(1001, 'pong_timeout')
        }, Math.min(PONG_TIMEOUT_MS, pingIntervalMs))
        pongTimer.unref?.()
        schedulePing(sock)
      }, pingIntervalMs)
      pingTimer.unref?.()
    }

    const scheduleReconnect = (detail: string): void => {
      if (stopped || authFailed || reconnectTimer !== undefined) return
      const delay = backoffMs + Math.floor(Math.random() * 500)
      backoffMs = Math.min(60_000, backoffMs * 2)
      handlers.onStatus('disconnected', detail)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        void runEstablish()
      }, delay)
      reconnectTimer.unref?.()
    }

    const establish = async (): Promise<void> => {
      if (stopped || authFailed) return
      clearHeartbeats()
      activeAbort.abort()
      activeAbort = new AbortController()
      const connAbort = activeAbort
      handlers.onStatus('connecting')

      let nextWs: AdapterWebSocket | undefined
      try {
        const endpointRes = await adapterHttpRequest(`${apiBase}/callback/ws/endpoint`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
          timeoutMs: 12_000,
          signal: connAbort.signal,
        })
        const endpointData = endpointRes.json()
        const payloadData = endpointData['data'] !== null && typeof endpointData['data'] === 'object'
          ? endpointData['data'] as Record<string, unknown>
          : {}
        const wsUrlRaw = typeof payloadData['URL'] === 'string' ? payloadData['URL'].trim() : ''
        if (Number(endpointData['code'] ?? -1) !== 0 || wsUrlRaw === '') {
          const msg = typeof endpointData['msg'] === 'string' ? endpointData['msg'] : `HTTP ${String(endpointRes.status)}`
          throw new Error(`feishu_ws_endpoint_failed:${msg}`)
        }
        const wsUrl = assertSafeImEndpointUrl(wsUrlRaw, { allowedProtocols: ['wss:'] })
        const parsedServiceId = Number(wsUrl.searchParams.get('service_id') ?? '0')
        serviceId = Number.isInteger(parsedServiceId) ? parsedServiceId : 0
        const clientCfg = payloadData['ClientConfig'] !== null && typeof payloadData['ClientConfig'] === 'object'
          ? payloadData['ClientConfig'] as Record<string, unknown>
          : {}
        pingIntervalMs = clampPingIntervalMs(Number(clientCfg['PingInterval']))

        nextWs = await connectAdapterWebSocket(
          wsUrl.href,
          {
            onText: () => undefined,
            onBinary: (data) => {
              if (nextWs === undefined) return
              void handleBinaryFrame(nextWs, data).catch((err: unknown) => {
                if (!stopped) handlers.onStatus('error', err instanceof Error ? err.message : String(err))
              })
            },
            onClose: (code, reason) => {
              if (ws !== nextWs) return
              ws = undefined
              clearHeartbeats()
              fragments.clear()
              connAbort.abort()
              if (!stopped) {
                scheduleReconnect(`ws_closed:${String(code)}:${reason}`)
              }
            },
            onError: (err) => {
              if (ws !== nextWs || stopped) return
              handlers.onStatus('error', err.message)
            },
          },
          { timeoutMs: 12_000, signal: connAbort.signal },
        )
        if (stopped) {
          nextWs.close(1000, 'stopped')
          return
        }
        ws = nextWs
        backoffMs = 2_000
        handlers.onStatus('connected')
        schedulePing(nextWs)
        void loadBotIdentity()
      } catch (err) {
        if (stopped) return
        if (isPermanentAuthError(err)) {
          authFailed = true
          handlers.onStatus('error', err instanceof Error ? err.message : String(err))
          return
        }
        scheduleReconnect(err instanceof Error ? err.message : String(err))
      }
    }

    const runEstablish = (): Promise<void> => {
      const task = establish()
      establishTask = task
      void task.finally(() => {
        if (establishTask === task) establishTask = undefined
      })
      return task
    }

    await runEstablish()
    if (ws === undefined && authFailed) {
      throw new Error('feishu_auth_failed')
    }

    return {
      async deliver(
        target: OutboundTarget,
        envelope: SemanticOutboundEnvelope,
        signal?: AbortSignal,
      ): Promise<DeliveryOutcome> {
        if (stopped) return { outcome: 'retryable', errorCode: 'connection_closed' }
        try {
          const sendMessage = async (msgType: string, contentJson: string, extraSignal?: AbortSignal): Promise<DeliveryOutcome> => {
            const replyMsgId = target.threadId !== '' && target.replyHandle?.kind === 'message_id'
              ? target.replyHandle.value.trim()
              : ''
            const res = replyMsgId !== ''
              ? await callOpenApi('POST', `/open-apis/im/v1/messages/${encodeURIComponent(replyMsgId)}/reply`, {
                  msg_type: msgType,
                  content: contentJson,
                  reply_in_thread: true,
                }, extraSignal)
              : await callOpenApi(
                  'POST',
                  `/open-apis/im/v1/messages?receive_id_type=${target.externalChatId.startsWith('ou_') ? 'open_id' : 'chat_id'}`,
                  {
                    receive_id: target.externalChatId,
                    msg_type: msgType,
                    content: contentJson,
                  },
                  extraSignal,
                )
            const code = Number(res['code'] ?? -1)
            if (code === 0) {
              const msgData = res['data'] !== null && typeof res['data'] === 'object' ? res['data'] as Record<string, unknown> : {}
              const messageId = typeof msgData['message_id'] === 'string' ? msgData['message_id'] : undefined
              return { outcome: 'sent', ...(messageId !== undefined ? { messageId } : {}) }
            }
            if (code === 230001 || code === 230002 || code === 230013) {
              return { outcome: 'permanent_error', errorCode: `feishu_${String(code)}` }
            }
            return { outcome: 'retryable', errorCode: `feishu_${String(code)}` }
          }

          if (envelope.kind === 'attachment') {
            if (typeof envelope.dataBase64 !== 'string' || envelope.dataBase64.trim() === '') {
              return { outcome: 'permanent_error', errorCode: 'missing_attachment_data' }
            }
            const rawBuf = Buffer.from(envelope.dataBase64, 'base64')
            if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_ATTACHMENT_BYTES) {
              return { outcome: 'permanent_error', errorCode: 'attachment_size_out_of_range' }
            }
            const deadlineSignal = signal !== undefined
              ? AbortSignal.any([signal, AbortSignal.timeout(65_000)])
              : AbortSignal.timeout(65_000)
            const safeName = (envelope.fileName.split(/[\\/]/u).at(-1) ?? 'attachment').replace(/[\r\n\0]/gu, '').trim().slice(0, 180) || 'attachment'
            if (envelope.mediaKind === 'image') {
              const form = buildMultipartFormData(
                [{ name: 'image_type', value: 'message' }],
                [{ name: 'image', fileName: safeName, contentType: envelope.mimeType || 'image/png', data: rawBuf }],
              )
              const up = await callOpenApiMultipart('/open-apis/im/v1/images', form.contentType, form.body, deadlineSignal)
              const upCode = Number(up.body['code'] ?? -1)
              const upData = up.body['data'] !== null && typeof up.body['data'] === 'object' ? up.body['data'] as Record<string, unknown> : {}
              const imageKey = typeof upData['image_key'] === 'string' ? upData['image_key'].trim() : ''
              if (upCode !== 0 || imageKey === '') {
                const retryable = up.status === 429 || up.status >= 500 || upCode === 99991400
                return { outcome: retryable ? 'retryable' : 'permanent_error', errorCode: `feishu_img_${String(upCode)}` }
              }
              return sendMessage('image', JSON.stringify({ image_key: imageKey }), deadlineSignal)
            }
            const form = buildMultipartFormData(
              [
                { name: 'file_type', value: resolveFeishuFileType(safeName) },
                { name: 'file_name', value: safeName },
              ],
              [{ name: 'file', fileName: safeName, contentType: envelope.mimeType || 'application/octet-stream', data: rawBuf }],
            )
            const up = await callOpenApiMultipart('/open-apis/im/v1/files', form.contentType, form.body, deadlineSignal)
            const upCode = Number(up.body['code'] ?? -1)
            const upData = up.body['data'] !== null && typeof up.body['data'] === 'object' ? up.body['data'] as Record<string, unknown> : {}
            const fileKey = typeof upData['file_key'] === 'string' ? upData['file_key'].trim() : ''
            if (upCode !== 0 || fileKey === '') {
              const retryable = up.status === 429 || up.status >= 500 || upCode === 99991400
              return { outcome: retryable ? 'retryable' : 'permanent_error', errorCode: `feishu_file_${String(upCode)}` }
            }
            return sendMessage('file', JSON.stringify({ file_key: fileKey }), deadlineSignal)
          }

          const card = buildFeishuCard(envelope)
          const cardContent = JSON.stringify(card)
          const clearInboundReaction = (): void => {
            if (target.replyHandle?.kind !== 'message_id') return
            const origMsgId = target.replyHandle.value.trim()
            const entry = inboundReactions.get(origMsgId)
            if (entry === undefined) return
            if (entry.state === 'pending') {
              inboundReactions.set(origMsgId, { state: 'cancelled' })
              return
            }
            inboundReactions.delete(origMsgId)
            if (entry.state === 'added') {
              void callOpenApi(
                'DELETE',
                `/open-apis/im/v1/messages/${encodeURIComponent(origMsgId)}/reactions/${encodeURIComponent(entry.reactionId)}`,
              ).catch(() => undefined)
            }
          }
          const shouldClearReaction = envelope.kind === 'run_result'
            || envelope.kind === 'notice'
            || envelope.kind === 'approval'
            || envelope.kind === 'takeover'

          // Attempt in-place PATCH when streaming progress carries a `streamKey`.
          if (envelope.kind === 'progress' && envelope.streamKey !== undefined && envelope.streamKey !== '') {
            const existingMsgId = streamCardMessages.get(envelope.streamKey)
            if (existingMsgId !== undefined) {
              const patchRes = await callOpenApi('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(existingMsgId)}`, {
                content: cardContent,
              }, signal)
              if (Number(patchRes['code'] ?? -1) === 0) {
                if (envelope.done) streamCardMessages.delete(envelope.streamKey)
                return { outcome: 'sent', messageId: existingMsgId }
              }
              streamCardMessages.delete(envelope.streamKey)
            }
          }

          if (
            envelope.kind === 'run_result'
            && envelope.streamKey !== undefined
            && envelope.streamKey !== ''
            && Buffer.byteLength(envelope.body, 'utf8') <= FEISHU_CAPABILITIES.maxTextBytes
          ) {
            const existingMsgId = streamCardMessages.get(envelope.streamKey)
            if (existingMsgId !== undefined) {
              streamCardMessages.delete(envelope.streamKey)
              const patchRes = await callOpenApi('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(existingMsgId)}`, {
                content: cardContent,
              }, signal)
              if (Number(patchRes['code'] ?? -1) === 0) {
                clearInboundReaction()
                return { outcome: 'sent', messageId: existingMsgId }
              }
            }
          }

          const sendCard = (payloadCard: Record<string, unknown>): Promise<DeliveryOutcome> =>
            sendMessage('interactive', JSON.stringify(payloadCard), signal)

          if (envelope.kind === 'run_result' && Buffer.byteLength(envelope.body, 'utf8') > FEISHU_CAPABILITIES.maxTextBytes) {
            if (envelope.streamKey !== undefined) streamCardMessages.delete(envelope.streamKey)
            const chunks = formatMarkdownForProvider('feishu', envelope.body, FEISHU_CAPABILITIES.maxTextBytes)
            let lastOutcome: DeliveryOutcome = { outcome: 'sent' }
            for (let i = 0; i < chunks.length; i += 1) {
              lastOutcome = await sendCard(buildFeishuCard({
                ...envelope,
                title: envelope.title === '' ? '' : (i === 0 ? envelope.title : `${envelope.title} (${String(i + 1)}/${String(chunks.length)})`),
                body: chunks[i] ?? '',
                actionUrl: i === chunks.length - 1 ? envelope.actionUrl : '',
              }))
              if (lastOutcome.outcome !== 'sent') return lastOutcome
            }
            clearInboundReaction()
            return lastOutcome
          }

          const outcome = await sendCard(card)
          if (outcome.outcome === 'sent' && shouldClearReaction) {
            clearInboundReaction()
          }
          const trackableStreamKey = (envelope.kind === 'progress' && !envelope.done) || envelope.kind === 'ack'
            ? envelope.streamKey
            : undefined
          if (
            outcome.outcome === 'sent'
            && outcome.messageId !== undefined
            && trackableStreamKey !== undefined
            && trackableStreamKey !== ''
          ) {
            while (streamCardMessages.size >= MAX_STREAM_CARDS) {
              const oldest = streamCardMessages.keys().next().value
              if (oldest === undefined) break
              streamCardMessages.delete(oldest)
            }
            streamCardMessages.set(trackableStreamKey, outcome.messageId)
          }
          return outcome
        } catch (err) {
          return {
            outcome: 'retryable',
            errorCode: err instanceof Error ? err.message.slice(0, 80) : 'feishu_deliver_failed',
          }
        }
      },

      async listGroups(): Promise<ReadonlyArray<{ readonly chatId: string; readonly name: string }>> {
        const groups: Array<{ chatId: string; name: string }> = []
        let pageToken = ''
        for (let page = 0; page < 5; page += 1) {
          const query = new URLSearchParams({ page_size: '100' })
          if (pageToken !== '') query.set('page_token', pageToken)
          const res = await callOpenApi('GET', `/open-apis/im/v1/chats?${query.toString()}`)
          if (Number(res['code'] ?? -1) !== 0) {
            const msg = typeof res['msg'] === 'string' ? res['msg'] : `code_${String(res['code'] ?? -1)}`
            throw new Error(`feishu_list_groups_failed:${msg}`)
          }
          const data = res['data'] !== null && typeof res['data'] === 'object' ? res['data'] as Record<string, unknown> : {}
          const items = Array.isArray(data['items']) ? data['items'] : []
          for (const item of items) {
            if (item === null || typeof item !== 'object') continue
            const rec = item as Record<string, unknown>
            const chatId = typeof rec['chat_id'] === 'string' ? rec['chat_id'].trim() : ''
            const name = typeof rec['name'] === 'string' && rec['name'].trim() !== '' ? rec['name'].trim() : chatId
            if (chatId !== '') groups.push({ chatId, name })
          }
          if (data['has_more'] !== true || typeof data['page_token'] !== 'string' || data['page_token'] === '') break
          pageToken = data['page_token']
        }
        return groups
      },

      async disconnect(): Promise<void> {
        stopped = true
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        clearHeartbeats()
        fragments.clear()
        streamCardMessages.clear()
        inboundReactions.clear()
        activeAbort.abort()
        ws?.close(1000, 'disconnect')
        ws = undefined
        if (establishTask !== undefined) {
          await establishTask.catch(() => undefined)
        }
        handlers.onStatus('disconnected')
      },
    }
  },

  async doctor(credentials, endpoints): Promise<DoctorReport> {
    const appId = (credentials['appId'] ?? '').trim()
    const appSecret = (credentials['appSecret'] ?? '').trim()
    if (appId === '' || appSecret === '') {
      return { status: 'incomplete', issues: [{ code: 'credentials', message: '缺少飞书 App ID 或 App Secret' }] }
    }
    const platform = normalizePlatform(credentials['platform'])
    const eps = resolveFeishuEndpoints(platform, endpoints)
    const apiBase = eps.apiBase
    const consoleBase = `${apiBase}/app/${encodeURIComponent(appId)}`
    const authUrl = `${consoleBase}/auth`

    let token: string
    try {
      token = (await fetchTenantAccessToken(apiBase, appId, appSecret)).token
    } catch (err) {
      return {
        status: 'error',
        issues: [{ code: 'credentials', message: `飞书凭据校验失败：${err instanceof Error ? err.message : String(err)}`, fixUrl: consoleBase }],
      }
    }

    const readJson = async (path: string): Promise<Record<string, unknown>> => {
      const res = await adapterHttpRequest(`${apiBase}${path}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        timeoutMs: 10_000,
      })
      return res.json()
    }

    const issues: DoctorIssue[] = []
    try {
      const versionsRes = await readJson(`/open-apis/application/v6/applications/${encodeURIComponent(appId)}/app_versions?lang=zh_cn&page_size=2`)
      const vCode = Number(versionsRes['code'] ?? -1)
      if (vCode === 99991672) {
        issues.push({
          code: 'unreadable',
          message: '应用缺少 application:application.app_version:readonly 权限，无法自动校验已发布权限与事件',
          fixUrl: authUrl,
        })
      } else if (vCode !== 0) {
        issues.push({
          code: 'app_versions',
          message: `读取应用版本信息失败：${typeof versionsRes['msg'] === 'string' ? versionsRes['msg'] : String(vCode)}`,
          fixUrl: consoleBase,
        })
      } else {
        const vData = versionsRes['data'] !== null && typeof versionsRes['data'] === 'object' ? versionsRes['data'] as Record<string, unknown> : {}
        const items = Array.isArray(vData['items']) ? vData['items'] : []
        const published = items.find((it) => {
          if (it === null || typeof it !== 'object') return false
          const rec = it as Record<string, unknown>
          return Number(rec['status']) === 1 && rec['publish_time'] != null && String(rec['publish_time']) !== ''
        }) as Record<string, unknown> | undefined
        if (published === undefined) {
          const latest = items[0] as Record<string, unknown> | undefined
          issues.push({
            code: Number(latest?.['status']) === 3 ? 'review' : 'unpublished',
            message: Number(latest?.['status']) === 3 ? '应用最新版本仍在管理员审核中' : '应用尚未发布任何生效版本',
            fixUrl: consoleBase,
          })
        } else {
          const scopes = Array.isArray(published['scopes']) ? published['scopes'] : []
          const grantedScopes = new Set<string>()
          for (const s of scopes) {
            if (s === null || typeof s !== 'object') continue
            const rec = s as Record<string, unknown>
            const tokenTypes = Array.isArray(rec['token_types']) ? rec['token_types'] : null
            if (tokenTypes !== null && !tokenTypes.includes('tenant')) continue
            if (typeof rec['scope'] === 'string') grantedScopes.add(rec['scope'])
          }
          const missingScopes = REQUIRED_SCOPES.filter((s) => !grantedScopes.has(s))
          if (missingScopes.length > 0) {
            issues.push({
              code: 'scopes',
              message: `缺少必需租户权限：${missingScopes.join('、')}`,
              fixUrl: launcherUrl(apiBase, appId, { scopes: missingScopes, events: [], callbacks: [] }),
            })
          }
          if (!RESOURCE_READ_SCOPES.some((s) => grantedScopes.has(s))) {
            issues.push({
              code: 'image_receive_scope',
              message: '缺少消息资源读取权限（im:message:readonly），机器人将无法接收用户发送的图片或文件附件',
              fixUrl: launcherUrl(apiBase, appId, { scopes: ['im:message:readonly'], events: [], callbacks: [] }),
            })
          }
          const eventInfos = Array.isArray(published['event_infos']) ? published['event_infos'] : []
          const hasReceive = eventInfos.some((ev) => ev !== null && typeof ev === 'object' && (ev as Record<string, unknown>)['event_type'] === RECEIVE_EVENT)
          if (!hasReceive) {
            issues.push({
              code: 'events',
              message: `缺少事件订阅：${RECEIVE_EVENT}`,
              fixUrl: launcherUrl(apiBase, appId, { scopes: [], events: [RECEIVE_EVENT], callbacks: [] }),
            })
          }
        }
      }

      const appRes = await readJson(`/open-apis/application/v6/applications/${encodeURIComponent(appId)}?lang=zh_cn`)
      const aCode = Number(appRes['code'] ?? -1)
      if (aCode !== 0) {
        issues.push({
          code: 'app_info',
          message: `读取应用配置失败：${typeof appRes['msg'] === 'string' ? appRes['msg'] : String(aCode)}`,
          fixUrl: consoleBase,
        })
      } else {
        const appData = appRes['data'] !== null && typeof appRes['data'] === 'object' ? appRes['data'] as Record<string, unknown> : {}
        const app = appData['app'] !== null && typeof appData['app'] === 'object' ? appData['app'] as Record<string, unknown> : {}
        const cbInfo = app['callback_info'] !== null && typeof app['callback_info'] === 'object' ? app['callback_info'] as Record<string, unknown> : {}
        const callbacks = Array.isArray(cbInfo['subscribed_callbacks']) ? cbInfo['subscribed_callbacks'] : []
        if (!callbacks.includes(CARD_CALLBACK)) {
          issues.push({
            code: 'callbacks',
            message: `缺少卡片回调订阅：${CARD_CALLBACK}`,
            fixUrl: launcherUrl(apiBase, appId, { scopes: [], events: [], callbacks: [CARD_CALLBACK] }),
          })
        }
      }

      const wsProbe = await adapterHttpRequest(`${apiBase}/callback/ws/endpoint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
        timeoutMs: 10_000,
      })
      const wsBody = wsProbe.json()
      if (Number(wsBody['code'] ?? -1) !== 0) {
        issues.push({
          code: 'ws_endpoint',
          message: `长连接端点获取失败：${typeof wsBody['msg'] === 'string' ? wsBody['msg'] : String(wsBody['code'] ?? wsProbe.status)}`,
          fixUrl: consoleBase,
        })
      }
    } catch (err) {
      return {
        status: 'error',
        issues: [{ code: 'network', message: err instanceof Error ? err.message : String(err) }],
      }
    }

    return {
      status: issues.length === 0 ? 'ready' : 'incomplete',
      issues,
    }
  },
}
