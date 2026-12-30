import type { ExecutionSubTab } from '../bridge.ts'
import {
  formatImSessionBadge,
  formatScheduleKind,
  formatShortcutForDisplay,
  formatTriggerKind,
  groupMemberRunsForDisplay,
  isEscalationResumeRun,
  resolveImGroupDisplayMeta,
  type RunSourceFilter,
} from '../shared/exec-format.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { DEFAULT_EMERGENCY_STOP_SHORTCUT, LocalExecutionModeSection } from './LocalExecutionModeSection.tsx'
import { PersonalImSection } from './PersonalImSection.tsx'
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx'
import type {
  ApprovalItem,
  ComputerNodeItem,
  ConnectionStatus,
  CrossDeviceSessionItem,
  DesktopBridge,
  MemberRunArtifactItem,
  MemberRunItem,
  OwnedServiceJobItem,
  PersonalScheduleItem,
  PersonalScheduleSourceDeviceSummary,
  TranslateFn,
} from '../types.ts'
import {
  formatNodeDisplayName,
  formatNodeKindLabel,
  formatQueueDiag,
  formatRunStatus,
  isActiveRunStatus,
  isSafeArtifact,
  renderSkeletonRows,
  runStatusTone,
  type PendingConfirm,
  type RunSemanticFilter,
} from './execution-tab-helpers.tsx'

