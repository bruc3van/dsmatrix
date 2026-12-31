import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  normalizeDesktopProxyMode,
  normalizeDesktopProxyUrl,
  normalizePluginRegistryMode,
  normalizePluginRegistryUrl,
  redactProxyUrlForDisplay,
  type DesktopPluginRegistryMode,
  type DesktopProxyMode,
} from './network/index.ts'

export interface SyncSecretCodec {
  isAvailable(): boolean
  seal(plaintext: string): string
  open(sealed: string): string
}

export interface ClientSettingsStoreOptions {
  readonly proxySecretCodec?: SyncSecretCodec
}

export const PROTECTED_FOLDERS = ['documents', 'desktop', 'downloads', 'volumes'] as const
export type ProtectedFolder = typeof PROTECTED_FOLDERS[number]

export interface ClientSettings {
  updateDismissedVersion?: string
  legacyAgentRuntimeCleanupDismissed?: boolean
  updateLastCheckedAt?: number
  bundledMarketDisabled?: boolean
  macFolderAccessHintDismissed?: ProtectedFolder[]
  onboardingCompleted?: boolean
  trayIconEnabled?: boolean
  agentPythonSource?: 'auto' | 'bundled'
  enterpriseAgentPythonSource?: 'auto' | 'bundled'
  agentRuntimeAutoImportDisabled?: boolean
  networkProxyMode?: DesktopProxyMode
  networkProxyUrl?: string
  networkProxyUrlSealed?: string
  pluginRegistryMode?: DesktopPluginRegistryMode
  pluginRegistryUrl?: string
  computerNodeMode?: boolean
  allowRemoteDispatch?: boolean
  emergencyStopShortcut?: string
}

export function shouldShowOnboarding(options: {
  hasSettingsFile: boolean
  onboardingCompleted?: boolean
  enterpriseActive: boolean
  joinable: boolean
  skipOnboarding?: boolean
}): boolean {
  if (options.skipOnboarding === true) return false
  if (options.enterpriseActive || !options.joinable) return false
  return !options.hasSettingsFile || options.onboardingCompleted === false
}

function sanitizeClientSettings(raw: Partial<ClientSettings>): ClientSettings {
  const next: ClientSettings = {}
  if (typeof raw.bundledMarketDisabled === 'boolean') next.bundledMarketDisabled = raw.bundledMarketDisabled
  if (typeof raw.updateDismissedVersion === 'string') next.updateDismissedVersion = raw.updateDismissedVersion
  if (typeof raw.updateLastCheckedAt === 'number' && Number.isFinite(raw.updateLastCheckedAt)) {
    next.updateLastCheckedAt = raw.updateLastCheckedAt
  }
  if (typeof raw.legacyAgentRuntimeCleanupDismissed === 'boolean') {
    next.legacyAgentRuntimeCleanupDismissed = raw.legacyAgentRuntimeCleanupDismissed
  }
  if (Array.isArray(raw.macFolderAccessHintDismissed)) {
    const folders = PROTECTED_FOLDERS.filter((folder) => raw.macFolderAccessHintDismissed?.includes(folder))
    if (folders.length > 0) next.macFolderAccessHintDismissed = folders
  }
  if (typeof raw.onboardingCompleted === 'boolean') next.onboardingCompleted = raw.onboardingCompleted
  if (typeof raw.trayIconEnabled === 'boolean') next.trayIconEnabled = raw.trayIconEnabled
  if (raw.agentPythonSource === 'auto' || raw.agentPythonSource === 'bundled') {
    next.agentPythonSource = raw.agentPythonSource
  }
  if (raw.enterpriseAgentPythonSource === 'auto' || raw.enterpriseAgentPythonSource === 'bundled') {
    next.enterpriseAgentPythonSource = raw.enterpriseAgentPythonSource
  }
  if (typeof raw.agentRuntimeAutoImportDisabled === 'boolean') {
    next.agentRuntimeAutoImportDisabled = raw.agentRuntimeAutoImportDisabled
  }
  if (raw.networkProxyMode !== undefined) next.networkProxyMode = normalizeDesktopProxyMode(raw.networkProxyMode)
  const proxyUrl = normalizeDesktopProxyUrl(raw.networkProxyUrl)
  if (proxyUrl !== undefined) next.networkProxyUrl = proxyUrl
  if (raw.pluginRegistryMode !== undefined) next.pluginRegistryMode = normalizePluginRegistryMode(raw.pluginRegistryMode)
  const registryUrl = normalizePluginRegistryUrl(raw.pluginRegistryUrl)
  if (registryUrl !== undefined) next.pluginRegistryUrl = registryUrl
  if (typeof raw.computerNodeMode === 'boolean') next.computerNodeMode = raw.computerNodeMode
  if (typeof raw.allowRemoteDispatch === 'boolean') next.allowRemoteDispatch = raw.allowRemoteDispatch
  if (typeof raw.emergencyStopShortcut === 'string') {
    const trimmed = raw.emergencyStopShortcut.trim()
    if (trimmed !== '' && trimmed.length <= 64) next.emergencyStopShortcut = trimmed
  }
  return next
}

