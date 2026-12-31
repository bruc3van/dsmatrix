/**
 * Client ↔ server API v1: paths, payloads and the device proof.
 *
 * Sign-in is OAuth 2.0 authorization code + PKCE through the system browser,
 * with a loopback redirect. Every later call carries the bearer token and a
 * device proof: an Ed25519 signature, by the key generated at enrollment,
 * over the method, path and a timestamp — so a token copied off one machine
 * does not work from another.
 * @module @dsmatrix/protocol/api
 */

import { createHash, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import type { DeviceKind } from './automation.ts'
import type { DesiredKnowledgeCreationPolicy, EnterpriseBranding, KbPermission, KbSpaceType, KbSyncPolicy, PluginInstallPolicy } from './desired-state.ts'

/** 2: device proofs cover the request body. 3: the client understands managed MCP entries. 4: enterprise branding. 5: model input modalities and reasoning efforts. 6: agent runtime policy. 7: mandatory client updates (updates.force and updates.minVersion). 8: plugin install policies (min/seed/manual) and /v1/plugins. 9: enterprise knowledge base sync config and /v1/knowledge/*. 10: content-addressed skill bundles via /v1/skills/bundles/:sha256. 11: enterprise security guardrails, tool capability policy, and mcpPolicy. 12: knowledge space types (department/project) and client space manager capability. 13: extended four-platform agentRuntime.packages (mac-x64, linux-x64). 14: headless runner telemetry, run-scoped credentials, and /v1/runner/* + /v1/artifacts/*. 15: device-code login, cross-surface user preferences (DesiredState.preferences + /v1/preferences), lightweight session catalog (/v1/sessions/index), personal schedule sync, and hosted web workspaces. 16: autonomous computer nodes, CUA approval mode (DesiredState.cua.mode), personal schedule policy (DesiredState.schedule), member remote runs, remote approvals, timed noVNC takeover, and enterprise IM webhooks. 17: client project knowledge space self-service (DesiredState.knowledge.creationPolicy, spaces[].description, /v1/knowledge/org-picker, space creation/members/settings/archive endpoints). 18: hosted workspace tier governance (DesiredState.workspace, ProfileSpec.workspace), two-phase agent escalation (/v1/workspace*, handed_off/escalation_resume), desktop cloud handoff, and managed isolated browser pool (/v1/browser/*). 19: remote approval capability flag (DesiredState.remoteApproval) gated independently from workspace policy. 20: knowledge base autoSyncMaxFileBytes delivery limits, short-lived download/preview tickets, chunked resumable uploads, and agent local materialization. */
export const PROTOCOL_VERSION = 20

export const API = {
  authorize: '/v1/auth/authorize',
  token: '/v1/auth/token',
  logout: '/v1/auth/logout',
  deviceCode: '/v1/auth/device-code',
  deviceVerify: '/v1/auth/device',
  webLogout: '/v1/auth/web-logout',
  devices: '/v1/devices',
  leaveDevice: '/v1/devices/current/leave',
  desiredState: '/v1/desired-state',
  /** Long poll: answers when the document may have changed, or after about a minute. */
  watch: '/v1/desired-state/watch',
  status: '/v1/status',
  audit: '/v1/audit',
  activity: '/v1/activity',
  account: '/v1/account',
  changePassword: '/v1/account/password',
  discovery: '/v1/discovery',
  /** Signed enterprise custom root CA bundle for self-signed HTTPS deployments. */
  tlsCa: '/v1/tls-ca',
  /**
   * The organisation's enrollment (server origin, organisation, signing keys)
   * for a signed-in device. A person who joins from the client's settings
   * receives the keys here, after their own sign-in, never before it.
   */
  enrollment: '/v1/enrollment',
  /** The organisation's skill library; `/v1/skills/<id>/subscription` installs or removes an optional one. */
  skills: '/v1/skills',
  /** Content-addressed skill bundle downloads (protocol >= 10). */
  skillBundles: '/v1/skills/bundles',
  /** Employee skill contribution submissions awaiting administrator review. */
  skillSubmissions: '/v1/skills/submissions',
  /** The organisation's MCP library; `/v1/mcp/<id>/subscription` installs or removes an optional one. */
  mcp: '/v1/mcp',
  /** The organisation's managed and approved plugins for the workbench view. */
  plugins: '/v1/plugins',
  /** The limits currently applying to the signed-in person, with usage and reset time. */
  quotas: '/v1/quotas',
  /** Enterprise knowledge base spaces, manifests, and subscriptions. */
  knowledgeSpaces: '/v1/knowledge/spaces',
  /** Enterprise knowledge base organization picker for authorized creators and space managers (protocol >= 17). */
  knowledgeOrgPicker: '/v1/knowledge/org-picker',
  /** Enterprise knowledge base cross-space full-text search. */
  knowledgeSearch: '/v1/knowledge/search',
  /** Enterprise knowledge base content-addressed blob downloads. */
  knowledgeBlobs: '/v1/knowledge/blobs',
  /** Enterprise knowledge base document actions such as short-lived download/preview tickets (protocol >= 20). */
  knowledgeDocuments: '/v1/knowledge/documents',
  /** Enterprise knowledge base short-lived download/preview ticket redemption endpoint (protocol >= 20). */
  knowledgeTickets: '/v1/knowledge/ticket',
  /** Enterprise knowledge base chunked resumable upload endpoint (protocol >= 20). */
  knowledgeUploads: '/v1/knowledge/uploads',
  /** Enterprise knowledge base employee submissions. */
  knowledgeSubmissions: '/v1/knowledge/submissions',
  /** Headless runner registration endpoint (protocol >= 14). */
  runnerRegister: '/v1/runner/register',
  /** Headless runner long/short poll endpoint (protocol >= 14). */
  runnerPoll: '/v1/runner/poll',
  /** Headless runner leased-run lifecycle base path (protocol >= 14). */
  runnerRuns: '/v1/runner/runs',
  /** Run artifact CAS download endpoint (protocol >= 14). */
  artifacts: '/v1/artifacts',
  /** Cross-surface user preferences (protocol >= 15). */
  preferences: '/v1/preferences',
  /** Cross-surface lightweight session catalog (protocol >= 15). */
  sessionsIndex: '/v1/sessions/index',
  /** Personal schedule catalog synchronization (protocol >= 15). */
  schedulesSync: '/v1/schedules/sync',
  /** Chunked personal schedule catalog synchronization for >512 KiB snapshots. */
  schedulesSyncChunks: '/v1/schedules/sync/chunks',
  /** Hosted web workspaces status and control (protocol >= 15). */
  webWorkspaces: '/v1/web/workspaces',
  /** One-time bootstrap exchange for managed web workspace containers (protocol >= 15). */
  webWorkspaceBootstrap: '/v1/web/workspaces/bootstrap',
  /** Member dispatchable computer nodes & desktop remote-dispatch settings (protocol >= 16). */
  computerNodes: '/v1/computer-nodes',
  /** Member remote task runs dispatch, listing, detail, and cancellation (protocol >= 16). */
  runs: '/v1/runs',
  /** Member personal schedules view (protocol >= 16). */
  schedules: '/v1/schedules',
  /** Remote approvals, interactive user questions, and desktop takeover requests (protocol >= 16). */
  approvals: '/v1/approvals',
  /** Enterprise IM provider webhook ingress base path (protocol >= 16). */
  imWebhookBase: '/v1/im',
  /** Member personal IM channel status, bind code, and personal Weixin QR binding base path. */
  imPersonal: '/v1/im/personal',
  /** Device-targeted run poll for computer_node / web_managed / remote-enabled desktop (protocol >= 16). */
  deviceRunsPoll: '/v1/device/runs/poll',
  /** Device-targeted run lifecycle base path (heartbeat/events/artifacts/complete) (protocol >= 16). */
  deviceRuns: '/v1/device/runs',
  /** Cancel all active runs targeting the authenticated device (protocol >= 18). */
  deviceRunsEmergencyStop: '/v1/device/runs/emergency-stop',
  /** Member hosted workspace tier & capability summary (protocol >= 18). */
  workspace: '/v1/workspace',
  /** Two-phase agent escalation request for hosted workspaces (protocol >= 18). */
  workspaceEscalate: '/v1/workspace/escalate',
  /** Two-phase agent escalation flush acknowledgement (protocol >= 18). */
  workspaceEscalateAck: '/v1/workspace/escalate-ack',
  /** Throttled GUI activity heartbeat for virtual desktop workspaces (protocol >= 18). */
  workspaceGuiActivity: '/v1/workspace/gui-activity',
  /** Managed isolated browser pool gateway endpoints (protocol >= 18). */
  browserNavigate: '/v1/browser/navigate',
  browserInteract: '/v1/browser/interact',
  browserScreenshot: '/v1/browser/screenshot',
  browserClose: '/v1/browser/close',
} as const

export const DEVICE_ID_HEADER = 'x-dsmatrix-device-id'
export const DEVICE_PROOF_HEADER = 'x-dsmatrix-device-proof'
export const PROTOCOL_HEADER = 'x-dsmatrix-protocol'
export const OAUTH_CLIENT_ID = 'dsmatrix'

/** Maximum clock skew accepted on a device proof. */
export const DEVICE_PROOF_WINDOW_MS = 5 * 60 * 1000

export interface DiscoveryResponse {
  protocol: number
  organization: { id: string; name: string }
  /** Sign-in methods the server offers, for the client's first screen. */
  signIn: Array<{ id: string; label: string }>
  /** Public key fingerprint so a join flow can detect a check-code mismatch before opening a browser. */
  keyFingerprint?: string
  /** Optional organisation branding metadata. */
  branding?: EnterpriseBranding
}

export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  user: { id: string; name: string; email?: string }
}

