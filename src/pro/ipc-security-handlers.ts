/**
 * Security IPC handlers (`pro:security:*`) extracted from `src/pro/ipc-handlers.ts`.
 */

import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  compileDeniedTools,
  DEFAULT_LOCAL_GUARDRAILS,
  localGuardrailsRequirePtcLock,
  localGuardrailsToPolicy,
  resolveEffectivePtcNodeApiLock,
  type LocalSecurityGuardrails,
} from '@dsmatrix/security-policy/catalog'
import { clearLocalSecurityAuditLogs, readRecentLocalSecurityEvents } from '../workbench-plugin/host/security/audit-log.ts'
import { readLocalSecurityGuardrails, writeLocalSecurityGuardrails } from '../workbench-plugin/host/security/policy-store.ts'
import {
  applyPersonalSessionAction,
  parsePersonalSessionAction,
  readPersonalSessionState,
  toPersonalSessionAllowancesView,
} from '../workbench-plugin/host/security/session-allowances.ts'
import {
  readPersonalTrustedState,
  toPersonalTrustedAllowancesView,
} from '../workbench-plugin/host/security/trusted-allowances.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { PRO_IPC } from './ipc-channels.ts'

export interface SecurityIpcHandlerDeps {
  readonly clientHome: string
  readonly enterprise: EnterpriseController
  readonly assertProductSender: (event: IpcMainInvokeEvent) => void
  readonly broadcastStatus: () => void
  readonly syncLocalSecurityOverlay?: () => boolean
  readonly isLocalSecurityOverlayRestartRequired?: () => boolean
  readonly getActiveSecuritySessionNonce?: () => string | undefined
}

function readSessionOptions(deps: SecurityIpcHandlerDeps): { readonly expectedSessionNonce?: string } {
  const nonce = deps.getActiveSecuritySessionNonce?.()?.trim()
  return nonce !== undefined && nonce !== '' ? { expectedSessionNonce: nonce } : {}
}

