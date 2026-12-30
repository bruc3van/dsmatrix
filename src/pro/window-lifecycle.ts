import { BrowserWindow, Menu, app, nativeTheme, webContents, type MenuItemConstructorOptions } from 'electron'
import {
  buildEnterprisePreBootMenuTemplate,
  createEnterpriseDevToolsGuard,
} from './application-menu.ts'
import type { ClientSettings } from './client-settings.ts'
import type { DiagnosticsRecorder } from './diagnostics/index.ts'
import type { EnterpriseController } from './enterprise/controller.ts'
import { PRO_IPC } from './ipc-channels.ts'
import { createBrandTitleGuard } from './ipc-handlers.ts'
import { resolveResourceDirs } from './resources.ts'
import { renderBootSplashHtml, type ShellConfirmButton } from './shell-pages/index.ts'
import type { ActiveShellEnterpriseState } from './shell-pages/modal-controller.ts'
import type { ProTrayAndDockController } from './tray-and-dock.ts'
import type { ProUpdater } from './updater/index.ts'

export interface WindowLifecycleState {
  brandedWindow: BrowserWindow | undefined
  splashWindow: BrowserWindow | undefined
  creatingInternalWindow: boolean
  initialWindowRaised: boolean
  mainWindowRaised: boolean
  bootKeepAliveActive: boolean
  bootKeepAliveReleaseTimer: ReturnType<typeof setTimeout> | undefined
  lastActivityNotedAt: number
  activeShellEnterprise: ActiveShellEnterpriseState
  drainingDeepLinks: boolean
  readonly pendingDeepLinks: string[]
}

export interface WindowLifecycleDeps {
  readonly desktopVersion: string
  readonly state: WindowLifecycleState
  readonly isChineseLocale: () => boolean
  readonly resolveBrandName: () => string
  readonly applyBrandTitle: (title: string, previousBrandName?: string) => { title: string; matched: boolean; brandName: string }
  readonly loadSettings: () => ClientSettings
  readonly enterprise: () => EnterpriseController
  readonly updater: () => ProUpdater
  readonly trayController: ProTrayAndDockController
  readonly diagnosticsRecorder: DiagnosticsRecorder
  readonly quitClient: () => void
  readonly hasBridgeContext: () => boolean
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly focusPrimaryWindow: () => void
  readonly restartHost: () => Promise<void>
  readonly getShellWindow: () => BrowserWindow | undefined
  readonly buildStatusSnapshot: () => Record<string, unknown>
  readonly openShellModal: (route: 'onboarding' | 'error' | 'enterprise' | 'update', options?: { readonly replace?: boolean }) => Promise<string | null>
  readonly openShellConfirmModal: (options: {
    readonly eyebrow?: string
    readonly title: string
    readonly message: string
    readonly detail?: string
    readonly badge?: string
    readonly tone?: 'default' | 'warning' | 'danger' | 'error'
    readonly buttons: readonly ShellConfirmButton[]
    readonly defaultId?: number
    readonly cancelId?: number
    readonly parentWindow?: BrowserWindow
  }) => Promise<number>
  readonly openUpdatePrompt: (manual?: boolean) => Promise<void>
  readonly exportEnterpriseDiagnostics: (rawOptions?: unknown) => Promise<unknown>
  readonly confirmAndSignOutOrganisation: (skipConfirm?: boolean) => Promise<{ ok: boolean; cancelled?: boolean; error?: string }>
  readonly handleJoinOrganisation: (serverInput: string) => Promise<{ saved: boolean; error?: string }>
}

