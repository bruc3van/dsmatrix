import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')

export const PRODUCTION_LINE_LIMIT = 1000
export const SCRIPT_LINE_LIMIT = 1200
export const HARD_MAX_LINES = 2000
export const BASELINE_PATH = 'scripts/file-size.baseline.json'

const REQUIRED_AREAS = ['src/', 'packages/', 'apps/', 'scripts/']
const EXCLUDED_PREFIXES = [
  'upstream/',
  'dist/',
  '.build/',
  'node_modules/',
  'shots/',
  'apps/console/dist/',
  'apps/server/office-skills/',
  'apps/server/preset-skills/',
]
const TRACKED_EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx|css)$/u

function isTrackedFile(file) {
  if (!TRACKED_EXTENSIONS.test(file)) return false
  return !EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix))
}

export function countLines(text) {
  if (text.length === 0) return 0
  return text.replace(/\r?\n$/u, '').split(/\r?\n/u).length
}

export function lineLimitFor(file, productionLimit = PRODUCTION_LINE_LIMIT, scriptLimit = SCRIPT_LINE_LIMIT) {
  return file.startsWith('scripts/') ? scriptLimit : productionLimit
}

export function listFileSizeSources(repoRoot, { requireAllAreas = true } = {}) {
  const raw = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const files = [...new Set(
    raw
      .split('\0')
      .map((file) => file.replaceAll('\\', '/'))
      .filter(isTrackedFile),
  )].sort()
  const present = files.filter((file) => {
    const stat = lstatSync(resolve(repoRoot, file), { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) {
      throw new Error(`check:file-size: source symlink is unsupported: ${file}`)
    }
    return stat?.isFile() === true
  })
  if (requireAllAreas) {
    for (const area of REQUIRED_AREAS) {
      if (!present.some((file) => file.startsWith(area))) {
        throw new Error(`check:file-size: source discovery found no files under ${area}`)
      }
    }
  }
  return present
}

function parseBaseline(raw, baselinePath) {
  const parsed = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`check:file-size: invalid baseline object in ${baselinePath}`)
  }
  for (const [file, maxLines] of Object.entries(parsed)) {
    if (!Number.isInteger(maxLines) || maxLines <= 0) {
      throw new Error(`check:file-size: invalid baseline line count for ${file}`)
    }
  }
  return parsed
}

function sortObject(obj) {
  const out = {}
  for (const key of Object.keys(obj).sort()) {
    out[key] = obj[key]
  }
  return out
}

export function verifyFileSize(repoRoot = ROOT_DIR, options = {}) {
  const {
    prune = false,
    allowStale = false,
    baselinePath = BASELINE_PATH,
    productionLimit = PRODUCTION_LINE_LIMIT,
    scriptLimit = SCRIPT_LINE_LIMIT,
    hardMaxLines = HARD_MAX_LINES,
    requireAllAreas = true,
  } = options

  const files = listFileSizeSources(repoRoot, { requireAllAreas })
  const observed = new Map()
  const hardViolations = []
  for (const file of files) {
    const lines = countLines(readFileSync(resolve(repoRoot, file), 'utf8'))
    const limit = lineLimitFor(file, productionLimit, scriptLimit)
    observed.set(file, { lines, limit })
    if (lines > hardMaxLines) {
      hardViolations.push(`  - ${file} (${lines} > hard ceiling ${hardMaxLines} lines)`)
    }
  }
  if (hardViolations.length > 0) {
    throw new Error(
      `check:file-size: file(s) exceed hard ceiling of ${hardMaxLines} lines:\n${hardViolations.join('\n')}`,
    )
  }

  const baselineFile = resolve(repoRoot, baselinePath)
  const baseline = parseBaseline(readFileSync(baselineFile, 'utf8'), baselinePath)
  for (const [file, maxLines] of Object.entries(baseline)) {
    const limit = lineLimitFor(file, productionLimit, scriptLimit)
    if (maxLines > hardMaxLines) {
      throw new Error(`check:file-size: baseline entry for ${file} (${maxLines}) exceeds hard ceiling ${hardMaxLines}`)
    }
    if (maxLines <= limit) {
      throw new Error(`check:file-size: baseline entry for ${file} (${maxLines}) does not exceed limit ${limit}; remove it from ${baselinePath}`)
    }
  }
  const violations = []
  for (const [file, info] of observed) {
    if (info.lines <= info.limit) continue
    if (!Object.hasOwn(baseline, file)) {
      violations.push(`  - ${file} (${info.lines} > limit ${info.limit} lines; new oversized file)`)
    } else if (info.lines > baseline[file]) {
      violations.push(`  - ${file} (${info.lines} > baseline ${baseline[file]} lines; file grew past ratchet)`)
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `check:file-size: oversized file violation(s); split modules to stay under ${productionLimit} (prod) / ${scriptLimit} (scripts) lines:\n${violations.join('\n')}`,
    )
  }

  const nextBaseline = {}
  const retired = []
  const shrunk = []
  for (const [file, maxLines] of Object.entries(baseline)) {
    const info = observed.get(file)
    if (!info || info.lines <= info.limit) {
      retired.push(file)
      continue
    }
    if (info.lines < maxLines) {
      shrunk.push({ file, from: maxLines, to: info.lines })
      nextBaseline[file] = info.lines
    } else {
      nextBaseline[file] = maxLines
    }
  }

  if (prune && (retired.length > 0 || shrunk.length > 0)) {
    const sorted = sortObject(nextBaseline)
    writeFileSync(baselineFile, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8')
    return {
      baselined: Object.keys(sorted).length,
      pruned: retired.length,
      shrunk: shrunk.length,
      retired: 0,
    }
  }

  if (!allowStale && retired.length > 0) {
    const details = retired.map((file) => `  - ${file}`).join('\n')
    throw new Error(
      `check:file-size: ${retired.length} retired baseline entry(ies) remain in ${baselinePath}; run with --prune to tighten the baseline:\n${details}`,
    )
  }

  return {
    baselined: Object.keys(baseline).length,
    pruned: 0,
    shrunk: shrunk.length,
    retired: retired.length,
  }
}

export function parseFileSizeCliArgs(argv = process.argv.slice(2)) {
  let prune = false
  let allowStale = false
  for (const arg of argv) {
    if (arg === '--prune') prune = true
    else if (arg === '--allow-stale') allowStale = true
    else throw new Error(`check:file-size: unknown argument ${JSON.stringify(arg)} (expected --prune or --allow-stale)`)
  }
  return { prune, allowStale }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { prune, allowStale } = parseFileSizeCliArgs(process.argv.slice(2))
  const result = verifyFileSize(ROOT_DIR, { prune, allowStale })
  console.log(`✓ file-size verified (new=0, hardCap=${HARD_MAX_LINES}, prodLimit=${PRODUCTION_LINE_LIMIT}, scriptLimit=${SCRIPT_LINE_LIMIT}, baselined=${result.baselined})`)
  if (result.pruned > 0 || (prune && result.shrunk > 0)) {
    console.log(`check:file-size: pruned ${result.pruned} retired entry(ies) and tightened ${result.shrunk} shrunk entry(ies) in ${BASELINE_PATH}.`)
  } else if (result.shrunk > 0) {
    console.log(`check:file-size: ${result.shrunk} shrunk entry(ies) can be tightened with --prune.`)
  }
}
