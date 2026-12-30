/**
 * Enterprise knowledge base storage, ACL, CAS blobs, streaming upload/download,
 * safe preview classification, submission workflow, device tokens, and delayed GC.
 * @module @dsmatrix/server/knowledge-store
 */

import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { KB_RUN_TOKEN_PREFIX, KB_SLUG, KB_SPACE_TYPES, normalizeFolderPrefix as normalizeProtocolFolderPrefix, normalizeKnowledgeLibrary, type KbSpaceType, type KnowledgeLibraryEntry, type KnowledgeLibraryRef, type KnowledgeManifestEntry, type KnowledgeManifestResponse, type KnowledgeSearchHit, type KnowledgeSearchResponse, type KnowledgeSpaceChangesResponse, type KnowledgeSpaceSummary, type KnowledgeSubmissionItem, type ManagedKnowledgeSpace } from '@dsmatrix/protocol'
import type { ServerConfig } from './config.ts'
import { newId, randomToken, sha256, type Sealer } from './crypto.ts'
import { deleteKbDocumentSearch, searchKbDocuments, upsertKbDocumentSearch, type Db, type Param } from './db.ts'
import { HttpError, parseSingleRange, type ParsedRange } from './http.ts'
import { extractSearchableText } from './kb-text-extract.ts'

export { parseSingleRange, type ParsedRange }
import type { Store, User } from './store.ts'

export const KB_TOKEN_PREFIX = 'kb-dsmatrix-'
export const KB_TOKEN_CREDENTIAL_REF = 'DSMATRIX_KB_TOKEN'
const DAY_MS = 86_400_000
const KB_DEVICE_TOKEN_TTL_MS = 30 * DAY_MS
export const KB_DEVICE_TOKEN_RENEW_BEFORE_MS = DAY_MS
const HOUR_MS = 3_600_000
const BLOB_GC_GRACE_MS = HOUR_MS
const TMP_ORPHAN_AGE_MS = BLOB_GC_GRACE_MS
const MIN_VOLUME_FREE_BYTES = 64 * 1024 * 1024
const CHUNKED_RESERVE_MIN_STEP_BYTES = 256 * 1024
const CHUNKED_RESERVE_MAX_STEP_BYTES = 16 * 1024 * 1024
const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024
const SUBMISSION_USER_PENDING_MAX = 10
const SUBMISSION_USER_PENDING_BYTES_MAX = 500 * 1024 * 1024
const SUBMISSION_TENANT_PENDING_MAX = 100
const MAX_ACTIVE_SPACES = 200
const MAX_DOCUMENTS_PER_SPACE = 50_000
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\..*)?)?$/i
const WINDOWS_INVALID_CHARS_RE = /[<>:"|?*]/
const SHA256_RE = /^[0-9a-f]{64}$/
const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])

function escapeLike(value: string): string {
  return value.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export type KbAccessPermission = 'read' | 'maintain' | 'manage'

export function permRank(permission: KbAccessPermission): number {
  if (permission === 'manage') return 3
  if (permission === 'maintain') return 2
  return 1
}

export function collectDepartmentSubtreeIds(
  departments: ReadonlyArray<{ id: string; parent_id: string | null }>,
  rootDeptId: string | null,
): Set<string> {
  const allowed = new Set<string>()
  if (rootDeptId === null || rootDeptId === '') return allowed
  const childrenByParent = new Map<string, string[]>()
  for (const dep of departments) {
    if (dep.parent_id === null) continue
    let list = childrenByParent.get(dep.parent_id)
    if (list === undefined) {
      list = []
      childrenByParent.set(dep.parent_id, list)
    }
    list.push(dep.id)
  }
  allowed.add(rootDeptId)
  const stack: string[] = [rootDeptId]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (cur === undefined) continue
    const children = childrenByParent.get(cur)
    if (children === undefined) continue
    for (const childId of children) {
      if (!allowed.has(childId)) {
        allowed.add(childId)
        stack.push(childId)
      }
    }
  }
  return allowed
}

export interface KbStorageVolumeInfo {
  path: string
  totalBytes: number
  freeBytes: number
  usedBytes: number
  warning: boolean
}

export interface BlobStorage {
  ensureRoot(): Promise<void>
  blobPath(digest: string): string
  statVolume(): Promise<KbStorageVolumeInfo | undefined>
}

function createLocalBlobStorage(rootBase: string, tenantRoot: string): BlobStorage {
  function blobPath(digest: string): string {
    if (!SHA256_RE.test(digest)) throw new HttpError(400, 'invalid_sha256', 'invalid blob sha256')
    return join(tenantRoot, digest.slice(0, 2), digest + '.bin')
  }

  async function ensureRoot(): Promise<void> {
    try {
      await mkdir(tenantRoot, { recursive: true, mode: 0o700 })
    } catch (error) {
      if (isStorageWriteError(error)) {
        console.error('[kb] knowledge storage directory is not writable (' + tenantRoot + '): ' + (error.code ?? error.message) + '; verify DSMATRIX_KNOWLEDGE_DIR and directory permissions')
        throw new HttpError(500, 'kb_storage_unwritable', 'knowledge storage directory is not writable')
      }
      throw error
    }
  }

  async function statVolume(): Promise<KbStorageVolumeInfo | undefined> {
    const candidates = [tenantRoot, rootBase]
    for (const target of candidates) {
      try {
        const fsInfo = await statfs(target)
        const bsize = Number(fsInfo.bsize)
        const totalBytes = Math.max(0, Math.floor(Number(fsInfo.blocks) * bsize))
        const freeBytes = Math.max(0, Math.floor(Number(fsInfo.bavail) * bsize))
        const usedBytes = Math.max(0, totalBytes - freeBytes)
        const threshold = Math.max(1024 ** 3, Math.floor(totalBytes * 0.1))
        return {
          path: target,
          totalBytes,
          freeBytes,
          usedBytes,
          warning: totalBytes > 0 && freeBytes < threshold,
        }
      } catch {
        continue
      }
    }
    return undefined
  }

  return { ensureRoot, blobPath, statVolume }
}

export interface KbSpaceRow {
  id: string
  tenant_id: string
  slug: string
  name: string
  description: string | null
  space_type: KbSpaceType
  sync_policy: 'auto' | 'optional'
  allow_contributions: number
  quota_bytes: number | null
  retention_days: number | null
  manifest_revision: number
  min_incremental_revision?: number
  manifest_hash: string
  created_by: string | null
  created_at: number
  updated_at: number
  archived_at: number | null
  archive_key: string
}

export interface KbFolderRow {
  id: string
  tenant_id: string
  space_id: string
  path: string
  path_lower: string
  created_by: string | null
  created_at: number
  updated_at: number
}

export interface KbPermissionRow {
  id: string
  tenant_id: string
  space_id: string
  target_type: 'tenant' | 'department' | 'user'
  target_id: string
  permission: KbAccessPermission
  created_by: string | null
  created_at: number
  path_prefix: string
  path_prefix_lower: string
  target_account_kind?: 'human' | 'service' | null
}

export interface KbDocumentRow {
  id: string
  tenant_id: string
  space_id: string
  rel_path: string
  rel_path_lower: string
  title: string
  mime_type: string
  sha256: string
  size_bytes: number
  current_version: number
  doc_revision: number
  tags: string
  summary: string | null
  created_by: string | null
  updated_by: string | null
  created_at: number
  updated_at: number
  deleted_at: number | null
  deleted_flag_key: string
}

export interface KbDocumentVersionRow {
  tenant_id: string
  document_id: string
  version: number
  sha256: string
  size_bytes: number
  mime_type: string
  change_note: string | null
  created_by: string | null
  created_at: number
}

export interface KbSubmissionRow {
  id: string
  tenant_id: string
  user_id: string
  space_id: string
  rel_path: string
  title: string
  mime_type: string
  sha256: string
  size_bytes: number
  note: string | null
  status: 'pending' | 'approved' | 'rejected'
  review_note: string | null
  reviewed_by: string | null
  created_at: number
  reviewed_at: number | null
}

export interface KbPermissionInput {
  targetType: 'tenant' | 'department' | 'user'
  targetId: string
  permission: KbAccessPermission
  pathPrefix?: string
}

export interface KnowledgeAccess {
  readPrefixes: string[]
  maintainPrefixes: string[]
  effectiveSyncMode: 'auto' | 'optional'
  hasFolderRules: boolean
  canManage: boolean
  permission?: KbAccessPermission
  sources: Array<{ kind: 'space' | 'folder' | 'file' | 'profile'; targetType?: string; targetId?: string; profileId?: string; profileName?: string; pathPrefix: string; permission: KbAccessPermission }>
}

export interface KbQuotaInfo {
  physicalUsedBytes: number
  logicalActiveBytes: number
  quotaBytes: number
  maxFileBytes: number
  defaultQuotaBytes: number
  defaultMaxFileBytes: number
  blobCount: number
  storageVolume?: KbStorageVolumeInfo
}

export interface KbSpaceAdminView {
  id: string
  slug: string
  name: string
  description: string | null
  spaceType: KbSpaceType
  syncPolicy: 'auto' | 'optional'
  allowContributions: boolean
  quotaBytes: number | null
  retentionDays: number | null
  manifestRevision: number
  manifestHash: string
  fileCount: number
  logicalBytes: number
  reachCount: number
  profileIds: string[]
  createdBy: string | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface KbSpaceMemberView {
  id: string
  name: string
  email?: string
  departmentId: string | null
  departmentName?: string
  spacePermission: KbAccessPermission
  protectedOutOfScope?: boolean
}

export interface KbFolderPermissionView {
  id: string
  pathPrefix: string
  targetType: 'tenant' | 'department' | 'user'
  targetId: string
  targetName?: string
  targetEmail?: string
  departmentName?: string
  permission: KbAccessPermission
}

export interface StagedBlob {
  tmpPath: string
  sha256: string
  sizeBytes: number
  moved: boolean
  finalPath?: string
  ownsFinalPath?: boolean
  committed?: boolean
  releaseReservation?: () => void
}

export interface KbPreviewClassification {
  kind: 'pdf' | 'image' | 'text'
  contentType: string
  frameOptions: 'SAMEORIGIN' | 'DENY'
  csp: string
  maxBytes?: number
}

export interface KbTokenAuth {
  deviceId: string
  userId: string
  person: User
}

export function validateSpaceSlug(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_kb_slug', 'slug must be a string')
  const slug = raw.trim().toLowerCase()
  if (!KB_SLUG.test(slug) || RESERVED_SLUGS.has(slug)) {
    throw new HttpError(400, 'invalid_kb_slug', 'slug must match /^[a-z0-9][a-z0-9-]{0,63}$/ and not be reserved')
  }
  return slug
}

export function normalizeRelPath(raw: unknown): { relPath: string; relPathLower: string } {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_kb_path', 'relPath must be a string')
  const unified = raw.normalize('NFC').replace(/\\/g, '/')
  if (unified.length === 0 || unified.length > 240) {
    throw new HttpError(400, 'invalid_kb_path', 'relPath length must be between 1 and 240 characters')
  }
  if (unified.startsWith('/') || unified.endsWith('/') || hasControlChar(unified) || /^[A-Za-z]:/.test(unified)) {
    throw new HttpError(400, 'invalid_kb_path', 'relPath must be a normalized relative path')
  }
  const parts = unified.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new HttpError(400, 'invalid_kb_path', 'relPath contains empty or traversal segment')
    }
    if (part.trim() !== part || part.endsWith('.')) {
      throw new HttpError(400, 'invalid_kb_path', 'path segment must not start/end with whitespace or end with dot')
    }
    if (WINDOWS_INVALID_CHARS_RE.test(part)) {
      throw new HttpError(400, 'invalid_kb_path', 'path segment contains invalid Windows filename character')
    }
    if (WINDOWS_RESERVED_RE.test(part)) {
      throw new HttpError(400, 'invalid_kb_path', 'path segment uses a reserved Windows device name')
    }
    if (Buffer.byteLength(part, 'utf8') > 255) {
      throw new HttpError(400, 'invalid_kb_path', 'path segment exceeds 255 UTF-8 bytes')
    }
  }
  const relPath = parts.join('/')
  return { relPath, relPathLower: relPath.toLowerCase() }
}

export function normalizeFolderPrefix(raw: string): string {
  try {
    return normalizeProtocolFolderPrefix(raw)
  } catch (error) {
    throw new HttpError(400, 'invalid_kb_path_prefix', error instanceof Error ? error.message : 'invalid pathPrefix')
  }
}

export function matchPathPrefix(relPathLower: string, prefixLower: string): boolean {
  return prefixLower === '' || relPathLower === prefixLower || relPathLower.startsWith(prefixLower + '/')
}

export function reducePrefixes(prefixes: readonly string[]): string[] {
  const ordered = [...new Set(prefixes.map(prefix => prefix.toLowerCase() === '' ? '' : prefix))].sort((a, b) => a.length - b.length || a.localeCompare(b))
  const out: string[] = []
  for (const prefix of ordered) {
    const lower = prefix.toLowerCase()
    if (!out.some(existing => matchPathPrefix(lower, existing.toLowerCase()))) out.push(prefix)
  }
  return out
}

function knowledgeRef(entry: KnowledgeLibraryEntry): KnowledgeLibraryRef {
  return typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
}

function parentPrefixes(relPathLower: string): string[] {
  const parts = relPathLower.split('/')
  const prefixes: string[] = []
  for (let i = 1; i < parts.length; i += 1) {
    prefixes.push(parts.slice(0, i).join('/'))
  }
  return prefixes
}

function normalizeSpaceType(raw: unknown): KbSpaceType {
  if (raw === undefined || raw === null || raw === '') return 'department'
  if (typeof raw === 'string' && (KB_SPACE_TYPES as readonly string[]).includes(raw)) {
    return raw as KbSpaceType
  }
  throw new HttpError(400, 'invalid_kb_space_type', 'spaceType must be department or project')
}

function rowSpaceType(row: Pick<KbSpaceRow, 'space_type'>): KbSpaceType {
  return row.space_type === 'project' ? 'project' : 'department'
}

function computeManifestHash(
  docs: ReadonlyArray<{ id: string; rel_path: string; rel_path_lower: string; current_version: number; sha256: string; size_bytes: number; title: string; tags: string; summary: string | null }>,
  folders: ReadonlyArray<string> = [],
): string {
  const sorted = [...docs].sort((a, b) => (a.rel_path_lower < b.rel_path_lower ? -1 : a.rel_path_lower > b.rel_path_lower ? 1 : 0))
  const hash = createHash('sha256')
  for (const doc of sorted) {
    hash.update(doc.id + '\t' + doc.rel_path + '\t' + String(doc.current_version) + '\t' + doc.sha256 + '\t' + String(Number(doc.size_bytes)) + '\t' + doc.title + '\t' + doc.tags + '\t' + (doc.summary ?? '') + '\n', 'utf8')
  }
  if (folders.length > 0) {
    const sortedFolders = [...new Set(folders.map(f => normalizeFolderPrefix(f)).filter(Boolean))]
      .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))
    for (const folder of sortedFolders) {
      hash.update('dir\t' + folder + '\n', 'utf8')
    }
  }
  return hash.digest('hex')
}

export function emptyManifestHash(): string {
  return createHash('sha256').digest('hex')
}

function parseTags(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw === '') return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string').slice(0, 32)
  } catch {
    return []
  }
}

function normalizeSyncPolicy(raw: unknown, fallback?: 'auto' | 'optional'): 'auto' | 'optional' {
  if (raw === undefined || raw === null || raw === '') {
    if (fallback !== undefined) return fallback
  }
  if (raw === 'auto' || raw === 'optional') return raw
  throw new HttpError(400, 'invalid_sync_policy', 'syncPolicy must be auto or optional')
}

function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new HttpError(400, 'invalid_kb_tags', 'tags must be an array of strings')
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw new HttpError(400, 'invalid_kb_tags', 'tag must be a string')
    const trimmed = item.trim()
    if (trimmed !== '' && trimmed.length <= 40 && !out.includes(trimmed)) out.push(trimmed)
    if (out.length >= 32) break
  }
  return out
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xhtml': 'application/xhtml+xml',
  '.mhtml': 'multipart/related',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.sql': 'text/x-sql',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.zip': 'application/zip',
}

const TEXT_PREVIEW_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.csv', '.tsv', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.cfg',
  '.html', '.htm', '.svg', '.xml', '.xhtml', '.mhtml',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.py', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.rb', '.php', '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql',
])

export function inferMimeType(relPath: string, hint?: string): string {
  const ext = extname(relPath).toLowerCase()
  const mapped = MIME_BY_EXT[ext]
  if (mapped !== undefined) return mapped
  if (hint !== undefined && hint.trim() !== '' && hint.trim() !== 'application/octet-stream') {
    return hint.trim().slice(0, 120)
  }
  return 'application/octet-stream'
}

export function isBinaryMagicSafeForImage(head: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | undefined {
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) {
    return 'image/png'
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return 'image/jpeg'
  }
  if (head.length >= 6) {
    const sig = head.subarray(0, 6).toString('ascii')
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'image/gif'
  }
  if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  return undefined
}

export function classifyPreview(relPath: string, head: Buffer, sizeBytes: number): KbPreviewClassification | undefined {
  const ext = extname(relPath).toLowerCase()
  if (ext === '.pdf') {
    if (head.length < 5 || head.subarray(0, 5).toString('ascii') !== '%PDF-') return undefined
    return {
      kind: 'pdf',
      contentType: 'application/pdf',
      frameOptions: 'SAMEORIGIN',
      csp: "default-src 'none'; object-src 'self'; frame-ancestors 'self'",
    }
  }
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp') {
    const detected = isBinaryMagicSafeForImage(head)
    if (detected === undefined) return undefined
    return {
      kind: 'image',
      contentType: detected,
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    }
  }
  if (TEXT_PREVIEW_EXTS.has(ext) || ext === '') {
    if (sizeBytes > PREVIEW_TEXT_MAX_BYTES) return undefined
    return {
      kind: 'text',
      contentType: 'text/plain; charset=utf-8',
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
      maxBytes: PREVIEW_TEXT_MAX_BYTES,
    }
  }
  return undefined
}

export function formatRfc5987Attachment(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/[\r\n]/g, '') || 'download'
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_')
  const encoded = encodeURIComponent(base)
    .replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export function decodeKbHeader(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === undefined || value === '') return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(value)
  } catch {
    throw new HttpError(400, 'invalid_kb_header', 'malformed URI-encoded header')
  }
  if (decoded.includes('\0')) {
    throw new HttpError(400, 'invalid_kb_header', 'header must not contain NUL byte')
  }
  return decoded
}

function assertNoNul(value: string | null | undefined, code: string): void {
  if (typeof value === 'string' && value.includes('\0')) {
    throw new HttpError(400, code, 'value must not contain NUL byte')
  }
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (raw === undefined || raw.trim() === '') return false
  const normalize = (tag: string): string => tag.trim().replace(/^W\//i, '')
  const target = normalize(etag)
  for (const part of raw.split(',')) {
    const candidate = part.trim()
    if (candidate === '*') return true
    if (candidate !== '' && normalize(candidate) === target) return true
  }
  return false
}

export function isIsoDate(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

async function lockQuota(tx: Db, tenantId: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-quota:' || $1))", [tenantId])
  }
}

async function lockSpace(tx: Db, tenantId: string, spaceId: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-space:' || $1 || ':' || $2))", [tenantId, spaceId])
  }
}

async function lockSlug(tx: Db, tenantId: string, slug: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-slug:' || $1 || ':' || $2))", [tenantId, slug])
  }
}

async function lockCreatorSpaces(tx: Db, tenantId: string, userId: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-creator:' || $1 || ':' || $2))", [tenantId, userId])
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === '23505' || code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT') return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /UNIQUE constraint failed|duplicate key value/i.test(message)
}

function isIgnorableStreamError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'EPIPE'
}

function isStorageFullError(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOSPC' || error.code === 'EDQUOT'
}

function isStorageWriteError(error: unknown): error is NodeJS.ErrnoException {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOSPC' || code === 'EDQUOT'
}

