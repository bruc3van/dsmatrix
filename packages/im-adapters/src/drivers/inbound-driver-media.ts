/**
 * Inbound image and document extraction, decryption, and download helpers shared by the
 * DingTalk Stream, WeCom AI Bot, and personal WeChat iLink drivers.
 * @module @dsmatrix/im-adapters/drivers/inbound-driver-media
 */

import { createDecipheriv } from 'node:crypto'
import { assertSafeImEndpointUrl, isSafeWeixinCdnUrl } from '../endpoint-guard.ts'
import {
  extractFilenameFromContentDisposition,
  MAX_INBOUND_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_FILE_BYTES,
  MAX_INBOUND_IMAGE_BYTES,
  MAX_INBOUND_TOTAL_BYTES,
  sniffInboundFileMime,
  sniffInboundImageMime,
  toInboundFileAttachment,
  toInboundImageAttachment,
} from '../inbound-media.ts'
import { adapterHttpRequestBuffer, type AdapterHttpResponse } from '../transport.ts'
import type { CanonicalInboundAttachment } from '../types.ts'

export interface DingTalkInboundMediaItem {
  readonly downloadCode: string
  readonly kind: 'image' | 'file'
  readonly fileName?: string
}

export interface WeComInboundImageSpec {
  readonly url: string
  readonly aesKey?: string
}

export interface WeComInboundMediaSpec {
  readonly kind: 'image' | 'file'
  readonly url: string
  readonly aesKey?: string
  readonly fileName?: string
}

export interface WeixinInboundImageSpec {
  readonly encryptQueryParam: string
  readonly aesKey?: string
}

export interface WeixinInboundMediaSpec {
  readonly kind: 'image' | 'file'
  readonly encryptQueryParam: string
  readonly aesKey?: string
  readonly fileName?: string
}

export function isMediaDownloadAborted(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.message === 'request_aborted') return true
    if ('code' in err && (err as { code?: unknown }).code === 'ABORT_ERR') return true
  }
  return false
}

export function classifyMediaDownloadError(err: unknown, isFile: boolean): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('response_too_large')) {
    return isFile ? 'file_too_large' : 'image_too_large'
  }
  if (msg === 'wecom_decrypt_failed' || msg === 'weixin_decrypt_failed') {
    return msg
  }
  return 'media_download_failed'
}

function readHeaderString(headers: Record<string, string | string[] | undefined>, name: string): string {
  const val = headers[name.toLowerCase()]
  if (typeof val === 'string') return val
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0]
  return ''
}

function stripPkcs7Padding(buf: Buffer, maxBlockSize: number): Buffer {
  if (buf.byteLength === 0 || buf.byteLength % 16 !== 0) return buf
  const pad = buf[buf.byteLength - 1] ?? 0
  const effectiveMax = buf.byteLength % maxBlockSize === 0 ? maxBlockSize : 16
  if (pad < 1 || pad > effectiveMax || pad > buf.byteLength) return buf
  let bad = 0
  for (let i = buf.byteLength - pad; i < buf.byteLength; i += 1) {
    bad |= (buf[i] ?? 0) ^ pad
  }
  return bad === 0 ? buf.subarray(0, buf.byteLength - pad) : buf
}

