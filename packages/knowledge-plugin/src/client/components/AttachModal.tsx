import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { KnowledgeAttachmentRef, KnowledgeEntryItem, KnowledgeSpaceState } from '../../shared/types.ts'
import { depthStyle, formatRemoteError, formatSize, formatText, parentDirOf } from '../format.ts'
import { BookIcon, CheckIcon, ChevronRightIcon, CloseIcon, FileIcon, FolderIcon, SearchIcon } from '../icons.tsx'
import {
  areAttachmentMapsEqual,
  attachmentKey,
  getAncestorDirPaths,
  getMissingAncestorDirsForSplit,
  getNodeCheckState,
  nodeStorageKey,
  summarizeDirSelection,
  summarizeSpaceSelection,
  toAttachmentMap,
  toggleSelectionNode,
  type NodeCheckState,
} from '../selection.ts'
import { resolveSessionWorkspace, type KnowledgeClientStore } from '../store.ts'
import type { KnowledgeClientContext, TranslateFn } from '../types.ts'
import { Tooltip } from './Tooltip.tsx'

export interface AttachModalProps {
  ctx: KnowledgeClientContext
  store: KnowledgeClientStore
  t: TranslateFn
}

type AttachScope = 'workspace' | 'session'

interface ScopeBuckets {
  workspace: Map<string, KnowledgeAttachmentRef>
  session: Map<string, KnowledgeAttachmentRef>
}

