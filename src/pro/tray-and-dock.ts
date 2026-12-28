import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { app, type BrowserWindow, Menu, nativeImage, nativeTheme, screen, Tray, type MenuItemConstructorOptions } from 'electron'
import { formatUpdateMenuLabel, type UpdaterPhase } from './updater/feed.ts'

export { formatUpdateMenuLabel }

const WM_SETTINGCHANGE = 0x001A
const WINDOWS_PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'
const TRAY_ICON_SIZES = [16, 20, 24, 32, 40, 48] as const

export interface TrayAndDockActions {
  openSettings: () => void
  showWindow: () => void
  checkUpdates: () => void
  exportDiagnostics?: () => void
  switchMode?: { zh: string; en: string; click: () => void }
  signOut?: { leaves: boolean; click: () => void }
  restart: () => void
  quit: () => void
}

export interface TrayAndDockState {
  chinese: boolean
  enabled: boolean
  updateAvailableVersion?: string
  updatePhase?: UpdaterPhase
  iconsDir: string
  actions: TrayAndDockActions
}

function accountItems(chinese: boolean, actions: TrayAndDockActions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = []
  if (actions.switchMode) {
    items.push({ label: chinese ? actions.switchMode.zh : actions.switchMode.en, click: actions.switchMode.click })
  }
  if (actions.signOut) {
    items.push({
      label: actions.signOut.leaves
        ? (chinese ? '离开组织…' : 'Leave Organisation…')
        : (chinese ? '退出企业账号…' : 'Sign Out of Organisation…'),
      click: actions.signOut.click,
    })
  }
  return items
}

function buildTrayTemplate(state: TrayAndDockState): MenuItemConstructorOptions[] {
  const { chinese, actions, updateAvailableVersion, updatePhase } = state
  const account = accountItems(chinese, actions)
  return [
    { label: chinese ? '显示主窗口' : 'Show Window', click: actions.showWindow },
    { label: chinese ? '桌面设置…' : 'Desktop Settings…', click: actions.openSettings },
    ...(account.length > 0 ? [{ type: 'separator' as const }, ...account] : []),
    { type: 'separator' },
    { label: formatUpdateMenuLabel(chinese, updateAvailableVersion, updatePhase), click: actions.checkUpdates },
    ...(actions.exportDiagnostics
      ? [{ label: chinese ? '导出诊断信息…' : 'Export Diagnostics…', click: actions.exportDiagnostics }]
      : []),
    { type: 'separator' },
    { label: chinese ? '重启客户端' : 'Restart', click: actions.restart },
    { label: chinese ? '退出' : 'Quit', click: actions.quit },
  ]
}

function buildDockTemplate(state: TrayAndDockState): MenuItemConstructorOptions[] {
  const { chinese, actions, updateAvailableVersion, updatePhase } = state
  const account = accountItems(chinese, actions)
  return [
    { label: chinese ? '桌面设置…' : 'Desktop Settings…', click: actions.openSettings },
    ...(account.length > 0 ? [{ type: 'separator' as const }, ...account] : []),
    { type: 'separator' },
    { label: formatUpdateMenuLabel(chinese, updateAvailableVersion, updatePhase), click: actions.checkUpdates },
    ...(actions.exportDiagnostics
      ? [{ label: chinese ? '导出诊断信息…' : 'Export Diagnostics…', click: actions.exportDiagnostics }]
      : []),
    { type: 'separator' },
    { label: chinese ? '重启客户端' : 'Restart', click: actions.restart },
  ]
}

// Windows separates "Windows mode" (taskbar: SystemUsesLightTheme) from "app mode" (nativeTheme.shouldUseDarkColors).
function queryWindowsTaskbarPrefersDarkAsync(): Promise<boolean | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined)
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', WINDOWS_PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'],
      { encoding: 'utf8', timeout: 4_000, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve(undefined)
          return
        }
        const value = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout)?.[1]
        resolve(value !== undefined ? Number.parseInt(value, 16) === 0 : undefined)
      },
    )
  })
}

function trayIconSize(): number {
  let scale = 1
  try {
    scale = screen.getPrimaryDisplay().scaleFactor
  } catch {
    // Fallback to 100% slot before screen metrics are ready.
  }
  const wanted = Math.round(16 * (Number.isFinite(scale) && scale > 0 ? scale : 1))
  return TRAY_ICON_SIZES.find((size) => size >= wanted) ?? 48
}

function loadTrayIcon(iconsDir: string, taskbarDark: boolean): Electron.NativeImage {
  if (process.platform !== 'win32') {
    const templatePath = join(iconsDir, 'iconMenuTemplate.png')
    if (existsSync(templatePath)) {
      const img = nativeImage.createFromPath(templatePath)
      if (process.platform === 'darwin') img.setTemplateImage(true)
      if (!img.isEmpty()) return img
    }
    const fallbackWhite = join(iconsDir, 'iconTrayWhite.png')
    return existsSync(fallbackWhite) ? nativeImage.createFromPath(fallbackWhite) : nativeImage.createEmpty()
  }
  const size = trayIconSize()
  const prefix = taskbarDark ? 'iconTray-' : 'iconTrayDark-'
  const exactPath = join(iconsDir, `${prefix}${String(size)}.png`)
  if (existsSync(exactPath)) {
    const exact = nativeImage.createFromPath(exactPath)
    if (!exact.isEmpty()) return exact
  }
  const fallback = join(iconsDir, 'iconTrayWhite.png')
  return existsSync(fallback) ? nativeImage.createFromPath(fallback) : nativeImage.createEmpty()
}

