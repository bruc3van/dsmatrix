import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness')
const PATCHES_DIR = join(ROOT_DIR, 'upstream-patches')
const CONTRACT_FILE = join(PATCHES_DIR, 'desktop-ipc-contract.json')

const PRESERVED_UNTRACKED_PATHS = new Set([
  'node_modules',
  '.desktop-build',
])

export function parseUpstreamApplyArgs(argv = process.argv.slice(2)) {
  let verifyCommit = true
  let noGit = false
  let only
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--allow-any-commit') {
      verifyCommit = false
    } else if (arg === '--no-git') {
      noGit = true
    } else if (arg === '--only' || arg.startsWith('--only=')) {
      const raw = arg === '--only' ? argv[++i] : arg.slice('--only='.length)
      if (raw === undefined || raw.trim() === '') {
        throw new Error('upstream-apply: --only requires a comma-separated list of patch prefixes')
      }
      const prefixes = raw.split(',').map((item) => item.trim())
      if (prefixes.some((item) => item === '')) {
        throw new Error(`upstream-apply: --only contains an empty prefix in ${JSON.stringify(raw)}`)
      }
      only = only === undefined ? prefixes : [...only, ...prefixes]
    } else {
      throw new Error(`upstream-apply: unsupported argument ${JSON.stringify(arg)}`)
    }
  }
  return { verifyCommit, noGit, only }
}

