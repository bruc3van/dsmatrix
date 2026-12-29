/**
 * Unified IM outbound orchestrator with full DLP redaction, persistent Outbox
 * (`im_outbound_deliveries`), exponential backoff retries, and WeChat
 * `waiting_context` replay once a new inbound `context_token` arrives.
 * @module @dsmatrix/server/im/outbound
 */

import {
  IM_PROVIDERS,
  type ApprovalRequestRecord,
  type EffectiveImPolicy,
  type ImProvider,
} from '@dsmatrix/protocol'
import type { ApprovalActionName, ReplyHandle, SemanticOutboundEnvelope } from '@dsmatrix/im-adapters'
import type { ImGatewayClient } from '@dsmatrix/im-gateway/client'
import type { AutomationStore, TaskRunRow } from '../automation-store.ts'
import type { ServerConfig } from '../config.ts'
import type { Role, Store, User } from '../store.ts'
import { parseReplyHandle, type ImOutboundDeliveryRow, type ImStore } from './store.ts'
import type { WebhookSender } from './webhooks.ts'

const MAX_OUTBOX_ATTEMPTS = 5
const OUTBOX_POLL_MS = 1_000
const MAX_REPLY_SUMMARY_CHARS = 3_600

export interface ImOutboundDeps {
  readonly config: ServerConfig
  readonly store: Store
  readonly imStore: ImStore
  readonly automationStore: AutomationStore
  readonly webhookSender: WebhookSender
  readonly getGatewayClient: () => ImGatewayClient | undefined
  readonly redactText: (text: string) => Promise<string>
  readonly resolveImPolicy: (person: User) => Promise<EffectiveImPolicy>
  readonly isAdminRole: (role: Role) => boolean
  readonly formatErrorSummary: (raw: string) => string
}

function allowedActionsForApproval(kind: ApprovalRequestRecord['kind']): ApprovalActionName[] {
  switch (kind) {
    case 'tool_approval': return ['approve', 'deny', 'cancel']
    case 'user_question': return ['answer', 'deny', 'cancel']
    case 'desktop_takeover': return ['resume', 'cancel']
  }
}

