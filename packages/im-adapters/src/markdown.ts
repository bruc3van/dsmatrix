/**
 * Provider-aware Markdown sanitization, UTF-8 byte-bounded chunking, semantic
 * envelope fallback rendering, and IM slash command parsing.
 * @module @dsmatrix/im-adapters/markdown
 */

import { MAX_QUESTION_REPLY_CHARS } from '@dsmatrix/protocol'
import { assertNever, type ApprovalActionName, type SemanticOutboundEnvelope } from './types.ts'

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'gu')
const HTML_BR_RE = /<br\s*\/?>/giu
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*(?::?-{1,}:?\s*\|?)?\s*$/u
const SINGLE_COL_TABLE_SEP_RE = /^\s*\|\s*:?-{1,}:?\s*\|\s*$/u
const MAX_REOPEN_LANG_CHARS = 24
const CODE_FENCE_CHUNK_RESERVE_BYTES = 48

interface FenceSpec {
  readonly char: '`' | '~'
  readonly len: number
  readonly close: string
  readonly reopenMarker: string
}

interface TextSegment {
  readonly fenced: boolean
  readonly fence?: FenceSpec
  readonly content: string
}

/**
 * CommonMark §4.5 fenced code block opening check:
 * 0–3 leading spaces, 3+ backticks or tildes; backtick info strings may not contain backticks.
 */
