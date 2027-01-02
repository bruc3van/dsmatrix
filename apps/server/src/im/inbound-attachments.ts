/**
 * Persistence and validation helpers for inbound IM image and document attachments
 * stored in `run_input_attachments` and backed by the content-addressed artifact pool.
 * @module @dsmatrix/server/im/inbound-attachments
 */

import {
  buildSafeInboundFileName,
  buildSafeInboundImageName,
  MAX_INBOUND_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_FILE_BYTES,
  MAX_INBOUND_IMAGE_BYTES,
  MAX_INBOUND_TOTAL_BYTES,
  sniffInboundFileMime,
  sniffInboundImageMime,
  type CanonicalInboundAttachment,
} from '@dsmatrix/im-adapters'
import type { ImProvider, RunnerInputAttachment } from '@dsmatrix/protocol'
import { putArtifactBlobFromBuffer } from '../artifacts.ts'
import { newId } from '../crypto.ts'
import type { Db } from '../db.ts'

const MAX_WIRE_BASE64_CHARS = 15 * 1024 * 1024

export interface StoredInboundAttachment {
  readonly fileName: string
  readonly mimeType: string
  readonly sha256: string
  readonly sizeBytes: number
}

export interface FailedInboundAttachment {
  readonly ref: string
  readonly error: string
}

export interface RunInputAttachmentRow {
  id: string
  tenant_id: string
  run_id: string | null
  queue_item_id: string | null
  file_name: string
  mime_type: string
  sha256: string
  size_bytes: number
  sort_order?: number
  created_at: number
}

function truncatePreservingExt(rawName: string, maxLen = 128): string {
  const trimmed = rawName.trim()
  if (trimmed.length <= maxLen) return trimmed
  const dot = trimmed.lastIndexOf('.')
  if (dot > 0 && dot < trimmed.length - 1 && trimmed.length - dot <= 16) {
    const ext = trimmed.slice(dot)
    return `${trimmed.slice(0, Math.max(1, maxLen - ext.length))}${ext}`
  }
  return trimmed.slice(0, maxLen)
}

