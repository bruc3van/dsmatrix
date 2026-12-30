import type { DesiredKnowledgeConfig, DesiredKnowledgeCreationPolicy, KnowledgeSpaceSummary, ManagedKnowledgeSpace } from '@dsmatrix/protocol'
import type { ServerConfig } from './config.ts'
import { KB_TOKEN_CREDENTIAL_REF } from './knowledge-store.ts'
import type { TenantRecord } from './store.ts'

export function buildDesiredKnowledgeConfig(params: {
  publicBase: string
  tenant: TenantRecord
  config: ServerConfig
  userSpaces: ReadonlyArray<KnowledgeSpaceSummary>
  toManagedSpaces: (spaces: ReadonlyArray<KnowledgeSpaceSummary>) => ManagedKnowledgeSpace[]
  creationPolicy?: DesiredKnowledgeCreationPolicy
  includeKnowledgeWorkspace: boolean
  includeKnowledgeSelfService: boolean
  includeDeliveryLimits: boolean
}): DesiredKnowledgeConfig {
  const {
    publicBase,
    tenant,
    config,
    userSpaces,
    toManagedSpaces,
    creationPolicy,
    includeKnowledgeWorkspace,
    includeKnowledgeSelfService,
    includeDeliveryLimits,
  } = params
  const maxFileBytes = tenant.kb_max_file_bytes ?? config.knowledgeMaxFileBytes
  const autoSyncMaxFileBytes = Math.min(maxFileBytes, tenant.kb_auto_sync_max_file_bytes ?? config.knowledgeAutoSyncMaxFileBytes)
  const maxLocalBytes = Math.min(
    config.knowledgeClientMaxLocalBytes,
    Math.max(maxFileBytes, tenant.kb_storage_quota_bytes ?? config.knowledgeDefaultQuotaBytes),
  )
  const managedSpaces = toManagedSpaces(userSpaces).map((space) => {
    if (includeKnowledgeWorkspace && includeKnowledgeSelfService && includeDeliveryLimits) return space
    const next = { ...space }
    if (!includeKnowledgeWorkspace) {
      Reflect.deleteProperty(next, 'spaceType')
      Reflect.deleteProperty(next, 'isManager')
    }
    if (!includeKnowledgeSelfService) {
      Reflect.deleteProperty(next, 'description')
    }
    if (!includeDeliveryLimits) {
      Reflect.deleteProperty(next, 'autoSyncMaxFileBytes')
    }
    return next
  })
  return {
    serverUrl: publicBase,
    credential: KB_TOKEN_CREDENTIAL_REF,
    spaces: managedSpaces,
    maxFileBytes,
    ...(includeDeliveryLimits ? { autoSyncMaxFileBytes } : {}),
    maxLocalBytes,
    ...(includeKnowledgeSelfService && creationPolicy !== undefined ? { creationPolicy } : {}),
  }
}
