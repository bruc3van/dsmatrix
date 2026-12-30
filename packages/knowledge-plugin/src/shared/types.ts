/**
 * Shared types, path/mention/address helpers, and self-contained Typert strict
 * descriptors for `@dsmatrix/plugin-knowledge` (browser + Node safe, zero deps).
 */

export const KNOWLEDGE_PACKAGE_NAME = '@dsmatrix/plugin-knowledge'
export const KNOWLEDGE_SERVICE_KEY = 'dsmatrixKnowledge'
export const KNOWLEDGE_NAMESPACE = 'knowledge'
export const KNOWLEDGE_TAB_ID = 'dsmatrix-knowledge.panel'
export const KNOWLEDGE_TAB_KIND = 'knowledge'
export const KNOWLEDGE_PREVIEW_LIMIT_BYTES = 32 * 1024 * 1024

export type KnowledgeSpaceType = 'department' | 'project'

export interface KnowledgeCreationPolicy {
  enabled: boolean
  allowedSpaceTypes: KnowledgeSpaceType[]
  crossDeptAllowed: boolean
  maxSpacesPerCreator: number
  createdCount: number
}

export interface KnowledgeOrgPickerDepartment {
  id: string
  name: string
  parentId: string | null
}

export interface KnowledgeOrgPickerUser {
  id: string
  name: string
  email?: string
  departmentId: string | null
}

export interface KnowledgeOrgPickerData {
  departments: KnowledgeOrgPickerDepartment[]
  users: KnowledgeOrgPickerUser[]
  crossDeptAllowed: boolean
  selfUserId?: string
}

export interface KnowledgeSpaceMemberWriteItem {
  userId: string
  permission: 'read' | 'maintain'
}

export interface CreateKnowledgeSpaceInput {
  name: string
  slug: string
  description?: string
  syncPolicy?: 'auto' | 'optional'
  allowContributions?: boolean
  initialMembers?: KnowledgeSpaceMemberWriteItem[]
}

export interface UpdateKnowledgeSpaceInput {
  name?: string
  description?: string | null
  syncPolicy?: 'auto' | 'optional'
  allowContributions?: boolean
}

export interface KnowledgeLimits {
  maxFileBytes: number
  autoSyncMaxFileBytes: number
}

export interface KnowledgeAccessTicket {
  url: string
  expiresAt: string
  fileName: string
  sizeBytes: number
  mimeType: string
  mode: 'download' | 'preview'
}

export interface KnowledgeMaterializedFile {
  localPath: string
  fileName: string
  relPath: string
  sizeBytes: number
  mimeType: string
  safeDirectOpen: boolean
  synced: boolean
}

export interface KnowledgeSpaceState {
  id: string
  slug: string
  name: string
  description?: string
  spaceType?: KnowledgeSpaceType
  isManager?: boolean
  permission: 'read' | 'maintain'
  syncPolicy: 'auto' | 'optional'
  subscribed: boolean
  allowContributions?: boolean
  maintainPrefixes?: string[]
  folders?: string[]
  autoSyncMaxFileBytes?: number
  manifestRevision?: number
  manifestHash?: string
  status: 'idle' | 'syncing' | 'synced' | 'error' | 'locked' | 'auth_error'
  fileCount: number
  totalBytes: number
  syncedFiles: number
  onDemandFiles?: number
  lastError?: string
  lockedFiles?: string[]
  lockedFilesCount?: number
}

export interface KnowledgeSpaceMemberItem {
  id: string
  name: string
  email?: string
  departmentId: string | null
  departmentName?: string
  spacePermission: 'read' | 'maintain' | 'manage'
  protectedOutOfScope?: boolean
}

export interface KnowledgeFolderPermissionItem {
  id: string
  pathPrefix: string
  targetType: 'user' | 'department' | 'tenant'
  targetId: string
  targetName?: string
  targetEmail?: string
  departmentName?: string
  permission: 'read' | 'maintain'
}

const SAFE_DIRECT_OPEN_EXTENSIONS = new Set([
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.yaml',
  '.yml',
  '.log',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
])

export function isSafeDirectOpenExtension(fileName: string): boolean {
  const base = fileName.replace(/\\/g, '/').split('/').at(-1) ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return false
  return SAFE_DIRECT_OPEN_EXTENSIONS.has(base.slice(dot).toLowerCase())
}

