import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow, app, nativeTheme, shell } from 'electron'
import { cleanupPendingKnowledgeWipe, DESKTOP_PROFILE, profileDir as resolveProfileDir } from '@dsmatrix/runtime-reconciler'
import { currentRuntimePlatformKey, installEnterpriseCustomRuntime, lookupAgentRuntimePackage, type AgentRuntimeState } from './agent-runtime/index.ts'
import { shouldShowOnboarding, type ClientSettings } from './client-settings.ts'
import type { DiagnosticsRecorder } from './diagnostics/index.ts'
import type { EnterpriseController, Readiness } from './enterprise/controller.ts'
import type { ActiveEnterpriseCa } from './enterprise/tls-ca.ts'
import { hasPendingLegacyImport, clearPendingLegacyImport, runPendingLegacyImport, type LegacyImportScope } from './migration/legacy-import.ts'
import { ensureLoopbackNoProxyEnv } from './network/index.ts'
import { PRO_WELCOME_BRAND_SVG, writeAtomicFile } from './resources.ts'
import { CredentialEncryptionError, MacKeychainAccessError } from './security/secret-codec.ts'
import {
  extractShellPageCsp,
  renderConfirmDialogHtml,
  renderEnterpriseLoginHtml,
  renderErrorHtml,
  renderOnboardingHtml,
  renderUpdateDialogHtml,
  type ShellConfirmButton,
} from './shell-pages/index.ts'
import type { ActiveShellEnterpriseState } from './shell-pages/modal-controller.ts'
import type { ProBeforeBootOptions, ProBeforeBootResult } from './types.ts'
import { clearPendingInstall, evaluatePendingInstall, type ProUpdater } from './updater/index.ts'

export interface ShellDialogsState {
  activeShellError: { title?: string; message: string; detail?: string }
  activeShellEnterprise: ActiveShellEnterpriseState
  activeDshHome: string | undefined
  activeBundledDshVersion: string
  activePrimaryRuntimeDir: string
  lastEnterpriseRuntimeSig: string
  resolvedSystemProxy: string | undefined
  activeEnterpriseCa: ActiveEnterpriseCa | undefined
  creatingInternalWindow: boolean
  mandatoryUpdateEnforcing: boolean
  enterpriseRetiring: boolean
  signingOut: boolean
  signOutPrompting: boolean
  fatalErrorShowing: boolean
}

export interface ShellDialogsDeps {
  readonly clientHome: string
  readonly userHome: string
  readonly desktopVersion: string
  readonly state: ShellDialogsState
  readonly isChineseLocale: () => boolean
  readonly resolveBrandName: () => string
  readonly loadSettings: () => ClientSettings
  readonly patchSettings: (patch: Partial<ClientSettings>, removeKeys?: readonly (keyof ClientSettings)[]) => void
  readonly hasSettingsFile: () => boolean
  readonly enterprise: () => EnterpriseController
  readonly updater: ProUpdater
  readonly diagnosticsRecorder: DiagnosticsRecorder
  readonly electronOmitCredsFetch: typeof fetch
  readonly secretCodec: () => Promise<unknown>
  readonly showNativePermissionBox: (box: Electron.MessageBoxOptions, parent?: BrowserWindow) => Promise<Electron.MessageBoxReturnValue>
  readonly applyProxyToAllSessions: (settings: ClientSettings) => Promise<string | undefined>
  readonly applyEnterpriseTlsToAllSessions: () => void
  readonly computeEffectiveDshHome: () => string
  readonly legacyScope: () => LegacyImportScope
  readonly matchesLegacyTarget: (scope: LegacyImportScope, runtimeHome: string) => boolean
  readonly refreshActiveAgentRuntime: (settings: ClientSettings, bundledPrimaryRuntime?: string) => AgentRuntimeState | undefined
  readonly enterpriseRuntimeSignature: () => string
  readonly syncEnterprisePreBootControls: () => void
  readonly showBootSplash: (statusText?: string) => void
  readonly closeBootSplash: () => void
  readonly releaseBootKeepAlive: (immediate?: boolean) => void
  readonly bringWindowToFront: (win: BrowserWindow) => void
  readonly restoreWindowsAfterUpdateFailure: (modalWin?: BrowserWindow) => void
  readonly relaunchClient: () => void
  readonly quitClient: () => void
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly getShellWindow: () => BrowserWindow | undefined
  readonly openShellModal: (route: 'onboarding' | 'error' | 'enterprise' | 'update', options?: { readonly replace?: boolean }) => Promise<string | null>
  readonly stopHostAndRecord: (reason: string) => Promise<void>
  readonly acquireBootKeepAlive: () => void
  readonly syncPolicySnapshot: () => string
  readonly syncTray: () => void
  readonly broadcastStatus: () => void
  readonly unregisterEmergencyStopShortcut: () => void
  readonly stopDeviceRunPoller: () => Promise<void>
}

