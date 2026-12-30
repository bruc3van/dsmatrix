/**
 * Host entry for the DSMatrix Workbench plugin.
 * Phase 1 acts as the Loader anchor so ClientModuleRegistry serves `./client`
 * over `/plugins/` without touching the user's profile manifest.
 * @module dsmatrix/workbench-plugin
 */

import { applyEnterprisePolicy, type PolicyConfig, type PolicyContext } from '../pro/enterprise/policy-plugin.ts'
import { applySecurityGuard, type SecurityGuardContext } from './host/security/guard-plugin.ts'
import { attachSessionCatalogSync } from './host/session-catalog-sync.ts'
import { registerCompanySkillAssistant, type SkillSubmitConfig } from './host/skill-assistant.ts'
import { registerWorkbenchRemoteService, type WorkbenchRpcConfig } from './host/workbench-rpc.ts'

export const name = 'dsmatrix-workbench'

function parseSkillSubmitConfig(raw: unknown): SkillSubmitConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as { serverUrl?: unknown; credential?: unknown; dshHome?: unknown }
  if (typeof obj.serverUrl !== 'string' || obj.serverUrl.trim() === '') return undefined
  if (typeof obj.credential !== 'string' || obj.credential.trim() === '') return undefined
  return {
    serverUrl: obj.serverUrl.trim(),
    credential: obj.credential.trim(),
    ...(typeof obj.dshHome === 'string' && obj.dshHome.trim() !== '' ? { dshHome: obj.dshHome.trim() } : {}),
  }
}

type WorkbenchHostContext = PolicyContext & SecurityGuardContext
type WorkbenchHostConfig = PolicyConfig & WorkbenchRpcConfig

export function apply(ctx?: WorkbenchHostContext, config?: WorkbenchHostConfig): void {
  if (ctx === undefined) return
  const securityGuardOwnsTools = typeof config?.clientHome === 'string' && config.clientHome.trim() !== ''
  applyEnterprisePolicy(ctx, config, { skipToolsPolicy: securityGuardOwnsTools })
  applySecurityGuard(ctx, config)
  if (config?.enterprise === true) {
    registerWorkbenchRemoteService(ctx as Parameters<typeof registerWorkbenchRemoteService>[0], config)
    const spoolDir = typeof config.sessionCatalogSpoolDir === 'string' && config.sessionCatalogSpoolDir.trim() !== ''
      ? config.sessionCatalogSpoolDir.trim()
      : undefined
    const clientHome = typeof config.clientHome === 'string' && config.clientHome.trim() !== ''
      ? config.clientHome.trim()
      : undefined
    const scopeKey = typeof config.sessionCatalogScopeKey === 'string' && config.sessionCatalogScopeKey.trim() !== ''
      ? config.sessionCatalogScopeKey.trim()
      : undefined
    attachSessionCatalogSync(
      ctx as Parameters<typeof attachSessionCatalogSync>[0],
      spoolDir !== undefined || clientHome !== undefined || scopeKey !== undefined
        ? {
            ...(spoolDir !== undefined ? { spoolDir } : {}),
            ...(clientHome !== undefined ? { clientHome } : {}),
            ...(scopeKey !== undefined ? { scopeKey } : {}),
          }
        : undefined,
    )
    const skillSubmit = parseSkillSubmitConfig(config.skillSubmit)
    if (skillSubmit !== undefined) {
      registerCompanySkillAssistant(ctx as Parameters<typeof registerCompanySkillAssistant>[0], skillSubmit)
    }
  }
}
