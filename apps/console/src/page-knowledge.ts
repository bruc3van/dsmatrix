// Enterprise knowledge base management console: spaces, documents, safe preview, permissions, settings, and submissions.
import { t, tf } from './i18n.ts'
import { api, apiBinary, errorMessage, guardDownload, handleUnauthorized, isAbortError, isApiError, mapApiError, verifiedDownload } from './api.ts'
import { bytes, full, meter } from './format.ts'
import { renderMarkdown } from './markdown.ts'
import { openFloatingMenu, orgTreePicker, type ExtraSelectedTarget, type FloatingMenuItem } from './org-tree.ts'
import {
  badge, busy, button, callout, confirmAction, empty, field, h, icon, openDialog, orgDisplayName, pageHead, panel,
  saveBar, searchBox, segmentedControl, select, setFieldError, skeletonList, table, tabs, timeCell, toast,
  type Child,
} from './ui.ts'
import type {
  ConsoleMe,
  ConsoleUserRecord,
  DepartmentRecord,
  ProfileRecord,
  TargetRef,
} from './types.ts'

export interface BreadcrumbItem {
  label: string
  href?: string
}

export interface KnowledgeMe extends ConsoleMe {
  capabilities?: (NonNullable<ConsoleMe['capabilities']> & {
    managedSpaceIds?: readonly string[]
  }) | null
}

export interface KnowledgeRouteContext {
  me: KnowledgeMe
  counts?: Record<string, number>
  query: URLSearchParams
  signal?: AbortSignal
  canManageKbGlobal: () => boolean
  canCreateKbSpace: () => boolean
  canManageSystem: () => boolean
  canManageSecurity: () => boolean
  canViewAudit?: () => boolean
  canWrite?: () => boolean
  isKbManagerOnly: () => boolean
  setDirty: (flag: boolean, scope?: string) => void
  refresh: () => Promise<void> | void
  render: (crumbs: readonly BreadcrumbItem[], content: Child) => void
}

export type KbSpaceType = 'department' | 'project'
export type KbSyncPolicy = 'auto' | 'optional'
export type KbPermissionLevel = 'read' | 'maintain' | 'manage'
export type KbTargetType = 'tenant' | 'department' | 'user'

export interface KbPermissionRule {
  pathPrefix?: string | null
  targetType: KbTargetType
  targetId: string
  permission: KbPermissionLevel
  targetName?: string | null
  targetStatus?: string | null
  targetAccountKind?: 'human' | 'service' | null
}

export interface KbDocumentSummary {
  id: string
  spaceId?: string
  relPath: string
  title: string
  sizeBytes?: number
  mimeType?: string | null
  currentVersion: number
  docRevision?: number
  tags?: readonly string[] | null
  updatedAt?: number | null
}

export interface KbDocumentVersion {
  version: number
  sizeBytes?: number
  changeNote?: string | null
  createdAt?: number | null
}

export interface KbDocumentDetail extends KbDocumentSummary {
  versions?: readonly KbDocumentVersion[]
}

export interface KbSpaceSummary {
  id: string
  name: string
  slug: string
  spaceType?: KbSpaceType | string
  description?: string | null
  syncPolicy: KbSyncPolicy
  allowContributions?: boolean
  quotaBytes?: number | null
  retentionDays?: number | null
  fileCount?: number
  logicalBytes?: number
  reachCount?: number
  archivedAt: number | string | null
  updatedAt?: number | null
}

export interface KbSpaceDetail extends KbSpaceSummary {
  folders?: readonly string[] | null
  permissions?: readonly KbPermissionRule[] | null
  profileIds?: readonly string[] | null
  canManage?: boolean
  canManagePermissions?: boolean
  canDelegateManagers?: boolean
}

export interface KbStorageVolume {
  path: string
  freeBytes: number
  totalBytes: number
  warning?: boolean
}

export interface KbQuotaInfo {
  quotaBytes: number
  physicalUsedBytes: number
  logicalActiveBytes: number
  maxFileBytes: number
  storageVolume?: KbStorageVolume | null
}

export interface KbSubmissionRecord {
  id: string
  title: string
  relPath: string
  sizeBytes: number
  mimeType?: string | null
  status: string
  spaceId: string
  spaceName?: string | null
  userId: string
  userName?: string | null
  note?: string | null
  reviewNote?: string | null
  createdAt: string
  reviewedAt?: string | null
}

interface KbSubmissionsResponse {
  submissions?: KbSubmissionRecord[]
}

interface KbOrgPickerServiceAccount {
  id: string
  name: string
  department_id: string | null
  owner_user_id: string | null
  status: string
}

interface KbOrgPickerResponse {
  departments?: DepartmentRecord[]
  users?: ConsoleUserRecord[]
  serviceAccounts?: KbOrgPickerServiceAccount[]
  allowTenant?: boolean
  crossDeptAllowed?: boolean
}

export interface DirectoryBreadcrumb {
  path: string
  name: string
}

export interface DirectoryTreeNode<TDoc extends { relPath: string } = KbDocumentSummary> {
  path: string
  name: string
  depth: number
  parentPath: string | null
  children: DirectoryTreeNode<TDoc>[]
  directDocs: TDoc[]
  totalDocCount: number
  hasCustomPermission: boolean
  isVirtual: boolean
}

export interface DirectoryTree<TDoc extends { relPath: string } = KbDocumentSummary> {
  root: DirectoryTreeNode<TDoc>
  nodesByPath: Map<string, DirectoryTreeNode<TDoc>>
  ancestorPaths: (rawPath: unknown) => string[]
  allFolderPaths: string[]
}

interface PreviewTarget {
  title: string
  relPath: string
  sizeBytes?: number
  mimeType?: string | null
  previewUrl: string
  downloadUrl?: string
}

interface DroppedFileItem {
  file: File
  rel: string
}

interface WebkitFileEntry extends FileSystemEntry {
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void
}

interface WebkitDirectoryReader {
  readEntries: (success: (entries: FileSystemEntry[]) => void, error?: (err: unknown) => void) => void
}

interface WebkitDirectoryEntry extends FileSystemEntry {
  createReader?: () => WebkitDirectoryReader
}

interface ParsedCsvResult {
  rows: string[][]
  colsTruncated: boolean
}

type DocBrowserEntry =
  | { kind: 'folder'; node: DirectoryTreeNode<KbDocumentSummary> }
  | { kind: 'doc'; doc: KbDocumentSummary }

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])
const PINYIN_COLLATOR = new Intl.Collator('zh-CN-u-co-pinyin')
const PINYIN_ANCHORS: ReadonlyArray<readonly [string, string]> = [
  ['a', '吖'], ['b', '八'], ['c', '嚓'], ['d', '哒'], ['e', '妸'], ['f', '发'],
  ['g', '旮'], ['h', '哈'], ['j', '丌'], ['k', '咔'], ['l', '垃'], ['m', '妈'],
  ['n', '拿'], ['o', '喔'], ['p', '趴'], ['q', '七'], ['r', '然'], ['s', '仨'],
  ['t', '他'], ['w', '挖'], ['x', '夕'], ['y', '丫'], ['z', '匝'],
]
const SLUG_STOP_WORDS = new Set(['与', '和', '及', '的', '之'])
const SLUG_TERM_ENTRIES: Array<readonly [string, string]> = [
  ['人工智能', 'ai'], ['机器学习', 'ml'], ['知识空间', 'space'], ['知识库', 'kb'],
  ['研发', 'eng'], ['工程', 'eng'], ['规范', 'specs'], ['测试', 'test'],
  ['产品', 'product'], ['设计', 'design'], ['运营', 'ops'], ['市场', 'marketing'],
  ['销售', 'sales'], ['财务', 'finance'], ['法务', 'legal'], ['人事', 'hr'],
  ['人力', 'hr'], ['行政', 'admin'], ['安全', 'security'], ['客服', 'support'],
  ['运维', 'devops'], ['数据', 'data'], ['文档', 'docs'], ['手册', 'handbook'],
  ['制度', 'policy'], ['流程', 'process'], ['项目', 'project'], ['团队', 'team'],
  ['公司', 'company'], ['企业', 'enterprise'], ['通用', 'general'], ['公共', 'public'],
  ['内部', 'internal'], ['技术', 'tech'], ['前端', 'frontend'], ['后端', 'backend'],
  ['算法', 'algo'], ['模板', 'templates'], ['培训', 'training'], ['入职', 'onboarding'],
  ['合规', 'compliance'], ['合同', 'contracts'], ['采购', 'procurement'], ['客户', 'customer'],
  ['业务', 'business'], ['质量', 'qa'], ['架构', 'arch'], ['接口', 'api'],
  ['需求', 'prd'], ['会议', 'meeting'], ['周报', 'weekly'], ['方案', 'solution'],
  ['指南', 'guide'], ['百科', 'wiki'], ['资料', 'materials'], ['档案', 'archive'],
  ['标准', 'standards'], ['部门', 'dept'], ['总部', 'hq'], ['演示', 'demo'],
  ['示例', 'sample'], ['个人', 'personal'], ['共享', 'shared'], ['中心', 'center'],
  ['平台', 'platform'], ['系统', 'system'], ['工具', 'tools'], ['帮助', 'help'],
  ['问答', 'faq'], ['说明', 'readme'],
]
const SLUG_TERMS: ReadonlyArray<readonly [string, string]> = SLUG_TERM_ENTRIES.sort((a, b) => b[0].length - a[0].length)

function hanPinyinInitial(ch: string): string {
  for (let i = PINYIN_ANCHORS.length - 1; i >= 0; i -= 1) {
    const anchor = PINYIN_ANCHORS[i]
    if (anchor !== undefined && PINYIN_COLLATOR.compare(ch, anchor[1]) >= 0) return anchor[0]
  }
  return 'a'
}

function shortSlugHash(text: string): string {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36).slice(0, 4).padStart(4, '0')
}

export function suggestSpaceSlug(rawName: unknown, existingSlugs: readonly (string | null | undefined)[] | null = []): string {
  const input = String(rawName ?? '').trim()
  if (input === '') return ''

  const tokens: string[] = []
  let asciiBuf = ''
  let hanBuf = ''
  const flushAscii = () => {
    if (asciiBuf !== '') {
      tokens.push(asciiBuf.toLowerCase())
      asciiBuf = ''
    }
  }
  const flushHan = () => {
    if (hanBuf !== '') {
      tokens.push(hanBuf)
      hanBuf = ''
    }
  }

  let idx = 0
  while (idx < input.length) {
    let matched = false
    for (const [zh, en] of SLUG_TERMS) {
      if (input.startsWith(zh, idx)) {
        flushAscii()
        flushHan()
        tokens.push(en)
        idx += zh.length
        matched = true
        break
      }
    }
    if (matched) continue

    const ch = input[idx] ?? ''
    if (/[a-zA-Z0-9]/.test(ch)) {
      flushHan()
      asciiBuf += ch
    } else if (SLUG_STOP_WORDS.has(ch)) {
      flushAscii()
      flushHan()
    } else if (/\p{Script=Han}/u.test(ch)) {
      flushAscii()
      hanBuf += hanPinyinInitial(ch)
    } else {
      flushAscii()
      flushHan()
    }
    idx += 1
  }
  flushAscii()
  flushHan()

  const deduped: string[] = []
  for (const token of tokens) {
    const clean = token.replace(/[^a-z0-9]+/g, '')
    if (clean === '') continue
    if (deduped.at(-1) === clean) continue
    deduped.push(clean)
  }

  let base = deduped.join('-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '')
  if (base === '') base = 'space-' + shortSlugHash(input)
  if (RESERVED_SLUGS.has(base)) base = base.slice(0, 58) + '-space'

  const taken = new Set((existingSlugs ?? []).map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean))
  if (!taken.has(base)) return base
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = '-' + String(n)
    const candidate = base.slice(0, 64 - suffix.length).replace(/-+$/g, '') + suffix
    if (!RESERVED_SLUGS.has(candidate) && !taken.has(candidate)) return candidate
  }
  return base.slice(0, 59) + '-' + shortSlugHash(input + String(Date.now()))
}

const IGNORED_UPLOAD_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.cfg',
  '.html', '.htm', '.svg', '.xml', '.xhtml', '.mhtml',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql',
])
const CSV_MAX_ROWS = 500

function fileExt(path: unknown): string {
  const name = String(path ?? '').split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot).toLowerCase() : ''
}

function fileNameOf(path: unknown): string {
  return String(path ?? '').split('/').pop() ?? String(path ?? '')
}

const MAX_INLINE_TREE_FILES = 50
const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql',
  '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.cfg',
  '.html', '.htm', '.svg', '.xml', '.xhtml', '.mhtml',
])

function normalizeFolderPath(raw: unknown): string {
  return String(raw ?? '')
    .split('/')
    .map(part => part.trim())
    .filter(Boolean)
    .join('/')
}

export function fileTypeIconName(relPath: unknown): string {
  const ext = fileExt(relPath)
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (CODE_EXTS.has(ext)) return 'code'
  if (ext === '.md' || ext === '.markdown' || ext === '.txt' || ext === '.log' || ext === '.csv' || ext === '.tsv' || ext === '.pdf') {
    return 'fileText'
  }
  return 'file'
}

export function directoryBreadcrumbs(rawPath: unknown): DirectoryBreadcrumb[] {
  const clean = normalizeFolderPath(rawPath)
  const crumbs: DirectoryBreadcrumb[] = [{ path: '', name: '' }]
  if (clean === '') return crumbs
  const parts = clean.split('/')
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    if (part !== undefined) {
      crumbs.push({ path: parts.slice(0, i + 1).join('/'), name: part })
    }
  }
  return crumbs
}

export function buildDirectoryTree<TDoc extends { relPath: string } = KbDocumentSummary>(
  docs: readonly TDoc[] | null = [],
  extraFolders: readonly (string | null | undefined)[] | null = [],
  permissions: readonly (Pick<KbPermissionRule, 'pathPrefix'> | null | undefined)[] | null = [],
): DirectoryTree<TDoc> {
  const customPermPaths = new Set<string>()
  for (const rule of permissions ?? []) {
    const prefix = normalizeFolderPath(rule?.pathPrefix ?? '')
    if (prefix !== '') customPermPaths.add(prefix)
  }

  const nodesByPath = new Map<string, DirectoryTreeNode<TDoc>>()
  const makeNode = (
    path: string,
    name: string,
    depth: number,
    parentPath: string | null,
    isVirtual: boolean,
  ): DirectoryTreeNode<TDoc> => ({
    path,
    name,
    depth,
    parentPath,
    children: [],
    directDocs: [],
    totalDocCount: 0,
    hasCustomPermission: path !== '' && customPermPaths.has(path),
    isVirtual,
  })
  const root = makeNode('', '', 0, null, false)
  nodesByPath.set('', root)

  const ensureFolder = (rawPath: unknown, isVirtual: boolean): DirectoryTreeNode<TDoc> => {
    const clean = normalizeFolderPath(rawPath)
    if (clean === '') return root
    const parts = clean.split('/')
    let parent = root
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]
      if (part === undefined) continue
      const currentPath = parts.slice(0, i + 1).join('/')
      let node = nodesByPath.get(currentPath)
      if (!node) {
        node = makeNode(currentPath, part, i + 1, parent.path, isVirtual)
        nodesByPath.set(currentPath, node)
        parent.children.push(node)
      } else if (!isVirtual) {
        node.isVirtual = false
      }
      parent = node
    }
    return parent
  }

  for (const doc of docs ?? []) {
    const parts = normalizeFolderPath(doc.relPath).split('/')
    const parentPath = parts.length > 1 ? parts.slice(0, -1).join('/') : ''
    const parentNode = ensureFolder(parentPath, false)
    parentNode.directDocs.push(doc)
  }

  for (const folder of extraFolders ?? []) {
    const clean = normalizeFolderPath(folder)
    if (clean !== '') ensureFolder(clean, true)
  }

  const finalize = (node: DirectoryTreeNode<TDoc>) => {
    node.children.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    node.directDocs.sort((a, b) => fileNameOf(a.relPath).localeCompare(fileNameOf(b.relPath), 'zh'))
    let count = node.directDocs.length
    let hasRealChild = false
    for (const child of node.children) {
      finalize(child)
      count += child.totalDocCount
      if (!child.isVirtual) hasRealChild = true
    }
    node.totalDocCount = count
    if (node.path !== '' && (count > 0 || hasRealChild)) {
      node.isVirtual = false
    }
  }
  finalize(root)

  const ancestorPaths = (rawPath: unknown): string[] => {
    const clean = normalizeFolderPath(rawPath)
    if (clean === '') return []
    const parts = clean.split('/')
    const out: string[] = []
    for (let i = 1; i < parts.length; i += 1) {
      out.push(parts.slice(0, i).join('/'))
    }
    return out
  }

  const allFolderPaths = [...nodesByPath.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  return {
    root,
    nodesByPath,
    ancestorPaths,
    allFolderPaths,
  }
}

const CSV_MAX_COLS = 50
const CSV_MAX_CELLS = 10_000

