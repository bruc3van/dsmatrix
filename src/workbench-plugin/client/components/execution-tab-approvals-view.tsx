import {
  formatEventSeverity,
  formatRunEventType,
} from '../shared/exec-format.ts'
import { formatApprovalCountdown } from '../shared/workbench-helpers.ts'
import {
  formatClockTime,
  formatDurationCompact,
  formatRunDuration,
  formatRunFinalReason,
  formatTokenCount,
  projectRunTimeline,
  summarizeRawEvent,
  type RunDetailSnapshot,
} from '../shared/run-detail-format.ts'
import type {
  ApprovalItem,
  ComputerNodeItem,
  DesktopBridge,
  MemberRunItem,
  TranslateFn,
} from '../types.ts'
import {
  formatPayloadPreviewValue,
  isActiveRunStatus,
  parseApprovalQuestions,
  renderSkeletonRows,
  type ParsedQuestion,
  type PendingConfirm,
  type QuestionDraft,
} from './execution-tab-helpers.tsx'

export interface ExecutionApprovalsSectionCtx {
  readonly answersByApproval: Record<string, Record<string, QuestionDraft>>
  readonly approvals: ApprovalItem[]
  readonly approvalsError: string | null
  readonly approvalsHasMore: boolean
  readonly approvalsNextCursor: string | null
  readonly loadingMoreApprovals: boolean
  readonly handleLoadMoreApprovals: () => Promise<void>
  readonly chinese: boolean
  readonly nowMs: number
  readonly bridge: DesktopBridge
  readonly busy: boolean
  readonly cardErrors: Record<string, string>
  readonly handleDecide: (item: ApprovalItem, action: "approve" | "deny" | "answer" | "resume" | "cancel", questions?: ParsedQuestion[]) => Promise<void>
  readonly handleLoadMoreRunEvents: (runId: string) => Promise<void>
  readonly handleLoadScreenshot: (approvalId: string) => Promise<void>
  readonly handleOpenVnc: (approvalId: string) => Promise<void>
  readonly loading: boolean
  readonly loadingMoreEventsByRun: Record<string, boolean>
  readonly loadRunDetail: (runId: string, opts?: { background?: boolean; }) => Promise<void>
  readonly nodeById: Map<string, ComputerNodeItem>
  readonly notesByApproval: Record<string, string>
  readonly rawEventsOpenByRun: Record<string, boolean>
  readonly renderErrorBar: (msg: string) => React.ReactElement
  readonly runDetails: Record<string, RunDetailSnapshot>
  readonly screenshots: Record<string, string>
  readonly setCardError: (id: string, message: string | null) => void
  readonly setNotesByApproval: (next: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) => void
  readonly setPendingConfirm: (next: PendingConfirm | ((prev: PendingConfirm | null) => PendingConfirm | null) | null) => void
  readonly setQuestionCustom: (approvalId: string, questionId: string, value: string) => void
  readonly setRawEventsOpenByRun: (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void
  readonly setShowAllStepsByRun: (next: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)) => void
  readonly showAllStepsByRun: Record<string, boolean>
  readonly t: TranslateFn
  readonly toggleQuestionOption: (approvalId: string, questionId: string, optionLabel: string, multiSelect: boolean) => void
}


export function renderExecutionApprovalsSection(viewCtx: ExecutionApprovalsSectionCtx) {
  const {
    answersByApproval,
    approvals,
    approvalsError,
    approvalsHasMore,
    approvalsNextCursor,
    loadingMoreApprovals,
    handleLoadMoreApprovals,
    chinese,
    nowMs,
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
  } = viewCtx
  const approvalsSection = approvals.length === 0 && approvalsError === null ? null : (
    <section className="dsh_wb_card">
      <div className="dsh_wb_flatRow">
        <h2 className="dsh_wb_subhead">{t('wb.exec.approvalsTitle')}</h2>
        {approvals.length > 0 && (
          <span className="dsh_wb_tag is-warn">
            {t('wb.exec.approvalCountBadge', { count: approvals.length })}
          </span>
        )}
      </div>
      {!loading && approvalsError !== null && approvals.length > 0 && renderErrorBar(approvalsError)}
      {loading ? (
        renderSkeletonRows(1)
      ) : approvalsError !== null && approvals.length === 0 ? (
        renderErrorBar(approvalsError)
      ) : (
        <>
          <div className="dsh_wb_execApprovalList">
            {approvals.map((item) => {
              const targetNode = item.deviceId !== null ? nodeById.get(item.deviceId) : undefined
              const isCloudVncTakeover = item.kind === 'desktop_takeover'
                && item.deviceId !== null
                && item.canOpenVnc !== false
                && (item.vncAvailable === true || targetNode?.vncAvailable === true)
              const shotUrl = screenshots[item.id]
              const questions = item.kind === 'user_question' ? parseApprovalQuestions(item.payload) : []
              const allowedActions = Array.isArray(item.allowedActions) ? item.allowedActions : undefined
              const isApprovalQuestion = item.kind === 'user_question' && (
                allowedActions !== undefined
                  ? allowedActions.includes('approve') && !allowedActions.includes('answer')
                  : questions.some((q) => q.isApprovalIntent)
              )
              const showQuestionCustomInputs = item.kind === 'user_question'
                && !isApprovalQuestion
                && questions.some((q) => !q.isApprovalIntent)
              const canDecideItem = item.canDecide !== false
              const payloadEntries = Object.entries(item.payload)
              const cardError = cardErrors[item.id]
              const countdown = formatApprovalCountdown(item.expiresAt, nowMs, chinese)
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
                    {countdown !== null && (
                      <span className={`dsh_wb_countdownTag ${countdown.urgent ? 'is-urgent' : ''}`}>
                        {countdown.expired ? countdown.text : `${t('wb.exec.approvalCountdownPrefix')}${countdown.text}`}
                      </span>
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
                          {!isApprovalQuestion && !q.isApprovalIntent && q.options.length > 0 && (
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
                          {!isApprovalQuestion && !q.isApprovalIntent && (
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
          {approvalsHasMore && approvalsNextCursor !== null && (
            <div className="dsh_wb_loadMoreRow">
              <button
                type="button"
                className="dsh_wb_btn"
                disabled={busy || loadingMoreApprovals}
                onClick={() => { void handleLoadMoreApprovals() }}
              >
                {loadingMoreApprovals ? t('wb.exec.runsLoadingMore') : t('wb.exec.approvalsLoadMore')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )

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
  return { approvalsSection, renderRunDetailBox }
}
