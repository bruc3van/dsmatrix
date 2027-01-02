import { execFile, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { promisify } from 'node:util'
import { dump } from 'js-yaml'
import {
  AGENT_RUNTIME_PLATFORMS,
  isSignedDocument,
  type AgentRuntimePackageSpec,
  type AgentRuntimePlatform,
  type AgentRuntimePolicy,
  type AgentRuntimePythonMode,
  type DeviceAgentRuntimeReport,
} from '@dsmatrix/protocol'
import { writeAtomicFile } from '../atomic-file.ts'
import { resolvePythonExecutable, sanitizeSubprocessEnv } from './env-utils.ts'

export { resolvePythonExecutable, sanitizeSubprocessEnv } from './env-utils.ts'
export {
  assertSafeArchiveEntries,
  assertSafeArchiveMetadata,
  assertSafeExtractedTree,
  assertSafeExtractedTreeAsync,
  inspectZipArchiveMetadata,
  installEnterpriseCustomRuntime,
  isZipArchiveUrl,
  type ArchiveEntryMetadata,
} from './custom-install.ts'

const execFileAsync = promisify(execFile)

export type LocalPythonProbe =
  | { readonly kind: 'found'; readonly version: string; readonly path: string }
  | { readonly kind: 'placeholder' }
  | { readonly kind: 'none' }

export interface PrimaryRuntimeInfo {
  readonly desktopVersion: string
  readonly platform: string
  readonly arch: string
  readonly python: string
  readonly node?: string
  readonly pnpm?: string
  readonly pythonPackages: Readonly<Record<string, string>>
}

export interface LegacyRuntimeCleanupState {
  readonly legacyDir: string
  readonly present: boolean
}

export interface AgentRuntimeState {
  readonly primaryRuntimeDir: string
  readonly effectivePrimaryRuntime: string
  readonly pythonExecutable: string
  readonly bundledReady: boolean
  readonly pythonVersion?: string
  readonly mode: AgentRuntimePythonMode
  readonly customVersion?: string
  readonly packages: Readonly<Record<string, string>>
  readonly legacyCleanup: LegacyRuntimeCleanupState
}

export type OfficeLibrariesStatus = 'ready' | 'partial' | 'unavailable' | 'unknown'

export interface CachedLocalPythonObservation {
  readonly pathKey: string
  readonly runtimeDir: string
  readonly probe: LocalPythonProbe
  readonly officeReady?: boolean
  readonly officeCapabilities?: LocalOfficeCapabilities
  readonly externallyManaged?: boolean
}

function normalizePythonPackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, '-')
}

export function bundledOfficeCapabilities(state: AgentRuntimeState): LocalOfficeCapabilities {
  if (!state.bundledReady) return EMPTY_OFFICE_CAPABILITIES
  const installed = new Set(Object.keys(state.packages).map(normalizePythonPackageName))
  return {
    word: installed.has('python-docx'),
    excel: installed.has('openpyxl'),
    ppt: installed.has('python-pptx'),
    pdf: installed.has('pdfplumber'),
    data: installed.has('pandas'),
  }
}

export function hasBundledOfficeLibraries(state: AgentRuntimeState): boolean {
  return summarizeOfficeLibraries(bundledOfficeCapabilities(state)) === 'ready'
}

export function computeTargetEffectivePython(
  state: AgentRuntimeState,
  localPython: LocalPythonProbe | undefined,
): 'bundled' | 'local' | 'missing' {
  if (state.mode === 'local-first' && localPython?.kind === 'found') return 'local'
  return state.bundledReady ? 'bundled' : 'missing'
}

export function isAgentRuntimeRestartNeeded(options: {
  readonly state: AgentRuntimeState | undefined
  readonly localPython: LocalPythonProbe | undefined
  readonly activeHostEffectivePython: 'bundled' | 'local' | 'missing' | undefined
  readonly activeHostPrimaryRuntimeDir: string | undefined
  readonly activeHostBundledOfficeAvailable?: boolean
}): boolean {
  const { state, localPython, activeHostEffectivePython, activeHostPrimaryRuntimeDir } = options
  if (state === undefined || activeHostEffectivePython === undefined) return false
  const nextEffective = computeTargetEffectivePython(state, localPython)
  if (nextEffective !== activeHostEffectivePython) return true
  if (activeHostPrimaryRuntimeDir !== undefined && state.effectivePrimaryRuntime !== activeHostPrimaryRuntimeDir) return true
  if (
    options.activeHostBundledOfficeAvailable !== undefined
    && hasBundledOfficeLibraries(state) !== options.activeHostBundledOfficeAvailable
  ) return true
  return false
}

