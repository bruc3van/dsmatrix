import { type CreateKnowledgeSpaceInput, type KnowledgeAccessTicket, type KnowledgeAttachmentRef, type KnowledgeCreationPolicy, type KnowledgeDocumentDownload, type KnowledgeDocumentItem, type KnowledgeDocumentPreview, type KnowledgeEntryItem, type KnowledgeFolderPermissionItem, type KnowledgeMaterializedFile, type KnowledgeOrgPickerData, type KnowledgePluginConfig, type KnowledgeSnapshot, type KnowledgeSpaceMemberItem, type KnowledgeSpaceMemberWriteItem, type KnowledgeSpaceState, type KnowledgeSpaceTree, type KnowledgeSpaceType, type KnowledgeStagedSubmissionFile, type KnowledgeSubmissionView, normalizePosixPath, type UpdateKnowledgeSpaceInput } from '../shared/types.ts'
import type { KnowledgeAttachmentsStore } from './attachments.ts'
import type { FSWatcher } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export const DESIRED_SPACES_FILENAME = '.desired-spaces.json'
export const LEDGER_FILENAME = '.ledger.json'
export const LEDGER_DIRNAME = '.ledger'
export const OBJECTS_DIRNAME = '.objects'
export const REVIEW_CACHE_DIRNAME = '.review-cache'
export const ON_DEMAND_CACHE_DIRNAME = '.on-demand'
export const RANGE_CHUNK_BYTES = 8 * 1024 * 1024
export const DOWNLOAD_CONCURRENCY = 3
export const LOCK_RETRY_DELAYS_MS = [50, 150, 350]
export const LOCKED_SPACE_RETRY_MS = 10_000
export const LOCKED_SPACE_RETRY_MAX_MS = 300_000
export const FETCH_DEFAULT_TIMEOUT_MS = 30_000
export const FETCH_BLOB_TIMEOUT_MS = 120_000
export const FETCH_UPLOAD_TIMEOUT_MS = 300_000
export const CREDENTIAL_SETTLE_RETRY_MS = 250
export const WATCHER_RESTART_MS = 2_000
export const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024
export const PREVIEW_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const PREVIEW_PDF_MAX_BYTES = 50 * 1024 * 1024
export const DOWNLOAD_RPC_MAX_BYTES = 50 * 1024 * 1024
export const MANIFEST_MAX_BYTES = 16 * 1024 * 1024
export const JSON_META_MAX_BYTES = 2 * 1024 * 1024
export const ERROR_BODY_MAX_BYTES = 64 * 1024
export const MAX_PRUNE_DEPTH = 32
export const MAX_PRUNE_ENTRIES = 100_000
export const AUDIT_YIELD_EVERY = 200
export const FULL_AUDIT_INTERVAL_MS = 10 * 60 * 1000
export const CHANGES_PAGE_LIMIT = 1000
export const MAX_REPORTED_LOCKED_FILES = 50
export const MAX_REVIEW_CACHE_FILES = 16
export const MAX_REVIEW_CACHE_BYTES = 512 * 1024 * 1024
export const MAX_ON_DEMAND_CACHE_FILES = 32
export const MAX_ON_DEMAND_CACHE_BYTES = 1024 * 1024 * 1024
export const ON_DEMAND_MANIFEST_CACHE_TTL_MS = 30_000
export const SAFE_SPACE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/

