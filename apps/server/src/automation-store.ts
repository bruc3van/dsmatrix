/**
 * Automation control-plane store: department-scoped runner pools, one-time
 * runner registration tokens, scheduled jobs (7 upstream schedule kinds),
 * task run queue/leasing, idempotent run event ingestion, and terminal cleanup.
 * @module @dsmatrix/server/automation-store
 */

import {
  computeNextRunAfterFire,
  computeNextRunAt,
  isSafeScheduleEpochMs,
  previewScheduleRuns,
  previewScheduleRunsDetailed,
  resolveNextRunAt,
  toSafeIsoString,
  validateScheduleExpr,
  validateTimeZone,
} from './schedule-calendar.ts'
import { createAutomationJobOps } from './automation/jobs.ts'
import { createAutomationRunnerOps } from './automation/runners.ts'
import { createAutomationRunsLeaseOps } from './automation/runs-lease.ts'
import { createAutomationRunsLifecycleOps } from './automation/runs-lifecycle.ts'
import { createAutomationRunsPollOps } from './automation/runs-poll.ts'
import { createAutomationSchedulerTick } from './automation/scheduler-tick.ts'
import { createAutomationSharedOps } from './automation/shared.ts'
import {
  DEFAULT_LEASE_TTL_MS,
  MAX_IM_PROMPT_APPEND_CHARS,
  MAX_JOB_PROMPT_CHARS,
  MAX_RUN_PROMPT_CHARS,
  RUNNER_ONLINE_WINDOW_MS,
  isRunnerOnline,
  parseJsonStringArray,
  type AutomationBaseContext,
  type AutomationStoreDeps,
  type LeaseHolder,
  type RunnerRow,
  type RunnerTokenRow,
  type ScheduledJobRow,
  type TaskRunEventRow,
  type TaskRunRow,
} from './automation/types.ts'

export {
  computeNextRunAfterFire,
  computeNextRunAt,
  isSafeScheduleEpochMs,
  previewScheduleRuns,
  previewScheduleRunsDetailed,
  resolveNextRunAt,
  toSafeIsoString,
  validateScheduleExpr,
  validateTimeZone,
  DEFAULT_LEASE_TTL_MS,
  RUNNER_ONLINE_WINDOW_MS,
  MAX_JOB_PROMPT_CHARS,
  MAX_IM_PROMPT_APPEND_CHARS,
  MAX_RUN_PROMPT_CHARS,
  parseJsonStringArray,
  isRunnerOnline,
  type RunnerRow,
  type RunnerTokenRow,
  type ScheduledJobRow,
  type TaskRunRow,
  type TaskRunEventRow,
  type AutomationStoreDeps,
  type LeaseHolder,
}

