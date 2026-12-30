/**
 * Persistence and validation helpers for inbound IM image attachments
 * stored in `run_input_attachments` and backed by the content-addressed artifact pool.
 * @module @dsmatrix/server/im/inbound-attachments
 */

import {
  buildSafeInboundImageName,
  MAX_INBOUND_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_IMAGE_BYTES,
  MAX_INBOUND_TOTAL_BYTES,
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
  created_at: number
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
    const name = typeof rec['name'] === 'string' && rec['name'].trim() !== '' ? rec['name'].trim().slice(0, 128) : undefined
    const mimeType = typeof rec['mimeType'] === 'string' && rec['mimeType'].trim() !== '' ? rec['mimeType'].trim().slice(0, 100) : undefined
    const sizeBytes = typeof rec['sizeBytes'] === 'number' && Number.isFinite(rec['sizeBytes']) && rec['sizeBytes'] >= 0
      ? Math.floor(rec['sizeBytes'])
      : undefined
    const dataBase64 = typeof rec['dataBase64'] === 'string' && rec['dataBase64'].length > 0 && rec['dataBase64'].length <= MAX_WIRE_BASE64_CHARS
      ? rec['dataBase64']
      : undefined
    const downloadError = typeof rec['downloadError'] === 'string' && rec['downloadError'].trim() !== ''
      ? rec['downloadError'].trim().slice(0, 160)
      : undefined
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

export async function ingestInboundImageAttachments(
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
    if (att.kind !== 'image' || att.dataBase64 === undefined || att.dataBase64 === '') {
      failed.push({ ref: att.ref, error: 'missing_image_data' })
      continue
    }
    const buf = Buffer.from(att.dataBase64, 'base64')
    if (buf.byteLength === 0) {
      failed.push({ ref: att.ref, error: 'image_empty' })
      continue
    }
    if (buf.byteLength > MAX_INBOUND_IMAGE_BYTES) {
      failed.push({ ref: att.ref, error: 'image_too_large' })
      continue
    }
    if (totalBytes + buf.byteLength > MAX_INBOUND_TOTAL_BYTES) {
      failed.push({ ref: att.ref, error: 'total_attachments_too_large' })
      continue
    }
    const mimeType = sniffInboundImageMime(buf)
    if (mimeType === undefined) {
      failed.push({ ref: att.ref, error: 'unsupported_image_format' })
      continue
    }
    const fileName = buildSafeInboundImageName(att.ref, mimeType, i, att.name)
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

export async function attachInputAttachmentsToRun(
  db: Db,
  tenantId: string,
  runId: string,
  items: readonly StoredInboundAttachment[],
  now = Date.now(),
): Promise<void> {
  for (const item of items) {
    await db.run(
      `INSERT INTO run_input_attachments (
         id, tenant_id, run_id, queue_item_id, file_name, mime_type, sha256, size_bytes, created_at
       ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8)`,
      [newId('ria'), tenantId, runId, item.fileName, item.mimeType, item.sha256, item.sizeBytes, now],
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
  for (const item of items) {
    await db.run(
      `INSERT INTO run_input_attachments (
         id, tenant_id, run_id, queue_item_id, file_name, mime_type, sha256, size_bytes, created_at
       ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8)`,
      [newId('ria'), tenantId, queueItemId, item.fileName, item.mimeType, item.sha256, item.sizeBytes, now],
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
    'SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2 ORDER BY created_at ASC, id ASC',
    [tenantId, fromRunId],
  )
  for (const row of rows) {
    await db.run(
      `INSERT INTO run_input_attachments (
         id, tenant_id, run_id, queue_item_id, file_name, mime_type, sha256, size_bytes, created_at
       ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8)`,
      [newId('ria'), tenantId, toRunId, row.file_name, row.mime_type, row.sha256, Number(row.size_bytes), now],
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
    'SELECT * FROM run_input_attachments WHERE tenant_id = $1 AND run_id = $2 ORDER BY created_at ASC, id ASC',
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

export function formatInboundAttachmentFailureNotice(
  provider: ImProvider,
  failed: readonly FailedInboundAttachment[],
): string {
  const hasFeishuScope = provider === 'feishu' && failed.some((f) => f.error === 'missing_scope:im:message:readonly')
  if (hasFeishuScope) {
    return '飞书机器人缺少消息资源读取权限（im:message:readonly），无法下载您发送的图片。请联系管理员在管理控制台「IM 机器人」点击「连接诊断」并补充授权后发布新版本。'
  }
  if (failed.some((f) => f.error === 'image_too_large' || f.error === 'total_attachments_too_large')) {
    return '图片体积超过限制（单张最大 10 MB，单条消息合计最大 16 MB），请压缩后重新发送。'
  }
  if (failed.some((f) => f.error === 'unsupported_image_format')) {
    return '暂不支持该图片格式（当前支持 PNG、JPEG、WebP、GIF），请转换格式后重试。'
  }
  const detail = failed.map((f) => f.error).filter(Boolean).slice(0, 2).join('、')
  return detail !== '' ? `图片下载失败（${detail}），请稍后重试。` : '图片下载失败，请稍后重试。'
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
  const { stored, failed } = await ingestInboundImageAttachments(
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
  let effectiveText = baseText !== '' ? baseText : (stored.length > 0 ? buildDefaultImagePrompt(stored.length) : '')
  if (failed.length > 0) {
    effectiveText = `${effectiveText}\n\n[提示：有 ${String(failed.length)} 张图片未能成功下载：${failed.map((f) => f.error).join('、')}]`
  }
  return { abort: false, stored, failed, effectiveText }
}
