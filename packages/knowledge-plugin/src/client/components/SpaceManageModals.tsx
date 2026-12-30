import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  type KnowledgeCreationPolicy,
  type KnowledgeOrgPickerData,
  type KnowledgeSpaceMemberItem,
  type KnowledgeSpaceMemberWriteItem,
  type KnowledgeSpaceState,
} from '../../shared/types.ts'
import { formatRemoteError, formatUnknownError } from '../format.ts'
import type { KnowledgeClientContext, TranslateFn } from '../types.ts'
import { renderSpaceManageModalCard } from './space-manage-modal-views.tsx'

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
          setError(formatUnknownError(err, tRef.current('space.membersLoadFail'), tRef.current, { forbiddenKey: 'err.spaceForbidden' }))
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
      setError(formatUnknownError(err, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' }))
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
      setError(formatUnknownError(err, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' }))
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
      setError(formatUnknownError(err, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' }))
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
      setError(formatUnknownError(err, t('browse.saveFail'), t, { forbiddenKey: 'err.spaceForbidden' }))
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

  const label = modal.kind === 'create'
    ? t('space.createTitle')
    : modal.kind === 'members'
      ? t('space.membersTitle')
      : modal.kind === 'settings'
        ? t('space.settingsTitle')
        : t('space.archiveConfirmTitle')

  const renderModalCard = () => renderSpaceManageModalCard({
    allowContributions,
    busy,
    createAdvancedOpen,
    createdCount,
    ctx,
    deptNameById,
    description,
    discardBar,
    editableRoles,
    error,
    existingSlugs,
    handleArchiveSubmit,
    handleClose,
    handleCreateSubmit,
    handleMembersSubmit,
    handleSettingsSubmit,
    label,
    maxSpaces,
    memberQuery,
    membersLoaded,
    membersLoading,
    modal,
    name,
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
