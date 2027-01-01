import type { LegacyImportDetection, RemovedLegacyPluginEntry } from '../../shared/legacy-import.ts'
import type { AgentRuntimeDiagnosticsView } from './shared/agent-runtime-copy.ts'

export type { AgentRuntimeDiagnosticsView }

export interface EnterpriseBranding {
  appName?: string
  workbenchTitle?: string
  logoSvg?: string
}

export interface CompanySkillItem {
  id: string
  title: string
  description?: string
  distribution: 'everyone' | 'optional' | 'profile'
  sourceProfiles?: string[]
  version: number
  updatedAt: string
  installed: boolean
}

export interface CompanySkillSubmissionItem {
  id: string
  skillId: string
  title: string
  description?: string
  note?: string
  fileCount?: number
  scriptCount?: number
  status: 'pending' | 'approved' | 'rejected'
  reviewNote?: string
  createdAt: string
  reviewedAt?: string
}

export interface EnterpriseAccountOverview {
  user: {
    id: string
    name: string
    email?: string
    hasPassword: boolean
  }
  passwordLoginMode: 'off' | 'admins_only' | 'all'
  profiles: Array<{ id: string; name: string; version: number }>
  deviceLimit: { max: number; policy: 'kick_oldest' | 'reject' }
  currentDeviceId: string
  devices: Array<{
    id: string
    hostname: string
    platform: string
    arch: string
    clientVersion: string
    deviceKind?: 'desktop' | 'web_cli' | 'web_managed' | 'computer_node'
    createdAt: string
    lastSeenAt: string
    current: boolean
  }>
}

export interface CompanyMcpItem {
  id: string
  title: string
  description?: string
  transport: 'stdio' | 'streamable-http'
  distribution: 'everyone' | 'optional' | 'profile'
  sourceProfiles?: string[]
  version: number
  updatedAt: string
  installed: boolean
}

export interface CompanyPluginItemView {
  name: string
  title: string
  description?: string
  version: string
  spec: string
  distribution: 'exact' | 'min' | 'seed' | 'manual' | 'optional'
  sourceProfiles?: string[]
  sourceType: 'hosted' | 'npm' | 'git'
  featured?: boolean
  installed: boolean
  active?: boolean
  installedVersion?: string
  satisfied: boolean
  actionRequired?: boolean
  canUninstall: boolean
  lastError?: string
  retryable?: boolean
}

export interface CompanyQuotaItem {
  id: string
  targetType: 'llm' | 'mcp'
  targetId: string | null
  scopeType: 'tenant' | 'department' | 'member_default' | 'user'
  period: 'minute' | '5h' | 'day' | 'week' | 'month'
  metric: 'tokens' | 'cost' | 'requests'
  amount: number
  used: number
  resetAt: string | null
  spent: boolean
  action: 'block' | 'fallback'
  fallbackModel: string | null
}

export interface MarketInstallation {
  state: 'unknown' | 'missing' | 'incomplete' | 'registered' | 'unregistered'
  version?: string
  owned: boolean
  uninstalled?: boolean
  disabledInProfile?: boolean
}

export interface CrossDeviceSessionItem {
  deviceId: string
  deviceKind?: 'desktop' | 'web_cli' | 'web_managed' | 'headless_runner' | 'computer_node'
  deviceName?: string
  deviceHostname?: string
  sessionId?: string
  dshSessionId?: string
  title: string
  workspaceLabel?: string | null
  updatedAt: number | string
}

export interface DesiredWorkspacePolicyView {
  readonly cloudExecutionEnabled: boolean
  readonly defaultKind: 'web' | 'virtual_desktop'
  readonly allowedKinds: readonly ('web' | 'virtual_desktop')[]
  readonly autoEscalate: boolean
  readonly browserPoolEnabled: boolean
  readonly vdIdleDemoteMinutes: number
}

export interface MemberWorkspaceSummaryView {
  workspaceId: string | null
  workspaceKind: 'web' | 'virtual_desktop'
  pendingWorkspaceKind: 'web' | 'virtual_desktop' | null
  status: 'sleeping' | 'starting' | 'running' | 'error' | null
  provisioned: boolean
  cloudExecutionEnabled: boolean
  allowedKinds: Array<'web' | 'virtual_desktop'>
  autoEscalate: boolean
  browserPoolEnabled: boolean
  lockedByAdmin: boolean
  virtualDesktopAvailable: boolean
  quota: {
    webActive: number
    virtualDesktopActive: number
    virtualDesktopMaxActive: number
    totalActive: number
    totalMaxActive: number
  }
}

export interface ComputerNodeItem {
  deviceId: string
  hostname: string
  platform: string
  arch: string
  deviceKind: 'desktop' | 'web_cli' | 'web_managed' | 'computer_node'
  workspaceId: string | null
  workspaceKind: 'web' | 'virtual_desktop' | null
  workspaceStatus?: 'sleeping' | 'starting' | 'running' | 'error' | null
  workspaceProvisioning?: 'provisioned' | 'on_demand'
  vncAvailable: boolean
  remoteDispatchEnabled: boolean
  online: boolean
  lastSeenAt: string
}

export interface MemberRunArtifactItem {
  id: string
  relPath: string
  sizeBytes: number
  mimeType: string | null
  downloadUrl: string
}

export interface PersonalScheduleSourceDeviceSummary {
  deviceId: string
  hostname: string | null
  count: number
}

export interface PersonalScheduleItem {
  id: string
  name: string
  prompt?: string
  scheduleKind?: string
  schedule_kind?: string
  scheduleExpr?: string
  schedule_expr?: string
  timeZone?: string
  time_zone?: string
  enabled?: boolean | number
  status?: string
  sourceDeviceId?: string | null
  source_device_id?: string | null
  targetDeviceId?: string | null
  target_device_id?: string | null
  sourceKind?: string
  source_kind?: string
  nextRunAt?: number | string | null
  next_run_at?: number | string | null
}

export interface OwnedServiceJobItem {
  id: string
  name: string
  serviceAccountId: string
  serviceAccountName: string
  scheduleKind: string
  scheduleExpr: string
  timeZone: string
  enabled: boolean
  nextRunAt: string | null
  lastRunStatus: string | null
}