export function extractDingTalkContent(dataObj: Record<string, unknown>): {
  text: string
  downloadCodes: string[]
  mediaItems: DingTalkInboundMediaItem[]
} {
  const msgtype = typeof dataObj['msgtype'] === 'string' ? dataObj['msgtype'] : ''
  const textObj = dataObj['text'] !== null && typeof dataObj['text'] === 'object' ? dataObj['text'] as Record<string, unknown> : {}
  const contentObj = dataObj['content'] !== null && typeof dataObj['content'] === 'object' && !Array.isArray(dataObj['content'])
    ? dataObj['content'] as Record<string, unknown>
    : {}
  const textParts: string[] = []
  const downloadCodes: string[] = []
  const mediaItems: DingTalkInboundMediaItem[] = []
  const addItem = (rawCode: unknown, kind: 'image' | 'file', rawName?: unknown): void => {
    if (typeof rawCode !== 'string') return
    const code = rawCode.trim()
    if (code === '' || downloadCodes.includes(code) || mediaItems.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) return
    const fileName = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : undefined
    downloadCodes.push(code)
    mediaItems.push({ downloadCode: code, kind, ...(fileName !== undefined ? { fileName } : {}) })
  }
  if (typeof textObj['content'] === 'string' && textObj['content'].trim() !== '') {
    textParts.push(textObj['content'].trim())
  }
  if (msgtype === 'picture') {
    addItem(contentObj['downloadCode'], 'image')
  } else if (msgtype === 'file') {
    addItem(contentObj['downloadCode'], 'file', contentObj['fileName'] ?? contentObj['name'])
  } else if (msgtype === 'richText' && Array.isArray(contentObj['richText'])) {
    for (const item of contentObj['richText']) {
      if (item === null || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (typeof rec['text'] === 'string' && rec['text'].trim() !== '') {
        textParts.push(rec['text'].trim())
      }
      const rawName = rec['fileName'] ?? rec['name']
      const isFileItem = rec['type'] === 'file' || (rec['type'] !== 'picture' && typeof rawName === 'string' && rawName.trim() !== '')
      addItem(rec['downloadCode'], isFileItem ? 'file' : 'image', rawName)
    }
  }
  return { text: textParts.join('\n').trim(), downloadCodes, mediaItems }
}

export async function downloadDingTalkInboundMedia(params: {
  readonly items: readonly DingTalkInboundMediaItem[]
  readonly robotCode: string
  readonly callApi: (method: string, path: string, body: Record<string, unknown>, timeoutMs?: number, extraSignal?: AbortSignal) => Promise<AdapterHttpResponse>
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  const out: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const list = params.items.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < list.length; i += 1) {
    if (params.signal?.aborted === true) throw new Error('request_aborted')
    const item = list[i]
    if (item === undefined || item.downloadCode === '') continue
    const isFile = item.kind === 'file'
    const code = item.downloadCode
    const remaining = MAX_INBOUND_TOTAL_BYTES - totalBytes
    if (remaining <= 0) {
      out.push({ kind: item.kind, ref: code, ...(item.fileName ? { name: item.fileName } : {}), downloadError: 'total_attachments_too_large' })
      continue
    }
    const maxBytes = Math.min(isFile ? MAX_INBOUND_FILE_BYTES : MAX_INBOUND_IMAGE_BYTES, remaining)
    try {
      const apiRes = await params.callApi(
        'POST',
        '/v1.0/robot/messageFiles/download',
        { downloadCode: code, robotCode: params.robotCode },
        12_000,
        params.signal,
      )
      const data = apiRes.json()
      const rawUrl = typeof data['downloadUrl'] === 'string' ? data['downloadUrl'].trim() : ''
      if (!apiRes.ok || rawUrl === '') {
        out.push({ kind: item.kind, ref: code, ...(item.fileName ? { name: item.fileName } : {}), downloadError: `dingtalk_download_url_${String(apiRes.status)}` })
        continue
      }
      const safeUrl = assertSafeImEndpointUrl(rawUrl, { allowedProtocols: ['https:'] }).href
      const fileRes = await adapterHttpRequestBuffer(safeUrl, {
        method: 'GET',
        timeoutMs: 20_000,
        maxBytes,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      })
      if (!fileRes.ok) {
        const httpErr = isFile ? `dingtalk_file_http_${String(fileRes.status)}` : `dingtalk_image_http_${String(fileRes.status)}`
        out.push({ kind: item.kind, ref: code, ...(item.fileName ? { name: item.fileName } : {}), downloadError: httpErr })
        continue
      }
      if (totalBytes + fileRes.body.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        out.push({ kind: item.kind, ref: code, ...(item.fileName ? { name: item.fileName } : {}), downloadError: 'total_attachments_too_large' })
        continue
      }
      const declaredName = item.fileName ?? extractFilenameFromContentDisposition(fileRes.headers['content-disposition'])
      const declaredMime = readHeaderString(fileRes.headers, 'content-type')
      const att = isFile
        ? toInboundFileAttachment(code, fileRes.body, i, declaredName, declaredMime)
        : toInboundImageAttachment(code, fileRes.body, i, declaredName)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      out.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, params.signal)) throw err
      out.push({
        kind: item.kind,
        ref: code,
        ...(item.fileName ? { name: item.fileName } : {}),
        downloadError: classifyMediaDownloadError(err, isFile),
      })
    }
  }
  if (params.signal?.aborted === true) throw new Error('request_aborted')
  return out
}