export interface KnowledgeStagedSubmissionFile {
  path: string
  fileName: string
  relPath: string
  sizeBytes: number
  safeDirectOpen: boolean
}

export interface KnowledgeSpaceTree {
  documents: KnowledgeDocumentItem[]
  folders: string[]
}

export interface KnowledgeSnapshot {
  enabled: boolean
  knowledgeDir: string
  syncing: boolean
  authError?: string
  catalogError?: string
  maxFileBytes?: number
  limits?: KnowledgeLimits
  spaces: KnowledgeSpaceState[]
  creationPolicy?: KnowledgeCreationPolicy
  updatedAt: number
}

export interface KnowledgeEntryItem {
  kind: 'file' | 'directory'
  id?: string
  spaceId: string
  slug: string
  relPath: string
  absPath: string
  name: string
  sizeBytes: number
  version?: number
  docRevision?: number
  mimeType?: string
  sha256?: string
  mtimeMs?: number
  snippet?: string
  synced?: boolean
}

export interface KnowledgeDocConcurrencyExpectation {
  expectedVersion?: number
  expectedRevision?: number
}

export interface KnowledgeAttachmentRef {
  spaceId: string
  slug: string
  relPath: string
  kind: 'space' | 'directory' | 'file'
}

export interface KnowledgeSubmissionView {
  id: string
  userId: string
  userName?: string
  spaceId: string
  spaceName?: string
  relPath: string
  title: string
  mimeType: string
  sha256: string
  sizeBytes: number
  note?: string
  status: 'pending' | 'approved' | 'rejected'
  reviewNote?: string
  createdAt: string
  reviewedAt?: string
}

export interface KnowledgeDocumentItem {
  id: string
  spaceId: string
  slug: string
  relPath: string
  name: string
  title: string
  sizeBytes: number
  version: number
  docRevision?: number
  mimeType: string
  sha256: string
  updatedAt: string
  tags: string[]
}

export interface KnowledgeDocumentPreview {
  kind: 'markdown' | 'csv' | 'text' | 'image' | 'pdf' | 'unsupported'
  fileName: string
  relPath: string
  mimeType: string
  sizeBytes: number
  version?: number
  text?: string
  dataUrl?: string
  reason?: 'too_large' | 'binary'
  previewUrl?: string
  truncated?: boolean
  totalBytes?: number
  localPath?: string
}

export interface KnowledgeDocumentDownload {
  fileName: string
  relPath: string
  mimeType: string
  sizeBytes: number
  base64: string
}

export interface KnowledgePluginConfig {
  enabled?: boolean
  serverUrl?: string
  credential?: string
  knowledgeDir?: string
  desiredFile?: string
  dshHome?: string
  maxFileBytes?: number
  autoSyncMaxFileBytes?: number
  maxLocalBytes?: number
  onDemandOnly?: boolean
}

const KB_RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])
const KB_PINYIN_COLLATOR = new Intl.Collator('zh-CN-u-co-pinyin')
const KB_PINYIN_ANCHORS: ReadonlyArray<readonly [string, string]> = [
  ['a', '吖'], ['b', '八'], ['c', '嚓'], ['d', '哒'], ['e', '妸'], ['f', '发'],
  ['g', '旮'], ['h', '哈'], ['j', '丌'], ['k', '咔'], ['l', '垃'], ['m', '妈'],
  ['n', '拿'], ['o', '喔'], ['p', '趴'], ['q', '七'], ['r', '然'], ['s', '仨'],
  ['t', '他'], ['w', '挖'], ['x', '夕'], ['y', '丫'], ['z', '匝'],
]
const KB_SLUG_STOP_WORDS = new Set(['与', '和', '及', '的', '之'])
const KB_SLUG_TERM_ENTRIES: Array<readonly [string, string]> = [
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
const KB_SLUG_TERMS: ReadonlyArray<readonly [string, string]> = KB_SLUG_TERM_ENTRIES.sort((a, b) => b[0].length - a[0].length)

function kbHanPinyinInitial(ch: string): string {
  for (let i = KB_PINYIN_ANCHORS.length - 1; i >= 0; i -= 1) {
    const anchor = KB_PINYIN_ANCHORS[i]
    if (anchor !== undefined && KB_PINYIN_COLLATOR.compare(ch, anchor[1]) >= 0) return anchor[0]
  }
  return 'a'
}

function kbShortSlugHash(text: string): string {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36).slice(0, 4).padStart(4, '0')
}

