import type {
  AgentRuntimePythonMode,
  CuaMode,
  DesiredState,
  EnterpriseBranding,
  ManagedMcpServer,
  ManagedSkill,
  McpTransport,
  ModelApi,
  ModelEntry,
  ModelInputModality,
  ModelReasoningEfforts,
  ModelReasoningLevel,
  ModelRoute,
  PluginInstallPolicy,
  ProtocolSecurityProfileTier,
  RequiredPlugin,
} from '@dsmatrix/protocol/desired-state'
import type {
  KnowledgeLibraryEntry,
  KnowledgeLibraryRef,
  ProfileSpec,
} from '@dsmatrix/protocol/profile'
import type {
  ApprovalRequestKind,
  ApprovalRequestStatus,
  ImAccountScope,
  ImBindingTargetKind,
  ImChannelAccountRecord,
  ImProvider,
  ImTransportMode,
  OverlapPolicy,
  ProfileImPolicySpec,
  ProfileWorkspacePolicySpec,
  QueueDiagnostic,
  QueueDiagnosticCode,
  RunnerStatus,
  ScheduleKind,
  TaskRunEventChannel,
  TaskRunEventSeverity,
  TaskRunPermissionMode,
  TaskRunStatus,
  TaskRunTriggerKind,
  WebWorkspaceKind,
  WebWorkspaceTierQuotaSummary,
} from '@dsmatrix/protocol/automation'
import type { ToolCapability, ToolCapabilityDefinition } from '@dsmatrix/security-policy/catalog'
import type { Child } from './ui.ts'

export type {
  AgentRuntimePythonMode,
  CuaMode,
  DesiredState,
  EnterpriseBranding,
  ImAccountScope,
  ImChannelAccountRecord,
  ImTransportMode,
  KnowledgeLibraryEntry,
  KnowledgeLibraryRef,
  ManagedMcpServer,
  ManagedSkill,
  McpTransport,
  ModelApi,
  ModelEntry,
  ModelInputModality,
  ModelReasoningEfforts,
  ModelReasoningLevel,
  ModelRoute,
  PluginInstallPolicy,
  ProfileImPolicySpec,
  ProfileSpec,
  ProfileWorkspacePolicySpec,
  ProtocolSecurityProfileTier,
  QueueDiagnostic,
  QueueDiagnosticCode,
  RequiredPlugin,
  ScheduleKind,
  ToolCapability,
  ToolCapabilityDefinition,
}

export type RoleName = 'member' | 'admin' | 'sysadmin' | 'secadmin' | 'auditor' | 'bootstrap'

export interface ConsoleCapabilities {
  canWrite?: boolean
  canManageSystem?: boolean
  canManageSecurity?: boolean
  canManageKbGlobal?: boolean
  canCreateKbSpace?: boolean
  canViewAudit?: boolean
  consoleScope?: string
  [key: string]: unknown
}

export interface ConsoleCrumb {
  label: string
  href?: string
}

export interface ConsoleNavCounts {
  members: number
  devices: number
  profiles: number
  kbPendingSubmissions: number
  skillPendingSubmissions: number
  pendingApprovals: number
  [key: string]: number
}

export interface ConsoleAuthHealth {
  devLoginEnabled?: boolean
  formalSsoCount?: number
  passwordLoginMode?: string
  verifiedSsoAdminCount?: number
  activeAdminCount?: number
  passwordAdminCount?: number
}

export interface ConsoleSignInMethod {
  id: string
  label: string
  labels?: Record<string, string>
}

export interface ConsoleBootstrapInfo {
  authenticated?: boolean
  open?: boolean
  hasAdmin?: boolean
  devLogin?: boolean
  passwordLoginMode?: string
  serverVersion?: string
  organization?: { id?: string; name?: string } | null
  signIn?: ConsoleSignInMethod[]
}

export interface ConsoleOrganization {
  id: string
  name: string
  revision?: number
  allowPersonal?: boolean
  threeAdminMode?: boolean
  branding?: EnterpriseBranding | null
  [key: string]: unknown
}

