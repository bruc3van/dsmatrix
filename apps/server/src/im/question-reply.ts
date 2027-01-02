/**
 * Structured rendering, text-reply parsing, and pending interactive question lookup
 * for IM channels (WeChat, WeCom, Feishu, DingTalk, and legacy webhooks).
 * Portable across SQLite and PostgreSQL.
 * @module @dsmatrix/server/im/question-reply
 */

import { timingSafeEqual } from 'node:crypto'
import {
  isApprovalIntentPayload,
  isInteractiveUserQuestionPayload,
  MAX_QUESTION_REPLY_CHARS,
  parsePayloadQuestions,
  parseQuestionTextReplyToAnswers,
  type ApprovalRequestRecord,
  type DecideApprovalRequestInput,
  type ImProvider,
  type SerializedUserQuestionRecord,
} from '@dsmatrix/protocol'
import { truncateMarkdownSafely, type CanonicalInboundEvent, type ParsedImCommand } from '@dsmatrix/im-adapters'
import type { ApprovalActor, ApprovalStore } from '../approval-store.ts'
import type { AutomationStore, TaskRunRow } from '../automation-store.ts'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import type { Store, User } from '../store.ts'
import { isEligibleImMember } from './identity.ts'
import { ACTIVE_IM_RUN_STATUSES, type ImStore } from './store.ts'

export { isApprovalIntentPayload, isInteractiveUserQuestionPayload }

export interface PendingInteractiveUserQuestion {
  readonly id: string
  readonly shortCode: string | null
  readonly runId: string
  readonly payload: Record<string, unknown>
}

const MAX_IM_APPROVAL_BODY_CHARS = 3_200
const MAX_HANDOFF_CHAIN_HOPS = 16

export function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  if (raw === null || raw === undefined || raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_malformedPayload) {
    // Malformed payload JSON falls back to empty record.
    return {}
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {}
}

export function parseApprovalPayloadQuestions(
  payload: Record<string, unknown> | null | undefined,
): SerializedUserQuestionRecord[] {
  return parsePayloadQuestions(payload)
}

function buildQuestionReplyGuidance(
  total: number,
  firstMulti: boolean,
  directReplySupported: boolean,
): string {
  if (!directReplySupported) {
    return '请使用下方 /answer 指令回复（多题可用换行或「1. 答案 2. 答案」格式，跳过某题可写“跳过”）。'
  }
  if (total === 1) {
    const multiHint = firstMulti ? ' 或 1, 3' : ''
    return `直接回复序号（如 1${multiHint}）或输入你的答案即可继续；回复“跳过”可跳过此题。`
  }
  return '直接回复本消息即可作答（可按行或按「1. 答案」顺序回复，也可一段话回答全部问题；跳过某题可写“跳过”）。'
}

function truncatePlainApprovalText(raw: string): { readonly body: string; readonly truncated: boolean } {
  const res = truncateMarkdownSafely(raw, MAX_IM_APPROVAL_BODY_CHARS - 20)
  if (!res.truncated) return { body: res.text, truncated: false }
  const sep = res.closedFence ? '\n' : ''
  return { body: `${res.text}${sep}…（详情见工作台）`, truncated: true }
}

function truncateImBodyWithGuidance(contentBody: string, guidance: string): { readonly body: string; readonly truncated: boolean } {
  if (contentBody.length + 2 + guidance.length <= MAX_IM_APPROVAL_BODY_CHARS) {
    const balanced = truncateMarkdownSafely(contentBody, MAX_IM_APPROVAL_BODY_CHARS)
    return { body: `${balanced.text}\n\n${guidance}`, truncated: false }
  }
  const suffix = `\n\n…（内容较长已节选，完整详情请在企业工作台查看）\n\n${guidance}`
  const budget = Math.max(200, MAX_IM_APPROVAL_BODY_CHARS - suffix.length)
  const clipped = truncateMarkdownSafely(contentBody, budget)
  return { body: `${clipped.text}${suffix}`, truncated: true }
}

