import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExecutionDispatchDraft, ExecutionSubTab } from '../bridge.ts'
import {
  formatEventSeverity,
  formatImSessionBadge,
  formatRunEventType,
  formatScheduleKind,
  formatSessionDisplayTitle,
  formatShortcutForDisplay,
  formatTriggerKind,
  formatWorkbenchError,
  groupMemberRunsForDisplay,
  isEscalationResumeRun,
  resolveImGroupDisplayMeta,
  type RunSourceFilter,
} from '../shared/exec-format.ts'
import {
  formatClockTime,
  formatDurationCompact,
  formatRunDuration,
  formatRunFinalReason,
  formatTokenCount,
  parseRunDetailResponse,
  projectRunTimeline,
  summarizeRawEvent,
  type RunDetailSnapshot,
} from '../shared/run-detail-format.ts'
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

const ON_DEMAND_CLOUD_NODE_ID = 'cloud-workspace:on-demand'

function isOnDemandCloudNode(node: ComputerNodeItem): boolean {
  return node.workspaceProvisioning === 'on_demand' || node.deviceId === ON_DEMAND_CLOUD_NODE_ID
}

function isDispatchableNode(node: ComputerNodeItem): boolean {
  return node.remoteDispatchEnabled && (
    node.online
    || (node.deviceKind === 'web_managed' && node.workspaceStatus === 'sleeping')
  )
}

function formatNodeDisplayName(node: ComputerNodeItem, t: TranslateFn): string {
  return isOnDemandCloudNode(node) ? t('wb.exec.nodeOnDemandTitle') : node.hostname
}

function formatNodeKindLabel(node: ComputerNodeItem, t: TranslateFn): string {
  if (isOnDemandCloudNode(node)) {
    return t('wb.exec.nodeOnDemand')
  }
  if (node.workspaceKind === 'virtual_desktop') return t('wb.exec.nodeVirtualDesktop')
  if (node.workspaceKind === 'web' || node.deviceKind === 'web_managed') return t('wb.exec.nodeWeb')
  return t('wb.exec.nodePhysical')
}

function isActiveRunStatus(status: string | undefined): boolean {
  return status === 'queued'
    || status === 'leased'
    || status === 'running'
    || status === 'awaiting_approval'
    || status === 'awaiting_takeover'
}

interface ParsedQuestionOption {
  label: string
  description?: string
}

interface ParsedQuestion {
  id: string
  question: string
  detail?: string
  options: ParsedQuestionOption[]
  multiSelect: boolean
  isApprovalIntent: boolean
}

interface QuestionDraft {
  selected: string[]
  custom: string
}

type PendingConfirm =
  | { kind: 'cancel_run'; runId: string }
  | { kind: 'cancel_takeover'; item: ApprovalItem }

type RunSemanticFilter = 'all' | 'active' | 'succeeded' | 'abnormal'

function matchesRunSemanticFilter(status: string | undefined, filter: RunSemanticFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'active') return isActiveRunStatus(status)
  if (filter === 'succeeded') return status === 'succeeded' || status === 'handed_off'
  return status === 'failed' || status === 'cancelled' || status === 'timed_out'
}

const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9_-]+$/u
const SAFE_ARTIFACT_URL_RE = /^\/v1\/artifacts\/[A-Za-z0-9_-]+$/u

