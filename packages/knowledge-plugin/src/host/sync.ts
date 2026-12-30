/**
 * Incremental knowledge base sync engine: watches `.desired-spaces.json`,
 * resolves credentials dynamically per request via `ctx.credentials`, downloads
 * via ranged chunks with SHA-256 verification into `.objects/`, writes read-only
 * space directories, self-heals drift, and isolates Windows file-lock errors.
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, open, opendir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import {
  isSafeDirectOpenExtension,
  normalizePosixPath,
  type CreateKnowledgeSpaceInput,
  type KnowledgeAttachmentRef,
  type KnowledgeCreationPolicy,
  type KnowledgeDocumentDownload,
  type KnowledgeDocumentItem,
  type KnowledgeDocumentPreview,
  type KnowledgeEntryItem,
  type KnowledgeFolderPermissionItem,
  type KnowledgeOrgPickerData,
  type KnowledgePluginConfig,
  type KnowledgeSnapshot,
  type KnowledgeSpaceMemberItem,
  type KnowledgeSpaceMemberWriteItem,
  type KnowledgeSpaceState,
  type KnowledgeSpaceTree,
  type KnowledgeSpaceType,
  type KnowledgeStagedSubmissionFile,
  type KnowledgeSubmissionView,
  type UpdateKnowledgeSpaceInput,
} from '../shared/types.ts'
import type { KnowledgeAttachmentsStore, SyncedSpaceAttachmentsAuthority } from './attachments.ts'

export const DESIRED_SPACES_FILENAME = '.desired-spaces.json'
export const LEDGER_FILENAME = '.ledger.json'
export const LEDGER_DIRNAME = '.ledger'
export const OBJECTS_DIRNAME = '.objects'
const REVIEW_CACHE_DIRNAME = '.review-cache'
const ON_DEMAND_CACHE_DIRNAME = '.on-demand'
const RANGE_CHUNK_BYTES = 8 * 1024 * 1024
const DOWNLOAD_CONCURRENCY = 3
const LOCK_RETRY_DELAYS_MS = [50, 150, 350]
const LOCKED_SPACE_RETRY_MS = 10_000
const LOCKED_SPACE_RETRY_MAX_MS = 300_000
const FETCH_DEFAULT_TIMEOUT_MS = 30_000
const FETCH_BLOB_TIMEOUT_MS = 120_000
const FETCH_UPLOAD_TIMEOUT_MS = 300_000
const CREDENTIAL_SETTLE_RETRY_MS = 250
const WATCHER_RESTART_MS = 2_000
const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024
const PREVIEW_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const PREVIEW_PDF_MAX_BYTES = 15 * 1024 * 1024
const DOWNLOAD_RPC_MAX_BYTES = 50 * 1024 * 1024
const MANIFEST_MAX_BYTES = 16 * 1024 * 1024
const JSON_META_MAX_BYTES = 2 * 1024 * 1024
const ERROR_BODY_MAX_BYTES = 64 * 1024
const MAX_PRUNE_DEPTH = 32
const MAX_PRUNE_ENTRIES = 100_000
const AUDIT_YIELD_EVERY = 200
const FULL_AUDIT_INTERVAL_MS = 10 * 60 * 1000
const CHANGES_PAGE_LIMIT = 1000
const MAX_REPORTED_LOCKED_FILES = 50
const MAX_REVIEW_CACHE_FILES = 16
const MAX_REVIEW_CACHE_BYTES = 128 * 1024 * 1024
const MAX_ON_DEMAND_CACHE_FILES = 32
const MAX_ON_DEMAND_CACHE_BYTES = 128 * 1024 * 1024
const ON_DEMAND_MANIFEST_CACHE_TTL_MS = 30_000
const SAFE_SPACE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/

async function readTextCapped(res: Response, maxBytes: number, label: string): Promise<string> {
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

async function readJsonCapped<T>(res: Response, maxBytes: number, label: string): Promise<T> {
  const text = await readTextCapped(res, maxBytes, label)
  return JSON.parse(text) as T
}

async function readBinaryCapped(res: Response, maxBytes: number): Promise<Buffer> {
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

async function extractErrorMessage(res: Response, fallback: string): Promise<string> {
  const text = await readTextCapped(res, ERROR_BODY_MAX_BYTES, fallback).catch(() => '')
  if (text !== '') {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown }
      if (typeof parsed.error === 'string' && parsed.error !== '') return parsed.error
      if (typeof parsed.message === 'string' && parsed.message !== '') return parsed.message
    } catch {
      return `${fallback} (${res.status}): ${text}`
    }
  }
  return `${fallback} (${res.status})`
}

function decodeHeaderValue(raw: string | null): string | undefined {
  if (raw === null || raw === '') return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function normalizeFolderList(raw: unknown): string[] {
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
const PREVIEW_IMAGE_MIMES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}
const PREVIEW_TEXT_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.cfg',
  '.html', '.htm', '.svg', '.xml', '.xhtml', '.mhtml',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql',
])
const SHA256_RE = /^[0-9a-f]{64}$/
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])

function isValidSha256(value: string): boolean {
  return SHA256_RE.test(value)
}

function isValidSlug(value: string): boolean {
  return SLUG_RE.test(value) && !RESERVED_SLUGS.has(value)
}

function isSafeSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

interface PreviewErrorMeta {
  mimeType?: string
  sizeBytes?: number
  version?: number
}

function createTooLargeError(meta?: PreviewErrorMeta): Error & { meta?: PreviewErrorMeta } {
  const err = new Error('kb_file_too_large') as Error & { meta?: PreviewErrorMeta }
  if (meta !== undefined) err.meta = meta
  return err
}

function matchesPdfMagic(bytes: Buffer): boolean {
  return bytes.byteLength >= 5 && bytes.subarray(0, 5).toString('ascii') === '%PDF-'
}

function matchesImageMagic(ext: string, bytes: Buffer): boolean {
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

function isInsideDir(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const normCandidate = process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate)
  const rel = relative(normRoot, normCandidate)
  if (rel === '' || isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + sep)
}

function makeTreeWritable(target: string): void {
  let info
  try { info = lstatSync(target) } catch { return }
  if (info.isSymbolicLink()) return
  if (info.isDirectory()) {
    try { chmodSync(target, 0o755) } catch { /* ignore */ }
    let entries: string[] = []
    try { entries = readdirSync(target) } catch { return }
    for (const name of entries) {
      makeTreeWritable(join(target, name))
    }
    return
  }
  // On POSIX, unlinking only needs parent directory write permission; chmod on a hardlink strips 0o444 from `.objects/`.
  if (process.platform === 'win32') {
    try { chmodSync(target, 0o644) } catch { /* ignore */ }
  }
}

function parseContentRange(header: string | null): { start: number; end: number; total: number } | undefined {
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
}

interface DesiredSpacesFile {
  version?: number
  spaces: DesiredSpaceSummary[]
  creationPolicy?: KnowledgeCreationPolicy
}

interface ServerSpaceSummaryResponse {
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
}

interface LedgerFileEntry {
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

interface LedgerSpaceEntry {
  id: string
  slug: string
  manifestRevision: number
  manifestHash: string
  files: Record<string, LedgerFileEntry>
  folders?: string[]
  pendingDeletes?: string[]
  rootMtimeMs?: number
}

interface LedgerDocument {
  version: 1
  spaces: Record<string, LedgerSpaceEntry>
}

interface ManifestDocumentEntry {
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

interface ManifestResponse {
  spaceId: string
  slug: string
  manifestRevision: number
  manifestHash: string
  folders?: string[]
  documents: ManifestDocumentEntry[]
}

interface ChangesPageResponse {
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

const BINARY_EXTS = new Set([
  '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.avif', '.heic',
  '.zip', '.gz', '.tgz', '.tar', '.bz2', '.xz', '.7z', '.rar',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.epub',
  '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.mp4', '.webm', '.mov', '.avi', '.mkv',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.pyc', '.class', '.jar',
  '.ttf', '.otf', '.woff', '.woff2', '.sqlite', '.db',
])

function isBinaryMimeType(rawMime: string): boolean {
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

function isBinaryDocument(sample: Buffer, mimeType: string, relPath: string): boolean {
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'aborted')
}

function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted')
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

interface OnDemandFetchResult {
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

interface CachedOptionalManifest {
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
}

function yieldEventLoop(): Promise<void> {
  return new Promise(resolveFn => setImmediate(resolveFn))
}

function isLockError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolveFn => setTimeout(resolveFn, ms))
}

function isReplayableBody(body: RequestInit['body']): boolean {
  return body === undefined || body === null || typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof Blob
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt <= LOCK_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await rename(src, dest)
      return
    } catch (error) {
      const delay = LOCK_RETRY_DELAYS_MS[attempt]
      if (!isLockError(error) || delay === undefined) throw error
      if (process.platform === 'win32' && existsSync(dest)) {
        try { chmodSync(dest, 0o644) } catch { /* ignore */ }
      }
      await sleep(delay)
    }
  }
}

async function makeReadOnly(path: string): Promise<void> {
  await chmod(path, 0o444).catch(() => undefined)
}

async function makeWritableAndRemove(path: string): Promise<void> {
  if (process.platform === 'win32') {
    await chmod(path, 0o644).catch(() => undefined)
  }
  await rm(path, { force: true })
}

async function removeSymlinkOrJunction(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'ENOENT') return
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'EACCES' || code === 'ERR_FS_EISDIR')) {
      try {
        await rmdir(path)
      } catch (rmdirErr) {
        if ((rmdirErr as { code?: unknown } | null)?.code === 'ENOENT') return
        throw rmdirErr
      }
      return
    }
    throw error
  }
}

function ensureSafeParentDirectories(root: string, target: string, createMissing: boolean): void {
  const normalizedRoot = resolve(root)
  const parent = dirname(resolve(target))
  const rel = relative(normalizedRoot, parent)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    throw new Error('path escapes knowledge space')
  }

  let rootInfo
  try {
    rootInfo = lstatSync(normalizedRoot)
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
    if (!createMissing) return
    mkdirSync(normalizedRoot, { recursive: true })
    rootInfo = lstatSync(normalizedRoot)
  }
  if (rootInfo.isSymbolicLink()) throw new Error('knowledge space directory must not be a symbolic link')
  if (!rootInfo.isDirectory()) throw new Error('knowledge space path is not a directory')

  let current = normalizedRoot
  const segments = rel === '' ? [] : rel.split(sep).filter(Boolean)
  for (const segment of segments) {
    current = join(current, segment)
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error
      if (!createMissing) break
      mkdirSync(current)
      info = lstatSync(current)
    }
    if (info.isSymbolicLink()) throw new Error('knowledge space parent directory must not be a symbolic link')
    if (!info.isDirectory()) throw new Error('knowledge space parent path is not a directory')
  }
}

function computePhysicalBytes(spaces: Iterable<LedgerSpaceEntry>): number {
  const uniqueObjects = new Map<string, number>()
  let extraCopyBytes = 0
  for (const space of spaces) {
    for (const file of Object.values(space.files)) {
      if (!uniqueObjects.has(file.sha256)) {
        uniqueObjects.set(file.sha256, file.sizeBytes)
      }
      if (file.linkMode === 'copy') {
        extraCopyBytes += file.sizeBytes
      }
    }
  }
  let total = extraCopyBytes
  for (const bytes of uniqueObjects.values()) total += bytes
  return total
}

const HARDLINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'ENOSYS', 'EACCES', 'EINVAL', 'EROFS'])

async function materializeFromObject(objectPath: string, destPath: string, spaceRoot: string): Promise<'hardlink' | 'copy'> {
  ensureSafeParentDirectories(spaceRoot, destPath, true)
  const existing = await lstat(destPath).catch(() => undefined)
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      await removeSymlinkOrJunction(destPath)
    } else if (existing.isDirectory()) {
      if (!isInsideDir(spaceRoot, destPath)) {
        throw new Error('destination path is a directory')
      }
      const handle = await opendir(destPath)
      let hasEntries = false
      try {
        hasEntries = (await handle.read()) !== null
      } finally {
        await handle.close().catch(() => undefined)
      }
      if (hasEntries) {
        throw new Error('destination path is a directory')
      }
      await rmdir(destPath)
    } else if (process.platform === 'win32') {
      // Windows requires clearing the read-only attribute before replacing a file; restore CAS read-only in finally.
      await chmod(destPath, 0o644).catch(() => undefined)
    }
  }
  const tmp = destPath + '.kb-' + randomBytes(6).toString('hex') + '.tmp'
  let linkMode: 'hardlink' | 'copy' = 'hardlink'
  try {
    try {
      await link(objectPath, tmp)
    } catch (linkErr) {
      const code = (linkErr as { code?: unknown } | null)?.code
      if (typeof code !== 'string' || !HARDLINK_FALLBACK_CODES.has(code)) {
        throw linkErr
      }
      linkMode = 'copy'
      try {
        await copyFile(objectPath, tmp, constants.COPYFILE_FICLONE)
      } catch (_cowErr) {
        // CoW clone unsupported on this filesystem; fall back to standard file copy.
        await copyFile(objectPath, tmp)
      }
    }
    try {
      await renameWithRetry(tmp, destPath)
    } catch (error) {
      await makeWritableAndRemove(tmp).catch(() => undefined)
      throw error
    }
    await makeReadOnly(destPath)
    return linkMode
  } finally {
    if (process.platform === 'win32') {
      await makeReadOnly(objectPath)
    }
  }
}

async function sha256File(path: string): Promise<string> {
  const fh = await open(path, 'r')
  try {
    const hash = createHash('sha256')
    const stream = fh.createReadStream()
    for await (const chunk of stream) {
      hash.update(chunk as Buffer)
    }
    return hash.digest('hex')
  } finally {
    await fh.close().catch(() => undefined)
  }
}

export class KnowledgeSyncEngine {
  private readonly knowledgeDir: string
  private readonly desiredFile: string
  private readonly ledgerFile: string
  private readonly ledgerDir: string
  private readonly objectsDir: string
  private readonly reviewCacheDir: string
  private readonly onDemandCacheDir: string
  private readonly serverUrl: string
  private readonly credentialName: string
  private readonly maxFileBytes: number
  private readonly maxLocalBytes: number
  private watcher: FSWatcher | undefined
  private watcherRestartTimer: ReturnType<typeof setTimeout> | undefined
  private spaceWatchers = new Map<string, FSWatcher>()
  private spaceDirtyGen = new Map<string, number>()
  private spaceCleanGen = new Map<string, number>()
  private spaceLastFullAuditAt = new Map<string, number>()
  private hardlinkUnsupportedOnVolume = false
  private hardlinkProbed = false
  private optionalSpaceManifestHashes = new Map<string, string>()
  private onDemandManifestCache = new Map<string, CachedOptionalManifest>()
  private inFlightOptionalManifests = new Map<string, Promise<CachedOptionalManifest>>()
  private lockedRetryTimer: ReturnType<typeof setTimeout> | undefined
  private lockedRetryAttempt = 0
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private activeAbort: AbortController | undefined
  private disposeAbort = new AbortController()
  private syncChain: Promise<void> = Promise.resolve()
  private pendingSyncPromise: Promise<void> | undefined
  private pendingForceManifest = false
  private syncRunning = false
  private ledgerChain: Promise<void> = Promise.resolve()
  private ledgerLoaded = false
  private ledgerSpaces = new Map<string, LedgerSpaceEntry>()
  private inFlightDownloads = new Map<string, Promise<string>>()
  private inFlightOnDemand = new Set<Promise<unknown>>()
  private inFlightOnDemandByKey = new Map<string, Promise<OnDemandFetchResult>>()
  private onDemandWriteChain: Promise<void> = Promise.resolve()
  private credentialWaiters = new Set<() => void>()
  private listeners = new Set<(snapshot: KnowledgeSnapshot) => void>()
  private subscriptionOverrides = new Map<string, boolean>()
  private serverCatalogOverlay: {
    baseDesiredHash: string
    spaces: DesiredSpaceSummary[]
    creationPolicy?: KnowledgeCreationPolicy
  } | undefined
  private snapshot: KnowledgeSnapshot
  private started = false
  private disposed = false

  constructor(
    private readonly config: Required<Pick<KnowledgePluginConfig, 'serverUrl' | 'credential' | 'knowledgeDir' | 'desiredFile'>> & KnowledgePluginConfig,
    private readonly resolveToken: (refName: string) => Promise<string | undefined>,
    private readonly attachments: KnowledgeAttachmentsStore,
  ) {
    this.knowledgeDir = resolve(config.knowledgeDir)
    this.desiredFile = resolve(config.desiredFile)
    this.ledgerFile = join(this.knowledgeDir, LEDGER_FILENAME)
    this.ledgerDir = join(this.knowledgeDir, LEDGER_DIRNAME)
    this.objectsDir = join(this.knowledgeDir, OBJECTS_DIRNAME)
    this.reviewCacheDir = join(this.knowledgeDir, REVIEW_CACHE_DIRNAME)
    this.onDemandCacheDir = join(this.knowledgeDir, ON_DEMAND_CACHE_DIRNAME)
    this.serverUrl = config.serverUrl.replace(/\/+$/, '')
    this.credentialName = config.credential
    this.maxFileBytes = config.maxFileBytes ?? 50 * 1024 * 1024
    this.maxLocalBytes = config.maxLocalBytes ?? 10 * 1024 * 1024 * 1024
    this.snapshot = {
      enabled: true,
      knowledgeDir: this.knowledgeDir,
      syncing: false,
      spaces: [],
      updatedAt: Date.now(),
    }
  }

  getSnapshot(): KnowledgeSnapshot {
    return this.snapshot
  }

