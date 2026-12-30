import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CheckIcon, SearchIcon } from '../icons.tsx'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeCreationPolicy,
  WorkbenchKnowledgeDocument,
  WorkbenchKnowledgeFolderPermission,
  WorkbenchKnowledgePreview,
  WorkbenchKnowledgeSpace,
  WorkbenchKnowledgeSpaceMember,
  WorkbenchKnowledgeSubmission,
} from '../types.ts'
import { filterTabbableElements } from './ConfirmModal.tsx'
import {
  KnowledgeMoveModal,
  validateSingleSegmentName,
  type WorkbenchKbMoveResult,
  type WorkbenchKbMoveTarget,
} from './KnowledgeMoveModal.tsx'
import { KnowledgeSpaceModals, type WorkbenchKbSpaceModal } from './KnowledgeSpaceModals.tsx'
import { Tooltip } from './Tooltip.tsx'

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
): {
  root: WorkbenchKbTreeNode
  nodesByPath: Map<string, WorkbenchKbTreeNode>
  ancestorPaths: (rawPath: string) => string[]
} {
  const nodesByPath = new Map<string, WorkbenchKbTreeNode>()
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

  const ensureFolder = (folderPath: string): WorkbenchKbTreeNode => {
    const clean = folderPath.split('/').map(s => s.trim()).filter(Boolean).join('/')
    if (clean === '') return root
    const parts = clean.split('/')
    let parent = root
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      if (part === undefined) continue
      const currentPath = parts.slice(0, i + 1).join('/')
      let node = nodesByPath.get(currentPath)
      if (node === undefined) {
        node = makeNode(currentPath, part, i + 1)
        nodesByPath.set(currentPath, node)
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

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

export function normalizeKbPrefix(input: string): string {
  return input.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').toLowerCase()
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

function canUploadToWorkbenchFolder(
  space: WorkbenchKnowledgeSpace | null,
  folderPath: string,
  knownFilePaths?: ReadonlySet<string>,
): boolean {
  if (space === null) return false
  const clean = normalizeKbPrefix(folderPath)
  const probe = clean === '' ? '.upload-probe' : `${clean}/.upload-probe`
  return canMaintainWorkbenchPath(space, probe, knownFilePaths) || space.allowContributions === true
}

const CSV_PREVIEW_MAX_ROWS = 500
const CSV_PREVIEW_MAX_COLS = 50
const CSV_PREVIEW_MAX_CELLS = 10_000
const MARKDOWN_PREVIEW_MAX_LINES = 1_500
const TEXT_PREVIEW_MAX_LINES = 2_000
const LIST_PAGE_SIZE = 200
const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function parseCsvRows(rawText: string, delimiter: string): { rows: string[][]; truncated: boolean; colsTruncated: boolean } {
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
  const uint8 = Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> }
  if (typeof uint8.fromBase64 === 'function') {
    return new Blob([uint8.fromBase64(base64)], { type: mimeType || 'application/octet-stream' })
  }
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

function triggerBrowserDownload(fileName: string, base64: string, mimeType: string): void {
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

function MarkdownPreview({ text, truncatedNotice }: { text: string; truncatedNotice?: string }) {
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

function FolderGlyph({ open }: { open?: boolean }) {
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

function FileGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  )
}

function ChevronGlyph({ expanded }: { expanded: boolean }) {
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

function CloseGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

function UsersGlyph() {
  return (
    <svg width={13} height={13} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="6" cy="5.25" r="2.25" />
      <path d="M1.75 13c.45-2.1 2.05-3.25 4.25-3.25S9.8 10.9 10.25 13" />
      <circle cx="11.25" cy="6" r="1.65" />
      <path d="M11.25 9.75c1.55.15 2.65 1.15 3 2.75" />
    </svg>
  )
}

export interface KnowledgeTabProps {
  available: boolean
  syncing: boolean
  authError: string | null
  spaces: WorkbenchKnowledgeSpace[]
  creationPolicy?: WorkbenchKnowledgeCreationPolicy | null
  actions?: WorkbenchKnowledgeActions
  onRefreshEnterprise?: () => Promise<{ ok: boolean; error?: string }>
  t: TranslateFn
}

interface FocusTargetLike {
  focus?: () => void
  getAttribute?: (name: string) => string | null
}

interface ContainerLike {
  focus?: () => void
  querySelectorAll?: (selector: string) => ArrayLike<FocusTargetLike>
}

export function KnowledgeTab({ available, syncing, authError, spaces, creationPolicy, actions, onRefreshEnterprise, t }: KnowledgeTabProps) {
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null)
  const [docs, setDocs] = useState<WorkbenchKnowledgeDocument[]>([])
  const [docsLoading, setDocsLoading] = useState(false)
  const [docsError, setDocsError] = useState<string | null>(null)
  const [selectedFolder, setSelectedFolder] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [visibleCount, setVisibleCount] = useState(LIST_PAGE_SIZE)
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null)
  const [busyDownloadPath, setBusyDownloadPath] = useState<string | null>(null)
  const [busySubSpaceId, setBusySubSpaceId] = useState<string | null>(null)
  const [syncEpoch, setSyncEpoch] = useState(0)

  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewData, setPreviewData] = useState<WorkbenchKnowledgePreview | null>(null)
  const [previewSpaceId, setPreviewSpaceId] = useState<string | null>(null)
  const [previewSubmissionId, setPreviewSubmissionId] = useState<string | null>(null)
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null)
  const [syncBusy, setSyncBusy] = useState(false)

  const [viewMode, setViewMode] = useState<'files' | 'reviews' | 'mine'>('files')
  const [uploading, setUploading] = useState(false)
  const [folderPerms, setFolderPerms] = useState<WorkbenchKnowledgeFolderPermission[]>([])
  const [submissions, setSubmissions] = useState<WorkbenchKnowledgeSubmission[]>([])
  const [submissionsLoading, setSubmissionsLoading] = useState(false)
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({})
  const [busySubActionId, setBusySubActionId] = useState<string | null>(null)

  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [renameDialog, setRenameDialog] = useState<
    | { kind: 'folder'; fromPath: string; parentPath: string; originalName: string; value: string }
    | { kind: 'doc'; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number }
    | null
  >(null)
  const [deleteDialog, setDeleteDialog] = useState<
    | { kind: 'doc'; docId: string; name: string; expectedVersion: number; expectedRevision?: number }
    | { kind: 'folder'; path: string; recursive: boolean }
    | null
  >(null)
  const [sharersDialog, setSharersDialog] = useState<{ spaceId: string; pathPrefix: string; members: WorkbenchKnowledgeSpaceMember[]; selectedIds: Set<string>; query: string; loading: boolean } | null>(null)
  const sharersRequestIdRef = useRef(0)
  const activeSpaceIdRef = useRef<string | null>(null)
  const [spaceModal, setSpaceModal] = useState<WorkbenchKbSpaceModal | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [moveDialog, setMoveDialog] = useState<WorkbenchKbMoveTarget | null>(null)

  const mountedRef = useRef(true)
  const previewRequestIdRef = useRef(0)
  const prevActiveSpaceIdRef = useRef<string | null>(null)
  const loadedSpaceKeyRef = useRef<string>('')
  const pdfBlobUrlRef = useRef<string | null>(null)
  const shouldInitExpandRef = useRef(true)
  const modalRef = useRef<HTMLDivElement | null>(null)
  const manageModalRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)

  const activeManageModalKey = newFolderOpen
    ? 'newFolder'
    : renameDialog !== null
      ? 'rename'
      : deleteDialog !== null
        ? 'delete'
        : sharersDialog !== null
          ? 'sharers'
          : null

  useEffect(() => {
    setModalError(null)
  }, [activeManageModalKey])

  const revokePdfBlob = () => {
    if (pdfBlobUrlRef.current !== null) {
      URL.revokeObjectURL(pdfBlobUrlRef.current)
      pdfBlobUrlRef.current = null
    }
    setPdfBlobUrl(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      previewRequestIdRef.current = (previewRequestIdRef.current ?? 0) + 1
      if (pdfBlobUrlRef.current !== null) {
        URL.revokeObjectURL(pdfBlobUrlRef.current)
        pdfBlobUrlRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => { setSearch(searchInput) }, 200)
    return () => { clearTimeout(timer) }
  }, [searchInput])

  const activeSpace = spaces.find(s => s.id === selectedSpaceId) ?? spaces[0] ?? null
  const activeSpaceId = activeSpace?.id ?? null
  activeSpaceIdRef.current = activeSpaceId
  const activeSpaceStatus = activeSpace?.status ?? null
  const hasAuthError = authError !== null || activeSpaceStatus === 'auth_error'
  const activeSpaceContentKey = activeSpace === null || hasAuthError || activeSpace.status === 'syncing'
    ? ''
    : `${String(activeSpace.manifestRevision ?? '')}|${activeSpace.manifestHash ?? ''}|${String(activeSpace.fileCount ?? 0)}`

  const closePreview = () => {
    previewRequestIdRef.current = (previewRequestIdRef.current ?? 0) + 1
    revokePdfBlob()
    setPreviewOpen(false)
    setPreviewLoading(false)
    setPreviewError(null)
    setPreviewData(null)
    setPreviewSpaceId(null)
    setPreviewSubmissionId(null)
  }

  useEffect(() => {
    if (prevActiveSpaceIdRef.current !== null && prevActiveSpaceIdRef.current !== activeSpaceId) {
      loadedSpaceKeyRef.current = ''
      setDocs([])
      setDocsError(null)
      setDocsLoading(false)
      setSelectedFolder('')
      setSearchInput('')
      setSearch('')
      setVisibleCount(LIST_PAGE_SIZE)
      setViewMode('files')
      setFolderPerms([])
      setSubmissions([])
      setNewFolderOpen(false)
      setRenameDialog(null)
      setMoveDialog(null)
      setDeleteDialog(null)
      sharersRequestIdRef.current = (sharersRequestIdRef.current ?? 0) + 1
      setSharersDialog(null)
      shouldInitExpandRef.current = true
      closePreview()
    }
    prevActiveSpaceIdRef.current = activeSpaceId
  }, [activeSpaceId])

  useEffect(() => {
    setVisibleCount(LIST_PAGE_SIZE)
  }, [activeSpaceId, selectedFolder, search])

  useEffect(() => {
    if (activeSpaceId === null || actions === undefined) {
      loadedSpaceKeyRef.current = ''
      setDocs([])
      setDocsError(null)
      setDocsLoading(false)
      return
    }
    if (activeSpaceContentKey === '') {
      // Skip refetching while syncing or unauthenticated; clear stale errors in auth_error state.
      if (hasAuthError) {
        loadedSpaceKeyRef.current = ''
        setDocs([])
        setDocsError(null)
      }
      setDocsLoading(false)
      return
    }
    const fetchKey = `${activeSpaceId}|${activeSpaceContentKey}|${String(syncEpoch)}`
    if (loadedSpaceKeyRef.current === fetchKey) return
    let alive = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const connectionErrorText = t('wb.kb.connectionError')
    const isTransientConnectionError = (msg: string): boolean => (
      msg === connectionErrorText
      || /failed to fetch|gateway\/carrier-lost|no longer mounted|client api:/i.test(msg)
    )
    setDocsLoading(true)
    setDocsError(null)
    const runLoad = (attempt: number): void => {
      void actions.listSpaceDocuments(activeSpaceId).then((res) => {
        if (!alive) return
        if (res.ok) {
          loadedSpaceKeyRef.current = fetchKey
          shouldInitExpandRef.current = true
          setDocs(res.documents ?? [])
          setDocsLoading(false)
          return
        }
        const message = res.error ?? t('wb.kb.loadDocsFail')
        if (attempt === 0 && isTransientConnectionError(message)) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            if (alive) runLoad(1)
          }, 400)
          return
        }
        loadedSpaceKeyRef.current = ''
        setDocs([])
        setDocsError(isTransientConnectionError(message) ? connectionErrorText : message)
        setDocsLoading(false)
      }).catch((err: unknown) => {
        if (!alive) return
        const message = err instanceof Error ? err.message : String(err)
        if (attempt === 0 && isTransientConnectionError(message)) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            if (alive) runLoad(1)
          }, 400)
          return
        }
        loadedSpaceKeyRef.current = ''
        setDocs([])
        setDocsError(isTransientConnectionError(message) ? connectionErrorText : message)
        setDocsLoading(false)
      })
    }
    runLoad(0)
    return () => {
      alive = false
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [activeSpaceId, hasAuthError, activeSpaceContentKey, syncEpoch, actions, t])

  useEffect(() => {
    if (previewData?.kind === 'pdf' && previewData.dataUrl !== undefined) {
      const url = dataUrlToBlobUrl(previewData.dataUrl)
      if (url === null) {
        revokePdfBlob()
        setPreviewError(t('wb.kb.previewFail'))
        return
      }
      if (pdfBlobUrlRef.current !== null) URL.revokeObjectURL(pdfBlobUrlRef.current)
      pdfBlobUrlRef.current = url
      setPdfBlobUrl(url)
      setPreviewData(prev => (prev !== null && prev.kind === 'pdf' && prev.dataUrl !== undefined ? { ...prev, dataUrl: undefined } : prev))
    } else if (previewData?.kind !== 'pdf') {
      revokePdfBlob()
    }
  }, [previewData, t])

  useEffect(() => {
    if (!previewOpen || typeof document === 'undefined') return undefined
    const previousFocus = document.activeElement as unknown as FocusTargetLike | null
    const container = modalRef.current as unknown as ContainerLike | null
    if (container !== null && typeof container.focus === 'function') {
      container.focus()
    }
    return () => {
      if (previousFocus !== null && typeof previousFocus.focus === 'function') {
        previousFocus.focus()
      }
    }
  }, [previewOpen])

  useEffect(() => {
    if (!previewOpen || typeof window === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closePreview()
        return
      }
      if (event.key !== 'Tab' || typeof document === 'undefined') return
      const container = modalRef.current as unknown as ContainerLike | null
      if (container === null || typeof container.querySelectorAll !== 'function') return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus?.()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement as unknown as FocusTargetLike | null
      if (event.shiftKey) {
        if (active === first || !focusables.includes(active as never)) {
          event.preventDefault()
          last?.focus?.()
        }
        return
      }
      if (active === last || !focusables.includes(active as never)) {
        event.preventDefault()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [previewOpen])

  const activeFolders = activeSpace?.folders
  let activeManageDialogKey: string | null = null
  if (newFolderOpen) {
    activeManageDialogKey = 'newFolder'
  } else if (renameDialog !== null) {
    activeManageDialogKey = `rename:${renameDialog.kind}:${renameDialog.fromPath}`
  } else if (deleteDialog !== null) {
    activeManageDialogKey = `delete:${deleteDialog.kind}`
  } else if (sharersDialog !== null) {
    activeManageDialogKey = `sharers:${sharersDialog.pathPrefix}`
  }

  useEffect(() => {
    if (activeManageDialogKey === null || typeof document === 'undefined') return undefined
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = manageModalRef.current
    if (container !== null && typeof container.querySelector === 'function') {
      const target = container.querySelector('[data-modal-autofocus]')
        ?? container.querySelector('input:not([type="hidden"]):not([disabled]), button:not([disabled])')
      if (target !== null && 'focus' in target && typeof target.focus === 'function') {
        target.focus()
      } else if (typeof container.focus === 'function') {
        container.focus()
      }
    }
    return () => {
      if (previousFocus !== null && typeof previousFocus.focus === 'function') {
        previousFocus.focus()
      }
    }
  }, [activeManageDialogKey])

  useEffect(() => {
    if (activeManageDialogKey === null || typeof window === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (dialogBusy) return
        event.preventDefault()
        setNewFolderOpen(false)
        setRenameDialog(null)
        setDeleteDialog(null)
        closeSharersDialog()
        return
      }
      if (event.key !== 'Tab' || typeof document === 'undefined') return
      const container = manageModalRef.current
      if (container === null || typeof container.querySelectorAll !== 'function') return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (event.shiftKey) {
        if (active === first || active === null || !focusables.includes(active)) {
          event.preventDefault()
          last?.focus?.()
        }
        return
      }
      if (active === last || active === null || !focusables.includes(active)) {
        event.preventDefault()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [activeManageDialogKey, dialogBusy])

  const tree = useMemo(() => buildWorkbenchKbTree(docs, activeFolders ?? []), [docs, activeFolders])
  const knownFilePaths = useMemo(
    () => new Set(docs.map(doc => normalizeKbPrefix(doc.relPath))),
    [docs],
  )
  const sharersCountByFolder = useMemo(() => {
    const counts = new Map<string, number>()
    for (const perm of folderPerms) {
      if (perm.targetType !== 'user' || perm.permission !== 'maintain') continue
      const key = normalizeKbPrefix(perm.pathPrefix)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [folderPerms])

  const activeIsManager = activeSpace?.isManager === true
  const activeCanMaintain = activeSpace !== null && (activeSpace.isManager === true || activeSpace.permission === 'maintain')
  const canCreateInCurrentFolder = activeSpace !== null
    && actions?.createFolder !== undefined
    && canMaintainWorkbenchPath(activeSpace, selectedFolder === '' ? '.folder-probe' : `${selectedFolder}/.folder-probe`, knownFilePaths)
  const canUploadInCurrentFolder = activeSpace !== null
    && actions?.uploadFile !== undefined
    && canUploadToWorkbenchFolder(activeSpace, selectedFolder, knownFilePaths)
  const uploadCurrentIsDirect = activeSpace !== null
    && canMaintainWorkbenchPath(activeSpace, selectedFolder === '' ? '.upload-probe' : `${selectedFolder}/.upload-probe`, knownFilePaths)

  useEffect(() => {
    if (activeSpaceId === null || !activeIsManager || actions?.listFolderPermissions === undefined || hasAuthError) {
      setFolderPerms([])
      return
    }
    let alive = true
    void actions.listFolderPermissions(activeSpaceId).then((res) => {
      if (!alive) return
      if (res.ok && res.permissions !== undefined) setFolderPerms(res.permissions)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [activeSpaceId, activeIsManager, actions, hasAuthError, syncEpoch])

  const reloadSubmissions = async (modeOverride?: 'reviews' | 'mine') => {
    if (actions?.listSubmissions === undefined || activeSpace === null) return
    const target = modeOverride ?? (viewMode === 'reviews' ? 'reviews' : 'mine')
    setSubmissionsLoading(true)
    try {
      const res = await actions.listSubmissions(target === 'reviews' ? activeSpace.id : undefined)
      if (!mountedRef.current) return
      if (res.ok) setSubmissions(res.submissions ?? [])
      else setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
    } finally {
      if (mountedRef.current) setSubmissionsLoading(false)
    }
  }

  useEffect(() => {
    if (viewMode === 'files' || activeSpace === null || actions?.listSubmissions === undefined) return
    let alive = true
    setSubmissionsLoading(true)
    const spaceFilter = viewMode === 'reviews' ? activeSpace.id : undefined
    void actions.listSubmissions(spaceFilter).then((res) => {
      if (!alive) return
      if (res.ok) setSubmissions(res.submissions ?? [])
      else setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
      setSubmissionsLoading(false)
    }).catch((err: unknown) => {
      if (!alive) return
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
      setSubmissionsLoading(false)
    })
    return () => { alive = false }
  }, [viewMode, activeSpace, actions, syncEpoch, t])

  useEffect(() => {
    if (!shouldInitExpandRef.current) return
    shouldInitExpandRef.current = false
    const initExpanded = new Set<string>([''])
    if (tree.nodesByPath.size <= 30) {
      for (const child of tree.root.children) initExpanded.add(child.path)
    }
    setExpanded(initExpanded)
  }, [tree])

  useEffect(() => {
    if (!docsLoading && selectedFolder !== '' && !tree.nodesByPath.has(selectedFolder)) {
      setSelectedFolder('')
    }
  }, [docsLoading, selectedFolder, tree])

  const currentNode = tree.nodesByPath.get(selectedFolder) ?? tree.root

  const visibleEntries = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (q !== '') {
      const matched = docs.filter((doc) => {
        if (selectedFolder !== '' && !doc.relPath.startsWith(selectedFolder + '/')) return false
        return doc.title.toLowerCase().includes(q) || doc.relPath.toLowerCase().includes(q)
      })
      return { folders: [] as WorkbenchKbTreeNode[], files: matched }
    }
    return { folders: currentNode.children, files: currentNode.directDocs }
  }, [currentNode, docs, search, selectedFolder])

  const breadcrumbs = useMemo(() => {
    const clean = selectedFolder.split('/').filter(Boolean)
    return [
      { path: '', label: t('wb.kb.root') },
      ...clean.map((name, i) => ({ path: clean.slice(0, i + 1).join('/'), label: name })),
    ]
  }, [selectedFolder, t])

  const selectFolder = (path: string, shouldExpand = false) => {
    setSelectedFolder(path)
    setExpanded((prev) => {
      const next = new Set(prev)
      next.add('')
      for (const anc of tree.ancestorPaths(path)) next.add(anc)
      if (shouldExpand && path !== '') next.add(path)
      return next
    })
  }

  const toggleExpand = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const handleSync = async () => {
    if (actions === undefined || syncBusy) return
    setSyncBusy(true)
    setFeedback(null)
    try {
      if (hasAuthError && onRefreshEnterprise !== undefined) {
        const entRes = await onRefreshEnterprise().catch((err: unknown) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err),
        }))
        if (!mountedRef.current) return
        if (!entRes.ok) {
          setFeedback({ text: entRes.error ?? t('wb.kb.syncFail'), isError: true })
          return
        }
      }
      const res = await actions.syncNow()
      if (!mountedRef.current) return
      if (!res.ok) setFeedback({ text: res.error ?? t('wb.kb.syncFail'), isError: true })
      else {
        setSyncEpoch(n => n + 1)
        setFeedback({ text: t('wb.kb.syncDone'), isError: false })
      }
    } finally {
      if (mountedRef.current) setSyncBusy(false)
    }
  }

  const handleToggleSubscription = async (space: WorkbenchKnowledgeSpace) => {
    if (actions === undefined || busySubSpaceId !== null) return
    setBusySubSpaceId(space.id)
    setFeedback(null)
    try {
      const res = await actions.setSubscription(space.id, !space.subscribed)
      if (mountedRef.current && !res.ok) setFeedback({ text: res.error ?? t('wb.kb.syncFail'), isError: true })
    } finally {
      if (mountedRef.current) setBusySubSpaceId(null)
    }
  }

  const handleOpenPreview = async (spaceId: string, doc: WorkbenchKnowledgeDocument) => {
    if (actions === undefined) return
    const reqId = (previewRequestIdRef.current ?? 0) + 1
    previewRequestIdRef.current = reqId
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreviewError(null)
    setPreviewData(null)
    setPreviewSpaceId(spaceId)
    setPreviewSubmissionId(null)
    try {
      const res = await actions.previewDocument(spaceId, doc.relPath)
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      if (!res.ok || res.preview === undefined) {
        setPreviewError(res.error ?? t('wb.kb.previewFail'))
      } else {
        setPreviewData(res.preview)
      }
    } catch (err) {
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      setPreviewError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqId === previewRequestIdRef.current) setPreviewLoading(false)
    }
  }

  const handlePreviewSubmission = async (sub: WorkbenchKnowledgeSubmission) => {
    if (actions?.previewSubmission === undefined) return
    const reqId = (previewRequestIdRef.current ?? 0) + 1
    previewRequestIdRef.current = reqId
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreviewError(null)
    setPreviewData(null)
    setPreviewSpaceId(null)
    setPreviewSubmissionId(sub.id)
    try {
      const res = await actions.previewSubmission(sub.id)
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      if (!res.ok || res.preview === undefined) {
        setPreviewError(res.error ?? t('wb.kb.previewFail'))
      } else {
        setPreviewData(res.preview)
      }
    } catch (err) {
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      setPreviewError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqId === previewRequestIdRef.current) setPreviewLoading(false)
    }
  }

  const handleDownloadSubmission = async (submissionId: string) => {
    if (actions?.downloadSubmission === undefined || busyDownloadPath !== null) return
    setBusyDownloadPath(`sub:${submissionId}`)
    setFeedback(null)
    try {
      const res = await actions.downloadSubmission(submissionId)
      if (!mountedRef.current) return
      if (!res.ok || res.file === undefined) {
        setFeedback({ text: res.error ?? t('wb.kb.downloadFail'), isError: true })
        return
      }
      triggerBrowserDownload(res.file.fileName, res.file.base64, res.file.mimeType)
    } catch (err) {
      if (!mountedRef.current) return
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      if (mountedRef.current) setBusyDownloadPath(null)
    }
  }

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (actions?.uploadFile === undefined || activeSpace === null || fileList === null || fileList.length === 0 || uploading) return
    const files = Array.from(fileList)
    setUploading(true)
    setFeedback(null)
    let okCount = 0
    let directCount = 0
    let failCount = 0
    let firstError: string | undefined
    try {
      for (const file of files) {
        const targetPath = selectedFolder !== '' ? `${selectedFolder}/${file.name}` : file.name
        const direct = canMaintainWorkbenchPath(activeSpace, targetPath, knownFilePaths)
        const res = await actions.uploadFile(activeSpace.id, targetPath, file)
        if (!mountedRef.current) return
        if (res.ok) {
          okCount += 1
          if (direct) directCount += 1
        } else {
          failCount += 1
          firstError ??= res.error ?? t('wb.kb.uploadFail')
        }
      }
      if (directCount > 0) {
        await actions.syncNow()
        if (!mountedRef.current) return
        loadedSpaceKeyRef.current = ''
        setSyncEpoch(n => n + 1)
      }
      if (firstError !== undefined && okCount === 0) {
        setFeedback({ text: firstError, isError: true })
      } else if (okCount > 0 && failCount > 0) {
        setFeedback({
          text: t('wb.kb.uploadPartialFail', {
            ok: okCount,
            failed: failCount,
            error: firstError ?? t('wb.kb.uploadFail'),
          }),
          isError: true,
        })
      } else if (okCount > 0) {
        const key = directCount === okCount ? 'wb.kb.uploadOk' : 'wb.kb.submitOk'
        setFeedback({ text: t(key, { count: okCount }), isError: false })
      }
    } finally {
      if (mountedRef.current) setUploading(false)
    }
  }

  const handleCreateFolderSubmit = async () => {
    if (actions?.createFolder === undefined || activeSpace === null || dialogBusy) return
    const trimmed = newFolderName.trim()
    if (trimmed === '') {
      setModalError(t('wb.kb.renameEmpty'))
      return
    }
    if (trimmed.includes('\\')) {
      setModalError(t('wb.kb.folderInvalidPath'))
      return
    }
    const stripped = trimmed.replace(/^\/+|\/+$/g, '')
    if (stripped === '') {
      setModalError(t('wb.kb.renameEmpty'))
      return
    }
    const segments = stripped.split('/')
    if (segments.some(seg => validateSingleSegmentName(seg) !== null || seg.trim() !== seg)) {
      setModalError(t('wb.kb.folderInvalidPath'))
      return
    }
    const cleanRelative = segments.join('/')
    const fullPath = selectedFolder !== '' ? `${selectedFolder}/${cleanRelative}` : cleanRelative
    if (fullPath.length > 240) {
      setModalError(t('wb.kb.folderInvalidPath'))
      return
    }
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = await actions.createFolder(activeSpace.id, fullPath)
      if (!mountedRef.current) return
      if (!res.ok) {
        setModalError(res.error ?? t('wb.kb.folderCreateFail'))
        return
      }
      setNewFolderOpen(false)
      setNewFolderName('')
      setModalError(null)
      loadedSpaceKeyRef.current = ''
      setSyncEpoch(n => n + 1)
      setFeedback({ text: t('wb.kb.folderCreated', { path: res.path ?? fullPath }), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const handleRenameSubmit = async () => {
    if (renameDialog === null || activeSpace === null || dialogBusy) return
    const segErr = validateSingleSegmentName(renameDialog.value)
    if (segErr !== null) {
      setModalError(segErr === 'empty' ? t('wb.kb.renameEmpty') : t('wb.kb.renameInvalidChar'))
      return
    }
    const trimmedName = renameDialog.value.trim()
    if (trimmedName === renameDialog.originalName) {
      setRenameDialog(null)
      return
    }
    const nextPath = renameDialog.parentPath === '' ? trimmedName : `${renameDialog.parentPath}/${trimmedName}`
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = renameDialog.kind === 'folder'
        ? await actions?.renameFolder?.(activeSpace.id, renameDialog.fromPath, nextPath)
        : await actions?.moveDocument?.(activeSpace.id, renameDialog.docId, nextPath, undefined, {
            expectedVersion: renameDialog.expectedVersion,
            ...(renameDialog.expectedRevision !== undefined ? { expectedRevision: renameDialog.expectedRevision } : {}),
          })
      if (!mountedRef.current) return
      if (res === undefined || !res.ok) {
        if (res?.errorCode === 'kb_version_conflict') {
          await actions?.syncNow()
          if (!mountedRef.current) return
          setRenameDialog(null)
          setModalError(null)
          loadedSpaceKeyRef.current = ''
          setSyncEpoch(n => n + 1)
          setFeedback({ text: res.error ?? t('wb.kb.err.versionConflict'), isError: true })
          return
        }
        setModalError(res?.error ?? t('wb.kb.opFail'))
        return
      }
      const kind = renameDialog.kind
      const fromPath = renameDialog.fromPath
      if (kind === 'folder') {
        setSelectedFolder((prev) => {
          if (prev === fromPath) return nextPath
          if (prev.startsWith(`${fromPath}/`)) return `${nextPath}${prev.slice(fromPath.length)}`
          return prev
        })
      }
      setRenameDialog(null)
      setModalError(null)
      loadedSpaceKeyRef.current = ''
      setSyncEpoch(n => n + 1)
      setFeedback({ text: kind === 'folder' ? t('wb.kb.renameFolderOk') : t('wb.kb.renameDocOk'), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const handleDeleteConfirm = async () => {
    if (deleteDialog === null || activeSpace === null || dialogBusy) return
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = deleteDialog.kind === 'doc'
        ? await actions?.deleteDocument?.(activeSpace.id, deleteDialog.docId, {
            expectedVersion: deleteDialog.expectedVersion,
            ...(deleteDialog.expectedRevision !== undefined ? { expectedRevision: deleteDialog.expectedRevision } : {}),
          })
        : await actions?.deleteFolder?.(activeSpace.id, deleteDialog.path, deleteDialog.recursive)
      if (!mountedRef.current) return
      if (res === undefined || !res.ok) {
        if (res?.errorCode === 'kb_version_conflict') {
          await actions?.syncNow()
          if (!mountedRef.current) return
          setDeleteDialog(null)
          setModalError(null)
          loadedSpaceKeyRef.current = ''
          setSyncEpoch(n => n + 1)
          setFeedback({ text: res.error ?? t('wb.kb.err.versionConflict'), isError: true })
          return
        }
        setModalError(res?.error ?? t('wb.kb.opFail'))
        return
      }
      const kind = deleteDialog.kind
      if (kind === 'folder') {
        const deletedPath = deleteDialog.path
        const parentPath = deletedPath.includes('/') ? deletedPath.slice(0, deletedPath.lastIndexOf('/')) : ''
        setSelectedFolder((prev) => (prev === deletedPath || prev.startsWith(`${deletedPath}/`) ? parentPath : prev))
      } else {
        await actions?.syncNow()
      }
      setDeleteDialog(null)
      loadedSpaceKeyRef.current = ''
      setSyncEpoch(n => n + 1)
      setFeedback({ text: kind === 'doc' ? t('wb.kb.deleteDocOk') : t('wb.kb.deleteFolderOk'), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const closeSharersDialog = () => {
    sharersRequestIdRef.current = (sharersRequestIdRef.current ?? 0) + 1
    setSharersDialog(null)
  }

  const openSharersDialog = async (pathPrefix: string) => {
    if (activeSpace === null || actions?.listSpaceMembers === undefined || actions?.listFolderPermissions === undefined) return
    const reqId = (sharersRequestIdRef.current ?? 0) + 1
    sharersRequestIdRef.current = reqId
    const requestSpaceId = activeSpace.id
    setSharersDialog({ spaceId: requestSpaceId, pathPrefix, members: [], selectedIds: new Set<string>(), query: '', loading: true })
    try {
      const [membersRes, permsRes] = await Promise.all([
        actions.listSpaceMembers(requestSpaceId),
        actions.listFolderPermissions(requestSpaceId),
      ])
      if (!mountedRef.current || reqId !== sharersRequestIdRef.current || activeSpaceIdRef.current !== requestSpaceId) return
      if (!membersRes.ok || !permsRes.ok) {
        setSharersDialog(null)
        setFeedback({ text: membersRes.error ?? permsRes.error ?? t('wb.kb.sharersLoadFail'), isError: true })
        return
      }
      const perms = permsRes.permissions ?? []
      setFolderPerms(perms)
      const normPrefix = normalizeKbPrefix(pathPrefix)
      const selectedIds = new Set<string>()
      for (const p of perms) {
        if (p.targetType === 'user' && p.permission === 'maintain' && normalizeKbPrefix(p.pathPrefix) === normPrefix) {
          selectedIds.add(p.targetId)
        }
      }
      setSharersDialog({
        spaceId: requestSpaceId,
        pathPrefix,
        members: membersRes.members ?? [],
        selectedIds,
        query: '',
        loading: false,
      })
    } catch (err) {
      if (!mountedRef.current || reqId !== sharersRequestIdRef.current || activeSpaceIdRef.current !== requestSpaceId) return
      setSharersDialog(null)
      setFeedback({ text: err instanceof Error ? err.message : t('wb.kb.sharersLoadFail'), isError: true })
    }
  }

  const handleSaveSharers = async () => {
    if (sharersDialog === null || actions?.setFolderSharers === undefined || dialogBusy) return
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = await actions.setFolderSharers(sharersDialog.spaceId, sharersDialog.pathPrefix, [...sharersDialog.selectedIds])
      if (!mountedRef.current) return
      if (!res.ok) {
        setModalError(res.error ?? t('wb.kb.opFail'))
        return
      }
      sharersRequestIdRef.current = (sharersRequestIdRef.current ?? 0) + 1
      setSharersDialog(null)
      setModalError(null)
      setSyncEpoch(n => n + 1)
      setFeedback({ text: t('wb.kb.sharersSaved'), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const handleReviewSubmission = async (sub: WorkbenchKnowledgeSubmission, decision: 'approve' | 'reject') => {
    if (actions?.reviewSubmission === undefined || busySubActionId !== null) return
    setBusySubActionId(sub.id)
    setFeedback(null)
    const note = (reviewNotes[sub.id] ?? '').trim()
    try {
      const res = await actions.reviewSubmission(sub.id, decision, note !== '' ? note : undefined)
      if (!mountedRef.current) return
      if (!res.ok) {
        setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
        return
      }
      if (decision === 'approve') {
        await actions.syncNow()
        loadedSpaceKeyRef.current = ''
        setSyncEpoch(n => n + 1)
      }
      setFeedback({ text: decision === 'approve' ? t('wb.kb.approvedOk') : t('wb.kb.rejectedOk'), isError: false })
      await reloadSubmissions('reviews')
    } finally {
      if (mountedRef.current) setBusySubActionId(null)
    }
  }

  const handleWithdrawSubmission = async (sub: WorkbenchKnowledgeSubmission) => {
    if (actions?.withdrawSubmission === undefined || busySubActionId !== null) return
    setBusySubActionId(sub.id)
    setFeedback(null)
    try {
      const res = await actions.withdrawSubmission(sub.id)
      if (!mountedRef.current) return
      if (!res.ok) {
        setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
        return
      }
      setFeedback({ text: t('wb.kb.withdrawOk'), isError: false })
      await reloadSubmissions('mine')
    } finally {
      if (mountedRef.current) setBusySubActionId(null)
    }
  }

  const handleDownload = async (spaceId: string, relPath: string) => {
    if (actions === undefined || busyDownloadPath !== null) return
    setBusyDownloadPath(relPath)
    setFeedback(null)
    try {
      const res = await actions.downloadDocument(spaceId, relPath)
      if (!mountedRef.current) return
      if (!res.ok || res.file === undefined) {
        setFeedback({ text: res.error ?? t('wb.kb.downloadFail'), isError: true })
        return
      }
      triggerBrowserDownload(res.file.fileName, res.file.base64, res.file.mimeType)
    } catch (err) {
      if (!mountedRef.current) return
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      if (mountedRef.current) setBusyDownloadPath(null)
    }
  }

  const focusTreeItem = (el: FocusTargetLike | null, delta: number) => {
    const container = treeRef.current as unknown as ContainerLike | null
    if (container === null || typeof container.querySelectorAll !== 'function') return
    const items = Array.from(container.querySelectorAll('[role="treeitem"]'))
    const idx = items.indexOf(el as FocusTargetLike)
    if (idx < 0) return
    const next = items[idx + delta]
    next?.focus?.()
  }

  const renderTreeRows = (node: WorkbenchKbTreeNode): ReactNode[] => {
    const isExpanded = expanded.has(node.path)
    const isActive = selectedFolder === node.path
    const hasChildren = node.children.length > 0
    const label = node.path === '' ? t('wb.kb.root') : node.name
    const rows: ReactNode[] = [
      <div
        key={`dir:${node.path}`}
        role="treeitem"
        aria-selected={isActive ? 'true' : 'false'}
        aria-expanded={hasChildren ? (isExpanded ? 'true' : 'false') : undefined}
        className={`dsh_wb_kb_treeRow ${isActive ? 'is-active' : ''}`}
        tabIndex={0}
        onClick={() => { selectFolder(node.path, false) }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            selectFolder(node.path, false)
            return
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            focusTreeItem(e.currentTarget as unknown as FocusTargetLike, 1)
            return
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            focusTreeItem(e.currentTarget as unknown as FocusTargetLike, -1)
            return
          }
          if (e.key === 'ArrowRight' && hasChildren) {
            e.preventDefault()
            if (!isExpanded) toggleExpand(node.path)
            else focusTreeItem(e.currentTarget as unknown as FocusTargetLike, 1)
            return
          }
          if (e.key === 'ArrowLeft') {
            e.preventDefault()
            if (hasChildren && isExpanded) {
              toggleExpand(node.path)
            } else if (node.path !== '') {
              const parentPath = node.path.split('/').slice(0, -1).join('/')
              selectFolder(parentPath, false)
            }
          }
        }}
      >
        {node.depth > 0 && (
          <span className="dsh_wb_kb_guides" aria-hidden="true">
            {Array.from({ length: node.depth }, (_, i) => <span key={i} className="dsh_wb_kb_guide" />)}
          </span>
        )}
        {hasChildren ? (
          <span
            className="dsh_wb_kb_toggle"
            aria-hidden="true"
            onClick={(e) => {
              e.stopPropagation()
              toggleExpand(node.path)
            }}
          >
            <ChevronGlyph expanded={isExpanded} />
          </span>
        ) : <span className="dsh_wb_kb_toggleGap" />}
        <FolderGlyph open={hasChildren && isExpanded} />
        <span className="dsh_wb_kb_treeLabel">{label}</span>
        {node.path !== '' && activeIsManager && actions?.setFolderSharers !== undefined && (() => {
          const count = sharersCountByFolder.get(normalizeKbPrefix(node.path)) ?? 0
          const tooltipLabel = count > 0 ? t('wb.kb.sharersCount', { n: count }) : t('wb.kb.sharers')
          const ariaLabel = `${tooltipLabel}: ${node.path}`
          return (
            <Tooltip label={tooltipLabel} side="top">
              <button
                type="button"
                className={`dsh_wb_kb_treeAction ${count > 0 ? 'has-count' : ''}`}
                aria-label={ariaLabel}
                onClick={(e) => {
                  e.stopPropagation()
                  void openSharersDialog(node.path)
                }}
              >
                <UsersGlyph />
                {count > 0 && <span>{count}</span>}
              </button>
            </Tooltip>
          )
        })()}
        <span className="dsh_wb_kb_treeCount">{node.totalDocCount}</span>
      </div>,
    ]
    if (hasChildren && isExpanded) {
      for (const child of node.children) {
        rows.push(...renderTreeRows(child))
      }
    }
    return rows
  }

  const canCreateSpace = creationPolicy?.enabled === true && actions?.createSpace !== undefined
  const createMaxSpaces = creationPolicy?.maxSpacesPerCreator ?? 0
  const createUsedSpaces = creationPolicy?.createdCount ?? 0
  const createQuotaReached = createMaxSpaces > 0 && createUsedSpaces >= createMaxSpaces

  const handleCloseSpaceModal = useCallback(() => {
    setSpaceModal(null)
  }, [])
  const handleOpenArchiveModal = useCallback((space: WorkbenchKnowledgeSpace) => {
    setSpaceModal({ kind: 'archive', space })
  }, [])
  const handleSpaceCreated = useCallback((created: WorkbenchKnowledgeSpace) => {
    setSpaceModal(null)
    setSelectedSpaceId(created.id)
    setSelectedFolder('')
    setSearch('')
    setViewMode('files')
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.createdOk', { name: created.name }), isError: false })
  }, [t])
  const handleSpaceUpdated = useCallback(() => {
    setSpaceModal(null)
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.spaceSettingsSaved'), isError: false })
  }, [t])
  const handleSpaceArchived = useCallback((archived: WorkbenchKnowledgeSpace) => {
    setSpaceModal(null)
    setSelectedSpaceId(prev => (prev === archived.id ? null : prev))
    setSelectedFolder('')
    setSearch('')
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.archivedOk', { name: archived.name }), isError: false })
  }, [t])
  const handleSpaceMembersSaved = useCallback(() => {
    setSpaceModal(null)
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.spaceMembersSaved'), isError: false })
  }, [t])
  const handleCloseMoveModal = useCallback(() => {
    setMoveDialog(null)
  }, [])
  const handleMoveConflict = useCallback((message: string) => {
    setMoveDialog(null)
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: message, isError: true })
  }, [])
  const handleMovedItem = useCallback((result: WorkbenchKbMoveResult) => {
    setMoveDialog(null)
    if (result.kind === 'folder') {
      const fromPath = result.fromPath
      const parentPath = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : ''
      setSelectedFolder((prev) => {
        if (prev === fromPath || prev.startsWith(`${fromPath}/`)) {
          if (result.crossSpace) return parentPath
          return prev === fromPath ? result.toPath : `${result.toPath}${prev.slice(fromPath.length)}`
        }
        return prev
      })
    }
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({
      text: result.crossSpace
        ? t('wb.kb.movedCrossSpaceOk', { space: result.targetSpaceName, path: result.toPath })
        : result.kind === 'folder'
          ? t('wb.kb.moveFolderOk')
          : t('wb.kb.moveDocOk'),
      isError: false,
    })
  }, [t])

  if (!available) {
    return (
      <div className="dsh_wb_empty">
        <p>{t('wb.kb.unavailable')}</p>
      </div>
    )
  }

  const statusNotices = (
    <>
      {hasAuthError && (
        <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
          <span>{t('wb.kb.authError')}</span>
          <button
            type="button"
            className="dsh_wb_btn"
            disabled={syncing || syncBusy}
            onClick={() => { void handleSync() }}
          >
            {syncing || syncBusy ? t('wb.syncing') : t('wb.kb.syncNow')}
          </button>
        </div>
      )}
      {feedback !== null && (
        <div className={`dsh_wb_notice ${feedback.isError ? 'is-err' : 'is-ok'}`} role={feedback.isError ? 'alert' : 'status'}>
          {feedback.text}
        </div>
      )}
    </>
  )

  const spaceManageModals = (
    <KnowledgeSpaceModals
      modal={spaceModal}
      spaces={spaces}
      creationPolicy={creationPolicy}
      actions={actions}
      t={t}
      onClose={handleCloseSpaceModal}
      onOpenArchive={handleOpenArchiveModal}
      onCreated={handleSpaceCreated}
      onUpdated={handleSpaceUpdated}
      onArchived={handleSpaceArchived}
      onMembersSaved={handleSpaceMembersSaved}
    />
  )

  if (spaces.length === 0) {
    return (
      <div className="dsh_wb_kb_wrap">
        {statusNotices}
        <div className="dsh_wb_empty">
          <p>{t('wb.kb.emptySpaces')}</p>
          <div className="dsh_wb_kb_emptyActions">
            {canCreateSpace && (
              <button
                type="button"
                className="dsh_wb_btn is-primary"
                disabled={createQuotaReached}
                onClick={() => setSpaceModal({ kind: 'create' })}
              >
                {t('wb.kb.createSpace')}
              </button>
            )}
            <button type="button" className="dsh_wb_btn" disabled={syncing || syncBusy} onClick={() => { void handleSync() }}>
              {syncing || syncBusy ? t('wb.syncing') : t('wb.kb.syncNow')}
            </button>
          </div>
          {canCreateSpace && createQuotaReached && (
            <p className="dsh_wb_kb_fieldHint">{t('wb.kb.quotaReached', { used: createUsedSpaces, max: createMaxSpaces })}</p>
          )}
        </div>
        {spaceManageModals}
      </div>
    )
  }

  return (
    <div className="dsh_wb_kb_wrap">
      {statusNotices}

      <div className="dsh_wb_kb_browser">
        <aside className="dsh_wb_kb_sidebar">
          <div className="dsh_wb_kb_sideHead">
            <span className="dsh_wb_kb_sideTitle">{t('wb.kb.spaces')}</span>
            <div className="dsh_wb_kb_sideHeadBtns">
              {canCreateSpace && (
                <Tooltip
                  label={createQuotaReached ? t('wb.kb.quotaReached', { used: createUsedSpaces, max: createMaxSpaces }) : t('wb.kb.createSpace')}
                  side="top"
                >
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    aria-label={t('wb.kb.createSpace')}
                    aria-disabled={createQuotaReached ? 'true' : undefined}
                    onClick={() => { if (!createQuotaReached) setSpaceModal({ kind: 'create' }) }}
                  >
                    {t('wb.kb.createSpaceShort')}
                  </button>
                </Tooltip>
              )}
              <button type="button" className="dsh_wb_btn" disabled={syncing || syncBusy} onClick={() => { void handleSync() }}>
                {syncing || syncBusy ? t('wb.syncing') : t('wb.kb.syncNow')}
              </button>
            </div>
          </div>

          <div className="dsh_wb_kb_spaceList">
            {spaces.map((space) => {
              const selected = activeSpace?.id === space.id
              return (
                <div key={space.id} className={`dsh_wb_kb_spaceItem ${selected ? 'is-active' : ''}`}>
                  <button
                    type="button"
                    className="dsh_wb_kb_spaceSelect"
                    aria-pressed={selected ? 'true' : 'false'}
                    onClick={() => {
                      if (activeSpace?.id !== space.id) {
                        setSelectedSpaceId(space.id)
                        setSelectedFolder('')
                        setSearch('')
                        closePreview()
                      }
                    }}
                  >
                    <div className="dsh_wb_kb_spaceTop">
                      <span className="dsh_wb_kb_spaceName">{space.name}</span>
                    </div>
                    <div className="dsh_wb_kb_spaceMeta">
                      <span className="dsh_wb_mono">{space.slug}</span>
                      <span className={space.status === 'error' || space.status === 'auth_error' ? 'dsh_wb_kb_statusErr' : undefined}>
                        {t(`wb.kb.status.${space.status}`)}
                      </span>
                    </div>
                    <div className="dsh_wb_kb_spaceTags">
                      <span className="dsh_wb_badge">
                        {space.spaceType === 'project' ? t('wb.kb.spaceType.project') : t('wb.kb.spaceType.department')}
                      </span>
                      <span className={`dsh_wb_badge ${space.isManager === true ? 'is-ok' : ''}`}>
                        {space.isManager === true
                          ? t('wb.kb.role.manager')
                          : space.permission === 'maintain'
                            ? t('wb.kb.role.maintain')
                            : t('wb.kb.role.read')}
                      </span>
                    </div>
                  </button>
                  {space.syncPolicy === 'optional' && (
                    <div className="dsh_wb_kb_spaceFoot">
                      <button
                        type="button"
                        className="dsh_wb_kb_linkBtn"
                        disabled={busySubSpaceId === space.id}
                        onClick={() => { void handleToggleSubscription(space) }}
                      >
                        {space.subscribed ? t('wb.kb.unsubscribe') : t('wb.kb.subscribe')}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          <div className="dsh_wb_kb_treeWrap">
            <div className="dsh_wb_kb_treeTitle">{t('wb.kb.folderTree')}</div>
            <div ref={treeRef} className="dsh_wb_kb_tree" role="tree" aria-label={t('wb.kb.folderTree')}>
              {renderTreeRows(tree.root)}
            </div>
          </div>
        </aside>

        <section className="dsh_wb_kb_main">
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            className="dsh_wb_hiddenInput"
            onChange={(e) => {
              const files = e.target.files
              void handleUploadFiles(files)
              e.target.value = ''
            }}
          />

          {(() => {
            const hasViewTabs = actions?.listSubmissions !== undefined
            const hasSharersBtn = selectedFolder !== '' && activeIsManager && actions?.setFolderSharers !== undefined
            const hasMembersBtn = activeSpace !== null && activeIsManager && activeSpace.spaceType === 'project' && actions?.updateSpaceMembers !== undefined
            const hasSettingsBtn = activeSpace !== null && activeIsManager && actions?.updateSpace !== undefined
            const hasToolbarBtns = viewMode === 'files' && (hasMembersBtn || hasSettingsBtn || hasSharersBtn || canCreateInCurrentFolder || canUploadInCurrentFolder)
            if (!hasViewTabs && !hasToolbarBtns) return null
            return (
              <div className="dsh_wb_kb_viewBar">
                {hasViewTabs ? (
                  <div className="dsh_wb_kb_viewTabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'files' ? 'true' : 'false'}
                      className={`dsh_wb_filterPill ${viewMode === 'files' ? 'is-active' : ''}`}
                      onClick={() => { setViewMode('files') }}
                    >
                      {t('wb.kb.viewMode.files')}
                    </button>
                    {activeCanMaintain && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === 'reviews' ? 'true' : 'false'}
                        className={`dsh_wb_filterPill ${viewMode === 'reviews' ? 'is-active' : ''}`}
                        onClick={() => { setViewMode('reviews') }}
                      >
                        {t('wb.kb.viewMode.reviews')}
                      </button>
                    )}
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'mine' ? 'true' : 'false'}
                      className={`dsh_wb_filterPill ${viewMode === 'mine' ? 'is-active' : ''}`}
                      onClick={() => { setViewMode('mine') }}
                    >
                      {t('wb.kb.viewMode.mine')}
                    </button>
                  </div>
                ) : <div />}
                {hasToolbarBtns && (
                  <div className="dsh_wb_kb_toolbarBtns">
                    {hasMembersBtn && activeSpace !== null && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { setSpaceModal({ kind: 'members', space: activeSpace }) }}
                      >
                        {t('wb.kb.spaceMembers')}
                      </button>
                    )}
                    {hasSettingsBtn && activeSpace !== null && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { setSpaceModal({ kind: 'settings', space: activeSpace }) }}
                      >
                        {t('wb.kb.spaceSettings')}
                      </button>
                    )}
                    {hasSharersBtn && (() => {
                      const currentSharerCount = sharersCountByFolder.get(normalizeKbPrefix(selectedFolder)) ?? 0
                      return (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          onClick={() => { void openSharersDialog(selectedFolder) }}
                        >
                          {currentSharerCount > 0 ? t('wb.kb.sharersCount', { n: currentSharerCount }) : t('wb.kb.sharers')}
                        </button>
                      )
                    })()}
                    {canCreateInCurrentFolder && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => {
                          setNewFolderName('')
                          setNewFolderOpen(true)
                        }}
                      >
                        {t('wb.kb.newFolder')}
                      </button>
                    )}
                    {canUploadInCurrentFolder && (
                      <button
                        type="button"
                        className="dsh_wb_btn is-primary"
                        disabled={uploading}
                        onClick={() => { uploadInputRef.current?.click() }}
                      >
                        {uploading ? t('wb.kb.uploading') : (uploadCurrentIsDirect ? t('wb.kb.upload') : t('wb.kb.submitUpload'))}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })()}

          {viewMode === 'files' ? (
            <>
              <div className="dsh_wb_kb_toolbar">
                <nav className="dsh_wb_kb_crumbs" aria-label={t('wb.kb.currentFolder')}>
                  {breadcrumbs.map((crumb, idx) => (
                    <span key={crumb.path || 'root'} className="dsh_wb_kb_crumbSeg">
                      {idx > 0 && <span className="dsh_wb_kb_crumbSep">/</span>}
                      {idx === breadcrumbs.length - 1
                        ? <span className="dsh_wb_kb_crumbCurrent">{crumb.label}</span>
                        : (
                          <button type="button" className="dsh_wb_kb_crumbBtn" onClick={() => { selectFolder(crumb.path, false) }}>
                            {crumb.label}
                          </button>
                        )}
                    </span>
                  ))}
                </nav>
                <div className="dsh_wb_searchWrap dsh_wb_kb_search">
                  <span className="dsh_wb_searchIcon"><SearchIcon size={14} /></span>
                  <input
                    type="search"
                    className="dsh_wb_input has-icon"
                    value={searchInput}
                    placeholder={t('wb.kb.searchPlaceholder')}
                    aria-label={t('wb.kb.searchPlaceholder')}
                    onChange={(e) => { setSearchInput(e.target.value) }}
                  />
                </div>
              </div>

              {activeSpace !== null && !hasAuthError && (activeSpace.status === 'error' || activeSpace.status === 'locked') && (
                <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
                  <span>
                    {activeSpace.status === 'locked'
                      ? t('wb.kb.syncLockedBanner', { count: activeSpace.lockedFilesCount ?? activeSpace.lockedFiles?.length ?? 1 })
                      : t('wb.kb.syncErrorBanner', { detail: activeSpace.lastError ?? t('wb.kb.status.error') })}
                  </span>
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    disabled={syncing || syncBusy}
                    onClick={() => { void handleSync() }}
                  >
                    {syncing || syncBusy ? t('wb.syncing') : t('wb.kb.syncNow')}
                  </button>
                </div>
              )}

              {docsError !== null && (
                <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
                  <span>{docsError}</span>
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    onClick={() => {
                      loadedSpaceKeyRef.current = ''
                      setSyncEpoch(n => n + 1)
                    }}
                  >
                    {t('wb.kb.retry')}
                  </button>
                </div>
              )}

              {docsLoading ? (
                <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
              ) : visibleEntries.folders.length === 0 && visibleEntries.files.length === 0 ? (
                <div className="dsh_wb_empty">{search.trim() !== '' ? t('wb.kb.noSearchMatch') : t('wb.kb.emptyFolder')}</div>
              ) : (
                <div className="dsh_wb_kb_list">
                  {visibleEntries.folders.map((folder) => {
                    const folderMaintained = canMaintainWorkbenchPath(activeSpace, folder.path, knownFilePaths)
                    const sharerCount = sharersCountByFolder.get(normalizeKbPrefix(folder.path)) ?? 0
                    return (
                      <div key={`row-dir:${folder.path}`} className="dsh_wb_kb_row">
                        <button
                          type="button"
                          className="dsh_wb_kb_rowMainBtn"
                          onClick={() => { selectFolder(folder.path, true) }}
                        >
                          <span className="dsh_wb_kb_rowIcon"><FolderGlyph /></span>
                          <div className="dsh_wb_kb_rowMain">
                            <span className="dsh_wb_kb_rowTitle">{folder.name}</span>
                            <span className="dsh_wb_kb_rowSub">{t('wb.kb.fileCount', { n: folder.totalDocCount })}</span>
                          </div>
                          <ChevronGlyph expanded={false} />
                        </button>
                        {(activeIsManager || folderMaintained) && (
                          <div className="dsh_wb_kb_rowActions">
                            {activeIsManager && actions?.setFolderSharers !== undefined && (
                              <button
                                type="button"
                                className="dsh_wb_btn"
                                onClick={() => { void openSharersDialog(folder.path) }}
                              >
                                {sharerCount > 0 ? t('wb.kb.sharersCount', { n: sharerCount }) : t('wb.kb.sharers')}
                              </button>
                            )}
                            {folderMaintained && actions?.renameFolder !== undefined && (
                              <>
                                <button
                                  type="button"
                                  className="dsh_wb_btn"
                                  onClick={() => {
                                    const parentPath = folder.path.includes('/') ? folder.path.slice(0, folder.path.lastIndexOf('/')) : ''
                                    setRenameDialog({ kind: 'folder', fromPath: folder.path, parentPath, originalName: folder.name, value: folder.name })
                                  }}
                                >
                                  {t('wb.kb.rename')}
                                </button>
                                <button
                                  type="button"
                                  className="dsh_wb_btn"
                                  onClick={() => { setMoveDialog({ kind: 'folder', fromPath: folder.path, name: folder.name }) }}
                                >
                                  {t('wb.kb.move')}
                                </button>
                              </>
                            )}
                            {folderMaintained && actions?.deleteFolder !== undefined && (
                              <button
                                type="button"
                                className="dsh_wb_btn is-danger"
                                onClick={() => { setDeleteDialog({ kind: 'folder', path: folder.path, recursive: folder.totalDocCount > 0 || folder.children.length > 0 }) }}
                              >
                                {t('wb.kb.delete')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                  {visibleEntries.files.slice(0, visibleCount).map((doc) => {
                    const docMaintained = canMaintainWorkbenchPath(activeSpace, doc.relPath, knownFilePaths)
                    return (
                      <div key={`row-doc:${doc.id}:${doc.relPath}`} className="dsh_wb_kb_row">
                        <button
                          type="button"
                          className="dsh_wb_kb_rowMainBtn"
                          onClick={() => { if (activeSpace !== null) void handleOpenPreview(activeSpace.id, doc) }}
                        >
                          <span className="dsh_wb_kb_rowIcon"><FileGlyph /></span>
                          <div className="dsh_wb_kb_rowMain">
                            <span className="dsh_wb_kb_rowTitle">{doc.title}</span>
                            <span className="dsh_wb_kb_rowSub dsh_wb_mono">
                              {search.trim() !== '' ? doc.relPath : doc.name} · v{doc.version} · {formatBytes(doc.sizeBytes)}
                            </span>
                          </div>
                        </button>
                        <div className="dsh_wb_kb_rowActions">
                          <button
                            type="button"
                            className="dsh_wb_btn"
                            onClick={() => { if (activeSpace !== null) void handleOpenPreview(activeSpace.id, doc) }}
                          >
                            {t('wb.kb.view')}
                          </button>
                          <button
                            type="button"
                            className="dsh_wb_btn"
                            disabled={busyDownloadPath === doc.relPath}
                            onClick={() => { if (activeSpace !== null) void handleDownload(activeSpace.id, doc.relPath) }}
                          >
                            {busyDownloadPath === doc.relPath ? t('wb.kb.downloading') : t('wb.kb.download')}
                          </button>
                          {docMaintained && actions?.moveDocument !== undefined && (
                            <>
                              <button
                                type="button"
                                className="dsh_wb_btn"
                                onClick={() => {
                                  const parentPath = doc.relPath.includes('/') ? doc.relPath.slice(0, doc.relPath.lastIndexOf('/')) : ''
                                  const fileName = doc.relPath.split('/').at(-1) ?? doc.name
                                  setRenameDialog({
                                    kind: 'doc',
                                    docId: doc.id,
                                    fromPath: doc.relPath,
                                    parentPath,
                                    originalName: fileName,
                                    value: fileName,
                                    expectedVersion: doc.version,
                                    ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
                                  })
                                }}
                              >
                                {t('wb.kb.rename')}
                              </button>
                              <button
                                type="button"
                                className="dsh_wb_btn"
                                onClick={() => {
                                  const fileName = doc.relPath.split('/').at(-1) ?? doc.name
                                  setMoveDialog({
                                    kind: 'doc',
                                    docId: doc.id,
                                    fromPath: doc.relPath,
                                    name: fileName,
                                    expectedVersion: doc.version,
                                    ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
                                  })
                                }}
                              >
                                {t('wb.kb.move')}
                              </button>
                            </>
                          )}
                          {docMaintained && actions?.deleteDocument !== undefined && (
                            <button
                              type="button"
                              className="dsh_wb_btn is-danger"
                              onClick={() => {
                                setDeleteDialog({
                                  kind: 'doc',
                                  docId: doc.id,
                                  name: doc.relPath,
                                  expectedVersion: doc.version,
                                  ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
                                })
                              }}
                            >
                              {t('wb.kb.delete')}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                  {visibleEntries.files.length > visibleCount && (
                    <div className="dsh_wb_kb_row">
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { setVisibleCount(prev => prev + LIST_PAGE_SIZE) }}
                      >
                        {t('wb.kb.showMore', { shown: visibleCount, total: visibleEntries.files.length })}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : submissionsLoading ? (
            <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
          ) : submissions.length === 0 ? (
            <div className="dsh_wb_empty">
              {viewMode === 'reviews' ? t('wb.kb.reviewsEmpty') : t('wb.kb.mySubmissionsEmpty')}
            </div>
          ) : (
            <div className="dsh_wb_kb_list">
              {submissions.map((sub) => {
                const badgeCls = sub.status === 'approved' ? 'is-ok' : sub.status === 'rejected' ? 'is-err' : ''
                return (
                  <div key={sub.id} className="dsh_wb_kb_subCard">
                    <div className="dsh_wb_kb_subHead">
                      <span className="dsh_wb_kb_subTitle">{sub.title}</span>
                      <span className={`dsh_wb_badge ${badgeCls}`}>{t(`wb.kb.subStatus.${sub.status}`)}</span>
                    </div>
                    <div className="dsh_wb_kb_rowSub dsh_wb_mono">
                      {[sub.spaceName, sub.relPath, formatBytes(sub.sizeBytes), sub.userName].filter(Boolean).join(' · ')}
                    </div>
                    {sub.note !== undefined && sub.note !== '' && (
                      <div className="dsh_wb_cardDesc">{sub.note}</div>
                    )}
                    {sub.reviewNote !== undefined && sub.reviewNote !== '' && (
                      <div className="dsh_wb_cardDesc">{t('wb.kb.subReviewNote', { note: sub.reviewNote })}</div>
                    )}
                    <div className="dsh_wb_kb_rowActions">
                      {actions?.previewSubmission !== undefined && (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          onClick={() => { void handlePreviewSubmission(sub) }}
                        >
                          {t('wb.kb.view')}
                        </button>
                      )}
                      {actions?.downloadSubmission !== undefined && (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyDownloadPath === `sub:${sub.id}`}
                          onClick={() => { void handleDownloadSubmission(sub.id) }}
                        >
                          {busyDownloadPath === `sub:${sub.id}` ? t('wb.kb.downloading') : t('wb.kb.download')}
                        </button>
                      )}
                      {viewMode === 'mine' && sub.status === 'pending' && actions?.withdrawSubmission !== undefined && (
                        <button
                          type="button"
                          className="dsh_wb_btn is-danger"
                          disabled={busySubActionId !== null}
                          onClick={() => { void handleWithdrawSubmission(sub) }}
                        >
                          {t('wb.kb.withdraw')}
                        </button>
                      )}
                    </div>
                    {viewMode === 'reviews' && sub.status === 'pending' && actions?.reviewSubmission !== undefined && (
                      <div className="dsh_wb_kb_subReviewRow">
                        <input
                          type="text"
                          className="dsh_wb_input"
                          value={reviewNotes[sub.id] ?? ''}
                          placeholder={t('wb.kb.reviewNotePlaceholder')}
                          aria-label={t('wb.kb.reviewNotePlaceholder')}
                          onChange={(e) => { setReviewNotes(prev => ({ ...prev, [sub.id]: e.target.value })) }}
                        />
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busySubActionId !== null}
                          onClick={() => { void handleReviewSubmission(sub, 'reject') }}
                        >
                          {t('wb.kb.reject')}
                        </button>
                        <button
                          type="button"
                          className="dsh_wb_btn is-primary"
                          disabled={busySubActionId !== null}
                          onClick={() => { void handleReviewSubmission(sub, 'approve') }}
                        >
                          {t('wb.kb.approve')}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>

      {previewOpen && (
        <div
          className="dsh_wb_modalBackdrop is-drawer"
          role="presentation"
          onClick={closePreview}
        >
          <div
            ref={modalRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="dsh-wb-kb-preview-title"
            className="dsh_wb_modalCard dsh_wb_drawerCard dsh_wb_kb_modal"
            onClick={(e) => { e.stopPropagation() }}
          >
            <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
              <div className="dsh_wb_kb_modalTitleWrap">
                <h3 id="dsh-wb-kb-preview-title" className="dsh_wb_modalTitle">{previewData?.fileName ?? t('wb.kb.previewTitle')}</h3>
                {previewData !== null && (
                  <span className="dsh_wb_kb_modalSub dsh_wb_mono">
                    {previewData.relPath} · {formatBytes(previewData.sizeBytes)}
                  </span>
                )}
              </div>
              <Tooltip label={t('wb.kb.close')}>
                <button type="button" className="dsh_wb_kb_iconClose" aria-label={t('wb.kb.close')} onClick={closePreview}>
                  <CloseGlyph />
                </button>
              </Tooltip>
            </div>
            <div className="dsh_wb_modalBody dsh_wb_kb_modalBody">
              {previewLoading && <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>}
              {!previewLoading && previewError !== null && (
                <div className="dsh_wb_notice is-err" role="alert">{previewError}</div>
              )}
              {!previewLoading && previewData !== null && previewData.kind === 'markdown' && (
                <MarkdownPreview
                  text={previewData.text ?? ''}
                  truncatedNotice={t('wb.kb.textTruncated', { max: MARKDOWN_PREVIEW_MAX_LINES })}
                />
              )}
              {!previewLoading && previewData !== null && previewData.kind === 'csv' && (() => {
                const { rows, truncated, colsTruncated } = parseCsvRows(previewData.text ?? '', previewData.relPath.toLowerCase().endsWith('.tsv') ? '\t' : ',')
                const header = rows[0] ?? []
                const rawBody = rows.slice(1, CSV_PREVIEW_MAX_ROWS + 1)
                const colCount = Math.min(CSV_PREVIEW_MAX_COLS, Math.max(header.length, ...rawBody.map(r => r.length), 0))
                const maxBodyRows = colCount > 0 ? Math.max(1, Math.floor(CSV_PREVIEW_MAX_CELLS / colCount)) : CSV_PREVIEW_MAX_ROWS
                const body = rawBody.slice(0, maxBodyRows)
                const cellsTruncated = colsTruncated || rawBody.length > maxBodyRows
                return (
                  <>
                    <div className="dsh_wb_kb_tableWrap">
                      <table className="dsh_wb_kb_table">
                        <thead>
                          <tr>{Array.from({ length: colCount }, (_, i) => <th key={i}>{header[i] ?? ''}</th>)}</tr>
                        </thead>
                        <tbody>
                          {body.map((r, ri) => (
                            <tr key={ri}>{Array.from({ length: colCount }, (_, ci) => <td key={ci}>{r[ci] ?? ''}</td>)}</tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {cellsTruncated ? (
                      <div className="dsh_wb_kb_csvNote">{t('wb.kb.csvColsTruncated', { maxCols: CSV_PREVIEW_MAX_COLS, maxCells: CSV_PREVIEW_MAX_CELLS })}</div>
                    ) : truncated ? (
                      <div className="dsh_wb_kb_csvNote">{t('wb.kb.csvTruncated', { max: CSV_PREVIEW_MAX_ROWS })}</div>
                    ) : null}
                  </>
                )
              })()}
              {!previewLoading && previewData !== null && previewData.kind === 'text' && (() => {
                const allLines = (previewData.text ?? '').replace(/\r\n/g, '\n').split('\n')
                const truncated = allLines.length > TEXT_PREVIEW_MAX_LINES
                const shownLines = truncated ? allLines.slice(0, TEXT_PREVIEW_MAX_LINES) : allLines
                return (
                  <>
                    <div className="dsh_wb_kb_sourceWrap">
                      <pre className="dsh_wb_kb_sourceLines">
                        {shownLines.map((_, i) => String(i + 1)).join('\n')}
                      </pre>
                      <pre className="dsh_wb_kb_sourceCode">{shownLines.join('\n')}</pre>
                    </div>
                    {truncated && (
                      <div className="dsh_wb_kb_csvNote">{t('wb.kb.textTruncated', { max: TEXT_PREVIEW_MAX_LINES })}</div>
                    )}
                  </>
                )
              })()}
              {!previewLoading && previewData !== null && previewData.kind === 'image' && previewData.dataUrl !== undefined && (
                <div className="dsh_wb_kb_imageWrap">
                  <img
                    className="dsh_wb_kb_image"
                    src={previewData.dataUrl}
                    alt={previewData.fileName}
                  />
                </div>
              )}
              {!previewLoading && previewData !== null && previewData.kind === 'pdf' && pdfBlobUrl !== null && (
                <iframe
                  className="dsh_wb_kb_pdf"
                  title={previewData.fileName}
                  src={pdfBlobUrl}
                />
              )}
              {!previewLoading && previewData !== null && previewData.kind === 'unsupported' && (
                <div className="dsh_wb_empty">
                  <p>{previewData.reason === 'too_large' ? t('wb.kb.previewTooLarge') : t('wb.kb.previewUnsupported')}</p>
                  <p className="dsh_wb_mono">{previewData.mimeType} · {formatBytes(previewData.sizeBytes)}</p>
                </div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              {previewData !== null && previewSpaceId !== null && (
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  disabled={busyDownloadPath === previewData.relPath}
                  onClick={() => { void handleDownload(previewSpaceId, previewData.relPath) }}
                >
                  {busyDownloadPath === previewData.relPath ? t('wb.kb.downloading') : t('wb.kb.download')}
                </button>
              )}
              {previewData !== null && previewSubmissionId !== null && actions?.downloadSubmission !== undefined && (
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  disabled={busyDownloadPath === `sub:${previewSubmissionId}`}
                  onClick={() => { void handleDownloadSubmission(previewSubmissionId) }}
                >
                  {busyDownloadPath === `sub:${previewSubmissionId}` ? t('wb.kb.downloading') : t('wb.kb.download')}
                </button>
              )}
              <button type="button" className="dsh_wb_btn" onClick={closePreview}>
                {t('wb.kb.close')}
              </button>
            </div>
          </div>
        </div>
      )}

      {newFolderOpen && (
        <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) setNewFolderOpen(false) }}>
          <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-new-folder-title" className="dsh_wb_modalCard dsh_wb_kb_dialog" onClick={(e) => { e.stopPropagation() }}>
            <div className="dsh_wb_modalHeader">
              <h3 id="dsh-wb-kb-new-folder-title" className="dsh_wb_modalTitle">{t('wb.kb.newFolder')}</h3>
            </div>
            <div className="dsh_wb_modalBody">
              <p className="dsh_wb_cardDesc">{t('wb.kb.newFolderPrompt')}</p>
              <input
                type="text"
                className="dsh_wb_input"
                value={newFolderName}
                placeholder={t('wb.kb.folderNamePlaceholder')}
                data-modal-autofocus="true"
                onChange={(e) => {
                  setNewFolderName(e.target.value)
                  setModalError(null)
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') void handleCreateFolderSubmit() }}
              />
              {modalError !== null && (
                <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { setNewFolderOpen(false) }}>
                {t('wb.kb.cancel')}
              </button>
              <button type="button" className="dsh_wb_btn is-primary" disabled={dialogBusy || newFolderName.trim() === ''} onClick={() => { void handleCreateFolderSubmit() }}>
                {t('wb.kb.create')}
              </button>
            </div>
          </div>
        </div>
      )}

      {renameDialog !== null && (() => {
        const trimmedName = renameDialog.value.trim()
        const nameErr = validateSingleSegmentName(renameDialog.value)
        const unchanged = trimmedName === renameDialog.originalName
        const canSaveRename = !dialogBusy && nameErr === null && !unchanged
        return (
          <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) setRenameDialog(null) }}>
            <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-rename-title" className="dsh_wb_modalCard dsh_wb_kb_dialog" onClick={(e) => { e.stopPropagation() }}>
              <div className="dsh_wb_modalHeader">
                <h3 id="dsh-wb-kb-rename-title" className="dsh_wb_modalTitle">
                  {renameDialog.kind === 'folder' ? t('wb.kb.renameFolderTitle') : t('wb.kb.renameDocTitle')}
                </h3>
              </div>
              <div className="dsh_wb_modalBody dsh_wb_formStack">
                <div className="dsh_wb_kb_moveSpaceReadonly">
                  <span className="dsh_wb_kb_moveLabel">{t('wb.kb.renameParentLabel')}</span>
                  <span className="dsh_wb_mono">{renameDialog.parentPath === '' ? t('wb.kb.root') : renameDialog.parentPath}</span>
                </div>
                <label className="dsh_wb_fieldCol">
                  <span>{t('wb.kb.renameNameLabel')}</span>
                  <input
                    type="text"
                    className="dsh_wb_input"
                    value={renameDialog.value}
                    placeholder={renameDialog.originalName}
                    data-modal-autofocus="true"
                    onChange={(e) => {
                      setRenameDialog(prev => (prev !== null ? { ...prev, value: e.target.value } : null))
                      setModalError(null)
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter' && canSaveRename) void handleRenameSubmit() }}
                  />
                </label>
                {nameErr === 'invalid' && (
                  <div className="dsh_wb_notice is-err is-compact" role="alert">{t('wb.kb.renameInvalidChar')}</div>
                )}
                {nameErr !== 'invalid' && modalError !== null && (
                  <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
                )}
              </div>
              <div className="dsh_wb_modalActions">
                <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { setRenameDialog(null) }}>
                  {t('wb.kb.cancel')}
                </button>
                <button type="button" className="dsh_wb_btn is-primary" disabled={!canSaveRename} onClick={() => { void handleRenameSubmit() }}>
                  {t('wb.kb.save')}
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {deleteDialog !== null && (
        <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) setDeleteDialog(null) }}>
          <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-delete-title" className="dsh_wb_modalCard dsh_wb_kb_dialog" onClick={(e) => { e.stopPropagation() }}>
            <div className="dsh_wb_modalHeader">
              <h3 id="dsh-wb-kb-delete-title" className="dsh_wb_modalTitle">{t('wb.kb.delete')}</h3>
            </div>
            <div className="dsh_wb_modalBody">
              <p className="dsh_wb_cardDesc">
                {deleteDialog.kind === 'doc'
                  ? t('wb.kb.deleteDocConfirm', { name: deleteDialog.name })
                  : t('wb.kb.deleteFolderConfirm', { path: deleteDialog.path })}
              </p>
              {deleteDialog.kind === 'folder' && (
                <label className="dsh_wb_kb_checkRow">
                  <span className="dsh_wb_kb_checkboxWrap">
                    <input
                      type="checkbox"
                      className="dsh_wb_kb_checkboxInput"
                      checked={deleteDialog.recursive}
                      onChange={(e) => { setDeleteDialog(prev => (prev !== null && prev.kind === 'folder' ? { ...prev, recursive: e.target.checked } : prev)) }}
                    />
                    <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon size={11} /></span>
                  </span>
                  <span>{t('wb.kb.deleteFolderRecursive')}</span>
                </label>
              )}
              {modalError !== null && (
                <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { setDeleteDialog(null) }}>
                {t('wb.kb.cancel')}
              </button>
              <button type="button" className="dsh_wb_btn is-danger" disabled={dialogBusy} onClick={() => { void handleDeleteConfirm() }}>
                {t('wb.kb.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {sharersDialog !== null && (
        <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) closeSharersDialog() }}>
          <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-sharers-title" className="dsh_wb_modalCard dsh_wb_kb_dialog is-wide" onClick={(e) => { e.stopPropagation() }}>
            <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
              <div className="dsh_wb_kb_modalTitleWrap">
                <h3 id="dsh-wb-kb-sharers-title" className="dsh_wb_modalTitle">{t('wb.kb.sharersModalTitle')}</h3>
                <span className="dsh_wb_kb_modalSub dsh_wb_mono">{sharersDialog.pathPrefix}</span>
              </div>
              <Tooltip label={t('wb.kb.close')}>
                <button type="button" className="dsh_wb_kb_iconClose" aria-label={t('wb.kb.close')} onClick={() => { if (!dialogBusy) closeSharersDialog() }}>
                  <CloseGlyph />
                </button>
              </Tooltip>
            </div>
            <div className="dsh_wb_modalBody">
              <p className="dsh_wb_cardDesc">{t('wb.kb.sharersModalDesc')}</p>
              <input
                type="search"
                className="dsh_wb_input"
                value={sharersDialog.query}
                placeholder={t('wb.kb.sharersSearchPlaceholder')}
                data-modal-autofocus="true"
                onChange={(e) => { setSharersDialog(prev => (prev !== null ? { ...prev, query: e.target.value } : null)) }}
              />
              {sharersDialog.loading ? (
                <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
              ) : (
                <div className="dsh_wb_kb_memberList">
                  {(() => {
                    const q = sharersDialog.query.trim().toLowerCase()
                    const visible = sharersDialog.members.filter((m) => {
                      if (q === '') return true
                      const hay = `${m.name} ${m.email ?? ''} ${m.departmentName ?? ''}`.toLowerCase()
                      return hay.includes(q)
                    })
                    if (visible.length === 0) {
                      return <div className="dsh_wb_empty">{t('wb.kb.sharersEmpty')}</div>
                    }
                    return visible.map((member) => {
                      const isSpaceMaintainer = member.spacePermission === 'manage' || member.spacePermission === 'maintain'
                      const checked = isSpaceMaintainer || sharersDialog.selectedIds.has(member.id)
                      return (
                        <label key={member.id} className="dsh_wb_kb_memberRow">
                          <span className="dsh_wb_kb_checkboxWrap">
                            <input
                              type="checkbox"
                              className="dsh_wb_kb_checkboxInput"
                              checked={checked}
                              disabled={isSpaceMaintainer}
                              onChange={(e) => {
                                const nextChecked = e.target.checked
                                setSharersDialog((prev) => {
                                  if (prev === null) return null
                                  const nextSet = new Set(prev.selectedIds)
                                  if (nextChecked) nextSet.add(member.id)
                                  else nextSet.delete(member.id)
                                  return { ...prev, selectedIds: nextSet }
                                })
                              }}
                            />
                            <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon size={11} /></span>
                          </span>
                          <div className="dsh_wb_kb_memberInfo">
                            <span className="dsh_wb_kb_memberName">{member.name}</span>
                            <span className="dsh_wb_kb_memberSub">
                              {[member.departmentName, member.email].filter(Boolean).join(' · ')}
                            </span>
                          </div>
                          {isSpaceMaintainer && (
                            <span className={`dsh_wb_badge ${member.spacePermission === 'manage' ? 'is-ok' : ''}`}>
                              {member.spacePermission === 'manage'
                                ? t('wb.kb.sharersManagerHint')
                                : t('wb.kb.sharersMaintainerHint')}
                            </span>
                          )}
                        </label>
                      )
                    })
                  })()}
                </div>
              )}
              {modalError !== null && (
                <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { closeSharersDialog() }}>
                {t('wb.kb.cancel')}
              </button>
              <button type="button" className="dsh_wb_btn is-primary" disabled={dialogBusy || sharersDialog.loading} onClick={() => { void handleSaveSharers() }}>
                {t('wb.kb.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      <KnowledgeMoveModal
        target={moveDialog}
        sourceSpace={activeSpace}
        sourceDocs={docs}
        spaces={spaces}
        actions={actions}
        t={t}
        onClose={handleCloseMoveModal}
        onMoved={handleMovedItem}
        onConflict={handleMoveConflict}
      />

      {spaceManageModals}
    </div>
  )
}