function parseApprovalQuestions(payload: Record<string, unknown>): ParsedQuestion[] {
  const raw = payload['questions']
  if (!Array.isArray(raw)) return []
  const out: ParsedQuestion[] = []
  for (let idx = 0; idx < raw.length; idx += 1) {
    const item = raw[idx]
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' && rec['id'].trim() !== '' ? rec['id'].trim() : `q-${String(idx + 1)}`
    const question = typeof rec['question'] === 'string' ? rec['question'].trim() : ''
    if (question === '') continue
    const detail = typeof rec['detail'] === 'string' && rec['detail'].trim() !== '' ? rec['detail'].trim() : undefined
    const rawOpts = Array.isArray(rec['options']) ? rec['options'] : []
    const options: ParsedQuestionOption[] = []
    for (const opt of rawOpts) {
      if (typeof opt === 'string' && opt.trim() !== '') {
        options.push({ label: opt.trim() })
      } else if (opt !== null && typeof opt === 'object') {
        const optRec = opt as Record<string, unknown>
        if (typeof optRec['label'] === 'string' && optRec['label'].trim() !== '') {
          options.push({
            label: optRec['label'].trim(),
            ...(typeof optRec['description'] === 'string' && optRec['description'].trim() !== ''
              ? { description: optRec['description'].trim() }
              : {}),
          })
        }
      }
    }
    const intent = rec['intent'] !== null && typeof rec['intent'] === 'object'
      ? rec['intent'] as Record<string, unknown>
      : undefined
    out.push({
      id,
      question,
      ...(detail !== undefined ? { detail } : {}),
      options,
      multiSelect: rec['multiSelect'] === true,
      isApprovalIntent: intent?.['kind'] === 'approval',
    })
  }
  return out
}

function formatPayloadPreviewValue(val: unknown): string {
  if (typeof val === 'string') return val.length > 140 ? `${val.slice(0, 140)}…` : val
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  if (val === null || val === undefined) return '—'
  const text = JSON.stringify(val)
  return text.length > 140 ? `${text.slice(0, 140)}…` : text
}

function formatRunStatus(status: string, t: TranslateFn): string {
  const key = `wb.exec.status.${status}`
  const translated = t(key)
  return translated === key ? status : translated
}

function runStatusTone(status: string): string {
  if (status === 'succeeded') return 'is-ok'
  if (status === 'failed' || status === 'timed_out' || status === 'cancelled') return 'is-err'
  if (status === 'awaiting_approval' || status === 'awaiting_takeover' || status === 'running' || status === 'leased') return 'is-warn'
  return ''
}

function isSafeArtifact(art: MemberRunArtifactItem): boolean {
  return SAFE_ARTIFACT_ID_RE.test(art.id) && SAFE_ARTIFACT_URL_RE.test(art.downloadUrl)
}

function formatQueueDiag(
  diag: { code?: string; missingLabels?: readonly string[] } | null | undefined,
  t: TranslateFn,
): string | null {
  const code = diag?.code
  if (!code || code === 'ready') return null
  const key = `wb.exec.queueDiag.${code}`
  const translated = t(key)
  const label = translated === key ? code : translated
  if (code === 'no_matching_label_runner' && Array.isArray(diag?.missingLabels) && diag.missingLabels.length > 0) {
    return `${label} (${diag.missingLabels.join(', ')})`
  }
  return label
}

