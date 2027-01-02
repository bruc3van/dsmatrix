/**
 * Materialization, SHA-256 verification, and prompt/image projection helpers
 * for run input attachments (e.g., inbound IM images and documents).
 * @module @dsmatrix/runner/input-attachments
 */

import { createHash, createPrivateKey, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  API,
  createDeviceProof,
  DEVICE_ID_HEADER,
  DEVICE_PROOF_HEADER,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  RUNNER_ID_HEADER,
  RUNNER_LEASE_HEADER,
  RUNNER_PROOF_HEADER,
  type RunnerInputAttachment,
} from '@dsmatrix/protocol'

export const MAX_RUN_INPUT_ATTACHMENT_BYTES = 10 * 1024 * 1024
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const SUPPORTED_HOST_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
const MAX_KEPT_ATTACHMENT_RUN_DIRS = 20
const MAX_ATTACHMENT_RUN_DIR_AGE_MS = 7 * 24 * 60 * 60 * 1000

export type SupportedHostImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface MaterializedInputAttachment {
  readonly id: string
  readonly fileName: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly relPath: string
  readonly absPath: string
}

export interface HostInputImageRef {
  readonly fileName: string
  readonly mimeType: SupportedHostImageMime
  readonly filePath: string
}

function defaultExtForMime(mimeType?: string): string {
  const base = (mimeType?.split(';')[0] ?? '').trim().toLowerCase()
  switch (base) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    case 'application/pdf': return 'pdf'
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': return 'docx'
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return 'xlsx'
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation': return 'pptx'
    case 'text/markdown': return 'md'
    case 'text/csv': return 'csv'
    case 'text/tab-separated-values': return 'tsv'
    case 'application/json': return 'json'
    case 'application/yaml': return 'yaml'
    case 'application/xml': return 'xml'
    case 'text/plain': return 'txt'
    default: return 'bin'
  }
}

function sanitizeFileName(raw: string, index: number, mimeType?: string): string {
  const leaf = basename(raw.replaceAll('\\', '/')).trim()
  const dot = leaf.lastIndexOf('.')
  const rawStem = dot > 0 ? leaf.slice(0, dot) : leaf
  const rawExt = dot > 0 && dot < leaf.length - 1 ? leaf.slice(dot + 1).toLowerCase() : ''
  const safeExt = /^[a-z0-9]{1,10}$/u.test(rawExt) ? rawExt : defaultExtForMime(mimeType)
  const cleanedStem = rawStem
    .replace(/[^A-Za-z0-9._-]/gu, '_')
    .replace(/\.{2,}/gu, '.')
    .replace(/^[._-]+/gu, '')
    .replace(/[._-]+$/gu, '')
    .slice(0, 64)
    .replace(/[._-]+$/gu, '')
  if (cleanedStem !== '' && !WINDOWS_RESERVED_NAME_RE.test(cleanedStem)) {
    return `${cleanedStem}.${safeExt}`
  }
  const prefix = (mimeType ?? '').toLowerCase().startsWith('image/') ? 'im-image' : 'im-attachment'
  return `${prefix}-${String(index + 1)}.${safeExt}`
}

function sanitizePromptMime(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) out += raw[i]
  }
  return out.trim().slice(0, 120) || 'application/octet-stream'
}

function unlinkSymlinkSafe(entryPath: string): void {
  try {
    unlinkSync(entryPath)
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR' || code === 'ERR_FS_EISDIR')) {
      rmdirSync(entryPath)
      return
    }
    throw err
  }
}

function removeDirSymlinkSafe(dirPath: string): void {
  const st = lstatSync(dirPath)
  if (st.isSymbolicLink()) {
    unlinkSymlinkSafe(dirPath)
    return
  }
  if (!st.isDirectory()) {
    unlinkSync(dirPath)
    return
  }
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const childPath = resolve(dirPath, entry.name)
    if (!isPathInsideRoot(childPath, dirPath)) continue
    const childSt = lstatSync(childPath)
    if (childSt.isSymbolicLink()) {
      unlinkSymlinkSafe(childPath)
    } else if (childSt.isDirectory()) {
      removeDirSymlinkSafe(childPath)
    } else {
      unlinkSync(childPath)
    }
  }
  rmdirSync(dirPath)
}

