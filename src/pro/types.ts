import type { BrowserWindow } from 'electron'
import type { ApplicationMenuItemLike } from './application-menu.ts'
import type { HostUpdateControl, toDesktopUpdatePresentation } from './updater/index.ts'

export interface ProBeforeBootOptions {
  readonly defaultPrimaryRuntime: string
  readonly bundledDshVersion: string
  readonly defaultDshHome: string
}

export interface ProBeforeBootResult {
  readonly dshHome: string
  readonly primaryRuntime: string
}

export interface ProAfterApplyReleaseOptions {
  readonly dshHome: string
  readonly bundledDshVersion: string
  readonly runtimeAnchor: string
}

export interface ProHostLaunchBase {
  readonly environment: NodeJS.ProcessEnv
  readonly primaryRuntime: string
  readonly patchFiles?: readonly string[]
}

export interface ProHostLaunchResult {
  readonly environment: NodeJS.ProcessEnv
  readonly primaryRuntime: string
  readonly patchFiles: readonly string[]
  readonly createOutputRedactor?: () => { write(chunk: string): string; end(): string }
}

export interface ProBrandingBridgeContext {
  readonly getMainWindow: () => BrowserWindow | undefined
  readonly focusPrimaryWindow: () => void
  readonly stopHost: () => Promise<void>
  readonly restartHost: () => Promise<void>
  readonly recoverHost?: () => Promise<void>
  readonly quitWithoutConfirmation?: () => void
  readonly getHostState: () => {
    readonly url?: string | undefined
    readonly pid?: number | undefined
    readonly lastError?: string | undefined
  }
  readonly setHostUpdateControl: HostUpdateControl
  readonly onUpdatePresentation: (presentation: ReturnType<typeof toDesktopUpdatePresentation>) => void
  readonly appIconPath: string
}

export interface ProExtensionHooks {
  readonly version: string
  currentDshHome(): string | undefined
  readonly singleInstance: {
    registerProtocol(focusPrimaryWindow: () => void, initialUrls?: readonly string[]): void
    onSecondInstance(argv: readonly string[] | undefined, workingDirectory: string | undefined, focusPrimaryWindow: () => void): void
  }
  beforeBoot(options: ProBeforeBootOptions): Promise<ProBeforeBootResult>
  afterApplyRelease(options: ProAfterApplyReleaseOptions): Promise<void>
  hostLaunchOptions(base: ProHostLaunchBase): ProHostLaunchResult
  readonly updater: {
    status(): ReturnType<typeof toDesktopUpdatePresentation>
    openPrompt(manual?: boolean): Promise<void>
    automaticCheck(): void
  }
  brandingAndBridge(context: ProBrandingBridgeContext): {
    handleShellRequest(request: Request): Response | undefined
    syncWindowBranding(): void
    hasActiveTray(): boolean
  }
  aboutInfo(): { readonly productName: string; readonly detail: string }
  brandName?(localeId: string): string
  filterApplicationMenu?<T extends ApplicationMenuItemLike>(items: readonly T[], cliCommandLabel: string): T[]
  recoveryArgs(): readonly [managedBundles?: readonly string[], afterSanitize?: (profileDir: string) => void | Promise<void>]
  readonly welcomeFetch?: (input: string, init?: RequestInit) => Promise<Response>
  onFatalError?(error: unknown, source: string): boolean
  dispose(): void
}
