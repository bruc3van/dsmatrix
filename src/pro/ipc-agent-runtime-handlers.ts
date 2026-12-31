/**
 * Agent runtime IPC handlers (`pro:agent-runtime:*`) extracted from `src/pro/ipc-handlers.ts`.
 */

import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  cleanupLegacyAgentRuntime,
  isAgentRuntimeRestartNeeded,
  type AgentRuntimeState,
  type LocalPythonProbe,
} from './agent-runtime/index.ts'
import type { ClientSettings } from './client-settings.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { PRO_IPC } from './ipc-channels.ts'
import type { ShellConfirmButton } from './shell-pages/index.ts'

export interface AgentRuntimeIpcHandlerDeps {
  readonly clientHome: string
  readonly enterprise: EnterpriseController
  readonly assertProductSender: (event: IpcMainInvokeEvent) => void
  readonly isChineseLocale: () => boolean
  readonly broadcastStatus: () => void
  readonly relaunchClient: () => void
  readonly loadSettings: () => ClientSettings
  readonly patchSettings: (patch: Partial<ClientSettings>, removeKeys?: readonly (keyof ClientSettings)[]) => void
  readonly refreshActiveAgentRuntime: (settings: ClientSettings) => AgentRuntimeState | undefined
  readonly clearLocalPythonCache: () => void
  readonly inspectQuit: () => Promise<{ readonly activeTasks: boolean; readonly scheduledTasks: boolean } | undefined>
  readonly openShellConfirmModal: (options: {
    readonly title: string
    readonly message: string
    readonly detail?: string
    readonly buttons: readonly ShellConfirmButton[]
    readonly defaultId: number
    readonly cancelId: number
    readonly parentWindow?: BrowserWindow
  }) => Promise<number>
  readonly getAgentRuntimeRestartPending: () => boolean
  readonly setAgentRuntimeRestartPending: (pending: boolean) => void
  readonly warmLocalPythonObservation: (state: AgentRuntimeState) => Promise<void>
  readonly getLocalPythonObservation: (state: AgentRuntimeState) => { readonly probe?: LocalPythonProbe }
  readonly getActiveHostEffectivePython: () => 'bundled' | 'local' | 'missing' | undefined
  readonly getActiveHostPrimaryRuntimeDir: () => string | undefined
  readonly getActiveHostBundledOfficeAvailable?: () => boolean | undefined
  readonly copyDiagnosticsSummary: (rawOptions?: unknown) => Promise<unknown>
}

