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
import { appendUniqueById } from './use-run-detail-inspector.ts'

export const RUNS_PAGE_SIZE = 20
export const APPROVALS_PAGE_SIZE = 20

export function toServerRunStatus(filter: RunSemanticFilter): string | undefined {
  if (filter === 'all') return undefined
  return filter === 'succeeded' ? 'completed' : filter
}

export interface UseExecutionLoadMoreOptions {
  bridge: DesktopBridge
  mountedRef: React.RefObject<boolean>
  requestEpochRef: React.RefObject<number>
  t: TranslateFn
  runFilter: RunSemanticFilter
  runFilterRef: React.RefObject<RunSemanticFilter>
  serviceRunFilter: RunSemanticFilter
  serviceRunFilterRef: React.RefObject<RunSemanticFilter>
  scheduleDeviceFilter: string
  scheduleDeviceFilterRef: React.RefObject<string>
  runsHasMore: boolean
  runsNextCursor: string | null
  loadingMoreRuns: boolean
  setLoadingMoreRuns: (v: boolean) => void
  setRuns: (updater: (prev: MemberRunItem[]) => MemberRunItem[]) => void
  setRunsHasMore: (v: boolean) => void
  setRunsNextCursor: (v: string | null) => void
  setRunsError: (v: string | null) => void
  ownedRunsHasMore: boolean
  ownedRunsNextCursor: string | null
  loadingMoreOwnedRuns: boolean
  setLoadingMoreOwnedRuns: (v: boolean) => void
  setOwnedServiceRuns: (updater: (prev: MemberRunItem[]) => MemberRunItem[]) => void
  setOwnedRunsHasMore: (v: boolean) => void
  setOwnedRunsNextCursor: (v: string | null) => void
  approvalsHasMore: boolean
  approvalsNextCursor: string | null
  loadingMoreApprovals: boolean
  setLoadingMoreApprovals: (v: boolean) => void
  setApprovals: (updater: (prev: ApprovalItem[]) => ApprovalItem[]) => void
  setApprovalsHasMore: (v: boolean) => void
  setApprovalsNextCursor: (v: string | null) => void
  setApprovalsError: (v: string | null) => void
  schedulesHasMore: boolean
  schedulesNextCursor: string | null
  loadingMoreSchedules: boolean
  setLoadingMoreSchedules: (v: boolean) => void
  setSchedules: (updater: (prev: PersonalScheduleItem[]) => PersonalScheduleItem[]) => void
  setSchedulesHasMore: (v: boolean) => void
  setSchedulesNextCursor: (v: string | null) => void
  setSchedulesTotalCount: (v: number) => void
  setScheduleSourceDevices: (v: PersonalScheduleSourceDeviceSummary[]) => void
  setSchedulesError: (v: string | null) => void
}

