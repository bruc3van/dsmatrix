import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import type {
  KbSpaceType,
  KnowledgeLibraryRef,
  KnowledgeSpaceSummary,
} from '@dsmatrix/protocol'
import type { ServerConfig } from '../config.ts'
import type { Sealer } from '../crypto.ts'
import type { Db } from '../db.ts'
import type { HttpError } from '../http.ts'
import type { Store, User } from '../store.ts'

export const KB_TOKEN_PREFIX = 'kb-dsmatrix-'
export const KB_TOKEN_CREDENTIAL_REF = 'DSMATRIX_KB_TOKEN'
export const DAY_MS = 86_400_000
export const KB_DEVICE_TOKEN_TTL_MS = 30 * DAY_MS
export const KB_DEVICE_TOKEN_RENEW_BEFORE_MS = DAY_MS
export const HOUR_MS = 3_600_000
export const BLOB_GC_GRACE_MS = HOUR_MS
export const TMP_ORPHAN_AGE_MS = BLOB_GC_GRACE_MS
export const MIN_VOLUME_FREE_BYTES = 64 * 1024 * 1024
export const CHUNKED_RESERVE_MIN_STEP_BYTES = 256 * 1024
export const CHUNKED_RESERVE_MAX_STEP_BYTES = 16 * 1024 * 1024
export const PREVIEW_TEXT_MAX_BYTES = 1024 * 1024
export const PREVIEW_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const PREVIEW_PDF_MAX_BYTES = 50 * 1024 * 1024
export const SUBMISSION_USER_PENDING_MAX = 10
export const SUBMISSION_USER_PENDING_BYTES_MAX = 500 * 1024 * 1024
export const SUBMISSION_TENANT_PENDING_MAX = 100

