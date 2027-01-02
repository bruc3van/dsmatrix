/**
 * Pure formatting helpers for IM outbound terminal run results and approval prompts.
 * Keeps conversational IM output concise while preserving actionable troubleshooting details on errors.
 * @module @dsmatrix/server/im/outbound-format
 */

import {
  isInteractiveUserQuestionPayload,
  type ApprovalRequestRecord,
  type EffectiveImPolicy,
  type ImProvider,
} from '@dsmatrix/protocol'
import {
  sanitizeImReplyText,
  truncateMarkdownSafely,
  type ApprovalActionName,
  type SemanticOutboundEnvelope,
} from '@dsmatrix/im-adapters'
import type { TaskRunRow } from '../automation-store.ts'
import { formatApprovalBodyForImWithMeta } from './question-reply.ts'

const MAX_REPLY_SUMMARY_CHARS = 3_600

function formatTruncatedReplyText(reply: string, forceTruncated = false): { readonly text: string; readonly truncated: boolean } {
  const res = truncateMarkdownSafely(reply, MAX_REPLY_SUMMARY_CHARS)
  if (!res.truncated && !forceTruncated) return { text: res.text, truncated: false }
  const sep = res.closedFence ? '\n' : ''
  return {
    text: `${res.text}${sep}…\n（内容已截断，完整结果请点击下方链接查看）`,
    truncated: true,
  }
}

function resolveApprovalActionUrl(input: {
  readonly created: ApprovalRequestRecord
  readonly isInteractiveQuestion: boolean
  readonly truncated: boolean
  readonly isServiceJobRun: boolean
  readonly publicBase: string
  readonly defaultPortalUrl: string
}): string {
  const { created, isInteractiveQuestion, truncated, isServiceJobRun, publicBase, defaultPortalUrl } = input
  // Always use authenticated noVNC path for takeover; omit irrelevant portal links on inline IM questions/approvals.
  if (created.vncPath !== null && created.vncPath !== undefined && created.vncPath !== '') {
    return `${publicBase}${created.vncPath}`
  }
  if (isInteractiveQuestion) {
    return truncated ? defaultPortalUrl : ''
  }
  if (created.screenshotSha256 !== null || truncated || isServiceJobRun) {
    return defaultPortalUrl
  }
  return ''
}

