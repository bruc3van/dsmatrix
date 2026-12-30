import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { appendFile, type FileHandle, mkdir, open, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  extractErrorMessage,
  isInsideDir,
  JSON_META_MAX_BYTES,
  readJsonCapped,
  type SyncEngineHost,
} from './sync-types.ts'

export const CHUNKED_UPLOAD_THRESHOLD_BYTES = 8 * 1024 * 1024
export const HOST_UPLOAD_PART_BYTES = 8 * 1024 * 1024

const PART_UPLOAD_TIMEOUT_MS = 120_000
const PART_RETRY_DELAYS_MS = [500, 1500]
const SAFE_UPLOAD_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/
const MAX_SERVER_PART_SIZE_BYTES = 64 * 1024 * 1024

function validateServerUploadSession(
  session: ServerInitSession,
  expectedTotalBytes: number,
): { uploadId: string; partSizeBytes: number; totalParts: number } {
  const { uploadId, partSizeBytes, totalParts } = session
  if (typeof uploadId !== 'string' || !SAFE_UPLOAD_ID_RE.test(uploadId)) {
    throw new Error('invalid uploadId returned by server')
  }
  if (
    typeof partSizeBytes !== 'number'
    || !Number.isSafeInteger(partSizeBytes)
    || partSizeBytes <= 0
    || partSizeBytes > MAX_SERVER_PART_SIZE_BYTES
  ) {
    throw new Error('invalid partSizeBytes returned by server')
  }
  const validParts = expectedTotalBytes === 0
    ? (totalParts === 0 || totalParts === 1)
    : totalParts === Math.ceil(expectedTotalBytes / partSizeBytes)
  if (typeof totalParts !== 'number' || !Number.isSafeInteger(totalParts) || !validParts) {
    throw new Error('invalid totalParts returned by server')
  }
  return { uploadId, partSizeBytes, totalParts }
}

interface ServerInitSession {
  instant: false
  uploadId: string
  partSizeBytes: number
  totalParts: number
  expiresAt: number
  uploadedParts: number[]
}

interface ServerInitInstant {
  instant: true
  document?: { id: string }
  submission?: { id: string }
}

type ServerInitResponse = ServerInitSession | ServerInitInstant

async function hashFileHandleSha256(fh: FileHandle, sizeBytes: number): Promise<string> {
  const hash = createHash('sha256')
  const chunkSize = Math.min(1024 * 1024, Math.max(1, sizeBytes))
  const buf = Buffer.allocUnsafe(chunkSize)
  let offset = 0
  while (offset < sizeBytes) {
    const toRead = Math.min(chunkSize, sizeBytes - offset)
    const { bytesRead } = await fh.read(buf, 0, toRead, offset)
    if (bytesRead <= 0) throw new Error('unexpected end of file while hashing upload')
    hash.update(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead))
    offset += bytesRead
  }
  return hash.digest('hex')
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    throw Object.assign(new Error('upload aborted'), { name: 'AbortError' })
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error('upload aborted'), { name: 'AbortError' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function putPartWithRetry(
  ctx: SyncEngineHost,
  uploadId: string,
  partIndex: number,
  body: Buffer,
  partSha256: string,
  signal?: AbortSignal,
): Promise<void> {
  let attempt = 0
  for (;;) {
    if (signal?.aborted === true) {
      throw Object.assign(new Error('upload aborted'), { name: 'AbortError' })
    }
    try {
      const res = await ctx.fetchWithAuth(
        `/v1/knowledge/uploads/${encodeURIComponent(uploadId)}/parts/${String(partIndex)}`,
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(body.byteLength),
            'x-kb-part-sha256': partSha256,
          },
          body: new Uint8Array(body),
        },
        signal,
        PART_UPLOAD_TIMEOUT_MS,
      )
      if (res.ok) {
        await ctx.cancelBody(res)
        return
      }
      const status = res.status
      const message = await extractErrorMessage(res, `upload part ${partIndex} failed`)
      if (status >= 400 && status < 500) {
        throw Object.assign(new Error(message), { status })
      }
      throw Object.assign(new Error(message), { status, retryable: true })
    } catch (error) {
      const isAbort = error instanceof Error && error.name === 'AbortError'
      const status = typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : undefined
      const retryable = !isAbort && (status === undefined || status >= 500)
      const delay = PART_RETRY_DELAYS_MS[attempt]
      if (!retryable || delay === undefined) throw error
      attempt += 1
      await sleepAbortable(delay, signal)
    }
  }
}