function pruneStaleInputAttachmentDirs(attachmentsRoot: string, currentRunId: string): void {
  let entries
  try {
    entries = readdirSync(attachmentsRoot, { withFileTypes: true })
  } catch (_readDirErr) {
    // Best-effort pruning must not fail attachment materialization.
    return
  }
  const now = Date.now()
  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = []
  for (const entry of entries) {
    if (entry.name === currentRunId || entry.isSymbolicLink() || !entry.isDirectory()) continue
    const fullPath = resolve(attachmentsRoot, entry.name)
    if (!isPathInsideRoot(fullPath, attachmentsRoot)) continue
    let st
    try {
      st = lstatSync(fullPath)
    } catch (_statErr) {
      // Skip directories removed concurrently.
      continue
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue
    candidates.push({ name: entry.name, fullPath, mtimeMs: st.mtimeMs })
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i]
    if (item === undefined) continue
    if (i >= MAX_KEPT_ATTACHMENT_RUN_DIRS || now - item.mtimeMs > MAX_ATTACHMENT_RUN_DIR_AGE_MS) {
      try {
        removeDirSymlinkSafe(item.fullPath)
      } catch (_rmErr) {
        // Ignore busy files while pruning old attachment directories.
      }
    }
  }
}

function isPathInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function assertSafeDirOrMissing(dirPath: string, errorCode: string): boolean {
  try {
    const st = lstatSync(dirPath)
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(errorCode)
    return true
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as { code?: unknown }).code === 'ENOENT') {
      return false
    }
    throw err
  }
}

function assertSafeFileOrMissing(filePath: string, errorCode: string): void {
  try {
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(errorCode)
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as { code?: unknown }).code === 'ENOENT') {
      return
    }
    throw err
  }
}

export async function materializeRunInputAttachments(params: {
  readonly runId: string
  readonly workDir: string
  readonly attachments: readonly RunnerInputAttachment[] | undefined
  readonly download: (attachmentId: string, expectedSha256: string, signal?: AbortSignal) => Promise<Buffer>
  readonly signal?: AbortSignal
}): Promise<MaterializedInputAttachment[]> {
  if (params.attachments === undefined || params.attachments.length === 0) return []
  if (!SAFE_RUN_ID_RE.test(params.runId)) {
    throw new Error(`unsafe_run_id_for_attachments:${params.runId}`)
  }
  const workRoot = resolve(params.workDir)
  if (!existsSync(workRoot)) {
    mkdirSync(workRoot, { recursive: true, mode: 0o700 })
  }
  const realWorkRoot = realpathSync(workRoot)
  const attachmentsRoot = resolve(realWorkRoot, '.im-attachments')
  if (!isPathInsideRoot(attachmentsRoot, realWorkRoot)) {
    throw new Error('attachment_dir_outside_workspace')
  }
  if (!assertSafeDirOrMissing(attachmentsRoot, 'input_attachment_symlink_rejected')) {
    mkdirSync(attachmentsRoot, { mode: 0o700 })
  }
  const realAttachmentsRoot = realpathSync(attachmentsRoot)
  if (!isPathInsideRoot(realAttachmentsRoot, realWorkRoot)) {
    throw new Error('attachment_dir_outside_workspace')
  }
  pruneStaleInputAttachmentDirs(realAttachmentsRoot, params.runId)
  const targetDir = resolve(realAttachmentsRoot, params.runId)
  if (!isPathInsideRoot(targetDir, realWorkRoot)) {
    throw new Error('attachment_dir_outside_workspace')
  }
  if (!assertSafeDirOrMissing(targetDir, 'input_attachment_symlink_rejected')) {
    mkdirSync(targetDir, { mode: 0o700 })
  }
  const realTargetDir = realpathSync(targetDir)
  if (!isPathInsideRoot(realTargetDir, realWorkRoot)) {
    throw new Error('attachment_dir_outside_workspace')
  }

  const out: MaterializedInputAttachment[] = []
  for (let i = 0; i < params.attachments.length; i += 1) {
    const att = params.attachments[i]
    if (att === undefined) continue
    const expectedSha = att.sha256.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/u.test(expectedSha)) {
      throw new Error(`invalid_input_attachment_sha256:${att.id}`)
    }
    const bytes = await params.download(att.id, expectedSha, params.signal)
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_RUN_INPUT_ATTACHMENT_BYTES) {
      throw new Error(`input_attachment_size_out_of_range:${att.id}`)
    }
    const actualSha = createHash('sha256').update(bytes).digest('hex')
    if (actualSha !== expectedSha) {
      throw new Error(`input_attachment_sha256_mismatch:${att.id}`)
    }
    const safeName = sanitizeFileName(att.fileName, i, att.mimeType)
    const destName = `${String(i + 1)}-${safeName}`
    const absPath = resolve(realTargetDir, destName)
    if (!isPathInsideRoot(absPath, realTargetDir)) {
      throw new Error('input_attachment_path_escape')
    }
    assertSafeFileOrMissing(absPath, 'input_attachment_symlink_rejected')
    const tmpPath = resolve(realTargetDir, `.tmp-${randomBytes(6).toString('hex')}`)
    try {
      writeFileSync(tmpPath, bytes, { flag: 'wx', mode: 0o600 })
      assertSafeFileOrMissing(absPath, 'input_attachment_symlink_rejected')
      renameSync(tmpPath, absPath)
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true })
      } catch (_cleanupErr) {
        // Best-effort cleanup of temp attachment file.
      }
      throw err
    }
    const realFilePath = realpathSync(absPath)
    if (!isPathInsideRoot(realFilePath, realTargetDir)) {
      throw new Error('input_attachment_path_escape')
    }
    const relPath = relative(realWorkRoot, realFilePath).replaceAll('\\', '/')
    if (relPath === '' || relPath === '..' || relPath.startsWith('../')) {
      throw new Error('input_attachment_path_escape')
    }
    out.push({
      id: att.id,
      fileName: safeName,
      mimeType: att.mimeType,
      sizeBytes: bytes.byteLength,
      relPath,
      absPath: realFilePath,
    })
  }
  return out
}

