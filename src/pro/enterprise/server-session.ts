import type { ApprovalRequestRecord, AuditEventInput, ClientAccountOverview, ClientSkillSubmission, CompanyMcpServer, CompanyPluginItem, CompanySkill, ComputerNodeRecord, CreateApprovalRequestInput, CreateMemberRunRequest, DecideApprovalRequestInput, DesiredState, DeviceRunPollResponse, Enrollment, PersonalScheduleSyncChunkRequest, PersonalScheduleSyncChunkResponse, PersonalScheduleSyncRequest, PersonalScheduleSyncResponse, QuotaListResponse, RunnerCompleteRequest, RunnerEventsBatchRequest, RunnerHeartbeatRequest, SessionCatalogEntry, SessionCatalogEntryInput, StatusReport, TokenResponse, UserPreferencesPayload, UserPreferencesResponse, WatchResponse } from '@dsmatrix/protocol'
import {
  PLAIN_CODEC,
  LOCAL_SESSION_FILE,
  SessionError,
  SessionTransport,
  discoverServer,
  type SecretCodec,
  type SessionErrorKind,
  type SessionErrorOptions,
  type ServerSessionOptions,
} from './session-transport.ts'
import { fetchEnrollment as session_api_account_fetchEnrollment, fetchSkillBundle as session_api_account_fetchSkillBundle, fetchSignedDesiredState as session_api_account_fetchSignedDesiredState, fetchDesiredState as session_api_account_fetchDesiredState, reportStatus as session_api_account_reportStatus, watch as session_api_account_watch, reportActivity as session_api_account_reportActivity, listSkills as session_api_account_listSkills, setSkill as session_api_account_setSkill, listMcps as session_api_account_listMcps, setMcp as session_api_account_setMcp, listPlugins as session_api_account_listPlugins, sendAudit as session_api_account_sendAudit, leave as session_api_account_leave, listQuotas as session_api_account_listQuotas, getAccount as session_api_account_getAccount, revokeDevice as session_api_account_revokeDevice, changePassword as session_api_account_changePassword, listSkillSubmissions as session_api_account_listSkillSubmissions, submitSkill as session_api_account_submitSkill, withdrawSkillSubmission as session_api_account_withdrawSkillSubmission, getPreferences as session_api_account_getPreferences, updatePreferences as session_api_account_updatePreferences, listSessionCatalog as session_api_account_listSessionCatalog, syncSessionCatalog as session_api_account_syncSessionCatalog } from './session-api-account.ts'
import { syncPersonalSchedules as session_api_automation_syncPersonalSchedules, syncPersonalScheduleChunk as session_api_automation_syncPersonalScheduleChunk, listComputerNodes as session_api_automation_listComputerNodes, listSchedules as session_api_automation_listSchedules, updateComputerNode as session_api_automation_updateComputerNode, getWorkspace as session_api_automation_getWorkspace, listRuns as session_api_automation_listRuns, getRunDetail as session_api_automation_getRunDetail, createRun as session_api_automation_createRun, cancelRun as session_api_automation_cancelRun, emergencyStopDeviceRuns as session_api_automation_emergencyStopDeviceRuns, pollDeviceRun as session_api_automation_pollDeviceRun, heartbeatDeviceRun as session_api_automation_heartbeatDeviceRun, postDeviceRunEvents as session_api_automation_postDeviceRunEvents, completeDeviceRun as session_api_automation_completeDeviceRun, uploadDeviceRunArtifact as session_api_automation_uploadDeviceRunArtifact, downloadDeviceRunInputAttachment as session_api_automation_downloadDeviceRunInputAttachment, downloadRunArtifact as session_api_automation_downloadRunArtifact } from './session-api-automation.ts'
import { getPersonalIm as session_api_im_approvals_getPersonalIm, createPersonalImBindCode as session_api_im_approvals_createPersonalImBindCode, startPersonalWeixinQr as session_api_im_approvals_startPersonalWeixinQr, pollPersonalWeixinQr as session_api_im_approvals_pollPersonalWeixinQr, unbindPersonalImAccount as session_api_im_approvals_unbindPersonalImAccount, listApprovals as session_api_im_approvals_listApprovals, createApproval as session_api_im_approvals_createApproval, getApproval as session_api_im_approvals_getApproval, decideApproval as session_api_im_approvals_decideApproval, requestVncTicket as session_api_im_approvals_requestVncTicket, uploadApprovalScreenshot as session_api_im_approvals_uploadApprovalScreenshot, fetchApprovalScreenshotDataUrl as session_api_im_approvals_fetchApprovalScreenshotDataUrl } from './session-api-im-approvals.ts'

