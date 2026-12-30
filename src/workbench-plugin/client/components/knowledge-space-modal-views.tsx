import { suggestKnowledgeSpaceSlug } from '../shared/kb-slug.ts'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeOrgPickerData,
  WorkbenchKnowledgeSpace,
  WorkbenchKnowledgeSpaceMember,
  } from '../types.ts'
import { Tooltip } from './Tooltip.tsx'
import type { WorkbenchKbSpaceModal } from './KnowledgeSpaceModals.tsx'

export function CloseIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 6 6 18" vectorEffect="non-scaling-stroke" />
      <path d="m6 6 12 12" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function LockIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.35} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5" vectorEffect="non-scaling-stroke" />
      <path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function CheckIcon() {
  return (
    <svg width={10} height={10} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 6.2 5 8.6l4.5-5.2" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function WarnIcon() {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.86 2.86 1.82 11.6A1.32 1.32 0 0 0 2.96 13.6h10.08a1.32 1.32 0 0 0 1.14-2L9.14 2.86a1.32 1.32 0 0 0-2.28 0Z" vectorEffect="non-scaling-stroke" />
      <path d="M8 6v3.25" vectorEffect="non-scaling-stroke" />
      <circle cx="8" cy="11.25" r="0.65" fill="currentColor" stroke="none" />
    </svg>
  )
}

export interface SpaceModalViewsCtx {
  readonly actions: WorkbenchKnowledgeActions | undefined
  readonly allowContributions: boolean
  readonly busy: boolean
  readonly cardRef: React.RefObject<HTMLDivElement | null>
  readonly createAdvancedOpen: boolean
  readonly createdCount: number
  readonly deptNameById: Map<string, string>
  readonly description: string
  readonly discardBar: React.ReactElement | null
  readonly editableRoles: Map<string, "read" | "maintain">
  readonly error: string | null
  readonly existingSlugs: string[]
  readonly handleClose: () => void
  readonly handleCreateSubmit: () => Promise<void>
  readonly handleMembersSubmit: () => Promise<void>
  readonly handleSettingsSubmit: () => Promise<void>
  readonly maxSpaces: number
  readonly memberQuery: string
  readonly membersLoaded: boolean
  readonly membersLoading: boolean
  readonly modal: WorkbenchKbSpaceModal
  readonly name: string
  readonly onBackdropClick: (e: { target: EventTarget | null; currentTarget: EventTarget | null; }) => void
  readonly onBackdropPointerDown: (e: { target: EventTarget | null; currentTarget: EventTarget | null; }) => void
  readonly onOpenArchive: (space: WorkbenchKnowledgeSpace) => void
  readonly orgLoading: boolean
  readonly orgPicker: WorkbenchKnowledgeOrgPickerData | null
  readonly quotaReached: boolean
  readonly selectedInitialMembers: Map<string, "read" | "maintain">
  readonly setAllowContributions: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setCreateAdvancedOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setDescription: (next: string | ((prev: string) => string)) => void
  readonly setEditableRoles: (next: Map<string, "read" | "maintain"> | ((prev: Map<string, "read" | "maintain">) => Map<string, "read" | "maintain">)) => void
  readonly setError: (next: string | ((prev: string | null) => string | null) | null) => void
  readonly setMemberQuery: (next: string | ((prev: string) => string)) => void
  readonly setMembersRetryNonce: (next: number | ((prev: number) => number)) => void
  readonly setName: (next: string | ((prev: string) => string)) => void
  readonly setSelectedInitialMembers: (next: Map<string, "read" | "maintain"> | ((prev: Map<string, "read" | "maintain">) => Map<string, "read" | "maintain">)) => void
  readonly setSlug: (next: string | ((prev: string) => string)) => void
  readonly setSlugTouched: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setSyncPolicy: (next: "auto" | "optional" | ((prev: "auto" | "optional") => "auto" | "optional")) => void
  readonly slug: string
  readonly slugTouched: boolean
  readonly spaceMembers: WorkbenchKnowledgeSpaceMember[]
  readonly syncPolicy: "auto" | "optional"
  readonly t: TranslateFn
}


export function renderSpaceModalViews(viewCtx: SpaceModalViewsCtx) {
  const {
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
  } = viewCtx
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
  return null
}
