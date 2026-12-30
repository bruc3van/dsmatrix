import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import {
  KB_SLUG,
  KB_SPACE_TYPES,
  normalizeFolderPrefix as normalizeProtocolFolderPrefix,
  type KbSpaceType,
  type KnowledgeLibraryEntry,
  type KnowledgeLibraryRef,
} from '@dsmatrix/protocol'
import type { Db } from '../db.ts'
import { HttpError } from '../http.ts'
import {
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_PDF_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  RESERVED_SLUGS,
  WINDOWS_INVALID_CHARS_RE,
  WINDOWS_RESERVED_RE,
  type KbAccessPermission,
  type KbPreviewClassification,
  type KbSpaceRow,
} from './types.ts'

export function escapeLike(value: string): string {
  return value.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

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

export function knowledgeRef(entry: KnowledgeLibraryEntry): KnowledgeLibraryRef {
  return typeof entry === 'string' ? { spaceId: entry, pathPrefix: '' } : entry
}

export function parentPrefixes(relPathLower: string): string[] {
  const parts = relPathLower.split('/')
  const prefixes: string[] = []
  for (let i = 1; i < parts.length; i += 1) {
    prefixes.push(parts.slice(0, i).join('/'))
  }
  return prefixes
}

export function normalizeSpaceType(raw: unknown): KbSpaceType {
  if (raw === undefined || raw === null || raw === '') return 'department'
  if (typeof raw === 'string' && (KB_SPACE_TYPES as readonly string[]).includes(raw)) {
    return raw as KbSpaceType
  }
  throw new HttpError(400, 'invalid_kb_space_type', 'spaceType must be department or project')
}

export function rowSpaceType(row: Pick<KbSpaceRow, 'space_type'>): KbSpaceType {
  return row.space_type === 'project' ? 'project' : 'department'
}

export function computeManifestHash(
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

export function parseTags(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string').slice(0, 32)
  } catch {
    return []
  }
}

export function normalizeSyncPolicy(raw: unknown, fallback?: 'auto' | 'optional'): 'auto' | 'optional' {
  if (raw === undefined || raw === null || raw === '') {
    if (fallback !== undefined) return fallback
  }
  if (raw === 'auto' || raw === 'optional') return raw
  throw new HttpError(400, 'invalid_sync_policy', 'syncPolicy must be auto or optional')
}

export function normalizeTags(raw: unknown): string[] {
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
    if (sizeBytes > PREVIEW_PDF_MAX_BYTES) {
      return {
        kind: 'too_large',
        contentType: 'application/pdf',
        frameOptions: 'DENY',
        csp: "default-src 'none'; sandbox",
        maxBytes: PREVIEW_PDF_MAX_BYTES,
      }
    }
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
    if (sizeBytes > PREVIEW_IMAGE_MAX_BYTES) {
      return {
        kind: 'too_large',
        contentType: detected,
        frameOptions: 'DENY',
        csp: "default-src 'none'; sandbox",
        maxBytes: PREVIEW_IMAGE_MAX_BYTES,
      }
    }
    return {
      kind: 'image',
      contentType: detected,
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    }
  }
  if (TEXT_PREVIEW_EXTS.has(ext) || ext === '') {
    return {
      kind: 'text',
      contentType: 'text/plain; charset=utf-8',
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
      truncateAtBytes: PREVIEW_TEXT_MAX_BYTES,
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

export function assertNoNul(value: string | null | undefined, code: string): void {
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

export async function lockQuota(tx: Db, tenantId: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-quota:' || $1))", [tenantId])
  }
}

export async function lockSpace(tx: Db, tenantId: string, spaceId: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-space:' || $1 || ':' || $2))", [tenantId, spaceId])
  }
}

export async function lockSlug(tx: Db, tenantId: string, slug: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-slug:' || $1 || ':' || $2))", [tenantId, slug])
  }
}

export async function lockCreatorSpaces(tx: Db, tenantId: string, userId: string): Promise<void> {
  if (tx.engine === 'postgres') {
    await tx.get("SELECT pg_advisory_xact_lock(hashtext('dsmatrix:kb-creator:' || $1 || ':' || $2))", [tenantId, userId])
  }
}

export function isUniqueConstraintError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === '23505' || code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT') return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /UNIQUE constraint failed|duplicate key value/i.test(message)
}

export function isIgnorableStreamError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'EPIPE'
}

export function isStorageFullError(error: NodeJS.ErrnoException): boolean {
  return error.code === 'ENOSPC' || error.code === 'EDQUOT'
}

export function isStorageWriteError(error: unknown): error is NodeJS.ErrnoException {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOSPC' || code === 'EDQUOT'
}
