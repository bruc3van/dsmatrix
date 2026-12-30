import { type CreateKnowledgeSpaceInput, type KnowledgeAccessTicket, type KnowledgeAttachmentRef, type KnowledgeCreationPolicy, type KnowledgeDocumentDownload, type KnowledgeDocumentItem, type KnowledgeDocumentPreview, type KnowledgeEntryItem, type KnowledgeFolderPermissionItem, type KnowledgeMaterializedFile, type KnowledgeOrgPickerData, type KnowledgePluginConfig, type KnowledgeSnapshot, type KnowledgeSpaceMemberItem, type KnowledgeSpaceMemberWriteItem, type KnowledgeSpaceState, type KnowledgeSpaceTree, type KnowledgeStagedSubmissionFile, type KnowledgeSubmissionView, normalizePosixPath, type UpdateKnowledgeSpaceInput } from '../shared/types.ts'
import type { KnowledgeAttachmentsStore } from './attachments.ts'
import { computePhysicalBytes } from './fs-store.ts'
import { type CachedOptionalManifest, FETCH_DEFAULT_TIMEOUT_MS, isValidSlug, type LedgerDocument, type LedgerSpaceEntry, LOCKED_SPACE_RETRY_MAX_MS, LOCKED_SPACE_RETRY_MS, type ManifestDocumentEntry, type ManifestResponse, ON_DEMAND_CACHE_DIRNAME, type OnDemandFetchResult, type PreviewErrorMeta, REVIEW_CACHE_DIRNAME, SAFE_SPACE_ID_RE, type ServerSpaceSummaryResponse, type SyncEngineHost, WATCHER_RESTART_MS } from './sync-types.ts'
import { existsSync, type FSWatcher, mkdirSync, watch } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DESIRED_SPACES_FILENAME, LEDGER_DIRNAME, LEDGER_FILENAME, OBJECTS_DIRNAME, type DesiredSpaceSummary, type KnowledgeOnDemandDocument, type KnowledgeServerSearchHit } from './sync-types.ts'
import { applySubscriptionOverrides as fs_store_applySubscriptionOverrides, readDesiredCatalogFromDisk as fs_store_readDesiredCatalogFromDisk, readDesiredCatalog as fs_store_readDesiredCatalog, readDesiredSpaces as fs_store_readDesiredSpaces, toDesiredSpaceSummary as fs_store_toDesiredSpaceSummary, spaceLedgerPath as fs_store_spaceLedgerPath, readLedgerSync as fs_store_readLedgerSync, writeSpaceLedgerAtomic as fs_store_writeSpaceLedgerAtomic, deleteSpaceLedgerAtomic as fs_store_deleteSpaceLedgerAtomic, objectPath as fs_store_objectPath, safeSpaceFilePath as fs_store_safeSpaceFilePath, ensureExplicitFolders as fs_store_ensureExplicitFolders, pruneUntrackedSpaceFiles as fs_store_pruneUntrackedSpaceFiles, getAttachmentSignatures as fs_store_getAttachmentSignatures, getAttachmentSignature as fs_store_getAttachmentSignature, removeSpaceDirectory as fs_store_removeSpaceDirectory, probeHardlinkSupport as fs_store_probeHardlinkSupport, readLocalSpaceFilePrefix as fs_store_readLocalSpaceFilePrefix, readLocalSpaceFile as fs_store_readLocalSpaceFile } from './fs-store.ts'
import { cleanupReviewCache as cache_manager_cleanupReviewCache, cleanupOnDemandCache as cache_manager_cleanupOnDemandCache, touchOnDemandCachePath as cache_manager_touchOnDemandCachePath, pinOnDemandPath as cache_manager_pinOnDemandPath, unpinOnDemandPath as cache_manager_unpinOnDemandPath, pruneOnDemandCache as cache_manager_pruneOnDemandCache, pruneReviewCache as cache_manager_pruneReviewCache, removeOnDemandSpaceCache as cache_manager_removeOnDemandSpaceCache, pruneRevokedOnDemandCaches as cache_manager_pruneRevokedOnDemandCaches, readCachedOnDemandSlice as cache_manager_readCachedOnDemandSlice, readCachedOnDemandPrefix as cache_manager_readCachedOnDemandPrefix, getOptionalSpaceManifest as cache_manager_getOptionalSpaceManifest, fetchManifest as cache_manager_fetchManifest } from './cache-manager.ts'
import { listSpaceDirectoryForTool as tickets_listSpaceDirectoryForTool, materializeDocument as tickets_materializeDocument, requestDocumentTicket as tickets_requestDocumentTicket, requestSubmissionTicket as tickets_requestSubmissionTicket } from './tickets-and-materialize.ts'
import { createStreamingServerPartUploader as chunked_createStreamingServerPartUploader, type StreamingServerPartUploader } from './chunked-upload.ts'
import { cancelBody as api_client_cancelBody, fetchWithAuth as api_client_fetchWithAuth, validateServerSpaceList as api_client_validateServerSpaceList, refreshCatalogFromServer as api_client_refreshCatalogFromServer, downloadBlobToObject as api_client_downloadBlobToObject, runPool as api_client_runPool, fetchSpaceChangesOrManifest as api_client_fetchSpaceChangesOrManifest, fetchBlobBytes as api_client_fetchBlobBytes, setSubscription as api_client_setSubscription, uploadFileStream as api_client_uploadFileStream, deleteDocument as api_client_deleteDocument, listSubmissions as api_client_listSubmissions, reviewSubmission as api_client_reviewSubmission, downloadSubmission as api_client_downloadSubmission, withdrawSubmission as api_client_withdrawSubmission, createFolder as api_client_createFolder, renameFolder as api_client_renameFolder, deleteFolder as api_client_deleteFolder, moveDocument as api_client_moveDocument, listSpaceMembers as api_client_listSpaceMembers, listFolderPermissions as api_client_listFolderPermissions, setFolderSharers as api_client_setFolderSharers, getOrgPicker as api_client_getOrgPicker, createSpace as api_client_createSpace, updateSpace as api_client_updateSpace, archiveSpace as api_client_archiveSpace, updateSpaceMembers as api_client_updateSpaceMembers } from './api-client.ts'
import { refreshSpacesFromDesiredCatalog as reconcile_space_refreshSpacesFromDesiredCatalog, refreshSpacesFromDesired as reconcile_space_refreshSpacesFromDesired, performSync as reconcile_space_performSync } from './reconcile-space.ts'
import { listEntries as search_preview_listEntries, isDocumentSyncedLocally as search_preview_isDocumentSyncedLocally, searchFiles as search_preview_searchFiles, searchServer as search_preview_searchServer, searchFilesFused as search_preview_searchFilesFused, readDocumentOnDemand as search_preview_readDocumentOnDemand, listSpaceTree as search_preview_listSpaceTree, listSpaceDocuments as search_preview_listSpaceDocuments, resolveDocumentSource as search_preview_resolveDocumentSource, previewDocument as search_preview_previewDocument, downloadDocument as search_preview_downloadDocument, previewSubmission as search_preview_previewSubmission, stageSubmissionForOpen as search_preview_stageSubmissionForOpen } from './search-preview.ts'