export interface RunQueueDiagnosticView {
  code: string
  matchedOnlineRunners: number
  totalOnlineRunners: number
  totalRegisteredRunners: number
  missingLabels?: string[]
}

export interface MemberRunItem {
  id: string
  status: string
  triggerKind?: string
  trigger_kind?: string
  prompt: string
  serviceAccountId?: string
  serviceAccountName?: string
  jobName?: string | null
  queueDiagnostic?: RunQueueDiagnosticView | null
  targetDeviceId?: string | null
  target_device_id?: string | null
  deviceId?: string | null
  device_id?: string | null
  deviceName?: string | null
  parentRunId?: string | null
  handedOffToRunId?: string | null
  parent_run_id?: string | null
  handed_off_to_run_id?: string | null
  dshSessionId?: string | null
  dsh_session_id?: string | null
  imProvider?: string | null
  im_provider?: string | null
  imSessionId?: string | null
  im_session_id?: string | null
  createdAt?: number | string
  queued_at?: number | string
  startedAt?: number | string | null
  started_at?: number | string | null
  finishedAt?: number | string | null
  finished_at?: number | string | null
  cancelled?: boolean | number
  errorSummary?: string | null
  error_summary?: string | null
  artifacts?: MemberRunArtifactItem[]
}

export interface ApprovalItem {
  id: string
  runId: string | null
  userId: string
  userName?: string | null
  subjectAccountKind?: 'human' | 'service'
  approverUserId: string | null
  deviceId: string | null
  runnerId: string | null
  kind: 'tool_approval' | 'user_question' | 'desktop_takeover'
  toolName: string | null
  reason: string
  payload: Record<string, unknown>
  screenshotSha256: string | null
  status: 'pending' | 'approved' | 'denied' | 'answered' | 'expired' | 'cancelled'
  decision: Record<string, unknown> | null
  decidedBy: string | null
  createdAt: number | string
  expiresAt: number | string
  decidedAt: number | string | null
  vncAvailable?: boolean
  canDecide?: boolean
  canOpenVnc?: boolean
  allowedActions?: Array<'approve' | 'deny' | 'answer' | 'resume' | 'cancel'>
}

export interface PersonalImTenantBotView {
  id: string
  provider: 'feishu' | 'dingtalk' | 'wecom' | 'weixin'
  label: string
  status: string
  identityMatched: boolean
}

export interface PersonalImAccountView {
  id: string
  provider: 'feishu' | 'dingtalk' | 'wecom' | 'weixin'
  label: string
  externalBotId: string | null
  status: string
  lastConnectedAt: string | null
  lastError: string | null
  updatedAt: string
}

export interface PersonalImStatusView {
  gatewayConfigured: boolean
  personalDmEnabled: boolean
  personalWeixinEnabled: boolean
  replyBodyMode: 'summary' | 'status_only'
  tenantBots: PersonalImTenantBotView[]
  personalAccounts: PersonalImAccountView[]
}

export interface PersonalImBindCodeView {
  id: string
  code: string
  expiresAt: string
}

export interface PersonalWeixinQrSessionView {
  sessionId: string
  qrContent: string
  expiresAt: number
}

export interface PersonalWeixinQrPollView {
  status: 'pending' | 'scanned' | 'confirmed' | 'expired' | 'denied' | 'error'
  account?: PersonalImAccountView
  reason?: string
  error?: string
}

export interface RemoteWorkbenchCallResult<T = unknown> {
  ok: true
  value: T
}

export interface RemoteWorkbenchCallError {
  ok: false
  error: { message?: string; code?: string }
}

export type RemoteWorkbenchResult<T = unknown> = RemoteWorkbenchCallResult<T> | RemoteWorkbenchCallError | T