function renderSkeletonRows(count: number) {
  return (
    <div className="dsh_wb_execSkeletonList" aria-busy="true">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="dsh_wb_execSkeletonGroup">
          <div className="dsh_wb_execSkeletonLine" />
          <div className="dsh_wb_execSkeletonLine is-short" />
        </div>
      ))}
    </div>
  )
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

  const approvalsSection = (
    <section className="dsh_wb_card">
      <h2 className="dsh_wb_subhead">{t('wb.exec.approvalsTitle')}</h2>
      {!loading && approvalsError !== null && approvals.length > 0 && renderErrorBar(approvalsError)}
      {loading ? (
        renderSkeletonRows(1)
      ) : approvalsError !== null && approvals.length === 0 ? (
        renderErrorBar(approvalsError)
      ) : approvals.length === 0 ? (
        <p className="dsh_wb_caption">{t('wb.exec.approvalsEmpty')}</p>
      ) : (
        <div className="dsh_wb_execApprovalList">
          {approvals.map((item) => {
            const targetNode = item.deviceId !== null ? nodeById.get(item.deviceId) : undefined
            const isCloudVncTakeover = item.kind === 'desktop_takeover'
              && item.deviceId !== null
              && item.canOpenVnc !== false
              && (item.vncAvailable === true || targetNode?.vncAvailable === true)
            const shotUrl = screenshots[item.id]
            const questions = item.kind === 'user_question' ? parseApprovalQuestions(item.payload) : []
            const isApprovalQuestion = questions.length > 0 && questions.every((q) => q.isApprovalIntent)
            const showQuestionCustomInputs = item.kind === 'user_question'
              && !isApprovalQuestion
              && questions.some((q) => !q.isApprovalIntent)
            const canDecideItem = item.canDecide !== false
            const payloadEntries = Object.entries(item.payload)
            const cardError = cardErrors[item.id]
            return (
              <div key={item.id} className="dsh_wb_execApprovalCard">
                <div className="dsh_wb_flatRow">
                  <span className={`dsh_wb_tag ${item.kind === 'desktop_takeover' ? 'is-warn' : ''}`}>
                    {t(`wb.exec.kind.${item.kind}`)}
                  </span>
                  {item.subjectAccountKind === 'service' && (
                    <span className="dsh_wb_tag">
                      {t('wb.exec.serviceAccountBadge', { name: item.userName ?? item.userId })}
                    </span>
                  )}
                  {item.toolName !== null && (
                    <span className="dsh_wb_caption dsh_wb_captionFlat dsh_wb_mono">{item.toolName}</span>
                  )}
                </div>
                <p className="dsh_wb_execApprovalReason">{item.reason}</p>
                {questions.length > 0 ? (
                  <div className="dsh_wb_execQuestions">
                    {questions.map((q) => {
                      const draft = answersByApproval[item.id]?.[q.id] ?? { selected: [], custom: '' }
                      return (
                        <div key={q.id} className="dsh_wb_execQuestionBlock">
                          <div className="dsh_wb_execItemTitle">{q.question}</div>
                          {q.detail !== undefined && (
                            <p className="dsh_wb_caption dsh_wb_captionFlat">{q.detail}</p>
                          )}
                          {!q.isApprovalIntent && q.options.length > 0 && (
                            <div
                              className="dsh_wb_checks"
                              role={q.multiSelect ? 'group' : 'radiogroup'}
                              aria-label={q.question}
                            >
                              {q.options.map((opt, optIdx) => {
                                const selected = draft.selected.includes(opt.label)
                                const cls = [
                                  'dsh_wb_check',
                                  q.multiSelect ? '' : 'is-radio',
                                  selected ? 'is-selected' : '',
                                ].filter(Boolean).join(' ')
                                return (
                                  <button
                                    key={opt.label}
                                    type="button"
                                    role={q.multiSelect ? 'checkbox' : 'radio'}
                                    aria-checked={selected ? 'true' : 'false'}
                                    className={cls}
                                    disabled={busy || !canDecideItem}
                                    onKeyDown={(e) => {
                                      if (q.multiSelect) return
                                      let step = 0
                                      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') step = 1
                                      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') step = -1
                                      if (step === 0) return
                                      e.preventDefault()
                                      const nextIdx = (optIdx + step + q.options.length) % q.options.length
                                      const nextOpt = q.options[nextIdx]
                                      if (nextOpt !== undefined) {
                                        toggleQuestionOption(item.id, q.id, nextOpt.label, false)
                                      }
                                      const groupButtons = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
                                      groupButtons?.[nextIdx]?.focus()
                                    }}
                                    onClick={() => { toggleQuestionOption(item.id, q.id, opt.label, q.multiSelect) }}
                                  >
                                    <span className="dsh_wb_checkContent">
                                      <span>{opt.label}</span>
                                      {opt.description !== undefined && (
                                        <span className="dsh_wb_checkDesc">{opt.description}</span>
                                      )}
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                          )}
                          {!q.isApprovalIntent && (
                            <div className="dsh_wb_fieldRow dsh_wb_fieldRowFull">
                              <input
                                type="text"
                                className="dsh_wb_input"
                                aria-label={t('wb.exec.questionCustomLabel')}
                                placeholder={t('wb.exec.questionCustomPlaceholder')}
                                value={draft.custom}
                                disabled={busy || !canDecideItem}
                                onChange={(e) => { setQuestionCustom(item.id, q.id, e.target.value) }}
                              />
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ) : payloadEntries.length > 0 ? (
                  <>
                    <dl className="dsh_wb_execPayloadKv">
                      {payloadEntries.slice(0, 3).flatMap(([k, v]) => [
                        <dt key={`${k}-k`}>{k}</dt>,
                        <dd key={`${k}-v`} className="dsh_wb_mono">{formatPayloadPreviewValue(v)}</dd>,
                      ])}
                    </dl>
                    <details className="dsh_wb_execPayloadDetails">
                      <summary className="dsh_wb_execPayloadSummary">
                        {t('wb.exec.payloadRawSummary', { count: payloadEntries.length })}
                      </summary>
                      <pre className="dsh_wb_execPayload" tabIndex={0}>
                        {JSON.stringify(item.payload, null, 2)}
                      </pre>
                    </details>
                  </>
                ) : null}
                {item.screenshotSha256 !== null && (
                  shotUrl !== undefined ? (
                    <img className="dsh_wb_execShot" src={shotUrl} alt={t('wb.exec.screenshotAlt')} />
                  ) : (
                    <div className="dsh_wb_actionRow">
                      <button type="button" className="dsh_wb_btn is-ghost" disabled={busy} onClick={() => { void handleLoadScreenshot(item.id) }}>
                        {t('wb.exec.loadScreenshot')}
                      </button>
                    </div>
                  )
                )}
                {item.kind === 'desktop_takeover' && !isCloudVncTakeover && (
                  <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.physicalTakeoverHint')}</p>
                )}
                {cardError !== undefined && (
                  <p className="dsh_wb_caption dsh_wb_captionFlat is-err" role="alert">{cardError}</p>
                )}
                {canDecideItem && (
                  <>
                    {!showQuestionCustomInputs && (
                      <div className="dsh_wb_fieldRow dsh_wb_fieldRowFull">
                        <input
                          type="text"
                          className="dsh_wb_input"
                          aria-label={t('wb.exec.noteLabel')}
                          placeholder={t('wb.exec.notePlaceholder')}
                          value={notesByApproval[item.id] ?? ''}
                          disabled={busy}
                          onChange={(e) => {
                            setCardError(item.id, null)
                            setNotesByApproval((prev) => ({ ...prev, [item.id]: e.target.value }))
                          }}
                        />
                      </div>
                    )}
                    <div className="dsh_wb_actionRow">
                      {isCloudVncTakeover && item.deviceId !== null && (
                        typeof bridge.connection.openEnterpriseTakeoverVnc === 'function' ? (
                          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleOpenVnc(item.id) }}>
                            {t('wb.exec.openVnc')}
                          </button>
                        ) : (
                          <a
                            className="dsh_wb_execLink"
                            href={`/v1/computer-nodes/${encodeURIComponent(item.deviceId)}/vnc?approvalId=${encodeURIComponent(item.id)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t('wb.exec.openVnc')}
                          </a>
                        )
                      )}
                      {item.kind === 'desktop_takeover' ? (
                        <>
                          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleDecide(item, 'resume') }}>
                            {t('wb.exec.resumeBtn')}
                          </button>
                          <button
                            type="button"
                            className="dsh_wb_btn is-danger"
                            disabled={busy}
                            onClick={() => { setPendingConfirm({ kind: 'cancel_takeover', item }) }}
                          >
                            {t('wb.exec.cancelBtn')}
                          </button>
                        </>
                      ) : item.kind === 'user_question' && !isApprovalQuestion ? (
                        <>
                          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleDecide(item, 'answer', questions) }}>
                            {t('wb.exec.answerBtn')}
                          </button>
                          <button type="button" className="dsh_wb_btn is-danger" disabled={busy} onClick={() => { void handleDecide(item, 'deny') }}>
                            {t('wb.exec.denyBtn')}
                          </button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleDecide(item, 'approve') }}>
                            {t('wb.exec.approveBtn')}
                          </button>
                          <button type="button" className="dsh_wb_btn is-danger" disabled={busy} onClick={() => { void handleDecide(item, 'deny') }}>
                            {t('wb.exec.denyBtn')}
                          </button>
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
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

  const renderRunDetailBox = (run: MemberRunItem) => {
    const detail = runDetails[run.id]
    const effStatus = detail?.status ?? run.status
    const runActive = isActiveRunStatus(effStatus)
    const sessionId = detail?.dshSessionId ?? run.dshSessionId ?? run.dsh_session_id ?? null
    const startedTime = formatClockTime(detail?.startedAt ?? run.startedAt ?? undefined)
    const durationText = formatRunDuration(detail?.startedAt, detail?.finishedAt)
    const inputTokens = detail?.inputTokens ?? 0
    const cacheReadTokens = detail?.cacheReadTokens ?? 0
    const outputTokens = detail?.outputTokens ?? 0
    const denialCount = detail?.denialCount ?? 0
    const finalReplyText = !runActive ? (detail?.finalReplyText ?? null) : null
    const finalReasonLabel = detail?.finalReason && detail.finalReason !== 'completed'
      ? formatRunFinalReason(detail.finalReason, t)
      : null
    const errorSummary = detail?.errorSummary ?? run.errorSummary ?? run.error_summary ?? null
    const hasAbnormalOutcome = !runActive && (
      effStatus === 'failed'
      || effStatus === 'timed_out'
      || effStatus === 'cancelled'
      || effStatus === 'handed_off'
      || (errorSummary !== null && errorSummary !== '')
    )
    const rawEvents = detail?.events ?? []
    const { steps } = projectRunTimeline(rawEvents, { runActive, finalReplyText, t })
    const rawOpen = rawEventsOpenByRun[run.id] === true
    const showAllSteps = showAllStepsByRun[run.id] === true
    const hiddenEarlierCount = !showAllSteps && steps.length > 30 ? steps.length - 30 : 0
    const visibleSteps = hiddenEarlierCount > 0 ? steps.slice(-30) : steps
    const approvalsList = detail?.approvals ?? []

    return (
      <div className="dsh_wb_execDetailBox">
        {detail === undefined || detail.loading ? (
          <div
            className="dsh_wb_execSkeletonGroup"
            aria-busy="true"
            aria-label={t('wb.exec.runDetailLoading')}
          >
            <div className="dsh_wb_execSkeletonLine" />
            <div className="dsh_wb_execSkeletonLine is-short" />
          </div>
        ) : detail.error ? (
          <div className="dsh_wb_execErrorRow">
            <span className="dsh_wb_caption is-err" role="alert">{detail.error}</span>
            <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void loadRunDetail(run.id) }}>
              {t('wb.exec.retryBtn')}
            </button>
          </div>
        ) : (
          <>
            <div className="dsh_wb_execDetailMetrics">
              {startedTime !== null && (
                <span>{t('wb.exec.runDetailStartedAt', { time: startedTime })}</span>
              )}
              {durationText !== null && (
                <span>· {t('wb.exec.runDetailDuration', { duration: durationText })}</span>
              )}
              <span>
                {startedTime !== null || durationText !== null ? '· ' : ''}
                {cacheReadTokens > 0
                  ? t('wb.exec.runDetailTokensCached', {
                      input: formatTokenCount(inputTokens),
                      cached: formatTokenCount(cacheReadTokens),
                      output: formatTokenCount(outputTokens),
                    })
                  : t('wb.exec.runDetailTokens', {
                      input: formatTokenCount(inputTokens),
                      output: formatTokenCount(outputTokens),
                    })}
              </span>
              {denialCount > 0 && (
                <span className="dsh_wb_tag is-err">{t('wb.exec.runDetailDenials', { count: denialCount })}</span>
              )}
              {sessionId !== null && sessionId !== '' && (
                <span className="dsh_wb_mono">· {t('wb.exec.sessionIdLabel', { id: sessionId.slice(0, 12) })}</span>
              )}
            </div>

            {hasAbnormalOutcome && (finalReasonLabel !== null || (errorSummary !== null && errorSummary !== '')) && (
              <div className={`dsh_wb_execResultCard ${effStatus === 'handed_off' ? 'is-warn' : 'is-err'}`}>
                <div className="dsh_wb_execResultHead">{t('wb.exec.runDetailErrorTitle')}</div>
                <div className="dsh_wb_execResultBody">
                  {[finalReasonLabel, errorSummary].filter((x): x is string => x !== null && x !== '').join('：')}
                </div>
              </div>
            )}

            {finalReplyText !== null && finalReplyText !== '' && (
              <div className="dsh_wb_execResultCard">
                <div className="dsh_wb_execResultHead">{t('wb.exec.runDetailResultTitle')}</div>
                <div className="dsh_wb_execResultBody">{finalReplyText}</div>
              </div>
            )}

            {approvalsList.length > 0 && (
              <div className="dsh_wb_execApprovalMiniList">
                <div className="dsh_wb_execResultHead">{t('wb.exec.runDetailApprovalsTitle')}</div>
                {approvalsList.map((ap) => (
                  <div key={ap.id} className="dsh_wb_execApprovalMiniRow">
                    <span className="dsh_wb_tag">{t(`wb.exec.kind.${ap.kind}`)}</span>
                    {ap.toolName !== null && ap.toolName !== '' && (
                      <span className="dsh_wb_mono">{ap.toolName}</span>
                    )}
                    {ap.reason !== '' && <span className="dsh_wb_execStepSummary">{ap.reason}</span>}
                  </div>
                ))}
              </div>
            )}

            {(steps.length > 0 || rawEvents.length > 0 || finalReplyText === null) && (
              <div className="dsh_wb_execTimelineSection">
                <div className="dsh_wb_execTimelineHead">
                  <span className="dsh_wb_execResultHead">
                    {steps.length > 0
                      ? t('wb.exec.runDetailStepsTitle', { count: steps.length })
                      : t('wb.exec.runDetailStepsHeading')}
                  </span>
                  {detail.eventsMeta !== undefined && detail.eventsMeta.totalCount > rawEvents.length && (
                    <span className="dsh_wb_caption dsh_wb_captionFlat">
                      {t('wb.exec.runDetailEventsLoaded', { shown: rawEvents.length, total: detail.eventsMeta.totalCount })}
                    </span>
                  )}
                  {detail.eventsMeta?.hasMore === true && detail.eventsMeta.nextCursor !== null && (
                    <button
                      type="button"
                      className="dsh_wb_btn is-ghost dsh_wb_execCompactBtn"
                      disabled={busy || loadingMoreEventsByRun[run.id] === true}
                      onClick={() => { void handleLoadMoreRunEvents(run.id) }}
                    >
                      {loadingMoreEventsByRun[run.id] === true
                        ? t('wb.exec.runDetailLoadingMoreEvents')
                        : t('wb.exec.runDetailLoadMoreEvents')}
                    </button>
                  )}
                  {rawEvents.length > 0 && (
                    <button
                      type="button"
                      className="dsh_wb_btn is-ghost dsh_wb_execCompactBtn"
                      onClick={() => {
                        setRawEventsOpenByRun((prev) => ({ ...prev, [run.id]: !rawOpen }))
                      }}
                    >
                      {rawOpen
                        ? t('wb.exec.runDetailHideRaw')
                        : t('wb.exec.runDetailShowRaw', { count: rawEvents.length })}
                    </button>
                  )}
                </div>

                {rawOpen ? (
                  <div className="dsh_wb_execRawList">
                    {rawEvents.map((ev, idx) => {
                      const clock = formatClockTime(ev.occurredAt)
                      const evSummary = summarizeRawEvent(ev, t)
                      const rawJson = ev.payload !== undefined && Object.keys(ev.payload).length > 0
                        ? JSON.stringify(ev.payload, null, 2)
                        : ''
                      const isWarnOrErr = ev.severity === 'warn' || ev.severity === 'warning' || ev.severity === 'error'
                      return (
                        <div key={ev.id ?? `${run.id}-raw-${String(idx)}`} className="dsh_wb_execRawItem">
                          <div className="dsh_wb_execStepHead">
                            <span className="dsh_wb_execStepTitleGroup">
                              <span className="dsh_wb_execStepTitle">{formatRunEventType(ev.eventType, t)}</span>
                              <span className="dsh_wb_mono dsh_wb_execStepSubMono">{ev.eventType}</span>
                              {isWarnOrErr && (
                                <span className={`dsh_wb_tag ${ev.severity === 'error' ? 'is-err' : 'is-warn'}`}>
                                  {formatEventSeverity(ev.severity, t)}
                                </span>
                              )}
                              {ev.payloadTruncated === true && (
                                <span className="dsh_wb_tag is-warn">{t('wb.exec.runDetailPayloadTruncated')}</span>
                              )}
                            </span>
                            {clock !== null && <span className="dsh_wb_execStepTime">{clock}</span>}
                          </div>
                          {evSummary !== '' && <div className="dsh_wb_execStepSummary">{evSummary}</div>}
                          {rawJson !== '' && (
                            <details className="dsh_wb_execStepDetails">
                              <summary className="dsh_wb_execStepDetailsSummary">{t('wb.exec.runDetailRawPayload')}</summary>
                              <pre className="dsh_wb_execStepPre" tabIndex={0}>{rawJson}</pre>
                            </details>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ) : steps.length === 0 ? (
                  finalReplyText === null ? (
                    <span className="dsh_wb_caption">
                      {runActive && rawEvents.length > 0 ? t('wb.exec.runDetailStarting') : t('wb.exec.runDetailEmpty')}
                    </span>
                  ) : null
                ) : (
                  <div className="dsh_wb_execTimeline">
                    {hiddenEarlierCount > 0 && (
                      <button
                        type="button"
                        className="dsh_wb_btn is-ghost dsh_wb_execCompactBtn"
                        onClick={() => {
                          setShowAllStepsByRun((prev) => ({ ...prev, [run.id]: true }))
                        }}
                      >
                        {t('wb.exec.runDetailShowEarlier', { count: hiddenEarlierCount })}
                      </button>
                    )}
                    {visibleSteps.map((step) => {
                      const clock = formatClockTime(step.occurredAt)
                      const dur = formatDurationCompact(step.durationMs)
                      const hasDetails = (step.detailInput !== undefined && step.detailInput !== '')
                        || (step.detailOutput !== undefined && step.detailOutput !== '')
                      return (
                        <div key={step.key} className="dsh_wb_execStepRow">
                          <span className={`dsh_wb_execStepDot is-${step.status}`} aria-hidden="true" />
                          <div className="dsh_wb_execStepBody">
                            <div className="dsh_wb_execStepHead">
                              <span className="dsh_wb_execStepTitleGroup">
                                <span className="dsh_wb_execStepTitle">{step.title}</span>
                                {step.status === 'running' && (
                                  <span className="dsh_wb_tag is-warn">{t('wb.exec.runDetailStepRunning')}</span>
                                )}
                                {step.status === 'error' && (
                                  <span className="dsh_wb_tag is-err">{t('wb.exec.runDetailStepFailed')}</span>
                                )}
                                {step.status === 'warn' && (
                                  <span className="dsh_wb_tag is-warn">{formatEventSeverity('warn', t)}</span>
                                )}
                              </span>
                              {(dur !== null || clock !== null) && (
                                <span className="dsh_wb_execStepTime">
                                  {[dur, clock].filter((x): x is string => x !== null).join(' · ')}
                                </span>
                              )}
                            </div>
                            {step.summary !== undefined && step.summary !== '' && (
                              <div className="dsh_wb_execStepSummary">{step.summary}</div>
                            )}
                            {hasDetails && (
                              <details className="dsh_wb_execStepDetails">
                                <summary className="dsh_wb_execStepDetailsSummary">{t('wb.exec.runDetailStepArgsOutput')}</summary>
                                {step.detailInput !== undefined && step.detailInput !== '' && (
                                  <div className="dsh_wb_execStepPreBlock">
                                    <div className="dsh_wb_execStepPreLabel">{t('wb.exec.runDetailStepArgs')}</div>
                                    <pre className="dsh_wb_execStepPre" tabIndex={0}>{step.detailInput}</pre>
                                  </div>
                                )}
                                {step.detailOutput !== undefined && step.detailOutput !== '' && (
                                  <div className="dsh_wb_execStepPreBlock">
                                    <div className="dsh_wb_execStepPreLabel">{t('wb.exec.runDetailStepOutput')}</div>
                                    <pre className="dsh_wb_execStepPre" tabIndex={0}>{step.detailOutput}</pre>
                                  </div>
                                )}
                              </details>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    )
  }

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
