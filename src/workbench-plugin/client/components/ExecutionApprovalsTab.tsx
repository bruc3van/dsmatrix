import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ApprovalItem,
  ComputerNodeItem,
  ConnectionStatus,
  CrossDeviceSessionItem,
  DesktopBridge,
  MemberRunArtifactItem,
  MemberRunItem,
  PersonalScheduleItem,
  TranslateFn,
} from '../types.ts'

export interface ExecutionApprovalsTabProps {
  status: ConnectionStatus
  sessionsCatalog: CrossDeviceSessionItem[]
  syncEpoch?: number
  t: TranslateFn
  bridge: DesktopBridge
  onRefreshStatus: () => Promise<void>
  onPendingApprovalsChange?: (count: number) => void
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

export function ExecutionApprovalsTab({
  status,
  sessionsCatalog,
  syncEpoch = 0,
  t,
  bridge,
  onRefreshStatus,
  onPendingApprovalsChange,
}: ExecutionApprovalsTabProps) {
  const isDesktop = status.runtimeEnvironment !== 'web_cli' && status.runtimeEnvironment !== 'web_managed'
  const [nodes, setNodes] = useState<ComputerNodeItem[]>([])
  const [schedules, setSchedules] = useState<PersonalScheduleItem[]>([])
  const [approvals, setApprovals] = useState<ApprovalItem[]>([])
  const [runs, setRuns] = useState<MemberRunItem[]>([])
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({})
  const [runDetails, setRunDetails] = useState<Record<string, { loading: boolean; error?: string; inputTokens?: number; outputTokens?: number; events: Array<{ id?: string; eventType: string; severity: string; occurredAt?: string | number }> }>>({})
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

  const mountedRef = useRef<boolean>(true)
  const requestEpochRef = useRef<number>(0)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const refreshAll = useCallback(async () => {
    const epoch = (requestEpochRef.current ?? 0) + 1
    requestEpochRef.current = epoch
    const [nodesRes, schedRes, appRes, runsRes] = await Promise.all([
      bridge.connection.enterpriseComputerNodes?.().catch(() => ({ ok: false, nodes: [] })),
      bridge.connection.enterpriseSchedules?.().catch(() => ({ ok: false, schedules: [] })),
      bridge.connection.enterpriseApprovals?.('pending').catch(() => ({ ok: false, approvals: [] })),
      bridge.connection.enterpriseRuns?.(runFilter || undefined).catch(() => ({ ok: false, runs: [] })),
    ])
    if (!mountedRef.current || epoch !== requestEpochRef.current) return
    const nextNodes = Array.isArray(nodesRes?.nodes) ? nodesRes.nodes : []
    const nextDispatchable = nextNodes.filter((n) => n.online && n.remoteDispatchEnabled)
    setNodes(nextNodes)
    setSelectedNodeId((prev) => {
      if (prev !== '' && nextDispatchable.some((n) => n.deviceId === prev)) return prev
      return nextDispatchable[0]?.deviceId ?? ''
    })
    setSchedules(Array.isArray(schedRes?.schedules) ? schedRes.schedules : [])
    const nextApprovals = Array.isArray(appRes?.approvals) ? appRes.approvals : []
    setApprovals(nextApprovals)
    onPendingApprovalsChange?.(nextApprovals.length)
    setRuns(Array.isArray(runsRes?.runs) ? runsRes.runs : [])
    setLoading(false)
  }, [bridge.connection, onPendingApprovalsChange, runFilter])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll, syncEpoch])

  const hasActiveItems = approvals.length > 0 || runs.some((r) =>
    r.status === 'queued' || r.status === 'leased' || r.status === 'running' || r.status === 'awaiting_approval' || r.status === 'awaiting_takeover')

  useEffect(() => {
    const intervalMs = hasActiveItems ? 8_000 : 15_000
    const timer = setInterval(() => {
      if (busy) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshAll()
    }, intervalMs)
    return () => { clearInterval(timer) }
  }, [busy, hasActiveItems, refreshAll])

  const handleToggleRunDetail = async (runId: string) => {
    const nextOpen = expandedRunIds[runId] !== true
    setExpandedRunIds((prev) => ({ ...prev, [runId]: nextOpen }))
    if (!nextOpen || typeof bridge.connection.enterpriseRunDetail !== 'function') return
    if (runDetails[runId] && !runDetails[runId].error) return
    setRunDetails((prev) => ({ ...prev, [runId]: { loading: true, events: [] } }))
    try {
      const res = await bridge.connection.enterpriseRunDetail(runId)
      if (!mountedRef.current) return
      if (!res.ok || res.detail === null || typeof res.detail !== 'object') {
        setRunDetails((prev) => ({ ...prev, [runId]: { loading: false, error: res.error ?? t('wb.exec.opFail'), events: [] } }))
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
      setRunDetails((prev) => ({
        ...prev,
        [runId]: { loading: false, inputTokens, outputTokens, events: parsedEvents },
      }))
    } catch (error) {
      if (!mountedRef.current) return
      setRunDetails((prev) => ({
        ...prev,
        [runId]: { loading: false, error: error instanceof Error ? error.message : String(error), events: [] },
      }))
    }
  }

  const handleToggleNodeSetting = async (patch: { allowRemoteDispatch?: boolean; computerNodeMode?: boolean }) => {
    if (typeof bridge.connection.setEnterpriseNodeMode !== 'function') return
    setBusy(true)
    try {
      const res = await bridge.connection.setEnterpriseNodeMode(patch)
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: res.error ?? t('wb.exec.opFail'), isError: true })
      } else {
        if (res.restartRequired === true) setRestartRequired(true)
        await onRefreshStatus()
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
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
        setNotice({ text: res.error, isError: true })
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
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
        setNotice({ text: res.error ?? t('wb.exec.opFail'), isError: true })
      } else {
        setNotice({ text: t('wb.exec.emergencyStopDone', { count: res.cancelled }), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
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
    setBusy(true)
    setNotice(null)
    try {
      const res = await bridge.connection.createEnterpriseRun({
        targetDeviceId,
        prompt,
        ...(selectedSessionId !== '' ? { dshSessionId: selectedSessionId } : {}),
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: res.error ?? t('wb.exec.opFail'), isError: true })
      } else {
        setPromptText('')
        setNotice({ text: t('wb.exec.dispatchOk'), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const toggleQuestionOption = (approvalId: string, questionId: string, optionLabel: string, multiSelect: boolean) => {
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
      const drafts = answersByApproval[item.id] ?? {}
      answers = questions.map((q) => {
        const d = drafts[q.id] ?? { selected: [], custom: '' }
        const custom = d.custom.trim()
        return {
          id: q.id,
          selected: d.selected,
          ...(custom !== '' ? { custom } : {}),
        }
      })
      const missingAnswer = answers.some((a) => a.selected.length === 0 && (a.custom === undefined || a.custom === ''))
      if (missingAnswer && (note === undefined || note === '')) {
        setNotice({ text: t('wb.exec.answerRequired'), isError: true })
        return
      }
    }
    setBusy(true)
    try {
      const res = await bridge.connection.decideEnterpriseApproval(item.id, {
        action,
        ...(note !== undefined && note !== '' ? { note } : {}),
        ...(answers !== undefined ? { answers } : {}),
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: res.error ?? t('wb.exec.opFail'), isError: true })
      } else {
        setNotice({ text: t('wb.exec.decidedOk'), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleLoadScreenshot = async (approvalId: string) => {
    if (typeof bridge.connection.enterpriseApprovalScreenshot !== 'function') return
    try {
      const res = await bridge.connection.enterpriseApprovalScreenshot(approvalId)
      if (!mountedRef.current) return
      if (res.ok && typeof res.dataUrl === 'string') {
        setScreenshots((prev) => ({ ...prev, [approvalId]: res.dataUrl as string }))
      } else {
        setNotice({ text: res.error ?? t('wb.exec.screenshotFail'), isError: true })
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
    }
  }

  const handleOpenVnc = async (approvalId: string) => {
    if (typeof bridge.connection.openEnterpriseTakeoverVnc !== 'function') return
    setBusy(true)
    try {
      const res = await bridge.connection.openEnterpriseTakeoverVnc(approvalId)
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: res.error ?? t('wb.exec.opFail'), isError: true })
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleDownloadArtifact = async (art: MemberRunArtifactItem) => {
    if (!isSafeArtifact(art) || typeof bridge.connection.downloadEnterpriseRunArtifact !== 'function') return
    setBusy(true)
    try {
      const res = await bridge.connection.downloadEnterpriseRunArtifact(art.id, art.relPath)
      if (!mountedRef.current) return
      if (res.cancelled === true) return
      if (!res.ok) {
        setNotice({ text: res.error ?? t('wb.exec.opFail'), isError: true })
      } else {
        setNotice({ text: t('wb.exec.artifactSaved', { name: art.relPath }), isError: false })
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleCancelRun = async (runId: string) => {
    if (typeof bridge.connection.cancelEnterpriseRun !== 'function') return
    setBusy(true)
    try {
      const res = await bridge.connection.cancelEnterpriseRun(runId)
      if (!mountedRef.current) return
      if (!res.ok) {
        setNotice({ text: res.error ?? t('wb.exec.opFail'), isError: true })
      } else {
        setNotice({ text: t('wb.exec.runCancelled'), isError: false })
        await refreshAll()
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: error instanceof Error ? error.message : String(error), isError: true })
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const nodeById = new Map(nodes.map((n) => [n.deviceId, n]))
  const dispatchableNodes = nodes.filter((n) => n.online && n.remoteDispatchEnabled)
  const shortcutRegistrationFailed = isDesktop
    && (status.allowRemoteDispatch === true || status.computerNodeMode === true)
    && status.emergencyStopShortcutRegistered === false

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
          {t('wb.exec.shortcutRegisterWarn', { shortcut: status.emergencyStopShortcut ?? DEFAULT_SHORTCUT })}
        </div>
      )}

      {/* 1. Online computer nodes strip & local desktop settings */}
      <section className="dsh_wb_card">
        <div className="dsh_wb_cardSection">
          <div className="dsh_wb_flatRow">
            <h2 className="dsh_wb_subhead">{t('wb.exec.nodesTitle')}</h2>
            <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void refreshAll() }}>
              {t('wb.refresh')}
            </button>
          </div>
          {loading ? (
            <div className="dsh_wb_execSkeletonList" aria-busy="true">
              <div className="dsh_wb_execSkeleton" />
              <div className="dsh_wb_execSkeleton" />
            </div>
          ) : nodes.length === 0 ? (
            <p className="dsh_wb_caption">{t('wb.exec.nodesEmpty')}</p>
          ) : (
            <div className="dsh_wb_execNodeGrid">
              {nodes.map((node) => (
                <div key={node.deviceId} className="dsh_wb_execNodeCard">
                  <div className="dsh_wb_execNodeHead">
                    <span className="dsh_wb_execNodeName">{node.hostname}</span>
                    <span className={`dsh_wb_tag ${node.online ? 'is-ok' : ''}`}>
                      {node.online ? t('wb.exec.nodeOnline') : t('wb.exec.nodeOffline')}
                    </span>
                  </div>
                  <div className="dsh_wb_execMetaRow">
                    <span>{node.workspaceKind === 'virtual_desktop' ? t('wb.exec.nodeVirtualDesktop') : t('wb.exec.nodePhysical')}</span>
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
              <p className="dsh_wb_caption">{t('wb.exec.nodeModeHint')}</p>
              <div className="dsh_wb_execSwitchList">
                <div className="dsh_wb_flatRow">
                  <label className="dsh_wb_caption dsh_wb_captionFlat" htmlFor="dsh-wb-remote-dispatch">
                    {t('wb.exec.allowRemoteDispatchLabel')}
                  </label>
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
                <div className="dsh_wb_flatRow">
                  <label className="dsh_wb_caption dsh_wb_captionFlat" htmlFor="dsh-wb-node-mode">
                    {t('wb.exec.computerNodeModeLabel')}
                  </label>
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
                <button type="button" className="dsh_wb_btn is-danger" disabled={busy} onClick={() => { void handleEmergencyStop() }}>
                  {t('wb.exec.emergencyStopBtn')}
                </button>
                <span className="dsh_wb_caption dsh_wb_captionFlat">
                  {t('wb.exec.emergencyStopHint', { shortcut: status.emergencyStopShortcut ?? DEFAULT_SHORTCUT })}
                </span>
              </div>
            </>
          )}
        </div>
      </section>

      {/* 2. Remote dispatch form */}
      <section className="dsh_wb_card">
        <div className="dsh_wb_cardSection">
          <h2 className="dsh_wb_subhead">{t('wb.exec.dispatchTitle')}</h2>
          <div className="dsh_wb_execFormGrid">
            <div>
              <label className="dsh_wb_caption dsh_wb_captionLeadSm" htmlFor="dsh-wb-dispatch-node">
                {t('wb.exec.dispatchNodeLabel')}
              </label>
              <select
                id="dsh-wb-dispatch-node"
                className="dsh_wb_execSelect"
                value={selectedNodeId}
                disabled={busy || dispatchableNodes.length === 0}
                onChange={(e) => { setSelectedNodeId(e.target.value) }}
              >
                {dispatchableNodes.length === 0 ? (
                  <option value="">{t('wb.exec.nodesEmpty')}</option>
                ) : (
                  dispatchableNodes.map((node) => (
                    <option key={node.deviceId} value={node.deviceId}>
                      {node.hostname} ({node.workspaceKind === 'virtual_desktop' ? t('wb.exec.nodeVirtualDesktop') : t('wb.exec.nodePhysical')})
                    </option>
                  ))
                )}
              </select>
            </div>
            <div>
              <label className="dsh_wb_caption dsh_wb_captionLeadSm" htmlFor="dsh-wb-dispatch-session">
                {t('wb.exec.dispatchSessionLabel')}
              </label>
              <select
                id="dsh-wb-dispatch-session"
                className="dsh_wb_execSelect"
                value={selectedSessionId}
                disabled={busy}
                onChange={(e) => { setSelectedSessionId(e.target.value) }}
              >
                <option value="">{t('wb.exec.dispatchSessionNone')}</option>
                {sessionsCatalog.map((item) => {
                  const sid = item.dshSessionId ?? item.sessionId ?? ''
                  if (sid === '') return null
                  return (
                    <option key={`${item.deviceId}:${sid}`} value={sid}>
                      {item.title}
                    </option>
                  )
                })}
              </select>
            </div>
          </div>
          <div className="dsh_wb_fieldRow dsh_wb_fieldRowFull">
            <textarea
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
        </div>
      </section>

      {/* 3. Pending approvals & human takeover cards */}
      <section className="dsh_wb_card">
        <div className="dsh_wb_cardSection">
          <h2 className="dsh_wb_subhead">{t('wb.exec.approvalsTitle')}</h2>
          {loading ? (
            <div className="dsh_wb_execSkeletonList" aria-busy="true">
              <div className="dsh_wb_execSkeleton" />
            </div>
          ) : approvals.length === 0 ? (
            <p className="dsh_wb_caption">{t('wb.exec.approvalsEmpty')}</p>
          ) : (
            approvals.map((item) => {
              const targetNode = item.deviceId !== null ? nodeById.get(item.deviceId) : undefined
              const isCloudVncTakeover = item.kind === 'desktop_takeover'
                && item.deviceId !== null
                && item.canOpenVnc !== false
                && (item.vncAvailable === true || targetNode?.vncAvailable === true)
              const shotUrl = screenshots[item.id]
              const questions = item.kind === 'user_question' ? parseApprovalQuestions(item.payload) : []
              const isApprovalQuestion = questions.length > 0 && questions.every((q) => q.isApprovalIntent)
              const canDecideItem = item.canDecide !== false
              return (
                <div key={item.id} className="dsh_wb_execApprovalCard">
                  <div className="dsh_wb_flatRow">
                    <span className={`dsh_wb_tag ${item.kind === 'desktop_takeover' ? 'is-warn' : ''}`}>
                      {t(`wb.exec.kind.${item.kind}`)}
                    </span>
                    {item.toolName !== null && <span className="dsh_wb_caption dsh_wb_captionFlat">{item.toolName}</span>}
                  </div>
                  <p className="dsh_wb_caption dsh_wb_captionFlat">{item.reason}</p>
                  {questions.length > 0 ? (
                    <div className="dsh_wb_execQuestions">
                      {questions.map((q) => {
                        const draft = answersByApproval[item.id]?.[q.id] ?? { selected: [], custom: '' }
                        return (
                          <div key={q.id} className="dsh_wb_execQuestionBlock">
                            <div className="dsh_wb_execNodeName">{q.question}</div>
                            {q.detail !== undefined && (
                              <p className="dsh_wb_caption dsh_wb_captionFlat">{q.detail}</p>
                            )}
                            {!q.isApprovalIntent && q.options.length > 0 && (
                              <div className="dsh_wb_checks">
                                {q.options.map((opt) => {
                                  const selected = draft.selected.includes(opt.label)
                                  return (
                                    <button
                                      key={opt.label}
                                      type="button"
                                      className={`dsh_wb_check ${selected ? 'is-selected' : ''}`}
                                      disabled={busy || !canDecideItem}
                                      onClick={() => { toggleQuestionOption(item.id, q.id, opt.label, q.multiSelect) }}
                                    >
                                      {opt.label}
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
                  ) : Object.keys(item.payload).length > 0 ? (
                    <pre className="dsh_wb_execPayload">{JSON.stringify(item.payload, null, 2)}</pre>
                  ) : null}
                  {item.screenshotSha256 !== null && (
                    shotUrl !== undefined ? (
                      <img className="dsh_wb_execShot" src={shotUrl} alt={t('wb.exec.screenshotAlt')} />
                    ) : (
                      <div className="dsh_wb_actionRow">
                        <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleLoadScreenshot(item.id) }}>
                          {t('wb.exec.loadScreenshot')}
                        </button>
                      </div>
                    )
                  )}
                  {item.kind === 'desktop_takeover' && !isCloudVncTakeover && (
                    <p className="dsh_wb_caption dsh_wb_captionFlat">{t('wb.exec.physicalTakeoverHint')}</p>
                  )}
                  {canDecideItem && (
                    <>
                      <div className="dsh_wb_fieldRow dsh_wb_fieldRowFull">
                        <input
                          type="text"
                          className="dsh_wb_input"
                          placeholder={t('wb.exec.notePlaceholder')}
                          value={notesByApproval[item.id] ?? ''}
                          disabled={busy}
                          onChange={(e) => { setNotesByApproval((prev) => ({ ...prev, [item.id]: e.target.value })) }}
                        />
                      </div>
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
                            <button type="button" className="dsh_wb_btn is-danger" disabled={busy} onClick={() => { void handleDecide(item, 'cancel') }}>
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
            })
          )}
        </div>
      </section>

      {/* 4. Personal schedules */}
      <section className="dsh_wb_card">
        <div className="dsh_wb_cardSection">
          <h2 className="dsh_wb_subhead">{t('wb.exec.schedulesTitle')}</h2>
          {loading ? (
            <div className="dsh_wb_execSkeletonList" aria-busy="true">
              <div className="dsh_wb_execSkeleton" />
            </div>
          ) : schedules.length === 0 ? (
            <p className="dsh_wb_caption">{t('wb.exec.schedulesEmpty')}</p>
          ) : (
            schedules.map((job) => {
              const expr = job.scheduleExpr ?? job.schedule_expr ?? ''
              const kind = job.scheduleKind ?? job.schedule_kind ?? ''
              const tz = job.timeZone ?? job.time_zone ?? ''
              const enabled = job.enabled === true || job.enabled === 1 || job.status === 'active'
              const targetDev = job.targetDeviceId ?? job.target_device_id ?? null
              const targetName = targetDev !== null ? (nodeById.get(targetDev)?.hostname ?? targetDev) : null
              return (
                <div key={job.id} className="dsh_wb_execRunRow">
                  <div className="dsh_wb_flatRow">
                    <span className="dsh_wb_execNodeName">{job.name}</span>
                    <span className={`dsh_wb_tag ${enabled ? 'is-ok' : ''}`}>
                      {enabled ? t('wb.exec.scheduleEnabled') : t('wb.exec.schedulePaused')}
                    </span>
                  </div>
                  <div className="dsh_wb_execMetaRow">
                    {kind !== '' && <span>{kind}</span>}
                    {expr !== '' && <span className="dsh_wb_mono">{expr}</span>}
                    {tz !== '' && <span>· {tz}</span>}
                    {targetName !== null && <span>· {targetName}</span>}
                  </div>
                </div>
              )
            })
          )}
        </div>
      </section>

      {/* 5. Personal runs list */}
      <section className="dsh_wb_card">
        <div className="dsh_wb_cardSection">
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
            </select>
          </div>
          {loading ? (
            <div className="dsh_wb_execSkeletonList" aria-busy="true">
              <div className="dsh_wb_execSkeleton" />
              <div className="dsh_wb_execSkeleton" />
            </div>
          ) : runs.length === 0 ? (
            <p className="dsh_wb_caption">{t('wb.exec.runsEmpty')}</p>
          ) : (
            runs.map((run) => {
              const canCancel = run.status === 'queued'
                || run.status === 'leased'
                || run.status === 'running'
                || run.status === 'awaiting_approval'
                || run.status === 'awaiting_takeover'
              const runTarget = run.deviceName
                ?? run.targetDeviceId
                ?? run.target_device_id
                ?? run.deviceId
                ?? run.device_id
                ?? run.triggerKind
                ?? run.trigger_kind
                ?? ''
              const runError = run.errorSummary ?? run.error_summary ?? null
              const safeArtifacts = (run.artifacts ?? []).filter(isSafeArtifact)
              return (
                <div key={run.id} className="dsh_wb_execRunRow">
                  <div className="dsh_wb_flatRow">
                    <span className="dsh_wb_execNodeName">{run.prompt}</span>
                    <span className={`dsh_wb_tag ${runStatusTone(run.status)}`}>{formatRunStatus(run.status, t)}</span>
                  </div>
                  <div className="dsh_wb_execMetaRow">
                    {runTarget !== '' && <span>{runTarget}</span>}
                    {runError !== null && runError !== '' && <span>· {runError}</span>}
                  </div>
                  <div className="dsh_wb_actionRow">
                    {typeof bridge.connection.enterpriseRunDetail === 'function' && (
                      <button type="button" className="dsh_wb_btn" disabled={busy} onClick={() => { void handleToggleRunDetail(run.id) }}>
                        {expandedRunIds[run.id] ? t('wb.exec.runDetailHide') : t('wb.exec.runDetailShow')}
                      </button>
                    )}
                    {canCancel && (
                      <button type="button" className="dsh_wb_btn is-danger" disabled={busy} onClick={() => { void handleCancelRun(run.id) }}>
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
                          onClick={() => { void handleDownloadArtifact(art) }}
                        >
                          {t('wb.exec.runArtifacts')}: {art.relPath}
                        </button>
                      ) : (
                        <a
                          key={art.id}
                          className="dsh_wb_execLink"
                          href={art.downloadUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t('wb.exec.runArtifacts')}: {art.relPath}
                        </a>
                      )
                    ))}
                  </div>
                  {expandedRunIds[run.id] && (
                    <div className="dsh_wb_execDetailBox">
                      {runDetails[run.id]?.loading ? (
                        <span className="dsh_wb_caption">{t('wb.exec.runDetailLoading')}</span>
                      ) : runDetails[run.id]?.error ? (
                        <span className="dsh_wb_caption">{runDetails[run.id]?.error}</span>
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
                                <span>{ev.severity}</span>
                              </div>
                            ))
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </section>
    </div>
  )
}
