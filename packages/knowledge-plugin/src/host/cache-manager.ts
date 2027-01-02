import type { KnowledgeSpaceState } from '../shared/types.ts'
import { makeTreeWritable, makeWritableAndRemove, removeSymlinkOrJunction } from './fs-store.ts'
import { type CachedOptionalManifest, isInsideDir, MANIFEST_MAX_BYTES, type ManifestDocumentEntry, type ManifestResponse, MAX_ON_DEMAND_CACHE_BYTES, MAX_ON_DEMAND_CACHE_FILES, MAX_REVIEW_CACHE_BYTES, MAX_REVIEW_CACHE_FILES, ON_DEMAND_MANIFEST_CACHE_TTL_MS, readJsonCapped, type SyncEngineHost } from './sync-types.ts'
import { constants, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { lstat, open, opendir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

  function cachePathKey(filePath: string): string {
    const resolved = resolve(filePath)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }

  export function touchOnDemandCachePath(ctx: SyncEngineHost, filePath: string): void {
    ctx.onDemandAccessTimes.set(cachePathKey(filePath), Date.now())
  }

  export function pinOnDemandPath(ctx: SyncEngineHost, filePath: string): void {
    const key = cachePathKey(filePath)
    ctx.pinnedOnDemandPaths.set(key, (ctx.pinnedOnDemandPaths.get(key) ?? 0) + 1)
  }

  export function unpinOnDemandPath(ctx: SyncEngineHost, filePath: string): void {
    const key = cachePathKey(filePath)
    const count = ctx.pinnedOnDemandPaths.get(key) ?? 0
    if (count <= 1) ctx.pinnedOnDemandPaths.delete(key)
    else ctx.pinnedOnDemandPaths.set(key, count - 1)
  }

  export function cleanupReviewCache(ctx: SyncEngineHost): void {
    let st
    try {
      st = lstatSync(ctx.reviewCacheDir)
    } catch (_missingDir) {
      // Directory already absent on start/dispose.
      return
    }
    if (st.isSymbolicLink()) {
      unlinkSyncOrRmdir(ctx.reviewCacheDir)
      return
    }
    try {
      rmSync(ctx.reviewCacheDir, { recursive: true, force: true })
    } catch (_cleanupErr) {
      // Best-effort cleanup of temporary review preview files on start/dispose.
    }
  }

  export function cleanupOnDemandCache(ctx: SyncEngineHost): void {
    ctx.onDemandAccessTimes.clear()
    ctx.pinnedOnDemandPaths.clear()
    let st
    try {
      st = lstatSync(ctx.onDemandCacheDir)
    } catch (_missingDir) {
      return
    }
    if (st.isSymbolicLink()) {
      unlinkSyncOrRmdir(ctx.onDemandCacheDir)
      return
    }
    makeTreeWritable(ctx.onDemandCacheDir)
    try {
      rmSync(ctx.onDemandCacheDir, { recursive: true, force: true })
    } catch (_err) {
      // Best-effort cleanup of on-demand read cache on start/dispose.
    }
  }

  function unlinkSyncOrRmdir(linkPath: string): void {
    try {
      unlinkSync(linkPath)
    } catch (_unlinkErr) {
      try {
        rmdirSync(linkPath)
      } catch (_rmdirErr) {
        // Ignore cleanup errors on already-removed or locked symlinks/junctions.
      }
    }
  }

  export async function pruneOnDemandCache(ctx: SyncEngineHost, incomingBytes: number): Promise<void> {
    const rootInfo = await lstat(ctx.onDemandCacheDir).catch(() => undefined)
    if (rootInfo === undefined) return
    if (rootInfo.isSymbolicLink()) {
      await removeSymlinkOrJunction(ctx.onDemandCacheDir).catch(() => undefined)
      return
    }
    if (!rootInfo.isDirectory()) return
    const items: Array<{ fullPath: string; key: string; size: number; lastUsedMs: number }> = []
    const seenKeys = new Set<string>()
    let totalBytes = incomingBytes
    const collect = async (dir: string): Promise<void> => {
      let handle
      try {
        handle = await opendir(dir)
      } catch (_openErr) {
        // Directory disappeared concurrently while pruning on-demand cache.
        return
      }
      for await (const entry of handle) {
        if (entry.name.endsWith('.tmp')) continue
        const fullPath = join(dir, entry.name)
        const info = await lstat(fullPath).catch(() => undefined)
        if (info === undefined || info.isSymbolicLink()) continue
        if (info.isDirectory()) {
          await collect(fullPath)
        } else if (info.isFile()) {
          const key = cachePathKey(fullPath)
          seenKeys.add(key)
          const accessTime = ctx.onDemandAccessTimes.get(key) ?? 0
          items.push({ fullPath, key, size: info.size, lastUsedMs: Math.max(info.mtimeMs, accessTime) })
          totalBytes += info.size
        }
      }
    }
    await collect(ctx.onDemandCacheDir)
    for (const key of ctx.onDemandAccessTimes.keys()) {
      if (!seenKeys.has(key)) ctx.onDemandAccessTimes.delete(key)
    }
    items.sort((a, b) => a.lastUsedMs - b.lastUsedMs)
    let remaining = items.length
    for (const item of items) {
      if (remaining < MAX_ON_DEMAND_CACHE_FILES && totalBytes <= MAX_ON_DEMAND_CACHE_BYTES) break
      if ((ctx.pinnedOnDemandPaths.get(item.key) ?? 0) > 0) continue
      try {
        await makeWritableAndRemove(item.fullPath)
      } catch (_rmErr) {
        // Skip locked cache files currently open in another process.
        continue
      }
      ctx.onDemandAccessTimes.delete(item.key)
      remaining -= 1
      totalBytes -= item.size
    }
  }

  export function pruneReviewCache(ctx: SyncEngineHost, incomingBytes: number): void {
    let rootInfo
    try {
      rootInfo = lstatSync(ctx.reviewCacheDir)
    } catch (_missingReviewDir) {
      return
    }
    if (rootInfo.isSymbolicLink()) {
      unlinkSyncOrRmdir(ctx.reviewCacheDir)
      return
    }
    if (!rootInfo.isDirectory()) return
    let names: string[]
    try {
      names = readdirSync(ctx.reviewCacheDir)
    } catch (_err) {
      // Ignore transient directory read errors when pruning optional preview cache.
      return
    }
    const items: Array<{ fullPath: string; size: number; mtimeMs: number }> = []
    let totalBytes = incomingBytes
    for (const name of names) {
      if (name.endsWith('.tmp')) continue
      const fullPath = join(ctx.reviewCacheDir, name)
      let info
      try {
        info = lstatSync(fullPath)
      } catch (_statErr) {
        // Entry disappeared concurrently during cache scan.
        continue
      }
      if (!info.isFile()) continue
      items.push({ fullPath, size: info.size, mtimeMs: info.mtimeMs })
      totalBytes += info.size
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let remaining = items.length
    for (const item of items) {
      if (remaining < MAX_REVIEW_CACHE_FILES && totalBytes <= MAX_REVIEW_CACHE_BYTES) break
      try {
        rmSync(item.fullPath, { force: true })
      } catch (_unlinkErr) {
        // Skip locked preview files currently open in an external viewer.
        continue
      }
      remaining -= 1
      totalBytes -= item.size
    }
  }

  export async function removeOnDemandSpaceCache(ctx: SyncEngineHost, spaceId: string): Promise<void> {
    ctx.onDemandManifestCache.delete(spaceId)
    ctx.inFlightOptionalManifests.delete(spaceId)
    ctx.optionalSpaceManifestHashes.delete(spaceId)
    const safeDirName = spaceId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const safeSpaceDir = join(ctx.onDemandCacheDir, safeDirName)
    if (!isInsideDir(ctx.onDemandCacheDir, safeSpaceDir)) return
    const op = ctx.onDemandWriteChain.then(async () => {
      const rootInfo = await lstat(ctx.onDemandCacheDir).catch(() => undefined)
      if (rootInfo === undefined) return
      if (rootInfo.isSymbolicLink()) {
        await removeSymlinkOrJunction(ctx.onDemandCacheDir).catch(() => undefined)
        return
      }
      if (!rootInfo.isDirectory()) return
      const info = await lstat(safeSpaceDir).catch(() => undefined)
      if (info === undefined) return
      if (info.isSymbolicLink()) {
        await removeSymlinkOrJunction(safeSpaceDir).catch(() => undefined)
        return
      }
      makeTreeWritable(safeSpaceDir)
      await rm(safeSpaceDir, { recursive: true, force: true }).catch(() => undefined)
    })
    ctx.onDemandWriteChain = op.catch(() => undefined)
    await op
  }

  export async function pruneRevokedOnDemandCaches(ctx: SyncEngineHost, authorizedIds: ReadonlySet<string>): Promise<void> {
    const safeAuthorized = new Set([...authorizedIds].map(id => id.replace(/[^a-zA-Z0-9_-]/g, '_')))
    const op = ctx.onDemandWriteChain.then(async () => {
      const rootInfo = await lstat(ctx.onDemandCacheDir).catch(() => undefined)
      if (rootInfo === undefined) return
      if (rootInfo.isSymbolicLink()) {
        await removeSymlinkOrJunction(ctx.onDemandCacheDir).catch(() => undefined)
        return
      }
      if (!rootInfo.isDirectory()) return
      const handle = await opendir(ctx.onDemandCacheDir).catch(() => undefined)
      if (handle === undefined) return
      for await (const entry of handle) {
        if (safeAuthorized.has(entry.name)) continue
        const target = join(ctx.onDemandCacheDir, entry.name)
        if (!isInsideDir(ctx.onDemandCacheDir, target)) continue
        const info = await lstat(target).catch(() => undefined)
        if (info === undefined) continue
        if (info.isSymbolicLink()) {
          await removeSymlinkOrJunction(target).catch(() => undefined)
          continue
        }
        makeTreeWritable(target)
        await rm(target, { recursive: true, force: true }).catch(() => undefined)
      }
    })
    ctx.onDemandWriteChain = op.catch(() => undefined)
    await op
  }

  export async function readCachedOnDemandSlice(
    _ctx: SyncEngineHost,
    filePath: string,
    offsetBytes: number,
    maxBytes: number,
    confinedRoot?: string,
  ): Promise<{ bytes: Buffer; totalSize: number } | undefined> {
    try {
      const linkInfo = await lstat(filePath)
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) return undefined
      if (confinedRoot !== undefined) {
        const realRoot = realpathSync(confinedRoot)
        const realCandidate = realpathSync(filePath)
        if (!isInsideDir(realRoot, realCandidate)) return undefined
      }
      const openFlags = process.platform === 'win32'
        ? constants.O_RDONLY
        : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      const fh = await open(filePath, openFlags)
      try {
        const fhStat = await fh.stat()
        if (!fhStat.isFile()) return undefined
        const start = Math.max(0, Math.min(fhStat.size, Math.floor(offsetBytes)))
        const toRead = Math.max(0, Math.min(fhStat.size - start, maxBytes))
        if (toRead === 0) return { bytes: Buffer.alloc(0), totalSize: fhStat.size }
        const buf = Buffer.alloc(toRead)
        let pos = 0
        while (pos < toRead) {
          const { bytesRead } = await fh.read(buf, pos, toRead - pos, start + pos)
          if (bytesRead === 0) break
          pos += bytesRead
        }
        return { bytes: pos === toRead ? buf : buf.subarray(0, pos), totalSize: fhStat.size }
      } finally {
        await fh.close().catch(() => undefined)
      }
    } catch (_readErr) {
      // Cache entry disappeared or cannot be read; caller will refetch if needed.
      return undefined
    }
  }

  export async function readCachedOnDemandPrefix(ctx: SyncEngineHost, filePath: string, maxBytes: number, confinedRoot?: string): Promise<Buffer | undefined> {
    const res = await readCachedOnDemandSlice(ctx, filePath, 0, maxBytes, confinedRoot)
    return res?.bytes
  }

  export async function getOptionalSpaceManifest(ctx: SyncEngineHost, 
    space: KnowledgeSpaceState,
    signal: AbortSignal,
  ): Promise<CachedOptionalManifest> {
    const cached = ctx.onDemandManifestCache.get(space.id)
    if (
      cached !== undefined
      && Date.now() - cached.cachedAt < ON_DEMAND_MANIFEST_CACHE_TTL_MS
      && cached.revision === space.manifestRevision
      && cached.hash === space.manifestHash
    ) {
      return cached
    }
    const existing = ctx.inFlightOptionalManifests.get(space.id)
    if (existing !== undefined) return existing
    const task = (async (): Promise<CachedOptionalManifest> => {
      const manifest = await ctx.fetchManifest(space.id, signal)
      const docsByRelPath = new Map<string, ManifestDocumentEntry>()
      for (const doc of manifest.documents ?? []) {
        docsByRelPath.set(doc.relPath, doc)
      }
      return {
        revision: space.manifestRevision,
        hash: space.manifestHash,
        cachedAt: Date.now(),
        manifestHash: manifest.manifestHash,
        docsByRelPath,
      }
    })()
    ctx.inFlightOptionalManifests.set(space.id, task)
    try {
      const next = await task
      if (!ctx.disposed && ctx.inFlightOptionalManifests.get(space.id) === task) {
        ctx.onDemandManifestCache.set(space.id, next)
        if (next.manifestHash !== '') {
          ctx.optionalSpaceManifestHashes.set(space.id, next.manifestHash)
        }
      }
      return next
    } finally {
      if (ctx.inFlightOptionalManifests.get(space.id) === task) {
        ctx.inFlightOptionalManifests.delete(space.id)
      }
    }
  }

  export async function fetchManifest(ctx: SyncEngineHost, spaceId: string, signal?: AbortSignal): Promise<ManifestResponse> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/manifest`,
      { method: 'GET' },
      signal,
    )
    if (!res.ok) {
      await ctx.cancelBody(res)
      throw Object.assign(new Error(`manifest request failed (${res.status})`), { status: res.status })
    }
    return await readJsonCapped<ManifestResponse>(res, MANIFEST_MAX_BYTES, 'knowledge manifest')
  }
