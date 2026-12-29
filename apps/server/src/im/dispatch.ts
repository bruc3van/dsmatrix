/**
 * Single unified inbound IM dispatcher shared by both long-connection gateway
 * (`POST /internal/im/inbound`) and legacy webhook ingress (`/v1/im/:provider/webhook`).
 * Implements:
 * - atomic dedup
 * - isolated identity resolution (`im_user_links` -> read-only `external_identities`)
 * - three-admin role guard
 * - card actions + full approval short-code commands (`/approve`, `/reject`, `/answer`, `/resume`, `/cancel`)
 * - controlled commands (`/bind`, `/new`, `/stop`, `/status`, `/web`, `/chatid`)
 * - per-session serial FIFO queue (`im_session_queue`) so queued messages never block workspace escalation
 * - group allowlist & `allow_prompt_override` enforcement
 * @module @dsmatrix/server/im/dispatch
 */

import { timingSafeEqual } from 'node:crypto'
import {
  IM_PROVIDERS,
  type EffectiveImPolicy,
  type ImProvider,
} from '@dsmatrix/protocol'
import { parseImCommand, type CanonicalInboundEvent, type ReplyHandle } from '@dsmatrix/im-adapters'
import type { ApprovalActor, ApprovalStore } from '../approval-store.ts'
import type { AutomationStore, TaskRunRow } from '../automation-store.ts'
import type { ServerConfig } from '../config.ts'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import type { Role, Store, User } from '../store.ts'
import type { WebWorkspaceRow, WebWorkspaceStore } from '../web-workspace-store.ts'
import { isEligibleImMember, type ImIdentityResolver } from './identity.ts'
import type { ImOutbound } from './outbound.ts'
import { parseReplyHandle, type ImChatSessionRow, type ImStore } from './store.ts'

const ACTIVE_RUN_STATUSES = new Set(['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover'])

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.byteLength !== bb.byteLength) return false
  return timingSafeEqual(ba, bb)
}

export interface ImDispatchResult {
  readonly ok: true
  readonly dispatched: boolean
  readonly ignored?: boolean
  readonly reason?: string
  readonly runId?: string | null
  readonly queued?: boolean
  readonly queuePosition?: number
  readonly approvalId?: string
  readonly status?: string
  readonly externalChatId?: string
}

export interface ImDispatchDeps {
  readonly db: Db
  readonly tenantId: string
  readonly config: ServerConfig
  readonly store: Store
  readonly imStore: ImStore
  readonly identityResolver: ImIdentityResolver
  readonly imOutbound: ImOutbound
  readonly approvalStore: ApprovalStore
  readonly automationStore: AutomationStore
  readonly webWorkspaceStore: WebWorkspaceStore
  readonly resolvePersonApprovalActor: (person: User) => Promise<ApprovalActor>
  readonly resolveWorkspacePolicy: (person: User) => Promise<{ cloudExecutionEnabled: boolean; defaultKind: 'web' | 'virtual_desktop' }>
  readonly resolveImPolicy: (person: User) => Promise<EffectiveImPolicy>
  readonly resolveWorkspaceTierSpec: (kind: 'web' | 'virtual_desktop') => { diskQuotaBytes: number; memoryLimitBytes: number }
  readonly hasOrchestrator: () => boolean
  readonly ensureWorkspaceRunning: (ws: WebWorkspaceRow, opts?: { forceVerify?: boolean }) => Promise<unknown>
  readonly isAdminRole: (role: Role) => boolean
}

