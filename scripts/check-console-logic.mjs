/**
 * Console pure-logic checks: smart paste, MCP JSON import, organization-tree
 * cycle safety, plugin install specs, and the line diff's edit-script invariant.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { hasOnePxNeutralBorder, hasTopLevelObjectProp, isHoverHoverMedia, scanConsoleHCalls, scanJsxOpeningTags } from './lib/ui-guard-utils.mjs'

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => 'zh', setItem: () => undefined } })
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' } })
Object.defineProperty(globalThis, 'document', { value: { documentElement: {}, cookie: '' } })

const { parsePastedConfig } = await import('../apps/console/src/paste.ts')
const { mcpJsonErrorText, parseMcpJson, parseMcpJsonDetailed } = await import('../apps/console/src/mcp-json.ts')
const { loc } = await import('../apps/console/src/localized.ts')
const { buildOrgTree } = await import('../apps/console/src/org-tree.ts')
const { sameDirtyScope } = await import('../apps/console/src/hash-scope.ts')
const { absolute, diffLines, safeHttpUrl, timestamp } = await import('../apps/console/src/ui.ts')
const { hostedFeedTransportState, isLegacyHttpBlockedClientVersion, missingFleetPlatforms, parseInstallerFilename } = await import('../apps/console/src/page-updates.ts')
const { MCP_USAGE_STATUS_FILTERS, MODEL_USAGE_STATUS_FILTERS, usageQuery, usageStatusMeta } = await import('../apps/console/src/page-usage.ts')
const {
  addReasoningLevel, CATALOG_MODEL_ID, guessModelSpec, INPUT_MODALITIES, MCP_PRESETS, removeReasoningLevel, renameReasoningLevel, REASONING_LEVELS, setReasoningWire,
} = await import('../apps/console/src/presets.ts')
const { buildKnowledgeSelectionMap, createProfileResolver, effectiveProfilesForUser, installSpec, companyModelRoute, formatPluginSpecVersion, mergeMarketPluginSelection, pluginRegistryMismatchWarning, serializeKnowledgeSelectionMap } = await import('../apps/console/src/page-profiles.ts')
const { SAFE_PLUGIN_ICON_DATA_URL_RE } = await import('../apps/console/src/page-market.ts')
const {
  SCENE_CATEGORIES, SCENE_PACKS, SCENE_POLICIES, buildPackSpec, defaultTargets, keywordMatches, matchDepartments, pickDefaultModel, shouldAutoSelectPack,
} = await import('../apps/console/src/scene-packs.ts')
const { EN } = await import('../apps/console/src/i18n-en.ts')
const {
  ALLOWED_SVG_ATTRS, ALLOWED_SVG_ELEMENTS, MAX_SVG_DEPTH, MODEL_INPUT_MODALITIES, MODEL_REASONING_LEVELS, validateProfileSpec,
} = await import('@dsmatrix/protocol')
const { CATALOG_MODEL_ID: SERVER_CATALOG_MODEL_ID } = await import('../apps/server/src/metering.ts')
const {
  ALLOWED_SVG_ATTRS: CONSOLE_SVG_ATTRS, ALLOWED_SVG_ELEMENTS: CONSOLE_SVG_ELEMENTS, MAX_SVG_DEPTH: CONSOLE_MAX_SVG_DEPTH,
} = await import('../apps/console/src/page-branding.ts')
const { isAllowedOidcIssuer } = await import('../apps/console/src/page-identity.ts')
const { actionTone, apiDownload, createRequestSignal, deviceState, setUnauthorizedHandler, verifiedDownload } = await import('../apps/console/src/api.ts')
const { analyzeUserQuotaInteractions, countQuotaAlerts, resetText } = await import('../apps/console/src/page-quotas.ts')
const {
  chunkSkillBatch, deriveSkillId, discoverSkillFolders, isIgnoredSkillPath, normalizeSkillId, parseSkillFrontmatter,
} = await import('../apps/console/src/skill-import.ts')
const {
  buildDirectoryTree, directoryBreadcrumbs, fileTypeIconName, suggestSpaceSlug,
} = await import('../apps/console/src/page-knowledge.ts')
const { parseMarkdownBlocks, parseMarkdownInline } = await import('../apps/console/src/markdown.ts')

describe('console pure logic and static design guards', () => {
test('smart paste, MCP JSON, org tree, diff edit scripts, scene packs, updates, and usage filters', () => {
// Smart paste: curl, dotenv/OpenAI-style variables, OpenCode JSON and labelled plain text.
const curl = parsePastedConfig('curl https://api.deepseek.com/chat/completions -H "Authorization: Bearer sk-test123456789" -d \'{"model":"deepseek-chat"}\'')
assert.equal(curl.baseUrl, 'https://api.deepseek.com')
assert.equal(curl.apiKey, 'sk-test123456789')
assert.deepEqual(curl.models, ['deepseek-chat'])

const env = parsePastedConfig('OPENAI_BASE_URL=https://api.openai.com/v1\nOPENAI_API_KEY=sk-env123456789\nOPENAI_MODEL=gpt-4o')
assert.deepEqual([env.baseUrl, env.apiKey, env.models], ['https://api.openai.com/v1', 'sk-env123456789', ['gpt-4o']])

const openCode = parsePastedConfig('{"provider":{"acme":{"options":{"baseURL":"https://llm.example.com/v1","apiKey":"sk-json123456789"},"models":{"chat":{}}}}}')
assert.deepEqual([openCode.baseUrl, openCode.apiKey, openCode.models], ['https://llm.example.com/v1', 'sk-json123456789', ['chat']])

const plain = parsePastedConfig('Base URL: https://llm.example.com/v1\nAPI Key: sk-plain123456789\nModel: chat')
assert.deepEqual([plain.baseUrl, plain.apiKey, plain.models], ['https://llm.example.com/v1', 'sk-plain123456789', ['chat']])
console.log('✓ smart paste extracts curl, env, OpenCode JSON and labelled plain-text provider configuration')

// MCP JSON accepts the standard container forms, normalizes both transports and tolerates trailing commas.
const mcp = parseMcpJson('{"mcpServers":{"context7":{"url":"https://mcp.context7.com/mcp",},"fs":{"command":"npx","args":["-y","server-filesystem"],"env":{"ROOT":"."},},},}')
assert.equal(mcp.length, 2)
assert.equal(mcp.find(item => item.name === 'context7').config.transport, 'streamable-http')
assert.equal(mcp.find(item => item.name === 'fs').config.transport, 'stdio')
assert.deepEqual(mcp.find(item => item.name === 'fs').config.env, { ROOT: '.' })
assert.equal(parseMcpJson('not json at all'), null)
const literalArgs = ['literal,]', 'quoted ",}', 'escaped \\,]']
const literalMcp = JSON.stringify({ mcpServers: { example: { command: 'demo', args: literalArgs } } })
assert.deepEqual(parseMcpJson(literalMcp)[0].config.args, literalArgs)
assert.deepEqual(parseMcpJson(literalMcp.slice(0, -1) + ',}')[0].config.args, literalArgs, 'trailing-comma repair preserves quoted data')
const fencedMcp = parseMcpJsonDetailed('```json\n{"mcpServers":{"docs":{"type":"streamableHttp","url":"https://docs.example.com/mcp","headers":{"Authorization":"Bearer tok","X-Bad":{"nested":true}},"timeout":30},"legacy":{"type":"sse","url":"https://sse.example.com/sse"},"cli":{"command":"npx","args":["-y","pkg",123],"url":"https://docs.example.com/readme"}}}\n```')
assert.equal(fencedMcp.ok, true)
assert.equal(fencedMcp.entries.length, 2)
assert.deepEqual(fencedMcp.unsupported, ['legacy'])
const docsEntry = fencedMcp.entries.find(item => item.name === 'docs')
assert.equal(docsEntry.config.transport, 'streamable-http')
assert.deepEqual(docsEntry.config.headers, { Authorization: 'Bearer tok' })
assert.deepEqual(docsEntry.ignored.sort(), ['headers', 'timeout'])
const cliEntry = fencedMcp.entries.find(item => item.name === 'cli')
assert.equal(cliEntry.config.transport, 'stdio', 'command wins over companion docs URL when type is omitted')
assert.deepEqual(cliEntry.config.args, ['-y', 'pkg'])
assert.ok(cliEntry.ignored.includes('args'))
assert.ok(cliEntry.ignored.includes('url'))
assert.equal(parseMcpJsonDetailed('').code, 'empty')
assert.equal(parseMcpJsonDetailed('{bad').code, 'invalid-json')
assert.equal(parseMcpJsonDetailed('{"mcpServers":{"old":{"type":"sse","url":"https://a.example/sse"}}}').code, 'unsupported-transport')
assert.equal(parseMcpJsonDetailed('{"foo":"bar"}').code, 'no-server')
const snakeHttp = parseMcpJsonDetailed('{"mcpServers":{"api":{"type":"streamable_http","url":"https://api.example.com/mcp"}}}')
assert.equal(snakeHttp.ok, true)
assert.equal(snakeHttp.entries[0].config.transport, 'streamable-http')
for (const code of ['empty', 'too-large', 'invalid-json', 'unsupported-transport', 'no-server']) {
  assert.ok(mcpJsonErrorText({ code }).length > 0, `mcpJsonErrorText must return non-empty message for ${code}`)
}
console.log('✓ MCP JSON import handles streamable HTTP, stdio, environment maps, trailing commas, fences, unsupported transports and ignored fields')

// Organization-tree descendants remain finite and correct even when imported directory data contains a cycle.
const tree = buildOrgTree([
  { id: 'root', parent_id: null, name: 'Root' },
  { id: 'child', parent_id: 'root', name: 'Child' },
], [
  { id: 'u1', name: 'Alice', status: 'active', department_id: 'child' },
  { id: 'u2', name: 'Bob', status: 'active', department_id: 'root' },
])
assert.deepEqual([...tree.descendantIds('root')].sort(), ['child', 'root'])
assert.equal(tree.totalUserCount('root'), 2)
assert.equal(tree.deptPath('child'), 'Root / Child')
const cyclic = buildOrgTree([
  { id: 'a', parent_id: 'b', name: 'A' },
  { id: 'b', parent_id: 'a', name: 'B' },
], [])
assert.deepEqual([...cyclic.descendantIds('a')].sort(), ['a', 'b'])
console.log('✓ organization tree computes paths/counts and terminates on cyclic directory data')

// Localized text falls back predictably in Chinese mode.
assert.equal(loc({ zh: '中文', en: 'English' }), '中文')
assert.equal(loc({ en: 'English' }), 'English')
assert.equal(loc('plain'), 'plain')

// Git install specs are canonical whether the administrator pasted the repository with or without .git.
for (const url of ['https://git.example.com/team/plugin', 'https://git.example.com/team/plugin.git', 'https://git.example.com/team/plugin.git/']) {
  assert.equal(
    installSpec({ name: 'plugin', version: { version: '1.0.0', source: { type: 'git', url, commit: 'a'.repeat(40), path: 'packages/plugin' } } }),
    'git+https://git.example.com/team/plugin.git#' + 'a'.repeat(40) + '&path:/packages/plugin',
  )
}
assert.equal(installSpec({ name: 'plugin', version: { version: '1.2.3', source: { type: 'npm' } } }), 'plugin@1.2.3')
assert.equal(installSpec({ name: '@acme/helper', version: { version: '1.4.2', source: { type: 'hosted', sha256: 'x', integrity: 'y', sizeBytes: 10, externalDependencies: [] } } }), '@acme/helper@1.4.2')
console.log('✓ localized text and plugin install specs are canonical')

assert.equal(sameDirtyScope('#/profiles/prg_1', '#/profiles/prg_1'), true)
assert.equal(sameDirtyScope('#/profiles/prg_1', '#/profiles/prg_1/tools'), true)
assert.equal(sameDirtyScope('#/profiles/prg_1', '#/profiles/prg_1?x=1'), true)
assert.equal(sameDirtyScope('#/profiles/prg_1', '#/profiles/prg_10'), false)
assert.equal(sameDirtyScope('', '#/profiles/prg_1'), false)
console.log('✓ dirty-editor route scopes respect exact segment boundaries')



// A diff edit script must reconstruct both inputs after removing additions or deletions.
function assertEditScript(before, after) {
  const ops = diffLines(before, after)
  assert.equal(ops.filter(([kind]) => kind !== 'add').map(([, line]) => line).join('\n'), before)
  assert.equal(ops.filter(([kind]) => kind !== 'del').map(([, line]) => line).join('\n'), after)
}
for (const [before, after] of [
  ['', ''],
  ['a\nb\nc', 'a\nx\nc'],
  ['a\nb', 'x\na\nb\ny'],
  ['same\nold\nsame', 'same\nnew\nsame'],
]) assertEditScript(before, after)
let seed = 42
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed }
for (let test = 0; test < 100; test += 1) {
  const lines = () => Array.from({ length: random() % 16 }, () => String.fromCharCode(97 + random() % 5)).join('\n')
  assertEditScript(lines(), lines())
}
assert.deepEqual(diffLines('a\nb\nc', 'a\nx\nc'), [['same', 'a'], ['del', 'b'], ['add', 'x'], ['same', 'c']])
console.log('✓ line diffs are valid edit scripts across fixed and deterministic randomized cases')

// Built-in Chinese enterprise scene-pack templates: validity, uniqueness, matching, model routing, and i18n.
assert.ok(SCENE_PACKS.length >= 19)
for (const imId of ['im-feishu', 'im-dingtalk', 'im-wecom']) {
  assert.ok(SCENE_PACKS.some(p => p.id === imId), 'missing IM scene pack: ' + imId)
}
const packIds = new Set()
const packNames = new Set()
const categoryIds = new Set(SCENE_CATEGORIES.map(c => c.id))
const mockCatalogModels = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', upstreamId: 'up_1', input: ['text'], reasoningEfforts: null, recommended: true, enabled: true, contextWindow: 128000, maxTokens: 8192 },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', upstreamId: 'up_1', input: ['text'], reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' }, recommended: false, enabled: true, contextWindow: 128000, maxTokens: 65536 },
  { id: 'kimi-k2.5', name: 'Kimi K2.5', upstreamId: 'up_2', input: ['text', 'image'], reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' }, recommended: true, enabled: true, contextWindow: 256000, maxTokens: 32768 },
  { id: 'disabled-model', name: 'Disabled', upstreamId: 'up_1', input: ['text'], reasoningEfforts: null, recommended: true, enabled: false },
]
const mockCatalog = { upstreams: [{ id: 'up_1', name: 'DeepSeek' }, { id: 'up_2', name: 'Kimi' }], models: mockCatalogModels }
const directCtx = { me: { gateway: 'direct', gatewayUrl: 'https://gw.example.com/llm/v1', gatewayCredential: 'DSMATRIX_ORG_GATEWAY_KEY' } }

const flashSpec = guessModelSpec('deepseek-flash')
assert.deepEqual(flashSpec.input, ['text', 'image'])
assert.equal(flashSpec.maxTokens, 128000)
assert.deepEqual(flashSpec.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })
assert.equal(flashSpec.tags, undefined, 'guessModelSpec uses aligned DSH capabilities instead of incompatible tags')

// Regression check for P1 stale-closure bug in reasoning-efforts editor helpers.
let efforts = { off: null, low: 'low', medium: 'medium', high: 'high' }
efforts = setReasoningWire(efforts, 1, 'low-v1')
efforts = setReasoningWire(efforts, 2, 'med-v1')
assert.deepEqual(efforts, { off: null, low: 'low-v1', medium: 'med-v1', high: 'high' }, 'sequential wire edits preserve prior row edits')
efforts = addReasoningLevel(efforts)
assert.deepEqual(efforts, { off: null, low: 'low-v1', medium: 'med-v1', high: 'high', xhigh: 'xhigh' }, 'adding a level keeps edited wire values')
efforts = renameReasoningLevel(efforts, 1, 'minimal')
assert.equal(efforts.minimal, 'low-v1', 'renaming a level carries custom wire value')
efforts = removeReasoningLevel(efforts, 0)
assert.deepEqual(efforts, { minimal: 'low-v1', medium: 'med-v1', high: 'high', xhigh: 'xhigh' }, 'deleting a row preserves all remaining wire edits')
assert.equal(renameReasoningLevel(efforts, 0, 'off').off, null, 'renaming to off resets wire value to null')

const createdRoute = companyModelRoute(directCtx, mockCatalog, [])
assert.ok(createdRoute && createdRoute.key.startsWith('org-gateway-'))
assert.equal(createdRoute.route.models.length, 3)
assert.deepEqual(createdRoute.route.models.find(m => m.id === 'kimi-k2.5')?.input, ['text', 'image'])
assert.equal(createdRoute.route.models.find(m => m.id === 'kimi-k2.5')?.maxTokens, 32768)
assert.deepEqual(createdRoute.route.models.find(m => m.id === 'kimi-k2.5')?.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })
assert.equal(companyModelRoute({ me: { gateway: 'litellm' } }, mockCatalog, []), undefined)
assert.equal(companyModelRoute(directCtx, { upstreams: [{ id: 'up_1', name: 'DeepSeek' }], models: [] }, []), undefined)
const existingKeyRoute = companyModelRoute(directCtx, mockCatalog, [
  { spec: { models: { providers: { 'org-gateway-existing': { baseURL: 'https://gw.example.com/llm/v1/', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [] } } } } },
])
assert.equal(existingKeyRoute.key, 'org-gateway-existing')

for (const pack of SCENE_PACKS) {
  assert.ok(!packIds.has(pack.id), 'duplicate pack id: ' + pack.id)
  packIds.add(pack.id)
  assert.ok(!packNames.has(pack.name), 'duplicate pack name: ' + pack.name)
  packNames.add(pack.name)
  assert.ok(categoryIds.has(pack.category), 'unknown category: ' + pack.category)
  assert.ok(Object.hasOwn(SCENE_POLICIES, pack.policy), 'unknown policy: ' + pack.policy)
  assert.ok(Array.isArray(pack.skillIds) && pack.skillIds.length > 0, 'pack has no skillIds: ' + pack.id)
  assert.equal(new Set(pack.skillIds).size, pack.skillIds.length, 'duplicate skillId inside pack: ' + pack.id)
  const bareSpec = buildPackSpec(pack)
  assert.deepEqual(bareSpec.skillLibrary, pack.skillIds, pack.id + ' links skillLibrary IDs')
  assert.equal(bareSpec.skills, undefined, pack.id + ' does not embed inline skills')
  const bare = validateProfileSpec(bareSpec)
  assert.equal(bare.ok, true, pack.id + ' bare invalid: ' + JSON.stringify(bare))
  const withModels = validateProfileSpec(buildPackSpec(pack, { modelRoute: createdRoute, catalogModels: mockCatalogModels }))
  assert.equal(withModels.ok, true, pack.id + ' with models invalid: ' + JSON.stringify(withModels))
}

assert.equal(shouldAutoSelectPack(SCENE_PACKS.find(p => p.id === 'all-staff'), { exists: false, targets: [{ type: 'tenant', id: '' }] }), true)
assert.equal(shouldAutoSelectPack(SCENE_PACKS.find(p => p.id === 'im-feishu'), { exists: false, targets: [{ type: 'tenant', id: '' }] }), false)
assert.equal(shouldAutoSelectPack(SCENE_PACKS.find(p => p.id === 'im-dingtalk'), { exists: false, targets: [{ type: 'tenant', id: '' }] }), false)
assert.equal(shouldAutoSelectPack(SCENE_PACKS.find(p => p.id === 'im-wecom'), { exists: false, targets: [{ type: 'tenant', id: '' }] }), false)
assert.equal(shouldAutoSelectPack(SCENE_PACKS.find(p => p.id === 'engineering'), { exists: false, targets: [{ type: 'department', id: 'd_eng' }] }), true)
assert.equal(shouldAutoSelectPack(SCENE_PACKS.find(p => p.id === 'engineering'), { exists: false, targets: [] }), false)

assert.equal(keywordMatches('IT部', 'IT'), true)
assert.equal(keywordMatches('IT Support', 'IT'), true)
assert.equal(keywordMatches('Audit', 'IT'), false)
assert.equal(keywordMatches('Security', 'IT'), false)
assert.equal(keywordMatches('HR部', 'HR'), true)
assert.equal(keywordMatches('HRBP组', 'HRBP'), true)

const deptList = [
  { id: 'd_root', parent_id: null, name: '总部' },
  { id: 'd_eng', parent_id: 'd_root', name: '研发中心' },
  { id: 'd_fe', parent_id: 'd_eng', name: '前端开发组' },
  { id: 'd_fin', parent_id: 'd_root', name: '财务部' },
  { id: 'd_cyc_a', parent_id: 'd_cyc_b', name: '研发A' },
  { id: 'd_cyc_b', parent_id: 'd_cyc_a', name: '研发B' },
]
const engPack = SCENE_PACKS.find(p => p.id === 'engineering')
const allStaffPack = SCENE_PACKS.find(p => p.id === 'all-staff')
assert.deepEqual(matchDepartments(engPack, deptList).map(d => d.id), ['d_eng'])
assert.deepEqual(defaultTargets(allStaffPack, deptList), [{ type: 'tenant', id: '' }])
assert.deepEqual(defaultTargets(engPack, deptList), [{ type: 'department', id: 'd_eng' }])

const legalPack = SCENE_PACKS.find(p => p.id === 'legal')
const pickedLegal = pickDefaultModel(legalPack, mockCatalogModels.filter(m => m.enabled))
assert.equal(pickedLegal.id, 'kimi-k2.5')
const designPack = SCENE_PACKS.find(p => p.id === 'design')
assert.equal(pickDefaultModel(designPack, mockCatalogModels.filter(m => m.enabled)).id, 'kimi-k2.5', 'vision picks image-capable model')
const tiedPack = { modelTags: ['reasoning'] }
assert.equal(pickDefaultModel(tiedPack, [
  { id: 'a', input: ['text'], reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' }, recommended: false },
  { id: 'b', input: ['text'], reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' }, recommended: true },
]).id, 'b')

for (const policy of Object.values(SCENE_POLICIES)) {
  assert.ok(Object.hasOwn(EN, policy.label), 'missing EN for policy label: ' + policy.label)
  assert.ok(Object.hasOwn(EN, policy.desc), 'missing EN for policy desc: ' + policy.desc)
  if (policy.message) assert.ok(Object.hasOwn(EN, policy.message), 'missing EN for policy message: ' + policy.message)
}
for (const category of SCENE_CATEGORIES) {
  assert.ok(Object.hasOwn(EN, category.label), 'missing EN for category label: ' + category.label)
  assert.ok(Object.hasOwn(EN, category.desc), 'missing EN for category desc: ' + category.desc)
}
for (const pack of SCENE_PACKS) {
  assert.ok(Object.hasOwn(EN, pack.name), 'missing EN for pack name: ' + pack.name)
  assert.ok(Object.hasOwn(EN, pack.description), 'missing EN for pack description: ' + pack.description)
  if (pack.cliNote) assert.ok(Object.hasOwn(EN, pack.cliNote), 'missing EN for pack cliNote: ' + pack.cliNote)
}
console.log('✓ built-in scene-pack templates, matching, model routing and EN strings are valid')

assert.deepEqual(REASONING_LEVELS, [...MODEL_REASONING_LEVELS])
assert.deepEqual(INPUT_MODALITIES, [...MODEL_INPUT_MODALITIES])
assert.deepEqual(CATALOG_MODEL_ID, SERVER_CATALOG_MODEL_ID)
assert.equal(CONSOLE_MAX_SVG_DEPTH, MAX_SVG_DEPTH)
assert.deepEqual([...CONSOLE_SVG_ELEMENTS].sort(), [...ALLOWED_SVG_ELEMENTS].sort())
assert.deepEqual([...CONSOLE_SVG_ATTRS].sort(), [...ALLOWED_SVG_ATTRS].sort())
console.log('✓ console model ID validation matches the server catalog; reasoning levels, input modalities and SVG whitelist match the protocol package')

assert.equal(isAllowedOidcIssuer('http://idp.example'), false)
assert.equal(isAllowedOidcIssuer('https://idp.example'), true)
assert.equal(isAllowedOidcIssuer('http://127.0.0.1'), true)
assert.equal(isAllowedOidcIssuer('http://127.0.0.1:9999'), true)
assert.equal(isAllowedOidcIssuer('http://localhost'), true)
assert.equal(isAllowedOidcIssuer('http://foo.localhost'), true)
assert.equal(isAllowedOidcIssuer('http://[::1]'), true)
assert.equal(isAllowedOidcIssuer('https://idp.example/?x=1'), false)
assert.equal(isAllowedOidcIssuer('https://idp.example/#frag'), false)
assert.equal(isAllowedOidcIssuer('https://user:pass@idp.example'), false)
assert.equal(isAllowedOidcIssuer('ftp://idp.example'), false)
console.log('✓ OIDC issuer client check rejects remote HTTP and accepts https plus loopback HTTP')

assert.equal(safeHttpUrl('https://example.com/path'), 'https://example.com/path')
assert.equal(safeHttpUrl('http://127.0.0.1/x'), 'http://127.0.0.1/x')
assert.equal(safeHttpUrl('javascript:alert(1)'), undefined)
assert.equal(safeHttpUrl('data:text/html,x'), undefined)
assert.equal(safeHttpUrl('//evil.example'), undefined)
assert.equal(safeHttpUrl('https://example.com'), 'https://example.com')
console.log('✓ safeHttpUrl keeps http(s) hrefs and drops javascript/data/protocol-relative URLs')

for (const key of [
  '运行环境',
  '64 位十六进制 SHA-256（留空则使用客户端内置包）',
  '可选，例如 https://intranet.example.com/runtime.zip',
  'SHA-256 必须是 64 位十六进制字符',
  '固定运行时包 zip 的校验哈希；固定哈希后即使没有官方发布签名也可导入企业自建包',
  '内网下载地址（可选）',
  '客户端本地无匹配包时从该地址下载，支持 HTTP/HTTPS',
  '控制员工电脑运行 Python 脚本和处理 Word、Excel、PPT、PDF 办公文档时的环境来源；默认优先使用本机 Python 3.10+，未安装时自动使用内置环境',
  'Python 运行时策略',
  '跟随默认（自动：本机优先，缺少时使用内置运行时）',
  '自动（优先使用本机 Python 3.10+，缺少时自动使用内置运行时）',
  '强制使用内置运行时（环境一致，不回退本机 Python）',
  '若场景包同时禁用了 bash / pwsh 等命令行工具，Python 脚本将无法执行',
  '加固 {ver}',
  '内置 {ver}',
  '本机 {ver}',
  'Agent 运行时完整性异常：{reason}',
  '部署与信任',
  '加固部署（只读系统目录）',
  '服务端托管运行时包',
  '上传运行时包 (.zip)',
  '填入当前策略',
  '确认强制删除正在使用的运行时包？',
]) {
  assert.ok(Object.hasOwn(EN, key), 'missing EN translation for console Agent runtime key: ' + key)
}
console.log('✓ console Agent runtime configuration copy has complete EN translations')

// Requirement 2: Request detail timestamp formatting (YYYY-MM-DD HH:mm:ss, h23 midnight, time zone aware).
assert.equal(timestamp(Date.parse('2026-12-11T00:05:09Z'), 'UTC'), '2026-12-11 00:05:09')
assert.equal(timestamp(Date.parse('2026-12-11T00:05:09Z'), 'Asia/Shanghai'), '2026-12-11 08:05:09')
assert.equal(timestamp(Date.parse('2026-12-11T16:00:00Z'), 'Asia/Shanghai'), '2026-12-12 00:00:00', 'midnight formats as 00:00:00 not 24:00:00')
assert.equal(timestamp(0, 'Asia/Shanghai'), '—')
assert.equal(timestamp(null, 'Asia/Shanghai'), '—')
assert.match(timestamp(Date.parse('2026-12-11T00:05:09Z'), 'Invalid/Zone'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
console.log('✓ request detail timestamp formatter renders exact YYYY-MM-DD HH:mm:ss in server time zone')

// Requirement 1: Client installer filename detection & fleet coverage check.
assert.deepEqual(parseInstallerFilename('dsmatrix-0.11.0-win-x64.exe'), { version: '0.11.0', platform: 'win-x64' })
assert.deepEqual(parseInstallerFilename('dsmatrix-0.11.0-mac-arm64.dmg'), { version: '0.11.0', platform: 'mac-arm64' })
assert.deepEqual(parseInstallerFilename('dsmatrix-0.11.0-mac-x64.dmg'), { version: '0.11.0', platform: 'mac-x64' })
assert.deepEqual(parseInstallerFilename('dsmatrix-0.11.0-linux-amd64.deb'), { version: '0.11.0', platform: 'linux-deb-x64' })
assert.deepEqual(parseInstallerFilename('dsmatrix-0.11.0-linux-x86_64.AppImage'), { version: '0.11.0', platform: 'linux-x64' })
assert.deepEqual(parseInstallerFilename('custom-company-build.exe'), { version: '', platform: 'win-x64' })
assert.equal(parseInstallerFilename('notes.txt'), undefined)

const fleetBuckets = [
  { os: 'win32', arch: 'x64', count: 10 },
  { os: 'darwin', arch: 'arm64', count: 4 },
  { os: 'linux', arch: 'x64', count: 2 },
]
assert.equal(missingFleetPlatforms(fleetBuckets, [{ platform: 'win-x64', filePresent: true }]).length, 2)
assert.equal(missingFleetPlatforms(fleetBuckets, [
  { platform: 'win-x64', filePresent: true },
  { platform: 'mac-arm64', filePresent: true },
  { platform: 'linux-deb-x64', filePresent: true },
]).length, 0)
assert.equal(missingFleetPlatforms(fleetBuckets, [
  { platform: 'win-x64', filePresent: true },
  { platform: 'mac-arm64', filePresent: false },
  { platform: 'linux-x64', filePresent: true },
]).length, 1, 'missing disk file counts as uncovered')

for (const key of [
  '客户端更新',
  '客户端升级策略',
  '跟随服务端托管（推荐 · 企业内网）',
  '官方 GitHub 更新源',
  '强制升级',
  '最低要求版本（可选）',
  '服务端托管客户端版本',
  '设为当前发布版本',
  '取消发布',
  '在用设备版本分布',
  '更新了客户端升级策略',
  '发布了客户端版本',
  '设备数量管控',
  '静默超时退出',
  '账号密码登录',
  '修改密码',
  '因达到设备上限自动下线旧设备',
  '因达到设备上限拒绝新设备接入',
  '登录态静默超时退出',
  '连续输错密码触发账号锁定',
  '修改了登录密码',
  '重置了成员密码',
  '清除了成员本地密码',
  '解除了成员登录锁定',
  '已下线',
  '修改密码校验失败',
  '当前会话已绑定其他活跃设备，请刷新后重试',
  '关闭账号密码登录？',
  '当前配置已是该数值',
]) {
  assert.ok(Object.hasOwn(EN, key), 'missing EN translation for client updates key: ' + key)
}
assert.equal(actionTone('user.unlocked'), 'ok')
assert.equal(actionTone('login.locked'), 'bad')
assert.equal(actionTone('device.evicted'), 'warn')
assert.equal(deviceState({ status: 'evicted' }), 'evicted')
console.log('✓ client update installer detection, fleet coverage and EN translations verified')

// Usage detail filters expose success as a first-class outcome and carry validated status filters into summary/detail/export queries.
assert.deepEqual(MODEL_USAGE_STATUS_FILTERS.map(([value]) => value), ['', 'ok', 'error', 'refused', 'fallback'])
assert.deepEqual(MCP_USAGE_STATUS_FILTERS.map(([value]) => value), ['', 'ok', 'error', 'refused'])
assert.deepEqual(usageStatusMeta('ok'), { label: '成功', tone: 'ok' })
assert.deepEqual(usageStatusMeta('error'), { label: '失败', tone: 'bad' })
assert.deepEqual(usageStatusMeta('refused'), { label: '被拦截', tone: 'warn' })
const usageCtx = { me: { today: '2026-01-31' }, query: new URLSearchParams('range=7&user=u_1&status=ok') }
assert.equal(usageQuery(usageCtx).params.get('status'), 'ok')
assert.equal(usageQuery({ ...usageCtx, query: new URLSearchParams('status=fallback') }).params.get('status'), 'fallback')
assert.equal(usageQuery({ ...usageCtx, query: new URLSearchParams('status=not-a-status') }).params.get('status'), null)
console.log('✓ usage detail status filters include success and are validated before server queries')
})

// Skill folder discovery, ignore filters (.git/node_modules/__pycache__/etc.), nested scripts, conflict & chunking checks.
test('skill folder discovery, frontmatter, knowledge helpers, markdown blocks, profile resolver, and request signals', async () => {
{
  const { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, relative, sep } = await import('node:path')

  assert.equal(isIgnoredSkillPath('root/.git/config'), true)
  assert.equal(isIgnoredSkillPath('root/a/node_modules/pkg/SKILL.md'), true)
  assert.equal(isIgnoredSkillPath('root/a/scripts/__pycache__/run.cpython-312.pyc'), true)
  assert.equal(isIgnoredSkillPath('root/a/.DS_Store'), true)
  assert.equal(isIgnoredSkillPath('root/a/scripts/run.py'), false)

  const parsedFm = parseSkillFrontmatter('---\n# Frontmatter comment\nname: "sql-helper"\ndescription: \'Query helper\'\n---\n\n# SQL Helper\n')
  assert.equal(parsedFm.name, 'sql-helper')
  assert.equal(parsedFm.description, 'Query helper')
  assert.equal(parsedFm.heading, 'SQL Helper')
  assert.equal(normalizeSkillId('My Skill_01!'), 'my-skill_01')
  assert.equal(deriveSkillId(undefined, '中文目录'), '')

  const skillTmp = mkdtempSync(join(tmpdir(), 'dsmatrix-skill-import-'))
  try {
    const rootDir = join(skillTmp, 'team-skills')
    const write = (rel, content) => {
      const target = join(rootDir, rel)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content)
    }

    // Valid multi-file skill with nested scripts and references
    write('alpha-report/SKILL.md', '---\nname: alpha-report\ndescription: Generate alpha reports\n---\n\n# Alpha Report\n')
    write('alpha-report/scripts/build.py', 'print("alpha")\n')
    write('alpha-report/scripts/__pycache__/build.cpython-312.pyc', Buffer.from([0, 1, 2, 3]))
    write('alpha-report/.git/HEAD', 'ref: refs/heads/main\n')
    write('alpha-report/references/guide.md', '# Guide\n')
    write('alpha-report/bin/tool.exe', Buffer.from([0x4d, 0x5a, 0x00, 0x00]))
    write('alpha-report/中文说明.md', 'ignored non-ascii path\n')

    // Nested category folder with quoted frontmatter and shell script; outer skill owns inner example SKILL.md
    write('ops/deploy-helper/SKILL.md', '---\nname: "deploy-helper"\ndescription: Deploy safely\n---\n\n# Deploy Helper\n')
    write('ops/deploy-helper/scripts/deploy.sh', '#!/usr/bin/env bash\necho ok\n')
    write('ops/deploy-helper/examples/nested/SKILL.md', '# Example nested skill\n')

    // Existing conflict skill
    write('existing-one/SKILL.md', '# Existing One\n')
    write('existing-one/run.js', 'console.log(1)\n')

    // Invalid Chinese-only folder without frontmatter name
    write('中文技能/SKILL.md', '# 中文技能\n')

    // Non-skill folder and root-level .git / node_modules with fake SKILL.md
    write('docs/README.md', 'not a skill\n')
    write('.git/config', '[core]\n')
    write('node_modules/fake-pkg/SKILL.md', '# Should be ignored\n')
    write('.DS_Store', 'junk')

    const collectEntries = (dir, topName) => {
      const out = []
      const walk = (curr) => {
        for (const item of readdirSync(curr, { withFileTypes: true })) {
          const full = join(curr, item.name)
          if (item.isDirectory()) walk(full)
          else if (item.isFile()) {
            const rel = [topName, ...relative(dir, full).split(sep)].join('/')
            const size = statSync(full).size
            out.push({
              relativePath: rel,
              size,
              readText: async () => readFileSync(full).toString('utf8'),
            })
          }
        }
      }
      walk(dir)
      return out
    }

    const scan = await discoverSkillFolders(collectEntries(rootDir, 'team-skills'), new Set(['existing-one']))
    assert.equal(scan.rootName, 'team-skills')
    assert.ok(scan.ignoredCount >= 5)
    assert.ok(scan.ignoredDirs.includes('.git'))
    assert.ok(scan.ignoredDirs.includes('node_modules'))
    assert.ok(scan.ignoredDirs.includes('__pycache__'))
    assert.deepEqual(scan.nonSkillDirs, ['docs'])
    assert.equal(scan.skills.length, 4)

    const alpha = scan.skills.find(s => s.id === 'alpha-report')
    assert.ok(alpha)
    assert.equal(alpha.status, 'new')
    assert.equal(alpha.scriptCount, 1)
    assert.equal(alpha.files['scripts/build.py'], 'print("alpha")\n')
    assert.equal(alpha.files['references/guide.md'], '# Guide\n')
    assert.equal(Object.hasOwn(alpha.files, '.git/HEAD'), false)
    assert.equal(Object.hasOwn(alpha.files, 'bin/tool.exe'), false)
    assert.equal(alpha.skippedFiles.some(f => f.path === 'bin/tool.exe' && f.reason === 'binary_file'), true)
    assert.equal(alpha.skippedFiles.some(f => f.path === '中文说明.md' && f.reason === 'invalid_path'), true)

    const deploy = scan.skills.find(s => s.id === 'deploy-helper')
    assert.ok(deploy)
    assert.equal(deploy.status, 'new')
    assert.equal(deploy.files['scripts/deploy.sh'], '#!/usr/bin/env bash\necho ok\n')
    assert.equal(deploy.files['examples/nested/SKILL.md'], '# Example nested skill\n')

    const existing = scan.skills.find(s => s.id === 'existing-one')
    assert.equal(existing?.status, 'conflict')

    const badZh = scan.skills.find(s => s.folderName === '中文技能')
    assert.equal(badZh?.status, 'invalid')
    assert.equal(badZh?.error, 'invalid_id')

    // Duplicate ID & oversized skill & oversized single file
    const dupEntries = [
      { relativePath: 'parent/one/SKILL.md', size: 12, readText: async () => '---\nname: same-id\n---\n' },
      { relativePath: 'parent/two/SKILL.md', size: 12, readText: async () => '---\nname: same-id\n---\n' },
      { relativePath: 'parent/huge-file/SKILL.md', size: 600_000, readText: async () => '# Huge' },
      { relativePath: 'parent/huge-total/SKILL.md', size: 100, readText: async () => '# Huge Total' },
      { relativePath: 'parent/huge-total/a.txt', size: 500_000, readText: async () => 'a'.repeat(500_000) },
      { relativePath: 'parent/huge-total/b.txt', size: 500_000, readText: async () => 'b'.repeat(500_000) },
      { relativePath: 'parent/huge-total/c.txt', size: 500_000, readText: async () => 'c'.repeat(500_000) },
      { relativePath: 'parent/huge-total/d.txt', size: 500_000, readText: async () => 'd'.repeat(500_000) },
      { relativePath: 'parent/huge-total/e.txt', size: 100, readText: async () => 'e'.repeat(100) },
    ]
    const dupScan = await discoverSkillFolders(dupEntries)
    assert.equal(dupScan.skills.filter(s => s.id === 'same-id' && s.status === 'new').length, 1)
    assert.equal(dupScan.skills.filter(s => s.id === 'same-id' && s.status === 'duplicate').length, 1)
    assert.equal(dupScan.skills.find(s => s.folderName === 'huge-file')?.error, 'missing_skill_md')
    assert.equal(dupScan.skills.find(s => s.folderName === 'huge-total')?.error, 'skill_too_large')

    // Single skill folder selection directly at root
    const singleScan = await discoverSkillFolders([
      { relativePath: 'my-skill/SKILL.md', size: 20, readText: async () => '# My Skill\n' },
      { relativePath: 'my-skill/scripts/go.py', size: 10, readText: async () => 'print(1)\n' },
      { relativePath: 'my-skill/.git/HEAD', size: 10, readText: async () => 'ref: main\n' },
    ])
    assert.equal(singleScan.skills.length, 1)
    assert.equal(singleScan.skills[0].id, 'my-skill')
    assert.equal(singleScan.ignoredCount, 1)

    // Batch chunking respects maxItems and maxPayloadBytes (UTF-8 byte length)
    const chunks = chunkSkillBatch([
      { id: 'a', files: { 'SKILL.md': 'x'.repeat(100) } },
      { id: 'b', files: { 'SKILL.md': 'y'.repeat(100) } },
      { id: 'c', files: { 'SKILL.md': 'z'.repeat(100) } },
    ], { maxItems: 2, maxPayloadBytes: 220 })
    assert.deepEqual(chunks.map(c => c.map(i => i.id)), [['a'], ['b'], ['c']])

    const utf8Chunks = chunkSkillBatch([
      { id: 'cn-a', files: { 'SKILL.md': '中'.repeat(40) } },
      { id: 'cn-b', files: { 'SKILL.md': '文'.repeat(40) } },
    ], { maxItems: 10, maxPayloadBytes: 260 })
    assert.deepEqual(utf8Chunks.map(c => c.map(i => i.id)), [['cn-a'], ['cn-b']])

    // YAML block scalar frontmatter parsing (| and >)
    const blockParsed = parseSkillFrontmatter([
      '---',
      'name: block-skill',
      'description: >',
      '  First wrapped line',
      '  second line.',
      'notes: |',
      '  Line A',
      '  Line B',
      '---',
      '# Block Skill',
    ].join('\n'))
    assert.equal(blockParsed.description, 'First wrapped line second line.')
    assert.equal(blockParsed.notes, 'Line A\nLine B')

    // Root-level regular files must not appear in nonSkillDirs, and picking a root named .cache must still work.
    const rootReadmeScan = await discoverSkillFolders([
      { relativePath: 'team-pack/README.md', size: 20, readText: async () => '# Readme\n' },
      { relativePath: 'team-pack/skill-one/SKILL.md', size: 20, readText: async () => '# Skill One\n' },
    ])
    assert.deepEqual(rootReadmeScan.nonSkillDirs, [])
    const dotCacheRootScan = await discoverSkillFolders([
      { relativePath: '.cache/skill-two/SKILL.md', size: 20, readText: async () => '# Skill Two\n' },
      { relativePath: '.cache/skill-two/.git/HEAD', size: 10, readText: async () => 'ref: main\n' },
    ])
    assert.deepEqual(dotCacheRootScan.skills.map(s => s.id), ['skill-two'])
    assert.equal(dotCacheRootScan.ignoredCount, 1)
  } finally {
    rmSync(skillTmp, { recursive: true, force: true })
  }

  for (const key of [
    '批量上传了 Skill',
    '批量导入数据无效（单批最多 100 个 Skill，且须包含有效内容）',
    '批量导入中包含重复的 Skill ID',
    '批量导入冲突策略无效',
    '新增 {c} 个，更新 {u} 个',
    '批量导入文件夹',
    '未在所选文件夹中识别到包含 SKILL.md 的 Skill',
    '未在所选文件夹中识别到包含 SKILL.md 的 Skill（未包含 SKILL.md 的目录：{dirs}）',
    '缺少有效的 SKILL.md（可能超过 512 KB 或为二进制文件）',
    '目录名与 SKILL.md frontmatter name 均无法生成合法的 Skill ID（须为小写字母、数字和 . _ -）',
    'Skill 内文本总长度超过协议上限（2,000,000 字符）',
    '当前所选目录中存在相同 Skill ID，请保留其中一份后重试',
    'Skill 目录校验未通过',
    '路径仅支持 ASCII 字母、数字和 . _ - /',
    '超过 512 KB',
    '二进制文件',
    '已跳过',
    '批量导入 Skill 文件夹',
    '所选 Skill 均已存在且未覆盖',
    '已批量上传 {total} 个 Skill（新增 {created}，更新 {updated}），{skipped} 个已跳过',
    '已批量上传 {total} 个 Skill（新增 {created}，更新 {updated}）',
    '已更新 {n} 个已有 Skill',
    '已批量上传 {n} 个 Skill 到公司 Skill 库',
    '请选择要上传的 Skill',
    '上传 {n} 个 Skill',
    '已自动排除 {n} 个无关文件（{dirs}）',
    '已选文件夹',
    '共识别 {n} 个',
    '新增 {n}',
    '同名 {n}',
    '异常 {n}',
    '以下子目录不含 SKILL.md，已略过：{dirs}',
    '{n} 个 Skill ID 在库中已存在，默认未勾选；勾选后将覆盖现有文件内容并按所选方式下发',
    '{n} 个目录未通过校验或存在重名，无法勾选上传；展开条目可查看具体原因',
    '全选新增',
    '勾选全部同名覆盖',
    '清空选择',
    '重新选择文件夹',
    '新增',
    '已存在 · 覆盖',
    '批次重名',
    '无法导入',
    '{n} 个文件（含 {scripts} 个脚本）',
    '目录：{path}',
    '查看文件清单（{n} 个待上传，{skipped} 个已跳过）',
    '查看文件清单（{n} 个文件）',
    '已自动排除 {n} 个无关文件',
    '跳过 {m} 个：',
    '已上传 {done} 个 Skill，后续分片失败：{error}',
    '读取失败',
  ]) {
    assert.ok(Object.hasOwn(EN, key), 'missing EN translation for skill batch upload key: ' + key)
  }
  console.log('✓ skill folder discovery, ignore filters, conflict/validation rules, chunking and EN translations verified')
}

// Private registry mismatch warning & plugin policy EN translations.
{
  const privateMarket = {
    settings: { registry: 'http://10.188.199.26:8181/repository/T100/', fallbackRegistries: [] },
    hostedVersions: {
      'hosted-plugin': ['1.0.0', '0.9.0'],
    },
    plugins: [
      { name: 'hosted-plugin', status: 'approved', version: { version: '1.0.0', source: { type: 'hosted' } } },
      { name: 'npm-plugin', status: 'approved', version: { version: '1.0.6', source: { type: 'npm' } } },
      { name: 'custom-npm-plugin', status: 'approved', version: { version: '1.0.0', source: { type: 'npm', registry: 'https://custom.npm.example/' } } },
    ],
  }
  assert.deepEqual(
    pluginRegistryMismatchWarning({
      plugins: {
        required: [
          { name: 'hosted-plugin', spec: 'hosted-plugin@0.9.0', policy: 'seed' },
          { name: 'hosted-plugin-mismatch', spec: 'hosted-plugin@2.0.0', policy: 'seed' },
          { name: 'custom-npm-plugin', spec: 'custom-npm-plugin@1.0.0', policy: 'seed' },
          { name: 'dsh-compact-manager', spec: 'dsh-compact-manager@1.0.6', policy: 'seed' },
          { name: 'git-plugin', spec: 'git+https://git.example.com/repo.git#' + 'a'.repeat(40) },
          { name: 'tgz-plugin', spec: 'https://cdn.example.com/tgz-plugin-1.0.0.tgz' },
        ],
      },
    }, privateMarket),
    ['hosted-plugin-mismatch', 'dsh-compact-manager'],
  )
  assert.equal(formatPluginSpecVersion({ name: 'pkg', spec: 'pkg@1.2.3' }), '1.2.3')
  assert.equal(formatPluginSpecVersion({ name: 'git-p', spec: 'git+https://git.example.com/repo.git#' + 'abcdef1'.padEnd(40, '0') }), 'git#abcdef1')
  assert.equal(formatPluginSpecVersion({ name: 'tgz-p', spec: 'https://cdn.example.com/a.tgz' }), 'https://cdn.example.com/a.tgz')
  assert.deepEqual(
    pluginRegistryMismatchWarning({
      plugins: {
        fallbackRegistries: ['https://registry.npmmirror.com/'],
        required: [{ name: 'dsh-compact-manager', spec: 'dsh-compact-manager@1.0.6' }],
      },
    }, privateMarket),
    [],
    'allowing fallback registry suppresses private-registry mismatch warning',
  )
  for (const key of [
    '最低版本必装（允许升级）',
    '首次预装（仅装一次，允许升级与卸载）',
    '工作台按需安装（不自动拉取）',
    '强制锁定版本',
    '场景包插件分发',
    '当前配置了私有 npm 源且禁止回退公网；请确认私服已镜像以下非托管插件：{names}，否则客户端将报 404。建议在「插件市场」上传 .tgz 由服务端内置源托管。',
    '分发策略',
    '暂未配置场景包插件',
    '新添加插件的默认策略',
    '从插件市场选择插件',
    '新勾选的插件将按下方所选分发策略下发给对应成员；已有条目保留原策略，可在表格中单独调整',
    '确定应用',
    '最低版本必装',
    '首次预装',
    '按需安装',
    '锁定版本',
    '分发插件',
  ]) {
    assert.ok(Object.hasOwn(EN, key), 'missing EN translation for plugin policy key: ' + key)
  }
  assert.deepEqual(
    mergeMarketPluginSelection(
      [
        { name: 'hosted-plugin', spec: 'hosted-plugin@0.9.0' },
        { name: 'npm-plugin', spec: 'npm-plugin@1.0.0', policy: 'min' },
      ],
      [
        { name: 'hosted-plugin', status: 'approved', version: { version: '1.0.0', source: { type: 'hosted' } } },
        { name: 'npm-plugin', status: 'approved', version: { version: '1.0.6', source: { type: 'npm' } } },
        { name: 'new-plugin', status: 'approved', version: { version: '2.0.0', source: { type: 'npm' } } },
      ],
      new Set(['hosted-plugin', 'npm-plugin', 'new-plugin']),
      'seed',
    ),
    [
      { name: 'hosted-plugin', spec: 'hosted-plugin@1.0.0' },
      { name: 'npm-plugin', spec: 'npm-plugin@1.0.6', policy: 'min' },
      { name: 'new-plugin', spec: 'new-plugin@2.0.0', policy: 'seed' },
    ],
    'existing exact (policy undefined) and min policies are preserved when adding new plugins with seed default',
  )
  console.log('✓ private registry mismatch warning and plugin policy EN translations verified')
}

// Console scripts and HTML must never emit inline styles (blocked by CSP style-src 'self').
{
  const { existsSync, readdirSync, readFileSync } = await import('node:fs')
  const consoleDir = new URL('../apps/console/', import.meta.url)
  const consoleSrcDir = new URL('../apps/console/src/', import.meta.url)
  const consoleDistDir = new URL('../apps/console/dist/', import.meta.url)
  const collectTsFiles = (dirUrl, prefix = '') => {
    const out = []
    for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out.push(...collectTsFiles(new URL(entry.name + '/', dirUrl), rel))
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        out.push({ rel, url: new URL(entry.name, dirUrl) })
      }
    }
    return out
  }
  const indexHtml = readFileSync(new URL('index.html', consoleDir), 'utf8')
  assert.equal(/<style\b/i.test(indexHtml), false, 'apps/console/index.html must not contain <style> tags')
  assert.equal(/\bstyle\s*=/i.test(indexHtml), false, 'apps/console/index.html must not contain inline style attributes')
  const assertNoInlineStyles = (label, text) => {
    assert.equal(/(?:['"]style['"]|\bstyle)\s*:/u.test(text), false, `${label} must not use inline style attribute object property`)
    assert.equal(/\bstyle\s*=\s*['"`]/u.test(text), false, `${label} must not embed HTML inline style attribute`)
    assert.equal(/setAttribute\s*\(\s*['"`]style['"`]/u.test(text), false, `${label} must not call setAttribute('style', ...)`)
    assert.equal(/\.cssText\b/u.test(text), false, `${label} must not write .cssText`)
    assert.equal(/createElement\s*\(\s*['"`]style['"`]/u.test(text), false, `${label} must not create <style> elements`)
  }
  for (const { rel, url } of collectTsFiles(consoleSrcDir)) {
    if (rel === 'i18n-en.ts') continue
    assertNoInlineStyles(`apps/console/src/${rel}`, readFileSync(url, 'utf8'))
  }
  assert.equal(
    existsSync(new URL('app.js', consoleDistDir)),
    true,
    'apps/console/dist/app.js must exist before running check-console-logic (run `pnpm run build:console`)',
  )
  const distJsFiles = readdirSync(consoleDistDir).filter((name) => name.endsWith('.js'))
  const i18nEnChunks = distJsFiles.filter((name) => /^chunk-i18n-en-.*\.js$/.test(name))
  assert.equal(i18nEnChunks.length, 1, `expected split i18n-en chunk in apps/console/dist, got: ${distJsFiles.join(', ')}`)
  for (const name of distJsFiles) {
    if (name === 'i18n-en.js' || /^chunk-i18n-en-.*\.js$/.test(name)) continue
    assertNoInlineStyles(`apps/console/dist/${name}`, readFileSync(new URL(name, consoleDistDir), 'utf8'))
  }
  console.log('✓ console HTML and scripts contain zero inline styles (CSP style-src safe)')
}

// Knowledge base directory tree builder, breadcrumbs, icon selection, and EN translations.
{
  const kbTree = buildDirectoryTree(
    [
      { id: 'd1', relPath: 'root.pdf', title: 'root.pdf' },
      { id: 'd2', relPath: 'eng/guide.md', title: 'Guide' },
      { id: 'd3', relPath: 'policy/2026/hr.md', title: 'HR Policy' },
      { id: 'd4', relPath: 'policy/2026/fin.csv', title: 'Finance' },
    ],
    ['empty/nested'],
    [{ pathPrefix: 'policy/2026', targetType: 'department', targetId: 'dep_1', permission: 'read' }],
  )
  assert.equal(kbTree.root.totalDocCount, 4)
  assert.equal(kbTree.root.directDocs.length, 1)
  assert.deepEqual(kbTree.root.children.map(n => n.name), ['empty', 'eng', 'policy'])
  const policy2026 = kbTree.nodesByPath.get('policy/2026')
  assert.equal(policy2026?.name, '2026')
  assert.equal(policy2026?.depth, 2)
  assert.equal(policy2026?.totalDocCount, 2)
  assert.equal(policy2026?.hasCustomPermission, true)
  assert.equal(policy2026?.isVirtual, false)
  assert.equal(kbTree.nodesByPath.get('policy')?.totalDocCount, 2)
  assert.equal(kbTree.nodesByPath.get('policy')?.hasCustomPermission, false)
  assert.equal(kbTree.nodesByPath.get('empty/nested')?.isVirtual, true)
  assert.equal(kbTree.nodesByPath.get('empty/nested')?.totalDocCount, 0)
  assert.deepEqual(kbTree.ancestorPaths('policy/2026'), ['policy'])
  assert.deepEqual(kbTree.ancestorPaths('root'), [])
  assert.deepEqual(directoryBreadcrumbs(''), [{ path: '', name: '' }])
  assert.deepEqual(directoryBreadcrumbs('/policy/2026/hr/'), [
    { path: '', name: '' },
    { path: 'policy', name: 'policy' },
    { path: 'policy/2026', name: '2026' },
    { path: 'policy/2026/hr', name: 'hr' },
  ])
  assert.equal(fileTypeIconName('a/b.png'), 'image')
  assert.equal(fileTypeIconName('a/b.ts'), 'code')
  assert.equal(fileTypeIconName('a/b.md'), 'fileText')
  assert.equal(fileTypeIconName('a/b.bin'), 'file')

  assert.equal(suggestSpaceSlug(''), '')
  assert.equal(suggestSpaceSlug('测试知识库'), 'test-kb')
  assert.equal(suggestSpaceSlug('研发工程规范'), 'eng-specs')
  assert.equal(suggestSpaceSlug('行政与财务制度'), 'admin-finance-policy')
  assert.equal(suggestSpaceSlug('星辰科技知识库'), 'xckj-kb')
  assert.equal(suggestSpaceSlug('AI 研发指南 2026'), 'ai-eng-guide-2026')
  assert.equal(suggestSpaceSlug('objects'), 'objects-space')
  assert.equal(suggestSpaceSlug('测试知识库', ['test-kb']), 'test-kb-2')
  assert.equal(suggestSpaceSlug('测试知识库', ['test-kb', 'test-kb-2']), 'test-kb-3')
  assert.match(suggestSpaceSlug('!!!@@@'), /^space-[a-z0-9]{4}$/)
  assert.ok(Object.hasOwn(EN, '根据空间名称自动生成，可手动修改；仅支持小写字母、数字和连字符，创建后不可修改'))

  for (const key of [
    '尚未填写更新说明',
    '显示密码',
    '隐藏密码',
    '初始化控制台',
    '登录控制台',
    '首次初始化',
    '评估模式',
    '登录方式',
    '初始令牌',
    '账号登录',
    '企业级 AI 智能体与私有化管理平台',
    '场景包与能力分发',
    '企业知识库协同',
    '安全管控与审计',
    '存储配额',
    '目录结构',
    '展开全部',
    '收起全部',
    '新建文件夹',
    '已配置目录专项权限',
    '目录专项权限',
    '空目录 · 待上传',
    '目录权限',
    '新建子目录',
    '重命名目录',
    '上传到此目录',
    '上传文件夹到此目录',
    '列表范围',
    '全部子文件',
    '松开鼠标上传至「{target}」',
    '空目录',
    '没有匹配的文档',
    '返回',
    '授权',
    '重命名文件夹',
    '目标目录前缀',
    '目录下的文档、目录授权和场景包引用会一起更新',
    '已重命名文件夹',
    '授权目录：{prefix}',
    '已保存目录权限',
    '子目录专项授权',
    '文件夹前缀',
  ]) {
    assert.ok(Object.hasOwn(EN, key), 'missing EN translation for login/KB tree key: ' + key)
  }
  console.log('✓ knowledge base directory tree, breadcrumbs, file icons and login/KB EN translations verified')
}

// Safe Markdown parser used by console release notes and knowledge base preview.
{
  const blocks = parseMarkdownBlocks([
    '### 新功能',
    '',
    '> 升级前先更新服务端',
    '',
    '- 支持 **加粗**、`code`、[文档](https://dsmatrix.app) 与 [危险](javascript:alert(1))',
    '  续行说明',
    '- <script>alert(1)</script> 和 [数据](data:text/html,hi)',
    '',
    '1. 第一步',
    '2. 第二步',
    '',
    '| 指标 | 前 | 后 |',
    '| --- | --- | --- |',
    '| A\\|B | 10ms |',
    '',
    '---',
    '',
    '```sh',
    'echo ok',
    '```',
  ].join('\n'))
  assert.deepEqual(blocks.map(block => block.type), ['heading', 'blockquote', 'list', 'list', 'table', 'hr', 'code'])
  assert.equal(blocks[0].level, 3)
  assert.equal(blocks[1].lines[0], '升级前先更新服务端')
  assert.equal(blocks[2].ordered, false)
  assert.equal(blocks[2].items.length, 2)
  assert.ok(blocks[2].items[0].endsWith('续行说明'))
  assert.equal(blocks[3].ordered, true)
  assert.deepEqual(blocks[4].header, ['指标', '前', '后'])
  assert.deepEqual(blocks[4].rows, [['A|B', '10ms', '']])
  assert.equal(blocks[6].value, 'echo ok')

  const inline = parseMarkdownInline('**粗体** *斜体* ~~删除~~ `代码` [链接](https://dsmatrix.app) [坏1](javascript:alert(1)) [坏2](data:text/html,x) <script>alert(1)</script>')
  assert.ok(inline.some(node => node.type === 'strong' && node.children[0].value === '粗体'))
  assert.ok(inline.some(node => node.type === 'em' && node.children[0].value === '斜体'))
  assert.ok(inline.some(node => node.type === 'del' && node.children[0].value === '删除'))
  assert.ok(inline.some(node => node.type === 'code' && node.value === '代码'))
  assert.ok(inline.some(node => node.type === 'link' && node.href === 'https://dsmatrix.app'))
  assert.equal(inline.filter(node => node.type === 'link').length, 1, 'unsafe link schemes must degrade to plain text')
  assert.ok(inline.some(node => node.type === 'text' && node.value.includes('<script>alert(1)</script>')))

  const nestedFence = parseMarkdownBlocks([
    '````markdown',
    '```sh',
    'echo inner',
    '```',
    '~~~',
    '````',
  ].join('\n'))
  assert.deepEqual(nestedFence, [{ type: 'code', value: '```sh\necho inner\n```\n~~~' }], 'fenced code block must only close on matching char and length')

  const emptyLabelLink = parseMarkdownInline('[](https://dsmatrix.app/a_b_c*d*)')
  assert.equal(emptyLabelLink.length, 1)
  assert.equal(emptyLabelLink[0].type, 'link')
  assert.deepEqual(emptyLabelLink[0].children, [{ type: 'text', value: 'https://dsmatrix.app/a_b_c*d*' }], 'empty-label link must not parse URL characters as inline formatting')

  console.log('✓ console Markdown parser handles blocks, tables, formatting and rejects unsafe URLs/HTML')
}

// Intranet HTTP feed state, legacy client version check & new console EN translations.
{
  assert.equal(hostedFeedTransportState('https://dsmatrix.example.com/v1/client-updates/dsmatrix-latest.json'), 'https')
  assert.equal(hostedFeedTransportState('http://127.0.0.1:8080/v1/client-updates/dsmatrix-latest.json'), 'loopback-http')
  assert.equal(hostedFeedTransportState('http://localhost:8080/v1/client-updates/dsmatrix-latest.json'), 'loopback-http')
  assert.equal(hostedFeedTransportState('http://10.188.199.22:8080/v1/client-updates/dsmatrix-latest.json'), 'intranet-http')
  assert.equal(isLegacyHttpBlockedClientVersion('2.0.0'), true)
  assert.equal(isLegacyHttpBlockedClientVersion('2.0.5'), true)
  assert.equal(isLegacyHttpBlockedClientVersion('2.0.5+build.1'), true)
  assert.equal(isLegacyHttpBlockedClientVersion('2.0.6-rc.1'), true)
  assert.equal(isLegacyHttpBlockedClientVersion('2.0.6-rc-1'), true)
  assert.equal(isLegacyHttpBlockedClientVersion('2.0.6'), false)
  assert.equal(isLegacyHttpBlockedClientVersion('2.1.0'), false)
  assert.equal(isLegacyHttpBlockedClientVersion('unknown'), false)
  for (const key of [
    '当前托管更新源使用内网 HTTP（服务端已对清单启用 Ed25519 签名）。v2.0.6 及以上客户端可直接通过内网 HTTP 自动更新与强制升级；当前有 {n} 台在用设备运行 v2.0.5 及更早版本，这些设备仍强制要求 HTTPS，须先手动覆盖升级一次或为服务端配置 HTTPS 反向代理。',
    '当前托管更新源使用内网 HTTP（服务端已对清单启用 Ed25519 签名）。v2.0.6 及以上客户端可直接通过内网 HTTP 自动更新与强制升级；v2.0.5 及更早版本客户端仍强制要求 HTTPS，须先手动覆盖升级一次或为服务端配置 HTTPS 反向代理。',
    '当前为内网 HTTP 更新源，{n} 台 v2.0.5 及更早版本客户端无法直接拉取更新，需先手动覆盖升级一次或启用 HTTPS。',
    '服务端已配置企业自定义 CA（DSMATRIX_TLS_CA_FILE）。员工粘贴上方含校验码的完整加入地址即可自动建立应用内信任，无需向操作系统导入根证书。',
    '下载 ca.pem',
    '已配置企业自定义 CA，请将下载的 ca.pem 与 enrollment.json 置于同一系统托管目录。',
    '非托管第三方更新源须使用 https://；明文 HTTP 仅支持与管理服务端同源且带组织签名的托管清单',
  ]) {
    assert.ok(Object.hasOwn(EN, key), 'missing EN translation for intranet HTTP / CA key: ' + key)
  }
  console.log('✓ console intranet HTTP feed state, legacy version gate and EN translations verified')
}

// createProfileResolver matches effectiveProfilesForUser, preserves merge order and guards cycles.
{
  const profiles = [
    { id: 'p-tenant', name: 'Tenant' },
    { id: 'p-root', name: 'Root' },
    { id: 'p-child', name: 'Child' },
    { id: 'p-user', name: 'User' },
  ]
  const departments = [
    { id: 'd-root', name: 'HQ', parent_id: null },
    { id: 'd-child', name: 'Eng', parent_id: 'd-root' },
    { id: 'd-cycle-a', name: 'CycleA', parent_id: 'd-cycle-b' },
    { id: 'd-cycle-b', name: 'CycleB', parent_id: 'd-cycle-a' },
  ]
  const bindings = [
    { id: 'b1', profile_id: 'p-tenant', target_type: 'tenant', target_id: null },
    { id: 'b2', profile_id: 'p-root', target_type: 'department', target_id: 'd-root' },
    { id: 'b3', profile_id: 'p-child', target_type: 'department', target_id: 'd-child' },
    { id: 'b4', profile_id: 'p-user', target_type: 'user', target_id: 'u-1' },
    { id: 'b5', profile_id: 'p-tenant', target_type: 'user', target_id: 'u-1' },
  ]
  const resolve = createProfileResolver(profiles, bindings, departments)
  const users = [
    { id: 'u-1', department_id: 'd-child' },
    { id: 'u-2', department_id: 'd-cycle-a' },
    { id: 'u-3', department_id: null },
  ]
  for (const user of users) {
    assert.deepEqual(
      resolve(user).map(entry => ({ id: entry.profile.id, sourceType: entry.sourceType, sourceName: entry.sourceName })),
      effectiveProfilesForUser(user, profiles, bindings, departments).map(entry => ({ id: entry.profile.id, sourceType: entry.sourceType, sourceName: entry.sourceName })),
    )
  }
  assert.deepEqual(resolve(users[0]).map(entry => entry.profile.id), ['p-tenant', 'p-root', 'p-child', 'p-user'])
  assert.deepEqual(resolve(users[1]).map(entry => entry.profile.id), ['p-tenant'])
  console.log('✓ createProfileResolver matches effectiveProfilesForUser, merge order and cycle guard')
}

// Blind-review regressions: timeout EN copy, absolute() 4-digit year in en-US, createRequestSignal, and resetText timezone fallback.
{
  for (const key of ['请求超时，请检查网络连接后重试', '上传或请求超时，请检查网络连接后重试']) {
    assert.ok(Object.hasOwn(EN, key), 'missing EN translation for timeout error key: ' + key)
  }
  const enFmt = new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  })
  assert.match(enFmt.format(new Date(Date.parse('2026-04-05T14:05:06Z'))), /2026/)
  assert.match(absolute(Date.parse('2026-04-05T14:05:06Z')), /2026/)

  const preAborted = new AbortController()
  preAborted.abort(new Error('route-cancelled'))
  const reqPreAborted = createRequestSignal(preAborted.signal, 5_000)
  assert.equal(reqPreAborted.signal.aborted, true)
  assert.equal(reqPreAborted.isTimeout(), false)
  reqPreAborted.cleanup()

  const reqTimeout = createRequestSignal(undefined, 20)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(reqTimeout.signal.aborted, true)
  assert.equal(reqTimeout.isTimeout(), true)
  reqTimeout.cleanup()

  const futureMs = Date.parse('2026-05-01T00:00:00Z')
  assert.ok(resetText(futureMs, 'Asia/Shanghai').length > 0)
  assert.ok(resetText(futureMs, 'Invalid/Zone').length > 0)

  // countQuotaAlerts prefers server totalPeople over truncated people array and covers tenant/department/user at >= 80%.
  assert.equal(countQuotaAlerts([
    { quota: { id: 'q1', scopeType: 'member_default', scopeId: null, period: 'day', metric: 'tokens', amount: 80000, action: 'block', fallbackModel: null }, used: null, reset: null, people: [{ userId: 'u1', used: 90000 }], totalPeople: 150 },
    { quota: { id: 'q2', scopeType: 'tenant', scopeId: null, period: 'month', metric: 'cost', amount: 1000, action: 'block', fallbackModel: null }, used: 800, reset: null, people: [] },
    { quota: { id: 'q3', scopeType: 'department', scopeId: 'd1', period: 'month', metric: 'cost', amount: 1000, action: 'block', fallbackModel: null }, used: 799, reset: null, people: [] },
    { quota: { id: 'q4', scopeType: 'user', scopeId: 'u1', period: 'month', metric: 'cost', amount: 0, action: 'block', fallbackModel: null }, used: 10, reset: null, people: [] },
  ]), 151)

  // analyzeUserQuotaInteractions mirrors backend metering.quotasFor semantics.
  const qDepts = [
    { id: 'root', parent_id: null },
    { id: 'child', parent_id: 'root' },
    { id: 'other', parent_id: null },
  ]
  const qUsers = [{ id: 'u1', department_id: 'child' }]
  const qExisting = [
    { id: 'def_day_1', targetType: 'llm', targetId: null, scopeType: 'member_default', scopeId: null, period: 'day', metric: 'tokens', amount: 80000, action: 'block', fallbackModel: null },
    { id: 'def_day_2', targetType: 'llm', targetId: null, scopeType: 'member_default', scopeId: null, period: 'day', metric: 'tokens', amount: 50000, action: 'fallback', fallbackModel: 'cheap' },
    { id: 'def_month_cost', targetType: 'llm', targetId: null, scopeType: 'member_default', scopeId: null, period: 'month', metric: 'cost', amount: 100000000, action: 'block', fallbackModel: null },
    { id: 'own_month_cost', targetType: 'llm', targetId: null, scopeType: 'user', scopeId: 'u1', period: 'month', metric: 'cost', amount: 500000000, action: 'block', fallbackModel: null },
    { id: 'own_day_tokens', targetType: 'llm', targetId: null, scopeType: 'user', scopeId: 'u1', period: 'day', metric: 'tokens', amount: 900000, action: 'block', fallbackModel: null },
    { id: 'dept_root', targetType: 'llm', targetId: null, scopeType: 'department', scopeId: 'root', period: 'month', metric: 'cost', amount: 1000000000, action: 'block', fallbackModel: null },
    { id: 'dept_child', targetType: 'llm', targetId: null, scopeType: 'department', scopeId: 'child', period: 'month', metric: 'cost', amount: 500000000, action: 'block', fallbackModel: null },
    { id: 'dept_other', targetType: 'llm', targetId: null, scopeType: 'department', scopeId: 'other', period: 'month', metric: 'cost', amount: 500000000, action: 'block', fallbackModel: null },
    { id: 'tenant_cap', targetType: 'llm', targetId: null, scopeType: 'tenant', scopeId: null, period: 'month', metric: 'cost', amount: 5000000000, action: 'block', fallbackModel: null },
  ]
  const interCreate = analyzeUserQuotaInteractions(
    { targetType: 'llm', targetId: null, scopeType: 'user', scopeId: 'u1', period: 'day', metric: 'tokens' },
    'own_day_tokens',
    qUsers,
    qDepts,
    qExisting,
  )
  assert.deepEqual(interCreate.sameDefaults.map(q => q.id), ['def_day_1', 'def_day_2'])
  assert.deepEqual(interCreate.otherRules.map(q => q.id), ['own_month_cost', 'dept_root', 'dept_child', 'tenant_cap'])
  console.log('✓ timeout EN copy, absolute() year format, createRequestSignal, resetText, countQuotaAlerts and analyzeUserQuotaInteractions verified')
}
})

// Console design-guide static compliance guard (tokens, 0.5px borders, radius, weight, hover, theme selectors, raw select, EN keys).
test('console design-guide static compliance guard (tokens, borders, radii, hover, tooltips, EN keys)', async () => {
  const { readFileSync, readdirSync } = await import('node:fs')
  const consoleDir = new URL('../apps/console/', import.meta.url)
  const rawCss = readFileSync(new URL('style.css', consoleDir), 'utf8')
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, ' '))
  const lines = css.split(/\r?\n/)
  const colorViolations = []
  const staticTokenViolations = []
  const themeSelectorViolations = []
  const weightViolations = []
  const radiusViolations = []
  const cornerViolations = []
  const borderViolations = []
  const hoverViolations = []
  const hasSelectorViolations = []

  const blockStack = []
  let pendingPrelude = ''
  let pendingLine = 1
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]
    const stripped = line.replace(/url\([^)]*\)/g, 'url(...)')
    if (/(#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\()/i.test(stripped) || /:\s*(?:white|black)\b/i.test(stripped)) {
      colorViolations.push(`L${idx + 1}: ${line.trim()}`)
    }
    if (/--dsw-static-/.test(stripped)) {
      staticTokenViolations.push(`L${idx + 1}: ${line.trim()}`)
    }
    if (/\[data-(?:theme|ds-dark-theme)\b|prefers-color-scheme/.test(stripped)) {
      themeSelectorViolations.push(`L${idx + 1}: ${line.trim()}`)
    }
    for (const m of stripped.matchAll(/font-weight:\s*(\d+|bold|bolder)/gi)) {
      const val = m[1].toLowerCase()
      if (val === 'bold' || val === 'bolder' || Number(val) > 500) weightViolations.push(`L${idx + 1}: ${line.trim()}`)
    }
    for (const m of stripped.matchAll(/border-radius:\s*([^;}]+)/gi)) {
      const val = m[1].trim()
      if (val === '0' || val === 'inherit') continue
      if (!val.includes('var(--dsw-radius-') && !/(?:50%|100%|999px|9999px)/.test(val)) {
        radiusViolations.push(`L${idx + 1}: ${line.trim()}`)
      }
    }
    if (hasOnePxNeutralBorder(stripped)) {
      borderViolations.push(`L${idx + 1}: ${line.trim()}`)
    }
    if (/:has\(/.test(stripped)) {
      hasSelectorViolations.push(`L${idx + 1}: ${line.trim()}`)
    }
    for (let c = 0; c < stripped.length; c += 1) {
      const ch = stripped[c]
      if (ch === '{') {
        const prelude = pendingPrelude.trim()
        const isAtRule = prelude.startsWith('@')
        const isHoverMedia = isAtRule && isHoverHoverMedia(prelude)
        if (!isAtRule && prelude.includes(':hover') && !blockStack.some(frame => frame.isHoverMedia)) {
          hoverViolations.push(`L${pendingLine}: ${prelude}`)
        }
        blockStack.push({ isAtRule, isHoverMedia, startLine: pendingLine, body: '' })
        pendingPrelude = ''
      } else if (ch === '}') {
        const frame = blockStack.pop()
        if (frame && !frame.isAtRule) {
          const fullBody = frame.body + pendingPrelude
          if (/border-radius:\s*[^;}]*(?:50%|100%|999px|9999px)/.test(fullBody) && !/corner-shape:\s*round/.test(fullBody)) {
            cornerViolations.push(`L${frame.startLine}: missing corner-shape: round`)
          }
        }
        pendingPrelude = ''
      } else if (ch === ';') {
        if (blockStack.length > 0 && !blockStack[blockStack.length - 1].isAtRule) {
          blockStack[blockStack.length - 1].body += pendingPrelude + ';'
        }
        pendingPrelude = ''
      } else {
        if (pendingPrelude === '' && !/\s/.test(ch)) pendingLine = idx + 1
        pendingPrelude += ch
      }
    }
    if (pendingPrelude !== '') pendingPrelude += '\n'
  }

  assert.deepEqual(colorViolations, [], 'style.css must not hardcode literal colors:\n' + colorViolations.join('\n'))
  assert.deepEqual(staticTokenViolations, [], 'style.css must not reference --dsw-static-* tokens:\n' + staticTokenViolations.join('\n'))
  assert.deepEqual(themeSelectorViolations, [], 'style.css must not contain theme selectors or prefers-color-scheme:\n' + themeSelectorViolations.join('\n'))
  assert.deepEqual(weightViolations, [], 'style.css must keep font-weight <= 500:\n' + weightViolations.join('\n'))
  assert.deepEqual(radiusViolations, [], 'style.css must use --dsw-radius-* tokens:\n' + radiusViolations.join('\n'))
  assert.deepEqual(cornerViolations, [], 'style.css circular/pill radii must pair with corner-shape: round:\n' + cornerViolations.join('\n'))
  assert.deepEqual(borderViolations, [], 'style.css neutral borders must use 0.5px:\n' + borderViolations.join('\n'))
  assert.deepEqual(hoverViolations, [], 'style.css :hover rules must be wrapped in @media (hover: hover):\n' + hoverViolations.join('\n'))
  assert.deepEqual(hasSelectorViolations, [], 'style.css must use explicit state classes instead of :has():\n' + hasSelectorViolations.join('\n'))

  const consoleSrcDir = new URL('../apps/console/src/', import.meta.url)
  const collectSrcTs = (dirUrl, prefix = '') => {
    const out = []
    for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out.push(...collectSrcTs(new URL(entry.name + '/', dirUrl), rel))
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        out.push({ rel, url: new URL(entry.name, dirUrl) })
      }
    }
    return out
  }
  const allSrcTsFiles = collectSrcTs(consoleSrcDir)
  const rawSelects = []
  for (const { rel, url } of allSrcTsFiles) {
    if (rel === 'ui.ts' || rel === 'types.ts') continue
    const src = readFileSync(url, 'utf8')
    src.split(/\r?\n/).forEach((line, idx) => {
      if (/h\(['"]select['"]/.test(line) && !/selectedcontent/.test(line)) {
        rawSelects.push(`${rel}:L${idx + 1}`)
      }
    })
  }
  assert.equal(rawSelects.length, 1, 'only page-models.ts dynamic picker may call h("select") directly: ' + rawSelects.join(', '))
  assert.ok(rawSelects[0].startsWith('page-models.ts:'), 'unexpected raw h("select"): ' + rawSelects[0])

  const unescapeJsLiteral = (raw) => raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')

  const missingEnKeys = []
  for (const { rel, url } of allSrcTsFiles) {
    if (rel === 'i18n.ts' || rel === 'i18n-en.ts' || rel === 'types.ts') continue
    const src = readFileSync(url, 'utf8')
    for (const m of src.matchAll(/(?<![.\w])tf?\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g)) {
      const key = unescapeJsLiteral(m[2])
      if (/[\u4e00-\u9fff]/.test(key) && !Object.hasOwn(EN, key)) missingEnKeys.push(`${rel}: ${key}`)
    }
  }
  const nativeTitleViolations = []
  for (const { rel, url } of allSrcTsFiles) {
    if (rel === 'i18n.ts' || rel === 'i18n-en.ts' || rel === 'types.ts') continue
    const src = readFileSync(url, 'utf8')
    for (const call of scanConsoleHCalls(src)) {
      if (call.tagName !== 'iframe' && hasTopLevelObjectProp(call.propsText, 'title')) {
        nativeTitleViolations.push(`${rel}:L${call.line}: h('${call.tagName}', { ... title: ... })`)
      }
    }
    src.split(/\r?\n/).forEach((line, idx) => {
      if (/(?<!document|draft|entry|item|preset|pack|skill|plugin|space|node|meta|row|model|rule|option)\.title\s*=(?!=)/.test(line)) {
        nativeTitleViolations.push(`${rel}:L${idx + 1}: ${line.trim()}`)
      }
      if (/\.setAttribute\s*\(\s*['"]title['"]/.test(line)) {
        nativeTitleViolations.push(`${rel}:L${idx + 1}: ${line.trim()}`)
      }
    })
  }
  assert.deepEqual(nativeTitleViolations, [], 'console DOM nodes must use data-tooltip instead of native title:\n' + nativeTitleViolations.join('\n'))

  // Self-test lexical scanners against JSX arrow functions (`=>`), multi-line `h(...)`, and `not (hover: hover)`.
  assert.equal(isHoverHoverMedia('@media (hover: hover)'), true)
  assert.equal(isHoverHoverMedia('@media not (hover: hover)'), false)
  assert.equal(hasOnePxNeutralBorder('border: 1px solid var(--console-border);'), true)
  assert.equal(hasOnePxNeutralBorder('border: 1px solid var(--choice-border);'), true)
  {
    const jsxTitleAttrRe = /(?<![.\w-])title\s*=(?!=)/
    const jsxTags = scanJsxOpeningTags('<button onClick={() => setX(1)} title="bad"><input onChange={(e) => ok(e)} type="checkbox" /></button>')
    assert.equal(jsxTags.some(t => t.tagName === 'button' && jsxTitleAttrRe.test(t.attrsText)), true)
    assert.equal(jsxTags.some(t => t.tagName === 'input' && /type=['"]checkbox['"]/.test(t.attrsText)), true)
    const hCalls = scanConsoleHCalls("const x = h('div', {\n  class: 'card',\n  title: 'native-tip',\n}); const ok = h('button', {\n  onclick: () => confirm({ title: 'dialog-title' }),\n})")
    assert.equal(hCalls.some(c => c.tagName === 'div' && hasTopLevelObjectProp(c.propsText, 'title')), true)
    assert.equal(hCalls.some(c => c.tagName === 'button' && hasTopLevelObjectProp(c.propsText, 'title')), false)

    // Regex literals with odd quotes/backticks and character classes must not desync scanners.
    const regexBeforeJsx = "const q1 = /'/g; const q2 = /[`\"/]/; const ratio = (a + b) / 2 + (c + d) / 3;\nconst el = <button title=\"after-regex\" data-title=\"ok\" />;"
    const regexJsxTags = scanJsxOpeningTags(regexBeforeJsx)
    assert.equal(regexJsxTags.some(t => t.tagName === 'button' && jsxTitleAttrRe.test(t.attrsText)), true)
    const regexBeforeH = "const re = /['`]/; const out = h('div', { pattern: /\"/, title: 'bad' })"
    const regexHCalls = scanConsoleHCalls(regexBeforeH)
    assert.equal(regexHCalls.some(c => c.tagName === 'div' && hasTopLevelObjectProp(c.propsText, 'title')), true)

    // Comments before keys and ES6 shorthand properties in object literals.
    assert.equal(hasTopLevelObjectProp("/* lead comment */ title: 'bad'", 'title'), true)
    assert.equal(hasTopLevelObjectProp("// line comment\n  'title': 'bad'", 'title'), true)
    assert.equal(hasTopLevelObjectProp("class: 'card', /* inline */ title", 'title'), true)
    assert.equal(hasTopLevelObjectProp("title /* c */, class: 'card'", 'title'), true)
    assert.equal(hasTopLevelObjectProp('...title, label: title', 'title'), false)

    // TypeScript generics and non-attribute `title` forms must not trigger false positives.
    const genericTags = scanJsxOpeningTags("const [n, setN] = useState<number | null>(null); const x = fn <string | null>(null); const okBtn = <button data-title=\"ok\" onClick={() => item.title === 'a'} />;")
    assert.equal(genericTags.some(t => t.tagName === 'number' || t.tagName === 'string'), false)
    assert.equal(genericTags.some(t => t.tagName === 'button' && jsxTitleAttrRe.test(t.attrsText)), false)
  }

  // Verify every static class name referenced in console TypeScript sources is defined in style.css (or a known state/modifier class).
  const definedConsoleClasses = new Set()
  for (const m of rawCss.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) definedConsoleClasses.add(m[1])
  const knownConsoleStateClasses = new Set([
    'hidden', 'active', 'on', 'open', 'busy', 'clickable', 'disabled',
    'ok', 'warn', 'bad', 'accent', 'plain', 'info',
    'small', 'primary', 'ghost', 'danger', 'danger-outline', 'icon-only',
    'compact', 'wide', 'drawer', 'flush', 'num', 'mono', 'right', 'wrap', 'faint', 'muted',
    'leaf', 'root', 'login-mode-body', 'savebar-msg',
  ])
  const undefinedClassViolations = []
  for (const { rel, url } of allSrcTsFiles) {
    if (rel === 'i18n.ts' || rel === 'i18n-en.ts' || rel === 'types.ts') continue
    const src = readFileSync(url, 'utf8')
    src.split(/\r?\n/).forEach((line, idx) => {
      for (const m of line.matchAll(/\bclass\s*:\s*['"]([^'"]+)['"]/g)) {
        for (const cls of m[1].split(/\s+/)) {
          if (!cls || definedConsoleClasses.has(cls) || knownConsoleStateClasses.has(cls)) continue
          undefinedClassViolations.push(`${rel}:L${idx + 1}: .${cls}`)
        }
      }
    })
  }
  assert.deepEqual(undefinedClassViolations, [], 'console DOM nodes must not reference undefined CSS classes:\n' + undefinedClassViolations.join('\n'))

  // M11-7: knowledge selection map deduplicates case-insensitively while preserving original pathPrefix casing.
  const kbMap = buildKnowledgeSelectionMap([
    'sp_root',
    { spaceId: 'sp_docs', pathPrefix: 'Docs/HR' },
    { spaceId: 'sp_docs', pathPrefix: 'docs/hr' },
  ])
  assert.equal(kbMap.size, 2)
  assert.deepEqual(serializeKnowledgeSelectionMap(kbMap), [
    'sp_root',
    { spaceId: 'sp_docs', pathPrefix: 'docs/hr' },
  ])
  const kbPreserved = buildKnowledgeSelectionMap([{ spaceId: 'sp_docs', pathPrefix: 'Docs/HR' }])
  assert.deepEqual(serializeKnowledgeSelectionMap(kbPreserved), [{ spaceId: 'sp_docs', pathPrefix: 'Docs/HR' }])

  // M11-2 frontend: plugin icon data URL whitelist restricts to base64 png/jpeg/webp/svg+xml.
  assert.equal(SAFE_PLUGIN_ICON_DATA_URL_RE.test('data:image/png;base64,iVBORw0='), true)
  assert.equal(SAFE_PLUGIN_ICON_DATA_URL_RE.test('data:image/jpeg;base64,/9j/4AA='), true)
  assert.equal(SAFE_PLUGIN_ICON_DATA_URL_RE.test('data:image/webp;base64,UklGR='), true)
  assert.equal(SAFE_PLUGIN_ICON_DATA_URL_RE.test('data:image/svg+xml;base64,PHN2Zz4='), true)
  assert.equal(SAFE_PLUGIN_ICON_DATA_URL_RE.test('data:image/svg+xml,<svg onload=alert(1)>'), false)
  assert.equal(SAFE_PLUGIN_ICON_DATA_URL_RE.test('data:image/gif;base64,R0lGOD=='), false)
  assert.equal(SAFE_PLUGIN_ICON_DATA_URL_RE.test('data:text/html;base64,PHNjcmlwdD4='), false)

  // M11-8, M11-10: scene-packs external link uses safeHttpUrl, overview EN key exists, branding nav/page title unified.
  const scenePacksSrc = readFileSync(new URL('page-scene-packs.ts', consoleSrcDir), 'utf8')
  assert.match(scenePacksSrc, /safeHttpUrl\(\s*meta\?\.upstream\?\.url\s*\)/, 'page-scene-packs.ts must sanitize upstream URL with safeHttpUrl()')
  assert.ok(Object.hasOwn(EN, '{s} / {m} / {p}'), 'i18n-en.ts must include {s} / {m} / {p}')
  const appNavSrc = readFileSync(new URL('app.ts', consoleSrcDir), 'utf8')
  const brandingSrc = readFileSync(new URL('page-branding.ts', consoleSrcDir), 'utf8')
  assert.match(appNavSrc, /href:\s*'#\/branding',\s*label:\s*t\('品牌与个性化'\)/, 'app.ts #/branding nav label must match page-branding.ts title')
  assert.match(brandingSrc, /title:\s*t\('品牌与个性化'\)/, 'page-branding.ts title must match app.ts #/branding nav label')
  assert.match(appNavSrc, /function displayName\(\)(?::\s*string)?\s*\{\s*if \(!me\) return ''/, 'displayName() must guard null me during session loss')
  assert.match(appNavSrc, /toggleMenu\s*=\s*\(event(?::\s*[^)]+)?\)(?::\s*void)?\s*=>\s*\{\s*event\.stopPropagation\(\)\s*if \(!me\) return/, 'toggleMenu() must guard null me during session loss')

  const uiSrc = readFileSync(new URL('ui.ts', consoleSrcDir), 'utf8')
  const copyFnMatch = uiSrc.match(/export function copyButton[\s\S]*?return button\(/)
  assert.ok(copyFnMatch && /\btitle:\s*t\('复制'\)/.test(copyFnMatch[0]), 'copyButton iconOnly mode must pass title to button() for aria-label and data-tooltip')

  assert.deepEqual(missingEnKeys, [], 'console Chinese UI keys must have EN translations:\n' + missingEnKeys.join('\n'))
  console.log('✓ console design-guide static guard verified (colors, static tokens, theme selectors, weights, radii, corner-shape, 0.5px borders, hover guard, select, native title, copyButton, EN keys)')
})

