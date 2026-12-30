import { type ReactNode } from 'react'
import { SearchIcon } from '../icons.tsx'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeDocument,
  WorkbenchKnowledgeSpace,
  WorkbenchKnowledgeSubmission,
} from '../types.ts'
import {
  type WorkbenchKbMoveTarget,
} from './KnowledgeMoveModal.tsx'
import { type WorkbenchKbSpaceModal } from './KnowledgeSpaceModals.tsx'
import { Tooltip } from './Tooltip.tsx'
import {
  canMaintainWorkbenchPath,
  canManageWorkbenchFolderEntry,
  ChevronGlyph,
  FileGlyph,
  FolderGlyph,
  formatBytes,
  getScopedWorkbenchMaintainPrefixes,
  isScopedWorkbenchFolderMaintainer,
  LIST_PAGE_SIZE,
  normalizeKbPrefix,
  resolveWorkbenchTreeFolderPath,
  type WorkbenchKbTreeNode,
} from './knowledge-tab-helpers.tsx'

export interface KnowledgeTabMainViewCtx {
  readonly actions: WorkbenchKnowledgeActions | undefined
  readonly activeCanMaintain: boolean
  readonly activeIsManager: boolean
  readonly activeSpace: WorkbenchKnowledgeSpace | null
  readonly breadcrumbs: { path: string; label: string; }[]
  readonly busyDownloadPath: string | null
  readonly busySubActionId: string | null
  readonly busySubSpaceId: string | null
  readonly canCreateInCurrentFolder: boolean
  readonly canCreateSpace: boolean
  readonly canUploadInCurrentFolder: boolean
  readonly closePreview: () => void
  readonly createMaxSpaces: number
  readonly createQuotaReached: boolean
  readonly createUsedSpaces: number
  readonly docsError: string | null
  readonly docsLoading: boolean
  readonly handleDownload: (spaceId: string, relPath: string) => Promise<void>
  readonly handleDownloadSubmission: (submissionId: string) => Promise<void>
  readonly handleOpenPreview: (spaceId: string, doc: WorkbenchKnowledgeDocument) => Promise<void>
  readonly handlePreviewSubmission: (sub: WorkbenchKnowledgeSubmission) => Promise<void>
  readonly handleReviewSubmission: (sub: WorkbenchKnowledgeSubmission, decision: "approve" | "reject") => Promise<void>
  readonly handleSync: () => Promise<void>
  readonly handleToggleSubscription: (space: WorkbenchKnowledgeSpace) => Promise<void>
  readonly handleCancelUpload: () => void
  readonly handleUploadFiles: (fileList: FileList | null) => Promise<void>
  readonly handleWithdrawSubmission: (sub: WorkbenchKnowledgeSubmission) => Promise<void>
  readonly hasAuthError: boolean
  readonly knownFilePaths: Set<string>
  readonly loadedSpaceKeyRef: React.RefObject<string>
  readonly openSharersDialog: (pathPrefix: string) => Promise<void>
  readonly renderTreeRows: (node: WorkbenchKbTreeNode) => ReactNode[]
  readonly reviewNotes: Record<string, string>
  readonly search: string
  readonly searchInput: string
  readonly selectedFolder: string
  readonly selectFolder: (path: string, shouldExpand?: boolean) => void
  readonly setDeleteDialog: (next: { kind: "doc"; docId: string; name: string; expectedVersion: number; expectedRevision?: number; } | { kind: "folder"; path: string; recursive: boolean; } | ((prev: { kind: "doc"; docId: string; name: string; expectedVersion: number; expectedRevision?: number; } | { kind: "folder"; path: string; recursive: boolean; } | null) => { kind: "doc"; docId: string; name: string; expectedVersion: number; expectedRevision?: number; } | { kind: "folder"; path: string; recursive: boolean; } | null) | null) => void
  readonly setMoveDialog: (next: WorkbenchKbMoveTarget | ((prev: WorkbenchKbMoveTarget | null) => WorkbenchKbMoveTarget | null) | null) => void
  readonly setNewFolderName: (next: string | ((prev: string) => string)) => void
  readonly setNewFolderOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setRenameDialog: (next: { kind: "folder"; fromPath: string; parentPath: string; originalName: string; value: string; } | { kind: "doc"; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number; } | ((prev: { kind: "folder"; fromPath: string; parentPath: string; originalName: string; value: string; } | { kind: "doc"; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number; } | null) => { kind: "folder"; fromPath: string; parentPath: string; originalName: string; value: string; } | { kind: "doc"; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number; } | null) | null) => void
  readonly setReviewNotes: (next: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) => void
  readonly setSearch: (next: string | ((prev: string) => string)) => void
  readonly setSearchInput: (next: string | ((prev: string) => string)) => void
  readonly setSelectedFolder: (next: string | ((prev: string) => string)) => void
  readonly setSelectedSpaceId: (next: string | ((prev: string | null) => string | null) | null) => void
  readonly setSpaceModal: (next: WorkbenchKbSpaceModal | ((prev: WorkbenchKbSpaceModal | null) => WorkbenchKbSpaceModal | null) | null) => void
  readonly setSyncEpoch: (next: number | ((prev: number) => number)) => void
  readonly setViewMode: (next: "files" | "reviews" | "mine" | ((prev: "files" | "reviews" | "mine") => "files" | "reviews" | "mine")) => void
  readonly setVisibleCount: (next: number | ((prev: number) => number)) => void
  readonly sharersCountByFolder: Map<string, number>
  readonly spaces: WorkbenchKnowledgeSpace[]
  readonly statusNotices: React.ReactElement
  readonly submissions: WorkbenchKnowledgeSubmission[]
  readonly submissionsLoading: boolean
  readonly syncBusy: boolean
  readonly syncing: boolean
  readonly t: TranslateFn
  readonly tree: { root: WorkbenchKbTreeNode; nodesByPath: Map<string, WorkbenchKbTreeNode>; ancestorPaths: (rawPath: string) => string[]; }
  readonly treeRef: React.RefObject<HTMLDivElement | null>
  readonly uploadCurrentIsDirect: boolean
  readonly uploading: boolean
  readonly uploadingSpaceId: string | null
  readonly uploadProgress: string
  readonly uploadInputRef: React.RefObject<HTMLInputElement | null>
  readonly viewMode: "files" | "reviews" | "mine"
  readonly visibleCount: number
  readonly visibleEntries: { folders: WorkbenchKbTreeNode[]; files: WorkbenchKnowledgeDocument[]; }
}


