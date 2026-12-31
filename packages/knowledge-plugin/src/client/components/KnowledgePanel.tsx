import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import {
  canMaintainKnowledgePath,
  defaultKnowledgeUploadPrefix,
  isSafeDirectOpenExtension,
  KNOWLEDGE_PREVIEW_LIMIT_BYTES,
  sessionFileAddress,
  type KnowledgeAttachmentRef,
  type KnowledgeDocumentPreview,
  type KnowledgeEntryItem,
  type KnowledgeFolderPermissionItem,
  type KnowledgeSpaceMemberItem,
  type KnowledgeSpaceState,
  type KnowledgeSubmissionView,
} from '../../shared/types.ts'
import { formatText, formatUnknownError, parentDirOf } from '../format.ts'
import { BookIcon } from '../icons.tsx'
import { getNodeCheckState, nodeStorageKey, normalizeRelPath, toAttachmentMap } from '../selection.ts'
import { resolveSessionWorkspace, safeGetClientService, toggleQuickAttachment, type KnowledgeClientStore } from '../store.ts'
import type { DesktopFilesClient, KnowledgeClientContext, TranslateFn } from '../types.ts'
import { type SpaceManageModalState } from './SpaceManageModals.tsx'
import { MODAL_FOCUSABLE_SELECTOR, NOOP_UNSUB, normalizePrefixKey, remoteErrorMessage, SEARCH_DEBOUNCE_MS, shouldDirectOpenKnowledgeFile, uploadSingleBrowserFile } from './knowledge-panel-helpers.ts'
import { renderKnowledgePanelContent } from './knowledge-panel-views.tsx'
import { renderKnowledgePanelMainView } from './knowledge-panel-main-view.tsx'

export function KnowledgeTabTitle({ t }: { t: TranslateFn }) {
  return (
    <span className="dsh_kb_tabTitle">
      <BookIcon size={15} className="dsh_kb_tabTitleIcon" />
      <span>{t('panel.title')}</span>
    </span>
  )
}

export interface KnowledgePanelProps {
  ctx: KnowledgeClientContext
  store: KnowledgeClientStore
  t: TranslateFn
  sessionId?: string
  useTabInfo?: () => { tab?: { actions?: { openResource?(address: string): void } } } | undefined
}

