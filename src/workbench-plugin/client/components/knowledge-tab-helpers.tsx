import type { ReactNode } from 'react'
import { resolveSafeKnowledgeTicketUrl } from '../knowledge-actions.ts'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeDocument,
  WorkbenchKnowledgeSpace,
} from '../types.ts'

export { resolveSafeKnowledgeTicketUrl }

export interface WorkbenchKbTreeNode {
  path: string
  name: string
  depth: number
  children: WorkbenchKbTreeNode[]
  directDocs: WorkbenchKnowledgeDocument[]
  totalDocCount: number
}

export function buildWorkbenchKbTree(
  docs: readonly WorkbenchKnowledgeDocument[],
  explicitFolders: readonly string[] = [],
  scopedFolders: readonly string[] = [],
): {
  root: WorkbenchKbTreeNode
  nodesByPath: Map<string, WorkbenchKbTreeNode>
  ancestorPaths: (rawPath: string) => string[]
} {
  const nodesByPath = new Map<string, WorkbenchKbTreeNode>()
  const nodesByLowerPath = new Map<string, WorkbenchKbTreeNode>()
  const makeNode = (path: string, name: string, depth: number): WorkbenchKbTreeNode => ({
    path,
    name,
    depth,
    children: [],
    directDocs: [],
    totalDocCount: 0,
  })
  const root = makeNode('', '', 0)
  nodesByPath.set('', root)
  nodesByLowerPath.set('', root)

  const ensureFolder = (folderPath: string, reuseCaseInsensitive = false): WorkbenchKbTreeNode => {
    const clean = folderPath.replaceAll('\\', '/').split('/').map(s => s.trim()).filter(Boolean).join('/')
    if (clean === '') return root
    const parts = clean.split('/')
    let parent = root
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      if (part === undefined) continue
      const currentPath = parent.path === '' ? part : `${parent.path}/${part}`
      let node = nodesByPath.get(currentPath)
      if (node === undefined && reuseCaseInsensitive) {
        node = nodesByLowerPath.get(currentPath.toLowerCase())
      }
      if (node === undefined) {
        node = makeNode(currentPath, part, i + 1)
        nodesByPath.set(currentPath, node)
        const lowerKey = currentPath.toLowerCase()
        if (!nodesByLowerPath.has(lowerKey)) {
          nodesByLowerPath.set(lowerKey, node)
        }
        parent.children.push(node)
      }
      parent = node
    }
    return parent
  }

  for (const folder of explicitFolders) {
    ensureFolder(folder)
  }

  for (const doc of docs) {
    const parts = doc.relPath.split('/').map(s => s.trim()).filter(Boolean)
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : ''
    ensureFolder(parentPath).directDocs.push(doc)
  }

  for (const scopedFolder of scopedFolders) {
    ensureFolder(scopedFolder, true)
  }

  const finalize = (node: WorkbenchKbTreeNode): number => {
    node.children.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    node.directDocs.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    let count = node.directDocs.length
    for (const child of node.children) {
      count += finalize(child)
    }
    node.totalDocCount = count
    return count
  }
  finalize(root)

  const ancestorPaths = (rawPath: string): string[] => {
    const parts = rawPath.split('/').map(s => s.trim()).filter(Boolean)
    const out: string[] = []
    for (let i = 1; i < parts.length; i += 1) {
      out.push(parts.slice(0, i).join('/'))
    }
    return out
  }

  return { root, nodesByPath, ancestorPaths }
}

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

export function normalizeKbPrefix(input: string): string {
  return input.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').toLowerCase()
}

export function resolveWorkbenchTreeFolderPath(
  nodesByPath: ReadonlyMap<string, WorkbenchKbTreeNode>,
  targetPath: string,
): string {
  const clean = targetPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (clean === '') return ''
  if (nodesByPath.has(clean)) return clean
  const targetNorm = normalizeKbPrefix(clean)
  for (const key of nodesByPath.keys()) {
    if (normalizeKbPrefix(key) === targetNorm) return key
  }
  return clean
}

