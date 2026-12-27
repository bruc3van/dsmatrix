// Safe DOM Markdown renderer shared by the console (zero innerHTML, zero inline styles).
import { h, safeHttpUrl, type Child } from './ui.ts'

const MAX_MARKDOWN_CHARS = 256 * 1024
const MAX_MARKDOWN_BLOCKS = 2_000
const MAX_INLINE_CHARS = 8_192
const MAX_INLINE_DEPTH = 6

const INLINE_PATTERN = new RegExp(
  '``((?:[^`]|`(?!`))+)``|`([^`]+)`'
  + '|\\[([^\\]]*)\\]\\(((?:[^()\\s]|\\([^()\\s]*\\))+)\\)'
  + '|\\*\\*((?:[^*]|\\*(?!\\*))+?)\\*\\*|__((?:[^_]|_(?!_))+?)__'
  + '|~~([^~]+)~~'
  + '|\\*([^*]+)\\*|(?<![A-Za-z0-9_])_([^_]+)_(?![A-Za-z0-9_])',
  'g',
)

const BULLET_RE = /^\s*[-*+]\s+(.*)$/
const ORDERED_RE = /^\s*\d+[.)]\s+(.*)$/
const HEADING_RE = /^(#{1,6})\s+(.*)$/
const RULE_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
const QUOTE_RE = /^\s*>\s?(.*)$/
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^\s*(`{3,}|~{3,})\s*$/

export type MarkdownInlineNode =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'link'; href: string; children: MarkdownInlineNode[] }
  | { type: 'strong' | 'del' | 'em'; children: MarkdownInlineNode[] }

export type MarkdownBlock =
  | { type: 'code'; value: string }
  | { type: 'hr' }
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; lines: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; header: string[]; rows: string[][] }

interface FenceState {
  char: string
  length: number
  lines: string[]
}

function isClosingFence(line: string, fence: FenceState): boolean {
  const match = FENCE_CLOSE_RE.exec(line)
  if (match === null) return false
  const marker = match[1] ?? ''
  return marker[0] === fence.char && marker.length >= fence.length
}

function isTableDivider(line: string): boolean {
  const text = line.trim()
  return text.includes('|') && text.includes('-') && /^\|?[\s:|-]+\|?$/.test(text)
}

function tableCells(line: string): string[] {
  return line.trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim().replace(/\\\|/g, '|'))
}

function startsOtherBlock(line: string): boolean {
  return HEADING_RE.test(line) || RULE_RE.test(line) || FENCE_OPEN_RE.test(line)
    || QUOTE_RE.test(line) || BULLET_RE.test(line) || ORDERED_RE.test(line)
}

export function parseMarkdownInline(text: unknown, depth = 0): MarkdownInlineNode[] {
  const input = String(text ?? '')
  if (input.length > MAX_INLINE_CHARS || depth >= MAX_INLINE_DEPTH) {
    return input === '' ? [] : [{ type: 'text', value: input }]
  }
  const nodes: MarkdownInlineNode[] = []
  let last = 0
  for (const match of input.matchAll(INLINE_PATTERN)) {
    const index = match.index
    if (index > last) nodes.push({ type: 'text', value: input.slice(last, index) })
    last = index + match[0].length
    const code = match[1] ?? match[2]
    const linkText = match[3]
    const linkHref = match[4]
    const strong = match[5] ?? match[6]
    const strike = match[7]
    const emphasis = match[8] ?? match[9]
    if (code !== undefined) {
      nodes.push({ type: 'code', value: code.trim() })
    } else if (linkHref !== undefined) {
      const safe = safeHttpUrl(linkHref)
      const hasLabel = linkText !== undefined && linkText !== ''
      const children: MarkdownInlineNode[] = hasLabel ? parseMarkdownInline(linkText, depth + 1) : [{ type: 'text', value: linkHref.trim() }]
      if (safe !== undefined) {
        nodes.push({ type: 'link', href: safe, children })
      } else {
        nodes.push(...children)
      }
    } else if (strong !== undefined) {
      nodes.push({ type: 'strong', children: parseMarkdownInline(strong, depth + 1) })
    } else if (strike !== undefined) {
      nodes.push({ type: 'del', children: parseMarkdownInline(strike, depth + 1) })
    } else if (emphasis !== undefined) {
      nodes.push({ type: 'em', children: parseMarkdownInline(emphasis, depth + 1) })
    }
  }
  if (last < input.length) nodes.push({ type: 'text', value: input.slice(last) })
  return nodes
}

export function parseMarkdownBlocks(markdown: unknown): MarkdownBlock[] {
  const raw = String(markdown ?? '')
  const source = (raw.length > MAX_MARKDOWN_CHARS ? raw.slice(0, MAX_MARKDOWN_CHARS) : raw).replace(/\r\n/g, '\n').trim()
  if (source === '') return []
  const blocks: MarkdownBlock[] = []
  const lines = source.split('\n')
  let open: 'p' | 'blockquote' | 'ul' | 'ol' | null = null
  let buffer: string[] = []
  let fenced: FenceState | null = null

  const closeBlock = () => {
    if (open === null || buffer.length === 0) {
      open = null
      buffer = []
      return
    }
    if (blocks.length < MAX_MARKDOWN_BLOCKS) {
      if (open === 'p') blocks.push({ type: 'paragraph', lines: buffer })
      else if (open === 'blockquote') blocks.push({ type: 'blockquote', lines: buffer })
      else blocks.push({ type: 'list', ordered: open === 'ol', items: buffer })
    }
    open = null
    buffer = []
  }

  const pushLine = (kind: 'p' | 'blockquote' | 'ul' | 'ol', value: string) => {
    if (open !== kind) closeBlock()
    open = kind
    buffer.push(value)
  }

  for (let cursor = 0; cursor < lines.length; cursor += 1) {
    if (blocks.length >= MAX_MARKDOWN_BLOCKS) break
    const line = lines[cursor] ?? ''
    if (fenced !== null) {
      if (isClosingFence(line, fenced)) {
        blocks.push({ type: 'code', value: fenced.lines.join('\n') })
        fenced = null
        continue
      }
      fenced.lines.push(line)
      continue
    }
    const fenceOpen = FENCE_OPEN_RE.exec(line)
    if (fenceOpen !== null) {
      closeBlock()
      const marker = fenceOpen[1] ?? '```'
      fenced = { char: marker[0] ?? '`', length: marker.length, lines: [] }
      continue
    }
    if (line.trim() === '') {
      closeBlock()
      continue
    }
    if (RULE_RE.test(line)) {
      closeBlock()
      blocks.push({ type: 'hr' })
      continue
    }
    const heading = HEADING_RE.exec(line)
    if (heading !== null) {
      closeBlock()
      blocks.push({ type: 'heading', level: (heading[1] ?? '#').length, text: heading[2] ?? '' })
      continue
    }
    if (line.includes('|') && isTableDivider(lines[cursor + 1] ?? '')) {
      closeBlock()
      const header = tableCells(line)
      const rows: string[][] = []
      let scan = cursor + 2
      while (scan < lines.length) {
        const row = lines[scan] ?? ''
        if (!row.includes('|') || startsOtherBlock(row)) break
        const cells = tableCells(row).slice(0, header.length)
        while (cells.length < header.length) cells.push('')
        rows.push(cells)
        scan += 1
      }
      blocks.push({ type: 'table', header, rows })
      cursor = scan - 1
      continue
    }
    const quote = QUOTE_RE.exec(line)
    if (quote !== null) {
      pushLine('blockquote', quote[1] ?? '')
      continue
    }
    const bullet = BULLET_RE.exec(line)
    if (bullet !== null) {
      pushLine('ul', bullet[1] ?? '')
      continue
    }
    const ordered = ORDERED_RE.exec(line)
    if (ordered !== null) {
      pushLine('ol', ordered[1] ?? '')
      continue
    }
    if ((open === 'ul' || open === 'ol') && /^\s{2,}\S/.test(line) && buffer.length > 0) {
      buffer[buffer.length - 1] = (buffer[buffer.length - 1] ?? '') + ' ' + line.trim()
      continue
    }
    pushLine('p', line.trim())
  }

  if (fenced !== null) blocks.push({ type: 'code', value: fenced.lines.join('\n') })
  closeBlock()
  return blocks
}

