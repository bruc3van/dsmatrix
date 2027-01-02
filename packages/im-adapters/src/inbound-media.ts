/**
 * Shared inbound image and allowlisted document validation, magic-byte sniffing,
 * and safe naming helpers used across IM channel drivers and `apps/server/src/im/`.
 * @module @dsmatrix/im-adapters/inbound-media
 */

import { isValidOoxmlBuffer, type OoxmlExtension } from './ooxml-validate.ts'
import type { CanonicalInboundAttachment } from './types.ts'

export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_INBOUND_FILE_BYTES = MAX_INBOUND_IMAGE_BYTES
export const MAX_INBOUND_ATTACHMENTS_PER_MESSAGE = 4
export const MAX_INBOUND_TOTAL_BYTES = 16 * 1024 * 1024

export type InboundImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export type InboundFileMimeType =
  | 'application/pdf'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  | 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  | 'text/plain'
  | 'text/markdown'
  | 'text/csv'
  | 'text/tab-separated-values'
  | 'application/json'
  | 'application/yaml'
  | 'application/xml'

interface FileTypeSpec {
  readonly ext: string
  readonly mimeType: InboundFileMimeType
  readonly check: 'pdf' | 'ooxml' | 'utf8'
  readonly ooxmlExt?: OoxmlExtension
}

const FILE_SPECS_BY_EXT: Readonly<Record<string, FileTypeSpec>> = {
  pdf: { ext: 'pdf', mimeType: 'application/pdf', check: 'pdf' },
  docx: { ext: 'docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', check: 'ooxml', ooxmlExt: 'docx' },
  xlsx: { ext: 'xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', check: 'ooxml', ooxmlExt: 'xlsx' },
  pptx: { ext: 'pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', check: 'ooxml', ooxmlExt: 'pptx' },
  txt: { ext: 'txt', mimeType: 'text/plain', check: 'utf8' },
  md: { ext: 'md', mimeType: 'text/markdown', check: 'utf8' },
  markdown: { ext: 'md', mimeType: 'text/markdown', check: 'utf8' },
  csv: { ext: 'csv', mimeType: 'text/csv', check: 'utf8' },
  tsv: { ext: 'tsv', mimeType: 'text/tab-separated-values', check: 'utf8' },
  json: { ext: 'json', mimeType: 'application/json', check: 'utf8' },
  yaml: { ext: 'yaml', mimeType: 'application/yaml', check: 'utf8' },
  yml: { ext: 'yml', mimeType: 'application/yaml', check: 'utf8' },
  xml: { ext: 'xml', mimeType: 'application/xml', check: 'utf8' },
}

const FILE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'application/json': 'json',
  'application/yaml': 'yaml',
  'text/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'application/xml': 'xml',
  'text/xml': 'xml',
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
const PDF_HEADER_RE = /^%PDF-[12]\.\d/u
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })

export function sniffInboundImageMime(buf: Buffer): InboundImageMimeType | undefined {
  if (
    buf.byteLength >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buf.byteLength >= 6) {
    const hdr = buf.subarray(0, 6).toString('ascii')
    if (hdr === 'GIF87a' || hdr === 'GIF89a') return 'image/gif'
  }
  if (
    buf.byteLength >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return undefined
}

export function imageExtForMime(mime: InboundImageMimeType): string {
  switch (mime) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
  }
}

function stripControlChars(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) out += raw[i]
  }
  return out.trim()
}

export function extractFilenameFromContentDisposition(rawHeader: string | string[] | undefined): string | undefined {
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  if (typeof header !== 'string' || header.trim() === '') return undefined

  const utf8Match = /(?:^|[;\s])filename\*\s*=\s*"?UTF-8'[^']*'([^";\r\n]+)"?/iu.exec(header)
  if (utf8Match?.[1] !== undefined) {
    let decoded: string | undefined
    try {
      decoded = decodeURIComponent(utf8Match[1].trim())
    } catch (_badEncoding) {
      // Fall through to plain filename parameter when percent-encoding is malformed.
    }
    if (decoded !== undefined) {
      const cleaned = stripControlChars(decoded)
      if (cleaned !== '') return cleaned
    }
  }

  const plainMatch = /(?:^|[;\s])filename\s*=\s*(?:"((?:\\.|[^"\\\r\n])*)"|([^;\r\n]+))/iu.exec(header)
  if (plainMatch === null) return undefined
  if (plainMatch[1] !== undefined) {
    const unescaped = stripControlChars(plainMatch[1].replace(/\\(.)/gu, '$1'))
    return unescaped !== '' ? unescaped : undefined
  }
  const token = stripControlChars(plainMatch[2] ?? '')
  return token !== '' ? token : undefined
}

function declaredExtOf(declaredName?: string): string {
  if (typeof declaredName !== 'string') return ''
  const leaf = (declaredName.split(/[\\/]/u).at(-1) ?? '').trim().replace(/[. ]+$/u, '')
  const dot = leaf.lastIndexOf('.')
  if (dot <= 0 || dot === leaf.length - 1) return ''
  return leaf.slice(dot + 1).toLowerCase()
}

function isValidPdfBuffer(buf: Buffer): boolean {
  if (buf.byteLength < 8) return false
  return PDF_HEADER_RE.test(buf.subarray(0, 8).toString('ascii'))
}

function isValidUtf8TextBuffer(buf: Buffer): boolean {
  if (buf.byteLength === 0) return false
  if (buf.includes(0x00)) return false
  try {
    const view = buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
      ? buf.subarray(3)
      : buf
    UTF8_FATAL_DECODER.decode(view)
    return true
  } catch (_badUtf8) {
    // Reject invalid UTF-8 sequences for plain-text document extensions.
    return false
  }
}