export interface RemoteWorkbenchApi {
  getStatus(signal?: AbortSignal): Promise<RemoteWorkbenchResult<ConnectionStatus>>
  getSkills(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; skills?: CompanySkillItem[]; error?: string }>>
  setSkillSubscription(skillId: string, installed: boolean, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ saved: boolean; skills?: CompanySkillItem[]; synced?: boolean; error?: string }>>
  listSkillSubmissions?(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; submissions?: CompanySkillSubmissionItem[]; error?: string }>>
  submitSkill?(payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; submissions?: CompanySkillSubmissionItem[]; error?: string }>>
  withdrawSkillSubmission?(id: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; submissions?: CompanySkillSubmissionItem[]; error?: string }>>
  getMcps(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; mcps?: CompanyMcpItem[]; error?: string }>>
  setMcpSubscription(mcpId: string, installed: boolean, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ saved: boolean; mcps?: CompanyMcpItem[]; synced?: boolean; error?: string }>>
  getPlugins(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; plugins?: CompanyPluginItemView[]; error?: string }>>
  installPlugin?(name: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ plugins?: CompanyPluginItemView[]; installed: boolean; error?: string }>>
  removePlugin?(name: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ plugins?: CompanyPluginItemView[]; removed: boolean; error?: string }>>
  installAllPlugins?(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok?: boolean; plugins?: CompanyPluginItemView[]; attempted: number; succeeded: number; failed: number; errors: string[] }>>
  getQuotas(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; timeZone?: string; quotas?: CompanyQuotaItem[]; error?: string }>>
  getAccount(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; account?: EnterpriseAccountOverview; error?: string }>>
  revokeDevice(deviceId: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; account?: EnterpriseAccountOverview; error?: string }>>
  changePassword(payload: { currentPassword: string; newPassword: string }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; error?: string }>>
  getPreferences(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; preferences?: unknown; error?: string }>>
  updatePreferences(patch: unknown, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; preferences?: unknown; error?: string }>>
  listSessions(options?: { deviceId?: string; limit?: number }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; sessions?: CrossDeviceSessionItem[]; error?: string }>>
  enterpriseAction(action: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; cancelled?: boolean; error?: string }>>
  getSecurityState(signal?: AbortSignal): Promise<RemoteWorkbenchResult<SecurityGuardStateView>>
  listComputerNodes?(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; nodes?: ComputerNodeItem[]; error?: string }>>
  listSchedules?(options?: { cursor?: string; limit?: number; sourceDeviceId?: string }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; schedules?: PersonalScheduleItem[]; ownedServiceJobs?: OwnedServiceJobItem[]; hasMore?: boolean; nextCursor?: string | null; totalCount?: number; sourceDevices?: PersonalScheduleSourceDeviceSummary[]; error?: string }>>
  listRuns?(status?: string, options?: { cursor?: string; ownedCursor?: string; limit?: number }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; runs?: MemberRunItem[]; ownedServiceRuns?: MemberRunItem[]; hasMore?: boolean; nextCursor?: string | null; ownedServiceHasMore?: boolean; ownedServiceNextCursor?: string | null; error?: string }>>
  getRunDetail?(runId: string, options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; detail?: unknown; error?: string }>>
  createRun?(payload: { targetDeviceId?: string; targetCloudWorkspace?: boolean; prompt: string; dshSessionId?: string; timeoutSeconds?: number }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; run?: MemberRunItem; error?: string }>>
  cancelRun?(runId: string, reason?: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; result?: unknown; error?: string }>>
  listApprovals?(status?: string, options?: { cursor?: string; limit?: number; sort?: 'created_desc' | 'expires_asc' }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; approvals?: ApprovalItem[]; hasMore?: boolean; nextCursor?: string | null; error?: string }>>
  decideApproval?(id: string, payload: { action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel'; note?: string; answers?: Array<{ id: string; selected: string[]; custom?: string }> }, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; approval?: ApprovalItem; error?: string }>>
  requestVncTicket?(id: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; ticket?: string; url?: string; expiresAt?: string; error?: string }>>
  requestArtifactDownloadTicket?(id: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; ticket?: string; url?: string; expiresAt?: string; error?: string }>>
  getApprovalScreenshot?(id: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; dataUrl?: string | null; error?: string }>>
  getWorkspace?(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; workspace?: MemberWorkspaceSummaryView | null; error?: string }>>
  getPersonalIm?(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; im?: PersonalImStatusView; error?: string }>>
  createPersonalImBindCode?(provider: string, accountId?: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; bindCode?: PersonalImBindCodeView; error?: string }>>
  startPersonalWeixinQr?(signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; session?: PersonalWeixinQrSessionView; error?: string }>>
  pollPersonalWeixinQr?(qrId: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; result?: PersonalWeixinQrPollView; error?: string }>>
  unbindPersonalImAccount?(accountId: string, signal?: AbortSignal): Promise<RemoteWorkbenchResult<{ ok: boolean; error?: string }>>
}

export interface ConnectionStatus {
  mode: 'local' | 'enterprise'
  runtimeEnvironment?: 'desktop' | 'web_cli' | 'web_managed'
  targetUrl: string
  desktopVersion: string
  dshVersion: string | null
  canSwitch: boolean
  childPid?: number
  lastError?: string
  runtimeSource?: 'bundled'
  installedDshVersion?: string
  dshDataHome?: string
  dshHomeOverridden?: boolean
  trayIconEnabled?: boolean
  computerNodeMode?: boolean
  allowRemoteDispatch?: boolean
  emergencyStopShortcut?: string
  emergencyStopShortcutRegistered?: boolean
  emergencyStopLatched?: boolean
  emergencyStopLastError?: string
  nodeModeRestartRequired?: boolean
  networkProxyMode?: 'system' | 'direct' | 'custom'
  networkProxyUrl?: string
  resolvedSystemProxy?: string
  networkProxyRestartRequired?: boolean
  localSecurityRestartRequired?: boolean
  pluginRegistryMode?: 'auto' | 'npmmirror' | 'official' | 'custom'
  pluginRegistryUrl?: string
  pluginRegistryRestartRequired?: boolean
  bundledMarketEnabled?: boolean
  marketRestartAvailable?: boolean
  bundledMarketInstallation?: MarketInstallation
  legacyImport?: LegacyImportDetection | null
  legacyImportRemovedPluginDetails?: RemovedLegacyPluginEntry[]
  legacyImportPendingPlugins?: string[]
  legacyBackupDirs?: string[]
  legacyImportRemovedPlugins?: string[]
  legacyAgentRuntimePresent?: boolean
  legacyAgentRuntimeDir?: string
  agentRuntime?: AgentRuntimeDiagnosticsView
  enterprise?: {
    mode: 'personal' | 'file' | 'server' | 'invalid'
    organization?: string
    user?: string
    revision?: number
    offline?: boolean
    signed?: boolean
    lastCheckedAt?: number
    managedFile?: string
    updates?: { feedManaged: boolean; autoCheck?: boolean; force?: boolean; minVersion?: string }
    available?: string
    personalAllowed?: boolean
    joinable?: boolean
    joined?: boolean
    webManaged?: boolean
    workspace?: DesiredWorkspacePolicyView | null
    schedule?: { personalEnabled?: boolean }
    knowledgeEnabled?: boolean
    policy?: { models: string[]; defaultModel?: string; deniedTools: string[] }
    branding?: EnterpriseBranding
    problems?: string[]
  }
}

export interface UpdateInfo {
  fileName: string
  currentVersion: string
  availableVersion: string
  notes?: string
  pubDate?: string
}

export interface UpdateState {
  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'restartRequired' | 'upToDate'
    | 'unsupportedPlatform' | 'error'
  currentVersion: string
  info: UpdateInfo | null
  progress: { total: number; downloaded: number; percent: number } | null
  error: string | null
  failure?: 'check' | 'download' | 'install'
  manualInstallReason?: 'linux' | 'mac-permission'
  dismissed: boolean
  mandatory?: boolean
}

export type WorkbenchKnowledgeSpaceType = 'department' | 'project'

export interface WorkbenchKnowledgeCreationPolicy {
  enabled: boolean
  allowedSpaceTypes: WorkbenchKnowledgeSpaceType[]
  crossDeptAllowed: boolean
  maxSpacesPerCreator: number
  createdCount: number
}

export interface WorkbenchKnowledgeOrgPickerDepartment {
  id: string
  name: string
  parentId: string | null
}

export interface WorkbenchKnowledgeOrgPickerUser {
  id: string
  name: string
  email?: string
  departmentId: string | null
}

export interface WorkbenchKnowledgeOrgPickerData {
  departments: WorkbenchKnowledgeOrgPickerDepartment[]
  users: WorkbenchKnowledgeOrgPickerUser[]
  crossDeptAllowed: boolean
  selfUserId?: string
}

export interface WorkbenchKnowledgeSpaceMemberWrite {
  userId: string
  permission: 'read' | 'maintain'
}

export interface WorkbenchCreateKnowledgeSpaceInput {
  name: string
  slug: string
  description?: string
  syncPolicy?: 'auto' | 'optional'
  allowContributions?: boolean
  initialMembers?: WorkbenchKnowledgeSpaceMemberWrite[]
}

export interface WorkbenchUpdateKnowledgeSpaceInput {
  name?: string
  description?: string | null
  syncPolicy?: 'auto' | 'optional'
  allowContributions?: boolean
}

export interface WorkbenchKnowledgeSpace {
  id: string
  slug: string
  name: string
  description?: string
  spaceType?: WorkbenchKnowledgeSpaceType
  isManager?: boolean
  permission: 'read' | 'maintain'
  syncPolicy: 'auto' | 'optional'
  subscribed: boolean
  allowContributions?: boolean
  maintainPrefixes?: string[]
  folders?: string[]
  manifestRevision?: number
  manifestHash?: string
  status: 'idle' | 'syncing' | 'synced' | 'error' | 'locked' | 'auth_error'
  fileCount: number
  totalBytes: number
  syncedFiles: number
  lockedFiles?: string[]
  lockedFilesCount?: number
  lastError?: string
}

export interface WorkbenchKnowledgeSubmission {
  id: string
  userId: string
  userName?: string
  spaceId: string
  spaceName?: string
  relPath: string
  title: string
  mimeType: string
  sha256: string
  sizeBytes: number
  note?: string
  status: 'pending' | 'approved' | 'rejected'
  reviewNote?: string
  createdAt: string
  reviewedAt?: string
}

export interface WorkbenchKnowledgeSpaceMember {
  id: string
  name: string
  email?: string
  departmentId: string | null
  departmentName?: string
  spacePermission: 'read' | 'maintain' | 'manage'
  protectedOutOfScope?: boolean
}

export interface WorkbenchKnowledgeFolderPermission {
  id: string
  pathPrefix: string
  targetType: 'user' | 'department' | 'tenant'
  targetId: string
  targetName?: string
  targetEmail?: string
  departmentName?: string
  permission: 'read' | 'maintain'
}

export interface WorkbenchKnowledgeDocument {
  id: string
  spaceId: string
  slug: string
  relPath: string
  name: string
  title: string
  sizeBytes: number
  version: number
  docRevision?: number
  mimeType: string
  sha256: string
  updatedAt: string
  tags: string[]
}

export interface WorkbenchKnowledgeDocConcurrency {
  expectedVersion?: number
  expectedRevision?: number
}

export interface WorkbenchKnowledgePreview {
  kind: 'markdown' | 'csv' | 'text' | 'image' | 'pdf' | 'unsupported'
  fileName: string
  relPath: string
  mimeType: string
  sizeBytes: number
  version?: number
  text?: string
  dataUrl?: string
  previewUrl?: string
  truncated?: boolean
  totalBytes?: number
  localPath?: string
  reason?: 'too_large' | 'binary'
}

export interface WorkbenchKnowledgeDownload {
  fileName: string
  relPath: string
  mimeType: string
  sizeBytes: number
  base64: string
}

export interface WorkbenchKnowledgeAccessTicket {
  url: string
  expiresAt: string
  fileName: string
  sizeBytes: number
  mimeType: string
  mode: 'download' | 'preview'
}

export interface WorkbenchKnowledgeSnapshot {
  enabled: boolean
  knowledgeDir: string
  syncing: boolean
  authError?: string
  maxFileBytes?: number
  limits?: { maxFileBytes: number; autoSyncMaxFileBytes: number }
  spaces: WorkbenchKnowledgeSpace[]
  creationPolicy?: WorkbenchKnowledgeCreationPolicy
  updatedAt: number
}

export interface WorkbenchKnowledgeActions {
  syncNow(): Promise<{ ok: boolean; error?: string }>
  setSubscription(spaceId: string, subscribed: boolean): Promise<{ ok: boolean; error?: string }>
  listSpaceDocuments(spaceId: string): Promise<{ ok: boolean; documents?: WorkbenchKnowledgeDocument[]; error?: string }>
  listSpaceTree?(spaceId: string): Promise<{ ok: boolean; documents?: WorkbenchKnowledgeDocument[]; folders?: string[]; error?: string }>
  previewDocument(spaceId: string, relPath: string): Promise<{ ok: boolean; preview?: WorkbenchKnowledgePreview; error?: string }>
  downloadDocument(spaceId: string, relPath: string): Promise<{ ok: boolean; file?: WorkbenchKnowledgeDownload; downloadUrl?: string; fileName?: string; error?: string }>
  uploadFile?(spaceId: string, relPath: string, file: File, options?: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void }): Promise<{ ok: boolean; error?: string }>
  deleteDocument?(spaceId: string, docId: string, expected?: WorkbenchKnowledgeDocConcurrency): Promise<{ ok: boolean; error?: string; errorCode?: string }>
  moveDocument?(spaceId: string, docId: string, nextRelPath: string, targetSpaceId?: string, expected?: WorkbenchKnowledgeDocConcurrency): Promise<{ ok: boolean; error?: string; errorCode?: string }>
  createFolder?(spaceId: string, path: string): Promise<{ ok: boolean; path?: string; error?: string }>
  renameFolder?(spaceId: string, fromPrefix: string, toPrefix: string, targetSpaceId?: string): Promise<{ ok: boolean; error?: string; errorCode?: string }>
  deleteFolder?(spaceId: string, path: string, recursive?: boolean): Promise<{ ok: boolean; error?: string; errorCode?: string }>
  listSpaceMembers?(spaceId: string): Promise<{ ok: boolean; members?: WorkbenchKnowledgeSpaceMember[]; error?: string }>
  listFolderPermissions?(spaceId: string): Promise<{ ok: boolean; permissions?: WorkbenchKnowledgeFolderPermission[]; error?: string }>
  setFolderSharers?(spaceId: string, pathPrefix: string, userIds: string[]): Promise<{ ok: boolean; error?: string }>
  listSubmissions?(spaceId?: string): Promise<{ ok: boolean; submissions?: WorkbenchKnowledgeSubmission[]; error?: string }>
  reviewSubmission?(submissionId: string, decision: 'approve' | 'reject', reviewNote?: string): Promise<{ ok: boolean; error?: string }>
  previewSubmission?(submissionId: string): Promise<{ ok: boolean; preview?: WorkbenchKnowledgePreview; error?: string }>
  downloadSubmission?(submissionId: string): Promise<{ ok: boolean; file?: WorkbenchKnowledgeDownload; downloadUrl?: string; fileName?: string; error?: string }>
  withdrawSubmission?(submissionId: string): Promise<{ ok: boolean; error?: string }>
  getOrgPicker?(): Promise<{ ok: boolean; data?: WorkbenchKnowledgeOrgPickerData; error?: string }>
  createSpace?(payload: WorkbenchCreateKnowledgeSpaceInput): Promise<{ ok: boolean; space?: WorkbenchKnowledgeSpace; error?: string; errorCode?: string }>
  updateSpace?(spaceId: string, patch: WorkbenchUpdateKnowledgeSpaceInput): Promise<{ ok: boolean; space?: WorkbenchKnowledgeSpace; error?: string }>
  archiveSpace?(spaceId: string): Promise<{ ok: boolean; error?: string }>
  updateSpaceMembers?(spaceId: string, members: WorkbenchKnowledgeSpaceMemberWrite[]): Promise<{ ok: boolean; members?: WorkbenchKnowledgeSpaceMember[]; error?: string }>
}

export interface WorkbenchNavigatePayload {
  target: 'workbench' | 'settings'
  tab?: 'overview' | 'capabilities' | 'skills' | 'mcps' | 'plugins' | 'knowledge' | 'execution' | 'quotas' | 'client' | 'connection' | 'general' | 'security' | 'runtime' | 'account' | 'im' | 'enterprise' | 'diagnostics' | 'updates'
}

export type DiagnosticsPrivacyLevelView = 'anonymous' | 'enterprise-it'

export interface DiagnosticsRedactionReportView {
  privacyLevel: DiagnosticsPrivacyLevelView
  totalRedactions: number
  counts: {
    secret: number
    path: number
    identity: number
    privateHost: number
    urlParam: number
    truncated: number
  }
  excludedDataNotice: string[]
}

export interface DiagnosticsProbeSummaryView {
  total: number
  ok: number
  failed: number
  skipped: number
}

export interface DiagnosticsRequestOptionsView {
  privacyLevel?: DiagnosticsPrivacyLevelView
  includeProbes?: boolean
}

export interface LocalSecurityGuardrailsView {
  protectSensitiveRead: boolean
  blockDangerousCommands: boolean
  preventSecretLeakage: boolean
  promptRemotePlaintextHttp: boolean
}

export interface SecurityGuardEventView {
  eventId: string
  at: string
  action: 'security.blocked' | 'security.redacted' | 'security.detected' | 'security.prompted' | 'security.queue_dropped'
  ruleId: string
  category: 'file' | 'command' | 'dlp' | 'network' | 'tool' | 'mcp' | 'system'
  source: 'gateway-hard' | 'enterprise-soft' | 'personal-soft' | 'enterprise' | 'personal'
  tool?: string
  targetType?: string
  matchCount?: number
  hmacFingerprint?: string
}

export interface SecurityGuardPolicyView {
  locked?: boolean
  profile?: 'relaxed' | 'standard' | 'strict'
  disallowDangerFullAccess?: boolean
  disablePtcNodeApi?: boolean
  files?: {
    protectSensitiveRead?: boolean
    protectEnvFiles?: boolean
    boundary?: { mode: 'workspace' | 'allowlisted-roots' | 'host'; roots?: string[] }
    rules?: unknown[]
  }
  commands?: {
    enabled?: boolean
    categories?: Record<string, { effect: 'allow' | 'prompt' | 'deny' }>
    optionalHardening?: { wsl?: boolean; osascript?: boolean }
  }
  network?: {
    egress?: {
      allowDomains?: string[]
      denyDomains?: string[]
      allowIntranetHttp?: boolean
      remoteHttpEffect?: 'allow' | 'prompt' | 'deny'
    }
  }
  dlp?: {
    enabled?: boolean
    action?: 'audit' | 'redact' | 'block'
  }
  gatewayDlpSummary?: {
    enabled: boolean
    action: 'audit' | 'redact' | 'block'
  }
}

import type { SecurityGuardStateView, SecuritySessionActionInput } from './security-types.ts'
export type { SecurityGuardStateView, SecuritySessionActionInput, SecuritySessionAllowanceEntryView, SecuritySessionAllowancesView } from './security-types.ts'

export interface DesktopBridge {
  platform: string
  versions: { electron: string; chrome: string; node: string }
  connection: {
    restart(): Promise<{ started: boolean; error?: string }>
    getStatus(): Promise<ConnectionStatus>
    enterpriseAction(action: 'sync' | 'diagnostics' | 'sign-out' | 'sign-out-confirmed' | 'use-personal' | 'use-organisation'): Promise<{ ok: boolean; cancelled?: boolean; error?: string }>
    previewJoinOrganisation?(server: string): Promise<{ ok: boolean; organization?: { id: string; name: string }; server?: string; check?: { checked: boolean; plainHttp: boolean }; confirmationToken?: string; error?: string }>
    joinOrganisation(server: string, options?: { confirmed?: boolean; confirmationToken?: string }): Promise<{ saved: boolean; cancelled?: boolean; error?: string }>
    enterpriseSkills(): Promise<{ ok: boolean; skills?: CompanySkillItem[]; error?: string }>
    setEnterpriseSkill(skill: { id: string; installed: boolean }): Promise<{ saved: boolean; skills?: CompanySkillItem[]; synced?: boolean; error?: string }>
    enterpriseMcps(): Promise<{ ok: boolean; mcps?: CompanyMcpItem[]; error?: string }>
    setEnterpriseMcp(mcp: { id: string; installed: boolean }): Promise<{ saved: boolean; mcps?: CompanyMcpItem[]; synced?: boolean; error?: string }>
    enterprisePlugins?(): Promise<{ ok: boolean; plugins?: CompanyPluginItemView[]; error?: string }>
    installEnterprisePlugin?(payload: { name: string }): Promise<{ plugins?: CompanyPluginItemView[]; installed: boolean; error?: string }>
    removeEnterprisePlugin?(payload: { name: string }): Promise<{ plugins?: CompanyPluginItemView[]; removed: boolean; error?: string }>
    installAllEnterprisePlugins?(): Promise<{ ok?: boolean; plugins?: CompanyPluginItemView[]; attempted: number; succeeded: number; failed: number; errors: string[] }>
    enterpriseQuotas(): Promise<{ ok: boolean; timeZone?: string; quotas?: CompanyQuotaItem[]; error?: string }>
    enterpriseAccount?(): Promise<{ ok: boolean; account?: EnterpriseAccountOverview; error?: string }>
    enterpriseSessions?(options?: { deviceId?: string; limit?: number }): Promise<{ ok: boolean; sessions?: CrossDeviceSessionItem[]; error?: string }>
    enterprisePreferences?(): Promise<{ ok: boolean; preferences?: unknown; error?: string }>
    revokeEnterpriseDevice?(id: string): Promise<{ ok: boolean; account?: EnterpriseAccountOverview; error?: string }>
    changeEnterprisePassword?(payload: { currentPassword: string; newPassword: string }): Promise<{ ok: boolean; error?: string }>
    enterpriseSkillSubmissions?(): Promise<{ ok: boolean; submissions?: CompanySkillSubmissionItem[]; error?: string }>
    submitEnterpriseSkill?(payload: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }): Promise<{ ok: boolean; submissions?: CompanySkillSubmissionItem[]; error?: string }>
    withdrawEnterpriseSkillSubmission?(id: string): Promise<{ ok: boolean; submissions?: CompanySkillSubmissionItem[]; error?: string }>
    enterpriseComputerNodes?(): Promise<{ ok: boolean; nodes?: ComputerNodeItem[]; error?: string }>
    enterpriseSchedules?(options?: { cursor?: string; limit?: number; sourceDeviceId?: string }): Promise<{ ok: boolean; schedules?: PersonalScheduleItem[]; ownedServiceJobs?: OwnedServiceJobItem[]; hasMore?: boolean; nextCursor?: string | null; totalCount?: number; sourceDevices?: PersonalScheduleSourceDeviceSummary[]; error?: string }>
    setEnterpriseNodeMode?(payload: { computerNodeMode?: boolean; allowRemoteDispatch?: boolean; emergencyStopShortcut?: string }): Promise<{ ok: boolean; computerNodeMode?: boolean; allowRemoteDispatch?: boolean; emergencyStopShortcut?: string; restartRequired?: boolean; error?: string }>
    enterpriseWorkspace?(): Promise<{ ok: boolean; workspace?: MemberWorkspaceSummaryView | null; error?: string }>
    enterprisePersonalIm?(): Promise<{ ok: boolean; im?: PersonalImStatusView; error?: string }>
    createEnterpriseImBindCode?(provider: string, accountId?: string): Promise<{ ok: boolean; bindCode?: PersonalImBindCodeView; error?: string }>
    startEnterpriseWeixinQr?(): Promise<{ ok: boolean; session?: PersonalWeixinQrSessionView; error?: string }>
    pollEnterpriseWeixinQr?(qrId: string): Promise<{ ok: boolean; result?: PersonalWeixinQrPollView; error?: string }>
    unbindEnterpriseImAccount?(accountId: string): Promise<{ ok: boolean; error?: string }>
    enterpriseRuns?(status?: string, options?: { cursor?: string; ownedCursor?: string; limit?: number }): Promise<{ ok: boolean; runs?: MemberRunItem[]; ownedServiceRuns?: MemberRunItem[]; hasMore?: boolean; nextCursor?: string | null; ownedServiceHasMore?: boolean; ownedServiceNextCursor?: string | null; error?: string }>
    enterpriseRunDetail?(runId: string, options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string }): Promise<{ ok: boolean; detail?: unknown; error?: string }>
    createEnterpriseRun?(payload: { targetDeviceId?: string; targetCloudWorkspace?: boolean; prompt: string; dshSessionId?: string; timeoutSeconds?: number }): Promise<{ ok: boolean; run?: MemberRunItem; error?: string }>
    cancelEnterpriseRun?(runId: string, reason?: string): Promise<{ ok: boolean; result?: unknown; error?: string }>
    enterpriseApprovals?(status?: string, options?: { cursor?: string; limit?: number; sort?: 'created_desc' | 'expires_asc' }): Promise<{ ok: boolean; approvals?: ApprovalItem[]; hasMore?: boolean; nextCursor?: string | null; error?: string }>
    decideEnterpriseApproval?(id: string, payload: { action: 'approve' | 'deny' | 'answer' | 'resume' | 'cancel'; note?: string; answers?: Array<{ id: string; selected: string[]; custom?: string }> }): Promise<{ ok: boolean; approval?: ApprovalItem; error?: string }>
    enterpriseApprovalScreenshot?(id: string): Promise<{ ok: boolean; dataUrl?: string | null; error?: string }>
    openEnterpriseTakeoverVnc?(approvalId: string): Promise<{ ok: boolean; error?: string }>
    downloadEnterpriseRunArtifact?(artifactId: string, suggestedName?: string): Promise<{ ok: boolean; cancelled?: boolean; filePath?: string; sizeBytes?: number; error?: string }>
    triggerEnterpriseEmergencyStop?(): Promise<{ ok: boolean; cancelled: number; error?: string }>
    setNetworkProxy?(payload: { mode: 'system' | 'direct' | 'custom'; url?: string }): Promise<{ saved: boolean; networkProxyMode?: string; networkProxyUrl?: string; resolvedSystemProxy?: string; applied?: boolean; restartRequired?: boolean; error?: string }>
    setPluginRegistry?(payload: { mode: 'auto' | 'npmmirror' | 'official' | 'custom'; url?: string }): Promise<{ saved: boolean; pluginRegistryMode?: string; pluginRegistryUrl?: string; applied?: boolean; restartRequired?: boolean; error?: string }>
    setBundledMarketEnabled(enabled: boolean): Promise<{ enabled: boolean }>
    setTrayIconEnabled?(enabled: boolean): Promise<{ saved: boolean; trayIconEnabled: boolean; error?: string }>
    getLegacyImportInfo?(): Promise<{
      detection: LegacyImportDetection | null
      backupDirs: string[]
      removedPlugins: RemovedLegacyPluginEntry[]
    }>
    requestLegacyImport?(options?: { sourceDataDir?: string }): Promise<{ started: boolean; error?: string }>
    dismissRemovedPlugins?(): Promise<{ ok: boolean }>
    subscribe?(listener: (status: ConnectionStatus) => void): () => void
  }
  agentRuntime?: {
    setSource(source: 'auto' | 'bundled', options?: { confirmInPage?: boolean }): Promise<{ saved: boolean; needsInstall?: boolean; restartRequired?: boolean; activeTasks?: boolean; error?: string }>
    importZip(): Promise<{ ok: boolean; version?: string; activated?: boolean; error?: string; cancelled?: boolean }>
    installBuiltin?(): Promise<{ ok: boolean; version?: string; error?: string }>
    recheck?(): Promise<{ ok: boolean; restartRequired?: boolean; error?: string }>
    repair(): Promise<{ ok: boolean; error?: string }>
    remove(): Promise<{ ok: boolean; error?: string }>
    cleanupLegacy?(): Promise<{ ok: boolean; removed?: boolean; error?: string }>
    copyInfo(): Promise<{ ok: boolean; text?: string; redactionCount?: number; error?: string }>
  }
  diagnostics?: {
    preview(options?: DiagnosticsRequestOptionsView): Promise<{
      ok: boolean
      summary: string
      privacyLevel: DiagnosticsPrivacyLevelView
      redaction: DiagnosticsRedactionReportView
      probeSummary: DiagnosticsProbeSummaryView
      error?: string
    }>
    copySummary(options?: DiagnosticsRequestOptionsView): Promise<{
      ok: boolean
      text?: string
      privacyLevel?: DiagnosticsPrivacyLevelView
      redactionCount?: number
      probeSummary?: DiagnosticsProbeSummaryView
      error?: string
    }>
    exportBundle(options?: DiagnosticsRequestOptionsView): Promise<{
      ok: boolean
      cancelled?: boolean
      filePath?: string
      sizeBytes?: number
      privacyLevel?: DiagnosticsPrivacyLevelView
      redactionCount?: number
      error?: string
    }>
  }
  security?: {
    getState(): Promise<SecurityGuardStateView>
    updateLocal(patch: Partial<LocalSecurityGuardrailsView> & { sessionAction?: SecuritySessionActionInput }): Promise<
      ({ ok: true } & SecurityGuardStateView) | { ok: false; error?: string }
    >
    clearLocalAudit?(): Promise<{ ok: boolean; removed?: number; error?: string }>
  }
  update: {
    getStatus(): Promise<UpdateState>
    check(): Promise<{ hasUpdate: false } | { hasUpdate: true; info: UpdateInfo }>
    install(): Promise<{ started: boolean; error?: string; cancelled?: boolean }>
    dismiss(): Promise<void>
    subscribe?(listener: (state: UpdateState) => void): () => void
  }
  workbench?: {
    notifyMounted(info: { mounted: boolean; hasSidebar?: boolean }): void
    onNavigate(listener: (payload: WorkbenchNavigatePayload) => void): () => void
  }
  openConnectionSettings?(): void
}

export interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface CordisClientContext {
  get?(name: string): unknown
  effect(callback: () => void | (() => void), label?: string): () => void
  inject(deps: readonly string[], callback: (ctx: CordisClientContext) => void | (() => void)): () => void
  on?(event: string, listener: (...args: unknown[]) => void): () => void
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(namespace: string): (key: string, params?: Record<string, string | number>) => string
    getSnapshot(): { active: string; current?: string; revision: number }
    subscribe(listener: () => void): () => void
  }
  layout: {
    selectPanel(id: string | null): void
    panelInfo: SnapshotSource<{ activePanelId?: string | null; activePanel?: string | null }>
  }
  slots: {
    inject(key: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  remote?: {
    $mount?(contribution: unknown): Promise<(() => Promise<void> | void)> | (() => Promise<void> | void)
    workbench?: RemoteWorkbenchApi
    $stream?<T>(options: {
      name: string
      open: (signal: AbortSignal) => AsyncIterable<T>
      ended: (accepted: boolean) => Error
      carrierFailed?: (error: unknown) => void
    }): AsyncIterable<{ value: T; accept(): void }> & { dispose(): Promise<void> | void }
    knowledge?: {
      getSnapshot(signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeSnapshot } | { ok: false; error: { message?: string; code?: string } }>
      watch(signal: AbortSignal): AsyncIterable<WorkbenchKnowledgeSnapshot>
      syncNow(signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeSnapshot } | { ok: false; error: { message?: string; code?: string } }>
      setSubscription(spaceId: string, subscribed: boolean, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeSnapshot } | { ok: false; error: { message?: string; code?: string } }>
      listSpaceDocuments(spaceId: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeDocument[] } | { ok: false; error: { message?: string; code?: string } }>
      listSpaceTree?(spaceId: string, signal?: AbortSignal): Promise<{ ok: true; value: { documents: WorkbenchKnowledgeDocument[]; folders: string[] } } | { ok: false; error: { message?: string; code?: string } }>
      previewDocument(spaceId: string, relPath: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgePreview } | { ok: false; error: { message?: string; code?: string } }>
      downloadDocument(spaceId: string, relPath: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeDownload } | { ok: false; error: { message?: string; code?: string } }>
      requestDocumentTicket?(spaceId: string, relPath: string, mode?: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeAccessTicket | { unsupported: true } } | { ok: false; error: { message?: string; code?: string } }>
      requestSubmissionTicket?(submissionId: string, mode?: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeAccessTicket | { unsupported: true } } | { ok: false; error: { message?: string; code?: string } }>
      beginUpload?(spaceId: string, relPath: string, title?: string, note?: string, totalBytes?: number, signal?: AbortSignal): Promise<{ ok: true; value: { uploadId: string } } | { ok: false; error: { message?: string; code?: string } }>
      appendUploadChunk?(uploadId: string, chunkBase64: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      finishUpload?(uploadId: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean; id: string } } | { ok: false; error: { message?: string; code?: string } }>
      abortUpload?(uploadId: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      deleteDocument?(spaceId: string, docId: string, expected: WorkbenchKnowledgeDocConcurrency | undefined, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      moveDocument?(spaceId: string, docId: string, nextRelPath: string, targetSpaceId: string | undefined, expected: WorkbenchKnowledgeDocConcurrency | undefined, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      createFolder?(spaceId: string, path: string, signal?: AbortSignal): Promise<{ ok: true; value: { path: string; created: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      renameFolder?(spaceId: string, fromPrefix: string, toPrefix: string, targetSpaceId: string | undefined, signal?: AbortSignal): Promise<{ ok: true; value: { fromPrefix: string; toPrefix: string; targetSpaceId?: string; movedDocuments: number } } | { ok: false; error: { message?: string; code?: string } }>
      deleteFolder?(spaceId: string, path: string, recursive?: boolean, signal?: AbortSignal): Promise<{ ok: true; value: { path: string; deletedDocuments: number; deletedFolders: number } } | { ok: false; error: { message?: string; code?: string } }>
      listSpaceMembers?(spaceId: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeSpaceMember[] } | { ok: false; error: { message?: string; code?: string } }>
      listFolderPermissions?(spaceId: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeFolderPermission[] } | { ok: false; error: { message?: string; code?: string } }>
      setFolderSharers?(spaceId: string, pathPrefix: string, userIds: string[], signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      listSubmissions?(spaceId?: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeSubmission[] } | { ok: false; error: { message?: string; code?: string } }>
      reviewSubmission?(submissionId: string, decision: string, reviewNote?: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      previewSubmission?(submissionId: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgePreview } | { ok: false; error: { message?: string; code?: string } }>
      downloadSubmission?(submissionId: string, signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeDownload } | { ok: false; error: { message?: string; code?: string } }>
      withdrawSubmission?(submissionId: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean } } | { ok: false; error: { message?: string; code?: string } }>
      getOrgPicker?(signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeOrgPickerData } | { ok: false; error: { message?: string; code?: string } }>
      createSpace?(payload: WorkbenchCreateKnowledgeSpaceInput, signal?: AbortSignal): Promise<{ ok: true; value: { space: WorkbenchKnowledgeSpace; snapshot: WorkbenchKnowledgeSnapshot } } | { ok: false; error: { message?: string; code?: string } }>
      updateSpace?(spaceId: string, patch: WorkbenchUpdateKnowledgeSpaceInput, signal?: AbortSignal): Promise<{ ok: true; value: { space: WorkbenchKnowledgeSpace; snapshot: WorkbenchKnowledgeSnapshot } } | { ok: false; error: { message?: string; code?: string } }>
      archiveSpace?(spaceId: string, signal?: AbortSignal): Promise<{ ok: true; value: { ok: boolean; snapshot: WorkbenchKnowledgeSnapshot } } | { ok: false; error: { message?: string; code?: string } }>
      updateSpaceMembers?(spaceId: string, members: WorkbenchKnowledgeSpaceMemberWrite[], signal?: AbortSignal): Promise<{ ok: true; value: WorkbenchKnowledgeSpaceMember[] } | { ok: false; error: { message?: string; code?: string } }>
    }
  }
  connection?: {
    readonly state?: SnapshotSource<'connected' | 'connecting' | 'disconnected' | string>
    readonly generation?: SnapshotSource<unknown>
    readonly reconnect?: () => void
  }
  modules?: {
    readonly entries?: {
      readonly releaseChange?: SnapshotSource<unknown>
    }
  }
  sessions?: {
    readonly list?: {
      getSnapshot(): { readonly phase?: string; readonly byId?: Readonly<Record<string, { readonly id: string; readonly updatedAt?: number; readonly retainedBy?: { readonly mainView?: number } }>> }
      subscribe?(listener: () => void): () => void
    }
    binding?(sessionId: string): unknown
    scope?(sessionId: string): unknown
  }
  workspaces?: {
    readonly list?: { getSnapshot(): { readonly phase?: string; readonly items?: readonly { readonly workspaceId: unknown; readonly sessionIds: readonly string[]; readonly createdAt?: string }[] } }
    initializeDefault?(signal?: AbortSignal): Promise<{ readonly workspaceId?: unknown } | undefined>
  }
  uiWorkspace?: {
    openSession?(sessionId: string): void
    openWorkspace?(workspaceId: unknown, onSession?: (sessionId: string) => void): Promise<unknown>
  }
  conversation?: {
    readonly input?: {
      requestDraftInitialization?(binding: unknown, options: { prompt: string; whenDraftExists: 'keep' }): string
      for?(scope: unknown): {
        readonly state?: SnapshotSource<{ readonly draft?: string; readonly attachmentIds?: readonly unknown[]; readonly phase?: string; readonly occurrences?: readonly unknown[] }>
        setDraft(prompt: string): void
        removeAttachment?(id: unknown): void | boolean
      }
    }
  }
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string