export async function readTextCapped(res: Response, maxBytes: number, label: string): Promise<string> {
  const declared = res.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`${label} exceeded maximum size of ${String(maxBytes)} bytes`)
  }
  if (res.body === null) {
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`${label} exceeded maximum size of ${String(maxBytes)} bytes`)
    }
    return text
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`${label} exceeded maximum size of ${String(maxBytes)} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return chunks.length === 0 ? '' : Buffer.concat(chunks, total).toString('utf8')
}

export async function readJsonCapped<T>(res: Response, maxBytes: number, label: string): Promise<T> {
  const text = await readTextCapped(res, maxBytes, label)
  return JSON.parse(text) as T
}

export async function readBinaryCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = res.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    await res.body?.cancel().catch(() => undefined)
    throw createTooLargeError({ sizeBytes: Number(declared.trim()) })
  }
  if (res.body === null) {
    const ab = await res.arrayBuffer()
    if (ab.byteLength > maxBytes) throw createTooLargeError({ sizeBytes: ab.byteLength })
    return Buffer.from(ab)
  }
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw createTooLargeError({ sizeBytes: total })
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    reader.releaseLock()
  }
  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total)
}

export async function extractErrorMessage(res: Response, fallback: string): Promise<string> {
  const text = await readTextCapped(res, ERROR_BODY_MAX_BYTES, fallback).catch(() => '')
  const trimmed = text.trim()
  if (trimmed !== '') {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown }
      if (typeof parsed.error === 'string' && parsed.error !== '') {
        if (parsed.error === 'kb_file_too_large' && typeof parsed.message === 'string') {
          const limitMatch = /\blimit of (\d+) bytes\b/i.exec(parsed.message)
          if (limitMatch?.[1] !== undefined) return `kb_file_too_large:${limitMatch[1]}`
        }
        return parsed.error
      }
      if (typeof parsed.message === 'string' && parsed.message !== '') return parsed.message
    } catch (_invalidJson) {
      // Non-JSON responses (e.g. reverse proxy HTML error pages) fall through to status handling.
      if (res.status === 413) return 'http_413_payload_too_large'
      const looksLikeHtml = trimmed.startsWith('<') || /<!doctype\s+html|<html[\s>]/i.test(trimmed)
      if (!looksLikeHtml && trimmed.length <= 240) {
        return `${fallback} (${res.status}): ${trimmed}`
      }
    }
  }
  if (res.status === 413) return 'http_413_payload_too_large'
  return `${fallback} (${res.status})`
}

export function decodeHeaderValue(raw: string | null): string | undefined {
  if (raw === null || raw === '') return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function normalizeFolderList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const cleaned = normalizePosixPath(item).replace(/^\/+|\/+$/g, '')
    if (cleaned === '' || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) continue
    const parts = cleaned.split('/')
    if (parts.some(part => part === '' || part === '.' || part === '..')) continue
    const normalized = parts.join('/')
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}
export const PREVIEW_IMAGE_MIMES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}
export const PREVIEW_TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.cfg',
  '.html', '.htm', '.svg', '.xml', '.xhtml', '.mhtml',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql',
])
export const SHA256_RE = /^[0-9a-f]{64}$/
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])

export function isValidSha256(value: string): boolean {
  return SHA256_RE.test(value)
}

export function isValidSlug(value: string): boolean {
  return SLUG_RE.test(value) && !RESERVED_SLUGS.has(value)
}

export function isSafeSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export interface PreviewErrorMeta {
  mimeType?: string
  sizeBytes?: number
  version?: number
}

export function createTooLargeError(meta?: PreviewErrorMeta): Error & { meta?: PreviewErrorMeta } {
  const err = new Error('kb_file_too_large') as Error & { meta?: PreviewErrorMeta }
  if (meta !== undefined) err.meta = meta
  return err
}

export function matchesPdfMagic(bytes: Buffer): boolean {
  return bytes.byteLength >= 5 && bytes.subarray(0, 5).toString('ascii') === '%PDF-'
}

export function matchesImageMagic(ext: string, bytes: Buffer): boolean {
  if (ext === '.png') {
    return bytes.byteLength >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  }
  if (ext === '.gif') {
    if (bytes.byteLength < 6) return false
    const header = bytes.subarray(0, 6).toString('ascii')
    return header === 'GIF87a' || header === 'GIF89a'
  }
  if (ext === '.webp') {
    return bytes.byteLength >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  }
  return false
}

export function isInsideDir(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const normCandidate = process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate)
  const rel = relative(normRoot, normCandidate)
  if (rel === '' || isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + sep)
}

export function parseContentRange(header: string | null): { start: number; end: number; total: number } | undefined {
  if (header === null) return undefined
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim())
  if (match === null) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  const total = match[3] === '*' ? -1 : Number(match[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return undefined
  return { start, end, total }
}

export interface DesiredSpaceSummary {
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
  manifestRevision?: number
  manifestHash?: string
  maintainPrefixes?: string[]
  autoSyncMaxFileBytes?: number
}

export interface DesiredSpacesFile {
  version?: number
  spaces: DesiredSpaceSummary[]
  creationPolicy?: KnowledgeCreationPolicy
}

export interface ServerSpaceSummaryResponse {
  id: string
  slug: string
  name: string
  description?: string
  spaceType?: KnowledgeSpaceType
  isManager?: boolean
  permission: 'read' | 'maintain'
  syncPolicy: 'auto' | 'optional'
  effectiveSyncMode?: 'auto' | 'optional'
  subscribed: boolean
  allowContributions?: boolean
  manifestRevision?: number
  manifestHash?: string
  maintainPrefixes?: string[]
  autoSyncMaxFileBytes?: number
}

export interface LedgerFileEntry {
  id: string
  relPath: string
  version: number
  docRevision?: number
  sha256: string
  sizeBytes: number
  mtimeMs: number
  mimeType: string
  linkMode?: 'hardlink' | 'copy'
}

export interface LedgerDeferredFileEntry {
  id: string
  relPath: string
  version: number
  docRevision?: number
  sha256: string
  sizeBytes: number
  mimeType: string
  updatedAt?: string
}

export interface LedgerSpaceEntry {
  id: string
  slug: string
  manifestRevision: number
  manifestHash: string
  autoSyncMaxFileBytes?: number
  files: Record<string, LedgerFileEntry>
  deferredFiles?: Record<string, LedgerDeferredFileEntry>
  folders?: string[]
  pendingDeletes?: string[]
  rootMtimeMs?: number
}

export interface LedgerDocument {
  version: 1
  spaces: Record<string, LedgerSpaceEntry>
}

export interface ManifestDocumentEntry {
  id: string
  relPath: string
  title: string
  mimeType: string
  sha256: string
  sizeBytes: number
  version: number
  docRevision?: number
  tags: string[]
  updatedAt: string
}

export interface ManifestResponse {
  spaceId: string
  slug: string
  manifestRevision: number
  manifestHash: string
  folders?: string[]
  documents: ManifestDocumentEntry[]
}

export interface ChangesPageResponse {
  spaceId: string
  slug: string
  manifestRevision: number
  manifestHash: string
  incremental: boolean
  nextCursor: string | null
  hasMore: boolean
  documents: ManifestDocumentEntry[]
  deletedDocumentIds: string[]
  folders?: string[]
  deletedFolders?: string[]
}

export interface KnowledgeServerSearchHit {
  documentId: string
  spaceId: string
  spaceSlug: string
  spaceName: string
  relPath: string
  title: string
  snippet: string
  sha256: string
  sizeBytes: number
  version: number
  docRevision?: number
  mimeType: string
  synced: boolean
  updatedAt: string
}

export const BINARY_EXTS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.avif', '.heic',
  '.zip', '.gz', '.tgz', '.tar', '.bz2', '.xz', '.7z', '.rar',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.epub',
  '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.mp4', '.webm', '.mov', '.avi', '.mkv',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.pyc', '.class', '.jar',
  '.ttf', '.otf', '.woff', '.woff2', '.sqlite', '.db',
])

export function isBinaryMimeType(rawMime: string): boolean {
  const mime = rawMime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime === '' || mime === 'application/octet-stream') return false
  if (mime === 'application/pdf' || mime === 'application/zip' || mime === 'application/gzip' || mime === 'application/x-gzip') return true
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return true
  if (mime.startsWith('audio/') || mime.startsWith('video/') || mime.startsWith('font/')) return true
  if (mime.startsWith('application/vnd.openxmlformats-officedocument.')) return true
  if (mime.startsWith('application/vnd.ms-') || mime === 'application/msword') return true
  if (mime.startsWith('application/vnd.oasis.opendocument.')) return true
  return false
}

export function isBinaryDocument(sample: Buffer, mimeType: string, relPath: string): boolean {
  if (sample.includes(0)) return true
  if (isBinaryMimeType(mimeType)) return true
  const base = relPath.split('/').at(-1) ?? relPath
  const dot = base.lastIndexOf('.')
  if (dot >= 0) {
    const ext = base.slice(dot).toLowerCase()
    if (BINARY_EXTS.has(ext)) return true
  }
  return false
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'aborted')
}

export function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted')
}

export function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(abortReasonError(signal))
  }
  return new Promise<T>((resolveFn, rejectFn) => {
    const onAbort = (): void => {
      rejectFn(abortReasonError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolveFn(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectFn(error)
      },
    )
  })
}

export interface OnDemandFetchResult {
  spaceId: string
  slug: string
  relPath: string
  localPath: string
  mimeType: string
  sizeBytes: number
  version?: number
  sample: Buffer
  totalBytes: number
}

export interface CachedOptionalManifest {
  revision: number | undefined
  hash: string | undefined
  cachedAt: number
  manifestHash: string
  docsByRelPath: Map<string, ManifestDocumentEntry>
}

export interface KnowledgeOnDemandDocument {
  spaceId: string
  slug: string
  relPath: string
  localPath: string
  synced: boolean
  mimeType: string
  sizeBytes: number
  version?: number
  content: string
  truncated: boolean
  isBinary: boolean
  offsetBytes?: number
  readBytes?: number
}

export function yieldEventLoop(): Promise<void> {
  return new Promise(resolveFn => setImmediate(resolveFn))
}

export function isLockError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

export async function sleep(ms: number): Promise<void> {
  await new Promise(resolveFn => setTimeout(resolveFn, ms))
}

export function isReplayableBody(body: RequestInit['body']): boolean {
  return body === undefined || body === null || typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof Blob
}

export interface SyncEngineHost {
  readonly config: Required<Pick<KnowledgePluginConfig, 'serverUrl' | 'credential' | 'knowledgeDir' | 'desiredFile'>> & KnowledgePluginConfig
  readonly resolveToken: (refName: string) => Promise<string | undefined>
  readonly attachments: KnowledgeAttachmentsStore
  readonly knowledgeDir: string
  readonly desiredFile: string
  readonly ledgerFile: string
  readonly ledgerDir: string
  readonly objectsDir: string
  readonly reviewCacheDir: string
  readonly onDemandCacheDir: string
  readonly serverUrl: string
  readonly credentialName: string
  maxFileBytes: number
  autoSyncMaxFileBytes: number
  readonly maxLocalBytes: number
  watcher: FSWatcher | undefined
  watcherRestartTimer: ReturnType<typeof setTimeout> | undefined
  spaceWatchers: Map<string, FSWatcher>
  spaceDirtyGen: Map<string, number>
  spaceCleanGen: Map<string, number>
  spaceLastFullAuditAt: Map<string, number>
  hardlinkUnsupportedOnVolume: boolean
  hardlinkProbed: boolean
  optionalSpaceManifestHashes: Map<string, string>
  onDemandManifestCache: Map<string, CachedOptionalManifest>
  inFlightOptionalManifests: Map<string, Promise<CachedOptionalManifest>>
  lockedRetryTimer: ReturnType<typeof setTimeout> | undefined
  lockedRetryAttempt: number
  debounceTimer: ReturnType<typeof setTimeout> | undefined
  activeAbort: AbortController | undefined
  disposeAbort: AbortController
  syncChain: Promise<void>
  pendingSyncPromise: Promise<void> | undefined
  pendingForceManifest: boolean
  syncRunning: boolean
  ledgerChain: Promise<void>
  ledgerLoaded: boolean
  ledgerSpaces: Map<string, LedgerSpaceEntry>
  inFlightDownloads: Map<string, Promise<string>>
  inFlightOnDemand: Set<Promise<unknown>>
  inFlightOnDemandByKey: Map<string, Promise<OnDemandFetchResult>>
  onDemandWriteChain: Promise<void>
  onDemandAccessTimes: Map<string, number>
  pinnedOnDemandPaths: Map<string, number>
  credentialWaiters: Set<() => void>
  listeners: Set<(snapshot: KnowledgeSnapshot) => void>
  subscriptionOverrides: Map<string, boolean>
  serverCatalogOverlay: {
    baseDesiredHash: string
    spaces: DesiredSpaceSummary[]
    creationPolicy?: KnowledgeCreationPolicy
  } | undefined
  snapshot: KnowledgeSnapshot
  started: boolean
  disposed: boolean

  emit(): void
  waitForCredentialSettle(ms: number, signal?: AbortSignal): Promise<void>
  scheduleLockedRetry(): void
  resetLockedRetry(): void
  scheduleSync(delayMs: number): void
  bumpSpaceDirtyGen(spaceId: string): void
  watchSpaceDirectory(spaceId: string, slug: string): void
  unwatchSpaceDirectory(spaceId: string): void
  sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean
  updateSpaceState(spaceId: string, patch: Partial<KnowledgeSpaceState>): boolean
  syncNow(options?: { forceManifest?: boolean; skipCatalogRefresh?: boolean }): Promise<KnowledgeSnapshot>
  getPhysicalBytes(): number
  resolveSpaceId(spaceRef: string): string
  normalizeSafeRelPath(rawRelPath: string): string
  assertAccessibleSpaceId(spaceId: string): void
  applySubscriptionOverrides(list: readonly DesiredSpaceSummary[]): DesiredSpaceSummary[]
  readDesiredCatalogFromDisk(): { hash: string; spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string }
  readDesiredCatalog(): { spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string }
  readDesiredSpaces(): DesiredSpaceSummary[]
  toDesiredSpaceSummary(space: ServerSpaceSummaryResponse): DesiredSpaceSummary
  spaceLedgerPath(spaceId: string): string
  readLedgerSync(fresh?: boolean): LedgerDocument
  writeSpaceLedgerAtomic(spaceId: string, entry: LedgerSpaceEntry): Promise<void>
  deleteSpaceLedgerAtomic(spaceId: string): Promise<void>
  objectPath(sha256: string): string
  safeSpaceFilePath(slug: string, relPath: string): string
  ensureExplicitFolders(
    slug: string,
    folders: readonly string[],
  ): { failed: string[]; locked: string[]; firstError?: string }
  pruneUntrackedSpaceFiles(
    slug: string,
    expectedRelPaths: ReadonlySet<string>,
    expectedFolders?: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ locked: string[]; failed: string[]; removedFiles: number; firstError?: string }>
  getAttachmentSignatures(items: ReadonlyArray<KnowledgeAttachmentRef>): Map<string, string>
  getAttachmentSignature(item: KnowledgeAttachmentRef): string | undefined
  removeSpaceDirectory(slug: string): boolean
  probeHardlinkSupport(spaceRoot: string): Promise<void>
  readLocalSpaceFilePrefix(
    slug: string,
    relPath: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; totalSize: number } | undefined>
  readLocalSpaceFile(slug: string, relPath: string, maxBytes: number): Promise<Buffer | undefined>
  cleanupReviewCache(): void
  cleanupOnDemandCache(): void
  touchOnDemandCachePath(filePath: string): void
  pinOnDemandPath(filePath: string): void
  unpinOnDemandPath(filePath: string): void
  pruneOnDemandCache(incomingBytes: number): Promise<void>
  pruneReviewCache(incomingBytes: number): void
  removeOnDemandSpaceCache(spaceId: string): Promise<void>
  pruneRevokedOnDemandCaches(authorizedIds: ReadonlySet<string>): Promise<void>
  readCachedOnDemandSlice(filePath: string, offsetBytes: number, maxBytes: number, confinedRoot?: string): Promise<{ bytes: Buffer; totalSize: number } | undefined>
  readCachedOnDemandPrefix(filePath: string, maxBytes: number, confinedRoot?: string): Promise<Buffer | undefined>
  getOptionalSpaceManifest(
    space: KnowledgeSpaceState,
    signal: AbortSignal,
  ): Promise<CachedOptionalManifest>
  fetchManifest(spaceId: string, signal?: AbortSignal): Promise<ManifestResponse>
  cancelBody(res: Response): Promise<void>
  fetchWithAuth(path: string, init: RequestInit, signal?: AbortSignal, timeoutMs?: number): Promise<Response>
  validateServerSpaceList(rawSpaces: unknown[]): { ok: true; spaces: ServerSpaceSummaryResponse[] } | { ok: false; reason: string }
  refreshCatalogFromServer(
    signal?: AbortSignal,
    options?: { soft?: boolean },
  ): Promise<{ ok: boolean; authError?: number; invalidCatalog?: boolean; error?: string }>
  downloadBlobToObject(sha256: string, sizeBytes: number, signal: AbortSignal): Promise<string>
  runPool<T>(items: ReadonlyArray<T>, concurrency: number, fn: (item: T) => Promise<void>): Promise<void>
  fetchSpaceChangesOrManifest(
    spaceId: string,
    sinceRevision: number,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; kind: 'full'; manifest: ManifestResponse }
    | {
        ok: true
        kind: 'incremental'
        manifestRevision: number
        manifestHash: string
        documents: ManifestDocumentEntry[]
        deletedDocumentIds: string[]
        folders?: string[]
        deletedFolders?: string[]
      }
    | { ok: false; status: number; authError: boolean }
  >
  fetchBlobBytes(sha256: string, maxBytes: number, signal?: AbortSignal, meta?: PreviewErrorMeta): Promise<Buffer>
  setSubscription(spaceId: string, subscribed: boolean, signal?: AbortSignal): Promise<KnowledgeSnapshot>
  uploadFileStream(params: {
    spaceId: string
    relPath: string
    title?: string
    note?: string
    filePath: string
    asSubmission: boolean
    signal?: AbortSignal
  }): Promise<{ ok: boolean; id: string }>
  deleteDocument(
    spaceId: string,
    docId: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }>
  listSubmissions(spaceId?: string, signal?: AbortSignal): Promise<KnowledgeSubmissionView[]>
  reviewSubmission(submissionId: string, decision: 'approve' | 'reject', reviewNote?: string, signal?: AbortSignal): Promise<{ ok: boolean }>
  downloadSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload>
  withdrawSubmission(submissionId: string, signal?: AbortSignal): Promise<{ ok: boolean }>
  createFolder(spaceId: string, rawPath: string, signal?: AbortSignal): Promise<{ path: string; created: boolean }>
  renameFolder(
    spaceId: string,
    fromPrefix: string,
    toPrefix: string,
    targetSpaceId?: string,
    signal?: AbortSignal,
  ): Promise<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }>
  deleteFolder(spaceId: string, rawPath: string, recursive?: boolean, signal?: AbortSignal): Promise<{ path: string; deletedDocuments: number; deletedFolders: number }>
  moveDocument(
    spaceId: string,
    docId: string,
    nextRelPath: string,
    targetSpaceId?: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }>
  listSpaceMembers(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceMemberItem[]>
  listFolderPermissions(spaceId: string, signal?: AbortSignal): Promise<KnowledgeFolderPermissionItem[]>
  setFolderSharers(spaceId: string, pathPrefix: string, userIds: string[], signal?: AbortSignal): Promise<{ ok: boolean }>
  getOrgPicker(signal?: AbortSignal): Promise<KnowledgeOrgPickerData>
  createSpace(
    payload: CreateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }>
  updateSpace(
    spaceId: string,
    patch: UpdateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }>
  archiveSpace(spaceId: string, signal?: AbortSignal): Promise<{ ok: boolean; snapshot: KnowledgeSnapshot }>
  updateSpaceMembers(
    spaceId: string,
    members: KnowledgeSpaceMemberWriteItem[],
    signal?: AbortSignal,
  ): Promise<KnowledgeSpaceMemberItem[]>
  refreshSpacesFromDesiredCatalog(): { spaces: DesiredSpaceSummary[]; parseError?: string }
  refreshSpacesFromDesired(): DesiredSpaceSummary[]
  performSync(options?: { forceManifest?: boolean; skipCatalogRefresh?: boolean }): Promise<void>
  listEntries(spaceId: string, prefix?: string, limit?: number): KnowledgeEntryItem[]
  isDocumentSyncedLocally(spaceId: string, relPath: string): boolean
  searchFiles(query: string, limit?: number, spaceId?: string, pathPrefix?: string): KnowledgeEntryItem[]
  searchServer(
    query: string,
    options?: { spaceId?: string; pathPrefix?: string; limit?: number; signal?: AbortSignal },
  ): Promise<KnowledgeServerSearchHit[]>
  searchFilesFused(query: string, limit?: number, spaceId?: string, signal?: AbortSignal): Promise<KnowledgeEntryItem[]>
  readDocumentOnDemand(params: {
    spaceId: string
    relPath: string
    maxChars?: number
    offsetBytes?: number
    materializeOnly?: boolean
    signal?: AbortSignal
  }): Promise<KnowledgeOnDemandDocument>
  materializeDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeMaterializedFile>
  requestDocumentTicket(spaceId: string, rawRelPath: string, mode?: 'download' | 'preview', signal?: AbortSignal): Promise<KnowledgeAccessTicket | { unsupported: true }>
  requestSubmissionTicket(submissionId: string, mode?: 'download' | 'preview', signal?: AbortSignal): Promise<KnowledgeAccessTicket | { unsupported: true }>
  listSpaceDirectoryForTool(spaceRef: string, prefix?: string, limit?: number, signal?: AbortSignal): Promise<{ spaceId: string; slug: string; name: string; entries: KnowledgeEntryItem[]; truncated: boolean }>
  listSpaceTree(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceTree>
  listSpaceDocuments(spaceId: string, signal?: AbortSignal): Promise<KnowledgeDocumentItem[]>
  resolveDocumentSource(
    space: KnowledgeSpaceState,
    relPath: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ meta: { relPath: string; fileName: string; mimeType: string; sizeBytes: number; version?: number; sha256: string }; bytes: Buffer }>
  previewDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview>
  downloadDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload>
  previewSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview>
  stageSubmissionForOpen(submissionId: string, signal?: AbortSignal): Promise<KnowledgeStagedSubmissionFile>
}