export function useExecutionLoadMore(opts: UseExecutionLoadMoreOptions) {
  const {
    bridge, mountedRef, requestEpochRef, t,
    runFilter, runFilterRef, serviceRunFilter, serviceRunFilterRef, scheduleDeviceFilter, scheduleDeviceFilterRef,
    runsHasMore, runsNextCursor, loadingMoreRuns, setLoadingMoreRuns, setRuns, setRunsHasMore, setRunsNextCursor, setRunsError,
    ownedRunsHasMore, ownedRunsNextCursor, loadingMoreOwnedRuns, setLoadingMoreOwnedRuns, setOwnedServiceRuns, setOwnedRunsHasMore, setOwnedRunsNextCursor,
    approvalsHasMore, approvalsNextCursor, loadingMoreApprovals, setLoadingMoreApprovals, setApprovals, setApprovalsHasMore, setApprovalsNextCursor, setApprovalsError,
    schedulesHasMore, schedulesNextCursor, loadingMoreSchedules, setLoadingMoreSchedules, setSchedules, setSchedulesHasMore, setSchedulesNextCursor, setSchedulesTotalCount, setScheduleSourceDevices, setSchedulesError,
  } = opts

  const handleLoadMoreRuns = useCallback(async () => {
    if (loadingMoreRuns || !runsHasMore || runsNextCursor === null || typeof bridge.connection.enterpriseRuns !== 'function') return
    const activeFilter = runFilter
    const epoch = requestEpochRef.current
    setLoadingMoreRuns(true)
    try {
      const res = await bridge.connection.enterpriseRuns(toServerRunStatus(activeFilter), { cursor: runsNextCursor, limit: RUNS_PAGE_SIZE })
      if (!mountedRef.current || epoch !== requestEpochRef.current || activeFilter !== runFilterRef.current) return
      if (!res.ok) {
        setRunsError(formatWorkbenchError(res.error, t, 'wb.exec.loadFail'))
        return
      }
      setRunsError(null)
      const incoming = Array.isArray(res.runs) ? res.runs : []
      const ownedIds = new Set((res.ownedServiceRuns ?? []).map((r) => r.id))
      setRuns((prev) => appendUniqueById(prev, incoming.filter((r) => !ownedIds.has(r.id))))
      setRunsHasMore(res.hasMore === true)
      setRunsNextCursor(typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null)
    } catch (error) {
      if (mountedRef.current && epoch === requestEpochRef.current && activeFilter === runFilterRef.current) {
        setRunsError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'))
      }
    } finally {
      if (mountedRef.current) setLoadingMoreRuns(false)
    }
  }, [bridge.connection, loadingMoreRuns, mountedRef, requestEpochRef, runFilter, runFilterRef, runsHasMore, runsNextCursor, setLoadingMoreRuns, setRuns, setRunsError, setRunsHasMore, setRunsNextCursor, t])

  const handleLoadMoreOwnedRuns = useCallback(async () => {
    if (loadingMoreOwnedRuns || !ownedRunsHasMore || ownedRunsNextCursor === null || typeof bridge.connection.enterpriseRuns !== 'function') return
    const activeFilter = serviceRunFilter
    const epoch = requestEpochRef.current
    setLoadingMoreOwnedRuns(true)
    try {
      const res = await bridge.connection.enterpriseRuns(toServerRunStatus(activeFilter), { ownedCursor: ownedRunsNextCursor, limit: RUNS_PAGE_SIZE })
      if (!mountedRef.current || epoch !== requestEpochRef.current || activeFilter !== serviceRunFilterRef.current) return
      if (!res.ok) {
        setRunsError(formatWorkbenchError(res.error, t, 'wb.exec.loadFail'))
        return
      }
      setRunsError(null)
      const incoming = Array.isArray(res.ownedServiceRuns) ? res.ownedServiceRuns : []
      setOwnedServiceRuns((prev) => appendUniqueById(prev, incoming))
      setOwnedRunsHasMore(res.ownedServiceHasMore === true)
      setOwnedRunsNextCursor(typeof res.ownedServiceNextCursor === 'string' && res.ownedServiceNextCursor !== '' ? res.ownedServiceNextCursor : null)
    } catch (error) {
      if (mountedRef.current && epoch === requestEpochRef.current && activeFilter === serviceRunFilterRef.current) {
        setRunsError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'))
      }
    } finally {
      if (mountedRef.current) setLoadingMoreOwnedRuns(false)
    }
  }, [bridge.connection, loadingMoreOwnedRuns, mountedRef, ownedRunsHasMore, ownedRunsNextCursor, requestEpochRef, serviceRunFilter, serviceRunFilterRef, setLoadingMoreOwnedRuns, setOwnedRunsHasMore, setOwnedRunsNextCursor, setOwnedServiceRuns, setRunsError, t])

  const handleLoadMoreApprovals = useCallback(async () => {
    if (loadingMoreApprovals || !approvalsHasMore || approvalsNextCursor === null || typeof bridge.connection.enterpriseApprovals !== 'function') return
    const epoch = requestEpochRef.current
    setLoadingMoreApprovals(true)
    try {
      const res = await bridge.connection.enterpriseApprovals('pending', { cursor: approvalsNextCursor, limit: APPROVALS_PAGE_SIZE, sort: 'expires_asc' })
      if (!mountedRef.current || epoch !== requestEpochRef.current) return
      if (!res.ok) {
        setApprovalsError(formatWorkbenchError(res.error, t, 'wb.exec.loadFail'))
        return
      }
      setApprovalsError(null)
      const incoming = Array.isArray(res.approvals) ? res.approvals : []
      setApprovals((prev) => appendUniqueById(prev, incoming))
      setApprovalsHasMore(res.hasMore === true)
      setApprovalsNextCursor(typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null)
    } catch (error) {
      if (mountedRef.current && epoch === requestEpochRef.current) {
        setApprovalsError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'))
      }
    } finally {
      if (mountedRef.current) setLoadingMoreApprovals(false)
    }
  }, [approvalsHasMore, approvalsNextCursor, bridge.connection, loadingMoreApprovals, mountedRef, requestEpochRef, setApprovals, setApprovalsError, setApprovalsHasMore, setApprovalsNextCursor, setLoadingMoreApprovals, t])

  const handleLoadMoreSchedules = useCallback(async () => {
    if (loadingMoreSchedules || !schedulesHasMore || schedulesNextCursor === null || typeof bridge.connection.enterpriseSchedules !== 'function') return
    const activeDevice = scheduleDeviceFilter
    const epoch = requestEpochRef.current
    setLoadingMoreSchedules(true)
    try {
      const res = await bridge.connection.enterpriseSchedules({
        cursor: schedulesNextCursor,
        limit: 200,
        ...(activeDevice !== '' ? { sourceDeviceId: activeDevice } : {}),
      })
      if (!mountedRef.current || epoch !== requestEpochRef.current || activeDevice !== scheduleDeviceFilterRef.current) return
      if (!res.ok) {
        setSchedulesError(formatWorkbenchError(res.error, t, 'wb.exec.loadFail'))
        return
      }
      setSchedulesError(null)
      const incoming = Array.isArray(res.schedules) ? res.schedules : []
      setSchedules((prev) => appendUniqueById(prev, incoming))
      setSchedulesHasMore(res.hasMore === true)
      setSchedulesNextCursor(typeof res.nextCursor === 'string' && res.nextCursor !== '' ? res.nextCursor : null)
      if (typeof res.totalCount === 'number') setSchedulesTotalCount(res.totalCount)
      if (Array.isArray(res.sourceDevices)) setScheduleSourceDevices(res.sourceDevices)
    } catch (error) {
      if (mountedRef.current && epoch === requestEpochRef.current && activeDevice === scheduleDeviceFilterRef.current) {
        setSchedulesError(formatWorkbenchError(error instanceof Error ? error.message : String(error), t, 'wb.exec.loadFail'))
      }
    } finally {
      if (mountedRef.current) setLoadingMoreSchedules(false)
    }
  }, [bridge.connection, loadingMoreSchedules, mountedRef, requestEpochRef, scheduleDeviceFilter, scheduleDeviceFilterRef, schedulesHasMore, schedulesNextCursor, setLoadingMoreSchedules, setScheduleSourceDevices, setSchedules, setSchedulesError, setSchedulesHasMore, setSchedulesNextCursor, setSchedulesTotalCount, t])

  return {
    handleLoadMoreApprovals,
    handleLoadMoreOwnedRuns,
    handleLoadMoreRuns,
    handleLoadMoreSchedules,
  }
}