function parseFenceOpen(line: string): FenceSpec | undefined {
  const m = /^[ ]{0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(line)
  if (m?.[1] === undefined) return undefined
  const marker = m[1]
  const info = m[2] ?? ''
  const ch = marker[0] === '~' ? '~' : '`'
  if (ch === '`' && info.includes('`')) return undefined
  const langToken = info.trim().split(/\s+/u)[0] ?? ''
  const safeLang = /^[A-Za-z0-9_+#.-]+$/u.test(langToken) ? langToken.slice(0, MAX_REOPEN_LANG_CHARS) : ''
  const close = ch.repeat(marker.length)
  return {
    char: ch,
    len: marker.length,
    close,
    reopenMarker: `${close}${safeLang}`,
  }
}

function isFenceClose(line: string, fence: FenceSpec): boolean {
  const m = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)
  if (m?.[1] === undefined) return false
  return m[1][0] === fence.char && m[1].length >= fence.len
}

/**
 * Single-pass O(n) state machine that strips `<think>...</think>` and `<thought>...</thought>`
 * blocks outside fenced code blocks and inline code spans, including when a thinking block
 * itself contains fenced code blocks.
 */
function stripThinkingBlocks(raw: string): string {
  if (!/<(?:think|thought)>/i.test(raw)) return raw

  let out = ''
  let i = 0
  let atLineStart = true
  let openFence: FenceSpec | undefined
  let noMoreThinkClose = false
  let noMoreThoughtClose = false
  const thinkCloseRe = /<\/think>/giu
  const thoughtCloseRe = /<\/thought>/giu

  while (i < raw.length) {
    if (openFence !== undefined) {
      const nl = raw.indexOf('\n', i)
      const lineEnd = nl >= 0 ? nl : raw.length
      const line = raw.slice(i, lineEnd)
      out += line
      if (nl >= 0) out += '\n'
      if (isFenceClose(line, openFence)) openFence = undefined
      i = nl >= 0 ? nl + 1 : raw.length
      atLineStart = true
      continue
    }

    if (atLineStart) {
      const nl = raw.indexOf('\n', i)
      const lineEnd = nl >= 0 ? nl : raw.length
      const line = raw.slice(i, lineEnd)
      const opened = parseFenceOpen(line)
      if (opened !== undefined) {
        openFence = opened
        out += line
        if (nl >= 0) out += '\n'
        i = nl >= 0 ? nl + 1 : raw.length
        atLineStart = true
        continue
      }
      atLineStart = false
    }

    const ch = raw[i]
    if (ch === '\n') {
      out += '\n'
      i += 1
      atLineStart = true
      continue
    }

    if (ch === '`') {
      let tickLen = 1
      while (raw[i + tickLen] === '`') tickLen += 1
      const tickRun = '`'.repeat(tickLen)
      const nl = raw.indexOf('\n', i + tickLen)
      const lineLimit = nl >= 0 ? nl : raw.length
      let closePos = raw.indexOf(tickRun, i + tickLen)
      while (closePos >= 0 && closePos < lineLimit) {
        if (raw[closePos + tickLen] === '`') {
          let runEnd = closePos + tickLen
          while (raw[runEnd] === '`') runEnd += 1
          closePos = raw.indexOf(tickRun, runEnd)
          continue
        }
        break
      }
      if (closePos >= 0 && closePos < lineLimit) {
        out += raw.slice(i, closePos + tickLen)
        i = closePos + tickLen
        continue
      }
      out += tickRun
      i += tickLen
      continue
    }

    if (ch === '<') {
      const isThink = !noMoreThinkClose && raw.slice(i, i + 7).toLowerCase() === '<think>'
      const isThought = !isThink && !noMoreThoughtClose && raw.slice(i, i + 9).toLowerCase() === '<thought>'
      if (isThink || isThought) {
        const openLen = isThink ? 7 : 9
        const closeRe = isThink ? thinkCloseRe : thoughtCloseRe
        closeRe.lastIndex = i + openLen
        const closeMatch = closeRe.exec(raw)
        if (closeMatch !== null) {
          const closeEnd = closeMatch.index + closeMatch[0].length
          let after = closeEnd
          let sawNewline = false
          while (after < raw.length && (raw[after] === ' ' || raw[after] === '\t' || raw[after] === '\n')) {
            if (raw[after] === '\n') sawNewline = true
            after += 1
          }
          // Preserve a single separator when an inline thinking block sits between two non-empty tokens.
          if (out !== '' && !out.endsWith('\n') && after < raw.length) {
            if (sawNewline) {
              out += '\n'
            } else if (after > closeEnd && !out.endsWith(' ') && !out.endsWith('\t')) {
              out += ' '
            }
          }
          i = after
          atLineStart = out === '' || out.endsWith('\n')
          continue
        }
        if (isThink) noMoreThinkClose = true
        else noMoreThoughtClose = true
      }
    }

    out += ch
    i += 1
  }
  return out
}

function splitByCodeFences(raw: string): TextSegment[] {
  const lines = raw.split('\n')
  const segments: TextSegment[] = []
  let buf: string[] = []
  let activeFence: FenceSpec | undefined

  const flush = (fenced: boolean, fence?: FenceSpec): void => {
    if (buf.length === 0) return
    segments.push({
      fenced,
      ...(fence !== undefined ? { fence } : {}),
      content: buf.join('\n'),
    })
    buf = []
  }

  for (const line of lines) {
    if (activeFence === undefined) {
      const opened = parseFenceOpen(line)
      if (opened !== undefined) {
        flush(false)
        activeFence = opened
        buf.push(line)
        continue
      }
      buf.push(line)
    } else {
      buf.push(line)
      if (isFenceClose(line, activeFence)) {
        flush(true, activeFence)
        activeFence = undefined
      }
    }
  }
  flush(activeFence !== undefined, activeFence)
  return segments
}

function protectInlineCodeSpans(
  text: string,
  keepBackticks: boolean,
): { readonly text: string; readonly spans: string[] } {
  const spans: string[] = []
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] === '`') {
      let tickLen = 1
      while (text[i + tickLen] === '`') tickLen += 1
      const tickRun = '`'.repeat(tickLen)
      const nl = text.indexOf('\n', i + tickLen)
      const lineLimit = nl >= 0 ? nl : text.length
      let closePos = text.indexOf(tickRun, i + tickLen)
      while (closePos >= 0 && closePos < lineLimit) {
        if (text[closePos + tickLen] === '`') {
          let runEnd = closePos + tickLen
          while (text[runEnd] === '`') runEnd += 1
          closePos = text.indexOf(tickRun, runEnd)
          continue
        }
        break
      }
      if (closePos > i + tickLen && closePos < lineLimit) {
        const rawSpan = text.slice(i, closePos + tickLen)
        const inner = text.slice(i + tickLen, closePos)
        const token = `\uE000CODE${String(spans.length)}\uE001`
        spans.push(keepBackticks ? rawSpan : inner)
        out += token
        i = closePos + tickLen
        continue
      }
      out += tickRun
      i += tickLen
      continue
    }
    out += text[i]
    i += 1
  }
  return { text: out, spans }
}