export function buildRunTerminalEnvelope(input: {
  readonly run: TaskRunRow
  readonly title: string
  readonly statusLabel: string
  readonly durationSec: number | undefined
  readonly isFailure: boolean
  readonly isAdminTarget: boolean
  readonly imPolicy: EffectiveImPolicy
  readonly publicBase: string
  readonly readableError: string
  readonly artifactCount: number
  readonly eligibleAttachmentCount: number
  readonly targetAccountId: string
  readonly targetProvider: ImProvider
  readonly streamKey: string
  readonly replyPreTruncated?: boolean
}): Extract<SemanticOutboundEnvelope, { kind: 'run_result' }> {
  const { run, title, statusLabel, durationSec, isFailure, isAdminTarget, imPolicy, publicBase, readableError, artifactCount, eligibleAttachmentCount, targetAccountId, targetProvider, streamKey, replyPreTruncated } = input
  const lines: string[] = []
  const trimmedReply = typeof run.final_reply_text === 'string'
    ? sanitizeImReplyText(run.final_reply_text)
    : ''
  const canIncludeReply = run.status === 'succeeded'
    && imPolicy.replyBodyMode === 'summary'
    && trimmedReply !== ''
  const replyOut = canIncludeReply ? formatTruncatedReplyText(trimmedReply, replyPreTruncated === true) : undefined
  const isReplyTruncated = replyOut?.truncated === true
  const canDeliverAttachments = run.status === 'succeeded'
    && imPolicy.replyBodyMode === 'summary'
    && (targetAccountId !== '' || targetProvider === 'feishu')
  const deliveredAttachmentCount = canDeliverAttachments ? eligibleAttachmentCount : 0
  const hasUndeliveredArtifacts = artifactCount > deliveredAttachmentCount
  const isDirectConversationalReply = run.status === 'succeeded'
    && run.job_id === null
    && canIncludeReply
  const isDirectAttachmentOnlyReply = run.status === 'succeeded'
    && run.job_id === null
    && imPolicy.replyBodyMode === 'summary'
    && trimmedReply === ''
    && deliveredAttachmentCount > 0
  const actionUrl = (isAdminTarget && run.job_id !== null)
    ? `${publicBase}/console/#/runs/${encodeURIComponent(run.id)}`
    : `${publicBase}/app/`
  let envelopeTitle = title
  let envelopeActionUrl = actionUrl

  if (isDirectConversationalReply && replyOut !== undefined) {
    lines.push(replyOut.text)
    if (hasUndeliveredArtifacts) {
      lines.push('')
      lines.push(`输出文件：${String(artifactCount)} 个`)
    }
    envelopeTitle = ''
    envelopeActionUrl = (isReplyTruncated || hasUndeliveredArtifacts) ? actionUrl : ''
  } else if (isDirectAttachmentOnlyReply) {
    lines.push('已生成文件，请查收。')
    if (hasUndeliveredArtifacts) {
      lines.push('')
      lines.push(`输出文件：${String(artifactCount)} 个`)
    }
    envelopeTitle = ''
    envelopeActionUrl = hasUndeliveredArtifacts ? actionUrl : ''
  } else {
    if (replyOut !== undefined) {
      lines.push(replyOut.text)
      lines.push('')
    }
    lines.push(`状态：${statusLabel}`)
    if (durationSec !== undefined && durationSec > 0 && !(isFailure && run.job_id === null)) {
      lines.push(`耗时：${String(durationSec)} 秒`)
    }
    if (artifactCount > 0) lines.push(`输出文件：${String(artifactCount)} 个`)
    if (readableError !== '') lines.push(`说明：${readableError}`)
  }

  return {
    kind: 'run_result',
    title: envelopeTitle,
    body: lines.join('\n'),
    actionUrl: envelopeActionUrl,
    status: run.status,
    streamKey,
  }
}

export function buildApprovalOutboundEnvelope(input: {
  readonly created: ApprovalRequestRecord
  readonly kind: 'approval' | 'takeover'
  readonly shortCode: string
  readonly defaultTitle: string
  readonly allowedActions: readonly ApprovalActionName[]
  readonly publicBase: string
  readonly isAdminTarget: boolean
  readonly isServiceJobRun: boolean
  readonly directReplySupported: boolean
}): Extract<SemanticOutboundEnvelope, { kind: 'approval' | 'takeover' }> {
  const { created, kind, shortCode, defaultTitle, allowedActions, publicBase, isAdminTarget, isServiceJobRun, directReplySupported } = input
  // Align strictly with inbound P2P direct-reply eligibility (`findPendingInteractiveUserQuestionForRun`).
  const isInteractiveQuestion = created.kind === 'user_question' && isInteractiveUserQuestionPayload(created.payload)
  const isDelegatedApproval = created.approverUserId !== null && created.approverUserId !== created.userId
  const defaultPortalUrl = (isAdminTarget && (isServiceJobRun || isDelegatedApproval))
    ? `${publicBase}/console/#/approvals`
    : `${publicBase}/app/`
  const { body, truncated } = formatApprovalBodyForImWithMeta(created, { directReplySupported })
  const hideShortCodeHints = isInteractiveQuestion && directReplySupported
  const targetActionUrl = resolveApprovalActionUrl({
    created,
    isInteractiveQuestion,
    truncated,
    isServiceJobRun,
    publicBase,
    defaultPortalUrl,
  })
  // Keep non-empty `title` for rolling-upgrade compatibility with older `im-gateway` instances;
  // current adapters suppress the ticket header when `hideShortCodeHints === true`.
  return {
    kind,
    approvalId: created.id,
    shortCode,
    title: defaultTitle,
    body,
    actionUrl: targetActionUrl,
    allowedActions,
    ...(hideShortCodeHints ? { hideShortCodeHints: true } : {}),
  }
}
