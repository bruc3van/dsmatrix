import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { HttpError } from '../http.ts'
import { normalizeTags } from './path-mime.ts'
import type { ChunkedUploadCompleteResult } from './chunked-uploads.ts'
import type { KbDocumentRow, KbSubmissionRow } from './types.ts'

export function parsePartsJson(raw: string): number[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const uniq = new Set<number>()
    for (const item of parsed) {
      if (typeof item === 'number' && Number.isInteger(item) && item >= 0) uniq.add(item)
    }
    return [...uniq].sort((a, b) => a - b)
  } catch {
    return []
  }
}

export function parseStoredTags(raw: string | null): string[] | undefined {
  if (raw === null || raw === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    return normalizeTags(parsed)
  } catch {
    return undefined
  }
}

export function expectedPartSize(totalBytes: number, partSizeBytes: number, totalParts: number, partIndex: number): number {
  if (partIndex < 0 || partIndex >= totalParts) return 0
  if (partIndex < totalParts - 1) return partSizeBytes
  return totalBytes - partSizeBytes * (totalParts - 1)
}

export function parseCompletedUploadResult(raw: string | null): ChunkedUploadCompleteResult | undefined {
  if (raw === null || raw.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_badResultJson) {
    // Malformed cached upload completion result falls back to standard conflict handling.
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  const sizeBytes = typeof rec['sizeBytes'] === 'number' && Number.isFinite(rec['sizeBytes']) ? rec['sizeBytes'] : undefined
  if (sizeBytes === undefined) return undefined
  if (rec['targetKind'] === 'document' && rec['document'] !== null && typeof rec['document'] === 'object') {
    return {
      targetKind: 'document',
      created: rec['created'] === true,
      document: rec['document'] as KbDocumentRow,
      sizeBytes,
    }
  }
  if (rec['targetKind'] === 'submission' && rec['submission'] !== null && typeof rec['submission'] === 'object') {
    return {
      targetKind: 'submission',
      submission: rec['submission'] as KbSubmissionRow,
      sizeBytes,
    }
  }
  return undefined
}

export async function streamReadableToFileCapped(
  req: Readable & { complete?: boolean; aborted?: boolean },
  destPath: string,
  maxBytes: number,
): Promise<{ sizeBytes: number; sha256: string }> {
  const ws = createWriteStream(destPath, { mode: 0o600 })
  const hasher = createHash('sha256')
  let sizeBytes = 0
  let wsError: unknown
  ws.on('error', (err) => { wsError ??= err })

  const waitForDrain = (): Promise<void> => new Promise<void>((resolveFn, rejectFn) => {
    if (wsError !== undefined) { rejectFn(wsError); return }
    const cleanup = () => {
      ws.off('drain', onDrain)
      ws.off('error', onError)
      ws.off('close', onClose)
    }
    const onDrain = () => { cleanup(); resolveFn() }
    const onError = (err: unknown) => { cleanup(); rejectFn(err) }
    const onClose = () => { cleanup(); rejectFn(wsError ?? new Error('write stream closed')) }
    ws.once('drain', onDrain)
    ws.once('error', onError)
    ws.once('close', onClose)
  })

  const finishWrite = (): Promise<void> => new Promise<void>((resolveFn, rejectFn) => {
    if (wsError !== undefined) { rejectFn(wsError); return }
    const cleanup = () => {
      ws.off('finish', onFinish)
      ws.off('error', onError)
    }
    const onFinish = () => { cleanup(); resolveFn() }
    const onError = (err: unknown) => { cleanup(); rejectFn(err) }
    ws.once('finish', onFinish)
    ws.once('error', onError)
    ws.end()
  })

  const closeOnAbort = async (): Promise<void> => {
    if (ws.closed) return
    await new Promise<void>((resolveFn) => {
      ws.once('close', () => resolveFn())
      ws.destroy()
    })
  }

  try {
    await new Promise<void>((resolveFn, rejectFn) => {
      let settled = false
      let ended = false
      let chain: Promise<void> = Promise.resolve()
      const finish = (err?: unknown) => {
        if (settled) return
        settled = true
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onError)
        req.off('aborted', onAborted)
        req.off('close', onClose)
        if (err !== undefined) {
          req.resume()
          rejectFn(err)
        } else {
          resolveFn()
        }
      }
      const onData = (raw: Buffer | string) => {
        if (settled) return
        req.pause()
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        chain = chain.then(async () => {
          if (settled) return
          if (wsError !== undefined) throw wsError
          sizeBytes += chunk.byteLength
          if (sizeBytes > maxBytes) {
            throw new HttpError(400, 'kb_part_size_mismatch', `part exceeds expected size of ${maxBytes} bytes`)
          }
          hasher.update(chunk)
          if (!ws.write(chunk)) await waitForDrain()
          if (!settled) req.resume()
        }).catch((err: unknown) => finish(err))
      }
      const onEnd = () => {
        ended = true
        void chain.then(() => finish(), (err: unknown) => finish(err))
      }
      const onError = (err: unknown) => finish(err)
      const onAborted = () => finish(new Error('request aborted'))
      const onClose = () => {
        if (!ended && (req.complete === false || (req.complete === undefined && !req.readableEnded))) {
          finish(new Error('request closed prematurely'))
        }
      }
      const isAborted = (): boolean => req.aborted === true || req.destroyed
      if (isAborted()) { finish(new Error('request aborted')); return }
      if (req.readableEnded) { onEnd(); return }
      req.on('data', onData)
      req.once('end', onEnd)
      req.once('error', onError)
      req.once('aborted', onAborted)
      req.once('close', onClose)
      req.resume()
      if (isAborted()) finish(new Error('request aborted'))
      else if (req.readableEnded) onEnd()
    })
    await finishWrite()
    return { sizeBytes, sha256: hasher.digest('hex') }
  } catch (err) {
    await closeOnAbort()
    await rm(destPath, { force: true }).catch(() => undefined)
    throw err
  }
}

