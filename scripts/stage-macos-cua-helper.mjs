import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_CUA_MACOS_DIR = join(
  ROOT_DIR,
  'upstream',
  'deepseek-harness',
  'packages',
  'computer-use',
  'cua-macos',
)
const CACHE_DIR = join(ROOT_DIR, '.build', 'downloads')

const CUA_MACOS_SPEC = {
  name: '@deepseek-ai/dsh-cua-macos',
  version: '0.4.0-rc.1',
  integrity: 'sha512-i8PU2d/uhTBHTxmydpK3z3tYd1f4q5sRrAZzEu/cf/KsSpvLuAWCN6ipNPLQGUaUiTBpj8VeycCuzA4V3WWGYA==',
}

function registryBaseUrl() {
  const raw = process.env.DSH_NPM_REGISTRY || process.env.npm_config_registry || 'https://registry.npmjs.org'
  return raw.replace(/\/+$/u, '')
}

function verifySha512(bytes, expectedIntegrity) {
  const expectedBase64 = expectedIntegrity.replace(/^sha512-/u, '')
  const actualBase64 = createHash('sha512').update(bytes).digest('base64')
  if (actualBase64 !== expectedBase64) {
    throw new Error(`dsh-cua-macos integrity mismatch: expected ${expectedIntegrity}, got sha512-${actualBase64}`)
  }
}

async function ensureTarball() {
  mkdirSync(CACHE_DIR, { recursive: true })
  const tarballPath = join(CACHE_DIR, `dsh-cua-macos-${CUA_MACOS_SPEC.version}.tgz`)
  if (existsSync(tarballPath)) {
    const cached = readFileSync(tarballPath)
    try {
      verifySha512(cached, CUA_MACOS_SPEC.integrity)
      return tarballPath
    } catch {
      rmSync(tarballPath, { force: true })
    }
  }

  const url = `${registryBaseUrl()}/${CUA_MACOS_SPEC.name}/-/dsh-cua-macos-${CUA_MACOS_SPEC.version}.tgz`
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) {
    throw new Error(`failed to download ${url}: HTTP ${response.status}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  verifySha512(bytes, CUA_MACOS_SPEC.integrity)
  writeFileSync(tarballPath, bytes)
  return tarballPath
}

function verifyAppBundle(appPath) {
  if (!existsSync(appPath)) {
    throw new Error(`missing staged helper bundle: ${appPath}`)
  }
  if (process.platform !== 'darwin') return
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'pipe' })
  execFileSync('/usr/bin/xcrun', ['stapler', 'validate', appPath], { stdio: 'pipe' })
}

export async function stageMacOSCuaHelper({ destinationDir = UPSTREAM_CUA_MACOS_DIR } = {}) {
  const tarball = await ensureTarball()
  const staging = mkdtempSync(join(tmpdir(), 'dsh-cua-helper-'))
  try {
    execFileSync('tar', ['-xzf', tarball, '-C', staging], { stdio: 'pipe' })
    const unpackedRoot = join(staging, 'package')
    const helperJsonSrc = join(unpackedRoot, 'cua-helper.json')
    const nativeBinSrc = join(unpackedRoot, 'native', 'bin')
    if (!existsSync(helperJsonSrc) || !existsSync(nativeBinSrc)) {
      throw new Error('dsh-cua-macos tarball omits cua-helper.json or native/bin')
    }

    const verifiedApps = []
    for (const archDir of ['darwin-arm64', 'darwin-x64']) {
      const currentPath = join(nativeBinSrc, archDir, 'current.json')
      if (!existsSync(currentPath)) {
        throw new Error(`missing ${archDir}/current.json in staged native/bin`)
      }
      const { bundle } = JSON.parse(readFileSync(currentPath, 'utf8'))
      if (typeof bundle !== 'string' || bundle.length === 0) {
        throw new Error(`invalid bundle hash in ${currentPath}`)
      }
      const appPath = join(nativeBinSrc, archDir, bundle, 'DSH Computer Use.app')
      verifyAppBundle(appPath)
      verifiedApps.push(appPath)
    }

    const helperJsonDst = join(destinationDir, 'cua-helper.json')
    const nativeBinDst = join(destinationDir, 'native', 'bin')
    rmSync(nativeBinDst, { recursive: true, force: true })
    mkdirSync(join(destinationDir, 'native'), { recursive: true })
    cpSync(helperJsonSrc, helperJsonDst)
    cpSync(nativeBinSrc, nativeBinDst, { recursive: true })
    return { tarball, helperJsonDst, nativeBinDst, verifiedApps }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const result = await stageMacOSCuaHelper()
  console.log(
    `stage-macos-cua-helper ok (bundles=${result.verifiedApps.length}, verified=${process.platform === 'darwin'})`,
  )
}
