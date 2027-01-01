/**
 * Client identity fingerprint: the handful of fields that say this checkout is
 * still dsmatrix and not something a stray write replaced. This
 * repository's package.json was once overwritten with Electron's default_app
 * manifest (name=electron, productName=Electron, main=main.js) — a packaging
 * tool pointed at the wrong directory is enough — which silently hands the
 * whole toolchain to the Electron default app: the build succeeds, the
 * installer ships, and the product is gone.
 *
 * This lives outside audit.mjs so the release workflow can afford to run it.
 * The audit is a full Playwright walk of the booted UI (minutes, and it needs
 * a display); this is two file reads, so it belongs in the validate job,
 * before anything is built.
 * Usage: node scripts/check-identity.mjs
 * @module desktop/scripts/check-identity
 */

import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { applyProBuilderOverlay } from './pro-builder-overlay.mjs'
import { ARTIFACT_NAME_TEMPLATE, checkArtifactNameTemplate } from './release-artifacts.mjs'

const APP_DIR = fileURLToPath(new URL('..', import.meta.url))

/**
 * The version is matched by shape, not by value: the release workflow writes
 * the tag into package.json at build time, so any semver-looking string is the
 * client's own — what this rejects is `undefined` and Electron's own version
 * string arriving with the rest of the default_app manifest.
 */
const EXPECTED = {
  name: 'dsmatrix',
  main: '.build/pro-extension.mjs',
  appId: 'app.dsmatrix.desktop',
  productName: 'DSMatrix',
}

/**
 * Reading is part of the check. A package.json that no longer parses is the
 * same accident as one that parses into the wrong product, so it reports as an
 * identity mismatch with the same remedy rather than as a bare JSON error from
 * somewhere up the stack.
 * @returns {{ failures: string[], version: string | undefined }}
 */
export function checkClientIdentity() {
  const failures = []
  const describe = error => (error instanceof Error ? error.message : String(error))

  let manifest
  try {
    manifest = JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8'))
  } catch (error) {
    return { failures: ['package.json is unreadable: ' + describe(error)], version: undefined }
  }

  const check = (name, actual, ok) => { if (!ok) failures.push(name + ': ' + String(actual)) }

  check('package.json name', manifest.name, manifest.name === EXPECTED.name)
  check('package.json main', manifest.main, manifest.main === EXPECTED.main)
  check('package.json version', manifest.version,
    typeof manifest.version === 'string' && /^\d+\.\d+\.\d+/.test(manifest.version))

  try {
    const overlay = applyProBuilderOverlay(
      { files: [], extraResources: [] },
      { ...process.env, DSH_PRO_RELEASE: '1' },
      { requireArtifacts: false },
    )
    check('pro-builder-overlay appId', overlay.appId, overlay.appId === EXPECTED.appId)
    check('pro-builder-overlay productName', overlay.productName, overlay.productName === EXPECTED.productName)
    check('pro-builder-overlay extraMetadata.name', overlay.extraMetadata?.name, overlay.extraMetadata?.name === EXPECTED.name)
    check('pro-builder-overlay artifactName', overlay.artifactName, overlay.artifactName === ARTIFACT_NAME_TEMPLATE)
    check('pro-builder-overlay deb.packageName', overlay.deb?.packageName, overlay.deb?.packageName === 'dsmatrix')
    for (const msg of checkArtifactNameTemplate()) failures.push(msg)
  } catch (error) {
    failures.push('pro-builder-overlay failed to evaluate: ' + describe(error))
  }

  return { failures, version: manifest.version }
}

/**
 * Reports the fingerprint and exits non-zero on a mismatch. Callers that have
 * their own reporting (the audit prints it as its first check) use
 * `checkClientIdentity` directly.
 */
export function assertClientIdentity() {
  const { failures, version } = checkClientIdentity()
  if (failures.length > 0) {
    for (const failure of failures) console.log('✗ identity: ' + failure)
    console.log('Client identity fingerprint mismatch — a stray write may have replaced the manifest '
      + '(Electron default_app?); restore from git before building.')
    process.exit(1)
  }
  console.log('✓ identity: ' + EXPECTED.name + ' ' + String(version) + ' / ' + EXPECTED.productName)
}

/**
 * I30–I32 distribution pins that belong with identity: FAQ copy, the server
 * image's LICENSE/NOTICE, and console as a workspace package. Kept out of
 * `checkClientIdentity` so the Playwright audit still only reads the two
 * fingerprint files.
 */