export function formatApprovalBodyForImWithMeta(
  created: Pick<ApprovalRequestRecord, 'kind' | 'reason' | 'payload'>,
  opts: { readonly directReplySupported?: boolean } = {},
): { readonly body: string; readonly truncated: boolean } {
  if (created.kind !== 'user_question') {
    return truncatePlainApprovalText(created.reason)
  }
  const questions = parseApprovalPayloadQuestions(created.payload)
  if (questions.length === 0) return truncatePlainApprovalText(created.reason)

  if (isApprovalIntentPayload(created.payload)) {
    const first = questions[0]
    const raw = first?.detail !== undefined ? `${created.reason}\n${first.detail}` : created.reason
    return truncatePlainApprovalText(raw)
  }

  const total = questions.length
  const blocks: string[] = []
  for (let i = 0; i < total; i += 1) {
    const q = questions[i]
    if (q === undefined) continue
    const lines: string[] = []
    const prefix = total > 1 ? `${String(i + 1)}/${String(total)} ` : ''
    const headerTag = q.header !== undefined ? `【${q.header}】` : ''
    const multiTag = q.multiSelect === true ? '（可多选）' : ''
    lines.push(`${prefix}${headerTag}${q.question}${multiTag}`)
    if (q.detail !== undefined) lines.push(q.detail)
    const options = q.options ?? []
    for (let j = 0; j < options.length; j += 1) {
      const opt = options[j]
      if (opt === undefined) continue
      lines.push(opt.description !== undefined
        ? `${String(j + 1)}. ${opt.label} — ${opt.description}`
        : `${String(j + 1)}. ${opt.label}`)
    }
    blocks.push(lines.join('\n'))
  }

  const firstMulti = total === 1 && questions[0]?.multiSelect === true
  const guidance = buildQuestionReplyGuidance(total, firstMulti, opts.directReplySupported === true)
  const contentBody = blocks.join('\n\n')
  return truncateImBodyWithGuidance(contentBody, guidance)
}

export function formatApprovalBodyForIm(
  created: Pick<ApprovalRequestRecord, 'kind' | 'reason' | 'payload'>,
  opts: { readonly directReplySupported?: boolean } = {},
): string {
  return formatApprovalBodyForImWithMeta(created, opts).body
}

export function parseImTextReplyToQuestionAnswers(
  payload: Record<string, unknown> | null | undefined,
  rawText: string,
): DecideApprovalRequestInput['answers'] {
  if (!isInteractiveUserQuestionPayload(payload)) return undefined
  const questions = parseApprovalPayloadQuestions(payload)
  if (questions.length === 0) return undefined
  return parseQuestionTextReplyToAnswers(questions, rawText)
}

export async function findPendingInteractiveUserQuestionForRun(
  db: Db,
  tenantId: string,
  activeRunId: string,
  now = Date.now(),
): Promise<PendingInteractiveUserQuestion | undefined> {
  let runId = activeRunId.trim()
  if (runId === '') return undefined
  const visited = new Set<string>([runId])
  let finalRun: { status: string; cancelled: number | null; handed_off_to_run_id: string | null } | undefined

  for (let hop = 0; hop < MAX_HANDOFF_CHAIN_HOPS; hop += 1) {
    const runRow = await db.get<{ status: string; cancelled: number | null; handed_off_to_run_id: string | null }>(
      'SELECT status, cancelled, handed_off_to_run_id FROM task_runs WHERE tenant_id = $1 AND id = $2',
      [tenantId, runId],
    )
    finalRun = runRow
    if (runRow === undefined || runRow.status !== 'handed_off') break
    const nextId = runRow.handed_off_to_run_id?.trim() ?? ''
    if (nextId === '' || visited.has(nextId)) break
    visited.add(nextId)
    runId = nextId
  }

  if (finalRun === undefined || Number(finalRun.cancelled ?? 0) !== 0 || !ACTIVE_IM_RUN_STATUSES.has(finalRun.status)) {
    return undefined
  }

  const rows = await db.all<{
    id: string
    short_code: string | null
    run_id: string | null
    kind: string
    payload_json: string
    created_at: number
  }>(
    `SELECT id, short_code, run_id, kind, payload_json, created_at
     FROM approval_requests
     WHERE tenant_id = $1 AND run_id = $2 AND status = 'pending' AND expires_at > $3
     ORDER BY created_at ASC, id ASC
     LIMIT 50`,
    [tenantId, runId, now],
  )
  if (rows.length === 0) return undefined

  // Fail-closed: if any non-interactive approval (tool/takeover/CUA approval) is pending on this run,
  // block plain-text P2P direct answering so users cannot accidentally reply to an older question.
  const interactiveRows: Array<{ row: (typeof rows)[number]; payload: Record<string, unknown> }> = []
  for (const row of rows) {
    const payload = parseJsonObjectSafe(row.payload_json)
    if (row.kind !== 'user_question' || isApprovalIntentPayload(payload)) {
      return undefined
    }
    if (isInteractiveUserQuestionPayload(payload)) {
      interactiveRows.push({ row, payload })
    }
  }
  if (interactiveRows.length === 0) return undefined
  // Pick the oldest pending interactive question deterministically (rows are ordered ASC).
  const oldest = interactiveRows[0]
  if (oldest === undefined) return undefined
  return {
    id: oldest.row.id,
    shortCode: oldest.row.short_code ?? null,
    runId: oldest.row.run_id ?? runId,
    payload: oldest.payload,
  }
}

