import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasOnePxNeutralBorder, scanJsxOpeningTags } from '../../lib/ui-guard-utils.mjs'
import { formatRemoteError, formatUnknownError } from '../../../packages/knowledge-plugin/src/client/format.ts'
import { en as kbEn, zh as kbZh } from '../../../packages/knowledge-plugin/src/client/locales.ts'
import { extractErrorMessage } from '../../../packages/knowledge-plugin/src/host/sync-types.ts'
import { resolveShareTargetPath } from '../../../packages/knowledge-plugin/src/client/context-menu.ts'
import { canMaintainKnowledgePath, canUploadToKnowledgePrefix, defaultKnowledgeUploadPrefix } from '../../../packages/knowledge-plugin/src/shared/types.ts'
import { root, pluginDir } from './harness.mjs'

export async function runManifestAndGuardrailsPhase(ctx) {
assert.ok(existsSync(join(pluginDir, 'package.json')), 'missing .build/knowledge-plugin/package.json')
assert.ok(existsSync(join(pluginDir, 'lib', 'index.js')), 'missing .build/knowledge-plugin/lib/index.js')
assert.ok(existsSync(join(pluginDir, 'lib', 'client.js')), 'missing .build/knowledge-plugin/lib/client.js')

const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
assert.equal(manifest.name, '@dsmatrix/plugin-knowledge')
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-api-gateway'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-commands'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-input-trigger'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-commands'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-input-trigger'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-session-panel'))
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))