export function assertDistributionContract() {
  const failures = []
  const read = relative => readFileSync(join(APP_DIR, relative), 'utf8')
  const has = (text, needle) => text.toLowerCase().includes(needle.toLowerCase())

  try {
    const licenseEn = read('LICENSE')
    const licenseZh = read('LICENSE.zh.md')
    if (!licenseEn.includes('DSMatrix Open Source License') || !licenseEn.includes('Apache License')) {
      failures.push('LICENSE must contain DSMatrix Open Source License and Apache License text')
    }
    if (!licenseZh.includes('DSMatrix 开源许可证')) {
      failures.push('LICENSE.zh.md must contain DSMatrix 开源许可证')
    }
  } catch (error) {
    failures.push('LICENSE files are unreadable: ' + (error instanceof Error ? error.message : String(error)))
  }

  try {
    const zh = read('README.md')
    const en = read('README_EN.md')
    if (!zh.includes('商业授权') || !zh.includes('付费支持')) {
      failures.push('README.md FAQ must describe 商业授权 and 付费支持')
    }
    if (!has(en, 'commercial licensing') || !has(en, 'paid support')) {
      failures.push('README_EN.md FAQ must describe commercial licensing and paid support')
    }
  } catch (error) {
    failures.push('README is unreadable: ' + (error instanceof Error ? error.message : String(error)))
  }

  try {
    const docker = read('apps/server/Dockerfile')
    if (!/COPY\s+LICENSE\s+NOTICE\s+LICENSE\.zh\.md\b/.test(docker)) {
      failures.push('apps/server/Dockerfile must COPY LICENSE NOTICE LICENSE.zh.md into the image')
    }
    const dockerignore = read('.dockerignore')
    if (!/^!LICENSE\.zh\.md$/m.test(dockerignore)) {
      failures.push('.dockerignore must whitelist !LICENSE.zh.md for apps/server/Dockerfile')
    }
  } catch (error) {
    failures.push('apps/server/Dockerfile or .dockerignore is unreadable: ' + (error instanceof Error ? error.message : String(error)))
  }

  const readPkgJson = (relPath) => {
    try {
      return JSON.parse(read(relPath))
    } catch (error) {
      failures.push(`${relPath} is unreadable: ` + (error instanceof Error ? error.message : String(error)))
      return null
    }
  }
  const consolePkg = readPkgJson('apps/console/package.json')
  const serverPkg = readPkgJson('apps/server/package.json')
  const runnerPkg = readPkgJson('packages/runner/package.json')
  if (consolePkg !== null) {
    if (consolePkg.name !== '@dsmatrix/console') {
      failures.push('apps/console/package.json name: ' + String(consolePkg.name))
    }
    if (consolePkg.private !== true) failures.push('apps/console/package.json must be private')
    if (consolePkg.license !== 'SEE LICENSE IN LICENSE') {
      failures.push('apps/console/package.json license: ' + String(consolePkg.license))
    }
    if (consolePkg.type !== 'module') {
      failures.push('apps/console/package.json type: ' + String(consolePkg.type))
    }
    if (consolePkg.scripts?.build !== 'node ../../scripts/build-console.mjs') {
      failures.push('apps/console/package.json scripts.build must be "node ../../scripts/build-console.mjs"')
    }
    if (serverPkg !== null && consolePkg.version !== serverPkg.version) {
      failures.push('apps/console/package.json version ' + String(consolePkg.version)
        + ' must match apps/server/package.json ' + String(serverPkg.version))
    }
  }
  if (runnerPkg !== null && serverPkg !== null && runnerPkg.version !== serverPkg.version) {
    failures.push('packages/runner/package.json version ' + String(runnerPkg.version)
      + ' must match apps/server/package.json ' + String(serverPkg.version))
  }

  if (failures.length > 0) {
    for (const failure of failures) console.log('✗ identity: ' + failure)
    process.exit(1)
  }
  console.log('✓ identity: FAQ copy, server LICENSE/NOTICE, console workspace package')
}

