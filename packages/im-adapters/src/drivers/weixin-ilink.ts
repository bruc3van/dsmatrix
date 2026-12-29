/**
 * Official WeChat iLink Bot HTTP driver (QR bind, 35s long-poll `getupdates`,
 * cursor persistence, `sendtyping`, and `sendmessage` echoing `context_token`).
 * Zero OpenClaw runtime dependencies.
 * @module @dsmatrix/im-adapters/drivers/weixin-ilink
 */

import { randomBytes } from 'node:crypto'
import { isSafeWeixinBaseUrl } from '../endpoint-guard.ts'
import { formatMarkdownForProvider, renderEnvelopeAsMarkdown } from '../markdown.ts'
import { adapterHttpRequest } from '../transport.ts'
import type {
  AccountConnection,
  CanonicalInboundEvent,
  DeliveryOutcome,
  DoctorReport,
  ImChannelCapabilities,
  ImChannelDriver,
  OutboundTarget,
  ProvisionPollResult,
  ProvisionSession,
  SemanticOutboundEnvelope,
} from '../types.ts'

const DEFAULT_ILINK_API_BASE = 'https://ilinkai.weixin.qq.com'
const DEFAULT_QR_TTL_MS = 5 * 60_000
const LONG_POLL_TIMEOUT_MS = 40_000
const MAX_PROVISION_SESSIONS = 512

const WEIXIN_CAPABILITIES: ImChannelCapabilities = {
  scopes: ['user'],
  provisionModes: ['qr'],
  streamingMode: 'none',
  interactiveButtons: false,
  proactivePush: false,
  listGroups: false,
  supportsThreads: false,
  maxTextBytes: 3800,
}

interface StoredProvisionSession {
  readonly qrcode: string
  readonly apiBase: string
  readonly expiresAt: number
}

function normalizeApiBase(raw: string | undefined): string {
  const candidate = raw ?? process.env['DSMATRIX_WEIXIN_ILINK_API_BASE'] ?? DEFAULT_ILINK_API_BASE
  const base = candidate.trim().replace(/\/+$/u, '')
  return base === '' ? DEFAULT_ILINK_API_BASE : base
}

function authHeaders(botToken: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorizationtype: 'ilink_bot_token',
    authorization: `Bearer ${botToken}`,
  }
}

function extractInboundText(msg: Record<string, unknown>): string {
  if (typeof msg['text'] === 'string' && msg['text'].trim() !== '') return msg['text'].trim()
  const items = msg['item_list']
  if (Array.isArray(items)) {
    const parts: string[] = []
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const textItem = rec['text_item']
      if (textItem !== null && typeof textItem === 'object' && typeof (textItem as Record<string, unknown>)['text'] === 'string') {
        parts.push(String((textItem as Record<string, unknown>)['text']))
      } else if (typeof rec['text'] === 'string') {
        parts.push(rec['text'])
      }
    }
    if (parts.length > 0) return parts.join('\n').trim()
  }
  return ''
}

function isContextExpiredError(status: number, body: Record<string, unknown>): boolean {
  const errCode = String(body['errcode'] ?? body['ret'] ?? body['code'] ?? '').toLowerCase()
  const errMsg = String(body['errmsg'] ?? body['message'] ?? '').toLowerCase()
  if (errCode.includes('context_expired') || errCode === '-14001') return true
  if (errMsg.includes('context_token') || errMsg.includes('context token') || errMsg.includes('expired')) {
    return status === 400 || status === 410 || status === 422 || status === 200
  }
  return false
}

