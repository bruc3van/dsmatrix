import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const DEFAULT_UPSTREAM_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness')

export const ALLOWED_PROFILES = new Set(['runner', 'web', 'virtual-desktop'])

const TOP_LEVEL_PRUNE_DIRS = [
  '.agents',
  '.claude',
  '.dsh-build',
  '.github',
  'benchmarks',
  'docs',
  'patches',
  'python',
  'scripts',
  'snapshots',
  'website',
]

const WORKSPACE_PRUNE_DIR_NAMES = new Set([
  'tests',
  '__tests__',
  '__snapshots__',
  'test-fixtures',
])

const WORKSPACE_PRUNE_FILE_RE = /(?:\.map|\.tsbuildinfo|\.d\.[cm]?ts)$/u

const COMMON_SEEDS = [
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-typert-registry',
  '@deepseek-ai/dsh-api-gateway',
  '@deepseek-ai/dsh-mcp-manager',
  '@deepseek-ai/dsh-computer-use',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp',
]

const REQUIRED_COMMON_FILES = [
  'apps/cli/lib/bin.js',
  'packages/boot/app-boot/lib/index.js',
  'packages/boot/plugin-manager/lib/index.js',
  'packages/host/webserver/lib/index.js',
  'packages/typert/registry/lib/index.js',
  'packages/api/gateway/lib/client.node.js',
  'packages/mcp/mcp-manager/lib/index.js',
]

const REQUIRED_WEB_FILES = [
  'apps/web/dist/index.html',
  'packages/experimental/computer-use-cua-driver-mcp/lib/index.js',
  'packages/client/ui-primitives/lib/client.js',
  'packages/client/modules/lib/index.js',
]

export function parsePruneArgs(argv = process.argv.slice(2)) {
  const options = {
    rootDir: DEFAULT_UPSTREAM_DIR,
    profile: 'web',
    skipNativeCheck: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--root' || arg.startsWith('--root=')) {
      const value = arg === '--root' ? argv[++i] : arg.slice('--root='.length)
      if (!value || value.trim() === '') {
        throw new Error('prune-upstream-container-tree: --root requires a non-empty path')
      }
      options.rootDir = resolve(value)
    } else if (arg === '--profile' || arg.startsWith('--profile=')) {
      const value = arg === '--profile' ? argv[++i] : arg.slice('--profile='.length)
      if (!value || !ALLOWED_PROFILES.has(value)) {
        throw new Error(
          `prune-upstream-container-tree: invalid --profile ${JSON.stringify(value)} (expected runner, web, or virtual-desktop)`,
        )
      }
      options.profile = value
    } else if (arg === '--skip-native-check') {
      options.skipNativeCheck = true
    } else {
      throw new Error(`prune-upstream-container-tree: unsupported argument ${JSON.stringify(arg)}`)
    }
  }
  return options
}

function tryRealpath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch (_missingTarget) {
    // Broken or optional platform symlink targets resolve to undefined.
    return undefined
  }
}

function removeIfEmptyDir(dirPath) {
  if (!existsSync(dirPath)) return
  if (readdirSync(dirPath).length === 0) {
    rmSync(dirPath, { recursive: true, force: true })
  }
}

const TOP_LEVEL_PRUNE_DIR_SET = new Set(TOP_LEVEL_PRUNE_DIRS)

function findWorkspacePackageFiles(dir, rootDir, depth = 0, out = []) {
  if (depth > 4) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth === 0 && TOP_LEVEL_PRUNE_DIR_SET.has(entry.name)) continue
      if (WORKSPACE_PRUNE_DIR_NAMES.has(entry.name)) continue
      findWorkspacePackageFiles(full, rootDir, depth + 1, out)
    } else if (entry.name === 'package.json' && dir !== rootDir) {
      out.push(full)
    }
  }
  return out
}

function runtimeDepNamesOf(pkg) {
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ])
}