function hasEmbeddedUrlCredentials(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.username !== '' || parsed.password !== ''
  } catch {
    return false
  }
}

export function createClientSettingsStore(home: string, options?: ClientSettingsStoreOptions) {
  const settingsFile = join(home, 'settings.json')
  const proxyCodec = options?.proxySecretCodec
  let reportedReadFailure = false

  function readRawSettings(): Partial<ClientSettings> {
    try {
      const parsed = JSON.parse(readFileSync(settingsFile, 'utf8')) as Partial<ClientSettings>
      reportedReadFailure = false
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
      if (!missing && !reportedReadFailure) {
        reportedReadFailure = true
        console.warn('[desktop] could not load settings.json ('
          + (error instanceof SyntaxError ? 'invalid JSON' : 'read failed') + '); using defaults')
      }
      return {}
    }
  }

  function serializeForDisk(settings: ClientSettings, preservedSealedProxy?: string): ClientSettings {
    const out: ClientSettings = { ...settings }
    delete out.networkProxyUrlSealed
    if (
      out.networkProxyUrl !== undefined
      && hasEmbeddedUrlCredentials(out.networkProxyUrl)
      && proxyCodec?.isAvailable() === true
    ) {
      let sealed: string | undefined
      try {
        sealed = proxyCodec.seal(out.networkProxyUrl)
      } catch (_sealErr) {
        // Retain sanitized settings.json (0o600) only if OS keyring encryption throws unexpectedly.
      }
      if (sealed !== undefined) {
        out.networkProxyUrlSealed = sealed
        const redacted = redactProxyUrlForDisplay(out.networkProxyUrl)
        if (redacted !== undefined) out.networkProxyUrl = redacted
        else delete out.networkProxyUrl
      }
    } else if (
      preservedSealedProxy !== undefined
      && out.networkProxyUrl !== undefined
      && !hasEmbeddedUrlCredentials(out.networkProxyUrl)
    ) {
      out.networkProxyUrlSealed = preservedSealedProxy
    }
    return out
  }

  function saveSettings(settings: ClientSettings, preservedSealedProxy?: string): void {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const temporary = `${settingsFile}.${String(process.pid)}.tmp`
    const backup = `${settingsFile}.${String(process.pid)}.bak`
    const diskPayload = serializeForDisk(settings, preservedSealedProxy)
    writeFileSync(temporary, `${JSON.stringify(diskPayload, null, 2)}\n`, { mode: 0o600 })
    try {
      renameSync(temporary, settingsFile)
    } catch {
      try { rmSync(backup, { force: true }) } catch { /* noop */ }
      try {
        try { renameSync(settingsFile, backup) } catch { /* noop */ }
        renameSync(temporary, settingsFile)
      } catch (error) {
        if (!existsSync(settingsFile)) {
          try { renameSync(backup, settingsFile) } catch { /* noop */ }
        }
        try { rmSync(temporary, { force: true }) } catch { /* noop */ }
        throw error
      }
      try { rmSync(backup, { force: true }) } catch { /* noop */ }
    }
    if (process.platform !== 'win32') {
      try {
        chmodSync(home, 0o700)
        chmodSync(settingsFile, 0o600)
      } catch { /* noop */ }
    }
  }

  function loadSettings(): ClientSettings {
    const raw = readRawSettings()
    const sanitized = sanitizeClientSettings(raw)
    if (typeof raw.networkProxyUrlSealed === 'string' && raw.networkProxyUrlSealed !== '' && proxyCodec?.isAvailable() === true) {
      let rawOpened: string | undefined
      try {
        rawOpened = proxyCodec.open(raw.networkProxyUrlSealed)
      } catch (_openErr) {
        // Fall back to redacted non-secret proxy URL if sealed blob cannot be decrypted on this machine.
      }
      const opened = rawOpened !== undefined ? normalizeDesktopProxyUrl(rawOpened) : undefined
      if (opened !== undefined) sanitized.networkProxyUrl = opened
    }
    return sanitized
  }

  function patchSettings(patch: Partial<ClientSettings> = {}, unset: readonly (keyof ClientSettings)[] = []): void {
    const existingRaw = readRawSettings()
    const proxyTouched = Object.hasOwn(patch, 'networkProxyUrl')
      || unset.includes('networkProxyUrl')
      || unset.includes('networkProxyUrlSealed')
    const preservedSealedProxy = !proxyTouched
      && typeof existingRaw.networkProxyUrlSealed === 'string'
      && existingRaw.networkProxyUrlSealed !== ''
      ? existingRaw.networkProxyUrlSealed
      : undefined
    const merged: Partial<ClientSettings> = { ...loadSettings(), ...patch }
    const next = sanitizeClientSettings(merged)
    for (const key of unset) {
      Reflect.deleteProperty(next, key)
    }
    saveSettings(next, preservedSealedProxy)
  }

  return {
    loadSettings,
    patchSettings,
    hasSettingsFile: () => existsSync(settingsFile),
  }
}