export function appendInputAttachmentsToPrompt(
  prompt: string,
  items: readonly MaterializedInputAttachment[],
): string {
  if (items.length === 0) return prompt
  const images = items.filter((item) => SUPPORTED_HOST_IMAGE_MIMES.has((item.mimeType.split(';')[0] ?? '').trim().toLowerCase()))
  const files = items.filter((item) => !SUPPORTED_HOST_IMAGE_MIMES.has((item.mimeType.split(';')[0] ?? '').trim().toLowerCase()))
  const lines = [prompt]
  if (images.length > 0) {
    lines.push(
      '',
      '[用户通过 IM 发送了以下图片附件，已保存到工作区]',
      ...images.map((item) => `- ${item.relPath} (${sanitizePromptMime(item.mimeType)}, ${String(item.sizeBytes)} bytes)`),
      '请优先查看图片内容；如需读取工作区文件请调用 read_image 工具。若当前模型不支持视觉输入，请明确告知用户并附上上述相对路径。',
    )
  }
  if (files.length > 0) {
    lines.push(
      '',
      '[用户通过 IM 发送了以下文件附件，已保存到工作区]',
      ...files.map((item) => `- ${item.relPath} (${sanitizePromptMime(item.mimeType)}, ${String(item.sizeBytes)} bytes)`),
      '请优先使用文件读取或办公文档解析工具查阅上述文件后再回复。',
    )
  }
  return lines.join('\n')
}

export function toHostInputImages(
  items: readonly MaterializedInputAttachment[],
): HostInputImageRef[] {
  const out: HostInputImageRef[] = []
  for (const item of items) {
    const baseMime = (item.mimeType.split(';')[0] ?? '').trim().toLowerCase()
    if (!SUPPORTED_HOST_IMAGE_MIMES.has(baseMime)) continue
    out.push({
      fileName: item.fileName,
      mimeType: baseMime as SupportedHostImageMime,
      filePath: item.absPath,
    })
  }
  return out
}

export async function prepareDeviceRunInputMedia(params: {
  readonly run: { readonly runId: string; readonly leaseToken: string; readonly prompt: string; readonly inputAttachments?: readonly RunnerInputAttachment[] }
  readonly workDir: string
  readonly downloadInputAttachment?: (runId: string, leaseToken: string, attachmentId: string, expectedSha256: string, signal?: AbortSignal) => Promise<Buffer>
  readonly signal?: AbortSignal
}): Promise<{ readonly prompt: string; readonly inputImages: HostInputImageRef[] }> {
  if (params.run.inputAttachments === undefined || params.run.inputAttachments.length === 0 || params.downloadInputAttachment === undefined) {
    return { prompt: params.run.prompt, inputImages: [] }
  }
  const download = params.downloadInputAttachment
  const items = await materializeRunInputAttachments({
    runId: params.run.runId,
    workDir: params.workDir,
    attachments: params.run.inputAttachments,
    download: (attId, sha, sig) => download(params.run.runId, params.run.leaseToken, attId, sha, sig),
    signal: params.signal,
  })
  return {
    prompt: appendInputAttachmentsToPrompt(params.run.prompt, items),
    inputImages: toHostInputImages(items),
  }
}

