import { useCallback, useEffect, useRef, useState } from 'react'
import {
  formatEventSeverity,
  formatScheduleKind,
  formatSessionDisplayTitle,
  formatShortcutForDisplay,
  formatTriggerKind,
  formatWorkbenchError,
} from '../shared/exec-format.ts'
import { ConfirmModal } from './ConfirmModal.tsx'
import { PersonalImSection } from './PersonalImSection.tsx'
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
  TranslateFn,
} from '../types.ts'

export interface ExecutionApprovalsTabProps {
  status: ConnectionStatus
  sessionsCatalog: CrossDeviceSessionItem[]
  syncEpoch?: number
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
  | { kind: 'emergency_stop' }
  | { kind: 'cancel_run'; runId: string }
  | { kind: 'cancel_takeover'; item: ApprovalItem }

const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9_-]+$/u
const SAFE_ARTIFACT_URL_RE = /^\/v1\/artifacts\/[A-Za-z0-9_-]+$/u
const DEFAULT_SHORTCUT = 'CommandOrControl+Alt+Shift+Escape'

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
  focusedRunId = null,
  onFocusRun,
  onClearFocusedRun,
  t,
  bridge,
  onRefreshStatus,
  onPendingApprovalsChange,
}: ExecutionApprovalsTabProps) {
  const isDesktop = status.runtimeEnvironment !== 'web_cli' && status.runtimeEnvironment !== 'web_managed'
  const [nodes, setNodes] = useState<ComputerNodeItem[]>([])
  const [schedules, setSchedules] = useState<PersonalScheduleItem[]>([])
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
  const [runDetails, setRunDetails] = useState<Record<string, { loading: boolean; status?: string; error?: string; inputTokens?: number; outputTokens?: number; events: Array<{ id?: string; eventType: string; severity: string; occurredAt?: string | number }> }>>({})
  const [loading, setLoading] = useState<boolean>(true)
  const [runFilter, setRunFilter] = useState<string>('')
  const [selectedNodeId, setSelectedNodeId] = useState<string>('')
  const [selectedSessionId, setSelectedSessionId] = useState<string>('')
  const [promptText, setPromptText] = useState<string>('')
  const [notesByApproval, setNotesByApproval] = useState<Record<string, string>>({})
  const [answersByApproval, setAnswersByApproval] = useState<Record<string, Record<string, QuestionDraft>>>({})
  const [screenshots, setScreenshots] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<boolean>(false)
  const [restartRequired, setRestartRequired] = useState<boolean>(false)
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)

  const mountedRef = useRef<boolean>(true)
  const requestEpochRef = useRef<number>(0)
  const focusedRunIdRef = useRef<string | null>(focusedRunId)
  focusedRunIdRef.current = focusedRunId
  const activeObservedRunsRef = useRef<Set<string>>(new Set())
  const detailRequestSeqRef = useRef<Map<string, number>>(new Map())
  const followedHandoffsRef = useRef<Map<string, string>>(new Map())
  const loadRunDetailRef = useRef<((runId: string, opts?: { background?: boolean }) => Promise<void>) | null>(null)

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

  const refreshAll = useCallback(async () => {
    const epoch = (requestEpochRef.current ?? 0) + 1
    requestEpochRef.current = epoch
    const [nodesRes, schedRes, appRes, runsRes] = await Promise.all([
      bridge.connection.enterpriseComputerNodes?.().catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), nodes: [] })),
      bridge.connection.enterpriseSchedules?.().catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), schedules: [], ownedServiceJobs: [] })),
      bridge.connection.enterpriseApprovals?.('pending').catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), approvals: [] })),
      bridge.connection.enterpriseRuns?.(runFilter || undefined).catch((err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err), runs: [], ownedServiceRuns: [] })),
    ])
    if (!mountedRef.current || epoch !== requestEpochRef.current) return

    if (nodesRes !== undefined && !nodesRes.ok) {
      setNodesError(formatWorkbenchError(nodesRes.error, t, 'wb.exec.loadFail'))
    } else {
      setNodesError(null)
      const nextNodes = Array.isArray(nodesRes?.nodes) ? nodesRes.nodes : []
      const nextDispatchable = nextNodes.filter((n) => n.online && n.remoteDispatchEnabled)
      setNodes(nextNodes)
      setSelectedNodeId((prev) => {
        const nextId = prev !== '' && nextDispatchable.some((n) => n.deviceId === prev)
          ? prev
          : (nextDispatchable[0]?.deviceId ?? '')
        if (nextId !== prev) setSelectedSessionId('')
        return nextId
      })
    }

    let schedOk = false
    let nextOwnedJobsCount = 0
    if (schedRes !== undefined && !schedRes.ok) {
      setSchedulesError(formatWorkbenchError(schedRes.error, t, 'wb.exec.loadFail'))
    } else {
      schedOk = schedRes !== undefined
      setSchedulesError(null)
      setSchedules(Array.isArray(schedRes?.schedules) ? schedRes.schedules : [])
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
      // Automatically follow escalated child run only when the currently focused active run transitions to handed_off.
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
          && activeObservedRunsRef.current?.has(run.id) === true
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
    if (runFilter === '' && schedOk && runsOk && nextOwnedJobsCount === 0 && nextOwnedServiceRunsCount === 0) {
      setHasAnyOwnedService(false)
    }
    setLoading(false)
  }, [bridge.connection, onFocusRun, onPendingApprovalsChange, runFilter, t])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll, syncEpoch])

  const hasActiveItems = approvals.length > 0
    || runs.some((r) => isActiveRunStatus(r.status))
    || ownedServiceRuns.some((r) => isActiveRunStatus(r.status))

  useEffect(() => {
    const intervalMs = hasActiveItems ? 8_000 : 15_000
    const timer = setInterval(() => {
      if (busy) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshAll()
    }, intervalMs)
    return () => { clearInterval(timer) }
  }, [busy, hasActiveItems, refreshAll])

  const loadRunDetail = useCallback(async (runId: string, opts?: { background?: boolean }) => {
    if (typeof bridge.connection.enterpriseRunDetail !== 'function') return
    const seqMap = detailRequestSeqRef.current
    const seq = (seqMap?.get(runId) ?? 0) + 1
    seqMap?.set(runId, seq)
    if (opts?.background !== true) {
      setRunDetails((prev) => {
        const existing = prev[runId]
        if (existing !== undefined && existing.error === undefined && !existing.loading) return prev
        return {
          ...prev,
          [runId]: {
            loading: true,
            ...(existing?.status !== undefined ? { status: existing.status } : {}),
            events: existing?.events ?? [],
          },
        }
      })
    }
    try {
      const res = await bridge.connection.enterpriseRunDetail(runId)
      if (!mountedRef.current || detailRequestSeqRef.current?.get(runId) !== seq) return
      if (!res.ok || res.detail === null || typeof res.detail !== 'object') {
        setRunDetails((prev) => ({ ...prev, [runId]: { loading: false, error: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), events: [] } }))
        return
      }
      const detail = res.detail as Record<string, unknown>
      const runObj = detail['run'] !== null && typeof detail['run'] === 'object' ? detail['run'] as Record<string, unknown> : detail
      const rawEvents = Array.isArray(detail['events']) ? detail['events'] : []
      const parsedEvents = rawEvents.map((ev) => {
        const rec = (ev !== null && typeof ev === 'object' ? ev : {}) as Record<string, unknown>
        return {
          ...(typeof rec['id'] === 'string' ? { id: rec['id'] } : {}),
          eventType: String(rec['event_type'] ?? rec['eventType'] ?? 'event'),
          severity: String(rec['severity'] ?? 'info'),
          ...(typeof rec['occurred_at'] === 'number' || typeof rec['occurred_at'] === 'string' ? { occurredAt: rec['occurred_at'] } : {}),
        }
      })
      const inputTokens = Number(runObj['input_tokens'] ?? runObj['inputTokens'] ?? 0)
      const outputTokens = Number(runObj['output_tokens'] ?? runObj['outputTokens'] ?? 0)
      const statusVal = typeof runObj['status'] === 'string' ? runObj['status'] : ''
      if (isActiveRunStatus(statusVal)) {
        activeObservedRunsRef.current?.add(runId)
      }
      setRunDetails((prev) => ({
        ...prev,
        [runId]: {
          loading: false,
          ...(statusVal !== '' ? { status: statusVal } : {}),
          inputTokens,
          outputTokens,
          events: parsedEvents,
        },
      }))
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
        && activeObservedRunsRef.current?.has(runId) === true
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
        [runId]: { loading: false, error: error instanceof Error ? error.message : String(error), events: [] },
      }))
    }
  }, [bridge.connection, onFocusRun, t])
  loadRunDetailRef.current = loadRunDetail

  useEffect(() => {
    if (focusedRunId === null || focusedRunId === '') return
    setExpandedRunIds((prev) => ({ ...prev, [focusedRunId]: true }))
    void loadRunDetail(focusedRunId)
  }, [focusedRunId, loadRunDetail])

  const focusedDetail = focusedRunId !== null && focusedRunId !== '' ? runDetails[focusedRunId] : undefined
  const focusedListStatus = focusedRunId !== null && focusedRunId !== ''
    ? runs.find((r) => r.id === focusedRunId)?.status
    : undefined
  const effectiveFocusedStatus = focusedListStatus ?? focusedDetail?.status
  const focusedHasDetailError = focusedDetail?.error !== undefined

  useEffect(() => {
    if (focusedRunId === null || focusedRunId === '') return
    if (focusedHasDetailError) return
    const isActive = effectiveFocusedStatus === undefined || isActiveRunStatus(effectiveFocusedStatus)
    if (!isActive) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void loadRunDetail(focusedRunId, { background: true })
    }, 5_000)
    return () => { clearInterval(timer) }
  }, [effectiveFocusedStatus, focusedHasDetailError, focusedRunId, loadRunDetail])

  const handleToggleRunDetail = async (runId: string) => {
    const nextOpen = expandedRunIds[runId] !== true
    setExpandedRunIds((prev) => ({ ...prev, [runId]: nextOpen }))
    if (!nextOpen) {
      if (focusedRunId === runId) onClearFocusedRun?.(runId)
      return
    }
    if (runDetails[runId] && !runDetails[runId].error) return
    await loadRunDetail(runId)
  }

  const handleToggleNodeSetting = async (patch: { allowRemoteDispatch?: boolean; computerNodeMode?: boolean }) => {
    if (typeof bridge.connection.setEnterpriseNodeMode !== 'function') return
    setBusy(true)
    try {
      const res = await bridge.connection.setEnterpriseNodeMode(patch)
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
      } else {
        if (res.restartRequired === true) setRestartRequired(true)
        await onRefreshStatus()
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleRestartNow = async () => {
    setBusy(true)
    try {
      const res = await bridge.connection.restart()
      if (!mountedRef.current) return
      if (!res.started && res.error) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleEmergencyStop = async () => {
    if (typeof bridge.connection.triggerEnterpriseEmergencyStop !== 'function') return
    setBusy(true)
    try {
      const res = await bridge.connection.triggerEnterpriseEmergencyStop()
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: formatWorkbenchError(res.error, t, 'wb.exec.opFail'), isError: true })
      } else {
        setNotice({ text: t('wb.exec.emergencyStopDone', { count: res.cancelled }), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.opFail'), isError: true })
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
    emergencyStop: () => Promise<void>
    cancelRun: (runId: string) => Promise<void>
    decide: (item: ApprovalItem, action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel') => Promise<void>
    busy: boolean
  }>({
    emergencyStop: handleEmergencyStop,
    cancelRun: handleCancelRun,
    decide: handleDecide,
    busy,
  })
  confirmHandlersRef.current = {
    emergencyStop: handleEmergencyStop,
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
        if (current.kind === 'emergency_stop') {
          await handlers.emergencyStop()
        } else if (current.kind === 'cancel_run') {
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

  const nodeById = new Map(nodes.map((n) => [n.deviceId, n]))
  const dispatchableNodes = nodes.filter((n) => n.online && n.remoteDispatchEnabled)
  const selectedNodeObj = nodeById.get(selectedNodeId)
  const selectedIsOnDemand = selectedNodeId === ON_DEMAND_CLOUD_NODE_ID || selectedNodeObj?.workspaceProvisioning === 'on_demand'
  const sessionsForSelectedNode = selectedIsOnDemand
    ? []
    : sessionsCatalog.filter((item) => selectedNodeId !== '' && item.deviceId === selectedNodeId)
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
    : pendingConfirm.kind === 'emergency_stop'
      ? t('wb.exec.confirmEmergencyTitle')
      : pendingConfirm.kind === 'cancel_run'
        ? t('wb.exec.confirmCancelRunTitle')
        : t('wb.exec.confirmTakeoverCancelTitle')
  const confirmModalDetail = pendingConfirm === null
    ? ''
    : pendingConfirm.kind === 'emergency_stop'
      ? t('wb.exec.confirmEmergencyDetail')
      : pendingConfirm.kind === 'cancel_run'
        ? t('wb.exec.confirmCancelRunDetail')
        : t('wb.exec.confirmTakeoverCancelDetail')

  return (
    <div className="dsh_wb_execStack">
      {notice !== null && (
        <div className={`dsh_wb_notice ${notice.isError ? 'is-err' : 'is-ok'}`} role={notice.isError ? 'alert' : 'status'}>
          {notice.text}
        </div>
      )}

      {restartRequired && isDesktop && (
        <div className="dsh_wb_notice is-warn dsh_wb_restartNotice" role="status">
          <span>{t('wb.exec.restartRequired')}</span>
          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleRestartNow() }}>
            {t('set.restartNow')}
          </button>
        </div>
      )}

      {shortcutRegistrationFailed && (
        <div className="dsh_wb_notice is-warn" role="status">
          {t('wb.exec.shortcutRegisterWarn', { shortcut: formatShortcutForDisplay(status.emergencyStopShortcut ?? DEFAULT_SHORTCUT) })}
        </div>
      )}

      {/* Pending approvals & human takeover take top priority when non-empty */}
      {approvals.length > 0 && approvalsSection}

      {/* 1. Online computer nodes strip & local desktop settings */}
      <section className="dsh_wb_card">
        <div className="dsh_wb_flatRow">
          <h2 className="dsh_wb_subhead">{t('wb.exec.nodesTitle')}</h2>
          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void refreshAll() }}>
            {t('wb.refresh')}
          </button>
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
                    {node.online ? t('wb.exec.nodeOnline') : t('wb.exec.nodeOffline')}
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

        {isDesktop && typeof bridge.connection.setEnterpriseNodeMode === 'function' && (
          <>
            <div className="dsh_wb_sectionDivider" />
            <h3 className="dsh_wb_subhead">{t('wb.exec.desktopToggleTitle')}</h3>
            <div className="dsh_wb_execSwitchList">
              <div className="dsh_wb_execSwitchRow">
                <div className="dsh_wb_execSwitchMain">
                  <label className="dsh_wb_execSwitchTitle" htmlFor="dsh-wb-remote-dispatch">
                    {t('wb.exec.allowRemoteDispatchLabel')}
                  </label>
                </div>
                <button
                  id="dsh-wb-remote-dispatch"
                  type="button"
                  role="switch"
                  aria-checked={status.allowRemoteDispatch === true ? 'true' : 'false'}
                  className="dsh_wb_toggle"
                  disabled={busy}
                  onClick={() => { void handleToggleNodeSetting({ allowRemoteDispatch: status.allowRemoteDispatch !== true }) }}
                />
              </div>
              <div className="dsh_wb_execSwitchRow">
                <div className="dsh_wb_execSwitchMain">
                  <label className="dsh_wb_execSwitchTitle" htmlFor="dsh-wb-node-mode">
                    {t('wb.exec.computerNodeModeLabel')}
                  </label>
                  <div className="dsh_wb_execSwitchDesc">{t('wb.exec.nodeModeHint')}</div>
                </div>
                <button
                  id="dsh-wb-node-mode"
                  type="button"
                  role="switch"
                  aria-checked={status.computerNodeMode === true ? 'true' : 'false'}
                  className="dsh_wb_toggle"
                  disabled={busy}
                  onClick={() => { void handleToggleNodeSetting({ computerNodeMode: status.computerNodeMode !== true }) }}
                />
              </div>
            </div>
            <div className="dsh_wb_actionRow">
              <button
                type="button"
                className="dsh_wb_btn is-danger"
                disabled={busy}
                onClick={() => { setPendingConfirm({ kind: 'emergency_stop' }) }}
              >
                {t('wb.exec.emergencyStopBtn')}
              </button>
              <span className="dsh_wb_caption dsh_wb_captionFlat">
                {t('wb.exec.emergencyStopHint', { shortcut: formatShortcutForDisplay(status.emergencyStopShortcut ?? DEFAULT_SHORTCUT) })}
              </span>
            </div>
          </>
        )}
      </section>

      {/* 2. Remote dispatch form */}
      <section className="dsh_wb_card">
        <h2 className="dsh_wb_subhead">{t('wb.exec.dispatchTitle')}</h2>
        <div className="dsh_wb_execFormGrid">
          <div className="dsh_wb_fieldCol">
            <label htmlFor="dsh-wb-dispatch-node">{t('wb.exec.dispatchNodeLabel')}</label>
            <select
              id="dsh-wb-dispatch-node"
              className="dsh_wb_execSelect"
              value={selectedNodeId}
              disabled={busy || dispatchableNodes.length === 0}
              onChange={(e) => {
                setSelectedNodeId(e.target.value)
                setSelectedSessionId('')
              }}
            >
              {dispatchableNodes.length === 0 ? (
                <option value="">{t('wb.exec.nodesEmpty')}</option>
              ) : (
                dispatchableNodes.map((node) => (
                  <option key={node.deviceId} value={node.deviceId}>
                    {isOnDemandCloudNode(node)
                      ? formatNodeDisplayName(node, t)
                      : `${node.hostname} (${formatNodeKindLabel(node, t)})`}
                  </option>
                ))
              )}
            </select>
          </div>
          <div className="dsh_wb_fieldCol">
            <label htmlFor="dsh-wb-dispatch-session">{t('wb.exec.dispatchSessionLabel')}</label>
            <select
              id="dsh-wb-dispatch-session"
              className="dsh_wb_execSelect"
              value={effectiveSessionId}
              disabled={busy || selectedIsOnDemand}
              onChange={(e) => { setSelectedSessionId(e.target.value) }}
            >
              <option value="">{t('wb.exec.dispatchSessionNone')}</option>
              {sessionsForSelectedNode.map((item) => {
                const sid = item.dshSessionId ?? item.sessionId ?? ''
                if (sid === '') return null
                return (
                  <option key={`${item.deviceId}:${sid}`} value={sid}>
                    {formatSessionDisplayTitle(item.title, sid, t)}
                  </option>
                )
              })}
            </select>
          </div>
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

      {/* 3. Pending approvals section (when empty, keep in normal order) */}
      {approvals.length === 0 && approvalsSection}

      {/* 4. Personal schedules */}
      <section className="dsh_wb_card">
        <h2 className="dsh_wb_subhead">{t('wb.exec.schedulesTitle')}</h2>
        {!loading && schedulesError !== null && schedules.length > 0 && renderErrorBar(schedulesError)}
        {loading ? (
          renderSkeletonRows(1)
        ) : schedulesError !== null && schedules.length === 0 ? (
          renderErrorBar(schedulesError)
        ) : schedules.length === 0 ? (
          <p className="dsh_wb_caption">{t('wb.exec.schedulesEmpty')}</p>
        ) : (
          <div className="dsh_wb_execRunList">
            {schedules.map((job) => {
              const expr = job.scheduleExpr ?? job.schedule_expr ?? ''
              const kind = job.scheduleKind ?? job.schedule_kind ?? ''
              const tz = job.timeZone ?? job.time_zone ?? ''
              const enabled = job.enabled === true || job.enabled === 1 || job.status === 'active'
              const targetDev = job.targetDeviceId ?? job.target_device_id ?? null
              const targetName = targetDev !== null ? (nodeById.get(targetDev)?.hostname ?? targetDev) : null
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
                    {targetName !== null && <span>· {targetName}</span>}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 5. Personal runs list */}
      <section className="dsh_wb_card">
        <div className="dsh_wb_flatRow">
          <h2 className="dsh_wb_subhead">{t('wb.exec.runsTitle')}</h2>
          <select
            className="dsh_wb_execSelect dsh_wb_execSelectCompact"
            aria-label={t('wb.exec.runsTitle')}
            value={runFilter}
            onChange={(e) => { setRunFilter(e.target.value) }}
          >
            <option value="">{t('wb.filter.all')}</option>
            <option value="queued">{t('wb.exec.status.queued')}</option>
            <option value="leased">{t('wb.exec.status.leased')}</option>
            <option value="running">{t('wb.exec.status.running')}</option>
            <option value="awaiting_approval">{t('wb.exec.status.awaiting_approval')}</option>
            <option value="awaiting_takeover">{t('wb.exec.status.awaiting_takeover')}</option>
            <option value="succeeded">{t('wb.exec.status.succeeded')}</option>
            <option value="failed">{t('wb.exec.status.failed')}</option>
            <option value="cancelled">{t('wb.exec.status.cancelled')}</option>
            <option value="timed_out">{t('wb.exec.status.timed_out')}</option>
            <option value="handed_off">{t('wb.exec.status.handed_off')}</option>
          </select>
        </div>
        {!loading && runsError !== null && runs.length > 0 && renderErrorBar(runsError)}
        {loading ? (
          renderSkeletonRows(2)
        ) : runsError !== null && runs.length === 0 ? (
          renderErrorBar(runsError)
        ) : runs.length === 0 ? (
          runFilter !== '' ? (
            <div className="dsh_wb_execEmptyRow">
              <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.runsFilterEmpty')}</p>
              <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { setRunFilter('') }}>
                {t('wb.exec.resetFilter')}
              </button>
            </div>
          ) : (
            <p className="dsh_wb_caption">{t('wb.exec.runsEmpty')}</p>
          )
        ) : (
          <div className="dsh_wb_execRunList">
            {runs.map((run) => {
              const canCancel = run.status === 'queued'
                || run.status === 'leased'
                || run.status === 'running'
                || run.status === 'awaiting_approval'
                || run.status === 'awaiting_takeover'
              const rawTrigger = run.triggerKind ?? run.trigger_kind ?? ''
              const runTarget = run.deviceName
                ?? run.targetDeviceId
                ?? run.target_device_id
                ?? run.deviceId
                ?? run.device_id
                ?? (rawTrigger !== '' ? formatTriggerKind(rawTrigger, t) : '')
              const runError = run.errorSummary ?? run.error_summary ?? null
              const parentRunId = run.parentRunId ?? run.parent_run_id ?? null
              const handedOffToRunId = run.handedOffToRunId ?? run.handed_off_to_run_id ?? null
              const diagLabel = run.status === 'queued' ? formatQueueDiag(run.queueDiagnostic, t) : null
              const safeArtifacts = (run.artifacts ?? []).filter(isSafeArtifact)
              const runCardError = cardErrors[run.id]
              return (
                <div key={run.id} className="dsh_wb_execRunRow">
                  <div className="dsh_wb_flatRow">
                    <span className="dsh_wb_execItemTitle">{run.prompt}</span>
                    <span className={`dsh_wb_tag ${runStatusTone(run.status)}`}>{formatRunStatus(run.status, t)}</span>
                    {diagLabel !== null && <span className="dsh_wb_tag is-warn">{diagLabel}</span>}
                  </div>
                  <div className="dsh_wb_execMetaRow">
                    {runTarget !== '' && <span>{runTarget}</span>}
                    {runError !== null && runError !== '' && <span>· {runError}</span>}
                    {parentRunId !== null && parentRunId !== '' && (
                      <>
                        <span>· {t('wb.exec.parentRunLabel', { id: parentRunId })}</span>
                        <button
                          type="button"
                          className="dsh_wb_btn is-ghost"
                          onClick={() => {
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
                    {typeof bridge.connection.enterpriseRunDetail === 'function' && (
                      <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleToggleRunDetail(run.id) }}>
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
                  {expandedRunIds[run.id] && (
                    <div className="dsh_wb_execDetailBox">
                      {runDetails[run.id]?.loading ? (
                        <div
                          className="dsh_wb_execSkeletonGroup"
                          aria-busy="true"
                          aria-label={t('wb.exec.runDetailLoading')}
                        >
                          <div className="dsh_wb_execSkeletonLine" />
                          <div className="dsh_wb_execSkeletonLine is-short" />
                        </div>
                      ) : runDetails[run.id]?.error ? (
                        <div className="dsh_wb_execErrorRow">
                          <span className="dsh_wb_caption is-err" role="alert">{runDetails[run.id]?.error}</span>
                          <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void loadRunDetail(run.id) }}>
                            {t('wb.exec.retryBtn')}
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="dsh_wb_execMetaRow">
                            <span>{t('wb.exec.runDetailTokens', {
                              input: runDetails[run.id]?.inputTokens ?? 0,
                              output: runDetails[run.id]?.outputTokens ?? 0,
                            })}</span>
                          </div>
                          {(runDetails[run.id]?.events.length ?? 0) === 0 ? (
                            <span className="dsh_wb_caption">{t('wb.exec.runDetailEmpty')}</span>
                          ) : (
                            runDetails[run.id]?.events.slice(-20).map((ev, idx) => (
                              <div key={ev.id ?? `${run.id}-ev-${String(idx)}`} className="dsh_wb_execEventRow">
                                <span className="dsh_wb_mono">{ev.eventType}</span>
                                <span>{formatEventSeverity(ev.severity, t)}</span>
                              </div>
                            ))
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 6. Owned service-account schedules & runs (visible only to assigned service-account owners) */}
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
          ) : ownedServiceRuns.length === 0 ? (
            runFilter !== '' ? (
              <div className="dsh_wb_execEmptyRow">
                <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.runsFilterEmpty')}</p>
                <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { setRunFilter('') }}>
                  {t('wb.exec.resetFilter')}
                </button>
              </div>
            ) : (
              <p className="dsh_wb_caption">{t('wb.exec.runsEmpty')}</p>
            )
          ) : (
            <div className="dsh_wb_execRunList">
              {ownedServiceRuns.map((run) => {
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
                        <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleToggleRunDetail(run.id) }}>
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
                    {expandedRunIds[run.id] && (
                      <div className="dsh_wb_execDetailBox">
                        {runDetails[run.id]?.loading ? (
                          <div className="dsh_wb_execSkeletonGroup" aria-busy="true" aria-label={t('wb.exec.runDetailLoading')}>
                            <div className="dsh_wb_execSkeletonLine" />
                            <div className="dsh_wb_execSkeletonLine is-short" />
                          </div>
                        ) : runDetails[run.id]?.error ? (
                          <div className="dsh_wb_execErrorRow">
                            <span className="dsh_wb_caption is-err" role="alert">{runDetails[run.id]?.error}</span>
                            <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void loadRunDetail(run.id) }}>
                              {t('wb.exec.retryBtn')}
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="dsh_wb_execMetaRow">
                              <span>{t('wb.exec.runDetailTokens', {
                                input: runDetails[run.id]?.inputTokens ?? 0,
                                output: runDetails[run.id]?.outputTokens ?? 0,
                              })}</span>
                            </div>
                            {(runDetails[run.id]?.events.length ?? 0) === 0 ? (
                              <span className="dsh_wb_caption">{t('wb.exec.runDetailEmpty')}</span>
                            ) : (
                              runDetails[run.id]?.events.slice(-20).map((ev, idx) => (
                                <div key={ev.id ?? `${run.id}-ev-${String(idx)}`} className="dsh_wb_execEventRow">
                                  <span className="dsh_wb_mono">{ev.eventType}</span>
                                  <span>{formatEventSeverity(ev.severity, t)}</span>
                                </div>
                              ))
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}

      {status.enterprise?.mode === 'server' && status.enterprise.user !== undefined && (
        <PersonalImSection bridge={bridge} t={t} />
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
