/**
 * Security IPC handlers (`pro:security:*`) extracted from `src/pro/ipc-handlers.ts`.
 */

import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { mergeEnterpriseAndLocalSecurity, type LocalSecurityGuardrails } from '@dsmatrix/security-policy/catalog'
import { clearLocalSecurityAuditLogs, readRecentLocalSecurityEvents } from '../workbench-plugin/host/security/audit-log.ts'
import { readLocalSecurityGuardrails, writeLocalSecurityGuardrails } from '../workbench-plugin/host/security/policy-store.ts'
import {
  applyPersonalSessionAction,
  parsePersonalSessionAction,
  readPersonalSessionState,
  toPersonalSessionAllowancesView,
} from '../workbench-plugin/host/security/session-allowances.ts'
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
    const { guardrails: localGuardrails } = readLocalSecurityGuardrails(deps.clientHome)
    const effectivePolicy = mergeEnterpriseAndLocalSecurity(enterpriseSecurity, localGuardrails)
    const sessionAllowances = !isEnterprise
      ? toPersonalSessionAllowancesView(readPersonalSessionState(deps.clientHome, readSessionOptions(deps)))
      : undefined
    return {
      enterprise: isEnterprise,
      locked: isEnterprise && enterpriseSecurity?.locked === true,
      localGuardrails,
      effectivePolicy,
      gatewayDlpSummary: enterpriseSecurity?.gatewayDlpSummary ?? null,
      recentEvents: readRecentLocalSecurityEvents(deps.clientHome, 30),
      ...(sessionAllowances !== undefined ? { sessionAllowances } : {}),
      restartRequired: !isEnterprise && (deps.isLocalSecurityOverlayRestartRequired?.() ?? false),
    }
  })

  ipcMain.handle(PRO_IPC.securityUpdateLocal, (event, rawPatch?: unknown) => {
    deps.assertProductSender(event)
    const isEnterprise = deps.enterprise.active()
    const desired = isEnterprise ? deps.enterprise.currentDesiredState() : undefined
    if (isEnterprise && desired?.security?.locked === true) {
      return { ok: false, error: 'locked_by_enterprise' }
    }
    const patchRecord = rawPatch !== null && typeof rawPatch === 'object' && !Array.isArray(rawPatch)
      ? rawPatch as Record<string, unknown>
      : {}
    const rawSessionAction = patchRecord['sessionAction']
    if (rawSessionAction !== undefined) {
      if (isEnterprise) return { ok: false, error: 'locked_by_enterprise' }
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
    const prevDisableNodeApi = previousGuardrails.protectSensitiveRead || previousGuardrails.promptRemotePlaintextHttp
    const nextDisableNodeApi = localGuardrails.protectSensitiveRead || localGuardrails.promptRemotePlaintextHttp
    let restartRequired = false
    if (!isEnterprise) {
      restartRequired = prevDisableNodeApi !== nextDisableNodeApi
        ? (deps.syncLocalSecurityOverlay?.() ?? false)
        : (deps.isLocalSecurityOverlayRestartRequired?.() ?? false)
      if (prevDisableNodeApi !== nextDisableNodeApi) {
        deps.broadcastStatus()
      }
    }
    const effectivePolicy = mergeEnterpriseAndLocalSecurity(desired?.security, localGuardrails)
    const sessionAllowances = !isEnterprise
      ? toPersonalSessionAllowancesView(readPersonalSessionState(deps.clientHome, readSessionOptions(deps)))
      : undefined
    return {
      ok: true,
      enterprise: isEnterprise,
      locked: false,
      localGuardrails,
      effectivePolicy,
      gatewayDlpSummary: desired?.security?.gatewayDlpSummary ?? null,
      recentEvents: readRecentLocalSecurityEvents(deps.clientHome, 30),
      ...(sessionAllowances !== undefined ? { sessionAllowances } : {}),
      restartRequired,
    }
  })

  ipcMain.handle(PRO_IPC.securityClearLocalAudit, (event) => {
    deps.assertProductSender(event)
    const removed = clearLocalSecurityAuditLogs(deps.clientHome)
    return { ok: true, removed }
  })
}
