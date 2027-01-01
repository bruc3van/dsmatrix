/**
 * Provider-aware Markdown sanitization, UTF-8 byte-bounded chunking, semantic
 * envelope fallback rendering, and IM slash command parsing.
 * @module @dsmatrix/im-adapters/markdown
 */

import { MAX_QUESTION_REPLY_CHARS } from '@dsmatrix/protocol'
import { assertNever, type ApprovalActionName, type SemanticOutboundEnvelope } from './types.ts'

export function stripRichMarkdown(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/gu, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gu, '$1 ($2)')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^\|(?:\s*:?-+:?\s*\|)+\s*$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

export function splitTextByUtf8Bytes(text: string, maxBytes: number): string[] {
  const limit = Math.max(128, Math.floor(maxBytes))
  if (Buffer.byteLength(text, 'utf8') <= limit) return [text]
  const chunks: string[] = []
  let current = ''
  const paragraphs = text.split('\n\n')
  const flushPush = (part: string): void => {
    const trimmed = part.trim()
    if (trimmed !== '') chunks.push(trimmed)
  }
  const pushHardSplit = (piece: string): void => {
    let chunk = ''
    let bytes = 0
    for (const ch of piece) {
      const chBytes = Buffer.byteLength(ch, 'utf8')
      if (bytes + chBytes > limit && chunk !== '') {
        chunks.push(chunk)
        chunk = ch
        bytes = chBytes
      } else {
        chunk += ch
        bytes += chBytes
      }
    }
    if (chunk !== '') chunks.push(chunk)
  }

  for (const para of paragraphs) {
    const candidate = current === '' ? para : `${current}\n\n${para}`
    if (Buffer.byteLength(candidate, 'utf8') <= limit) {
      current = candidate
      continue
    }
    if (current !== '') {
      flushPush(current)
      current = ''
    }
    if (Buffer.byteLength(para, 'utf8') <= limit) {
      current = para
      continue
    }
    const lines = para.split('\n')
    for (const line of lines) {
      const lineCandidate = current === '' ? line : `${current}\n${line}`
      if (Buffer.byteLength(lineCandidate, 'utf8') <= limit) {
        current = lineCandidate
        continue
      }
      if (current !== '') {
        flushPush(current)
        current = ''
      }
      if (Buffer.byteLength(line, 'utf8') <= limit) {
        current = line
      } else {
        pushHardSplit(line)
      }
    }
  }
  if (current !== '') flushPush(current)
  return chunks.length > 0 ? chunks : ['']
}

export function formatMarkdownForProvider(provider: string, markdown: string, maxTextBytes: number): string[] {
  const normalized = provider === 'weixin' ? stripRichMarkdown(markdown) : markdown.trim()
  if (normalized === '') return ['']
  return splitTextByUtf8Bytes(normalized, maxTextBytes)
}

export function formatApprovalShortCodeHints(shortCode: string, allowedActions: readonly ApprovalActionName[]): string {
  const hints: string[] = []
  for (const action of allowedActions) {
    switch (action) {
      case 'approve': hints.push(`/approve ${shortCode}`); break
      case 'deny': hints.push(`/reject ${shortCode}`); break
      case 'answer': hints.push(`/answer ${shortCode} <回复>`); break
      case 'resume': hints.push(`/resume ${shortCode}`); break
      case 'cancel': hints.push(`/cancel ${shortCode}`); break
      default: return assertNever(action)
    }
  }
  return hints.join(' | ')
}

export function renderEnvelopeAsMarkdown(envelope: SemanticOutboundEnvelope): string {
  switch (envelope.kind) {
    case 'ack':
      return envelope.text
    case 'progress':
      return envelope.title !== '' ? `**${envelope.title}**\n${envelope.body}` : envelope.body
    case 'approval':
    case 'takeover': {
      const lines = [`**${envelope.title}**`, envelope.body]
      const hints = formatApprovalShortCodeHints(envelope.shortCode, envelope.allowedActions)
      if (hints !== '') lines.push(`快捷回复：${hints}`)
      if (envelope.actionUrl !== '') lines.push(envelope.actionUrl)
      return lines.join('\n\n')
    }
    case 'run_result': {
      const lines: string[] = []
      if (envelope.title !== '') lines.push(`**${envelope.title}**`)
      if (envelope.body !== '') lines.push(envelope.body)
      if (envelope.actionUrl !== '') lines.push(envelope.actionUrl)
      return lines.join('\n\n')
    }
    case 'notice': {
      const lines = [`**${envelope.title}**`, envelope.body]
      if (envelope.actionUrl !== undefined && envelope.actionUrl !== '') lines.push(envelope.actionUrl)
      return lines.join('\n\n')
    }
    case 'attachment':
      return envelope.caption !== undefined && envelope.caption !== ''
        ? `${envelope.caption}\n📎 ${envelope.fileName}`
        : `📎 ${envelope.fileName}`
    default:
      return assertNever(envelope)
  }
}

