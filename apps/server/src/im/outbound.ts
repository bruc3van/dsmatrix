/**
 * Unified IM outbound orchestrator with full DLP redaction, persistent Outbox
 * (`im_outbound_deliveries`), exponential backoff retries, ephemeral execution-stage
 * progress updates, on-demand attachment delivery (images/files without DB bloat),
 * and WeChat `waiting_context` replay once a new inbound `context_token` arrives.
 * @module @dsmatrix/server/im/outbound
 */

import { basename } from 'node:path'
import {
  IM_PROVIDERS,
  isApprovalIntentPayload,
  type ApprovalRequestRecord,
  type EffectiveImPolicy,
  type ImProvider,
} from '@dsmatrix/protocol'
import {
  assertNever,
  type ApprovalActionName,
  type DeliveryOutcome,
  type ReplyHandle,
  type SemanticOutboundEnvelope,
} from '@dsmatrix/im-adapters'
import type { ImGatewayClient } from '@dsmatrix/im-gateway/client'
import type { RedactTextFullResult } from '../approval-store.ts'
import type { TaskRunArtifactRecord } from '../artifacts.ts'
import type { AutomationStore, TaskRunRow } from '../automation-store.ts'
import type { ServerConfig } from '../config.ts'
import type { Role, Store, User } from '../store.ts'
import { classifyUnrecoverableSessionResumeError } from './dispatch.ts'
import { formatApprovalBodyForIm } from './question-reply.ts'
import { parseReplyHandle, type ImOutboundDeliveryRow, type ImStore } from './store.ts'
import type { WebhookSender } from './webhooks.ts'

const MAX_OUTBOX_ATTEMPTS = 5
const OUTBOX_POLL_MS = 1_000
const CLAIM_LEASE_DEFAULT_MS = 30_000
const CLAIM_LEASE_ATTACHMENT_MS = 90_000
const EPHEMERAL_OUTBOX_TTL_MS = 60_000
const MAX_REPLY_SUMMARY_CHARS = 3_600
const MAX_IM_ATTACHMENT_BYTES = 10 * 1024 * 1024
const MAX_TEXT_DLP_ATTACHMENT_BYTES = 2 * 1024 * 1024
const MAX_IM_ATTACHMENTS_PER_RUN = 5
const DEFAULT_PROGRESS_THROTTLE_MS = 2_000
const MAX_PROGRESS_UPDATES_PER_RUN = 12
const MAX_PROGRESS_STATE_ENTRIES = 1_024
const MAX_TERMINAL_TOMBSTONES = 2_048
const PROGRESS_STATE_TTL_MS = 30 * 60_000

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])
const SAFE_FILE_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'csv', 'txt', 'md', 'json', 'html', 'svg', 'mp4',
])
const TEXT_DLP_EXTENSIONS = new Set(['txt', 'md', 'csv', 'json', 'html', 'svg'])
const FORBIDDEN_ATTACHMENT_NAMES = new Set([
  '.credentials.yaml', '.env', '.env.local', '.dsmatrix-managed.json',
  'runner-state.enc.json', 'user-state.enc.json', 'plugin-policy.json', 'cordis.patch.yml',
  'enterprise-locked.patch.yml', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  '.npmrc', '.netrc', '.git-credentials',
])
const FORBIDDEN_ATTACHMENT_PATH_SUFFIXES = [
  '/.aws/credentials',
  '/.kube/config',
  '/.git/config',
  '/.ssh/config',
] as const

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  mp4: 'video/mp4',
}

export interface ImOutboundDeps {
  readonly config: ServerConfig
  readonly store: Store
  readonly imStore: ImStore
  readonly automationStore: AutomationStore
  readonly webhookSender: WebhookSender
  readonly getGatewayClient: () => ImGatewayClient | undefined
  readonly redactText: (text: string) => Promise<string>
  readonly redactTextFull?: (
    text: string,
    options?: { readonly maxScanBytes?: number; readonly maxScanMs?: number },
  ) => Promise<RedactTextFullResult>
  readonly resolveImPolicy: (person: User) => Promise<EffectiveImPolicy>
  readonly isAdminRole: (role: Role) => boolean
  readonly formatErrorSummary: (raw: string) => string
  readonly openArtifactBuffer?: (sha256: string, maxBytes: number) => Promise<Buffer | undefined>
  readonly getArtifactById?: (artifactId: string) => Promise<TaskRunArtifactRecord | undefined>
  readonly progressThrottleMs?: number
  readonly onPollTick?: () => Promise<void>
}

interface RunProgressState {
  lastSentAt: number
  lastPhaseKey: string
  sentCount: number
  recentSteps: string[]
  updatedAt: number
}

function allowedActionsForApproval(created: Pick<ApprovalRequestRecord, 'kind' | 'payload'>): ApprovalActionName[] {
  switch (created.kind) {
    case 'tool_approval': return ['approve', 'deny', 'cancel']
    case 'user_question':
      return isApprovalIntentPayload(created.payload) ? ['approve', 'deny', 'cancel'] : ['answer', 'deny', 'cancel']
    case 'desktop_takeover': return ['resume', 'cancel']
    default: return assertNever(created.kind)
  }
}

function normalizedBaseName(filePath: string): string {
  return basename(filePath.replaceAll('\\', '/'))
}

function fileExtensionLower(filePath: string): string {
  const base = normalizedBaseName(filePath).toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1)
}

function isSensitiveAttachment(filePath: string): boolean {
  const normalized = '/' + filePath.replaceAll('\\', '/').toLowerCase().replace(/^\/+/u, '')
  for (const suffix of FORBIDDEN_ATTACHMENT_PATH_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true
  }
  const base = normalizedBaseName(filePath).toLowerCase()
  if (FORBIDDEN_ATTACHMENT_NAMES.has(base)) return true
  if (base.startsWith('.env.')) return true
  if (base.startsWith('.dsmatrix-managed') && base.endsWith('.json')) return true
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) return true
  return false
}

function sniffImageMimeFromMagic(buf: Buffer): string | undefined {
  if (buf.byteLength >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png'
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buf.byteLength >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii')
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif'
  }
  if (buf.byteLength >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (buf.byteLength >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp'
  }
  return undefined
}

function classifyFileNameForIm(relPath: string): {
  readonly fileName: string
  readonly mimeType: string
  readonly mediaKind: 'image' | 'file'
} | undefined {
  if (isSensitiveAttachment(relPath)) return undefined
  const fileName = normalizedBaseName(relPath).replace(/[\r\n\0]/gu, '').trim()
  if (fileName === '') return undefined
  const ext = fileExtensionLower(fileName)
  // Classify strictly by extension allowlist; never trust uploader-supplied Content-Type.
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { fileName, mimeType: MIME_BY_EXT[ext] ?? 'image/png', mediaKind: 'image' }
  }
  if (SAFE_FILE_EXTENSIONS.has(ext)) {
    return { fileName, mimeType: MIME_BY_EXT[ext] ?? 'application/octet-stream', mediaKind: 'file' }
  }
  return undefined
}

