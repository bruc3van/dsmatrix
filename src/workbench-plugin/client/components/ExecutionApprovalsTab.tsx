import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExecutionDispatchDraft, ExecutionPresenceSnapshot, ExecutionSubTab } from '../bridge.ts'
import { formatSessionDisplayTitle, formatWorkbenchError, type RunSourceFilter } from '../shared/exec-format.ts'
import { pickDefaultDispatchNodeId } from '../shared/workbench-helpers.ts'
import { type SelectMenuOption } from './SelectMenu.tsx'
import { renderExecutionApprovalsSection } from './execution-tab-approvals-view.tsx'
import { renderExecutionTabMainView } from './execution-tab-main-view.tsx'
import { APPROVALS_PAGE_SIZE, RUNS_PAGE_SIZE, toServerRunStatus, useExecutionLoadMore } from './execution-tab-pagination.ts'
import {
  applyFirstPageRefresh,
  createEmptyPaginatedList,
  resolveRunsRefreshOutcome,
  useRunDetailInspector,
  type PaginatedListState,
} from './use-run-detail-inspector.ts'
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
  isActiveRunStatus,
  isDispatchableNode,
  isOnDemandCloudNode,
  isSafeArtifact,
  matchesRunSemanticFilter,
  ON_DEMAND_CLOUD_NODE_ID,
  type ParsedQuestion,
  type PendingConfirm,
  type QuestionDraft,
  type RunSemanticFilter,
} from './execution-tab-helpers.tsx'

export interface ExecutionApprovalsTabProps {
  status: ConnectionStatus
  sessionsCatalog: CrossDeviceSessionItem[]
  currentDeviceId?: string
  chinese?: boolean
  syncEpoch?: number
  subTab?: ExecutionSubTab
  onSelectSubTab?: (subTab: ExecutionSubTab) => void
  onOpenDeviceSettings?: () => void
  dispatchDraft?: ExecutionDispatchDraft | null
  onClearDispatchDraft?: () => void
  focusedRunId?: string | null
  onFocusRun?: (runId: string) => void
  onClearFocusedRun?: (runId?: string) => void
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
  onPendingApprovalsChange?: (count: number) => void
  onExecutionPresenceChange?: (presence: ExecutionPresenceSnapshot) => void
}