export function suggestKnowledgeSpaceSlug(rawName: string, existingSlugs: readonly string[] = []): string {
  const input = rawName.trim()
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
    for (const [zh, en] of KB_SLUG_TERMS) {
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
    } else if (KB_SLUG_STOP_WORDS.has(ch)) {
      flushAscii()
      flushHan()
    } else if (/\p{Script=Han}/u.test(ch)) {
      flushAscii()
      hanBuf += kbHanPinyinInitial(ch)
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
  if (base === '') base = 'space-' + kbShortSlugHash(input)
  if (KB_RESERVED_SLUGS.has(base)) base = base.slice(0, 58) + '-space'
  const taken = new Set(existingSlugs.map(s => s.trim().toLowerCase()).filter(Boolean))
  if (!taken.has(base)) return base
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = '-' + String(n)
    const candidate = base.slice(0, 64 - suffix.length).replace(/-+$/g, '') + suffix
    if (!KB_RESERVED_SLUGS.has(candidate) && !taken.has(candidate)) return candidate
  }
  return base.slice(0, 59) + '-' + kbShortSlugHash(input + String(Date.now()))
}

export function normalizePosixPath(input: string): string {
  return input.replaceAll('\\', '/')
}

function normalizeKnowledgePrefix(input: string): string {
  return normalizePosixPath(input).replace(/^\/+|\/+$/g, '').toLowerCase()
}

export function matchesKnowledgePathPrefix(relPath: string, prefix: string, knownFilePaths?: ReadonlySet<string>): boolean {
  const path = normalizeKnowledgePrefix(relPath)
  const normalizedPrefix = normalizeKnowledgePrefix(prefix)
  if (normalizedPrefix === '') return true
  if (path === normalizedPrefix) return true
  if (knownFilePaths?.has(normalizedPrefix) === true) return false
  return path.startsWith(normalizedPrefix + '/')
}

export function canMaintainKnowledgePath(
  space: Pick<KnowledgeSpaceState, 'permission' | 'maintainPrefixes'>,
  relPath: string,
  knownFilePaths?: ReadonlySet<string>,
): boolean {
  const prefixes = space.maintainPrefixes ?? (space.permission === 'maintain' ? [''] : [])
  return prefixes.some(prefix => matchesKnowledgePathPrefix(relPath, prefix, knownFilePaths))
}

export function getScopedKnowledgeMaintainPrefixes(
  space: Pick<KnowledgeSpaceState, 'isManager' | 'permission' | 'maintainPrefixes'> | null | undefined,
): string[] {
  if (space === null || space === undefined || space.isManager === true || space.permission !== 'maintain') return []
  const rawList = space.maintainPrefixes
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of rawList) {
    const clean = normalizePosixPath(raw).replace(/^\/+|\/+$/g, '')
    if (clean === '') return []
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
  }
  return out
}

export function isScopedKnowledgeMaintainer(
  space: Pick<KnowledgeSpaceState, 'isManager' | 'permission' | 'maintainPrefixes'> | null | undefined,
): boolean {
  return getScopedKnowledgeMaintainPrefixes(space).length > 0
}

export function canUploadToKnowledgePrefix(
  space: Pick<KnowledgeSpaceState, 'permission' | 'maintainPrefixes' | 'allowContributions'>,
  prefix: string,
  knownFilePaths?: ReadonlySet<string>,
): boolean {
  const normalized = normalizeKnowledgePrefix(prefix)
  if (normalized !== '' && knownFilePaths?.has(normalized) === true) return false
  const probe = normalized === '' ? '.upload-probe' : `${normalized}/.upload-probe`
  return canMaintainKnowledgePath(space, probe, knownFilePaths) || space.allowContributions === true
}

export function defaultKnowledgeUploadPrefix(
  space: Pick<KnowledgeSpaceState, 'permission' | 'maintainPrefixes' | 'allowContributions'> | undefined,
  knownFilePaths?: ReadonlySet<string>,
): string | null {
  if (space === undefined) return null
  if (canMaintainKnowledgePath(space, '.upload-probe', knownFilePaths) || space.allowContributions === true) return ''
  const firstDirPrefix = (space.maintainPrefixes ?? [])
    .map(prefix => normalizePosixPath(prefix).replace(/^\/+|\/+$/g, ''))
    .find(prefix => prefix !== '' && knownFilePaths?.has(normalizeKnowledgePrefix(prefix)) !== true)
  if (firstDirPrefix !== undefined && canMaintainKnowledgePath(space, `${firstDirPrefix}/.upload-probe`, knownFilePaths)) {
    return firstDirPrefix
  }
  return null
}

function hasUnsafeMentionChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || value[i] === '"') return true
  }
  return false
}

/** Match DSH `formatFileMention` grammar exactly without importing non-platform bundles. */
export function formatFileMention(candidate: { path: string; kind: 'file' | 'directory' }, preserveQuote = false): string {
  const normalized = normalizePosixPath(candidate.path)
  const suffix = candidate.kind === 'directory' && !normalized.endsWith('/') ? '/' : ''
  const target = normalized + suffix
  if (hasUnsafeMentionChar(target)) {
    return ''
  }
  const quoted = preserveQuote || /\s/u.test(target)
  if (!quoted) return `@${target}`
  if (candidate.kind === 'directory') return `@"${target}`
  return `@"${target}"`
}

function encodeAddressSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

/** Match DSH `sessionFileAddress` URI format (preserving literal `:` for Windows drive letters). */
export function sessionFileAddress(sessionId: string, absPath: string): string {
  const normalized = normalizePosixPath(absPath).replace(/^(?:\.\/)+/, '')
  const encodedPath = normalized.split('/').map(encodeAddressSegment).join('/')
  return `dsh-resource://file/session/${encodeAddressSegment(sessionId)}/${encodedPath}`
}

export interface SimpleSchema<T = unknown> {
  parse(value: unknown): T
  optional(): SimpleSchema<T | undefined>
  nonoptional(): SimpleSchema<Exclude<T, undefined>>
}

function makeSchema<T>(check: (value: unknown) => T): SimpleSchema<T> {
  const schema: SimpleSchema<T> = {
    parse: check,
    optional: () => makeSchema((value) => (value === undefined ? undefined : check(value))),
    nonoptional: () => makeSchema((value) => {
      if (value === undefined) throw new TypeError('required value is undefined')
      return check(value) as Exclude<T, undefined>
    }),
  }
  return schema
}

const strSchema = makeSchema<string>((value) => {
  if (typeof value !== 'string') throw new TypeError('expected string')
  return value
})
const boolSchema = makeSchema<boolean>((value) => {
  if (typeof value !== 'boolean') throw new TypeError('expected boolean')
  return value
})
const numSchema = makeSchema<number>((value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('expected finite number')
  return value
})
const strArraySchema = makeSchema<string[]>((value) => {
  if (!Array.isArray(value)) throw new TypeError('expected string array')
  return value.map(item => strSchema.parse(item))
})
const unknownSchema = makeSchema<unknown>((value) => value)
const attachArraySchema = makeSchema<KnowledgeAttachmentRef[]>((value) => {
  if (!Array.isArray(value)) throw new TypeError('expected array')
  return value.map((item) => {
    if (item === null || typeof item !== 'object') throw new TypeError('expected object')
    const row = item as Record<string, unknown>
    const kind = row['kind']
    if (kind !== 'space' && kind !== 'directory' && kind !== 'file') throw new TypeError('invalid attachment kind')
    return {
      spaceId: strSchema.parse(row['spaceId']),
      slug: strSchema.parse(row['slug']),
      relPath: strSchema.parse(row['relPath']),
      kind,
    }
  })
})