export function formatApprovalDecisionReplyText(
  kind: ApprovalRequestRecord['kind'],
  status: ApprovalRequestRecord['status'],
): string {
  if (status === 'answered') return '已将您的回复提交给当前任务，正在继续执行…'
  if (status === 'approved') {
    return kind === 'desktop_takeover'
      ? '已恢复任务执行…'
      : '已批准请求，任务正在继续执行…'
  }
  if (status === 'denied') return '已拒绝该请求。'
  if (status === 'cancelled') return '已取消该请求。'
  if (status === 'expired') return '该请求已过期。'
  return '请求状态已更新。'
}

export function formatApprovalErrorForIm(code: string): string {
  switch (code) {
    case 'approval_already_decided': return '该请求已处理，无需重复操作。'
    case 'approval_expired': return '该请求已过期。'
    case 'approval_not_found': return '未找到对应的待处理请求。'
    case 'forbidden':
    case 'approver_unauthorized':
    case 'auditor_readonly': return '您无权操作该请求。'
    case 'invalid_decision_action':
    case 'invalid_action':
    case 'invalid_approval_action':
    case 'approval_action_not_allowed': return '该请求不支持此操作。'
    case 'decision_too_large': return '回复内容过长，请精简后重试。'
    case 'invalid_answers': return '回复格式未能识别，请重新输入。'
    default: return '操作未能生效，请稍后重试。'
  }
}

export async function resolveAnswerPayloadForDecision(
  approvalStore: Pick<ApprovalStore, 'getApproval'>,
  approvalId: string,
  cachedPayloadJson?: string | null,
): Promise<Record<string, unknown> | undefined> {
  if (cachedPayloadJson !== undefined && cachedPayloadJson !== null && cachedPayloadJson.trim() !== '') {
    const parsed = parseJsonObjectSafe(cachedPayloadJson)
    return isInteractiveUserQuestionPayload(parsed) ? parsed : undefined
  }
  const existing = await approvalStore.getApproval(approvalId)
  if (existing === undefined || existing.kind !== 'user_question') return undefined
  return isInteractiveUserQuestionPayload(existing.payload) ? existing.payload : undefined
}

export async function tryAnswerPendingP2pQuestion(input: {
  readonly db: Db
  readonly tenantId: string
  readonly store: Pick<Store, 'audit'>
  readonly approvalStore: Pick<ApprovalStore, 'decideApproval'>
  readonly automationStore: Pick<AutomationStore, 'getRun'>
  readonly notifyRunResumed: (run: TaskRunRow, stepLabel?: string) => Promise<void>
  readonly resolvePersonApprovalActor: (person: User) => Promise<ApprovalActor>
  readonly replyNotice: (event: CanonicalInboundEvent, title: string, body: string, sessionId?: string | null) => Promise<boolean>
  readonly event: CanonicalInboundEvent
  readonly provider: ImProvider
  readonly senderPerson: User
  readonly sessionId: string
  readonly activeRunId: string
}): Promise<{ ok: true; dispatched: false; approvalId?: string; status?: string; reason?: string } | undefined> {
  const pendingQ = await findPendingInteractiveUserQuestionForRun(input.db, input.tenantId, input.activeRunId)
  if (pendingQ === undefined) return undefined
  const boundedText = input.event.text.trim().slice(0, MAX_QUESTION_REPLY_CHARS)
  const actor = await input.resolvePersonApprovalActor(input.senderPerson)
  const answers = parseImTextReplyToQuestionAnswers(pendingQ.payload, boundedText)
  let decided: ApprovalRequestRecord
  try {
    decided = await input.approvalStore.decideApproval(pendingQ.id, actor, {
      action: 'answer',
      note: boundedText.slice(0, 1000),
      ...(answers !== undefined ? { answers } : {}),
    })
  } catch (err) {
    if (err instanceof HttpError) {
      // If the question expired in the race window, let the user's message continue to normal IM dispatch.
      if (err.code === 'approval_expired') return undefined
      const msg = err.code === 'approval_already_decided'
        ? '当前询问已处理或已过期；如仍需继续，请重新发送消息。'
        : formatApprovalErrorForIm(err.code)
      await input.replyNotice(input.event, '提问已结束', msg, input.sessionId)
      return { ok: true, dispatched: false, reason: err.code }
    }
    throw err
  }
  await input.store.audit({
    actorType: 'user',
    actorId: input.senderPerson.id,
    action: 'approval.decided_via_im',
    target: decided.id,
    detail: { provider: input.provider, accountId: input.event.accountId, action: 'answer', status: decided.status, directReply: true },
  })
  await input.replyNotice(input.event, '已收到回复', formatApprovalDecisionReplyText('user_question', decided.status), input.sessionId)
  if (decided.runId !== null && decided.runId !== '') {
    const linkedRun = await input.automationStore.getRun(decided.runId)
    if (linkedRun !== undefined) {
      await input.notifyRunResumed(linkedRun, '• 已收到回复，继续执行中…').catch(() => undefined)
    }
  }
  return { ok: true, dispatched: false, approvalId: decided.id, status: decided.status }
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb)
}

