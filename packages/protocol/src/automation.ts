/**
 * Browser-safe automation, runner, service-account and task-run contract types
 * shared by `@dsmatrix/protocol`, `@dsmatrix/server`, `@dsmatrix/runner` and `@dsmatrix/console`.
 * Zero `node:*` imports.
 * @module @dsmatrix/protocol/automation
 */

export const ACCOUNT_KINDS = ['human', 'service'] as const
export type AccountKind = typeof ACCOUNT_KINDS[number]

export const DEVICE_KINDS = ['desktop', 'web_cli', 'web_managed', 'computer_node'] as const
export type DeviceKind = typeof DEVICE_KINDS[number]

export const RUNNER_STATUSES = ['active', 'disabled', 'revoked'] as const
export type RunnerStatus = typeof RUNNER_STATUSES[number]

export const SCHEDULE_KINDS = ['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule'] as const
export type ScheduleKind = typeof SCHEDULE_KINDS[number]

export const SCHEDULE_SOURCE_KINDS = ['managed', 'personal_synced'] as const
export type ScheduleSourceKind = typeof SCHEDULE_SOURCE_KINDS[number]

export const OVERLAP_POLICIES = ['skip', 'queue'] as const
export type OverlapPolicy = typeof OVERLAP_POLICIES[number]

export const NOTIFY_POLICIES = ['on_failure', 'always'] as const
export type NotifyPolicy = typeof NOTIFY_POLICIES[number]

export const TASK_RUN_STATUSES = [
  'queued',
  'leased',
  'running',
  'awaiting_approval',
  'awaiting_takeover',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'handed_off',
] as const
export type TaskRunStatus = typeof TASK_RUN_STATUSES[number]

export const ACTIVE_TASK_RUN_STATUSES = [
  'leased',
  'running',
  'awaiting_approval',
  'awaiting_takeover',
] as const

export const TERMINAL_TASK_RUN_STATUSES = [
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'handed_off',
] as const

export const TASK_RUN_TRIGGER_KINDS = ['schedule', 'manual', 'remote', 'im', 'escalation_resume'] as const
export type TaskRunTriggerKind = typeof TASK_RUN_TRIGGER_KINDS[number]

export const TASK_RUN_EVENT_CHANNELS = ['ledger', 'ops'] as const
export type TaskRunEventChannel = typeof TASK_RUN_EVENT_CHANNELS[number]

export const TASK_RUN_EVENT_SEVERITIES = ['info', 'warn', 'error'] as const
export type TaskRunEventSeverity = typeof TASK_RUN_EVENT_SEVERITIES[number]

export const TASK_RUN_PERMISSION_MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const
export type TaskRunPermissionMode = typeof TASK_RUN_PERMISSION_MODES[number]

export const RUNNER_ID_HEADER = 'x-dsmatrix-runner-id'
export const RUNNER_PROOF_HEADER = 'x-dsmatrix-runner-proof'
export const RUNNER_LEASE_HEADER = 'x-dsmatrix-lease-token'

export const RUNNER_TOKEN_PREFIX = 'dsmrt_'
export const KB_RUN_TOKEN_PREFIX = 'kb-dsmatrix-run-'

export interface RunnerRegisterRequest {
  token: string
  name: string
  publicKey: string
  labels?: string[]
  maxConcurrency?: number
  version?: string
}

export interface RunnerRegisterResponse {
  runnerId: string
  tenantId: string
  departmentId: string | null
  name: string
  labels: string[]
  maxConcurrency: number
  serverUrl: string
  organization: { id: string; name: string }
  keys: Array<{ keyId: string; publicKey: string }>
}

export interface RunnerPollRequest {
  version?: string
  availableSlots?: number
  skillBlobs?: boolean
}

export interface RunnerInputAttachment {
  id: string
  fileName: string
  mimeType: string
  sha256: string
  sizeBytes: number
}

