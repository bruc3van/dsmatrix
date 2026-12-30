import { join } from 'node:path'
import { app } from 'electron'
import type { ClientSettings } from './client-settings.ts'
import type { DiagnosticsRecorder } from './diagnostics/index.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { PRO_IPC } from './ipc-channels.ts'
import type { ShellModalController } from './shell-pages/modal-controller.ts'
import type { ProBrandingBridgeContext } from './types.ts'
import { ProUpdater, type toDesktopUpdatePresentation } from './updater/index.ts'

export interface DesktopUpdaterDeps {
  readonly clientHome: string
  readonly desktopVersion: string
  readonly isChineseLocale: () => boolean
  readonly loadSettings: () => ClientSettings
  readonly patchSettings: (patch: Partial<ClientSettings>) => void
  readonly enterprise: () => EnterpriseController
  readonly diagnosticsRecorder: DiagnosticsRecorder
  readonly getBridgeContext: () => ProBrandingBridgeContext | undefined
  readonly getPendingUpdatePresentation: () => ((presentation: ReturnType<typeof toDesktopUpdatePresentation>) => void) | undefined
  readonly getShellModals: () => ShellModalController | undefined
  readonly isMandatoryUpdateEnforcing: () => boolean
  readonly stopHostAndRecord: (reason: string) => Promise<void>
  readonly relaunchClient: () => void
  readonly quitClient: () => void
  readonly syncTray: () => void
  readonly enforceMandatoryUpdateModal: () => Promise<void>
}

export function createDesktopUpdater(deps: DesktopUpdaterDeps): ProUpdater {
  const {
    clientHome,
    desktopVersion,
    isChineseLocale,
    loadSettings,
    patchSettings,
    diagnosticsRecorder,
    getBridgeContext,
    getPendingUpdatePresentation,
    getShellModals,
    isMandatoryUpdateEnforcing,
    stopHostAndRecord,
    relaunchClient,
    quitClient,
    syncTray,
    enforceMandatoryUpdateModal,
  } = deps
  const ent = (): EnterpriseController => deps.enterprise()
  let lastUpdaterPhase: string | undefined
  let lastUpdaterVersion: string | undefined

  return new ProUpdater({
    currentVersion: desktopVersion,
    downloadDir: join(clientHome, 'updates'),
    loadPersistence: () => {
      const s = loadSettings()
      return { dismissedVersion: s.updateDismissedVersion, lastCheckedAt: s.updateLastCheckedAt }
    },
    savePersistence: (next) => {
      patchSettings({
        ...(next.dismissedVersion !== undefined ? { updateDismissedVersion: next.dismissedVersion } : {}),
        ...(next.lastCheckedAt !== undefined ? { updateLastCheckedAt: next.lastCheckedAt } : {}),
      })
    },
    managedPolicy: () => ent().managedUpdates(),
    managedUpdateTrust: () => ent().managedUpdateTrust(),
    hostControl: () => {
      const bridgeContext = getBridgeContext()
      const ctrl = bridgeContext?.setHostUpdateControl
      if (ctrl === undefined) return undefined
      const hostUpdateTasks = ctrl.updateTasks
      return {
        ...(ctrl.inspectQuit !== undefined ? { inspectQuit: ctrl.inspectQuit } : {}),
        ...(hostUpdateTasks !== undefined
          ? {
              updateTasks: async (action: 'inspect' | 'lock' | 'unlock') => {
                if (action !== 'unlock' && bridgeContext?.getHostState().pid === undefined) {
                  throw new Error(isChineseLocale()
                    ? '本地服务未就绪，无法校验进行中的任务，已中止安装更新。'
                    : 'Local host process is not running; cannot verify active tasks before installing update.')
                }
                return await hostUpdateTasks(action)
              },
            }
          : {}),
      }
    },
    stopRuntimeForUpdate: async () => {
      const mainWin = getBridgeContext()?.getMainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.hide()
      }
      await stopHostAndRecord('update')
    },
    recoverRuntimeAfterUpdateFailure: async () => {
      const bridgeContext = getBridgeContext()
      if (typeof bridgeContext?.recoverHost === 'function') {
        try {
          await bridgeContext.recoverHost()
          return
        } catch (recoverErr) {
          console.error('[pro] in-place recoverHost after update failure failed; falling back to relaunch:', recoverErr)
        }
      }
      relaunchClient()
    },
    quitForUpdate: quitClient,
    chinese: isChineseLocale,
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    onStateChange: (state, presentation) => {
      const prevPhase = lastUpdaterPhase
      const prevVersion = lastUpdaterVersion
      lastUpdaterPhase = state.phase
      lastUpdaterVersion = state.info?.availableVersion
      getPendingUpdatePresentation()?.(presentation)
      const mainWin = getBridgeContext()?.getMainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        const payload = state.phase === 'downloading'
          && prevPhase === 'downloading'
          && state.info !== null
          && state.info.availableVersion === prevVersion
          ? { ...state, info: { ...state.info, notes: undefined } }
          : state
        mainWin.webContents.send(PRO_IPC.updateStatusChanged, payload)
      }
      const shellModals = getShellModals()
      const currentShellWin = shellModals?.getWindow()
      if (shellModals?.getRoute() === 'update' && currentShellWin && !currentShellWin.isDestroyed()) {
        if (state.phase === 'downloading' && prevPhase === 'downloading') {
          const percent = Math.max(0, Math.min(100, Math.round(state.progress?.percent ?? 0)))
          const label = isChineseLocale() ? `正在下载 ${String(percent)}%…` : `Downloading ${String(percent)}%…`
          const width = `${String(Math.max(4, percent))}%`
          void currentShellWin.webContents.executeJavaScript(
            `(() => { const fill = document.getElementById('progress-fill'); if (fill) fill.style.width = ${JSON.stringify(width)}; const btn = document.getElementById('install-btn'); if (btn) btn.textContent = ${JSON.stringify(label)}; })();`,
          ).catch(() => undefined)
        } else {
          shellModals.reload()
        }
      }
      if (state.phase === 'error' && prevPhase !== 'error') {
        diagnosticsRecorder.record({
          category: 'update',
          level: 'error',
          code: `update_${state.failure ?? 'error'}`,
          message: state.error ?? 'update failed',
        })
      }
      if (state.phase !== prevPhase || state.info?.availableVersion !== prevVersion) {
        syncTray()
      }
      if (state.mandatory === true && state.phase === 'downloaded' && prevPhase !== 'downloaded' && !isMandatoryUpdateEnforcing()) {
        void enforceMandatoryUpdateModal()
      }
    },
  })
}
