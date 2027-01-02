/**
 * Official WeCom AI Bot WebSocket long-connection driver (`openws.work.weixin.qq.com`).
 * Handles `aibot_subscribe`, 30s `ping`/`pong`, `aibot_msg_callback`, `aibot_event_callback`,
 * cumulative streaming `aibot_respond_msg` (bound to `headers.req_id`), and automatic
 * fallback to proactive `aibot_send_msg`.
 * @module @dsmatrix/im-adapters/drivers/wecom-aibot
 */

import { createHash, randomBytes } from 'node:crypto'
import { assertSafeImEndpointUrl } from '../endpoint-guard.ts'
import { formatActionLinkMarkdown, formatMarkdownForProvider, renderEnvelopeAsMarkdown, truncateMarkdownSafely } from '../markdown.ts'
import { connectAdapterWebSocket, type AdapterWebSocket } from '../transport.ts'
import { downloadWeComInboundMedia, extractWeComContent, isMediaDownloadAborted, type WeComInboundMediaSpec } from './inbound-driver-media.ts'
import {
  assertNever,
  type AccountConnection,
  type ApprovalActionName,
  type CanonicalInboundAttachment,
  type CanonicalInboundEvent,
  type DeliveryOutcome,
  type DoctorReport,
  type ImChannelCapabilities,
  type ImChannelDriver,
  type OutboundTarget,
  type SemanticOutboundEnvelope,
} from '../types.ts'

const DEFAULT_WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'
const HEARTBEAT_INTERVAL_MS = 30_000
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const UPLOAD_CHUNK_BYTES = 512 * 1024
const ATTACHMENT_DEADLINE_MS = 65_000

const WECOM_CAPABILITIES: ImChannelCapabilities = {
  scopes: ['tenant'],
  provisionModes: ['credentials'],
  streamingMode: 'cumulative_stream',
  supportsTyping: false,
  supportsAttachments: true,
  maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  interactiveButtons: true,
  proactivePush: true,
  listGroups: false,
  supportsThreads: false,
  maxTextBytes: 4000,
}

interface PendingAck {
  resolve(frame: Record<string, unknown>): void
  reject(err: Error): void
  timer: ReturnType<typeof setTimeout>
}

interface StreamBuffer {
  readonly streamId: string
  accumulated: string
}