export function registerAgentRuntimeIpcHandlers(deps: AgentRuntimeIpcHandlerDeps): void {
  ipcMain.handle(PRO_IPC.agentRuntimeSetSource, async (event, source: unknown, rawOptions?: unknown) => {
    deps.assertProductSender(event)
    const isEnterprise = deps.enterprise.active()
    const enterpriseEnforced = isEnterprise && deps.enterprise.pythonMode() === 'bundled'
    if (enterpriseEnforced) {
      return {
        saved: false,
        error: deps.isChineseLocale()
          ? '企业策略已锁定使用内置运行时'
          : 'Built-in runtime is enforced by your organisation',
      }
    }
    const confirmInPage = (rawOptions !== null && typeof rawOptions === 'object' ? (rawOptions as { confirmInPage?: unknown }).confirmInPage : undefined) === true
    const normalized = source === 'auto' ? 'auto' : 'bundled'
    deps.patchSettings(
      isEnterprise
        ? { enterpriseAgentPythonSource: normalized }
        : { agentPythonSource: normalized },
    )
    const state = deps.refreshActiveAgentRuntime(deps.loadSettings())
    deps.clearLocalPythonCache()
    if (state?.mode === 'local-first') {
      await deps.warmLocalPythonObservation(state)
    }
    const obs = state !== undefined ? deps.getLocalPythonObservation(state) : {}
    const needsRestart = isAgentRuntimeRestartNeeded({
      state,
      localPython: obs.probe,
      activeHostEffectivePython: deps.getActiveHostEffectivePython(),
      activeHostPrimaryRuntimeDir: deps.getActiveHostPrimaryRuntimeDir(),
      activeHostBundledOfficeAvailable: deps.getActiveHostBundledOfficeAvailable?.(),
    })
    let restartRequired = false
    let activeTasks = false
    if (!needsRestart) {
      deps.setAgentRuntimeRestartPending(false)
      deps.broadcastStatus()
      if (isEnterprise) deps.enterprise.reportAgentRuntimeChange()
      return { saved: true, needsInstall: false }
    }
    const quitState = await deps.inspectQuit().catch(() => undefined)
    let shouldRestart = true
    if (quitState?.activeTasks === true) {
      if (confirmInPage) {
        shouldRestart = false
        activeTasks = true
      } else {
        const zh = deps.isChineseLocale()
        const answer = await deps.openShellConfirmModal({
          title: zh ? '切换 Python 来源' : 'Switch Python source',
          message: zh ? '立即重启以应用新的 Python 环境？' : 'Restart to apply the new Python environment?',
          detail: zh
            ? '当前有正在执行的 Agent 任务，立即重启将会中断这些任务。'
            : 'An Agent task is currently running. Restarting now will interrupt it.',
          buttons: [
            { label: zh ? '稍后重启' : 'Restart later', variant: 'secondary' },
            { label: zh ? '立即重启' : 'Restart now', variant: 'primary' },
          ],
          defaultId: 1,
          cancelId: 0,
        })
        shouldRestart = answer === 1
      }
    }
    if (shouldRestart) {
      deps.broadcastStatus()
      setImmediate(() => { deps.relaunchClient() })
    } else {
      restartRequired = true
      deps.setAgentRuntimeRestartPending(true)
      deps.broadcastStatus()
    }
    return {
      saved: true,
      needsInstall: false,
      ...(restartRequired ? { restartRequired: true } : {}),
      ...(activeTasks ? { activeTasks: true } : {}),
    }
  })

  ipcMain.handle(PRO_IPC.agentRuntimeRecheck, async (event) => {
    deps.assertProductSender(event)
    deps.clearLocalPythonCache()
    const state = deps.refreshActiveAgentRuntime(deps.loadSettings())
    if (state?.mode === 'local-first') {
      await deps.warmLocalPythonObservation(state)
    }
    const obs = state !== undefined ? deps.getLocalPythonObservation(state) : {}
    const restartRequired = isAgentRuntimeRestartNeeded({
      state,
      localPython: obs.probe,
      activeHostEffectivePython: deps.getActiveHostEffectivePython(),
      activeHostPrimaryRuntimeDir: deps.getActiveHostPrimaryRuntimeDir(),
      activeHostBundledOfficeAvailable: deps.getActiveHostBundledOfficeAvailable?.(),
    })
    deps.setAgentRuntimeRestartPending(restartRequired)
    deps.broadcastStatus()
    deps.enterprise.reportAgentRuntimeChange()
    return { ok: true, restartRequired }
  })

  ipcMain.handle(PRO_IPC.agentRuntimeCleanupLegacy, (event) => {
    deps.assertProductSender(event)
    const removed = cleanupLegacyAgentRuntime(deps.clientHome)
    deps.broadcastStatus()
    return { ok: true, removed }
  })

  ipcMain.handle(PRO_IPC.agentRuntimeCopyInfo, async (event) => {
    deps.assertProductSender(event)
    return await deps.copyDiagnosticsSummary({ privacyLevel: 'anonymous', includeProbes: false })
  })

  for (const unsupported of [PRO_IPC.agentRuntimeImportZip, PRO_IPC.agentRuntimeInstallBuiltin, PRO_IPC.agentRuntimeRepair, PRO_IPC.agentRuntimeRemove]) {
    ipcMain.handle(unsupported, (event) => {
      deps.assertProductSender(event)
      return { ok: false, error: deps.isChineseLocale() ? '当前使用官方内置统一运行时' : 'Managed by the official bundled primary runtime' }
    })
  }
}
