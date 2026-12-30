import {
  canMaintainKnowledgePath,
  canUploadToKnowledgePrefix,
  isSafeDirectOpenExtension,
  type KnowledgeAttachmentRef,
  type KnowledgeDocumentPreview,
  type KnowledgeEntryItem,
  type KnowledgeSnapshot,
  type KnowledgeSpaceState,
  type KnowledgeSubmissionView,
} from '../../shared/types.ts'
import { depthStyle, formatSize, formatText, parentDirOf } from '../format.ts'
import {
  ChevronRightIcon,
  EyeIcon,
  FileIcon,
  FolderIcon,
  PinIcon,
  PlusIcon,
  TrashIcon,
  UploadIcon,
  UsersIcon,
} from '../icons.tsx'
import {
  getNodeCheckState,
  nodeStorageKey,
  } from '../selection.ts'
import type { KnowledgeClientContext, TranslateFn } from '../types.ts'
import { type SpaceManageModalState } from './SpaceManageModals.tsx'
import { Tooltip } from './Tooltip.tsx'
import {
  extractDroppedFiles,
  normalizePrefixKey,
  } from './knowledge-panel-helpers.ts'

export interface KnowledgePanelContentCtx {
  readonly activeKnownFilePaths: Set<string> | undefined
  readonly activeSessionId: string | undefined
  readonly activeSpace: KnowledgeSpaceState | undefined
  readonly activeSpaceSynced: boolean
  readonly canCreateSpace: boolean
  readonly createMaxSpaces: number
  readonly createQuotaReached: boolean
  readonly createUsedSpaces: number
  readonly ctx: KnowledgeClientContext
  readonly dropTargetPrefix: string | null
  readonly effectiveMap: Map<string, KnowledgeAttachmentRef>
  readonly entriesByNode: Record<string, KnowledgeEntryItem[]>
  readonly expandedDirs: Set<string>
  readonly handleDeleteDocument: (entry: KnowledgeEntryItem) => Promise<void>
  readonly handleOpenSubmission: (submissionId: string) => Promise<void>
  readonly handlePreviewSubmission: (submissionId: string) => Promise<void>
  readonly handleReview: (submissionId: string, decision: "approve" | "reject") => Promise<void>
  readonly handleSubscription: (spaceId: string, nextSubscribed: boolean) => Promise<void>
  readonly handleToggleAttach: (ref: KnowledgeAttachmentRef, space: KnowledgeSpaceState) => Promise<void>
  readonly handleWithdrawSubmission: (submissionId: string) => Promise<void>
  readonly loadingDirs: Set<string>
  readonly loadReviews: (scopeOverride?: "pending" | "mine") => Promise<void>
  readonly openPreview: (entry: KnowledgeEntryItem) => Promise<void>
  readonly openSharersDialog: (pathPrefix: string) => Promise<void>
  readonly panelDragDepthRef: React.RefObject<number>
  readonly pendingDelete: { rowKey: string; docId: string; expectedVersion?: number; expectedRevision?: number; } | null
  readonly previewingSubId: string | null
  readonly reviewNotes: Record<string, string>
  readonly reviewScope: "pending" | "mine"
  readonly search: string
  readonly searching: boolean
  readonly searchResults: KnowledgeEntryItem[]
  readonly setDropTargetPrefix: (next: string | ((prev: string | null) => string | null) | null) => void
  readonly setPanelDragActive: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setPendingDelete: (next: { rowKey: string; docId: string; expectedVersion?: number; expectedRevision?: number; } | ((prev: { rowKey: string; docId: string; expectedVersion?: number; expectedRevision?: number; } | null) => { rowKey: string; docId: string; expectedVersion?: number; expectedRevision?: number; } | null) | null) => void
  readonly setReviewNotes: (next: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) => void
  readonly setReviewScope: (next: "pending" | "mine" | ((prev: "pending" | "mine") => "pending" | "mine")) => void
  readonly setSpaceModal: (next: SpaceManageModalState | ((prev: SpaceManageModalState | null) => SpaceManageModalState | null) | null) => void
  readonly sharersCountByFolder: Map<string, number>
  readonly showReviews: boolean
  readonly snap: KnowledgeSnapshot
  readonly submissions: KnowledgeSubmissionView[]
  readonly subPreview: KnowledgeDocumentPreview | null
  readonly subPreviewLoading: boolean
  readonly t: TranslateFn
  readonly toggleDirExpand: (spaceId: string, relPath: string) => void
  readonly triggerUpload: (targetPrefix: string) => void
  readonly uploadBrowserFiles: (files: File[], targetPrefix: string) => Promise<void>
  readonly uploading: boolean
}


