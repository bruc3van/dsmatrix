import { api, apiBinary, isAbortError, isApiError } from '../api.ts'

export const CONSOLE_CHUNKED_THRESHOLD_BYTES = 8 * 1024 * 1024
export const CONSOLE_UPLOAD_PART_BYTES = 8 * 1024 * 1024
export const CONSOLE_CAS_HASH_MAX_BYTES = 64 * 1024 * 1024

const PART_UPLOAD_TIMEOUT_MS = 120_000
const PART_RETRY_DELAYS_MS = [500, 1500]

interface ChunkedInitSessionResponse {
  instant: false
  uploadId: string
  partSizeBytes: number
  totalParts: number
  expiresAt: number
  uploadedParts: number[]
}

interface ChunkedInitInstantResponse {
  instant: true
  document?: unknown
}

type ChunkedInitResponse = ChunkedInitSessionResponse | ChunkedInitInstantResponse

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const hex: string[] = []
  for (let i = 0; i < bytes.length; i += 1) {
    hex.push((bytes[i] ?? 0).toString(16).padStart(2, '0'))
  }
  return hex.join('')
}

async function computeSha256Hex(blob: Blob): Promise<string | undefined> {
  if (typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.subtle?.digest !== 'function') {
    return undefined
  }
  try {
    const buf = await blob.arrayBuffer()
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buf)
    return toHex(digest)
  } catch {
    return undefined
  }
}

function isRetryablePartError(error: unknown): boolean {
  if (isAbortError(error)) return false
  if (isApiError(error)) {
    if (error.status >= 400 && error.status < 500) return false
    return true
  }
  return true
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    throw new DOMException('Aborted', 'AbortError')
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function uploadConsoleKnowledgeFile(params: {
  spaceId: string
  relPath: string
  file: File
  batchCommit?: boolean
  signal?: AbortSignal
  onProgress?: (loaded: number, total: number) => void
}): Promise<void> {
  const { spaceId, relPath, file, signal, onProgress } = params
  const batchCommit = params.batchCommit === true
  const isAborted = (): boolean => signal?.aborted === true

  if (isAborted()) {
    throw new DOMException('Aborted', 'AbortError')
  }

  if (file.size <= CONSOLE_CHUNKED_THRESHOLD_BYTES) {
    const qs = batchCommit ? '' : '?batchCommit=0'
    await apiBinary(
      'POST',
      '/admin/api/kb/spaces/' + encodeURIComponent(spaceId) + '/documents' + qs,
      file,
      'application/octet-stream',
      {
        'X-KB-Rel-Path': encodeURIComponent(relPath),
        'X-KB-Title': encodeURIComponent(file.name),
      },
      { ...(signal !== undefined ? { signal } : {}) },
    )
    onProgress?.(file.size, file.size)
    return
  }

  const expectedSha256 = file.size <= CONSOLE_CAS_HASH_MAX_BYTES
    ? await computeSha256Hex(file)
    : undefined
  if (isAborted()) {
    throw new DOMException('Aborted', 'AbortError')
  }

  const initRes = await api<ChunkedInitResponse>('POST', '/admin/api/kb/uploads', {
    spaceId,
    relPath,
    title: file.name,
    totalBytes: file.size,
    partSizeBytes: CONSOLE_UPLOAD_PART_BYTES,
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    batchCommit,
  }, { ...(signal !== undefined ? { signal } : {}) })

  if (initRes.instant === true) {
    onProgress?.(file.size, file.size)
    return
  }

  const { uploadId, partSizeBytes, totalParts } = initRes
  const doneSet = new Set(initRes.uploadedParts ?? [])
  let uploadedBytes = 0
  for (const idx of doneSet) {
    const start = idx * partSizeBytes
    const end = Math.min(file.size, start + partSizeBytes)
    if (end > start) uploadedBytes += end - start
  }
  onProgress?.(uploadedBytes, file.size)

  try {
    for (let partIndex = 0; partIndex < totalParts; partIndex += 1) {
      if (doneSet.has(partIndex)) continue
      if (isAborted()) {
        throw new DOMException('Aborted', 'AbortError')
      }
      const start = partIndex * partSizeBytes
      const end = Math.min(file.size, start + partSizeBytes)
      const slice = file.slice(start, end)
      const partSha256 = await computeSha256Hex(slice)
      if (isAborted()) {
        throw new DOMException('Aborted', 'AbortError')
      }
      const partHeaders: Record<string, string> = {}
      if (partSha256 !== undefined) partHeaders['X-KB-Part-Sha256'] = partSha256

      let attempt = 0
      for (;;) {
        try {
          await apiBinary(
            'PUT',
            '/admin/api/kb/uploads/' + encodeURIComponent(uploadId) + '/parts/' + String(partIndex),
            slice,
            'application/octet-stream',
            partHeaders,
            {
              timeoutMs: PART_UPLOAD_TIMEOUT_MS,
              ...(signal !== undefined ? { signal } : {}),
            },
          )
          break
        } catch (error) {
          const delay = PART_RETRY_DELAYS_MS[attempt]
          if (delay === undefined || !isRetryablePartError(error)) {
            throw error
          }
          attempt += 1
          await sleepAbortable(delay, signal)
        }
      }
      uploadedBytes += end - start
      onProgress?.(Math.min(file.size, uploadedBytes), file.size)
    }

    if (isAborted()) {
      throw new DOMException('Aborted', 'AbortError')
    }
    await api(
      'POST',
      '/admin/api/kb/uploads/' + encodeURIComponent(uploadId) + '/complete',
      {},
      { timeoutMs: PART_UPLOAD_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) },
    )
    onProgress?.(file.size, file.size)
  } catch (error) {
    await api('DELETE', '/admin/api/kb/uploads/' + encodeURIComponent(uploadId), undefined, { timeoutMs: 10_000 }).catch(() => undefined)
    throw error
  }
}
