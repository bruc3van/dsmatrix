import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatWorkbenchError } from '../shared/exec-format.ts'
import { parseRunDetailResponse, type RunDetailSnapshot } from '../shared/run-detail-format.ts'
import type { DesktopBridge, MemberRunItem, TranslateFn } from '../types.ts'
import type { ExecutionDrawerTarget } from './ExecutionRunDrawer.tsx'
import { isActiveRunStatus } from './execution-tab-helpers.tsx'

export type ExecutionDrawerSpec =
  | { kind: 'single'; runId: string; fallbackRun?: MemberRunItem }
  | { kind: 'im_group'; key: string; imProvider: string | null; dshSessionId: string | null; runIds: string[]; fallbackRuns: readonly MemberRunItem[] }

export interface PaginatedListState<T> {
  items: T[]
  hasMore: boolean
  nextCursor: string | null
}

export function createEmptyPaginatedList<T>(): PaginatedListState<T> {
  return { items: [], hasMore: false, nextCursor: null }
}

export function reconcileFirstPageWithBoundary<T extends { id: string }>(
  prev: readonly T[],
  incoming: readonly T[],
  pageSize: number,
  sortCompare?: (a: T, b: T) => number,
  preserveTail = false,
): { items: T[]; resetCursor: boolean } {
  if ((!preserveTail && prev.length <= pageSize) || prev.length === 0 || incoming.length === 0) {
    const items = [...incoming]
    if (sortCompare !== undefined) items.sort(sortCompare)
    return { items, resetCursor: true }
  }
  const incomingIds = new Set(incoming.map((item) => item.id))
  let lastOverlapIdx = -1
  for (let i = 0; i < prev.length; i += 1) {
    const item = prev[i]
    if (item !== undefined && incomingIds.has(item.id)) {
      lastOverlapIdx = i
    }
  }
  if (lastOverlapIdx < 0) {
    const items = [...incoming]
    if (sortCompare !== undefined) items.sort(sortCompare)
    return { items, resetCursor: true }
  }
  const deeper = prev.slice(lastOverlapIdx + 1).filter((item) => !incomingIds.has(item.id))
  const combined = [...incoming, ...deeper]
  if (sortCompare !== undefined) {
    combined.sort(sortCompare)
  }
  return { items: combined, resetCursor: false }
}

export function reconcileFirstPage<T extends { id: string }>(
  prev: readonly T[],
  incoming: readonly T[],
  pageSize: number,
  sortCompare?: (a: T, b: T) => number,
): T[] {
  return reconcileFirstPageWithBoundary(prev, incoming, pageSize, sortCompare).items
}

export function applyFirstPageRefresh<T extends { id: string }>(
  prev: PaginatedListState<T>,
  incoming: readonly T[],
  incomingHasMore: boolean,
  incomingNextCursor: string | null,
  pageSize: number,
  options: { background: boolean; loadingMore: boolean; sortCompare?: (a: T, b: T) => number },
): PaginatedListState<T> {
  const shouldPreserve = options.background && (prev.items.length > pageSize || options.loadingMore)
  if (!shouldPreserve) {
    const items = [...incoming]
    if (options.sortCompare !== undefined) items.sort(options.sortCompare)
    return { items, hasMore: incomingHasMore, nextCursor: incomingNextCursor }
  }
  const merged = reconcileFirstPageWithBoundary(
    prev.items,
    incoming,
    pageSize,
    options.sortCompare,
    options.loadingMore,
  )
  if (merged.resetCursor) {
    // Keep existing items and cursor intact while a cursor-based load-more is still in flight.
    if (options.loadingMore) return prev
    return { items: merged.items, hasMore: incomingHasMore, nextCursor: incomingNextCursor }
  }
  return { items: merged.items, hasMore: prev.hasMore, nextCursor: prev.nextCursor }
}