function renderInlineNodes(text: string): Child[] {
  return parseMarkdownInline(text).map(renderInlineNode)
}

function renderInlineNode(node: MarkdownInlineNode): Child {
  if (node.type === 'text') return node.value
  if (node.type === 'code') return h('code', {}, node.value)
  if (node.type === 'link') {
    return h('a', { href: node.href, target: '_blank', rel: 'noreferrer noopener' }, ...node.children.map(renderInlineNode))
  }
  return h(node.type, {}, ...node.children.map(renderInlineNode))
}

function renderLinesWithBreaks(lines: readonly string[]): Child[] {
  const out: Child[] = []
  lines.forEach((line, index) => {
    if (index > 0) out.push(h('br'))
    out.push(...renderInlineNodes(line))
  })
  return out
}

export function renderMarkdown(
  markdown: unknown,
  { className = 'md-content', headingOffset = 2 }: { className?: string; headingOffset?: number } = {},
): HTMLDivElement {
  const container = h('div', { class: className })
  for (const block of parseMarkdownBlocks(markdown)) {
    if (block.type === 'code') {
      container.append(h('pre', {}, h('code', {}, block.value)))
    } else if (block.type === 'hr') {
      container.append(h('hr'))
    } else if (block.type === 'heading') {
      const level = Math.min(6, Math.max(1, block.level + headingOffset))
      container.append(h('h' + String(level), {}, ...renderInlineNodes(block.text)))
    } else if (block.type === 'paragraph') {
      container.append(h('p', {}, ...renderLinesWithBreaks(block.lines)))
    } else if (block.type === 'blockquote') {
      container.append(h('blockquote', {}, ...renderLinesWithBreaks(block.lines)))
    } else if (block.type === 'list') {
      container.append(h(block.ordered ? 'ol' : 'ul', {}, ...block.items.map(item => h('li', {}, ...renderInlineNodes(item)))))
    } else if (block.type === 'table') {
      const head = h('thead', {}, h('tr', {}, ...block.header.map(cell => h('th', {}, ...renderInlineNodes(cell)))))
      const body = h('tbody', {}, ...block.rows.map(row => h('tr', {}, ...row.map(cell => h('td', {}, ...renderInlineNodes(cell))))))
      container.append(h('div', { class: 'md-table-wrap' }, h('table', {}, head, body)))
    }
  }
  return container
}
