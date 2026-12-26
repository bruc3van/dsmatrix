import { existsSync, readFileSync } from 'node:fs'

export const LINUX_SANDBOX_FALLBACK_ENV = 'DSMATRIX_LINUX_SANDBOX_FALLBACK'
const USERNS_SYSCTL_PATH = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
const APPARMOR_APPIMAGE_EXEMPT_PATH = '/etc/apparmor.d/dsmatrix-appimage'

export interface LinuxSandboxCheckDeps {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly readText?: (filePath: string) => string | undefined
  readonly fileExists?: (filePath: string) => boolean
}

function defaultReadText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (_readFailed) {
    // Sysctl or AppArmor profile file may not exist on non-Ubuntu kernels.
    return undefined
  }
}

export function shouldDisableLinuxAppImageSandbox(deps: LinuxSandboxCheckDeps = {}): boolean {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  if (platform !== 'linux') return false
  if (!env.APPIMAGE || env.APPIMAGE.trim() === '') return false
  if (env.DSMATRIX_APPARMOR_EXEMPT === '1') return false
  const fileExists = deps.fileExists ?? existsSync
  if (fileExists(APPARMOR_APPIMAGE_EXEMPT_PATH)) return false
  const readText = deps.readText ?? defaultReadText
  const restricted = readText(USERNS_SYSCTL_PATH)?.trim()
  return restricted === '1'
}

export function readLinuxSandboxFallbackStatus(
  env: NodeJS.ProcessEnv = process.env,
  deps: Omit<LinuxSandboxCheckDeps, 'env'> = {},
): 'appimage-userns' | undefined {
  const value = env[LINUX_SANDBOX_FALLBACK_ENV]?.trim()
  if (value === 'appimage-userns') return value
  return shouldDisableLinuxAppImageSandbox({ ...deps, env }) ? 'appimage-userns' : undefined
}
