/**
 * Host-only Cordis entry for `@dsmatrix/plugin-enterprise-host`.
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

import { attachAuthModule } from './auth.ts'
import { attachHostSessionRunnerModule } from './host-session-runner.ts'
import { attachRemoteApprovalModule } from './remote-approval.ts'
import { attachScheduleSyncModule } from './schedule-sync.ts'
import { attachTelemetryModule } from './telemetry.ts'
import { attachWorkingDirectoryMigrationModule } from './working-directory-migration.ts'
import type { EnterpriseHostPluginConfig, HostContextLike } from './types.ts'

export { attachAuthModule, signEnterpriseSessionCookie, verifyEnterpriseSessionCookie, verifyWorkspaceTicket } from './auth.ts'
export { attachHostSessionRunnerModule } from './host-session-runner.ts'
export { attachRemoteApprovalModule } from './remote-approval.ts'
export { attachScheduleSyncModule, extractRRuleTimeZone, mapScheduleCatalogEntry } from './schedule-sync.ts'
export { attachTelemetryModule } from './telemetry.ts'
export { attachWorkingDirectoryMigrationModule, remapLegacyManagedHomePath } from './working-directory-migration.ts'
export type * from './types.ts'

export const name = 'dsmatrix-enterprise-host'

export function apply(ctx: HostContextLike | undefined, config: EnterpriseHostPluginConfig | undefined): void {
  if (ctx === undefined) return
  const register = (): (() => Promise<void>) => {
    const cleanups: Array<() => Promise<void> | void> = []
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
      const approvalHandle = attachRemoteApprovalModule(ctx, config.remoteApproval)
      cleanups.push(() => approvalHandle.cleanup())
    }
    if (config?.hostSessionRunner !== undefined) {
      const hostRunnerHandle = attachHostSessionRunnerModule(ctx, config.hostSessionRunner)
      cleanups.push(() => hostRunnerHandle.cleanup())
    }
    if (config?.workingDirectoryMigration !== undefined) {
      const wdMigrationHandle = attachWorkingDirectoryMigrationModule(ctx, config.workingDirectoryMigration)
      cleanups.push(() => wdMigrationHandle.cleanup())
    }
    return async () => {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'dsmatrix-enterprise-host: lifecycle')
  } else {
    void register()
  }
}