export interface EnrollRequest {
  /** Base64 SPKI DER of the device's Ed25519 public key. */
  publicKey: string
  deviceId?: string
  deviceKind?: DeviceKind
  platform: string
  arch: string
  clientVersion: string
  hostname?: string
}

export interface EnrollResponse {
  deviceId: string
}

export interface DeviceAgentRuntimeReport {
  pythonKind: 'bundled' | 'local' | 'placeholder' | 'installing' | 'missing' | 'unsupported'
  pythonVersion?: string
  installedVersion?: string
  bundledVersion?: string
  mode: 'bundled' | 'local-first'
  trust?: 'official-signed' | 'org-pinned'
  integrity: 'ok' | 'checking' | 'corrupted' | 'none'
  corruptReason?: string
  officeLibraries?: 'ready' | 'partial' | 'unavailable' | 'unknown'
  belowMinAllowed?: boolean
  hardened?: boolean
}

export interface StatusReport {
  revision: number
  result: 'applied' | 'partial' | 'failed'
  problems: string[]
  clientVersion: string
  dshVersion?: string
  appliedAt: string
  agentRuntime?: DeviceAgentRuntimeReport
}

export interface WatchResponse {
  /** The organisation's configuration revision now. */
  revision: number
  /** Something changed for this device: fetch the document again. */
  changed: boolean
}