export interface RunnerLeasedRun {
  runId: string
  jobId: string | null
  userId: string
  leaseToken: string
  leaseExpiresAt: number
  leaseTtlMs?: number
  attempt: number
  maxAttempts: number
  timeoutSeconds: number
  permissionMode: TaskRunPermissionMode
  securityProfile: 'relaxed' | 'standard' | 'strict'
  kbPreloadFiles: boolean
  prompt: string
  inputAttachments?: RunnerInputAttachment[]
  dshSessionId?: string
  sessionPreset?: string | null
  signedDesiredState: unknown
  gatewayKey: string
  kbRunToken?: string
}

export interface RunnerPollResponse {
  run: RunnerLeasedRun | null
  pollIntervalMs?: number
}

export interface RunnerHeartbeatRequest {
  status?: 'running' | 'awaiting_approval' | 'awaiting_takeover'
  dshSessionId?: string
}

export interface RunnerHeartbeatResponse {
  ok: true
  leaseExpiresAt: number
  leaseTtlMs?: number
  cancel: boolean
}

export interface RunnerEventInput {
  dshSessionId: string
  channel: TaskRunEventChannel
  formatVersion: number
  seq: number
  eventType: string
  severity: TaskRunEventSeverity
  payload: Record<string, unknown>
  occurredAt: number
}

export interface RunnerEventsBatchRequest {
  events: RunnerEventInput[]
}

export interface RunnerEventsBatchResponse {
  accepted: number
  duplicates: number
}

export interface RunnerCompleteRequest {
  dshSessionId?: string
  exitCode: number | null
  exitSignal: string | null
  timedOut: boolean
  cancelled: boolean
  finalReason?: string
  errorSummary?: string
  /** Optional redacted plain-text summary of the final assistant message (capped at 16 KiB). */
  assistantReplyText?: string
}

export interface RunnerCompleteResponse {
  ok: true
  status: TaskRunStatus
  archivedCount: number
  archiveWarning?: string
}

export const WEB_WORKSPACE_STATUSES = ['starting', 'running', 'sleeping', 'error'] as const
export type WebWorkspaceStatus = typeof WEB_WORKSPACE_STATUSES[number]

export const WEB_TICKET_HEADER = 'x-dsmatrix-ticket'
export const CONTROL_BRIDGE_SOCKET_ENV = 'DSH_PRO_CONTROL_BRIDGE_SOCKET'
export const CONTROL_BRIDGE_TOKEN_ENV = 'DSH_PRO_CONTROL_BRIDGE_TOKEN'
export const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

export interface DeviceCodeStartRequest {
  client_id: string
}

