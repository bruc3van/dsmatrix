/**
 * Official DingTalk Stream WebSocket long-connection driver (zero third-party runtime deps).
 * Implements:
 * - Stream registration (`POST /v1.0/gateway/connections/open`), `SYSTEM/ping` keepalive,
 *   idle watchdog, and exponential-backoff reconnect loop
 * - Inbound `/v1.0/im/bot/messages/get` (p2p prefers `senderStaffId`, group uses `conversationId`,
 *   fail-closed `isInAtList === true`, `senderUnionId` with `topapi/v2/user/get` fallback)
 * - Inbound `/v1.0/card/instances/callback` supporting both top-level and `content` JSON string
 * - Token auto-refresh retry on HTTP 401 and `topapi` token error codes
 * - Outbound priority: AI Card (`IM_ROBOT`/`IM_GROUP`) -> unexpired safe `sessionWebhook` ->
 *   explicit `chatType` open-platform proactive send
 * @module @dsmatrix/im-adapters/drivers/dingtalk-stream
 */

import { randomBytes } from 'node:crypto'
import { assertSafeImEndpointUrl, isImEndpointHostAllowlisted } from '../endpoint-guard.ts'
import { formatApprovalShortCodeHints, formatMarkdownForDingTalk, formatMarkdownForProvider, renderEnvelopeAsMarkdown } from '../markdown.ts'
import { adapterHttpRequest, buildMultipartFormData, connectAdapterWebSocket, type AdapterWebSocket } from '../transport.ts'
import { downloadDingTalkInboundMedia, extractDingTalkContent, isMediaDownloadAborted } from './inbound-driver-media.ts'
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

const DEFAULT_DINGTALK_API_BASE = 'https://api.dingtalk.com'
const DEFAULT_DINGTALK_OAPI_BASE = 'https://oapi.dingtalk.com'
const MAX_STAFF_CACHE_SIZE = 2_048
const MAX_STREAM_CARDS = 256
const IDLE_WATCHDOG_MS = 180_000
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const ATTACHMENT_DEADLINE_MS = 65_000
const DINGTALK_SUPPORTED_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'bmp'])

const DINGTALK_CAPABILITIES: ImChannelCapabilities = {
  scopes: ['tenant'],
  provisionModes: ['reuse_identity', 'credentials'],
  streamingMode: 'card_patch',
  supportsTyping: false,
  supportsAttachments: true,
  maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  interactiveButtons: true,
  proactivePush: true,
  listGroups: false,
  supportsThreads: false,
  maxTextBytes: 18_000,
}

function resolveDingTalkEndpoints(endpoints?: Record<string, string>): { apiBase: string; oapiBase: string } {
  const apiRaw = endpoints?.['apiBase']?.trim() || DEFAULT_DINGTALK_API_BASE
  const oapiRaw = endpoints?.['oapiBase']?.trim() || DEFAULT_DINGTALK_OAPI_BASE
  return {
    apiBase: assertSafeImEndpointUrl(apiRaw, { allowedProtocols: ['https:'] }).href.replace(/\/+$/u, ''),
    oapiBase: assertSafeImEndpointUrl(oapiRaw, { allowedProtocols: ['https:'] }).href.replace(/\/+$/u, ''),
  }
}

function tryParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch (_badJson) {
    // Malformed upstream JSON treated as empty object.
    return {}
  }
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

function buildAiCardParamMap(envelope: SemanticOutboundEnvelope): Record<string, string> {
  if (envelope.kind === 'approval' || envelope.kind === 'takeover') {
    return {
      title: envelope.hideShortCodeHints === true ? 'DSMatrix' : envelope.title,
      content: formatMarkdownForDingTalk(envelope.body),
      approvalId: envelope.approvalId,
      shortCode: envelope.hideShortCodeHints === true ? '' : envelope.shortCode,
      actionUrl: envelope.actionUrl,
      actionsJson: JSON.stringify(envelope.allowedActions),
    }
  }
  if (envelope.kind === 'ack') {
    return { title: 'DSMatrix', content: envelope.text }
  }
  if (envelope.kind === 'run_result') {
    return { title: envelope.title, content: formatMarkdownForDingTalk(renderEnvelopeAsMarkdown(envelope)) }
  }
  if (envelope.kind === 'progress') {
    return { title: envelope.title, content: formatMarkdownForDingTalk(envelope.body) }
  }
  return { title: '', content: '' }
}

function isTopApiTokenError(errcode: number): boolean {
  return errcode === 40014 || errcode === 42001 || errcode === 41001
}

function isPermanentAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('dingtalk_missing_credentials')
    || msg.includes('invalidClientIdOrSecret')
    || msg.includes('dingtalk_token_error:HTTP 400')
    || msg.includes('dingtalk_token_error:HTTP 401')
}

async function fetchAppToken(
  apiBase: string,
  clientId: string,
  clientSecret: string,
  signal?: AbortSignal,
): Promise<{ token: string; expiresAt: number }> {
  const res = await adapterHttpRequest(`${apiBase}/v1.0/oauth2/accessToken`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    timeoutMs: 12_000,
    ...(signal !== undefined ? { signal } : {}),
  })
  const data = res.json()
  const token = typeof data['accessToken'] === 'string' ? data['accessToken'].trim() : ''
  if (!res.ok || token === '') {
    const msg = typeof data['message'] === 'string' ? data['message'] : `HTTP ${String(res.status)}`
    throw new Error(`dingtalk_token_error:${msg}`)
  }
  const expireIn = typeof data['expireIn'] === 'number' && data['expireIn'] > 60 ? data['expireIn'] : 7200
  return { token, expiresAt: Date.now() + (expireIn - 60) * 1000 }
}

function buildWebhookPayload(envelope: SemanticOutboundEnvelope): Record<string, unknown> {
  if (envelope.kind === 'approval' || envelope.kind === 'takeover') {
    const lines = [envelope.body]
    const effectiveTitle = envelope.hideShortCodeHints === true ? '' : envelope.title
    if (envelope.hideShortCodeHints !== true) {
      const hints = formatApprovalShortCodeHints(envelope.shortCode, envelope.allowedActions)
      if (hints !== '') lines.push(`快捷回复：${hints}`)
    }
    const rawBody = effectiveTitle !== ''
      ? `### ${effectiveTitle}\n\n${lines.join('\n\n')}`
      : lines.join('\n\n')
    const formattedText = formatMarkdownForDingTalk(rawBody)
    if (envelope.actionUrl !== '') {
      return {
        msgtype: 'actionCard',
        actionCard: {
          title: effectiveTitle || 'DSMatrix',
          text: formattedText,
          btnOrientation: '1',
          btns: [{ title: envelope.kind === 'takeover' ? '打开远程接管' : '查看详情', actionURL: envelope.actionUrl }],
        },
      }
    }
    return {
      msgtype: 'markdown',
      markdown: {
        title: effectiveTitle || 'DSMatrix',
        text: formattedText,
      },
    }
  }
  const text = formatMarkdownForDingTalk(renderEnvelopeAsMarkdown(envelope))
  const title = envelope.kind === 'ack' || envelope.kind === 'attachment' ? 'DSMatrix' : (envelope.title || 'DSMatrix')
  return {
    msgtype: 'markdown',
    markdown: { title, text },
  }
}

