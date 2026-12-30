import { type KnowledgeSnapshot, type KnowledgeSpaceState, normalizePosixPath } from '../shared/types.ts'
import type { SyncedSpaceAttachmentsAuthority } from './attachments.ts'
import { makeReadOnly, makeWritableAndRemove, materializeFromObject, sha256File } from './fs-store.ts'
import { AUDIT_YIELD_EVERY, type DesiredSpaceSummary, DOWNLOAD_CONCURRENCY, FULL_AUDIT_INTERVAL_MS, isLockError, isSafeSize, isValidSha256, isValidSlug, type LedgerDeferredFileEntry, type LedgerFileEntry, type LedgerSpaceEntry, type ManifestDocumentEntry, MAX_REPORTED_LOCKED_FILES, normalizeFolderList, SAFE_SPACE_ID_RE, type SyncEngineHost, yieldEventLoop } from './sync-types.ts'
import { existsSync } from 'node:fs'
import { lstat, opendir, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

  export function refreshSpacesFromDesiredCatalog(ctx: SyncEngineHost): { spaces: DesiredSpaceSummary[]; parseError?: string } {
    const { spaces: desired, creationPolicy, parseError } = ctx.readDesiredCatalog()
    const ledger = ctx.readLedgerSync()
    const prevById = new Map(ctx.snapshot.spaces.map(s => [s.id, s]))
    const nextSpaces: KnowledgeSpaceState[] = desired.map((space) => {
      const prev = prevById.get(space.id)
      const led = ledger.spaces[space.id]
      const files = led !== undefined ? Object.values(led.files) : []
      const deferredCount = led?.deferredFiles !== undefined ? Object.keys(led.deferredFiles).length : 0
      return {
        id: space.id,
        slug: space.slug,
        name: space.name,
        ...(space.description !== undefined && space.description !== '' ? { description: space.description } : {}),
        ...(space.spaceType !== undefined ? { spaceType: space.spaceType } : {}),
        ...(space.isManager !== undefined ? { isManager: space.isManager } : {}),
        permission: space.permission,
        syncPolicy: space.syncPolicy,
        subscribed: space.subscribed,
        ...(space.allowContributions !== undefined ? { allowContributions: space.allowContributions } : {}),
        ...(space.autoSyncMaxFileBytes !== undefined ? { autoSyncMaxFileBytes: space.autoSyncMaxFileBytes } : {}),
        ...(space.manifestRevision !== undefined ? { manifestRevision: space.manifestRevision } : {}),
        ...(space.manifestHash !== undefined ? { manifestHash: space.manifestHash } : {}),
        ...(space.maintainPrefixes !== undefined ? { maintainPrefixes: space.maintainPrefixes } : {}),
        ...(led?.folders !== undefined && led.folders.length > 0 ? { folders: led.folders } : {}),
        status: prev?.status ?? 'idle',
        fileCount: files.length + deferredCount,
        totalBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
        syncedFiles: files.length,
        ...(deferredCount > 0 ? { onDemandFiles: deferredCount } : {}),
        ...(prev?.lastError !== undefined ? { lastError: prev.lastError } : {}),
        ...(prev?.lockedFiles !== undefined ? { lockedFiles: prev.lockedFiles } : {}),
        ...(prev?.lockedFilesCount !== undefined ? { lockedFilesCount: prev.lockedFilesCount } : {}),
      }
    })
    const nextSnapshot: KnowledgeSnapshot = {
      ...ctx.snapshot,
      maxFileBytes: ctx.maxFileBytes,
      limits: { maxFileBytes: ctx.maxFileBytes, autoSyncMaxFileBytes: ctx.autoSyncMaxFileBytes },
      spaces: nextSpaces,
    }
    if (creationPolicy !== undefined) {
      nextSnapshot.creationPolicy = creationPolicy
    } else {
      Reflect.deleteProperty(nextSnapshot, 'creationPolicy')
    }
    ctx.snapshot = nextSnapshot
    ctx.emit()
    return { spaces: desired, ...(parseError !== undefined ? { parseError } : {}) }
  }

  export function refreshSpacesFromDesired(ctx: SyncEngineHost): DesiredSpaceSummary[] {
    return ctx.refreshSpacesFromDesiredCatalog().spaces
  }

  export async function performSync(ctx: SyncEngineHost, options?: { forceManifest?: boolean; skipCatalogRefresh?: boolean }): Promise<void> {
    if (ctx.disposed) return
    const forceManifest = options?.forceManifest === true
    const skipCatalogRefresh = options?.skipCatalogRefresh === true
    const abort = new AbortController()
    ctx.activeAbort = abort
    ctx.syncRunning = true
    ctx.snapshot = { ...ctx.snapshot, syncing: true }
    let sawAuthError = false
    let sawLockedSpace = false
    const lockedTargetShas = new Set<string>()
    const reprotectShas = new Set<string>()

    try {
      const diskCatalog = ctx.readDesiredCatalogFromDisk()
      const overlayStaleVsDisk = ctx.serverCatalogOverlay !== undefined
        && diskCatalog.hash !== ctx.serverCatalogOverlay.baseDesiredHash
      const shouldRefreshCatalog = ctx.config.onDemandOnly !== true
        && !skipCatalogRefresh
        && (forceManifest || overlayStaleVsDisk)
      let invalidCatalogError: string | undefined
      if (shouldRefreshCatalog) {
        const catalogRefresh = await ctx.refreshCatalogFromServer(abort.signal, { soft: true })
        if (ctx.disposed || abort.signal.aborted) return
        if (catalogRefresh.authError !== undefined) {
          sawAuthError = true
          ctx.snapshot = { ...ctx.snapshot, authError: `HTTP ${catalogRefresh.authError}` }
        }
        if (catalogRefresh.invalidCatalog === true) {
          invalidCatalogError = catalogRefresh.error ?? 'invalid knowledge spaces payload'
        }
      }
      if (invalidCatalogError === undefined && ctx.serverCatalogOverlay === undefined && diskCatalog.parseError !== undefined) {
        invalidCatalogError = diskCatalog.parseError
      }
      const refreshed = ctx.refreshSpacesFromDesiredCatalog()
      const desired = refreshed.spaces
      if (invalidCatalogError === undefined && refreshed.parseError !== undefined) {
        invalidCatalogError = refreshed.parseError
      }
      if (invalidCatalogError !== undefined) {
        ctx.snapshot = { ...ctx.snapshot, catalogError: invalidCatalogError }
        if (desired.length === 0) {
          console.warn(`[knowledge-plugin] catalog refresh failed with empty space list: ${invalidCatalogError}`)
        } else {
          for (const space of desired) {
            ctx.updateSpaceState(space.id, { status: 'error', lastError: invalidCatalogError })
          }
        }
        return
      }
      if (ctx.snapshot.catalogError !== undefined) {
        ctx.snapshot = { ...ctx.snapshot, catalogError: undefined }
      }
      const ledger = ctx.readLedgerSync(true)
      const authorizedIds = new Set(desired.filter(s => SAFE_SPACE_ID_RE.test(s.id) && isValidSlug(s.slug)).map(s => s.id))
      const activeIds = new Set(desired.filter(s => SAFE_SPACE_ID_RE.test(s.id) && isValidSlug(s.slug) && (s.syncPolicy === 'auto' || s.subscribed)).map(s => s.id))

      // 1. Remove revoked or unsubscribed spaces first; keep ledger entry if directory removal failed.
      for (const [spaceId, entry] of Object.entries(ledger.spaces)) {
        if (activeIds.has(spaceId)) continue
        ctx.unwatchSpaceDirectory(spaceId)
        if (process.platform === 'win32') {
          for (const file of Object.values(entry.files)) reprotectShas.add(file.sha256)
        }
        if (ctx.removeSpaceDirectory(entry.slug)) {
          Reflect.deleteProperty(ledger.spaces, spaceId)
          await ctx.deleteSpaceLedgerAtomic(spaceId)
        } else {
          sawLockedSpace = true
        }
      }
      await ctx.pruneRevokedOnDemandCaches(authorizedIds)
      for (const trackedId of [...ctx.optionalSpaceManifestHashes.keys()]) {
        if (!authorizedIds.has(trackedId) || activeIds.has(trackedId)) {
          ctx.optionalSpaceManifestHashes.delete(trackedId)
          ctx.onDemandManifestCache.delete(trackedId)
        }
      }
      for (const space of desired) {
        if (!authorizedIds.has(space.id) || activeIds.has(space.id)) continue
        const prevHash = ctx.optionalSpaceManifestHashes.get(space.id)
        if (prevHash !== undefined && space.manifestHash !== undefined && space.manifestHash !== prevHash) {
          await ctx.removeOnDemandSpaceCache(space.id)
        }
        if (space.manifestHash !== undefined) {
          ctx.optionalSpaceManifestHashes.set(space.id, space.manifestHash)
        }
      }
      await ctx.attachments.pruneRemovedSpaces(activeIds)

      // 2. Sync each active space incrementally with deduplicated physical byte tracking.
      // Pre-seed with all surviving ledger spaces so earlier spaces cannot exceed the global quota before later spaces are visited.
      const accountedSpaces = new Map<string, LedgerSpaceEntry>()
      for (const [spaceId, entry] of Object.entries(ledger.spaces)) {
        accountedSpaces.set(spaceId, entry)
      }
      const syncedSpaces = new Map<string, SyncedSpaceAttachmentsAuthority>()
      const recordSyncedSpaceAuthority = (
        spaceId: string,
        slug: string,
        filePaths: Iterable<string>,
        folders: Iterable<string>,
      ): void => {
        const files = new Set<string>()
        const dirs = new Set<string>()
        const addDirAndAncestors = (rawDir: string) => {
          const clean = normalizePosixPath(rawDir).replace(/^\/+|\/+$/g, '').toLowerCase()
          if (clean === '') return
          const parts = clean.split('/')
          for (let i = 1; i <= parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'))
        }
        for (const rawFile of filePaths) {
          const clean = normalizePosixPath(rawFile).replace(/^\/+|\/+$/g, '').toLowerCase()
          if (clean === '') continue
          files.add(clean)
          const slash = clean.lastIndexOf('/')
          if (slash > 0) addDirAndAncestors(clean.slice(0, slash))
        }
        for (const folder of folders) addDirAndAncestors(folder)
        syncedSpaces.set(spaceId, { slug, files, dirs })
      }
      for (const space of desired) {
        if (abort.signal.aborted || ctx.disposed) break
        try {
        if (!SAFE_SPACE_ID_RE.test(space.id) || !isValidSlug(space.slug)) {
          ctx.updateSpaceState(space.id, { status: 'error', lastError: 'invalid space identifier or slug' })
          continue
        }
        if (!activeIds.has(space.id)) {
          ctx.unwatchSpaceDirectory(space.id)
          ctx.updateSpaceState(space.id, {
            status: 'idle',
            fileCount: 0,
            totalBytes: 0,
            syncedFiles: 0,
            onDemandFiles: undefined,
            folders: undefined,
            lockedFiles: undefined,
            lockedFilesCount: undefined,
            lastError: undefined,
          })
          continue
        }
        const led = ledger.spaces[space.id]
        if (led !== undefined && led.slug !== space.slug) {
          ctx.unwatchSpaceDirectory(space.id)
          if (process.platform === 'win32') {
            for (const file of Object.values(led.files)) reprotectShas.add(file.sha256)
          }
          if (!ctx.removeSpaceDirectory(led.slug)) {
            sawLockedSpace = true
          }
        }
        const effectiveAutoSyncMax = space.autoSyncMaxFileBytes ?? ctx.autoSyncMaxFileBytes
        const autoSyncThresholdChanged = led !== undefined && (
          (led.autoSyncMaxFileBytes !== undefined && led.autoSyncMaxFileBytes !== effectiveAutoSyncMax)
          || (led.autoSyncMaxFileBytes === undefined && Object.values(led.files).some(f => f.sizeBytes > effectiveAutoSyncMax))
        )
        const hasPendingDeletes = (led?.pendingDeletes?.length ?? 0) > 0
        const needsManifest = forceManifest
          || led === undefined
          || led.slug !== space.slug
          || led.manifestHash === ''
          || hasPendingDeletes
          || autoSyncThresholdChanged
          || (space.manifestHash !== undefined && led.manifestHash !== space.manifestHash)
          || (space.manifestRevision !== undefined && led.manifestRevision !== space.manifestRevision)

        const spaceRoot = resolve(ctx.knowledgeDir, space.slug)
        if (!needsManifest && led !== undefined) {
          const rootInfo = await lstat(spaceRoot).catch(() => undefined)
          const watcherActive = ctx.spaceWatchers.has(space.id)
          const currentDirtyGen = ctx.spaceDirtyGen.get(space.id) ?? 0
          const cleanGen = ctx.spaceCleanGen.get(space.id)
          const lastAuditAt = ctx.spaceLastFullAuditAt.get(space.id) ?? 0
          const auditFresh = Date.now() - lastAuditAt < FULL_AUDIT_INTERVAL_MS
          const canSkipWalk = watcherActive
            && auditFresh
            && cleanGen !== undefined
            && currentDirtyGen === cleanGen
            && rootInfo !== undefined
            && !rootInfo.isSymbolicLink()
            && rootInfo.isDirectory()
            && led.rootMtimeMs !== undefined
            && Math.abs(rootInfo.mtimeMs - led.rootMtimeMs) < 10

          if (canSkipWalk) {
            accountedSpaces.set(space.id, led)
            const deferredKeys = Object.keys(led.deferredFiles ?? {})
            recordSyncedSpaceAuthority(space.id, space.slug, [...Object.keys(led.files), ...deferredKeys], led.folders ?? [])
            const files = Object.values(led.files)
            const spaceBytes = files.reduce((s, f) => s + f.sizeBytes, 0)
            ctx.updateSpaceState(space.id, {
              status: 'synced',
              fileCount: files.length + deferredKeys.length,
              syncedFiles: files.length,
              onDemandFiles: deferredKeys.length > 0 ? deferredKeys.length : undefined,
              totalBytes: spaceBytes,
              folders: (led.folders?.length ?? 0) > 0 ? led.folders : undefined,
              lockedFiles: undefined,
              lockedFilesCount: undefined,
              lastError: undefined,
            })
            continue
          }

          // Attach recursive watcher BEFORE walking so concurrent local tampering bumps spaceDirtyGen.
          ctx.watchSpaceDirectory(space.id, space.slug)
          const auditStartGen = ctx.spaceDirtyGen.get(space.id) ?? 0
          const lockedFiles: string[] = []
          let ledgerDirty = false
          let mutatedDisk = false
          let auditedCount = 0
          for (const file of Object.values(led.files)) {
            if (abort.signal.aborted || ctx.disposed) break
            auditedCount += 1
            if (auditedCount % AUDIT_YIELD_EVERY === 0) {
              await yieldEventLoop()
              if (abort.signal.aborted || ctx.disposed) break
            }
            if (!isValidSha256(file.sha256) || !isSafeSize(file.sizeBytes)) {
              led.manifestHash = ''
              ledgerDirty = true
              break
            }
            let abs: string
            try {
              abs = ctx.safeSpaceFilePath(space.slug, file.relPath)
            } catch {
              led.manifestHash = ''
              ledgerDirty = true
              continue
            }
            let intact = false
            const info = await lstat(abs).catch(() => undefined)
            if (info !== undefined) {
              const readonlyOk = process.platform === 'win32' || (info.mode & 0o222) === 0
              intact = !info.isSymbolicLink() && info.isFile() && info.size === file.sizeBytes && Math.abs(info.mtimeMs - file.mtimeMs) < 10 && readonlyOk
            }
            if (!intact) {
              const obj = ctx.objectPath(file.sha256)
              const objInfo = await lstat(obj).catch(() => undefined)
              let objValid = objInfo !== undefined && !objInfo.isSymbolicLink() && objInfo.isFile() && objInfo.size === file.sizeBytes
              if (objValid) {
                const actualDigest = await sha256File(obj).catch(() => '')
                if (actualDigest !== file.sha256) {
                  objValid = false
                  await makeWritableAndRemove(obj).catch(() => undefined)
                }
              }
              if (objValid) {
                try {
                  const linkMode = await materializeFromObject(obj, abs, spaceRoot)
                  if (linkMode === 'copy') ctx.hardlinkUnsupportedOnVolume = true
                  const nextInfo = await lstat(abs)
                  file.mtimeMs = nextInfo.mtimeMs
                  file.linkMode = linkMode
                  ledgerDirty = true
                  mutatedDisk = true
                } catch (error) {
                  if (isLockError(error)) lockedFiles.push(file.relPath)
                  else {
                    led.manifestHash = ''
                    ledgerDirty = true
                  }
                }
              } else {
                led.manifestHash = ''
                ledgerDirty = true
              }
            }
          }
          if (abort.signal.aborted || ctx.disposed) break
          if (led.manifestHash !== '') {
            const ledFolders = led.folders ?? []
            const ensured = ctx.ensureExplicitFolders(space.slug, ledFolders)
            const pruned = await ctx.pruneUntrackedSpaceFiles(space.slug, new Set(Object.keys(led.files)), ledFolders, abort.signal)
            if (abort.signal.aborted || ctx.disposed) break
            if (process.platform === 'win32' && pruned.removedFiles > 0) {
              for (const file of Object.values(led.files)) reprotectShas.add(file.sha256)
            }
            const mergedLocked = [...new Set([...lockedFiles, ...ensured.locked, ...pruned.locked])]
            const mergedFailed = [...new Set([...ensured.failed, ...pruned.failed])]
            const auditFirstError = ensured.firstError ?? pruned.firstError
            const files = Object.values(led.files)
            const spaceBytes = files.reduce((s, f) => s + f.sizeBytes, 0)
            if (mergedLocked.length > 0) sawLockedSpace = true
            const postRoot = await lstat(spaceRoot).catch(() => undefined)
            if (postRoot !== undefined && postRoot.isDirectory() && !postRoot.isSymbolicLink()) {
              if (led.rootMtimeMs !== postRoot.mtimeMs) {
                led.rootMtimeMs = postRoot.mtimeMs
                ledgerDirty = true
              }
            }
            accountedSpaces.set(space.id, led)
            const deferredKeys = Object.keys(led.deferredFiles ?? {})
            recordSyncedSpaceAuthority(space.id, space.slug, [...Object.keys(led.files), ...deferredKeys], ledFolders)
            const prevState = ctx.snapshot.spaces.find(s => s.id === space.id)
            const nextStatus: KnowledgeSpaceState['status'] = mergedFailed.length > 0 ? 'error' : (mergedLocked.length > 0 ? 'locked' : 'synced')
            const nextLocked = mergedLocked.length > 0 ? mergedLocked.slice(0, MAX_REPORTED_LOCKED_FILES) : undefined
            const nextLockedCount = mergedLocked.length > 0 ? mergedLocked.length : undefined
            const stateChanged = ctx.updateSpaceState(space.id, {
              status: nextStatus,
              fileCount: files.length + deferredKeys.length,
              syncedFiles: Math.max(0, files.length - lockedFiles.length),
              onDemandFiles: deferredKeys.length > 0 ? deferredKeys.length : undefined,
              totalBytes: spaceBytes,
              folders: ledFolders.length > 0 ? ledFolders : undefined,
              lockedFiles: nextLocked,
              lockedFilesCount: nextLockedCount,
              lastError: auditFirstError,
            })
            if (nextStatus === 'synced') {
              ctx.watchSpaceDirectory(space.id, space.slug)
              ctx.spaceLastFullAuditAt.set(space.id, Date.now())
              if (!mutatedDisk && (ctx.spaceDirtyGen.get(space.id) ?? 0) === auditStartGen) {
                ctx.spaceCleanGen.set(space.id, auditStartGen)
              } else {
                ctx.spaceCleanGen.delete(space.id)
              }
            }
            if (ledgerDirty || stateChanged || prevState === undefined || mergedLocked.length > 0 || mergedFailed.length > 0 || lockedFiles.length > 0) {
              await ctx.writeSpaceLedgerAtomic(space.id, led)
            }
            continue
          }
        }

        ctx.updateSpaceState(space.id, { status: 'syncing', lastError: undefined })
        const canUseIncremental = !forceManifest
          && !autoSyncThresholdChanged
          && led !== undefined
          && led.slug === space.slug
          && led.manifestHash !== ''
          && !hasPendingDeletes
          && led.manifestRevision > 0
          && space.manifestRevision !== undefined
          && led.manifestRevision < space.manifestRevision

        let fetched
        try {
          fetched = await ctx.fetchSpaceChangesOrManifest(space.id, canUseIncremental ? led.manifestRevision : 0, abort.signal)
        } catch (error) {
          if (abort.signal.aborted || ctx.disposed) break
          const status = (error as { status?: number }).status
          if (status === 401 || status === 403) {
            sawAuthError = true
            ctx.snapshot = { ...ctx.snapshot, authError: `HTTP ${status}` }
            ctx.updateSpaceState(space.id, { status: 'auth_error', lastError: `HTTP ${status}` })
            break
          }
          ctx.updateSpaceState(space.id, { status: 'error', lastError: error instanceof Error ? error.message : String(error) })
          continue
        }
        if (!fetched.ok) {
          if (fetched.authError) {
            sawAuthError = true
            ctx.snapshot = { ...ctx.snapshot, authError: `HTTP ${fetched.status}` }
            ctx.updateSpaceState(space.id, { status: 'auth_error', lastError: `HTTP ${fetched.status}` })
            break
          }
          ctx.updateSpaceState(space.id, { status: 'error', lastError: `HTTP ${fetched.status}` })
          continue
        }

        const prevFiles = led !== undefined && led.slug === space.slug ? led.files : {}
        const prevDeferred = led !== undefined && led.slug === space.slug ? (led.deferredFiles ?? {}) : {}
        let targetDocs: ManifestDocumentEntry[]
        let manifestRevision: number
        let manifestHash: string
        let manifestFolders: string[]
        if (fetched.kind === 'full') {
          targetDocs = fetched.manifest.documents
          manifestRevision = fetched.manifest.manifestRevision
          manifestHash = fetched.manifest.manifestHash
          manifestFolders = normalizeFolderList(fetched.manifest.folders)
        } else {
          manifestRevision = fetched.manifestRevision
          manifestHash = fetched.manifestHash
          const deletedIdSet = new Set(fetched.deletedDocumentIds)
          const mergedDocs = new Map<string, ManifestDocumentEntry>()
          for (const prev of Object.values(prevFiles)) {
            if (deletedIdSet.has(prev.id)) continue
            mergedDocs.set(prev.relPath, {
              id: prev.id,
              relPath: prev.relPath,
              title: prev.relPath.split('/').at(-1) ?? prev.relPath,
              mimeType: prev.mimeType,
              sha256: prev.sha256,
              sizeBytes: prev.sizeBytes,
              version: prev.version,
              ...(prev.docRevision !== undefined ? { docRevision: prev.docRevision } : {}),
              tags: [],
              updatedAt: new Date(prev.mtimeMs).toISOString(),
            })
          }
          for (const prevDef of Object.values(prevDeferred)) {
            if (deletedIdSet.has(prevDef.id) || mergedDocs.has(prevDef.relPath)) continue
            mergedDocs.set(prevDef.relPath, {
              id: prevDef.id,
              relPath: prevDef.relPath,
              title: prevDef.relPath.split('/').at(-1) ?? prevDef.relPath,
              mimeType: prevDef.mimeType,
              sha256: prevDef.sha256,
              sizeBytes: prevDef.sizeBytes,
              version: prevDef.version,
              ...(prevDef.docRevision !== undefined ? { docRevision: prevDef.docRevision } : {}),
              tags: [],
              updatedAt: prevDef.updatedAt ?? new Date(0).toISOString(),
            })
          }
          for (const changed of fetched.documents) {
            // Remove any prior path held by the same document id when renamed/moved.
            for (const [existingPath, existingDoc] of mergedDocs.entries()) {
              if (existingDoc.id === changed.id && existingPath !== changed.relPath) {
                mergedDocs.delete(existingPath)
              }
            }
            mergedDocs.set(changed.relPath, changed)
          }
          targetDocs = [...mergedDocs.values()]
          const folderByLower = new Map<string, string>()
          for (const existingFolder of normalizeFolderList(led?.folders)) {
            folderByLower.set(existingFolder.toLowerCase(), existingFolder)
          }
          for (const removedFolder of normalizeFolderList(fetched.deletedFolders)) {
            folderByLower.delete(removedFolder.toLowerCase())
          }
          for (const addedFolder of normalizeFolderList(fetched.folders)) {
            folderByLower.set(addedFolder.toLowerCase(), addedFolder)
          }
          manifestFolders = normalizeFolderList([...folderByLower.values()])
        }

        const nextDeferredFiles: Record<string, LedgerDeferredFileEntry> = {}
        const syncEligibleDocs: ManifestDocumentEntry[] = []
        for (const doc of targetDocs) {
          if (isValidSha256(doc.sha256) && isSafeSize(doc.sizeBytes) && doc.sizeBytes > effectiveAutoSyncMax) {
            nextDeferredFiles[doc.relPath] = {
              id: doc.id,
              relPath: doc.relPath,
              version: doc.version,
              ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
              sha256: doc.sha256,
              sizeBytes: doc.sizeBytes,
              mimeType: doc.mimeType,
              updatedAt: doc.updatedAt,
            }
          } else {
            syncEligibleDocs.push(doc)
          }
        }
        const desiredPaths = new Set(syncEligibleDocs.map(d => d.relPath))
        const lockedFiles: string[] = []
        const failedFiles: string[] = []
        const quotaSkippedFiles: string[] = []
        const nextPendingDeletes: string[] = []
        let firstError: string | undefined
        const nextFiles: Record<string, LedgerFileEntry> = {}

        // Retry previously locked deletes plus newly removed files in this space.
        const toDelete = new Set<string>([
          ...(led !== undefined && led.slug === space.slug ? (led.pendingDeletes ?? []) : []),
          ...Object.keys(prevFiles),
        ])
        for (const oldPath of toDelete) {
          if (desiredPaths.has(oldPath)) continue
          try {
            const abs = ctx.safeSpaceFilePath(space.slug, oldPath)
            await makeWritableAndRemove(abs)
            if (process.platform === 'win32') {
              const prevSha = prevFiles[oldPath]?.sha256
              if (prevSha !== undefined) reprotectShas.add(prevSha)
            }
          } catch (error) {
            if (isLockError(error)) {
              lockedFiles.push(oldPath)
              nextPendingDeletes.push(oldPath)
            } else {
              failedFiles.push(oldPath)
              firstError ??= error instanceof Error ? error.message : String(error)
            }
          }
        }

        // Remove empty deleted folders (and parents emptied by toDelete) before runPool so same-path files can replace them in one sync pass.
        const candidateEmptyDirs = new Set<string>()
        const addDirAndAncestors = (rawDir: string): void => {
          let cur = normalizePosixPath(rawDir).replace(/^\/+|\/+$/g, '')
          while (cur !== '.' && cur !== '' && cur !== '/') {
            candidateEmptyDirs.add(cur)
            const next = dirname(cur)
            cur = next === '.' || next === cur ? '' : normalizePosixPath(next)
          }
        }
        if (fetched.kind === 'incremental') {
          for (const removedFolder of normalizeFolderList(fetched.deletedFolders)) {
            addDirAndAncestors(removedFolder)
          }
        } else if (led !== undefined && led.slug === space.slug) {
          const activeFolderLower = new Set<string>()
          for (const folder of manifestFolders) {
            const parts = folder.split('/')
            for (let i = 0; i < parts.length; i += 1) {
              activeFolderLower.add(parts.slice(0, i + 1).join('/').toLowerCase())
            }
          }
          for (const prevFolder of normalizeFolderList(led.folders)) {
            if (!activeFolderLower.has(prevFolder.toLowerCase())) {
              addDirAndAncestors(prevFolder)
            }
          }
        }
        for (const oldPath of toDelete) {
          if (desiredPaths.has(oldPath)) continue
          const parent = dirname(oldPath)
          if (parent !== '.' && parent !== '' && parent !== '/') {
            addDirAndAncestors(parent)
          }
        }
        const sortedEmptyDirCandidates = [...candidateEmptyDirs].sort((a, b) => b.length - a.length)
        for (const relDir of sortedEmptyDirCandidates) {
          let absDir: string
          try {
            absDir = ctx.safeSpaceFilePath(space.slug, relDir)
          } catch (_invalidDirErr) {
            continue
          }
          const info = await lstat(absDir).catch(() => undefined)
          if (info !== undefined && !info.isSymbolicLink() && info.isDirectory()) {
            await rmdir(absDir).catch(() => undefined)
          }
        }

        if (targetDocs.length > 0 && !ctx.hardlinkProbed && !ctx.hardlinkUnsupportedOnVolume) {
          await ctx.probeHardlinkSupport(spaceRoot)
        }

        // Reserve quota using deduplicated physical byte accounting across all other spaces before concurrent downloads.
        const reservedShas = new Map<string, number>()
        let reservedExtraCopies = 0
        for (const [accId, acc] of accountedSpaces.entries()) {
          if (accId === space.id) continue
          for (const f of Object.values(acc.files)) {
            if (!reservedShas.has(f.sha256)) reservedShas.set(f.sha256, f.sizeBytes)
            if (f.linkMode === 'copy') reservedExtraCopies += f.sizeBytes
          }
        }
        let reservedPhysical = reservedExtraCopies
        for (const bytes of reservedShas.values()) reservedPhysical += bytes

        const workItems: ManifestDocumentEntry[] = []
        for (const doc of syncEligibleDocs) {
          if (!isValidSha256(doc.sha256) || !isSafeSize(doc.sizeBytes)) {
            failedFiles.push(doc.relPath)
            firstError ??= `invalid manifest entry for ${doc.relPath}`
            continue
          }
          const existingEntry = prevFiles[doc.relPath]
          const addObjectBytes = reservedShas.has(doc.sha256) ? 0 : doc.sizeBytes
          const addCopyBytes = (existingEntry?.linkMode === 'copy' || ctx.hardlinkUnsupportedOnVolume) ? doc.sizeBytes : 0
          if (reservedPhysical + addObjectBytes + addCopyBytes > ctx.maxLocalBytes) {
            quotaSkippedFiles.push(doc.relPath)
            firstError ??= `local storage quota (${ctx.maxLocalBytes} bytes) exceeded for ${doc.relPath}`
            continue
          }
          if (addObjectBytes > 0) {
            reservedShas.set(doc.sha256, doc.sizeBytes)
            reservedPhysical += addObjectBytes
          }
          reservedPhysical += addCopyBytes
          workItems.push(doc)
        }

        let authFailed = false
        await ctx.runPool(workItems, DOWNLOAD_CONCURRENCY, async (doc) => {
          if (abort.signal.aborted || authFailed) return
          try {
            const abs = ctx.safeSpaceFilePath(space.slug, doc.relPath)
            const existing = prevFiles[doc.relPath]
            const objPath = ctx.objectPath(doc.sha256)
            if (existing !== undefined && existing.sha256 === doc.sha256 && existsSync(objPath)) {
              const info = await lstat(abs).catch(() => undefined)
              if (info !== undefined) {
                const readonlyOk = process.platform === 'win32' || (info.mode & 0o222) === 0
                if (!info.isSymbolicLink() && info.isFile() && info.size === doc.sizeBytes && Math.abs(info.mtimeMs - existing.mtimeMs) < 10 && readonlyOk) {
                  nextFiles[doc.relPath] = {
                    id: doc.id,
                    relPath: doc.relPath,
                    version: doc.version,
                    ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
                    sha256: doc.sha256,
                    sizeBytes: doc.sizeBytes,
                    mtimeMs: info.mtimeMs,
                    mimeType: doc.mimeType,
                    ...(existing.linkMode !== undefined ? { linkMode: existing.linkMode } : {}),
                  }
                  return
                }
              }
            }
            const downloaded = await ctx.downloadBlobToObject(doc.sha256, doc.sizeBytes, abort.signal)
            const linkMode = await materializeFromObject(downloaded, abs, spaceRoot)
            if (linkMode === 'copy') ctx.hardlinkUnsupportedOnVolume = true
            const info = await lstat(abs)
            nextFiles[doc.relPath] = {
              id: doc.id,
              relPath: doc.relPath,
              version: doc.version,
              ...(doc.docRevision !== undefined ? { docRevision: doc.docRevision } : {}),
              sha256: doc.sha256,
              sizeBytes: doc.sizeBytes,
              mtimeMs: info.mtimeMs,
              mimeType: doc.mimeType,
              linkMode,
            }
          } catch (error) {
            if (abort.signal.aborted || ctx.disposed) return
            const status = (error as { status?: number }).status
            if (status === 401 || status === 403) {
              authFailed = true
              sawAuthError = true
              ctx.snapshot = { ...ctx.snapshot, authError: `HTTP ${status}` }
              ctx.updateSpaceState(space.id, { status: 'auth_error', lastError: `HTTP ${status}` })
              abort.abort()
              return
            }
            if (isLockError(error)) {
              lockedFiles.push(doc.relPath)
              const prev = prevFiles[doc.relPath]
              if (prev !== undefined) {
                nextFiles[doc.relPath] = prev
              }
              lockedTargetShas.add(doc.sha256)
            } else {
              failedFiles.push(doc.relPath)
              firstError ??= error instanceof Error ? error.message : String(error)
            }
          }
        })
        if (authFailed || abort.signal.aborted || ctx.disposed) break

        const ensured = ctx.ensureExplicitFolders(space.slug, manifestFolders)
        const pruned = await ctx.pruneUntrackedSpaceFiles(space.slug, new Set([...Object.keys(nextFiles), ...nextPendingDeletes]), manifestFolders, abort.signal)
        if (abort.signal.aborted || ctx.disposed) break
        if (process.platform === 'win32' && pruned.removedFiles > 0) {
          for (const file of Object.values(nextFiles)) reprotectShas.add(file.sha256)
        }
        const mergedLocked = [...new Set([...lockedFiles, ...ensured.locked, ...pruned.locked])]
        const mergedFailed = [...new Set([...failedFiles, ...ensured.failed, ...pruned.failed])]
        if (ensured.firstError !== undefined) firstError ??= ensured.firstError
        if (pruned.firstError !== undefined) firstError ??= pruned.firstError

        const docsClean = lockedFiles.length === 0 && failedFiles.length === 0 && ensured.failed.length === 0 && ensured.locked.length === 0 && quotaSkippedFiles.length === 0 && nextPendingDeletes.length === 0
        if (mergedLocked.length > 0 || nextPendingDeletes.length > 0) sawLockedSpace = true
        const postRoot = await lstat(spaceRoot).catch(() => undefined)
        const deferredCount = Object.keys(nextDeferredFiles).length
        const nextEntry: LedgerSpaceEntry = {
          id: space.id,
          slug: space.slug,
          manifestRevision,
          manifestHash: docsClean ? manifestHash : '',
          autoSyncMaxFileBytes: effectiveAutoSyncMax,
          files: nextFiles,
          ...(deferredCount > 0 ? { deferredFiles: nextDeferredFiles } : {}),
          ...(manifestFolders.length > 0 ? { folders: manifestFolders } : {}),
          ...(nextPendingDeletes.length > 0 ? { pendingDeletes: nextPendingDeletes } : {}),
          ...(postRoot !== undefined && postRoot.isDirectory() && !postRoot.isSymbolicLink() ? { rootMtimeMs: postRoot.mtimeMs } : {}),
        }
        ledger.spaces[space.id] = nextEntry
        accountedSpaces.set(space.id, nextEntry)
        await ctx.writeSpaceLedgerAtomic(space.id, nextEntry)
        const syncedList = Object.values(nextFiles)
        const spaceBytes = syncedList.reduce((s, f) => s + f.sizeBytes, 0)
        const lockedSet = new Set(lockedFiles)
        const syncedCount = syncedList.filter(f => !lockedSet.has(f.relPath)).length
        const nextStatus: KnowledgeSpaceState['status'] = mergedFailed.length > 0 || quotaSkippedFiles.length > 0
          ? 'error'
          : mergedLocked.length > 0
            ? 'locked'
            : 'synced'
        if (nextStatus === 'synced') {
          ctx.watchSpaceDirectory(space.id, space.slug)
          // Leave cleanGen unset after writes so the next sync performs one verification pass once watcher events settle.
          ctx.spaceCleanGen.delete(space.id)
        }
        recordSyncedSpaceAuthority(space.id, space.slug, targetDocs.map(d => d.relPath), manifestFolders)
        ctx.updateSpaceState(space.id, {
          status: nextStatus,
          manifestRevision,
          manifestHash,
          folders: manifestFolders.length > 0 ? manifestFolders : undefined,
          fileCount: targetDocs.length,
          syncedFiles: syncedCount,
          onDemandFiles: deferredCount > 0 ? deferredCount : undefined,
          totalBytes: spaceBytes,
          lockedFiles: mergedLocked.length > 0 ? mergedLocked.slice(0, MAX_REPORTED_LOCKED_FILES) : undefined,
          lockedFilesCount: mergedLocked.length > 0 ? mergedLocked.length : undefined,
          lastError: firstError,
        })
        } catch (spaceError) {
          if (abort.signal.aborted || ctx.disposed) break
          ctx.updateSpaceState(space.id, {
            status: 'error',
            lastError: spaceError instanceof Error ? spaceError.message : String(spaceError),
          })
          continue
        }
      }

      if (!sawAuthError && ctx.snapshot.authError !== undefined) {
        ctx.snapshot = { ...ctx.snapshot, authError: undefined }
      }
      if (sawLockedSpace) ctx.scheduleLockedRetry()
      else ctx.resetLockedRetry()

      if (!abort.signal.aborted && !ctx.disposed) {
        // 3. Local CAS GC for unreferenced objects (reset writable before unlink for Windows read-only objects).
        const referenced = new Set<string>(lockedTargetShas)
        for (const space of Object.values(ledger.spaces)) {
          for (const file of Object.values(space.files)) referenced.add(file.sha256)
        }
        const objDirHandle = await opendir(ctx.objectsDir).catch(() => undefined)
        if (objDirHandle !== undefined) {
          for await (const entry of objDirHandle) {
            if (abort.signal.aborted || ctx.disposed) break
            if (!entry.name.endsWith('.bin')) continue
            const digest = entry.name.slice(0, -4)
            if (!isValidSha256(digest)) continue
            if (!referenced.has(digest)) {
              await makeWritableAndRemove(join(ctx.objectsDir, entry.name)).catch(() => undefined)
            }
          }
        }
        if (process.platform === 'win32' && reprotectShas.size > 0) {
          for (const sha of reprotectShas) {
            if (abort.signal.aborted || ctx.disposed) break
            if (!referenced.has(sha) || !isValidSha256(sha)) continue
            await makeReadOnly(ctx.objectPath(sha))
          }
        }
        await ctx.attachments.pruneRemovedSpaces(activeIds, { syncedSpaces })
      }
    } finally {
      ctx.syncRunning = false
      if (ctx.activeAbort === abort) ctx.activeAbort = undefined
      ctx.snapshot = { ...ctx.snapshot, syncing: false }
      ctx.emit()
    }
  }