export function canMaintainWorkbenchPath(
  space: WorkbenchKnowledgeSpace | null,
  relPath: string,
  knownFilePaths?: ReadonlySet<string>,
): boolean {
  if (space === null) return false
  if (space.isManager === true) return true
  const prefixes = space.maintainPrefixes ?? (space.permission === 'maintain' ? [''] : [])
  const normalizedTarget = normalizeKbPrefix(relPath)
  return prefixes.some((raw) => {
    const prefix = normalizeKbPrefix(raw)
    if (prefix === '') return true
    if (normalizedTarget === prefix) return true
    if (knownFilePaths?.has(prefix) === true) return false
    return normalizedTarget.startsWith(prefix + '/')
  })
}

export function canManageWorkbenchFolderEntry(
  space: WorkbenchKnowledgeSpace | null,
  folderPath: string,
  knownFilePaths?: ReadonlySet<string>,
): boolean {
  if (space === null) return false
  const clean = normalizeKbPrefix(folderPath)
  if (clean === '') return false
  const parentPath = clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : ''
  const probe = parentPath === '' ? '.folder-probe' : `${parentPath}/.folder-probe`
  return canMaintainWorkbenchPath(space, probe, knownFilePaths)
}

export function getScopedWorkbenchMaintainPrefixes(
  space: WorkbenchKnowledgeSpace | null,
): string[] {
  if (space === null || space.isManager === true || space.permission !== 'maintain') return []
  const rawList = space.maintainPrefixes
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of rawList) {
    const clean = raw.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
    if (clean === '') return []
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
  }
  return out
}

export function isScopedWorkbenchFolderMaintainer(
  space: WorkbenchKnowledgeSpace | null,
): boolean {
  return getScopedWorkbenchMaintainPrefixes(space).length > 0
}

export function canUploadToWorkbenchFolder(
  space: WorkbenchKnowledgeSpace | null,
  folderPath: string,
  knownFilePaths?: ReadonlySet<string>,
): boolean {
  if (space === null) return false
  const clean = normalizeKbPrefix(folderPath)
  const probe = clean === '' ? '.upload-probe' : `${clean}/.upload-probe`
  return canMaintainWorkbenchPath(space, probe, knownFilePaths) || space.allowContributions === true
}

export const CSV_PREVIEW_MAX_ROWS = 500
export const CSV_PREVIEW_MAX_COLS = 50
export const CSV_PREVIEW_MAX_CELLS = 10_000
export const MARKDOWN_PREVIEW_MAX_LINES = 1_500
export const TEXT_PREVIEW_MAX_LINES = 2_000
export const LIST_PAGE_SIZE = 200
export const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function parseCsvRows(rawText: string, delimiter: string): { rows: string[][]; truncated: boolean; colsTruncated: boolean } {
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let truncated = false
  let colsTruncated = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i += 1
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"' && cell === '') { inQuotes = true; continue }
    if (ch === delimiter) {
      if (row.length < CSV_PREVIEW_MAX_COLS) row.push(cell)
      else colsTruncated = true
      cell = ''
      continue
    }
    if (ch === '\r') continue
    if (ch === '\n') {
      if (row.length < CSV_PREVIEW_MAX_COLS) row.push(cell)
      else colsTruncated = true
      rows.push(row)
      row = []
      cell = ''
      if (rows.length > CSV_PREVIEW_MAX_ROWS + 1) {
        truncated = true
        break
      }
      continue
    }
    cell += ch
  }
  if (!truncated && (cell !== '' || row.length > 0)) {
    if (rows.length > CSV_PREVIEW_MAX_ROWS) {
      truncated = true
    } else {
      if (row.length < CSV_PREVIEW_MAX_COLS) row.push(cell)
      else colsTruncated = true
      rows.push(row)
    }
  }
  if (rows.length > CSV_PREVIEW_MAX_ROWS + 1) {
    truncated = true
    rows.length = CSV_PREVIEW_MAX_ROWS + 1
  }
  return { rows, truncated, colsTruncated }
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i)
  }
  return new Blob([bytes], { type: mimeType || 'application/octet-stream' })
}

const PDF_DATA_URL_HEADER_RE = /^data:application\/pdf(?:;[^,]*)?;base64$/iu

export function dataUrlToBlobUrl(dataUrl: string): string | null {
  try {
    const comma = dataUrl.indexOf(',')
    if (comma < 0) return null
    const header = dataUrl.slice(0, comma)
    if (!PDF_DATA_URL_HEADER_RE.test(header)) return null
    const base64 = dataUrl.slice(comma + 1)
    return URL.createObjectURL(base64ToBlob(base64, 'application/pdf'))
  } catch {
    return null
  }
}