export function createKnowledgeStore(store: Store, config: ServerConfig, sealer: Sealer) {
  const { db, tenantId } = store
  const rootBase = resolve(config.knowledgeDir)
  const tenantRoot = resolve(rootBase, tenantId)
  if (!tenantRoot.startsWith(rootBase + sep)) {
    throw new Error('knowledge storage directory escapes configured root')
  }

  const storage = createLocalBlobStorage(rootBase, tenantRoot)
  const blobPath = (digest: string): string => storage.blobPath(digest)

  function storageUnwritableError(error: NodeJS.ErrnoException): HttpError {
    if (isStorageFullError(error)) {
      console.error('[kb] knowledge storage volume is full (' + tenantRoot + '): ' + (error.code ?? error.message))
      return new HttpError(507, 'kb_storage_full', 'knowledge base storage volume has insufficient free space')
    }
    console.error('[kb] knowledge storage directory is not writable (' + tenantRoot + '): ' + (error.code ?? error.message) + '; verify DSMATRIX_KNOWLEDGE_DIR and directory permissions')
    return new HttpError(500, 'kb_storage_unwritable', 'knowledge storage directory is not writable')
  }

  let reserveChain: Promise<void> = Promise.resolve()
  let inFlightTenantBytes = 0
  const inFlightSpaceBytes = new Map<string, number>()
  const inFlightDocKeys = new Set<string>()
  let inFlightSubmissionCount = 0
  const inFlightUserSubmissionCount = new Map<string, number>()
  const inFlightUserSubmissionBytes = new Map<string, number>()

  function withReserveLock<T>(work: () => Promise<T>): Promise<T> {
    const next = reserveChain.then(work)
    reserveChain = next.then(() => undefined, () => undefined)
    return next
  }

  const ensureTenantRoot = (): Promise<void> => storage.ensureRoot()

  async function tenantLimits(): Promise<{ quotaBytes: number; maxFileBytes: number }> {
    const tenant = await store.tenant()
    return {
      quotaBytes: tenant.kb_storage_quota_bytes ?? config.knowledgeDefaultQuotaBytes,
      maxFileBytes: tenant.kb_max_file_bytes ?? config.knowledgeMaxFileBytes,
    }
  }

  const inflightTokens = new Map<string, Promise<{ token: string; tokenHash: string; createdAt: number }>>()

  async function activeProfileKnowledgeMap(conn: Db = db): Promise<Map<string, Array<{ id: string; name: string; pathPrefix: string }>>> {
    const rows = await conn.all<{ id: string; name: string; spec: string }>(
      `SELECT p.id, p.name, v.spec
       FROM profiles p
       JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version
       WHERE p.tenant_id = $1 AND p.archived_at IS NULL`,
      [tenantId],
    )
    const out = new Map<string, Array<{ id: string; name: string; pathPrefix: string }>>()
    for (const row of rows) {
      let list: KnowledgeLibraryEntry[] = []
      try {
        const spec = JSON.parse(row.spec) as { knowledgeLibrary?: unknown }
        if (Array.isArray(spec.knowledgeLibrary)) {
          list = spec.knowledgeLibrary.filter((item): item is KnowledgeLibraryEntry => typeof item === 'string' || (item !== null && typeof item === 'object'))
        }
      } catch {
        list = []
      }
      for (const entry of list) {
        const ref = knowledgeRef(entry)
        const pathPrefix = normalizeFolderPrefix(ref.pathPrefix ?? '')
        const current = out.get(ref.spaceId) ?? []
        if (!current.some(item => item.id === row.id && item.pathPrefix.toLowerCase() === pathPrefix.toLowerCase())) current.push({ id: row.id, name: row.name, pathPrefix })
        out.set(ref.spaceId, current)
      }
    }
    return out
  }

  async function profileKnowledgeForUser(person: User): Promise<Map<string, string[]>> {
    const refs = new Map<string, string[]>()
    if (person.account_kind === 'service') {
      const directBindings = await db.all<{ profile_id: string }>(
        "SELECT profile_id FROM profile_bindings WHERE tenant_id = $1 AND target_type = 'user' AND target_id = $2",
        [tenantId, person.id],
      )
      if (directBindings.length === 0) return refs
      const directIds = new Set(directBindings.map(b => b.profile_id))
      const allProfiles = await store.profiles()
      for (const profile of allProfiles) {
        if (profile.archived_at !== null || !directIds.has(profile.id)) continue
        for (const entry of profile.spec.knowledgeLibrary ?? []) {
          const ref = knowledgeRef(entry)
          const prefixes = refs.get(ref.spaceId) ?? []
          prefixes.push(normalizeFolderPrefix(ref.pathPrefix ?? ''))
          refs.set(ref.spaceId, prefixes)
        }
      }
      for (const [spaceId, prefixes] of refs) refs.set(spaceId, reducePrefixes(prefixes))
      return refs
    }
    const layers = await store.profilesFor(person)
    for (const layer of layers) {
      for (const entry of layer.spec.knowledgeLibrary ?? []) {
        const ref = knowledgeRef(entry)
        const prefixes = refs.get(ref.spaceId) ?? []
        prefixes.push(normalizeFolderPrefix(ref.pathPrefix ?? ''))
        refs.set(ref.spaceId, prefixes)
      }
    }
    for (const [spaceId, prefixes] of refs) refs.set(spaceId, reducePrefixes(prefixes))
    return refs
  }

  async function physicalUsedBytes(conn: Db = db): Promise<{ used: number; count: number }> {
    const row = await conn.get<{ used: number; cnt: number }>(
      'SELECT COALESCE(SUM(size_bytes), 0) AS used, COUNT(*) AS cnt FROM kb_blobs WHERE tenant_id = $1',
      [tenantId],
    )
    return { used: Number(row?.used ?? 0), count: Number(row?.cnt ?? 0) }
  }

  async function quotaInfo(): Promise<KbQuotaInfo> {
    const [limits, physical, logicalRow, storageVolume] = await Promise.all([
      tenantLimits(),
      physicalUsedBytes(),
      db.get<{ total: number }>(
        `SELECT COALESCE(SUM(d.size_bytes), 0) AS total
         FROM kb_documents d
         JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
         WHERE d.tenant_id = $1 AND d.deleted_at IS NULL AND s.archived_at IS NULL`,
        [tenantId],
      ),
      storage.statVolume(),
    ])
    return {
      physicalUsedBytes: physical.used,
      logicalActiveBytes: Number(logicalRow?.total ?? 0),
      quotaBytes: limits.quotaBytes,
      maxFileBytes: limits.maxFileBytes,
      defaultQuotaBytes: config.knowledgeDefaultQuotaBytes,
      defaultMaxFileBytes: config.knowledgeMaxFileBytes,
      blobCount: physical.count,
      ...(storageVolume !== undefined ? { storageVolume } : {}),
    }
  }

  async function updateQuota(patch: { quotaBytes?: number | null; maxFileBytes?: number | null }): Promise<KbQuotaInfo> {
    const sets: string[] = []
    const params: Array<string | number | null> = []
    if (patch.quotaBytes !== undefined) {
      if (patch.quotaBytes !== null && (!Number.isSafeInteger(patch.quotaBytes) || patch.quotaBytes < 1024 * 1024 || patch.quotaBytes > 100 * 1024 * 1024 * 1024 * 1024)) {
        throw new HttpError(400, 'invalid_kb_quota', 'quotaBytes out of supported range')
      }
      params.push(patch.quotaBytes)
      sets.push('kb_storage_quota_bytes = $' + String(params.length))
    }
    if (patch.maxFileBytes !== undefined) {
      if (patch.maxFileBytes !== null && (!Number.isSafeInteger(patch.maxFileBytes) || patch.maxFileBytes < 1024 || patch.maxFileBytes > 500 * 1024 * 1024)) {
        throw new HttpError(400, 'invalid_kb_max_file', 'maxFileBytes must be between 1 KB and 500 MB')
      }
      params.push(patch.maxFileBytes)
      sets.push('kb_max_file_bytes = $' + String(params.length))
    }
    if (sets.length > 0) {
      params.push(tenantId)
      await db.run('UPDATE tenants SET ' + sets.join(', ') + ' WHERE id = $' + String(params.length), params)
      await store.bumpConfigAndKbRevision()
    }
    return quotaInfo()
  }

  async function assertNoPathCollision(tx: Db, spaceId: string, relPathLower: string, excludeDocIds?: string | ReadonlySet<string>): Promise<void> {
    const excludeList = excludeDocIds === undefined
      ? []
      : typeof excludeDocIds === 'string'
        ? [excludeDocIds]
        : [...excludeDocIds]
    const parents = parentPrefixes(relPathLower)
    if (parents.length > 0) {
      const parentPlaceholders = parents.map((_, i) => '$' + String(i + 3)).join(', ')
      let sql = `SELECT rel_path FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower IN (${parentPlaceholders})`
      const params: Param[] = [tenantId, spaceId, ...parents]
      if (excludeList.length > 0) {
        const excludePlaceholders = excludeList.map((_, i) => '$' + String(params.length + i + 1)).join(', ')
        sql += ` AND id NOT IN (${excludePlaceholders})`
        params.push(...excludeList)
      }
      sql += ' LIMIT 1'
      const conflict = await tx.get<{ rel_path: string }>(sql, params)
      if (conflict !== undefined) {
        throw new HttpError(409, 'kb_path_conflict', `path collides with existing file "${conflict.rel_path}"`)
      }
    }
    const pattern = relPathLower.replace(/[!%_]/g, '!$&') + '/%'
    let childSql = "SELECT rel_path FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower LIKE $3 ESCAPE '!'"
    const childParams: Param[] = [tenantId, spaceId, pattern]
    if (excludeList.length > 0) {
      const excludePlaceholders = excludeList.map((_, i) => '$' + String(childParams.length + i + 1)).join(', ')
      childSql += ` AND id NOT IN (${excludePlaceholders})`
      childParams.push(...excludeList)
    }
    childSql += ' LIMIT 1'
    const childConflict = await tx.get<{ rel_path: string }>(childSql, childParams)
    if (childConflict !== undefined) {
      throw new HttpError(409, 'kb_path_conflict', `path collides with existing directory prefix of "${childConflict.rel_path}"`)
    }
    const folderConflict = await tx.get<{ path: string }>(
      "SELECT path FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND (path_lower = $3 OR path_lower LIKE $4 ESCAPE '!') LIMIT 1",
      [tenantId, spaceId, relPathLower, pattern],
    )
    if (folderConflict !== undefined) {
      throw new HttpError(409, 'kb_path_conflict', `path collides with existing folder "${folderConflict.path}"`)
    }
  }

  async function nextSpaceRevision(tx: Db, spaceId: string): Promise<number> {
    const space = await tx.get<{ manifest_revision: number }>(
      'SELECT manifest_revision FROM kb_spaces WHERE tenant_id = $1 AND id = $2',
      [tenantId, spaceId],
    )
    return Number(space?.manifest_revision ?? 1) + 1
  }

  async function recomputeSpaceManifest(tx: Db, spaceId: string, now: number, fixedRevision?: number): Promise<{ revision: number; hash: string }> {
    const [docs, folderRows] = await Promise.all([
      tx.all<{ id: string; rel_path: string; rel_path_lower: string; current_version: number; sha256: string; size_bytes: number; title: string; tags: string; summary: string | null }>(
        'SELECT id, rel_path, rel_path_lower, current_version, sha256, size_bytes, title, tags, summary FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
        [tenantId, spaceId],
      ),
      tx.all<{ path: string }>(
        'SELECT path FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
        [tenantId, spaceId],
      ),
    ])
    const hash = computeManifestHash(docs, folderRows.map(row => row.path))
    const revision = fixedRevision ?? await nextSpaceRevision(tx, spaceId)
    await tx.run(
      'UPDATE kb_spaces SET manifest_revision = $1, manifest_hash = $2, updated_at = $3 WHERE tenant_id = $4 AND id = $5',
      [revision, hash, now, tenantId, spaceId],
    )
    return { revision, hash }
  }

  async function pruneVersions(tx: Db, docId: string): Promise<void> {
    const rows = await tx.all<{ version: number }>(
      'SELECT version FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 ORDER BY version DESC',
      [tenantId, docId],
    )
    if (rows.length <= config.knowledgeMaxVersions) return
    const cutoff = rows[config.knowledgeMaxVersions - 1]?.version
    if (cutoff === undefined) return
    await tx.run(
      'DELETE FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 AND version < $3',
      [tenantId, docId, cutoff],
    )
  }

  async function stageStreamToTemp(
    req: Readable & { headers?: IncomingMessage['headers']; complete?: boolean; aborted?: boolean },
    options?: { maxBytes?: number; errorCode?: string; spaceId?: string; relPath?: string; submissionUserId?: string },
  ): Promise<StagedBlob> {
    try {
      await ensureTenantRoot()
    } catch (error) {
      req.resume()
      throw error
    }
    const declaredHeader = req.headers?.['content-length']
    const declaredRaw = declaredHeader !== undefined ? Number(declaredHeader) : Number.NaN
    const declared = Number.isFinite(declaredRaw) && declaredRaw >= 0 ? declaredRaw : Number.NaN
    const hasDeclaredLength = Number.isFinite(declared)
    const defaultErrorCode = options?.errorCode ?? 'kb_file_too_large'
    const defaultStatus = defaultErrorCode === 'kb_submission_limit' ? 429 : 413
    const trackSpaceQuota = options?.spaceId !== undefined && options?.submissionUserId === undefined
    const reservedSpaceId = trackSpaceQuota ? options?.spaceId : undefined
    const subUserId = options?.submissionUserId

    let docKey: string | undefined
    let existingDocCreditBytes = 0
    let reservedTotal = 0
    let released = false
    let hardLimitStatus = defaultStatus
    let hardLimitCode = defaultErrorCode
    let hardLimitMessage = ''

    const computeRemainingChecks = async (isInitial: boolean): Promise<{
      effectiveFileMax: number
      checks: Array<{ remaining: number; status: number; code: string; message: string }>
    }> => {
      const limits = await tenantLimits()
      const effectiveFileMax = options?.maxBytes !== undefined ? Math.min(limits.maxFileBytes, options.maxBytes) : limits.maxFileBytes
      const [physical, volume] = await Promise.all([physicalUsedBytes(), storage.statVolume()])
      const tenantRemaining = Math.max(0, limits.quotaBytes - physical.used - inFlightTenantBytes)
      let spaceRemaining: number | undefined
      if (reservedSpaceId !== undefined) {
        const space = await assertSpaceActiveForWrite(db, reservedSpaceId)
        if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
          const usage = await db.get<{ total: number }>(
            'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
            [tenantId, reservedSpaceId],
          )
          let baseUsed = Number(usage?.total ?? 0)
          if (isInitial && options?.relPath !== undefined) {
            const normalized = normalizeRelPath(options.relPath)
            const candidateKey = reservedSpaceId + '\0' + normalized.relPathLower
            if (!inFlightDocKeys.has(candidateKey)) {
              const existing = await db.get<{ size_bytes: number }>(
                "SELECT size_bytes FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path_lower = $3 AND deleted_flag_key = 'active'",
                [tenantId, reservedSpaceId, normalized.relPathLower],
              )
              if (existing !== undefined) {
                existingDocCreditBytes = Number(existing.size_bytes)
                docKey = candidateKey
              }
            }
          }
          baseUsed = Math.max(0, baseUsed - existingDocCreditBytes)
          const spaceInFlight = inFlightSpaceBytes.get(reservedSpaceId) ?? 0
          spaceRemaining = Math.max(0, Number(space.quota_bytes) - baseUsed - spaceInFlight)
        }
      }
      let submissionUserRemaining: number | undefined
      if (subUserId !== undefined) {
        const [userStats, tenantStats] = await Promise.all([
          db.get<{ cnt: number; total: number }>(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM kb_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'",
            [tenantId, subUserId],
          ),
          db.get<{ cnt: number }>(
            "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
            [tenantId],
          ),
        ])
        const inflightUserCnt = inFlightUserSubmissionCount.get(subUserId) ?? 0
        const inflightUserBytes = inFlightUserSubmissionBytes.get(subUserId) ?? 0
        const totalUserCnt = Number(userStats?.cnt ?? 0) + inflightUserCnt
        const totalUserBytes = Number(userStats?.total ?? 0) + inflightUserBytes
        const totalTenantCnt = Number(tenantStats?.cnt ?? 0) + inFlightSubmissionCount
        if (isInitial) {
          if (totalUserCnt >= SUBMISSION_USER_PENDING_MAX || totalUserBytes >= SUBMISSION_USER_PENDING_BYTES_MAX) {
            throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
          }
          if (totalTenantCnt >= SUBMISSION_TENANT_PENDING_MAX) {
            throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for organisation')
          }
        }
        submissionUserRemaining = Math.max(0, SUBMISSION_USER_PENDING_BYTES_MAX - totalUserBytes)
      }
      let volumeAvailable: number | undefined
      if (volume !== undefined && volume.totalBytes > 0) {
        const minFree = Math.min(MIN_VOLUME_FREE_BYTES, Math.floor(volume.totalBytes * 0.05))
        volumeAvailable = Math.max(0, volume.freeBytes - inFlightTenantBytes - minFree)
      }
      const fileRemaining = Math.max(0, effectiveFileMax - reservedTotal)
      const checks: Array<{ remaining: number; status: number; code: string; message: string }> = [
        { remaining: fileRemaining, status: defaultStatus, code: defaultErrorCode, message: `file exceeds limit of ${effectiveFileMax} bytes` },
        ...(submissionUserRemaining !== undefined ? [{ remaining: submissionUserRemaining, status: 429, code: 'kb_submission_limit', message: 'pending submission limit exceeded for user' }] : []),
        ...(spaceRemaining !== undefined ? [{ remaining: spaceRemaining, status: 413, code: 'kb_space_quota_exceeded', message: 'knowledge space storage quota exceeded' }] : []),
        { remaining: tenantRemaining, status: 413, code: 'kb_quota_exceeded', message: 'knowledge base storage quota exceeded' },
        ...(volumeAvailable !== undefined ? [{ remaining: volumeAvailable, status: 507, code: 'kb_storage_full', message: 'knowledge base storage volume has insufficient free space' }] : []),
      ]
      return { effectiveFileMax, checks }
    }

    const addReservedBytes = (delta: number): void => {
      if (delta <= 0) return
      reservedTotal += delta
      inFlightTenantBytes += delta
      if (reservedSpaceId !== undefined) {
        inFlightSpaceBytes.set(reservedSpaceId, (inFlightSpaceBytes.get(reservedSpaceId) ?? 0) + delta)
      }
      if (subUserId !== undefined) {
        inFlightUserSubmissionBytes.set(subUserId, (inFlightUserSubmissionBytes.get(subUserId) ?? 0) + delta)
      }
    }

    const shrinkReservation = (actualBytes: number): void => {
      if (released || actualBytes >= reservedTotal) return
      const excess = reservedTotal - Math.max(0, actualBytes)
      if (excess <= 0) return
      reservedTotal -= excess
      inFlightTenantBytes = Math.max(0, inFlightTenantBytes - excess)
      if (reservedSpaceId !== undefined) {
        const left = (inFlightSpaceBytes.get(reservedSpaceId) ?? 0) - excess
        if (left <= 0) inFlightSpaceBytes.delete(reservedSpaceId)
        else inFlightSpaceBytes.set(reservedSpaceId, left)
      }
      if (subUserId !== undefined) {
        const leftBytes = (inFlightUserSubmissionBytes.get(subUserId) ?? 0) - excess
        if (leftBytes <= 0) inFlightUserSubmissionBytes.delete(subUserId)
        else inFlightUserSubmissionBytes.set(subUserId, leftBytes)
      }
    }

    const release = (): void => {
      if (released) return
      released = true
      inFlightTenantBytes = Math.max(0, inFlightTenantBytes - reservedTotal)
      if (reservedSpaceId !== undefined) {
        const left = (inFlightSpaceBytes.get(reservedSpaceId) ?? 0) - reservedTotal
        if (left <= 0) inFlightSpaceBytes.delete(reservedSpaceId)
        else inFlightSpaceBytes.set(reservedSpaceId, left)
      }
      if (docKey !== undefined) inFlightDocKeys.delete(docKey)
      if (subUserId !== undefined) {
        inFlightSubmissionCount = Math.max(0, inFlightSubmissionCount - 1)
        const leftCnt = (inFlightUserSubmissionCount.get(subUserId) ?? 0) - 1
        if (leftCnt <= 0) inFlightUserSubmissionCount.delete(subUserId)
        else inFlightUserSubmissionCount.set(subUserId, leftCnt)
        const leftBytes = (inFlightUserSubmissionBytes.get(subUserId) ?? 0) - reservedTotal
        if (leftBytes <= 0) inFlightUserSubmissionBytes.delete(subUserId)
        else inFlightUserSubmissionBytes.set(subUserId, leftBytes)
      }
    }

    try {
      await withReserveLock(async () => {
        const { effectiveFileMax, checks } = await computeRemainingChecks(true)
        if (hasDeclaredLength) {
          for (const check of checks) {
            if (declared > check.remaining) {
              throw new HttpError(check.status, check.code, check.message)
            }
          }
        }
        const tightest = checks.reduce((best, cur) => (cur.remaining < best.remaining ? cur : best))
        hardLimitStatus = tightest.status
        hardLimitCode = tightest.code
        hardLimitMessage = tightest.message
        if (effectiveFileMax > 0 && tightest.remaining <= 0 && (!hasDeclaredLength || declared > 0)) {
          throw new HttpError(tightest.status, tightest.code, tightest.message)
        }
        const initialBytes = hasDeclaredLength
          ? declared
          : Math.min(CHUNKED_RESERVE_MIN_STEP_BYTES, Math.max(0, tightest.remaining))
        if (docKey !== undefined) inFlightDocKeys.add(docKey)
        if (subUserId !== undefined) {
          inFlightSubmissionCount += 1
          inFlightUserSubmissionCount.set(subUserId, (inFlightUserSubmissionCount.get(subUserId) ?? 0) + 1)
        }
        addReservedBytes(initialBytes)
      })
    } catch (error) {
      req.resume()
      throw error
    }

    let chunkedStepBytes = CHUNKED_RESERVE_MIN_STEP_BYTES
    const growReservation = async (neededBytes: number): Promise<void> => {
      if (hasDeclaredLength) {
        throw new HttpError(hardLimitStatus, hardLimitCode, hardLimitMessage)
      }
      await withReserveLock(async () => {
        if (released) throw new HttpError(500, 'kb_reservation_released', 'upload reservation already released')
        if (neededBytes <= reservedTotal) return
        const deltaNeeded = neededBytes - reservedTotal
        const { checks } = await computeRemainingChecks(false)
        for (const check of checks) {
          if (deltaNeeded > check.remaining) {
            throw new HttpError(check.status, check.code, check.message)
          }
        }
        const tightest = checks.reduce((best, cur) => (cur.remaining < best.remaining ? cur : best))
        const desiredStep = Math.max(deltaNeeded, chunkedStepBytes)
        const cappedStep = Math.max(deltaNeeded, Math.min(desiredStep, Math.floor(tightest.remaining / 2)))
        addReservedBytes(Math.min(cappedStep, tightest.remaining))
        chunkedStepBytes = Math.min(CHUNKED_RESERVE_MAX_STEP_BYTES, chunkedStepBytes * 2)
      })
    }

    const tmpName = '.tmp-' + randomBytes(12).toString('hex') + '.bin'
    const tmpPath = join(tenantRoot, tmpName)
    let sizeBytes = 0
    const hasher = createHash('sha256')
    const ws = createWriteStream(tmpPath, { mode: 0o600 })
    let wsError: unknown
    ws.on('error', (error) => { wsError ??= error })
    const waitForDrain = (): Promise<void> => new Promise<void>((resolve, reject) => {
      if (wsError !== undefined) { reject(wsError); return }
      const cleanup = (): void => {
        ws.off('drain', onDrain)
        ws.off('error', onError)
        ws.off('close', onClose)
      }
      const onDrain = (): void => { cleanup(); resolve() }
      const onError = (error: unknown): void => { cleanup(); reject(error) }
      const onClose = (): void => { cleanup(); reject(wsError ?? new Error('write stream closed')) }
      ws.once('drain', onDrain)
      ws.once('error', onError)
      ws.once('close', onClose)
    })
    const finishWriteStream = (): Promise<void> => new Promise<void>((resolve, reject) => {
      if (wsError !== undefined) { reject(wsError); return }
      const cleanup = (): void => {
        ws.off('finish', onFinish)
        ws.off('error', onError)
      }
      const onFinish = (): void => { cleanup(); resolve() }
      const onError = (error: unknown): void => { cleanup(); reject(error) }
      ws.once('finish', onFinish)
      ws.once('error', onError)
      ws.end()
    })
    const closeWriteStreamOnAbort = async (): Promise<void> => {
      if (ws.closed) return
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.destroy()
      })
    }
    const streamRequestToTemp = (): Promise<void> => new Promise<void>((resolve, reject) => {
      let settled = false
      let ended = false
      let chain: Promise<void> = Promise.resolve()
      const finish = (err?: unknown): void => {
        if (settled) return
        settled = true
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onReqError)
        req.off('aborted', onAborted)
        req.off('close', onClose)
        if (err !== undefined) {
          req.resume()
          reject(err)
        } else {
          resolve()
        }
      }
      const onData = (rawChunk: Buffer | string): void => {
        if (settled) return
        req.pause()
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        chain = chain.then(async () => {
          if (settled) return
          if (wsError !== undefined) throw wsError
          sizeBytes += chunk.length
          if (sizeBytes > reservedTotal) {
            await growReservation(sizeBytes)
          }
          hasher.update(chunk)
          if (!ws.write(chunk)) {
            await waitForDrain()
          }
          if (!settled) req.resume()
        }).catch((error: unknown) => {
          finish(error)
        })
      }
      const onEnd = (): void => {
        ended = true
        void chain.then(() => finish(), (error: unknown) => finish(error))
      }
      const onReqError = (error: unknown): void => { finish(error) }
      const onAborted = (): void => { finish(new Error('request aborted')) }
      const onClose = (): void => {
        if (!ended && (req.complete === false || (req.complete === undefined && !req.readableEnded))) {
          finish(new Error('request closed prematurely'))
        }
      }
      const isAborted = (): boolean => req.aborted === true || req.destroyed
      if (isAborted()) {
        finish(new Error('request aborted'))
        return
      }
      if (req.readableEnded) {
        onEnd()
        return
      }
      req.on('data', onData)
      req.once('end', onEnd)
      req.once('error', onReqError)
      req.once('aborted', onAborted)
      req.once('close', onClose)
      req.resume()
      if (isAborted()) {
        finish(new Error('request aborted'))
      } else if (req.readableEnded) {
        onEnd()
      }
    })
    try {
      await streamRequestToTemp()
      await finishWriteStream()
      shrinkReservation(sizeBytes)
      return { tmpPath, sha256: hasher.digest('hex'), sizeBytes, moved: false, releaseReservation: release }
    } catch (error) {
      await closeWriteStreamOnAbort()
      await rm(tmpPath, { force: true }).catch(() => undefined)
      release()
      if (isStorageWriteError(error)) throw storageUnwritableError(error)
      throw error
    }
  }

  async function cleanupStagedBlob(staged: StagedBlob | undefined): Promise<void> {
    if (staged === undefined) return
    try {
      if (staged.committed) return
      if (staged.moved && staged.ownsFinalPath && staged.finalPath !== undefined) {
        const finalPath = staged.finalPath
        await db.transaction(async (tx) => {
          await lockQuota(tx, tenantId)
          const live = await tx.get<{ sha256: string }>(
            'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2',
            [tenantId, staged.sha256],
          )
          if (live !== undefined) return
          await rm(finalPath, { force: true }).catch(() => undefined)
        }, { isolation: 'read_committed' }).catch(() => undefined)
        return
      }
      await rm(staged.tmpPath, { force: true }).catch(() => undefined)
    } finally {
      staged.releaseReservation?.()
    }
  }

  const createdShards = new Set<string>()

  async function ensureShardDir(shard: string): Promise<void> {
    if (createdShards.has(shard)) return
    await mkdir(join(tenantRoot, shard), { recursive: true, mode: 0o700 })
    createdShards.add(shard)
  }

  async function commitStagedBlobInTx(tx: Db, staged: StagedBlob, quotaBytes: number, now: number): Promise<void> {
    await ensureShardDir(staged.sha256.slice(0, 2))
    await lockQuota(tx, tenantId)
    const existing = await tx.get<{ sha256: string }>(
      'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2',
      [tenantId, staged.sha256],
    )
    if (existing === undefined) {
      const current = await physicalUsedBytes(tx)
      if (current.used + staged.sizeBytes > quotaBytes) {
        throw new HttpError(413, 'kb_quota_exceeded', 'knowledge base storage quota exceeded')
      }
      await tx.run(
        'INSERT INTO kb_blobs (tenant_id, sha256, size_bytes, created_at, last_referenced_at) VALUES ($1, $2, $3, $4, $4)',
        [tenantId, staged.sha256, staged.sizeBytes, now],
      )
    } else {
      await tx.run(
        'UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3',
        [now, tenantId, staged.sha256],
      )
    }
    const finalPath = blobPath(staged.sha256)
    staged.finalPath = finalPath
    try {
      let exists = false
      try {
        await stat(finalPath)
        exists = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (existing !== undefined && exists) {
        await rm(staged.tmpPath, { force: true })
        staged.moved = true
        staged.ownsFinalPath = false
      } else {
        if (exists) await rm(finalPath, { force: true }).catch(() => undefined)
        try {
          await rename(staged.tmpPath, finalPath)
        } catch (renameError) {
          if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') {
            const shard = staged.sha256.slice(0, 2)
            createdShards.delete(shard)
            await ensureShardDir(shard)
            await rename(staged.tmpPath, finalPath)
          } else {
            throw renameError
          }
        }
        staged.moved = true
        staged.ownsFinalPath = true
      }
    } catch (error) {
      if (isStorageWriteError(error)) throw storageUnwritableError(error)
      throw error
    }
  }

  async function ingestStreamToCas(req: IncomingMessage): Promise<{ sha256: string; sizeBytes: number }> {
    const staged = await stageStreamToTemp(req)
    const limits = await tenantLimits()
    try {
      await db.transaction(async (tx) => {
        await commitStagedBlobInTx(tx, staged, limits.quotaBytes, Date.now())
      }, { isolation: 'read_committed' })
      staged.committed = true
      staged.releaseReservation?.()
      return { sha256: staged.sha256, sizeBytes: staged.sizeBytes }
    } finally {
      await cleanupStagedBlob(staged)
    }
  }

  async function resolveUserSpaces(
    person: User,
    suppliedProfileIds?: ReadonlyMap<string, string[]> | ReadonlySet<string>,
    options?: { includeDocuments?: boolean; includeStats?: boolean },
  ): Promise<KnowledgeSpaceSummary[]> {
    if (person.status !== 'active' || person.role === 'secadmin') return []
    const isReadOnlyAuditor = person.role === 'auditor'
    const includeDocuments = options?.includeDocuments !== false
    const includeStats = options?.includeStats !== false
    const [spaces, perms, subs, chain, _profileRefs, folderRows] = await Promise.all([
      db.all<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL ORDER BY name ASC, id ASC', [tenantId]),
      db.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1', [tenantId]),
      db.all<{ space_id: string }>('SELECT space_id FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2', [tenantId, person.id]),
      store.departmentChain(person.department_id),
      suppliedProfileIds instanceof Set
        ? Promise.resolve(new Map([...suppliedProfileIds].map(id => [id, ['']])))
        : suppliedProfileIds !== undefined ? Promise.resolve(suppliedProfileIds) : profileKnowledgeForUser(person),
      includeDocuments
        ? db.all<{ space_id: string; path: string; path_lower: string }>('SELECT space_id, path, path_lower FROM kb_folders WHERE tenant_id = $1 AND deleted_at IS NULL', [tenantId])
        : Promise.resolve([]),
    ])
    const deptSet = new Set(chain)
    const subSet = new Set(subs.map(s => s.space_id))
    const profileRefs: ReadonlyMap<string, string[]> = _profileRefs as ReadonlyMap<string, string[]>
    const foldersBySpaceAll = new Map<string, Array<{ path: string; path_lower: string }>>()
    for (const row of folderRows) {
      const list = foldersBySpaceAll.get(row.space_id) ?? []
      list.push(row)
      foldersBySpaceAll.set(row.space_id, list)
    }
    const permsBySpace = new Map<string, KbPermissionRow[]>()
    const isServiceAccount = person.account_kind === 'service'
    for (const perm of perms) {
      const hit = (!isServiceAccount && perm.target_type === 'tenant' && perm.target_id === tenantId)
        || (!isServiceAccount && perm.target_type === 'department' && deptSet.has(perm.target_id))
        || (perm.target_type === 'user' && perm.target_id === person.id)
      if (!hit) continue
      const list = permsBySpace.get(perm.space_id) ?? []
      list.push(perm)
      permsBySpace.set(perm.space_id, list)
    }
    const accessBySpace = new Map<string, { readPrefixes: string[]; maintainPrefixes: string[]; fromProfile: boolean; isManager: boolean }>()
    for (const space of spaces) {
      const read: string[] = []
      const maintain: string[] = []
      let isManager = false
      const spacePerms = permsBySpace.get(space.id) ?? []
      for (const perm of spacePerms) {
        const prefix = normalizeFolderPrefix(perm.path_prefix ?? '')
        if (!isReadOnlyAuditor) {
          if (perm.permission === 'manage') isManager = true
          if (perm.permission === 'maintain' || perm.permission === 'manage') maintain.push(prefix)
        }
        read.push(prefix)
      }
      // Project spaces never inherit profile bindings; membership stays strictly explicit.
      const profilePrefixes = rowSpaceType(space) === 'project' ? [] : (profileRefs.get(space.id) ?? [])
      for (const prefix of profilePrefixes) read.push(normalizeFolderPrefix(prefix))
      for (const prefix of maintain) read.push(prefix)
      const readPrefixes = reducePrefixes(read)
      const maintainPrefixes = reducePrefixes(maintain)
      if (readPrefixes.length === 0) continue
      accessBySpace.set(space.id, { readPrefixes, maintainPrefixes, fromProfile: profilePrefixes.length > 0, isManager })
    }
    const accessibleSpaceIds = [...accessBySpace.keys()]
    const fullSpaceIds: string[] = []
    const prefixFilteredSpaceIds: string[] = []
    if (includeDocuments) {
      for (const spaceId of accessibleSpaceIds) {
        const access = accessBySpace.get(spaceId)
        if (access === undefined) continue
        if (access.readPrefixes.length === 1 && access.readPrefixes[0] === '') fullSpaceIds.push(spaceId)
        else prefixFilteredSpaceIds.push(spaceId)
      }
    }
    const [fullStatsRows, filteredDocs] = includeDocuments
      ? await Promise.all([
          includeStats && fullSpaceIds.length > 0
            ? db.all<{ space_id: string; file_count: number; total_bytes: number }>(
                `SELECT space_id, COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND space_id IN (${fullSpaceIds.map((_, index) => '$' + String(index + 2)).join(', ')}) GROUP BY space_id`,
                [tenantId, ...fullSpaceIds],
              )
            : Promise.resolve([]),
          prefixFilteredSpaceIds.length > 0
            ? (async () => {
                type FilteredDocRow = Pick<KbDocumentRow, 'id' | 'space_id' | 'rel_path' | 'rel_path_lower' | 'title' | 'sha256' | 'size_bytes' | 'current_version' | 'tags' | 'summary'>
                const outDocs: FilteredDocRow[] = []
                let clauses: string[] = []
                let params: Param[] = [tenantId]
                const flush = async (): Promise<void> => {
                  if (clauses.length === 0) return
                  const batch = await db.all<FilteredDocRow>(
                    `SELECT id, space_id, rel_path, rel_path_lower, title, sha256, size_bytes, current_version, tags, summary FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND (${clauses.join(' OR ')})`,
                    params,
                  )
                  outDocs.push(...batch)
                  clauses = []
                  params = [tenantId]
                }
                for (const spaceId of prefixFilteredSpaceIds) {
                  const access = accessBySpace.get(spaceId)
                  const prefixes = (access?.readPrefixes ?? []).map(p => p.toLowerCase()).filter(Boolean)
                  if (prefixes.length === 0) continue
                  const MAX_BATCH_PARAMS = 180
                  for (let i = 0; i < prefixes.length; ) {
                    if (params.length >= MAX_BATCH_PARAMS - 3) await flush()
                    params.push(spaceId)
                    const sidParam = '$' + String(params.length)
                    const pChecks: string[] = []
                    while (i < prefixes.length && params.length < MAX_BATCH_PARAMS - 2) {
                      const prefix = prefixes[i] as string
                      i += 1
                      params.push(prefix)
                      const exactParam = '$' + String(params.length)
                      params.push(escapeLike(prefix) + '/%')
                      const likeParam = '$' + String(params.length)
                      pChecks.push(`(rel_path_lower = ${exactParam} OR rel_path_lower LIKE ${likeParam} ESCAPE '!')`)
                    }
                    if (pChecks.length > 0) {
                      clauses.push(`(space_id = ${sidParam} AND (${pChecks.join(' OR ')}))`)
                    }
                  }
                }
                await flush()
                return outDocs
              })()
            : Promise.resolve([]),
        ])
      : [[], []]
    const fullStatsBySpace = new Map(fullStatsRows.map(row => [row.space_id, { count: Number(row.file_count), bytes: Number(row.total_bytes) }]))
    const docsBySpace = new Map<string, typeof filteredDocs>()
    for (const doc of filteredDocs) {
      const list = docsBySpace.get(doc.space_id) ?? []
      list.push(doc)
      docsBySpace.set(doc.space_id, list)
    }
    const out: KnowledgeSpaceSummary[] = []
    for (const space of spaces) {
      const access = accessBySpace.get(space.id)
      if (access === undefined) continue
      const { readPrefixes, maintainPrefixes, fromProfile, isManager } = access
      const effectiveSyncMode: 'auto' | 'optional' = space.sync_policy === 'auto' || fromProfile ? 'auto' : 'optional'
      const isFullSpace = readPrefixes.length === 1 && readPrefixes[0] === ''
      const spaceExplicitFolders = (foldersBySpaceAll.get(space.id) ?? [])
        .filter(row => isFullSpace || readPrefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase())))
        .map(row => row.path)
        .sort()
      let filteredHash = space.manifest_hash
      let fileCount = 0
      let totalBytes = 0
      if (isFullSpace) {
        const stats = fullStatsBySpace.get(space.id)
        fileCount = stats?.count ?? 0
        totalBytes = stats?.bytes ?? 0
      } else if (includeDocuments) {
        const visibleDocs = (docsBySpace.get(space.id) ?? []).filter(doc => readPrefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase())))
        filteredHash = computeManifestHash(visibleDocs, spaceExplicitFolders)
        fileCount = visibleDocs.length
        totalBytes = visibleDocs.reduce((sum, doc) => sum + Number(doc.size_bytes), 0)
      }
      out.push({
        id: space.id,
        slug: space.slug,
        name: space.name,
        ...(space.description !== null && space.description !== '' ? { description: space.description } : {}),
        spaceType: rowSpaceType(space),
        isManager,
        permission: maintainPrefixes.length > 0 ? 'maintain' : 'read',
        syncPolicy: space.sync_policy,
        effectiveSyncMode,
        subscribed: effectiveSyncMode === 'auto' ? true : subSet.has(space.id),
        allowContributions: Number(space.allow_contributions) !== 0,
        manifestRevision: Number(space.manifest_revision),
        manifestHash: filteredHash,
        fileCount,
        totalBytes,
        updatedAt: isIsoDate(Number(space.updated_at)),
        readPrefixes,
        maintainPrefixes,
        ...(spaceExplicitFolders.length > 0 ? { folders: spaceExplicitFolders } : {}),
      })
    }
    return out
  }

  function toManagedSpaces(summaries: ReadonlyArray<KnowledgeSpaceSummary>): ManagedKnowledgeSpace[] {
    return summaries.slice(0, MAX_ACTIVE_SPACES).map((space) => {
      const entry: ManagedKnowledgeSpace = {
        id: space.id,
        slug: space.slug,
        name: space.name,
        ...(space.description !== undefined && space.description !== '' ? { description: space.description } : {}),
        permission: space.permission,
        syncPolicy: space.effectiveSyncMode,
        subscribed: space.subscribed,
        spaceType: space.spaceType ?? 'department',
        ...(space.isManager === true ? { isManager: true } : {}),
        allowContributions: space.allowContributions,
      }
      if (space.effectiveSyncMode === 'auto' || space.subscribed) {
        entry.manifestRevision = space.manifestRevision
        entry.manifestHash = space.manifestHash
      }
      if (space.maintainPrefixes !== undefined && space.maintainPrefixes.some(prefix => prefix !== '')) entry.maintainPrefixes = space.maintainPrefixes.filter(prefix => prefix !== '')
      return entry
    })
  }

  async function requireSpaceAccess(person: User, spaceId: string, minPermission: 'read' | 'maintain'): Promise<KnowledgeSpaceSummary> {
    const spaces = await resolveUserSpaces(person, undefined, { includeDocuments: false })
    const found = spaces.find(s => s.id === spaceId)
    if (found === undefined) throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    if (minPermission === 'maintain' && found.permission !== 'maintain') {
      throw new HttpError(403, 'kb_forbidden', 'maintain permission required')
    }
    return found
  }

  async function assertPathPermission(person: User, spaceId: string, relPath: unknown, permission: 'read' | 'maintain'): Promise<KnowledgeSpaceSummary> {
    const normalized = normalizeRelPath(relPath)
    const access = await requireSpaceAccess(person, spaceId, 'read')
    const prefixes = permission === 'maintain' ? (access.maintainPrefixes ?? []) : (access.readPrefixes ?? [''])
    if (!prefixes.some(prefix => matchPathPrefix(normalized.relPathLower, prefix.toLowerCase()))) {
      throw new HttpError(403, 'kb_forbidden', `${permission} permission does not cover this path`)
    }
    return access
  }

  async function listSpacesAdmin(includeArchived = true, filterSpaceIds?: ReadonlySet<string>): Promise<KbSpaceAdminView[]> {
    const filterIds = filterSpaceIds === undefined ? undefined : [...filterSpaceIds]
    if (filterIds !== undefined && filterIds.length === 0) return []
    const spaceFilterSql = filterIds === undefined
      ? ''
      : ` AND id IN (${filterIds.map((_, index) => '$' + String(index + 2)).join(', ')})`
    const childFilterSql = filterIds === undefined
      ? ''
      : ` AND space_id IN (${filterIds.map((_, index) => '$' + String(index + 2)).join(', ')})`
    const childParams: Param[] = filterIds === undefined ? [tenantId] : [tenantId, ...filterIds]
    const [spaces, perms, users, departments, profileMap, statsRows, profileBindings] = await Promise.all([
      db.all<KbSpaceRow>(
        includeArchived
          ? `SELECT * FROM kb_spaces WHERE tenant_id = $1${spaceFilterSql} ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END ASC, updated_at DESC, id ASC`
          : `SELECT * FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL${spaceFilterSql} ORDER BY updated_at DESC, id ASC`,
        childParams,
      ),
      db.all<KbPermissionRow>(`SELECT * FROM kb_permissions WHERE tenant_id = $1${childFilterSql}`, childParams),
      store.users(),
      store.departments(),
      activeProfileKnowledgeMap(),
      db.all<{ space_id: string; file_count: number; total_bytes: number }>(
        `SELECT space_id, COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL${childFilterSql} GROUP BY space_id`,
        childParams,
      ),
      store.bindings(),
    ])
    const activeUserIds = new Set<string>()
    const activeUsersByDept = new Map<string, string[]>()
    for (const u of users) {
      if (u.status !== 'active') continue
      activeUserIds.add(u.id)
      if (u.department_id !== null) {
        const list = activeUsersByDept.get(u.department_id) ?? []
        list.push(u.id)
        activeUsersByDept.set(u.department_id, list)
      }
    }
    const childrenByParent = new Map<string, string[]>()
    for (const dep of departments) {
      if (dep.parent_id !== null) {
        const list = childrenByParent.get(dep.parent_id) ?? []
        list.push(dep.id)
        childrenByParent.set(dep.parent_id, list)
      }
    }
    const descendantsCache = new Map<string, string[]>()
    const descendants = (rootId: string): string[] => {
      const cached = descendantsCache.get(rootId)
      if (cached !== undefined) return cached
      const seen = new Set<string>([rootId])
      const stack = [rootId]
      while (stack.length > 0) {
        const id = stack.pop()
        if (id === undefined) continue
        for (const child of childrenByParent.get(id) ?? []) {
          if (!seen.has(child)) {
            seen.add(child)
            stack.push(child)
          }
        }
      }
      const list = [...seen]
      descendantsCache.set(rootId, list)
      return list
    }
    const addDeptMembers = (deptId: string, reached: Set<string>): void => {
      for (const id of descendants(deptId)) {
        const members = activeUsersByDept.get(id)
        if (members === undefined) continue
        for (const uid of members) reached.add(uid)
      }
    }
    const bindingsByProfile = new Map<string, typeof profileBindings>()
    for (const binding of profileBindings) {
      const list = bindingsByProfile.get(binding.profile_id) ?? []
      list.push(binding)
      bindingsByProfile.set(binding.profile_id, list)
    }
    const statsBySpace = new Map(statsRows.map(r => [r.space_id, { count: Number(r.file_count), bytes: Number(r.total_bytes) }]))
    const permsBySpace = new Map<string, KbPermissionRow[]>()
    for (const perm of perms) {
      const list = permsBySpace.get(perm.space_id) ?? []
      list.push(perm)
      permsBySpace.set(perm.space_id, list)
    }
    return spaces.map((space) => {
      const stats = statsBySpace.get(space.id) ?? { count: 0, bytes: 0 }
      const spacePerms = permsBySpace.get(space.id) ?? []
      const spaceType = rowSpaceType(space)
      const profileEntries = spaceType === 'project' ? [] : (profileMap.get(space.id) ?? [])
      const profileIds = profileEntries.map(p => p.id)
      const reached = new Set<string>()
      let allTenant = false
      for (const perm of spacePerms) {
        if (perm.target_type === 'tenant') { allTenant = true; break }
        if (perm.target_type === 'user') {
          if (activeUserIds.has(perm.target_id)) reached.add(perm.target_id)
        } else if (perm.target_type === 'department') {
          addDeptMembers(perm.target_id, reached)
        }
      }
      if (!allTenant && profileIds.length > 0) {
        outer: for (const profileId of profileIds) {
          for (const binding of bindingsByProfile.get(profileId) ?? []) {
            if (binding.target_type === 'tenant') { allTenant = true; break outer }
            if (binding.target_type === 'user') {
              if (activeUserIds.has(binding.target_id)) reached.add(binding.target_id)
            } else if (binding.target_type === 'department') {
              addDeptMembers(binding.target_id, reached)
            }
          }
        }
      }
      return {
        id: space.id,
        slug: space.slug,
        name: space.name,
        description: space.description,
        spaceType: rowSpaceType(space),
        syncPolicy: space.sync_policy,
        allowContributions: Number(space.allow_contributions) !== 0,
        quotaBytes: space.quota_bytes === null || space.quota_bytes === undefined ? null : Number(space.quota_bytes),
        retentionDays: space.retention_days === null || space.retention_days === undefined ? null : Number(space.retention_days),
        manifestRevision: Number(space.manifest_revision),
        manifestHash: space.manifest_hash,
        fileCount: stats.count,
        logicalBytes: stats.bytes,
        reachCount: allTenant ? activeUserIds.size : reached.size,
        profileIds,
        createdBy: space.created_by,
        createdAt: Number(space.created_at),
        updatedAt: Number(space.updated_at),
        archivedAt: space.archived_at === null ? null : Number(space.archived_at),
      }
    })
  }

  async function listFoldersBySpace(spaceIds: readonly string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>()
    if (spaceIds.length === 0) return out
    const sets = new Map<string, Set<string>>()
    const addFolderWithAncestors = (spaceId: string, rawFolder: string): void => {
      const parts = normalizeFolderPrefix(rawFolder).split('/').filter(Boolean)
      if (parts.length === 0) return
      let folderSet = sets.get(spaceId)
      if (folderSet === undefined) {
        folderSet = new Set<string>()
        sets.set(spaceId, folderSet)
      }
      let acc = ''
      for (const seg of parts) {
        acc = acc === '' ? seg : acc + '/' + seg
        folderSet.add(acc)
      }
    }
    const BATCH_SIZE = 500
    for (let offset = 0; offset < spaceIds.length; offset += BATCH_SIZE) {
      const slice = spaceIds.slice(offset, offset + BATCH_SIZE)
      const placeholders = slice.map((_, index) => '$' + String(index + 2)).join(', ')
      const [docRows, explicitRows] = await Promise.all([
        db.all<{ space_id: string; rel_path: string }>(
          `SELECT DISTINCT space_id, rel_path FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND space_id IN (${placeholders})`,
          [tenantId, ...slice],
        ),
        db.all<{ space_id: string; path: string }>(
          `SELECT space_id, path FROM kb_folders WHERE tenant_id = $1 AND deleted_at IS NULL AND space_id IN (${placeholders})`,
          [tenantId, ...slice],
        ),
      ])
      for (const row of docRows) {
        const parts = row.rel_path.split('/')
        if (parts.length > 1) addFolderWithAncestors(row.space_id, parts.slice(0, -1).join('/'))
      }
      for (const row of explicitRows) {
        addFolderWithAncestors(row.space_id, row.path)
      }
    }
    for (const [spaceId, folderSet] of sets) {
      out.set(spaceId, [...folderSet].sort())
    }
    return out
  }

  async function getSpaceRow(spaceId: string): Promise<KbSpaceRow | undefined> {
    return db.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
  }

  async function assertSpaceLimit(tx: Db): Promise<void> {
    const row = await tx.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL',
      [tenantId],
    )
    if (Number(row?.cnt ?? 0) >= MAX_ACTIVE_SPACES) {
      throw new HttpError(409, 'kb_space_limit_reached', `maximum of ${MAX_ACTIVE_SPACES} active knowledge spaces reached`)
    }
  }

  async function assertSpaceActiveForWrite(tx: Db, spaceId: string): Promise<KbSpaceRow> {
    const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    if (space.archived_at !== null) throw new HttpError(409, 'kb_space_archived', 'knowledge space is archived')
    return space
  }

  async function assertSpaceWritable(spaceId: string): Promise<KbSpaceRow> {
    return assertSpaceActiveForWrite(db, spaceId)
  }

  function parseSpaceQuotaBytes(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1024 * 1024 || raw > 100 * 1024 * 1024 * 1024 * 1024) {
      throw new HttpError(400, 'invalid_kb_space_quota', 'space quotaBytes must be null or between 1 MB and 100 TB')
    }
    return raw
  }

  function parseRetentionDays(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '' || raw === 0) return null
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 3650) {
      throw new HttpError(400, 'invalid_kb_retention_days', 'retentionDays must be null, 0, or an integer between 1 and 3650')
    }
    return raw
  }

  async function managedSpaceIds(person: User): Promise<Set<string>> {
    if (person.account_kind !== 'human' || person.status !== 'active' || person.role === 'secadmin' || person.role === 'auditor') return new Set()
    const [perms, chain] = await Promise.all([
      db.all<{ space_id: string; target_type: string; target_id: string }>(
        "SELECT space_id, target_type, target_id FROM kb_permissions WHERE tenant_id = $1 AND permission = 'manage'",
        [tenantId],
      ),
      store.departmentChain(person.department_id),
    ])
    const deptSet = new Set(chain)
    const out = new Set<string>()
    for (const perm of perms) {
      if ((perm.target_type === 'user' && perm.target_id === person.id)
        || (perm.target_type === 'department' && deptSet.has(perm.target_id))) {
        out.add(perm.space_id)
      }
    }
    return out
  }

  async function managedActiveProjectSpaceIds(person: User): Promise<Set<string>> {
    if (person.account_kind !== 'human' || person.status !== 'active' || person.role === 'secadmin' || person.role === 'auditor') return new Set()
    const [perms, chain] = await Promise.all([
      db.all<{ space_id: string; target_type: string; target_id: string }>(
        `SELECT p.space_id, p.target_type, p.target_id
         FROM kb_permissions p
         INNER JOIN kb_spaces s ON s.id = p.space_id AND s.tenant_id = p.tenant_id
         WHERE p.tenant_id = $1 AND p.permission = 'manage' AND s.archived_at IS NULL AND s.space_type = 'project'`,
        [tenantId],
      ),
      store.departmentChain(person.department_id),
    ])
    const deptSet = new Set(chain)
    const out = new Set<string>()
    for (const perm of perms) {
      if ((perm.target_type === 'user' && perm.target_id === person.id)
        || (perm.target_type === 'department' && deptSet.has(perm.target_id))) {
        out.add(perm.space_id)
      }
    }
    return out
  }

  async function countActiveSpacesCreatedBy(userId: string, conn: Db = db): Promise<number> {
    const row = await conn.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM kb_spaces WHERE tenant_id = $1 AND created_by = $2 AND archived_at IS NULL',
      [tenantId, userId],
    )
    return Number(row?.cnt ?? 0)
  }

  async function collectDeptSubtree(conn: Db, rootDeptId: string | null): Promise<Set<string>> {
    if (rootDeptId === null) return new Set<string>()
    const allDepts = await conn.all<{ id: string; parent_id: string | null }>(
      'SELECT id, parent_id FROM departments WHERE tenant_id = $1',
      [tenantId],
    )
    return collectDepartmentSubtreeIds(allDepts, rootDeptId)
  }

  async function createSpace(
    input: {
      slug: unknown
      name: unknown
      description?: unknown
      spaceType?: unknown
      syncPolicy?: unknown
      allowContributions?: unknown
      quotaBytes?: unknown
      retentionDays?: unknown
    },
    actorId: string,
    options?: {
      autoGrantManagerUserId?: string
      maxSpacesForCreator?: number
      initialMembers?: ReadonlyArray<{ userId: unknown; permission: unknown }>
      actor?: User
      allowCrossDept?: boolean
    },
  ): Promise<KbSpaceRow> {
    const slug = validateSpaceSlug(input.slug)
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    assertNoNul(name, 'invalid_kb_name')
    if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_kb_name', 'space name must be 1..120 chars')
    const rawDescription = typeof input.description === 'string' ? input.description.trim() : ''
    assertNoNul(rawDescription, 'invalid_kb_description')
    const description = rawDescription !== '' ? rawDescription.slice(0, 500) : null
    const spaceType = normalizeSpaceType(input.spaceType)
    const syncPolicy = normalizeSyncPolicy(input.syncPolicy, 'auto')
    if (input.allowContributions !== undefined && typeof input.allowContributions !== 'boolean') {
      throw new HttpError(400, 'invalid_kb_allow_contributions', 'allowContributions must be a boolean')
    }
    const allowContributions = input.allowContributions === false ? 0 : 1
    const quotaBytes = input.quotaBytes === undefined ? null : parseSpaceQuotaBytes(input.quotaBytes)
    const retentionDays = input.retentionDays === undefined ? null : parseRetentionDays(input.retentionDays)
    const normalizedInitialMembers = new Map<string, 'read' | 'maintain'>()
    if (options?.initialMembers !== undefined) {
      if (options.initialMembers.length > 200) {
        throw new HttpError(400, 'invalid_kb_permission', 'initialMembers cannot exceed 200 entries')
      }
      for (const entry of options.initialMembers) {
        const userId = typeof entry.userId === 'string' ? entry.userId.trim() : ''
        if (userId === '') throw new HttpError(400, 'invalid_kb_permission', 'member userId is required')
        if (entry.permission === 'manage') {
          throw new HttpError(403, 'kb_manage_delegation_forbidden', 'only security administrators can assign space managers')
        }
        if (entry.permission !== 'read' && entry.permission !== 'maintain') {
          throw new HttpError(400, 'invalid_kb_permission', 'member permission must be read or maintain')
        }
        if (userId === options.autoGrantManagerUserId) continue
        const existingPerm = normalizedInitialMembers.get(userId)
        if (existingPerm === undefined || permRank(entry.permission) > permRank(existingPerm)) {
          normalizedInitialMembers.set(userId, entry.permission)
        }
      }
    }
    const id = 'kbs_' + randomBytes(8).toString('base64url')
    const now = Date.now()
    const hash = emptyManifestHash()
    let created: KbSpaceRow
    try {
      created = await db.transaction(async (tx) => {
        if (options?.autoGrantManagerUserId !== undefined) {
          await lockCreatorSpaces(tx, tenantId, options.autoGrantManagerUserId)
        }
        await lockSlug(tx, tenantId, slug)
        await assertSpaceLimit(tx)
        if (options?.autoGrantManagerUserId !== undefined && options.maxSpacesForCreator !== undefined && options.maxSpacesForCreator > 0) {
          const currentCreated = await countActiveSpacesCreatedBy(options.autoGrantManagerUserId, tx)
          if (currentCreated >= options.maxSpacesForCreator) {
            throw new HttpError(409, 'kb_creator_space_limit', `maximum of ${options.maxSpacesForCreator} active self-created knowledge spaces reached`)
          }
        }
        const dup = await tx.get<{ id: string }>(
          "SELECT id FROM kb_spaces WHERE tenant_id = $1 AND slug = $2 AND archive_key = 'active'",
          [tenantId, slug],
        )
        if (dup !== undefined) throw new HttpError(409, 'kb_slug_exists', `space slug "${slug}" already exists`)
        const initialMemberIds = [...normalizedInitialMembers.keys()]
        if (initialMemberIds.length > 0) {
          const placeholders = initialMemberIds.map((_, i) => '$' + String(i + 2)).join(', ')
          const foundUsers = await tx.all<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }>(
            `SELECT id, department_id, status, role, account_kind FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
            [tenantId, ...initialMemberIds],
          )
          const foundById = new Map(foundUsers.map(u => [u.id, u]))
          for (const uid of initialMemberIds) {
            const target = foundById.get(uid)
            if (target === undefined) throw new HttpError(404, 'user_not_found', `user "${uid}" not found`)
            if (target.status !== 'active' || target.account_kind !== 'human' || target.role === 'secadmin') {
              throw new HttpError(400, 'invalid_kb_member', `user "${uid}" cannot be added as a project space member`)
            }
          }
          if (options?.allowCrossDept === false) {
            const actorDeptId = options.actor?.department_id ?? null
            if (actorDeptId === null) {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'space creator must belong to a department to add members when cross-department sharing is disabled')
            }
            const allowedDepts = await collectDeptSubtree(tx, actorDeptId)
            for (const uid of initialMemberIds) {
              const target = foundById.get(uid)
              if (target?.department_id === null || target?.department_id === undefined || !allowedDepts.has(target.department_id)) {
                throw new HttpError(403, 'kb_cross_dept_forbidden', 'cannot grant permission to users outside your department')
              }
            }
          }
        }
        await tx.run(
          `INSERT INTO kb_spaces (id, tenant_id, slug, name, description, space_type, sync_policy, allow_contributions, quota_bytes, retention_days, manifest_revision, manifest_hash, created_by, created_at, updated_at, archived_at, archive_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, $11, $12, $13, $13, NULL, 'active')`,
          [id, tenantId, slug, name, description, spaceType, syncPolicy, allowContributions, quotaBytes, retentionDays, hash, actorId, now],
        )
        if (options?.autoGrantManagerUserId !== undefined) {
          await tx.run(
            "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, 'user', $4, 'manage', '', '', $5, $6)",
            [newId('kbp'), tenantId, id, options.autoGrantManagerUserId, actorId, now],
          )
        }
        for (const [uid, perm] of normalizedInitialMembers.entries()) {
          await tx.run(
            "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, 'user', $4, $5, '', '', $6, $7)",
            [newId('kbp'), tenantId, id, uid, perm, actorId, now],
          )
        }
        await store.bumpConfigAndKbRevision(tx)
        const row = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, id])
        if (row === undefined) throw new Error('failed to load created space')
        return row
      }, { isolation: 'read_committed' })
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new HttpError(409, 'kb_slug_exists', `space slug "${slug}" already exists`)
      throw error
    }
    store.invalidateCache()
    return created
  }

  async function updateSpace(
    spaceId: string,
    patch: { name?: unknown; description?: unknown; syncPolicy?: unknown; allowContributions?: unknown; quotaBytes?: unknown; retentionDays?: unknown },
    options?: { requireActive?: boolean },
  ): Promise<KbSpaceRow> {
    const updated = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      const existing = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (existing === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      if (options?.requireActive === true && existing.archived_at !== null) {
        throw new HttpError(409, 'kb_space_archived', 'knowledge space is archived')
      }
      const name = patch.name === undefined ? existing.name : (typeof patch.name === 'string' ? patch.name.trim() : '')
      assertNoNul(name, 'invalid_kb_name')
      if (name === '' || name.length > 120) throw new HttpError(400, 'invalid_kb_name', 'space name must be 1..120 chars')
      let description: string | null = existing.description
      if (patch.description !== undefined) {
        const rawDescription = typeof patch.description === 'string' ? patch.description.trim() : ''
        assertNoNul(rawDescription, 'invalid_kb_description')
        description = rawDescription !== '' ? rawDescription.slice(0, 500) : null
      }
      const syncPolicy = patch.syncPolicy === undefined
        ? existing.sync_policy
        : normalizeSyncPolicy(patch.syncPolicy)
      let allowContributions = Number(existing.allow_contributions)
      if (patch.allowContributions !== undefined) {
        if (typeof patch.allowContributions !== 'boolean') {
          throw new HttpError(400, 'invalid_kb_update', 'allowContributions must be a boolean')
        }
        allowContributions = patch.allowContributions ? 1 : 0
      }
      const quotaBytes = patch.quotaBytes === undefined
        ? (existing.quota_bytes === null || existing.quota_bytes === undefined ? null : Number(existing.quota_bytes))
        : parseSpaceQuotaBytes(patch.quotaBytes)
      const retentionDays = patch.retentionDays === undefined
        ? (existing.retention_days === null || existing.retention_days === undefined ? null : Number(existing.retention_days))
        : parseRetentionDays(patch.retentionDays)
      await tx.run(
        'UPDATE kb_spaces SET name = $1, description = $2, sync_policy = $3, allow_contributions = $4, quota_bytes = $5, retention_days = $6, updated_at = $7 WHERE tenant_id = $8 AND id = $9',
        [name, description, syncPolicy, allowContributions, quotaBytes, retentionDays, Date.now(), tenantId, spaceId],
      )
      if (existing.sync_policy === 'optional' && syncPolicy === 'auto') {
        await tx.run('DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId])
      }
      await store.bumpConfigAndKbRevision(tx)
      const row = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (row === undefined) throw new Error('failed to load updated space')
      return row
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return updated
  }

  async function archiveSpace(spaceId: string, options?: { requireActive?: boolean }): Promise<KbSpaceRow> {
    const archived = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      const existing = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (existing === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      const profileMap = await activeProfileKnowledgeMap(tx)
      const usedBy = (profileMap.get(spaceId) ?? []).map(({ id, name }) => ({ id, name }))
      if (usedBy.length > 0) {
        throw new HttpError(409, 'kb_space_in_use', 'knowledge space is referenced by active profile(s)', { profiles: usedBy })
      }
      if (existing.archived_at !== null) {
        if (options?.requireActive === true) {
          throw new HttpError(409, 'kb_space_archived', 'knowledge space is already archived')
        }
        return existing
      }
      const now = Date.now()
      await tx.run(
        'UPDATE kb_spaces SET archived_at = $1, archive_key = id, updated_at = $1 WHERE tenant_id = $2 AND id = $3',
        [now, tenantId, spaceId],
      )
      await tx.run('DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId])
      await store.bumpConfigAndKbRevision(tx)
      return { ...existing, archived_at: now, archive_key: spaceId, updated_at: now }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return archived
  }

  async function restoreSpace(spaceId: string): Promise<KbSpaceRow> {
    let restored: KbSpaceRow
    try {
      restored = await db.transaction(async (tx) => {
        await lockSpace(tx, tenantId, spaceId)
        const existing = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
        if (existing === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
        if (existing.archived_at === null) return existing
        await lockSlug(tx, tenantId, existing.slug)
        await assertSpaceLimit(tx)
        const dup = await tx.get<{ id: string }>(
          "SELECT id FROM kb_spaces WHERE tenant_id = $1 AND slug = $2 AND archive_key = 'active' AND id <> $3",
          [tenantId, existing.slug, spaceId],
        )
        if (dup !== undefined) throw new HttpError(409, 'kb_slug_exists', `active space with slug "${existing.slug}" already exists`)
        await tx.run(
          "UPDATE kb_spaces SET archived_at = NULL, archive_key = 'active', updated_at = $1 WHERE tenant_id = $2 AND id = $3",
          [Date.now(), tenantId, spaceId],
        )
        await store.bumpConfigAndKbRevision(tx)
        const row = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
        if (row === undefined) throw new Error('failed to load restored space')
        return row
      }, { isolation: 'read_committed' })
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new HttpError(409, 'kb_slug_exists', 'active space with this slug already exists')
      throw error
    }
    store.invalidateCache()
    return restored
  }

  async function pruneUnauthorizedSubscriptions(conn: Db = db, filter?: { spaceId?: string; userId?: string }): Promise<number> {
    const clauses = ['tenant_id = $1']
    const params: Array<string | number> = [tenantId]
    if (filter?.spaceId !== undefined) {
      params.push(filter.spaceId)
      clauses.push('space_id = $' + String(params.length))
    }
    if (filter?.userId !== undefined) {
      params.push(filter.userId)
      clauses.push('user_id = $' + String(params.length))
    }
    const subs = await conn.all<{ user_id: string; space_id: string }>(
      'SELECT user_id, space_id FROM kb_subscriptions WHERE ' + clauses.join(' AND '),
      params,
    )
    if (subs.length === 0) return 0
    const userIds = [...new Set(subs.map(s => s.user_id))]
    const userPlaceholders = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
    const [spaces, perms, departments, users, bindings, profileMap] = await Promise.all([
      conn.all<{ id: string; sync_policy: string; space_type: string | null }>('SELECT id, sync_policy, space_type FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL', [tenantId]),
      conn.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1', [tenantId]),
      conn.all<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM departments WHERE tenant_id = $1', [tenantId]),
      conn.all<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }>(
        `SELECT id, department_id, status, role, account_kind FROM users WHERE tenant_id = $1 AND id IN (${userPlaceholders})`,
        [tenantId, ...userIds],
      ),
      conn.all<{ profile_id: string; target_type: string; target_id: string }>(
        'SELECT profile_id, target_type, target_id FROM profile_bindings WHERE tenant_id = $1',
        [tenantId],
      ),
      activeProfileKnowledgeMap(conn),
    ])
    const activeSpaceSet = new Set(spaces.filter(s => s.sync_policy === 'optional').map(s => s.id))
    const projectSpaceSet = new Set(spaces.filter(s => s.space_type === 'project').map(s => s.id))
    const depParent = new Map(departments.map(d => [d.id, d.parent_id]))
    const chainOf = (depId: string | null): Set<string> => {
      const seen = new Set<string>()
      let cur = depId
      while (cur !== null && cur !== undefined && !seen.has(cur)) {
        seen.add(cur)
        cur = depParent.get(cur) ?? null
      }
      return seen
    }
    const userMap = new Map(users.map(u => [u.id, u]))
    const profileSpacesByProfile = new Map<string, string[]>()
    for (const [spId, profs] of profileMap.entries()) {
      for (const p of profs) {
        const list = profileSpacesByProfile.get(p.id) ?? []
        list.push(spId)
        profileSpacesByProfile.set(p.id, list)
      }
    }
    const permsBySpace = new Map<string, KbPermissionRow[]>()
    for (const perm of perms) {
      const list = permsBySpace.get(perm.space_id) ?? []
      list.push(perm)
      permsBySpace.set(perm.space_id, list)
    }
    let removed = 0
    for (const sub of subs) {
      const person = userMap.get(sub.user_id)
      let allowed = false
      if (person !== undefined && person.status === 'active' && person.role !== 'secadmin' && activeSpaceSet.has(sub.space_id)) {
        const chain = chainOf(person.department_id)
        const isService = person.account_kind === 'service'
        const direct = (permsBySpace.get(sub.space_id) ?? []).some(perm => (
          (!isService && perm.target_type === 'tenant' && perm.target_id === tenantId)
          || (!isService && perm.target_type === 'department' && chain.has(perm.target_id))
          || (perm.target_type === 'user' && perm.target_id === person.id)
        ))
        const viaProfile = !projectSpaceSet.has(sub.space_id) && bindings.some(b => {
          const linked = profileSpacesByProfile.get(b.profile_id)
          if (linked === undefined || !linked.includes(sub.space_id)) return false
          return (!isService && b.target_type === 'tenant' && b.target_id === tenantId)
            || (!isService && b.target_type === 'department' && chain.has(b.target_id))
            || (b.target_type === 'user' && b.target_id === person.id)
        })
        allowed = direct && !viaProfile
      }
      if (!allowed) {
        await conn.run(
          'DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND space_id = $3',
          [tenantId, sub.user_id, sub.space_id],
        )
        removed += 1
      }
    }
    return removed
  }

  async function listPermissions(spaceId: string): Promise<KbPermissionRow[]> {
    return db.all<KbPermissionRow>(
      `SELECT p.*, u.account_kind AS target_account_kind
       FROM kb_permissions p
       LEFT JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.target_id AND p.target_type = 'user'
       WHERE p.tenant_id = $1 AND p.space_id = $2
       ORDER BY p.target_type ASC, p.target_id ASC`,
      [tenantId, spaceId],
    )
  }

  async function resolveSpaceMemberRoles(
    conn: Db,
    space: KbSpaceRow,
    rootPerms: readonly KbPermissionRow[],
  ): Promise<Map<string, KbAccessPermission>> {
    const [allUsers, allDepts] = await Promise.all([
      conn.all<{ id: string; department_id: string | null; status: string; account_kind: string }>(
        "SELECT id, department_id, status, account_kind FROM users WHERE tenant_id = $1 AND status = 'active' AND role <> 'secadmin'",
        [tenantId],
      ),
      conn.all<{ id: string; parent_id: string | null }>(
        'SELECT id, parent_id FROM departments WHERE tenant_id = $1',
        [tenantId],
      ),
    ])
    const roles = new Map<string, KbAccessPermission>()
    const grant = (userId: string, perm: KbAccessPermission): void => {
      const cur = roles.get(userId)
      if (cur === undefined || permRank(perm) > permRank(cur)) roles.set(userId, perm)
    }
    const activeUserIds = new Set(allUsers.map(u => u.id))
    const activeHumanIds = new Set(allUsers.filter(u => u.account_kind !== 'service').map(u => u.id))
    const childrenByDept = new Map<string, string[]>()
    for (const dept of allDepts) {
      if (dept.parent_id !== null) {
        const list = childrenByDept.get(dept.parent_id) ?? []
        list.push(dept.id)
        childrenByDept.set(dept.parent_id, list)
      }
    }
    const usersByDept = new Map<string, string[]>()
    for (const user of allUsers) {
      if (user.account_kind === 'service') continue
      if (user.department_id !== null) {
        const list = usersByDept.get(user.department_id) ?? []
        list.push(user.id)
        usersByDept.set(user.department_id, list)
      }
    }
    const collectDeptUsers = (deptId: string): string[] => {
      const seen = new Set<string>()
      const stack = [deptId]
      const out: string[] = []
      while (stack.length > 0) {
        const cur = stack.pop()
        if (cur === undefined || seen.has(cur)) continue
        seen.add(cur)
        for (const uid of usersByDept.get(cur) ?? []) out.push(uid)
        for (const child of childrenByDept.get(cur) ?? []) stack.push(child)
      }
      return out
    }
    for (const perm of rootPerms) {
      if ((perm.path_prefix_lower ?? '') !== '') continue
      if (perm.target_type === 'tenant') {
        for (const uid of activeHumanIds) grant(uid, perm.permission)
      } else if (perm.target_type === 'user') {
        if (activeUserIds.has(perm.target_id)) grant(perm.target_id, perm.permission)
      } else if (perm.target_type === 'department') {
        for (const uid of collectDeptUsers(perm.target_id)) grant(uid, perm.permission)
      }
    }
    if (rowSpaceType(space) === 'department') {
      const [profiles, bindings] = await Promise.all([
        conn.all<{ id: string; spec: string }>(
          `SELECT p.id, v.spec FROM profiles p
           JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version
           WHERE p.tenant_id = $1 AND p.archived_at IS NULL`,
          [tenantId],
        ),
        conn.all<{ profile_id: string; target_type: string; target_id: string }>(
          'SELECT profile_id, target_type, target_id FROM profile_bindings WHERE tenant_id = $1',
          [tenantId],
        ),
      ])
      const referencingProfileIds = new Set<string>()
      for (const profile of profiles) {
        let spec: Record<string, unknown>
        try { spec = JSON.parse(profile.spec) as Record<string, unknown> } catch (_badSpec) { continue /* Skip malformed profile JSON when computing member reach. */ }
        const entries = spec['knowledgeLibrary']
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
          const sid = typeof entry === 'string'
            ? entry
            : (typeof entry === 'object' && entry !== null && !Array.isArray(entry) && typeof (entry as Record<string, unknown>)['spaceId'] === 'string'
                ? (entry as Record<string, unknown>)['spaceId'] as string
                : '')
          if (sid === space.id) {
            referencingProfileIds.add(profile.id)
            break
          }
        }
      }
      if (referencingProfileIds.size > 0) {
        for (const binding of bindings) {
          if (!referencingProfileIds.has(binding.profile_id)) continue
          if (binding.target_type === 'tenant') {
            for (const uid of activeHumanIds) grant(uid, 'read')
          } else if (binding.target_type === 'user') {
            if (activeUserIds.has(binding.target_id)) grant(binding.target_id, 'read')
          } else if (binding.target_type === 'department') {
            for (const uid of collectDeptUsers(binding.target_id)) grant(uid, 'read')
          }
        }
      }
    }
    return roles
  }

  async function ensureFoldersInTx(tx: Db, spaceId: string, rawPath: string, actorId: string, now: number, changeRevision = 1): Promise<string> {
    const clean = normalizeFolderPrefix(rawPath)
    if (clean === '') return ''
    const parts = clean.split('/')
    let acc = ''
    for (const seg of parts) {
      acc = acc === '' ? seg : acc + '/' + seg
      const lower = acc.toLowerCase()
      const existing = await tx.get<{ id: string; deleted_at: number | null }>(
        'SELECT id, deleted_at FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND path_lower = $3',
        [tenantId, spaceId, lower],
      )
      if (existing === undefined) {
        await tx.run(
          'INSERT INTO kb_folders (id, tenant_id, space_id, path, path_lower, created_by, created_at, updated_at, change_revision, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, NULL)',
          [newId('kbf'), tenantId, spaceId, acc, lower, actorId, now, changeRevision],
        )
      } else if (existing.deleted_at !== null) {
        await tx.run(
          'UPDATE kb_folders SET path = $1, deleted_at = NULL, change_revision = $2, updated_at = $3 WHERE tenant_id = $4 AND id = $5',
          [acc, changeRevision, now, tenantId, existing.id],
        )
      }
    }
    return clean
  }

  async function assertProfileKnowledgeAllowed(entries: ReadonlyArray<KnowledgeLibraryEntry> | undefined): Promise<void> {
    if (entries === undefined || entries.length === 0) return
    const spaceIds = [...new Set(entries.map(entry => (typeof entry === 'string' ? entry : entry.spaceId)).filter(Boolean))]
    if (spaceIds.length === 0) return
    const placeholders = spaceIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
    const rows = await db.all<{ id: string; name: string; space_type: KbSpaceType }>(
      `SELECT id, name, space_type FROM kb_spaces WHERE tenant_id = $1 AND id IN (${placeholders})`,
      [tenantId, ...spaceIds],
    )
    const projectSpace = rows.find(row => rowSpaceType(row) === 'project')
    if (projectSpace !== undefined) {
      throw new HttpError(
        400,
        'kb_project_space_profile_forbidden',
        `project knowledge space "${projectSpace.name}" cannot be linked to a profile`,
      )
    }
  }

  async function listSpaceMembers(
    spaceId: string,
    options?: { actor?: User; crossDeptAllowed?: boolean },
  ): Promise<KbSpaceMemberView[]> {
    const space = await getSpaceRow(spaceId)
    if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const [perms, allUsers, allDepts] = await Promise.all([
      db.all<KbPermissionRow>("SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''", [tenantId, spaceId]),
      store.users(),
      store.departments(),
    ])
    const roles = await resolveSpaceMemberRoles(db, space, perms)
    const deptById = new Map(allDepts.map(d => [d.id, d.name]))
    let allowedDepts: Set<string> | undefined
    if (options?.crossDeptAllowed === false) {
      allowedDepts = await collectDeptSubtree(db, options.actor?.department_id ?? null)
    }
    const out: KbSpaceMemberView[] = []
    for (const user of allUsers) {
      if (user.status !== 'active' || user.account_kind !== 'human' || user.role === 'secadmin') continue
      const spacePermission = roles.get(user.id)
      if (spacePermission === undefined) continue
      const departmentName = user.department_id !== null ? deptById.get(user.department_id) : undefined
      const protectedOutOfScope = allowedDepts !== undefined
        && spacePermission !== 'manage'
        && (user.department_id === null || !allowedDepts.has(user.department_id))
      out.push({
        id: user.id,
        name: user.name,
        ...(user.email !== null && user.email !== '' ? { email: user.email } : {}),
        departmentId: user.department_id,
        ...(departmentName !== undefined ? { departmentName } : {}),
        spacePermission,
        ...(protectedOutOfScope ? { protectedOutOfScope: true } : {}),
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  }

  async function listFolderPermissions(spaceId: string): Promise<KbFolderPermissionView[]> {
    const space = await getSpaceRow(spaceId)
    if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const [perms, allDepts] = await Promise.all([
      db.all<KbPermissionRow>("SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower <> '' ORDER BY path_prefix_lower ASC, created_at ASC", [tenantId, spaceId]),
      store.departments(),
    ])
    const userIds = [...new Set(perms.filter(p => p.target_type === 'user').map(p => p.target_id))]
    const users = userIds.length === 0 ? [] : await store.usersByIds(userIds)
    const userById = new Map(users.map(u => [u.id, u]))
    const deptById = new Map(allDepts.map(d => [d.id, d.name]))
    return perms.map((perm) => {
      const user = perm.target_type === 'user' ? userById.get(perm.target_id) : undefined
      const deptName = perm.target_type === 'department'
        ? deptById.get(perm.target_id)
        : (user?.department_id !== null && user?.department_id !== undefined ? deptById.get(user.department_id) : undefined)
      const targetName = user?.name ?? (perm.target_type === 'department' ? deptName : undefined)
      return {
        id: perm.id,
        pathPrefix: normalizeFolderPrefix(perm.path_prefix ?? ''),
        targetType: perm.target_type,
        targetId: perm.target_id,
        ...(targetName !== undefined ? { targetName } : {}),
        ...(user?.email !== null && user?.email !== undefined && user.email !== '' ? { targetEmail: user.email } : {}),
        ...(deptName !== undefined ? { departmentName: deptName } : {}),
        permission: perm.permission,
      }
    })
  }

  async function replacePermissions(
    spaceId: string,
    rules: ReadonlyArray<KbPermissionInput>,
    actorId: string,
    scopePathPrefix?: string,
    options?: {
      actor?: User
      isGlobalSecurityAdmin?: boolean
      allowCrossDept?: boolean
      source?: 'console' | 'client_folder' | 'client_space_members'
    },
  ): Promise<KbPermissionRow[]> {
    const source = options?.source ?? 'console'
    const scope = scopePathPrefix === undefined ? undefined : normalizeFolderPrefix(scopePathPrefix)
    if (source === 'console' && scope !== undefined && scope !== '') {
      throw new HttpError(400, 'kb_folder_perms_client_managed', 'folder-level permissions are managed by space managers in the desktop client')
    }
    if (source === 'client_folder' && (scope === undefined || scope === '')) {
      throw new HttpError(400, 'invalid_kb_folder_path', 'folder pathPrefix is required')
    }
    if (source === 'client_space_members' && scope !== undefined && scope !== '') {
      throw new HttpError(400, 'invalid_kb_permission', 'space member updates only apply at space root')
    }
    const isGlobalSecurityAdmin = options?.isGlobalSecurityAdmin !== false
    const normalized: KbPermissionInput[] = []
    const seen = new Set<string>()
    for (const rule of rules) {
      if (rule.targetType !== 'tenant' && rule.targetType !== 'department' && rule.targetType !== 'user') {
        throw new HttpError(400, 'invalid_kb_permission', 'invalid targetType')
      }
      if (rule.permission !== 'read' && rule.permission !== 'maintain' && rule.permission !== 'manage') {
        throw new HttpError(400, 'invalid_kb_permission', 'invalid permission')
      }
      if (rule.targetType === 'tenant' && rule.permission !== 'read') {
        throw new HttpError(400, 'invalid_kb_permission', 'tenant-wide maintain or manage permission is not allowed')
      }
      const targetId = rule.targetType === 'tenant' ? tenantId : rule.targetId.trim()
      if (targetId === '') throw new HttpError(400, 'invalid_kb_permission', 'targetId is required')
      const pathPrefix = normalizeFolderPrefix(rule.pathPrefix ?? scope ?? '')
      if (source === 'console' && pathPrefix !== '') {
        throw new HttpError(400, 'kb_folder_perms_client_managed', 'folder-level permissions are managed by space managers in the desktop client')
      }
      if (source === 'client_folder') {
        if (rule.targetType !== 'user') {
          throw new HttpError(400, 'invalid_kb_permission', 'folder sharers must be individual space members')
        }
        if (rule.permission !== 'maintain') {
          throw new HttpError(400, 'invalid_kb_permission', 'folder-level permissions only assign sharers (maintain)')
        }
      }
      if (source === 'client_space_members') {
        if (rule.targetType !== 'user') {
          throw new HttpError(400, 'kb_project_space_user_only', 'project space members must be individual users')
        }
        if (pathPrefix !== '') {
          throw new HttpError(400, 'invalid_kb_permission', 'space member updates only apply at space root')
        }
        if (rule.permission === 'manage') {
          throw new HttpError(403, 'kb_manage_delegation_forbidden', 'only security administrators can change space managers')
        }
      }
      if (rule.permission === 'manage' && pathPrefix !== '') {
        throw new HttpError(400, 'invalid_kb_permission', 'manage permission is only allowed at space root')
      }
      if (scope !== undefined && pathPrefix.toLowerCase() !== scope.toLowerCase()) throw new HttpError(400, 'invalid_kb_permission', 'rule pathPrefix must match scope')
      if (options?.actor?.role === 'secadmin' && rule.targetType === 'user' && targetId === options.actor.id) {
        throw new HttpError(403, 'kb_self_delegation_forbidden', 'security administrators cannot grant knowledge space permissions to themselves')
      }
      const key = pathPrefix.toLowerCase() + ':' + rule.targetType + ':' + targetId
      if (seen.has(key)) {
        const idx = normalized.findIndex(r => r.targetType === rule.targetType && r.targetId === targetId && (r.pathPrefix ?? '').toLowerCase() === pathPrefix.toLowerCase())
        if (idx >= 0) {
          const existing = normalized[idx]
          if (existing !== undefined && permRank(rule.permission) > permRank(existing.permission)) existing.permission = rule.permission
        }
        continue
      }
      seen.add(key)
      normalized.push({ targetType: rule.targetType, targetId, permission: rule.permission, pathPrefix })
    }
    if (options?.actor?.role === 'secadmin') {
      const actorDeptChain = new Set(await store.departmentChain(options.actor.department_id))
      for (const rule of normalized) {
        if (rule.permission === 'manage' && ((rule.targetType === 'department' && actorDeptChain.has(rule.targetId)) || rule.targetType === 'tenant')) {
          throw new HttpError(403, 'kb_self_delegation_forbidden', 'security administrators cannot delegate space manage permission to their own department')
        }
      }
    }
    const now = Date.now()
    await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      if (source === 'client_space_members') {
        if (space.archived_at !== null) {
          throw new HttpError(409, 'kb_space_archived', 'knowledge space is archived')
        }
        if (rowSpaceType(space) !== 'project') {
          throw new HttpError(400, 'kb_project_space_only', 'client member management is only available for project spaces')
        }
      }
      if (rowSpaceType(space) === 'project') {
        const disallowed = normalized.find(rule => rule.targetType !== 'user')
        if (disallowed !== undefined) {
          throw new HttpError(400, 'kb_project_space_user_only', 'project knowledge spaces only support explicit member permissions')
        }
      }
      const deptIds = [...new Set(normalized.filter(r => r.targetType === 'department').map(r => r.targetId))]
      const userIds = [...new Set(normalized.filter(r => r.targetType === 'user').map(r => r.targetId))]
      let targetUsers: Array<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }> = []
      if (deptIds.length > 0) {
        const placeholders = deptIds.map((_, i) => '$' + String(i + 2)).join(', ')
        const found = await tx.all<{ id: string }>(
          `SELECT id FROM departments WHERE tenant_id = $1 AND id IN (${placeholders})`,
          [tenantId, ...deptIds],
        )
        const foundSet = new Set(found.map(d => d.id))
        const missing = deptIds.find(id => !foundSet.has(id))
        if (missing !== undefined) throw new HttpError(404, 'department_not_found', `department "${missing}" not found`)
      }
      if (userIds.length > 0) {
        const placeholders = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
        const found = await tx.all<{ id: string; department_id: string | null; status: string; role: string; account_kind: string }>(
          `SELECT id, department_id, status, role, account_kind FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
          [tenantId, ...userIds],
        )
        const foundById = new Map(found.map(u => [u.id, u]))
        for (const uid of userIds) {
          const target = foundById.get(uid)
          if (target === undefined) throw new HttpError(404, 'user_not_found', `user "${uid}" not found`)
          if (source === 'client_space_members' && (target.status !== 'active' || target.account_kind !== 'human' || target.role === 'secadmin')) {
            throw new HttpError(400, 'invalid_kb_member', `user "${uid}" cannot be assigned as a project space member`)
          }
        }
        targetUsers = found
      }
      if (source === 'client_folder') {
        const folderPath = scope as string
        const folderLower = folderPath.toLowerCase()
        await assertSpaceActiveForWrite(tx, spaceId)
        await assertFolderAncestorsNoFileCollision(tx, spaceId, folderPath)
        const rootPerms = await tx.all<KbPermissionRow>(
          "SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''",
          [tenantId, spaceId],
        )
        const memberRoles = await resolveSpaceMemberRoles(tx, space, rootPerms)
        for (const rule of normalized) {
          if (!memberRoles.has(rule.targetId)) {
            throw new HttpError(403, 'kb_target_not_space_member', 'folder sharers must already belong to this knowledge space')
          }
        }
        const nextRev = await nextSpaceRevision(tx, spaceId)
        await ensureFoldersInTx(tx, spaceId, folderPath, actorId, now, nextRev)
        await tx.run(
          'DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = $3',
          [tenantId, spaceId, folderLower],
        )
        for (const rule of normalized) {
          await tx.run(
            'INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
            [newId('kbp'), tenantId, spaceId, rule.targetType, rule.targetId, rule.permission, folderPath, folderLower, actorId, now],
          )
        }
        const { revision: folderPermRev } = await recomputeSpaceManifest(tx, spaceId, now, nextRev)
        await tx.run(
          'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
          [folderPermRev, tenantId, spaceId],
        )
        await store.bumpConfigAndKbRevision(tx)
        return
      }
      let effectiveRules = normalized
      const allSpacePerms = await tx.all<KbPermissionRow>(
        'SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2',
        [tenantId, spaceId],
      )
      const enforceManageLock = !isGlobalSecurityAdmin || source === 'client_space_members'
      if (enforceManageLock) {
        const existingManage = allSpacePerms.filter(r => r.permission === 'manage')
        const scopeExisting = allSpacePerms.filter(r => (r.path_prefix_lower ?? '') === '')
        const existingManageSet = new Set(existingManage.map(r => `${r.target_type}:${r.target_id}`))
        const incomingManage = normalized.filter(r => r.permission === 'manage')
        if (incomingManage.length > 0) {
          const incomingManageSet = new Set(incomingManage.map(r => `${r.targetType}:${r.targetId}`))
          if (incomingManageSet.size !== existingManageSet.size || [...incomingManageSet].some(k => !existingManageSet.has(k))) {
            throw new HttpError(403, 'kb_manage_delegation_forbidden', 'only security administrators can change space managers')
          }
        }
        const preservedNonEditableRules: KbPermissionInput[] = []
        if (source === 'client_space_members') {
          const existingNonManageUserIds = [...new Set(
            scopeExisting
              .filter(r => r.permission !== 'manage' && r.target_type === 'user')
              .map(r => r.target_id),
          )]
          if (existingNonManageUserIds.length > 0) {
            const ph = existingNonManageUserIds.map((_, i) => '$' + String(i + 2)).join(', ')
            const existingUserMeta = await tx.all<{ id: string; status: string; account_kind: string; role: string }>(
              `SELECT id, status, account_kind, role FROM users WHERE tenant_id = $1 AND id IN (${ph})`,
              [tenantId, ...existingNonManageUserIds],
            )
            const nonEditableUserIds = new Set(
              existingUserMeta
                .filter(u => u.status !== 'active' || u.account_kind !== 'human' || u.role === 'secadmin')
                .map(u => u.id),
            )
            for (const row of scopeExisting) {
              if (row.permission !== 'manage' && row.target_type === 'user' && nonEditableUserIds.has(row.target_id)) {
                preservedNonEditableRules.push({
                  targetType: 'user',
                  targetId: row.target_id,
                  permission: row.permission,
                  pathPrefix: '',
                })
              }
            }
          }
        }
        const preservedOutOfScope: KbPermissionInput[] = []
        const tenant = await store.tenant()
        const enforceCrossDept = options?.allowCrossDept === false
          || (options?.allowCrossDept === undefined && !isGlobalSecurityAdmin && tenant.kb_space_manager_cross_dept === 0)
        if (enforceCrossDept) {
          const actorDeptId = options?.actor?.department_id ?? null
          const allowedDepts = await collectDeptSubtree(tx, actorDeptId)
          const userDeptMap = new Map(targetUsers.map(u => [u.id, u.department_id]))
          const missingExistingUserIds = [...new Set(
            scopeExisting
              .filter(r => r.permission !== 'manage' && r.target_type === 'user' && !userDeptMap.has(r.target_id))
              .map(r => r.target_id),
          )]
          if (missingExistingUserIds.length > 0) {
            const placeholders = missingExistingUserIds.map((_, i) => '$' + String(i + 2)).join(', ')
            const existingUsers = await tx.all<{ id: string; department_id: string | null }>(
              `SELECT id, department_id FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
              [tenantId, ...missingExistingUserIds],
            )
            for (const u of existingUsers) userDeptMap.set(u.id, u.department_id)
          }
          const isInActorDeptScope = (targetType: string, targetId: string): boolean => {
            if (targetType === 'tenant') return false
            if (targetType === 'department') return allowedDepts.has(targetId)
            const targetDept = userDeptMap.get(targetId) ?? null
            return targetDept !== null && allowedDepts.has(targetDept)
          }
          const preservedSignatures = new Set<string>()
          for (const row of scopeExisting) {
            if (row.permission === 'manage') continue
            if (!isInActorDeptScope(row.target_type, row.target_id)) {
              const pfx = row.path_prefix ?? ''
              preservedOutOfScope.push({
                targetType: row.target_type,
                targetId: row.target_id,
                permission: row.permission,
                pathPrefix: pfx,
              })
              preservedSignatures.add(`${pfx.toLowerCase()}:${row.target_type}:${row.target_id}:${row.permission}`)
            }
          }
          const rulesToCheck = normalized.filter(r => r.permission !== 'manage')
          for (const rule of rulesToCheck) {
            if (isInActorDeptScope(rule.targetType, rule.targetId)) continue
            const sig = `${(rule.pathPrefix ?? '').toLowerCase()}:${rule.targetType}:${rule.targetId}:${rule.permission}`
            if (preservedSignatures.has(sig)) continue
            if (actorDeptId === null) {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'space manager must belong to a department to grant permissions when cross-department sharing is disabled')
            }
            if (rule.targetType === 'tenant') {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'tenant-wide sharing requires cross-department permission')
            }
            if (rule.targetType === 'department') {
              throw new HttpError(403, 'kb_cross_dept_forbidden', 'cannot grant permission to another department')
            }
            throw new HttpError(403, 'kb_cross_dept_forbidden', 'cannot grant permission to users outside your department')
          }
        }
        const preservedManage: KbPermissionInput[] = existingManage.map(r => ({
          targetType: r.target_type,
          targetId: r.target_id,
          permission: 'manage',
          pathPrefix: '',
        }))
        const merged = new Map<string, KbPermissionInput>()
        for (const rule of [...preservedNonEditableRules, ...preservedOutOfScope, ...normalized.filter(r => r.permission !== 'manage'), ...preservedManage]) {
          const key = (rule.pathPrefix ?? '').toLowerCase() + ':' + rule.targetType + ':' + rule.targetId
          const cur = merged.get(key)
          if (cur === undefined || permRank(rule.permission) > permRank(cur.permission)) merged.set(key, rule)
        }
        effectiveRules = [...merged.values()]
      }
      await tx.run("DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''", [tenantId, spaceId])
      for (const rule of effectiveRules) {
        await tx.run(
          "INSERT INTO kb_permissions (id, tenant_id, space_id, target_type, target_id, permission, path_prefix, path_prefix_lower, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, '', '', $7, $8)",
          [newId('kbp'), tenantId, spaceId, rule.targetType, rule.targetId, rule.permission, actorId, now],
        )
      }
      // Cascade-revoke folder grants whose target lost space-level membership (including legacy department/tenant folder rules).
      const newRootPerms = await tx.all<KbPermissionRow>(
        "SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = ''",
        [tenantId, spaceId],
      )
      const remainingMembers = await resolveSpaceMemberRoles(tx, space, newRootPerms)
      const hasTenantRoot = newRootPerms.some(r => r.target_type === 'tenant' && r.target_id === tenantId)
      const coveredDeptIds = new Set<string>()
      if (!hasTenantRoot && allSpacePerms.some(r => (r.path_prefix_lower ?? '') !== '' && r.target_type === 'department')) {
        const allDepts = await tx.all<{ id: string; parent_id: string | null }>(
          'SELECT id, parent_id FROM departments WHERE tenant_id = $1',
          [tenantId],
        )
        const childrenByDept = new Map<string, string[]>()
        for (const dept of allDepts) {
          if (dept.parent_id !== null) {
            const list = childrenByDept.get(dept.parent_id) ?? []
            list.push(dept.id)
            childrenByDept.set(dept.parent_id, list)
          }
        }
        const stack = newRootPerms.filter(r => r.target_type === 'department').map(r => r.target_id)
        while (stack.length > 0) {
          const cur = stack.pop()
          if (cur === undefined || coveredDeptIds.has(cur)) continue
          coveredDeptIds.add(cur)
          for (const child of childrenByDept.get(cur) ?? []) stack.push(child)
        }
      }
      const subPerms = allSpacePerms.filter(r => (r.path_prefix_lower ?? '') !== '')
      for (const subPerm of subPerms) {
        const lostAccess = subPerm.target_type === 'user'
          ? !remainingMembers.has(subPerm.target_id)
          : subPerm.target_type === 'tenant'
            ? !hasTenantRoot
            : subPerm.target_type === 'department'
              ? !hasTenantRoot && !coveredDeptIds.has(subPerm.target_id)
              : false
        if (lostAccess) {
          await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, subPerm.id])
        }
      }
      await pruneUnauthorizedSubscriptions(tx, { spaceId })
      const { revision: permRev } = await recomputeSpaceManifest(tx, spaceId, now)
      await tx.run(
        'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
        [permRev, tenantId, spaceId],
      )
      await store.bumpConfigAndKbRevision(tx)
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return listPermissions(spaceId)
  }

  async function assertFolderAncestorsNoFileCollision(
    tx: Db,
    spaceId: string,
    folderPath: string,
    excludeDocIds?: ReadonlySet<string>,
  ): Promise<void> {
    const parts = folderPath.split('/')
    let acc = ''
    for (const seg of parts) {
      acc = acc === '' ? seg : acc + '/' + seg
      const fileConflict = await tx.get<{ id: string; rel_path: string }>(
        'SELECT id, rel_path FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower = $3',
        [tenantId, spaceId, acc.toLowerCase()],
      )
      if (fileConflict !== undefined && excludeDocIds?.has(fileConflict.id) !== true) {
        throw new HttpError(409, 'kb_path_conflict', `path collides with existing file "${fileConflict.rel_path}"`)
      }
    }
  }

  async function createFolder(spaceId: string, rawPath: string, actorId: string): Promise<{ path: string; created: boolean }> {
    const clean = normalizeFolderPrefix(rawPath)
    if (clean === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      await assertSpaceActiveForWrite(tx, spaceId)
      await assertFolderAncestorsNoFileCollision(tx, spaceId, clean)
      const already = await tx.get<{ id: string; path: string }>(
        'SELECT id, path FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND path_lower = $3 AND deleted_at IS NULL',
        [tenantId, spaceId, clean.toLowerCase()],
      )
      const nextRev = already === undefined ? await nextSpaceRevision(tx, spaceId) : undefined
      await ensureFoldersInTx(tx, spaceId, clean, actorId, now, nextRev ?? 1)
      if (already === undefined) {
        await recomputeSpaceManifest(tx, spaceId, now, nextRev)
        await store.bumpConfigAndKbRevision(tx)
      }
      return { path: already?.path ?? clean, created: already === undefined }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  async function deleteFolder(
    spaceId: string,
    rawPath: string,
    options?: { recursive?: boolean },
  ): Promise<{ path: string; deletedDocuments: number; deletedFolders: number; removedPermissions: number }> {
    const clean = normalizeFolderPrefix(rawPath)
    if (clean === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const cleanLower = clean.toLowerCase()
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, spaceId)
      await assertSpaceActiveForWrite(tx, spaceId)
      const [docs, folders] = await Promise.all([
        tx.all<KbDocumentRow>(
          'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
        tx.all<KbFolderRow>(
          'SELECT * FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
      ])
      if (docs.some(doc => doc.rel_path_lower === cleanLower)) {
        throw new HttpError(404, 'kb_folder_not_found', 'folder not found')
      }
      const matchedDocs = docs.filter(doc => doc.rel_path_lower.startsWith(cleanLower + '/'))
      const matchedFolders = folders.filter(folder => matchPathPrefix(folder.path_lower, cleanLower))
      if (matchedDocs.length === 0 && matchedFolders.length === 0) {
        throw new HttpError(404, 'kb_folder_not_found', 'folder not found')
      }
      if (matchedDocs.length > 0 && options?.recursive !== true) {
        throw new HttpError(409, 'kb_folder_not_empty', `folder still contains ${matchedDocs.length} document(s)`)
      }
      const nextRev = await nextSpaceRevision(tx, spaceId)
      for (const doc of matchedDocs) {
        await tx.run(
          'UPDATE kb_documents SET deleted_at = $1, deleted_flag_key = $2, updated_at = $1, change_revision = $3, doc_revision = doc_revision + 1 WHERE tenant_id = $4 AND id = $5',
          [now, doc.id, nextRev, tenantId, doc.id],
        )
        await deleteKbDocumentSearch(tx, tenantId, doc.id)
      }
      for (const folder of matchedFolders) {
        await tx.run(
          'UPDATE kb_folders SET deleted_at = $1, change_revision = $2, updated_at = $1 WHERE tenant_id = $3 AND id = $4',
          [now, nextRev, tenantId, folder.id],
        )
      }
      const perms = await tx.all<KbPermissionRow>(
        "SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower <> ''",
        [tenantId, spaceId],
      )
      const removedPerms = perms.filter(rule => matchPathPrefix(rule.path_prefix_lower ?? '', cleanLower))
      for (const rule of removedPerms) {
        await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
      }
      await recomputeSpaceManifest(tx, spaceId, now, nextRev)
      await store.bumpConfigAndKbRevision(tx)
      return {
        path: clean,
        deletedDocuments: matchedDocs.length,
        deletedFolders: matchedFolders.length,
        removedPermissions: removedPerms.length,
      }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  async function renameFolder(
    spaceId: string,
    fromRaw: string,
    toRaw: string,
    actorId: string,
    options?: { targetSpaceId?: string; allowCrossSpaceProfileRewrite?: boolean },
  ): Promise<{ fromPrefix: string; toPrefix: string; targetSpaceId: string; movedDocuments: number; updatedRules: number; updatedProfiles: number; updatedProfileIds: string[] }> {
    const fromPrefix = normalizeFolderPrefix(fromRaw)
    const toPrefix = normalizeFolderPrefix(toRaw)
    const destSpaceId = options?.targetSpaceId !== undefined && options.targetSpaceId.trim() !== ''
      ? options.targetSpaceId.trim()
      : spaceId
    const crossSpace = destSpaceId !== spaceId
    if (fromPrefix === '' || toPrefix === '') {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix must be non-empty prefixes')
    }
    if (!crossSpace && fromPrefix.toLowerCase() === toPrefix.toLowerCase()) {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix must be different non-empty prefixes')
    }
    if (!crossSpace && matchPathPrefix(toPrefix.toLowerCase(), fromPrefix.toLowerCase())) {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'cannot move a folder into itself')
    }
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      const lockIds = crossSpace ? [spaceId, destSpaceId].sort() : [spaceId]
      for (const sid of lockIds) {
        await lockSpace(tx, tenantId, sid)
      }
      await assertSpaceActiveForWrite(tx, spaceId)
      const destSpace = crossSpace ? await assertSpaceActiveForWrite(tx, destSpaceId) : undefined
      const [docs, folders] = await Promise.all([
        tx.all<KbDocumentRow>(
          'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
        tx.all<KbFolderRow>(
          'SELECT * FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, spaceId],
        ),
      ])
      const fromLower = fromPrefix.toLowerCase()
      if (docs.some(doc => doc.rel_path_lower === fromLower)) {
        throw new HttpError(404, 'kb_folder_not_found', 'source folder not found')
      }
      const sourceDocs = docs
        .filter(doc => doc.rel_path_lower.startsWith(fromLower + '/'))
        .sort((a, b) => a.rel_path_lower.length - b.rel_path_lower.length || a.rel_path_lower.localeCompare(b.rel_path_lower))
      const sourceFolders = folders.filter(folder => matchPathPrefix(folder.path_lower, fromLower))
      if (sourceDocs.length === 0 && sourceFolders.length === 0) throw new HttpError(404, 'kb_folder_not_found', 'source folder not found')
      const sourceDocIdSet = new Set(sourceDocs.map(doc => doc.id))
      const destinationLower = toPrefix.toLowerCase()
      if (crossSpace) {
        const [destDocs, destFolders] = await Promise.all([
          tx.all<KbDocumentRow>(
            'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
            [tenantId, destSpaceId],
          ),
          tx.all<KbFolderRow>(
            'SELECT * FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
            [tenantId, destSpaceId],
          ),
        ])
        if (destDocs.length + sourceDocs.length > MAX_DOCUMENTS_PER_SPACE) {
          throw new HttpError(400, 'kb_space_doc_limit', `knowledge space reached maximum document limit (${String(MAX_DOCUMENTS_PER_SPACE)})`)
        }
        if (destSpace !== undefined && destSpace.quota_bytes !== null && destSpace.quota_bytes !== undefined) {
          const destUsedBytes = destDocs.reduce((sum, doc) => sum + Number(doc.size_bytes), 0)
          const movingBytes = sourceDocs.reduce((sum, doc) => sum + Number(doc.size_bytes), 0)
          if (destUsedBytes + movingBytes > Number(destSpace.quota_bytes)) {
            throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
          }
        }
        await assertFolderAncestorsNoFileCollision(tx, destSpaceId, toPrefix)
        if (destDocs.some(doc => doc.rel_path_lower === destinationLower || doc.rel_path_lower.startsWith(destinationLower + '/'))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder conflicts with existing documents')
        }
        if (destFolders.some(folder => folder.path_lower === destinationLower || folder.path_lower.startsWith(destinationLower + '/'))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder already exists')
        }
      } else {
        await assertFolderAncestorsNoFileCollision(tx, spaceId, toPrefix, sourceDocIdSet)
        if (docs.some(doc => !sourceDocs.includes(doc) && (doc.rel_path_lower === destinationLower || doc.rel_path_lower.startsWith(destinationLower + '/')))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder conflicts with existing documents')
        }
        if (folders.some(folder => !sourceFolders.includes(folder) && (folder.path_lower === destinationLower || folder.path_lower.startsWith(destinationLower + '/')))) {
          throw new HttpError(409, 'kb_path_conflict', 'destination folder already exists')
        }
      }
      const sourceNextRev = await nextSpaceRevision(tx, spaceId)
      const destNextRev = crossSpace ? await nextSpaceRevision(tx, destSpaceId) : sourceNextRev
      const renamePath = (path: string): string => path.slice(fromPrefix.length) === '' ? toPrefix : toPrefix + path.slice(fromPrefix.length)
      // Soft-delete source folders before moving documents so same-space upward moves do not collide with old folder rows.
      for (const folder of sourceFolders) {
        await tx.run(
          'UPDATE kb_folders SET deleted_at = $1, change_revision = $2, updated_at = $1 WHERE tenant_id = $3 AND id = $4',
          [now, sourceNextRev, tenantId, folder.id],
        )
      }
      for (const doc of sourceDocs) {
        const nextPath = normalizeRelPath(renamePath(doc.rel_path)).relPath
        const nextLower = nextPath.toLowerCase()
        await assertNoPathCollision(tx, destSpaceId, nextLower, crossSpace ? undefined : sourceDocIdSet)
        await tx.run(
          'UPDATE kb_documents SET space_id = $1, rel_path = $2, rel_path_lower = $3, updated_at = $4, change_revision = $5, doc_revision = doc_revision + 1 WHERE tenant_id = $6 AND id = $7',
          [destSpaceId, nextPath, nextLower, now, destNextRev, tenantId, doc.id],
        )
        const prevSearch = await tx.get<{ body_text: string; indexed_sha256: string }>(
          'SELECT body_text, indexed_sha256 FROM kb_document_search WHERE tenant_id = $1 AND document_id = $2',
          [tenantId, doc.id],
        )
        await upsertKbDocumentSearch(tx, {
          tenantId,
          documentId: doc.id,
          spaceId: destSpaceId,
          relPath: nextPath,
          title: doc.title,
          tagsText: parseTags(doc.tags).join(' '),
          summaryText: doc.summary ?? '',
          bodyText: prevSearch?.body_text ?? '',
          indexedSha256: prevSearch?.indexed_sha256 ?? '',
          updatedAt: now,
        })
      }
      if (sourceFolders.length > 0) {
        for (const folder of sourceFolders) {
          await ensureFoldersInTx(tx, destSpaceId, renamePath(folder.path), actorId, now, destNextRev)
        }
      } else {
        await ensureFoldersInTx(tx, destSpaceId, toPrefix, actorId, now, destNextRev)
      }
      const permissions = await tx.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId])
      const movedRules = permissions.filter(rule => matchPathPrefix(rule.path_prefix_lower ?? '', fromLower))
      if (crossSpace) {
        for (const rule of movedRules) {
          await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
        }
      } else {
        const untouchedRules = permissions.filter(rule => !movedRules.includes(rule))
        const merged = new Map<string, { row: KbPermissionRow; pathPrefix: string }>()
        for (const rule of [...untouchedRules, ...movedRules]) {
          const pathPrefix = movedRules.includes(rule)
            ? (rule.path_prefix_lower === fromLower ? toPrefix : toPrefix + rule.path_prefix.slice(fromPrefix.length))
            : (rule.path_prefix ?? '')
          const key = pathPrefix.toLowerCase() + ':' + rule.target_type + ':' + rule.target_id
          const existing = merged.get(key)
          if (existing === undefined || permRank(rule.permission) > permRank(existing.row.permission)) merged.set(key, { row: rule, pathPrefix })
        }
        const keptIds = new Set([...merged.values()].map(item => item.row.id))
        for (const rule of permissions) {
          if (!keptIds.has(rule.id)) {
            await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
          }
        }
        const orderedMerged = [...merged.values()].sort(
          (a, b) => (a.row.path_prefix_lower ?? '').length - (b.row.path_prefix_lower ?? '').length
            || (a.row.path_prefix_lower ?? '').localeCompare(b.row.path_prefix_lower ?? ''),
        )
        for (const item of orderedMerged) {
          const nextLower = item.pathPrefix.toLowerCase()
          if (item.row.path_prefix === item.pathPrefix && item.row.path_prefix_lower === nextLower) continue
          await tx.run(
            'UPDATE kb_permissions SET permission = $1, path_prefix = $2, path_prefix_lower = $3 WHERE tenant_id = $4 AND id = $5',
            [item.row.permission, item.pathPrefix, nextLower, tenantId, item.row.id],
          )
        }
      }
      const profiles = await tx.all<{ id: string; current_version: number; spec: string }>(
        `SELECT p.id, p.current_version, v.spec FROM profiles p
         JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version
         WHERE p.tenant_id = $1 AND p.archived_at IS NULL`, [tenantId],
      )
      const updatedProfileIds: string[] = []
      const destIsProject = destSpace !== undefined && rowSpaceType(destSpace) === 'project'
      const allowCrossSpaceProfileRewrite = options?.allowCrossSpaceProfileRewrite !== false
      for (const profile of profiles.sort((a, b) => a.id.localeCompare(b.id))) {
        let spec: Record<string, unknown>
        try { spec = JSON.parse(profile.spec) as Record<string, unknown> } catch { continue }
        const entries = spec['knowledgeLibrary']
        if (!Array.isArray(entries)) continue
        let changed = false
        const mappedEntries: KnowledgeLibraryEntry[] = []
        for (const entry of entries) {
          if (typeof entry === 'string') {
            mappedEntries.push(entry)
            continue
          }
          if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
          const ref = entry as Record<string, unknown>
          const entrySpaceId = typeof ref['spaceId'] === 'string' ? ref['spaceId'] : ''
          const rawPrefix = typeof ref['pathPrefix'] === 'string' ? ref['pathPrefix'] : ''
          if (entrySpaceId === '') continue
          if (entrySpaceId !== spaceId || typeof ref['pathPrefix'] !== 'string') {
            mappedEntries.push(rawPrefix === '' ? entrySpaceId : { spaceId: entrySpaceId, pathPrefix: rawPrefix })
            continue
          }
          const prefix = normalizeFolderPrefix(rawPrefix)
          if (!matchPathPrefix(prefix.toLowerCase(), fromLower)) {
            mappedEntries.push(prefix === '' ? entrySpaceId : { spaceId: entrySpaceId, pathPrefix: prefix })
            continue
          }
          if (crossSpace && !allowCrossSpaceProfileRewrite) {
            throw new HttpError(
              403,
              'kb_folder_profile_rewrite_forbidden',
              'folder is linked to active profiles and requires a full administrator to move across spaces',
            )
          }
          if (crossSpace && destIsProject) {
            throw new HttpError(
              400,
              'kb_project_space_profile_forbidden',
              'cannot move a folder linked to active profiles into a project knowledge space',
            )
          }
          changed = true
          mappedEntries.push({ spaceId: destSpaceId, pathPrefix: toPrefix + prefix.slice(fromPrefix.length) })
        }
        if (!changed) continue
        const normalizedEntries = normalizeKnowledgeLibrary(mappedEntries)
        const version = Number(profile.current_version) + 1
        const updated = await tx.run('UPDATE profiles SET current_version = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND current_version = $5', [version, now, tenantId, profile.id, profile.current_version])
        if (updated !== 1) throw new HttpError(409, 'profile_conflict', 'profile changed while knowledge folder was being renamed')
        await tx.run('INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [tenantId, profile.id, version, JSON.stringify({ ...spec, knowledgeLibrary: normalizedEntries }), crossSpace ? 'knowledge folder moved across spaces' : 'knowledge folder renamed', actorId, now])
        updatedProfileIds.push(profile.id)
      }
      await recomputeSpaceManifest(tx, spaceId, now, sourceNextRev)
      if (crossSpace) {
        await tx.run(
          'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
          [sourceNextRev, tenantId, spaceId],
        )
        await recomputeSpaceManifest(tx, destSpaceId, now, destNextRev)
      }
      await store.bumpConfigAndKbRevision(tx)
      return {
        fromPrefix,
        toPrefix,
        targetSpaceId: destSpaceId,
        movedDocuments: sourceDocs.length,
        updatedRules: movedRules.length,
        updatedProfiles: updatedProfileIds.length,
        updatedProfileIds,
      }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  async function existingDocPaths(spaceId: string, candidates: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(candidates.map(c => normalizeFolderPrefix(c).toLowerCase()).filter(Boolean))]
    const found = new Set<string>()
    for (let offset = 0; offset < unique.length; offset += 200) {
      const slice = unique.slice(offset, offset + 200)
      const placeholders = slice.map((_, idx) => '$' + String(idx + 3)).join(', ')
      const rows = await db.all<{ rel_path_lower: string }>(
        `SELECT rel_path_lower FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND rel_path_lower IN (${placeholders})`,
        [tenantId, spaceId, ...slice],
      )
      for (const row of rows) found.add(row.rel_path_lower)
    }
    return found
  }

  async function effectiveAccess(person: User, spaceId: string): Promise<KnowledgeAccess> {
    const [perms, profileRefs, space, profileMap] = await Promise.all([
      db.all<KbPermissionRow>('SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2', [tenantId, spaceId]),
      profileKnowledgeForUser(person),
      getSpaceRow(spaceId),
      activeProfileKnowledgeMap(),
    ])
    if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const activeDocPathSet = await existingDocPaths(spaceId, perms.map(rule => normalizeFolderPrefix(rule.path_prefix ?? '')))
    const chain = new Set(await store.departmentChain(person.department_id))
    const read: string[] = []
    const maintain: string[] = []
    let canManage = false
    const sources: KnowledgeAccess['sources'] = []
    const isServiceAccount = person.account_kind === 'service'
    for (const rule of perms) {
      const hit = (!isServiceAccount && rule.target_type === 'tenant' && rule.target_id === tenantId)
        || (!isServiceAccount && rule.target_type === 'department' && chain.has(rule.target_id))
        || (rule.target_type === 'user' && rule.target_id === person.id)
      if (!hit) continue
      const prefix = normalizeFolderPrefix(rule.path_prefix ?? '')
      if (rule.permission === 'manage') {
        canManage = true
        maintain.push(prefix)
      } else if (rule.permission === 'maintain') {
        maintain.push(prefix)
      }
      read.push(prefix)
      const kind: 'space' | 'folder' | 'file' = prefix === '' ? 'space' : (activeDocPathSet.has(prefix.toLowerCase()) ? 'file' : 'folder')
      sources.push({ kind, targetType: rule.target_type, targetId: rule.target_id, pathPrefix: prefix, permission: rule.permission })
    }
    const spaceProfilePrefixes = rowSpaceType(space) === 'project' ? [] : (profileRefs.get(spaceId) ?? [])
    for (const prefix of spaceProfilePrefixes) {
      read.push(prefix)
      const profile = (profileMap.get(spaceId) ?? []).find(item => item.pathPrefix.toLowerCase() === prefix.toLowerCase())
      sources.push({ kind: 'profile', ...(profile === undefined ? {} : { profileId: profile.id, profileName: profile.name }), pathPrefix: prefix, permission: 'read' })
    }
    for (const prefix of maintain) read.push(prefix)
    const readPrefixes = reducePrefixes(read)
    const maintainPrefixes = reducePrefixes(maintain)
    return {
      readPrefixes,
      maintainPrefixes,
      effectiveSyncMode: space.sync_policy === 'auto' || spaceProfilePrefixes.length > 0 ? 'auto' : 'optional',
      hasFolderRules: perms.some(rule => (rule.path_prefix ?? '') !== '') || spaceProfilePrefixes.some(prefix => prefix !== ''),
      canManage,
      permission: canManage ? 'manage' : maintainPrefixes.length > 0 ? 'maintain' : readPrefixes.length > 0 ? 'read' : undefined,
      sources,
    }
  }

  async function listEffectiveSpacePermissions(person: User): Promise<Array<{ id: string; name: string; permission: KbAccessPermission }>> {
    const isServiceAccount = person.account_kind === 'service'
    const [spaces, perms, profileRefs, chain] = await Promise.all([
      db.all<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL ORDER BY name ASC, id ASC', [tenantId]),
      isServiceAccount
        ? db.all<Pick<KbPermissionRow, 'space_id' | 'target_type' | 'target_id' | 'permission'>>(
            "SELECT space_id, target_type, target_id, permission FROM kb_permissions WHERE tenant_id = $1 AND target_type = 'user' AND target_id = $2",
            [tenantId, person.id],
          )
        : db.all<Pick<KbPermissionRow, 'space_id' | 'target_type' | 'target_id' | 'permission'>>(
            'SELECT space_id, target_type, target_id, permission FROM kb_permissions WHERE tenant_id = $1',
            [tenantId],
          ),
      profileKnowledgeForUser(person),
      isServiceAccount ? Promise.resolve([] as string[]) : store.departmentChain(person.department_id),
    ])
    const deptSet = new Set(chain)
    const bestPermBySpace = new Map<string, KbAccessPermission>()
    const upgrade = (spaceId: string, perm: KbAccessPermission): void => {
      const cur = bestPermBySpace.get(spaceId)
      if (cur === undefined || permRank(perm) > permRank(cur)) bestPermBySpace.set(spaceId, perm)
    }
    for (const rule of perms) {
      const hit = (!isServiceAccount && rule.target_type === 'tenant' && rule.target_id === tenantId)
        || (!isServiceAccount && rule.target_type === 'department' && deptSet.has(rule.target_id))
        || (rule.target_type === 'user' && rule.target_id === person.id)
      if (hit) upgrade(rule.space_id, rule.permission)
    }
    const out: Array<{ id: string; name: string; permission: KbAccessPermission }> = []
    for (const space of spaces) {
      if (rowSpaceType(space) !== 'project' && (profileRefs.get(space.id)?.length ?? 0) > 0) {
        upgrade(space.id, 'read')
      }
      const perm = bestPermBySpace.get(space.id)
      if (perm !== undefined) {
        out.push({ id: space.id, name: space.name, permission: perm })
      }
    }
    return out
  }

  async function setSubscription(person: User, spaceId: string, subscribed: boolean): Promise<KnowledgeSpaceSummary> {
    const access = await requireSpaceAccess(person, spaceId, 'read')
    if (subscribed) {
      if (access.effectiveSyncMode === 'optional') {
        await db.run(
          'INSERT INTO kb_subscriptions (tenant_id, user_id, space_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (tenant_id, user_id, space_id) DO NOTHING',
          [tenantId, person.id, spaceId, Date.now()],
        )
      }
    } else {
      await db.run(
        'DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND space_id = $3',
        [tenantId, person.id, spaceId],
      )
    }
    await store.bumpConfigAndKbRevision()
    return requireSpaceAccess(person, spaceId, 'read')
  }

  function buildDocumentWhere(spaceId: string, query?: { search?: string; prefix?: string }): { sql: string; params: Param[] } {
    const params: Param[] = [tenantId, spaceId]
    let sql = 'tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL'
    const prefix = query?.prefix?.trim().replace(/^\/+|\/+$/g, '').toLowerCase() ?? ''
    if (prefix !== '') {
      params.push(prefix)
      const exactParam = '$' + String(params.length)
      params.push(escapeLike(prefix) + '/%')
      const likeParam = '$' + String(params.length)
      sql += ` AND (rel_path_lower = ${exactParam} OR rel_path_lower LIKE ${likeParam} ESCAPE '!')`
    }
    const search = query?.search?.trim().toLowerCase() ?? ''
    if (search !== '') {
      params.push('%' + escapeLike(search) + '%')
      const p = '$' + String(params.length)
      sql += ` AND (rel_path_lower LIKE ${p} ESCAPE '!' OR LOWER(title) LIKE ${p} ESCAPE '!')`
    }
    return { sql, params }
  }

  async function listDocuments(spaceId: string, query?: { search?: string; prefix?: string; limit?: number; offset?: number }): Promise<KbDocumentRow[]> {
    const where = buildDocumentWhere(spaceId, query)
    let tail = ' ORDER BY rel_path_lower ASC'
    if (query?.limit !== undefined) {
      const lim = Number.isFinite(query.limit) ? Math.max(1, Math.min(Math.floor(query.limit), 500)) : 100
      const rawOff = query.offset ?? 0
      const off = Number.isFinite(rawOff) ? Math.max(0, Math.floor(rawOff)) : 0
      tail += ` LIMIT ${String(lim)} OFFSET ${String(off)}`
    }
    return db.all<KbDocumentRow>('SELECT * FROM kb_documents WHERE ' + where.sql + tail, where.params)
  }

  async function countDocuments(spaceId: string, query?: { search?: string; prefix?: string }): Promise<number> {
    const where = buildDocumentWhere(spaceId, query)
    const row = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM kb_documents WHERE ' + where.sql, where.params)
    return Number(row?.n ?? 0)
  }

  async function getDocument(docId: string): Promise<{ document: KbDocumentRow; versions: KbDocumentVersionRow[] } | undefined> {
    const document = await db.get<KbDocumentRow>(
      'SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2',
      [tenantId, docId],
    )
    if (document === undefined) return undefined
    const versions = await db.all<KbDocumentVersionRow>(
      'SELECT * FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 ORDER BY version DESC',
      [tenantId, docId],
    )
    return { document, versions }
  }

  function assertDocumentConcurrency(
    existing: KbDocumentRow,
    expected: { expectedSpaceId?: string; expectedRevision?: number; expectedVersion?: number },
  ): void {
    if (expected.expectedSpaceId !== undefined && existing.space_id !== expected.expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    const currentVersion = Number(existing.current_version)
    const currentRevision = Number(existing.doc_revision ?? existing.current_version)
    if (expected.expectedRevision !== undefined && currentRevision !== expected.expectedRevision) {
      throw new HttpError(409, 'kb_version_conflict', 'document revision conflict', { currentVersion, currentRevision })
    }
    if (expected.expectedVersion !== undefined && currentVersion !== expected.expectedVersion) {
      throw new HttpError(409, 'kb_version_conflict', 'document version conflict', { currentVersion, currentRevision })
    }
  }

  async function upsertDocumentInTx(
    tx: Db,
    input: {
      spaceId: string
      relPath: string
      relPathLower: string
      title: string
      mimeType: string
      digest: string
      sizeBytes: number
      tags?: string[]
      summary?: string | null
      changeNote?: string | null
      expectedVersion?: number
      expectedRevision?: number
      bodyText?: string
      changeRevision?: number
      actorId: string
      now: number
    },
  ): Promise<{ document: KbDocumentRow; created: boolean }> {
    const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, input.spaceId])
    if (space === undefined || space.archived_at !== null) {
      throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found or archived')
    }
    const existing = await tx.get<KbDocumentRow>(
      "SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path_lower = $3 AND deleted_flag_key = 'active'",
      [tenantId, input.spaceId, input.relPathLower],
    )
    const nextRev = input.changeRevision ?? await nextSpaceRevision(tx, input.spaceId)
    if (existing !== undefined) {
      assertDocumentConcurrency(existing, {
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      })
      if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
        const usage = await tx.get<{ total: number }>(
          'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, input.spaceId],
        )
        const projected = Number(usage?.total ?? 0) - Number(existing.size_bytes) + input.sizeBytes
        if (projected > Number(space.quota_bytes)) {
          throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
        }
      }
      const nextVersion = Number(existing.current_version) + 1
      const tagsJson = input.tags !== undefined ? JSON.stringify(input.tags) : existing.tags
      const summary = input.summary !== undefined ? input.summary : existing.summary
      await tx.run(
        `UPDATE kb_documents
         SET rel_path = $1, title = $2, mime_type = $3, sha256 = $4, size_bytes = $5, current_version = $6, doc_revision = doc_revision + 1, tags = $7, summary = $8, updated_by = $9, updated_at = $10, change_revision = $11
         WHERE tenant_id = $12 AND id = $13`,
        [input.relPath, input.title, input.mimeType, input.digest, input.sizeBytes, nextVersion, tagsJson, summary, input.actorId, input.now, nextRev, tenantId, existing.id],
      )
      await tx.run(
        `INSERT INTO kb_document_versions (tenant_id, document_id, version, sha256, size_bytes, mime_type, change_note, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [tenantId, existing.id, nextVersion, input.digest, input.sizeBytes, input.mimeType, input.changeNote ?? null, input.actorId, input.now],
      )
      await upsertKbDocumentSearch(tx, {
        tenantId,
        documentId: existing.id,
        spaceId: input.spaceId,
        relPath: input.relPath,
        title: input.title,
        tagsText: parseTags(tagsJson).join(' '),
        summaryText: summary ?? '',
        bodyText: input.bodyText ?? '',
        indexedSha256: input.digest,
        updatedAt: input.now,
      })
      await pruneVersions(tx, existing.id)
      await recomputeSpaceManifest(tx, input.spaceId, input.now, nextRev)
      const doc = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, existing.id])
      if (doc === undefined) throw new Error('failed to load updated document')
      return { document: doc, created: false }
    }
    if ((input.expectedVersion !== undefined && input.expectedVersion !== 0)
      || (input.expectedRevision !== undefined && input.expectedRevision !== 0)) {
      throw new HttpError(409, 'kb_version_conflict', 'document does not exist at expected version or revision', { currentVersion: 0, currentRevision: 0 })
    }
    const countRow = await tx.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
      [tenantId, input.spaceId],
    )
    if (Number(countRow?.n ?? 0) >= MAX_DOCUMENTS_PER_SPACE) {
      throw new HttpError(400, 'kb_space_doc_limit', `knowledge space reached maximum document limit (${String(MAX_DOCUMENTS_PER_SPACE)})`)
    }
    if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
      const usage = await tx.get<{ total: number }>(
        'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
        [tenantId, input.spaceId],
      )
      if (Number(usage?.total ?? 0) + input.sizeBytes > Number(space.quota_bytes)) {
        throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
      }
    }
    await assertNoPathCollision(tx, input.spaceId, input.relPathLower)
    const id = newId('kbd')
    const tagsJson = JSON.stringify(input.tags ?? [])
    await tx.run(
      `INSERT INTO kb_documents (id, tenant_id, space_id, rel_path, rel_path_lower, title, mime_type, sha256, size_bytes, current_version, doc_revision, tags, summary, created_by, updated_by, created_at, updated_at, deleted_at, deleted_flag_key, change_revision)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 1, $10, $11, $12, $12, $13, $13, NULL, 'active', $14)`,
      [id, tenantId, input.spaceId, input.relPath, input.relPathLower, input.title, input.mimeType, input.digest, input.sizeBytes, tagsJson, input.summary ?? null, input.actorId, input.now, nextRev],
    )
    await tx.run(
      `INSERT INTO kb_document_versions (tenant_id, document_id, version, sha256, size_bytes, mime_type, change_note, created_by, created_at)
       VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8)`,
      [tenantId, id, input.digest, input.sizeBytes, input.mimeType, input.changeNote ?? null, input.actorId, input.now],
    )
    await upsertKbDocumentSearch(tx, {
      tenantId,
      documentId: id,
      spaceId: input.spaceId,
      relPath: input.relPath,
      title: input.title,
      tagsText: (input.tags ?? []).join(' '),
      summaryText: input.summary ?? '',
      bodyText: input.bodyText ?? '',
      indexedSha256: input.digest,
      updatedAt: input.now,
    })
    await recomputeSpaceManifest(tx, input.spaceId, input.now, nextRev)
    const doc = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    if (doc === undefined) throw new Error('failed to load created document')
    return { document: doc, created: true }
  }

  async function saveUploadedDocument(input: {
    spaceId: string
    relPath: string
    title?: string
    tags?: string[]
    summary?: string | null
    changeNote?: string | null
    mimeHint?: string
    expectedVersion?: number
    expectedRevision?: number
    digest?: string
    sizeBytes?: number
    staged?: StagedBlob
    actorId: string
    bumpRevision?: boolean
  }): Promise<{ document: KbDocumentRow; created: boolean }> {
    const normalized = normalizeRelPath(input.relPath)
    assertNoNul(input.title, 'invalid_kb_title')
    assertNoNul(input.summary, 'invalid_kb_summary')
    assertNoNul(input.changeNote, 'invalid_kb_note')
    const fallbackTitle = normalized.relPath.split('/').at(-1) ?? normalized.relPath
    const title = (input.title?.trim() || fallbackTitle).slice(0, 200)
    const summary = input.summary === undefined ? undefined : (input.summary !== null && input.summary.trim() !== '' ? input.summary.trim().slice(0, 1000) : null)
    const changeNote = input.changeNote !== undefined && input.changeNote !== null && input.changeNote.trim() !== '' ? input.changeNote.trim().slice(0, 1000) : null
    const mimeType = inferMimeType(normalized.relPath, input.mimeHint)
    const digest = input.staged !== undefined ? input.staged.sha256 : (input.digest ?? '')
    const sizeBytes = input.staged !== undefined ? input.staged.sizeBytes : (input.sizeBytes ?? 0)
    const extractSource = input.staged !== undefined ? input.staged.tmpPath : (SHA256_RE.test(digest) ? blobPath(digest) : '')
    // Extract text before entering the DB transaction so large/Office documents never hold row locks.
    const bodyText = extractSource !== '' ? await extractSearchableText(extractSource, normalized.relPath) : ''
    const limits = input.staged !== undefined ? await tenantLimits() : undefined
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      await lockSpace(tx, tenantId, input.spaceId)
      await assertSpaceActiveForWrite(tx, input.spaceId)
      const saved = await upsertDocumentInTx(tx, {
        spaceId: input.spaceId,
        relPath: normalized.relPath,
        relPathLower: normalized.relPathLower,
        title,
        mimeType,
        digest,
        sizeBytes,
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(summary !== undefined ? { summary } : {}),
        changeNote,
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        bodyText,
        actorId: input.actorId,
        now,
      })
      if (input.staged !== undefined && limits !== undefined) {
        await commitStagedBlobInTx(tx, input.staged, limits.quotaBytes, now)
      }
      if (input.bumpRevision !== false) await store.bumpKbRevision(tx)
      return saved
    }, { isolation: 'read_committed' })
    if (input.staged !== undefined) {
      input.staged.committed = true
      input.staged.releaseReservation?.()
    }
    if (input.bumpRevision !== false) store.invalidateTenantCache()
    return result
  }

  async function updateDocument(input: {
    docId: string
    spaceId?: string
    expectedSpaceId?: string
    targetSpaceId?: string
    relPath?: unknown
    title?: unknown
    tags?: unknown
    summary?: unknown
    expectedVersion?: number
    expectedRevision?: number
    actorId: string
  }): Promise<{ document: KbDocumentRow; moved: boolean }> {
    const now = Date.now()
    let revisionBumped = false
    const result = await db.transaction(async (tx) => {
      const target = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, input.docId])
      if (target === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (input.spaceId !== undefined && target.space_id !== input.spaceId) {
        throw new HttpError(404, 'kb_document_not_found', 'document does not belong to specified space')
      }
      if (input.expectedSpaceId !== undefined && target.space_id !== input.expectedSpaceId) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
      }
      const sourceSpaceId = target.space_id
      const destSpaceId = typeof input.targetSpaceId === 'string' && input.targetSpaceId.trim() !== ''
        ? input.targetSpaceId.trim()
        : sourceSpaceId
      const crossSpace = destSpaceId !== sourceSpaceId
      const lockIds = crossSpace ? [sourceSpaceId, destSpaceId].sort() : [sourceSpaceId]
      for (const sid of lockIds) {
        await lockSpace(tx, tenantId, sid)
      }
      await assertSpaceActiveForWrite(tx, sourceSpaceId)
      const destSpace = crossSpace ? await assertSpaceActiveForWrite(tx, destSpaceId) : undefined
      const existing = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, input.docId])
      if (existing === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (existing.space_id !== sourceSpaceId) {
        if (input.expectedSpaceId !== undefined || input.expectedRevision !== undefined) {
          throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
        }
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      assertDocumentConcurrency(existing, {
        ...(input.expectedSpaceId !== undefined ? { expectedSpaceId: input.expectedSpaceId } : {}),
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      })
      const nextPath = input.relPath === undefined ? { relPath: existing.rel_path, relPathLower: existing.rel_path_lower } : normalizeRelPath(input.relPath)
      const pathMoved = nextPath.relPathLower !== existing.rel_path_lower
      const moved = crossSpace || pathMoved
      const pathCaseChanged = nextPath.relPath !== existing.rel_path
      if (crossSpace) {
        const countRow = await tx.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, destSpaceId],
        )
        if (Number(countRow?.n ?? 0) >= MAX_DOCUMENTS_PER_SPACE) {
          throw new HttpError(400, 'kb_space_doc_limit', `knowledge space reached maximum document limit (${String(MAX_DOCUMENTS_PER_SPACE)})`)
        }
        if (destSpace !== undefined && destSpace.quota_bytes !== null && destSpace.quota_bytes !== undefined) {
          const usage = await tx.get<{ total: number }>(
            'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
            [tenantId, destSpaceId],
          )
          if (Number(usage?.total ?? 0) + Number(existing.size_bytes) > Number(destSpace.quota_bytes)) {
            throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
          }
        }
      }
      if (moved) {
        const dup = await tx.get<{ id: string }>(
          "SELECT id FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND rel_path_lower = $3 AND deleted_flag_key = 'active' AND id <> $4",
          [tenantId, destSpaceId, nextPath.relPathLower, existing.id],
        )
        if (dup !== undefined) throw new HttpError(409, 'kb_path_conflict', `path "${nextPath.relPath}" already exists`)
        await assertNoPathCollision(tx, destSpaceId, nextPath.relPathLower, crossSpace ? undefined : existing.id)
      }
      const rawTitle = input.title === undefined ? existing.title : (typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim().slice(0, 200) : existing.title)
      assertNoNul(rawTitle, 'invalid_kb_title')
      const tags = input.tags === undefined ? existing.tags : JSON.stringify(normalizeTags(input.tags))
      const rawSummary = input.summary === undefined ? existing.summary : (typeof input.summary === 'string' && input.summary.trim() !== '' ? input.summary.trim().slice(0, 1000) : null)
      assertNoNul(rawSummary, 'invalid_kb_summary')
      const mimeType = moved || pathCaseChanged ? inferMimeType(nextPath.relPath, existing.mime_type) : existing.mime_type
      const metadataChanged = rawTitle !== existing.title || tags !== existing.tags || rawSummary !== existing.summary
      const docChanged = moved || pathCaseChanged || mimeType !== existing.mime_type || metadataChanged
      const sourceNextRev = docChanged ? await nextSpaceRevision(tx, sourceSpaceId) : undefined
      const destNextRev = docChanged ? (crossSpace ? await nextSpaceRevision(tx, destSpaceId) : sourceNextRev) : undefined
      if (destNextRev !== undefined) {
        await tx.run(
          `UPDATE kb_documents
           SET space_id = $1, rel_path = $2, rel_path_lower = $3, title = $4, mime_type = $5, tags = $6, summary = $7, updated_by = $8, updated_at = $9, change_revision = $10, doc_revision = doc_revision + 1
           WHERE tenant_id = $11 AND id = $12`,
          [destSpaceId, nextPath.relPath, nextPath.relPathLower, rawTitle, mimeType, tags, rawSummary, input.actorId, now, destNextRev, tenantId, existing.id],
        )
        const extChanged = extname(nextPath.relPath).toLowerCase() !== extname(existing.rel_path).toLowerCase()
        const prevSearch = extChanged
          ? undefined
          : await tx.get<{ body_text: string; indexed_sha256: string }>(
              'SELECT body_text, indexed_sha256 FROM kb_document_search WHERE tenant_id = $1 AND document_id = $2',
              [tenantId, existing.id],
            )
        await upsertKbDocumentSearch(tx, {
          tenantId,
          documentId: existing.id,
          spaceId: destSpaceId,
          relPath: nextPath.relPath,
          title: rawTitle,
          tagsText: parseTags(tags).join(' '),
          summaryText: rawSummary ?? '',
          bodyText: prevSearch?.body_text ?? '',
          indexedSha256: extChanged ? '' : (prevSearch?.indexed_sha256 ?? ''),
          updatedAt: now,
        })
      }
      let permMoved = false
      if (crossSpace) {
        const removed = await tx.run(
          'DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = $3',
          [tenantId, sourceSpaceId, existing.rel_path_lower],
        )
        if (removed > 0) permMoved = true
      } else if (pathMoved) {
        const filePerms = await tx.all<KbPermissionRow>(
          'SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower IN ($3, $4)',
          [tenantId, sourceSpaceId, existing.rel_path_lower, nextPath.relPathLower],
        )
        const sourceFilePerms = filePerms.filter(r => r.path_prefix_lower === existing.rel_path_lower)
        if (sourceFilePerms.length > 0) {
          permMoved = true
          const destFilePerms = filePerms.filter(r => r.path_prefix_lower === nextPath.relPathLower)
          const merged = new Map<string, KbPermissionRow>()
          for (const rule of [...destFilePerms, ...sourceFilePerms]) {
            const key = rule.target_type + ':' + rule.target_id
            const cur = merged.get(key)
            if (cur === undefined || permRank(rule.permission) > permRank(cur.permission)) merged.set(key, rule)
          }
          const keptIds = new Set([...merged.values()].map(r => r.id))
          for (const rule of filePerms) {
            if (!keptIds.has(rule.id)) {
              await tx.run('DELETE FROM kb_permissions WHERE tenant_id = $1 AND id = $2', [tenantId, rule.id])
            }
          }
          for (const rule of merged.values()) {
            await tx.run(
              'UPDATE kb_permissions SET permission = $1, path_prefix = $2, path_prefix_lower = $3 WHERE tenant_id = $4 AND id = $5',
              [rule.permission, nextPath.relPath, nextPath.relPathLower, tenantId, rule.id],
            )
          }
        }
      }
      if (docChanged || permMoved) {
        if (crossSpace) {
          const { revision: srcRev } = await recomputeSpaceManifest(tx, sourceSpaceId, now, sourceNextRev)
          await tx.run(
            'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
            [srcRev, tenantId, sourceSpaceId],
          )
          await recomputeSpaceManifest(tx, destSpaceId, now, destNextRev)
          await store.bumpConfigAndKbRevision(tx)
        } else {
          await recomputeSpaceManifest(tx, sourceSpaceId, now, sourceNextRev)
          if (permMoved) await store.bumpConfigAndKbRevision(tx)
          else await store.bumpKbRevision(tx)
        }
        revisionBumped = true
      }
      const updated = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, existing.id])
      if (updated === undefined) throw new Error('failed to load updated document')
      return { document: updated, moved, permMoved: permMoved || crossSpace }
    }, { isolation: 'read_committed' })
    if (result.permMoved) store.invalidateCache()
    else if (revisionBumped) store.invalidateTenantCache()
    return { document: result.document, moved: result.moved }
  }

  async function deleteDocument(
    docId: string,
    spaceId?: string,
    expectedVersion?: number,
    options?: { expectedSpaceId?: string; expectedRevision?: number },
  ): Promise<KbDocumentRow> {
    const now = Date.now()
    const result = await db.transaction(async (tx) => {
      const target = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (target === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (spaceId !== undefined && target.space_id !== spaceId) {
        throw new HttpError(404, 'kb_document_not_found', 'document does not belong to specified space')
      }
      if (options?.expectedSpaceId !== undefined && target.space_id !== options.expectedSpaceId) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
      }
      await lockSpace(tx, tenantId, target.space_id)
      await assertSpaceActiveForWrite(tx, target.space_id)
      const existing = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (existing === undefined) {
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      if (existing.space_id !== target.space_id) {
        if (options?.expectedSpaceId !== undefined || options?.expectedRevision !== undefined) {
          throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
        }
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      assertDocumentConcurrency(existing, {
        ...(options?.expectedSpaceId !== undefined ? { expectedSpaceId: options.expectedSpaceId } : {}),
        ...(options?.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      })
      const nextRev = await nextSpaceRevision(tx, existing.space_id)
      await tx.run(
        'UPDATE kb_documents SET deleted_at = $1, deleted_flag_key = id, updated_at = $1, change_revision = $2, doc_revision = doc_revision + 1 WHERE tenant_id = $3 AND id = $4',
        [now, nextRev, tenantId, docId],
      )
      await deleteKbDocumentSearch(tx, tenantId, docId)
      const removedPerms = await tx.run(
        'DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower = $3',
        [tenantId, existing.space_id, existing.rel_path_lower],
      )
      await recomputeSpaceManifest(tx, existing.space_id, now, nextRev)
      if (removedPerms > 0) await store.bumpConfigAndKbRevision(tx)
      else await store.bumpKbRevision(tx)
      return { document: existing, removedPerms }
    }, { isolation: 'read_committed' })
    if (result.removedPerms > 0) store.invalidateCache()
    else store.invalidateTenantCache()
    return result.document
  }

  async function rollbackDocument(
    docId: string,
    targetVersion: number,
    expectedVersion: number | undefined,
    actorId: string,
    spaceId?: string,
    options?: { expectedSpaceId?: string; expectedRevision?: number },
  ): Promise<KbDocumentRow> {
    const preDoc = await db.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
    const preSnapshot = preDoc === undefined
      ? undefined
      : await db.get<KbDocumentVersionRow>(
          'SELECT * FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 AND version = $3',
          [tenantId, docId, targetVersion],
        )
    const bodyText = preDoc !== undefined && preSnapshot !== undefined && SHA256_RE.test(preSnapshot.sha256)
      ? await extractSearchableText(blobPath(preSnapshot.sha256), preDoc.rel_path)
      : ''
    const now = Date.now()
    const updated = await db.transaction(async (tx) => {
      const target = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (target === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
      if (spaceId !== undefined && target.space_id !== spaceId) {
        throw new HttpError(404, 'kb_document_not_found', 'document does not belong to specified space')
      }
      if (options?.expectedSpaceId !== undefined && target.space_id !== options.expectedSpaceId) {
        throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
      }
      await lockSpace(tx, tenantId, target.space_id)
      const space = await assertSpaceActiveForWrite(tx, target.space_id)
      const existing = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL', [tenantId, docId])
      if (existing === undefined) {
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      if (existing.space_id !== target.space_id) {
        if (options?.expectedSpaceId !== undefined || options?.expectedRevision !== undefined) {
          throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
        }
        throw new HttpError(404, 'kb_document_not_found', 'document not found')
      }
      assertDocumentConcurrency(existing, {
        ...(options?.expectedSpaceId !== undefined ? { expectedSpaceId: options.expectedSpaceId } : {}),
        ...(options?.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      })
      const snapshot = await tx.get<KbDocumentVersionRow>(
        'SELECT * FROM kb_document_versions WHERE tenant_id = $1 AND document_id = $2 AND version = $3',
        [tenantId, docId, targetVersion],
      )
      if (snapshot === undefined) throw new HttpError(404, 'kb_version_not_found', 'target version not found')
      if (space.quota_bytes !== null && space.quota_bytes !== undefined) {
        const usage = await tx.get<{ total: number }>(
          'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL',
          [tenantId, existing.space_id],
        )
        const projected = Number(usage?.total ?? 0) - Number(existing.size_bytes) + Number(snapshot.size_bytes)
        if (projected > Number(space.quota_bytes)) {
          throw new HttpError(413, 'kb_space_quota_exceeded', 'knowledge space storage quota exceeded')
        }
      }
      const nextVersion = Number(existing.current_version) + 1
      const nextRev = await nextSpaceRevision(tx, existing.space_id)
      const fallbackMimeHint = existing.mime_type !== '' && existing.mime_type !== 'application/octet-stream'
        ? existing.mime_type
        : snapshot.mime_type
      const nextMimeType = inferMimeType(existing.rel_path, fallbackMimeHint)
      await tx.run(
        'UPDATE kb_documents SET sha256 = $1, size_bytes = $2, mime_type = $3, current_version = $4, doc_revision = doc_revision + 1, updated_by = $5, updated_at = $6, change_revision = $7 WHERE tenant_id = $8 AND id = $9',
        [snapshot.sha256, snapshot.size_bytes, nextMimeType, nextVersion, actorId, now, nextRev, tenantId, docId],
      )
      await tx.run(
        `INSERT INTO kb_document_versions (tenant_id, document_id, version, sha256, size_bytes, mime_type, change_note, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [tenantId, docId, nextVersion, snapshot.sha256, snapshot.size_bytes, nextMimeType, `rollback to v${targetVersion}`, actorId, now],
      )
      const preExtMatches = preDoc !== undefined
        && preSnapshot !== undefined
        && preSnapshot.sha256 === snapshot.sha256
        && extname(existing.rel_path).toLowerCase() === extname(preDoc.rel_path).toLowerCase()
      await upsertKbDocumentSearch(tx, {
        tenantId,
        documentId: docId,
        spaceId: existing.space_id,
        relPath: existing.rel_path,
        title: existing.title,
        tagsText: parseTags(existing.tags).join(' '),
        summaryText: existing.summary ?? '',
        bodyText: preExtMatches ? bodyText : '',
        indexedSha256: preExtMatches ? snapshot.sha256 : '',
        updatedAt: now,
      })
      await tx.run('UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3', [now, tenantId, snapshot.sha256])
      await pruneVersions(tx, docId)
      await recomputeSpaceManifest(tx, existing.space_id, now, nextRev)
      await store.bumpKbRevision(tx)
      const doc = await tx.get<KbDocumentRow>('SELECT * FROM kb_documents WHERE tenant_id = $1 AND id = $2', [tenantId, docId])
      if (doc === undefined) throw new Error('failed to load rolled back document')
      return doc
    }, { isolation: 'read_committed' })
    store.invalidateTenantCache()
    return updated
  }

  async function buildManifest(spaceId: string, person?: User): Promise<KnowledgeManifestResponse> {
    let space: KbSpaceRow | undefined
    let docs: KbDocumentRow[] = []
    let explicitFolders: string[] = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      space = await getSpaceRow(spaceId)
      if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      const [allDocs, folderRows] = await Promise.all([
        listDocuments(spaceId),
        db.all<{ path: string; path_lower: string }>(
          'SELECT path, path_lower FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL ORDER BY path_lower ASC',
          [tenantId, spaceId],
        ),
      ])
      docs = allDocs
      explicitFolders = folderRows.map(row => row.path)
      if (person !== undefined) {
        const access = await requireSpaceAccess(person, spaceId, 'read')
        const prefixes = access.readPrefixes ?? ['']
        docs = docs.filter(doc => prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase())))
        explicitFolders = folderRows
          .filter(row => prefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase())))
          .map(row => row.path)
      }
      if (person !== undefined || computeManifestHash(docs, explicitFolders) === space.manifest_hash) break
    }
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const entries: KnowledgeManifestEntry[] = docs.map(doc => ({
      id: doc.id,
      relPath: doc.rel_path,
      title: doc.title,
      mimeType: doc.mime_type,
      sha256: doc.sha256,
      sizeBytes: Number(doc.size_bytes),
      version: Number(doc.current_version),
      docRevision: Number(doc.doc_revision ?? doc.current_version),
      tags: parseTags(doc.tags),
      ...(doc.summary !== null && doc.summary !== '' ? { summary: doc.summary } : {}),
      updatedAt: isIsoDate(Number(doc.updated_at)),
    }))
    return {
      spaceId: space.id,
      slug: space.slug,
      manifestRevision: Number(space.manifest_revision),
      manifestHash: computeManifestHash(docs, explicitFolders),
      documents: entries,
      ...(explicitFolders.length > 0 ? { folders: explicitFolders } : {}),
    }
  }

  async function precheckSubmission(person: User, spaceId: string, relPath: string): Promise<{ remainingUserBytes: number }> {
    const access = await assertPathPermission(person, spaceId, relPath, 'read')
    if (!access.allowContributions) {
      throw new HttpError(403, 'kb_contributions_disabled', 'contributions are disabled for this space')
    }
    const [userStats, tenantStats] = await Promise.all([
      db.get<{ cnt: number; total: number }>(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM kb_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'",
        [tenantId, person.id],
      ),
      db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
        [tenantId],
      ),
    ])
    const userCount = Number(userStats?.cnt ?? 0)
    const userBytes = Number(userStats?.total ?? 0)
    const tenantCount = Number(tenantStats?.cnt ?? 0)
    if (userCount >= SUBMISSION_USER_PENDING_MAX || userBytes >= SUBMISSION_USER_PENDING_BYTES_MAX) {
      throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
    }
    if (tenantCount >= SUBMISSION_TENANT_PENDING_MAX) {
      throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for organisation')
    }
    return { remainingUserBytes: Math.max(0, SUBMISSION_USER_PENDING_BYTES_MAX - userBytes) }
  }

  async function createSubmission(input: {
    person: User
    spaceId: string
    relPath: string
    title?: string
    note?: string
    mimeHint?: string
    digest?: string
    sizeBytes?: number
    staged?: StagedBlob
  }): Promise<KbSubmissionRow> {
    const access = await assertPathPermission(input.person, input.spaceId, input.relPath, 'read')
    if (!access.allowContributions) {
      throw new HttpError(403, 'kb_contributions_disabled', 'contributions are disabled for this space')
    }
    const normalized = normalizeRelPath(input.relPath)
    assertNoNul(input.title, 'invalid_kb_title')
    assertNoNul(input.note, 'invalid_kb_note')
    const fallbackTitle = normalized.relPath.split('/').at(-1) ?? normalized.relPath
    const title = (input.title?.trim() || fallbackTitle).slice(0, 200)
    const note = input.note !== undefined && input.note.trim() !== '' ? input.note.trim().slice(0, 1000) : null
    const mimeType = inferMimeType(normalized.relPath, input.mimeHint)
    const digest = input.staged !== undefined ? input.staged.sha256 : (input.digest ?? '')
    const sizeBytes = input.staged !== undefined ? input.staged.sizeBytes : (input.sizeBytes ?? 0)
    const limits = input.staged !== undefined ? await tenantLimits() : undefined
    const id = newId('kbsm')
    const now = Date.now()
    const created = await db.transaction(async (tx) => {
      await lockQuota(tx, tenantId)
      const userStats = await tx.get<{ cnt: number; total: number }>(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM kb_submissions WHERE tenant_id = $1 AND user_id = $2 AND status = 'pending'",
        [tenantId, input.person.id],
      )
      if (Number(userStats?.cnt ?? 0) >= SUBMISSION_USER_PENDING_MAX || Number(userStats?.total ?? 0) + sizeBytes > SUBMISSION_USER_PENDING_BYTES_MAX) {
        throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for user')
      }
      const tenantStats = await tx.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
        [tenantId],
      )
      if (Number(tenantStats?.cnt ?? 0) >= SUBMISSION_TENANT_PENDING_MAX) {
        throw new HttpError(429, 'kb_submission_limit', 'pending submission limit exceeded for organisation')
      }
      if (input.staged !== undefined && limits !== undefined) {
        await commitStagedBlobInTx(tx, input.staged, limits.quotaBytes, now)
      }
      await tx.run(
        `INSERT INTO kb_submissions (id, tenant_id, user_id, space_id, rel_path, title, mime_type, sha256, size_bytes, note, status, review_note, reviewed_by, created_at, reviewed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', NULL, NULL, $11, NULL)`,
        [id, tenantId, input.person.id, input.spaceId, normalized.relPath, title, mimeType, digest, sizeBytes, note, now],
      )
      const row = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      if (row === undefined) throw new Error('failed to load submission')
      return row
    }, { isolation: 'read_committed' })
    if (input.staged !== undefined) {
      input.staged.committed = true
      input.staged.releaseReservation?.()
    }
    return created
  }

  async function toSubmissionItems(rows: ReadonlyArray<KbSubmissionRow>): Promise<KnowledgeSubmissionItem[]> {
    const userIds = [...new Set(rows.map(r => r.user_id))]
    const users = userIds.length === 0 ? [] : await store.usersByIds(userIds)
    const userNames = new Map(users.map(u => [u.id, u.name]))
    const spaces = await db.all<{ id: string; name: string }>('SELECT id, name FROM kb_spaces WHERE tenant_id = $1', [tenantId])
    const spaceNames = new Map(spaces.map(s => [s.id, s.name]))
    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      ...(userNames.get(row.user_id) !== undefined ? { userName: userNames.get(row.user_id) } : {}),
      spaceId: row.space_id,
      ...(spaceNames.get(row.space_id) !== undefined ? { spaceName: spaceNames.get(row.space_id) } : {}),
      relPath: row.rel_path,
      title: row.title,
      mimeType: row.mime_type,
      sha256: row.sha256,
      sizeBytes: Number(row.size_bytes),
      ...(row.note !== null && row.note !== '' ? { note: row.note } : {}),
      status: row.status,
      ...(row.review_note !== null && row.review_note !== '' ? { reviewNote: row.review_note } : {}),
      ...(row.reviewed_by !== null ? { reviewedBy: row.reviewed_by } : {}),
      createdAt: isIsoDate(Number(row.created_at)),
      ...(row.reviewed_at !== null ? { reviewedAt: isIsoDate(Number(row.reviewed_at)) } : {}),
    }))
  }

  async function listSubmissions(filter: { userId?: string; spaceId?: string; spaceIds?: readonly string[]; status?: string; pathPrefixes?: string[] }): Promise<KnowledgeSubmissionItem[]> {
    const clauses = ['tenant_id = $1']
    const params: Array<string | number> = [tenantId]
    if (filter.userId !== undefined) {
      params.push(filter.userId)
      clauses.push('user_id = $' + String(params.length))
    }
    if (filter.spaceId !== undefined) {
      params.push(filter.spaceId)
      clauses.push('space_id = $' + String(params.length))
    }
    if (filter.spaceIds !== undefined) {
      if (filter.spaceIds.length === 0) return []
      const placeholders = filter.spaceIds.map((id) => {
        params.push(id)
        return '$' + String(params.length)
      })
      clauses.push(`space_id IN (${placeholders.join(', ')})`)
    }
    if (filter.status === 'pending' || filter.status === 'approved' || filter.status === 'rejected') {
      params.push(filter.status)
      clauses.push('status = $' + String(params.length))
    }
    if (filter.pathPrefixes !== undefined) {
      const prefixes = reducePrefixes(filter.pathPrefixes.map(prefix => normalizeFolderPrefix(prefix)))
      if (prefixes.length === 0) return []
      if (!prefixes.includes('')) {
        const pathClauses: string[] = []
        for (const prefix of prefixes) {
          const exactParam = prefix.toLowerCase()
          const likeParam = exactParam.replace(/[!%_]/g, '!$&') + '/%'
          params.push(exactParam)
          const exactIndex = params.length
          params.push(likeParam)
          const likeIndex = params.length
          pathClauses.push(`(LOWER(rel_path) = $${String(exactIndex)} OR LOWER(rel_path) LIKE $${String(likeIndex)} ESCAPE '!')`)
        }
        clauses.push('(' + pathClauses.join(' OR ') + ')')
      }
    }
    const rows = await db.all<KbSubmissionRow>(
      'SELECT * FROM kb_submissions WHERE ' + clauses.join(' AND ') + ' ORDER BY created_at DESC LIMIT 200',
      params,
    )
    return toSubmissionItems(rows)
  }

  async function pendingSubmissionCount(spaceIds?: readonly string[]): Promise<number> {
    if (spaceIds !== undefined) {
      if (spaceIds.length === 0) return 0
      const placeholders = spaceIds.map((_, i) => '$' + String(i + 2)).join(', ')
      const row = await db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending' AND space_id IN (${placeholders})`,
        [tenantId, ...spaceIds],
      )
      return Number(row?.cnt ?? 0)
    }
    const row = await db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM kb_submissions WHERE tenant_id = $1 AND status = 'pending'",
      [tenantId],
    )
    return Number(row?.cnt ?? 0)
  }

  async function getSubmission(id: string): Promise<KbSubmissionRow | undefined> {
    return db.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, id])
  }

  async function canAccessSubmission(person: User, sub: KbSubmissionRow): Promise<boolean> {
    if (person.status !== 'active') return false
    if (sub.user_id === person.id) return true
    try {
      await assertPathPermission(person, sub.space_id, sub.rel_path, 'maintain')
      return true
    } catch (_denied) {
      return false
    }
  }

  async function withdrawSubmission(submissionId: string, userId: string): Promise<KbSubmissionRow> {
    return db.transaction(async (tx) => {
      const target = await tx.get<KbSubmissionRow>(
        'SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2',
        [tenantId, submissionId],
      )
      if (target === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
      if (target.user_id !== userId) throw new HttpError(403, 'kb_forbidden', 'only the submitter can withdraw this submission')
      if (target.status !== 'pending') {
        throw new HttpError(409, 'kb_submission_already_reviewed', 'only pending submissions can be withdrawn')
      }
      const deleted = await tx.run(
        "DELETE FROM kb_submissions WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'pending'",
        [tenantId, submissionId, userId],
      )
      if (deleted === 0) {
        throw new HttpError(409, 'kb_submission_already_reviewed', 'only pending submissions can be withdrawn')
      }
      return target
    }, { isolation: 'read_committed' })
  }

  async function reviewSubmission(input: {
    submissionId: string
    decision: 'approve' | 'reject'
    reviewNote?: string
    reviewerId: string
    expectedSpaceId?: string
  }): Promise<{ submission: KbSubmissionRow; document?: KbDocumentRow }> {
    const now = Date.now()
    assertNoNul(input.reviewNote, 'invalid_kb_note')
    const reviewNote = input.reviewNote !== undefined && input.reviewNote.trim() !== '' ? input.reviewNote.trim().slice(0, 1000) : null
    let bodyText = ''
    if (input.decision === 'approve') {
      const preSub = await db.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, input.submissionId])
      if (preSub !== undefined && SHA256_RE.test(preSub.sha256)) {
        bodyText = await extractSearchableText(blobPath(preSub.sha256), preSub.rel_path)
      }
    }
    const result = await db.transaction(async (tx) => {
      const target = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, input.submissionId])
      if (target === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
      if (input.expectedSpaceId !== undefined && target.space_id !== input.expectedSpaceId) {
        throw new HttpError(404, 'kb_submission_not_found', 'submission does not belong to specified space')
      }
      await lockSpace(tx, tenantId, target.space_id)
      const sub = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, input.submissionId])
      if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
      if (sub.status !== 'pending') {
        throw new HttpError(409, 'kb_submission_already_reviewed', 'submission has already been reviewed')
      }
      if (input.decision === 'reject') {
        await tx.run(
          "UPDATE kb_submissions SET status = 'rejected', review_note = $1, reviewed_by = $2, reviewed_at = $3 WHERE tenant_id = $4 AND id = $5",
          [reviewNote, input.reviewerId, now, tenantId, sub.id],
        )
        const updated = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, sub.id])
        if (updated === undefined) throw new Error('failed to load submission')
        return { submission: updated }
      }
      await assertSpaceActiveForWrite(tx, sub.space_id)
      const normalized = normalizeRelPath(sub.rel_path)
      const saved = await upsertDocumentInTx(tx, {
        spaceId: sub.space_id,
        relPath: normalized.relPath,
        relPathLower: normalized.relPathLower,
        title: sub.title,
        mimeType: sub.mime_type,
        digest: sub.sha256,
        sizeBytes: Number(sub.size_bytes),
        changeNote: sub.note ?? 'approved submission',
        bodyText,
        actorId: input.reviewerId,
        now,
      })
      await tx.run('UPDATE kb_blobs SET last_referenced_at = $1 WHERE tenant_id = $2 AND sha256 = $3', [now, tenantId, sub.sha256])
      await tx.run(
        "UPDATE kb_submissions SET status = 'approved', review_note = $1, reviewed_by = $2, reviewed_at = $3 WHERE tenant_id = $4 AND id = $5",
        [reviewNote, input.reviewerId, now, tenantId, sub.id],
      )
      await store.bumpKbRevision(tx)
      const updated = await tx.get<KbSubmissionRow>('SELECT * FROM kb_submissions WHERE tenant_id = $1 AND id = $2', [tenantId, sub.id])
      if (updated === undefined) throw new Error('failed to load submission')
      return { submission: updated, document: saved.document }
    }, { isolation: 'read_committed' })
    if (input.decision === 'approve') store.invalidateTenantCache()
    return result
  }

  async function canReadBlob(person: User, digest: string, allowedSpaceIds?: ReadonlySet<string>): Promise<boolean> {
    if (!SHA256_RE.test(digest) || person.status !== 'active' || person.role === 'secadmin') return false
    const docSpaces = await db.all<{ space_id: string; rel_path_lower: string; space_type: string | null }>(
      `SELECT DISTINCT d.space_id, d.rel_path_lower, s.space_type
       FROM kb_documents d
       JOIN kb_spaces s ON s.tenant_id = d.tenant_id AND s.id = d.space_id
       WHERE d.tenant_id = $1 AND d.sha256 = $2 AND d.deleted_at IS NULL AND s.archived_at IS NULL`,
      [tenantId, digest],
    )
    const scopedDocSpaces = allowedSpaceIds === undefined
      ? docSpaces
      : docSpaces.filter(row => allowedSpaceIds.has(row.space_id))
    if (scopedDocSpaces.length === 0) return false
    const spaceTypeById = new Map<string, KbSpaceType>()
    for (const row of scopedDocSpaces) spaceTypeById.set(row.space_id, row.space_type === 'project' ? 'project' : 'department')
    const candidateIds = [...spaceTypeById.keys()]
    const [perms, chain, profileRefs] = await Promise.all([
      db.all<KbPermissionRow>(
        `SELECT * FROM kb_permissions WHERE tenant_id = $1 AND space_id IN (${candidateIds.map((_, index) => '$' + String(index + 2)).join(', ')})`,
        [tenantId, ...candidateIds],
      ),
      store.departmentChain(person.department_id),
      profileKnowledgeForUser(person),
    ])
    const deptSet = new Set(chain)
    const isService = person.account_kind === 'service'
    const prefixesBySpace = new Map<string, string[]>()
    for (const perm of perms) {
      const hit = (!isService && perm.target_type === 'tenant' && perm.target_id === tenantId)
        || (!isService && perm.target_type === 'department' && deptSet.has(perm.target_id))
        || (perm.target_type === 'user' && perm.target_id === person.id)
      if (!hit) continue
      const list = prefixesBySpace.get(perm.space_id) ?? []
      list.push(normalizeFolderPrefix(perm.path_prefix ?? ''))
      prefixesBySpace.set(perm.space_id, list)
    }
    for (const spaceId of candidateIds) {
      if (spaceTypeById.get(spaceId) === 'project') continue
      const profilePrefixes = profileRefs.get(spaceId)
      if (profilePrefixes !== undefined && profilePrefixes.length > 0) {
        const list = prefixesBySpace.get(spaceId) ?? []
        for (const prefix of profilePrefixes) list.push(normalizeFolderPrefix(prefix))
        prefixesBySpace.set(spaceId, list)
      }
    }
    for (const row of scopedDocSpaces) {
      const prefixes = prefixesBySpace.get(row.space_id)
      if (prefixes === undefined || prefixes.length === 0) continue
      if (prefixes.some(prefix => matchPathPrefix(row.rel_path_lower, prefix.toLowerCase()))) return true
    }
    return false
  }

  async function ensureDeviceToken(deviceId: string, userId: string): Promise<{ token: string; tokenHash: string; createdAt: number }> {
    const inflightKey = deviceId + '\0' + userId
    const pending = inflightTokens.get(inflightKey)
    if (pending !== undefined) return pending
    const task = (async () => {
      const existing = await db.get<{ token_sealed: string; token_hash: string; created_at: number; user_id: string; expires_at: number | null }>(
        'SELECT token_sealed, token_hash, created_at, user_id, expires_at FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      const now = Date.now()
      if (existing !== undefined && existing.user_id === userId && existing.expires_at !== null && Number(existing.expires_at) - now > KB_DEVICE_TOKEN_RENEW_BEFORE_MS) {
        return { token: sealer.open(existing.token_sealed), tokenHash: existing.token_hash, createdAt: Number(existing.created_at) }
      }
      const token = KB_TOKEN_PREFIX + randomToken(32)
      const tokenHash = sha256(token)
      await db.run(
        `INSERT INTO kb_device_tokens (tenant_id, device_id, user_id, token_hash, token_sealed, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, device_id) DO UPDATE SET
           user_id = EXCLUDED.user_id,
           token_hash = EXCLUDED.token_hash,
           token_sealed = EXCLUDED.token_sealed,
           created_at = EXCLUDED.created_at,
           expires_at = EXCLUDED.expires_at`,
        [tenantId, deviceId, userId, tokenHash, sealer.seal(token), now, now + KB_DEVICE_TOKEN_TTL_MS],
      )
      const winner = await db.get<{ token_sealed: string; token_hash: string; created_at: number }>(
        'SELECT token_sealed, token_hash, created_at FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2',
        [tenantId, deviceId],
      )
      if (winner === undefined) return { token, tokenHash, createdAt: now }
      return { token: sealer.open(winner.token_sealed), tokenHash: winner.token_hash, createdAt: Number(winner.created_at) }
    })()
    inflightTokens.set(inflightKey, task)
    try {
      return await task
    } finally {
      inflightTokens.delete(inflightKey)
    }
  }

  async function authenticateToken(rawToken: string | undefined): Promise<KbTokenAuth | undefined> {
    if (rawToken === undefined || !rawToken.startsWith(KB_TOKEN_PREFIX)) return undefined
    const row = await db.get<{ device_id: string; user_id: string; expires_at: number | null; device_status: string | null }>(
      `SELECT t.device_id, t.user_id, t.expires_at, d.status AS device_status
       FROM kb_device_tokens t
       LEFT JOIN devices d ON d.tenant_id = t.tenant_id AND d.id = t.device_id
       WHERE t.tenant_id = $1 AND t.token_hash = $2`,
      [tenantId, sha256(rawToken)],
    )
    if (row === undefined || row.device_status !== 'active') return undefined
    if (row.expires_at !== null && Number(row.expires_at) < Date.now()) return undefined
    const person = await store.user(row.user_id)
    if (person?.status !== 'active') return undefined
    return { deviceId: row.device_id, userId: row.user_id, person }
  }

  async function issueRunToken(
    runId: string,
    userId: string,
    allowedSpaceIds: readonly string[],
    expiresAt: number,
  ): Promise<{ token: string; tokenHash: string }> {
    const token = KB_RUN_TOKEN_PREFIX + randomToken(32)
    const tokenHash = sha256(token)
    const now = Date.now()
    const spaceJson = JSON.stringify([...new Set(allowedSpaceIds)])
    const changed = await db.run(
      `INSERT INTO kb_run_tokens (run_id, tenant_id, user_id, token_hash, allowed_space_ids_json, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (run_id) DO UPDATE SET
         user_id = $3, token_hash = $4, allowed_space_ids_json = $5, created_at = $6, expires_at = $7
       WHERE kb_run_tokens.tenant_id = $2`,
      [runId, tenantId, userId, tokenHash, spaceJson, now, expiresAt],
    )
    if (changed === 0) {
      throw new HttpError(409, 'kb_run_token_tenant_conflict', 'run token conflicts with another tenant')
    }
    return { token, tokenHash }
  }

  async function revokeRunToken(runId: string): Promise<void> {
    await db.run('DELETE FROM kb_run_tokens WHERE tenant_id = $1 AND run_id = $2', [tenantId, runId])
  }

  async function authenticateRunToken(rawToken: string | undefined): Promise<{
    runId: string
    userId: string
    person: User
    allowedSpaceIds: ReadonlySet<string>
  } | undefined> {
    if (rawToken === undefined || !rawToken.startsWith(KB_RUN_TOKEN_PREFIX)) return undefined
    const row = await db.get<{
      run_id: string
      user_id: string
      allowed_space_ids_json: string
      expires_at: number
      run_status: string | null
      run_lease_expires_at: number | null
      run_cancelled: number | null
      run_user_id: string | null
    }>(
      `SELECT t.run_id, t.user_id, t.allowed_space_ids_json, t.expires_at,
              r.status AS run_status, r.lease_expires_at AS run_lease_expires_at,
              r.cancelled AS run_cancelled, r.user_id AS run_user_id
       FROM kb_run_tokens t
       LEFT JOIN task_runs r ON r.tenant_id = t.tenant_id AND r.id = t.run_id
       WHERE t.tenant_id = $1 AND t.token_hash = $2`,
      [tenantId, sha256(rawToken)],
    )
    const now = Date.now()
    if (row === undefined || Number(row.expires_at) <= now) return undefined
    if (
      row.run_status === null
      || !['leased', 'running', 'awaiting_approval', 'awaiting_takeover'].includes(row.run_status)
      || Number(row.run_cancelled ?? 0) !== 0
      || row.run_user_id !== row.user_id
      || row.run_lease_expires_at === null
      || Number(row.run_lease_expires_at) <= now
    ) {
      return undefined
    }
    const person = await store.user(row.user_id)
    if (person?.status !== 'active') return undefined
    let parsedSpaces: unknown
    try {
      parsedSpaces = JSON.parse(row.allowed_space_ids_json)
    } catch {
      return undefined
    }
    if (!Array.isArray(parsedSpaces)) return undefined
    const allowedSpaceIds = new Set(parsedSpaces.filter((item): item is string => typeof item === 'string'))
    return { runId: row.run_id, userId: row.user_id, person, allowedSpaceIds }
  }

  async function revokeDeviceToken(deviceId: string): Promise<void> {
    await db.run('DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2', [tenantId, deviceId])
  }

  async function revokeUserTokens(userId: string): Promise<void> {
    await db.run('DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
  }

  async function revokeOtherUserTokens(userId: string, keepDeviceId: string): Promise<void> {
    await db.run('DELETE FROM kb_device_tokens WHERE tenant_id = $1 AND user_id = $2 AND device_id <> $3', [tenantId, userId, keepDeviceId])
  }

  async function commitBatchRevision(): Promise<void> {
    await store.bumpKbRevision()
    store.invalidateTenantCache()
  }

  async function streamBlob(req: IncomingMessage, res: ServerResponse, digest: string, options: {
    contentType: string
    contentDisposition?: string
    frameOptions?: 'DENY' | 'SAMEORIGIN'
    csp?: string
    maxBytes?: number
    etag?: string
  }): Promise<void> {
    const filePath = blobPath(digest)
    let fh
    try {
      fh = await open(filePath, 'r')
    } catch {
      throw new HttpError(404, 'kb_blob_not_found', 'blob not found')
    }
    let closedByStream = false
    try {
      const info = await fh.stat()
      const total = info.size
      if (options.maxBytes !== undefined && total > options.maxBytes) {
        throw new HttpError(413, 'kb_preview_too_large', 'file exceeds inline preview limit')
      }
      const etag = options.etag ?? `"${digest}"`
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag) && req.headers.range === undefined) {
        res.writeHead(304, { etag, 'cache-control': 'no-store' })
        res.end()
        return
      }
      const parsedRange = parseSingleRange(req.headers.range, total)
      if (parsedRange.kind === 'invalid') {
        res.writeHead(416, { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes', 'cache-control': 'no-store' })
        res.end()
        return
      }
      const headers: Record<string, string | number> = {
        'content-type': options.contentType,
        'x-content-type-options': 'nosniff',
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
        etag,
      }
      if (options.contentDisposition !== undefined) headers['content-disposition'] = options.contentDisposition
      if (options.frameOptions !== undefined) headers['x-frame-options'] = options.frameOptions
      if (options.csp !== undefined) headers['content-security-policy'] = options.csp
      if (parsedRange.kind === 'partial') {
        headers['content-range'] = `bytes ${parsedRange.start}-${parsedRange.end}/${total}`
        headers['content-length'] = parsedRange.end - parsedRange.start + 1
        res.writeHead(206, headers)
        if (req.method === 'HEAD') { res.end(); return }
        closedByStream = true
        await pipeline(fh.createReadStream({ start: parsedRange.start, end: parsedRange.end }), res)
      } else {
        headers['content-length'] = total
        res.writeHead(200, headers)
        if (req.method === 'HEAD') { res.end(); return }
        closedByStream = true
        await pipeline(fh.createReadStream(), res)
      }
    } catch (error) {
      if (!isIgnorableStreamError(error)) {
        if (res.headersSent) res.destroy()
        else throw error
      }
    } finally {
      if (!closedByStream) await fh.close().catch(() => undefined)
    }
  }

  async function readBlobHead(digest: string, length = 32): Promise<{ head: Buffer; size: number }> {
    const filePath = blobPath(digest)
    let fh
    try {
      fh = await open(filePath, 'r')
    } catch {
      throw new HttpError(404, 'kb_blob_not_found', 'blob not found')
    }
    try {
      const info = await fh.stat()
      const buf = Buffer.alloc(Math.min(length, Math.max(0, info.size)))
      if (buf.length > 0) await fh.read(buf, 0, buf.length, 0)
      return { head: buf, size: info.size }
    } finally {
      await fh.close().catch(() => undefined)
    }
  }

  async function runRetention(now = Date.now(), options?: { blobGraceMs?: number; tmpMaxAgeMs?: number }): Promise<{ expiredDocs: number; trashedDocs: number; removedTmp: number; removedBlobs: number }> {
    const chunkItems = <T>(items: readonly T[], size = 200): T[][] => {
      const out: T[][] = []
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
      return out
    }
    const EXPIRE_BATCH = 500
    const TRASH_BATCH = 500
    const BLOB_GC_BATCH = 200

    let expiredDocs = 0
    const expiringSpaces = await db.all<{ id: string; retention_days: number }>(
      'SELECT id, retention_days FROM kb_spaces WHERE tenant_id = $1 AND archived_at IS NULL AND retention_days IS NOT NULL AND retention_days > 0',
      [tenantId],
    )
    for (const space of expiringSpaces) {
      const retentionDays = Number(space.retention_days)
      const expireCutoff = now - retentionDays * DAY_MS
      let spaceRemoved = 0
      let spaceRemovedPerms = 0
      for (;;) {
        const batch = await db.transaction(async (tx) => {
          await lockSpace(tx, tenantId, space.id)
          const expiring = await tx.all<{ id: string; rel_path_lower: string }>(
            `SELECT id, rel_path_lower FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND updated_at < $3 ORDER BY id ASC LIMIT ${String(EXPIRE_BATCH)}`,
            [tenantId, space.id, expireCutoff],
          )
          if (expiring.length === 0) return { removed: 0, removedPerms: 0 }
          const nextRev = await nextSpaceRevision(tx, space.id)
          let removed = 0
          for (const idChunk of chunkItems(expiring.map(doc => doc.id))) {
            const placeholders = idChunk.map((_, i) => '$' + String(i + 5)).join(', ')
            removed += await tx.run(
              `UPDATE kb_documents SET deleted_at = $1, deleted_flag_key = id, updated_at = $1, change_revision = $2, doc_revision = doc_revision + 1 WHERE tenant_id = $3 AND space_id = $4 AND deleted_at IS NULL AND id IN (${placeholders})`,
              [now, nextRev, tenantId, space.id, ...idChunk],
            )
            for (const docId of idChunk) {
              await deleteKbDocumentSearch(tx, tenantId, docId)
            }
          }
          let removedPerms = 0
          const expiredPaths = [...new Set(expiring.map(doc => doc.rel_path_lower))]
          for (const pathChunk of chunkItems(expiredPaths)) {
            const placeholders = pathChunk.map((_, i) => '$' + String(i + 3)).join(', ')
            removedPerms += await tx.run(
              `DELETE FROM kb_permissions WHERE tenant_id = $1 AND space_id = $2 AND path_prefix_lower IN (${placeholders})`,
              [tenantId, space.id, ...pathChunk],
            )
          }
          if (removed > 0) {
            await recomputeSpaceManifest(tx, space.id, now, nextRev)
            if (removedPerms > 0) await store.bumpConfigAndKbRevision(tx)
            else await store.bumpKbRevision(tx)
          }
          return { removed, removedPerms }
        }, { isolation: 'read_committed' })
        spaceRemoved += batch.removed
        spaceRemovedPerms += batch.removedPerms
        if (batch.removed === 0) break
      }
      if (spaceRemoved > 0) {
        expiredDocs += spaceRemoved
        if (spaceRemovedPerms > 0) store.invalidateCache()
        else store.invalidateTenantCache()
        await store.audit({
          actorType: 'system',
          action: 'kb.document.expired',
          target: space.id,
          detail: { spaceId: space.id, count: spaceRemoved, retentionDays },
        })
      }
    }

    let trashedDocs = 0
    if (config.knowledgeTrashRetentionDays > 0) {
      const cutoff = now - config.knowledgeTrashRetentionDays * DAY_MS
      for (;;) {
        const removed = await db.transaction(async (tx) => {
          const expired = await tx.all<{ id: string; space_id: string }>(
            `SELECT id, space_id FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NOT NULL AND deleted_at < $2 ORDER BY id ASC LIMIT ${String(TRASH_BATCH)}`,
            [tenantId, cutoff],
          )
          if (expired.length === 0) return 0
          const affectedSpaceIds = [...new Set(expired.map(doc => doc.space_id))].sort()
          for (const spaceId of affectedSpaceIds) {
            await lockSpace(tx, tenantId, spaceId)
          }
          for (const idChunk of chunkItems(expired.map(doc => doc.id))) {
            const placeholders = idChunk.map((_, i) => '$' + String(i + 2)).join(', ')
            await tx.run(
              `DELETE FROM kb_document_versions WHERE tenant_id = $1 AND document_id IN (${placeholders})`,
              [tenantId, ...idChunk],
            )
            await tx.run(
              `DELETE FROM kb_documents WHERE tenant_id = $1 AND id IN (${placeholders})`,
              [tenantId, ...idChunk],
            )
          }
          // Once tombstones are physically purged, older revisions can no longer produce complete incremental deltas.
          for (const spaceId of affectedSpaceIds) {
            await tx.run(
              'UPDATE kb_spaces SET min_incremental_revision = manifest_revision WHERE tenant_id = $1 AND id = $2 AND min_incremental_revision < manifest_revision',
              [tenantId, spaceId],
            )
          }
          return expired.length
        }, { isolation: 'read_committed' })
        trashedDocs += removed
        if (removed < TRASH_BATCH) break
      }
      for (;;) {
        const removedFolders = await db.transaction(async (tx) => {
          const expiredFolders = await tx.all<{ space_id: string; path_lower: string }>(
            `SELECT space_id, path_lower FROM kb_folders WHERE tenant_id = $1 AND deleted_at IS NOT NULL AND deleted_at < $2 ORDER BY space_id ASC, path_lower ASC LIMIT ${String(TRASH_BATCH)}`,
            [tenantId, cutoff],
          )
          if (expiredFolders.length === 0) return 0
          const affectedSpaceIds = [...new Set(expiredFolders.map(folder => folder.space_id))].sort()
          for (const spaceId of affectedSpaceIds) {
            await lockSpace(tx, tenantId, spaceId)
          }
          for (const folder of expiredFolders) {
            await tx.run(
              'DELETE FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND path_lower = $3 AND deleted_at IS NOT NULL AND deleted_at < $4',
              [tenantId, folder.space_id, folder.path_lower, cutoff],
            )
          }
          for (const spaceId of affectedSpaceIds) {
            await tx.run(
              'UPDATE kb_spaces SET min_incremental_revision = manifest_revision WHERE tenant_id = $1 AND id = $2 AND min_incremental_revision < manifest_revision',
              [tenantId, spaceId],
            )
          }
          return expiredFolders.length
        }, { isolation: 'read_committed' })
        if (removedFolders < TRASH_BATCH) break
      }
    }

    let removedTmp = 0
    const tmpMaxAge = options?.tmpMaxAgeMs ?? TMP_ORPHAN_AGE_MS
    try {
      const entries = await readdir(tenantRoot)
      for (const name of entries) {
        if (!name.startsWith('.tmp-')) continue
        const full = join(tenantRoot, name)
        const info = await stat(full).catch(() => undefined)
        if (info !== undefined && now - info.mtimeMs > tmpMaxAge) {
          await rm(full, { force: true })
          removedTmp += 1
        }
      }
    } catch {
      // Directory may not exist before first upload.
    }

    const graceMs = options?.blobGraceMs ?? BLOB_GC_GRACE_MS
    const refCutoff = now - graceMs
    const gcDigests: string[] = []
    let lastSha = ''
    for (;;) {
      const candidates = await db.all<{ sha256: string }>(
        `SELECT b.sha256 FROM kb_blobs b
         WHERE b.tenant_id = $1 AND b.last_referenced_at < $2 AND b.sha256 > $3
           AND NOT EXISTS (SELECT 1 FROM kb_documents d WHERE d.tenant_id = b.tenant_id AND d.sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM kb_document_versions v WHERE v.tenant_id = b.tenant_id AND v.sha256 = b.sha256)
           AND NOT EXISTS (SELECT 1 FROM kb_submissions s WHERE s.tenant_id = b.tenant_id AND s.sha256 = b.sha256 AND s.status = 'pending')
         ORDER BY b.sha256 ASC
         LIMIT ${String(BLOB_GC_BATCH)}`,
        [tenantId, refCutoff, lastSha],
      )
      if (candidates.length === 0) break
      for (const row of candidates) {
        lastSha = row.sha256
        const originalPath = blobPath(row.sha256)
        const tombstonePath = join(tenantRoot, '.tmp-gc-' + randomBytes(6).toString('hex'))
        let movedInTx = false
        let result: { deleted: boolean; moved: boolean }
        try {
          result = await db.transaction(async (tx) => {
            await lockQuota(tx, tenantId)
            const stillEligible = await tx.get<{ sha256: string }>(
              `SELECT b.sha256 FROM kb_blobs b
               WHERE b.tenant_id = $1 AND b.sha256 = $2 AND b.last_referenced_at < $3
                 AND NOT EXISTS (SELECT 1 FROM kb_documents d WHERE d.tenant_id = b.tenant_id AND d.sha256 = b.sha256)
                 AND NOT EXISTS (SELECT 1 FROM kb_document_versions v WHERE v.tenant_id = b.tenant_id AND v.sha256 = b.sha256)
                 AND NOT EXISTS (SELECT 1 FROM kb_submissions s WHERE s.tenant_id = b.tenant_id AND s.sha256 = b.sha256 AND s.status = 'pending')`,
              [tenantId, row.sha256, refCutoff],
            )
            if (stillEligible === undefined) return { deleted: false, moved: false }
            await tx.run('DELETE FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2', [tenantId, row.sha256])
            let moved = false
            try {
              await rename(originalPath, tombstonePath)
              moved = true
              movedInTx = true
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
            }
            return { deleted: true, moved }
          }, { isolation: 'read_committed' })
        } catch (err) {
          if (movedInTx) {
            try {
              await stat(originalPath)
              await rm(tombstonePath, { force: true }).catch(() => undefined)
            } catch {
              await rename(tombstonePath, originalPath).catch(() => undefined)
            }
          }
          throw err
        }
        if (result.moved) {
          await rm(tombstonePath, { force: true }).catch(() => undefined)
        }
        if (result.deleted) {
          gcDigests.push(row.sha256)
        }
      }
      if (candidates.length < BLOB_GC_BATCH) break
    }
    let removedOrphans = 0
    try {
      const shardNames = await readdir(tenantRoot)
      for (const shard of shardNames) {
        if (!/^[0-9a-f]{2}$/i.test(shard)) continue
        const shardPath = join(tenantRoot, shard)
        const names = await readdir(shardPath).catch(() => [])
        if (names.length === 0) continue
        const shardKnown = new Set(
          (await db.all<{ sha256: string }>(
            'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 LIKE $2',
            [tenantId, shard.toLowerCase() + '%'],
          )).map(row => row.sha256),
        )
        for (const name of names) {
          const digest = name.endsWith('.bin') ? name.slice(0, -4).toLowerCase() : ''
          if (!SHA256_RE.test(digest) || shardKnown.has(digest)) continue
          const full = join(shardPath, name)
          const info = await stat(full).catch(() => undefined)
          if (info === undefined || !info.isFile() || now - info.mtimeMs <= graceMs) continue
          const tombstonePath = join(tenantRoot, '.tmp-gc-' + randomBytes(6).toString('hex'))
          const moved = await db.transaction(async (tx) => {
            await lockQuota(tx, tenantId)
            const live = await tx.get<{ sha256: string }>(
              'SELECT sha256 FROM kb_blobs WHERE tenant_id = $1 AND sha256 = $2',
              [tenantId, digest],
            )
            if (live !== undefined) return false
            const fresh = await stat(full).catch(() => undefined)
            if (fresh === undefined || !fresh.isFile() || Date.now() - fresh.mtimeMs <= graceMs) return false
            try {
              await rename(full, tombstonePath)
              return true
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false
              throw err
            }
          }, { isolation: 'read_committed' })
          if (!moved) continue
          await rm(tombstonePath, { force: true }).catch(() => undefined)
          removedOrphans += 1
        }
      }
    } catch {
      // Directory may not exist before first upload.
    }
    return { expiredDocs, trashedDocs, removedTmp, removedBlobs: gcDigests.length + removedOrphans }
  }

  async function bumpMinIncrementalRevisions(spaceIds: readonly string[]): Promise<void> {
    const unique = [...new Set(spaceIds.filter(id => id.trim() !== ''))].sort()
    if (unique.length === 0) return
    const now = Date.now()
    await db.transaction(async (tx) => {
      for (const spaceId of unique) {
        await lockSpace(tx, tenantId, spaceId)
        const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
        if (space === undefined || space.archived_at !== null) continue
        const { revision } = await recomputeSpaceManifest(tx, spaceId, now)
        await tx.run(
          'UPDATE kb_spaces SET min_incremental_revision = $1 WHERE tenant_id = $2 AND id = $3 AND min_incremental_revision < $1',
          [revision, tenantId, spaceId],
        )
      }
      await store.bumpKbRevision(tx)
    }, { isolation: 'read_committed' })
    store.invalidateTenantCache()
  }

  async function getSpaceChanges(
    spaceId: string,
    options: { sinceRevision?: number; cursor?: string; limit?: number; person?: User },
  ): Promise<KnowledgeSpaceChangesResponse> {
    const sinceRevision = Number.isSafeInteger(options.sinceRevision) && (options.sinceRevision ?? 0) > 0
      ? Number(options.sinceRevision)
      : 0
    const rawCursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(1000, Math.floor(options.limit ?? 1000))) : 1000
    let parsedCursorUpper: number | undefined
    let lastId = ''
    if (rawCursor !== '') {
      const match = /^v1:(\d+):(.+)$/.exec(rawCursor)
      if (match === null || match[1] === undefined || match[2] === undefined) {
        throw new HttpError(400, 'invalid_cursor', 'invalid changes cursor')
      }
      const parsedUpper = Number.parseInt(match[1], 10)
      if (!Number.isSafeInteger(parsedUpper) || parsedUpper < 1) {
        throw new HttpError(400, 'invalid_cursor', 'changes cursor revision out of range')
      }
      parsedCursorUpper = parsedUpper
      lastId = match[2]
    }
    const preSpace = await getSpaceRow(spaceId)
    if (preSpace === undefined || preSpace.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const access = options.person === undefined ? undefined : await requireSpaceAccess(options.person, spaceId, 'read')
    const prefixes = access?.readPrefixes ?? ['']
    const fullAccess = prefixes.includes('')

    return db.transaction(async (tx) => {
      const space = await tx.get<KbSpaceRow>('SELECT * FROM kb_spaces WHERE tenant_id = $1 AND id = $2', [tenantId, spaceId])
      if (space === undefined || space.archived_at !== null) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
      const manifestRevision = Number(space.manifest_revision)
      const minIncrementalRevision = Math.max(1, Number(space.min_incremental_revision ?? 1))
      if (parsedCursorUpper !== undefined && parsedCursorUpper > manifestRevision) {
        throw new HttpError(400, 'invalid_cursor', 'changes cursor revision out of range')
      }
      // Always pin upperRevision to the snapshot's live manifest_revision so concurrent writes during
      // pagination surface a consistent revision/hash pair and trigger client drift restart cleanly.
      const upperRevision = manifestRevision
      const cursorDrifted = parsedCursorUpper !== undefined && parsedCursorUpper !== manifestRevision

      // Prefix-scoped users, revisions behind purged tombstones, or ahead-of-server revisions
      // fall back to full filtered pagination.
      const incremental = fullAccess && sinceRevision > 0 && sinceRevision >= minIncrementalRevision && sinceRevision <= upperRevision

      const computeFilteredManifestHash = async (): Promise<string> => {
        if (fullAccess) return space.manifest_hash
        const allDocs = await tx.all<KbDocumentRow>(
          'SELECT * FROM kb_documents WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL ORDER BY rel_path_lower ASC',
          [tenantId, spaceId],
        )
        const allFolders = await tx.all<{ path: string; path_lower: string }>(
          'SELECT path, path_lower FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL ORDER BY path_lower ASC',
          [tenantId, spaceId],
        )
        const visibleDocs = allDocs.filter(doc => prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase())))
        const visibleFolders = allFolders
          .filter(folder => prefixes.some(prefix => matchPathPrefix(folder.path_lower, prefix.toLowerCase())))
          .map(folder => folder.path)
        return computeManifestHash(visibleDocs, visibleFolders)
      }

      if (incremental && sinceRevision === upperRevision && !cursorDrifted) {
        return {
          spaceId: space.id,
          slug: space.slug,
          manifestRevision: upperRevision,
          manifestHash: space.manifest_hash,
          incremental: true,
          nextCursor: null,
          hasMore: false,
          documents: [],
          deletedDocumentIds: [],
        }
      }

      const effectiveManifestHash = await computeFilteredManifestHash()

      const toEntry = (doc: KbDocumentRow): KnowledgeManifestEntry => ({
        id: doc.id,
        relPath: doc.rel_path,
        title: doc.title,
        mimeType: doc.mime_type,
        sha256: doc.sha256,
        sizeBytes: Number(doc.size_bytes),
        version: Number(doc.current_version),
        docRevision: Number(doc.doc_revision ?? doc.current_version),
        tags: parseTags(doc.tags),
        ...(doc.summary !== null && doc.summary !== '' ? { summary: doc.summary } : {}),
        updatedAt: isIsoDate(Number(doc.updated_at)),
      })

      const params: Param[] = [tenantId, spaceId]
      const clauses = ['tenant_id = $1', 'space_id = $2']
      if (incremental) {
        params.push(sinceRevision)
        clauses.push('change_revision > $' + String(params.length))
        params.push(upperRevision)
        clauses.push('change_revision <= $' + String(params.length))
      } else {
        clauses.push('deleted_at IS NULL')
        params.push(upperRevision)
        clauses.push('change_revision <= $' + String(params.length))
        if (!fullAccess) {
          const prefixParts: string[] = []
          for (const rawPrefix of prefixes) {
            const cleanPrefix = rawPrefix.toLowerCase()
            if (cleanPrefix === '') continue
            params.push(cleanPrefix)
            const exactIdx = params.length
            params.push(escapeLike(cleanPrefix) + '/%')
            const likeIdx = params.length
            prefixParts.push(`(rel_path_lower = $${String(exactIdx)} OR rel_path_lower LIKE $${String(likeIdx)} ESCAPE '!')`)
          }
          if (prefixParts.length === 0) {
            return {
              spaceId: space.id,
              slug: space.slug,
              manifestRevision: upperRevision,
              manifestHash: effectiveManifestHash,
              incremental: false,
              nextCursor: null,
              hasMore: false,
              documents: [],
              deletedDocumentIds: [],
            }
          }
          clauses.push('(' + prefixParts.join(' OR ') + ')')
        }
      }
      if (lastId !== '') {
        params.push(lastId)
        clauses.push('id > $' + String(params.length))
      }

      const rows = await tx.all<KbDocumentRow>(
        `SELECT * FROM kb_documents WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT ${String(limit + 1)}`,
        params,
      )
      const hasMore = rows.length > limit
      const pageRows = hasMore ? rows.slice(0, limit) : rows
      const nextLastId = pageRows.at(-1)?.id
      const nextCursor = hasMore && nextLastId !== undefined ? `v1:${String(upperRevision)}:${nextLastId}` : null

      const documents: KnowledgeManifestEntry[] = []
      const deletedDocumentIds: string[] = []
      for (const doc of pageRows) {
        const allowed = fullAccess || prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase()))
        if (!allowed) continue
        if (doc.deleted_at !== null) {
          if (incremental) deletedDocumentIds.push(doc.id)
        } else {
          documents.push(toEntry(doc))
        }
      }

      let folders: string[] | undefined
      let deletedFolders: string[] | undefined
      if (rawCursor === '') {
        if (incremental) {
          const folderRows = await tx.all<{ path: string; path_lower: string; deleted_at: number | null }>(
            'SELECT path, path_lower, deleted_at FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND change_revision > $3 AND change_revision <= $4 ORDER BY path_lower ASC',
            [tenantId, spaceId, sinceRevision, upperRevision],
          )
          const activeList: string[] = []
          const deletedList: string[] = []
          for (const row of folderRows) {
            const allowed = fullAccess || prefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase()))
            if (!allowed) continue
            if (row.deleted_at !== null) deletedList.push(row.path)
            else activeList.push(row.path)
          }
          if (activeList.length > 0) folders = activeList
          if (deletedList.length > 0) deletedFolders = deletedList
        } else {
          const folderRows = await tx.all<{ path: string; path_lower: string }>(
            'SELECT path, path_lower FROM kb_folders WHERE tenant_id = $1 AND space_id = $2 AND deleted_at IS NULL AND change_revision <= $3 ORDER BY path_lower ASC',
            [tenantId, spaceId, upperRevision],
          )
          const activeList = folderRows
            .filter(row => fullAccess || prefixes.some(prefix => matchPathPrefix(row.path_lower, prefix.toLowerCase())))
            .map(row => row.path)
          if (activeList.length > 0) folders = activeList
        }
      }

      return {
        spaceId: space.id,
        slug: space.slug,
        manifestRevision: upperRevision,
        manifestHash: effectiveManifestHash,
        incremental,
        nextCursor,
        hasMore,
        documents,
        deletedDocumentIds,
        ...(folders !== undefined ? { folders } : {}),
        ...(deletedFolders !== undefined ? { deletedFolders } : {}),
      }
    }, { isolation: 'repeatable_read_ro' })
  }

  async function searchDocuments(
    person: User,
    options: { query: string; spaceId?: string; pathPrefix?: string; limit?: number; allowedSpaceIds?: ReadonlySet<string> },
  ): Promise<KnowledgeSearchResponse> {
    const query = options.query.trim()
    if (query === '' || person.status !== 'active' || person.role === 'secadmin') return { query, results: [] }
    const allSpaces = await resolveUserSpaces(person, undefined, { includeDocuments: false, includeStats: false })
    const spaces = options.allowedSpaceIds !== undefined
      ? allSpaces.filter(s => options.allowedSpaceIds?.has(s.id))
      : allSpaces
    if (spaces.length === 0) return { query, results: [] }
    const spaceById = new Map(spaces.map(s => [s.id, s]))
    const scopes = spaces.map(s => ({
      spaceId: s.id,
      prefixes: s.readPrefixes ?? [''],
    }))
    const rawHits = await searchKbDocuments(db, {
      tenantId,
      query,
      scopes,
      ...(options.spaceId !== undefined && options.spaceId.trim() !== '' ? { spaceId: options.spaceId.trim() } : {}),
      ...(options.pathPrefix !== undefined && options.pathPrefix.trim() !== '' ? { pathPrefix: options.pathPrefix.trim() } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    })
    if (rawHits.length === 0) return { query, results: [] }
    const docIds = [...new Set(rawHits.map(hit => hit.documentId))]
    const placeholders = docIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
    const docRows = await db.all<KbDocumentRow>(
      `SELECT * FROM kb_documents WHERE tenant_id = $1 AND deleted_at IS NULL AND id IN (${placeholders})`,
      [tenantId, ...docIds],
    )
    const docById = new Map(docRows.map(row => [row.id, row]))
    const results: KnowledgeSearchHit[] = []
    for (const hit of rawHits) {
      const doc = docById.get(hit.documentId)
      const space = spaceById.get(hit.spaceId)
      if (doc === undefined || space === undefined || doc.space_id !== space.id) continue
      const prefixes = space.readPrefixes ?? ['']
      const allowed = prefixes.includes('') || prefixes.some(prefix => matchPathPrefix(doc.rel_path_lower, prefix.toLowerCase()))
      if (!allowed) continue
      results.push({
        documentId: doc.id,
        spaceId: space.id,
        spaceSlug: space.slug,
        spaceName: space.name,
        relPath: doc.rel_path,
        title: doc.title,
        snippet: hit.snippet,
        sha256: doc.sha256,
        sizeBytes: Number(doc.size_bytes),
        version: Number(doc.current_version),
        docRevision: Number(doc.doc_revision ?? 1),
        mimeType: doc.mime_type,
        synced: space.subscribed || space.effectiveSyncMode === 'auto',
        updatedAt: isIsoDate(Number(doc.updated_at)),
      })
    }
    return { query, results }
  }

  async function backfillSearchIndexBatch(limit = 50): Promise<number> {
    const batchSize = Math.max(1, Math.min(200, Math.floor(limit)))
    const pending = await db.all<Pick<KbDocumentRow, 'id' | 'space_id' | 'rel_path' | 'title' | 'tags' | 'summary' | 'sha256' | 'updated_at'>>(
      `SELECT d.id, d.space_id, d.rel_path, d.title, d.tags, d.summary, d.sha256, d.updated_at
       FROM kb_documents d
       LEFT JOIN kb_document_search s ON s.tenant_id = d.tenant_id AND s.document_id = d.id
       WHERE d.tenant_id = $1 AND d.deleted_at IS NULL
         AND (s.document_id IS NULL OR s.indexed_sha256 = '' OR s.indexed_sha256 <> d.sha256)
       ORDER BY d.updated_at DESC, d.id ASC
       LIMIT ${String(batchSize)}`,
      [tenantId],
    )
    let updated = 0
    for (const doc of pending) {
      const bodyText = SHA256_RE.test(doc.sha256)
        ? await extractSearchableText(blobPath(doc.sha256), doc.rel_path)
        : ''
      const didUpdate = await db.transaction(async (tx) => {
        await lockSpace(tx, tenantId, doc.space_id)
        const live = await tx.get<Pick<KbDocumentRow, 'id' | 'space_id' | 'rel_path' | 'title' | 'tags' | 'summary' | 'sha256' | 'updated_at'>>(
          'SELECT id, space_id, rel_path, title, tags, summary, sha256, updated_at FROM kb_documents WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL',
          [tenantId, doc.id],
        )
        if (live === undefined || live.sha256 !== doc.sha256) return false
        if (extname(live.rel_path).toLowerCase() !== extname(doc.rel_path).toLowerCase()) return false
        await upsertKbDocumentSearch(tx, {
          tenantId,
          documentId: live.id,
          spaceId: live.space_id,
          relPath: live.rel_path,
          title: live.title,
          tagsText: parseTags(live.tags).join(' '),
          summaryText: live.summary ?? '',
          bodyText,
          indexedSha256: live.sha256,
          updatedAt: Number(live.updated_at),
        })
        return true
      }, { isolation: 'read_committed' })
      if (didUpdate) updated += 1
    }
    return updated
  }

  return {
    tenantRoot,
    blobPath,
    quotaInfo,
    updateQuota,
    stageStreamToTemp,
    cleanupStagedBlob,
    ingestStreamToCas,
    assertSpaceWritable,
    resolveUserSpaces,
    effectiveAccess,
    listEffectiveSpacePermissions,
    managedSpaceIds,
    managedActiveProjectSpaceIds,
    countActiveSpacesCreatedBy,
    toManagedSpaces,
    requireSpaceAccess,
    assertPathPermission,
    listSpacesAdmin,
    listFoldersBySpace,
    getSpaceRow,
    createSpace,
    updateSpace,
    archiveSpace,
    restoreSpace,
    pruneUnauthorizedSubscriptions,
    listPermissions,
    listSpaceMembers,
    listFolderPermissions,
    replacePermissions,
    assertProfileKnowledgeAllowed,
    createFolder,
    deleteFolder,
    renameFolder,
    setSubscription,
    listDocuments,
    countDocuments,
    existingDocPaths,
    getDocument,
    saveUploadedDocument,
    updateDocument,
    deleteDocument,
    rollbackDocument,
    buildManifest,
    bumpMinIncrementalRevisions,
    getSpaceChanges,
    searchDocuments,
    backfillSearchIndexBatch,
    precheckSubmission,
    createSubmission,
    listSubmissions,
    pendingSubmissionCount,
    getSubmission,
    canAccessSubmission,
    withdrawSubmission,
    reviewSubmission,
    canReadBlob,
    ensureDeviceToken,
    authenticateToken,
    issueRunToken,
    revokeRunToken,
    authenticateRunToken,
    revokeDeviceToken,
    revokeUserTokens,
    revokeOtherUserTokens,
    commitBatchRevision,
    streamBlob,
    readBlobHead,
    runRetention,
    parseTags,
    normalizeTags,
  }
}

export type KnowledgeStore = ReturnType<typeof createKnowledgeStore>