test('apiDownload and verifiedDownload 401 unauthorized routing and auth broadcast', async () => {
{
  // apiDownload and verifiedDownload must trigger unauthorizedHandler on 401 without navigating to raw JSON.
  const origFetch = globalThis.fetch
  const unauthorizedCalls = []
  setUnauthorizedHandler((path, code) => { unauthorizedCalls.push({ path, code }) })
  globalThis.fetch = async (url) => {
    const href = String(url)
    if (href.includes('/admin/api/audit/export')) {
      return new Response(JSON.stringify({ error: 'session_idle_expired' }), { status: 401, headers: { 'content-type': 'application/json' } })
    }
    if (href.includes('/admin/api/me')) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } })
    }
    throw new Error('unexpected fetch: ' + href)
  }
  try {
    await assert.rejects(() => apiDownload('/admin/api/audit/export?format=csv', 'audit.csv'), error => error.status === 401 && error.code === 'session_idle_expired')
    await assert.rejects(() => verifiedDownload('/admin/api/kb/documents/doc1/download', 'doc.pdf'), error => error.status === 401 && error.code === 'unauthorized')
    assert.deepEqual(unauthorizedCalls, [
      { path: '/admin/api/audit/export?format=csv', code: 'session_idle_expired' },
      { path: '/admin/api/me', code: 'unauthorized' },
    ])
  } finally {
    globalThis.fetch = origFetch
    setUnauthorizedHandler(null)
  }
  console.log('✓ console apiDownload and verifiedDownload route 401 through unauthorizedHandler')
}