  subscribe(listener: (snapshot: KnowledgeSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(): void {
    this.snapshot = { ...this.snapshot, updatedAt: Date.now() }
    for (const listener of this.listeners) {
      try { listener(this.snapshot) } catch { /* isolate observer errors */ }
    }
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    mkdirSync(this.objectsDir, { recursive: true })
    this.cleanupReviewCache()
    this.cleanupOnDemandCache()
    this.refreshSpacesFromDesired()
    this.startWatching()
    if (this.config.onDemandOnly !== true) {
      void this.syncNow()
    }
  }

  dispose(): void {
    this.disposed = true
    this.started = false
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    if (this.watcherRestartTimer !== undefined) {
      clearTimeout(this.watcherRestartTimer)
      this.watcherRestartTimer = undefined
    }
    if (this.lockedRetryTimer !== undefined) {
      clearTimeout(this.lockedRetryTimer)
      this.lockedRetryTimer = undefined
    }
    this.activeAbort?.abort()
    this.activeAbort = undefined
    this.disposeAbort.abort()
    for (const wake of [...this.credentialWaiters]) wake()
    this.credentialWaiters.clear()
    this.watcher?.close()
    this.watcher = undefined
    for (const spaceWatcher of this.spaceWatchers.values()) {
      try { spaceWatcher.close() } catch (_closeErr) { /* ignore watcher close errors during dispose */ }
    }
    this.spaceWatchers.clear()
    this.spaceDirtyGen.clear()
    this.spaceCleanGen.clear()
    this.spaceLastFullAuditAt.clear()
    this.optionalSpaceManifestHashes.clear()
    this.onDemandManifestCache.clear()
    this.inFlightOptionalManifests.clear()
    this.inFlightOnDemandByKey.clear()
    this.inFlightDownloads.clear()
    this.listeners.clear()
    this.cleanupReviewCache()
    if (this.inFlightOnDemand.size === 0) {
      this.cleanupOnDemandCache()
    } else {
      void Promise.allSettled([...this.inFlightOnDemand]).finally(() => {
        this.cleanupOnDemandCache()
      })
    }
  }

  async close(): Promise<void> {
    this.dispose()
    await Promise.allSettled([this.syncChain, this.ledgerChain, this.onDemandWriteChain, ...this.inFlightOnDemand])
    this.cleanupReviewCache()
    this.cleanupOnDemandCache()
  }

  private cleanupReviewCache(): void {
    try {
      rmSync(this.reviewCacheDir, { recursive: true, force: true })
    } catch (_err) {
      // Best-effort cleanup of temporary review preview files on start/dispose.
    }
  }

  private cleanupOnDemandCache(): void {
    if (!existsSync(this.onDemandCacheDir)) return
    makeTreeWritable(this.onDemandCacheDir)
    try {
      rmSync(this.onDemandCacheDir, { recursive: true, force: true })
    } catch (_err) {
      // Best-effort cleanup of on-demand read cache on start/dispose.
    }
  }

  private async pruneOnDemandCache(incomingBytes: number): Promise<void> {
    if (!existsSync(this.onDemandCacheDir)) return
    const items: Array<{ fullPath: string; size: number; mtimeMs: number }> = []
    let totalBytes = incomingBytes
    const collect = async (dir: string): Promise<void> => {
      let handle
      try {
        handle = await opendir(dir)
      } catch (_openErr) {
        // Directory disappeared concurrently while pruning on-demand cache.
        return
      }
      for await (const entry of handle) {
        if (entry.name.endsWith('.tmp')) continue
        const fullPath = join(dir, entry.name)
        const info = await lstat(fullPath).catch(() => undefined)
        if (info === undefined || info.isSymbolicLink()) continue
        if (info.isDirectory()) {
          await collect(fullPath)
        } else if (info.isFile()) {
          items.push({ fullPath, size: info.size, mtimeMs: info.mtimeMs })
          totalBytes += info.size
        }
      }
    }
    await collect(this.onDemandCacheDir)
    items.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let remaining = items.length
    for (const item of items) {
      if (remaining < MAX_ON_DEMAND_CACHE_FILES && totalBytes <= MAX_ON_DEMAND_CACHE_BYTES) break
      try {
        await makeWritableAndRemove(item.fullPath)
      } catch (_rmErr) {
        // Skip locked cache files currently open in another process.
        continue
      }
      remaining -= 1
      totalBytes -= item.size
    }
  }

  private pruneReviewCache(incomingBytes: number): void {
    if (!existsSync(this.reviewCacheDir)) return
    let names: string[]
    try {
      names = readdirSync(this.reviewCacheDir)
    } catch (_err) {
      // Ignore transient directory read errors when pruning optional preview cache.
      return
    }
    const items: Array<{ fullPath: string; size: number; mtimeMs: number }> = []
    let totalBytes = incomingBytes
    for (const name of names) {
      const fullPath = join(this.reviewCacheDir, name)
      let info
      try {
        info = lstatSync(fullPath)
      } catch (_statErr) {
        // Entry disappeared concurrently during cache scan.
        continue
      }
      if (!info.isFile()) continue
      items.push({ fullPath, size: info.size, mtimeMs: info.mtimeMs })
      totalBytes += info.size
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let remaining = items.length
    for (const item of items) {
      if (remaining < MAX_REVIEW_CACHE_FILES && totalBytes <= MAX_REVIEW_CACHE_BYTES) break
      try {
        rmSync(item.fullPath, { force: true })
      } catch (_unlinkErr) {
        // Skip locked preview files currently open in an external viewer.
        continue
      }
      remaining -= 1
      totalBytes -= item.size
    }
  }

  onCredentialUpdated(refName: string): void {
    if (refName !== this.credentialName) return
    if (this.credentialWaiters.size > 0) {
      // Wake in-flight 401/empty-token settle waiters directly instead of aborting the active sync.
      this.snapshot = { ...this.snapshot, authError: undefined }
      this.emit()
      for (const wake of [...this.credentialWaiters]) wake()
      return
    }
    this.activeAbort?.abort()
    this.activeAbort = undefined
    this.snapshot = { ...this.snapshot, authError: undefined }
    this.emit()
    if (this.config.onDemandOnly !== true) {
      this.scheduleSync(50)
    }
  }

  private waitForCredentialSettle(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    return new Promise<void>((resolveFn, rejectFn) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        this.credentialWaiters.delete(wake)
        signal?.removeEventListener('abort', onAbort)
      }
      const wake = (): void => {
        cleanup()
        resolveFn()
      }
      const onAbort = (): void => {
        cleanup()
        rejectFn(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
      }
      const timer = setTimeout(wake, ms)
      timer.unref?.()
      this.credentialWaiters.add(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private startWatching(): void {
    if (this.disposed) return
    const dir = dirname(this.desiredFile)
    mkdirSync(dir, { recursive: true })
    const installWatcher = (): void => {
      this.watcher?.close()
      const watcher = watch(dir, (_eventType, filename) => {
        if (filename !== null && filename !== this.desiredFile.split(/[/\\]/).pop()) return
        if (this.config.onDemandOnly === true) {
          this.refreshSpacesFromDesired()
          return
        }
        this.scheduleSync(120)
      })
      watcher.on('error', () => {
        try { watcher.close() } catch { /* ignore */ }
        if (this.watcher === watcher) this.watcher = undefined
        if (!this.disposed && this.watcherRestartTimer === undefined) {
          this.watcherRestartTimer = setTimeout(() => {
            this.watcherRestartTimer = undefined
            this.startWatching()
          }, WATCHER_RESTART_MS)
          this.watcherRestartTimer.unref?.()
        }
      })
      watcher.unref?.()
      this.watcher = watcher
    }
    try {
      installWatcher()
    } catch (_watcherUnsupported) {
      // Directory watcher unsupported on some virtual filesystems; syncNow still works.
    }
  }

  private scheduleLockedRetry(): void {
    if (this.disposed || this.lockedRetryTimer !== undefined) return
    const delay = Math.min(LOCKED_SPACE_RETRY_MAX_MS, LOCKED_SPACE_RETRY_MS * (2 ** Math.min(this.lockedRetryAttempt, 5)))
    this.lockedRetryAttempt = Math.min(this.lockedRetryAttempt + 1, 5)
    this.lockedRetryTimer = setTimeout(() => {
      this.lockedRetryTimer = undefined
      void this.syncNow({ forceManifest: false })
    }, delay)
    this.lockedRetryTimer.unref?.()
  }

  private resetLockedRetry(): void {
    this.lockedRetryAttempt = 0
    if (this.lockedRetryTimer !== undefined) {
      clearTimeout(this.lockedRetryTimer)
      this.lockedRetryTimer = undefined
    }
  }

  private scheduleSync(delayMs: number): void {
    if (this.disposed) return
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      void this.syncNow()
    }, delayMs)
    this.debounceTimer.unref?.()
  }

  private applySubscriptionOverrides(list: readonly DesiredSpaceSummary[]): DesiredSpaceSummary[] {
    return list.map((space) => {
      const override = this.subscriptionOverrides.get(space.id)
      if (override === undefined) return space
      if (space.subscribed === override) {
        this.subscriptionOverrides.delete(space.id)
        return space
      }
      return { ...space, subscribed: override }
    })
  }

  private readDesiredCatalogFromDisk(): { hash: string; spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string } {
    let raw: string
    try {
      raw = readFileSync(this.desiredFile, 'utf8')
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'ENOENT') return { hash: 'missing', spaces: [] }
      return { hash: 'error', spaces: [], parseError: error instanceof Error ? error.message : String(error) }
    }
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex')
    try {
      const parsed = JSON.parse(raw) as DesiredSpacesFile | DesiredSpaceSummary[]
      const list = Array.isArray(parsed) ? parsed : parsed.spaces
      const creationPolicy = !Array.isArray(parsed) && parsed !== null && typeof parsed === 'object'
        ? parsed.creationPolicy
        : undefined
      if (!Array.isArray(list)) return { hash, spaces: [], parseError: 'invalid desired-spaces structure', ...(creationPolicy !== undefined ? { creationPolicy } : {}) }
      return {
        hash,
        spaces: list,
        ...(creationPolicy !== undefined ? { creationPolicy } : {}),
      }
    } catch (error) {
      return { hash, spaces: [], parseError: error instanceof Error ? error.message : String(error) }
    }
  }

  private readDesiredCatalog(): { spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string } {
    const disk = this.readDesiredCatalogFromDisk()
    if (this.serverCatalogOverlay !== undefined) {
      if (this.serverCatalogOverlay.baseDesiredHash === disk.hash) {
        return {
          spaces: this.applySubscriptionOverrides(this.serverCatalogOverlay.spaces),
          ...(this.serverCatalogOverlay.creationPolicy !== undefined ? { creationPolicy: this.serverCatalogOverlay.creationPolicy } : {}),
        }
      }
      this.serverCatalogOverlay = undefined
    }
    return {
      spaces: this.applySubscriptionOverrides(disk.spaces),
      ...(disk.creationPolicy !== undefined ? { creationPolicy: disk.creationPolicy } : {}),
      ...(disk.parseError !== undefined ? { parseError: disk.parseError } : {}),
    }
  }

  private readDesiredSpaces(): DesiredSpaceSummary[] {
    return this.readDesiredCatalog().spaces
  }

  private toDesiredSpaceSummary(space: ServerSpaceSummaryResponse): DesiredSpaceSummary {
    return {
      id: space.id,
      slug: space.slug,
      name: space.name,
      ...(space.description !== undefined && space.description !== '' ? { description: space.description } : {}),
      ...(space.spaceType !== undefined ? { spaceType: space.spaceType } : {}),
      ...(space.isManager === true ? { isManager: true } : {}),
      permission: space.permission,
      syncPolicy: space.effectiveSyncMode ?? space.syncPolicy,
      subscribed: space.subscribed,
      ...(space.allowContributions !== undefined ? { allowContributions: space.allowContributions } : {}),
      ...(space.manifestRevision !== undefined ? { manifestRevision: space.manifestRevision } : {}),
      ...(space.manifestHash !== undefined ? { manifestHash: space.manifestHash } : {}),
      ...(space.maintainPrefixes !== undefined && space.maintainPrefixes.some(p => p !== '')
        ? { maintainPrefixes: space.maintainPrefixes.filter(p => p !== '') }
        : {}),
    }
  }

  private validateServerSpaceList(rawSpaces: unknown[]): { ok: true; spaces: ServerSpaceSummaryResponse[] } | { ok: false; reason: string } {
    const validated: ServerSpaceSummaryResponse[] = []
    const seenIds = new Set<string>()
    const seenSlugs = new Set<string>()
    for (let i = 0; i < rawSpaces.length; i += 1) {
      const item = rawSpaces[i]
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, reason: `invalid space entry at index ${String(i)}` }
      }
      const rec = item as Record<string, unknown>
      const id = rec['id']
      const slug = rec['slug']
      const name = rec['name']
      const permission = rec['permission']
      const effectiveSync = rec['effectiveSyncMode'] ?? rec['syncPolicy']
      const subscribed = rec['subscribed']
      if (typeof id !== 'string' || !SAFE_SPACE_ID_RE.test(id)) {
        return { ok: false, reason: `invalid space id at index ${String(i)}` }
      }
      if (typeof slug !== 'string' || !isValidSlug(slug)) {
        return { ok: false, reason: `invalid space slug for ${id}` }
      }
      if (typeof name !== 'string' || name.trim() === '') {
        return { ok: false, reason: `invalid space name for ${id}` }
      }
      if (permission !== 'read' && permission !== 'maintain') {
        return { ok: false, reason: `invalid space permission for ${id}` }
      }
      if (effectiveSync !== 'auto' && effectiveSync !== 'optional') {
        return { ok: false, reason: `invalid syncPolicy for ${id}` }
      }
      if (typeof subscribed !== 'boolean') {
        return { ok: false, reason: `invalid subscribed flag for ${id}` }
      }
      if (seenIds.has(id)) {
        return { ok: false, reason: `duplicate space id ${id}` }
      }
      if (seenSlugs.has(slug)) {
        return { ok: false, reason: `duplicate space slug ${slug}` }
      }
      seenIds.add(id)
      seenSlugs.add(slug)
      validated.push(item as ServerSpaceSummaryResponse)
    }
    return { ok: true, spaces: validated }
  }

  private async refreshCatalogFromServer(
    signal?: AbortSignal,
    options?: { soft?: boolean },
  ): Promise<{ ok: boolean; authError?: number; invalidCatalog?: boolean; error?: string }> {
    let res: Response
    try {
      res = await this.fetchWithAuth('/v1/knowledge/spaces', { method: 'GET' }, signal)
    } catch (error) {
      if (options?.soft === true) {
        const status = (error as { status?: number }).status
        if (status === 401 || status === 403) return { ok: false, authError: status }
        return { ok: false }
      }
      throw error
    }
    if (!res.ok) {
      await this.cancelBody(res)
      if (res.status === 401 || res.status === 403) {
        if (options?.soft === true) return { ok: false, authError: res.status }
        const err = new Error(`refresh spaces failed (${res.status})`) as Error & { status?: number }
        err.status = res.status
        throw err
      }
      if (options?.soft === true) return { ok: false }
      throw new Error(`refresh spaces failed (${res.status})`)
    }
    let data: { spaces?: unknown; creationPolicy?: KnowledgeCreationPolicy }
    try {
      data = await readJsonCapped<{ spaces?: unknown; creationPolicy?: KnowledgeCreationPolicy }>(
        res,
        MANIFEST_MAX_BYTES,
        'knowledge spaces',
      )
    } catch (error) {
      if (options?.soft === true) return { ok: false, invalidCatalog: true, error: error instanceof Error ? error.message : String(error) }
      throw error
    }
    if (data === null || typeof data !== 'object' || !Array.isArray(data.spaces)) {
      if (options?.soft === true) return { ok: false, invalidCatalog: true, error: 'invalid knowledge spaces payload' }
      throw new Error('invalid knowledge spaces payload')
    }
    const checkedSpaces = this.validateServerSpaceList(data.spaces)
    if (!checkedSpaces.ok) {
      if (options?.soft === true) {
        return { ok: false, invalidCatalog: true, error: checkedSpaces.reason }
      }
      throw new Error(`invalid knowledge spaces payload: ${checkedSpaces.reason}`)
    }
    if (this.disposed || signal?.aborted === true) return { ok: false }
    const disk = this.readDesiredCatalogFromDisk()
    const mapped = checkedSpaces.spaces.map(space => this.toDesiredSpaceSummary(space))
    for (const space of mapped) {
      if (this.subscriptionOverrides.get(space.id) === space.subscribed) {
        this.subscriptionOverrides.delete(space.id)
      }
    }
    this.serverCatalogOverlay = {
      baseDesiredHash: disk.hash,
      spaces: mapped,
      ...(data.creationPolicy !== undefined
        ? { creationPolicy: data.creationPolicy }
        : disk.creationPolicy !== undefined
          ? { creationPolicy: disk.creationPolicy }
          : {}),
    }
    this.refreshSpacesFromDesired()
    return { ok: true }
  }

  private spaceLedgerPath(spaceId: string): string {
    if (!SAFE_SPACE_ID_RE.test(spaceId)) {
      throw new Error('invalid knowledge space id for ledger')
    }
    return join(this.ledgerDir, `${spaceId}.json`)
  }

  private bumpSpaceDirtyGen(spaceId: string): void {
    this.spaceDirtyGen.set(spaceId, (this.spaceDirtyGen.get(spaceId) ?? 0) + 1)
  }

  private watchSpaceDirectory(spaceId: string, slug: string): void {
    if (this.disposed || this.spaceWatchers.has(spaceId) || !isValidSlug(slug)) return
    if (process.platform !== 'darwin' && process.platform !== 'win32') return
    const spaceRoot = resolve(this.knowledgeDir, slug)
    if (!existsSync(spaceRoot)) return
    let watcher: FSWatcher
    try {
      watcher = watch(spaceRoot, { recursive: true }, () => {
        this.bumpSpaceDirtyGen(spaceId)
      })
    } catch (_watchErr) {
      // Recursive fs.watch unavailable on this filesystem; fall back to full async audit.
      return
    }
    watcher.on('error', () => {
      try { watcher.close() } catch (_closeErr) { /* ignore watcher close errors on error recovery */ }
      if (this.spaceWatchers.get(spaceId) === watcher) {
        this.spaceWatchers.delete(spaceId)
        this.bumpSpaceDirtyGen(spaceId)
      }
    })
    watcher.unref?.()
    this.spaceWatchers.set(spaceId, watcher)
  }

  private unwatchSpaceDirectory(spaceId: string): void {
    const existing = this.spaceWatchers.get(spaceId)
    if (existing !== undefined) {
      try { existing.close() } catch (_closeErr) { /* ignore watcher close errors when removing space */ }
      this.spaceWatchers.delete(spaceId)
    }
    this.spaceDirtyGen.delete(spaceId)
    this.spaceCleanGen.delete(spaceId)
    this.spaceLastFullAuditAt.delete(spaceId)
  }

  private readLedgerSync(fresh = false): LedgerDocument {
    if (!fresh && this.ledgerLoaded) {
      const spaces: Record<string, LedgerSpaceEntry> = {}
      for (const [id, entry] of this.ledgerSpaces.entries()) spaces[id] = entry
      return { version: 1, spaces }
    }
    const loaded = new Map<string, LedgerSpaceEntry>()
    if (existsSync(this.ledgerDir)) {
      let names: string[] = []
      try {
        names = readdirSync(this.ledgerDir)
      } catch (_readDirErr) {
        // Ignore unreadable ledger directory; treat as empty ledger.
        names = []
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const filePath = join(this.ledgerDir, name)
        let parsed: Partial<LedgerSpaceEntry> | undefined
        try {
          parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LedgerSpaceEntry>
        } catch (_parseErr) {
          // Ignore corrupt individual space ledger file so that space heals via full sync.
          continue
        }
        if (
          typeof parsed.id === 'string'
          && SAFE_SPACE_ID_RE.test(parsed.id)
          && name === `${parsed.id}.json`
          && typeof parsed.slug === 'string'
          && parsed.files !== null
          && typeof parsed.files === 'object'
          && !Array.isArray(parsed.files)
        ) {
          loaded.set(parsed.id, {
            id: parsed.id,
            slug: parsed.slug,
            manifestRevision: Number(parsed.manifestRevision ?? 0),
            manifestHash: typeof parsed.manifestHash === 'string' ? parsed.manifestHash : '',
            files: parsed.files as Record<string, LedgerFileEntry>,
            ...(Array.isArray(parsed.folders) ? { folders: parsed.folders } : {}),
            ...(Array.isArray(parsed.pendingDeletes) ? { pendingDeletes: parsed.pendingDeletes } : {}),
            ...(typeof parsed.rootMtimeMs === 'number' ? { rootMtimeMs: parsed.rootMtimeMs } : {}),
          })
        }
      }
    }
    // Idempotently migrate legacy single `.ledger.json` into per-space `.ledger/<spaceId>.json`.
    if (existsSync(this.ledgerFile)) {
      let parsedLegacy: Partial<LedgerDocument> | undefined
      let legacyCorrupt = false
      try {
        parsedLegacy = JSON.parse(readFileSync(this.ledgerFile, 'utf8')) as Partial<LedgerDocument>
      } catch (_legacyErr) {
        // Corrupt legacy `.ledger.json` is retired so active spaces resync cleanly.
        legacyCorrupt = true
      }
      if (!legacyCorrupt && parsedLegacy?.version === 1 && parsedLegacy.spaces !== null && typeof parsedLegacy.spaces === 'object' && !Array.isArray(parsedLegacy.spaces)) {
        mkdirSync(this.ledgerDir, { recursive: true })
        for (const [spaceId, rawEntry] of Object.entries(parsedLegacy.spaces)) {
          if (!SAFE_SPACE_ID_RE.test(spaceId) || loaded.has(spaceId)) continue
          if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
          const entry = rawEntry as Partial<LedgerSpaceEntry>
          if (typeof entry.id !== 'string' || entry.id !== spaceId || typeof entry.slug !== 'string' || entry.files === null || typeof entry.files !== 'object' || Array.isArray(entry.files)) {
            continue
          }
          const normalizedEntry: LedgerSpaceEntry = {
            id: entry.id,
            slug: entry.slug,
            manifestRevision: Number(entry.manifestRevision ?? 0),
            manifestHash: typeof entry.manifestHash === 'string' ? entry.manifestHash : '',
            files: entry.files as Record<string, LedgerFileEntry>,
            ...(Array.isArray(entry.folders) ? { folders: entry.folders } : {}),
            ...(Array.isArray(entry.pendingDeletes) ? { pendingDeletes: entry.pendingDeletes } : {}),
            ...(typeof entry.rootMtimeMs === 'number' ? { rootMtimeMs: entry.rootMtimeMs } : {}),
          }
          const target = this.spaceLedgerPath(spaceId)
          const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
          try {
            writeFileSync(tmp, JSON.stringify(normalizedEntry), 'utf8')
            renameSync(tmp, target)
            loaded.set(spaceId, normalizedEntry)
          } catch (_migrateErr) {
            try { rmSync(tmp, { force: true }) } catch (_rmTmpErr) { /* best-effort temp cleanup */ }
          }
        }
        try {
          rmSync(this.ledgerFile, { force: true })
        } catch (_rmLegacyErr) {
          // If removal fails on a locked file, rename it aside so migration does not repeat on every start.
          try { renameSync(this.ledgerFile, `${this.ledgerFile}.migrated`) } catch (_renameLegacyErr) { /* ignore */ }
        }
      } else {
        try {
          rmSync(this.ledgerFile, { force: true })
        } catch (_rmCorruptErr) {
          try { renameSync(this.ledgerFile, `${this.ledgerFile}.corrupt`) } catch (_renameCorruptErr) { /* ignore */ }
        }
      }
    }
    this.ledgerSpaces = loaded
    this.ledgerLoaded = true
    const spaces: Record<string, LedgerSpaceEntry> = {}
    for (const [id, entry] of loaded.entries()) spaces[id] = entry
    return { version: 1, spaces }
  }

  private writeSpaceLedgerAtomic(spaceId: string, entry: LedgerSpaceEntry): Promise<void> {
    const target = this.spaceLedgerPath(spaceId)
    const serialized = JSON.stringify(entry)
    const next = this.ledgerChain.then(async () => {
      await mkdir(this.ledgerDir, { recursive: true })
      const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      await writeFile(tmp, serialized, 'utf8')
      try {
        await renameWithRetry(tmp, target)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => undefined)
        throw error
      }
      this.ledgerSpaces.set(spaceId, entry)
      this.ledgerLoaded = true
    })
    this.ledgerChain = next.catch(() => undefined)
    return next
  }