/** One skill of the organisation's library, as one person sees it. */
export interface CompanySkill {
  id: string
  title: string
  description?: string
  /** `everyone`: always installed. `optional`: the person chooses. `profile`: installed via assigned profile(s). */
  distribution: 'everyone' | 'optional' | 'profile'
  /** Profile names that deliver this skill when `distribution === 'profile'`. */
  sourceProfiles?: string[]
  version: number
  updatedAt: string
  installed: boolean
}

export interface SkillListResponse {
  skills: CompanySkill[]
}

export interface ClientOwnDevice {
  id: string
  hostname: string
  platform: string
  arch: string
  clientVersion: string
  deviceKind?: DeviceKind
  createdAt: string
  lastSeenAt: string
  current: boolean
}

export interface ClientEffectiveProfile {
  id: string
  name: string
  version: number
}

export interface ClientAccountOverview {
  user: {
    id: string
    name: string
    email?: string
    hasPassword: boolean
  }
  passwordLoginMode: 'off' | 'admins_only' | 'all'
  profiles: ClientEffectiveProfile[]
  deviceLimit: {
    max: number
    policy: 'kick_oldest' | 'reject'
  }
  currentDeviceId: string
  devices: ClientOwnDevice[]
}

export interface ClientSkillSubmission {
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

export interface SkillSubmissionListResponse {
  submissions: ClientSkillSubmission[]
}

/** One MCP server of the organisation's library, as one person sees it. */
export interface CompanyMcpServer {
  id: string
  title: string
  description?: string
  transport: 'stdio' | 'streamable-http'
  /** `everyone`: always installed. `optional`: the person chooses. `profile`: installed via assigned profile(s). */
  distribution: 'everyone' | 'optional' | 'profile'
  /** Profile names that deliver this MCP server when `distribution === 'profile'`. */
  sourceProfiles?: string[]
  version: number
  updatedAt: string
  installed: boolean
}

export interface McpListResponse {
  mcps: CompanyMcpServer[]
}

export interface CompanyPluginItem {
  name: string
  title: string
  description?: string
  version: string
  spec: string
  distribution: PluginInstallPolicy | 'optional'
  sourceProfiles?: string[]
  sourceType: 'hosted' | 'npm' | 'git'
  registry?: string
  featured?: boolean
}

export interface PluginListResponse {
  plugins: CompanyPluginItem[]
}

export interface ClientQuotaItem {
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

export interface QuotaListResponse {
  timeZone: string
  quotas: ClientQuotaItem[]
}

export interface KnowledgeSpaceSummary {
  id: string
  slug: string
  name: string
  description?: string
  spaceType?: KbSpaceType
  isManager?: boolean
  permission: 'read' | 'maintain'
  syncPolicy: 'auto' | 'optional'
  effectiveSyncMode: 'auto' | 'optional'
  subscribed: boolean
  allowContributions: boolean
  manifestRevision: number
  manifestHash: string
  fileCount: number
  totalBytes: number
  updatedAt: string
  readPrefixes?: string[]
  maintainPrefixes?: string[]
  folders?: string[]
  autoSyncMaxFileBytes?: number
}

export interface KnowledgeLimitsSummary {
  maxFileBytes: number
  autoSyncMaxFileBytes: number
}

export interface KnowledgeSpaceListResponse {
  spaces: KnowledgeSpaceSummary[]
  creationPolicy?: DesiredKnowledgeCreationPolicy
  limits?: KnowledgeLimitsSummary
}

export interface KnowledgeOrgPickerDepartment {
  id: string
  name: string
  parentId: string | null
}

export interface KnowledgeOrgPickerUser {
  id: string
  name: string
  email?: string
  departmentId: string | null
}

export interface KnowledgeOrgPickerResponse {
  departments: KnowledgeOrgPickerDepartment[]
  users: KnowledgeOrgPickerUser[]
  crossDeptAllowed: boolean
  selfUserId?: string
}

export interface KnowledgeSpaceMemberWriteEntry {
  userId: string
  permission: KbPermission
}

export interface CreateKnowledgeSpaceRequest {
  name: string
  slug: string
  description?: string
  spaceType?: KbSpaceType
  syncPolicy?: KbSyncPolicy
  allowContributions?: boolean
  initialMembers?: KnowledgeSpaceMemberWriteEntry[]
}

export interface UpdateKnowledgeSpaceRequest {
  name?: string
  description?: string | null
  syncPolicy?: KbSyncPolicy
  allowContributions?: boolean
}

export interface UpdateKnowledgeSpaceMembersRequest {
  members: KnowledgeSpaceMemberWriteEntry[]
}

export interface KnowledgeManifestEntry {
  id: string
  relPath: string
  title: string
  mimeType: string
  sha256: string
  sizeBytes: number
  version: number
  docRevision?: number
  tags: string[]
  summary?: string
  updatedAt: string
}

export interface KnowledgeManifestResponse {
  spaceId: string
  slug: string
  manifestRevision: number
  manifestHash: string
  documents: KnowledgeManifestEntry[]
  folders?: string[]
}

export interface KnowledgeSpaceChangesResponse {
  spaceId: string
  slug: string
  manifestRevision: number
  manifestHash: string
  incremental: boolean
  nextCursor: string | null
  hasMore: boolean
  documents: KnowledgeManifestEntry[]
  deletedDocumentIds: string[]
  folders?: string[]
  deletedFolders?: string[]
}

export interface KnowledgeSearchHit {
  documentId: string
  spaceId: string
  spaceSlug: string
  spaceName: string
  relPath: string
  title: string
  snippet: string
  sha256: string
  sizeBytes: number
  version: number
  docRevision?: number
  mimeType: string
  synced: boolean
  updatedAt: string
}

export interface KnowledgeSearchResponse {
  query: string
  results: KnowledgeSearchHit[]
}

export interface KnowledgeSubmissionItem {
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
  reviewedBy?: string
  createdAt: string
  reviewedAt?: string
}

export interface KnowledgeSubmissionListResponse {
  submissions: KnowledgeSubmissionItem[]
}

export interface AuditEventInput {
  at: string
  action: string
  target?: string
  detail?: Record<string, string | number | boolean>
}

export interface AuditBatch {
  events: AuditEventInput[]
}

/** PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

/** Method, path, time, optional nonce and a hash of the exact body bytes: a proof cannot be moved to another request. */
function proofMessage(method: string, path: string, timestamp: string, body: string, nonce = ''): Buffer {
  const bodyHash = createHash('sha256').update(body, 'utf8').digest('hex')
  const parts = nonce === ''
    ? method.toUpperCase() + '\n' + path + '\n' + timestamp + '\n' + bodyHash
    : method.toUpperCase() + '\n' + path + '\n' + timestamp + '\n' + nonce + '\n' + bodyHash
  return Buffer.from(parts, 'utf8')
}

/** `<timestamp>.<nonce>.<base64 signature>` (or legacy `<timestamp>.<base64 signature>` when `nonce` is `''`). */
export function createDeviceProof(privateKey: KeyObject, method: string, path: string, now = Date.now(), body = '', nonce?: string): string {
  const timestamp = String(now)
  const resolvedNonce = nonce ?? randomBytes(12).toString('base64url')
  const signature = sign(null, proofMessage(method, path, timestamp, body, resolvedNonce), privateKey).toString('base64')
  return resolvedNonce === '' ? timestamp + '.' + signature : timestamp + '.' + resolvedNonce + '.' + signature
}

export type DeviceProofCheckResult =
  | { ok: true }
  | { ok: false; reason: 'malformed' | 'clock_skew' | 'invalid_signature' }

export function verifyDeviceProof(publicKey: KeyObject, proof: string, method: string, path: string, now = Date.now(), body = ''): DeviceProofCheckResult {
  const withNonce = /^(\d{10,16})\.([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9+/]+={0,2})$/.exec(proof)
  const legacy = withNonce === null ? /^(\d{10,16})\.([A-Za-z0-9+/]+={0,2})$/.exec(proof) : null
  if (withNonce === null && legacy === null) return { ok: false, reason: 'malformed' }
  const timestamp = withNonce !== null ? (withNonce[1] ?? '') : (legacy?.[1] ?? '')
  const nonce = withNonce !== null ? (withNonce[2] ?? '') : ''
  const signature = withNonce !== null ? (withNonce[3] ?? '') : (legacy?.[2] ?? '')
  let sigBuf: Buffer
  try {
    sigBuf = Buffer.from(signature, 'base64')
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (sigBuf.toString('base64') !== signature) {
    return { ok: false, reason: 'malformed' }
  }
  if (sigBuf.length !== 64) {
    return { ok: false, reason: 'invalid_signature' }
  }
  let verified = false
  try {
    verified = verify(null, proofMessage(method, path, timestamp, body, nonce), publicKey, sigBuf)
  } catch {
    return { ok: false, reason: 'invalid_signature' }
  }
  if (!verified) return { ok: false, reason: 'invalid_signature' }
  // Only expose clock skew after verifying the device signature so unauthenticated probes cannot leak server time drift.
  if (Math.abs(now - Number(timestamp)) > DEVICE_PROOF_WINDOW_MS) return { ok: false, reason: 'clock_skew' }
  return { ok: true }
}

export function checkDeviceProof(publicKey: KeyObject, proof: string, method: string, path: string, now = Date.now(), body = ''): boolean {
  return verifyDeviceProof(publicKey, proof, method, path, now, body).ok
}
