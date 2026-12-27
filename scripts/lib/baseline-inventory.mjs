import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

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
const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx)$/u

export function isInventorySource(file) {
  if (!SOURCE_EXTENSIONS.test(file)) return false
  return !EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix))
}

// Hash AST tokens rather than raw text so formatting and comment edits preserve the baseline key.
export function syntaxFingerprint(node, source) {
  const tokens = []
  const visit = (child) => {
    if (ts.isJSDoc(child)) return
    if (ts.isToken(child)) tokens.push(child.getText(source))
    else child.getChildren(source).forEach(visit)
  }
  visit(node)
  return createHash('sha256').update(JSON.stringify(tokens)).digest('hex')
}

export function listInventorySources(repoRoot, gateName) {
  const raw = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const files = [...new Set(
    raw
      .split('\0')
      .map((file) => file.replaceAll('\\', '/'))
      .filter(isInventorySource),
  )].sort()
  const present = files.filter((file) => {
    const stat = lstatSync(resolve(repoRoot, file), { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) {
      throw new Error(`${gateName}: source symlink is unsupported: ${file}`)
    }
    return stat?.isFile() === true
  })
  for (const area of REQUIRED_AREAS) {
    if (!present.some((file) => file.startsWith(area))) {
      throw new Error(`${gateName}: source discovery found no files under ${area}`)
    }
  }
  return present
}

export function countInventory(findings) {
  const counts = {}
  for (const finding of findings) {
    const byFile = counts[finding.file] ?? (counts[finding.file] = {})
    byFile[finding.fingerprint] = (byFile[finding.fingerprint] ?? 0) + 1
  }
  const sorted = {}
  for (const file of Object.keys(counts).sort()) {
    const entries = {}
    for (const fingerprint of Object.keys(counts[file]).sort()) {
      entries[fingerprint] = counts[file][fingerprint]
    }
    sorted[file] = entries
  }
  return sorted
}

function parseBaseline(raw, baselinePath, gateName) {
  const parsed = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${gateName}: invalid baseline object in ${baselinePath}`)
  }
  for (const [file, byFingerprint] of Object.entries(parsed)) {
    if (typeof byFingerprint !== 'object' || byFingerprint === null || Array.isArray(byFingerprint)) {
      throw new Error(`${gateName}: invalid baseline entry for ${file}`)
    }
    for (const [fingerprint, count] of Object.entries(byFingerprint)) {
      if (!Number.isInteger(count) || count <= 0) {
        throw new Error(`${gateName}: invalid baseline count for ${file}:${fingerprint}`)
      }
    }
  }
  return parsed
}

export function verifyInventory(gate, repoRoot, options = {}) {
  const { prune = false, allowStale = false } = options
  const findings = gate.scan(repoRoot)
  const observed = countInventory(findings)
  const baselineFile = resolve(repoRoot, gate.baselinePath)

  const baseline = parseBaseline(readFileSync(baselineFile, 'utf8'), gate.baselinePath, gate.name)
  const remaining = {}
  for (const [file, byFingerprint] of Object.entries(baseline)) {
    remaining[file] = { ...byFingerprint }
  }

  const unexpected = []
  for (const finding of findings) {
    const available = remaining[finding.file]?.[finding.fingerprint] ?? 0
    if (available > 0) {
      remaining[finding.file][finding.fingerprint] = available - 1
    } else {
      unexpected.push(finding)
    }
  }

  if (unexpected.length > 0) {
    const details = unexpected.map((finding) => `  - ${gate.describe(finding)}`).join('\n')
    throw new Error(`${gate.name}: ${gate.rejection}\n${details}`)
  }

  let stale = 0
  const staleFiles = []
  for (const [file, byFingerprint] of Object.entries(remaining)) {
    let fileStale = 0
    for (const left of Object.values(byFingerprint)) fileStale += left
    if (fileStale > 0) {
      stale += fileStale
      staleFiles.push(`  - ${file} (${fileStale} retired entry(ies))`)
    }
  }

  if (prune && stale > 0) {
    writeFileSync(baselineFile, `${JSON.stringify(observed, null, 2)}\n`, 'utf8')
    return { count: findings.length, pruned: stale, stale: 0 }
  }

  if (!allowStale && stale > 0) {
    throw new Error(
      `${gate.name}: ${stale} retired baseline entry(ies) remain in ${gate.baselinePath}; run with --prune to tighten the baseline:\n${staleFiles.join('\n')}`,
    )
  }

  return { count: findings.length, pruned: 0, stale }
}

export function runInventoryGate(gate, repoRoot) {
  const prune = process.argv.includes('--prune')
  const allowStale = process.argv.includes('--allow-stale')
  const result = verifyInventory(gate, repoRoot, { prune, allowStale })
  console.log(gate.success(result.count))
  if (result.pruned > 0) {
    console.log(`${gate.name}: pruned ${result.pruned} retired baseline entry(ies) from ${gate.baselinePath}.`)
  } else if (result.stale > 0) {
    console.log(`${gate.name}: ${result.stale} retired baseline entry(ies) can be removed with --prune.`)
  }
}