function parseCsvRows(text: string, delimiter = ','): ParsedCsvResult {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let colsTruncated = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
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
    if (ch === '"') { inQuotes = true; continue }
    if (ch === delimiter) {
      if (row.length < CSV_MAX_COLS) row.push(cell)
      else colsTruncated = true
      cell = ''
      continue
    }
    if (ch === '\r') continue
    if (ch === '\n') {
      if (row.length < CSV_MAX_COLS) row.push(cell)
      else colsTruncated = true
      rows.push(row)
      row = []
      cell = ''
      if (rows.length > CSV_MAX_ROWS + 1) break
      continue
    }
    cell += ch
  }
  if ((cell !== '' || row.length > 0) && rows.length <= CSV_MAX_ROWS + 1) {
    if (row.length < CSV_MAX_COLS) row.push(cell)
    else colsTruncated = true
    rows.push(row)
  }
  return { rows, colsTruncated }
}

function renderCodeWithLines(text: string): HTMLDivElement {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  return h('div', { class: 'kb-source-wrap' },
    h('pre', { class: 'kb-source-lines' }, lines.map((_, idx) => String(idx + 1)).join('\n')),
    h('pre', { class: 'kb-source-code' }, text))
}

function extractErrorCode(data: unknown): string | undefined {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const payload = data as { error?: unknown }
    if (typeof payload.error === 'string') return payload.error
  }
  return undefined
}

function loadPreviewInto(
  contentHost: HTMLElement,
  { title, relPath, sizeBytes, mimeType, previewUrl }: PreviewTarget,
  controller: AbortController,
): void {
  const ext = fileExt(relPath)
  const showFallback = (msg: string) => {
    contentHost.replaceChildren(callout('warn', msg))
  }
  void (async () => {
    if (ext === '.pdf') {
      try {
        const headRes = await fetch(previewUrl, { method: 'HEAD', credentials: 'same-origin', signal: controller.signal })
        if (!headRes.ok) {
          const data = headRes.status === 401 ? { error: 'unauthorized' } : { error: 'kb_preview_unsupported' }
          if (headRes.status === 401) handleUnauthorized(previewUrl, 'unauthorized')
          throw mapApiError(data, headRes.status)
        }
        if (controller.signal.aborted) return
        contentHost.replaceChildren(h('iframe', { class: 'kb-pdf-frame', src: previewUrl, title }))
      } catch (error) {
        if (isAbortError(error)) return
        showFallback(errorMessage(error) || t('预览加载失败，请下载查看'))
      }
      return
    }
    if (IMAGE_EXTS.has(ext)) {
      const img = h('img', { class: 'kb-image-preview', src: previewUrl, alt: title })
      img.addEventListener('error', () => {
        showFallback(t('预览加载失败，请下载查看'))
      })
      contentHost.replaceChildren(h('div', { class: 'kb-image-wrap' }, img))
      return
    }
    if (TEXT_EXTS.has(ext) || ext === '') {
      if ((sizeBytes ?? 0) > 1024 * 1024) {
        showFallback(mapApiError({ error: 'kb_preview_too_large' }, 413).message)
        return
      }
      try {
        const response = await fetch(previewUrl, { credentials: 'same-origin', signal: controller.signal })
        if (!response.ok) {
          const data: unknown = await response.json().catch(() => null)
          if (response.status === 401) handleUnauthorized(previewUrl, extractErrorCode(data))
          throw mapApiError(data, response.status)
        }
        const text = await response.text()
        if (controller.signal.aborted) return
        if (ext === '.md' || ext === '.markdown') {
          contentHost.replaceChildren(renderMarkdown(text, { className: 'md-content kb-markdown', headingOffset: 1 }))
        } else if (ext === '.csv' || ext === '.tsv') {
          const { rows, colsTruncated } = parseCsvRows(text, ext === '.tsv' ? '\t' : ',')
          const header = rows[0] ?? []
          const rawBodyRows = rows.slice(1, CSV_MAX_ROWS + 1)
          const colCount = Math.min(CSV_MAX_COLS, Math.max(header.length, ...rawBodyRows.map(r => r.length), 0))
          const maxBodyRows = colCount > 0 ? Math.max(1, Math.floor(CSV_MAX_CELLS / colCount)) : CSV_MAX_ROWS
          const bodyRows = rawBodyRows.slice(0, maxBodyRows)
          const colIndices = Array.from({ length: colCount }, (_, i) => i)
          const truncatedColsOrCells = colsTruncated || rawBodyRows.length > maxBodyRows
          const children: HTMLElement[] = [
            h('div', { class: 'kb-csv-wrap' },
              h('table', { class: 'data' },
                h('thead', {}, h('tr', {}, colIndices.map(i => h('th', {}, header[i] ?? '')))),
                h('tbody', {}, bodyRows.map(r => h('tr', {}, colIndices.map(i => h('td', {}, r[i] ?? ''))))))),
          ]
          if (truncatedColsOrCells) {
            children.push(h('p', { class: 'muted' }, tf('已截断预览（最多 {cols} 列 / {cells} 个单元格），完整内容请下载查看', { cols: CSV_MAX_COLS, cells: CSV_MAX_CELLS })))
          } else if (rows.length > CSV_MAX_ROWS + 1) {
            children.push(h('p', { class: 'muted' }, tf('仅展示前 {n} 行，完整内容请下载查看', { n: CSV_MAX_ROWS })))
          }
          contentHost.replaceChildren(...children)
        } else {
          contentHost.replaceChildren(renderCodeWithLines(text))
        }
      } catch (error) {
        if (isAbortError(error)) return
        showFallback(errorMessage(error) || t('该文件暂不支持在线预览，请下载查看'))
      }
      return
    }
    contentHost.replaceChildren(
      callout('info', t('Office 文档与二进制文件不在控制台直接渲染，请下载查看或在客户端右侧栏打开预览')),
      h('dl', { class: 'props' },
        h('dt', {}, t('相对路径')), h('dd', { class: 'mono' }, relPath),
        h('dt', {}, t('MIME 类型')), h('dd', { class: 'mono' }, mimeType || 'application/octet-stream'),
        h('dt', {}, t('文件大小')), h('dd', {}, bytes(sizeBytes ?? 0))),
    )
  })()
}

function openPreviewDrawer({ title, relPath, sizeBytes, mimeType, previewUrl, downloadUrl }: PreviewTarget): void {
  const contentHost = h('div', { class: 'kb-preview-body' }, skeletonList(3))
  const controller = new AbortController()
  void openDialog({
    title,
    wide: true,
    drawer: true,
    build: (close) => {
      const closeDrawer = () => {
        controller.abort()
        close()
      }
      const actions: Child[] = [button(t('关闭'), { onclick: closeDrawer })]
      if (downloadUrl) {
        actions.unshift(h('a', {
          class: 'btn primary',
          href: downloadUrl,
          download: fileNameOf(relPath),
          onclick: (event: MouseEvent) => {
            event.preventDefault()
            const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
            void guardDownload(trigger, () => verifiedDownload(downloadUrl, fileNameOf(relPath))).catch((error: unknown) => {
              if (!isApiError(error) || error.status !== 401) toast(errorMessage(error) || t('下载失败'), 'bad')
            })
          },
        }, icon('download'), t('下载')))
      }
      loadPreviewInto(contentHost, { title, relPath, sizeBytes, mimeType, previewUrl }, controller)
      return {
        body: [
          h('div', { class: 'kb-preview-meta muted mono' }, relPath, ' · ', bytes(sizeBytes ?? 0)),
          contentHost,
        ],
        actions,
      }
    },
  }).finally(() => {
    controller.abort()
  })
}

function openCreateSpaceDialog(onCreated: (created: KbSpaceSummary) => void, existingSlugs: readonly string[] = []): void {
  let dirty = false
  void openDialog<boolean>({
    title: t('新建知识空间'),
    isDirty: () => dirty,
    build: (close) => {
      let slugTouched = false
      const nameErr = h('div', { class: 'error', role: 'alert' })
      const slugErr = h('div', { class: 'error', role: 'alert' })
      const nameInput = h('input', {
        maxlength: 120,
        placeholder: t('例如：研发工程规范'),
        oninput: () => {
          dirty = true
          setFieldError(nameInput, nameErr, '')
          if (!slugTouched) {
            slugInput.value = suggestSpaceSlug(nameInput.value, existingSlugs)
            setFieldError(slugInput, slugErr, '')
          }
        },
      })
      const slugInput = h('input', {
        maxlength: 64,
        class: 'mono',
        placeholder: 'engineering-specs',
        oninput: () => {
          dirty = true
          setFieldError(slugInput, slugErr, '')
          slugTouched = slugInput.value.trim() !== ''
        },
      })
      let spaceType: KbSpaceType = 'department'
      const spaceTypeHelp = h('div', { class: 'help' }, t('按部门/成员/全员只读授权，支持通过场景包按岗位自动分发'))
      const deptTypeBtn = h('button', {
        type: 'button',
        class: 'active',
        'aria-pressed': 'true',
        onclick: () => setSpaceType('department'),
      }, t('部门空间'))
      const projectTypeBtn = h('button', {
        type: 'button',
        'aria-pressed': 'false',
        onclick: () => setSpaceType('project'),
      }, t('项目空间'))
      const setSpaceType = (next: KbSpaceType) => {
        spaceType = next
        deptTypeBtn.classList.toggle('active', next === 'department')
        deptTypeBtn.setAttribute('aria-pressed', next === 'department' ? 'true' : 'false')
        projectTypeBtn.classList.toggle('active', next === 'project')
        projectTypeBtn.setAttribute('aria-pressed', next === 'project' ? 'true' : 'false')
        spaceTypeHelp.textContent = next === 'project'
          ? t('按显式项目成员池授权，不随部门组织变更扩张，不参与场景包关联')
          : t('按部门/成员/全员只读授权，支持通过场景包按岗位自动分发')
      }
      const spaceTypeControl = h('div', {},
        h('div', { class: 'segmented small', role: 'group', 'aria-label': t('空间类型') }, deptTypeBtn, projectTypeBtn),
        spaceTypeHelp)
      const descInput = h('textarea', { rows: 2, maxlength: 500, placeholder: t('说明该空间存放哪类企业文档（选填）') })
      const syncSel = select([
        ['auto', t('自动同步（获授权成员自动下载到本地）')],
        ['optional', t('员工自选（员工按需开启本地同步）')],
      ], 'auto', () => {}, t('同步策略'))
      const contribCheck = h('input', {
        type: 'checkbox',
        checked: true,
        onchange: (event: Event) => {
          const target = event.target as HTMLInputElement
          target.closest('.check')?.classList.toggle('on', target.checked)
        },
      })
      const quotaMbInput = h('input', { type: 'number', min: 1, max: 1000000, placeholder: t('留空表示不限制（受租户总配额约束）') })
      const retentionDaysInput = h('input', { type: 'number', min: 1, max: 3650, placeholder: t('留空表示永久保留（例如 90 天）') })
      return {
        body: [
          field(t('空间类型'), spaceTypeControl, t('创建后不可更改空间类型')),
          field(t('空间名称'), nameInput, null, nameErr),
          field(t('空间标识'), slugInput, t('根据空间名称自动生成，可手动修改；仅支持小写字母、数字和连字符，创建后不可修改'), slugErr),
          field(t('简介'), descInput),
          field(t('默认同步策略'), syncSel),
          field(t('空间容量上限（MB，选填）'), quotaMbInput, t('限制本空间活跃文档逻辑总大小，留空不限')),
          field(t('文档自动过期天数（选填）'), retentionDaysInput, t('超过指定天数未更新的文档将自动软删除清理')),
          h('label', { class: 'check on' }, contribCheck, h('div', {}, h('div', { class: 'check-title' }, t('允许获授权成员提交文档共享审核')))),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          button(t('创建'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                const name = nameInput.value.trim()
                const slug = slugInput.value.trim().toLowerCase()
                const slugValid = SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug)
                setFieldError(nameInput, nameErr, name === '' ? t('请填写空间名称') : '')
                setFieldError(slugInput, slugErr, !slugValid ? t('空间标识格式不合法或使用了保留名称') : '')
                if (name === '' || !slugValid) return
                const quotaMbRaw = quotaMbInput.value.trim()
                const quotaBytes = quotaMbRaw === '' ? null : Math.round(Number(quotaMbRaw)) * 1024 * 1024
                if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1024 * 1024)) {
                  toast(t('空间容量上限至少为 1 MB'), 'bad')
                  return
                }
                const retRaw = retentionDaysInput.value.trim()
                const retentionDays = retRaw === '' ? null : Math.round(Number(retRaw))
                if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
                  toast(t('文档自动过期天数须在 1–3650 之间'), 'bad')
                  return
                }
                const created = await api<KbSpaceSummary>('POST', '/admin/api/kb/spaces', {
                  name,
                  slug,
                  spaceType,
                  description: descInput.value.trim(),
                  syncPolicy: syncSel.value,
                  allowContributions: contribCheck.checked,
                  quotaBytes,
                  retentionDays,
                })
                toast(t('已创建知识空间'))
                close(true)
                onCreated(created)
              })
            },
          }),
        ],
      }
    },
  })
}

function openQuotaDialog(quota: KbQuotaInfo, onSaved: () => void): void {
  void openDialog<boolean>({
    title: t('存储配额设置'),
    compact: true,
    build: (close) => {
      const quotaGb = h('input', { type: 'number', min: 1, max: 10000, value: String(Math.max(1, Math.round(quota.quotaBytes / (1024 ** 3)))) })
      const maxFileMb = h('input', { type: 'number', min: 1, max: 500, value: String(Math.max(1, Math.round(quota.maxFileBytes / (1024 ** 2)))) })
      return {
        body: [
          field(t('租户存储配额上限（GB）'), quotaGb, tf('当前物理去重占用 {used}', { used: bytes(quota.physicalUsedBytes) })),
          field(t('单文件大小上限（MB）'), maxFileMb, t('允许范围 1–500 MB')),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          button(t('保存'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                const qVal = Number(quotaGb.value)
                const fVal = Number(maxFileMb.value)
                if (!Number.isFinite(qVal) || qVal < 1) { toast(t('存储配额至少为 1 GB'), 'bad'); return }
                if (!Number.isFinite(fVal) || fVal < 1 || fVal > 500) { toast(t('单文件上限须在 1–500 MB 之间'), 'bad'); return }
                await api('PATCH', '/admin/api/kb/quota', {
                  quotaBytes: Math.round(qVal) * 1024 * 1024 * 1024,
                  maxFileBytes: Math.round(fVal) * 1024 * 1024,
                })
                toast(t('已更新存储配额'))
                close(true)
                onSaved()
              })
            },
          }),
        ],
      }
    },
  })
}

const CONSOLE_SINGLE_SEGMENT_INVALID_RE = /[<>:"|?*\\/]/

function hasConsoleControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const CONSOLE_WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\..*)?)?$/i

function validateConsoleSingleSegmentName(raw: string): 'empty' | 'invalid' | null {
  const trimmed = raw.trim()
  if (trimmed === '') return 'empty'
  if (
    trimmed === '.'
    || trimmed === '..'
    || trimmed.endsWith('.')
    || CONSOLE_SINGLE_SEGMENT_INVALID_RE.test(trimmed)
    || CONSOLE_WINDOWS_RESERVED_RE.test(trimmed)
    || hasConsoleControlChar(trimmed)
    || new TextEncoder().encode(trimmed).length > 255
  ) {
    return 'invalid'
  }
  return null
}

function validateConsoleMultiSegmentFolderPath(raw: string, basePrefix: string): { ok: true; fullPath: string } | { ok: false; reason: 'empty' | 'invalid' } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'empty' }
  if (trimmed.includes('\\')) return { ok: false, reason: 'invalid' }
  const stripped = trimmed.replace(/^\/+|\/+$/g, '')
  if (stripped === '') return { ok: false, reason: 'empty' }
  const segments = stripped.split('/')
  for (const seg of segments) {
    if (seg.trim() !== seg || validateConsoleSingleSegmentName(seg) !== null) {
      return { ok: false, reason: 'invalid' }
    }
  }
  const cleanRelative = segments.join('/')
  const fullPath = basePrefix === '' ? cleanRelative : basePrefix + '/' + cleanRelative
  if (fullPath.length > 240) return { ok: false, reason: 'invalid' }
  return { ok: true, fullPath }
}

function singleSegmentNameErrorText(err: 'empty' | 'invalid'): string {
  return err === 'empty'
    ? t('名称不能为空')
    : t('名称不能包含 /、\\、特殊控制字符、系统保留名或以句点结尾')
}

function parentDirOfPath(relPath: string): string {
  const clean = normalizeFolderPath(relPath)
  const idx = clean.lastIndexOf('/')
  return idx >= 0 ? clean.slice(0, idx) : ''
}