async function readBoundedResponseBuffer(res: Response, maxBytes: number, sizeErrorCode: string): Promise<Buffer> {
  const rawContentLen = res.headers.get('content-length')
  if (rawContentLen !== null && rawContentLen.trim() !== '') {
    const declaredLen = Number(rawContentLen)
    if (Number.isFinite(declaredLen) && (declaredLen <= 0 || declaredLen > maxBytes)) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(sizeErrorCode)
    }
  }
  if (res.body === null) {
    throw new Error(sizeErrorCode)
  }
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(sizeErrorCode)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) throw new Error(sizeErrorCode)
  return Buffer.concat(chunks, total)
}

export async function downloadDeviceRunInputAttachmentHttp(params: {
  readonly serverUrl: string
  readonly deviceId: string
  readonly privateKey: import('node:crypto').KeyObject
  readonly runId: string
  readonly leaseToken: string
  readonly attachmentId: string
  readonly expectedSha256: string
  readonly getAccessToken: () => Promise<string>
  readonly resetAccessTokenIfMatches: (used: string) => void
  readonly fetchImpl: typeof fetch
  readonly signal?: AbortSignal
}): Promise<Buffer> {
  const path = `${API.deviceRuns}/${encodeURIComponent(params.runId)}/input-attachments/${encodeURIComponent(params.attachmentId)}`
  const timeoutSignal = AbortSignal.timeout(30_000)
  const reqSignal = params.signal !== undefined ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal
  const runOnce = (token: string): Promise<Response> => {
    const proof = createDeviceProof(params.privateKey, 'GET', path, Date.now(), '')
    return params.fetchImpl(params.serverUrl + path, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        [DEVICE_ID_HEADER]: params.deviceId,
        [DEVICE_PROOF_HEADER]: proof,
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        [RUNNER_LEASE_HEADER]: params.leaseToken,
      },
      signal: reqSignal,
    })
  }
  let token = await params.getAccessToken()
  let res = await runOnce(token)
  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined)
    params.resetAccessTokenIfMatches(token)
    token = await params.getAccessToken()
    res = await runOnce(token)
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`Input attachment download failed (${String(res.status)})`)
  }
  const buf = await readBoundedResponseBuffer(res, MAX_RUN_INPUT_ATTACHMENT_BYTES, 'input_attachment_size_out_of_range')
  if (createHash('sha256').update(buf).digest('hex') !== params.expectedSha256.trim().toLowerCase()) throw new Error('input_attachment_sha256_mismatch')
  return buf
}

export async function downloadRunnerRunInputAttachment(params: {
  readonly serverUrl: string
  readonly runnerId: string
  readonly privateKeyPem: string
  readonly runId: string
  readonly leaseToken: string
  readonly attachmentId: string
  readonly expectedSha256: string
  readonly fetchImpl: typeof fetch
  readonly signal?: AbortSignal
}): Promise<Buffer> {
  const path = `${API.runnerRuns}/${encodeURIComponent(params.runId)}/input-attachments/${encodeURIComponent(params.attachmentId)}`
  const privateKey = createPrivateKey(params.privateKeyPem)
  const proof = createDeviceProof(privateKey, 'GET', path, Date.now(), '')
  const timeoutSignal = AbortSignal.timeout(30_000)
  const reqSignal = params.signal !== undefined ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal
  const res = await params.fetchImpl(params.serverUrl.replace(/\/+$/u, '') + path, {
    method: 'GET',
    headers: {
      [RUNNER_ID_HEADER]: params.runnerId,
      [RUNNER_PROOF_HEADER]: proof,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      [RUNNER_LEASE_HEADER]: params.leaseToken,
    },
    signal: reqSignal,
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`runner_input_attachment_download_failed:${String(res.status)}`)
  }
  const buf = await readBoundedResponseBuffer(res, MAX_RUN_INPUT_ATTACHMENT_BYTES, 'runner_input_attachment_size_out_of_range')
  const actualSha = createHash('sha256').update(buf).digest('hex')
  if (actualSha !== params.expectedSha256.trim().toLowerCase()) {
    throw new Error('runner_input_attachment_sha256_mismatch')
  }
  return buf
}