function pnpmEntryFromRealpath(pnpmDirReal, resolvedPath) {
  if (!pnpmDirReal || !resolvedPath) return undefined
  const rel = relative(pnpmDirReal, resolvedPath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  const seg = rel.split(sep)[0]
  if (!seg || seg === 'node_modules' || seg === 'lock.yaml') return undefined
  return seg
}

function pruneBinDanglingSymlinks(binDir) {
  if (!existsSync(binDir)) return
  for (const entry of readdirSync(binDir, { withFileTypes: true })) {
    const full = join(binDir, entry.name)
    if (entry.isSymbolicLink() && tryRealpath(full) === undefined) {
      rmSync(full, { force: true })
    }
  }
  removeIfEmptyDir(binDir)
}

function cleanWorkspaceArtifacts(dir) {
  let removedFiles = 0
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.isSymbolicLink()) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (WORKSPACE_PRUNE_DIR_NAMES.has(entry.name)) {
          rmSync(full, { recursive: true, force: true })
          removedFiles += 1
        } else {
          stack.push(full)
        }
      } else if (entry.isFile() && WORKSPACE_PRUNE_FILE_RE.test(entry.name)) {
        rmSync(full, { force: true })
        removedFiles += 1
      }
    }
  }
  return removedFiles
}

function assertNoDanglingSymlinks(nmDir) {
  if (!existsSync(nmDir)) return
  for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
    const full = join(nmDir, entry.name)
    if (entry.name === '.bin' && entry.isDirectory()) {
      for (const binEntry of readdirSync(full, { withFileTypes: true })) {
        const binFull = join(full, binEntry.name)
        if (binEntry.isSymbolicLink() && tryRealpath(binFull) === undefined) {
          throw new Error(`prune-upstream-container-tree: dangling .bin symlink left at ${binFull}`)
        }
      }
      continue
    }
    if (entry.name.startsWith('.')) continue
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const sub of readdirSync(full, { withFileTypes: true })) {
        const subFull = join(full, sub.name)
        if (sub.isSymbolicLink() && tryRealpath(subFull) === undefined) {
          throw new Error(`prune-upstream-container-tree: dangling symlink left at ${subFull}`)
        }
      }
    } else if (entry.isSymbolicLink() && tryRealpath(full) === undefined) {
      throw new Error(`prune-upstream-container-tree: dangling symlink left at ${full}`)
    }
  }
}

