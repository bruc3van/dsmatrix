import { readFileSync } from 'node:fs'

const PLACEHOLDER_VERSIONS = new Set(['', '0.0.0', '0.1.0'])

function readPackageVersionAt(url: URL): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(url, 'utf8')) as { version?: unknown }
    if (typeof pkg.version !== 'string') return undefined
    const trimmed = pkg.version.trim()
    return PLACEHOLDER_VERSIONS.has(trimmed) ? undefined : trimmed
  } catch (_readPkgErr) {
    // Missing or unreadable package metadata falls through to the next candidate.
    return undefined
  }
}

export function readRunnerVersion(): string {
  return readPackageVersionAt(new URL('../package.json', import.meta.url))
    ?? readPackageVersionAt(new URL('../../../package.json', import.meta.url))
    ?? '0.0.0'
}