export class ProTrayAndDockController {
  private tray: Tray | undefined
  private lastSignature = ''
  private lastIconsDir = ''
  private currentActions: TrayAndDockActions | undefined
  private listenersBound = false
  private watchedWindow: BrowserWindow | undefined
  private taskbarProbeTimer: NodeJS.Timeout | undefined
  private taskbarPrefersDarkCache: boolean | undefined
  private themeQueryState: 'idle' | 'querying' | 'querying-pending' = 'idle'
  private disposed = false

  private applyIcon(): void {
    if (!this.tray || !this.lastIconsDir) return
    const next = loadTrayIcon(this.lastIconsDir, this.taskbarPrefersDarkCache ?? true)
    if (!next.isEmpty()) this.tray.setImage(next)
  }

  private refreshTaskbarThemeAsync(): void {
    if (process.platform !== 'win32' || this.disposed) return
    if (this.themeQueryState !== 'idle') {
      this.themeQueryState = 'querying-pending'
      return
    }
    this.themeQueryState = 'querying'
    void queryWindowsTaskbarPrefersDarkAsync().then((prefersDark) => {
      const rerun = this.themeQueryState === 'querying-pending'
      this.themeQueryState = 'idle'
      if (this.disposed || !this.tray) return
      const next = prefersDark ?? true
      if (this.taskbarPrefersDarkCache !== next) {
        this.taskbarPrefersDarkCache = next
        this.applyIcon()
      }
      if (rerun) this.refreshTaskbarThemeAsync()
    })
  }

  private readonly refreshIcon = (): void => {
    if (!this.tray || !this.lastIconsDir) return
    this.applyIcon()
    this.refreshTaskbarThemeAsync()
  }

  private readonly scheduleTaskbarRefresh = (): void => {
    if (this.taskbarProbeTimer !== undefined) return
    this.taskbarProbeTimer = setTimeout(() => {
      this.taskbarProbeTimer = undefined
      this.refreshTaskbarThemeAsync()
    }, 150)
    this.taskbarProbeTimer.unref()
  }

  private unwatchTaskbarTheme(): void {
    if (this.watchedWindow && !this.watchedWindow.isDestroyed()) {
      this.watchedWindow.unhookWindowMessage(WM_SETTINGCHANGE)
    }
    this.watchedWindow = undefined
  }

  hasActiveTray(): boolean {
    return !this.disposed && this.tray !== undefined
  }

  watchTaskbarTheme(window: BrowserWindow): void {
    if (this.disposed || process.platform !== 'win32' || window.isDestroyed() || this.watchedWindow === window) return
    this.unwatchTaskbarTheme()
    this.watchedWindow = window
    window.hookWindowMessage(WM_SETTINGCHANGE, () => {
      this.scheduleTaskbarRefresh()
    })
    window.once('closed', () => {
      if (this.watchedWindow === window) {
        this.watchedWindow = undefined
      }
    })
  }

  sync(state: TrayAndDockState): void {
    if (this.disposed) return
    if (process.platform === 'darwin') {
      app.dock?.setMenu(Menu.buildFromTemplate(buildDockTemplate(state)))
    }
    if (!state.enabled) {
      this.disposeTray()
      return
    }
    const prevIconsDir = this.lastIconsDir
    this.lastIconsDir = state.iconsDir
    this.currentActions = state.actions
    if (!this.tray) {
      const icon = loadTrayIcon(state.iconsDir, this.taskbarPrefersDarkCache ?? true)
      this.tray = new Tray(icon)
      this.tray.setToolTip('DSMatrix')
      this.tray.on('click', () => {
        if (process.platform !== 'darwin') this.currentActions?.showWindow()
      })
      if (process.platform === 'win32' && !this.listenersBound) {
        nativeTheme.on('updated', this.refreshIcon)
        screen.on('display-metrics-changed', this.refreshIcon)
        this.listenersBound = true
      }
      this.refreshTaskbarThemeAsync()
    } else {
      this.tray.setToolTip('DSMatrix')
      if (state.iconsDir !== prevIconsDir) this.applyIcon()
    }
    const template = buildTrayTemplate(state)
    const signature = JSON.stringify(template.map((item) => [item.type, item.label]))
    if (signature !== this.lastSignature) {
      this.lastSignature = signature
      this.tray.setContextMenu(Menu.buildFromTemplate(template))
    }
  }

  disposeTray(): void {
    if (this.taskbarProbeTimer !== undefined) {
      clearTimeout(this.taskbarProbeTimer)
      this.taskbarProbeTimer = undefined
    }
    if (this.listenersBound) {
      nativeTheme.off('updated', this.refreshIcon)
      screen.off('display-metrics-changed', this.refreshIcon)
      this.listenersBound = false
    }
    if (!this.tray) return
    this.tray.destroy()
    this.tray = undefined
    this.lastSignature = ''
    this.lastIconsDir = ''
  }

  dispose(): void {
    this.disposed = true
    this.unwatchTaskbarTheme()
    this.disposeTray()
  }
}