export function parseWireInboundAttachments(raw: unknown): CanonicalInboundAttachment[] {
  if (!Array.isArray(raw)) return []
  const out: CanonicalInboundAttachment[] = []
  for (const item of raw) {
    if (out.length >= MAX_INBOUND_ATTACHMENTS_PER_MESSAGE) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const kind = rec['kind'] === 'file' ? 'file' : rec['kind'] === 'image' ? 'image' : undefined
    const ref = typeof rec['ref'] === 'string' ? rec['ref'].trim().slice(0, 256) : ''
    if (kind === undefined || ref === '') continue
    const name = typeof rec['name'] === 'string' && rec['name'].trim() !== '' ? truncatePreservingExt(rec['name'], 128) : undefined
    const mimeType = typeof rec['mimeType'] === 'string' && rec['mimeType'].trim() !== '' ? rec['mimeType'].trim().slice(0, 100) : undefined
    const sizeBytes = typeof rec['sizeBytes'] === 'number' && Number.isFinite(rec['sizeBytes']) && rec['sizeBytes'] >= 0
      ? Math.floor(rec['sizeBytes'])
      : undefined
    const rawBase64 = rec['dataBase64']
    const base64TooLarge = typeof rawBase64 === 'string' && rawBase64.length > MAX_WIRE_BASE64_CHARS
    const dataBase64 = typeof rawBase64 === 'string' && rawBase64.length > 0 && !base64TooLarge
      ? rawBase64
      : undefined
    const rawError = typeof rec['downloadError'] === 'string' && rec['downloadError'].trim() !== ''
      ? rec['downloadError'].trim().slice(0, 160)
      : undefined
    const downloadError = rawError ?? (base64TooLarge ? (kind === 'file' ? 'file_too_large' : 'image_too_large') : undefined)
    out.push({
      kind,
      ref,
      ...(name !== undefined ? { name } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(dataBase64 !== undefined ? { dataBase64 } : {}),
      ...(downloadError !== undefined ? { downloadError } : {}),
    })
  }
  return out
}

export async function ingestInboundAttachments(
  db: Db,
  tenantId: string,
  artifactsDir: string,
  attachments: readonly CanonicalInboundAttachment[] | undefined,
): Promise<{ stored: StoredInboundAttachment[]; failed: FailedInboundAttachment[] }> {
  const stored: StoredInboundAttachment[] = []
  const failed: FailedInboundAttachment[] = []
  if (attachments === undefined || attachments.length === 0) return { stored, failed }

  let totalBytes = 0
  const list = attachments.slice(0, MAX_INBOUND_ATTACHMENTS_PER_MESSAGE)
  for (let i = 0; i < list.length; i += 1) {
    const att = list[i]
    if (att === undefined) continue
    if (att.downloadError !== undefined && att.downloadError !== '') {
      failed.push({ ref: att.ref, error: att.downloadError })
      continue
    }
    const isFile = att.kind === 'file'
    if (att.dataBase64 === undefined || att.dataBase64 === '') {
      failed.push({ ref: att.ref, error: isFile ? 'missing_file_data' : 'missing_image_data' })
      continue
    }
    if (att.dataBase64.length > MAX_WIRE_BASE64_CHARS) {
      failed.push({ ref: att.ref, error: isFile ? 'file_too_large' : 'image_too_large' })
      continue
    }
    const buf = Buffer.from(att.dataBase64, 'base64')
    if (buf.byteLength === 0) {
      failed.push({ ref: att.ref, error: isFile ? 'file_empty' : 'image_empty' })
      continue
    }
    const maxSingle = isFile ? MAX_INBOUND_FILE_BYTES : MAX_INBOUND_IMAGE_BYTES
    if (buf.byteLength > maxSingle) {
      failed.push({ ref: att.ref, error: isFile ? 'file_too_large' : 'image_too_large' })
      continue
    }
    if (totalBytes + buf.byteLength > MAX_INBOUND_TOTAL_BYTES) {
      failed.push({ ref: att.ref, error: 'total_attachments_too_large' })
      continue
    }
    let mimeType: string
    let fileName: string
    if (isFile) {
      const sniffed = sniffInboundFileMime(buf, att.name, att.mimeType)
      if (sniffed === undefined) {
        failed.push({ ref: att.ref, error: 'unsupported_file_format' })
        continue
      }
      mimeType = sniffed.mimeType
      fileName = sniffed.kind === 'image'
        ? buildSafeInboundImageName(att.ref, sniffed.mimeType, i, att.name)
        : buildSafeInboundFileName(att.ref, sniffed.ext, i, att.name)
    } else {
      const imgMime = sniffInboundImageMime(buf)
      if (imgMime === undefined) {
        failed.push({ ref: att.ref, error: 'unsupported_image_format' })
        continue
      }
      mimeType = imgMime
      fileName = buildSafeInboundImageName(att.ref, imgMime, i, att.name)
    }
    const blob = await putArtifactBlobFromBuffer(db, tenantId, artifactsDir, buf)
    totalBytes += blob.sizeBytes
    stored.push({
      fileName,
      mimeType,
      sha256: blob.sha256,
      sizeBytes: blob.sizeBytes,
    })
  }
  return { stored, failed }
}

export const ingestInboundImageAttachments = ingestInboundAttachments

export async function attachInputAttachmentsToRun(
  db: Db,
  tenantId: string,
  runId: string,
  items: readonly StoredInboundAttachment[],
  now = Date.now(),
): Promise<void> {
  if (items.length === 0) return
  const existingMax = await db.get<{ max_order: number | null }>(
    'SELECT MAX(sort_order) AS max_order FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2',
    [tenantId, runId],
  )
  const baseOrder = existingMax?.max_order !== null && existingMax?.max_order !== undefined
    ? Number(existingMax.max_order) + 1
    : 0
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item === undefined) continue
    await db.run(
      `INSERT INTO run_input_attachments (
         id, tenant_id, run_id, queue_item_id, file_name, mime_type, sha256, size_bytes, sort_order, created_at
       ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9)`,
      [newId('ria'), tenantId, runId, item.fileName, item.mimeType, item.sha256, item.sizeBytes, baseOrder + i, now],
    )
  }
}