function normalizeManifestPlatform(rawPlatform: string, rawArch: unknown): { platform: string; arch: string } {
  const explicitArch = typeof rawArch === 'string' && rawArch.trim() !== '' ? rawArch.trim() : undefined
  if (rawPlatform === 'win-x64') return { platform: 'win32', arch: explicitArch ?? 'x64' }
  if (rawPlatform === 'mac-arm64') return { platform: 'darwin', arch: explicitArch ?? 'arm64' }
  if (rawPlatform === 'mac-x64') return { platform: 'darwin', arch: explicitArch ?? 'x64' }
  if (rawPlatform === 'linux-x64') return { platform: 'linux', arch: explicitArch ?? 'x64' }
  return { platform: rawPlatform, arch: explicitArch ?? process.arch }
}

export function readPrimaryRuntimeInfo(runtimeDir: string): PrimaryRuntimeInfo | undefined {
  const manifestPath = join(runtimeDir, 'runtime.json')
  if (!existsSync(manifestPath)) return undefined
  try {
    const rawDoc: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const unwrapped = isSignedDocument(rawDoc) ? rawDoc.payload : rawDoc
    if (unwrapped === null || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) return undefined
    const parsed = unwrapped as Partial<PrimaryRuntimeInfo> & { runtimeVersion?: unknown; pythonVersion?: unknown }
    const python = typeof parsed.python === 'string' && parsed.python.trim() !== ''
      ? parsed.python.trim()
      : (typeof parsed.pythonVersion === 'string' && parsed.pythonVersion.trim() !== '' ? parsed.pythonVersion.trim() : undefined)
    if (python === undefined || typeof parsed.platform !== 'string' || parsed.platform.trim() === '') return undefined
    const { platform, arch } = normalizeManifestPlatform(parsed.platform.trim(), parsed.arch)
    const desktopVersion = typeof parsed.desktopVersion === 'string' && parsed.desktopVersion.trim() !== ''
      ? parsed.desktopVersion.trim()
      : (typeof parsed.runtimeVersion === 'string' && parsed.runtimeVersion.trim() !== '' ? parsed.runtimeVersion.trim() : '0.0.0')
    return {
      desktopVersion,
      platform,
      arch,
      python,
      node: typeof parsed.node === 'string' ? parsed.node : undefined,
      pnpm: typeof parsed.pnpm === 'string' ? parsed.pnpm : undefined,
      pythonPackages: parsed.pythonPackages && typeof parsed.pythonPackages === 'object' ? parsed.pythonPackages : {},
    }
  } catch {
    return undefined
  }
}

export function resolvePythonBinDirs(runtimeDir: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') {
    const pyDir = join(runtimeDir, 'dependencies', 'python')
    const scriptsDir = join(pyDir, 'Scripts')
    return existsSync(scriptsDir) ? [pyDir, scriptsDir] : [pyDir]
  }
  return [join(runtimeDir, 'dependencies', 'python', 'bin')]
}

function stripPathQuotes(value: string, platform: NodeJS.Platform): string {
  const trimmed = value.trim()
  if (platform === 'win32' && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function readPathEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return env['PATH'] ?? ''
  let fallback = ''
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== 'PATH' || typeof value !== 'string') continue
    if (value.trim() !== '') return value
    fallback = value
  }
  return fallback
}

function normalizePathEntry(dir: string, platform: NodeJS.Platform): string {
  const unquoted = stripPathQuotes(dir, platform)
  if (platform === 'win32') return unquoted.replaceAll('/', '\\').replace(/[\\/]+$/, '').toLowerCase()
  return unquoted.replace(/\/+$/, '')
}