function resolveFileSpec(buf: Buffer, ext: string, baseMime: string): FileTypeSpec | undefined {
  if (ext !== '') return FILE_SPECS_BY_EXT[ext]
  const extFromMime = FILE_EXT_BY_MIME[baseMime]
  if (extFromMime !== undefined) return FILE_SPECS_BY_EXT[extFromMime]
  if ((baseMime === '' || baseMime === 'application/octet-stream') && isValidPdfBuffer(buf)) {
    return FILE_SPECS_BY_EXT['pdf']
  }
  return undefined
}

export function sniffInboundFileMime(
  buf: Buffer,
  declaredName?: string,
  declaredMime?: string,
): { readonly kind: 'image'; readonly mimeType: InboundImageMimeType } | { readonly kind: 'file'; readonly mimeType: InboundFileMimeType; readonly ext: string } | undefined {
  const ext = declaredExtOf(declaredName)
  const imageMime = sniffInboundImageMime(buf)
  if (imageMime !== undefined && (ext === '' || IMAGE_EXTS.has(ext))) {
    return { kind: 'image', mimeType: imageMime }
  }
  const baseMime = typeof declaredMime === 'string' ? (declaredMime.split(';')[0] ?? '').trim().toLowerCase() : ''
  const spec = resolveFileSpec(buf, ext, baseMime)
  if (spec === undefined) return undefined
  if (spec.check === 'pdf' && !isValidPdfBuffer(buf)) return undefined
  if (spec.check === 'ooxml') {
    if (spec.ooxmlExt === undefined || !isValidOoxmlBuffer(buf, spec.ooxmlExt)) return undefined
  }
  if (spec.check === 'utf8' && !isValidUtf8TextBuffer(buf)) return undefined
  return { kind: 'file', mimeType: spec.mimeType, ext: spec.ext }
}

function sanitizeInboundStem(rawStem: string): string {
  const cleaned = rawStem
    .replace(/[^A-Za-z0-9._-]/gu, '_')
    .replace(/\.{2,}/gu, '.')
    .replace(/^[._-]+/gu, '')
    .replace(/[._-]+$/gu, '')
    .slice(0, 64)
    .replace(/[._-]+$/gu, '')
  if (cleaned === '' || WINDOWS_RESERVED_NAME_RE.test(cleaned)) return ''
  return cleaned
}

function buildSafeInboundNameWithExt(
  ext: string,
  fallbackStem: string,
  index: number,
  declaredName?: string,
): string {
  const rawBase = typeof declaredName === 'string'
    ? (declaredName.split(/[\\/]/u).at(-1) ?? '').trim()
    : ''
  const dot = rawBase.lastIndexOf('.')
  const rawStem = dot > 0 ? rawBase.slice(0, dot) : rawBase
  const stem = sanitizeInboundStem(rawStem)
  if (stem === '') {
    return `${fallbackStem}-${String(index + 1)}.${ext}`
  }
  return `${stem}.${ext}`
}

export function buildSafeInboundImageName(
  _ref: string,
  mime: InboundImageMimeType,
  index: number,
  declaredName?: string,
): string {
  return buildSafeInboundNameWithExt(imageExtForMime(mime), 'im-image', index, declaredName)
}

export function buildSafeInboundFileName(
  _ref: string,
  ext: string,
  index: number,
  declaredName?: string,
): string {
  const cleanExt = ext.replace(/[^a-z0-9]/giu, '').toLowerCase() || 'txt'
  return buildSafeInboundNameWithExt(cleanExt, 'im-file', index, declaredName)
}

export function toInboundImageAttachment(
  ref: string,
  buf: Buffer,
  index: number,
  declaredName?: string,
): CanonicalInboundAttachment {
  if (buf.byteLength === 0) {
    return { kind: 'image', ref, downloadError: 'image_empty' }
  }
  if (buf.byteLength > MAX_INBOUND_IMAGE_BYTES) {
    return { kind: 'image', ref, downloadError: 'image_too_large' }
  }
  const mimeType = sniffInboundImageMime(buf)
  if (mimeType === undefined) {
    return { kind: 'image', ref, downloadError: 'unsupported_image_format' }
  }
  return {
    kind: 'image',
    ref,
    name: buildSafeInboundImageName(ref, mimeType, index, declaredName),
    mimeType,
    sizeBytes: buf.byteLength,
    dataBase64: buf.toString('base64'),
  }
}

export function toInboundFileAttachment(
  ref: string,
  buf: Buffer,
  index: number,
  declaredName?: string,
  declaredMime?: string,
): CanonicalInboundAttachment {
  if (buf.byteLength === 0) {
    return { kind: 'file', ref, ...(declaredName ? { name: declaredName } : {}), downloadError: 'file_empty' }
  }
  if (buf.byteLength > MAX_INBOUND_FILE_BYTES) {
    return { kind: 'file', ref, ...(declaredName ? { name: declaredName } : {}), downloadError: 'file_too_large' }
  }
  const sniffed = sniffInboundFileMime(buf, declaredName, declaredMime)
  if (sniffed === undefined) {
    return { kind: 'file', ref, ...(declaredName ? { name: declaredName } : {}), downloadError: 'unsupported_file_format' }
  }
  if (sniffed.kind === 'image') {
    return {
      kind: 'image',
      ref,
      name: buildSafeInboundImageName(ref, sniffed.mimeType, index, declaredName),
      mimeType: sniffed.mimeType,
      sizeBytes: buf.byteLength,
      dataBase64: buf.toString('base64'),
    }
  }
  return {
    kind: 'file',
    ref,
    name: buildSafeInboundFileName(ref, sniffed.ext, index, declaredName),
    mimeType: sniffed.mimeType,
    sizeBytes: buf.byteLength,
    dataBase64: buf.toString('base64'),
  }
}
