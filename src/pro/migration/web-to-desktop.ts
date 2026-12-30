import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeAtomicFile } from '../atomic-file.ts'
import { parsePatch } from '../bundled-market/index.ts'

export type WebToDesktopMigrationMode = 'personal-isolated' | 'enterprise'

export interface WebToDesktopMigrationResult {
  readonly migrated: boolean
  readonly reason:
    | 'migrated'
    | 'no-web-profile'
    | 'already-migrated'
    | 'invalid-desktop-package-json'
    | 'invalid-web-package-json'
  readonly copiedEntries: readonly string[]
  readonly mergedDependencies: readonly string[]
  readonly error?: string
}

export const DEFAULT_DESKTOP_CORE_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-desktop-host',
] as const

const MARKER_FILE = '.dsmatrix-migrated-from-web.json'
const SKIPPED_ENTRIES = new Set([
  'package.json',
  'node_modules',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'lock',
  '.pnpm-store',
  '.plugin-manager',
  '.DS_Store',
])

function shouldSkipEntry(name: string): boolean {
  return SKIPPED_ENTRIES.has(name) || name.endsWith('.lock')
}

interface ProfilePackageJson {
  name?: string
  private?: boolean
  version?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  dsh?: {
    profile?: {
      bundles?: string[]
    }
  }
  [key: string]: unknown
}

type JsonObjectReadState =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly value: ProfilePackageJson }
  | { readonly status: 'invalid'; readonly error: string }

function writeAtomicJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  writeAtomicFile(filePath, `${JSON.stringify(data, null, 2)}\n`)
}

function readJsonObjectState(filePath: string): JsonObjectReadState {
  if (!existsSync(filePath)) return { status: 'missing' }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (parseErr) {
    return { status: 'invalid', error: parseErr instanceof Error ? parseErr.message : String(parseErr) }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', error: 'package.json root must be a JSON object' }
  }
  return { status: 'ok', value: parsed as ProfilePackageJson }
}