export interface DeviceCodeStartResponse {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

export interface UserPreferencesPayload {
  manualPlugins?: string[]
  defaultModel?: { provider: string; model: string } | null
  uiPrefs?: Record<string, string | number | boolean>
}

export interface UserPreferencesResponse {
  manualPlugins: string[]
  defaultModel: { provider: string; model: string } | null
  uiPrefs: Record<string, string | number | boolean>
  updatedAt: string | null
}

export interface SessionCatalogEntryInput {
  dshSessionId: string
  title: string
  workspaceLabel?: string | null
  preset?: string | null
  turnCount?: number
  updatedAt?: number
  deletedAt?: number | null
  revision?: number
}

export interface SessionCatalogEntry {
  dshSessionId: string
  deviceId: string
  deviceHostname?: string
  deviceKind?: DeviceKind
  title: string
  workspaceLabel: string | null
  preset: string | null
  turnCount: number
  updatedAt: string
  deletedAt: string | null
}

export interface SessionCatalogSyncRequest {
  entries: SessionCatalogEntryInput[]
}

export interface SessionCatalogListResponse {
  sessions: SessionCatalogEntry[]
}

export interface PersonalScheduleSyncEntry {
  externalScheduleId: string
  name: string
  prompt: string
  scheduleKind: ScheduleKind
  scheduleExpr: string
  timeZone: string
  status: 'active' | 'paused' | 'ended'
  scheduledAt?: string | null
  lastDeliveryAt?: string | null
}

export interface PersonalScheduleDisableResult {
  externalScheduleId: string
  ok: boolean
  code?: string
  error?: string
}

export const PERSONAL_SCHEDULE_CHUNK_TARGET_BYTES = 512 * 1024

export interface PersonalScheduleSyncRequest {
  sourceDeviceId: string
  entries: PersonalScheduleSyncEntry[]
  disableResults?: PersonalScheduleDisableResult[]
}

export interface PersonalScheduleSyncResponse {
  ok: true
  synced: number
  disableExternalIds: string[]
}

export interface PersonalScheduleSyncChunkRequest {
  sourceDeviceId: string
  syncId: string
  chunkIndex: number
  totalChunks: number
  entries: PersonalScheduleSyncEntry[]
  disableResults?: PersonalScheduleDisableResult[]
}

export interface PersonalScheduleSyncChunkResponse {
  ok: true
  staged: boolean
  receivedChunks: number
  totalChunks: number
  synced?: number
  disableExternalIds?: string[]
}

export const WEB_WORKSPACE_KINDS = ['web', 'virtual_desktop'] as const
export type WebWorkspaceKind = typeof WEB_WORKSPACE_KINDS[number]

export const WORKSPACE_CAPABILITY_POLICY_MODES = ['enabled', 'disabled'] as const
export type WorkspaceCapabilityPolicyMode = typeof WORKSPACE_CAPABILITY_POLICY_MODES[number]

export const ON_DEMAND_CLOUD_WORKSPACE_NODE_ID = 'cloud-workspace:on-demand'

export interface ProfileWorkspacePolicySpec {
  cloudExecutionEnabled?: boolean
  defaultKind?: WebWorkspaceKind
  allowedKinds?: WebWorkspaceKind[]
  autoEscalateMode?: WorkspaceCapabilityPolicyMode
  browserPoolMode?: WorkspaceCapabilityPolicyMode
  vdIdleDemoteMinutes?: number
}

export interface DesiredWorkspacePolicy {
  cloudExecutionEnabled: boolean
  defaultKind: WebWorkspaceKind
  allowedKinds: WebWorkspaceKind[]
  autoEscalate: boolean
  browserPoolEnabled: boolean
  vdIdleDemoteMinutes: number
}

export interface WebWorkspaceTierQuotaSummary {
  webActive: number
  virtualDesktopActive: number
  virtualDesktopMaxActive: number
  totalActive: number
  totalMaxActive: number
}

export interface MemberWorkspaceSummary {
  workspaceId: string | null
  workspaceKind: WebWorkspaceKind
  pendingWorkspaceKind: WebWorkspaceKind | null
  status: WebWorkspaceStatus | null
  provisioned: boolean
  cloudExecutionEnabled: boolean
  allowedKinds: WebWorkspaceKind[]
  autoEscalate: boolean
  browserPoolEnabled: boolean
  lockedByAdmin: boolean
  virtualDesktopAvailable: boolean
  quota: WebWorkspaceTierQuotaSummary
}

export interface WorkspaceEscalateRequest {
  targetKind: 'virtual_desktop'
  sessionId: string
  reason: string
  currentRunId?: string
  resumePrompt?: string
}

export interface WorkspaceEscalateResponse {
  status: 'escalating'
  resumeRunId: string
}

export interface WorkspaceEscalateAckRequest {
  sessionId: string
  resumeRunId?: string
}

export interface BrowserPoolInteractiveElement {
  tag: string
  role?: string
  text: string
  selector: string
  type?: string
  href?: string
}

export interface BrowserPoolNavigateRequest {
  browserSessionId?: string
  url: string
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'
  timeoutMs?: number
}

export interface BrowserPoolNavigateResponse {
  browserSessionId: string
  finalUrl: string
  title: string
  textSummary: string
  interactiveElements: BrowserPoolInteractiveElement[]
}

export type BrowserPoolInteractAction = 'click' | 'fill' | 'type' | 'press' | 'scroll' | 'wait_for_selector'

export interface BrowserPoolInteractRequest {
  browserSessionId: string
  action: BrowserPoolInteractAction
  selector?: string
  text?: string
  key?: string
  deltaY?: number
  timeoutMs?: number
}

export interface BrowserPoolInteractResponse {
  browserSessionId: string
  finalUrl: string
  title: string
  textSummary: string
}

export interface BrowserPoolScreenshotRequest {
  browserSessionId: string
  fullPage?: boolean
}

export interface BrowserPoolScreenshotResponse {
  browserSessionId: string
  pngBase64: string
  width: number
  height: number
  bytes: number
  finalUrl: string
  title: string
}

export interface BrowserPoolCloseRequest {
  browserSessionId: string
}

export interface BrowserPoolCloseResponse {
  closed: boolean
  browserSessionId: string
}

export interface WebWorkspaceRecord {
  id: string
  userId: string
  userName?: string
  userEmail?: string | null
  userAccountKind?: 'human' | 'service'
  deviceId: string | null
  workspaceKind?: WebWorkspaceKind
  pendingWorkspaceKind?: WebWorkspaceKind | null
  kindLockedByAdmin?: boolean
  lastGuiActiveAt?: string | null
  vncAvailable?: boolean
  status: WebWorkspaceStatus
  volumeRef: string
  diskQuotaBytes: number
  memoryLimitBytes: number
  lastActiveAt: string | null
  startedAt: string | null
  stoppedAt: string | null
  updatedAt: string
  appUrl: string
}

export interface WebWorkspaceListResponse {
  workspaces: WebWorkspaceRecord[]
  orchestratorConfigured: boolean
  virtualDesktopConfigured?: boolean
  tierSummary?: WebWorkspaceTierQuotaSummary
  vdIdleDemoteMinutes?: number
}

export interface WebWorkspaceStatusResponse {
  id: string
  status: WebWorkspaceStatus
  workspaceKind?: WebWorkspaceKind
  pendingWorkspaceKind?: WebWorkspaceKind | null
  ready: boolean
  appUrl: string
  updatedAt: string
}

export const APPROVAL_REQUEST_KINDS = ['tool_approval', 'user_question', 'desktop_takeover'] as const
export type ApprovalRequestKind = typeof APPROVAL_REQUEST_KINDS[number]

export const APPROVAL_REQUEST_STATUSES = [
  'pending',
  'approved',
  'denied',
  'answered',
  'expired',
  'cancelled',
] as const
export type ApprovalRequestStatus = typeof APPROVAL_REQUEST_STATUSES[number]

export const IM_PROVIDERS = ['feishu', 'dingtalk', 'wecom', 'weixin'] as const
export type ImProvider = typeof IM_PROVIDERS[number]

export const IM_ACCOUNT_SCOPES = ['tenant', 'user'] as const
export type ImAccountScope = typeof IM_ACCOUNT_SCOPES[number]

export const IM_TRANSPORT_MODES = ['plugin_gateway', 'webhook'] as const
export type ImTransportMode = typeof IM_TRANSPORT_MODES[number]

export const IM_REPLY_BODY_MODES = ['summary', 'status_only'] as const
export type ImReplyBodyMode = typeof IM_REPLY_BODY_MODES[number]

export const IM_CAPABILITY_POLICY_MODES = ['enabled', 'disabled'] as const
export type ImCapabilityPolicyMode = typeof IM_CAPABILITY_POLICY_MODES[number]

export interface ProfileImPolicySpec {
  personalDmMode?: ImCapabilityPolicyMode
  personalWeixinMode?: ImCapabilityPolicyMode
  replyBodyMode?: ImReplyBodyMode
}

export interface EffectiveImPolicy {
  personalDmEnabled: boolean
  personalWeixinEnabled: boolean
  replyBodyMode: ImReplyBodyMode
}

export interface ImChannelAccountRecord {
  id: string
  provider: ImProvider
  scope: ImAccountScope
  ownerUserId: string | null
  ownerUserName?: string
  label: string
  transportMode: ImTransportMode
  externalBotId: string | null
  platform?: 'feishu' | 'lark'
  cardTemplateId?: string | null
  reusedIdentity?: boolean
  enabled: boolean
  revision: number
  poolTag: string
  status: 'connected' | 'connecting' | 'disconnected' | 'error'
  lastConnectedAt: string | null
  lastError: string | null
  revokedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ImPersonalAccountRecord {
  id: string
  provider: ImProvider
  label: string
  externalBotId: string | null
  status: 'connected' | 'connecting' | 'disconnected' | 'error'
  lastConnectedAt: string | null
  lastError: string | null
  updatedAt: string
}

export interface ImPersonalStatusResponse {
  gatewayConfigured: boolean
  personalDmEnabled: boolean
  personalWeixinEnabled: boolean
  replyBodyMode: ImReplyBodyMode
  tenantBots: Array<{
    id: string
    provider: ImProvider
    label: string
    status: 'connected' | 'connecting' | 'disconnected' | 'error'
    identityMatched: boolean
  }>
  personalAccounts: ImPersonalAccountRecord[]
}

export const IM_BINDING_TARGET_KINDS = ['web_workspace', 'computer_node', 'service_job'] as const
export type ImBindingTargetKind = typeof IM_BINDING_TARGET_KINDS[number]

export interface ApprovalRequestRecord {
  id: string
  shortCode?: string | null
  runId: string | null
  userId: string
  userName?: string
  subjectAccountKind?: 'human' | 'service'
  approverUserId: string | null
  approverName?: string | null
  deviceId: string | null
  deviceKind?: DeviceKind | null
  runnerId: string | null
  kind: ApprovalRequestKind
  toolName: string | null
  reason: string
  payload: Record<string, unknown>
  screenshotSha256: string | null
  status: ApprovalRequestStatus
  decision: Record<string, unknown> | null
  decidedBy: string | null
  decidedByName?: string | null
  vncAvailable?: boolean
  vncPath?: string | null
  canDecide?: boolean
  canOpenVnc?: boolean
  canViewScreenshot?: boolean
  allowedActions?: Array<DecideApprovalRequestInput['action']>
  createdAt: string
  expiresAt: string
  decidedAt: string | null
}

export interface CreateApprovalRequestInput {
  runId?: string | null
  approverUserId?: string | null
  deviceId?: string | null
  runnerId?: string | null
  kind: ApprovalRequestKind
  toolName?: string | null
  reason: string
  payload?: Record<string, unknown>
  screenshotSha256?: string | null
  timeoutSeconds?: number
}

export interface DecideApprovalRequestInput {
  action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel'
  note?: string
  answers?: Array<{ id: string; selected: string[]; custom?: string }>
}

export interface ImChannelBindingRecord {
  id: string
  provider: ImProvider
  accountId: string
  externalChatId: string
  externalUserId: string | null
  targetKind: ImBindingTargetKind
  targetUserId: string
  targetUserName?: string
  targetDeviceId: string | null
  targetDeviceName?: string | null
  targetJobId: string | null
  targetJobName?: string | null
  allowedUserIds: string[]
  allowedDeptIds: string[]
  allowPromptOverride: boolean
  enabled: boolean
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export interface ComputerNodeRecord {
  deviceId: string
  hostname: string
  platform: string
  arch: string
  deviceKind: DeviceKind
  workspaceId: string | null
  workspaceKind: WebWorkspaceKind | null
  workspaceStatus: WebWorkspaceStatus | null
  workspaceProvisioning?: 'provisioned' | 'on_demand'
  vncAvailable: boolean
  remoteDispatchEnabled: boolean
  online: boolean
  lastSeenAt: string
}

export interface CreateMemberRunRequest {
  targetDeviceId?: string
  targetCloudWorkspace?: boolean
  prompt: string
  dshSessionId?: string
  timeoutSeconds?: number
  permissionMode?: TaskRunPermissionMode
}

export interface DeviceRunPollResponse {
  run: RunnerLeasedRun | null
  pollIntervalMs?: number
}

export const QUEUE_DIAGNOSTIC_CODES = [
  'ready',
  'service_account_disabled',
  'no_registered_runners',
  'no_online_runners',
  'no_matching_department_runner',
  'no_matching_label_runner',
  'runner_capacity_full',
  'job_concurrency_full',
  'workspace_starting',
  'target_device_offline',
  'waiting_device_slot',
] as const
export type QueueDiagnosticCode = typeof QUEUE_DIAGNOSTIC_CODES[number]

export interface QueueDiagnostic {
  code: QueueDiagnosticCode
  matchedOnlineRunners: number
  totalOnlineRunners: number
  totalRegisteredRunners: number
  missingLabels?: string[]
}
