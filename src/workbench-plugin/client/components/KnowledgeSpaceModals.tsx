import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeCreationPolicy,
  WorkbenchKnowledgeOrgPickerData,
  WorkbenchKnowledgeSpace,
  WorkbenchKnowledgeSpaceMember,
  WorkbenchKnowledgeSpaceMemberWrite,
} from '../types.ts'
import { filterTabbableElements } from './ConfirmModal.tsx'
import { renderSpaceModalViews, WarnIcon } from './knowledge-space-modal-views.tsx'

export type WorkbenchKbSpaceModal =
  | { kind: 'create' }
  | { kind: 'members'; space: WorkbenchKnowledgeSpace }
  | { kind: 'settings'; space: WorkbenchKnowledgeSpace }
  | { kind: 'archive'; space: WorkbenchKnowledgeSpace }

export interface KnowledgeSpaceModalsProps {
  modal: WorkbenchKbSpaceModal | null
  spaces: readonly WorkbenchKnowledgeSpace[]
  creationPolicy?: WorkbenchKnowledgeCreationPolicy | null
  actions?: WorkbenchKnowledgeActions
  t: TranslateFn
  onClose: () => void
  onOpenArchive: (space: WorkbenchKnowledgeSpace) => void
  onCreated: (space: WorkbenchKnowledgeSpace) => void
  onUpdated: (space: WorkbenchKnowledgeSpace) => void
  onArchived: (space: WorkbenchKnowledgeSpace) => void
  onMembersSaved: (spaceId: string) => void
}

const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])

