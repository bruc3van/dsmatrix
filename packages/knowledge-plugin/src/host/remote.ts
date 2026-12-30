/**
 * Host RPC service (`dsmatrixKnowledge`, namespace `knowledge`).
 * Enforces realpath workspace confinement for session file sharing and uses
 * chunked uploads for browser-selected files (no arbitrary local-path upload RPC).
 */

import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  KNOWLEDGE_NAMESPACE, KNOWLEDGE_SERVICE_KEY,
  canMaintainKnowledgePath,
  normalizePosixPath,
  type CreateKnowledgeSpaceInput,
  type KnowledgeAttachmentRef,
  type KnowledgeDocumentDownload,
  type KnowledgeDocumentItem,
  type KnowledgeDocumentPreview,
  type KnowledgeEntryItem,
  type KnowledgeFolderPermissionItem,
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
  options: { dshHome?: string; knowledgeDir: string; maxFileBytes: number },
) {
  const uploads = new Map<string, UploadSession>()
  const uploadRoot = join(resolve(options.knowledgeDir), '.uploads')
  const cleanupUploadDir = () => {
    try {
      if (!existsSync(uploadRoot)) return
      for (const name of readdirSync(uploadRoot)) {
        rmSync(join(uploadRoot, name), { force: true, recursive: true })
      }
    } catch {
      // Ignore cleanup failures during startup/shutdown.
    }
  }
  const pruneExpiredUploads = (now = Date.now()) => {
    for (const [id, session] of uploads.entries()) {
      if (session.phase === 'receiving' && now - session.lastActivityAt > UPLOAD_IDLE_TTL_MS) {
        session.phase = 'closed'
        uploads.delete(id)
        void session.writeChain.finally(() => { rmSync(session.tempPath, { force: true }) })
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
      if (info.size > options.maxFileBytes) {
        throw new Error(`file exceeds limit of ${options.maxFileBytes} bytes`)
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
      void signal
      pruneExpiredUploads()
      if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > options.maxFileBytes) {
        throw new Error(`file exceeds limit of ${options.maxFileBytes} bytes`)
      }
      const space = sync.getSnapshot().spaces.find(s => s.id === spaceId)
      if (space === undefined) {
        throw new Error('target knowledge space is unavailable')
      }
      if (uploads.size >= MAX_ACTIVE_UPLOADS) {
        throw new Error('too many concurrent uploads')
      }
      mkdirSync(uploadRoot, { recursive: true, mode: 0o700 })
      const uploadId = 'kbu_' + randomBytes(12).toString('base64url')
      const tempPath = join(uploadRoot, uploadId + '.bin')
      writeFileSync(tempPath, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
      uploads.set(uploadId, {
        id: uploadId,
        spaceId,
        relPath,
        title,
        note,
        totalBytes,
        receivedBytes: 0,
        tempPath,
        lastActivityAt: Date.now(),
        phase: 'receiving',
        writeChain: Promise.resolve(),
      })
      return { uploadId }
    },

    async appendUploadChunk(uploadId: string, chunkBase64: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      void signal
      pruneExpiredUploads()
      const session = uploads.get(uploadId)
      if (session === undefined || session.phase !== 'receiving') throw new Error('upload session not found')
      const cleaned = chunkBase64.replace(/\s+/g, '')
      const isSessionClosed = (): boolean => session.phase === 'closed'
      const run = session.writeChain.then(async () => {
        if (isSessionClosed()) throw new Error('upload session not found')
        if (!BASE64_RE.test(cleaned)) {
          session.phase = 'closed'
          uploads.delete(uploadId)
          rmSync(session.tempPath, { force: true })
          throw new Error('invalid base64 chunk')
        }
        const buf = Buffer.from(cleaned, 'base64')
        if (buf.length > MAX_CHUNK_BYTES) {
          session.phase = 'closed'
          uploads.delete(uploadId)
          rmSync(session.tempPath, { force: true })
          throw new Error(`chunk exceeds limit of ${MAX_CHUNK_BYTES} bytes`)
        }
        if (session.receivedBytes + buf.length > options.maxFileBytes) {
          session.phase = 'closed'
          uploads.delete(uploadId)
          rmSync(session.tempPath, { force: true })
          throw new Error(`file exceeds limit of ${options.maxFileBytes} bytes`)
        }
        await appendFile(session.tempPath, buf)
        if (isSessionClosed()) {
          rmSync(session.tempPath, { force: true })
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
      const session = uploads.get(uploadId)
      if (session !== undefined) {
        session.phase = 'closed'
        uploads.delete(uploadId)
        await session.writeChain
        rmSync(session.tempPath, { force: true })
      }
      return { ok: true }
    },

    async finishUpload(uploadId: string, signal?: AbortSignal): Promise<{ ok: boolean; id: string }> {
      pruneExpiredUploads()
      const session = uploads.get(uploadId)
      if (session === undefined || session.phase !== 'receiving') throw new Error('upload session not found')
      session.phase = 'finishing'
      uploads.delete(uploadId)
      await session.writeChain
      try {
        if (session.totalBytes > 0 && session.receivedBytes !== session.totalBytes) {
          throw new Error(`upload incomplete: expected ${session.totalBytes} bytes, received ${session.receivedBytes}`)
        }
        const space = sync.getSnapshot().spaces.find(s => s.id === session.spaceId)
        if (space === undefined) throw new Error('target knowledge space is unavailable')
        const knownFilePaths = await resolveKnownFilePathsForUpload(space, session.relPath, signal)
        const asSubmission = !canMaintainKnowledgePath(space, session.relPath, knownFilePaths)
        return await sync.uploadFileStream({
          spaceId: session.spaceId,
          relPath: session.relPath,
          ...(session.title !== undefined ? { title: session.title } : {}),
          ...(session.note !== undefined ? { note: session.note } : {}),
          filePath: session.tempPath,
          asSubmission,
          signal,
        })
      } finally {
        session.phase = 'closed'
        rmSync(session.tempPath, { force: true })
      }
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
      const active = [...uploads.values()]
      uploads.clear()
      for (const session of active) {
        session.phase = 'closed'
        void session.writeChain.finally(() => {
          rmSync(session.tempPath, { force: true })
        })
      }
      if (active.length === 0) cleanupUploadDir()
    },

    async close(): Promise<void> {
      const active = [...uploads.values()]
      uploads.clear()
      for (const session of active) {
        session.phase = 'closed'
      }
      await Promise.allSettled(active.map(async (session) => {
        try {
          await session.writeChain
        } finally {
          rmSync(session.tempPath, { force: true })
        }
      }))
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
