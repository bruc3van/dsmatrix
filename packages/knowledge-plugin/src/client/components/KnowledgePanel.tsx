import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  canMaintainKnowledgePath,
  canUploadToKnowledgePrefix,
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
import { depthStyle, formatRemoteError, formatSize, formatText, parentDirOf } from '../format.ts'
import {
  BookIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  EyeIcon,
  FileIcon,
  FolderIcon,
  FolderPlusIcon,
  InboxIcon,
  PinIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SettingsIcon,
  SlidersIcon,
  TrashIcon,
  UploadIcon,
  UsersIcon,
} from '../icons.tsx'
import {
  getNodeCheckState,
  nodeStorageKey,
  normalizeRelPath,
  toAttachmentMap,
} from '../selection.ts'
import {
  resolveSessionWorkspace,
  safeGetClientService,
  toggleQuickAttachment,
  type KnowledgeClientStore,
} from '../store.ts'
import type { DesktopFilesClient, KnowledgeClientContext, TranslateFn } from '../types.ts'
import { SpaceManageModals, type SpaceManageModalState } from './SpaceManageModals.tsx'
import { Tooltip } from './Tooltip.tsx'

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

const CHUNK_BYTES = 256 * 1024
const BASE64_SLICE = 8192
const SEARCH_DEBOUNCE_MS = 150
const NOOP_UNSUB = () => {}
const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function remoteErrorMessage(error: { code?: string; message?: string }, fallback: string, t: TranslateFn): string {
  return formatRemoteError(error, fallback, t)
}

function uint8ToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += BASE64_SLICE) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + BASE64_SLICE))
    parts.push(String.fromCharCode.apply(null, Array.from(slice)))
  }
  return btoa(parts.join(''))
}

