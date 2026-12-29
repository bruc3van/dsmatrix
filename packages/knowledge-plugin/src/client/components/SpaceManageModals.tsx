import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  suggestKnowledgeSpaceSlug,
  type KnowledgeCreationPolicy,
  type KnowledgeOrgPickerData,
  type KnowledgeSpaceMemberItem,
  type KnowledgeSpaceMemberWriteItem,
  type KnowledgeSpaceState,
} from '../../shared/types.ts'
import { formatRemoteError, formatText } from '../format.ts'
import { AlertTriangleIcon, CheckIcon, CloseIcon, LockIcon, SearchIcon } from '../icons.tsx'
import type { KnowledgeClientContext, TranslateFn } from '../types.ts'
import { Tooltip } from './Tooltip.tsx'

export type SpaceManageModalState =
  | { kind: 'create' }
  | { kind: 'members'; space: KnowledgeSpaceState }
  | { kind: 'settings'; space: KnowledgeSpaceState }
  | { kind: 'archive'; space: KnowledgeSpaceState }

export interface SpaceManageModalsProps {
  ctx: KnowledgeClientContext
  t: TranslateFn
  spaces: readonly KnowledgeSpaceState[]
  creationPolicy?: KnowledgeCreationPolicy
  modal: SpaceManageModalState | null
  onClose: () => void
  onOpenArchive: (space: KnowledgeSpaceState) => void
  onCreated: (space: KnowledgeSpaceState) => void
  onUpdated: (space: KnowledgeSpaceState) => void
  onArchived: (space: KnowledgeSpaceState) => void
  onMembersSaved: (spaceId: string) => void
}

const MODAL_FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])

function filterTabbableElements(elements: readonly HTMLElement[]): HTMLElement[] {
  const checkedByGroup = new Map<string, HTMLElement>()
  const firstByGroup = new Map<string, HTMLElement>()
  const isNamedRadio = (el: HTMLElement): boolean =>
    el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'radio' && (el as HTMLInputElement).name !== ''
  for (const el of elements) {
    if (!isNamedRadio(el)) continue
    const group = (el as HTMLInputElement).name
    if (!firstByGroup.has(group)) firstByGroup.set(group, el)
    if ((el as HTMLInputElement).checked) checkedByGroup.set(group, el)
  }
  return elements.filter((el) => {
    if (!isNamedRadio(el)) return true
    const group = (el as HTMLInputElement).name
    const target = checkedByGroup.get(group) ?? firstByGroup.get(group)
    return el === target
  })
}

