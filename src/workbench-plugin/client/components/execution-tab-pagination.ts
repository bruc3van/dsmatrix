import { useCallback } from 'react'
import { formatWorkbenchError } from '../shared/exec-format.ts'
import type {
  ApprovalItem,
  DesktopBridge,
  MemberRunItem,
  PersonalScheduleItem,
  PersonalScheduleSourceDeviceSummary,
  TranslateFn,
} from '../types.ts'
import type { RunSemanticFilter } from './execution-tab-helpers.tsx'
import { applyLoadMorePage, type PaginatedListState } from './use-run-detail-inspector.ts'

export const RUNS_PAGE_SIZE = 20
export const APPROVALS_PAGE_SIZE = 20

export function toServerRunStatus(filter: RunSemanticFilter): string | undefined {
  if (filter === 'all') return undefined
  return filter === 'succeeded' ? 'completed' : filter
}

export interface RunPaginatedLoadMoreParams<TRes extends { ok: boolean; error?: string }> {
  hasMore: boolean
  cursor: string | null
  loadingRef: { current: boolean | null }
  setLoading: (v: boolean) => void
  mountedRef: { readonly current: boolean | null }
  filterEpochRef: { readonly current: number | null }
  isFilterCurrent?: () => boolean
  fetchPage: (cursor: string) => Promise<TRes>
  onSuccess: (res: TRes) => void
  onError: (message: string | null) => void
  t: TranslateFn
}

export async function runPaginatedLoadMore<TRes extends { ok: boolean; error?: string }>(
  params: RunPaginatedLoadMoreParams<TRes>,
): Promise<boolean> {
  const {
    hasMore, cursor, loadingRef, setLoading, mountedRef, filterEpochRef,
    isFilterCurrent, fetchPage, onSuccess, onError, t,
  } = params
  if (loadingRef.current === true || !hasMore || cursor === null) return false
  const epoch = filterEpochRef.current
  loadingRef.current = true
  setLoading(true)
  try {
    const res = await fetchPage(cursor)
    if (mountedRef.current !== true || epoch !== filterEpochRef.current || (isFilterCurrent !== undefined && !isFilterCurrent())) {
      return false
    }
    if (!res.ok) {
      onError(formatWorkbenchError(res.error, t, 'wb.exec.loadFail'))
      return false
    }
    onError(null)
    onSuccess(res)
    return true
  } catch (error) {
    if (mountedRef.current === true && epoch === filterEpochRef.current && (isFilterCurrent === undefined || isFilterCurrent())) {
      onError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'))
    }
    return false
  } finally {
    loadingRef.current = false
    if (mountedRef.current === true) setLoading(false)
  }
}

export interface UseExecutionLoadMoreOptions {
  bridge: DesktopBridge
  mountedRef: React.RefObject<boolean>
  filterEpochRef: React.RefObject<number>
  t: TranslateFn
  runFilter: RunSemanticFilter
  runFilterRef: React.RefObject<RunSemanticFilter>
  serviceRunFilter: RunSemanticFilter
  serviceRunFilterRef: React.RefObject<RunSemanticFilter>
  scheduleDeviceFilter: string
  scheduleDeviceFilterRef: React.RefObject<string>
  runsHasMore: boolean
  runsNextCursor: string | null
  loadingMoreRunsRef: { current: boolean | null }
  setLoadingMoreRuns: (v: boolean) => void
  setRunsState: (updater: (prev: PaginatedListState<MemberRunItem>) => PaginatedListState<MemberRunItem>) => void
  setRunsError: (v: string | null) => void
  ownedRunsHasMore: boolean
  ownedRunsNextCursor: string | null
  loadingMoreOwnedRunsRef: { current: boolean | null }
  setLoadingMoreOwnedRuns: (v: boolean) => void
  setOwnedRunsState: (updater: (prev: PaginatedListState<MemberRunItem>) => PaginatedListState<MemberRunItem>) => void
  setOwnedRunsError: (v: string | null) => void
  approvalsHasMore: boolean
  approvalsNextCursor: string | null
  loadingMoreApprovalsRef: { current: boolean | null }
  setLoadingMoreApprovals: (v: boolean) => void
  setApprovalsState: (updater: (prev: PaginatedListState<ApprovalItem>) => PaginatedListState<ApprovalItem>) => void
  setApprovalsError: (v: string | null) => void
  schedulesHasMore: boolean
  schedulesNextCursor: string | null
  loadingMoreSchedulesRef: { current: boolean | null }
  setLoadingMoreSchedules: (v: boolean) => void
  setSchedulesState: (updater: (prev: PaginatedListState<PersonalScheduleItem>) => PaginatedListState<PersonalScheduleItem>) => void
  setSchedulesTotalCount: (v: number) => void
  setScheduleSourceDevices: (v: PersonalScheduleSourceDeviceSummary[]) => void
  setSchedulesError: (v: string | null) => void
}

