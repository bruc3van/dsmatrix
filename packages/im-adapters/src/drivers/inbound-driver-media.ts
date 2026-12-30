/**
 * Inbound image extraction, decryption, and download helpers shared by the
 * DingTalk Stream, WeCom AI Bot, and personal WeChat iLink drivers.
 * @module @dsmatrix/im-adapters/drivers/inbound-driver-media
 */

import { createDecipheriv } from 'node:crypto'
import { assertSafeImEndpointUrl, isSafeWeixinCdnUrl } from '../endpoint-guard.ts'
import {
  MAX_INBOUND_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_IMAGE_BYTES,
  MAX_INBOUND_TOTAL_BYTES,
  sniffInboundImageMime,
  toInboundImageAttachment,
} from '../inbound-media.ts'
import { adapterHttpRequestBuffer, type AdapterHttpResponse } from '../transport.ts'
import type { CanonicalInboundAttachment } from '../types.ts'

export interface WeComInboundImageSpec {
  readonly url: string
  readonly aesKey?: string
}

export interface WeixinInboundImageSpec {
  readonly encryptQueryParam: string
  readonly aesKey?: string
}

export function isMediaDownloadAborted(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.message === 'request_aborted') return true
    if ('code' in err && (err as { code?: unknown }).code === 'ABORT_ERR') return true
  }
  return false
}

function stripPkcs7Padding(buf: Buffer, blockSize: number): Buffer {
  if (buf.byteLength === 0 || buf.byteLength % blockSize !== 0) return buf
  const pad = buf[buf.byteLength - 1] ?? 0
  if (pad < 1 || pad > blockSize || pad > buf.byteLength) return buf
  let bad = 0
  for (let i = buf.byteLength - pad; i < buf.byteLength; i += 1) {
    bad |= (buf[i] ?? 0) ^ pad
  }
  return bad === 0 ? buf.subarray(0, buf.byteLength - pad) : buf
}

export function extractDingTalkContent(dataObj: Record<string, unknown>): { text: string; downloadCodes: string[] } {
  const msgtype = typeof dataObj['msgtype'] === 'string' ? dataObj['msgtype'] : ''
  const textObj = dataObj['text'] !== null && typeof dataObj['text'] === 'object' ? dataObj['text'] as Record<string, unknown> : {}
  const contentObj = dataObj['content'] !== null && typeof dataObj['content'] === 'object' && !Array.isArray(dataObj['content'])
    ? dataObj['content'] as Record<string, unknown>
    : {}
  const textParts: string[] = []
  const downloadCodes: string[] = []
  const addCode = (raw: unknown): void => {
    if (typeof raw !== 'string') return
    const code = raw.trim()
    if (code === '' || downloadCodes.includes(code) || downloadCodes.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) return
    downloadCodes.push(code)
  }
  if (typeof textObj['content'] === 'string' && textObj['content'].trim() !== '') {
    textParts.push(textObj['content'].trim())
  }
  if (msgtype === 'picture') {
    addCode(contentObj['downloadCode'])
  } else if (msgtype === 'richText' && Array.isArray(contentObj['richText'])) {
    for (const item of contentObj['richText']) {
      if (item === null || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (typeof rec['text'] === 'string' && rec['text'].trim() !== '') {
        textParts.push(rec['text'].trim())
      }
      addCode(rec['downloadCode'])
    }
  }
  return { text: textParts.join(' ').trim(), downloadCodes }
}

export async function downloadDingTalkInboundImages(params: {
  readonly downloadCodes: readonly string[]
  readonly robotCode: string
  readonly callApi: (method: string, path: string, body: Record<string, unknown>, timeoutMs?: number, extraSignal?: AbortSignal) => Promise<AdapterHttpResponse>
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  const out: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const codes = params.downloadCodes.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < codes.length; i += 1) {
    if (params.signal?.aborted === true) throw new Error('request_aborted')
    const code = codes[i] ?? ''
    if (code === '') continue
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
        out.push({ kind: 'image', ref: code, downloadError: `dingtalk_download_url_${String(apiRes.status)}` })
        continue
      }
      const safeUrl = assertSafeImEndpointUrl(rawUrl, { allowedProtocols: ['https:'] }).href
      const fileRes = await adapterHttpRequestBuffer(safeUrl, {
        method: 'GET',
        timeoutMs: 20_000,
        maxBytes: MAX_INBOUND_IMAGE_BYTES,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      })
      if (!fileRes.ok) {
        out.push({ kind: 'image', ref: code, downloadError: `dingtalk_image_http_${String(fileRes.status)}` })
        continue
      }
      if (totalBytes + fileRes.body.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        out.push({ kind: 'image', ref: code, downloadError: 'total_attachments_too_large' })
        continue
      }
      const att = toInboundImageAttachment(code, fileRes.body, i)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      out.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, params.signal)) throw err
      const msg = err instanceof Error ? err.message : String(err)
      out.push({ kind: 'image', ref: code, downloadError: msg.includes('response_too_large') ? 'image_too_large' : msg.slice(0, 80) })
    }
  }
  if (params.signal?.aborted === true) throw new Error('request_aborted')
  return out
}

