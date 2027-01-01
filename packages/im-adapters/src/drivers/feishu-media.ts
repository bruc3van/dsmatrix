/**
 * Feishu / Lark inbound message content extraction (text, image, post, file) and
 * authenticated message resource download with token-refresh retry.
 * @module @dsmatrix/im-adapters/drivers/feishu-media
 */

import {
  extractFilenameFromContentDisposition,
  MAX_INBOUND_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_FILE_BYTES,
  MAX_INBOUND_IMAGE_BYTES,
  MAX_INBOUND_TOTAL_BYTES,
  toInboundFileAttachment,
  toInboundImageAttachment,
} from '../inbound-media.ts'
import { adapterHttpRequestBuffer } from '../transport.ts'
import type { CanonicalInboundAttachment } from '../types.ts'
import { classifyMediaDownloadError, isMediaDownloadAborted } from './inbound-driver-media.ts'

export interface ExtractedFeishuFileRef {
  readonly fileKey: string
  readonly fileName?: string
}

export interface ExtractedFeishuContent {
  readonly text: string
  readonly imageKeys: string[]
  readonly files: ExtractedFeishuFileRef[]
}

export function tryParseFeishuObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch (_badJson) {
    // Malformed upstream JSON payload treated as empty object.
    return {}
  }
}

function pushUniqueImageKey(out: string[], raw: unknown): void {
  if (typeof raw !== 'string') return
  const key = raw.trim()
  if (key === '' || out.includes(key) || out.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) return
  out.push(key)
}

function pickPostLocaleObject(obj: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(obj['content'])) return obj
  const zh = obj['zh_cn']
  if (zh !== null && typeof zh === 'object' && !Array.isArray(zh) && Array.isArray((zh as Record<string, unknown>)['content'])) {
    return zh as Record<string, unknown>
  }
  for (const val of Object.values(obj)) {
    if (val !== null && typeof val === 'object' && !Array.isArray(val) && Array.isArray((val as Record<string, unknown>)['content'])) {
      return val as Record<string, unknown>
    }
  }
  return obj
}

export function extractFeishuMessageContent(msgType: string, rawContent: string): ExtractedFeishuContent {
  const obj = tryParseFeishuObject(rawContent)
  if (msgType === 'text') {
    return { text: typeof obj['text'] === 'string' ? obj['text'] : '', imageKeys: [], files: [] }
  }
  if (msgType === 'image') {
    const imageKeys: string[] = []
    pushUniqueImageKey(imageKeys, obj['image_key'])
    return { text: '', imageKeys, files: [] }
  }
  if (msgType === 'file') {
    const fileKey = typeof obj['file_key'] === 'string' ? obj['file_key'].trim() : ''
    const fileName = typeof obj['file_name'] === 'string' && obj['file_name'].trim() !== '' ? obj['file_name'].trim() : undefined
    return {
      text: '',
      imageKeys: [],
      files: fileKey !== '' ? [{ fileKey, ...(fileName !== undefined ? { fileName } : {}) }] : [],
    }
  }
  if (msgType === 'post') {
    const post = pickPostLocaleObject(obj)
    const lines: string[] = []
    const imageKeys: string[] = []
    if (typeof post['title'] === 'string' && post['title'].trim() !== '') {
      lines.push(post['title'].trim())
    }
    const contentRows = Array.isArray(post['content']) ? post['content'] : []
    for (const row of contentRows) {
      if (!Array.isArray(row)) continue
      const rowChunks: string[] = []
      for (const el of row) {
        if (el === null || typeof el !== 'object') continue
        const rec = el as Record<string, unknown>
        if (rec['tag'] === 'img') {
          pushUniqueImageKey(imageKeys, rec['image_key'])
        } else if (typeof rec['text'] === 'string') {
          rowChunks.push(rec['text'])
        }
      }
      const line = rowChunks.join('').trim()
      if (line !== '') lines.push(line)
    }
    return { text: lines.join('\n'), imageKeys, files: [] }
  }
  return { text: '', imageKeys: [], files: [] }
}

function readHeaderLower(headers: Record<string, string | string[] | undefined>, name: string): string {
  const val = headers[name.toLowerCase()]
  if (typeof val === 'string') return val.toLowerCase()
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0].toLowerCase()
  return ''
}

function isFeishuJsonErrorBody(body: Buffer): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (_nonJsonBody) {
    // Non-JSON payload is not a Feishu API error envelope.
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const code = (parsed as Record<string, unknown>)['code']
  return typeof code === 'number' && Number.isFinite(code) && code !== 0
}