function restoreInlineCodeSpans(text: string, spans: readonly string[]): string {
  if (spans.length === 0) return text
  return text.replace(/\uE000CODE(\d+)\uE001/gu, (match, idx: string) => {
    const index = Number(idx)
    return index >= 0 && index < spans.length ? (spans[index] ?? '') : match
  })
}

function isTableSeparatorLine(line: string): boolean {
  if (!line.includes('-') || !line.includes('|')) return false
  return TABLE_SEP_RE.test(line) || SINGLE_COL_TABLE_SEP_RE.test(line)
}

function parseTableCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const normalizeCell = (rawCell: string): string => (
    rawCell.replace(HTML_BR_RE, ' ').replace(/[ \t]{2,}/gu, ' ').trim()
  )
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|'
      i += 1
      continue
    }
    if (ch === '|') {
      cells.push(normalizeCell(cur))
      cur = ''
    } else {
      cur += ch
    }
  }
  cells.push(normalizeCell(cur))
  return cells
}

function wrapBoldSafe(text: string): string {
  const cleaned = text.replace(/\*\*/gu, '').trim()
  return cleaned !== '' ? `**${cleaned}**` : ''
}

function convertMarkdownTables(text: string, style: 'plain' | 'markdown'): string {
  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const headerLine = lines[i] ?? ''
    const sepLine = lines[i + 1]
    if (
      sepLine !== undefined
      && headerLine.includes('|')
      && isTableSeparatorLine(sepLine)
    ) {
      const headerCells = parseTableCells(headerLine)
      const formatHeaderCell = (cell: string): string => (
        style === 'plain' ? cell : wrapBoldSafe(cell)
      )
      out.push(headerCells.map(formatHeaderCell).join(' | '))
      i += 2
      while (i < lines.length) {
        const rowLine = lines[i] ?? ''
        if (rowLine.trim() === '' || !rowLine.includes('|')) break
        if (isTableSeparatorLine(rowLine)) {
          i += 1
          continue
        }
        out.push(parseTableCells(rowLine).join(' | '))
        i += 1
      }
      continue
    }
    out.push(headerLine)
    i += 1
  }
  return out.join('\n')
}

function stripOuterFenceLines(fencedBlock: string, fence?: FenceSpec): string {
  const lines = fencedBlock.split('\n')
  if (lines.length === 0) return ''
  const first = lines[0] ?? ''
  const startsFence = parseFenceOpen(first) !== undefined
  const last = lines.length > 1 ? (lines[lines.length - 1] ?? '') : ''
  const endsFence = lines.length > 1 && fence !== undefined && isFenceClose(last, fence)
  const inner = lines.slice(startsFence ? 1 : 0, endsFence ? lines.length - 1 : lines.length)
  return inner.join('\n').trim()
}

function replaceBrOutsideInlineCode(segment: string): string {
  const { text, spans } = protectInlineCodeSpans(segment, true)
  return restoreInlineCodeSpans(text.replace(HTML_BR_RE, '\n'), spans)
}

