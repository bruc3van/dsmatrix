import { callControlBridgeJson, resolveControlBridgeCredentials } from './bridge-client.ts'
import type {
  EnterpriseHostGuiActivityConfig,
  HostContextLike,
  ToolExecutionLike,
} from './types.ts'

const GUI_ACTIVITY_THROTTLE_MS = 30_000

export interface GuiActivityHandle {
  cleanup(): Promise<void>
}

export function attachGuiActivityModule(
  ctx: HostContextLike,
  config: EnterpriseHostGuiActivityConfig,
): GuiActivityHandle {
  if (config.enabled === false || typeof ctx.on !== 'function') {
    return { cleanup: async () => undefined }
  }
  let lastSentAt = 0
  const pending = new Set<Promise<void>>()

  const report = (): void => {
    const now = Date.now()
    if (now - lastSentAt < GUI_ACTIVITY_THROTTLE_MS) return
    const creds = resolveControlBridgeCredentials(config)
    if (creds === undefined) return
    lastSentAt = now
    const task = callControlBridgeJson(creds, 'POST', '/workspace/gui-activity', {}, undefined, 5_000)
      .then(() => undefined, () => undefined)
      .finally(() => {
        pending.delete(task)
      })
    pending.add(task)
  }

  const dispose = ctx.on('tools/pre-execute', (execArg: unknown, nextArg: unknown) => {
    const exec = execArg as ToolExecutionLike | undefined
    const toolName = exec?.name ?? ''
    if (toolName === 'cua' || toolName === 'cua_run_code' || toolName.startsWith('mcp__cua-driver-mcp__')) {
      report()
    }
    if (typeof nextArg === 'function') {
      return (nextArg as () => unknown)()
    }
    return undefined
  }, { prepend: true, global: true })

  return {
    async cleanup(): Promise<void> {
      dispose()
      await Promise.allSettled([...pending])
    },
  }
}
