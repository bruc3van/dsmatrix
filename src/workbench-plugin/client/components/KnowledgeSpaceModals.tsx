import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { suggestKnowledgeSpaceSlug } from '../shared/kb-slug.ts'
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
import { Tooltip } from './Tooltip.tsx'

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

function CloseIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" vectorEffect="non-scaling-stroke" />
      <path d="m6 6 12 12" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function LockIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" vectorEffect="non-scaling-stroke" />
      <path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg width={10} height={10} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 6.2 5 8.6l4.5-5.2" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function WarnIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.86 2.86 1.82 11.6A1.32 1.32 0 0 0 2.96 13.6h10.08a1.32 1.32 0 0 0 1.14-2L9.14 2.86a1.32 1.32 0 0 0-2.28 0Z" vectorEffect="non-scaling-stroke" />
      <path d="M8 6v3.25" vectorEffect="non-scaling-stroke" />
      <circle cx="8" cy="11.25" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  )
}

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

  if (modal.kind === 'create') {
    const q = memberQuery.trim().toLowerCase()
    const candidates = (orgPicker?.users ?? []).filter((user) => {
      if (orgPicker?.selfUserId !== undefined && user.id === orgPicker.selfUserId) return false
      if (q === '') return true
      const deptName = user.departmentId !== null ? (deptNameById.get(user.departmentId) ?? '') : ''
      return `${user.name} ${user.email ?? ''} ${deptName}`.toLowerCase().includes(q)
    })
    return (
      <div className="dsh_wb_modalBackdrop" role="presentation" onPointerDown={onBackdropPointerDown} onClick={onBackdropClick}>
        <div ref={cardRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-create-title" className="dsh_wb_modalCard dsh_wb_kb_dialog is-wide" onClick={(e) => { e.stopPropagation() }}>
          <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
            <div className="dsh_wb_kb_modalTitleWrap">
              <h3 id="dsh-wb-kb-create-title" className="dsh_wb_modalTitle">{t('wb.kb.createSpace')}</h3>
              <span className="dsh_wb_kb_modalSub">{t('wb.kb.createSpaceDesc')}</span>
            </div>
            <Tooltip label={t('wb.kb.close')} side="bottom">
              <button type="button" className="dsh_wb_kb_iconClose" aria-label={t('wb.kb.close')} disabled={busy} onClick={handleClose}>
                <CloseIcon />
              </button>
            </Tooltip>
          </div>
          <div className="dsh_wb_modalBody">
            {error !== null && <div className="dsh_wb_notice is-err" role="alert">{error}</div>}
            {maxSpaces > 0 && (
              <div className="dsh_wb_kb_fieldHint">
                {quotaReached
                  ? t('wb.kb.quotaReached', { used: createdCount, max: maxSpaces })
                  : t('wb.kb.quotaInfo', { used: createdCount, max: maxSpaces })}
              </div>
            )}
            <label className="dsh_wb_kb_field">
              <span className="dsh_wb_kb_fieldLabel">{t('wb.kb.spaceNameLabel')}</span>
              <input
                type="text"
                className="dsh_wb_input"
                maxLength={120}
                value={name}
                placeholder={t('wb.kb.spaceNamePlaceholder')}
                data-modal-autofocus="true"
                disabled={busy}
                onChange={(e) => {
                  const nextName = e.target.value
                  setName(nextName)
                  if (!slugTouched) setSlug(suggestKnowledgeSpaceSlug(nextName, existingSlugs))
                  setError(null)
                }}
              />
            </label>
            <label className="dsh_wb_kb_field">
              <span className="dsh_wb_kb_fieldLabel">{t('wb.kb.spaceDescLabel')}</span>
              <textarea
                className="dsh_wb_kb_textarea"
                maxLength={500}
                value={description}
                placeholder={t('wb.kb.spaceDescPlaceholder')}
                disabled={busy}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            <div className="dsh_wb_kb_advanced">
              <button
                type="button"
                className="dsh_wb_kb_advancedSummary"
                aria-expanded={createAdvancedOpen}
                onClick={() => { setCreateAdvancedOpen((prev) => !prev) }}
              >
                <span>{t('wb.kb.createAdvancedSummary')}</span>
                <span className={`dsh_wb_kb_advancedChevron${createAdvancedOpen ? ' is-open' : ''}`} aria-hidden="true">▾</span>
              </button>
              {createAdvancedOpen && (
                <div className="dsh_wb_kb_advancedBody">
                  <label className="dsh_wb_kb_field">
                    <span className="dsh_wb_kb_fieldLabel">{t('wb.kb.spaceSlugLabel')}</span>
                    <input
                      type="text"
                      className="dsh_wb_input dsh_wb_mono"
                      maxLength={64}
                      value={slug}
                      placeholder={t('wb.kb.spaceSlugPlaceholder')}
                      disabled={busy}
                      onChange={(e) => {
                        setSlugTouched(true)
                        setSlug(e.target.value.toLowerCase())
                        setError(null)
                      }}
                    />
                    <span className="dsh_wb_kb_fieldHint">{t('wb.kb.spaceSlugHint')}</span>
                  </label>
                  <div className="dsh_wb_kb_field">
                    <span className="dsh_wb_kb_fieldLabel">{t('wb.kb.syncPolicyLabel')}</span>
                    <div className="dsh_wb_kb_segmented" role="radiogroup" aria-label={t('wb.kb.syncPolicyLabel')}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={syncPolicy === 'auto'}
                        className={`dsh_wb_kb_segBtn ${syncPolicy === 'auto' ? 'is-active' : ''}`}
                        disabled={busy}
                        onClick={() => setSyncPolicy('auto')}
                      >
                        {t('wb.kb.syncPolicyAuto')}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={syncPolicy === 'optional'}
                        className={`dsh_wb_kb_segBtn ${syncPolicy === 'optional' ? 'is-active' : ''}`}
                        disabled={busy}
                        onClick={() => setSyncPolicy('optional')}
                      >
                        {t('wb.kb.syncPolicyOptional')}
                      </button>
                    </div>
                    <span className="dsh_wb_kb_fieldHint">
                      {syncPolicy === 'auto' ? t('wb.kb.syncPolicyAutoHint') : t('wb.kb.syncPolicyOptionalHint')}
                    </span>
                  </div>
                  <label className="dsh_wb_kb_checkRow">
                    <span className="dsh_wb_kb_checkboxWrap">
                      <input
                        type="checkbox"
                        className="dsh_wb_kb_checkboxInput"
                        checked={allowContributions}
                        disabled={busy}
                        onChange={(e) => setAllowContributions(e.target.checked)}
                      />
                      <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon /></span>
                    </span>
                    <span>{t('wb.kb.allowContribLabel')}</span>
                  </label>
                </div>
              )}
            </div>
            <div className="dsh_wb_kb_field">
              <span className="dsh_wb_kb_fieldLabel">
                <span>{t('wb.kb.initialMembersLabel')}</span>
                <span>{t('wb.kb.selectedCount', { count: selectedInitialMembers.size })}</span>
              </span>
              {orgPicker !== null && !orgPicker.crossDeptAllowed && (
                <span className="dsh_wb_kb_fieldHint">{t('wb.kb.crossDeptLimitedHint')}</span>
              )}
              <input
                type="search"
                className="dsh_wb_input"
                value={memberQuery}
                placeholder={t('wb.kb.memberSearchPlaceholder')}
                disabled={busy}
                onChange={(e) => setMemberQuery(e.target.value)}
              />
              <div className="dsh_wb_kb_memberList">
                {orgLoading ? (
                  <div className="dsh_wb_empty">{t('wb.kb.orgPickerLoading')}</div>
                ) : candidates.length === 0 ? (
                  <div className="dsh_wb_empty">{t('wb.kb.orgPickerEmpty')}</div>
                ) : (
                  candidates.map((user) => {
                    const role = selectedInitialMembers.get(user.id)
                    const checked = role !== undefined
                    const deptName = user.departmentId !== null ? deptNameById.get(user.departmentId) : undefined
                    return (
                      <div key={user.id} className="dsh_wb_kb_memberRoleRow">
                        <label className="dsh_wb_kb_checkboxWrap">
                          <input
                            type="checkbox"
                            className="dsh_wb_kb_checkboxInput"
                            checked={checked}
                            disabled={busy}
                            aria-label={user.name}
                            onChange={(e) => {
                              const nextChecked = e.target.checked
                              setSelectedInitialMembers((prev) => {
                                const next = new Map(prev)
                                if (nextChecked) next.set(user.id, 'read')
                                else next.delete(user.id)
                                return next
                              })
                            }}
                          />
                          <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon /></span>
                        </label>
                        <div className="dsh_wb_kb_memberInfo">
                          <span className="dsh_wb_kb_memberName">{user.name}</span>
                          <span className="dsh_wb_kb_memberSub">{[deptName, user.email].filter(Boolean).join(' · ')}</span>
                        </div>
                        {checked && (
                          <div className="dsh_wb_kb_segmented" role="radiogroup" aria-label={user.name}>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={role === 'read'}
                              className={`dsh_wb_kb_segBtn is-compact ${role === 'read' ? 'is-active' : ''}`}
                              disabled={busy}
                              onClick={() => setSelectedInitialMembers(prev => new Map(prev).set(user.id, 'read'))}
                            >
                              {t('wb.kb.role.read')}
                            </button>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={role === 'maintain'}
                              className={`dsh_wb_kb_segBtn is-compact ${role === 'maintain' ? 'is-active' : ''}`}
                              disabled={busy}
                              onClick={() => setSelectedInitialMembers(prev => new Map(prev).set(user.id, 'maintain'))}
                            >
                              {t('wb.kb.role.maintain')}
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          </div>
          {discardBar}
          <div className="dsh_wb_modalActions">
            <button type="button" className="dsh_wb_btn" disabled={busy} onClick={handleClose}>
              {t('wb.kb.cancel')}
            </button>
            <button
              type="button"
              className="dsh_wb_btn is-primary"
              disabled={busy || quotaReached || name.trim() === '' || slug.trim() === ''}
              onClick={() => { void handleCreateSubmit() }}
            >
              {busy ? t('wb.kb.creating') : t('wb.kb.createSpaceSubmit')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (modal.kind === 'members') {
    const managers = spaceMembers.filter(m => m.spacePermission === 'manage')
    const protectedMembers = spaceMembers.filter(m => m.spacePermission !== 'manage' && m.protectedOutOfScope === true)
    const lockedIds = new Set([...managers.map(m => m.id), ...protectedMembers.map(m => m.id)])
    const q = memberQuery.trim().toLowerCase()
    const pickerUsers = (orgPicker?.users ?? []).filter(u => !lockedIds.has(u.id))
    const pickerById = new Map(pickerUsers.map(u => [u.id, u]))
    const editableCandidates = [...pickerUsers]
    for (const existing of spaceMembers) {
      if (!lockedIds.has(existing.id) && !pickerById.has(existing.id)) {
        editableCandidates.push({
          id: existing.id,
          name: existing.name,
          ...(existing.email !== undefined ? { email: existing.email } : {}),
          departmentId: existing.departmentId,
        })
      }
    }
    editableCandidates.sort((a, b) => {
      const aSel = editableRoles.has(a.id) ? 0 : 1
      const bSel = editableRoles.has(b.id) ? 0 : 1
      if (aSel !== bSel) return aSel - bSel
      return a.name.localeCompare(b.name, 'zh')
    })
    const filteredCandidates = editableCandidates.filter((user) => {
      if (q === '') return true
      const deptName = user.departmentId !== null ? (deptNameById.get(user.departmentId) ?? '') : ''
      return `${user.name} ${user.email ?? ''} ${deptName}`.toLowerCase().includes(q)
    })
    const initialEditableIds = new Set(
      spaceMembers.filter(m => m.spacePermission !== 'manage' && m.protectedOutOfScope !== true).map(m => m.id),
    )
    const hasRemoval = [...initialEditableIds].some(id => !editableRoles.has(id))

    return (
      <div className="dsh_wb_modalBackdrop" role="presentation" onPointerDown={onBackdropPointerDown} onClick={onBackdropClick}>
        <div ref={cardRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-members-title" className="dsh_wb_modalCard dsh_wb_kb_dialog is-wide" onClick={(e) => { e.stopPropagation() }}>
          <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
            <div className="dsh_wb_kb_modalTitleWrap">
              <h3 id="dsh-wb-kb-members-title" className="dsh_wb_modalTitle">{t('wb.kb.spaceMembersTitle')}</h3>
              <span className="dsh_wb_kb_modalSub">{modal.space.name}</span>
            </div>
            <Tooltip label={t('wb.kb.close')} side="bottom">
              <button type="button" className="dsh_wb_kb_iconClose" aria-label={t('wb.kb.close')} disabled={busy} onClick={handleClose}>
                <CloseIcon />
              </button>
            </Tooltip>
          </div>
          <div className="dsh_wb_modalBody">
            {error !== null && (
              <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
                <span>{error}</span>
                {!membersLoading && !membersLoaded && (
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    onClick={() => setMembersRetryNonce(n => n + 1)}
                  >
                    {t('wb.kb.retry')}
                  </button>
                )}
              </div>
            )}
            <p className="dsh_wb_cardDesc">{t('wb.kb.spaceMembersDesc')}</p>
            {orgPicker !== null && !orgPicker.crossDeptAllowed && (
              <p className="dsh_wb_kb_fieldHint">{t('wb.kb.crossDeptLimitedHint')}</p>
            )}
            {hasRemoval && (
              <p className="dsh_wb_kb_fieldHint">{t('wb.kb.spaceMembersRemoveHint')}</p>
            )}
            {membersLoading ? (
              <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
            ) : !membersLoaded ? null : (
              <>
                {managers.length > 0 && (
                  <div className="dsh_wb_kb_field">
                    <span className="dsh_wb_kb_memberGroupTitle"><LockIcon /><span>{t('wb.kb.spaceMembersManagersGroup')}</span></span>
                    <div className="dsh_wb_kb_memberList">
                      {managers.map((m) => (
                        <div key={m.id} className="dsh_wb_kb_memberRoleRow">
                          <div className="dsh_wb_kb_memberInfo">
                            <span className="dsh_wb_kb_memberName">{m.name}</span>
                            <span className="dsh_wb_kb_memberSub">{[m.departmentName, m.email].filter(Boolean).join(' · ')}</span>
                          </div>
                          <span className="dsh_wb_badge is-ok">{t('wb.kb.role.manager')}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {protectedMembers.length > 0 && (
                  <div className="dsh_wb_kb_field">
                    <span className="dsh_wb_kb_memberGroupTitle"><LockIcon /><span>{t('wb.kb.spaceMembersProtectedGroup')}</span></span>
                    <div className="dsh_wb_kb_memberList">
                      {protectedMembers.map((m) => (
                        <div key={m.id} className="dsh_wb_kb_memberRoleRow">
                          <div className="dsh_wb_kb_memberInfo">
                            <span className="dsh_wb_kb_memberName">{m.name}</span>
                            <span className="dsh_wb_kb_memberSub">{[m.departmentName, m.email].filter(Boolean).join(' · ')}</span>
                          </div>
                          <span className="dsh_wb_badge">
                            {m.spacePermission === 'maintain' ? t('wb.kb.role.maintain') : t('wb.kb.role.read')} · {t('wb.kb.spaceMembersProtectedHint')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="dsh_wb_kb_field">
                  <span className="dsh_wb_kb_fieldLabel">
                    <span>{t('wb.kb.spaceMembersEditableGroup')}</span>
                    <span>{t('wb.kb.selectedCount', { count: editableRoles.size })}</span>
                  </span>
                  <input
                    type="search"
                    className="dsh_wb_input"
                    value={memberQuery}
                    placeholder={t('wb.kb.memberSearchPlaceholder')}
                    data-modal-autofocus="true"
                    disabled={busy}
                    onChange={(e) => setMemberQuery(e.target.value)}
                  />
                  <div className="dsh_wb_kb_memberList">
                    {filteredCandidates.length === 0 ? (
                      <div className="dsh_wb_empty">{t('wb.kb.orgPickerEmpty')}</div>
                    ) : (
                      filteredCandidates.map((user) => {
                        const role = editableRoles.get(user.id)
                        const checked = role !== undefined
                        const deptName = user.departmentId !== null ? deptNameById.get(user.departmentId) : undefined
                        return (
                          <div key={user.id} className="dsh_wb_kb_memberRoleRow">
                            <label className="dsh_wb_kb_checkboxWrap">
                              <input
                                type="checkbox"
                                className="dsh_wb_kb_checkboxInput"
                                checked={checked}
                                disabled={busy}
                                aria-label={user.name}
                                onChange={(e) => {
                                  const nextChecked = e.target.checked
                                  setEditableRoles((prev) => {
                                    const next = new Map(prev)
                                    if (nextChecked) next.set(user.id, 'read')
                                    else next.delete(user.id)
                                    return next
                                  })
                                }}
                              />
                              <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon /></span>
                            </label>
                            <div className="dsh_wb_kb_memberInfo">
                              <span className="dsh_wb_kb_memberName">{user.name}</span>
                              <span className="dsh_wb_kb_memberSub">{[deptName, user.email].filter(Boolean).join(' · ')}</span>
                            </div>
                            {checked && (
                              <div className="dsh_wb_kb_segmented" role="radiogroup" aria-label={user.name}>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={role === 'read'}
                                  className={`dsh_wb_kb_segBtn is-compact ${role === 'read' ? 'is-active' : ''}`}
                                  disabled={busy}
                                  onClick={() => setEditableRoles(prev => new Map(prev).set(user.id, 'read'))}
                                >
                                  {t('wb.kb.role.read')}
                                </button>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={role === 'maintain'}
                                  className={`dsh_wb_kb_segBtn is-compact ${role === 'maintain' ? 'is-active' : ''}`}
                                  disabled={busy}
                                  onClick={() => setEditableRoles(prev => new Map(prev).set(user.id, 'maintain'))}
                                >
                                  {t('wb.kb.role.maintain')}
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
          {discardBar}
          <div className="dsh_wb_modalActions">
            <button type="button" className="dsh_wb_btn" disabled={busy} onClick={handleClose}>
              {t('wb.kb.cancel')}
            </button>
            <button
              type="button"
              className="dsh_wb_btn is-primary"
              disabled={busy || membersLoading || !membersLoaded}
              onClick={() => { void handleMembersSubmit() }}
            >
              {busy ? t('wb.kb.saving') : t('wb.kb.save')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (modal.kind === 'settings') {
    const unchanged = name.trim() === modal.space.name
      && description.trim() === (modal.space.description ?? '')
      && syncPolicy === modal.space.syncPolicy
      && allowContributions === (modal.space.allowContributions !== false)
    return (
      <div className="dsh_wb_modalBackdrop" role="presentation" onPointerDown={onBackdropPointerDown} onClick={onBackdropClick}>
        <div ref={cardRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-settings-title" className="dsh_wb_modalCard dsh_wb_kb_dialog is-wide" onClick={(e) => { e.stopPropagation() }}>
          <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
            <div className="dsh_wb_kb_modalTitleWrap">
              <h3 id="dsh-wb-kb-settings-title" className="dsh_wb_modalTitle">{t('wb.kb.spaceSettingsTitle')}</h3>
              <span className="dsh_wb_kb_modalSub dsh_wb_mono">{modal.space.slug}</span>
            </div>
            <Tooltip label={t('wb.kb.close')} side="bottom">
              <button type="button" className="dsh_wb_kb_iconClose" aria-label={t('wb.kb.close')} disabled={busy} onClick={handleClose}>
                <CloseIcon />
              </button>
            </Tooltip>
          </div>
          <div className="dsh_wb_modalBody">
            {error !== null && <div className="dsh_wb_notice is-err" role="alert">{error}</div>}
            <label className="dsh_wb_kb_field">
              <span className="dsh_wb_kb_fieldLabel">{t('wb.kb.spaceNameLabel')}</span>
              <input
                type="text"
                className="dsh_wb_input"
                maxLength={120}
                value={name}
                data-modal-autofocus="true"
                disabled={busy}
                onChange={(e) => { setName(e.target.value); setError(null) }}
              />
            </label>
            <label className="dsh_wb_kb_field">
              <span className="dsh_wb_kb_fieldLabel">{t('wb.kb.spaceDescLabel')}</span>
              <textarea
                className="dsh_wb_kb_textarea"
                maxLength={500}
                value={description}
                placeholder={t('wb.kb.spaceDescPlaceholder')}
                disabled={busy}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            <div className="dsh_wb_kb_field">
              <span className="dsh_wb_kb_fieldLabel">{t('wb.kb.syncPolicyLabel')}</span>
              <div className="dsh_wb_kb_segmented" role="radiogroup" aria-label={t('wb.kb.syncPolicyLabel')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={syncPolicy === 'auto'}
                  className={`dsh_wb_kb_segBtn ${syncPolicy === 'auto' ? 'is-active' : ''}`}
                  disabled={busy}
                  onClick={() => setSyncPolicy('auto')}
                >
                  {t('wb.kb.syncPolicyAuto')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={syncPolicy === 'optional'}
                  className={`dsh_wb_kb_segBtn ${syncPolicy === 'optional' ? 'is-active' : ''}`}
                  disabled={busy}
                  onClick={() => setSyncPolicy('optional')}
                >
                  {t('wb.kb.syncPolicyOptional')}
                </button>
              </div>
            </div>
            <label className="dsh_wb_kb_checkRow">
              <span className="dsh_wb_kb_checkboxWrap">
                <input
                  type="checkbox"
                  className="dsh_wb_kb_checkboxInput"
                  checked={allowContributions}
                  disabled={busy}
                  onChange={(e) => setAllowContributions(e.target.checked)}
                />
                <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon /></span>
              </span>
              <span>{t('wb.kb.allowContribLabel')}</span>
            </label>
            {actions?.archiveSpace !== undefined && (
              <div className="dsh_wb_kb_dangerZone">
                <div className="dsh_wb_kb_dangerMeta">
                  <span className="dsh_wb_kb_dangerTitle">{t('wb.kb.dangerArchiveTitle')}</span>
                  <span className="dsh_wb_kb_dangerDesc">{t('wb.kb.dangerArchiveDesc')}</span>
                </div>
                <button
                  type="button"
                  className="dsh_wb_btn"
                  disabled={busy}
                  onClick={() => onOpenArchive(modal.space)}
                >
                  {t('wb.kb.archiveSpaceBtn')}
                </button>
              </div>
            )}
          </div>
          {discardBar}
          <div className="dsh_wb_modalActions">
            <button type="button" className="dsh_wb_btn" disabled={busy} onClick={handleClose}>
              {t('wb.kb.cancel')}
            </button>
            <button
              type="button"
              className="dsh_wb_btn is-primary"
              disabled={busy || unchanged || name.trim() === ''}
              onClick={() => { void handleSettingsSubmit() }}
            >
              {busy ? t('wb.kb.saving') : t('wb.kb.save')}
            </button>
          </div>
        </div>
      </div>
    )
  }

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
          <p className="dsh_wb_cardDesc">{t('wb.kb.archiveConfirmDesc', { name: modal.space.name })}</p>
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