/** Scales per-user pending submission byte budget with tenant maxFileBytes so large single-file submissions remain feasible. */
export function effectiveSubmissionUserPendingBytesMax(maxFileBytes: number): number {
  return Math.max(SUBMISSION_USER_PENDING_BYTES_MAX, maxFileBytes * 3)
}
export const MAX_ACTIVE_SPACES = 200
export const MAX_DOCUMENTS_PER_SPACE = 50_000
export const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*(?:\..*)?)?$/i
export const WINDOWS_INVALID_CHARS_RE = /[<>:"|?*]/
export const SHA256_RE = /^[0-9a-f]{64}$/
export const RESERVED_SLUGS = new Set(['objects', 'ledger', 'attachments', 'desired-spaces'])

export type KbAccessPermission = 'read' | 'maintain' | 'manage'

export interface KbStorageVolumeInfo {
  path: string
  totalBytes: number
  freeBytes: number
  usedBytes: number
  warning: boolean
}

export interface BlobStorage {
  ensureRoot(): Promise<void>
  blobPath(digest: string): string
  statVolume(): Promise<KbStorageVolumeInfo | undefined>
}

export interface KbSpaceRow {
  id: string
  tenant_id: string
  slug: string
  name: string
  description: string | null
  space_type: KbSpaceType
  sync_policy: 'auto' | 'optional'
  allow_contributions: number
  quota_bytes: number | null
  retention_days: number | null
  auto_sync_max_file_bytes?: number | null
  manifest_revision: number
  min_incremental_revision?: number
  manifest_hash: string
  created_by: string | null
  created_at: number
  updated_at: number
  archived_at: number | null
  archive_key: string
}

export interface KbFolderRow {
  id: string
  tenant_id: string
  space_id: string
  path: string
  path_lower: string
  created_by: string | null
  created_at: number
  updated_at: number
}

export interface KbPermissionRow {
  id: string
  tenant_id: string
  space_id: string
  target_type: 'tenant' | 'department' | 'user'
  target_id: string
  permission: KbAccessPermission
  created_by: string | null
  created_at: number
  path_prefix: string
  path_prefix_lower: string
  target_account_kind?: 'human' | 'service' | null
}

export interface KbDocumentRow {
  id: string
  tenant_id: string
  space_id: string
  rel_path: string
  rel_path_lower: string
  title: string
  mime_type: string
  sha256: string
  size_bytes: number
  current_version: number
  doc_revision: number
  tags: string
  summary: string | null
  created_by: string | null
  updated_by: string | null
  created_at: number
  updated_at: number
  deleted_at: number | null
  deleted_flag_key: string
}

export interface KbDocumentVersionRow {
  tenant_id: string
  document_id: string
  version: number
  sha256: string
  size_bytes: number
  mime_type: string
  change_note: string | null
  created_by: string | null
  created_at: number
}

export interface KbSubmissionRow {
  id: string
  tenant_id: string
  user_id: string
  space_id: string
  rel_path: string
  rel_path_lower?: string
  title: string
  mime_type: string
  sha256: string
  size_bytes: number
  note: string | null
  status: 'pending' | 'approved' | 'rejected'
  review_note: string | null
  reviewed_by: string | null
  created_at: number
  reviewed_at: number | null
}

export interface KbPermissionInput {
  targetType: 'tenant' | 'department' | 'user'
  targetId: string
  permission: KbAccessPermission
  pathPrefix?: string
}

export interface KnowledgeAccess {
  readPrefixes: string[]
  maintainPrefixes: string[]
  effectiveSyncMode: 'auto' | 'optional'
  hasFolderRules: boolean
  canManage: boolean
  permission?: KbAccessPermission
  sources: Array<{ kind: 'space' | 'folder' | 'file' | 'profile'; targetType?: string; targetId?: string; profileId?: string; profileName?: string; pathPrefix: string; permission: KbAccessPermission }>
}

export interface KbQuotaInfo {
  physicalUsedBytes: number
  logicalActiveBytes: number
  quotaBytes: number
  maxFileBytes: number
  autoSyncMaxFileBytes: number
  defaultQuotaBytes: number
  defaultMaxFileBytes: number
  defaultAutoSyncMaxFileBytes: number
  blobCount: number
  storageVolume?: KbStorageVolumeInfo
}

export interface KbSpaceAdminView {
  id: string
  slug: string
  name: string
  description: string | null
  spaceType: KbSpaceType
  syncPolicy: 'auto' | 'optional'
  allowContributions: boolean
  quotaBytes: number | null
  retentionDays: number | null
  autoSyncMaxFileBytes: number | null
  manifestRevision: number
  manifestHash: string
  fileCount: number
  logicalBytes: number
  reachCount: number
  profileIds: string[]
  createdBy: string | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface KbSpaceMemberView {
  id: string
  name: string
  email?: string
  departmentId: string | null
  departmentName?: string
  spacePermission: KbAccessPermission
  protectedOutOfScope?: boolean
}

export interface KbFolderPermissionView {
  id: string
  pathPrefix: string
  targetType: 'tenant' | 'department' | 'user'
  targetId: string
  targetName?: string
  targetEmail?: string
  departmentName?: string
  permission: KbAccessPermission
}

export interface StagedBlob {
  tmpPath: string
  sha256: string
  sizeBytes: number
  moved: boolean
  finalPath?: string
  ownsFinalPath?: boolean
  committed?: boolean
  releaseReservation?: () => void
}

export interface KbPreviewClassification {
  kind: 'pdf' | 'image' | 'text' | 'too_large'
  contentType: string
  frameOptions: 'SAMEORIGIN' | 'DENY'
  csp: string
  maxBytes?: number
  truncateAtBytes?: number
}

export interface KbTokenAuth {
  deviceId: string
  userId: string
  person: User
}

export interface KnowledgeBaseContext {
  readonly store: Store
  readonly config: ServerConfig
  readonly sealer: Sealer
  readonly db: Db
  readonly tenantId: string
  readonly rootBase: string
  readonly tenantRoot: string
  readonly storage: BlobStorage
  readonly blobPath: (digest: string) => string
  readonly ensureTenantRoot: () => Promise<void>
  readonly storageUnwritableError: (error: NodeJS.ErrnoException) => HttpError
  readonly tenantLimits: () => Promise<{ quotaBytes: number; maxFileBytes: number; autoSyncMaxFileBytes: number }>
  readonly withReserveLock: <T>(work: () => Promise<T>) => Promise<T>
  readonly reserveState: {
    inFlightTenantBytes: number
    readonly inFlightSpaceBytes: Map<string, number>
    readonly inFlightDocKeys: Set<string>
    inFlightSubmissionCount: number
    readonly inFlightUserSubmissionCount: Map<string, number>
    readonly inFlightUserSubmissionBytes: Map<string, number>
  }
}

export type { IncomingMessage, ServerResponse, Readable, KnowledgeLibraryRef, KnowledgeSpaceSummary, User }
