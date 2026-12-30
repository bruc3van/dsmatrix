/**
 * Short-lived server ticket requests, local on-demand file materialization,
 * and unified directory listing for Agent tools & UI actions.
 */

import { resolve } from 'node:path'
import {
  isSafeDirectOpenExtension,
  type KnowledgeAccessTicket,
  type KnowledgeDocumentPreview,
  type KnowledgeEntryItem,
  type KnowledgeMaterializedFile,
  type KnowledgeSpaceState,
  normalizePosixPath,
} from '../shared/types.ts'
import { extractErrorMessage, isBinaryDocument, JSON_META_MAX_BYTES, PREVIEW_TEXT_MAX_BYTES, readJsonCapped, type SyncEngineHost } from './sync-types.ts'

export const PREVIEW_INLINE_DATAURL_MAX_BYTES = 4 * 1024 * 1024
export const LEGACY_FALLBACK_PDF_MAX_BYTES = 15 * 1024 * 1024
export const LEGACY_FALLBACK_IMAGE_MAX_BYTES = 10 * 1024 * 1024

export function stripTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  let i = buf.length - 1
  let cont = 0
  while (i >= 0 && cont < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) {
    i -= 1
    cont += 1
  }
  if (i < 0) {
    return buf.subarray(0, buf.length - cont)
  }
  const lead = buf[i] ?? 0
  const expectedLen = (lead & 0x80) === 0 ? 1
    : (lead & 0xe0) === 0xc0 ? 2
      : (lead & 0xf0) === 0xe0 ? 3
        : (lead & 0xf8) === 0xf0 ? 4
          : 1
  if (cont + 1 < expectedLen) {
    return buf.subarray(0, i)
  }
  return buf
}