export function triggerBrowserDownload(fileName: string, base64: string, mimeType: string): void {
  const blob = base64ToBlob(base64, mimeType)
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.hidden = true
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => { URL.revokeObjectURL(url) }, 1_000)
}

export function triggerTicketUrlDownload(url: string, fileName?: string): boolean {
  const safeUrl = resolveSafeKnowledgeTicketUrl(url)
  if (safeUrl === undefined) return false
  const anchor = document.createElement('a')
  anchor.href = safeUrl
  if (fileName !== undefined && fileName !== '') anchor.download = fileName
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  anchor.hidden = true
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  return true
}

export function triggerKnowledgeDownloadResult(
  res: { ok: boolean; downloadUrl?: string; fileName?: string; file?: { fileName: string; base64: string; mimeType: string }; error?: string },
  fallbackError: string,
): string | null {
  if (!res.ok || (res.downloadUrl === undefined && res.file === undefined)) {
    return res.error ?? fallbackError
  }
  if (res.downloadUrl !== undefined && triggerTicketUrlDownload(res.downloadUrl, res.fileName)) return null
  if (res.file !== undefined) {
    triggerBrowserDownload(res.file.fileName, res.file.base64, res.file.mimeType)
    return null
  }
  return fallbackError
}

function renderInlineMarkdown(line: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let idx = 0
  for (const match of line.matchAll(re)) {
    const start = match.index ?? 0
    if (start > last) out.push(line.slice(last, start))
    const token = match[0]
    if (token.startsWith('`')) out.push(<code key={`${keyPrefix}-c-${idx}`}>{token.slice(1, -1)}</code>)
    else out.push(<strong key={`${keyPrefix}-b-${idx}`}>{token.slice(2, -2)}</strong>)
    last = start + token.length
    idx += 1
  }
  if (last < line.length) out.push(line.slice(last))
  return out
}

export function MarkdownPreview({ text, truncatedNotice }: { text: string; truncatedNotice?: string }) {
  const blocks: ReactNode[] = []
  const allLines = text.replace(/\r\n/g, '\n').split('\n')
  const truncated = allLines.length > MARKDOWN_PREVIEW_MAX_LINES
  const lines = truncated ? allLines.slice(0, MARKDOWN_PREVIEW_MAX_LINES) : allLines
  let inCode = false
  let codeLines: string[] = []
  let listItems: ReactNode[] = []

  const flushList = (key: string) => {
    if (listItems.length > 0) {
      blocks.push(<ul key={key}>{listItems}</ul>)
      listItems = []
    }
  }

  lines.forEach((line, index) => {
    if (line.trimStart().startsWith('```')) {
      flushList(`ul-${index}`)
      if (inCode) {
        blocks.push(<pre key={`pre-${index}`} className="dsh_wb_kb_code"><code>{codeLines.join('\n')}</code></pre>)
        codeLines = []
        inCode = false
      } else {
        inCode = true
      }
      return
    }
    if (inCode) {
      codeLines.push(line)
      return
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading !== null) {
      flushList(`ul-${index}`)
      const level = (heading[1] ?? '').length
      const content = renderInlineMarkdown(heading[2] ?? '', `h-${index}`)
      if (level === 1) blocks.push(<h2 key={`h-${index}`}>{content}</h2>)
      else if (level === 2) blocks.push(<h3 key={`h-${index}`}>{content}</h3>)
      else blocks.push(<h4 key={`h-${index}`}>{content}</h4>)
      return
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line)
    if (bullet !== null) {
      listItems.push(<li key={`li-${index}`}>{renderInlineMarkdown(bullet[1] ?? '', `li-${index}`)}</li>)
      return
    }
    if (line.trim() === '') {
      flushList(`ul-${index}`)
      return
    }
    flushList(`ul-${index}`)
    blocks.push(<p key={`p-${index}`}>{renderInlineMarkdown(line, `p-${index}`)}</p>)
  })
  flushList('ul-end')
  if (inCode && codeLines.length > 0) {
    blocks.push(<pre key="pre-end" className="dsh_wb_kb_code"><code>{codeLines.join('\n')}</code></pre>)
  }
  return (
    <div className="dsh_wb_kb_markdown">
      {blocks}
      {truncated && truncatedNotice !== undefined && (
        <div className="dsh_wb_kb_csvNote">{truncatedNotice}</div>
      )}
    </div>
  )
}

