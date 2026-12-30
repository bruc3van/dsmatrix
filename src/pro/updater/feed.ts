import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLoopbackHost } from '@dsmatrix/protocol'
import gt from 'semver/functions/gt.js'
import gte from 'semver/functions/gte.js'
import parseSemver from 'semver/functions/parse.js'

const WINDOWS_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

export type UpdaterPhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'restartRequired'
  | 'upToDate'
  | 'unsupportedPlatform'
  | 'error'

export interface ManagedUpdatePolicy {
  feedUrl?: string
  autoCheck?: boolean
  force?: boolean
  minVersion?: string
}

export interface DesktopUpdatePresentation {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly failure?: 'check' | 'download' | 'install'
}

export const DEFAULT_ALLOWED_UPDATE_HOSTS: ReadonlySet<string> = new Set([
  'downloads.dsmatrix.app',
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
])

export function isValidSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/iu.test(value.trim())
}

export function parseSha256Sums(content: string, assetName: string): string | undefined {
  for (const line of content.split(/\r?\n/u)) {
    const match = /^\s*([0-9a-f]{64})\s+\*?(.+?)\s*$/iu.exec(line)
    if (!match) continue
    const file = (match[2] ?? '').replace(/^\.\//u, '')
    if (file === assetName) return match[1]?.toLowerCase()
  }
  return undefined
}

export function isPlainHttpNonLoopback(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:') return false
    return !isLoopbackHost(parsed.hostname)
  } catch {
    return false
  }
}

export function validateUpdateUrl(
  rawUrl: string,
  options: { allowHttpLoopback?: boolean; allowHttpOrigins?: ReadonlySet<string>; allowedHosts?: ReadonlySet<string> } = {},
): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`invalid update URL: ${rawUrl}`)
  }
  const isLoopback = isLoopbackHost(parsed.hostname)
  const isAllowedHttpOrigin = options.allowHttpOrigins !== undefined && options.allowHttpOrigins.has(parsed.origin)
  if (parsed.protocol !== 'https:') {
    if (!(parsed.protocol === 'http:' && ((options.allowHttpLoopback === true && isLoopback) || isAllowedHttpOrigin))) {
      throw new Error(`update URL must use HTTPS: ${parsed.origin}`)
    }
  }
  if (options.allowedHosts !== undefined && !options.allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(`update download host is not allowed: ${parsed.hostname}`)
  }
  return parsed.toString()
}

export function buildMacInstallScript(): string {
  return [
    '#!/bin/sh',
    'set -eu',
    'root=$1; target=$2; owner=$3',
    'i=0; while kill -0 "$owner" 2>/dev/null; do i=$((i+1)); [ "$i" -lt 120 ] || exit 1; sleep 1; done',
    'mv "$target" "$root/previous.app"',
    'if ! mv "$root/next.app" "$target"; then',
    '  mv "$root/previous.app" "$target" || true',
    '  exit 1',
    'fi',
    'rm -rf "$root"',
    '/usr/bin/open -n "$target"',
  ].join('\n')
}

export function safeDownloadFileName(fileName: string): string {
  const trimmed = fileName.replace(/[\\/:]/gu, '_').replace(/[. ]+$/u, '')
  if (trimmed === '' || trimmed === '.' || trimmed === '..') {
    throw new Error('invalid installer file name in update feed')
  }
  const stem = (trimmed.split('.')[0] ?? '').toUpperCase().replace(/[. ]+$/u, '')
  return WINDOWS_DEVICE_NAMES.has(stem) ? `_${trimmed}` : trimmed
}

export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a.replace(/^v/iu, ''))
  const pb = parseSemver(b.replace(/^v/iu, ''))
  if (!pa || !pb) {
    throw new Error(`invalid semver version: ${a} vs ${b}`)
  }
  if (gt(pa, pb)) return 1
  if (gte(pa, pb)) return 0
  return -1
}

function isLinuxDebPackage(platform: NodeJS.Platform, resourcesPath?: string): boolean {
  if (platform !== 'linux' || !resourcesPath) return false
  try {
    return readFileSync(join(resourcesPath, 'package-type'), 'utf8').trim() === 'deb'
  } catch {
    return false
  }
}

export function platformFeedKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  resourcesPath?: string,
): string {
  if (platform === 'win32') return `win-${arch}`
  if (platform === 'darwin') return `mac-${arch}`
  if (isLinuxDebPackage(platform, resourcesPath)) return `linux-deb-${arch}`
  return `linux-${arch}`
}

export function fallbackReleaseAssetName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  resourcesPath?: string,
): string {
  if (platform === 'win32') return `dsmatrix-${version}-win-${arch}.exe`
  if (platform === 'darwin') return `dsmatrix-${version}-mac-${arch}.dmg`
  if (isLinuxDebPackage(platform, resourcesPath)) {
    return `dsmatrix-${version}-linux-${arch === 'x64' ? 'amd64' : arch}.deb`
  }
  return `dsmatrix-${version}-linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`
}

export function isMandatoryUpdate(policy: ManagedUpdatePolicy | undefined, currentVersion: string, availableVersion?: string): boolean {
  if (!policy) return false
  if (policy.minVersion) {
    const c = parseSemver(currentVersion.replace(/^v/iu, ''))
    const m = parseSemver(policy.minVersion.replace(/^v/iu, ''))
    if (c && m && gt(m, c)) return true
  }
  if (policy.force === true && availableVersion !== undefined) {
    const c = parseSemver(currentVersion.replace(/^v/iu, ''))
    const a = parseSemver(availableVersion.replace(/^v/iu, ''))
    if (c && a && gt(a, c)) return true
  }
  return false
}

export function formatUpdateMenuLabel(
  chinese: boolean,
  availableVersion: string | undefined,
  phase?: UpdaterPhase,
): string {
  if (phase === 'downloading') {
    return chinese ? '正在下载更新…' : 'Downloading Update…'
  }
  if (phase === 'downloaded' && availableVersion) {
    return chinese ? `重启以安装 v${availableVersion}` : `Restart to Install v${availableVersion}`
  }
  if (phase === 'installing') {
    return chinese ? '正在安装更新…' : 'Installing Update…'
  }
  if (phase === 'restartRequired') {
    return chinese ? '查看已下载的安装包' : 'Show Downloaded Installer'
  }
  if (availableVersion) {
    return chinese ? `更新到 v${availableVersion}` : `Update to v${availableVersion}`
  }
  return chinese ? '检查更新…' : 'Check for Updates…'
}

export function toDesktopUpdatePresentation(state: {
  phase: UpdaterPhase
  info: { availableVersion: string } | null
  progress: { percent: number } | null
  failure?: 'check' | 'download' | 'install'
}): DesktopUpdatePresentation {
  switch (state.phase) {
    case 'checking':
      return { phase: 'checking' }
    case 'available':
      return { phase: 'available', version: state.info?.availableVersion }
    case 'downloading':
      return { phase: 'downloading', version: state.info?.availableVersion, percent: state.progress?.percent }
    case 'downloaded':
      return { phase: 'ready', version: state.info?.availableVersion }
    case 'installing':
    case 'restartRequired':
      return { phase: 'installing', version: state.info?.availableVersion }
    case 'error':
      return { phase: 'error', version: state.info?.availableVersion, failure: state.failure ?? 'check' }
    case 'idle':
    case 'upToDate':
    case 'unsupportedPlatform':
      return { phase: 'idle' }
  }
}
