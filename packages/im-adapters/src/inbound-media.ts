/**
 * Shared inbound image validation, magic-byte sniffing, and safe naming helpers
 * used across IM channel drivers and `apps/server/src/im/`.
 * @module @dsmatrix/im-adapters/inbound-media
 */

import type { CanonicalInboundAttachment } from './types.ts'

export const MAX_INBOUND_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_INBOUND_ATTACHMENTS_PER_MESSAGE = 4
export const MAX_INBOUND_TOTAL_BYTES = 16 * 1024 * 1024

export type InboundImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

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

export function buildSafeInboundImageName(
  _ref: string,
  mime: InboundImageMimeType,
  index: number,
  declaredName?: string,
): string {
  const ext = imageExtForMime(mime)
  const rawBase = typeof declaredName === 'string'
    ? (declaredName.split(/[\\/]/u).at(-1) ?? '').trim()
    : ''
  const cleaned = rawBase
    .replace(/[^A-Za-z0-9._-]/gu, '_')
    .replace(/\.{2,}/gu, '.')
    .replace(/^[._]+/u, '')
    .slice(0, 80)
  if (cleaned === '') {
    return `im-image-${String(index + 1)}.${ext}`
  }
  const dot = cleaned.lastIndexOf('.')
  const stem = (dot > 0 ? cleaned.slice(0, dot) : cleaned).replace(/\.+$/u, '').slice(0, 64)
  if (stem === '') {
    return `im-image-${String(index + 1)}.${ext}`
  }
  return `${stem}.${ext}`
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