export {
  DESIRED_SPACES_FILENAME,
  LEDGER_FILENAME,
  LEDGER_DIRNAME,
  OBJECTS_DIRNAME,
  type DesiredSpaceSummary,
  type KnowledgeServerSearchHit,
  type KnowledgeOnDemandDocument,
}

export class KnowledgeSyncEngine implements SyncEngineHost {
  /** @internal */ readonly knowledgeDir: string
  /** @internal */ readonly desiredFile: string
  /** @internal */ readonly ledgerFile: string
  /** @internal */ readonly ledgerDir: string
  /** @internal */ readonly objectsDir: string
  /** @internal */ readonly reviewCacheDir: string
  /** @internal */ readonly onDemandCacheDir: string
  /** @internal */ readonly serverUrl: string
  /** @internal */ readonly credentialName: string
  /** @internal */ maxFileBytes: number
  /** @internal */ autoSyncMaxFileBytes: number
  /** @internal */ readonly maxLocalBytes: number
  /** @internal */ watcher: FSWatcher | undefined
  /** @internal */ watcherRestartTimer: ReturnType<typeof setTimeout> | undefined
  /** @internal */ spaceWatchers = new Map<string, FSWatcher>()
  /** @internal */ spaceDirtyGen = new Map<string, number>()
  /** @internal */ spaceCleanGen = new Map<string, number>()
  /** @internal */ spaceLastFullAuditAt = new Map<string, number>()
  /** @internal */ hardlinkUnsupportedOnVolume = false
  /** @internal */ hardlinkProbed = false
  /** @internal */ optionalSpaceManifestHashes = new Map<string, string>()
  /** @internal */ onDemandManifestCache = new Map<string, CachedOptionalManifest>()
  /** @internal */ inFlightOptionalManifests = new Map<string, Promise<CachedOptionalManifest>>()
  /** @internal */ lockedRetryTimer: ReturnType<typeof setTimeout> | undefined
  /** @internal */ lockedRetryAttempt = 0
  /** @internal */ debounceTimer: ReturnType<typeof setTimeout> | undefined
  /** @internal */ activeAbort: AbortController | undefined
  /** @internal */ disposeAbort = new AbortController()
  /** @internal */ syncChain: Promise<void> = Promise.resolve()
  /** @internal */ pendingSyncPromise: Promise<void> | undefined
  /** @internal */ pendingForceManifest = false
  /** @internal */ syncRunning = false
  /** @internal */ ledgerChain: Promise<void> = Promise.resolve()
  /** @internal */ ledgerLoaded = false
  /** @internal */ ledgerSpaces = new Map<string, LedgerSpaceEntry>()
  /** @internal */ inFlightDownloads = new Map<string, Promise<string>>()
  /** @internal */ inFlightOnDemand = new Set<Promise<unknown>>()
  /** @internal */ inFlightOnDemandByKey = new Map<string, Promise<OnDemandFetchResult>>()
  /** @internal */ onDemandWriteChain: Promise<void> = Promise.resolve()
  /** @internal */ onDemandAccessTimes = new Map<string, number>()
  /** @internal */ pinnedOnDemandPaths = new Map<string, number>()
  /** @internal */ credentialWaiters = new Set<() => void>()
  /** @internal */ listeners = new Set<(snapshot: KnowledgeSnapshot) => void>()
  /** @internal */ subscriptionOverrides = new Map<string, boolean>()
  /** @internal */ serverCatalogOverlay: {
    baseDesiredHash: string
    spaces: DesiredSpaceSummary[]
    creationPolicy?: KnowledgeCreationPolicy
  } | undefined
  /** @internal */ snapshot: KnowledgeSnapshot
  /** @internal */ started = false
  /** @internal */ disposed = false

