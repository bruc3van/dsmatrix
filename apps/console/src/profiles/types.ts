import type {
  AgentRuntimePlatform,
  ManagedMcpServer,
  ModelRoute,
  ProtocolSecurityProfileTier,
} from '@dsmatrix/protocol/desired-state'
import type { DesiredSecurityPolicy } from '@dsmatrix/security-policy/catalog'
import type { LocalizedText } from '../localized.ts'
import type { Child } from '../ui.ts'
import type { ProfileSpec } from '@dsmatrix/protocol/profile'
import type {
  BindingRecord,
  CatalogModelRecord,
  ConsoleContext,
  ConsoleMe,
  ProfileRecord,
  TargetRef,
} from '../types.ts'

export interface ProfileCrumb {
  label: string
  href?: string
}

export interface ProfilePageContext extends Omit<ConsoleContext, 'signal' | 'query' | 'refresh'> {
  signal?: AbortSignal
  query?: string | URLSearchParams
  refresh: () => void | Promise<void>
  render: (crumbs: readonly ProfileCrumb[], content: Child) => void
  setCrumbs: (crumbs: readonly ProfileCrumb[]) => void
}

export interface GatewayContextLike {
  me: Pick<ConsoleMe, 'gateway' | 'gatewayUrl' | 'gatewayCredential'>
}

export interface ResolvableProfile {
  id: string
  name?: string
}

export interface ResolvableUser {
  id: string
  department_id?: string | null
}

export interface EffectiveProfileEntry<P extends ResolvableProfile = ProfileRecord> {
  profile: P
  binding: BindingRecord
  sourceType: 'tenant' | 'department' | 'user'
  sourceName: string
}

export interface ProfileVersionRecord {
  version: number
  spec: ProfileSpec
  note?: string | null
  created_by?: string | null
  created_at?: number | null
}

export interface ProfileDetailRecord extends ProfileRecord {
  current_version: number
  versions: ProfileVersionRecord[]
}

export interface ProfileListItem extends ProfileRecord {
  current_version: number
}

export interface ProfileDraft {
  base: number
  spec: ProfileSpec
  name: string
  description: string
}

export interface CreateProfileDialogOptions {
  initialName?: string
  initialTarget?: { type: TargetRef['type']; id?: string | null; label?: string }
  extraSummary?: Child
  applyExtra?: (spec: ProfileSpec) => void | Promise<void>
  stay?: boolean
}

export interface AssignTargetProfilesOptions {
  targetType: 'department' | 'user'
  targetId: string
  targetName: string
}

export interface MarketPluginNpmSource {
  type: 'npm'
  registry?: string | null
}

export interface MarketPluginHostedSource {
  type: 'hosted'
  sha256?: string
  integrity?: string
  sizeBytes?: number
  externalDependencies?: string[]
}

export interface MarketPluginGitSource {
  type: 'git'
  url: string
  commit: string
  path?: string | null
}

export type MarketPluginSource =
  | MarketPluginNpmSource
  | MarketPluginHostedSource
  | MarketPluginGitSource

export interface MarketPluginVersion {
  version: string
  source: MarketPluginSource
}

export interface MarketPluginRecord {
  name: string
  title?: LocalizedText
  status?: string
  version?: MarketPluginVersion | null
}

export interface ApprovedMarketPlugin extends MarketPluginRecord {
  version: MarketPluginVersion
}

export interface MarketData {
  settings?: {
    registry?: string | null
    fallbackRegistries?: string[] | null
  } | null
  hostedVersions?: Record<string, string[] | undefined> | null
  plugins?: MarketPluginRecord[]
}

export interface LibrarySkillSummary {
  id: string
  title: string
  description?: string | null
  distribution: string
  version: number
  files: string[]
}

export interface PromotedSkillResponse {
  id: string
  title: string
  description?: string | null
  distribution: string
  version: number
  files?: Record<string, string>
}

export interface LibraryMcpSummary {
  id: string
  title: string
  distribution: string
  config: ManagedMcpServer
}

export interface KnowledgeSpaceSummary {
  id: string
  slug: string
  name: string
  description?: string | null
  spaceType?: 'department' | 'project'
  syncPolicy?: 'auto' | 'optional'
  fileCount: number
  folders?: string[]
}

export interface KnowledgeDocumentSummary {
  relPath: string
}

export interface RuntimePackRecord {
  platform: AgentRuntimePlatform
  runtimeVersion: string
  pythonVersion: string
  sizeBytes: number
  signed: boolean
  filePresent: boolean
  sha256: string
  downloadUrl: string
}

export interface RuntimePacksResponse {
  packages?: RuntimePackRecord[]
}

export type ValidateProfileResponse =
  | { ok: true }
  | { ok: false; path: string; reason: string }

export interface ProfileCatalogModel extends CatalogModelRecord {
  upstreamModel?: string
}

export interface KnowledgeSelectionRef {
  spaceId: string
  pathPrefix: string
}

export interface CompanyModelRouteResult {
  key: string
  route: ModelRoute
}

export interface ServiceAccountSummary {
  id: string
  name: string
  department_id: string | null
  status: 'active' | 'disabled'
  account_kind: 'service'
  profile_ids?: string[]
}

export type McpTableRow =
  | { library: true; name: string }
  | { library: false; name: string; server: ManagedMcpServer }

export interface ProfileSecurityContext {
  tenantDefaultTier?: ProtocolSecurityProfileTier
  profilePresets?: Partial<Record<ProtocolSecurityProfileTier, DesiredSecurityPolicy>>
}