  private deleteSpaceLedgerAtomic(spaceId: string): Promise<void> {
    if (!SAFE_SPACE_ID_RE.test(spaceId)) return Promise.resolve()
    const target = this.spaceLedgerPath(spaceId)
    const next = this.ledgerChain.then(async () => {
      await rm(target, { force: true })
      this.ledgerSpaces.delete(spaceId)
      this.ledgerLoaded = true
    })
    this.ledgerChain = next.catch(() => undefined)
    return next
  }

  private refreshSpacesFromDesiredCatalog(): { spaces: DesiredSpaceSummary[]; parseError?: string } {
    const { spaces: desired, creationPolicy, parseError } = this.readDesiredCatalog()
    const ledger = this.readLedgerSync()
    const prevById = new Map(this.snapshot.spaces.map(s => [s.id, s]))
    const nextSpaces: KnowledgeSpaceState[] = desired.map((space) => {
      const prev = prevById.get(space.id)
      const led = ledger.spaces[space.id]
      const files = led !== undefined ? Object.values(led.files) : []
      return {
        id: space.id,
        slug: space.slug,
        name: space.name,
        ...(space.description !== undefined && space.description !== '' ? { description: space.description } : {}),
        ...(space.spaceType !== undefined ? { spaceType: space.spaceType } : {}),
        ...(space.isManager !== undefined ? { isManager: space.isManager } : {}),
        permission: space.permission,
        syncPolicy: space.syncPolicy,
        subscribed: space.subscribed,
        ...(space.allowContributions !== undefined ? { allowContributions: space.allowContributions } : {}),
        ...(space.manifestRevision !== undefined ? { manifestRevision: space.manifestRevision } : {}),
        ...(space.manifestHash !== undefined ? { manifestHash: space.manifestHash } : {}),
        ...(space.maintainPrefixes !== undefined ? { maintainPrefixes: space.maintainPrefixes } : {}),
        ...(led?.folders !== undefined && led.folders.length > 0 ? { folders: led.folders } : {}),
        status: prev?.status ?? 'idle',
        fileCount: files.length,
        totalBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
        syncedFiles: files.length,
        ...(prev?.lastError !== undefined ? { lastError: prev.lastError } : {}),
        ...(prev?.lockedFiles !== undefined ? { lockedFiles: prev.lockedFiles } : {}),
        ...(prev?.lockedFilesCount !== undefined ? { lockedFilesCount: prev.lockedFilesCount } : {}),
      }
    })
    const nextSnapshot: KnowledgeSnapshot = { ...this.snapshot, spaces: nextSpaces }
    if (creationPolicy !== undefined) {
      nextSnapshot.creationPolicy = creationPolicy
    } else {
      Reflect.deleteProperty(nextSnapshot, 'creationPolicy')
    }
    this.snapshot = nextSnapshot
    this.emit()
    return { spaces: desired, ...(parseError !== undefined ? { parseError } : {}) }
  }

  private refreshSpacesFromDesired(): DesiredSpaceSummary[] {
    return this.refreshSpacesFromDesiredCatalog().spaces
  }

  private objectPath(sha256: string): string {
    if (!isValidSha256(sha256)) {
      throw new Error('invalid blob sha256')
    }
    return join(this.objectsDir, sha256 + '.bin')
  }

  private safeSpaceFilePath(slug: string, relPath: string): string {
    if (!isValidSlug(slug)) {
      throw new Error('invalid knowledge space slug')
    }
    const base = resolve(this.knowledgeDir)
    const root = resolve(base, slug)
    if (!isInsideDir(base, root)) {
      throw new Error('space slug escapes knowledgeDir')
    }
    if (relPath === '' || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) {
      throw new Error('invalid relPath')
    }
    const target = resolve(root, relPath)
    if (!isInsideDir(root, target)) {
      throw new Error('relPath escapes space directory')
    }
    ensureSafeParentDirectories(root, target, false)
    return target
  }

  private ensureExplicitFolders(
    slug: string,
    folders: readonly string[],
  ): { failed: string[]; locked: string[]; firstError?: string } {
    const failed: string[] = []
    const locked: string[] = []
    let firstError: string | undefined
    if (folders.length === 0 || !isValidSlug(slug)) return { failed, locked }
    const spaceRoot = resolve(this.knowledgeDir, slug)
    for (const folder of folders) {
      let cleanFolder: string
      try {
        cleanFolder = this.normalizeSafeRelPath(folder)
      } catch (_malformedFolder) {
        // Ignore syntactically malformed folder entries from server manifest.
        continue
      }
      const target = resolve(spaceRoot, cleanFolder)
      if (!isInsideDir(spaceRoot, target)) continue
      try {
        ensureSafeParentDirectories(spaceRoot, join(target, '.keep'), true)
      } catch (error) {
        if (isLockError(error)) {
          locked.push(folder)
        } else {
          failed.push(folder)
          firstError ??= error instanceof Error ? error.message : String(error)
        }
      }
    }
    return { failed, locked, ...(firstError !== undefined ? { firstError } : {}) }
  }

  private async pruneUntrackedSpaceFiles(
    slug: string,
    expectedRelPaths: ReadonlySet<string>,
    expectedFolders: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<{ locked: string[]; failed: string[]; removedFiles: number; firstError?: string }> {
    const locked: string[] = []
    const failed: string[] = []
    let removedFiles = 0
    let firstError: string | undefined
    if (!isValidSlug(slug)) return { locked, failed, removedFiles }
    const base = resolve(this.knowledgeDir)
    const spaceRoot = resolve(base, slug)
    if (!isInsideDir(base, spaceRoot)) return { locked, failed, removedFiles }
    const rootInfo = await lstat(spaceRoot).catch(() => undefined)
    if (rootInfo === undefined || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return { locked, failed, removedFiles }

    const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
    const normalizedExpected = new Set(
      caseInsensitive ? [...expectedRelPaths].map(p => p.toLowerCase()) : expectedRelPaths,
    )
    const preservedDirs = new Set<string>()
    for (const folder of expectedFolders) {
      const parts = normalizePosixPath(folder).replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
      for (let i = 0; i < parts.length; i += 1) {
        const prefix = parts.slice(0, i + 1).join('/')
        preservedDirs.add(caseInsensitive ? prefix.toLowerCase() : prefix)
      }
    }
    const ensureParentWritable = async (parentDir: string): Promise<void> => {
      if (parentDir !== spaceRoot && !isInsideDir(spaceRoot, parentDir)) return
      const pInfo = await lstat(parentDir).catch(() => undefined)
      if (pInfo !== undefined && !pInfo.isSymbolicLink()) {
        await chmod(parentDir, 0o755).catch(() => undefined)
      }
    }
    const isDirEmpty = async (dirPath: string): Promise<boolean> => {
      const handle = await opendir(dirPath)
      try {
        const first = await handle.read()
        return first === null
      } finally {
        await handle.close().catch(() => undefined)
      }
    }

    let seenEntries = 0
    let entryLimitHit = false
    const isAborted = (): boolean => this.disposed || signal?.aborted === true
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (entryLimitHit || isAborted()) return
      if (depth > MAX_PRUNE_DEPTH) {
        const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
        failed.push(rel)
        firstError ??= `prune traversal depth limit exceeded (${String(MAX_PRUNE_DEPTH)})`
        return
      }
      let dirHandle
      try {
        dirHandle = await opendir(dir)
      } catch (error) {
        let finalError: unknown = error
        const code = (error as { code?: unknown } | null)?.code
        if (dir !== spaceRoot && (code === 'EACCES' || code === 'EPERM')) {
          await ensureParentWritable(dir)
          try {
            dirHandle = await opendir(dir)
          } catch (retryError) {
            finalError = retryError
          }
        }
        if (dirHandle === undefined) {
          const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
          if (isLockError(finalError)) locked.push(rel)
          else {
            failed.push(rel)
            firstError ??= finalError instanceof Error ? finalError.message : String(finalError)
          }
          return
        }
      }
      const names: string[] = []
      try {
        for await (const entry of dirHandle) {
          names.push(entry.name)
        }
      } catch (readErr) {
        const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
        if (isLockError(readErr)) locked.push(rel)
        else {
          failed.push(rel)
          firstError ??= readErr instanceof Error ? readErr.message : String(readErr)
        }
        return
      }
      for (const name of names) {
        if (isAborted()) return
        seenEntries += 1
        if (seenEntries % AUDIT_YIELD_EVERY === 0) {
          await yieldEventLoop()
          if (isAborted()) return
        }
        if (seenEntries > MAX_PRUNE_ENTRIES) {
          entryLimitHit = true
          const rel = normalizePosixPath(relative(spaceRoot, dir)) || '.'
          failed.push(rel)
          firstError ??= `prune traversal entry limit exceeded (${String(MAX_PRUNE_ENTRIES)})`
          return
        }
        const fullPath = join(dir, name)
        const relPath = normalizePosixPath(relative(spaceRoot, fullPath))
        let info
        try {
          info = await lstat(fullPath)
        } catch (error) {
          if ((error as { code?: string }).code === 'ENOENT') continue
          if (isLockError(error)) locked.push(relPath)
          else {
            failed.push(relPath)
            firstError ??= error instanceof Error ? error.message : String(error)
          }
          continue
        }
        if (info.isSymbolicLink()) {
          try {
            await removeSymlinkOrJunction(fullPath)
          } catch (error) {
            let finalError: unknown = error
            const code = (error as { code?: unknown } | null)?.code
            if (code === 'EACCES' || code === 'EPERM') {
              await ensureParentWritable(dir)
              try {
                await removeSymlinkOrJunction(fullPath)
                continue
              } catch (retryError) {
                finalError = retryError
              }
            }
            if (isLockError(finalError)) locked.push(relPath)
            else {
              failed.push(relPath)
              firstError ??= finalError instanceof Error ? finalError.message : String(finalError)
            }
          }
          continue
        }
        if (info.isDirectory()) {
          await walk(fullPath, depth + 1)
          const dirKey = caseInsensitive ? relPath.toLowerCase() : relPath
          if (preservedDirs.has(dirKey)) continue
          try {
            if (await isDirEmpty(fullPath)) {
              try {
                await rmdir(fullPath)
              } catch (error) {
                const code = (error as { code?: unknown } | null)?.code
                if (code === 'EACCES' || code === 'EPERM') {
                  await ensureParentWritable(dir)
                  await rmdir(fullPath)
                } else {
                  throw error
                }
              }
            }
          } catch (error) {
            const code = (error as { code?: string }).code
            if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST') continue
            if (isLockError(error)) locked.push(relPath)
            else {
              failed.push(relPath)
              firstError ??= error instanceof Error ? error.message : String(error)
            }
          }
          continue
        }
        const matchKey = caseInsensitive ? relPath.toLowerCase() : relPath
        if (!normalizedExpected.has(matchKey)) {
          try {
            await makeWritableAndRemove(fullPath)
            removedFiles += 1
          } catch (error) {
            let finalError: unknown = error
            const code = (error as { code?: unknown } | null)?.code
            if (code === 'EACCES' || code === 'EPERM') {
              await ensureParentWritable(dir)
              try {
                await makeWritableAndRemove(fullPath)
                removedFiles += 1
                continue
              } catch (retryError) {
                finalError = retryError
              }
            }
            if (isLockError(finalError)) locked.push(relPath)
            else {
              failed.push(relPath)
              firstError ??= finalError instanceof Error ? finalError.message : String(finalError)
            }
          }
        }
      }
    }

    await walk(spaceRoot, 0)
    return { locked, failed, removedFiles, ...(firstError !== undefined ? { firstError } : {}) }
  }

  getAttachmentSignatures(items: ReadonlyArray<KnowledgeAttachmentRef>): Map<string, string> {
    const out = new Map<string, string>()
    if (items.length === 0) return out
    const ledger = this.readLedgerSync()
    const spaceFilesCache = new Map<string, LedgerFileEntry[]>()
    const getSortedFiles = (spaceId: string): LedgerFileEntry[] | undefined => {
      const cached = spaceFilesCache.get(spaceId)
      if (cached !== undefined) return cached
      const space = ledger.spaces[spaceId]
      if (space === undefined) return undefined
      const sorted = Object.values(space.files).sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
      spaceFilesCache.set(spaceId, sorted)
      return sorted
    }
    for (const item of items) {
      const key = `${item.spaceId}\0${item.kind}\0${item.relPath}`
      const space = ledger.spaces[item.spaceId]
      if (space === undefined) continue
      if (item.kind === 'file') {
        const file = space.files[item.relPath]
        if (file !== undefined) out.set(key, `v${file.version}:${file.sha256}`)
        continue
      }
      const sortedFiles = getSortedFiles(item.spaceId)
      if (sortedFiles === undefined) continue
      if (item.kind === 'space') {
        if (sortedFiles.length === 0) {
          out.set(key, '')
          continue
        }
        const hash = createHash('sha256')
        for (const file of sortedFiles) hash.update(`${file.relPath}:${file.version}:${file.sha256}\n`)
        out.set(key, hash.digest('hex'))
        continue
      }
      const dirPrefix = normalizePosixPath(item.relPath).replace(/^\/+|\/+$/g, '')
      const matched = sortedFiles.filter(file => dirPrefix === '' || file.relPath.startsWith(dirPrefix + '/'))
      if (matched.length === 0) {
        out.set(key, '')
        continue
      }
      const hash = createHash('sha256')
      for (const file of matched) hash.update(`${file.relPath}:${file.version}:${file.sha256}\n`)
      out.set(key, hash.digest('hex'))
    }
    return out
  }

  getAttachmentSignature(item: KnowledgeAttachmentRef): string | undefined {
    const key = `${item.spaceId}\0${item.kind}\0${item.relPath}`
    return this.getAttachmentSignatures([item]).get(key)
  }

  private removeSpaceDirectory(slug: string): boolean {
    if (!isValidSlug(slug)) return true
    const base = resolve(this.knowledgeDir)
    const dir = resolve(base, slug)
    if (!isInsideDir(base, dir)) return true
    if (!existsSync(dir)) return true
    makeTreeWritable(dir)
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      return !existsSync(dir)
    }
    return !existsSync(dir)
  }

  private async cancelBody(res: Response): Promise<void> {
    if (res.body === null) return
    try {
      await res.body.cancel()
    } catch {
      // Ignore already-closed or errored streams during cleanup.
    }
  }

  private async fetchWithAuth(path: string, init: RequestInit, signal?: AbortSignal, timeoutMs = FETCH_DEFAULT_TIMEOUT_MS): Promise<Response> {
    let token = await this.resolveToken(this.credentialName)
    if (token === undefined || token === '') {
      // Allow credentials-local's watcher write-settle window (100ms) to finish before failing with 401.
      await this.waitForCredentialSettle(CREDENTIAL_SETTLE_RETRY_MS, signal)
      token = await this.resolveToken(this.credentialName)
    }
    if (token === undefined || token === '') {
      const error = new Error('knowledge credential missing') as Error & { status?: number }
      error.status = 401
      throw error
    }
    const send = (bearerToken: string): Promise<Response> => {
      const headers = new Headers(init.headers)
      headers.set('authorization', 'Bearer ' + bearerToken)
      const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
      const effectiveSignal = signal !== undefined && timeoutSignal !== undefined
        ? AbortSignal.any([signal, timeoutSignal])
        : (signal ?? timeoutSignal)
      return fetch(this.serverUrl + path, { ...init, headers, signal: effectiveSignal })
    }
    const first = await send(token)
    if (first.status === 401 && isReplayableBody(init.body)) {
      let refreshed: string | undefined
      try {
        await this.waitForCredentialSettle(CREDENTIAL_SETTLE_RETRY_MS, signal)
        refreshed = await this.resolveToken(this.credentialName)
      } catch (error) {
        await this.cancelBody(first)
        throw error
      }
      if (refreshed !== undefined && refreshed !== '' && refreshed !== token) {
        await this.cancelBody(first)
        return send(refreshed)
      }
    }
    return first
  }