function openFolderRenameDialog(space: KbSpaceDetail, prefix: string, onDone: () => void): void {
  const cleanPrefix = normalizeFolderPath(prefix)
  const parentPath = parentDirOfPath(cleanPrefix)
  const currentName = cleanPrefix.split('/').at(-1) ?? cleanPrefix
  const input = h('input', { value: currentName, 'data-modal-autofocus': true })
  void openDialog<boolean>({
    title: t('重命名文件夹'),
    compact: true,
    isDirty: () => input.value.trim() !== currentName,
    build: (close) => {
      const nameErr = h('div', { class: 'error', role: 'alert' })
      const saveBtn = button(t('保存'), {
        kind: 'primary',
        disabled: true,
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            const err = validateConsoleSingleSegmentName(input.value)
            if (err !== null) {
              setFieldError(input, nameErr, singleSegmentNameErrorText(err))
              return
            }
            const nextName = input.value.trim()
            if (nextName === currentName) return
            const toPrefix = parentPath === '' ? nextName : parentPath + '/' + nextName
            await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/folders/rename', { fromPrefix: cleanPrefix, toPrefix }, { timeoutMs: 120_000 })
            toast(t('已重命名文件夹'))
            close(true)
            onDone()
          })
        },
      })
      const syncState = () => {
        const trimmed = input.value.trim()
        const err = validateConsoleSingleSegmentName(input.value)
        if (err === 'invalid') {
          setFieldError(input, nameErr, singleSegmentNameErrorText('invalid'))
        } else {
          setFieldError(input, nameErr, '')
        }
        saveBtn.disabled = err !== null || trimmed === currentName
      }
      input.addEventListener('input', syncState)
      return {
        body: [
          h('div', { class: 'kb-move-readonly' },
            h('span', { class: 'kb-move-label' }, t('所在目录')),
            h('span', { class: 'mono' }, parentPath === '' ? t('根目录') : parentPath)),
          field(t('文件夹名称'), input, t('目录下的文档、目录授权和场景包引用会一起更新'), nameErr),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          saveBtn,
        ],
      }
    },
  })
}

function openReviewDialog(sub: KbSubmissionRecord, onDone: () => void): void {
  const previewUrl = '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/preview'
  const downloadUrl = '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/download'
  const controller = new AbortController()
  const noteInput = h('textarea', { rows: 3, maxlength: 1000, placeholder: t('审核意见（驳回时建议填写原因）') })
  void openDialog<boolean>({
    title: tf('审核投稿：{title}', { title: sub.title }),
    drawer: true,
    wide: true,
    isDirty: () => noteInput.value.trim() !== '',
    build: (close) => {
      let submitting = false
      const previewHost = h('div', { class: 'kb-preview-body' }, skeletonList(3))
      loadPreviewInto(previewHost, {
        title: sub.title,
        relPath: sub.relPath,
        sizeBytes: sub.sizeBytes,
        mimeType: sub.mimeType,
        previewUrl,
      }, controller)
      const rejectBtn: HTMLButtonElement = button(t('驳回'), {
        kind: 'danger-outline',
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (submitting) return
            submitting = true
            approveBtn.disabled = true
            try {
              await api('POST', '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/review', {
                decision: 'reject',
                reviewNote: noteInput.value.trim(),
              })
              toast(t('已驳回投稿'))
              close(true)
              onDone()
            } finally {
              submitting = false
              approveBtn.disabled = false
            }
          })
        },
      })
      const approveBtn: HTMLButtonElement = button(t('审核通过'), {
        kind: 'primary',
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (submitting) return
            submitting = true
            rejectBtn.disabled = true
            try {
              await api('POST', '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/review', {
                decision: 'approve',
                reviewNote: noteInput.value.trim(),
              })
              toast(t('已通过并入库，在线设备将自动同步'))
              close(true)
              onDone()
            } finally {
              submitting = false
              rejectBtn.disabled = false
            }
          })
        },
      })
      return {
        body: [
          h('dl', { class: 'props' },
            h('dt', {}, t('提交人')), h('dd', {}, sub.userName ?? sub.userId),
            h('dt', {}, t('目标空间')), h('dd', {}, sub.spaceName ?? sub.spaceId),
            h('dt', {}, t('目标路径')), h('dd', { class: 'mono' }, sub.relPath),
            h('dt', {}, t('文件大小')), h('dd', {}, bytes(sub.sizeBytes)),
            sub.note && h('dt', {}, t('投稿说明')), sub.note && h('dd', {}, sub.note)),
          h('div', { class: 'subsection' },
            h('div', { class: 'subsection-head' },
              h('div', { class: 'section-title' }, t('文档预览')),
              button(t('下载原文件'), {
                kind: 'small ghost',
                iconName: 'download',
                onclick: (event: MouseEvent) => {
                  const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
                  void guardDownload(trigger, () => verifiedDownload(downloadUrl, fileNameOf(sub.relPath))).catch((error: unknown) => {
                    if (!isApiError(error) || error.status !== 401) toast(errorMessage(error) || t('下载失败'), 'bad')
                  })
                },
              })),
            previewHost),
          h('div', { class: 'subsection' }, field(t('审核意见'), noteInput)),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          rejectBtn,
          approveBtn,
        ],
      }
    },
  }).finally(() => {
    controller.abort()
  })
}

function openSubmissionDetailDialog(sub: KbSubmissionRecord): void {
  void openDialog({
    title: sub.title,
    drawer: true,
    build: (close) => ({
      body: [
        h('dl', { class: 'props' },
          h('dt', {}, t('提交人')), h('dd', {}, sub.userName ?? sub.userId),
          h('dt', {}, t('目标空间')), h('dd', {}, sub.spaceName ?? sub.spaceId),
          h('dt', {}, t('目标路径')), h('dd', { class: 'mono' }, sub.relPath),
          h('dt', {}, t('文件大小')), h('dd', {}, bytes(sub.sizeBytes)),
          sub.note && h('dt', {}, t('投稿说明')), sub.note && h('dd', {}, sub.note),
          sub.reviewNote && h('dt', {}, t('审核意见')), sub.reviewNote && h('dd', {}, sub.reviewNote),
          sub.reviewedAt && h('dt', {}, t('审核时间')), sub.reviewedAt && h('dd', {}, timeCell(Date.parse(sub.reviewedAt)))),
      ],
      actions: [button(t('关闭'), { onclick: () => { close() } })],
    }),
  })
}

export async function renderList(ctx: KnowledgeRouteContext): Promise<void> {
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const isSecadminOnly = ctx.me.role === 'secadmin'
  const view = !isSecadminOnly && ctx.query.get('view') === 'submissions' ? 'submissions' : 'spaces'
  const statusFilter = ctx.query.get('status') ?? 'pending'
  const [quota, spaces, subRes] = await Promise.all([
    api<KbQuotaInfo>('GET', '/admin/api/kb/quota', undefined, reqOpts),
    api<KbSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=1', undefined, reqOpts),
    view === 'submissions'
      ? api<KbSubmissionsResponse>('GET', '/admin/api/kb/submissions' + (statusFilter !== 'all' ? '?status=' + encodeURIComponent(statusFilter) : ''), undefined, reqOpts)
      : Promise.resolve<KbSubmissionsResponse>({ submissions: [] }),
  ])
  if (ctx.signal?.aborted) return
  const writable = ctx.canManageKbGlobal()
  const canCreateSpace = ctx.canCreateKbSpace()
  const canEditQuota = ctx.canManageSystem()
  const managedSpaceSet = new Set(ctx.me.capabilities?.managedSpaceIds ?? [])
  const volume = quota.storageVolume ?? null
  const pendingCount = view === 'submissions' && statusFilter === 'pending'
    ? (subRes.submissions ?? []).length
    : (ctx.counts?.kbPendingSubmissions ?? 0)

  const listTabs = isSecadminOnly
    ? null
    : tabs([
      { id: 'spaces', label: t('知识空间'), href: '#/knowledge' },
      { id: 'submissions', label: t('员工共享审核'), href: '#/knowledge?view=submissions', warnCount: pendingCount },
    ], view)

  const quotaStrip = h('section', { class: 'kb-quota-strip', 'aria-label': t('存储配额与去重占用') },
    h('div', { class: 'kb-quota-strip-head' },
      h('span', { class: 'kb-quota-strip-label' }, t('存储配额')),
      h('div', { class: 'kb-quota-bar' }, meter(quota.physicalUsedBytes, quota.quotaBytes))),
    h('div', { class: 'kb-quota-strip-metrics' },
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('物理去重占用')),
        h('span', { class: 'kb-quota-metric-value num' }, `${bytes(quota.physicalUsedBytes)} / ${bytes(quota.quotaBytes)}`)),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('活跃文档逻辑大小')),
        h('span', { class: 'kb-quota-metric-value num' }, bytes(quota.logicalActiveBytes))),
      h('div', { class: 'kb-quota-metric' },
        h('span', { class: 'kb-quota-metric-label' }, t('单文件上限')),
        h('span', { class: 'kb-quota-metric-value num' }, bytes(quota.maxFileBytes))),
      volume && h('div', { class: 'kb-quota-metric', 'data-tooltip': volume.path },
        h('span', { class: 'kb-quota-metric-label' }, t('挂载卷余量')),
        h('span', { class: 'kb-quota-metric-value num' }, `${bytes(volume.freeBytes)} / ${bytes(volume.totalBytes)}`))),
    canEditQuota && h('div', { class: 'kb-quota-strip-action' },
      button(t('调整配额'), { kind: 'small ghost', onclick: () => openQuotaDialog(quota, () => { void ctx.refresh() }) })))

  let mainPanel: HTMLElement
  if (view === 'spaces') {
    let spaceSearch = ''
    let spaceTypeFilter = 'all'
    const tableHost = h('div')
    const countLabel = h('span', { class: 'result' })
    const typeFilterOptions: ReadonlyArray<readonly [string, string]> = [
      ['all', t('全部')],
      ['department', t('部门空间')],
      ['project', t('项目空间')],
    ]
    const typeFilterBtns = typeFilterOptions.map(([value, label]) => h('button', {
      type: 'button',
      class: value === 'all' ? 'active' : null,
      'aria-pressed': value === 'all' ? 'true' : 'false',
      'data-space-type-filter': value,
      onclick: () => {
        if (spaceTypeFilter === value) return
        spaceTypeFilter = value
        for (const btn of typeFilterBtns) {
          const active = btn.getAttribute('data-space-type-filter') === spaceTypeFilter
          btn.classList.toggle('active', active)
          btn.setAttribute('aria-pressed', active ? 'true' : 'false')
        }
        renderSpaces()
      },
    }, label))
    const renderSpaces = () => {
      const q = spaceSearch.trim().toLowerCase()
      const filtered = spaces.filter((s) => {
        const type = s.spaceType === 'project' ? 'project' : 'department'
        if (spaceTypeFilter !== 'all' && type !== spaceTypeFilter) return false
        if (q === '') return true
        return s.name.toLowerCase().includes(q)
          || s.slug.toLowerCase().includes(q)
          || (s.description ?? '').toLowerCase().includes(q)
      })
      countLabel.textContent = tf('{n} 个空间', { n: filtered.length })
      tableHost.replaceChildren(table([
        { label: t('空间名称'), cell: (space) => h('div', { class: 'kb-space-cell' },
          h('span', { class: 'kb-space-icon' }, icon('folder')),
          h('div', { class: 'kb-space-meta' },
            h('a', { class: 'cell-title', href: '#/knowledge/' + encodeURIComponent(space.id) }, space.name),
            h('div', { class: 'cell-sub kb-space-sub' },
              h('span', { class: 'mono' }, space.slug),
              space.description ? [' · ', space.description] : null))) },
        { label: t('空间类型'), cell: (space) => badge(space.spaceType === 'project' ? t('项目空间') : t('部门空间'), space.spaceType === 'project' ? 'accent plain' : 'plain') },
        { label: t('同步策略'), cell: (space) => badge(space.syncPolicy === 'auto' ? t('自动同步') : t('员工自选'), space.syncPolicy === 'auto' ? 'accent plain' : 'plain') },
        { label: t('文件数'), className: 'right num', cell: (space) => full(space.fileCount) },
        { label: t('逻辑容量'), className: 'right num', cell: (space) => space.quotaBytes ? `${bytes(space.logicalBytes)} / ${bytes(space.quotaBytes)}` : bytes(space.logicalBytes) },
        { label: t('触达人数'), className: 'right num', cell: (space) => tf('{n} 人', { n: full(space.reachCount) }) },
        { label: t('状态'), cell: (space) => space.archivedAt !== null ? badge(t('已归档'), 'plain') : badge(t('启用中'), 'ok plain') },
        { label: t('更新时间'), cell: (space) => timeCell(space.updatedAt) },
        { label: '', className: 'right', cell: (space) => h('div', { class: 'row-actions' },
          h('a', { class: 'btn small ghost', href: '#/knowledge/' + encodeURIComponent(space.id) }, t('管理')),
          h('span', { class: 'row-chevron' }, icon('chevron'))) },
      ], filtered, {
        onRow: (space) => { location.hash = '#/knowledge/' + encodeURIComponent(space.id) },
        emptyState: spaces.length === 0
          ? empty({
            iconName: 'folder',
            title: t('还没有知识空间'),
            text: t('创建知识空间后，可上传企业文档并按部门、成员或场景包受控分发'),
            action: canCreateSpace && button(t('新建知识空间'), { kind: 'primary', iconName: 'plus', onclick: () => openCreateSpaceDialog((created) => { location.hash = '#/knowledge/' + encodeURIComponent(created.id) }, spaces.map(s => s.slug)) }),
          })
          : empty({
            iconName: 'search',
            title: t('没有匹配的知识空间'),
            text: t('调整筛选条件或搜索关键词后再试'),
          }),
      }) as Node)
    }
    renderSpaces()
    mainPanel = panel({
      title: t('知识空间'),
      flush: true,
      body: [
        spaces.length > 0 && h('div', { class: 'toolbar' },
          h('div', { class: 'segmented small', role: 'group', 'aria-label': t('空间类型筛选') }, ...typeFilterBtns),
          spaces.length > 3 && searchBox(t('搜索知识空间（名称、标识、简介）'), (val) => { spaceSearch = val; renderSpaces() }),
          h('span', { class: 'spacer' }),
          countLabel),
        tableHost,
      ],
    })
  } else {
    const statusSel = select([
      ['pending', t('待审核')],
      ['approved', t('已通过')],
      ['rejected', t('已驳回')],
      ['all', t('全部状态')],
    ], statusFilter, (val) => { location.hash = '#/knowledge?view=submissions&status=' + encodeURIComponent(val) }, t('状态筛选'), 'small')
    const statusLabel: Record<string, readonly [string, string]> = {
      pending: [t('待审核'), 'warn plain'],
      approved: [t('已通过'), 'ok plain'],
      rejected: [t('已驳回'), 'bad plain'],
    }
    mainPanel = panel({
      title: t('员工共享审核'),
      actions: [statusSel],
      flush: true,
      body: table([
        { label: t('标题 / 路径'), cell: (sub) => h('div', {},
          h('div', { class: 'cell-title' }, sub.title),
          h('div', { class: 'cell-sub mono' }, sub.relPath)) },
        { label: t('目标空间'), cell: (sub) => sub.spaceName ?? sub.spaceId },
        { label: t('提交人'), cell: (sub) => sub.userName ?? sub.userId },
        { label: t('大小'), cell: (sub) => bytes(sub.sizeBytes) },
        { label: t('状态'), cell: (sub) => {
          const [text, tone] = statusLabel[sub.status] ?? [sub.status, 'plain']
          return badge(text, tone)
        } },
        { label: t('提交时间'), cell: (sub) => timeCell(Date.parse(sub.createdAt)) },
        { label: '', className: 'right', cell: (sub) => h('div', { class: 'kb-row-actions' },
          button(t('预览'), { kind: 'small ghost', onclick: () => openPreviewDrawer({
            title: sub.title,
            relPath: sub.relPath,
            sizeBytes: sub.sizeBytes,
            mimeType: sub.mimeType,
            previewUrl: '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/preview',
            downloadUrl: '/admin/api/kb/submissions/' + encodeURIComponent(sub.id) + '/download',
          }) }),
          (sub.note || sub.reviewNote || sub.reviewedAt) && button(t('审核信息'), { kind: 'small ghost', onclick: () => openSubmissionDetailDialog(sub) }),
          (writable || (ctx.me.role !== 'auditor' && managedSpaceSet.has(sub.spaceId))) && sub.status === 'pending' && button(t('审核'), { kind: 'small primary', onclick: () => openReviewDialog(sub, () => { void ctx.refresh() }) })) },
      ], subRes.submissions ?? [], {
        emptyState: empty({ iconName: 'checkCircle', title: t('暂无匹配投稿'), text: t('员工从客户端右键共享的产出物会进入此列表等待审核') }),
      }),
    })
  }

  ctx.render([{ label: t('知识库') }], [
    pageHead({
      title: t('知识库'),
      actions: [
        canCreateSpace && (view === 'submissions' || spaces.length > 0) && button(t('新建知识空间'), { kind: 'primary', iconName: 'plus', onclick: () => openCreateSpaceDialog((created) => { location.hash = '#/knowledge/' + encodeURIComponent(created.id) }, spaces.map(s => s.slug)) }),
      ].filter(Boolean),
    }),
    listTabs,
    quotaStrip,
    volume?.warning && callout('warn', tf('知识库存储挂载卷剩余空间偏低（剩余 {free} / 总计 {total}，路径 {path}），请及时扩容或清理过期文件', { free: bytes(volume.freeBytes), total: bytes(volume.totalBytes), path: volume.path })),
    mainPanel,
  ].filter(Boolean))
}