function makeReqId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`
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

function isRetryableWeComError(errCode: number): boolean {
  return errCode === -1 || errCode === 45009
}

function waitFollowupDelay(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false)
  if (delayMs <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function sendFollowupWithLocalRetry(
  send: () => Promise<DeliveryOutcome>,
  signal?: AbortSignal,
): Promise<DeliveryOutcome> {
  const delaysMs = [0, 250, 750] as const
  let last: DeliveryOutcome = { outcome: 'retryable', errorCode: 'wecom_followup_aborted' }
  for (const delay of delaysMs) {
    if (!(await waitFollowupDelay(delay, signal))) return last
    last = await send()
    if (last.outcome !== 'retryable') return last
  }
  return last
}

function parseInboundWeComCallback(
  accountId: string,
  frame: Record<string, unknown>,
): { event: CanonicalInboundEvent; media: WeComInboundMediaSpec[] } | undefined {
  const cmd = String(frame['cmd'] ?? '')
  const headers = frame['headers'] !== null && typeof frame['headers'] === 'object' ? frame['headers'] as Record<string, unknown> : {}
  const reqId = typeof headers['req_id'] === 'string' ? headers['req_id'].trim() : ''
  const body = frame['body'] !== null && typeof frame['body'] === 'object' ? frame['body'] as Record<string, unknown> : {}
  const from = body['from'] !== null && typeof body['from'] === 'object' ? body['from'] as Record<string, unknown> : {}
  const senderUserId = typeof from['userid'] === 'string'
    ? from['userid'].trim()
    : typeof body['userid'] === 'string'
      ? body['userid'].trim()
      : ''
  const rawChatType = String(body['chattype'] ?? body['chat_type'] ?? '').trim().toLowerCase()
  const rawChatId = typeof body['chatid'] === 'string' ? body['chatid'].trim() : ''
  const chatType: 'p2p' | 'group' = rawChatType === 'single' || rawChatType === 'p2p'
    ? 'p2p'
    : (rawChatType === '' ? (rawChatId !== '' && rawChatId !== senderUserId ? 'group' : 'p2p') : 'group')
  const chatId = rawChatId !== '' ? rawChatId : senderUserId
  const messageId = typeof body['msgid'] === 'string' && body['msgid'].trim() !== ''
    ? body['msgid'].trim()
    : (reqId !== '' ? reqId : makeReqId('wc'))
  const createTime = typeof body['create_time'] === 'number' && Number.isFinite(body['create_time'])
    ? (body['create_time'] < 1e12 ? body['create_time'] * 1000 : body['create_time'])
    : Date.now()

  if (cmd === 'aibot_event_callback') {
    const eventObj = body['event'] !== null && typeof body['event'] === 'object' ? body['event'] as Record<string, unknown> : {}
    const eventType = String(eventObj['eventtype'] ?? eventObj['event_type'] ?? '')
    if (eventType === 'template_card_event') {
      const cardEv = eventObj['template_card_event'] !== null && typeof eventObj['template_card_event'] === 'object'
        ? eventObj['template_card_event'] as Record<string, unknown>
        : {}
      const eventKey = typeof cardEv['event_key'] === 'string' ? cardEv['event_key'].trim() : ''
      const parts = eventKey.split(':')
      if (parts.length >= 2) {
        const action = parts[0]
        const approvalId = parts.slice(1).join(':')
        if (action === 'approve' || action === 'deny' || action === 'resume' || action === 'cancel' || action === 'answer') {
          return {
            event: {
              provider: 'wecom',
              accountId,
              transportMode: 'gateway',
              kind: 'card_action',
              chatType,
              externalChatId: chatId,
              threadId: '',
              sender: { externalUserId: senderUserId },
              messageId,
              text: '',
              mentionedBot: true,
              ...(reqId !== '' ? { replyHandle: { kind: 'req_id', value: reqId } } : {}),
              cardAction: { approvalId, action },
              occurredAt: createTime,
            },
            media: [],
          }
        }
      }
    }
    return undefined
  }

  if (cmd !== 'aibot_msg_callback') return undefined
  const { text, media } = extractWeComContent(body)
  if (chatId === '' || senderUserId === '' || (text === '' && media.length === 0)) return undefined
  const mentionedList = Array.isArray(body['mentioned_list'])
    ? body['mentioned_list'].filter((v): v is string => typeof v === 'string')
    : []
  const mentionedBot = chatType === 'p2p'
    || body['at_bot'] === true
    || mentionedList.some((v) => v === '@bot' || v === '@all' || v === accountId)
    || /^@(?:bot|机器人|dsmatrix)\b/iu.test(text)
  return {
    event: {
      provider: 'wecom',
      accountId,
      transportMode: 'gateway',
      kind: 'message',
      chatType,
      externalChatId: chatId,
      threadId: '',
      sender: { externalUserId: senderUserId },
      messageId,
      text,
      mentionedBot,
      ...(reqId !== '' ? { replyHandle: { kind: 'req_id', value: reqId } } : {}),
      occurredAt: createTime,
    },
    media,
  }
}

export const wecomAibotDriver: ImChannelDriver = {
  id: 'wecom',
  capabilities: WECOM_CAPABILITIES,

  async connect(account, handlers): Promise<AccountConnection> {
    const botId = account.credentials['botId']?.trim() ?? ''
    const secret = account.credentials['secret']?.trim() ?? ''
    if (botId === '' || secret === '') {
      handlers.onStatus('error', 'missing_wecom_credentials')
      throw new Error('wecom_missing_credentials')
    }
    const wsUrlRaw = (account.endpoints?.['wsUrl'] ?? account.credentials['wsUrl'] ?? DEFAULT_WECOM_WS_URL).trim()
    const wsUrl = assertSafeImEndpointUrl(wsUrlRaw, { allowedProtocols: ['wss:'] }).href
    let stopped = false
    let authFailed = false
    let ws: AdapterWebSocket | undefined
    let activeAbort = new AbortController()
    let establishTask: Promise<void> | undefined
    const inFlightTasks = new Set<Promise<void>>()
    const trackTask = (task: Promise<void>): void => {
      inFlightTasks.add(task)
      void task.finally(() => { inFlightTasks.delete(task) })
    }
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined
    let pongTimer: ReturnType<typeof setTimeout> | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let backoffMs = 2_000
    const pendingAcks = new Map<string, PendingAck>()
    const respondQueues = new Map<string, Promise<void>>()
    const MAX_STREAM_BUFFERS = 256
    const STREAM_BUFFER_TTL_MS = 15 * 60_000
    const streamBuffers = new Map<string, StreamBuffer & { updatedAt: number }>()

    const pruneStreamBuffers = (now = Date.now()): void => {
      for (const [k, v] of streamBuffers.entries()) {
        if (now - v.updatedAt > STREAM_BUFFER_TTL_MS) streamBuffers.delete(k)
      }
      while (streamBuffers.size > MAX_STREAM_BUFFERS) {
        const oldest = streamBuffers.keys().next().value
        if (oldest === undefined) break
        streamBuffers.delete(oldest)
      }
    }

    const rejectAllPending = (reason: string): void => {
      for (const [id, entry] of pendingAcks.entries()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(reason))
        pendingAcks.delete(id)
      }
    }

    const sendWithAck = (
      frame: Record<string, unknown>,
      reqId: string,
      timeoutMs = 8_000,
      signal?: AbortSignal,
    ): Promise<Record<string, unknown>> => {
      const sock = ws
      if (sock === undefined || stopped) {
        return Promise.reject(new Error('wecom_not_connected'))
      }
      if (signal?.aborted === true) {
        return Promise.reject(new Error('wecom_request_aborted'))
      }
      return new Promise((resolveAck, rejectAck) => {
        const previous = pendingAcks.get(reqId)
        if (previous !== undefined) {
          clearTimeout(previous.timer)
          pendingAcks.delete(reqId)
          previous.reject(new Error('wecom_ack_superseded'))
        }
        let settled = false
        const cleanup = (): void => {
          signal?.removeEventListener('abort', onAbort)
        }
        const finishResolve = (ackFrame: Record<string, unknown>): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          cleanup()
          resolveAck(ackFrame)
        }
        const finishReject = (err: Error): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          cleanup()
          rejectAck(err)
        }
        const timer = setTimeout(() => {
          if (pendingAcks.get(reqId)?.timer === timer) pendingAcks.delete(reqId)
          finishReject(new Error('wecom_ack_timeout'))
        }, timeoutMs)
        timer.unref?.()
        const entry: PendingAck = {
          resolve: finishResolve,
          reject: finishReject,
          timer,
        }
        const onAbort = (): void => {
          if (pendingAcks.get(reqId) === entry) pendingAcks.delete(reqId)
          finishReject(new Error('wecom_request_aborted'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        pendingAcks.set(reqId, entry)
        try {
          sock.sendText(JSON.stringify(frame))
        } catch (err) {
          if (pendingAcks.get(reqId) === entry) pendingAcks.delete(reqId)
          finishReject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    }

    const enqueueRespondByReqId = <T>(reqId: string, op: () => Promise<T>): Promise<T> => {
      const prev = respondQueues.get(reqId) ?? Promise.resolve()
      const result = prev.catch(() => undefined).then(op)
      const marker = result.then(() => undefined, () => undefined)
      respondQueues.set(reqId, marker)
      void marker.finally(() => {
        if (respondQueues.get(reqId) === marker) respondQueues.delete(reqId)
      })
      return result
    }

    const scheduleReconnect = (detail: string): void => {
      if (stopped || authFailed || reconnectTimer !== undefined) return
      if (detail.includes('auth_invalid') || detail.includes('kicked')) {
        handlers.onStatus('error', detail)
        return
      }
      const delay = backoffMs + Math.floor(Math.random() * 500)
      backoffMs = Math.min(60_000, backoffMs * 2)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        void runEstablish()
      }, delay)
      reconnectTimer.unref?.()
    }

    const clearHeartbeat = (): void => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = undefined
      }
      if (pongTimer !== undefined) {
        clearTimeout(pongTimer)
        pongTimer = undefined
      }
    }

    const establish = async (): Promise<void> => {
      if (stopped || authFailed) return
      clearHeartbeat()
      activeAbort.abort()
      activeAbort = new AbortController()
      const connAbort = activeAbort
      handlers.onStatus('connecting')
      let nextWs: AdapterWebSocket | undefined
      let sockClosed = false
      let earlyCloseReason = ''
      try {
        nextWs = await connectAdapterWebSocket(
          wsUrl,
          {
            onText(raw) {
              if (stopped || nextWs === undefined || ws !== nextWs) return
              let frame: Record<string, unknown>
              try {
                const parsed: unknown = JSON.parse(raw)
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
                frame = parsed as Record<string, unknown>
              } catch (_malformedFrame) {
                // Ignore non-JSON frames from WeCom gateway.
                return
              }
              const cmd = typeof frame['cmd'] === 'string' ? frame['cmd'] : ''
              const headers = frame['headers'] !== null && typeof frame['headers'] === 'object'
                ? frame['headers'] as Record<string, unknown>
                : {}
              const reqId = typeof headers['req_id'] === 'string' ? headers['req_id'] : ''
              if (cmd === 'pong') {
                if (pongTimer !== undefined) {
                  clearTimeout(pongTimer)
                  pongTimer = undefined
                }
                return
              }
              if (cmd === 'aibot_msg_callback' || cmd === 'aibot_event_callback') {
                const parsedCb = parseInboundWeComCallback(account.accountId, frame)
                if (parsedCb !== undefined) {
                  trackTask((async () => {
                    if (stopped || ws !== nextWs || connAbort.signal.aborted) return
                    let attachments: CanonicalInboundAttachment[] = []
                    if (parsedCb.media.length > 0) {
                      try {
                        attachments = await downloadWeComInboundMedia(parsedCb.media, connAbort.signal)
                      } catch (dlErr) {
                        if (stopped || ws !== nextWs || isMediaDownloadAborted(dlErr, connAbort.signal)) return
                        throw dlErr
                      }
                      if (stopped || ws !== nextWs || connAbort.signal.aborted) return
                    }
                    const finalEvent: CanonicalInboundEvent = attachments.length > 0
                      ? { ...parsedCb.event, attachments }
                      : parsedCb.event
                    await handlers.onInbound(finalEvent)
                  })().catch(() => undefined))
                }
                return
              }
              if (reqId !== '' && pendingAcks.has(reqId)) {
                const pending = pendingAcks.get(reqId) as PendingAck
                clearTimeout(pending.timer)
                pendingAcks.delete(reqId)
                pending.resolve(frame)
              }
            },
            onClose(_code, reason) {
              if (nextWs === undefined || ws !== nextWs) {
                sockClosed = true
                earlyCloseReason = reason || 'connection_closed'
                return
              }
              connAbort.abort()
              clearHeartbeat()
              ws = undefined
              rejectAllPending('wecom_disconnected')
              if (!stopped) {
                handlers.onStatus('disconnected', reason || 'connection_closed')
                scheduleReconnect(reason || 'connection_closed')
              }
            },
            onError(err) {
              if (stopped || nextWs === undefined || ws !== nextWs) return
              handlers.onStatus('error', err.message.slice(0, 160))
            },
          },
          { signal: connAbort.signal },
        )
        if (stopped || connAbort.signal.aborted) {
          nextWs.close(1000, 'stopped')
          return
        }
        if (sockClosed) {
          connAbort.abort()
          handlers.onStatus('disconnected', earlyCloseReason)
          scheduleReconnect(earlyCloseReason)
          return
        }
        ws = nextWs
        const subReqId = makeReqId('sub')
        const subResp = await sendWithAck({
          cmd: 'aibot_subscribe',
          headers: { req_id: subReqId },
          body: { bot_id: botId, secret },
        }, subReqId, 10_000, connAbort.signal)
        if (stopped || ws !== nextWs) {
          if (ws === nextWs) ws = undefined
          nextWs.close(1000, 'stopped')
          return
        }
        const errCode = typeof subResp['errcode'] === 'number' ? subResp['errcode'] : 0
        if (errCode !== 0) {
          const errMsg = typeof subResp['errmsg'] === 'string' ? subResp['errmsg'] : `errcode_${String(errCode)}`
          authFailed = true
          if (ws === nextWs) ws = undefined
          nextWs.close(1000, 'auth_invalid')
          handlers.onStatus('error', `auth_invalid:${String(errCode)}:${errMsg}`)
          return
        }
        backoffMs = 2_000
        handlers.onStatus('connected')
        clearHeartbeat()
        heartbeatTimer = setInterval(() => {
          if (ws === undefined || stopped) return
          const currentWs = ws
          if (pongTimer !== undefined) clearTimeout(pongTimer)
          pongTimer = setTimeout(() => {
            pongTimer = undefined
            if (ws === currentWs && !stopped) {
              currentWs.close(1001, 'pong_timeout')
            }
          }, 15_000)
          pongTimer.unref?.()
          currentWs.sendText(JSON.stringify({ cmd: 'ping', headers: { req_id: makeReqId('ping') } }))
        }, HEARTBEAT_INTERVAL_MS)
        heartbeatTimer.unref?.()
      } catch (err) {
        if (nextWs !== undefined) {
          if (ws === nextWs) ws = undefined
          nextWs.close(1000, 'establish_failed')
        }
        if (stopped) return
        const msg = err instanceof Error ? err.message : String(err)
        handlers.onStatus('error', msg.slice(0, 160))
        scheduleReconnect(msg)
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

    const sendProactiveMarkdownChunk = async (
      chatId: string,
      chunk: string,
      signal?: AbortSignal,
    ): Promise<DeliveryOutcome> => {
      const reqId = makeReqId('send')
      try {
        const resp = await sendWithAck({
          cmd: 'aibot_send_msg',
          headers: { req_id: reqId },
          body: {
            chatid: chatId,
            msgtype: 'markdown',
            markdown: { content: chunk },
          },
        }, reqId, 8_000, signal)
        const errCode = typeof resp['errcode'] === 'number' ? resp['errcode'] : 0
        if (errCode !== 0) {
          return { outcome: isRetryableWeComError(errCode) ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(errCode)}` }
        }
        return { outcome: 'sent' }
      } catch (err) {
        return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'send_error' }
      }
    }

    const sendProactiveMarkdown = async (
      chatId: string,
      markdown: string,
      signal?: AbortSignal,
    ): Promise<DeliveryOutcome> => {
      const chunks = formatMarkdownForProvider('wecom', markdown, WECOM_CAPABILITIES.maxTextBytes)
      for (const chunk of chunks) {
        const outcome = await sendProactiveMarkdownChunk(chatId, chunk, signal)
        if (outcome.outcome !== 'sent') return outcome
      }
      return { outcome: 'sent' }
    }

    const sendProactiveMarkdownChunksWithRetry = async (
      chatId: string,
      chunks: readonly string[],
      signal?: AbortSignal,
    ): Promise<DeliveryOutcome> => {
      for (const chunk of chunks) {
        const outcome = await sendFollowupWithLocalRetry(
          () => sendProactiveMarkdownChunk(chatId, chunk, signal),
          signal,
        )
        // Stop on the first failed chunk so already-delivered chunks are never resent.
        if (outcome.outcome !== 'sent') return outcome
      }
      return { outcome: 'sent' }
    }

    const sendProactiveMarkdownFollowup = async (
      chatId: string,
      markdown: string,
      signal?: AbortSignal,
    ): Promise<DeliveryOutcome> => {
      const chunks = formatMarkdownForProvider('wecom', markdown, WECOM_CAPABILITIES.maxTextBytes)
      return sendProactiveMarkdownChunksWithRetry(chatId, chunks, signal)
    }

    const sendStreamRespond = async (
      reqId: string,
      streamId: string,
      content: string,
      finish: boolean,
      signal?: AbortSignal,
    ): Promise<DeliveryOutcome> => {
      return enqueueRespondByReqId(reqId, async () => {
        try {
          const resp = await sendWithAck({
            cmd: 'aibot_respond_msg',
            headers: { req_id: reqId },
            body: {
              msgtype: 'stream',
              stream: {
                id: streamId,
                finish,
                content,
              },
            },
          }, reqId, 8_000, signal)
          const errCode = typeof resp['errcode'] === 'number' ? resp['errcode'] : 0
          if (errCode === 0) return { outcome: 'sent', messageId: streamId }
          // Expired or invalid req_id triggers fallback to proactive push.
          if (errCode === 40014 || errCode === 48002 || errCode === 846608) {
            return { outcome: 'context_expired', errorCode: `wecom_${String(errCode)}` }
          }
          return { outcome: isRetryableWeComError(errCode) ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(errCode)}` }
        } catch (err) {
          return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'respond_error' }
        }
      })
    }

    const deliverAttachment = async (
      chatId: string,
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
      const deadlineSignal = signal !== undefined
        ? AbortSignal.any([signal, AbortSignal.timeout(ATTACHMENT_DEADLINE_MS)])
        : AbortSignal.timeout(ATTACHMENT_DEADLINE_MS)
      const mediaType: 'image' | 'file' = envelope.mediaKind === 'image' ? 'image' : 'file'
      const safeFileName = (envelope.fileName.split(/[\\/]/u).at(-1) ?? 'attachment').replace(/[\r\n\0]/gu, '').trim().slice(0, 180) || 'attachment'
      const totalChunks = Math.max(1, Math.ceil(rawBuf.byteLength / UPLOAD_CHUNK_BYTES))
      const md5 = createHash('md5').update(rawBuf).digest('hex')

      const extractField = (frame: Record<string, unknown>, field: string): string => {
        const body = frame['body'] !== null && typeof frame['body'] === 'object' ? frame['body'] as Record<string, unknown> : undefined
        const fromBody = typeof body?.[field] === 'string' ? body[field].trim() : ''
        if (fromBody !== '') return fromBody
        return typeof frame[field] === 'string' ? frame[field].trim() : ''
      }

      try {
        const initReqId = makeReqId('upinit')
        const initResp = await sendWithAck({
          cmd: 'aibot_upload_media_init',
          headers: { req_id: initReqId },
          body: {
            type: mediaType,
            filename: safeFileName,
            total_size: rawBuf.byteLength,
            total_chunks: totalChunks,
            md5,
          },
        }, initReqId, 12_000, deadlineSignal)
        const initErr = typeof initResp['errcode'] === 'number' ? initResp['errcode'] : 0
        if (initErr !== 0) {
          return { outcome: isRetryableWeComError(initErr) ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(initErr)}` }
        }
        const uploadId = extractField(initResp, 'upload_id')
        if (uploadId === '') {
          return { outcome: 'permanent_error', errorCode: 'wecom_missing_upload_id' }
        }

        for (let i = 0; i < totalChunks; i += 1) {
          if (deadlineSignal.aborted) {
            return { outcome: 'retryable', errorCode: 'wecom_upload_aborted' }
          }
          const slice = rawBuf.subarray(i * UPLOAD_CHUNK_BYTES, Math.min(rawBuf.byteLength, (i + 1) * UPLOAD_CHUNK_BYTES))
          const chunkReqId = makeReqId('upchk')
          const chunkResp = await sendWithAck({
            cmd: 'aibot_upload_media_chunk',
            headers: { req_id: chunkReqId },
            body: {
              upload_id: uploadId,
              chunk_index: i,
              base64_data: slice.toString('base64'),
            },
          }, chunkReqId, 15_000, deadlineSignal)
          const chunkErr = typeof chunkResp['errcode'] === 'number' ? chunkResp['errcode'] : 0
          if (chunkErr !== 0) {
            return { outcome: isRetryableWeComError(chunkErr) ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(chunkErr)}` }
          }
        }

        const finishReqId = makeReqId('upfin')
        const finishResp = await sendWithAck({
          cmd: 'aibot_upload_media_finish',
          headers: { req_id: finishReqId },
          body: { upload_id: uploadId },
        }, finishReqId, 15_000, deadlineSignal)
        const finishErr = typeof finishResp['errcode'] === 'number' ? finishResp['errcode'] : 0
        if (finishErr !== 0) {
          return { outcome: isRetryableWeComError(finishErr) ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(finishErr)}` }
        }
        const mediaId = extractField(finishResp, 'media_id')
        if (mediaId === '') {
          return { outcome: 'permanent_error', errorCode: 'wecom_missing_media_id' }
        }

        const sendReqId = makeReqId('sendm')
        const sendResp = await sendWithAck({
          cmd: 'aibot_send_msg',
          headers: { req_id: sendReqId },
          body: {
            chatid: chatId,
            msgtype: mediaType,
            [mediaType]: { media_id: mediaId },
          },
        }, sendReqId, 10_000, deadlineSignal)
        const sendErr = typeof sendResp['errcode'] === 'number' ? sendResp['errcode'] : 0
        if (sendErr !== 0) {
          return { outcome: isRetryableWeComError(sendErr) ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(sendErr)}` }
        }
        return { outcome: 'sent', messageId: mediaId }
      } catch (err) {
        return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'wecom_upload_error' }
      }
    }

    const deliver = async (
      target: OutboundTarget,
      envelope: SemanticOutboundEnvelope,
      signal?: AbortSignal,
    ): Promise<DeliveryOutcome> => {
      if (ws === undefined) {
        return { outcome: 'retryable', errorCode: 'wecom_disconnected' }
      }
      if (envelope.kind === 'attachment') {
        return deliverAttachment(target.externalChatId, envelope, signal)
      }
      const deliverySignal = signal !== undefined ? AbortSignal.any([activeAbort.signal, signal]) : activeAbort.signal
      const reqId = target.replyHandle?.kind === 'req_id' ? target.replyHandle.value.trim() : ''

      if (envelope.kind === 'ack' && reqId !== '') {
        pruneStreamBuffers()
        const streamKey = envelope.streamKey !== undefined && envelope.streamKey !== ''
          ? envelope.streamKey
          : `${target.externalChatId}:${reqId}`
        const streamId = target.replyHandle?.streamId ?? makeReqId('str')
        streamBuffers.set(streamKey, { streamId, accumulated: envelope.text, updatedAt: Date.now() })
        const res = await sendStreamRespond(reqId, streamId, envelope.text, false, deliverySignal)
        if (res.outcome === 'sent') return res
        streamBuffers.delete(streamKey)
        return sendProactiveMarkdown(target.externalChatId, envelope.text, deliverySignal)
      }

      if (envelope.kind === 'progress' && reqId !== '') {
        pruneStreamBuffers()
        const streamKey = envelope.streamKey !== undefined && envelope.streamKey !== ''
          ? envelope.streamKey
          : `${target.externalChatId}:${reqId}`
        const existing = streamBuffers.get(streamKey) ?? streamBuffers.get(`${target.externalChatId}:${reqId}`)
        const streamId = existing?.streamId ?? makeReqId('str')
        const rawProgress = renderEnvelopeAsMarkdown(envelope)
        const progressChunks = formatMarkdownForProvider('wecom', rawProgress, WECOM_CAPABILITIES.maxTextBytes)
        const nextContent = progressChunks[0] ?? ''
        if (envelope.done) {
          streamBuffers.delete(streamKey)
          streamBuffers.delete(`${target.externalChatId}:${reqId}`)
        } else {
          streamBuffers.set(streamKey, { streamId, accumulated: nextContent, updatedAt: Date.now() })
        }
        const res = await sendStreamRespond(reqId, streamId, nextContent, envelope.done, deliverySignal)
        if (res.outcome === 'sent') return res
        if (res.outcome === 'context_expired' && envelope.notifyNonStreaming === true) {
          return sendProactiveMarkdown(target.externalChatId, rawProgress, deliverySignal)
        }
        return res
      }

      if (envelope.kind === 'progress' && envelope.notifyNonStreaming !== true) {
        return { outcome: 'sent' }
      }

      if (envelope.kind === 'run_result' && reqId !== '') {
        const primaryKey = envelope.streamKey !== undefined && envelope.streamKey !== ''
          ? envelope.streamKey
          : `${target.externalChatId}:${reqId}`
        const fallbackKey = `${target.externalChatId}:${reqId}`
        const existing = streamBuffers.get(primaryKey) ?? streamBuffers.get(fallbackKey)
        const streamId = existing?.streamId ?? makeReqId('str')
        streamBuffers.delete(primaryKey)
        streamBuffers.delete(fallbackKey)
        const text = renderEnvelopeAsMarkdown(envelope)
        const chunks = formatMarkdownForProvider('wecom', text, WECOM_CAPABILITIES.maxTextBytes)
        const firstChunk = chunks[0] ?? ''
        const res = await sendStreamRespond(reqId, streamId, firstChunk, true, deliverySignal)
        if (res.outcome === 'sent') {
          if (chunks.length > 1) {
            // First chunk already finalized the stream; never bubble retryable to avoid resending chunk 0.
            await sendProactiveMarkdownChunksWithRetry(target.externalChatId, chunks.slice(1), deliverySignal)
          }
          return res
        }
        return sendProactiveMarkdown(target.externalChatId, text, deliverySignal)
      }

      if (envelope.kind === 'approval' || envelope.kind === 'takeover') {
        const isInteractiveQuestion = envelope.kind === 'approval'
          && envelope.allowedActions.includes('answer')
          && !envelope.allowedActions.includes('approve')
        if (isInteractiveQuestion) {
          return sendProactiveMarkdown(target.externalChatId, renderEnvelopeAsMarkdown(envelope), deliverySignal)
        }
        const reqIdForCard = makeReqId('card')
        const buttonActions = envelope.allowedActions.filter((a) => a !== 'answer')
        if (buttonActions.length > 0) {
          let resp: Record<string, unknown> | undefined
          try {
            resp = await sendWithAck({
              cmd: 'aibot_send_msg',
              headers: { req_id: reqIdForCard },
              body: {
                chatid: target.externalChatId,
                msgtype: 'template_card',
                template_card: {
                  card_type: 'button_interaction',
                  main_title: { title: envelope.title },
                  sub_title_text: truncateMarkdownSafely(envelope.body, 512).text,
                  button_list: buttonActions.slice(0, 4).map((act) => ({
                    text: actionLabel(act),
                    key: `${act}:${envelope.approvalId}`,
                    style: act === 'deny' || act === 'cancel' ? 2 : 1,
                  })),
                },
              },
            }, reqIdForCard, 8_000, deliverySignal)
          } catch (_cardFallbackErr) {
            // Fall back to markdown message with short codes when template card send fails.
            resp = undefined
          }
          if (resp !== undefined) {
            const errCode = typeof resp['errcode'] === 'number' ? resp['errcode'] : 0
            if (errCode === 0) {
              const bodyTruncated = envelope.body.length > 512
              const hasActionUrl = envelope.actionUrl !== undefined && envelope.actionUrl !== ''
              if (bodyTruncated) {
                await sendProactiveMarkdownFollowup(
                  target.externalChatId,
                  renderEnvelopeAsMarkdown({ ...envelope, hideShortCodeHints: true }),
                  deliverySignal,
                )
              } else if (hasActionUrl) {
                await sendProactiveMarkdownFollowup(
                  target.externalChatId,
                  formatActionLinkMarkdown(envelope.kind, envelope.actionUrl),
                  deliverySignal,
                )
              }
              return { outcome: 'sent', messageId: reqIdForCard }
            }
          }
        }
        return sendProactiveMarkdown(target.externalChatId, renderEnvelopeAsMarkdown(envelope), deliverySignal)
      }

      return sendProactiveMarkdown(target.externalChatId, renderEnvelopeAsMarkdown(envelope), deliverySignal)
    }

    return {
      deliver,
      async disconnect(): Promise<void> {
        stopped = true
        clearHeartbeat()
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer)
          reconnectTimer = undefined
        }
        activeAbort.abort()
        rejectAllPending('wecom_stopped')
        respondQueues.clear()
        streamBuffers.clear()
        const sock = ws
        ws = undefined
        sock?.close(1000, 'shutdown')
        if (establishTask !== undefined) {
          await establishTask.catch(() => undefined)
        }
        if (inFlightTasks.size > 0) {
          let waitTimer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              Promise.allSettled([...inFlightTasks]),
              new Promise<void>((resolveWait) => {
                waitTimer = setTimeout(resolveWait, 1_500)
                waitTimer.unref?.()
              }),
            ])
          } finally {
            if (waitTimer !== undefined) clearTimeout(waitTimer)
          }
        }
        handlers.onStatus('disconnected')
      },
    }
  },

  async doctor(credentials, endpoints): Promise<DoctorReport> {
    const botId = credentials['botId']?.trim() ?? ''
    const secret = credentials['secret']?.trim() ?? ''
    if (botId === '' || secret === '') {
      return {
        status: 'incomplete',
        issues: [{ code: 'missing_credentials', message: '请填写企业微信智能机器人 Bot ID 与 Secret' }],
      }
    }
    const wsUrlRaw = (endpoints?.['wsUrl'] ?? credentials['wsUrl'] ?? DEFAULT_WECOM_WS_URL).trim()
    let wsUrl: string
    try {
      wsUrl = assertSafeImEndpointUrl(wsUrlRaw, { allowedProtocols: ['wss:'] }).href
    } catch (err) {
      return {
        status: 'error',
        issues: [{ code: err instanceof Error ? err.message : 'invalid_im_endpoint_url', message: '企业微信长连接地址不符合安全校验要求' }],
      }
    }
    try {
      const result = await new Promise<DoctorReport>((resolveReport, rejectReport) => {
        const subReqId = makeReqId('doc')
        const ac = new AbortController()
        let settled = false
        let socketRef: AdapterWebSocket | undefined
        const timer = setTimeout(() => {
          settled = true
          ac.abort()
          socketRef?.close(1000, 'doctor_timeout')
          rejectReport(new Error('doctor_timeout'))
        }, 8_000)
        void connectAdapterWebSocket(wsUrl, {
          onText(raw) {
            if (settled) return
            let frame: Record<string, unknown>
            try {
              const parsed: unknown = JSON.parse(raw)
              if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
              frame = parsed as Record<string, unknown>
            } catch (_nonJson) {
              // Ignore non-JSON frames during doctor probe.
              return
            }
            const headers = frame['headers'] !== null && typeof frame['headers'] === 'object'
              ? frame['headers'] as Record<string, unknown>
              : {}
            if (headers['req_id'] !== subReqId) return
            settled = true
            clearTimeout(timer)
            const errCode = typeof frame['errcode'] === 'number' ? frame['errcode'] : 0
            socketRef?.close(1000, 'doctor_done')
            if (errCode === 0) {
              resolveReport({ status: 'ready', issues: [] })
            } else {
              resolveReport({
                status: 'error',
                issues: [{ code: `wecom_${String(errCode)}`, message: `订阅鉴权失败：${String(frame['errmsg'] ?? errCode)}` }],
              })
            }
          },
          onClose() {
            if (settled) return
            settled = true
            clearTimeout(timer)
            rejectReport(new Error('ws_closed_before_subscribe_ack'))
          },
          onError(err) {
            if (settled) return
            settled = true
            clearTimeout(timer)
            rejectReport(err)
          },
        }, { signal: ac.signal }).then((sock) => {
          if (settled) {
            sock.close(1000, 'doctor_aborted')
            return
          }
          socketRef = sock
          sock.sendText(JSON.stringify({
            cmd: 'aibot_subscribe',
            headers: { req_id: subReqId },
            body: { bot_id: botId, secret },
          }))
        }).catch((err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          rejectReport(err)
        })
      })
      return result
    } catch (err) {
      return {
        status: 'error',
        issues: [{ code: 'unreachable', message: `无法连接企业微信长连接网关：${err instanceof Error ? err.message : String(err)}` }],
      }
    }
  },
}