export async function attachInputAttachmentsToQueueItem(
  db: Db,
  tenantId: string,
  queueItemId: string,
  items: readonly StoredInboundAttachment[],
  now = Date.now(),
): Promise<void> {
  if (items.length === 0) return
  const existingMax = await db.get<{ max_order: number | null }>(
    'SELECT MAX(sort_order) AS max_order FROM run_input_attachments WHERE tenant_id = $1 AND queue_item_id = $2',
    [tenantId, queueItemId],
  )
  const baseOrder = existingMax?.max_order !== null && existingMax?.max_order !== undefined
    ? Number(existingMax.max_order) + 1
    : 0
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item === undefined) continue
    await db.run(
      `INSERT INTO run_input_attachments (
         id, tenant_id, run_id, queue_item_id, file_name, mime_type, sha256, size_bytes, sort_order, created_at
       ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9)`,
      [newId('ria'), tenantId, queueItemId, item.fileName, item.mimeType, item.sha256, item.sizeBytes, baseOrder + i, now],
    )
  }
}

export async function bindQueuedInputAttachmentsToRun(
  db: Db,
  tenantId: string,
  queueItemId: string,
  runId: string,
): Promise<number> {
  return db.run(
    `UPDATE run_input_attachments
     SET run_id = $1, queue_item_id = NULL
     WHERE tenant_id = $2 AND queue_item_id = $3 AND run_id IS NULL`,
    [runId, tenantId, queueItemId],
  )
}

export async function copyRunInputAttachments(
  db: Db,
  tenantId: string,
  fromRunId: string,
  toRunId: string,
  now = Date.now(),
): Promise<number> {
  const rows = await db.all<RunInputAttachmentRow>(
    'SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2 ORDER BY sort_order ASC, created_at ASC, id ASC',
    [tenantId, fromRunId],
  )
  if (rows.length === 0) return 0
  const existingMax = await db.get<{ max_order: number | null }>(
    'SELECT MAX(sort_order) AS max_order FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2',
    [tenantId, toRunId],
  )
  const baseOrder = existingMax?.max_order !== null && existingMax?.max_order !== undefined
    ? Number(existingMax.max_order) + 1
    : 0
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row === undefined) continue
    await db.run(
      `INSERT INTO run_input_attachments (
         id, tenant_id, run_id, queue_item_id, file_name, mime_type, sha256, size_bytes, sort_order, created_at
       ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9)`,
      [newId('ria'), tenantId, toRunId, row.file_name, row.mime_type, row.sha256, Number(row.size_bytes), baseOrder + i, now],
    )
  }
  return rows.length
}

export async function listRunInputAttachments(
  db: Db,
  tenantId: string,
  runId: string,
): Promise<RunnerInputAttachment[]> {
  const rows = await db.all<RunInputAttachmentRow>(
    'SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2 ORDER BY sort_order ASC, created_at ASC, id ASC',
    [tenantId, runId],
  )
  return rows.map((row) => ({
    id: row.id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
  }))
}

export async function getRunInputAttachment(
  db: Db,
  tenantId: string,
  runId: string,
  attachmentId: string,
): Promise<RunInputAttachmentRow | undefined> {
  return db.get<RunInputAttachmentRow>(
    'SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2 AND id = $3',
    [tenantId, runId, attachmentId],
  )
}

export function buildDefaultImagePrompt(count: number): string {
  return `用户发送了 ${String(count)} 张图片，请结合图片内容理解用户意图并回复。`
}

export function buildDefaultAttachmentPrompt(stored: readonly StoredInboundAttachment[]): string {
  const imageCount = stored.filter((item) => item.mimeType.startsWith('image/')).length
  const fileCount = stored.length - imageCount
  if (fileCount === 0) return buildDefaultImagePrompt(imageCount)
  if (imageCount === 0) {
    return `用户发送了 ${String(fileCount)} 个文件附件，请阅读文件内容并结合理解用户意图后回复。`
  }
  return `用户发送了 ${String(imageCount)} 张图片和 ${String(fileCount)} 个文件附件，请结合内容理解用户意图并回复。`
}

