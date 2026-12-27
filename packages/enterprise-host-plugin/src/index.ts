/**
 * Host-only Cordis entry for `@dsmatrix/plugin-enterprise-host`.
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

import { attachTelemetryModule } from './telemetry.ts'
import type { EnterpriseHostPluginConfig, HostContextLike } from './types.ts'

export const name = 'dsmatrix-enterprise-host'

export function apply(ctx: HostContextLike | undefined, config: EnterpriseHostPluginConfig | undefined): void {
  if (ctx === undefined) return
  const register = (): (() => Promise<void>) => {
    const cleanups: Array<() => Promise<void> | void> = []
    if (config?.telemetry !== undefined) {
      cleanups.push(attachTelemetryModule(ctx, config.telemetry))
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