export async function downloadDingTalkInboundImages(params: {
  readonly downloadCodes: readonly string[]
  readonly robotCode: string
  readonly callApi: (method: string, path: string, body: Record<string, unknown>, timeoutMs?: number, extraSignal?: AbortSignal) => Promise<AdapterHttpResponse>
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  return downloadDingTalkInboundMedia({
    items: params.downloadCodes.map((downloadCode) => ({ downloadCode, kind: 'image' as const })),
    robotCode: params.robotCode,
    callApi: params.callApi,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  })
}

export function extractWeComContent(body: Record<string, unknown>): {
  text: string
  images: WeComInboundImageSpec[]
  media: WeComInboundMediaSpec[]
} {
  const msgtype = typeof body['msgtype'] === 'string' ? body['msgtype'] : ''
  const textParts: string[] = []
  const images: WeComInboundImageSpec[] = []
  const media: WeComInboundMediaSpec[] = []
  const addMedia = (raw: unknown, kind: 'image' | 'file'): void => {
    if (raw === null || typeof raw !== 'object' || media.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) return
    const rec = raw as Record<string, unknown>
    const url = typeof rec['url'] === 'string' ? rec['url'].trim() : ''
    if (url === '') return
    const aesKey = typeof rec['aeskey'] === 'string' && rec['aeskey'].trim() !== '' ? rec['aeskey'].trim() : undefined
    const rawName = rec['name'] ?? rec['filename'] ?? rec['file_name']
    const fileName = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : undefined
    media.push({ kind, url, ...(aesKey !== undefined ? { aesKey } : {}), ...(fileName !== undefined ? { fileName } : {}) })
    if (kind === 'image') images.push({ url, ...(aesKey !== undefined ? { aesKey } : {}) })
  }
  const textObj = body['text'] !== null && typeof body['text'] === 'object' ? body['text'] as Record<string, unknown> : {}
  if (typeof textObj['content'] === 'string' && textObj['content'].trim() !== '') {
    textParts.push(textObj['content'].trim())
  }
  if (msgtype === 'image') {
    addMedia(body['image'], 'image')
  } else if (msgtype === 'file') {
    addMedia(body['file'], 'file')
  } else if (msgtype === 'mixed') {
    const mixed = body['mixed'] !== null && typeof body['mixed'] === 'object' ? body['mixed'] as Record<string, unknown> : {}
    const items = Array.isArray(mixed['msg_item']) ? mixed['msg_item'] : []
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (rec['msgtype'] === 'text') {
        const subText = rec['text'] !== null && typeof rec['text'] === 'object' ? rec['text'] as Record<string, unknown> : {}
        if (typeof subText['content'] === 'string' && subText['content'].trim() !== '') {
          textParts.push(subText['content'].trim())
        }
      } else if (rec['msgtype'] === 'image') {
        addMedia(rec['image'], 'image')
      } else if (rec['msgtype'] === 'file') {
        addMedia(rec['file'], 'file')
      }
    }
  }
  return { text: textParts.join('\n').trim(), images, media }
}