const LEGACY_SCAN_ROOTS = [
  'package.json',
  'NOTICE',
  'packages',
  'src',
  'apps',
  'scripts',
  'resources',
  'deploy',
  'runtime-packs',
  'upstream-patches',
  '.github/workflows',
]
const LEGACY_SCAN_ALLOWLIST = new Set([
  'src/pro/migration/legacy-import.ts',
  'apps/server/src/migrate-legacy.ts',
  'apps/console/CHANGELOG.md',
  'scripts/check-legacy-import.mjs',
  'scripts/check-server.mjs',
  'scripts/checks/server/legacy-migration.mjs',
  'scripts/checks/server/lifecycle-releases.mjs',
  'scripts/check-identity.mjs',
  'scripts/check-protocol.mjs',
  'scripts/write-release-notes.mjs',
])
const LEGACY_TEXT_EXT = /(?:^|\/)(?:Dockerfile|NOTICE)$|\.(?:ts|tsx|mts|cts|js|mjs|cjs|json|yml|yaml|html|css|sh|ps1|apparmor|patch)$/u
const LEGACY_PATTERNS = [
  'dsh-desktop-pro',
  'DSH Desktop Pro',
  'DSH Desktop Code Signing',
  'io.github.bruc3van.dsh-desktop',
  'dsh-pro://',
  'bruc3van.com/dsh-plugins',
  'x-dsh-device-',
  'x-dsh-protocol',
  'x-dsh-mcp-refused',
  'x-dsh-fallback-model',
  'sk-dsh-',
  'DSH_ORG_GATEWAY_KEY',
  'DSH_CHECK_DATABASE_URL',
  'DSH_PUBLIC_URL',
  'DSH_SERVER_SECRET',
  'DSH_BOOTSTRAP_TOKEN',
  'DSH_GATEWAY',
  'dsh-server.sqlite',
  'dsh_console',
  'dsh_auth_',
  'dsh_lang',
  'dsh-console-',
  'dsh-profile-draft',
  '.bruc3van-dsh-desktop',
  '.dsh-desktop-',
  'dsh-desktop-workbench',
  'dsh-enterprise-diagnostics-',
  'dsh-audit-',
  'dsh-mcp-usage-',
  'dsh-usage-',
  'dsh-desktop.desktop',
  'dsh-desktop-deb.apparmor',
]

function collectScanFiles(relPath, out) {
  const fullPath = join(APP_DIR, relPath)
  try {
    const entries = readdirSync(fullPath, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.build' || entry.name === 'dist') continue
      collectScanFiles(join(relPath, entry.name), out)
    }
  } catch {
    const normalized = relPath.replaceAll('\\', '/')
    if (LEGACY_TEXT_EXT.test(normalized)) out.push(normalized)
  }
}

function textForLegacyScan(rel, raw) {
  if (rel.endsWith('.patch')) {
    return raw
      .split(/\r?\n/)
      .filter(line => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n')
  }
  if (rel === 'apps/server/src/config.ts') {
    // Strip the intentional LEGACY_ENV_MAP table while scanning the rest of config.ts.
    return raw.replace(/export const LEGACY_ENV_MAP[\s\S]*?\n\}/u, '')
  }
  return raw
}

export function assertNoLegacyBrandResidues() {
  const files = []
  for (const root of LEGACY_SCAN_ROOTS) collectScanFiles(root, files)
  const ignored = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
    cwd: APP_DIR, input: files.join('\0') + '\0', encoding: 'utf8',
  })
  const localFiles = new Set(ignored.status === 0 ? ignored.stdout.split('\0').filter(Boolean) : [])
  const failures = []
  for (const rel of files) {
    if (LEGACY_SCAN_ALLOWLIST.has(rel) || localFiles.has(rel)) continue
    const text = textForLegacyScan(rel, readFileSync(join(APP_DIR, rel), 'utf8'))
    for (const needle of LEGACY_PATTERNS) {
      if (text.includes(needle)) failures.push(`${rel} still contains legacy identifier: ${needle}`)
    }
  }
  if (failures.length > 0) {
    for (const failure of failures) console.log('✗ legacy residue: ' + failure)
    process.exit(1)
  }
  console.log('✓ identity: no unexpected legacy brand residues across ' + (files.length - localFiles.size) + ' files')
}

// Only when run as the script, so importing it costs nothing. pathToFileURL,
// not a string concat: a Windows argv[1] is `C:\...`, which does not survive
// being pasted after `file://`.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assertClientIdentity()
  assertDistributionContract()
  assertNoLegacyBrandResidues()
}