export function useExecutionLoadMore(opts: UseExecutionLoadMoreOptions) {
  const {
    bridge, mountedRef, filterEpochRef, t,
    runFilter, runFilterRef, serviceRunFilter, serviceRunFilterRef, scheduleDeviceFilter, scheduleDeviceFilterRef,
    runsHasMore, runsNextCursor, loadingMoreRunsRef, setLoadingMoreRuns, setRunsState, setRunsError,
    ownedRunsHasMore, ownedRunsNextCursor, loadingMoreOwnedRunsRef, setLoadingMoreOwnedRuns, setOwnedRunsState, setOwnedRunsError,
    approvalsHasMore, approvalsNextCursor, loadingMoreApprovalsRef, setLoadingMoreApprovals, setApprovalsState, setApprovalsError,
    schedulesHasMore, schedulesNextCursor, loadingMoreSchedulesRef, setLoadingMoreSchedules, setSchedulesState, setSchedulesTotalCount, setScheduleSourceDevices, setSchedulesError,
  } = opts

  const handleLoadMoreRuns = useCallback(async () => {
    if (typeof bridge.connection.enterpriseRuns !== 'function') return
    const activeFilter = runFilter
    await runPaginatedLoadMore({
      hasMore: runsHasMore,
      cursor: runsNextCursor,
      loadingRef: loadingMoreRunsRef,
      setLoading: setLoadingMoreRuns,
      mountedRef,
      filterEpochRef,
      isFilterCurrent: () => activeFilter === runFilterRef.current,
      fetchPage: (cursor) => bridge.connection.enterpriseRuns?.(toServerRunStatus(activeFilter), { cursor, limit: RUNS_PAGE_SIZE }) ?? Promise.resolve({ ok: false }),
      onError: setRunsError,
      t,
      onSuccess: (res) => {
        const incoming = Array.isArray(res.runs) ? res.runs : []
        const ownedIds = new Set((res.ownedServiceRuns ?? []).map((r) => r.id))
        const nextCursor = typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null
        setRunsState((prev) => applyLoadMorePage(prev, incoming.filter((r) => !ownedIds.has(r.id)), res.hasMore === true, nextCursor))
      },
    })
  }, [bridge.connection, filterEpochRef, loadingMoreRunsRef, mountedRef, runFilter, runFilterRef, runsHasMore, runsNextCursor, setLoadingMoreRuns, setRunsError, setRunsState, t])

  const handleLoadMoreOwnedRuns = useCallback(async () => {
    if (typeof bridge.connection.enterpriseRuns !== 'function') return
    const activeFilter = serviceRunFilter
    await runPaginatedLoadMore({
      hasMore: ownedRunsHasMore,
      cursor: ownedRunsNextCursor,
      loadingRef: loadingMoreOwnedRunsRef,
      setLoading: setLoadingMoreOwnedRuns,
      mountedRef,
      filterEpochRef,
      isFilterCurrent: () => activeFilter === serviceRunFilterRef.current,
      fetchPage: (ownedCursor) => bridge.connection.enterpriseRuns?.(toServerRunStatus(activeFilter), { ownedCursor, limit: RUNS_PAGE_SIZE }) ?? Promise.resolve({ ok: false }),
      onError: setOwnedRunsError,
      t,
      onSuccess: (res) => {
        const incoming = Array.isArray(res.ownedServiceRuns) ? res.ownedServiceRuns : []
        const nextCursor = typeof res.ownedServiceNextCursor === 'string' && res.ownedServiceNextCursor !== '' ? res.ownedServiceNextCursor : null
        setOwnedRunsState((prev) => applyLoadMorePage(prev, incoming, res.ownedServiceHasMore === true, nextCursor))
      },
    })
  }, [bridge.connection, filterEpochRef, loadingMoreOwnedRunsRef, mountedRef, ownedRunsHasMore, ownedRunsNextCursor, serviceRunFilter, serviceRunFilterRef, setLoadingMoreOwnedRuns, setOwnedRunsError, setOwnedRunsState, t])

  const handleLoadMoreApprovals = useCallback(async () => {
    if (typeof bridge.connection.enterpriseApprovals !== 'function') return
    await runPaginatedLoadMore({
      hasMore: approvalsHasMore,
      cursor: approvalsNextCursor,
      loadingRef: loadingMoreApprovalsRef,
      setLoading: setLoadingMoreApprovals,
      mountedRef,
      filterEpochRef,
      fetchPage: (cursor) => bridge.connection.enterpriseApprovals?.('pending', { cursor, limit: APPROVALS_PAGE_SIZE, sort: 'expires_asc' }) ?? Promise.resolve({ ok: false }),
      onError: setApprovalsError,
      t,
      onSuccess: (res) => {
        const incoming = Array.isArray(res.approvals) ? res.approvals : []
        const nextCursor = typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null
        setApprovalsState((prev) => applyLoadMorePage(prev, incoming, res.hasMore === true, nextCursor))
      },
    })
  }, [approvalsHasMore, approvalsNextCursor, bridge.connection, filterEpochRef, loadingMoreApprovalsRef, mountedRef, setApprovalsError, setApprovalsState, setLoadingMoreApprovals, t])

  const handleLoadMoreSchedules = useCallback(async () => {
    if (typeof bridge.connection.enterpriseSchedules !== 'function') return
    const activeDevice = scheduleDeviceFilter
    await runPaginatedLoadMore({
      hasMore: schedulesHasMore,
      cursor: schedulesNextCursor,
      loadingRef: loadingMoreSchedulesRef,
      setLoading: setLoadingMoreSchedules,
      mountedRef,
      filterEpochRef,
      isFilterCurrent: () => activeDevice === scheduleDeviceFilterRef.current,
      fetchPage: (cursor) => bridge.connection.enterpriseSchedules?.({ cursor, limit: 200, ...(activeDevice !== '' ? { sourceDeviceId: activeDevice } : {}) }) ?? Promise.resolve({ ok: false }),
      onError: setSchedulesError,
      t,
      onSuccess: (res) => {
        const incoming = Array.isArray(res.schedules) ? res.schedules : []
        const nextCursor = typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null
        setSchedulesState((prev) => applyLoadMorePage(prev, incoming, res.hasMore === true, nextCursor))
        if (typeof res.totalCount === 'number') setSchedulesTotalCount(res.totalCount)
        if (Array.isArray(res.sourceDevices)) setScheduleSourceDevices(res.sourceDevices)
      },
    })
  }, [bridge.connection, filterEpochRef, loadingMoreSchedulesRef, mountedRef, scheduleDeviceFilter, scheduleDeviceFilterRef, schedulesHasMore, schedulesNextCursor, setLoadingMoreSchedules, setScheduleSourceDevices, setSchedulesError, setSchedulesState, setSchedulesTotalCount, t])

  return {
    handleLoadMoreApprovals,
    handleLoadMoreOwnedRuns,
    handleLoadMoreRuns,
    handleLoadMoreSchedules,
  }
}
