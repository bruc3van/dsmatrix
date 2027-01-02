/**
 * Host RPC service (`dsmatrixKnowledge`, namespace `knowledge`).
 * Enforces realpath workspace confinement for session file sharing and uses
 * chunked uploads for browser-selected files (no arbitrary local-path upload RPC).
 */

import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  KNOWLEDGE_NAMESPACE, KNOWLEDGE_SERVICE_KEY,
  canMaintainKnowledgePath,
  normalizePosixPath,
  type CreateKnowledgeSpaceInput,
  type KnowledgeAccessTicket,
  type KnowledgeAttachmentRef,
  type KnowledgeDocumentDownload,
  type KnowledgeDocumentItem,
  type KnowledgeDocumentPreview,
  type KnowledgeEntryItem,
  type KnowledgeFolderPermissionItem,
  type KnowledgeMaterializedFile,
  type KnowledgeOrgPickerData,
  type KnowledgeSnapshot,
  type KnowledgeSpaceMemberItem,
  type KnowledgeSpaceMemberWriteItem,
  type KnowledgeSpaceState,
  type KnowledgeSpaceTree,
  type KnowledgeStagedSubmissionFile,
  type KnowledgeSubmissionView,
  type UpdateKnowledgeSpaceInput,
} from '../shared/types.ts'
import type { KnowledgeAttachmentsStore } from './attachments.ts'
import { CHUNKED_UPLOAD_THRESHOLD_BYTES, type StreamingServerPartUploader } from './chunked-upload.ts'
import type { KnowledgeSyncEngine } from './sync.ts'

type UploadSessionPhase = 'receiving' | 'finishing' | 'closed'

interface UploadSession {
  id: string
  spaceId: string
  relPath: string
  title?: string
  note?: string
  totalBytes: number
  receivedBytes: number
  tempPath: string
  streamingUploader?: StreamingServerPartUploader
  abortController: AbortController
  lastActivityAt: number
  phase: UploadSessionPhase
  writeChain: Promise<void>
}

const MAX_ACTIVE_UPLOADS = 16
const UPLOAD_IDLE_TTL_MS = 15 * 60_000
const MAX_CHUNK_BYTES = 2 * 1024 * 1024
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const SENSITIVE_BASENAMES = new Set([
  '.credentials.yaml', 'id_rsa', 'id_rsa.pub', 'id_ed25519', 'id_ed25519.pub',
  '.env', '.npmrc', '.netrc', 'shadow', 'passwd',
])
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube'])
const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx']

function isSensitivePath(targetReal: string): boolean {
  const normalized = targetReal.replaceAll('\\', '/').toLowerCase()
  const parts = normalized.split('/').filter(Boolean)
  const base = parts.at(-1) ?? ''
  if (SENSITIVE_BASENAMES.has(base) || base.startsWith('.env.')) return true
  if (SENSITIVE_SUFFIXES.some(suffix => base.endsWith(suffix))) return true
  if (parts.some(seg => SENSITIVE_DIR_SEGMENTS.has(seg))) return true
  if (normalized.endsWith('/.git/config')) return true
  if (process.platform === 'win32') {
    if (/^[a-z]:\/windows(?:\/|$)/.test(normalized)) return true
  } else {
    if (normalized.startsWith('/etc/') || normalized.startsWith('/proc/') || normalized.startsWith('/sys/')) return true
  }
  return false
}

function resolveRealOrAncestor(inputPath: string): string {
  let current = resolve(inputPath)
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return resolve(inputPath)
      const name = current.slice(parent.length).replace(/^[/\\]+/, '')
      if (name !== '') tail.push(name)
      current = parent
    }
  }
}

function safeRemoveTempFile(filePath: string): void {
  if (filePath === '') return
  try {
    rmSync(filePath, { force: true })
  } catch (_rmErr) {
    // Best-effort removal of upload temp file; already deleted or locked.
  }
}

export interface SessionWorkspaceLookup {
  getWorkspacePath(sessionId: string, signal?: AbortSignal): string | undefined | Promise<string | undefined>
}

export function isPathInside(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
  const normCandidate = process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate)
  const rel = relative(normRoot, normCandidate)
  if (rel === '') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + sep)
}