export function createWindowLifecycle(deps: WindowLifecycleDeps) {
  const {
    desktopVersion,
    state: ext,
    isChineseLocale,
    resolveBrandName,
    applyBrandTitle,
    loadSettings,
    trayController,
    diagnosticsRecorder,
    quitClient,
    buildStatusSnapshot,
    openShellModal,
    openShellConfirmModal,
    openUpdatePrompt,
    exportEnterpriseDiagnostics,
    confirmAndSignOutOrganisation,
    handleJoinOrganisation,
  } = deps
  const settingsStore = { loadSettings }
  const ent = (): EnterpriseController => deps.enterprise()
  const getUpdater = (): ProUpdater => deps.updater()
  const initialRaiseAttached = new WeakSet<BrowserWindow>()
  const mainRaiseAttached = new WeakSet<BrowserWindow>()

  const restoreWindowsAfterUpdateFailure = (modalWin?: BrowserWindow): void => {
    const mainWin = deps.getMainWindow()
    if (mainWin && !mainWin.isDestroyed() && !mainWin.isVisible()) {
      if (modalWin && !modalWin.isDestroyed() && typeof mainWin.showInactive === 'function') {
        mainWin.showInactive()
      } else {
        mainWin.show()
      }
    }
    if (modalWin && !modalWin.isDestroyed()) {
      if (!modalWin.isVisible()) modalWin.show()
      modalWin.focus()
    }
  }

  const brandTitleGuard = createBrandTitleGuard({
    applyBrandTitle,
    isExcluded: win => win === ext.splashWindow || win === deps.getShellWindow(),
  })

  // Prevent Electron's default window-all-closed -> app.quit() from firing when closing
  // pre-boot modals (onboarding / enterprise login / boot splash) before main.ts mounts mainWindow.
  const keepAliveDuringBoot = (): void => {}

  const acquireBootKeepAlive = (): void => {
    if (ext.bootKeepAliveReleaseTimer !== undefined) {
      clearTimeout(ext.bootKeepAliveReleaseTimer)
      ext.bootKeepAliveReleaseTimer = undefined
    }
    if (ext.bootKeepAliveActive || ext.initialWindowRaised) return
    ext.bootKeepAliveActive = true
    app.on('window-all-closed', keepAliveDuringBoot)
  }

  const releaseBootKeepAlive = (immediate = false): void => {
    if (!ext.bootKeepAliveActive && ext.bootKeepAliveReleaseTimer === undefined) return
    ext.bootKeepAliveActive = false
    if (ext.bootKeepAliveReleaseTimer !== undefined) {
      clearTimeout(ext.bootKeepAliveReleaseTimer)
      ext.bootKeepAliveReleaseTimer = undefined
    }
    if (immediate) {
      app.off('window-all-closed', keepAliveDuringBoot)
      return
    }
    ext.bootKeepAliveReleaseTimer = setTimeout(() => {
      ext.bootKeepAliveReleaseTimer = undefined
      if (!ext.bootKeepAliveActive) app.off('window-all-closed', keepAliveDuringBoot)
    }, 100)
  }

  const closeBootSplash = (): void => {
    const win = ext.splashWindow
    ext.splashWindow = undefined
    if (win && !win.isDestroyed()) {
      win.close()
    }
  }

  const showBootSplash = (statusText?: string): void => {
    if (ext.mainWindowRaised) return
    if (ext.splashWindow && !ext.splashWindow.isDestroyed()) {
      if (statusText !== undefined) {
        const html = renderBootSplashHtml({
          chinese: isChineseLocale(),
          dark: nativeTheme.shouldUseDarkColors,
          brandName: resolveBrandName(),
          version: desktopVersion,
          statusText,
        })
        void ext.splashWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      }
      return
    }
    acquireBootKeepAlive()
    const html = renderBootSplashHtml({
      chinese: isChineseLocale(),
      dark: nativeTheme.shouldUseDarkColors,
      brandName: resolveBrandName(),
      version: desktopVersion,
      ...(statusText !== undefined ? { statusText } : {}),
    })
    ext.creatingInternalWindow = true
    let win: BrowserWindow
    try {
      win = new BrowserWindow({
        width: 400,
        height: 230,
        resizable: false,
        minimizable: false,
        maximizable: false,
        frame: false,
        center: true,
        show: false,
        skipTaskbar: false,
        autoHideMenuBar: true,
        title: resolveBrandName(),
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#151517' : '#ffffff',
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          devTools: !app.isPackaged || !ent().active(),
          // Non-persistent in-memory partition avoids touching session.defaultSession before Keychain auth.
          partition: 'dsmatrix-boot-splash',
        },
      })
      ext.splashWindow = win
    } finally {
      ext.creatingInternalWindow = false
    }
    win.removeMenu()
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => { event.preventDefault() })
    win.once('closed', () => {
      if (ext.splashWindow === win) ext.splashWindow = undefined
    })
    win.once('ready-to-show', () => {
      if (!ext.mainWindowRaised && !win.isDestroyed()) {
        bringWindowToFront(win)
      }
    })
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  }

  const bringWindowToFront = (win: BrowserWindow): void => {
    if (win.isDestroyed()) return
    if (!win.isVisible()) win.show()
    if (win.isMinimized()) win.restore()
    if (process.platform === 'win32') {
      // Keep always-on-top briefly so DWM commits Z-order promotion before releasing topmost.
      win.setAlwaysOnTop(true)
      win.moveTop()
      win.focus()
      setTimeout(() => {
        if (!win.isDestroyed()) win.setAlwaysOnTop(false)
      }, 150)
      return
    }
    if (process.platform === 'darwin') {
      app.focus({ steal: true })
    }
    win.moveTop()
    win.focus()
  }

  const attachBrandTitleGuard = (win: BrowserWindow): void => {
    brandTitleGuard.attach(win)
  }

  let devToolsGuard: ReturnType<typeof createEnterpriseDevToolsGuard> | undefined
  let appListenersAttached = false

  const applyEnterprisePreBootMenu = (): void => {
    if (!ent().active()) return
    const template = buildEnterprisePreBootMenuTemplate({
      platform: process.platform,
      appName: resolveBrandName(),
      chinese: isChineseLocale(),
    })
    Menu.setApplicationMenu(
      template === null ? null : Menu.buildFromTemplate(template as MenuItemConstructorOptions[]),
    )
  }

  const syncEnterprisePreBootControls = (): void => {
    applyEnterprisePreBootMenu()
    devToolsGuard?.enforceExisting()
  }

  const onBrowserWindowCreated = (_event: Electron.Event, win: BrowserWindow): void => {
    if (ext.creatingInternalWindow) return
    attachInitialWindowRaise(win)
    attachBrandTitleGuard(win)
  }

  const attachInitialWindowRaise = (win: BrowserWindow): void => {
    if (ext.initialWindowRaised || win.isDestroyed() || win === ext.splashWindow || win === deps.getShellWindow()) return
    const finishBoot = (): void => {
      closeBootSplash()
      releaseBootKeepAlive()
    }
    const raiseOnce = (): void => {
      if (ext.initialWindowRaised || win.isDestroyed() || win === ext.splashWindow || win === deps.getShellWindow()) return
      ext.initialWindowRaised = true
      finishBoot()
      bringWindowToFront(win)
    }
    if (win.isVisible()) {
      raiseOnce()
      return
    }
    if (initialRaiseAttached.has(win)) return
    initialRaiseAttached.add(win)
    win.once('show', raiseOnce)
    win.webContents.once('did-finish-load', finishBoot)
    win.once('closed', finishBoot)
  }

  const attachAppListeners = (): void => {
    if (appListenersAttached) return
    appListenersAttached = true
    devToolsGuard = createEnterpriseDevToolsGuard({
      app,
      getAllWebContents: () => webContents.getAllWebContents(),
      isPackaged: () => app.isPackaged,
      isEnterpriseActive: () => ent().active(),
    })
    app.on('browser-window-created', onBrowserWindowCreated)
  }

  const disposeAppListeners = (): void => {
    if (appListenersAttached) {
      app.off('browser-window-created', onBrowserWindowCreated)
      appListenersAttached = false
    }
    devToolsGuard?.dispose()
    devToolsGuard = undefined
  }

  const onMainWindowUserActivity = (): void => {
    const now = Date.now()
    if (now - ext.lastActivityNotedAt < 10_000) return
    ext.lastActivityNotedAt = now
    ent().noteUserActivity()
  }

  const MAX_RENDERER_ERRORS_PER_SEC = 20
  const rendererErrorTimestamps: number[] = []
  let rendererErrorSuppressed = 0

  const flushRendererErrorSuppressed = (): void => {
    if (rendererErrorSuppressed <= 0) return
    const count = rendererErrorSuppressed
    rendererErrorSuppressed = 0
    diagnosticsRecorder.record({
      category: 'error',
      level: 'warn',
      code: 'renderer_console_error_suppressed',
      message: `suppressed ${String(count)} error console messages in sliding 1s window`,
    })
  }

  const onMainRenderProcessGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails): void => {
    flushRendererErrorSuppressed()
    diagnosticsRecorder.record({
      category: 'error',
      level: 'error',
      code: 'render_process_gone',
      message: `reason=${details.reason} exitCode=${String(details.exitCode)}`,
    })
    diagnosticsRecorder.flushSync()
  }

  const onMainConsoleMessage = (details: Electron.Event<Electron.WebContentsConsoleMessageEventParams>, legacyLevel?: unknown, legacyMessage?: unknown): void => {
    const rawLevel: unknown = 'level' in details ? details.level : undefined
    const rawMessage: unknown = 'message' in details ? details.message : undefined
    const level = typeof rawLevel === 'string' || typeof rawLevel === 'number' ? rawLevel : legacyLevel
    const message = typeof rawMessage === 'string' ? rawMessage : typeof legacyMessage === 'string' ? legacyMessage : ''
    if (level !== 3 && level !== 'error') return
    const now = Date.now()
    while (rendererErrorTimestamps.length > 0 && now - (rendererErrorTimestamps[0] ?? 0) >= 1_000) {
      rendererErrorTimestamps.shift()
    }
    if (rendererErrorTimestamps.length >= MAX_RENDERER_ERRORS_PER_SEC) {
      rendererErrorSuppressed += 1
      return
    }
    flushRendererErrorSuppressed()
    rendererErrorTimestamps.push(now)
    diagnosticsRecorder.record({
      category: 'error',
      level: 'error',
      code: 'renderer_console_error',
      message,
    })
  }

  const syncWindowBranding = (): void => {
    brandTitleGuard.refreshAll()
    const win = deps.getMainWindow()
    if (!win || win.isDestroyed()) return
    attachInitialWindowRaise(win)
    attachBrandTitleGuard(win)
    if (!ext.mainWindowRaised) {
      const raiseMain = (): void => {
        if (ext.mainWindowRaised || win.isDestroyed()) return
        ext.mainWindowRaised = true
        diagnosticsRecorder.markMilestone('main_window_shown')
        closeBootSplash()
        releaseBootKeepAlive()
        bringWindowToFront(win)
      }
      if (win.isVisible()) raiseMain()
      else if (!mainRaiseAttached.has(win)) {
        mainRaiseAttached.add(win)
        win.once('show', raiseMain)
      }
    }
    trayController.watchTaskbarTheme(win)
    if (ext.brandedWindow !== win) {
      ext.brandedWindow?.off('focus', onMainWindowUserActivity)
      if (ext.brandedWindow && !ext.brandedWindow.isDestroyed()) {
        ext.brandedWindow.webContents.off('before-input-event', onMainWindowUserActivity)
        ext.brandedWindow.webContents.off('render-process-gone', onMainRenderProcessGone)
        ext.brandedWindow.webContents.off('console-message', onMainConsoleMessage)
      }
      ext.brandedWindow = win
      win.on('focus', onMainWindowUserActivity)
      win.webContents.on('before-input-event', onMainWindowUserActivity)
      win.webContents.on('render-process-gone', onMainRenderProcessGone)
      win.webContents.on('console-message', onMainConsoleMessage)
    }
  }

  const broadcastStatus = (): void => {
    const status = buildStatusSnapshot()
    const mainWin = deps.getMainWindow()
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send(PRO_IPC.connectionStatusChanged, status)
    }
    syncWindowBranding()
    syncTray()
  }

  const focusAndRaisePrimaryWindow = (focusFn?: () => void): void => {
    if (focusFn !== undefined) focusFn()
    else deps.focusPrimaryWindow()
    const main = deps.getMainWindow()
    const target = (main && !main.isDestroyed() && (ext.mainWindowRaised || main.isVisible()))
      ? main
      : (ext.splashWindow && !ext.splashWindow.isDestroyed())
        ? ext.splashWindow
        : BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed() && candidate.isVisible())
    if (target && !target.isDestroyed()) {
      bringWindowToFront(target)
    }
  }

  const sendNavigate = (tab: string): void => {
    focusAndRaisePrimaryWindow()
    const win = deps.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send(PRO_IPC.workbenchNavigate, { target: 'workbench', tab })
    }
  }


  const relaunchClient = (): void => {
    if (deps.hasBridgeContext()) {
      void deps.restartHost().catch((error: unknown) => {
        console.error('[pro] restartHost failed:', error)
        app.relaunch()
        quitClient()
      })
      return
    }
    app.relaunch()
    quitClient()
  }

  const syncTray = (): void => {
    if (!deps.hasBridgeContext()) return
    const settings = settingsStore.loadSettings()
    const { iconsDir } = resolveResourceDirs()
    const updateState = getUpdater().getState()
    const updateInfo = updateState.info
    const entStatus = ent().status()
    const personalOpt = ent().personalOption()
    const switchMode = ent().active() && personalOpt
      ? {
        zh: '切换到个人模式',
        en: 'Switch to Personal Mode',
        click: () => {
          void ent().choosePersonal(true).then(() => { relaunchClient() })
        },
      }
      : !ent().active() && entStatus.available
        ? {
          zh: `切回 ${entStatus.available}`,
          en: `Return to ${entStatus.available}`,
          click: () => {
            void ent().choosePersonal(false).then(() => { relaunchClient() })
          },
        }
        : undefined
    const signOut = entStatus.mode === 'server'
      ? {
        leaves: entStatus.joined === true,
        click: () => {
          void confirmAndSignOutOrganisation()
        },
      }
      : undefined
    trayController.sync({
      chinese: isChineseLocale(),
      enabled: settings.trayIconEnabled !== false,
      updateAvailableVersion: updateInfo?.availableVersion,
      updatePhase: updateState.phase,
      iconsDir,
      actions: {
        showWindow: () => { focusAndRaisePrimaryWindow() },
        openSettings: () => { sendNavigate(ent().active() ? 'client' : 'connection') },
        checkUpdates: () => { void openUpdatePrompt(true) },
        exportDiagnostics: () => { void exportEnterpriseDiagnostics({ privacyLevel: ent().active() ? 'enterprise-it' : 'anonymous', includeProbes: true }) },
        ...(switchMode !== undefined ? { switchMode } : {}),
        ...(signOut !== undefined ? { signOut } : {}),
        restart: () => { relaunchClient() },
        quit: () => { quitClient() },
      },
    })
  }


  const drainPendingDeepLinks = async (): Promise<void> => {
    if (ext.drainingDeepLinks || !deps.hasBridgeContext()) return
    ext.drainingDeepLinks = true
    try {
      while (ext.pendingDeepLinks.length > 0) {
        const nextUrl = ext.pendingDeepLinks.shift()
        if (!nextUrl) continue
        if (nextUrl.startsWith('dsmatrix://onboarding-enterprise')) {
          ext.activeShellEnterprise = {}
          await openShellModal('enterprise')
          continue
        }
        if (nextUrl.startsWith('dsmatrix://')) {
          const result = await handleJoinOrganisation(nextUrl)
          if (result.saved) {
            relaunchClient()
            return
          }
          if (result.error) {
            const zh = isChineseLocale()
            await openShellConfirmModal({
              tone: 'error',
              title: zh ? '加入企业组织失败' : 'Failed to join organisation',
              message: zh ? '加入企业组织失败' : 'Failed to join organisation',
              detail: result.error,
              buttons: [{ label: zh ? '知道了' : 'OK', variant: 'primary' }],
              defaultId: 0,
              cancelId: 0,
            })
          }
        }
      }
    } finally {
      ext.drainingDeepLinks = false
    }
  }

  return {
    brandTitleGuard,
    attachAppListeners,
    disposeAppListeners,
    keepAliveDuringBoot,
    onMainWindowUserActivity,
    onMainRenderProcessGone,
    onMainConsoleMessage,
    restoreWindowsAfterUpdateFailure,
    acquireBootKeepAlive,
    releaseBootKeepAlive,
    closeBootSplash,
    showBootSplash,
    bringWindowToFront,
    applyEnterprisePreBootMenu,
    syncEnterprisePreBootControls,
    attachInitialWindowRaise,
    flushRendererErrorSuppressed,
    syncWindowBranding,
    broadcastStatus,
    focusAndRaisePrimaryWindow,
    sendNavigate,
    relaunchClient,
    syncTray,
    drainPendingDeepLinks,
  }
}
