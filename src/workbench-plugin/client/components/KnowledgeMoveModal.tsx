import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { SearchIcon } from '../icons.tsx'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeDocument,
  WorkbenchKnowledgeSpace,
} from '../types.ts'
import { filterTabbableElements } from './ConfirmModal.tsx'
import {
  buildWorkbenchKbTree,
  canMaintainWorkbenchPath,
  canManageWorkbenchFolderEntry,
  normalizeKbPrefix,
  type WorkbenchKbTreeNode,
} from './KnowledgeTab.tsx'
import { SelectMenu } from './SelectMenu.tsx'
import { Tooltip } from './Tooltip.tsx'

export type WorkbenchKbMoveTarget =
  | { kind: 'doc'; docId: string; fromPath: string; name: string; expectedVersion?: number; expectedRevision?: number }
  | { kind: 'folder'; fromPath: string; name: string }

export interface WorkbenchKbMoveResult {
  kind: 'doc' | 'folder'
  fromPath: string
  toPath: string
  targetSpaceId: string
  targetSpaceName: string
  crossSpace: boolean
}

export interface KnowledgeMoveModalProps {
  target: WorkbenchKbMoveTarget | null
  sourceSpace: WorkbenchKnowledgeSpace | null
  sourceDocs: readonly WorkbenchKnowledgeDocument[]
  spaces: readonly WorkbenchKnowledgeSpace[]
  actions?: WorkbenchKnowledgeActions
  t: TranslateFn
  onClose: () => void
  onMoved: (result: WorkbenchKbMoveResult) => void
  onConflict?: (message: string) => void
}

export type MoveDestinationBlockReason =
  | 'same_location'
  | 'self_subtree'
  | 'not_writable'
  | 'name_conflict'

export interface MoveDestinationEvaluation {
  destinationPath: string
  crossSpace: boolean
  canSubmit: boolean
  reason?: MoveDestinationBlockReason
}

const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const WINDOWS_INVALID_SEG_RE = /[<>:"|?*\\/]/
const WINDOWS_RESERVED_SEG_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\..*)?)?$/i

function hasControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function validateSingleSegmentName(raw: string): 'empty' | 'invalid' | null {
  const trimmed = raw.trim()
  if (trimmed === '') return 'empty'
  if (
    trimmed === '.'
    || trimmed === '..'
    || trimmed.endsWith('.')
    || WINDOWS_INVALID_SEG_RE.test(trimmed)
    || WINDOWS_RESERVED_SEG_RE.test(trimmed)
    || hasControlChar(trimmed)
  ) {
    return 'invalid'
  }
  return null
}

function isSameOrDescendant(candidateLower: string, folderLower: string): boolean {
  if (folderLower === '') return true
  return candidateLower === folderLower || candidateLower.startsWith(`${folderLower}/`)
}

export function isWorkbenchSpaceWritable(space: WorkbenchKnowledgeSpace): boolean {
  return space.isManager === true
    || space.permission === 'maintain'
    || (space.maintainPrefixes?.length ?? 0) > 0
}

function buildInitialExpandedSet(
  space: WorkbenchKnowledgeSpace | null | undefined,
  initialParent = '',
): Set<string> {
  const nextExpanded = new Set<string>([''])
  if (initialParent !== '') {
    const parts = initialParent.split('/').filter(Boolean)
    for (let i = 0; i < parts.length; i += 1) {
      nextExpanded.add(parts.slice(0, i + 1).join('/'))
    }
  }
  for (const raw of space?.maintainPrefixes ?? []) {
    const clean = raw.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
    if (clean === '') continue
    const parts = clean.split('/').filter(Boolean)
    for (let i = 1; i < parts.length; i += 1) {
      nextExpanded.add(parts.slice(0, i).join('/'))
    }
  }
  return nextExpanded
}

