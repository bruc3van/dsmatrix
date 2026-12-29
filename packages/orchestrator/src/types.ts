import type { WebWorkspaceKind, WebWorkspaceStatus } from '@dsmatrix/protocol'

export type ContainerRuntimeName = 'runc' | 'runsc'
export type OrchestratorDriverName = 'docker' | 'kubernetes'

export interface WorkspaceTierSpec {
  readonly id: WebWorkspaceKind
  readonly image: string
  readonly cpus: number
  readonly memoryLimitBytes: number
  readonly diskQuotaBytes: number
  readonly pidsLimit: number
  readonly enableVnc: boolean
  readonly vncPort?: number
  readonly shmSizeBytes?: number
  readonly runtimeClass?: string
}

export interface EnsureWorkspaceRequest {
  tenantId: string
  userId: string
  workspaceId: string
  volumeRef: string
  image: string
  cpus: number
  memoryLimitBytes: number
  diskQuotaBytes: number
  pidsLimit: number
  enableVnc?: boolean
  vncPort?: number
  shmSizeBytes?: number
  runtimeClass?: string
  publicUrl: string
  trustedHost: string
  env?: Record<string, string>
}

export interface WorkspaceRuntimeStatus {
  workspaceId: string
  status: WebWorkspaceStatus
  containerId?: string
  internalEndpoint?: string
  vncInternalEndpoint?: string
  volumeRef: string
  tenantId?: string
  startedAt?: number
  createdAt?: number
  terminal?: boolean
  error?: string
}

export interface WorkspaceVolumeInfo {
  volumeRef: string
  workspaceId?: string
  tenantId?: string
  userId?: string
  createdAt?: number
}

export interface OrchestratorDriverCapabilities {
  readonly driver: OrchestratorDriverName
  readonly diskQuotaEnforced: boolean
}

export interface ContainerRuntimeDriver {
  readonly capabilities?: OrchestratorDriverCapabilities
  ensure(req: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<WorkspaceRuntimeStatus>
  stop(workspaceId: string): Promise<WorkspaceRuntimeStatus>
  remove(workspaceId: string, options?: { removeVolume?: boolean; volumeRef?: string }): Promise<void>
  status(workspaceId: string): Promise<WorkspaceRuntimeStatus | null>
  list(): Promise<WorkspaceRuntimeStatus[]>
  listVolumes?(): Promise<WorkspaceVolumeInfo[]>
  removeVolume?(volumeRef: string, expectedWorkspaceId?: string, expectedTenantId?: string): Promise<void>
}

export interface OrchestratorServerConfig {
  host: string
  port: number
  token: string
  allowedImages: readonly string[]
  allowedRuntimeClasses?: readonly string[]
  containerRuntime: ContainerRuntimeName
  execNetwork: string
  returnHost: string
  bindHost: string
  maxActiveContainers: number
  maxMemoryBytes: number
  maxCpus: number
  maxDiskQuotaBytes: number
  maxPidsLimit: number
  readyTimeoutMs: number
}
