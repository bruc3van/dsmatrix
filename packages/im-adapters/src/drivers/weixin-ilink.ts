/**
 * Official WeChat iLink Bot HTTP driver (QR bind, 35s long-poll `getupdates`,
 * cursor persistence, `getconfig` + `typing_ticket` + `sendtyping` keepalive/cancel,
 * AES-128-ECB CDN media upload (`getuploadurl` + image/file `sendmessage`), and
 * text `sendmessage` echoing `context_token`).
 * Zero OpenClaw runtime dependencies.
 * @module @dsmatrix/im-adapters/drivers/weixin-ilink
 */

import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { assertSafeImEndpointUrl, isSafeWeixinBaseUrl, isSafeWeixinCdnUrl } from '../endpoint-guard.ts'
import { formatMarkdownForProvider, renderEnvelopeAsMarkdown } from '../markdown.ts'
import { adapterHttpRequest } from '../transport.ts'
import { downloadWeixinInboundMedia, extractWeixinInboundMedia, isMediaDownloadAborted } from './inbound-driver-media.ts'
import type {
  AccountConnection,
  CanonicalInboundAttachment,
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
const DEFAULT_ILINK_CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c'
const DEFAULT_QR_TTL_MS = 5 * 60_000
const LONG_POLL_TIMEOUT_MS = 40_000
const MAX_PROVISION_SESSIONS = 512
const MAX_TYPING_CACHE_ENTRIES = 512
const MAX_TYPING_GENERATION_ENTRIES = 1_000
const TYPING_TICKET_TTL_MS = 20 * 60 * 60_000
const DEFAULT_TYPING_KEEPALIVE_MS = 5_000
const MIN_TYPING_KEEPALIVE_MS = 200
const MAX_TYPING_KEEPALIVE_MS = 30_000
const MAX_TYPING_DURATION_MS = 15 * 60_000
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const ATTACHMENT_DEADLINE_MS = 65_000
const CHANNEL_BASE_INFO = { channel_version: 'dsmatrix-im-adapters/1' } as const

const WEIXIN_CAPABILITIES: ImChannelCapabilities = {
  scopes: ['user'],
  provisionModes: ['qr'],
  streamingMode: 'none',
  supportsTyping: true,
  supportsAttachments: true,
  maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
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

interface TypingTicketEntry {
  readonly ticket: string
  readonly expiresAt: number
}

interface ActiveTypingEntry {
  timer: ReturnType<typeof setInterval>
  contextToken: string
  startedAt: number
  generation: number
  inFlight: boolean
}

function normalizeApiBase(raw: string | undefined): string {
  const candidate = raw ?? process.env['DSMATRIX_WEIXIN_ILINK_API_BASE'] ?? DEFAULT_ILINK_API_BASE
  const base = candidate.trim().replace(/\/+$/u, '')
  return base === '' ? DEFAULT_ILINK_API_BASE : base
}

function normalizeCdnBase(raw: string | undefined): string {
  const candidate = raw ?? process.env['DSMATRIX_WEIXIN_CDN_BASE'] ?? DEFAULT_ILINK_CDN_BASE
  const base = candidate.trim().replace(/\/+$/u, '')
  return base === '' ? DEFAULT_ILINK_CDN_BASE : base
}

function resolveTypingKeepaliveMs(): number {
  const raw = process.env['DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS']
  if (raw === undefined || raw.trim() === '') return DEFAULT_TYPING_KEEPALIVE_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_TYPING_KEEPALIVE_MS
  return Math.max(MIN_TYPING_KEEPALIVE_MS, Math.min(MAX_TYPING_KEEPALIVE_MS, Math.floor(parsed)))
}

function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf8').toString('base64')
}

function authHeaders(botToken: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorizationtype: 'ilink_bot_token',
    authorization: `Bearer ${botToken}`,
    'x-wechat-uin': randomWechatUin(),
  }
}

function readHeaderValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const raw = headers[name.toLowerCase()]
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0].trim()
  return ''
}

function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/u).at(-1) ?? 'attachment'
  const cleaned = base.replace(/[\r\n\0]/gu, '').trim()
  return cleaned === '' ? 'attachment' : cleaned.slice(0, 180)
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