function runGit(args, input, { upstreamDir = UPSTREAM_DIR, noGit = false, allowFailure = false } = {}) {
  const absUpstreamDir = resolve(upstreamDir)
  const gitArgs = noGit
    ? ['-c', 'core.autocrlf=false', '-C', absUpstreamDir, ...args]
    : ['-C', absUpstreamDir, ...args]
  const env = noGit
    ? { ...process.env, GIT_CEILING_DIRECTORIES: dirname(absUpstreamDir) }
    : process.env
  const result = spawnSync('git', gitArgs, {
    encoding: 'utf8',
    input,
    env,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  const stdout = (result.stdout ?? '').trim()
  const stderr = (result.stderr ?? '').trim()
  if (allowFailure) {
    return { status: result.status, stdout, stderr }
  }
  if (result.status !== 0) {
    const detail = result.error?.message || stderr || stdout || `exit status ${String(result.status)}`
    throw new Error(`git ${args.join(' ')} failed: ${detail}`)
  }
  return stdout
}

function readContract(patchesDir = PATCHES_DIR) {
  const contractFile = patchesDir === PATCHES_DIR
    ? CONTRACT_FILE
    : join(patchesDir, 'desktop-ipc-contract.json')
  return JSON.parse(readFileSync(contractFile, 'utf8'))
}

function listPatches(patchesDir = PATCHES_DIR, only = undefined) {
  if (!existsSync(patchesDir)) return []
  const allPatchFiles = readdirSync(patchesDir)
    .filter((file) => file.endsWith('.patch'))
    .sort((a, b) => a.localeCompare(b))
  if (only === undefined) {
    return allPatchFiles.map((file) => join(patchesDir, file))
  }
  const selected = new Set()
  for (const prefix of only) {
    const matches = allPatchFiles.filter((file) => file === prefix || file.startsWith(`${prefix}-`))
    if (matches.length !== 1) {
      throw new Error(
        `upstream-apply: --only prefix ${JSON.stringify(prefix)} matched ${String(matches.length)} patch file(s): [${matches.join(', ')}]`,
      )
    }
    selected.add(matches[0])
  }
  return [...selected]
    .sort((a, b) => a.localeCompare(b))
    .map((file) => join(patchesDir, file))
}

function cleanStagedOrTrackedArtifacts(upstreamDir) {
  runGit(['checkout', '--', '.'], undefined, { upstreamDir })
  const statusOutput = runGit(['status', '--porcelain', '--ignored=no'], undefined, { upstreamDir })
  for (const line of statusOutput.split('\n')) {
    if (!line.startsWith('?? ')) continue
    const relPath = line.slice(3).trim()
    const topSegment = relPath.split('/')[0]
    if (PRESERVED_UNTRACKED_PATHS.has(topSegment)) continue
    if (relPath.endsWith('/lib') || relPath.includes('/lib/')) continue
    if (relPath.includes('/native/bin')) continue
    if (relPath.endsWith('/cua-helper.json')) continue
    runGit(['clean', '-fd', '--', relPath], undefined, { upstreamDir })
  }
}

export function applyUpstreamPatches({
  verifyCommit = true,
  noGit = false,
  only = undefined,
  upstreamDir = UPSTREAM_DIR,
  patchesDir = PATCHES_DIR,
} = {}) {
  if (noGit) {
    if (!existsSync(upstreamDir)) {
      throw new Error(`missing upstream source directory at ${upstreamDir}`)
    }
    const contract = readContract(patchesDir)
    if (typeof contract.tag !== 'string' || !contract.tag.startsWith('dsh-v')) {
      throw new Error(`invalid upstream contract tag in ${patchesDir}: ${JSON.stringify(contract.tag)}`)
    }
    const expectedVersion = contract.tag.slice('dsh-v'.length)
    const pkg = JSON.parse(readFileSync(join(upstreamDir, 'package.json'), 'utf8'))
    if (verifyCommit && pkg.version !== expectedVersion) {
      throw new Error(
        `upstream version mismatch: expected ${expectedVersion} (${contract.tag}), got ${String(pkg.version)}`,
      )
    }
    const patches = listPatches(patchesDir, only)
    if (patches.length === 0) {
      throw new Error(`upstream-apply (--no-git): no patch files selected from ${patchesDir}`)
    }
    const applied = []
    const alreadyApplied = []
    for (const patchPath of patches) {
      const normalizedPatch = readFileSync(patchPath, 'utf8').replace(/\r\n/g, '\n')
      // Allow self-contained container builds from a local worktree that already has patches applied.
      const reverseProbe = runGit(['apply', '--reverse', '--check', '-'], normalizedPatch, {
        upstreamDir,
        noGit: true,
        allowFailure: true,
      })
      if (reverseProbe.status === 0) {
        alreadyApplied.push(patchPath)
        continue
      }
      runGit(['apply', '--check', '-'], normalizedPatch, { upstreamDir, noGit: true })
      runGit(['apply', '-'], normalizedPatch, { upstreamDir, noGit: true })
      runGit(['apply', '--reverse', '--check', '-'], normalizedPatch, { upstreamDir, noGit: true })
      applied.push(patchPath)
    }
    return { mode: 'no-git', version: pkg.version, applied, alreadyApplied }
  }

  if (!existsSync(join(upstreamDir, '.git'))) {
    throw new Error(`missing upstream submodule at ${upstreamDir}; run git submodule update --init`)
  }
  const contract = readContract(patchesDir)
  const head = runGit(['rev-parse', 'HEAD'], undefined, { upstreamDir })
  if (verifyCommit && head !== contract.commit) {
    throw new Error(
      `upstream HEAD mismatch: expected ${contract.commit} (${contract.tag}), got ${head}`,
    )
  }

  cleanStagedOrTrackedArtifacts(upstreamDir)
  const patches = listPatches(patchesDir, only)
  for (const patchPath of patches) {
    const normalizedPatch = readFileSync(patchPath, 'utf8').replace(/\r\n/g, '\n')
    runGit(['apply', '--check', '-'], normalizedPatch, { upstreamDir })
    runGit(['apply', '-'], normalizedPatch, { upstreamDir })
  }
  return { commit: head, applied: patches }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const options = parseUpstreamApplyArgs()
  const result = applyUpstreamPatches(options)
  if (result.mode === 'no-git') {
    console.log(
      `upstream:apply ok (no-git, version=${result.version}, applied=${result.applied.length}, alreadyApplied=${result.alreadyApplied.length})`,
    )
  } else {
    console.log(
      `upstream:apply ok (commit=${result.commit.slice(0, 10)}, patches=${result.applied.length})`,
    )
  }
}