export function KnowledgeSpaceModals({
  modal,
  spaces,
  creationPolicy,
  actions,
  t,
  onClose,
  onOpenArchive,
  onCreated,
  onUpdated,
  onArchived,
  onMembersSaved,
}: KnowledgeSpaceModalsProps) {
  const modalRef = useRef(modal)
  modalRef.current = modal
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const tRef = useRef(t)
  tRef.current = t
  const cardRef = useRef<HTMLDivElement | null>(null)
  const backdropPointerDownRef = useRef(false)
  const busyRef = useRef(false)
  const isDirtyRef = useRef(false)
  const confirmDiscardRef = useRef(false)
  const loadSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const [membersRetryNonce, setMembersRetryNonce] = useState(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [busy, setBusy] = useState(false)
  busyRef.current = busy
  const [error, setError] = useState<string | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  confirmDiscardRef.current = confirmDiscard

  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [createAdvancedOpen, setCreateAdvancedOpen] = useState(false)
  const [description, setDescription] = useState('')
  const [syncPolicy, setSyncPolicy] = useState<'auto' | 'optional'>('auto')
  const [allowContributions, setAllowContributions] = useState(true)
  const [memberQuery, setMemberQuery] = useState('')
  const [selectedInitialMembers, setSelectedInitialMembers] = useState<Map<string, 'read' | 'maintain'>>(new Map())

  const [orgPicker, setOrgPicker] = useState<WorkbenchKnowledgeOrgPickerData | null>(null)
  const [orgLoading, setOrgLoading] = useState(false)
  const [spaceMembers, setSpaceMembers] = useState<WorkbenchKnowledgeSpaceMember[]>([])
  const [initialEditableRoles, setInitialEditableRoles] = useState<Map<string, 'read' | 'maintain'>>(new Map())
  const [editableRoles, setEditableRoles] = useState<Map<string, 'read' | 'maintain'>>(new Map())
  const [membersLoading, setMembersLoading] = useState(false)
  const [membersLoaded, setMembersLoaded] = useState(false)

  const existingSlugs = useMemo(() => spaces.map(s => s.slug), [spaces])
  const modalKey = modal === null ? null : (modal.kind === 'create' ? 'create' : `${modal.kind}:${modal.space.id}`)
  const modalKind = modal?.kind ?? null

  const isDirty = useMemo(() => {
    if (modal === null) return false
    if (modal.kind === 'create') {
      return name.trim() !== ''
        || slug.trim() !== ''
        || description.trim() !== ''
        || syncPolicy !== 'auto'
        || !allowContributions
        || selectedInitialMembers.size > 0
    }
    if (modal.kind === 'members') {
      if (!membersLoaded) return false
      if (editableRoles.size !== initialEditableRoles.size) return true
      for (const [id, role] of editableRoles.entries()) {
        if (initialEditableRoles.get(id) !== role) return true
      }
      return false
    }
    if (modal.kind === 'settings') {
      return name.trim() !== modal.space.name
        || description.trim() !== (modal.space.description ?? '')
        || syncPolicy !== modal.space.syncPolicy
        || allowContributions !== (modal.space.allowContributions !== false)
    }
    return false
  }, [allowContributions, description, editableRoles, initialEditableRoles, membersLoaded, modal, name, selectedInitialMembers, slug, syncPolicy])
  isDirtyRef.current = isDirty

  useEffect(() => {
    if (!isDirty && confirmDiscard) setConfirmDiscard(false)
  }, [confirmDiscard, isDirty])

  const handleForceClose = useCallback(() => {
    if (busyRef.current) return
    backdropPointerDownRef.current = false
    setConfirmDiscard(false)
    onClose()
  }, [onClose])

  const handleClose = useCallback(() => {
    if (busyRef.current) return
    backdropPointerDownRef.current = false
    if (isDirtyRef.current && !confirmDiscardRef.current) {
      setConfirmDiscard(true)
      return
    }
    setConfirmDiscard(false)
    onClose()
  }, [onClose])

  useEffect(() => {
    const currentModal = modalRef.current
    if (modalKey === null || currentModal === null) return undefined
    setError(null)
    setBusy(false)
    setConfirmDiscard(false)
    setMemberQuery('')
    const seq = (loadSeqRef.current ?? 0) + 1
    loadSeqRef.current = seq
    const currentActions = actionsRef.current

    if (currentModal.kind === 'create') {
      setName('')
      setSlug('')
      setSlugTouched(false)
      setCreateAdvancedOpen(false)
      setDescription('')
      setSyncPolicy('auto')
      setAllowContributions(true)
      setSelectedInitialMembers(new Map())
      setOrgPicker(null)
      if (currentActions?.getOrgPicker !== undefined) {
        setOrgLoading(true)
        void currentActions.getOrgPicker().then((res) => {
          if (seq !== loadSeqRef.current) return
          if (res.ok && res.data !== undefined) setOrgPicker(res.data)
        }).catch((_err: unknown) => {
          // Optional initial member picker failure should not block space creation.
        }).finally(() => {
          if (seq === loadSeqRef.current) setOrgLoading(false)
        })
      }
    } else if (currentModal.kind === 'members') {
      setSpaceMembers([])
      setInitialEditableRoles(new Map())
      setEditableRoles(new Map())
      setOrgPicker(null)
      setMembersLoaded(false)
      if (currentActions?.listSpaceMembers !== undefined && currentActions?.getOrgPicker !== undefined) {
        setMembersLoading(true)
        void Promise.all([
          currentActions.listSpaceMembers(currentModal.space.id),
          currentActions.getOrgPicker(),
        ]).then(([membersRes, pickerRes]) => {
          if (seq !== loadSeqRef.current) return
          if (!membersRes.ok || !pickerRes.ok || pickerRes.data === undefined) {
            setError(membersRes.error ?? pickerRes.error ?? tRef.current?.('wb.kb.spaceMembersLoadFail') ?? '')
            return
          }
          const loadedMembers = membersRes.members ?? []
          setSpaceMembers(loadedMembers)
          setOrgPicker(pickerRes.data)
          const nextRoles = new Map<string, 'read' | 'maintain'>()
          for (const member of loadedMembers) {
            if (member.spacePermission !== 'manage' && member.protectedOutOfScope !== true) {
              nextRoles.set(member.id, member.spacePermission)
            }
          }
          setInitialEditableRoles(new Map(nextRoles))
          setEditableRoles(nextRoles)
          setMembersLoaded(true)
        }).catch((err: unknown) => {
          if (seq !== loadSeqRef.current) return
          setError(err instanceof Error ? err.message : (tRef.current?.('wb.kb.spaceMembersLoadFail') ?? ''))
        }).finally(() => {
          if (seq === loadSeqRef.current) setMembersLoading(false)
        })
      } else {
        setMembersLoading(false)
        setError(tRef.current?.('wb.kb.spaceMembersLoadFail') ?? '')
      }
    } else if (currentModal.kind === 'settings') {
      setName(currentModal.space.name)
      setDescription(currentModal.space.description ?? '')
      setSyncPolicy(currentModal.space.syncPolicy)
      setAllowContributions(currentModal.space.allowContributions !== false)
    }

    return () => {
      loadSeqRef.current = (loadSeqRef.current ?? 0) + 1
    }
  }, [modalKey, membersRetryNonce])

  useEffect(() => {
    if (modalKind !== 'members' || membersLoading || !membersLoaded) return
    const card = cardRef.current
    if (card === null || typeof document === 'undefined') return
    if (card.contains(document.activeElement) && document.activeElement !== card) return
    const target = card.querySelector('[data-modal-autofocus]')
    if (target instanceof HTMLElement) target.focus()
  }, [membersLoaded, membersLoading, modalKind])

  useEffect(() => {
    if (modalKey === null) return undefined
    const previousFocus = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    const container = cardRef.current
    if (container !== null) {
      const target = container.querySelector('[data-modal-autofocus]')
        ?? container.querySelector(MODAL_FOCUSABLE_SELECTOR)
      if (target instanceof HTMLElement) target.focus()
      else container.focus()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (busyRef.current) return
        event.preventDefault()
        if (confirmDiscardRef.current) {
          setConfirmDiscard(false)
          return
        }
        handleClose()
        return
      }
      if (event.key !== 'Tab') return
      const card = cardRef.current
      if (card === null) return
      const focusables = filterTabbableElements(
        Array.from(card.querySelectorAll(MODAL_FOCUSABLE_SELECTOR))
          .filter((el): el is HTMLElement => el instanceof HTMLElement),
      )
      if (focusables.length === 0) {
        event.preventDefault()
        card.focus()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || active === null || !focusables.includes(active as HTMLElement)) {
          event.preventDefault()
          last?.focus?.()
        }
      } else if (active === last || active === null || !focusables.includes(active as HTMLElement)) {
        event.preventDefault()
        first?.focus?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (previousFocus !== null && previousFocus.isConnected) previousFocus.focus()
    }
  }, [handleClose, modalKey])

  const deptNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const dept of orgPicker?.departments ?? []) {
      map.set(dept.id, dept.name)
    }
    return map
  }, [orgPicker])

  if (modal === null) return null

  const maxSpaces = creationPolicy?.maxSpacesPerCreator ?? 0
  const createdCount = creationPolicy?.createdCount ?? 0
  const quotaReached = maxSpaces > 0 && createdCount >= maxSpaces

  const handleCreateSubmit = async () => {
    if (actions?.createSpace === undefined || busyRef.current) return
    const cleanName = name.trim()
    const cleanSlug = slug.trim().toLowerCase()
    if (cleanName === '' || cleanName.length > 120) {
      setError(t('wb.kb.err.invalidName'))
      return
    }
    if (!SLUG_RE.test(cleanSlug) || RESERVED_SLUGS.has(cleanSlug)) {
      setCreateAdvancedOpen(true)
      setError(t('wb.kb.err.invalidSlug'))
      return
    }
    const initialMembers: WorkbenchKnowledgeSpaceMemberWrite[] = [...selectedInitialMembers.entries()]
      .map(([userId, permission]) => ({ userId, permission }))
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const res = await actions.createSpace({
        name: cleanName,
        slug: cleanSlug,
        ...(description.trim() !== '' ? { description: description.trim() } : {}),
        syncPolicy,
        allowContributions,
        ...(initialMembers.length > 0 ? { initialMembers } : {}),
      })
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok || res.space === undefined) {
        const errMsg = res.error ?? t('wb.kb.opFail')
        if (res.errorCode === 'kb_slug_exists' || res.errorCode === 'invalid_kb_slug') {
          setCreateAdvancedOpen(true)
        }
        setError(errMsg)
        return
      }
      onCreated(res.space)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('wb.kb.opFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleMembersSubmit = async () => {
    if (modal.kind !== 'members' || !membersLoaded || actions?.updateSpaceMembers === undefined || busyRef.current) return
    const payload: WorkbenchKnowledgeSpaceMemberWrite[] = [...editableRoles.entries()]
      .map(([userId, permission]) => ({ userId, permission }))
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const res = await actions.updateSpaceMembers(modal.space.id, payload)
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok) {
        setError(res.error ?? t('wb.kb.opFail'))
        return
      }
      onMembersSaved(modal.space.id)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('wb.kb.opFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleSettingsSubmit = async () => {
    if (modal.kind !== 'settings' || actions?.updateSpace === undefined || busyRef.current) return
    const cleanName = name.trim()
    if (cleanName === '' || cleanName.length > 120) {
      setError(t('wb.kb.err.invalidName'))
      return
    }
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const cleanDesc = description.trim()
      const res = await actions.updateSpace(modal.space.id, {
        name: cleanName,
        description: cleanDesc === '' ? null : cleanDesc,
        syncPolicy,
        allowContributions,
      })
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok || res.space === undefined) {
        setError(res.error ?? t('wb.kb.opFail'))
        return
      }
      onUpdated(res.space)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('wb.kb.opFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleArchiveSubmit = async () => {
    if (modal.kind !== 'archive' || actions?.archiveSpace === undefined || busyRef.current) return
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const res = await actions.archiveSpace(modal.space.id)
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok) {
        setError(res.error ?? t('wb.kb.opFail'))
        return
      }
      onArchived(modal.space)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('wb.kb.opFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const discardBar = confirmDiscard && modal.kind !== 'archive' ? (
    <div className="dsh_wb_kb_discardBar" role="alert">
      <span className="dsh_wb_kb_discardText">{t('wb.kb.discardPrompt')}</span>
      <div className="dsh_wb_kb_discardActions">
        <button
          type="button"
          className="dsh_wb_btn"
          disabled={busy}
          onClick={() => setConfirmDiscard(false)}
        >
          {t('wb.kb.discardKeep')}
        </button>
        <button
          type="button"
          className="dsh_wb_btn is-dangerSolid"
          disabled={busy}
          onClick={handleForceClose}
        >
          {t('wb.kb.discardConfirm')}
        </button>
      </div>
    </div>
  ) : null

  const onBackdropPointerDown = (e: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
    backdropPointerDownRef.current = e.target === e.currentTarget
  }
  const onBackdropClick = (e: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
    if (backdropPointerDownRef.current && e.target === e.currentTarget) handleClose()
    backdropPointerDownRef.current = false
  }

  const nonArchiveView = renderSpaceModalViews({
    actions,
    allowContributions,
    busy,
    cardRef,
    createAdvancedOpen,
    createdCount,
    deptNameById,
    description,
    discardBar,
    editableRoles,
    error,
    existingSlugs,
    handleClose,
    handleCreateSubmit,
    handleMembersSubmit,
    handleSettingsSubmit,
    maxSpaces,
    memberQuery,
    membersLoaded,
    membersLoading,
    modal,
    name,
    onBackdropClick,
    onBackdropPointerDown,
    onOpenArchive,
    orgLoading,
    orgPicker,
    quotaReached,
    selectedInitialMembers,
    setAllowContributions,
    setCreateAdvancedOpen,
    setDescription,
    setEditableRoles,
    setError,
    setMemberQuery,
    setMembersRetryNonce,
    setName,
    setSelectedInitialMembers,
    setSlug,
    setSlugTouched,
    setSyncPolicy,
    slug,
    slugTouched,
    spaceMembers,
    syncPolicy,
    t,
  })
  if (nonArchiveView !== null) return nonArchiveView

  return (
    <div className="dsh_wb_modalBackdrop" role="presentation" onPointerDown={onBackdropPointerDown} onClick={onBackdropClick}>
      <div ref={cardRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-archive-title" className="dsh_wb_modalCard dsh_wb_kb_dialog" onClick={(e) => { e.stopPropagation() }}>
        <div className="dsh_wb_modalHeader">
          <div className="dsh_wb_kb_confirmHead">
            <span className="dsh_wb_kb_warnIconWrap" aria-hidden="true"><WarnIcon /></span>
            <h3 id="dsh-wb-kb-archive-title" className="dsh_wb_modalTitle">{t('wb.kb.archiveConfirmTitle')}</h3>
          </div>
        </div>
        <div className="dsh_wb_modalBody">
          {error !== null && <div className="dsh_wb_notice is-err" role="alert">{error}</div>}
          <p className="dsh_wb_cardDesc">{t('wb.kb.archiveConfirmDesc', { name: modal.kind === 'archive' ? modal.space.name : '' })}</p>
        </div>
        <div className="dsh_wb_modalActions">
          <button type="button" className="dsh_wb_btn" data-modal-autofocus="true" disabled={busy} onClick={handleClose}>
            {t('wb.kb.cancel')}
          </button>
          <button type="button" className="dsh_wb_btn is-dangerSolid" disabled={busy} onClick={() => { void handleArchiveSubmit() }}>
            {busy ? t('wb.kb.archiving') : t('wb.kb.archiveConfirmBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
