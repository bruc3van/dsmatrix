/**
 * Shared binary file streaming with ETag 304, HTTP single-range 206/416 resume,
 * HEAD support, and live tenant concurrency/bandwidth throttling for hosted
 * client installers and offline Agent runtime packs.
 * @module @dsmatrix/server/stream-asset
 */

import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { AppContext } from './app-context.ts'
import { type Context, HttpError, parseSingleRange } from './http.ts'
import { tenantClientDownloadPortal } from './store.ts'

export interface StreamableBinaryAsset {
  readonly sha256: string
  readonly filename: string
  readonly sizeBytes: number
  readonly filePath: string
  readonly contentType: string
}

export interface StreamHostedBinaryAssetOptions {
  readonly applyLimits: boolean
  readonly cacheControl: string
  readonly notFoundCode: string
  readonly logLabel: string
}

export async function streamHostedBinaryAsset(
  ctx: Context,
  app: Pick<AppContext, 'store' | 'downloadLimiter' | 'downloadPortalDefaults'>,
  resolved: StreamableBinaryAsset,
  options: StreamHostedBinaryAssetOptions,
): Promise<void> {
  const { store, downloadLimiter, downloadPortalDefaults } = app
  let portalPolicy: ReturnType<typeof tenantClientDownloadPortal> | undefined
  let releaseSlot: (() => void) | undefined
  let fh: Awaited<ReturnType<typeof open>> | undefined
  let throttle: ReturnType<typeof downloadLimiter.createThrottleStream> | undefined
  let closedByStream = false
  try {
    if (options.applyLimits && ctx.method !== 'HEAD') {
      const tenant = await store.tenant()
      portalPolicy = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
      releaseSlot = downloadLimiter.tryAcquire(portalPolicy.maxConcurrent)
      if (releaseSlot === undefined) {
        ctx.res.writeHead(503, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '15',
        })
        ctx.res.end(JSON.stringify({ error: 'download_concurrency_limit', retryAfterSeconds: 15 }))
        return
      }
      ctx.res.once('finish', releaseSlot)
    }
    try {
      fh = await open(resolved.filePath, 'r')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HttpError(404, options.notFoundCode)
      }
      throw err
    }
    const fileStat = await fh.stat()
    const etag = '"' + resolved.sha256 + '"'
    if (ctx.req.headers['if-none-match'] === etag) {
      ctx.res.writeHead(304, {
        etag,
        'cache-control': options.cacheControl,
        'accept-ranges': 'bytes',
      })
      ctx.res.end()
      return
    }
    const parsedRange = parseSingleRange(ctx.req.headers['range'], fileStat.size)
    if (parsedRange.kind === 'invalid') {
      ctx.res.writeHead(416, {
        'cache-control': 'no-store',
        'content-range': `bytes */${String(fileStat.size)}`,
      })
      ctx.res.end()
      return
    }
    const safeHeaderFilename = resolved.filename.replace(/["\\\r\n]/g, '_')
    const baseHeaders: Record<string, string> = {
      etag,
      'cache-control': options.cacheControl,
      'accept-ranges': 'bytes',
      'content-type': resolved.contentType,
      'content-disposition': `attachment; filename="${safeHeaderFilename}"`,
    }
    if (parsedRange.kind === 'partial') {
      baseHeaders['content-range'] = `bytes ${String(parsedRange.start)}-${String(parsedRange.end)}/${String(fileStat.size)}`
      baseHeaders['content-length'] = String(parsedRange.end - parsedRange.start + 1)
    } else {
      baseHeaders['content-length'] = String(fileStat.size)
    }
    if (ctx.method === 'HEAD') {
      ctx.res.writeHead(parsedRange.kind === 'partial' ? 206 : 200, baseHeaders)
      ctx.res.end()
      return
    }
    ctx.res.writeHead(parsedRange.kind === 'partial' ? 206 : 200, baseHeaders)
    const readStream = parsedRange.kind === 'partial'
      ? fh.createReadStream({ start: parsedRange.start, end: parsedRange.end })
      : fh.createReadStream()
    try {
      throttle = portalPolicy !== undefined
        ? downloadLimiter.createThrottleStream({
          perConnectionMbPerSec: portalPolicy.rateLimitMbPerSec,
          totalMbPerSec: portalPolicy.totalRateLimitMbPerSec,
        })
        : undefined
    } catch (err) {
      readStream.destroy()
      throw err
    }
    closedByStream = true
    if (throttle !== undefined) {
      await pipeline(readStream, throttle, ctx.res)
    } else {
      await pipeline(readStream, ctx.res)
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET' && code !== 'EPIPE') {
      console.warn(`[server] ${options.logLabel} stream error:`, err instanceof Error ? err.message : String(err))
    }
  } finally {
    if (throttle !== undefined && !throttle.destroyed) throttle.destroy()
    if (releaseSlot !== undefined) {
      ctx.res.off('finish', releaseSlot)
      releaseSlot()
    }
    if (fh !== undefined && !closedByStream) await fh.close().catch(() => undefined)
  }
}