function normalizePrefixKey(input: string): string {
  return normalizeRelPath(input).replace(/^\/+|\/+$/g, '').toLowerCase()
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
  const [fallbackEntry, setFallbackEntry] = useState<KnowledgeEntryItem | null>(null)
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
  const uploadTargetPrefixRef = useRef<string>('')
  const searchSeqRef = useRef(0)
  const panelDragDepthRef = useRef(0)
  const reviewsSeqRef = useRef(0)
  const previewSubSeqRef = useRef(0)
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.syncFail'))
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
        setErrorMsg(error instanceof Error ? error.message : t('browse.syncFail'))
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
      sharersSeqRef.current += 1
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.syncFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.openFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.openFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.saveFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.saveFail'))
    } finally {
      setFolderBusy(false)
    }
  }

  const openExternal = async (entry: KnowledgeEntryItem) => {
    const desktopFiles = safeGetClientService<DesktopFilesClient>(ctx, 'remote:desktopFiles')
      ?? safeGetClientService<DesktopFilesClient>(ctx, 'remote.desktopFiles')
    if (desktopFiles === undefined) {
      setErrorMsg(t('browse.openFail'))
      return
    }
    try {
      const res = await desktopFiles.open({ path: entry.absPath })
      if (!res.ok) setErrorMsg(remoteErrorMessage(res.error, t('browse.openFail'), t))
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : t('browse.openFail'))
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

  const openPreview = async (entry: KnowledgeEntryItem) => {
    if (entry.kind === 'directory') {
      toggleDirExpand(entry.spaceId, entry.relPath)
      return
    }
    setErrorMsg(null)
    if (entry.synced === false) {
      setNotice(t('browse.unsyncedHint'))
      return
    }
    if (entry.sizeBytes > KNOWLEDGE_PREVIEW_LIMIT_BYTES) {
      setFallbackEntry(entry)
      setNotice(t('browse.largeHint'))
      return
    }
    if (activeSessionId !== undefined) {
      const address = sessionFileAddress(activeSessionId, entry.absPath)
      if (tabInfo?.tab?.actions?.openResource !== undefined) {
        tabInfo.tab.actions.openResource(address)
        setFallbackEntry(null)
        return
      }
      const sidebarRightSvc = safeGetClientService<KnowledgeClientContext['sidebarRight']>(ctx, 'sidebarRight')
      if (sidebarRightSvc !== undefined) {
        sidebarRightSvc.openResource(address)
        setFallbackEntry(null)
        return
      }
    }
    setFallbackEntry(entry)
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

  const uploadBrowserFiles = async (files: File[], targetPrefix: string) => {
    const remote = ctx.remote.knowledge
    if (remote === undefined || activeSpace === undefined || uploading || files.length === 0) return
    setUploading(true)
    setErrorMsg(null)
    setNotice(null)
    setUploadProgress('0%')
    const normalizedPrefix = normalizeRelPath(targetPrefix)
    let okCount = 0
    let directCount = 0
    const failures: string[] = []
    let uploadId: string | null = null
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i]
        if (file === undefined) continue
        const relPath = normalizedPrefix !== '' ? `${normalizedPrefix}/${file.name}` : file.name
        const maintained = canMaintainKnowledgePath(activeSpace, relPath, activeKnownFilePaths)
        const filePrefixLabel = files.length > 1 ? `${i + 1}/${files.length} · ` : ''
        try {
          const started = await remote.beginUpload(activeSpace.id, relPath, file.name, undefined, file.size)
          if (!started.ok) {
            failures.push(`${file.name}: ${remoteErrorMessage(started.error, t('browse.saveFail'), t)}`)
            continue
          }
          uploadId = started.value.uploadId
          activeUploadIdRef.current = uploadId
          let chunkFailed = false
          for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
            const end = Math.min(file.size, offset + CHUNK_BYTES)
            const slice = file.slice(offset, end)
            const chunk = new Uint8Array(await slice.arrayBuffer())
            const appended = await remote.appendUploadChunk(uploadId, uint8ToBase64(chunk))
            if (!appended.ok) {
              await remote.abortUpload(uploadId)
              uploadId = null
              activeUploadIdRef.current = null
              failures.push(`${file.name}: ${remoteErrorMessage(appended.error, t('browse.saveFail'), t)}`)
              chunkFailed = true
              break
            }
            setUploadProgress(`${filePrefixLabel}${Math.round((end / Math.max(1, file.size)) * 100)}%`)
          }
          if (chunkFailed) continue
          if (uploadId === null) continue
          const finished = await remote.finishUpload(uploadId)
          uploadId = null
          activeUploadIdRef.current = null
          if (!finished.ok) {
            failures.push(`${file.name}: ${remoteErrorMessage(finished.error, t('browse.saveFail'), t)}`)
            continue
          }
          okCount += 1
          if (maintained) directCount += 1
        } catch (error) {
          if (uploadId !== null) {
            await remote.abortUpload(uploadId)
            uploadId = null
            activeUploadIdRef.current = null
          }
          failures.push(`${file.name}: ${error instanceof Error ? error.message : t('browse.saveFail')}`)
        }
      }
      if (files.length === 1 && okCount === 1) {
        const only = files[0]
        const relPath = normalizedPrefix !== '' ? `${normalizedPrefix}/${only?.name ?? ''}` : (only?.name ?? '')
        setNotice(formatText(t, directCount === 1 ? 'browse.uploaded' : 'browse.submitted', { name: relPath }))
      } else if (failures.length > 0) {
        setErrorMsg(formatText(t, 'browse.batchPartial', { ok: String(okCount), fail: String(failures.length), detail: failures.slice(0, 3).join('; ') }))
      } else if (okCount > 0) {
        setNotice(formatText(t, directCount === okCount ? 'browse.uploadedBatch' : 'browse.submittedBatch', { ok: String(okCount) }))
      }
      if (directCount > 0) {
        const synced = await remote.syncNow()
        if (!synced.ok) setErrorMsg(remoteErrorMessage(synced.error, t('browse.syncFail'), t))
      }
    } finally {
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.syncFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.syncFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.deleteFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('browse.saveFail'))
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
      setErrorMsg(error instanceof Error ? error.message : t('panel.sharersLoadFail'))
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
      const msg = error instanceof Error ? error.message : t('browse.saveFail')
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

  const renderTreeEntries = (space: KnowledgeSpaceState, prefix: string, depth: number) => {
    const key = nodeStorageKey(space.id, prefix)
    const entries = entriesByNode[key]
    if (loadingDirs.has(key) && entries === undefined) {
      return (
        <div className="dsh_kb_skelList">
          <div className="dsh_kb_skelRow" style={depthStyle(depth)}>
            <span className="dsh_kb_skelBar is-icon" />
            <span className="dsh_kb_skelBar is-short" />
          </div>
          <div className="dsh_kb_skelRow" style={depthStyle(depth)}>
            <span className="dsh_kb_skelBar is-icon" />
            <span className="dsh_kb_skelBar is-mid" />
          </div>
        </div>
      )
    }
    if (entries === undefined) return null
    if (entries.length === 0) {
      return (
        <div className="dsh_kb_treeEmpty" style={depthStyle(depth)}>
          {depth === 0 ? t('browse.empty') : t('attach.folderEmpty')}
        </div>
      )
    }

    return entries.map((entry) => {
      const ref: KnowledgeAttachmentRef = {
        spaceId: space.id,
        slug: space.slug,
        relPath: entry.relPath,
        kind: entry.kind,
      }
      const rowKey = `${entry.kind}:${space.id}:${entry.relPath}`
      const dirKey = nodeStorageKey(space.id, entry.relPath)
      const isExpanded = expandedDirs.has(dirKey)
      const checkState = getNodeCheckState(ref, effectiveMap)
      const isAttached = checkState === 'checked'
      const isMixed = checkState === 'indeterminate'
      const canUploadDir = entry.kind === 'directory' && activeSpaceSynced && canUploadToKnowledgePrefix(space, entry.relPath, activeKnownFilePaths)
      const canDelete = entry.kind === 'file' && entry.id !== undefined && canMaintainKnowledgePath(space, entry.relPath, activeKnownFilePaths)
      const confirmingDelete = pendingDelete?.rowKey === rowKey

      if (entry.kind === 'directory') {
        const canManageSharers = space.isManager === true && typeof ctx.remote.knowledge?.setFolderSharers === 'function'
        const sharerCount = canManageSharers ? (sharersCountByFolder.get(normalizePrefixKey(entry.relPath)) ?? 0) : 0
        const sharerTooltip = sharerCount > 0
          ? formatText(t, 'panel.sharersCount', { count: sharerCount })
          : t('panel.sharers')
        return (
          <div key={rowKey}>
            <div
              className={`dsh_kb_panelRow ${isAttached ? 'is-attached' : isMixed ? 'is-mixed' : ''} ${dropTargetPrefix === entry.relPath ? 'is-dropTarget' : ''}`}
              style={depthStyle(depth)}
              data-kb-panel-node={`dir:${space.id}:${entry.relPath}`}
              onDragOver={canUploadDir ? (e) => {
                e.preventDefault()
                e.stopPropagation()
                setDropTargetPrefix(entry.relPath)
              } : undefined}
              onDragLeave={canUploadDir ? (e) => {
                const container = e.currentTarget as unknown as { contains?(node: unknown): boolean }
                if (e.relatedTarget == null || container.contains?.(e.relatedTarget) !== true) {
                  setDropTargetPrefix(prev => (prev === entry.relPath ? null : prev))
                }
              } : undefined}
              onDrop={canUploadDir ? (e) => {
                e.preventDefault()
                e.stopPropagation()
                panelDragDepthRef.current = 0
                setPanelDragActive(false)
                setDropTargetPrefix(null)
                const dropped = Array.from((e.dataTransfer as unknown as { files?: FileList | null })?.files ?? [])
                if (dropped.length > 0) void uploadBrowserFiles(dropped, entry.relPath)
              } : undefined}
            >
              <button
                type="button"
                className="dsh_kb_panelRowMain"
                aria-expanded={isExpanded}
                onClick={() => toggleDirExpand(space.id, entry.relPath)}
              >
                <span className={`dsh_kb_treeChevron ${isExpanded ? 'is-expanded' : ''}`}>
                  <ChevronRightIcon size={14} />
                </span>
                <span className="dsh_kb_treeIcon">
                  <FolderIcon size={16} open={isExpanded} />
                </span>
                <Tooltip label={entry.relPath} side="top" className="is-flex">
                  <span className="dsh_kb_treeName">{entry.name}</span>
                </Tooltip>
              </button>
              {sharerCount > 0 && (
                <span className="dsh_kb_panelRowMeta">
                  <span className="dsh_kb_sharerCount" aria-hidden="true">{sharerCount}</span>
                </span>
              )}
              {(canManageSharers || canUploadDir || activeSessionId !== undefined) && (
                <div className={`dsh_kb_panelRowActions ${sharerCount > 0 || isAttached ? 'has-active' : ''}`}>
                  {canManageSharers && (
                    <Tooltip label={sharerTooltip} side="top">
                      <button
                        type="button"
                        className={`dsh_kb_rowActBtn ${sharerCount > 0 ? 'is-active' : ''}`}
                        aria-label={`${sharerTooltip}: ${entry.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          void openSharersDialog(entry.relPath)
                        }}
                      >
                        <UsersIcon size={13} />
                      </button>
                    </Tooltip>
                  )}
                  {canUploadDir && (
                    <Tooltip label={t('panel.uploadToFolder')} side="top">
                      <button
                        type="button"
                        className="dsh_kb_rowActBtn"
                        aria-label={`${t('panel.uploadToFolder')}: ${entry.name}`}
                        disabled={uploading}
                        onClick={(e) => {
                          e.stopPropagation()
                          triggerUpload(entry.relPath)
                        }}
                      >
                        <UploadIcon size={13} />
                      </button>
                    </Tooltip>
                  )}
                  {activeSessionId !== undefined && (
                    <Tooltip label={isAttached ? t('panel.detachRow') : t('panel.attachRow')} side="top">
                      <button
                        type="button"
                        className={`dsh_kb_rowActBtn ${isAttached ? 'is-active' : ''}`}
                        aria-label={`${isAttached ? t('panel.detachRow') : t('panel.attachRow')}: ${entry.name}`}
                        aria-pressed={isAttached}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleToggleAttach(ref, space)
                        }}
                      >
                        <PinIcon size={13} />
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
            {isExpanded && renderTreeEntries(space, entry.relPath, depth + 1)}
          </div>
        )
      }

      return (
        <div
          key={rowKey}
          className={`dsh_kb_panelRow is-file ${isAttached ? 'is-attached' : ''}`}
          style={depthStyle(depth)}
          data-kb-panel-node={`file:${space.id}:${entry.relPath}`}
        >
          <Tooltip label={entry.relPath} side="top" className="is-flex">
            <button
              type="button"
              className="dsh_kb_panelRowMain"
              onClick={() => void openPreview(entry)}
            >
              <span className="dsh_kb_panelFileSpacer" aria-hidden="true" />
              <span className="dsh_kb_treeIcon">
                <FileIcon size={16} />
              </span>
              <span className="dsh_kb_treeName">{entry.name}</span>
            </button>
          </Tooltip>
          {confirmingDelete ? (
            <div className="dsh_kb_inlineConfirm">
              <button
                type="button"
                className="dsh_kb_confirmBtn is-danger"
                onClick={(e) => {
                  e.stopPropagation()
                  void handleDeleteDocument(entry)
                }}
              >
                {t('panel.confirmDelete')}
              </button>
              <button
                type="button"
                className="dsh_kb_confirmBtn"
                onClick={(e) => {
                  e.stopPropagation()
                  setPendingDelete(null)
                }}
              >
                {t('attach.cancel')}
              </button>
            </div>
          ) : (
            <>
              <span className="dsh_kb_panelRowMeta">
                {isAttached && (
                  <Tooltip label={t('panel.attached')} side="top">
                    <span className="dsh_kb_attachDot" />
                  </Tooltip>
                )}
                {entry.sizeBytes > 0 ? formatSize(entry.sizeBytes) : ''}
              </span>
              <div className={`dsh_kb_panelRowActions ${isAttached ? 'has-active' : ''}`}>
                {activeSessionId !== undefined && (
                  <Tooltip label={isAttached ? t('panel.detachRow') : t('panel.attachRow')} side="top">
                    <button
                      type="button"
                      className={`dsh_kb_rowActBtn ${isAttached ? 'is-active' : ''}`}
                      aria-label={`${isAttached ? t('panel.detachRow') : t('panel.attachRow')}: ${entry.name}`}
                      aria-pressed={isAttached}
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleToggleAttach(ref, space)
                      }}
                    >
                      <PinIcon size={13} />
                    </button>
                  </Tooltip>
                )}
                {canDelete && (
                  <Tooltip label={t('browse.delete')} side="top">
                    <button
                      type="button"
                      className="dsh_kb_rowActBtn is-danger"
                      aria-label={`${t('browse.delete')}: ${entry.name}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (entry.id !== undefined) {
                          setPendingDelete({
                            rowKey,
                            docId: entry.id,
                            ...(entry.version !== undefined ? { expectedVersion: entry.version } : {}),
                            ...(entry.docRevision !== undefined ? { expectedRevision: entry.docRevision } : {}),
                          })
                        }
                      }}
                    >
                      <TrashIcon size={13} />
                    </button>
                  </Tooltip>
                )}
              </div>
            </>
          )}
        </div>
      )
    })
  }

  const renderContent = () => {
    if (snap.spaces.length === 0) {
      return (
        <div className="dsh_kb_emptyState">
          <span>{t('space.empty')}</span>
          {canCreateSpace && (
            <div className="dsh_kb_emptyActions">
              <button
                type="button"
                className="dsh_kb_btn is-primary"
                disabled={createQuotaReached}
                onClick={() => setSpaceModal({ kind: 'create' })}
              >
                <PlusIcon size={13} />
                <span>{t('space.createBtn')}</span>
              </button>
              {createQuotaReached && (
                <span className="dsh_kb_fieldHint">
                  {formatText(t, 'space.quotaReached', { used: createUsedSpaces, max: createMaxSpaces })}
                </span>
              )}
            </div>
          )}
        </div>
      )
    }
    if (activeSpace === undefined) return null

    if (showReviews) {
      const effectiveScope: 'pending' | 'mine' = activeSpace.permission === 'maintain' ? reviewScope : 'mine'
      const statusLabel = (st: KnowledgeSubmissionView['status']) => (
        st === 'approved'
          ? t('panel.submissionStatusApproved')
          : st === 'rejected'
            ? t('panel.submissionStatusRejected')
            : t('panel.submissionStatusPending')
      )
      return (
        <>
          {activeSpace.permission === 'maintain' && (
            <div className="dsh_kb_reviewTabs" role="tablist">
              <button
                type="button"
                role="tab"
                className={`dsh_kb_spacePill ${effectiveScope === 'pending' ? 'is-active' : ''}`}
                aria-selected={effectiveScope === 'pending'}
                onClick={() => {
                  setReviewScope('pending')
                  void loadReviews('pending')
                }}
              >
                {t('panel.reviewsPending')}
              </button>
              <button
                type="button"
                role="tab"
                className={`dsh_kb_spacePill ${effectiveScope === 'mine' ? 'is-active' : ''}`}
                aria-selected={effectiveScope === 'mine'}
                onClick={() => {
                  setReviewScope('mine')
                  void loadReviews('mine')
                }}
              >
                {t('panel.reviewsMine')}
              </button>
            </div>
          )}
          {submissions.length === 0 ? (
            <div className="dsh_kb_emptyState">
              {effectiveScope === 'pending' ? t('panel.submissionsEmpty') : t('panel.mySubmissionsEmpty')}
            </div>
          ) : (
            <div className="dsh_kb_subList">
              {submissions.map((sub) => {
                const isPreviewing = previewingSubId === sub.id
                const noteValue = reviewNotes[sub.id] ?? ''
                return (
                  <div key={sub.id} className="dsh_kb_subCard">
                    <div className="dsh_kb_subHead">
                      <Tooltip label={sub.title} side="top" className="is-flex">
                        <span className="dsh_kb_subTitle">{sub.title}</span>
                      </Tooltip>
                      <span className={`dsh_kb_badge ${sub.status === 'approved' ? 'is-ok' : sub.status === 'rejected' ? 'is-err' : ''}`}>
                        {statusLabel(sub.status)}
                      </span>
                    </div>
                    <Tooltip label={sub.relPath} side="top" className="is-block">
                      <div className="dsh_kb_muted dsh_kb_mono">{sub.relPath}</div>
                    </Tooltip>
                    <div className="dsh_kb_muted">
                      {[sub.userName, sub.sizeBytes > 0 ? formatSize(sub.sizeBytes) : ''].filter(Boolean).join(' · ')}
                    </div>
                    {sub.note !== undefined && sub.note !== '' && (
                      <div className="dsh_kb_muted">{sub.note}</div>
                    )}
                    {sub.reviewNote !== undefined && sub.reviewNote !== '' && (
                      <div className="dsh_kb_muted">{sub.reviewNote}</div>
                    )}
                    <div className="dsh_kb_subActions">
                      <button
                        type="button"
                        className="dsh_kb_btn"
                        onClick={() => void handlePreviewSubmission(sub.id)}
                      >
                        <EyeIcon size={13} />
                        <span>{t('panel.previewSubmission')}</span>
                      </button>
                      <button
                        type="button"
                        className="dsh_kb_btn"
                        onClick={() => void handleOpenSubmission(sub.id)}
                      >
                        {isSafeDirectOpenExtension(sub.relPath) ? t('panel.openSubmission') : t('panel.revealSubmission')}
                      </button>
                    </div>
                    {isPreviewing && (
                      <div className="dsh_kb_subPreview">
                        {subPreviewLoading ? (
                          <div className="dsh_kb_muted">{t('panel.submissionPreviewLoading')}</div>
                        ) : subPreview === null ? null : subPreview.kind === 'image' && subPreview.dataUrl !== undefined ? (
                          <img className="dsh_kb_subPreviewImg" src={subPreview.dataUrl} alt={subPreview.fileName} />
                        ) : subPreview.kind === 'pdf' && subPreview.dataUrl !== undefined ? (
                          <object className="dsh_kb_subPreviewPdf" data={subPreview.dataUrl} type="application/pdf">
                            <div className="dsh_kb_muted">{t('panel.submissionUnsupported')}</div>
                          </object>
                        ) : subPreview.kind === 'unsupported' ? (
                          <div className="dsh_kb_muted">{t('panel.submissionUnsupported')}</div>
                        ) : (
                          <pre className="dsh_kb_subPreviewPre">{subPreview.text ?? ''}</pre>
                        )}
                      </div>
                    )}
                    {sub.status === 'pending' && effectiveScope === 'pending' && activeSpace.permission === 'maintain' && (
                      <>
                        <input
                          type="text"
                          className="dsh_kb_reviewInput"
                          value={noteValue}
                          placeholder={t('panel.reviewNotePlaceholder')}
                          aria-label={t('panel.reviewNotePlaceholder')}
                          onChange={(e) => setReviewNotes(prev => ({ ...prev, [sub.id]: e.target.value }))}
                        />
                        <div className="dsh_kb_subActions">
                          <button type="button" className="dsh_kb_btn" onClick={() => void handleReview(sub.id, 'reject')}>
                            {t('browse.reject')}
                          </button>
                          <button type="button" className="dsh_kb_btn is-primary" onClick={() => void handleReview(sub.id, 'approve')}>
                            {t('browse.approve')}
                          </button>
                        </div>
                      </>
                    )}
                    {sub.status === 'pending' && effectiveScope === 'mine' && (
                      <div className="dsh_kb_subActions">
                        <button type="button" className="dsh_kb_btn" onClick={() => void handleWithdrawSubmission(sub.id)}>
                          {t('panel.withdrawSubmission')}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )
    }

    const trimmedSearch = search.trim()
    if (trimmedSearch !== '') {
      if (searching && searchResults.length === 0) {
        return (
          <div className="dsh_kb_skelList" aria-busy="true">
            <div className="dsh_kb_skelRow">
              <span className="dsh_kb_skelBar is-icon" />
              <span className="dsh_kb_skelBar is-long" />
            </div>
            <div className="dsh_kb_skelRow">
              <span className="dsh_kb_skelBar is-icon" />
              <span className="dsh_kb_skelBar is-mid" />
            </div>
          </div>
        )
      }
      if (searchResults.length === 0) {
        return <div className="dsh_kb_emptyState">{t('attach.searchEmpty')}</div>
      }
      return (
        <div className="dsh_kb_treeList">
          {searchResults.map((entry) => {
            const ref: KnowledgeAttachmentRef = {
              spaceId: entry.spaceId,
              slug: entry.slug,
              relPath: entry.relPath,
              kind: 'file',
            }
            const isAttached = getNodeCheckState(ref, effectiveMap) === 'checked'
            const crumb = parentDirOf(entry.relPath)
            const rowKey = `search:${entry.spaceId}:${entry.relPath}`
            const isUnsynced = entry.synced === false
            const canDelete = !isUnsynced && entry.id !== undefined && canMaintainKnowledgePath(activeSpace, entry.relPath, activeKnownFilePaths)
            const canPin = activeSessionId !== undefined && !isUnsynced
            const confirmingDelete = pendingDelete?.rowKey === rowKey
            return (
              <div
                key={rowKey}
                className={`dsh_kb_panelRow is-file ${isAttached ? 'is-attached' : ''}`}
                data-kb-search-node={`${entry.spaceId}:${entry.relPath}`}
              >
                <Tooltip label={entry.relPath} side="top" className="is-flex">
                  <button
                    type="button"
                    className="dsh_kb_panelRowMain"
                    onClick={() => void openPreview(entry)}
                  >
                    <span className="dsh_kb_treeIcon"><FileIcon size={16} /></span>
                    <span className="dsh_kb_searchText">
                      <span className="dsh_kb_treeName">{entry.name}</span>
                      {crumb !== '' && <span className="dsh_kb_treeSub">{crumb}</span>}
                      {entry.snippet !== undefined && entry.snippet !== '' && (
                        <span className="dsh_kb_searchSnippet">{entry.snippet}</span>
                      )}
                    </span>
                    {isUnsynced && (
                      <span className="dsh_kb_unsyncedBadge">{t('status.idle')}</span>
                    )}
                  </button>
                </Tooltip>
                {confirmingDelete ? (
                  <div className="dsh_kb_inlineConfirm">
                    <button
                      type="button"
                      className="dsh_kb_confirmBtn is-danger"
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleDeleteDocument(entry)
                      }}
                    >
                      {t('panel.confirmDelete')}
                    </button>
                    <button
                      type="button"
                      className="dsh_kb_confirmBtn"
                      onClick={(e) => {
                        e.stopPropagation()
                        setPendingDelete(null)
                      }}
                    >
                      {t('attach.cancel')}
                    </button>
                  </div>
                ) : (
                  <>
                    <span className="dsh_kb_panelRowMeta">
                      {isAttached && (
                        <Tooltip label={t('panel.attached')} side="top">
                          <span className="dsh_kb_attachDot" />
                        </Tooltip>
                      )}
                    </span>
                    {(canPin || canDelete) && (
                      <div className={`dsh_kb_panelRowActions ${isAttached ? 'has-active' : ''}`}>
                        {canPin && (
                          <Tooltip label={isAttached ? t('panel.detachRow') : t('panel.attachRow')} side="top">
                            <button
                              type="button"
                              className={`dsh_kb_rowActBtn ${isAttached ? 'is-active' : ''}`}
                              aria-label={`${isAttached ? t('panel.detachRow') : t('panel.attachRow')}: ${entry.name}`}
                              aria-pressed={isAttached}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleToggleAttach(ref, activeSpace)
                              }}
                            >
                              <PinIcon size={13} />
                            </button>
                          </Tooltip>
                        )}
                        {canDelete && (
                          <Tooltip label={t('browse.delete')} side="top">
                            <button
                              type="button"
                              className="dsh_kb_rowActBtn is-danger"
                              aria-label={`${t('browse.delete')}: ${entry.name}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                if (entry.id !== undefined) {
                                  setPendingDelete({
                                    rowKey,
                                    docId: entry.id,
                                    ...(entry.version !== undefined ? { expectedVersion: entry.version } : {}),
                                    ...(entry.docRevision !== undefined ? { expectedRevision: entry.docRevision } : {}),
                                  })
                                }
                              }}
                            >
                              <TrashIcon size={13} />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </div>
      )
    }

    if (!activeSpaceSynced) {
      return (
        <div className="dsh_kb_emptyState">
          <span>{t('panel.notSubscribed')}</span>
          <button type="button" className="dsh_kb_btn" onClick={() => void handleSubscription(activeSpace.id, true)}>
            {t('sync.subscribe')}
          </button>
        </div>
      )
    }

    return (
      <div className="dsh_kb_treeList">
        {renderTreeEntries(activeSpace, '', 0)}
      </div>
    )
  }

  const headerTitle = snap.spaces.length === 1 && activeSpace !== undefined ? activeSpace.name : t('panel.title')
  const statusKind = activeSpace?.status === 'synced'
    ? 'is-ok'
    : activeSpace?.status === 'error' || activeSpace?.status === 'auth_error'
      ? 'is-err'
      : activeSpace?.status === 'syncing'
        ? 'is-warn'
        : ''

  return (
    <div className="dsh_kb_panel">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from((e.target as unknown as { files?: FileList | null }).files ?? [])
          if (files.length > 0) void uploadBrowserFiles(files, uploadTargetPrefixRef.current)
        }}
      />
      <div className="dsh_kb_panelHeader">
        <div className="dsh_kb_panelTitleWrap">
          <span className="dsh_kb_treeIcon"><BookIcon size={16} /></span>
          <Tooltip label={headerTitle} side="bottom" className="is-shrink">
            <span className="dsh_kb_panelTitle">{headerTitle}</span>
          </Tooltip>
          {activeSpace !== undefined && (
            <Tooltip
              label={activeSpace.status === 'error' && activeSpace.lastError !== undefined && activeSpace.lastError !== ''
                ? `${t(`status.${activeSpace.status}`)}: ${activeSpace.lastError}`
                : t(`status.${activeSpace.status}`)}
              side="bottom"
            >
              <span className={`dsh_kb_statusDot ${statusKind}`} />
            </Tooltip>
          )}
        </div>
        <div className="dsh_kb_panelTools">
          {canCreateSpace && (
            <Tooltip
              label={createQuotaReached ? formatText(t, 'space.quotaReached', { used: createUsedSpaces, max: createMaxSpaces }) : t('space.createBtn')}
              side="bottom"
            >
              <button
                type="button"
                className="dsh_kb_iconTool"
                aria-label={t('space.createBtn')}
                aria-disabled={createQuotaReached ? 'true' : undefined}
                onClick={() => { if (!createQuotaReached) setSpaceModal({ kind: 'create' }) }}
              >
                <PlusIcon size={15} />
              </button>
            </Tooltip>
          )}
          {activeSpace !== undefined && (
            <Tooltip label={t('panel.searchToggle')} side="bottom">
              <button
                type="button"
                className={`dsh_kb_iconTool ${searchOpen ? 'is-active' : ''}`}
                aria-label={t('panel.searchToggle')}
                aria-expanded={searchOpen}
                onClick={() => {
                  setShowReviews(false)
                  setSearchOpen((prev) => {
                    if (prev) setSearch('')
                    return !prev
                  })
                }}
              >
                <SearchIcon size={15} />
              </button>
            </Tooltip>
          )}
          {canCreateFolder && (
            <Tooltip label={t('panel.newFolder')} side="bottom">
              <button
                type="button"
                className={`dsh_kb_iconTool ${creatingFolder ? 'is-active' : ''}`}
                aria-label={t('panel.newFolder')}
                aria-expanded={creatingFolder}
                onClick={() => {
                  setShowReviews(false)
                  setCreatingFolder(prev => !prev)
                }}
              >
                <FolderPlusIcon size={15} />
              </button>
            </Tooltip>
          )}
          {defaultUploadPrefix !== null && (
            <Tooltip label={toolbarUploadLabel} side="bottom">
              <button
                type="button"
                className="dsh_kb_iconTool"
                aria-label={toolbarUploadLabel}
                disabled={uploading}
                onClick={() => triggerUpload(defaultUploadPrefix)}
              >
                <UploadIcon size={15} />
              </button>
            </Tooltip>
          )}
          {canOpenSubmissions && (
            <Tooltip label={t('browse.submissions')} side="bottom">
              <button
                type="button"
                className={`dsh_kb_iconTool ${showReviews ? 'is-active' : ''}`}
                aria-label={t('browse.submissions')}
                aria-pressed={showReviews}
                onClick={() => {
                  const next = !showReviews
                  setShowReviews(next)
                  if (next) {
                    const initialScope = activeSpace.permission === 'maintain' ? reviewScope : 'mine'
                    setReviewScope(initialScope)
                    void loadReviews(initialScope)
                  }
                }}
              >
                <InboxIcon size={15} />
              </button>
            </Tooltip>
          )}
          {hasSyncedSpaces && activeSessionId !== undefined && (
            <Tooltip label={t('panel.manageAttach')} side="bottom">
              <button
                type="button"
                className="dsh_kb_iconTool"
                aria-label={t('panel.manageAttach')}
                onClick={(e) => store.openAttachModal(activeSessionId, e.currentTarget as unknown as { focus?: () => void; isConnected?: boolean })}
              >
                <SlidersIcon size={15} />
              </button>
            </Tooltip>
          )}
          <Tooltip label={snap.syncing ? t('sync.syncing') : t('sync.now')} side="bottom">
            <button
              type="button"
              className="dsh_kb_iconTool"
              aria-label={snap.syncing ? t('sync.syncing') : t('sync.now')}
              disabled={snap.syncing}
              onClick={() => void handleSyncNow()}
            >
              <RefreshIcon size={15} className={snap.syncing ? 'dsh_kb_spin' : undefined} />
            </button>
          </Tooltip>
        </div>
      </div>

      {snap.spaces.length > 1 && (
        <div className="dsh_kb_spaceStrip" role="tablist" aria-label={t('panel.title')}>
          {snap.spaces.map((space) => {
            const active = space.id === activeSpace?.id
            return (
              <button
                key={space.id}
                type="button"
                role="tab"
                className={`dsh_kb_spacePill ${active ? 'is-active' : ''}`}
                aria-selected={active}
                onClick={() => selectSpace(space.id)}
              >
                <span className="dsh_kb_spacePillName">{space.name}</span>
                {space.syncPolicy === 'optional' && !space.subscribed && (
                  <Tooltip label={t('status.idle')} side="bottom">
                    <span className="dsh_kb_spacePillDot" />
                  </Tooltip>
                )}
              </button>
            )
          })}
        </div>
      )}

      {activeSpace !== undefined && (
        <div className="dsh_kb_spaceMeta">
          <div className="dsh_kb_spaceMetaBadges">
            <span className="dsh_kb_badge">
              {activeSpace.spaceType === 'project' ? t('panel.spaceTypeProject') : t('panel.spaceTypeDepartment')}
            </span>
            <span className={`dsh_kb_badge ${activeIsManager ? 'is-ok' : ''}`}>
              {activeIsManager
                ? t('perm.manager')
                : activeSpace.permission === 'maintain'
                  ? t('perm.maintain')
                  : t('perm.read')}
            </span>
            <span className="dsh_kb_spaceMetaCount">
              {formatText(t, 'attach.fileCount', { count: activeSpace.fileCount })}
            </span>
          </div>
          <div className="dsh_kb_spaceMetaActions">
            {activeIsManager && activeSpace.spaceType === 'project' && typeof ctx.remote.knowledge?.updateSpaceMembers === 'function' && (
              <Tooltip label={t('space.membersBtn')} side="top">
                <button
                  type="button"
                  className="dsh_kb_iconTool"
                  aria-label={t('space.membersBtn')}
                  onClick={() => setSpaceModal({ kind: 'members', space: activeSpace })}
                >
                  <UsersIcon size={14} />
                </button>
              </Tooltip>
            )}
            {activeIsManager && typeof ctx.remote.knowledge?.updateSpace === 'function' && (
              <Tooltip label={t('space.settingsBtn')} side="top">
                <button
                  type="button"
                  className="dsh_kb_iconTool"
                  aria-label={t('space.settingsBtn')}
                  onClick={() => setSpaceModal({ kind: 'settings', space: activeSpace })}
                >
                  <SettingsIcon size={14} />
                </button>
              </Tooltip>
            )}
            {activeSpaceSynced && activeSessionId !== undefined && (
              <button
                type="button"
                className={`dsh_kb_miniBtn ${spaceCheckState === 'checked' ? 'is-active' : ''}`}
                onClick={() => void handleToggleAttach(
                  { spaceId: activeSpace.id, slug: activeSpace.slug, relPath: '', kind: 'space' },
                  activeSpace,
                )}
              >
                {spaceCheckState === 'checked' ? t('panel.detachSpace') : t('panel.attachSpace')}
              </button>
            )}
            {activeSpace.syncPolicy === 'optional' && (
              <button
                type="button"
                className="dsh_kb_miniBtn"
                onClick={() => void handleSubscription(activeSpace.id, !activeSpace.subscribed)}
              >
                {activeSpace.subscribed ? t('sync.unsubscribe') : t('sync.subscribe')}
              </button>
            )}
          </div>
        </div>
      )}

      {creatingFolder && !showReviews && activeSpaceSynced && (
        <div className="dsh_kb_folderForm">
          <input
            type="text"
            className="dsh_kb_folderInput"
            value={newFolderPath}
            placeholder={t('panel.newFolderPlaceholder')}
            aria-label={t('panel.newFolder')}
            onChange={(e) => setNewFolderPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleCreateFolder()
              else if (e.key === 'Escape') {
                setCreatingFolder(false)
                setNewFolderPath('')
              }
            }}
          />
          <button
            type="button"
            className="dsh_kb_btn is-primary"
            disabled={folderBusy || newFolderPath.trim() === ''}
            onClick={() => void handleCreateFolder()}
          >
            {t('panel.createFolder')}
          </button>
          <button
            type="button"
            className="dsh_kb_btn"
            onClick={() => {
              setCreatingFolder(false)
              setNewFolderPath('')
            }}
          >
            {t('attach.cancel')}
          </button>
        </div>
      )}

      {searchOpen && !showReviews && activeSpace !== undefined && (
        <div className="dsh_kb_panelSearch">
          <div className="dsh_kb_searchWrap">
            <span className="dsh_kb_searchIcon" aria-hidden="true">
              <SearchIcon size={14} />
            </span>
            <input
              ref={searchInputRef}
              type="text"
              className="dsh_kb_searchInput"
              value={search}
              placeholder={t('browse.search')}
              aria-label={t('browse.search')}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={onSearchKeyDown}
            />
            {search !== '' && (
              <button
                type="button"
                className="dsh_kb_searchClear"
                aria-label={t('attach.clearSearch')}
                onClick={() => setSearch('')}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {uploading && (
        <div className="dsh_kb_noticeBar" role="status">
          <span>{t('browse.uploading')} {uploadProgress}</span>
        </div>
      )}
      {snap.authError && (
        <div className="dsh_kb_panelAlert is-err" role="alert">
          <span>{t('sync.authError')}</span>
        </div>
      )}
      {errorMsg && (
        <div className="dsh_kb_panelAlert is-err" role="alert">
          <span className="dsh_kb_inlineErrorText">{errorMsg}</span>
          <button
            type="button"
            className="dsh_kb_alertClose"
            aria-label={t('panel.dismiss')}
            onClick={() => setErrorMsg(null)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}
      {notice && (
        <div className="dsh_kb_noticeBar" role="status">
          <span className="dsh_kb_inlineErrorText">{notice}</span>
          <button
            type="button"
            className="dsh_kb_alertClose"
            aria-label={t('panel.dismiss')}
            onClick={() => setNotice(null)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      )}
      {fallbackEntry && (
        <div className="dsh_kb_fallbackCard">
          <div className="dsh_kb_fallbackTitle">{fallbackEntry.name} ({formatSize(fallbackEntry.sizeBytes)})</div>
          <Tooltip label={fallbackEntry.absPath} side="top" className="is-block">
            <div className="dsh_kb_muted dsh_kb_mono">{fallbackEntry.absPath}</div>
          </Tooltip>
          <div className="dsh_kb_subActions">
            <button type="button" className="dsh_kb_btn" onClick={() => void openExternal(fallbackEntry)}>
              {t('browse.openSystem')}
            </button>
            <button type="button" className="dsh_kb_btn" onClick={() => void copyEntryPath(fallbackEntry)}>
              {t('browse.copyPath')}
            </button>
          </div>
        </div>
      )}

      <div
        className={`dsh_kb_panelBody ${panelDragActive && defaultUploadPrefix !== null ? 'is-dropTarget' : ''}`}
        onDragEnter={defaultUploadPrefix !== null ? (e) => {
          e.preventDefault()
          panelDragDepthRef.current += 1
          setPanelDragActive(true)
        } : undefined}
        onDragOver={defaultUploadPrefix !== null ? (e) => {
          e.preventDefault()
        } : undefined}
        onDragLeave={defaultUploadPrefix !== null ? () => {
          panelDragDepthRef.current = Math.max(0, panelDragDepthRef.current - 1)
          if (panelDragDepthRef.current === 0) {
            setPanelDragActive(false)
            setDropTargetPrefix(null)
          }
        } : undefined}
        onDragEnd={defaultUploadPrefix !== null ? () => {
          panelDragDepthRef.current = 0
          setPanelDragActive(false)
          setDropTargetPrefix(null)
        } : undefined}
        onDrop={defaultUploadPrefix !== null ? (e) => {
          e.preventDefault()
          panelDragDepthRef.current = 0
          setPanelDragActive(false)
          setDropTargetPrefix(null)
          const dropped = Array.from((e.dataTransfer as unknown as { files?: FileList | null })?.files ?? [])
          if (dropped.length > 0) void uploadBrowserFiles(dropped, defaultUploadPrefix)
        } : undefined}
      >
        {renderContent()}
      </div>

      {sharersDialog !== null && (() => {
        const modalNode = (
          <div
            className="dsh_kb_modalBackdrop"
            role="presentation"
            onPointerDown={(e) => {
              sharerBackdropPointerDownRef.current = e.target === e.currentTarget
            }}
            onClick={(e) => {
              if (sharerBackdropPointerDownRef.current && e.target === e.currentTarget) {
                closeSharersDialog()
              }
              sharerBackdropPointerDownRef.current = false
            }}
          >
            <div
              ref={sharerModalRef}
              tabIndex={-1}
              role="dialog"
              aria-modal="true"
              aria-label={t('panel.sharersModalTitle')}
              className="dsh_kb_modalCard"
              onClick={(e) => { e.stopPropagation() }}
            >
              <div className="dsh_kb_modalHeader">
                <div className="dsh_kb_modalTitleWrap">
                  <h3 className="dsh_kb_modalTitle">{t('panel.sharersModalTitle')}</h3>
                  <p className="dsh_kb_modalSubtitle dsh_kb_mono">{sharersDialog.pathPrefix}</p>
                </div>
                <Tooltip label={t('attach.close')} side="bottom">
                  <button
                    type="button"
                    className="dsh_kb_iconClose"
                    aria-label={t('attach.close')}
                    disabled={sharersSaving}
                    onClick={closeSharersDialog}
                  >
                    <CloseIcon size={14} />
                  </button>
                </Tooltip>
              </div>
              <div className="dsh_kb_modalControls">
                <p className="dsh_kb_modalSubtitle">{t('panel.sharersModalDesc')}</p>
                <div className="dsh_kb_searchWrap">
                  <span className="dsh_kb_searchIcon" aria-hidden="true">
                    <SearchIcon size={14} />
                  </span>
                  <input
                    type="text"
                    className="dsh_kb_searchInput"
                    value={sharersDialog.query}
                    placeholder={t('panel.sharersSearchPlaceholder')}
                    aria-label={t('panel.sharersSearchPlaceholder')}
                    data-modal-autofocus="true"
                    onChange={(e) => {
                      const nextQuery = e.target.value
                      setSharersDialog(prev => (prev !== null ? { ...prev, query: nextQuery } : null))
                    }}
                  />
                  {sharersDialog.query !== '' && (
                    <button
                      type="button"
                      className="dsh_kb_searchClear"
                      aria-label={t('attach.clearSearch')}
                      onClick={() => {
                        setSharersDialog(prev => (prev !== null ? { ...prev, query: '' } : null))
                      }}
                    >
                      <CloseIcon size={12} />
                    </button>
                  )}
                </div>
              </div>
              {sharersDialog.error !== null && (
                <div className="dsh_kb_inlineError" role="alert">
                  <span className="dsh_kb_inlineErrorText">{sharersDialog.error}</span>
                </div>
              )}
              <div className="dsh_kb_treeScroll">
                {sharersDialog.loading ? (
                  <div className="dsh_kb_emptyState">{t('panel.sharersLoading')}</div>
                ) : (
                  <div className="dsh_kb_memberList">
                    {(() => {
                      const q = sharersDialog.query.trim().toLowerCase()
                      const visible = sharersDialog.members.filter((member) => {
                        if (q === '') return true
                        const hay = `${member.name} ${member.email ?? ''} ${member.departmentName ?? ''}`.toLowerCase()
                        return hay.includes(q)
                      })
                      if (visible.length === 0) {
                        return <div className="dsh_kb_emptyState">{t('panel.sharersEmpty')}</div>
                      }
                      return visible.map((member) => {
                        const isSpaceMaintainer = member.spacePermission === 'manage' || member.spacePermission === 'maintain'
                        const checked = isSpaceMaintainer || sharersDialog.selectedIds.has(member.id)
                        const roleHint = member.spacePermission === 'manage'
                          ? t('panel.sharersManagerHint')
                          : member.spacePermission === 'maintain'
                            ? t('panel.sharersMaintainerHint')
                            : null
                        return (
                          <label
                            key={member.id}
                            className={`dsh_kb_memberRow ${isSpaceMaintainer ? 'is-disabled' : ''}`}
                          >
                            <span className="dsh_kb_checkboxWrap">
                              <input
                                type="checkbox"
                                className="dsh_kb_checkboxInput"
                                checked={checked}
                                disabled={isSpaceMaintainer || sharersSaving}
                                onChange={(e) => {
                                  const nextChecked = e.target.checked
                                  setSharersDialog((prev) => {
                                    if (prev === null) return null
                                    const nextSet = new Set(prev.selectedIds)
                                    if (nextChecked) nextSet.add(member.id)
                                    else nextSet.delete(member.id)
                                    return { ...prev, selectedIds: nextSet, error: null }
                                  })
                                }}
                              />
                              <span className="dsh_kb_checkboxMark" aria-hidden="true">
                                <CheckIcon size={10} />
                              </span>
                            </span>
                            <span className="dsh_kb_memberInfo">
                              <span className="dsh_kb_memberName">{member.name}</span>
                              <span className="dsh_kb_memberSub">
                                {[member.departmentName, member.email].filter(Boolean).join(' · ')}
                              </span>
                            </span>
                            {roleHint !== null && (
                              <span className={`dsh_kb_badge ${member.spacePermission === 'manage' ? 'is-ok' : ''}`}>
                                {roleHint}
                              </span>
                            )}
                          </label>
                        )
                      })
                    })()}
                  </div>
                )}
              </div>
              <div className="dsh_kb_modalFooter">
                <span className="dsh_kb_footerSummary">
                  {formatText(t, 'attach.selectedCount', { count: sharersDialog.selectedIds.size })}
                </span>
                <div className="dsh_kb_modalActions">
                  <button
                    type="button"
                    className="dsh_kb_actionBtn is-outline"
                    disabled={sharersSaving}
                    onClick={closeSharersDialog}
                  >
                    {t('attach.cancel')}
                  </button>
                  <button
                    type="button"
                    className="dsh_kb_actionBtn is-primary"
                    disabled={sharersSaving || sharersDialog.loading}
                    onClick={() => { void handleSaveSharers() }}
                  >
                    {sharersSaving ? t('panel.saving') : t('panel.save')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )
        return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode
      })()}

      <SpaceManageModals
        ctx={ctx}
        t={t}
        spaces={snap.spaces}
        creationPolicy={snap.creationPolicy}
        modal={spaceModal}
        onClose={handleCloseSpaceModal}
        onOpenArchive={handleOpenArchiveModal}
        onCreated={handleSpaceCreated}
        onUpdated={handleSpaceUpdated}
        onArchived={handleSpaceArchived}
        onMembersSaved={handleSpaceMembersSaved}
      />
    </div>
  )
}