export async function tryPreviewBinaryViaTicket(
  ctx: SyncEngineHost,
  space: KnowledgeSpaceState,
  relPath: string,
  fileName: string,
  kind: 'pdf' | 'image',
  mimeType: string,
  sizeBytes: number,
  version: number | undefined,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<KnowledgeDocumentPreview | undefined> {
  if (sizeBytes > maxBytes) {
    return { kind: 'unsupported', fileName, relPath, mimeType, sizeBytes, ...(version !== undefined ? { version } : {}), reason: 'too_large' }
  }
  if (sizeBytes <= PREVIEW_INLINE_DATAURL_MAX_BYTES) return undefined
  const ticket = await requestDocumentTicket(ctx, space.id, relPath, 'preview', signal)
  if ('unsupported' in ticket) return undefined
  return {
    kind,
    fileName,
    relPath,
    mimeType,
    sizeBytes,
    ...(version !== undefined ? { version } : {}),
    previewUrl: ticket.url,
  }
}

export async function previewLargeTextPrefix(
  ctx: SyncEngineHost,
  space: KnowledgeSpaceState,
  relPath: string,
  ext: string,
  signal?: AbortSignal,
): Promise<KnowledgeDocumentPreview> {
  const doc = await ctx.readDocumentOnDemand({
    spaceId: space.id,
    relPath,
    materializeOnly: true,
    ...(signal !== undefined ? { signal } : {}),
  })
  const confinedRoot = doc.synced ? resolve(ctx.knowledgeDir, doc.slug) : ctx.onDemandCacheDir
  let sample: { bytes: Buffer; totalSize: number } | undefined
  if (!doc.synced) {
    ctx.pinOnDemandPath(doc.localPath)
    try {
      ctx.touchOnDemandCachePath(doc.localPath)
      sample = await ctx.readCachedOnDemandSlice(doc.localPath, 0, PREVIEW_TEXT_MAX_BYTES, confinedRoot)
    } finally {
      ctx.unpinOnDemandPath(doc.localPath)
    }
  } else {
    sample = await ctx.readCachedOnDemandSlice(doc.localPath, 0, PREVIEW_TEXT_MAX_BYTES, confinedRoot)
  }
  if (sample === undefined) {
    throw new Error('unable to read materialized document prefix')
  }
  const rawBuf = sample.bytes
  const totalBytes = sample.totalSize
  const fileName = relPath.split('/').at(-1) ?? relPath
  const mimeType = doc.mimeType || 'text/plain'
  if (isBinaryDocument(rawBuf, mimeType, relPath)) {
    return {
      kind: 'unsupported',
      fileName,
      relPath: doc.relPath,
      mimeType,
      sizeBytes: totalBytes,
      ...(doc.version !== undefined ? { version: doc.version } : {}),
      reason: 'binary',
    }
  }
  const truncated = totalBytes > PREVIEW_TEXT_MAX_BYTES
  const text = (truncated ? stripTrailingIncompleteUtf8(rawBuf) : rawBuf).toString('utf8')
  const kind: KnowledgeDocumentPreview['kind'] = (ext === '.md' || ext === '.markdown')
    ? 'markdown'
    : (ext === '.csv' || ext === '.tsv')
      ? 'csv'
      : 'text'
  return {
    kind,
    fileName,
    relPath: doc.relPath,
    mimeType,
    sizeBytes: totalBytes,
    ...(doc.version !== undefined ? { version: doc.version } : {}),
    text,
    ...(truncated ? { truncated: true, totalBytes } : {}),
    localPath: doc.localPath,
  }
}

export async function requestDocumentTicket(
  ctx: SyncEngineHost,
  spaceId: string,
  rawRelPath: string,
  mode: 'download' | 'preview' = 'download',
  signal?: AbortSignal,
): Promise<KnowledgeAccessTicket | { unsupported: true }> {
  const resolvedId = ctx.resolveSpaceId(spaceId)
  const space = ctx.snapshot.spaces.find(s => s.id === resolvedId)
  if (space === undefined) throw new Error('kb_forbidden')
  const relPath = ctx.normalizeSafeRelPath(rawRelPath)
  const ledger = ctx.readLedgerSync()
  const ledSpace = ledger.spaces[space.id]
  let docId = ledSpace?.files[relPath]?.id ?? ledSpace?.deferredFiles?.[relPath]?.id
  if (docId === undefined) {
    const manifest = await ctx.fetchManifest(space.id, signal)
    docId = (manifest.documents ?? []).find(d => d.relPath === relPath)?.id
  }
  if (docId === undefined) throw new Error('document not found')

  const res = await ctx.fetchWithAuth(
    `/v1/knowledge/documents/${encodeURIComponent(docId)}/ticket`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode }),
    },
    signal,
  )
  if (res.status === 404) {
    await ctx.cancelBody(res)
    return { unsupported: true }
  }
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'request document ticket failed'))
  }
  const data = await readJsonCapped<{
    url?: unknown
    expiresAt?: unknown
    fileName?: unknown
    sizeBytes?: unknown
    mimeType?: unknown
    mode?: unknown
  }>(res, JSON_META_MAX_BYTES, 'document ticket')
  if (typeof data.url !== 'string' || !data.url.startsWith('/v1/knowledge/ticket/')) {
    throw new Error('invalid knowledge ticket response')
  }
  return {
    url: ctx.serverUrl + data.url,
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    fileName: typeof data.fileName === 'string' ? data.fileName : (relPath.split('/').at(-1) ?? relPath),
    sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : 0,
    mimeType: typeof data.mimeType === 'string' ? data.mimeType : 'application/octet-stream',
    mode: data.mode === 'preview' ? 'preview' : 'download',
  }
}

export async function requestSubmissionTicket(
  ctx: SyncEngineHost,
  submissionId: string,
  mode: 'download' | 'preview' = 'download',
  signal?: AbortSignal,
): Promise<KnowledgeAccessTicket | { unsupported: true }> {
  const res = await ctx.fetchWithAuth(
    `/v1/knowledge/submissions/${encodeURIComponent(submissionId)}/ticket`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode }),
    },
    signal,
  )
  if (res.status === 404) {
    await ctx.cancelBody(res)
    return { unsupported: true }
  }
  if (!res.ok) {
    throw new Error(await extractErrorMessage(res, 'request submission ticket failed'))
  }
  const data = await readJsonCapped<{
    url?: unknown
    expiresAt?: unknown
    fileName?: unknown
    sizeBytes?: unknown
    mimeType?: unknown
    mode?: unknown
  }>(res, JSON_META_MAX_BYTES, 'submission ticket')
  if (typeof data.url !== 'string' || !data.url.startsWith('/v1/knowledge/ticket/')) {
    throw new Error('invalid knowledge ticket response')
  }
  return {
    url: ctx.serverUrl + data.url,
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    fileName: typeof data.fileName === 'string' ? data.fileName : submissionId,
    sizeBytes: typeof data.sizeBytes === 'number' ? data.sizeBytes : 0,
    mimeType: typeof data.mimeType === 'string' ? data.mimeType : 'application/octet-stream',
    mode: data.mode === 'preview' ? 'preview' : 'download',
  }
}