export interface ConsoleMe {
  userId?: string | null
  id?: string | null
  name?: string | null
  email?: string | null
  role: RoleName
  readOnly?: boolean
  bootstrap?: boolean
  bootstrapOpen?: boolean
  hasPassword?: boolean
  passwordRequired?: boolean
  today?: string
  timeZone?: string
  capabilities?: ConsoleCapabilities | null
  organization?: ConsoleOrganization | null
  authHealth?: ConsoleAuthHealth | null
  gateway?: string
  gatewayUrl?: string
  gatewayCredential?: string
  publicUrl?: string
  features?: {
    orchestrator?: boolean
    virtualDesktop?: boolean
    browserPool?: boolean
    imGateway?: boolean
  }
  serverVersion?: string
  protocolVersion?: number
  customTlsCa?: boolean
  customTlsCaFingerprint?: string | null
  counts?: ConsoleNavCounts
  [key: string]: unknown
}

export interface ConsoleContext {
  me: ConsoleMe
  counts: ConsoleNavCounts
  signal: AbortSignal
  query: URLSearchParams
  isCurrent?: () => boolean
  replaceHash: (nextHash: string) => void
  render: (crumbs: readonly ConsoleCrumb[], content: Child) => void
  setCrumbs: (crumbs: readonly ConsoleCrumb[]) => void
  refresh: () => Promise<void>
  setDirty: (flag: boolean, scope?: string) => void
  canWrite: () => boolean
  canManageSystem: () => boolean
  canManageSecurity: () => boolean
  canManageKbGlobal: () => boolean
  canCreateKbSpace: () => boolean
  canViewAudit: () => boolean
  isKbManagerOnly: () => boolean
  editOrganization: () => void
  changeOwnPassword: () => void
  getSessionDraft: <T = unknown>(key: string) => T | null
  setSessionDraft: (key: string, value: unknown) => void
  signOut: (nextHref?: string) => Promise<void>
  handleSelfPasswordReset: () => void
}

export interface DepartmentRecord {
  id: string
  parent_id: string | null
  name: string
  source?: string | null
  external_id?: string | null
  [key: string]: unknown
}

export interface ConsoleUserRecord {
  id: string
  name: string
  email?: string | null
  role?: RoleName
  status?: string
  account_kind?: 'human' | 'service'
  department_id?: string | null
  source?: string | null
  external_id?: string | null
  attributes?: Record<string, string>
  has_password?: boolean
  locked_until?: number | null
  can_create_kb_space?: boolean | number
  created_at?: number
  updated_at?: number
  [key: string]: unknown
}

export type DeviceStateKey =
  | 'current'
  | 'pending'
  | 'attention'
  | 'offline'
  | 'evicted'
  | 'revoked'
  | 'left'
  | 'personal'

export interface ConsoleDeviceRecord {
  id: string
  user_id?: string
  user_name?: string | null
  user_email?: string | null
  status: string
  mode?: string | null
  applied_result?: string | null
  applied_revision?: number | null
  last_seen_at: number
  in_sync?: boolean
  hostname?: string | null
  platform?: string | null
  arch?: string | null
  device_kind?: string | null
  remote_dispatch_enabled?: number | null
  client_version?: string | null
  dsh_version?: string | null
  problems?: string[]
  agent_runtime?: Record<string, unknown> | null
  [key: string]: unknown
}

export interface TargetRef {
  type: 'tenant' | 'department' | 'user'
  id: string
}

export interface BindingRecord {
  id: string
  profile_id: string
  target_type: 'tenant' | 'department' | 'user'
  target_id: string | null
  created_at?: number
  [key: string]: unknown
}

export interface ProfileRecord {
  id: string
  name: string
  description?: string | null
  spec: ProfileSpec
  current_version?: number
  archived_at?: number | null
  updated_at?: number
  created_at?: number
  [key: string]: unknown
}

export interface CatalogUpstreamRecord {
  id: string
  name: string
  baseUrl?: string
  base_url?: string
  api?: ModelApi
  builtin?: boolean
  hasKey?: boolean
  [key: string]: unknown
}

export interface CatalogModelRecord {
  id: string
  name?: string | null
  upstreamId?: string
  upstream_id?: string
  enabled?: boolean
  recommended?: boolean
  contextWindow?: number | null
  maxTokens?: number | null
  input?: ModelInputModality[]
  reasoningEfforts?: false | ModelReasoningEfforts | null
  tags?: string[]
  prices?: { input?: number | null; output?: number | null; cacheRead?: number | null }
  inputPrice?: number | null
  outputPrice?: number | null
  cacheReadPrice?: number | null
  [key: string]: unknown
}

export interface OutboundPolicySummary {
  mode?: 'public' | 'intranet' | 'allow-all'
  allowPrivateEndpoints: boolean
  allowedPrivateHosts: string[]
}

export interface ModelCatalogData {
  upstreams: CatalogUpstreamRecord[]
  models: CatalogModelRecord[]
  outboundPolicy?: OutboundPolicySummary
}