export function pruneUpstreamContainerTree({
  rootDir = DEFAULT_UPSTREAM_DIR,
  profile = 'web',
  skipNativeCheck = false,
} = {}) {
  if (!ALLOWED_PROFILES.has(profile)) {
    throw new Error(`prune-upstream-container-tree: invalid profile ${JSON.stringify(profile)}`)
  }
  const absRoot = resolve(rootDir)
  if (!existsSync(absRoot)) {
    throw new Error(`prune-upstream-container-tree: root directory does not exist: ${absRoot}`)
  }

  const pnpmDir = join(absRoot, 'node_modules', '.pnpm')
  const pnpmDirReal = existsSync(pnpmDir) ? realpathSync(pnpmDir) : undefined

  const byName = new Map()
  const byDir = new Map()
  for (const pkgFile of findWorkspacePackageFiles(absRoot, absRoot)) {
    const dir = dirname(pkgFile)
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    if (typeof pkg.name !== 'string' || pkg.name === '') continue
    const info = {
      name: pkg.name,
      dir,
      realDir: realpathSync(dir),
      rel: relative(absRoot, dir).replace(/\\/gu, '/'),
      pkg,
    }
    if (byName.has(pkg.name)) {
      throw new Error(
        `prune-upstream-container-tree: duplicate workspace package name ${JSON.stringify(pkg.name)} (${byName.get(pkg.name).rel} vs ${info.rel})`,
      )
    }
    byName.set(pkg.name, info)
    byDir.set(info.realDir, info)
  }

  if (!byName.has('@deepseek-ai/dsh')) {
    throw new Error(`prune-upstream-container-tree: missing @deepseek-ai/dsh workspace package under ${absRoot}`)
  }

  const seedNames = [...COMMON_SEEDS]
  const includeWeb = profile === 'web' || profile === 'virtual-desktop'
  if (includeWeb) {
    seedNames.push('@deepseek-ai/dsh-web-frontend')
  }
  for (const info of byName.values()) {
    if (info.rel === 'native/system' || info.rel.startsWith('native/system/')) {
      seedNames.push(info.name)
    } else if (includeWeb && info.rel.startsWith('packages/client/')) {
      seedNames.push(info.name)
    }
  }

  const keptWs = new Set()
  const wsQueue = []
  const keptPnpm = new Set()
  const pnpmQueue = []

  const enqueueWs = (name) => {
    if (byName.has(name) && !keptWs.has(name)) {
      keptWs.add(name)
      wsQueue.push(name)
    }
  }
  const enqueuePnpm = (entry) => {
    if (entry && !keptPnpm.has(entry)) {
      keptPnpm.add(entry)
      pnpmQueue.push(entry)
    }
  }

  const inspectNodeModules = (nmDir, allowedNames) => {
    if (!existsSync(nmDir)) return
    for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(nmDir, entry.name)
      if (entry.name.startsWith('@') && entry.isDirectory()) {
        for (const sub of readdirSync(full, { withFileTypes: true })) {
          const pkgName = `${entry.name}/${sub.name}`
          if (allowedNames !== null && !allowedNames.has(pkgName)) continue
          const real = tryRealpath(join(full, sub.name))
          if (real === undefined) continue
          const wsHit = byDir.get(real)
          if (wsHit !== undefined) enqueueWs(wsHit.name)
          else enqueuePnpm(pnpmEntryFromRealpath(pnpmDirReal, real))
        }
      } else {
        if (allowedNames !== null && !allowedNames.has(entry.name)) continue
        const real = tryRealpath(full)
        if (real === undefined) continue
        const wsHit = byDir.get(real)
        if (wsHit !== undefined) enqueueWs(wsHit.name)
        else enqueuePnpm(pnpmEntryFromRealpath(pnpmDirReal, real))
      }
    }
  }

  for (const seed of seedNames) enqueueWs(seed)
  while (wsQueue.length > 0 || pnpmQueue.length > 0) {
    while (wsQueue.length > 0) {
      const info = byName.get(wsQueue.shift())
      const runtimeDeps = runtimeDepNamesOf(info.pkg)
      for (const dep of runtimeDeps) enqueueWs(dep)
      inspectNodeModules(join(info.dir, 'node_modules'), runtimeDeps)
    }
    while (pnpmQueue.length > 0) {
      const entry = pnpmQueue.shift()
      inspectNodeModules(join(pnpmDir, entry, 'node_modules'), null)
    }
  }

  for (const dirName of TOP_LEVEL_PRUNE_DIRS) {
    rmSync(join(absRoot, dirName), { recursive: true, force: true })
  }

  let wsPruned = 0
  for (const info of byName.values()) {
    if (keptWs.has(info.name)) continue
    rmSync(info.dir, { recursive: true, force: true })
    removeIfEmptyDir(dirname(info.dir))
    wsPruned += 1
  }
  if (!includeWeb) {
    rmSync(join(absRoot, 'apps', 'web', 'src'), { recursive: true, force: true })
    rmSync(join(absRoot, 'apps', 'web', 'tests'), { recursive: true, force: true })
  }

  let removedFiles = 0
  for (const name of keptWs) {
    removedFiles += cleanWorkspaceArtifacts(byName.get(name).dir)
  }

  let pnpmTotal = 0
  let pnpmPruned = 0
  if (existsSync(pnpmDir)) {
    for (const entry of readdirSync(pnpmDir)) {
      if (entry === 'node_modules') continue
      if (entry === 'lock.yaml') {
        rmSync(join(pnpmDir, entry), { force: true })
        continue
      }
      pnpmTotal += 1
      if (!keptPnpm.has(entry)) {
        rmSync(join(pnpmDir, entry), { recursive: true, force: true })
        pnpmPruned += 1
      }
    }
  }
  rmSync(join(absRoot, 'pnpm-lock.yaml'), { force: true })

  // Remove dev-only and dangling symlinks from kept workspace node_modules.
  for (const name of keptWs) {
    const info = byName.get(name)
    const nmDir = join(info.dir, 'node_modules')
    if (!existsSync(nmDir)) continue
    const runtimeDeps = runtimeDepNamesOf(info.pkg)
    for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(nmDir, entry.name)
      if (entry.name.startsWith('@') && entry.isDirectory()) {
        for (const sub of readdirSync(full, { withFileTypes: true })) {
          const pkgName = `${entry.name}/${sub.name}`
          const subFull = join(full, sub.name)
          if (!runtimeDeps.has(pkgName) || tryRealpath(subFull) === undefined) {
            rmSync(subFull, { recursive: true, force: true })
          }
        }
        removeIfEmptyDir(full)
      } else if (!runtimeDeps.has(entry.name) || tryRealpath(full) === undefined) {
        rmSync(full, { recursive: true, force: true })
      }
    }
    pruneBinDanglingSymlinks(join(nmDir, '.bin'))
  }

  // Clean hoisted node_modules directories of entries pointing to pruned targets.
  for (const hoistDir of [join(pnpmDir, 'node_modules'), join(absRoot, 'node_modules')]) {
    if (!existsSync(hoistDir)) continue
    for (const entry of readdirSync(hoistDir, { withFileTypes: true })) {
      if (entry.name === '.pnpm' || entry.name === '.modules.yaml' || entry.name === '.bin') continue
      const full = join(hoistDir, entry.name)
      const isStale = (targetPath) => {
        const real = tryRealpath(targetPath)
        if (real === undefined) return true
        const pnpmEntry = pnpmEntryFromRealpath(pnpmDirReal, real)
        if (pnpmEntry !== undefined && !keptPnpm.has(pnpmEntry)) return true
        const wsHit = byDir.get(real)
        if (wsHit !== undefined && !keptWs.has(wsHit.name)) return true
        return false
      }
      if (entry.name.startsWith('@') && entry.isDirectory()) {
        for (const sub of readdirSync(full, { withFileTypes: true })) {
          const subFull = join(full, sub.name)
          if (isStale(subFull)) rmSync(subFull, { recursive: true, force: true })
        }
        removeIfEmptyDir(full)
      } else if (isStale(full)) {
        rmSync(full, { recursive: true, force: true })
      }
    }
    pruneBinDanglingSymlinks(join(hoistDir, '.bin'))
  }

  // Post-prune fail-closed verification of critical runtime assets and symlinks.
  const requiredFiles = includeWeb
    ? [...REQUIRED_COMMON_FILES, ...REQUIRED_WEB_FILES]
    : REQUIRED_COMMON_FILES
  const missing = requiredFiles.filter((relPath) => !existsSync(join(absRoot, relPath)))
  if (missing.length > 0) {
    throw new Error(
      `prune-upstream-container-tree (${profile}): missing required runtime file(s) after prune:\n  - ${missing.join('\n  - ')}`,
    )
  }
  if (process.platform === 'linux' && !skipNativeCheck) {
    const linuxNativeDir = join(absRoot, 'native', 'system', 'packages', `linux-${process.arch}`, 'bin')
    const requiredNativeFiles = [
      join(linuxNativeDir, 'glibc', 'system.node'),
      join(linuxNativeDir, 'landlock-run'),
    ]
    const missingNative = requiredNativeFiles.filter((full) => !existsSync(full))
    if (missingNative.length > 0) {
      throw new Error(
        `prune-upstream-container-tree (${profile}): missing linux-${process.arch} native runtime binary(ies):\n  - ${missingNative.join('\n  - ')}`,
      )
    }
  }
  for (const name of keptWs) {
    assertNoDanglingSymlinks(join(byName.get(name).dir, 'node_modules'))
  }
  assertNoDanglingSymlinks(join(absRoot, 'node_modules'))
  assertNoDanglingSymlinks(join(pnpmDir, 'node_modules'))

  // Ensure root package.json still exists for ESM/CJS package boundary resolution.
  const rootPkgPath = join(absRoot, 'package.json')
  if (!existsSync(rootPkgPath) || !lstatSync(rootPkgPath).isFile()) {
    throw new Error(`prune-upstream-container-tree (${profile}): missing root package.json`)
  }

  return {
    profile,
    wsTotal: byName.size,
    wsKept: keptWs.size,
    wsPruned,
    pnpmTotal,
    pnpmKept: keptPnpm.size,
    pnpmPruned,
    removedFiles,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const options = parsePruneArgs()
  const stats = pruneUpstreamContainerTree(options)
  console.log(
    `prune-upstream-container-tree ok (profile=${stats.profile}, ws=${stats.wsKept}/${stats.wsTotal} pruned=${stats.wsPruned}, pnpm=${stats.pnpmKept}/${stats.pnpmTotal} pruned=${stats.pnpmPruned}, artifactsRemoved=${stats.removedFiles})`,
  )
}
