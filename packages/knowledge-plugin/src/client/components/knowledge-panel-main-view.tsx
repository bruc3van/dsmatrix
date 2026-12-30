import type { KeyboardEvent } from 'react'
import { type NodeCheckState } from '../selection.ts'
import { createPortal } from 'react-dom'
import {
  getScopedKnowledgeMaintainPrefixes,
  type KnowledgeAttachmentRef,
  type KnowledgeEntryItem,
  type KnowledgeSnapshot,
  type KnowledgeSpaceMemberItem,
  type KnowledgeSpaceState,
} from '../../shared/types.ts'
import { formatSize, formatText } from '../format.ts'
import {
  BookIcon,
  CheckIcon,
  CloseIcon,
  FolderPlusIcon,
  InboxIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SettingsIcon,
  SlidersIcon,
  UploadIcon,
  UsersIcon,
} from '../icons.tsx'
import {
  type KnowledgeClientStore,
} from '../store.ts'
import type { KnowledgeClientContext, TranslateFn } from '../types.ts'
import { SpaceManageModals, type SpaceManageModalState } from './SpaceManageModals.tsx'
import { Tooltip } from './Tooltip.tsx'
import {
  extractDroppedFiles,
  } from './knowledge-panel-helpers.ts'

export interface KnowledgePanelMainViewCtx {
  readonly activeIsManager: boolean
  readonly activeSessionId: string | undefined
  readonly activeSpace: KnowledgeSpaceState | undefined
  readonly activeSpaceSynced: boolean
  readonly canCreateFolder: boolean
  readonly canCreateSpace: boolean
  readonly canOpenSubmissions: boolean
  readonly closeSharersDialog: () => void
  readonly copyEntryPath: (entry: KnowledgeEntryItem) => Promise<void>
  readonly createMaxSpaces: number
  readonly createQuotaReached: boolean
  readonly createUsedSpaces: number
  readonly creatingFolder: boolean
  readonly ctx: KnowledgeClientContext
  readonly defaultUploadPrefix: string | null
  readonly errorMsg: string | null
  readonly fallbackEntry: KnowledgeEntryItem | null
  readonly fileInputRef: React.RefObject<HTMLInputElement | null>
  readonly folderBusy: boolean
  readonly handleCloseSpaceModal: () => void
  readonly handleCreateFolder: () => Promise<void>
  readonly handleOpenArchiveModal: (space: KnowledgeSpaceState) => void
  readonly handleSaveSharers: () => Promise<void>
  readonly handleSpaceArchived: (archived: KnowledgeSpaceState) => void
  readonly handleSpaceCreated: (created: KnowledgeSpaceState) => void
  readonly handleSpaceMembersSaved: (spaceId: string) => void
  readonly handleSpaceUpdated: (updated: KnowledgeSpaceState) => void
  readonly handleSubscription: (spaceId: string, nextSubscribed: boolean) => Promise<void>
  readonly handleSyncNow: () => Promise<void>
  readonly handleToggleAttach: (ref: KnowledgeAttachmentRef, space: KnowledgeSpaceState) => Promise<void>
  readonly hasSyncedSpaces: boolean
  readonly loadReviews: (scopeOverride?: "pending" | "mine") => Promise<void>
  readonly newFolderPath: string
  readonly notice: string | null
  readonly onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void
  readonly openExternal: (entry: KnowledgeEntryItem) => Promise<void>
  readonly panelDragActive: boolean
  readonly panelDragDepthRef: React.RefObject<number>
  readonly renderContent: () => React.ReactElement | null
  readonly reviewScope: "pending" | "mine"
  readonly search: string
  readonly searchInputRef: React.RefObject<HTMLInputElement | null>
  readonly searchOpen: boolean
  readonly selectSpace: (spaceId: string) => void
  readonly setCreatingFolder: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setDropTargetPrefix: (next: string | ((prev: string | null) => string | null) | null) => void
  readonly setErrorMsg: (next: string | ((prev: string | null) => string | null) | null) => void
  readonly setNewFolderPath: (next: string | ((prev: string) => string)) => void
  readonly setNotice: (next: string | ((prev: string | null) => string | null) | null) => void
  readonly setPanelDragActive: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setReviewScope: (next: "pending" | "mine" | ((prev: "pending" | "mine") => "pending" | "mine")) => void
  readonly setSearch: (next: string | ((prev: string) => string)) => void
  readonly setSearchOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setSharersDialog: (next: { spaceId: string; pathPrefix: string; members: KnowledgeSpaceMemberItem[]; selectedIds: Set<string>; query: string; loading: boolean; error: string | null; } | ((prev: { spaceId: string; pathPrefix: string; members: KnowledgeSpaceMemberItem[]; selectedIds: Set<string>; query: string; loading: boolean; error: string | null; } | null) => { spaceId: string; pathPrefix: string; members: KnowledgeSpaceMemberItem[]; selectedIds: Set<string>; query: string; loading: boolean; error: string | null; } | null) | null) => void
  readonly setShowReviews: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setSpaceModal: (next: SpaceManageModalState | ((prev: SpaceManageModalState | null) => SpaceManageModalState | null) | null) => void
  readonly sharerBackdropPointerDownRef: React.RefObject<boolean>
  readonly sharerModalRef: React.RefObject<HTMLDivElement | null>
  readonly sharersDialog: { spaceId: string; pathPrefix: string; members: KnowledgeSpaceMemberItem[]; selectedIds: Set<string>; query: string; loading: boolean; error: string | null; } | null
  readonly sharersSaving: boolean
  readonly showReviews: boolean
  readonly snap: KnowledgeSnapshot
  readonly spaceCheckState: NodeCheckState
  readonly spaceModal: SpaceManageModalState | null
  readonly store: KnowledgeClientStore
  readonly t: TranslateFn
  readonly toolbarUploadLabel: string
  readonly triggerUpload: (targetPrefix: string) => void
  readonly cancelUpload: () => void
  readonly uploadBrowserFiles: (files: File[], targetPrefix: string) => Promise<void>
  readonly uploading: boolean
  readonly uploadProgress: string
  readonly uploadTargetPrefixRef: React.RefObject<string>
}