export function formatInboundAttachmentFailureNotice(
  provider: ImProvider,
  failed: readonly FailedInboundAttachment[],
): string {
  const hasFeishuScope = provider === 'feishu' && failed.some((f) => f.error === 'missing_scope:im:message:readonly')
  if (hasFeishuScope) {
    return '飞书机器人缺少消息资源读取权限（im:message:readonly），无法下载您发送的附件。请联系管理员在管理控制台「IM 机器人」点击「连接诊断」并补充授权后发布新版本。'
  }
  if (failed.some((f) => f.error === 'image_too_large' || f.error === 'file_too_large' || f.error === 'total_attachments_too_large')) {
    return '附件体积超过限制（单个最大 10 MB，单条消息合计最大 16 MB），请压缩或拆分后重新发送。'
  }
  if (failed.some((f) => f.error === 'file_empty' || f.error === 'image_empty')) {
    return '附件为空文件，请检查后重新发送。'
  }
  if (failed.some((f) => f.error === 'wecom_decrypt_failed' || f.error === 'weixin_decrypt_failed')) {
    return '附件解密失败，请检查机器人密钥配置或稍后重试。'
  }
  if (failed.some((f) => f.error === 'unsupported_file_format')) {
    return '暂不支持该文件格式（当前支持图片 PNG/JPEG/WebP/GIF，文档 PDF/DOCX/XLSX/PPTX/TXT/MD/CSV/TSV/JSON/YAML/XML），请转换格式后重试。'
  }
  if (failed.some((f) => f.error === 'unsupported_image_format')) {
    return '暂不支持该图片格式（当前支持 PNG、JPEG、WebP、GIF），请转换格式后重试。'
  }
  const safeCodeRe = /^(?:feishu_resource_[A-Za-z0-9_]+|dingtalk_(?:download_url|file_http|image_http)_\d+|wecom_(?:file_http|image_http)_\d+|weixin_cdn_http_\d+|unsafe_cdn_url|media_download_failed|missing_(?:file|image)_data)$/u
  const detail = failed.map((f) => f.error).filter((code) => safeCodeRe.test(code)).slice(0, 2).join('、')
  return detail !== '' ? `附件下载失败（${detail}），请稍后重试。` : '附件下载失败，请稍后重试。'
}

export async function prepareAuthorizedInboundAttachments(params: {
  readonly db: Db
  readonly tenantId: string
  readonly artifactsDir: string
  readonly provider: ImProvider
  readonly text: string
  readonly attachments: readonly CanonicalInboundAttachment[] | undefined
}): Promise<
  | { readonly abort: false; readonly stored: StoredInboundAttachment[]; readonly failed: FailedInboundAttachment[]; readonly effectiveText: string }
  | { readonly abort: true; readonly reason: string; readonly notice: string }
> {
  const baseText = params.text.trim()
  if (params.attachments === undefined || params.attachments.length === 0) {
    return { abort: false, stored: [], failed: [], effectiveText: baseText }
  }
  const { stored, failed } = await ingestInboundAttachments(
    params.db,
    params.tenantId,
    params.artifactsDir,
    params.attachments,
  )
  if (stored.length === 0 && failed.length > 0 && baseText === '') {
    return {
      abort: true,
      reason: 'inbound_attachment_download_failed',
      notice: formatInboundAttachmentFailureNotice(params.provider, failed),
    }
  }
  let effectiveText = baseText !== '' ? baseText : (stored.length > 0 ? buildDefaultAttachmentPrompt(stored) : '')
  if (failed.length > 0) {
    effectiveText = `${effectiveText}\n\n[提示：有 ${String(failed.length)} 个附件未能成功下载：${failed.map((f) => f.error).join('、')}]`
  }
  return { abort: false, stored, failed, effectiveText }
}