async function collectDroppedFiles(dataTransfer: DataTransfer | null): Promise<DroppedFileItem[]> {
  const out: DroppedFileItem[] = []
  const items = [...(dataTransfer?.items ?? [])]
  const MAX_DROP_FILES = 500
  const MAX_DROP_DEPTH = 16
  const MAX_DROP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
  let totalBytes = 0
  let truncated = false
  const pushFile = (file: File, rel: string): boolean => {
    if (out.length >= MAX_DROP_FILES || totalBytes + file.size > MAX_DROP_TOTAL_BYTES) {
      truncated = true
      return false
    }
    if (!IGNORED_UPLOAD_NAMES.has(file.name.toLowerCase())) {
      out.push({ file, rel })
      totalBytes += file.size
    }
    return true
  }
  const readEntry = async (entry: FileSystemEntry | null, prefix: string, depth: number): Promise<void> => {
    if (!entry || truncated) return
    if (depth > MAX_DROP_DEPTH) {
      truncated = true
      return
    }
    if (entry.isFile) {
      const fileEntry = entry as WebkitFileEntry
      if (typeof fileEntry.file === 'function') {
        const getFile = fileEntry.file.bind(fileEntry)
        await new Promise<void>((resolve) => {
          getFile((file) => {
            pushFile(file, prefix ? prefix + '/' + file.name : file.name)
            resolve()
          }, () => resolve())
        })
      }
      return
    }
    if (entry.isDirectory) {
      const dirEntry = entry as WebkitDirectoryEntry
      if (typeof dirEntry.createReader === 'function') {
        const reader = dirEntry.createReader()
        const children: FileSystemEntry[] = []
        for (;;) {
          const batch = await new Promise<FileSystemEntry[]>((resolve) => {
            reader.readEntries((entries) => resolve(entries), () => resolve([]))
          })
          if (batch.length === 0) break
          children.push(...batch)
          if (children.length > MAX_DROP_FILES * 2) {
            truncated = true
            break
          }
        }
        const nextPrefix = prefix ? prefix + '/' + entry.name : entry.name
        for (const child of children) {
          if (truncated) break
          await readEntry(child, nextPrefix, depth + 1)
        }
      }
    }
  }
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter((entry): entry is FileSystemEntry => entry !== null)
  if (entries.length > 0) {
    for (const entry of entries) {
      if (truncated) break
      await readEntry(entry, '', 0)
    }
    if (truncated) toast(tf('拖拽文件超过上限（最多 {n} 个文件 / {depth} 层目录 / 2 GB），超出部分已忽略', { n: MAX_DROP_FILES, depth: MAX_DROP_DEPTH }), 'warn')
    return out
  }
  for (const file of [...(dataTransfer?.files ?? [])]) {
    if (!pushFile(file, file.webkitRelativePath || file.name)) break
  }
  if (truncated) toast(tf('拖拽文件超过上限（最多 {n} 个文件 / {depth} 层目录 / 2 GB），超出部分已忽略', { n: MAX_DROP_FILES, depth: MAX_DROP_DEPTH }), 'warn')
  return out
}

async function uploadBatchFiles(
  spaceId: string,
  fileItems: readonly DroppedFileItem[],
  targetPrefix: string,
  onProgress: ((done: number, total: number) => void) | undefined,
  onDone: () => void,
): Promise<void> {
  const cleanPrefix = targetPrefix.trim().replace(/^\/+|\/+$/g, '')
  let uploaded = 0
  const failures: string[] = []
  let needsCommit = false
  let commitFailed = false
  try {
    for (let i = 0; i < fileItems.length; i += 1) {
      const item = fileItems[i]
      if (item === undefined) continue
      const { file, rel } = item
      onProgress?.(i, fileItems.length)
      const relPath = cleanPrefix ? cleanPrefix + '/' + rel : rel
      try {
        await apiBinary(
          'POST',
          '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/documents?batchCommit=0',
          file,
          'application/octet-stream',
          {
            'X-KB-Rel-Path': encodeURIComponent(relPath),
            'X-KB-Title': encodeURIComponent(file.name),
          },
        )
        uploaded += 1
        needsCommit = true
      } catch (error) {
        failures.push(`${rel}: ${errorMessage(error) || t('上传失败')}`)
      }
    }
  } finally {
    if (needsCommit) {
      try {
        await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/commit', {})
      } catch (commitError) {
        commitFailed = true
        toast(tf('文档已上传，但同步版本发布失败：{detail}', { detail: errorMessage(commitError) }), 'bad')
      }
    }
    onProgress?.(fileItems.length, fileItems.length)
    if (uploaded > 0) onDone()
  }
  if (failures.length > 0) {
    toast(tf('已上传 {ok} 个，失败 {fail} 个：{detail}', { ok: uploaded, fail: failures.length, detail: failures.slice(0, 3).join('; ') }), 'bad')
  } else if (!commitFailed) {
    toast(tf('已上传 {n} 个文档', { n: uploaded }))
  }
}

function openDocumentMetaDialog(spaceId: string, doc: KbDocumentSummary, onDone: () => void): void {
  const parentPath = parentDirOfPath(doc.relPath)
  const currentFileName = fileNameOf(doc.relPath)
  const initialTags = (doc.tags ?? []).join(', ')
  const fileNameInput = h('input', { value: currentFileName, class: 'mono', 'data-modal-autofocus': true })
  const titleInput = h('input', { value: doc.title })
  const tagsInput = h('input', { value: initialTags, placeholder: t('多个标签以逗号分隔') })
  void openDialog<boolean>({
    title: t('重命名 / 编辑信息'),
    isDirty: () => fileNameInput.value.trim() !== currentFileName
      || titleInput.value.trim() !== doc.title
      || tagsInput.value.trim() !== initialTags,
    build: (close) => {
      const fileErr = h('div', { class: 'error', role: 'alert' })
      const saveBtn = button(t('保存'), {
        kind: 'primary',
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            const err = validateConsoleSingleSegmentName(fileNameInput.value)
            if (err !== null) {
              setFieldError(fileNameInput, fileErr, singleSegmentNameErrorText(err))
              return
            }
            const nextFileName = fileNameInput.value.trim()
            const nextRelPath = parentPath === '' ? nextFileName : parentPath + '/' + nextFileName
            try {
              await api('PATCH', '/admin/api/kb/documents/' + encodeURIComponent(doc.id), {
                relPath: nextRelPath,
                title: titleInput.value.trim(),
                tags: tagsInput.value.split(',').map(s => s.trim()).filter(Boolean),
                expectedSpaceId: doc.spaceId ?? spaceId,
                expectedVersion: doc.currentVersion,
                ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
              })
              toast(t('已更新文档信息'))
              close(true)
              onDone()
            } catch (error) {
              if (isApiError(error) && error.status === 409 && error.code === 'kb_version_conflict') {
                close(false)
                onDone()
              }
              throw error
            }
          })
        },
      })
      fileNameInput.addEventListener('input', () => {
        const err = validateConsoleSingleSegmentName(fileNameInput.value)
        if (err === 'invalid') {
          setFieldError(fileNameInput, fileErr, singleSegmentNameErrorText('invalid'))
        } else {
          setFieldError(fileNameInput, fileErr, '')
        }
        saveBtn.disabled = err !== null
      })
      return {
        body: [
          h('div', { class: 'kb-move-readonly' },
            h('span', { class: 'kb-move-label' }, t('所在目录')),
            h('span', { class: 'mono' }, parentPath === '' ? t('根目录') : parentPath)),
          field(t('文件名'), fileNameInput, null, fileErr),
          field(t('显示标题'), titleInput),
          field(t('标签'), tagsInput),
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          saveBtn,
        ],
      }
    },
  })
}

type ConsoleMoveTarget =
  | { kind: 'doc'; doc: KbDocumentSummary; fromPath: string; name: string }
  | { kind: 'folder'; prefix: string; fromPath: string; name: string }