function rewritePathEntries(
  env: NodeJS.ProcessEnv,
  entries: readonly string[],
  placement: 'prepend' | 'append' | 'remove',
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env }
  const cleanEntries = entries.map((entry) => stripPathQuotes(entry, platform)).filter((entry) => entry !== '')
  if (cleanEntries.length === 0) return next

  const sep = platform === 'win32' ? ';' : ':'
  let pathKey = 'PATH'
  let hasAnyKey = false
  let hasNonEmptyKey = false
  const rawSegments: string[] = []
  for (const [key, value] of Object.entries(next)) {
    const matches = platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH'
    if (!matches) continue
    hasAnyKey = true
    if (typeof value === 'string') {
      if (value.trim() !== '') {
        rawSegments.push(value)
        if (!hasNonEmptyKey) {
          pathKey = key
          hasNonEmptyKey = true
        }
      } else if (!hasNonEmptyKey) {
        pathKey = key
      }
    }
    Reflect.deleteProperty(next, key)
  }

  if (placement === 'remove' && !hasAnyKey) return next

  const entrySet = new Set(cleanEntries.map((entry) => normalizePathEntry(entry, platform)))
  const seen = new Set<string>()
  const existing: string[] = []
  for (const segment of rawSegments.join(sep).split(sep)) {
    const cleaned = stripPathQuotes(segment, platform)
    if (cleaned === '') continue
    const norm = normalizePathEntry(cleaned, platform)
    if (entrySet.has(norm) || seen.has(norm)) continue
    seen.add(norm)
    existing.push(cleaned)
  }

  const combined = placement === 'prepend'
    ? [...cleanEntries, ...existing]
    : placement === 'append'
      ? [...existing, ...cleanEntries]
      : existing
  next[pathKey] = combined.join(sep)
  return next
}

export function applyPathEntries(
  env: NodeJS.ProcessEnv,
  entries: readonly string[],
  placement: 'prepend' | 'append',
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return rewritePathEntries(env, entries, placement, platform)
}

export function removePathEntries(
  env: NodeJS.ProcessEnv,
  entries: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return rewritePathEntries(env, entries, 'remove', platform)
}

function isWindowsAppsDir(dir: string): boolean {
  return dir.toLowerCase().split(/[\\/]/).includes('windowsapps')
}

function isUsableWindowsPython(candidate: string): 'ok' | 'placeholder' | 'skip' {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(candidate)
  } catch {
    return 'skip'
  }
  if (stat.isSymbolicLink()) {
    try {
      const resolved = realpathSync(candidate)
      if (isWindowsAppsDir(dirname(resolved))) return 'placeholder'
      const targetStat = statSync(resolved)
      return targetStat.isFile() && targetStat.size > 0 ? 'ok' : 'placeholder'
    } catch {
      return 'placeholder'
    }
  }
  if (stat.size === 0) return 'placeholder'
  return stat.isFile() ? 'ok' : 'skip'
}

function resolvePosixSymlinkChain(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    let cur = targetPath
    for (let depth = 0; depth < 8; depth++) {
      try {
        const stat = lstatSync(cur)
        if (!stat.isSymbolicLink()) return cur
        const link = readlinkSync(cur)
        cur = link.startsWith('/') ? link : posix.resolve(posix.dirname(cur), link)
      } catch {
        return cur
      }
    }
    return cur
  }
}

export function detectLocalPython(options: {
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  excludeDirs?: readonly string[]
}): LocalPythonProbe {
  const platform = options.platform ?? process.platform
  const pathVar = readPathEnv(options.env, platform)
  if (pathVar.trim() === '') return { kind: 'none' }

  const sep = platform === 'win32' ? ';' : ':'
  const excluded = new Set((options.excludeDirs ?? []).map((dir) => normalizePathEntry(dir, platform)))
  const probeEnv = sanitizeSubprocessEnv(removePathEntries(options.env, options.excludeDirs ?? [], platform))
  const names = platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3']
  const dirs = pathVar.split(sep).map((dir) => stripPathQuotes(dir, platform)).filter((dir) => dir !== '')
  let sawPlaceholder = false
  let cltChecked: boolean | undefined

  const hasMacClt = (): boolean => {
    if (cltChecked !== undefined) return cltChecked
    try {
      const res = spawnSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 2_000, windowsHide: true })
      cltChecked = res.status === 0 && res.stdout.trim() !== ''
    } catch {
      cltChecked = false
    }
    return cltChecked
  }

  for (const dir of dirs) {
    if (excluded.has(normalizePathEntry(dir, platform))) continue
    if (platform === 'win32' && isWindowsAppsDir(dir)) {
      for (const name of names) {
        if (existsSync(join(dir, name))) sawPlaceholder = true
      }
      continue
    }

    for (const name of names) {
      const candidate = join(dir, name)
      if (!existsSync(candidate)) continue

      if (platform === 'win32') {
        const status = isUsableWindowsPython(candidate)
        if (status === 'placeholder') {
          sawPlaceholder = true
          continue
        }
        if (status === 'skip') continue
      } else {
        let stat: ReturnType<typeof lstatSync>
        try {
          stat = lstatSync(candidate)
        } catch {
          continue
        }
        if (!stat.isFile() && !stat.isSymbolicLink()) continue
        if (platform === 'darwin') {
          const resolved = candidate === '/usr/bin/python3' ? candidate : resolvePosixSymlinkChain(candidate)
          if (resolved === '/usr/bin/python3' && !hasMacClt()) {
            sawPlaceholder = true
            continue
          }
        }
      }

      try {
        const probe = spawnSync(candidate, ['-c', 'import sys;print(*sys.version_info[:3])'], {
          env: probeEnv,
          encoding: 'utf8',
          timeout: 3_000,
          windowsHide: true,
        })
        if (probe.status !== 0 || probe.error !== undefined) continue
        const parts = probe.stdout.trim().split(/\s+/).map(Number)
        const major = parts[0] ?? 0
        const minor = parts[1] ?? 0
        const patch = parts[2] ?? 0
        if (!Number.isInteger(major) || !Number.isInteger(minor)) continue
        if (major > 3 || (major === 3 && minor >= 10)) {
          return {
            kind: 'found',
            version: `${String(major)}.${String(minor)}.${String(Number.isInteger(patch) ? patch : 0)}`,
            path: candidate,
          }
        }
      } catch {
        // Ignore non-working candidates on PATH.
      }
    }
  }

  return sawPlaceholder ? { kind: 'placeholder' } : { kind: 'none' }
}