  private async downloadBlobToObject(sha256: string, sizeBytes: number, signal: AbortSignal): Promise<string> {
    if (!isValidSha256(sha256)) throw new Error('invalid blob sha256')
    if (!isSafeSize(sizeBytes)) throw new Error('invalid blob sizeBytes')
    if (sizeBytes > this.maxFileBytes) throw new Error(`blob exceeds limit of ${this.maxFileBytes} bytes`)
    const objPath = this.objectPath(sha256)
    const inflight = this.inFlightDownloads.get(sha256)
    if (inflight !== undefined) return inflight
    const task = (async () => {
      const existingObj = await lstat(objPath).catch(() => undefined)
      if (existingObj !== undefined) {
        if (existingObj.isSymbolicLink()) {
          await removeSymlinkOrJunction(objPath).catch(() => undefined)
        } else if (existingObj.isFile() && existingObj.size === sizeBytes) {
          const actualDigest = await sha256File(objPath).catch(() => '')
          if (actualDigest === sha256) {
            await makeReadOnly(objPath)
            return objPath
          }
          await makeWritableAndRemove(objPath).catch(() => undefined)
        } else if (process.platform === 'win32') {
          await chmod(objPath, 0o644).catch(() => undefined)
        }
      }
      mkdirSync(this.objectsDir, { recursive: true })
      const tmpPath = join(this.objectsDir, `.dl-${sha256}-${randomBytes(4).toString('hex')}.tmp`)
      const out = await open(tmpPath, 'w')
      try {
        let written = 0
        const encoded = encodeURIComponent(sha256)
        const streamIntoFile = async (res: Response, expectedBytes: number): Promise<void> => {
          if (res.body === null) throw new Error('empty blob stream')
          const reader = res.body.getReader()
          let received = 0
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            received += value.byteLength
            written += value.byteLength
            if (written > sizeBytes || written > this.maxFileBytes) {
              await reader.cancel().catch(() => undefined)
              throw new Error('blob stream exceeded declared size')
            }
            await out.write(value)
          }
          if (received !== expectedBytes) {
            throw new Error(`blob chunk size mismatch: expected ${expectedBytes}, got ${received}`)
          }
        }
        if (sizeBytes <= RANGE_CHUNK_BYTES) {
          const res = await this.fetchWithAuth(`/v1/knowledge/blobs/${encoded}`, { method: 'GET' }, signal, FETCH_BLOB_TIMEOUT_MS)
          if (res.status === 401 || res.status === 403) {
            await this.cancelBody(res)
            throw Object.assign(new Error(`blob download unauthorized (${res.status})`), { status: res.status })
          }
          if (!res.ok) {
            await this.cancelBody(res)
            throw new Error(`blob download failed (${res.status})`)
          }
          await streamIntoFile(res, sizeBytes)
        } else {
          for (let start = 0; start < sizeBytes; start += RANGE_CHUNK_BYTES) {
            const end = Math.min(sizeBytes - 1, start + RANGE_CHUNK_BYTES - 1)
            const expectedChunk = end - start + 1
            const res = await this.fetchWithAuth(`/v1/knowledge/blobs/${encoded}`, {
              method: 'GET',
              headers: { range: `bytes=${start}-${end}` },
            }, signal, FETCH_BLOB_TIMEOUT_MS)
            if (res.status === 401 || res.status === 403) {
              await this.cancelBody(res)
              throw Object.assign(new Error(`blob download unauthorized (${res.status})`), { status: res.status })
            }
            if (res.status === 200) {
              if (start > 0) {
                await this.cancelBody(res)
                throw new Error('server returned 200 for non-initial range request')
              }
              await streamIntoFile(res, sizeBytes)
              break
            }
            if (res.status !== 206) {
              await this.cancelBody(res)
              throw new Error(`blob range failed (${res.status})`)
            }
            const range = parseContentRange(res.headers.get('content-range'))
            if (range === undefined || range.start !== start || range.end !== end) {
              await this.cancelBody(res)
              throw new Error('invalid content-range response header')
            }
            await streamIntoFile(res, expectedChunk)
          }
        }
        await out.close()
        if (written !== sizeBytes) {
          throw new Error(`blob size mismatch: expected ${sizeBytes}, got ${written}`)
        }
        const digest = await sha256File(tmpPath)
        if (digest !== sha256) {
          throw new Error(`blob sha256 mismatch: expected ${sha256}, got ${digest}`)
        }
        await renameWithRetry(tmpPath, objPath)
        await makeReadOnly(objPath)
        return objPath
      } catch (error) {
        await out.close().catch(() => undefined)
        await rm(tmpPath, { force: true }).catch(() => undefined)
        throw error
      }
    })()
    this.inFlightDownloads.set(sha256, task)
    try {
      return await task
    } finally {
      if (this.inFlightDownloads.get(sha256) === task) {
        this.inFlightDownloads.delete(sha256)
      }
    }
  }

  private async runPool<T>(items: ReadonlyArray<T>, concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const idx = cursor
        cursor += 1
        const item = items[idx]
        if (item === undefined) return
        await fn(item)
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()))
  }

  private sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
    if (a === b) return true
    if (a === undefined || b === undefined || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  private updateSpaceState(spaceId: string, patch: Partial<KnowledgeSpaceState>): boolean {
    let changed = false
    const nextSpaces = this.snapshot.spaces.map((s) => {
      if (s.id !== spaceId) return s
      for (const key of Object.keys(patch) as Array<keyof KnowledgeSpaceState>) {
        if (key === 'lockedFiles') {
          if (!this.sameStringArray(s.lockedFiles, patch.lockedFiles)) { changed = true; break }
        } else if (key === 'folders') {
          if (!this.sameStringArray(s.folders, patch.folders)) { changed = true; break }
        } else if (s[key] !== patch[key]) {
          changed = true
          break
        }
      }
      return changed ? { ...s, ...patch } : s
    })
    if (!changed) return false
    this.snapshot = { ...this.snapshot, spaces: nextSpaces }
    this.emit()
    return true
  }

  async syncNow(options?: { forceManifest?: boolean; skipCatalogRefresh?: boolean }): Promise<KnowledgeSnapshot> {
    if (this.config.onDemandOnly === true) {
      this.refreshSpacesFromDesired()
      return this.snapshot
    }
    const forceManifest = options?.forceManifest === true
    const skipCatalogRefresh = options?.skipCatalogRefresh === true
    if (forceManifest) this.resetLockedRetry()
    if (this.syncRunning) {
      this.pendingForceManifest = this.pendingForceManifest || forceManifest
      if (this.pendingSyncPromise === undefined) {
        const queued = this.syncChain.then(async () => {
          const nextForce = this.pendingForceManifest
          this.pendingForceManifest = false
          this.pendingSyncPromise = undefined
          await this.performSync({ forceManifest: nextForce })
        })
        this.pendingSyncPromise = queued
        this.syncChain = queued.catch(() => undefined)
      }
      await this.pendingSyncPromise
      return this.snapshot
    }
    const run = this.syncChain.then(() => this.performSync({ forceManifest, skipCatalogRefresh }))
    this.syncChain = run.catch(() => undefined)
    await run
    return this.snapshot
  }

  private async fetchSpaceChangesOrManifest(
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
  > {
    const MAX_DRIFT_RETRIES = 3
    for (let attempt = 0; attempt < MAX_DRIFT_RETRIES; attempt += 1) {
      let cursor = ''
      let incremental = sinceRevision > 0
      let manifestRevision = sinceRevision
      let manifestHash = ''
      let slug = ''
      let pinnedRevision: number | undefined
      let pinnedHash: string | undefined
      let drifted = false
      let reachedEnd = false
      const allDocs: ManifestDocumentEntry[] = []
      const allDeletedIds: string[] = []
      let folders: string[] | undefined
      let deletedFolders: string[] | undefined

      for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
        const qs = new URLSearchParams({
          sinceRevision: String(sinceRevision),
          limit: String(CHANGES_PAGE_LIMIT),
        })
        if (cursor !== '') qs.set('cursor', cursor)
        const res = await this.fetchWithAuth(
          `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/changes?${qs.toString()}`,
          { method: 'GET' },
          signal,
        )
        if (res.status === 404 && pageIndex === 0) {
          await this.cancelBody(res)
          // Older server without `/changes`: fall back transparently to full `/manifest`.
          const fallbackRes = await this.fetchWithAuth(
            `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/manifest`,
            { method: 'GET' },
            signal,
          )
          if (fallbackRes.status === 401 || fallbackRes.status === 403) {
            await this.cancelBody(fallbackRes)
            return { ok: false, status: fallbackRes.status, authError: true }
          }
          if (!fallbackRes.ok) {
            await this.cancelBody(fallbackRes)
            return { ok: false, status: fallbackRes.status, authError: false }
          }
          const manifest = await readJsonCapped<ManifestResponse>(fallbackRes, MANIFEST_MAX_BYTES, 'knowledge manifest')
          return { ok: true, kind: 'full', manifest }
        }
        if (res.status === 401 || res.status === 403) {
          await this.cancelBody(res)
          return { ok: false, status: res.status, authError: true }
        }
        if (!res.ok) {
          await this.cancelBody(res)
          return { ok: false, status: res.status, authError: false }
        }
        const page = await readJsonCapped<ChangesPageResponse>(res, MANIFEST_MAX_BYTES, 'knowledge changes')
        if (pageIndex === 0) {
          incremental = page.incremental === true
          slug = page.slug
          pinnedRevision = page.manifestRevision
          pinnedHash = page.manifestHash
          folders = page.folders
          deletedFolders = page.deletedFolders
        } else if (
          page.manifestRevision !== pinnedRevision
          || page.manifestHash !== pinnedHash
          || (page.incremental === true) !== incremental
        ) {
          drifted = true
          break
        }
        manifestRevision = page.manifestRevision
        manifestHash = page.manifestHash
        if (Array.isArray(page.documents)) allDocs.push(...page.documents)
        if (Array.isArray(page.deletedDocumentIds)) allDeletedIds.push(...page.deletedDocumentIds)
        if (!page.hasMore) {
          reachedEnd = true
          break
        }
        if (page.nextCursor === null || page.nextCursor === '' || page.nextCursor === cursor) {
          break
        }
        cursor = page.nextCursor
      }

      if (drifted) continue
      if (!reachedEnd) {
        return { ok: false, status: 500, authError: false }
      }

      if (!incremental) {
        return {
          ok: true,
          kind: 'full',
          manifest: {
            spaceId,
            slug,
            manifestRevision,
            manifestHash,
            documents: allDocs,
            ...(folders !== undefined ? { folders } : {}),
          },
        }
      }
      return {
        ok: true,
        kind: 'incremental',
        manifestRevision,
        manifestHash,
        documents: allDocs,
        deletedDocumentIds: allDeletedIds,
        ...(folders !== undefined ? { folders } : {}),
        ...(deletedFolders !== undefined ? { deletedFolders } : {}),
      }
    }
    return { ok: false, status: 409, authError: false }
  }

  private async removeOnDemandSpaceCache(spaceId: string): Promise<void> {
    this.onDemandManifestCache.delete(spaceId)
    this.inFlightOptionalManifests.delete(spaceId)
    this.optionalSpaceManifestHashes.delete(spaceId)
    const safeDirName = spaceId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const safeSpaceDir = join(this.onDemandCacheDir, safeDirName)
    if (!isInsideDir(this.onDemandCacheDir, safeSpaceDir)) return
    const op = this.onDemandWriteChain.then(async () => {
      if (!existsSync(safeSpaceDir)) return
      makeTreeWritable(safeSpaceDir)
      await rm(safeSpaceDir, { recursive: true, force: true }).catch(() => undefined)
    })
    this.onDemandWriteChain = op.catch(() => undefined)
    await op
  }

  private async pruneRevokedOnDemandCaches(authorizedIds: ReadonlySet<string>): Promise<void> {
    if (!existsSync(this.onDemandCacheDir)) return
    const safeAuthorized = new Set([...authorizedIds].map(id => id.replace(/[^a-zA-Z0-9_-]/g, '_')))
    const op = this.onDemandWriteChain.then(async () => {
      const handle = await opendir(this.onDemandCacheDir).catch(() => undefined)
      if (handle === undefined) return
      for await (const entry of handle) {
        if (safeAuthorized.has(entry.name)) continue
        const target = join(this.onDemandCacheDir, entry.name)
        if (!isInsideDir(this.onDemandCacheDir, target)) continue
        const info = await lstat(target).catch(() => undefined)
        if (info === undefined) continue
        if (info.isSymbolicLink()) {
          await removeSymlinkOrJunction(target).catch(() => undefined)
          continue
        }
        makeTreeWritable(target)
        await rm(target, { recursive: true, force: true }).catch(() => undefined)
      }
    })
    this.onDemandWriteChain = op.catch(() => undefined)
    await op
  }

  private async probeHardlinkSupport(spaceRoot: string): Promise<void> {
    if (this.hardlinkProbed || this.hardlinkUnsupportedOnVolume) return
    this.hardlinkProbed = true
    try {
      await mkdir(this.objectsDir, { recursive: true })
      ensureSafeParentDirectories(spaceRoot, join(spaceRoot, '.hl-probe'), true)
    } catch (_dirErr) {
      return
    }
    const probeSrc = join(this.objectsDir, `.hl-probe-${randomBytes(6).toString('hex')}.tmp`)
    const probeDest = join(spaceRoot, `.hl-probe-${randomBytes(6).toString('hex')}.tmp`)
    try {
      try {
        await writeFile(probeSrc, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
      } catch (_probeWriteErr) {
        return
      }
      try {
        await link(probeSrc, probeDest)
      } catch (linkErr) {
        const code = (linkErr as { code?: unknown } | null)?.code
        if (typeof code === 'string' && HARDLINK_FALLBACK_CODES.has(code)) {
          this.hardlinkUnsupportedOnVolume = true
        }
      }
    } finally {
      await rm(probeDest, { force: true }).catch(() => undefined)
      await rm(probeSrc, { force: true }).catch(() => undefined)
    }
  }

  private async performSync(options?: { forceManifest?: boolean; skipCatalogRefresh?: boolean }): Promise<void> {
    if (this.disposed) return
    const forceManifest = options?.forceManifest === true
    const skipCatalogRefresh = options?.skipCatalogRefresh === true
    const abort = new AbortController()
    this.activeAbort = abort
    this.syncRunning = true
    this.snapshot = { ...this.snapshot, syncing: true }
    let sawAuthError = false
    let sawLockedSpace = false
    const lockedTargetShas = new Set<string>()
    const reprotectShas = new Set<string>()

    try {
      const diskCatalog = this.readDesiredCatalogFromDisk()
      const overlayStaleVsDisk = this.serverCatalogOverlay !== undefined
        && diskCatalog.hash !== this.serverCatalogOverlay.baseDesiredHash
      const shouldRefreshCatalog = this.config.onDemandOnly !== true
        && !skipCatalogRefresh
        && (forceManifest || overlayStaleVsDisk)
      let invalidCatalogError: string | undefined
      if (shouldRefreshCatalog) {
        const catalogRefresh = await this.refreshCatalogFromServer(abort.signal, { soft: true })
        if (this.disposed || abort.signal.aborted) return
        if (catalogRefresh.authError !== undefined) {
          sawAuthError = true
          this.snapshot = { ...this.snapshot, authError: `HTTP ${catalogRefresh.authError}` }
        }
        if (catalogRefresh.invalidCatalog === true) {
          invalidCatalogError = catalogRefresh.error ?? 'invalid knowledge spaces payload'
        }
      }
      if (invalidCatalogError === undefined && this.serverCatalogOverlay === undefined && diskCatalog.parseError !== undefined) {
        invalidCatalogError = diskCatalog.parseError
      }
      const refreshed = this.refreshSpacesFromDesiredCatalog()
      const desired = refreshed.spaces
      if (invalidCatalogError === undefined && refreshed.parseError !== undefined) {
        invalidCatalogError = refreshed.parseError
      }
      if (invalidCatalogError !== undefined) {
        this.snapshot = { ...this.snapshot, catalogError: invalidCatalogError }
        if (desired.length === 0) {
          console.warn(`[knowledge-plugin] catalog refresh failed with empty space list: ${invalidCatalogError}`)
        } else {
          for (const space of desired) {
            this.updateSpaceState(space.id, { status: 'error', lastError: invalidCatalogError })
          }
        }
        return
      }
      if (this.snapshot.catalogError !== undefined) {
        this.snapshot = { ...this.snapshot, catalogError: undefined }
      }
      const ledger = this.readLedgerSync(true)
      const authorizedIds = new Set(desired.filter(s => SAFE_SPACE_ID_RE.test(s.id) && isValidSlug(s.slug)).map(s => s.id))
      const activeIds = new Set(desired.filter(s => SAFE_SPACE_ID_RE.test(s.id) && isValidSlug(s.slug) && (s.syncPolicy === 'auto' || s.subscribed)).map(s => s.id))

      // 1. Remove revoked or unsubscribed spaces first; keep ledger entry if directory removal failed.
      for (const [spaceId, entry] of Object.entries(ledger.spaces)) {
        if (activeIds.has(spaceId)) continue
        this.unwatchSpaceDirectory(spaceId)
        if (process.platform === 'win32') {
          for (const file of Object.values(entry.files)) reprotectShas.add(file.sha256)
        }
        if (this.removeSpaceDirectory(entry.slug)) {
          Reflect.deleteProperty(ledger.spaces, spaceId)
          await this.deleteSpaceLedgerAtomic(spaceId)
        } else {
          sawLockedSpace = true
        }
      }
      await this.pruneRevokedOnDemandCaches(authorizedIds)
      for (const trackedId of [...this.optionalSpaceManifestHashes.keys()]) {
        if (!authorizedIds.has(trackedId) || activeIds.has(trackedId)) {
          this.optionalSpaceManifestHashes.delete(trackedId)
          this.onDemandManifestCache.delete(trackedId)
        }
      }
      for (const space of desired) {
        if (!authorizedIds.has(space.id) || activeIds.has(space.id)) continue
        const prevHash = this.optionalSpaceManifestHashes.get(space.id)
        if (prevHash !== undefined && space.manifestHash !== undefined && space.manifestHash !== prevHash) {
          await this.removeOnDemandSpaceCache(space.id)
        }
        if (space.manifestHash !== undefined) {
          this.optionalSpaceManifestHashes.set(space.id, space.manifestHash)
        }
      }
      await this.attachments.pruneRemovedSpaces(activeIds)

      // 2. Sync each active space incrementally with deduplicated physical byte tracking.
      // Pre-seed with all surviving ledger spaces so earlier spaces cannot exceed the global quota before later spaces are visited.
      const accountedSpaces = new Map<string, LedgerSpaceEntry>()
      for (const [spaceId, entry] of Object.entries(ledger.spaces)) {
        accountedSpaces.set(spaceId, entry)
      }
      const syncedSpaces = new Map<string, SyncedSpaceAttachmentsAuthority>()
      const recordSyncedSpaceAuthority = (
        spaceId: string,
        slug: string,
        filePaths: Iterable<string>,
        folders: Iterable<string>,
      ): void => {
        const files = new Set<string>()
        const dirs = new Set<string>()
        const addDirAndAncestors = (rawDir: string) => {
          const clean = normalizePosixPath(rawDir).replace(/^\/+|\/+$/g, '').toLowerCase()
          if (clean === '') return
          const parts = clean.split('/')
          for (let i = 1; i <= parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'))
        }
        for (const rawFile of filePaths) {
          const clean = normalizePosixPath(rawFile).replace(/^\/+|\/+$/g, '').toLowerCase()
          if (clean === '') continue
          files.add(clean)
          const slash = clean.lastIndexOf('/')
          if (slash > 0) addDirAndAncestors(clean.slice(0, slash))
        }
        for (const folder of folders) addDirAndAncestors(folder)
        syncedSpaces.set(spaceId, { slug, files, dirs })
      }
      for (const space of desired) {
        if (abort.signal.aborted || this.disposed) break
        try {
        if (!SAFE_SPACE_ID_RE.test(space.id) || !isValidSlug(space.slug)) {
          this.updateSpaceState(space.id, { status: 'error', lastError: 'invalid space identifier or slug' })
          continue
        }
        if (!activeIds.has(space.id)) {
          this.unwatchSpaceDirectory(space.id)
          this.updateSpaceState(space.id, {
            status: 'idle',
            fileCount: 0,
            totalBytes: 0,
            syncedFiles: 0,
            lastError: undefined,
          })
          continue
        }
        const led = ledger.spaces[space.id]
        if (led !== undefined && led.slug !== space.slug) {
          this.unwatchSpaceDirectory(space.id)
          if (process.platform === 'win32') {
            for (const file of Object.values(led.files)) reprotectShas.add(file.sha256)
          }
          if (!this.removeSpaceDirectory(led.slug)) {
            sawLockedSpace = true
          }
        }
        const hasPendingDeletes = (led?.pendingDeletes?.length ?? 0) > 0
        const needsManifest = forceManifest
          || led === undefined
          || led.slug !== space.slug
          || led.manifestHash === ''
          || hasPendingDeletes
          || (space.manifestHash !== undefined && led.manifestHash !== space.manifestHash)
          || (space.manifestRevision !== undefined && led.manifestRevision !== space.manifestRevision)

        const spaceRoot = resolve(this.knowledgeDir, space.slug)
        if (!needsManifest && led !== undefined) {
          const rootInfo = await lstat(spaceRoot).catch(() => undefined)
          const watcherActive = this.spaceWatchers.has(space.id)
          const currentDirtyGen = this.spaceDirtyGen.get(space.id) ?? 0
          const cleanGen = this.spaceCleanGen.get(space.id)
          const lastAuditAt = this.spaceLastFullAuditAt.get(space.id) ?? 0
          const auditFresh = Date.now() - lastAuditAt < FULL_AUDIT_INTERVAL_MS
          const canSkipWalk = watcherActive
            && auditFresh
            && cleanGen !== undefined
            && currentDirtyGen === cleanGen
            && rootInfo !== undefined
            && !rootInfo.isSymbolicLink()
            && rootInfo.isDirectory()
            && led.rootMtimeMs !== undefined
            && Math.abs(rootInfo.mtimeMs - led.rootMtimeMs) < 10

          if (canSkipWalk) {
            accountedSpaces.set(space.id, led)
            recordSyncedSpaceAuthority(space.id, space.slug, Object.keys(led.files), led.folders ?? [])
            const files = Object.values(led.files)
            const spaceBytes = files.reduce((s, f) => s + f.sizeBytes, 0)
            this.updateSpaceState(space.id, {
              status: 'synced',
              fileCount: files.length,
              syncedFiles: files.length,
              totalBytes: spaceBytes,
              folders: (led.folders?.length ?? 0) > 0 ? led.folders : undefined,
              lockedFiles: undefined,
              lockedFilesCount: undefined,
              lastError: undefined,
            })
            continue
          }

          // Attach recursive watcher BEFORE walking so concurrent local tampering bumps spaceDirtyGen.
          this.watchSpaceDirectory(space.id, space.slug)
          const auditStartGen = this.spaceDirtyGen.get(space.id) ?? 0
          const lockedFiles: string[] = []
          let ledgerDirty = false
          let mutatedDisk = false
          let auditedCount = 0
          for (const file of Object.values(led.files)) {
            if (abort.signal.aborted || this.disposed) break
            auditedCount += 1
            if (auditedCount % AUDIT_YIELD_EVERY === 0) {
              await yieldEventLoop()
              if (abort.signal.aborted || this.disposed) break
            }
            if (!isValidSha256(file.sha256) || !isSafeSize(file.sizeBytes)) {
              led.manifestHash = ''
              ledgerDirty = true
              break
            }
            let abs: string
            try {
              abs = this.safeSpaceFilePath(space.slug, file.relPath)
            } catch {
              led.manifestHash = ''
              ledgerDirty = true
              continue
            }
            let intact = false
            const info = await lstat(abs).catch(() => undefined)
            if (info !== undefined) {
              const readonlyOk = process.platform === 'win32' || (info.mode & 0o222) === 0
              intact = !info.isSymbolicLink() && info.isFile() && info.size === file.sizeBytes && Math.abs(info.mtimeMs - file.mtimeMs) < 10 && readonlyOk
            }
            if (!intact) {
              const obj = this.objectPath(file.sha256)
              const objInfo = await lstat(obj).catch(() => undefined)
              let objValid = objInfo !== undefined && !objInfo.isSymbolicLink() && objInfo.isFile() && objInfo.size === file.sizeBytes
              if (objValid) {
                const actualDigest = await sha256File(obj).catch(() => '')
                if (actualDigest !== file.sha256) {
                  objValid = false
                  await makeWritableAndRemove(obj).catch(() => undefined)
                }
              }
              if (objValid) {
                try {
                  const linkMode = await materializeFromObject(obj, abs, spaceRoot)
                  if (linkMode === 'copy') this.hardlinkUnsupportedOnVolume = true
                  const nextInfo = await lstat(abs)
                  file.mtimeMs = nextInfo.mtimeMs
                  file.linkMode = linkMode
                  ledgerDirty = true
                  mutatedDisk = true
                } catch (error) {
                  if (isLockError(error)) lockedFiles.push(file.relPath)
                  else {
                    led.manifestHash = ''
                    ledgerDirty = true
                  }
                }
              } else {
                led.manifestHash = ''
                ledgerDirty = true
              }
            }
          }
          if (abort.signal.aborted || this.disposed) break
          if (led.manifestHash !== '') {
            const ledFolders = led.folders ?? []
            const ensured = this.ensureExplicitFolders(space.slug, ledFolders)
            const pruned = await this.pruneUntrackedSpaceFiles(space.slug, new Set(Object.keys(led.files)), ledFolders, abort.signal)
            if (abort.signal.aborted || this.disposed) break
            if (process.platform === 'win32' && pruned.removedFiles > 0) {
              for (const file of Object.values(led.files)) reprotectShas.add(file.sha256)
            }
            const mergedLocked = [...new Set([...lockedFiles, ...ensured.locked, ...pruned.locked])]
            const mergedFailed = [...new Set([...ensured.failed, ...pruned.failed])]
            const auditFirstError = ensured.firstError ?? pruned.firstError
            const files = Object.values(led.files)
            const spaceBytes = files.reduce((s, f) => s + f.sizeBytes, 0)
            if (mergedLocked.length > 0) sawLockedSpace = true
            const postRoot = await lstat(spaceRoot).catch(() => undefined)
            if (postRoot !== undefined && postRoot.isDirectory() && !postRoot.isSymbolicLink()) {
              if (led.rootMtimeMs !== postRoot.mtimeMs) {
                led.rootMtimeMs = postRoot.mtimeMs
                ledgerDirty = true
              }
            }
            accountedSpaces.set(space.id, led)
            recordSyncedSpaceAuthority(space.id, space.slug, Object.keys(led.files), ledFolders)
            const prevState = this.snapshot.spaces.find(s => s.id === space.id)
            const nextStatus: KnowledgeSpaceState['status'] = mergedFailed.length > 0 ? 'error' : (mergedLocked.length > 0 ? 'locked' : 'synced')
            const nextLocked = mergedLocked.length > 0 ? mergedLocked.slice(0, MAX_REPORTED_LOCKED_FILES) : undefined
            const nextLockedCount = mergedLocked.length > 0 ? mergedLocked.length : undefined
            const stateChanged = this.updateSpaceState(space.id, {
              status: nextStatus,
              fileCount: files.length,
              syncedFiles: Math.max(0, files.length - lockedFiles.length),
              totalBytes: spaceBytes,
              folders: ledFolders.length > 0 ? ledFolders : undefined,
              lockedFiles: nextLocked,
              lockedFilesCount: nextLockedCount,
              lastError: auditFirstError,
            })
            if (nextStatus === 'synced') {
              this.watchSpaceDirectory(space.id, space.slug)
              this.spaceLastFullAuditAt.set(space.id, Date.now())
              if (!mutatedDisk && (this.spaceDirtyGen.get(space.id) ?? 0) === auditStartGen) {
                this.spaceCleanGen.set(space.id, auditStartGen)
              } else {
                this.spaceCleanGen.delete(space.id)
              }
            }
            if (ledgerDirty || stateChanged || prevState === undefined || mergedLocked.length > 0 || mergedFailed.length > 0 || lockedFiles.length > 0) {
              await this.writeSpaceLedgerAtomic(space.id, led)
            }
            continue
          }
        }

        this.updateSpaceState(space.id, { status: 'syncing', lastError: undefined })
        const canUseIncremental = !forceManifest
          && led !== undefined
          && led.slug === space.slug
          && led.manifestHash !== ''
          && !hasPendingDeletes
          && led.manifestRevision > 0
          && space.manifestRevision !== undefined
          && led.manifestRevision < space.manifestRevision

        let fetched
        try {
          fetched = await this.fetchSpaceChangesOrManifest(space.id, canUseIncremental ? led.manifestRevision : 0, abort.signal)
        } catch (error) {
          if (abort.signal.aborted || this.disposed) break
          const status = (error as { status?: number }).status
          if (status === 401 || status === 403) {
            sawAuthError = true
            this.snapshot = { ...this.snapshot, authError: `HTTP ${status}` }
            this.updateSpaceState(space.id, { status: 'auth_error', lastError: `HTTP ${status}` })
            break
          }
          this.updateSpaceState(space.id, { status: 'error', lastError: error instanceof Error ? error.message : String(error) })
          continue
        }
        if (!fetched.ok) {
          if (fetched.authError) {
            sawAuthError = true
            this.snapshot = { ...this.snapshot, authError: `HTTP ${fetched.status}` }
            this.updateSpaceState(space.id, { status: 'auth_error', lastError: `HTTP ${fetched.status}` })
            break
          }
          this.updateSpaceState(space.id, { status: 'error', lastError: `HTTP ${fetched.status}` })
          continue
        }

        const prevFiles = led !== undefined && led.slug === space.slug ? led.files : {}
        let targetDocs: ManifestDocumentEntry[]
        let manifestRevision: number
        let manifestHash: string
        let manifestFolders: string[]
        if (fetched.kind === 'full') {
          targetDocs = fetched.manifest.documents
          manifestRevision = fetched.manifest.manifestRevision
          manifestHash = fetched.manifest.manifestHash
          manifestFolders = normalizeFolderList(fetched.manifest.folders)
        } else {
          manifestRevision = fetched.manifestRevision
          manifestHash = fetched.manifestHash
          const deletedIdSet = new Set(fetched.deletedDocumentIds)
          const mergedDocs = new Map<string, ManifestDocumentEntry>()
          for (const prev of Object.values(prevFiles)) {
            if (deletedIdSet.has(prev.id)) continue
            mergedDocs.set(prev.relPath, {
              id: prev.id,
              relPath: prev.relPath,
              title: prev.relPath.split('/').at(-1) ?? prev.relPath,
              mimeType: prev.mimeType,
              sha256: prev.sha256,
              sizeBytes: prev.sizeBytes,
              version: prev.version,
              ...(prev.docRevision !== undefined ? { docRevision: prev.docRevision } : {}),
              tags: [],
              updatedAt: new Date(prev.mtimeMs).toISOString(),
            })
          }
          for (const changed of fetched.documents) {
            // Remove any prior path held by the same document id when renamed/moved.
            for (const [existingPath, existingDoc] of mergedDocs.entries()) {
              if (existingDoc.id === changed.id && existingPath !== changed.relPath) {
                mergedDocs.delete(existingPath)
              }
            }
            mergedDocs.set(changed.relPath, changed)
          }
          targetDocs = [...mergedDocs.values()]
          const folderByLower = new Map<string, string>()
          for (const existingFolder of normalizeFolderList(led?.folders)) {
            folderByLower.set(existingFolder.toLowerCase(), existingFolder)
          }
          for (const removedFolder of normalizeFolderList(fetched.deletedFolders)) {
            folderByLower.delete(removedFolder.toLowerCase())
          }
          for (const addedFolder of normalizeFolderList(fetched.folders)) {
            folderByLower.set(addedFolder.toLowerCase(), addedFolder)
          }
          manifestFolders = normalizeFolderList([...folderByLower.values()])
        }

        const desiredPaths = new Set(targetDocs.map(d => d.relPath))
        const lockedFiles: string[] = []
        const failedFiles: string[] = []
        const quotaSkippedFiles: string[] = []
        const nextPendingDeletes: string[] = []
        let firstError: string | undefined
        const nextFiles: Record<string, LedgerFileEntry> = {}

        // Retry previously locked deletes plus newly removed files in this space.
        const toDelete = new Set<string>([
          ...(led !== undefined && led.slug === space.slug ? (led.pendingDeletes ?? []) : []),
          ...Object.keys(prevFiles),
        ])
        for (const oldPath of toDelete) {
          if (desiredPaths.has(oldPath)) continue
          try {
            const abs = this.safeSpaceFilePath(space.slug, oldPath)
            await makeWritableAndRemove(abs)
            if (process.platform === 'win32') {
              const prevSha = prevFiles[oldPath]?.sha256
              if (prevSha !== undefined) reprotectShas.add(prevSha)
            }
          } catch (error) {
            if (isLockError(error)) {
              lockedFiles.push(oldPath)
              nextPendingDeletes.push(oldPath)
            } else {
              failedFiles.push(oldPath)
              firstError ??= error instanceof Error ? error.message : String(error)
            }
          }
        }

        // Remove empty deleted folders (and parents emptied by toDelete) before runPool so same-path files can replace them in one sync pass.
        const candidateEmptyDirs = new Set<string>()
        const addDirAndAncestors = (rawDir: string): void => {
          let cur = normalizePosixPath(rawDir).replace(/^\/+|\/+$/g, '')
          while (cur !== '.' && cur !== '' && cur !== '/') {
            candidateEmptyDirs.add(cur)
            const next = dirname(cur)
            cur = next === '.' || next === cur ? '' : normalizePosixPath(next)
          }
        }
        if (fetched.kind === 'incremental') {
          for (const removedFolder of normalizeFolderList(fetched.deletedFolders)) {
            addDirAndAncestors(removedFolder)
          }
        } else if (led !== undefined && led.slug === space.slug) {
          const activeFolderLower = new Set<string>()
          for (const folder of manifestFolders) {
            const parts = folder.split('/')
            for (let i = 0; i < parts.length; i += 1) {
              activeFolderLower.add(parts.slice(0, i + 1).join('/').toLowerCase())
            }
          }
          for (const prevFolder of normalizeFolderList(led.folders)) {
            if (!activeFolderLower.has(prevFolder.toLowerCase())) {
              addDirAndAncestors(prevFolder)
            }
          }
        }
        for (const oldPath of toDelete) {
          if (desiredPaths.has(oldPath)) continue
          const parent = dirname(oldPath)
          if (parent !== '.' && parent !== '' && parent !== '/') {
            addDirAndAncestors(parent)
          }
        }
        const sortedEmptyDirCandidates = [...candidateEmptyDirs].sort((a, b) => b.length - a.length)
        for (const relDir of sortedEmptyDirCandidates) {
          let absDir: string
          try {
            absDir = this.safeSpaceFilePath(space.slug, relDir)
          } catch (_invalidDirErr) {
            continue
          }
          const info = await lstat(absDir).catch(() => undefined)
          if (info !== undefined && !info.isSymbolicLink() && info.isDirectory()) {
            await rmdir(absDir).catch(() => undefined)
          }
        }

        if (targetDocs.length > 0 && !this.hardlinkProbed && !this.hardlinkUnsupportedOnVolume) {
          await this.probeHardlinkSupport(spaceRoot)
        }

        // Reserve quota using deduplicated physical byte accounting across all other spaces before concurrent downloads.
        const reservedShas = new Map<string, number>()
        let reservedExtraCopies = 0
        for (const [accId, acc] of accountedSpaces.entries()) {
          if (accId === space.id) continue
          for (const f of Object.values(acc.files)) {
            if (!reservedShas.has(f.sha256)) reservedShas.set(f.sha256, f.sizeBytes)
            if (f.linkMode === 'copy') reservedExtraCopies += f.sizeBytes
          }
        }
        let reservedPhysical = reservedExtraCopies
        for (const bytes of reservedShas.values()) reservedPhysical += bytes

        const workItems: ManifestDocumentEntry[] = []
        for (const doc of targetDocs) {
          if (!isValidSha256(doc.sha256) || !isSafeSize(doc.sizeBytes)) {
            failedFiles.push(doc.relPath)
            firstError ??= `invalid manifest entry for ${doc.relPath}`
            continue
          }
          const existingEntry = prevFiles[doc.relPath]
          const addObjectBytes = reservedShas.has(doc.sha256) ? 0 : doc.sizeBytes
          const addCopyBytes = (existingEntry?.linkMode === 'copy' || this.hardlinkUnsupportedOnVolume) ? doc.sizeBytes : 0
          if (doc.sizeBytes > this.maxFileBytes || reservedPhysical + addObjectBytes + addCopyBytes > this.maxLocalBytes) {
            quotaSkippedFiles.push(doc.relPath)
            firstError ??= `local storage limit exceeded for ${doc.relPath}`
            continue
          }
          if (addObjectBytes > 0) {
            reservedShas.set(doc.sha256, doc.sizeBytes)
            reservedPhysical += addObjectBytes
          }
          reservedPhysical += addCopyBytes
          workItems.push(doc)
        }

        let authFailed = false
        await this.runPool(workItems, DOWNLOAD_CONCURRENCY, async (doc) => {
          if (abort.signal.aborted || authFailed) return
          try {
            const abs = this.safeSpaceFilePath(space.slug, doc.relPath)
            const existing = prevFiles[doc.relPath]
            const objPath = this.objectPath(doc.sha256)
            if (existing !== undefined && existing.sha256 === doc.sha256 && existsSync(objPath)) {
              const info = await lstat(abs).catch(() => undefined)
              if (info !== undefined) {
                const readonlyOk = process.platform === 'win32' || (info.mode & 0o222) === 0
                if (!info.isSymbolicLink() && info.isFile() && info.size === doc.sizeBytes && Math.abs(info.mtimeMs - existing.mtimeMs) < 10 && readonlyOk) {
                  nextFiles[doc.relPath] = {
                    id: doc.id,
                    relPath: doc.relPath,
                    version: doc.version,
                    ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
                    sha256: doc.sha256,
                    sizeBytes: doc.sizeBytes,
                    mtimeMs: info.mtimeMs,
                    mimeType: doc.mimeType,
                    ...(existing.linkMode !== undefined ? { linkMode: existing.linkMode } : {}),
                  }
                  return
                }
              }
            }
            const downloaded = await this.downloadBlobToObject(doc.sha256, doc.sizeBytes, abort.signal)
            const linkMode = await materializeFromObject(downloaded, abs, spaceRoot)
            if (linkMode === 'copy') this.hardlinkUnsupportedOnVolume = true
            const info = await lstat(abs)
            nextFiles[doc.relPath] = {
              id: doc.id,
              relPath: doc.relPath,
              version: doc.version,
              ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
              sha256: doc.sha256,
              sizeBytes: doc.sizeBytes,
              mtimeMs: info.mtimeMs,
              mimeType: doc.mimeType,
              linkMode,
            }
          } catch (error) {
            if (abort.signal.aborted || this.disposed) return
            const status = (error as { status?: number }).status
            if (status === 401 || status === 403) {
              authFailed = true
              sawAuthError = true
              this.snapshot = { ...this.snapshot, authError: `HTTP ${status}` }
              this.updateSpaceState(space.id, { status: 'auth_error', lastError: `HTTP ${status}` })
              abort.abort()
              return
            }
            if (isLockError(error)) {
              lockedFiles.push(doc.relPath)
              const prev = prevFiles[doc.relPath]
              if (prev !== undefined) {
                nextFiles[doc.relPath] = prev
              }
              lockedTargetShas.add(doc.sha256)
            } else {
              failedFiles.push(doc.relPath)
              firstError ??= error instanceof Error ? error.message : String(error)
            }
          }
        })
        if (authFailed || abort.signal.aborted || this.disposed) break

        const ensured = this.ensureExplicitFolders(space.slug, manifestFolders)
        const pruned = await this.pruneUntrackedSpaceFiles(space.slug, new Set([...Object.keys(nextFiles), ...nextPendingDeletes]), manifestFolders, abort.signal)
        if (abort.signal.aborted || this.disposed) break
        if (process.platform === 'win32' && pruned.removedFiles > 0) {
          for (const file of Object.values(nextFiles)) reprotectShas.add(file.sha256)
        }
        const mergedLocked = [...new Set([...lockedFiles, ...ensured.locked, ...pruned.locked])]
        const mergedFailed = [...new Set([...failedFiles, ...ensured.failed, ...pruned.failed])]
        if (ensured.firstError !== undefined) firstError ??= ensured.firstError
        if (pruned.firstError !== undefined) firstError ??= pruned.firstError

        const docsClean = lockedFiles.length === 0 && failedFiles.length === 0 && ensured.failed.length === 0 && ensured.locked.length === 0 && quotaSkippedFiles.length === 0 && nextPendingDeletes.length === 0
        if (mergedLocked.length > 0 || nextPendingDeletes.length > 0) sawLockedSpace = true
        const postRoot = await lstat(spaceRoot).catch(() => undefined)
        const nextEntry: LedgerSpaceEntry = {
          id: space.id,
          slug: space.slug,
          manifestRevision,
          manifestHash: docsClean ? manifestHash : '',
          files: nextFiles,
          ...(manifestFolders.length > 0 ? { folders: manifestFolders } : {}),
          ...(nextPendingDeletes.length > 0 ? { pendingDeletes: nextPendingDeletes } : {}),
          ...(postRoot !== undefined && postRoot.isDirectory() && !postRoot.isSymbolicLink() ? { rootMtimeMs: postRoot.mtimeMs } : {}),
        }
        ledger.spaces[space.id] = nextEntry
        accountedSpaces.set(space.id, nextEntry)
        await this.writeSpaceLedgerAtomic(space.id, nextEntry)
        const syncedList = Object.values(nextFiles)
        const spaceBytes = syncedList.reduce((s, f) => s + f.sizeBytes, 0)
        const lockedSet = new Set(lockedFiles)
        const syncedCount = syncedList.filter(f => !lockedSet.has(f.relPath)).length
        const nextStatus: KnowledgeSpaceState['status'] = mergedFailed.length > 0 || quotaSkippedFiles.length > 0
          ? 'error'
          : mergedLocked.length > 0
            ? 'locked'
            : 'synced'
        if (nextStatus === 'synced') {
          this.watchSpaceDirectory(space.id, space.slug)
          // Leave cleanGen unset after writes so the next sync performs one verification pass once watcher events settle.
          this.spaceCleanGen.delete(space.id)
        }
        recordSyncedSpaceAuthority(space.id, space.slug, targetDocs.map(d => d.relPath), manifestFolders)
        this.updateSpaceState(space.id, {
          status: nextStatus,
          manifestRevision,
          manifestHash,
          folders: manifestFolders.length > 0 ? manifestFolders : undefined,
          fileCount: targetDocs.length,
          syncedFiles: syncedCount,
          totalBytes: spaceBytes,
          lockedFiles: mergedLocked.length > 0 ? mergedLocked.slice(0, MAX_REPORTED_LOCKED_FILES) : undefined,
          lockedFilesCount: mergedLocked.length > 0 ? mergedLocked.length : undefined,
          lastError: firstError,
        })
        } catch (spaceError) {
          if (abort.signal.aborted || this.disposed) break
          this.updateSpaceState(space.id, {
            status: 'error',
            lastError: spaceError instanceof Error ? spaceError.message : String(spaceError),
          })
          continue
        }
      }

      if (!sawAuthError && this.snapshot.authError !== undefined) {
        this.snapshot = { ...this.snapshot, authError: undefined }
      }
      if (sawLockedSpace) this.scheduleLockedRetry()
      else this.resetLockedRetry()

      if (!abort.signal.aborted && !this.disposed) {
        // 3. Local CAS GC for unreferenced objects (reset writable before unlink for Windows read-only objects).
        const referenced = new Set<string>(lockedTargetShas)
        for (const space of Object.values(ledger.spaces)) {
          for (const file of Object.values(space.files)) referenced.add(file.sha256)
        }
        const objDirHandle = await opendir(this.objectsDir).catch(() => undefined)
        if (objDirHandle !== undefined) {
          for await (const entry of objDirHandle) {
            if (abort.signal.aborted || this.disposed) break
            if (!entry.name.endsWith('.bin')) continue
            const digest = entry.name.slice(0, -4)
            if (!isValidSha256(digest)) continue
            if (!referenced.has(digest)) {
              await makeWritableAndRemove(join(this.objectsDir, entry.name)).catch(() => undefined)
            }
          }
        }
        if (process.platform === 'win32' && reprotectShas.size > 0) {
          for (const sha of reprotectShas) {
            if (abort.signal.aborted || this.disposed) break
            if (!referenced.has(sha) || !isValidSha256(sha)) continue
            await makeReadOnly(this.objectPath(sha))
          }
        }
        await this.attachments.pruneRemovedSpaces(activeIds, { syncedSpaces })
      }
    } finally {
      this.syncRunning = false
      if (this.activeAbort === abort) this.activeAbort = undefined
      this.snapshot = { ...this.snapshot, syncing: false }
      this.emit()
    }
  }

  getPhysicalBytes(): number {
    return computePhysicalBytes(Object.values(this.readLedgerSync().spaces))
  }

  resolveSpaceId(spaceRef: string): string {
    const trimmed = spaceRef.trim()
    const match = this.snapshot.spaces.find(s => s.id === trimmed || s.slug === trimmed)
    return match?.id ?? trimmed
  }

  listEntries(spaceId: string, prefix = '', limit = 50_000): KnowledgeEntryItem[] {
    const ledger = this.readLedgerSync()
    const space = ledger.spaces[spaceId]
    if (space === undefined) return []
    const cleanPrefix = normalizePosixPath(prefix).replace(/^\/+|\/+$/g, '')
    const dirSeen = new Set<string>()
    const out: KnowledgeEntryItem[] = []
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(Math.floor(limit), 50_000)) : 50_000
    for (const file of Object.values(space.files)) {
      if (cleanPrefix !== '' && !file.relPath.startsWith(cleanPrefix + '/')) continue
      const rest = cleanPrefix === '' ? file.relPath : file.relPath.slice(cleanPrefix.length + 1)
      const slash = rest.indexOf('/')
      if (slash >= 0) {
        const name = rest.slice(0, slash)
        const relPath = cleanPrefix === '' ? name : cleanPrefix + '/' + name
        if (dirSeen.has(relPath)) continue
        dirSeen.add(relPath)
        out.push({
          kind: 'directory',
          spaceId: space.id,
          slug: space.slug,
          relPath,
          absPath: normalizePosixPath(join(this.knowledgeDir, space.slug, relPath)),
          name,
          sizeBytes: 0,
        })
      } else {
        out.push({
          kind: 'file',
          id: file.id,
          spaceId: space.id,
          slug: space.slug,
          relPath: file.relPath,
          absPath: normalizePosixPath(join(this.knowledgeDir, space.slug, file.relPath)),
          name: rest,
          sizeBytes: file.sizeBytes,
          version: file.version,
          ...(file.docRevision !== undefined ? { docRevision: file.docRevision } : {}),
          mimeType: file.mimeType,
          sha256: file.sha256,
          mtimeMs: file.mtimeMs,
        })
      }
    }
    for (const folder of space.folders ?? []) {
      const cleanFolder = normalizePosixPath(folder).replace(/^\/+|\/+$/g, '')
      if (cleanFolder === '') continue
      let rest: string
      if (cleanPrefix === '') {
        rest = cleanFolder
      } else if (cleanFolder.startsWith(cleanPrefix + '/')) {
        rest = cleanFolder.slice(cleanPrefix.length + 1)
      } else {
        continue
      }
      if (rest === '') continue
      const slash = rest.indexOf('/')
      const name = slash >= 0 ? rest.slice(0, slash) : rest
      const relPath = cleanPrefix === '' ? name : cleanPrefix + '/' + name
      if (dirSeen.has(relPath)) continue
      dirSeen.add(relPath)
      out.push({
        kind: 'directory',
        spaceId: space.id,
        slug: space.slug,
        relPath,
        absPath: normalizePosixPath(join(this.knowledgeDir, space.slug, relPath)),
        name,
        sizeBytes: 0,
      })
    }
    const sorted = out.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)))
    return sorted.length > cap ? sorted.slice(0, cap) : sorted
  }

  isDocumentSyncedLocally(spaceId: string, relPath: string): boolean {
    const ledger = this.readLedgerSync()
    const space = ledger.spaces[spaceId]
    if (space === undefined) return false
    const cleanRel = normalizePosixPath(relPath).replace(/^\/+/, '')
    if (space.files[cleanRel] !== undefined) return true
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const lower = cleanRel.toLowerCase()
      return Object.keys(space.files).some(key => key.toLowerCase() === lower)
    }
    return false
  }

  searchFiles(query: string, limit = 50, spaceId?: string, pathPrefix?: string): KnowledgeEntryItem[] {
    const ledger = this.readLedgerSync()
    const q = query.trim().toLowerCase()
    const cleanPrefix = pathPrefix !== undefined && pathPrefix.trim() !== ''
      ? normalizePosixPath(pathPrefix.trim()).replace(/^\/+|\/+$/g, '').toLowerCase()
      : ''
    const out: KnowledgeEntryItem[] = []
    for (const space of Object.values(ledger.spaces)) {
      if (spaceId !== undefined && spaceId !== '' && space.id !== spaceId) continue
      for (const file of Object.values(space.files)) {
        if (cleanPrefix !== '') {
          const lowerRel = file.relPath.toLowerCase()
          if (lowerRel !== cleanPrefix && !lowerRel.startsWith(cleanPrefix + '/')) continue
        }
        const haystack = (space.slug + '/' + file.relPath).toLowerCase()
        if (q !== '' && !haystack.includes(q)) continue
        out.push({
          kind: 'file',
          id: file.id,
          spaceId: space.id,
          slug: space.slug,
          relPath: file.relPath,
          absPath: normalizePosixPath(join(this.knowledgeDir, space.slug, file.relPath)),
          name: file.relPath.split('/').at(-1) ?? file.relPath,
          sizeBytes: file.sizeBytes,
          version: file.version,
          ...(file.docRevision !== undefined ? { docRevision: file.docRevision } : {}),
          mimeType: file.mimeType,
          sha256: file.sha256,
          mtimeMs: file.mtimeMs,
          synced: true,
        })
        if (out.length >= limit) return out
      }
    }
    return out
  }

  async searchServer(
    query: string,
    options?: { spaceId?: string; pathPrefix?: string; limit?: number; signal?: AbortSignal },
  ): Promise<KnowledgeServerSearchHit[]> {
    const trimmed = query.trim()
    if (trimmed === '') return []
    const params = new URLSearchParams({ q: trimmed })
    if (options?.spaceId !== undefined && options.spaceId.trim() !== '') {
      params.set('spaceId', options.spaceId.trim())
    }
    if (options?.pathPrefix !== undefined && options.pathPrefix.trim() !== '') {
      params.set('pathPrefix', options.pathPrefix.trim())
    }
    if (options?.limit !== undefined && Number.isFinite(options.limit)) {
      params.set('limit', String(Math.max(1, Math.min(50, Math.floor(options.limit)))))
    }
    try {
      const res = await this.fetchWithAuth(`/v1/knowledge/search?${params.toString()}`, { method: 'GET' }, options?.signal)
      if (!res.ok) {
        await this.cancelBody(res)
        return []
      }
      const payload = await readJsonCapped<{ results?: KnowledgeServerSearchHit[] }>(res, JSON_META_MAX_BYTES, 'knowledge search')
      return Array.isArray(payload.results) ? payload.results : []
    } catch (searchErr) {
      if (options?.signal?.aborted === true || isAbortError(searchErr)) {
        throw searchErr
      }
      // Offline or older server without `/v1/knowledge/search` degrades cleanly to local search.
      return []
    }
  }

  async searchFilesFused(query: string, limit = 50, spaceId?: string, signal?: AbortSignal): Promise<KnowledgeEntryItem[]> {
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 50
    const localHits = this.searchFiles(query, cap, spaceId)
    const trimmed = query.trim()
    if (trimmed === '') return localHits
    const serverHits = await this.searchServer(trimmed, {
      ...(spaceId !== undefined && spaceId !== '' ? { spaceId } : {}),
      limit: Math.min(50, cap),
      ...(signal !== undefined ? { signal } : {}),
    })
    if (serverHits.length === 0) return localHits
    const byKey = new Map<string, KnowledgeEntryItem>()
    for (const item of localHits) {
      byKey.set(`${item.spaceId}\0${item.relPath.toLowerCase()}`, item)
    }
    const ledger = this.readLedgerSync()
    const mergedSynced: KnowledgeEntryItem[] = [...localHits]
    const mergedUnsynced: KnowledgeEntryItem[] = []
    for (const hit of serverHits) {
      const key = `${hit.spaceId}\0${hit.relPath.toLowerCase()}`
      const existing = byKey.get(key)
      if (existing !== undefined) {
        if (hit.snippet !== '' && existing.snippet === undefined) {
          existing.snippet = hit.snippet
        }
        if (existing.docRevision === undefined && typeof hit.docRevision === 'number') {
          existing.docRevision = hit.docRevision
        }
        continue
      }
      if (!isValidSlug(hit.spaceSlug)) continue
      let safeRelPath: string
      try {
        safeRelPath = this.normalizeSafeRelPath(hit.relPath)
      } catch (_unsafeHitPath) {
        continue
      }
      if (safeRelPath === '') continue
      const absCandidate = join(this.knowledgeDir, hit.spaceSlug, safeRelPath)
      if (!isInsideDir(this.knowledgeDir, absCandidate)) continue
      const isSynced = this.isDocumentSyncedLocally(hit.spaceId, safeRelPath)
      const ledgerSpace = ledger.spaces[hit.spaceId]
      const ledgerFile = ledgerSpace !== undefined
        ? Object.values(ledgerSpace.files).find((f) => f.id === hit.documentId || f.relPath.toLowerCase() === safeRelPath.toLowerCase())
        : undefined
      const resolvedDocRevision = typeof hit.docRevision === 'number'
        ? hit.docRevision
        : ledgerFile?.docRevision
      const entry: KnowledgeEntryItem = {
        kind: 'file',
        id: hit.documentId,
        spaceId: hit.spaceId,
        slug: hit.spaceSlug,
        relPath: safeRelPath,
        absPath: normalizePosixPath(absCandidate),
        name: safeRelPath.split('/').at(-1) ?? safeRelPath,
        sizeBytes: hit.sizeBytes,
        version: hit.version,
        ...(resolvedDocRevision !== undefined ? { docRevision: resolvedDocRevision } : {}),
        mimeType: hit.mimeType,
        sha256: hit.sha256,
        ...(hit.snippet !== '' ? { snippet: hit.snippet } : {}),
        synced: isSynced,
      }
      byKey.set(key, entry)
      if (isSynced) mergedSynced.push(entry)
      else mergedUnsynced.push(entry)
    }
    return [...mergedSynced, ...mergedUnsynced].slice(0, cap)
  }

  private async readLocalSpaceFilePrefix(
    slug: string,
    relPath: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; totalSize: number } | undefined> {
    if (!isValidSlug(slug)) return undefined
    let candidate: string
    try {
      candidate = this.safeSpaceFilePath(slug, relPath)
    } catch {
      return undefined
    }
    const spaceRoot = resolve(this.knowledgeDir, slug)
    try {
      const realRoot = realpathSync(spaceRoot)
      const realCandidate = realpathSync(candidate)
      if (!isInsideDir(realRoot, realCandidate)) return undefined
      const info = lstatSync(candidate)
      if (info.isSymbolicLink() || !info.isFile()) return undefined
      const openFlags = process.platform === 'win32'
        ? constants.O_RDONLY
        : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const fh = await open(candidate, openFlags)
      try {
        const fhStat = await fh.stat()
        if (!fhStat.isFile()) return undefined
        const toRead = Math.min(fhStat.size, maxBytes)
        if (toRead === 0) return { bytes: Buffer.alloc(0), totalSize: fhStat.size }
        const buf = Buffer.alloc(toRead)
        let offset = 0
        while (offset < toRead) {
          const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return { bytes: buf.subarray(0, offset), totalSize: fhStat.size }
      } finally {
        await fh.close().catch(() => undefined)
      }
    } catch {
      return undefined
    }
  }

  private async getOptionalSpaceManifest(
    space: KnowledgeSpaceState,
    signal: AbortSignal,
  ): Promise<CachedOptionalManifest> {
    const cached = this.onDemandManifestCache.get(space.id)
    if (
      cached !== undefined
      && Date.now() - cached.cachedAt < ON_DEMAND_MANIFEST_CACHE_TTL_MS
      && cached.revision === space.manifestRevision
      && cached.hash === space.manifestHash
    ) {
      return cached
    }
    const existing = this.inFlightOptionalManifests.get(space.id)
    if (existing !== undefined) return existing
    const task = (async (): Promise<CachedOptionalManifest> => {
      const manifest = await this.fetchManifest(space.id, signal)
      const docsByRelPath = new Map<string, ManifestDocumentEntry>()
      for (const doc of manifest.documents ?? []) {
        docsByRelPath.set(doc.relPath, doc)
      }
      return {
        revision: space.manifestRevision,
        hash: space.manifestHash,
        cachedAt: Date.now(),
        manifestHash: manifest.manifestHash,
        docsByRelPath,
      }
    })()
    this.inFlightOptionalManifests.set(space.id, task)
    try {
      const next = await task
      if (!this.disposed && this.inFlightOptionalManifests.get(space.id) === task) {
        this.onDemandManifestCache.set(space.id, next)
        if (next.manifestHash !== '') {
          this.optionalSpaceManifestHashes.set(space.id, next.manifestHash)
        }
      }
      return next
    } finally {
      if (this.inFlightOptionalManifests.get(space.id) === task) {
        this.inFlightOptionalManifests.delete(space.id)
      }
    }
  }

  private async readCachedOnDemandPrefix(filePath: string, maxBytes: number): Promise<Buffer | undefined> {
    try {
      const openFlags = process.platform === 'win32'
        ? constants.O_RDONLY
        : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const fh = await open(filePath, openFlags)
      try {
        const fhStat = await fh.stat()
        if (!fhStat.isFile()) return undefined
        const toRead = Math.min(fhStat.size, maxBytes)
        if (toRead === 0) return Buffer.alloc(0)
        const buf = Buffer.alloc(toRead)
        let offset = 0
        while (offset < toRead) {
          const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset)
          if (bytesRead === 0) break
          offset += bytesRead
        }
        return buf.subarray(0, offset)
      } finally {
        await fh.close().catch(() => undefined)
      }
    } catch {
      return undefined
    }
  }

  async readDocumentOnDemand(params: {
    spaceId: string
    relPath: string
    maxChars?: number
    signal?: AbortSignal
  }): Promise<KnowledgeOnDemandDocument> {
    if (this.disposed) throw new Error('knowledge sync engine disposed')
    if (params.signal?.aborted === true) {
      throw abortReasonError(params.signal)
    }
    const resolvedId = this.resolveSpaceId(params.spaceId)
    const space = this.snapshot.spaces.find(s => s.id === resolvedId)
    if (space === undefined) throw new Error('kb_forbidden')
    const relPath = this.normalizeSafeRelPath(params.relPath)
    const maxChars = params.maxChars !== undefined && Number.isFinite(params.maxChars)
      ? Math.max(256, Math.min(128_000, Math.floor(params.maxChars)))
      : 32_000

    const ledger = this.readLedgerSync()
    const ledFile = ledger.spaces[space.id]?.files[relPath]
    if (ledFile !== undefined) {
      const localAbs = this.safeSpaceFilePath(space.slug, relPath)
      const localRead = await this.readLocalSpaceFilePrefix(space.slug, relPath, PREVIEW_TEXT_MAX_BYTES)
      if (localRead !== undefined) {
        const signalAfterRead = params.signal
        if (this.disposed || signalAfterRead?.aborted === true) {
          throw signalAfterRead?.aborted === true ? abortReasonError(signalAfterRead) : new Error('aborted')
        }
        const mimeType = ledFile.mimeType || 'application/octet-stream'
        const isBinary = isBinaryDocument(localRead.bytes, mimeType, relPath)
        const fullText = isBinary ? '' : localRead.bytes.toString('utf8')
        const truncated = !isBinary && (fullText.length > maxChars || localRead.totalSize > PREVIEW_TEXT_MAX_BYTES)
        return {
          spaceId: space.id,
          slug: space.slug,
          relPath,
          localPath: normalizePosixPath(localAbs),
          synced: true,
          mimeType,
          sizeBytes: localRead.totalSize,
          version: ledFile.version,
          content: truncated ? fullText.slice(0, maxChars) : fullText,
          truncated,
          isBinary,
        }
      }
    }

    const dedupeKey = `${space.id}\0${relPath}`
    let flight = this.inFlightOnDemandByKey.get(dedupeKey)
    if (flight === undefined) {
      const disposeSignal = this.disposeAbort.signal
      const maxAllowedBytes = Math.min(this.maxFileBytes, MAX_ON_DEMAND_CACHE_BYTES)
      const created = (async (): Promise<OnDemandFetchResult> => {
        const cachedManifest = await this.getOptionalSpaceManifest(space, disposeSignal)
        if (this.disposed || disposeSignal.aborted) {
          throw new Error('aborted')
        }
        const entry = cachedManifest.docsByRelPath.get(relPath)
        if (entry === undefined) throw new Error('document not found')
        const meta: PreviewErrorMeta = { mimeType: entry.mimeType, sizeBytes: entry.sizeBytes, version: entry.version }
        if (entry.sizeBytes > maxAllowedBytes) {
          throw createTooLargeError(meta)
        }
        const mimeType = entry.mimeType || 'application/octet-stream'
        const safeSpaceDir = join(this.onDemandCacheDir, space.id.replace(/[^a-zA-Z0-9_-]/g, '_'))
        const rawBase = relPath.split('/').at(-1) ?? 'document.bin'
        const safeBase = rawBase.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_').slice(0, 96) || 'document.bin'
        const cachedPath = join(safeSpaceDir, `${entry.sha256.slice(0, 16)}-${safeBase}`)
        if (!isInsideDir(this.onDemandCacheDir, cachedPath)) {
          throw new Error('invalid on-demand cache path')
        }

        // Reuse validated local on-demand file when SHA-256 matches, skipping redundant blob downloads.
        const existingInfo = await lstat(cachedPath).catch(() => undefined)
        if (
          existingInfo !== undefined
          && !existingInfo.isSymbolicLink()
          && existingInfo.isFile()
          && existingInfo.size === entry.sizeBytes
          && isValidSha256(entry.sha256)
        ) {
          const digest = await sha256File(cachedPath).catch(() => '')
          if (digest === entry.sha256) {
            const sample = await this.readCachedOnDemandPrefix(cachedPath, PREVIEW_TEXT_MAX_BYTES)
            if (sample !== undefined) {
              if (this.disposed || disposeSignal.aborted) {
                throw new Error('aborted')
              }
              return {
                spaceId: space.id,
                slug: space.slug,
                relPath: entry.relPath,
                localPath: normalizePosixPath(cachedPath),
                mimeType,
                sizeBytes: entry.sizeBytes,
                ...(entry.version !== undefined ? { version: entry.version } : {}),
                sample,
                totalBytes: entry.sizeBytes,
              }
            }
          }
        }

        const bytes = await this.fetchBlobBytes(entry.sha256, maxAllowedBytes, disposeSignal, meta)
        if (this.disposed || disposeSignal.aborted) {
          throw new Error('aborted')
        }

        const writeOp = this.onDemandWriteChain.then(async () => {
          if (this.disposed || disposeSignal.aborted) return
          await mkdir(safeSpaceDir, { recursive: true, mode: 0o700 })
          await this.pruneOnDemandCache(bytes.byteLength)
          const curInfo = await lstat(cachedPath).catch(() => undefined)
          const validExisting = curInfo !== undefined && !curInfo.isSymbolicLink() && curInfo.isFile() && curInfo.size === bytes.byteLength
          if (!validExisting) {
            if (curInfo?.isSymbolicLink()) {
              await removeSymlinkOrJunction(cachedPath).catch(() => undefined)
            } else if (curInfo !== undefined && process.platform === 'win32') {
              await chmod(cachedPath, 0o644).catch(() => undefined)
            }
            const tmp = `${cachedPath}.${randomBytes(4).toString('hex')}.tmp`
            await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 })
            try {
              await renameWithRetry(tmp, cachedPath)
            } catch (error) {
              await makeWritableAndRemove(tmp).catch(() => undefined)
              throw error
            }
            await makeReadOnly(cachedPath)
          }
        })
        this.onDemandWriteChain = writeOp.catch(() => undefined)
        await writeOp
        if (this.disposed || disposeSignal.aborted) {
          throw new Error('aborted')
        }

        const sample = bytes.length > PREVIEW_TEXT_MAX_BYTES ? bytes.subarray(0, PREVIEW_TEXT_MAX_BYTES) : bytes
        return {
          spaceId: space.id,
          slug: space.slug,
          relPath: entry.relPath,
          localPath: normalizePosixPath(cachedPath),
          mimeType,
          sizeBytes: bytes.byteLength,
          ...(entry.version !== undefined ? { version: entry.version } : {}),
          sample,
          totalBytes: bytes.byteLength,
        }
      })()
      flight = created
      this.inFlightOnDemand.add(created)
      this.inFlightOnDemandByKey.set(dedupeKey, created)
      void created.finally(() => {
        this.inFlightOnDemand.delete(created)
        if (this.inFlightOnDemandByKey.get(dedupeKey) === created) {
          this.inFlightOnDemandByKey.delete(dedupeKey)
        }
      }).catch(() => undefined)
    }

    const shared = await waitWithAbort(flight, params.signal)
    const signalAfterFlight = params.signal
    if (this.disposed || signalAfterFlight?.aborted === true) {
      throw signalAfterFlight?.aborted === true ? abortReasonError(signalAfterFlight) : new Error('aborted')
    }
    const isBinary = isBinaryDocument(shared.sample, shared.mimeType, shared.relPath)
    const fullText = isBinary ? '' : shared.sample.toString('utf8')
    const truncated = !isBinary && (fullText.length > maxChars || shared.totalBytes > PREVIEW_TEXT_MAX_BYTES)
    return {
      spaceId: shared.spaceId,
      slug: shared.slug,
      relPath: shared.relPath,
      localPath: shared.localPath,
      synced: false,
      mimeType: shared.mimeType,
      sizeBytes: shared.sizeBytes,
      ...(shared.version !== undefined ? { version: shared.version } : {}),
      content: truncated ? fullText.slice(0, maxChars) : fullText,
      truncated,
      isBinary,
    }
  }

  private normalizeSafeRelPath(rawRelPath: string): string {
    const cleaned = normalizePosixPath(rawRelPath).replace(/^\/+/, '')
    if (cleaned === '' || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) {
      throw new Error('invalid document path')
    }
    const parts = cleaned.split('/')
    if (parts.some(part => part === '' || part === '.' || part === '..')) {
      throw new Error('invalid document path')
    }
    return parts.join('/')
  }

  private async fetchManifest(spaceId: string, signal?: AbortSignal): Promise<ManifestResponse> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/manifest`,
      { method: 'GET' },
      signal,
    )
    if (!res.ok) {
      await this.cancelBody(res)
      throw Object.assign(new Error(`manifest request failed (${res.status})`), { status: res.status })
    }
    return await readJsonCapped<ManifestResponse>(res, MANIFEST_MAX_BYTES, 'knowledge manifest')
  }

  private async fetchBlobBytes(sha256: string, maxBytes: number, signal?: AbortSignal, meta?: PreviewErrorMeta): Promise<Buffer> {
    if (!isValidSha256(sha256)) throw new Error('invalid blob sha256')
    const res = await this.fetchWithAuth(
      `/v1/knowledge/blobs/${encodeURIComponent(sha256)}`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    if (!res.ok) {
      await this.cancelBody(res)
      throw Object.assign(new Error(`blob request failed (${res.status})`), { status: res.status })
    }
    const contentLengthHeader = res.headers.get('content-length')
    if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
      const declared = Number(contentLengthHeader.trim())
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => undefined)
        throw createTooLargeError({ ...meta, sizeBytes: declared })
      }
    }
    if (res.body === null) {
      const arrayBuf = await res.arrayBuffer()
      if (arrayBuf.byteLength > maxBytes) {
        throw createTooLargeError({ ...meta, sizeBytes: arrayBuf.byteLength })
      }
      const buf = Buffer.from(arrayBuf)
      const digest = createHash('sha256').update(buf).digest('hex')
      if (digest !== sha256) throw new Error(`blob sha256 mismatch: expected ${sha256}, got ${digest}`)
      return buf
    }
    const reader = res.body.getReader()
    const hash = createHash('sha256')
    const chunks: Buffer[] = []
    let totalBytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw createTooLargeError({ ...meta, sizeBytes: totalBytes })
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      hash.update(chunk)
      chunks.push(chunk)
    }
    const digest = hash.digest('hex')
    if (digest !== sha256) throw new Error(`blob sha256 mismatch: expected ${sha256}, got ${digest}`)
    return Buffer.concat(chunks, totalBytes)
  }

  private async readLocalSpaceFile(slug: string, relPath: string, maxBytes: number): Promise<Buffer | undefined> {
    if (!isValidSlug(slug)) return undefined
    let candidate: string
    try {
      candidate = this.safeSpaceFilePath(slug, relPath)
    } catch {
      return undefined
    }
    const spaceRoot = resolve(this.knowledgeDir, slug)
    try {
      const realRoot = realpathSync(spaceRoot)
      const realCandidate = realpathSync(candidate)
      if (!isInsideDir(realRoot, realCandidate)) return undefined
      const info = lstatSync(candidate)
      if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return undefined
      const openFlags = process.platform === 'win32'
        ? constants.O_RDONLY
        : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const fh = await open(candidate, openFlags)
      try {
        const fhStat = await fh.stat()
        if (!fhStat.isFile() || fhStat.size > maxBytes) return undefined
        return await fh.readFile()
      } finally {
        await fh.close().catch(() => undefined)
      }
    } catch {
      return undefined
    }
  }

  async listSpaceTree(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceTree> {
    const space = this.snapshot.spaces.find(s => s.id === spaceId)
    if (space === undefined) throw new Error('kb_forbidden')
    try {
      const manifest = await this.fetchManifest(spaceId, signal)
      const folders = normalizeFolderList(manifest.folders)
      this.updateSpaceState(space.id, { folders: folders.length > 0 ? folders : undefined })
      const documents = (manifest.documents ?? [])
        .map((doc): KnowledgeDocumentItem => ({
          id: doc.id,
          spaceId: space.id,
          slug: manifest.slug || space.slug,
          relPath: doc.relPath,
          name: doc.relPath.split('/').at(-1) ?? doc.relPath,
          title: doc.title || (doc.relPath.split('/').at(-1) ?? doc.relPath),
          sizeBytes: doc.sizeBytes,
          version: doc.version,
          ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
          mimeType: doc.mimeType,
          sha256: doc.sha256,
          updatedAt: doc.updatedAt,
          tags: Array.isArray(doc.tags) ? doc.tags : [],
        }))
        .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
      return { documents, folders }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof Error && error.name === 'AbortError') throw error
      const status = (error as { status?: number }).status
      if (status === 401 || status === 403) throw error
      const ledSpace = this.readLedgerSync().spaces[spaceId]
      if (ledSpace !== undefined && (Object.keys(ledSpace.files).length > 0 || (ledSpace.folders?.length ?? 0) > 0)) {
        const documents = Object.values(ledSpace.files)
          .map((file): KnowledgeDocumentItem => ({
            id: file.id,
            spaceId: space.id,
            slug: space.slug,
            relPath: file.relPath,
            name: file.relPath.split('/').at(-1) ?? file.relPath,
            title: file.relPath.split('/').at(-1) ?? file.relPath,
            sizeBytes: file.sizeBytes,
            version: file.version,
            ...(file.docRevision !== undefined ? { docRevision: file.docRevision } : {}),
            mimeType: file.mimeType,
            sha256: file.sha256,
            updatedAt: Number.isFinite(file.mtimeMs) ? new Date(file.mtimeMs).toISOString() : new Date(0).toISOString(),
            tags: [],
          }))
          .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
        return { documents, folders: normalizeFolderList(ledSpace.folders) }
      }
      throw error
    }
  }

  async listSpaceDocuments(spaceId: string, signal?: AbortSignal): Promise<KnowledgeDocumentItem[]> {
    const tree = await this.listSpaceTree(spaceId, signal)
    return tree.documents
  }

  private async resolveDocumentSource(
    space: KnowledgeSpaceState,
    relPath: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ meta: { relPath: string; fileName: string; mimeType: string; sizeBytes: number; version?: number; sha256: string }; bytes: Buffer }> {
    const ledger = this.readLedgerSync()
    const ledSpace = ledger.spaces[space.id]
    const ledFile = ledSpace !== undefined ? ledSpace.files[relPath] : undefined
    if (ledFile !== undefined) {
      const meta: PreviewErrorMeta = { mimeType: ledFile.mimeType, sizeBytes: ledFile.sizeBytes, version: ledFile.version }
      if (ledFile.sizeBytes > maxBytes) {
        throw createTooLargeError(meta)
      }
      const localBytes = await this.readLocalSpaceFile(space.slug, relPath, maxBytes)
      if (localBytes !== undefined) {
        return {
          meta: {
            relPath,
            fileName: relPath.split('/').at(-1) ?? relPath,
            mimeType: ledFile.mimeType || 'application/octet-stream',
            sizeBytes: localBytes.byteLength,
            version: ledFile.version,
            sha256: ledFile.sha256,
          },
          bytes: localBytes,
        }
      }
      const remoteBytes = await this.fetchBlobBytes(ledFile.sha256, maxBytes, signal, meta)
      return {
        meta: {
          relPath,
          fileName: relPath.split('/').at(-1) ?? relPath,
          mimeType: ledFile.mimeType || 'application/octet-stream',
          sizeBytes: remoteBytes.byteLength,
          version: ledFile.version,
          sha256: ledFile.sha256,
        },
        bytes: remoteBytes,
      }
    }
    const manifest = await this.fetchManifest(space.id, signal)
    const entry = (manifest.documents ?? []).find(doc => doc.relPath === relPath)
    if (entry === undefined) throw new Error('document not found')
    const meta: PreviewErrorMeta = { mimeType: entry.mimeType, sizeBytes: entry.sizeBytes, version: entry.version }
    if (entry.sizeBytes > maxBytes) {
      throw createTooLargeError(meta)
    }
    const remoteBytes = await this.fetchBlobBytes(entry.sha256, maxBytes, signal, meta)
    return {
      meta: {
        relPath: entry.relPath,
        fileName: entry.relPath.split('/').at(-1) ?? entry.relPath,
        mimeType: entry.mimeType || 'application/octet-stream',
        sizeBytes: remoteBytes.byteLength,
        version: entry.version,
        sha256: entry.sha256,
      },
      bytes: remoteBytes,
    }
  }

  async previewDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
    const space = this.snapshot.spaces.find(s => s.id === spaceId)
    if (space === undefined) throw new Error('kb_forbidden')
    const relPath = this.normalizeSafeRelPath(rawRelPath)
    const fileName = relPath.split('/').at(-1) ?? relPath
    const dot = fileName.lastIndexOf('.')
    const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : ''
    const ledgerEntry = this.readLedgerSync().spaces[spaceId]?.files[relPath]
    const buildUnsupported = (mimeType: string, sizeBytes: number, version: number | undefined, reason: 'too_large' | 'binary'): KnowledgeDocumentPreview => ({
      kind: 'unsupported',
      fileName,
      relPath,
      mimeType,
      sizeBytes,
      ...(version !== undefined ? { version } : {}),
      reason,
    })
    const metaFromError = (error: unknown, fallbackMime: string): { mimeType: string; sizeBytes: number; version?: number } => {
      const meta = (error as { meta?: PreviewErrorMeta }).meta
      return {
        mimeType: meta?.mimeType ?? ledgerEntry?.mimeType ?? fallbackMime,
        sizeBytes: meta?.sizeBytes ?? ledgerEntry?.sizeBytes ?? 0,
        version: meta?.version ?? ledgerEntry?.version,
      }
    }

    if (ext === '.pdf') {
      try {
        const { meta, bytes } = await this.resolveDocumentSource(space, relPath, PREVIEW_PDF_MAX_BYTES, signal)
        if (!matchesPdfMagic(bytes)) {
          return buildUnsupported(meta.mimeType, meta.sizeBytes, meta.version, 'binary')
        }
        return {
          kind: 'pdf',
          fileName: meta.fileName,
          relPath: meta.relPath,
          mimeType: 'application/pdf',
          sizeBytes: meta.sizeBytes,
          ...(meta.version !== undefined ? { version: meta.version } : {}),
          dataUrl: `data:application/pdf;base64,${bytes.toString('base64')}`,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          const info = metaFromError(error, 'application/pdf')
          return buildUnsupported(info.mimeType, info.sizeBytes, info.version, 'too_large')
        }
        throw error
      }
    }

    const imageMime = PREVIEW_IMAGE_MIMES[ext]
    if (imageMime !== undefined) {
      try {
        const { meta, bytes } = await this.resolveDocumentSource(space, relPath, PREVIEW_IMAGE_MAX_BYTES, signal)
        if (!matchesImageMagic(ext, bytes)) {
          return buildUnsupported(meta.mimeType, meta.sizeBytes, meta.version, 'binary')
        }
        return {
          kind: 'image',
          fileName: meta.fileName,
          relPath: meta.relPath,
          mimeType: imageMime,
          sizeBytes: meta.sizeBytes,
          ...(meta.version !== undefined ? { version: meta.version } : {}),
          dataUrl: `data:${imageMime};base64,${bytes.toString('base64')}`,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          const info = metaFromError(error, imageMime)
          return buildUnsupported(info.mimeType, info.sizeBytes, info.version, 'too_large')
        }
        throw error
      }
    }

    if (PREVIEW_TEXT_EXTS.has(ext) || ext === '') {
      try {
        const { meta, bytes } = await this.resolveDocumentSource(space, relPath, PREVIEW_TEXT_MAX_BYTES, signal)
        const text = bytes.toString('utf8')
        const kind: KnowledgeDocumentPreview['kind'] = (ext === '.md' || ext === '.markdown')
          ? 'markdown'
          : (ext === '.csv' || ext === '.tsv')
            ? 'csv'
            : 'text'
        return {
          kind,
          fileName: meta.fileName,
          relPath: meta.relPath,
          mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes,
          ...(meta.version !== undefined ? { version: meta.version } : {}),
          text,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          const info = metaFromError(error, 'text/plain')
          return buildUnsupported(info.mimeType, info.sizeBytes, info.version, 'too_large')
        }
        throw error
      }
    }

    if (ledgerEntry !== undefined) {
      return buildUnsupported(ledgerEntry.mimeType || 'application/octet-stream', ledgerEntry.sizeBytes, ledgerEntry.version, 'binary')
    }
    const manifest = await this.fetchManifest(space.id, signal)
    const entry = (manifest.documents ?? []).find(doc => doc.relPath === relPath)
    if (entry === undefined) throw new Error('document not found')
    return buildUnsupported(entry.mimeType || 'application/octet-stream', entry.sizeBytes, entry.version, 'binary')
  }

  async downloadDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
    const space = this.snapshot.spaces.find(s => s.id === spaceId)
    if (space === undefined) throw new Error('kb_forbidden')
    const relPath = this.normalizeSafeRelPath(rawRelPath)
    const { meta, bytes } = await this.resolveDocumentSource(space, relPath, DOWNLOAD_RPC_MAX_BYTES, signal)
    return {
      fileName: meta.fileName,
      relPath: meta.relPath,
      mimeType: meta.mimeType,
      sizeBytes: meta.sizeBytes,
      base64: bytes.toString('base64'),
    }
  }

  async setSubscription(spaceId: string, subscribed: boolean, signal?: AbortSignal): Promise<KnowledgeSnapshot> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/subscription`,
      { method: subscribed ? 'PUT' : 'DELETE' },
      signal,
    )
    await this.cancelBody(res)
    if (!res.ok) throw new Error(`subscription update failed (${res.status})`)
    this.subscriptionOverrides.set(spaceId, subscribed)
    this.snapshot = {
      ...this.snapshot,
      spaces: this.snapshot.spaces.map(s => (s.id === spaceId ? { ...s, subscribed } : s)),
    }
    this.emit()
    return this.syncNow()
  }

  async uploadFileStream(params: {
    spaceId: string
    relPath: string
    title?: string
    note?: string
    filePath: string
    asSubmission: boolean
    signal?: AbortSignal
  }): Promise<{ ok: boolean; id: string }> {
    const openFlags = process.platform === 'win32'
      ? constants.O_RDONLY
      : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const fh = await open(params.filePath, openFlags)
    try {
      const info = await fh.stat()
      if (!info.isFile()) throw new Error('only regular files can be uploaded')
      if (info.size > this.maxFileBytes) throw new Error(`file exceeds limit of ${this.maxFileBytes} bytes`)
      const headers: Record<string, string> = {
        'content-type': 'application/octet-stream',
        'content-length': String(info.size),
        'x-kb-rel-path': encodeURIComponent(params.relPath),
      }
      if (params.title !== undefined) headers['x-kb-title'] = encodeURIComponent(params.title)
      if (params.note !== undefined) headers['x-kb-note'] = encodeURIComponent(params.note)
      if (params.asSubmission) headers['x-kb-space-id'] = encodeURIComponent(params.spaceId)
      const path = params.asSubmission
        ? '/v1/knowledge/submissions'
        : `/v1/knowledge/spaces/${encodeURIComponent(params.spaceId)}/documents`
      const bodyStream = Readable.toWeb(fh.createReadStream()) as unknown as BodyInit
      const res = await this.fetchWithAuth(
        path,
        { method: 'POST', headers, body: bodyStream, duplex: 'half' } as RequestInit,
        params.signal,
        FETCH_UPLOAD_TIMEOUT_MS,
      )
      if (!res.ok) {
        const text = await readTextCapped(res, ERROR_BODY_MAX_BYTES, 'upload error').catch(() => '')
        throw new Error(`upload failed (${res.status}): ${text}`)
      }
      const json = await readJsonCapped<{ id: string }>(res, JSON_META_MAX_BYTES, 'upload response')
      if (!params.asSubmission) {
        await this.removeOnDemandSpaceCache(params.spaceId)
        void this.syncNow({ forceManifest: true })
      }
      return { ok: true, id: json.id }
    } finally {
      await fh.close().catch(() => undefined)
    }
  }

  async deleteDocument(
    spaceId: string,
    docId: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    const headers: Record<string, string> = {}
    if (expected?.expectedVersion !== undefined) headers['x-kb-expected-version'] = String(expected.expectedVersion)
    if (expected?.expectedRevision !== undefined) headers['x-kb-expected-revision'] = String(expected.expectedRevision)
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/documents/${encodeURIComponent(docId)}`,
      { method: 'DELETE', ...(Object.keys(headers).length > 0 ? { headers } : {}) },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'delete failed'))
    await this.cancelBody(res)
    await this.removeOnDemandSpaceCache(spaceId)
    void this.syncNow({ forceManifest: true })
    return { ok: true }
  }

  async listSubmissions(spaceId?: string, signal?: AbortSignal): Promise<KnowledgeSubmissionView[]> {
    const path = spaceId !== undefined && spaceId !== ''
      ? `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/submissions`
      : '/v1/knowledge/submissions'
    const res = await this.fetchWithAuth(path, { method: 'GET' }, signal)
    if (!res.ok) {
      await this.cancelBody(res)
      throw new Error(`list submissions failed (${res.status})`)
    }
    const data = await readJsonCapped<{ submissions?: KnowledgeSubmissionView[] }>(res, JSON_META_MAX_BYTES, 'knowledge submissions')
    return data.submissions ?? []
  }

  async reviewSubmission(submissionId: string, decision: 'approve' | 'reject', reviewNote?: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/review`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision, ...(reviewNote !== undefined ? { reviewNote } : {}) }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'review failed'))
    await this.cancelBody(res)
    if (decision === 'approve') void this.syncNow({ forceManifest: true })
    return { ok: true }
  }

  async previewSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/preview`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    const relPath = decodeHeaderValue(res.headers.get('x-kb-rel-path')) ?? submissionId
    const fileName = relPath.split('/').at(-1) ?? relPath
    const headerSize = Number(res.headers.get('x-kb-size-bytes') ?? '0')
    const declaredSize = Number.isFinite(headerSize) && headerSize >= 0 ? headerSize : 0
    const mimeHeader = res.headers.get('x-kb-mime-type') ?? res.headers.get('content-type') ?? 'application/octet-stream'
    const mimeBase = mimeHeader.split(';')[0]?.trim().toLowerCase() ?? 'application/octet-stream'

    if (res.status === 413 || res.status === 415) {
      await this.cancelBody(res)
      return {
        kind: 'unsupported',
        fileName,
        relPath,
        mimeType: mimeBase,
        sizeBytes: declaredSize,
        reason: res.status === 413 ? 'too_large' : 'binary',
      }
    }
    if (!res.ok) {
      throw new Error(await extractErrorMessage(res, 'preview submission failed'))
    }

    const contentType = (res.headers.get('content-type') ?? mimeBase).split(';')[0]?.trim().toLowerCase() ?? 'application/octet-stream'
    const dot = fileName.lastIndexOf('.')
    const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : ''

    if (contentType === 'application/pdf' || ext === '.pdf') {
      try {
        const bytes = await readBinaryCapped(res, PREVIEW_PDF_MAX_BYTES)
        if (!matchesPdfMagic(bytes)) {
          return { kind: 'unsupported', fileName, relPath, mimeType: contentType, sizeBytes: bytes.byteLength, reason: 'binary' }
        }
        return {
          kind: 'pdf',
          fileName,
          relPath,
          mimeType: 'application/pdf',
          sizeBytes: bytes.byteLength,
          dataUrl: `data:application/pdf;base64,${bytes.toString('base64')}`,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          return { kind: 'unsupported', fileName, relPath, mimeType: 'application/pdf', sizeBytes: declaredSize, reason: 'too_large' }
        }
        throw error
      }
    }

    const imageMime = PREVIEW_IMAGE_MIMES[ext] ?? (contentType.startsWith('image/') && contentType !== 'image/svg+xml' ? contentType : undefined)
    if (imageMime !== undefined) {
      try {
        const bytes = await readBinaryCapped(res, PREVIEW_IMAGE_MAX_BYTES)
        return {
          kind: 'image',
          fileName,
          relPath,
          mimeType: imageMime,
          sizeBytes: bytes.byteLength,
          dataUrl: `data:${imageMime};base64,${bytes.toString('base64')}`,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          return { kind: 'unsupported', fileName, relPath, mimeType: imageMime, sizeBytes: declaredSize, reason: 'too_large' }
        }
        throw error
      }
    }

    try {
      const bytes = await readBinaryCapped(res, PREVIEW_TEXT_MAX_BYTES)
      const text = bytes.toString('utf8')
      const kind: KnowledgeDocumentPreview['kind'] = (ext === '.md' || ext === '.markdown')
        ? 'markdown'
        : (ext === '.csv' || ext === '.tsv')
          ? 'csv'
          : 'text'
      return {
        kind,
        fileName,
        relPath,
        mimeType: contentType,
        sizeBytes: bytes.byteLength,
        text,
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'kb_file_too_large') {
        return { kind: 'unsupported', fileName, relPath, mimeType: contentType, sizeBytes: declaredSize, reason: 'too_large' }
      }
      throw error
    }
  }

  async downloadSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/download`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'download submission failed'))
    const relPath = decodeHeaderValue(res.headers.get('x-kb-rel-path')) ?? submissionId
    const fileName = relPath.split('/').at(-1) ?? relPath
    const mimeType = (res.headers.get('x-kb-mime-type') ?? res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]?.trim() || 'application/octet-stream'
    const bytes = await readBinaryCapped(res, DOWNLOAD_RPC_MAX_BYTES)
    return {
      fileName,
      relPath,
      mimeType,
      sizeBytes: bytes.byteLength,
      base64: bytes.toString('base64'),
    }
  }

  async stageSubmissionForOpen(submissionId: string, signal?: AbortSignal): Promise<KnowledgeStagedSubmissionFile> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/download`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'download submission failed'))
    const relPath = decodeHeaderValue(res.headers.get('x-kb-rel-path')) ?? submissionId
    const rawFileName = relPath.split('/').at(-1) ?? 'submission.bin'
    const sanitizedRaw = rawFileName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_') || 'submission.bin'
    const lastDot = sanitizedRaw.lastIndexOf('.')
    const hasExt = lastDot > 0 && lastDot < sanitizedRaw.length - 1 && (sanitizedRaw.length - lastDot) <= 24
    const ext = hasExt ? sanitizedRaw.slice(lastDot) : ''
    const stemLimit = Math.max(1, 120 - ext.length)
    const baseFileName = hasExt
      ? `${sanitizedRaw.slice(0, lastDot).slice(0, stemLimit)}${ext}`
      : sanitizedRaw.slice(0, 120)
    const safeDirectOpen = isSafeDirectOpenExtension(baseFileName) && isSafeDirectOpenExtension(rawFileName)
    const safeFileName = safeDirectOpen ? baseFileName : `${baseFileName}.download`
    const bytes = await readBinaryCapped(res, this.maxFileBytes)
    mkdirSync(this.reviewCacheDir, { recursive: true, mode: 0o700 })
    this.pruneReviewCache(bytes.byteLength)
    const safeId = submissionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
    const stagedPath = join(this.reviewCacheDir, `${safeId}-${safeFileName}`)
    if (!isInsideDir(this.reviewCacheDir, stagedPath)) {
      throw new Error('invalid submission filename')
    }
    const existing = await lstat(stagedPath).catch(() => undefined)
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        await removeSymlinkOrJunction(stagedPath)
      } else if (existing.isDirectory()) {
        throw new Error('invalid submission filename')
      }
    }
    const tmpPath = `${stagedPath}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(tmpPath, bytes, { flag: 'wx', mode: 0o600 })
    try {
      await renameWithRetry(tmpPath, stagedPath)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
    return {
      path: normalizePosixPath(stagedPath),
      fileName: rawFileName,
      relPath,
      sizeBytes: bytes.byteLength,
      safeDirectOpen,
    }
  }

  async withdrawSubmission(submissionId: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}`,
      { method: 'DELETE' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'withdraw submission failed'))
    await this.cancelBody(res)
    return { ok: true }
  }

  async createFolder(spaceId: string, rawPath: string, signal?: AbortSignal): Promise<{ path: string; created: boolean }> {
    const cleanPath = this.normalizeSafeRelPath(rawPath)
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folders`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: cleanPath }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'create folder failed'))
    const data = await readJsonCapped<{ path: string; created: boolean }>(res, JSON_META_MAX_BYTES, 'create folder')
    await this.removeOnDemandSpaceCache(spaceId)
    await this.syncNow({ forceManifest: true })
    return data
  }

  private assertAccessibleSpaceId(spaceId: string): void {
    if (!SAFE_SPACE_ID_RE.test(spaceId) || !this.snapshot.spaces.some(s => s.id === spaceId)) {
      throw new Error('kb_forbidden')
    }
  }

  async renameFolder(
    spaceId: string,
    fromPrefix: string,
    toPrefix: string,
    targetSpaceId?: string,
    signal?: AbortSignal,
  ): Promise<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }> {
    this.assertAccessibleSpaceId(spaceId)
    const cleanFromPrefix = this.normalizeSafeRelPath(fromPrefix)
    const cleanToPrefix = this.normalizeSafeRelPath(toPrefix)
    const trimmedTarget = typeof targetSpaceId === 'string' ? targetSpaceId.trim() : ''
    const cleanTarget = trimmedTarget !== '' && trimmedTarget !== spaceId ? trimmedTarget : undefined
    if (cleanTarget !== undefined) {
      this.assertAccessibleSpaceId(cleanTarget)
    }
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folders/rename`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromPrefix: cleanFromPrefix,
          toPrefix: cleanToPrefix,
          ...(cleanTarget !== undefined ? { targetSpaceId: cleanTarget } : {}),
        }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'rename folder failed'))
    const data = await readJsonCapped<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }>(res, JSON_META_MAX_BYTES, 'rename folder')
    await this.removeOnDemandSpaceCache(spaceId)
    if (cleanTarget !== undefined) await this.removeOnDemandSpaceCache(cleanTarget)
    await this.syncNow({ forceManifest: true }).catch(() => undefined)
    return data
  }

  async deleteFolder(spaceId: string, rawPath: string, recursive = false, signal?: AbortSignal): Promise<{ path: string; deletedDocuments: number; deletedFolders: number }> {
    const cleanPath = this.normalizeSafeRelPath(rawPath)
    const params = new URLSearchParams({ path: cleanPath })
    if (recursive) params.set('recursive', '1')
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folders?${params.toString()}`,
      { method: 'DELETE' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'delete folder failed'))
    const data = await readJsonCapped<{ path: string; deletedDocuments: number; deletedFolders: number }>(res, JSON_META_MAX_BYTES, 'delete folder')
    await this.removeOnDemandSpaceCache(spaceId)
    await this.syncNow({ forceManifest: true }).catch(() => undefined)
    return data
  }

  async moveDocument(
    spaceId: string,
    docId: string,
    nextRelPath: string,
    targetSpaceId?: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    this.assertAccessibleSpaceId(spaceId)
    const cleanRelPath = this.normalizeSafeRelPath(nextRelPath)
    const trimmedTarget = typeof targetSpaceId === 'string' ? targetSpaceId.trim() : ''
    const cleanTarget = trimmedTarget !== '' && trimmedTarget !== spaceId ? trimmedTarget : undefined
    if (cleanTarget !== undefined) {
      this.assertAccessibleSpaceId(cleanTarget)
    }
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/documents/${encodeURIComponent(docId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          relPath: cleanRelPath,
          ...(cleanTarget !== undefined ? { targetSpaceId: cleanTarget } : {}),
          ...(expected?.expectedVersion !== undefined ? { expectedVersion: expected.expectedVersion } : {}),
          ...(expected?.expectedRevision !== undefined ? { expectedRevision: expected.expectedRevision } : {}),
        }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'move document failed'))
    await this.cancelBody(res)
    await this.removeOnDemandSpaceCache(spaceId)
    if (cleanTarget !== undefined) await this.removeOnDemandSpaceCache(cleanTarget)
    await this.syncNow({ forceManifest: true }).catch(() => undefined)
    return { ok: true }
  }

  async listSpaceMembers(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceMemberItem[]> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`,
      { method: 'GET' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'list space members failed'))
    const data = await readJsonCapped<{ members?: KnowledgeSpaceMemberItem[] }>(res, JSON_META_MAX_BYTES, 'space members')
    return data.members ?? []
  }

  async listFolderPermissions(spaceId: string, signal?: AbortSignal): Promise<KnowledgeFolderPermissionItem[]> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folder-permissions`,
      { method: 'GET' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'list folder permissions failed'))
    const data = await readJsonCapped<{ permissions?: KnowledgeFolderPermissionItem[] }>(res, JSON_META_MAX_BYTES, 'folder permissions')
    return data.permissions ?? []
  }

  async setFolderSharers(spaceId: string, pathPrefix: string, userIds: string[], signal?: AbortSignal): Promise<{ ok: boolean }> {
    const cleanPrefix = this.normalizeSafeRelPath(pathPrefix)
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folder-permissions`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pathPrefix: cleanPrefix, userIds }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'set folder sharers failed'))
    await this.cancelBody(res)
    await this.syncNow({ forceManifest: true })
    return { ok: true }
  }

  async getOrgPicker(signal?: AbortSignal): Promise<KnowledgeOrgPickerData> {
    const res = await this.fetchWithAuth('/v1/knowledge/org-picker', { method: 'GET' }, signal)
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'load organization targets failed'))
    const data = await readJsonCapped<Partial<KnowledgeOrgPickerData>>(res, JSON_META_MAX_BYTES, 'org picker')
    return {
      departments: Array.isArray(data.departments) ? data.departments : [],
      users: Array.isArray(data.users) ? data.users : [],
      crossDeptAllowed: data.crossDeptAllowed === true,
      ...(typeof data.selfUserId === 'string' && data.selfUserId !== '' ? { selfUserId: data.selfUserId } : {}),
    }
  }

  async createSpace(
    payload: CreateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
    const res = await this.fetchWithAuth(
      '/v1/knowledge/spaces',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: payload.name,
          slug: payload.slug,
          spaceType: 'project',
          ...(payload.description !== undefined ? { description: payload.description } : {}),
          ...(payload.syncPolicy !== undefined ? { syncPolicy: payload.syncPolicy } : {}),
          ...(payload.allowContributions !== undefined ? { allowContributions: payload.allowContributions } : {}),
          ...(payload.initialMembers !== undefined ? { initialMembers: payload.initialMembers } : {}),
        }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'create space failed'))
    const data = await readJsonCapped<{ space: ServerSpaceSummaryResponse; creationPolicy?: KnowledgeCreationPolicy }>(
      res,
      JSON_META_MAX_BYTES,
      'create space',
    )
    const refreshed = await this.refreshCatalogFromServer(signal, { soft: true })
    if (!refreshed.ok) {
      const disk = this.readDesiredCatalogFromDisk()
      const current = this.readDesiredCatalog()
      const nextSpace = this.toDesiredSpaceSummary(data.space)
      const nextList = [...current.spaces.filter(s => s.id !== nextSpace.id), nextSpace]
      this.serverCatalogOverlay = {
        baseDesiredHash: disk.hash,
        spaces: nextList,
        ...(data.creationPolicy !== undefined
          ? { creationPolicy: data.creationPolicy }
          : current.creationPolicy !== undefined
            ? { creationPolicy: current.creationPolicy }
            : {}),
      }
      this.refreshSpacesFromDesired()
    }
    const snapshot = await this.syncNow({ forceManifest: true, skipCatalogRefresh: true })
    const resolvedSpace = snapshot.spaces.find(s => s.id === data.space.id) ?? {
      id: data.space.id,
      slug: data.space.slug,
      name: data.space.name,
      ...(data.space.description !== undefined ? { description: data.space.description } : {}),
      spaceType: data.space.spaceType ?? 'project',
      isManager: true,
      permission: data.space.permission,
      syncPolicy: data.space.effectiveSyncMode ?? data.space.syncPolicy,
      subscribed: data.space.subscribed,
      ...(data.space.allowContributions !== undefined ? { allowContributions: data.space.allowContributions } : {}),
      status: 'idle' as const,
      fileCount: 0,
      totalBytes: 0,
      syncedFiles: 0,
    }
    return { space: resolvedSpace, snapshot }
  }

  async updateSpace(
    spaceId: string,
    patch: UpdateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'update space failed'))
    const data = await readJsonCapped<{ space?: ServerSpaceSummaryResponse }>(res, JSON_META_MAX_BYTES, 'update space')
    const refreshed = await this.refreshCatalogFromServer(signal, { soft: true })
    if (!refreshed.ok && data.space !== undefined) {
      const disk = this.readDesiredCatalogFromDisk()
      const current = this.readDesiredCatalog()
      const nextSpace = this.toDesiredSpaceSummary(data.space)
      this.serverCatalogOverlay = {
        baseDesiredHash: disk.hash,
        spaces: current.spaces.map(s => (s.id === spaceId ? nextSpace : s)),
        ...(current.creationPolicy !== undefined ? { creationPolicy: current.creationPolicy } : {}),
      }
      this.refreshSpacesFromDesired()
    }
    const snapshot = await this.syncNow({ forceManifest: true, skipCatalogRefresh: refreshed.ok || data.space !== undefined })
    const resolvedSpace = snapshot.spaces.find(s => s.id === spaceId)
    if (resolvedSpace === undefined) throw new Error('knowledge space not found after update')
    return { space: resolvedSpace, snapshot }
  }

  async archiveSpace(spaceId: string, signal?: AbortSignal): Promise<{ ok: boolean; snapshot: KnowledgeSnapshot }> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/archive`,
      { method: 'POST' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'archive space failed'))
    const data = await readJsonCapped<{ ok?: boolean; creationPolicy?: KnowledgeCreationPolicy }>(
      res,
      JSON_META_MAX_BYTES,
      'archive space',
    )
    const refreshed = await this.refreshCatalogFromServer(signal, { soft: true })
    if (!refreshed.ok) {
      const disk = this.readDesiredCatalogFromDisk()
      const current = this.readDesiredCatalog()
      this.serverCatalogOverlay = {
        baseDesiredHash: disk.hash,
        spaces: current.spaces.filter(s => s.id !== spaceId),
        ...(data.creationPolicy !== undefined
          ? { creationPolicy: data.creationPolicy }
          : current.creationPolicy !== undefined
            ? { creationPolicy: current.creationPolicy }
            : {}),
      }
      this.refreshSpacesFromDesired()
    }
    const snapshot = await this.syncNow({ forceManifest: true, skipCatalogRefresh: true })
    return { ok: true, snapshot }
  }

  async updateSpaceMembers(
    spaceId: string,
    members: KnowledgeSpaceMemberWriteItem[],
    signal?: AbortSignal,
  ): Promise<KnowledgeSpaceMemberItem[]> {
    const res = await this.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ members }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'update space members failed'))
    const data = await readJsonCapped<{ members?: KnowledgeSpaceMemberItem[] }>(
      res,
      JSON_META_MAX_BYTES,
      'update space members',
    )
    await this.syncNow({ forceManifest: true })
    return data.members ?? []
  }
}