export function applyLoadMorePage<T extends { id: string }>(
  prev: PaginatedListState<T>,
  incoming: readonly T[],
  incomingHasMore: boolean,
  incomingNextCursor: string | null,
): PaginatedListState<T> {
  return {
    items: appendUniqueById(prev.items, incoming),
    hasMore: incomingHasMore,
    nextCursor: incomingNextCursor,
  }
}

export interface RunsRefreshResponseLike {
  ok: boolean
  error?: string
  runs?: MemberRunItem[]
  ownedServiceRuns?: MemberRunItem[]
  hasMore?: boolean
  nextCursor?: string | null
  ownedServiceHasMore?: boolean
  ownedServiceNextCursor?: string | null
}

export interface RunsRefreshOutcome {
  runsOk: boolean
  ownedRunsOk: boolean
  runsError: string | null
  ownedRunsError: string | null
  nextRuns: MemberRunItem[]
  nextRunsHasMore: boolean
  nextRunsCursor: string | null
  nextOwnedServiceRuns: MemberRunItem[]
  nextOwnedHasMore: boolean
  nextOwnedCursor: string | null
}

export function resolveRunsRefreshOutcome(params: {
  runsRes: RunsRefreshResponseLike | undefined
  svcRunsRes: RunsRefreshResponseLike | undefined
  separateServiceFetch: boolean
  t: TranslateFn
}): RunsRefreshOutcome {
  const { runsRes, svcRunsRes, separateServiceFetch, t } = params
  const effectiveSvcRes = separateServiceFetch ? svcRunsRes : runsRes
  const svcFailed = effectiveSvcRes !== undefined && !effectiveSvcRes.ok
  const runsFailed = runsRes !== undefined && !runsRes.ok
  const nextOwnedServiceRuns = !svcFailed && Array.isArray(effectiveSvcRes?.ownedServiceRuns)
    ? effectiveSvcRes.ownedServiceRuns
    : []
  const rawOwnedForDedupe = runsRes !== undefined && runsRes.ok && Array.isArray(runsRes.ownedServiceRuns)
    ? runsRes.ownedServiceRuns
    : []
  const ownedSvcRunIds = new Set([...rawOwnedForDedupe, ...nextOwnedServiceRuns].map((r) => r.id))
  const rawNextRuns = !runsFailed && Array.isArray(runsRes?.runs) ? runsRes.runs : []
  const nextRuns = rawNextRuns.filter((r) => !ownedSvcRunIds.has(r.id))
  return {
    runsOk: runsRes !== undefined && runsRes.ok,
    ownedRunsOk: effectiveSvcRes !== undefined && effectiveSvcRes.ok,
    runsError: runsFailed ? formatWorkbenchError(runsRes.error, t, 'wb.exec.loadFail') : null,
    ownedRunsError: svcFailed ? formatWorkbenchError(effectiveSvcRes.error, t, 'wb.exec.loadFail') : null,
    nextRuns,
    nextRunsHasMore: runsRes?.hasMore === true,
    nextRunsCursor: typeof runsRes?.nextCursor === 'string' && runsRes.nextCursor !== '' ? runsRes.nextCursor : null,
    nextOwnedServiceRuns,
    nextOwnedHasMore: effectiveSvcRes?.ownedServiceHasMore === true,
    nextOwnedCursor: typeof effectiveSvcRes?.ownedServiceNextCursor === 'string' && effectiveSvcRes.ownedServiceNextCursor !== ''
      ? effectiveSvcRes.ownedServiceNextCursor
      : null,
  }
}

export function appendUniqueById<T extends { id: string }>(prev: readonly T[], incoming: readonly T[]): T[] {
  const seen = new Set(prev.map((item) => item.id))
  return [...prev, ...incoming.filter((item) => !seen.has(item.id))]
}