export function ExecutionApprovalsTab({
  status,
  sessionsCatalog,
  currentDeviceId,
  chinese = true,
  syncEpoch = 0,
  subTab,
  onSelectSubTab,
  onOpenDeviceSettings,
  dispatchDraft = null,
  onClearDispatchDraft,
  focusedRunId = null,
  onFocusRun,
  onClearFocusedRun,
  t,
  bridge,
  onRefreshStatus,
  onPendingApprovalsChange,
  onExecutionPresenceChange,
}: ExecutionApprovalsTabProps) {
  const isDesktop = status.runtimeEnvironment !== 'web_cli' && status.runtimeEnvironment !== 'web_managed'
  const [localSubTab, setLocalSubTab] = useState<ExecutionSubTab>(subTab ?? 'tasks')
  const activeSubTab: ExecutionSubTab = subTab ?? localSubTab
  const handleSelectSubTab = useCallback((next: ExecutionSubTab) => {
    setLocalSubTab(next)
    onSelectSubTab?.(next)
  }, [onSelectSubTab])

  const [nodes, setNodes] = useState<ComputerNodeItem[]>([])
  const [schedulesState, setSchedulesState] = useState<PaginatedListState<PersonalScheduleItem>>(createEmptyPaginatedList)
  const { items: schedules, hasMore: schedulesHasMore, nextCursor: schedulesNextCursor } = schedulesState
  const [schedulesTotalCount, setSchedulesTotalCount] = useState<number>(0)
  const [scheduleSourceDevices, setScheduleSourceDevices] = useState<PersonalScheduleSourceDeviceSummary[]>([])
  const [scheduleDeviceFilter, setScheduleDeviceFilter] = useState<string>('')
  const [loadingMoreSchedules, setLoadingMoreSchedules] = useState<boolean>(false)
  const [ownedServiceJobs, setOwnedServiceJobs] = useState<OwnedServiceJobItem[]>([])

  const [approvalsState, setApprovalsState] = useState<PaginatedListState<ApprovalItem>>(createEmptyPaginatedList)
  const { items: approvals, hasMore: approvalsHasMore, nextCursor: approvalsNextCursor } = approvalsState
  const [loadingMoreApprovals, setLoadingMoreApprovals] = useState<boolean>(false)

  const [runsState, setRunsState] = useState<PaginatedListState<MemberRunItem>>(createEmptyPaginatedList)
  const { items: runs, hasMore: runsHasMore, nextCursor: runsNextCursor } = runsState
  const [loadingMoreRuns, setLoadingMoreRuns] = useState<boolean>(false)

  const [ownedRunsState, setOwnedRunsState] = useState<PaginatedListState<MemberRunItem>>(createEmptyPaginatedList)
  const { items: ownedServiceRuns, hasMore: ownedRunsHasMore, nextCursor: ownedRunsNextCursor } = ownedRunsState
  const [loadingMoreOwnedRuns, setLoadingMoreOwnedRuns] = useState<boolean>(false)

  const [hasAnyOwnedService, setHasAnyOwnedService] = useState<boolean>(false)
  const [schedulesError, setSchedulesError] = useState<string | null>(null)
  const [approvalsError, setApprovalsError] = useState<string | null>(null)
  const [runsError, setRunsError] = useState<string | null>(null)
  const [ownedRunsError, setOwnedRunsError] = useState<string | null>(null)
  const [deviceSessionsById, setDeviceSessionsById] = useState<Record<string, CrossDeviceSessionItem[]>>({})
  const [deviceSessionsRefreshSeq, setDeviceSessionsRefreshSeq] = useState<number>(0)
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({})

  const [loading, setLoading] = useState<boolean>(true)
  const [runFilter, setRunFilter] = useState<RunSemanticFilter>('all')
  const [serviceRunFilter, setServiceRunFilter] = useState<RunSemanticFilter>('all')
  const [runSourceFilter, setRunSourceFilter] = useState<RunSourceFilter>('all')
  const [dispatchModalOpen, setDispatchModalOpen] = useState<boolean>(false)
  const [dispatchError, setDispatchError] = useState<string | null>(null)
  const [selectedNodeId, setSelectedNodeId] = useState<string>('')
  const [selectedSessionId, setSelectedSessionId] = useState<string>('')
  const [sessionLinkOpen, setSessionLinkOpen] = useState<boolean>(false)
  const [promptText, setPromptText] = useState<string>('')
  const [notesByApproval, setNotesByApproval] = useState<Record<string, string>>({})
  const [answersByApproval, setAnswersByApproval] = useState<Record<string, Record<string, QuestionDraft>>>({})
  const [screenshots, setScreenshots] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<boolean>(false)
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const mountedRef = useRef<boolean>(true)
  const requestEpochRef = useRef<number>(0)
  const filterEpochRef = useRef<number>(0)
  const inFlightRefreshRef = useRef<{
    filter: RunSemanticFilter
    serviceFilter: RunSemanticFilter
    scheduleDevice: string
    token: object
    promise: Promise<void>
    donePromise: Promise<void>
  } | null>(null)
  const pendingManualRefreshRef = useRef<boolean>(false)
  const inFlightDetailRef = useRef<Set<string>>(new Set())
  const followedHandoffsRef = useRef<Map<string, string>>(new Map())
  const nodesRef = useRef<ComputerNodeItem[]>(nodes)
  nodesRef.current = nodes
  const nodesLoadedRef = useRef<boolean>(false)
  const pendingDraftRef = useRef<ExecutionDispatchDraft | null>(null)
  const selectedNodeIdRef = useRef<string>(selectedNodeId)
  selectedNodeIdRef.current = selectedNodeId
  const scheduleDeviceFilterRef = useRef<string>(scheduleDeviceFilter)
  scheduleDeviceFilterRef.current = scheduleDeviceFilter
  const runFilterRef = useRef<RunSemanticFilter>(runFilter)
  runFilterRef.current = runFilter
  const serviceRunFilterRef = useRef<RunSemanticFilter>(serviceRunFilter)
  serviceRunFilterRef.current = serviceRunFilter
  const onFocusRunRef = useRef(onFocusRun)
  onFocusRunRef.current = onFocusRun
  const onPendingApprovalsChangeRef = useRef(onPendingApprovalsChange)
  onPendingApprovalsChangeRef.current = onPendingApprovalsChange
  const onExecutionPresenceChangeRef = useRef(onExecutionPresenceChange)
  onExecutionPresenceChangeRef.current = onExecutionPresenceChange
  const loadingMoreSchedulesRef = useRef(false)
  const loadingMoreRunsRef = useRef(false)
  const loadingMoreOwnedRunsRef = useRef(false)
  const loadingMoreApprovalsRef = useRef(false)
  const unfilteredPresenceRef = useRef({ runs: 0, ownedRuns: 0, schedules: 0, ownedJobs: 0 })

  const inspector = useRunDetailInspector({
    bridge,
    runs,
    ownedServiceRuns,
    focusedRunId,
    mountedRef,
    inFlightDetailRef,
    followedHandoffsRef,
    t,
    onFocusRun,
    onClearFocusedRun,
    setNotice,
  })
  const {
    expandedRunIdsRef,
    focusedRunIdRef,
    handledFocusIdRef,
    loadRunDetailRef,
    runDetailsRef,
    setDrawerSpec,
    setExpandedRunIds,
  } = inspector

  const applyPendingDraft = useCallback((availableNodes: readonly ComputerNodeItem[]): boolean => {
    const draft = pendingDraftRef.current
    if (draft === null) return false
    pendingDraftRef.current = null
    const dispatchable = availableNodes.filter(isDispatchableNode)
    if (dispatchable.some((n) => n.deviceId === draft.deviceId)) {
      selectedNodeIdRef.current = draft.deviceId
      setSelectedNodeId(draft.deviceId)
      setSelectedSessionId(draft.sessionId)
      setSessionLinkOpen(true)
      setDispatchError(null)
      setDispatchModalOpen(true)
      return true
    }
    setDispatchError(t('wb.exec.dispatchDraftUnavailable'))
    setDispatchModalOpen(true)
    return false
  }, [t])

  useEffect(() => {
    if (dispatchDraft === null) return
    pendingDraftRef.current = dispatchDraft
    if (activeSubTab !== 'tasks') {
      setLocalSubTab('tasks')
      onSelectSubTab?.('tasks')
    }
    onClearDispatchDraft?.()
    if (nodesLoadedRef.current) applyPendingDraft(nodesRef.current ?? [])
  }, [activeSubTab, applyPendingDraft, dispatchDraft, onClearDispatchDraft, onSelectSubTab])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const setCardError = (id: string, message: string | null) => {
    setCardErrors((prev) => {
      if (message === null) {
        if (!(id in prev)) return prev
        return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id))
      }
      return { ...prev, [id]: message }
    })
  }

  const compareApprovalExpiry = (a: ApprovalItem, b: ApprovalItem): number => {
    const ta = typeof a.expiresAt === 'number' ? a.expiresAt : Date.parse(String(a.expiresAt))
    const tb = typeof b.expiresAt === 'number' ? b.expiresAt : Date.parse(String(b.expiresAt))
    const na = Number.isFinite(ta) ? ta : Number.MAX_SAFE_INTEGER
    const nb = Number.isFinite(tb) ? tb : Number.MAX_SAFE_INTEGER
    return na - nb
  }

  const refreshAll = useCallback(async (opts?: { background?: boolean }) => {
    const existing = inFlightRefreshRef.current
    if (
      existing !== null
      && existing.filter === runFilter
      && existing.serviceFilter === serviceRunFilter
      && existing.scheduleDevice === scheduleDeviceFilter
    ) {
      if (opts?.background === true) {
        await existing.promise
        return
      }
      pendingManualRefreshRef.current = true
      await existing.donePromise
      return
    }
    const epoch = (requestEpochRef.current ?? 0) + 1
    requestEpochRef.current = epoch
    if (opts?.background !== true) {
      filterEpochRef.current = (filterEpochRef.current ?? 0) + 1
      setDeviceSessionsRefreshSeq((n) => n + 1)
    }
    pendingManualRefreshRef.current = false
    const workToken = {}
    const serverRunStatus = toServerRunStatus(runFilter)
    const serverServiceStatus = toServerRunStatus(serviceRunFilter)
    const separateServiceFetch = serverServiceStatus !== serverRunStatus
    const scheduleQuery = scheduleDeviceFilter !== ''
      ? { limit: 200, sourceDeviceId: scheduleDeviceFilter }
      : { limit: 200 }

    const runWork = async (): Promise<void> => {
      try {
        const [nodesRes, schedRes, appRes, runsRes, svcRunsRes] = await Promise.all([
          bridge.connection.enterpriseComputerNodes?.().catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), nodes: [] })),
          bridge.connection.enterpriseSchedules?.(scheduleQuery).catch((err: unknown) => ({
            ok: false, error: err instanceof Error ? err.message : String(err),
            schedules: [] as PersonalScheduleItem[], ownedServiceJobs: [] as OwnedServiceJobItem[],
            hasMore: false, nextCursor: null as string | null, totalCount: 0, sourceDevices: [] as PersonalScheduleSourceDeviceSummary[],
          })),
          bridge.connection.enterpriseApprovals?.('pending', { limit: APPROVALS_PAGE_SIZE, sort: 'expires_asc' }).catch((err: unknown) => ({
            ok: false, error: err instanceof Error ? err.message : String(err), approvals: [] as ApprovalItem[], hasMore: false, nextCursor: null as string | null,
          })),
          bridge.connection.enterpriseRuns?.(serverRunStatus, { limit: RUNS_PAGE_SIZE }).catch((err: unknown) => ({
            ok: false, error: err instanceof Error ? err.message : String(err), runs: [] as MemberRunItem[], ownedServiceRuns: [] as MemberRunItem[],
            hasMore: false, nextCursor: null as string | null, ownedServiceHasMore: false, ownedServiceNextCursor: null as string | null,
          })),
          separateServiceFetch
            ? bridge.connection.enterpriseRuns?.(serverServiceStatus, { limit: RUNS_PAGE_SIZE }).catch((err: unknown) => ({
                ok: false, error: err instanceof Error ? err.message : String(err), runs: [] as MemberRunItem[], ownedServiceRuns: [] as MemberRunItem[],
                hasMore: false, nextCursor: null as string | null, ownedServiceHasMore: false, ownedServiceNextCursor: null as string | null,
              }))
            : Promise.resolve(undefined),
        ])
        if (!mountedRef.current || epoch !== requestEpochRef.current) return
        setNowMs(Date.now())

        if (nodesRes !== undefined && !nodesRes.ok) {
          if (pendingDraftRef.current !== null) {
            pendingDraftRef.current = null
            setDispatchError(formatWorkbenchError(nodesRes.error, t, 'wb.exec.loadFail'))
          }
        } else {
          const nextNodes = Array.isArray(nodesRes?.nodes) ? nodesRes.nodes : []
          const nextDispatchable = nextNodes.filter(isDispatchableNode)
          nodesLoadedRef.current = true
          nodesRef.current = nextNodes
          setNodes(nextNodes)
          if (!applyPendingDraft(nextNodes)) {
            const prevId = selectedNodeIdRef.current ?? ''
            const nextId = prevId !== '' && nextDispatchable.some((n) => n.deviceId === prevId)
              ? prevId
              : pickDefaultDispatchNodeId(nextNodes, currentDeviceId)
            if (nextId !== prevId) {
              selectedNodeIdRef.current = nextId
              setSelectedNodeId(nextId)
              setSelectedSessionId('')
            }
          }
        }

        let schedOk = false
        let nextSchedulesCount = 0
        let nextOwnedJobsCount = 0
        if (schedRes !== undefined && !schedRes.ok) {
          setSchedulesError(formatWorkbenchError(schedRes.error, t, 'wb.exec.loadFail'))
        } else {
          schedOk = schedRes !== undefined
          setSchedulesError(null)
          const nextSchedules = Array.isArray(schedRes?.schedules) ? schedRes.schedules : []
          nextSchedulesCount = nextSchedules.length
          const nextSourceDevices = Array.isArray(schedRes?.sourceDevices) ? schedRes.sourceDevices : []
          const nextSchedCursor = typeof schedRes?.nextCursor === 'string' && schedRes.nextCursor !== '' ? schedRes.nextCursor : null
          const isBackgroundSchedules = opts?.background === true && scheduleDeviceFilterRef.current === scheduleDeviceFilter
          setSchedulesState((prev) => applyFirstPageRefresh(
            prev,
            nextSchedules,
            schedRes?.hasMore === true,
            nextSchedCursor,
            200,
            { background: isBackgroundSchedules, loadingMore: loadingMoreSchedulesRef.current === true },
          ))
          setSchedulesTotalCount(typeof schedRes?.totalCount === 'number' ? schedRes.totalCount : nextSchedules.length)
          setScheduleSourceDevices(nextSourceDevices)
          if (scheduleDeviceFilter !== '' && schedOk && nextSourceDevices.length > 0 && !nextSourceDevices.some((dev) => dev.deviceId === scheduleDeviceFilter)) {
            setScheduleDeviceFilter('')
          }
          const nextOwnedJobs = Array.isArray(schedRes?.ownedServiceJobs) ? schedRes.ownedServiceJobs : []
          nextOwnedJobsCount = nextOwnedJobs.length
          setOwnedServiceJobs(nextOwnedJobs)
          if (nextOwnedJobs.length > 0) setHasAnyOwnedService(true)
        }

        let nextPendingApprovalsCount = 0
        if (appRes !== undefined && !appRes.ok) {
          setApprovalsError(formatWorkbenchError(appRes.error, t, 'wb.exec.loadFail'))
        } else {
          setApprovalsError(null)
          const nextApprovals = Array.isArray(appRes?.approvals) ? appRes.approvals : []
          nextPendingApprovalsCount = nextApprovals.length
          const nextAppCursor = typeof appRes?.nextCursor === 'string' && appRes.nextCursor !== '' ? appRes.nextCursor : null
          setApprovalsState((prev) => applyFirstPageRefresh(
            prev,
            nextApprovals,
            appRes?.hasMore === true,
            nextAppCursor,
            APPROVALS_PAGE_SIZE,
            { background: opts?.background === true, loadingMore: loadingMoreApprovalsRef.current === true, sortCompare: compareApprovalExpiry },
          ))
          onPendingApprovalsChangeRef.current?.(nextApprovals.length)
        }

        const runsOutcome = resolveRunsRefreshOutcome({ runsRes, svcRunsRes, separateServiceFetch, t })
        const { runsOk, ownedRunsOk, nextRuns, nextOwnedServiceRuns } = runsOutcome
        const nextRunsCount = nextRuns.length
        const nextOwnedServiceRunsCount = nextOwnedServiceRuns.length
        const changedRunsForDetail: MemberRunItem[] = []

        if (runsOutcome.runsError !== null) {
          setRunsError(runsOutcome.runsError)
        } else {
          setRunsError(null)
          changedRunsForDetail.push(...nextRuns)
          setRunsState((prev) => applyFirstPageRefresh(
            prev,
            nextRuns,
            runsOutcome.nextRunsHasMore,
            runsOutcome.nextRunsCursor,
            RUNS_PAGE_SIZE,
            { background: opts?.background === true, loadingMore: loadingMoreRunsRef.current === true },
          ))

          for (const run of nextRuns) {
            const nextId = run.handedOffToRunId ?? run.handed_off_to_run_id ?? null
            if (
              run.status === 'handed_off'
              && nextId !== null && nextId !== '' && nextId !== run.id
              && focusedRunIdRef.current === run.id
              && followedHandoffsRef.current?.get(run.id) !== nextId
            ) {
              followedHandoffsRef.current?.set(run.id, nextId)
              handledFocusIdRef.current = nextId
              setExpandedRunIds((prev) => ({ ...prev, [nextId]: true }))
              setDrawerSpec({ kind: 'single', runId: nextId })
              setNotice({ text: t('wb.exec.handoffNotice'), isError: false })
              onFocusRunRef.current?.(nextId)
              void loadRunDetailRef.current?.(nextId)
            }
          }
        }

        if (runsOutcome.ownedRunsError !== null) {
          setOwnedRunsError(runsOutcome.ownedRunsError)
        } else {
          setOwnedRunsError(null)
          changedRunsForDetail.push(...nextOwnedServiceRuns)
          setOwnedRunsState((prev) => applyFirstPageRefresh(
            prev,
            nextOwnedServiceRuns,
            runsOutcome.nextOwnedHasMore,
            runsOutcome.nextOwnedCursor,
            RUNS_PAGE_SIZE,
            { background: opts?.background === true, loadingMore: loadingMoreOwnedRunsRef.current === true },
          ))

          if (nextOwnedServiceRuns.length > 0) setHasAnyOwnedService(true)
        }

        if (changedRunsForDetail.length > 0) {
          const expandedMap = expandedRunIdsRef.current ?? {}
          const detailsMap = runDetailsRef.current ?? {}
          for (const run of changedRunsForDetail) {
            const cachedDetail = detailsMap[run.id]
            if (expandedMap[run.id] === true && cachedDetail !== undefined && !cachedDetail.loading && cachedDetail.status !== undefined && cachedDetail.status !== run.status) {
              void loadRunDetailRef.current?.(run.id, { background: true })
            }
          }
        }

        if (runFilter === 'all' && serviceRunFilter === 'all' && schedOk && runsOk && ownedRunsOk && nextOwnedJobsCount === 0 && nextOwnedServiceRunsCount === 0) {
          setHasAnyOwnedService(false)
        }
        const prevUnfiltered = unfilteredPresenceRef.current ?? { runs: 0, ownedRuns: 0, schedules: 0, ownedJobs: 0 }
        const nextUnfiltered = {
          runs: runFilter === 'all' && runsOk ? nextRunsCount : prevUnfiltered.runs,
          ownedRuns: serviceRunFilter === 'all' && ownedRunsOk ? nextOwnedServiceRunsCount : prevUnfiltered.ownedRuns,
          schedules: scheduleDeviceFilter === '' && schedOk ? nextSchedulesCount : prevUnfiltered.schedules,
          ownedJobs: schedOk ? nextOwnedJobsCount : prevUnfiltered.ownedJobs,
        }
        unfilteredPresenceRef.current = nextUnfiltered
        onExecutionPresenceChangeRef.current?.({
          loaded: true,
          pendingApprovals: nextPendingApprovalsCount,
          totalRuns: nextUnfiltered.runs,
          totalOwnedServiceRuns: nextUnfiltered.ownedRuns,
          totalSchedules: nextUnfiltered.schedules,
          totalOwnedServiceJobs: nextUnfiltered.ownedJobs,
        })
        setLoading(false)
      } finally {
        if (inFlightRefreshRef.current?.token === workToken) {
          inFlightRefreshRef.current = null
        }
      }
    }

    const work = runWork()
    const donePromise = (async (): Promise<void> => {
      await work
      if (mountedRef.current && pendingManualRefreshRef.current && epoch === requestEpochRef.current) {
        pendingManualRefreshRef.current = false
        await refreshAll()
      }
    })()
    inFlightRefreshRef.current = { filter: runFilter, serviceFilter: serviceRunFilter, scheduleDevice: scheduleDeviceFilter, token: workToken, promise: work, donePromise }
    await donePromise
  }, [
    applyPendingDraft, bridge.connection, currentDeviceId,
    expandedRunIdsRef, focusedRunIdRef, handledFocusIdRef, loadRunDetailRef, runDetailsRef,
    runFilter, scheduleDeviceFilter, serviceRunFilter, setDrawerSpec, setExpandedRunIds, t,
  ])

  const {
    handleLoadMoreApprovals,
    handleLoadMoreOwnedRuns,
    handleLoadMoreRuns,
    handleLoadMoreSchedules,
  } = useExecutionLoadMore({
    bridge, mountedRef, filterEpochRef, t,
    runFilter, runFilterRef, serviceRunFilter, serviceRunFilterRef, scheduleDeviceFilter, scheduleDeviceFilterRef,
    runsHasMore, runsNextCursor, loadingMoreRunsRef, setLoadingMoreRuns, setRunsState, setRunsError,
    ownedRunsHasMore, ownedRunsNextCursor, loadingMoreOwnedRunsRef, setLoadingMoreOwnedRuns, setOwnedRunsState, setOwnedRunsError,
    approvalsHasMore, approvalsNextCursor, loadingMoreApprovalsRef, setLoadingMoreApprovals, setApprovalsState, setApprovalsError,
    schedulesHasMore, schedulesNextCursor, loadingMoreSchedulesRef, setLoadingMoreSchedules, setSchedulesState, setSchedulesTotalCount, setScheduleSourceDevices, setSchedulesError,
  })

  useEffect(() => {
    void refreshAll()
  }, [refreshAll, syncEpoch])

  const hasActiveItems = approvals.length > 0
    || runs.some((r) => isActiveRunStatus(r.status))
    || ownedServiceRuns.some((r) => isActiveRunStatus(r.status))

  useEffect(() => {
    const intervalMs = hasActiveItems ? 8_000 : 15_000
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      if (stopped) return
      timer = setTimeout(() => {
        timer = undefined
        if (stopped) return
        if (busy || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) {
          schedule()
          return
        }
        void refreshAll({ background: true }).finally(() => { schedule() })
      }, intervalMs)
    }
    schedule()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [busy, hasActiveItems, refreshAll])

  const approvalsLength = approvals.length
  useEffect(() => {
    if (approvalsLength === 0) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = (): void => {
      if (stopped) return
      timer = setTimeout(() => {
        timer = undefined
        if (stopped) return
        setNowMs(Date.now())
        tick()
      }, 15_000)
    }
    tick()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [approvalsLength])

  const handleEmergencyStop = async () => {
    if (typeof bridge.connection.triggerEnterpriseEmergencyStop !== 'function') return
    setBusy(true)
    try {
      const res = await bridge.connection.triggerEnterpriseEmergencyStop()
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
        await onRefreshStatus()
      } else {
        setNotice({ text: t('wb.exec.emergencyStopDone', { count: res.cancelled }), isError: false })
        await onRefreshStatus()
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) {
        setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
        await onRefreshStatus().catch(() => undefined)
      }
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.deviceId, n])), [nodes])
  const dispatchableNodes = useMemo(() => nodes.filter(isDispatchableNode), [nodes])
  const selectedNodeObj = nodeById.get(selectedNodeId)
  const selectedIsOnDemand = selectedNodeId === ON_DEMAND_CLOUD_NODE_ID || selectedNodeObj?.workspaceProvisioning === 'on_demand'
  const accountCacheKey = `${status.enterprise?.organization ?? ''}|${status.enterprise?.user ?? ''}|${String(syncEpoch)}`
  useEffect(() => {
    setDeviceSessionsById({})
  }, [accountCacheKey])
  useEffect(() => {
    if (dispatchModalOpen) setDeviceSessionsRefreshSeq((n) => n + 1)
  }, [dispatchModalOpen])
  useEffect(() => {
    if (selectedIsOnDemand || selectedNodeId === '' || typeof bridge.connection.enterpriseSessions !== 'function') return
    let cancelled = false
    const targetId = selectedNodeId
    void bridge.connection.enterpriseSessions({ deviceId: targetId, limit: 50 }).then((res) => {
      if (cancelled || !mountedRef.current || !res.ok || !Array.isArray(res.sessions)) return
      const scoped = res.sessions.filter((item) => item.deviceId === targetId)
      setDeviceSessionsById((prev) => ({ ...prev, [targetId]: scoped }))
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [accountCacheKey, bridge.connection, deviceSessionsRefreshSeq, selectedIsOnDemand, selectedNodeId])
  const sessionsForSelectedNode = useMemo(() => {
    if (selectedIsOnDemand || selectedNodeId === '') return []
    const scoped = deviceSessionsById[selectedNodeId]
    if (scoped !== undefined) return scoped
    return sessionsCatalog.filter((item) => item.deviceId === selectedNodeId)
  }, [deviceSessionsById, selectedIsOnDemand, selectedNodeId, sessionsCatalog])
  const effectiveSessionId = sessionsForSelectedNode.some((item) => (item.dshSessionId ?? item.sessionId ?? '') === selectedSessionId)
    ? selectedSessionId
    : ''

  const handleDispatch = async () => {
    const targetDeviceId = selectedNodeId.trim()
    const prompt = promptText.trim()
    if (targetDeviceId === '' || !dispatchableNodes.some((n) => n.deviceId === targetDeviceId) || prompt === '' || typeof bridge.connection.createEnterpriseRun !== 'function') {
      setDispatchError(t('wb.exec.dispatchNoTarget'))
      return
    }
    const isOnDemandCloud = targetDeviceId === ON_DEMAND_CLOUD_NODE_ID || selectedNodeObj?.workspaceProvisioning === 'on_demand'
    setBusy(true)
    setDispatchError(null)
    setNotice(null)
    try {
      const res = await bridge.connection.createEnterpriseRun(
        isOnDemandCloud
          ? { targetCloudWorkspace: true, prompt }
          : { targetDeviceId, prompt, ...(effectiveSessionId !== '' ? { dshSessionId: effectiveSessionId } : {}) },
      )
      if (!mountedRef.current) return
      if (!res.ok) {
        setDispatchError(formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
      } else {
        setPromptText('')
        setDispatchError(null)
        setDispatchModalOpen(false)
        setNotice({ text: t('wb.exec.dispatchOk'), isError: false })
        const createdRun = res.run
        if (createdRun !== undefined && typeof createdRun.id === 'string' && createdRun.id !== '') {
          handledFocusIdRef.current = createdRun.id
          setExpandedRunIds((prev) => ({ ...prev, [createdRun.id]: true }))
          setDrawerSpec({ kind: 'single', runId: createdRun.id, fallbackRun: createdRun })
          onFocusRunRef.current?.(createdRun.id)
          void inspector.loadRunDetail(createdRun.id)
        }
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setDispatchError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const toggleQuestionOption = (approvalId: string, questionId: string, optionLabel: string, multiSelect: boolean) => {
    setCardError(approvalId, null)
    setAnswersByApproval((prev) => {
      const currentApproval = prev[approvalId] ?? {}
      const currentDraft = currentApproval[questionId] ?? { selected: [], custom: '' }
      const nextSelected = multiSelect
        ? (currentDraft.selected.includes(optionLabel) ? currentDraft.selected.filter((x) => x !== optionLabel) : [...currentDraft.selected, optionLabel])
        : [optionLabel]
      return { ...prev, [approvalId]: { ...currentApproval, [questionId]: { ...currentDraft, selected: nextSelected } } }
    })
  }

  const setQuestionCustom = (approvalId: string, questionId: string, value: string) => {
    setCardError(approvalId, null)
    setAnswersByApproval((prev) => {
      const currentApproval = prev[approvalId] ?? {}
      const currentDraft = currentApproval[questionId] ?? { selected: [], custom: '' }
      return { ...prev, [approvalId]: { ...currentApproval, [questionId]: { ...currentDraft, custom: value } } }
    })
  }

  const handleDecide = async (
    item: ApprovalItem,
    action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel',
    questions: ParsedQuestion[] = [],
  ) => {
    if (typeof bridge.connection.decideEnterpriseApproval !== 'function') return
    const note = notesByApproval[item.id]?.trim()
    let answers: Array<{ id: string; selected: string[]; custom?: string }> | undefined
    if (action === 'answer' && questions.length > 0) {
      const answerableQuestions = questions.filter((q) => !q.isApprovalIntent)
      const drafts = answersByApproval[item.id] ?? {}
      answers = answerableQuestions.map((q) => {
        const d = drafts[q.id] ?? { selected: [], custom: '' }
        const custom = d.custom.trim()
        return { id: q.id, selected: d.selected, ...(custom !== '' ? { custom } : {}) }
      })
      const missingAnswer = answers.some((a) => a.selected.length === 0 && (a.custom === undefined || a.custom === ''))
      if (answerableQuestions.length > 0 && missingAnswer && (note === undefined || note === '')) {
        setCardError(item.id, t('wb.exec.answerRequired'))
        return
      }
    }
    setCardError(item.id, null)
    setBusy(true)
    try {
      const res = await bridge.connection.decideEnterpriseApproval(item.id, {
        action,
        ...(note !== undefined && note !== '' ? { note } : {}),
        ...(answers !== undefined ? { answers } : {}),
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setCardError(item.id, formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
      } else {
        setNotice({ text: t('wb.exec.decidedOk'), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setCardError(item.id, formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleLoadScreenshot = async (approvalId: string) => {
    if (typeof bridge.connection.enterpriseApprovalScreenshot !== 'function') return
    setCardError(approvalId, null)
    try {
      const res = await bridge.connection.enterpriseApprovalScreenshot(approvalId)
      if (!mountedRef.current) return
      if (res.ok && typeof res.dataUrl === 'string') setScreenshots((prev) => ({ ...prev, [approvalId]: res.dataUrl as string }))
      else setCardError(approvalId, formatWorkbenchError(res.error, t, 'wb.exec.screenshotFail'))
    } catch (error) {
      if (mountedRef.current) setCardError(approvalId, formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.screenshotFail'))
    }
  }

  const handleOpenVnc = async (approvalId: string) => {
    if (typeof bridge.connection.openEnterpriseTakeoverVnc !== 'function') return
    setCardError(approvalId, null)
    setBusy(true)
    try {
      const res = await bridge.connection.openEnterpriseTakeoverVnc(approvalId)
      if (!mountedRef.current) return
      if (!res.ok) setCardError(approvalId, formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
    } catch (error) {
      if (mountedRef.current) setCardError(approvalId, formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleDownloadArtifact = async (runId: string, art: MemberRunArtifactItem) => {
    if (!isSafeArtifact(art) || typeof bridge.connection.downloadEnterpriseRunArtifact !== 'function') return
    setCardError(runId, null)
    setBusy(true)
    try {
      const res = await bridge.connection.downloadEnterpriseRunArtifact(art.id, art.relPath)
      if (!mountedRef.current || res.cancelled === true) return
      if (!res.ok) setCardError(runId, formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
      else setNotice({ text: t('wb.exec.artifactSaved', { name: art.relPath }), isError: false })
    } catch (error) {
      if (mountedRef.current) setCardError(runId, formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleCancelRun = async (runId: string) => {
    if (typeof bridge.connection.cancelEnterpriseRun !== 'function') return
    setCardError(runId, null)
    setBusy(true)
    try {
      const res = await bridge.connection.cancelEnterpriseRun(runId)
      if (!mountedRef.current) return
      if (!res.ok) setCardError(runId, formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
      else {
        setNotice({ text: t('wb.exec.runCancelled'), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setCardError(runId, formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const confirmHandlersRef = useRef({ cancelRun: handleCancelRun, decide: handleDecide, emergencyStop: handleEmergencyStop, busy })
  confirmHandlersRef.current = { cancelRun: handleCancelRun, decide: handleDecide, emergencyStop: handleEmergencyStop, busy }

  const handleConfirmAction = useCallback(() => {
    const current = pendingConfirm
    const handlers = confirmHandlersRef.current
    if (current === null || handlers === null || handlers.busy) return
    void (async () => {
      try {
        if (current.kind === 'cancel_run') await handlers.cancelRun(current.runId)
        else if (current.kind === 'cancel_takeover') await handlers.decide(current.item, 'cancel')
        else if (current.kind === 'emergency_stop') await handlers.emergencyStop()
      } finally {
        if (mountedRef.current) setPendingConfirm(null)
      }
    })()
  }, [pendingConfirm])

  const handleCloseConfirm = useCallback(() => {
    if (confirmHandlersRef.current === null || confirmHandlersRef.current.busy) return
    setPendingConfirm(null)
  }, [])

  const handleSelectNode = useCallback((nextNodeId: string) => { setSelectedNodeId(nextNodeId); setSelectedSessionId(''); setDispatchError(null) }, [])
  const handleChangePrompt = useCallback((value: string) => { setPromptText(value); setDispatchError(null) }, [])
  const handleChangeRunFilter = useCallback((val: string) => { setRunFilter(val as RunSemanticFilter) }, [])
  const handleChangeServiceRunFilter = useCallback((val: string) => { setServiceRunFilter(val as RunSemanticFilter) }, [])
  const handleCloseDispatchModal = useCallback(() => { setDispatchModalOpen(false); setDispatchError(null) }, [])
  const handleRequestCancelRun = useCallback((runId: string) => { setPendingConfirm({ kind: 'cancel_run', runId }) }, [])

  const nodeOptions = useMemo<SelectMenuOption[]>(
    () => (dispatchableNodes.length === 0
      ? [{ value: '', label: t('wb.exec.nodesEmpty') }]
      : dispatchableNodes.map((node): SelectMenuOption => ({
          value: node.deviceId,
          label: isOnDemandCloudNode(node) ? formatNodeDisplayName(node, t) : `${node.hostname} (${formatNodeKindLabel(node, t)})`,
        }))),
    [dispatchableNodes, t],
  )
  const sessionOptions = useMemo<SelectMenuOption[]>(
    () => [
      { value: '', label: t('wb.exec.dispatchSessionNone') },
      ...sessionsForSelectedNode.flatMap((item): SelectMenuOption[] => {
        const sid = item.dshSessionId ?? item.sessionId ?? ''
        return sid === '' ? [] : [{ value: sid, label: formatSessionDisplayTitle(item.title, sid, t) }]
      }),
    ],
    [sessionsForSelectedNode, t],
  )

  const shortcutRegistrationFailed = isDesktop
    && (status.allowRemoteDispatch === true || status.computerNodeMode === true)
    && status.emergencyStopShortcutRegistered === false

  const localActiveRunsCount = useMemo(() => {
    if (!isDesktop || (status.allowRemoteDispatch !== true && status.computerNodeMode !== true)) return 0
    if (currentDeviceId === undefined || currentDeviceId === '') return 0
    return runs.filter((r) => isActiveRunStatus(r.status) && (r.targetDeviceId ?? r.target_device_id ?? r.deviceId ?? r.device_id) === currentDeviceId).length
  }, [currentDeviceId, isDesktop, runs, status.allowRemoteDispatch, status.computerNodeMode])

  const renderErrorBar = (msg: string) => (
    <div className="dsh_wb_execErrorRow">
      <span className="dsh_wb_caption is-err" role="alert">{msg}</span>
      <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void refreshAll() }}>
        {t('wb.exec.retryBtn')}
      </button>
    </div>
  )

  const confirmModalTitle = pendingConfirm === null ? ''
    : pendingConfirm.kind === 'cancel_run' ? t('wb.exec.confirmCancelRunTitle')
      : pendingConfirm.kind === 'emergency_stop' ? t('wb.exec.confirmEmergencyTitle')
        : t('wb.exec.confirmTakeoverCancelTitle')
  const confirmModalDetail = pendingConfirm === null ? ''
    : pendingConfirm.kind === 'cancel_run' ? t('wb.exec.confirmCancelRunDetail')
      : pendingConfirm.kind === 'emergency_stop' ? t('wb.exec.confirmEmergencyDetail')
        : t('wb.exec.confirmTakeoverCancelDetail')

  const filteredRuns = runs.filter((r) => matchesRunSemanticFilter(r.status, runFilter))
  const filteredOwnedServiceRuns = ownedServiceRuns.filter((r) => matchesRunSemanticFilter(r.status, serviceRunFilter))

  const { approvalsSection, renderRunDetailBox } = renderExecutionApprovalsSection({
    answersByApproval, approvals, approvalsError, approvalsHasMore, approvalsNextCursor, loadingMoreApprovals, handleLoadMoreApprovals,
    chinese, nowMs, bridge, busy, cardErrors, handleDecide,
    handleLoadMoreRunEvents: inspector.handleLoadMoreRunEvents,
    handleLoadScreenshot, handleOpenVnc, loading,
    loadingMoreEventsByRun: inspector.loadingMoreEventsByRun,
    loadRunDetail: inspector.loadRunDetail,
    nodeById, notesByApproval,
    rawEventsOpenByRun: inspector.rawEventsOpenByRun,
    renderErrorBar,
    runDetails: inspector.runDetails,
    screenshots, setCardError, setNotesByApproval, setPendingConfirm, setQuestionCustom,
    setRawEventsOpenByRun: inspector.setRawEventsOpenByRun,
    setShowAllStepsByRun: inspector.setShowAllStepsByRun,
    showAllStepsByRun: inspector.showAllStepsByRun,
    t, toggleQuestionOption,
  })

  return renderExecutionTabMainView({
    activeSubTab, approvals, approvalsSection, bridge, busy, cardErrors, chinese,
    confirmModalDetail, confirmModalTitle, currentDeviceId, dispatchError, dispatchModalOpen, dispatchableNodes,
    drawerError: inspector.drawerError,
    drawerSuspended: pendingConfirm !== null,
    drawerTarget: inspector.drawerTarget,
    effectiveSessionId,
    expandedRunIds: inspector.expandedRunIds,
    filteredOwnedServiceRuns, filteredRuns,
    handleChangePrompt, handleChangeRunFilter, handleChangeServiceRunFilter, handleCloseConfirm, handleCloseDispatchModal,
    handleCloseDrawer: inspector.handleCloseDrawer,
    handleConfirmAction, handleDispatch, handleDownloadArtifact, handleEmergencyStop,
    handleLoadMoreOwnedRuns, handleLoadMoreRuns, handleLoadMoreSchedules,
    handleOpenDrawerForGroup: inspector.handleOpenDrawerForGroup,
    handleOpenDrawerForRun: inspector.handleOpenDrawerForRun,
    handleRequestCancelRun,
    handleSelectDrawerRunById: inspector.handleSelectDrawerRunById,
    handleSelectNode, handleSelectSubTab,
    handleToggleTurnDetail: inspector.handleToggleTurnDetail,
    hasAnyOwnedService, isDesktop, loading, loadingMoreOwnedRuns, loadingMoreRuns, loadingMoreSchedules,
    localActiveRunsCount, nodeById, nodeOptions, notice, nowMs, onOpenDeviceSettings,
    ownedRunsError, ownedRunsHasMore, ownedRunsNextCursor, ownedServiceJobs, ownedServiceRuns, pendingConfirm,
    promptText, refreshAll, renderErrorBar, renderRunDetailBox,
    runFilter, runs, runsError, runsHasMore, runsNextCursor, runSourceFilter,
    scheduleDeviceFilter, schedules, schedulesError, schedulesHasMore, schedulesNextCursor,
    scheduleSourceDevices, schedulesTotalCount, selectedIsOnDemand, selectedNodeId, serviceRunFilter,
    sessionLinkOpen, sessionOptions, sessionsForSelectedNode, setDispatchModalOpen, setPendingConfirm,
    setRunFilter, setRunSourceFilter, setScheduleDeviceFilter, setSelectedSessionId,
    setServiceRunFilter, setSessionLinkOpen, shortcutRegistrationFailed, status, t,
  })
}