export function FolderGlyph({ open }: { open?: boolean }) {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {open
        ? <>
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3z" />
            <path d="M3 10h18l-1.5 8a2 2 0 0 1-2 1.6H6.5a2 2 0 0 1-2-1.6z" />
          </>
        : <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />}
    </svg>
  )
}

export function FileGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  )
}

export function ChevronGlyph({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={expanded ? 'dsh_wb_kb_chev is-open' : 'dsh_wb_kb_chev'}
      aria-hidden="true"
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  )
}

export function CloseGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

export async function runWorkbenchFileUploads(params: {
  files: readonly File[]
  space: WorkbenchKnowledgeSpace
  selectedFolder: string
  knownFilePaths: ReadonlySet<string>
  actions: Pick<WorkbenchKnowledgeActions, 'uploadFile' | 'syncNow'>
  signal: AbortSignal
  isMounted: () => boolean
  onProgress: (label: string) => void
  t: TranslateFn
}): Promise<{
  feedback: { text: string; isError: boolean } | null
  refreshDocs: boolean
}> {
  const { files, space, selectedFolder, knownFilePaths, actions, signal, isMounted, onProgress, t } = params
  let okCount = 0
  let directCount = 0
  let failCount = 0
  let cancelled = false
  let firstError: string | undefined
  for (let i = 0; i < files.length; i += 1) {
    if (signal.aborted) { cancelled = true; break }
    const file = files[i]
    if (file === undefined) continue
    const targetPath = selectedFolder !== '' ? `${selectedFolder}/${file.name}` : file.name
    const direct = canMaintainWorkbenchPath(space, targetPath, knownFilePaths)
    const prefix = files.length > 1 ? `${i + 1}/${files.length} · ` : ''
    onProgress(`${prefix}0%`)
    const res = await actions.uploadFile?.(space.id, targetPath, file, {
      signal,
      onProgress: (loaded, total) => {
        if (!isMounted() || signal.aborted) return
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 100
        onProgress(`${prefix}${pct}%`)
      },
    })
    if (!isMounted()) return { feedback: null, refreshDocs: false }
    if (signal.aborted) { cancelled = true; break }
    if (res?.ok === true) {
      okCount += 1
      if (direct) directCount += 1
    } else {
      failCount += 1
      firstError ??= res?.error ?? t('wb.kb.uploadFail')
    }
  }
  let refreshDocs = false
  if (directCount > 0) {
    await actions.syncNow()
    if (!isMounted()) return { feedback: null, refreshDocs: false }
    refreshDocs = true
  }
  if (cancelled) {
    return {
      feedback: {
        text: okCount > 0 ? t('wb.kb.uploadCancelledPartial', { ok: okCount }) : t('wb.kb.uploadCancelled'),
        isError: false,
      },
      refreshDocs,
    }
  }
  if (firstError !== undefined && okCount === 0) {
    return { feedback: { text: firstError, isError: true }, refreshDocs }
  }
  if (okCount > 0 && failCount > 0) {
    return {
      feedback: {
        text: t('wb.kb.uploadPartialFail', { ok: okCount, failed: failCount, error: firstError ?? t('wb.kb.uploadFail') }),
        isError: true,
      },
      refreshDocs,
    }
  }
  if (okCount > 0) {
    const key = directCount === okCount ? 'wb.kb.uploadOk' : 'wb.kb.submitOk'
    return { feedback: { text: t(key, { count: okCount }), isError: false }, refreshDocs }
  }
  return { feedback: null, refreshDocs }
}

export function UsersGlyph() {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="5.25" r="2.25" />
      <path d="M1.75 13c.45-2.1 2.05-3.25 4.25-3.25S9.8 10.9 10.25 13" />
      <circle cx="11.25" cy="6" r="1.65" />
      <path d="M11.25 9.75c1.55.15 2.65 1.15 3 2.75" />
    </svg>
  )
}
