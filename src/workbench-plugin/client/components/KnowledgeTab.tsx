import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeCreationPolicy,
  WorkbenchKnowledgeDocument,
  WorkbenchKnowledgeFolderPermission,
  WorkbenchKnowledgePreview,
  WorkbenchKnowledgeSpace,
  WorkbenchKnowledgeSpaceMember,
  WorkbenchKnowledgeSubmission,
} from '../types.ts'
import { filterTabbableElements } from './ConfirmModal.tsx'
import {
  validateSingleSegmentName,
  type WorkbenchKbMoveResult,
  type WorkbenchKbMoveTarget,
} from './KnowledgeMoveModal.tsx'
import { KnowledgeSpaceModals, type WorkbenchKbSpaceModal } from './KnowledgeSpaceModals.tsx'
import { Tooltip } from './Tooltip.tsx'
import { renderKnowledgeTabMainView } from './knowledge-tab-views.tsx'
import { renderKnowledgeTabModals } from './knowledge-tab-modals.tsx'
import {
  buildWorkbenchKbTree,
  canMaintainWorkbenchPath,
  canManageWorkbenchFolderEntry,
  canUploadToWorkbenchFolder,
  ChevronGlyph,
  dataUrlToBlobUrl,
  FolderGlyph,
  getScopedWorkbenchMaintainPrefixes,
  isScopedWorkbenchFolderMaintainer,
  LIST_PAGE_SIZE,
  MODAL_FOCUSABLE_SELECTOR,
  normalizeKbPrefix,
  resolveWorkbenchTreeFolderPath,
  runWorkbenchFileUploads,
  triggerKnowledgeDownloadResult,
  UsersGlyph,
  type WorkbenchKbTreeNode,
} from './knowledge-tab-helpers.tsx'

export {
  buildWorkbenchKbTree,
  canMaintainWorkbenchPath,
  canManageWorkbenchFolderEntry,
  dataUrlToBlobUrl,
  isScopedWorkbenchFolderMaintainer,
  normalizeKbPrefix,
  type WorkbenchKbTreeNode,
}

export interface KnowledgeTabProps {
  available: boolean
  syncing: boolean
  authError: string | null
  spaces: WorkbenchKnowledgeSpace[]
  creationPolicy?: WorkbenchKnowledgeCreationPolicy | null
  actions?: WorkbenchKnowledgeActions
  onRefreshEnterprise?: () => Promise<{ ok: boolean; error?: string }>
  t: TranslateFn
}

