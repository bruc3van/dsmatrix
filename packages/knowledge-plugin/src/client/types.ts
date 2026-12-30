import type {
  CreateKnowledgeSpaceInput,
  KnowledgeAttachmentRef,
  KnowledgeDocConcurrencyExpectation,
  KnowledgeDocumentDownload,
  KnowledgeDocumentItem,
  KnowledgeDocumentPreview,
  KnowledgeEntryItem,
  KnowledgeFolderPermissionItem,
  KnowledgeOrgPickerData,
  KnowledgeSnapshot,
  KnowledgeSpaceMemberItem,
  KnowledgeSpaceMemberWriteItem,
  KnowledgeSpaceState,
  KnowledgeSpaceTree,
  KnowledgeStagedSubmissionFile,
  KnowledgeSubmissionView,
  UpdateKnowledgeSpaceInput,
} from '../shared/types.ts'

export interface RemoteResult<T> {
  readonly ok: true
  readonly value: T
}

export interface RemoteFailure {
  readonly ok: false
  readonly error: { message?: string; code?: string }
}

export type RemoteOutcome<T> = RemoteResult<T> | RemoteFailure

export interface KnowledgeRemoteClient {
  getSnapshot(signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeSnapshot>>
  watch(signal: AbortSignal): AsyncIterable<KnowledgeSnapshot>
  listEntries(spaceId: string, prefix?: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeEntryItem[]>>
  listSpaceDocuments(spaceId: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeDocumentItem[]>>
  listSpaceTree?(spaceId: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeSpaceTree>>
  previewDocument(spaceId: string, relPath: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeDocumentPreview>>
  downloadDocument(spaceId: string, relPath: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeDocumentDownload>>
  requestDocumentTicket?(spaceId: string, relPath: string, mode?: string, signal?: AbortSignal): Promise<RemoteOutcome<{ url: string; expiresAt: string; fileName: string; sizeBytes: number; mimeType: string; mode: 'download' | 'preview' } | { unsupported: true }>>
  requestSubmissionTicket?(submissionId: string, mode?: string, signal?: AbortSignal): Promise<RemoteOutcome<{ url: string; expiresAt: string; fileName: string; sizeBytes: number; mimeType: string; mode: 'download' | 'preview' } | { unsupported: true }>>
  materializeDocument?(spaceId: string, relPath: string, signal?: AbortSignal): Promise<RemoteOutcome<{ localPath: string; fileName: string; relPath: string; sizeBytes: number; mimeType: string; safeDirectOpen: boolean; synced: boolean }>>
  searchFiles(query: string, limit?: number, spaceId?: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeEntryItem[]>>
  syncNow(signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeSnapshot>>
  abortUpload(uploadId: string, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean }>>
  setSubscription(spaceId: string, subscribed: boolean, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeSnapshot>>
  getAttachments(sessionId?: string, workspacePath?: string, signal?: AbortSignal): Promise<RemoteOutcome<{ workspace: KnowledgeAttachmentRef[]; session: KnowledgeAttachmentRef[]; effective: KnowledgeAttachmentRef[] }>>
  setAttachments(scope: string, key: string, items: KnowledgeAttachmentRef[], signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeAttachmentRef[]>>
  submitDocumentFromSession(sessionId: string, filePath: string, spaceId: string, targetRelPath: string, title?: string, note?: string, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean; id: string }>>
  beginUpload(spaceId: string, relPath: string, title?: string, note?: string, totalBytes?: number, signal?: AbortSignal): Promise<RemoteOutcome<{ uploadId: string }>>
  appendUploadChunk(uploadId: string, chunkBase64: string, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean }>>
  finishUpload(uploadId: string, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean; id: string }>>
  deleteDocument(spaceId: string, docId: string, expected: KnowledgeDocConcurrencyExpectation | undefined, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean }>>
  listSubmissions(spaceId?: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeSubmissionView[]>>
  reviewSubmission(submissionId: string, decision: string, reviewNote?: string, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean }>>
  previewSubmission(submissionId: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeDocumentPreview>>
  downloadSubmission(submissionId: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeDocumentDownload>>
  stageSubmissionForOpen(submissionId: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeStagedSubmissionFile>>
  withdrawSubmission(submissionId: string, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean }>>
  createFolder(spaceId: string, path: string, signal?: AbortSignal): Promise<RemoteOutcome<{ path: string; created: boolean }>>
  renameFolder(spaceId: string, fromPrefix: string, toPrefix: string, targetSpaceId: string | undefined, signal?: AbortSignal): Promise<RemoteOutcome<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }>>
  deleteFolder(spaceId: string, path: string, recursive?: boolean, signal?: AbortSignal): Promise<RemoteOutcome<{ path: string; deletedDocuments: number; deletedFolders: number }>>
  moveDocument(spaceId: string, docId: string, nextRelPath: string, targetSpaceId: string | undefined, expected: KnowledgeDocConcurrencyExpectation | undefined, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean }>>
  listSpaceMembers(spaceId: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeSpaceMemberItem[]>>
  listFolderPermissions(spaceId: string, signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeFolderPermissionItem[]>>
  setFolderSharers(spaceId: string, pathPrefix: string, userIds: string[], signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean }>>
  getOrgPicker?(signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeOrgPickerData>>
  createSpace?(payload: CreateKnowledgeSpaceInput, signal?: AbortSignal): Promise<RemoteOutcome<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }>>
  updateSpace?(spaceId: string, patch: UpdateKnowledgeSpaceInput, signal?: AbortSignal): Promise<RemoteOutcome<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }>>
  archiveSpace?(spaceId: string, signal?: AbortSignal): Promise<RemoteOutcome<{ ok: boolean; snapshot: KnowledgeSnapshot }>>
  updateSpaceMembers?(spaceId: string, members: KnowledgeSpaceMemberWriteItem[], signal?: AbortSignal): Promise<RemoteOutcome<KnowledgeSpaceMemberItem[]>>
}

export interface DesktopFilesClient {
  open(request: { path: string; action?: 'reveal' }, signal?: AbortSignal): Promise<RemoteOutcome<{ opened: true }>>
}

export interface RemoteStreamItem<T> {
  readonly value: T
  accept(): void
}

export interface RemoteStreamHandle<T> extends AsyncIterable<RemoteStreamItem<T>> {
  dispose(): Promise<void> | void
}

export type FiberLike = (() => void | Promise<void>) | { dispose(): void | Promise<void> }

export interface SessionListSnapshotLike {
  ids?: readonly string[]
  byId?: Record<string, { cwd?: string; projectionValues?: { workingDirectory?: string } } | undefined>
  projectionsBySession?: Record<string, { values?: { workingDirectory?: string } } | undefined>
}

export interface KnowledgeClientContext {
  get?(name: string): unknown
  effect(callback: () => void | (() => void), label?: string): () => void
  inject(deps: readonly string[], callback: (ctx: KnowledgeClientContext) => void | (() => void)): FiberLike
  remote: {
    $mount(contribution: unknown): Promise<() => Promise<void>>
    $stream<T>(options: {
      name: string
      open: (signal: AbortSignal) => AsyncIterable<T>
      ended: (accepted: boolean) => Error
      carrierFailed?: (error: unknown) => void
    }): RemoteStreamHandle<T>
    knowledge?: KnowledgeRemoteClient
    desktopFiles?: DesktopFilesClient
  }
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(namespace: string): (key: string, params?: Record<string, string | number>) => string
  }
  slots: {
    inject(key: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  sessions?: {
    binding?(sessionId: string): { session?: { projections?: { faceOf?(name: string): { getSnapshot(): string | undefined } } } } | undefined
    list?: { getSnapshot(): SessionListSnapshotLike }
  }
  inputTriggers?: {
    registerSource(source: Record<string, unknown>): () => void
  }
  commandUi?: {
    register(contribution: {
      name: string
      label?(): string
      description?(): string
      icon?: unknown
      available(session: { sessionId: string }): boolean
      ui: { kind: 'action'; run(session: { sessionId: string }): void }
    }): () => void
  }
  contextMenus?: {
    register(contribution: Record<string, unknown>): () => void
    notify?(message: string, ok?: boolean): void
  }
  sidebarRightTabs?: {
    register(def: Record<string, unknown>): () => void
  }
  sidebarRight?: {
    mounted: { getSnapshot(): string | undefined; subscribe?(listener: () => void): () => void }
    openResource(address: string, options?: Record<string, unknown>): void
    openTab(kind: string, options?: Record<string, unknown>): void
  }
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string