function overlayDetailOnRun(run: MemberRunItem, detail: RunDetailSnapshot | undefined): MemberRunItem {
  if (detail === undefined || detail.loading) return run
  return {
    ...run,
    ...(detail.status !== undefined ? { status: detail.status } : {}),
    ...(detail.cancelled !== undefined ? { cancelled: detail.cancelled } : {}),
    ...(detail.prompt !== undefined && detail.prompt !== '' ? { prompt: detail.prompt } : {}),
    ...(detail.errorSummary !== undefined ? { errorSummary: detail.errorSummary } : {}),
    ...(detail.startedAt !== undefined ? { startedAt: detail.startedAt } : {}),
    ...(detail.finishedAt !== undefined ? { finishedAt: detail.finishedAt } : {}),
    ...(detail.artifacts.length > 0 ? { artifacts: detail.artifacts } : {}),
  }
}

export interface UseRunDetailInspectorOptions {
  bridge: DesktopBridge
  runs: readonly MemberRunItem[]
  ownedServiceRuns: readonly MemberRunItem[]
  focusedRunId: string | null
  mountedRef: React.RefObject<boolean>
  inFlightDetailRef: React.RefObject<Set<string>>
  followedHandoffsRef: React.RefObject<Map<string, string>>
  t: TranslateFn
  onFocusRun?: (runId: string) => void
  onClearFocusedRun?: (runId?: string) => void
  setNotice: (notice: { text: string; isError: boolean } | null) => void
}