function decryptWeComAes256Cbc(buf: Buffer, rawAesKey: string): Buffer {
  const padded = rawAesKey.length % 4 === 0 ? rawAesKey : rawAesKey + '='.repeat(4 - (rawAesKey.length % 4))
  const key = Buffer.from(padded, 'base64')
  if (key.byteLength !== 32) {
    throw new Error('wecom_decrypt_failed')
  }
  let plain: Buffer
  try {
    const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
    decipher.setAutoPadding(false)
    plain = Buffer.concat([decipher.update(buf), decipher.final()])
  } catch (_decryptErr) {
    throw new Error('wecom_decrypt_failed')
  }
  return stripPkcs7Padding(plain, 32)
}

export async function downloadWeComInboundMedia(
  items: readonly WeComInboundMediaSpec[],
  signal?: AbortSignal,
): Promise<CanonicalInboundAttachment[]> {
  const out: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const list = items.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < list.length; i += 1) {
    if (signal?.aborted === true) throw new Error('request_aborted')
    const spec = list[i]
    if (spec === undefined) continue
    const isFile = spec.kind === 'file'
    const ref = isFile ? `wecom_file_${String(i + 1)}` : `wecom_img_${String(i + 1)}`
    const remaining = MAX_INBOUND_TOTAL_BYTES - totalBytes
    if (remaining <= 0) {
      out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: 'total_attachments_too_large' })
      continue
    }
    const maxBytes = Math.min(isFile ? MAX_INBOUND_FILE_BYTES : MAX_INBOUND_IMAGE_BYTES, remaining) + 64
    try {
      const safeUrl = assertSafeImEndpointUrl(spec.url, { allowedProtocols: ['https:'] }).href
      const res = await adapterHttpRequestBuffer(safeUrl, {
        method: 'GET',
        timeoutMs: 20_000,
        maxBytes,
        ...(signal !== undefined ? { signal } : {}),
      })
      if (!res.ok) {
        const httpErr = isFile ? `wecom_file_http_${String(res.status)}` : `wecom_image_http_${String(res.status)}`
        out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: httpErr })
        continue
      }
      const declaredName = spec.fileName ?? extractFilenameFromContentDisposition(res.headers['content-disposition'])
      const declaredMime = readHeaderString(res.headers, 'content-type')
      let bytes = res.body
      if (isFile) {
        if (spec.aesKey !== undefined) {
          if (bytes.byteLength > 0 && bytes.byteLength % 16 === 0) {
            let decrypted: Buffer | undefined
            try {
              decrypted = decryptWeComAes256Cbc(bytes, spec.aesKey)
            } catch (_decryptErr) {
              // Fall back to raw bytes only when the payload itself already validates as an allowlisted file.
              if (sniffInboundFileMime(bytes, declaredName, declaredMime) === undefined) {
                out.push({ kind: spec.kind, ref, ...(declaredName ? { name: declaredName } : {}), downloadError: 'wecom_decrypt_failed' })
                continue
              }
            }
            if (decrypted !== undefined) {
              const rawValid = sniffInboundFileMime(bytes, declaredName, declaredMime) !== undefined
              const decValid = sniffInboundFileMime(decrypted, declaredName, declaredMime) !== undefined
              if (decValid || !rawValid) bytes = decrypted
            }
          } else if (sniffInboundFileMime(bytes, declaredName, declaredMime) === undefined) {
            out.push({ kind: spec.kind, ref, ...(declaredName ? { name: declaredName } : {}), downloadError: 'wecom_decrypt_failed' })
            continue
          }
        }
      } else if (spec.aesKey !== undefined && sniffInboundImageMime(bytes) === undefined) {
        bytes = decryptWeComAes256Cbc(bytes, spec.aesKey)
      }
      if (totalBytes + bytes.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        out.push({ kind: spec.kind, ref, ...(declaredName ? { name: declaredName } : {}), downloadError: 'total_attachments_too_large' })
        continue
      }
      const att = isFile
        ? toInboundFileAttachment(ref, bytes, i, declaredName, declaredMime)
        : toInboundImageAttachment(ref, bytes, i, declaredName)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      out.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, signal)) throw err
      out.push({
        kind: spec.kind,
        ref,
        ...(spec.fileName ? { name: spec.fileName } : {}),
        downloadError: classifyMediaDownloadError(err, isFile),
      })
    }
  }
  if (signal?.aborted === true) throw new Error('request_aborted')
  return out
}