export function createImDispatch(deps: ImDispatchDeps) {
  const {
    db, tenantId, config, store, imStore, identityResolver, imOutbound,
    approvalStore, automationStore, webWorkspaceStore,
  } = deps
  const chatIdRateMap = new Map<string, number[]>()

  async function replyNotice(
    event: CanonicalInboundEvent,
    title: string,
    body: string,
    sessionId?: string | null,
    actionUrl?: string,
  ): Promise<boolean> {
    const { delivered } = await imOutbound.enqueueAndTryDeliver({
      accountId: event.accountId,
      provider: event.provider as ImProvider,
      externalChatId: event.externalChatId,
      threadId: event.threadId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
      envelope: {
        kind: 'notice',
        title,
        body,
        ...(actionUrl !== undefined ? { actionUrl } : {}),
      },
    })
    return delivered
  }

  async function replyAck(
    event: CanonicalInboundEvent,
    text: string,
    sessionId?: string | null,
  ): Promise<void> {
    await imOutbound.enqueueAndTryDeliver({
      accountId: event.accountId,
      provider: event.provider as ImProvider,
      externalChatId: event.externalChatId,
      threadId: event.threadId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
      envelope: { kind: 'ack', text },
    }).catch(() => undefined)
  }

  async function isUserAllowedInBinding(
    person: User,
    binding: { allowed_user_ids_json: string | null; allowed_dept_ids_json: string | null; external_user_id: string | null },
    senderExternalId: string,
  ): Promise<boolean> {
    const allowedUsers = imStore.parseJsonStringArray(binding.allowed_user_ids_json)
    const allowedDepts = imStore.parseJsonStringArray(binding.allowed_dept_ids_json)
    if (allowedUsers.includes(person.id)) return true
    if (allowedDepts.length > 0 && person.department_id !== null) {
      for (const deptId of allowedDepts) {
        if (await automationStore.isUserInDepartmentSubtree(person.department_id, deptId)) return true
      }
    }
    if (binding.external_user_id !== null && senderExternalId !== '' && safeEqual(senderExternalId, binding.external_user_id)) {
      return true
    }
    return false
  }

  async function dispatchWorkspaceRun(input: {
    person: User
    session: ImChatSessionRow
    prompt: string
    provider: ImProvider
    accountId: string
    externalChatId: string
    threadId: string
    replyHandle?: ReplyHandle
  }): Promise<{ runId: string | null; resetNotice?: string }> {
    const wsPolicy = await deps.resolveWorkspacePolicy(input.person)
    if (!wsPolicy.cloudExecutionEnabled) {
      return { runId: null }
    }
    let ws = await webWorkspaceStore.getWorkspaceByUser(input.person.id)
    if (ws === undefined && deps.hasOrchestrator()) {
      const tierSpec = deps.resolveWorkspaceTierSpec(wsPolicy.defaultKind)
      ws = await webWorkspaceStore.getOrCreateWorkspace(input.person.id, {
        diskQuotaBytes: tierSpec.diskQuotaBytes,
        memoryLimitBytes: tierSpec.memoryLimitBytes,
        workspaceKind: wsPolicy.defaultKind,
      })
    }
    const targetDev = ws?.device_id ?? null
    let effectiveSessionId: string | undefined
    let resetNotice: string | undefined
    if (input.session.dsh_session_id !== null && input.session.dsh_session_id !== '') {
      if (targetDev !== null && input.session.device_id === targetDev) {
        const validCat = await db.get<{ dsh_session_id: string }>(
          'SELECT dsh_session_id FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND device_id = $3 AND dsh_session_id = $4 AND deleted_at IS NULL',
          [tenantId, input.person.id, targetDev, input.session.dsh_session_id],
        )
        if (validCat !== undefined) {
          effectiveSessionId = input.session.dsh_session_id
        } else {
          await imStore.updateChatSession(input.session.id, { dshSessionId: null })
          resetNotice = '原会话已删除，已自动为您开启新会话。'
        }
      } else {
        await imStore.updateChatSession(input.session.id, { dshSessionId: null, deviceId: targetDev })
        resetNotice = '工作区设备已更新，已自动为您开启新会话。'
      }
    }

    let run: TaskRunRow | undefined
    if (targetDev !== null && targetDev !== '') {
      run = await automationStore.createMemberRun({
        userId: input.person.id,
        triggeredBy: input.person.id,
        targetDeviceId: targetDev,
        ...(ws !== undefined ? { targetWorkspaceId: ws.id } : {}),
        ...(effectiveSessionId !== undefined ? { dshSessionId: effectiveSessionId } : {}),
        prompt: input.prompt,
        triggerKind: 'im',
        imProvider: input.provider,
        imChatId: input.externalChatId,
        imAccountId: input.accountId,
        imThreadId: input.threadId,
        imSessionId: input.session.id,
      })
    } else if (ws !== undefined && deps.hasOrchestrator()) {
      run = await automationStore.createMemberRun({
        userId: input.person.id,
        triggeredBy: input.person.id,
        targetWorkspaceId: ws.id,
        prompt: input.prompt,
        triggerKind: 'im',
        imProvider: input.provider,
        imChatId: input.externalChatId,
        imAccountId: input.accountId,
        imThreadId: input.threadId,
        imSessionId: input.session.id,
      })
    }
    if (run === undefined) return { runId: null }

    await imStore.updateChatSession(input.session.id, {
      deviceId: targetDev,
      activeRunId: run.id,
      lastRunId: run.id,
      ...(input.replyHandle !== undefined ? { replyHandle: input.replyHandle } : {}),
    })

    if (
      ws !== undefined
      && deps.hasOrchestrator()
      && (
        ws.status === 'sleeping'
        || ws.status === 'error'
        || ws.status === 'starting'
        || ws.device_id === null
        || (ws.status === 'running' && (ws.internal_endpoint === null || ws.internal_endpoint === ''))
      )
    ) {
      const runIdForWake = run.id
      void deps.ensureWorkspaceRunning(ws, ws.device_id === null ? { forceVerify: true } : undefined)
        .catch(async (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          await automationStore.markQueuedRunFailed(
            runIdForWake,
            'workspace_wake_failed',
            `Cloud workspace failed to start: ${message}`,
          ).catch(() => undefined)
        })
    }
    return { runId: run.id, ...(resetNotice !== undefined ? { resetNotice } : {}) }
  }

  async function handleChatIdCommand(event: CanonicalInboundEvent): Promise<ImDispatchResult> {
    const provider = event.provider as ImProvider
    const rateKey = `${provider}:${event.externalChatId}`
    const nowMs = Date.now()
    const windowStart = nowMs - 60_000
    const recent = (chatIdRateMap.get(rateKey) ?? []).filter((ts) => ts > windowStart)
    if (recent.length >= 3) {
      return { ok: true, dispatched: false, reason: 'rate_limited' }
    }
    recent.push(nowMs)
    chatIdRateMap.delete(rateKey)
    chatIdRateMap.set(rateKey, recent)
    if (chatIdRateMap.size > 1000) {
      const oldest = chatIdRateMap.keys().next().value
      if (oldest !== undefined) chatIdRateMap.delete(oldest)
    }
    const sent = await replyNotice(
      event,
      'DSMatrix 会话 ID',
      `当前会话 ID（externalChatId）：\`${event.externalChatId}\`\n请将此 ID 提供给系统管理员，在管理控制台「IM 渠道绑定」中完成配置。`,
    )
    return { ok: true, dispatched: false, reason: sent ? 'chat_id_replied' : 'chat_id_reply_failed', externalChatId: event.externalChatId }
  }

  async function handleBindCode(
    event: CanonicalInboundEvent,
    code: string,
    accountId: string,
    senderPerson: User | undefined,
  ): Promise<ImDispatchResult> {
    const provider = event.provider as ImProvider
    const peeked = await imStore.peekBindCode(code)
    if (peeked === undefined) {
      await replyNotice(event, '绑定码无效', '该绑定码不存在、已过期或已被使用，请在管理台或工作台重新生成。')
      return { ok: true, dispatched: false, reason: 'invalid_bind_code' }
    }
    if (peeked.provider !== provider) {
      await replyNotice(event, '绑定码渠道不匹配', '该绑定码适用于其他 IM 渠道，请在对应渠道中使用。')
      return { ok: true, dispatched: false, reason: 'bind_provider_mismatch' }
    }
    if (peeked.account_id !== '' && peeked.account_id !== accountId) {
      await replyNotice(event, '绑定码通道不匹配', '该绑定码仅限生成时指定的机器人通道使用。')
      return { ok: true, dispatched: false, reason: 'bind_account_mismatch' }
    }
    if (accountId !== '') {
      const boundAcc = await imStore.getAccountRow(accountId)
      if (boundAcc !== undefined && boundAcc.scope === 'user') {
        await replyNotice(event, '不支持个人账号绑定码', '个人微信通道不支持使用 /bind 绑定码。')
        return { ok: true, dispatched: false, reason: 'bind_scope_forbidden' }
      }
    }
    if (peeked.kind === 'personal_identity' && event.chatType !== 'p2p') {
      await replyNotice(event, '请在私聊中绑定身份', '个人身份绑定码仅允许在与机器人的私聊窗口中发送。')
      return { ok: true, dispatched: false, reason: 'bind_requires_p2p' }
    }
    if (peeked.kind === 'group_binding') {
      if (event.chatType !== 'group' || !event.mentionedBot) {
        await replyNotice(event, '请在群聊中 @机器人 绑定', '群绑定码仅允许在目标群聊中 @机器人 后发送。')
        return { ok: true, dispatched: false, reason: 'bind_requires_group_mention' }
      }
      // Check administrator authorization before consuming single-use group bind codes.
      if (senderPerson === undefined || !isEligibleImMember(senderPerson)) {
        await replyNotice(event, '无权绑定群聊', '仅已关联身份源且具有系统管理权限的管理员可执行群绑定。')
        return { ok: true, dispatched: false, reason: 'bind_admin_required' }
      }
      const actor = await deps.resolvePersonApprovalActor(senderPerson)
      if (actor.canManageSystem !== true) {
        await replyNotice(event, '无权绑定群聊', '仅系统管理员可绑定企业群聊。')
        return { ok: true, dispatched: false, reason: 'bind_admin_required' }
      }
    }
    const bindRow = await imStore.consumeBindCode(code)
    if (bindRow === undefined) {
      await replyNotice(event, '绑定码无效', '该绑定码不存在、已过期或已被使用，请在管理台或工作台重新生成。')
      return { ok: true, dispatched: false, reason: 'invalid_bind_code' }
    }
    if (bindRow.kind === 'personal_identity') {
      if (bindRow.target_user_id === null || bindRow.target_user_id === '') {
        return { ok: true, dispatched: false, reason: 'invalid_bind_code' }
      }
      const subject = event.sender.unionId ?? event.sender.externalUserId
      if (subject === '') {
        return { ok: true, dispatched: false, reason: 'sender_missing' }
      }
      const targetUser = await store.user(bindRow.target_user_id)
      if (!isEligibleImMember(targetUser)) {
        return { ok: true, dispatched: false, reason: 'target_user_inactive' }
      }
      // Strictly write only to im_user_links, never external_identities.
      await imStore.upsertUserLink(provider, subject, targetUser.id, 'bind_code')
      await store.audit({
        actorType: 'user',
        actorId: targetUser.id,
        action: 'im_user_link.bound',
        target: targetUser.id,
        detail: { provider, accountId },
      }).catch(() => undefined)
      await replyNotice(event, '身份绑定成功', '您的 IM 账号已与 DSMatrix 企业账号关联，现在可以直接私聊发送任务。')
      return { ok: true, dispatched: false, reason: 'identity_bound' }
    }

    // group_binding requires an active system administrator.
    if (senderPerson === undefined || !isEligibleImMember(senderPerson)) {
      await replyNotice(event, '无权绑定群聊', '仅已关联身份源且具有系统管理权限的管理员可执行群绑定。')
      return { ok: true, dispatched: false, reason: 'bind_admin_required' }
    }
    const actor = await deps.resolvePersonApprovalActor(senderPerson)
    if (actor.canManageSystem !== true) {
      await replyNotice(event, '无权绑定群聊', '仅系统管理员可绑定企业群聊。')
      return { ok: true, dispatched: false, reason: 'bind_admin_required' }
    }
    if (bindRow.target_kind !== 'service_job' && bindRow.target_kind !== 'computer_node') {
      return { ok: true, dispatched: false, reason: 'invalid_bind_target' }
    }
    const allowedUserIds = imStore.parseJsonStringArray(bindRow.allowed_user_ids_json)
    const allowedDeptIds = imStore.parseJsonStringArray(bindRow.allowed_dept_ids_json)
    const saved = await imStore.saveBinding({
      provider,
      accountId: bindRow.account_id || accountId,
      externalChatId: event.externalChatId,
      targetKind: bindRow.target_kind,
      targetUserId: bindRow.target_user_id ?? '',
      targetJobId: bindRow.target_job_id,
      targetDeviceId: bindRow.target_device_id,
      allowedUserIds,
      allowedDeptIds,
      allowPromptOverride: Number(bindRow.allow_prompt_override ?? 0) === 1,
      enabled: true,
    }, senderPerson.id)
    await store.audit({
      actorType: 'admin',
      actorId: senderPerson.id,
      action: 'im_binding.bound_via_code',
      target: saved.id,
      detail: { provider, accountId: saved.accountId, externalChatId: event.externalChatId, targetKind: saved.targetKind },
    }).catch(() => undefined)
    await replyNotice(event, '群聊绑定成功', `当前群聊已绑定至 ${saved.targetKind === 'service_job' ? '企业定时任务' : '受控电脑节点'}。`)
    return { ok: true, dispatched: false, reason: 'group_bound' }
  }

  async function handleInbound(event: CanonicalInboundEvent): Promise<ImDispatchResult> {
    if (!(IM_PROVIDERS as readonly string[]).includes(event.provider)) {
      throw new HttpError(404, 'unknown_im_provider')
    }
    const provider = event.provider as ImProvider
    const dedupKey = `${event.accountId}:${event.messageId}`
    if (event.messageId !== '') {
      const fresh = await imStore.recordWebhookDedup(provider, dedupKey)
      if (!fresh) {
        if (event.transportMode === 'webhook') {
          throw new HttpError(409, 'im_webhook_replay', 'duplicate IM webhook event rejected')
        }
        return { ok: true, dispatched: false, ignored: true, reason: 'duplicate' }
      }
    }
    if (event.externalChatId === '' || (event.text === '' && event.cardAction === undefined)) {
      return { ok: true, dispatched: false, ignored: true }
    }

    const account = event.accountId !== '' ? await imStore.getAccountRow(event.accountId) : undefined
    if (event.accountId !== '' && (account === undefined || account.revoked_at !== null || Number(account.enabled) !== 1)) {
      return { ok: true, dispatched: false, ignored: true, reason: 'account_disabled' }
    }

    const cmd = event.text !== '' ? parseImCommand(event.text) : undefined
    const senderPerson = await identityResolver.resolveSender(event, account)

    // 1. Handle one-time /bind <code> before binding lookup.
    if (cmd?.kind === 'bind') {
      return handleBindCode(event, cmd.code, event.accountId, senderPerson)
    }

    // 2. Card button callback or short-code approval command.
    if (event.cardAction !== undefined || cmd?.kind === 'approval') {
      let approvalId = event.cardAction?.approvalId ?? ''
      const action = event.cardAction?.action ?? (cmd?.kind === 'approval' ? cmd.action : undefined)
      const note = event.cardAction?.note ?? (cmd?.kind === 'approval' ? cmd.note : undefined)
      if (approvalId === '' && cmd?.kind === 'approval') {
        const pendingRow = await approvalStore.findPendingApprovalByShortCode(cmd.shortCode)
        if (pendingRow === undefined) {
          await replyNotice(event, '审批短码无效', `未找到待处理的审批请求（${cmd.shortCode}）。`)
          return { ok: true, dispatched: false, reason: 'approval_not_found' }
        }
        approvalId = pendingRow.id
      }
      if (action === undefined || approvalId === '') {
        return { ok: true, dispatched: false, reason: 'invalid_approval_action' }
      }

      // Resolve approving actor: prefer verified sender identity; fallback to sender-pinned legacy webhook binding.
      let approverPerson = senderPerson
      if (approverPerson === undefined && event.transportMode === 'webhook') {
        const legacyBinding = await imStore.resolveBinding(provider, event.externalChatId, '')
        if (legacyBinding !== undefined) {
          const targetPerson = await store.user(legacyBinding.target_user_id)
          if (
            isEligibleImMember(targetPerson)
            && legacyBinding.external_user_id !== null
            && event.sender.externalUserId !== ''
            && safeEqual(event.sender.externalUserId, legacyBinding.external_user_id)
          ) {
            approverPerson = targetPerson
          }
        }
      }
      if (approverPerson === undefined || !isEligibleImMember(approverPerson)) {
        if (event.transportMode === 'webhook') {
          throw new HttpError(403, 'forbidden', 'approval card callback requires a verified active human approver')
        }
        await replyNotice(event, '无权操作审批', '未能验证您的企业成员身份或当前角色禁止执行审批操作。')
        return { ok: true, dispatched: false, reason: 'approver_unauthorized' }
      }
      const actor = await deps.resolvePersonApprovalActor(approverPerson)
      let decided
      try {
        decided = await approvalStore.decideApproval(approvalId, actor, {
          action,
          ...(note !== undefined ? { note } : {}),
        })
      } catch (err) {
        if (event.transportMode === 'gateway' && err instanceof HttpError) {
          await replyNotice(event, '审批操作未生效', `原因：${err.code}`)
          return { ok: true, dispatched: false, reason: err.code }
        }
        throw err
      }
      await store.audit({
        actorType: 'user',
        actorId: approverPerson.id,
        action: 'approval.decided_via_im',
        target: decided.id,
        detail: { provider, accountId: event.accountId, action, status: decided.status },
      })
      if (event.transportMode === 'gateway') {
        await replyNotice(event, '审批已处理', `请求状态已更新为：${decided.status}。`)
      }
      return { ok: true, dispatched: false, approvalId: decided.id, status: decided.status }
    }

    // 3. Legacy webhook binding path (when transportMode === 'webhook' && accountId === '').
    if (event.transportMode === 'webhook' && event.accountId === '') {
      const binding = await imStore.resolveBinding(provider, event.externalChatId, '')
      if (binding === undefined) {
        const hasDisabled = await imStore.hasAnyBinding(provider, event.externalChatId, '')
        if (hasDisabled) {
          return { ok: true, dispatched: false, reason: 'binding_disabled' }
        }
        if (cmd?.kind === 'chatid') {
          return handleChatIdCommand(event)
        }
        return { ok: true, dispatched: false, reason: 'no_binding' }
      }
      if (binding.external_user_id !== null) {
        if (event.sender.externalUserId === '' || !safeEqual(event.sender.externalUserId, binding.external_user_id)) {
          await store.audit({
            actorType: 'system',
            action: 'im_webhook.rejected',
            target: binding.id,
            detail: { provider, reason: 'sender_not_allowed' },
          })
          return { ok: true, dispatched: false, reason: 'sender_not_allowed' }
        }
      }
      if (event.chatType === 'group' && (binding.target_kind === 'web_workspace' || binding.target_kind === 'computer_node')) {
        const allowed = senderPerson !== undefined && await isUserAllowedInBinding(senderPerson, binding, event.sender.externalUserId)
        if (!allowed && binding.external_user_id === null) {
          await store.audit({
            actorType: 'system',
            action: 'im_webhook.rejected',
            target: binding.id,
            detail: { provider, reason: 'group_allowlist_required' },
          })
          return { ok: true, dispatched: false, reason: 'sender_not_allowed' }
        }
      }
      const targetPerson = await store.user(binding.target_user_id)
      if (targetPerson === undefined || targetPerson.status !== 'active') {
        return { ok: true, dispatched: false, reason: 'target_user_inactive' }
      }
      if (targetPerson.role === 'secadmin' || targetPerson.role === 'auditor') {
        await store.audit({
          actorType: 'system',
          action: 'im_webhook.rejected',
          target: binding.id,
          detail: { provider, reason: 'target_user_role_forbidden', role: targetPerson.role },
        }).catch(() => undefined)
        return { ok: true, dispatched: false, reason: 'target_user_role_forbidden' }
      }

      let dispatchedRunId: string | null = null
      if (binding.target_kind === 'service_job' && binding.target_job_id !== null) {
        const job = await automationStore.getJob(binding.target_job_id)
        if (job === undefined || job.enabled !== 1 || job.source_kind !== 'managed') {
          return { ok: true, dispatched: false, reason: 'job_disabled_or_missing' }
        }
        const jobOwner = await store.user(job.owner_user_id)
        if (jobOwner === undefined || jobOwner.status !== 'active') {
          return { ok: true, dispatched: false, reason: 'job_owner_inactive' }
        }
        const promptOverride = Number(binding.allow_prompt_override ?? 0) === 1
          ? `${job.prompt}\n\n[IM 附加说明]\n${event.text}`
          : null
        const run = await automationStore.enqueueRunForJob(job, 'im', binding.target_user_id, Date.now(), {
          imProvider: provider,
          imChatId: event.externalChatId,
          promptOverride,
        })
        dispatchedRunId = run.id
      } else if (binding.target_kind === 'web_workspace') {
        const wsPolicy = await deps.resolveWorkspacePolicy(targetPerson)
        if (!wsPolicy.cloudExecutionEnabled) {
          await store.audit({
            actorType: 'system',
            action: 'im_webhook.rejected',
            target: binding.id,
            detail: { provider, reason: 'cloud_execution_disabled' },
          })
          void replyNotice(event, 'DSMatrix 云端工作区未开通', '当前账号暂未开通云端工作区权限，请使用桌面客户端或联系管理员开通。', undefined, `${config.publicUrl.replace(/\/+$/u, '')}/app/`).catch(() => undefined)
          return { ok: true, dispatched: false, reason: 'cloud_execution_disabled' }
        }
        const session = await imStore.getOrCreateChatSession({
          accountId: '',
          provider,
          externalChatId: event.externalChatId,
          threadId: '',
          userId: targetPerson.id,
        })
        const out = await dispatchWorkspaceRun({
          person: targetPerson,
          session,
          prompt: event.text,
          provider,
          accountId: '',
          externalChatId: event.externalChatId,
          threadId: '',
        })
        dispatchedRunId = out.runId
      } else if (binding.target_kind === 'computer_node' && binding.target_device_id !== null) {
        const run = await automationStore.createMemberRun({
          userId: binding.target_user_id,
          triggeredBy: binding.target_user_id,
          targetDeviceId: binding.target_device_id,
          prompt: event.text,
          triggerKind: 'im',
          imProvider: provider,
          imChatId: event.externalChatId,
        })
        dispatchedRunId = run.id
      }

      await store.audit({
        actorType: 'system',
        action: 'im_webhook.dispatched',
        target: binding.id,
        detail: { provider, externalChatId: event.externalChatId, targetKind: binding.target_kind, runId: dispatchedRunId ?? '' },
      })
      if (dispatchedRunId !== null) {
        const isAdminTarget = deps.isAdminRole(targetPerson.role)
        const actionUrl = isAdminTarget
          ? `${config.publicUrl.replace(/\/+$/u, '')}/console/#/runs/${encodeURIComponent(dispatchedRunId)}`
          : `${config.publicUrl.replace(/\/+$/u, '')}/app/`
        void replyNotice(event, 'DSMatrix 已收到你的任务', '任务已开始准备执行，完成后将在此发送结果通知。', undefined, actionUrl).catch(() => undefined)
      }
      return { ok: true, dispatched: dispatchedRunId !== null, runId: dispatchedRunId }
    }

    // 4. Long-connection gateway path: group chat requires @bot mention + explicit binding & sender allowlist.
    if (event.chatType === 'group') {
      if (!event.mentionedBot) return { ok: true, dispatched: false, ignored: true, reason: 'not_mentioned' }
      const binding = await imStore.resolveBinding(provider, event.externalChatId, event.accountId)
      if (binding === undefined) {
        if (cmd?.kind === 'chatid') return handleChatIdCommand(event)
        return { ok: true, dispatched: false, reason: 'no_binding' }
      }
      if (senderPerson === undefined || !isEligibleImMember(senderPerson)) {
        await replyNotice(event, '无权触发任务', '请先在企业身份源完成同步或在工作台通过 /bind 绑定身份。')
        return { ok: true, dispatched: false, reason: 'sender_unresolved' }
      }
      const allowedUsers = imStore.parseJsonStringArray(binding.allowed_user_ids_json)
      const allowedDepts = imStore.parseJsonStringArray(binding.allowed_dept_ids_json)
      const hasAllowlist = allowedUsers.length > 0 || allowedDepts.length > 0 || binding.external_user_id !== null
      if (binding.target_kind === 'computer_node' || binding.target_kind === 'web_workspace') {
        if (!hasAllowlist || !(await isUserAllowedInBinding(senderPerson, binding, event.sender.externalUserId))) {
          await store.audit({
            actorType: 'system',
            action: 'im_gateway.rejected',
            target: binding.id,
            detail: { provider, accountId: event.accountId, reason: 'sender_not_allowed' },
          }).catch(() => undefined)
          await replyNotice(event, '无权触发任务', '您不在该群聊绑定的允许触发成员白名单内。')
          return { ok: true, dispatched: false, reason: 'sender_not_allowed' }
        }
      } else if (hasAllowlist && !(await isUserAllowedInBinding(senderPerson, binding, event.sender.externalUserId))) {
        await replyNotice(event, '无权触发任务', '您不在该群聊任务的允许触发成员白名单内。')
        return { ok: true, dispatched: false, reason: 'sender_not_allowed' }
      }

      if (binding.target_kind === 'service_job' && binding.target_job_id !== null) {
        const job = await automationStore.getJob(binding.target_job_id)
        if (job === undefined || job.enabled !== 1 || job.source_kind !== 'managed') {
          return { ok: true, dispatched: false, reason: 'job_disabled_or_missing' }
        }
        const jobOwner = await store.user(job.owner_user_id)
        if (jobOwner === undefined || jobOwner.status !== 'active') {
          return { ok: true, dispatched: false, reason: 'job_owner_inactive' }
        }
        const cleanedText = event.text.replace(/^(?:@[^\s]+\s+)+/u, '').trim()
        const promptOverride = Number(binding.allow_prompt_override ?? 0) === 1 && cleanedText !== ''
          ? `${job.prompt}\n\n[IM 群聊附加上下文]\n${cleanedText}`
          : null
        const run = await automationStore.enqueueRunForJob(job, 'im', senderPerson.id, Date.now(), {
          imProvider: provider,
          imChatId: event.externalChatId,
          imAccountId: event.accountId,
          imThreadId: event.threadId,
          promptOverride,
        })
        await store.audit({
          actorType: 'user',
          actorId: senderPerson.id,
          action: 'im_gateway.dispatched',
          target: binding.id,
          detail: { provider, accountId: event.accountId, externalChatId: event.externalChatId, targetKind: 'service_job', runId: run.id },
        }).catch(() => undefined)
        await replyAck(event, `已触发企业定时任务「${job.name}」，完成后将回推结果。`)
        return { ok: true, dispatched: true, runId: run.id }
      }

      if (binding.target_kind === 'computer_node' && binding.target_device_id !== null) {
        const targetPerson = await store.user(binding.target_user_id)
        if (!isEligibleImMember(targetPerson)) {
          return { ok: true, dispatched: false, reason: 'target_user_inactive' }
        }
        const devRow = await db.get<{ status: string }>(
          'SELECT status FROM devices WHERE tenant_id = $1 AND id = $2',
          [tenantId, binding.target_device_id],
        )
        if (devRow === undefined || devRow.status !== 'active') {
          return { ok: true, dispatched: false, reason: 'target_device_inactive' }
        }
        const cleanedText = event.text.replace(/^(?:@[^\s]+\s+)+/u, '').trim()
        const run = await automationStore.createMemberRun({
          userId: binding.target_user_id,
          triggeredBy: senderPerson.id,
          targetDeviceId: binding.target_device_id,
          prompt: cleanedText || event.text,
          triggerKind: 'im',
          imProvider: provider,
          imChatId: event.externalChatId,
          imAccountId: event.accountId,
          imThreadId: event.threadId,
        })
        await store.audit({
          actorType: 'user',
          actorId: senderPerson.id,
          action: 'im_gateway.dispatched',
          target: binding.id,
          detail: { provider, accountId: event.accountId, externalChatId: event.externalChatId, targetKind: 'computer_node', runId: run.id },
        }).catch(() => undefined)
        await replyAck(event, '任务已派发至受控电脑节点，完成后将回推结果。')
        return { ok: true, dispatched: true, runId: run.id }
      }
      return { ok: true, dispatched: false, reason: 'unsupported_group_target' }
    }

    // 5. Long-connection gateway path: direct message (p2p).
    if (senderPerson === undefined || !isEligibleImMember(senderPerson)) {
      await replyNotice(
        event,
        '未关联企业账号',
        '请确认您的企业通讯录已同步，或在 DSMatrix 工作台生成绑定码后发送 /bind <绑定码>。',
      )
      return { ok: true, dispatched: false, reason: 'sender_unresolved' }
    }

    const imPolicy = await deps.resolveImPolicy(senderPerson)
    if (account?.scope === 'user' && !imPolicy.personalWeixinEnabled) {
      await replyNotice(event, '个人微信通道未开放', '管理员尚未向您所在场景包开放个人微信调度权限。')
      return { ok: true, dispatched: false, reason: 'personal_weixin_disabled' }
    }
    if (account?.scope !== 'user' && !imPolicy.personalDmEnabled) {
      await replyNotice(event, 'IM 私聊调度未开放', '管理员尚未向您所在场景包开放企业 IM 私聊云端调度权限。')
      return { ok: true, dispatched: false, reason: 'personal_dm_disabled' }
    }

    const session = await imStore.getOrCreateChatSession({
      accountId: event.accountId,
      provider,
      externalChatId: event.externalChatId,
      threadId: event.threadId,
      userId: senderPerson.id,
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
    })

    // Flush any pending WeChat waiting_context deliveries once context_token is refreshed.
    if (event.replyHandle !== undefined) {
      const woken = await imStore.wakeWaitingContextForSession(session.id, event.replyHandle)
      if (woken > 0) {
        void imOutbound.flushOnce(10).catch(() => undefined)
      }
    }

    // Handle built-in safe commands.
    if (cmd?.kind === 'new') {
      if (session.active_run_id !== null) {
        const activeRun = await automationStore.getRun(session.active_run_id)
        if (activeRun !== undefined && ACTIVE_RUN_STATUSES.has(activeRun.status)) {
          await replyNotice(event, '当前仍有任务执行中', '请先发送 /stop 中止当前任务，再发送 /new 开启新会话。', session.id)
          return { ok: true, dispatched: false, reason: 'session_busy' }
        }
      }
      await imStore.updateChatSession(session.id, { dshSessionId: null, activeRunId: null })
      await replyNotice(event, '已开启新会话', '下一条消息将在全新的上下文会话中执行。', session.id)
      return { ok: true, dispatched: false, reason: 'session_reset' }
    }
    if (cmd?.kind === 'web') {
      await replyNotice(event, 'DSMatrix 工作台', `${config.publicUrl.replace(/\/+$/u, '')}/app/`, session.id)
      return { ok: true, dispatched: false, reason: 'web_link_replied' }
    }
    if (cmd?.kind === 'status') {
      const ws = await webWorkspaceStore.getWorkspaceByUser(senderPerson.id)
      const qLen = await imStore.countSessionQueue(session.id)
      const tier = ws === undefined ? '未创建' : ws.status === 'sleeping' ? '休眠中' : ws.workspace_kind === 'virtual_desktop' ? '虚拟桌面' : '轻量 Web'
      const activeText = session.active_run_id !== null ? '有任务执行中' : '空闲'
      await replyNotice(event, '当前会话状态', `工作区：${tier}\n运行状态：${activeText}\n排队消息：${String(qLen)} 条`, session.id)
      return { ok: true, dispatched: false, reason: 'status_replied' }
    }
    if (cmd?.kind === 'stop') {
      const cleared = await imStore.clearSessionQueue(session.id)
      let cancelled = false
      if (session.active_run_id !== null) {
        cancelled = await automationStore.cancelRun(session.active_run_id, senderPerson.id, 'cancelled_via_im', 'user')
          .then(() => true)
          .catch((_alreadyEnded) => {
            // Run may have transitioned to terminal state concurrently.
            return false
          })
        await imStore.updateChatSession(session.id, { activeRunId: null })
      }
      await replyNotice(event, '已中止当前任务', `在途运行：${cancelled ? '已发送取消指令' : '无'}\n已清空排队消息：${String(cleared)} 条`, session.id)
      return { ok: true, dispatched: false, reason: 'stopped' }
    }

    // Atomically check active slot or enqueue message into FIFO session queue.
    const slot = await imStore.checkOrQueueSessionMessage({
      sessionId: session.id,
      activeStatuses: ACTIVE_RUN_STATUSES,
      messageId: event.messageId,
      prompt: event.text,
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
    })
    if (slot.kind === 'queue_full') {
      await replyNotice(event, '排队已满', '当前会话已有 10 条待执行消息，请等待执行完成或发送 /stop。', session.id)
      return { ok: true, dispatched: false, reason: 'queue_full' }
    }
    if (slot.kind === 'queued') {
      await replyAck(event, `当前任务执行中，已加入排队（第 ${String(slot.position)} 位）。`, session.id)
      return { ok: true, dispatched: false, queued: true, queuePosition: slot.position }
    }

    // Send immediate acknowledgement and dispatch into workspace.
    await replyAck(event, '已收到指令，正在准备执行…', session.id)
    const result = await dispatchWorkspaceRun({
      person: senderPerson,
      session: slot.session,
      prompt: event.text,
      provider,
      accountId: event.accountId,
      externalChatId: event.externalChatId,
      threadId: event.threadId,
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
    })
    if (result.runId === null) {
      await replyNotice(event, '云端工作区不可用', '当前账号未开通云端工作区或编排服务未启用。', session.id)
      return { ok: true, dispatched: false, reason: 'cloud_execution_disabled' }
    }
    if (result.resetNotice !== undefined) {
      await replyNotice(event, '会话已重置', result.resetNotice, session.id)
    }
    return { ok: true, dispatched: true, runId: result.runId }
  }

  /**
   * Called from `onRunTerminal` for non-`handed_off` terminal runs.
   * Updates `im_chat_sessions` (`dsh_session_id` & clears `active_run_id`) and
   * dequeues the next FIFO message from `im_session_queue`.
   */
  async function onSessionRunTerminal(run: TaskRunRow): Promise<void> {
    if (run.status === 'handed_off') return
    const sessionId = run.im_session_id
    if (sessionId === undefined || sessionId === null || sessionId === '') return
    const completed = await imStore.completeSessionRunAndDequeue({
      sessionId,
      runId: run.id,
      ...(run.status === 'succeeded' && run.dsh_session_id !== null && run.dsh_session_id !== ''
        ? { dshSessionId: run.dsh_session_id, deviceId: run.device_id }
        : {}),
    })
    if (completed === undefined || completed.nextMsg === undefined) return
    const person = await store.user(completed.session.user_id)
    if (!isEligibleImMember(person)) return
    const replyHandle = parseReplyHandle(completed.nextMsg.reply_handle_json) ?? parseReplyHandle(completed.session.reply_handle_json)
    await dispatchWorkspaceRun({
      person,
      session: completed.session,
      prompt: completed.nextMsg.prompt,
      provider: completed.session.provider,
      accountId: completed.session.account_id,
      externalChatId: completed.session.external_chat_id,
      threadId: completed.session.thread_id,
      ...(replyHandle !== undefined ? { replyHandle } : {}),
    }).catch(() => undefined)
  }

  return {
    handleInbound,
    onSessionRunTerminal,
  }
}

export type ImDispatch = ReturnType<typeof createImDispatch>