export interface LocalOfficeCapabilities {
  readonly word: boolean
  readonly excel: boolean
  readonly ppt: boolean
  readonly pdf: boolean
  readonly data: boolean
}

export interface LocalOfficeProbeDetails {
  readonly capabilities: LocalOfficeCapabilities
  readonly externallyManaged: boolean
}

const EMPTY_OFFICE_CAPABILITIES: LocalOfficeCapabilities = {
  word: false,
  excel: false,
  ppt: false,
  pdf: false,
  data: false,
}

const EMPTY_OFFICE_PROBE_DETAILS: LocalOfficeProbeDetails = {
  capabilities: EMPTY_OFFICE_CAPABILITIES,
  externallyManaged: false,
}

const LOCAL_OFFICE_PROBE_SCRIPT =
  "import importlib.util as u, os, sys, sysconfig; print('DSMATRIX_CAPS:' + ','.join('1' if u.find_spec(m) else '0' for m in ('docx','openpyxl','pptx','pdfplumber','pandas'))); stdlib = sysconfig.get_path('stdlib') or ''; in_venv = sys.prefix != sys.base_prefix or hasattr(sys, 'real_prefix'); print('DSMATRIX_PEP668:' + ('1' if (not in_venv) and stdlib and os.path.exists(os.path.join(stdlib, 'EXTERNALLY-MANAGED')) else '0'))"

export function summarizeOfficeLibraries(caps: LocalOfficeCapabilities): 'ready' | 'partial' | 'unavailable' {
  const flags = [caps.word, caps.excel, caps.ppt, caps.pdf, caps.data]
  if (flags.every(Boolean)) return 'ready'
  if (flags.some(Boolean)) return 'partial'
  return 'unavailable'
}

function parseLocalOfficeProbeStdout(stdout: string): LocalOfficeProbeDetails {
  const lines = stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).reverse()
  const prefixed = lines.find(line => line.startsWith('DSMATRIX_CAPS:'))
  const payload = prefixed !== undefined
    ? prefixed.slice('DSMATRIX_CAPS:'.length)
    : lines.find(line => /^[01],[01],[01],[01],[01]$/u.test(line))
  const pep668Line = lines.find(line => line.startsWith('DSMATRIX_PEP668:'))
  const externallyManaged = pep668Line !== undefined && pep668Line.slice('DSMATRIX_PEP668:'.length).trim() === '1'
  if (payload === undefined) {
    return { capabilities: EMPTY_OFFICE_CAPABILITIES, externallyManaged }
  }
  const parts = payload.split(',')
  if (parts.length !== 5) {
    return { capabilities: EMPTY_OFFICE_CAPABILITIES, externallyManaged }
  }
  return {
    capabilities: {
      word: parts[0] === '1',
      excel: parts[1] === '1',
      ppt: parts[2] === '1',
      pdf: parts[3] === '1',
      data: parts[4] === '1',
    },
    externallyManaged,
  }
}

export function probeLocalOfficeDetails(pythonPath: string, env?: NodeJS.ProcessEnv): LocalOfficeProbeDetails {
  try {
    const res = spawnSync(pythonPath, ['-c', LOCAL_OFFICE_PROBE_SCRIPT], {
      env: sanitizeSubprocessEnv(env),
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    })
    if (res.status !== 0 || res.error !== undefined) return EMPTY_OFFICE_PROBE_DETAILS
    return parseLocalOfficeProbeStdout(res.stdout)
  } catch {
    return EMPTY_OFFICE_PROBE_DETAILS
  }
}