export async function materializeDocument(
  ctx: SyncEngineHost,
  spaceId: string,
  rawRelPath: string,
  signal?: AbortSignal,
): Promise<KnowledgeMaterializedFile> {
  const doc = await ctx.readDocumentOnDemand({
    spaceId,
    relPath: rawRelPath,
    materializeOnly: true,
    ...(signal !== undefined ? { signal } : {}),
  })
  const fileName = doc.relPath.split('/').at(-1) ?? doc.relPath
  return {
    localPath: doc.localPath,
    fileName,
    relPath: doc.relPath,
    sizeBytes: doc.sizeBytes,
    mimeType: doc.mimeType,
    safeDirectOpen: isSafeDirectOpenExtension(fileName),
    synced: doc.synced,
  }
}

export async function listSpaceDirectoryForTool(
  ctx: SyncEngineHost,
  spaceRef: string,
  prefix = '',
  limit = 100,
  signal?: AbortSignal,
): Promise<{ spaceId: string; slug: string; name: string; entries: KnowledgeEntryItem[]; truncated: boolean }> {
  const resolvedId = ctx.resolveSpaceId(spaceRef)
  const space = ctx.snapshot.spaces.find(s => s.id === resolvedId)
  if (space === undefined) throw new Error('kb_forbidden')
  const cap = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 100
  const cleanPrefix = normalizePosixPath(prefix).replace(/^\/+|\/+$/g, '')

  const ledger = ctx.readLedgerSync()
  if (ledger.spaces[space.id] !== undefined) {
    const all = ctx.listEntries(space.id, cleanPrefix, cap + 1)
    return {
      spaceId: space.id,
      slug: space.slug,
      name: space.name,
      entries: all.slice(0, cap),
      truncated: all.length > cap,
    }
  }

  const tree = await ctx.listSpaceTree(space.id, signal)
  const dirSeen = new Set<string>()
  const out: KnowledgeEntryItem[] = []
  for (const doc of tree.documents) {
    if (cleanPrefix !== '' && !doc.relPath.startsWith(cleanPrefix + '/')) continue
    const rest = cleanPrefix === '' ? doc.relPath : doc.relPath.slice(cleanPrefix.length + 1)
    const slash = rest.indexOf('/')
    if (slash >= 0) {
      const name = rest.slice(0, slash)
      const relPath = cleanPrefix === '' ? name : `${cleanPrefix}/${name}`
      if (dirSeen.has(relPath)) continue
      dirSeen.add(relPath)
      out.push({ kind: 'directory', spaceId: space.id, slug: space.slug, relPath, absPath: '', name, sizeBytes: 0, synced: false })
    } else {
      out.push({
        kind: 'file',
        id: doc.id,
        spaceId: space.id,
        slug: space.slug,
        relPath: doc.relPath,
        absPath: '',
        name: rest,
        sizeBytes: doc.sizeBytes,
        version: doc.version,
        ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
        mimeType: doc.mimeType,
        sha256: doc.sha256,
        synced: false,
      })
    }
  }
  for (const folder of tree.folders) {
    const cleanFolder = normalizePosixPath(folder).replace(/^\/+|\/+$/g, '')
    if (cleanFolder === '') continue
    let rest: string
    if (cleanPrefix === '') rest = cleanFolder
    else if (cleanFolder.startsWith(cleanPrefix + '/')) rest = cleanFolder.slice(cleanPrefix.length + 1)
    else continue
    if (rest === '') continue
    const slash = rest.indexOf('/')
    const name = slash >= 0 ? rest.slice(0, slash) : rest
    const relPath = cleanPrefix === '' ? name : `${cleanPrefix}/${name}`
    if (dirSeen.has(relPath)) continue
    dirSeen.add(relPath)
    out.push({ kind: 'directory', spaceId: space.id, slug: space.slug, relPath, absPath: '', name, sizeBytes: 0, synced: false })
  }
  out.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)))
  return {
    spaceId: space.id,
    slug: space.slug,
    name: space.name,
    entries: out.slice(0, cap),
    truncated: out.length > cap,
  }
}