const hostSource = readFileSync(join(pluginDir, 'lib', 'index.js'), 'utf8')
assert.doesNotMatch(hostSource, /from\s+["']@deepseek-ai\//, 'host bundle must have zero bare @deepseek-ai imports')
assert.ok(hostSource.includes('submitDocumentFromSession(sessionId,filePath,spaceId,targetRelPath'), 'minifyIdentifiers must be false')

const clientSource = readFileSync(join(pluginDir, 'lib', 'client.js'), 'utf8')
assert.match(clientSource, /^window\.__ModuleLoader__\.load\(\{\s*id:\s*['"]@dsmatrix\/plugin-knowledge['"]/)

// CSS static guardrails for knowledge-plugin client styles (docs/ui-design-guide.md)
const { CSS: rawCss } = await import('../../../packages/knowledge-plugin/src/client/styles.ts')
assert.ok(rawCss.length > 0, 'styles.ts must export non-empty CSS')
assert.doesNotMatch(rawCss, /#[0-9a-fA-F]{3,8}\b/, 'styles.ts must not contain hardcoded hex colors')
assert.doesNotMatch(rawCss, /\brgba?\s*\(/i, 'styles.ts must not contain hardcoded rgb/rgba colors')
assert.doesNotMatch(rawCss, /--dsw-static-/i, 'styles.ts must not reference --dsw-static-*')
assert.doesNotMatch(rawCss, /data-ds-dark-theme|\.dark\b/i, 'styles.ts must not contain dark theme selectors')
assert.doesNotMatch(rawCss, /::-webkit-scrollbar/i, 'styles.ts must not customize ::-webkit-scrollbar')
assert.doesNotMatch(rawCss, /:has\(/i, 'styles.ts must use explicit state classes instead of :has()')
for (const cssLine of rawCss.split(/\r?\n/)) {
  assert.equal(hasOnePxNeutralBorder(cssLine), false, `styles.ts neutral borders must use 0.5px: ${cssLine.trim()}`)
}
assert.doesNotMatch(rawCss, /--(?:border-subtle|bg-elevated|bg-hover|bg-subtle|fg-primary)\b/, 'styles.ts must not use non-DSW legacy variables')
for (const m of rawCss.matchAll(/border-radius:\s*([^;}]+)/gi)) {
  const val = m[1].trim()
  if (val === '0' || val === 'inherit') continue
  assert.ok(val.includes('var(--dsw-radius-') || /(?:50%|100%|999px|9999px)/.test(val), `styles.ts border-radius must use --dsw-radius-* or circular/pill value, found ${val}`)
}
for (const block of rawCss.matchAll(/\{([^{}]*border-radius:\s*[^;}]*(?:50%|100%|999px|9999px)[^{}]*)\}/gi)) {
  assert.match(block[1], /corner-shape:\s*round/, 'styles.ts circular/pill radii must pair with corner-shape: round')
}
{
  const kbClientDir = join(root, 'packages', 'knowledge-plugin', 'src', 'client')
  const collectKbTsx = (dir, prefix = '') => {
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...collectKbTsx(full, rel))
      else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push({ rel, full })
    }
    return out
  }
  const kbRawSelects = []
  const kbNativeTitles = []
  for (const { rel, full } of collectKbTsx(kbClientDir)) {
    const src = readFileSync(full, 'utf8')
    if (/<select\b/.test(src)) kbRawSelects.push(rel)
    for (const tag of scanJsxOpeningTags(src)) {
      if (tag.tagName !== 'iframe' && /(?<![.\w-])title\s*=(?!=)/.test(tag.attrsText)) {
        kbNativeTitles.push(`${rel}:L${tag.line}: <${tag.tagName} title=...>`)
      }
    }
  }
  assert.deepEqual(kbRawSelects, [], 'knowledge-plugin TSX must not use raw <select>:\n' + kbRawSelects.join('\n'))
  assert.deepEqual(kbNativeTitles, [], 'knowledge-plugin HTML elements must use Tooltip instead of native title:\n' + kbNativeTitles.join('\n'))
}
assert.match(rawCss, /\.dsh_kb_searchSnippet\s*\{[^}]*font-size:\s*11px;[^}]*line-height:\s*14px;/u, 'M6-14: .dsh_kb_searchSnippet must use paired 11px/14px typography scale')
for (const m of rawCss.matchAll(/font-weight\s*:\s*(\d+)/gi)) {
  assert.ok(Number(m[1]) <= 500, `styles.ts font-weight must be <= 500, found ${m[1]}`)
}
{
  // Strip @media (hover: hover) { ... } blocks and verify zero bare :hover remain.
  let stripped = ''
  let i = 0
  while (i < rawCss.length) {
    const idx = rawCss.indexOf('@media (hover: hover)', i)
    if (idx === -1) { stripped += rawCss.slice(i); break }
    stripped += rawCss.slice(i, idx)
    const open = rawCss.indexOf('{', idx)
    if (open === -1) break
    let depth = 0
    let j = open
    for (; j < rawCss.length; j += 1) {
      if (rawCss[j] === '{') depth += 1
      else if (rawCss[j] === '}') {
        depth -= 1
        if (depth === 0) { j += 1; break }
      }
    }
    i = j
  }
  assert.doesNotMatch(stripped, /:hover\b/, 'all :hover rules in styles.ts must be wrapped inside @media (hover: hover)')
}
// Verify resolveShareTargetPath prefers direct-write maintainPrefixes for directory maintainers and skips single-file prefixes
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: [] }, 'report.xlsx'), 'shared/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: ['finance/daily'] }, 'report.xlsx'), 'finance/daily/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'read', maintainPrefixes: [] }, 'report.xlsx'), 'shared/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: ['reports/spec.md'] }, 'report.xlsx', new Set(['reports/spec.md'])), 'shared/report.xlsx')
assert.equal(resolveShareTargetPath({ permission: 'maintain', maintainPrefixes: ['reports/spec.md', 'finance/daily'] }, 'report.xlsx', new Set(['reports/spec.md'])), 'finance/daily/report.xlsx')
// C5-2: single-file maintainPrefixes must not become default upload directory or subtree maintain root
const singleFileSpace = { permission: 'read', maintainPrefixes: ['reports/spec.md'], allowContributions: false }
const knownSingleFiles = new Set(['reports/spec.md'])
assert.equal(canMaintainKnowledgePath(singleFileSpace, 'reports/spec.md', knownSingleFiles), true)
assert.equal(canMaintainKnowledgePath(singleFileSpace, 'reports/spec.md/child.txt', knownSingleFiles), false)
assert.equal(canUploadToKnowledgePrefix(singleFileSpace, 'reports/spec.md', knownSingleFiles), false)
assert.equal(defaultKnowledgeUploadPrefix(singleFileSpace, knownSingleFiles), null)
assert.equal(defaultKnowledgeUploadPrefix({ permission: 'read', maintainPrefixes: ['reports/spec.md', 'finance/daily'], allowContributions: false }, knownSingleFiles), 'finance/daily')