function extractIlinkErrorCode(body: Record<string, unknown>): number {
  if (typeof body['ret'] === 'number' && Number.isFinite(body['ret']) && body['ret'] !== 0) {
    return body['ret']
  }
  if (typeof body['errcode'] === 'number' && Number.isFinite(body['errcode']) && body['errcode'] !== 0) {
    return body['errcode']
  }
  return 0
}

function combineSignals(signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => s !== undefined)
  if (active.length === 0) return undefined
  if (active.length === 1) return active[0]
  return AbortSignal.any(active)
}

function isContextExpiredError(status: number, body: Record<string, unknown>): boolean {
  const errCode = String(body['errcode'] ?? body['ret'] ?? body['code'] ?? '').toLowerCase()
  const errMsg = String(body['errmsg'] ?? body['message'] ?? '').toLowerCase()
  if (errCode.includes('context_expired') || errCode === '-14001') return true
  if (errMsg.includes('context_token') || errMsg.includes('context token') || errMsg.includes('context expired')) {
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
      const apiBase = assertSafeImEndpointUrl(
        normalizeApiBase(opts.endpoints?.['apiBase']),
        { allowedProtocols: ['https:'] },
      ).href.replace(/\/+$/u, '')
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
        if (ilinkUserId === '') return { status: 'denied', reason: 'missing_ilink_user_id' }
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
      const boundIlinkUserId = (account.credentials['ilinkUserId'] ?? '').trim()
      const apiBase = assertSafeImEndpointUrl(
        normalizeApiBase(account.endpoints?.['apiBase'] ?? account.credentials['apiBase']),
        { allowedProtocols: ['https:'] },
      ).href.replace(/\/+$/u, '')
      const configuredCdnBaseRaw = account.endpoints?.['cdnBase'] ?? account.credentials['cdnBase']
      const configuredCdnBase = configuredCdnBaseRaw !== undefined && configuredCdnBaseRaw.trim() !== ''
        ? assertSafeImEndpointUrl(configuredCdnBaseRaw.trim(), { allowedProtocols: ['https:'] }).href.replace(/\/+$/u, '')
        : undefined
      const cdnBase = assertSafeImEndpointUrl(
        normalizeCdnBase(configuredCdnBase),
        { allowedProtocols: ['https:'] },
      ).href.replace(/\/+$/u, '')
      const typingKeepaliveMs = resolveTypingKeepaliveMs()
      let cursorBuf = account.cursor?.['get_updates_buf'] ?? ''
      const abortController = new AbortController()
      let stopped = false
      let backoffMs = 2_000
      const typingTicketCache = new Map<string, TypingTicketEntry>()
      const activeTyping = new Map<string, ActiveTypingEntry>()
      const typingGeneration = new Map<string, number>()
      const typingChain = new Map<string, Promise<void>>()

      const bumpTypingGeneration = (toUserId: string): number => {
        const prev = typingGeneration.get(toUserId) ?? 0
        if (prev !== 0) {
          typingGeneration.delete(toUserId)
        } else {
          while (typingGeneration.size >= MAX_TYPING_GENERATION_ENTRIES) {
            const oldest = typingGeneration.keys().next().value
            if (oldest === undefined) break
            typingGeneration.delete(oldest)
          }
        }
        const next = prev + 1
        typingGeneration.set(toUserId, next)
        return next
      }

      const enqueueTypingOp = (toUserId: string, op: () => Promise<void>): Promise<void> => {
        const prev = typingChain.get(toUserId) ?? Promise.resolve()
        const next = prev.catch(() => undefined).then(op)
        typingChain.set(toUserId, next)
        void next.finally(() => {
          if (typingChain.get(toUserId) === next) typingChain.delete(toUserId)
        })
        return next
      }

      const pruneTypingTickets = (now = Date.now()): void => {
        for (const [uid, entry] of typingTicketCache.entries()) {
          if (entry.expiresAt <= now) typingTicketCache.delete(uid)
        }
        while (typingTicketCache.size >= MAX_TYPING_CACHE_ENTRIES) {
          const oldest = typingTicketCache.keys().next().value
          if (oldest === undefined) break
          typingTicketCache.delete(oldest)
        }
      }

      const getTypingTicket = async (
        toUserId: string,
        contextToken: string,
        forceRefresh = false,
      ): Promise<string | undefined> => {
        const now = Date.now()
        if (!forceRefresh) {
          const cached = typingTicketCache.get(toUserId)
          if (cached !== undefined && cached.expiresAt > now) {
            return cached.ticket
          }
        }
        try {
          const res = await adapterHttpRequest(`${apiBase}/ilink/bot/getconfig`, {
            method: 'POST',
            headers: authHeaders(botToken),
            body: JSON.stringify({
              ilink_user_id: toUserId,
              ...(contextToken !== '' ? { context_token: contextToken } : {}),
              base_info: CHANNEL_BASE_INFO,
            }),
            timeoutMs: 5_000,
            signal: abortController.signal,
          })
          if (!res.ok) return undefined
          const data = res.json()
          const retCode = extractIlinkErrorCode(data)
          const ticket = typeof data['typing_ticket'] === 'string' ? data['typing_ticket'].trim() : ''
          if (retCode !== 0 || ticket === '') return undefined
          pruneTypingTickets(now)
          typingTicketCache.set(toUserId, { ticket, expiresAt: now + TYPING_TICKET_TTL_MS })
          return ticket
        } catch (_configErr) {
          // Typing ticket fetch is best-effort and must not fail outbound delivery.
          return undefined
        }
      }

      const sendTypingStatus = async (
        toUserId: string,
        contextToken: string,
        status: 1 | 2,
        retried = false,
      ): Promise<boolean> => {
        if (stopped || abortController.signal.aborted) return false
        const ticket = await getTypingTicket(toUserId, contextToken, retried)
        if (ticket === undefined) return false
        try {
          const res = await adapterHttpRequest(`${apiBase}/ilink/bot/sendtyping`, {
            method: 'POST',
            headers: authHeaders(botToken),
            body: JSON.stringify({
              ilink_user_id: toUserId,
              typing_ticket: ticket,
              status,
              base_info: CHANNEL_BASE_INFO,
            }),
            timeoutMs: 5_000,
            signal: abortController.signal,
          })
          const data = res.json()
          const retCode = extractIlinkErrorCode(data)
          if (res.ok && retCode === 0) return true
          if (!retried) {
            typingTicketCache.delete(toUserId)
            return sendTypingStatus(toUserId, contextToken, status, true)
          }
          return false
        } catch (_typingErr) {
          // Typing indicator is best-effort and must not fail outbound delivery.
          return false
        }
      }

      const clearTypingTimer = (toUserId: string): ActiveTypingEntry | undefined => {
        const entry = activeTyping.get(toUserId)
        if (entry === undefined) return undefined
        clearInterval(entry.timer)
        activeTyping.delete(toUserId)
        return entry
      }

      const stopTyping = async (toUserId: string, fallbackContextToken = '', forceSend = false): Promise<void> => {
        bumpTypingGeneration(toUserId)
        const removed = clearTypingTimer(toUserId)
        const hasCachedTicket = typingTicketCache.has(toUserId)
        const hasInFlightTyping = typingChain.has(toUserId)
        if (removed === undefined && !hasInFlightTyping && !forceSend) return
        const ctxToken = fallbackContextToken !== '' ? fallbackContextToken : (removed?.contextToken ?? '')
        if (ctxToken === '' && !hasCachedTicket) return
        await enqueueTypingOp(toUserId, async () => {
          await sendTypingStatus(toUserId, ctxToken, 2)
        })
      }

      const startOrRefreshTyping = async (toUserId: string, contextToken: string): Promise<void> => {
        if (stopped || abortController.signal.aborted) return
        const existing = activeTyping.get(toUserId)
        const gen = existing !== undefined ? existing.generation : bumpTypingGeneration(toUserId)
        await enqueueTypingOp(toUserId, async () => {
          if (stopped || abortController.signal.aborted) return
          if (typingGeneration.get(toUserId) !== gen) return
          const sent = await sendTypingStatus(toUserId, contextToken, 1)
          if (!sent || stopped || abortController.signal.aborted) return
          if (typingGeneration.get(toUserId) !== gen) return
          const now = Date.now()
          const cur = activeTyping.get(toUserId)
          if (cur !== undefined && cur.generation === gen) {
            cur.contextToken = contextToken
            cur.startedAt = now
            return
          }
          clearTypingTimer(toUserId)
          while (activeTyping.size >= MAX_TYPING_CACHE_ENTRIES) {
            const oldestKey = activeTyping.keys().next().value
            if (oldestKey === undefined) break
            clearTypingTimer(oldestKey)
          }
          const entry: ActiveTypingEntry = {
            contextToken,
            startedAt: now,
            generation: gen,
            inFlight: false,
            timer: setInterval(() => {
              if (stopped || abortController.signal.aborted || typingGeneration.get(toUserId) !== gen) {
                clearTypingTimer(toUserId)
                return
              }
              if (Date.now() - entry.startedAt >= MAX_TYPING_DURATION_MS) {
                void stopTyping(toUserId, entry.contextToken)
                return
              }
              if (entry.inFlight) return
              entry.inFlight = true
              void enqueueTypingOp(toUserId, async () => {
                if (stopped || abortController.signal.aborted || typingGeneration.get(toUserId) !== gen) {
                  clearTypingTimer(toUserId)
                  return
                }
                const ok = await sendTypingStatus(toUserId, entry.contextToken, 1)
                if (!ok && activeTyping.get(toUserId) === entry) {
                  clearTypingTimer(toUserId)
                }
              }).finally(() => {
                entry.inFlight = false
              })
            }, typingKeepaliveMs),
          }
          entry.timer.unref?.()
          activeTyping.set(toUserId, entry)
        })
      }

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
                base_info: CHANNEL_BASE_INFO,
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
              connectedReported = false
              handlers.onStatus('error', `getupdates_http_${String(res.status)}`)
              await sleepAbortable(backoffMs, abortController.signal)
              backoffMs = Math.min(60_000, backoffMs * 2)
              continue
            }
            const retCode = extractIlinkErrorCode(data)
            if (retCode !== 0) {
              connectedReported = false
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
              const text = extractInboundText(msg)
              const mediaSpecs = extractWeixinInboundMedia(msg)
              let messageId: string
              if (typeof msg['message_id'] === 'string' && msg['message_id'].trim() !== '') {
                messageId = msg['message_id'].trim()
              } else if (msg['seq'] !== undefined && msg['seq'] !== null && String(msg['seq']).trim() !== '') {
                messageId = `wxm_${String(msg['seq']).trim()}`
              } else {
                const deterministicDigest = createHash('sha256')
                  .update(`${fromUserId}:${String(msg['create_time_ms'] ?? '')}:${text}:${String(mediaSpecs.length)}`, 'utf8')
                  .digest('hex')
                  .slice(0, 24)
                messageId = `wxm_${deterministicDigest}`
              }
              if (fromUserId === '' || (text === '' && mediaSpecs.length === 0)) continue
              if (boundIlinkUserId !== '' && fromUserId !== boundIlinkUserId) {
                console.warn(`[weixin-ilink] ignoring inbound message from unexpected sender for account ${account.accountId}`)
                continue
              }
              if (stopped || abortController.signal.aborted) {
                batchDelivered = false
                break
              }
              let attachments: CanonicalInboundAttachment[] = []
              if (mediaSpecs.length > 0) {
                try {
                  attachments = await downloadWeixinInboundMedia({
                    items: mediaSpecs,
                    apiBase,
                    cdnBase,
                    signal: abortController.signal,
                  })
                } catch (dlErr) {
                  if (stopped || isMediaDownloadAborted(dlErr, abortController.signal)) {
                    batchDelivered = false
                    break
                  }
                  throw dlErr
                }
                if (stopped || abortController.signal.aborted) {
                  batchDelivered = false
                  break
                }
              }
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
                ...(attachments.length > 0 ? { attachments } : {}),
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
              if (stopped || abortController.signal.aborted) break
              // Keep previous cursor so the server retries delivery on next poll (deduped downstream).
              await sleepAbortable(backoffMs, abortController.signal)
              backoffMs = Math.min(30_000, backoffMs * 2)
              continue
            }
            const nextBuf = typeof data['get_updates_buf'] === 'string' ? data['get_updates_buf'] : undefined
            if (nextBuf !== undefined && nextBuf !== '' && nextBuf !== cursorBuf) {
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

      const sendIlinkItems = async (
        toUserId: string,
        contextToken: string,
        itemList: ReadonlyArray<Record<string, unknown>>,
        signal?: AbortSignal,
      ): Promise<DeliveryOutcome> => {
        try {
          const clientId = `dsm_${randomBytes(8).toString('hex')}`
          const reqSignal = combineSignals([abortController.signal, signal])
          const res = await adapterHttpRequest(`${apiBase}/ilink/bot/sendmessage`, {
            method: 'POST',
            headers: authHeaders(botToken),
            body: JSON.stringify({
              msg: {
                from_user_id: '',
                to_user_id: toUserId,
                client_id: clientId,
                message_type: 2,
                message_state: 2,
                context_token: contextToken,
                item_list: itemList,
              },
              base_info: CHANNEL_BASE_INFO,
            }),
            timeoutMs: 12_000,
            ...(reqSignal !== undefined ? { signal: reqSignal } : {}),
          })
          const body = res.json()
          if (isAuthInvalidError(res.status, body)) {
            return { outcome: 'permanent_error', errorCode: `auth_invalid_${String(res.status)}` }
          }
          if (isContextExpiredError(res.status, body)) {
            return { outcome: 'context_expired', errorCode: String(body['errcode'] ?? body['ret'] ?? res.status) }
          }
          if (res.status === 429 || res.status >= 500) {
            return { outcome: 'retryable', errorCode: `http_${String(res.status)}` }
          }
          const retCode = extractIlinkErrorCode(body)
          if (!res.ok || retCode !== 0) {
            return { outcome: 'permanent_error', errorCode: `send_ret_${String(retCode)}` }
          }
          const messageId = typeof body['message_id'] === 'string' ? body['message_id'] : undefined
          return { outcome: 'sent', ...(messageId !== undefined ? { messageId } : {}) }
        } catch (err) {
          return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'network_error' }
        }
      }

      const deliverAttachment = async (
        toUserId: string,
        contextToken: string,
        envelope: Extract<SemanticOutboundEnvelope, { kind: 'attachment' }>,
        signal?: AbortSignal,
      ): Promise<DeliveryOutcome> => {
        if (typeof envelope.dataBase64 !== 'string' || envelope.dataBase64.trim() === '') {
          return { outcome: 'permanent_error', errorCode: 'missing_attachment_data' }
        }
        const rawBuf = Buffer.from(envelope.dataBase64, 'base64')
        if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_ATTACHMENT_BYTES) {
          return { outcome: 'permanent_error', errorCode: 'attachment_size_out_of_range' }
        }

        const deadlineSignal = combineSignals([
          abortController.signal,
          signal,
          AbortSignal.timeout(ATTACHMENT_DEADLINE_MS),
        ])
        const aesKeyBytes = randomBytes(16)
        const aesKeyHex = aesKeyBytes.toString('hex')
        const fileKey = randomBytes(16).toString('hex')
        const rawMd5 = createHash('md5').update(rawBuf).digest('hex')
        const cipher = createCipheriv('aes-128-ecb', aesKeyBytes, null)
        const encryptedBuf = Buffer.concat([cipher.update(rawBuf), cipher.final()])
        const fileSize = encryptedBuf.byteLength
        const mediaType = envelope.mediaKind === 'image' ? 1 : 3

        let uploadUrlRes
        try {
          uploadUrlRes = await adapterHttpRequest(`${apiBase}/ilink/bot/getuploadurl`, {
            method: 'POST',
            headers: authHeaders(botToken),
            body: JSON.stringify({
              filekey: fileKey,
              media_type: mediaType,
              to_user_id: toUserId,
              rawsize: rawBuf.byteLength,
              rawfilemd5: rawMd5,
              filesize: fileSize,
              no_need_thumb: true,
              aeskey: aesKeyHex,
              base_info: CHANNEL_BASE_INFO,
            }),
            timeoutMs: 12_000,
            ...(deadlineSignal !== undefined ? { signal: deadlineSignal } : {}),
          })
        } catch (err) {
          return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'getuploadurl_error' }
        }

        if (uploadUrlRes.status === 429 || uploadUrlRes.status >= 500) {
          return { outcome: 'retryable', errorCode: `getuploadurl_http_${String(uploadUrlRes.status)}` }
        }
        let uploadUrlBody: Record<string, unknown>
        try {
          uploadUrlBody = uploadUrlRes.json()
        } catch (_invalidUploadJson) {
          // Non-JSON upload URL response treated as retryable upstream failure.
          return { outcome: 'retryable', errorCode: 'invalid_upload_url_response' }
        }
        if (isAuthInvalidError(uploadUrlRes.status, uploadUrlBody)) {
          return { outcome: 'permanent_error', errorCode: `auth_invalid_${String(uploadUrlRes.status)}` }
        }
        if (isContextExpiredError(uploadUrlRes.status, uploadUrlBody)) {
          return { outcome: 'context_expired', errorCode: String(uploadUrlBody['errcode'] ?? uploadUrlBody['ret'] ?? uploadUrlRes.status) }
        }
        const uploadRet = extractIlinkErrorCode(uploadUrlBody)
        if (!uploadUrlRes.ok || uploadRet !== 0) {
          return { outcome: 'permanent_error', errorCode: `getuploadurl_ret_${String(uploadRet)}` }
        }

        const rawFullUrl = typeof uploadUrlBody['upload_full_url'] === 'string' ? uploadUrlBody['upload_full_url'].trim() : ''
        const uploadParam = typeof uploadUrlBody['upload_param'] === 'string' ? uploadUrlBody['upload_param'].trim() : ''
        let uploadUrl = ''
        if (rawFullUrl !== '') {
          uploadUrl = rawFullUrl
        } else if (uploadParam !== '') {
          uploadUrl = `${cdnBase}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(fileKey)}`
        }
        if (uploadUrl === '' || !isSafeWeixinCdnUrl(uploadUrl, apiBase, cdnBase)) {
          return { outcome: 'permanent_error', errorCode: 'unsafe_or_missing_upload_url' }
        }

        let cdnRes
        try {
          cdnRes = await adapterHttpRequest(uploadUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: encryptedBuf,
            timeoutMs: 30_000,
            ...(deadlineSignal !== undefined ? { signal: deadlineSignal } : {}),
          })
        } catch (err) {
          return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'cdn_upload_error' }
        }
        if (cdnRes.status === 429 || cdnRes.status >= 500) {
          return { outcome: 'retryable', errorCode: `cdn_http_${String(cdnRes.status)}` }
        }
        if (!cdnRes.ok) {
          return { outcome: 'permanent_error', errorCode: `cdn_http_${String(cdnRes.status)}` }
        }
        const encryptParam = readHeaderValue(cdnRes.headers, 'x-encrypted-param')
        if (encryptParam === '') {
          return { outcome: 'retryable', errorCode: 'missing_encrypted_param' }
        }

        // WeChat iLink expects Base64 of the 32-char ASCII hex key string rather than raw 16-byte key bytes.
        const aesKeyBase64 = Buffer.from(aesKeyHex, 'utf8').toString('base64')
        const safeFileName = sanitizeFileName(envelope.fileName)
        const item = envelope.mediaKind === 'image'
          ? {
              type: 2,
              image_item: {
                media: {
                  encrypt_query_param: encryptParam,
                  aes_key: aesKeyBase64,
                  encrypt_type: 1,
                },
                mid_size: fileSize,
              },
            }
          : {
              type: 4,
              file_item: {
                media: {
                  encrypt_query_param: encryptParam,
                  aes_key: aesKeyBase64,
                  encrypt_type: 1,
                },
                file_name: safeFileName,
                len: String(rawBuf.byteLength),
              },
            }
        return sendIlinkItems(toUserId, contextToken, [item], deadlineSignal)
      }

      const deliver = async (
        target: OutboundTarget,
        envelope: SemanticOutboundEnvelope,
        signal?: AbortSignal,
      ): Promise<DeliveryOutcome> => {
        const contextToken = target.replyHandle?.kind === 'context_token' ? target.replyHandle.value.trim() : ''
        if (contextToken === '') {
          if (
            envelope.kind === 'run_result'
            || envelope.kind === 'approval'
            || envelope.kind === 'takeover'
            || envelope.kind === 'notice'
          ) {
            bumpTypingGeneration(target.externalChatId)
            clearTypingTimer(target.externalChatId)
          }
          return { outcome: 'context_expired', errorCode: 'missing_context_token' }
        }
        if (envelope.kind === 'ack') {
          await startOrRefreshTyping(target.externalChatId, contextToken)
          if (envelope.notifyNonStreaming !== true) {
            return { outcome: 'sent' }
          }
        }
        if (envelope.kind === 'progress') {
          if (envelope.done) {
            await stopTyping(target.externalChatId, contextToken, true)
            if (envelope.notifyNonStreaming !== true || envelope.body.trim() === '') {
              return { outcome: 'sent' }
            }
          } else {
            await startOrRefreshTyping(target.externalChatId, contextToken)
            if (envelope.notifyNonStreaming !== true) {
              return { outcome: 'sent' }
            }
          }
        }
        if (envelope.kind === 'attachment') {
          await stopTyping(target.externalChatId, contextToken)
          return deliverAttachment(target.externalChatId, contextToken, envelope, signal)
        }
        if (envelope.kind === 'approval' || envelope.kind === 'takeover') {
          await stopTyping(target.externalChatId, contextToken)
        }

        const rendered = renderEnvelopeAsMarkdown(envelope)
        const chunks = formatMarkdownForProvider('weixin', rendered, WEIXIN_CAPABILITIES.maxTextBytes)
        let lastMessageId: string | undefined
        for (const chunk of chunks) {
          const outcome = await sendIlinkItems(target.externalChatId, contextToken, [
            { type: 1, text_item: { text: chunk } },
          ], signal)
          if (outcome.outcome !== 'sent') {
            if (envelope.kind === 'run_result' || envelope.kind === 'notice') {
              await stopTyping(target.externalChatId, contextToken)
            }
            return outcome
          }
          if (outcome.messageId !== undefined) lastMessageId = outcome.messageId
        }
        if (envelope.kind === 'run_result' || envelope.kind === 'notice') {
          await stopTyping(target.externalChatId, contextToken)
        }
        return { outcome: 'sent', ...(lastMessageId !== undefined ? { messageId: lastMessageId } : {}) }
      }

      return {
        deliver,
        async disconnect(): Promise<void> {
          stopped = true
          for (const uid of [...activeTyping.keys()]) {
            clearTypingTimer(uid)
          }
          typingTicketCache.clear()
          typingGeneration.clear()
          abortController.abort()
          const inFlightTyping = [...typingChain.values()]
          let waitTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              Promise.allSettled([loopTask, ...inFlightTyping]),
              new Promise<void>((resolveWait) => {
                waitTimer = setTimeout(resolveWait, 1_500)
                waitTimer.unref?.()
              }),
            ])
          } finally {
            if (waitTimer !== undefined) clearTimeout(waitTimer)
          }
          handlers.onStatus('disconnected')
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
      let apiBase: string
      try {
        apiBase = assertSafeImEndpointUrl(
          normalizeApiBase(endpoints?.['apiBase'] ?? credentials['apiBase']),
          { allowedProtocols: ['https:'] },
        ).href.replace(/\/+$/u, '')
      } catch (err) {
        return {
          status: 'error',
          issues: [{ code: err instanceof Error ? err.message : 'invalid_im_endpoint_url', message: '微信 iLink 地址不符合安全校验要求' }],
        }
      }
      try {
        const res = await adapterHttpRequest(`${apiBase}/ilink/bot/getupdates`, {
          method: 'POST',
          headers: authHeaders(botToken),
          body: JSON.stringify({ get_updates_buf: '', base_info: CHANNEL_BASE_INFO }),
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
