import type {
  CordisClientContext,
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeSnapshot,
  WorkbenchKnowledgeSpace,
} from './types.ts'

export const KB_UPLOAD_CHUNK_BYTES = 1024 * 1024
const BASE64_SLICE = 8192

export function kbBytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += BASE64_SLICE) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + BASE64_SLICE))
    parts.push(String.fromCharCode.apply(null, Array.from(slice)))
  }
  return btoa(parts.join(''))
}

function formatKbBytesSimple(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  const mb = bytes / (1024 * 1024)
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
}

export function resolveSafeKnowledgeTicketUrl(rawUrl: string): string | undefined {
  if (rawUrl.trim() === '') return undefined
  const loc = typeof window !== 'undefined' ? window.location : undefined
  const baseOrigin = loc !== undefined && loc.origin !== '' && loc.origin !== 'null'
    ? loc.origin
    : undefined
  let parsed: URL
  try {
    parsed = baseOrigin !== undefined ? new URL(rawUrl, baseOrigin) : new URL(rawUrl)
  } catch (_invalidTicketUrl) {
    // Reject malformed ticket URLs before rendering or triggering downloads.
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  if (!parsed.pathname.startsWith('/v1/knowledge/ticket/')) return undefined
  const isWebManagedAppPage = loc !== undefined && loc.pathname.startsWith('/app/')
  if (isWebManagedAppPage && baseOrigin !== undefined && parsed.origin !== baseOrigin) {
    return `${baseOrigin}${parsed.pathname}${parsed.search}`
  }
  return parsed.href
}

export function createLiveKnowledgeActions(deps: {
  remoteKnowledge: NonNullable<NonNullable<CordisClientContext['remote']>['knowledge']>
  applyKnowledgeSnapshot: (snap: WorkbenchKnowledgeSnapshot) => void
  getSpaces: () => WorkbenchKnowledgeSpace[]
  getMaxFileBytes: () => number | undefined
  formatRemoteError: (error: { message?: string; code?: string } | undefined) => string
  extractRemoteErrorCode: (error: { message?: string; code?: string } | undefined) => string | undefined
  knowledgeError: (error: unknown) => string
  t: TranslateFn
}): WorkbenchKnowledgeActions {
  const {
    remoteKnowledge,
    applyKnowledgeSnapshot,
    getSpaces,
    getMaxFileBytes,
    formatRemoteError,
    extractRemoteErrorCode,
    knowledgeError,
    t,
  } = deps

  return {
    async syncNow() {
      const res = await remoteKnowledge.syncNow()
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      applyKnowledgeSnapshot(res.value)
      if (typeof res.value.authError === 'string' && res.value.authError !== '') {
        return { ok: false, error: t('wb.kb.authError') }
      }
      return { ok: true }
    },
    async setSubscription(spaceId, subscribed) {
      const res = await remoteKnowledge.setSubscription(spaceId, subscribed)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      applyKnowledgeSnapshot(res.value)
      return { ok: true }
    },
    async listSpaceDocuments(spaceId) {
      const res = await remoteKnowledge.listSpaceDocuments(spaceId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, documents: res.value }
    },
    async listSpaceTree(spaceId) {
      if (typeof remoteKnowledge.listSpaceTree === 'function') {
        const res = await remoteKnowledge.listSpaceTree(spaceId)
        if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
        return { ok: true, documents: res.value.documents, folders: res.value.folders }
      }
      const docsRes = await remoteKnowledge.listSpaceDocuments(spaceId)
      if (!docsRes.ok) return { ok: false, error: formatRemoteError(docsRes.error) }
      const space = getSpaces().find(s => s.id === spaceId)
      return { ok: true, documents: docsRes.value, folders: space?.folders ?? [] }
    },
    async previewDocument(spaceId, relPath) {
      const res = await remoteKnowledge.previewDocument(spaceId, relPath)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, preview: res.value }
    },
    async downloadDocument(spaceId, relPath) {
      if (typeof remoteKnowledge.requestDocumentTicket === 'function') {
        const ticketRes = await remoteKnowledge.requestDocumentTicket(spaceId, relPath, 'download')
        if (ticketRes.ok && !('unsupported' in ticketRes.value) && typeof ticketRes.value.url === 'string') {
          const safeUrl = resolveSafeKnowledgeTicketUrl(ticketRes.value.url)
          if (safeUrl !== undefined) {
            return { ok: true, downloadUrl: safeUrl, fileName: ticketRes.value.fileName }
          }
        }
      }
      const res = await remoteKnowledge.downloadDocument(spaceId, relPath)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, file: res.value }
    },
    async uploadFile(spaceId, relPath, file, options) {
      if (
        typeof remoteKnowledge.beginUpload !== 'function'
        || typeof remoteKnowledge.appendUploadChunk !== 'function'
        || typeof remoteKnowledge.finishUpload !== 'function'
      ) {
        return { ok: false, error: 'Upload not supported by knowledge plugin' }
      }
      const maxBytes = getMaxFileBytes()
      if (maxBytes !== undefined && maxBytes > 0 && file.size > maxBytes) {
        return { ok: false, error: t('wb.kb.err.fileTooLargeWithLimit', { limit: formatKbBytesSimple(maxBytes) }) }
      }
      const isAborted = (): boolean => options?.signal?.aborted === true
      if (isAborted()) {
        return { ok: false, error: t('wb.kb.err.aborted') }
      }
      const started = await remoteKnowledge.beginUpload(spaceId, relPath, file.name, undefined, file.size)
      if (!started.ok) return { ok: false, error: formatRemoteError(started.error) }
      const uploadId = started.value.uploadId
      let abortedOnServer = false
      const abortBestEffort = async (): Promise<void> => {
        if (abortedOnServer) return
        abortedOnServer = true
        try {
          await remoteKnowledge.abortUpload?.(uploadId)
        } catch (_abortCleanupErr) {
          // Best-effort upload cleanup must not mask the original error or abort status.
        }
      }
      if (isAborted()) {
        await abortBestEffort()
        return { ok: false, error: t('wb.kb.err.aborted') }
      }
      try {
        for (let offset = 0; offset < file.size; offset += KB_UPLOAD_CHUNK_BYTES) {
          if (isAborted()) {
            await abortBestEffort()
            return { ok: false, error: t('wb.kb.err.aborted') }
          }
          const end = Math.min(file.size, offset + KB_UPLOAD_CHUNK_BYTES)
          const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer())
          if (isAborted()) {
            await abortBestEffort()
            return { ok: false, error: t('wb.kb.err.aborted') }
          }
          const appended = await remoteKnowledge.appendUploadChunk(uploadId, kbBytesToBase64(chunk))
          if (!appended.ok) {
            await abortBestEffort()
            if (isAborted()) {
              return { ok: false, error: t('wb.kb.err.aborted') }
            }
            return { ok: false, error: formatRemoteError(appended.error) }
          }
          if (isAborted()) {
            await abortBestEffort()
            return { ok: false, error: t('wb.kb.err.aborted') }
          }
          options?.onProgress?.(end, file.size)
        }
        if (isAborted()) {
          await abortBestEffort()
          return { ok: false, error: t('wb.kb.err.aborted') }
        }
        const finished = await remoteKnowledge.finishUpload(uploadId)
        if (!finished.ok) return { ok: false, error: formatRemoteError(finished.error) }
        return { ok: true }
      } catch (error) {
        await abortBestEffort()
        if (isAborted()) {
          return { ok: false, error: t('wb.kb.err.aborted') }
        }
        return { ok: false, error: knowledgeError(error) }
      }
    },
    async deleteDocument(spaceId, docId, expected) {
      if (typeof remoteKnowledge.deleteDocument !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.deleteDocument(spaceId, docId, expected)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error), errorCode: extractRemoteErrorCode(res.error) }
      return { ok: true }
    },
    async moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected) {
      if (typeof remoteKnowledge.moveDocument !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.moveDocument(spaceId, docId, nextRelPath, targetSpaceId, expected)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error), errorCode: extractRemoteErrorCode(res.error) }
      return { ok: true }
    },
    async createFolder(spaceId, path) {
      if (typeof remoteKnowledge.createFolder !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.createFolder(spaceId, path)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, path: res.value.path }
    },
    async renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId) {
      if (typeof remoteKnowledge.renameFolder !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.renameFolder(spaceId, fromPrefix, toPrefix, targetSpaceId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true }
    },
    async deleteFolder(spaceId, path, recursive) {
      if (typeof remoteKnowledge.deleteFolder !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.deleteFolder(spaceId, path, recursive)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true }
    },
    async listSpaceMembers(spaceId) {
      if (typeof remoteKnowledge.listSpaceMembers !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.listSpaceMembers(spaceId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, members: res.value }
    },
    async listFolderPermissions(spaceId) {
      if (typeof remoteKnowledge.listFolderPermissions !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.listFolderPermissions(spaceId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, permissions: res.value }
    },
    async setFolderSharers(spaceId, pathPrefix, userIds) {
      if (typeof remoteKnowledge.setFolderSharers !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.setFolderSharers(spaceId, pathPrefix, userIds)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true }
    },
    async listSubmissions(spaceId) {
      if (typeof remoteKnowledge.listSubmissions !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.listSubmissions(spaceId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, submissions: res.value }
    },
    async reviewSubmission(submissionId, decision, reviewNote) {
      if (typeof remoteKnowledge.reviewSubmission !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.reviewSubmission(submissionId, decision, reviewNote)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true }
    },
    async previewSubmission(submissionId) {
      if (typeof remoteKnowledge.previewSubmission !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.previewSubmission(submissionId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, preview: res.value }
    },
    async downloadSubmission(submissionId) {
      if (typeof remoteKnowledge.requestSubmissionTicket === 'function') {
        const ticketRes = await remoteKnowledge.requestSubmissionTicket(submissionId, 'download')
        if (ticketRes.ok && !('unsupported' in ticketRes.value) && typeof ticketRes.value.url === 'string') {
          const safeUrl = resolveSafeKnowledgeTicketUrl(ticketRes.value.url)
          if (safeUrl !== undefined) {
            return { ok: true, downloadUrl: safeUrl, fileName: ticketRes.value.fileName }
          }
        }
      }
      if (typeof remoteKnowledge.downloadSubmission !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.downloadSubmission(submissionId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, file: res.value }
    },
    async withdrawSubmission(submissionId) {
      if (typeof remoteKnowledge.withdrawSubmission !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.withdrawSubmission(submissionId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true }
    },
    async getOrgPicker() {
      if (typeof remoteKnowledge.getOrgPicker !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.getOrgPicker()
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, data: res.value }
    },
    async createSpace(payload) {
      if (typeof remoteKnowledge.createSpace !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.createSpace(payload)
      if (!res.ok) {
        return {
          ok: false,
          error: formatRemoteError(res.error),
          ...(typeof res.error?.code === 'string' ? { errorCode: res.error.code } : {}),
        }
      }
      applyKnowledgeSnapshot(res.value.snapshot)
      return { ok: true, space: res.value.space }
    },
    async updateSpace(spaceId, patch) {
      if (typeof remoteKnowledge.updateSpace !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.updateSpace(spaceId, patch)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      applyKnowledgeSnapshot(res.value.snapshot)
      return { ok: true, space: res.value.space }
    },
    async archiveSpace(spaceId) {
      if (typeof remoteKnowledge.archiveSpace !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.archiveSpace(spaceId)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      applyKnowledgeSnapshot(res.value.snapshot)
      return { ok: true }
    },
    async updateSpaceMembers(spaceId, members) {
      if (typeof remoteKnowledge.updateSpaceMembers !== 'function') return { ok: false, error: 'Unsupported' }
      const res = await remoteKnowledge.updateSpaceMembers(spaceId, members)
      if (!res.ok) return { ok: false, error: formatRemoteError(res.error) }
      return { ok: true, members: res.value }
    },
  }
}
