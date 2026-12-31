import type {
  ApprovalRequestRecord,
  ClientAccountOverview,
  ClientSkillSubmission,
  ComputerNodeRecord,
  CreateApprovalRequestInput,
  CreateMemberRunRequest,
  DecideApprovalRequestInput,
  PersonalScheduleSyncChunkRequest,
  PersonalScheduleSyncChunkResponse,
  PersonalScheduleSyncRequest,
  PersonalScheduleSyncResponse,
  QuotaListResponse,
  SessionCatalogEntry,
  SessionCatalogEntryInput,
  UserPreferencesPayload,
  UserPreferencesResponse,
} from '@dsmatrix/protocol'
import type { ControllerBaseDeps } from './controller-types.ts'
import { SessionError } from './server-session.ts'

export interface SessionRpcDeps extends Pick<
  ControllerBaseDeps,
  | 'zh'
  | 'active'
  | 'serverSession'
  | 'triggerMissingSession'
  | 'triggerTerminalSessionError'
  | 'runAuthenticatedSessionCall'
> {}

export function createEnterpriseSessionRpc(deps: SessionRpcDeps) {
  const {
    zh,
    active,
    serverSession,
    triggerMissingSession,
    triggerTerminalSessionError,
    runAuthenticatedSessionCall,
  } = deps

  async function companyQuotas(): Promise<QuotaListResponse> {
    const current = serverSession()
    if (!active() || current === undefined) return { timeZone: 'UTC', quotas: [] }
    if (!current.isSignedIn()) {
      void triggerMissingSession()
      return { timeZone: 'UTC', quotas: [] }
    }
    try {
      return await current.listQuotas()
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      throw error
    }
  }

  /** Account overview: effective profiles, active devices, password status. */
  async function companyAccount(): Promise<ClientAccountOverview> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看账号与设备信息', 'Sign in to your organisation to view account and device information'),
      current => current.getAccount(),
    )
  }

  /** Self-revoke one of the current user's other devices. */
  async function revokeOwnDevice(id: string): Promise<ClientAccountOverview> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能管理设备', 'Sign in to your organisation to manage devices'),
      async (current) => {
        await current.revokeDevice(id)
        return current.getAccount()
      },
    )
  }

  /** Change the current user's local password (also signs out other devices). */
  async function changeOwnPassword(currentPassword: string, newPassword: string): Promise<void> {
    await runAuthenticatedSessionCall(
      zh('登录企业账号后才能修改密码', 'Sign in to your organisation to change your password'),
      current => current.changePassword(currentPassword, newPassword),
    )
  }

  /** List skill submissions sent by the current employee. */
  async function companySkillSubmissions(): Promise<ClientSkillSubmission[]> {
    const current = serverSession()
    if (!active() || current === undefined) return []
    if (!current.isSignedIn()) {
      void triggerMissingSession()
      return []
    }
    try {
      return await current.listSkillSubmissions()
    } catch (error) {
      if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required')) {
        void triggerTerminalSessionError(error)
      }
      throw error
    }
  }

  /** Submit a skill proposal to the organisation for administrator review. */
  async function submitCompanySkill(input: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }): Promise<ClientSkillSubmission[]> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能提交 Skill 审核', 'Sign in to your organisation to submit skills'),
      async (current) => {
        await current.submitSkill(input)
        return current.listSkillSubmissions()
      },
    )
  }

  /** Withdraw a pending skill submission created by the current employee. */
  async function withdrawCompanySkillSubmission(id: string): Promise<ClientSkillSubmission[]> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能撤回 Skill 投稿', 'Sign in to your organisation to withdraw skill submissions'),
      async (current) => {
        await current.withdrawSkillSubmission(id)
        return current.listSkillSubmissions()
      },
    )
  }

  async function getPreferences(): Promise<UserPreferencesResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能读取偏好设置', 'Sign in to your organisation to read preferences'),
      current => current.getPreferences(),
    )
  }

  async function updatePreferences(patch: UserPreferencesPayload): Promise<UserPreferencesResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能更新偏好设置', 'Sign in to your organisation to update preferences'),
      current => current.updatePreferences(patch),
    )
  }

  async function listSessionCatalog(options?: { deviceId?: string; limit?: number }): Promise<{ sessions: SessionCatalogEntry[] }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能读取跨端会话目录', 'Sign in to your organisation to view cross-device sessions'),
      current => current.listSessionCatalog(options),
    )
  }

  async function syncSessionCatalog(entries: SessionCatalogEntryInput[]): Promise<{ ok: true; synced: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能同步会话目录', 'Sign in to your organisation to sync session catalog'),
      current => current.syncSessionCatalog(entries),
    )
  }

  async function syncPersonalSchedules(payload: PersonalScheduleSyncRequest): Promise<PersonalScheduleSyncResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能同步个人定时任务', 'Sign in to your organisation to sync personal schedules'),
      current => current.syncPersonalSchedules(payload),
    )
  }

  async function syncPersonalScheduleChunk(payload: PersonalScheduleSyncChunkRequest): Promise<PersonalScheduleSyncChunkResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能同步个人定时任务', 'Sign in to your organisation to sync personal schedules'),
      current => current.syncPersonalScheduleChunk(payload),
    )
  }

  async function listComputerNodes(): Promise<{ nodes: ComputerNodeRecord[] }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看可用电脑节点', 'Sign in to your organisation to view computer nodes'),
      current => current.listComputerNodes(),
    )
  }

  async function listSchedules(options?: { cursor?: string; limit?: number; sourceDeviceId?: string }): Promise<{
    schedules: unknown[]
    ownedServiceJobs: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    totalCount?: number
    sourceDevices?: unknown[]
  }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看个人定时任务', 'Sign in to your organisation to view personal schedules'),
      current => current.listSchedules(options),
    )
  }

  async function updateComputerNode(deviceId: string, patch: { remoteDispatchEnabled?: boolean; deviceKind?: 'desktop' | 'computer_node' }): Promise<{ ok: boolean }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能修改电脑节点设置', 'Sign in to your organisation to update computer node settings'),
      current => current.updateComputerNode(deviceId, patch),
    )
  }

  async function getWorkspace(): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看云端工作区状态', 'Sign in to your organisation to view cloud workspace status'),
      current => current.getWorkspace(),
    )
  }

  async function getPersonalIm(): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看 IM 渠道状态', 'Sign in to your organisation to view IM channel status'),
      current => current.getPersonalIm(),
    )
  }

  async function createPersonalImBindCode(provider: string, accountId?: string): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能生成 IM 绑定码', 'Sign in to your organisation to generate an IM bind code'),
      current => current.createPersonalImBindCode(provider, accountId),
    )
  }

  async function startPersonalWeixinQr(): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能扫码绑定个人微信', 'Sign in to your organisation to bind personal Weixin'),
      current => current.startPersonalWeixinQr(),
    )
  }

  async function pollPersonalWeixinQr(qrId: string): Promise<Record<string, unknown>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查询微信扫码状态', 'Sign in to your organisation to poll Weixin QR status'),
      current => current.pollPersonalWeixinQr(qrId),
    )
  }

  async function unbindPersonalImAccount(accountId: string): Promise<{ ok: boolean }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能解除个人 IM 绑定', 'Sign in to your organisation to unbind a personal IM account'),
      current => current.unbindPersonalImAccount(accountId),
    )
  }

  async function listRuns(
    status?: string,
    options?: { cursor?: string; ownedCursor?: string; limit?: number },
  ): Promise<{
    runs: unknown[]
    ownedServiceRuns: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    ownedServiceHasMore?: boolean
    ownedServiceNextCursor?: string | null
  }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看任务记录', 'Sign in to your organisation to view task runs'),
      current => current.listRuns(status, options),
    )
  }

  async function getRunDetail(
    runId: string,
    options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string },
  ): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看任务详情', 'Sign in to your organisation to view run details'),
      current => current.getRunDetail(runId, options),
    )
  }

  async function createRun(input: CreateMemberRunRequest): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能派发远程任务', 'Sign in to your organisation to dispatch remote tasks'),
      current => current.createRun(input),
    )
  }

  async function cancelRun(runId: string, reason?: string): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能取消任务', 'Sign in to your organisation to cancel tasks'),
      current => current.cancelRun(runId, reason),
    )
  }

  async function emergencyStopDeviceRuns(reason = 'emergency_stop'): Promise<{
    ok: boolean
    cancelled: number
    remainingActive: number
    failedRunIds: string[]
    error?: string
  }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能执行紧急停止', 'Sign in to your organisation to trigger emergency stop'),
      current => current.emergencyStopDeviceRuns(reason),
    )
  }

  async function pollDeviceRun(signal?: AbortSignal): Promise<import('@dsmatrix/protocol').DeviceRunPollResponse> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能接收远程任务', 'Sign in to your organisation to receive remote tasks'),
      current => current.pollDeviceRun(signal),
    )
  }

  async function heartbeatDeviceRun(runId: string, leaseToken: string, body: import('@dsmatrix/protocol').RunnerHeartbeatRequest, signal?: AbortSignal): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能更新任务心跳', 'Sign in to your organisation to update task heartbeats'),
      current => current.heartbeatDeviceRun(runId, leaseToken, body, signal),
    )
  }

  async function postDeviceRunEvents(runId: string, leaseToken: string, body: import('@dsmatrix/protocol').RunnerEventsBatchRequest): Promise<{ accepted: number; duplicates: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能上报任务日志', 'Sign in to your organisation to upload task events'),
      current => current.postDeviceRunEvents(runId, leaseToken, body),
    )
  }

  async function completeDeviceRun(runId: string, leaseToken: string, body: import('@dsmatrix/protocol').RunnerCompleteRequest): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能提交任务结果', 'Sign in to your organisation to submit task results'),
      current => current.completeDeviceRun(runId, leaseToken, body),
    )
  }

  async function uploadDeviceRunArtifact(
    runId: string,
    leaseToken: string,
    relPath: string,
    data: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<unknown> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能上传输出文件', 'Sign in to your organisation to upload output files'),
      current => current.uploadDeviceRunArtifact(runId, leaseToken, relPath, data, contentType),
    )
  }

  async function downloadDeviceRunInputAttachment(
    runId: string,
    leaseToken: string,
    attachmentId: string,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能下载任务图片附件', 'Sign in to your organisation to download run image attachments'),
      current => current.downloadDeviceRunInputAttachment(runId, leaseToken, attachmentId, expectedSha256, signal),
    )
  }

  async function fetchSkillBundle(sha256Hex: string): Promise<Record<string, string>> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能拉取 Skill 资源', 'Sign in to your organisation to fetch skill bundles'),
      current => current.fetchSkillBundle(sha256Hex),
    )
  }

  async function requestVncTicket(approvalId: string): Promise<{ ticket: string; url: string; expiresAt: string }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能打开限时远程接管', 'Sign in to your organisation to open timed remote takeover'),
      current => current.requestVncTicket(approvalId),
    )
  }

  async function downloadRunArtifact(artifactId: string, destPath: string, signal?: AbortSignal): Promise<{ sizeBytes: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能下载输出文件', 'Sign in to your organisation to download output files'),
      current => current.downloadRunArtifact(artifactId, destPath, signal),
    )
  }

  async function listApprovals(
    status?: string,
    options?: { cursor?: string; limit?: number; sort?: 'created_desc' | 'expires_asc' },
  ): Promise<{ approvals: ApprovalRequestRecord[]; hasMore?: boolean; nextCursor?: string | null }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看审批列表', 'Sign in to your organisation to view approvals'),
      current => current.listApprovals(status, options),
    )
  }

  async function createApproval(input: CreateApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能发起审批请求', 'Sign in to your organisation to create approval requests'),
      current => current.createApproval(input),
    )
  }

  async function getApproval(id: string, waitMs = 0, signal?: AbortSignal): Promise<ApprovalRequestRecord> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查询审批状态', 'Sign in to your organisation to query approval status'),
      current => current.getApproval(id, waitMs, signal),
    )
  }

  async function decideApproval(id: string, input: DecideApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能处理审批', 'Sign in to your organisation to decide approvals'),
      current => current.decideApproval(id, input),
    )
  }

  async function uploadApprovalScreenshot(png: Buffer, signal?: AbortSignal): Promise<{ sha256: string; sizeBytes: number }> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能上传审批截图', 'Sign in to your organisation to upload approval screenshots'),
      current => current.uploadApprovalScreenshot(png, signal),
    )
  }

  async function fetchApprovalScreenshotDataUrl(id: string, signal?: AbortSignal): Promise<string | null> {
    return runAuthenticatedSessionCall(
      zh('登录企业账号后才能查看审批截图', 'Sign in to your organisation to view approval screenshots'),
      current => current.fetchApprovalScreenshotDataUrl(id, signal),
    )
  }

  return {
    companyQuotas,
    companyAccount,
    revokeOwnDevice,
    changeOwnPassword,
    companySkillSubmissions,
    submitCompanySkill,
    withdrawCompanySkillSubmission,
    getPreferences,
    updatePreferences,
    listSessionCatalog,
    syncSessionCatalog,
    syncPersonalSchedules,
    syncPersonalScheduleChunk,
    listComputerNodes,
    listSchedules,
    updateComputerNode,
    getWorkspace,
    getPersonalIm,
    createPersonalImBindCode,
    startPersonalWeixinQr,
    pollPersonalWeixinQr,
    unbindPersonalImAccount,
    listRuns,
    getRunDetail,
    createRun,
    cancelRun,
    emergencyStopDeviceRuns,
    pollDeviceRun,
    heartbeatDeviceRun,
    postDeviceRunEvents,
    completeDeviceRun,
    uploadDeviceRunArtifact,
    downloadDeviceRunInputAttachment,
    fetchSkillBundle,
    requestVncTicket,
    downloadRunArtifact,
    listApprovals,
    createApproval,
    getApproval,
    decideApproval,
    uploadApprovalScreenshot,
    fetchApprovalScreenshotDataUrl,
  }
}