export function SpaceManageModals({
  ctx,
  t,
  spaces,
  creationPolicy,
  modal,
  onClose,
  onOpenArchive,
  onCreated,
  onUpdated,
  onArchived,
  onMembersSaved,
}: SpaceManageModalsProps) {
  const ctxRef = useRef(ctx)
  ctxRef.current = ctx
  const modalRef = useRef(modal)
  modalRef.current = modal
  const tRef = useRef(t)
  tRef.current = t
  const modalCardRef = useRef<HTMLDivElement | null>(null)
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

  // Create form state
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [createAdvancedOpen, setCreateAdvancedOpen] = useState(false)
  const [description, setDescription] = useState('')
  const [syncPolicy, setSyncPolicy] = useState<'auto' | 'optional'>('auto')
  const [allowContributions, setAllowContributions] = useState(true)
  const [memberQuery, setMemberQuery] = useState('')
  const [selectedInitialMembers, setSelectedInitialMembers] = useState<Map<string, 'read' | 'maintain'>>(new Map())

  // Org picker & space members state
  const [orgPicker, setOrgPicker] = useState<KnowledgeOrgPickerData | null>(null)
  const [orgLoading, setOrgLoading] = useState(false)
  const [spaceMembers, setSpaceMembers] = useState<KnowledgeSpaceMemberItem[]>([])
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
    const seq = ++loadSeqRef.current
    const remote = ctxRef.current.remote.knowledge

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
      if (typeof remote?.getOrgPicker === 'function') {
        setOrgLoading(true)
        void remote.getOrgPicker().then((res) => {
          if (seq !== loadSeqRef.current) return
          if (res.ok) setOrgPicker(res.value)
        }).catch((_err: unknown) => {
          // Optional initial member picker failure should not block creating a space.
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
      if (typeof remote?.listSpaceMembers === 'function' && typeof remote?.getOrgPicker === 'function') {
        setMembersLoading(true)
        void Promise.all([
          remote.listSpaceMembers(currentModal.space.id),
          remote.getOrgPicker(),
        ]).then(([membersRes, pickerRes]) => {
          if (seq !== loadSeqRef.current) return
          if (!membersRes.ok) {
            setError(formatRemoteError(membersRes.error, tRef.current('space.membersLoadFail'), tRef.current, { forbiddenKey: 'err.spaceForbidden' }))
            return
          }
          if (!pickerRes.ok) {
            setError(formatRemoteError(pickerRes.error, tRef.current('space.membersLoadFail'), tRef.current, { forbiddenKey: 'err.spaceForbidden' }))
            return
          }
          setSpaceMembers(membersRes.value)
          setOrgPicker(pickerRes.value)
          const nextRoles = new Map<string, 'read' | 'maintain'>()
          for (const member of membersRes.value) {
            if (member.spacePermission !== 'manage' && member.protectedOutOfScope !== true) {
              nextRoles.set(member.id, member.spacePermission)
            }
          }
          setInitialEditableRoles(new Map(nextRoles))
          setEditableRoles(nextRoles)
          setMembersLoaded(true)
        }).catch((err: unknown) => {
          if (seq !== loadSeqRef.current) return
          setError(err instanceof Error ? err.message : tRef.current('space.membersLoadFail'))
        }).finally(() => {
          if (seq === loadSeqRef.current) setMembersLoading(false)
        })
      } else {
        setMembersLoading(false)
        setError(tRef.current('space.membersLoadFail'))
      }
    } else if (currentModal.kind === 'settings') {
      setName(currentModal.space.name)
      setDescription(currentModal.space.description ?? '')
      setSyncPolicy(currentModal.space.syncPolicy)
      setAllowContributions(currentModal.space.allowContributions !== false)
    }

    return () => {
      loadSeqRef.current += 1
    }
  }, [modalKey, membersRetryNonce])

  useEffect(() => {
    if (modalKind !== 'members' || membersLoading || !membersLoaded) return
    const card = modalCardRef.current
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
    const container = modalCardRef.current
    if (container !== null) {
      const target = container.querySelector('[data-modal-autofocus]')
        ?? container.querySelector(MODAL_FOCUSABLE_SELECTOR)
      if (target instanceof HTMLElement) target.focus()
      else container.focus()
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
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
      const card = modalCardRef.current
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
    if (typeof window !== 'undefined') window.addEventListener('keydown', onKeyDown)
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeyDown)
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
    const remote = ctx.remote.knowledge
    if (typeof remote?.createSpace !== 'function' || busyRef.current) return
    const cleanName = name.trim()
    const cleanSlug = slug.trim().toLowerCase()
    if (cleanName === '' || cleanName.length > 120) {
      setError(t('err.invalidName'))
      return
    }
    if (!SLUG_RE.test(cleanSlug) || RESERVED_SLUGS.has(cleanSlug)) {
      setCreateAdvancedOpen(true)
      setError(t('err.invalidSlug'))
      return
    }
    const initialMembers: KnowledgeSpaceMemberWriteItem[] = [...selectedInitialMembers.entries()]
      .map(([userId, permission]) => ({ userId, permission }))
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const res = await remote.createSpace({
        name: cleanName,
        slug: cleanSlug,
        ...(description.trim() !== '' ? { description: description.trim() } : {}),
        syncPolicy,
        allowContributions,
        ...(initialMembers.length > 0 ? { initialMembers } : {}),
      })
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok) {
        const formatted = formatRemoteError(res.error, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' })
        if (res.error?.code === 'kb_slug_exists' || res.error?.code === 'invalid_kb_slug') {
          setCreateAdvancedOpen(true)
        }
        setError(formatted)
        return
      }
      onCreated(res.value.space)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('browse.saveFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleMembersSubmit = async () => {
    if (modal.kind !== 'members' || !membersLoaded) return
    const remote = ctx.remote.knowledge
    if (typeof remote?.updateSpaceMembers !== 'function' || busyRef.current) return
    const payload: KnowledgeSpaceMemberWriteItem[] = [...editableRoles.entries()]
      .map(([userId, permission]) => ({ userId, permission }))
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const res = await remote.updateSpaceMembers(modal.space.id, payload)
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok) {
        setError(formatRemoteError(res.error, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' }))
        return
      }
      onMembersSaved(modal.space.id)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('browse.saveFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleSettingsSubmit = async () => {
    if (modal.kind !== 'settings') return
    const remote = ctx.remote.knowledge
    if (typeof remote?.updateSpace !== 'function' || busyRef.current) return
    const cleanName = name.trim()
    if (cleanName === '' || cleanName.length > 120) {
      setError(t('err.invalidName'))
      return
    }
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const cleanDesc = description.trim()
      const res = await remote.updateSpace(modal.space.id, {
        name: cleanName,
        description: cleanDesc === '' ? null : cleanDesc,
        syncPolicy,
        allowContributions,
      })
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok) {
        setError(formatRemoteError(res.error, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' }))
        return
      }
      onUpdated(res.value.space)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('browse.saveFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleArchiveSubmit = async () => {
    if (modal.kind !== 'archive') return
    const remote = ctx.remote.knowledge
    if (typeof remote?.archiveSpace !== 'function' || busyRef.current) return
    const submitSeq = loadSeqRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const res = await remote.archiveSpace(modal.space.id)
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      if (!res.ok) {
        setError(formatRemoteError(res.error, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' }))
        return
      }
      onArchived(modal.space)
    } catch (err) {
      if (!mountedRef.current || submitSeq !== loadSeqRef.current) return
      setError(err instanceof Error ? err.message : t('browse.saveFail'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const discardBar = confirmDiscard && modal.kind !== 'archive' ? (
    <div className="dsh_kb_discardBar" role="alert">
      <span className="dsh_kb_discardText">{t('space.discardPrompt')}</span>
      <div className="dsh_kb_discardActions">
        <button
          type="button"
          className="dsh_kb_actionBtn is-outline"
          disabled={busy}
          onClick={() => setConfirmDiscard(false)}
        >
          {t('space.discardKeep')}
        </button>
        <button
          type="button"
          className="dsh_kb_actionBtn is-danger"
          disabled={busy}
          onClick={handleForceClose}
        >
          {t('space.discardConfirm')}
        </button>
      </div>
    </div>
  ) : null

  const renderModalCard = () => {
    if (modal.kind === 'create') {
      const q = memberQuery.trim().toLowerCase()
      const candidates = (orgPicker?.users ?? []).filter((user) => {
        if (orgPicker?.selfUserId !== undefined && user.id === orgPicker.selfUserId) return false
        if (q === '') return true
        const deptName = user.departmentId !== null ? (deptNameById.get(user.departmentId) ?? '') : ''
        return `${user.name} ${user.email ?? ''} ${deptName}`.toLowerCase().includes(q)
      })
      return (
        <>
          <div className="dsh_kb_modalHeader">
            <div className="dsh_kb_modalTitleWrap">
              <h3 className="dsh_kb_modalTitle">{t('space.createTitle')}</h3>
              <p className="dsh_kb_modalSubtitle">{t('space.createDesc')}</p>
            </div>
            <Tooltip label={t('attach.close')} side="bottom">
              <button type="button" className="dsh_kb_iconClose" aria-label={t('attach.close')} disabled={busy} onClick={handleClose}>
                <CloseIcon size={14} />
              </button>
            </Tooltip>
          </div>
          {error !== null && (
            <div className="dsh_kb_inlineError" role="alert">
              <span className="dsh_kb_inlineErrorText">{error}</span>
            </div>
          )}
          <div className="dsh_kb_modalForm">
            {maxSpaces > 0 && (
              <div className="dsh_kb_fieldHint">
                {quotaReached
                  ? formatText(t, 'space.quotaReached', { used: createdCount, max: maxSpaces })
                  : formatText(t, 'space.quotaInfo', { used: createdCount, max: maxSpaces })}
              </div>
            )}
            <label className="dsh_kb_field">
              <span className="dsh_kb_fieldLabel">{t('space.nameLabel')}</span>
              <input
                type="text"
                className="dsh_kb_input"
                maxLength={120}
                value={name}
                placeholder={t('space.namePlaceholder')}
                data-modal-autofocus="true"
                disabled={busy}
                onChange={(e) => {
                  const nextName = e.target.value
                  setName(nextName)
                  if (!slugTouched) {
                    setSlug(suggestKnowledgeSpaceSlug(nextName, existingSlugs))
                  }
                  setError(null)
                }}
              />
            </label>
            <label className="dsh_kb_field">
              <span className="dsh_kb_fieldLabel">{t('space.descLabel')}</span>
              <textarea
                className="dsh_kb_textarea"
                maxLength={500}
                value={description}
                placeholder={t('space.descPlaceholder')}
                disabled={busy}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            <div className="dsh_kb_advanced">
              <button
                type="button"
                className="dsh_kb_advancedSummary"
                aria-expanded={createAdvancedOpen}
                onClick={() => setCreateAdvancedOpen(v => !v)}
              >
                <span>{t('space.createAdvancedSummary')}</span>
                <span aria-hidden="true">{createAdvancedOpen ? '▾' : '▸'}</span>
              </button>
              {createAdvancedOpen && (
                <div className="dsh_kb_advancedBody">
                  <label className="dsh_kb_field">
                    <span className="dsh_kb_fieldLabel">{t('space.slugLabel')}</span>
                    <input
                      type="text"
                      className="dsh_kb_input dsh_kb_mono"
                      maxLength={64}
                      value={slug}
                      placeholder={t('space.slugPlaceholder')}
                      disabled={busy}
                      onChange={(e) => {
                        setSlugTouched(true)
                        setSlug(e.target.value.toLowerCase())
                        setError(null)
                      }}
                    />
                    <span className="dsh_kb_fieldHint">{t('space.slugHint')}</span>
                  </label>
                  <div className="dsh_kb_field">
                    <span className="dsh_kb_fieldLabel">{t('space.syncPolicyLabel')}</span>
                    <div className="dsh_kb_segGroup" role="radiogroup" aria-label={t('space.syncPolicyLabel')}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={syncPolicy === 'auto'}
                        className={`dsh_kb_segBtn ${syncPolicy === 'auto' ? 'is-active' : ''}`}
                        disabled={busy}
                        onClick={() => setSyncPolicy('auto')}
                      >
                        {t('space.syncAuto')}
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={syncPolicy === 'optional'}
                        className={`dsh_kb_segBtn ${syncPolicy === 'optional' ? 'is-active' : ''}`}
                        disabled={busy}
                        onClick={() => setSyncPolicy('optional')}
                      >
                        {t('space.syncOptional')}
                      </button>
                    </div>
                    <span className="dsh_kb_fieldHint">
                      {syncPolicy === 'auto' ? t('space.syncAutoHint') : t('space.syncOptionalHint')}
                    </span>
                  </div>
                  <label className="dsh_kb_checkLine">
                    <span className="dsh_kb_checkboxWrap">
                      <input
                        type="checkbox"
                        className="dsh_kb_checkboxInput"
                        checked={allowContributions}
                        disabled={busy}
                        onChange={(e) => setAllowContributions(e.target.checked)}
                      />
                      <span className="dsh_kb_checkboxMark" aria-hidden="true">
                        <CheckIcon size={10} />
                      </span>
                    </span>
                    <span>{t('space.allowContribLabel')}</span>
                  </label>
                </div>
              )}
            </div>
            <div className="dsh_kb_field">
              <span className="dsh_kb_fieldLabel">
                <span>{t('space.initialMembersLabel')}</span>
                <span>{formatText(t, 'space.selectedMembersCount', { count: selectedInitialMembers.size })}</span>
              </span>
              {orgPicker !== null && !orgPicker.crossDeptAllowed && (
                <span className="dsh_kb_fieldHint">{t('space.crossDeptLimitedHint')}</span>
              )}
              <div className="dsh_kb_searchWrap">
                <span className="dsh_kb_searchIcon" aria-hidden="true"><SearchIcon size={14} /></span>
                <input
                  type="text"
                  className="dsh_kb_searchInput"
                  value={memberQuery}
                  placeholder={t('space.memberSearchPlaceholder')}
                  aria-label={t('space.memberSearchPlaceholder')}
                  disabled={busy}
                  onChange={(e) => setMemberQuery(e.target.value)}
                />
              </div>
              <div className="dsh_kb_memberBox">
                {orgLoading ? (
                  <div className="dsh_kb_emptyState">{t('space.orgPickerLoading')}</div>
                ) : candidates.length === 0 ? (
                  <div className="dsh_kb_emptyState">{t('space.orgPickerEmpty')}</div>
                ) : (
                  candidates.map((user) => {
                    const role = selectedInitialMembers.get(user.id)
                    const checked = role !== undefined
                    const deptName = user.departmentId !== null ? deptNameById.get(user.departmentId) : undefined
                    return (
                      <div key={user.id} className="dsh_kb_memberRoleRow">
                        <label className="dsh_kb_checkboxWrap">
                          <input
                            type="checkbox"
                            className="dsh_kb_checkboxInput"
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
                          <span className="dsh_kb_checkboxMark" aria-hidden="true"><CheckIcon size={10} /></span>
                        </label>
                        <span className="dsh_kb_memberInfo">
                          <span className="dsh_kb_memberName">{user.name}</span>
                          <span className="dsh_kb_memberSub">{[deptName, user.email].filter(Boolean).join(' · ')}</span>
                        </span>
                        {checked && (
                          <div className="dsh_kb_segGroup" role="radiogroup" aria-label={user.name}>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={role === 'read'}
                              className={`dsh_kb_segBtn is-compact ${role === 'read' ? 'is-active' : ''}`}
                              disabled={busy}
                              onClick={() => setSelectedInitialMembers(prev => new Map(prev).set(user.id, 'read'))}
                            >
                              {t('space.roleRead')}
                            </button>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={role === 'maintain'}
                              className={`dsh_kb_segBtn is-compact ${role === 'maintain' ? 'is-active' : ''}`}
                              disabled={busy}
                              onClick={() => setSelectedInitialMembers(prev => new Map(prev).set(user.id, 'maintain'))}
                            >
                              {t('space.roleMaintain')}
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
          <div className="dsh_kb_modalFooter">
            <span className="dsh_kb_footerSummary">
              {formatText(t, 'space.selectedMembersCount', { count: selectedInitialMembers.size })}
            </span>
            <div className="dsh_kb_modalActions">
              <button type="button" className="dsh_kb_actionBtn is-outline" disabled={busy} onClick={handleClose}>
                {t('attach.cancel')}
              </button>
              <button
                type="button"
                className="dsh_kb_actionBtn is-primary"
                disabled={busy || quotaReached || name.trim() === '' || slug.trim() === ''}
                onClick={() => { void handleCreateSubmit() }}
              >
                {busy ? t('space.creating') : t('space.createSubmit')}
              </button>
            </div>
          </div>
        </>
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
        <>
          <div className="dsh_kb_modalHeader">
            <div className="dsh_kb_modalTitleWrap">
              <h3 className="dsh_kb_modalTitle">{t('space.membersTitle')}</h3>
              <p className="dsh_kb_modalSubtitle">{modal.space.name}</p>
            </div>
            <Tooltip label={t('attach.close')} side="bottom">
              <button type="button" className="dsh_kb_iconClose" aria-label={t('attach.close')} disabled={busy} onClick={handleClose}>
                <CloseIcon size={14} />
              </button>
            </Tooltip>
          </div>
          {error !== null && (
            <div className="dsh_kb_inlineError" role="alert">
              <span className="dsh_kb_inlineErrorText">{error}</span>
              {!membersLoading && !membersLoaded && (
                <button
                  type="button"
                  className="dsh_kb_actionBtn is-outline"
                  onClick={() => setMembersRetryNonce(n => n + 1)}
                >
                  {t('space.retryLoad')}
                </button>
              )}
            </div>
          )}
          <div className="dsh_kb_modalForm">
            <p className="dsh_kb_fieldHint">{t('space.membersDesc')}</p>
            {orgPicker !== null && !orgPicker.crossDeptAllowed && (
              <p className="dsh_kb_fieldHint">{t('space.crossDeptLimitedHint')}</p>
            )}
            {hasRemoval && (
              <p className="dsh_kb_fieldHint">{t('space.membersRemoveHint')}</p>
            )}
            {membersLoading ? (
              <div className="dsh_kb_emptyState">{t('panel.sharersLoading')}</div>
            ) : !membersLoaded ? null : (
              <>
                {managers.length > 0 && (
                  <div className="dsh_kb_field">
                    <span className="dsh_kb_memberGroupTitle">
                      <LockIcon size={12} />
                      <span>{t('space.membersManagersGroup')}</span>
                    </span>
                    <div className="dsh_kb_memberBox">
                      {managers.map((m) => (
                        <div key={m.id} className="dsh_kb_memberRoleRow">
                          <span className="dsh_kb_memberInfo">
                            <span className="dsh_kb_memberName">{m.name}</span>
                            <span className="dsh_kb_memberSub">{[m.departmentName, m.email].filter(Boolean).join(' · ')}</span>
                          </span>
                          <span className="dsh_kb_badge is-ok">{t('space.roleManage')}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {protectedMembers.length > 0 && (
                  <div className="dsh_kb_field">
                    <span className="dsh_kb_memberGroupTitle">
                      <LockIcon size={12} />
                      <span>{t('space.membersProtectedGroup')}</span>
                    </span>
                    <div className="dsh_kb_memberBox">
                      {protectedMembers.map((m) => (
                        <div key={m.id} className="dsh_kb_memberRoleRow">
                          <span className="dsh_kb_memberInfo">
                            <span className="dsh_kb_memberName">{m.name}</span>
                            <span className="dsh_kb_memberSub">{[m.departmentName, m.email].filter(Boolean).join(' · ')}</span>
                          </span>
                          <span className="dsh_kb_badge">
                            {m.spacePermission === 'maintain' ? t('space.roleMaintain') : t('space.roleRead')} · {t('space.membersProtectedHint')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="dsh_kb_field">
                  <span className="dsh_kb_fieldLabel">
                    <span>{t('space.membersEditableGroup')}</span>
                    <span>{formatText(t, 'space.selectedMembersCount', { count: editableRoles.size })}</span>
                  </span>
                  <div className="dsh_kb_searchWrap">
                    <span className="dsh_kb_searchIcon" aria-hidden="true"><SearchIcon size={14} /></span>
                    <input
                      type="text"
                      className="dsh_kb_searchInput"
                      value={memberQuery}
                      placeholder={t('space.membersAddPlaceholder')}
                      aria-label={t('space.membersAddPlaceholder')}
                      data-modal-autofocus="true"
                      disabled={busy}
                      onChange={(e) => setMemberQuery(e.target.value)}
                    />
                  </div>
                  <div className="dsh_kb_memberBox">
                    {filteredCandidates.length === 0 ? (
                      <div className="dsh_kb_emptyState">{t('space.orgPickerEmpty')}</div>
                    ) : (
                      filteredCandidates.map((user) => {
                        const role = editableRoles.get(user.id)
                        const checked = role !== undefined
                        const deptName = user.departmentId !== null ? deptNameById.get(user.departmentId) : undefined
                        return (
                          <div key={user.id} className="dsh_kb_memberRoleRow">
                            <label className="dsh_kb_checkboxWrap">
                              <input
                                type="checkbox"
                                className="dsh_kb_checkboxInput"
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
                              <span className="dsh_kb_checkboxMark" aria-hidden="true"><CheckIcon size={10} /></span>
                            </label>
                            <span className="dsh_kb_memberInfo">
                              <span className="dsh_kb_memberName">{user.name}</span>
                              <span className="dsh_kb_memberSub">{[deptName, user.email].filter(Boolean).join(' · ')}</span>
                            </span>
                            {checked && (
                              <div className="dsh_kb_segGroup" role="radiogroup" aria-label={user.name}>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={role === 'read'}
                                  className={`dsh_kb_segBtn is-compact ${role === 'read' ? 'is-active' : ''}`}
                                  disabled={busy}
                                  onClick={() => setEditableRoles(prev => new Map(prev).set(user.id, 'read'))}
                                >
                                  {t('space.roleRead')}
                                </button>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={role === 'maintain'}
                                  className={`dsh_kb_segBtn is-compact ${role === 'maintain' ? 'is-active' : ''}`}
                                  disabled={busy}
                                  onClick={() => setEditableRoles(prev => new Map(prev).set(user.id, 'maintain'))}
                                >
                                  {t('space.roleMaintain')}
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
          <div className="dsh_kb_modalFooter">
            <span className="dsh_kb_footerSummary">
              {membersLoaded ? formatText(t, 'space.totalMembersCount', { count: editableRoles.size + managers.length + protectedMembers.length }) : ''}
            </span>
            <div className="dsh_kb_modalActions">
              <button type="button" className="dsh_kb_actionBtn is-outline" disabled={busy} onClick={handleClose}>
                {t('attach.cancel')}
              </button>
              <button
                type="button"
                className="dsh_kb_actionBtn is-primary"
                disabled={busy || membersLoading || !membersLoaded}
                onClick={() => { void handleMembersSubmit() }}
              >
                {busy ? t('panel.saving') : t('panel.save')}
              </button>
            </div>
          </div>
        </>
      )
    }

    if (modal.kind === 'settings') {
      const unchanged = name.trim() === modal.space.name
        && description.trim() === (modal.space.description ?? '')
        && syncPolicy === modal.space.syncPolicy
        && allowContributions === (modal.space.allowContributions !== false)
      return (
        <>
          <div className="dsh_kb_modalHeader">
            <div className="dsh_kb_modalTitleWrap">
              <h3 className="dsh_kb_modalTitle">{t('space.settingsTitle')}</h3>
              <p className="dsh_kb_modalSubtitle dsh_kb_mono">{modal.space.slug}</p>
            </div>
            <Tooltip label={t('attach.close')} side="bottom">
              <button type="button" className="dsh_kb_iconClose" aria-label={t('attach.close')} disabled={busy} onClick={handleClose}>
                <CloseIcon size={14} />
              </button>
            </Tooltip>
          </div>
          {error !== null && (
            <div className="dsh_kb_inlineError" role="alert">
              <span className="dsh_kb_inlineErrorText">{error}</span>
            </div>
          )}
          <div className="dsh_kb_modalForm">
            <label className="dsh_kb_field">
              <span className="dsh_kb_fieldLabel">{t('space.nameLabel')}</span>
              <input
                type="text"
                className="dsh_kb_input"
                maxLength={120}
                value={name}
                data-modal-autofocus="true"
                disabled={busy}
                onChange={(e) => { setName(e.target.value); setError(null) }}
              />
            </label>
            <label className="dsh_kb_field">
              <span className="dsh_kb_fieldLabel">{t('space.descLabel')}</span>
              <textarea
                className="dsh_kb_textarea"
                maxLength={500}
                value={description}
                placeholder={t('space.descPlaceholder')}
                disabled={busy}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            <div className="dsh_kb_field">
              <span className="dsh_kb_fieldLabel">{t('space.syncPolicyLabel')}</span>
              <div className="dsh_kb_segGroup" role="radiogroup" aria-label={t('space.syncPolicyLabel')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={syncPolicy === 'auto'}
                  className={`dsh_kb_segBtn ${syncPolicy === 'auto' ? 'is-active' : ''}`}
                  disabled={busy}
                  onClick={() => setSyncPolicy('auto')}
                >
                  {t('space.syncAuto')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={syncPolicy === 'optional'}
                  className={`dsh_kb_segBtn ${syncPolicy === 'optional' ? 'is-active' : ''}`}
                  disabled={busy}
                  onClick={() => setSyncPolicy('optional')}
                >
                  {t('space.syncOptional')}
                </button>
              </div>
            </div>
            <label className="dsh_kb_checkLine">
              <span className="dsh_kb_checkboxWrap">
                <input
                  type="checkbox"
                  className="dsh_kb_checkboxInput"
                  checked={allowContributions}
                  disabled={busy}
                  onChange={(e) => setAllowContributions(e.target.checked)}
                />
                <span className="dsh_kb_checkboxMark" aria-hidden="true"><CheckIcon size={10} /></span>
              </span>
              <span>{t('space.allowContribLabel')}</span>
            </label>
            {typeof ctx.remote.knowledge?.archiveSpace === 'function' && (
              <div className="dsh_kb_dangerZone">
                <div className="dsh_kb_dangerMeta">
                  <span className="dsh_kb_dangerTitle">{t('space.dangerTitle')}</span>
                  <span className="dsh_kb_dangerDesc">{t('space.dangerDesc')}</span>
                </div>
                <button
                  type="button"
                  className="dsh_kb_btn"
                  disabled={busy}
                  onClick={() => onOpenArchive(modal.space)}
                >
                  {t('space.archiveBtn')}
                </button>
              </div>
            )}
          </div>
          {discardBar}
          <div className="dsh_kb_modalFooter">
            <span className="dsh_kb_footerSummary" />
            <div className="dsh_kb_modalActions">
              <button type="button" className="dsh_kb_actionBtn is-outline" disabled={busy} onClick={handleClose}>
                {t('attach.cancel')}
              </button>
              <button
                type="button"
                className="dsh_kb_actionBtn is-primary"
                disabled={busy || unchanged || name.trim() === ''}
                onClick={() => { void handleSettingsSubmit() }}
              >
                {busy ? t('panel.saving') : t('panel.save')}
              </button>
            </div>
          </div>
        </>
      )
    }

    return (
      <>
        <div className="dsh_kb_confirmHead">
          <span className="dsh_kb_warnIconWrap" aria-hidden="true">
            <AlertTriangleIcon size={16} />
          </span>
          <div className="dsh_kb_modalTitleWrap">
            <h3 className="dsh_kb_modalTitle">{t('space.archiveConfirmTitle')}</h3>
            <p className="dsh_kb_modalSubtitle">
              {formatText(t, 'space.archiveConfirmDesc', { name: modal.space.name })}
            </p>
          </div>
        </div>
        {error !== null && (
          <div className="dsh_kb_inlineError" role="alert">
            <span className="dsh_kb_inlineErrorText">{error}</span>
          </div>
        )}
        <div className="dsh_kb_modalFooter">
          <span className="dsh_kb_footerSummary" />
          <div className="dsh_kb_modalActions">
            <button
              type="button"
              className="dsh_kb_actionBtn is-outline"
              data-modal-autofocus="true"
              disabled={busy}
              onClick={handleClose}
            >
              {t('attach.cancel')}
            </button>
            <button
              type="button"
              className="dsh_kb_actionBtn is-danger"
              disabled={busy}
              onClick={() => { void handleArchiveSubmit() }}
            >
              {busy ? t('space.archiving') : t('space.archiveConfirmBtn')}
            </button>
          </div>
        </div>
      </>
    )
  }

  const label = modal.kind === 'create'
    ? t('space.createTitle')
    : modal.kind === 'members'
      ? t('space.membersTitle')
      : modal.kind === 'settings'
        ? t('space.settingsTitle')
        : t('space.archiveConfirmTitle')

  const node = (
    <div
      className="dsh_kb_modalBackdrop"
      role="presentation"
      onPointerDown={(e) => { backdropPointerDownRef.current = e.target === e.currentTarget }}
      onClick={(e) => {
        if (backdropPointerDownRef.current && e.target === e.currentTarget) handleClose()
        backdropPointerDownRef.current = false
      }}
    >
      <div
        ref={modalCardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="dsh_kb_modalCard"
        onClick={(e) => { e.stopPropagation() }}
      >
        {renderModalCard()}
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}
