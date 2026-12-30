import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CompanyPluginItem, DesiredState, PluginInstallPolicy, RequiredPlugin } from '@dsmatrix/protocol'
import { writeAtomic } from './atomic-file.ts'
import { hasBundledSeat, removeBundledSeat } from './bundled-seat.ts'
import { BUNDLED_PLUGIN_NAME, PLUGIN_MARKET_BUNDLE } from './patch-yaml.ts'
import {
  DESKTOP_PROFILE,
  profileDir,
  readManagedRequiredPlugins,
  readManagedSeededPlugins,
  writeManagedRequiredPlugins,
  writeManagedSeededPlugins,
  type TargetProfile,
} from './reconcile.ts'

export interface PluginPlan {
  install: Array<{ name: string; spec: string; policy?: PluginInstallPolicy }>
  remove: string[]
}

export type PluginFailureKind = 'not_found' | 'incompatible' | 'build_blocked' | 'network' | 'manifest' | 'unknown'

export interface PluginSyncFailure {
  name: string
  spec: string
  operation: 'install' | 'remove'
  kind: PluginFailureKind
  retryable: boolean
  stableKey: string
  message: string
}

export interface PluginSyncReport {
  problems: string[]
  failures: PluginSyncFailure[]
}

export interface LocalInstalledPluginState {
  declared?: string
  version?: string
  active: boolean
  bundledSeat?: boolean
}

interface ProfileManifest {
  dependencies?: Record<string, string>
  dsh?: { profile?: { bundles?: string[] } }
  [key: string]: unknown
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/

function comparePrerelease(a: string, b: string): number {
  const leftParts = a.split('.')
  const rightParts = b.split('.')
  const limit = Math.min(leftParts.length, rightParts.length)
  for (let index = 0; index < limit; index += 1) {
    const leftPart = leftParts[index] ?? ''
    const rightPart = rightParts[index] ?? ''
    if (leftPart === rightPart) continue
    const leftNum = /^\d+$/.test(leftPart)
    const rightNum = /^\d+$/.test(rightPart)
    if (leftNum && rightNum) return Number(leftPart) - Number(rightPart)
    if (leftNum !== rightNum) return leftNum ? -1 : 1
    return leftPart < rightPart ? -1 : 1
  }
  return leftParts.length - rightParts.length
}

export function compareSemver(a: string, b: string): number {
  const left = SEMVER_RE.exec(a.trim())
  const right = SEMVER_RE.exec(b.trim())
  if (left === null || right === null) return a.localeCompare(b)
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(left[index]) - Number(right[index])
    if (difference !== 0) return difference
  }
  if (left[4] === undefined || right[4] === undefined) {
    return left[4] === undefined ? (right[4] === undefined ? 0 : 1) : -1
  }
  return comparePrerelease(left[4], right[4])
}

function profileManifestPath(dshHome: string, targetProfile: TargetProfile): string {
  return join(profileDir(dshHome, targetProfile), 'package.json')
}

type ManifestReadResult =
  | { status: 'ok'; manifest: ProfileManifest }
  | { status: 'missing' }
  | { status: 'error'; detail: string }

function readProfileManifestState(dshHome: string, targetProfile: TargetProfile): ManifestReadResult {
  try {
    const parsed = JSON.parse(readFileSync(profileManifestPath(dshHome, targetProfile), 'utf8')) as ProfileManifest | null
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'error', detail: 'profile manifest is not a JSON object' }
    }
    return { status: 'ok', manifest: parsed }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' }
    return { status: 'error', detail: error instanceof Error ? error.message : String(error) }
  }
}

function writeProfileManifestAtomic(dshHome: string, targetProfile: TargetProfile, manifest: ProfileManifest): void {
  writeAtomic(profileManifestPath(dshHome, targetProfile), JSON.stringify(manifest, undefined, 2) + '\n', { mode: 0o600 })
}

function pruneOrphanBundle(dshHome: string, targetProfile: TargetProfile, name: string): boolean {
  const read = readProfileManifestState(dshHome, targetProfile)
  if (read.status === 'missing') return true
  if (read.status === 'error') return false
  const manifest = read.manifest
  const dependencies = manifest.dependencies ?? {}
  if (Object.hasOwn(dependencies, name)) return false
  const bundles = manifest.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || !bundles.includes(name)) return true
  manifest.dsh = {
    ...manifest.dsh,
    profile: { ...manifest.dsh?.profile, bundles: bundles.filter(entry => entry !== name) },
  }
  try {
    writeProfileManifestAtomic(dshHome, targetProfile, manifest)
    return true
  } catch {
    return false
  }
}