export function createKnowledgeRemoteService(
  sync: KnowledgeSyncEngine,
  attachments: KnowledgeAttachmentsStore,
  workspaceLookup: SessionWorkspaceLookup,
  options: { dshHome?: string; knowledgeDir: string; maxFileBytes: number; getMaxFileBytes?: () => number },
) {
  const effectiveMaxFileBytes = (): number => options.getMaxFileBytes?.() ?? options.maxFileBytes
  const uploads = new Map<string, UploadSession>()
  const activeUploadAborts = new Map<string, AbortController>()
  const finishingUploads = new Set<Promise<unknown>>()
  let pendingBegins = 0
  let disposed = false
  const uploadRoot = join(resolve(options.knowledgeDir), '.uploads')
  const mergeUploadSignal = (controller: AbortController, rpcSignal?: AbortSignal): AbortSignal => (
    rpcSignal !== undefined ? AbortSignal.any([controller.signal, rpcSignal]) : controller.signal
  )
  const cleanupUploadDir = () => {
    let rootInfo
    try {
      rootInfo = lstatSync(uploadRoot)
    } catch (_missingUploadRoot) {
      return
    }
    if (rootInfo.isSymbolicLink()) {
      try {
        unlinkSync(uploadRoot)
      } catch (_unlinkErr) {
        try {
          rmdirSync(uploadRoot)
        } catch (_rmdirErr) {
          // Ignore symlink/junction cleanup errors during startup/shutdown.
        }
      }
      return
    }
    if (!rootInfo.isDirectory()) return
    try {
      for (const name of readdirSync(uploadRoot)) {
        const entryPath = join(uploadRoot, name)
        const entryInfo = lstatSync(entryPath)
        if (entryInfo.isSymbolicLink()) {
          unlinkSync(entryPath)
        } else {
          rmSync(entryPath, { force: true, recursive: true })
        }
      }
    } catch (_cleanupErr) {
      // Ignore cleanup failures during startup/shutdown.
    }
  }
  const pruneExpiredUploads = (now = Date.now()) => {
    for (const [id, session] of uploads.entries()) {
      if (session.phase === 'receiving' && now - session.lastActivityAt > UPLOAD_IDLE_TTL_MS) {
        session.phase = 'closed'
        session.abortController.abort()
        uploads.delete(id)
        activeUploadAborts.delete(id)
        void session.writeChain.finally(async () => {
          if (session.streamingUploader !== undefined) await session.streamingUploader.abort()
          safeRemoveTempFile(session.tempPath)
        })
      }
    }
  }
  cleanupUploadDir()

  const resolveKnownFilePathsForUpload = async (
    space: KnowledgeSpaceState,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<ReadonlySet<string> | undefined> => {
    const scopedPrefixes = (space.maintainPrefixes ?? [])
      .map(p => normalizePosixPath(p).replace(/^\/+|\/+$/g, '').toLowerCase())
      .filter(p => p !== '')
    if (scopedPrefixes.length === 0) return undefined
    const normalizedTarget = normalizePosixPath(relPath).replace(/^\/+|\/+$/g, '').toLowerCase()
    if (scopedPrefixes.includes(normalizedTarget)) return undefined
    const docs = await sync.listSpaceDocuments(space.id, signal)
    return new Set(docs.map(doc => normalizePosixPath(doc.relPath).replace(/^\/+|\/+$/g, '').toLowerCase()))
  }

  const service = {
    typertRemote: null as unknown as { service: unknown; serviceKey: string; namespace: string },

    async getSnapshot(signal?: AbortSignal): Promise<KnowledgeSnapshot> {
      void signal
      return sync.getSnapshot()
    },

    async *watch(signal: AbortSignal): AsyncIterable<KnowledgeSnapshot> {
      let latest: KnowledgeSnapshot | undefined = sync.getSnapshot()
      let wake: (() => void) | undefined
      const unsub = sync.subscribe((snap) => {
        latest = snap
        wake?.()
      })
      const onAbort = () => { wake?.() }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (!signal.aborted) {
          if (latest !== undefined) {
            const next = latest
            latest = undefined
            yield next
            continue
          }
          await new Promise<void>((resolveFn) => { wake = resolveFn })
          wake = undefined
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
        unsub()
      }
    },

    async listEntries(spaceId: string, prefix?: string, signal?: AbortSignal): Promise<KnowledgeEntryItem[]> {
      void signal
      return sync.listEntries(spaceId, prefix ?? '')
    },

    async listSpaceDocuments(spaceId: string, signal?: AbortSignal): Promise<KnowledgeDocumentItem[]> {
      return sync.listSpaceDocuments(spaceId, signal)
    },

    async listSpaceTree(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceTree> {
      return sync.listSpaceTree(spaceId, signal)
    },

    async previewDocument(spaceId: string, relPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
      return sync.previewDocument(spaceId, relPath, signal)
    },

    async downloadDocument(spaceId: string, relPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
      return sync.downloadDocument(spaceId, relPath, signal)
    },

    async requestDocumentTicket(
      spaceId: string,
      relPath: string,
      mode?: string,
      signal?: AbortSignal,
    ): Promise<KnowledgeAccessTicket | { unsupported: true }> {
      return sync.requestDocumentTicket(spaceId, relPath, mode === 'preview' ? 'preview' : 'download', signal)
    },

    async requestSubmissionTicket(
      submissionId: string,
      mode?: string,
      signal?: AbortSignal,
    ): Promise<KnowledgeAccessTicket | { unsupported: true }> {
      return sync.requestSubmissionTicket(submissionId, mode === 'preview' ? 'preview' : 'download', signal)
    },

    async materializeDocument(spaceId: string, relPath: string, signal?: AbortSignal): Promise<KnowledgeMaterializedFile> {
      return sync.materializeDocument(spaceId, relPath, signal)
    },

    async searchFiles(query: string, limit?: number, spaceId?: string, signal?: AbortSignal): Promise<KnowledgeEntryItem[]> {
      return sync.searchFilesFused(query, limit ?? 50, spaceId, signal)
    },

    async syncNow(signal?: AbortSignal): Promise<KnowledgeSnapshot> {
      void signal
      return sync.syncNow({ forceManifest: true })
    },

    async setSubscription(spaceId: string, subscribed: boolean, signal?: AbortSignal): Promise<KnowledgeSnapshot> {
      return sync.setSubscription(spaceId, subscribed, signal)
    },

    async getAttachments(sessionId?: string, workspacePath?: string, signal?: AbortSignal) {
      void signal
      return attachments.getForScope(sessionId, workspacePath)
    },

    async setAttachments(scope: string, key: string, items: KnowledgeAttachmentRef[], signal?: AbortSignal): Promise<KnowledgeAttachmentRef[]> {
      void signal
      if (scope !== 'workspace' && scope !== 'session') throw new Error('invalid attachment scope')
      return attachments.setForScope(scope, key, items)
    },

    async submitDocumentFromSession(
      sessionId: string,
      filePath: string,
      spaceId: string,
      targetRelPath: string,
      title?: string,
      note?: string,
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; id: string }> {
      const workspace = await workspaceLookup.getWorkspacePath(sessionId, signal)
      if (workspace === undefined || workspace === '') {
        throw new Error('session workspace directory is unavailable')
      }
      const wsReal = realpathSync(workspace)
      const candidate = isAbsolute(filePath) ? filePath : resolve(wsReal, filePath)
      const lstat = lstatSync(candidate)
      if (lstat.isSymbolicLink()) {
        // Resolve link target and enforce strict confinement inside the workspace.
        const resolvedTarget = realpathSync(candidate)
        if (!isPathInside(wsReal, resolvedTarget)) {
          throw new Error('symlink target escapes session workspace')
        }
      }
      const targetReal = realpathSync(candidate)
      if (!isPathInside(wsReal, targetReal)) {
        throw new Error('file path is outside the session workspace')
      }
      const dshHomeReal = options.dshHome !== undefined ? resolveRealOrAncestor(options.dshHome) : undefined
      const knowledgeReal = resolveRealOrAncestor(options.knowledgeDir)
      if (dshHomeReal !== undefined && isPathInside(dshHomeReal, targetReal)) {
        throw new Error('refusing to share files from dsh home directory')
      }
      if (isPathInside(knowledgeReal, targetReal)) {
        throw new Error('refusing to share files already inside knowledge directory')
      }
      if (isSensitivePath(targetReal)) {
        throw new Error('refusing to share sensitive credential file')
      }
      const info = statSync(targetReal)
      if (!info.isFile()) {
        throw new Error('only regular files can be shared')
      }
      const limitBytes = effectiveMaxFileBytes()
      if (info.size > limitBytes) {
        throw new Error(`file exceeds limit of ${limitBytes} bytes`)
      }
      const space = sync.getSnapshot().spaces.find(s => s.id === spaceId)
      if (space === undefined) throw new Error('target knowledge space is unavailable')
      const knownFilePaths = await resolveKnownFilePathsForUpload(space, targetRelPath, signal)
      const asSubmission = !canMaintainKnowledgePath(space, targetRelPath, knownFilePaths)
      return sync.uploadFileStream({
        spaceId,
        relPath: targetRelPath,
        ...(title !== undefined ? { title } : {}),
        ...(note !== undefined ? { note } : {}),
        filePath: targetReal,
        asSubmission,
        signal,
      })
    },

    async beginUpload(spaceId: string, relPath: string, title?: string, note?: string, totalBytes = 0, signal?: AbortSignal): Promise<{ uploadId: string }> {
      if (disposed) throw new Error('knowledge service disposed')
      pruneExpiredUploads()
      const limitBytes = effectiveMaxFileBytes()
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > limitBytes) {
        throw new Error(`file exceeds limit of ${limitBytes} bytes`)
      }
      const cleanRelPath = sync.normalizeSafeRelPath(relPath)
      const space = sync.getSnapshot().spaces.find(s => s.id === spaceId)
      if (space === undefined) {
        throw new Error('target knowledge space is unavailable')
      }
      if (uploads.size + pendingBegins >= MAX_ACTIVE_UPLOADS) {
        throw new Error('too many concurrent uploads')
      }
      pendingBegins += 1
      const uploadId = 'kbu_' + randomBytes(12).toString('base64url')
      const abortController = new AbortController()
      activeUploadAborts.set(uploadId, abortController)
      let streamingUploader: StreamingServerPartUploader | undefined
      let tempPath = ''
      try {
        mkdirSync(uploadRoot, { recursive: true, mode: 0o700 })
        const effectiveSignal = mergeUploadSignal(abortController, signal)
        if (totalBytes > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
          const knownFilePaths = await resolveKnownFilePathsForUpload(space, cleanRelPath, effectiveSignal)
          const asSubmission = !canMaintainKnowledgePath(space, cleanRelPath, knownFilePaths)
          streamingUploader = await sync.createStreamingUploader({
            spaceId,
            relPath: cleanRelPath,
            ...(title !== undefined ? { title } : {}),
            ...(note !== undefined ? { note } : {}),
            totalBytes,
            asSubmission,
            tempDir: uploadRoot,
            signal: effectiveSignal,
          })
        }
        if (disposed || effectiveSignal.aborted) {
          if (streamingUploader !== undefined) await streamingUploader.abort()
          throw new Error(disposed ? 'knowledge service disposed' : 'upload aborted')
        }
        if (streamingUploader === undefined) {
          tempPath = join(uploadRoot, uploadId + '.bin')
          writeFileSync(tempPath, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
        }
        uploads.set(uploadId, {
          id: uploadId,
          spaceId,
          relPath: cleanRelPath,
          title,
          note,
          totalBytes,
          receivedBytes: 0,
          tempPath,
          ...(streamingUploader !== undefined ? { streamingUploader } : {}),
          abortController,
          lastActivityAt: Date.now(),
          phase: 'receiving',
          writeChain: Promise.resolve(),
        })
        return { uploadId }
      } catch (err) {
        activeUploadAborts.delete(uploadId)
        if (streamingUploader !== undefined) await streamingUploader.abort()
        safeRemoveTempFile(tempPath)
        throw err
      } finally {
        pendingBegins -= 1
      }
    },

    async appendUploadChunk(uploadId: string, chunkBase64: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      pruneExpiredUploads()
      const session = uploads.get(uploadId)
      if (session === undefined || session.phase !== 'receiving') throw new Error('upload session not found')
      const cleaned = chunkBase64.replace(/\s+/g, '')
      const isSessionClosed = (): boolean => session.phase === 'closed' || session.abortController.signal.aborted
      const cleanupSession = async () => {
        session.phase = 'closed'
        session.abortController.abort()
        uploads.delete(uploadId)
        activeUploadAborts.delete(uploadId)
        if (session.streamingUploader !== undefined) await session.streamingUploader.abort()
        safeRemoveTempFile(session.tempPath)
      }
      const run = session.writeChain.then(async () => {
        if (isSessionClosed()) throw new Error('upload session not found')
        if (!BASE64_RE.test(cleaned)) {
          await cleanupSession()
          throw new Error('invalid base64 chunk')
        }
        const buf = Buffer.from(cleaned, 'base64')
        if (buf.length > MAX_CHUNK_BYTES) {
          await cleanupSession()
          throw new Error(`chunk exceeds limit of ${MAX_CHUNK_BYTES} bytes`)
        }
        const limitBytes = effectiveMaxFileBytes()
        if (session.receivedBytes + buf.length > limitBytes) {
          await cleanupSession()
          throw new Error(`file exceeds limit of ${limitBytes} bytes`)
        }
        if (session.totalBytes > 0 && session.receivedBytes + buf.length > session.totalBytes) {
          await cleanupSession()
          throw new Error(`upload exceeds declared size of ${session.totalBytes} bytes`)
        }
        const effectiveSignal = mergeUploadSignal(session.abortController, signal)
        if (session.streamingUploader !== undefined) {
          try {
            await session.streamingUploader.appendChunk(buf, effectiveSignal)
          } catch (err) {
            await cleanupSession()
            throw err
          }
        } else {
          try {
            await appendFile(session.tempPath, buf)
          } catch (err) {
            await cleanupSession()
            throw err
          }
        }
        if (isSessionClosed()) {
          if (session.streamingUploader !== undefined) await session.streamingUploader.abort()
          safeRemoveTempFile(session.tempPath)
          throw new Error('upload session closed')
        }
        session.receivedBytes += buf.length
        session.lastActivityAt = Date.now()
      })
      session.writeChain = run.catch(() => undefined)
      await run
      return { ok: true }
    },

    async abortUpload(uploadId: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      void signal
      activeUploadAborts.get(uploadId)?.abort()
      const session = uploads.get(uploadId)
      if (session !== undefined) {
        session.phase = 'closed'
        uploads.delete(uploadId)
        activeUploadAborts.delete(uploadId)
        await session.writeChain
        if (session.streamingUploader !== undefined) await session.streamingUploader.abort()
        safeRemoveTempFile(session.tempPath)
      }
      return { ok: true }
    },

    async finishUpload(uploadId: string, signal?: AbortSignal): Promise<{ ok: boolean; id: string }> {
      pruneExpiredUploads()
      const session = uploads.get(uploadId)
      if (session === undefined || session.phase !== 'receiving') throw new Error('upload session not found')
      session.phase = 'finishing'
      uploads.delete(uploadId)
      const effectiveSignal = mergeUploadSignal(session.abortController, signal)
      const runFinish = (async (): Promise<{ ok: boolean; id: string }> => {
        await session.writeChain
        try {
          if (disposed || effectiveSignal.aborted) {
            throw new Error('upload aborted')
          }
          if (session.totalBytes > 0 && session.receivedBytes !== session.totalBytes) {
            throw new Error(`upload incomplete: expected ${session.totalBytes} bytes, received ${session.receivedBytes}`)
          }
          if (session.streamingUploader !== undefined) {
            return await session.streamingUploader.finish(effectiveSignal)
          }
          const space = sync.getSnapshot().spaces.find(s => s.id === session.spaceId)
          if (space === undefined) throw new Error('target knowledge space is unavailable')
          const knownFilePaths = await resolveKnownFilePathsForUpload(space, session.relPath, effectiveSignal)
          const asSubmission = !canMaintainKnowledgePath(space, session.relPath, knownFilePaths)
          return await sync.uploadFileStream({
            spaceId: session.spaceId,
            relPath: session.relPath,
            ...(session.title !== undefined ? { title: session.title } : {}),
            ...(session.note !== undefined ? { note: session.note } : {}),
            filePath: session.tempPath,
            asSubmission,
            signal: effectiveSignal,
          })
        } catch (err) {
          if (session.streamingUploader !== undefined) await session.streamingUploader.abort()
          throw err
        } finally {
          session.phase = 'closed'
          activeUploadAborts.delete(uploadId)
          safeRemoveTempFile(session.tempPath)
        }
      })()
      finishingUploads.add(runFinish)
      void runFinish.finally(() => { finishingUploads.delete(runFinish) }).catch(() => undefined)
      return await runFinish
    },

    async deleteDocument(
      spaceId: string,
      docId: string,
      expected?: { expectedVersion?: number; expectedRevision?: number },
      signal?: AbortSignal,
    ): Promise<{ ok: boolean }> {
      return sync.deleteDocument(spaceId, docId, expected, signal)
    },

    async listSubmissions(spaceId?: string, signal?: AbortSignal): Promise<KnowledgeSubmissionView[]> {
      return sync.listSubmissions(spaceId, signal)
    },

    async reviewSubmission(submissionId: string, decision: string, reviewNote?: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      if (decision !== 'approve' && decision !== 'reject') throw new Error('invalid decision')
      return sync.reviewSubmission(submissionId, decision, reviewNote, signal)
    },

    async previewSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
      return sync.previewSubmission(submissionId, signal)
    },

    async downloadSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
      return sync.downloadSubmission(submissionId, signal)
    },

    async stageSubmissionForOpen(submissionId: string, signal?: AbortSignal): Promise<KnowledgeStagedSubmissionFile> {
      return sync.stageSubmissionForOpen(submissionId, signal)
    },

    async withdrawSubmission(submissionId: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      return sync.withdrawSubmission(submissionId, signal)
    },

    async createFolder(spaceId: string, path: string, signal?: AbortSignal): Promise<{ path: string; created: boolean }> {
      return sync.createFolder(spaceId, path, signal)
    },

    async renameFolder(spaceId: string, fromPrefix: string, toPrefix: string, targetSpaceId?: string, signal?: AbortSignal): Promise<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }> {
      return sync.renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId, signal)
    },

    async deleteFolder(spaceId: string, path: string, recursive?: boolean, signal?: AbortSignal): Promise<{ path: string; deletedDocuments: number; deletedFolders: number }> {
      return sync.deleteFolder(spaceId, path, recursive ?? false, signal)
    },

    async moveDocument(
      spaceId: string,
      docId: string,
      nextRelPath: string,
      targetSpaceId?: string,
      expected?: { expectedVersion?: number; expectedRevision?: number },
      signal?: AbortSignal,
    ): Promise<{ ok: boolean }> {
      return sync.moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected, signal)
    },

    async listSpaceMembers(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceMemberItem[]> {
      return sync.listSpaceMembers(spaceId, signal)
    },

    async listFolderPermissions(spaceId: string, signal?: AbortSignal): Promise<KnowledgeFolderPermissionItem[]> {
      return sync.listFolderPermissions(spaceId, signal)
    },

    async setFolderSharers(spaceId: string, pathPrefix: string, userIds: string[], signal?: AbortSignal): Promise<{ ok: boolean }> {
      return sync.setFolderSharers(spaceId, pathPrefix, userIds, signal)
    },

    async getOrgPicker(signal?: AbortSignal): Promise<KnowledgeOrgPickerData> {
      return sync.getOrgPicker(signal)
    },

    async createSpace(payload: CreateKnowledgeSpaceInput, signal?: AbortSignal): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
      return sync.createSpace(payload, signal)
    },

    async updateSpace(spaceId: string, patch: UpdateKnowledgeSpaceInput, signal?: AbortSignal): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
      return sync.updateSpace(spaceId, patch, signal)
    },

    async archiveSpace(spaceId: string, signal?: AbortSignal): Promise<{ ok: boolean; snapshot: KnowledgeSnapshot }> {
      return sync.archiveSpace(spaceId, signal)
    },

    async updateSpaceMembers(spaceId: string, members: KnowledgeSpaceMemberWriteItem[], signal?: AbortSignal): Promise<KnowledgeSpaceMemberItem[]> {
      return sync.updateSpaceMembers(spaceId, members, signal)
    },

    dispose(): void {
      disposed = true
      for (const controller of activeUploadAborts.values()) controller.abort()
      activeUploadAborts.clear()
      const active = [...uploads.values()]
      uploads.clear()
      for (const session of active) {
        session.phase = 'closed'
        void session.writeChain.finally(async () => {
          if (session.streamingUploader !== undefined) await session.streamingUploader.abort()
          safeRemoveTempFile(session.tempPath)
        })
      }
      if (active.length === 0 && finishingUploads.size === 0) cleanupUploadDir()
    },

    async close(): Promise<void> {
      disposed = true
      for (const controller of activeUploadAborts.values()) controller.abort()
      activeUploadAborts.clear()
      const active = [...uploads.values()]
      uploads.clear()
      for (const session of active) {
        session.phase = 'closed'
      }
      await Promise.allSettled([
        ...active.map(async (session) => {
          try {
            await session.writeChain
          } finally {
            if (session.streamingUploader !== undefined) await session.streamingUploader.abort()
            safeRemoveTempFile(session.tempPath)
          }
        }),
        ...finishingUploads,
      ])
      cleanupUploadDir()
    },
  }

  service.typertRemote = {
    service,
    serviceKey: KNOWLEDGE_SERVICE_KEY,
    namespace: KNOWLEDGE_NAMESPACE,
  }
  return service
}