interface FocusableLike {
  focus?: () => void
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
const SEARCH_DEBOUNCE_MS = 150

function emptyBuckets(): ScopeBuckets {
  return { workspace: new Map(), session: new Map() }
}

function TreeCheckbox({
  state,
  ariaLabel,
  nodeRef,
  onToggle,
  disabled = false,
}: {
  state: NodeCheckState
  ariaLabel: string
  nodeRef: KnowledgeAttachmentRef
  onToggle: (ref: KnowledgeAttachmentRef) => void | Promise<void>
  disabled?: boolean
}) {
  return (
    <label className="dsh_kb_checkboxWrap" onClick={(e) => e.stopPropagation()}>
      <input
        ref={(element) => {
          if (element !== null) element.indeterminate = state === 'indeterminate'
        }}
        type="checkbox"
        className="dsh_kb_checkboxInput"
        checked={state === 'checked'}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-checked={state === 'indeterminate' ? 'mixed' : state === 'checked'}
        onChange={() => { void onToggle(nodeRef) }}
      />
      <span className="dsh_kb_checkboxMark" aria-hidden="true">
        <CheckIcon size={12} />
      </span>
      <span className="dsh_kb_checkboxDash" aria-hidden="true" />
    </label>
  )
}

export function AttachModal({ ctx, store, t }: AttachModalProps) {
  const titleId = useId()
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const modalSessionId = useSyncExternalStore(store.subscribe, store.getAttachModalSessionId)
  const open = modalSessionId !== null && modalSessionId !== ''
  const sessionId = modalSessionId ?? ''

  type ModalPhase = 'idle' | 'loading' | 'load_error' | 'ready' | 'saving'
  const [modalPhase, setModalPhase] = useState<ModalPhase>('idle')
  const loading = modalPhase === 'loading'
  const saving = modalPhase === 'saving'
  const retryLoadNeeded = modalPhase === 'load_error'
  const [scope, setScope] = useState<AttachScope>('workspace')
  const [workspacePath, setWorkspacePath] = useState<string | undefined>(undefined)
  const [initialByScope, setInitialByScope] = useState<ScopeBuckets>(emptyBuckets)
  const [selectedByScope, setSelectedByScope] = useState<ScopeBuckets>(emptyBuckets)
  const [entriesByNode, setEntriesByNode] = useState<Record<string, KnowledgeEntryItem[]>>({})
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set())
  const [expandedSpaces, setExpandedSpaces] = useState<Set<string>>(new Set())
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set())
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<KnowledgeEntryItem[]>([])
  const [searching, setSearching] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const modalRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const entriesByNodeRef = useRef<Record<string, KnowledgeEntryItem[]>>({})
  entriesByNodeRef.current = entriesByNode
  const loadSeqRef = useRef(0)
  const searchSeqRef = useRef(0)
  const loadedSessionRef = useRef<string | null>(null)
  const backdropPointerDownRef = useRef(false)
  const lastScopeBySessionRef = useRef<Map<string, AttachScope>>(new Map())
  const rememberSessionScope = (targetSessionId: string, next: AttachScope) => {
    const map = lastScopeBySessionRef.current
    map.delete(targetSessionId)
    map.set(targetSessionId, next)
    if (map.size > 500) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
  }

  const syncedSpaces = useMemo(
    () => snap.spaces.filter(s => s.syncPolicy === 'auto' || s.subscribed),
    [snap.spaces],
  )
  const spaceById = useMemo(
    () => new Map<string, KnowledgeSpaceState>(syncedSpaces.map(s => [s.id, s])),
    [syncedSpaces],
  )
  const spaceByIdRef = useRef(spaceById)
  spaceByIdRef.current = spaceById
  const syncedSpacesKey = useMemo(
    () => syncedSpaces.map(s => s.id).sort().join('\0'),
    [syncedSpaces],
  )
  const activeSelected = selectedByScope[scope]

  const loadModalData = useCallback(async (targetSessionId: string) => {
    const remote = ctx.remote.knowledge
    if (remote === undefined) return
    const seq = ++loadSeqRef.current
    setModalPhase('loading')
    setErrorMsg(null)

    const ws = resolveSessionWorkspace(ctx, targetSessionId)
    setWorkspacePath(ws)

    const onlySpace = syncedSpaces.length === 1 ? syncedSpaces[0] : undefined
    const [attResult, firstRootResult] = await Promise.all([
      remote.getAttachments(targetSessionId, ws).catch((err: unknown) => ({
        ok: false as const,
        error: { message: err instanceof Error ? err.message : formatText(t, 'attach.loadFail') },
      })),
      onlySpace !== undefined
        ? remote.listEntries(onlySpace.id, '').then(
            res => ({ spaceId: onlySpace.id, res }),
            () => ({ spaceId: onlySpace.id, res: { ok: false as const, error: {} } }),
          )
        : Promise.resolve(undefined),
    ])
    if (seq !== loadSeqRef.current) return

    const loadedEntries: Record<string, KnowledgeEntryItem[]> = {}
    if (firstRootResult !== undefined && firstRootResult.res.ok) {
      loadedEntries[nodeStorageKey(firstRootResult.spaceId, '')] = firstRootResult.res.value
    }

    if (!attResult.ok) {
      setEntriesByNode(loadedEntries)
      setExpandedSpaces(syncedSpaces.length === 1 && syncedSpaces[0] !== undefined ? new Set([syncedSpaces[0].id]) : new Set())
      setErrorMsg(formatRemoteError(attResult.error, formatText(t, 'attach.loadFail'), t))
      setModalPhase('load_error')
      return
    }

    const wsMap = toAttachmentMap(attResult.value.workspace)
    const sessMap = toAttachmentMap(attResult.value.session)
    const nextBuckets: ScopeBuckets = { workspace: wsMap, session: sessMap }
    setInitialByScope({ workspace: new Map(wsMap), session: new Map(sessMap) })
    setSelectedByScope(nextBuckets)
    store.setEffectiveCount(targetSessionId, attResult.value.effective.length)

    const lastScope = lastScopeBySessionRef.current.get(targetSessionId)
    let nextScope: AttachScope
    if (ws === undefined) {
      nextScope = 'session'
    } else if (wsMap.size === 0 && sessMap.size > 0) {
      nextScope = 'session'
    } else if (lastScope === 'session' && sessMap.size > 0) {
      nextScope = 'session'
    } else {
      nextScope = 'workspace'
    }
    setScope(nextScope)

    const allSelectedItems = [...wsMap.values(), ...sessMap.values()]
    const selectedSpaceIds = new Set(allSelectedItems.map(item => item.spaceId).filter(id => spaceById.has(id)))
    const initialExpandedSpaces = selectedSpaceIds.size > 0
      ? selectedSpaceIds
      : (syncedSpaces.length === 1 && syncedSpaces[0] !== undefined ? new Set([syncedSpaces[0].id]) : new Set<string>())
    const missingRootSpaces = [...initialExpandedSpaces].filter(id => loadedEntries[nodeStorageKey(id, '')] === undefined)
    const ancestorDirs = getAncestorDirPaths(allSelectedItems).filter(d => spaceById.has(d.spaceId))
    const nextExpandedDirs = new Set<string>()
    if (missingRootSpaces.length > 0 || ancestorDirs.length > 0) {
      const [rootResults, dirResults] = await Promise.all([
        Promise.all(missingRootSpaces.map(async (spaceId) => {
          try {
            const res = await remote.listEntries(spaceId, '')
            return { spaceId, res }
          } catch {
            return { spaceId, res: { ok: false as const, error: {} } }
          }
        })),
        Promise.all(ancestorDirs.map(async (coord) => {
          const key = nodeStorageKey(coord.spaceId, coord.relPath)
          try {
            const res = await remote.listEntries(coord.spaceId, coord.relPath)
            return { key, res }
          } catch {
            return { key, res: { ok: false as const, error: {} } }
          }
        })),
      ])
      if (seq !== loadSeqRef.current) return
      for (const item of rootResults) {
        if (item.res.ok) loadedEntries[nodeStorageKey(item.spaceId, '')] = item.res.value
      }
      for (const item of dirResults) {
        if (item.res.ok) {
          loadedEntries[item.key] = item.res.value
          nextExpandedDirs.add(item.key)
        }
      }
    }

    setEntriesByNode(loadedEntries)
    setExpandedSpaces(initialExpandedSpaces)
    setExpandedDirs(nextExpandedDirs)
    setModalPhase('ready')
  }, [ctx, spaceById, store, syncedSpaces, t])

  const closeModal = useCallback(() => {
    if (saving) return
    loadSeqRef.current += 1
    searchSeqRef.current += 1
    loadedSessionRef.current = null
    backdropPointerDownRef.current = false
    setModalPhase('idle')
    store.closeAttachModal()
  }, [saving, store])

  useEffect(() => {
    if (open && syncedSpaces.length === 0) {
      loadedSessionRef.current = null
      store.closeAttachModal()
    }
  }, [open, store, syncedSpaces.length])

  useEffect(() => {
    if (!open) {
      loadedSessionRef.current = null
      return
    }
    if (syncedSpaces.length === 0) return
    if (loadedSessionRef.current === sessionId) return
    loadedSessionRef.current = sessionId
    setSearchQuery('')
    setSearchResults([])
    void loadModalData(sessionId)
  }, [loadModalData, open, sessionId, syncedSpaces.length])

  useEffect(() => {
    if (!open || syncedSpaces.length === 0 || typeof document === 'undefined') return
    const focusTarget = searchInputRef.current ?? modalRef.current
    if (focusTarget !== null && typeof focusTarget.focus === 'function') {
      focusTarget.focus()
    }
  }, [open, syncedSpaces.length])

  useEffect(() => {
    if (!open || syncedSpaces.length === 0 || typeof window === 'undefined') return
    const onKeyDown = (event: { key?: string; shiftKey?: boolean; preventDefault?: () => void }) => {
      if (event.key === 'Escape') {
        event.preventDefault?.()
        closeModal()
        return
      }
      if (event.key !== 'Tab') return
      const card = modalRef.current
      if (card === null || typeof card.querySelectorAll !== 'function') return
      const list = Array.from(card.querySelectorAll(FOCUSABLE_SELECTOR)) as FocusableLike[]
      if (list.length === 0) return
      const first = list[0]
      const last = list[list.length - 1]
      const active = (typeof document !== 'undefined' ? document.activeElement : null) as FocusableLike | null
      if (event.shiftKey) {
        if (active === first || !list.includes(active as FocusableLike)) {
          event.preventDefault?.()
          last?.focus?.()
        }
        return
      }
      if (active === last || !list.includes(active as FocusableLike)) {
        event.preventDefault?.()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [closeModal, open, syncedSpaces.length])

  useEffect(() => {
    if (!open) return
    const trimmed = searchQuery.trim()
    if (trimmed === '') {
      searchSeqRef.current += 1
      setSearchResults([])
      setSearching(false)
      return
    }
    const remote = ctx.remote.knowledge
    if (remote === undefined) return
    const seq = ++searchSeqRef.current
    setSearching(true)
    const timer = setTimeout(() => {
      void remote.searchFiles(trimmed, 50, undefined).then((res) => {
        if (seq !== searchSeqRef.current) return
        if (res.ok) {
          setSearchResults(res.value.filter(entry => entry.synced !== false && spaceByIdRef.current.has(entry.spaceId)))
        } else {
          setSearchResults([])
        }
        setSearching(false)
      }).catch(() => {
        if (seq !== searchSeqRef.current) return
        setSearchResults([])
        setSearching(false)
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [ctx, open, searchQuery, syncedSpacesKey])

  const handleScopeChange = (next: AttachScope) => {
    if (next === 'workspace' && workspacePath === undefined) return
    setScope(next)
    rememberSessionScope(sessionId, next)
  }

  const ensureDirLoaded = useCallback(async (spaceId: string, relPath: string): Promise<KnowledgeEntryItem[] | undefined> => {
    const key = nodeStorageKey(spaceId, relPath)
    const cached = entriesByNodeRef.current[key]
    if (cached !== undefined) return cached
    const remote = ctx.remote.knowledge
    if (remote === undefined) return undefined
    setLoadingDirs(prev => new Set(prev).add(key))
    try {
      const res = await remote.listEntries(spaceId, relPath)
      if (res.ok) {
        setEntriesByNode(prev => ({ ...prev, [key]: res.value }))
        return res.value
      }
      return undefined
    } catch {
      return undefined
    } finally {
      setLoadingDirs((prev) => {
        const next = new Set(prev)
        next.delete(key)
        return next
      })
    }
  }, [ctx])

  const toggleSpaceExpand = async (spaceId: string) => {
    const expanding = !expandedSpaces.has(spaceId)
    setExpandedSpaces((prev) => {
      const next = new Set(prev)
      if (next.has(spaceId)) next.delete(spaceId)
      else next.add(spaceId)
      return next
    })
    if (expanding) {
      await ensureDirLoaded(spaceId, '')
    }
  }

  const toggleDirExpand = async (spaceId: string, relPath: string) => {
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
    await ensureDirLoaded(spaceId, relPath)
  }

  const toggleNode = useCallback(async (ref: KnowledgeAttachmentRef) => {
    if (modalPhase !== 'ready') return
    const spaceMeta = spaceById.get(ref.spaceId)
    if (spaceMeta === undefined) return
    const seq = loadSeqRef.current
    setErrorMsg(null)
    const targetScope = scope
    const currentBucket = selectedByScope[targetScope]
    const currentEntries = entriesByNodeRef.current
    const missingDirs = getMissingAncestorDirsForSplit(ref, currentBucket, currentEntries)
    let mergedEntries = currentEntries
    if (missingDirs.length > 0) {
      const remote = ctx.remote.knowledge
      if (remote === undefined) {
        setErrorMsg(formatText(t, 'attach.loadFail'))
        return
      }
      const fetched = await Promise.all(missingDirs.map(async (coord) => {
        const key = nodeStorageKey(coord.spaceId, coord.relPath)
        try {
          const res = await remote.listEntries(coord.spaceId, coord.relPath)
          return { key, res }
        } catch (error) {
          return {
            key,
            res: {
              ok: false as const,
              error: { message: error instanceof Error ? error.message : formatText(t, 'attach.loadFail') },
            },
          }
        }
      }))
      if (seq !== loadSeqRef.current) return
      const failed = fetched.find(item => !item.res.ok)
      if (failed !== undefined && !failed.res.ok) {
        setErrorMsg(formatRemoteError(failed.res.error, formatText(t, 'attach.loadFail'), t))
        return
      }
      const fetchedMap: Record<string, KnowledgeEntryItem[]> = {}
      for (const item of fetched) {
        if (item.res.ok) fetchedMap[item.key] = item.res.value
      }
      setEntriesByNode(prev => ({ ...prev, ...fetchedMap }))
      mergedEntries = { ...entriesByNodeRef.current, ...fetchedMap }
    }
    if (seq !== loadSeqRef.current) return
    setSelectedByScope((prev) => ({
      ...prev,
      [targetScope]: toggleSelectionNode(prev[targetScope], ref, { id: spaceMeta.id, slug: spaceMeta.slug }, mergedEntries),
    }))
  }, [ctx, modalPhase, scope, selectedByScope, spaceById, t])

  const clearCurrentScope = () => {
    if (modalPhase !== 'ready') return
    setSelectedByScope(prev => ({ ...prev, [scope]: new Map() }))
  }

  const save = async () => {
    const remote = ctx.remote.knowledge
    if (remote === undefined || modalPhase !== 'ready' || !open) return
    loadSeqRef.current += 1
    searchSeqRef.current += 1
    setModalPhase('saving')
    setErrorMsg(null)
    let anySaved = false
    let closed = false
    try {
      const wsChanged = workspacePath !== undefined && !areAttachmentMapsEqual(initialByScope.workspace, selectedByScope.workspace)
      const sessChanged = !areAttachmentMapsEqual(initialByScope.session, selectedByScope.session)
      if (wsChanged && workspacePath !== undefined) {
        const nextWsSnapshot = new Map(selectedByScope.workspace)
        const res = await remote.setAttachments('workspace', workspacePath, [...nextWsSnapshot.values()])
        if (!res.ok) {
          setErrorMsg(formatRemoteError(res.error, formatText(t, 'browse.saveFail'), t))
          return
        }
        anySaved = true
        setInitialByScope(prev => ({ ...prev, workspace: nextWsSnapshot }))
      }
      if (sessChanged) {
        const nextSessSnapshot = new Map(selectedByScope.session)
        const res = await remote.setAttachments('session', sessionId, [...nextSessSnapshot.values()])
        if (!res.ok) {
          if (anySaved) store.notifyAttachmentsChanged()
          setErrorMsg(formatRemoteError(res.error, formatText(t, 'browse.saveFail'), t))
          return
        }
        anySaved = true
        setInitialByScope(prev => ({ ...prev, session: nextSessSnapshot }))
      }
      const nextEffective = new Set<string>()
      for (const k of selectedByScope.workspace.keys()) nextEffective.add(k)
      for (const k of selectedByScope.session.keys()) nextEffective.add(k)
      store.setEffectiveCount(sessionId, nextEffective.size)
      rememberSessionScope(sessionId, scope)
      if (anySaved) store.notifyAttachmentsChanged()
      loadedSessionRef.current = null
      backdropPointerDownRef.current = false
      closed = true
      setModalPhase('idle')
      store.closeAttachModal()
    } catch (error) {
      if (anySaved) store.notifyAttachmentsChanged()
      setErrorMsg(error instanceof Error ? error.message : formatText(t, 'browse.saveFail'))
    } finally {
      if (!closed) setModalPhase('ready')
    }
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' && searchQuery !== '') {
      event.stopPropagation()
      setSearchQuery('')
    }
  }

  if (!open || syncedSpaces.length === 0 || typeof document === 'undefined') return null

  const renderDirChildren = (space: KnowledgeSpaceState, prefix: string, depth: number) => {
    const key = nodeStorageKey(space.id, prefix)
    if (loadingDirs.has(key) && entriesByNode[key] === undefined) {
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
    const entries = entriesByNode[key]
    if (entries === undefined) return null
    if (entries.length === 0) {
      return (
        <div className="dsh_kb_treeEmpty" style={depthStyle(depth)}>
          {formatText(t, 'attach.folderEmpty')}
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
      const checkState = getNodeCheckState(ref, activeSelected)
      const dirKey = nodeStorageKey(space.id, entry.relPath)
      const isExpanded = expandedDirs.has(dirKey)
      const rowStateClass = checkState === 'checked' ? 'is-checked' : checkState === 'indeterminate' ? 'is-indeterminate' : ''

      if (entry.kind === 'directory') {
        const dirSummary = summarizeDirSelection(space.id, entry.relPath, activeSelected)
        return (
          <div key={`dir:${entry.relPath}`}>
            <div className={`dsh_kb_treeRow ${rowStateClass}`} style={depthStyle(depth)} data-kb-node={`dir:${space.id}:${entry.relPath}`}>
              <button
                type="button"
                className="dsh_kb_treeExpand"
                aria-label={isExpanded ? formatText(t, 'attach.collapse') : formatText(t, 'attach.expand')}
                aria-expanded={isExpanded}
                onClick={() => void toggleDirExpand(space.id, entry.relPath)}
              >
                <span className={`dsh_kb_treeChevron ${isExpanded ? 'is-expanded' : ''}`}>
                  <ChevronRightIcon size={14} />
                </span>
              </button>
              <TreeCheckbox
                state={checkState}
                ariaLabel={entry.name}
                nodeRef={ref}
                onToggle={toggleNode}
              />
              <button
                type="button"
                className="dsh_kb_treeMain"
                onClick={() => void toggleDirExpand(space.id, entry.relPath)}
              >
                <span className="dsh_kb_treeIcon">
                  <FolderIcon size={16} open={isExpanded} />
                </span>
                <Tooltip label={entry.relPath} side="top" className="is-flex">
                  <span className="dsh_kb_treeName">{entry.name}</span>
                </Tooltip>
              </button>
              <span className="dsh_kb_treeMeta">
                {dirSummary.wholeDir ? (
                  <span className="dsh_kb_treeTag is-selected">{formatText(t, 'attach.allSelected')}</span>
                ) : dirSummary.count > 0 ? (
                  <span className="dsh_kb_treeTag is-selected">{formatText(t, 'attach.selectedCount', { count: dirSummary.count })}</span>
                ) : null}
              </span>
            </div>
            {isExpanded && renderDirChildren(space, entry.relPath, depth + 1)}
          </div>
        )
      }

      return (
        <div
          key={`file:${entry.relPath}`}
          className={`dsh_kb_treeRow is-file ${rowStateClass}`}
          style={depthStyle(depth)}
          data-kb-node={`file:${space.id}:${entry.relPath}`}
          onClick={() => void toggleNode(ref)}
        >
          <span className="dsh_kb_treeExpandSpacer" aria-hidden="true" />
          <TreeCheckbox
            state={checkState}
            ariaLabel={entry.name}
            nodeRef={ref}
            onToggle={toggleNode}
          />
          <span className="dsh_kb_treeIcon">
            <FileIcon size={16} />
          </span>
          <Tooltip label={`${space.name}/${entry.relPath}`} side="top" className="is-flex">
            <span className="dsh_kb_treeName">{entry.name}</span>
          </Tooltip>
          <span className="dsh_kb_treeMeta">
            {entry.sizeBytes > 0 ? formatSize(entry.sizeBytes) : ''}
          </span>
        </div>
      )
    })
  }

  const renderTree = () => {
    if (loading) {
      return (
        <div className="dsh_kb_skelList" aria-busy="true">
          <div className="dsh_kb_skelRow" style={depthStyle(0)}>
            <span className="dsh_kb_skelBar is-icon" />
            <span className="dsh_kb_skelBar is-short" />
          </div>
          <div className="dsh_kb_skelRow" style={depthStyle(1)}>
            <span className="dsh_kb_skelBar is-icon" />
            <span className="dsh_kb_skelBar is-long" />
          </div>
          <div className="dsh_kb_skelRow" style={depthStyle(1)}>
            <span className="dsh_kb_skelBar is-icon" />
            <span className="dsh_kb_skelBar is-mid" />
          </div>
          <div className="dsh_kb_skelRow" style={depthStyle(0)}>
            <span className="dsh_kb_skelBar is-icon" />
            <span className="dsh_kb_skelBar is-short" />
          </div>
        </div>
      )
    }

    const trimmedQuery = searchQuery.trim()
    if (trimmedQuery !== '') {
      const q = trimmedQuery.toLowerCase()
      const matchedSpaces = syncedSpaces.filter(s => s.name.toLowerCase().includes(q) || s.slug.toLowerCase().includes(q))
      if (searching && matchedSpaces.length === 0 && searchResults.length === 0) {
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
      if (matchedSpaces.length === 0 && searchResults.length === 0) {
        return <div className="dsh_kb_emptyState">{formatText(t, 'attach.searchEmpty')}</div>
      }
      return (
        <div className="dsh_kb_treeList">
          {matchedSpaces.map((space) => {
            const ref: KnowledgeAttachmentRef = { spaceId: space.id, slug: space.slug, relPath: '', kind: 'space' }
            const checkState = getNodeCheckState(ref, activeSelected)
            const rowStateClass = checkState === 'checked' ? 'is-checked' : checkState === 'indeterminate' ? 'is-indeterminate' : ''
            return (
              <div
                key={`search-space:${space.id}`}
                className={`dsh_kb_treeRow is-space is-file ${rowStateClass}`}
                onClick={() => void toggleNode(ref)}
              >
                <TreeCheckbox state={checkState} ariaLabel={space.name} nodeRef={ref} onToggle={toggleNode} />
                <span className="dsh_kb_treeIcon"><BookIcon size={16} /></span>
                <span className="dsh_kb_treeName">{space.name}</span>
                <span className="dsh_kb_treeSub">{space.slug}</span>
                <span className="dsh_kb_treeMeta">
                  {checkState === 'checked' ? (
                    <span className="dsh_kb_treeTag is-selected">{formatText(t, 'attach.allSelected')}</span>
                  ) : formatText(t, 'attach.fileCount', { count: space.fileCount })}
                </span>
              </div>
            )
          })}
          {searchResults.map((entry) => {
            const space = spaceById.get(entry.spaceId)
            const spaceName = space?.name ?? entry.slug
            const ref: KnowledgeAttachmentRef = {
              spaceId: entry.spaceId,
              slug: entry.slug,
              relPath: entry.relPath,
              kind: 'file',
            }
            const checkState = getNodeCheckState(ref, activeSelected)
            const parentDir = parentDirOf(entry.relPath)
            const crumb = parentDir !== '' ? `${spaceName} / ${parentDir}` : spaceName
            const rowStateClass = checkState === 'checked' ? 'is-checked' : ''
            return (
              <div
                key={`search-file:${attachmentKey(ref)}`}
                className={`dsh_kb_treeRow is-file ${rowStateClass}`}
                onClick={() => void toggleNode(ref)}
              >
                <TreeCheckbox state={checkState} ariaLabel={entry.name} nodeRef={ref} onToggle={toggleNode} />
                <span className="dsh_kb_treeIcon"><FileIcon size={16} /></span>
                <div className="dsh_kb_searchText">
                  <Tooltip label={`${spaceName}/${entry.relPath}`} side="top" className="is-block">
                    <span className="dsh_kb_treeName">{entry.name}</span>
                  </Tooltip>
                  <Tooltip label={crumb} side="top" className="is-block">
                    <span className="dsh_kb_treeSub">{crumb}</span>
                  </Tooltip>
                </div>
                <span className="dsh_kb_treeMeta">
                  {entry.sizeBytes > 0 ? formatSize(entry.sizeBytes) : ''}
                </span>
              </div>
            )
          })}
        </div>
      )
    }

    return (
      <div className="dsh_kb_treeList">
        {syncedSpaces.map((space) => {
          const spaceRef: KnowledgeAttachmentRef = { spaceId: space.id, slug: space.slug, relPath: '', kind: 'space' }
          const checkState = getNodeCheckState(spaceRef, activeSelected)
          const isExpanded = expandedSpaces.has(space.id)
          const summary = summarizeSpaceSelection(space.id, activeSelected)
          const rowStateClass = checkState === 'checked' ? 'is-checked' : checkState === 'indeterminate' ? 'is-indeterminate' : ''
          return (
            <div key={space.id}>
              <div className={`dsh_kb_treeRow is-space ${rowStateClass}`} style={depthStyle(0)} data-kb-node={`space:${space.id}`}>
                <button
                  type="button"
                  className="dsh_kb_treeExpand"
                  aria-label={isExpanded ? formatText(t, 'attach.collapse') : formatText(t, 'attach.expand')}
                  aria-expanded={isExpanded}
                  onClick={() => toggleSpaceExpand(space.id)}
                >
                  <span className={`dsh_kb_treeChevron ${isExpanded ? 'is-expanded' : ''}`}>
                    <ChevronRightIcon size={14} />
                  </span>
                </button>
                <TreeCheckbox
                  state={checkState}
                  ariaLabel={space.name}
                  nodeRef={spaceRef}
                  onToggle={toggleNode}
                />
                <button
                  type="button"
                  className="dsh_kb_treeMain"
                  onClick={() => toggleSpaceExpand(space.id)}
                >
                  <span className="dsh_kb_treeIcon"><BookIcon size={16} /></span>
                  <span className="dsh_kb_treeName">{space.name}</span>
                  <span className="dsh_kb_treeSub">{space.slug}</span>
                </button>
                <span className="dsh_kb_treeMeta">
                  {summary.wholeSpace ? (
                    <span className="dsh_kb_treeTag is-selected">{formatText(t, 'attach.allSelected')}</span>
                  ) : summary.count > 0 ? (
                    <span className="dsh_kb_treeTag is-selected">{formatText(t, 'attach.selectedCount', { count: summary.count })}</span>
                  ) : (
                    formatText(t, 'attach.fileCount', { count: space.fileCount })
                  )}
                </span>
              </div>
              {isExpanded && renderDirChildren(space, '', 1)}
            </div>
          )
        })}
      </div>
    )
  }

  const wsCount = selectedByScope.workspace.size
  const sessCount = selectedByScope.session.size
  const summaryParts: string[] = []
  if (wsCount > 0) summaryParts.push(formatText(t, 'attach.summaryWorkspace', { count: wsCount }))
  if (sessCount > 0) summaryParts.push(formatText(t, 'attach.summarySession', { count: sessCount }))
  const footerSummary = summaryParts.length > 0 ? summaryParts.join(' · ') : formatText(t, 'attach.summaryEmpty')

  return createPortal(
    <div
      className="dsh_kb_modalBackdrop"
      role="presentation"
      onPointerDown={(e) => {
        backdropPointerDownRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (backdropPointerDownRef.current && e.target === e.currentTarget) closeModal()
        backdropPointerDownRef.current = false
      }}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="dsh_kb_modalCard"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dsh_kb_modalHeader">
          <div className="dsh_kb_modalTitleWrap">
            <h2 id={titleId} className="dsh_kb_modalTitle">{formatText(t, 'attach.title')}</h2>
            <p className="dsh_kb_modalSubtitle">{formatText(t, 'attach.subtitle')}</p>
          </div>
          <button
            type="button"
            className="dsh_kb_iconClose"
            aria-label={formatText(t, 'attach.close')}
            disabled={saving}
            onClick={closeModal}
          >
            <CloseIcon size={14} />
          </button>
        </div>

        <div className="dsh_kb_modalControls">
          <div className="dsh_kb_scopeBar">
            <div className="dsh_kb_segmented" role="tablist" aria-label={formatText(t, 'attach.title')}>
              <Tooltip label={workspacePath === undefined ? formatText(t, 'attach.workspaceUnavailable') : ''} side="bottom" wrapperRole="presentation">
                <button
                  type="button"
                  role="tab"
                  className="dsh_kb_segTab"
                  aria-selected={scope === 'workspace'}
                  disabled={workspacePath === undefined}
                  onClick={() => handleScopeChange('workspace')}
                >
                  <span>{formatText(t, 'attach.scope.workspace')}</span>
                  {wsCount > 0 && <span className="dsh_kb_segCount">{wsCount}</span>}
                </button>
              </Tooltip>
              <button
                type="button"
                role="tab"
                className="dsh_kb_segTab"
                aria-selected={scope === 'session'}
                onClick={() => handleScopeChange('session')}
              >
                <span>{formatText(t, 'attach.scope.session')}</span>
                {sessCount > 0 && <span className="dsh_kb_segCount">{sessCount}</span>}
              </button>
            </div>
            {activeSelected.size > 0 && (
              <button type="button" className="dsh_kb_clearBtn" onClick={clearCurrentScope}>
                {formatText(t, 'attach.clearScope')}
              </button>
            )}
          </div>

          <div className="dsh_kb_searchWrap">
            <span className="dsh_kb_searchIcon" aria-hidden="true">
              <SearchIcon size={14} />
            </span>
            <input
              ref={searchInputRef}
              type="text"
              className="dsh_kb_searchInput"
              value={searchQuery}
              placeholder={formatText(t, 'attach.searchPlaceholder')}
              aria-label={formatText(t, 'attach.searchPlaceholder')}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={onSearchKeyDown}
            />
            {searchQuery !== '' && (
              <button
                type="button"
                className="dsh_kb_searchClear"
                aria-label={formatText(t, 'attach.clearSearch')}
                onClick={() => setSearchQuery('')}
              >
                <CloseIcon size={12} />
              </button>
            )}
          </div>
        </div>

        {errorMsg !== null && (
          <div className="dsh_kb_inlineError" role="alert">
            <span className="dsh_kb_inlineErrorText">{errorMsg}</span>
            {retryLoadNeeded && (
              <button type="button" className="dsh_kb_retryBtn" onClick={() => void loadModalData(sessionId)}>
                {formatText(t, 'attach.retry')}
              </button>
            )}
          </div>
        )}

        <div className="dsh_kb_treeScroll">
          {renderTree()}
        </div>

        <div className="dsh_kb_modalFooter">
          <span className="dsh_kb_footerSummary">{footerSummary}</span>
          <div className="dsh_kb_modalActions">
            <button
              type="button"
              className="dsh_kb_actionBtn is-outline"
              disabled={saving}
              onClick={closeModal}
            >
              {formatText(t, 'attach.cancel')}
            </button>
            <button
              type="button"
              className="dsh_kb_actionBtn is-primary"
              disabled={modalPhase !== 'ready'}
              onClick={() => void save()}
            >
              {saving ? formatText(t, 'attach.saving') : formatText(t, 'attach.save')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