const memberWriteArraySchema = makeSchema<KnowledgeSpaceMemberWriteItem[]>((value) => {
  if (!Array.isArray(value)) throw new TypeError('expected array')
  return value.map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new TypeError('expected object')
    const row = item as Record<string, unknown>
    const permission = row['permission']
    if (permission !== 'read' && permission !== 'maintain') throw new TypeError('invalid member permission')
    return {
      userId: strSchema.parse(row['userId']),
      permission,
    }
  })
})
const createSpaceInputSchema = makeSchema<CreateKnowledgeSpaceInput>((value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('expected object')
  const row = value as Record<string, unknown>
  const out: CreateKnowledgeSpaceInput = {
    name: strSchema.parse(row['name']),
    slug: strSchema.parse(row['slug']),
  }
  if (row['description'] !== undefined) out.description = strSchema.parse(row['description'])
  if (row['syncPolicy'] !== undefined) {
    if (row['syncPolicy'] !== 'auto' && row['syncPolicy'] !== 'optional') throw new TypeError('invalid syncPolicy')
    out.syncPolicy = row['syncPolicy']
  }
  if (row['allowContributions'] !== undefined) out.allowContributions = boolSchema.parse(row['allowContributions'])
  if (row['initialMembers'] !== undefined) out.initialMembers = memberWriteArraySchema.parse(row['initialMembers'])
  return out
})
const updateSpaceInputSchema = makeSchema<UpdateKnowledgeSpaceInput>((value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('expected object')
  const row = value as Record<string, unknown>
  const out: UpdateKnowledgeSpaceInput = {}
  if (row['name'] !== undefined) out.name = strSchema.parse(row['name'])
  if (row['description'] !== undefined) {
    out.description = row['description'] === null ? null : strSchema.parse(row['description'])
  }
  if (row['syncPolicy'] !== undefined) {
    if (row['syncPolicy'] !== 'auto' && row['syncPolicy'] !== 'optional') throw new TypeError('invalid syncPolicy')
    out.syncPolicy = row['syncPolicy']
  }
  if (row['allowContributions'] !== undefined) out.allowContributions = boolSchema.parse(row['allowContributions'])
  return out
})

const docConcurrencySchema = makeSchema<KnowledgeDocConcurrencyExpectation>((value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('expected object')
  const row = value as Record<string, unknown>
  const out: KnowledgeDocConcurrencyExpectation = {}
  if (row['expectedVersion'] !== undefined) {
    const v = numSchema.parse(row['expectedVersion'])
    if (!Number.isSafeInteger(v) || v < 0) throw new TypeError('expected non-negative safe integer expectedVersion')
    out.expectedVersion = v
  }
  if (row['expectedRevision'] !== undefined) {
    const r = numSchema.parse(row['expectedRevision'])
    if (!Number.isSafeInteger(r) || r < 0) throw new TypeError('expected non-negative safe integer expectedRevision')
    out.expectedRevision = r
  }
  return out
})

function strictCodec<T>(typeSymbol: string, schema: SimpleSchema<T>, jsonSchema: Record<string, unknown>) {
  return {
    mode: 'strict' as const,
    typeSymbol,
    create: () => schema,
    jsonSchema,
  }
}

interface ParamDef {
  name: string
  wire?: string
  source: 'json'
  acceptsUndefined?: boolean
  codec: ReturnType<typeof strictCodec>
  strictCodec: ReturnType<typeof strictCodec>
}

interface MethodDef {
  mode: 'direct' | 'stream'
  parameters: ParamDef[]
  hasSignal?: boolean
  resultSymbol: string
}

function pStr(name: string, optional = false): ParamDef {
  const codec = strictCodec(`kb:${name}:string`, optional ? strSchema.optional() : strSchema, { type: 'string' })
  return { name, source: 'json', ...(optional ? { acceptsUndefined: true } : {}), codec, strictCodec: codec }
}

function pBool(name: string, optional = false): ParamDef {
  const codec = strictCodec(`kb:${name}:boolean`, optional ? boolSchema.optional() : boolSchema, { type: 'boolean' })
  return { name, source: 'json', ...(optional ? { acceptsUndefined: true } : {}), codec, strictCodec: codec }
}

function pNum(name: string, optional = false): ParamDef {
  const codec = strictCodec(`kb:${name}:number`, optional ? numSchema.optional() : numSchema, { type: 'number' })
  return { name, source: 'json', ...(optional ? { acceptsUndefined: true } : {}), codec, strictCodec: codec }
}

function pStrArray(name: string): ParamDef {
  const codec = strictCodec(`kb:${name}:string[]`, strArraySchema, { type: 'array', items: { type: 'string' } })
  return { name, source: 'json', codec, strictCodec: codec }
}

function pAttachments(name: string): ParamDef {
  const codec = strictCodec(`kb:${name}:attachments`, attachArraySchema, { type: 'array' })
  return { name, source: 'json', codec, strictCodec: codec }
}

function pMemberWrites(name: string): ParamDef {
  const codec = strictCodec(`kb:${name}:memberWrites`, memberWriteArraySchema, { type: 'array' })
  return { name, source: 'json', codec, strictCodec: codec }
}

function pCreateSpace(name: string): ParamDef {
  const codec = strictCodec(`kb:${name}:createSpace`, createSpaceInputSchema, { type: 'object' })
  return { name, source: 'json', codec, strictCodec: codec }
}