export function KnowledgePanel({ ctx, store, t, sessionId: propSessionId, useTabInfo }: KnowledgePanelProps) {
  const tabInfo = useTabInfo?.()
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const attachVersion = useSyncExternalStore(store.subscribe, store.getAttachmentsVersion)
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null)
  const [entriesByNode, setEntriesByNode] = useState<Record<string, KnowledgeEntryItem[]>>({})
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set())
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set())
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [searchResults, setSearchResults] = useState<KnowledgeEntryItem[]>([])
  const [searching, setSearching] = useState(false)
  const [effectiveMap, setEffectiveMap] = useState<Map<string, KnowledgeAttachmentRef>>(new Map())
  const [submissions, setSubmissions] = useState<KnowledgeSubmissionView[]>([])
  const [showReviews, setShowReviews] = useState(false)
  const [reviewScope, setReviewScope] = useState<'pending' | 'mine'>('pending')
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({})
  const [previewingSubId, setPreviewingSubId] = useState<string | null>(null)
  const [subPreview, setSubPreview] = useState<KnowledgeDocumentPreview | null>(null)
  const [subPreviewLoading, setSubPreviewLoading] = useState(false)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderPath, setNewFolderPath] = useState('')
  const [folderBusy, setFolderBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState('')
  const [pendingDelete, setPendingDelete] = useState<{
    rowKey: string
    docId: string
    expectedVersion?: number
    expectedRevision?: number
  } | null>(null)
  const [fallbackEntry, setFallbackEntry] = useState<(KnowledgeEntryItem & { safeDirectOpen?: boolean }) | null>(null)
  const [dropTargetPrefix, setDropTargetPrefix] = useState<string | null>(null)
  const [panelDragActive, setPanelDragActive] = useState(false)
  const [knownFilePathsBySpace, setKnownFilePathsBySpace] = useState<Record<string, ReadonlySet<string>>>({})
  const [folderPerms, setFolderPerms] = useState<KnowledgeFolderPermissionItem[]>([])
  const [sharersDialog, setSharersDialog] = useState<{
    spaceId: string
    pathPrefix: string
    members: KnowledgeSpaceMemberItem[]
    selectedIds: Set<string>
    query: string
    loading: boolean
    error: string | null
  } | null>(null)
  const [sharersSaving, setSharersSaving] = useState(false)
  const [spaceModal, setSpaceModal] = useState<SpaceManageModalState | null>(null)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const sharerModalRef = useRef<HTMLDivElement | null>(null)
  const sharerBackdropPointerDownRef = useRef(false)
  const activeUploadIdRef = useRef<string | null>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const uploadTargetPrefixRef = useRef<string>('')
  const searchSeqRef = useRef(0)
  const panelDragDepthRef = useRef(0)
  const reviewsSeqRef = useRef(0)
  const previewSubSeqRef = useRef(0)
  const openSeqRef = useRef(0)
  const sharersSeqRef = useRef(0)
  const sharersSavingRef = useRef(false)
  sharersSavingRef.current = sharersSaving
  const mountedRef = useRef(true)

  const subscribeMounted = useCallback((listener: () => void) => {
    if (propSessionId !== undefined && propSessionId !== '') return NOOP_UNSUB
    const sidebarRightSvc = safeGetClientService<KnowledgeClientContext['sidebarRight']>(ctx, 'sidebarRight')
    return sidebarRightSvc?.mounted.subscribe?.(listener) ?? NOOP_UNSUB
  }, [ctx, propSessionId])
  const getMountedSession = useCallback(() => {
    if (propSessionId !== undefined && propSessionId !== '') return propSessionId
    const sidebarRightSvc = safeGetClientService<KnowledgeClientContext['sidebarRight']>(ctx, 'sidebarRight')
    return sidebarRightSvc?.mounted.getSnapshot()
  }, [ctx, propSessionId])
  const activeSessionId = useSyncExternalStore(subscribeMounted, getMountedSession)

  const activeSpace: KnowledgeSpaceState | undefined = snap.spaces.find(s => s.id === selectedSpaceId) ?? snap.spaces[0]
  const activeSpaceSynced = activeSpace !== undefined && (activeSpace.syncPolicy === 'auto' || activeSpace.subscribed)
  const activeIsManager = activeSpace?.isManager === true
  const canCreateSpace = snap.creationPolicy?.enabled === true && typeof ctx.remote.knowledge?.createSpace === 'function'
  const createMaxSpaces = snap.creationPolicy?.maxSpacesPerCreator ?? 0
  const createUsedSpaces = snap.creationPolicy?.createdCount ?? 0
  const createQuotaReached = createMaxSpaces > 0 && createUsedSpaces >= createMaxSpaces
  const syncedSpacesKey = useMemo(
    () => snap.spaces.filter(s => s.syncPolicy === 'auto' || s.subscribed).map(s => s.id).sort().join('\0'),
    [snap.spaces],
  )

  useEffect(() => {
    const remote = ctx.remote.knowledge
    if (remote === undefined || activeSessionId === undefined) {
      setEffectiveMap(new Map())
      return
    }
    let alive = true
    const ws = resolveSessionWorkspace(ctx, activeSessionId)
    void remote.getAttachments(activeSessionId, ws).then((res) => {
      if (!alive || !res.ok) return
      setEffectiveMap(toAttachmentMap(res.value.effective))
      store.setEffectiveCount(activeSessionId, res.value.effective.length)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [activeSessionId, attachVersion, ctx, store, syncedSpacesKey])

  const loadDir = useCallback(async (spaceId: string, relPath: string): Promise<KnowledgeEntryItem[] | undefined> => {
    const remote = ctx.remote.knowledge
    if (remote === undefined) return undefined
    const key = nodeStorageKey(spaceId, relPath)
    setLoadingDirs(prev => new Set(prev).add(key))
    try {
      const res = await remote.listEntries(spaceId, relPath)
      if (res.ok) {
        setEntriesByNode(prev => ({ ...prev, [key]: res.value }))
        return res.value
      }
      setErrorMsg(remoteErrorMessage(res.error, t('browse.syncFail'), t))
      return undefined
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.syncFail'), t))
      return undefined
    } finally {
      setLoadingDirs((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }, [ctx, t])

  const activeSpaceId = activeSpace?.id
  const activeSpaceIdRef = useRef<string | undefined>(activeSpaceId)
  activeSpaceIdRef.current = activeSpaceId
  const activeSpaceHasScopedMaintain = activeSpace !== undefined
    && (activeSpace.maintainPrefixes ?? []).some(p => normalizePrefixKey(p) !== '')
  const activeSpaceContentKey = activeSpace === undefined
    || activeSpace.status === 'syncing'
    || activeSpace.status === 'auth_error'
    || (typeof snap.authError === 'string' && snap.authError !== '')
    ? ''
    : `${activeSpace.id}|${String(activeSpace.manifestRevision ?? '')}|${activeSpace.manifestHash ?? ''}|${String(activeSpace.syncedFiles)}`

  useEffect(() => {
    const remote = ctx.remote.knowledge
    if (activeSpaceId === undefined || !activeSpaceSynced || !activeSpaceHasScopedMaintain) return
    if (activeSpaceContentKey === '') return
    if (typeof remote?.listSpaceDocuments !== 'function') return
    let alive = true
    void remote.listSpaceDocuments(activeSpaceId).then((res) => {
      if (!alive) return
      if (res.ok) {
        const filePaths = new Set(res.value.map(doc => normalizePrefixKey(doc.relPath)))
        setKnownFilePathsBySpace(prev => ({ ...prev, [activeSpaceId]: filePaths }))
      } else {
        setKnownFilePathsBySpace(prev => (prev[activeSpaceId] !== undefined ? prev : { ...prev, [activeSpaceId]: new Set<string>() }))
      }
    }).catch(() => {
      if (!alive) return
      setKnownFilePathsBySpace(prev => (prev[activeSpaceId] !== undefined ? prev : { ...prev, [activeSpaceId]: new Set<string>() }))
    })
    return () => { alive = false }
  }, [activeSpaceContentKey, activeSpaceHasScopedMaintain, activeSpaceId, activeSpaceSynced, ctx])

  useEffect(() => {
    const remote = ctx.remote.knowledge
    if (
      activeSpaceId === undefined
      || !activeIsManager
      || typeof remote?.listFolderPermissions !== 'function'
      || (typeof snap.authError === 'string' && snap.authError !== '')
    ) {
      setFolderPerms([])
      return
    }
    let alive = true
    void remote.listFolderPermissions(activeSpaceId).then((res) => {
      if (!alive) return
      if (res.ok) setFolderPerms(res.value)
    }).catch((_err: unknown) => {
      // Folder sharer badge counts are best-effort; opening the modal reloads and surfaces errors explicitly.
    })
    return () => { alive = false }
  }, [activeIsManager, activeSpaceContentKey, activeSpaceId, ctx, snap.authError])

  const closeSharersDialog = useCallback(() => {
    if (sharersSavingRef.current) return
    sharersSeqRef.current += 1
    sharerBackdropPointerDownRef.current = false
    setSharersDialog(null)
  }, [])

  const handleCloseSpaceModal = useCallback(() => {
    setSpaceModal(null)
  }, [])
  const handleOpenArchiveModal = useCallback((space: KnowledgeSpaceState) => {
    setSpaceModal({ kind: 'archive', space })
  }, [])
  const handleSpaceCreated = useCallback((created: KnowledgeSpaceState) => {
    setSpaceModal(null)
    setSelectedSpaceId(created.id)
    setShowReviews(false)
    setNotice(formatText(t, 'space.createdOk', { name: created.name }))
  }, [t])
  const handleSpaceUpdated = useCallback((updated: KnowledgeSpaceState) => {
    setSpaceModal(null)
    setNotice(t('space.settingsSavedOk'))
    setSelectedSpaceId(prev => (prev === updated.id ? updated.id : prev))
  }, [t])
  const handleSpaceArchived = useCallback((archived: KnowledgeSpaceState) => {
    setSpaceModal(null)
    setSelectedSpaceId(prev => (prev === archived.id ? null : prev))
    setShowReviews(false)
    setNotice(formatText(t, 'space.archivedOk', { name: archived.name }))
  }, [t])
  const handleSpaceMembersSaved = useCallback((spaceId: string) => {
    setSpaceModal(null)
    setNotice(t('space.membersSavedOk'))
    const remote = ctx.remote.knowledge
    if (typeof remote?.listFolderPermissions === 'function' && activeSpaceIdRef.current === spaceId) {
      void remote.listFolderPermissions(spaceId).then((res) => {
        if (mountedRef.current && activeSpaceIdRef.current === spaceId && res.ok) {
          setFolderPerms(res.value)
        }
      }).catch((_err: unknown) => {
        // Best-effort refresh of folder sharer counts after member list update.
      })
    }
  }, [ctx, t])

  const sharersDialogKey = sharersDialog === null ? null : `${sharersDialog.spaceId}\0${sharersDialog.pathPrefix}`
  useEffect(() => {
    if (sharersDialogKey === null) return undefined
    const previousFocus = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    const container = sharerModalRef.current
    if (container !== null) {
      const target = container.querySelector('[data-modal-autofocus]')
        ?? container.querySelector(MODAL_FOCUSABLE_SELECTOR)
      if (target instanceof HTMLElement) {
        target.focus()
      } else {
        container.focus()
      }
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (sharersSavingRef.current) return
        event.preventDefault()
        closeSharersDialog()
        return
      }
      if (event.key !== 'Tab') return
      const card = sharerModalRef.current
      if (card === null) return
      const focusables = Array.from(card.querySelectorAll(MODAL_FOCUSABLE_SELECTOR))
        .filter((el): el is HTMLElement => el instanceof HTMLElement)
      if (focusables.length === 0) {
        event.preventDefault()
        card.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
      if (event.shiftKey) {
        if (active === first || active === null || !focusables.includes(active)) {
          event.preventDefault()
          last?.focus()
        }
        return
      }
      if (active === last || active === null || !focusables.includes(active)) {
        event.preventDefault()
        first?.focus()
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onKeyDown)
      }
      if (previousFocus !== null && previousFocus.isConnected) {
        previousFocus.focus()
      }
    }
  }, [closeSharersDialog, sharersDialogKey])

  const sharersCountByFolder = useMemo(() => {
    const counts = new Map<string, number>()
    for (const perm of folderPerms) {
      if (perm.targetType !== 'user' || perm.permission !== 'maintain') continue
      const key = normalizePrefixKey(perm.pathPrefix)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [folderPerms])

  const activeKnownFilePaths = useMemo(() => {
    if (activeSpaceId === undefined) return undefined
    const listed = knownFilePathsBySpace[activeSpaceId]
    const merged = new Set<string>(listed ?? [])
    for (const [key, items] of Object.entries(entriesByNode)) {
      if (!key.startsWith(`${activeSpaceId}:`)) continue
      for (const item of items) {
        if (item.kind === 'file') merged.add(normalizePrefixKey(item.relPath))
      }
    }
    return merged.size > 0 || listed !== undefined ? merged : undefined
  }, [activeSpaceId, entriesByNode, knownFilePathsBySpace])

  const knownFilesReadyForUpload = !activeSpaceHasScopedMaintain
    || typeof ctx.remote.knowledge?.listSpaceDocuments !== 'function'
    || (activeSpaceId !== undefined && knownFilePathsBySpace[activeSpaceId] !== undefined)

  const expandedDirsRef = useRef(expandedDirs)
  expandedDirsRef.current = expandedDirs
  const entriesByNodeRef = useRef(entriesByNode)
  entriesByNodeRef.current = entriesByNode
  const lastSearchKeyRef = useRef<string>('')

  useEffect(() => {
    if (activeSpaceId === undefined || !activeSpaceSynced) return
    if (activeSpaceContentKey === '' && entriesByNodeRef.current[nodeStorageKey(activeSpaceId, '')] !== undefined) return
    void loadDir(activeSpaceId, '')
    for (const dirKey of expandedDirsRef.current) {
      if (dirKey.startsWith(`${activeSpaceId}:`)) {
        const rel = dirKey.slice(activeSpaceId.length + 1)
        if (rel !== '') void loadDir(activeSpaceId, rel)
      }
    }
  }, [activeSpaceContentKey, activeSpaceId, activeSpaceSynced, loadDir])

  useEffect(() => {
    if (!searchOpen) return
    const timer = setTimeout(() => {
      searchInputRef.current?.focus?.()
    }, 0)
    return () => clearTimeout(timer)
  }, [searchOpen])

  useEffect(() => {
    const trimmed = search.trim()
    if (trimmed === '') {
      lastSearchKeyRef.current = ''
      searchSeqRef.current += 1
      setSearchResults([])
      setSearching(false)
      return
    }
    const remote = ctx.remote.knowledge
    if (remote === undefined) {
      setSearching(false)
      return
    }
    const searchKey = `${activeSpaceId ?? ''}\0${trimmed}`
    if (activeSpaceContentKey === '' && lastSearchKeyRef.current === searchKey) {
      setSearching(false)
      return
    }
    const seq = ++searchSeqRef.current
    setSearching(true)
    const timer = setTimeout(() => {
      lastSearchKeyRef.current = searchKey
      void remote.searchFiles(trimmed, 50, activeSpaceId).then((res) => {
        if (seq !== searchSeqRef.current) return
        if (res.ok) {
          setSearchResults(res.value)
        } else {
          setSearchResults([])
          setErrorMsg(remoteErrorMessage(res.error, t('browse.syncFail'), t))
        }
        setSearching(false)
      }).catch((error: unknown) => {
        if (seq !== searchSeqRef.current) return
        setSearchResults([])
        setErrorMsg(formatUnknownError(error, t('browse.syncFail'), t))
        setSearching(false)
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [activeSpaceContentKey, activeSpaceId, ctx, search, t])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reviewsSeqRef.current += 1
      previewSubSeqRef.current += 1
      openSeqRef.current += 1
      sharersSeqRef.current += 1
      uploadAbortRef.current?.abort()
      const uploadId = activeUploadIdRef.current
      if (uploadId !== null) {
        activeUploadIdRef.current = null
        void ctx.remote.knowledge?.abortUpload(uploadId)
      }
    }
  }, [ctx])

  const loadReviews = async (scopeOverride?: 'pending' | 'mine') => {
    const remote = ctx.remote.knowledge
    if (remote === undefined || activeSpace === undefined) return
    const targetScope = scopeOverride ?? (activeSpace.permission === 'maintain' ? reviewScope : 'mine')
    const seq = ++reviewsSeqRef.current
    setErrorMsg(null)
    try {
      const res = await remote.listSubmissions(targetScope === 'pending' && activeSpace.permission === 'maintain' ? activeSpace.id : undefined)
      if (!mountedRef.current || seq !== reviewsSeqRef.current) return
      if (res.ok) setSubmissions(res.value)
      else setErrorMsg(remoteErrorMessage(res.error, t('browse.syncFail'), t))
    } catch (error) {
      if (!mountedRef.current || seq !== reviewsSeqRef.current) return
      setErrorMsg(formatUnknownError(error, t('browse.syncFail'), t))
    }
  }

  const handlePreviewSubmission = async (submissionId: string) => {
    if (previewingSubId === submissionId) {
      previewSubSeqRef.current += 1
      setPreviewingSubId(null)
      setSubPreview(null)
      setSubPreviewLoading(false)
      return
    }
    const remote = ctx.remote.knowledge
    if (remote === undefined) return
    const seq = ++previewSubSeqRef.current
    setPreviewingSubId(submissionId)
    setSubPreview(null)
    setSubPreviewLoading(true)
    setErrorMsg(null)
    try {
      const res = await remote.previewSubmission(submissionId)
      if (!mountedRef.current || seq !== previewSubSeqRef.current) return
      if (res.ok) setSubPreview(res.value)
      else {
        setPreviewingSubId(null)
        setErrorMsg(remoteErrorMessage(res.error, t('browse.openFail'), t))
      }
    } catch (error) {
      if (!mountedRef.current || seq !== previewSubSeqRef.current) return
      setPreviewingSubId(null)
      setErrorMsg(formatUnknownError(error, t('browse.openFail'), t))
    } finally {
      if (mountedRef.current && seq === previewSubSeqRef.current) {
        setSubPreviewLoading(false)
      }
    }
  }

  const handleOpenSubmission = async (submissionId: string) => {
    const remote = ctx.remote.knowledge
    const desktopFiles = safeGetClientService<DesktopFilesClient>(ctx, 'remote:desktopFiles')
      ?? safeGetClientService<DesktopFilesClient>(ctx, 'remote.desktopFiles')
    if (remote === undefined || desktopFiles === undefined) {
      setErrorMsg(t('browse.openFail'))
      return
    }
    setErrorMsg(null)
    try {
      const staged = await remote.stageSubmissionForOpen(submissionId)
      if (!staged.ok) {
        setErrorMsg(remoteErrorMessage(staged.error, t('browse.openFail'), t))
        return
      }
      const stagedBaseName = staged.value.path.split(/[\\/]/).at(-1) ?? ''
      const allowDirectOpen = staged.value.safeDirectOpen
        && stagedBaseName !== ''
        && isSafeDirectOpenExtension(stagedBaseName)
      const opened = allowDirectOpen
        ? await desktopFiles.open({ path: staged.value.path })
        : await desktopFiles.open({ path: staged.value.path, action: 'reveal' })
      if (!opened.ok) {
        setErrorMsg(remoteErrorMessage(opened.error, t('browse.openFail'), t))
        return
      }
      if (!allowDirectOpen) {
        setNotice(t('panel.openSubmissionRevealOnly'))
      }
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.openFail'), t))
    }
  }

  const handleWithdrawSubmission = async (submissionId: string) => {
    const remote = ctx.remote.knowledge
    if (remote === undefined) return
    setErrorMsg(null)
    try {
      const res = await remote.withdrawSubmission(submissionId)
      if (!res.ok) {
        setErrorMsg(remoteErrorMessage(res.error, t('browse.saveFail'), t))
        return
      }
      setNotice(t('panel.withdrawnOk'))
      if (previewingSubId === submissionId) {
        setPreviewingSubId(null)
        setSubPreview(null)
      }
      await loadReviews('mine')
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.saveFail'), t))
    }
  }

  const handleCreateFolder = async () => {
    const remote = ctx.remote.knowledge
    if (remote === undefined || activeSpace === undefined || folderBusy) return
    const cleaned = normalizeRelPath(newFolderPath)
    if (cleaned === '') return
    setFolderBusy(true)
    setErrorMsg(null)
    try {
      const res = await remote.createFolder(activeSpace.id, cleaned)
      if (!res.ok) {
        setErrorMsg(remoteErrorMessage(res.error, t('browse.saveFail'), t))
        return
      }
      setNewFolderPath('')
      setCreatingFolder(false)
      setNotice(formatText(t, 'panel.folderCreated', { path: res.value.path }))
      await loadDir(activeSpace.id, '')
      const parent = parentDirOf(res.value.path)
      if (parent !== '') {
        setExpandedDirs(prev => new Set(prev).add(nodeStorageKey(activeSpace.id, parent)))
        await loadDir(activeSpace.id, parent)
      }
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.saveFail'), t))
    } finally {
      setFolderBusy(false)
    }
  }

  const openExternal = async (entry: KnowledgeEntryItem) => {
    const desktopFiles = safeGetClientService<DesktopFilesClient>(ctx, 'remote:desktopFiles')
      ?? safeGetClientService<DesktopFilesClient>(ctx, 'remote.desktopFiles')
    if (desktopFiles === undefined) { setErrorMsg(t('browse.openFail')); return }
    const flagSafe = fallbackEntry !== null && fallbackEntry.absPath === entry.absPath ? fallbackEntry.safeDirectOpen : undefined
    const allowDirectOpen = shouldDirectOpenKnowledgeFile(entry.absPath, entry.name, flagSafe)
    try {
      const res = allowDirectOpen
        ? await desktopFiles.open({ path: entry.absPath })
        : await desktopFiles.open({ path: entry.absPath, action: 'reveal' })
      if (!res.ok) { setErrorMsg(remoteErrorMessage(res.error, t('browse.openFail'), t)); return }
      if (!allowDirectOpen) setNotice(t('panel.openSubmissionRevealOnly'))
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.openFail'), t))
    }
  }

  const copyEntryPath = async (entry: KnowledgeEntryItem) => {
    try {
      await navigator.clipboard.writeText(entry.absPath)
      setNotice(t('browse.copied'))
    } catch {
      setErrorMsg(t('browse.openFail'))
    }
  }

  const toggleDirExpand = (spaceId: string, relPath: string) => {
    const key = nodeStorageKey(spaceId, relPath)
    if (expandedDirs.has(key)) {
      const childPrefix = `${key}/`
      setExpandedDirs((prev) => {
        const next = new Set(prev)
        next.delete(key)
        for (const item of prev) {
          if (item.startsWith(childPrefix)) next.delete(item)
        }
        return next
      })
      setEntriesByNode((prev) => {
        const next: Record<string, KnowledgeEntryItem[]> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (k === key || k.startsWith(childPrefix)) continue
          next[k] = v
        }
        return next
      })
      return
    }
    setExpandedDirs(prev => new Set(prev).add(key))
    if (entriesByNode[key] === undefined) {
      void loadDir(spaceId, relPath)
    }
  }

  const openSessionResource = (absPath: string): boolean => {
    if (activeSessionId === undefined) return false
    const address = sessionFileAddress(activeSessionId, absPath)
    if (tabInfo?.tab?.actions?.openResource !== undefined) {
      tabInfo.tab.actions.openResource(address)
      return true
    }
    const sidebarRightSvc = safeGetClientService<KnowledgeClientContext['sidebarRight']>(ctx, 'sidebarRight')
    if (sidebarRightSvc !== undefined && sidebarRightSvc.mounted.getSnapshot() === activeSessionId) {
      sidebarRightSvc.openResource(address)
      return true
    }
    return false
  }

  const openPreview = async (entry: KnowledgeEntryItem) => {
    if (entry.kind === 'directory') { toggleDirExpand(entry.spaceId, entry.relPath); return }
    const seq = ++openSeqRef.current
    const expectedSpaceId = activeSpaceIdRef.current
    setErrorMsg(null)
    if (entry.synced === false) {
      const remote = ctx.remote.knowledge
      if (remote?.materializeDocument === undefined) { setNotice(t('browse.unsyncedHint')); return }
      try {
        const matRes = await remote.materializeDocument(entry.spaceId, entry.relPath)
        if (!mountedRef.current || seq !== openSeqRef.current || activeSpaceIdRef.current !== expectedSpaceId) return
        if (!matRes.ok) { setErrorMsg(remoteErrorMessage(matRes.error, t('browse.openFail'), t)); return }
        const materializedEntry = { ...entry, absPath: matRes.value.localPath, sizeBytes: matRes.value.sizeBytes, synced: true, safeDirectOpen: matRes.value.safeDirectOpen }
        if (matRes.value.sizeBytes > KNOWLEDGE_PREVIEW_LIMIT_BYTES) {
          setFallbackEntry(materializedEntry)
          setNotice(t('browse.largeHint'))
          return
        }
        if (openSessionResource(matRes.value.localPath)) { setFallbackEntry(null); return }
        setFallbackEntry(materializedEntry)
      } catch (error) {
        if (!mountedRef.current || seq !== openSeqRef.current || activeSpaceIdRef.current !== expectedSpaceId) return
        setErrorMsg(formatUnknownError(error, t('browse.openFail'), t))
      }
      return
    }
    const localFallback = { ...entry, safeDirectOpen: isSafeDirectOpenExtension(entry.name) }
    if (entry.sizeBytes > KNOWLEDGE_PREVIEW_LIMIT_BYTES) {
      setFallbackEntry(localFallback)
      setNotice(t('browse.largeHint'))
      return
    }
    if (openSessionResource(entry.absPath)) { setFallbackEntry(null); return }
    setFallbackEntry(localFallback)
  }

  const handleToggleAttach = async (ref: KnowledgeAttachmentRef, space: KnowledgeSpaceState) => {
    if (activeSessionId === undefined) return
    setErrorMsg(null)
    const res = await toggleQuickAttachment(
      ctx,
      store,
      activeSessionId,
      ref,
      { id: space.id, slug: space.slug },
      entriesByNode,
    )
    if (!res.ok) {
      setErrorMsg(res.error ?? t('browse.saveFail'))
    }
  }

  const triggerUpload = (targetPrefix: string) => {
    if (uploading) return
    uploadTargetPrefixRef.current = normalizeRelPath(targetPrefix)
    fileInputRef.current?.click()
  }

  const cancelUpload = () => {
    uploadAbortRef.current?.abort()
    const uploadId = activeUploadIdRef.current
    if (uploadId !== null) {
      activeUploadIdRef.current = null
      void ctx.remote.knowledge?.abortUpload(uploadId)
    }
  }

  const uploadBrowserFiles = async (files: File[], targetPrefix: string) => {
    const remote = ctx.remote.knowledge
    if (remote === undefined || activeSpace === undefined || uploading || files.length === 0) return
    const controller = new AbortController()
    uploadAbortRef.current = controller
    setUploading(true)
    setErrorMsg(null)
    setNotice(null)
    setUploadProgress('0%')
    const normalizedPrefix = normalizeRelPath(targetPrefix)
    let okCount = 0
    let directCount = 0
    let cancelled = false
    const failures: Array<{ name: string; reason: string }> = []
    try {
      for (let i = 0; i < files.length; i += 1) {
        if (controller.signal.aborted) { cancelled = true; break }
        const file = files[i]
        if (file === undefined) continue
        const relPath = normalizedPrefix !== '' ? `${normalizedPrefix}/${file.name}` : file.name
        const maintained = canMaintainKnowledgePath(activeSpace, relPath, activeKnownFilePaths)
        const filePrefixLabel = files.length > 1 ? `${i + 1}/${files.length} · ` : ''
        const res = await uploadSingleBrowserFile({
          remote, spaceId: activeSpace.id, relPath, file, maxFileBytes: snap.maxFileBytes, filePrefixLabel, t,
          onActiveUploadId: (id) => { activeUploadIdRef.current = id },
          onProgress: setUploadProgress,
          isAborted: () => controller.signal.aborted,
          signal: controller.signal,
        })
        if (!res.ok) {
          if (res.aborted === true) { cancelled = true; break }
          failures.push({ name: file.name, reason: res.reason })
          continue
        }
        okCount += 1
        if (maintained) directCount += 1
      }
      if (cancelled) {
        setNotice(okCount > 0 ? formatText(t, 'browse.uploadCancelledPartial', { ok: String(okCount) }) : t('browse.uploadCancelled'))
      } else if (files.length === 1 && okCount === 1) {
        const only = files[0]
        const relPath = normalizedPrefix !== '' ? `${normalizedPrefix}/${only?.name ?? ''}` : (only?.name ?? '')
        setNotice(formatText(t, directCount === 1 ? 'browse.uploaded' : 'browse.submitted', { name: relPath }))
      } else if (files.length === 1 && failures.length === 1) {
        const onlyFail = failures[0]
        if (onlyFail !== undefined) {
          setErrorMsg(formatText(t, 'browse.uploadSingleFail', { name: onlyFail.name, reason: onlyFail.reason }))
        }
      } else if (failures.length > 0) {
        const detail = failures.slice(0, 3).map(f => `${f.name}: ${f.reason}`).join('; ')
        setErrorMsg(formatText(t, 'browse.batchPartial', { ok: String(okCount), fail: String(failures.length), detail }))
      } else if (okCount > 0) {
        setNotice(formatText(t, directCount === okCount ? 'browse.uploadedBatch' : 'browse.submittedBatch', { ok: String(okCount) }))
      }
      if (directCount > 0) {
        const synced = await remote.syncNow()
        if (!synced.ok) setErrorMsg(remoteErrorMessage(synced.error, t('browse.syncFail'), t))
      }
    } finally {
      uploadAbortRef.current = null
      setUploading(false)
      setUploadProgress('')
      if (fileInputRef.current !== null) fileInputRef.current.value = ''
    }
  }

  const handleSyncNow = async () => {
    setErrorMsg(null)
    const remote = ctx.remote.knowledge
    if (remote === undefined) return
    try {
      const res = await remote.syncNow()
      if (!res.ok) setErrorMsg(remoteErrorMessage(res.error, t('browse.syncFail'), t))
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.syncFail'), t))
    }
  }

  const handleSubscription = async (spaceId: string, nextSubscribed: boolean) => {
    setErrorMsg(null)
    const remote = ctx.remote.knowledge
    if (remote === undefined) return
    try {
      const res = await remote.setSubscription(spaceId, nextSubscribed)
      if (!res.ok) setErrorMsg(remoteErrorMessage(res.error, t('browse.syncFail'), t))
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.syncFail'), t))
    }
  }

  const handleDeleteDocument = async (entry: KnowledgeEntryItem) => {
    const remote = ctx.remote.knowledge
    if (remote === undefined || activeSpace === undefined || entry.id === undefined) return
    const frozen = pendingDelete !== null && pendingDelete.docId === entry.id ? pendingDelete : undefined
    const expectedVersion = frozen?.expectedVersion ?? entry.version
    const expectedRevision = frozen?.expectedRevision ?? entry.docRevision
    const expected = expectedVersion !== undefined || expectedRevision !== undefined
      ? {
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        }
      : undefined
    setErrorMsg(null)
    setPendingDelete(null)
    try {
      const res = await remote.deleteDocument(activeSpace.id, entry.id, expected)
      if (!res.ok) {
        setErrorMsg(remoteErrorMessage(res.error, t('browse.deleteFail'), t))
        if (res.error.code === 'kb_version_conflict' || res.error.message?.trim() === 'kb_version_conflict') {
          await remote.syncNow()
        }
        return
      }
      const synced = await remote.syncNow()
      if (!synced.ok) setErrorMsg(remoteErrorMessage(synced.error, t('browse.syncFail'), t))
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.deleteFail'), t))
    }
  }

  const handleReview = async (submissionId: string, decision: 'approve' | 'reject') => {
    const remote = ctx.remote.knowledge
    if (remote === undefined) return
    setErrorMsg(null)
    const noteText = (reviewNotes[submissionId] ?? '').trim()
    try {
      const res = await remote.reviewSubmission(submissionId, decision, noteText !== '' ? noteText : undefined)
      if (!res.ok) {
        setErrorMsg(remoteErrorMessage(res.error, t('browse.saveFail'), t))
        return
      }
      if (previewingSubId === submissionId) {
        setPreviewingSubId(null)
        setSubPreview(null)
      }
      setReviewNotes((prev) => {
        const next: Record<string, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (k !== submissionId) next[k] = v
        }
        return next
      })
      if (decision === 'approve') {
        const synced = await remote.syncNow()
        if (!synced.ok) setErrorMsg(remoteErrorMessage(synced.error, t('browse.syncFail'), t))
      }
      await loadReviews('pending')
    } catch (error) {
      setErrorMsg(formatUnknownError(error, t('browse.saveFail'), t))
    }
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (search !== '') setSearch('')
      else setSearchOpen(false)
    }
  }

  const selectSpace = (spaceId: string) => {
    reviewsSeqRef.current += 1
    previewSubSeqRef.current += 1
    openSeqRef.current += 1
    sharersSeqRef.current += 1
    sharerBackdropPointerDownRef.current = false
    if (spaceId !== selectedSpaceId) {
      setExpandedDirs(new Set())
      setEntriesByNode({})
    }
    setSelectedSpaceId(spaceId)
    setSearch('')
    setSearchResults([])
    setFallbackEntry(null)
    setPendingDelete(null)
    setShowReviews(false)
    setCreatingFolder(false)
    setPreviewingSubId(null)
    setSubPreview(null)
    setSubPreviewLoading(false)
    setFolderPerms([])
    setSharersDialog(null)
    setSharersSaving(false)
  }

  const openSharersDialog = async (pathPrefix: string) => {
    const remote = ctx.remote.knowledge
    if (
      activeSpace === undefined
      || typeof remote?.listSpaceMembers !== 'function'
      || typeof remote?.listFolderPermissions !== 'function'
    ) {
      return
    }
    const spaceId = activeSpace.id
    const seq = ++sharersSeqRef.current
    sharerBackdropPointerDownRef.current = false
    setErrorMsg(null)
    setSharersDialog({
      spaceId,
      pathPrefix,
      members: [],
      selectedIds: new Set<string>(),
      query: '',
      loading: true,
      error: null,
    })
    try {
      const [membersRes, permsRes] = await Promise.all([
        remote.listSpaceMembers(spaceId),
        remote.listFolderPermissions(spaceId),
      ])
      if (!mountedRef.current || seq !== sharersSeqRef.current || activeSpaceIdRef.current !== spaceId) return
      if (!membersRes.ok || !permsRes.ok) {
        setSharersDialog(null)
        const err = !membersRes.ok ? membersRes.error : (!permsRes.ok ? permsRes.error : {})
        setErrorMsg(remoteErrorMessage(err, t('panel.sharersLoadFail'), t))
        return
      }
      setFolderPerms(permsRes.value)
      const normPrefix = normalizePrefixKey(pathPrefix)
      const selectableMemberIds = new Set(
        membersRes.value
          .filter(member => member.spacePermission === 'read')
          .map(member => member.id),
      )
      const selectedIds = new Set<string>()
      for (const perm of permsRes.value) {
        if (
          perm.targetType === 'user'
          && perm.permission === 'maintain'
          && normalizePrefixKey(perm.pathPrefix) === normPrefix
          && selectableMemberIds.has(perm.targetId)
        ) {
          selectedIds.add(perm.targetId)
        }
      }
      setSharersDialog({
        spaceId,
        pathPrefix,
        members: membersRes.value,
        selectedIds,
        query: '',
        loading: false,
        error: null,
      })
    } catch (error) {
      if (!mountedRef.current || seq !== sharersSeqRef.current || activeSpaceIdRef.current !== spaceId) return
      setSharersDialog(null)
      setErrorMsg(formatUnknownError(error, t('panel.sharersLoadFail'), t))
    }
  }

  const handleSaveSharers = async () => {
    const remote = ctx.remote.knowledge
    if (
      sharersDialog === null
      || sharersDialog.loading
      || typeof remote?.setFolderSharers !== 'function'
      || sharersSavingRef.current
    ) {
      return
    }
    const spaceId = sharersDialog.spaceId
    const targetPrefix = sharersDialog.pathPrefix
    const userIds = [...sharersDialog.selectedIds]
    const seq = sharersSeqRef.current
    setSharersSaving(true)
    setSharersDialog(prev => (prev !== null ? { ...prev, error: null } : null))
    try {
      const res = await remote.setFolderSharers(spaceId, targetPrefix, userIds)
      if (!mountedRef.current || seq !== sharersSeqRef.current) return
      if (!res.ok) {
        const msg = remoteErrorMessage(res.error, t('browse.saveFail'), t)
        setSharersDialog(prev => (prev !== null ? { ...prev, error: msg } : null))
        return
      }
      setSharersDialog(null)
      setNotice(t('panel.sharersSaved'))
      if (typeof remote.listFolderPermissions === 'function') {
        const refreshed = await remote.listFolderPermissions(spaceId)
        if (mountedRef.current && activeSpaceIdRef.current === spaceId && refreshed.ok) {
          setFolderPerms(refreshed.value)
        }
      }
    } catch (error) {
      if (!mountedRef.current || seq !== sharersSeqRef.current) return
      const msg = formatUnknownError(error, t('browse.saveFail'), t)
      setSharersDialog(prev => (prev !== null ? { ...prev, error: msg } : null))
    } finally {
      if (mountedRef.current) setSharersSaving(false)
    }
  }

  const defaultUploadPrefix = activeSpaceSynced && knownFilesReadyForUpload
    ? defaultKnowledgeUploadPrefix(activeSpace, activeKnownFilePaths)
    : null
  const canCreateFolder = activeSpace !== undefined
    && activeSpaceSynced
    && defaultUploadPrefix !== null
    && canMaintainKnowledgePath(
      activeSpace,
      defaultUploadPrefix === '' ? '.folder-probe' : `${defaultUploadPrefix}/.folder-probe`,
      activeKnownFilePaths,
    )
  const canOpenSubmissions = activeSpace !== undefined
    && (activeSpace.permission === 'maintain' || activeSpace.allowContributions === true)
  const toolbarUploadLabel = activeSpace !== undefined && defaultUploadPrefix !== null
    ? (canMaintainKnowledgePath(activeSpace, defaultUploadPrefix === '' ? '.upload-probe' : `${defaultUploadPrefix}/.upload-probe`, activeKnownFilePaths)
      ? t('browse.upload')
      : t('browse.submitUpload'))
    : ''
  const hasSyncedSpaces = useMemo(
    () => snap.spaces.some(space => space.syncPolicy === 'auto' || space.subscribed),
    [snap.spaces],
  )
  const spaceCheckState = activeSpace !== undefined
    ? getNodeCheckState({ spaceId: activeSpace.id, slug: activeSpace.slug, relPath: '', kind: 'space' }, effectiveMap)
    : 'unchecked'

  const renderContent = () => renderKnowledgePanelContent({
    activeKnownFilePaths,
    activeSessionId,
    activeSpace,
    activeSpaceSynced,
    canCreateSpace,
    createMaxSpaces,
    createQuotaReached,
    createUsedSpaces,
    ctx,
    dropTargetPrefix,
    effectiveMap,
    entriesByNode,
    expandedDirs,
    handleDeleteDocument,
    handleOpenSubmission,
    handlePreviewSubmission,
    handleReview,
    handleSubscription,
    handleToggleAttach,
    handleWithdrawSubmission,
    loadingDirs,
    loadReviews,
    openPreview,
    openSharersDialog,
    panelDragDepthRef,
    pendingDelete,
    previewingSubId,
    reviewNotes,
    reviewScope,
    search,
    searching,
    searchResults,
    setDropTargetPrefix,
    setPanelDragActive,
    setPendingDelete,
    setReviewNotes,
    setReviewScope,
    setSpaceModal,
    sharersCountByFolder,
    showReviews,
    snap,
    submissions,
    subPreview,
    subPreviewLoading,
    t,
    toggleDirExpand,
    triggerUpload,
    uploadBrowserFiles,
    uploading,
  })
  return renderKnowledgePanelMainView({
    activeIsManager,
    activeSessionId,
    activeSpace,
    activeSpaceSynced,
    canCreateFolder,
    canCreateSpace,
    canOpenSubmissions,
    closeSharersDialog,
    copyEntryPath,
    createMaxSpaces,
    createQuotaReached,
    createUsedSpaces,
    creatingFolder,
    ctx,
    defaultUploadPrefix,
    errorMsg,
    fallbackEntry,
    fileInputRef,
    folderBusy,
    handleCloseSpaceModal,
    handleCreateFolder,
    handleOpenArchiveModal,
    handleSaveSharers,
    handleSpaceArchived,
    handleSpaceCreated,
    handleSpaceMembersSaved,
    handleSpaceUpdated,
    handleSubscription,
    handleSyncNow,
    handleToggleAttach,
    hasSyncedSpaces,
    loadReviews,
    newFolderPath,
    notice,
    onSearchKeyDown,
    openExternal,
    panelDragActive,
    panelDragDepthRef,
    renderContent,
    reviewScope,
    search,
    searchInputRef,
    searchOpen,
    selectSpace,
    setCreatingFolder,
    setDropTargetPrefix,
    setErrorMsg,
    setNewFolderPath,
    setNotice,
    setPanelDragActive,
    setReviewScope,
    setSearch,
    setSearchOpen,
    setSharersDialog,
    setShowReviews,
    setSpaceModal,
    sharerBackdropPointerDownRef,
    sharerModalRef,
    sharersDialog,
    sharersSaving,
    showReviews,
    snap,
    spaceCheckState,
    spaceModal,
    store,
    t,
    toolbarUploadLabel,
    triggerUpload,
    cancelUpload,
    uploadBrowserFiles,
    uploading,
    uploadProgress,
    uploadTargetPrefixRef,
  })
}

