/**
 * Persistent IPC controller for DSMatrix internal shell modals (`onboarding`,
 * `error`, `enterprise`, `update`).
 *
 * All 8 `pro:shell-modal:*` channels are registered ONCE and routed by active
 * modal session + `event.sender.id`, eliminating dynamic `ipcMain.handle` /
 * `ipcMain.removeHandler` races across rapid open/replace/close transitions.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from 'electron'
import type { ClientSettings } from '../client-settings.ts'
import type { EnterpriseController } from '../enterprise/controller.ts'
import { PRO_IPC } from '../ipc-channels.ts'
import { isAllowedModalNavigationUrl, isAllowedModalSender } from '../ipc-validation.ts'
import { shellPreloadPath, writeAtomicFile } from '../resources.ts'
import type { ProUpdater } from '../updater/index.ts'
import {
  resolveShellModalWindowPolicy,
  type ShellConfirmButton,
} from './index.ts'

export type ShellModalRoute = 'onboarding' | 'error' | 'enterprise' | 'update'

export const SHELL_MODAL_CHANNELS = [
  PRO_IPC.shellOnboardingChoose,
  PRO_IPC.shellOnboardingJoin,
  PRO_IPC.shellErrorAction,
  PRO_IPC.shellEnterpriseConnect,
  PRO_IPC.shellEnterpriseCancel,
  PRO_IPC.shellEnterpriseSwitchPersonal,
  PRO_IPC.shellUpdateInstall,
  PRO_IPC.shellUpdateLater,
] as const

export interface ActiveShellErrorState {
  readonly message?: string | undefined
  readonly detail?: string | undefined
}

export interface ActiveShellEnterpriseState {
  readonly serverUrl?: string | undefined
  readonly orgName?: string | undefined
  readonly error?: string | undefined
  readonly reasonCode?: string | undefined
  readonly personalAllowed?: boolean | undefined
  readonly lockedServer?: boolean | undefined
}

export interface ShellModalControllerDeps {
  readonly clientHome: string
  readonly preloadImportMetaUrl: string
  readonly enterprise: EnterpriseController
  readonly updater: ProUpdater
  readonly isChineseLocale: () => boolean
  readonly resolveBrandName: () => string
  readonly hasBridgeContext: () => boolean
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly acquireBootKeepAlive: () => void
  readonly bringWindowToFront: (win: BrowserWindow) => void
  readonly setCreatingInternalWindow: (creating: boolean) => void
  readonly renderShellRouteHtml: (route: ShellModalRoute) => string | undefined
  readonly getActiveShellError: () => ActiveShellErrorState
  readonly getActiveShellEnterprise: () => ActiveShellEnterpriseState
  readonly setActiveShellEnterprise: (next: ActiveShellEnterpriseState) => void
  readonly patchSettings: (patch: Partial<ClientSettings>, removeKeys?: readonly (keyof ClientSettings)[]) => void
  readonly loadSettings: () => ClientSettings
  readonly applyProxyToAllSessions: (settings: ClientSettings) => Promise<string | undefined>
  readonly setResolvedSystemProxy: (proxy: string | undefined) => void
  readonly handleJoinOrganisation: (
    serverInput: string,
    options?: { readonly parentWindow?: BrowserWindow; readonly signal?: AbortSignal },
  ) => Promise<{ readonly saved: boolean; readonly cancelled?: boolean; readonly error?: string }>
  readonly disableThirdPartyPluginsSafely: () => void
  readonly openShellConfirmModal: (options: {
    readonly title: string
    readonly message: string
    readonly buttons: readonly ShellConfirmButton[]
    readonly defaultId: number
    readonly cancelId: number
    readonly parentWindow?: BrowserWindow
  }) => Promise<number>
  readonly exportEnterpriseDiagnostics: (options: { readonly privacyLevel: 'anonymous' | 'enterprise-it'; readonly includeProbes: boolean }) => Promise<unknown>
  readonly restoreWindowsAfterUpdateFailure: (modalWin?: BrowserWindow) => void
  readonly relaunchClient: () => void
  readonly quitClient: () => void
}

interface ActiveModalSession {
  readonly win: BrowserWindow
  readonly webContentsId: number
  readonly route: ShellModalRoute
  readonly allowedRouteUrl: string
  readonly tempHtmlPath: string
  readonly useCustomProtocol: boolean
  readonly settle: (value: string | null) => void
  readonly loadCurrentRoute: () => void
  connecting: boolean
  abortController?: AbortController | undefined
}

export interface ShellModalController {
  open(route: ShellModalRoute, options?: { readonly replace?: boolean }): Promise<string | null>
  getWindow(): BrowserWindow | undefined
  getRoute(): ShellModalRoute | undefined
  reload(): void
  closeCurrent(settleValue?: string | null): void
  dispose(): void
}

const SHELL_PAGE_FILE_RE = /^(?:onboarding|error|enterprise|update)-[0-9a-f]+\.html$/u

function cleanupStaleShellPages(shellPagesDir: string, keepPath?: string): void {
  if (!existsSync(shellPagesDir)) return
  let entries: string[]
  try {
    entries = readdirSync(shellPagesDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!SHELL_PAGE_FILE_RE.test(entry)) continue
    const fullPath = join(shellPagesDir, entry)
    if (keepPath !== undefined && fullPath === keepPath) continue
    try {
      rmSync(fullPath, { force: true })
    } catch (_cleanupErr) {
      // Best-effort cleanup of stale shell modal HTML file.
    }
  }
}

function lockedServerChangeError(
  current: ActiveShellEnterpriseState,
  trimmed: string,
  chinese: boolean,
): string | undefined {
  if (current.lockedServer !== true || trimmed === '' || trimmed === current.serverUrl) return undefined
  return chinese
    ? '当前企业服务地址已锁定，无法切换服务器'
    : 'The organisation server URL is locked and cannot be changed'
}

export function createShellModalController(deps: ShellModalControllerDeps): ShellModalController {
  let registered = false
  let disposed = false
  let cleanedStalePages = false
  let activeSession: ActiveModalSession | undefined
  let closingPreviousSession: ActiveModalSession | undefined
  let mountChain: Promise<void> = Promise.resolve()
  const shellPagesDir = join(deps.clientHome, '.shell-pages')

  const assertActiveModalSender = (event: IpcMainInvokeEvent, expectedRoute: ShellModalRoute): ActiveModalSession => {
    const session = activeSession
    if (
      session === undefined
      || session.route !== expectedRoute
      || session.win.isDestroyed()
      || event.sender.id !== session.webContentsId
      || !isAllowedModalSender({
        sender: event.sender,
        senderFrame: event.senderFrame,
        expectedWebContents: session.win.webContents,
        expectedMainFrame: session.win.webContents.mainFrame,
        allowedUrlPrefix: session.allowedRouteUrl,
      })
    ) {
      throw new Error('pro-shell: rejected IPC from unknown modal sender')
    }
    return session
  }

  const ensureChannelsRegistered = (): void => {
    if (registered) return
    registered = true

    ipcMain.handle(PRO_IPC.shellOnboardingChoose, (event: IpcMainInvokeEvent, choice: unknown) => {
      const session = assertActiveModalSender(event, 'onboarding')
      if (typeof choice === 'string') {
        session.settle(choice)
        if (!session.win.isDestroyed()) session.win.close()
        return true
      }
      return false
    })

    ipcMain.handle(PRO_IPC.shellOnboardingJoin, async (event: IpcMainInvokeEvent, serverInput: unknown) => {
      const session = assertActiveModalSender(event, 'onboarding')
      const trimmed = typeof serverInput === 'string' ? serverInput.trim() : ''
      const joined = await deps.handleJoinOrganisation(trimmed, { parentWindow: session.win })
      if (activeSession !== session || session.win.isDestroyed()) {
        return { saved: false, cancelled: true }
      }
      if (joined.saved) {
        deps.patchSettings({ onboardingCompleted: true })
        session.settle('enterprise')
        if (!session.win.isDestroyed()) session.win.close()
        return { saved: true }
      }
      return {
        saved: false,
        ...(joined.cancelled === true ? { cancelled: true } : {}),
        ...(joined.error !== undefined ? { error: joined.error } : {}),
      }
    })

    ipcMain.handle(PRO_IPC.shellErrorAction, async (event: IpcMainInvokeEvent, action: unknown) => {
      const session = assertActiveModalSender(event, 'error')
      if (action === 'reset-proxy') {
        deps.patchSettings({ networkProxyMode: 'system' }, ['networkProxyUrl'])
        const resolved = await deps.applyProxyToAllSessions(deps.loadSettings())
        deps.setResolvedSystemProxy(resolved)
        if (activeSession !== session || session.win.isDestroyed()) return false
        session.settle('reset-proxy')
        if (!session.win.isDestroyed()) session.win.close()
        deps.relaunchClient()
        return true
      }
      if (action === 'disable-plugins') {
        deps.disableThirdPartyPluginsSafely()
        session.settle('disable-plugins')
        if (!session.win.isDestroyed()) session.win.close()
        deps.relaunchClient()
        return true
      }
      if (action === 'quit') {
        session.settle('quit')
        if (!session.win.isDestroyed()) session.win.close()
        return true
      }
      if (action === 'diagnostics-or-switch') {
        const zh = deps.isChineseLocale()
        if (deps.enterprise.active() && deps.enterprise.personalOption()) {
          const answer = await deps.openShellConfirmModal({
            title: zh ? '故障恢复' : 'Recovery options',
            message: zh ? '选择恢复方式' : 'Choose recovery option',
            buttons: [
              { label: zh ? '取消' : 'Cancel', variant: 'secondary' },
              { label: zh ? '导出诊断包' : 'Export diagnostics', variant: 'secondary' },
              { label: zh ? '切换到个人模式' : 'Switch to personal mode', variant: 'primary' },
            ],
            defaultId: 1,
            cancelId: 0,
            parentWindow: session.win,
          })
          if (activeSession !== session || session.win.isDestroyed()) return false
          if (answer === 2) {
            await deps.enterprise.choosePersonal(true)
            if (activeSession !== session || session.win.isDestroyed()) return false
            session.settle('personal')
            if (!session.win.isDestroyed()) session.win.close()
            deps.relaunchClient()
            return true
          }
          if (answer !== 1) return false
        }
        await deps.exportEnterpriseDiagnostics({
          privacyLevel: deps.enterprise.active() ? 'enterprise-it' : 'anonymous',
          includeProbes: true,
        })
        return true
      }
      return false
    })

    ipcMain.handle(PRO_IPC.shellEnterpriseCancel, (event: IpcMainInvokeEvent) => {
      const session = assertActiveModalSender(event, 'enterprise')
      session.abortController?.abort()
      return { ok: true }
    })

    ipcMain.handle(PRO_IPC.shellEnterpriseConnect, async (event: IpcMainInvokeEvent, serverInput: unknown) => {
      const session = assertActiveModalSender(event, 'enterprise')
      if (session.connecting) {
        return { ok: false }
      }
      session.connecting = true
      const ac = new AbortController()
      session.abortController = ac
      try {
        const currentEnterprise = deps.getActiveShellEnterprise()
        const trimmed = typeof serverInput === 'string' ? serverInput.trim() : ''
        const lockedErr = lockedServerChangeError(currentEnterprise, trimmed, deps.isChineseLocale())
        if (lockedErr !== undefined) return { ok: false, error: lockedErr }
        if (deps.enterprise.active() && (trimmed === '' || trimmed === currentEnterprise.serverUrl)) {
          const retryOnly = currentEnterprise.reasonCode === 'clock_skew' || currentEnterprise.reasonCode === 'offline_expired'
          const nextReadiness = await deps.enterprise.prepare(true, ac.signal, retryOnly ? { retryOnly: true } : undefined)
          if (activeSession !== session || session.win.isDestroyed() || ac.signal.aborted) {
            return { ok: false, cancelled: true }
          }
          if (nextReadiness.kind === 'ready') {
            session.settle('enterprise')
            if (!session.win.isDestroyed()) session.win.close()
            if (deps.hasBridgeContext()) {
              deps.relaunchClient()
            }
            return { ok: true }
          }
          if (nextReadiness.kind === 'sign-in' && nextReadiness.reasonCode === 'cancelled') {
            return { ok: false, cancelled: true }
          }
          const errMsg = nextReadiness.kind === 'sign-in' || nextReadiness.kind === 'blocked'
            ? (nextReadiness.reason ?? (deps.isChineseLocale() ? '企业认证未完成' : 'Organisation sign-in did not finish'))
            : undefined
          const nextReasonCode = nextReadiness.kind === 'sign-in' ? nextReadiness.reasonCode : undefined
          deps.setActiveShellEnterprise({ ...currentEnterprise, error: errMsg, reasonCode: nextReasonCode })
          session.loadCurrentRoute()
          return { ok: false, error: errMsg }
        }
        if (!trimmed) {
          deps.setActiveShellEnterprise({
            ...currentEnterprise,
            error: deps.isChineseLocale() ? '请输入企业服务地址或加入链接' : 'Enter an organisation server URL or join link',
            reasonCode: undefined,
          })
          session.loadCurrentRoute()
          return { ok: false }
        }
        const joined = await deps.handleJoinOrganisation(trimmed, { parentWindow: session.win, signal: ac.signal })
        if (activeSession !== session || session.win.isDestroyed() || ac.signal.aborted) {
          return { ok: false, cancelled: true }
        }
        if (joined.saved) {
          deps.patchSettings({ onboardingCompleted: true })
          session.settle('enterprise')
          if (!session.win.isDestroyed()) session.win.close()
          if (deps.hasBridgeContext()) {
            deps.relaunchClient()
          }
          return { ok: true }
        }
        if (joined.cancelled === true) {
          return { ok: false, cancelled: true }
        }
        deps.setActiveShellEnterprise({ ...currentEnterprise, serverUrl: trimmed, error: joined.error, reasonCode: undefined })
        session.loadCurrentRoute()
        return { ok: false, error: joined.error }
      } finally {
        if (session.abortController === ac) session.abortController = undefined
        session.connecting = false
      }
    })

    ipcMain.handle(PRO_IPC.shellEnterpriseSwitchPersonal, async (event: IpcMainInvokeEvent) => {
      const session = assertActiveModalSender(event, 'enterprise')
      if (deps.enterprise.active()) {
        const ok = await deps.enterprise.choosePersonal(true)
        if (activeSession !== session || session.win.isDestroyed()) return false
        if (!ok) {
          deps.setActiveShellEnterprise({
            ...deps.getActiveShellEnterprise(),
            error: deps.isChineseLocale() ? '组织策略禁止切换到个人模式' : 'Your organisation policy does not allow switching to Personal Mode',
          })
          session.loadCurrentRoute()
          return false
        }
      }
      session.settle('personal')
      if (!session.win.isDestroyed()) session.win.close()
      return true
    })

    ipcMain.handle(PRO_IPC.shellUpdateInstall, async (event: IpcMainInvokeEvent) => {
      const session = assertActiveModalSender(event, 'update')
      try {
        const state = deps.updater.getState()
        if (state.phase === 'restartRequired') {
          const downloaded = deps.updater.getDownloadedFile()
          if (downloaded) shell.showItemInFolder(downloaded)
          return { ok: true }
        }
        if (state.mandatory === true) {
          await deps.updater.downloadAndInstall()
        } else if (state.phase === 'downloaded' || (state.phase === 'error' && state.failure === 'install')) {
          await deps.updater.installDownloaded()
        } else {
          await deps.updater.downloadInstaller()
          return { ok: true }
        }
        if (activeSession !== session || session.win.isDestroyed()) return { ok: true }
        const nextPhase = deps.updater.getState().phase
        if (nextPhase === 'restartRequired' || nextPhase === 'downloaded') {
          session.loadCurrentRoute()
          return { ok: true }
        }
        session.settle('install')
        if (!session.win.isDestroyed()) session.win.close()
        return { ok: true }
      } catch (error) {
        deps.restoreWindowsAfterUpdateFailure(session.win)
        if (activeSession === session && !session.win.isDestroyed()) session.loadCurrentRoute()
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })

    ipcMain.handle(PRO_IPC.shellUpdateLater, (event: IpcMainInvokeEvent) => {
      const session = assertActiveModalSender(event, 'update')
      const state = deps.updater.getState()
      if (state.phase === 'restartRequired') {
        session.settle('restartRequired')
        if (!session.win.isDestroyed()) session.win.close()
        if (state.manualInstallReason !== 'mac-permission' || state.mandatory === true) {
          deps.quitClient()
        }
        return true
      }
      if (state.mandatory === true) return false
      if (state.phase === 'downloading' || state.phase === 'downloaded') {
        session.settle('background')
        if (!session.win.isDestroyed()) session.win.close()
        return true
      }
      deps.updater.dismiss()
      session.settle('later')
      if (!session.win.isDestroyed()) session.win.close()
      return true
    })
  }

  const open = async (
    route: ShellModalRoute,
    options: { readonly replace?: boolean } = {},
  ): Promise<string | null> => {
    if (disposed) return null
    ensureChannelsRegistered()

    let releaseMount!: () => void
    const prevMount = mountChain
    mountChain = new Promise<void>((resolve) => { releaseMount = resolve })
    await prevMount

    let choicePromise: Promise<string | null>
    try {
      if (disposed) return null
      const mainWindow = deps.getMainWindow()
      const hasVisibleMainWindow = mainWindow !== undefined
        && !mainWindow.isDestroyed()
        && mainWindow.isVisible()
        && !mainWindow.isMinimized()
      if (activeSession && !activeSession.win.isDestroyed()) {
        if (options.replace === true) {
          const previous = activeSession
          activeSession = undefined
          closingPreviousSession = previous
          previous.settle('replaced')
          try {
            await new Promise<void>((resolveClosed) => {
              previous.win.once('closed', () => resolveClosed())
              previous.win.close()
            })
          } finally {
            if (closingPreviousSession === previous) closingPreviousSession = undefined
          }
          if (disposed) return null
        } else {
          deps.bringWindowToFront(activeSession.win)
          return 'busy'
        }
      }
      if (!hasVisibleMainWindow) {
        deps.acquireBootKeepAlive()
      }
      const useCustomProtocol = deps.hasBridgeContext()
      if (!useCustomProtocol) {
        mkdirSync(shellPagesDir, { recursive: true, mode: 0o700 })
        if (!cleanedStalePages) {
          cleanedStalePages = true
          cleanupStaleShellPages(shellPagesDir)
        }
      }
      const resolvedShellPagesDir = !useCustomProtocol && existsSync(shellPagesDir)
        ? realpathSync.native(shellPagesDir)
        : shellPagesDir
      const sessionId = randomBytes(6).toString('hex')
      const tempHtmlPath = join(resolvedShellPagesDir, `${route}-${sessionId}.html`)
      const allowedRouteUrl = useCustomProtocol
        ? `dsh-app://shell/pro/${route}`
        : pathToFileURL(tempHtmlPath).href
      const ignoreAbortedNavigation = (error: unknown): void => {
        const code = (error as { code?: unknown } | undefined)?.code
        if (code === 'ERR_ABORTED') return
        console.warn(`[pro] shell modal ${route} load failed:`, error)
      }
      const computeContentSize = (): { readonly width: number; readonly height: number } => {
        if (route === 'onboarding') return { width: 820, height: 560 }
        if (route === 'update') {
          const state = deps.updater.getState()
          const hasNotes = Boolean(state.info?.notes?.trim())
          if (hasNotes) {
            const extra = (state.mandatory ? 24 : 0) + (state.error ? 44 : 0)
            return { width: 520, height: 480 + extra }
          }
          const height = 220
            + (state.mandatory ? 36 : 0)
            + (state.error ? 56 : 0)
            + (state.phase === 'restartRequired' ? 52 : 0)
            + (state.phase === 'downloading' ? (state.mandatory === true ? 20 : 56) : 0)
          return { width: 520, height }
        }
        if (route === 'error') {
          const hasDetail = Boolean(deps.getActiveShellError().detail?.trim())
          return { width: 520, height: hasDetail ? 492 : 372 }
        }
        const hasEnterpriseError = Boolean(deps.getActiveShellEnterprise().error?.trim())
        return { width: 480, height: hasEnterpriseError ? 360 : 290 }
      }

      choicePromise = new Promise((resolveChoice) => {
        deps.setCreatingInternalWindow(true)
        let win: BrowserWindow
        try {
          const { width, height } = computeContentSize()
          const windowPolicy = resolveShellModalWindowPolicy({
            route,
            hasMainWindow: hasVisibleMainWindow,
            mandatoryUpdate: route === 'update' && deps.updater.getState().mandatory === true,
          })
          win = new BrowserWindow({
            width,
            height,
            useContentSize: true,
            resizable: false,
            minimizable: windowPolicy.minimizable,
            maximizable: windowPolicy.maximizable,
            skipTaskbar: false,
            show: false,
            autoHideMenuBar: true,
            title: deps.resolveBrandName(),
            backgroundColor: nativeTheme.shouldUseDarkColors ? '#151517' : '#ffffff',
            modal: windowPolicy.modal,
            ...(windowPolicy.attachParent && hasVisibleMainWindow ? { parent: mainWindow } : {}),
            webPreferences: {
              preload: shellPreloadPath(deps.preloadImportMetaUrl),
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              devTools: !app.isPackaged || !deps.enterprise.active(),
            },
          })
        } finally {
          deps.setCreatingInternalWindow(false)
        }

        const loadCurrentRoute = (): void => {
          if (win.isDestroyed()) return
          const nextSize = computeContentSize()
          win.setContentSize(nextSize.width, nextSize.height)
          if (!useCustomProtocol) {
            const html = deps.renderShellRouteHtml(route) ?? ''
            writeAtomicFile(tempHtmlPath, html)
          }
          void win.loadURL(allowedRouteUrl).catch(ignoreAbortedNavigation)
        }

        let settled = false
        const settle = (value: string | null): void => {
          if (settled) return
          settled = true
          resolveChoice(value)
        }

        const session: ActiveModalSession = {
          win,
          webContentsId: win.webContents.id,
          route,
          allowedRouteUrl,
          tempHtmlPath,
          useCustomProtocol,
          settle,
          loadCurrentRoute,
          connecting: false,
        }
        activeSession = session

        win.removeMenu()
        win.webContents.setWindowOpenHandler(({ url }) => {
          if (route === 'update') {
            let parsed: URL | undefined
            try { parsed = new URL(url) } catch (_malformedUrl) { /* Ignore malformed external links inside release notes. */ }
            if (parsed !== undefined && (parsed.protocol === 'https:' || parsed.protocol === 'http:')) {
              void shell.openExternal(parsed.toString()).catch(() => undefined)
            }
          }
          return { action: 'deny' }
        })
        win.webContents.on('will-navigate', (event, targetUrl) => {
          if (!isAllowedModalNavigationUrl(targetUrl, allowedRouteUrl)) event.preventDefault()
        })
        win.once('ready-to-show', () => {
          if (!win.isDestroyed()) deps.bringWindowToFront(win)
        })
        win.once('closed', () => {
          session.abortController?.abort()
          if (activeSession === session) {
            activeSession = undefined
          }
          if (!session.useCustomProtocol) {
            rmSync(tempHtmlPath, { force: true })
          }
          settle(null)
        })
        loadCurrentRoute()
      })
    } finally {
      releaseMount()
    }
    return choicePromise
  }

  return {
    open,
    getWindow: () => activeSession?.win,
    getRoute: () => activeSession?.route,
    reload: () => { activeSession?.loadCurrentRoute() },
    closeCurrent: (settleValue = null) => {
      const session = activeSession
      if (!session) return
      activeSession = undefined
      session.abortController?.abort()
      session.settle(settleValue)
      if (!session.win.isDestroyed()) session.win.close()
    },
    dispose: () => {
      disposed = true
      const sessionsToClose = [activeSession, closingPreviousSession].filter(
        (item): item is ActiveModalSession => item !== undefined,
      )
      activeSession = undefined
      closingPreviousSession = undefined
      for (const session of sessionsToClose) {
        session.abortController?.abort()
        session.settle(null)
        if (!session.win.isDestroyed()) session.win.close()
      }
      if (registered) {
        registered = false
        for (const ch of SHELL_MODAL_CHANNELS) ipcMain.removeHandler(ch)
      }
      cleanupStaleShellPages(shellPagesDir)
    },
  }
}
