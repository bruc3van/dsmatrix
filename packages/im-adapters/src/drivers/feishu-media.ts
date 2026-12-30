/**
 * Feishu / Lark inbound message content extraction (text, image, post) and
 * authenticated message resource download with token-refresh retry.
 * @module @dsmatrix/im-adapters/drivers/feishu-media
 */

import {
  MAX_INBOUND_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_IMAGE_BYTES,
  MAX_INBOUND_TOTAL_BYTES,
  toInboundImageAttachment,
} from '../inbound-media.ts'
import { adapterHttpRequestBuffer } from '../transport.ts'
import type { CanonicalInboundAttachment } from '../types.ts'
import { isMediaDownloadAborted } from './inbound-driver-media.ts'

export interface ExtractedFeishuContent {
  readonly text: string
  readonly imageKeys: string[]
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
    return { text: typeof obj['text'] === 'string' ? obj['text'] : '', imageKeys: [] }
  }
  if (msgType === 'image') {
    const imageKeys: string[] = []
    pushUniqueImageKey(imageKeys, obj['image_key'])
    return { text: '', imageKeys }
  }
  if (msgType === 'post') {
    const post = pickPostLocaleObject(obj)
    const chunks: string[] = []
    const imageKeys: string[] = []
    if (typeof post['title'] === 'string' && post['title'].trim() !== '') {
      chunks.push(post['title'].trim())
    }
    const contentRows = Array.isArray(post['content']) ? post['content'] : []
    for (const row of contentRows) {
      if (!Array.isArray(row)) continue
      for (const el of row) {
        if (el === null || typeof el !== 'object') continue
        const rec = el as Record<string, unknown>
        if (rec['tag'] === 'img') {
          pushUniqueImageKey(imageKeys, rec['image_key'])
        } else if (typeof rec['text'] === 'string') {
          chunks.push(rec['text'])
        }
      }
    }
    return { text: chunks.join(' '), imageKeys }
  }
  return { text: '', imageKeys: [] }
}

function readHeaderLower(headers: Record<string, string | string[] | undefined>, name: string): string {
  const val = headers[name.toLowerCase()]
  if (typeof val === 'string') return val.toLowerCase()
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0].toLowerCase()
  return ''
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

export async function downloadFeishuInboundImages(params: {
  readonly apiBase: string
  readonly messageId: string
  readonly imageKeys: readonly string[]
  readonly getToken: (forceRefresh?: boolean, reqSignal?: AbortSignal) => Promise<string>
  readonly isTokenExpiredCode: (code: number) => boolean
  readonly signal?: AbortSignal
}): Promise<CanonicalInboundAttachment[]> {
  const results: CanonicalInboundAttachment[] = []
  let totalBytes = 0
  const keys = params.imageKeys.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < keys.length; i += 1) {
    if (params.signal?.aborted === true) throw new Error('request_aborted')
    const key = keys[i] ?? ''
    if (key === '') continue
    try {
      const fetchOnce = async (forceRefresh: boolean) => {
        const token = await params.getToken(forceRefresh, params.signal)
        return adapterHttpRequestBuffer(
          `${params.apiBase}/open-apis/im/v1/messages/${encodeURIComponent(params.messageId)}/resources/${encodeURIComponent(key)}?type=image`,
          {
            method: 'GET',
            headers: { authorization: `Bearer ${token}` },
            timeoutMs: 20_000,
            maxBytes: MAX_INBOUND_IMAGE_BYTES,
            ...(params.signal !== undefined ? { signal: params.signal } : {}),
          },
        )
      }
      let res = await fetchOnce(false)
      let ct = readHeaderLower(res.headers, 'content-type')
      if (res.status === 401) {
        res = await fetchOnce(true)
        ct = readHeaderLower(res.headers, 'content-type')
      } else if (ct.includes('application/json')) {
        const errInfo = parseFeishuResourceError(res.status, res.body)
        if (params.isTokenExpiredCode(errInfo.code)) {
          res = await fetchOnce(true)
          ct = readHeaderLower(res.headers, 'content-type')
        }
      }
      if (!res.ok || ct.includes('application/json')) {
        const errInfo = parseFeishuResourceError(res.status, res.body)
        results.push({ kind: 'image', ref: key, downloadError: errInfo.error })
        continue
      }
      if (totalBytes + res.body.byteLength > MAX_INBOUND_TOTAL_BYTES) {
        results.push({ kind: 'image', ref: key, downloadError: 'total_attachments_too_large' })
        continue
      }
      const att = toInboundImageAttachment(key, res.body, i)
      if (att.sizeBytes !== undefined) totalBytes += att.sizeBytes
      results.push(att)
    } catch (err) {
      if (isMediaDownloadAborted(err, params.signal)) throw err
      const msg = err instanceof Error ? err.message : String(err)
      results.push({
        kind: 'image',
        ref: key,
        downloadError: msg.includes('response_too_large') ? 'image_too_large' : msg.slice(0, 80),
      })
    }
  }
  if (params.signal?.aborted === true) throw new Error('request_aborted')
  return results
}