export interface AuditEventRecord {
  id?: string
  seq?: number
  at: number
  action: string
  actorId?: string | null
  actorName?: string | null
  actorEmail?: string | null
  source?: string | null
  targetType?: string | null
  targetId?: string | null
  ip?: string | null
  hash?: string | null
  detail?: Record<string, unknown>
  [key: string]: unknown
}

export interface IdentityHeaderRule {
  header: string
  value: string
  required?: boolean
}

export interface ServiceAccountRecord {
  id: string
  name: string
  status: 'active' | 'disabled'
  department_id: string | null
  departmentName?: string | null
  departmentMissing?: boolean
  owner_user_id: string | null
  ownerName?: string | null
  jobCount?: number
  attributes?: Record<string, string>
  created_at: number
}

export interface RunnerRecord {
  id: string
  department_id: string | null
  departmentName?: string | null
  departmentMissing?: boolean
  name: string
  labels: string[]
  max_concurrency: number
  status: RunnerStatus
  version: string | null
  last_seen_at: number | null
  created_at: number
  revoked_at: number | null
  online?: boolean
  activeRuns?: number
}

export interface ServiceAccountSummaryResponse {
  account: ServiceAccountRecord
  effectiveProfiles: Array<{
    id: string
    name: string
    sourceType: 'tenant' | 'department' | 'user'
    sourceName: string | null
  }>
  capabilities: {
    models: string[]
    mcps: string[]
    skills: string[]
  }
  kbSpaces: Array<{
    id: string
    name: string
    permission: 'read' | 'maintain' | 'manage'
  }>
  jobs: Array<{
    id: string
    name: string
    enabled: boolean
    scheduleKind: ScheduleKind
    scheduleExpr: string
    timeZone: string
    nextRunAt: number | null
    lastRunStatus: string | null
  }>
  dispatch: QueueDiagnostic
  runners: Array<{
    id: string
    name: string
    status: RunnerStatus
    online: boolean
    departmentId: string | null
    departmentName: string | null
    departmentMissing?: boolean
    labels: string[]
    maxConcurrency: number
    activeRuns: number
  }>
}

export interface RunnerTokenRecord {
  id: string
  department_id: string | null
  departmentName?: string | null
  departmentMissing?: boolean
  name: string
  labels: string[]
  labels_json?: string
  max_uses: number | null
  used_count: number
  expires_at: number | null
  created_at: number
  revoked_at: number | null
}

export interface ScheduledJobRecord {
  id: string
  name: string
  owner_user_id: string
  ownerName?: string
  source_kind?: 'managed' | 'personal_synced'
  source_device_id?: string | null
  external_schedule_id?: string | null
  remote_disable_requested_at?: number | null
  remote_disable_result?: string | null
  prompt: string
  schedule_kind: ScheduleKind
  schedule_expr: string
  time_zone: string
  runnerLabels: string[]
  allowedModels: string[] | null
  default_model: string | null
  allowedMcpIds: string[]
  allowedSkillIds: string[] | null
  allowedKbSpaceIds: string[]
  kbPreloadFiles: boolean
  security_profile: 'relaxed' | 'standard' | 'strict'
  permission_mode: TaskRunPermissionMode
  max_concurrency: number
  overlap_policy: OverlapPolicy
  max_attempts: number
  timeout_seconds: number
  archive_kb_space_id: string | null
  archiveKbSpaceName?: string | null
  archive_kb_prefix: string | null
  target_device_id?: string | null
  targetDeviceOwnerMismatch?: boolean
  notify_policy?: 'on_failure' | 'always'
  promptPrivate?: boolean
  enabled: boolean
  schedule_version?: number
  scheduleVersion?: number
  next_run_at: number | null
  last_run_at: number | null
  last_run_status: TaskRunStatus | 'admin_disable_requested' | 'admin_disabled' | `admin_disable_failed:${string}` | null
  created_at: number
}

export type WebWorkspaceStatus = 'sleeping' | 'starting' | 'running' | 'error'

export interface WorkspaceDeviceSyncProfile {
  id: string
  name: string
  version: number
}

export interface WorkspaceDeviceSyncSummary {
  deviceId: string
  status: string
  appliedRevision: number | null
  servedRevision: number | null
  appliedResult: string | null
  appliedProblems: string[]
  appliedAt: number | null
  lastSeenAt: number
  inSync: boolean
  profiles: WorkspaceDeviceSyncProfile[]
}

