import type { CreateKnowledgeSpaceInput, KnowledgeCreationPolicy, KnowledgeDocumentDownload, KnowledgeFolderPermissionItem, KnowledgeOrgPickerData, KnowledgeSnapshot, KnowledgeSpaceMemberItem, KnowledgeSpaceMemberWriteItem, KnowledgeSpaceState, KnowledgeSubmissionView, UpdateKnowledgeSpaceInput } from '../shared/types.ts'
import { ensureSafeParentDirectories, makeReadOnly, makeWritableAndRemove, removeSymlinkOrJunction, renameWithRetry, sha256File } from './fs-store.ts'
import { CHUNKED_UPLOAD_THRESHOLD_BYTES, uploadFileChunked } from './chunked-upload.ts'
import { downloadBlobRangeToTempFile, MAX_PROTOCOL_FILE_BYTES } from './stream-download.ts'
import { CHANGES_PAGE_LIMIT, type ChangesPageResponse, createTooLargeError, CREDENTIAL_SETTLE_RETRY_MS, decodeHeaderValue, DOWNLOAD_RPC_MAX_BYTES, extractErrorMessage, FETCH_BLOB_TIMEOUT_MS, FETCH_DEFAULT_TIMEOUT_MS, FETCH_UPLOAD_TIMEOUT_MS, isReplayableBody, isSafeSize, isValidSha256, isValidSlug, JSON_META_MAX_BYTES, MANIFEST_MAX_BYTES, type ManifestDocumentEntry, type ManifestResponse, type PreviewErrorMeta, readBinaryCapped, readJsonCapped, SAFE_SPACE_ID_RE, type ServerSpaceSummaryResponse, type SyncEngineHost } from './sync-types.ts'
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, open } from 'node:fs/promises'
import { join } from 'node:path'

  export async function cancelBody(ctx: SyncEngineHost, res: Response): Promise<void> {
    if (res.body === null) return
    try {
      await res.body.cancel()
    } catch (_cancelErr) {
      // Ignore already-closed or errored streams during cleanup.
    }
  }

  export async function fetchWithAuth(ctx: SyncEngineHost, path: string, init: RequestInit, signal?: AbortSignal, timeoutMs = FETCH_DEFAULT_TIMEOUT_MS): Promise<Response> {
    let token = await ctx.resolveToken(ctx.credentialName)
    if (token === undefined || token === '') {
      // Allow credentials-local's watcher write-settle window (100ms) to finish before failing with 401.
      await ctx.waitForCredentialSettle(CREDENTIAL_SETTLE_RETRY_MS, signal)
      token = await ctx.resolveToken(ctx.credentialName)
    }
    if (token === undefined || token === '') {
      const error = new Error('knowledge credential missing') as Error & { status?: number }
      error.status = 401
      throw error
    }
    const send = (bearerToken: string): Promise<Response> => {
      const headers = new Headers(init.headers)
      headers.set('authorization', 'Bearer ' + bearerToken)
      const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
      const effectiveSignal = signal !== undefined && timeoutSignal !== undefined
        ? AbortSignal.any([signal, timeoutSignal])
        : (signal ?? timeoutSignal)
      return fetch(ctx.serverUrl + path, { ...init, headers, signal: effectiveSignal })
    }
    const first = await send(token)
    if (first.status === 401 && isReplayableBody(init.body)) {
      let refreshed: string | undefined
      try {
        await ctx.waitForCredentialSettle(CREDENTIAL_SETTLE_RETRY_MS, signal)
        refreshed = await ctx.resolveToken(ctx.credentialName)
      } catch (error) {
        await ctx.cancelBody(first)
        throw error
      }
      if (refreshed !== undefined && refreshed !== '' && refreshed !== token) {
        await ctx.cancelBody(first)
        return send(refreshed)
      }
    }
    return first
  }

  export function validateServerSpaceList(ctx: SyncEngineHost, rawSpaces: unknown[]): { ok: true; spaces: ServerSpaceSummaryResponse[] } | { ok: false; reason: string } {
    const validated: ServerSpaceSummaryResponse[] = []
    const seenIds = new Set<string>()
    const seenSlugs = new Set<string>()
    for (let i = 0; i < rawSpaces.length; i += 1) {
      const item = rawSpaces[i]
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, reason: `invalid space entry at index ${String(i)}` }
      }
      const rec = item as Record<string, unknown>
      const id = rec['id']
      const slug = rec['slug']
      const name = rec['name']
      const permission = rec['permission']
      const effectiveSync = rec['effectiveSyncMode'] ?? rec['syncPolicy']
      const subscribed = rec['subscribed']
      if (typeof id !== 'string' || !SAFE_SPACE_ID_RE.test(id)) {
        return { ok: false, reason: `invalid space id at index ${String(i)}` }
      }
      if (typeof slug !== 'string' || !isValidSlug(slug)) {
        return { ok: false, reason: `invalid space slug for ${id}` }
      }
      if (typeof name !== 'string' || name.trim() === '') {
        return { ok: false, reason: `invalid space name for ${id}` }
      }
      if (permission !== 'read' && permission !== 'maintain') {
        return { ok: false, reason: `invalid space permission for ${id}` }
      }
      if (effectiveSync !== 'auto' && effectiveSync !== 'optional') {
        return { ok: false, reason: `invalid syncPolicy for ${id}` }
      }
      if (typeof subscribed !== 'boolean') {
        return { ok: false, reason: `invalid subscribed flag for ${id}` }
      }
      if (seenIds.has(id)) {
        return { ok: false, reason: `duplicate space id ${id}` }
      }
      if (seenSlugs.has(slug)) {
        return { ok: false, reason: `duplicate space slug ${slug}` }
      }
      seenIds.add(id)
      seenSlugs.add(slug)
      validated.push(item as ServerSpaceSummaryResponse)
    }
    return { ok: true, spaces: validated }
  }

  export async function refreshCatalogFromServer(ctx: SyncEngineHost, 
    signal?: AbortSignal,
    options?: { soft?: boolean },
  ): Promise<{ ok: boolean; authError?: number; invalidCatalog?: boolean; error?: string }> {
    let res: Response
    try {
      res = await ctx.fetchWithAuth('/v1/knowledge/spaces', { method: 'GET' }, signal)
    } catch (error) {
      if (options?.soft === true) {
        const status = (error as { status?: number }).status
        if (status === 401 || status === 403) return { ok: false, authError: status }
        return { ok: false }
      }
      throw error
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        await ctx.cancelBody(res)
        if (options?.soft === true) return { ok: false, authError: res.status }
        const err = new Error(`refresh spaces failed (${res.status})`) as Error & { status?: number }
        err.status = res.status
        throw err
      }
      if (options?.soft === true) {
        await ctx.cancelBody(res)
        return { ok: false }
      }
      throw new Error(await extractErrorMessage(res, 'refresh spaces failed'))
    }
    let data: { spaces?: unknown; creationPolicy?: KnowledgeCreationPolicy; limits?: { maxFileBytes?: unknown; autoSyncMaxFileBytes?: unknown } }
    try {
      data = await readJsonCapped<{ spaces?: unknown; creationPolicy?: KnowledgeCreationPolicy; limits?: { maxFileBytes?: unknown; autoSyncMaxFileBytes?: unknown } }>(
        res,
        MANIFEST_MAX_BYTES,
        'knowledge spaces',
      )
    } catch (error) {
      if (options?.soft === true) return { ok: false, invalidCatalog: true, error: error instanceof Error ? error.message : String(error) }
      throw error
    }
    if (data === null || typeof data !== 'object' || !Array.isArray(data.spaces)) {
      if (options?.soft === true) return { ok: false, invalidCatalog: true, error: 'invalid knowledge spaces payload' }
      throw new Error('invalid knowledge spaces payload')
    }
    const checkedSpaces = ctx.validateServerSpaceList(data.spaces)
    if (!checkedSpaces.ok) {
      if (options?.soft === true) {
        return { ok: false, invalidCatalog: true, error: checkedSpaces.reason }
      }
      throw new Error(`invalid knowledge spaces payload: ${checkedSpaces.reason}`)
    }
    if (ctx.disposed || signal?.aborted === true) return { ok: false }
    if (data.limits !== null && typeof data.limits === 'object') {
      const nextMax = data.limits.maxFileBytes
      const nextAuto = data.limits.autoSyncMaxFileBytes
      if (typeof nextMax === 'number' && Number.isSafeInteger(nextMax) && nextMax >= 1024 && nextMax <= 524_288_000) {
        ctx.maxFileBytes = nextMax
      }
      if (typeof nextAuto === 'number' && Number.isSafeInteger(nextAuto) && nextAuto >= 1024 && nextAuto <= 524_288_000) {
        ctx.autoSyncMaxFileBytes = Math.min(ctx.maxFileBytes, nextAuto)
      } else {
        ctx.autoSyncMaxFileBytes = Math.min(ctx.maxFileBytes, ctx.autoSyncMaxFileBytes)
      }
      ctx.snapshot = {
        ...ctx.snapshot,
        maxFileBytes: ctx.maxFileBytes,
        limits: {
          maxFileBytes: ctx.maxFileBytes,
          autoSyncMaxFileBytes: ctx.autoSyncMaxFileBytes,
        },
      }
    }
    const disk = ctx.readDesiredCatalogFromDisk()
    const mapped = checkedSpaces.spaces.map(space => ctx.toDesiredSpaceSummary(space))
    for (const space of mapped) {
      if (ctx.subscriptionOverrides.get(space.id) === space.subscribed) {
        ctx.subscriptionOverrides.delete(space.id)
      }
    }
    ctx.serverCatalogOverlay = {
      baseDesiredHash: disk.hash,
      spaces: mapped,
      ...(data.creationPolicy !== undefined
        ? { creationPolicy: data.creationPolicy }
        : disk.creationPolicy !== undefined
          ? { creationPolicy: disk.creationPolicy }
          : {}),
    }
    ctx.refreshSpacesFromDesired()
    return { ok: true }
  }

  export async function downloadBlobToObject(ctx: SyncEngineHost, sha256: string, sizeBytes: number, signal: AbortSignal): Promise<string> {
    if (!isValidSha256(sha256)) throw new Error('invalid blob sha256')
    if (!isSafeSize(sizeBytes)) throw new Error('invalid blob sizeBytes')
    if (sizeBytes > MAX_PROTOCOL_FILE_BYTES) throw new Error(`blob exceeds limit of ${MAX_PROTOCOL_FILE_BYTES} bytes`)
    const objPath = ctx.objectPath(sha256)
    const inflight = ctx.inFlightDownloads.get(sha256)
    if (inflight !== undefined) return inflight
    const task = (async () => {
      ensureSafeParentDirectories(ctx.objectsDir, objPath, true)
      const existingObj = await lstat(objPath).catch(() => undefined)
      if (existingObj !== undefined) {
        if (existingObj.isSymbolicLink()) {
          await removeSymlinkOrJunction(objPath).catch(() => undefined)
        } else if (existingObj.isDirectory()) {
          throw new Error('object cache path is a directory')
        } else if (existingObj.isFile() && existingObj.size === sizeBytes) {
          const actualDigest = await sha256File(objPath).catch(() => '')
          if (actualDigest === sha256) {
            await makeReadOnly(objPath)
            return objPath
          }
          await makeWritableAndRemove(objPath).catch(() => undefined)
        } else if (process.platform === 'win32') {
          await chmod(objPath, 0o644).catch(() => undefined)
        }
      }
      const tmpPath = join(ctx.objectsDir, `.dl-${sha256}-${randomBytes(4).toString('hex')}.tmp`)
      try {
        await downloadBlobRangeToTempFile(ctx, sha256, sizeBytes, tmpPath, signal)
        if (process.platform !== 'win32') {
          await makeReadOnly(tmpPath)
        }
        await renameWithRetry(tmpPath, objPath)
        if (process.platform === 'win32') {
          await makeReadOnly(objPath)
        }
        return objPath
      } catch (error) {
        await makeWritableAndRemove(tmpPath).catch(() => undefined)
        throw error
      }
    })()
    ctx.inFlightDownloads.set(sha256, task)
    try {
      return await task
    } finally {
      if (ctx.inFlightDownloads.get(sha256) === task) {
        ctx.inFlightDownloads.delete(sha256)
      }
    }
  }

  export async function runPool<T>(ctx: SyncEngineHost, items: ReadonlyArray<T>, concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const idx = cursor
        cursor += 1
        const item = items[idx]
        if (item === undefined) return
        await fn(item)
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()))
  }

  export async function fetchSpaceChangesOrManifest(ctx: SyncEngineHost, 
    spaceId: string,
    sinceRevision: number,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; kind: 'full'; manifest: ManifestResponse }
    | {
        ok: true
        kind: 'incremental'
        manifestRevision: number
        manifestHash: string
        documents: ManifestDocumentEntry[]
        deletedDocumentIds: string[]
        folders?: string[]
        deletedFolders?: string[]
      }
    | { ok: false; status: number; authError: boolean }
  > {
    const MAX_DRIFT_RETRIES = 3
    for (let attempt = 0; attempt < MAX_DRIFT_RETRIES; attempt += 1) {
      let cursor = ''
      let incremental = sinceRevision > 0
      let manifestRevision = sinceRevision
      let manifestHash = ''
      let slug = ''
      let pinnedRevision: number | undefined
      let pinnedHash: string | undefined
      let drifted = false
      let reachedEnd = false
      const allDocs: ManifestDocumentEntry[] = []
      const allDeletedIds: string[] = []
      let folders: string[] | undefined
      let deletedFolders: string[] | undefined

      for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
        const qs = new URLSearchParams({
          sinceRevision: String(sinceRevision),
          limit: String(CHANGES_PAGE_LIMIT),
        })
        if (cursor !== '') qs.set('cursor', cursor)
        const res = await ctx.fetchWithAuth(
          `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/changes?${qs.toString()}`,
          { method: 'GET' },
          signal,
        )
        if (res.status === 404 && pageIndex === 0) {
          await ctx.cancelBody(res)
          // Older server without `/changes`: fall back transparently to full `/manifest`.
          const fallbackRes = await ctx.fetchWithAuth(
            `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/manifest`,
            { method: 'GET' },
            signal,
          )
          if (fallbackRes.status === 401 || fallbackRes.status === 403) {
            await ctx.cancelBody(fallbackRes)
            return { ok: false, status: fallbackRes.status, authError: true }
          }
          if (!fallbackRes.ok) {
            await ctx.cancelBody(fallbackRes)
            return { ok: false, status: fallbackRes.status, authError: false }
          }
          const manifest = await readJsonCapped<ManifestResponse>(fallbackRes, MANIFEST_MAX_BYTES, 'knowledge manifest')
          return { ok: true, kind: 'full', manifest }
        }
        if (res.status === 401 || res.status === 403) {
          await ctx.cancelBody(res)
          return { ok: false, status: res.status, authError: true }
        }
        if (!res.ok) {
          await ctx.cancelBody(res)
          return { ok: false, status: res.status, authError: false }
        }
        const page = await readJsonCapped<ChangesPageResponse>(res, MANIFEST_MAX_BYTES, 'knowledge changes')
        if (pageIndex === 0) {
          incremental = page.incremental === true
          slug = page.slug
          pinnedRevision = page.manifestRevision
          pinnedHash = page.manifestHash
          folders = page.folders
          deletedFolders = page.deletedFolders
        } else if (
          page.manifestRevision !== pinnedRevision
          || page.manifestHash !== pinnedHash
          || (page.incremental === true) !== incremental
        ) {
          drifted = true
          break
        }
        manifestRevision = page.manifestRevision
        manifestHash = page.manifestHash
        if (Array.isArray(page.documents)) allDocs.push(...page.documents)
        if (Array.isArray(page.deletedDocumentIds)) allDeletedIds.push(...page.deletedDocumentIds)
        if (!page.hasMore) {
          reachedEnd = true
          break
        }
        if (page.nextCursor === null || page.nextCursor === '' || page.nextCursor === cursor) {
          break
        }
        cursor = page.nextCursor
      }

      if (drifted) continue
      if (!reachedEnd) {
        return { ok: false, status: 500, authError: false }
      }

      if (!incremental) {
        return {
          ok: true,
          kind: 'full',
          manifest: {
            spaceId,
            slug,
            manifestRevision,
            manifestHash,
            documents: allDocs,
            ...(folders !== undefined ? { folders } : {}),
          },
        }
      }
      return {
        ok: true,
        kind: 'incremental',
        manifestRevision,
        manifestHash,
        documents: allDocs,
        deletedDocumentIds: allDeletedIds,
        ...(folders !== undefined ? { folders } : {}),
        ...(deletedFolders !== undefined ? { deletedFolders } : {}),
      }
    }
    return { ok: false, status: 409, authError: false }
  }

  export async function fetchBlobBytes(ctx: SyncEngineHost, sha256: string, maxBytes: number, signal?: AbortSignal, meta?: PreviewErrorMeta): Promise<Buffer> {
    if (!isValidSha256(sha256)) throw new Error('invalid blob sha256')
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/blobs/${encodeURIComponent(sha256)}`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    if (!res.ok) {
      await ctx.cancelBody(res)
      throw Object.assign(new Error(`blob request failed (${res.status})`), { status: res.status })
    }
    const contentLengthHeader = res.headers.get('content-length')
    if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
      const declared = Number(contentLengthHeader.trim())
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => undefined)
        throw createTooLargeError({ ...meta, sizeBytes: declared })
      }
    }
    if (res.body === null) {
      const arrayBuf = await res.arrayBuffer()
      if (arrayBuf.byteLength > maxBytes) {
        throw createTooLargeError({ ...meta, sizeBytes: arrayBuf.byteLength })
      }
      const buf = Buffer.from(arrayBuf)
      const digest = createHash('sha256').update(buf).digest('hex')
      if (digest !== sha256) throw new Error(`blob sha256 mismatch: expected ${sha256}, got ${digest}`)
      return buf
    }
    const reader = res.body.getReader()
    const hash = createHash('sha256')
    const chunks: Buffer[] = []
    let totalBytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw createTooLargeError({ ...meta, sizeBytes: totalBytes })
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      hash.update(chunk)
      chunks.push(chunk)
    }
    const digest = hash.digest('hex')
    if (digest !== sha256) throw new Error(`blob sha256 mismatch: expected ${sha256}, got ${digest}`)
    return Buffer.concat(chunks, totalBytes)
  }

  export async function setSubscription(ctx: SyncEngineHost, spaceId: string, subscribed: boolean, signal?: AbortSignal): Promise<KnowledgeSnapshot> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/subscription`,
      { method: subscribed ? 'PUT' : 'DELETE' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'subscription update failed'))
    await ctx.cancelBody(res)
    ctx.subscriptionOverrides.set(spaceId, subscribed)
    ctx.snapshot = {
      ...ctx.snapshot,
      spaces: ctx.snapshot.spaces.map(s => (s.id === spaceId ? { ...s, subscribed } : s)),
    }
    ctx.emit()
    return ctx.syncNow()
  }

  export async function uploadFileStream(ctx: SyncEngineHost, params: {
    spaceId: string
    relPath: string
    title?: string
    note?: string
    filePath: string
    asSubmission: boolean
    signal?: AbortSignal
  }): Promise<{ ok: boolean; id: string }> {
    const openFlags = process.platform === 'win32'
      ? constants.O_RDONLY
      : (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const fh = await open(params.filePath, openFlags)
    try {
      const info = await fh.stat()
      if (!info.isFile()) throw new Error('only regular files can be uploaded')
      if (info.size > ctx.maxFileBytes) throw new Error(`file exceeds limit of ${ctx.maxFileBytes} bytes`)
      if (info.size > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
        const chunked = await uploadFileChunked(ctx, {
          spaceId: params.spaceId,
          relPath: params.relPath,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.note !== undefined ? { note: params.note } : {}),
          filePath: params.filePath,
          fileHandle: fh,
          sizeBytes: info.size,
          asSubmission: params.asSubmission,
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
        })
        if (!chunked.fallback) return { ok: true, id: chunked.id }
      }
      const headers: Record<string, string> = {
        'content-type': 'application/octet-stream',
        'content-length': String(info.size),
        'x-kb-rel-path': encodeURIComponent(params.relPath),
      }
      if (params.title !== undefined) headers['x-kb-title'] = encodeURIComponent(params.title)
      if (params.note !== undefined) headers['x-kb-note'] = encodeURIComponent(params.note)
      if (params.asSubmission) headers['x-kb-space-id'] = encodeURIComponent(params.spaceId)
      const path = params.asSubmission
        ? '/v1/knowledge/submissions'
        : `/v1/knowledge/spaces/${encodeURIComponent(params.spaceId)}/documents`
      const nodeStream = fh.createReadStream({ start: 0 })
      const iterator = nodeStream[Symbol.asyncIterator]()
      const bodyStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const step = await iterator.next()
          if (step.done) {
            controller.close()
            return
          }
          const chunk = step.value
          controller.enqueue(Buffer.isBuffer(chunk) ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(String(chunk)))
        },
        cancel() {
          nodeStream.destroy()
        },
      })
      const res = await ctx.fetchWithAuth(
        path,
        { method: 'POST', headers, body: bodyStream, duplex: 'half' } as RequestInit,
        params.signal,
        FETCH_UPLOAD_TIMEOUT_MS,
      )
      if (!res.ok) {
        throw new Error(await extractErrorMessage(res, 'upload failed'))
      }
      const json = await readJsonCapped<{ id: string }>(res, JSON_META_MAX_BYTES, 'upload response')
      if (!params.asSubmission) {
        await ctx.removeOnDemandSpaceCache(params.spaceId)
        void ctx.syncNow({ forceManifest: true })
      }
      return { ok: true, id: json.id }
    } finally {
      await fh.close().catch(() => undefined)
    }
  }

  export async function deleteDocument(ctx: SyncEngineHost, 
    spaceId: string,
    docId: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    const headers: Record<string, string> = {}
    if (expected?.expectedVersion !== undefined) headers['x-kb-expected-version'] = String(expected.expectedVersion)
    if (expected?.expectedRevision !== undefined) headers['x-kb-expected-revision'] = String(expected.expectedRevision)
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/documents/${encodeURIComponent(docId)}`,
      { method: 'DELETE', ...(Object.keys(headers).length > 0 ? { headers } : {}) },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'delete failed'))
    await ctx.cancelBody(res)
    await ctx.removeOnDemandSpaceCache(spaceId)
    void ctx.syncNow({ forceManifest: true })
    return { ok: true }
  }

  export async function listSubmissions(ctx: SyncEngineHost, spaceId?: string, signal?: AbortSignal): Promise<KnowledgeSubmissionView[]> {
    const path = spaceId !== undefined && spaceId !== ''
      ? `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/submissions`
      : '/v1/knowledge/submissions'
    const res = await ctx.fetchWithAuth(path, { method: 'GET' }, signal)
    if (!res.ok) {
      throw new Error(await extractErrorMessage(res, 'list submissions failed'))
    }
    const data = await readJsonCapped<{ submissions?: KnowledgeSubmissionView[] }>(res, JSON_META_MAX_BYTES, 'knowledge submissions')
    return data.submissions ?? []
  }

  export async function reviewSubmission(ctx: SyncEngineHost, submissionId: string, decision: 'approve' | 'reject', reviewNote?: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/review`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision, ...(reviewNote !== undefined ? { reviewNote } : {}) }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'review failed'))
    await ctx.cancelBody(res)
    if (decision === 'approve') void ctx.syncNow({ forceManifest: true })
    return { ok: true }
  }

  export async function downloadSubmission(ctx: SyncEngineHost, submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/download`,
      { method: 'GET' },
      signal,
      FETCH_BLOB_TIMEOUT_MS,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'download submission failed'))
    const relPath = decodeHeaderValue(res.headers.get('x-kb-rel-path')) ?? submissionId
    const fileName = relPath.split('/').at(-1) ?? relPath
    const mimeType = (res.headers.get('x-kb-mime-type') ?? res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]?.trim() || 'application/octet-stream'
    const bytes = await readBinaryCapped(res, DOWNLOAD_RPC_MAX_BYTES)
    return {
      fileName,
      relPath,
      mimeType,
      sizeBytes: bytes.byteLength,
      base64: bytes.toString('base64'),
    }
  }

  export async function withdrawSubmission(ctx: SyncEngineHost, submissionId: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}`,
      { method: 'DELETE' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'withdraw submission failed'))
    await ctx.cancelBody(res)
    return { ok: true }
  }

  export async function createFolder(ctx: SyncEngineHost, spaceId: string, rawPath: string, signal?: AbortSignal): Promise<{ path: string; created: boolean }> {
    const cleanPath = ctx.normalizeSafeRelPath(rawPath)
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folders`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: cleanPath }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'create folder failed'))
    const data = await readJsonCapped<{ path: string; created: boolean }>(res, JSON_META_MAX_BYTES, 'create folder')
    await ctx.removeOnDemandSpaceCache(spaceId)
    await ctx.syncNow({ forceManifest: true })
    return data
  }

  export async function renameFolder(ctx: SyncEngineHost, 
    spaceId: string,
    fromPrefix: string,
    toPrefix: string,
    targetSpaceId?: string,
    signal?: AbortSignal,
  ): Promise<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }> {
    ctx.assertAccessibleSpaceId(spaceId)
    const cleanFromPrefix = ctx.normalizeSafeRelPath(fromPrefix)
    const cleanToPrefix = ctx.normalizeSafeRelPath(toPrefix)
    const trimmedTarget = typeof targetSpaceId === 'string' ? targetSpaceId.trim() : ''
    const cleanTarget = trimmedTarget !== '' && trimmedTarget !== spaceId ? trimmedTarget : undefined
    if (cleanTarget !== undefined) {
      ctx.assertAccessibleSpaceId(cleanTarget)
    }
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folders/rename`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromPrefix: cleanFromPrefix,
          toPrefix: cleanToPrefix,
          ...(cleanTarget !== undefined ? { targetSpaceId: cleanTarget } : {}),
        }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'rename folder failed'))
    const data = await readJsonCapped<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }>(res, JSON_META_MAX_BYTES, 'rename folder')
    await ctx.removeOnDemandSpaceCache(spaceId)
    if (cleanTarget !== undefined) await ctx.removeOnDemandSpaceCache(cleanTarget)
    await ctx.syncNow({ forceManifest: true }).catch(() => undefined)
    return data
  }

  export async function deleteFolder(ctx: SyncEngineHost, spaceId: string, rawPath: string, recursive = false, signal?: AbortSignal): Promise<{ path: string; deletedDocuments: number; deletedFolders: number }> {
    const cleanPath = ctx.normalizeSafeRelPath(rawPath)
    const params = new URLSearchParams({ path: cleanPath })
    if (recursive) params.set('recursive', '1')
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folders?${params.toString()}`,
      { method: 'DELETE' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'delete folder failed'))
    const data = await readJsonCapped<{ path: string; deletedDocuments: number; deletedFolders: number }>(res, JSON_META_MAX_BYTES, 'delete folder')
    await ctx.removeOnDemandSpaceCache(spaceId)
    await ctx.syncNow({ forceManifest: true }).catch(() => undefined)
    return data
  }

  export async function moveDocument(ctx: SyncEngineHost, 
    spaceId: string,
    docId: string,
    nextRelPath: string,
    targetSpaceId?: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    ctx.assertAccessibleSpaceId(spaceId)
    const cleanRelPath = ctx.normalizeSafeRelPath(nextRelPath)
    const trimmedTarget = typeof targetSpaceId === 'string' ? targetSpaceId.trim() : ''
    const cleanTarget = trimmedTarget !== '' && trimmedTarget !== spaceId ? trimmedTarget : undefined
    if (cleanTarget !== undefined) {
      ctx.assertAccessibleSpaceId(cleanTarget)
    }
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/documents/${encodeURIComponent(docId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          relPath: cleanRelPath,
          ...(cleanTarget !== undefined ? { targetSpaceId: cleanTarget } : {}),
          ...(expected?.expectedVersion !== undefined ? { expectedVersion: expected.expectedVersion } : {}),
          ...(expected?.expectedRevision !== undefined ? { expectedRevision: expected.expectedRevision } : {}),
        }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'move document failed'))
    await ctx.cancelBody(res)
    await ctx.removeOnDemandSpaceCache(spaceId)
    if (cleanTarget !== undefined) await ctx.removeOnDemandSpaceCache(cleanTarget)
    await ctx.syncNow({ forceManifest: true }).catch(() => undefined)
    return { ok: true }
  }

  export async function listSpaceMembers(ctx: SyncEngineHost, spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceMemberItem[]> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`,
      { method: 'GET' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'list space members failed'))
    const data = await readJsonCapped<{ members?: KnowledgeSpaceMemberItem[] }>(res, JSON_META_MAX_BYTES, 'space members')
    return data.members ?? []
  }

  export async function listFolderPermissions(ctx: SyncEngineHost, spaceId: string, signal?: AbortSignal): Promise<KnowledgeFolderPermissionItem[]> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folder-permissions`,
      { method: 'GET' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'list folder permissions failed'))
    const data = await readJsonCapped<{ permissions?: KnowledgeFolderPermissionItem[] }>(res, JSON_META_MAX_BYTES, 'folder permissions')
    return data.permissions ?? []
  }

  export async function setFolderSharers(ctx: SyncEngineHost, spaceId: string, pathPrefix: string, userIds: string[], signal?: AbortSignal): Promise<{ ok: boolean }> {
    const cleanPrefix = ctx.normalizeSafeRelPath(pathPrefix)
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/folder-permissions`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pathPrefix: cleanPrefix, userIds }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'set folder sharers failed'))
    await ctx.cancelBody(res)
    await ctx.syncNow({ forceManifest: true })
    return { ok: true }
  }

  export async function getOrgPicker(ctx: SyncEngineHost, signal?: AbortSignal): Promise<KnowledgeOrgPickerData> {
    const res = await ctx.fetchWithAuth('/v1/knowledge/org-picker', { method: 'GET' }, signal)
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'load organization targets failed'))
    const data = await readJsonCapped<Partial<KnowledgeOrgPickerData>>(res, JSON_META_MAX_BYTES, 'org picker')
    return {
      departments: Array.isArray(data.departments) ? data.departments : [],
      users: Array.isArray(data.users) ? data.users : [],
      crossDeptAllowed: data.crossDeptAllowed === true,
      ...(typeof data.selfUserId === 'string' && data.selfUserId !== '' ? { selfUserId: data.selfUserId } : {}),
    }
  }

  export async function createSpace(ctx: SyncEngineHost, 
    payload: CreateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
    const res = await ctx.fetchWithAuth(
      '/v1/knowledge/spaces',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: payload.name,
          slug: payload.slug,
          spaceType: 'project',
          ...(payload.description !== undefined ? { description: payload.description } : {}),
          ...(payload.syncPolicy !== undefined ? { syncPolicy: payload.syncPolicy } : {}),
          ...(payload.allowContributions !== undefined ? { allowContributions: payload.allowContributions } : {}),
          ...(payload.initialMembers !== undefined ? { initialMembers: payload.initialMembers } : {}),
        }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'create space failed'))
    const data = await readJsonCapped<{ space: ServerSpaceSummaryResponse; creationPolicy?: KnowledgeCreationPolicy }>(
      res,
      JSON_META_MAX_BYTES,
      'create space',
    )
    const refreshed = await ctx.refreshCatalogFromServer(signal, { soft: true })
    if (!refreshed.ok) {
      const disk = ctx.readDesiredCatalogFromDisk()
      const current = ctx.readDesiredCatalog()
      const nextSpace = ctx.toDesiredSpaceSummary(data.space)
      const nextList = [...current.spaces.filter(s => s.id !== nextSpace.id), nextSpace]
      ctx.serverCatalogOverlay = {
        baseDesiredHash: disk.hash,
        spaces: nextList,
        ...(data.creationPolicy !== undefined
          ? { creationPolicy: data.creationPolicy }
          : current.creationPolicy !== undefined
            ? { creationPolicy: current.creationPolicy }
            : {}),
      }
      ctx.refreshSpacesFromDesired()
    }
    const snapshot = await ctx.syncNow({ forceManifest: true, skipCatalogRefresh: true })
    const resolvedSpace = snapshot.spaces.find(s => s.id === data.space.id) ?? {
      id: data.space.id,
      slug: data.space.slug,
      name: data.space.name,
      ...(data.space.description !== undefined ? { description: data.space.description } : {}),
      spaceType: data.space.spaceType ?? 'project',
      isManager: true,
      permission: data.space.permission,
      syncPolicy: data.space.effectiveSyncMode ?? data.space.syncPolicy,
      subscribed: data.space.subscribed,
      ...(data.space.allowContributions !== undefined ? { allowContributions: data.space.allowContributions } : {}),
      status: 'idle' as const,
      fileCount: 0,
      totalBytes: 0,
      syncedFiles: 0,
    }
    return { space: resolvedSpace, snapshot }
  }

  export async function updateSpace(ctx: SyncEngineHost, 
    spaceId: string,
    patch: UpdateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'update space failed'))
    const data = await readJsonCapped<{ space?: ServerSpaceSummaryResponse }>(res, JSON_META_MAX_BYTES, 'update space')
    const refreshed = await ctx.refreshCatalogFromServer(signal, { soft: true })
    if (!refreshed.ok && data.space !== undefined) {
      const disk = ctx.readDesiredCatalogFromDisk()
      const current = ctx.readDesiredCatalog()
      const nextSpace = ctx.toDesiredSpaceSummary(data.space)
      ctx.serverCatalogOverlay = {
        baseDesiredHash: disk.hash,
        spaces: current.spaces.map(s => (s.id === spaceId ? nextSpace : s)),
        ...(current.creationPolicy !== undefined ? { creationPolicy: current.creationPolicy } : {}),
      }
      ctx.refreshSpacesFromDesired()
    }
    const snapshot = await ctx.syncNow({ forceManifest: true, skipCatalogRefresh: refreshed.ok || data.space !== undefined })
    const resolvedSpace = snapshot.spaces.find(s => s.id === spaceId)
    if (resolvedSpace === undefined) throw new Error('knowledge space not found after update')
    return { space: resolvedSpace, snapshot }
  }

  export async function archiveSpace(ctx: SyncEngineHost, spaceId: string, signal?: AbortSignal): Promise<{ ok: boolean; snapshot: KnowledgeSnapshot }> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/archive`,
      { method: 'POST' },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'archive space failed'))
    const data = await readJsonCapped<{ ok?: boolean; creationPolicy?: KnowledgeCreationPolicy }>(
      res,
      JSON_META_MAX_BYTES,
      'archive space',
    )
    const refreshed = await ctx.refreshCatalogFromServer(signal, { soft: true })
    if (!refreshed.ok) {
      const disk = ctx.readDesiredCatalogFromDisk()
      const current = ctx.readDesiredCatalog()
      ctx.serverCatalogOverlay = {
        baseDesiredHash: disk.hash,
        spaces: current.spaces.filter(s => s.id !== spaceId),
        ...(data.creationPolicy !== undefined
          ? { creationPolicy: data.creationPolicy }
          : current.creationPolicy !== undefined
            ? { creationPolicy: current.creationPolicy }
            : {}),
      }
      ctx.refreshSpacesFromDesired()
    }
    const snapshot = await ctx.syncNow({ forceManifest: true, skipCatalogRefresh: true })
    return { ok: true, snapshot }
  }

  export async function updateSpaceMembers(ctx: SyncEngineHost, 
    spaceId: string,
    members: KnowledgeSpaceMemberWriteItem[],
    signal?: AbortSignal,
  ): Promise<KnowledgeSpaceMemberItem[]> {
    const res = await ctx.fetchWithAuth(
      `/v1/knowledge/spaces/${encodeURIComponent(spaceId)}/members`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ members }),
      },
      signal,
    )
    if (!res.ok) throw new Error(await extractErrorMessage(res, 'update space members failed'))
    const data = await readJsonCapped<{ members?: KnowledgeSpaceMemberItem[] }>(
      res,
      JSON_META_MAX_BYTES,
      'update space members',
    )
    await ctx.syncNow({ forceManifest: true })
    return data.members ?? []
  }