export function renderKnowledgePanelContent(viewCtx: KnowledgePanelContentCtx) {
  const {
    activeKnownFilePaths,
    activeSessionId,
    activeSpace,
    activeSpaceSynced,
    canCreateSpace,
    createMaxSpaces,
    createQuotaReached,
    createUsedSpaces,
    ctx,
    dropTargetPrefix,
    effectiveMap,
    entriesByNode,
    expandedDirs,
    handleDeleteDocument,
    handleOpenSubmission,
    handlePreviewSubmission,
    handleReview,
    handleSubscription,
    handleToggleAttach,
    handleWithdrawSubmission,
    loadingDirs,
    loadReviews,
    openPreview,
    openSharersDialog,
    panelDragDepthRef,
    pendingDelete,
    previewingSubId,
    reviewNotes,
    reviewScope,
    search,
    searching,
    searchResults,
    setDropTargetPrefix,
    setPanelDragActive,
    setPendingDelete,
    setReviewNotes,
    setReviewScope,
    setSpaceModal,
    sharersCountByFolder,
    showReviews,
    snap,
    submissions,
    subPreview,
    subPreviewLoading,
    t,
    toggleDirExpand,
    triggerUpload,
    uploadBrowserFiles,
    uploading,
  } = viewCtx
  const renderTreeEntries = (space: KnowledgeSpaceState, prefix: string, depth: number) => {
    const key = nodeStorageKey(space.id, prefix)
    const entries = entriesByNode[key]
    if (loadingDirs.has(key) && entries === undefined) {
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
    if (entries === undefined) return null
    if (entries.length === 0) {
      return (
        <div className="dsh_kb_treeEmpty" style={depthStyle(depth)}>
          {depth === 0 ? t('browse.empty') : t('attach.folderEmpty')}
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
      const rowKey = `${entry.kind}:${space.id}:${entry.relPath}`
      const dirKey = nodeStorageKey(space.id, entry.relPath)
      const isExpanded = expandedDirs.has(dirKey)
      const checkState = getNodeCheckState(ref, effectiveMap)
      const isAttached = checkState === 'checked'
      const isMixed = checkState === 'indeterminate'
      const canUploadDir = entry.kind === 'directory' && activeSpaceSynced && canUploadToKnowledgePrefix(space, entry.relPath, activeKnownFilePaths)
      const canDelete = entry.kind === 'file' && entry.id !== undefined && canMaintainKnowledgePath(space, entry.relPath, activeKnownFilePaths)
      const confirmingDelete = pendingDelete?.rowKey === rowKey

      if (entry.kind === 'directory') {
        const canManageSharers = space.isManager === true && typeof ctx.remote.knowledge?.setFolderSharers === 'function'
        const sharerCount = canManageSharers ? (sharersCountByFolder.get(normalizePrefixKey(entry.relPath)) ?? 0) : 0
        const sharerTooltip = sharerCount > 0
          ? formatText(t, 'panel.sharersCount', { count: sharerCount })
          : t('panel.sharers')
        return (
          <div key={rowKey}>
            <div
              className={`dsh_kb_panelRow ${isAttached ? 'is-attached' : isMixed ? 'is-mixed' : ''} ${dropTargetPrefix === entry.relPath ? 'is-dropTarget' : ''}`}
              style={depthStyle(depth)}
              data-kb-panel-node={`dir:${space.id}:${entry.relPath}`}
              onDragOver={canUploadDir ? (e) => {
                e.preventDefault()
                e.stopPropagation()
                setDropTargetPrefix(entry.relPath)
              } : undefined}
              onDragLeave={canUploadDir ? (e) => {
                const related = typeof Node !== 'undefined' && e.relatedTarget instanceof Node ? e.relatedTarget : null
                if (related === null || e.currentTarget.contains?.(related) !== true) {
                  setDropTargetPrefix(prev => (prev === entry.relPath ? null : prev))
                }
              } : undefined}
              onDrop={canUploadDir ? (e) => {
                e.preventDefault()
                e.stopPropagation()
                panelDragDepthRef.current = 0
                setPanelDragActive(false)
                setDropTargetPrefix(null)
                const dropped = extractDroppedFiles(e.dataTransfer)
                if (dropped.length > 0) void uploadBrowserFiles(dropped, entry.relPath)
              } : undefined}
            >
              <button
                type="button"
                className="dsh_kb_panelRowMain"
                aria-expanded={isExpanded}
                onClick={() => toggleDirExpand(space.id, entry.relPath)}
              >
                <span className={`dsh_kb_treeChevron ${isExpanded ? 'is-expanded' : ''}`}>
                  <ChevronRightIcon size={14} />
                </span>
                <span className="dsh_kb_treeIcon">
                  <FolderIcon size={16} open={isExpanded} />
                </span>
                <Tooltip label={entry.relPath} side="top" className="is-flex">
                  <span className="dsh_kb_treeName">{entry.name}</span>
                </Tooltip>
              </button>
              {sharerCount > 0 && (
                <span className="dsh_kb_panelRowMeta">
                  <span className="dsh_kb_sharerCount" aria-hidden="true">{sharerCount}</span>
                </span>
              )}
              {(canManageSharers || canUploadDir || activeSessionId !== undefined) && (
                <div className={`dsh_kb_panelRowActions ${sharerCount > 0 || isAttached ? 'has-active' : ''}`}>
                  {canManageSharers && (
                    <Tooltip label={sharerTooltip} side="top">
                      <button
                        type="button"
                        className={`dsh_kb_rowActBtn ${sharerCount > 0 ? 'is-active' : ''}`}
                        aria-label={`${sharerTooltip}: ${entry.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          void openSharersDialog(entry.relPath)
                        }}
                      >
                        <UsersIcon size={13} />
                      </button>
                    </Tooltip>
                  )}
                  {canUploadDir && (
                    <Tooltip label={t('panel.uploadToFolder')} side="top">
                      <button
                        type="button"
                        className="dsh_kb_rowActBtn"
                        aria-label={`${t('panel.uploadToFolder')}: ${entry.name}`}
                        disabled={uploading}
                        onClick={(e) => {
                          e.stopPropagation()
                          triggerUpload(entry.relPath)
                        }}
                      >
                        <UploadIcon size={13} />
                      </button>
                    </Tooltip>
                  )}
                  {activeSessionId !== undefined && (
                    <Tooltip label={isAttached ? t('panel.detachRow') : t('panel.attachRow')} side="top">
                      <button
                        type="button"
                        className={`dsh_kb_rowActBtn ${isAttached ? 'is-active' : ''}`}
                        aria-label={`${isAttached ? t('panel.detachRow') : t('panel.attachRow')}: ${entry.name}`}
                        aria-pressed={isAttached}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleToggleAttach(ref, space)
                        }}
                      >
                        <PinIcon size={13} />
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
            {isExpanded && renderTreeEntries(space, entry.relPath, depth + 1)}
          </div>
        )
      }

      return (
        <div
          key={rowKey}
          className={`dsh_kb_panelRow is-file ${isAttached ? 'is-attached' : ''}`}
          style={depthStyle(depth)}
          data-kb-panel-node={`file:${space.id}:${entry.relPath}`}
        >
          <Tooltip label={entry.relPath} side="top" className="is-flex">
            <button
              type="button"
              className="dsh_kb_panelRowMain"
              onClick={() => void openPreview(entry)}
            >
              <span className="dsh_kb_panelFileSpacer" aria-hidden="true" />
              <span className="dsh_kb_treeIcon">
                <FileIcon size={16} />
              </span>
              <span className="dsh_kb_treeName">{entry.name}</span>
            </button>
          </Tooltip>
          {confirmingDelete ? (
            <div className="dsh_kb_inlineConfirm">
              <button
                type="button"
                className="dsh_kb_confirmBtn is-danger"
                onClick={(e) => {
                  e.stopPropagation()
                  void handleDeleteDocument(entry)
                }}
              >
                {t('panel.confirmDelete')}
              </button>
              <button
                type="button"
                className="dsh_kb_confirmBtn"
                onClick={(e) => {
                  e.stopPropagation()
                  setPendingDelete(null)
                }}
              >
                {t('attach.cancel')}
              </button>
            </div>
          ) : (
            <>
              <span className="dsh_kb_panelRowMeta">
                {isAttached && (
                  <Tooltip label={t('panel.attached')} side="top">
                    <span className="dsh_kb_attachDot" />
                  </Tooltip>
                )}
                {entry.sizeBytes > 0 ? formatSize(entry.sizeBytes) : ''}
              </span>
              <div className={`dsh_kb_panelRowActions ${isAttached ? 'has-active' : ''}`}>
                {activeSessionId !== undefined && entry.synced !== false && (
                  <Tooltip label={isAttached ? t('panel.detachRow') : t('panel.attachRow')} side="top">
                    <button
                      type="button"
                      className={`dsh_kb_rowActBtn ${isAttached ? 'is-active' : ''}`}
                      aria-label={`${isAttached ? t('panel.detachRow') : t('panel.attachRow')}: ${entry.name}`}
                      aria-pressed={isAttached}
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleToggleAttach(ref, space)
                      }}
                    >
                      <PinIcon size={13} />
                    </button>
                  </Tooltip>
                )}
                {canDelete && (
                  <Tooltip label={t('browse.delete')} side="top">
                    <button
                      type="button"
                      className="dsh_kb_rowActBtn is-danger"
                      aria-label={`${t('browse.delete')}: ${entry.name}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (entry.id !== undefined) {
                          setPendingDelete({
                            rowKey,
                            docId: entry.id,
                            ...(entry.version !== undefined ? { expectedVersion: entry.version } : {}),
                            ...(entry.docRevision !== undefined ? { expectedRevision: entry.docRevision } : {}),
                          })
                        }
                      }}
                    >
                      <TrashIcon size={13} />
                    </button>
                  </Tooltip>
                )}
              </div>
            </>
          )}
        </div>
      )
    })
  }

  const renderContent = () => {
    if (snap.spaces.length === 0) {
      return (
        <div className="dsh_kb_emptyState">
          <span>{t('space.empty')}</span>
          {canCreateSpace && (
            <div className="dsh_kb_emptyActions">
              <button
                type="button"
                className="dsh_kb_btn is-primary"
                disabled={createQuotaReached}
                onClick={() => setSpaceModal({ kind: 'create' })}
              >
                <PlusIcon size={13} />
                <span>{t('space.createBtn')}</span>
              </button>
              {createQuotaReached && (
                <span className="dsh_kb_fieldHint">
                  {formatText(t, 'space.quotaReached', { used: createUsedSpaces, max: createMaxSpaces })}
                </span>
              )}
            </div>
          )}
        </div>
      )
    }
    if (activeSpace === undefined) return null

    if (showReviews) {
      const effectiveScope: 'pending' | 'mine' = activeSpace.permission === 'maintain' ? reviewScope : 'mine'
      const statusLabel = (st: KnowledgeSubmissionView['status']) => (
        st === 'approved'
          ? t('panel.submissionStatusApproved')
          : st === 'rejected'
            ? t('panel.submissionStatusRejected')
            : t('panel.submissionStatusPending')
      )
      return (
        <>
          {activeSpace.permission === 'maintain' && (
            <div className="dsh_kb_reviewTabs" role="tablist">
              <button
                type="button"
                role="tab"
                className={`dsh_kb_spacePill ${effectiveScope === 'pending' ? 'is-active' : ''}`}
                aria-selected={effectiveScope === 'pending'}
                onClick={() => {
                  setReviewScope('pending')
                  void loadReviews('pending')
                }}
              >
                {t('panel.reviewsPending')}
              </button>
              <button
                type="button"
                role="tab"
                className={`dsh_kb_spacePill ${effectiveScope === 'mine' ? 'is-active' : ''}`}
                aria-selected={effectiveScope === 'mine'}
                onClick={() => {
                  setReviewScope('mine')
                  void loadReviews('mine')
                }}
              >
                {t('panel.reviewsMine')}
              </button>
            </div>
          )}
          {submissions.length === 0 ? (
            <div className="dsh_kb_emptyState">
              {effectiveScope === 'pending' ? t('panel.submissionsEmpty') : t('panel.mySubmissionsEmpty')}
            </div>
          ) : (
            <div className="dsh_kb_subList">
              {submissions.map((sub) => {
                const isPreviewing = previewingSubId === sub.id
                const noteValue = reviewNotes[sub.id] ?? ''
                return (
                  <div key={sub.id} className="dsh_kb_subCard">
                    <div className="dsh_kb_subHead">
                      <Tooltip label={sub.title} side="top" className="is-flex">
                        <span className="dsh_kb_subTitle">{sub.title}</span>
                      </Tooltip>
                      <span className={`dsh_kb_badge ${sub.status === 'approved' ? 'is-ok' : sub.status === 'rejected' ? 'is-err' : ''}`}>
                        {statusLabel(sub.status)}
                      </span>
                    </div>
                    <Tooltip label={sub.relPath} side="top" className="is-block">
                      <div className="dsh_kb_muted dsh_kb_mono">{sub.relPath}</div>
                    </Tooltip>
                    <div className="dsh_kb_muted">
                      {[sub.userName, sub.sizeBytes > 0 ? formatSize(sub.sizeBytes) : ''].filter(Boolean).join(' · ')}
                    </div>
                    {sub.note !== undefined && sub.note !== '' && (
                      <div className="dsh_kb_muted">{sub.note}</div>
                    )}
                    {sub.reviewNote !== undefined && sub.reviewNote !== '' && (
                      <div className="dsh_kb_muted">{sub.reviewNote}</div>
                    )}
                    <div className="dsh_kb_subActions">
                      <button
                        type="button"
                        className="dsh_kb_btn"
                        onClick={() => void handlePreviewSubmission(sub.id)}
                      >
                        <EyeIcon size={13} />
                        <span>{t('panel.previewSubmission')}</span>
                      </button>
                      <button
                        type="button"
                        className="dsh_kb_btn"
                        onClick={() => void handleOpenSubmission(sub.id)}
                      >
                        {isSafeDirectOpenExtension(sub.relPath) ? t('panel.openSubmission') : t('panel.revealSubmission')}
                      </button>
                    </div>
                    {isPreviewing && (
                      <div className="dsh_kb_subPreview">
                        {subPreviewLoading ? (
                          <div className="dsh_kb_muted">{t('panel.submissionPreviewLoading')}</div>
                        ) : subPreview === null ? null : subPreview.kind === 'image' && subPreview.dataUrl !== undefined ? (
                          <img className="dsh_kb_subPreviewImg" src={subPreview.dataUrl} alt={subPreview.fileName} />
                        ) : subPreview.kind === 'pdf' && subPreview.dataUrl !== undefined ? (
                          <object className="dsh_kb_subPreviewPdf" data={subPreview.dataUrl} type="application/pdf">
                            <div className="dsh_kb_muted">{t('panel.submissionUnsupported')}</div>
                          </object>
                        ) : subPreview.kind === 'unsupported' ? (
                          <div className="dsh_kb_muted">{t('panel.submissionUnsupported')}</div>
                        ) : (
                          <pre className="dsh_kb_subPreviewPre">{subPreview.text ?? ''}</pre>
                        )}
                      </div>
                    )}
                    {sub.status === 'pending' && effectiveScope === 'pending' && activeSpace.permission === 'maintain' && (
                      <>
                        <input
                          type="text"
                          className="dsh_kb_reviewInput"
                          value={noteValue}
                          placeholder={t('panel.reviewNotePlaceholder')}
                          aria-label={t('panel.reviewNotePlaceholder')}
                          onChange={(e) => setReviewNotes(prev => ({ ...prev, [sub.id]: e.target.value }))}
                        />
                        <div className="dsh_kb_subActions">
                          <button type="button" className="dsh_kb_btn" onClick={() => void handleReview(sub.id, 'reject')}>
                            {t('browse.reject')}
                          </button>
                          <button type="button" className="dsh_kb_btn is-primary" onClick={() => void handleReview(sub.id, 'approve')}>
                            {t('browse.approve')}
                          </button>
                        </div>
                      </>
                    )}
                    {sub.status === 'pending' && effectiveScope === 'mine' && (
                      <div className="dsh_kb_subActions">
                        <button type="button" className="dsh_kb_btn" onClick={() => void handleWithdrawSubmission(sub.id)}>
                          {t('panel.withdrawSubmission')}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )
    }

    const trimmedSearch = search.trim()
    if (trimmedSearch !== '') {
      if (searching && searchResults.length === 0) {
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
      if (searchResults.length === 0) {
        return <div className="dsh_kb_emptyState">{t('attach.searchEmpty')}</div>
      }
      return (
        <div className="dsh_kb_treeList">
          {searchResults.map((entry) => {
            const ref: KnowledgeAttachmentRef = {
              spaceId: entry.spaceId,
              slug: entry.slug,
              relPath: entry.relPath,
              kind: 'file',
            }
            const isAttached = getNodeCheckState(ref, effectiveMap) === 'checked'
            const crumb = parentDirOf(entry.relPath)
            const rowKey = `search:${entry.spaceId}:${entry.relPath}`
            const isUnsynced = entry.synced === false
            const canDelete = entry.id !== undefined && canMaintainKnowledgePath(activeSpace, entry.relPath, activeKnownFilePaths)
            const canPin = activeSessionId !== undefined && !isUnsynced
            const confirmingDelete = pendingDelete?.rowKey === rowKey
            return (
              <div
                key={rowKey}
                className={`dsh_kb_panelRow is-file ${isAttached ? 'is-attached' : ''}`}
                data-kb-search-node={`${entry.spaceId}:${entry.relPath}`}
              >
                <Tooltip label={entry.relPath} side="top" className="is-flex">
                  <button
                    type="button"
                    className="dsh_kb_panelRowMain"
                    onClick={() => void openPreview(entry)}
                  >
                    <span className="dsh_kb_treeIcon"><FileIcon size={16} /></span>
                    <span className="dsh_kb_searchText">
                      <span className="dsh_kb_treeName">{entry.name}</span>
                      {crumb !== '' && <span className="dsh_kb_treeSub">{crumb}</span>}
                      {entry.snippet !== undefined && entry.snippet !== '' && (
                        <span className="dsh_kb_searchSnippet">{entry.snippet}</span>
                      )}
                    </span>
                    {isUnsynced && (
                      <span className="dsh_kb_unsyncedBadge">{t('status.idle')}</span>
                    )}
                  </button>
                </Tooltip>
                {confirmingDelete ? (
                  <div className="dsh_kb_inlineConfirm">
                    <button
                      type="button"
                      className="dsh_kb_confirmBtn is-danger"
                      onClick={(e) => {
                        e.stopPropagation()
                        void handleDeleteDocument(entry)
                      }}
                    >
                      {t('panel.confirmDelete')}
                    </button>
                    <button
                      type="button"
                      className="dsh_kb_confirmBtn"
                      onClick={(e) => {
                        e.stopPropagation()
                        setPendingDelete(null)
                      }}
                    >
                      {t('attach.cancel')}
                    </button>
                  </div>
                ) : (
                  <>
                    <span className="dsh_kb_panelRowMeta">
                      {isAttached && (
                        <Tooltip label={t('panel.attached')} side="top">
                          <span className="dsh_kb_attachDot" />
                        </Tooltip>
                      )}
                    </span>
                    {(canPin || canDelete) && (
                      <div className={`dsh_kb_panelRowActions ${isAttached ? 'has-active' : ''}`}>
                        {canPin && (
                          <Tooltip label={isAttached ? t('panel.detachRow') : t('panel.attachRow')} side="top">
                            <button
                              type="button"
                              className={`dsh_kb_rowActBtn ${isAttached ? 'is-active' : ''}`}
                              aria-label={`${isAttached ? t('panel.detachRow') : t('panel.attachRow')}: ${entry.name}`}
                              aria-pressed={isAttached}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleToggleAttach(ref, activeSpace)
                              }}
                            >
                              <PinIcon size={13} />
                            </button>
                          </Tooltip>
                        )}
                        {canDelete && (
                          <Tooltip label={t('browse.delete')} side="top">
                            <button
                              type="button"
                              className="dsh_kb_rowActBtn is-danger"
                              aria-label={`${t('browse.delete')}: ${entry.name}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                if (entry.id !== undefined) {
                                  setPendingDelete({
                                    rowKey,
                                    docId: entry.id,
                                    ...(entry.version !== undefined ? { expectedVersion: entry.version } : {}),
                                    ...(entry.docRevision !== undefined ? { expectedRevision: entry.docRevision } : {}),
                                  })
                                }
                              }}
                            >
                              <TrashIcon size={13} />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </div>
      )
    }

    if (!activeSpaceSynced) {
      return (
        <div className="dsh_kb_emptyState">
          <span>{t('panel.notSubscribed')}</span>
          <button type="button" className="dsh_kb_btn" onClick={() => void handleSubscription(activeSpace.id, true)}>
            {t('sync.subscribe')}
          </button>
        </div>
      )
    }

    return (
      <div className="dsh_kb_treeList">
        {renderTreeEntries(activeSpace, '', 0)}
      </div>
    )
  }
  return renderContent()
}