function extractCardPrivateData(dataObj: Record<string, unknown>): Record<string, unknown> {
  const direct = dataObj['cardPrivateData']
  if (direct !== null && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct as Record<string, unknown>
  }
  // DingTalk official Stream callback wraps cardPrivateData inside JSON string `content`.
  const contentRaw = dataObj['content']
  if (typeof contentRaw === 'string' && contentRaw.trim() !== '') {
    const parsed = tryParseJsonObject(contentRaw)
    const nested = parsed['cardPrivateData']
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  } else if (contentRaw !== null && typeof contentRaw === 'object' && !Array.isArray(contentRaw)) {
    const nested = (contentRaw as Record<string, unknown>)['cardPrivateData']
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return {}
}

export const dingtalkStreamDriver: ImChannelDriver = {
  id: 'dingtalk',
  capabilities: DINGTALK_CAPABILITIES,

  async connect(account, handlers): Promise<AccountConnection> {
    const clientId = (account.credentials['clientId'] ?? account.credentials['appKey'] ?? '').trim()
    const clientSecret = (account.credentials['clientSecret'] ?? account.credentials['appSecret'] ?? '').trim()
    const robotCode = (account.credentials['robotCode'] ?? clientId).trim()
    const cardTemplateId = (account.credentials['cardTemplateId'] ?? '').trim()
    if (clientId === '' || clientSecret === '') {
      handlers.onStatus('error', 'dingtalk_missing_credentials')
      throw new Error('dingtalk_missing_credentials')
    }
    const { apiBase, oapiBase } = resolveDingTalkEndpoints(account.endpoints)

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
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let backoffMs = 2_000
    let tokenCache: { token: string; expiresAt: number } | undefined
    const staffToUnionCache = new Map<string, string>()
    const streamCardInstances = new Map<string, string>()

    const resetIdleWatchdog = (sock: AdapterWebSocket): void => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        if (stopped || ws !== sock) return
        sock.close(1001, 'idle_timeout')
      }, IDLE_WATCHDOG_MS)
      idleTimer.unref?.()
    }

    const getToken = async (forceRefresh = false, reqSignal?: AbortSignal): Promise<string> => {
      if (!forceRefresh && tokenCache !== undefined && tokenCache.expiresAt > Date.now()) {
        return tokenCache.token
      }
      tokenCache = await fetchAppToken(apiBase, clientId, clientSecret, reqSignal ?? activeAbort.signal)
      return tokenCache.token
    }

    const callApiWithRefresh = async (
      method: string,
      path: string,
      body: Record<string, unknown>,
      timeoutMs = 12_000,
      extraSignal?: AbortSignal,
    ) => {
      const reqSignal = extraSignal !== undefined ? AbortSignal.any([activeAbort.signal, extraSignal]) : activeAbort.signal
      const attempt = async (forceRefresh: boolean) => {
        const token = await getToken(forceRefresh, reqSignal)
        return adapterHttpRequest(`${apiBase}${path}`, {
          method,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-acs-dingtalk-access-token': token,
          },
          body: JSON.stringify(body),
          timeoutMs,
          signal: reqSignal,
        })
      }
      const first = await attempt(false)
      if (first.status === 401) return attempt(true)
      return first
    }

    const resolveUnionIdByStaffId = async (staffId: string): Promise<string | undefined> => {
      const key = staffId.trim()
      if (key === '') return undefined
      const cached = staffToUnionCache.get(key)
      if (cached !== undefined) return cached
      const callTopApi = async (forceRefresh: boolean): Promise<Record<string, unknown>> => {
        const token = await getToken(forceRefresh)
        const res = await adapterHttpRequest(
          `${oapiBase}/topapi/v2/user/get?access_token=${encodeURIComponent(token)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ userid: key }),
            timeoutMs: 8_000,
            signal: activeAbort.signal,
          },
        )
        return res.json()
      }
      try {
        let body = await callTopApi(false)
        if (isTopApiTokenError(Number(body['errcode'] ?? 0))) {
          body = await callTopApi(true)
        }
        if (Number(body['errcode'] ?? -1) !== 0) return undefined
        const result = body['result'] !== null && typeof body['result'] === 'object' ? body['result'] as Record<string, unknown> : {}
        const unionId = typeof result['unionid'] === 'string' ? result['unionid'].trim() : ''
        if (unionId === '') return undefined
        while (staffToUnionCache.size >= MAX_STAFF_CACHE_SIZE) {
          const oldest = staffToUnionCache.keys().next().value
          if (oldest === undefined) break
          staffToUnionCache.delete(oldest)
        }
        staffToUnionCache.set(key, unionId)
        return unionId
      } catch (_lookupErr) {
        // Fallback lookup failure should not drop the inbound message.
        return undefined
      }
    }

    const sendStreamAck = (sock: AdapterWebSocket, messageId: string, dataPayload: unknown): void => {
      if (stopped || ws !== sock) return
      sock.sendText(JSON.stringify({
        code: 200,
        headers: {
          contentType: 'application/json',
          messageId,
        },
        message: 'OK',
        data: typeof dataPayload === 'string' ? dataPayload : JSON.stringify(dataPayload),
      }))
    }

    const handleStreamMessage = async (sock: AdapterWebSocket, text: string): Promise<void> => {
      if (stopped || ws !== sock) return
      resetIdleWatchdog(sock)
      const frame = tryParseJsonObject(text)
      const type = String(frame['type'] ?? '')
      const headers = frame['headers'] !== null && typeof frame['headers'] === 'object' ? frame['headers'] as Record<string, unknown> : {}
      const topic = String(headers['topic'] ?? '')
      const messageId = String(headers['messageId'] ?? '')
      const rawData = frame['data']
      const dataObj = typeof rawData === 'string'
        ? tryParseJsonObject(rawData)
        : (rawData !== null && typeof rawData === 'object' && !Array.isArray(rawData) ? rawData as Record<string, unknown> : {})

      if (type === 'SYSTEM') {
        if (topic === 'ping') {
          sendStreamAck(sock, messageId, typeof rawData === 'string' ? rawData : dataObj)
        } else if (topic === 'disconnect') {
          sock.close(1000, 'server_disconnect')
        }
        return
      }

      if (type === 'EVENT') {
        sendStreamAck(sock, messageId, { status: 'SUCCESS' })
        return
      }

      if (type !== 'CALLBACK') return

      if (topic === '/v1.0/im/bot/messages/get') {
        const conversationType = String(dataObj['conversationType'] ?? '1')
        const chatType: 'p2p' | 'group' = conversationType === '1' ? 'p2p' : 'group'
        const senderStaffId = typeof dataObj['senderStaffId'] === 'string' ? dataObj['senderStaffId'].trim() : ''
        const senderId = typeof dataObj['senderId'] === 'string' ? dataObj['senderId'].trim() : senderStaffId
        let senderUnionId = typeof dataObj['senderUnionId'] === 'string' ? dataObj['senderUnionId'].trim() : ''
        if (senderUnionId === '' && senderStaffId !== '') {
          senderUnionId = (await resolveUnionIdByStaffId(senderStaffId)) ?? ''
        }
        const conversationId = typeof dataObj['conversationId'] === 'string' ? dataObj['conversationId'].trim() : ''
        // For 1:1 chats, store senderStaffId as externalChatId so proactive robot/oToMessages API works reliably.
        const externalChatId = chatType === 'p2p'
          ? (senderStaffId !== '' ? senderStaffId : (senderId !== '' ? senderId : conversationId))
          : conversationId
        if (externalChatId === '') {
          sendStreamAck(sock, messageId, { status: 'SUCCESS' })
          return
        }
        const msgId = typeof dataObj['msgId'] === 'string' && dataObj['msgId'].trim() !== ''
          ? dataObj['msgId'].trim()
          : (messageId !== '' ? messageId : `dt_${randomBytes(6).toString('hex')}`)
        const { text: msgText, mediaItems } = extractDingTalkContent(dataObj)
        if (msgText === '' && mediaItems.length === 0) {
          sendStreamAck(sock, messageId, { status: 'SUCCESS' })
          return
        }
        const downloadSignal = activeAbort.signal
        if (stopped || ws !== sock || downloadSignal.aborted) return
        let attachments: CanonicalInboundAttachment[] = []
        if (mediaItems.length > 0) {
          try {
            attachments = await downloadDingTalkInboundMedia({
              items: mediaItems,
              robotCode,
              callApi: callApiWithRefresh,
              signal: downloadSignal,
            })
          } catch (dlErr) {
            if (stopped || ws !== sock || isMediaDownloadAborted(dlErr, downloadSignal)) return
            throw dlErr
          }
          if (stopped || ws !== sock || downloadSignal.aborted) return
        }
        const sessionWebhook = typeof dataObj['sessionWebhook'] === 'string' ? dataObj['sessionWebhook'].trim() : ''
        const webhookExp = Number(dataObj['sessionWebhookExpiredTime'] ?? 0)
        const createAt = Number(dataObj['createAt'] ?? Date.now())

        const inbound: CanonicalInboundEvent = {
          provider: 'dingtalk',
          accountId: account.accountId,
          transportMode: 'gateway',
          kind: 'message',
          chatType,
          externalChatId,
          threadId: '',
          sender: {
            externalUserId: senderId !== '' ? senderId : senderStaffId,
            ...(senderUnionId !== '' ? { unionId: senderUnionId } : {}),
            ...(senderStaffId !== '' ? { staffId: senderStaffId } : {}),
          },
          messageId: msgId,
          text: msgText,
          mentionedBot: chatType === 'p2p' || dataObj['isInAtList'] === true,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(sessionWebhook !== ''
            ? {
                replyHandle: {
                  kind: 'session_webhook',
                  value: sessionWebhook,
                  ...(Number.isFinite(webhookExp) && webhookExp > 0 ? { expiresAt: webhookExp } : {}),
                },
              }
            : {}),
          occurredAt: Number.isFinite(createAt) && createAt > 0 ? createAt : Date.now(),
        }
        let accepted = false
        try {
          accepted = await handlers.onInbound(inbound).then(() => true)
        } catch (_intakeErr) {
          // Leave ACK unconfirmed when control-plane intake fails.
        }
        if (accepted) sendStreamAck(sock, messageId, { status: 'SUCCESS' })
        return
      }

      if (topic === '/v1.0/card/instances/callback') {
        const cardPrivateData = extractCardPrivateData(dataObj)
        const params = cardPrivateData['params'] !== null && typeof cardPrivateData['params'] === 'object'
          ? cardPrivateData['params'] as Record<string, unknown>
          : {}
        const approvalId = typeof params['approvalId'] === 'string' ? params['approvalId'].trim() : ''
        const action = typeof params['action'] === 'string' ? params['action'].trim() : ''
        const note = typeof params['note'] === 'string' && params['note'].trim() !== '' ? params['note'].trim() : undefined
        const userId = typeof dataObj['userId'] === 'string' ? dataObj['userId'].trim() : ''
        let unionId = typeof dataObj['unionId'] === 'string' ? dataObj['unionId'].trim() : ''
        if (unionId === '' && userId !== '') {
          unionId = (await resolveUnionIdByStaffId(userId)) ?? ''
        }
        const openConvId = typeof dataObj['openConversationId'] === 'string' ? dataObj['openConversationId'].trim() : ''
        const spaceId = typeof dataObj['spaceId'] === 'string' ? dataObj['spaceId'].trim() : ''
        const conversationId = spaceId !== '' ? spaceId : (openConvId !== '' ? openConvId : userId)
        if (approvalId !== '' && (action === 'approve' || action === 'deny' || action === 'resume' || action === 'cancel' || action === 'answer')) {
          try {
            await handlers.onInbound({
              provider: 'dingtalk',
              accountId: account.accountId,
              transportMode: 'gateway',
              kind: 'card_action',
              chatType: openConvId !== '' ? 'group' : 'p2p',
              externalChatId: conversationId,
              threadId: '',
              sender: {
                externalUserId: userId,
                ...(unionId !== '' ? { unionId } : {}),
                ...(userId !== '' ? { staffId: userId } : {}),
              },
              messageId: messageId !== '' ? messageId : `dt_card_${randomBytes(6).toString('hex')}`,
              text: '',
              mentionedBot: true,
              cardAction: { approvalId, action, ...(note !== undefined ? { note } : {}) },
              occurredAt: Date.now(),
            })
          } catch (_cardErr) {
            // Still reply ACK to prevent DingTalk from freezing button spinner.
          }
          sendStreamAck(sock, messageId, { cardData: { cardParamMap: { status: `${actionLabel(action)}已提交` } } })
        } else {
          sendStreamAck(sock, messageId, {})
        }
        return
      }

      sendStreamAck(sock, messageId, { status: 'SUCCESS' })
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
      clearTimeout(idleTimer)
      idleTimer = undefined
      activeAbort.abort()
      activeAbort = new AbortController()
      const connAbort = activeAbort
      handlers.onStatus('connecting')

      let nextWs: AdapterWebSocket | undefined
      try {
        const openRes = await adapterHttpRequest(`${apiBase}/v1.0/gateway/connections/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            clientId,
            clientSecret,
            subscriptions: [
              { type: 'EVENT', topic: '*' },
              { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
              { type: 'CALLBACK', topic: '/v1.0/card/instances/callback' },
            ],
            ua: 'dsmatrix-im-gateway/1.0',
          }),
          timeoutMs: 12_000,
          signal: connAbort.signal,
        })
        const openData = openRes.json()
        const endpointRaw = typeof openData['endpoint'] === 'string' ? openData['endpoint'].trim() : ''
        const ticket = typeof openData['ticket'] === 'string' ? openData['ticket'].trim() : ''
        if (!openRes.ok || endpointRaw === '' || ticket === '') {
          const msg = typeof openData['message'] === 'string' ? openData['message'] : `HTTP ${String(openRes.status)}`
          throw new Error(`dingtalk_stream_open_failed:${msg}`)
        }
        const wsBase = assertSafeImEndpointUrl(endpointRaw, { allowedProtocols: ['wss:'] })
        wsBase.searchParams.set('ticket', ticket)

        let sockClosed = false
        let earlyCloseDetail = ''
        nextWs = await connectAdapterWebSocket(
          wsBase.href,
          {
            onText: (text) => {
              if (nextWs === undefined) return
              trackTask(handleStreamMessage(nextWs, text).catch((err: unknown) => {
                if (!stopped) handlers.onStatus('error', err instanceof Error ? err.message : String(err))
              }))
            },
            onClose: (code, reason) => {
              if (nextWs === undefined || ws !== nextWs) {
                sockClosed = true
                earlyCloseDetail = `ws_closed:${String(code)}:${reason}`
                return
              }
              ws = undefined
              clearTimeout(idleTimer)
              idleTimer = undefined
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
        if (stopped || connAbort.signal.aborted) {
          nextWs.close(1000, 'stopped')
          return
        }
        if (sockClosed) {
          connAbort.abort()
          scheduleReconnect(earlyCloseDetail || 'ws_closed_early')
          return
        }
        ws = nextWs
        backoffMs = 2_000
        handlers.onStatus('connected')
        resetIdleWatchdog(nextWs)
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
      throw new Error('dingtalk_auth_failed')
    }

    return {
      async deliver(
        target: OutboundTarget,
        envelope: SemanticOutboundEnvelope,
        signal?: AbortSignal,
      ): Promise<DeliveryOutcome> {
        if (stopped) return { outcome: 'retryable', errorCode: 'connection_closed' }
        const isGroup = target.chatType !== undefined
          ? target.chatType === 'group'
          : (target.externalChatId.startsWith('cid') && target.externalChatId.includes('=='))

        const uploadDingTalkMedia = async (
          mediaType: 'image' | 'file',
          fileName: string,
          mimeType: string,
          rawBuf: Buffer,
          deadlineSignal: AbortSignal,
        ): Promise<{ ok: true; mediaId: string } | { ok: false; retryable: boolean; errorCode: string }> => {
          const form = buildMultipartFormData(
            [],
            [{ name: 'media', fileName, contentType: mimeType, data: rawBuf }],
          )
          const attempt = async (forceRefresh: boolean) => {
            const token = await getToken(forceRefresh, deadlineSignal)
            return adapterHttpRequest(
              `${oapiBase}/media/upload?access_token=${encodeURIComponent(token)}&type=${encodeURIComponent(mediaType)}`,
              {
                method: 'POST',
                headers: { 'content-type': form.contentType },
                body: form.body,
                timeoutMs: 30_000,
                signal: deadlineSignal,
              },
            )
          }
          let res = await attempt(false)
          let body = res.json()
          if (res.status === 401 || isTopApiTokenError(Number(body['errcode'] ?? 0))) {
            res = await attempt(true)
            body = res.json()
          }
          if (res.status === 429 || res.status >= 500) {
            return { ok: false, retryable: true, errorCode: `dingtalk_media_http_${String(res.status)}` }
          }
          const errCode = Number(body['errcode'] ?? -1)
          if (!res.ok || errCode !== 0) {
            const retryable = errCode === -1 || errCode === 88 || errCode === 45009
            return { ok: false, retryable, errorCode: `dingtalk_media_${String(errCode)}` }
          }
          const mediaId = typeof body['media_id'] === 'string' ? body['media_id'].trim() : ''
          if (mediaId === '') {
            return { ok: false, retryable: false, errorCode: 'dingtalk_media_missing_id' }
          }
          return { ok: true, mediaId }
        }

        if (envelope.kind === 'attachment') {
          if (typeof envelope.dataBase64 !== 'string' || envelope.dataBase64.trim() === '') {
            return { outcome: 'permanent_error', errorCode: 'missing_attachment_data' }
          }
          const rawBuf = Buffer.from(envelope.dataBase64, 'base64')
          if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_ATTACHMENT_BYTES) {
            return { outcome: 'permanent_error', errorCode: 'attachment_size_out_of_range' }
          }
          const safeName = (envelope.fileName.split(/[\\/]/u).at(-1) ?? 'attachment').replace(/[\r\n\0]/gu, '').trim().slice(0, 180) || 'attachment'
          const dot = safeName.lastIndexOf('.')
          const ext = dot > 0 && dot < safeName.length - 1 ? safeName.slice(dot + 1).toLowerCase() : 'file'
          // DingTalk `/media/upload?type=image` only accepts jpg/jpeg/png/gif/bmp; downgrade webp/others to `file`.
          const mediaType: 'image' | 'file' = envelope.mediaKind === 'image' && DINGTALK_SUPPORTED_IMAGE_EXTS.has(ext)
            ? 'image'
            : 'file'
          const deadlineSignal = signal !== undefined
            ? AbortSignal.any([activeAbort.signal, signal, AbortSignal.timeout(ATTACHMENT_DEADLINE_MS)])
            : AbortSignal.any([activeAbort.signal, AbortSignal.timeout(ATTACHMENT_DEADLINE_MS)])
          try {
            const uploaded = await uploadDingTalkMedia(
              mediaType,
              safeName,
              envelope.mimeType || 'application/octet-stream',
              rawBuf,
              deadlineSignal,
            )
            if (!uploaded.ok) {
              return { outcome: uploaded.retryable ? 'retryable' : 'permanent_error', errorCode: uploaded.errorCode }
            }
            const msgKey = mediaType === 'image' ? 'sampleImageMsg' : 'sampleFile'
            const msgParam = mediaType === 'image'
              ? JSON.stringify({ photoURL: uploaded.mediaId })
              : JSON.stringify({ mediaId: uploaded.mediaId, fileName: safeName, fileType: ext })
            const path = isGroup ? '/v1.0/robot/groupMessages/send' : '/v1.0/robot/oToMessages/batchSend'
            const body = isGroup
              ? { robotCode, openConversationId: target.externalChatId, msgKey, msgParam }
              : { robotCode, userIds: [target.externalChatId], msgKey, msgParam }
            const res = await callApiWithRefresh('POST', path, body, 12_000, deadlineSignal)
            if (!res.ok) {
              return {
                outcome: res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 401
                  ? 'permanent_error'
                  : 'retryable',
                errorCode: `dingtalk_http_${String(res.status)}`,
              }
            }
            return { outcome: 'sent', messageId: uploaded.mediaId }
          } catch (err) {
            return {
              outcome: 'retryable',
              errorCode: err instanceof Error ? err.message.slice(0, 80) : 'dingtalk_media_deliver_failed',
            }
          }
        }

        const tryAiCardDeliver = async (): Promise<DeliveryOutcome | undefined> => {
          if (cardTemplateId === '') return undefined
          const streamKey = (envelope.kind === 'progress' || envelope.kind === 'ack' || envelope.kind === 'run_result')
            && envelope.streamKey !== undefined
            && envelope.streamKey !== ''
            ? envelope.streamKey
            : undefined
          const isStream = streamKey !== undefined
          const isActionCard = envelope.kind === 'approval' || envelope.kind === 'takeover'
          if (!isStream && !isActionCard) return undefined

          const cardParamMap = buildAiCardParamMap(envelope)

          if (streamKey !== undefined) {
            const existingOutTrackId = streamCardInstances.get(streamKey)
            if (existingOutTrackId !== undefined) {
              const patchRes = await callApiWithRefresh('PUT', '/v1.0/card/instances', {
                outTrackId: existingOutTrackId,
                cardData: { cardParamMap },
              }, 10_000, signal)
              if (patchRes.ok) {
                if (envelope.kind === 'run_result' || (envelope.kind === 'progress' && envelope.done)) {
                  streamCardInstances.delete(streamKey)
                }
                return { outcome: 'sent', messageId: existingOutTrackId }
              }
              streamCardInstances.delete(streamKey)
              return undefined
            }
          }

          if (envelope.kind === 'run_result') return undefined

          const outTrackId = `dsm_${randomBytes(8).toString('hex')}`
          const createBody = isGroup
            ? {
                cardTemplateId,
                outTrackId,
                callbackType: 'STREAM',
                cardData: { cardParamMap },
                openSpaceId: `dtv1.card//IM_GROUP.${target.externalChatId}`,
                imGroupOpenSpaceModel: { supportForward: true },
                imGroupOpenDeliverModel: { robotCode },
              }
            : {
                cardTemplateId,
                outTrackId,
                callbackType: 'STREAM',
                cardData: { cardParamMap },
                openSpaceId: `dtv1.card//IM_ROBOT.${target.externalChatId}`,
                imRobotOpenSpaceModel: { supportForward: true },
                imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode },
              }
          const createRes = await callApiWithRefresh('POST', '/v1.0/card/instances/createAndDeliver', createBody, 10_000, signal)
          if (!createRes.ok) return undefined
          if (streamKey !== undefined && (envelope.kind === 'ack' || (envelope.kind === 'progress' && !envelope.done))) {
            while (streamCardInstances.size >= MAX_STREAM_CARDS) {
              const oldest = streamCardInstances.keys().next().value
              if (oldest === undefined) break
              streamCardInstances.delete(oldest)
            }
            streamCardInstances.set(streamKey, outTrackId)
          }
          return { outcome: 'sent', messageId: outTrackId }
        }

        // Without AI Card template, avoid spamming routine progress bubbles on non-editing chats.
        if (cardTemplateId === '' && envelope.kind === 'progress' && envelope.notifyNonStreaming !== true) {
          return { outcome: 'sent' }
        }

        const trySessionWebhook = async (): Promise<DeliveryOutcome | undefined> => {
          const rh = target.replyHandle
          const webhookFresh = rh !== undefined
            && rh.kind === 'session_webhook'
            && rh.value.trim() !== ''
            && (rh.expiresAt === undefined || rh.expiresAt > Date.now() + 2_000)
          if (!webhookFresh) return undefined
          const safeHook = assertSafeImEndpointUrl(rh.value, { allowedProtocols: ['https:'] })
          const hookHost = safeHook.hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
          const isOfficialDingTalkHost = hookHost === 'dingtalk.com' || hookHost.endsWith('.dingtalk.com')
          if (!isOfficialDingTalkHost && !isImEndpointHostAllowlisted(safeHook)) {
            throw new Error('untrusted_dingtalk_session_webhook')
          }
          const payload = buildWebhookPayload(envelope)
          const reqSignal = signal !== undefined ? AbortSignal.any([activeAbort.signal, signal]) : activeAbort.signal
          const res = await adapterHttpRequest(safeHook.href, {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify(payload),
            timeoutMs: 10_000,
            signal: reqSignal,
          })
          const data = res.json()
          if (res.ok && Number(data['errcode'] ?? 0) === 0) {
            return { outcome: 'sent' }
          }
          return undefined
        }

        // 1. Optional AI Card streaming / approval card when `cardTemplateId` is configured.
        let cardOutcome: DeliveryOutcome | undefined
        try {
          cardOutcome = await tryAiCardDeliver()
        } catch (_cardFallback) {
          // Fall through to sessionWebhook or open-platform proactive send.
        }
        if (cardOutcome !== undefined) return cardOutcome

        // Suppress routine progress bubbles when AI Card is unavailable or fails, avoiding chat spam.
        if (envelope.kind === 'progress' && envelope.notifyNonStreaming !== true) {
          return { outcome: 'sent' }
        }

        // 2. Unexpired sessionWebhook fast reply (validated against SSRF guard).
        let webhookOutcome: DeliveryOutcome | undefined
        try {
          webhookOutcome = await trySessionWebhook()
        } catch (_webhookErr) {
          // Expired or rejected sessionWebhook falls back to open-platform API.
        }
        if (webhookOutcome !== undefined) return webhookOutcome

        // 3. Proactive open-platform robot message send (explicit chatType: group vs 1:1).
        try {
          const markdown = renderEnvelopeAsMarkdown(envelope)
          const chunks = formatMarkdownForProvider('dingtalk', markdown, DINGTALK_CAPABILITIES.maxTextBytes)
          const title = envelope.kind === 'ack'
            || ((envelope.kind === 'approval' || envelope.kind === 'takeover') && envelope.hideShortCodeHints === true)
            ? 'DSMatrix'
            : (envelope.title || 'DSMatrix')
          for (let i = 0; i < chunks.length; i += 1) {
            const msgParam = JSON.stringify({ title, text: chunks[i] ?? '' })
            const path = isGroup ? '/v1.0/robot/groupMessages/send' : '/v1.0/robot/oToMessages/batchSend'
            const body = isGroup
              ? { robotCode, openConversationId: target.externalChatId, msgKey: 'sampleMarkdown', msgParam }
              : { robotCode, userIds: [target.externalChatId], msgKey: 'sampleMarkdown', msgParam }
            const res = await callApiWithRefresh('POST', path, body, 12_000, signal)
            if (!res.ok) {
              return {
                outcome: res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 401
                  ? 'permanent_error'
                  : 'retryable',
                errorCode: `dingtalk_http_${String(res.status)}`,
              }
            }
          }
          return { outcome: 'sent' }
        } catch (err) {
          return {
            outcome: 'retryable',
            errorCode: err instanceof Error ? err.message.slice(0, 80) : 'dingtalk_deliver_failed',
          }
        }
      },

      async disconnect(): Promise<void> {
        stopped = true
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        clearTimeout(idleTimer)
        idleTimer = undefined
        staffToUnionCache.clear()
        streamCardInstances.clear()
        activeAbort.abort()
        ws?.close(1000, 'disconnect')
        ws = undefined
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
    const clientId = (credentials['clientId'] ?? credentials['appKey'] ?? '').trim()
    const clientSecret = (credentials['clientSecret'] ?? credentials['appSecret'] ?? '').trim()
    if (clientId === '' || clientSecret === '') {
      return { status: 'incomplete', issues: [{ code: 'credentials', message: '缺少钉钉 Client ID 或 Client Secret' }] }
    }
    const { apiBase } = resolveDingTalkEndpoints(endpoints)
    try {
      await fetchAppToken(apiBase, clientId, clientSecret)
    } catch (err) {
      return {
        status: 'error',
        issues: [{ code: 'credentials', message: `钉钉应用令牌获取失败：${err instanceof Error ? err.message : String(err)}` }],
      }
    }
    try {
      const openRes = await adapterHttpRequest(`${apiBase}/v1.0/gateway/connections/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          clientId,
          clientSecret,
          subscriptions: [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }],
          ua: 'dsmatrix-im-gateway-doctor/1.0',
        }),
        timeoutMs: 10_000,
      })
      const body = openRes.json()
      if (!openRes.ok || typeof body['endpoint'] !== 'string' || body['endpoint'].trim() === '') {
        return {
          status: 'incomplete',
          issues: [{ code: 'stream', message: `钉钉 Stream 通道未就绪：${typeof body['message'] === 'string' ? body['message'] : String(openRes.status)}` }],
        }
      }
    } catch (err) {
      return {
        status: 'error',
        issues: [{ code: 'network', message: err instanceof Error ? err.message : String(err) }],
      }
    }
    return { status: 'ready', issues: [] }
  },
}
