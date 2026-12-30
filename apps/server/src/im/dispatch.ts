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
import { MAX_IM_PROMPT_APPEND_CHARS, type AutomationStore, type TaskRunRow } from '../automation-store.ts'
import type { ServerConfig } from '../config.ts'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import type { Role, Store, User } from '../store.ts'
import type { WebWorkspaceRow, WebWorkspaceStore } from '../web-workspace-store.ts'
import { isEligibleImMember, type ImIdentityResolver } from './identity.ts'
import { attachInputAttachmentsToQueueItem, attachInputAttachmentsToRun, bindQueuedInputAttachmentsToRun, prepareAuthorizedInboundAttachments, type StoredInboundAttachment } from './inbound-attachments.ts'
import type { ImOutbound } from './outbound.ts'
import {
  ACTIVE_IM_RUN_STATUSES,
  classifyUnrecoverableSessionResumeError,
  parseReplyHandle,
  type ImChatSessionRow,
  type ImStore,
  type UnrecoverableSessionResumeFailure,
} from './store.ts'

const ACTIVE_RUN_STATUSES = ACTIVE_IM_RUN_STATUSES

export { classifyUnrecoverableSessionResumeError, type UnrecoverableSessionResumeFailure }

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
      chatType: event.chatType,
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
    streamKey?: string,
    opts?: { readonly notifyNonStreaming?: boolean },
  ): Promise<void> {
    await imOutbound.enqueueAndTryDeliver({
      accountId: event.accountId,
      provider: event.provider as ImProvider,
      externalChatId: event.externalChatId,
      threadId: event.threadId,
      chatType: event.chatType,
      ttlMs: 60_000,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
      envelope: {
        kind: 'ack',
        text,
        ...(streamKey !== undefined && streamKey !== '' ? { streamKey } : {}),
        ...(opts?.notifyNonStreaming === true ? { notifyNonStreaming: true } : {}),
      },
    }).catch(() => undefined)
  }

  async function isUserAllowedInOrgAllowlist(
    person: User,
    binding: { allowed_user_ids_json: string | null; allowed_dept_ids_json: string | null },
  ): Promise<boolean> {
    const allowedUsers = imStore.parseJsonStringArray(binding.allowed_user_ids_json)
    const allowedDepts = imStore.parseJsonStringArray(binding.allowed_dept_ids_json)
    if (allowedUsers.includes(person.id)) return true
    if (allowedDepts.length > 0 && person.department_id !== null) {
      for (const deptId of allowedDepts) {
        if (await automationStore.isUserInDepartmentSubtree(person.department_id, deptId)) return true
      }
    }
    return false
  }

  async function authorizeBindingSender(
    event: CanonicalInboundEvent,
    binding: {
      target_kind: string
      allowed_user_ids_json: string | null
      allowed_dept_ids_json: string | null
      external_user_id: string | null
    },
    senderPerson: User | undefined,
    mode: 'webhook' | 'gateway_group',
  ): Promise<{ ok: true } | { ok: false; reason: 'sender_unresolved' | 'sender_not_allowed' | 'group_allowlist_required' }> {
    if (binding.external_user_id !== null) {
      if (event.sender.externalUserId === '' || !safeEqual(event.sender.externalUserId, binding.external_user_id)) {
        return { ok: false, reason: 'sender_not_allowed' }
      }
    }
    const allowedUsers = imStore.parseJsonStringArray(binding.allowed_user_ids_json)
    const allowedDepts = imStore.parseJsonStringArray(binding.allowed_dept_ids_json)
    const hasOrgAllowlist = allowedUsers.length > 0 || allowedDepts.length > 0

    if (mode === 'gateway_group') {
      if (!isEligibleImMember(senderPerson)) return { ok: false, reason: 'sender_unresolved' }
      const hasAnyAllowlist = hasOrgAllowlist || binding.external_user_id !== null
      if (binding.target_kind === 'computer_node' || binding.target_kind === 'web_workspace') {
        if (!hasAnyAllowlist) return { ok: false, reason: 'sender_not_allowed' }
        if (hasOrgAllowlist && !(await isUserAllowedInOrgAllowlist(senderPerson, binding))) {
          return { ok: false, reason: 'sender_not_allowed' }
        }
        return { ok: true }
      }
      if (hasOrgAllowlist && !(await isUserAllowedInOrgAllowlist(senderPerson, binding))) {
        return { ok: false, reason: 'sender_not_allowed' }
      }
      return { ok: true }
    }

    // Legacy webhook mode: enforce org allowlist uniformly across ALL target kinds including service_job.
    if (hasOrgAllowlist) {
      if (!isEligibleImMember(senderPerson) || !(await isUserAllowedInOrgAllowlist(senderPerson, binding))) {
        return { ok: false, reason: 'sender_not_allowed' }
      }
      return { ok: true }
    }
    if (event.chatType === 'group' && (binding.target_kind === 'web_workspace' || binding.target_kind === 'computer_node') && binding.external_user_id === null) {
      return { ok: false, reason: 'group_allowlist_required' }
    }
    return { ok: true }
  }

  async function resolveCurrentRunForQueueRecovery(run: TaskRunRow): Promise<TaskRunRow> {
    let current = run
    for (let hops = 0; hops < 4 && current.status === 'handed_off'; hops += 1) {
      const nextId = current.handed_off_to_run_id
      if (nextId === undefined || nextId === null || nextId === '') break
      const child = await automationStore.getRun(nextId)
      if (child === undefined) break
      current = child
    }
    return current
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
    claimToken?: string
    queueItemId?: string
    storedAttachments?: readonly StoredInboundAttachment[]
  }): Promise<{
    runId: string | null
    cancelledByStop?: boolean
    resetNotice?: string
    wakingWorkspace?: boolean
    alreadyAcked?: boolean
    alreadyTerminalRun?: TaskRunRow
  }> {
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
    const existingBefore = input.queueItemId !== undefined
      ? await automationStore.findRunByImQueueItemId(input.queueItemId)
      : undefined
    let effectiveSessionId: string | undefined
    let resetNotice: string | undefined
    let currentSessionVersion = Number(input.session.session_version ?? 0)
    if (existingBefore === undefined && input.session.dsh_session_id !== null && input.session.dsh_session_id !== '') {
      if (targetDev !== null && input.session.device_id === targetDev) {
        const validCat = await db.get<{ dsh_session_id: string }>(
          'SELECT dsh_session_id FROM session_catalog WHERE tenant_id = $1 AND user_id = $2 AND device_id = $3 AND dsh_session_id = $4 AND deleted_at IS NULL',
          [tenantId, input.person.id, targetDev, input.session.dsh_session_id],
        )
        if (validCat !== undefined) {
          effectiveSessionId = input.session.dsh_session_id
        } else {
          const resetRes = await imStore.resetChatSessionDshSession(input.session.id, {
            ...(input.claimToken !== undefined ? { expectedActiveRunId: input.claimToken } : {}),
          })
          if (!resetRes.updated) return { runId: null }
          currentSessionVersion = resetRes.sessionVersion
          resetNotice = '原会话已删除，已自动为您开启新会话。'
        }
      } else {
        const resetRes = await imStore.resetChatSessionDshSession(input.session.id, {
          ...(input.claimToken !== undefined ? { expectedActiveRunId: input.claimToken } : {}),
          deviceId: targetDev,
        })
        if (!resetRes.updated) return { runId: null }
        currentSessionVersion = resetRes.sessionVersion
        resetNotice = '工作区设备已更新，已自动为您开启新会话。'
      }
    }

    const serializedReplyHandle = input.replyHandle !== undefined ? JSON.stringify(input.replyHandle) : null
    const onInsertedInTx = input.queueItemId !== undefined
      ? (tx: Db, runId: string) => bindQueuedInputAttachmentsToRun(tx, tenantId, input.queueItemId as string, runId).then(() => undefined)
      : (input.storedAttachments !== undefined && input.storedAttachments.length > 0
          ? (tx: Db, runId: string, now: number) => attachInputAttachmentsToRun(tx, tenantId, runId, input.storedAttachments as readonly StoredInboundAttachment[], now)
          : undefined)
    let run: TaskRunRow | undefined = existingBefore
    if (run === undefined) {
      const hasDev = targetDev !== null && targetDev !== ''
      if (hasDev || (ws !== undefined && deps.hasOrchestrator())) {
        run = await automationStore.createMemberRun({
          userId: input.person.id,
          triggeredBy: input.person.id,
          ...(hasDev ? { targetDeviceId: targetDev } : {}),
          ...(ws !== undefined ? { targetWorkspaceId: ws.id } : {}),
          ...(hasDev && effectiveSessionId !== undefined ? { dshSessionId: effectiveSessionId } : {}),
          prompt: input.prompt,
          triggerKind: 'im',
          imProvider: input.provider,
          imChatId: input.externalChatId,
          imAccountId: input.accountId,
          imThreadId: input.threadId,
          imSessionId: input.session.id,
          imSessionVersion: currentSessionVersion,
          ...(input.queueItemId !== undefined ? { imQueueItemId: input.queueItemId } : {}),
          imReplyHandleJson: serializedReplyHandle,
          ...(onInsertedInTx !== undefined ? { onInsertedInTx } : {}),
        })
      }
    }
    if (run === undefined) return { runId: null }
    if (existingBefore !== undefined && input.queueItemId !== undefined) {
      await bindQueuedInputAttachmentsToRun(db, tenantId, input.queueItemId, run.id)
    }

    const resolvedRun = await resolveCurrentRunForQueueRecovery(run)
    if (input.queueItemId !== undefined && !ACTIVE_RUN_STATUSES.has(resolvedRun.status)) {
      if (input.claimToken !== undefined) {
        await imStore.releaseSessionClaimAndAckQueue(input.session.id, input.claimToken, input.queueItemId, Date.now(), { forceAck: true })
      } else {
        await imStore.ackSessionQueueMessage(input.queueItemId)
      }
      return { runId: null, alreadyAcked: true, alreadyTerminalRun: resolvedRun }
    }

    let alreadyAcked = false
    if (input.claimToken !== undefined) {
      if (input.queueItemId !== undefined) {
        const bindStatus = await imStore.bindClaimedSessionRunAndAckQueue(
          input.session.id,
          input.claimToken,
          resolvedRun.id,
          input.queueItemId,
          {
            deviceId: targetDev,
            ...(input.replyHandle !== undefined ? { replyHandle: input.replyHandle } : {}),
          },
        )
        if (bindStatus === 'bound') {
          alreadyAcked = true
        } else if (bindStatus === 'taken_over') {
          return { runId: null, alreadyAcked: false }
        } else {
          if (existingBefore === undefined) {
            await automationStore.cancelRun(resolvedRun.id, input.person.id, 'cancelled_via_im', 'user').catch(() => undefined)
          }
          return { runId: null, cancelledByStop: true, alreadyAcked: true }
        }
      } else {
        const bound = await imStore.bindClaimedSessionRun(input.session.id, input.claimToken, resolvedRun.id, {
          deviceId: targetDev,
          ...(input.replyHandle !== undefined ? { replyHandle: input.replyHandle } : {}),
        })
        if (!bound) {
          if (existingBefore === undefined) {
            await automationStore.cancelRun(resolvedRun.id, input.person.id, 'cancelled_via_im', 'user').catch(() => undefined)
          }
          return { runId: null, cancelledByStop: true, alreadyAcked: false }
        }
      }
    } else {
      await imStore.updateChatSession(input.session.id, {
        deviceId: targetDev,
        activeRunId: resolvedRun.id,
        lastRunId: resolvedRun.id,
        ...(input.replyHandle !== undefined ? { replyHandle: input.replyHandle } : {}),
      })
    }

    let wakingWorkspace = false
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
      wakingWorkspace = true
      const runIdForWake = resolvedRun.id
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
    return {
      runId: resolvedRun.id,
      ...(alreadyAcked ? { alreadyAcked: true } : {}),
      ...(resetNotice !== undefined ? { resetNotice } : {}),
      ...(wakingWorkspace ? { wakingWorkspace: true } : {}),
    }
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
      const { previousUserId } = await imStore.upsertUserLink(provider, subject, targetUser.id, 'bind_code')
      await imStore.resetChatSessionForRoute({
        accountId,
        externalChatId: event.externalChatId,
        threadId: event.threadId,
        exceptUserId: targetUser.id,
      })
      await store.audit({
        actorType: 'user',
        actorId: targetUser.id,
        action: 'im_user_link.bound',
        target: targetUser.id,
        detail: { provider, accountId, ...(previousUserId !== null ? { replacedUserId: previousUserId } : {}) },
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
    const dedupKey = event.messageId !== '' ? `${event.accountId}:${event.messageId}` : ''
    let dedupClaimed = false
    let dedupClaimToken: string | undefined
    if (dedupKey !== '') {
      const claimed = await imStore.claimInboundDedup(provider, dedupKey)
      if (claimed.kind === 'duplicate') {
        if (event.transportMode === 'webhook') {
          throw new HttpError(409, 'im_webhook_replay', 'duplicate IM webhook event rejected')
        }
        return { ok: true, dispatched: false, ignored: true, reason: 'duplicate' }
      }
      if (claimed.kind === 'in_progress') {
        if (event.transportMode === 'webhook') {
          throw new HttpError(409, 'im_webhook_replay', 'duplicate IM webhook event rejected')
        }
        throw new HttpError(503, 'im_inbound_in_progress', 'duplicate inbound message is currently processing')
      }
      dedupClaimed = true
      dedupClaimToken = claimed.claimToken
    }
    try {
      const result = await handleInboundCore(event, provider)
      if (dedupClaimed) {
        await imStore.completeInboundDedup(provider, dedupKey, result, Date.now(), dedupClaimToken)
      }
      return result
    } catch (err) {
      if (dedupClaimed) {
        await imStore.releaseInboundDedup(provider, dedupKey, dedupClaimToken).catch(() => undefined)
      }
      throw err
    }
  }

  async function handleInboundCore(event: CanonicalInboundEvent, provider: ImProvider): Promise<ImDispatchResult> {
    if (event.externalChatId === '' || (event.text === '' && event.cardAction === undefined && (event.attachments?.length ?? 0) === 0)) {
      return { ok: true, dispatched: false, ignored: true }
    }

    const account = event.accountId !== '' ? await imStore.getAccountRow(event.accountId) : undefined
    if (event.accountId !== '' && (account === undefined || account.revoked_at !== null || Number(account.enabled) !== 1)) {
      return { ok: true, dispatched: false, ignored: true, reason: 'account_disabled' }
    }

    const cmd = event.text !== '' ? parseImCommand(event.text) : undefined
    const resolvedSender = await identityResolver.resolveSenderDetailed(event, account)
    const senderPerson = resolvedSender?.person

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
        if ((action === 'approve' || action === 'resume' || action === 'answer') && decided.runId !== null && decided.runId !== '') {
          const linkedRun = await automationStore.getRun(decided.runId)
          if (linkedRun !== undefined) {
            void imOutbound.notifyRunResumed(linkedRun).catch(() => undefined)
          }
        }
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
      const authz = await authorizeBindingSender(event, binding, senderPerson, 'webhook')
      if (!authz.ok) {
        await store.audit({
          actorType: 'system',
          action: 'im_webhook.rejected',
          target: binding.id,
          detail: { provider, reason: authz.reason },
        })
        return { ok: true, dispatched: false, reason: 'sender_not_allowed' }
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
        const trimmedAppend = event.text.trim()
        const wantsAppend = Number(binding.allow_prompt_override ?? 0) === 1 && trimmedAppend !== ''
        if (wantsAppend && trimmedAppend.length > MAX_IM_PROMPT_APPEND_CHARS) {
          void replyNotice(
            event,
            '附加说明超过长度限制',
            `IM 附加说明最多支持 ${String(MAX_IM_PROMPT_APPEND_CHARS)} 字符，请精简后重试。`,
          ).catch(() => undefined)
          return { ok: true, dispatched: false, reason: 'prompt_append_too_long' }
        }
        const run = await automationStore.enqueueRunForJob(job, 'im', binding.target_user_id, Date.now(), {
          imProvider: provider,
          imChatId: event.externalChatId,
          ...(wantsAppend ? { promptAppend: trimmedAppend, promptAppendHeader: 'IM 附加说明' } : {}),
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
      const groupAuthz = await authorizeBindingSender(event, binding, senderPerson, 'gateway_group')
      if (!groupAuthz.ok) {
        if (groupAuthz.reason === 'sender_unresolved') {
          await replyNotice(event, '无权触发任务', '请先在企业身份源完成同步或在工作台通过 /bind 绑定身份。')
          return { ok: true, dispatched: false, reason: 'sender_unresolved' }
        }
        await store.audit({
          actorType: 'system',
          action: 'im_gateway.rejected',
          target: binding.id,
          detail: { provider, accountId: event.accountId, reason: 'sender_not_allowed' },
        }).catch(() => undefined)
        await replyNotice(event, '无权触发任务', '您不在该群聊绑定的允许触发成员白名单内。')
        return { ok: true, dispatched: false, reason: 'sender_not_allowed' }
      }
      const verifiedSender = senderPerson as User

      if (binding.target_kind === 'service_job' && binding.target_job_id !== null) {
        const job = await automationStore.getJob(binding.target_job_id)
        if (job === undefined || job.enabled !== 1 || job.source_kind !== 'managed') {
          return { ok: true, dispatched: false, reason: 'job_disabled_or_missing' }
        }
        const jobOwner = await store.user(job.owner_user_id)
        if (jobOwner === undefined || jobOwner.status !== 'active') {
          return { ok: true, dispatched: false, reason: 'job_owner_inactive' }
        }
        const allowAppend = Number(binding.allow_prompt_override ?? 0) === 1
        const prepared = allowAppend
          ? await prepareAuthorizedInboundAttachments({ db, tenantId, artifactsDir: config.artifactsDir, provider, text: event.text, attachments: event.attachments })
          : { abort: false as const, stored: [], failed: [], effectiveText: event.text }
        if (prepared.abort) {
          await replyNotice(event, '图片接收失败', prepared.notice)
          return { ok: true, dispatched: false, reason: prepared.reason }
        }
        const cleanedText = prepared.effectiveText.replace(/^(?:@[^\s]+\s+)+/u, '').trim()
        const wantsAppend = allowAppend && cleanedText !== ''
        if (wantsAppend && cleanedText.length > MAX_IM_PROMPT_APPEND_CHARS) {
          await replyNotice(event, '附加说明超过长度限制', `群聊附加说明最多支持 ${String(MAX_IM_PROMPT_APPEND_CHARS)} 字符，请精简后重试。`)
          return { ok: true, dispatched: false, reason: 'prompt_append_too_long' }
        }
        const run = await automationStore.enqueueRunForJob(job, 'im', verifiedSender.id, Date.now(), {
          imProvider: provider, imChatId: event.externalChatId, imAccountId: event.accountId, imThreadId: event.threadId,
          imReplyHandleJson: event.replyHandle !== undefined ? JSON.stringify(event.replyHandle) : null,
          ...(wantsAppend ? { promptAppend: cleanedText, promptAppendHeader: 'IM 群聊附加上下文' } : {}),
          ...(prepared.stored.length > 0 ? { onInsertedInTx: (tx, runId, now) => attachInputAttachmentsToRun(tx, tenantId, runId, prepared.stored, now) } : {}),
        })
        await store.audit({
          actorType: 'user', actorId: verifiedSender.id, action: 'im_gateway.dispatched', target: binding.id,
          detail: { provider, accountId: event.accountId, externalChatId: event.externalChatId, targetKind: 'service_job', runId: run.id },
        }).catch(() => undefined)
        await replyAck(event, `已触发企业定时任务「${job.name}」，完成后将回推结果。`, undefined, `run:${run.id}`)
        return { ok: true, dispatched: true, runId: run.id }
      }

      if (binding.target_kind === 'computer_node' && binding.target_device_id !== null) {
        const targetPerson = await store.user(binding.target_user_id)
        if (!isEligibleImMember(targetPerson)) return { ok: true, dispatched: false, reason: 'target_user_inactive' }
        const devRow = await db.get<{ status: string }>('SELECT status FROM devices WHERE tenant_id = $1 AND id = $2', [tenantId, binding.target_device_id])
        if (devRow === undefined || devRow.status !== 'active') return { ok: true, dispatched: false, reason: 'target_device_inactive' }
        const prepared = await prepareAuthorizedInboundAttachments({ db, tenantId, artifactsDir: config.artifactsDir, provider, text: event.text, attachments: event.attachments })
        if (prepared.abort) {
          await replyNotice(event, '图片接收失败', prepared.notice)
          return { ok: true, dispatched: false, reason: prepared.reason }
        }
        const cleanedText = prepared.effectiveText.replace(/^(?:@[^\s]+\s+)+/u, '').trim()
        const run = await automationStore.createMemberRun({
          userId: binding.target_user_id, triggeredBy: verifiedSender.id, targetDeviceId: binding.target_device_id,
          prompt: cleanedText || prepared.effectiveText, triggerKind: 'im',
          imProvider: provider, imChatId: event.externalChatId, imAccountId: event.accountId, imThreadId: event.threadId,
          imReplyHandleJson: event.replyHandle !== undefined ? JSON.stringify(event.replyHandle) : null,
          ...(prepared.stored.length > 0 ? { onInsertedInTx: (tx, runId, now) => attachInputAttachmentsToRun(tx, tenantId, runId, prepared.stored, now) } : {}),
        })
        await store.audit({
          actorType: 'user', actorId: verifiedSender.id, action: 'im_gateway.dispatched', target: binding.id,
          detail: { provider, accountId: event.accountId, externalChatId: event.externalChatId, targetKind: 'computer_node', runId: run.id },
        }).catch(() => undefined)
        await replyAck(event, '任务已派发至受控电脑节点，完成后将回推结果。', undefined, `run:${run.id}`)
        return { ok: true, dispatched: true, runId: run.id }
      }
      await replyNotice(
        event,
        '群聊绑定目标不受支持',
        '长连接群聊仅支持绑定企业定时任务或电脑节点；个人云端工作区请通过与机器人私聊使用，并请管理员在控制台更新该群绑定。',
      )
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

    const senderSubject = (resolvedSender?.matchedSubject ?? '').trim()
    const session = await imStore.getOrCreateChatSession({
      accountId: event.accountId,
      provider,
      externalChatId: event.externalChatId,
      threadId: event.threadId,
      userId: senderPerson.id,
      ...(senderSubject !== '' ? { senderSubject } : {}),
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
    })

    // Flush any pending WeChat waiting_context deliveries before starting this turn so replayed results never stop the new turn's typing.
    if (event.replyHandle !== undefined) {
      const woken = await imStore.wakeWaitingContextForSession(session.id, event.replyHandle)
      if (woken > 0) {
        await imOutbound.flushSessionTextOnce(session.id, 10, 3_000).catch(() => undefined)
      }
    }

    // Handle built-in safe commands.
    if (cmd?.kind === 'new') {
      const resetRes = await imStore.resetChatSessionContext({
        sessionId: session.id,
        activeStatuses: ACTIVE_RUN_STATUSES,
      })
      if (!resetRes.ok) {
        await replyNotice(event, '当前仍有任务执行中', '请先发送 /stop 中止当前任务，再发送 /new 开启新会话。', session.id)
        return { ok: true, dispatched: false, reason: 'session_busy' }
      }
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
        await imStore.clearActiveRunIfMatches(session.id, session.active_run_id)
      }
      await replyNotice(event, '已中止当前任务', `在途运行：${cancelled ? '已发送取消指令' : '无'}\n已清空排队消息：${String(cleared)} 条`, session.id)
      return { ok: true, dispatched: false, reason: 'stopped' }
    }

    const prepared = await prepareAuthorizedInboundAttachments({ db, tenantId, artifactsDir: config.artifactsDir, provider, text: event.text, attachments: event.attachments })
    if (prepared.abort) {
      await replyNotice(event, '图片接收失败', prepared.notice, session.id)
      return { ok: true, dispatched: false, reason: prepared.reason }
    }
    const effectivePrompt = prepared.effectiveText
    // Atomically reserve active slot or enqueue message (with attachments) into FIFO session queue.
    const slot = await imStore.checkOrQueueSessionMessage({
      sessionId: session.id, activeStatuses: ACTIVE_RUN_STATUSES,
      messageId: event.messageId, prompt: effectivePrompt, userId: senderPerson.id,
      ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
      ...(prepared.stored.length > 0 ? { onQueuedInTx: (tx, queueItemId, now) => attachInputAttachmentsToQueueItem(tx, tenantId, queueItemId, prepared.stored, now) } : {}),
    })
    if (slot.kind === 'queue_full') {
      await replyNotice(event, '排队已满', '当前会话已有 10 条待执行消息，请等待执行完成或发送 /stop。', session.id)
      return { ok: true, dispatched: false, reason: 'queue_full' }
    }
    if (slot.kind === 'queued') {
      await replyNotice(event, '已加入任务队列', `当前任务执行中，已加入排队（第 ${String(slot.position)} 位）。`, session.id)
      return { ok: true, dispatched: false, queued: true, queuePosition: slot.position }
    }
    let result: { runId: string | null; cancelledByStop?: boolean; resetNotice?: string; wakingWorkspace?: boolean }
    try {
      result = await dispatchWorkspaceRun({
        person: senderPerson, session: slot.session, prompt: effectivePrompt,
        provider, accountId: event.accountId, externalChatId: event.externalChatId, threadId: event.threadId,
        claimToken: slot.claimToken,
        ...(prepared.stored.length > 0 ? { storedAttachments: prepared.stored } : {}),
        ...(event.replyHandle !== undefined ? { replyHandle: event.replyHandle } : {}),
      })
    } catch (dispatchErr) {
      await imStore.releaseSessionClaim(session.id, slot.claimToken).catch(() => undefined)
      throw dispatchErr
    }
    if (result.cancelledByStop === true) {
      return { ok: true, dispatched: false, reason: 'stopped' }
    }
    if (result.runId === null) {
      await imStore.releaseSessionClaim(session.id, slot.claimToken).catch(() => undefined)
      await replyNotice(event, '云端工作区不可用', '当前账号未开通云端工作区或编排服务未启用。', session.id)
      return { ok: true, dispatched: false, reason: 'cloud_execution_disabled' }
    }
    const streamKey = `run:${result.runId}`
    await replyAck(
      event,
      result.wakingWorkspace
        ? '已收到指令，正在唤醒云端工作区，就绪后将自动执行…'
        : '已收到指令，正在准备执行…',
      session.id,
      streamKey,
      ...(result.wakingWorkspace === true ? [{ notifyNonStreaming: true }] : []),
    )
    if (result.resetNotice !== undefined) {
      await replyNotice(event, '会话已重置', result.resetNotice, session.id)
    }
    return { ok: true, dispatched: true, runId: result.runId }
  }

  const MAX_QUEUE_DISPATCH_ATTEMPTS = 5

  async function verifyQueuedSessionAuthorization(
    session: ImChatSessionRow,
    msgUserId: string | null | undefined,
  ): Promise<{ ok: true; person: User } | { ok: false; reason: string; clearEntireSession: boolean }> {
    if (msgUserId !== undefined && msgUserId !== null && msgUserId !== session.user_id) {
      return { ok: false, reason: 'queue_user_mismatch', clearEntireSession: false }
    }
    const person = await store.user(session.user_id)
    if (!isEligibleImMember(person)) {
      return { ok: false, reason: 'member_ineligible', clearEntireSession: true }
    }
    const account = session.account_id !== '' ? await imStore.getAccountRow(session.account_id) : undefined
    if (session.account_id !== '') {
      if (account === undefined || account.revoked_at !== null || Number(account.enabled) !== 1) {
        return { ok: false, reason: 'account_disabled', clearEntireSession: true }
      }
      if (account.scope === 'user' && account.owner_user_id !== person.id) {
        return { ok: false, reason: 'account_owner_mismatch', clearEntireSession: true }
      }
    }
    const imPolicy = await deps.resolveImPolicy(person)
    if (account?.scope === 'user' && !imPolicy.personalWeixinEnabled) {
      return { ok: false, reason: 'personal_weixin_disabled', clearEntireSession: true }
    }
    if (account?.scope !== 'user' && !imPolicy.personalDmEnabled) {
      return { ok: false, reason: 'personal_dm_disabled', clearEntireSession: true }
    }
    if (account !== undefined && account.scope === 'tenant') {
      const subject = session.sender_subject?.trim() ?? ''
      if (subject !== '') {
        const subjectCheck = await identityResolver.verifyTenantSenderSubject(session.provider, subject, person.id)
        if (!subjectCheck.ok) {
          return { ok: false, reason: subjectCheck.reason, clearEntireSession: true }
        }
      } else {
        const stillLinked = await identityResolver.hasIdentityMatch(person.id, session.provider)
        if (!stillLinked) {
          return { ok: false, reason: 'identity_unlinked', clearEntireSession: true }
        }
      }
    }
    const wsPolicy = await deps.resolveWorkspacePolicy(person)
    if (!wsPolicy.cloudExecutionEnabled) {
      return { ok: false, reason: 'cloud_execution_disabled', clearEntireSession: true }
    }
    return { ok: true, person }
  }

  async function processClaimedQueueMessage(
    initialSession: ImChatSessionRow,
    initialClaimToken: string,
    initialMsg: import('./store.ts').ImSessionQueueRow,
  ): Promise<void> {
    let session = initialSession
    let claimToken = initialClaimToken
    let msg: import('./store.ts').ImSessionQueueRow | undefined = initialMsg

    for (let step = 0; step < 12 && msg !== undefined; step += 1) {
      const authCheck = await verifyQueuedSessionAuthorization(session, msg.user_id)
      if (!authCheck.ok) {
        if (authCheck.clearEntireSession) {
          await imStore.clearSessionQueue(session.id)
          await imStore.releaseSessionClaim(session.id, claimToken).catch(() => undefined)
          await store.audit({
            actorType: 'system',
            action: 'im_session_queue.cancelled',
            target: session.id,
            detail: { userId: session.user_id, reason: authCheck.reason },
          }).catch(() => undefined)
          return
        }
        await imStore.ackSessionQueueMessage(msg.id)
        await imStore.releaseSessionClaim(session.id, claimToken).catch(() => undefined)
        const nextClaim = await imStore.claimNextDueQueueForIdleSession(session.id, ACTIVE_RUN_STATUSES)
        if (nextClaim === undefined) return
        session = nextClaim.session
        claimToken = nextClaim.claimToken
        msg = nextClaim.nextMsg
        continue
      }

      const replyHandle = parseReplyHandle(msg.reply_handle_json) ?? parseReplyHandle(session.reply_handle_json)
      let queueItemCommitted = false
      try {
        const dispatched = await dispatchWorkspaceRun({
          person: authCheck.person,
          session,
          prompt: msg.prompt,
          provider: session.provider,
          accountId: session.account_id,
          externalChatId: session.external_chat_id,
          threadId: session.thread_id,
          claimToken,
          queueItemId: msg.id,
          ...(replyHandle !== undefined ? { replyHandle } : {}),
        })
        queueItemCommitted = dispatched.alreadyAcked === true
        if (dispatched.alreadyTerminalRun !== undefined) {
          const nextClaim = await imStore.claimNextDueQueueForIdleSession(session.id, ACTIVE_RUN_STATUSES)
          if (nextClaim === undefined) return
          session = nextClaim.session
          claimToken = nextClaim.claimToken
          msg = nextClaim.nextMsg
          continue
        }
        if (dispatched.cancelledByStop === true) {
          if (!queueItemCommitted) await imStore.ackSessionQueueMessage(msg.id)
          return
        }
        if (dispatched.runId === null) {
          await imStore.clearSessionQueue(session.id)
          await imStore.releaseSessionClaim(session.id, claimToken).catch(() => undefined)
          await store.audit({
            actorType: 'system',
            action: 'im_session_queue.cancelled',
            target: session.id,
            detail: { userId: session.user_id, reason: 'workspace_unavailable' },
          }).catch(() => undefined)
          return
        }
        if (!queueItemCommitted) {
          await imStore.ackSessionQueueMessage(msg.id)
        }
        return
      } catch (err) {
        if (queueItemCommitted) return
        const errMsg = err instanceof Error ? err.message : String(err)
        await imStore.releaseSessionClaim(session.id, claimToken).catch(() => undefined)
        const attempts = Number(msg.attempts ?? 1)
        if (attempts < MAX_QUEUE_DISPATCH_ATTEMPTS) {
          const backoffMs = Math.min(30_000, 2_000 * (2 ** Math.max(0, attempts - 1)))
          await imStore.requeueSessionQueueMessage(msg.id, Date.now() + backoffMs, errMsg)
          return
        }
        await imStore.ackSessionQueueMessage(msg.id)
        await imOutbound.enqueueAndTryDeliver({
          accountId: session.account_id,
          provider: session.provider,
          externalChatId: session.external_chat_id,
          threadId: session.thread_id,
          sessionId: session.id,
          ...(replyHandle !== undefined ? { replyHandle } : {}),
          envelope: {
            kind: 'notice',
            title: '排队指令派发失败',
            body: '一条排队消息在多次重试后仍无法启动执行，请稍后重新发送。',
          },
        }).catch(() => undefined)
        const nextClaim = await imStore.claimNextDueQueueForIdleSession(session.id, ACTIVE_RUN_STATUSES)
        if (nextClaim === undefined) return
        session = nextClaim.session
        claimToken = nextClaim.claimToken
        msg = nextClaim.nextMsg
      }
    }
    if (msg !== undefined) {
      await imStore.releaseSessionClaim(session.id, claimToken).catch(() => undefined)
      await imStore.requeueSessionQueueMessage(msg.id, Date.now() + 1_000, 'queue_drain_step_limit').catch(() => undefined)
    }
  }

  /**
   * Called from `onRunTerminal` for non-`handed_off` terminal runs.
   * Updates `im_chat_sessions` (`dsh_session_id` & `active_run_id`) and
   * claims the next FIFO message from `im_session_queue` without dropping it prior to dispatch.
   */
  async function onSessionRunTerminal(run: TaskRunRow): Promise<void> {
    if (run.status === 'handed_off') return
    const sessionId = run.im_session_id
    if (sessionId === undefined || sessionId === null || sessionId === '') return
    const resumeFailure = classifyUnrecoverableSessionResumeError(run)
    const completed = await imStore.completeSessionRunAndClaimNext({
      sessionId,
      runId: run.id,
      ...(run.im_session_version !== undefined && run.im_session_version !== null
        ? { expectedSessionVersion: Number(run.im_session_version) }
        : {}),
      ...(run.status === 'succeeded' && run.dsh_session_id !== null && run.dsh_session_id !== ''
        ? { dshSessionId: run.dsh_session_id, deviceId: run.device_id }
        : {}),
      ...(resumeFailure !== undefined
        ? { clearDshSessionId: true, expectedDshSessionId: run.dsh_session_id }
        : {}),
    })
    if (resumeFailure !== undefined && completed !== undefined && completed.dshSessionCleared === true) {
      await store.audit({
        actorType: 'system',
        action: 'im_session.auto_reset',
        target: sessionId,
        detail: {
          runId: run.id,
          reason: resumeFailure,
          previousDshSessionId: run.dsh_session_id,
        },
      }).catch(() => undefined)
    }
    if (completed === undefined || completed.nextMsg === undefined || completed.claimToken === undefined) return
    await processClaimedQueueMessage(completed.session, completed.claimToken, completed.nextMsg)
  }

  /** Sweeps due/stale `im_session_queue` entries on idle sessions so transient dispatch errors self-heal. */
  async function drainIdleSessionQueues(limit = 20, now = Date.now()): Promise<number> {
    const target = Math.max(1, Math.min(100, limit))
    const MAX_SCAN_PAGES = 5
    let processed = 0
    let cursor: { createdAt: number; sessionId: string } | undefined
    for (let page = 0; page < MAX_SCAN_PAGES && processed < target; page += 1) {
      const batchLimit = target - processed
      const candidates = await imStore.listIdleSessionsWithDueQueue({
        limit: batchLimit,
        now,
        activeStatuses: ACTIVE_RUN_STATUSES,
        ...(cursor !== undefined ? { cursor } : {}),
      })
      if (candidates.length === 0) break
      for (const candidate of candidates) {
        const claimed = await imStore.claimNextDueQueueForIdleSession(candidate.sessionId, ACTIVE_RUN_STATUSES, now)
        if (claimed === undefined) continue
        processed += 1
        await processClaimedQueueMessage(claimed.session, claimed.claimToken, claimed.nextMsg)
        if (processed >= target) break
      }
      if (candidates.length < batchLimit) break
      const last = candidates[candidates.length - 1]
      if (last === undefined) break
      cursor = { createdAt: last.headCreatedAt, sessionId: last.sessionId }
    }
    return processed
  }

  return {
    handleInbound,
    onSessionRunTerminal,
    drainIdleSessionQueues,
  }
}

export type ImDispatch = ReturnType<typeof createImDispatch>
