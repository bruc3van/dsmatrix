/**
 * Host-only Cordis entry for `@dsmatrix/plugin-enterprise-host`.
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

import { attachAuthModule } from './auth.ts'
import { attachBrowserPoolToolsModule } from './browser-pool-tools.ts'
import { attachGuiActivityModule } from './gui-activity.ts'
import { attachHostSessionRunnerModule } from './host-session-runner.ts'
import { attachRemoteApprovalModule } from './remote-approval.ts'
import { attachScheduleSyncModule } from './schedule-sync.ts'
import { attachTelemetryModule } from './telemetry.ts'
import { attachWorkingDirectoryMigrationModule } from './working-directory-migration.ts'
import { attachWorkspaceEscalationModule } from './workspace-escalation.ts'
import type { EnterpriseHostPluginConfig, HostContextLike } from './types.ts'

export { attachAuthModule, signEnterpriseSessionCookie, verifyEnterpriseSessionCookie, verifyWorkspaceTicket } from './auth.ts'
export { attachBrowserPoolToolsModule } from './browser-pool-tools.ts'
export { attachGuiActivityModule } from './gui-activity.ts'
export { attachHostSessionRunnerModule } from './host-session-runner.ts'
export { attachRemoteApprovalModule } from './remote-approval.ts'
export { attachScheduleSyncModule, extractRRuleTimeZone, mapScheduleCatalogEntry } from './schedule-sync.ts'
export { attachTelemetryModule } from './telemetry.ts'
export { attachWorkingDirectoryMigrationModule, remapLegacyManagedHomePath } from './working-directory-migration.ts'
export { attachWorkspaceEscalationModule } from './workspace-escalation.ts'
export type * from './types.ts'

export const name = 'dsmatrix-enterprise-host'

export function apply(ctx: HostContextLike | undefined, config: EnterpriseHostPluginConfig | undefined): void {
  if (ctx === undefined) return
  const register = (): (() => Promise<void>) => {
    const cleanups: Array<() => Promise<void> | void> = []
    const activeRunsBySession = new Map<string, string>()
    if (config?.auth !== undefined) {
      const authHandle = attachAuthModule(ctx, config.auth)
      cleanups.push(() => authHandle.cleanup())
    }
    if (config?.telemetry !== undefined) {
      cleanups.push(attachTelemetryModule(ctx, config.telemetry))
    }
    if (config?.scheduleSync !== undefined) {
      const schedHandle = attachScheduleSyncModule(ctx, config.scheduleSync)
      cleanups.push(() => schedHandle.cleanup())
    }
    if (config?.remoteApproval !== undefined) {
      const approvalHandle = attachRemoteApprovalModule(ctx, config.remoteApproval, activeRunsBySession)
      cleanups.push(() => approvalHandle.cleanup())
    }
    if (config?.hostSessionRunner !== undefined) {
      const hostRunnerHandle = attachHostSessionRunnerModule(ctx, config.hostSessionRunner, activeRunsBySession)
      cleanups.push(() => hostRunnerHandle.cleanup())
    }
    if (config?.workingDirectoryMigration !== undefined) {
      const wdMigrationHandle = attachWorkingDirectoryMigrationModule(ctx, config.workingDirectoryMigration)
      cleanups.push(() => wdMigrationHandle.cleanup())
    }
    if (config?.browserPool !== undefined) {
      const browserPoolHandle = attachBrowserPoolToolsModule(ctx, config.browserPool, activeRunsBySession)
      cleanups.push(() => browserPoolHandle.cleanup())
    }
    if (config?.workspaceEscalation !== undefined) {
      const escalationHandle = attachWorkspaceEscalationModule(ctx, config.workspaceEscalation, activeRunsBySession)
      cleanups.push(() => escalationHandle.cleanup())
    }
    if (config?.guiActivity !== undefined) {
      const guiHandle = attachGuiActivityModule(ctx, config.guiActivity)
      cleanups.push(() => guiHandle.cleanup())
    }
    return async () => {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
      activeRunsBySession.clear()
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'dsmatrix-enterprise-host: lifecycle')
  } else {
    void register()
  }
}