export function probeLocalOfficeCapabilities(pythonPath: string, env?: NodeJS.ProcessEnv): LocalOfficeCapabilities {
  return probeLocalOfficeDetails(pythonPath, env).capabilities
}

export function probeLocalOfficeLibraries(pythonPath: string, env?: NodeJS.ProcessEnv): boolean {
  const caps = probeLocalOfficeCapabilities(pythonPath, env)
  return summarizeOfficeLibraries(caps) === 'ready'
}

export async function detectLocalPythonAsync(options: {
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  excludeDirs?: readonly string[]
}): Promise<LocalPythonProbe> {
  const platform = options.platform ?? process.platform
  const pathVar = readPathEnv(options.env, platform)
  if (pathVar.trim() === '') return { kind: 'none' }

  const sepChar = platform === 'win32' ? ';' : ':'
  const excluded = new Set((options.excludeDirs ?? []).map((dir) => normalizePathEntry(dir, platform)))
  const probeEnv = sanitizeSubprocessEnv(removePathEntries(options.env, options.excludeDirs ?? [], platform))
  const names = platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3']
  const dirs = pathVar.split(sepChar).map((dir) => stripPathQuotes(dir, platform)).filter((dir) => dir !== '')
  let sawPlaceholder = false
  let cltChecked: boolean | undefined

  const hasMacClt = async (): Promise<boolean> => {
    if (cltChecked !== undefined) return cltChecked
    try {
      const { stdout } = await execFileAsync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 2_000, windowsHide: true })
      cltChecked = stdout.trim() !== ''
    } catch {
      cltChecked = false
    }
    return cltChecked
  }

  for (const dir of dirs) {
    if (excluded.has(normalizePathEntry(dir, platform))) continue
    if (platform === 'win32' && isWindowsAppsDir(dir)) {
      for (const name of names) {
        if (existsSync(join(dir, name))) sawPlaceholder = true
      }
      continue
    }

    for (const name of names) {
      const candidate = join(dir, name)
      if (!existsSync(candidate)) continue

      if (platform === 'win32') {
        const status = isUsableWindowsPython(candidate)
        if (status === 'placeholder') {
          sawPlaceholder = true
          continue
        }
        if (status === 'skip') continue
      } else {
        let info: Awaited<ReturnType<typeof lstat>>
        try {
          info = await lstat(candidate)
        } catch {
          continue
        }
        if (!info.isFile() && !info.isSymbolicLink()) continue
        if (platform === 'darwin') {
          const resolved = candidate === '/usr/bin/python3' ? candidate : resolvePosixSymlinkChain(candidate)
          if (resolved === '/usr/bin/python3' && !(await hasMacClt())) {
            sawPlaceholder = true
            continue
          }
        }
      }

      try {
        const { stdout } = await execFileAsync(candidate, ['-c', 'import sys;print(*sys.version_info[:3])'], {
          env: probeEnv,
          encoding: 'utf8',
          timeout: 3_000,
          windowsHide: true,
        })
        const parts = stdout.trim().split(/\s+/).map(Number)
        const major = parts[0] ?? 0
        const minor = parts[1] ?? 0
        const patch = parts[2] ?? 0
        if (!Number.isInteger(major) || !Number.isInteger(minor)) continue
        if (major > 3 || (major === 3 && minor >= 10)) {
          return {
            kind: 'found',
            version: `${String(major)}.${String(minor)}.${String(Number.isInteger(patch) ? patch : 0)}`,
            path: candidate,
          }
        }
      } catch {
        // Ignore non-working candidates on PATH.
      }
    }
  }

  return sawPlaceholder ? { kind: 'placeholder' } : { kind: 'none' }
}

export async function probeLocalOfficeDetailsAsync(pythonPath: string, env?: NodeJS.ProcessEnv): Promise<LocalOfficeProbeDetails> {
  try {
    const { stdout } = await execFileAsync(pythonPath, ['-c', LOCAL_OFFICE_PROBE_SCRIPT], {
      env: sanitizeSubprocessEnv(env),
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
    })
    return parseLocalOfficeProbeStdout(stdout)
  } catch {
    return EMPTY_OFFICE_PROBE_DETAILS
  }
}

