/**
 * Streaming file download helpers for `@dsmatrix/plugin-knowledge` Host.
 * Writes directly to temporary files on disk via FileHandle without buffering
 * whole blobs in Node heap memory.
 */

import { createHash } from 'node:crypto'
import { type FileHandle, open, rm } from 'node:fs/promises'
import {
  createTooLargeError,
  FETCH_BLOB_TIMEOUT_MS,
  isSafeSize,
  isValidSha256,
  parseContentRange,
  type PreviewErrorMeta,
  RANGE_CHUNK_BYTES,
  type SyncEngineHost,
} from './sync-types.ts'

/** Protocol ceiling for single knowledge base files (500 MiB). */
export const MAX_PROTOCOL_FILE_BYTES = 524_288_000

async function writeAllToHandle(out: FileHandle, view: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < view.byteLength) {
    const { bytesWritten } = await out.write(view, offset, view.byteLength - offset)
    if (bytesWritten <= 0) throw new Error('short write while streaming blob to disk')
    offset += bytesWritten
  }
}

export interface StreamResponseToTempOptions {
  maxBytes: number
  expectedSize?: number
  expectedSha256?: string
  meta?: PreviewErrorMeta
  signal?: AbortSignal
}

export async function streamResponseToTempFile(
  res: Response,
  tmpPath: string,
  options: StreamResponseToTempOptions,
): Promise<{ sizeBytes: number; sha256: string }> {
  const { maxBytes, expectedSize, expectedSha256, meta, signal } = options
  const declared = res.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared.trim())) {
    const declaredBytes = Number(declared.trim())
    if (declaredBytes > maxBytes) {
      await res.body?.cancel().catch(() => undefined)
      throw createTooLargeError({ ...meta, sizeBytes: meta?.sizeBytes ?? declaredBytes })
    }
    if (expectedSize !== undefined && declaredBytes !== expectedSize) {
      await res.body?.cancel().catch(() => undefined)
      throw new Error(`blob size mismatch: expected ${expectedSize}, got ${declaredBytes}`)
    }
  }

  const out = await open(tmpPath, 'wx', 0o600)
  const hasher = createHash('sha256')
  let written = 0
  try {
    if (res.body === null) {
      const ab = await res.arrayBuffer()
      if (ab.byteLength > maxBytes) {
        throw createTooLargeError({ ...meta, sizeBytes: meta?.sizeBytes ?? ab.byteLength })
      }
      if (ab.byteLength > 0) {
        const view = new Uint8Array(ab)
        hasher.update(view)
        await writeAllToHandle(out, view)
        written = view.byteLength
      }
    } else {
      const reader = res.body.getReader()
      let completed = false
      const checkAborted = (): void => {
        if (signal?.aborted === true) {
          throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
        }
      }
      const onAbort = (): void => { void reader.cancel().catch(() => undefined) }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        for (;;) {
          checkAborted()
          const { done, value } = await reader.read()
          checkAborted()
          if (done) {
            completed = true
            break
          }
          if (value === undefined || value.byteLength === 0) continue
          written += value.byteLength
          if (written > maxBytes) {
            throw createTooLargeError({ ...meta, sizeBytes: meta?.sizeBytes ?? written })
          }
          if (expectedSize !== undefined && written > expectedSize) {
            throw new Error('blob stream exceeded declared size')
          }
          hasher.update(value)
          await writeAllToHandle(out, value)
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
        if (!completed) await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    }
    await out.close()
    if (expectedSize !== undefined && written !== expectedSize) {
      throw new Error(`blob size mismatch: expected ${expectedSize}, got ${written}`)
    }
    const digest = hasher.digest('hex')
    if (expectedSha256 !== undefined && digest !== expectedSha256) {
      throw new Error(`blob sha256 mismatch: expected ${expectedSha256}, got ${digest}`)
    }
    return { sizeBytes: written, sha256: digest }
  } catch (error) {
    await out.close().catch(() => undefined)
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function downloadBlobRangeToTempFile(
  ctx: SyncEngineHost,
  sha256: string,
  sizeBytes: number,
  tmpPath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!isValidSha256(sha256)) throw new Error('invalid blob sha256')
  if (!isSafeSize(sizeBytes)) throw new Error('invalid blob sizeBytes')
  if (sizeBytes > MAX_PROTOCOL_FILE_BYTES) {
    throw createTooLargeError({ sizeBytes })
  }
  const out = await open(tmpPath, 'wx', 0o600)
  const hasher = createHash('sha256')
  try {
    let written = 0
    const encoded = encodeURIComponent(sha256)
    const streamChunk = async (res: Response, expectedBytes: number): Promise<void> => {
      if (res.body === null) {
        if (expectedBytes === 0) return
        throw new Error('empty blob stream')
      }
      const reader = res.body.getReader()
      let received = 0
      let completed = false
      const checkAborted = (): void => {
        if (signal?.aborted === true) {
          throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
        }
      }
      const onAbort = (): void => { void reader.cancel().catch(() => undefined) }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        for (;;) {
          checkAborted()
          const { done, value } = await reader.read()
          checkAborted()
          if (done) {
            completed = true
            break
          }
          if (value === undefined || value.byteLength === 0) continue
          received += value.byteLength
          written += value.byteLength
          if (written > sizeBytes || written > MAX_PROTOCOL_FILE_BYTES) {
            throw new Error('blob stream exceeded declared size')
          }
          hasher.update(value)
          await writeAllToHandle(out, value)
        }
      } finally {
        signal?.removeEventListener('abort', onAbort)
        if (!completed) await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
      if (received !== expectedBytes) {
        throw new Error(`blob chunk size mismatch: expected ${expectedBytes}, got ${received}`)
      }
    }

    if (sizeBytes <= RANGE_CHUNK_BYTES) {
      const res = await ctx.fetchWithAuth(`/v1/knowledge/blobs/${encoded}`, { method: 'GET' }, signal, FETCH_BLOB_TIMEOUT_MS)
      if (res.status === 401 || res.status === 403) {
        await ctx.cancelBody(res)
        throw Object.assign(new Error(`blob download unauthorized (${res.status})`), { status: res.status })
      }
      if (!res.ok) {
        await ctx.cancelBody(res)
        throw new Error(`blob download failed (${res.status})`)
      }
      await streamChunk(res, sizeBytes)
    } else {
      for (let start = 0; start < sizeBytes; start += RANGE_CHUNK_BYTES) {
        const end = Math.min(sizeBytes - 1, start + RANGE_CHUNK_BYTES - 1)
        const expectedChunk = end - start + 1
        const res = await ctx.fetchWithAuth(
          `/v1/knowledge/blobs/${encoded}`,
          { method: 'GET', headers: { range: `bytes=${start}-${end}` } },
          signal,
          FETCH_BLOB_TIMEOUT_MS,
        )
        if (res.status === 401 || res.status === 403) {
          await ctx.cancelBody(res)
          throw Object.assign(new Error(`blob download unauthorized (${res.status})`), { status: res.status })
        }
        if (res.status === 200) {
          if (start > 0) {
            await ctx.cancelBody(res)
            throw new Error('server returned 200 for non-initial range request')
          }
          await streamChunk(res, sizeBytes)
          break
        }
        if (res.status !== 206) {
          await ctx.cancelBody(res)
          throw new Error(`blob range failed (${res.status})`)
        }
        const range = parseContentRange(res.headers.get('content-range'))
        if (range === undefined || range.start !== start || range.end !== end) {
          await ctx.cancelBody(res)
          throw new Error('invalid content-range response header')
        }
        await streamChunk(res, expectedChunk)
      }
    }

    await out.close()
    if (written !== sizeBytes) {
      throw new Error(`blob size mismatch: expected ${sizeBytes}, got ${written}`)
    }
    const digest = hasher.digest('hex')
    if (digest !== sha256) {
      throw new Error(`blob sha256 mismatch: expected ${sha256}, got ${digest}`)
    }
  } catch (error) {
    await out.close().catch(() => undefined)
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}