function openMoveTargetDialog(options: {
  target: ConsoleMoveTarget
  sourceSpace: KbSpaceDetail
  sourceDocs: readonly KbDocumentSummary[]
  sourceFolders: readonly string[]
  writableSpaces: readonly KbSpaceSummary[]
  onDone: () => void
}): void {
  const { target, sourceSpace, sourceDocs, sourceFolders, writableSpaces, onDone } = options
  const sourceSpaceId = sourceSpace.id
  const spacesPool: KbSpaceSummary[] = writableSpaces.some(s => s.id === sourceSpaceId)
    ? [...writableSpaces]
    : [sourceSpace, ...writableSpaces]
  const initialParent = parentDirOfPath(target.fromPath)
  let targetSpaceId = sourceSpaceId
  let selectedFolder = initialParent
  let creatingFolder = false
  let dialogClosed = false
  let moved = false
  let loadAbort: AbortController | null = null
  let createdInSourceSpace = false
  const newFolderInput = h('input', { placeholder: t('在当前选中目录下新建子文件夹名') })

  void openDialog<boolean>({
    title: target.kind === 'folder' ? t('移动文件夹') : t('移动文档'),
    isDirty: () => (creatingFolder && newFolderInput.value.trim() !== '')
      || targetSpaceId !== sourceSpaceId
      || selectedFolder !== initialParent,
    build: (close) => {
      let filterQuery = ''
      let loading = false
      let loadErr: string | null = null
      let loadSeq = 0
      const expanded = new Set<string>([''])
      if (initialParent !== '') {
        const parts = initialParent.split('/')
        for (let i = 0; i < parts.length; i += 1) expanded.add(parts.slice(0, i + 1).join('/'))
      }
      const cache = new Map<string, { docs: KbDocumentSummary[]; folders: string[] }>([
        [sourceSpace.id, { docs: [...sourceDocs], folders: [...sourceFolders] }],
      ])

      const treeHost = h('div', {
        class: 'kb-tree kb-move-tree',
        role: 'tree',
        'aria-label': t('目标文件夹'),
        onkeydown: (event: KeyboardEvent) => {
          if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return
          const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]:not([aria-disabled="true"])')]
          const current = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[role="treeitem"]') : null
          if (current === null) return
          const index = items.indexOf(current)
          if (index < 0) return
          event.preventDefault()
          if (event.key === 'ArrowDown' && index < items.length - 1) items[index + 1]?.focus()
          else if (event.key === 'ArrowUp' && index > 0) items[index - 1]?.focus()
          else if (event.key === 'ArrowRight') {
            if (current.getAttribute('aria-expanded') === 'false') current.querySelector<HTMLElement>('.kb-tree-toggle')?.click()
            else if (index < items.length - 1) items[index + 1]?.focus()
          } else if (event.key === 'ArrowLeft') {
            if (current.getAttribute('aria-expanded') === 'true') current.querySelector<HTMLElement>('.kb-tree-toggle')?.click()
          }
        },
      })
      const previewPathEl = h('span', { class: 'mono' })
      const crossSpaceHint = h('div', { class: 'muted kb-move-note hidden' }, t('跨空间移动后将继承目标空间及目标目录的访问与维护权限'))
      const statusHint = h('div', { class: 'kb-move-status hidden' })
      const createRow = h('div', { class: 'kb-move-create-row hidden' })
      const newFolderErr = h('div', { class: 'error', role: 'alert' })

      const isSameOrChild = (candidateLower: string, folderLower: string): boolean => (
        folderLower === '' || candidateLower === folderLower || candidateLower.startsWith(folderLower + '/')
      )

      const currentSpaceName = (): string => (
        spacesPool.find(s => s.id === targetSpaceId)?.name ?? sourceSpace.name
      )

      const currentTreeState = () => cache.get(targetSpaceId) ?? { docs: [], folders: [] }

      const evaluate = (): { destinationPath: string; crossSpace: boolean; canSubmit: boolean; blockText: string | null } => {
        const cleanFolder = normalizeFolderPath(selectedFolder)
        const destinationPath = cleanFolder === '' ? target.name : cleanFolder + '/' + target.name
        const crossSpace = targetSpaceId !== sourceSpace.id
        const destLower = destinationPath.toLowerCase()
        const fromLower = target.fromPath.toLowerCase()
        if (!crossSpace && target.kind === 'folder' && isSameOrChild(cleanFolder.toLowerCase(), fromLower)) {
          return { destinationPath, crossSpace, canSubmit: false, blockText: t('不能将文件夹移动到自身或其子目录下') }
        }
        if (!crossSpace && destLower === fromLower) {
          return { destinationPath, crossSpace, canSubmit: false, blockText: t('已在当前位置，请选择其他目标目录或空间') }
        }
        const state = currentTreeState()
        const folderLowers = new Set<string>()
        for (const folder of state.folders) {
          const clean = normalizeFolderPath(folder).toLowerCase()
          if (clean === '') continue
          const parts = clean.split('/')
          for (let i = 0; i < parts.length; i += 1) folderLowers.add(parts.slice(0, i + 1).join('/'))
        }
        for (const doc of state.docs) {
          const clean = normalizeFolderPath(doc.relPath).toLowerCase()
          const parts = clean.split('/')
          for (let i = 0; i < parts.length - 1; i += 1) folderLowers.add(parts.slice(0, i + 1).join('/'))
        }
        for (const doc of state.docs) {
          if (!crossSpace && target.kind === 'doc' && doc.id === target.doc.id) continue
          const docLower = normalizeFolderPath(doc.relPath).toLowerCase()
          if (!crossSpace && target.kind === 'folder' && isSameOrChild(docLower, fromLower)) continue
          if (docLower === destLower || docLower.startsWith(destLower + '/') || destLower.startsWith(docLower + '/')) {
            return { destinationPath, crossSpace, canSubmit: false, blockText: t('目标目录中已存在同名文件或文件夹') }
          }
        }
        for (const folderLower of folderLowers) {
          if (!crossSpace && target.kind === 'folder' && isSameOrChild(folderLower, fromLower)) continue
          if (folderLower === destLower || folderLower.startsWith(destLower + '/')) {
            return { destinationPath, crossSpace, canSubmit: false, blockText: t('目标目录中已存在同名文件或文件夹') }
          }
        }
        return { destinationPath, crossSpace, canSubmit: true, blockText: null }
      }

      const submitBtn = button(t('移动到此处'), {
        kind: 'primary',
        disabled: true,
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (loading || loadErr !== null) return
            const evalRes = evaluate()
            if (!evalRes.canSubmit) return
            const nextTargetSpaceId = evalRes.crossSpace ? targetSpaceId : undefined
            if (target.kind === 'doc') {
              try {
                await api('PATCH', '/admin/api/kb/documents/' + encodeURIComponent(target.doc.id), {
                  relPath: evalRes.destinationPath,
                  expectedSpaceId: target.doc.spaceId ?? sourceSpaceId,
                  expectedVersion: target.doc.currentVersion,
                  ...(target.doc.docRevision !== undefined ? { expectedRevision: target.doc.docRevision } : {}),
                  ...(nextTargetSpaceId !== undefined ? { targetSpaceId: nextTargetSpaceId } : {}),
                })
              } catch (error) {
                if (isApiError(error) && error.status === 409 && error.code === 'kb_version_conflict') {
                  moved = true
                  if (!dialogClosed) close(false)
                  onDone()
                }
                throw error
              }
              toast(evalRes.crossSpace
                ? tf('已移动到「{space}」：{path}', { space: currentSpaceName(), path: evalRes.destinationPath })
                : t('已移动文档'))
            } else {
              await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(sourceSpaceId) + '/folders/rename', {
                fromPrefix: target.prefix,
                toPrefix: evalRes.destinationPath,
                ...(nextTargetSpaceId !== undefined ? { targetSpaceId: nextTargetSpaceId } : {}),
              }, { timeoutMs: 120_000 })
              toast(evalRes.crossSpace
                ? tf('已移动到「{space}」：{path}', { space: currentSpaceName(), path: evalRes.destinationPath })
                : t('已移动文件夹'))
            }
            moved = true
            if (!dialogClosed) close(true)
            onDone()
          }).finally(() => {
            if (!dialogClosed) updateFooterState()
          })
        },
      })

      let syncCreateFolderButtons = () => {}

      const updateFooterState = () => {
        const evalRes = evaluate()
        previewPathEl.textContent = currentSpaceName() + ' / ' + evalRes.destinationPath
        crossSpaceHint.classList.toggle('hidden', !evalRes.crossSpace)
        if (evalRes.blockText !== null) {
          statusHint.textContent = evalRes.blockText
          statusHint.classList.remove('hidden')
        } else {
          statusHint.textContent = ''
          statusHint.classList.add('hidden')
        }
        submitBtn.disabled = loading || loadErr !== null || !evalRes.canSubmit
        syncCreateFolderButtons()
      }

      const makeGuides = (depth: number) => {
        if (depth <= 0) return null
        return h('span', { class: 'kb-tree-guides', 'aria-hidden': 'true' },
          Array.from({ length: depth }, () => h('span', { class: 'kb-tree-guide' })))
      }

      const drawTree = () => {
        let savedFocus: { folderPath: string; isToggle: boolean } | null = null
        const activeEl = document.activeElement
        if (activeEl instanceof HTMLElement && treeHost.contains(activeEl)) {
          const activeRow = activeEl.closest('[role="treeitem"]')
          const fp = activeRow?.getAttribute('data-folder-path')
          if (fp !== null && fp !== undefined) {
            savedFocus = { folderPath: fp, isToggle: activeEl.classList.contains('kb-tree-toggle') }
          }
        }
        if (loading) {
          treeHost.replaceChildren(skeletonList(4))
          updateFooterState()
          return
        }
        if (loadErr !== null) {
          treeHost.replaceChildren(h('div', { class: 'kb-move-error' },
            h('span', {}, loadErr),
            button(t('重试'), { kind: 'small', onclick: () => { void loadSpace(targetSpaceId, true) } })))
          updateFooterState()
          return
        }
        const state = currentTreeState()
        const treeData = buildDirectoryTree(state.docs, state.folders, [])
        const q = filterQuery.trim().toLowerCase()
        const visibleDirs = new Set<string>([''])
        if (q !== '') {
          const visit = (node: DirectoryTreeNode<KbDocumentSummary>): boolean => {
            const selfHit = node.path !== '' && (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q))
            let childHit = false
            for (const child of node.children) {
              if (visit(child)) childHit = true
            }
            if (selfHit || childHit) {
              visibleDirs.add(node.path)
              return true
            }
            return false
          }
          visit(treeData.root)
        }
        const crossSpace = targetSpaceId !== sourceSpace.id
        const fromLower = target.fromPath.toLowerCase()
        const rows: HTMLElement[] = []
        const renderNode = (node: DirectoryTreeNode<KbDocumentSummary>) => {
          if (q !== '' && !visibleDirs.has(node.path)) return
          const childDirs = q === '' ? node.children : node.children.filter(c => visibleDirs.has(c.path))
          const hasChildren = childDirs.length > 0
          const isExpanded = node.path === '' || q !== '' || expanded.has(node.path)
          const isSelected = selectedFolder === node.path
          const disabledSelf = !crossSpace && target.kind === 'folder' && isSameOrChild(node.path.toLowerCase(), fromLower)
          const label = node.path === '' ? t('根目录') : node.name
          const toggle = hasChildren
            ? h('button', {
              type: 'button',
              class: 'kb-tree-toggle' + (isExpanded ? ' expanded' : ''),
              'aria-label': isExpanded ? t('收起') : t('展开'),
              onclick: (event: MouseEvent) => {
                event.stopPropagation()
                if (expanded.has(node.path)) expanded.delete(node.path)
                else expanded.add(node.path)
                drawTree()
              },
            }, icon('chevron'))
            : h('span', { class: 'kb-tree-toggle-gap' })
          rows.push(h('div', {
            class: 'kb-tree-row' + (isSelected ? ' active' : '') + (disabledSelf ? ' disabled' : ''),
            role: 'treeitem',
            'data-folder-path': node.path,
            'aria-selected': isSelected ? 'true' : 'false',
            'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : undefined,
            'aria-disabled': disabledSelf ? 'true' : undefined,
            tabindex: disabledSelf ? '-1' : '0',
            onclick: () => {
              if (disabledSelf) return
              selectedFolder = node.path
              if (hasChildren && !expanded.has(node.path)) expanded.add(node.path)
              drawTree()
            },
            onkeydown: (event: KeyboardEvent) => {
              if (event.target !== event.currentTarget) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                if (!disabledSelf) {
                  selectedFolder = node.path
                  drawTree()
                }
              }
            },
          },
          makeGuides(node.depth),
          toggle,
          icon(node.path === '' ? 'folderOpen' : 'folder'),
          h('span', { class: 'kb-tree-label' }, label),
          disabledSelf && h('span', { class: 'muted kb-move-tag' }, t('当前项'))))
          if (hasChildren && isExpanded) {
            for (const child of childDirs) renderNode(child)
          }
        }
        renderNode(treeData.root)
        treeHost.replaceChildren(...rows)
        if (savedFocus !== null) {
          const matchedRow = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
            .find(el => el.getAttribute('data-folder-path') === savedFocus.folderPath)
          if (matchedRow) {
            const targetEl = savedFocus.isToggle ? matchedRow.querySelector<HTMLElement>('.kb-tree-toggle') : null
            ;(targetEl ?? matchedRow).focus()
          }
        }
        updateFooterState()
      }

      const loadSpace = async (spaceId: string, force = false) => {
        loadAbort?.abort()
        loadAbort = null
        if (!force && cache.has(spaceId)) {
          loadSeq += 1
          loading = false
          loadErr = null
          drawTree()
          return
        }
        const seq = ++loadSeq
        const controller = new AbortController()
        loadAbort = controller
        loading = true
        loadErr = null
        drawTree()
        try {
          const [detail, spaceDocs] = await Promise.all([
            api<KbSpaceDetail>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId), undefined, { signal: controller.signal }),
            api<KbDocumentSummary[]>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/documents', undefined, { signal: controller.signal }),
          ])
          if (dialogClosed || seq !== loadSeq || targetSpaceId !== spaceId) return
          cache.set(spaceId, {
            docs: Array.isArray(spaceDocs) ? spaceDocs : [],
            folders: Array.isArray(detail.folders) ? detail.folders : [],
          })
          loading = false
          drawTree()
        } catch (error) {
          if (dialogClosed || seq !== loadSeq || targetSpaceId !== spaceId || isAbortError(error)) return
          loading = false
          loadErr = errorMessage(error) || t('加载目标空间目录失败')
          drawTree()
        } finally {
          if (loadAbort === controller) loadAbort = null
        }
      }

      const createFolderConfirmBtn = button(t('新建'), {
        kind: 'small',
        disabled: true,
        onclick: (event: MouseEvent) => {
          const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
          void busy(btn, async () => {
            if (loading || loadErr !== null) return
            const err = validateConsoleSingleSegmentName(newFolderInput.value)
            if (err !== null) {
              setFieldError(newFolderInput, newFolderErr, singleSegmentNameErrorText(err))
              return
            }
            const seg = newFolderInput.value.trim()
            const fullPath = selectedFolder === '' ? seg : selectedFolder + '/' + seg
            if (fullPath.length > 240) {
              setFieldError(newFolderInput, newFolderErr, t('文件夹完整路径不能超过 240 个字符'))
              return
            }
            const spaceIdAtSubmit = targetSpaceId
            const created = await api<{ path: string; created?: boolean }>('POST', '/admin/api/kb/spaces/' + encodeURIComponent(spaceIdAtSubmit) + '/folders', { path: fullPath })
            const createdPath = created.path || fullPath
            if (spaceIdAtSubmit === sourceSpaceId) createdInSourceSpace = true
            if (dialogClosed) return
            if (spaceIdAtSubmit === targetSpaceId) {
              const cur = currentTreeState()
              if (!cur.folders.some(f => f.toLowerCase() === createdPath.toLowerCase())) cur.folders.push(createdPath)
              cache.set(spaceIdAtSubmit, cur)
              const parts = createdPath.split('/')
              for (let i = 0; i < parts.length; i += 1) expanded.add(parts.slice(0, i + 1).join('/'))
              selectedFolder = createdPath
              creatingFolder = false
              newFolderInput.value = ''
              setFieldError(newFolderInput, newFolderErr, '')
              createRow.classList.add('hidden')
              toast(tf('已创建文件夹：{path}', { path: createdPath }))
              drawTree()
            } else {
              const cached = cache.get(spaceIdAtSubmit)
              if (cached !== undefined && !cached.folders.some(f => f.toLowerCase() === createdPath.toLowerCase())) {
                cached.folders.push(createdPath)
              }
              toast(tf('已创建文件夹：{path}', { path: createdPath }))
            }
          }).finally(() => {
            if (!dialogClosed) updateFooterState()
          })
        },
      })
      const resetInlineCreate = () => {
        creatingFolder = false
        newFolderInput.value = ''
        setFieldError(newFolderInput, newFolderErr, '')
        createRow.classList.add('hidden')
        syncCreateFolderButtons()
      }

      newFolderInput.addEventListener('input', () => {
        const err = validateConsoleSingleSegmentName(newFolderInput.value)
        if (err === 'invalid') {
          setFieldError(newFolderInput, newFolderErr, singleSegmentNameErrorText('invalid'))
        } else {
          setFieldError(newFolderInput, newFolderErr, '')
        }
        syncCreateFolderButtons()
      })
      newFolderInput.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'Enter') {
          if (!createFolderConfirmBtn.disabled) {
            event.preventDefault()
            createFolderConfirmBtn.click()
          }
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          resetInlineCreate()
        }
      })
      createRow.replaceChildren(
        newFolderInput,
        createFolderConfirmBtn,
        button(t('取消'), {
          kind: 'small',
          onclick: () => {
            resetInlineCreate()
          },
        }),
      )

      const filterBox = searchBox(t('筛选目标文件夹…'), (value) => {
        filterQuery = value
        drawTree()
      })

      const spaceControl = spacesPool.length > 1
        ? field(t('目标知识空间'), select(
          spacesPool.map(sp => [sp.id, `${sp.name} (${sp.spaceType === 'project' ? t('项目空间') : t('部门空间')})`]),
          targetSpaceId,
          (nextId) => {
            if (nextId === targetSpaceId) return
            targetSpaceId = nextId
            selectedFolder = ''
            expanded.clear()
            expanded.add('')
            filterQuery = ''
            const filterInput = filterBox.querySelector<HTMLInputElement>('input')
            if (filterInput !== null && filterInput.value !== '') {
              filterInput.value = ''
              filterInput.dispatchEvent(new Event('input', { bubbles: true }))
            }
            resetInlineCreate()
            void loadSpace(nextId, false)
          },
          t('目标知识空间'),
        ))
        : h('div', { class: 'kb-move-readonly' },
          h('span', { class: 'kb-move-label' }, t('目标知识空间')),
          h('span', { class: 'kb-move-space-name' }, sourceSpace.name))

      const newFolderToggle = button(t('新建文件夹'), {
        kind: 'small',
        iconName: 'plus',
        onclick: () => {
          if (loading || loadErr !== null) return
          if (creatingFolder) {
            resetInlineCreate()
          } else {
            creatingFolder = true
            createRow.classList.remove('hidden')
            syncCreateFolderButtons()
            newFolderInput.focus()
          }
        },
      })

      syncCreateFolderButtons = () => {
        const unavailable = loading || loadErr !== null
        newFolderToggle.disabled = unavailable
        createFolderConfirmBtn.disabled = unavailable || validateConsoleSingleSegmentName(newFolderInput.value) !== null
      }

      drawTree()

      return {
        body: [
          h('div', { class: 'kb-move-readonly' },
            h('span', { class: 'kb-move-label' }, t('当前目录')),
            h('span', { class: 'mono' }, sourceSpace.name + ' / ' + target.fromPath)),
          spaceControl,
          h('div', { class: 'kb-move-tools' }, filterBox, newFolderToggle),
          createRow,
          newFolderErr,
          h('div', { class: 'kb-move-tree-box' }, treeHost),
          h('div', { class: 'kb-move-preview' },
            h('span', { class: 'kb-move-label' }, t('目标位置')),
            previewPathEl),
          crossSpaceHint,
          statusHint,
        ],
        actions: [
          button(t('取消'), { onclick: () => { close() } }),
          submitBtn,
        ],
      }
    },
  }).finally(() => {
    dialogClosed = true
    loadAbort?.abort()
    loadAbort = null
    if (!moved && createdInSourceSpace) onDone()
  })
}

async function openVersionsDrawer(spaceId: string, doc: KbDocumentSummary, writable: boolean, onDone: () => void): Promise<void> {
  const detail = await api<KbDocumentDetail>('GET', '/admin/api/kb/documents/' + encodeURIComponent(doc.id))
  void openDialog<boolean>({
    title: tf('版本历史：{title}', { title: doc.title }),
    wide: true,
    drawer: true,
    build: (close) => ({
      body: [
        h('div', { class: 'kb-preview-meta muted mono' }, detail.relPath),
        table([
          { label: t('版本'), cell: (v) => h('span', { class: 'mono' }, 'v' + String(v.version) + (v.version === detail.currentVersion ? ' · ' + t('当前') : '')) },
          { label: t('大小'), cell: (v) => bytes(v.sizeBytes) },
          { label: t('变更说明'), cell: (v) => v.changeNote || '—' },
          { label: t('时间'), cell: (v) => timeCell(v.createdAt) },
          { label: '', className: 'right', cell: (v) => writable && v.version !== detail.currentVersion && button(t('回滚到此版本'), {
            kind: 'small ghost',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                try {
                  await api('POST', '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/rollback', {
                    version: v.version,
                    expectedSpaceId: detail.spaceId ?? doc.spaceId ?? spaceId,
                    expectedVersion: detail.currentVersion,
                    ...(detail.docRevision !== undefined ? { expectedRevision: detail.docRevision } : {}),
                  })
                  toast(tf('已回滚至 v{n}', { n: v.version }))
                  close(true)
                  onDone()
                } catch (error) {
                  if (isApiError(error) && error.status === 409) {
                    close(false)
                    onDone()
                  }
                  throw error
                }
              })
            },
          }) },
        ], detail.versions ?? []),
      ],
      actions: [button(t('关闭'), { onclick: () => { close() } })],
    }),
  })
}