export {
  PLAIN_CODEC,
  LOCAL_SESSION_FILE,
  SessionError,
  discoverServer,
  type SecretCodec,
  type SessionErrorKind,
  type SessionErrorOptions,
  type ServerSessionOptions,
}

export class ServerSession {
  private readonly tx: SessionTransport

  constructor(options: ServerSessionOptions) {
    this.tx = new SessionTransport(options)
  }

  credentialProtection(): 'os' | 'file-permissions' {
    return this.tx.credentialProtection()
  }

  isSignedIn(): boolean {
    return this.tx.isSignedIn()
  }

  user(): TokenResponse['user'] | undefined {
    return this.tx.user()
  }

  deviceId(): string | undefined {
    return this.tx.deviceId()
  }

  signIn(signal?: AbortSignal): Promise<void> {
    return this.tx.signIn(signal)
  }

  async signOut(): Promise<void> {
    return this.tx.signOut()
  }

  forgetDevice(): void {
    this.tx.forgetDevice()
  }

  resetLocalCredentials(): void {
    this.tx.resetLocalCredentials()
  }

  /** @internal */ async call(
    method: string,
    path: string,
    body?: unknown,
    options?: { proof?: boolean; query?: string; timeoutMs?: number; returnClientError?: boolean; signal?: AbortSignal },
  ): Promise<Response> {
    return this.tx.call(method, path, body, options)
  }

  async fetchEnrollment(signal?: AbortSignal): Promise<Enrollment> {
    return session_api_account_fetchEnrollment(this.tx, signal)
  }

  async fetchSkillBundle(sha256Hex: string): Promise<Record<string, string>> {
    return session_api_account_fetchSkillBundle(this.tx, sha256Hex)
  }

  async fetchSignedDesiredState(signal?: AbortSignal): Promise<{ state: DesiredState; envelope: unknown }> {
    return session_api_account_fetchSignedDesiredState(this.tx, signal)
  }

  async fetchDesiredState(signal?: AbortSignal): Promise<DesiredState> {
    return session_api_account_fetchDesiredState(this.tx, signal)
  }

  async reportStatus(report: StatusReport): Promise<void> {
    return session_api_account_reportStatus(this.tx, report)
  }

  async watch(revision: number, signal?: AbortSignal): Promise<WatchResponse> {
    return session_api_account_watch(this.tx, revision, signal)
  }

  async reportActivity(): Promise<void> {
    return session_api_account_reportActivity(this.tx)
  }

  async listSkills(): Promise<CompanySkill[]> {
    return session_api_account_listSkills(this.tx)
  }

  async setSkill(id: string, installed: boolean): Promise<CompanySkill[]> {
    return session_api_account_setSkill(this.tx, id, installed)
  }

  async listMcps(): Promise<CompanyMcpServer[]> {
    return session_api_account_listMcps(this.tx)
  }

  async setMcp(id: string, installed: boolean): Promise<CompanyMcpServer[]> {
    return session_api_account_setMcp(this.tx, id, installed)
  }

  async listPlugins(): Promise<CompanyPluginItem[] | undefined> {
    return session_api_account_listPlugins(this.tx)
  }

  async sendAudit(events: AuditEventInput[]): Promise<void> {
    return session_api_account_sendAudit(this.tx, events)
  }

  async leave(): Promise<void> {
    return session_api_account_leave(this.tx)
  }