  constructor(
    /** @internal */ readonly config: Required<Pick<KnowledgePluginConfig, 'serverUrl' | 'credential' | 'knowledgeDir' | 'desiredFile'>> & KnowledgePluginConfig,
    /** @internal */ readonly resolveToken: (refName: string) => Promise<string | undefined>,
    /** @internal */ readonly attachments: KnowledgeAttachmentsStore,
  ) {
    this.knowledgeDir = resolve(config.knowledgeDir)
    this.desiredFile = resolve(config.desiredFile)
    this.ledgerFile = join(this.knowledgeDir, LEDGER_FILENAME)
    this.ledgerDir = join(this.knowledgeDir, LEDGER_DIRNAME)
    this.objectsDir = join(this.knowledgeDir, OBJECTS_DIRNAME)
    this.reviewCacheDir = join(this.knowledgeDir, REVIEW_CACHE_DIRNAME)
    this.onDemandCacheDir = join(this.knowledgeDir, ON_DEMAND_CACHE_DIRNAME)
    this.serverUrl = config.serverUrl.replace(/\/+$/, '')
    this.credentialName = config.credential
    this.maxFileBytes = config.maxFileBytes ?? 50 * 1024 * 1024
    this.autoSyncMaxFileBytes = Math.min(this.maxFileBytes, config.autoSyncMaxFileBytes ?? this.maxFileBytes)
    this.maxLocalBytes = config.maxLocalBytes ?? 10 * 1024 * 1024 * 1024
    this.snapshot = {
      enabled: true,
      knowledgeDir: this.knowledgeDir,
      syncing: false,
      maxFileBytes: this.maxFileBytes,
      limits: {
        maxFileBytes: this.maxFileBytes,
        autoSyncMaxFileBytes: this.autoSyncMaxFileBytes,
      },
      spaces: [],
      updatedAt: Date.now(),
    }
  }

  getSnapshot(): KnowledgeSnapshot {
    return this.snapshot
  }