function classifyArtifactForIm(art: TaskRunArtifactRecord): {
  readonly fileName: string
  readonly mimeType: string
  readonly mediaKind: 'image' | 'file'
  readonly sizeBytes: number
} | undefined {
  const sizeBytes = Number(art.size_bytes)
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_IM_ATTACHMENT_BYTES) return undefined
  const classified = classifyFileNameForIm(art.rel_path)
  if (classified === undefined) return undefined
  return { ...classified, sizeBytes }
}

function isTextDlpAttachment(fileName: string, mimeType: string): boolean {
  const ext = fileExtensionLower(fileName)
  if (TEXT_DLP_EXTENSIONS.has(ext)) return true
  const lowerMime = mimeType.toLowerCase()
  return lowerMime.startsWith('text/') || lowerMime.startsWith('application/json') || lowerMime.includes('xml')
}

function extractRunIdFromStreamKey(streamKey: string | undefined): string | undefined {
  if (streamKey === undefined || !streamKey.startsWith('run:')) return undefined
  const id = streamKey.slice(4).trim()
  return id !== '' ? id : undefined
}

function isTerminalRunStatus(status: string): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'timed_out' || status === 'cancelled'
}

function formatRunStatusLabel(status: string): string {
  if (status === 'succeeded') return '已完成'
  if (status === 'timed_out') return '已超时'
  if (status === 'cancelled') return '已取消'
  return '执行失败'
}

function mapRunEventToMilestone(ev: {
  readonly eventType: string
  readonly payload: Record<string, unknown>
}): { readonly phaseKey: string; readonly label: string } | undefined {
  if (ev.eventType === 'turn/start') {
    return { phaseKey: 'thinking', label: '正在理解指令并规划步骤…' }
  }
  if (ev.eventType === 'deliverables/presented') {
    return { phaseKey: 'deliverables', label: '已生成输出文件，正在整理结果…' }
  }
  if (ev.eventType === 'tool/call') {
    const rawName = typeof ev.payload['name'] === 'string'
      ? ev.payload['name']
      : typeof ev.payload['tool'] === 'string'
        ? ev.payload['tool']
        : ''
    const tool = rawName.trim().toLowerCase()
    if (tool === '') return undefined
    if (tool.includes('screenshot')) {
      return { phaseKey: 'browser_screenshot', label: '正在截取网页画面…' }
    }
    if (tool.includes('browser_interact')) {
      return { phaseKey: 'browser_interact', label: '正在操作网页页面…' }
    }
    if (tool.includes('browser') || tool.includes('web_fetch') || tool.includes('web_search') || tool.includes('fetch')) {
      return { phaseKey: 'browser_navigate', label: '正在访问网页并获取信息…' }
    }
    if (tool.includes('escalate_virtual_desktop')) {
      return { phaseKey: 'escalate', label: '正在切换至云端虚拟桌面…' }
    }
    if (tool.includes('cua') || tool.includes('computer')) {
      return { phaseKey: 'virtual_desktop', label: '正在操作云端虚拟桌面…' }
    }
    if (tool === 'bash' || tool.includes('shell') || tool.includes('exec') || tool.includes('terminal')) {
      return { phaseKey: 'command', label: '正在执行命令…' }
    }
    if (tool.includes('knowledge') || tool.startsWith('kb_') || tool.includes('kb-')) {
      return { phaseKey: 'knowledge', label: '正在检索企业知识库…' }
    }
    if (tool.includes('write') || tool.includes('edit') || tool.includes('patch')) {
      return { phaseKey: 'file_write', label: '正在编辑工作区文件…' }
    }
    if (tool.includes('read') || tool.includes('view') || tool.includes('grep') || tool.includes('glob') || tool.includes('search') || tool.includes('find') || tool === 'ls') {
      return { phaseKey: 'file_read', label: '正在查阅工作区文件…' }
    }
    return { phaseKey: 'tool_generic', label: '正在调用扩展工具…' }
  }
  return undefined
}