export function createImOutbound(deps: ImOutboundDeps) {
  const { config, store, imStore, automationStore, webhookSender, redactText, resolveImPolicy, isAdminRole } = deps
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let flushing: Promise<void> = Promise.resolve()

  async function redactEnvelope(envelope: SemanticOutboundEnvelope): Promise<SemanticOutboundEnvelope> {
    switch (envelope.kind) {
      case 'ack':
        return { ...envelope, text: await redactText(envelope.text) }
      case 'progress':
        return {
          ...envelope,
          title: await redactText(envelope.title),
          body: await redactText(envelope.body),
        }
      case 'approval':
      case 'takeover':
        return {
          ...envelope,
          title: await redactText(envelope.title),
          body: await redactText(envelope.body),
        }
      case 'run_result':
        return {
          ...envelope,
          title: await redactText(envelope.title),
          body: await redactText(envelope.body),
        }
      case 'notice':
        return {
          ...envelope,
          title: await redactText(envelope.title),
          body: await redactText(envelope.body),
        }
    }
  }

  async function deliverRowNow(row: ImOutboundDeliveryRow): Promise<boolean> {
    let envelope: SemanticOutboundEnvelope
    try {
      envelope = JSON.parse(row.envelope_json) as SemanticOutboundEnvelope
    } catch (_badEnvelope) {
      await imStore.markOutboundDead(row.id, 'invalid_envelope_json')
      return false
    }
    const replyHandle = parseReplyHandle(row.reply_handle_json)
    const now = Date.now()
    if (Number(row.expires_at) <= now) {
      await imStore.markOutboundDead(row.id, 'expired')
      return false
    }

    const gwClient = deps.getGatewayClient()
    const outcome = row.account_id !== '' && gwClient !== undefined
      ? await gwClient.deliver(
          row.account_id,
          {
            externalChatId: row.external_chat_id,
            threadId: row.thread_id,
            chatType: row.session_id !== null ? 'p2p' : 'group',
            ...(replyHandle !== undefined ? { replyHandle } : {}),
          },
          envelope,
        )
      : row.account_id === ''
        ? await webhookSender.sendWebhookEnvelope(row.provider, row.external_chat_id, envelope)
        : { outcome: 'retryable' as const, errorCode: 'gateway_not_configured' }

    if (outcome.outcome === 'sent') {
      await imStore.markOutboundSent(row.id, now)
      return true
    }
    if (outcome.outcome === 'context_expired') {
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
    await imStore.markOutboundRetry(row.id, nextAttempts, now + backoffMs, outcome.errorCode ?? 'retryable')
    return false
  }

  async function enqueueAndTryDeliver(input: {
    accountId: string
    provider: ImProvider
    externalChatId: string
    threadId?: string
    sessionId?: string | null
    envelope: SemanticOutboundEnvelope
    replyHandle?: ReplyHandle
    ttlMs?: number
    tryImmediate?: boolean
  }): Promise<{ deliveryId: string; delivered: boolean }> {
    const safeEnvelope = await redactEnvelope(input.envelope)
    let resolvedHandle = input.replyHandle
    if (resolvedHandle === undefined && input.sessionId !== undefined && input.sessionId !== null) {
      const session = await imStore.getChatSessionById(input.sessionId)
      if (session !== undefined) resolvedHandle = parseReplyHandle(session.reply_handle_json)
    }
    const now = Date.now()
    const row = await imStore.enqueueOutboundDelivery({
      accountId: input.accountId,
      provider: input.provider,
      externalChatId: input.externalChatId,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      envelope: safeEnvelope,
      ...(resolvedHandle !== undefined ? { replyHandle: resolvedHandle } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.tryImmediate !== false ? { nextAttemptAt: now + 30_000 } : {}),
      now,
    })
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
      const claimed = await imStore.claimOutboundDelivery(row.id, 30_000)
      if (!claimed) continue
      if (await deliverRowNow(row)) sent += 1
    }
    return sent
  }

  function schedulePoll(): void {
    if (stopped) return
    timer = setTimeout(() => {
      timer = undefined
      flushing = flushing
        .then(() => flushOnce(20))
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
    await flushing
  }

  async function notifyRunTerminal(run: TaskRunRow): Promise<void> {
    if (run.status === 'handed_off') return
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
      const ownerBindings = await imStore.findActiveBindingsForUser(job.owner_user_id)
      for (const b of ownerBindings) {
        addTarget({ accountId: b.account_id ?? '', provider: b.provider, externalChatId: b.external_chat_id, targetUserId: b.target_user_id })
      }
      const execUser = await store.user(job.owner_user_id)
      if (execUser?.account_kind === 'service' && execUser.owner_user_id !== null) {
        const respBindings = await imStore.findActiveBindingsForUser(execUser.owner_user_id)
        for (const b of respBindings) {
          addTarget({ accountId: b.account_id ?? '', provider: b.provider, externalChatId: b.external_chat_id, targetUserId: b.target_user_id })
        }
      }
    } else if (typeof run.im_provider === 'string' && typeof run.im_chat_id === 'string') {
      const pinned = await resolvePinnedTarget(run.im_provider, run.im_chat_id, run.im_account_id)
      if (pinned !== undefined) addTarget(pinned)
    } else if (run.trigger_kind === 'im') {
      const notifyUserId = run.triggered_by ?? run.user_id
      const userBindings = await imStore.findActiveBindingsForUser(notifyUserId)
      const matched = run.device_id !== null ? userBindings.filter((b) => b.target_device_id === run.device_id) : []
      const chosen = matched.length > 0 ? matched : userBindings
      for (const b of chosen) {
        addTarget({ accountId: b.account_id ?? '', provider: b.provider, externalChatId: b.external_chat_id, targetUserId: b.target_user_id })
      }
    } else {
      return
    }

    if (targets.size === 0) return

    const artifacts = await automationStore.listRunArtifacts(run.id)
    const statusLabel = run.status === 'succeeded'
      ? '已完成'
      : run.status === 'timed_out'
        ? '已超时'
        : run.status === 'cancelled'
          ? '已取消'
          : '执行失败'
    const durationSec = run.started_at !== null && run.finished_at !== null
      ? Math.max(0, Math.round((Number(run.finished_at) - Number(run.started_at)) / 1000))
      : undefined
    const title = isFailure
      ? `DSMatrix 任务${statusLabel}${jobName !== undefined ? ` · ${jobName}` : ''}`
      : `DSMatrix 任务已完成${jobName !== undefined ? ` · ${jobName}` : ''}`
    const publicBase = config.publicUrl.replace(/\/+$/u, '')
    const readableError = run.error_summary !== null && run.error_summary !== ''
      ? deps.formatErrorSummary(run.error_summary)
      : ''

    for (const target of targets.values()) {
      const recipient = await store.user(target.targetUserId)
      const isAdminTarget = recipient !== undefined && isAdminRole(recipient.role)
      const imPolicy = recipient !== undefined ? await resolveImPolicy(recipient) : { personalDmEnabled: false, personalWeixinEnabled: false, replyBodyMode: 'status_only' as const }
      const lines: string[] = []
      const canIncludeReply = run.status === 'succeeded'
        && imPolicy.replyBodyMode === 'summary'
        && typeof run.final_reply_text === 'string'
        && run.final_reply_text.trim() !== ''
      if (canIncludeReply) {
        const trimmedReply = (run.final_reply_text as string).trim()
        lines.push(
          trimmedReply.length > MAX_REPLY_SUMMARY_CHARS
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
      const actionUrl = isAdminTarget
        ? `${publicBase}/console/#/runs/${encodeURIComponent(run.id)}`
        : `${publicBase}/app/`
      const { delivered } = await enqueueAndTryDeliver({
        accountId: target.accountId,
        provider: target.provider,
        externalChatId: target.externalChatId,
        threadId: target.threadId,
        sessionId: target.sessionId,
        envelope: {
          kind: 'run_result',
          title,
          body: lines.join('\n'),
          actionUrl,
          status: run.status,
        },
      })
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

  async function notifyWorkspaceEscalating(input: {
    imProvider: string | null
    imChatId: string | null
    imAccountId: string | null
    imThreadId: string | null
    imSessionId: string | null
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
    await enqueueAndTryDeliver({
      accountId,
      provider,
      externalChatId: input.imChatId,
      threadId: input.imThreadId ?? '',
      sessionId: input.imSessionId,
      envelope: {
        kind: 'progress',
        title: 'DSMatrix 正在升级至云端虚拟桌面',
        body: '当前任务需要图形桌面环境，正在自动切换至云端虚拟桌面，就绪后将继续执行。',
        done: false,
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
    const allowedActions = allowedActionsForApproval(created.kind)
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
          addTarget({
            accountId,
            provider,
            externalChatId: linkedRun.im_chat_id,
            threadId: linkedRun.im_thread_id ?? '',
            sessionId: linkedRun.im_session_id ?? null,
          })
        }
      } else {
        const pinnedBinding = await imStore.resolveBinding(provider, linkedRun.im_chat_id, '')
        if (pinnedBinding !== undefined && pinnedBinding.enabled === 1) {
          addTarget({
            accountId: pinnedBinding.account_id ?? '',
            provider: pinnedBinding.provider,
            externalChatId: pinnedBinding.external_chat_id,
          })
        }
      }
    } else if (linkedRun?.job_id !== null && linkedRun?.job_id !== undefined) {
      const jobBindings = await imStore.findActiveBindingsForJob(linkedRun.job_id)
      for (const b of jobBindings) {
        addTarget({ accountId: b.account_id ?? '', provider: b.provider, externalChatId: b.external_chat_id })
      }
    } else {
      const matchingBindings = await imStore.findActiveBindingsForUser(notifyUserId)
      const preferred = matchingBindings.filter(
        (b) => b.target_kind !== 'service_job' && (created.deviceId === null || b.target_device_id === null || b.target_device_id === created.deviceId),
      )
      for (const b of (preferred.length > 0 ? preferred : matchingBindings)) {
        addTarget({ accountId: b.account_id ?? '', provider: b.provider, externalChatId: b.external_chat_id })
      }
    }

    for (const target of targets.values()) {
      void enqueueAndTryDeliver({
        accountId: target.accountId,
        provider: target.provider,
        externalChatId: target.externalChatId,
        threadId: target.threadId,
        sessionId: target.sessionId,
        ttlMs,
        envelope: {
          kind,
          approvalId: created.id,
          shortCode,
          title,
          body: created.reason,
          actionUrl,
          allowedActions,
        },
      }).catch(() => undefined)
    }
  }

  return {
    enqueueAndTryDeliver,
    flushOnce,
    startWorker,
    stopWorker,
    notifyRunTerminal,
    notifyWorkspaceEscalating,
    notifyApprovalCreated,
  }
}

export type ImOutbound = ReturnType<typeof createImOutbound>