export function KnowledgeTab({ available, syncing, authError, spaces, creationPolicy, actions, onRefreshEnterprise, t }: KnowledgeTabProps) {
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null)
  const [docs, setDocs] = useState<WorkbenchKnowledgeDocument[]>([])
  const [docsLoading, setDocsLoading] = useState(false)
  const [docsError, setDocsError] = useState<string | null>(null)
  const [selectedFolder, setSelectedFolder] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [visibleCount, setVisibleCount] = useState(LIST_PAGE_SIZE)
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean } | null>(null)
  const [busyDownloadPath, setBusyDownloadPath] = useState<string | null>(null)
  const [busySubSpaceId, setBusySubSpaceId] = useState<string | null>(null)
  const [syncEpoch, setSyncEpoch] = useState(0)

  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewData, setPreviewData] = useState<WorkbenchKnowledgePreview | null>(null)
  const [previewSpaceId, setPreviewSpaceId] = useState<string | null>(null)
  const [previewSubmissionId, setPreviewSubmissionId] = useState<string | null>(null)
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null)
  const [syncBusy, setSyncBusy] = useState(false)

  const [viewMode, setViewMode] = useState<'files' | 'reviews' | 'mine'>('files')
  const [uploading, setUploading] = useState(false)
  const [folderPerms, setFolderPerms] = useState<WorkbenchKnowledgeFolderPermission[]>([])
  const [submissions, setSubmissions] = useState<WorkbenchKnowledgeSubmission[]>([])
  const [submissionsLoading, setSubmissionsLoading] = useState(false)
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({})
  const [busySubActionId, setBusySubActionId] = useState<string | null>(null)

  const [newFolderOpen, setNewFolderOpen] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [renameDialog, setRenameDialog] = useState<
    | { kind: 'folder'; fromPath: string; parentPath: string; originalName: string; value: string }
    | { kind: 'doc'; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number }
    | null
  >(null)
  const [deleteDialog, setDeleteDialog] = useState<
    | { kind: 'doc'; docId: string; name: string; expectedVersion: number; expectedRevision?: number }
    | { kind: 'folder'; path: string; recursive: boolean }
    | null
  >(null)
  const [sharersDialog, setSharersDialog] = useState<{ spaceId: string; pathPrefix: string; members: WorkbenchKnowledgeSpaceMember[]; selectedIds: Set<string>; query: string; loading: boolean } | null>(null)
  const sharersRequestIdRef = useRef(0)
  const activeSpaceIdRef = useRef<string | null>(null)
  const [spaceModal, setSpaceModal] = useState<WorkbenchKbSpaceModal | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [moveDialog, setMoveDialog] = useState<WorkbenchKbMoveTarget | null>(null)

  const mountedRef = useRef(true)
  const previewRequestIdRef = useRef(0)
  const prevActiveSpaceIdRef = useRef<string | null>(null)
  const loadedSpaceKeyRef = useRef<string>('')
  const pdfBlobUrlRef = useRef<string | null>(null)
  const shouldInitExpandRef = useRef(true)
  const modalRef = useRef<HTMLDivElement | null>(null)
  const manageModalRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const [uploadProgress, setUploadProgress] = useState('')
  const [uploadingSpaceId, setUploadingSpaceId] = useState<string | null>(null)

  const activeManageModalKey = newFolderOpen
    ? 'newFolder'
    : renameDialog !== null
      ? 'rename'
      : deleteDialog !== null
        ? 'delete'
        : sharersDialog !== null
          ? 'sharers'
          : null

  useEffect(() => {
    setModalError(null)
  }, [activeManageModalKey])

  const revokePdfBlob = () => {
    if (pdfBlobUrlRef.current !== null) {
      URL.revokeObjectURL(pdfBlobUrlRef.current)
      pdfBlobUrlRef.current = null
    }
    setPdfBlobUrl(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      uploadAbortRef.current?.abort()
      previewRequestIdRef.current = (previewRequestIdRef.current ?? 0) + 1
      if (pdfBlobUrlRef.current !== null) {
        URL.revokeObjectURL(pdfBlobUrlRef.current)
        pdfBlobUrlRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => { setSearch(searchInput) }, 200)
    return () => { clearTimeout(timer) }
  }, [searchInput])

  const activeSpace = spaces.find(s => s.id === selectedSpaceId) ?? spaces[0] ?? null
  const activeSpaceId = activeSpace?.id ?? null
  activeSpaceIdRef.current = activeSpaceId
  const activeSpaceStatus = activeSpace?.status ?? null
  const hasAuthError = authError !== null || activeSpaceStatus === 'auth_error'
  const activeSpaceContentKey = activeSpace === null || hasAuthError || activeSpace.status === 'syncing'
    ? ''
    : `${String(activeSpace.manifestRevision ?? '')}|${activeSpace.manifestHash ?? ''}|${String(activeSpace.fileCount ?? 0)}`

  const closePreview = () => {
    previewRequestIdRef.current = (previewRequestIdRef.current ?? 0) + 1
    revokePdfBlob()
    setPreviewOpen(false)
    setPreviewLoading(false)
    setPreviewError(null)
    setPreviewData(null)
    setPreviewSpaceId(null)
    setPreviewSubmissionId(null)
  }

  useEffect(() => {
    if (prevActiveSpaceIdRef.current !== null && prevActiveSpaceIdRef.current !== activeSpaceId) {
      loadedSpaceKeyRef.current = ''
      setDocs([])
      setDocsError(null)
      setDocsLoading(false)
      setSelectedFolder('')
      setSearchInput('')
      setSearch('')
      setVisibleCount(LIST_PAGE_SIZE)
      setViewMode('files')
      setFolderPerms([])
      setSubmissions([])
      setNewFolderOpen(false)
      setRenameDialog(null)
      setMoveDialog(null)
      setDeleteDialog(null)
      sharersRequestIdRef.current = (sharersRequestIdRef.current ?? 0) + 1
      setSharersDialog(null)
      shouldInitExpandRef.current = true
      closePreview()
    }
    prevActiveSpaceIdRef.current = activeSpaceId
  }, [activeSpaceId])

  useEffect(() => {
    setVisibleCount(LIST_PAGE_SIZE)
  }, [activeSpaceId, selectedFolder, search])

  useEffect(() => {
    if (activeSpaceId === null || actions === undefined) {
      loadedSpaceKeyRef.current = ''
      setDocs([])
      setDocsError(null)
      setDocsLoading(false)
      return
    }
    if (activeSpaceContentKey === '') {
      // Skip refetching while syncing or unauthenticated; clear stale errors in auth_error state.
      if (hasAuthError) {
        loadedSpaceKeyRef.current = ''
        setDocs([])
        setDocsError(null)
      }
      setDocsLoading(false)
      return
    }
    const fetchKey = `${activeSpaceId}|${activeSpaceContentKey}|${String(syncEpoch)}`
    if (loadedSpaceKeyRef.current === fetchKey) return
    let alive = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const connectionErrorText = t('wb.kb.connectionError')
    const isTransientConnectionError = (msg: string): boolean => (
      msg === connectionErrorText
      || /failed to fetch|gateway\/carrier-lost|no longer mounted|client api:/i.test(msg)
    )
    setDocsLoading(true)
    setDocsError(null)
    const runLoad = (attempt: number): void => {
      void actions.listSpaceDocuments(activeSpaceId).then((res) => {
        if (!alive) return
        if (res.ok) {
          loadedSpaceKeyRef.current = fetchKey
          shouldInitExpandRef.current = true
          setDocs(res.documents ?? [])
          setDocsLoading(false)
          return
        }
        const message = res.error ?? t('wb.kb.loadDocsFail')
        if (attempt === 0 && isTransientConnectionError(message)) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            if (alive) runLoad(1)
          }, 400)
          return
        }
        loadedSpaceKeyRef.current = ''
        setDocs([])
        setDocsError(isTransientConnectionError(message) ? connectionErrorText : message)
        setDocsLoading(false)
      }).catch((err: unknown) => {
        if (!alive) return
        const message = err instanceof Error ? err.message : String(err)
        if (attempt === 0 && isTransientConnectionError(message)) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            if (alive) runLoad(1)
          }, 400)
          return
        }
        loadedSpaceKeyRef.current = ''
        setDocs([])
        setDocsError(isTransientConnectionError(message) ? connectionErrorText : message)
        setDocsLoading(false)
      })
    }
    runLoad(0)
    return () => {
      alive = false
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [activeSpaceId, hasAuthError, activeSpaceContentKey, syncEpoch, actions, t])

  useEffect(() => {
    if (previewData?.kind === 'pdf' && previewData.dataUrl !== undefined) {
      const url = dataUrlToBlobUrl(previewData.dataUrl)
      if (url === null) {
        revokePdfBlob()
        setPreviewError(t('wb.kb.previewFail'))
        return
      }
      if (pdfBlobUrlRef.current !== null) URL.revokeObjectURL(pdfBlobUrlRef.current)
      pdfBlobUrlRef.current = url
      setPdfBlobUrl(url)
      setPreviewData(prev => (prev !== null && prev.kind === 'pdf' && prev.dataUrl !== undefined ? { ...prev, dataUrl: undefined } : prev))
    } else if (previewData?.kind !== 'pdf') {
      revokePdfBlob()
    }
  }, [previewData, t])

  useEffect(() => {
    if (!previewOpen || typeof document === 'undefined') return undefined
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = modalRef.current
    if (container !== null && typeof container.focus === 'function') {
      container.focus()
    }
    return () => {
      if (previousFocus !== null && typeof previousFocus.focus === 'function') {
        previousFocus.focus()
      }
    }
  }, [previewOpen])

  useEffect(() => {
    if (!previewOpen || typeof window === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closePreview()
        return
      }
      if (event.key !== 'Tab' || typeof document === 'undefined') return
      const container = modalRef.current
      if (container === null || typeof container.querySelectorAll !== 'function') return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus?.()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (event.shiftKey) {
        if (active === first || active === null || !focusables.includes(active)) {
          event.preventDefault()
          last?.focus?.()
        }
        return
      }
      if (active === last || active === null || !focusables.includes(active)) {
        event.preventDefault()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [previewOpen])

  const activeFolders = activeSpace?.folders
  let activeManageDialogKey: string | null = null
  if (newFolderOpen) {
    activeManageDialogKey = 'newFolder'
  } else if (renameDialog !== null) {
    activeManageDialogKey = `rename:${renameDialog.kind}:${renameDialog.fromPath}`
  } else if (deleteDialog !== null) {
    activeManageDialogKey = `delete:${deleteDialog.kind}`
  } else if (sharersDialog !== null) {
    activeManageDialogKey = `sharers:${sharersDialog.pathPrefix}`
  }

  useEffect(() => {
    if (activeManageDialogKey === null || typeof document === 'undefined') return undefined
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = manageModalRef.current
    if (container !== null && typeof container.querySelector === 'function') {
      const target = container.querySelector('[data-modal-autofocus]')
        ?? container.querySelector('input:not([type="hidden"]):not([disabled]), button:not([disabled])')
      if (target !== null && 'focus' in target && typeof target.focus === 'function') {
        target.focus()
      } else if (typeof container.focus === 'function') {
        container.focus()
      }
    }
    return () => {
      if (previousFocus !== null && typeof previousFocus.focus === 'function') {
        previousFocus.focus()
      }
    }
  }, [activeManageDialogKey])

  useEffect(() => {
    if (activeManageDialogKey === null || typeof window === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (dialogBusy) return
        event.preventDefault()
        setNewFolderOpen(false)
        setRenameDialog(null)
        setDeleteDialog(null)
        closeSharersDialog()
        return
      }
      if (event.key !== 'Tab' || typeof document === 'undefined') return
      const container = manageModalRef.current
      if (container === null || typeof container.querySelectorAll !== 'function') return
      const focusables = filterTabbableElements(Array.from(container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault()
        container.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (event.shiftKey) {
        if (active === first || active === null || !focusables.includes(active)) {
          event.preventDefault()
          last?.focus?.()
        }
        return
      }
      if (active === last || active === null || !focusables.includes(active)) {
        event.preventDefault()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [activeManageDialogKey, dialogBusy])

  const knownFilePaths = useMemo(() => new Set(docs.map(doc => normalizeKbPrefix(doc.relPath))), [docs])
  const tree = useMemo(() => {
    const scopedDirs = getScopedWorkbenchMaintainPrefixes(activeSpace).filter(p => !knownFilePaths.has(normalizeKbPrefix(p)))
    return buildWorkbenchKbTree(docs, activeFolders ?? [], scopedDirs)
  }, [activeFolders, activeSpace, docs, knownFilePaths])
  const sharersCountByFolder = useMemo(() => {
    const counts = new Map<string, number>()
    for (const perm of folderPerms) {
      if (perm.targetType !== 'user' || perm.permission !== 'maintain') continue
      const key = normalizeKbPrefix(perm.pathPrefix)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [folderPerms])

  const activeIsManager = activeSpace?.isManager === true
  const activeCanMaintain = activeSpace !== null && (activeSpace.isManager === true || activeSpace.permission === 'maintain')
  const canCreateInCurrentFolder = activeSpace !== null
    && actions?.createFolder !== undefined
    && canMaintainWorkbenchPath(activeSpace, selectedFolder === '' ? '.folder-probe' : `${selectedFolder}/.folder-probe`, knownFilePaths)
  const canUploadInCurrentFolder = activeSpace !== null
    && actions?.uploadFile !== undefined
    && canUploadToWorkbenchFolder(activeSpace, selectedFolder, knownFilePaths)
  const uploadCurrentIsDirect = activeSpace !== null
    && canMaintainWorkbenchPath(activeSpace, selectedFolder === '' ? '.upload-probe' : `${selectedFolder}/.upload-probe`, knownFilePaths)

  useEffect(() => {
    if (activeSpaceId === null || !activeIsManager || actions?.listFolderPermissions === undefined || hasAuthError) {
      setFolderPerms([])
      return
    }
    let alive = true
    void actions.listFolderPermissions(activeSpaceId).then((res) => {
      if (!alive) return
      if (res.ok && res.permissions !== undefined) setFolderPerms(res.permissions)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [activeSpaceId, activeIsManager, actions, hasAuthError, syncEpoch])

  const reloadSubmissions = async (modeOverride?: 'reviews' | 'mine') => {
    if (actions?.listSubmissions === undefined || activeSpace === null) return
    const target = modeOverride ?? (viewMode === 'reviews' ? 'reviews' : 'mine')
    setSubmissionsLoading(true)
    try {
      const res = await actions.listSubmissions(target === 'reviews' ? activeSpace.id : undefined)
      if (!mountedRef.current) return
      if (res.ok) setSubmissions(res.submissions ?? [])
      else setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
    } finally {
      if (mountedRef.current) setSubmissionsLoading(false)
    }
  }

  useEffect(() => {
    if (viewMode === 'files' || activeSpace === null || actions?.listSubmissions === undefined) return
    let alive = true
    setSubmissionsLoading(true)
    const spaceFilter = viewMode === 'reviews' ? activeSpace.id : undefined
    void actions.listSubmissions(spaceFilter).then((res) => {
      if (!alive) return
      if (res.ok) setSubmissions(res.submissions ?? [])
      else setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
      setSubmissionsLoading(false)
    }).catch((err: unknown) => {
      if (!alive) return
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
      setSubmissionsLoading(false)
    })
    return () => { alive = false }
  }, [viewMode, activeSpace, actions, syncEpoch, t])

  useEffect(() => {
    if (!shouldInitExpandRef.current) return
    shouldInitExpandRef.current = false
    const initExpanded = new Set<string>([''])
    if (tree.nodesByPath.size <= 30) {
      for (const child of tree.root.children) initExpanded.add(child.path)
    }
    setExpanded(initExpanded)
  }, [tree])

  useEffect(() => {
    if (!docsLoading && selectedFolder !== '' && !tree.nodesByPath.has(selectedFolder)) {
      const resolved = resolveWorkbenchTreeFolderPath(tree.nodesByPath, selectedFolder)
      setSelectedFolder(tree.nodesByPath.has(resolved) ? resolved : '')
    }
  }, [docsLoading, selectedFolder, tree])

  const currentNode = tree.nodesByPath.get(selectedFolder) ?? tree.root

  const visibleEntries = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (q !== '') {
      const matched = docs.filter((doc) => {
        if (selectedFolder !== '' && !doc.relPath.startsWith(selectedFolder + '/')) return false
        return doc.title.toLowerCase().includes(q) || doc.relPath.toLowerCase().includes(q)
      })
      return { folders: [] as WorkbenchKbTreeNode[], files: matched }
    }
    return { folders: currentNode.children, files: currentNode.directDocs }
  }, [currentNode, docs, search, selectedFolder])

  const breadcrumbs = useMemo(() => {
    const clean = selectedFolder.split('/').filter(Boolean)
    return [
      { path: '', label: t('wb.kb.root') },
      ...clean.map((name, i) => ({ path: clean.slice(0, i + 1).join('/'), label: name })),
    ]
  }, [selectedFolder, t])

  const selectFolder = (path: string, shouldExpand = false) => {
    setSelectedFolder(path)
    setExpanded((prev) => {
      const next = new Set(prev)
      next.add('')
      for (const anc of tree.ancestorPaths(path)) next.add(anc)
      if (shouldExpand && path !== '') next.add(path)
      return next
    })
  }

  const toggleExpand = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const handleSync = async () => {
    if (actions === undefined || syncBusy) return
    setSyncBusy(true)
    setFeedback(null)
    try {
      if (hasAuthError && onRefreshEnterprise !== undefined) {
        const entRes = await onRefreshEnterprise().catch((err: unknown) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err),
        }))
        if (!mountedRef.current) return
        if (!entRes.ok) {
          setFeedback({ text: entRes.error ?? t('wb.kb.syncFail'), isError: true })
          return
        }
      }
      const res = await actions.syncNow()
      if (!mountedRef.current) return
      if (!res.ok) setFeedback({ text: res.error ?? t('wb.kb.syncFail'), isError: true })
      else {
        setSyncEpoch(n => n + 1)
        setFeedback({ text: t('wb.kb.syncDone'), isError: false })
      }
    } finally {
      if (mountedRef.current) setSyncBusy(false)
    }
  }

  const handleToggleSubscription = async (space: WorkbenchKnowledgeSpace) => {
    if (actions === undefined || busySubSpaceId !== null) return
    setBusySubSpaceId(space.id)
    setFeedback(null)
    try {
      const res = await actions.setSubscription(space.id, !space.subscribed)
      if (mountedRef.current && !res.ok) setFeedback({ text: res.error ?? t('wb.kb.syncFail'), isError: true })
    } finally {
      if (mountedRef.current) setBusySubSpaceId(null)
    }
  }

  const handleOpenPreview = async (spaceId: string, doc: WorkbenchKnowledgeDocument) => {
    if (actions === undefined) return
    const reqId = (previewRequestIdRef.current ?? 0) + 1
    previewRequestIdRef.current = reqId
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreviewError(null)
    setPreviewData(null)
    setPreviewSpaceId(spaceId)
    setPreviewSubmissionId(null)
    try {
      const res = await actions.previewDocument(spaceId, doc.relPath)
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      if (!res.ok || res.preview === undefined) {
        setPreviewError(res.error ?? t('wb.kb.previewFail'))
      } else {
        setPreviewData(res.preview)
      }
    } catch (err) {
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      setPreviewError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqId === previewRequestIdRef.current) setPreviewLoading(false)
    }
  }

  const handlePreviewSubmission = async (sub: WorkbenchKnowledgeSubmission) => {
    if (actions?.previewSubmission === undefined) return
    const reqId = (previewRequestIdRef.current ?? 0) + 1
    previewRequestIdRef.current = reqId
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreviewError(null)
    setPreviewData(null)
    setPreviewSpaceId(null)
    setPreviewSubmissionId(sub.id)
    try {
      const res = await actions.previewSubmission(sub.id)
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      if (!res.ok || res.preview === undefined) {
        setPreviewError(res.error ?? t('wb.kb.previewFail'))
      } else {
        setPreviewData(res.preview)
      }
    } catch (err) {
      if (!mountedRef.current || reqId !== previewRequestIdRef.current) return
      setPreviewError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqId === previewRequestIdRef.current) setPreviewLoading(false)
    }
  }

  const handleDownloadSubmission = async (submissionId: string) => {
    if (actions?.downloadSubmission === undefined || busyDownloadPath !== null) return
    setBusyDownloadPath(`sub:${submissionId}`)
    setFeedback(null)
    try {
      const res = await actions.downloadSubmission(submissionId)
      if (!mountedRef.current) return
      const err = triggerKnowledgeDownloadResult(res, t('wb.kb.downloadFail'))
      if (err !== null) setFeedback({ text: err, isError: true })
    } catch (err) {
      if (!mountedRef.current) return
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      if (mountedRef.current) setBusyDownloadPath(null)
    }
  }

  const handleCancelUpload = () => { uploadAbortRef.current?.abort() }

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (actions?.uploadFile === undefined || activeSpace === null || fileList === null || fileList.length === 0 || uploading) return
    const targetSpaceId = activeSpace.id
    const controller = new AbortController()
    uploadAbortRef.current = controller
    setUploading(true)
    setUploadingSpaceId(targetSpaceId)
    setUploadProgress('')
    setFeedback(null)
    try {
      const outcome = await runWorkbenchFileUploads({
        files: Array.from(fileList),
        space: activeSpace,
        selectedFolder,
        knownFilePaths,
        actions,
        signal: controller.signal,
        isMounted: () => mountedRef.current === true,
        onProgress: setUploadProgress,
        t,
      })
      if (!mountedRef.current || activeSpaceIdRef.current !== targetSpaceId) return
      if (outcome.refreshDocs) {
        loadedSpaceKeyRef.current = ''
        setSyncEpoch(n => n + 1)
      }
      if (outcome.feedback !== null) setFeedback(outcome.feedback)
    } finally {
      uploadAbortRef.current = null
      if (mountedRef.current) {
        setUploading(false)
        setUploadingSpaceId(null)
        setUploadProgress('')
      }
    }
  }

  const handleCreateFolderSubmit = async () => {
    if (actions?.createFolder === undefined || activeSpace === null || dialogBusy) return
    const trimmed = newFolderName.trim()
    if (trimmed === '') {
      setModalError(t('wb.kb.renameEmpty'))
      return
    }
    if (trimmed.includes('\\')) {
      setModalError(t('wb.kb.folderInvalidPath'))
      return
    }
    const stripped = trimmed.replace(/^\/+|\/+$/g, '')
    if (stripped === '') {
      setModalError(t('wb.kb.renameEmpty'))
      return
    }
    const segments = stripped.split('/')
    if (segments.some(seg => validateSingleSegmentName(seg) !== null || seg.trim() !== seg)) {
      setModalError(t('wb.kb.folderInvalidPath'))
      return
    }
    const cleanRelative = segments.join('/')
    const fullPath = selectedFolder !== '' ? `${selectedFolder}/${cleanRelative}` : cleanRelative
    if (fullPath.length > 240) {
      setModalError(t('wb.kb.folderInvalidPath'))
      return
    }
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = await actions.createFolder(activeSpace.id, fullPath)
      if (!mountedRef.current) return
      if (!res.ok) {
        setModalError(res.error ?? t('wb.kb.folderCreateFail'))
        return
      }
      setNewFolderOpen(false)
      setNewFolderName('')
      setModalError(null)
      loadedSpaceKeyRef.current = ''
      setSyncEpoch(n => n + 1)
      setFeedback({ text: t('wb.kb.folderCreated', { path: res.path ?? fullPath }), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const handleRenameSubmit = async () => {
    if (renameDialog === null || activeSpace === null || dialogBusy) return
    const segErr = validateSingleSegmentName(renameDialog.value)
    if (segErr !== null) {
      setModalError(segErr === 'empty' ? t('wb.kb.renameEmpty') : t('wb.kb.renameInvalidChar'))
      return
    }
    const trimmedName = renameDialog.value.trim()
    if (trimmedName === renameDialog.originalName) {
      setRenameDialog(null)
      return
    }
    const nextPath = renameDialog.parentPath === '' ? trimmedName : `${renameDialog.parentPath}/${trimmedName}`
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = renameDialog.kind === 'folder'
        ? await actions?.renameFolder?.(activeSpace.id, renameDialog.fromPath, nextPath)
        : await actions?.moveDocument?.(activeSpace.id, renameDialog.docId, nextPath, undefined, {
            expectedVersion: renameDialog.expectedVersion,
            ...(renameDialog.expectedRevision !== undefined ? { expectedRevision: renameDialog.expectedRevision } : {}),
          })
      if (!mountedRef.current) return
      if (res === undefined || !res.ok) {
        if (res?.errorCode === 'kb_version_conflict') {
          await actions?.syncNow()
          if (!mountedRef.current) return
          setRenameDialog(null)
          setModalError(null)
          loadedSpaceKeyRef.current = ''
          setSyncEpoch(n => n + 1)
          setFeedback({ text: res.error ?? t('wb.kb.err.versionConflict'), isError: true })
          return
        }
        setModalError(res?.error ?? t('wb.kb.opFail'))
        return
      }
      const kind = renameDialog.kind
      const fromPath = renameDialog.fromPath
      if (kind === 'folder') {
        setSelectedFolder((prev) => {
          if (prev === fromPath) return nextPath
          if (prev.startsWith(`${fromPath}/`)) return `${nextPath}${prev.slice(fromPath.length)}`
          return prev
        })
      }
      setRenameDialog(null)
      setModalError(null)
      loadedSpaceKeyRef.current = ''
      setSyncEpoch(n => n + 1)
      setFeedback({ text: kind === 'folder' ? t('wb.kb.renameFolderOk') : t('wb.kb.renameDocOk'), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const handleDeleteConfirm = async () => {
    if (deleteDialog === null || activeSpace === null || dialogBusy) return
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = deleteDialog.kind === 'doc'
        ? await actions?.deleteDocument?.(activeSpace.id, deleteDialog.docId, {
            expectedVersion: deleteDialog.expectedVersion,
            ...(deleteDialog.expectedRevision !== undefined ? { expectedRevision: deleteDialog.expectedRevision } : {}),
          })
        : await actions?.deleteFolder?.(activeSpace.id, deleteDialog.path, deleteDialog.recursive)
      if (!mountedRef.current) return
      if (res === undefined || !res.ok) {
        if (res?.errorCode === 'kb_version_conflict') {
          await actions?.syncNow()
          if (!mountedRef.current) return
          setDeleteDialog(null)
          setModalError(null)
          loadedSpaceKeyRef.current = ''
          setSyncEpoch(n => n + 1)
          setFeedback({ text: res.error ?? t('wb.kb.err.versionConflict'), isError: true })
          return
        }
        setModalError(res?.error ?? t('wb.kb.opFail'))
        return
      }
      const kind = deleteDialog.kind
      if (kind === 'folder') {
        const deletedPath = deleteDialog.path
        const parentPath = deletedPath.includes('/') ? deletedPath.slice(0, deletedPath.lastIndexOf('/')) : ''
        setSelectedFolder((prev) => (prev === deletedPath || prev.startsWith(`${deletedPath}/`) ? parentPath : prev))
      } else {
        await actions?.syncNow()
      }
      setDeleteDialog(null)
      loadedSpaceKeyRef.current = ''
      setSyncEpoch(n => n + 1)
      setFeedback({ text: kind === 'doc' ? t('wb.kb.deleteDocOk') : t('wb.kb.deleteFolderOk'), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const closeSharersDialog = () => {
    sharersRequestIdRef.current = (sharersRequestIdRef.current ?? 0) + 1
    setSharersDialog(null)
  }

  const openSharersDialog = async (pathPrefix: string) => {
    if (activeSpace === null || actions?.listSpaceMembers === undefined || actions?.listFolderPermissions === undefined) return
    const reqId = (sharersRequestIdRef.current ?? 0) + 1
    sharersRequestIdRef.current = reqId
    const requestSpaceId = activeSpace.id
    setSharersDialog({ spaceId: requestSpaceId, pathPrefix, members: [], selectedIds: new Set<string>(), query: '', loading: true })
    try {
      const [membersRes, permsRes] = await Promise.all([
        actions.listSpaceMembers(requestSpaceId),
        actions.listFolderPermissions(requestSpaceId),
      ])
      if (!mountedRef.current || reqId !== sharersRequestIdRef.current || activeSpaceIdRef.current !== requestSpaceId) return
      if (!membersRes.ok || !permsRes.ok) {
        setSharersDialog(null)
        setFeedback({ text: membersRes.error ?? permsRes.error ?? t('wb.kb.sharersLoadFail'), isError: true })
        return
      }
      const perms = permsRes.permissions ?? []
      setFolderPerms(perms)
      const normPrefix = normalizeKbPrefix(pathPrefix)
      const selectedIds = new Set<string>()
      for (const p of perms) {
        if (p.targetType === 'user' && p.permission === 'maintain' && normalizeKbPrefix(p.pathPrefix) === normPrefix) {
          selectedIds.add(p.targetId)
        }
      }
      setSharersDialog({
        spaceId: requestSpaceId,
        pathPrefix,
        members: membersRes.members ?? [],
        selectedIds,
        query: '',
        loading: false,
      })
    } catch (err) {
      if (!mountedRef.current || reqId !== sharersRequestIdRef.current || activeSpaceIdRef.current !== requestSpaceId) return
      setSharersDialog(null)
      setFeedback({ text: err instanceof Error ? err.message : t('wb.kb.sharersLoadFail'), isError: true })
    }
  }

  const handleSaveSharers = async () => {
    if (sharersDialog === null || actions?.setFolderSharers === undefined || dialogBusy) return
    setDialogBusy(true)
    setModalError(null)
    setFeedback(null)
    try {
      const res = await actions.setFolderSharers(sharersDialog.spaceId, sharersDialog.pathPrefix, [...sharersDialog.selectedIds])
      if (!mountedRef.current) return
      if (!res.ok) {
        setModalError(res.error ?? t('wb.kb.opFail'))
        return
      }
      sharersRequestIdRef.current = (sharersRequestIdRef.current ?? 0) + 1
      setSharersDialog(null)
      setModalError(null)
      setSyncEpoch(n => n + 1)
      setFeedback({ text: t('wb.kb.sharersSaved'), isError: false })
    } finally {
      if (mountedRef.current) setDialogBusy(false)
    }
  }

  const handleReviewSubmission = async (sub: WorkbenchKnowledgeSubmission, decision: 'approve' | 'reject') => {
    if (actions?.reviewSubmission === undefined || busySubActionId !== null) return
    setBusySubActionId(sub.id)
    setFeedback(null)
    const note = (reviewNotes[sub.id] ?? '').trim()
    try {
      const res = await actions.reviewSubmission(sub.id, decision, note !== '' ? note : undefined)
      if (!mountedRef.current) return
      if (!res.ok) {
        setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
        return
      }
      if (decision === 'approve') {
        await actions.syncNow()
        loadedSpaceKeyRef.current = ''
        setSyncEpoch(n => n + 1)
      }
      setFeedback({ text: decision === 'approve' ? t('wb.kb.approvedOk') : t('wb.kb.rejectedOk'), isError: false })
      await reloadSubmissions('reviews')
    } finally {
      if (mountedRef.current) setBusySubActionId(null)
    }
  }

  const handleWithdrawSubmission = async (sub: WorkbenchKnowledgeSubmission) => {
    if (actions?.withdrawSubmission === undefined || busySubActionId !== null) return
    setBusySubActionId(sub.id)
    setFeedback(null)
    try {
      const res = await actions.withdrawSubmission(sub.id)
      if (!mountedRef.current) return
      if (!res.ok) {
        setFeedback({ text: res.error ?? t('wb.kb.opFail'), isError: true })
        return
      }
      setFeedback({ text: t('wb.kb.withdrawOk'), isError: false })
      await reloadSubmissions('mine')
    } finally {
      if (mountedRef.current) setBusySubActionId(null)
    }
  }

  const handleDownload = async (spaceId: string, relPath: string) => {
    if (actions === undefined || busyDownloadPath !== null) return
    setBusyDownloadPath(relPath)
    setFeedback(null)
    try {
      const res = await actions.downloadDocument(spaceId, relPath)
      if (!mountedRef.current) return
      const err = triggerKnowledgeDownloadResult(res, t('wb.kb.downloadFail'))
      if (err !== null) setFeedback({ text: err, isError: true })
    } catch (err) {
      if (!mountedRef.current) return
      setFeedback({ text: err instanceof Error ? err.message : String(err), isError: true })
    } finally {
      if (mountedRef.current) setBusyDownloadPath(null)
    }
  }

  const focusTreeItem = (el: HTMLElement | null, delta: number) => {
    const container = treeRef.current
    if (container === null || typeof container.querySelectorAll !== 'function') return
    const items = Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]'))
    const idx = el !== null ? items.indexOf(el) : -1
    if (idx < 0) return
    const next = items[idx + delta]
    next?.focus?.()
  }

  const renderTreeRows = (node: WorkbenchKbTreeNode): ReactNode[] => {
    const isExpanded = expanded.has(node.path)
    const isActive = selectedFolder === node.path
    const hasChildren = node.children.length > 0
    const label = node.path === '' ? t('wb.kb.root') : node.name
    const rows: ReactNode[] = [
      <div
        key={`dir:${node.path}`}
        role="treeitem"
        aria-selected={isActive ? 'true' : 'false'}
        aria-expanded={hasChildren ? (isExpanded ? 'true' : 'false') : undefined}
        className={`dsh_wb_kb_treeRow ${isActive ? 'is-active' : ''}`}
        tabIndex={0}
        onClick={() => { selectFolder(node.path, false) }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            selectFolder(node.path, false)
            return
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            focusTreeItem(e.currentTarget, 1)
            return
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            focusTreeItem(e.currentTarget, -1)
            return
          }
          if (e.key === 'ArrowRight' && hasChildren) {
            e.preventDefault()
            if (!isExpanded) toggleExpand(node.path)
            else focusTreeItem(e.currentTarget, 1)
            return
          }
          if (e.key === 'ArrowLeft') {
            e.preventDefault()
            if (hasChildren && isExpanded) {
              toggleExpand(node.path)
            } else if (node.path !== '') {
              const parentPath = node.path.split('/').slice(0, -1).join('/')
              selectFolder(parentPath, false)
            }
          }
        }}
      >
        {node.depth > 0 && (
          <span className="dsh_wb_kb_guides" aria-hidden="true">
            {Array.from({ length: node.depth }, (_, i) => <span key={i} className="dsh_wb_kb_guide" />)}
          </span>
        )}
        {hasChildren ? (
          <span
            className="dsh_wb_kb_toggle"
            aria-hidden="true"
            onClick={(e) => {
              e.stopPropagation()
              toggleExpand(node.path)
            }}
          >
            <ChevronGlyph expanded={isExpanded} />
          </span>
        ) : <span className="dsh_wb_kb_toggleGap" />}
        <FolderGlyph open={hasChildren && isExpanded} />
        <span className="dsh_wb_kb_treeLabel">{label}</span>
        {node.path !== '' && activeIsManager && actions?.setFolderSharers !== undefined && (() => {
          const count = sharersCountByFolder.get(normalizeKbPrefix(node.path)) ?? 0
          const tooltipLabel = count > 0 ? t('wb.kb.sharersCount', { n: count }) : t('wb.kb.sharers')
          const ariaLabel = `${tooltipLabel}: ${node.path}`
          return (
            <Tooltip label={tooltipLabel} side="top">
              <button
                type="button"
                className={`dsh_wb_kb_treeAction ${count > 0 ? 'has-count' : ''}`}
                aria-label={ariaLabel}
                onClick={(e) => {
                  e.stopPropagation()
                  void openSharersDialog(node.path)
                }}
              >
                <UsersGlyph />
                {count > 0 && <span>{count}</span>}
              </button>
            </Tooltip>
          )
        })()}
        <span className="dsh_wb_kb_treeCount">{node.totalDocCount}</span>
      </div>,
    ]
    if (hasChildren && isExpanded) {
      for (const child of node.children) {
        rows.push(...renderTreeRows(child))
      }
    }
    return rows
  }

  const canCreateSpace = creationPolicy?.enabled === true && actions?.createSpace !== undefined
  const createMaxSpaces = creationPolicy?.maxSpacesPerCreator ?? 0
  const createUsedSpaces = creationPolicy?.createdCount ?? 0
  const createQuotaReached = createMaxSpaces > 0 && createUsedSpaces >= createMaxSpaces

  const handleCloseSpaceModal = useCallback(() => { setSpaceModal(null) }, [])
  const handleOpenArchiveModal = useCallback((space: WorkbenchKnowledgeSpace) => { setSpaceModal({ kind: 'archive', space }) }, [])
  const handleSpaceCreated = useCallback((created: WorkbenchKnowledgeSpace) => {
    setSpaceModal(null)
    setSelectedSpaceId(created.id)
    setSelectedFolder('')
    setSearch('')
    setViewMode('files')
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.createdOk', { name: created.name }), isError: false })
  }, [t])
  const handleSpaceUpdated = useCallback(() => {
    setSpaceModal(null)
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.spaceSettingsSaved'), isError: false })
  }, [t])
  const handleSpaceArchived = useCallback((archived: WorkbenchKnowledgeSpace) => {
    setSpaceModal(null)
    setSelectedSpaceId(prev => (prev === archived.id ? null : prev))
    setSelectedFolder('')
    setSearch('')
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.archivedOk', { name: archived.name }), isError: false })
  }, [t])
  const handleSpaceMembersSaved = useCallback(() => {
    setSpaceModal(null)
    setSyncEpoch(n => n + 1)
    setFeedback({ text: t('wb.kb.spaceMembersSaved'), isError: false })
  }, [t])
  const handleCloseMoveModal = useCallback(() => { setMoveDialog(null) }, [])
  const handleMoveConflict = useCallback((message: string) => {
    setMoveDialog(null)
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({ text: message, isError: true })
  }, [])
  const handleMovedItem = useCallback((result: WorkbenchKbMoveResult) => {
    setMoveDialog(null)
    if (result.kind === 'folder') {
      const fromPath = result.fromPath
      const parentPath = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : ''
      setSelectedFolder((prev) => {
        if (prev === fromPath || prev.startsWith(`${fromPath}/`)) {
          if (result.crossSpace) return parentPath
          return prev === fromPath ? result.toPath : `${result.toPath}${prev.slice(fromPath.length)}`
        }
        return prev
      })
    }
    loadedSpaceKeyRef.current = ''
    setSyncEpoch(n => n + 1)
    setFeedback({
      text: result.crossSpace
        ? t('wb.kb.movedCrossSpaceOk', { space: result.targetSpaceName, path: result.toPath })
        : result.kind === 'folder'
          ? t('wb.kb.moveFolderOk')
          : t('wb.kb.moveDocOk'),
      isError: false,
    })
  }, [t])

  if (!available) {
    return (
      <div className="dsh_wb_empty">
        <p>{t('wb.kb.unavailable')}</p>
      </div>
    )
  }

  const statusNotices = (
    <>
      {hasAuthError && (
        <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
          <span>{t('wb.kb.authError')}</span>
          <button
            type="button"
            className="dsh_wb_btn"
            disabled={syncing || syncBusy}
            onClick={() => { void handleSync() }}
          >
            {syncing || syncBusy ? t('wb.syncing') : t('wb.kb.syncNow')}
          </button>
        </div>
      )}
      {feedback !== null && (
        <div className={`dsh_wb_notice ${feedback.isError ? 'is-err' : 'is-ok'}`} role={feedback.isError ? 'alert' : 'status'}>
          {feedback.text}
        </div>
      )}
    </>
  )

  const spaceManageModals = (
    <KnowledgeSpaceModals
      modal={spaceModal}
      spaces={spaces}
      creationPolicy={creationPolicy}
      actions={actions}
      t={t}
      onClose={handleCloseSpaceModal}
      onOpenArchive={handleOpenArchiveModal}
      onCreated={handleSpaceCreated}
      onUpdated={handleSpaceUpdated}
      onArchived={handleSpaceArchived}
      onMembersSaved={handleSpaceMembersSaved}
    />
  )

  if (spaces.length === 0) {
    return (
      <div className="dsh_wb_kb_wrap">
        {statusNotices}
        <div className="dsh_wb_empty">
          <p>{t('wb.kb.emptySpaces')}</p>
          <div className="dsh_wb_kb_emptyActions">
            {canCreateSpace && (
              <button
                type="button"
                className="dsh_wb_btn is-primary"
                disabled={createQuotaReached}
                onClick={() => setSpaceModal({ kind: 'create' })}
              >
                {t('wb.kb.createSpace')}
              </button>
            )}
            <button type="button" className="dsh_wb_btn" disabled={syncing || syncBusy} onClick={() => { void handleSync() }}>
              {syncing || syncBusy ? t('wb.syncing') : t('wb.kb.syncNow')}
            </button>
          </div>
          {canCreateSpace && createQuotaReached && (
            <p className="dsh_wb_kb_fieldHint">{t('wb.kb.quotaReached', { used: createUsedSpaces, max: createMaxSpaces })}</p>
          )}
        </div>
        {spaceManageModals}
      </div>
    )
  }

  return (
    <div className="dsh_wb_kb_wrap">
      {renderKnowledgeTabMainView({
    actions,
    activeCanMaintain,
    activeIsManager,
    activeSpace,
    breadcrumbs,
    busyDownloadPath,
    busySubActionId,
    busySubSpaceId,
    canCreateInCurrentFolder,
    canCreateSpace,
    canUploadInCurrentFolder,
    closePreview,
    createMaxSpaces,
    createQuotaReached,
    createUsedSpaces,
    docsError,
    docsLoading,
    handleDownload,
    handleDownloadSubmission,
    handleOpenPreview,
    handlePreviewSubmission,
    handleReviewSubmission,
    handleSync,
    handleToggleSubscription,
    handleCancelUpload,
    handleUploadFiles,
    handleWithdrawSubmission,
    hasAuthError,
    knownFilePaths,
    loadedSpaceKeyRef,
    openSharersDialog,
    renderTreeRows,
    reviewNotes,
    search,
    searchInput,
    selectedFolder,
    selectFolder,
    setDeleteDialog,
    setMoveDialog,
    setNewFolderName,
    setNewFolderOpen,
    setRenameDialog,
    setReviewNotes,
    setSearch,
    setSearchInput,
    setSelectedFolder,
    setSelectedSpaceId,
    setSpaceModal,
    setSyncEpoch,
    setViewMode,
    setVisibleCount,
    sharersCountByFolder,
    spaces,
    statusNotices,
    submissions,
    submissionsLoading,
    syncBusy,
    syncing,
    t,
    tree,
    treeRef,
    uploadCurrentIsDirect,
    uploading,
    uploadingSpaceId,
    uploadProgress,
    uploadInputRef,
    viewMode,
    visibleCount,
    visibleEntries,
  })}
      {renderKnowledgeTabModals({
    actions,
    activeSpace,
    busyDownloadPath,
    closePreview,
    closeSharersDialog,
    deleteDialog,
    dialogBusy,
    docs,
    handleCloseMoveModal,
    handleCreateFolderSubmit,
    handleDeleteConfirm,
    handleDownload,
    handleDownloadSubmission,
    handleMoveConflict,
    handleMovedItem,
    handleRenameSubmit,
    handleSaveSharers,
    manageModalRef,
    modalError,
    modalRef,
    moveDialog,
    newFolderName,
    newFolderOpen,
    pdfBlobUrl,
    previewData,
    previewError,
    previewLoading,
    previewOpen,
    previewSpaceId,
    previewSubmissionId,
    renameDialog,
    setDeleteDialog,
    setModalError,
    setNewFolderName,
    setNewFolderOpen,
    setRenameDialog,
    setSharersDialog,
    sharersDialog,
    spaceManageModals,
    spaces,
    t,
  })}
    </div>
  )
}