function parseFeishuResourceError(status: number, body: Buffer): { code: number; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch (_nonJsonBody) {
    // Non-JSON error body falls back to HTTP status code.
  }
  const code = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? Number((parsed as Record<string, unknown>)['code'] ?? 0)
    : 0
  if (code === 99991672 || status === 403) {
    return { code, error: 'missing_scope:im:message:readonly' }
  }
  if (code === 234043) {
    return { code, error: 'feishu_resource_forbidden' }
  }
  return { code, error: `feishu_resource_${String(code !== 0 ? code : status)}` }
}

export async function downloadFeishuInboundMedia(params: {
  readonly apiBase: string
  readonly messageId: string
  readonly items: readonly { readonly kind: 'image' | 'file'; readonly ref: string; readonly name?: string }[]
  readonly getToken: (forceRefresh?: boolean, reqSignal?: AbortSignal) => Promise<string>
  readonly isTokenExpiredCode: (code: number) => boolean
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  const results: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const list = params.items.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < list.length; i += 1) {
    if (params.signal?.aborted === true) throw new Error('request_aborted')
    const item = list[i]
    if (item === undefined || item.ref === '') continue
    const isFile = item.kind === 'file'
    const resourceType = isFile ? 'file' : 'image'
    const remaining = MAX_INBOUND_TOTAL_BYTES - totalBytes
    if (remaining <= 0) {
      results.push({ kind: item.kind, ref: item.ref, ...(item.name ? { name: item.name } : {}), downloadError: 'total_attachments_too_large' })
      continue
    }
    const maxBytes = Math.min(isFile ? MAX_INBOUND_FILE_BYTES : MAX_INBOUND_IMAGE_BYTES, remaining)
    try {
      const fetchOnce = async (forceRefresh: boolean) => {
        const token = await params.getToken(forceRefresh, params.signal)
        return adapterHttpRequestBuffer(
          `${params.apiBase}/open-apis/im/v1/messages/${encodeURIComponent(params.messageId)}/resources/${encodeURIComponent(item.ref)}?type=${resourceType}`,
          {
            method: 'GET',
            headers: { authorization: `Bearer ${token}` },
            timeoutMs: 20_000,
            maxBytes,
            ...(params.signal !== undefined ? { signal: params.signal } : {}),
          },
        )
      }
      let res = await fetchOnce(false)
      let ct = readHeaderLower(res.headers, 'content-type')
      let hasCd = readHeaderLower(res.headers, 'content-disposition').trim() !== ''
      if (res.status === 401) {
        res = await fetchOnce(true)
        ct = readHeaderLower(res.headers, 'content-type')
        hasCd = readHeaderLower(res.headers, 'content-disposition').trim() !== ''
      } else if (ct.includes('application/json') && (!res.ok || !isFile || !hasCd)) {
        const errInfo = parseFeishuResourceError(res.status, res.body)
        if (errInfo.code !== 0 && params.isTokenExpiredCode(errInfo.code)) {
          res = await fetchOnce(true)
          ct = readHeaderLower(res.headers, 'content-type')
          hasCd = readHeaderLower(res.headers, 'content-disposition').trim() !== ''
        }
      }
      const declaredName = item.name ?? extractFilenameFromContentDisposition(res.headers['content-disposition'])
      const isJsonResponse = ct.includes('application/json')
      const isJsonError = isJsonResponse && (!isFile || (!hasCd && (isFeishuJsonErrorBody(res.body) || declaredName?.toLowerCase().endsWith('.json') !== true)))
      if (!res.ok || isJsonError) {
        const errInfo = parseFeishuResourceError(res.status, res.body)
        results.push({ kind: item.kind, ref: item.ref, ...(declaredName ? { name: declaredName } : {}), downloadError: errInfo.error })
        continue
      }
      if (totalBytes + res.body.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        results.push({ kind: item.kind, ref: item.ref, ...(declaredName ? { name: declaredName } : {}), downloadError: 'total_attachments_too_large' })
        continue
      }
      const att = isFile
        ? toInboundFileAttachment(item.ref, res.body, i, declaredName, ct)
        : toInboundImageAttachment(item.ref, res.body, i, declaredName)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      results.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, params.signal)) throw err
      results.push({
        kind: item.kind,
        ref: item.ref,
        ...(item.name ? { name: item.name } : {}),
        downloadError: classifyMediaDownloadError(err, isFile),
      })
    }
  }
  if (params.signal?.aborted === true) throw new Error('request_aborted')
  return results
}

export async function downloadFeishuInboundImages(params: {
  readonly apiBase: string
  readonly messageId: string
  readonly imageKeys: readonly string[]
  readonly getToken: (forceRefresh?: boolean, reqSignal?: AbortSignal) => Promise<string>
  readonly isTokenExpiredCode: (code: number) => boolean
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  return downloadFeishuInboundMedia({
    apiBase: params.apiBase,
    messageId: params.messageId,
    items: params.imageKeys.map((ref) => ({ kind: 'image' as const, ref })),
    getToken: params.getToken,
    isTokenExpiredCode: params.isTokenExpiredCode,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  })
}