function isAuthInvalidError(status: number, body: Record<string, unknown>): boolean {
  if (status === 401 || status === 403) return true
  const errCode = String(body['errcode'] ?? body['ret'] ?? '')
  return errCode === '-14' || errCode === '40001' || errCode === '42001'
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolveSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolveSleep()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createWeixinIlinkDriver(): ImChannelDriver {
  const provisionSessions = new Map<string, StoredProvisionSession>()

  const pruneProvisionSessions = (now = Date.now()): void => {
    for (const [id, entry] of provisionSessions.entries()) {
      if (entry.expiresAt <= now) provisionSessions.delete(id)
    }
    while (provisionSessions.size > MAX_PROVISION_SESSIONS) {
      const oldest = provisionSessions.keys().next().value
      if (oldest === undefined) break
      provisionSessions.delete(oldest)
    }
  }

  return {
    id: 'weixin',
    capabilities: WEIXIN_CAPABILITIES,

    async startProvision(opts): Promise<ProvisionSession> {
    pruneProvisionSessions()
    const apiBase = normalizeApiBase(opts.endpoints?.['apiBase'])
    const res = await adapterHttpRequest(`${apiBase}/ilink/bot/get_bot_qrcode?bot_type=3`, {
      method: 'GET',
      timeoutMs: 10_000,
    })
    if (!res.ok) {
      throw new Error(`weixin_qr_start_failed:${String(res.status)}`)
    }
    const data = res.json()
    const qrcode = typeof data['qrcode'] === 'string' ? data['qrcode'].trim() : ''
    const qrContent = typeof data['qrcode_img_content'] === 'string' && data['qrcode_img_content'].trim() !== ''
      ? data['qrcode_img_content'].trim()
      : qrcode
    if (qrcode === '' || qrContent === '') {
      throw new Error('weixin_qr_missing_payload')
    }
    const expiresInSec = typeof data['expires_in'] === 'number' && Number.isFinite(data['expires_in'])
      ? Math.max(30, Math.min(900, data['expires_in']))
      : Math.floor(DEFAULT_QR_TTL_MS / 1000)
    const sessionId = `wxqr_${randomBytes(12).toString('base64url')}`
    const expiresAt = Date.now() + expiresInSec * 1000
    provisionSessions.set(sessionId, { qrcode, apiBase, expiresAt })
    return { sessionId, qrContent, expiresAt }
  },

  async pollProvision(sessionId: string): Promise<ProvisionPollResult> {
    const entry = provisionSessions.get(sessionId)
    if (entry === undefined) return { status: 'expired', reason: 'session_not_found' }
    if (entry.expiresAt <= Date.now()) {
      provisionSessions.delete(sessionId)
      return { status: 'expired' }
    }
    const res = await adapterHttpRequest(
      `${entry.apiBase}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(entry.qrcode)}`,
      { method: 'GET', timeoutMs: 10_000 },
    )
    if (!res.ok) {
      return { status: 'pending' }
    }
    const data = res.json()
    const status = typeof data['status'] === 'string' ? data['status'].trim().toLowerCase() : 'wait'
    if (status === 'wait' || status === 'pending') return { status: 'pending' }
    if (status === 'scaned' || status === 'scanned') return { status: 'scanned' }
    if (status === 'expired' || status === 'cancelled') {
      provisionSessions.delete(sessionId)
      return { status: 'expired', reason: status }
    }
    if (status === 'confirmed') {
      const botToken = typeof data['bot_token'] === 'string' ? data['bot_token'].trim() : ''
      const ilinkBotId = typeof data['ilink_bot_id'] === 'string' ? data['ilink_bot_id'].trim() : ''
      const ilinkUserId = typeof data['ilink_user_id'] === 'string' ? data['ilink_user_id'].trim() : ''
      const rawBase = typeof data['baseurl'] === 'string' && data['baseurl'].trim() !== ''
        ? normalizeApiBase(data['baseurl'])
        : undefined
      const confirmedBase = rawBase !== undefined && isSafeWeixinBaseUrl(rawBase, entry.apiBase)
        ? rawBase
        : entry.apiBase
      provisionSessions.delete(sessionId)
      if (botToken === '') return { status: 'denied', reason: 'missing_bot_token' }
      return {
        status: 'confirmed',
        credentials: {
          botToken,
          ...(ilinkBotId !== '' ? { ilinkBotId } : {}),
          ...(ilinkUserId !== '' ? { ilinkUserId } : {}),
          apiBase: confirmedBase,
        },
        ...(ilinkBotId !== '' ? { externalBotId: ilinkBotId } : {}),
        ...(ilinkUserId !== '' ? { externalOwnerId: ilinkUserId } : {}),
      }
    }
    return { status: 'pending' }
  },

  async connect(account, handlers): Promise<AccountConnection> {
    const botToken = account.credentials['botToken']?.trim() ?? ''
    if (botToken === '') {
      handlers.onStatus('error', 'missing_bot_token')
      throw new Error('weixin_missing_bot_token')
    }
    const apiBase = normalizeApiBase(account.endpoints?.['apiBase'] ?? account.credentials['apiBase'])
    let cursorBuf = account.cursor?.['get_updates_buf'] ?? ''
    const abortController = new AbortController()
    let stopped = false
    let backoffMs = 2_000

    const pollLoop = async (): Promise<void> => {
      handlers.onStatus('connecting')
      let connectedReported = false
      while (!stopped && !abortController.signal.aborted) {
        try {
          const res = await adapterHttpRequest(`${apiBase}/ilink/bot/getupdates`, {
            method: 'POST',
            headers: authHeaders(botToken),
            body: JSON.stringify({
              get_updates_buf: cursorBuf,
              base_info: { channel_version: 'dsmatrix-im-adapters/1' },
            }),
            timeoutMs: LONG_POLL_TIMEOUT_MS,
            signal: abortController.signal,
          })
          if (stopped || abortController.signal.aborted) break
          const data = res.json()
          if (isAuthInvalidError(res.status, data)) {
            handlers.onStatus('error', `auth_invalid:${String(res.status)}`)
            return
          }
          if (!res.ok) {
            handlers.onStatus('error', `getupdates_http_${String(res.status)}`)
            await sleepAbortable(backoffMs, abortController.signal)
            backoffMs = Math.min(60_000, backoffMs * 2)
            continue
          }
          const retCode = typeof data['ret'] === 'number' ? data['ret'] : 0
          if (retCode !== 0) {
            handlers.onStatus('error', `getupdates_ret_${String(retCode)}`)
            await sleepAbortable(backoffMs, abortController.signal)
            backoffMs = Math.min(60_000, backoffMs * 2)
            continue
          }
          if (!connectedReported) {
            connectedReported = true
            handlers.onStatus('connected')
          }
          backoffMs = 2_000
          const msgs = Array.isArray(data['msgs']) ? data['msgs'] : []
          let batchDelivered = true
          for (const rawMsg of msgs) {
            if (rawMsg === null || typeof rawMsg !== 'object') continue
            const msg = rawMsg as Record<string, unknown>
            const fromUserId = typeof msg['from_user_id'] === 'string' ? msg['from_user_id'].trim() : ''
            const contextToken = typeof msg['context_token'] === 'string' ? msg['context_token'].trim() : ''
            const messageId = typeof msg['message_id'] === 'string' && msg['message_id'].trim() !== ''
              ? msg['message_id'].trim()
              : `wxm_${String(msg['seq'] ?? Date.now())}`
            const text = extractInboundText(msg)
            if (fromUserId === '' || text === '') continue
            const event: CanonicalInboundEvent = {
              provider: 'weixin',
              accountId: account.accountId,
              transportMode: 'gateway',
              kind: 'message',
              chatType: 'p2p',
              externalChatId: fromUserId,
              threadId: '',
              sender: { externalUserId: fromUserId },
              messageId,
              text,
              mentionedBot: true,
              ...(contextToken !== '' ? { replyHandle: { kind: 'context_token', value: contextToken } } : {}),
              occurredAt: typeof msg['create_time_ms'] === 'number' ? msg['create_time_ms'] : Date.now(),
            }
            try {
              await handlers.onInbound(event)
            } catch (err) {
              batchDelivered = false
              handlers.onStatus('error', `inbound_delivery_failed:${err instanceof Error ? err.message.slice(0, 120) : String(err)}`)
              break
            }
          }
          if (!batchDelivered) {
            // Keep previous cursor so the server retries delivery on next poll (deduped downstream).
            await sleepAbortable(backoffMs, abortController.signal)
            backoffMs = Math.min(30_000, backoffMs * 2)
            continue
          }
          const nextBuf = typeof data['get_updates_buf'] === 'string' ? data['get_updates_buf'] : undefined
          if (nextBuf !== undefined && nextBuf !== cursorBuf) {
            cursorBuf = nextBuf
            handlers.onCursor({ get_updates_buf: cursorBuf })
          }
        } catch (err) {
          if (stopped || abortController.signal.aborted) break
          connectedReported = false
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes('request_timeout')) {
            // Long-poll timeout is normal when no messages arrived.
            continue
          }
          handlers.onStatus('error', msg.slice(0, 160))
          await sleepAbortable(backoffMs, abortController.signal)
          backoffMs = Math.min(60_000, backoffMs * 2)
        }
      }
      if (!stopped) handlers.onStatus('disconnected')
    }

    const loopTask = pollLoop()

    const sendTyping = async (toUserId: string, contextToken: string): Promise<void> => {
      try {
        await adapterHttpRequest(`${apiBase}/ilink/bot/sendtyping`, {
          method: 'POST',
          headers: authHeaders(botToken),
          body: JSON.stringify({
            ilink_user_id: toUserId,
            context_token: contextToken,
            status: 1,
          }),
          timeoutMs: 5_000,
        })
      } catch (_typingErr) {
        // Typing indicator is best-effort and must not fail outbound delivery.
      }
    }

    const deliver = async (target: OutboundTarget, envelope: SemanticOutboundEnvelope): Promise<DeliveryOutcome> => {
      const contextToken = target.replyHandle?.kind === 'context_token' ? target.replyHandle.value.trim() : ''
      if (contextToken === '') {
        return { outcome: 'context_expired', errorCode: 'missing_context_token' }
      }
      if (envelope.kind === 'ack') {
        await sendTyping(target.externalChatId, contextToken)
        return { outcome: 'sent' }
      }
      const rendered = renderEnvelopeAsMarkdown(envelope)
      const chunks = formatMarkdownForProvider('weixin', rendered, WEIXIN_CAPABILITIES.maxTextBytes)
      let lastMessageId: string | undefined
      for (const chunk of chunks) {
        try {
          const clientId = `dsm_${randomBytes(8).toString('hex')}`
          const res = await adapterHttpRequest(`${apiBase}/ilink/bot/sendmessage`, {
            method: 'POST',
            headers: authHeaders(botToken),
            body: JSON.stringify({
              msg: {
                from_user_id: '',
                to_user_id: target.externalChatId,
                client_id: clientId,
                message_type: 2,
                message_state: 2,
                context_token: contextToken,
                item_list: [{ type: 1, text_item: { text: chunk } }],
              },
              base_info: { channel_version: 'dsmatrix-im-adapters/1' },
            }),
            timeoutMs: 10_000,
          })
          const body = res.json()
          if (isContextExpiredError(res.status, body)) {
            return { outcome: 'context_expired', errorCode: String(body['errcode'] ?? body['ret'] ?? res.status) }
          }
          if (isAuthInvalidError(res.status, body)) {
            return { outcome: 'permanent_error', errorCode: `auth_invalid_${String(res.status)}` }
          }
          if (res.status === 429 || res.status >= 500) {
            return { outcome: 'retryable', errorCode: `http_${String(res.status)}` }
          }
          const retCode = typeof body['ret'] === 'number' ? body['ret'] : 0
          if (!res.ok || retCode !== 0) {
            return { outcome: 'permanent_error', errorCode: `send_ret_${String(retCode)}` }
          }
          if (typeof body['message_id'] === 'string') lastMessageId = body['message_id']
        } catch (err) {
          return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'network_error' }
        }
      }
      return { outcome: 'sent', ...(lastMessageId !== undefined ? { messageId: lastMessageId } : {}) }
    }

    return {
      deliver,
      async disconnect(): Promise<void> {
        stopped = true
        abortController.abort()
        handlers.onStatus('disconnected')
        await Promise.race([
          loopTask.catch(() => undefined),
          new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 1_500)
            timer.unref?.()
          }),
        ])
      },
    }
  },

  async doctor(credentials, endpoints): Promise<DoctorReport> {
    const botToken = credentials['botToken']?.trim() ?? ''
    if (botToken === '') {
      return {
        status: 'incomplete',
        issues: [{ code: 'missing_bot_token', message: '缺少微信 botToken，请重新扫码绑定' }],
      }
    }
    const apiBase = normalizeApiBase(endpoints?.['apiBase'] ?? credentials['apiBase'])
    try {
      const res = await adapterHttpRequest(`${apiBase}/ilink/bot/getupdates`, {
        method: 'POST',
        headers: authHeaders(botToken),
        body: JSON.stringify({ get_updates_buf: '', base_info: { channel_version: 'dsmatrix-im-adapters/1' } }),
        timeoutMs: 5_000,
      })
      const data = res.json()
      if (isAuthInvalidError(res.status, data)) {
        return {
          status: 'error',
          issues: [{ code: 'auth_invalid', message: '微信登录凭据已失效，请解除绑定后重新扫码' }],
        }
      }
      return { status: 'ready', issues: [] }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('request_timeout')) return { status: 'ready', issues: [] }
      return {
        status: 'error',
        issues: [{ code: 'unreachable', message: `无法连接微信 iLink 服务：${msg}` }],
      }
    }
  },
  }
}

export const weixinIlinkDriver: ImChannelDriver = createWeixinIlinkDriver()
