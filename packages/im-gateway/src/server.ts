/**
 * Authenticated HTTP server for `@dsmatrix/im-gateway`.
 * Exposes `/healthz` publicly and protects all `/gateway/*` routes with
 * constant-time Bearer token verification (`DSMATRIX_IM_GATEWAY_TOKEN`).
 * @module @dsmatrix/im-gateway/server
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import {
  getImChannelDriver,
  listImChannelCapabilities,
  type OutboundTarget,
  type SemanticOutboundEnvelope,
} from '@dsmatrix/im-adapters'
import { AccountReconciler } from './reconciler.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_DELIVER_BODY_BYTES = 16 * 1024 * 1024
const MAX_CONCURRENT_ATTACHMENTS_GLOBAL = 4
const MAX_CONCURRENT_ATTACHMENTS_PER_ACCOUNT = 2

export interface ImGatewayServerOptions {
  readonly host: string
  readonly port: number
  readonly token: string
  readonly instanceId?: string
  readonly poolTag?: string
  readonly maxAccounts?: number
  readonly serverCallbackUrl: string
  readonly reconcileIntervalMs?: number
  readonly statusFlushIntervalMs?: number
  readonly fetchImpl?: typeof fetch
}

export interface ImGatewayServerHandle {
  readonly server: http.Server
  readonly url: string
  readonly instanceId: string
  readonly reconciler: AccountReconciler
  close(): Promise<void>
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice(7).trim(), 'utf8')
  const want = Buffer.from(expected, 'utf8')
  if (provided.byteLength !== want.byteLength) return false
  return timingSafeEqual(provided, want)
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.byteLength),
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(buf)
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
    total += chunk.byteLength
    if (total > maxBytes) {
      // Drain remaining stream before sending 413 so Windows clients read the status cleanly without ECONNRESET.
      req.resume()
      throw Object.assign(new Error('payload_too_large'), { status: 413 })
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw Object.assign(new Error('invalid_json'), { status: 400 })
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('invalid_json'), { status: 400 })
  }
  return parsed as Record<string, unknown>
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw Object.assign(new Error('invalid_path_param'), { status: 400 })
  }
}

export async function createImGatewayServer(options: ImGatewayServerOptions): Promise<ImGatewayServerHandle> {
  if (Buffer.byteLength(options.token, 'utf8') < 32) {
    throw new Error('DSMATRIX_IM_GATEWAY_TOKEN must be at least 32 bytes')
  }
  const instanceId = options.instanceId?.trim() || `imgw_${randomBytes(6).toString('hex')}`
  const poolTag = options.poolTag?.trim() || 'default'
  const maxAccounts = Math.max(1, options.maxAccounts ?? 100)
  const provisionOwners = new Map<string, { provider: string; expiresAt: number }>()
  let inFlightAttachmentsGlobal = 0
  const inFlightAttachmentsByAccount = new Map<string, number>()

  const reconciler = new AccountReconciler({
    instanceId,
    poolTag,
    maxAccounts,
    serverCallbackUrl: options.serverCallbackUrl,
    token: options.token,
    ...(options.reconcileIntervalMs !== undefined ? { reconcileIntervalMs: options.reconcileIntervalMs } : {}),
    ...(options.statusFlushIntervalMs !== undefined ? { statusFlushIntervalMs: options.statusFlushIntervalMs } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  })

  const MAX_PROVISION_OWNERS = 512
  const pruneProvisionOwners = (): void => {
    const now = Date.now()
    for (const [id, entry] of provisionOwners.entries()) {
      if (entry.expiresAt <= now) provisionOwners.delete(id)
    }
    while (provisionOwners.size >= MAX_PROVISION_OWNERS) {
      const oldest = provisionOwners.keys().next().value
      if (oldest === undefined) break
      provisionOwners.delete(oldest)
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname

      if (method === 'GET' && path === '/healthz') {
        sendJson(res, 200, { ok: true, instanceId, poolTag })
        return
      }

      if (!bearerMatches(req.headers.authorization, options.token)) {
        req.resume()
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }

      if (method === 'GET' && path === '/gateway/health') {
        sendJson(res, 200, {
          ok: true,
          instanceId,
          poolTag,
          maxAccounts,
          activeAccounts: reconciler.activeAccountCount(),
          accounts: reconciler.accountStatuses(),
          capabilities: listImChannelCapabilities(),
        })
        return
      }

      if (method === 'POST' && path === '/gateway/wake') {
        await readJsonBody(req)
        reconciler.wake()
        sendJson(res, 200, { ok: true, queued: true })
        return
      }

      if (method === 'POST' && path === '/gateway/deliver') {
        const body = await readJsonBody(req, MAX_DELIVER_BODY_BYTES)
        const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
        const rawTarget = body['target']
        const rawEnvelope = body['envelope']
        if (
          accountId === ''
          || rawTarget === null
          || typeof rawTarget !== 'object'
          || Array.isArray(rawTarget)
          || rawEnvelope === null
          || typeof rawEnvelope !== 'object'
          || Array.isArray(rawEnvelope)
        ) {
          sendJson(res, 400, { error: 'invalid_deliver_payload' })
          return
        }
        const target = rawTarget as OutboundTarget
        const envelope = rawEnvelope as SemanticOutboundEnvelope
        if (typeof target.externalChatId !== 'string' || typeof envelope.kind !== 'string') {
          sendJson(res, 400, { error: 'invalid_deliver_payload' })
          return
        }
        const isAttachment = envelope.kind === 'attachment'
        if (isAttachment) {
          const accCount = inFlightAttachmentsByAccount.get(accountId) ?? 0
          if (inFlightAttachmentsGlobal >= MAX_CONCURRENT_ATTACHMENTS_GLOBAL || accCount >= MAX_CONCURRENT_ATTACHMENTS_PER_ACCOUNT) {
            sendJson(res, 200, { outcome: 'retryable', errorCode: 'gateway_attachment_busy' })
            return
          }
          inFlightAttachmentsGlobal += 1
          inFlightAttachmentsByAccount.set(accountId, accCount + 1)
        }
        const deliverAc = new AbortController()
        const onResClose = (): void => {
          if (!res.writableEnded) deliverAc.abort()
        }
        res.once('close', onResClose)
        try {
          const chatType = target.chatType === 'p2p' || target.chatType === 'group' ? target.chatType : undefined
          const outcome = await reconciler.deliver(accountId, {
            externalChatId: target.externalChatId,
            threadId: typeof target.threadId === 'string' ? target.threadId : '',
            ...(chatType !== undefined ? { chatType } : {}),
            ...(target.replyHandle !== undefined ? { replyHandle: target.replyHandle } : {}),
          }, envelope, deliverAc.signal)
          if (!res.writableEnded) sendJson(res, 200, outcome)
        } finally {
          res.removeListener('close', onResClose)
          if (isAttachment) {
            inFlightAttachmentsGlobal = Math.max(0, inFlightAttachmentsGlobal - 1)
            const cur = (inFlightAttachmentsByAccount.get(accountId) ?? 1) - 1
            if (cur <= 0) inFlightAttachmentsByAccount.delete(accountId)
            else inFlightAttachmentsByAccount.set(accountId, cur)
          }
        }
        return
      }

      if (method === 'POST' && path === '/gateway/provision/start') {
        pruneProvisionOwners()
        const body = await readJsonBody(req)
        const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
        const driver = getImChannelDriver(provider)
        if (driver === undefined || driver.startProvision === undefined) {
          sendJson(res, 400, { error: 'qr_provision_not_supported' })
          return
        }
        const endpoints = body['endpoints'] !== null && typeof body['endpoints'] === 'object' && !Array.isArray(body['endpoints'])
          ? body['endpoints'] as Record<string, string>
          : undefined
        const session = await driver.startProvision({
          ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
          ...(typeof body['product'] === 'string' ? { product: body['product'] } : {}),
          ...(endpoints !== undefined ? { endpoints } : {}),
        })
        provisionOwners.set(session.sessionId, { provider, expiresAt: session.expiresAt })
        sendJson(res, 201, { ...session, instanceId })
        return
      }

      const pollMatch = /^\/gateway\/provision\/poll\/([^/]+)$/u.exec(path)
      if (method === 'GET' && pollMatch?.[1] !== undefined) {
        pruneProvisionOwners()
        const sessionId = safeDecode(pollMatch[1])
        const owner = provisionOwners.get(sessionId)
        if (owner === undefined) {
          sendJson(res, 404, { status: 'expired', reason: 'session_not_found' })
          return
        }
        const driver = getImChannelDriver(owner.provider)
        if (driver === undefined || driver.pollProvision === undefined) {
          sendJson(res, 400, { status: 'denied', reason: 'qr_provision_not_supported' })
          return
        }
        const result = await driver.pollProvision(sessionId)
        if (result.status === 'confirmed' || result.status === 'expired' || result.status === 'denied') {
          provisionOwners.delete(sessionId)
        }
        sendJson(res, 200, result)
        return
      }

      if (method === 'POST' && path === '/gateway/doctor') {
        const body = await readJsonBody(req)
        const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
        const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : ''
        const enabled = body['enabled'] !== false
        if (accountId !== '' && enabled && reconciler.accountState(accountId) === undefined) {
          await reconciler.reconcileNow().catch(() => undefined)
        }
        // Only short-circuit providers where an extra live probe would kick the active connection or poll stream.
        if (accountId !== '' && (provider === 'wecom' || provider === 'weixin') && reconciler.hasHealthyConnection(accountId)) {
          await reconciler.syncAccountStatusNow(accountId).catch(() => undefined)
          sendJson(res, 200, { status: 'ready', issues: [] })
          return
        }
        const driver = getImChannelDriver(provider)
        if (driver === undefined) {
          sendJson(res, 400, { error: 'unsupported_provider' })
          return
        }
        const credentials = body['credentials'] !== null && typeof body['credentials'] === 'object' && !Array.isArray(body['credentials'])
          ? body['credentials'] as Record<string, string>
          : {}
        const endpoints = body['endpoints'] !== null && typeof body['endpoints'] === 'object' && !Array.isArray(body['endpoints'])
          ? body['endpoints'] as Record<string, string>
          : undefined
        const report = await driver.doctor(credentials, endpoints)
        if (accountId !== '' && enabled) {
          const live = reconciler.accountState(accountId)
          if (live?.healthy === true) {
            await reconciler.syncAccountStatusNow(accountId).catch(() => undefined)
          } else {
            const detail = live?.lastError
              ? `IM 网关长连接未就绪（${live.status}）：${live.lastError}`
              : `IM 网关长连接尚未建立（当前状态：${live?.status ?? 'disconnected'}），请检查 im-gateway 容器日志及回调地址 DSMATRIX_IM_SERVER_CALLBACK_URL`
            const issues = [
              ...report.issues,
              { code: 'gateway_disconnected', message: detail },
            ]
            sendJson(res, 200, {
              status: report.status === 'error' ? 'error' : 'incomplete',
              issues,
            })
            return
          }
        }
        sendJson(res, 200, report)
        return
      }

      const groupsMatch = /^\/gateway\/accounts\/([^/]+)\/groups$/u.exec(path)
      if (method === 'GET' && groupsMatch?.[1] !== undefined) {
        const accountId = safeDecode(groupsMatch[1])
        const groups = await reconciler.listGroups(accountId)
        sendJson(res, 200, { groups })
        return
      }

      req.resume()
      sendJson(res, 404, { error: 'not_found' })
    })().catch((err: unknown) => {
      const status = typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : 500
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, status, { error: message }, status === 413 ? { connection: 'close' } : undefined)
      } else {
        res.end()
      }
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(options.port, options.host, () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const actualPort = addr !== null && typeof addr === 'object' ? addr.port : options.port
  const displayHost = options.host === '0.0.0.0' || options.host === '::' ? '127.0.0.1' : options.host
  reconciler.start()

  return {
    server,
    url: `http://${displayHost}:${String(actualPort)}`,
    instanceId,
    reconciler,
    async close(): Promise<void> {
      await reconciler.close()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
    },
  }
}
