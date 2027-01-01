/**
 * L0 Code-as-Truth coverage gate for DSMatrix public environment variables.
 * Verifies:
 * 1. Every public env var read by server/orchestrator/browser-pool/im-gateway/im-adapters
 *    entry points is registered in `apps/server/src/env-catalog.ts`.
 * 2. Zero duplicate `(component, name)` entries in `ENV_CATALOG`.
 * 3. Every secret/key/token/password/DATABASE_URL entry is marked `sensitive: true`.
 * 4. Every entry in `ENV_CATALOG` is documented in `docs/environment-variables.zh.md`.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ENV_CATALOG } from '../apps/server/src/env-catalog.ts'

const ROOT_DIR = resolve(import.meta.dirname, '..')

const ENV_READ_RE = /(?:process\.env|env)\s*(?:\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]|\.([A-Z][A-Z0-9_]+))|required\s*\(\s*env\s*,\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\)|base\s*\(\s*['"]([A-Z][A-Z0-9_]+)['"]|env(?:Int|Bool|Str|Float|Csv|Duration)\s*\([^)]*['"]([A-Z][A-Z0-9_]+)['"]/g

const IGNORED_ENV_NAMES = new Set([
  'NODE_ENV',
  'PATH',
  'LANG',
  'DISPLAY',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMDATA',
  'CREDENTIALS_DIRECTORY',
  'KUBERNETES_SERVICE_HOST',
  'KUBERNETES_SERVICE_PORT',
  // Standard proxy/TLS transport vars documented under desktop/im-gateway or Node runtime
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
])

const SENSITIVE_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|MASTER_KEY|UPSTREAM_KEY|AES_KEY|ENCRYPT_KEY|DATABASE_URL)$/u

function extractEnvNamesFromFiles(relPaths) {
  const found = new Set()
  for (const rel of relPaths) {
    const content = readFileSync(resolve(ROOT_DIR, rel), 'utf8')
    for (const match of content.matchAll(ENV_READ_RE)) {
      const name = match[1] || match[2] || match[3] || match[4] || match[5]
      if (!name || IGNORED_ENV_NAMES.has(name)) continue
      found.add(name)
    }
  }
  return found
}

// 1. No duplicates & mandatory sensitive marking
const seen = new Set()
const byComponent = new Map()
for (const entry of ENV_CATALOG) {
  const pair = `${entry.component}:${entry.name}`
  assert.ok(!seen.has(pair), `Duplicate ENV_CATALOG entry: ${pair}`)
  seen.add(pair)
  if (!byComponent.has(entry.component)) byComponent.set(entry.component, new Set())
  byComponent.get(entry.component).add(entry.name)
  if (SENSITIVE_NAME_RE.test(entry.name)) {
    assert.equal(entry.sensitive, true, `Sensitive env var ${pair} must declare sensitive: true`)
  }
  assert.ok(entry.summaryZh.trim().length > 0, `ENV_CATALOG ${pair} missing summaryZh`)
  assert.ok(entry.summaryEn.trim().length > 0, `ENV_CATALOG ${pair} missing summaryEn`)
}

// 2. Source coverage for each component
const COMPONENT_SOURCES = [
  ['server', [
    'apps/server/src/config.ts',
    'apps/server/src/db.ts',
    'apps/server/src/app-auth-guards.ts',
    'apps/server/src/gateway-dlp.ts',
  ]],
  ['orchestrator', ['packages/orchestrator/src/cli.ts']],
  ['browser-pool', ['packages/browser-pool/src/cli.ts', 'packages/browser-pool/src/pool.ts']],
  ['im-gateway', [
    'packages/im-gateway/src/cli.ts',
    'packages/im-adapters/src/endpoint-guard.ts',
    'packages/im-adapters/src/drivers/weixin-ilink.ts',
  ]],
]

const missingFromCatalog = []
for (const [component, files] of COMPONENT_SOURCES) {
  const declared = byComponent.get(component) ?? new Set()
  const used = extractEnvNamesFromFiles(files)
  for (const name of [...used].sort()) {
    if (!declared.has(name)) {
      missingFromCatalog.push(`${component}:${name}`)
    }
  }
}
assert.deepEqual(
  missingFromCatalog,
  [],
  'Public environment variable(s) missing from apps/server/src/env-catalog.ts:\n  ' + missingFromCatalog.join('\n  '),
)

// 3. Documentation coverage in docs/environment-variables.zh.md
const docText = readFileSync(resolve(ROOT_DIR, 'docs/environment-variables.zh.md'), 'utf8')
const missingFromDoc = []
for (const entry of ENV_CATALOG) {
  const token = '`' + entry.name + '`'
  if (!docText.includes(token)) {
    missingFromDoc.push(`${entry.component}:${entry.name}`)
  }
}
assert.deepEqual(
  missingFromDoc,
  [],
  'ENV_CATALOG entry(ies) missing from docs/environment-variables.zh.md:\n  ' + missingFromDoc.join('\n  '),
)

console.log(`check-env-catalog: ok (${ENV_CATALOG.length} cataloged env vars across ${byComponent.size} components verified against source and docs)`)
