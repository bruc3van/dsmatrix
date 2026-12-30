import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExecutionDispatchDraft, ExecutionSubTab } from '../bridge.ts'
import {
  formatSessionDisplayTitle,
  formatWorkbenchError,
  type RunSourceFilter,
} from '../shared/exec-format.ts'
import {
  parseRunDetailResponse,
  type RunDetailSnapshot,
} from '../shared/run-detail-format.ts'
import { type SelectMenuOption } from './SelectMenu.tsx'
import { renderExecutionApprovalsSection } from './execution-tab-approvals-view.tsx'
import { renderExecutionTabMainView } from './execution-tab-main-view.tsx'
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
  syncEpoch?: number
  subTab?: ExecutionSubTab
  onSelectSubTab?: (subTab: ExecutionSubTab) => void
  dispatchDraft?: ExecutionDispatchDraft | null
  onClearDispatchDraft?: () => void
  focusedRunId?: string | null
  onFocusRun?: (runId: string) => void
  onClearFocusedRun?: (runId?: string) => void
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
  onPendingApprovalsChange?: (count: number) => void
}

export function ExecutionApprovalsTab({
  status,
  sessionsCatalog,
  syncEpoch = 0,
  subTab,
  onSelectSubTab,
  dispatchDraft = null,
  onClearDispatchDraft,
  focusedRunId = null,
  onFocusRun,
  onClearFocusedRun,
  t,
  bridge,
  onRefreshStatus,
  onPendingApprovalsChange,
}: ExecutionApprovalsTabProps) {
  const isDesktop = status.runtimeEnvironment !== 'web_cli' && status.runtimeEnvironment !== 'web_managed'
  const [localSubTab, setLocalSubTab] = useState<ExecutionSubTab>(subTab ?? 'tasks')
  const activeSubTab: ExecutionSubTab = subTab ?? localSubTab
  const handleSelectSubTab = useCallback((next: ExecutionSubTab) => {
    setLocalSubTab(next)
    onSelectSubTab?.(next)
  }, [onSelectSubTab])
  const [nodes, setNodes] = useState<ComputerNodeItem[]>([])
  const [schedules, setSchedules] = useState<PersonalScheduleItem[]>([])
  const [schedulesHasMore, setSchedulesHasMore] = useState<boolean>(false)
  const [schedulesNextCursor, setSchedulesNextCursor] = useState<string | null>(null)
  const [schedulesTotalCount, setSchedulesTotalCount] = useState<number>(0)
  const [scheduleSourceDevices, setScheduleSourceDevices] = useState<PersonalScheduleSourceDeviceSummary[]>([])
  const [scheduleDeviceFilter, setScheduleDeviceFilter] = useState<string>('')
  const [loadingMoreSchedules, setLoadingMoreSchedules] = useState<boolean>(false)
  const [ownedServiceJobs, setOwnedServiceJobs] = useState<OwnedServiceJobItem[]>([])
  const [approvals, setApprovals] = useState<ApprovalItem[]>([])
  const [runs, setRuns] = useState<MemberRunItem[]>([])
  const [ownedServiceRuns, setOwnedServiceRuns] = useState<MemberRunItem[]>([])
  const [hasAnyOwnedService, setHasAnyOwnedService] = useState<boolean>(false)
  const [nodesError, setNodesError] = useState<string | null>(null)
  const [schedulesError, setSchedulesError] = useState<string | null>(null)
  const [approvalsError, setApprovalsError] = useState<string | null>(null)
  const [runsError, setRunsError] = useState<string | null>(null)
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({})
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({})
  const [expandedImGroupKeys, setExpandedImGroupKeys] = useState<Record<string, boolean>>({})
  const [runDetails, setRunDetails] = useState<Record<string, RunDetailSnapshot>>({})
  const [loadingMoreEventsByRun, setLoadingMoreEventsByRun] = useState<Record<string, boolean>>({})
  const [rawEventsOpenByRun, setRawEventsOpenByRun] = useState<Record<string, boolean>>({})
  const [showAllStepsByRun, setShowAllStepsByRun] = useState<Record<string, boolean>>({})
  const [loading, setLoading] = useState<boolean>(true)
  const [runFilter, setRunFilter] = useState<RunSemanticFilter>('all')
  const [runSourceFilter, setRunSourceFilter] = useState<RunSourceFilter>('all')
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

  const mountedRef = useRef<boolean>(true)
  const requestEpochRef = useRef<number>(0)
  const inFlightRefreshRef = useRef<{
    filter: RunSemanticFilter
    scheduleDevice: string
    token: object
    promise: Promise<void>
    donePromise: Promise<void>
  } | null>(null)
  const pendingManualRefreshRef = useRef<boolean>(false)
  const nodesRef = useRef<ComputerNodeItem[]>(nodes)
  nodesRef.current = nodes
  const nodesLoadedRef = useRef<boolean>(false)
  const pendingDraftRef = useRef<ExecutionDispatchDraft | null>(null)
  const selectedNodeIdRef = useRef<string>(selectedNodeId)
  selectedNodeIdRef.current = selectedNodeId
  const focusedRunIdRef = useRef<string | null>(focusedRunId)
  focusedRunIdRef.current = focusedRunId
  const expandedRunIdsRef = useRef<Record<string, boolean>>(expandedRunIds)
  expandedRunIdsRef.current = expandedRunIds
  const runDetailsRef = useRef<Record<string, RunDetailSnapshot>>(runDetails)
  runDetailsRef.current = runDetails
  const activeObservedRunsRef = useRef<Set<string>>(new Set())
  const detailRequestSeqRef = useRef<Map<string, number>>(new Map())
  const inFlightDetailRef = useRef<Set<string>>(new Set())
  const loadedEarlierEventsByRunRef = useRef<Set<string>>(new Set())
  const scheduleDeviceFilterRef = useRef<string>(scheduleDeviceFilter)
  scheduleDeviceFilterRef.current = scheduleDeviceFilter
  const schedulesCountRef = useRef<number>(schedules.length)
  schedulesCountRef.current = schedules.length
  const loadingMoreSchedulesRef = useRef<boolean>(loadingMoreSchedules)
  loadingMoreSchedulesRef.current = loadingMoreSchedules
  const followedHandoffsRef = useRef<Map<string, string>>(new Map())
  const loadRunDetailRef = useRef<((runId: string, opts?: { background?: boolean }) => Promise<void>) | null>(null)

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
      return true
    }
    setNotice({ text: t('wb.exec.dispatchDraftUnavailable'), isError: true })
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
    if (nodesLoadedRef.current) {
      applyPendingDraft(nodesRef.current ?? [])
    }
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

  const refreshAll = useCallback(async (opts?: { background?: boolean }) => {
    const existing = inFlightRefreshRef.current
    if (existing !== null && existing.filter === runFilter && existing.scheduleDevice === scheduleDeviceFilter) {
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
    pendingManualRefreshRef.current = false
    const workToken = {}
    const serverRunStatus = runFilter === 'all' ? undefined : (runFilter === 'succeeded' ? 'completed' : runFilter)
    const scheduleQuery = scheduleDeviceFilter !== ''
      ? { limit: 200, sourceDeviceId: scheduleDeviceFilter }
      : { limit: 200 }
    const runWork = async (): Promise<void> => {
      try {
        const [nodesRes, schedRes, appRes, runsRes] = await Promise.all([
          bridge.connection.enterpriseComputerNodes?.().catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), nodes: [] })),
          bridge.connection.enterpriseSchedules?.(scheduleQuery).catch((err: unknown) => ({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            schedules: [] as PersonalScheduleItem[],
            ownedServiceJobs: [] as OwnedServiceJobItem[],
            hasMore: false,
            nextCursor: null as string | null,
            totalCount: 0,
            sourceDevices: [] as PersonalScheduleSourceDeviceSummary[],
          })),
          bridge.connection.enterpriseApprovals?.('pending').catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), approvals: [] })),
          bridge.connection.enterpriseRuns?.(serverRunStatus).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), runs: [], ownedServiceRuns: [] })),
        ])
        if (!mountedRef.current || epoch !== requestEpochRef.current) return

        if (nodesRes !== undefined && !nodesRes.ok) {
          const msg = formatWorkbenchError(nodesRes.error, t, 'wb.exec.loadFail')
          setNodesError(msg)
          if (pendingDraftRef.current !== null) {
            pendingDraftRef.current = null
            setNotice({ text: msg, isError: true })
          }
        } else {
          setNodesError(null)
          const nextNodes = Array.isArray(nodesRes?.nodes) ? nodesRes.nodes : []
          const nextDispatchable = nextNodes.filter(isDispatchableNode)
          nodesLoadedRef.current = true
          nodesRef.current = nextNodes
          setNodes(nextNodes)
          const draftApplied = applyPendingDraft(nextNodes)
          if (!draftApplied) {
            const prevId = selectedNodeIdRef.current ?? ''
            const nextId = prevId !== '' && nextDispatchable.some((n) => n.deviceId === prevId)
              ? prevId
              : (nextDispatchable[0]?.deviceId ?? '')
            if (nextId !== prevId) {
              selectedNodeIdRef.current = nextId
              setSelectedNodeId(nextId)
              setSelectedSessionId('')
            }
          }
        }

        let schedOk = false
        let nextOwnedJobsCount = 0
        if (schedRes !== undefined && !schedRes.ok) {
          setSchedulesError(formatWorkbenchError(schedRes.error, t, 'wb.exec.loadFail'))
        } else {
          schedOk = schedRes !== undefined
          setSchedulesError(null)
          const nextSchedules = Array.isArray(schedRes?.schedules) ? schedRes.schedules : []
          const nextSourceDevices = Array.isArray(schedRes?.sourceDevices) ? schedRes.sourceDevices : []
          const preserveLoadedPages = opts?.background === true
            && ((schedulesCountRef.current ?? 0) > 200 || loadingMoreSchedulesRef.current === true)
            && scheduleDeviceFilterRef.current === scheduleDeviceFilter
          if (preserveLoadedPages) {
            const updatedById = new Map(nextSchedules.map((item) => [item.id, item]))
            setSchedules((prev) => {
              const existingIds = new Set(prev.map((item) => item.id))
              const merged = prev.map((item) => updatedById.get(item.id) ?? item)
              const newlyAdded = nextSchedules.filter((item) => !existingIds.has(item.id))
              return newlyAdded.length > 0 ? [...newlyAdded, ...merged] : merged
            })
          } else {
            setSchedules(nextSchedules)
            setSchedulesHasMore(schedRes?.hasMore === true)
            setSchedulesNextCursor(typeof schedRes?.nextCursor === 'string' && schedRes.nextCursor !== '' ? schedRes.nextCursor : null)
          }
          setSchedulesTotalCount(typeof schedRes?.totalCount === 'number' ? schedRes.totalCount : nextSchedules.length)
          setScheduleSourceDevices(nextSourceDevices)
          if (
            scheduleDeviceFilter !== ''
            && schedOk
            && nextSourceDevices.length > 0
            && !nextSourceDevices.some((dev) => dev.deviceId === scheduleDeviceFilter)
          ) {
            setScheduleDeviceFilter('')
          }
          const nextOwnedJobs = Array.isArray(schedRes?.ownedServiceJobs) ? schedRes.ownedServiceJobs : []
          nextOwnedJobsCount = nextOwnedJobs.length
          setOwnedServiceJobs(nextOwnedJobs)
          if (nextOwnedJobs.length > 0) setHasAnyOwnedService(true)
        }

        if (appRes !== undefined && !appRes.ok) {
          setApprovalsError(formatWorkbenchError(appRes.error, t, 'wb.exec.loadFail'))
        } else {
          setApprovalsError(null)
          const nextApprovals = Array.isArray(appRes?.approvals) ? appRes.approvals : []
          setApprovals(nextApprovals)
          onPendingApprovalsChange?.(nextApprovals.length)
        }

        let runsOk = false
        let nextOwnedServiceRunsCount = 0
        if (runsRes !== undefined && !runsRes.ok) {
          setRunsError(formatWorkbenchError(runsRes.error, t, 'wb.exec.loadFail'))
        } else {
          runsOk = runsRes !== undefined
          setRunsError(null)
          const rawNextRuns = Array.isArray(runsRes?.runs) ? runsRes.runs : []
          const nextOwnedServiceRuns = Array.isArray(runsRes?.ownedServiceRuns) ? runsRes.ownedServiceRuns : []
          nextOwnedServiceRunsCount = nextOwnedServiceRuns.length
          const ownedSvcRunIds = new Set(nextOwnedServiceRuns.map((r) => r.id))
          const nextRuns = rawNextRuns.filter((r) => !ownedSvcRunIds.has(r.id))
          setRuns(nextRuns)
          setOwnedServiceRuns(nextOwnedServiceRuns)
          if (nextOwnedServiceRuns.length > 0) setHasAnyOwnedService(true)
          const expandedMap = expandedRunIdsRef.current ?? {}
          const detailsMap = runDetailsRef.current ?? {}
          for (const run of [...nextRuns, ...nextOwnedServiceRuns]) {
            const cachedDetail = detailsMap[run.id]
            if (
              expandedMap[run.id] === true
              && cachedDetail !== undefined
              && !cachedDetail.loading
              && cachedDetail.status !== undefined
              && cachedDetail.status !== run.status
            ) {
              void loadRunDetailRef.current?.(run.id, { background: true })
            }
          }
          // Automatically follow escalated child run once when the currently focused run is handed_off.
          for (const run of nextRuns) {
            if (isActiveRunStatus(run.status)) {
              activeObservedRunsRef.current?.add(run.id)
            }
            const nextId = run.handedOffToRunId ?? run.handed_off_to_run_id ?? null
            if (
              run.status === 'handed_off'
              && nextId !== null
              && nextId !== ''
              && nextId !== run.id
              && focusedRunIdRef.current === run.id
              && followedHandoffsRef.current?.get(run.id) !== nextId
            ) {
              followedHandoffsRef.current?.set(run.id, nextId)
              setExpandedRunIds((prev) => ({ ...prev, [nextId]: true }))
              setNotice({ text: t('wb.exec.handoffNotice', { id: nextId }), isError: false })
              onFocusRun?.(nextId)
              void loadRunDetailRef.current?.(nextId)
            }
          }
        }
        if (runFilter === 'all' && schedOk && runsOk && nextOwnedJobsCount === 0 && nextOwnedServiceRunsCount === 0) {
          setHasAnyOwnedService(false)
        }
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
    inFlightRefreshRef.current = { filter: runFilter, scheduleDevice: scheduleDeviceFilter, token: workToken, promise: work, donePromise }
    await donePromise
  }, [applyPendingDraft, bridge.connection, onFocusRun, onPendingApprovalsChange, runFilter, scheduleDeviceFilter, t])

  const handleLoadMoreSchedules = useCallback(async () => {
    if (loadingMoreSchedules || !schedulesHasMore || schedulesNextCursor === null) return
    if (typeof bridge.connection.enterpriseSchedules !== 'function') return
    setLoadingMoreSchedules(true)
    const activeDevice = scheduleDeviceFilter
    try {
      const res = await bridge.connection.enterpriseSchedules({
        cursor: schedulesNextCursor,
        limit: 200,
        ...(activeDevice !== '' ? { sourceDeviceId: activeDevice } : {}),
      })
      if (!mountedRef.current || activeDevice !== scheduleDeviceFilterRef.current) return
      if (!res.ok) {
        setSchedulesError(formatWorkbenchError(res.error, t, 'wb.exec.loadFail'))
        return
      }
      setSchedulesError(null)
      const incoming = Array.isArray(res.schedules) ? res.schedules : []
      setSchedules((prev) => {
        const seen = new Set(prev.map((item) => item.id))
        const uniqueIncoming = incoming.filter((item) => !seen.has(item.id))
        return [...prev, ...uniqueIncoming]
      })
      setSchedulesHasMore(res.hasMore === true)
      setSchedulesNextCursor(typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null)
      if (typeof res.totalCount === 'number') setSchedulesTotalCount(res.totalCount)
      if (Array.isArray(res.sourceDevices)) setScheduleSourceDevices(res.sourceDevices)
    } catch (error) {
      if (mountedRef.current) {
        setSchedulesError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'))
      }
    } finally {
      if (mountedRef.current) setLoadingMoreSchedules(false)
    }
  }, [bridge.connection, loadingMoreSchedules, scheduleDeviceFilter, schedulesHasMore, schedulesNextCursor, t])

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
        void refreshAll({ background: true }).finally(() => {
          schedule()
        })
      }, intervalMs)
    }
    schedule()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [busy, hasActiveItems, refreshAll])

  const loadRunDetail = useCallback(async (runId: string, opts?: { background?: boolean }) => {
    if (typeof bridge.connection.enterpriseRunDetail !== 'function') return
    if (opts?.background === true && inFlightDetailRef.current?.has(runId) === true) return
    const seqMap = detailRequestSeqRef.current
    const seq = (seqMap?.get(runId) ?? 0) + 1
    seqMap?.set(runId, seq)
    inFlightDetailRef.current?.add(runId)
    if (opts?.background !== true) {
      loadedEarlierEventsByRunRef.current?.delete(runId)
      setRunDetails((prev) => {
        const existing = prev[runId]
        if (existing !== undefined && existing.error === undefined && !existing.loading) return prev
        return {
          ...prev,
          [runId]: {
            loading: true,
            ...(existing?.status !== undefined ? { status: existing.status } : {}),
            inputTokens: existing?.inputTokens ?? 0,
            cacheReadTokens: existing?.cacheReadTokens ?? 0,
            outputTokens: existing?.outputTokens ?? 0,
            denialCount: existing?.denialCount ?? 0,
            events: existing?.events ?? [],
            artifacts: existing?.artifacts ?? [],
            approvals: existing?.approvals ?? [],
          },
        }
      })
    }
    try {
      const res = await bridge.connection.enterpriseRunDetail(runId, { eventOrder: 'desc', eventLimit: 200 })
      if (!mountedRef.current || detailRequestSeqRef.current?.get(runId) !== seq) return
      if (!res.ok || res.detail === null || typeof res.detail !== 'object') {
        setRunDetails((prev) => ({
          ...prev,
          [runId]: {
            loading: false,
            error: formatWorkbenchError(res.error, t, 'wb.exec.opFail'),
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            denialCount: 0,
            events: [],
            artifacts: [],
            approvals: [],
          },
        }))
        return
      }
      const detail = res.detail as Record<string, unknown>
      const runObj = detail['run'] !== null && typeof detail['run'] === 'object' ? detail['run'] as Record<string, unknown> : detail
      const parsed = parseRunDetailResponse(res.detail)
      const statusVal = parsed.status ?? ''
      if (isActiveRunStatus(statusVal)) {
        activeObservedRunsRef.current?.add(runId)
      }
      setRunDetails((prev) => {
        const existing = prev[runId]
        // Keep earlier pages when background polling refreshes a run that loaded older pages.
        if (opts?.background === true && existing !== undefined && loadedEarlierEventsByRunRef.current?.has(runId) === true) {
          const eventKey = (ev: typeof parsed.events[number]): string => (
            ev.id ?? `${ev.channel ?? ''}:${String(ev.seq ?? '')}:${ev.eventType}:${String(ev.occurredAt ?? '')}`
          )
          const existingKeys = new Set(existing.events.map(eventKey))
          const newlyAdded = parsed.events.filter((ev) => !existingKeys.has(eventKey(ev)))
          const mergedEvents = newlyAdded.length > 0 ? [...existing.events, ...newlyAdded] : existing.events
          const mergedMeta = existing.eventsMeta !== undefined && parsed.eventsMeta !== undefined
            ? { ...existing.eventsMeta, totalCount: parsed.eventsMeta.totalCount }
            : (existing.eventsMeta ?? parsed.eventsMeta)
          return {
            ...prev,
            [runId]: {
              loading: false,
              ...parsed,
              events: mergedEvents,
              ...(mergedMeta !== undefined ? { eventsMeta: mergedMeta } : {}),
            },
          }
        }
        return {
          ...prev,
          [runId]: {
            loading: false,
            ...parsed,
          },
        }
      })
      const handedOffTo = typeof runObj['handedOffToRunId'] === 'string'
        ? runObj['handedOffToRunId']
        : typeof runObj['handed_off_to_run_id'] === 'string'
          ? runObj['handed_off_to_run_id']
          : null
      if (
        statusVal === 'handed_off'
        && handedOffTo !== null
        && handedOffTo !== ''
        && handedOffTo !== runId
        && focusedRunIdRef.current === runId
        && followedHandoffsRef.current?.get(runId) !== handedOffTo
      ) {
        followedHandoffsRef.current?.set(runId, handedOffTo)
        setExpandedRunIds((prev) => ({ ...prev, [handedOffTo]: true }))
        setNotice({ text: t('wb.exec.handoffNotice', { id: handedOffTo }), isError: false })
        onFocusRun?.(handedOffTo)
        void loadRunDetailRef.current?.(handedOffTo)
      }
    } catch (error) {
      if (!mountedRef.current || detailRequestSeqRef.current?.get(runId) !== seq) return
      setRunDetails((prev) => ({
        ...prev,
        [runId]: {
          loading: false,
          error: error instanceof Error ? error.message : String(error),
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          denialCount: 0,
          events: [],
          artifacts: [],
          approvals: [],
        },
      }))
    } finally {
      if (detailRequestSeqRef.current?.get(runId) === seq) {
        inFlightDetailRef.current?.delete(runId)
      }
    }
  }, [bridge.connection, onFocusRun, t])
  loadRunDetailRef.current = loadRunDetail

  const handleLoadMoreRunEvents = useCallback(async (runId: string) => {
    if (typeof bridge.connection.enterpriseRunDetail !== 'function') return
    const existing = runDetailsRef.current?.[runId]
    const nextCursor = existing?.eventsMeta?.nextCursor ?? null
    if (!existing?.eventsMeta?.hasMore || nextCursor === null) return
    if (loadingMoreEventsByRun[runId] === true) return
    const seqMap = detailRequestSeqRef.current
    const seq = (seqMap?.get(runId) ?? 0) + 1
    seqMap?.set(runId, seq)
    inFlightDetailRef.current?.add(runId)
    setLoadingMoreEventsByRun((prev) => ({ ...prev, [runId]: true }))
    try {
      const res = await bridge.connection.enterpriseRunDetail(runId, {
        eventOrder: 'desc',
        eventCursor: nextCursor,
        eventLimit: 200,
      })
      if (!mountedRef.current || detailRequestSeqRef.current?.get(runId) !== seq) return
      if (!res.ok || res.detail === null || typeof res.detail !== 'object') {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.loadFail'), isError: true })
        return
      }
      const parsed = parseRunDetailResponse(res.detail)
      loadedEarlierEventsByRunRef.current?.add(runId)
      setRunDetails((prev) => {
        const current = prev[runId]
        if (current === undefined) return prev
        const eventKey = (ev: typeof parsed.events[number]): string => (
          ev.id ?? `${ev.channel ?? ''}:${String(ev.seq ?? '')}:${ev.eventType}:${String(ev.occurredAt ?? '')}`
        )
        const currentKeys = new Set(current.events.map(eventKey))
        const earlierUnique = parsed.events.filter((ev) => !currentKeys.has(eventKey(ev)))
        return {
          ...prev,
          [runId]: {
            ...current,
            events: [...earlierUnique, ...current.events],
            ...(parsed.eventsMeta !== undefined ? { eventsMeta: parsed.eventsMeta } : {}),
          },
        }
      })
    } catch (error) {
      if (mountedRef.current && detailRequestSeqRef.current?.get(runId) === seq) {
        setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'), isError: true })
      }
    } finally {
      if (detailRequestSeqRef.current?.get(runId) === seq) {
        inFlightDetailRef.current?.delete(runId)
      }
      if (mountedRef.current) {
        setLoadingMoreEventsByRun((prev) => ({ ...prev, [runId]: false }))
      }
    }
  }, [bridge.connection, loadingMoreEventsByRun, t])

  useEffect(() => {
    if (focusedRunId === null || focusedRunId === '') return
    setExpandedRunIds((prev) => ({ ...prev, [focusedRunId]: true }))
    void loadRunDetail(focusedRunId)
  }, [focusedRunId, loadRunDetail])

  const activePolledDetailIds = useMemo(() => {
    const ids = new Set<string>()
    const statusById = new Map<string, string>()
    for (const r of runs) statusById.set(r.id, r.status)
    for (const r of ownedServiceRuns) statusById.set(r.id, r.status)
    if (focusedRunId !== null && focusedRunId !== '') ids.add(focusedRunId)
    for (const [id, open] of Object.entries(expandedRunIds)) {
      if (open) ids.add(id)
    }
    const active: string[] = []
    for (const id of ids) {
      const detail = runDetails[id]
      if (detail?.error !== undefined) continue
      const effStatus = statusById.get(id) ?? detail?.status
      if (effStatus === undefined || isActiveRunStatus(effStatus)) {
        active.push(id)
      }
    }
    return active.sort()
  }, [expandedRunIds, focusedRunId, ownedServiceRuns, runDetails, runs])
  const activePolledDetailKey = activePolledDetailIds.join(',')

  useEffect(() => {
    if (activePolledDetailKey === '') return
    const targetIds = activePolledDetailKey.split(',').filter(Boolean)
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      if (stopped) return
      timer = setTimeout(() => {
        timer = undefined
        if (stopped) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          schedule()
          return
        }
        void Promise.all(targetIds.map((id) => loadRunDetail(id, { background: true }))).finally(() => {
          schedule()
        })
      }, 5_000)
    }
    schedule()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [activePolledDetailKey, loadRunDetail])

  const handleToggleRunDetail = async (runId: string, currentStatus?: string) => {
    const nextOpen = expandedRunIds[runId] !== true
    setExpandedRunIds((prev) => ({ ...prev, [runId]: nextOpen }))
    if (!nextOpen) {
      if (focusedRunId === runId) onClearFocusedRun?.(runId)
      return
    }
    const existing = runDetails[runId]
    const shouldReload = existing === undefined
      || existing.error !== undefined
      || isActiveRunStatus(currentStatus ?? existing.status)
      || (currentStatus !== undefined && existing.status !== currentStatus)
    if (!shouldReload) return
    await loadRunDetail(runId, { background: existing !== undefined && existing.error === undefined })
  }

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

  const handleDispatch = async () => {
    const targetDeviceId = selectedNodeId.trim()
    const prompt = promptText.trim()
    if (targetDeviceId === '' || prompt === '' || typeof bridge.connection.createEnterpriseRun !== 'function') {
      setNotice({ text: t('wb.exec.dispatchNoTarget'), isError: true })
      return
    }
    const selectedNode = nodeById.get(targetDeviceId)
    const isOnDemandCloud = targetDeviceId === ON_DEMAND_CLOUD_NODE_ID || selectedNode?.workspaceProvisioning === 'on_demand'
    setBusy(true)
    setNotice(null)
    try {
      const res = await bridge.connection.createEnterpriseRun(
        isOnDemandCloud
          ? { targetCloudWorkspace: true, prompt }
          : {
              targetDeviceId,
              prompt,
              ...(effectiveSessionId !== '' ? { dshSessionId: effectiveSessionId } : {}),
            },
      )
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
      } else {
        setPromptText('')
        setNotice({ text: t('wb.exec.dispatchOk'), isError: false })
        const createdId = res.run?.id
        if (typeof createdId === 'string' && createdId !== '') {
          activeObservedRunsRef.current?.add(createdId)
          setExpandedRunIds((prev) => ({ ...prev, [createdId]: true }))
          onFocusRun?.(createdId)
        }
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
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
        ? (currentDraft.selected.includes(optionLabel)
          ? currentDraft.selected.filter((x) => x !== optionLabel)
          : [...currentDraft.selected, optionLabel])
        : [optionLabel]
      return {
        ...prev,
        [approvalId]: {
          ...currentApproval,
          [questionId]: { ...currentDraft, selected: nextSelected },
        },
      }
    })
  }

  const setQuestionCustom = (approvalId: string, questionId: string, value: string) => {
    setCardError(approvalId, null)
    setAnswersByApproval((prev) => {
      const currentApproval = prev[approvalId] ?? {}
      const currentDraft = currentApproval[questionId] ?? { selected: [], custom: '' }
      return {
        ...prev,
        [approvalId]: {
          ...currentApproval,
          [questionId]: { ...currentDraft, custom: value },
        },
      }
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
        return {
          id: q.id,
          selected: d.selected,
          ...(custom !== '' ? { custom } : {}),
        }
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
      if (res.ok && typeof res.dataUrl === 'string') {
        setScreenshots((prev) => ({ ...prev, [approvalId]: res.dataUrl as string }))
      } else {
        setCardError(approvalId, formatWorkbenchError(res.error, t, 'wb.exec.screenshotFail'))
      }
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
      if (!res.ok) {
        setCardError(approvalId, formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
      }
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
      if (!mountedRef.current) return
      if (res.cancelled === true) return
      if (!res.ok) {
        setCardError(runId, formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
      } else {
        setNotice({ text: t('wb.exec.artifactSaved', { name: art.relPath }), isError: false })
      }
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
      if (!res.ok) {
        setCardError(runId, formatWorkbenchError(res.error, t, 'wb.exec.opFail'))
      } else {
        setNotice({ text: t('wb.exec.runCancelled'), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setCardError(runId, formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'))
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const confirmHandlersRef = useRef<{
    cancelRun: (runId: string) => Promise<void>
    decide: (item: ApprovalItem, action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel') => Promise<void>
    busy: boolean
  }>({
    cancelRun: handleCancelRun,
    decide: handleDecide,
    busy,
  })
  confirmHandlersRef.current = {
    cancelRun: handleCancelRun,
    decide: handleDecide,
    busy,
  }

  const handleConfirmAction = useCallback(() => {
    const current = pendingConfirm
    const handlers = confirmHandlersRef.current
    if (current === null || handlers === null || handlers.busy) return
    void (async () => {
      try {
        if (current.kind === 'cancel_run') {
          await handlers.cancelRun(current.runId)
        } else if (current.kind === 'cancel_takeover') {
          await handlers.decide(current.item, 'cancel')
        }
      } finally {
        if (mountedRef.current) setPendingConfirm(null)
      }
    })()
  }, [pendingConfirm])

  const handleCloseConfirm = useCallback(() => {
    if (confirmHandlersRef.current === null || confirmHandlersRef.current.busy) return
    setPendingConfirm(null)
  }, [])

  const handleSelectNode = useCallback((nextNodeId: string) => {
    setSelectedNodeId(nextNodeId)
    setSelectedSessionId('')
  }, [])

  const nodeById = new Map(nodes.map((n) => [n.deviceId, n]))
  const dispatchableNodes = useMemo(() => nodes.filter(isDispatchableNode), [nodes])
  const selectedNodeObj = nodeById.get(selectedNodeId)
  const selectedIsOnDemand = selectedNodeId === ON_DEMAND_CLOUD_NODE_ID || selectedNodeObj?.workspaceProvisioning === 'on_demand'
  const sessionsForSelectedNode = useMemo(
    () => (selectedIsOnDemand
      ? []
      : sessionsCatalog.filter((item) => selectedNodeId !== '' && item.deviceId === selectedNodeId)),
    [selectedIsOnDemand, selectedNodeId, sessionsCatalog],
  )
  const nodeOptions = useMemo<SelectMenuOption[]>(
    () => (dispatchableNodes.length === 0
      ? [{ value: '', label: t('wb.exec.nodesEmpty') }]
      : dispatchableNodes.map((node): SelectMenuOption => ({
          value: node.deviceId,
          label: isOnDemandCloudNode(node)
            ? formatNodeDisplayName(node, t)
            : `${node.hostname} (${formatNodeKindLabel(node, t)})`,
        }))),
    [dispatchableNodes, t],
  )
  const sessionOptions = useMemo<SelectMenuOption[]>(
    () => [
      { value: '', label: t('wb.exec.dispatchSessionNone') },
      ...sessionsForSelectedNode.flatMap((item): SelectMenuOption[] => {
        const sid = item.dshSessionId ?? item.sessionId ?? ''
        if (sid === '') return []
        return [{ value: sid, label: formatSessionDisplayTitle(item.title, sid, t) }]
      }),
    ],
    [sessionsForSelectedNode, t],
  )
  const effectiveSessionId = sessionsForSelectedNode.some((item) => (item.dshSessionId ?? item.sessionId ?? '') === selectedSessionId)
    ? selectedSessionId
    : ''
  const shortcutRegistrationFailed = isDesktop
    && (status.allowRemoteDispatch === true || status.computerNodeMode === true)
    && status.emergencyStopShortcutRegistered === false

  const renderErrorBar = (msg: string) => (
    <div className="dsh_wb_execErrorRow">
      <span className="dsh_wb_caption is-err" role="alert">{msg}</span>
      <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void refreshAll() }}>
        {t('wb.exec.retryBtn')}
      </button>
    </div>
  )

  const confirmModalTitle = pendingConfirm === null
    ? ''
    : pendingConfirm.kind === 'cancel_run'
      ? t('wb.exec.confirmCancelRunTitle')
      : t('wb.exec.confirmTakeoverCancelTitle')
  const confirmModalDetail = pendingConfirm === null
    ? ''
    : pendingConfirm.kind === 'cancel_run'
      ? t('wb.exec.confirmCancelRunDetail')
      : t('wb.exec.confirmTakeoverCancelDetail')
  const showImSubTab = status.enterprise?.mode === 'server' && status.enterprise.user !== undefined
  const filteredRuns = runs.filter((r) => matchesRunSemanticFilter(r.status, runFilter))
  const filteredOwnedServiceRuns = ownedServiceRuns.filter((r) => matchesRunSemanticFilter(r.status, runFilter))

  const { approvalsSection, renderRunDetailBox } = renderExecutionApprovalsSection({
    answersByApproval,
    approvals,
    approvalsError,
    bridge,
    busy,
    cardErrors,
    handleDecide,
    handleLoadMoreRunEvents,
    handleLoadScreenshot,
    handleOpenVnc,
    loading,
    loadingMoreEventsByRun,
    loadRunDetail,
    nodeById,
    notesByApproval,
    rawEventsOpenByRun,
    renderErrorBar,
    runDetails,
    screenshots,
    setCardError,
    setNotesByApproval,
    setPendingConfirm,
    setQuestionCustom,
    setRawEventsOpenByRun,
    setShowAllStepsByRun,
    showAllStepsByRun,
    t,
    toggleQuestionOption,
  })
  return renderExecutionTabMainView({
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
  })
}