async function abortServerSessionBestEffort(ctx: SyncEngineHost, uploadId: string): Promise<void> {
  try {
    await ctx.fetchWithAuth(
      `/v1/knowledge/uploads/${encodeURIComponent(uploadId)}`,
      { method: 'DELETE' },
      undefined,
      10_000,
    ).then(res => ctx.cancelBody(res))
  } catch (_abortErr) {
    // Best-effort server cleanup on abort/error; caller handles the primary failure.
  }
}

export async function uploadFileChunked(
  ctx: SyncEngineHost,
  params: {
    spaceId: string
    relPath: string
    title?: string
    note?: string
    filePath: string
    fileHandle?: FileHandle
    sizeBytes: number
    asSubmission: boolean
    signal?: AbortSignal
  },
): Promise<{ fallback: true } | { fallback: false; ok: true; id: string }> {
  const ownsHandle = params.fileHandle === undefined
  const openFlags = process.platform === 'win32'
    ? constants.O_RDONLY
    : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  const fh = params.fileHandle ?? await open(params.filePath, openFlags)
  try {
    const expectedSha256 = await hashFileHandleSha256(fh, params.sizeBytes)
    const initRes = await ctx.fetchWithAuth(
      '/v1/knowledge/uploads',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetKind: params.asSubmission ? 'submission' : 'document',
          spaceId: params.spaceId,
          relPath: params.relPath,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.note !== undefined ? { note: params.note } : {}),
          totalBytes: params.sizeBytes,
          partSizeBytes: HOST_UPLOAD_PART_BYTES,
          expectedSha256,
          batchCommit: true,
        }),
      },
      params.signal,
    )
    if (initRes.status === 404) {
      await ctx.cancelBody(initRes)
      return { fallback: true }
    }
    if (!initRes.ok) {
      throw new Error(await extractErrorMessage(initRes, 'upload init failed'))
    }
    const initData = await readJsonCapped<ServerInitResponse>(initRes, JSON_META_MAX_BYTES, 'chunked upload init')
    if (initData.instant === true) {
      const id = initData.document?.id ?? initData.submission?.id ?? ''
      if (!params.asSubmission) {
        await ctx.removeOnDemandSpaceCache(params.spaceId)
        void ctx.syncNow({ forceManifest: true })
      }
      return { fallback: false, ok: true, id }
    }

    const { uploadId, partSizeBytes, totalParts } = validateServerUploadSession(initData, params.sizeBytes)
    const doneSet = new Set(initData.uploadedParts ?? [])
    try {
      for (let partIndex = 0; partIndex < totalParts; partIndex += 1) {
        if (doneSet.has(partIndex)) continue
        const offset = partIndex * partSizeBytes
        const partLen = Math.min(partSizeBytes, params.sizeBytes - offset)
        const buf = Buffer.allocUnsafe(partLen)
        let filled = 0
        while (filled < partLen) {
          const { bytesRead } = await fh.read(buf, filled, partLen - filled, offset + filled)
          if (bytesRead <= 0) throw new Error('unexpected end of file during chunked upload')
          filled += bytesRead
        }
        const partSha256 = createHash('sha256').update(buf).digest('hex')
        await putPartWithRetry(ctx, uploadId, partIndex, buf, partSha256, params.signal)
      }
      const completeRes = await ctx.fetchWithAuth(
        `/v1/knowledge/uploads/${encodeURIComponent(uploadId)}/complete`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        params.signal,
        PART_UPLOAD_TIMEOUT_MS,
      )
      if (!completeRes.ok) {
        throw new Error(await extractErrorMessage(completeRes, 'upload complete failed'))
      }
      const done = await readJsonCapped<{ id: string }>(completeRes, JSON_META_MAX_BYTES, 'chunked upload complete')
      if (!params.asSubmission) {
        await ctx.removeOnDemandSpaceCache(params.spaceId)
        void ctx.syncNow({ forceManifest: true })
      }
      return { fallback: false, ok: true, id: done.id }
    } catch (error) {
      await abortServerSessionBestEffort(ctx, uploadId)
      throw error
    }
  } finally {
    if (ownsHandle) {
      await fh.close().catch(() => undefined)
    }
  }
}

export interface StreamingServerPartUploader {
  appendChunk(buf: Buffer, signal?: AbortSignal): Promise<void>
  finish(signal?: AbortSignal): Promise<{ ok: true; id: string }>
  abort(): Promise<void>
}

