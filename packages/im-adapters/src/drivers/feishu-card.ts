/**
 * Feishu / Lark interactive card builder with Card 1.0 Markdown normalization.
 * @module @dsmatrix/im-adapters/drivers/feishu-card
 */

import { formatApprovalShortCodeHints, formatMarkdownForFeishu } from '../markdown.ts'
import { assertNever, type ApprovalActionName, type SemanticOutboundEnvelope } from '../types.ts'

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

function actionButtonType(action: ApprovalActionName): 'primary' | 'danger' | 'default' {
  if (action === 'approve' || action === 'resume') return 'primary'
  if (action === 'deny' || action === 'cancel') return 'danger'
  return 'default'
}

export function buildFeishuCard(envelope: SemanticOutboundEnvelope): Record<string, unknown> {
  switch (envelope.kind) {
    case 'ack':
      return {
        config: { wide_screen_mode: true },
        elements: [{ tag: 'markdown', content: formatMarkdownForFeishu(envelope.text) }],
      }
    case 'progress':
      return {
        config: { wide_screen_mode: true },
        ...(envelope.title !== '' ? { header: { template: envelope.done ? 'green' : 'blue', title: { tag: 'plain_text', content: envelope.title } } } : {}),
        elements: [{ tag: 'markdown', content: formatMarkdownForFeishu(envelope.body) }],
      }
    case 'approval':
    case 'takeover': {
      const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: formatMarkdownForFeishu(envelope.body) }]
      const isInteractiveQuestion = envelope.kind === 'approval'
        && envelope.allowedActions.includes('answer')
        && !envelope.allowedActions.includes('approve')
      const actions: Record<string, unknown>[] = []
      let interactiveButtonCount = 0
      if (!isInteractiveQuestion) {
        for (const act of envelope.allowedActions) {
          if (act === 'answer') continue
          interactiveButtonCount += 1
          actions.push({
            tag: 'button',
            text: { tag: 'plain_text', content: actionLabel(act) },
            type: actionButtonType(act),
            value: { approvalId: envelope.approvalId, action: act },
          })
        }
      }
      if (envelope.actionUrl !== '') {
        actions.push({
          tag: 'button',
          text: { tag: 'plain_text', content: envelope.kind === 'takeover' ? '打开远程接管' : '查看详情' },
          type: 'default',
          url: envelope.actionUrl,
        })
      }
      if (actions.length > 0) elements.push({ tag: 'action', actions })
      if (envelope.hideShortCodeHints !== true && interactiveButtonCount === 0) {
        const hints = formatApprovalShortCodeHints(envelope.shortCode, envelope.allowedActions)
        if (hints !== '') {
          elements.push({ tag: 'markdown', content: `快捷回复：${hints}` })
        }
      }
      const effectiveTitle = envelope.hideShortCodeHints === true ? '' : envelope.title
      return {
        config: { wide_screen_mode: true },
        ...(effectiveTitle !== '' ? { header: { template: 'orange', title: { tag: 'plain_text', content: effectiveTitle } } } : {}),
        elements,
      }
    }
    case 'run_result': {
      const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: formatMarkdownForFeishu(envelope.body) }]
      if (envelope.actionUrl !== '') {
        elements.push({
          tag: 'action',
          actions: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '打开工作台' },
            type: 'default',
            url: envelope.actionUrl,
          }],
        })
      }
      const template = envelope.status === 'succeeded' ? 'green' : envelope.status === 'failed' ? 'red' : 'grey'
      return {
        config: { wide_screen_mode: true },
        ...(envelope.title !== '' ? { header: { template, title: { tag: 'plain_text', content: envelope.title } } } : {}),
        elements,
      }
    }
    case 'notice': {
      const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: formatMarkdownForFeishu(envelope.body) }]
      if (envelope.actionUrl !== undefined && envelope.actionUrl !== '') {
        elements.push({
          tag: 'action',
          actions: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '查看详情' },
            type: 'default',
            url: envelope.actionUrl,
          }],
        })
      }
      return {
        config: { wide_screen_mode: true },
        ...(envelope.title !== '' ? { header: { template: 'blue', title: { tag: 'plain_text', content: envelope.title } } } : {}),
        elements,
      }
    }
    case 'attachment':
      return {
        config: { wide_screen_mode: true },
        elements: [{ tag: 'markdown', content: envelope.caption ? `${formatMarkdownForFeishu(envelope.caption)}\n📎 ${envelope.fileName}` : `📎 ${envelope.fileName}` }],
      }
    default:
      return assertNever(envelope)
  }
}