export function createImOutbound(deps: ImOutboundDeps) {
  const { config, store, imStore, automationStore, webhookSender, redactText, resolveImPolicy, isAdminRole } = deps
  const progressThrottleMs = Math.max(0, deps.progressThrottleMs ?? DEFAULT_PROGRESS_THROTTLE_MS)
  const runProgressStates = new Map<string, RunProgressState>()
  const terminalRunStreams = new Map<string, number>()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let flushing: Promise<void> = Promise.resolve()

  function pruneProgressStates(now = Date.now()): void {
    for (const [k, st] of runProgressStates.entries()) {
      if (now - st.updatedAt > PROGRESS_STATE_TTL_MS) runProgressStates.delete(k)
    }
    while (runProgressStates.size >= MAX_PROGRESS_STATE_ENTRIES) {
      const oldest = runProgressStates.keys().next().value
      if (oldest === undefined) break
      runProgressStates.delete(oldest)
    }
  }

  function pruneTerminalTombstones(now = Date.now()): void {
    for (const [k, expiresAt] of terminalRunStreams.entries()) {
      if (expiresAt <= now) terminalRunStreams.delete(k)
    }
    while (terminalRunStreams.size >= MAX_TERMINAL_TOMBSTONES) {
      const oldest = terminalRunStreams.keys().next().value
      if (oldest === undefined) break
      terminalRunStreams.delete(oldest)
    }
  }

  function markTerminalKeys(run: TaskRunRow): void {
    const now = Date.now()
    pruneTerminalTombstones(now)
    const expiresAt = now + PROGRESS_STATE_TTL_MS
    terminalRunStreams.set(run.id, expiresAt)
    terminalRunStreams.set(`run:${run.id}`, expiresAt)
    if (run.parent_run_id !== null && run.parent_run_id !== undefined && run.parent_run_id !== '') {
      terminalRunStreams.set(run.parent_run_id, expiresAt)
      terminalRunStreams.set(`run:${run.parent_run_id}`, expiresAt)
    }
  }

  function isTombstoned(key: string | null | undefined): boolean {
    if (key === null || key === undefined || key === '') return false
    const exp = terminalRunStreams.get(key)
    if (exp === undefined) return false
    if (exp <= Date.now()) {
      terminalRunStreams.delete(key)
      return false
    }
    return true
  }

  async function isRunOrStreamTerminal(runId?: string | null, streamKey?: string | null): Promise<boolean> {
    if (isTombstoned(runId) || isTombstoned(streamKey)) return true
    const lookupId = (runId !== null && runId !== undefined && runId !== '')
      ? runId
      : extractRunIdFromStreamKey(streamKey ?? undefined)
    if (lookupId === undefined) return false
    const fresh = await automationStore.getRun(lookupId)
    if (fresh === undefined) return true
    if (Number(fresh.cancelled) === 1 || isTerminalRunStatus(fresh.status)) {
      markTerminalKeys(fresh)
      return true
    }
    if (fresh.status === 'handed_off' && fresh.handed_off_to_run_id !== null && fresh.handed_off_to_run_id !== undefined) {
      const child = await automationStore.getRun(fresh.handed_off_to_run_id)
      if (child === undefined || Number(child.cancelled) === 1 || isTerminalRunStatus(child.status)) {
        if (child !== undefined) markTerminalKeys(child)
        return true
      }
    }
    return false
  }

  async function redactTextUnlimited(
    text: string,
    opts?: { readonly maxScanBytes?: number; readonly maxScanMs?: number },
  ): Promise<RedactTextFullResult> {
    if (deps.redactTextFull !== undefined) {
      return deps.redactTextFull(text, opts)
    }
    const maxBytes = opts?.maxScanBytes ?? MAX_TEXT_DLP_ATTACHMENT_BYTES
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, text: '', truncated: true, timedOut: false }
    }
    return { ok: true, text: await redactText(text), truncated: false, timedOut: false }
  }

  async function redactMessageText(text: string): Promise<string> {
    if (text === '') return ''
    const scan = await redactTextUnlimited(text)
    if (scan.ok) return scan.text
    return '（内容触发安全扫描上限，已隐藏，请在网页工作台查看）'
  }

  async function resolveRunReplyHandle(run: TaskRunRow): Promise<ReplyHandle | undefined> {
    const runHandle = parseReplyHandle(run.im_reply_handle_json)
    if (run.im_provider === 'weixin') {
      if (run.im_session_id !== undefined && run.im_session_id !== null && run.im_session_id !== '') {
        const session = await imStore.getChatSessionById(run.im_session_id)
        const sessionHandle = parseReplyHandle(session?.reply_handle_json)
        if (sessionHandle !== undefined) return sessionHandle
      }
      return runHandle
    }
    if (runHandle !== undefined) return runHandle
    if (run.im_session_id !== undefined && run.im_session_id !== null && run.im_session_id !== '') {
      const session = await imStore.getChatSessionById(run.im_session_id)
      return parseReplyHandle(session?.reply_handle_json)
    }
    return undefined
  }

  async function redactEnvelope(envelope: SemanticOutboundEnvelope): Promise<SemanticOutboundEnvelope> {
    switch (envelope.kind) {
      case 'ack':
        return { ...envelope, text: await redactMessageText(envelope.text) }
      case 'progress':
        return {
          ...envelope,
          title: await redactMessageText(envelope.title),
          body: await redactMessageText(envelope.body),
        }
      case 'approval':
      case 'takeover':
        return {
          ...envelope,
          title: await redactMessageText(envelope.title),
          body: await redactMessageText(envelope.body),
        }
      case 'run_result':
        return {
          ...envelope,
          title: await redactMessageText(envelope.title),
          body: await redactMessageText(envelope.body),
        }
      case 'notice':
        return {
          ...envelope,
          title: await redactMessageText(envelope.title),
          body: await redactMessageText(envelope.body),
        }
      case 'attachment':
        return {
          ...envelope,
          ...(envelope.caption !== undefined ? { caption: await redactMessageText(envelope.caption) } : {}),
        }
      default:
        return assertNever(envelope)
    }
  }

  async function hydrateAttachmentEnvelope(
    envelope: Extract<SemanticOutboundEnvelope, { kind: 'attachment' }>,
  ): Promise<{ readonly envelope: Extract<SemanticOutboundEnvelope, { kind: 'attachment' }> } | { readonly reason: string }> {
    const classified = classifyFileNameForIm(envelope.fileName)
    if (classified === undefined) {
      return { reason: 'attachment_type_blocked' }
    }
    let rawBuf: Buffer | undefined
    if (typeof envelope.dataBase64 === 'string' && envelope.dataBase64 !== '') {
      rawBuf = Buffer.from(envelope.dataBase64, 'base64')
    } else {
      if (envelope.artifactId === undefined || envelope.artifactId === '') return { reason: 'artifact_unavailable' }
      if (deps.getArtifactById === undefined || deps.openArtifactBuffer === undefined) return { reason: 'artifact_unavailable' }
      const art = await deps.getArtifactById(envelope.artifactId)
      if (art === undefined) return { reason: 'artifact_unavailable' }
      if (classifyFileNameForIm(art.rel_path) === undefined) return { reason: 'attachment_type_blocked' }
      rawBuf = await deps.openArtifactBuffer(art.sha256, MAX_IM_ATTACHMENT_BYTES)
    }
    if (rawBuf === undefined || rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_IM_ATTACHMENT_BYTES) {
      return { reason: 'artifact_unavailable' }
    }
    let effectiveMime = classified.mimeType
    if (classified.mediaKind === 'image') {
      const sniffed = sniffImageMimeFromMagic(rawBuf)
      if (sniffed === undefined) return { reason: 'attachment_invalid_image_magic' }
      effectiveMime = sniffed
    }
    if (isTextDlpAttachment(classified.fileName, effectiveMime)) {
      // Fail-closed when text attachments exceed DLP scan budget or time out.
      if (rawBuf.byteLength > MAX_TEXT_DLP_ATTACHMENT_BYTES) {
        return { reason: 'attachment_dlp_scan_limit_exceeded' }
      }
      const scan = await redactTextUnlimited(rawBuf.toString('utf8'), {
        maxScanBytes: MAX_TEXT_DLP_ATTACHMENT_BYTES,
        maxScanMs: 250,
      })
      if (!scan.ok) {
        return { reason: scan.timedOut ? 'attachment_dlp_timeout' : 'attachment_dlp_scan_limit_exceeded' }
      }
      rawBuf = Buffer.from(scan.text, 'utf8')
      if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_IM_ATTACHMENT_BYTES) {
        return { reason: 'artifact_unavailable' }
      }
    }
    return {
      envelope: {
        ...envelope,
        fileName: classified.fileName,
        mimeType: effectiveMime,
        mediaKind: classified.mediaKind,
        sizeBytes: rawBuf.byteLength,
        dataBase64: rawBuf.toString('base64'),
      },
    }
  }

  async function deliverRowNow(row: ImOutboundDeliveryRow, signal?: AbortSignal): Promise<boolean> {
    let envelope: SemanticOutboundEnvelope
    try {
      envelope = JSON.parse(row.envelope_json) as SemanticOutboundEnvelope
    } catch (_badEnvelope) {
      await imStore.markOutboundDead(row.id, 'invalid_envelope_json')
      return false
    }
    const replyHandle = parseReplyHandle(row.reply_handle_json)
    const startedAt = Date.now()
    if (Number(row.expires_at) <= startedAt) {
      await imStore.markOutboundDead(row.id, 'expired')
      return false
    }
    if (envelope.kind === 'ack' || envelope.kind === 'progress') {
      const streamKey = envelope.streamKey
      if (streamKey !== undefined && await isRunOrStreamTerminal(undefined, streamKey)) {
        await imStore.markOutboundDead(row.id, 'superseded_by_terminal')
        return false
      }
    }

    let wireEnvelope: SemanticOutboundEnvelope = envelope
    if (envelope.kind === 'attachment') {
      const hydrated = await hydrateAttachmentEnvelope(envelope)
      if ('reason' in hydrated) {
        await imStore.markOutboundDead(row.id, hydrated.reason)
        return false
      }
      wireEnvelope = hydrated.envelope
    }

    const resolvedChatType: 'p2p' | 'group' = row.chat_type === 'p2p' || row.chat_type === 'group'
      ? row.chat_type
      : (row.session_id !== null ? 'p2p' : 'group')

    const gwClient = deps.getGatewayClient()
    let outcome: DeliveryOutcome
    if (row.account_id !== '' && gwClient !== undefined) {
      outcome = await gwClient.deliver(
        row.account_id,
        {
          externalChatId: row.external_chat_id,
          threadId: row.thread_id,
          chatType: resolvedChatType,
          ...(replyHandle !== undefined ? { replyHandle } : {}),
        },
        wireEnvelope,
        signal,
      )
    } else if (row.account_id === '') {
      outcome = await webhookSender.sendWebhookEnvelope(row.provider, row.external_chat_id, wireEnvelope, signal)
    } else {
      outcome = { outcome: 'retryable', errorCode: 'gateway_not_configured' }
    }

    const finishedAt = Date.now()
    if (outcome.outcome === 'sent') {
      await imStore.markOutboundSent(row.id, finishedAt)
      return true
    }
    if (outcome.outcome === 'context_expired') {
      if (envelope.kind === 'ack' || envelope.kind === 'progress') {
        await imStore.markOutboundDead(row.id, outcome.errorCode ?? 'ephemeral_context_expired')
        return false
      }
      await imStore.markOutboundWaitingContext(row.id, outcome.errorCode ?? 'context_expired')
      return false
    }
    if (outcome.outcome === 'permanent_error') {
      await imStore.markOutboundDead(row.id, outcome.errorCode ?? 'permanent_error')
      return false
    }
    const nextAttempts = Number(row.attempts) + 1
    if (nextAttempts >= MAX_OUTBOX_ATTEMPTS) {
      await imStore.markOutboundDead(row.id, outcome.errorCode ?? 'max_attempts_exceeded')
      return false
    }
    const backoffMs = Math.min(60_000, 1_500 * (2 ** (nextAttempts - 1)))
    const nextAttemptAt = finishedAt + backoffMs
    await imStore.markOutboundRetry(row.id, nextAttempts, nextAttemptAt, outcome.errorCode ?? 'retryable')
    return false
  }

  async function enqueueAndTryDeliver(input: {
    accountId: string
    provider: ImProvider
    externalChatId: string
    threadId?: string
    chatType?: 'p2p' | 'group'
    sessionId?: string | null
    envelope: SemanticOutboundEnvelope
    replyHandle?: ReplyHandle
    dedupKey?: string
    ttlMs?: number
    tryImmediate?: boolean
  }): Promise<{ deliveryId: string; delivered: boolean; alreadyExisted?: boolean }> {
    const safeEnvelope = await redactEnvelope(input.envelope)
    // Never persist raw attachment blobs in DB outbox rows when artifactId is present.
    const storedEnvelope: SemanticOutboundEnvelope = safeEnvelope.kind === 'attachment' && safeEnvelope.artifactId !== undefined
      ? {
          kind: 'attachment',
          artifactId: safeEnvelope.artifactId,
          fileName: safeEnvelope.fileName,
          mimeType: safeEnvelope.mimeType,
          mediaKind: safeEnvelope.mediaKind,
          sizeBytes: safeEnvelope.sizeBytes,
          ...(safeEnvelope.caption !== undefined ? { caption: safeEnvelope.caption } : {}),
        }
      : safeEnvelope
    let resolvedHandle = input.replyHandle
    if (resolvedHandle === undefined && input.sessionId !== undefined && input.sessionId !== null) {
      const session = await imStore.getChatSessionById(input.sessionId)
      if (session !== undefined) resolvedHandle = parseReplyHandle(session.reply_handle_json)
    }
    const now = Date.now()
    const initialLeaseMs = storedEnvelope.kind === 'attachment' ? CLAIM_LEASE_ATTACHMENT_MS : CLAIM_LEASE_DEFAULT_MS
    const effectiveTtlMs = input.ttlMs ?? (
      storedEnvelope.kind === 'ack' || storedEnvelope.kind === 'progress' ? EPHEMERAL_OUTBOX_TTL_MS : undefined
    )
    const row = await imStore.enqueueOutboundDelivery({
      accountId: input.accountId,
      provider: input.provider,
      externalChatId: input.externalChatId,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.chatType !== undefined ? { chatType: input.chatType } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      envelope: storedEnvelope,
      ...(resolvedHandle !== undefined ? { replyHandle: resolvedHandle } : {}),
      ...(input.dedupKey !== undefined ? { dedupKey: input.dedupKey } : {}),
      ...(effectiveTtlMs !== undefined ? { ttlMs: effectiveTtlMs } : {}),
      ...(input.tryImmediate !== false ? { nextAttemptAt: now + initialLeaseMs } : {}),
      now,
    })
    if (row.alreadyExisted) {
      return { deliveryId: row.id, delivered: row.status === 'sent', alreadyExisted: true }
    }
    if (input.tryImmediate === false) {
      return { deliveryId: row.id, delivered: false }
    }
    const delivered = await deliverRowNow(row)
    return { deliveryId: row.id, delivered }
  }

  async function flushOnce(limit = 20): Promise<number> {
    const due = await imStore.listDueOutboundDeliveries(limit)
    let sent = 0
    for (const row of due) {
      const leaseMs = row.kind === 'attachment' ? CLAIM_LEASE_ATTACHMENT_MS : CLAIM_LEASE_DEFAULT_MS
      const claimed = await imStore.claimOutboundDelivery(row.id, leaseMs)
      if (!claimed) continue
      if (await deliverRowNow(row)) sent += 1
    }
    return sent
  }

  async function flushSessionTextOnce(sessionId: string, limit = 10, timeoutMs = 3_000): Promise<number> {
    const due = await imStore.listDueSessionTextOutboundDeliveries(sessionId, limit)
    if (due.length === 0) return 0
    const deadline = Date.now() + Math.max(100, timeoutMs)
    let sent = 0
    for (const row of due) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break
      const claimed = await imStore.claimOutboundDelivery(row.id, CLAIM_LEASE_DEFAULT_MS)
      if (!claimed) continue
      if (await deliverRowNow(row, AbortSignal.timeout(remainingMs))) sent += 1
    }
    return sent
  }

  function schedulePoll(): void {
    if (stopped) return
    timer = setTimeout(() => {
      timer = undefined
      flushing = flushing
        .then(() => flushOnce(20))
        .then(() => deps.onPollTick?.())
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => { schedulePoll() })
    }, OUTBOX_POLL_MS)
    timer.unref?.()
  }

  function startWorker(): void {
    if (timer !== undefined || stopped) return
    schedulePoll()
  }

  async function stopWorker(): Promise<void> {
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    runProgressStates.clear()
    terminalRunStreams.clear()
    await flushing
  }

  async function deliverEphemeralProgress(
    run: TaskRunRow,
    title: string,
    body: string,
    notifyNonStreaming = false,
  ): Promise<void> {
    if (
      typeof run.im_provider !== 'string'
      || typeof run.im_chat_id !== 'string'
      || !(IM_PROVIDERS as readonly string[]).includes(run.im_provider)
    ) {
      return
    }
    const accountId = run.im_account_id ?? ''
    if (accountId === '') return
    const gwClient = deps.getGatewayClient()
    if (gwClient === undefined) return
    const streamKey = `run:${run.parent_run_id ?? run.id}`
    if (await isRunOrStreamTerminal(run.id, streamKey)) return
    const acc = await imStore.getAccountRow(accountId)
    if (acc === undefined || acc.revoked_at !== null || Number(acc.enabled) !== 1) return

    const replyHandle = await resolveRunReplyHandle(run)
    const safeEnvelope = await redactEnvelope({
      kind: 'progress',
      title,
      body,
      streamKey,
      done: false,
      ...(notifyNonStreaming ? { notifyNonStreaming: true } : {}),
    })
    // Re-check terminal state right before dispatching to prevent late progress from overwriting terminal cards or restarting typing.
    if (await isRunOrStreamTerminal(run.id, streamKey)) return
    await gwClient.deliver(
      accountId,
      {
        externalChatId: run.im_chat_id,
        threadId: run.im_thread_id ?? '',
        chatType: run.im_session_id !== null && run.im_session_id !== undefined && run.im_session_id !== '' ? 'p2p' : 'group',
        ...(replyHandle !== undefined ? { replyHandle } : {}),
      },
      safeEnvelope,
    ).catch(() => undefined)
  }

  async function notifyRunProgress(
    run: TaskRunRow,
    events: ReadonlyArray<{ readonly eventType: string; readonly severity: string; readonly payload: Record<string, unknown> }>,
  ): Promise<void> {
    if (
      Number(run.cancelled) === 1
      || isTerminalRunStatus(run.status)
      || run.status === 'handed_off'
    ) {
      return
    }
    const streamKey = `run:${run.parent_run_id ?? run.id}`
    if (isTombstoned(run.id) || isTombstoned(streamKey)) return
    if (
      typeof run.im_provider !== 'string'
      || typeof run.im_chat_id !== 'string'
      || run.im_account_id === null
      || run.im_account_id === undefined
      || run.im_account_id === ''
    ) {
      return
    }
    let chosen: { readonly phaseKey: string; readonly label: string } | undefined
    for (const ev of events) {
      const mapped = mapRunEventToMilestone(ev)
      if (mapped !== undefined) chosen = mapped
    }
    if (chosen === undefined) return
    if (await isRunOrStreamTerminal(run.id, streamKey)) return

    const now = Date.now()
    const stateKey = run.parent_run_id ?? run.id
    pruneProgressStates(now)
    let state = runProgressStates.get(stateKey)
    if (state === undefined) {
      state = { lastSentAt: 0, lastPhaseKey: '', sentCount: 0, recentSteps: [], updatedAt: now }
      runProgressStates.set(stateKey, state)
    }
    if (state.sentCount >= MAX_PROGRESS_UPDATES_PER_RUN) return
    if (chosen.phaseKey === state.lastPhaseKey) return
    if (state.lastSentAt > 0 && now - state.lastSentAt < progressThrottleMs) return

    state.lastPhaseKey = chosen.phaseKey
    state.lastSentAt = now
    state.sentCount += 1
    state.updatedAt = now
    if (state.recentSteps.at(-1) !== chosen.label) {
      state.recentSteps.push(chosen.label)
      if (state.recentSteps.length > 5) state.recentSteps.shift()
    }
    const body = state.recentSteps.map((step) => `• ${step}`).join('\n')
    await deliverEphemeralProgress(run, 'DSMatrix 正在执行任务', body, false)
  }

  async function notifyRunResumed(run: TaskRunRow, stepLabel = '• 审批已通过，继续执行中…'): Promise<void> {
    if (Number(run.cancelled) === 1 || isTerminalRunStatus(run.status)) return
    const streamKey = `run:${run.parent_run_id ?? run.id}`
    if (isTombstoned(run.id) || isTombstoned(streamKey)) return
    const stateKey = run.parent_run_id ?? run.id
    const existing = runProgressStates.get(stateKey)
    if (existing !== undefined) {
      existing.lastPhaseKey = 'resumed'
      existing.updatedAt = Date.now()
    }
    await deliverEphemeralProgress(run, 'DSMatrix 正在执行任务', stepLabel, false)
  }

  async function notifyRunTerminal(run: TaskRunRow): Promise<void> {
    runProgressStates.delete(run.id)
    if (run.parent_run_id !== null && run.parent_run_id !== undefined) {
      runProgressStates.delete(run.parent_run_id)
    }
    if (run.status === 'handed_off') return
    markTerminalKeys(run)
    const isFailure = run.status === 'failed' || run.status === 'timed_out' || run.status === 'cancelled'
    const targets = new Map<string, { accountId: string; provider: ImProvider; externalChatId: string; threadId: string; sessionId: string | null; targetUserId: string }>()
    let jobName: string | undefined

    const addTarget = (t: { accountId: string; provider: ImProvider; externalChatId: string; threadId?: string; sessionId?: string | null; targetUserId: string }): void => {
      const thread = t.threadId ?? ''
      const key = `${t.accountId}:${t.provider}:${t.externalChatId}:${thread}`
      if (!targets.has(key)) {
        targets.set(key, { ...t, threadId: thread, sessionId: t.sessionId ?? null })
      }
    }

    const resolvePinnedTarget = async (providerRaw: string | null | undefined, chatIdRaw: string | null | undefined, accountIdRaw: string | null | undefined) => {
      if (typeof providerRaw !== 'string' || typeof chatIdRaw !== 'string') return undefined
      if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) return undefined
      const provider = providerRaw as ImProvider
      const accountId = typeof accountIdRaw === 'string' ? accountIdRaw : ''
      if (accountId !== '') {
        const acc = await imStore.getAccountRow(accountId)
        if (acc !== undefined && acc.revoked_at === null && Number(acc.enabled) === 1) {
          return {
            accountId,
            provider,
            externalChatId: chatIdRaw,
            threadId: run.im_thread_id ?? '',
            sessionId: run.im_session_id ?? null,
            targetUserId: run.triggered_by ?? run.user_id,
          }
        }
        return undefined
      }
      const binding = await imStore.resolveBinding(provider, chatIdRaw, '')
      if (binding === undefined || binding.enabled !== 1) return undefined
      return {
        accountId: binding.account_id ?? '',
        provider: binding.provider,
        externalChatId: binding.external_chat_id,
        threadId: '',
        sessionId: run.im_session_id ?? null,
        targetUserId: run.triggered_by ?? run.user_id,
      }
    }

    if (run.job_id !== null) {
      const job = await automationStore.getJob(run.job_id)
      if (job === undefined) return
      // Manual IM-triggered service_job runs always reply back to the triggering chat even on success.
      if (run.trigger_kind !== 'im' && job.notify_policy === 'on_failure' && !isFailure) return
      jobName = job.name
      const pinned = await resolvePinnedTarget(run.im_provider, run.im_chat_id, run.im_account_id)
      if (pinned !== undefined) addTarget(pinned)
      const jobBindings = await imStore.findActiveBindingsForJob(job.id)
      for (const b of jobBindings) {
        addTarget({ accountId: b.account_id ?? '', provider: b.provider, externalChatId: b.external_chat_id, targetUserId: b.target_user_id })
      }
      // Only direct personal legacy bindings (never other service_job or gateway group bindings) receive owner fallback notices.
      const addPersonalDirectBindings = async (userId: string): Promise<void> => {
        const userBindings = await imStore.findActiveBindingsForUser(userId)
        for (const b of userBindings) {
          if (b.target_kind !== 'web_workspace' || (b.account_id ?? '') !== '') continue
          addTarget({ accountId: '', provider: b.provider, externalChatId: b.external_chat_id, targetUserId: b.target_user_id })
        }
      }
      await addPersonalDirectBindings(job.owner_user_id)
      const execUser = await store.user(job.owner_user_id)
      if (execUser?.account_kind === 'service' && execUser.owner_user_id !== null) {
        await addPersonalDirectBindings(execUser.owner_user_id)
      }
    } else if (typeof run.im_provider === 'string' && typeof run.im_chat_id === 'string') {
      const pinned = await resolvePinnedTarget(run.im_provider, run.im_chat_id, run.im_account_id)
      if (pinned !== undefined) addTarget(pinned)
    } else if (run.trigger_kind === 'im') {
      const notifyUserId = run.triggered_by ?? run.user_id
      const userBindings = (await imStore.findActiveBindingsForUser(notifyUserId))
        .filter((b) => b.target_kind !== 'service_job' && (b.account_id ?? '') === '')
      const matched = run.device_id !== null ? userBindings.filter((b) => b.target_device_id === run.device_id) : []
      const chosen = matched.length > 0 ? matched : userBindings.filter((b) => b.target_kind === 'web_workspace')
      for (const b of chosen) {
        addTarget({ accountId: '', provider: b.provider, externalChatId: b.external_chat_id, targetUserId: b.target_user_id })
      }
    } else {
      return
    }

    if (targets.size === 0) return

    const ownArtifacts = await automationStore.listRunArtifacts(run.id)
    const parentArtifacts = run.parent_run_id !== null && run.parent_run_id !== undefined
      ? await automationStore.listRunArtifacts(run.parent_run_id)
      : []
    const seenArtKeys = new Set<string>()
    const artifacts: TaskRunArtifactRecord[] = []
    for (const art of [...ownArtifacts, ...parentArtifacts]) {
      const dedup = `${art.sha256}:${normalizedBaseName(art.rel_path)}`
      if (seenArtKeys.has(dedup)) continue
      seenArtKeys.add(dedup)
      artifacts.push(art)
    }

    const eligibleAttachments = artifacts
      .map((art) => {
        const meta = classifyArtifactForIm(art)
        return meta !== undefined ? { art, meta } : undefined
      })
      .filter((item): item is { art: TaskRunArtifactRecord; meta: NonNullable<ReturnType<typeof classifyArtifactForIm>> } => item !== undefined)
      .sort((a, b) => {
        if (a.meta.mediaKind !== b.meta.mediaKind) return a.meta.mediaKind === 'image' ? -1 : 1
        return Number(a.art.created_at) - Number(b.art.created_at)
      })
      .slice(0, MAX_IM_ATTACHMENTS_PER_RUN)

    const statusLabel = formatRunStatusLabel(run.status)
    const durationSec = run.started_at !== null && run.finished_at !== null
      ? Math.max(0, Math.round((Number(run.finished_at) - Number(run.started_at)) / 1000))
      : undefined
    const title = isFailure
      ? `DSMatrix 任务${statusLabel}${jobName !== undefined ? ` · ${jobName}` : ''}`
      : `DSMatrix 任务已完成${jobName !== undefined ? ` · ${jobName}` : ''}`
    const publicBase = config.publicUrl.replace(/\/+$/u, '')
    const sessionResumeFailure = classifyUnrecoverableSessionResumeError(run)
    const hasImSession = run.im_session_id !== null && run.im_session_id !== ''
    const readableError = sessionResumeFailure === 'corrupt'
      ? (hasImSession
        ? '历史会话日志校验失败，已自动重置当前对话上下文，请直接重新发送消息。'
        : '历史会话日志校验失败，无法恢复，请开启新会话后重试。')
      : sessionResumeFailure === 'not_found'
        ? (hasImSession
          ? '原会话已不存在，已自动重置当前对话上下文，请直接重新发送消息。'
          : '目标历史会话不存在，请开启新会话后重试。')
        : (run.error_summary !== null && run.error_summary !== ''
          ? deps.formatErrorSummary(run.error_summary)
          : '')
    const streamKey = `run:${run.parent_run_id ?? run.id}`
    const runReplyHandle = await resolveRunReplyHandle(run)

    for (const [targetKey, target] of targets.entries()) {
      const recipient = await store.user(target.targetUserId)
      const isAdminTarget = recipient !== undefined && isAdminRole(recipient.role)
      const imPolicy = recipient !== undefined ? await resolveImPolicy(recipient) : { personalDmEnabled: false, personalWeixinEnabled: false, replyBodyMode: 'status_only' as const }
      const lines: string[] = []
      const trimmedReply = typeof run.final_reply_text === 'string' ? run.final_reply_text.trim() : ''
      const canIncludeReply = run.status === 'succeeded'
        && imPolicy.replyBodyMode === 'summary'
        && trimmedReply !== ''
      const isReplyTruncated = canIncludeReply && trimmedReply.length > MAX_REPLY_SUMMARY_CHARS
      const canDeliverAttachments = canIncludeReply && (target.accountId !== '' || target.provider === 'feishu')
      const deliveredAttachmentCount = canDeliverAttachments ? eligibleAttachments.length : 0
      const hasUndeliveredArtifacts = artifacts.length > deliveredAttachmentCount
      const isDirectConversationalReply = run.status === 'succeeded'
        && run.job_id === null
        && canIncludeReply
      const actionUrl = isAdminTarget
        ? `${publicBase}/console/#/runs/${encodeURIComponent(run.id)}`
        : `${publicBase}/app/`
      let envelopeTitle = title
      let envelopeActionUrl = actionUrl

      if (isDirectConversationalReply) {
        lines.push(
          isReplyTruncated
            ? `${trimmedReply.slice(0, MAX_REPLY_SUMMARY_CHARS)}…\n（内容已截断，完整结果请点击下方链接查看）`
            : trimmedReply,
        )
        if (hasUndeliveredArtifacts) {
          lines.push('')
          lines.push(`输出文件：${String(artifacts.length)} 个`)
        }
        envelopeTitle = ''
        envelopeActionUrl = (isReplyTruncated || hasUndeliveredArtifacts) ? actionUrl : ''
      } else {
        if (canIncludeReply) {
          lines.push(
            isReplyTruncated
              ? `${trimmedReply.slice(0, MAX_REPLY_SUMMARY_CHARS)}…\n（内容已截断，完整结果请点击下方链接查看）`
              : trimmedReply,
          )
          lines.push('')
        }
        lines.push(`状态：${statusLabel}`)
        if (durationSec !== undefined) lines.push(`耗时：${String(durationSec)} 秒`)
        if (isAdminTarget && run.job_id !== null) {
          lines.push(`Token：输入 ${String(run.input_tokens)} / 输出 ${String(run.output_tokens)}`)
        }
        if (artifacts.length > 0) lines.push(`输出文件：${String(artifacts.length)} 个`)
        if (readableError !== '') lines.push(`说明：${readableError}`)
      }
      const isPinnedTriggerTarget = run.im_provider === target.provider
        && run.im_chat_id === target.externalChatId
        && (run.im_account_id ?? '') === target.accountId
      const targetChatType: 'p2p' | 'group' = target.sessionId !== null ? 'p2p' : 'group'
      const { delivered, alreadyExisted } = await enqueueAndTryDeliver({
        accountId: target.accountId,
        provider: target.provider,
        externalChatId: target.externalChatId,
        threadId: target.threadId,
        chatType: targetChatType,
        sessionId: target.sessionId,
        dedupKey: `run_result:${run.id}:${targetKey}`,
        ...(isPinnedTriggerTarget && runReplyHandle !== undefined ? { replyHandle: runReplyHandle } : {}),
        envelope: {
          kind: 'run_result',
          title: envelopeTitle,
          body: lines.join('\n'),
          actionUrl: envelopeActionUrl,
          status: run.status,
          streamKey,
        },
      })
      if (
        run.status === 'succeeded'
        && imPolicy.replyBodyMode === 'summary'
        && eligibleAttachments.length > 0
      ) {
        for (const item of eligibleAttachments) {
          await enqueueAndTryDeliver({
            accountId: target.accountId,
            provider: target.provider,
            externalChatId: target.externalChatId,
            threadId: target.threadId,
            chatType: targetChatType,
            sessionId: target.sessionId,
            dedupKey: `run_att:${run.id}:${targetKey}:${item.art.id}`,
            ...(isPinnedTriggerTarget && runReplyHandle !== undefined ? { replyHandle: runReplyHandle } : {}),
            envelope: {
              kind: 'attachment',
              artifactId: item.art.id,
              fileName: item.meta.fileName,
              mimeType: item.meta.mimeType,
              mediaKind: item.meta.mediaKind,
              sizeBytes: item.meta.sizeBytes,
            },
          }).catch(() => undefined)
        }
      }
      if (!alreadyExisted) {
        await store.audit({
          actorType: 'system',
          action: 'im_webhook.result_notified',
          target: run.id,
          detail: {
            provider: target.provider,
            accountId: target.accountId,
            externalChatId: target.externalChatId,
            status: run.status,
            delivered,
          },
        }).catch(() => undefined)
      }
    }
  }

  async function notifyWorkspaceEscalating(input: {
    imProvider: string | null
    imChatId: string | null
    imAccountId: string | null
    imThreadId: string | null
    imSessionId: string | null
    replyHandleJson?: string | null
    streamKey?: string
  }): Promise<void> {
    if (
      input.imProvider === null
      || input.imChatId === null
      || !(IM_PROVIDERS as readonly string[]).includes(input.imProvider)
    ) {
      return
    }
    const provider = input.imProvider as ImProvider
    const accountId = input.imAccountId ?? ''
    if (accountId !== '') {
      const acc = await imStore.getAccountRow(accountId)
      if (acc === undefined || acc.revoked_at !== null || Number(acc.enabled) !== 1) return
    } else {
      const binding = await imStore.resolveBinding(provider, input.imChatId, '')
      if (binding === undefined || binding.enabled !== 1) return
    }
    const replyHandle = parseReplyHandle(input.replyHandleJson)
    const chatType: 'p2p' | 'group' = input.imSessionId !== null && input.imSessionId !== '' ? 'p2p' : 'group'
    await enqueueAndTryDeliver({
      accountId,
      provider,
      externalChatId: input.imChatId,
      threadId: input.imThreadId ?? '',
      chatType,
      sessionId: input.imSessionId,
      ttlMs: EPHEMERAL_OUTBOX_TTL_MS,
      ...(replyHandle !== undefined ? { replyHandle } : {}),
      envelope: {
        kind: 'progress',
        title: 'DSMatrix 正在升级至云端虚拟桌面',
        body: '当前任务需要图形桌面环境，正在自动切换至云端虚拟桌面，就绪后将继续执行。',
        ...(input.streamKey !== undefined && input.streamKey !== '' ? { streamKey: input.streamKey } : {}),
        done: false,
        notifyNonStreaming: true,
      },
    }).catch(() => undefined)
  }

  async function notifyApprovalCreated(created: ApprovalRequestRecord, linkedRun: TaskRunRow | undefined): Promise<void> {
    const notifyUserId = created.approverUserId ?? created.userId
    const publicBase = config.publicUrl.replace(/\/+$/u, '')
    const targetUser = await store.user(notifyUserId)
    const isAdminTarget = targetUser !== undefined && isAdminRole(targetUser.role)
    // Always use authenticated noVNC path (no pre-signed launch ticket embedded in chat logs).
    const actionUrl = created.vncPath !== null
      ? `${publicBase}${created.vncPath}`
      : isAdminTarget
        ? `${publicBase}/console/#/approvals`
        : `${publicBase}/app/`
    const title = created.kind === 'desktop_takeover'
      ? 'DSMatrix 人工接管请求'
      : created.kind === 'user_question'
        ? 'DSMatrix 任务需要确认'
        : 'DSMatrix 操作审批请求'
    const kind: 'approval' | 'takeover' = created.kind === 'desktop_takeover' ? 'takeover' : 'approval'
    const shortCode = created.shortCode ?? created.id.slice(-6).toUpperCase()
    const allowedActions = allowedActionsForApproval(created)
    const ttlMs = Math.max(60_000, Date.parse(created.expiresAt) - Date.now())

    const targets = new Map<string, { accountId: string; provider: ImProvider; externalChatId: string; threadId: string; sessionId: string | null }>()
    const addTarget = (t: { accountId: string; provider: ImProvider; externalChatId: string; threadId?: string; sessionId?: string | null }): void => {
      const thread = t.threadId ?? ''
      const key = `${t.accountId}:${t.provider}:${t.externalChatId}:${thread}`
      if (!targets.has(key)) targets.set(key, { ...t, threadId: thread, sessionId: t.sessionId ?? null })
    }

    if (
      typeof linkedRun?.im_provider === 'string'
      && typeof linkedRun.im_chat_id === 'string'
      && (IM_PROVIDERS as readonly string[]).includes(linkedRun.im_provider)
    ) {
      const provider = linkedRun.im_provider as ImProvider
      const accountId = linkedRun.im_account_id ?? ''
      if (accountId !== '') {
        const acc = await imStore.getAccountRow(accountId)
        if (acc !== undefined && acc.revoked_at === null && Number(acc.enabled) === 1) {
          addTarget({ accountId, provider, externalChatId: linkedRun.im_chat_id, threadId: linkedRun.im_thread_id ?? '', sessionId: linkedRun.im_session_id ?? null })
        }
      } else {
        const pinnedBinding = await imStore.resolveBinding(provider, linkedRun.im_chat_id, '')
        if (pinnedBinding !== undefined && pinnedBinding.enabled === 1) {
          addTarget({ accountId: pinnedBinding.account_id ?? '', provider: pinnedBinding.provider, externalChatId: pinnedBinding.external_chat_id })
        }
      }
    } else if (linkedRun?.job_id !== null && linkedRun?.job_id !== undefined) {
      const jobBindings = await imStore.findActiveBindingsForJob(linkedRun.job_id)
      for (const b of jobBindings) {
        addTarget({ accountId: b.account_id ?? '', provider: b.provider, externalChatId: b.external_chat_id })
      }
    } else {
      const matchingBindings = (await imStore.findActiveBindingsForUser(notifyUserId))
        .filter((b) => b.target_kind !== 'service_job' && (b.account_id ?? '') === '')
      const preferred = matchingBindings.filter(
        (b) => created.deviceId === null || b.target_device_id === null || b.target_device_id === created.deviceId,
      )
      for (const b of preferred) {
        addTarget({ accountId: '', provider: b.provider, externalChatId: b.external_chat_id })
      }
    }

    const runReplyHandle = linkedRun !== undefined ? await resolveRunReplyHandle(linkedRun) : undefined
    for (const [targetKey, target] of targets.entries()) {
      const isPinnedTarget = linkedRun !== undefined
        && linkedRun.im_provider === target.provider
        && linkedRun.im_chat_id === target.externalChatId
        && (linkedRun.im_account_id ?? '') === target.accountId
      const targetChatType: 'p2p' | 'group' = target.sessionId !== null ? 'p2p' : 'group'
      const body = formatApprovalBodyForIm(created, { directReplySupported: target.sessionId !== null && target.accountId !== '' })
      void enqueueAndTryDeliver({
        accountId: target.accountId, provider: target.provider, externalChatId: target.externalChatId,
        threadId: target.threadId, chatType: targetChatType, sessionId: target.sessionId,
        dedupKey: `approval:${created.id}:${targetKey}`, ttlMs,
        ...(isPinnedTarget && runReplyHandle !== undefined ? { replyHandle: runReplyHandle } : {}),
        envelope: { kind, approvalId: created.id, shortCode, title, body, actionUrl, allowedActions },
      }).catch(() => undefined)
    }
  }

  return {
    enqueueAndTryDeliver,
    flushOnce,
    flushSessionTextOnce,
    startWorker,
    stopWorker,
    notifyRunProgress,
    notifyRunResumed,
    notifyRunTerminal,
    notifyWorkspaceEscalating,
    notifyApprovalCreated,
  }
}

export type ImOutbound = ReturnType<typeof createImOutbound>