function installedVersion(dshHome: string, targetProfile: TargetProfile, name: string): string | undefined {
  try {
    const pkgPath = join(profileDir(dshHome, targetProfile), 'node_modules', ...name.split('/'), 'package.json')
    const manifest = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

function hasBundledSeatDir(dshHome: string, targetProfile: TargetProfile, name: string): boolean {
  return hasBundledSeat(profileDir(dshHome, targetProfile), name)
}

export function readLocalInstalledPlugins(
  dshHome: string,
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): Map<string, LocalInstalledPluginState> {
  const read = readProfileManifestState(dshHome, targetProfile)
  const manifest = read.status === 'ok' ? read.manifest : {}
  const dependencies = manifest.dependencies ?? {}
  const bundles = new Set(manifest.dsh?.profile?.bundles ?? [])
  const names = new Set<string>([...Object.keys(dependencies), ...bundles])
  if (hasBundledSeatDir(dshHome, targetProfile, BUNDLED_PLUGIN_NAME)) names.add(BUNDLED_PLUGIN_NAME)
  const out = new Map<string, LocalInstalledPluginState>()
  for (const name of names) {
    const declared = typeof dependencies[name] === 'string' ? dependencies[name] : undefined
    const version = installedVersion(dshHome, targetProfile, name)
    const bundledSeat = hasBundledSeatDir(dshHome, targetProfile, name)
    if (declared === undefined && version === undefined && !bundledSeat) continue
    out.set(name, {
      ...declared !== undefined && { declared },
      ...version !== undefined && { version },
      active: bundles.has(name),
      ...bundledSeat && { bundledSeat: true },
    })
  }
  return out
}

export function isPluginPolicySatisfied(
  plugin: { name: string; spec: string; policy?: PluginInstallPolicy },
  local: LocalInstalledPluginState | undefined,
): boolean {
  const policy = plugin.policy ?? 'exact'
  if (policy === 'manual') return local?.version !== undefined && local.active
  const hasOrigin = local?.declared !== undefined || local?.bundledSeat === true
  if (policy === 'seed') return hasOrigin && local?.version !== undefined && local.active
  const declared = local?.declared
  const installed = local?.version
  if (!hasOrigin || installed === undefined || local?.active !== true) return false
  const exactVersion = plugin.spec.startsWith(plugin.name + '@') ? plugin.spec.slice(plugin.name.length + 1) : undefined
  if (exactVersion === undefined) {
    if (declared === undefined) return false
    return declared === plugin.spec || declared.includes(plugin.spec.replace(/^git\+/, '').split('#')[1] ?? '\u0000')
  }
  return policy === 'min' ? compareSemver(installed, exactVersion) >= 0 : installed === exactVersion
}

export function automaticallyInstalledPlugins(state: DesiredState): RequiredPlugin[] {
  return (state.plugins?.required ?? []).filter(plugin => plugin.policy !== 'manual')
}

export function planPluginSync(
  state: DesiredState,
  dshHome: string,
  targetProfile: TargetProfile = DESKTOP_PROFILE,
): PluginPlan {
  const read = readProfileManifestState(dshHome, targetProfile)
  const manifest = read.status === 'ok' ? read.manifest : {}
  const dependencies = manifest.dependencies ?? {}
  const bundles = new Set(manifest.dsh?.profile?.bundles ?? [])
  const trackedRequired = readManagedRequiredPlugins(dshHome, targetProfile)
  const seeded = new Set(readManagedSeededPlugins(dshHome, targetProfile))
  const allRequiredNames = new Set((state.plugins?.required ?? []).map(plugin => plugin.name))
  const plan: PluginPlan = { install: [], remove: [] }
  for (const plugin of automaticallyInstalledPlugins(state)) {
    const declared = dependencies[plugin.name]
    const installed = installedVersion(dshHome, targetProfile, plugin.name)
    const bundledSeat = hasBundledSeatDir(dshHome, targetProfile, plugin.name)
    const satisfied = isPluginPolicySatisfied(plugin, {
      ...declared !== undefined && { declared },
      ...installed !== undefined && { version: installed },
      active: bundles.has(plugin.name),
      ...bundledSeat && { bundledSeat: true },
    })
    if (plugin.policy === 'seed') {
      if (!seeded.has(plugin.name) && !satisfied) plan.install.push(plugin)
      continue
    }
    if (!satisfied) plan.install.push(plugin)
  }
  const removals = new Set<string>()
  const blockedSet = blockedPluginNameSet(state)
  for (const name of blockedSet) removals.add(name)
  for (const name of trackedRequired) {
    if (!allRequiredNames.has(name)) removals.add(name)
  }
  for (const name of removals) {
    if (Object.hasOwn(dependencies, name) || bundles.has(name) || (blockedSet.has(name) && hasBundledSeatDir(dshHome, targetProfile, name))) {
      plan.remove.push(name)
    }
  }
  return plan
}

export type PluginCommandRunner = (args: string[], target?: { dshHome?: string }) => Promise<{ ok: boolean; output: string }>

export interface PluginSyncCopy {
  targetProfile?: TargetProfile
  chinese?(): boolean
  registries?: readonly string[]
  registriesForPlugin?: (name: string) => readonly string[] | undefined
  dshHome?: string
  blocked?: ReadonlySet<string>
  removeBundledSeat?: boolean
  manual?: boolean
  skipInstallNames?: ReadonlySet<string>
  skipRemoveNames?: ReadonlySet<string>
}

export function blockedPluginNameSet(state: DesiredState): ReadonlySet<string> {
  return new Set(state.plugins?.blocked ?? [])
}

export function pluginRegistries(state: DesiredState): string[] {
  const out: string[] = []
  for (const url of [state.plugins?.registry, ...(state.plugins?.fallbackRegistries ?? [])]) {
    if (typeof url === 'string' && url !== '' && !out.includes(url)) out.push(url)
  }
  return out
}

export function allowedRegistriesForPluginItem(
  item: Pick<CompanyPluginItem, 'sourceType' | 'registry'>,
  state: DesiredState | undefined,
): string[] {
  if (item.sourceType === 'hosted') {
    // Self-hosted packages must never fall back to public registries to prevent dependency confusion and misleading 404s.
    if (typeof item.registry === 'string' && item.registry !== '') return [item.registry]
    const marketRegistry = state?.plugins?.registry
    if (typeof marketRegistry === 'string' && marketRegistry.includes('/v1/market/')) return [marketRegistry]
    return []
  }
  const out: string[] = []
  if (typeof item.registry === 'string' && item.registry !== '') out.push(item.registry)
  if (state !== undefined) {
    for (const url of pluginRegistries(state)) {
      if (!out.includes(url)) out.push(url)
    }
  }
  return out
}

export function fallbackCompanyPluginItems(state: DesiredState | undefined): CompanyPluginItem[] {
  if (state === undefined) return []
  const blocked = new Set(state.plugins?.blocked ?? [])
  return (state.plugins?.required ?? [])
    .filter(entry => !blocked.has(entry.name))
    .map((entry) => {
      const exactVersion = entry.spec.startsWith(entry.name + '@') ? entry.spec.slice(entry.name.length + 1) : undefined
      const isGit = /^git\+/i.test(entry.spec)
      const version = exactVersion ?? (isGit ? (entry.spec.split('#')[1]?.split('&')[0]?.slice(0, 7) ?? '') : '')
      return {
        name: entry.name,
        title: entry.name,
        version,
        spec: entry.spec,
        distribution: entry.policy ?? 'exact',
        sourceType: isGit ? 'git' : 'npm',
      }
    })
}

export function protectedPluginRemovalReason(
  name: string,
  target: Pick<CompanyPluginItem, 'distribution'> | undefined,
  state: DesiredState | undefined,
  marketBundleName: string = PLUGIN_MARKET_BUNDLE,
): 'required' | 'market_policy' | undefined {
  const cachedReq = state?.plugins?.required?.find(item => item.name === name)
  const cachedEnforced = cachedReq !== undefined && (cachedReq.policy === undefined || cachedReq.policy === 'exact' || cachedReq.policy === 'min')
  if (cachedEnforced || target?.distribution === 'exact' || target?.distribution === 'min') {
    return 'required'
  }
  if ((state?.plugins?.indexes?.length ?? 0) > 0 && name === marketBundleName) {
    return 'market_policy'
  }
  return undefined
}

export function redactMarketTokens(text: string): string {
  return text.replace(/(\/v1\/market\/)[^/\s]+(\/)/g, '$1<redacted>$2')
}

function zh(copy: PluginSyncCopy, chineseText: string, englishText: string): string {
  return copy.chinese?.() === true ? chineseText : englishText
}

function explainPluginInstallFailure(
  spec: string,
  output: string,
  copy: PluginSyncCopy,
): { kind: PluginFailureKind; retryable: boolean; message: string } {
  const safeSpec = redactMarketTokens(spec)
  const safeOutput = redactMarketTokens(output)
  const tail = safeOutput.slice(-400)
  const isGit = /^git\+/i.test(spec)
  const manual = copy.manual === true
  if (isGit && /allowBuilds|prepare|ignored build scripts/i.test(safeOutput)) {
    return {
      kind: 'build_blocked',
      retryable: false,
      message: manual
        ? zh(copy,
          '无法安装 Git 插件（' + safeSpec + '）：构建脚本被 pnpm 拦截。（' + tail + '）',
          'Could not install Git plugin (' + safeSpec + '): build script blocked by pnpm. (' + tail + ')')
        : zh(copy,
          '无法安装组织要求的 Git 插件（' + safeSpec + '）：构建脚本被 pnpm 拦截。请联系管理员/IT 改用内部 npm 镜像或上传 .tgz 安装包。（' + tail + '）',
          'A Git plugin required by your organisation (' + safeSpec + ') could not be installed because its build script was blocked by pnpm. Contact your administrator/IT to use an internal npm mirror or upload a .tgz package. (' + tail + ')'),
    }
  }
  if (isGit && /Could not resolve|unable to access|Authentication failed|Permission denied|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fatal:/i.test(safeOutput)) {
    return {
      kind: 'network',
      retryable: true,
      message: manual
        ? zh(copy,
          '无法连接 Git 插件仓库（' + safeSpec + '），请检查网络或代理设置后重试。（' + tail + '）',
          'Could not reach the Git repository for plugin (' + safeSpec + '). Check your network or proxy and try again. (' + tail + ')')
        : zh(copy,
          '无法连接组织要求的 Git 插件仓库（' + safeSpec + '）。客户端会稍后重试；如在内网环境，请联系管理员/IT 改用内部 npm 镜像或上传 .tgz 安装包。（' + tail + '）',
          'Could not reach the Git repository for a required plugin (' + safeSpec + '). The client will retry; in an intranet environment, ask your administrator/IT to use an internal npm mirror or upload a .tgz package. (' + tail + ')'),
    }
  }
  if (/ERR_PNPM_FETCH_404|\bE404\b|404 Not Found/i.test(safeOutput)) {
    return {
      kind: 'not_found',
      retryable: false,
      message: manual
        ? zh(copy,
          '在配置的镜像源中未找到插件（' + safeSpec + '），请联系管理员/IT 检查包名、版本或镜像源配置。（' + tail + '）',
          'Plugin (' + safeSpec + ') was not found in the configured registry. Contact your administrator/IT to verify the package name, version, or registry. (' + tail + ')')
        : zh(copy,
          '在配置的镜像源中未找到组织要求的插件（' + safeSpec + '）。已暂停自动重试；请联系管理员/IT 检查包名、版本或镜像源配置后，在企业工作台点击「立即同步」或手动重试。（' + tail + '）',
          'A plugin required by your organisation (' + safeSpec + ') was not found in the configured registry. Automatic retries are paused; contact your administrator/IT to verify the package name, version, or registry, then use Sync Now or retry in Enterprise Workbench. (' + tail + ')'),
    }
  }
  if (/installation rejected|bundle activation rejected|\bincompatible\b/i.test(safeOutput)) {
    return {
      kind: 'incompatible',
      retryable: false,
      message: manual
        ? zh(copy,
          '无法安装插件（' + safeSpec + '）：插件与当前客户端运行时版本不兼容。（' + tail + '）',
          'Could not install plugin (' + safeSpec + '): incompatible with the current client runtime. (' + tail + ')')
        : zh(copy,
          '无法安装组织要求的插件（' + safeSpec + '）：插件与当前客户端运行时版本不兼容，已暂停自动重试；请联系管理员/IT。（' + tail + '）',
          'A plugin required by your organisation (' + safeSpec + ') is incompatible with the current runtime and automatic retries are paused; contact your administrator/IT. (' + tail + ')'),
    }
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ERR_PNPM_FETCH/i.test(safeOutput)) {
    return {
      kind: 'network',
      retryable: true,
      message: manual
        ? zh(copy,
          '无法连接插件镜像源，未能安装插件（' + safeSpec + '），请检查网络或 VPN 后重试。（' + tail + '）',
          'Could not reach the plugin registry to install (' + safeSpec + '). Check your network or VPN and try again. (' + tail + ')')
        : zh(copy,
          '无法连接插件镜像源，未能安装组织要求的插件（' + safeSpec + '）。客户端会稍后重试；请检查内网/VPN 或联系管理员/IT。（' + tail + '）',
          'Could not reach the plugin registry while installing a required plugin (' + safeSpec + '). The client will retry; check your network/VPN or contact your administrator/IT. (' + tail + ')'),
    }
  }
  return {
    kind: 'unknown',
    retryable: true,
    message: manual
      ? zh(copy,
        '安装插件失败（' + safeSpec + '）：' + tail,
        'Could not install plugin (' + safeSpec + '): ' + tail)
      : zh(copy,
        '无法安装组织要求的插件（' + safeSpec + '）。客户端会稍后重试；如果仍然失败，请联系管理员/IT。（could not install ' + safeSpec + ': ' + tail + '）',
        'A plugin required by your organisation could not be installed (' + safeSpec + '). The client will retry; if this keeps happening, contact your administrator/IT. (could not install ' + safeSpec + ': ' + tail + ')'),
  }
}

export interface PluginSyncOutcome {
  problems: string[]
  failures: PluginSyncFailure[]
  failedRemovals: ReadonlySet<string>
  failedInstalls: ReadonlySet<string>
}

async function runInstallCommand(
  spec: string,
  run: PluginCommandRunner,
  copy: PluginSyncCopy,
): Promise<{ ok: boolean; output: string }> {
  const targetProfile = copy.targetProfile ?? DESKTOP_PROFILE
  const registries = copy.registries ?? []
  const runTarget = copy.dshHome === undefined ? undefined : { dshHome: copy.dshHome }
  if (registries.length === 0) {
    return run(['plugin', '--profile', targetProfile, 'add', spec], runTarget)
  }
  let firstFailure: { ok: boolean; output: string } | undefined
  let firstRetryableFailure: { ok: boolean; output: string } | undefined
  let lastResult: { ok: boolean; output: string } = { ok: false, output: '' }
  for (const registry of registries) {
    lastResult = await run(['plugin', '--profile', targetProfile, 'add', spec, '--registry=' + registry], runTarget)
    if (lastResult.ok) return lastResult
    if (firstFailure === undefined) firstFailure = lastResult
    const explained = explainPluginInstallFailure(spec, lastResult.output, copy)
    if (explained.kind === 'incompatible' || explained.kind === 'build_blocked') {
      return lastResult
    }
    if (firstRetryableFailure === undefined && explained.retryable) {
      firstRetryableFailure = lastResult
    }
  }
  return firstRetryableFailure ?? firstFailure ?? lastResult
}

async function executePluginSync(plan: PluginPlan, run: PluginCommandRunner, copy: PluginSyncCopy = {}): Promise<PluginSyncOutcome> {
  const targetProfile = copy.targetProfile ?? DESKTOP_PROFILE
  const problems: string[] = []
  const failures: PluginSyncFailure[] = []
  const failedRemovals = new Set<string>()
  const failedInstalls = new Set<string>()
  const registries = copy.registries ?? []
  const blocked = copy.blocked
  const runTarget = copy.dshHome === undefined ? undefined : { dshHome: copy.dshHome }
  for (const name of plan.remove) {
    if (copy.dshHome !== undefined) {
      const read = readProfileManifestState(copy.dshHome, targetProfile)
      if (read.status === 'error') {
        failedRemovals.add(name)
        const message = zh(copy,
          '无法读取 ' + targetProfile + ' Profile 清单，未能移除插件（' + name + '）。客户端会稍后重试；如果仍然失败，请联系管理员/IT。（' + read.detail + '）',
          'Could not read the ' + targetProfile + ' profile manifest while removing plugin (' + name + '). The client will retry; if this keeps happening, contact your administrator/IT. (' + read.detail + ')')
        problems.push(message)
        failures.push({ name, spec: name, operation: 'remove', kind: 'manifest', retryable: true, stableKey: 'remove:' + name + ':manifest', message })
        continue
      }
      if (read.status === 'missing') continue
      if (!Object.hasOwn(read.manifest.dependencies ?? {}, name)) {
        if (!pruneOrphanBundle(copy.dshHome, targetProfile, name)) {
          failedRemovals.add(name)
          const message = zh(copy,
            '无法移除残留插件配置（' + name + '）。客户端会稍后重试；如果仍然失败，请联系管理员/IT。',
            'Could not remove leftover plugin entry (' + name + '). The client will retry; if this keeps happening, contact your administrator/IT.')
          problems.push(message)
          failures.push({ name, spec: name, operation: 'remove', kind: 'manifest', retryable: true, stableKey: 'remove:' + name + ':orphan', message })
        }
        const shouldRemoveSeat = copy.removeBundledSeat === true || blocked === undefined || blocked.has(name)
        if (shouldRemoveSeat && hasBundledSeatDir(copy.dshHome, targetProfile, name)) {
          try {
            await removeBundledSeat(profileDir(copy.dshHome, targetProfile), name)
          } catch {
            failedRemovals.add(name)
            const message = copy.manual === true
              ? zh(copy,
                '无法移除内置插件副本（' + name + '），请稍后重试。',
                'Could not remove bundled plugin copy (' + name + '). Please try again.')
              : zh(copy,
                '无法移除组织禁用的内置插件（' + name + '）。客户端会稍后重试；如果仍然失败，请联系管理员/IT。',
                'Could not remove the bundled plugin blocked by your organisation (' + name + '). The client will retry; if this keeps happening, contact your administrator/IT.')
            problems.push(message)
            failures.push({ name, spec: name, operation: 'remove', kind: 'manifest', retryable: true, stableKey: 'remove:' + name + ':seat', message })
          }
        }
        continue
      }
    }
    const args = ['plugin', '--profile', targetProfile, 'remove', name]
    if (registries[0] !== undefined) args.push('--config.registry=' + registries[0])
    const result = await run(args, runTarget)
    if (!result.ok) {
      failedRemovals.add(name)
      const tail = redactMarketTokens(result.output).slice(-400)
      const isBlocked = blocked === undefined || blocked.has(name)
      const message = copy.manual === true
        ? zh(copy,
          '无法卸载插件（' + name + '）。（' + tail + '）',
          'Could not uninstall plugin (' + name + '). (' + tail + ')')
        : isBlocked
          ? zh(copy,
            '无法移除组织禁用的插件（' + name + '）。客户端会稍后重试；如果仍然失败，请联系管理员/IT。（could not remove blocked plugins: ' + tail + '）',
            'The plugins blocked by your organisation could not be removed (' + name + '). The client will retry; if this keeps happening, contact your administrator/IT. (could not remove blocked plugins: ' + tail + ')')
          : zh(copy,
            '无法移除组织已取消的必装插件（' + name + '）。客户端会稍后重试；如果仍然失败，请联系管理员/IT。（could not remove withdrawn required plugin: ' + tail + '）',
            'A plugin no longer required by your organisation could not be removed (' + name + '). The client will retry; if this keeps happening, contact your administrator/IT. (could not remove withdrawn required plugin: ' + tail + ')')
      problems.push(message)
      failures.push({ name, spec: name, operation: 'remove', kind: 'unknown', retryable: true, stableKey: 'remove:' + name, message })
    } else if (copy.dshHome !== undefined && !pruneOrphanBundle(copy.dshHome, targetProfile, name)) {
      failedRemovals.add(name)
      const message = zh(copy,
        '无法清理已卸载插件的残留配置（' + name + '）。客户端会稍后重试；如果仍然失败，请联系管理员/IT。',
        'Could not clean up leftover configuration for removed plugin (' + name + '). The client will retry; if this keeps happening, contact your administrator/IT.')
      problems.push(message)
      failures.push({ name, spec: name, operation: 'remove', kind: 'manifest', retryable: true, stableKey: 'remove:' + name + ':cleanup', message })
    }
  }
  for (const plugin of plan.install) {
    const itemRegistries = copy.registriesForPlugin?.(plugin.name)
    const installCopy = itemRegistries !== undefined ? { ...copy, registries: itemRegistries } : copy
    const result = await runInstallCommand(plugin.spec, run, installCopy)
    if (!result.ok) {
      failedInstalls.add(plugin.name)
      const explained = explainPluginInstallFailure(plugin.spec, result.output, copy)
      problems.push(explained.message)
      failures.push({
        name: plugin.name,
        spec: plugin.spec,
        operation: 'install',
        kind: explained.kind,
        retryable: explained.retryable,
        stableKey: 'install:' + plugin.spec + ':' + explained.kind,
        message: explained.message,
      })
    }
  }
  return { problems, failures, failedRemovals, failedInstalls }
}

export async function runPluginSync(plan: PluginPlan, run: PluginCommandRunner, copy: PluginSyncCopy = {}): Promise<string[]> {
  return (await executePluginSync(plan, run, copy)).problems
}

export async function syncManagedPluginsDetailed(
  state: DesiredState,
  dshHome: string,
  run: PluginCommandRunner,
  copy: Omit<PluginSyncCopy, 'dshHome' | 'blocked'> = {},
): Promise<PluginSyncReport> {
  const targetProfile = copy.targetProfile ?? DESKTOP_PROFILE
  const before = readProfileManifestState(dshHome, targetProfile)
  if (before.status === 'error') {
    const message = zh(copy,
      '无法读取 ' + targetProfile + ' Profile 清单，暂未同步组织插件。客户端会稍后重试；如果仍然失败，请联系管理员/IT。（' + before.detail + '）',
      'Could not read the ' + targetProfile + ' profile manifest, so organisation plugins were not synced. The client will retry; if this keeps happening, contact your administrator/IT. (' + before.detail + ')')
    return {
      problems: [message],
      failures: [{
        name: '',
        spec: '',
        operation: 'install',
        kind: 'manifest',
        retryable: true,
        stableKey: 'manifest:before',
        message,
      }],
    }
  }
  const rawPlan = planPluginSync(state, dshHome, targetProfile)
  const plan: PluginPlan = {
    install: copy.skipInstallNames === undefined ? rawPlan.install : rawPlan.install.filter(item => !copy.skipInstallNames?.has(item.name)),
    remove: copy.skipRemoveNames === undefined ? rawPlan.remove : rawPlan.remove.filter(name => !copy.skipRemoveNames?.has(name)),
  }
  const blocked = blockedPluginNameSet(state)
  const outcome = await executePluginSync(plan, run, {
    ...copy,
    targetProfile,
    registries: copy.registries ?? pluginRegistries(state),
    dshHome,
    blocked,
  })
  const previousTracked = readManagedRequiredPlugins(dshHome, targetProfile)
  const previousSeeded = readManagedSeededPlugins(dshHome, targetProfile)
  const enforcedNames = (state.plugins?.required ?? [])
    .filter(plugin => {
      const policy = plugin.policy ?? 'exact'
      return policy === 'exact' || policy === 'min'
    })
    .map(plugin => plugin.name)
  const seededPolicyNames = (state.plugins?.required ?? [])
    .filter(plugin => plugin.policy === 'seed')
    .map(plugin => plugin.name)
  const plannedSeedInstalls = new Set(plan.install.filter(p => p.policy === 'seed').map(p => p.name))
  const after = readProfileManifestState(dshHome, targetProfile)
  if (after.status === 'error') {
    const preserved = new Set(previousTracked)
    for (const name of enforcedNames) {
      if (!outcome.failedInstalls.has(name) && copy.skipInstallNames?.has(name) !== true) preserved.add(name)
    }
    writeManagedRequiredPlugins(dshHome, [...preserved], targetProfile)
    const preservedSeeded = new Set(previousSeeded.filter(name => !blocked.has(name) || outcome.failedRemovals.has(name) || copy.skipRemoveNames?.has(name) === true))
    for (const name of seededPolicyNames) {
      if (plannedSeedInstalls.has(name) && !outcome.failedInstalls.has(name)) preservedSeeded.add(name)
    }
    writeManagedSeededPlugins(dshHome, [...preservedSeeded], targetProfile)
    const message = zh(copy,
      '同步后无法读取 ' + targetProfile + ' Profile 清单，已保留插件台账等待下次重试。（' + after.detail + '）',
      'Could not read the ' + targetProfile + ' profile manifest after plugin sync; keeping the plugin ledger for the next retry. (' + after.detail + ')')
    return {
      problems: [...outcome.problems, message],
      failures: [
        ...outcome.failures,
        {
          name: '',
          spec: '',
          operation: 'install',
          kind: 'manifest',
          retryable: true,
          stableKey: 'manifest:after',
          message,
        },
      ],
    }
  }
  const dependencies = after.status === 'ok' ? (after.manifest.dependencies ?? {}) : {}
  const bundles = new Set(after.status === 'ok' ? (after.manifest.dsh?.profile?.bundles ?? []) : [])
  const nextTracked = new Set<string>()
  for (const name of enforcedNames) {
    if ((!outcome.failedInstalls.has(name) && copy.skipInstallNames?.has(name) !== true) || Object.hasOwn(dependencies, name) || bundles.has(name) || hasBundledSeatDir(dshHome, targetProfile, name)) {
      nextTracked.add(name)
    }
  }
  for (const name of previousTracked) {
    if (!nextTracked.has(name) && (outcome.failedRemovals.has(name) || copy.skipRemoveNames?.has(name) === true)) {
      nextTracked.add(name)
    }
  }
  writeManagedRequiredPlugins(dshHome, [...nextTracked], targetProfile)
  const nextSeeded = new Set<string>()
  for (const name of previousSeeded) {
    if (!blocked.has(name) || outcome.failedRemovals.has(name) || copy.skipRemoveNames?.has(name) === true) {
      nextSeeded.add(name)
    }
  }
  for (const name of seededPolicyNames) {
    if ((Object.hasOwn(dependencies, name) || hasBundledSeatDir(dshHome, targetProfile, name)) && installedVersion(dshHome, targetProfile, name) !== undefined && bundles.has(name)) {
      nextSeeded.add(name)
    }
  }
  writeManagedSeededPlugins(dshHome, [...nextSeeded], targetProfile)
  return { problems: outcome.problems, failures: outcome.failures }
}

export async function syncManagedPlugins(
  state: DesiredState,
  dshHome: string,
  run: PluginCommandRunner,
  copy: Omit<PluginSyncCopy, 'dshHome' | 'blocked'> = {},
): Promise<string[]> {
  return (await syncManagedPluginsDetailed(state, dshHome, run, copy)).problems
}

export async function installSinglePlugin(
  plugin: { name: string; spec: string; markSeeded?: boolean; trackRequired?: boolean },
  dshHome: string,
  run: PluginCommandRunner,
  copy: Omit<PluginSyncCopy, 'dshHome' | 'blocked'> = {},
): Promise<{ ok: boolean; version?: string; failure?: PluginSyncFailure }> {
  const targetProfile = copy.targetProfile ?? DESKTOP_PROFILE
  const effectiveCopy: PluginSyncCopy = { manual: true, ...copy, targetProfile, dshHome }
  const result = await runInstallCommand(plugin.spec, run, effectiveCopy)
  if (!result.ok) {
    const explained = explainPluginInstallFailure(plugin.spec, result.output, effectiveCopy)
    return {
      ok: false,
      failure: {
        name: plugin.name,
        spec: plugin.spec,
        operation: 'install',
        kind: explained.kind,
        retryable: explained.retryable,
        stableKey: 'install:' + plugin.spec + ':' + explained.kind,
        message: explained.message,
      },
    }
  }
  if (plugin.markSeeded === true) {
    const seeded = readManagedSeededPlugins(dshHome, targetProfile)
    if (!seeded.includes(plugin.name)) writeManagedSeededPlugins(dshHome, [...seeded, plugin.name], targetProfile)
  }
  if (plugin.trackRequired === true) {
    const tracked = readManagedRequiredPlugins(dshHome, targetProfile)
    if (!tracked.includes(plugin.name)) writeManagedRequiredPlugins(dshHome, [...tracked, plugin.name], targetProfile)
  }
  const version = installedVersion(dshHome, targetProfile, plugin.name)
  return { ok: true, ...version !== undefined && { version } }
}

export async function removeSinglePlugin(
  name: string,
  dshHome: string,
  run: PluginCommandRunner,
  copy: Omit<PluginSyncCopy, 'dshHome' | 'blocked'> = {},
): Promise<{ ok: boolean; failure?: PluginSyncFailure }> {
  const targetProfile = copy.targetProfile ?? DESKTOP_PROFILE
  const outcome = await executePluginSync({ install: [], remove: [name] }, run, {
    manual: true,
    ...copy,
    targetProfile,
    dshHome,
    blocked: new Set(),
    removeBundledSeat: true,
  })
  if (outcome.failures.length > 0) {
    return { ok: false, failure: outcome.failures[0] }
  }
  const tracked = readManagedRequiredPlugins(dshHome, targetProfile)
  if (tracked.includes(name)) {
    writeManagedRequiredPlugins(dshHome, tracked.filter(entry => entry !== name), targetProfile)
  }
  return { ok: true }
}

export async function removeManagedPlugins(
  dshHome: string,
  run: PluginCommandRunner,
  copy: Omit<PluginSyncCopy, 'dshHome' | 'blocked'> = {},
): Promise<string[]> {
  const targetProfile = copy.targetProfile ?? DESKTOP_PROFILE
  const tracked = readManagedRequiredPlugins(dshHome, targetProfile)
  if (tracked.length === 0) {
    writeManagedSeededPlugins(dshHome, [], targetProfile)
    return []
  }
  const read = readProfileManifestState(dshHome, targetProfile)
  if (read.status === 'error') {
    return [zh(copy,
      '无法读取 ' + targetProfile + ' Profile 清单，未能卸载企业必装插件。请稍后重试或联系管理员/IT。（' + read.detail + '）',
      'Could not read the ' + targetProfile + ' profile manifest while removing required organisation plugins. Retry later or contact your administrator/IT. (' + read.detail + ')')]
  }
  if (read.status === 'missing') {
    writeManagedRequiredPlugins(dshHome, [], targetProfile)
    writeManagedSeededPlugins(dshHome, [], targetProfile)
    return []
  }
  const dependencies = read.manifest.dependencies ?? {}
  const bundles = new Set(read.manifest.dsh?.profile?.bundles ?? [])
  const remove = tracked.filter(name => Object.hasOwn(dependencies, name) || bundles.has(name))
  if (remove.length === 0) {
    writeManagedRequiredPlugins(dshHome, [], targetProfile)
    writeManagedSeededPlugins(dshHome, [], targetProfile)
    return []
  }
  const outcome = await executePluginSync({ install: [], remove }, run, { ...copy, targetProfile, dshHome, blocked: new Set() })
  writeManagedRequiredPlugins(dshHome, tracked.filter(name => outcome.failedRemovals.has(name)), targetProfile)
  writeManagedSeededPlugins(dshHome, [], targetProfile)
  return outcome.problems
}