export type ParsedImCommand =
  | { readonly kind: 'bind'; readonly code: string }
  | { readonly kind: 'approval'; readonly action: ApprovalActionName; readonly shortCode: string; readonly note?: string }
  | { readonly kind: 'new' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'status' }
  | { readonly kind: 'web' }
  | { readonly kind: 'chatid' }

export function parseImCommand(rawText: string): ParsedImCommand | undefined {
  const stripped = rawText.replace(/^(?:@[^\s]+\s+)+/u, '').trim()
  if (stripped === '') return undefined
  const lower = stripped.toLowerCase()
  if (lower === '/new') return { kind: 'new' }
  if (lower === '/stop') return { kind: 'stop' }
  if (lower === '/status') return { kind: 'status' }
  if (lower === '/web') return { kind: 'web' }
  if (lower === '/chatid' || lower === '/dsmatrix id') return { kind: 'chatid' }

  const bindMatch = /^\/bind\s+([A-Za-z0-9]{4,16})$/iu.exec(stripped)
  if (bindMatch?.[1] !== undefined) {
    return { kind: 'bind', code: bindMatch[1].toUpperCase() }
  }

  const approveMatch = /^\/approve\s+([A-Za-z0-9]{4,12})(?:\s+([\s\S]+))?$/iu.exec(stripped)
  if (approveMatch?.[1] !== undefined) {
    return {
      kind: 'approval',
      action: 'approve',
      shortCode: approveMatch[1].toUpperCase(),
      ...(approveMatch[2]?.trim() ? { note: approveMatch[2].trim().slice(0, 1000) } : {}),
    }
  }
  const rejectMatch = /^\/(?:reject|deny)\s+([A-Za-z0-9]{4,12})(?:\s+([\s\S]+))?$/iu.exec(stripped)
  if (rejectMatch?.[1] !== undefined) {
    return {
      kind: 'approval',
      action: 'deny',
      shortCode: rejectMatch[1].toUpperCase(),
      ...(rejectMatch[2]?.trim() ? { note: rejectMatch[2].trim().slice(0, 1000) } : {}),
    }
  }
  const resumeMatch = /^\/resume\s+([A-Za-z0-9]{4,12})(?:\s+([\s\S]+))?$/iu.exec(stripped)
  if (resumeMatch?.[1] !== undefined) {
    return {
      kind: 'approval',
      action: 'resume',
      shortCode: resumeMatch[1].toUpperCase(),
      ...(resumeMatch[2]?.trim() ? { note: resumeMatch[2].trim().slice(0, 1000) } : {}),
    }
  }
  const cancelMatch = /^\/cancel\s+([A-Za-z0-9]{4,12})(?:\s+([\s\S]+))?$/iu.exec(stripped)
  if (cancelMatch?.[1] !== undefined) {
    return {
      kind: 'approval',
      action: 'cancel',
      shortCode: cancelMatch[1].toUpperCase(),
      ...(cancelMatch[2]?.trim() ? { note: cancelMatch[2].trim().slice(0, 1000) } : {}),
    }
  }
  const answerMatch = /^\/answer\s+([A-Za-z0-9]{4,12})\s+([\s\S]+)$/iu.exec(stripped)
  if (answerMatch?.[1] !== undefined && answerMatch[2] !== undefined) {
    return {
      kind: 'approval',
      action: 'answer',
      shortCode: answerMatch[1].toUpperCase(),
      note: answerMatch[2].trim().slice(0, MAX_QUESTION_REPLY_CHARS),
    }
  }
  return undefined
}