export async function handleImApprovalAction(input: {
  readonly db: Db
  readonly tenantId: string
  readonly store: Pick<Store, 'user' | 'audit'>
  readonly imStore: Pick<ImStore, 'resolveBinding' | 'getOrCreateChatSession' | 'wakeWaitingContextForSession'>
  readonly approvalStore: Pick<ApprovalStore, 'findPendingApprovalByShortCode' | 'getApproval' | 'decideApproval'>
  readonly automationStore: Pick<AutomationStore, 'getRun'>
  readonly notifyRunResumed: (run: TaskRunRow, stepLabel?: string) => Promise<void>
  readonly flushSessionTextOnce: (sessionId: string, maxItems?: number, budgetMs?: number) => Promise<number | void>
  readonly resolveImPolicy: (person: User) => Promise<{ readonly personalDmEnabled: boolean; readonly personalWeixinEnabled: boolean }>
  readonly resolvePersonApprovalActor: (person: User) => Promise<ApprovalActor>
  readonly replyNotice: (event: CanonicalInboundEvent, title: string, body: string, sessionId?: string | null) => Promise<boolean>
  readonly event: CanonicalInboundEvent
  readonly provider: ImProvider
  readonly cmd: Extract<ParsedImCommand, { kind: 'approval' }> | undefined
  readonly senderPerson: User | undefined
  readonly matchedSubject: string | undefined
  readonly accountScope?: 'tenant' | 'user'
}): Promise<{ ok: true; dispatched: false; approvalId?: string; status?: string; reason?: string }> {
  const { event, provider, cmd } = input
  const action = event.cardAction?.action ?? cmd?.action
  const note = event.cardAction?.note ?? cmd?.note

  // 1. Authenticate approver BEFORE looking up short codes to prevent unauthenticated short-code enumeration.
  let approverPerson = input.senderPerson
  if (approverPerson === undefined && event.transportMode === 'webhook') {
    const legacyBinding = await input.imStore.resolveBinding(provider, event.externalChatId, '')
    if (legacyBinding !== undefined) {
      const targetPerson = await input.store.user(legacyBinding.target_user_id)
      if (
        isEligibleImMember(targetPerson)
        && legacyBinding.external_user_id !== null
        && event.sender.externalUserId !== ''
        && timingSafeEqualUtf8(event.sender.externalUserId, legacyBinding.external_user_id)
      ) {
        approverPerson = targetPerson
      }
    }
  }
  if (approverPerson === undefined || !isEligibleImMember(approverPerson)) {
    if (event.transportMode === 'webhook') {
      throw new HttpError(403, 'forbidden', 'approval card callback requires a verified active human approver')
    }
    await input.replyNotice(event, '无权操作审批', '未能验证您的企业成员身份或当前角色禁止执行审批操作。')
    return { ok: true, dispatched: false, reason: 'approver_unauthorized' }
  }
  if (event.transportMode === 'gateway' && input.accountScope === 'user') {
    const userPolicy = await input.resolveImPolicy(approverPerson)
    if (!userPolicy.personalWeixinEnabled) {
      await input.replyNotice(event, '个人微信通道未开放', '管理员尚未向您所在场景包开放个人微信调度权限。')
      return { ok: true, dispatched: false, reason: 'personal_weixin_disabled' }
    }
  }

  let approvalId = event.cardAction?.approvalId ?? ''
  let pendingPayloadJson: string | null | undefined
  if (approvalId === '' && cmd !== undefined) {
    const pendingRow = await input.approvalStore.findPendingApprovalByShortCode(cmd.shortCode)
    if (pendingRow === undefined) {
      await input.replyNotice(event, '审批短码无效', `未找到待处理的审批请求（${cmd.shortCode}）。`)
      return { ok: true, dispatched: false, reason: 'approval_not_found' }
    }
    approvalId = pendingRow.id
    pendingPayloadJson = pendingRow.payload_json
  }
  if (action === undefined || approvalId === '') {
    return { ok: true, dispatched: false, reason: 'invalid_approval_action' }
  }

  const actor = await input.resolvePersonApprovalActor(approverPerson)
  const boundedNote = typeof note === 'string' ? note.trim().slice(0, MAX_QUESTION_REPLY_CHARS) : undefined
  const answerPayload = action === 'answer' && boundedNote !== undefined
    ? await resolveAnswerPayloadForDecision(input.approvalStore, approvalId, pendingPayloadJson)
    : undefined
  const answers = answerPayload !== undefined && boundedNote !== undefined
    ? parseImTextReplyToQuestionAnswers(answerPayload, boundedNote)
    : undefined

  let decided: ApprovalRequestRecord
  try {
    decided = await input.approvalStore.decideApproval(approvalId, actor, {
      action,
      ...(boundedNote !== undefined ? { note: boundedNote.slice(0, 1000) } : {}),
      ...(answers !== undefined ? { answers } : {}),
    })
  } catch (err) {
    if (event.transportMode === 'gateway' && err instanceof HttpError) {
      await input.replyNotice(event, '审批操作未生效', formatApprovalErrorForIm(err.code))
      return { ok: true, dispatched: false, reason: err.code }
    }
    throw err
  }

  await input.store.audit({
    actorType: 'user',
    actorId: approverPerson.id,
    action: 'approval.decided_via_im',
    target: decided.id,
    detail: { provider, accountId: event.accountId, action, status: decided.status },
  })

  if (event.transportMode === 'gateway') {
    let p2pSessionId: string | undefined
    if (event.chatType === 'p2p' && event.accountId !== '' && event.replyHandle !== undefined) {
      const existingSess = await input.db.get<{ id: string }>(
        'SELECT id FROM im_chat_sessions WHERE tenant_id = $1 AND account_id = $2 AND external_chat_id = $3 AND thread_id = $4',
        [input.tenantId, event.accountId, event.externalChatId, event.threadId || ''],
      )
      const imPolicy = existingSess === undefined ? await input.resolveImPolicy(approverPerson) : undefined
      const allowCreateSession = existingSess !== undefined
        || (provider === 'weixin' ? imPolicy?.personalWeixinEnabled === true : imPolicy?.personalDmEnabled === true)
      if (allowCreateSession) {
        const senderSubject = (input.matchedSubject ?? '').trim()
        const sess = await input.imStore.getOrCreateChatSession({
          accountId: event.accountId,
          provider,
          externalChatId: event.externalChatId,
          threadId: event.threadId,
          userId: approverPerson.id,
          ...(senderSubject !== '' ? { senderSubject } : {}),
          replyHandle: event.replyHandle,
        })
        p2pSessionId = sess.id
        const woken = await input.imStore.wakeWaitingContextForSession(sess.id, event.replyHandle).catch(() => 0)
        if (woken > 0) {
          // Flush woken messages before sending decision notice and restarting typing to preserve order & typing state.
          await input.flushSessionTextOnce(sess.id, 10, 3_000).catch(() => undefined)
        }
      }
    }

    const replyTitle = decided.kind === 'user_question' && action === 'answer' ? '已收到回复' : '审批已处理'
    await input.replyNotice(event, replyTitle, formatApprovalDecisionReplyText(decided.kind, decided.status), p2pSessionId)
    if ((action === 'approve' || action === 'resume' || action === 'answer') && decided.runId !== null && decided.runId !== '') {
      const linkedRun = await input.automationStore.getRun(decided.runId)
      if (linkedRun !== undefined) {
        await input.notifyRunResumed(linkedRun, action === 'answer' ? '• 已收到回复，继续执行中…' : undefined).catch(() => undefined)
      }
    }
  }
  return { ok: true, dispatched: false, approvalId: decided.id, status: decided.status }
}
