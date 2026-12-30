import { t } from '../i18n.ts'
import { h } from '../ui.ts'
import type {
  DirectoryBreadcrumb,
  DirectoryTree,
  DirectoryTreeNode,
  KbDocumentSummary,
  KbPermissionRule,
  ParsedCsvResult,
} from './types.ts'

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])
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

export const IGNORED_UPLOAD_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
export const TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.cfg',
  '.html', '.htm', '.svg', '.xml', '.xhtml', '.mhtml',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql',
])
export const CSV_MAX_ROWS = 500

export function fileExt(path: unknown): string {
  const name = String(path ?? '').split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot).toLowerCase() : ''
}

export function fileNameOf(path: unknown): string {
  return String(path ?? '').split('/').pop() ?? String(path ?? '')
}

export const MAX_INLINE_TREE_FILES = 50
export const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql',
  '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.cfg',
  '.html', '.htm', '.svg', '.xml', '.xhtml', '.mhtml',
])

export function normalizeFolderPath(raw: unknown): string {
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

export const CSV_MAX_COLS = 50
export const CSV_MAX_CELLS = 10_000

export function parseCsvRows(text: string, delimiter = ','): ParsedCsvResult {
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

export function renderCodeWithLines(text: string): HTMLDivElement {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  return h('div', { class: 'kb-source-wrap' },
    h('pre', { class: 'kb-source-lines' }, lines.map((_, idx) => String(idx + 1)).join('\n')),
    h('pre', { class: 'kb-source-code' }, text))
}

export function extractErrorCode(data: unknown): string | undefined {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const payload = data as { error?: unknown }
    if (typeof payload.error === 'string') return payload.error
  }
  return undefined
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

export function validateConsoleSingleSegmentName(raw: string): 'empty' | 'invalid' | null {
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

export function validateConsoleMultiSegmentFolderPath(raw: string, basePrefix: string): { ok: true; fullPath: string } | { ok: false; reason: 'empty' | 'invalid' } {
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

export function singleSegmentNameErrorText(err: 'empty' | 'invalid'): string {
  return err === 'empty'
    ? t('名称不能为空')
    : t('名称不能包含 /、\\、特殊控制字符、系统保留名或以句点结尾')
}

export function parentDirOfPath(relPath: string): string {
  const clean = normalizeFolderPath(relPath)
  const idx = clean.lastIndexOf('/')
  return idx >= 0 ? clean.slice(0, idx) : ''
}
