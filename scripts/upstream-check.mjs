import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { validatePatchManifest } from './check-architecture-boundaries.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness')
const PATCHES_DIR = join(ROOT_DIR, 'upstream-patches')
const CONTRACT_FILE = join(PATCHES_DIR, 'desktop-ipc-contract.json')
const MAIN_TS_REL = 'apps/desktop/src/main.ts'
const MAX_MAIN_TS_CHANGED_LINES = 190

const REQUIRED_MAIN_HOOKS = [
  'singleInstance',
  'beforeBoot',
  'afterApplyRelease',
  'hostLaunchOptions',
  'updater',
  'brandingAndBridge',
  'aboutInfo',
  'filterApplicationMenu',
  'recoveryArgs',
  'welcomeFetch',
  'onFatalError',
  'dispose',
  'currentDshHome',
]

function runGit(args, input) {
  const result = spawnSync('git', ['-C', UPSTREAM_DIR, ...args], {
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim()
    throw new Error(`git ${args.join(' ')} failed: ${detail}`)
  }
  return result.stdout
}

function listPatches() {
  if (!existsSync(PATCHES_DIR)) return []
  return readdirSync(PATCHES_DIR)
    .filter((file) => file.endsWith('.patch'))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => join(PATCHES_DIR, file))
}

function parseDesktopIpcKeys(ipcSource) {
  const match = /export const DESKTOP_IPC = \{([\s\S]*?)\} as const/u.exec(ipcSource)
  if (!match) throw new Error('unable to locate DESKTOP_IPC in upstream apps/desktop/src/ipc.ts')
  const body = match[1]
  const entries = {}
  for (const line of body.split('\n')) {
    const entryMatch = /^\s*([A-Za-z0-9_]+)\s*:\s*'([^']+)'\s*,?\s*$/u.exec(line)
    if (entryMatch) entries[entryMatch[1]] = entryMatch[2]
  }
  return entries
}

function checkIpcContract(contract) {
  const ipcPath = join(UPSTREAM_DIR, 'apps', 'desktop', 'src', 'ipc.ts')
  const actual = parseDesktopIpcKeys(readFileSync(ipcPath, 'utf8'))
  const expected = contract.channels
  const actualKeys = Object.keys(actual)
  const expectedKeys = Object.keys(expected)

  const added = actualKeys.filter((k) => !Object.hasOwn(expected, k))
  const removed = expectedKeys.filter((k) => !Object.hasOwn(actual, k))
  const changed = actualKeys.filter((k) => Object.hasOwn(expected, k) && actual[k] !== expected[k])
  if (added.length > 0 || removed.length > 0 || changed.length > 0) {
    throw new Error(
      `DESKTOP_IPC contract drift detected: added=[${added.join(',')}] removed=[${removed.join(',')}] changed=[${changed.join(',')}]`,
    )
  }
  return actualKeys.length
}

