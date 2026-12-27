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

export interface KnowledgeSpaceState {
  id: string
  slug: string
  name: string
  spaceType?: KnowledgeSpaceType
  isManager?: boolean
  permission: 'read' | 'maintain'
  syncPolicy: 'auto' | 'optional'
  subscribed: boolean
  allowContributions?: boolean
  maintainPrefixes?: string[]
  folders?: string[]
  manifestRevision?: number
  manifestHash?: string
  status: 'idle' | 'syncing' | 'synced' | 'error' | 'locked' | 'auth_error'
  fileCount: number
  totalBytes: number
  syncedFiles: number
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

export interface KnowledgeSnapshot {
  enabled: boolean
  knowledgeDir: string
  syncing: boolean
  authError?: string
  spaces: KnowledgeSpaceState[]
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
  mimeType?: string
  sha256?: string
  mtimeMs?: number
  snippet?: string
  synced?: boolean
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
  maxLocalBytes?: number
  onDemandOnly?: boolean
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

const METHOD_DEFS: Readonly<Record<string, MethodDef>> = {
  getSnapshot: { mode: 'direct', parameters: [], hasSignal: true, resultSymbol: 'kb:Snapshot' },
  watch: { mode: 'stream', parameters: [], hasSignal: true, resultSymbol: 'kb:Snapshot' },
  listEntries: { mode: 'direct', parameters: [pStr('spaceId'), pStr('prefix', true)], hasSignal: true, resultSymbol: 'kb:Entries' },
  listSpaceDocuments: { mode: 'direct', parameters: [pStr('spaceId')], hasSignal: true, resultSymbol: 'kb:Documents' },
  previewDocument: { mode: 'direct', parameters: [pStr('spaceId'), pStr('relPath')], hasSignal: true, resultSymbol: 'kb:DocumentPreview' },
  downloadDocument: { mode: 'direct', parameters: [pStr('spaceId'), pStr('relPath')], hasSignal: true, resultSymbol: 'kb:DocumentDownload' },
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
    parameters: [pStr('spaceId'), pStr('relPath'), pStr('title', true), pStr('note', true), pNum('totalBytes')],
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
    parameters: [pStr('spaceId'), pStr('docId')],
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
    parameters: [pStr('spaceId'), pStr('fromPrefix'), pStr('toPrefix')],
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
    parameters: [pStr('spaceId'), pStr('docId'), pStr('nextRelPath')],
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
