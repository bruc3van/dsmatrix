import { isSafeDirectOpenExtension, type KnowledgeDocumentDownload, type KnowledgeDocumentItem, type KnowledgeDocumentPreview, type KnowledgeEntryItem, type KnowledgeSpaceState, type KnowledgeSpaceTree, type KnowledgeStagedSubmissionFile, normalizePosixPath } from '../shared/types.ts'
import { ensureSafeParentDirectories, makeReadOnly, makeWritableAndRemove, removeSymlinkOrJunction, renameWithRetry, sha256File } from './fs-store.ts'
import { downloadBlobRangeToTempFile, MAX_PROTOCOL_FILE_BYTES, streamResponseToTempFile } from './stream-download.ts'
import { LEGACY_FALLBACK_IMAGE_MAX_BYTES, LEGACY_FALLBACK_PDF_MAX_BYTES, previewLargeTextPrefix, stripTrailingIncompleteUtf8, tryPreviewBinaryViaTicket } from './tickets-and-materialize.ts'
import { abortReasonError, createTooLargeError, decodeHeaderValue, DOWNLOAD_RPC_MAX_BYTES, extractErrorMessage, FETCH_BLOB_TIMEOUT_MS, isAbortError, isBinaryDocument, isInsideDir, isValidSha256, isValidSlug, JSON_META_MAX_BYTES, type KnowledgeOnDemandDocument, type KnowledgeServerSearchHit, matchesImageMagic, matchesPdfMagic, normalizeFolderList, type OnDemandFetchResult, PREVIEW_IMAGE_MAX_BYTES, PREVIEW_IMAGE_MIMES, PREVIEW_PDF_MAX_BYTES, PREVIEW_TEXT_EXTS, PREVIEW_TEXT_MAX_BYTES, type PreviewErrorMeta, readBinaryCapped, readJsonCapped, type SyncEngineHost, waitWithAbort } from './sync-types.ts'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { chmod, lstat, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

function decodePagedUtf8Slice(
  rawSlice: Buffer,
  clampedOffset: number,
  totalSize: number,
  maxChars: number,
): { content: string; truncated: boolean; readBytes: number } {
  let leadingSkip = 0
  if (clampedOffset > 0) {
    while (leadingSkip < 3 && leadingSkip < rawSlice.byteLength && ((rawSlice[leadingSkip] ?? 0) & 0xc0) === 0x80) {
      leadingSkip += 1
    }
  }
  const aligned = leadingSkip > 0 ? rawSlice.subarray(leadingSkip) : rawSlice
  const hitChunkEndBeforeEof = clampedOffset + rawSlice.byteLength < totalSize
  const validUtf8Buf = hitChunkEndBeforeEof ? stripTrailingIncompleteUtf8(aligned) : aligned
  const fullText = validUtf8Buf.toString('utf8')
  let content = fullText
  let charTruncated = false
  if (fullText.length > maxChars) {
    let cut = maxChars
    const lastCodeUnit = fullText.charCodeAt(cut - 1)
    if (cut > 0 && lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) cut -= 1
    content = fullText.slice(0, cut)
    charTruncated = true
  }
  const bodyBytes = charTruncated
    ? Math.min(validUtf8Buf.byteLength, Buffer.byteLength(content, 'utf8'))
    : validUtf8Buf.byteLength
  const consumedBytes = leadingSkip + bodyBytes
  return { content, truncated: charTruncated || clampedOffset + consumedBytes < totalSize, readBytes: consumedBytes }
}

  export function listEntries(ctx: SyncEngineHost, spaceId: string, prefix = '', limit = 50_000): KnowledgeEntryItem[] {
    const ledger = ctx.readLedgerSync()
    const space = ledger.spaces[spaceId]
    if (space === undefined) return []
    const cleanPrefix = normalizePosixPath(prefix).replace(/^\/+|\/+$/g, '')
    const dirSeen = new Set<string>()
    const out: KnowledgeEntryItem[] = []
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(Math.floor(limit), 50_000)) : 50_000
    const pushFileEntry = (
      file: { id: string; relPath: string; sizeBytes: number; version: number; docRevision?: number; mimeType: string; sha256: string; mtimeMs?: number },
      synced: boolean,
    ): void => {
      if (cleanPrefix !== '' && !file.relPath.startsWith(cleanPrefix + '/')) return
      const rest = cleanPrefix === '' ? file.relPath : file.relPath.slice(cleanPrefix.length + 1)
      const slash = rest.indexOf('/')
      if (slash >= 0) {
        const name = rest.slice(0, slash)
        const relPath = cleanPrefix === '' ? name : cleanPrefix + '/' + name
        if (dirSeen.has(relPath)) return
        dirSeen.add(relPath)
        out.push({ kind: 'directory', spaceId: space.id, slug: space.slug, relPath, absPath: normalizePosixPath(join(ctx.knowledgeDir, space.slug, relPath)), name, sizeBytes: 0 })
      } else {
        out.push({
          kind: 'file',
          id: file.id,
          spaceId: space.id,
          slug: space.slug,
          relPath: file.relPath,
          absPath: normalizePosixPath(join(ctx.knowledgeDir, space.slug, file.relPath)),
          name: rest,
          sizeBytes: file.sizeBytes,
          version: file.version,
          ...(file.docRevision !== undefined ? { docRevision: file.docRevision } : {}),
          mimeType: file.mimeType,
          sha256: file.sha256,
          ...(file.mtimeMs !== undefined ? { mtimeMs: file.mtimeMs } : {}),
          synced,
        })
      }
    }
    for (const file of Object.values(space.files)) pushFileEntry(file, true)
    for (const def of Object.values(space.deferredFiles ?? {})) pushFileEntry(def, false)
    for (const folder of space.folders ?? []) {
      const cleanFolder = normalizePosixPath(folder).replace(/^\/+|\/+$/g, '')
      if (cleanFolder === '') continue
      let rest: string
      if (cleanPrefix === '') {
        rest = cleanFolder
      } else if (cleanFolder.startsWith(cleanPrefix + '/')) {
        rest = cleanFolder.slice(cleanPrefix.length + 1)
      } else {
        continue
      }
      if (rest === '') continue
      const slash = rest.indexOf('/')
      const name = slash >= 0 ? rest.slice(0, slash) : rest
      const relPath = cleanPrefix === '' ? name : cleanPrefix + '/' + name
      if (dirSeen.has(relPath)) continue
      dirSeen.add(relPath)
      out.push({
        kind: 'directory',
        spaceId: space.id,
        slug: space.slug,
        relPath,
        absPath: normalizePosixPath(join(ctx.knowledgeDir, space.slug, relPath)),
        name,
        sizeBytes: 0,
      })
    }
    const sorted = out.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)))
    return sorted.length > cap ? sorted.slice(0, cap) : sorted
  }

  export function isDocumentSyncedLocally(ctx: SyncEngineHost, spaceId: string, relPath: string): boolean {
    const ledger = ctx.readLedgerSync()
    const space = ledger.spaces[spaceId]
    if (space === undefined) return false
    const cleanRel = normalizePosixPath(relPath).replace(/^\/+/, '')
    if (space.files[cleanRel] !== undefined) return true
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const lower = cleanRel.toLowerCase()
      return Object.keys(space.files).some(key => key.toLowerCase() === lower)
    }
    return false
  }

  export function searchFiles(ctx: SyncEngineHost, query: string, limit = 50, spaceId?: string, pathPrefix?: string): KnowledgeEntryItem[] {
    const ledger = ctx.readLedgerSync()
    const q = query.trim().toLowerCase()
    const cleanPrefix = pathPrefix !== undefined && pathPrefix.trim() !== ''
      ? normalizePosixPath(pathPrefix.trim()).replace(/^\/+|\/+$/g, '').toLowerCase()
      : ''
    const out: KnowledgeEntryItem[] = []
    for (const space of Object.values(ledger.spaces)) {
      if (spaceId !== undefined && spaceId !== '' && space.id !== spaceId) continue
      const candidates: Array<{ item: { id: string; relPath: string; sizeBytes: number; version: number; docRevision?: number; mimeType: string; sha256: string; mtimeMs?: number }; synced: boolean }> = [
        ...Object.values(space.files).map(item => ({ item, synced: true })),
        ...Object.values(space.deferredFiles ?? {}).map(item => ({ item, synced: false })),
      ]
      for (const { item: file, synced } of candidates) {
        if (cleanPrefix !== '') {
          const lowerRel = file.relPath.toLowerCase()
          if (lowerRel !== cleanPrefix && !lowerRel.startsWith(cleanPrefix + '/')) continue
        }
        const haystack = (space.slug + '/' + file.relPath).toLowerCase()
        if (q !== '' && !haystack.includes(q)) continue
        out.push({
          kind: 'file',
          id: file.id,
          spaceId: space.id,
          slug: space.slug,
          relPath: file.relPath,
          absPath: normalizePosixPath(join(ctx.knowledgeDir, space.slug, file.relPath)),
          name: file.relPath.split('/').at(-1) ?? file.relPath,
          sizeBytes: file.sizeBytes,
          version: file.version,
          ...(file.docRevision !== undefined ? { docRevision: file.docRevision } : {}),
          mimeType: file.mimeType,
          sha256: file.sha256,
          ...(file.mtimeMs !== undefined ? { mtimeMs: file.mtimeMs } : {}),
          synced,
        })
        if (out.length >= limit) return out
      }
    }
    return out
  }

  export async function searchServer(ctx: SyncEngineHost, 
    query: string,
    options?: { spaceId?: string; pathPrefix?: string; limit?: number; signal?: AbortSignal },
  ): Promise<KnowledgeServerSearchHit[]> {
    const trimmed = query.trim()
    if (trimmed === '') return []
    const params = new URLSearchParams({ q: trimmed })
    if (options?.spaceId !== undefined && options.spaceId.trim() !== '') {
      params.set('spaceId', options.spaceId.trim())
    }
    if (options?.pathPrefix !== undefined && options.pathPrefix.trim() !== '') {
      params.set('pathPrefix', options.pathPrefix.trim())
    }
    if (options?.limit !== undefined && Number.isFinite(options.limit)) {
      params.set('limit', String(Math.max(1, Math.min(50, Math.floor(options.limit)))))
    }
    try {
      const res = await ctx.fetchWithAuth(`/v1/knowledge/search?${params.toString()}`, { method: 'GET' }, options?.signal)
      if (!res.ok) {
        await ctx.cancelBody(res)
        return []
      }
      const payload = await readJsonCapped<{ results?: KnowledgeServerSearchHit[] }>(res, JSON_META_MAX_BYTES, 'knowledge search')
      return Array.isArray(payload.results) ? payload.results : []
    } catch (searchErr) {
      if (options?.signal?.aborted === true || isAbortError(searchErr)) {
        throw searchErr
      }
      // Offline or older server without `/v1/knowledge/search` degrades cleanly to local search.
      return []
    }
  }

  export async function searchFilesFused(ctx: SyncEngineHost, query: string, limit = 50, spaceId?: string, signal?: AbortSignal): Promise<KnowledgeEntryItem[]> {
    const cap = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 50
    const localHits = ctx.searchFiles(query, cap, spaceId)
    const trimmed = query.trim()
    if (trimmed === '') return localHits
    const serverHits = await ctx.searchServer(trimmed, {
      ...(spaceId !== undefined && spaceId !== '' ? { spaceId } : {}),
      limit: Math.min(50, cap),
      ...(signal !== undefined ? { signal } : {}),
    })
    if (serverHits.length === 0) return localHits
    const byKey = new Map<string, KnowledgeEntryItem>()
    for (const item of localHits) {
      byKey.set(`${item.spaceId}\0${item.relPath.toLowerCase()}`, item)
    }
    const ledger = ctx.readLedgerSync()
    const mergedSynced: KnowledgeEntryItem[] = [...localHits]
    const mergedUnsynced: KnowledgeEntryItem[] = []
    for (const hit of serverHits) {
      const key = `${hit.spaceId}\0${hit.relPath.toLowerCase()}`
      const existing = byKey.get(key)
      if (existing !== undefined) {
        if (hit.snippet !== '' && existing.snippet === undefined) {
          existing.snippet = hit.snippet
        }
        if (existing.docRevision === undefined && typeof hit.docRevision === 'number') {
          existing.docRevision = hit.docRevision
        }
        continue
      }
      if (!isValidSlug(hit.spaceSlug)) continue
      let safeRelPath: string
      try {
        safeRelPath = ctx.normalizeSafeRelPath(hit.relPath)
      } catch (_unsafeHitPath) {
        continue
      }
      if (safeRelPath === '') continue
      const absCandidate = join(ctx.knowledgeDir, hit.spaceSlug, safeRelPath)
      if (!isInsideDir(ctx.knowledgeDir, absCandidate)) continue
      const isSynced = ctx.isDocumentSyncedLocally(hit.spaceId, safeRelPath)
      const ledgerSpace = ledger.spaces[hit.spaceId]
      const ledgerFile = ledgerSpace !== undefined
        ? Object.values(ledgerSpace.files).find((f) => f.id === hit.documentId || f.relPath.toLowerCase() === safeRelPath.toLowerCase())
        : undefined
      const resolvedDocRevision = typeof hit.docRevision === 'number'
        ? hit.docRevision
        : ledgerFile?.docRevision
      const entry: KnowledgeEntryItem = {
        kind: 'file',
        id: hit.documentId,
        spaceId: hit.spaceId,
        slug: hit.spaceSlug,
        relPath: safeRelPath,
        absPath: normalizePosixPath(absCandidate),
        name: safeRelPath.split('/').at(-1) ?? safeRelPath,
        sizeBytes: hit.sizeBytes,
        version: hit.version,
        ...(resolvedDocRevision !== undefined ? { docRevision: resolvedDocRevision } : {}),
        mimeType: hit.mimeType,
        sha256: hit.sha256,
        ...(hit.snippet !== '' ? { snippet: hit.snippet } : {}),
        synced: isSynced,
      }
      byKey.set(key, entry)
      if (isSynced) mergedSynced.push(entry)
      else mergedUnsynced.push(entry)
    }
    return [...mergedSynced, ...mergedUnsynced].slice(0, cap)
  }

  export async function readDocumentOnDemand(ctx: SyncEngineHost, params: {
    spaceId: string
    relPath: string
    maxChars?: number
    offsetBytes?: number
    materializeOnly?: boolean
    signal?: AbortSignal
  }): Promise<KnowledgeOnDemandDocument> {
    if (ctx.disposed) throw new Error('knowledge sync engine disposed')
    if (params.signal?.aborted === true) {
      throw abortReasonError(params.signal)
    }
    const resolvedId = ctx.resolveSpaceId(params.spaceId)
    const space = ctx.snapshot.spaces.find(s => s.id === resolvedId)
    if (space === undefined) throw new Error('kb_forbidden')
    const relPath = ctx.normalizeSafeRelPath(params.relPath)
    const maxChars = params.maxChars !== undefined && Number.isFinite(params.maxChars)
      ? Math.max(256, Math.min(128_000, Math.floor(params.maxChars)))
      : 32_000
    const offsetBytes = params.offsetBytes !== undefined && Number.isFinite(params.offsetBytes)
      ? Math.max(0, Math.floor(params.offsetBytes))
      : 0
    const materializeOnly = params.materializeOnly === true

    const ledger = ctx.readLedgerSync()
    const ledSpace = ledger.spaces[space.id]
    const ledFile = ledSpace?.files[relPath]
    if (ledFile !== undefined) {
      const localAbs = ctx.safeSpaceFilePath(space.slug, relPath)
      const spaceRoot = resolve(ctx.knowledgeDir, space.slug)
      const statInfo = await lstat(localAbs).catch(() => undefined)
      let localConfined = false
      if (statInfo !== undefined && !statInfo.isSymbolicLink() && statInfo.isFile()) {
        try {
          localConfined = isInsideDir(realpathSync(spaceRoot), realpathSync(localAbs))
        } catch (_realErr) {
          localConfined = false
        }
      }
      if (localConfined && materializeOnly && statInfo !== undefined) {
        return {
          spaceId: space.id,
          slug: space.slug,
          relPath,
          localPath: normalizePosixPath(localAbs),
          synced: true,
          mimeType: ledFile.mimeType || 'application/octet-stream',
          sizeBytes: statInfo.size,
          version: ledFile.version,
          content: '',
          truncated: false,
          isBinary: isBinaryDocument(Buffer.alloc(0), ledFile.mimeType || 'application/octet-stream', relPath),
        }
      }
      const localRead = localConfined
        ? await ctx.readCachedOnDemandSlice(localAbs, offsetBytes, PREVIEW_TEXT_MAX_BYTES, spaceRoot)
        : undefined
      if (localRead !== undefined) {
        const signalAfterRead = params.signal
        if (ctx.disposed || signalAfterRead?.aborted === true) {
          throw signalAfterRead?.aborted === true ? abortReasonError(signalAfterRead) : new Error('aborted')
        }
        const mimeType = ledFile.mimeType || 'application/octet-stream'
        const isBinary = isBinaryDocument(localRead.bytes, mimeType, relPath)
        const clampedOffset = Math.min(offsetBytes, localRead.totalSize)
        const decoded = isBinary
          ? { content: '', truncated: false, readBytes: localRead.bytes.byteLength }
          : decodePagedUtf8Slice(localRead.bytes, clampedOffset, localRead.totalSize, maxChars)
        return {
          spaceId: space.id,
          slug: space.slug,
          relPath,
          localPath: normalizePosixPath(localAbs),
          synced: true,
          mimeType,
          sizeBytes: localRead.totalSize,
          version: ledFile.version,
          content: decoded.content,
          truncated: decoded.truncated,
          isBinary,
          offsetBytes: clampedOffset,
          readBytes: decoded.readBytes,
        }
      }
    }

    const dedupeKey = `${space.id}\0${relPath}`
    const ensureOnDemandCached = (): Promise<OnDemandFetchResult> => {
      const existingFlight = ctx.inFlightOnDemandByKey.get(dedupeKey)
      if (existingFlight !== undefined) return existingFlight
      const disposeSignal = ctx.disposeAbort.signal
      const deferredEntry = ledSpace?.deferredFiles?.[relPath]
      const created = (async (): Promise<OnDemandFetchResult> => {
        let entry: { relPath: string; mimeType: string; sha256: string; sizeBytes: number; version?: number } | undefined = deferredEntry
        if (entry === undefined) {
          const cachedManifest = await ctx.getOptionalSpaceManifest(space, disposeSignal)
          if (ctx.disposed || disposeSignal.aborted) throw new Error('aborted')
          entry = cachedManifest.docsByRelPath.get(relPath)
        }
        if (entry === undefined) throw new Error('document not found')
        const meta: PreviewErrorMeta = { mimeType: entry.mimeType, sizeBytes: entry.sizeBytes, version: entry.version }
        if (entry.sizeBytes > MAX_PROTOCOL_FILE_BYTES) throw createTooLargeError(meta)
        const mimeType = entry.mimeType || 'application/octet-stream'
        const safeSpaceDir = join(ctx.onDemandCacheDir, space.id.replace(/[^a-zA-Z0-9_-]/g, '_'))
        const rawBase = relPath.split('/').at(-1) ?? 'document.bin'
        const safeBase = rawBase.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_').slice(0, 96) || 'document.bin'
        const cachedPath = join(safeSpaceDir, `${entry.sha256.slice(0, 16)}-${safeBase}`)
        if (!isInsideDir(ctx.onDemandCacheDir, cachedPath)) throw new Error('invalid on-demand cache path')

        // Reuse validated local on-demand file when SHA-256 matches, skipping redundant blob downloads.
        ctx.pinOnDemandPath(cachedPath)
        try {
          const existingInfo = await lstat(cachedPath).catch(() => undefined)
          if (
            existingInfo !== undefined
            && !existingInfo.isSymbolicLink()
            && existingInfo.isFile()
            && existingInfo.size === entry.sizeBytes
            && isValidSha256(entry.sha256)
          ) {
            const digest = await sha256File(cachedPath).catch(() => '')
            if (digest === entry.sha256) {
              const sample = await ctx.readCachedOnDemandPrefix(cachedPath, PREVIEW_TEXT_MAX_BYTES, ctx.onDemandCacheDir)
              if (sample !== undefined) {
                ctx.touchOnDemandCachePath(cachedPath)
                if (ctx.disposed || disposeSignal.aborted) throw new Error('aborted')
                return {
                  spaceId: space.id,
                  slug: space.slug,
                  relPath: entry.relPath,
                  localPath: normalizePosixPath(cachedPath),
                  mimeType,
                  sizeBytes: entry.sizeBytes,
                  ...(entry.version !== undefined ? { version: entry.version } : {}),
                  sample,
                  totalBytes: entry.sizeBytes,
                }
              }
            }
          }
        } finally {
          ctx.unpinOnDemandPath(cachedPath)
        }

        ensureSafeParentDirectories(ctx.onDemandCacheDir, cachedPath, true)
        const dlTmp = `${cachedPath}.${randomBytes(4).toString('hex')}.tmp`
        try {
          await downloadBlobRangeToTempFile(ctx, entry.sha256, entry.sizeBytes, dlTmp, disposeSignal)
        } catch (error) {
          await makeWritableAndRemove(dlTmp).catch(() => undefined)
          throw error
        }
        if (ctx.disposed || disposeSignal.aborted) {
          await makeWritableAndRemove(dlTmp).catch(() => undefined)
          throw new Error('aborted')
        }

        const writeOp = ctx.onDemandWriteChain.then(async () => {
          if (ctx.disposed || disposeSignal.aborted) {
            await makeWritableAndRemove(dlTmp).catch(() => undefined)
            return
          }
          ensureSafeParentDirectories(ctx.onDemandCacheDir, cachedPath, true)
          await ctx.pruneOnDemandCache(entry.sizeBytes)
          const curInfo = await lstat(cachedPath).catch(() => undefined)
          if (curInfo !== undefined && !curInfo.isSymbolicLink() && curInfo.isFile() && curInfo.size === entry.sizeBytes) {
            const existingDigest = await sha256File(cachedPath).catch(() => '')
            if (existingDigest === entry.sha256) {
              await makeReadOnly(cachedPath)
              ctx.touchOnDemandCachePath(cachedPath)
              await makeWritableAndRemove(dlTmp).catch(() => undefined)
              return
            }
          }
          if (curInfo?.isSymbolicLink()) {
            await removeSymlinkOrJunction(cachedPath).catch(() => undefined)
          } else if (curInfo?.isDirectory()) {
            await makeWritableAndRemove(dlTmp).catch(() => undefined)
            throw new Error('on-demand cache path is a directory')
          } else if (curInfo !== undefined && process.platform === 'win32') {
            await chmod(cachedPath, 0o644).catch(() => undefined)
          }
          if (process.platform !== 'win32') {
            await makeReadOnly(dlTmp)
          }
          try {
            await renameWithRetry(dlTmp, cachedPath)
          } catch (error) {
            await makeWritableAndRemove(dlTmp).catch(() => undefined)
            throw error
          }
          if (process.platform === 'win32') {
            await makeReadOnly(cachedPath)
          }
          ctx.touchOnDemandCachePath(cachedPath)
        })
        ctx.onDemandWriteChain = writeOp.catch(() => undefined)
        await writeOp
        if (ctx.disposed || disposeSignal.aborted) throw new Error('aborted')

        ctx.pinOnDemandPath(cachedPath)
        let sample: Buffer | undefined
        try {
          ctx.touchOnDemandCachePath(cachedPath)
          sample = await ctx.readCachedOnDemandPrefix(cachedPath, PREVIEW_TEXT_MAX_BYTES, ctx.onDemandCacheDir)
        } finally {
          ctx.unpinOnDemandPath(cachedPath)
        }
        return {
          spaceId: space.id,
          slug: space.slug,
          relPath: entry.relPath,
          localPath: normalizePosixPath(cachedPath),
          mimeType,
          sizeBytes: entry.sizeBytes,
          ...(entry.version !== undefined ? { version: entry.version } : {}),
          sample: sample ?? Buffer.alloc(0),
          totalBytes: entry.sizeBytes,
        }
      })()
      ctx.inFlightOnDemand.add(created)
      ctx.inFlightOnDemandByKey.set(dedupeKey, created)
      void created.finally(() => {
        ctx.inFlightOnDemand.delete(created)
        if (ctx.inFlightOnDemandByKey.get(dedupeKey) === created) {
          ctx.inFlightOnDemandByKey.delete(dedupeKey)
        }
      }).catch(() => undefined)
      return created
    }

    let shared = await waitWithAbort(ensureOnDemandCached(), params.signal)
    const signalAfterFlight = params.signal
    if (ctx.disposed || signalAfterFlight?.aborted === true) {
      throw signalAfterFlight?.aborted === true ? abortReasonError(signalAfterFlight) : new Error('aborted')
    }
    ctx.touchOnDemandCachePath(shared.localPath)
    if (materializeOnly) {
      return {
        spaceId: shared.spaceId,
        slug: shared.slug,
        relPath: shared.relPath,
        localPath: shared.localPath,
        synced: false,
        mimeType: shared.mimeType,
        sizeBytes: shared.sizeBytes,
        ...(shared.version !== undefined ? { version: shared.version } : {}),
        content: '',
        truncated: false,
        isBinary: isBinaryDocument(shared.sample, shared.mimeType, shared.relPath),
      }
    }
    let sliceBytes = shared.sample
    let clampedOffset = 0
    if (offsetBytes > 0) {
      const readPinnedSlice = async (targetPath: string): Promise<{ bytes: Buffer; totalSize: number } | undefined> => {
        ctx.pinOnDemandPath(targetPath)
        try {
          ctx.touchOnDemandCachePath(targetPath)
          return await ctx.readCachedOnDemandSlice(targetPath, offsetBytes, PREVIEW_TEXT_MAX_BYTES, ctx.onDemandCacheDir)
        } finally {
          ctx.unpinOnDemandPath(targetPath)
        }
      }
      let sliced = await readPinnedSlice(shared.localPath)
      if (sliced === undefined) {
        shared = await waitWithAbort(ensureOnDemandCached(), params.signal)
        const signalAfterRefetch = params.signal
        if (ctx.disposed || signalAfterRefetch?.aborted === true) {
          throw signalAfterRefetch?.aborted === true ? abortReasonError(signalAfterRefetch) : new Error('aborted')
        }
        sliced = await readPinnedSlice(shared.localPath)
        if (sliced === undefined) throw new Error('on-demand cached document unavailable')
      }
      sliceBytes = sliced.bytes
      clampedOffset = Math.min(offsetBytes, sliced.totalSize)
    }
    const isBinary = isBinaryDocument(shared.sample, shared.mimeType, shared.relPath)
    const decoded = isBinary
      ? { content: '', truncated: false, readBytes: sliceBytes.byteLength }
      : decodePagedUtf8Slice(sliceBytes, clampedOffset, shared.totalBytes, maxChars)
    return {
      spaceId: shared.spaceId,
      slug: shared.slug,
      relPath: shared.relPath,
      localPath: shared.localPath,
      synced: false,
      mimeType: shared.mimeType,
      sizeBytes: shared.sizeBytes,
      ...(shared.version !== undefined ? { version: shared.version } : {}),
      content: decoded.content,
      truncated: decoded.truncated,
      isBinary,
      offsetBytes: clampedOffset,
      readBytes: decoded.readBytes,
    }
  }

  export async function listSpaceTree(ctx: SyncEngineHost, spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceTree> {
    const space = ctx.snapshot.spaces.find(s => s.id === spaceId)
    if (space === undefined) throw new Error('kb_forbidden')
    try {
      const manifest = await ctx.fetchManifest(spaceId, signal)
      const folders = normalizeFolderList(manifest.folders)
      ctx.updateSpaceState(space.id, { folders: folders.length > 0 ? folders : undefined })
      const documents = (manifest.documents ?? [])
        .map((doc): KnowledgeDocumentItem => ({
          id: doc.id,
          spaceId: space.id,
          slug: manifest.slug || space.slug,
          relPath: doc.relPath,
          name: doc.relPath.split('/').at(-1) ?? doc.relPath,
          title: doc.title || (doc.relPath.split('/').at(-1) ?? doc.relPath),
          sizeBytes: doc.sizeBytes,
          version: doc.version,
          ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
          mimeType: doc.mimeType,
          sha256: doc.sha256,
          updatedAt: doc.updatedAt,
          tags: Array.isArray(doc.tags) ? doc.tags : [],
        }))
        .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
      return { documents, folders }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof Error && error.name === 'AbortError') throw error
      const status = (error as { status?: number }).status
      if (status === 401 || status === 403) throw error
      const ledSpace = ctx.readLedgerSync().spaces[spaceId]
      const deferredList = Object.values(ledSpace?.deferredFiles ?? {})
      if (ledSpace !== undefined && (Object.keys(ledSpace.files).length > 0 || deferredList.length > 0 || (ledSpace.folders?.length ?? 0) > 0)) {
        const toDocItem = (
          file: { id: string; relPath: string; sizeBytes: number; version: number; docRevision?: number; mimeType: string; sha256: string },
          updatedAt: string,
        ): KnowledgeDocumentItem => ({
          id: file.id,
          spaceId: space.id,
          slug: space.slug,
          relPath: file.relPath,
          name: file.relPath.split('/').at(-1) ?? file.relPath,
          title: file.relPath.split('/').at(-1) ?? file.relPath,
          sizeBytes: file.sizeBytes,
          version: file.version,
          ...(file.docRevision !== undefined ? { docRevision: file.docRevision } : {}),
          mimeType: file.mimeType,
          sha256: file.sha256,
          updatedAt,
          tags: [],
        })
        const documents = [
          ...Object.values(ledSpace.files).map(f => toDocItem(f, Number.isFinite(f.mtimeMs) ? new Date(f.mtimeMs).toISOString() : new Date(0).toISOString())),
          ...deferredList.map(d => toDocItem(d, d.updatedAt ?? new Date(0).toISOString())),
        ].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
        return { documents, folders: normalizeFolderList(ledSpace.folders) }
      }
      throw error
    }
  }

  export async function listSpaceDocuments(ctx: SyncEngineHost, spaceId: string, signal?: AbortSignal): Promise<KnowledgeDocumentItem[]> {
    const tree = await ctx.listSpaceTree(spaceId, signal)
    return tree.documents
  }

  export async function resolveDocumentSource(ctx: SyncEngineHost, 
    space: KnowledgeSpaceState,
    relPath: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ meta: { relPath: string; fileName: string; mimeType: string; sizeBytes: number; version?: number; sha256: string }; bytes: Buffer }> {
    const ledger = ctx.readLedgerSync()
    const ledSpace = ledger.spaces[space.id]
    const ledFile = ledSpace !== undefined ? ledSpace.files[relPath] : undefined
    if (ledFile !== undefined) {
      const meta: PreviewErrorMeta = { mimeType: ledFile.mimeType, sizeBytes: ledFile.sizeBytes, version: ledFile.version }
      if (ledFile.sizeBytes > maxBytes) {
        throw createTooLargeError(meta)
      }
      const localBytes = await ctx.readLocalSpaceFile(space.slug, relPath, maxBytes)
      if (localBytes !== undefined) {
        return {
          meta: {
            relPath,
            fileName: relPath.split('/').at(-1) ?? relPath,
            mimeType: ledFile.mimeType || 'application/octet-stream',
            sizeBytes: localBytes.byteLength,
            version: ledFile.version,
            sha256: ledFile.sha256,
          },
          bytes: localBytes,
        }
      }
      const remoteBytes = await ctx.fetchBlobBytes(ledFile.sha256, maxBytes, signal, meta)
      return {
        meta: {
          relPath,
          fileName: relPath.split('/').at(-1) ?? relPath,
          mimeType: ledFile.mimeType || 'application/octet-stream',
          sizeBytes: remoteBytes.byteLength,
          version: ledFile.version,
          sha256: ledFile.sha256,
        },
        bytes: remoteBytes,
      }
    }
    const manifest = await ctx.fetchManifest(space.id, signal)
    const entry = (manifest.documents ?? []).find(doc => doc.relPath === relPath)
    if (entry === undefined) throw new Error('document not found')
    const meta: PreviewErrorMeta = { mimeType: entry.mimeType, sizeBytes: entry.sizeBytes, version: entry.version }
    if (entry.sizeBytes > maxBytes) {
      throw createTooLargeError(meta)
    }
    const remoteBytes = await ctx.fetchBlobBytes(entry.sha256, maxBytes, signal, meta)
    return {
      meta: {
        relPath: entry.relPath,
        fileName: entry.relPath.split('/').at(-1) ?? entry.relPath,
        mimeType: entry.mimeType || 'application/octet-stream',
        sizeBytes: remoteBytes.byteLength,
        version: entry.version,
        sha256: entry.sha256,
      },
      bytes: remoteBytes,
    }
  }

  export async function previewDocument(ctx: SyncEngineHost, spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
    const space = ctx.snapshot.spaces.find(s => s.id === spaceId)
    if (space === undefined) throw new Error('kb_forbidden')
    const relPath = ctx.normalizeSafeRelPath(rawRelPath)
    const fileName = relPath.split('/').at(-1) ?? relPath
    const dot = fileName.lastIndexOf('.')
    const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : ''
    const ledSpace = ctx.readLedgerSync().spaces[spaceId]
    const ledgerEntry = ledSpace?.files[relPath] ?? ledSpace?.deferredFiles?.[relPath]
    const buildUnsupported = (mimeType: string, sizeBytes: number, version: number | undefined, reason: 'too_large' | 'binary'): KnowledgeDocumentPreview => ({
      kind: 'unsupported',
      fileName,
      relPath,
      mimeType,
      sizeBytes,
      ...(version !== undefined ? { version } : {}),
      reason,
    })
    const metaFromError = (error: unknown, fallbackMime: string): { mimeType: string; sizeBytes: number; version?: number } => {
      const meta = (error as { meta?: PreviewErrorMeta }).meta
      return {
        mimeType: meta?.mimeType ?? ledgerEntry?.mimeType ?? fallbackMime,
        sizeBytes: meta?.sizeBytes ?? ledgerEntry?.sizeBytes ?? 0,
        version: meta?.version ?? ledgerEntry?.version,
      }
    }

    const resolveBinaryMeta = async (): Promise<{ sizeBytes: number; version?: number } | undefined> => {
      if (ledgerEntry !== undefined) return { sizeBytes: ledgerEntry.sizeBytes, version: ledgerEntry.version }
      const manifest = await ctx.getOptionalSpaceManifest(space, signal ?? ctx.disposeAbort.signal)
      const doc = manifest.docsByRelPath.get(relPath)
      return doc !== undefined ? { sizeBytes: doc.sizeBytes, version: doc.version } : undefined
    }

    const previewBinaryKind = async (
      kind: 'pdf' | 'image',
      mime: string,
      maxTicketBytes: number,
      legacyFallbackMaxBytes: number,
      matchesMagic: (bytes: Buffer) => boolean,
    ): Promise<KnowledgeDocumentPreview> => {
      const binMeta = await resolveBinaryMeta()
      if (binMeta !== undefined) {
        const viaTicket = await tryPreviewBinaryViaTicket(ctx, space, relPath, fileName, kind, mime, binMeta.sizeBytes, binMeta.version, maxTicketBytes, signal)
        if (viaTicket !== undefined) return viaTicket
      }
      try {
        const { meta, bytes } = await ctx.resolveDocumentSource(space, relPath, legacyFallbackMaxBytes, signal)
        if (!matchesMagic(bytes)) return buildUnsupported(meta.mimeType, meta.sizeBytes, meta.version, 'binary')
        return {
          kind,
          fileName: meta.fileName,
          relPath: meta.relPath,
          mimeType: mime,
          sizeBytes: meta.sizeBytes,
          ...(meta.version !== undefined ? { version: meta.version } : {}),
          dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          const info = metaFromError(error, mime)
          const viaTicket = await tryPreviewBinaryViaTicket(ctx, space, relPath, fileName, kind, mime, info.sizeBytes, info.version, maxTicketBytes, signal)
          if (viaTicket !== undefined) return viaTicket
          return buildUnsupported(info.mimeType, info.sizeBytes, info.version, 'too_large')
        }
        throw error
      }
    }

    if (ext === '.pdf') {
      return previewBinaryKind('pdf', 'application/pdf', PREVIEW_PDF_MAX_BYTES, LEGACY_FALLBACK_PDF_MAX_BYTES, matchesPdfMagic)
    }

    const imageMime = PREVIEW_IMAGE_MIMES[ext]
    if (imageMime !== undefined) {
      return previewBinaryKind('image', imageMime, PREVIEW_IMAGE_MAX_BYTES, LEGACY_FALLBACK_IMAGE_MAX_BYTES, bytes => matchesImageMagic(ext, bytes))
    }

    if (PREVIEW_TEXT_EXTS.has(ext) || ext === '') {
      try {
        const { meta, bytes } = await ctx.resolveDocumentSource(space, relPath, PREVIEW_TEXT_MAX_BYTES, signal)
        const text = bytes.toString('utf8')
        const kind: KnowledgeDocumentPreview['kind'] = (ext === '.md' || ext === '.markdown')
          ? 'markdown'
          : (ext === '.csv' || ext === '.tsv')
            ? 'csv'
            : 'text'
        return {
          kind,
          fileName: meta.fileName,
          relPath: meta.relPath,
          mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes,
          ...(meta.version !== undefined ? { version: meta.version } : {}),
          text,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          return previewLargeTextPrefix(ctx, space, relPath, ext, signal)
        }
        throw error
      }
    }

    if (ledgerEntry !== undefined) {
      return buildUnsupported(ledgerEntry.mimeType || 'application/octet-stream', ledgerEntry.sizeBytes, ledgerEntry.version, 'binary')
    }
    const manifest = await ctx.fetchManifest(space.id, signal)
    const entry = (manifest.documents ?? []).find(doc => doc.relPath === relPath)
    if (entry === undefined) throw new Error('document not found')
    return buildUnsupported(entry.mimeType || 'application/octet-stream', entry.sizeBytes, entry.version, 'binary')
  }

  export async function downloadDocument(ctx: SyncEngineHost, spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
    const space = ctx.snapshot.spaces.find(s => s.id === spaceId)
    if (space === undefined) throw new Error('kb_forbidden')
    const relPath = ctx.normalizeSafeRelPath(rawRelPath)
    const { meta, bytes } = await ctx.resolveDocumentSource(space, relPath, DOWNLOAD_RPC_MAX_BYTES, signal)
    return {
      fileName: meta.fileName,
      relPath: meta.relPath,
      mimeType: meta.mimeType,
      sizeBytes: meta.sizeBytes,
      base64: bytes.toString('base64'),
    }
  }

  export async function previewSubmission(ctx: SyncEngineHost, submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/preview`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    const relPath = decodeHeaderValue(res.headers.get('x-kb-rel-path')) ?? submissionId
    const fileName = relPath.split('/').at(-1) ?? relPath
    const headerSize = Number(res.headers.get('x-kb-size-bytes') ?? '0')
    const declaredSize = Number.isFinite(headerSize) && headerSize >= 0 ? headerSize : 0
    const mimeHeader = res.headers.get('x-kb-mime-type') ?? res.headers.get('content-type') ?? 'application/octet-stream'
    const mimeBase = mimeHeader.split(';')[0]?.trim().toLowerCase() ?? 'application/octet-stream'

    if (res.status === 413 || res.status === 415) {
      await ctx.cancelBody(res)
      return {
        kind: 'unsupported',
        fileName,
        relPath,
        mimeType: mimeBase,
        sizeBytes: declaredSize,
        reason: res.status === 413 ? 'too_large' : 'binary',
      }
    }
    if (!res.ok) {
      throw new Error(await extractErrorMessage(res, 'preview submission failed'))
    }

    const contentType = (res.headers.get('content-type') ?? mimeBase).split(';')[0]?.trim().toLowerCase() ?? 'application/octet-stream'
    const dot = fileName.lastIndexOf('.')
    const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : ''

    if (contentType === 'application/pdf' || ext === '.pdf') {
      try {
        const bytes = await readBinaryCapped(res, PREVIEW_PDF_MAX_BYTES)
        if (!matchesPdfMagic(bytes)) {
          return { kind: 'unsupported', fileName, relPath, mimeType: contentType, sizeBytes: bytes.byteLength, reason: 'binary' }
        }
        return {
          kind: 'pdf',
          fileName,
          relPath,
          mimeType: 'application/pdf',
          sizeBytes: bytes.byteLength,
          dataUrl: `data:application/pdf;base64,${bytes.toString('base64')}`,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          return { kind: 'unsupported', fileName, relPath, mimeType: 'application/pdf', sizeBytes: declaredSize, reason: 'too_large' }
        }
        throw error
      }
    }

    const imageMime = PREVIEW_IMAGE_MIMES[ext] ?? (contentType.startsWith('image/') && contentType !== 'image/svg+xml' ? contentType : undefined)
    if (imageMime !== undefined) {
      try {
        const bytes = await readBinaryCapped(res, PREVIEW_IMAGE_MAX_BYTES)
        return {
          kind: 'image',
          fileName,
          relPath,
          mimeType: imageMime,
          sizeBytes: bytes.byteLength,
          dataUrl: `data:${imageMime};base64,${bytes.toString('base64')}`,
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'kb_file_too_large') {
          return { kind: 'unsupported', fileName, relPath, mimeType: imageMime, sizeBytes: declaredSize, reason: 'too_large' }
        }
        throw error
      }
    }

    try {
      const bytes = await readBinaryCapped(res, PREVIEW_TEXT_MAX_BYTES)
      const text = bytes.toString('utf8')
      const kind: KnowledgeDocumentPreview['kind'] = (ext === '.md' || ext === '.markdown')
        ? 'markdown'
        : (ext === '.csv' || ext === '.tsv')
          ? 'csv'
          : 'text'
      return {
        kind,
        fileName,
        relPath,
        mimeType: contentType,
        sizeBytes: bytes.byteLength,
        text,
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'kb_file_too_large') {
        return { kind: 'unsupported', fileName, relPath, mimeType: contentType, sizeBytes: declaredSize, reason: 'too_large' }
      }
      throw error
    }
  }

  export async function stageSubmissionForOpen(ctx: SyncEngineHost, submissionId: string, signal?: AbortSignal): Promise<KnowledgeStagedSubmissionFile> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/download`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'download submission failed'))
    const relPath = decodeHeaderValue(res.headers.get('x-kb-rel-path')) ?? submissionId
    const rawFileName = relPath.split('/').at(-1) ?? 'submission.bin'
    const sanitizedRaw = rawFileName.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_') || 'submission.bin'
    const lastDot = sanitizedRaw.lastIndexOf('.')
    const hasExt = lastDot > 0 && lastDot < sanitizedRaw.length - 1 && (sanitizedRaw.length - lastDot) <= 24
    const ext = hasExt ? sanitizedRaw.slice(lastDot) : ''
    const stemLimit = Math.max(1, 120 - ext.length)
    const baseFileName = hasExt
      ? `${sanitizedRaw.slice(0, lastDot).slice(0, stemLimit)}${ext}`
      : sanitizedRaw.slice(0, 120)
    const safeDirectOpen = isSafeDirectOpenExtension(baseFileName) && isSafeDirectOpenExtension(rawFileName)
    const safeFileName = safeDirectOpen ? baseFileName : `${baseFileName}.download`
    const safeId = submissionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
    const stagedPath = join(ctx.reviewCacheDir, `${safeId}-${safeFileName}`)
    if (!isInsideDir(ctx.reviewCacheDir, stagedPath)) {
      await ctx.cancelBody(res)
      throw new Error('invalid submission filename')
    }
    try {
      ensureSafeParentDirectories(ctx.reviewCacheDir, stagedPath, true)
    } catch (error) {
      await ctx.cancelBody(res)
      throw error
    }
    const existing = await lstat(stagedPath).catch(() => undefined)
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        await removeSymlinkOrJunction(stagedPath)
      } else if (existing.isDirectory()) {
        await ctx.cancelBody(res)
        throw new Error('invalid submission filename')
      }
    }
    const tmpPath = `${stagedPath}.${randomBytes(6).toString('hex')}.tmp`
    const { sizeBytes } = await streamResponseToTempFile(res, tmpPath, {
      maxBytes: MAX_PROTOCOL_FILE_BYTES,
      ...(signal !== undefined ? { signal } : {}),
    })
    ctx.pruneReviewCache(sizeBytes)
    try {
      await renameWithRetry(tmpPath, stagedPath)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
    return {
      path: normalizePosixPath(stagedPath),
      fileName: rawFileName,
      relPath,
      sizeBytes,
      safeDirectOpen,
    }
  }