function replaceMarkdownLinksForPlainText(text: string, protectUrl: (url: string) => string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const isImage = text[i] === '!' && text[i + 1] === '['
    if (isImage || text[i] === '[') {
      const labelStart = isImage ? i + 2 : i + 1
      const labelEnd = text.indexOf(']', labelStart)
      if (labelEnd >= 0 && text[labelEnd + 1] === '(') {
        const urlStart = labelEnd + 2
        let depth = 1
        let cursor = urlStart
        let validUrl = true
        while (cursor < text.length && depth > 0) {
          const c = text[cursor]
          if (c === '\n' || c === ' ' || c === '\t') {
            validUrl = false
            break
          }
          if (c === '(') depth += 1
          else if (c === ')') depth -= 1
          cursor += 1
        }
        if (validUrl && depth === 0) {
          const label = text.slice(labelStart, labelEnd).trim()
          const url = text.slice(urlStart, cursor - 1).trim()
          if (isImage) {
            out += label
            i = cursor
            continue
          }
          if (url.startsWith('http://') || url.startsWith('https://')) {
            const token = protectUrl(url)
            out += label === '' || label === url ? token : `${label}：${token}`
            i = cursor
            continue
          }
        }
      }
    }
    out += text[i]
    i += 1
  }
  return out
}

function protectBareUrls(text: string, protectUrl: (url: string) => string): string {
  return text.replace(/https?:\/\/[^\s<>\uE000\uE001]+/gu, (rawMatch) => {
    let url = rawMatch
    let trailing = ''
    while (url.length > 0) {
      const last = url[url.length - 1]
      if (last !== undefined && '.,;:!?。，；！？）］】」』"\''.includes(last)) {
        trailing = `${last}${trailing}`
        url = url.slice(0, -1)
        continue
      }
      if (last === ')') {
        const opens = (url.match(/\(/gu) ?? []).length
        const closes = (url.match(/\)/gu) ?? []).length
        if (closes > opens) {
          trailing = `)${trailing}`
          url = url.slice(0, -1)
          continue
        }
      }
      if (last === ']') {
        const opens = (url.match(/\[/gu) ?? []).length
        const closes = (url.match(/\]/gu) ?? []).length
        if (closes > opens) {
          trailing = `]${trailing}`
          url = url.slice(0, -1)
          continue
        }
      }
      break
    }
    return url !== '' ? `${protectUrl(url)}${trailing}` : rawMatch
  })
}

function prepareNormalizedSource(raw: string): string {
  return stripThinkingBlocks(raw.replace(/\r\n?/gu, '\n').replace(ANSI_ESCAPE_RE, ''))
}

/**
 * Removes terminal ANSI codes, leaked LLM `<think>` / `<thought>` blocks, and
 * raw `<br>` tags outside fenced code blocks and inline code spans.
 */