export interface WebWorkspaceConsoleRecord {
  id: string
  userId: string
  userName?: string
  userEmail?: string | null
  userAccountKind?: 'human' | 'service'
  deviceId: string | null
  deviceSync?: WorkspaceDeviceSyncSummary | null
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
  publicUrl?: string
  workspaces: WebWorkspaceConsoleRecord[]
  total?: number
  limit?: number
  offset?: number
  hasMore?: boolean
  orchestratorConfigured: boolean
  virtualDesktopConfigured?: boolean
  browserPoolConfigured?: boolean
  orchestratorDriver?: 'docker' | 'kubernetes' | null
  diskQuotaEnforced?: boolean | null
  vdIdleDemoteMinutes?: number
  tierSummary?: WebWorkspaceTierQuotaSummary
}

export interface TaskRunRecord {
  id: string
  job_id: string | null
  jobName?: string | null
  trigger_kind: TaskRunTriggerKind
  triggered_by: string | null
  user_id: string
  userName?: string
  subjectAccountKind?: 'human' | 'service'
  contentPrivate?: boolean
  runner_id: string | null
  runnerName?: string | null
  device_id?: string | null
  target_device_id?: string | null
  deviceName?: string | null
  parentRunId?: string | null
  handedOffToRunId?: string | null
  parent_run_id?: string | null
  handed_off_to_run_id?: string | null
  status: TaskRunStatus
  attempt: number
  max_attempts: number
  dsh_session_id: string | null
  exit_code: number | null
  exit_signal: string | null
  timedOut: boolean
  cancelled: boolean
  final_reason: string | null
  error_summary: string | null
  prompt?: string | null
  final_reply_text?: string | null
  queued_at: number
  started_at: number | null
  finished_at: number | null
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  cost_micros: number
  mcp_calls: number
  denial_count: number
  queueDiagnostic?: QueueDiagnostic | null
}

export interface TaskRunEventRecord {
  id: string
  run_id: string
  dsh_session_id: string
  channel: TaskRunEventChannel
  format_version: number
  seq: number
  event_type: string
  severity: TaskRunEventSeverity
  payload: unknown
  payloadBytes?: number
  payloadTruncated?: boolean
  occurred_at: number
  received_at: number
}

export interface TaskRunEventsMeta {
  order: 'asc' | 'desc'
  returnedCount: number
  totalCount: number
  truncatedCount?: number
  hasMore: boolean
  nextCursor: string | null
  truncatedByBytes: boolean
}

export interface TaskRunArtifactRecord {
  id: string
  run_id: string
  rel_path: string
  sha256: string
  sizeBytes: number
  mime_type: string | null
  kb_space_id: string | null
  kb_document_id: string | null
  created_at: number
  downloadUrl: string
}

export interface ConsoleApprovalRecord {
  id: string
  runId: string | null
  userId: string
  userName?: string | null
  subjectAccountKind?: 'human' | 'service'
  approverUserId: string | null
  approverName?: string | null
  deviceId: string | null
  runnerId: string | null
  kind: ApprovalRequestKind
  toolName: string | null
  reason: string
  payload: Record<string, unknown>
  screenshotSha256: string | null
  status: ApprovalRequestStatus
  decision: Record<string, unknown> | null
  decidedBy: string | null
  createdAt: string
  expiresAt: string
  decidedAt: string | null
  vncAvailable?: boolean
  canDecide?: boolean
  canOpenVnc?: boolean
  canViewScreenshot?: boolean
  allowedActions?: Array<'approve' | 'deny' | 'answer' | 'resume' | 'cancel'>
}

export interface ConsoleImBindingRecord {
  id: string
  provider: ImProvider
  accountId?: string | null
  externalChatId: string
  externalThreadId?: string | null
  externalUserId?: string | null
  targetKind: ImBindingTargetKind
  targetUserId: string
  targetUserName?: string | null
  targetJobId: string | null
  targetJobName?: string | null
  targetDeviceId: string | null
  targetDeviceName?: string | null
  allowedUserIds?: string[]
  allowedDeptIds?: string[]
  allowPromptOverride?: boolean
  enabled: boolean
  createdAt: string
  updatedAt?: string
}

export interface TaskRunDetailResponse {
  run: TaskRunRecord
  events: TaskRunEventRecord[]
  eventsMeta?: TaskRunEventsMeta
  artifacts: TaskRunArtifactRecord[]
  artifactCount?: number
  approvals?: ConsoleApprovalRecord[]
}
