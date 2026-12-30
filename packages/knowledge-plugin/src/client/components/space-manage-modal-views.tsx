import {
  suggestKnowledgeSpaceSlug,
  type KnowledgeOrgPickerData,
  type KnowledgeSpaceMemberItem,
  type KnowledgeSpaceState,
} from '../../shared/types.ts'
import { formatText } from '../format.ts'
import { AlertTriangleIcon, CheckIcon, CloseIcon, LockIcon, SearchIcon } from '../icons.tsx'
import type { KnowledgeClientContext, TranslateFn } from '../types.ts'
import type { SpaceManageModalState } from './SpaceManageModals.tsx'
import { Tooltip } from './Tooltip.tsx'

export interface SpaceManageModalCardCtx {
  readonly allowContributions: boolean
  readonly busy: boolean
  readonly createAdvancedOpen: boolean
  readonly createdCount: number
  readonly ctx: KnowledgeClientContext
  readonly deptNameById: Map<string, string>
  readonly description: string
  readonly discardBar: React.ReactElement | null
  readonly editableRoles: Map<string, "read" | "maintain">
  readonly error: string | null
  readonly existingSlugs: string[]
  readonly handleArchiveSubmit: () => Promise<void>
  readonly handleClose: () => void
  readonly handleCreateSubmit: () => Promise<void>
  readonly handleMembersSubmit: () => Promise<void>
  readonly handleSettingsSubmit: () => Promise<void>
  readonly label: string
  readonly maxSpaces: number
  readonly memberQuery: string
  readonly membersLoaded: boolean
  readonly membersLoading: boolean
  readonly modal: SpaceManageModalState
  readonly name: string
  readonly onOpenArchive: (space: KnowledgeSpaceState) => void
  readonly orgLoading: boolean
  readonly orgPicker: KnowledgeOrgPickerData | null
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
  readonly spaceMembers: KnowledgeSpaceMemberItem[]
  readonly syncPolicy: "auto" | "optional"
  readonly t: TranslateFn
}


export function renderSpaceManageModalCard(viewCtx: SpaceManageModalCardCtx) {
  const {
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
  } = viewCtx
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
  return renderModalCard()
}