  subscribe(listener: (snapshot: KnowledgeSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** @internal */ emit(): void {
    this.snapshot = { ...this.snapshot, updatedAt: Date.now() }
    for (const listener of this.listeners) {
      try { listener(this.snapshot) } catch (_listenerErr) { /* isolate observer errors */ }
    }
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    mkdirSync(this.objectsDir, { recursive: true })
    this.cleanupReviewCache()
    this.cleanupOnDemandCache()
    this.refreshSpacesFromDesired()
    this.startWatching()
    if (this.config.onDemandOnly !== true) {
      void this.syncNow()
    }
  }

  dispose(): void {
    this.disposed = true
    this.started = false
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    if (this.watcherRestartTimer !== undefined) {
      clearTimeout(this.watcherRestartTimer)
      this.watcherRestartTimer = undefined
    }
    if (this.lockedRetryTimer !== undefined) {
      clearTimeout(this.lockedRetryTimer)
      this.lockedRetryTimer = undefined
    }
    this.activeAbort?.abort()
    this.activeAbort = undefined
    this.disposeAbort.abort()
    for (const wake of [...this.credentialWaiters]) wake()
    this.credentialWaiters.clear()
    this.watcher?.close()
    this.watcher = undefined
    for (const spaceWatcher of this.spaceWatchers.values()) {
      try { spaceWatcher.close() } catch (_closeErr) { /* ignore watcher close errors during dispose */ }
    }
    this.spaceWatchers.clear()
    this.spaceDirtyGen.clear()
    this.spaceCleanGen.clear()
    this.spaceLastFullAuditAt.clear()
    this.optionalSpaceManifestHashes.clear()
    this.onDemandManifestCache.clear()
    this.inFlightOptionalManifests.clear()
    this.inFlightOnDemandByKey.clear()
    this.onDemandAccessTimes.clear()
    this.pinnedOnDemandPaths.clear()
    this.inFlightDownloads.clear()
    this.listeners.clear()
    this.cleanupReviewCache()
    if (this.inFlightOnDemand.size === 0) {
      this.cleanupOnDemandCache()
    } else {
      void Promise.allSettled([...this.inFlightOnDemand]).finally(() => {
        this.cleanupOnDemandCache()
      })
    }
  }

  async close(): Promise<void> {
    this.dispose()
    await Promise.allSettled([this.syncChain, this.ledgerChain, this.onDemandWriteChain, ...this.inFlightOnDemand])
    this.cleanupReviewCache()
    this.cleanupOnDemandCache()
  }

  onCredentialUpdated(refName: string): void {
    if (refName !== this.credentialName) return
    if (this.credentialWaiters.size > 0) {
      // Wake in-flight 401/empty-token settle waiters directly instead of aborting the active sync.
      this.snapshot = { ...this.snapshot, authError: undefined }
      this.emit()
      for (const wake of [...this.credentialWaiters]) wake()
      return
    }
    this.activeAbort?.abort()
    this.activeAbort = undefined
    this.snapshot = { ...this.snapshot, authError: undefined }
    this.emit()
    if (this.config.onDemandOnly !== true) {
      this.scheduleSync(50)
    }
  }

  /** @internal */ waitForCredentialSettle(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    return new Promise<void>((resolveFn, rejectFn) => {
      const cleanup = (): void => {
        clearTimeout(timer)
        this.credentialWaiters.delete(wake)
        signal?.removeEventListener('abort', onAbort)
      }
      const wake = (): void => {
        cleanup()
        resolveFn()
      }
      const onAbort = (): void => {
        cleanup()
        rejectFn(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
      }
      const timer = setTimeout(wake, ms)
      timer.unref?.()
      this.credentialWaiters.add(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** @internal */ startWatching(): void {
    if (this.disposed) return
    const dir = dirname(this.desiredFile)
    mkdirSync(dir, { recursive: true })
    const installWatcher = (): void => {
      this.watcher?.close()
      const watcher = watch(dir, (_eventType, filename) => {
        if (filename !== null && filename !== this.desiredFile.split(/[/\\]/).pop()) return
        if (this.config.onDemandOnly === true) {
          this.refreshSpacesFromDesired()
          return
        }
        this.scheduleSync(120)
      })
      watcher.on('error', () => {
        try { watcher.close() } catch (_closeErr) { /* ignore watcher close error during teardown */ }
        if (this.watcher === watcher) this.watcher = undefined
        if (!this.disposed && this.watcherRestartTimer === undefined) {
          this.watcherRestartTimer = setTimeout(() => {
            this.watcherRestartTimer = undefined
            this.startWatching()
          }, WATCHER_RESTART_MS)
          this.watcherRestartTimer.unref?.()
        }
      })
      watcher.unref?.()
      this.watcher = watcher
    }
    try {
      installWatcher()
    } catch (_watcherUnsupported) {
      // Directory watcher unsupported on some virtual filesystems; syncNow still works.
    }
  }

  /** @internal */ scheduleLockedRetry(): void {
    if (this.disposed || this.lockedRetryTimer !== undefined) return
    const delay = Math.min(LOCKED_SPACE_RETRY_MAX_MS, LOCKED_SPACE_RETRY_MS * (2 ** Math.min(this.lockedRetryAttempt, 5)))
    this.lockedRetryAttempt = Math.min(this.lockedRetryAttempt + 1, 5)
    this.lockedRetryTimer = setTimeout(() => {
      this.lockedRetryTimer = undefined
      void this.syncNow({ forceManifest: false })
    }, delay)
    this.lockedRetryTimer.unref?.()
  }

  /** @internal */ resetLockedRetry(): void {
    this.lockedRetryAttempt = 0
    if (this.lockedRetryTimer !== undefined) {
      clearTimeout(this.lockedRetryTimer)
      this.lockedRetryTimer = undefined
    }
  }

  /** @internal */ scheduleSync(delayMs: number): void {
    if (this.disposed) return
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      void this.syncNow()
    }, delayMs)
    this.debounceTimer.unref?.()
  }

  /** @internal */ bumpSpaceDirtyGen(spaceId: string): void {
    this.spaceDirtyGen.set(spaceId, (this.spaceDirtyGen.get(spaceId) ?? 0) + 1)
  }

  /** @internal */ watchSpaceDirectory(spaceId: string, slug: string): void {
    if (this.disposed || this.spaceWatchers.has(spaceId) || !isValidSlug(slug)) return
    if (process.platform !== 'darwin' && process.platform !== 'win32') return
    const spaceRoot = resolve(this.knowledgeDir, slug)
    if (!existsSync(spaceRoot)) return
    let watcher: FSWatcher
    try {
      watcher = watch(spaceRoot, { recursive: true }, () => {
        this.bumpSpaceDirtyGen(spaceId)
      })
    } catch (_watchErr) {
      // Recursive fs.watch unavailable on this filesystem; fall back to full async audit.
      return
    }
    watcher.on('error', () => {
      try { watcher.close() } catch (_closeErr) { /* ignore watcher close errors on error recovery */ }
      if (this.spaceWatchers.get(spaceId) === watcher) {
        this.spaceWatchers.delete(spaceId)
        this.bumpSpaceDirtyGen(spaceId)
      }
    })
    watcher.unref?.()
    this.spaceWatchers.set(spaceId, watcher)
  }

  /** @internal */ unwatchSpaceDirectory(spaceId: string): void {
    const existing = this.spaceWatchers.get(spaceId)
    if (existing !== undefined) {
      try { existing.close() } catch (_closeErr) { /* ignore watcher close errors when removing space */ }
      this.spaceWatchers.delete(spaceId)
    }
    this.spaceDirtyGen.delete(spaceId)
    this.spaceCleanGen.delete(spaceId)
    this.spaceLastFullAuditAt.delete(spaceId)
  }

  /** @internal */ sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
    if (a === b) return true
    if (a === undefined || b === undefined || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  /** @internal */ updateSpaceState(spaceId: string, patch: Partial<KnowledgeSpaceState>): boolean {
    let changed = false
    const nextSpaces = this.snapshot.spaces.map((s) => {
      if (s.id !== spaceId) return s
      for (const key of Object.keys(patch) as Array<keyof KnowledgeSpaceState>) {
        if (key === 'lockedFiles') {
          if (!this.sameStringArray(s.lockedFiles, patch.lockedFiles)) { changed = true; break }
        } else if (key === 'folders') {
          if (!this.sameStringArray(s.folders, patch.folders)) { changed = true; break }
        } else if (s[key] !== patch[key]) {
          changed = true
          break
        }
      }
      return changed ? { ...s, ...patch } : s
    })
    if (!changed) return false
    this.snapshot = { ...this.snapshot, spaces: nextSpaces }
    this.emit()
    return true
  }

  async syncNow(options?: { forceManifest?: boolean; skipCatalogRefresh?: boolean }): Promise<KnowledgeSnapshot> {
    if (this.config.onDemandOnly === true) {
      this.refreshSpacesFromDesired()
      return this.snapshot
    }
    const forceManifest = options?.forceManifest === true
    const skipCatalogRefresh = options?.skipCatalogRefresh === true
    if (forceManifest) this.resetLockedRetry()
    if (this.syncRunning) {
      this.pendingForceManifest = this.pendingForceManifest || forceManifest
      if (this.pendingSyncPromise === undefined) {
        const queued = this.syncChain.then(async () => {
          const nextForce = this.pendingForceManifest
          this.pendingForceManifest = false
          this.pendingSyncPromise = undefined
          await this.performSync({ forceManifest: nextForce })
        })
        this.pendingSyncPromise = queued
        this.syncChain = queued.catch(() => undefined)
      }
      await this.pendingSyncPromise
      return this.snapshot
    }
    const run = this.syncChain.then(() => this.performSync({ forceManifest, skipCatalogRefresh }))
    this.syncChain = run.catch(() => undefined)
    await run
    return this.snapshot
  }

  getPhysicalBytes(): number {
    return computePhysicalBytes(Object.values(this.readLedgerSync().spaces))
  }

  resolveSpaceId(spaceRef: string): string {
    const trimmed = spaceRef.trim()
    const match = this.snapshot.spaces.find(s => s.id === trimmed || s.slug === trimmed)
    return match?.id ?? trimmed
  }

  /** @internal */ normalizeSafeRelPath(rawRelPath: string): string {
    const cleaned = normalizePosixPath(rawRelPath).replace(/^\/+/, '')
    if (cleaned === '' || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) {
      throw new Error('invalid document path')
    }
    const parts = cleaned.split('/')
    if (parts.some(part => part === '' || part === '.' || part === '..')) {
      throw new Error('invalid document path')
    }
    return parts.join('/')
  }

  /** @internal */ assertAccessibleSpaceId(spaceId: string): void {
    if (!SAFE_SPACE_ID_RE.test(spaceId) || !this.snapshot.spaces.some(s => s.id === spaceId)) {
      throw new Error('kb_forbidden')
    }
  }

  /** @internal */ applySubscriptionOverrides(list: readonly DesiredSpaceSummary[]): DesiredSpaceSummary[] {
    return fs_store_applySubscriptionOverrides(this, list)
  }

  /** @internal */ readDesiredCatalogFromDisk(): { hash: string; spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string } {
    return fs_store_readDesiredCatalogFromDisk(this)
  }

  /** @internal */ readDesiredCatalog(): { spaces: DesiredSpaceSummary[]; creationPolicy?: KnowledgeCreationPolicy; parseError?: string } {
    return fs_store_readDesiredCatalog(this)
  }

  /** @internal */ readDesiredSpaces(): DesiredSpaceSummary[] {
    return fs_store_readDesiredSpaces(this)
  }

  /** @internal */ toDesiredSpaceSummary(space: ServerSpaceSummaryResponse): DesiredSpaceSummary {
    return fs_store_toDesiredSpaceSummary(this, space)
  }

  /** @internal */ spaceLedgerPath(spaceId: string): string {
    return fs_store_spaceLedgerPath(this, spaceId)
  }

  /** @internal */ readLedgerSync(fresh = false): LedgerDocument {
    return fs_store_readLedgerSync(this, fresh)
  }

  /** @internal */ writeSpaceLedgerAtomic(spaceId: string, entry: LedgerSpaceEntry): Promise<void> {
    return fs_store_writeSpaceLedgerAtomic(this, spaceId, entry)
  }

  /** @internal */ deleteSpaceLedgerAtomic(spaceId: string): Promise<void> {
    return fs_store_deleteSpaceLedgerAtomic(this, spaceId)
  }

  /** @internal */ objectPath(sha256: string): string {
    return fs_store_objectPath(this, sha256)
  }

  /** @internal */ safeSpaceFilePath(slug: string, relPath: string): string {
    return fs_store_safeSpaceFilePath(this, slug, relPath)
  }

  /** @internal */ ensureExplicitFolders(
    slug: string,
    folders: readonly string[],
  ): { failed: string[]; locked: string[]; firstError?: string } {
    return fs_store_ensureExplicitFolders(this, slug, folders)
  }

  /** @internal */ async pruneUntrackedSpaceFiles(
    slug: string,
    expectedRelPaths: ReadonlySet<string>,
    expectedFolders: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<{ locked: string[]; failed: string[]; removedFiles: number; firstError?: string }> {
    return fs_store_pruneUntrackedSpaceFiles(this, slug, expectedRelPaths, expectedFolders, signal)
  }

  getAttachmentSignatures(items: ReadonlyArray<KnowledgeAttachmentRef>): Map<string, string> {
    return fs_store_getAttachmentSignatures(this, items)
  }

  getAttachmentSignature(item: KnowledgeAttachmentRef): string | undefined {
    return fs_store_getAttachmentSignature(this, item)
  }

  /** @internal */ removeSpaceDirectory(slug: string): boolean {
    return fs_store_removeSpaceDirectory(this, slug)
  }

  /** @internal */ async probeHardlinkSupport(spaceRoot: string): Promise<void> {
    return fs_store_probeHardlinkSupport(this, spaceRoot)
  }

  /** @internal */ async readLocalSpaceFilePrefix(
    slug: string,
    relPath: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; totalSize: number } | undefined> {
    return fs_store_readLocalSpaceFilePrefix(this, slug, relPath, maxBytes)
  }

  /** @internal */ async readLocalSpaceFile(slug: string, relPath: string, maxBytes: number): Promise<Buffer | undefined> {
    return fs_store_readLocalSpaceFile(this, slug, relPath, maxBytes)
  }

  /** @internal */ cleanupReviewCache(): void {
    return cache_manager_cleanupReviewCache(this)
  }

  /** @internal */ cleanupOnDemandCache(): void {
    return cache_manager_cleanupOnDemandCache(this)
  }

  /** @internal */ touchOnDemandCachePath(filePath: string): void {
    return cache_manager_touchOnDemandCachePath(this, filePath)
  }

  /** @internal */ pinOnDemandPath(filePath: string): void {
    return cache_manager_pinOnDemandPath(this, filePath)
  }

  /** @internal */ unpinOnDemandPath(filePath: string): void {
    return cache_manager_unpinOnDemandPath(this, filePath)
  }

  /** @internal */ async pruneOnDemandCache(incomingBytes: number): Promise<void> {
    return cache_manager_pruneOnDemandCache(this, incomingBytes)
  }

  /** @internal */ pruneReviewCache(incomingBytes: number): void {
    return cache_manager_pruneReviewCache(this, incomingBytes)
  }

  /** @internal */ async removeOnDemandSpaceCache(spaceId: string): Promise<void> {
    return cache_manager_removeOnDemandSpaceCache(this, spaceId)
  }

  /** @internal */ async pruneRevokedOnDemandCaches(authorizedIds: ReadonlySet<string>): Promise<void> {
    return cache_manager_pruneRevokedOnDemandCaches(this, authorizedIds)
  }

  /** @internal */ async readCachedOnDemandSlice(filePath: string, offsetBytes: number, maxBytes: number, confinedRoot?: string): Promise<{ bytes: Buffer; totalSize: number } | undefined> {
    return cache_manager_readCachedOnDemandSlice(this, filePath, offsetBytes, maxBytes, confinedRoot)
  }

  /** @internal */ async readCachedOnDemandPrefix(filePath: string, maxBytes: number, confinedRoot?: string): Promise<Buffer | undefined> {
    return cache_manager_readCachedOnDemandPrefix(this, filePath, maxBytes, confinedRoot)
  }

  /** @internal */ async getOptionalSpaceManifest(
    space: KnowledgeSpaceState,
    signal: AbortSignal,
  ): Promise<CachedOptionalManifest> {
    return cache_manager_getOptionalSpaceManifest(this, space, signal)
  }

  /** @internal */ async fetchManifest(spaceId: string, signal?: AbortSignal): Promise<ManifestResponse> {
    return cache_manager_fetchManifest(this, spaceId, signal)
  }

  /** @internal */ async cancelBody(res: Response): Promise<void> {
    return api_client_cancelBody(this, res)
  }

  /** @internal */ async fetchWithAuth(path: string, init: RequestInit, signal?: AbortSignal, timeoutMs = FETCH_DEFAULT_TIMEOUT_MS): Promise<Response> {
    return api_client_fetchWithAuth(this, path, init, signal, timeoutMs)
  }

  /** @internal */ validateServerSpaceList(rawSpaces: unknown[]): { ok: true; spaces: ServerSpaceSummaryResponse[] } | { ok: false; reason: string } {
    return api_client_validateServerSpaceList(this, rawSpaces)
  }

  /** @internal */ async refreshCatalogFromServer(
    signal?: AbortSignal,
    options?: { soft?: boolean },
  ): Promise<{ ok: boolean; authError?: number; invalidCatalog?: boolean; error?: string }> {
    return api_client_refreshCatalogFromServer(this, signal, options)
  }

  /** @internal */ async downloadBlobToObject(sha256: string, sizeBytes: number, signal: AbortSignal): Promise<string> {
    return api_client_downloadBlobToObject(this, sha256, sizeBytes, signal)
  }

  /** @internal */ async runPool<T>(items: ReadonlyArray<T>, concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
    return api_client_runPool(this, items, concurrency, fn)
  }

  /** @internal */ async fetchSpaceChangesOrManifest(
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
    return api_client_fetchSpaceChangesOrManifest(this, spaceId, sinceRevision, signal)
  }

  /** @internal */ async fetchBlobBytes(sha256: string, maxBytes: number, signal?: AbortSignal, meta?: PreviewErrorMeta): Promise<Buffer> {
    return api_client_fetchBlobBytes(this, sha256, maxBytes, signal, meta)
  }

  async setSubscription(spaceId: string, subscribed: boolean, signal?: AbortSignal): Promise<KnowledgeSnapshot> {
    return api_client_setSubscription(this, spaceId, subscribed, signal)
  }

  async uploadFileStream(params: {
    spaceId: string
    relPath: string
    title?: string
    note?: string
    filePath: string
    asSubmission: boolean
    signal?: AbortSignal
  }): Promise<{ ok: boolean; id: string }> {
    return api_client_uploadFileStream(this, params)
  }

  async deleteDocument(
    spaceId: string,
    docId: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    return api_client_deleteDocument(this, spaceId, docId, expected, signal)
  }

  async listSubmissions(spaceId?: string, signal?: AbortSignal): Promise<KnowledgeSubmissionView[]> {
    return api_client_listSubmissions(this, spaceId, signal)
  }

  async reviewSubmission(submissionId: string, decision: 'approve' | 'reject', reviewNote?: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    return api_client_reviewSubmission(this, submissionId, decision, reviewNote, signal)
  }

  async downloadSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
    return api_client_downloadSubmission(this, submissionId, signal)
  }

  async withdrawSubmission(submissionId: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
    return api_client_withdrawSubmission(this, submissionId, signal)
  }

  async createFolder(spaceId: string, rawPath: string, signal?: AbortSignal): Promise<{ path: string; created: boolean }> {
    return api_client_createFolder(this, spaceId, rawPath, signal)
  }

  async renameFolder(
    spaceId: string,
    fromPrefix: string,
    toPrefix: string,
    targetSpaceId?: string,
    signal?: AbortSignal,
  ): Promise<{ fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number }> {
    return api_client_renameFolder(this, spaceId, fromPrefix, toPrefix, targetSpaceId, signal)
  }

  async deleteFolder(spaceId: string, rawPath: string, recursive = false, signal?: AbortSignal): Promise<{ path: string; deletedDocuments: number; deletedFolders: number }> {
    return api_client_deleteFolder(this, spaceId, rawPath, recursive, signal)
  }

  async moveDocument(
    spaceId: string,
    docId: string,
    nextRelPath: string,
    targetSpaceId?: string,
    expected?: { expectedVersion?: number; expectedRevision?: number },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean }> {
    return api_client_moveDocument(this, spaceId, docId, nextRelPath, targetSpaceId, expected, signal)
  }

  async listSpaceMembers(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceMemberItem[]> {
    return api_client_listSpaceMembers(this, spaceId, signal)
  }

  async listFolderPermissions(spaceId: string, signal?: AbortSignal): Promise<KnowledgeFolderPermissionItem[]> {
    return api_client_listFolderPermissions(this, spaceId, signal)
  }

  async setFolderSharers(spaceId: string, pathPrefix: string, userIds: string[], signal?: AbortSignal): Promise<{ ok: boolean }> {
    return api_client_setFolderSharers(this, spaceId, pathPrefix, userIds, signal)
  }

  async getOrgPicker(signal?: AbortSignal): Promise<KnowledgeOrgPickerData> {
    return api_client_getOrgPicker(this, signal)
  }

  async createSpace(
    payload: CreateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
    return api_client_createSpace(this, payload, signal)
  }

  async updateSpace(
    spaceId: string,
    patch: UpdateKnowledgeSpaceInput,
    signal?: AbortSignal,
  ): Promise<{ space: KnowledgeSpaceState; snapshot: KnowledgeSnapshot }> {
    return api_client_updateSpace(this, spaceId, patch, signal)
  }

  async archiveSpace(spaceId: string, signal?: AbortSignal): Promise<{ ok: boolean; snapshot: KnowledgeSnapshot }> {
    return api_client_archiveSpace(this, spaceId, signal)
  }

  async updateSpaceMembers(
    spaceId: string,
    members: KnowledgeSpaceMemberWriteItem[],
    signal?: AbortSignal,
  ): Promise<KnowledgeSpaceMemberItem[]> {
    return api_client_updateSpaceMembers(this, spaceId, members, signal)
  }

  /** @internal */ refreshSpacesFromDesiredCatalog(): { spaces: DesiredSpaceSummary[]; parseError?: string } {
    return reconcile_space_refreshSpacesFromDesiredCatalog(this)
  }

  /** @internal */ refreshSpacesFromDesired(): DesiredSpaceSummary[] {
    return reconcile_space_refreshSpacesFromDesired(this)
  }

  /** @internal */ async performSync(options?: { forceManifest?: boolean; skipCatalogRefresh?: boolean }): Promise<void> {
    return reconcile_space_performSync(this, options)
  }

  listEntries(spaceId: string, prefix = '', limit = 50_000): KnowledgeEntryItem[] {
    return search_preview_listEntries(this, spaceId, prefix, limit)
  }

  isDocumentSyncedLocally(spaceId: string, relPath: string): boolean {
    return search_preview_isDocumentSyncedLocally(this, spaceId, relPath)
  }

  searchFiles(query: string, limit = 50, spaceId?: string, pathPrefix?: string): KnowledgeEntryItem[] {
    return search_preview_searchFiles(this, query, limit, spaceId, pathPrefix)
  }

  async searchServer(
    query: string,
    options?: { spaceId?: string; pathPrefix?: string; limit?: number; signal?: AbortSignal },
  ): Promise<KnowledgeServerSearchHit[]> {
    return search_preview_searchServer(this, query, options)
  }

  async searchFilesFused(query: string, limit = 50, spaceId?: string, signal?: AbortSignal): Promise<KnowledgeEntryItem[]> {
    return search_preview_searchFilesFused(this, query, limit, spaceId, signal)
  }

  async readDocumentOnDemand(params: {
    spaceId: string
    relPath: string
    maxChars?: number
    offsetBytes?: number
    materializeOnly?: boolean
    signal?: AbortSignal
  }): Promise<KnowledgeOnDemandDocument> {
    return search_preview_readDocumentOnDemand(this, params)
  }

  async materializeDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeMaterializedFile> {
    return tickets_materializeDocument(this, spaceId, rawRelPath, signal)
  }

  async requestDocumentTicket(
    spaceId: string,
    rawRelPath: string,
    mode: 'download' | 'preview' = 'download',
    signal?: AbortSignal,
  ): Promise<KnowledgeAccessTicket | { unsupported: true }> {
    return tickets_requestDocumentTicket(this, spaceId, rawRelPath, mode, signal)
  }

  async requestSubmissionTicket(
    submissionId: string,
    mode: 'download' | 'preview' = 'download',
    signal?: AbortSignal,
  ): Promise<KnowledgeAccessTicket | { unsupported: true }> {
    return tickets_requestSubmissionTicket(this, submissionId, mode, signal)
  }

  async listSpaceDirectoryForTool(
    spaceRef: string,
    prefix = '',
    limit = 100,
    signal?: AbortSignal,
  ): Promise<{ spaceId: string; slug: string; name: string; entries: KnowledgeEntryItem[]; truncated: boolean }> {
    return tickets_listSpaceDirectoryForTool(this, spaceRef, prefix, limit, signal)
  }

  async listSpaceTree(spaceId: string, signal?: AbortSignal): Promise<KnowledgeSpaceTree> {
    return search_preview_listSpaceTree(this, spaceId, signal)
  }

  async listSpaceDocuments(spaceId: string, signal?: AbortSignal): Promise<KnowledgeDocumentItem[]> {
    return search_preview_listSpaceDocuments(this, spaceId, signal)
  }

  /** @internal */ async resolveDocumentSource(
    space: KnowledgeSpaceState,
    relPath: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ meta: { relPath: string; fileName: string; mimeType: string; sizeBytes: number; version?: number; sha256: string }; bytes: Buffer }> {
    return search_preview_resolveDocumentSource(this, space, relPath, maxBytes, signal)
  }

  async previewDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
    return search_preview_previewDocument(this, spaceId, rawRelPath, signal)
  }

  async downloadDocument(spaceId: string, rawRelPath: string, signal?: AbortSignal): Promise<KnowledgeDocumentDownload> {
    return search_preview_downloadDocument(this, spaceId, rawRelPath, signal)
  }

  async previewSubmission(submissionId: string, signal?: AbortSignal): Promise<KnowledgeDocumentPreview> {
    return search_preview_previewSubmission(this, submissionId, signal)
  }

  async stageSubmissionForOpen(submissionId: string, signal?: AbortSignal): Promise<KnowledgeStagedSubmissionFile> {
    return search_preview_stageSubmissionForOpen(this, submissionId, signal)
  }

  async createStreamingUploader(init: {
    spaceId: string
    relPath: string
    title?: string
    note?: string
    totalBytes: number
    asSubmission: boolean
    tempDir: string
    signal?: AbortSignal
  }): Promise<StreamingServerPartUploader | undefined> {
    return chunked_createStreamingServerPartUploader(this, init)
  }
}