export async function probeLocalOfficeCapabilitiesAsync(pythonPath: string, env?: NodeJS.ProcessEnv): Promise<LocalOfficeCapabilities> {
  return (await probeLocalOfficeDetailsAsync(pythonPath, env)).capabilities
}

export function buildAgentRuntimeLaunchEnv(options: {
  state: AgentRuntimeState
  baseEnv: NodeJS.ProcessEnv
  localPython?: LocalPythonProbe
  platform?: NodeJS.Platform
}): {
  readonly env: NodeJS.ProcessEnv
  readonly effectivePython: 'bundled' | 'local' | 'missing'
  readonly localPython?: LocalPythonProbe
} {
  const platform = options.platform ?? process.platform
  const { state, baseEnv } = options
  const binDirs = resolvePythonBinDirs(state.effectivePrimaryRuntime, platform)
  const bundledVars: Record<string, string> = {
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUTF8: '1',
    MPLBACKEND: 'Agg',
  }

  if (state.mode === 'bundled') {
    if (!state.bundledReady) {
      return { env: { ...baseEnv }, effectivePython: 'missing' }
    }
    return {
      env: {
        ...applyPathEntries(baseEnv, binDirs, 'prepend', platform),
        ...bundledVars,
      },
      effectivePython: 'bundled',
    }
  }

  const local = options.localPython ?? detectLocalPython({ env: baseEnv, platform, excludeDirs: binDirs })
  if (local.kind === 'found') {
    const env = removePathEntries(baseEnv, binDirs, platform)
    return { env, effectivePython: 'local', localPython: local }
  }

  if (state.bundledReady) {
    return {
      env: {
        ...applyPathEntries(baseEnv, binDirs, 'prepend', platform),
        ...bundledVars,
      },
      effectivePython: 'bundled',
      localPython: local,
    }
  }

  return {
    env: { ...baseEnv },
    effectivePython: 'missing',
    localPython: local,
  }
}

export function renderAgentRuntimeOverlayPatchYaml(
  effectivePython: 'bundled' | 'local' | 'missing',
  options?: { readonly bundledOfficeAvailable?: boolean },
): string | undefined {
  if (effectivePython === 'bundled') return undefined
  if (effectivePython === 'local' && options?.bundledOfficeAvailable === true) return undefined
  const rows = [
    { id: 'workspace-dependencies', disabled: true },
    { id: 'skill-office', config: { pythonEnvironment: 'user' } },
  ]
  return `# Generated by DSMatrix on launch; do not edit.\n${dump(rows, { lineWidth: -1 })}`
}

export function syncAgentRuntimeOverlayPatch(
  clientHome: string,
  effectivePython: 'bundled' | 'local' | 'missing',
  options?: { readonly bundledOfficeAvailable?: boolean },
): string | undefined {
  const file = join(clientHome, 'desktop-agent-runtime.patch.yml')
  const content = renderAgentRuntimeOverlayPatchYaml(effectivePython, options)
  if (content === undefined) {
    rmSync(file, { force: true })
    return undefined
  }
  writeAtomicFile(file, content)
  return file
}

export function inspectLegacyAgentRuntime(clientHome: string): LegacyRuntimeCleanupState {
  const legacyDir = join(clientHome, 'runtimes', 'agent')
  return { legacyDir, present: existsSync(legacyDir) }
}

export function cleanupLegacyAgentRuntime(clientHome: string): boolean {
  const { legacyDir, present } = inspectLegacyAgentRuntime(clientHome)
  if (!present) return false
  rmSync(legacyDir, { recursive: true, force: true })
  return true
}

export type RuntimePlatformKey = 'win-x64' | 'mac-arm64' | 'mac-x64' | 'linux-x64'

export function currentRuntimePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): RuntimePlatformKey | undefined {
  if (platform === 'win32' && arch === 'x64') return 'win-x64'
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64'
  if (platform === 'darwin' && arch === 'x64') return 'mac-x64'
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  return undefined
}

function isProtocolRuntimePlatform(key: RuntimePlatformKey): key is AgentRuntimePlatform {
  return (AGENT_RUNTIME_PLATFORMS as readonly string[]).includes(key)
}

export function lookupAgentRuntimePackage(
  policy: AgentRuntimePolicy | undefined,
  platformKey: RuntimePlatformKey | undefined,
): AgentRuntimePackageSpec | undefined {
  if (policy?.packages === undefined || platformKey === undefined) return undefined
  if (!isProtocolRuntimePlatform(platformKey)) return undefined
  return policy.packages[platformKey]
}

export function clearCustomAgentRuntime(clientHome: string): void {
  rmSync(join(clientHome, 'runtimes', 'custom-agent'), { recursive: true, force: true })
}