export function renderKnowledgeTabMainView(viewCtx: KnowledgeTabMainViewCtx): ReactNode {
  const {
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
  } = viewCtx
  return (
    <>
      {statusNotices}

      <div className="dsh_wb_kb_browser">
        <aside className="dsh_wb_kb_sidebar">
          <div className="dsh_wb_kb_sideHead">
            <span className="dsh_wb_kb_sideTitle">{t('wb.kb.spaces')}</span>
            <div className="dsh_wb_kb_sideHeadBtns">
              {canCreateSpace && (
                <Tooltip
                  label={createQuotaReached ? t('wb.kb.quotaReached', { used: createUsedSpaces, max: createMaxSpaces }) : t('wb.kb.createSpace')}
                  side="top"
                >
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    aria-label={t('wb.kb.createSpace')}
                    aria-disabled={createQuotaReached ? 'true' : undefined}
                    onClick={() => { if (!createQuotaReached) setSpaceModal({ kind: 'create' }) }}
                  >
                    {t('wb.kb.createSpaceShort')}
                  </button>
                </Tooltip>
              )}
              <button type="button" className="dsh_wb_btn" disabled={syncing || syncBusy} onClick={() => { void handleSync() }}>
                {syncing || syncBusy ? t('wb.syncing') : t('wb.kb.syncNow')}
              </button>
            </div>
          </div>

          <div className="dsh_wb_kb_spaceList">
            {spaces.map((space) => {
              const selected = activeSpace?.id === space.id
              return (
                <div key={space.id} className={`dsh_wb_kb_spaceItem ${selected ? 'is-active' : ''}`}>
                  <button
                    type="button"
                    className="dsh_wb_kb_spaceSelect"
                    aria-pressed={selected ? 'true' : 'false'}
                    onClick={() => {
                      if (activeSpace?.id !== space.id) {
                        setSelectedSpaceId(space.id)
                        setSelectedFolder('')
                        setSearch('')
                        closePreview()
                      }
                    }}
                  >
                    <div className="dsh_wb_kb_spaceTop">
                      <span className="dsh_wb_kb_spaceName">{space.name}</span>
                    </div>
                    <div className="dsh_wb_kb_spaceMeta">
                      <span className="dsh_wb_mono">{space.slug}</span>
                      <span className={space.status === 'error' || space.status === 'auth_error' ? 'dsh_wb_kb_statusErr' : undefined}>
                        {t(`wb.kb.status.${space.status}`)}
                      </span>
                    </div>
                    <div className="dsh_wb_kb_spaceTags">
                      <span className="dsh_wb_badge">
                        {space.spaceType === 'project' ? t('wb.kb.spaceType.project') : t('wb.kb.spaceType.department')}
                      </span>
                      {(() => {
                        const scopedPaths = getScopedWorkbenchMaintainPrefixes(space)
                        if (scopedPaths.length > 0) {
                          return (
                            <Tooltip label={t('wb.kb.role.scopedMaintainHint', { paths: scopedPaths.join('、') })} side="top">
                              <span className="dsh_wb_badge">{t('wb.kb.role.scopedMaintain')}</span>
                            </Tooltip>
                          )
                        }
                        return (
                          <span className={`dsh_wb_badge ${space.isManager === true ? 'is-ok' : ''}`}>
                            {space.isManager === true
                              ? t('wb.kb.role.manager')
                              : space.permission === 'maintain'
                                ? t('wb.kb.role.maintain')
                                : t('wb.kb.role.read')}
                          </span>
                        )
                      })()}
                    </div>
                  </button>
                  {space.syncPolicy === 'optional' && (
                    <div className="dsh_wb_kb_spaceFoot">
                      <button
                        type="button"
                        className="dsh_wb_kb_linkBtn"
                        disabled={busySubSpaceId === space.id}
                        onClick={() => { void handleToggleSubscription(space) }}
                      >
                        {space.subscribed ? t('wb.kb.unsubscribe') : t('wb.kb.subscribe')}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          <div className="dsh_wb_kb_treeWrap">
            <div className="dsh_wb_kb_treeTitle">{t('wb.kb.folderTree')}</div>
            <div ref={treeRef} className="dsh_wb_kb_tree" role="tree" aria-label={t('wb.kb.folderTree')}>
              {renderTreeRows(tree.root)}
            </div>
          </div>
        </aside>

        <section className="dsh_wb_kb_main">
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            className="dsh_wb_hiddenInput"
            onChange={(e) => {
              const files = e.target.files
              void handleUploadFiles(files)
              e.target.value = ''
            }}
          />

          {(() => {
            const hasViewTabs = actions?.listSubmissions !== undefined
            const hasSharersBtn = selectedFolder !== '' && activeIsManager && actions?.setFolderSharers !== undefined
            const hasMembersBtn = activeSpace !== null && activeIsManager && activeSpace.spaceType === 'project' && actions?.updateSpaceMembers !== undefined
            const hasSettingsBtn = activeSpace !== null && activeIsManager && actions?.updateSpace !== undefined
            const hasToolbarBtns = viewMode === 'files' && (hasMembersBtn || hasSettingsBtn || hasSharersBtn || canCreateInCurrentFolder || canUploadInCurrentFolder)
            if (!hasViewTabs && !hasToolbarBtns) return null
            return (
              <div className="dsh_wb_kb_viewBar">
                {hasViewTabs ? (
                  <div className="dsh_wb_kb_viewTabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'files' ? 'true' : 'false'}
                      className={`dsh_wb_filterPill ${viewMode === 'files' ? 'is-active' : ''}`}
                      onClick={() => { setViewMode('files') }}
                    >
                      {t('wb.kb.viewMode.files')}
                    </button>
                    {activeCanMaintain && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === 'reviews' ? 'true' : 'false'}
                        className={`dsh_wb_filterPill ${viewMode === 'reviews' ? 'is-active' : ''}`}
                        onClick={() => { setViewMode('reviews') }}
                      >
                        {t('wb.kb.viewMode.reviews')}
                      </button>
                    )}
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'mine' ? 'true' : 'false'}
                      className={`dsh_wb_filterPill ${viewMode === 'mine' ? 'is-active' : ''}`}
                      onClick={() => { setViewMode('mine') }}
                    >
                      {t('wb.kb.viewMode.mine')}
                    </button>
                  </div>
                ) : <div />}
                {hasToolbarBtns && (
                  <div className="dsh_wb_kb_toolbarBtns">
                    {hasMembersBtn && activeSpace !== null && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { setSpaceModal({ kind: 'members', space: activeSpace }) }}
                      >
                        {t('wb.kb.spaceMembers')}
                      </button>
                    )}
                    {hasSettingsBtn && activeSpace !== null && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { setSpaceModal({ kind: 'settings', space: activeSpace }) }}
                      >
                        {t('wb.kb.spaceSettings')}
                      </button>
                    )}
                    {hasSharersBtn && (() => {
                      const currentSharerCount = sharersCountByFolder.get(normalizeKbPrefix(selectedFolder)) ?? 0
                      return (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          onClick={() => { void openSharersDialog(selectedFolder) }}
                        >
                          {currentSharerCount > 0 ? t('wb.kb.sharersCount', { n: currentSharerCount }) : t('wb.kb.sharers')}
                        </button>
                      )
                    })()}
                    {canCreateInCurrentFolder && (
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => {
                          setNewFolderName('')
                          setNewFolderOpen(true)
                        }}
                      >
                        {t('wb.kb.newFolder')}
                      </button>
                    )}
                    {canUploadInCurrentFolder && (() => {
                      const uploadingCurrentSpace = uploading && activeSpace !== null && uploadingSpaceId === activeSpace.id
                      return (
                        <>
                          <button
                            type="button"
                            className="dsh_wb_btn is-primary"
                            disabled={uploading}
                            onClick={() => { uploadInputRef.current?.click() }}
                          >
                            {uploadingCurrentSpace
                              ? (uploadProgress !== '' ? `${t('wb.kb.uploading')} ${uploadProgress}` : t('wb.kb.uploading'))
                              : (uploadCurrentIsDirect ? t('wb.kb.upload') : t('wb.kb.submitUpload'))}
                          </button>
                          {uploadingCurrentSpace && (
                            <button
                              type="button"
                              className="dsh_wb_btn"
                              onClick={handleCancelUpload}
                            >
                              {t('wb.kb.cancelUpload')}
                            </button>
                          )}
                        </>
                      )
                    })()}
                  </div>
                )}
              </div>
            )
          })()}

          {viewMode === 'files' ? (
            <>
              <div className="dsh_wb_kb_toolbar">
                <nav className="dsh_wb_kb_crumbs" aria-label={t('wb.kb.currentFolder')}>
                  {breadcrumbs.map((crumb, idx) => (
                    <span key={crumb.path || 'root'} className="dsh_wb_kb_crumbSeg">
                      {idx > 0 && <span className="dsh_wb_kb_crumbSep">/</span>}
                      {idx === breadcrumbs.length - 1
                        ? <span className="dsh_wb_kb_crumbCurrent">{crumb.label}</span>
                        : (
                          <button type="button" className="dsh_wb_kb_crumbBtn" onClick={() => { selectFolder(crumb.path, false) }}>
                            {crumb.label}
                          </button>
                        )}
                    </span>
                  ))}
                </nav>
                <div className="dsh_wb_searchWrap dsh_wb_kb_search">
                  <span className="dsh_wb_searchIcon"><SearchIcon size={14} /></span>
                  <input
                    type="search"
                    className="dsh_wb_input has-icon"
                    value={searchInput}
                    placeholder={t('wb.kb.searchPlaceholder')}
                    aria-label={t('wb.kb.searchPlaceholder')}
                    onChange={(e) => { setSearchInput(e.target.value) }}
                  />
                </div>
              </div>

              {activeSpace !== null && isScopedWorkbenchFolderMaintainer(activeSpace) && !canCreateInCurrentFolder && search.trim() === '' && (() => {
                const scopedAll = getScopedWorkbenchMaintainPrefixes(activeSpace)
                const scopedDirs = scopedAll.filter(p => !knownFilePaths.has(normalizeKbPrefix(p)))
                if (scopedDirs.length === 0) {
                  return (
                    <div className="dsh_wb_actionBanner" role="status">
                      <span>{t('wb.kb.scopedMaintainFileHint', { paths: scopedAll.join('、') })}</span>
                    </div>
                  )
                }
                const visibleDirs = scopedDirs.slice(0, 4)
                const hiddenCount = scopedDirs.length - visibleDirs.length
                return (
                  <div className="dsh_wb_actionBanner" role="status">
                    <span>{t('wb.kb.scopedMaintainDirHint')}</span>
                    <div className="dsh_wb_kb_toolbarBtns">
                      {visibleDirs.map((dirPath) => {
                        const canonicalPath = resolveWorkbenchTreeFolderPath(tree.nodesByPath, dirPath)
                        return (
                          <button
                            key={`scoped-jump:${dirPath}`}
                            type="button"
                            className="dsh_wb_btn"
                            onClick={() => { selectFolder(canonicalPath, true) }}
                          >
                            {canonicalPath}
                          </button>
                        )
                      })}
                      {hiddenCount > 0 && (
                        <span className="dsh_wb_kb_rowSub">{t('wb.kb.scopedMaintainMore', { n: hiddenCount })}</span>
                      )}
                    </div>
                  </div>
                )
              })()}

              {activeSpace !== null && !hasAuthError && (activeSpace.status === 'error' || activeSpace.status === 'locked') && (
                <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
                  <span>
                    {activeSpace.status === 'locked'
                      ? t('wb.kb.syncLockedBanner', { count: activeSpace.lockedFilesCount ?? activeSpace.lockedFiles?.length ?? 1 })
                      : t('wb.kb.syncErrorBanner', { detail: activeSpace.lastError ?? t('wb.kb.status.error') })}
                  </span>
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

              {docsError !== null && (
                <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
                  <span>{docsError}</span>
                  <button
                    type="button"
                    className="dsh_wb_btn"
                    onClick={() => {
                      loadedSpaceKeyRef.current = ''
                      setSyncEpoch(n => n + 1)
                    }}
                  >
                    {t('wb.kb.retry')}
                  </button>
                </div>
              )}

              {docsLoading ? (
                <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
              ) : visibleEntries.folders.length === 0 && visibleEntries.files.length === 0 ? (
                <div className="dsh_wb_empty">{search.trim() !== '' ? t('wb.kb.noSearchMatch') : t('wb.kb.emptyFolder')}</div>
              ) : (
                <div className="dsh_wb_kb_list">
                  {visibleEntries.folders.map((folder) => {
                    const folderStructureMaintained = canManageWorkbenchFolderEntry(activeSpace, folder.path, knownFilePaths)
                    const isScopedBoundaryDir = !folderStructureMaintained
                      && isScopedWorkbenchFolderMaintainer(activeSpace)
                      && canMaintainWorkbenchPath(activeSpace, `${folder.path}/.folder-probe`, knownFilePaths)
                    const sharerCount = sharersCountByFolder.get(normalizeKbPrefix(folder.path)) ?? 0
                    return (
                      <div key={`row-dir:${folder.path}`} className="dsh_wb_kb_row">
                        <button
                          type="button"
                          className="dsh_wb_kb_rowMainBtn"
                          onClick={() => { selectFolder(folder.path, true) }}
                        >
                          <span className="dsh_wb_kb_rowIcon"><FolderGlyph /></span>
                          <div className="dsh_wb_kb_rowMain">
                            <span className="dsh_wb_kb_rowTitle">{folder.name}</span>
                            <span className="dsh_wb_kb_rowSub">{t('wb.kb.fileCount', { n: folder.totalDocCount })}</span>
                          </div>
                          {isScopedBoundaryDir && (
                            <span className="dsh_wb_badge is-ok">{t('wb.kb.scopedMaintainBadge')}</span>
                          )}
                          <ChevronGlyph expanded={false} />
                        </button>
                        {(activeIsManager || folderStructureMaintained) && (
                          <div className="dsh_wb_kb_rowActions">
                            {activeIsManager && actions?.setFolderSharers !== undefined && (
                              <button
                                type="button"
                                className="dsh_wb_btn"
                                onClick={() => { void openSharersDialog(folder.path) }}
                              >
                                {sharerCount > 0 ? t('wb.kb.sharersCount', { n: sharerCount }) : t('wb.kb.sharers')}
                              </button>
                            )}
                            {folderStructureMaintained && actions?.renameFolder !== undefined && (
                              <>
                                <button
                                  type="button"
                                  className="dsh_wb_btn"
                                  onClick={() => {
                                    const parentPath = folder.path.includes('/') ? folder.path.slice(0, folder.path.lastIndexOf('/')) : ''
                                    setRenameDialog({ kind: 'folder', fromPath: folder.path, parentPath, originalName: folder.name, value: folder.name })
                                  }}
                                >
                                  {t('wb.kb.rename')}
                                </button>
                                <button
                                  type="button"
                                  className="dsh_wb_btn"
                                  onClick={() => { setMoveDialog({ kind: 'folder', fromPath: folder.path, name: folder.name }) }}
                                >
                                  {t('wb.kb.move')}
                                </button>
                              </>
                            )}
                            {folderStructureMaintained && actions?.deleteFolder !== undefined && (
                              <button
                                type="button"
                                className="dsh_wb_btn is-danger"
                                onClick={() => { setDeleteDialog({ kind: 'folder', path: folder.path, recursive: folder.totalDocCount > 0 || folder.children.length > 0 }) }}
                              >
                                {t('wb.kb.delete')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                  {visibleEntries.files.slice(0, visibleCount).map((doc) => {
                    const docMaintained = canMaintainWorkbenchPath(activeSpace, doc.relPath, knownFilePaths)
                    const docParent = doc.relPath.includes('/') ? doc.relPath.slice(0, doc.relPath.lastIndexOf('/')) : ''
                    const docParentMaintained = canMaintainWorkbenchPath(
                      activeSpace,
                      docParent === '' ? '.doc-probe' : `${docParent}/.doc-probe`,
                      knownFilePaths,
                    )
                    return (
                      <div key={`row-doc:${doc.id}:${doc.relPath}`} className="dsh_wb_kb_row">
                        <button
                          type="button"
                          className="dsh_wb_kb_rowMainBtn"
                          onClick={() => { if (activeSpace !== null) void handleOpenPreview(activeSpace.id, doc) }}
                        >
                          <span className="dsh_wb_kb_rowIcon"><FileGlyph /></span>
                          <div className="dsh_wb_kb_rowMain">
                            <span className="dsh_wb_kb_rowTitle">{doc.title}</span>
                            <span className="dsh_wb_kb_rowSub dsh_wb_mono">
                              {search.trim() !== '' ? doc.relPath : doc.name} · v{doc.version} · {formatBytes(doc.sizeBytes)}
                            </span>
                          </div>
                        </button>
                        <div className="dsh_wb_kb_rowActions">
                          <button
                            type="button"
                            className="dsh_wb_btn"
                            onClick={() => { if (activeSpace !== null) void handleOpenPreview(activeSpace.id, doc) }}
                          >
                            {t('wb.kb.view')}
                          </button>
                          <button
                            type="button"
                            className="dsh_wb_btn"
                            disabled={busyDownloadPath === doc.relPath}
                            onClick={() => { if (activeSpace !== null) void handleDownload(activeSpace.id, doc.relPath) }}
                          >
                            {busyDownloadPath === doc.relPath ? t('wb.kb.downloading') : t('wb.kb.download')}
                          </button>
                          {docMaintained && actions?.moveDocument !== undefined && (
                            <>
                              {docParentMaintained && (
                                <button
                                  type="button"
                                  className="dsh_wb_btn"
                                  onClick={() => {
                                    const parentPath = doc.relPath.includes('/') ? doc.relPath.slice(0, doc.relPath.lastIndexOf('/')) : ''
                                    const fileName = doc.relPath.split('/').at(-1) ?? doc.name
                                    setRenameDialog({
                                      kind: 'doc',
                                      docId: doc.id,
                                      fromPath: doc.relPath,
                                      parentPath,
                                      originalName: fileName,
                                      value: fileName,
                                      expectedVersion: doc.version,
                                      ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
                                    })
                                  }}
                                >
                                  {t('wb.kb.rename')}
                                </button>
                              )}
                              <button
                                type="button"
                                className="dsh_wb_btn"
                                onClick={() => {
                                  const fileName = doc.relPath.split('/').at(-1) ?? doc.name
                                  setMoveDialog({
                                    kind: 'doc',
                                    docId: doc.id,
                                    fromPath: doc.relPath,
                                    name: fileName,
                                    expectedVersion: doc.version,
                                    ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
                                  })
                                }}
                              >
                                {t('wb.kb.move')}
                              </button>
                            </>
                          )}
                          {docMaintained && actions?.deleteDocument !== undefined && (
                            <button
                              type="button"
                              className="dsh_wb_btn is-danger"
                              onClick={() => {
                                setDeleteDialog({
                                  kind: 'doc',
                                  docId: doc.id,
                                  name: doc.relPath,
                                  expectedVersion: doc.version,
                                  ...(doc.docRevision !== undefined ? { expectedRevision: doc.docRevision } : {}),
                                })
                              }}
                            >
                              {t('wb.kb.delete')}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                  {visibleEntries.files.length > visibleCount && (
                    <div className="dsh_wb_kb_row">
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        onClick={() => { setVisibleCount(prev => prev + LIST_PAGE_SIZE) }}
                      >
                        {t('wb.kb.showMore', { shown: visibleCount, total: visibleEntries.files.length })}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : submissionsLoading ? (
            <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
          ) : submissions.length === 0 ? (
            <div className="dsh_wb_empty">
              {viewMode === 'reviews' ? t('wb.kb.reviewsEmpty') : t('wb.kb.mySubmissionsEmpty')}
            </div>
          ) : (
            <div className="dsh_wb_kb_list">
              {submissions.map((sub) => {
                const badgeCls = sub.status === 'approved' ? 'is-ok' : sub.status === 'rejected' ? 'is-err' : ''
                return (
                  <div key={sub.id} className="dsh_wb_kb_subCard">
                    <div className="dsh_wb_kb_subHead">
                      <span className="dsh_wb_kb_subTitle">{sub.title}</span>
                      <span className={`dsh_wb_badge ${badgeCls}`}>{t(`wb.kb.subStatus.${sub.status}`)}</span>
                    </div>
                    <div className="dsh_wb_kb_rowSub dsh_wb_mono">
                      {[sub.spaceName, sub.relPath, formatBytes(sub.sizeBytes), sub.userName].filter(Boolean).join(' · ')}
                    </div>
                    {sub.note !== undefined && sub.note !== '' && (
                      <div className="dsh_wb_cardDesc">{sub.note}</div>
                    )}
                    {sub.reviewNote !== undefined && sub.reviewNote !== '' && (
                      <div className="dsh_wb_cardDesc">{t('wb.kb.subReviewNote', { note: sub.reviewNote })}</div>
                    )}
                    <div className="dsh_wb_kb_rowActions">
                      {actions?.previewSubmission !== undefined && (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          onClick={() => { void handlePreviewSubmission(sub) }}
                        >
                          {t('wb.kb.view')}
                        </button>
                      )}
                      {actions?.downloadSubmission !== undefined && (
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busyDownloadPath === `sub:${sub.id}`}
                          onClick={() => { void handleDownloadSubmission(sub.id) }}
                        >
                          {busyDownloadPath === `sub:${sub.id}` ? t('wb.kb.downloading') : t('wb.kb.download')}
                        </button>
                      )}
                      {viewMode === 'mine' && sub.status === 'pending' && actions?.withdrawSubmission !== undefined && (
                        <button
                          type="button"
                          className="dsh_wb_btn is-danger"
                          disabled={busySubActionId !== null}
                          onClick={() => { void handleWithdrawSubmission(sub) }}
                        >
                          {t('wb.kb.withdraw')}
                        </button>
                      )}
                    </div>
                    {viewMode === 'reviews' && sub.status === 'pending' && actions?.reviewSubmission !== undefined && (
                      <div className="dsh_wb_kb_subReviewRow">
                        <input
                          type="text"
                          className="dsh_wb_input"
                          value={reviewNotes[sub.id] ?? ''}
                          placeholder={t('wb.kb.reviewNotePlaceholder')}
                          aria-label={t('wb.kb.reviewNotePlaceholder')}
                          onChange={(e) => { setReviewNotes(prev => ({ ...prev, [sub.id]: e.target.value })) }}
                        />
                        <button
                          type="button"
                          className="dsh_wb_btn"
                          disabled={busySubActionId !== null}
                          onClick={() => { void handleReviewSubmission(sub, 'reject') }}
                        >
                          {t('wb.kb.reject')}
                        </button>
                        <button
                          type="button"
                          className="dsh_wb_btn is-primary"
                          disabled={busySubActionId !== null}
                          onClick={() => { void handleReviewSubmission(sub, 'approve') }}
                        >
                          {t('wb.kb.approve')}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </>
  )
}