export function sanitizeImReplyText(raw: string): string {
  const prepared = prepareNormalizedSource(raw)
  if (prepared.trim() === '') return ''
  const segments = splitByCodeFences(prepared)
  const rebuilt = segments.map((seg) => (
    seg.fenced ? seg.content : replaceBrOutsideInlineCode(seg.content)
  ))
  return rebuilt.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

function findUnclosedCodeFence(text: string): FenceSpec | undefined {
  let openFence: FenceSpec | undefined
  for (const line of text.split('\n')) {
    if (openFence === undefined) {
      openFence = parseFenceOpen(line)
    } else if (isFenceClose(line, openFence)) {
      openFence = undefined
    }
  }
  return openFence
}

/**
 * UTF-16 surrogate-safe and Markdown code-fence-aware truncation.
 * Closes any unclosed fenced code block (including on unclipped replies whose
 * upstream output stopped mid-fence) so trailing notices and `[label](url)`
 * links render properly across all IM channels.
 */
export function truncateMarkdownSafely(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean; readonly closedFence: boolean } {
  const cap = Math.max(1, Math.floor(maxChars))
  if (text.length <= cap) {
    const openFence = findUnclosedCodeFence(text)
    if (openFence === undefined) {
      return { text, truncated: false, closedFence: false }
    }
    return { text: `${text.trimEnd()}\n${openFence.close}`, truncated: false, closedFence: true }
  }
  let cut = cap
  const lastCode = text.charCodeAt(cut - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
    cut -= 1
  }
  const sliced = text.slice(0, cut).trimEnd()
  const openFence = findUnclosedCodeFence(sliced)
  if (openFence !== undefined) {
    return { text: `${sliced}\n${openFence.close}`, truncated: true, closedFence: true }
  }
  return { text: sliced, truncated: true, closedFence: false }
}

function formatPlainTextSegment(segment: string): string {
  const { text: protectedText, spans } = protectInlineCodeSpans(segment, false)
  const protectValue = (value: string): string => {
    const token = `\uE000CODE${String(spans.length)}\uE001`
    spans.push(value)
    return token
  }
  let text = convertMarkdownTables(protectedText, 'plain').replace(HTML_BR_RE, '\n')
  text = replaceMarkdownLinksForPlainText(text, protectValue)
  text = protectBareUrls(text, protectValue)
  text = text
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gmu, '$1')
    .replace(/^[ \t]*(?:-[ \t]*){3,}$|^[ \t]*(?:\*[ \t]*){3,}$|^[ \t]*(?:_[ \t]*){3,}$/gmu, '')
    .replace(/^[ \t]*>[ \t]?/gmu, '')
    .replace(/^([ \t]*)[-*+][ \t]+/gmu, '$1• ')
    .replace(/\*\*\*((?:[^*\n]|\*(?!\*\*))+)\*\*\*/gu, '$1')
    .replace(/\*\*((?:[^*\n]|\*(?!\*))+)\*\*/gu, '$1')
    .replace(/(^|[^\w])__(?!\s)((?:[^_\n]|_(?!_))*?)(?<!\s)__(?=$|[^\w])/gmu, '$1$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]*?)(?<!\s)\*(?=$|[^\w*])/gmu, '$1$2')
    .replace(/~~([^~\n]+)~~/gu, '$1')
  return restoreInlineCodeSpans(text, spans)
}

export function stripRichMarkdown(markdown: string): string {
  const prepared = prepareNormalizedSource(markdown)
  if (prepared.trim() === '') return ''
  const segments = splitByCodeFences(prepared)
  const parts = segments.map((seg) => (
    seg.fenced ? stripOuterFenceLines(seg.content, seg.fence) : formatPlainTextSegment(seg.content)
  ))
  return parts.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

export function formatMarkdownForFeishu(markdown: string): string {
  const prepared = prepareNormalizedSource(markdown)
  if (prepared.trim() === '') return ''
  const segments = splitByCodeFences(prepared)
  const parts = segments.map((seg) => {
    if (seg.fenced) return seg.content
    const { text: protectedText, spans } = protectInlineCodeSpans(seg.content, true)
    const cleaned = convertMarkdownTables(protectedText, 'markdown').replace(HTML_BR_RE, '\n')
    const formatted = cleaned.replace(
      /^([ \t]{0,3})#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gmu,
      (_m, indent: string, heading: string) => {
        const bolded = wrapBoldSafe(heading)
        return bolded !== '' ? `${indent}${bolded}` : ''
      },
    )
    return restoreInlineCodeSpans(formatted, spans)
  })
  return parts.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

function addDingTalkLineBreaks(segment: string): string {
  const lines = segment.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const next = lines[i + 1]
    const shouldBreak = next !== undefined
      && line.trim() !== ''
      && next.trim() !== ''
      && !line.endsWith('  ')
      && !/^[ \t]{0,3}#{1,6}[ \t]+/u.test(line)
      && !/^[ \t]*(?:[-*_][ \t]*){3,}$/u.test(line)
    out.push(shouldBreak ? `${line}  ` : line)
  }
  return out.join('\n')
}

export function formatMarkdownForDingTalk(markdown: string): string {
  const prepared = prepareNormalizedSource(markdown)
  if (prepared.trim() === '') return ''
  const segments = splitByCodeFences(prepared)
  const parts = segments.map((seg) => {
    if (seg.fenced) return seg.content
    const { text: protectedText, spans } = protectInlineCodeSpans(seg.content, true)
    const cleaned = convertMarkdownTables(protectedText, 'markdown').replace(HTML_BR_RE, '\n')
    return restoreInlineCodeSpans(addDingTalkLineBreaks(cleaned), spans)
  })
  return parts.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

export function formatMarkdownForWeCom(markdown: string): string {
  const prepared = prepareNormalizedSource(markdown)
  if (prepared.trim() === '') return ''
  const segments = splitByCodeFences(prepared)
  const parts = segments.map((seg) => {
    if (seg.fenced) return seg.content
    const { text: protectedText, spans } = protectInlineCodeSpans(seg.content, true)
    const cleaned = convertMarkdownTables(protectedText, 'markdown').replace(HTML_BR_RE, '\n')
    return restoreInlineCodeSpans(cleaned, spans)
  })
  return parts.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
}

function fitChunkToUtf8Limit(text: string, maxBytes: number, suffix = ''): string {
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (Buffer.byteLength(text, 'utf8') + suffixBytes <= maxBytes) {
    return suffix !== '' ? `${text}${suffix}` : text
  }
  const budget = Math.max(0, maxBytes - suffixBytes)
  let out = ''
  let bytes = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > budget) break
    out += ch
    bytes += chBytes
  }
  return suffix !== '' ? `${out.trimEnd()}${suffix}` : out
}

function scanChunkFenceState(text: string): { readonly openFence: FenceSpec | undefined; readonly maxCloseBytes: number } {
  let openFence: FenceSpec | undefined
  let maxCloseBytes = 0
  for (const line of text.split('\n')) {
    if (openFence === undefined) {
      const opened = parseFenceOpen(line)
      if (opened !== undefined) {
        openFence = opened
        const closeBytes = Buffer.byteLength(`\n${opened.close}`, 'utf8')
        if (closeBytes > maxCloseBytes) maxCloseBytes = closeBytes
      }
    } else if (isFenceClose(line, openFence)) {
      openFence = undefined
    }
  }
  return { openFence, maxCloseBytes }
}

function splitChunkForBudget(rawChunk: string, maxHeadBytes: number): { readonly head: string; readonly tail: string } {
  if (maxHeadBytes <= 0 || rawChunk === '') {
    return { head: '', tail: rawChunk }
  }
  const lines = rawChunk.split('\n')
  let head = ''
  let lineIdx = 0
  while (lineIdx < lines.length) {
    const line = lines[lineIdx] ?? ''
    const next = lineIdx === 0 ? line : `${head}\n${line}`
    if (Buffer.byteLength(next, 'utf8') <= maxHeadBytes) {
      head = next
      lineIdx += 1
      continue
    }
    break
  }
  // Prefer line-boundary splits whenever accumulated lines carry non-newline content.
  // When only leading blank lines fit before an oversized line, fall through to character-splitting
  // that oversized line while preserving the leading newline prefix so no content is silently dropped.
  if (lineIdx > 0 && head.replace(/\n/gu, '') !== '') {
    return { head, tail: lines.slice(lineIdx).join('\n') }
  }
  const targetIdx = lineIdx
  const targetLine = lines[targetIdx] ?? ''
  const prefix = targetIdx > 0 ? '\n'.repeat(targetIdx) : ''
  const prefixBytes = Buffer.byteLength(prefix, 'utf8')
  const charBudget = maxHeadBytes - prefixBytes
  let piece = ''
  let bytes = 0
  let cutOffset = 0
  if (charBudget > 0) {
    for (const ch of targetLine) {
      const chBytes = Buffer.byteLength(ch, 'utf8')
      if (bytes + chBytes > charBudget) break
      piece += ch
      bytes += chBytes
      cutOffset += ch.length
    }
  }
  if (piece === '') {
    if (lineIdx > 0 && head !== '') {
      return { head, tail: lines.slice(lineIdx).join('\n') }
    }
    if (prefix !== '' && prefixBytes <= maxHeadBytes) {
      return { head: prefix, tail: lines.slice(targetIdx).join('\n') }
    }
    return { head: '', tail: rawChunk }
  }
  const restTarget = targetLine.slice(cutOffset)
  const restLines = lines.slice(targetIdx + 1)
  const tail = restTarget !== ''
    ? (restLines.length > 0 ? `${restTarget}\n${restLines.join('\n')}` : restTarget)
    : restLines.join('\n')
  return { head: `${prefix}${piece}`, tail }
}

function balanceCodeFencesAcrossChunks(chunks: string[], maxBytes: number): string[] {
  if (chunks.length <= 1) return chunks
  const balanced: string[] = []
  const pending = [...chunks]
  let activeFenceOpen: FenceSpec | undefined

  while (pending.length > 0) {
    let rawChunk = pending.shift() ?? ''
    if (activeFenceOpen !== undefined) {
      const firstNl = rawChunk.indexOf('\n')
      const firstLine = firstNl >= 0 ? rawChunk.slice(0, firstNl) : rawChunk
      if (isFenceClose(firstLine, activeFenceOpen)) {
        activeFenceOpen = undefined
        if (firstNl < 0) continue
        rawChunk = rawChunk.slice(firstNl + 1)
        if (rawChunk === '') continue
      }
    }
    let prefix = activeFenceOpen !== undefined ? `${activeFenceOpen.reopenMarker}\n` : ''
    let candidate = `${prefix}${rawChunk}`
    let { openFence, maxCloseBytes } = scanChunkFenceState(candidate)
    let closeSuffix = openFence !== undefined ? `\n${openFence.close}` : ''
    if (Buffer.byteLength(`${candidate}${closeSuffix}`, 'utf8') <= maxBytes) {
      balanced.push(`${candidate}${closeSuffix}`)
      activeFenceOpen = openFence
      continue
    }

    const activeCloseBytes = activeFenceOpen !== undefined ? Buffer.byteLength(`\n${activeFenceOpen.close}`, 'utf8') : 0
    let reserveCloseBytes = Math.max(maxCloseBytes, activeCloseBytes, Buffer.byteLength(closeSuffix, 'utf8'))
    let headBudget = maxBytes - Buffer.byteLength(prefix, 'utf8') - reserveCloseBytes
    // Fall back to the bare fence opener if a long info string leaves insufficient budget for a UTF-8 character.
    if (headBudget < 4 && activeFenceOpen !== undefined && activeFenceOpen.reopenMarker !== activeFenceOpen.close) {
      prefix = `${activeFenceOpen.close}\n`
      candidate = `${prefix}${rawChunk}`
      ;({ openFence, maxCloseBytes } = scanChunkFenceState(candidate))
      closeSuffix = openFence !== undefined ? `\n${openFence.close}` : ''
      reserveCloseBytes = Math.max(maxCloseBytes, activeCloseBytes, Buffer.byteLength(closeSuffix, 'utf8'))
      headBudget = maxBytes - Buffer.byteLength(prefix, 'utf8') - reserveCloseBytes
    }
    if (headBudget > 0) {
      const { head, tail } = splitChunkForBudget(rawChunk, headBudget)
      if (head !== '' && tail !== '') {
        pending.unshift(tail)
        const headCandidate = `${prefix}${head}`
        const { openFence: headOpenFence } = scanChunkFenceState(headCandidate)
        const headCloseSuffix = headOpenFence !== undefined ? `\n${headOpenFence.close}` : ''
        balanced.push(fitChunkToUtf8Limit(headCandidate, maxBytes, headCloseSuffix))
        activeFenceOpen = headOpenFence
        continue
      }
    }

    // Extreme fallback (e.g. fence marker itself exceeds maxBytes): split rawChunk losslessly without dropping tail.
    const { head: plainHead, tail: plainTail } = splitChunkForBudget(rawChunk, maxBytes)
    if (plainHead !== '' && plainTail !== '') {
      pending.unshift(plainTail)
      balanced.push(plainHead)
      activeFenceOpen = undefined
      continue
    }

    balanced.push(fitChunkToUtf8Limit(candidate, maxBytes, closeSuffix))
    activeFenceOpen = openFence
  }
  return balanced
}

export function splitTextByUtf8Bytes(text: string, maxBytes: number): string[] {
  const limit = Math.max(64, Math.floor(maxBytes))
  if (Buffer.byteLength(text, 'utf8') <= limit) return [text]
  const chunks: string[] = []
  let current = ''
  const paragraphs = text.split('\n\n')
  const flushPush = (part: string): void => {
    // Strip only leading/trailing blank newlines so horizontal indentation inside split code blocks stays intact.
    const trimmed = part.replace(/^\n+|\n+$/gu, '')
    if (trimmed.trim() !== '') chunks.push(trimmed)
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
  let normalized: string
  if (provider === 'weixin') {
    normalized = stripRichMarkdown(markdown)
  } else if (provider === 'feishu') {
    normalized = formatMarkdownForFeishu(markdown)
  } else if (provider === 'dingtalk') {
    normalized = formatMarkdownForDingTalk(markdown)
  } else if (provider === 'wecom') {
    normalized = formatMarkdownForWeCom(markdown)
  } else {
    normalized = sanitizeImReplyText(markdown)
  }
  if (normalized === '') return ['']
  const hardLimit = Math.max(128, Math.floor(maxTextBytes))
  if (provider === 'weixin') {
    return splitTextByUtf8Bytes(normalized, hardLimit)
  }
  if (Buffer.byteLength(normalized, 'utf8') <= hardLimit) {
    return [normalized]
  }
  const splitLimit = Math.max(64, hardLimit - CODE_FENCE_CHUNK_RESERVE_BYTES)
  const chunks = splitTextByUtf8Bytes(normalized, splitLimit)
  return balanceCodeFencesAcrossChunks(chunks, hardLimit)
}

export function formatApprovalShortCodeHints(shortCode: string, allowedActions: readonly ApprovalActionName[]): string {
  if (allowedActions.includes('answer')) {
    return `/answer ${shortCode} <回复>`
  }
  if (allowedActions.includes('approve') && allowedActions.includes('deny')) {
    return `/approve ${shortCode} | /reject ${shortCode}`
  }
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

export function formatActionLinkMarkdown(
  kind: 'approval' | 'takeover' | 'run_result' | 'notice',
  actionUrl: string,
): string {
  const trimmed = actionUrl.trim()
  if (trimmed === '') return ''
  let label: string
  switch (kind) {
    case 'takeover': label = '打开远程接管'; break
    case 'run_result': label = '打开工作台'; break
    case 'approval':
    case 'notice': label = '查看详情'; break
    default: return assertNever(kind)
  }
  return `[${label}](${trimmed})`
}

export function renderEnvelopeAsMarkdown(envelope: SemanticOutboundEnvelope): string {
  switch (envelope.kind) {
    case 'ack':
      return envelope.text
    case 'progress':
      return envelope.title !== '' ? `**${envelope.title}**\n${envelope.body}` : envelope.body
    case 'approval':
    case 'takeover': {
      const lines: string[] = []
      const effectiveTitle = envelope.hideShortCodeHints === true ? '' : envelope.title
      if (effectiveTitle !== '') lines.push(`**${effectiveTitle}**`)
      if (envelope.body !== '') lines.push(envelope.body)
      if (envelope.hideShortCodeHints !== true) {
        const hints = formatApprovalShortCodeHints(envelope.shortCode, envelope.allowedActions)
        if (hints !== '') lines.push(`快捷回复：${hints}`)
      }
      if (envelope.actionUrl !== '') {
        lines.push(formatActionLinkMarkdown(envelope.kind, envelope.actionUrl))
      }
      return lines.join('\n\n')
    }
    case 'run_result': {
      const lines: string[] = []
      if (envelope.title !== '') lines.push(`**${envelope.title}**`)
      if (envelope.body !== '') lines.push(envelope.body)
      if (envelope.actionUrl !== '') lines.push(formatActionLinkMarkdown('run_result', envelope.actionUrl))
      return lines.join('\n\n')
    }
    case 'notice': {
      const lines: string[] = []
      if (envelope.title !== '') lines.push(`**${envelope.title}**`)
      if (envelope.body !== '') lines.push(envelope.body)
      if (envelope.actionUrl !== undefined && envelope.actionUrl !== '') {
        lines.push(formatActionLinkMarkdown('notice', envelope.actionUrl))
      }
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