export function extractWeComContent(body: Record<string, unknown>): { text: string; images: WeComInboundImageSpec[] } {
  const msgtype = typeof body['msgtype'] === 'string' ? body['msgtype'] : ''
  const textParts: string[] = []
  const images: WeComInboundImageSpec[] = []
  const addImage = (raw: unknown): void => {
    if (raw === null || typeof raw !== 'object' || images.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) return
    const img = raw as Record<string, unknown>
    const url = typeof img['url'] === 'string' ? img['url'].trim() : ''
    if (url === '') return
    const aesKey = typeof img['aeskey'] === 'string' && img['aeskey'].trim() !== '' ? img['aeskey'].trim() : undefined
    images.push({ url, ...(aesKey !== undefined ? { aesKey } : {}) })
  }
  const textObj = body['text'] !== null && typeof body['text'] === 'object' ? body['text'] as Record<string, unknown> : {}
  if (typeof textObj['content'] === 'string' && textObj['content'].trim() !== '') {
    textParts.push(textObj['content'].trim())
  }
  if (msgtype === 'image') {
    addImage(body['image'])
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
        addImage(rec['image'])
      }
    }
  }
  return { text: textParts.join(' ').trim(), images }
}

function decryptWeComImage(buf: Buffer, rawAesKey: string): Buffer {
  const padded = rawAesKey.length % 4 === 0 ? rawAesKey : rawAesKey + '='.repeat(4 - (rawAesKey.length % 4))
  const key = Buffer.from(padded, 'base64')
  if (key.byteLength !== 32) return buf
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([decipher.update(buf), decipher.final()])
  return stripPkcs7Padding(plain, 32)
}

export async function downloadWeComInboundImages(
  images: readonly WeComInboundImageSpec[],
  signal?: AbortSignal,
): Promise<CanonicalInboundAttachment[]> {
  const out: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const list = images.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < list.length; i += 1) {
    if (signal?.aborted === true) throw new Error('request_aborted')
    const spec = list[i]
    if (spec === undefined) continue
    const ref = `wecom_img_${String(i + 1)}`
    try {
      const safeUrl = assertSafeImEndpointUrl(spec.url, { allowedProtocols: ['https:'] }).href
      const res = await adapterHttpRequestBuffer(safeUrl, {
        method: 'GET',
        timeoutMs: 20_000,
        maxBytes: MAX_INBOUND_IMAGE_BYTES + 64,
        ...(signal !== undefined ? { signal } : {}),
      })
      if (!res.ok) {
        out.push({ kind: 'image', ref, downloadError: `wecom_image_http_${String(res.status)}` })
        continue
      }
      let bytes = res.body
      if (spec.aesKey !== undefined && sniffInboundImageMime(bytes) === undefined) {
        bytes = decryptWeComImage(bytes, spec.aesKey)
      }
      if (totalBytes + bytes.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        out.push({ kind: 'image', ref, downloadError: 'total_attachments_too_large' })
        continue
      }
      const att = toInboundImageAttachment(ref, bytes, i)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      out.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, signal)) throw err
      const msg = err instanceof Error ? err.message : String(err)
      out.push({ kind: 'image', ref, downloadError: msg.includes('response_too_large') ? 'image_too_large' : msg.slice(0, 80) })
    }
  }
  if (signal?.aborted === true) throw new Error('request_aborted')
  return out
}

export function extractWeixinInboundImages(msg: Record<string, unknown>): WeixinInboundImageSpec[] {
  const items = msg['item_list']
  if (!Array.isArray(items)) return []
  const out: WeixinInboundImageSpec[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object' || out.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) continue
    const rec = item as Record<string, unknown>
    const imageItem = rec['image_item'] !== null && typeof rec['image_item'] === 'object'
      ? rec['image_item'] as Record<string, unknown>
      : undefined
    if (rec['type'] !== 2 && imageItem === undefined) continue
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
    out.push({ encryptQueryParam, ...(aesKey !== undefined ? { aesKey } : {}) })
  }
  return out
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

export async function downloadWeixinInboundImages(params: {
  readonly images: readonly WeixinInboundImageSpec[]
  readonly apiBase: string
  readonly cdnBase: string
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  const out: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const list = params.images.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < list.length; i += 1) {
    if (params.signal?.aborted === true) throw new Error('request_aborted')
    const spec = list[i]
    if (spec === undefined) continue
    const ref = `weixin_img_${String(i + 1)}`
    try {
      const url = `${params.cdnBase}/download?encrypted_query_param=${encodeURIComponent(spec.encryptQueryParam)}`
      if (!isSafeWeixinCdnUrl(url, params.apiBase, params.cdnBase)) {
        out.push({ kind: 'image', ref, downloadError: 'unsafe_cdn_url' })
        continue
      }
      const res = await adapterHttpRequestBuffer(url, {
        method: 'GET',
        timeoutMs: 20_000,
        maxBytes: MAX_INBOUND_IMAGE_BYTES + 64,
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      })
      if (!res.ok) {
        out.push({ kind: 'image', ref, downloadError: `weixin_cdn_http_${String(res.status)}` })
        continue
      }
      let bytes = res.body
      if (spec.aesKey !== undefined) {
        const key = decodeWeixinAes128Key(spec.aesKey)
        if (key !== undefined) {
          const decipher = createDecipheriv('aes-128-ecb', key, null)
          bytes = Buffer.concat([decipher.update(bytes), decipher.final()])
        }
      }
      if (totalBytes + bytes.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        out.push({ kind: 'image', ref, downloadError: 'total_attachments_too_large' })
        continue
      }
      const att = toInboundImageAttachment(ref, bytes, i)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      out.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, params.signal)) throw err
      const msg = err instanceof Error ? err.message : String(err)
      out.push({ kind: 'image', ref, downloadError: msg.includes('response_too_large') ? 'image_too_large' : msg.slice(0, 80) })
    }
  }
  if (params.signal?.aborted === true) throw new Error('request_aborted')
  return out
}