export function evaluateMoveDestination(params: {
  target: WorkbenchKbMoveTarget
  sourceSpaceId: string
  targetSpace: WorkbenchKnowledgeSpace | null
  targetFolder: string
  targetDocs: readonly WorkbenchKnowledgeDocument[]
  targetFolders: readonly string[]
}): MoveDestinationEvaluation {
  const cleanFolder = params.targetFolder.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  const destinationPath = cleanFolder === '' ? params.target.name : `${cleanFolder}/${params.target.name}`
  const crossSpace = params.targetSpace !== null && params.targetSpace.id !== params.sourceSpaceId

  if (params.targetSpace === null) {
    return { destinationPath, crossSpace: false, canSubmit: false, reason: 'not_writable' }
  }

  const destLower = destinationPath.toLowerCase()
  const fromLower = params.target.fromPath.toLowerCase()
  const folderLower = cleanFolder.toLowerCase()

  if (!crossSpace && params.target.kind === 'folder' && isSameOrDescendant(folderLower, fromLower)) {
    return { destinationPath, crossSpace, canSubmit: false, reason: 'self_subtree' }
  }

  if (!crossSpace && destLower === fromLower) {
    return { destinationPath, crossSpace, canSubmit: false, reason: 'same_location' }
  }

  const knownFilePaths = new Set(params.targetDocs.map(doc => normalizeKbPrefix(doc.relPath)))
  const destWritable = params.target.kind === 'folder'
    ? canManageWorkbenchFolderEntry(params.targetSpace, destinationPath, knownFilePaths)
    : canMaintainWorkbenchPath(params.targetSpace, destinationPath, knownFilePaths)
  if (!destWritable) {
    return { destinationPath, crossSpace, canSubmit: false, reason: 'not_writable' }
  }

  const allFolderLowers = new Set<string>()
  for (const folder of params.targetFolders) {
    const clean = normalizeKbPrefix(folder)
    if (clean === '') continue
    const parts = clean.split('/')
    for (let i = 0; i < parts.length; i += 1) {
      allFolderLowers.add(parts.slice(0, i + 1).join('/'))
    }
  }
  for (const doc of params.targetDocs) {
    const clean = normalizeKbPrefix(doc.relPath)
    const parts = clean.split('/')
    for (let i = 0; i < parts.length - 1; i += 1) {
      allFolderLowers.add(parts.slice(0, i + 1).join('/'))
    }
  }

  const excludeSameSpaceDoc = (doc: WorkbenchKnowledgeDocument): boolean => (
    !crossSpace && params.target.kind === 'doc' && doc.id === params.target.docId
  )
  const excludeSameSpaceSubtree = (pathLower: string): boolean => (
    !crossSpace && params.target.kind === 'folder' && isSameOrDescendant(pathLower, fromLower)
  )

  for (const doc of params.targetDocs) {
    if (excludeSameSpaceDoc(doc)) continue
    const docLower = normalizeKbPrefix(doc.relPath)
    if (excludeSameSpaceSubtree(docLower)) continue
    if (docLower === destLower || docLower.startsWith(`${destLower}/`) || destLower.startsWith(`${docLower}/`)) {
      return { destinationPath, crossSpace, canSubmit: false, reason: 'name_conflict' }
    }
  }

  for (const existingFolderLower of allFolderLowers) {
    if (excludeSameSpaceSubtree(existingFolderLower)) continue
    if (existingFolderLower === destLower || existingFolderLower.startsWith(`${destLower}/`)) {
      return { destinationPath, crossSpace, canSubmit: false, reason: 'name_conflict' }
    }
  }

  return { destinationPath, crossSpace, canSubmit: true }
}

function CloseGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

function FolderGlyph({ open }: { open?: boolean }) {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {open
        ? <>
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3z" />
            <path d="M3 10h18l-1.5 8a2 2 0 0 1-2 1.6H6.5a2 2 0 0 1-2-1.6z" />
          </>
        : <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />}
    </svg>
  )
}