export async function concatPartsToTempFile(
  partPaths: readonly string[],
  tmpPath: string,
): Promise<{ sizeBytes: number; sha256: string }> {
  const ws = createWriteStream(tmpPath, { mode: 0o600 })
  const hasher = createHash('sha256')
  let sizeBytes = 0
  let wsError: unknown
  ws.on('error', (err) => { wsError ??= err })

  const waitForDrain = (): Promise<void> => new Promise<void>((resolveFn, rejectFn) => {
    if (wsError !== undefined) { rejectFn(wsError); return }
    const cleanup = () => {
      ws.off('drain', onDrain)
      ws.off('error', onError)
      ws.off('close', onClose)
    }
    const onDrain = () => { cleanup(); resolveFn() }
    const onError = (err: unknown) => { cleanup(); rejectFn(err) }
    const onClose = () => { cleanup(); rejectFn(wsError ?? new Error('write stream closed')) }
    ws.once('drain', onDrain)
    ws.once('error', onError)
    ws.once('close', onClose)
  })

  try {
    for (const partPath of partPaths) {
      const rs = createReadStream(partPath)
      for await (const raw of rs) {
        if (wsError !== undefined) throw wsError
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        sizeBytes += chunk.byteLength
        hasher.update(chunk)
        if (!ws.write(chunk)) await waitForDrain()
      }
    }
    await new Promise<void>((resolveFn, rejectFn) => {
      if (wsError !== undefined) { rejectFn(wsError); return }
      ws.once('finish', () => resolveFn())
      ws.once('error', (err) => rejectFn(err))
      ws.end()
    })
    return { sizeBytes, sha256: hasher.digest('hex') }
  } catch (err) {
    if (!ws.closed) {
      await new Promise<void>((resolveFn) => {
        ws.once('close', () => resolveFn())
        ws.destroy()
      })
    }
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}