export async function downloadWeComInboundImages(
  images: readonly WeComInboundImageSpec[],
  signal?: AbortSignal,
): Promise<CanonicalInboundAttachment[]> {
  return downloadWeComInboundMedia(
    images.map((spec) => ({ kind: 'image' as const, url: spec.url, ...(spec.aesKey !== undefined ? { aesKey: spec.aesKey } : {}) })),
    signal,
  )
}

export function extractWeixinInboundMedia(msg: Record<string, unknown>): WeixinInboundMediaSpec[] {
  const items = msg['item_list']
  if (!Array.isArray(items)) return []
  const out: WeixinInboundMediaSpec[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object' || out.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) continue
    const rec = item as Record<string, unknown>
    const imageItem = rec['image_item'] !== null && typeof rec['image_item'] === 'object'
      ? rec['image_item'] as Record<string, unknown>
      : undefined
    const fileItem = rec['file_item'] !== null && typeof rec['file_item'] === 'object'
      ? rec['file_item'] as Record<string, unknown>
      : undefined
    if (rec['type'] === 2 || imageItem !== undefined) {
      const media = imageItem?.['media'] !== null && typeof imageItem?.['media'] === 'object'
        ? imageItem['media'] as Record<string, unknown>
        : undefined
      const encryptQueryParam = typeof media?.['encrypt_query_param'] === 'string'
        ? media['encrypt_query_param'].trim()
        : ''
      if (encryptQueryParam === '') continue
      const rawHexKey = typeof imageItem?.['aeskey'] === 'string' ? imageItem['aeskey'].trim() : ''
      const rawB64Key = typeof media?.['aes_key'] === 'string' ? media['aes_key'].trim() : ''
      const aesKey = rawHexKey !== '' ? rawHexKey : (rawB64Key !== '' ? rawB64Key : undefined)
      out.push({ kind: 'image', encryptQueryParam, ...(aesKey !== undefined ? { aesKey } : {}) })
    } else if (rec['type'] === 4 || fileItem !== undefined) {
      const media = fileItem?.['media'] !== null && typeof fileItem?.['media'] === 'object'
        ? fileItem['media'] as Record<string, unknown>
        : undefined
      const encryptQueryParam = typeof media?.['encrypt_query_param'] === 'string'
        ? media['encrypt_query_param'].trim()
        : ''
      if (encryptQueryParam === '') continue
      const rawHexKey = typeof fileItem?.['aeskey'] === 'string' ? fileItem['aeskey'].trim() : ''
      const rawB64Key = typeof media?.['aes_key'] === 'string' ? media['aes_key'].trim() : ''
      const aesKey = rawHexKey !== '' ? rawHexKey : (rawB64Key !== '' ? rawB64Key : undefined)
      const rawName = fileItem?.['file_name'] ?? fileItem?.['name']
      const fileName = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : undefined
      out.push({ kind: 'file', encryptQueryParam, ...(aesKey !== undefined ? { aesKey } : {}), ...(fileName !== undefined ? { fileName } : {}) })
    }
  }
  return out
}

export function extractWeixinInboundImages(msg: Record<string, unknown>): WeixinInboundImageSpec[] {
  return extractWeixinInboundMedia(msg)
    .filter((item) => item.kind === 'image')
    .map((item) => ({ encryptQueryParam: item.encryptQueryParam, ...(item.aesKey !== undefined ? { aesKey: item.aesKey } : {}) }))
}