export async function renderDetail(ctx: KnowledgeRouteContext, spaceId: string, rawTab = 'documents'): Promise<void> {
  const isSecadminOnly = ctx.me.role === 'secadmin'
  const tab = rawTab === 'permissions' || rawTab === 'settings'
    ? rawTab
    : (isSecadminOnly ? 'permissions' : 'documents')
  const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined
  const [space, docs, allSpaces, orgPicker, allProfiles] = await Promise.all([
    api<KbSpaceDetail>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId), undefined, reqOpts),
    tab === 'documents' && !isSecadminOnly
      ? api<KbDocumentSummary[]>('GET', '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/documents', undefined, reqOpts)
      : Promise.resolve<KbDocumentSummary[]>([]),
    tab === 'documents' && !isSecadminOnly
      ? api<KbSpaceSummary[]>('GET', '/admin/api/kb/spaces?includeArchived=1', undefined, reqOpts).catch((): KbSpaceSummary[] => [])
      : Promise.resolve<KbSpaceSummary[]>([]),
    tab === 'permissions'
      ? api<KbOrgPickerResponse>('GET', '/admin/api/kb/org-picker', undefined, reqOpts).catch((): KbOrgPickerResponse => ({ departments: [], users: [], allowTenant: false, crossDeptAllowed: false }))
      : Promise.resolve<KbOrgPickerResponse>({ departments: [], users: [], allowTenant: true, crossDeptAllowed: true }),
    tab === 'permissions' && !ctx.isKbManagerOnly()
      ? api<ProfileRecord[]>('GET', '/admin/api/profiles', undefined, reqOpts).catch((): ProfileRecord[] => [])
      : Promise.resolve<ProfileRecord[]>([]),
  ])
  const departments = orgPicker.departments ?? []
  const users = orgPicker.users ?? []
  const pickerServiceAccounts = orgPicker.serviceAccounts ?? []
  const isAuditor = ctx.me.role === 'auditor'
  const canEditContent = !isAuditor && (ctx.canManageKbGlobal() || space.canManage === true) && space.archivedAt === null
  const canEditPerms = !isAuditor && (ctx.canManageSecurity() || space.canManage === true || space.canManagePermissions === true) && space.archivedAt === null
  const canDelegateManagers = !isAuditor && (ctx.canManageSecurity() || space.canDelegateManagers === true) && space.archivedAt === null
  const canArchiveRestore = !isAuditor && (ctx.canManageKbGlobal() || space.canManage === true)
  const writable = canEditContent
  const scope = '#/knowledge/' + encodeURIComponent(space.id)

  const navTabs = tabs([
    ...(!isSecadminOnly ? [{ id: 'documents', label: t('文档管理'), href: scope + '/documents', count: space.fileCount }] : []),
    { id: 'permissions', label: t('访问与维护权限'), href: scope + '/permissions' },
    { id: 'settings', label: t('空间设置'), href: scope + '/settings' },
  ], tab)

  let body: Child
  if (tab === 'documents') {
    let selectedFolder = ''
    let searchText = ''
    let treeQuery = ''
    let listScope: 'current' | 'all' = 'current'
    const DOCS_PAGE_SIZE = 100
    let docsPage = 0
    const docsPagerHost = h('div', { class: 'toolbar hidden' })
    let treeSearchTimer: ReturnType<typeof setTimeout> | null = null
    let docSearchTimer: ReturnType<typeof setTimeout> | null = null
    if (ctx.signal) {
      ctx.signal.addEventListener('abort', () => {
        if (treeSearchTimer !== null) clearTimeout(treeSearchTimer)
        if (docSearchTimer !== null) clearTimeout(docSearchTimer)
      }, { once: true })
    }
    const extraFolders: string[] = Array.isArray(space.folders) ? [...space.folders] : []
    let treeData = buildDirectoryTree(docs, extraFolders, space.permissions)
    const expanded = new Set<string>([''])
    if (treeData.nodesByPath.size <= 30) {
      for (const child of treeData.root.children) expanded.add(child.path)
    }

    const rebuildTree = () => {
      treeData = buildDirectoryTree(docs, extraFolders, space.permissions)
    }
    const expandAncestors = (folderPath: string) => {
      expanded.add('')
      for (const anc of treeData.ancestorPaths(folderPath)) expanded.add(anc)
    }
    const hasNestedFolders = () => treeData.allFolderPaths.some(p => p.includes('/'))
    const allNestedExpanded = () => {
      const expandable = [...treeData.nodesByPath.values()].filter(n => n.path !== '' && (n.children.length > 0 || n.directDocs.length > 0))
      return expandable.length > 0 && expandable.every(n => expanded.has(n.path))
    }

    const fileInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden' })
    const dirInput = h('input', { type: 'file', multiple: true, class: 'visually-hidden' })
    dirInput.setAttribute('webkitdirectory', '')
    const uploadStatus = h('span', { class: 'muted kb-upload-status' })
    let uploadTargetOverride: string | null = null

    const expandAllBtn = button('', {
      kind: 'ghost icon-only small' + (hasNestedFolders() ? '' : ' hidden'),
      iconName: 'chevronsDown',
      title: t('展开全部'),
      onclick: () => {
        if (allNestedExpanded()) {
          expanded.clear()
          expanded.add('')
        } else {
          for (const node of treeData.nodesByPath.values()) expanded.add(node.path)
        }
        drawTree()
      },
    })

    const updateExpandAllBtn = () => {
      const nested = hasNestedFolders()
      expandAllBtn.classList.toggle('hidden', !nested)
      if (!nested) return
      const isAllOpen = allNestedExpanded()
      const label = isAllOpen ? t('收起全部') : t('展开全部')
      expandAllBtn.setAttribute('data-tooltip', label)
      expandAllBtn.setAttribute('aria-label', label)
      expandAllBtn.replaceChildren(icon(isAllOpen ? 'chevronsUp' : 'chevronsDown'))
    }

    const openCreateFolderDialog = (basePrefix = selectedFolder) => {
      const cleanBase = normalizeFolderPath(basePrefix)
      const folderErr = h('div', { class: 'error', role: 'alert' })
      let createBtnRef: HTMLButtonElement | null = null
      const input = h('input', {
        type: 'text',
        placeholder: t('输入新文件夹名称'),
        'data-modal-autofocus': '',
        oninput: () => { setFieldError(input, folderErr, '') },
        onkeydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault()
            createBtnRef?.click()
          }
        },
      })
      void openDialog<boolean>({
        title: t('新建文件夹'),
        compact: true,
        isDirty: () => input.value.trim() !== '',
        build: (close) => {
          const createBtn = button(t('创建'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const validated = validateConsoleMultiSegmentFolderPath(input.value, cleanBase)
              if (!validated.ok) {
                setFieldError(
                  input,
                  folderErr,
                  validated.reason === 'empty'
                    ? t('名称不能为空')
                    : t('路径不能包含反斜杠、空段、特殊控制字符、系统保留名或以句点结尾，且总长不超过 240 字符'),
                )
                input.focus()
                return
              }
              const fullPath = validated.fullPath
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                const created = await api<{ path: string; created?: boolean }>('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/folders', { path: fullPath })
                const createdPath = normalizeFolderPath(created.path || fullPath)
                if (createdPath !== '' && !extraFolders.some(f => f.toLowerCase() === createdPath.toLowerCase())) {
                  extraFolders.push(createdPath)
                }
                rebuildTree()
                selectedFolder = createdPath
                expandAncestors(createdPath)
                if (createdPath !== '') expanded.add(createdPath)
                listScope = 'current'
                docsPage = 0
                drawAll()
                toast(
                  created.created === false
                    ? tf('文件夹已存在，已定位：{path}', { path: createdPath })
                    : tf('已创建文件夹：{path}', { path: createdPath }),
                )
                close(true)
              })
            },
          })
          createBtnRef = createBtn
          return {
            body: [
              h('div', { class: 'kb-move-readonly' },
                h('span', { class: 'kb-move-label' }, t('所在目录')),
                h('span', { class: 'kb-move-space-name mono' }, cleanBase || t('根目录'))),
              field(t('文件夹名称'), input, t('将在当前目录下创建文件夹，支持用 / 创建多级目录'), folderErr),
            ],
            actions: [
              button(t('取消'), { onclick: () => { close() } }),
              createBtn,
            ],
          }
        },
      })
    }

    const openDocPreview = (doc: KbDocumentSummary) => {
      openPreviewDrawer({
        title: doc.title,
        relPath: doc.relPath,
        sizeBytes: doc.sizeBytes,
        mimeType: doc.mimeType,
        previewUrl: '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/preview',
        downloadUrl: '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/download',
      })
    }

    const selectFolder = (folderPath: string, shouldExpand = false) => {
      selectedFolder = normalizeFolderPath(folderPath)
      expandAncestors(selectedFolder)
      if (shouldExpand && selectedFolder !== '') expanded.add(selectedFolder)
      listScope = 'current'
      docsPage = 0
      drawAll()
    }

    const customPermLowerSet = new Set(
      (space.permissions ?? [])
        .map(rule => normalizeFolderPath(rule.pathPrefix ?? '').toLowerCase())
        .filter(Boolean),
    )

    const managedSpaceSet = new Set(ctx.me.capabilities?.managedSpaceIds ?? [])
    const writableTargetSpaces = allSpaces.filter(s => s.archivedAt === null && (ctx.canManageKbGlobal() || managedSpaceSet.has(s.id)))

    const openDocMenu = (anchor: HTMLElement, doc: KbDocumentSummary) => {
      const downloadUrl = '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '/download'
      const items: FloatingMenuItem[] = [
        {
          label: t('下载'),
          iconName: 'download',
          onclick: () => {
            void guardDownload(anchor, () => verifiedDownload(downloadUrl, fileNameOf(doc.relPath))).catch((error: unknown) => {
              if (!isApiError(error) || error.status !== 401) toast(errorMessage(error) || t('下载失败'), 'bad')
            })
          },
        },
        {
          label: t('版本历史'),
          iconName: 'history',
          onclick: () => {
            void openVersionsDrawer(space.id, doc, writable, () => { void ctx.refresh() }).catch((error: unknown) => toast(errorMessage(error) || t('加载失败'), 'bad'))
          },
        },
      ]
      if (writable) {
        items.push(
          {
            label: t('移动到…'),
            iconName: 'folder',
            onclick: () => openMoveTargetDialog({
              target: { kind: 'doc', doc, fromPath: doc.relPath, name: fileNameOf(doc.relPath) },
              sourceSpace: space,
              sourceDocs: docs,
              sourceFolders: extraFolders,
              writableSpaces: writableTargetSpaces,
              onDone: () => { void ctx.refresh() },
            }),
          },
          {
            label: t('重命名 / 编辑信息'),
            iconName: 'edit',
            onclick: () => openDocumentMetaDialog(space.id, doc, () => { void ctx.refresh() }),
          },
          'divider',
          {
            label: t('删除'),
            iconName: 'xCircle',
            danger: true,
            onclick: () => {
              void (async () => {
                if (!await confirmAction({ title: tf('删除「{name}」？', { name: doc.title }), text: t('文档将进入软删除保留期，客户端下次同步时自动移除'), confirmLabel: t('删除') })) return
                try {
                  const params = new URLSearchParams({
                    expectedSpaceId: doc.spaceId ?? space.id,
                    expectedVersion: String(doc.currentVersion),
                  })
                  if (doc.docRevision !== undefined) params.set('expectedRevision', String(doc.docRevision))
                  await api('DELETE', '/admin/api/kb/documents/' + encodeURIComponent(doc.id) + '?' + params.toString(), undefined)
                  toast(t('已删除文档'))
                  void ctx.refresh()
                } catch (error) {
                  toast(errorMessage(error) || t('删除失败'), 'bad')
                  if (isApiError(error) && error.status === 409) void ctx.refresh()
                }
              })()
            },
          },
        )
      }
      openFloatingMenu(anchor, items)
    }

    const openFolderMenu = (anchor: HTMLElement, node: DirectoryTreeNode<KbDocumentSummary>) => {
      const items: FloatingMenuItem[] = []
      if (writable) {
        items.push(
          {
            label: t('新建子目录'),
            iconName: 'plus',
            onclick: () => openCreateFolderDialog(node.path),
          },
          {
            label: t('上传到此目录'),
            iconName: 'upload',
            onclick: () => {
              selectFolder(node.path, true)
              uploadTargetOverride = node.path
              fileInput.click()
            },
          },
          {
            label: t('上传文件夹到此目录'),
            iconName: 'folder',
            onclick: () => {
              selectFolder(node.path, true)
              uploadTargetOverride = node.path
              dirInput.click()
            },
          },
        )
      }
      if (writable) {
        items.push('divider',
          {
            label: t('移动到…'),
            iconName: 'folder',
            onclick: () => openMoveTargetDialog({
              target: { kind: 'folder', prefix: node.path, fromPath: node.path, name: node.name },
              sourceSpace: space,
              sourceDocs: docs,
              sourceFolders: extraFolders,
              writableSpaces: writableTargetSpaces,
              onDone: () => { void ctx.refresh() },
            }),
          },
          {
            label: t('重命名目录'),
            iconName: 'edit',
            onclick: () => openFolderRenameDialog(space, node.path, () => { void ctx.refresh() }),
          })
      }
      if (items.length === 0) return
      openFloatingMenu(anchor, items)
    }

    const treeHost = h('div', {
      class: 'kb-tree',
      role: 'tree',
      'aria-label': t('目录结构'),
      onkeydown: (event: KeyboardEvent) => {
        if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(event.key)) return
        const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
        const current = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[role="treeitem"]') : null
        if (current === null) return
        const index = items.indexOf(current)
        if (index < 0) return
        event.preventDefault()
        if (event.key === 'ArrowDown' && index < items.length - 1) items[index + 1]?.focus()
        else if (event.key === 'ArrowUp' && index > 0) items[index - 1]?.focus()
        else if (event.key === 'ArrowRight') {
          if (current.getAttribute('aria-expanded') === 'false') current.querySelector<HTMLElement>('.kb-tree-toggle')?.click()
          else if (index < items.length - 1) items[index + 1]?.focus()
        } else if (event.key === 'ArrowLeft') {
          if (current.getAttribute('aria-expanded') === 'true') current.querySelector<HTMLElement>('.kb-tree-toggle')?.click()
        }
      },
    })
    const contextBarHost = h('div')
    const scopeHost = h('div')
    const dropBanner = h('div', { class: 'kb-drop-banner' })
    const docTableHost = h('div')

    const makeGuides = (depth: number) => {
      if (depth <= 0) return null
      return h('span', { class: 'kb-tree-guides', 'aria-hidden': 'true' },
        Array.from({ length: depth }, () => h('span', { class: 'kb-tree-guide' })))
    }

    const makeToggle = (nodePath: string, hasChildren: boolean, isExpanded: boolean) => {
      if (!hasChildren) return h('span', { class: 'kb-tree-toggle-gap' })
      return h('button', {
        type: 'button',
        class: 'kb-tree-toggle' + (isExpanded ? ' expanded' : ''),
        'aria-label': isExpanded ? t('收起') : t('展开'),
        onclick: (event: MouseEvent) => {
          event.stopPropagation()
          if (expanded.has(nodePath)) expanded.delete(nodePath)
          else expanded.add(nodePath)
          drawTree()
        },
      }, icon('chevron'))
    }

    const buildTreeFilter = (q: string) => {
      if (q === '') return null
      const visibleDirs = new Set<string>()
      const visibleDocs = new Set<string>()
      const expandForMatch = new Set<string>([''])
      const visit = (node: DirectoryTreeNode<KbDocumentSummary>): boolean => {
        const selfMatch = node.path !== '' && (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q))
        let childMatch = false
        for (const child of node.children) {
          if (visit(child)) childMatch = true
        }
        let docMatch = false
        for (const doc of node.directDocs) {
          const fileName = fileNameOf(doc.relPath).toLowerCase()
          if (doc.title.toLowerCase().includes(q) || doc.relPath.toLowerCase().includes(q) || fileName.includes(q)) {
            visibleDocs.add(doc.id)
            docMatch = true
          }
        }
        if (selfMatch || childMatch || docMatch) {
          visibleDirs.add(node.path)
          if (childMatch || docMatch) expandForMatch.add(node.path)
          for (const anc of treeData.ancestorPaths(node.path)) {
            visibleDirs.add(anc)
            expandForMatch.add(anc)
          }
          return true
        }
        return false
      }
      visit(treeData.root)
      return { visibleDirs, visibleDocs, expandForMatch }
    }

    const drawTree = () => {
      let restoreFocus: { folderPath: string | null; docId: string | null; subSelector: string | null } | null = null
      const activeEl = document.activeElement
      if (activeEl instanceof HTMLElement && treeHost.contains(activeEl)) {
        const activeRow = activeEl.closest('[role="treeitem"]')
        if (activeRow) {
          const folderPath = activeRow.getAttribute('data-folder-path')
          const docId = activeRow.getAttribute('data-doc-id')
          const subSelector = activeEl.classList.contains('kb-tree-toggle')
            ? '.kb-tree-toggle'
            : activeEl.classList.contains('kb-tree-more')
              ? '.kb-tree-more'
              : null
          if (folderPath !== null || docId !== null) {
            restoreFocus = { folderPath, docId, subSelector }
          }
        }
      }

      const q = treeQuery.trim().toLowerCase()
      const filter = buildTreeFilter(q)
      const activeExpanded = filter ? filter.expandForMatch : expanded
      const rows: HTMLElement[] = []

      const renderNode = (node: DirectoryTreeNode<KbDocumentSummary>) => {
        if (filter && node.path !== '' && !filter.visibleDirs.has(node.path)) return
        const childDirs = node.children.filter(child => !filter || filter.visibleDirs.has(child.path))
        const directDocs = node.directDocs.filter(doc => !filter || filter.visibleDocs.has(doc.id))
        const hasChildren = childDirs.length > 0 || directDocs.length > 0
        const isExpanded = activeExpanded.has(node.path)
        const isActive = selectedFolder === node.path
        const canMenu = writable && node.path !== ''
        const label = node.path === '' ? t('根目录') : node.name

        rows.push(h('div', {
          class: 'kb-tree-row' + (isActive ? ' active' : '') + (canMenu ? ' has-actions' : '') + (node.isVirtual ? ' is-virtual' : ''),
          role: 'treeitem',
          'aria-expanded': hasChildren ? (isExpanded ? 'true' : 'false') : null,
          'aria-selected': isActive ? 'true' : 'false',
          'data-folder-path': node.path,
          tabindex: '0',
          onclick: () => selectFolder(node.path, false),
          onkeydown: (event: KeyboardEvent) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              selectFolder(node.path, false)
            }
          },
        },
        makeGuides(node.depth),
        makeToggle(node.path, hasChildren, isExpanded),
        icon(hasChildren && isExpanded ? 'folderOpen' : 'folder'),
        h('span', { class: 'kb-tree-label', 'data-tooltip': node.path || label }, label),
        node.hasCustomPermission && h('span', { class: 'kb-tree-perm-icon', 'aria-label': t('已配置目录专项权限'), 'data-tooltip': t('已配置目录专项权限') }, icon('shield')),
        h('span', { class: 'kb-tree-end' },
          h('span', { class: 'kb-tree-count num' }, String(node.totalDocCount)),
          canMenu && button('', {
            kind: 'ghost icon-only small kb-tree-more',
            iconName: 'more',
            title: tf('「{name}」操作', { name: node.name }),
            onclick: (event: MouseEvent) => {
              event.stopPropagation()
              if (event.currentTarget instanceof HTMLElement) openFolderMenu(event.currentTarget, node)
            },
          }))))

        if (hasChildren && isExpanded) {
          for (const child of childDirs) renderNode(child)
          const visibleLeafs = directDocs.slice(0, MAX_INLINE_TREE_FILES)
          for (const doc of visibleLeafs) {
            rows.push(h('div', {
              class: 'kb-tree-row kb-tree-leaf',
              role: 'treeitem',
              'data-doc-id': doc.id,
              tabindex: '0',
              'data-tooltip': doc.relPath,
              onclick: () => {
                if (selectedFolder !== node.path) {
                  selectedFolder = node.path
                  listScope = 'current'
                  docsPage = 0
                  drawAll()
                }
                openDocPreview(doc)
              },
              onkeydown: (event: KeyboardEvent) => {
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  openDocPreview(doc)
                }
              },
            },
            makeGuides(node.depth + 1),
            h('span', { class: 'kb-tree-toggle-gap' }),
            icon(fileTypeIconName(doc.relPath)),
            h('span', { class: 'kb-tree-label' }, doc.title)))
          }
          if (directDocs.length > MAX_INLINE_TREE_FILES) {
            rows.push(h('div', { class: 'kb-tree-more-hint' },
              makeGuides(node.depth + 1),
              h('span', { class: 'kb-tree-toggle-gap' }),
              tf('其余 {n} 个文件请在右侧查看', { n: directDocs.length - MAX_INLINE_TREE_FILES })))
          }
        }
      }

      renderNode(treeData.root)
      if (filter && rows.length === 1 && treeData.root.children.every(c => !filter.visibleDirs.has(c.path)) && treeData.root.directDocs.every(d => !filter.visibleDocs.has(d.id))) {
        treeHost.replaceChildren(h('div', { class: 'kb-tree-empty' }, t('没有匹配的目录或文件')))
      } else {
        treeHost.replaceChildren(...rows)
      }
      if (restoreFocus !== null) {
        const savedFocus = restoreFocus
        const items = [...treeHost.querySelectorAll<HTMLElement>('[role="treeitem"]')]
        const matchedRow = items.find(el => savedFocus.folderPath !== null
          ? el.getAttribute('data-folder-path') === savedFocus.folderPath
          : el.getAttribute('data-doc-id') === savedFocus.docId)
        if (matchedRow) {
          const target = savedFocus.subSelector ? matchedRow.querySelector<HTMLElement>(savedFocus.subSelector) : null
          ;(target ?? matchedRow).focus()
        }
      }
      updateExpandAllBtn()
    }

    const drawContextBar = () => {
      const node = treeData.nodesByPath.get(selectedFolder) ?? treeData.root
      const crumbs = directoryBreadcrumbs(selectedFolder)
      const crumbNodes = crumbs.flatMap((crumb, idx) => {
        const isLast = idx === crumbs.length - 1
        const label = crumb.path === '' ? t('根目录') : crumb.name
        return [
          idx > 0 && h('span', { class: 'kb-crumb-sep', 'aria-hidden': 'true' }, '/'),
          isLast
            ? h('span', { class: 'kb-crumb-current', 'aria-current': 'location' }, label)
            : h('button', {
              type: 'button',
              class: 'kb-crumb-link',
              onclick: () => selectFolder(crumb.path, false),
            }, label),
        ]
      })

      contextBarHost.replaceChildren(h('div', { class: 'kb-context-bar' },
        h('div', { class: 'kb-context-info' },
          h('nav', { class: 'kb-breadcrumbs', 'aria-label': t('当前目录') }, crumbNodes),
          node.hasCustomPermission && badge(t('已配置文件夹分享人'), 'accent plain'),
          node.isVirtual && badge(t('空目录 · 待上传'), 'plain')),
        writable && selectedFolder !== '' && h('div', { class: 'kb-context-actions' },
          button(t('移动到…'), {
            kind: 'small',
            iconName: 'folder',
            onclick: () => openMoveTargetDialog({
              target: { kind: 'folder', prefix: selectedFolder, fromPath: selectedFolder, name: node.name },
              sourceSpace: space,
              sourceDocs: docs,
              sourceFolders: extraFolders,
              writableSpaces: writableTargetSpaces,
              onDone: () => { void ctx.refresh() },
            }),
          }),
          button(t('重命名'), { kind: 'small', iconName: 'edit', onclick: () => openFolderRenameDialog(space, selectedFolder, () => { void ctx.refresh() }) }),
          button(t('新建子目录'), { kind: 'small', iconName: 'plus', onclick: () => openCreateFolderDialog(selectedFolder) }))))
    }

    const drawScopeSwitch = () => {
      const node = treeData.nodesByPath.get(selectedFolder) ?? treeData.root
      const q = searchText.trim()
      if (q !== '' || node.children.length === 0) {
        scopeHost.replaceChildren()
        return
      }
      scopeHost.replaceChildren(h('div', { class: 'segmented small', role: 'group', 'aria-label': t('列表范围') },
        h('button', {
          type: 'button',
          class: listScope === 'current' ? 'active' : null,
          'aria-pressed': listScope === 'current' ? 'true' : 'false',
          onclick: () => { if (listScope !== 'current') { listScope = 'current'; drawDocs(true) } },
        }, t('当前目录')),
        h('button', {
          type: 'button',
          class: listScope === 'all' ? 'active' : null,
          'aria-pressed': listScope === 'all' ? 'true' : 'false',
          onclick: () => { if (listScope !== 'all') { listScope = 'all'; drawDocs(true) } },
        }, t('全部子文件'))))
    }

    const drawDocs = (resetPage = false) => {
      if (resetPage) docsPage = 0
      drawScopeSwitch()
      dropBanner.textContent = tf('松开鼠标上传至「{target}」', { target: selectedFolder || t('根目录') })
      const node = treeData.nodesByPath.get(selectedFolder) ?? treeData.root
      const q = searchText.trim().toLowerCase()
      const entries: DocBrowserEntry[] = []

      if (q === '' && listScope === 'current') {
        for (const child of node.children) {
          entries.push({ kind: 'folder', node: child })
        }
        for (const doc of node.directDocs) {
          entries.push({ kind: 'doc', doc })
        }
      } else {
        const filtered = docs.filter((doc) => {
          if (selectedFolder !== '' && doc.relPath !== selectedFolder && !doc.relPath.startsWith(selectedFolder + '/')) return false
          if (q !== '' && !doc.relPath.toLowerCase().includes(q) && !doc.title.toLowerCase().includes(q)) return false
          return true
        })
        filtered.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh'))
        for (const doc of filtered) entries.push({ kind: 'doc', doc })
      }
      const totalPages = Math.max(1, Math.ceil(entries.length / DOCS_PAGE_SIZE))
      if (docsPage >= totalPages) docsPage = totalPages - 1
      const pageEntries = entries.slice(docsPage * DOCS_PAGE_SIZE, (docsPage + 1) * DOCS_PAGE_SIZE)

      docTableHost.replaceChildren(table([
        { label: t('名称'), cell: (entry) => {
          if (entry.kind === 'folder') {
            const folderNode = entry.node
            return h('div', { class: 'kb-entry-cell' },
              h('span', { class: 'kb-entry-icon is-folder' }, icon('folder')),
              h('div', { class: 'kb-entry-meta' },
                h('div', { class: 'cell-title kb-entry-title' },
                  folderNode.name,
                  folderNode.hasCustomPermission && h('span', { class: 'kb-tree-perm-icon', 'aria-label': t('已配置目录专项权限'), 'data-tooltip': t('已配置目录专项权限') }, icon('shield')),
                  folderNode.isVirtual && [' ', badge(t('空目录'), 'plain')]),
                h('div', { class: 'cell-sub mono' }, folderNode.path)))
          }
          const doc = entry.doc
          const fileName = fileNameOf(doc.relPath)
          const showSubPath = q !== '' || listScope === 'all' || doc.title !== fileName
          const tags = Array.isArray(doc.tags) ? doc.tags.filter(Boolean) : []
          return h('div', { class: 'kb-entry-cell' },
            h('span', { class: 'kb-entry-icon' }, icon(fileTypeIconName(doc.relPath))),
            h('div', { class: 'kb-entry-meta' },
              h('div', { class: 'cell-title kb-entry-title' },
                doc.title,
                customPermLowerSet.has(doc.relPath.toLowerCase()) && h('span', { class: 'kb-tree-perm-icon', 'aria-label': t('已配置单文件专项权限'), 'data-tooltip': t('已配置单文件专项权限') }, icon('shield'))),
              (showSubPath || tags.length > 0) && h('div', { class: 'cell-sub kb-entry-sub' },
                showSubPath && h('span', { class: 'mono' }, q !== '' || listScope === 'all' ? doc.relPath : fileName),
                tags.slice(0, 3).map(tag => badge(tag, 'plain')))))
        } },
        { label: t('版本'), cell: (entry) => entry.kind === 'folder' ? h('span', { class: 'faint' }, '—') : badge('v' + String(entry.doc.currentVersion), 'plain') },
        { label: t('大小'), className: 'right num', cell: (entry) => entry.kind === 'folder'
          ? h('span', { class: 'muted' }, tf('{n} 个文件', { n: entry.node.totalDocCount }))
          : bytes(entry.doc.sizeBytes) },
        { label: t('更新时间'), cell: (entry) => entry.kind === 'folder' ? h('span', { class: 'faint' }, '—') : timeCell(entry.doc.updatedAt) },
        { label: '', className: 'right kb-actions-col', cell: (entry) => {
          if (entry.kind === 'folder') {
            const folderNode = entry.node
            return h('div', { class: 'kb-row-actions' },
              writable && button('', {
                kind: 'small ghost icon-only',
                iconName: 'more',
                title: tf('「{name}」操作', { name: folderNode.name }),
                onclick: (event: MouseEvent) => {
                  event.stopPropagation()
                  if (event.currentTarget instanceof HTMLElement) openFolderMenu(event.currentTarget, folderNode)
                },
              }),
              h('span', { class: 'row-chevron' }, icon('chevron')))
          }
          const doc = entry.doc
          return h('div', { class: 'kb-row-actions' },
            button(t('预览'), { kind: 'small ghost', onclick: () => openDocPreview(doc) }),
            button('', {
              kind: 'small ghost icon-only',
              iconName: 'more',
              title: tf('「{name}」操作', { name: doc.title }),
              onclick: (event: MouseEvent) => {
                event.stopPropagation()
                if (event.currentTarget instanceof HTMLElement) openDocMenu(event.currentTarget, doc)
              },
            }))
        } },
      ], pageEntries, {
        onRow: (entry) => {
          if (entry.kind === 'folder') selectFolder(entry.node.path, true)
          else openDocPreview(entry.doc)
        },
        emptyState: empty({
          iconName: q !== '' ? 'search' : 'book',
          title: q !== '' ? t('没有匹配的文档') : t('当前目录暂无文档'),
          text: q !== ''
            ? t('调整搜索关键词或切换目录后再试')
            : (writable ? t('拖入文件或点击上方「上传文档」添加到此空间') : t('该目录暂无文档')),
        }),
      }) as Node)
      if (totalPages > 1) {
        docsPagerHost.replaceChildren(
          h('span', { class: 'muted' }, tf('第 {page} / {total} 页（共 {n} 项）', { page: docsPage + 1, total: totalPages, n: entries.length })),
          h('span', { class: 'spacer' }),
          button(t('上一页'), { kind: 'small', disabled: docsPage <= 0, onclick: () => { docsPage -= 1; drawDocs() } }),
          button(t('下一页'), { kind: 'small', disabled: docsPage + 1 >= totalPages, onclick: () => { docsPage += 1; drawDocs() } }),
        )
        docsPagerHost.classList.remove('hidden')
      } else {
        docsPagerHost.replaceChildren()
        docsPagerHost.classList.add('hidden')
      }
    }

    const drawAll = () => {
      drawTree()
      drawContextBar()
      drawDocs()
    }

    let uploading = false
    const triggerUpload = async (fileItems: readonly DroppedFileItem[], explicitPrefix?: string) => {
      if (!writable || uploading) return
      const targetPrefix = explicitPrefix ?? selectedFolder
      const valid = fileItems.filter(item => !IGNORED_UPLOAD_NAMES.has(item.file.name.toLowerCase()))
      if (valid.length === 0) {
        toast(t('没有可上传的文件'), 'bad')
        return
      }
      uploading = true
      try {
        await uploadBatchFiles(
          space.id,
          valid,
          targetPrefix,
          (done, total) => {
            uploadStatus.textContent = done < total ? tf('正在上传 {done}/{total}…', { done: done + 1, total }) : ''
          },
          () => { void ctx.refresh() },
        )
      } catch (error) {
        toast(errorMessage(error) || t('上传失败'), 'bad')
      } finally {
        uploading = false
        uploadStatus.textContent = ''
      }
    }
    fileInput.addEventListener('cancel', () => { uploadTargetOverride = null })
    dirInput.addEventListener('cancel', () => { uploadTargetOverride = null })
    fileInput.addEventListener('change', () => {
      const items = [...(fileInput.files ?? [])].map(file => ({ file, rel: file.name }))
      const explicit = uploadTargetOverride
      uploadTargetOverride = null
      fileInput.value = ''
      void triggerUpload(items, explicit ?? selectedFolder)
    })
    dirInput.addEventListener('change', () => {
      const items = [...(dirInput.files ?? [])].map(file => ({ file, rel: file.webkitRelativePath || file.name }))
      const explicit = uploadTargetOverride
      uploadTargetOverride = null
      dirInput.value = ''
      void triggerUpload(items, explicit ?? selectedFolder)
    })

    let dragDepth = 0
    const dropZone = h('div', {
      class: 'kb-dropzone',
      ondragenter: (event: DragEvent) => {
        if (!writable) return
        event.preventDefault()
        dragDepth += 1
        dropZone.classList.add('dragover')
      },
      ondragover: (event: DragEvent) => {
        if (!writable) return
        event.preventDefault()
      },
      ondragleave: () => {
        if (!writable) return
        dragDepth = Math.max(0, dragDepth - 1)
        if (dragDepth === 0) dropZone.classList.remove('dragover')
      },
      ondrop: (event: DragEvent) => {
        event.preventDefault()
        dragDepth = 0
        dropZone.classList.remove('dragover')
        if (!writable) return
        const dropTarget = selectedFolder
        void collectDroppedFiles(event.dataTransfer).then(items => triggerUpload(items, dropTarget))
      },
    }, dropBanner, docTableHost)

    drawAll()

    const spaceSelect = allSpaces.length > 1
      ? select(
        allSpaces.map((item): [string, string] => [item.id, item.archivedAt !== null ? `${item.name} (${t('已归档')})` : item.name]),
        space.id,
        (nextId) => {
          if (nextId && nextId !== space.id) location.hash = '#/knowledge/' + encodeURIComponent(nextId) + '/documents'
        },
        t('切换知识空间'),
      )
      : null
    if (spaceSelect) spaceSelect.classList.add('small', 'kb-space-select')

    const sidebar = h('aside', { class: 'kb-tree-sidebar' },
      h('div', { class: 'kb-tree-head' },
        spaceSelect
          ? spaceSelect
          : [icon('folder'), h('span', { class: 'kb-tree-head-title' }, t('目录结构'))],
        h('div', { class: 'kb-tree-head-actions' },
          expandAllBtn,
          writable && button('', {
            kind: 'ghost icon-only small',
            iconName: 'plus',
            title: t('新建文件夹'),
            onclick: () => openCreateFolderDialog(selectedFolder),
          }))),
      (treeData.allFolderPaths.length + docs.length > 8) && h('div', { class: 'kb-tree-search' },
        searchBox(t('筛选目录或文件'), (val) => {
          if (treeSearchTimer !== null) clearTimeout(treeSearchTimer)
          treeSearchTimer = setTimeout(() => { treeSearchTimer = null; treeQuery = val; drawTree() }, 200)
        })),
      treeHost)

    const mainPane = h('div', { class: 'kb-main' },
      contextBarHost,
      h('div', { class: 'toolbar kb-toolbar' },
        searchBox(t('搜索文件名或路径'), (val) => {
          if (docSearchTimer !== null) clearTimeout(docSearchTimer)
          docSearchTimer = setTimeout(() => { docSearchTimer = null; searchText = val; drawDocs(true) }, 200)
        }),
        scopeHost,
        uploadStatus,
        h('span', { class: 'spacer' }),
        writable && button(t('上传文件夹'), { kind: 'small', iconName: 'folder', onclick: () => { uploadTargetOverride = null; dirInput.click() } }),
        writable && button(t('上传文档'), { kind: 'small primary', iconName: 'upload', onclick: () => { uploadTargetOverride = null; fileInput.click() } })),
      dropZone,
      docsPagerHost)

    body = panel({
      flush: true,
      body: [
        fileInput,
        dirInput,
        h('div', { class: 'kb-browser' }, sidebar, mainPane),
      ],
    })
  } else if (tab === 'permissions') {
    const activeUsers = users.filter(u => u.status === 'active')
    const serviceAccountIds = new Set(pickerServiceAccounts.map(sa => sa.id))
    const activeServiceUsers: ConsoleUserRecord[] = pickerServiceAccounts
      .filter(sa => sa.status === 'active')
      .map(sa => ({
        id: sa.id,
        name: tf('{name}（服务账号）', { name: sa.name }),
        department_id: sa.department_id,
        status: sa.status,
        account_kind: 'service' as const,
      }))
    const activeUsersWithServices: ConsoleUserRecord[] = [...activeUsers, ...activeServiceUsers]
    const userById = new Map<string, ConsoleUserRecord>([
      ...users.map((u): [string, ConsoleUserRecord] => [u.id, u]),
      ...activeServiceUsers.map((sa): [string, ConsoleUserRecord] => [sa.id, sa]),
    ])
    const depById = new Map(departments.map(d => [d.id, d]))
    const isProjectSpace = space.spaceType === 'project'
    const allowTenant = !isProjectSpace && orgPicker.allowTenant !== false
    const allowDept = !isProjectSpace
    const crossDeptRestricted = orgPicker.crossDeptAllowed === false
    const inPickerScope = (rule: KbPermissionRule): boolean => {
      if (rule.targetType === 'tenant') return allowTenant
      if (rule.targetType === 'department') return depById.has(rule.targetId)
      return userById.has(rule.targetId) || !crossDeptRestricted
    }
    const existing = space.permissions ?? []
    const rootRules = existing.filter(rule => (rule.pathPrefix ?? '') === '')
    const subRules = existing.filter(rule => (rule.pathPrefix ?? '') !== '')
    const preservedOutOfScopeRoot = crossDeptRestricted
      ? rootRules.filter(rule => rule.permission !== 'manage' && !inPickerScope(rule))
      : []
    const extraSeen = new Set<string>()
    const extraSelected: ExtraSelectedTarget[] = []
    if (!crossDeptRestricted) {
      for (const p of existing) {
        if (p.targetType !== 'user' || extraSeen.has(p.targetId)) continue
        const u = userById.get(p.targetId)
        const isDisabled = u !== undefined ? u.status !== 'active' : p.targetStatus === 'disabled'
        if (!isDisabled) continue
        extraSeen.add(p.targetId)
        const labelBase = u ? u.name + (u.email ? ` (${u.email})` : '') : (p.targetName ?? p.targetId)
        extraSelected.push({ type: 'user', id: p.targetId, label: u ? labelBase : labelBase + t('（已停用）') })
      }
    }
    const manageSelected: TargetRef[] = rootRules
      .filter(p => p.permission === 'manage')
      .map(p => ({ type: p.targetType, id: p.targetType === 'tenant' ? '' : p.targetId }))
    const maintainSelected: TargetRef[] = rootRules
      .filter(p => p.permission === 'maintain' && (!crossDeptRestricted || inPickerScope(p)))
      .map(p => ({ type: p.targetType, id: p.targetType === 'tenant' ? '' : p.targetId }))
    const readSelected: TargetRef[] = rootRules
      .filter(p => p.permission === 'read' && (!crossDeptRestricted || inPickerScope(p)))
      .map(p => ({ type: p.targetType, id: p.targetType === 'tenant' ? '' : p.targetId }))
    const linkedProfiles = (space.profileIds ?? []).map(pid => allProfiles.find(p => p.id === pid)?.name ?? pid)
    const permBadge = (permission: KbPermissionLevel) => {
      if (permission === 'manage') return badge(t('空间管理员'), 'accent')
      if (permission === 'maintain') return badge(t('维护权限'), 'accent plain')
      return badge(t('访问权限'), 'plain')
    }

    const formatRuleLabel = (rule: KbPermissionRule): string => {
      if (rule.targetType === 'tenant') return t('全员')
      if (rule.targetType === 'department') return `${t('部门')}: ${depById.get(rule.targetId)?.name ?? rule.targetName ?? rule.targetId}`
      if (rule.targetAccountKind === 'service' || serviceAccountIds.has(rule.targetId)) {
        const sa = pickerServiceAccounts.find(item => item.id === rule.targetId)
        const disabledSuffix = (sa ? sa.status !== 'active' : rule.targetStatus === 'disabled') ? t('（已停用）') : ''
        return `${t('服务账号')}: ${sa?.name ?? rule.targetName ?? rule.targetId}${disabledSuffix}`
      }
      const u = userById.get(rule.targetId)
      if (u) return `${t('成员')}: ${u.name}${u.status !== 'active' ? t('（已停用）') : ''}`
      return `${t('成员')}: ${rule.targetName ?? rule.targetId}${rule.targetStatus === 'disabled' ? t('（已停用）') : ''}`
    }

    if (!canEditPerms) {
      body = [
        callout('info', tf('已授予有效触达总人数：{n} 人', { n: full(space.reachCount ?? 0) })),
        linkedProfiles.length > 0 && callout('info', tf('该空间同时被以下场景包关联（命中成员自动获得访问与自动同步权限）：{names}', { names: linkedProfiles.join('、') })),
        panel({
          title: t('访问与维护权限'),
          body: existing.length === 0
            ? h('p', { class: 'muted' }, t('尚未配置任何授权规则'))
            : table([
              { label: t('作用域'), cell: (rule) => rule.pathPrefix ? h('span', { class: 'mono' }, rule.pathPrefix) : t('整个空间') },
              { label: t('授权对象'), cell: (rule) => formatRuleLabel(rule) },
              { label: t('权限级别'), cell: (rule) => permBadge(rule.permission) },
            ], existing),
        }),
      ].filter(Boolean)
    } else {
      const permSaveHost = h('div')
      const permTabHost = h('div')
      const permSwitchHost = h('div', { class: 'filters' })
      let activePermRole = canDelegateManagers ? 'manage' : 'maintain'

      const serializeSel = (items: readonly TargetRef[]) => JSON.stringify([...items].map(i => `${i.type}:${i.id}`).sort())
      const initManageSig = serializeSel(manageSelected)
      const initMaintainSig = serializeSel(maintainSelected)
      const initReadSig = serializeSel(readSelected)

      const updatePermDirty = () => {
        const nextDirty = (managePicker !== null && serializeSel(managePicker.getSelected()) !== initManageSig)
          || serializeSel(maintainPicker.getSelected()) !== initMaintainSig
          || serializeSel(readPicker.getSelected()) !== initReadSig
        ctx.setDirty(nextDirty)
        if (!nextDirty) {
          permSaveHost.replaceChildren()
          return
        }
        permSaveHost.replaceChildren(saveBar({
          message: t('空间权限配置有未保存的更改'),
          saveLabel: t('保存权限设置'),
          onDiscard: () => { ctx.setDirty(false); void ctx.refresh() },
          onSave: (btn) => {
            void busy(btn, async () => {
              const rules = [
                ...(managePicker !== null ? managePicker.getSelected().map(item => ({ targetType: item.type, targetId: item.id, permission: 'manage' })) : []),
                ...maintainPicker.getSelected().map(item => ({ targetType: item.type, targetId: item.id, permission: 'maintain' })),
                ...readPicker.getSelected().map(item => ({ targetType: item.type, targetId: item.id, permission: 'read' })),
              ]
              await api('PUT', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/permissions', { pathPrefix: '', permissions: rules })
              ctx.setDirty(false)
              toast(t('已保存权限设置，在线设备将自动同步'))
              void ctx.refresh()
            })
          },
        }))
      }

      const managePicker = canDelegateManagers ? orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsers,
        extraSelected,
        mode: 'multi',
        allowTenant: false,
        allowDepartment: allowDept,
        allowUser: true,
        selected: manageSelected,
        showSelectedPane: true,
        showInheritance: allowDept,
        onChange: () => { updatePermDirty(); drawPermRoleSwitch() },
      }) : null
      const maintainPicker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsersWithServices,
        extraSelected,
        mode: 'multi',
        allowTenant: false,
        allowDepartment: allowDept,
        allowUser: true,
        selected: maintainSelected,
        showSelectedPane: true,
        showInheritance: allowDept,
        onChange: () => { updatePermDirty(); drawPermRoleSwitch() },
      })
      const readPicker = orgTreePicker({
        orgName: orgDisplayName(ctx.me.organization?.name),
        departments,
        users: activeUsersWithServices,
        extraSelected,
        mode: 'multi',
        allowTenant,
        allowDepartment: allowDept,
        allowUser: true,
        selected: readSelected,
        showSelectedPane: true,
        showInheritance: allowDept,
        onChange: () => { updatePermDirty(); drawPermRoleSwitch() },
      })

      const managePanelNode = managePicker !== null
        ? panel({
          title: isProjectSpace ? t('空间管理员（成员）') : t('空间管理员（部门 / 成员）'),
          description: t('获委派的空间管理员可在桌面客户端新建文件夹、管理文档并从空间成员中指定文件夹分享人'),
          body: managePicker.element,
        })
        : panel({
          title: isProjectSpace ? t('空间管理员（成员）') : t('空间管理员（部门 / 成员）'),
          description: t('仅安全保密管理员或全局管理员可调整空间管理员'),
          body: manageSelected.length > 0
            ? h('div', { class: 'title-line' }, rootRules.filter(p => p.permission === 'manage').map(r => badge(formatRuleLabel(r), 'accent plain')))
            : h('p', { class: 'muted' }, t('暂未委派空间管理员')),
        })
      const maintainPanelNode = panel({
        title: isProjectSpace ? t('整空间维护成员') : t('维护权限（部门 / 成员）'),
        description: t('可上传、覆盖、移动、删除本空间文档，并审核提交至本空间的员工共享投稿'),
        body: maintainPicker.element,
      })
      const readPanelNode = panel({
        title: isProjectSpace ? t('项目空间成员') : t('访问权限（全员 / 部门 / 成员）'),
        description: t('可同步、预览与在对话中引用本空间文档；空间允许投稿时可提交共享审核'),
        body: readPicker.element,
      })

      const drawPermRoleSwitch = () => {
        const manageCount = managePicker !== null ? managePicker.getSelected().length : manageSelected.length
        const maintainCount = maintainPicker.getSelected().length
        const readCount = readPicker.getSelected().length
        permSwitchHost.replaceChildren(segmentedControl([
          { id: 'manage', label: tf('空间管理员 ({n})', { n: manageCount }) },
          { id: 'maintain', label: tf('维护权限 ({n})', { n: maintainCount }) },
          { id: 'read', label: tf('访问权限 ({n})', { n: readCount }) },
        ], activePermRole, {
          ariaLabel: t('空间权限角色'),
          onchange: (next) => { activePermRole = next; drawPermRoleSwitch(); drawPermRolePanel() },
        }))
      }
      const drawPermRolePanel = () => {
        permTabHost.replaceChildren(
          activePermRole === 'manage' ? managePanelNode : activePermRole === 'maintain' ? maintainPanelNode : readPanelNode,
        )
      }
      drawPermRoleSwitch()
      drawPermRolePanel()

      body = [
        callout('info', tf('已授予有效触达总人数：{n} 人', { n: full(space.reachCount ?? 0) })),
        isProjectSpace && callout('info', t('项目空间仅支持显式成员池授权，不支持全员或部门动态继承，也不参与场景包关联；文件夹分区与分享人授权由空间管理员在桌面客户端管理')),
        !isProjectSpace && callout('info', t('管理后台仅维护空间级授权；文件夹分区与文件夹分享人由空间管理员在桌面客户端管理')),
        orgPicker.crossDeptAllowed === false && callout('info', t('当前策略仅允许授权给本部门及子部门成员，跨部门或全员授权需联系安全保密管理员')),
        preservedOutOfScopeRoot.length > 0 && panel({
          title: t('其他范围授权（只读）'),
          description: t('以下由安全保密管理员配置的其他范围授权将保持不变'),
          body: h('div', { class: 'title-line' }, preservedOutOfScopeRoot.map(r => badge(`${formatRuleLabel(r)} · ${r.permission === 'maintain' ? t('维护权限') : t('访问权限')}`, 'plain'))),
        }),
        !isProjectSpace && linkedProfiles.length > 0 && callout('info', tf('该空间同时被以下场景包关联（命中成员自动获得访问与自动同步权限）：{names}', { names: linkedProfiles.join('、') })),
        permSwitchHost,
        permTabHost,
        panel({
          title: t('文件夹分享人授权（只读）'),
          description: t('由空间管理员在桌面客户端按文件夹指定，此处仅用于查账核对'),
          body: subRules.length === 0
            ? h('p', { class: 'muted' }, t('暂未在客户端配置文件夹级分享人'))
            : table([
              { label: t('文件夹路径'), cell: rule => h('span', { class: 'mono' }, rule.pathPrefix ?? '') },
              { label: t('分享人'), cell: rule => formatRuleLabel(rule) },
              { label: t('权限级别'), cell: rule => permBadge(rule.permission) },
            ], subRules),
        }),
        permSaveHost,
      ].filter(Boolean)
    }
  } else {
    const initialQuotaMb = space.quotaBytes ? String(Math.max(1, Math.round(space.quotaBytes / (1024 ** 2)))) : ''
    const initialRetention = space.retentionDays ? String(space.retentionDays) : ''
    const quotaError = h('div', { class: 'error', role: 'alert' })
    const retentionError = h('div', { class: 'error', role: 'alert' })
    const settingsSaveHost = h('div')
    const checkSettingsDirty = () => {
      if (!writable) return
      const isDirty = nameInput.value !== space.name
        || descInput.value !== (space.description ?? '')
        || syncSel.value !== space.syncPolicy
        || contribCheck.checked !== Boolean(space.allowContributions)
        || quotaMbInput.value !== initialQuotaMb
        || retentionDaysInput.value !== initialRetention
      ctx.setDirty(isDirty)
      if (!isDirty) {
        settingsSaveHost.replaceChildren()
        return
      }
      settingsSaveHost.replaceChildren(saveBar({
        message: t('空间设置有未保存的更改'),
        saveLabel: t('保存设置'),
        onDiscard: () => { ctx.setDirty(false); void ctx.refresh() },
        onSave: (btn) => {
          void busy(btn, async () => {
            setFieldError(quotaMbInput, quotaError, '')
            setFieldError(retentionDaysInput, retentionError, '')
            const quotaMbRaw = quotaMbInput.value.trim()
            const quotaBytes = quotaMbRaw === '' ? null : Math.round(Number(quotaMbRaw)) * 1024 * 1024
            if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1024 * 1024)) {
              setFieldError(quotaMbInput, quotaError, t('空间容量上限至少为 1 MB'))
              quotaMbInput.focus()
              return
            }
            const retRaw = retentionDaysInput.value.trim()
            const retentionDays = retRaw === '' ? null : Math.round(Number(retRaw))
            if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
              setFieldError(retentionDaysInput, retentionError, t('文档自动过期天数须在 1–3650 之间'))
              retentionDaysInput.focus()
              return
            }
            await api('PATCH', '/admin/api/kb/spaces/' + encodeURIComponent(space.id), {
              name: nameInput.value.trim(),
              description: descInput.value.trim(),
              syncPolicy: syncSel.value,
              allowContributions: contribCheck.checked,
              quotaBytes,
              retentionDays,
            })
            ctx.setDirty(false)
            toast(t('已保存空间设置'))
            void ctx.refresh()
          })
        },
      }))
    }
    const nameInput = h('input', { value: space.name, disabled: !writable, maxlength: 120, oninput: checkSettingsDirty })
    const descInput = h('textarea', { value: space.description ?? '', disabled: !writable, rows: 3, maxlength: 500, oninput: checkSettingsDirty })
    const syncSel = select([
      ['auto', t('自动同步')],
      ['optional', t('员工自选')],
    ], space.syncPolicy, checkSettingsDirty, t('默认同步策略'))
    if (!writable) syncSel.disabled = true
    const contribCheck = h('input', {
      type: 'checkbox',
      checked: Boolean(space.allowContributions),
      disabled: !writable,
      onchange: (event: Event) => {
        const target = event.target as HTMLInputElement
        target.closest('.check')?.classList.toggle('on', target.checked)
        checkSettingsDirty()
      },
    })
    const quotaMbInput = h('input', {
      type: 'number', min: 1, max: 1000000, disabled: !writable,
      value: initialQuotaMb,
      placeholder: t('留空表示不限制'),
      oninput: () => { setFieldError(quotaMbInput, quotaError, ''); checkSettingsDirty() },
    })
    const retentionDaysInput = h('input', {
      type: 'number', min: 1, max: 3650, disabled: !writable,
      value: initialRetention,
      placeholder: t('留空表示永久保留'),
      oninput: () => { setFieldError(retentionDaysInput, retentionError, ''); checkSettingsDirty() },
    })
    body = [
      panel({
        title: t('基础设置'),
        body: [
          field(
            t('空间类型'),
            h('div', { class: 'title-line' },
              badge(space.spaceType === 'project' ? t('项目空间') : t('部门空间'), space.spaceType === 'project' ? 'accent plain' : 'plain'),
              h('span', { class: 'muted' }, space.spaceType === 'project'
                ? t('按显式项目成员池授权，不随部门组织变更扩张，不参与场景包关联')
                : t('按部门/成员/全员只读授权，支持通过场景包按岗位自动分发'))),
            t('创建后不可更改空间类型'),
          ),
          field(t('空间名称'), nameInput),
          field(t('空间标识'), h('div', { class: 'mono muted' }, space.slug)),
          field(t('简介'), descInput),
          field(t('默认同步策略'), syncSel, t('切换为自动同步将清理该空间的员工自选订阅记录')),
          field(t('空间容量上限（MB，选填）'), quotaMbInput, tf('当前活跃文档逻辑大小：{used}', { used: bytes(space.logicalBytes ?? 0) }), quotaError),
          field(t('文档自动过期天数（选填）'), retentionDaysInput, t('超过指定天数未更新的文档将自动进入软删除保留期'), retentionError),
          h('label', { class: 'check' + (space.allowContributions ? ' on' : '') }, contribCheck, h('div', {}, h('div', { class: 'check-title' }, t('允许获授权成员提交文档共享审核')))),
        ],
      }),
      canArchiveRestore && panel({
        title: space.archivedAt === null ? t('归档空间') : t('恢复空间'),
        description: space.archivedAt === null
          ? t('归档后空间停止分发但保留历史记录；若被活跃场景包引用需先解除关联')
          : t('恢复后该空间将重新参与权限分发与客户端同步'),
        body: space.archivedAt === null
          ? button(t('归档空间'), {
            kind: 'danger-outline',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                if (!await confirmAction({ title: tf('归档「{name}」？', { name: space.name }), text: t('归档后客户端下次同步将移除该空间本地副本'), confirmLabel: t('归档') })) return
                try {
                  await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/archive', {})
                  toast(t('已归档知识空间'))
                  void ctx.refresh()
                } catch (error) {
                  if (isApiError(error) && error.code === 'kb_space_in_use' && Array.isArray(error.profiles) && error.profiles.length > 0) {
                    const names = error.profiles.map((p) => {
                      if (typeof p === 'object' && p !== null) {
                        const rec = p as { name?: unknown; id?: unknown }
                        if (typeof rec.name === 'string') return rec.name
                        if (typeof rec.id === 'string') return rec.id
                      }
                      return String(p)
                    })
                    toast(tf('无法归档：仍被场景包引用（{profiles}）', { profiles: names.join(', ') }), 'bad')
                    return
                  }
                  throw error
                }
              })
            },
          })
          : button(t('恢复空间'), {
            kind: 'primary',
            onclick: (event: MouseEvent) => {
              const btn = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : null
              void busy(btn, async () => {
                await api('POST', '/admin/api/kb/spaces/' + encodeURIComponent(space.id) + '/restore', {})
                toast(t('已恢复知识空间'))
                void ctx.refresh()
              })
            },
          }),
      }),
      settingsSaveHost,
    ]
  }

  ctx.render([{ label: t('知识库'), href: '#/knowledge' }, { label: space.name }], [
    pageHead({
      title: space.name,
      badges: [
        badge(space.spaceType === 'project' ? t('项目空间') : t('部门空间'), space.spaceType === 'project' ? 'accent plain' : 'plain'),
        badge(space.slug, 'plain'),
        badge(space.syncPolicy === 'auto' ? t('自动同步') : t('员工自选'), space.syncPolicy === 'auto' ? 'accent plain' : 'plain'),
        space.archivedAt !== null && badge(t('已归档'), 'warn plain'),
      ].filter(Boolean),
    }),
    navTabs,
    body,
  ])
}
