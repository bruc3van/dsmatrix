import { type ReactNode } from 'react'
import { CheckIcon } from '../icons.tsx'
import type {
  TranslateFn,
  WorkbenchKnowledgeActions,
  WorkbenchKnowledgeDocument,
  WorkbenchKnowledgePreview,
  WorkbenchKnowledgeSpace,
  WorkbenchKnowledgeSpaceMember,
  } from '../types.ts'
import {
  KnowledgeMoveModal,
  validateSingleSegmentName,
  type WorkbenchKbMoveResult,
  type WorkbenchKbMoveTarget,
} from './KnowledgeMoveModal.tsx'
import { Tooltip } from './Tooltip.tsx'
import {
  CloseGlyph,
  CSV_PREVIEW_MAX_CELLS,
  CSV_PREVIEW_MAX_COLS,
  CSV_PREVIEW_MAX_ROWS,
  formatBytes,
  MARKDOWN_PREVIEW_MAX_LINES,
  MarkdownPreview,
  parseCsvRows,
  resolveSafeKnowledgeTicketUrl,
  TEXT_PREVIEW_MAX_LINES,
  } from './knowledge-tab-helpers.tsx'

export interface KnowledgeTabModalsCtx {
  readonly actions: WorkbenchKnowledgeActions | undefined
  readonly activeSpace: WorkbenchKnowledgeSpace | null
  readonly busyDownloadPath: string | null
  readonly closePreview: () => void
  readonly closeSharersDialog: () => void
  readonly deleteDialog: { kind: "doc"; docId: string; name: string; expectedVersion: number; expectedRevision?: number; } | { kind: "folder"; path: string; recursive: boolean; } | null
  readonly dialogBusy: boolean
  readonly docs: WorkbenchKnowledgeDocument[]
  readonly handleCloseMoveModal: () => void
  readonly handleCreateFolderSubmit: () => Promise<void>
  readonly handleDeleteConfirm: () => Promise<void>
  readonly handleDownload: (spaceId: string, relPath: string) => Promise<void>
  readonly handleDownloadSubmission: (submissionId: string) => Promise<void>
  readonly handleMoveConflict: (message: string) => void
  readonly handleMovedItem: (result: WorkbenchKbMoveResult) => void
  readonly handleRenameSubmit: () => Promise<void>
  readonly handleSaveSharers: () => Promise<void>
  readonly manageModalRef: React.RefObject<HTMLDivElement | null>
  readonly modalError: string | null
  readonly modalRef: React.RefObject<HTMLDivElement | null>
  readonly moveDialog: WorkbenchKbMoveTarget | null
  readonly newFolderName: string
  readonly newFolderOpen: boolean
  readonly pdfBlobUrl: string | null
  readonly previewData: WorkbenchKnowledgePreview | null
  readonly previewError: string | null
  readonly previewLoading: boolean
  readonly previewOpen: boolean
  readonly previewSpaceId: string | null
  readonly previewSubmissionId: string | null
  readonly renameDialog: { kind: "folder"; fromPath: string; parentPath: string; originalName: string; value: string; } | { kind: "doc"; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number; } | null
  readonly setDeleteDialog: (next: { kind: "doc"; docId: string; name: string; expectedVersion: number; expectedRevision?: number; } | { kind: "folder"; path: string; recursive: boolean; } | ((prev: { kind: "doc"; docId: string; name: string; expectedVersion: number; expectedRevision?: number; } | { kind: "folder"; path: string; recursive: boolean; } | null) => { kind: "doc"; docId: string; name: string; expectedVersion: number; expectedRevision?: number; } | { kind: "folder"; path: string; recursive: boolean; } | null) | null) => void
  readonly setModalError: (next: string | ((prev: string | null) => string | null) | null) => void
  readonly setNewFolderName: (next: string | ((prev: string) => string)) => void
  readonly setNewFolderOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly setRenameDialog: (next: { kind: "folder"; fromPath: string; parentPath: string; originalName: string; value: string; } | { kind: "doc"; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number; } | ((prev: { kind: "folder"; fromPath: string; parentPath: string; originalName: string; value: string; } | { kind: "doc"; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number; } | null) => { kind: "folder"; fromPath: string; parentPath: string; originalName: string; value: string; } | { kind: "doc"; docId: string; fromPath: string; parentPath: string; originalName: string; value: string; expectedVersion: number; expectedRevision?: number; } | null) | null) => void
  readonly setSharersDialog: (next: { spaceId: string; pathPrefix: string; members: WorkbenchKnowledgeSpaceMember[]; selectedIds: Set<string>; query: string; loading: boolean; } | ((prev: { spaceId: string; pathPrefix: string; members: WorkbenchKnowledgeSpaceMember[]; selectedIds: Set<string>; query: string; loading: boolean; } | null) => { spaceId: string; pathPrefix: string; members: WorkbenchKnowledgeSpaceMember[]; selectedIds: Set<string>; query: string; loading: boolean; } | null) | null) => void
  readonly sharersDialog: { spaceId: string; pathPrefix: string; members: WorkbenchKnowledgeSpaceMember[]; selectedIds: Set<string>; query: string; loading: boolean; } | null
  readonly spaceManageModals: React.ReactElement
  readonly spaces: WorkbenchKnowledgeSpace[]
  readonly t: TranslateFn
}