function pUpdateSpace(name: string): ParamDef {
  const codec = strictCodec(`kb:${name}:updateSpace`, updateSpaceInputSchema, { type: 'object' })
  return { name, source: 'json', codec, strictCodec: codec }
}

function pDocConcurrency(name: string, optional = false): ParamDef {
  const codec = strictCodec(`kb:${name}:docConcurrency`, optional ? docConcurrencySchema.optional() : docConcurrencySchema, { type: 'object' })
  return { name, source: 'json', ...(optional ? { acceptsUndefined: true } : {}), codec, strictCodec: codec }
}

const METHOD_DEFS: Readonly<Record<string, MethodDef>> = {
  getSnapshot: { mode: 'direct', parameters: [], hasSignal: true, resultSymbol: 'kb:Snapshot' },
  watch: { mode: 'stream', parameters: [], hasSignal: true, resultSymbol: 'kb:Snapshot' },
  listEntries: { mode: 'direct', parameters: [pStr('spaceId'), pStr('prefix', true)], hasSignal: true, resultSymbol: 'kb:Entries' },
  listSpaceDocuments: { mode: 'direct', parameters: [pStr('spaceId')], hasSignal: true, resultSymbol: 'kb:Documents' },
  listSpaceTree: { mode: 'direct', parameters: [pStr('spaceId')], hasSignal: true, resultSymbol: 'kb:SpaceTree' },
  previewDocument: { mode: 'direct', parameters: [pStr('spaceId'), pStr('relPath')], hasSignal: true, resultSymbol: 'kb:DocumentPreview' },
  downloadDocument: { mode: 'direct', parameters: [pStr('spaceId'), pStr('relPath')], hasSignal: true, resultSymbol: 'kb:DocumentDownload' },
  requestDocumentTicket: { mode: 'direct', parameters: [pStr('spaceId'), pStr('relPath'), pStr('mode', true)], hasSignal: true, resultSymbol: 'kb:AccessTicket' },
  requestSubmissionTicket: { mode: 'direct', parameters: [pStr('submissionId'), pStr('mode', true)], hasSignal: true, resultSymbol: 'kb:AccessTicket' },
  materializeDocument: { mode: 'direct', parameters: [pStr('spaceId'), pStr('relPath')], hasSignal: true, resultSymbol: 'kb:MaterializedFile' },
  searchFiles: { mode: 'direct', parameters: [pStr('query'), pNum('limit', true), pStr('spaceId', true)], hasSignal: true, resultSymbol: 'kb:Entries' },
  syncNow: { mode: 'direct', parameters: [], hasSignal: true, resultSymbol: 'kb:Snapshot' },
  abortUpload: { mode: 'direct', parameters: [pStr('uploadId')], hasSignal: true, resultSymbol: 'kb:Ok' },
  setSubscription: { mode: 'direct', parameters: [pStr('spaceId'), pBool('subscribed')], hasSignal: true, resultSymbol: 'kb:Snapshot' },
  getAttachments: { mode: 'direct', parameters: [pStr('sessionId', true), pStr('workspacePath', true)], hasSignal: true, resultSymbol: 'kb:Attachments' },
  setAttachments: { mode: 'direct', parameters: [pStr('scope'), pStr('key'), pAttachments('items')], hasSignal: true, resultSymbol: 'kb:Attachments' },
  submitDocumentFromSession: {
    mode: 'direct',
    parameters: [pStr('sessionId'), pStr('filePath'), pStr('spaceId'), pStr('targetRelPath'), pStr('title', true), pStr('note', true)],
    hasSignal: true,
    resultSymbol: 'kb:SubmitResult',
  },
  beginUpload: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pStr('relPath'), pStr('title', true), pStr('note', true), pNum('totalBytes', true)],
    hasSignal: true,
    resultSymbol: 'kb:UploadId',
  },
  appendUploadChunk: {
    mode: 'direct',
    parameters: [pStr('uploadId'), pStr('chunkBase64')],
    hasSignal: true,
    resultSymbol: 'kb:Ok',
  },
  finishUpload: {
    mode: 'direct',
    parameters: [pStr('uploadId')],
    hasSignal: true,
    resultSymbol: 'kb:SubmitResult',
  },
  deleteDocument: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pStr('docId'), pDocConcurrency('expected', true)],
    hasSignal: true,
    resultSymbol: 'kb:Ok',
  },
  listSubmissions: {
    mode: 'direct',
    parameters: [pStr('spaceId', true)],
    hasSignal: true,
    resultSymbol: 'kb:Submissions',
  },
  reviewSubmission: {
    mode: 'direct',
    parameters: [pStr('submissionId'), pStr('decision'), pStr('reviewNote', true)],
    hasSignal: true,
    resultSymbol: 'kb:Ok',
  },
  previewSubmission: {
    mode: 'direct',
    parameters: [pStr('submissionId')],
    hasSignal: true,
    resultSymbol: 'kb:DocumentPreview',
  },
  downloadSubmission: {
    mode: 'direct',
    parameters: [pStr('submissionId')],
    hasSignal: true,
    resultSymbol: 'kb:DocumentDownload',
  },
  stageSubmissionForOpen: {
    mode: 'direct',
    parameters: [pStr('submissionId')],
    hasSignal: true,
    resultSymbol: 'kb:StagedSubmissionFile',
  },
  withdrawSubmission: {
    mode: 'direct',
    parameters: [pStr('submissionId')],
    hasSignal: true,
    resultSymbol: 'kb:Ok',
  },
  createFolder: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pStr('path')],
    hasSignal: true,
    resultSymbol: 'kb:FolderCreateResult',
  },
  renameFolder: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pStr('fromPrefix'), pStr('toPrefix'), pStr('targetSpaceId', true)],
    hasSignal: true,
    resultSymbol: 'kb:FolderRenameResult',
  },
  deleteFolder: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pStr('path'), pBool('recursive', true)],
    hasSignal: true,
    resultSymbol: 'kb:FolderDeleteResult',
  },
  moveDocument: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pStr('docId'), pStr('nextRelPath'), pStr('targetSpaceId', true), pDocConcurrency('expected', true)],
    hasSignal: true,
    resultSymbol: 'kb:Ok',
  },
  listSpaceMembers: {
    mode: 'direct',
    parameters: [pStr('spaceId')],
    hasSignal: true,
    resultSymbol: 'kb:SpaceMembers',
  },
  listFolderPermissions: {
    mode: 'direct',
    parameters: [pStr('spaceId')],
    hasSignal: true,
    resultSymbol: 'kb:FolderPermissions',
  },
  setFolderSharers: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pStr('pathPrefix'), pStrArray('userIds')],
    hasSignal: true,
    resultSymbol: 'kb:Ok',
  },
  getOrgPicker: {
    mode: 'direct',
    parameters: [],
    hasSignal: true,
    resultSymbol: 'kb:OrgPicker',
  },
  createSpace: {
    mode: 'direct',
    parameters: [pCreateSpace('payload')],
    hasSignal: true,
    resultSymbol: 'kb:CreateSpaceResult',
  },
  updateSpace: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pUpdateSpace('patch')],
    hasSignal: true,
    resultSymbol: 'kb:UpdateSpaceResult',
  },
  archiveSpace: {
    mode: 'direct',
    parameters: [pStr('spaceId')],
    hasSignal: true,
    resultSymbol: 'kb:ArchiveSpaceResult',
  },
  updateSpaceMembers: {
    mode: 'direct',
    parameters: [pStr('spaceId'), pMemberWrites('members')],
    hasSignal: true,
    resultSymbol: 'kb:SpaceMembers',
  },
}

export function createKnowledgeRemoteDescriptors() {
  return Object.entries(METHOD_DEFS).map(([method, def]) => {
    const parameters = def.parameters.map(param => ({ ...param, wire: param.wire ?? param.name }))
    const resultCodec = strictCodec(def.resultSymbol, unknownSchema, {})
    return {
      id: `${KNOWLEDGE_PACKAGE_NAME}#${KNOWLEDGE_NAMESPACE}/${method}`,
      namespace: KNOWLEDGE_NAMESPACE,
      method,
      service: KNOWLEDGE_SERVICE_KEY,
      implementation: method,
      invocation: { kind: 'direct' as const },
      ...(def.mode === 'stream' ? { mode: 'stream' as const } : {}),
      parameters,
      result: resultCodec,
      ...(def.hasSignal ? { cancellation: { parameter: 'signal' as const } } : {}),
    }
  })
}

export function createKnowledgeRemoteContribution() {
  const descriptors = createKnowledgeRemoteDescriptors()
  return {
    package: KNOWLEDGE_PACKAGE_NAME,
    descriptors,
  }
}
