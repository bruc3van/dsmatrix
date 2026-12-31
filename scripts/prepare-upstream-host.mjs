import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { applyUpstreamPatches } from './upstream-apply.mjs'
import { checkUpstream } from './upstream-check.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness')
const PATCHES_DIR = join(ROOT_DIR, 'upstream-patches')
const CACHE_DIR = join(ROOT_DIR, '.build', 'upstream-host-cache')
const STAMP_FILE = join(CACHE_DIR, 'stamp.json')
const ARCHIVE_FILE = join(CACHE_DIR, 'upstream-host.tar.gz')
// Relative POSIX path keeps Windows tar.exe from treating a drive letter colon as a remote host.
const ARCHIVE_REL_FROM_UPSTREAM = '../../.build/upstream-host-cache/upstream-host.tar.gz'

export const UPSTREAM_HOST_CACHE_SCHEMA = 4
export const IGNORED_HOST_CACHE_PATCHES = new Set([
  '04-packaging-pro-overlay.patch',
  '05-windows-installer-polish.patch',
])
const DEFAULT_UPSTREAM_HOST_COMPILER = 'typescript7'
const ALLOWED_UPSTREAM_HOST_COMPILERS = new Set(['typescript6', 'typescript7', 'tsrs'])

export function resolveUpstreamHostCompiler(env = process.env) {
  const raw = env.DSH_TYPESCRIPT_COMPILER?.trim()
  if (!raw) return DEFAULT_UPSTREAM_HOST_COMPILER
  if (!ALLOWED_UPSTREAM_HOST_COMPILERS.has(raw)) {
    throw new Error(
      `prepare-upstream-host: invalid DSH_TYPESCRIPT_COMPILER ${JSON.stringify(raw)} (expected one of: ${[...ALLOWED_UPSTREAM_HOST_COMPILERS].join(', ')})`,
    )
  }
  return raw
}

export const REQUIRED_UPSTREAM_OUTPUTS = [
  'packages/boot/app-boot/lib/index.js',
  'packages/boot/plugin-manager/lib/index.js',
  'packages/llm/llm-pi-ai/lib/index.js',
  'packages/util/plugin-market-index/lib/index.js',
  'packages/typert/registry/lib/index.js',
  'packages/api/gateway/lib/client.node.js',
  'packages/credentials/authorization/lib/index.js',
  'packages/deliverables/tool-present/lib/index.js',
  'packages/deliverables/deliverable-file-references/lib/index.js',
  'packages/document/office-kit/lib/index.js',
  'packages/document/tool-document/lib/index.js',
  'packages/skill/skill-office/lib/index.js',
  'packages/client/connection/lib/index.js',
  'packages/client/modules/lib/index.js',
  'apps/cli/lib/bin.js',
  'packages/host/webserver/lib/index.js',
  'packages/host/device-hub/lib/index.js',
  'packages/schedule/schedule/lib/index.js',
  'packages/bundle/web-app/lib/startup.js',
  'packages/interaction/user-approval/lib/index.js',
  'packages/interaction/user-questions/lib/index.js',
  'packages/computer-use/computer-use/lib/index.js',
  'packages/experimental/computer-use-cua-driver-mcp/lib/index.js',
  'packages/core/system-prompt/lib/index.js',
  'packages/core/tools/lib/index.js',
  'apps/desktop/lib/types/preload-app.js',
]

function requiredHostNativeAddonPaths() {
  if (process.platform === 'darwin') {
    return [`native/system/packages/darwin-${process.arch}/bin/system.node`]
  }
  if (process.platform === 'linux') {
    const report = process.report?.getReport?.()
    const glibc = typeof report === 'object' && report !== null && report.header?.glibcVersionRuntime
    const libc = glibc ? 'glibc' : 'musl'
    return [`native/system/packages/linux-${process.arch}/bin/${libc}/system.node`]
  }
  return []
}

function findMissingOutputs() {
  return [...REQUIRED_UPSTREAM_OUTPUTS, ...requiredHostNativeAddonPaths()].filter(
    (relPath) => !existsSync(join(UPSTREAM_DIR, relPath)),
  )
}

function assertRequiredOutputs(contextLabel) {
  const missing = findMissingOutputs()
  if (missing.length > 0) {
    throw new Error(
      `prepare-upstream-host (${contextLabel}): missing required upstream outputs:\n  - ${missing.join('\n  - ')}`,
    )
  }
}