export function registerSecurityIpcHandlers(deps: SecurityIpcHandlerDeps): void {
  ipcMain.handle(PRO_IPC.securityGetState, (event) => {
    deps.assertProductSender(event)
    const isEnterprise = deps.enterprise.active()
    const desired = isEnterprise ? deps.enterprise.currentDesiredState() : undefined
    const enterpriseSecurity = desired?.security
    const localGuardrails = isEnterprise
      ? { ...DEFAULT_LOCAL_GUARDRAILS }
      : readLocalSecurityGuardrails(deps.clientHome).guardrails
    const effectivePolicy = isEnterprise
      ? (enterpriseSecurity !== undefined ? structuredClone(enterpriseSecurity) : localGuardrailsToPolicy(DEFAULT_LOCAL_GUARDRAILS))
      : localGuardrailsToPolicy(localGuardrails)
    const compiledTools = isEnterprise && desired !== undefined
      ? compileDeniedTools(desired.tools, (desired.mcp ?? []).map(s => s.name))
      : undefined
    const scheduleDeny = isEnterprise && desired?.schedule?.personalEnabled === false
      ? ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
      : []
    const deniedTools = compiledTools !== undefined
      ? [...compiledTools.exact, ...scheduleDeny, 'web_search']
      : undefined
    const ptcNodeApiLock = resolveEffectivePtcNodeApiLock({
      security: effectivePolicy,
      ...(deniedTools !== undefined ? { deniedTools } : {}),
      ...(compiledTools !== undefined ? { denyAllMcp: compiledTools.denyAllMcp } : {}),
    })
    const sessionAllowances = !isEnterprise
      ? toPersonalSessionAllowancesView(readPersonalSessionState(deps.clientHome, readSessionOptions(deps)))
      : undefined
    const trustedAllowances = !isEnterprise
      ? toPersonalTrustedAllowancesView(readPersonalTrustedState(deps.clientHome))
      : undefined
    return {
      enterprise: isEnterprise,
      locked: isEnterprise,
      localGuardrails,
      effectivePolicy,
      ptcNodeApiLock,
      gatewayDlpSummary: enterpriseSecurity?.gatewayDlpSummary ?? null,
      recentEvents: readRecentLocalSecurityEvents(deps.clientHome, 30),
      ...(sessionAllowances !== undefined ? { sessionAllowances } : {}),
      ...(trustedAllowances !== undefined ? { trustedAllowances } : {}),
      restartRequired: !isEnterprise && (deps.isLocalSecurityOverlayRestartRequired?.() ?? false),
    }
  })

  ipcMain.handle(PRO_IPC.securityUpdateLocal, (event, rawPatch?: unknown) => {
    deps.assertProductSender(event)
    const isEnterprise = deps.enterprise.active()
    if (isEnterprise) {
      return { ok: false, error: 'locked_by_enterprise' }
    }
    const patchRecord = rawPatch !== null && typeof rawPatch === 'object' && !Array.isArray(rawPatch)
      ? rawPatch as Record<string, unknown>
      : {}
    const rawSessionAction = patchRecord['sessionAction']
    if (rawSessionAction !== undefined) {
      const parsedAction = parsePersonalSessionAction(rawSessionAction)
      if (parsedAction === undefined) return { ok: false, error: 'invalid_session_action' }
      let actionRes
      try {
        actionRes = applyPersonalSessionAction(deps.clientHome, parsedAction, readSessionOptions(deps))
      } catch (_writeErr) {
        // Avoid exposing internal filesystem paths or stack traces through Electron IPC.
        return { ok: false, error: 'session_state_write_failed' }
      }
      if (!actionRes.ok) return { ok: false, error: actionRes.error ?? 'session_action_failed' }
    }
    const { guardrails: previousGuardrails } = readLocalSecurityGuardrails(deps.clientHome)
    const hasGuardrailFields =
      typeof patchRecord['protectSensitiveRead'] === 'boolean'
      || typeof patchRecord['protectEnvFiles'] === 'boolean'
      || typeof patchRecord['blockDangerousCommands'] === 'boolean'
      || typeof patchRecord['preventSecretLeakage'] === 'boolean'
      || typeof patchRecord['promptRemotePlaintextHttp'] === 'boolean'
    const patch = patchRecord as Partial<LocalSecurityGuardrails>
    let localGuardrails: LocalSecurityGuardrails = previousGuardrails
    if (hasGuardrailFields) {
      try {
        localGuardrails = writeLocalSecurityGuardrails(deps.clientHome, patch)
      } catch (_writeErr) {
        // Avoid exposing internal filesystem paths or stack traces through Electron IPC.
        return { ok: false, error: 'guardrails_write_failed' }
      }
    }
    const prevDisableNodeApi = localGuardrailsRequirePtcLock(previousGuardrails)
    const nextDisableNodeApi = localGuardrailsRequirePtcLock(localGuardrails)
    const restartRequired = prevDisableNodeApi !== nextDisableNodeApi
      ? (deps.syncLocalSecurityOverlay?.() ?? false)
      : (deps.isLocalSecurityOverlayRestartRequired?.() ?? false)
    if (prevDisableNodeApi !== nextDisableNodeApi) {
      deps.broadcastStatus()
    }
    const effectivePolicy = localGuardrailsToPolicy(localGuardrails)
    const ptcNodeApiLock = resolveEffectivePtcNodeApiLock({ security: effectivePolicy })
    const sessionAllowances = toPersonalSessionAllowancesView(readPersonalSessionState(deps.clientHome, readSessionOptions(deps)))
    const trustedAllowances = toPersonalTrustedAllowancesView(readPersonalTrustedState(deps.clientHome))
    return {
      ok: true,
      enterprise: false,
      locked: false,
      localGuardrails,
      effectivePolicy,
      ptcNodeApiLock,
      gatewayDlpSummary: null,
      recentEvents: readRecentLocalSecurityEvents(deps.clientHome, 30),
      sessionAllowances,
      trustedAllowances,
      restartRequired,
    }
  })

  ipcMain.handle(PRO_IPC.securityClearLocalAudit, (event) => {
    deps.assertProductSender(event)
    const removed = clearLocalSecurityAuditLogs(deps.clientHome)
    return { ok: true, removed }
  })
}