export function resolveEffectiveAgentRuntime(options: {
  clientHome: string
  bundledPrimaryRuntime: string
  policy?: AgentRuntimePolicy
  preferredMode?: AgentRuntimePythonMode
  platform?: NodeJS.Platform
  arch?: string
}): AgentRuntimeState {
  const customStateFile = join(options.clientHome, 'runtimes', 'custom-agent', 'active.json')
  const platformKey = currentRuntimePlatformKey(options.platform, options.arch)
  const expectedPin = lookupAgentRuntimePackage(options.policy, platformKey)
  let customDir: string | undefined
  let customVersion: string | undefined
  if (expectedPin !== undefined && existsSync(customStateFile)) {
    try {
      const record = JSON.parse(readFileSync(customStateFile, 'utf8')) as {
        dir?: string
        version?: string
        sha256?: string
      }
      const matchesSha = typeof record.sha256 === 'string'
        && record.sha256.toLowerCase() === expectedPin.sha256.toLowerCase()
      if (matchesSha && typeof record.dir === 'string' && existsSync(join(record.dir, 'runtime.json'))) {
        customDir = record.dir
        customVersion = typeof record.version === 'string' ? record.version : undefined
      }
    } catch {
      // ignore corrupted active custom record
    }
  }

  const effectiveDir = customDir ?? options.bundledPrimaryRuntime
  const info = readPrimaryRuntimeInfo(effectiveDir)
  const pythonExecutable = resolvePythonExecutable(effectiveDir, options.platform)
  const bundledReady = info !== undefined && existsSync(pythonExecutable)
  const mode: AgentRuntimePythonMode = options.policy?.python === 'bundled'
    ? 'bundled'
    : options.policy?.python === 'local-first'
      ? (options.preferredMode === 'bundled' ? 'bundled' : 'local-first')
      : (options.preferredMode ?? 'bundled')

  return {
    primaryRuntimeDir: options.bundledPrimaryRuntime,
    effectivePrimaryRuntime: effectiveDir,
    pythonExecutable,
    bundledReady,
    pythonVersion: info?.python,
    mode,
    customVersion,
    packages: info?.pythonPackages ?? {},
    legacyCleanup: inspectLegacyAgentRuntime(options.clientHome),
  }
}

function deriveAgentRuntimeFacts(
  state: AgentRuntimeState,
  platform: RuntimePlatformKey | undefined,
  localPython?: LocalPythonProbe,
  localOfficeReady?: boolean,
  localOfficeCapabilities?: LocalOfficeCapabilities,
) {
  const foundLocal = state.mode === 'local-first' && localPython?.kind === 'found' ? localPython : undefined
  const ready = state.bundledReady
  const bundledCapabilities = bundledOfficeCapabilities(state)
  const bundledOfficeStatus: OfficeLibrariesStatus = ready
    ? summarizeOfficeLibraries(bundledCapabilities)
    : 'unknown'
  const bundledHasOfficeLibraries = bundledOfficeStatus === 'ready'
  const hasSignedBuiltinPack = platform !== undefined && ready
  const officeSource: 'bundled' | 'local' = foundLocal !== undefined && !bundledHasOfficeLibraries
    ? 'local'
    : 'bundled'
  const officeLibraries: OfficeLibrariesStatus = foundLocal !== undefined
    ? (bundledHasOfficeLibraries
      ? 'ready'
      : localOfficeCapabilities !== undefined
        ? summarizeOfficeLibraries(localOfficeCapabilities)
        : (localOfficeReady === true ? 'ready' : (localOfficeReady === false ? 'unavailable' : 'unknown')))
    : bundledOfficeStatus
  const installedVersion = ready ? (state.customVersion ?? state.pythonVersion) : undefined
  const trust: 'official-signed' | 'org-pinned' | undefined = state.customVersion
    ? 'org-pinned'
    : (hasSignedBuiltinPack ? 'official-signed' : undefined)
  return {
    foundLocal,
    ready,
    bundledCapabilities,
    bundledHasOfficeLibraries,
    hasSignedBuiltinPack,
    officeSource,
    officeLibraries,
    installedVersion,
    trust,
  }
}