export async function createStreamingServerPartUploader(
  ctx: SyncEngineHost,
  init: {
    spaceId: string
    relPath: string
    title?: string
    note?: string
    totalBytes: number
    asSubmission: boolean
    tempDir: string
    signal?: AbortSignal
  },
): Promise<StreamingServerPartUploader | undefined> {
  const initRes = await ctx.fetchWithAuth(
    '/v1/knowledge/uploads',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetKind: init.asSubmission ? 'submission' : 'document',
        spaceId: init.spaceId,
        relPath: init.relPath,
        ...(init.title !== undefined ? { title: init.title } : {}),
        ...(init.note !== undefined ? { note: init.note } : {}),
        totalBytes: init.totalBytes,
        partSizeBytes: HOST_UPLOAD_PART_BYTES,
        batchCommit: true,
      }),
    },
    init.signal,
  )
  if (initRes.status === 404) {
    await ctx.cancelBody(initRes)
    return undefined
  }
  if (!initRes.ok) {
    throw new Error(await extractErrorMessage(initRes, 'upload init failed'))
  }
  const session = await readJsonCapped<ServerInitResponse>(initRes, JSON_META_MAX_BYTES, 'streaming upload init')
  if (session.instant === true) {
    return undefined
  }

  const { uploadId, partSizeBytes } = validateServerUploadSession(session, init.totalBytes)
  await mkdir(init.tempDir, { recursive: true, mode: 0o700 })
  const partBufPath = join(init.tempDir, `stream-${uploadId}-${randomBytes(4).toString('hex')}.part`)
  if (!isInsideDir(init.tempDir, partBufPath)) {
    throw new Error('invalid streaming upload temp path')
  }
  let currentPartIndex = 0
  let bufferedBytes = 0
  let aborted = false
  let completed = false

  const flushBufferedPart = async (signal?: AbortSignal): Promise<void> => {
    if (bufferedBytes <= 0) return
    const info = await stat(partBufPath).catch(() => undefined)
    if (info === undefined || info.size !== bufferedBytes) {
      throw new Error('streaming upload part buffer mismatch')
    }
    const fh = await open(partBufPath, constants.O_RDONLY)
    const buf = Buffer.allocUnsafe(bufferedBytes)
    try {
      let readTotal = 0
      while (readTotal < bufferedBytes) {
        const { bytesRead } = await fh.read(buf, readTotal, bufferedBytes - readTotal, readTotal)
        if (bytesRead <= 0) break
        readTotal += bytesRead
      }
      if (readTotal !== bufferedBytes) throw new Error('streaming upload part short read')
    } finally {
      await fh.close().catch(() => undefined)
    }
    const sha = createHash('sha256').update(buf).digest('hex')
    await putPartWithRetry(ctx, uploadId, currentPartIndex, buf, sha, signal)
    currentPartIndex += 1
    bufferedBytes = 0
    await rm(partBufPath, { force: true }).catch(() => undefined)
  }

  return {
    async appendChunk(buf: Buffer, signal?: AbortSignal): Promise<void> {
      if (aborted) throw new Error('upload session closed')
      let offset = 0
      while (offset < buf.byteLength) {
        const room = partSizeBytes - bufferedBytes
        const take = Math.min(room, buf.byteLength - offset)
        const slice = buf.subarray(offset, offset + take)
        await appendFile(partBufPath, slice, { mode: 0o600 })
        bufferedBytes += take
        offset += take
        if (bufferedBytes >= partSizeBytes) {
          await flushBufferedPart(signal)
        }
      }
    },

    async finish(signal?: AbortSignal): Promise<{ ok: true; id: string }> {
      if (aborted) throw new Error('upload session closed')
      try {
        await flushBufferedPart(signal)
        const completeRes = await ctx.fetchWithAuth(
          `/v1/knowledge/uploads/${encodeURIComponent(uploadId)}/complete`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
          signal,
          PART_UPLOAD_TIMEOUT_MS,
        )
        if (!completeRes.ok) {
          throw new Error(await extractErrorMessage(completeRes, 'upload complete failed'))
        }
        const done = await readJsonCapped<{ id: string }>(completeRes, JSON_META_MAX_BYTES, 'streaming upload complete')
        completed = true
        if (!init.asSubmission) {
          await ctx.removeOnDemandSpaceCache(init.spaceId)
          void ctx.syncNow({ forceManifest: true })
        }
        return { ok: true, id: done.id }
      } catch (error) {
        if (!aborted && !completed) {
          aborted = true
          await rm(partBufPath, { force: true }).catch(() => undefined)
          await abortServerSessionBestEffort(ctx, uploadId)
        }
        throw error
      }
    },

    async abort(): Promise<void> {
      if (aborted) return
      aborted = true
      await rm(partBufPath, { force: true }).catch(() => undefined)
      if (!completed) {
        await abortServerSessionBestEffort(ctx, uploadId)
      }
    },
  }
}