export function createAutomationStore(deps: AutomationStoreDeps) {
  const base: AutomationBaseContext = {
    deps,
    db: deps.db,
    tenantId: deps.tenantId,
    artifactsDir: deps.artifactsDir,
    store: deps.store,
    composer: deps.composer,
    metering: deps.metering,
    knowledgeStore: deps.knowledgeStore,
    gateway: deps.gateway,
    sealer: deps.sealer,
    approvalStore: deps.approvalStore,
    leaseTtlMs: deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
    queueTimeoutMs: deps.queueTimeoutMs ?? (24 * 60 * 60_000),
    revokeRetryState: new Map(),
    schedulerJobFailures: new Map(),
    runnerPollCursors: new Map(),
    devicePollCursors: new Map(),
  }

  const shared = createAutomationSharedOps(base)
  const runners = createAutomationRunnerOps(base, shared)
  const jobs = createAutomationJobOps(base, shared)
  const leaseOps = createAutomationRunsLeaseOps(base, shared)
  const pollOps = createAutomationRunsPollOps(base, shared)
  const lifecycleOps = createAutomationRunsLifecycleOps(base, shared, leaseOps)
  const scheduler = createAutomationSchedulerTick(base, shared)

  return {
    isUserInDepartmentSubtree: shared.isUserInDepartmentSubtree,
    revokeRunCredentials: shared.revokeRunCredentials,
    listRunnerTokens: runners.listRunnerTokens,
    createRunnerToken: runners.createRunnerToken,
    revokeRunnerToken: runners.revokeRunnerToken,
    listRunners: runners.listRunners,
    listActiveRunCountsByRunner: runners.listActiveRunCountsByRunner,
    diagnoseRunnerDispatch: runners.diagnoseRunnerDispatch,
    diagnoseQueuedRuns: runners.diagnoseQueuedRuns,
    checkArchiveMaintainPermission: shared.checkArchiveMaintainPermission,
    listOwnedServiceAccounts: shared.listOwnedServiceAccounts,
    isServiceAccountOwnedBy: shared.isServiceAccountOwnedBy,
    listManagedJobsByServiceOwner: jobs.listManagedJobsByServiceOwner,
    listRunsForOwnedServiceAccounts: leaseOps.listRunsForOwnedServiceAccounts,
    getRunner: runners.getRunner,
    registerRunner: runners.registerRunner,
    authenticateRunnerProof: runners.authenticateRunnerProof,
    updateRunnerStatus: runners.updateRunnerStatus,
    updateRunnerDepartment: runners.updateRunnerDepartment,
    updateRunnerDepartmentAndStatus: runners.updateRunnerDepartmentAndStatus,
    listJobs: jobs.listJobs,
    listPersonalJobsByOwner: jobs.listPersonalJobsByOwner,
    summarizePersonalJobDevices: jobs.summarizePersonalJobDevices,
    getJob: shared.getJob,
    saveJob: jobs.saveJob,
    deleteJob: jobs.deleteJob,
    enqueueRunForJob: jobs.enqueueRunForJob,
    findRunByImQueueItemId: leaseOps.findRunByImQueueItemId,
    createMemberRun: leaseOps.createMemberRun,
    markQueuedRunFailed: leaseOps.markQueuedRunFailed,
    finalizeHandedOffParentRun: leaseOps.finalizeHandedOffParentRun,
    bindQueuedRunsForWorkspace: leaseOps.bindQueuedRunsForWorkspace,
    getRun: shared.getRun,
    listRuns: leaseOps.listRuns,
    listRunEvents: lifecycleOps.listRunEvents,
    countRunEvents: lifecycleOps.countRunEvents,
    getRunEventById: lifecycleOps.getRunEventById,
    listRunArtifacts: shared.listRunArtifacts,
    getRunArtifactById: lifecycleOps.getRunArtifactById,
    summarizeRunUsage: shared.summarizeRunUsage,
    pollNextRun: pollOps.pollNextRun,
    pollNextDeviceRun: pollOps.pollNextDeviceRun,
    heartbeatRun: leaseOps.heartbeatRun,
    ingestRunEvents: lifecycleOps.ingestRunEvents,
    requireActiveLease: leaseOps.requireActiveLease,
    verifyActiveLeaseForArtifact: leaseOps.verifyActiveLeaseForArtifact,
    attachRunArtifact: lifecycleOps.attachRunArtifact,
    completeRun: lifecycleOps.completeRun,
    cancelRun: leaseOps.cancelRun,
    cancelRunsForWorkspaceOrDevice: leaseOps.cancelRunsForWorkspaceOrDevice,
    emergencyStopDeviceRuns: leaseOps.emergencyStopDeviceRuns,
    pauseAndRevokeForOffboard: leaseOps.pauseAndRevokeForOffboard,
    schedulerTick: scheduler.schedulerTick,
    isSkillDigestAllowedForRun: shared.isSkillDigestAllowedForRun,
    syncPersonalSchedules: jobs.syncPersonalSchedules,
    syncPersonalScheduleChunk: jobs.syncPersonalScheduleChunk,
    requestDisablePersonalSchedule: jobs.requestDisablePersonalSchedule,
  }
}

export type AutomationStore = ReturnType<typeof createAutomationStore>