function checkReversibilityAndCleanTree(patches) {
  const changedFiles = new Set()
  const patchTexts = patches.map((patchPath) => readFileSync(patchPath, 'utf8').replace(/\r\n/g, '\n'))
  for (const text of patchTexts) {
    runGit(['apply', '--reverse', '--check', '-'], text)
    for (const match of text.matchAll(/^diff --git a\/(.+?) b\/(.+?)$/gm)) {
      changedFiles.add(match[2])
    }
  }
  if (patchTexts.length > 1) {
    runGit(['apply', '--reverse', '--check', '-'], [...patchTexts].reverse().join('\n'))
  }

  const staged = runGit(['diff', '--cached', '--name-only'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (staged.length > 0) {
    throw new Error(`upstream has unexpected staged modifications: ${staged.join(', ')}`)
  }

  const actualModified = runGit(['diff', '--name-only'])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const unpatched = actualModified.filter((file) => !changedFiles.has(file))
  if (unpatched.length > 0) {
    throw new Error(`upstream has unpatched modified files: ${unpatched.join(', ')}`)
  }
  const missingPatchEffect = [...changedFiles].filter((file) => !actualModified.includes(file))
  if (missingPatchEffect.length > 0) {
    throw new Error(`upstream patch targets are not currently applied: ${missingPatchEffect.join(', ')}`)
  }
}

function checkMainHooksIfPatched(patches) {
  const mainPatch = patches.find((p) => p.endsWith('03-main-and-preload-pro-hooks.patch'))
  if (!mainPatch) return { checked: false, changedLines: 0 }

  const diffText = runGit(['diff', '--unified=0', '--', MAIN_TS_REL])
  let changedLines = 0
  for (const line of diffText.split('\n')) {
    if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) {
      changedLines++
    }
  }
  if (changedLines > MAX_MAIN_TS_CHANGED_LINES) {
    throw new Error(
      `apps/desktop/src/main.ts diff budget exceeded: ${changedLines} > ${MAX_MAIN_TS_CHANGED_LINES} lines`,
    )
  }
  const mainSource = readFileSync(join(UPSTREAM_DIR, MAIN_TS_REL), 'utf8')
  const missingHooks = REQUIRED_MAIN_HOOKS.filter((hook) => !mainSource.includes(hook))
  if (missingHooks.length > 0) {
    throw new Error(`missing required Pro hook slot(s) in main.ts: ${missingHooks.join(', ')}`)
  }
  const preloadAppSource = readFileSync(join(UPSTREAM_DIR, 'apps', 'desktop', 'src', 'preload-app.ts'), 'utf8')
  if (preloadAppSource.includes('installMandatoryUpdateOverlay') || preloadAppSource.includes('dsh-desktop:mandatory-status')) {
    throw new Error('apps/desktop/src/preload-app.ts must not invoke mandatory update IPC when main.ts disables DesktopMandatoryUpdateWindow under proHooks')
  }
  return { checked: true, changedLines }
}

function checkNoUpstreamImportsInPro() {
  const proDir = join(ROOT_DIR, 'src', 'pro')
  if (!existsSync(proDir)) return
  const stack = [proDir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
        continue
      }
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/u.test(entry.name)) continue
      const content = readFileSync(fullPath, 'utf8')
      const hasUpstreamImport = /(?:^|\n)\s*import\s+(?:type\s+)?(?:[\s\S]*?\bfrom\s+)?['"][^'"\n]*(?:upstream\/deepseek-harness|@deepseek-ai\/)|(?:^|\n)\s*export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+['"][^'"\n]*(?:upstream\/deepseek-harness|@deepseek-ai\/)|\b(?:import|require)\s*\(\s*['"][^'"\n]*(?:upstream\/deepseek-harness|@deepseek-ai\/)/u.test(content)
      if (hasUpstreamImport) {
        throw new Error(`src/pro isolation violation in ${fullPath}: must not import upstream packages`)
      }
    }
  }
}

export function checkUpstream() {
  if (!existsSync(join(UPSTREAM_DIR, '.git'))) {
    throw new Error(`missing upstream submodule at ${UPSTREAM_DIR}`)
  }
  const contract = JSON.parse(readFileSync(CONTRACT_FILE, 'utf8'))
  const head = runGit(['rev-parse', 'HEAD']).trim()
  if (head !== contract.commit) {
    throw new Error(`upstream HEAD mismatch: expected ${contract.commit}, got ${head}`)
  }

  const patches = listPatches()
  checkReversibilityAndCleanTree(patches)
  const mainCheck = checkMainHooksIfPatched(patches)
  const channelCount = checkIpcContract(contract)
  checkNoUpstreamImportsInPro()
  validatePatchManifest(PATCHES_DIR)

  return { commit: head, patches: patches.length, channelCount, mainCheck }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const result = checkUpstream()
  console.log(
    `upstream:check ok (commit=${result.commit.slice(0, 10)}, patches=${result.patches}, ipcChannels=${result.channelCount}, mainHooks=${result.mainCheck.checked ? `${result.mainCheck.changedLines} lines` : 'pending'})`,
  )
}
