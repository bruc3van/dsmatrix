import type { ExecutionSubTab } from '../bridge.ts'
import { PlusIcon, RefreshIcon } from '../icons.tsx'
import {
  formatImSessionBadge,
  formatScheduleKind,
  formatShortcutForDisplay,
  formatTriggerKind,
  groupMemberRunsForDisplay,
  resolveImGroupDisplayMeta,
  type RunSourceFilter,
} from '../shared/exec-format.ts'
import {
  formatRelativeRunTime,
  isRunCancelling,
  shouldShowSchedulesSubTab,
} from '../shared/workbench-helpers.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { ExecutionDispatchModal } from './ExecutionDispatchModal.tsx'
import { ExecutionRunDrawer, type ExecutionDrawerTarget } from './ExecutionRunDrawer.tsx'
import { DEFAULT_EMERGENCY_STOP_SHORTCUT } from './LocalExecutionModeSection.tsx'
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx'
import { Tooltip } from './Tooltip.tsx'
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
  readonly approvalsSection: React.ReactElement | null
  readonly bridge: DesktopBridge
  readonly busy: boolean
  readonly cardErrors: Record<string, string>
  readonly chinese: boolean
  readonly confirmModalDetail: string
  readonly confirmModalTitle: string
  readonly currentDeviceId?: string
  readonly dispatchError: string | null
  readonly dispatchModalOpen: boolean
  readonly dispatchableNodes: ComputerNodeItem[]
  readonly drawerError: string | null
  readonly drawerSuspended: boolean
  readonly drawerTarget: ExecutionDrawerTarget | null
  readonly effectiveSessionId: string
  readonly expandedRunIds: Record<string, boolean>
  readonly filteredOwnedServiceRuns: MemberRunItem[]
  readonly filteredRuns: MemberRunItem[]
  readonly handleChangePrompt: (value: string) => void
  readonly handleChangeRunFilter: (val: string) => void
  readonly handleChangeServiceRunFilter: (val: string) => void
  readonly handleCloseConfirm: () => void
  readonly handleCloseDispatchModal: () => void
  readonly handleCloseDrawer: () => void
  readonly handleConfirmAction: () => void
  readonly handleDispatch: () => Promise<void>
  readonly handleDownloadArtifact: (runId: string, art: MemberRunArtifactItem) => Promise<void>
  readonly handleEmergencyStop: () => Promise<void>
  readonly handleLoadMoreOwnedRuns: () => Promise<void>
  readonly handleLoadMoreRuns: () => Promise<void>
  readonly handleLoadMoreSchedules: () => Promise<void>
  readonly handleOpenDrawerForGroup: (group: Extract<ExecutionDrawerTarget, { kind: 'im_group' }>) => void
  readonly handleOpenDrawerForRun: (run: MemberRunItem) => void
  readonly handleRequestCancelRun: (runId: string) => void
  readonly handleSelectDrawerRunById: (runId: string) => void
  readonly handleSelectNode: (nextNodeId: string) => void
  readonly handleSelectSubTab: (next: ExecutionSubTab) => void
  readonly handleToggleTurnDetail: (runId: string, currentStatus?: string) => Promise<void>
  readonly hasAnyOwnedService: boolean
  readonly isDesktop: boolean
  readonly loading: boolean
  readonly loadingMoreOwnedRuns: boolean
  readonly loadingMoreRuns: boolean
  readonly loadingMoreSchedules: boolean
  readonly localActiveRunsCount: number
  readonly nodeById: Map<string, ComputerNodeItem>
  readonly nodeOptions: SelectMenuOption[]
  readonly notice: { text: string; isError: boolean } | null
  readonly nowMs: number
  readonly onOpenDeviceSettings?: () => void
  readonly ownedRunsError: string | null
  readonly ownedRunsHasMore: boolean
  readonly ownedRunsNextCursor: string | null
  readonly ownedServiceJobs: OwnedServiceJobItem[]
  readonly ownedServiceRuns: MemberRunItem[]
  readonly pendingConfirm: PendingConfirm | null
  readonly promptText: string
  readonly refreshAll: (opts?: { background?: boolean }) => Promise<void>
  readonly renderErrorBar: (msg: string) => React.ReactElement
  readonly renderRunDetailBox: (run: MemberRunItem) => React.ReactElement
  readonly runFilter: RunSemanticFilter
  readonly runs: MemberRunItem[]
  readonly runsError: string | null
  readonly runsHasMore: boolean
  readonly runsNextCursor: string | null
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
  readonly serviceRunFilter: RunSemanticFilter
  readonly sessionLinkOpen: boolean
  readonly sessionOptions: SelectMenuOption[]
  readonly sessionsForSelectedNode: CrossDeviceSessionItem[]
  readonly setDispatchModalOpen: (open: boolean) => void
  readonly setPendingConfirm: (next: PendingConfirm | ((prev: PendingConfirm | null) => PendingConfirm | null) | null) => void
  readonly setRunFilter: (next: RunSemanticFilter | ((prev: RunSemanticFilter) => RunSemanticFilter)) => void
  readonly setRunSourceFilter: (next: RunSourceFilter | ((prev: RunSourceFilter) => RunSourceFilter)) => void
  readonly setScheduleDeviceFilter: (next: string | ((prev: string) => string)) => void
  readonly setSelectedSessionId: (next: string | ((prev: string) => string)) => void
  readonly setServiceRunFilter: (next: RunSemanticFilter | ((prev: RunSemanticFilter) => RunSemanticFilter)) => void
  readonly setSessionLinkOpen: (next: boolean | ((prev: boolean) => boolean)) => void
  readonly shortcutRegistrationFailed: boolean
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
    chinese,
    confirmModalDetail,
    confirmModalTitle,
    currentDeviceId,
    dispatchError,
    dispatchModalOpen,
    dispatchableNodes,
    drawerError,
    drawerSuspended,
    drawerTarget,
    effectiveSessionId,
    expandedRunIds,
    filteredOwnedServiceRuns,
    filteredRuns,
    handleChangePrompt,
    handleChangeRunFilter,
    handleChangeServiceRunFilter,
    handleCloseConfirm,
    handleCloseDispatchModal,
    handleCloseDrawer,
    handleConfirmAction,
    handleDispatch,
    handleDownloadArtifact,
    handleEmergencyStop,
    handleLoadMoreOwnedRuns,
    handleLoadMoreRuns,
    handleLoadMoreSchedules,
    handleOpenDrawerForGroup,
    handleOpenDrawerForRun,
    handleRequestCancelRun,
    handleSelectDrawerRunById,
    handleSelectNode,
    handleSelectSubTab,
    handleToggleTurnDetail,
    hasAnyOwnedService,
    isDesktop,
    loading,
    loadingMoreOwnedRuns,
    loadingMoreRuns,
    loadingMoreSchedules,
    localActiveRunsCount,
    nodeById,
    nodeOptions,
    notice,
    nowMs,
    onOpenDeviceSettings,
    ownedRunsError,
    ownedRunsHasMore,
    ownedRunsNextCursor,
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
    runsHasMore,
    runsNextCursor,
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
    serviceRunFilter,
    sessionLinkOpen,
    sessionOptions,
    sessionsForSelectedNode,
    setDispatchModalOpen,
    setPendingConfirm,
    setRunFilter,
    setRunSourceFilter,
    setScheduleDeviceFilter,
    setSelectedSessionId,
    setServiceRunFilter,
    setSessionLinkOpen,
    shortcutRegistrationFailed,
    status,
    t,
  } = viewCtx

  const showSchedules = shouldShowSchedulesSubTab({
    personalScheduleEnabled: status.enterprise?.schedule?.personalEnabled,
    schedulesCount: schedules.length,
  })
  const showService = hasAnyOwnedService || ownedServiceJobs.length > 0 || ownedServiceRuns.length > 0

  const subTabs: Array<{ id: ExecutionSubTab; label: string; count?: number }> = [
    { id: 'tasks', label: t('wb.exec.subTab.tasks'), ...(approvals.length > 0 ? { count: approvals.length } : {}) },
    ...(showSchedules ? [{ id: 'schedules' as const, label: t('wb.exec.subTab.schedules') }] : []),
    ...(showService ? [{ id: 'service' as const, label: t('wb.exec.subTab.service') }] : []),
  ]
  const effectiveSubTab: ExecutionSubTab = subTabs.some((st) => st.id === activeSubTab) ? activeSubTab : 'tasks'
  const canDispatch = typeof bridge.connection.createEnterpriseRun === 'function'
  const canCancelBridge = typeof bridge.connection.cancelEnterpriseRun === 'function'
  const canInspectDetail = typeof bridge.connection.enterpriseRunDetail === 'function'
  const statusFilterOptions: SelectMenuOption[] = [
    { value: 'all', label: t('wb.exec.statusFilter.allLabel') },
    { value: 'active', label: t('wb.exec.statusFilter.active') },
    { value: 'succeeded', label: t('wb.exec.statusFilter.succeeded') },
    { value: 'abnormal', label: t('wb.exec.statusFilter.abnormal') },
  ]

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
    <div className="dsh_wb_execStack">
      <div className="dsh_wb_subTabsRow">
        <div className="dsh_wb_subTabs" role="tablist" aria-label={t('wb.tab.execution')}>
          {subTabs.map((st, idx, list) => (
            <button
              key={st.id}
              type="button"
              role="tab"
              tabIndex={effectiveSubTab === st.id ? 0 : -1}
              aria-selected={effectiveSubTab === st.id}
              className={`dsh_wb_subTab${effectiveSubTab === st.id ? ' is-active' : ''}`}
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
                <span className="dsh_wb_tabCount is-warn">{st.count}</span>
              )}
            </button>
          ))}
        </div>
        <div className="dsh_wb_subTabActions">
          {effectiveSubTab === 'tasks' && canDispatch && (
            <button
              type="button"
              className="dsh_wb_btn is-primary"
              disabled={busy}
              onClick={() => { setDispatchModalOpen(true) }}
            >
              <PlusIcon size={14} />
              <span>{t('wb.exec.newDispatchBtn')}</span>
            </button>
          )}
          <Tooltip label={t('wb.refresh')}>
            <button
              type="button"
              className="dsh_wb_iconBtn"
              aria-label={t('wb.refresh')}
              disabled={busy}
              onClick={() => { void refreshAll() }}
            >
              <RefreshIcon size={15} />
            </button>
          </Tooltip>
        </div>
      </div>

      {notice !== null && (
        <div className={`dsh_wb_notice ${notice.isError ? 'is-err' : 'is-ok'}`} role={notice.isError ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      {isDesktop && status?.emergencyStopLatched === true ? (
        <div className="dsh_wb_execEmergencyBar is-err" role="alert">
          <div className="dsh_wb_execEmergencyText">
            <span className="dsh_wb_execEmergencyTitle">
              {t('wb.exec.emergencyStopLatchedWarn')}
              {status.emergencyStopLastError ? ` (${status.emergencyStopLastError})` : ''}
            </span>
          </div>
          <button type="button" className="dsh_wb_btn is-danger" disabled={busy} onClick={() => { void handleEmergencyStop() }}>
            {t('wb.exec.emergencyStopRetryBtn')}
          </button>
        </div>
      ) : shortcutRegistrationFailed ? (
        <div className="dsh_wb_execEmergencyBar" role="status">
          <div className="dsh_wb_execEmergencyText">
            <span className="dsh_wb_execEmergencyTitle">
              {t('wb.exec.shortcutRegisterWarn', { shortcut: formatShortcutForDisplay(status.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT) })}
            </span>
          </div>
          <div className="dsh_wb_groupControl">
            {typeof bridge.connection.triggerEnterpriseEmergencyStop === 'function' && (
              <button
                type="button"
                className="dsh_wb_btn is-danger"
                disabled={busy}
                onClick={() => { setPendingConfirm({ kind: 'emergency_stop' }) }}
              >
                {t('wb.exec.emergencyStopBtn')}
              </button>
            )}
            {onOpenDeviceSettings !== undefined && (
              <button type="button" className="dsh_wb_btn" onClick={onOpenDeviceSettings}>
                {t('wb.exec.goToSettingsNodesBtn')}
              </button>
            )}
          </div>
        </div>
      ) : isDesktop && localActiveRunsCount > 0 && typeof bridge.connection.triggerEnterpriseEmergencyStop === 'function' ? (
        <div className="dsh_wb_execEmergencyBar" role="status">
          <div className="dsh_wb_execEmergencyText">
            <span className="dsh_wb_execEmergencyTitle">
              {t('wb.exec.emergencyBarTitle', { count: localActiveRunsCount })}
            </span>
            <span className="dsh_wb_execEmergencyHint">
              {t('wb.exec.emergencyStopHint', { shortcut: formatShortcutForDisplay(status.emergencyStopShortcut ?? DEFAULT_EMERGENCY_STOP_SHORTCUT) })}
            </span>
          </div>
          <button
            type="button"
            className="dsh_wb_btn is-danger"
            disabled={busy}
            onClick={() => { setPendingConfirm({ kind: 'emergency_stop' }) }}
          >
            {t('wb.exec.emergencyStopBtn')}
          </button>
        </div>
      ) : null}

      {effectiveSubTab === 'tasks' && (
        <>
          {approvalsSection}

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
                <div className="dsh_wb_execStatusSelect">
                  <SelectMenu
                    id="dsh-wb-runs-status-filter"
                    ariaLabel={t('wb.exec.statusFilterLabel')}
                    value={runFilter}
                    options={statusFilterOptions}
                    onChange={handleChangeRunFilter}
                  />
                </div>
              </div>
            </div>

            {!loading && runsError !== null && runs.length > 0 && renderErrorBar(runsError)}
            {(() => {
              if (loading) return renderSkeletonRows(3)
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

              return (
                <>
                  <div className="dsh_wb_execRunList">
                    {displayEntries.map((entry) => {
                      const latestRun = entry.runs[0] as MemberRunItem
                      const displayMeta = resolveImGroupDisplayMeta(entry.runs)
                      const headlineRun = displayMeta.headlineRun
                      const artifactRun = displayMeta.artifactRun
                      const activeTurn = entry.runs.find((r) => isActiveRunStatus(r.status))
                      const primaryRun = activeTurn ?? latestRun
                      const isMultiTurnGroup = entry.kind === 'im_session_group' && entry.runs.length > 1
                      const cancelling = isRunCancelling(primaryRun)
                      const canCancelPrimary = isActiveRunStatus(primaryRun.status) && !cancelling && canCancelBridge
                      const rawTrigger = primaryRun.triggerKind ?? primaryRun.trigger_kind ?? ''
                      const runTarget = primaryRun.deviceName
                        ?? primaryRun.targetDeviceId
                        ?? primaryRun.target_device_id
                        ?? primaryRun.deviceId
                        ?? primaryRun.device_id
                        ?? (rawTrigger !== '' ? formatTriggerKind(rawTrigger, t) : '')
                      const runError = primaryRun.errorSummary ?? primaryRun.error_summary ?? null
                      const diagLabel = primaryRun.status === 'queued' ? formatQueueDiag(primaryRun.queueDiagnostic, t) : null
                      const safeArtifacts = (artifactRun.artifacts ?? []).filter(isSafeArtifact)
                      const runCardError = cardErrors[primaryRun.id] ?? cardErrors[artifactRun.id] ?? cardErrors[latestRun.id]
                      const rowTime = formatRelativeRunTime(
                        primaryRun.createdAt ?? primaryRun.queued_at ?? primaryRun.startedAt ?? primaryRun.started_at,
                        nowMs,
                        chinese,
                      )
                      const isSelected = drawerTarget !== null && (
                        (drawerTarget.kind === 'single' && drawerTarget.run.id === latestRun.id)
                        || (drawerTarget.kind === 'im_group' && drawerTarget.key === entry.key)
                      )
                      const openEntryDrawer = () => {
                        if (isMultiTurnGroup) {
                          handleOpenDrawerForGroup({
                            kind: 'im_group',
                            key: entry.key,
                            imProvider: entry.imProvider,
                            dshSessionId: entry.dshSessionId,
                            runs: entry.runs,
                          })
                        } else {
                          handleOpenDrawerForRun(latestRun)
                        }
                      }

                      return (
                        <div key={entry.key} className={`dsh_wb_execRunRowInteractive${isSelected ? ' is-selected' : ''}`}>
                          <div className="dsh_wb_flatRow">
                            <button
                              type="button"
                              className="dsh_wb_execRunPromptBtn"
                              onClick={openEntryDrawer}
                            >
                              {headlineRun.prompt}
                            </button>
                            {entry.kind === 'im_session_group' && (
                              <span className="dsh_wb_tag">{formatImSessionBadge(entry.imProvider, t)}</span>
                            )}
                            {isMultiTurnGroup && displayMeta.naturalTurnCount > 1 && (
                              <span className="dsh_wb_tag">{t('wb.exec.imTurnCount', { count: displayMeta.naturalTurnCount })}</span>
                            )}
                            {isMultiTurnGroup && displayMeta.naturalTurnCount === 1 && displayMeta.hasEscalationResume && (
                              <span className="dsh_wb_tag">{t('wb.exec.imEscalatedBadge')}</span>
                            )}
                            <span className={`dsh_wb_tag ${cancelling ? 'is-warn' : runStatusTone(primaryRun.status)}`}>
                              {cancelling ? t('wb.exec.status.cancelling') : formatRunStatus(primaryRun.status, t)}
                            </span>
                            {diagLabel !== null && <span className="dsh_wb_tag is-warn">{diagLabel}</span>}
                            {rowTime !== '' && <span className="dsh_wb_execRunTime">{rowTime}</span>}
                          </div>
                          <div className="dsh_wb_execMetaRow">
                            {runTarget !== '' && <span>{runTarget}</span>}
                            {entry.dshSessionId !== null && (
                              <span className="dsh_wb_mono">· {t('wb.exec.sessionIdLabel', { id: entry.dshSessionId.slice(0, 12) })}</span>
                            )}
                            {runError !== null && runError !== '' && <span>· {runError}</span>}
                          </div>
                          {runCardError !== undefined && (
                            <p className="dsh_wb_caption dsh_wb_captionFlat is-err" role="alert">{runCardError}</p>
                          )}
                          <div className="dsh_wb_actionRow">
                            {(isMultiTurnGroup || canInspectDetail) && (
                              <button
                                type="button"
                                className="dsh_wb_btn"
                                disabled={busy}
                                onClick={openEntryDrawer}
                              >
                                {t('wb.exec.runDetailShow')}
                              </button>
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
                        </div>
                      )
                    })}
                  </div>
                  {runsHasMore && runsNextCursor !== null && (
                    <div className="dsh_wb_loadMoreRow">
                      <button
                        type="button"
                        className="dsh_wb_btn"
                        disabled={busy || loadingMoreRuns}
                        onClick={() => { void handleLoadMoreRuns() }}
                      >
                        {loadingMoreRuns ? t('wb.exec.runsLoadingMore') : t('wb.exec.runsLoadMore')}
                      </button>
                    </div>
                  )}
                </>
              )
            })()}
          </section>
        </>
      )}

      {effectiveSubTab === 'schedules' && showSchedules && (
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
            renderSkeletonRows(2)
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
                <div className="dsh_wb_loadMoreRow">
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
      )}

      {effectiveSubTab === 'service' && showService && (
        <>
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

          <section className="dsh_wb_card">
            <div className="dsh_wb_flatRow">
              <h2 className="dsh_wb_subhead">{t('wb.exec.ownedServiceRunsTitle')}</h2>
              <div className="dsh_wb_execStatusSelect">
                <SelectMenu
                  id="dsh-wb-service-runs-status-filter"
                  ariaLabel={t('wb.exec.statusFilterLabel')}
                  value={serviceRunFilter}
                  options={statusFilterOptions}
                  onChange={handleChangeServiceRunFilter}
                />
              </div>
            </div>
            {!loading && ownedRunsError !== null && ownedServiceRuns.length > 0 && renderErrorBar(ownedRunsError)}
            {loading ? (
              renderSkeletonRows(2)
            ) : ownedRunsError !== null && ownedServiceRuns.length === 0 ? (
              renderErrorBar(ownedRunsError)
            ) : filteredOwnedServiceRuns.length === 0 ? (
              serviceRunFilter !== 'all' ? (
                <div className="dsh_wb_execEmptyRow">
                  <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.runsFilterEmpty')}</p>
                  <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { setServiceRunFilter('all') }}>
                    {t('wb.exec.resetFilter')}
                  </button>
                </div>
              ) : (
                <p className="dsh_wb_caption">{t('wb.exec.serviceEmpty')}</p>
              )
            ) : (
              <>
                <div className="dsh_wb_execRunList">
                  {filteredOwnedServiceRuns.map((run) => {
                    const cancelling = isRunCancelling(run)
                    const canCancel = isActiveRunStatus(run.status) && !cancelling && canCancelBridge
                    const runError = run.errorSummary ?? run.error_summary ?? null
                    const diagLabel = run.status === 'queued' ? formatQueueDiag(run.queueDiagnostic, t) : null
                    const safeArtifacts = (run.artifacts ?? []).filter(isSafeArtifact)
                    const runCardError = cardErrors[run.id]
                    const runTitle = typeof run.jobName === 'string' && run.jobName.trim() !== '' ? run.jobName : run.prompt
                    const rowTime = formatRelativeRunTime(
                      run.createdAt ?? run.queued_at ?? run.startedAt ?? run.started_at,
                      nowMs,
                      chinese,
                    )
                    const isSelected = drawerTarget?.kind === 'single' && drawerTarget.run.id === run.id
                    return (
                      <div key={run.id} className={`dsh_wb_execRunRowInteractive${isSelected ? ' is-selected' : ''}`}>
                        <div className="dsh_wb_flatRow">
                          <button
                            type="button"
                            className="dsh_wb_execRunPromptBtn"
                            onClick={() => { handleOpenDrawerForRun(run) }}
                          >
                            {runTitle}
                          </button>
                          {run.serviceAccountName !== undefined && (
                            <span className="dsh_wb_tag">
                              {t('wb.exec.serviceAccountBadge', { name: run.serviceAccountName })}
                            </span>
                          )}
                          <span className={`dsh_wb_tag ${cancelling ? 'is-warn' : runStatusTone(run.status)}`}>
                            {cancelling ? t('wb.exec.status.cancelling') : formatRunStatus(run.status, t)}
                          </span>
                          {diagLabel !== null && <span className="dsh_wb_tag is-warn">{diagLabel}</span>}
                          {rowTime !== '' && <span className="dsh_wb_execRunTime">{rowTime}</span>}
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
                          {canInspectDetail && (
                            <button
                              type="button"
                              className="dsh_wb_btn"
                              disabled={busy}
                              onClick={() => { handleOpenDrawerForRun(run) }}
                            >
                              {t('wb.exec.runDetailShow')}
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
                          {renderArtifactsButtons(run.id, safeArtifacts)}
                        </div>
                      </div>
                    )
                  })}
                </div>
                {ownedRunsHasMore && ownedRunsNextCursor !== null && (
                  <div className="dsh_wb_loadMoreRow">
                    <button
                      type="button"
                      className="dsh_wb_btn"
                      disabled={busy || loadingMoreOwnedRuns}
                      onClick={() => { void handleLoadMoreOwnedRuns() }}
                    >
                      {loadingMoreOwnedRuns ? t('wb.exec.runsLoadingMore') : t('wb.exec.runsLoadMore')}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        </>
      )}

      <ExecutionDispatchModal
        open={dispatchModalOpen}
        busy={busy}
        isDesktop={isDesktop}
        error={dispatchError}
        currentDeviceId={currentDeviceId}
        dispatchableNodes={dispatchableNodes}
        nodeOptions={nodeOptions}
        selectedNodeId={selectedNodeId}
        selectedIsOnDemand={selectedIsOnDemand}
        sessionsForSelectedNode={sessionsForSelectedNode}
        sessionOptions={sessionOptions}
        effectiveSessionId={effectiveSessionId}
        sessionLinkOpen={sessionLinkOpen}
        promptText={promptText}
        t={t}
        onSelectNode={handleSelectNode}
        onSelectSession={setSelectedSessionId}
        onToggleSessionLink={setSessionLinkOpen}
        onChangePrompt={handleChangePrompt}
        onSubmit={handleDispatch}
        onClose={handleCloseDispatchModal}
        onOpenDeviceSettings={onOpenDeviceSettings}
      />

      <ExecutionRunDrawer
        target={drawerTarget}
        suspended={drawerSuspended}
        drawerError={drawerError}
        bridge={bridge}
        busy={busy}
        chinese={chinese}
        nowMs={nowMs}
        cardErrors={cardErrors}
        expandedRunIds={expandedRunIds}
        t={t}
        onClose={handleCloseDrawer}
        onSelectRun={handleSelectDrawerRunById}
        onToggleTurnDetail={handleToggleTurnDetail}
        onRequestCancelRun={handleRequestCancelRun}
        onDownloadArtifact={handleDownloadArtifact}
        renderRunDetailBox={renderRunDetailBox}
      />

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