function ChevronGlyph({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={expanded ? 'dsh_wb_kb_chev is-open' : 'dsh_wb_kb_chev'}
      aria-hidden="true"
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  )
}

export function KnowledgeMoveModal({
  target,
  sourceSpace,
  sourceDocs,
  spaces,
  actions,
  t,
  onClose,
  onMoved,
  onConflict,
}: KnowledgeMoveModalProps) {
  const writableSpaces = useMemo(
    () => spaces.filter(isWorkbenchSpaceWritable),
    [spaces],
  )
  const [targetSpaceId, setTargetSpaceId] = useState<string>('')
  const [selectedFolder, setSelectedFolder] = useState<string>('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [filterQuery, setFilterQuery] = useState('')
  const [treeLoading, setTreeLoading] = useState(false)
  const [treeError, setTreeError] = useState<string | null>(null)
  const [treeCache, setTreeCache] = useState<Record<string, { docs: WorkbenchKnowledgeDocument[]; folders: string[] }>>({})
  const [creatingSubfolder, setCreatingSubfolder] = useState(false)
  const [newSubfolderName, setNewSubfolderName] = useState('')
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const cardRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const backdropPointerDownRef = useRef(false)
  const loadSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const busyRef = useRef(false)
  busyRef.current = submitting || creatingBusy

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const targetKey = target === null || sourceSpace === null
    ? null
    : `${sourceSpace.id}\0${target.kind}\0${target.fromPath}`

  const loadTargetSpaceTree = useCallback(async (spaceId: string, force = false) => {
    if (actions === undefined) return
    const seq = (loadSeqRef.current ?? 0) + 1
    loadSeqRef.current = seq
    setTreeLoading(true)
    setTreeError(null)
    try {
      const targetSpaceObj = spaces.find(s => s.id === spaceId)
      if (!force && sourceSpace !== null && spaceId === sourceSpace.id) {
        const cached = {
          docs: [...sourceDocs],
          folders: [...(sourceSpace.folders ?? [])],
        }
        if (mountedRef.current && loadSeqRef.current === seq) {
          setTreeCache(prev => ({ ...prev, [spaceId]: cached }))
          setTreeLoading(false)
        }
        return
      }
      if (actions.listSpaceTree !== undefined) {
        const res = await actions.listSpaceTree(spaceId)
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        if (!res.ok) {
          setTreeError(res.error ?? t('wb.kb.loadDocsFail'))
          setTreeLoading(false)
          return
        }
        setTreeCache(prev => ({
          ...prev,
          [spaceId]: { docs: res.documents ?? [], folders: res.folders ?? [] },
        }))
        setTreeLoading(false)
        return
      }
      const docsRes = await actions.listSpaceDocuments(spaceId)
      if (!mountedRef.current || loadSeqRef.current !== seq) return
      if (!docsRes.ok) {
        setTreeError(docsRes.error ?? t('wb.kb.loadDocsFail'))
        setTreeLoading(false)
        return
      }
      setTreeCache(prev => ({
        ...prev,
        [spaceId]: { docs: docsRes.documents ?? [], folders: [...(targetSpaceObj?.folders ?? [])] },
      }))
      setTreeLoading(false)
    } catch (error) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return
      setTreeError(error instanceof Error ? error.message : t('wb.kb.loadDocsFail'))
      setTreeLoading(false)
    }
  }, [actions, sourceDocs, sourceSpace, spaces, t])

  const newSubfolderInputRef = useRef<HTMLInputElement | null>(null)
  const targetRef = useRef(target)
  targetRef.current = target
  const sourceSpaceRef = useRef(sourceSpace)
  sourceSpaceRef.current = sourceSpace
  const sourceDocsRef = useRef(sourceDocs)
  sourceDocsRef.current = sourceDocs

  useEffect(() => {
    loadSeqRef.current = (loadSeqRef.current ?? 0) + 1
    setTreeLoading(false)
    setTreeError(null)
    const curTarget = targetRef.current
    const curSource = sourceSpaceRef.current
    if (targetKey === null || curTarget === null || curSource === null) return
    const initialParent = curTarget.fromPath.includes('/')
      ? curTarget.fromPath.slice(0, curTarget.fromPath.lastIndexOf('/'))
      : ''
    setTargetSpaceId(curSource.id)
    setSelectedFolder(initialParent)
    setExpanded(buildInitialExpandedSet(curSource, initialParent))
    setFilterQuery('')
    setCreatingSubfolder(false)
    setNewSubfolderName('')
    setErrorMsg(null)
    setTreeCache({
      [curSource.id]: {
        docs: [...(sourceDocsRef.current ?? [])],
        folders: [...(curSource.folders ?? [])],
      },
    })
  }, [targetKey])

  useEffect(() => {
    if (creatingSubfolder) {
      newSubfolderInputRef.current?.focus()
    }
  }, [creatingSubfolder])

  useEffect(() => {
    if (targetKey === null || typeof document === 'undefined') return undefined
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const container = cardRef.current
    if (container !== null) {
      const autofocus = container.querySelector('[data-modal-autofocus]')
        ?? container.querySelector(MODAL_FOCUSABLE_SELECTOR)
      if (autofocus instanceof HTMLElement) autofocus.focus()
      else container.focus()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (busyRef.current) return
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== 'Tab') return
      const card = cardRef.current
      if (card === null) return
      const focusables = filterTabbableElements(Array.from(card.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR)))
      if (focusables.length === 0) {
        event.preventDefault()
        card.focus()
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
    if (typeof window !== 'undefined') window.addEventListener('keydown', onKeyDown)
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeyDown)
      if (previousFocus !== null && previousFocus.isConnected) previousFocus.focus()
    }
  }, [onClose, targetKey])

  const targetSpace = useMemo(
    () => writableSpaces.find(s => s.id === targetSpaceId) ?? sourceSpace,
    [sourceSpace, targetSpaceId, writableSpaces],
  )
  const targetEntry = targetSpace !== null ? treeCache[targetSpace.id] : undefined
  const targetDocs = useMemo(
    () => targetEntry?.docs ?? (targetSpace !== null && sourceSpace !== null && targetSpace.id === sourceSpace.id ? sourceDocs : []),
    [sourceDocs, sourceSpace, targetEntry, targetSpace],
  )
  const targetFolders = useMemo(
    () => targetEntry?.folders ?? (targetSpace?.folders ?? []),
    [targetEntry, targetSpace],
  )
  const targetTree = useMemo(
    () => buildWorkbenchKbTree(targetDocs, targetFolders),
    [targetDocs, targetFolders],
  )
  const targetKnownFilePaths = useMemo(
    () => new Set(targetDocs.map(doc => normalizeKbPrefix(doc.relPath))),
    [targetDocs],
  )

  const filterLower = filterQuery.trim().toLowerCase()
  const visibleFolderPaths = useMemo(() => {
    if (filterLower === '') return null
    const matched = new Set<string>([''])
    const visit = (node: WorkbenchKbTreeNode): boolean => {
      const selfHit = node.path !== '' && (node.name.toLowerCase().includes(filterLower) || node.path.toLowerCase().includes(filterLower))
      let childHit = false
      for (const child of node.children) {
        if (visit(child)) childHit = true
      }
      if (selfHit || childHit) {
        matched.add(node.path)
        return true
      }
      return false
    }
    visit(targetTree.root)
    return matched
  }, [filterLower, targetTree])

  const evaluation = useMemo(() => {
    if (target === null || sourceSpace === null) return null
    return evaluateMoveDestination({
      target,
      sourceSpaceId: sourceSpace.id,
      targetSpace,
      targetFolder: selectedFolder,
      targetDocs,
      targetFolders,
    })
  }, [selectedFolder, sourceSpace, target, targetDocs, targetFolders, targetSpace])

  const spaceOptions = useMemo(
    () => writableSpaces.map((sp) => ({
      value: sp.id,
      label: `${sp.name} (${sp.spaceType === 'project' ? t('wb.kb.spaceType.project') : t('wb.kb.spaceType.department')})`,
    })),
    [t, writableSpaces],
  )

  const handleSpaceChange = useCallback((nextSpaceId: string) => {
    if (nextSpaceId === targetSpaceId) return
    const nextSpace = writableSpaces.find(s => s.id === nextSpaceId) ?? null
    setTargetSpaceId(nextSpaceId)
    setSelectedFolder('')
    setExpanded(buildInitialExpandedSet(nextSpace))
    setFilterQuery('')
    setCreatingSubfolder(false)
    setNewSubfolderName('')
    setErrorMsg(null)
    if (treeCache[nextSpaceId] === undefined) {
      void loadTargetSpaceTree(nextSpaceId, false)
    } else {
      loadSeqRef.current = (loadSeqRef.current ?? 0) + 1
      setTreeLoading(false)
      setTreeError(null)
    }
  }, [loadTargetSpaceTree, targetSpaceId, treeCache, writableSpaces])

  if (target === null || sourceSpace === null) return null

  const canCreateInSelected = targetSpace !== null
    && actions?.createFolder !== undefined
    && canMaintainWorkbenchPath(
      targetSpace,
      selectedFolder === '' ? '.folder-probe' : `${selectedFolder}/.folder-probe`,
      targetKnownFilePaths,
    )

  const isFolderDisabled = (folderPath: string): 'self' | 'readonly' | null => {
    if (targetSpace === null) return 'readonly'
    if (target.kind === 'folder' && targetSpace.id === sourceSpace.id) {
      if (isSameOrDescendant(folderPath.toLowerCase(), target.fromPath.toLowerCase())) {
        return 'self'
      }
    }
    const probe = folderPath === '' ? target.name : `${folderPath}/${target.name}`
    const destWritable = target.kind === 'folder'
      ? canManageWorkbenchFolderEntry(targetSpace, probe, targetKnownFilePaths)
      : canMaintainWorkbenchPath(targetSpace, probe, targetKnownFilePaths)
    if (!destWritable) {
      return 'readonly'
    }
    return null
  }

  const toggleExpand = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const handleCreateSubfolder = async () => {
    if (targetSpace === null || actions?.createFolder === undefined || creatingBusy) return
    const segErr = validateSingleSegmentName(newSubfolderName)
    if (segErr !== null) {
      setErrorMsg(segErr === 'empty' ? t('wb.kb.renameEmpty') : t('wb.kb.renameInvalidChar'))
      return
    }
    const seg = newSubfolderName.trim()
    const fullPath = selectedFolder === '' ? seg : `${selectedFolder}/${seg}`
    const seq = loadSeqRef.current
    setCreatingBusy(true)
    setErrorMsg(null)
    try {
      const res = await actions.createFolder(targetSpace.id, fullPath)
      if (!mountedRef.current || loadSeqRef.current !== seq) return
      if (!res.ok) {
        setErrorMsg(res.error ?? t('wb.kb.folderCreateFail'))
        return
      }
      const createdPath = res.path ?? fullPath
      setTreeCache(prev => {
        const cur = prev[targetSpace.id] ?? { docs: [...targetDocs], folders: [...targetFolders] }
        const mergedFolders = [...new Set([...cur.folders, createdPath])]
        return { ...prev, [targetSpace.id]: { docs: cur.docs, folders: mergedFolders } }
      })
      setExpanded(prev => {
        const next = new Set(prev)
        next.add('')
        for (const anc of targetTree.ancestorPaths(createdPath)) next.add(anc)
        next.add(createdPath)
        return next
      })
      setSelectedFolder(createdPath)
      setCreatingSubfolder(false)
      setNewSubfolderName('')
    } catch (error) {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setErrorMsg(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current) setCreatingBusy(false)
    }
  }

  const handleSubmit = async () => {
    if (evaluation === null || !evaluation.canSubmit || targetSpace === null || submitting) return
    const seq = loadSeqRef.current
    setSubmitting(true)
    setErrorMsg(null)
    try {
      const nextTargetSpaceId = targetSpace.id !== sourceSpace.id ? targetSpace.id : undefined
      const expected = target.kind === 'doc' && (target.expectedVersion !== undefined || target.expectedRevision !== undefined)
        ? {
            ...(target.expectedVersion !== undefined ? { expectedVersion: target.expectedVersion } : {}),
            ...(target.expectedRevision !== undefined ? { expectedRevision: target.expectedRevision } : {}),
          }
        : undefined
      const res = target.kind === 'folder'
        ? await actions?.renameFolder?.(sourceSpace.id, target.fromPath, evaluation.destinationPath, nextTargetSpaceId)
        : await actions?.moveDocument?.(sourceSpace.id, target.docId, evaluation.destinationPath, nextTargetSpaceId, expected)
      if (!mountedRef.current || loadSeqRef.current !== seq) return
      if (res === undefined || !res.ok) {
        if (res?.errorCode === 'kb_version_conflict') {
          await actions?.syncNow()
          if (!mountedRef.current || loadSeqRef.current !== seq) return
          if (onConflict !== undefined) {
            onConflict(res.error ?? t('wb.kb.err.versionConflict'))
            return
          }
        }
        setErrorMsg(res?.error ?? t('wb.kb.opFail'))
        return
      }
      onMoved({
        kind: target.kind,
        fromPath: target.fromPath,
        toPath: evaluation.destinationPath,
        targetSpaceId: targetSpace.id,
        targetSpaceName: targetSpace.name,
        crossSpace: evaluation.crossSpace,
      })
    } catch (error) {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setErrorMsg(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }

  const renderTreeRows = (node: WorkbenchKbTreeNode): ReactNode[] => {
    if (visibleFolderPaths !== null && !visibleFolderPaths.has(node.path)) return []
    const isRoot = node.path === ''
    const hasChildren = node.children.some(child => visibleFolderPaths === null || visibleFolderPaths.has(child.path))
    const isExpanded = isRoot || filterLower !== '' || expanded.has(node.path)
    const isSelected = selectedFolder === node.path
    const disabledKind = isFolderDisabled(node.path)
    const canBrowseOnly = disabledKind === 'readonly' && hasChildren
    const isInteractive = disabledKind === null || canBrowseOnly
    const label = isRoot ? t('wb.kb.root') : node.name
    const rows: ReactNode[] = [
      <div
        key={`move-tree:${node.path || 'root'}`}
        role="treeitem"
        aria-selected={isSelected ? 'true' : 'false'}
        aria-expanded={hasChildren ? (isExpanded ? 'true' : 'false') : undefined}
        aria-disabled={disabledKind !== null ? 'true' : undefined}
        tabIndex={isInteractive ? 0 : -1}
        className={`dsh_wb_kb_treeRow ${isSelected ? 'is-active' : ''} ${disabledKind !== null ? 'is-disabled' : ''}`}
        onClick={() => {
          if (disabledKind === null) {
            setSelectedFolder(node.path)
            setErrorMsg(null)
            if (hasChildren && !expanded.has(node.path)) toggleExpand(node.path)
            return
          }
          if (canBrowseOnly && !isRoot) {
            toggleExpand(node.path)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            if (disabledKind === null) {
              setSelectedFolder(node.path)
              setErrorMsg(null)
            } else if (canBrowseOnly && !isRoot) {
              toggleExpand(node.path)
            }
          } else if (e.key === 'ArrowRight' && hasChildren && !isExpanded) {
            e.preventDefault()
            toggleExpand(node.path)
          } else if (e.key === 'ArrowLeft' && hasChildren && isExpanded && !isRoot) {
            e.preventDefault()
            toggleExpand(node.path)
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const container = treeRef.current
            if (container === null) return
            const items = Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]:not([tabindex="-1"])'))
            const idx = items.indexOf(e.currentTarget)
            if (idx < 0) return
            e.preventDefault()
            const next = e.key === 'ArrowDown' ? items[idx + 1] : items[idx - 1]
            next?.focus()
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
        {disabledKind === 'readonly' && (
          <span className="dsh_wb_kb_treeHint">{t('wb.kb.role.read')}</span>
        )}
        {disabledKind === 'self' && (
          <span className="dsh_wb_kb_treeHint">{t('wb.kb.moveCurrentTag')}</span>
        )}
      </div>,
    ]
    if (hasChildren && isExpanded) {
      for (const child of node.children) {
        rows.push(...renderTreeRows(child))
      }
    }
    return rows
  }

  const blockReasonText = evaluation?.reason === 'same_location'
    ? t('wb.kb.moveSameLocation')
    : evaluation?.reason === 'self_subtree'
      ? t('wb.kb.moveIntoSelf')
      : evaluation?.reason === 'not_writable'
        ? t('wb.kb.moveNotWritable')
        : evaluation?.reason === 'name_conflict'
          ? t('wb.kb.moveNameConflict')
          : null

  const newSubfolderErr = newSubfolderName.trim() !== '' ? validateSingleSegmentName(newSubfolderName) : null

  return (
    <div
      className="dsh_wb_modalBackdrop"
      role="presentation"
      onPointerDown={(e) => {
        backdropPointerDownRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (backdropPointerDownRef.current && e.target === e.currentTarget && !busyRef.current) {
          onClose()
        }
        backdropPointerDownRef.current = false
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dsh-wb-kb-move-title"
        className="dsh_wb_modalCard dsh_wb_kb_dialog dsh_wb_kb_moveModal"
        onClick={(e) => { e.stopPropagation() }}
      >
        <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
          <div className="dsh_wb_kb_modalTitleWrap">
            <h3 id="dsh-wb-kb-move-title" className="dsh_wb_modalTitle">
              {target.kind === 'folder' ? t('wb.kb.moveFolderTitle') : t('wb.kb.moveDocOnlyTitle')}
            </h3>
            <span className="dsh_wb_kb_modalSub dsh_wb_mono">
              {sourceSpace.name} / {target.fromPath}
            </span>
          </div>
          <Tooltip label={t('wb.kb.close')}>
            <button
              type="button"
              className="dsh_wb_kb_iconClose"
              aria-label={t('wb.kb.close')}
              disabled={submitting || creatingBusy}
              onClick={onClose}
            >
              <CloseGlyph />
            </button>
          </Tooltip>
        </div>

        <div className="dsh_wb_modalBody dsh_wb_kb_moveBody">
          {writableSpaces.length > 1 ? (
            <div className="dsh_wb_fieldCol">
              <label htmlFor="dsh-wb-kb-move-space">{t('wb.kb.moveTargetSpace')}</label>
              <SelectMenu
                id="dsh-wb-kb-move-space"
                ariaLabel={t('wb.kb.moveTargetSpace')}
                value={targetSpace?.id ?? sourceSpace.id}
                disabled={submitting || creatingBusy}
                options={spaceOptions}
                onChange={handleSpaceChange}
              />
            </div>
          ) : (
            <div className="dsh_wb_kb_moveSpaceReadonly">
              <span className="dsh_wb_kb_moveLabel">{t('wb.kb.moveTargetSpace')}</span>
              <span className="dsh_wb_kb_moveSpaceName">{sourceSpace.name}</span>
            </div>
          )}

          <div className="dsh_wb_kb_moveTreeTools">
            <div className="dsh_wb_searchWrap dsh_wb_kb_moveSearch">
              <span className="dsh_wb_searchIcon"><SearchIcon size={14} /></span>
              <input
                type="search"
                className="dsh_wb_input has-icon"
                value={filterQuery}
                placeholder={t('wb.kb.moveSearchPlaceholder')}
                aria-label={t('wb.kb.moveSearchPlaceholder')}
                data-modal-autofocus="true"
                onChange={(e) => { setFilterQuery(e.target.value) }}
              />
            </div>
            {canCreateInSelected && (
              <button
                type="button"
                className="dsh_wb_btn"
                disabled={submitting || creatingBusy}
                onClick={() => {
                  setCreatingSubfolder(prev => !prev)
                  setNewSubfolderName('')
                  setErrorMsg(null)
                }}
              >
                {t('wb.kb.newFolder')}
              </button>
            )}
          </div>

          {creatingSubfolder && canCreateInSelected && (
            <div className="dsh_wb_kb_moveCreateRow">
              <input
                ref={newSubfolderInputRef}
                type="text"
                className="dsh_wb_input"
                value={newSubfolderName}
                placeholder={t('wb.kb.moveNewSubfolderPlaceholder')}
                aria-label={t('wb.kb.moveNewSubfolderPlaceholder')}
                disabled={creatingBusy}
                onChange={(e) => {
                  setNewSubfolderName(e.target.value)
                  setErrorMsg(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void handleCreateSubfolder()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setCreatingSubfolder(false)
                    setNewSubfolderName('')
                  }
                }}
              />
              <button
                type="button"
                className="dsh_wb_btn"
                disabled={creatingBusy || newSubfolderName.trim() === '' || newSubfolderErr !== null}
                onClick={() => { void handleCreateSubfolder() }}
              >
                {t('wb.kb.create')}
              </button>
              <button
                type="button"
                className="dsh_wb_btn"
                disabled={creatingBusy}
                onClick={() => {
                  setCreatingSubfolder(false)
                  setNewSubfolderName('')
                }}
              >
                {t('wb.kb.cancel')}
              </button>
            </div>
          )}

          <div className="dsh_wb_kb_moveTreeBox">
            {treeLoading ? (
              <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
            ) : treeError !== null ? (
              <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
                <span>{treeError}</span>
                <button
                  type="button"
                  className="dsh_wb_btn"
                  onClick={() => { if (targetSpace !== null) void loadTargetSpaceTree(targetSpace.id, true) }}
                >
                  {t('wb.kb.retry')}
                </button>
              </div>
            ) : (
              <div
                ref={treeRef}
                className="dsh_wb_kb_tree"
                role="tree"
                aria-label={t('wb.kb.moveTargetFolder')}
              >
                {renderTreeRows(targetTree.root)}
              </div>
            )}
          </div>

          <div className="dsh_wb_kb_movePreview">
            <span className="dsh_wb_kb_moveLabel">{t('wb.kb.moveDestPreview')}</span>
            <span className="dsh_wb_mono">
              {targetSpace?.name ?? sourceSpace.name} / {evaluation?.destinationPath ?? target.fromPath}
            </span>
          </div>

          {evaluation?.crossSpace === true && (
            <p className="dsh_wb_cardDesc">{t('wb.kb.moveCrossSpaceNote')}</p>
          )}
          {blockReasonText !== null && (
            <div className="dsh_wb_notice is-compact" role="status">{blockReasonText}</div>
          )}
          {errorMsg !== null && (
            <div className="dsh_wb_notice is-err is-compact" role="alert">{errorMsg}</div>
          )}
        </div>

        <div className="dsh_wb_modalActions">
          <button type="button" className="dsh_wb_btn" disabled={submitting || creatingBusy} onClick={onClose}>
            {t('wb.kb.cancel')}
          </button>
          <button
            type="button"
            className="dsh_wb_btn is-primary"
            disabled={submitting || creatingBusy || treeLoading || treeError !== null || evaluation === null || !evaluation.canSubmit}
            onClick={() => { void handleSubmit() }}
          >
            {submitting ? t('wb.kb.moving') : t('wb.kb.moveConfirm')}
          </button>
        </div>
      </div>
    </div>
  )
}