function isEmptyPatchContent(source: string): boolean {
  const meaningful = source
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
  return meaningful.length === 0 || (meaningful.length === 1 && /^\[\s*\](?:\s+#.*)?$/.test(meaningful[0] ?? ''))
}

function isEmptyPatchTemplate(filePath: string): boolean {
  try {
    return isEmptyPatchContent(readFileSync(filePath, 'utf8'))
  } catch (_readPatchErr) {
    // Unreadable patch template is treated as non-empty so existing user files are preserved.
    return false
  }
}

function isValidPatchList(source: string): boolean {
  try {
    return Array.isArray(parsePatch(source))
  } catch (_invalidPatchErr) {
    // Invalid legacy YAML patch is skipped safely.
    return false
  }
}

export function migrateWebProfileToDesktop(options: {
  readonly dshHome: string
  readonly mode: WebToDesktopMigrationMode
}): WebToDesktopMigrationResult {
  const webDir = join(options.dshHome, 'profiles', 'web')
  const desktopDir = join(options.dshHome, 'profiles', 'desktop')
  const markerPath = join(desktopDir, MARKER_FILE)

  if (!existsSync(webDir)) {
    return { migrated: false, reason: 'no-web-profile', copiedEntries: [], mergedDependencies: [] }
  }
  if (existsSync(markerPath)) {
    return { migrated: false, reason: 'already-migrated', copiedEntries: [], mergedDependencies: [] }
  }

  // Validate both package.json manifests BEFORE mutating or copying any files or writing the marker.
  const desktopPkgPath = join(desktopDir, 'package.json')
  const desktopPkgState = readJsonObjectState(desktopPkgPath)
  if (desktopPkgState.status === 'invalid') {
    return {
      migrated: false,
      reason: 'invalid-desktop-package-json',
      copiedEntries: [],
      mergedDependencies: [],
      error: desktopPkgState.error,
    }
  }
  const webPkgState = readJsonObjectState(join(webDir, 'package.json'))
  if (webPkgState.status === 'invalid') {
    return {
      migrated: false,
      reason: 'invalid-web-package-json',
      copiedEntries: [],
      mergedDependencies: [],
      error: webPkgState.error,
    }
  }

  mkdirSync(desktopDir, { recursive: true, mode: 0o700 })
  const copiedEntries: string[] = []
  for (const entry of readdirSync(webDir, { withFileTypes: true })) {
    if (shouldSkipEntry(entry.name)) continue
    const sourcePath = join(webDir, entry.name)
    const target = join(desktopDir, entry.name)
    if (entry.name === 'cordis.patch.yml') {
      if (existsSync(target) && !isEmptyPatchTemplate(target)) continue
      try {
        const rawPatch = readFileSync(sourcePath, 'utf8')
        if (isEmptyPatchContent(rawPatch) || !isValidPatchList(rawPatch)) continue
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        writeAtomicFile(target, rawPatch)
        copiedEntries.push(entry.name)
      } catch (patchError) {
        // Leave target intact when the legacy patch file cannot be read or migrated.
        void patchError
      }
      continue
    }
    if (existsSync(target)) continue
    cpSync(sourcePath, target, { recursive: true, errorOnExist: false })
    copiedEntries.push(entry.name)
  }

  const webPkg = webPkgState.status === 'ok' ? webPkgState.value : undefined
  const desktopPkg: ProfilePackageJson = desktopPkgState.status === 'ok'
    ? desktopPkgState.value
    : {
        name: 'dsmatrix-profile',
        private: true,
        version: '0.0.0',
        dsh: { profile: { bundles: [...DEFAULT_DESKTOP_CORE_BUNDLES] } },
      }

  const mergedDependencies: string[] = []
  const existingDesktopDeps = desktopPkg.dependencies !== null && typeof desktopPkg.dependencies === 'object' && !Array.isArray(desktopPkg.dependencies)
    ? desktopPkg.dependencies
    : {}
  const existingDesktopOptDeps = desktopPkg.optionalDependencies !== null && typeof desktopPkg.optionalDependencies === 'object' && !Array.isArray(desktopPkg.optionalDependencies)
    ? desktopPkg.optionalDependencies
    : {}
  const nextDeps: Record<string, string> = { ...existingDesktopDeps }
  const nextOptDeps: Record<string, string> = { ...existingDesktopOptDeps }

  if (webPkg?.dependencies !== undefined && webPkg.dependencies !== null && typeof webPkg.dependencies === 'object' && !Array.isArray(webPkg.dependencies)) {
    for (const [pkgName, spec] of Object.entries(webPkg.dependencies)) {
      if (pkgName.startsWith('@deepseek-ai/')) continue
      if (typeof spec === 'string' && !Object.hasOwn(nextDeps, pkgName) && !Object.hasOwn(nextOptDeps, pkgName)) {
        nextDeps[pkgName] = spec
        mergedDependencies.push(pkgName)
      }
    }
    if (Object.keys(nextDeps).length > 0) {
      desktopPkg.dependencies = nextDeps
    }
  }

  if (webPkg?.optionalDependencies !== undefined && webPkg.optionalDependencies !== null && typeof webPkg.optionalDependencies === 'object' && !Array.isArray(webPkg.optionalDependencies)) {
    for (const [pkgName, spec] of Object.entries(webPkg.optionalDependencies)) {
      if (pkgName.startsWith('@deepseek-ai/')) continue
      if (typeof spec === 'string' && !Object.hasOwn(nextDeps, pkgName) && !Object.hasOwn(nextOptDeps, pkgName)) {
        nextOptDeps[pkgName] = spec
        mergedDependencies.push(pkgName)
      }
    }
    if (Object.keys(nextOptDeps).length > 0) {
      desktopPkg.optionalDependencies = nextOptDeps
    }
  }

  const existingBundles = desktopPkg.dsh?.profile?.bundles ?? []
  const webBundles = webPkg?.dsh?.profile?.bundles ?? []
  const coreSet = new Set<string>(DEFAULT_DESKTOP_CORE_BUNDLES)
  const combined: string[] = [
    ...DEFAULT_DESKTOP_CORE_BUNDLES,
    ...existingBundles.filter(name => !coreSet.has(name)),
  ]
  for (const bundle of webBundles) {
    if (!bundle.startsWith('@deepseek-ai/') && !combined.includes(bundle)) {
      combined.push(bundle)
    }
  }
  const orderChanged = combined.length !== existingBundles.length
    || combined.some((name, index) => existingBundles[index] !== name)
  if (orderChanged) {
    desktopPkg.dsh = { ...desktopPkg.dsh, profile: { ...desktopPkg.dsh?.profile, bundles: combined } }
  }

  writeAtomicJson(desktopPkgPath, desktopPkg)
  writeAtomicJson(markerPath, {
    version: 1,
    mode: options.mode,
    migratedAt: new Date().toISOString(),
    copiedEntries,
    mergedDependencies,
  })

  return { migrated: true, reason: 'migrated', copiedEntries, mergedDependencies }
}