export function useRunDetailInspector({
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
}: UseRunDetailInspectorOptions) {
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({})
  const [drawerSpec, setDrawerSpec] = useState<ExecutionDrawerSpec | null>(null)
  const [drawerError, setDrawerError] = useState<string | null>(null)
  const [runDetails, setRunDetails] = useState<Record<string, RunDetailSnapshot>>({})
  const [loadingMoreEventsByRun, setLoadingMoreEventsByRun] = useState<Record<string, boolean>>({})
  const [rawEventsOpenByRun, setRawEventsOpenByRun] = useState<Record<string, boolean>>({})
  const [showAllStepsByRun, setShowAllStepsByRun] = useState<Record<string, boolean>>({})

  const focusedRunIdRef = useRef<string | null>(focusedRunId)
  focusedRunIdRef.current = focusedRunId
  const handledFocusIdRef = useRef<string | null>(null)
  const onFocusRunRef = useRef(onFocusRun)
  onFocusRunRef.current = onFocusRun
  const onClearFocusedRunRef = useRef(onClearFocusedRun)
  onClearFocusedRunRef.current = onClearFocusedRun
  const expandedRunIdsRef = useRef<Record<string, boolean>>(expandedRunIds)
  expandedRunIdsRef.current = expandedRunIds
  const runDetailsRef = useRef<Record<string, RunDetailSnapshot>>(runDetails)
  runDetailsRef.current = runDetails
  const detailRequestSeqRef = useRef<Map<string, number>>(new Map())
  const loadedEarlierEventsByRunRef = useRef<Set<string>>(new Set())
  const loadRunDetailRef = useRef<((runId: string, opts?: { background?: boolean }) => Promise<void>) | null>(null)

  const loadRunDetail = useCallback(async (runId: string, opts?: { background?: boolean }) => {
    if (typeof bridge.connection.enterpriseRunDetail !== 'function') return
    if (opts?.background === true && inFlightDetailRef.current?.has(runId) === true) return
    const seqMap = detailRequestSeqRef.current
    const seq = (seqMap?.get(runId) ?? 0) + 1
    seqMap?.set(runId, seq)
    inFlightDetailRef.current?.add(runId)
    if (opts?.background !== true) {
      setDrawerError(null)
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
      setRunDetails((prev) => {
        const existing = prev[runId]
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
        return { ...prev, [runId]: { loading: false, ...parsed } }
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
        handledFocusIdRef.current = handedOffTo
        setExpandedRunIds((prev) => ({ ...prev, [handedOffTo]: true }))
        setDrawerSpec({ kind: 'single', runId: handedOffTo })
        setNotice({ text: t('wb.exec.handoffNotice'), isError: false })
        onFocusRunRef.current?.(handedOffTo)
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
  }, [bridge.connection, followedHandoffsRef, inFlightDetailRef, mountedRef, setNotice, t])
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
    setDrawerError(null)
    setLoadingMoreEventsByRun((prev) => ({ ...prev, [runId]: true }))
    try {
      const res = await bridge.connection.enterpriseRunDetail(runId, {
        eventOrder: 'desc',
        eventCursor: nextCursor,
        eventLimit: 200,
      })
      if (!mountedRef.current || detailRequestSeqRef.current?.get(runId) !== seq) return
      if (!res.ok || res.detail === null || typeof res.detail !== 'object') {
        setDrawerError(formatWorkbenchError(res.error, t, 'wb.exec.loadFail'))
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
        setDrawerError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'))
      }
    } finally {
      if (detailRequestSeqRef.current?.get(runId) === seq) {
        inFlightDetailRef.current?.delete(runId)
      }
      if (mountedRef.current) {
        setLoadingMoreEventsByRun((prev) => ({ ...prev, [runId]: false }))
      }
    }
  }, [bridge.connection, inFlightDetailRef, loadingMoreEventsByRun, mountedRef, t])

  useEffect(() => {
    if (focusedRunId === null || focusedRunId === '') {
      handledFocusIdRef.current = null
      return
    }
    if (handledFocusIdRef.current === focusedRunId) return
    handledFocusIdRef.current = focusedRunId
    setDrawerError(null)
    setExpandedRunIds((prev) => ({ ...prev, [focusedRunId]: true }))
    setDrawerSpec((prev) => (prev?.kind === 'single' && prev.runId === focusedRunId ? prev : { kind: 'single', runId: focusedRunId }))
    void loadRunDetail(focusedRunId)
  }, [focusedRunId, loadRunDetail])

  const allRunsById = useMemo(() => {
    const map = new Map<string, MemberRunItem>()
    for (const r of runs) map.set(r.id, r)
    for (const r of ownedServiceRuns) map.set(r.id, r)
    return map
  }, [ownedServiceRuns, runs])

  const drawerTarget = useMemo<ExecutionDrawerTarget | null>(() => {
    if (drawerSpec === null) return null
    if (drawerSpec.kind === 'single') {
      const detail = runDetails[drawerSpec.runId]
      const baseRun = allRunsById.get(drawerSpec.runId) ?? drawerSpec.fallbackRun
      if (baseRun !== undefined) {
        return { kind: 'single', run: overlayDetailOnRun(baseRun, detail) }
      }
      return {
        kind: 'single',
        run: overlayDetailOnRun({
          id: drawerSpec.runId,
          status: detail?.status ?? 'running',
          prompt: detail?.prompt ?? drawerSpec.runId,
        }, detail),
      }
    }
    const liveRuns = drawerSpec.runIds
      .map((id, i) => {
        const baseRun = allRunsById.get(id) ?? drawerSpec.fallbackRuns[i]
        return baseRun !== undefined ? overlayDetailOnRun(baseRun, runDetails[id]) : undefined
      })
      .filter((r): r is MemberRunItem => r !== undefined)
    if (liveRuns.length === 0) return null
    return {
      kind: 'im_group',
      key: drawerSpec.key,
      imProvider: drawerSpec.imProvider,
      dshSessionId: drawerSpec.dshSessionId,
      runs: liveRuns,
    }
  }, [allRunsById, drawerSpec, runDetails])

  const activePolledDetailIds = useMemo(() => {
    const ids = new Set<string>()
    if (focusedRunId !== null && focusedRunId !== '') ids.add(focusedRunId)
    if (drawerSpec?.kind === 'single') ids.add(drawerSpec.runId)
    if (drawerSpec?.kind === 'im_group') {
      for (const id of drawerSpec.runIds) {
        if (expandedRunIds[id] === true) ids.add(id)
      }
    }
    const active: string[] = []
    for (const id of ids) {
      const detail = runDetails[id]
      if (detail?.error !== undefined) continue
      const effStatus = detail?.status ?? allRunsById.get(id)?.status
      if (effStatus === undefined || isActiveRunStatus(effStatus)) active.push(id)
    }
    return active.sort()
  }, [allRunsById, drawerSpec, expandedRunIds, focusedRunId, runDetails])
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

  const handleOpenDrawerForRun = useCallback((run: MemberRunItem) => {
    handledFocusIdRef.current = run.id
    setDrawerError(null)
    setExpandedRunIds((prev) => ({ ...prev, [run.id]: true }))
    setDrawerSpec({ kind: 'single', runId: run.id, fallbackRun: run })
    onFocusRunRef.current?.(run.id)
    void loadRunDetail(run.id)
  }, [loadRunDetail])

  const handleOpenDrawerForGroup = useCallback((group: Extract<ExecutionDrawerTarget, { kind: 'im_group' }>) => {
    const latest = group.runs[0]
    setDrawerError(null)
    setDrawerSpec({
      kind: 'im_group',
      key: group.key,
      imProvider: group.imProvider,
      dshSessionId: group.dshSessionId,
      runIds: group.runs.map((r) => r.id),
      fallbackRuns: group.runs,
    })
    if (latest !== undefined) {
      setExpandedRunIds((prev) => ({ ...prev, [latest.id]: true }))
      void loadRunDetail(latest.id)
    }
  }, [loadRunDetail])

  const handleSelectDrawerRunById = useCallback((runId: string) => {
    const existing = allRunsById.get(runId)
    handledFocusIdRef.current = runId
    setDrawerError(null)
    setExpandedRunIds((prev) => ({ ...prev, [runId]: true }))
    setDrawerSpec({ kind: 'single', runId, ...(existing !== undefined ? { fallbackRun: existing } : {}) })
    onFocusRunRef.current?.(runId)
    void loadRunDetail(runId)
  }, [allRunsById, loadRunDetail])

  const handleCloseDrawer = useCallback(() => {
    handledFocusIdRef.current = null
    setDrawerError(null)
    setDrawerSpec(null)
    if (focusedRunIdRef.current !== null) {
      onClearFocusedRunRef.current?.(focusedRunIdRef.current)
    }
  }, [])

  const handleToggleTurnDetail = useCallback(async (runId: string, currentStatus?: string) => {
    const nextOpen = (expandedRunIdsRef.current?.[runId]) !== true
    setExpandedRunIds((prev) => ({ ...prev, [runId]: nextOpen }))
    if (!nextOpen) return
    const existing = runDetailsRef.current?.[runId]
    const shouldReload = existing === undefined
      || existing.error !== undefined
      || isActiveRunStatus(currentStatus ?? existing.status)
      || (currentStatus !== undefined && existing.status !== currentStatus)
    if (shouldReload) {
      await loadRunDetail(runId, { background: existing !== undefined && existing.error === undefined })
    }
  }, [loadRunDetail])

  return {
    drawerError,
    drawerTarget,
    expandedRunIds,
    expandedRunIdsRef,
    focusedRunIdRef,
    handledFocusIdRef,
    handleCloseDrawer,
    handleLoadMoreRunEvents,
    handleOpenDrawerForGroup,
    handleOpenDrawerForRun,
    handleSelectDrawerRunById,
    handleToggleTurnDetail,
    loadingMoreEventsByRun,
    loadRunDetail,
    loadRunDetailRef,
    rawEventsOpenByRun,
    runDetails,
    runDetailsRef,
    setDrawerSpec,
    setExpandedRunIds,
    setRawEventsOpenByRun,
    setShowAllStepsByRun,
    showAllStepsByRun,
  }
}
