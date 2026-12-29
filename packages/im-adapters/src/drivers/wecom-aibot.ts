/**
 * Official WeCom AI Bot WebSocket long-connection driver (`openws.work.weixin.qq.com`).
 * Handles `aibot_subscribe`, 30s `ping`/`pong`, `aibot_msg_callback`, `aibot_event_callback`,
 * cumulative streaming `aibot_respond_msg` (bound to `headers.req_id`), and automatic
 * fallback to proactive `aibot_send_msg`.
 * @module @dsmatrix/im-adapters/drivers/wecom-aibot
 */

import { randomBytes } from 'node:crypto'
import { formatMarkdownForProvider, renderEnvelopeAsMarkdown } from '../markdown.ts'
import { connectAdapterWebSocket, type AdapterWebSocket } from '../transport.ts'
import type {
  AccountConnection,
  ApprovalActionName,
  CanonicalInboundEvent,
  DeliveryOutcome,
  DoctorReport,
  ImChannelCapabilities,
  ImChannelDriver,
  OutboundTarget,
  SemanticOutboundEnvelope,
} from '../types.ts'

const DEFAULT_WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'
const HEARTBEAT_INTERVAL_MS = 30_000

const WECOM_CAPABILITIES: ImChannelCapabilities = {
  scopes: ['tenant'],
  provisionModes: ['credentials'],
  streamingMode: 'cumulative_stream',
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
  }
}