export interface ExecutionTabMainViewCtx {
  readonly activeSubTab: ExecutionSubTab
  readonly approvals: ApprovalItem[]
  readonly approvalsSection: React.ReactElement
  readonly bridge: DesktopBridge
  readonly busy: boolean
  readonly cardErrors: Record<string, string>
  readonly confirmModalDetail: string
  readonly confirmModalTitle: string
  readonly dispatchableNodes: ComputerNodeItem[]
  readonly effectiveSessionId: string
  readonly expandedImGroupKeys: Record<string, boolean>
  readonly expandedRunIds: Record<string, boolean>
  readonly filteredOwnedServiceRuns: MemberRunItem[]
  readonly filteredRuns: MemberRunItem[]
  readonly focusedRunId: string | null
  readonly followedHandoffsRef: React.RefObject<Map<string, string>>
  readonly handleCloseConfirm: () => void
  readonly handleConfirmAction: () => void
  readonly handleDispatch: () => Promise<void>
  readonly handleDownloadArtifact: (runId: string, art: MemberRunArtifactItem) => Promise<void>
  readonly handleEmergencyStop: () => Promise<void>
  readonly handleLoadMoreSchedules: () => Promise<void>
  readonly handleSelectNode: (nextNodeId: string) => void
  readonly handleSelectSubTab: (next: ExecutionSubTab) => void
  readonly handleToggleRunDetail: (runId: string, currentStatus?: string) => Promise<void>
  readonly hasAnyOwnedService: boolean
  readonly isDesktop: boolean
  readonly loading: boolean
  readonly loadingMoreSchedules: boolean
  readonly loadRunDetail: (runId: string, opts?: { background?: boolean; }) => Promise<void>
  readonly nodeById: Map<string, ComputerNodeItem>
  readonly nodeOptions: SelectMenuOption[]
  readonly nodes: ComputerNodeItem[]
  readonly nodesError: string | null
  readonly notice: { text: string; isError: boolean; } | null
  readonly onClearFocusedRun: ((runId?: string) => void) | undefined
  readonly onFocusRun: ((runId: string) => void) | undefined
  readonly onRefreshStatus: () => Promise<void>
  readonly ownedServiceJobs: OwnedServiceJobItem[]
  readonly ownedServiceRuns: MemberRunItem[]
  readonly pendingConfirm: PendingConfirm | null
  readonly promptText: string
  readonly refreshAll: (opts?: { background?: boolean; }) => Promise<void>
  readonly renderErrorBar: (msg: string) => React.ReactElement
  readonly renderRunDetailBox: (run: MemberRunItem) => React.ReactElement
  readonly runFilter: RunSemanticFilter
  readonly runs: MemberRunItem[]
  readonly runsError: string | null
  readonly runSourceFilter: RunSourceFilter
  readonly scheduleDeviceFilter: string
  readonly schedules: PersonalScheduleItem[]
  readonly schedulesError: string | null
  readonly schedulesHasMore: boolean
  readonly schedulesNextCursor: string | null
  readonly scheduleSourceDevices: PersonalScheduleSourceDeviceSummary[]
  readonly schedulesTotalCount: number
  readonly selectedIsOnDemand: boolean
  readonly selectedNodeId: string
  readonly sessionLinkOpen: boolean
  readonly sessionOptions: SelectMenuOption[]
  readonly sessionsForSelectedNode: CrossDeviceSessionItem[]
  readonly setExpandedImGroupKeys: (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void
  readonly setExpandedRunIds: (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void
  readonly setPendingConfirm: (next: PendingConfirm | ((prev: PendingConfirm | null) => PendingConfirm | null) | null) => void
  readonly setPromptText: (next: string | ((prev: string) => string)) => void
  readonly setRunFilter: (next: RunSemanticFilter | ((prev: RunSemanticFilter) => RunSemanticFilter)) => void
  readonly setRunSourceFilter: (next: RunSourceFilter | ((prev: RunSourceFilter) => RunSourceFilter)) => void
  readonly setScheduleDeviceFilter: (next: string | ((prev: string) => string)) => void
  readonly setSelectedSessionId: (next: string | ((prev: string) => string)) => void
  readonly setSessionLinkOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly shortcutRegistrationFailed: boolean
  readonly showImSubTab: boolean
  readonly status: ConnectionStatus
  readonly t: TranslateFn
}


export function renderExecutionTabMainView(viewCtx: ExecutionTabMainViewCtx) {
  const {
    activeSubTab,
    approvals,
    approvalsSection,
    bridge,
    busy,
    cardErrors,
    confirmModalDetail,
    confirmModalTitle,
    dispatchableNodes,
    effectiveSessionId,
    expandedImGroupKeys,
    expandedRunIds,
    filteredOwnedServiceRuns,
    filteredRuns,
    focusedRunId,
    followedHandoffsRef,
    handleCloseConfirm,
    handleConfirmAction,
    handleDispatch,
    handleDownloadArtifact,
    handleEmergencyStop,
    handleLoadMoreSchedules,
    handleSelectNode,
    handleSelectSubTab,
    handleToggleRunDetail,
    hasAnyOwnedService,
    isDesktop,
    loading,
    loadingMoreSchedules,
    loadRunDetail,
    nodeById,
    nodeOptions,
    nodes,
    nodesError,
    notice,
    onClearFocusedRun,
    onFocusRun,
    onRefreshStatus,
    ownedServiceJobs,
    ownedServiceRuns,
    pendingConfirm,
    promptText,
    refreshAll,
    renderErrorBar,
    renderRunDetailBox,
    runFilter,
    runs,
    runsError,
    runSourceFilter,
    scheduleDeviceFilter,
    schedules,
    schedulesError,
    schedulesHasMore,
    schedulesNextCursor,
    scheduleSourceDevices,
    schedulesTotalCount,
    selectedIsOnDemand,
    selectedNodeId,
    sessionLinkOpen,
    sessionOptions,
    sessionsForSelectedNode,
    setExpandedImGroupKeys,
    setExpandedRunIds,
    setPendingConfirm,
    setPromptText,
    setRunFilter,
    setRunSourceFilter,
    setScheduleDeviceFilter,
    setSelectedSessionId,
    setSessionLinkOpen,
    shortcutRegistrationFailed,
    showImSubTab,
    status,
    t,
  } = viewCtx
  const subTabs: Array<{ id: ExecutionSubTab; label: string; count?: number }> = [
    { id: 'tasks', label: t('wb.exec.subTab.tasks'), ...(approvals.length > 0 ? { count: approvals.length } : {}) },
    { id: 'nodes', label: t('wb.exec.subTab.nodes') },
    ...(showImSubTab ? [{ id: 'im' as const, label: t('wb.exec.subTab.im') }] : []),
  ]
  const effectiveSubTab: ExecutionSubTab = subTabs.some((st) => st.id === activeSubTab) ? activeSubTab : 'tasks'

  return (
    <div className="dsh_wb_execStack">
      <div className="dsh_wb_flatRow">
        <div className="dsh_wb_seg" role="tablist" aria-label={t('wb.tab.execution')}>
          {subTabs.map((st, idx, list) => (
            <button
              key={st.id}
              type="button"
              role="tab"
              tabIndex={effectiveSubTab === st.id ? 0 : -1}
              aria-selected={effectiveSubTab === st.id}
              className={`dsh_wb_segBtn${effectiveSubTab === st.id ? ' is-selected' : ''}`}
              onClick={() => { handleSelectSubTab(st.id) }}
              onKeyDown={(e) => {
                let nextIdx = -1
                if (e.key === 'ArrowRight') nextIdx = (idx + 1) % list.length
                else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + list.length) % list.length
                else if (e.key === 'Home') nextIdx = 0
                else if (e.key === 'End') nextIdx = list.length - 1
                if (nextIdx < 0) return
                e.preventDefault()
                const nextTab = list[nextIdx]
                if (nextTab !== undefined) handleSelectSubTab(nextTab.id)
                const tabs = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                tabs?.[nextIdx]?.focus()
              }}
            >
              <span>{st.label}</span>
              {st.count !== undefined && (
                <span className="dsh_wb_segCount is-warn">{st.count}</span>
              )}
            </button>
          ))}
        </div>
        <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void refreshAll() }}>
          {t('wb.refresh')}
        </button>
      </div>

