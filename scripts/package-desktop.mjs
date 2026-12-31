import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildProArtifacts } from './build-pro.mjs'
import { stageBundledMarket } from './stage-bundled-market.mjs'
import { stageMacOSCuaHelper } from './stage-macos-cua-helper.mjs'
import { applyUpstreamPatches } from './upstream-apply.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DESKTOP_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop')

function resolveDefaultTarget() {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64'
  if (process.platform === 'win32') return 'win-x64'
  return 'linux-x64'
}

function readProVersion() {
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'))
  return process.env.DSH_PRO_APP_VERSION?.trim() || pkg.version
}

const ALLOWED_TARGETS = new Set(['mac-arm64', 'mac-x64', 'win-x64', 'linux-x64'])
const ALLOWED_FLAGS = new Set(['--dir', '--check', '--release'])
const ALLOWED_TYPESCRIPT_COMPILERS = new Set(['typescript6', 'typescript7', 'tsrs'])

export function resolvePackageDesktopCompiler(
  env = process.env,
  skipTypecheck = resolvePackageDesktopSkipTypecheck(env),
) {
  const raw = env.DSH_TYPESCRIPT_COMPILER?.trim()
  if (!raw) return skipTypecheck ? 'typescript7' : 'typescript6'
  if (!ALLOWED_TYPESCRIPT_COMPILERS.has(raw)) {
    throw new Error(
      `package-desktop: invalid DSH_TYPESCRIPT_COMPILER ${JSON.stringify(raw)} (expected one of: ${[...ALLOWED_TYPESCRIPT_COMPILERS].join(', ')})`,
    )
  }
  return raw
}

export function resolvePackageDesktopSkipTypecheck(env = process.env) {
  const raw = env.DSH_PACKAGE_SKIP_TYPECHECK?.trim()
  if (!raw || raw === '0') return false
  if (raw === '1') return true
  throw new Error(
    `package-desktop: invalid DSH_PACKAGE_SKIP_TYPECHECK ${JSON.stringify(raw)} (expected 0 or 1)`,
  )
}

export async function packageDesktop(argv = process.argv.slice(2)) {
  for (const arg of argv) {
    if (arg.startsWith('-')) {
      if (!ALLOWED_FLAGS.has(arg)) {
        throw new Error(`package-desktop: unsupported flag ${JSON.stringify(arg)}`)
      }
    } else if (!ALLOWED_TARGETS.has(arg)) {
      throw new Error(`package-desktop: unsupported target ${JSON.stringify(arg)} (expected one of: ${[...ALLOWED_TARGETS].join(', ')})`)
    }
  }
  const dirOnly = argv.includes('--dir')
  const checkOnly = argv.includes('--check')
  const releaseMode = argv.includes('--release') || process.env.DSH_PRO_RELEASE === '1'
  const positionalTargets = argv.filter((arg) => !arg.startsWith('-'))
  if (positionalTargets.length > 1) {
    throw new Error(`package-desktop: expected at most one target, got ${positionalTargets.join(', ')}`)
  }
  const target = positionalTargets[0] ?? resolveDefaultTarget()
  const skipTypecheck = resolvePackageDesktopSkipTypecheck(process.env)
  const compiler = resolvePackageDesktopCompiler(process.env, skipTypecheck)

  applyUpstreamPatches()
  await buildProArtifacts()
  await stageBundledMarket()
  if (target.startsWith('mac-')) {
    await stageMacOSCuaHelper()
  }

  const proVersion = readProVersion()
  const targetPlatform = target.startsWith('mac-') ? 'darwin' : target.startsWith('win-') ? 'win32' : 'linux'
  const targetArch = target.endsWith('-arm64') ? 'arm64' : 'x64'
  const env = {
    ...process.env,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    DSH_TYPESCRIPT_COMPILER: compiler,
    DSH_PACKAGE_SKIP_TYPECHECK: skipTypecheck ? '1' : '0',
    DSH_DESKTOP_TARGET_PLATFORM: targetPlatform,
    DSH_DESKTOP_TARGET_ARCH: targetArch,
    DSH_PRO_ROOT: ROOT_DIR,
    DSH_PRO_APP_VERSION: proVersion,
    DSH_PRO_PRODUCT_NAME: 'DSMatrix',
    DSH_PRO_LINUX_EXECUTABLE: 'dsmatrix',
    DSH_PRO_REQUIRE_ARTIFACTS: '1',
    ...(releaseMode ? { DSH_PRO_RELEASE: '1' } : {}),
  }
  if (env.http_proxy || env.https_proxy || env.HTTP_PROXY || env.HTTPS_PROXY) {
    env.NODE_USE_ENV_PROXY = '1'
    env.ELECTRON_GET_USE_PROXY = '1'
  }
  if (process.platform === 'win32') {
    const silenceFlag = '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS'
    const existingCl = env.CL ?? ''
    if (!existingCl.includes(silenceFlag)) {
      env.CL = existingCl ? `${existingCl} ${silenceFlag}` : silenceFlag
    }
  }

  const args = [
    'pnpm',
    'exec',
    'tsx',
    'scripts/package-target.ts',
    target,
    '--unsigned',
    ...(dirOnly ? ['--dir'] : []),
    ...(checkOnly ? ['--check'] : []),
  ]
  const res = spawnSync('corepack', args, {
    cwd: UPSTREAM_DESKTOP_DIR,
    env,
    shell: process.platform === 'win32',
    stdio: 'inherit',
  })
  if (res.status !== 0) {
    throw new Error(`package-desktop failed with status ${String(res.status)}`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await packageDesktop()
}