export function createShellDialogs(deps: ShellDialogsDeps) {
  const {
    clientHome,
    userHome,
    desktopVersion,
    state: ext,
    isChineseLocale,
    resolveBrandName,
    loadSettings,
    patchSettings,
    hasSettingsFile,
    updater,
    diagnosticsRecorder,
    electronOmitCredsFetch,
    secretCodec,
    showNativePermissionBox,
    applyProxyToAllSessions,
    applyEnterpriseTlsToAllSessions,
    computeEffectiveDshHome,
    legacyScope,
    matchesLegacyTarget,
    refreshActiveAgentRuntime,
    enterpriseRuntimeSignature,
    syncEnterprisePreBootControls,
    showBootSplash,
    closeBootSplash,
    releaseBootKeepAlive,
    bringWindowToFront,
    relaunchClient,
    quitClient,
    openShellModal,
    stopHostAndRecord,
    acquireBootKeepAlive,
    syncPolicySnapshot,
    syncTray,
    broadcastStatus,
    unregisterEmergencyStopShortcut,
    stopDeviceRunPoller,
  } = deps
  const settingsStore = { loadSettings, patchSettings, hasSettingsFile }
  const ent = (): EnterpriseController => deps.enterprise()

  const renderShellRouteHtml = (route: string): string | undefined => {
    const dark = nativeTheme.shouldUseDarkColors
    const chinese = isChineseLocale()
    if (route === 'onboarding') return renderOnboardingHtml({ chinese, dark })
    if (route === 'error') {
      return renderErrorHtml({
        chinese,
        dark,
        title: ext.activeShellError.title,
        message: ext.activeShellError.message || (chinese ? '运行环境初始化失败' : 'Failed to initialize runtime'),
        detail: ext.activeShellError.detail,
      })
    }
    if (route === 'enterprise') {
      return renderEnterpriseLoginHtml({
        chinese,
        dark,
        serverUrl: ext.activeShellEnterprise.serverUrl,
        orgName: ext.activeShellEnterprise.orgName,
        reasonCode: ext.activeShellEnterprise.reasonCode,
        error: ext.activeShellEnterprise.error,
        personalAllowed: ext.activeShellEnterprise.personalAllowed,
        lockedServer: ext.activeShellEnterprise.lockedServer,
      })
    }
    if (route === 'update') {
      const state = updater.getState()
      return renderUpdateDialogHtml({
        chinese,
        dark,
        currentVersion: state.currentVersion,
        availableVersion: state.info?.availableVersion ?? desktopVersion,
        notes: state.info?.notes,
        mandatory: state.mandatory,
        percent: state.progress?.percent,
        phase: state.phase,
        failure: state.failure,
        manualInstallReason: state.manualInstallReason,
        error: state.error ?? undefined,
      })
    }
    return undefined
  }

  const disableThirdPartyPluginsSafely = (): void => {
    const dshHome = ext.activeDshHome ?? computeEffectiveDshHome()
    const patchPath = join(resolveProfileDir(dshHome, DESKTOP_PROFILE), 'cordis.patch.yml')
    if (existsSync(patchPath)) {
      const backupPath = `${patchPath}.backup-${String(Date.now())}`
      renameSync(patchPath, backupPath)
      writeAtomicFile(patchPath, '[]\n')
    }
    if (ent().active()) {
      ent().reapplyLocalFiles()
    }
  }

  const openShellConfirmModal = async (options: {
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
  }): Promise<number> => {
    const cancelId = options.cancelId ?? Math.max(0, options.buttons.length - 1)
    const mainWin = deps.getMainWindow()
    const activeShellWin = deps.getShellWindow()
    const candidateParent = options.parentWindow
      ?? (activeShellWin && !activeShellWin.isDestroyed() ? activeShellWin : undefined)
      ?? (mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized() ? mainWin : undefined)
    if (candidateParent === undefined) {
      acquireBootKeepAlive()
    }
    const html = renderConfirmDialogHtml({
      chinese: isChineseLocale(),
      dark: nativeTheme.shouldUseDarkColors,
      eyebrow: options.eyebrow,
      title: options.title,
      message: options.message,
      detail: options.detail,
      badge: options.badge,
      tone: options.tone,
      buttons: options.buttons,
      defaultId: options.defaultId,
    })
    const dialogWidth = options.badge || options.buttons.length >= 3 || (options.detail?.length ?? 0) > 72
      ? 440
      : 380
    const initialHeight = options.detail ? 196 : 156
    return await new Promise<number>((resolveResponse) => {
      ext.creatingInternalWindow = true
      let prompt: BrowserWindow
      try {
        prompt = new BrowserWindow({
          width: dialogWidth,
          height: initialHeight,
          useContentSize: true,
          resizable: false,
          minimizable: false,
          maximizable: false,
          show: false,
          autoHideMenuBar: true,
          title: options.title,
          backgroundColor: nativeTheme.shouldUseDarkColors ? '#151517' : '#ffffff',
          modal: candidateParent !== undefined,
          ...(candidateParent !== undefined ? { parent: candidateParent } : {}),
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged || !ent().active(),
          },
        })
      } finally {
        ext.creatingInternalWindow = false
      }
      prompt.removeMenu()
      let settled = false
      let response = cancelId
      const settle = (value: number): void => {
        if (settled) return
        settled = true
        resolveResponse(value)
      }
      const handleActionUrl = (url: string): boolean => {
        const match = /^dsmatrix-confirm:(\d+)$/.exec(url)
        if (!match) return false
        const index = Number(match[1])
        if (Number.isInteger(index) && index >= 0 && index < options.buttons.length) {
          response = index
          if (!prompt.isDestroyed()) prompt.close()
          return true
        }
        return false
      }
      prompt.webContents.setWindowOpenHandler(({ url }) => {
        handleActionUrl(url)
        return { action: 'deny' }
      })
      prompt.webContents.on('will-navigate', (event, url) => {
        event.preventDefault()
        handleActionUrl(url)
      })
      prompt.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return
        if (input.key === 'Escape') {
          event.preventDefault()
          if (!prompt.isDestroyed()) prompt.close()
          return
        }
        if (input.key === ' ') {
          event.preventDefault()
          void prompt.webContents.executeJavaScript(
            '(() => { const a = document.activeElement; if (a && a.matches("a[role=button]")) a.click(); })()',
          ).catch(() => undefined)
          return
        }
        if (input.key === 'ArrowLeft' || input.key === 'ArrowRight') {
          event.preventDefault()
          const delta = input.key === 'ArrowRight' ? 1 : -1
          void prompt.webContents.executeJavaScript(
            `(() => { document.body.classList.add("kbd"); const btns = Array.from(document.querySelectorAll("footer a[role=button]")); if (!btns.length) return; const idx = btns.indexOf(document.activeElement); const next = idx < 0 ? 0 : (idx + (${String(delta)}) + btns.length) % btns.length; btns[next].focus(); })()`,
          ).catch(() => undefined)
          return
        }
        if (input.key === 'Tab') {
          void prompt.webContents.executeJavaScript('document.body.classList.add("kbd")').catch(() => undefined)
        }
      })
      prompt.once('closed', () => {
        settle(response)
      })
      void prompt.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
        .then(async () => {
          if (prompt.isDestroyed()) return
          const measured = await prompt.webContents.executeJavaScript(
            '(() => { const c = document.querySelector(".content"); const inner = document.querySelector(".content-inner"); const f = document.querySelector("footer"); if (!c || !inner || !f) return 0; const pt = parseFloat(getComputedStyle(c).paddingTop) || 0; return Math.ceil(pt + inner.getBoundingClientRect().height + f.getBoundingClientRect().height); })()',
          ).catch(() => 0)
          if (!prompt.isDestroyed() && typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
            const fittedHeight = Math.min(520, Math.max(140, measured))
            if (fittedHeight !== initialHeight) {
              prompt.setResizable(true)
              prompt.setContentSize(dialogWidth, fittedHeight)
              prompt.setResizable(false)
              if (candidateParent === undefined) prompt.center()
            }
          }
          if (prompt.isDestroyed()) return
          await prompt.webContents.executeJavaScript('document.getElementById("default-action")?.focus()').catch(() => undefined)
          if (!prompt.isDestroyed()) bringWindowToFront(prompt)
        })
        .catch(() => {
          if (!prompt.isDestroyed()) prompt.close()
        })
    })
  }

  const enforceMandatoryUpdateModal = async (): Promise<void> => {
    if (ext.mandatoryUpdateEnforcing) return
    const state = updater.getState()
    if (state.mandatory !== true) return
    if (state.phase !== 'available' && state.phase !== 'downloading' && state.phase !== 'downloaded') return
    ext.mandatoryUpdateEnforcing = true
    try {
      const choice = await openShellModal('update', { replace: true })
      const after = updater.getState()
      if (
        choice !== 'replaced'
        && !ext.fatalErrorShowing
        && (
          after.phase === 'restartRequired'
          || (
            choice !== 'install'
            && choice !== 'busy'
            && after.mandatory === true
            && after.phase !== 'installing'
          )
        )
      ) {
        await stopHostAndRecord('mandatory_update').catch(() => undefined)
        quitClient()
      }
    } finally {
      ext.mandatoryUpdateEnforcing = false
    }
  }

  const checkAndEnforceMandatoryUpdate = async (): Promise<void> => {
    const state = await updater.checkForUpdates(false)
    if (state.mandatory === true && (state.phase === 'available' || state.phase === 'downloading' || state.phase === 'downloaded')) {
      await enforceMandatoryUpdateModal()
    }
  }

  const promptEnterpriseBlockedRecovery = async (
    readiness: Extract<Readiness, { kind: 'blocked' }>,
  ): Promise<'reset-sign-in' | 'personal' | 'quit'> => {
    const zh = isChineseLocale()
    const canPersonal = readiness.personalAllowed === true
    const canResetDeviceKey = readiness.recoverableDeviceKey === true
    const actions: Array<'quit' | 'personal' | 'reset-sign-in'> = ['quit']
    const buttons: ShellConfirmButton[] = [{ label: zh ? '退出应用' : 'Quit', variant: 'secondary' }]
    if (canPersonal) {
      actions.push('personal')
      buttons.push({ label: zh ? '切换到个人模式' : 'Switch to personal mode', variant: canResetDeviceKey ? 'secondary' : 'primary' })
    }
    if (canResetDeviceKey) {
      actions.push('reset-sign-in')
      buttons.push({ label: zh ? '重置设备凭据并重新登录' : 'Reset device credentials and sign in', variant: 'primary' })
    } else if (!canPersonal) {
      buttons[0] = { label: zh ? '退出应用' : 'Quit', variant: 'primary' }
    }
    const answer = await openShellConfirmModal({
      tone: 'error',
      title: readiness.title,
      message: readiness.title,
      detail: readiness.reason,
      buttons,
      defaultId: buttons.length - 1,
      cancelId: 0,
    })
    return actions[answer] ?? 'quit'
  }

  const handleEnterpriseRetired = async (readiness: Readiness): Promise<void> => {
    syncPolicySnapshot()
    syncTray()
    broadcastStatus()
    if (ext.signingOut || readiness.kind === 'ready' || ext.enterpriseRetiring) return
    ext.enterpriseRetiring = true
    try {
      unregisterEmergencyStopShortcut()
      await stopDeviceRunPoller()
      await stopHostAndRecord('retired').catch(() => undefined)
      if (ext.signingOut) return
      let currentReadiness: Readiness = readiness
      if (currentReadiness.kind === 'blocked') {
        const decision = await promptEnterpriseBlockedRecovery(currentReadiness)
        if (decision === 'personal') {
          settingsStore.patchSettings({}, ['enterpriseAgentPythonSource'])
          await ent().choosePersonal(true)
          relaunchClient()
          return
        }
        if (decision === 'reset-sign-in') {
          settingsStore.patchSettings({}, ['enterpriseAgentPythonSource'])
          ent().resetLocalCredentials()
          currentReadiness = await ent().prepare(false)
          if (currentReadiness.kind === 'ready') {
            relaunchClient()
            return
          }
        } else {
          quitClient()
          return
        }
      }
      if (currentReadiness.kind === 'sign-in') {
        ext.activeShellEnterprise = {
          serverUrl: currentReadiness.server,
          orgName: currentReadiness.organization,
          error: currentReadiness.reason,
          reasonCode: currentReadiness.reasonCode,
          personalAllowed: currentReadiness.personalAllowed,
          lockedServer: true,
        }
        const choice = await openShellModal('enterprise', { replace: true })
        if (choice === 'personal') {
          settingsStore.patchSettings({}, ['enterpriseAgentPythonSource'])
          relaunchClient()
          return
        }
        if (choice !== 'enterprise' && choice !== 'replaced' && !ext.fatalErrorShowing) {
          quitClient()
        }
        return
      }
      if (currentReadiness.kind === 'blocked') {
        quitClient()
      }
    } finally {
      ext.enterpriseRetiring = false
    }
  }

  const openUpdatePrompt = async (manual = false): Promise<void> => {
    const current = updater.getState()
    if (
      current.info !== null
      && (current.phase === 'downloading'
        || current.phase === 'downloaded'
        || current.phase === 'installing'
        || current.phase === 'restartRequired')
    ) {
      if (current.mandatory === true) {
        await enforceMandatoryUpdateModal()
        return
      }
      const choice = await openShellModal('update')
      const postState = updater.getState()
      if (
        choice !== 'replaced'
        && !ext.fatalErrorShowing
        && postState.phase === 'restartRequired'
        && (postState.manualInstallReason !== 'mac-permission' || postState.mandatory === true)
      ) {
        quitClient()
      }
      return
    }
    if (
      !manual
      && current.phase === 'error'
      && current.info !== null
      && (current.failure === 'download' || current.failure === 'install')
    ) {
      if (current.mandatory === true) {
        await enforceMandatoryUpdateModal()
        return
      }
      const choice = await openShellModal('update')
      const postState = updater.getState()
      if (
        choice !== 'replaced'
        && !ext.fatalErrorShowing
        && postState.phase === 'restartRequired'
        && (postState.manualInstallReason !== 'mac-permission' || postState.mandatory === true)
      ) {
        quitClient()
      }
      return
    }
    const state = await updater.checkForUpdates(manual)
    if ((state.phase === 'available' || state.phase === 'downloading' || state.phase === 'downloaded') && state.info) {
      if (state.mandatory === true) {
        await enforceMandatoryUpdateModal()
        return
      }
      const choice = await openShellModal('update')
      const postState = updater.getState()
      if (
        choice !== 'replaced'
        && !ext.fatalErrorShowing
        && postState.phase === 'restartRequired'
        && (postState.manualInstallReason !== 'mac-permission' || postState.mandatory === true)
      ) {
        quitClient()
      }
      return
    }
    if (manual) {
      const zh = isChineseLocale()
      if (state.phase === 'error') {
        await openShellConfirmModal({
          tone: 'error',
          title: zh ? '检查更新失败' : 'Update check failed',
          message: zh ? '检查更新失败' : 'Update check failed',
          detail: state.error ?? (zh ? '无法连接更新服务器' : 'Unable to reach update server'),
          buttons: [{ label: zh ? '知道了' : 'OK', variant: 'primary' }],
          defaultId: 0,
          cancelId: 0,
        })
      } else {
        await openShellConfirmModal({
          title: zh ? '检查更新' : 'Check for updates',
          message: zh ? '当前已是最新版本' : 'You are up to date',
          detail: `${resolveBrandName()} v${desktopVersion}`,
          buttons: [{ label: zh ? '确定' : 'OK', variant: 'primary' }],
          defaultId: 0,
          cancelId: 0,
        })
      }
    }
  }

  const handleJoinOrganisation = async (
    serverInput: string,
    options?: {
      parentWindow?: BrowserWindow
      signal?: AbortSignal
      confirmedPreview?: {
        server: string
        orgId: string
        orgName: string
        checked: boolean
        plainHttp: boolean
      }
    },
  ): Promise<{ saved: boolean; cancelled?: boolean; error?: string }> => {
    const result = await ent().joinOrganisation(serverInput, async (org, server, check, orgId) => {
      const expected = options?.confirmedPreview
      if (
        expected !== undefined
        && org === expected.orgName
        && server === expected.server
        && check.checked === expected.checked
        && check.plainHttp === expected.plainHttp
        && orgId === expected.orgId
      ) {
        return true
      }
      const zh = isChineseLocale()
      const securityNote = !check.checked
        ? (zh ? '（当前地址未附带公钥校验码，请确认地址来自管理员/IT）' : ' (No verification code in URL; verify this address came from your IT administrator.)')
        : check.plainHttp
          ? (zh ? '（HTTP 明文连接，已附带公钥校验码）' : ' (Plain HTTP with verification code.)')
          : (zh ? '（HTTPS 连接，已核验组织公钥校验码）' : ' (HTTPS with verified organisation key check code.)')
      const detail = (zh
        ? `会在浏览器里打开 ${server} 的登录页，使用你的企业账号登录。登录成功后客户端会重启并应用组织配置的模型、插件与工具权限，企业数据与个人数据完全隔离。`
        : `Your browser will open the sign-in page at ${server} for your organisation account. After signing in, the client restarts with organisation models, plugins, and policies, isolated from your personal data.`) + securityNote
      const response = await openShellConfirmModal({
        title: zh ? '加入企业组织' : 'Join organisation',
        message: zh ? `确认加入「${org}」？` : `Join "${org}"?`,
        badge: server,
        detail,
        buttons: [
          { label: zh ? '取消' : 'Cancel', variant: 'secondary' },
          { label: zh ? '继续并在浏览器登录' : 'Continue in browser', variant: 'primary' },
        ],
        defaultId: 1,
        cancelId: 0,
        ...(options?.parentWindow !== undefined ? { parentWindow: options.parentWindow } : {}),
      })
      return response === 1
    }, options?.signal)
    if (result.ok) {
      broadcastStatus()
      return { saved: true }
    }
    return {
      saved: false,
      ...(result.cancelled === true ? { cancelled: true } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  }

  const confirmAndSignOutOrganisation = async (skipConfirm = false): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> => {
    if (ext.signingOut || ext.signOutPrompting) return { ok: false, error: 'Sign-out already in progress' }
    if (ent().source.kind !== 'server') return { ok: false, error: 'Not in server mode' }
    const entStatus = ent().status()
    const zh = isChineseLocale()
    const leaving = entStatus.joined === true
    const organization = entStatus.organization ?? entStatus.available ?? ''
    if (!skipConfirm) {
      ext.signOutPrompting = true
      let answer = 0
      try {
        answer = await openShellConfirmModal({
          tone: 'danger',
          title: leaving ? (zh ? '离开组织' : 'Leave organisation') : (zh ? '退出企业账号' : 'Sign out'),
          message: leaving
            ? (zh ? `确定离开组织「${organization}」？` : `Leave "${organization}"?`)
            : (zh ? `确定退出「${organization}」企业账号？` : `Sign out of "${organization}"?`),
          detail: leaving
            ? (zh
              ? '将退出企业账号，移除组织下发的模型凭据、插件配置与 Skill，并重启客户端回到启动引导页，可重新选择个人使用或加入其他组织。企业的会话记录仍保留在本机。'
              : 'This signs you out, removes organisation credentials, plugin settings, and skills, and restarts to the start guide so you can choose personal use or join another organisation. Existing sessions stay on this computer.')
            : (zh
              ? '将退出企业账号并清理组织下发的配置与凭据，重启后需重新登录企业账号。'
              : 'This signs you out and clears organisation configuration and credentials. You will need to sign in again after restart.'),
          buttons: [
            { label: zh ? '取消' : 'Cancel', variant: 'secondary' },
            { label: leaving ? (zh ? '离开组织' : 'Leave organisation') : (zh ? '退出账号' : 'Sign out'), variant: 'danger' },
          ],
          defaultId: 0,
          cancelId: 0,
        })
      } finally {
        ext.signOutPrompting = false
      }
      if (answer !== 1) return { ok: true, cancelled: true }
    }
    ext.signingOut = true
    try {
      unregisterEmergencyStopShortcut()
      await stopDeviceRunPoller()
      ent().stop()
      await stopHostAndRecord('sign_out').catch(() => undefined)
      await ent().signOut()
      settingsStore.patchSettings(
        leaving ? { onboardingCompleted: false } : {},
        ['enterpriseAgentPythonSource'],
      )
      relaunchClient()
      return { ok: true }
    } catch (error) {
      ext.signingOut = false
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const runBeforeBoot = async (options: ProBeforeBootOptions): Promise<ProBeforeBootResult> => {
      ensureLoopbackNoProxyEnv(process.env)
      diagnosticsRecorder.markMilestone('before_boot_start')
      ext.activeBundledDshVersion = options.bundledDshVersion
      ext.activePrimaryRuntimeDir = options.defaultPrimaryRuntime
      syncEnterprisePreBootControls()
      // Always finish any deferred enterprise knowledge wipe before Host starts,
      // even after the user has left the organisation or switched to personal mode.
      cleanupPendingKnowledgeWipe(join(clientHome, 'enterprise', 'dsh'))

      const pendingImport = hasPendingLegacyImport(clientHome)
      if (pendingImport && !matchesLegacyTarget(legacyScope(), computeEffectiveDshHome())) {
        clearPendingLegacyImport(clientHome)
        console.warn('[legacy-import] cancelled pending import because DSH_HOME overrides the destination')
      } else if (pendingImport) {
        showBootSplash(isChineseLocale() ? '正在导入旧版数据…' : 'Importing legacy data…')
        try {
          await runPendingLegacyImport({
            scope: legacyScope(),
            userHome,
            clientHome,
            chinese: isChineseLocale(),
            log: (line) => { console.info(line) },
          })
        } catch (error) {
          closeBootSplash()
          const zh = isChineseLocale()
          await openShellConfirmModal({
            tone: 'warning',
            title: zh ? '旧版数据导入未完成' : 'Legacy data import failed',
            message: zh ? '未能完成旧版数据导入，已保留当前数据继续启动' : 'Could not complete legacy import; starting with current data',
            detail: error instanceof Error ? error.message : String(error),
            buttons: [{ label: zh ? '继续启动' : 'Continue', variant: 'primary' }],
            defaultId: 0,
            cancelId: 0,
          })
        }
      }

      const hasSettingsFile = settingsStore.hasSettingsFile()
      let settings = settingsStore.loadSettings()

      // Authorize macOS Keychain BEFORE touching session.defaultSession (which spawns
      // Chromium's OSCryptAsync Keychain lookup and causes a second concurrent prompt).
      if (process.platform === 'darwin' && ent().needsStartupSecrets()) {
        closeBootSplash()
        for (;;) {
          try {
            await secretCodec()
            break
          } catch (error) {
            if (!(error instanceof CredentialEncryptionError)) throw error
            const zh = isChineseLocale()
            const canPersonal = ent().personalOption() !== undefined
            const needsRestart = error instanceof MacKeychainAccessError && error.restartRequired
            const primaryLabel = needsRestart ? (zh ? '重新启动' : 'Restart') : (zh ? '重试' : 'Retry')
            const buttons = canPersonal
              ? [zh ? '退出' : 'Quit', zh ? '切换到个人模式' : 'Switch to Personal Mode', primaryLabel]
              : [zh ? '退出' : 'Quit', primaryLabel]
            const primaryIndex = buttons.length - 1
            const res = await showNativePermissionBox({
              type: 'warning',
              title: resolveBrandName(),
              message: zh ? '需要钥匙串访问权限' : 'Keychain access required',
              detail: error.message,
              buttons,
              defaultId: primaryIndex,
              cancelId: 0,
            })
            if (res.response === primaryIndex) {
              if (needsRestart) {
                closeBootSplash()
                releaseBootKeepAlive()
                relaunchClient()
                return await new Promise<never>(() => {})
              }
              continue
            }
            if (canPersonal && res.response === 1) {
              await ent().choosePersonal(true)
              ent().reloadManagedSource()
              break
            }
            closeBootSplash()
            releaseBootKeepAlive()
            quitClient()
            return await new Promise<never>(() => {})
          }
        }
      }

      ext.resolvedSystemProxy = await applyProxyToAllSessions(settings)
      ext.activeEnterpriseCa = ent().activeEnterpriseCa()
      applyEnterpriseTlsToAllSessions()

      if (shouldShowOnboarding({
        hasSettingsFile,
        onboardingCompleted: settings.onboardingCompleted,
        enterpriseActive: ent().active(),
        joinable: true,
        skipOnboarding: process.env.DSH_PRO_SKIP_ONBOARDING === '1',
      })) {
        const choice = await openShellModal('onboarding')
        if (choice === 'personal') {
          settingsStore.patchSettings({ onboardingCompleted: true })
          settings = settingsStore.loadSettings()
        } else if (choice === 'enterprise') {
          settingsStore.patchSettings({ onboardingCompleted: true })
          ent().reloadManagedSource()
          syncEnterprisePreBootControls()
          ext.activeEnterpriseCa = ent().activeEnterpriseCa()
          applyEnterpriseTlsToAllSessions()
          settings = settingsStore.loadSettings()
        } else {
          closeBootSplash()
          releaseBootKeepAlive()
          quitClient()
          return await new Promise<never>(() => {})
        }
      }

      if (ent().active()) {
        let readiness = await ent().prepare(false)
        for (let round = 0; round < 2 && ent().active(); round += 1) {
          if (readiness.kind === 'sign-in') {
            ext.activeShellEnterprise = {
              serverUrl: readiness.server,
              orgName: readiness.organization,
              error: readiness.reason,
              reasonCode: readiness.reasonCode,
              personalAllowed: readiness.personalAllowed,
              lockedServer: true,
            }
            const choice = await openShellModal('enterprise')
            if (choice !== 'enterprise') {
              ent().reloadManagedSource()
            }
            syncEnterprisePreBootControls()
            ext.activeEnterpriseCa = ent().activeEnterpriseCa()
            applyEnterpriseTlsToAllSessions()
            if (ent().active()) {
              const hasLiveSession = ent().status().user !== undefined && ent().currentDeviceId() !== undefined
              readiness = choice === 'enterprise' && hasLiveSession && ent().currentDesiredState() !== undefined
                ? { kind: 'ready' }
                : await ent().prepare(false)
            }
          }
          if (!ent().active() || readiness.kind === 'ready') break
          if (readiness.kind === 'blocked') {
            const decision = await promptEnterpriseBlockedRecovery({
              ...readiness,
              recoverableDeviceKey: round === 0 && readiness.recoverableDeviceKey === true,
            })
            if (decision === 'personal') {
              await ent().choosePersonal(true)
              ent().reloadManagedSource()
              break
            }
            if (decision === 'reset-sign-in' && round === 0) {
              ent().resetLocalCredentials()
              readiness = await ent().prepare(false)
              continue
            }
            closeBootSplash()
            releaseBootKeepAlive()
            quitClient()
            return await new Promise<never>(() => {})
          }
          if (readiness.kind === 'sign-in') {
            closeBootSplash()
            releaseBootKeepAlive()
            quitClient()
            return await new Promise<never>(() => {})
          }
        }
        if (ent().active() && readiness.kind !== 'ready') {
          closeBootSplash()
          releaseBootKeepAlive()
          quitClient()
          return await new Promise<never>(() => {})
        }
      }

      const dshHome = computeEffectiveDshHome()
      ext.activeDshHome = dshHome
      const runtimePolicy = ent().active() ? ent().agentRuntimePolicy() : undefined
      const platformKey = currentRuntimePlatformKey()
      const customPkg = lookupAgentRuntimePackage(runtimePolicy, platformKey)
      if (customPkg?.url && customPkg.sha256) {
        await installEnterpriseCustomRuntime({
          clientHome,
          version: customPkg.sha256.slice(0, 12),
          url: customPkg.url,
          sha256: customPkg.sha256,
          fetchFn: electronOmitCredsFetch,
        }).catch((err: unknown) => { console.warn('[pro] custom agent runtime install failed:', err) })
      }
      const resolvedRuntime = refreshActiveAgentRuntime(settings, options.defaultPrimaryRuntime)
      ext.lastEnterpriseRuntimeSig = enterpriseRuntimeSignature()

      showBootSplash(isChineseLocale() ? '正在启动，请稍候…' : 'Starting, please wait…')
      return {
        dshHome,
        primaryRuntime: resolvedRuntime?.effectivePrimaryRuntime ?? options.defaultPrimaryRuntime,
      }
      }

  const handleShellRequest = (request: Request): Response | undefined => {
    let parsed: URL
    try {
      parsed = new URL(request.url)
    } catch {
      return undefined
    }
    if (parsed.protocol !== 'dsh-app:' || parsed.hostname !== 'shell') return undefined
    if (parsed.pathname === '/assets/welcome-brand.svg') {
      return new Response(PRO_WELCOME_BRAND_SVG, { headers: { 'content-type': 'image/svg+xml; charset=utf-8' } })
    }
    const route = parsed.pathname.replace(/^\/pro\//, '/').slice(1)
    const html = renderShellRouteHtml(route)
    if (html === undefined) return undefined
    const csp = extractShellPageCsp(html)
    return new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        ...(csp !== undefined ? { 'content-security-policy': csp } : {}),
      },
    })
  }

  const checkPendingStuckWindowsUpdate = (): void => {
    if (process.platform !== 'win32') return
    const updatesDir = join(clientHome, 'updates')
    const pendingEval = evaluatePendingInstall({
      downloadDir: updatesDir,
      currentVersion: desktopVersion,
    })
    if (pendingEval.kind !== 'stuck' || updater.getState().mandatory === true) return
    const rec = pendingEval.record
    const zh = isChineseLocale()
    void openShellConfirmModal({
      tone: 'warning',
      title: zh ? '检测到未完成的更新安装' : 'Pending Update Installation Detected',
      message: zh
        ? `版本 v${rec.targetVersion} 的自动安装未能完成`
        : `Automatic installation of v${rec.targetVersion} did not complete`,
      detail: zh
        ? '安装程序可能被 Windows SmartScreen 或系统策略（AppLocker）拦截。你可以直接打开下载目录手动双击运行安装包完成升级。'
        : 'The installer may have been blocked by Windows SmartScreen or AppLocker. Open the download folder and run the installer manually to finish upgrading.',
      buttons: [
        { label: zh ? '打开下载目录手动安装' : 'Open Download Folder', variant: 'primary' },
        { label: zh ? '稍后处理' : 'Dismiss', variant: 'secondary' },
      ],
      defaultId: 0,
      cancelId: 1,
    }).then((choice) => {
      if (choice === 0) {
        if (existsSync(rec.installerFile)) shell.showItemInFolder(rec.installerFile)
        else void shell.openPath(updatesDir)
      }
      clearPendingInstall(updatesDir)
    }).catch(() => undefined)
  }

  return {
    renderShellRouteHtml,
    handleShellRequest,
    checkPendingStuckWindowsUpdate,
    disableThirdPartyPluginsSafely,
    openShellConfirmModal,
    enforceMandatoryUpdateModal,
    checkAndEnforceMandatoryUpdate,
    promptEnterpriseBlockedRecovery,
    handleEnterpriseRetired,
    openUpdatePrompt,
    handleJoinOrganisation,
    confirmAndSignOutOrganisation,
    runBeforeBoot,
  }
}