export function renderKnowledgePanelMainView(viewCtx: KnowledgePanelMainViewCtx) {
  const {
    activeIsManager,
    activeSessionId,
    activeSpace,
    activeSpaceSynced,
    canCreateFolder,
    canCreateSpace,
    canOpenSubmissions,
    closeSharersDialog,
    copyEntryPath,
    createMaxSpaces,
    createQuotaReached,
    createUsedSpaces,
    creatingFolder,
    ctx,
    defaultUploadPrefix,
    errorMsg,
    fallbackEntry,
    fileInputRef,
    folderBusy,
    handleCloseSpaceModal,
    handleCreateFolder,
    handleOpenArchiveModal,
    handleSaveSharers,
    handleSpaceArchived,
    handleSpaceCreated,
    handleSpaceMembersSaved,
    handleSpaceUpdated,
    handleSubscription,
    handleSyncNow,
    handleToggleAttach,
    hasSyncedSpaces,
    loadReviews,
    newFolderPath,
    notice,
    onSearchKeyDown,
    openExternal,
    panelDragActive,
    panelDragDepthRef,
    renderContent,
    reviewScope,
    search,
    searchInputRef,
    searchOpen,
    selectSpace,
    setCreatingFolder,
    setDropTargetPrefix,
    setErrorMsg,
    setNewFolderPath,
    setNotice,
    setPanelDragActive,
    setReviewScope,
    setSearch,
    setSearchOpen,
    setSharersDialog,
    setShowReviews,
    setSpaceModal,
    sharerBackdropPointerDownRef,
    sharerModalRef,
    sharersDialog,
    sharersSaving,
    showReviews,
    snap,
    spaceCheckState,
    spaceModal,
    store,
    t,
    toolbarUploadLabel,
    triggerUpload,
    cancelUpload,
    uploadBrowserFiles,
    uploading,
    uploadProgress,
    uploadTargetPrefixRef,
  } = viewCtx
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
          const files = Array.from(e.target.files ?? [])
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
                    const initialScope = activeSpace?.permission === 'maintain' ? reviewScope : 'mine'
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
                onClick={(e) => store.openAttachModal(activeSessionId, e.currentTarget)}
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
          {snap.spaces.map((space: KnowledgeSpaceState) => {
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
            {(() => {
              const scopedPaths = getScopedKnowledgeMaintainPrefixes(activeSpace)
              if (scopedPaths.length > 0) {
                return (
                  <Tooltip label={formatText(t, 'perm.scopedMaintainHint', { paths: scopedPaths.join('、') })} side="bottom">
                    <span className="dsh_kb_badge">{t('perm.scopedMaintain')}</span>
                  </Tooltip>
                )
              }
              return (
                <span className={`dsh_kb_badge ${activeIsManager ? 'is-ok' : ''}`}>
                  {activeIsManager
                    ? t('perm.manager')
                    : activeSpace.permission === 'maintain'
                      ? t('perm.maintain')
                      : t('perm.read')}
                </span>
              )
            })()}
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
          <button type="button" className="dsh_kb_miniBtn" onClick={cancelUpload}>
            {t('browse.cancelUpload')}
          </button>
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
          const dropped = extractDroppedFiles(e.dataTransfer)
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