// Friendly error formatting & host error extraction regression checks
{
  const tZh = (key) => kbZh[key] ?? key
  const tEn = (key) => kbEn[key] ?? key

  assert.equal(
    formatRemoteError({ message: 'file exceeds limit of 52428800 bytes' }, 'fallback', tZh),
    '文件大小超过单文件上限（50 MB），如需上传更大文件请联系管理员在控制台调整配额',
  )
  assert.equal(
    formatRemoteError({ message: 'file exceeds limit of 52428800 bytes' }, 'fallback', tEn),
    'File exceeds the single-file size limit (50 MB). Ask an administrator to raise the quota in the Admin Console.',
  )
  assert.equal(
    formatRemoteError({ message: 'kb_file_too_large:104857600' }, 'fallback', tZh),
    '文件大小超过单文件上限（100 MB），如需上传更大文件请联系管理员在控制台调整配额',
  )
  assert.equal(
    formatRemoteError({ message: 'upload failed (413): {"error":"kb_file_too_large","message":"file exceeds limit of 52428800 bytes"}' }, 'fallback', tZh),
    '文件大小超过单文件上限（50 MB），如需上传更大文件请联系管理员在控制台调整配额',
  )
  assert.equal(formatRemoteError({ code: 'kb_quota_exceeded' }, 'fallback', tZh), kbZh['err.quotaExceeded'])
  assert.equal(formatRemoteError({ code: 'kb_space_quota_exceeded' }, 'fallback', tZh), kbZh['err.spaceQuotaExceeded'])
  assert.equal(formatRemoteError({ code: 'kb_storage_full' }, 'fallback', tZh), kbZh['err.storageFull'])
  assert.equal(formatRemoteError({ code: 'kb_path_conflict' }, 'fallback', tZh), kbZh['err.pathConflict'])
  assert.equal(formatRemoteError({ message: 'too many concurrent uploads' }, 'fallback', tZh), kbZh['err.tooManyUploads'])
  assert.equal(formatRemoteError({ message: 'http_413_payload_too_large' }, 'fallback', tZh), kbZh['err.payloadTooLarge'])
  assert.equal(formatUnknownError(new Error('file exceeds limit of 52428800 bytes'), 'fallback', tZh), '文件大小超过单文件上限（50 MB），如需上传更大文件请联系管理员在控制台调整配额')

  const json413 = new Response(JSON.stringify({ error: 'kb_file_too_large', message: 'file exceeds limit of 52428800 bytes' }), { status: 413 })
  assert.equal(await extractErrorMessage(json413, 'upload failed'), 'kb_file_too_large:52428800')
  const html413 = new Response('<html><head><title>413 Request Entity Too Large</title></head><body>nginx</body></html>', { status: 413 })
  assert.equal(await extractErrorMessage(html413, 'upload failed'), 'http_413_payload_too_large')
  const html502 = new Response('<html><body>502 Bad Gateway</body></html>', { status: 502 })
  assert.equal(await extractErrorMessage(html502, 'upload failed'), 'upload failed (502)')
  assert.equal(formatRemoteError({ message: 'upload failed (502)' }, 'fallback', tZh), '服务暂时不可用（HTTP 502），请稍后重试')
}

console.log('✓ .build/knowledge-plugin manifest, ModuleLoader handshake, minifyIdentifiers: false, and CSS guardrails verified')

  Object.assign(ctx, { clientSource })
}
