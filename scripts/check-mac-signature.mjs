/**
 * Assert a packaged macOS app carries the release code identity: signed by the
 * pinned certificate, with a designated requirement that names the app id and
 * that certificate rather than the bundle's own hash.
 *
 * This is the property macOS privacy grants hang on (see scripts/sign-mac.mjs).
 * An ad-hoc or wrongly signed bundle still launches, still passes
 * `codesign --verify`, and still installs — users would only notice when the
 * Documents prompt returned after updating.
 *
 * Usage: node scripts/check-mac-signature.mjs [path/to/DSMatrix.app]
 * @module desktop/scripts/check-mac-signature
 */

import { execFile as execFileCallback } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { PIN_FILE, readExpectedFingerprint } from './sign-mac.mjs'

const execFile = promisify(execFileCallback)
const APP_DIR = fileURLToPath(new URL('..', import.meta.url))
const APP_ID = 'app.dsmatrix.desktop'
const BUNDLE = 'DSMatrix.app'

export function resolveSignatureTargetArgs(
  argv = process.argv.slice(2),
  env = process.env,
  hostArch = process.arch,
) {
  let targetRaw
  let explicitPath
  let expectedSha1
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--target') {
      targetRaw = argv[++i]
      if (!targetRaw) throw new Error('check-mac-signature: --target requires mac-arm64 or mac-x64')
    } else if (arg.startsWith('--target=')) {
      targetRaw = arg.slice('--target='.length)
    } else if (arg === '--expected-sha1') {
      expectedSha1 = argv[++i]
      if (!expectedSha1) throw new Error('check-mac-signature: --expected-sha1 requires a 40-hex SHA-1 fingerprint')
    } else if (arg.startsWith('--expected-sha1=')) {
      expectedSha1 = arg.slice('--expected-sha1='.length)
    } else if (arg.startsWith('-')) {
      throw new Error(`check-mac-signature: unsupported flag ${JSON.stringify(arg)}`)
    } else if (explicitPath === undefined) {
      explicitPath = arg
    } else {
      throw new Error(`check-mac-signature: expected at most one app path, got ${arg}`)
    }
  }
  if (expectedSha1 !== undefined) {
    if (env.DSH_PRO_RELEASE === '1') {
      throw new Error('check-mac-signature: --expected-sha1 is forbidden when DSH_PRO_RELEASE=1')
    }
    const normalized = expectedSha1.trim().toLowerCase()
    if (!/^[0-9a-f]{40}$/.test(normalized)) {
      throw new Error(`check-mac-signature: invalid --expected-sha1 ${JSON.stringify(expectedSha1)}`)
    }
    expectedSha1 = normalized
  }
  let targetArch = hostArch
  if (targetRaw !== undefined) {
    if (targetRaw === 'mac-arm64') targetArch = 'arm64'
    else if (targetRaw === 'mac-x64') targetArch = 'x64'
    else throw new Error(`check-mac-signature: unsupported target ${JSON.stringify(targetRaw)}`)
  } else if (env.DSH_DESKTOP_TARGET_ARCH?.trim()) {
    const envArch = env.DSH_DESKTOP_TARGET_ARCH.trim()
    if (envArch !== 'arm64' && envArch !== 'x64') {
      throw new Error(`check-mac-signature: unsupported DSH_DESKTOP_TARGET_ARCH ${JSON.stringify(envArch)}`)
    }
    targetArch = envArch
  }
  return expectedSha1 !== undefined
    ? { targetArch, explicitPath, expectedSha1 }
    : { targetArch, explicitPath }
}

/** electron-builder writes release/mac-arm64 or release/mac (x64). */
function findApp(targetArch, explicitPath) {
  if (explicitPath !== undefined) return resolve(explicitPath)
  const searchRoots = [
    join(APP_DIR, 'release'),
    join(APP_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop', '.desktop-build', 'targets', `mac-${targetArch}`, 'artifacts'),
    join(APP_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop', '.desktop-build', 'targets', `mac-${targetArch}`, 'unsigned-artifacts'),
  ]
  const candidates = searchRoots.flatMap((root) => (
    existsSync(root)
      ? readdirSync(root).filter(name => /^mac(-|$)/.test(name)).map(name => join(root, name, BUNDLE)).filter(existsSync)
      : []
  ))
  if (candidates.length !== 1) {
    throw new Error('expected one packaged app under release/mac* or upstream artifacts, found ' + candidates.length + '; pass its path explicitly')
  }
  return candidates[0]
}

async function designatedRequirement(path) {
  const { stdout, stderr } = await execFile('/usr/bin/codesign', ['-d', '-r-', path])
  // Ad-hoc bundles print an implicit requirement as `# designated => cdhash …`.
  const match = /^(?:# )?designated => (.*)$/m.exec(stdout + stderr)
  if (match === null) throw new Error('no designated requirement for ' + path)
  return match[1]
}

async function main() {
  if (process.platform !== 'darwin') {
    console.error('check-mac-signature is macOS-only')
    process.exit(1)
  }
  const { targetArch, explicitPath, expectedSha1 } = resolveSignatureTargetArgs()
  const pinned = expectedSha1 ?? readExpectedFingerprint(process.env)
  if (pinned === undefined) {
    console.log('✗ no pinned certificate at ' + PIN_FILE)
    process.exit(1)
  }

  const app = findApp(targetArch, explicitPath)
  const failures = []
  // Integrity first: a requirement read off a broken seal proves nothing.
  try {
    await execFile('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
  } catch (error) {
    failures.push('codesign --verify --deep --strict failed: ' + String(error.stderr || error.message).trim())
  }

  const leaf = 'certificate leaf = H"' + pinned + '"'
  const mainReq = await designatedRequirement(app)
  if (mainReq !== 'identifier "' + APP_ID + '" and ' + leaf) failures.push('main app requirement is ' + mainReq)

  // TCC attributes file access to the main app, but every helper is signed in
  // the same pass; one left ad-hoc means the pass did not do what it claims.
  const frameworks = join(app, 'Contents', 'Frameworks')
  for (const name of readdirSync(frameworks).filter(entry => entry.endsWith('.app') || entry.endsWith('.framework'))) {
    const requirement = await designatedRequirement(join(frameworks, name))
    if (!requirement.includes(leaf)) failures.push(name + ' requirement is ' + requirement)
  }

  if (failures.length > 0) {
    for (const failure of failures) console.log('✗ ' + failure)
    console.log('The app is not signed with the pinned certificate; macOS would forget folder permissions on update.')
    process.exit(1)
  }
  console.log('✓ ' + app + ' is signed by the pinned certificate ' + pinned)
  console.log('  designated => ' + mainReq)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