export function computeUpstreamHostStamp({ submoduleCommit, patchesDir = PATCHES_DIR, env = process.env } = {}) {
  let resolvedCommit = submoduleCommit
  if (resolvedCommit === undefined) {
    const head = spawnSync('git', ['-C', UPSTREAM_DIR, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (head.status !== 0) {
      throw new Error(`prepare-upstream-host: git rev-parse HEAD failed: ${(head.stderr || head.stdout).trim()}`)
    }
    resolvedCommit = head.stdout.trim()
  }
  const hasher = createHash('sha256')
  const patchFiles = readdirSync(patchesDir).sort((a, b) => a.localeCompare(b))
  for (const name of patchFiles) {
    if (IGNORED_HOST_CACHE_PATCHES.has(name)) continue
    const content = readFileSync(join(patchesDir, name))
    hasher.update(name)
    hasher.update('\0')
    hasher.update(content)
  }
  return {
    schema: UPSTREAM_HOST_CACHE_SCHEMA,
    compiler: resolveUpstreamHostCompiler(env),
    platform: process.platform,
    arch: process.arch,
    submoduleCommit: resolvedCommit,
    patchesSha256: hasher.digest('hex'),
  }
}

function readCachedStamp() {
  if (!existsSync(STAMP_FILE)) return undefined
  try {
    return JSON.parse(readFileSync(STAMP_FILE, 'utf8'))
  } catch {
    return undefined
  }
}

export function stampsEqual(a, b) {
  return (
    a !== undefined &&
    b !== undefined &&
    a.schema === b.schema &&
    a.compiler === b.compiler &&
    a.platform === b.platform &&
    a.arch === b.arch &&
    a.submoduleCommit === b.submoduleCommit &&
    a.patchesSha256 === b.patchesSha256
  )
}

function tryRestoreArchive() {
  if (!existsSync(ARCHIVE_FILE)) return false
  const extract = spawnSync('tar', ['-xzf', ARCHIVE_REL_FROM_UPSTREAM], {
    cwd: UPSTREAM_DIR,
    stdio: 'inherit',
  })
  if (extract.status !== 0) return false
  return findMissingOutputs().length === 0
}

function writeArchive() {
  const ignored = spawnSync(
    'git',
    ['-C', UPSTREAM_DIR, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  if (ignored.status !== 0) {
    throw new Error(`prepare-upstream-host: failed to enumerate build outputs: ${(ignored.stderr || ignored.stdout).trim()}`)
  }
  const entries = ignored.stdout
    .split(/\r?\n/u)
    // Windows bsdtar cannot visit `-T` entries that keep git's trailing directory slash.
    .map((line) => line.trim().replace(/\/+$/u, ''))
    .filter((entry) => {
      if (!entry) return false
      if (entry === 'node_modules' || entry.endsWith('/node_modules') || entry.includes('/node_modules/')) return false
      if (entry === 'apps/desktop/.desktop-build' || entry.startsWith('apps/desktop/.desktop-build/')) return false
      if (entry === 'native/system/.release' || entry.startsWith('native/system/.release/')) return false
      if (entry === '.build' || entry.startsWith('.build/')) return false
      if (entry.endsWith('.tsbuildinfo')) return false
      return existsSync(join(UPSTREAM_DIR, entry))
    })
  if (entries.length === 0) {
    throw new Error('prepare-upstream-host: no upstream build output directories found to archive')
  }
  mkdirSync(CACHE_DIR, { recursive: true })
  const listDir = mkdtempSync(join(tmpdir(), 'dsmatrix-upstream-tar-'))
  const listFile = join(listDir, 'entries.txt')
  try {
    writeFileSync(listFile, entries.join('\n'), 'utf8')
    const archive = spawnSync('tar', ['-czf', ARCHIVE_REL_FROM_UPSTREAM, '-T', listFile], {
      cwd: UPSTREAM_DIR,
      stdio: 'inherit',
    })
    if (archive.status !== 0) {
      throw new Error(`prepare-upstream-host: tar archive creation failed with status ${String(archive.status)}`)
    }
  } finally {
    rmSync(listDir, { recursive: true, force: true })
  }
  return entries.length
}

function runCorepackPnpm(args) {
  const result = spawnSync('corepack', ['pnpm', ...args], {
    cwd: UPSTREAM_DIR,
    env: {
      ...process.env,
      CI: process.env.CI ?? 'true',
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      DSH_TYPESCRIPT_COMPILER: resolveUpstreamHostCompiler(process.env),
    },
    shell: process.platform === 'win32',
    stdio: 'inherit',
  })
  if (result.status !== 0) {
    throw new Error(`prepare-upstream-host: corepack pnpm ${args.join(' ')} exited with status ${String(result.status)}`)
  }
}

export function prepareUpstreamHost({ cacheArchive = false } = {}) {
  applyUpstreamPatches()
  checkUpstream()

  const currentStamp = computeUpstreamHostStamp()
  const cachedStamp = readCachedStamp()
  const stampMatches = stampsEqual(currentStamp, cachedStamp)

  if (stampMatches && findMissingOutputs().length === 0) {
    if (cacheArchive && !existsSync(ARCHIVE_FILE)) {
      const archivedCount = writeArchive()
      console.log(`prepare-upstream-host: outputs ready, created archive (${archivedCount} entries)`)
      return { mode: 'disk-hit-archived', archivedCount }
    }
    console.log('prepare-upstream-host: cache stamp matches and required outputs exist')
    return { mode: 'disk-hit' }
  }

  if (cacheArchive && stampMatches && tryRestoreArchive()) {
    console.log('prepare-upstream-host: restored upstream host outputs from archive')
    return { mode: 'archive-hit' }
  }

  rmSync(STAMP_FILE, { force: true })
  rmSync(ARCHIVE_FILE, { force: true })

  runCorepackPnpm(['exec', 'tsx', 'scripts/compile-referenced-projects.ts', 'host-libraries'])
  runCorepackPnpm(['--filter', '@deepseek-ai/dsh-typert-registry', 'run', 'bundle'])
  runCorepackPnpm(['--filter', '@deepseek-ai/dsh-api-gateway', 'run', 'bundle'])
  runCorepackPnpm(['run', 'build:lib:client'])
  runCorepackPnpm(['run', 'build:native-system'])
  assertRequiredOutputs('cold-build')

  mkdirSync(CACHE_DIR, { recursive: true })
  writeFileSync(STAMP_FILE, `${JSON.stringify(currentStamp, null, 2)}\n`, 'utf8')
  if (cacheArchive) {
    const archivedCount = writeArchive()
    console.log(`prepare-upstream-host: cold build complete and archived (${archivedCount} entries)`)
    return { mode: 'cold-build-archived', archivedCount }
  }
  console.log('prepare-upstream-host: cold build complete')
  return { mode: 'cold-build' }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const cacheArchive = process.argv.includes('--cache-archive')
  prepareUpstreamHost({ cacheArchive })
}