{
  // Audit export must handle 401 inside busy() rather than chaining .catch() onto busy() (which swallows errors and toasts).
  const { readFileSync } = await import('node:fs')
  const consoleSrcDir = new URL('../apps/console/src/', import.meta.url)
  const auditSource = readFileSync(new URL('page-audit.ts', consoleSrcDir), 'utf8')
  assert.doesNotMatch(auditSource, /busy\([\s\S]{0,120}apiDownload[\s\S]{0,120}\)\.catch\(/, 'audit export must not chain .catch() on busy(), which double-toasts 401')
  assert.match(auditSource, /catch \(error\) \{\s*if \((?:!isApiError\(error\) \|\| error\.status !== 401|error\?\.status !== 401)\)/, 'audit export must skip toast on 401 inside busy() callback')
  const appSource = readFileSync(new URL('app.ts', consoleSrcDir), 'utf8')
  assert.match(appSource, /handleSelfPasswordReset\(\)(?::\s*void)?[\s\S]{0,400}broadcastAuthInvalid\('password_changed'\)/, 'self password reset must broadcast password_changed rather than password_reset')
  console.log('✓ audit export 401 suppression and self-password-change broadcast verified')
}

{
  // MCP_PRESETS exported from presets.ts must include enterprise RAGFlow and Dify templates with tamper-proof identityHeaders.
  const ragflow = MCP_PRESETS.find(item => item.id === 'ragflow')
  const dify = MCP_PRESETS.find(item => item.id === 'dify')
  assert.ok(ragflow !== undefined, 'MCP_PRESETS must include ragflow preset')
  assert.ok(dify !== undefined, 'MCP_PRESETS must include dify preset')
  for (const preset of [ragflow, dify]) {
    assert.equal(preset.proxy, true, `${preset.id} preset must default proxy=true`)
    assert.equal(preset.config.transport, 'streamable-http')
    assert.ok(Array.isArray(preset.identityHeaders) && preset.identityHeaders.length >= 3, `${preset.id} preset must configure identityHeaders`)
    assert.ok(preset.identityHeaders.some(rule => rule.value === '{{user.id}}' && rule.required === true), `${preset.id} must require {{user.id}} identity header`)
    assert.ok(preset.identityHeaders.some(rule => rule.value === '{{user.email}}'), `${preset.id} must pass {{user.email}} identity header`)
    assert.ok(preset.identityHeaders.some(rule => rule.value === '{{user.department}}'), `${preset.id} must pass {{user.department}} identity header`)
  }
  console.log('✓ MCP_PRESETS RAGFlow and Dify enterprise RAG presets with identityHeaders verified')
}
})
})
