import type {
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
import type { ToolCapability, ToolCapabilityDefinition } from '@dsmatrix/security-policy/catalog'
import type { Child } from './ui.ts'

export type {
  DesiredState,
  EnterpriseBranding,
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
  ProfileSpec,
  ProtocolSecurityProfileTier,
  RequiredPlugin,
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

export interface ModelCatalogData {
  upstreams: CatalogUpstreamRecord[]
  models: CatalogModelRecord[]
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