function decodeWeixinAes128Key(rawKey: string): Buffer | undefined {
  if (/^[0-9a-f]{32}$/iu.test(rawKey)) {
    return Buffer.from(rawKey, 'hex')
  }
  const decoded = Buffer.from(rawKey, 'base64')
  if (decoded.byteLength === 16) return decoded
  const ascii = decoded.toString('utf8').trim()
  if (/^[0-9a-f]{32}$/iu.test(ascii)) {
    return Buffer.from(ascii, 'hex')
  }
  return undefined
}

export async function downloadWeixinInboundMedia(params: {
  readonly items: readonly WeixinInboundMediaSpec[]
  readonly apiBase: string
  readonly cdnBase: string
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  const out: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const list = params.items.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < list.length; i += 1) {
    if (params.signal?.aborted === true) throw new Error('request_aborted')
    const spec = list[i]
    if (spec === undefined) continue
    const isFile = spec.kind === 'file'
    const ref = isFile ? `weixin_file_${String(i + 1)}` : `weixin_img_${String(i + 1)}`
    const remaining = MAX_INBOUND_TOTAL_BYTES - totalBytes
    if (remaining <= 0) {
      out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: 'total_attachments_too_large' })
      continue
    }
    const maxBytes = Math.min(isFile ? MAX_INBOUND_FILE_BYTES : MAX_INBOUND_IMAGE_BYTES, remaining) + 64
    try {
      const url = `${params.cdnBase}/download?encrypted_query_param=${encodeURIComponent(spec.encryptQueryParam)}`
      if (!isSafeWeixinCdnUrl(url, params.apiBase, params.cdnBase)) {
        out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: 'unsafe_cdn_url' })
        continue
      }
      const res = await adapterHttpRequestBuffer(url, {
        method: 'GET',
        timeoutMs: 20_000,
        maxBytes,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      })
      if (!res.ok) {
        out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: `weixin_cdn_http_${String(res.status)}` })
        continue
      }
      let bytes = res.body
      if (spec.aesKey !== undefined) {
        const key = decodeWeixinAes128Key(spec.aesKey)
        if (key === undefined) {
          out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: 'weixin_decrypt_failed' })
          continue
        }
        try {
          const decipher = createDecipheriv('aes-128-ecb', key, null)
          bytes = Buffer.concat([decipher.update(bytes), decipher.final()])
        } catch (_decryptErr) {
          out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: 'weixin_decrypt_failed' })
          continue
        }
      }
      if (totalBytes + bytes.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        out.push({ kind: spec.kind, ref, ...(spec.fileName ? { name: spec.fileName } : {}), downloadError: 'total_attachments_too_large' })
        continue
      }
      const declaredName = spec.fileName ?? extractFilenameFromContentDisposition(res.headers['content-disposition'])
      const declaredMime = readHeaderString(res.headers, 'content-type')
      const att = isFile
        ? toInboundFileAttachment(ref, bytes, i, declaredName, declaredMime)
        : toInboundImageAttachment(ref, bytes, i, declaredName)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      out.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, params.signal)) throw err
      out.push({
        kind: spec.kind,
        ref,
        ...(spec.fileName ? { name: spec.fileName } : {}),
        downloadError: classifyMediaDownloadError(err, isFile),
      })
    }
  }
  if (params.signal?.aborted === true) throw new Error('request_aborted')
  return out
}

export async function downloadWeixinInboundImages(params: {
  readonly images: readonly WeixinInboundImageSpec[]
  readonly apiBase: string
  readonly cdnBase: string
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  return downloadWeixinInboundMedia({
    items: params.images.map((spec) => ({ kind: 'image' as const, encryptQueryParam: spec.encryptQueryParam, ...(spec.aesKey !== undefined ? { aesKey: spec.aesKey } : {}) })),
    apiBase: params.apiBase,
    cdnBase: params.cdnBase,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  })
}