      {notice !== null && (
        <div className={`dsh_wb_notice ${notice.isError ? 'is-err' : 'is-ok'}`} role={notice.isError ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      {shortcutRegistrationFailed && effectiveSubTab !== 'nodes' && (
        <div className="dsh_wb_notice is-warn dsh_wb_restartNotice" role="status">
          <span>
            {t('wb.exec.shortcutRegisterWarn', { shortcut: formatShortcutForDisplay(status.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT) })}
          </span>
          <button
            type="button"
            className="dsh_wb_btn"
            onClick={() => { handleSelectSubTab('nodes') }}
          >
            {t('wb.exec.goToNodesBtn')}
          </button>
        </div>
      )}

      {isDesktop && status?.emergencyStopLatched === true && effectiveSubTab !== 'nodes' && (
        <div className="dsh_wb_notice is-err dsh_wb_restartNotice" role="alert">
          <span>
            {t('wb.exec.emergencyStopLatchedWarn')}
            {status.emergencyStopLastError ? ` (${status.emergencyStopLastError})` : ''}
          </span>
          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleEmergencyStop() }}>
            {t('wb.exec.emergencyStopRetryBtn')}
          </button>
        </div>
      )}

      {effectiveSubTab === 'nodes' && (
        <section className="dsh_wb_card">
          <div className="dsh_wb_flatRow">
            <h2 className="dsh_wb_subhead">{t('wb.exec.nodesTitle')}</h2>
          </div>
          {!loading && nodesError !== null && nodes.length > 0 && renderErrorBar(nodesError)}
          {loading ? (
            renderSkeletonRows(2)
          ) : nodesError !== null && nodes.length === 0 ? (
            renderErrorBar(nodesError)
          ) : nodes.length === 0 ? (
            <p className="dsh_wb_caption">{t('wb.exec.nodesEmpty')}</p>
          ) : (
            <div className="dsh_wb_execNodeGrid">
              {nodes.map((node) => (
                <div key={node.deviceId} className="dsh_wb_execNodeCard">
                  <div className="dsh_wb_execNodeHead">
                    <span className="dsh_wb_execNodeName">{formatNodeDisplayName(node, t)}</span>
                    <span className={`dsh_wb_tag ${node.online ? 'is-ok' : ''}`}>
                      {node.online
                        ? t('wb.exec.nodeOnline')
                        : (node.deviceKind === 'web_managed' && node.workspaceStatus === 'sleeping'
                            ? t('wb.exec.nodeSleeping')
                            : t('wb.exec.nodeOffline'))}
                    </span>
                  </div>
                  <div className="dsh_wb_execMetaRow">
                    <span>{formatNodeKindLabel(node, t)}</span>
                    <span>·</span>
                    <span>{node.remoteDispatchEnabled ? t('wb.exec.nodeRemoteOn') : t('wb.exec.nodeRemoteOff')}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <LocalExecutionModeSection
            embedded
            status={status}
            t={t}
            bridge={bridge}
            onRefreshStatus={onRefreshStatus}
            onAfterModeChange={refreshAll}
          />
        </section>
      )}

      {effectiveSubTab === 'im' && showImSubTab && (
        <PersonalImSection bridge={bridge} t={t} />
      )}

      {effectiveSubTab === 'tasks' && (
        <>
          {/* Pending approvals & human takeover take top priority when non-empty */}
          {approvals.length > 0 && approvalsSection}

          {/* Remote dispatch form */}
          <section className="dsh_wb_card">
            <h2 className="dsh_wb_subhead">{t('wb.exec.dispatchTitle')}</h2>
            <div className="dsh_wb_fieldCol">
              <label id="dsh-wb-dispatch-node-label" htmlFor="dsh-wb-dispatch-node">{t('wb.exec.dispatchNodeLabel')}</label>
              <SelectMenu
                id="dsh-wb-dispatch-node"
                ariaLabelledBy="dsh-wb-dispatch-node-label"
                value={selectedNodeId}
                disabled={busy || dispatchableNodes.length === 0}
                options={nodeOptions}
                onChange={handleSelectNode}
              />
            </div>
            <div className="dsh_wb_fieldCol">
              <label htmlFor="dsh-wb-dispatch-prompt">{t('wb.exec.dispatchPromptLabel')}</label>
              <textarea
                id="dsh-wb-dispatch-prompt"
                className="dsh_wb_execTextarea"
                placeholder={t('wb.exec.dispatchPromptPlaceholder')}
                value={promptText}
                disabled={busy}
                onChange={(e) => { setPromptText(e.target.value) }}
              />
            </div>
            {!selectedIsOnDemand && sessionsForSelectedNode.length > 0 && (
              <details
                className="dsh_wb_details"
                open={sessionLinkOpen}
                onToggle={(e) => { setSessionLinkOpen((e.currentTarget as HTMLDetailsElement).open) }}
              >
                <summary className="dsh_wb_detailsSummary">
                  {effectiveSessionId !== ''
                    ? t('wb.exec.dispatchSessionLinkedSummary', { id: effectiveSessionId.slice(0, 10) })
                    : t('wb.exec.dispatchSessionFoldSummary')}
                </summary>
                <div className="dsh_wb_fieldCol">
                  <label id="dsh-wb-dispatch-session-label" htmlFor="dsh-wb-dispatch-session">{t('wb.exec.dispatchSessionLabel')}</label>
                  <SelectMenu
                    id="dsh-wb-dispatch-session"
                    ariaLabelledBy="dsh-wb-dispatch-session-label"
                    value={effectiveSessionId}
                    disabled={busy}
                    options={sessionOptions}
                    onChange={setSelectedSessionId}
                  />
                </div>
              </details>
            )}
            <div className="dsh_wb_actionRow">
              <button
                type="button"
                className="dsh_wb_btn is-primary"
                disabled={busy || dispatchableNodes.length === 0 || promptText.trim() === ''}
                onClick={() => { void handleDispatch() }}
              >
                {busy ? t('wb.exec.dispatchSending') : t('wb.exec.dispatchSubmit')}
              </button>
            </div>
          </section>

          {/* Pending approvals section (when empty, keep in normal order) */}
          {approvals.length === 0 && approvalsSection}

          {/* Personal runs list */}
          <section className="dsh_wb_card">
            <div className="dsh_wb_flatRow">
              <h2 className="dsh_wb_subhead">{t('wb.exec.runsTitle')}</h2>
              <div className="dsh_wb_execRunFilters">
                <div className="dsh_wb_seg" role="tablist" aria-label={t('wb.exec.sourceFilterAria')}>
                  {(['all', 'tasks', 'im'] as const).map((src, idx, list) => (
                    <button
                      key={src}
                      type="button"
                      role="tab"
                      tabIndex={runSourceFilter === src ? 0 : -1}
                      aria-selected={runSourceFilter === src}
                      className={`dsh_wb_segBtn${runSourceFilter === src ? ' is-selected' : ''}`}
                      onClick={() => { setRunSourceFilter(src) }}
                      onKeyDown={(e) => {
                        let nextIdx = -1
                        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % list.length
                        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + list.length) % list.length
                        else if (e.key === 'Home') nextIdx = 0
                        else if (e.key === 'End') nextIdx = list.length - 1
                        if (nextIdx < 0) return
                        e.preventDefault()
                        const nextVal = list[nextIdx]
                        if (nextVal !== undefined) setRunSourceFilter(nextVal)
                        const tabs = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                        tabs?.[nextIdx]?.focus()
                      }}
                    >
                      {t(`wb.exec.sourceFilter.${src}`)}
                    </button>
                  ))}
                </div>
                <div className="dsh_wb_filters" role="group" aria-label={t('wb.exec.statusFilterLabel')}>
                  {(['all', 'active', 'succeeded', 'abnormal'] as const).map((flt) => (
                    <button
                      key={flt}
                      type="button"
                      aria-pressed={runFilter === flt ? 'true' : 'false'}
                      className={`dsh_wb_filterPill${runFilter === flt ? ' is-active' : ''}`}
                      onClick={() => { setRunFilter(flt) }}
                    >
                      {t(`wb.exec.statusFilter.${flt}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            {!loading && runsError !== null && runs.length > 0 && renderErrorBar(runsError)}
            {(() => {
              if (loading) return renderSkeletonRows(2)
              if (runsError !== null && runs.length === 0) return renderErrorBar(runsError)
              const displayEntries = groupMemberRunsForDisplay(filteredRuns, runSourceFilter)
              if (displayEntries.length === 0) {
                if (runFilter !== 'all' || runSourceFilter !== 'all') {
                  return (
                    <div className="dsh_wb_execEmptyRow">
                      <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.runsFilterEmpty')}</p>
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        disabled={busy}
                        onClick={() => { setRunFilter('all'); setRunSourceFilter('all') }}
                      >
                        {t('wb.exec.resetFilter')}
                      </button>
                    </div>
                  )
                }
                return <p className="dsh_wb_caption">{t('wb.exec.runsEmpty')}</p>
              }

              const renderArtifactsButtons = (runId: string, safeArtifacts: readonly MemberRunArtifactItem[]) => (
                safeArtifacts.map((art) => (
                  typeof bridge.connection.downloadEnterpriseRunArtifact === 'function' ? (
                    <button
                      key={art.id}
                      type="button"
                      className="dsh_wb_btn"
                      disabled={busy}
                      onClick={() => { void handleDownloadArtifact(runId, art) }}
                    >
                      {t('wb.exec.runArtifactItem', { name: art.relPath })}
                    </button>
                  ) : (
                    <a
                      key={art.id}
                      className="dsh_wb_execLink"
                      href={art.downloadUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {t('wb.exec.runArtifactItem', { name: art.relPath })}
                    </a>
                  )
                ))
              )

              return (
                <div className="dsh_wb_execRunList">
                  {displayEntries.map((entry) => {
                    const latestRun = entry.runs[0] as MemberRunItem
                    const displayMeta = resolveImGroupDisplayMeta(entry.runs)
                    const headlineRun = displayMeta.headlineRun
                    const artifactRun = displayMeta.artifactRun
                    const activeTurn = entry.runs.find((r) => isActiveRunStatus(r.status))
                    const primaryRun = activeTurn ?? latestRun
                    const isMultiTurnGroup = entry.kind === 'im_session_group' && entry.runs.length > 1
                    const groupFocused = focusedRunId !== null && entry.runs.some((r) => r.id === focusedRunId)
                    const groupExpanded = expandedImGroupKeys[entry.key] === true || groupFocused
                    const canCancelBridge = typeof bridge.connection.cancelEnterpriseRun === 'function'
                    const canCancelPrimary = isActiveRunStatus(primaryRun.status) && canCancelBridge
                    const rawTrigger = primaryRun.triggerKind ?? primaryRun.trigger_kind ?? ''
                    const runTarget = primaryRun.deviceName
                      ?? primaryRun.targetDeviceId
                      ?? primaryRun.target_device_id
                      ?? primaryRun.deviceId
                      ?? primaryRun.device_id
                      ?? (rawTrigger !== '' ? formatTriggerKind(rawTrigger, t) : '')
                    const runError = primaryRun.errorSummary ?? primaryRun.error_summary ?? null
                    const parentRunId = primaryRun.parentRunId ?? primaryRun.parent_run_id ?? null
                    const handedOffToRunId = primaryRun.handedOffToRunId ?? primaryRun.handed_off_to_run_id ?? null
                    const diagLabel = primaryRun.status === 'queued' ? formatQueueDiag(primaryRun.queueDiagnostic, t) : null
                    const safeArtifacts = (artifactRun.artifacts ?? []).filter(isSafeArtifact)
                    const runCardError = cardErrors[primaryRun.id] ?? cardErrors[artifactRun.id] ?? cardErrors[latestRun.id]

                    return (
                      <div key={entry.key} className="dsh_wb_execRunRow">
                        <div className="dsh_wb_flatRow">
                          <span className="dsh_wb_execItemTitle">{headlineRun.prompt}</span>
                          {entry.kind === 'im_session_group' && (
                            <span className="dsh_wb_tag">{formatImSessionBadge(entry.imProvider, t)}</span>
                          )}
                          {isMultiTurnGroup && displayMeta.naturalTurnCount > 1 && (
                            <span className="dsh_wb_tag">{t('wb.exec.imTurnCount', { count: displayMeta.naturalTurnCount })}</span>
                          )}
                          {isMultiTurnGroup && displayMeta.naturalTurnCount === 1 && displayMeta.hasEscalationResume && (
                            <span className="dsh_wb_tag">{t('wb.exec.imEscalatedBadge')}</span>
                          )}
                          <span className={`dsh_wb_tag ${runStatusTone(primaryRun.status)}`}>{formatRunStatus(primaryRun.status, t)}</span>
                          {diagLabel !== null && <span className="dsh_wb_tag is-warn">{diagLabel}</span>}
                        </div>
                        <div className="dsh_wb_execMetaRow">
                          {runTarget !== '' && <span>{runTarget}</span>}
                          {entry.dshSessionId !== null && (
                            <span className="dsh_wb_mono">· {t('wb.exec.sessionIdLabel', { id: entry.dshSessionId.slice(0, 12) })}</span>
                          )}
                          {runError !== null && runError !== '' && <span>· {runError}</span>}
                          {parentRunId !== null && parentRunId !== '' && (
                            <>
                              <span>· {t('wb.exec.parentRunLabel', { id: parentRunId })}</span>
                              <button
                                type="button"
                                className="dsh_wb_btn is-ghost"
                                onClick={() => {
                                  followedHandoffsRef.current?.set(parentRunId, primaryRun.id)
                                  setExpandedRunIds((prev) => ({ ...prev, [parentRunId]: true }))
                                  onFocusRun?.(parentRunId)
                                  void loadRunDetail(parentRunId)
                                }}
                              >
                                {t('wb.exec.viewRun')}
                              </button>
                            </>
                          )}
                          {handedOffToRunId !== null && handedOffToRunId !== '' && (
                            <>
                              <span>· {t('wb.exec.handedOffToLabel', { id: handedOffToRunId })}</span>
                              <button
                                type="button"
                                className="dsh_wb_btn is-ghost"
                                onClick={() => {
                                  setExpandedRunIds((prev) => ({ ...prev, [handedOffToRunId]: true }))
                                  onFocusRun?.(handedOffToRunId)
                                  void loadRunDetail(handedOffToRunId)
                                }}
                              >
                                {t('wb.exec.viewRun')}
                              </button>
                            </>
                          )}
                        </div>
                        {runCardError !== undefined && (
                          <p className="dsh_wb_caption dsh_wb_captionFlat is-err" role="alert">{runCardError}</p>
                        )}
                        <div className="dsh_wb_actionRow">
                          {isMultiTurnGroup ? (
                            <button
                              type="button"
                              className="dsh_wb_btn"
                              disabled={busy}
                              onClick={() => {
                                if (groupExpanded && groupFocused && focusedRunId !== null) {
                                  onClearFocusedRun?.(focusedRunId)
                                }
                                setExpandedImGroupKeys((prev) => ({ ...prev, [entry.key]: !groupExpanded }))
                              }}
                            >
                              {groupExpanded
                                ? t('wb.exec.imTurnsCollapse')
                                : t('wb.exec.imTurnsExpand', { count: entry.runs.length })}
                            </button>
                          ) : (
                            typeof bridge.connection.enterpriseRunDetail === 'function' && (
                              <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleToggleRunDetail(latestRun.id, latestRun.status) }}>
                                {expandedRunIds[latestRun.id] ? t('wb.exec.runDetailHide') : t('wb.exec.runDetailShow')}
                              </button>
                            )
                          )}
                          {canCancelPrimary && (
                            <button
                              type="button"
                              className="dsh_wb_btn is-danger"
                              disabled={busy}
                              onClick={() => { setPendingConfirm({ kind: 'cancel_run', runId: primaryRun.id }) }}
                            >
                              {t('wb.exec.runCancel')}
                            </button>
                          )}
                          {renderArtifactsButtons(artifactRun.id, safeArtifacts)}
                        </div>
                        {!isMultiTurnGroup && expandedRunIds[latestRun.id] && renderRunDetailBox(latestRun)}
                        {isMultiTurnGroup && groupExpanded && (
                          <div className="dsh_wb_execSessionTurns">
                            {entry.runs.map((turnRun) => {
                              const turnCanCancel = isActiveRunStatus(turnRun.status) && canCancelBridge
                              const turnError = turnRun.errorSummary ?? turnRun.error_summary ?? null
                              const turnArtifacts = (turnRun.artifacts ?? []).filter(isSafeArtifact)
                              const turnCardError = cardErrors[turnRun.id]
                              const turnIsEscalation = isEscalationResumeRun(turnRun)
                              const turnParentId = turnRun.parentRunId ?? turnRun.parent_run_id ?? null
                              const turnHandedOffId = turnRun.handedOffToRunId ?? turnRun.handed_off_to_run_id ?? null
                              const turnDiagLabel = turnRun.status === 'queued' ? formatQueueDiag(turnRun.queueDiagnostic, t) : null
                              const turnTarget = turnRun.deviceName
                                ?? turnRun.targetDeviceId
                                ?? turnRun.target_device_id
                                ?? turnRun.deviceId
                                ?? turnRun.device_id
                                ?? ''
                              const hasTurnMeta = turnTarget !== ''
                                || (turnError !== null && turnError !== '')
                                || (turnParentId !== null && turnParentId !== '')
                                || (turnHandedOffId !== null && turnHandedOffId !== '')
                              return (
                                <div key={turnRun.id} className="dsh_wb_execTurnRow">
                                  <div className="dsh_wb_flatRow">
                                    <span className="dsh_wb_execTurnPrompt">{turnRun.prompt}</span>
                                    {turnIsEscalation && (
                                      <span className="dsh_wb_tag">{t('wb.exec.escalationResumeTag')}</span>
                                    )}
                                    <span className={`dsh_wb_tag ${runStatusTone(turnRun.status)}`}>{formatRunStatus(turnRun.status, t)}</span>
                                    {turnDiagLabel !== null && <span className="dsh_wb_tag is-warn">{turnDiagLabel}</span>}
                                  </div>
                                  {hasTurnMeta && (
                                    <div className="dsh_wb_execMetaRow">
                                      {turnTarget !== '' && <span>{turnTarget}</span>}
                                      {turnError !== null && turnError !== '' && <span>{turnTarget !== '' ? `· ${turnError}` : turnError}</span>}
                                      {turnParentId !== null && turnParentId !== '' && (
                                        <>
                                          <span>· {t('wb.exec.parentRunLabel', { id: turnParentId })}</span>
                                          <button
                                            type="button"
                                            className="dsh_wb_btn is-ghost"
                                            onClick={() => {
                                              followedHandoffsRef.current?.set(turnParentId, turnRun.id)
                                              setExpandedRunIds((prev) => ({ ...prev, [turnParentId]: true }))
                                              onFocusRun?.(turnParentId)
                                              void loadRunDetail(turnParentId)
                                            }}
                                          >
                                            {t('wb.exec.viewRun')}
                                          </button>
                                        </>
                                      )}
                                      {turnHandedOffId !== null && turnHandedOffId !== '' && (
                                        <>
                                          <span>· {t('wb.exec.handedOffToLabel', { id: turnHandedOffId })}</span>
                                          <button
                                            type="button"
                                            className="dsh_wb_btn is-ghost"
                                            onClick={() => {
                                              setExpandedRunIds((prev) => ({ ...prev, [turnHandedOffId]: true }))
                                              onFocusRun?.(turnHandedOffId)
                                              void loadRunDetail(turnHandedOffId)
                                            }}
                                          >
                                            {t('wb.exec.viewRun')}
                                          </button>
                                        </>
                                      )}
                                    </div>
                                  )}
                                  {turnCardError !== undefined && (
                                    <p className="dsh_wb_caption dsh_wb_captionFlat is-err" role="alert">{turnCardError}</p>
                                  )}
                                  <div className="dsh_wb_actionRow">
                                    {typeof bridge.connection.enterpriseRunDetail === 'function' && (
                                      <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleToggleRunDetail(turnRun.id, turnRun.status) }}>
                                        {expandedRunIds[turnRun.id] ? t('wb.exec.runDetailHide') : t('wb.exec.runDetailShow')}
                                      </button>
                                    )}
                                    {turnCanCancel && (
                                      <button
                                        type="button"
                                        className="dsh_wb_btn is-danger"
                                        disabled={busy}
                                        onClick={() => { setPendingConfirm({ kind: 'cancel_run', runId: turnRun.id }) }}
                                      >
                                        {t('wb.exec.runCancel')}
                                      </button>
                                    )}
                                    {renderArtifactsButtons(turnRun.id, turnArtifacts)}
                                  </div>
                                  {expandedRunIds[turnRun.id] && renderRunDetailBox(turnRun)}
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })()}
          </section>

          {/* Personal schedules */}
          <section className="dsh_wb_card">
            <div className="dsh_wb_flatRow">
              <h2 className="dsh_wb_subhead">{t('wb.exec.schedulesTitle')}</h2>
              {(() => {
                const filteredSchedulesTotal = scheduleDeviceFilter !== ''
                  ? (scheduleSourceDevices.find((dev) => dev.deviceId === scheduleDeviceFilter)?.count ?? schedules.length)
                  : schedulesTotalCount
                return filteredSchedulesTotal > schedules.length ? (
                  <span className="dsh_wb_caption dsh_wb_captionFlat">
                    {t('wb.exec.schedulesTotalCount', { shown: schedules.length, total: filteredSchedulesTotal })}
                  </span>
                ) : null
              })()}
            </div>
            {(scheduleSourceDevices.length > 1 || scheduleDeviceFilter !== '') && (
              <div className="dsh_wb_filters" role="group" aria-label={t('wb.exec.schedulesTitle')}>
                <button
                  type="button"
                  aria-pressed={scheduleDeviceFilter === '' ? 'true' : 'false'}
                  className={`dsh_wb_filterPill${scheduleDeviceFilter === '' ? ' is-active' : ''}`}
                  disabled={busy || loadingMoreSchedules}
                  onClick={() => { setScheduleDeviceFilter('') }}
                >
                  {t('wb.exec.schedulesAllDevices', { count: schedulesTotalCount })}
                </button>
                {scheduleSourceDevices.map((dev) => {
                  const devLabel = dev.hostname ?? nodeById.get(dev.deviceId)?.hostname ?? dev.deviceId
                  const active = scheduleDeviceFilter === dev.deviceId
                  return (
                    <button
                      key={dev.deviceId}
                      type="button"
                      aria-pressed={active ? 'true' : 'false'}
                      className={`dsh_wb_filterPill${active ? ' is-active' : ''}`}
                      disabled={busy || loadingMoreSchedules}
                      onClick={() => { setScheduleDeviceFilter(dev.deviceId) }}
                    >
                      {`${devLabel} (${String(dev.count)})`}
                    </button>
                  )
                })}
              </div>
            )}
            {!loading && schedulesError !== null && schedules.length > 0 && renderErrorBar(schedulesError)}
            {loading ? (
              renderSkeletonRows(1)
            ) : schedulesError !== null && schedules.length === 0 ? (
              renderErrorBar(schedulesError)
            ) : schedules.length === 0 ? (
              <p className="dsh_wb_caption">{t('wb.exec.schedulesEmpty')}</p>
            ) : (
              <>
                <div className="dsh_wb_execRunList">
                  {schedules.map((job) => {
                    const expr = job.scheduleExpr ?? job.schedule_expr ?? ''
                    const kind = job.scheduleKind ?? job.schedule_kind ?? ''
                    const tz = job.timeZone ?? job.time_zone ?? ''
                    const enabled = job.enabled === true || job.enabled === 1 || job.status === 'active'
                    const sourceDev = job.sourceDeviceId ?? job.source_device_id ?? job.targetDeviceId ?? job.target_device_id ?? null
                    const sourceDevName = sourceDev !== null ? (nodeById.get(sourceDev)?.hostname ?? sourceDev) : null
                    return (
                      <div key={job.id} className="dsh_wb_execRunRow">
                        <div className="dsh_wb_flatRow">
                          <span className="dsh_wb_execItemTitle">{job.name}</span>
                          <span className={`dsh_wb_tag ${enabled ? 'is-ok' : ''}`}>
                            {enabled ? t('wb.exec.scheduleEnabled') : t('wb.exec.schedulePaused')}
                          </span>
                        </div>
                        <div className="dsh_wb_execMetaRow">
                          {kind !== '' && <span>{formatScheduleKind(kind, t)}</span>}
                          {expr !== '' && <span className="dsh_wb_mono">{expr}</span>}
                          {tz !== '' && <span>· {tz}</span>}
                          {sourceDevName !== null && <span>· {sourceDevName}</span>}
                        </div>
                      </div>
                    )
                  })}
                </div>
                {schedulesHasMore && schedulesNextCursor !== null && (
                  <div className="dsh_wb_actionRow">
                    <button
                      type="button"
                      className="dsh_wb_btn"
                      disabled={busy || loadingMoreSchedules}
                      onClick={() => { void handleLoadMoreSchedules() }}
                    >
                      {loadingMoreSchedules ? t('wb.exec.schedulesLoadingMore') : t('wb.exec.schedulesLoadMore')}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>

          {/* Owned service-account schedules & runs (visible only to assigned service-account owners) */}
          {ownedServiceJobs.length > 0 && (
            <section className="dsh_wb_card">
              <h2 className="dsh_wb_subhead">{t('wb.exec.ownedServiceJobsTitle')}</h2>
              <div className="dsh_wb_execRunList">
                {ownedServiceJobs.map((job) => (
                  <div key={job.id} className="dsh_wb_execRunRow">
                    <div className="dsh_wb_flatRow">
                      <span className="dsh_wb_execItemTitle">{job.name}</span>
                      <span className="dsh_wb_tag">
                        {t('wb.exec.serviceAccountBadge', { name: job.serviceAccountName })}
                      </span>
                      <span className={`dsh_wb_tag ${job.enabled ? 'is-ok' : ''}`}>
                        {job.enabled ? t('wb.exec.scheduleEnabled') : t('wb.exec.schedulePaused')}
                      </span>
                    </div>
                    <div className="dsh_wb_execMetaRow">
                      <span>{formatScheduleKind(job.scheduleKind, t)}</span>
                      <span className="dsh_wb_mono">{job.scheduleExpr}</span>
                      <span>· {job.timeZone}</span>
                      {typeof job.lastRunStatus === 'string' && job.lastRunStatus !== '' && (
                        <span>· {formatRunStatus(job.lastRunStatus, t)}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {(hasAnyOwnedService || ownedServiceJobs.length > 0 || ownedServiceRuns.length > 0) && (
            <section className="dsh_wb_card">
              <h2 className="dsh_wb_subhead">{t('wb.exec.ownedServiceRunsTitle')}</h2>
              {!loading && runsError !== null && ownedServiceRuns.length > 0 && renderErrorBar(runsError)}
              {loading ? (
                renderSkeletonRows(2)
              ) : runsError !== null && ownedServiceRuns.length === 0 ? (
                renderErrorBar(runsError)
              ) : filteredOwnedServiceRuns.length === 0 ? (
                runFilter !== 'all' ? (
                  <div className="dsh_wb_execEmptyRow">
                    <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.runsFilterEmpty')}</p>
                    <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { setRunFilter('all') }}>
                      {t('wb.exec.resetFilter')}
                    </button>
                  </div>
                ) : (
                  <p className="dsh_wb_caption">{t('wb.exec.runsEmpty')}</p>
                )
              ) : (
                <div className="dsh_wb_execRunList">
                  {filteredOwnedServiceRuns.map((run) => {
                    const canCancel = isActiveRunStatus(run.status) && typeof bridge.connection.cancelEnterpriseRun === 'function'
                    const runError = run.errorSummary ?? run.error_summary ?? null
                    const diagLabel = run.status === 'queued' ? formatQueueDiag(run.queueDiagnostic, t) : null
                    const safeArtifacts = (run.artifacts ?? []).filter(isSafeArtifact)
                    const runCardError = cardErrors[run.id]
                    const runTitle = typeof run.jobName === 'string' && run.jobName.trim() !== '' ? run.jobName : run.prompt
                    return (
                      <div key={run.id} className="dsh_wb_execRunRow">
                        <div className="dsh_wb_flatRow">
                          <span className="dsh_wb_execItemTitle">{runTitle}</span>
                          {run.serviceAccountName !== undefined && (
                            <span className="dsh_wb_tag">
                              {t('wb.exec.serviceAccountBadge', { name: run.serviceAccountName })}
                            </span>
                          )}
                          <span className={`dsh_wb_tag ${runStatusTone(run.status)}`}>{formatRunStatus(run.status, t)}</span>
                          {diagLabel !== null && <span className="dsh_wb_tag is-warn">{diagLabel}</span>}
                        </div>
                        {runError !== null && runError !== '' && (
                          <div className="dsh_wb_execMetaRow">
                            <span>{runError}</span>
                          </div>
                        )}
                        {runCardError !== undefined && (
                          <p className="dsh_wb_caption dsh_wb_captionFlat is-err" role="alert">{runCardError}</p>
                        )}
                        <div className="dsh_wb_actionRow">
                          {typeof bridge.connection.enterpriseRunDetail === 'function' && (
                            <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleToggleRunDetail(run.id, run.status) }}>
                              {expandedRunIds[run.id] ? t('wb.exec.runDetailHide') : t('wb.exec.runDetailShow')}
                            </button>
                          )}
                          {canCancel && (
                            <button
                              type="button"
                              className="dsh_wb_btn is-danger"
                              disabled={busy}
                              onClick={() => { setPendingConfirm({ kind: 'cancel_run', runId: run.id }) }}
                            >
                              {t('wb.exec.runCancel')}
                            </button>
                          )}
                          {safeArtifacts.map((art) => (
                            typeof bridge.connection.downloadEnterpriseRunArtifact === 'function' ? (
                              <button
                                key={art.id}
                                type="button"
                                className="dsh_wb_btn"
                                disabled={busy}
                                onClick={() => { void handleDownloadArtifact(run.id, art) }}
                              >
                                {t('wb.exec.runArtifactItem', { name: art.relPath })}
                              </button>
                            ) : (
                              <a
                                key={art.id}
                                className="dsh_wb_execLink"
                                href={art.downloadUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                {t('wb.exec.runArtifactItem', { name: art.relPath })}
                              </a>
                            )
                          ))}
                        </div>
                        {expandedRunIds[run.id] && renderRunDetailBox(run)}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>
          )}
        </>
      )}

      <ConfirmModal
        open={pendingConfirm !== null}
        title={confirmModalTitle}
        detail={confirmModalDetail}
        tone="danger"
        confirmLabel={t('wb.exec.confirmProceed')}
        cancelLabel={t('wb.exec.confirmBack')}
        busy={busy}
        onConfirm={handleConfirmAction}
        onCancel={handleCloseConfirm}
      />
    </div>
  )
}