function parseInboundWeComCallback(accountId: string, frame: Record<string, unknown>): CanonicalInboundEvent | undefined {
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
  const rawChatType = String(body['chattype'] ?? body['chat_type'] ?? '').toLowerCase()
  const chatType: 'p2p' | 'group' = rawChatType === 'group' ? 'group' : 'p2p'
  const chatId = typeof body['chatid'] === 'string' && body['chatid'].trim() !== ''
    ? body['chatid'].trim()
    : senderUserId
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
          }
        }
      }
    }
    return undefined
  }

  if (cmd !== 'aibot_msg_callback') return undefined
  const textObj = body['text'] !== null && typeof body['text'] === 'object' ? body['text'] as Record<string, unknown> : {}
  const text = typeof textObj['content'] === 'string' ? textObj['content'].trim() : ''
  if (chatId === '' || senderUserId === '' || text === '') return undefined
  const mentionedList = Array.isArray(body['mentioned_list'])
    ? body['mentioned_list'].filter((v): v is string => typeof v === 'string')
    : []
  const mentionedBot = chatType === 'p2p'
    || body['at_bot'] === true
    || mentionedList.some((v) => v === '@bot' || v === '@all' || v === accountId)
    || /^@(?:bot|机器人|dsmatrix)\b/iu.test(text)
  return {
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
    const wsUrl = (account.endpoints?.['wsUrl'] ?? account.credentials['wsUrl'] ?? DEFAULT_WECOM_WS_URL).trim()
    let stopped = false
    let authFailed = false
    let ws: AdapterWebSocket | undefined
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let backoffMs = 2_000
    const pendingAcks = new Map<string, PendingAck>()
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

    const sendWithAck = (frame: Record<string, unknown>, reqId: string, timeoutMs = 8_000): Promise<Record<string, unknown>> => {
      const sock = ws
      if (sock === undefined || stopped) {
        return Promise.reject(new Error('wecom_not_connected'))
      }
      return new Promise((resolveAck, rejectAck) => {
        const timer = setTimeout(() => {
          pendingAcks.delete(reqId)
          rejectAck(new Error('wecom_ack_timeout'))
        }, timeoutMs)
        timer.unref?.()
        pendingAcks.set(reqId, { resolve: resolveAck, reject: rejectAck, timer })
        try {
          sock.sendText(JSON.stringify(frame))
        } catch (err) {
          clearTimeout(timer)
          pendingAcks.delete(reqId)
          rejectAck(err instanceof Error ? err : new Error(String(err)))
        }
      })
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
        void establish()
      }, delay)
      reconnectTimer.unref?.()
    }

    const clearHeartbeat = (): void => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = undefined
      }
    }

    const establish = async (): Promise<void> => {
      if (stopped) return
      handlers.onStatus('connecting')
      try {
        const nextWs = await connectAdapterWebSocket(wsUrl, {
          onText(raw) {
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
            if (cmd === 'pong') return
            if (cmd === 'aibot_msg_callback' || cmd === 'aibot_event_callback') {
              const event = parseInboundWeComCallback(account.accountId, frame)
              if (event !== undefined) void handlers.onInbound(event).catch(() => undefined)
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
            clearHeartbeat()
            ws = undefined
            rejectAllPending('wecom_disconnected')
            if (!stopped) {
              handlers.onStatus('disconnected', reason || 'connection_closed')
              scheduleReconnect(reason || 'connection_closed')
            }
          },
          onError(err) {
            handlers.onStatus('error', err.message.slice(0, 160))
          },
        })
        ws = nextWs
        const subReqId = makeReqId('sub')
        const subResp = await sendWithAck({
          cmd: 'aibot_subscribe',
          headers: { req_id: subReqId },
          body: { bot_id: botId, secret },
        }, subReqId, 10_000)
        const errCode = typeof subResp['errcode'] === 'number' ? subResp['errcode'] : 0
        if (errCode !== 0) {
          const errMsg = typeof subResp['errmsg'] === 'string' ? subResp['errmsg'] : `errcode_${String(errCode)}`
          authFailed = true
          nextWs.close(1000, 'auth_invalid')
          ws = undefined
          handlers.onStatus('error', `auth_invalid:${String(errCode)}:${errMsg}`)
          return
        }
        backoffMs = 2_000
        handlers.onStatus('connected')
        clearHeartbeat()
        heartbeatTimer = setInterval(() => {
          if (ws === undefined || stopped) return
          ws.sendText(JSON.stringify({ cmd: 'ping', headers: { req_id: makeReqId('ping') } }))
        }, HEARTBEAT_INTERVAL_MS)
        heartbeatTimer.unref?.()
      } catch (err) {
        if (stopped) return
        const msg = err instanceof Error ? err.message : String(err)
        handlers.onStatus('error', msg.slice(0, 160))
        scheduleReconnect(msg)
      }
    }

    await establish()

    const sendProactiveMarkdown = async (chatId: string, markdown: string): Promise<DeliveryOutcome> => {
      const chunks = formatMarkdownForProvider('wecom', markdown, WECOM_CAPABILITIES.maxTextBytes)
      for (const chunk of chunks) {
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
          }, reqId, 8_000)
          const errCode = typeof resp['errcode'] === 'number' ? resp['errcode'] : 0
          if (errCode !== 0) {
            return { outcome: errCode === 45009 ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(errCode)}` }
          }
        } catch (err) {
          return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'send_error' }
        }
      }
      return { outcome: 'sent' }
    }

    const sendStreamRespond = async (
      reqId: string,
      streamId: string,
      content: string,
      finish: boolean,
    ): Promise<DeliveryOutcome> => {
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
        }, reqId, 8_000)
        const errCode = typeof resp['errcode'] === 'number' ? resp['errcode'] : 0
        if (errCode === 0) return { outcome: 'sent', messageId: streamId }
        // Expired or invalid req_id triggers fallback to proactive push.
        if (errCode === 40014 || errCode === 48002 || errCode === 846608) {
          return { outcome: 'context_expired', errorCode: `wecom_${String(errCode)}` }
        }
        return { outcome: errCode === 45009 ? 'retryable' : 'permanent_error', errorCode: `wecom_${String(errCode)}` }
      } catch (err) {
        return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'respond_error' }
      }
    }

    const deliver = async (target: OutboundTarget, envelope: SemanticOutboundEnvelope): Promise<DeliveryOutcome> => {
      if (ws === undefined) {
        return { outcome: 'retryable', errorCode: 'wecom_disconnected' }
      }
      const reqId = target.replyHandle?.kind === 'req_id' ? target.replyHandle.value.trim() : ''

      if (envelope.kind === 'ack' && reqId !== '') {
        pruneStreamBuffers()
        const streamKey = `${target.externalChatId}:${reqId}`
        const streamId = target.replyHandle?.streamId ?? makeReqId('str')
        streamBuffers.set(streamKey, { streamId, accumulated: envelope.text, updatedAt: Date.now() })
        const res = await sendStreamRespond(reqId, streamId, envelope.text, false)
        if (res.outcome === 'sent') return res
        streamBuffers.delete(streamKey)
        return sendProactiveMarkdown(target.externalChatId, envelope.text)
      }

      if (envelope.kind === 'progress' && reqId !== '') {
        pruneStreamBuffers()
        const streamKey = envelope.streamKey ?? `${target.externalChatId}:${reqId}`
        const existing = streamBuffers.get(streamKey)
        const streamId = existing?.streamId ?? makeReqId('str')
        const piece = renderEnvelopeAsMarkdown(envelope)
        const nextAccumulated = existing === undefined ? piece : `${existing.accumulated}\n\n${piece}`
        if (envelope.done) streamBuffers.delete(streamKey)
        else streamBuffers.set(streamKey, { streamId, accumulated: nextAccumulated, updatedAt: Date.now() })
        const res = await sendStreamRespond(reqId, streamId, nextAccumulated, envelope.done)
        if (res.outcome === 'sent') return res
        if (res.outcome === 'context_expired') {
          return sendProactiveMarkdown(target.externalChatId, nextAccumulated)
        }
        return res
      }

      if (envelope.kind === 'run_result' && reqId !== '') {
        const streamKey = `${target.externalChatId}:${reqId}`
        const existing = streamBuffers.get(streamKey)
        const streamId = existing?.streamId ?? makeReqId('str')
        streamBuffers.delete(streamKey)
        const text = renderEnvelopeAsMarkdown(envelope)
        const res = await sendStreamRespond(reqId, streamId, text, true)
        if (res.outcome === 'sent') return res
        return sendProactiveMarkdown(target.externalChatId, text)
      }

      if (envelope.kind === 'approval' || envelope.kind === 'takeover') {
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
                  sub_title_text: envelope.body.slice(0, 512),
                  button_list: buttonActions.slice(0, 4).map((act) => ({
                    text: actionLabel(act),
                    key: `${act}:${envelope.approvalId}`,
                    style: act === 'deny' || act === 'cancel' ? 2 : 1,
                  })),
                },
              },
            }, reqIdForCard, 8_000)
          } catch (_cardFallbackErr) {
            // Fall back to markdown message with short codes when template card send fails.
            resp = undefined
          }
          if (resp !== undefined) {
            const errCode = typeof resp['errcode'] === 'number' ? resp['errcode'] : 0
            if (errCode === 0) {
              const needsDetailFollowup = envelope.kind === 'takeover'
                || (envelope.actionUrl !== undefined && envelope.actionUrl !== '')
                || envelope.allowedActions.includes('answer')
                || (envelope.shortCode !== undefined && envelope.shortCode !== '')
              if (needsDetailFollowup) {
                await sendProactiveMarkdown(target.externalChatId, renderEnvelopeAsMarkdown(envelope))
              }
              return { outcome: 'sent', messageId: reqIdForCard }
            }
          }
        }
        return sendProactiveMarkdown(target.externalChatId, renderEnvelopeAsMarkdown(envelope))
      }

      return sendProactiveMarkdown(target.externalChatId, renderEnvelopeAsMarkdown(envelope))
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
        rejectAllPending('wecom_stopped')
        streamBuffers.clear()
        const sock = ws
        ws = undefined
        sock?.close(1000, 'shutdown')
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
    const wsUrl = (endpoints?.['wsUrl'] ?? credentials['wsUrl'] ?? DEFAULT_WECOM_WS_URL).trim()
    try {
      const result = await new Promise<DoctorReport>((resolveReport, rejectReport) => {
        const subReqId = makeReqId('doc')
        let socketRef: AdapterWebSocket | undefined
        const timer = setTimeout(() => {
          socketRef?.close(1000, 'doctor_timeout')
          rejectReport(new Error('doctor_timeout'))
        }, 8_000)
        void connectAdapterWebSocket(wsUrl, {
          onText(raw) {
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
            clearTimeout(timer)
            rejectReport(new Error('ws_closed_before_subscribe_ack'))
          },
          onError(err) {
            clearTimeout(timer)
            rejectReport(err)
          },
        }).then((sock) => {
          socketRef = sock
          sock.sendText(JSON.stringify({
            cmd: 'aibot_subscribe',
            headers: { req_id: subReqId },
            body: { bot_id: botId, secret },
          }))
        }).catch((err) => {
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