export function buildDeviceAgentRuntimeReport(
  state: AgentRuntimeState,
  localPython?: LocalPythonProbe,
  localOfficeReady?: boolean,
  platformOverride?: NodeJS.Platform,
  archOverride?: string,
  localOfficeCapabilities?: LocalOfficeCapabilities,
): DeviceAgentRuntimeReport {
  const platform = currentRuntimePlatformKey(platformOverride, archOverride)
  const facts = deriveAgentRuntimeFacts(state, platform, localPython, localOfficeReady, localOfficeCapabilities)
  const pythonKind: DeviceAgentRuntimeReport['pythonKind'] = facts.foundLocal !== undefined
    ? 'local'
    : facts.ready
      ? 'bundled'
      : localPython?.kind === 'placeholder'
        ? 'placeholder'
        : 'missing'
  return {
    pythonKind,
    pythonVersion: facts.foundLocal !== undefined ? facts.foundLocal.version : state.pythonVersion,
    ...(facts.installedVersion !== undefined ? { installedVersion: facts.installedVersion } : {}),
    bundledVersion: state.pythonVersion,
    mode: state.mode,
    ...(facts.trust !== undefined ? { trust: facts.trust } : {}),
    integrity: facts.ready ? 'ok' : 'none',
    officeLibraries: facts.officeLibraries,
  }
}

export function buildAgentRuntimeDiagnosticsView(options: {
  state: AgentRuntimeState
  enterpriseActive: boolean
  enterpriseEnforced: boolean
  personalPythonSource: 'auto' | 'bundled'
  autoImportDisabled: boolean
  policy?: AgentRuntimePolicy
  localPython?: LocalPythonProbe
  localOfficeReady?: boolean
  localOfficeCapabilities?: LocalOfficeCapabilities
  localExternallyManaged?: boolean
  restartRequired?: boolean
  platform?: NodeJS.Platform
  arch?: string
}) {
  const { state } = options
  const platform = currentRuntimePlatformKey(options.platform, options.arch)
  const facts = deriveAgentRuntimeFacts(
    state,
    platform,
    options.localPython,
    options.localOfficeReady,
    options.localOfficeCapabilities,
  )
  const pinnedCustom = lookupAgentRuntimePackage(options.policy, platform)
  const version = state.customVersion ?? state.pythonVersion ?? '3.12'
  const localOfficeReady = options.localOfficeReady === true

  let python:
    | { kind: 'bundled'; version: string; dir: string }
    | { kind: 'local'; version: string; path: string }
    | { kind: 'placeholder' }
    | { kind: 'missing'; enforced: boolean }
  if (facts.foundLocal !== undefined) {
    python = { kind: 'local', version: facts.foundLocal.version, path: facts.foundLocal.path }
  } else if (facts.ready) {
    python = { kind: 'bundled', version, dir: state.effectivePrimaryRuntime }
  } else if (options.localPython?.kind === 'placeholder') {
    python = { kind: 'placeholder' }
  } else {
    python = { kind: 'missing', enforced: options.enterpriseEnforced }
  }

  const capabilities = facts.officeSource === 'local'
    ? (options.localOfficeCapabilities ?? {
      word: localOfficeReady,
      excel: localOfficeReady,
      ppt: localOfficeReady,
      pdf: localOfficeReady,
      data: localOfficeReady,
    })
    : facts.bundledCapabilities

  return {
    ...(platform !== undefined ? { platform } : {}),
    supportedPlatform: platform !== undefined || facts.ready,
    hasBuiltinPack: facts.ready,
    bundledHasOfficeLibraries: facts.bundledHasOfficeLibraries,
    managedByUnifiedRuntime: true,
    mode: state.mode,
    enterpriseActive: options.enterpriseActive,
    enterpriseEnforced: options.enterpriseEnforced,
    personalPythonSource: options.personalPythonSource,
    autoImportDisabled: options.autoImportDisabled,
    python,
    officeLibraries: facts.officeLibraries,
    officeSource: facts.officeSource,
    capabilities,
    ...(options.localExternallyManaged === true ? { localExternallyManaged: true } : {}),
    ...(state.pythonVersion !== undefined ? { bundledVersion: state.pythonVersion } : {}),
    ...(facts.installedVersion !== undefined ? { installedVersion: facts.installedVersion } : {}),
    ...(state.pythonVersion !== undefined ? { installedPythonVersion: state.pythonVersion } : {}),
    ...(pinnedCustom?.sha256 ? { pinnedSha256: pinnedCustom.sha256 } : {}),
    ...(facts.trust !== undefined ? { trust: facts.trust } : {}),
    integrity: facts.ready ? 'ok' as const : 'none' as const,
    repairing: false,
    currentDir: state.effectivePrimaryRuntime,
    ...(options.restartRequired === true ? { restartRequired: true } : {}),
  }
}
