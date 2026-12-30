import { isSafeDirectOpenExtension } from '../../shared/types.ts'
import { formatRemoteError, formatSize, formatText } from '../format.ts'
import { normalizeRelPath } from '../selection.ts'
import type { TranslateFn } from '../types.ts'

function isDroppedFile(item: unknown): item is File {
  if (typeof File !== 'undefined' && item instanceof File) return true
  return typeof item === 'object'
    && item !== null
    && 'name' in item && typeof item.name === 'string'
    && 'size' in item && typeof item.size === 'number'
    && 'slice' in item && typeof item.slice === 'function'
}

function isArrayLike(value: unknown): value is ArrayLike<unknown> {
  return typeof value === 'object'
    && value !== null
    && 'length' in value
    && typeof value.length === 'number'
    && value.length >= 0
}

export function extractDroppedFiles(dataTransfer: { readonly files?: unknown } | null | undefined): File[] {
  const files = dataTransfer?.files
  if (typeof FileList !== 'undefined' && files instanceof FileList) return Array.from(files)
  if (Array.isArray(files)) return files.filter(isDroppedFile)
  if (isArrayLike(files)) return Array.from(files).filter(isDroppedFile)
  return []
}

export const CHUNK_BYTES = 1024 * 1024
export const BASE64_SLICE = 8192
export const SEARCH_DEBOUNCE_MS = 150
export const NOOP_UNSUB = () => {}
export const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function remoteErrorMessage(error: { code?: string; message?: string }, fallback: string, t: TranslateFn): string {
  return formatRemoteError(error, fallback, t)
}

export function uint8ToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += BASE64_SLICE) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + BASE64_SLICE))
    parts.push(String.fromCharCode.apply(null, Array.from(slice)))
  }
  return btoa(parts.join(''))
}

export function normalizePrefixKey(input: string): string {
  return normalizeRelPath(input).replace(/^\/+|\/+$/g, '').toLowerCase()
}

export function precheckUploadFileSize(
  file: Pick<File, 'size'>,
  maxFileBytes: number | undefined,
  t: TranslateFn,
): string | undefined {
  if (maxFileBytes !== undefined && maxFileBytes > 0 && file.size > maxFileBytes) {
    return formatText(t, 'err.fileTooLargeWithLimit', { limit: formatSize(maxFileBytes) })
  }
  return undefined
}

export function shouldDirectOpenKnowledgeFile(absPath: string, name: string, safeDirectOpen?: boolean): boolean {
  if (safeDirectOpen === false) return false
  const baseName = absPath.split(/[\\/]/).at(-1) ?? ''
  return baseName !== '' && isSafeDirectOpenExtension(baseName) && isSafeDirectOpenExtension(name)
}

export interface BrowserUploadRemote {
  beginUpload(spaceId: string, relPath: string, title?: string, note?: string, totalBytes?: number, signal?: AbortSignal): Promise<{ ok: true; value: { uploadId: string } } | { ok: false; error: { code?: string; message?: string } }>
  appendUploadChunk(uploadId: string, chunkBase64: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { code?: string; message?: string } }>
  abortUpload(uploadId: string, signal?: AbortSignal): Promise<unknown>
  finishUpload(uploadId: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean; id: string } } | { ok: false; error: { code?: string; message?: string } }>
}

export async function uploadSingleBrowserFile(params: {
  remote: BrowserUploadRemote
  spaceId: string
  relPath: string
  file: File
  maxFileBytes?: number
  filePrefixLabel: string
  t: TranslateFn
  onActiveUploadId: (id: string | null) => void
  onProgress: (label: string) => void
  isAborted?: () => boolean
  signal?: AbortSignal
}): Promise<{ ok: true } | { ok: false; reason: string; aborted?: boolean }> {
  const { remote, spaceId, relPath, file, maxFileBytes, filePrefixLabel, t, onActiveUploadId, onProgress, isAborted, signal } = params
  const sizeErr = precheckUploadFileSize(file, maxFileBytes, t)
  if (sizeErr !== undefined) return { ok: false, reason: sizeErr }
  const abortedNow = (): boolean => isAborted?.() === true || signal?.aborted === true
  let uploadId: string | null = null
  const abortAndClear = async (): Promise<{ ok: false; reason: string; aborted: true }> => {
    if (uploadId !== null) {
      const id = uploadId
      uploadId = null
      onActiveUploadId(null)
      await remote.abortUpload(id)
    }
    return { ok: false, reason: t('err.aborted'), aborted: true }
  }
  try {
    if (abortedNow()) return { ok: false, reason: t('err.aborted'), aborted: true }
    const started = await remote.beginUpload(spaceId, relPath, file.name, undefined, file.size, signal)
    if (!started.ok) {
      if (abortedNow()) return { ok: false, reason: t('err.aborted'), aborted: true }
      return { ok: false, reason: remoteErrorMessage(started.error, t('browse.saveFail'), t) }
    }
    uploadId = started.value.uploadId
    onActiveUploadId(uploadId)
    for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
      if (abortedNow()) return await abortAndClear()
      const end = Math.min(file.size, offset + CHUNK_BYTES)
      const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer())
      if (abortedNow()) return await abortAndClear()
      const appended = await remote.appendUploadChunk(uploadId, uint8ToBase64(chunk), signal)
      if (!appended.ok) {
        if (abortedNow()) return await abortAndClear()
        await remote.abortUpload(uploadId)
        uploadId = null
        onActiveUploadId(null)
        return { ok: false, reason: remoteErrorMessage(appended.error, t('browse.saveFail'), t) }
      }
      onProgress(`${filePrefixLabel}${Math.round((end / Math.max(1, file.size)) * 100)}%`)
    }
    if (abortedNow()) return await abortAndClear()
    const finished = await remote.finishUpload(uploadId, signal)
    uploadId = null
    onActiveUploadId(null)
    if (!finished.ok) {
      if (abortedNow()) return { ok: false, reason: t('err.aborted'), aborted: true }
      return { ok: false, reason: remoteErrorMessage(finished.error, t('browse.saveFail'), t) }
    }
    return { ok: true }
  } catch (error) {
    if (abortedNow()) return await abortAndClear()
    if (uploadId !== null) {
      await remote.abortUpload(uploadId)
      onActiveUploadId(null)
    }
    return { ok: false, reason: formatRemoteError(error instanceof Error ? { message: error.message } : { message: String(error) }, t('browse.saveFail'), t) }
  }
}