  async listQuotas(): Promise<QuotaListResponse> {
    return session_api_account_listQuotas(this.tx)
  }

  async getAccount(): Promise<ClientAccountOverview> {
    return session_api_account_getAccount(this.tx)
  }

  async revokeDevice(id: string): Promise<void> {
    return session_api_account_revokeDevice(this.tx, id)
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    return session_api_account_changePassword(this.tx, currentPassword, newPassword)
  }

  async listSkillSubmissions(): Promise<ClientSkillSubmission[]> {
    return session_api_account_listSkillSubmissions(this.tx)
  }

  async submitSkill(input: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }): Promise<ClientSkillSubmission> {
    return session_api_account_submitSkill(this.tx, input)
  }

  async withdrawSkillSubmission(id: string): Promise<void> {
    return session_api_account_withdrawSkillSubmission(this.tx, id)
  }

  async getPreferences(): Promise<UserPreferencesResponse> {
    return session_api_account_getPreferences(this.tx)
  }

  async updatePreferences(patch: UserPreferencesPayload): Promise<UserPreferencesResponse> {
    return session_api_account_updatePreferences(this.tx, patch)
  }

  async listSessionCatalog(options?: { deviceId?: string; limit?: number }): Promise<{ sessions: SessionCatalogEntry[] }> {
    return session_api_account_listSessionCatalog(this.tx, options)
  }

  async syncSessionCatalog(entries: SessionCatalogEntryInput[]): Promise<{ ok: true; synced: number }> {
    return session_api_account_syncSessionCatalog(this.tx, entries)
  }

  async syncPersonalSchedules(payload: PersonalScheduleSyncRequest): Promise<PersonalScheduleSyncResponse> {
    return session_api_automation_syncPersonalSchedules(this.tx, payload)
  }

  async syncPersonalScheduleChunk(payload: PersonalScheduleSyncChunkRequest): Promise<PersonalScheduleSyncChunkResponse> {
    return session_api_automation_syncPersonalScheduleChunk(this.tx, payload)
  }

  async listComputerNodes(): Promise<{ nodes: ComputerNodeRecord[] }> {
    return session_api_automation_listComputerNodes(this.tx)
  }

  async listSchedules(options?: { cursor?: string; limit?: number; sourceDeviceId?: string }): Promise<{
    schedules: unknown[]
    ownedServiceJobs: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    totalCount?: number
    sourceDevices?: unknown[]
  }> {
    return session_api_automation_listSchedules(this.tx, options)
  }

  async updateComputerNode(deviceId: string, patch: { remoteDispatchEnabled?: boolean; deviceKind?: 'desktop' | 'computer_node' }): Promise<{ ok: boolean }> {
    return session_api_automation_updateComputerNode(this.tx, deviceId, patch)
  }

  async getWorkspace(): Promise<Record<string, unknown>> {
    return session_api_automation_getWorkspace(this.tx)
  }

  async listRuns(
    status?: string,
    options?: { deviceId?: string; cursor?: string; ownedCursor?: string; limit?: number },
  ): Promise<{
    runs: unknown[]
    ownedServiceRuns: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    ownedServiceHasMore?: boolean
    ownedServiceNextCursor?: string | null
  }> {
    return session_api_automation_listRuns(this.tx, status, options)
  }

  async getRunDetail(
    runId: string,
    options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string },
  ): Promise<unknown> {
    return session_api_automation_getRunDetail(this.tx, runId, options)
  }

  async createRun(input: CreateMemberRunRequest): Promise<unknown> {
    return session_api_automation_createRun(this.tx, input)
  }

  async cancelRun(runId: string, reason?: string): Promise<unknown> {
    return session_api_automation_cancelRun(this.tx, runId, reason)
  }

  async emergencyStopDeviceRuns(reason = 'emergency_stop'): Promise<{
    ok: boolean
    cancelled: number
    remainingActive: number
    failedRunIds: string[]
    error?: string
  }> {
    return session_api_automation_emergencyStopDeviceRuns(this.tx, reason)
  }

  async pollDeviceRun(signal?: AbortSignal): Promise<DeviceRunPollResponse> {
    return session_api_automation_pollDeviceRun(this.tx, signal)
  }

  async heartbeatDeviceRun(runId: string, leaseToken: string, body: RunnerHeartbeatRequest, signal?: AbortSignal): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }> {
    return session_api_automation_heartbeatDeviceRun(this.tx, runId, leaseToken, body, signal)
  }

  async postDeviceRunEvents(runId: string, leaseToken: string, body: RunnerEventsBatchRequest): Promise<{ accepted: number; duplicates: number }> {
    return session_api_automation_postDeviceRunEvents(this.tx, runId, leaseToken, body)
  }

  async completeDeviceRun(runId: string, leaseToken: string, body: RunnerCompleteRequest): Promise<unknown> {
    return session_api_automation_completeDeviceRun(this.tx, runId, leaseToken, body)
  }

  async uploadDeviceRunArtifact(
    runId: string,
    leaseToken: string,
    relPath: string,
    data: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<unknown> {
    return session_api_automation_uploadDeviceRunArtifact(this.tx, runId, leaseToken, relPath, data, contentType)
  }

  async downloadDeviceRunInputAttachment(
    runId: string,
    leaseToken: string,
    attachmentId: string,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    return session_api_automation_downloadDeviceRunInputAttachment(this.tx, runId, leaseToken, attachmentId, expectedSha256, signal)
  }

  async downloadRunArtifact(artifactId: string, destPath: string, signal?: AbortSignal): Promise<{ sizeBytes: number }> {
    return session_api_automation_downloadRunArtifact(this.tx, artifactId, destPath, signal)
  }

  async getPersonalIm(): Promise<Record<string, unknown>> {
    return session_api_im_approvals_getPersonalIm(this.tx)
  }

  async createPersonalImBindCode(provider: string, accountId?: string): Promise<Record<string, unknown>> {
    return session_api_im_approvals_createPersonalImBindCode(this.tx, provider, accountId)
  }

  async startPersonalWeixinQr(): Promise<Record<string, unknown>> {
    return session_api_im_approvals_startPersonalWeixinQr(this.tx)
  }

  async pollPersonalWeixinQr(qrId: string): Promise<Record<string, unknown>> {
    return session_api_im_approvals_pollPersonalWeixinQr(this.tx, qrId)
  }

  async unbindPersonalImAccount(accountId: string): Promise<{ ok: boolean }> {
    return session_api_im_approvals_unbindPersonalImAccount(this.tx, accountId)
  }

  async listApprovals(
    status?: string,
    options?: { cursor?: string; limit?: number; sort?: 'created_desc' | 'expires_asc' },
  ): Promise<{ approvals: ApprovalRequestRecord[]; hasMore?: boolean; nextCursor?: string | null }> {
    return session_api_im_approvals_listApprovals(this.tx, status, options)
  }

  async createApproval(input: CreateApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return session_api_im_approvals_createApproval(this.tx, input)
  }

  async getApproval(id: string, waitMs = 0, signal?: AbortSignal): Promise<ApprovalRequestRecord> {
    return session_api_im_approvals_getApproval(this.tx, id, waitMs, signal)
  }

  async decideApproval(id: string, input: DecideApprovalRequestInput): Promise<ApprovalRequestRecord> {
    return session_api_im_approvals_decideApproval(this.tx, id, input)
  }

  async requestVncTicket(approvalId: string): Promise<{ ticket: string; url: string; expiresAt: string }> {
    return session_api_im_approvals_requestVncTicket(this.tx, approvalId)
  }

  async uploadApprovalScreenshot(png: Buffer, signal?: AbortSignal): Promise<{ sha256: string; sizeBytes: number }> {
    return session_api_im_approvals_uploadApprovalScreenshot(this.tx, png, signal)
  }

  async fetchApprovalScreenshotDataUrl(id: string, signal?: AbortSignal): Promise<string | null> {
    return session_api_im_approvals_fetchApprovalScreenshotDataUrl(this.tx, id, signal)
  }
}
