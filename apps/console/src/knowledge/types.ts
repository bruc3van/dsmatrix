import type { Child } from '../ui.ts'
import type {
  ConsoleMe,
  ConsoleUserRecord,
  DepartmentRecord,
  } from '../types.ts'

export interface BreadcrumbItem {
  label: string
  href?: string
}

export interface KnowledgeMe extends ConsoleMe {
  capabilities?: (NonNullable<ConsoleMe['capabilities']> & {
    managedSpaceIds?: readonly string[]
  }) | null
}

export interface KnowledgeRouteContext {
  me: KnowledgeMe
  counts?: Record<string, number>
  query: URLSearchParams
  signal?: AbortSignal
  canManageKbGlobal: () => boolean
  canCreateKbSpace: () => boolean
  canManageSystem: () => boolean
  canManageSecurity: () => boolean
  canViewAudit?: () => boolean
  canWrite?: () => boolean
  isKbManagerOnly: () => boolean
  setDirty: (flag: boolean, scope?: string) => void
  refresh: () => Promise<void> | void
  render: (crumbs: readonly BreadcrumbItem[], content: Child) => void
}

export type KbSpaceType = 'department' | 'project'
export type KbSyncPolicy = 'auto' | 'optional'
export type KbPermissionLevel = 'read' | 'maintain' | 'manage'
export type KbTargetType = 'tenant' | 'department' | 'user'

export interface KbPermissionRule {
  pathPrefix?: string | null
  targetType: KbTargetType
  targetId: string
  permission: KbPermissionLevel
  targetName?: string | null
  targetStatus?: string | null
  targetAccountKind?: 'human' | 'service' | null
}

export interface KbDocumentSummary {
  id: string
  spaceId?: string
  relPath: string
  title: string
  sizeBytes?: number
  mimeType?: string | null
  currentVersion: number
  docRevision?: number
  tags?: readonly string[] | null
  updatedAt?: number | null
}

export interface KbDocumentVersion {
  version: number
  sizeBytes?: number
  changeNote?: string | null
  createdAt?: number | null
}

export interface KbDocumentDetail extends KbDocumentSummary {
  versions?: readonly KbDocumentVersion[]
}

export interface KbSpaceSummary {
  id: string
  name: string
  slug: string
  spaceType?: KbSpaceType | string
  description?: string | null
  syncPolicy: KbSyncPolicy
  allowContributions?: boolean
  quotaBytes?: number | null
  retentionDays?: number | null
  autoSyncMaxFileBytes?: number | null
  fileCount?: number
  logicalBytes?: number
  reachCount?: number
  archivedAt: number | string | null
  updatedAt?: number | null
}

export interface KbSpaceDetail extends KbSpaceSummary {
  folders?: readonly string[] | null
  permissions?: readonly KbPermissionRule[] | null
  profileIds?: readonly string[] | null
  canManage?: boolean
  canManagePermissions?: boolean
  canDelegateManagers?: boolean
}

export interface KbStorageVolume {
  path: string
  freeBytes: number
  totalBytes: number
  warning?: boolean
}

export interface KbQuotaInfo {
  quotaBytes: number
  physicalUsedBytes: number
  logicalActiveBytes: number
  maxFileBytes: number
  autoSyncMaxFileBytes?: number
  storageVolume?: KbStorageVolume | null
}

export interface KbSubmissionRecord {
  id: string
  title: string
  relPath: string
  sizeBytes: number
  mimeType?: string | null
  status: string
  spaceId: string
  spaceName?: string | null
  userId: string
  userName?: string | null
  note?: string | null
  reviewNote?: string | null
  createdAt: string
  reviewedAt?: string | null
}

export interface KbSubmissionsResponse {
  submissions?: KbSubmissionRecord[]
}

export interface KbOrgPickerServiceAccount {
  id: string
  name: string
  department_id: string | null
  owner_user_id: string | null
  status: string
}

export interface KbOrgPickerResponse {
  departments?: DepartmentRecord[]
  users?: ConsoleUserRecord[]
  serviceAccounts?: KbOrgPickerServiceAccount[]
  allowTenant?: boolean
  crossDeptAllowed?: boolean
}

export interface DirectoryBreadcrumb {
  path: string
  name: string
}

export interface DirectoryTreeNode<TDoc extends { relPath: string } = KbDocumentSummary> {
  path: string
  name: string
  depth: number
  parentPath: string | null
  children: DirectoryTreeNode<TDoc>[]
  directDocs: TDoc[]
  totalDocCount: number
  hasCustomPermission: boolean
  isVirtual: boolean
}

export interface DirectoryTree<TDoc extends { relPath: string } = KbDocumentSummary> {
  root: DirectoryTreeNode<TDoc>
  nodesByPath: Map<string, DirectoryTreeNode<TDoc>>
  ancestorPaths: (rawPath: unknown) => string[]
  allFolderPaths: string[]
}

export interface PreviewTarget {
  title: string
  relPath: string
  sizeBytes?: number
  mimeType?: string | null
  previewUrl: string
  downloadUrl?: string
}

export interface DroppedFileItem {
  file: File
  rel: string
}

export interface WebkitFileEntry extends FileSystemEntry {
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void
}

export interface WebkitDirectoryReader {
  readEntries: (success: (entries: FileSystemEntry[]) => void, error?: (err: unknown) => void) => void
}

export interface WebkitDirectoryEntry extends FileSystemEntry {
  createReader?: () => WebkitDirectoryReader
}

export interface ParsedCsvResult {
  rows: string[][]
  colsTruncated: boolean
}

export type DocBrowserEntry =
  | { kind: 'folder'; node: DirectoryTreeNode<KbDocumentSummary> }
  | { kind: 'doc'; doc: KbDocumentSummary }