export function renderKnowledgeTabModals(viewCtx: KnowledgeTabModalsCtx): ReactNode {
  const {
    actions,
    activeSpace,
    busyDownloadPath,
    closePreview,
    closeSharersDialog,
    deleteDialog,
    dialogBusy,
    docs,
    handleCloseMoveModal,
    handleCreateFolderSubmit,
    handleDeleteConfirm,
    handleDownload,
    handleDownloadSubmission,
    handleMoveConflict,
    handleMovedItem,
    handleRenameSubmit,
    handleSaveSharers,
    manageModalRef,
    modalError,
    modalRef,
    moveDialog,
    newFolderName,
    newFolderOpen,
    pdfBlobUrl,
    previewData,
    previewError,
    previewLoading,
    previewOpen,
    previewSpaceId,
    previewSubmissionId,
    renameDialog,
    setDeleteDialog,
    setModalError,
    setNewFolderName,
    setNewFolderOpen,
    setRenameDialog,
    setSharersDialog,
    sharersDialog,
    spaceManageModals,
    spaces,
    t,
  } = viewCtx
  return (
    <>
      {previewOpen && (
        <div
          className="dsh_wb_modalBackdrop is-drawer"
          role="presentation"
          onClick={closePreview}
        >
          <div
            ref={modalRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="dsh-wb-kb-preview-title"
            className="dsh_wb_modalCard dsh_wb_drawerCard dsh_wb_kb_modal"
            onClick={(e) => { e.stopPropagation() }}
          >
            <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
              <div className="dsh_wb_kb_modalTitleWrap">
                <h3 id="dsh-wb-kb-preview-title" className="dsh_wb_modalTitle">{previewData?.fileName ?? t('wb.kb.previewTitle')}</h3>
                {previewData !== null && (
                  <span className="dsh_wb_kb_modalSub dsh_wb_mono">
                    {previewData.relPath} · {formatBytes(previewData.sizeBytes)}
                  </span>
                )}
              </div>
              <Tooltip label={t('wb.kb.close')}>
                <button type="button" className="dsh_wb_kb_iconClose" aria-label={t('wb.kb.close')} onClick={closePreview}>
                  <CloseGlyph />
                </button>
              </Tooltip>
            </div>
            <div className="dsh_wb_modalBody dsh_wb_kb_modalBody">
              {previewLoading && <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>}
              {!previewLoading && previewError !== null && (
                <div className="dsh_wb_notice is-err" role="alert">{previewError}</div>
              )}
              {!previewLoading && previewData !== null && previewData.truncated === true && (previewData.kind === 'markdown' || previewData.kind === 'csv' || previewData.kind === 'text') && (
                <div className="dsh_wb_kb_csvNote">
                  {t('wb.kb.textTruncated', { max: formatBytes(previewData.totalBytes ?? previewData.sizeBytes) })}
                </div>
              )}
              {!previewLoading && previewData !== null && previewData.kind === 'markdown' && (
                <MarkdownPreview
                  text={previewData.text ?? ''}
                  truncatedNotice={t('wb.kb.textTruncated', { max: MARKDOWN_PREVIEW_MAX_LINES })}
                />
              )}
              {!previewLoading && previewData !== null && previewData.kind === 'csv' && (() => {
                const { rows, truncated, colsTruncated } = parseCsvRows(previewData.text ?? '', previewData.relPath.toLowerCase().endsWith('.tsv') ? '\t' : ',')
                const header = rows[0] ?? []
                const rawBody = rows.slice(1, CSV_PREVIEW_MAX_ROWS + 1)
                const colCount = Math.min(CSV_PREVIEW_MAX_COLS, Math.max(header.length, ...rawBody.map(r => r.length), 0))
                const maxBodyRows = colCount > 0 ? Math.max(1, Math.floor(CSV_PREVIEW_MAX_CELLS / colCount)) : CSV_PREVIEW_MAX_ROWS
                const body = rawBody.slice(0, maxBodyRows)
                const cellsTruncated = colsTruncated || rawBody.length > maxBodyRows
                return (
                  <>
                    <div className="dsh_wb_kb_tableWrap">
                      <table className="dsh_wb_kb_table">
                        <thead>
                          <tr>{Array.from({ length: colCount }, (_, i) => <th key={i}>{header[i] ?? ''}</th>)}</tr>
                        </thead>
                        <tbody>
                          {body.map((r, ri) => (
                            <tr key={ri}>{Array.from({ length: colCount }, (_, ci) => <td key={ci}>{r[ci] ?? ''}</td>)}</tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {cellsTruncated ? (
                      <div className="dsh_wb_kb_csvNote">{t('wb.kb.csvColsTruncated', { maxCols: CSV_PREVIEW_MAX_COLS, maxCells: CSV_PREVIEW_MAX_CELLS })}</div>
                    ) : truncated ? (
                      <div className="dsh_wb_kb_csvNote">{t('wb.kb.csvTruncated', { max: CSV_PREVIEW_MAX_ROWS })}</div>
                    ) : null}
                  </>
                )
              })()}
              {!previewLoading && previewData !== null && previewData.kind === 'text' && (() => {
                const allLines = (previewData.text ?? '').replace(/\r\n/g, '\n').split('\n')
                const truncated = allLines.length > TEXT_PREVIEW_MAX_LINES
                const shownLines = truncated ? allLines.slice(0, TEXT_PREVIEW_MAX_LINES) : allLines
                return (
                  <>
                    <div className="dsh_wb_kb_sourceWrap">
                      <pre className="dsh_wb_kb_sourceLines">
                        {shownLines.map((_, i) => String(i + 1)).join('\n')}
                      </pre>
                      <pre className="dsh_wb_kb_sourceCode">{shownLines.join('\n')}</pre>
                    </div>
                    {truncated && (
                      <div className="dsh_wb_kb_csvNote">{t('wb.kb.textTruncated', { max: TEXT_PREVIEW_MAX_LINES })}</div>
                    )}
                  </>
                )
              })()}
              {!previewLoading && previewData !== null && previewData.kind === 'image' && (() => {
                const safeImageSrc = (previewData.previewUrl !== undefined ? resolveSafeKnowledgeTicketUrl(previewData.previewUrl) : undefined)
                  ?? previewData.dataUrl
                if (safeImageSrc === undefined) return null
                return (
                  <div className="dsh_wb_kb_imageWrap">
                    <img
                      className="dsh_wb_kb_image"
                      src={safeImageSrc}
                      alt={previewData.fileName}
                    />
                  </div>
                )
              })()}
              {!previewLoading && previewData !== null && previewData.kind === 'pdf' && (() => {
                const safePdfSrc = (previewData.previewUrl !== undefined ? resolveSafeKnowledgeTicketUrl(previewData.previewUrl) : undefined)
                  ?? pdfBlobUrl
                if (safePdfSrc === null || safePdfSrc === undefined) return null
                return (
                  <iframe
                    className="dsh_wb_kb_pdf"
                    title={previewData.fileName}
                    src={safePdfSrc}
                  />
                )
              })()}
              {!previewLoading && previewData !== null && previewData.kind === 'unsupported' && (
                <div className="dsh_wb_empty">
                  <p>{previewData.reason === 'too_large' ? t('wb.kb.previewTooLarge') : t('wb.kb.previewUnsupported')}</p>
                  <p className="dsh_wb_mono">{previewData.mimeType} · {formatBytes(previewData.sizeBytes)}</p>
                </div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              {previewData !== null && previewSpaceId !== null && (
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  disabled={busyDownloadPath === previewData.relPath}
                  onClick={() => { void handleDownload(previewSpaceId, previewData.relPath) }}
                >
                  {busyDownloadPath === previewData.relPath ? t('wb.kb.downloading') : t('wb.kb.download')}
                </button>
              )}
              {previewData !== null && previewSubmissionId !== null && actions?.downloadSubmission !== undefined && (
                <button
                  type="button"
                  className="dsh_wb_btn is-primary"
                  disabled={busyDownloadPath === `sub:${previewSubmissionId}`}
                  onClick={() => { void handleDownloadSubmission(previewSubmissionId) }}
                >
                  {busyDownloadPath === `sub:${previewSubmissionId}` ? t('wb.kb.downloading') : t('wb.kb.download')}
                </button>
              )}
              <button type="button" className="dsh_wb_btn" onClick={closePreview}>
                {t('wb.kb.close')}
              </button>
            </div>
          </div>
        </div>
      )}

      {newFolderOpen && (
        <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) setNewFolderOpen(false) }}>
          <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-new-folder-title" className="dsh_wb_modalCard dsh_wb_kb_dialog" onClick={(e) => { e.stopPropagation() }}>
            <div className="dsh_wb_modalHeader">
              <h3 id="dsh-wb-kb-new-folder-title" className="dsh_wb_modalTitle">{t('wb.kb.newFolder')}</h3>
            </div>
            <div className="dsh_wb_modalBody">
              <p className="dsh_wb_cardDesc">{t('wb.kb.newFolderPrompt')}</p>
              <input
                type="text"
                className="dsh_wb_input"
                value={newFolderName}
                placeholder={t('wb.kb.folderNamePlaceholder')}
                data-modal-autofocus="true"
                onChange={(e) => {
                  setNewFolderName(e.target.value)
                  setModalError(null)
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') void handleCreateFolderSubmit() }}
              />
              {modalError !== null && (
                <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { setNewFolderOpen(false) }}>
                {t('wb.kb.cancel')}
              </button>
              <button type="button" className="dsh_wb_btn is-primary" disabled={dialogBusy || newFolderName.trim() === ''} onClick={() => { void handleCreateFolderSubmit() }}>
                {t('wb.kb.create')}
              </button>
            </div>
          </div>
        </div>
      )}

      {renameDialog !== null && (() => {
        const trimmedName = renameDialog.value.trim()
        const nameErr = validateSingleSegmentName(renameDialog.value)
        const unchanged = trimmedName === renameDialog.originalName
        const canSaveRename = !dialogBusy && nameErr === null && !unchanged
        return (
          <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) setRenameDialog(null) }}>
            <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-rename-title" className="dsh_wb_modalCard dsh_wb_kb_dialog" onClick={(e) => { e.stopPropagation() }}>
              <div className="dsh_wb_modalHeader">
                <h3 id="dsh-wb-kb-rename-title" className="dsh_wb_modalTitle">
                  {renameDialog.kind === 'folder' ? t('wb.kb.renameFolderTitle') : t('wb.kb.renameDocTitle')}
                </h3>
              </div>
              <div className="dsh_wb_modalBody dsh_wb_formStack">
                <div className="dsh_wb_kb_moveSpaceReadonly">
                  <span className="dsh_wb_kb_moveLabel">{t('wb.kb.renameParentLabel')}</span>
                  <span className="dsh_wb_mono">{renameDialog.parentPath === '' ? t('wb.kb.root') : renameDialog.parentPath}</span>
                </div>
                <label className="dsh_wb_fieldCol">
                  <span>{t('wb.kb.renameNameLabel')}</span>
                  <input
                    type="text"
                    className="dsh_wb_input"
                    value={renameDialog.value}
                    placeholder={renameDialog.originalName}
                    data-modal-autofocus="true"
                    onChange={(e) => {
                      setRenameDialog(prev => (prev !== null ? { ...prev, value: e.target.value } : null))
                      setModalError(null)
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter' && canSaveRename) void handleRenameSubmit() }}
                  />
                </label>
                {nameErr === 'invalid' && (
                  <div className="dsh_wb_notice is-err is-compact" role="alert">{t('wb.kb.renameInvalidChar')}</div>
                )}
                {nameErr !== 'invalid' && modalError !== null && (
                  <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
                )}
              </div>
              <div className="dsh_wb_modalActions">
                <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { setRenameDialog(null) }}>
                  {t('wb.kb.cancel')}
                </button>
                <button type="button" className="dsh_wb_btn is-primary" disabled={!canSaveRename} onClick={() => { void handleRenameSubmit() }}>
                  {t('wb.kb.save')}
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {deleteDialog !== null && (
        <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) setDeleteDialog(null) }}>
          <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-delete-title" className="dsh_wb_modalCard dsh_wb_kb_dialog" onClick={(e) => { e.stopPropagation() }}>
            <div className="dsh_wb_modalHeader">
              <h3 id="dsh-wb-kb-delete-title" className="dsh_wb_modalTitle">{t('wb.kb.delete')}</h3>
            </div>
            <div className="dsh_wb_modalBody">
              <p className="dsh_wb_cardDesc">
                {deleteDialog.kind === 'doc'
                  ? t('wb.kb.deleteDocConfirm', { name: deleteDialog.name })
                  : t('wb.kb.deleteFolderConfirm', { path: deleteDialog.path })}
              </p>
              {deleteDialog.kind === 'folder' && (
                <label className="dsh_wb_kb_checkRow">
                  <span className="dsh_wb_kb_checkboxWrap">
                    <input
                      type="checkbox"
                      className="dsh_wb_kb_checkboxInput"
                      checked={deleteDialog.recursive}
                      onChange={(e) => { setDeleteDialog(prev => (prev !== null && prev.kind === 'folder' ? { ...prev, recursive: e.target.checked } : prev)) }}
                    />
                    <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon size={11} /></span>
                  </span>
                  <span>{t('wb.kb.deleteFolderRecursive')}</span>
                </label>
              )}
              {modalError !== null && (
                <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { setDeleteDialog(null) }}>
                {t('wb.kb.cancel')}
              </button>
              <button type="button" className="dsh_wb_btn is-danger" disabled={dialogBusy} onClick={() => { void handleDeleteConfirm() }}>
                {t('wb.kb.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {sharersDialog !== null && (
        <div className="dsh_wb_modalBackdrop" role="presentation" onClick={() => { if (!dialogBusy) closeSharersDialog() }}>
          <div ref={manageModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="dsh-wb-kb-sharers-title" className="dsh_wb_modalCard dsh_wb_kb_dialog is-wide" onClick={(e) => { e.stopPropagation() }}>
            <div className="dsh_wb_modalHeader dsh_wb_kb_modalHead">
              <div className="dsh_wb_kb_modalTitleWrap">
                <h3 id="dsh-wb-kb-sharers-title" className="dsh_wb_modalTitle">{t('wb.kb.sharersModalTitle')}</h3>
                <span className="dsh_wb_kb_modalSub dsh_wb_mono">{sharersDialog.pathPrefix}</span>
              </div>
              <Tooltip label={t('wb.kb.close')}>
                <button type="button" className="dsh_wb_kb_iconClose" aria-label={t('wb.kb.close')} onClick={() => { if (!dialogBusy) closeSharersDialog() }}>
                  <CloseGlyph />
                </button>
              </Tooltip>
            </div>
            <div className="dsh_wb_modalBody">
              <p className="dsh_wb_cardDesc">{t('wb.kb.sharersModalDesc')}</p>
              <input
                type="search"
                className="dsh_wb_input"
                value={sharersDialog.query}
                placeholder={t('wb.kb.sharersSearchPlaceholder')}
                data-modal-autofocus="true"
                onChange={(e) => { setSharersDialog(prev => (prev !== null ? { ...prev, query: e.target.value } : null)) }}
              />
              {sharersDialog.loading ? (
                <div className="dsh_wb_empty">{t('wb.kpi.loading')}</div>
              ) : (
                <div className="dsh_wb_kb_memberList">
                  {(() => {
                    const q = sharersDialog.query.trim().toLowerCase()
                    const visible = sharersDialog.members.filter((m) => {
                      if (q === '') return true
                      const hay = `${m.name} ${m.email ?? ''} ${m.departmentName ?? ''}`.toLowerCase()
                      return hay.includes(q)
                    })
                    if (visible.length === 0) {
                      return <div className="dsh_wb_empty">{t('wb.kb.sharersEmpty')}</div>
                    }
                    return visible.map((member) => {
                      const isSpaceMaintainer = member.spacePermission === 'manage' || member.spacePermission === 'maintain'
                      const checked = isSpaceMaintainer || sharersDialog.selectedIds.has(member.id)
                      return (
                        <label key={member.id} className="dsh_wb_kb_memberRow">
                          <span className="dsh_wb_kb_checkboxWrap">
                            <input
                              type="checkbox"
                              className="dsh_wb_kb_checkboxInput"
                              checked={checked}
                              disabled={isSpaceMaintainer}
                              onChange={(e) => {
                                const nextChecked = e.target.checked
                                setSharersDialog((prev) => {
                                  if (prev === null) return null
                                  const nextSet = new Set(prev.selectedIds)
                                  if (nextChecked) nextSet.add(member.id)
                                  else nextSet.delete(member.id)
                                  return { ...prev, selectedIds: nextSet }
                                })
                              }}
                            />
                            <span className="dsh_wb_kb_checkboxMark" aria-hidden="true"><CheckIcon size={11} /></span>
                          </span>
                          <div className="dsh_wb_kb_memberInfo">
                            <span className="dsh_wb_kb_memberName">{member.name}</span>
                            <span className="dsh_wb_kb_memberSub">
                              {[member.departmentName, member.email].filter(Boolean).join(' · ')}
                            </span>
                          </div>
                          {isSpaceMaintainer && (
                            <span className={`dsh_wb_badge ${member.spacePermission === 'manage' ? 'is-ok' : ''}`}>
                              {member.spacePermission === 'manage'
                                ? t('wb.kb.sharersManagerHint')
                                : t('wb.kb.sharersMaintainerHint')}
                            </span>
                          )}
                        </label>
                      )
                    })
                  })()}
                </div>
              )}
              {modalError !== null && (
                <div className="dsh_wb_notice is-err is-compact" role="alert">{modalError}</div>
              )}
            </div>
            <div className="dsh_wb_modalActions">
              <button type="button" className="dsh_wb_btn" disabled={dialogBusy} onClick={() => { closeSharersDialog() }}>
                {t('wb.kb.cancel')}
              </button>
              <button type="button" className="dsh_wb_btn is-primary" disabled={dialogBusy || sharersDialog.loading} onClick={() => { void handleSaveSharers() }}>
                {t('wb.kb.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      <KnowledgeMoveModal
        target={moveDialog}
        sourceSpace={activeSpace}
        sourceDocs={docs}
        spaces={spaces}
        actions={actions}
        t={t}
        onClose={handleCloseMoveModal}
        onMoved={handleMovedItem}
        onConflict={handleMoveConflict}
      />

      {spaceManageModals}
    </>
  )
}
