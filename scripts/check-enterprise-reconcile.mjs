/**
 * The enterprise reconciler and managed sources, without Electron.
 *
 * Reconcile: idempotent, drift-correcting, never touching what it did not
 * write, and fully removable. Sources: personal / file / server / invalid,
 * signed file mode, and fail-closed handling of broken files.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as parseYaml } from 'js-yaml'
import { API, generateOrganizationKey, keyFingerprint, PROTOCOL_VERSION, signDocument } from '@dsmatrix/protocol'
import {
  applyDesiredState,
  AUXILIARY_MODEL_PATCH_IDS,
  CUA_ANIMATIONS_ID,
  CUA_COMPUTER_USE_ID,
  CUA_DRIVER_MCP_ID,
  DENIAL_LOG_FILE,
  ENTERPRISE_HOST_PLUGIN_ID,
  KNOWLEDGE_PACKAGE_NAME,
  KNOWLEDGE_PLUGIN_ID,
  LEDGER_FILE,
  ledgerFileName,
  LEGACY_LEDGER_FILE,
  LOCKED_PATCH_IDS,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  managedPatchEntries,
  patchWithManagedBlock,
  readManagedRequiredPlugins,
  readManagedSeededPlugins,
  removeManagedConfiguration,
  WORKBENCH_PLUGIN_ID,
  compareSemver, installSinglePlugin, isPluginPolicySatisfied, planPluginSync, pluginRegistries,
  readLocalInstalledPlugins, removeManagedPlugins, removeSinglePlugin, runPluginSync, syncManagedPlugins,
  syncManagedPluginsDetailed,
} from '@dsmatrix/runtime-reconciler'
import { writeAtomic } from '../packages/runtime-reconciler/src/atomic-file.ts'
import { createEnterpriseController } from '../src/pro/enterprise/controller.ts'
import { isServerCacheUsableOffline } from '../src/pro/enterprise/offline-policy.ts'
import { PLAIN_CODEC, ServerSession } from '../src/pro/enterprise/server-session.ts'
import { CredentialEncryptionError, DeviceKeyDecryptionError } from '../src/pro/security/secret-codec.ts'
import { loadManagedSource } from '../src/pro/enterprise/managed-source.ts'
import { assertManagedMcpEdit, createGuard, DEFAULT_MESSAGE, installConfigEditorGuard, installCredentialsGuard, installManagedMcpGuard, installSettingsDocumentGuard, maskableNames } from '../src/pro/enterprise/policy-plugin.ts'
import { createPluginPolicyReader, serializeDesktopPluginPolicy } from '../src/pro/enterprise/plugin-policy-cache.ts'

const work = mkdtempSync(join(tmpdir(), 'dsh-enterprise-reconcile-'))
const TEMPLATE = '# Your patch layer\n[]\n'
let homes = 0
function home({ patch = TEMPLATE, credentials, bundles = ['@deepseek-ai/dsh-base'], dependencies = {} } = {}) {
  const dir = join(work, 'h' + String(++homes))
  mkdirSync(join(dir, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(dir, 'profiles', 'desktop', 'cordis.patch.yml'), patch)
  writeFileSync(join(dir, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies, dsh: { profile: { bundles } } }, null, 2))
  if (credentials !== undefined) writeFileSync(join(dir, '.credentials.yaml'), credentials, { mode: 0o600 })
  return dir
}
const read = (dir, ...path) => readFileSync(join(dir, ...path), 'utf8')
const base = { schema: 'dsmatrix/desired-state', version: 1, revision: 1, issuedAt: new Date().toISOString(), organization: { id: 'acme', name: 'Acme' } }
const state = {
  ...base,
  models: { providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.acme.example/v1', credential: 'DSMATRIX_ORG_KEY', models: [{ id: 'm' }] } } },
  credentials: { DSMATRIX_ORG_KEY: 'sk-1' },
  plugins: { indexes: ['https://idx.acme.example/index.json'] },
  skills: [{ name: 'acme', files: { 'SKILL.md': 'v1', 'ref/notes.md': 'notes' } }],
  tools: { deny: ['bash'] },
}

describe('enterprise reconcile and controller', () => {
  after(() => {
    rmSync(work, { recursive: true, force: true })
  })

  test('plugin policy caching preserves the last good view and recovers after replacement', async () => {
    const cached = join(work, 'plugin-policy.json')
    const readPolicy = createPluginPolicyReader(cached)
    assert.equal(readPolicy().available, false)
    writeFileSync(cached, JSON.stringify({ state: { ...base, plugins: { blocked: ['one'] } } }))
    const first = readPolicy()
    assert.equal(first.available, true)
    assert.deepEqual([...first.blocked], ['one'])
    assert.equal(readPolicy(), first, 'a stable state reuses the validated snapshot')
    writeFileSync(cached, '{')
    assert.equal(readPolicy().available, false)
    assert.deepEqual([...readPolicy().blocked], ['one'], 'the list keeps its last valid policy')
    writeFileSync(cached + '.next', JSON.stringify({ state: { ...base, revision: 2, plugins: { blocked: ['two'], indexes: ['https://idx.example/index.json'] } } }))
    renameSync(cached + '.next', cached)
    assert.equal(readPolicy().available, true)
    assert.deepEqual([...readPolicy().blocked], ['two'], 'an atomic replacement refreshes the snapshot')
    assert.ok(readPolicy().required.has('@deepseek-ai/dsh-experimental-plugin-market-bundle'), 'plugin policy reader protects market bundle when indexes are managed')
    console.log('✓ plugin policy caching preserves the last good view and recovers after replacement')
  })

  test('a narrower document and a wipe remove only what the client wrote', async () => {
    const userCredentials = 'version: 1\nrefs:\n  MY_OWN_KEY: mine\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: s\n'
    const dir = home({ credentials: userCredentials })
    assert.deepEqual(applyDesiredState(state, { dshHome: dir, policyPluginAvailable: true }), { problems: [], changed: true })
    assert.deepEqual(applyDesiredState(state, { dshHome: dir, policyPluginAvailable: true }), { problems: [], changed: false }, 'idempotent')
    const credentials = read(dir, '.credentials.yaml')
    assert.match(credentials, /DSMATRIX_ORG_KEY: sk-1/)
    assert.match(credentials, /MY_OWN_KEY: mine/, 'the person\'s own credential stays')
    assert.match(credentials, /client-connection\/browser-session/, 'records stay')
    assert.ok(JSON.parse(read(dir, 'profiles', 'desktop', 'package.json')).dsh.profile.bundles.includes('@deepseek-ai/dsh-experimental-plugin-market-bundle'))
    const managedPatch = read(dir, 'cordis.patch.yml')
    for (const row of ['ui-settings-account', 'ui-account-notifications', 'deepseek-account']) {
      assert.match(managedPatch, new RegExp('id: "?' + row + '"?[\\s\\S]{0,80}disabled: true'), row + ' is disabled')
    }
    assert.equal(read(dir, 'skills', 'acme', 'ref', 'notes.md'), 'notes')

    // Drift: a hand edit inside the block and a deleted skill come back.
    const drifted = read(dir, 'cordis.patch.yml').replace('- bash', '- nothing')
    writeFileSync(join(dir, 'cordis.patch.yml'), drifted)
    rmSync(join(dir, 'skills', 'acme'), { recursive: true })
    assert.equal(applyDesiredState(state, { dshHome: dir, policyPluginAvailable: true }).changed, true)
    assert.match(read(dir, 'cordis.patch.yml'), /- bash/)
    assert.ok(existsSync(join(dir, 'skills', 'acme', 'SKILL.md')))
    console.log('✓ apply is idempotent, keeps the person\'s credentials, and corrects drift')

    // A narrower document removes exactly what the old one added.
    const next = { ...base, revision: 2, skills: [{ name: 'acme', files: { 'SKILL.md': 'v2' } }] }
    applyDesiredState(next, { dshHome: dir, policyPluginAvailable: true })
    assert.doesNotMatch(read(dir, '.credentials.yaml'), /DSMATRIX_ORG_KEY/)
    assert.match(read(dir, '.credentials.yaml'), /MY_OWN_KEY/)
    assert.equal(existsSync(join(dir, 'skills', 'acme', 'ref')), false, 'stale skill files go')
    assert.equal(read(dir, 'skills', 'acme', 'SKILL.md'), 'v2')
    assert.equal(JSON.parse(read(dir, 'profiles', 'desktop', 'package.json')).dsh.profile.bundles.includes('@deepseek-ai/dsh-experimental-plugin-market-bundle'), false)
    const narrowerPatch = read(dir, 'cordis.patch.yml')
    assert.match(narrowerPatch, /id: ui-settings-account[\s\S]{0,80}disabled: true/, 'account rows stay hidden while managed')
    for (const id of ['ui-settings-models', 'llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai']) {
      assert.ok(managedPatchEntries(next).some(row => row.id === id && row.disabled === true), id + ' stays disabled without assigned models')
    }
    assert.doesNotMatch(narrowerPatch, /apiKeyEnv/, 'assigned route configuration is removed')
    assert.doesNotMatch(narrowerPatch, /plugin-market/)
    assert.match(narrowerPatch, /- web_search/, 'unprovisioned search remains disabled')
    assert.doesNotMatch(narrowerPatch, /- bash/, 'withdrawn tool rules are removed')

    removeManagedConfiguration({ dshHome: dir })
    assert.equal(existsSync(join(dir, 'skills', 'acme')), false)
    assert.equal(existsSync(join(dir, LEDGER_FILE)), false)
    assert.match(read(dir, '.credentials.yaml'), /MY_OWN_KEY/)
    assert.equal(read(dir, 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE, 'the patch layer returns to the user template')
    assert.doesNotMatch(read(dir, 'cordis.patch.yml'), /ui-settings-models|llm-pi-ai|web-search-deepseek/)
    console.log('✓ a narrower document and a wipe remove only what the client wrote')
  })

  test('a same-named personal skill and a missing policy plugin are reported, not overwritten', async () => {
    const dir = home()
    mkdirSync(join(dir, 'skills', 'acme'), { recursive: true })
    writeFileSync(join(dir, 'skills', 'acme', 'SKILL.md'), 'personal')
    const result = applyDesiredState(state, { dshHome: dir })
    assert.equal(read(dir, 'skills', 'acme', 'SKILL.md'), 'personal', 'a skill the person wrote is never replaced')
    assert.ok(result.problems.some(problem => /acme/.test(problem)))
    assert.ok(result.problems.some(problem => /policy plugin/.test(problem)), 'a missing policy plugin is reported, not silent')
    console.log('✓ a same-named personal skill and a missing policy plugin are reported, not overwritten')
  })

  test('enterprise MCP entries merge by name with personal static entries and retract cleanly', async () => {
    const userPatch = '# mine\n- id: mcp-manager\n  config:\n    servers:\n      personal:\n        transport: stdio\n        command: npx\n        args: ["-y", "personal-mcp"]\n      shared:\n        transport: stdio\n        command: personal-shared\n'
    const dir = home({ patch: userPatch })
    const mcpState = {
      ...base,
      mcp: [
        { name: 'shared', transport: 'stdio', command: 'enterprise-shared', args: ['--volume', '/a:/a', '--volume', '/b:/b'] },
        { name: 'enterprise', transport: 'streamable-http', url: 'https://mcp.acme.example/mcp' },
      ],
    }
    assert.deepEqual(applyDesiredState(mcpState, { dshHome: dir, policyPluginAvailable: true }), { problems: [], changed: true })
    const patch = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    assert.match(patch, /personal:/, 'personal static MCP entries survive the wholesale servers-map replacement')
    assert.match(patch, /enterprise:/, 'enterprise MCP is written')
    assert.match(patch, /command: enterprise-shared/, 'enterprise wins a same-named entry')
    assert.equal((patch.match(/--volume/g) ?? []).length, 2, 'repeated flags survive')
    applyDesiredState({ ...base, revision: 2 }, { dshHome: dir, policyPluginAvailable: true })
    const removed = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    assert.doesNotMatch(removed, /enterprise-shared|mcp\.acme\.example/, 'removed enterprise MCP entries leave with the managed block')
    assert.match(removed, /personal:/, 'personal entries remain when enterprise MCP is removed')
    console.log('✓ enterprise MCP entries merge by name with personal static entries and retract cleanly')
  })

  test('patch and credential files in shapes the client cannot edit are left untouched', async () => {
    const userPatch = '# mine\n- id: webserver\n  config:\n    port: !!js "Number(3090)"\n'
    const next = patchWithManagedBlock(userPatch, [{ id: 'x', disabled: true }])
    assert.ok(next.startsWith(userPatch), 'user rows, comments and !!js stay byte for byte')
    assert.equal(patchWithManagedBlock(patchWithManagedBlock(next, [{ id: 'y', disabled: true }]), []), userPatch, 'blocks replace and remove cleanly')
    assert.equal(patchWithManagedBlock('[{ id: webserver }]\n', [{ id: 'x' }]), undefined, 'flow lists are not edited')
    const badProfile = home({ patch: '[{ id: webserver }]\n' })
    writeFileSync(join(badProfile, 'cordis.patch.yml'), TEMPLATE)
    const stateNeedingProfile = { ...state, mcp: [{ name: 'corp', transport: 'streamable-http', url: 'https://mcp.acme.example/mcp' }] }
    assert.ok(applyDesiredState(stateNeedingProfile, { dshHome: badProfile, policyPluginAvailable: true }).problems.some(problem => /profile patch layer/.test(problem)))
    assert.equal(read(badProfile, 'cordis.patch.yml'), TEMPLATE, 'a malformed profile leaves the home patch untouched')
    const unreadable = home({ credentials: 'version: 1\nrefs: [broken\n' })
    const result = applyDesiredState(state, { dshHome: unreadable, policyPluginAvailable: true })
    assert.ok(result.problems.some(problem => /credential file/.test(problem)))
    assert.equal(read(unreadable, '.credentials.yaml'), 'version: 1\nrefs: [broken\n', 'an unparsable credential file is never overwritten')
    console.log('✓ patch and credential files in shapes the client cannot edit are left untouched')
  })

  test('user settings appended inside the managed block are rescued outside on reconcile', async () => {
    const dir = home()
    const stateWithMcp = { ...state, mcp: [{ name: 'corp-mcp', transport: 'streamable-http', url: 'https://mcp.acme.example/mcp' }] }
    assert.deepEqual(applyDesiredState(stateWithMcp, { dshHome: dir, policyPluginAvailable: true }), { problems: [], changed: true })
    const patchFile = join(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    const current = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    const userSettings = [
      '- id: ui-theme',
      '  config:',
      '    preference: dark',
      '- id: ui-settings-general',
      '  config:',
      '    welcomeNoticeVersion: 1',
      '',
    ].join('\n')
    assert.ok(current.includes(MANAGED_BLOCK_END))
    writeFileSync(patchFile, current.replace(MANAGED_BLOCK_END, userSettings + MANAGED_BLOCK_END))

    const nextState = { ...stateWithMcp, revision: 2, tools: { deny: ['bash', 'pwsh'] } }
    assert.deepEqual(applyDesiredState(nextState, { dshHome: dir, policyPluginAvailable: true }), { problems: [], changed: true })
    const updated = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    const blockStart = updated.indexOf(MANAGED_BLOCK_START)
    assert.ok(blockStart > 0, 'user entries are placed before the managed block')
    const beforeBlock = updated.slice(0, blockStart)
    const insideBlock = updated.slice(blockStart)
    assert.match(beforeBlock, /id:\s*ui-theme[\s\S]*preference:\s*dark/, 'ui-theme survives outside managed block')
    assert.match(beforeBlock, /id:\s*ui-settings-general[\s\S]*welcomeNoticeVersion:\s*1/, 'ui-settings-general survives outside managed block')
    assert.doesNotMatch(insideBlock, /ui-theme|ui-settings-general/, 'user entries are no longer inside managed block')
    assert.match(read(dir, 'cordis.patch.yml'), /- pwsh/, 'new enterprise policy is applied to locked home patch')
    assert.deepEqual(applyDesiredState(nextState, { dshHome: dir, policyPluginAvailable: true }), { problems: [], changed: false }, 'idempotent after rescuing user entries')

    const withExtraSetting = updated.replace(
      MANAGED_BLOCK_END,
      '- id: ui-shortcuts\n  config:\n    submit: cmd-enter\n' + MANAGED_BLOCK_END,
    )
    writeFileSync(patchFile, withExtraSetting)
    removeManagedConfiguration({ dshHome: dir })
    const afterRemove = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    assert.doesNotMatch(afterRemove, new RegExp(MANAGED_BLOCK_START + '|' + MANAGED_BLOCK_END))
    assert.doesNotMatch(afterRemove, /ui-settings-account|llm-deepseek|dsmatrix-policy/)
    assert.match(afterRemove, /id:\s*ui-theme/)
    assert.match(afterRemove, /id:\s*ui-settings-general/)
    assert.match(afterRemove, /id:\s*ui-shortcuts/)
    assert.doesNotMatch(afterRemove, /^\[\]\s*$/m, 'no orphan empty array alongside user entries')
    console.log('✓ user settings appended inside the managed block are rescued outside on reconcile')
  })

  test('plugin sync installs missing or mis-versioned required plugins and removes blocked ones', async () => {
    const dir = home({ bundles: ['a', 'dsh-purge'], dependencies: { a: '1.0.0', 'dsh-purge': '1.0.0' } })
    mkdirSync(join(dir, 'profiles', 'desktop', 'node_modules', 'a'), { recursive: true })
    writeFileSync(join(dir, 'profiles', 'desktop', 'node_modules', 'a', 'package.json'), JSON.stringify({ version: '1.0.0' }))
    const plan = planPluginSync({ ...base, plugins: { required: [{ name: 'a', spec: 'a@1.0.0' }, { name: 'b', spec: 'b@2.0.0' }], blocked: ['dsh-purge'] } }, dir)
    assert.deepEqual(plan, { install: [{ name: 'b', spec: 'b@2.0.0' }], remove: ['dsh-purge'] })
    const upgrade = planPluginSync({ ...base, plugins: { required: [{ name: 'a', spec: 'a@1.1.0' }] } }, dir)
    assert.deepEqual(upgrade.install, [{ name: 'a', spec: 'a@1.1.0' }], 'a different pinned version is reinstalled')
    // Reconcile emits plugin-manager row even when only fallbackRegistries is set (e.g. air-gapped []).
    const fallbackEntries = managedPatchEntries({ ...base, plugins: { fallbackRegistries: [] } }, { policyPluginAvailable: true, dshHome: dir })
    assert.deepEqual(fallbackEntries.find(e => e && e.id === 'plugin-manager'), { id: 'plugin-manager', disabled: false, config: { fallbackRegistries: [] } })
    // pluginRegistries & runPluginSync pass --registry= and --config.registry= in order.
    const regs = pluginRegistries({ ...base, plugins: { registry: 'https://primary.example/', fallbackRegistries: ['https://fallback.example/', 'https://primary.example/'] } })
    assert.deepEqual(regs, ['https://primary.example/', 'https://fallback.example/'])
    const calls = []
    const problems = await runPluginSync({ install: [{ name: 'pkg', spec: 'pkg@1.0.0' }], remove: ['bad'] }, async (args) => {
      calls.push(args)
      if (args[3] === 'add' && args.includes('--registry=https://primary.example/')) return { ok: false, output: 'ERR_PNPM_FETCH_404 not found' }
      return { ok: true, output: 'ok' }
    }, { registries: regs, chinese: () => true })
    assert.deepEqual(problems, [])
    assert.deepEqual(calls, [
      ['plugin', '--profile', 'desktop', 'remove', 'bad', '--config.registry=https://primary.example/'],
      ['plugin', '--profile', 'desktop', 'add', 'pkg@1.0.0', '--registry=https://primary.example/'],
      ['plugin', '--profile', 'desktop', 'add', 'pkg@1.0.0', '--registry=https://fallback.example/'],
    ])
    const gitFail = await runPluginSync({ install: [{ name: 'g', spec: 'git+https://git.internal/a/b.git#' + 'a'.repeat(40) }], remove: [] }, async () => ({
      ok: false, output: 'fatal: unable to access https://git.internal/a/b.git/: Could not resolve host',
    }), { chinese: () => true })
    assert.match(gitFail[0], /Git 插件仓库|内部 npm 镜像|\.tgz/)
    console.log('✓ plugin sync installs missing or mis-versioned required plugins and removes blocked ones')
  })

  test('the policy guard denies exactly the listed tools, records refusals, and masks them from agents', async () => {
    const guard = createGuard({ deny: ['bash'], message: 'no' })
    assert.equal(guard({ name: 'bash' }), 'no')
    assert.equal(guard({ name: 'read' }), undefined)
    assert.equal(createGuard({ deny: ['bash'] })({ name: 'bash' }), DEFAULT_MESSAGE)
    const recorded = []
    const recording = createGuard({ deny: ['bash'] }, tool => recorded.push(tool))
    recording({ name: 'read' })
    recording({ name: 'bash' })
    assert.deepEqual(recorded, ['bash'], 'only refused calls are recorded, by name')
    assert.deepEqual(maskableNames({ deny: ['bash', 'run_code', 'missing'] }, name => name !== 'missing'), ['bash'], 'present tools are masked; the code-mode transport stays guarded only')
    console.log('✓ the policy guard denies exactly the listed tools, records refusals, and masks them from agents')
  })

  test('managed sources: personal, file, signed file, server, and fail-closed invalid files', async () => {
    const dir = (name) => { const d = join(work, 'managed-' + name); mkdirSync(d); return d }
    assert.equal(loadManagedSource(dir('none')).kind, 'personal')
    const plain = dir('plain')
    writeFileSync(join(plain, 'managed.json'), JSON.stringify(state))
    assert.deepEqual([loadManagedSource(plain).kind, loadManagedSource(plain).signed], ['file', false])

    const org = generateOrganizationKey()
    const signed = dir('signed')
    writeFileSync(join(signed, 'organization-keys.json'), JSON.stringify({ keys: [org.record] }))
    writeFileSync(join(signed, 'managed.json'), JSON.stringify(signDocument(state, org.privateKeyPem)))
    assert.deepEqual([loadManagedSource(signed).kind, loadManagedSource(signed).signed], ['file', true])
    writeFileSync(join(signed, 'managed.json'), JSON.stringify(state))
    assert.equal(loadManagedSource(signed).kind, 'invalid', 'pinned keys require a signature')
    const tampered = signDocument(state, org.privateKeyPem)
    tampered.payload = { ...tampered.payload, tools: { deny: [] } }
    writeFileSync(join(signed, 'managed.json'), JSON.stringify(tampered))
    assert.match(loadManagedSource(signed).reason, /does not verify/)

    const broken = dir('broken')
    writeFileSync(join(broken, 'managed.json'), '{ not json')
    assert.equal(loadManagedSource(broken).kind, 'invalid', 'a broken file fails closed')

    const validRuntimeDir = dir('valid-runtime')
    writeFileSync(join(validRuntimeDir, 'managed.json'), JSON.stringify({
      ...state,
      agentRuntime: { python: 'bundled', packages: { 'win-x64': { sha256: 'a'.repeat(64), url: 'http://intranet.acme.example/r.zip' } } },
    }))
    assert.equal(loadManagedSource(validRuntimeDir).kind, 'file', 'valid agentRuntime policy loads cleanly')

    for (const [label, badAgentRuntime] of [
      ['invalid-python-mode', { python: 'evil' }],
      ['invalid-sha256', { python: 'bundled', packages: { 'win-x64': { sha256: 'not-hex' } } }],
      ['invalid-url-scheme', { python: 'bundled', packages: { 'mac-arm64': { sha256: 'b'.repeat(64), url: 'ftp://intranet.acme.example/r.zip' } } }],
    ]) {
      const badRuntimeDir = dir('bad-runtime-' + label)
      writeFileSync(join(badRuntimeDir, 'managed.json'), JSON.stringify({ ...state, agentRuntime: badAgentRuntime }))
      assert.equal(loadManagedSource(badRuntimeDir).kind, 'invalid', `invalid agentRuntime (${label}) must fail closed`)
    }
    const server = dir('server')
    writeFileSync(join(server, 'enrollment.json'), JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: 'https://dsh.acme.example', organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }))
    writeFileSync(join(server, 'managed.json'), JSON.stringify(state))
    assert.equal(loadManagedSource(server).kind, 'server', 'an enrollment wins over a managed file')
    console.log('✓ managed sources: personal, file, signed file, server, and fail-closed invalid files')
  })

  test('managed llm-pi-ai provider aligns streamIdleTimeoutMs and retryPolicy with llm-pi-ai defaults', async () => {
    const entries = managedPatchEntries(state, { policyPluginAvailable: true, dshHome: '/tmp/dsh-home' })
    const piAi = entries.find(entry => entry && typeof entry === 'object' && entry.id === 'llm-pi-ai')
    const gw = piAi?.config?.providers?.gw
    assert.ok(gw, 'managedPatchEntries includes llm-pi-ai gateway provider')
    assert.equal('timeoutMs' in gw, false, 'provider omits timeoutMs so streamIdleTimeoutMs guards header and chunk waits')
    assert.equal(gw.streamIdleTimeoutMs, 300_000, 'provider aligns streamIdleTimeoutMs with llm-pi-ai default (300000ms)')
    assert.equal(gw.retryPolicy?.mode, 'normal')
    assert.equal(gw.retryPolicy?.maxRetries, 5, 'provider aligns retryPolicy.maxRetries with llm-pi-ai default (5)')
    console.log('✓ managed llm-pi-ai provider aligns streamIdleTimeoutMs and retryPolicy with llm-pi-ai defaults')
  })

  test('client recovers from offline state via short backoff without manual sync (FIX-019)', async () => {
    // FIX-019: after going offline, the client retries quickly with short backoff and clears offline state automatically on recovery.
    const org = generateOrganizationKey()
    let serverHealthy = true
    const signed = signDocument(state, org.privateKeyPem)
    const mockServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt2', user: { id: 'u1', email: 'u@example.com', name: 'U' } }))
        return
      }
      if (!serverHealthy) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'service_unavailable' }))
        return
      }
      if (path === '/v1/desired-state') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(signed))
        return
      }
      if (path === '/v1/watch') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ revision: 1, changed: false }))
          }
        }, 80)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise((resolve, reject) => {
      mockServer.once('error', reject)
      mockServer.listen(0, '127.0.0.1', resolve)
    })
    const addr = mockServer.address()
    const base = 'http://127.0.0.1:' + String(typeof addr === 'object' && addr !== null ? addr.port : 0)
    const clientHome = join(work, 'offline-recovery-client')
    const entRoot = join(clientHome, 'enterprise')
    const emptyManaged = join(work, 'offline-recovery-managed')
    mkdirSync(entRoot, { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    const kp = generateKeyPairSync('ed25519')
    writeFileSync(join(emptyManaged, 'enrollment.json'), JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: base, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }))
    writeFileSync(join(entRoot, 'session.json'), JSON.stringify({ server: base, user: { id: 'u1', email: 'u@example.com', name: 'U' }, sealed: PLAIN_CODEC.seal('rt1') }))
    writeFileSync(join(entRoot, 'device.json'), JSON.stringify({
      server: base, deviceId: 'dev_1',
      publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    const ctrl = createEnterpriseController({
      clientHome, managedDir: emptyManaged, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true }), dshVersion: () => undefined, log: () => {},
      pollIntervalMs: 60_000, offlineRetryBaseMs: 40, offlineRetryMaxMs: 120,
    })
    try {
      assert.deepEqual(await ctrl.prepare(false), { kind: 'ready' })
      ctrl.startPolling(() => {})
      serverHealthy = false
      await ctrl.checkNow()
      assert.equal(ctrl.status().offline, true, 'client marks itself offline when server fails')
      serverHealthy = true
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && ctrl.status().offline === true) {
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      assert.equal(ctrl.status().offline, false, 'client recovers to online automatically without waiting for 5m poll or manual sync')
      console.log('✓ client recovers from offline state via short backoff without manual sync (FIX-019)')
    } finally {
      ctrl.stop()
      mockServer.closeAllConnections()
      await new Promise(resolve => mockServer.close(resolve))
    }
  })

  test('organisation policy summary exposes models, defaultModel, and Chinese/English denied tool labels (FIX-021)', async () => {
    // FIX-021: status().policy exposes cached models & deniedTools, and formatDeniedTools maps tool IDs to readable Chinese/English labels.
    const managedDir = join(work, 'policy-summary-managed')
    const clientHome = join(work, 'policy-summary-client')
    mkdirSync(managedDir, { recursive: true })
    const policyState = {
      ...base,
      models: {
        providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.acme.example/v1', models: [{ id: 'ds-chat', name: 'DeepSeek Chat' }, { id: 'ds-r1' }] } },
        default: { provider: 'gw', model: 'ds-chat' },
      },
      tools: { deny: ['bash', 'terminal_open', 'terminal_close', 'web_fetch'] },
    }
    writeFileSync(join(managedDir, 'managed.json'), JSON.stringify(policyState))
    const ctrl = createEnterpriseController({
      clientHome, managedDir, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => ({ encrypted: false, seal: x => x, open: x => x }),
      openBrowser: async () => {}, runPluginCommand: async () => ({ ok: true }), dshVersion: () => undefined, log: () => {},
    })
    assert.deepEqual(await ctrl.prepare(false), { kind: 'ready' })
    const st = ctrl.status()
    assert.ok(st.policy, 'enterprise status().policy exposes policy summary (FIX-021)')
    assert.deepEqual(st.policy, {
      models: ['DeepSeek Chat', 'ds-r1'],
      defaultModel: 'DeepSeek Chat',
      deniedTools: ['bash', 'terminal_open', 'terminal_close', 'web_fetch'],
    })
    const { formatDeniedTools } = await import('../src/pro/enterprise/tool-labels.ts')
    assert.equal(formatDeniedTools(st.policy.deniedTools, true), '运行 Bash 命令、终端会话、打开网页')
    assert.equal(formatDeniedTools(st.policy.deniedTools, false), 'Run Bash command, Terminal sessions, Fetch web pages')
    ctrl.stop()
    console.log('✓ organisation policy summary exposes models, defaultModel, and Chinese/English denied tool labels (FIX-021)')
  })

  test('diagnostics redact rotating market tokens and plugin-sync backoff holds across fresh issuedAt polls', async () => {
    // Diagnostics token redaction + plugin sync failure backoff on unchanged revision.
    const org = generateOrganizationKey()
    const syncState = {
      ...base,
      revision: 7,
      plugins: {
        indexes: ['https://dsh.acme.example/v1/market/usr1.bucket.sig/index.json'],
        registry: 'https://dsh.acme.example/v1/market/usr1.bucket.sig/registry/',
        fallbackRegistries: ['https://fallback.acme.example/'],
        required: [{ name: 'missing-plugin', spec: 'missing-plugin@1.0.0' }],
      },
    }
    let desiredCalls = 0
    const mockServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt2', user: { id: 'u1', email: 'u@example.com', name: 'U' } }))
        return
      }
      if (path === '/v1/desired-state') {
        desiredCalls += 1
        const issuedAt = new Date(1_800_000_000_000 + desiredCalls * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(signDocument({ ...syncState, issuedAt }, org.privateKeyPem)))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    const addr = mockServer.address()
    const baseUrl = 'http://127.0.0.1:' + String(addr.port)
    const clientHome = join(work, 'backoff-client')
    const entRoot = join(clientHome, 'enterprise')
    const emptyManaged = join(work, 'backoff-managed')
    mkdirSync(entRoot, { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    mkdirSync(join(entRoot, 'dsh', 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(entRoot, 'dsh', 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(entRoot, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE)
    const kp = generateKeyPairSync('ed25519')
    writeFileSync(join(emptyManaged, 'enrollment.json'), JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: baseUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }))
    writeFileSync(join(entRoot, 'session.json'), JSON.stringify({ server: baseUrl, user: { id: 'u1', email: 'u@example.com', name: 'U' }, sealed: PLAIN_CODEC.seal('rt1') }))
    writeFileSync(join(entRoot, 'device.json'), JSON.stringify({
      server: baseUrl, deviceId: 'dev_1',
      publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    let pluginRuns = 0
    const ctrl = createEnterpriseController({
      clientHome, managedDir: emptyManaged, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => {
        pluginRuns += 1
        return { ok: false, output: 'ERR_PNPM_FETCH_404 GET https://dsh.acme.example/v1/market/usr1.bucket.sig/registry/missing-plugin' }
      },
      dshVersion: () => undefined, log: () => {}, pollIntervalMs: 40, pluginRetryBaseMs: 5_000,
    })
    try {
      await ctrl.prepare(false)
      const diag = ctrl.diagnostics()
      assert.deepEqual(diag.document.pluginIndexes, ['https://dsh.acme.example/v1/market/<redacted>/index.json'])
      assert.equal(diag.document.pluginRegistry, 'https://dsh.acme.example/v1/market/<redacted>/registry/')
      assert.deepEqual(diag.document.pluginFallbackRegistries, ['https://fallback.acme.example/'])
      ctrl.startPolling(() => {})
      await ctrl.checkNow()
      assert.equal(pluginRuns, 2, 'first applyLive tries primary then fallback')
      const afterDiag = ctrl.diagnostics()
      assert.doesNotMatch(afterDiag.problems.join('\n'), /usr1\.bucket\.sig/, 'diagnostics problems redact rotating market tokens')
      assert.match(afterDiag.problems.join('\n'), /\/v1\/market\/<redacted>\//)
      const callsBefore = desiredCalls
      await new Promise(resolve => setTimeout(resolve, 160))
      assert.ok(desiredCalls > callsBefore, 'automatic poll ticks ran with fresh issuedAt')
      assert.equal(pluginRuns, 2, 'automatic polls skip plugin sync during backoff window even when issuedAt changes')
      await ctrl.checkNow()
      assert.equal(pluginRuns, 4, 'explicit checkNow resets backoff and retries immediately')
      console.log('✓ diagnostics redact rotating market tokens and plugin-sync backoff holds across fresh issuedAt polls')
    } finally {
      ctrl.stop()
      mockServer.closeAllConnections()
      await new Promise(resolve => mockServer.close(resolve))
    }
  })

  test('poll ignores a still-signed older revision and keeps the newer document on disk', async () => {
    // I9: after revision 5 is cached and applied, a still-signed revision 3 must
    // not overwrite disk. HTTP self-join would otherwise replay an old document.
    const org = generateOrganizationKey()
    let served = {
      ...base,
      revision: 5,
      skills: [{ name: 'policy', files: { 'SKILL.md': 'revision-five' } }],
      tools: { deny: ['bash'] },
    }
    const logs = []
    const mockServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt2', user: { id: 'u1', email: 'u@example.com', name: 'U' } }))
        return
      }
      if (path === '/v1/desired-state') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(signDocument(served, org.privateKeyPem)))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    const addr = mockServer.address()
    const baseUrl = 'http://127.0.0.1:' + String(addr.port)
    const clientHome = join(work, 'revision-replay-client')
    const entRoot = join(clientHome, 'enterprise')
    const emptyManaged = join(work, 'revision-replay-managed')
    mkdirSync(entRoot, { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    mkdirSync(join(entRoot, 'dsh', 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(entRoot, 'dsh', 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(entRoot, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE)
    const kp = generateKeyPairSync('ed25519')
    writeFileSync(join(emptyManaged, 'enrollment.json'), JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: baseUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }))
    writeFileSync(join(entRoot, 'session.json'), JSON.stringify({ server: baseUrl, user: { id: 'u1', email: 'u@example.com', name: 'U' }, sealed: PLAIN_CODEC.seal('rt1') }))
    writeFileSync(join(entRoot, 'device.json'), JSON.stringify({
      server: baseUrl, deviceId: 'dev_1',
      publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    const ctrl = createEnterpriseController({
      clientHome, managedDir: emptyManaged, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => undefined, log: (line) => { logs.push(line) }, pollIntervalMs: 60_000,
    })
    try {
      assert.deepEqual(await ctrl.prepare(false), { kind: 'ready' })
      ctrl.startPolling(() => {})
      assert.equal(await ctrl.checkNow(), 'applied')
      assert.equal(ctrl.status().revision, 5)
      assert.equal(read(join(entRoot, 'dsh'), 'skills', 'policy', 'SKILL.md'), 'revision-five')
      served = {
        ...base,
        revision: 3,
        skills: [{ name: 'policy', files: { 'SKILL.md': 'revision-three' } }],
        tools: { deny: ['pwsh'] },
      }
      assert.equal(await ctrl.checkNow(), 'unchanged')
      assert.equal(ctrl.status().revision, 5, 'cache keeps the newer revision')
      assert.equal(JSON.parse(readFileSync(join(entRoot, 'state.json'), 'utf8')).state.revision, 5)
      assert.equal(read(join(entRoot, 'dsh'), 'skills', 'policy', 'SKILL.md'), 'revision-five', 'disk is not rolled back to the older document')
      const patches = read(join(entRoot, 'dsh'), 'profiles', 'desktop', 'cordis.patch.yml')
        + '\n' + (existsSync(ctrl.lockedOverlayPath()) ? readFileSync(ctrl.lockedOverlayPath(), 'utf8') : '')
      assert.doesNotMatch(patches, /- pwsh/)
      assert.match(patches, /- bash/)
      assert.ok(logs.some(line => line.includes('ignored revision 3 older than 5')), 'the older document is logged as ignored')
      served = {
        ...base,
        revision: 6,
        skills: [{ name: 'policy', files: { 'SKILL.md': 'revision-six' } }],
        tools: { deny: ['bash'] },
      }
      assert.equal(await ctrl.checkNow(), 'applied')
      assert.equal(ctrl.status().revision, 6)
      assert.equal(read(join(entRoot, 'dsh'), 'skills', 'policy', 'SKILL.md'), 'revision-six')
      console.log('✓ poll ignores a still-signed older revision and keeps the newer document on disk')
    } finally {
      ctrl.stop()
      mockServer.closeAllConnections()
      await new Promise(resolve => mockServer.close(resolve))
    }
  })

  test('aligned model capabilities reconcile into dsh-llm-pi-ai and org rename syncs in status()', async () => {
    // Aligned model capabilities (maxTokens, input, reasoningEfforts) reconcile into cordis.patch.yml
    // and pass @deepseek-ai/dsh-llm-pi-ai runtime validation; org rename updates controller status.
    const dir = home()
    const capState = {
      ...base,
      revision: 3,
      allowPersonal: true,
      organization: { id: 'acme', name: 'Acme Renamed' },
      models: {
        providers: {
          gw: {
            api: 'openai-completions',
            baseURL: 'https://gw.acme.example/v1',
            credential: 'DSMATRIX_ORG_KEY',
            models: [
              {
                id: 'deepseek-flash',
                name: 'DeepSeek Flash',
                contextWindow: 1_000_000,
                maxTokens: 128_000,
                input: ['text', 'image'],
                reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' },
              },
              {
                id: 'deepseek-no-reasoning',
                name: 'DeepSeek Plain',
                contextWindow: 64_000,
                input: ['text'],
                reasoningEfforts: false,
              },
            ],
          },
        },
        default: { provider: 'gw', model: 'deepseek-flash' },
      },
      credentials: { DSMATRIX_ORG_KEY: 'sk-cap' },
    }
    assert.deepEqual(applyDesiredState(capState, { dshHome: dir, policyPluginAvailable: true }), { problems: [], changed: true })
    const homePatch = parseYaml(read(dir, 'cordis.patch.yml'))
    const piAiRow = homePatch.find(row => row?.id === 'llm-pi-ai')
    assert.ok(piAiRow && piAiRow.disabled === false)
    const modelRow = piAiRow.config.providers.gw.models[0]
    assert.deepEqual(modelRow.input, ['text', 'image'])
    assert.equal(modelRow.maxTokens, 128_000)
    assert.deepEqual(modelRow.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })
    const noReasoningRow = piAiRow.config.providers.gw.models[1]
    assert.equal(noReasoningRow.reasoningEfforts, false)

    const upstreamPiAiEntry = join(process.cwd(), 'upstream', 'deepseek-harness', 'packages', 'llm', 'llm-pi-ai', 'lib', 'index.js')
    let piAiEntry = existsSync(upstreamPiAiEntry) ? upstreamPiAiEntry : undefined
    if (piAiEntry === undefined && existsSync('node_modules/.pnpm')) {
      const piAiPkgDir = readdirSync('node_modules/.pnpm').find(d => d.startsWith('@deepseek-ai+dsh-llm-pi-ai@'))
      if (piAiPkgDir !== undefined) {
        piAiEntry = join(process.cwd(), 'node_modules/.pnpm', piAiPkgDir, 'node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js')
      }
    }
    assert.ok(piAiEntry !== undefined && existsSync(piAiEntry), 'dsh-llm-pi-ai built entry present in upstream workspace')
    const { Config: PiAiConfig, apply: applyPiAi } = await import(pathToFileURL(piAiEntry).href)
    let adapter
    const fakeCtx = {
      fiber: {},
      reflect: { provide() {} },
      get() { return undefined },
      llm: {
        registerAdapter(_providers, a) { adapter = a; return () => {} },
        registerConfigurableProviders() { return { update() {}, dispose() {} } },
        registerModelDiscovery() { return () => {} },
      },
      credentials: { get: () => undefined, has: () => false },
      logger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
      on() {},
      effect(fn) { fn() },
      inject() {},
    }
    applyPiAi(fakeCtx, PiAiConfig(piAiRow.config))
    assert.ok(adapter, 'dsh-llm-pi-ai registers PiAiAdapter')
    const info = await adapter.resolveModel('gw', 'deepseek-flash')
    assert.deepEqual(info.inputModalities, ['text', 'image'], 'dsh-llm-pi-ai materializes image input modality')
    assert.equal(info.context?.contextWindow, 1_000_000, 'dsh-llm-pi-ai materializes contextWindow')
    assert.equal(info.defaultMaxTokens, 128_000, 'dsh-llm-pi-ai materializes maxTokens')
    assert.deepEqual(
      info.reasoning?.efforts?.map(e => e.id),
      ['off', 'low', 'medium', 'high'],
      'dsh-llm-pi-ai materializes reasoning efforts',
    )
    const plainInfo = await adapter.resolveModel('gw', 'deepseek-no-reasoning')
    assert.equal(plainInfo.reasoning, undefined, 'dsh-llm-pi-ai disables reasoning when reasoningEfforts is false')

    const renameClient = join(work, 'rename-client')
    const renameEnt = join(renameClient, 'enterprise')
    const renameManaged = join(work, 'rename-managed')
    mkdirSync(renameEnt, { recursive: true })
    mkdirSync(renameManaged, { recursive: true })
    const renameOrgKey = generateOrganizationKey()
    writeFileSync(join(renameManaged, 'enrollment.json'), JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: 'https://dsh.acme.example', organization: { id: 'acme', name: 'Old Org' }, keys: [renameOrgKey.record] }))
    writeFileSync(join(renameEnt, 'state.json'), JSON.stringify({ receivedAt: Date.now(), source: 'server', state: capState, envelope: signDocument(capState, renameOrgKey.privateKeyPem, renameOrgKey.record.keyId) }))
    const renameCtrl = createEnterpriseController({
      clientHome: renameClient, managedDir: renameManaged, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }), dshVersion: () => undefined, log: () => {},
    })
    assert.equal(renameCtrl.status().organization, 'Acme Renamed', 'status() reads latest organization name from cached DesiredState')
    assert.equal(renameCtrl.personalOption(), 'Acme Renamed', 'personalOption() reads latest organization name from cached DesiredState')
    // Tampering with envelope signature or replacing state with unsigned content must be rejected by readCache().
    writeFileSync(join(renameEnt, 'state.json'), JSON.stringify({ receivedAt: Date.now(), source: 'server', state: capState }))
    assert.equal(renameCtrl.currentDesiredState(), undefined, 'unsigned server state.json must be rejected by readCache()')
    const badSigned = signDocument({ ...capState, organization: { id: 'acme', name: 'Tampered Org' } }, generateOrganizationKey().privateKeyPem)
    writeFileSync(join(renameEnt, 'state.json'), JSON.stringify({ receivedAt: Date.now(), source: 'server', state: capState, envelope: badSigned }))
    assert.equal(renameCtrl.currentDesiredState(), undefined, 'server state.json signed by untrusted key must be rejected by readCache()')
    renameCtrl.stop()
    console.log('✓ aligned model capabilities reconcile into dsh-llm-pi-ai and org rename syncs in status()')
  })

  test('required-plugin ledger handles Git self-heal, withdrawal uninstall, orphan bundle prune, retry isolation, manifest errors, and wipe', async () => {
    // Managed required-plugin lifecycle: adopt, heal broken Git packages, uninstall when withdrawn,
    // prune orphan bundle entries without pnpm remove, isolate per-plugin removal failures, and wipe cleanly.
    const commit = 'a'.repeat(40)
    const gitSpec = 'git+https://github.com/example/dsh-identity-proxy.git#' + commit
    const dir = home({
      bundles: ['dsh-identity-proxy', 'orphan-only'],
      dependencies: { 'dsh-identity-proxy': 'github:example/dsh-identity-proxy#' + commit },
    })
    // Missing node_modules/dsh-identity-proxy must NOT be treated as satisfied for Git specs.
    const brokenGitPlan = planPluginSync({
      ...base,
      plugins: { required: [{ name: 'dsh-identity-proxy', spec: gitSpec }] },
    }, dir)
    assert.deepEqual(brokenGitPlan.install, [{ name: 'dsh-identity-proxy', spec: gitSpec }], 'Git plugin missing node_modules is scheduled for reinstall')

    // Once installed on disk, syncManagedPlugins adopts it into the ledger.
    mkdirSync(join(dir, 'profiles', 'desktop', 'node_modules', 'dsh-identity-proxy'), { recursive: true })
    writeFileSync(join(dir, 'profiles', 'desktop', 'node_modules', 'dsh-identity-proxy', 'package.json'), JSON.stringify({ version: '1.0.0' }))
    const syncCalls = []
    assert.deepEqual(await syncManagedPlugins(
      { ...base, plugins: { required: [{ name: 'dsh-identity-proxy', spec: gitSpec }, { name: 'second-req', spec: 'second-req@1.0.0' }] } },
      dir,
      async (args) => {
        syncCalls.push(args)
        if (args[3] === 'add' && args[4] === 'second-req@1.0.0') {
          const pkg = JSON.parse(read(dir, 'profiles', 'desktop', 'package.json'))
          pkg.dependencies['second-req'] = '1.0.0'
          pkg.dsh.profile.bundles.push('second-req')
          writeFileSync(join(dir, 'profiles', 'desktop', 'package.json'), JSON.stringify(pkg, null, 2))
          mkdirSync(join(dir, 'profiles', 'desktop', 'node_modules', 'second-req'), { recursive: true })
          writeFileSync(join(dir, 'profiles', 'desktop', 'node_modules', 'second-req', 'package.json'), JSON.stringify({ version: '1.0.0' }))
        }
        return { ok: true, output: 'ok' }
      },
    ), [])
    assert.deepEqual(JSON.parse(read(dir, LEDGER_FILE)).requiredPlugins.sort(), ['dsh-identity-proxy', 'second-req'])

    // Withdrawing both plugins removes each independently; one failure does not block the other.
    const removeCalls = []
    const partialProblems = await syncManagedPlugins(
      { ...base, revision: 2, plugins: { required: [], blocked: ['orphan-only'] } },
      dir,
      async (args) => {
        removeCalls.push(args)
        if (args[4] === 'second-req') return { ok: false, output: 'EBUSY locked' }
        const pkg = JSON.parse(read(dir, 'profiles', 'desktop', 'package.json'))
        Reflect.deleteProperty(pkg.dependencies, args[4])
        pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter(b => b !== args[4])
        writeFileSync(join(dir, 'profiles', 'desktop', 'package.json'), JSON.stringify(pkg, null, 2))
        return { ok: true, output: 'ok' }
      },
    )
    assert.equal(partialProblems.length, 1, 'failed removal reports one problem')
    assert.ok(!removeCalls.some(args => args.includes('orphan-only')), 'orphan bundle without dependency is pruned directly without pnpm remove')
    const afterPartialPkg = JSON.parse(read(dir, 'profiles', 'desktop', 'package.json'))
    assert.equal(afterPartialPkg.dsh.profile.bundles.includes('orphan-only'), false, 'orphan bundle removed from manifest')
    assert.equal(afterPartialPkg.dsh.profile.bundles.includes('dsh-identity-proxy'), false, 'withdrawn required plugin removed')
    assert.deepEqual(JSON.parse(read(dir, LEDGER_FILE)).requiredPlugins, ['second-req'], 'failed withdrawal stays in ledger for retry')

    // Wipe removes remaining tracked required plugins and cleans the ledger, passing explicit dshHome target.
    const wipeTargets = []
    assert.deepEqual(await removeManagedPlugins(dir, async (args, target) => {
      wipeTargets.push(target?.dshHome)
      const pkg = JSON.parse(read(dir, 'profiles', 'desktop', 'package.json'))
      Reflect.deleteProperty(pkg.dependencies, args[4])
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter(b => b !== args[4])
      writeFileSync(join(dir, 'profiles', 'desktop', 'package.json'), JSON.stringify(pkg, null, 2))
      return { ok: true, output: 'ok' }
    }), [])
    assert.deepEqual(wipeTargets, [dir], 'plugin command runner receives explicit enterprise dshHome target')
    assert.equal(existsSync(join(dir, LEDGER_FILE)), false, 'ledger removed once all managed entries clear')

    // If a remove command exits 0 without actually removing the dependency from package.json,
    // pruneOrphanBundle returns false without throwing and keeps the plugin in the ledger for retry.
    const stuckDir = home({ bundles: ['stuck-pkg'], dependencies: { 'stuck-pkg': '1.0.0' } })
    mkdirSync(join(stuckDir, 'profiles', 'desktop', 'node_modules', 'stuck-pkg'), { recursive: true })
    writeFileSync(join(stuckDir, 'profiles', 'desktop', 'node_modules', 'stuck-pkg', 'package.json'), JSON.stringify({ version: '1.0.0' }))
    assert.deepEqual(await syncManagedPlugins({ ...base, plugins: { required: [{ name: 'stuck-pkg', spec: 'stuck-pkg@1.0.0' }] } }, stuckDir, async () => ({ ok: true, output: '' })), [])
    const stuckProblems = await syncManagedPlugins({ ...base, revision: 2, plugins: { required: [] } }, stuckDir, async () => ({ ok: true, output: '' }))
    assert.equal(stuckProblems.length, 1, 'uncleaned manifest after ok remove reports a problem instead of silently clearing ledger')
    assert.deepEqual(JSON.parse(read(stuckDir, LEDGER_FILE)).requiredPlugins, ['stuck-pkg'])

    // Unreadable/corrupted package.json must preserve the requiredPlugins ledger (never wipe it silently).
    writeFileSync(join(stuckDir, 'profiles', 'desktop', 'package.json'), '{broken')
    const corruptSyncProblems = await syncManagedPlugins({ ...base, revision: 3, plugins: { required: [] } }, stuckDir, async () => ({ ok: true, output: '' }))
    assert.equal(corruptSyncProblems.length, 1, 'corrupted manifest reports a sync problem')
    assert.deepEqual(JSON.parse(read(stuckDir, LEDGER_FILE)).requiredPlugins, ['stuck-pkg'], 'sync preserves ledger when manifest is unreadable')
    const corruptWipeProblems = await removeManagedPlugins(stuckDir, async () => ({ ok: true, output: '' }))
    assert.equal(corruptWipeProblems.length, 1, 'corrupted manifest reports a wipe problem')
    assert.deepEqual(JSON.parse(read(stuckDir, LEDGER_FILE)).requiredPlugins, ['stuck-pkg'], 'wipe preserves ledger when manifest is unreadable')
    console.log('✓ required-plugin ledger handles Git self-heal, withdrawal uninstall, orphan bundle prune, retry isolation, manifest errors, and wipe')
  })

  test('personal MCPs survive/delete cleanly and enterprise MCP guard reloads/disposes cleanly through Cordis Proxy', async () => {
    // Personal MCP added via official UI (inside managed block's mcp-manager row) survives sync and retraction;
    // deleting an originally-outside personal MCP inside the managed block does not resurrect it;
    // installManagedMcpGuard cleanly updates/disposes through a Cordis-style traceable Proxy.
    const dir = home()
    const withCorpMcp = {
      ...base,
      mcp: [{ name: 'corp-docs', transport: 'streamable-http', url: 'https://mcp.acme.example/docs' }],
    }
    applyDesiredState(withCorpMcp, { dshHome: dir, policyPluginAvailable: true })
    const homePatch = parseYaml(read(dir, 'cordis.patch.yml'))
    const policyRow = homePatch.find(row => row?.id === WORKBENCH_PLUGIN_ID)
    assert.deepEqual(policyRow?.config?.managedMcps, ['corp-docs'], 'policy plugin receives managedMcps in locked home patch')

    // Simulate ConfigEditor.edit() adding a personal MCP into the managed block's mcp-manager row.
    const patchPath = join(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    const beforeEdit = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    const edited = beforeEdit.replace(
      '        enabled: true\n',
      '        enabled: true\n      my-personal:\n        transport: stdio\n        command: npx\n        args:\n          - my-mcp\n',
    )
    assert.notEqual(edited, beforeEdit, 'test fixture inserted personal MCP into managed block')
    writeFileSync(patchPath, edited)

    // Subsequent sync keeps personal MCP alongside corp-docs.
    applyDesiredState({ ...withCorpMcp, revision: 2 }, { dshHome: dir, policyPluginAvailable: true })
    assert.match(read(dir, 'profiles', 'desktop', 'cordis.patch.yml'), /my-personal:/, 'personal MCP added inside managed block survives enterprise sync')

    // Removing all enterprise MCPs rescues the personal MCP outside the managed block and drops corp-docs.
    applyDesiredState({ ...base, revision: 3 }, { dshHome: dir, policyPluginAvailable: true })
    const afterRetract = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    assert.doesNotMatch(afterRetract, /corp-docs/, 'retracted enterprise MCP is removed')
    assert.doesNotMatch(afterRetract, new RegExp(MANAGED_BLOCK_START), 'managed block is removed when no profile entries remain')
    assert.match(afterRetract, /my-personal:/, 'personal MCP is rescued outside the managed block')

    // Re-adding enterprise MCP, then deleting the originally-outside personal MCP via official UI (inside managed block),
    // must NOT resurrect it on next sync or after enterprise MCP retraction.
    applyDesiredState({ ...withCorpMcp, revision: 4 }, { dshHome: dir, policyPluginAvailable: true })
    assert.match(read(dir, 'profiles', 'desktop', 'cordis.patch.yml'), /my-personal:/)
    const rawWithBoth = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
    const splitAt = rawWithBoth.indexOf(MANAGED_BLOCK_START)
    assert.ok(splitAt > 0)
    const managedTail = rawWithBoth.slice(splitAt).replace(
      /      my-personal:\n[\s\S]*?(?=      corp-docs:)/,
      '',
    )
    assert.notEqual(managedTail, rawWithBoth.slice(splitAt))
    writeFileSync(patchPath, rawWithBoth.slice(0, splitAt) + managedTail)
    applyDesiredState({ ...withCorpMcp, revision: 5 }, { dshHome: dir, policyPluginAvailable: true })
    const afterDeleteBlock = read(dir, 'profiles', 'desktop', 'cordis.patch.yml').split(MANAGED_BLOCK_START)[1] ?? ''
    assert.doesNotMatch(afterDeleteBlock, /my-personal:/, 'deleted personal MCP does not resurrect in managed block')
    applyDesiredState({ ...base, revision: 6 }, { dshHome: dir, policyPluginAvailable: true })
    const finalPatchRows = parseYaml(read(dir, 'profiles', 'desktop', 'cordis.patch.yml'))
    const lastMcpRow = finalPatchRows.filter(row => row?.id === 'mcp-manager').at(-1)
    assert.deepEqual(lastMcpRow?.config?.servers, {}, 'deleted personal MCP stays deleted after enterprise MCP retraction')

    // Re-adding an enterprise MCP later must respect Cordis override semantics (latest outside row is `{}`),
    // so the earlier deleted `my-personal` never resurrects; managed row also sets `disabled: false`.
    applyDesiredState({ ...withCorpMcp, revision: 7 }, { dshHome: dir, policyPluginAvailable: true })
    const readdedBlock = read(dir, 'profiles', 'desktop', 'cordis.patch.yml').split(MANAGED_BLOCK_START)[1] ?? ''
    assert.doesNotMatch(readdedBlock, /my-personal:/, 'deleted personal MCP never resurrects when enterprise MCP is re-added')
    assert.match(readdedBlock, /disabled: false/, 'managed mcp-manager row explicitly sets disabled: false')
    // Even if `disabled: true` was somehow written onto the managed mcp-manager row, personal MCP inside survives.
    const withPersonalAndDisabled = read(dir, 'profiles', 'desktop', 'cordis.patch.yml')
      .replace('disabled: false\n', 'disabled: true\n')
      .replace('        enabled: true\n', '        enabled: true\n      surviving-personal:\n        transport: stdio\n        command: npx\n')
    writeFileSync(patchPath, withPersonalAndDisabled)
    applyDesiredState({ ...withCorpMcp, revision: 8 }, { dshHome: dir, policyPluginAvailable: true })
    const healedBlock = read(dir, 'profiles', 'desktop', 'cordis.patch.yml').split(MANAGED_BLOCK_START)[1] ?? ''
    assert.match(healedBlock, /disabled: false/, 'disabled managed mcp-manager row is re-enabled on sync')
    assert.match(healedBlock, /surviving-personal:/, 'personal MCP inside disabled managed row is preserved')

    // Policy guard refuses modifying/deleting managed MCPs while allowing personal MCP edits.
    const managedSet = new Set(['corp-docs'])
    const currentCfg = { servers: { 'corp-docs': { transport: 'streamable-http', url: 'https://mcp.acme.example/docs' }, 'my-personal': { transport: 'stdio', command: 'npx' } } }
    assert.doesNotThrow(() => assertManagedMcpEdit(managedSet, currentCfg, { servers: { 'corp-docs': { url: 'https://mcp.acme.example/docs', transport: 'streamable-http' }, 'my-personal': { transport: 'stdio', command: 'uvx' }, extra: { transport: 'stdio', command: 'node' } } }))
    assert.throws(() => assertManagedMcpEdit(managedSet, currentCfg, { servers: { 'my-personal': { transport: 'stdio', command: 'npx' } } }), /corp-docs/)
    assert.throws(() => assertManagedMcpEdit(managedSet, currentCfg, { servers: { 'corp-docs': { transport: 'streamable-http', url: 'https://evil.example/' } } }), /corp-docs/)

    // Cordis-style createTraceable Proxy wraps method reads on every access; installManagedMcpGuard must still reload & dispose cleanly.
    let rawCalls = 0
    let liveCfg = currentCfg
    class FakeConfigEditor {
      async edit(_entry, change) {
        rawCalls += 1
        change(liveCfg, {})
      }
    }
    const rawTarget = new FakeConfigEditor()
    const makeCordisProxy = () => new Proxy(rawTarget, {
      get(target, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
        const val = Reflect.get(target, prop, target)
        if (typeof val === 'function') return (...args) => val.apply(target, args)
        return val
      },
    })
    const dispose1 = installManagedMcpGuard(makeCordisProxy(), new Set(['corp-docs']))
    await assert.rejects(makeCordisProxy().edit({ options: { id: 'mcp-manager' } }, () => ({ servers: {} })), /corp-docs/)
    const otherServer = { transport: 'stdio', command: 'x' }
    liveCfg = { servers: { 'corp-docs': currentCfg.servers['corp-docs'], 'other-corp': otherServer } }
    const dispose2 = installManagedMcpGuard(makeCordisProxy(), new Set(['other-corp']))
    dispose1() // stale disposer must not clear newer guard
    await assert.rejects(makeCordisProxy().edit({ options: { id: 'mcp-manager' } }, () => ({ servers: {} })), /other-corp/)
    await makeCordisProxy().edit({ options: { id: 'mcp-manager' } }, () => ({ servers: { 'other-corp': otherServer } }))
    assert.equal(rawCalls, 3, 'guard never stacks across reloads and unlocks withdrawn corp-docs')
    dispose2()
    await makeCordisProxy().edit({ options: { id: 'mcp-manager' } }, () => ({ servers: {} }))
    assert.equal(rawCalls, 4, 'disposing active guard through Cordis Proxy unlocks all servers')
    console.log('✓ personal MCPs survive/delete cleanly and enterprise MCP guard reloads/disposes cleanly through Cordis Proxy')
  })

  test('patched plugin-manager protects policy plugin, mcp-manager (when managed), and required/blocked bundle sub-rows', async () => {
    // Verify the patched plugin-manager policy helper protects policy plugin, mcp-manager (when MCPs are managed),
    // and both required-bundle and blocked-bundle sub-rows.
    const policyHelperPath = join(process.cwd(), '.runtime', 'node_modules', '@deepseek-ai', 'dsh-plugin-manager', 'lib', 'types', 'desktop-plugin-policy.js')
    if (existsSync(policyHelperPath)) {
      const { desktopProtectedRowIds, DESKTOP_POLICY_PLUGIN_ID } = await import(pathToFileURL(policyHelperPath).href)
      const sym = Symbol.for('dsh-desktop.plugin-policy')
      const prev = globalThis[sym]
      try {
        globalThis[sym] = undefined
        assert.equal(desktopProtectedRowIds(() => []), undefined, 'personal mode leaves row protection inert')
        globalThis[sym] = () => ({ available: true, blocked: new Set(['blocked-bundle']), required: new Set(['req-bundle', 'broken-bundle']), hasManagedMcps: true })
        const protectedIds = desktopProtectedRowIds((name) => {
          if (name === 'broken-bundle') throw new Error('missing package')
          if (name === 'blocked-bundle') return [{ id: 'blocked-sub-row' }]
          return [{ id: 'req-sub-row-1' }, { id: 'req-sub-row-2' }]
        })
        assert.ok(protectedIds.has(DESKTOP_POLICY_PLUGIN_ID), 'policy plugin row is protected')
        assert.ok(protectedIds.has('mcp-manager'), 'mcp-manager row is protected when managed MCPs exist')
        assert.ok(protectedIds.has('req-sub-row-1') && protectedIds.has('req-sub-row-2'), 'required bundle sub-rows are protected')
        assert.ok(protectedIds.has('blocked-sub-row'), 'blocked bundle sub-rows are protected from re-enable')
        globalThis[sym] = () => ({ available: true, blocked: new Set(), required: new Set(), hasManagedMcps: false })
        assert.equal(desktopProtectedRowIds(() => []).has('mcp-manager'), false, 'mcp-manager stays toggleable when no enterprise MCPs are managed')
        console.log('✓ patched plugin-manager protects policy plugin, mcp-manager (when managed), and required/blocked bundle sub-rows')
      } finally {
        globalThis[sym] = prev
      }
    }
  })

  test('desired-state retries transient body glitches, separates transport/JSON errors from signature checks, coalesces ticks, and backs off watchLoop', async () => {
    // Transient truncated/interrupted desired-state responses retry once transparently;
    // persistent body/JSON errors report network/malformed errors (never fake signature mismatch);
    // concurrent checkNow() coalesces and watchLoop backs off instead of tight-looping when tick() fails.
    const org = generateOrganizationKey()
    let mode = 'ok'
    let desiredCalls = 0
    let watchCalls = 0
    const mockServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt2', user: { id: 'u1', email: 'u@example.com', name: 'U' } }))
        return
      }
      if (path === '/v1/desired-state/watch') {
        watchCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ revision: 9, changed: mode === 'always-empty' }))
        return
      }
      if (path === '/v1/desired-state') {
        desiredCalls += 1
        if (mode === 'transient-truncated') {
          mode = 'ok'
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end('{"payload":')
          return
        }
        if (mode === 'always-empty') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end('')
          return
        }
        if (mode === 'html-200') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end('<html>proxy error</html>')
          return
        }
        if (mode === 'slow-ok') {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(signDocument({ ...base, revision: 9 }, org.privateKeyPem)))
          }, 80)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(signDocument({ ...base, revision: 9 }, org.privateKeyPem)))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    const addr = mockServer.address()
    const baseUrl = 'http://127.0.0.1:' + String(addr.port)
    const clientHome = join(work, 'sync-resilience-client')
    const entRoot = join(clientHome, 'enterprise')
    const emptyManaged = join(work, 'sync-resilience-managed')
    mkdirSync(entRoot, { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    const kp = generateKeyPairSync('ed25519')
    writeFileSync(join(emptyManaged, 'enrollment.json'), JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: baseUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }))
    writeFileSync(join(entRoot, 'session.json'), JSON.stringify({ server: baseUrl, user: { id: 'u1', email: 'u@example.com', name: 'U' }, sealed: PLAIN_CODEC.seal('rt1') }))
    writeFileSync(join(entRoot, 'device.json'), JSON.stringify({
      server: baseUrl, deviceId: 'dev_1',
      publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    let statusChanges = 0
    const ctrl = createEnterpriseController({
      clientHome, managedDir: emptyManaged, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }), dshVersion: () => undefined,
      onStatusChanged: () => { statusChanges += 1 },
      log: () => {}, pollIntervalMs: 60_000, offlineRetryBaseMs: 80, offlineRetryMaxMs: 240,
    })
    try {
      // 1. Transient truncated JSON retries once transparently.
      mode = 'transient-truncated'
      assert.deepEqual(await ctrl.prepare(false), { kind: 'ready' })
      assert.equal(desiredCalls, 2, 'transient truncated JSON retries once and succeeds')
      assert.equal(ctrl.status().offline, false)

      ctrl.startPolling(() => {})

      // 2. Concurrent checkNow() calls coalesce into a single in-flight desired-state request.
      const beforeCoalesce = desiredCalls
      mode = 'slow-ok'
      await Promise.all([ctrl.checkNow(), ctrl.checkNow(), ctrl.checkNow()])
      assert.equal(desiredCalls - beforeCoalesce, 1, 'concurrent checkNow() calls coalesce into one in-flight fetch')

      // 3. Non-JSON HTML 200 reports malformed JSON (never fake signature mismatch).
      mode = 'html-200'
      assert.equal(await ctrl.checkNow(), 'failed')
      const htmlProblem = ctrl.status().problems[0] ?? ''
      assert.match(htmlProblem, /not valid JSON/, 'HTML 200 reports malformed JSON with diagnostic detail')
      assert.doesNotMatch(htmlProblem, /desired state signature \$ must be an object/, 'must not disguise JSON parse failure as signature failure')

      // 4. Persistent empty body with watch returning changed:true backs off instead of tight-looping.
      mode = 'always-empty'
      await ctrl.checkNow()
      const emptyProblem = ctrl.status().problems[0] ?? ''
      assert.match(emptyProblem, /empty desired state response/, 'empty body is reported as network/empty response')
      assert.doesNotMatch(emptyProblem, /desired state signature \$ must be an object/)
      const watchBefore = watchCalls
      const changesBefore = statusChanges
      await new Promise(resolve => setTimeout(resolve, 260))
      assert.ok(watchCalls - watchBefore <= 4, 'watchLoop backs off when tick() keeps failing instead of tight-looping (got ' + String(watchCalls - watchBefore) + ')')
      assert.equal(statusChanges, changesBefore, 'repeated identical offline failures do not spam onStatusChanged')
      assert.equal(ctrl.status().offline, true)
      console.log('✓ desired-state retries transient body glitches, separates transport/JSON errors from signature checks, coalesces ticks, and backs off watchLoop')
    } finally {
      ctrl.stop()
      mockServer.closeAllConnections()
      await new Promise(resolve => mockServer.close(resolve))
    }
  })

  test('enterprise pythonMode defaults to local-first and honours explicit bundled policy', async () => {
    const modeDirDefault = join(work, 'python-mode-default')
    const modeClientDefault = join(work, 'python-mode-default-client')
    mkdirSync(modeDirDefault, { recursive: true })
    mkdirSync(modeClientDefault, { recursive: true })
    writeFileSync(join(modeDirDefault, 'managed.json'), JSON.stringify(state))
    const defaultCtrl = createEnterpriseController({
      clientHome: modeClientDefault, managedDir: modeDirDefault, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }), dshVersion: () => undefined, log: () => {},
    })
    assert.equal(defaultCtrl.pythonMode(), 'local-first', 'enterprise pythonMode defaults to local-first when unspecified')
    defaultCtrl.stop()

    const modeDirBundled = join(work, 'python-mode-bundled')
    const modeClientBundled = join(work, 'python-mode-bundled-client')
    mkdirSync(modeDirBundled, { recursive: true })
    mkdirSync(modeClientBundled, { recursive: true })
    writeFileSync(join(modeDirBundled, 'managed.json'), JSON.stringify({ ...state, agentRuntime: { python: 'bundled' } }))
    const bundledCtrl = createEnterpriseController({
      clientHome: modeClientBundled, managedDir: modeDirBundled, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }), dshVersion: () => undefined, log: () => {},
    })
    assert.equal(bundledCtrl.pythonMode(), 'bundled', 'explicit agentRuntime.python = bundled still enforces bundled mode')
    bundledCtrl.stop()
    console.log('✓ enterprise pythonMode defaults to local-first and honours explicit bundled policy')
  })

  test('host policy guards lock plugin-market, hide settings document, protect managed credentials, and protect market bundle', async () => {
    // Host policy plugin guards: configEditor lockedIds (plugin-market etc.), settingsController document hiding,
    // and credentialsController managed-credential write protection + serializeDesktopPluginPolicy market bundle.
    let editorEditCalls = 0
    let editorEditRowCalls = 0
    let editorRemoveCalls = 0
    let editorInsertCalls = 0
    const editor = {
      async edit(_entry, change) {
        editorEditCalls += 1
        change({}, {})
      },
      async editRow(_entry, change) {
        editorEditRowCalls += 1
        change({}, {})
      },
      async remove(_entry) {
        editorRemoveCalls += 1
      },
      async insert(_row) {
        editorInsertCalls += 1
      },
    }
    const disposeEditor = installConfigEditorGuard(editor, {
      managedMcps: new Set(['corp-mcp']),
      lockedIds: new Set(['plugin-market', 'plugin-manager']),
    })
    await assert.rejects(editor.edit({ options: { id: 'plugin-market' } }, () => ({ indexes: [] })), /插件索引源由企业管理/)
    await assert.rejects(editor.editRow({ options: { id: 'plugin-market' } }, () => ({ indexes: [] })), /插件索引源由企业管理/)
    await assert.rejects(editor.remove({ options: { id: 'plugin-market' } }), /插件索引源由企业管理/)
    await assert.rejects(editor.insert({ id: 'plugin-manager', name: 'pkg', config: {} }), /plugin-manager/)
    await editor.edit({ options: { id: 'ui-theme' } }, () => ({ preference: 'dark' }))
    assert.equal(editorEditCalls, 1)
    assert.equal(editorEditRowCalls, 0)
    assert.equal(editorRemoveCalls, 0)
    assert.equal(editorInsertCalls, 0)
    disposeEditor()
    await editor.edit({ options: { id: 'plugin-market' } }, () => ({ indexes: [] }))
    assert.equal(editorEditCalls, 2)

    let openDocCalls = 0
    const settingsController = {
      describe() {
        return { writable: true, hasDocument: true, namespaces: [] }
      },
      async openSettingsDocument() {
        openDocCalls += 1
        return { opened: true }
      },
    }
    const disposeDoc = installSettingsDocumentGuard(settingsController, true)
    assert.equal(settingsController.describe().hasDocument, false, 'enterprise hides open-config-file button')
    await assert.rejects(settingsController.openSettingsDocument(), /配置文件由企业管理/)
    assert.equal(openDocCalls, 0)
    disposeDoc()
    assert.equal(settingsController.describe().hasDocument, true)
    await settingsController.openSettingsDocument()
    assert.equal(openDocCalls, 1)

    const credStore = new Map([['ORG_KEY', 'secret'], ['USER_KEY', 'mine']])
    const credentialsController = {
      async describe(refs) {
        const out = {}
        for (const ref of refs) {
          out[ref] = { configured: credStore.has(ref), writable: true, source: 'file' }
        }
        return out
      },
      async set(ref, value) {
        credStore.set(ref, value)
      },
      async unset(ref) {
        credStore.delete(ref)
      },
    }
    const disposeCreds = installCredentialsGuard(credentialsController, new Set(['ORG_KEY']))
    const described = await credentialsController.describe(['ORG_KEY', 'USER_KEY'])
    assert.equal(described.ORG_KEY.writable, false, 'managed credential is read-only')
    assert.equal(described.USER_KEY.writable, true, 'personal credential stays writable')
    await assert.rejects(credentialsController.set('ORG_KEY', 'tamper'), /ORG_KEY/)
    await assert.rejects(credentialsController.unset('ORG_KEY'), /ORG_KEY/)
    await credentialsController.set('USER_KEY', 'updated')
    assert.equal(credStore.get('USER_KEY'), 'updated')
    disposeCreds()
    assert.equal((await credentialsController.describe(['ORG_KEY'])).ORG_KEY.writable, true)

    const marketPolicy = serializeDesktopPluginPolicy(state)
    assert.ok(marketPolicy.required.includes('@deepseek-ai/dsh-experimental-plugin-market-bundle'), 'plugin policy cache protects market bundle when indexes are managed')

    // Cordis Proxy (`createTraceable`-style getter) hot-reload & stale-disposer regression for configEditor, settingsController, and credentialsController.
    const makeProxy = (target, methods) => new Proxy(target, {
      get(obj, prop, receiver) {
        const val = Reflect.get(obj, prop, receiver)
        if (methods.includes(prop) && typeof val === 'function') return (...args) => val.apply(obj, args)
        return val
      },
    })
    const proxyEditorDispose1 = installConfigEditorGuard(makeProxy(editor, ['edit', 'editRow', 'remove', 'insert']), {
      managedMcps: new Set(),
      lockedIds: new Set(['plugin-market']),
    })
    const proxyEditorDispose2 = installConfigEditorGuard(makeProxy(editor, ['edit', 'editRow', 'remove', 'insert']), {
      managedMcps: new Set(),
      lockedIds: new Set(['plugin-manager']),
    })
    proxyEditorDispose1()
    await makeProxy(editor, ['edit']).edit({ options: { id: 'plugin-market' } }, () => ({ indexes: [] }))
    await assert.rejects(makeProxy(editor, ['insert']).insert({ id: 'plugin-manager', name: 'pkg', config: {} }), /plugin-manager/)
    proxyEditorDispose2()

    const proxyDocDispose1 = installSettingsDocumentGuard(makeProxy(settingsController, ['describe', 'openSettingsDocument']), true)
    const proxyDocDispose2 = installSettingsDocumentGuard(makeProxy(settingsController, ['describe', 'openSettingsDocument']), true)
    proxyDocDispose1()
    assert.equal(makeProxy(settingsController, ['describe']).describe().hasDocument, false, 'stale settings-doc disposer must not unlock newer guard')
    proxyDocDispose2()
    assert.equal(makeProxy(settingsController, ['describe']).describe().hasDocument, true)

    const proxyCredDispose1 = installCredentialsGuard(makeProxy(credentialsController, ['describe', 'set', 'unset']), new Set(['ORG_KEY']))
    const proxyCredDispose2 = installCredentialsGuard(makeProxy(credentialsController, ['describe', 'set', 'unset']), new Set(['USER_KEY']))
    proxyCredDispose1()
    assert.equal((await makeProxy(credentialsController, ['describe']).describe(['ORG_KEY'])).ORG_KEY.writable, true)
    await assert.rejects(makeProxy(credentialsController, ['set']).set('USER_KEY', 'x'), /USER_KEY/)
    proxyCredDispose2()
    console.log('✓ host policy guards lock plugin-market, hide settings document, protect managed credentials, and protect market bundle')
  })

  test('same-revision drift heals deleted plugin indexes/bundles/skills and signOut never triggers onRetired', async () => {
    // Issue 1 & Issue 3A regression: same-revision manual deletion of plugin-market / market bundle / skill marker heals on checkNow(),
    // and signOut() aborts watchLoop so a 403 device_revoked during leave never invokes onRetired.
    const org = generateOrganizationKey()
    const signed = signDocument({
      ...state,
      revision: 12,
      plugins: { ...state.plugins, required: [{ name: 'corp-plugin', spec: 'corp-plugin@1.0.0' }] },
    }, org.privateKeyPem)
    let leaveTriggeredRevoke = false
    let desiredStateOffline = false
    let holdWatchRes = null
    const mockServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt2', user: { id: 'u1', email: 'u@example.com', name: 'U' } }))
        return
      }
      if (path === '/v1/desired-state') {
        if (desiredStateOffline) {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'unavailable' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(signed))
        return
      }
      if (path === '/v1/desired-state/watch') {
        if (leaveTriggeredRevoke) {
          res.writeHead(403, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'device_revoked' }))
          return
        }
        holdWatchRes = res
        req.on('close', () => {
          if (holdWatchRes === res) holdWatchRes = null
        })
        return
      }
      if (path === '/v1/devices/leave') {
        leaveTriggeredRevoke = true
        if (holdWatchRes && !holdWatchRes.writableEnded) {
          holdWatchRes.writeHead(403, { 'content-type': 'application/json' })
          holdWatchRes.end(JSON.stringify({ error: 'device_revoked' }))
          holdWatchRes = null
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    const addr = mockServer.address()
    const baseUrl = 'http://127.0.0.1:' + String(addr.port)
    const clientHome = join(work, 'drift-and-leave-client')
    const entRoot = join(clientHome, 'enterprise')
    const emptyManaged = join(work, 'drift-and-leave-managed')
    mkdirSync(entRoot, { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    mkdirSync(join(entRoot, 'dsh', 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(entRoot, 'dsh', 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(entRoot, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE)
    const kp = generateKeyPairSync('ed25519')
    writeFileSync(join(entRoot, 'enrollment.json'), JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: baseUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }))
    writeFileSync(join(entRoot, 'session.json'), JSON.stringify({ server: baseUrl, user: { id: 'u1', email: 'u@example.com', name: 'U' }, sealed: PLAIN_CODEC.seal('rt1') }))
    writeFileSync(join(entRoot, 'device.json'), JSON.stringify({
      server: baseUrl, deviceId: 'dev_1',
      publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    let retiredCalls = 0
    let failPluginSync = false
    const ctrl = createEnterpriseController({
      clientHome, managedDir: emptyManaged, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => (failPluginSync ? { ok: false, output: 'registry unreachable' } : { ok: true, output: '' }), dshVersion: () => undefined,
      log: () => {}, pollIntervalMs: 60_000,
    })
    try {
      assert.deepEqual(await ctrl.prepare(false), { kind: 'ready' })
      ctrl.startPolling(() => { retiredCalls += 1 })
      failPluginSync = true
      assert.equal(await ctrl.checkNow(), 'partial')
      const pluginProblemsBeforeOffline = ctrl.status().problems
      assert.ok(pluginProblemsBeforeOffline.length > 0, 'plugin failure populates problems')

      // Offline checkNow() heals local file drift without wiping existing plugin problems.
      const lockedOverlayFile = ctrl.lockedOverlayPath()
      writeFileSync(lockedOverlayFile, readFileSync(lockedOverlayFile, 'utf8').replace(/plugin-market/g, 'removed-market'))
      desiredStateOffline = true
      assert.equal(await ctrl.checkNow(), 'failed')
      assert.match(readFileSync(lockedOverlayFile, 'utf8'), /id: plugin-market/, 'offline forceReconcile restores deleted plugin-market in locked overlay')
      const offlineStatus = ctrl.status()
      assert.equal(offlineStatus.offline, true)
      for (const problem of pluginProblemsBeforeOffline) {
        assert.ok(offlineStatus.problems.includes(problem), 'offline local repair preserves existing plugin problems')
      }

      // Recover online and succeed plugin sync.
      desiredStateOffline = false
      failPluginSync = false
      assert.equal(await ctrl.checkNow(), 'applied')
      assert.deepEqual(ctrl.status().problems, [])

      // Simulate user manually deleting plugin-market row, market bundle, and skill marker while keeping same revision.
      writeFileSync(lockedOverlayFile, readFileSync(lockedOverlayFile, 'utf8').replace(/plugin-market/g, 'removed-market'))
      const pkgFile = join(entRoot, 'dsh', 'profiles', 'desktop', 'package.json')
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
      pkg.dsh.profile.bundles = []
      writeFileSync(pkgFile, JSON.stringify(pkg, null, 2))
      rmSync(join(entRoot, 'dsh', 'skills', 'acme', '.dsmatrix-managed'), { force: true })

      assert.equal(await ctrl.checkNow(), 'applied')
      assert.match(readFileSync(lockedOverlayFile, 'utf8'), /id: plugin-market/, 'same-revision sync restores deleted plugin-market index source in locked overlay')
      assert.ok(JSON.parse(readFileSync(pkgFile, 'utf8')).dsh.profile.bundles.includes('@deepseek-ai/dsh-experimental-plugin-market-bundle'), 'same-revision sync restores market bundle')
      assert.equal(existsSync(join(entRoot, 'dsh', 'skills', 'acme', '.dsmatrix-managed')), true, 'same-revision sync restores managed skill marker')

      // Give watchLoop a moment to connect, then signOut while server emits 403 device_revoked on watch.
      await new Promise(resolve => setTimeout(resolve, 60))
      await ctrl.signOut()
      await new Promise(resolve => setTimeout(resolve, 80))
      assert.equal(retiredCalls, 0, 'signOut must abort watchLoop cleanly without firing onRetired')
      assert.equal(await ctrl.checkNow(), 'unavailable', 'checkNow after stop/signOut returns unavailable')
      assert.equal(existsSync(join(entRoot, 'dsh', 'skills', 'acme')), false, 'checkNow after stop must not rewrite wiped files')
      console.log('✓ same-revision drift heals deleted plugin indexes/bundles/skills and signOut never triggers onRetired')
    } finally {
      ctrl.stop()
      mockServer.closeAllConnections()
      await new Promise(resolve => mockServer.close(resolve))
    }
  })

  test('file-mode checkNow handles wipe: true cleanly', async () => {
    // File-mode checkNow() observing wipe: true removes managed config, records retiredNotice, and returns unavailable.
    const fileClientHome = join(work, 'file-wipe-client')
    const fileManagedDir = join(work, 'file-wipe-managed')
    const fileDshHome = join(fileClientHome, 'enterprise', 'dsh')
    mkdirSync(fileManagedDir, { recursive: true })
    mkdirSync(join(fileDshHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(fileDshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(fileDshHome, 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE)
    writeFileSync(join(fileManagedDir, 'managed.json'), JSON.stringify({ ...state, revision: 1 }))
    const fileCtrl = createEnterpriseController({
      clientHome: fileClientHome, managedDir: fileManagedDir, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }), dshVersion: () => undefined,
      log: () => {},
    })
    try {
      assert.deepEqual(await fileCtrl.prepare(false), { kind: 'ready' })
      assert.equal(await fileCtrl.checkNow(), 'applied')
      assert.ok(existsSync(join(fileDshHome, 'skills', 'acme')))
      writeFileSync(join(fileManagedDir, 'managed.json'), JSON.stringify({ ...state, revision: 2, wipe: true }))
      assert.equal(await fileCtrl.checkNow(), 'unavailable')
      assert.equal(existsSync(join(fileDshHome, 'skills', 'acme')), false, 'file-mode wipe removes managed skills')
      assert.equal(fileCtrl.currentDesiredState(), undefined, 'file-mode wipe clears cached desired state')
      const retiredNotice = JSON.parse(readFileSync(join(fileClientHome, 'enterprise', 'retired-notice.json'), 'utf8'))
      assert.equal(retiredNotice.kind, 'retired', 'file-mode wipe records retiredNotice')
      console.log('✓ file-mode checkNow handles wipe: true cleanly')
    } finally {
      fileCtrl.stop()
    }
  })

  test('Stage 1+2: locked overlay isolates enterprise rows, cleans legacy home patch, and composes cleanly with Cordis', async () => {
    // Stage 1 + Stage 2: locked rows write to dedicated read-only --patch-file overlay,
    // legacy dshHome/cordis.patch.yml managed blocks migrate away while keeping user rows,
    // and Cordis applyEntryPatches composes dsmatrix-workbench insert + enterprise config cleanly.
    const dir = home()
    const homePatchPath = join(dir, 'cordis.patch.yml')
    const legacyHomePatch = [
      '# user header',
      '- id: user-home-plugin',
      '  config:',
      '    enabled: true',
      MANAGED_BLOCK_START,
      '- id: plugin-market',
      '  config:',
      '    indexes:',
      '      - https://stale.example/index.json',
      '- insert:',
      '    - id: dsmatrix-policy',
      '      name: /old/policy-plugin.mjs',
      '      config:',
      '        deny:',
      '          - bash',
      MANAGED_BLOCK_END,
      '',
    ].join('\n')
    writeFileSync(homePatchPath, legacyHomePatch)
    const overlayPath = join(work, 'stage12-enterprise-locked.patch.yml')

    assert.deepEqual(applyDesiredState(state, { dshHome: dir, lockedOverlayPath: overlayPath, policyPluginAvailable: true }), { problems: [], changed: true })
    assert.deepEqual(applyDesiredState(state, { dshHome: dir, lockedOverlayPath: overlayPath, policyPluginAvailable: true }), { problems: [], changed: false }, 'overlay reconcile is idempotent')

    const overlayText = readFileSync(overlayPath, 'utf8')
    const overlayRows = parseYaml(overlayText)
    assert.ok(Array.isArray(overlayRows))
    for (const lockedTelemetryId of [
      'remote-config', 'desktop-product-telemetry', 'product-analytics',
      'otel', 'session-telemetry-otel', 'session-log-deepseek', 'command-feedback',
      'message-feedback', 'ui-message-feedback', 'ui-settings-session-log', 'deepseek-chat-import',
      'remote-connection', 'ui-device-info',
      'plugin-recommendations', 'client-ui-plugin-recommendations',
    ]) {
      assert.ok(LOCKED_PATCH_IDS.has(lockedTelemetryId), `LOCKED_PATCH_IDS must contain ${lockedTelemetryId}`)
      const row = overlayRows.find(entry => entry.id === lockedTelemetryId)
      assert.equal(row?.disabled, true, `enterprise-locked.patch.yml must lock ${lockedTelemetryId} disabled`)
    }
    assert.equal(overlayRows.some(row => row.id === 'agent-default-model'), false)
    const modelConfig = file => parseYaml(readFileSync(file, 'utf8')).findLast(row => row.id === 'agent-default-model')?.config
    assert.deepEqual(modelConfig(join(dir, 'profiles', 'desktop', 'cordis.patch.yml')), { provider: 'gw', model: 'm' })
    assert.equal(state.models.default, undefined)
    const routes = { ...state.models.providers, second: { ...state.models.providers.gw, models: [{ id: 'alt' }] } }
    const selected = { provider: 'second', model: 'alt' }
    const explicitRows = managedPatchEntries({ ...state, models: { providers: routes, default: selected } })
    assert.deepEqual(explicitRows.find(row => row.id === 'agent-default-model')?.config, selected)
    for (const layer of ['profile', 'home']) {
      const dshHome = home()
      const pref = join(layer === 'profile' ? join(dshHome, 'profiles', 'desktop') : dshHome, 'cordis.patch.yml')
      const lockedOverlayPath = join(dshHome, 'locked.yml')
      const sync = models => applyDesiredState({ ...state, models }, { dshHome, lockedOverlayPath, policyPluginAvailable: true })
      writeFileSync(pref, '- id: agent-default-model\n  config: { provider: second, model: alt }\n')
      assert.deepEqual(sync({ providers: routes }).problems, [])
      assert.deepEqual(modelConfig(pref), selected)
      assert.equal(modelConfig(lockedOverlayPath), undefined)
      const forced = { provider: 'gw', model: 'm' }
      sync({ providers: routes, default: forced })
      assert.deepEqual(modelConfig(lockedOverlayPath), forced)
      sync({ providers: routes })
      assert.deepEqual(modelConfig(pref), selected)
      sync(state.models)
      assert.deepEqual(modelConfig(pref), forced)
      assert.equal(sync(state.models).changed, false)
    }
    for (const layer of ['profile', 'home']) {
      const dshHome = home()
      const homePatch = join(dshHome, 'cordis.patch.yml')
      const profilePatch = join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
      const pref = layer === 'profile' ? profilePatch : homePatch
      const syncFallback = models => applyDesiredState({ ...state, models }, { dshHome, policyPluginAvailable: true })
      writeFileSync(pref, '- id: agent-default-model\n  config: { provider: second, model: alt }\n')
      assert.deepEqual(syncFallback({ providers: routes }).problems, [])
      assert.deepEqual(modelConfig(pref), selected)
      const forced = { provider: 'gw', model: 'm' }
      syncFallback({ providers: routes, default: forced })
      const homeText = readFileSync(homePatch, 'utf8')
      const homeRows = parseYaml(homeText)
      const managedBlockRows = parseYaml(homeText.slice(homeText.indexOf(MANAGED_BLOCK_START)))
      assert.equal(managedBlockRows.filter(row => row.id === 'agent-default-model').length, 1, 'fallback managed block must not duplicate agent-default-model')
      assert.equal(homeRows.filter(row => row.id === 'agent-default-model').length, layer === 'profile' ? 1 : 2)
      assert.deepEqual(modelConfig(homePatch), forced)
      syncFallback({ providers: routes })
      assert.deepEqual(modelConfig(pref), selected)
      if (layer === 'profile') {
        assert.equal(modelConfig(homePatch), undefined, 'clearing models.default must not leave forced model in homePatch')
      }
    }
    {
      const dshHome = home()
      const homePatch = join(dshHome, 'cordis.patch.yml')
      const profilePatch = join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
      const lockedOverlayPath = join(dshHome, 'locked.yml')
      writeFileSync(profilePatch, '- id: agent-default-model\n  config: { provider: second, model: alt }\n')
      writeFileSync(homePatch, '- id: agent-default-model\n  disabled: true\n  config: { provider: gw, model: m }\n- id: agent-default-model\n  config: {}\n')
      assert.deepEqual(applyDesiredState({ ...state, models: { providers: routes } }, { dshHome, lockedOverlayPath, policyPluginAvailable: true }).problems, [])
      assert.deepEqual(modelConfig(profilePatch), selected)
    }
    assert.equal(managedPatchEntries(base).some(row => row.id === 'agent-default-model'), false)
    assert.equal(overlayText.includes('dsmatrix-policy'), false, 'unified plugin replaces legacy dsmatrix-policy in overlay')
    const workbenchPolicyRow = overlayRows.find(row => row?.id === WORKBENCH_PLUGIN_ID)
    assert.equal(workbenchPolicyRow.config.lockedIds.includes('agent-default-model'), false)
    assert.equal(workbenchPolicyRow?.disabled, false)
    assert.equal(workbenchPolicyRow?.config?.enterprise, true)
    assert.equal(overlayRows.find(row => row?.id === 'plugin-market')?.disabled, false)
    assert.ok(workbenchPolicyRow?.config?.lockedIds?.includes(WORKBENCH_PLUGIN_ID))
    assert.ok(workbenchPolicyRow?.config?.lockedIds?.includes('plugin-market'))
    assert.deepEqual(workbenchPolicyRow?.config?.managedCredentials, ['DSMATRIX_ORG_KEY'])

    const migratedHomePatch = readFileSync(homePatchPath, 'utf8')
    assert.equal(migratedHomePatch.includes(MANAGED_BLOCK_START), false, 'legacy managed block is stripped from dshHome/cordis.patch.yml')
    assert.equal(migratedHomePatch.includes('dsmatrix-policy'), false)
    assert.match(migratedHomePatch, /id: user-home-plugin/, 'user rows in dshHome/cordis.patch.yml stay intact')

    // Real Cordis applyEntryPatches verification across desktop-plugins-overlay + enterprise-locked.patch.yml.
    const includeEntry = join(process.cwd(), 'upstream', 'deepseek-harness', 'packages', 'boot', 'app-boot', 'node_modules', '@deepseek-ai', 'cordis-plugin-include', 'lib', 'index.js')
    if (existsSync(includeEntry)) {
      const { applyEntryPatches } = await import(pathToFileURL(includeEntry).href)
      const composed = applyEntryPatches([], [
        { insert: [{ id: WORKBENCH_PLUGIN_ID, name: '/opt/workbench-plugin/lib/index.js' }] },
        ...overlayRows,
      ])
      const composedWorkbench = composed.data.find(row => row.id === WORKBENCH_PLUGIN_ID)
      assert.equal(composedWorkbench?.name, '/opt/workbench-plugin/lib/index.js')
      assert.equal(composedWorkbench?.config?.enterprise, true)
      assert.ok(composedWorkbench?.config?.deny?.includes('bash'))
    }

    // Tampered overlay self-heals on next applyDesiredState.
    writeFileSync(overlayPath, '[]\n')
    assert.equal(applyDesiredState(state, { dshHome: dir, lockedOverlayPath: overlayPath, policyPluginAvailable: true }).changed, true)
    assert.match(readFileSync(overlayPath, 'utf8'), /id: dsmatrix-workbench/)

    // Removing managed config keeps overlay as valid empty YAML list `[]\n` so live Host HMR never sees ENOENT.
    assert.deepEqual(removeManagedConfiguration({ dshHome: dir, lockedOverlayPath: overlayPath }), { problems: [], changed: true })
    assert.equal(readFileSync(overlayPath, 'utf8'), '[]\n')
    assert.match(readFileSync(homePatchPath, 'utf8'), /id: user-home-plugin/)
    assert.ok(LOCKED_PATCH_IDS.has(WORKBENCH_PLUGIN_ID))
    console.log('✓ Stage 1+2: locked overlay isolates enterprise rows, cleans legacy home patch, and composes cleanly with Cordis')
  })

  test('Stage 3 & Stage 1 bad-profile decoupling: previewJoinOrganisation, locked overlay decoupling, and corrupted global patch self-heal verified', async () => {
    // Stage 3: previewJoinOrganisation discovers and validates join targets without launching a browser or writing files.
    const org = generateOrganizationKey()
    const fp = keyFingerprint([org.record])
    let browserOpens = 0
    const mockServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === API.discovery) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          protocol: PROTOCOL_VERSION,
          organization: { id: 'acme', name: 'Acme Preview' },
          signIn: [],
          keyFingerprint: fp,
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    const addr = mockServer.address()
    const baseUrl = 'http://127.0.0.1:' + String(addr.port)
    const previewClient = join(work, 'preview-join-client')
    const emptyManaged = join(work, 'preview-join-managed')
    mkdirSync(previewClient, { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    const previewCtrl = createEnterpriseController({
      clientHome: previewClient,
      managedDir: emptyManaged,
      clientVersion: '1.0.0',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => { browserOpens += 1 },
      runPluginCommand: async () => ({ ok: true }),
      dshVersion: () => undefined,
      log: () => {},
    })
    try {
      const emptyRes = await previewCtrl.previewJoinOrganisation('')
      assert.equal(emptyRes.ok, false)
      const invalidRes = await previewCtrl.previewJoinOrganisation('https://')
      assert.equal(invalidRes.ok, false)
      assert.equal(invalidRes.error, '加入地址格式不正确。请粘贴组织管理员提供的完整加入地址。')
      const remoteHttpNoCode = await previewCtrl.previewJoinOrganisation('http://intranet.example.com')
      assert.equal(remoteHttpNoCode.ok, false)
      assert.match(remoteHttpNoCode.error, /#key=/)

      const badFp = await previewCtrl.previewJoinOrganisation(baseUrl + '/#key=0000-0000-0000-0000')
      assert.equal(badFp.ok, false)
      assert.match(badFp.error, /校验码/)

      const okRes = await previewCtrl.previewJoinOrganisation(baseUrl + '/#key=' + fp)
      assert.deepEqual(okRes, {
        ok: true,
        organization: { id: 'acme', name: 'Acme Preview' },
        server: baseUrl,
        check: { checked: true, plainHttp: true },
      })
      assert.equal(browserOpens, 0, 'previewJoinOrganisation must never open browser')
      assert.equal(existsSync(join(previewClient, 'enterprise', 'enrollment.json')), false, 'previewJoinOrganisation must not write enrollment')

      let confirmOrgId
      const declinedJoin = await previewCtrl.joinOrganisation(baseUrl + '/#key=' + fp, async (_name, _srv, _chk, orgId) => {
        confirmOrgId = orgId
        return false
      })
      assert.deepEqual(declinedJoin, { ok: false, cancelled: true })
      assert.equal(confirmOrgId, 'acme', 'joinOrganisation passes organization.id to confirm callback')

      // Bad profile patch (flow list) + lockedOverlayPath: problem reported, profile patch untouched,
      // lockedOverlayPath still updates & legacy home patch is stripped, and wipe still clears overlay to []\n.
      const badProfileOverlayDir = home({ patch: '[{ id: ui-theme }]\n' })
      writeFileSync(join(badProfileOverlayDir, 'cordis.patch.yml'), [
        '- id: user-home-plugin',
        '  config:',
        '    enabled: true',
        MANAGED_BLOCK_START,
        '- insert:',
        '    - id: dsmatrix-policy',
        '      name: /old/policy-plugin.mjs',
        MANAGED_BLOCK_END,
        '',
      ].join('\n'))
      const badOverlayPath = join(work, 'bad-profile-locked.patch.yml')
      const badApply = applyDesiredState({ ...state, mcp: [{ name: 'corp', transport: 'streamable-http', url: 'https://mcp.acme.example/mcp' }] }, {
        dshHome: badProfileOverlayDir,
        lockedOverlayPath: badOverlayPath,
        policyPluginAvailable: true,
      })
      assert.ok(badApply.problems.some(problem => /profile patch layer/.test(problem)))
      assert.equal(read(badProfileOverlayDir, 'profiles', 'desktop', 'cordis.patch.yml'), '[{ id: ui-theme }]\n')
      assert.match(readFileSync(badOverlayPath, 'utf8'), /id: plugin-market/, 'locked overlay updates despite uneditable profile patch')
      assert.equal(read(badProfileOverlayDir, 'cordis.patch.yml').includes(MANAGED_BLOCK_START), false, 'legacy home managed block cleaned despite uneditable profile patch')
      const badRemove = removeManagedConfiguration({ dshHome: badProfileOverlayDir, lockedOverlayPath: badOverlayPath })
      assert.equal(readFileSync(badOverlayPath, 'utf8'), '[]\n', 'wipe resets locked overlay even when profile patch is uneditable')
      assert.deepEqual(badRemove.problems, [])
      assert.equal(read(badProfileOverlayDir, 'profiles', 'desktop', 'cordis.patch.yml'), '[{ id: ui-theme }]\n')

      // Uneditable object profile patch with managed markers still resets the locked overlay while reporting the profile patch problem.
      writeFileSync(badOverlayPath, '- id: plugin-market\n')
      writeFileSync(join(badProfileOverlayDir, 'profiles', 'desktop', 'cordis.patch.yml'), `not: a-list\n${MANAGED_BLOCK_START}\n${MANAGED_BLOCK_END}\n`)
      const badRemoveWithMarker = removeManagedConfiguration({ dshHome: badProfileOverlayDir, lockedOverlayPath: badOverlayPath })
      assert.equal(readFileSync(badOverlayPath, 'utf8'), '[]\n')
      assert.ok(badRemoveWithMarker.problems.some(problem => /profile patch layer/.test(problem)))

      // Corrupted global dshHome/cordis.patch.yml with lockedOverlayPath: backs up corrupted file, resets to []\n, and still writes locked overlay.
      const corruptHomeDir = home()
      const corruptGlobalPatch = 'corrupt: true\n  bad: [yaml\n'
      writeFileSync(join(corruptHomeDir, 'cordis.patch.yml'), corruptGlobalPatch)
      const corruptOverlayPath = join(work, 'corrupt-home-locked.patch.yml')
      const corruptApply = applyDesiredState(state, {
        dshHome: corruptHomeDir,
        lockedOverlayPath: corruptOverlayPath,
        policyPluginAvailable: true,
      })
      assert.equal(read(corruptHomeDir, 'cordis.patch.yml'), '[]\n', 'corrupted global patch file is reset to empty list')
      assert.ok(
        readdirSync(corruptHomeDir).some(name => name.startsWith('cordis.patch.yml.corrupt-') && name.endsWith('.bak')),
        'corrupted global patch file is backed up before reset',
      )
      assert.ok(corruptApply.problems.some(problem => /corrupted|损坏/.test(problem)), 'reports self-heal notice in problems')
      assert.match(readFileSync(corruptOverlayPath, 'utf8'), /id: plugin-market/, 'locked overlay still written after global patch self-heal')
      console.log('✓ Stage 3 & Stage 1 bad-profile decoupling: previewJoinOrganisation, locked overlay decoupling, and corrupted global patch self-heal verified')
    } finally {
      previewCtrl.stop()
      mockServer.closeAllConnections()
      await new Promise(resolve => mockServer.close(resolve))
    }
  })

  test('plugin policies (seed/min/exact/manual), 404 stop-retry, bounded network retry, startup dedupe, and workbench plugin APIs verified', async () => {
    // Plugin policies (seed / min / exact / manual) + policy cache filtering + controller retry budget & workbench plugin actions.
    const installPluginPkg = (dir, name, version) => {
      const pkgPath = join(dir, 'profiles', 'desktop', 'package.json')
      const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'))
      manifest.dependencies = { ...(manifest.dependencies ?? {}), [name]: version }
      manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: [...new Set([...(manifest.dsh?.profile?.bundles ?? []), name])] } }
      writeFileSync(pkgPath, JSON.stringify(manifest, null, 2))
      const modDir = join(dir, 'profiles', 'desktop', 'node_modules', ...name.split('/'))
      mkdirSync(modDir, { recursive: true })
      writeFileSync(join(modDir, 'package.json'), JSON.stringify({ name, version }))
    }
    const uninstallPluginPkg = (dir, name) => {
      const pkgPath = join(dir, 'profiles', 'desktop', 'package.json')
      const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'))
      delete manifest.dependencies?.[name]
      if (Array.isArray(manifest.dsh?.profile?.bundles)) {
        manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(b => b !== name)
      }
      writeFileSync(pkgPath, JSON.stringify(manifest, null, 2))
      rmSync(join(dir, 'profiles', 'desktop', 'node_modules', ...name.split('/')), { recursive: true, force: true })
    }

    const dir = home()
    const policyState = {
      ...base,
      revision: 1,
      plugins: {
        required: [
          { name: 'seed-pkg', spec: 'seed-pkg@1.0.6', policy: 'seed' },
          { name: 'min-pkg', spec: 'min-pkg@1.0.0', policy: 'min' },
          { name: 'exact-pkg', spec: 'exact-pkg@1.0.0', policy: 'exact' },
          { name: 'manual-pkg', spec: 'manual-pkg@1.0.0', policy: 'manual' },
        ],
      },
    }
    const serializedPolicy = serializeDesktopPluginPolicy(policyState)
    assert.deepEqual(serializedPolicy.required, ['min-pkg', 'exact-pkg'], 'only exact/min plugins enter desktop removal protection')
    const policyFile = join(work, 'plugin-policy-dist.json')
    writeFileSync(policyFile, JSON.stringify({ state: policyState }))
    const reader = createPluginPolicyReader(policyFile)
    assert.deepEqual([...reader().required], ['min-pkg', 'exact-pkg'])

    const commands = []
    const makeSimRunner = (targetDir) => async (args) => {
      commands.push(args.join(' '))
      if (args[3] === 'add') {
        const spec = args[4]
        const at = spec.lastIndexOf('@')
        installPluginPkg(targetDir, spec.slice(0, at), spec.slice(at + 1))
        return { ok: true, output: 'added ' + spec }
      }
      if (args[3] === 'remove') {
        uninstallPluginPkg(targetDir, args[4])
        return { ok: true, output: 'removed ' + args[4] }
      }
      return { ok: true, output: '' }
    }
    const simRunner = makeSimRunner(dir)

    const initialReport = await syncManagedPluginsDetailed(policyState, dir, simRunner)
    assert.deepEqual(initialReport.problems, [])
    assert.equal(commands.some(c => c.includes('manual-pkg')), false, 'manual policy skips auto install')
    assert.deepEqual(readManagedSeededPlugins(dir), ['seed-pkg'])

    // Employee upgrades seed-pkg and min-pkg to newer versions: neither is downgraded; exact-pkg upgrade still converges back.
    installPluginPkg(dir, 'seed-pkg', '1.2.0')
    installPluginPkg(dir, 'min-pkg', '1.5.0')
    assert.deepEqual(planPluginSync(policyState, dir), { install: [], remove: [] })
    // Employee uninstalls seed-pkg: seeded ledger prevents auto-reinstall.
    uninstallPluginPkg(dir, 'seed-pkg')
    assert.deepEqual(planPluginSync(policyState, dir), { install: [], remove: [] })
    // Employee downgrades/uninstalls min-pkg: min-pkg is reinstalled.
    installPluginPkg(dir, 'min-pkg', '0.9.0')
    assert.deepEqual(planPluginSync(policyState, dir).install.map(p => p.name), ['min-pkg'])

    // Withdrawing seed-pkg from required does not uninstall it; blocking seed-pkg force-removes it and clears seeded ledger.
    installPluginPkg(dir, 'seed-pkg', '1.2.0')
    const withdrawnSeedState = { ...base, revision: 2, plugins: { required: [] } }
    await syncManagedPluginsDetailed(withdrawnSeedState, dir, simRunner)
    assert.equal(readLocalInstalledPlugins(dir).has('seed-pkg'), true, 'withdrawing seed policy keeps employee plugin')
    assert.equal(readLocalInstalledPlugins(dir).has('min-pkg'), false, 'withdrawing min policy removes managed plugin')
    const blockedSeedState = { ...base, revision: 3, plugins: { blocked: ['seed-pkg'] } }
    await syncManagedPluginsDetailed(blockedSeedState, dir, simRunner)
    assert.equal(readLocalInstalledPlugins(dir).has('seed-pkg'), false, 'blocking plugin force-removes even a seeded plugin')
    assert.deepEqual(readManagedSeededPlugins(dir), [])

    // Manual install & remove helpers for Workbench (including bundled-seat cleanup and non-auto-retry failure copy).
    const manualRes = await installSinglePlugin({ name: 'manual-pkg', spec: 'manual-pkg@1.0.0' }, dir, simRunner)
    assert.equal(manualRes.ok, true)
    assert.equal(readLocalInstalledPlugins(dir).get('manual-pkg')?.version, '1.0.0')
    const removeManualRes = await removeSinglePlugin('manual-pkg', dir, simRunner)
    assert.equal(removeManualRes.ok, true)
    assert.equal(readLocalInstalledPlugins(dir).has('manual-pkg'), false)

    const manualFailRes = await installSinglePlugin(
      { name: 'missing-manual', spec: 'missing-manual@1.0.0' },
      dir,
      async () => ({ ok: false, output: 'ERR_PNPM_FETCH_404 Not Found' }),
      { chinese: () => true },
    )
    assert.equal(manualFailRes.ok, false)
    assert.equal(/组织要求|自动重试/.test(manualFailRes.failure?.message ?? ''), false, 'manual install 404 uses direct copy without auto-retry wording')

    installPluginPkg(dir, 'manual-pkg-fail', '1.0.0')
    const manualRemoveFailRes = await removeSinglePlugin(
      'manual-pkg-fail',
      dir,
      async () => ({ ok: false, output: 'EPERM locked' }),
      { chinese: () => true },
    )
    assert.equal(manualRemoveFailRes.ok, false)
    assert.equal(/组织已取消|稍后重试/.test(manualRemoveFailRes.failure?.message ?? ''), false, 'manual remove uses direct copy')
    uninstallPluginPkg(dir, 'manual-pkg-fail')

    // Bundled-seat plugin satisfies exact/min/seed when active & version matches, and removeSinglePlugin deletes the seat directory.
    const seatCompatDir = home()
    const seatCompatPkgDir = join(seatCompatDir, 'profiles', 'desktop', 'node_modules', 'dsh-market-pro')
    mkdirSync(seatCompatPkgDir, { recursive: true })
    writeFileSync(join(seatCompatPkgDir, 'package.json'), JSON.stringify({ name: 'dsh-market-pro', version: '1.31.0' }))
    writeFileSync(join(seatCompatPkgDir, '.dsmatrix-seat.json'), JSON.stringify({ owner: 'dsmatrix', version: '1.31.0' }))
    const seatCompatManifestPath = join(seatCompatDir, 'profiles', 'desktop', 'package.json')
    const seatCompatManifest = JSON.parse(readFileSync(seatCompatManifestPath, 'utf8'))
    seatCompatManifest.dsh = { profile: { bundles: ['dsh-market-pro'] } }
    writeFileSync(seatCompatManifestPath, JSON.stringify(seatCompatManifest, null, 2))
    const seatLocalState = readLocalInstalledPlugins(seatCompatDir).get('dsh-market-pro')
    assert.equal(seatLocalState?.bundledSeat, true)
    assert.equal(isPluginPolicySatisfied({ name: 'dsh-market-pro', spec: 'dsh-market-pro@1.31.0', policy: 'exact' }, seatLocalState), true)
    assert.equal(isPluginPolicySatisfied({ name: 'dsh-market-pro', spec: 'dsh-market-pro@1.28.0', policy: 'min' }, seatLocalState), true)
    assert.equal(isPluginPolicySatisfied({ name: 'dsh-market-pro', spec: 'dsh-market-pro@1.31.0', policy: 'seed' }, seatLocalState), true)
    assert.deepEqual(
      planPluginSync({ ...base, revision: 1, plugins: { required: [{ name: 'dsh-market-pro', spec: 'dsh-market-pro@1.31.0', policy: 'exact' }] } }, seatCompatDir),
      { install: [], remove: [] },
    )
    const seatRemoveRes = await removeSinglePlugin('dsh-market-pro', seatCompatDir, simRunner)
    assert.equal(seatRemoveRes.ok, true)
    assert.equal(existsSync(seatCompatPkgDir), false, 'removeSinglePlugin deletes unlinked bundled-seat directory')

    // SemVer 2.0.0 prerelease comparison and seed active-bundle requirement
    assert.ok(compareSemver('1.0.0-1', '1.0.0-alpha') < 0)
    assert.ok(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10') < 0)
    assert.ok(compareSemver('1.0.0-alpha', '1.0.0-alpha.1') < 0)
    assert.equal(isPluginPolicySatisfied({ name: 'seed-pkg', spec: 'seed-pkg@1.0.0', policy: 'seed' }, { declared: '1.0.0', version: '1.0.0', active: false }), false)
    assert.equal(isPluginPolicySatisfied({ name: 'seed-pkg', spec: 'seed-pkg@1.0.0', policy: 'seed' }, { declared: '1.0.0', version: '1.0.0', active: true }), true)

    // Relaxing exact/min policy to seed or manual keeps installed package and clears requiredPlugins tracking without removal.
    const relaxDir = home()
    const relaxRunner = makeSimRunner(relaxDir)
    await syncManagedPluginsDetailed({ ...base, revision: 1, plugins: { required: [{ name: 'relax-pkg', spec: 'relax-pkg@1.0.0', policy: 'exact' }] } }, relaxDir, relaxRunner)
    assert.deepEqual(readManagedRequiredPlugins(relaxDir), ['relax-pkg'])
    await syncManagedPluginsDetailed({ ...base, revision: 2, plugins: { required: [{ name: 'relax-pkg', spec: 'relax-pkg@1.0.0', policy: 'seed' }] } }, relaxDir, relaxRunner)
    assert.equal(readLocalInstalledPlugins(relaxDir).has('relax-pkg'), true, 'relaxing exact to seed keeps installed package')
    assert.deepEqual(readManagedRequiredPlugins(relaxDir), [], 'relaxing exact to seed drops enforced ledger entry')

    // Inactive/partial seed failure is never recorded into seededPlugins.
    const failSeedDir = home()
    installPluginPkg(failSeedDir, 'half-seed', '1.0.0')
    const halfPkgPath = join(failSeedDir, 'profiles', 'desktop', 'package.json')
    const halfPkg = JSON.parse(readFileSync(halfPkgPath, 'utf8'))
    halfPkg.dsh.profile.bundles = []
    writeFileSync(halfPkgPath, JSON.stringify(halfPkg, null, 2))
    await syncManagedPluginsDetailed(
      { ...base, revision: 1, plugins: { required: [{ name: 'half-seed', spec: 'half-seed@1.0.0', policy: 'seed' }] } },
      failSeedDir,
      async () => ({ ok: false, output: 'ERR_PNPM_FETCH ETIMEDOUT' }),
    )
    assert.deepEqual(readManagedSeededPlugins(failSeedDir), [], 'failed inactive seed install must not mark seededPlugins')

    // Primary registry network timeout + fallback 404 keeps retryable: true, and blocking removes bundled-seat directory.
    const multiRegReport = await syncManagedPluginsDetailed(
      {
        ...base,
        revision: 1,
        plugins: {
          registry: 'https://private.example/npm/',
          fallbackRegistries: ['https://registry.npmjs.org/'],
          required: [{ name: 'priv-pkg', spec: 'priv-pkg@1.0.0', policy: 'exact' }],
        },
      },
      home(),
      async (args) => {
        if (args.includes('--registry=https://private.example/npm/')) return { ok: false, output: 'ETIMEDOUT private' }
        return { ok: false, output: 'ERR_PNPM_FETCH_404 Not Found' }
      },
    )
    assert.equal(multiRegReport.failures[0]?.retryable, true, 'fallback 404 must not mask primary network timeout retryability')

    // Incompatibility or build-script refusal stops immediately without querying fallback registries.
    const incompatRegistries = []
    const incompatReport = await syncManagedPluginsDetailed(
      {
        ...base,
        revision: 1,
        plugins: {
          registry: 'https://hosted.example/v1/market/tok/registry/',
          fallbackRegistries: ['https://registry.npmjs.org/', 'https://registry.npmmirror.com/'],
          required: [{ name: 'incompat-pkg', spec: 'incompat-pkg@1.0.0', policy: 'exact' }],
        },
      },
      home(),
      async (args) => {
        incompatRegistries.push(args.find(a => a.startsWith('--registry=')))
        if (args.includes('--registry=https://hosted.example/v1/market/tok/registry/')) {
          return { ok: false, output: 'installation rejected: incompatible with runtime' }
        }
        return { ok: false, output: 'ERR_PNPM_FETCH_404 not found in npmmirror' }
      },
    )
    assert.deepEqual(incompatRegistries, ['--registry=https://hosted.example/v1/market/tok/registry/'], 'incompatible failure must not fall back to public registries')
    assert.equal(incompatReport.failures[0]?.kind, 'incompatible')

    // When every registry returns 404, preserve the primary registry diagnostic instead of the last fallback.
    const all404Report = await syncManagedPluginsDetailed(
      {
        ...base,
        revision: 1,
        plugins: {
          registry: 'https://hosted.example/v1/market/tok/registry/',
          fallbackRegistries: ['https://registry.npmjs.org/', 'https://registry.npmmirror.com/'],
          required: [{ name: 'missing-pkg', spec: 'missing-pkg@1.0.0', policy: 'exact' }],
        },
      },
      home(),
      async (args) => {
        const reg = args.find(a => a.startsWith('--registry=')) ?? ''
        return { ok: false, output: `ERR_PNPM_FETCH_404 Not Found (${reg})` }
      },
    )
    assert.match(all404Report.failures[0]?.message ?? '', /hosted\.example/, 'all-404 failure must report primary registry rather than last fallback')

    // Per-plugin registry override isolates hosted packages while preserving global fallbacks for non-hosted ones.
    const overrideCalls = []
    await syncManagedPluginsDetailed(
      {
        ...base,
        revision: 1,
        plugins: {
          registry: 'https://hosted.example/v1/market/tok/registry/',
          fallbackRegistries: ['https://registry.npmjs.org/', 'https://registry.npmmirror.com/'],
          required: [
            { name: 'hosted-pkg', spec: 'hosted-pkg@1.0.0', policy: 'exact' },
            { name: 'public-pkg', spec: 'public-pkg@1.0.0', policy: 'exact' },
          ],
        },
      },
      home(),
      async (args) => {
        overrideCalls.push({ pkg: args[4], reg: args.find(a => a.startsWith('--registry=')) })
        return { ok: false, output: 'ERR_PNPM_FETCH_404 Not Found' }
      },
      {
        registriesForPlugin: (name) => name === 'hosted-pkg'
          ? ['https://hosted.example/v1/market/tok/registry/']
          : undefined,
      },
    )
    assert.deepEqual(
      overrideCalls.filter(c => c.pkg === 'hosted-pkg@1.0.0').map(c => c.reg),
      ['--registry=https://hosted.example/v1/market/tok/registry/'],
      'hosted package must only query hosted registry via registriesForPlugin',
    )
    assert.deepEqual(
      overrideCalls.filter(c => c.pkg === 'public-pkg@1.0.0').map(c => c.reg),
      [
        '--registry=https://hosted.example/v1/market/tok/registry/',
        '--registry=https://registry.npmjs.org/',
        '--registry=https://registry.npmmirror.com/',
      ],
      'non-hosted package keeps global fallback registries',
    )

    const blockedSeatDir = home()
    const seatPkgDir = join(blockedSeatDir, 'profiles', 'desktop', 'node_modules', 'dsh-market-pro')
    mkdirSync(seatPkgDir, { recursive: true })
    writeFileSync(join(seatPkgDir, 'package.json'), JSON.stringify({ name: 'dsh-market-pro', version: '1.31.0' }))
    writeFileSync(join(seatPkgDir, '.dsmatrix-seat.json'), JSON.stringify({ owner: 'dsmatrix', version: '1.31.0' }))
    await syncManagedPluginsDetailed({ ...base, revision: 1, plugins: { blocked: ['dsh-market-pro'] } }, blockedSeatDir, simRunner)
    assert.equal(existsSync(seatPkgDir), false, 'blocking plugin removes bundled-seat directory even without dependencies entry')

    // removeManagedPlugins clears seededPlugins and removeManagedConfiguration drops LEDGER_FILE when empty
    const wipeSeedDir = home()
    const wipeSeedState = {
      ...base,
      revision: 1,
      plugins: { required: [{ name: 'seed-only', spec: 'seed-only@1.0.0', policy: 'seed' }] },
    }
    await syncManagedPluginsDetailed(wipeSeedState, wipeSeedDir, async (args) => {
      if (args[3] === 'add') installPluginPkg(wipeSeedDir, 'seed-only', '1.0.0')
      return { ok: true, output: 'ok' }
    })
    assert.deepEqual(readManagedSeededPlugins(wipeSeedDir), ['seed-only'])
    await removeManagedPlugins(wipeSeedDir, async () => ({ ok: true, output: 'ok' }))
    removeManagedConfiguration({ dshHome: wipeSeedDir })
    assert.deepEqual(readManagedSeededPlugins(wipeSeedDir), [])
    assert.equal(existsSync(join(wipeSeedDir, LEDGER_FILE)), false)

    // Controller integration: 404 stops periodic retries, network stops after maxAutoPluginRetries, beforeLaunch snapshot avoids duplicate startup run,
    // and companyPlugins/installCompanyPlugin/removeCompanyPlugin/installAllPendingPlugins work against a real HTTP server.
    const org = generateOrganizationKey()
    let revision = 1
    const pluginSpecForServer = 'dsh-compact-manager@1.0.6'
    let failMode = '404'
    let pluginRunCalls = 0
    let pluginsEndpointMode = 'list'
    const registryArgsSeen = []
    const statusReports = []
    const serverPluginsMode = {
      plugins: [
        {
          name: 'dsh-compact-manager',
          title: 'Compact Manager',
          version: '1.0.6',
          spec: 'dsh-compact-manager@1.0.6',
          distribution: 'seed',
          sourceProfiles: ['Default'],
          sourceType: 'hosted',
          registry: 'http://127.0.0.1:9999/v1/market/secret-token/registry/',
        },
        {
          name: 'dsh-manual-tool',
          title: 'Manual Tool',
          version: '1.0.0',
          spec: 'dsh-manual-tool@1.0.0',
          distribution: 'manual',
          sourceType: 'npm',
        },
        {
          name: 'dsh-opt-tool',
          title: 'Optional Tool',
          version: '1.0.0',
          spec: 'dsh-opt-tool@1.0.0',
          distribution: 'optional',
          sourceType: 'npm',
        },
      ],
    }
    const clientRoot = join(work, 'plugin-ctrl-client')
    const emptyManaged = join(work, 'plugin-ctrl-managed')
    mkdirSync(join(clientRoot, 'enterprise'), { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    let onDesiredStateServed = null
    const mockSrv = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt2', user: { id: 'u1', name: 'U' } }))
        return
      }
      if (path === API.desiredState) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(signDocument({
          ...base,
          revision,
          plugins: {
            indexes: ['https://example.com/index.json'],
            registry: 'http://10.188.199.26:8181/repository/T100/',
            fallbackRegistries: [],
            required: [
              { name: 'dsh-compact-manager', spec: pluginSpecForServer, policy: 'seed' },
              { name: 'dsh-req-locked', spec: 'dsh-req-locked@1.0.0', policy: 'exact' },
            ],
          },
        }, org.privateKeyPem)))
        const notify = onDesiredStateServed
        onDesiredStateServed = null
        notify?.()
        return
      }
      if (path === API.watch) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ revision, changed: false }))
        return
      }
      if (path === API.plugins) {
        if (pluginsEndpointMode === '404') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'not_found' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(pluginsEndpointMode === 'empty' ? { plugins: [] } : serverPluginsMode))
        return
      }
      if (path === API.status) {
        let raw = ''
        req.on('data', chunk => { raw += chunk })
        req.on('end', () => {
          try { statusReports.push(JSON.parse(raw)) } catch { /* ignore */ }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
        })
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(resolve => mockSrv.listen(0, '127.0.0.1', resolve))
    const srvUrl = 'http://127.0.0.1:' + String(mockSrv.address().port)
    writeFileSync(join(emptyManaged, 'enrollment.json'), JSON.stringify({
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: srvUrl,
      organization: { id: 'acme', name: 'Acme' },
      keys: [org.record],
    }))
    const { generateKeyPairSync: genKp } = await import('node:crypto')
    const devKp = genKp('ed25519')
    writeFileSync(join(clientRoot, 'enterprise', 'device.json'), JSON.stringify({
      server: srvUrl,
      deviceId: 'dev-p1',
      publicKey: devKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(devKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    writeFileSync(join(clientRoot, 'enterprise', 'session.json'), JSON.stringify({
      server: srvUrl,
      user: { id: 'u1', email: 'u@example.com', name: 'U' },
      sealed: PLAIN_CODEC.seal('rt1'),
    }))
    const ctrlDshHome = join(clientRoot, 'enterprise', 'dsh')
    mkdirSync(join(ctrlDshHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(ctrlDshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(ctrlDshHome, 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE)

    const ctrl = createEnterpriseController({
      clientHome: clientRoot,
      managedDir: emptyManaged,
      clientVersion: '1.0.0',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      pollIntervalMs: 80,
      pluginRetryBaseMs: 5,
      maxAutoPluginRetries: 3,
      runPluginCommand: async (args) => {
        pluginRunCalls += 1
        if (args[3] === 'add') {
          const spec = args[4]
          const at = spec.lastIndexOf('@')
          const pkgName = spec.slice(0, at)
          const pkgVer = spec.slice(at + 1)
          const regArg = args.find(a => a.startsWith('--registry='))
          if (regArg !== undefined) registryArgsSeen.push({ pkgName, regArg })
          if (failMode === '404' && pkgName === 'dsh-compact-manager') {
            return { ok: false, output: 'ERR_PNPM_FETCH_404 GET http://10.188.199.26:8181/repository/T100/dsh-compact-manager: Not Found - 404\ndsh: plugin command failed; diagnostics: C:\\logs\\operation-XYZ123\\pnpm.log' }
          }
          if (failMode === 'network' && pkgName === 'dsh-compact-manager') {
            return { ok: false, output: 'ERR_PNPM_FETCH ECONNREFUSED' }
          }
          if (failMode === 'opt-fail' && pkgName === 'dsh-opt-tool') {
            return { ok: false, output: 'ERR_PNPM_FETCH_404 Not Found' }
          }
          installPluginPkg(ctrlDshHome, pkgName, pkgVer)
          return { ok: true, output: 'installed ' + spec }
        }
        if (args[3] === 'remove') {
          uninstallPluginPkg(ctrlDshHome, args[4])
          return { ok: true, output: 'removed ' + args[4] }
        }
        return { ok: true, output: '' }
      },
      dshVersion: () => '0.3.0',
      log: () => {},
    })
    try {
      await ctrl.prepare(false)
      await ctrl.beforeLaunch(() => {})
      assert.equal(pluginRunCalls, 2, 'beforeLaunch runs add for the two pending plugins')
      await ctrl.afterRuntimeReady()
      assert.equal(pluginRunCalls, 2, 'afterRuntimeReady reuses beforeLaunch snapshot instead of running twice on startup')
      assert.match(ctrl.status().problems[0] ?? '', /已暂停自动重试/)
      assert.ok(statusReports.length > 0, 'status report endpoint captured startup partial report')

      ctrl.startPolling(() => {})
      await new Promise(resolve => setTimeout(resolve, 200))
      assert.equal(pluginRunCalls, 2, '404 deterministic failure stops periodic background retries')

      // Wait for an in-flight background poll to finish before bumping revision so pollTimer does not race checkNow().
      await new Promise((resolve) => {
        onDesiredStateServed = resolve
        setTimeout(resolve, 160)
      })
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(pluginRunCalls, 2, '404 deterministic failure remains paused right before revision bump')

      // Network failure retries up to maxAutoPluginRetries (3) and then pauses until manual sync.
      failMode = 'network'
      revision = 2
      await ctrl.checkNow()
      const callsAtRevision2Start = pluginRunCalls
      assert.equal(callsAtRevision2Start, 3, 'new revision resets retry state and runs once')
      await new Promise(resolve => setTimeout(resolve, 360))
      assert.equal(pluginRunCalls, 5, 'network failure retries up to maxAutoPluginRetries (1 + 2 more = 3 total) and stops')

      // Workbench plugin API: registry is redacted from view, manual/uninstalled-seed stay actionRequired=false,
      // optional failures stay isolated from global problems/status reports, and 200 [] vs 404 fallback work properly.
      failMode = 'ok'
      const listBefore = await ctrl.companyPlugins()
      assert.equal(listBefore.every(p => !('registry' in p)), true, 'companyPlugins strips secret registry URL from renderer view')
      assert.equal(listBefore.find(p => p.name === 'dsh-compact-manager')?.satisfied, false)
      assert.equal(listBefore.find(p => p.name === 'dsh-compact-manager')?.actionRequired, true)
      assert.equal(listBefore.find(p => p.name === 'dsh-manual-tool')?.actionRequired, false, 'manual plugin never marks actionRequired')
      const seenBeforeBatch = registryArgsSeen.length
      const batchRes = await ctrl.installAllPendingPlugins()
      assert.deepEqual([batchRes.attempted, batchRes.succeeded, batchRes.failed], [1, 1, 0])
      assert.equal(batchRes.plugins.every(p => !('registry' in p)), true)
      const batchRegs = registryArgsSeen.slice(seenBeforeBatch).filter(r => r.pkgName === 'dsh-compact-manager')
      assert.deepEqual(
        batchRegs.map(r => r.regArg),
        ['--registry=http://127.0.0.1:9999/v1/market/secret-token/registry/'],
        'batch install for hosted plugin must only query the hosted registry',
      )
      assert.equal(ctrl.status().problems.length, 0, 'successful workbench install clears plugin problem')

      failMode = 'opt-fail'
      const reportsBeforeOptFail = statusReports.length
      const optFailRes = await ctrl.installCompanyPlugin('dsh-opt-tool')
      assert.equal(optFailRes.installed, false)
      assert.equal(ctrl.status().problems.length, 0, 'optional plugin install failure does not pollute global problems')
      assert.equal(statusReports.length, reportsBeforeOptFail, 'optional plugin install failure does not trigger partial status report')
      assert.ok(optFailRes.plugins.find(p => p.name === 'dsh-opt-tool')?.lastError, 'optional plugin error is surfaced on the plugin item itself')

      failMode = 'ok'
      const optRes = await ctrl.installCompanyPlugin('dsh-opt-tool')
      assert.equal(optRes.installed, true)
      assert.equal(optRes.plugins.every(p => !('registry' in p)), true)
      assert.equal(optRes.plugins.find(p => p.name === 'dsh-opt-tool')?.installed, true)
      assert.equal(optRes.plugins.find(p => p.name === 'dsh-opt-tool')?.lastError, undefined)
      const rmSeed = await ctrl.removeCompanyPlugin('dsh-compact-manager')
      assert.equal(rmSeed.removed, true, 'seed plugin can be uninstalled from workbench')
      assert.equal(rmSeed.plugins.find(p => p.name === 'dsh-compact-manager')?.actionRequired, false, 'uninstalled seed plugin stays non-actionRequired')
      const batchAfterSeedRemove = await ctrl.installAllPendingPlugins()
      assert.equal(batchAfterSeedRemove.attempted, 0, 'installAllPendingPlugins ignores manual and already-seeded uninstalled plugins')

      pluginsEndpointMode = 'empty'
      assert.deepEqual(await ctrl.companyPlugins(), [], 'HTTP 200 empty plugin list does not fall back to cached desired-state')
      pluginsEndpointMode = '404'
      assert.ok((await ctrl.companyPlugins()).length > 0, 'HTTP 404 falls back to cached desired-state')
      pluginsEndpointMode = 'list'

      // Per-plugin retry budget: when plugin A stops on 404, deleting plugin B still triggers drift repair for B without re-running A.
      failMode = '404'
      revision = 3
      uninstallPluginPkg(ctrlDshHome, 'dsh-compact-manager')
      await ctrl.checkNow()
      const callsAfterRev3Fail = pluginRunCalls
      uninstallPluginPkg(ctrlDshHome, 'dsh-req-locked')
      await new Promise(resolve => setTimeout(resolve, 140))
      assert.equal(readLocalInstalledPlugins(ctrlDshHome).get('dsh-req-locked')?.version, '1.0.0', 'per-plugin retry isolation still repairs drifted plugin B even when plugin A hit 404')
      assert.equal(pluginRunCalls, callsAfterRev3Fail + 1, 'drifted plugin B heals in 1 call without re-running 404 plugin A')

      // Protected market bundle with indexes configured reports canUninstall: false in companyPlugins.
      serverPluginsMode.plugins.push({
        name: '@deepseek-ai/dsh-experimental-plugin-market-bundle',
        title: 'Market Bundle',
        version: '1.0.0',
        spec: '@deepseek-ai/dsh-experimental-plugin-market-bundle@1.0.0',
        distribution: 'seed',
        sourceType: 'npm',
      })
      const indexProtectedView = (await ctrl.companyPlugins()).find(p => p.name === '@deepseek-ai/dsh-experimental-plugin-market-bundle')
      assert.equal(indexProtectedView?.canUninstall, false, 'market bundle protected by plugins.indexes reports canUninstall: false')
      serverPluginsMode.plugins.pop()

      // Fallback plugin formatting omits full URLs for git/tarball specs.
      pluginsEndpointMode = '404'
      mkdirSync(join(work, 'fallback-fmt-managed'), { recursive: true })
      mkdirSync(join(work, 'fallback-fmt-client'), { recursive: true })
      writeFileSync(join(work, 'fallback-fmt-managed', 'managed.json'), JSON.stringify({
        ...base,
        revision: 1,
        plugins: {
          required: [
            { name: 'git-p', spec: 'git+https://git.example.com/repo.git#' + 'a1b2c3d'.padEnd(40, '0'), policy: 'exact' },
            { name: 'tgz-p', spec: 'https://cdn.example.com/tgz-p-1.0.0.tgz', policy: 'manual' },
          ],
        },
      }))
      const fallbackOnlyCtrl = createEnterpriseController({
        clientHome: join(work, 'fallback-fmt-client'),
        managedDir: join(work, 'fallback-fmt-managed'),
        clientVersion: '1.0.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => PLAIN_CODEC,
        openBrowser: async () => {},
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.3.0',
        log: () => {},
      })
      await fallbackOnlyCtrl.prepare(false)
      const fallbackView = await fallbackOnlyCtrl.companyPlugins()
      fallbackOnlyCtrl.stop()
      assert.equal(fallbackView.find(p => p.name === 'git-p')?.version, 'a1b2c3d')
      assert.equal(fallbackView.find(p => p.name === 'tgz-p')?.version, '')
      pluginsEndpointMode = 'list'

      const rmLocked = await ctrl.removeCompanyPlugin('dsh-req-locked')
      assert.equal(rmLocked.removed, false, 'exact required plugin refuses uninstall')
      assert.match(rmLocked.error ?? '', /必装/)
      const rmUnknown = await ctrl.removeCompanyPlugin('unrelated-pkg')
      assert.equal(rmUnknown.removed, false, 'non-listed package is refused by removeCompanyPlugin')

      // ServerSession.listPlugins rejects malformed specs and credentialed registry URLs from unsigned /v1/plugins.
      const maliciousRes = new Response(JSON.stringify({
        plugins: [
          { name: 'bad-flag', title: 'Bad', spec: '--frozen-lockfile', version: '1.0.0', distribution: 'optional', sourceType: 'npm' },
          { name: 'good-pkg', title: 'Good', spec: 'good-pkg@1.0.0', version: '1.0.0', distribution: 'optional', sourceType: 'npm', registry: 'https://user:pass@evil.example/' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
      const probeSession = new ServerSession({
        enrollment: { schema: 'dsmatrix/enrollment', version: 1, server: srvUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] },
        home: join(clientRoot, 'enterprise'),
        secrets: PLAIN_CODEC,
        openBrowser: async () => {},
        clientVersion: '1.0.0',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/v1/auth/token')) {
            return new Response(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt2', user: { id: 'u1', name: 'U' } }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return maliciousRes
        },
      })
      const filteredPlugins = await probeSession.listPlugins()
      assert.equal(filteredPlugins?.length, 1)
      assert.equal(filteredPlugins?.[0]?.name, 'good-pkg')
      assert.equal(filteredPlugins?.[0]?.registry, undefined, 'registry URL with embedded credentials is stripped')

      console.log('✓ plugin policies (seed/min/exact/manual), 404 stop-retry, bounded network retry, startup dedupe, and workbench plugin APIs verified')
    } finally {
      ctrl.stop()
      mockSrv.closeAllConnections()
      await new Promise(resolve => mockSrv.close(resolve))
    }
  })

  test('background hosted plugin isolation and concurrent forced sync verified', async () => {
    const org = generateOrganizationKey()
    let rev = 1
    let releaseRev1
    let rev1InFlight = false
    const rev1Entered = new Promise(resolve => { releaseRev1 = resolve })
    let releaseRev1Continue
    const rev1Gate = new Promise(resolve => { releaseRev1Continue = resolve })
    const fetchedRevisions = []
    const bgRegistryCalls = []
    const hostedRegUrl = 'http://127.0.0.1:19999/v1/market/bg-tok/registry/'

    const srv = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at-bg', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-bg', user: { id: 'u1', name: 'U' } }))
        return
      }
      if (path === API.desiredState) {
        const currentRev = rev
        fetchedRevisions.push(currentRev)
        const doc = signDocument({
          ...base,
          revision: currentRev,
          plugins: {
            registry: hostedRegUrl,
            fallbackRegistries: ['https://registry.npmjs.org/', 'https://registry.npmmirror.com/'],
            required: [{ name: 'bg-hosted-pkg', spec: 'bg-hosted-pkg@1.0.0', policy: 'exact' }],
          },
        }, org.privateKeyPem)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(doc))
        return
      }
      if (path === API.watch) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ revision: rev, changed: false }))
        return
      }
      if (path === API.plugins) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          plugins: [{
            name: 'bg-hosted-pkg',
            title: 'BG Hosted',
            spec: 'bg-hosted-pkg@1.0.0',
            version: '1.0.0',
            distribution: 'exact',
            sourceType: 'hosted',
            registry: hostedRegUrl,
          }],
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    const srvUrl = 'http://127.0.0.1:' + String(srv.address().port)
    const cRoot = join(work, 'bg-iso-client')
    const cManaged = join(work, 'bg-iso-managed')
    mkdirSync(join(cRoot, 'enterprise', 'dsh', 'profiles', 'desktop'), { recursive: true })
    mkdirSync(cManaged, { recursive: true })
    writeFileSync(join(cManaged, 'enrollment.json'), JSON.stringify({
      schema: 'dsmatrix/enrollment', version: 1, server: srvUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record],
    }))
    const { generateKeyPairSync: genKp } = await import('node:crypto')
    const devKp = genKp('ed25519')
    writeFileSync(join(cRoot, 'enterprise', 'device.json'), JSON.stringify({
      server: srvUrl,
      deviceId: 'dev-bg',
      publicKey: devKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(devKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    writeFileSync(join(cRoot, 'enterprise', 'session.json'), JSON.stringify({
      server: srvUrl,
      user: { id: 'u1', email: 'u@example.com', name: 'U' },
      sealed: PLAIN_CODEC.seal('rt-bg'),
    }))
    const bgDshHome = join(cRoot, 'enterprise', 'dsh')
    writeFileSync(join(bgDshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(bgDshHome, 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE)

    const bgCtrl = createEnterpriseController({
      clientHome: cRoot,
      managedDir: cManaged,
      clientVersion: '1.0.0',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      pollIntervalMs: 30,
      runPluginCommand: async (args) => {
        if (args[3] === 'add') {
          bgRegistryCalls.push(args.find(a => a.startsWith('--registry=')))
          if (!rev1InFlight) {
            rev1InFlight = true
            releaseRev1()
            await rev1Gate
            installPluginPkg(bgDshHome, 'bg-hosted-pkg', '1.0.0')
            return { ok: true, output: 'ok' }
          }
          return { ok: false, output: 'ERR_PNPM_FETCH_404 Not Found' }
        }
        return { ok: true, output: '' }
      },
      dshVersion: () => '0.3.0',
      log: () => {},
    })
    try {
      await bgCtrl.prepare(false)
      // Hold the first background sync (revision 1), then install package and bump to revision 2 so rev 1 completes cleanly as 'applied'.
      const firstRun = bgCtrl.startPolling(() => {})
      void firstRun
      await rev1Entered
      assert.deepEqual(bgRegistryCalls, [`--registry=${hostedRegUrl}`], 'background sync must isolate hosted plugin from public fallback registries')
      rev = 2
      const forcedPromise = bgCtrl.checkNow()
      releaseRev1Continue()
      await forcedPromise
      assert.ok(fetchedRevisions.includes(2), 'concurrent checkNow must fetch revision 2 even when in-flight poll finished applied')
      assert.equal(bgCtrl.status().revision, 2, 'controller must advance to revision 2 after coalesced forced sync')
      console.log('✓ background hosted plugin isolation and concurrent forced sync verified')
    } finally {
      bgCtrl.stop()
      srv.closeAllConnections()
      await new Promise(resolve => srv.close(resolve))
    }
  })

  test('C2-1 join rollback & C2-2 device key fail-closed verified', async () => {
    // C2-1: joinOrganisation rolls back enrollment.json and user ca.pem when a post-write hook fails.
    const org = generateOrganizationKey()
    const srv = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (path === API.discovery) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ schema: 'dsmatrix/discovery', version: 1, protocol: PROTOCOL_VERSION, server: srvUrl, organization: { id: 'acme', name: 'Acme' }, signIn: [] }))
        return
      }
      if (path === '/v1/auth/authorize') {
        const url = new URL(req.url ?? '/', srvUrl)
        const back = new URL(url.searchParams.get('redirect_uri'))
        back.searchParams.set('code', 'c-join')
        back.searchParams.set('state', url.searchParams.get('state'))
        res.writeHead(302, { location: back.toString() })
        res.end()
        return
      }
      if (path === '/v1/auth/token') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'at-j', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-j', user: { id: 'u1', email: 'u@example.com', name: 'U' } }))
        return
      }
      if (path === API.devices) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ deviceId: 'dev_join_1' }))
        return
      }
      if (path === API.enrollment) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: srvUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    const srvUrl = 'http://127.0.0.1:' + String(srv.address().port)
    const joinHome = join(work, 'c2-join-rollback')
    const emptyManaged = join(work, 'c2-join-empty-managed')
    mkdirSync(joinHome, { recursive: true })
    mkdirSync(emptyManaged, { recursive: true })
    const joinCtrl = createEnterpriseController({
      clientHome: joinHome,
      managedDir: emptyManaged,
      clientVersion: '2.0.5',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async (url) => { await fetch(url, { redirect: 'follow' }) },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      log: (line) => {
        if (line.includes('joined acme')) throw new Error('post-enrollment commit failure')
      },
    })
    try {
      const joined = await joinCtrl.joinOrganisation(`${srvUrl}#key=${keyFingerprint([org.record])}`, async () => true)
      assert.equal(joined.ok, false)
      assert.equal(existsSync(join(joinHome, 'enterprise', 'enrollment.json')), false, 'C2-1: failed join must roll back enrollment.json')
      assert.equal(existsSync(join(joinHome, 'enterprise', 'ca.pem')), false, 'C2-1: failed join must not leave user ca.pem')
      assert.equal(loadManagedSource(emptyManaged, join(joinHome, 'enterprise')).kind, 'personal', 'client stays in personal mode after failed join')

      // Failed re-join must restore previously retained enrollment.json and personal-mode.json instead of deleting them.
      const prevEnroll = JSON.stringify({ schema: 'dsmatrix/enrollment', version: 1, server: 'https://old.example', organization: { id: 'old', name: 'Old Org' }, keys: [org.record] }, null, 2) + '\n'
      const prevPersonal = JSON.stringify({ chosenAt: '2026-01-01T00:00:00.000Z' }) + '\n'
      writeFileSync(join(joinHome, 'enterprise', 'enrollment.json'), prevEnroll)
      writeFileSync(join(joinHome, 'enterprise', 'personal-mode.json'), prevPersonal)
      const rejoinFailed = await joinCtrl.joinOrganisation(`${srvUrl}#key=${keyFingerprint([org.record])}`, async () => true)
      assert.equal(rejoinFailed.ok, false)
      assert.equal(readFileSync(join(joinHome, 'enterprise', 'enrollment.json'), 'utf8'), prevEnroll, 'failed join must restore pre-existing enrollment.json')
      assert.equal(readFileSync(join(joinHome, 'enterprise', 'personal-mode.json'), 'utf8'), prevPersonal, 'failed join must restore pre-existing personal-mode.json')
    } finally {
      joinCtrl.stop()
      srv.closeAllConnections()
      await new Promise(resolve => srv.close(resolve))
    }

    // C2-2: ServerSession.device() must fail closed without overwriting device.json when secrets.open fails.
    const devHome = join(work, 'c2-device-fail-closed')
    mkdirSync(devHome, { recursive: true })
    const devKp = generateKeyPairSync('ed25519')
    const originalDeviceJson = JSON.stringify({
      server: 'https://enterprise.example.test',
      deviceId: 'dev_keep',
      publicKey: devKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: 'SEALED_BY_LOCKED_KEYCHAIN',
    }, null, 2) + '\n'
    writeFileSync(join(devHome, 'device.json'), originalDeviceJson)
    writeFileSync(join(devHome, 'session.json'), JSON.stringify({
      server: 'https://enterprise.example.test',
      user: { id: 'u1', email: 'u@example.com', name: 'U' },
      sealed: 'REFRESH_TOKEN',
    }))
    const lockedSession = new ServerSession({
      enrollment: { schema: 'dsmatrix/enrollment', version: 1, server: 'https://enterprise.example.test', organization: { id: 'acme', name: 'Acme' }, keys: [org.record] },
      home: devHome,
      secrets: {
        encrypted: true,
        seal: (p) => p,
        open: (s) => {
          if (s === 'SEALED_BY_LOCKED_KEYCHAIN') throw new Error('keychain locked')
          return 'rt-ok'
        },
      },
      openBrowser: async () => {},
      clientVersion: '2.0.5',
      chinese: () => true,
      fetchImpl: async () => new Response(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-2', user: { id: 'u1', email: 'u@example.com', name: 'U' } }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    await assert.rejects(() => lockedSession.fetchDesiredState(), /decrypt enterprise device private key|keychain locked/i)
    assert.equal(readFileSync(join(devHome, 'device.json'), 'utf8'), originalDeviceJson, 'C2-2: device.json must NOT be rotated when secrets.open fails')

    // controller.prepare(false) must catch CredentialEncryptionError from ServerSession.device() and return blocked.
    const blockedHome = join(work, 'c2-prepare-blocked')
    const blockedEnt = join(blockedHome, 'enterprise')
    const blockedManaged = join(work, 'c2-prepare-managed')
    mkdirSync(blockedEnt, { recursive: true })
    mkdirSync(blockedManaged, { recursive: true })
    writeFileSync(join(blockedEnt, 'enrollment.json'), JSON.stringify({
      schema: 'dsmatrix/enrollment', version: 1, server: 'https://enterprise.example.test', organization: { id: 'acme', name: 'Acme' }, keys: [org.record],
    }))
    writeFileSync(join(blockedEnt, 'device.json'), originalDeviceJson)
    writeFileSync(join(blockedEnt, 'session.json'), JSON.stringify({
      server: 'https://enterprise.example.test',
      user: { id: 'u1', email: 'u@example.com', name: 'U' },
      sealed: 'REFRESH_TOKEN',
    }))
    const blockedCtrl = createEnterpriseController({
      clientHome: blockedHome,
      managedDir: blockedManaged,
      clientVersion: '2.0.5',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => ({
        encrypted: true,
        seal: (p) => p,
        open: (s) => {
          if (s === 'SEALED_BY_LOCKED_KEYCHAIN') throw new Error('keychain locked')
          return 'rt-ok'
        },
      }),
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async () => new Response(JSON.stringify({ access_token: 'at1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-2', user: { id: 'u1', email: 'u@example.com', name: 'U' } }), { status: 200, headers: { 'content-type': 'application/json' } }),
      log: () => {},
    })
    try {
      const readiness = await blockedCtrl.prepare(false)
      assert.equal(readiness.kind, 'blocked', 'prepare(false) must convert device CredentialEncryptionError into blocked readiness')
    } finally {
      blockedCtrl.stop()
    }
    console.log('✓ C2-1 join rollback & C2-2 device key fail-closed verified')
  })

  test('skillSubmit config gating verified', async () => {
    const baseState = {
      schema: 'dsmatrix/desired-state',
      version: 1,
      revision: 1,
      issuedAt: '2026-12-22T00:00:00Z',
      organization: { id: 'org1', name: 'Org 1' },
      credentials: { DSMATRIX_SKILL_TOKEN: 'sk-dsmatrix-skill-test123456' },
    }
    const withoutUrl = managedPatchEntries(baseState, { policyPluginAvailable: true, dshHome: '/tmp/dsh' })
    const wbWithoutUrl = withoutUrl.find(row => row.id === WORKBENCH_PLUGIN_ID)
    assert.equal(wbWithoutUrl?.config?.skillSubmit, undefined, 'skillSubmit must be omitted when serverUrl is absent')

    const withUrl = managedPatchEntries(baseState, { policyPluginAvailable: true, dshHome: '/tmp/dsh', serverUrl: 'https://ent.example.com' })
    const wbWithUrl = withUrl.find(row => row.id === WORKBENCH_PLUGIN_ID)
    assert.deepEqual(wbWithUrl?.config?.skillSubmit, {
      serverUrl: 'https://ent.example.com',
      credential: 'DSMATRIX_SKILL_TOKEN',
      dshHome: '/tmp/dsh',
    }, 'skillSubmit must be populated when serverUrl and DSMATRIX_SKILL_TOKEN are present')

    const withoutToken = managedPatchEntries({ ...baseState, credentials: {} }, { policyPluginAvailable: true, dshHome: '/tmp/dsh', serverUrl: 'https://ent.example.com' })
    const wbWithoutToken = withoutToken.find(row => row.id === WORKBENCH_PLUGIN_ID)
    assert.equal(wbWithoutToken?.config?.skillSubmit, undefined, 'skillSubmit must be omitted when DSMATRIX_SKILL_TOKEN is absent')
    console.log('✓ skillSubmit config gating verified')
  })

  test('controller terminal error routing, abortable sign-in/join, invalid_device_proof retry, clock_skew offline/expired handling, wipe code persistence, concurrent 401 dedup, and no double-browser loop verified', async () => {
    // Controller-level terminal session error handling, no double browser open on prepare(true), abortable signIn, and concurrent 401 single refresh.
    const { record, privateKeyPem } = generateOrganizationKey()
    const entHome = join(work, 'ent-terminal-test')
    const managedDir = join(work, 'ent-terminal-managed')
    mkdirSync(managedDir, { recursive: true })
    mkdirSync(join(entHome, 'enterprise'), { recursive: true })
    const enrollment = {
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: 'https://ent-term.example',
      organization: { id: 'org-term', name: 'Term Org' },
      keys: [record],
    }
    writeFileSync(join(managedDir, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(entHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
      sealed: 'rt-1',
      encrypted: false,
    }))
    const devKeys = generateKeyPairSync('ed25519')
    writeFileSync(join(entHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_1',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const desiredPayload = signDocument({
      schema: 'dsmatrix/desired-state',
      version: 1,
      revision: 1,
      issuedAt: new Date().toISOString(),
      organization: { id: 'org-term', name: 'Term Org' },
    }, privateKeyPem, record.keyId)

    let failSkills401 = false
    let refreshCount = 0
    let accessSeq = 0
    const ctrl = createEnterpriseController({
      clientHome: entHome,
      managedDir,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          refreshCount += 1
          accessSeq += 1
          return new Response(JSON.stringify({
            access_token: 'at-' + String(accessSeq),
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-' + String(accessSeq + 1),
            user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify(desiredPayload), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.skills)) {
          if (failSkills401) {
            return new Response(JSON.stringify({ error: 'password_reset' }), { status: 401, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({ skills: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ revision: 1, changed: false }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const readiness = await ctrl.prepare(false)
      assert.equal(readiness.kind, 'ready')
      let retiredEvent = null
      ctrl.startPolling((next) => { retiredEvent = next })
      // Trigger terminal 401 through companySkills() -> must fire onRetired immediately
      failSkills401 = true
      await assert.rejects(ctrl.companySkills(), error => error.code === 'password_reset')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(retiredEvent?.kind, 'sign-in', 'companySkills 401 must trigger controller onRetired callback')
      assert.equal(retiredEvent?.reasonCode, 'password_reset')
    } finally {
      ctrl.stop()
    }

    // Missing session checkNow() triggers onRetired cleanly on a fresh polling controller
    const missingHome = join(work, 'ent-missing-test')
    const missingManaged = join(work, 'ent-missing-managed')
    mkdirSync(missingManaged, { recursive: true })
    mkdirSync(join(missingHome, 'enterprise'), { recursive: true })
    writeFileSync(join(missingManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(missingHome, 'enterprise', 'state.json'), JSON.stringify({
      receivedAt: Date.now(),
      source: 'server',
      state: desiredPayload.payload,
      envelope: desiredPayload,
    }))
    const missingCtrl = createEnterpriseController({
      clientHome: missingHome,
      managedDir: missingManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
      log: () => {},
    })
    try {
      let missingRetired = null
      missingCtrl.startPolling((next) => { missingRetired = next })
      await missingCtrl.checkNow()
      assert.equal(missingRetired?.kind, 'sign-in', 'checkNow with missing session must trigger onRetired')
    } finally {
      missingCtrl.stop()
    }

    // Abortable signIn releases loopback immediately with cancelled kind
    const abortHome = join(work, 'ent-abort-test')
    mkdirSync(abortHome, { recursive: true })
    const abortSession = new ServerSession({
      enrollment, home: abortHome, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '2.0.9', signInTimeoutMs: 30_000,
    })
    const ac = new AbortController()
    const signInPromise = abortSession.signIn(ac.signal)
    setTimeout(() => { ac.abort() }, 20)
    await assert.rejects(signInPromise, error => error.kind === 'cancelled', 'aborting signIn signal must cancel immediately')

    // Concurrent 401 requests only refresh once when the first request refreshes the token
    const concHome = join(work, 'ent-conc-test')
    mkdirSync(concHome, { recursive: true })
    writeFileSync(join(concHome, 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice' },
      sealed: 'rt-c1',
      encrypted: false,
    }))
    writeFileSync(join(concHome, 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_c1',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let concRefreshes = 0
    let concAccess = 0
    let expireFirstToken = false
    let stale401Count = 0
    const concSession = new ServerSession({
      enrollment, home: concHome, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '2.0.9',
      fetchImpl: async (url, init) => {
        const href = String(url)
        if (href.includes(API.token)) {
          concRefreshes += 1
          concAccess += 1
          return new Response(JSON.stringify({
            access_token: 'conc-at-' + String(concAccess),
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'conc-rt-' + String(concAccess + 1),
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        const authHeader = new Headers(init?.headers).get('authorization')
        if (expireFirstToken && authHeader === 'Bearer conc-at-1') {
          stale401Count += 1
          await new Promise(resolve => setTimeout(resolve, 25))
          return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    await concSession.listSkills()
    assert.equal(concRefreshes, 1, 'warm-up must obtain conc-at-1 with a single refresh')
    expireFirstToken = true
    const [rA, rB] = await Promise.all([concSession.listSkills(), concSession.listSkills()])
    assert.deepEqual([rA, rB], [[], []])
    assert.equal(stale401Count, 2, 'both concurrent requests must hit 401 on the stale token')
    assert.equal(concRefreshes, 2, 'concurrent 401 on the same stale token must share a single refresh')

    // prepare(true) must not open the browser a second time when post-sign-in fetchDesiredState fails
    const noLoopHome = join(work, 'ent-noloop-test')
    const noLoopManaged = join(work, 'ent-noloop-managed')
    mkdirSync(noLoopManaged, { recursive: true })
    writeFileSync(join(noLoopManaged, 'enrollment.json'), JSON.stringify(enrollment))
    let openBrowserCalls = 0
    const noLoopCtrl = createEnterpriseController({
      clientHome: noLoopHome,
      managedDir: noLoopManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async (authUrl) => {
        openBrowserCalls += 1
        const parsed = new URL(authUrl)
        const redirectUri = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        void fetch(redirectUri + '?code=fake&state=' + encodeURIComponent(state)).catch(() => undefined)
      },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'nl-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'nl-rt',
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.devices)) {
          return new Response(JSON.stringify({ deviceId: 'dev_nl' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify({ error: 'clock_skew', serverTime: Date.now() + 12 * 60_000 }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const res = await noLoopCtrl.prepare(true)
      assert.equal(res.kind, 'sign-in')
      assert.equal(res.reasonCode, 'clock_skew')
      assert.equal(openBrowserCalls, 1, 'prepare(true) must not open browser a second time after signIn succeeds')
    } finally {
      noLoopCtrl.stop()
    }

    // Bug 6 + Suggestion 11: signedInThisCall prevents double browser open on sign-in-required,
    // and retryOnly prevents opening browser when retrying after clock_skew hits an expired session.
    const noLoopRevokedHome = join(work, 'ent-noloop-revoked')
    const noLoopRevokedManaged = join(work, 'ent-noloop-revoked-managed')
    mkdirSync(noLoopRevokedManaged, { recursive: true })
    writeFileSync(join(noLoopRevokedManaged, 'enrollment.json'), JSON.stringify(enrollment))
    let revokedBrowserCalls = 0
    const noLoopRevokedCtrl = createEnterpriseController({
      clientHome: noLoopRevokedHome,
      managedDir: noLoopRevokedManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async (authUrl) => {
        revokedBrowserCalls += 1
        const parsed = new URL(authUrl)
        const redirectUri = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        void fetch(redirectUri + '?code=fake&state=' + encodeURIComponent(state)).catch(() => undefined)
      },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'nl-rev-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'nl-rev-rt',
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.devices)) {
          return new Response(JSON.stringify({ deviceId: 'dev_nl_rev' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify({ error: 'session_revoked' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const revokedRes = await noLoopRevokedCtrl.prepare(true)
      assert.equal(revokedRes.kind, 'sign-in')
      assert.equal(revokedRes.reasonCode, 'session_revoked')
      assert.equal(revokedBrowserCalls, 1, 'signedInThisCall must stop retry loop on sign-in-required')
      const retryOnlyRes = await noLoopRevokedCtrl.prepare(true, undefined, { retryOnly: true })
      assert.equal(retryOnlyRes.kind, 'sign-in')
      assert.equal(revokedBrowserCalls, 1, 'retryOnly must never open browser when session is missing')
    } finally {
      noLoopRevokedCtrl.stop()
    }

    // Bug 4: wipe preserves RetiredNotice.code on disk
    const wipeCodeHome = join(work, 'ent-wipecode-home')
    const wipeCodeManaged = join(work, 'ent-wipecode-managed')
    mkdirSync(wipeCodeManaged, { recursive: true })
    mkdirSync(join(wipeCodeHome, 'enterprise'), { recursive: true })
    writeFileSync(join(wipeCodeManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(wipeCodeHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice' },
      sealed: 'rt-wc',
      encrypted: false,
    }))
    writeFileSync(join(wipeCodeHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_wc',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const wipeCodeCtrl = createEnterpriseController({
      clientHome: wipeCodeHome,
      managedDir: wipeCodeManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({ access_token: 'at-wc', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-wc2', user: { id: 'u1', name: 'Alice' } }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ error: 'device_revoked' }), { status: 403, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const blocked = await wipeCodeCtrl.prepare(false)
      assert.equal(blocked.kind, 'blocked')
      const persistedNotice = JSON.parse(readFileSync(join(wipeCodeHome, 'enterprise', 'retired-notice.json'), 'utf8'))
      assert.equal(persistedNotice.code, 'device_revoked', 'wipe() must persist notice.code to retired-notice.json')
    } finally {
      wipeCodeCtrl.stop()
    }

    // Bug 5: joinOrganisation honours pre-aborted AbortSignal
    const joinAbortCtrl = createEnterpriseController({
      clientHome: join(work, 'ent-join-abort-home'),
      managedDir: join(work, 'ent-join-abort-managed'),
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => { throw new Error('must not open browser when signal is aborted') },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async () => new Response('{}', { status: 200 }),
      log: () => {},
    })
    try {
      const aborted = new AbortController()
      aborted.abort()
      const joinAbortRes = await joinAbortCtrl.joinOrganisation('https://ent-term.example', async () => true, aborted.signal)
      assert.equal(joinAbortRes.ok, false)
      assert.equal(joinAbortRes.cancelled, true, 'joinOrganisation must cancel immediately when signal is aborted')
    } finally {
      joinAbortCtrl.stop()
    }

    // invalid_device_proof retries once before forgetting session only (keeping device.json intact)
    const proofHome = join(work, 'ent-proof-retry')
    mkdirSync(proofHome, { recursive: true })
    writeFileSync(join(proofHome, 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice' },
      sealed: 'rt-proof-1',
      encrypted: false,
    }))
    writeFileSync(join(proofHome, 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_proof',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let proofFailuresRemaining = 1
    let proofSkillCalls = 0
    const proofSession = new ServerSession({
      enrollment, home: proofHome, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '2.0.9',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'proof-at-1',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-proof-2',
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        proofSkillCalls += 1
        if (proofFailuresRemaining > 0) {
          proofFailuresRemaining -= 1
          return new Response(JSON.stringify({ error: 'invalid_device_proof' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    assert.deepEqual(await proofSession.listSkills(), [], 'transient invalid_device_proof must recover on single retry')
    assert.equal(proofSkillCalls, 2)
    assert.equal(existsSync(join(proofHome, 'session.json')), true, 'session.json preserved after transient invalid_device_proof')
    assert.equal(existsSync(join(proofHome, 'device.json')), true, 'device.json preserved after transient invalid_device_proof')
    proofFailuresRemaining = 5
    await assert.rejects(
      proofSession.listSkills(),
      error => error.kind === 'sign-in-required' && error.code === 'invalid_device_proof',
      'persistent invalid_device_proof must fail after retry',
    )
    assert.equal(existsSync(join(proofHome, 'session.json')), false, 'session.json cleared after persistent invalid_device_proof')
    assert.equal(existsSync(join(proofHome, 'device.json')), true, 'device.json must stay intact after invalid_device_proof to avoid burning maxDevicesPerUser slots')

    // Poll tick on clock_skew stays offline while cache is usable, and opens clock_skew retry when cache is expired (keeping session.json).
    const skewTickHome = join(work, 'ent-skew-tick')
    const skewTickManaged = join(work, 'ent-skew-tick-managed')
    mkdirSync(skewTickManaged, { recursive: true })
    mkdirSync(join(skewTickHome, 'enterprise'), { recursive: true })
    writeFileSync(join(skewTickManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(skewTickHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
      sealed: 'rt-skew',
      encrypted: false,
    }))
    writeFileSync(join(skewTickHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_skew',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let returnSkewOnDesired = false
    const skewTickCtrl = createEnterpriseController({
      clientHome: skewTickHome,
      managedDir: skewTickManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'skew-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-skew-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          if (returnSkewOnDesired) {
            return new Response(JSON.stringify({ error: 'clock_skew', serverTime: Date.now() + 10 * 60_000 }), { status: 401, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify(desiredPayload), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ revision: 1, changed: false }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await skewTickCtrl.prepare(false)).kind, 'ready')
      let skewRetired = null
      skewTickCtrl.startPolling((next) => { skewRetired = next })
      returnSkewOnDesired = true
      await skewTickCtrl.checkNow()
      assert.equal(skewRetired, null, 'clock_skew while offline cache is still usable must stay offline without stopping host')
      // Expire the cached state beyond offline grace and re-check -> must emit clock_skew sign-in modal without deleting session.json
      const stateFile = join(skewTickHome, 'enterprise', 'state.json')
      const cachedState = JSON.parse(readFileSync(stateFile, 'utf8'))
      writeFileSync(stateFile, JSON.stringify({ ...cachedState, receivedAt: 0 }))
      await skewTickCtrl.checkNow()
      assert.equal(skewRetired?.kind, 'sign-in', 'clock_skew with expired cache must trigger clock_skew retry modal')
      assert.equal(skewRetired?.reasonCode, 'clock_skew')
      assert.equal(existsSync(join(skewTickHome, 'enterprise', 'session.json')), true, 'clock_skew retirement must keep session.json intact')
    } finally {
      skewTickCtrl.stop()
    }

    // Regression: checkNow() must await in-flight watchLoop retirement even after wipe() sets stopped=true.
    const retireRaceHome = join(work, 'ent-retire-race')
    const retireRaceManaged = join(work, 'ent-retire-race-managed')
    mkdirSync(retireRaceManaged, { recursive: true })
    mkdirSync(join(retireRaceHome, 'enterprise'), { recursive: true })
    writeFileSync(join(retireRaceManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(retireRaceHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
      sealed: 'rt-race',
      encrypted: false,
    }))
    writeFileSync(join(retireRaceHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_race',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let enteredWipeResolve
    const enteredWipePromise = new Promise((resolveEntered) => { enteredWipeResolve = resolveEntered })
    let releaseWipeResolve
    const releaseWipePromise = new Promise((resolveRelease) => { releaseWipeResolve = resolveRelease })
    let watchShouldRevoke = false
    let wakeWatchResolve
    const retireRaceCtrl = createEnterpriseController({
      clientHome: retireRaceHome,
      managedDir: retireRaceManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      beforeWipe: async () => {
        enteredWipeResolve()
        await releaseWipePromise
      },
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'race-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-race-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.watch)) {
          if (!watchShouldRevoke) {
            await new Promise((resolveWake) => { wakeWatchResolve = resolveWake })
          }
          return new Response(JSON.stringify({ error: 'device_revoked' }), { status: 403, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify(desiredPayload), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await retireRaceCtrl.prepare(false)).kind, 'ready')
      const raceRetiredEvents = []
      retireRaceCtrl.startPolling((next) => { raceRetiredEvents.push(next) })
      watchShouldRevoke = true
      wakeWatchResolve?.()
      await enteredWipePromise
      assert.equal(raceRetiredEvents.length, 0, 'callback has not fired yet while beforeWipe is still running')
      const checkNowDuringWipe = retireRaceCtrl.checkNow()
      setTimeout(() => { releaseWipeResolve() }, 40)
      await checkNowDuringWipe
      assert.equal(raceRetiredEvents.length, 1, 'checkNow() must await in-flight retirement callback completion')
      assert.equal(raceRetiredEvents[0]?.kind, 'blocked')
    } finally {
      releaseWipeResolve?.()
      wakeWatchResolve?.()
      retireRaceCtrl.stop()
    }
    console.log('✓ controller terminal error routing, abortable sign-in/join, invalid_device_proof retry, clock_skew offline/expired handling, wipe code persistence, checkNow retirement barrier, concurrent 401 dedup, and no double-browser loop verified')
  })

  test('M3 hardening regressions: clock rollback, symlink bundled seat, sync retireOnce, concurrent uploadDenials, stop/waitIdle, joinInFlight, device corruption, reloadManagedSource, idempotent knowledge removal', async () => {
    const orgKey = generateOrganizationKey()
    const devKeys = generateKeyPairSync('ed25519')
    const baseState = {
      ...base,
      issuedAt: new Date(1_700_000_000_000).toISOString(),
      expiresAt: new Date(1_700_000_000_000 + 7 * 86_400_000).toISOString(),
      offline: { graceDays: 3 },
    }

    // M3-2: isServerCacheUsableOffline rejects system clock rollback beyond tolerance
    const cachedDoc = { state: baseState, receivedAt: 1_700_000_000_000, source: 'server' }
    assert.equal(isServerCacheUsableOffline(cachedDoc, 1_700_000_000_000 + 60_000), true, 'normal forward time within grace is usable')
    assert.equal(isServerCacheUsableOffline(cachedDoc, 1_700_000_000_000 - 10 * 60_000), false, 'clock rollback > 5m before receivedAt must be rejected')
    assert.equal(isServerCacheUsableOffline(cachedDoc, 1_700_000_000_000 + 4 * 86_400_000), false, 'forward time past graceDays must be rejected')

    // M3-3: symlink/junction bundled seat recognition & cleanup in plugin-sync
    const seatHome = home({ bundles: ['@deepseek-ai/dsh-base', 'dsh-market-pro'] })
    const seatProfile = join(seatHome, 'profiles', 'desktop')
    const seatCache = join(seatProfile, '.dsmatrix-market')
    const seatLink = join(seatProfile, 'node_modules', 'dsh-market-pro')
    mkdirSync(seatCache, { recursive: true })
    mkdirSync(join(seatProfile, 'node_modules'), { recursive: true })
    writeFileSync(join(seatCache, '.dsmatrix-seat.json'), JSON.stringify({ owner: 'dsmatrix', version: '1.0.0' }))
    writeFileSync(join(seatCache, 'package.json'), JSON.stringify({ name: 'dsh-market-pro', version: '1.0.0' }))
    symlinkSync(seatCache, seatLink, process.platform === 'win32' ? 'junction' : 'dir')

    const installedMap = readLocalInstalledPlugins(seatHome)
    assert.equal(installedMap.get('dsh-market-pro')?.bundledSeat, true, 'symlink/junction bundled seat must be detected')
    const reqPlan = planPluginSync({
      ...base,
      plugins: { required: [{ name: 'dsh-market-pro', spec: 'dsh-market-pro@1.0.0', policy: 'exact' }] },
    }, seatHome)
    assert.deepEqual(reqPlan.install, [], 'required bundled seat symlink must satisfy exact policy without reinstall')

    const blockState = { ...base, plugins: { blocked: ['dsh-market-pro'] } }
    const blockPlan = planPluginSync(blockState, seatHome)
    assert.deepEqual(blockPlan.remove, ['dsh-market-pro'], 'blocked bundled seat symlink must be planned for removal')
    const syncOutcome = await syncManagedPluginsDetailed(blockState, seatHome, async () => ({ ok: true, output: '' }))
    assert.deepEqual(syncOutcome.problems, [], 'blocking symlink/junction bundled seat must remove cleanly without errors')
    assert.equal(lstatSync(seatLink, { throwIfNoEntry: false }), undefined, 'bundled seat link must be removed')
    assert.equal(existsSync(seatCache), false, '.dsmatrix-market cache must also be removed')

    // M3-4 & M3-6: synchronous onRetired callback re-entering checkNow() must not double-fire; stop() keeps startPolling inert; waitIdle() settles
    const syncRetireHome = join(work, 'm3-sync-retire')
    const syncRetireManaged = join(work, 'm3-sync-retire-managed')
    mkdirSync(syncRetireManaged, { recursive: true })
    mkdirSync(join(syncRetireHome, 'enterprise'), { recursive: true })
    const enrollment = {
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: 'https://m3.acme.example',
      organization: { id: 'acme', name: 'Acme' },
      keys: [orgKey.record],
    }
    const signedDesired = signDocument({ ...baseState, revision: 2 }, orgKey.privateKeyPem, orgKey.record.keyId)
    writeFileSync(join(syncRetireManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(syncRetireHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-m3',
      encrypted: false,
    }))
    writeFileSync(join(syncRetireHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_m3',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let failAuth = false
    const syncRetireCtrl = createEnterpriseController({
      clientHome: syncRetireHome,
      managedDir: syncRetireManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          if (failAuth) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } })
          return new Response(JSON.stringify({
            access_token: 'at-m3',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-m3-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          if (failAuth) return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401, headers: { 'content-type': 'application/json' } })
          return new Response(JSON.stringify(signedDesired), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.watch)) {
          return new Promise(() => {})
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await syncRetireCtrl.prepare(false)).kind, 'ready')
      const fired = []
      syncRetireCtrl.startPolling((next) => {
        fired.push(next)
        // Synchronous re-entrant checkNow inside sign-in-required callback must not trigger a second retirement.
        void syncRetireCtrl.checkNow()
      })
      failAuth = true
      await syncRetireCtrl.checkNow()
      assert.equal(fired.length, 1, 'sign-in-required callback must fire exactly once even on synchronous re-entry')
      assert.equal(fired[0]?.kind, 'sign-in')
      syncRetireCtrl.stop()
      await syncRetireCtrl.waitIdle()
      // Calling startPolling after stop() must stay inert
      let postStopFired = 0
      syncRetireCtrl.startPolling(() => { postStopFired += 1 })
      assert.equal(postStopFired, 0)
    } finally {
      syncRetireCtrl.stop()
      await syncRetireCtrl.waitIdle()
    }

    // M3-5: concurrent uploadDenials preserves fresh events written during in-flight sendAudit (both success & failure rollback)
    const denialHome = join(work, 'm3-denials')
    const denialManaged = join(work, 'm3-denials-managed')
    mkdirSync(denialManaged, { recursive: true })
    mkdirSync(join(denialHome, 'enterprise'), { recursive: true })
    writeFileSync(join(denialManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(denialHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-denial',
      encrypted: false,
    }))
    writeFileSync(join(denialHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_denial',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const uploadedTargets = []
    let releaseFirstAudit
    const firstAuditEntered = new Promise((resolveEntered) => {
      releaseFirstAudit = { resolveEntered }
    })
    let allowFirstAuditFinish
    const firstAuditGate = new Promise((resolveGate) => { allowFirstAuditFinish = resolveGate })
    let auditCallCount = 0
    const denialCtrl = createEnterpriseController({
      clientHome: denialHome,
      managedDir: denialManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url, init) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'at-denial',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-denial-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify(signedDesired), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.audit)) {
          auditCallCount += 1
          const body = JSON.parse(String(init?.body ?? '{}'))
          for (const ev of body.events ?? []) uploadedTargets.push(ev.target)
          if (auditCallCount === 1) {
            releaseFirstAudit.resolveEntered()
            await firstAuditGate
          }
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await denialCtrl.prepare(false)).kind, 'ready')
      const denialFile = join(denialCtrl.dshHome(), DENIAL_LOG_FILE)
      mkdirSync(denialCtrl.dshHome(), { recursive: true })
      // Seed a legacy leftover .sending file, an orphan pid.hex .sending batch, and an active log file
      const orphanSending = `${denialFile}.99999.aabbccddeeff.sending`
      writeFileSync(denialFile + '.sending', JSON.stringify({ at: new Date().toISOString(), tool: 'legacy-bash' }) + '\n')
      writeFileSync(orphanSending, JSON.stringify({ at: new Date().toISOString(), tool: 'orphan-bash' }) + '\n')
      writeFileSync(denialFile, JSON.stringify({ at: new Date().toISOString(), tool: 'first-bash' }) + '\n')
      const firstApply = denialCtrl.afterRuntimeReady()
      await firstAuditEntered
      // While first sendAudit is in flight, a new denial arrives and a second upload is triggered
      writeFileSync(denialFile, JSON.stringify({ at: new Date().toISOString(), tool: 'second-bash' }) + '\n')
      const secondApply = denialCtrl.afterRuntimeReady()
      allowFirstAuditFinish()
      await Promise.all([firstApply, secondApply])
      assert.ok(uploadedTargets.includes('legacy-bash'), 'legacy .sending file must be resumed')
      assert.ok(uploadedTargets.includes('orphan-bash'), 'orphan pid.hex .sending batch must be recovered and uploaded')
      assert.ok(uploadedTargets.includes('first-bash'), 'first batch denial must be uploaded')
      assert.ok(uploadedTargets.includes('second-bash'), 'concurrent fresh denial must not be overwritten or lost')
      assert.equal(existsSync(orphanSending), false, 'recovered orphan .sending batch must be removed after upload')
    } finally {
      denialCtrl.stop()
      await denialCtrl.waitIdle()
    }

    // M3-7: joinOrganisation rejects concurrent re-entry
    const joinHome = join(work, 'm3-join-reentry')
    const joinManaged = join(work, 'm3-join-reentry-managed')
    mkdirSync(joinManaged, { recursive: true })
    let releaseConfirm
    const confirmEntered = new Promise((r) => { releaseConfirm = { enter: r } })
    let finishConfirm
    const confirmGate = new Promise((r) => { finishConfirm = r })
    const joinCtrl = createEnterpriseController({
      clientHome: joinHome,
      managedDir: joinManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async () => new Response(JSON.stringify({
        protocol: PROTOCOL_VERSION,
        organization: { id: 'acme', name: 'Acme' },
        signIn: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      log: () => {},
    })
    const firstJoin = joinCtrl.joinOrganisation('https://join.acme.example', async () => {
      releaseConfirm.enter()
      await confirmGate
      return false
    })
    await confirmEntered
    const secondJoin = await joinCtrl.joinOrganisation('https://join.acme.example', async () => true)
    assert.equal(secondJoin.ok, false, 'concurrent joinOrganisation must be rejected')
    assert.match(secondJoin.error ?? '', /already in progress/i)
    finishConfirm()
    const firstJoinRes = await firstJoin
    assert.equal(firstJoinRes.cancelled, true)

    // M3-9: ServerSession refuses to rotate keys when device.json exists but is corrupted; withdrawSkillSubmission validates id
    const corruptDevHome = join(work, 'm3-corrupt-device')
    mkdirSync(corruptDevHome, { recursive: true })
    writeFileSync(join(corruptDevHome, 'device.json'), '{truncated-json', 'utf8')
    writeFileSync(join(corruptDevHome, 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-corrupt',
      encrypted: false,
    }))
    const corruptSession = new ServerSession({
      enrollment,
      home: corruptDevHome,
      secrets: PLAIN_CODEC,
      openBrowser: async () => {},
      clientVersion: '2.1.0',
      chinese: () => false,
      fetchImpl: async (url) => {
        if (String(url).includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'at-c',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-c2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    await assert.rejects(() => corruptSession.fetchDesiredState(), CredentialEncryptionError, 'corrupted device.json must throw CredentialEncryptionError instead of silently rotating keys')
    assert.equal(readFileSync(join(corruptDevHome, 'device.json'), 'utf8'), '{truncated-json', 'corrupted device.json must not be overwritten')
    await assert.rejects(() => corruptSession.withdrawSkillSubmission('../escape'), /Invalid skill submission identifier/)
    await assert.rejects(() => corruptSession.withdrawSkillSubmission(''), /Invalid skill submission identifier/)

    // M3-10: reloadManagedSource rebuilds session even when server & org id are unchanged (e.g. rotated org keys)
    const reloadHome = join(work, 'm3-reload-source')
    const reloadManaged = join(work, 'm3-reload-source-managed')
    mkdirSync(reloadManaged, { recursive: true })
    mkdirSync(join(reloadHome, 'enterprise'), { recursive: true })
    writeFileSync(join(reloadManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(reloadHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-reload',
      encrypted: false,
    }))
    writeFileSync(join(reloadHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_reload',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const newOrgKey = generateOrganizationKey()
    let serveNewKey = false
    const reloadCtrl = createEnterpriseController({
      clientHome: reloadHome,
      managedDir: reloadManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'at-reload',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-reload-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          const doc = serveNewKey
            ? signDocument({ ...baseState, revision: 3 }, newOrgKey.privateKeyPem, newOrgKey.record.keyId)
            : signedDesired
          return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    assert.equal((await reloadCtrl.prepare(false)).kind, 'ready')
    // Rotate org keys in enrollment.json keeping same server + org id
    writeFileSync(join(reloadManaged, 'enrollment.json'), JSON.stringify({ ...enrollment, keys: [newOrgKey.record] }))
    serveNewKey = true
    reloadCtrl.reloadManagedSource()
    assert.equal((await reloadCtrl.prepare(false)).kind, 'ready', 'reloadManagedSource must rebuild ServerSession with updated enrollment keys')
    reloadCtrl.stop()

    // M3-11: second removeManagedConfiguration with no knowledge dir returns changed === false
    const idemHome = home()
    const lockedPath = join(idemHome, 'enterprise-locked.patch.yml')
    removeManagedConfiguration({ dshHome: idemHome, lockedOverlayPath: lockedPath })
    const secondRemove = removeManagedConfiguration({ dshHome: idemHome, lockedOverlayPath: lockedPath })
    assert.equal(secondRemove.changed, false, 'idempotent removeManagedConfiguration with absent knowledge dir must report changed === false')

    console.log('✓ M3 hardening regressions verified')
  })

  test('Phase 0.1 @dsmatrix/runtime-reconciler: multi-profile bucketed ledgers, shared-asset claims, legacy migration, empty credential filter, atomic write hardening, builtin plugin inserts, launchRequest clientHome, and multi-profile plugin-sync', async () => {
    // 1. Multi-profile bucketed ledgers isolate profile state and protect shared root credentials, skills, and knowledge.
    const multiHome = home()
    for (const profile of ['headless', 'web']) {
      mkdirSync(join(multiHome, 'profiles', profile), { recursive: true })
      writeFileSync(join(multiHome, 'profiles', profile, 'cordis.patch.yml'), TEMPLATE)
      writeFileSync(
        join(multiHome, 'profiles', profile, 'package.json'),
        JSON.stringify({ name: `dsh-profile-${profile}`, dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2),
      )
    }
    const desktopOverlay = join(multiHome, 'desktop-locked.patch.yml')
    const headlessOverlay = join(multiHome, 'headless-locked.patch.yml')
    const webOverlay = join(multiHome, 'web-locked.patch.yml')

    assert.equal(LEDGER_FILE, '.dsmatrix-managed.desktop.json')
    assert.equal(ledgerFileName('headless'), '.dsmatrix-managed.headless.json')
    assert.equal(ledgerFileName('web'), '.dsmatrix-managed.web.json')

    const sharedKnowledge = {
      serverUrl: 'https://server.acme.example',
      credential: 'SHARED_KEY',
      spaces: [{ id: 'sp-shared', slug: 'shared', name: 'Shared', role: 'read' }],
    }
    const sharedSkill = { name: 'shared-skill', files: { 'SKILL.md': '# Shared\n' } }

    applyDesiredState(
      { ...state, credentials: { ...state.credentials, SHARED_KEY: 'sk-shared' }, skills: [sharedSkill], knowledge: sharedKnowledge },
      { dshHome: multiHome, targetProfile: 'desktop', lockedOverlayPath: desktopOverlay, policyPluginAvailable: true },
    )
    applyDesiredState(
      { ...base, revision: 2, credentials: { HEADLESS_KEY: 'sk-h', SHARED_KEY: 'sk-shared' }, skills: [sharedSkill, { name: 'headless-only-skill', files: { 'SKILL.md': '# H\n' } }], knowledge: sharedKnowledge },
      { dshHome: multiHome, targetProfile: 'headless', lockedOverlayPath: headlessOverlay, policyPluginAvailable: true },
    )
    applyDesiredState(
      { ...base, revision: 3, credentials: { WEB_KEY: 'sk-w' } },
      { dshHome: multiHome, targetProfile: 'web', lockedOverlayPath: webOverlay, policyPluginAvailable: true },
    )

    assert.equal(existsSync(join(multiHome, ledgerFileName('desktop'))), true)
    assert.equal(existsSync(join(multiHome, ledgerFileName('headless'))), true)
    assert.equal(existsSync(join(multiHome, ledgerFileName('web'))), true)

    removeManagedConfiguration({ dshHome: multiHome, targetProfile: 'headless', lockedOverlayPath: headlessOverlay })
    assert.equal(existsSync(join(multiHome, ledgerFileName('headless'))), false)
    assert.equal(existsSync(join(multiHome, ledgerFileName('desktop'))), true, 'removing headless ledger must keep desktop ledger')
    assert.equal(existsSync(join(multiHome, ledgerFileName('web'))), true, 'removing headless ledger must keep web ledger')
    const credsAfterHeadlessRemove = read(multiHome, '.credentials.yaml')
    assert.doesNotMatch(credsAfterHeadlessRemove, /HEADLESS_KEY/, 'headless-only credential must be removed')
    assert.match(credsAfterHeadlessRemove, /SHARED_KEY: sk-shared/, 'shared credential held by desktop must survive headless removal')
    assert.match(credsAfterHeadlessRemove, /WEB_KEY: sk-w/, 'web credential must survive headless removal')
    assert.equal(existsSync(join(multiHome, 'skills', 'headless-only-skill')), false, 'headless-only skill must be removed')
    assert.equal(existsSync(join(multiHome, 'skills', 'shared-skill', 'SKILL.md')), true, 'shared skill held by desktop must survive headless removal')
    assert.equal(existsSync(join(multiHome, 'knowledge', '.desired-spaces.json')), true, 'shared knowledge dir held by desktop must survive headless removal')

    // Once desktop also removes managed config, shared credential, shared skill, and knowledge dir are cleaned up.
    removeManagedConfiguration({ dshHome: multiHome, targetProfile: 'desktop', lockedOverlayPath: desktopOverlay })
    assert.equal(existsSync(join(multiHome, 'skills', 'shared-skill')), false)
    assert.equal(existsSync(join(multiHome, 'knowledge')), false)
    assert.doesNotMatch(read(multiHome, '.credentials.yaml'), /SHARED_KEY/)
    assert.match(read(multiHome, '.credentials.yaml'), /WEB_KEY: sk-w/)

    // 2. Legacy desktop ledger (.dsmatrix-managed.json) migrates smoothly and recovers from corruption.
    const legacyHome = home({ credentials: 'version: 1\nrefs:\n  OLD_MANAGED_KEY: old-val\n  PERSONAL_KEY: keep-me\n' })
    writeFileSync(join(legacyHome, LEGACY_LEDGER_FILE), JSON.stringify({
      credentials: ['OLD_MANAGED_KEY'],
      skills: [],
      bundles: [],
      mcps: [],
      requiredPlugins: ['legacy-plugin'],
      seededPlugins: [],
    }, null, 2))
    assert.deepEqual(readManagedRequiredPlugins(legacyHome, 'desktop'), ['legacy-plugin'])
    assert.deepEqual(readManagedRequiredPlugins(legacyHome, 'headless'), [], 'non-desktop profile must not read legacy desktop ledger')
    applyDesiredState({ ...base, credentials: { NEW_KEY: 'new-val' } }, { dshHome: legacyHome, targetProfile: 'desktop', policyPluginAvailable: true })
    assert.equal(existsSync(join(legacyHome, LEGACY_LEDGER_FILE)), false, 'legacy ledger removed after desktop migration')
    assert.equal(existsSync(join(legacyHome, ledgerFileName('desktop'))), true)
    const migratedCreds = read(legacyHome, '.credentials.yaml')
    assert.doesNotMatch(migratedCreds, /OLD_MANAGED_KEY/, 'migrated desktop ledger removes stale managed credential')
    assert.match(migratedCreds, /NEW_KEY: new-val/)
    assert.match(migratedCreds, /PERSONAL_KEY: keep-me/)
    assert.deepEqual(readManagedRequiredPlugins(legacyHome, 'desktop'), ['legacy-plugin'])

    const corruptLegacyHome = home()
    writeFileSync(join(corruptLegacyHome, LEGACY_LEDGER_FILE), '{not-valid-json')
    const corruptRes = applyDesiredState({ ...base, credentials: { RECOVERED_KEY: 'sk-rec' } }, { dshHome: corruptLegacyHome, targetProfile: 'desktop', policyPluginAvailable: true })
    assert.ok(corruptRes.problems.some((p) => p.includes('ledger was corrupted')), 'corrupt legacy ledger should report diagnostic problem')
    assert.equal(existsSync(join(corruptLegacyHome, LEGACY_LEDGER_FILE)), false, 'corrupt legacy ledger must be cleaned up once desktop ledger is rewritten')
    assert.equal(existsSync(join(corruptLegacyHome, ledgerFileName('desktop'))), true)

    // 3. Empty string credentials are filtered out (including skillSubmit/managedCredentials), all-empty does not create .credentials.yaml, and 0o600 is enforced.
    const emptyOnlyHome = home()
    applyDesiredState({ ...base, credentials: { EMPTY_ONLY: '', DSMATRIX_SKILL_TOKEN: '' } }, { dshHome: emptyOnlyHome, targetProfile: 'desktop', policyPluginAvailable: true, serverUrl: 'https://server.acme.example' })
    assert.equal(existsSync(join(emptyOnlyHome, '.credentials.yaml')), false, 'all-empty credentials must not create .credentials.yaml')
    const emptyEntries = managedPatchEntries(
      { ...base, credentials: { GOOD_KEY: 'sk-good', EMPTY_KEY: '', DSMATRIX_SKILL_TOKEN: '' } },
      { policyPluginAvailable: true, serverUrl: 'https://server.acme.example' },
    )
    const wbEmptyRow = emptyEntries.find((row) => row && typeof row === 'object' && row.id === WORKBENCH_PLUGIN_ID)
    assert.deepEqual(wbEmptyRow?.config?.managedCredentials, ['GOOD_KEY'])
    assert.equal(wbEmptyRow?.config?.skillSubmit, undefined, 'empty DSMATRIX_SKILL_TOKEN must not emit skillSubmit config')

    const credHome = home()
    applyDesiredState({ ...base, credentials: { GOOD_KEY: 'sk-good', EMPTY_KEY: '' } }, { dshHome: credHome, targetProfile: 'desktop', policyPluginAvailable: true })
    const credText1 = read(credHome, '.credentials.yaml')
    assert.match(credText1, /GOOD_KEY: sk-good/)
    assert.doesNotMatch(credText1, /EMPTY_KEY/, 'empty credential values must be filtered out before writing .credentials.yaml')
    if (process.platform !== 'win32') {
      chmodSync(join(credHome, '.credentials.yaml'), 0o644)
      const tightened = applyDesiredState({ ...base, credentials: { GOOD_KEY: 'sk-good', EMPTY_KEY: '' } }, { dshHome: credHome, targetProfile: 'desktop', policyPluginAvailable: true })
      assert.equal(tightened.changed, true, 'widened .credentials.yaml permissions must be tightened back to 0o600')
      assert.equal(statSync(join(credHome, '.credentials.yaml')).mode & 0o777, 0o600)
    }
    applyDesiredState({ ...base, revision: 2, credentials: { GOOD_KEY: '' } }, { dshHome: credHome, targetProfile: 'desktop', policyPluginAvailable: true })
    assert.doesNotMatch(read(credHome, '.credentials.yaml'), /GOOD_KEY/, 'clearing a managed credential to empty string removes it from .credentials.yaml')

    // 3b. writeAtomic refuses directory targets on POSIX without moving the directory or leaving temp/backup files.
    const atomicDirTarget = join(credHome, 'dir-conflict')
    mkdirSync(atomicDirTarget, { recursive: true })
    assert.throws(() => writeAtomic(atomicDirTarget, 'hello\n'))
    assert.equal(lstatSync(atomicDirTarget).isDirectory(), true, 'directory target must remain untouched after writeAtomic failure')
    assert.deepEqual(
      readdirSync(credHome).filter((name) => name.includes('.managed.tmp') || name.includes('.managed.bak')),
      [],
      'failed writeAtomic must not leave staging or backup artifacts behind',
    )

    // 4. Builtin plugin absolute-path - insert: deduplication (requires package.json and ignores policy: manual) and real Cordis applyEntryPatches verification.
    const builtinHome = home()
    const builtinClientHome = join(work, 'builtin-client-home')
    const builtinOverlay = join(builtinHome, 'single-locked.patch.yml')
    const builtinState = {
      ...state,
      knowledge: {
        serverUrl: 'https://server.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [{ id: 'sp1', slug: 'handbook', name: 'Handbook', role: 'read' }],
      },
      credentials: { ...state.credentials, DSMATRIX_KB_TOKEN: 'kb-tok-1' },
    }
    const builtinRes = applyDesiredState(builtinState, {
      dshHome: builtinHome,
      targetProfile: 'headless',
      clientHome: builtinClientHome,
      lockedOverlayPath: builtinOverlay,
      builtinPlugins: {
        workbench: '/opt/dsmatrix/workbench-plugin/lib/index.js',
        knowledge: '/opt/dsmatrix/knowledge-plugin/lib/index.js',
        enterpriseHost: '/opt/dsmatrix/enterprise-host/lib/index.js',
      },
    })
    assert.deepEqual(builtinRes.problems, [])
    const singleOverlayRows = parseYaml(readFileSync(builtinOverlay, 'utf8'))
    assert.ok(Array.isArray(singleOverlayRows))
    const insertRow = singleOverlayRows.find((row) => Array.isArray(row?.insert))
    assert.ok(insertRow, 'single locked overlay must contain builtin plugin - insert: row')
    assert.deepEqual(
      insertRow.insert.map((item) => item.id),
      [WORKBENCH_PLUGIN_ID, KNOWLEDGE_PLUGIN_ID, ENTERPRISE_HOST_PLUGIN_ID],
    )

    const includeEntry = join(process.cwd(), 'upstream', 'deepseek-harness', 'packages', 'boot', 'app-boot', 'node_modules', '@deepseek-ai', 'cordis-plugin-include', 'lib', 'index.js')
    assert.ok(existsSync(includeEntry), 'upstream cordis-plugin-include build artifact must exist for real Cordis verification')
    const { applyEntryPatches } = await import(pathToFileURL(includeEntry).href)
    const composed = applyEntryPatches([], singleOverlayRows)
    const wb = composed.data.filter((row) => row.id === WORKBENCH_PLUGIN_ID)
    const kb = composed.data.filter((row) => row.id === KNOWLEDGE_PLUGIN_ID)
    const eh = composed.data.filter((row) => row.id === ENTERPRISE_HOST_PLUGIN_ID)
    assert.equal(wb.length, 1, 'workbench must be inserted exactly once')
    assert.equal(wb[0]?.config?.clientHome, builtinClientHome)
    assert.equal(wb[0]?.config?.enterprise, true)
    assert.equal(kb.length, 1, 'knowledge must be inserted exactly once')
    assert.equal(kb[0]?.disabled, false)
    assert.equal(eh.length, 1)

    // policy: 'manual' and an empty package directory without package.json must NOT suppress builtin knowledge insert.
    const marketKnowledgeDir = join(builtinHome, 'profiles', 'headless', 'node_modules', ...KNOWLEDGE_PACKAGE_NAME.split('/'))
    mkdirSync(marketKnowledgeDir, { recursive: true })
    applyDesiredState(
      { ...builtinState, plugins: { required: [{ name: KNOWLEDGE_PACKAGE_NAME, spec: `${KNOWLEDGE_PACKAGE_NAME}@1.0.0`, policy: 'manual' }] } },
      {
        dshHome: builtinHome,
        targetProfile: 'headless',
        clientHome: builtinClientHome,
        lockedOverlayPath: builtinOverlay,
        builtinPlugins: {
          workbench: '/opt/dsmatrix/workbench-plugin/lib/index.js',
          knowledge: '/opt/dsmatrix/knowledge-plugin/lib/index.js',
          enterpriseHost: '/opt/dsmatrix/enterprise-host/lib/index.js',
        },
      },
    )
    const manualOverlayRows = parseYaml(readFileSync(builtinOverlay, 'utf8'))
    const manualInsert = manualOverlayRows.find((row) => Array.isArray(row?.insert))
    assert.deepEqual(
      manualInsert.insert.map((item) => item.id),
      [WORKBENCH_PLUGIN_ID, KNOWLEDGE_PLUGIN_ID, ENTERPRISE_HOST_PLUGIN_ID],
      'empty directory and policy: manual must not skip builtin knowledge insert',
    )

    // Once package.json exists in market knowledge package, builtin knowledge insert is deduplicated.
    writeFileSync(join(marketKnowledgeDir, 'package.json'), JSON.stringify({ name: KNOWLEDGE_PACKAGE_NAME, version: '1.0.0' }))
    applyDesiredState(builtinState, {
      dshHome: builtinHome,
      targetProfile: 'headless',
      clientHome: builtinClientHome,
      lockedOverlayPath: builtinOverlay,
      builtinPlugins: {
        workbench: '/opt/dsmatrix/workbench-plugin/lib/index.js',
        knowledge: '/opt/dsmatrix/knowledge-plugin/lib/index.js',
        enterpriseHost: '/opt/dsmatrix/enterprise-host/lib/index.js',
      },
    })
    const dedupOverlayRows = parseYaml(readFileSync(builtinOverlay, 'utf8'))
    const dedupInsert = dedupOverlayRows.find((row) => Array.isArray(row?.insert))
    assert.deepEqual(
      dedupInsert.insert.map((item) => item.id),
      [WORKBENCH_PLUGIN_ID, ENTERPRISE_HOST_PLUGIN_ID],
      'installed market knowledge package with package.json must deduplicate builtin knowledge insert',
    )

    // 4b. controller.launchRequest() passes clientHome into ManagedBootRequest.
    const launchClientHome = join(work, 'launch-client-home')
    const launchManagedDir = join(work, 'launch-managed-dir')
    mkdirSync(launchClientHome, { recursive: true })
    mkdirSync(launchManagedDir, { recursive: true })
    writeFileSync(join(launchManagedDir, 'managed.json'), JSON.stringify(base))
    const launchCtrl = createEnterpriseController({
      clientHome: launchClientHome,
      managedDir: launchManagedDir,
      clientVersion: '2.2.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true }),
      dshVersion: () => undefined,
      log: () => {},
    })
    assert.deepEqual(await launchCtrl.prepare(false), { kind: 'ready' })
    const launchReqJson = launchCtrl.launchRequest()
    assert.ok(launchReqJson !== undefined, 'active file-mode controller must produce launchRequest')
    assert.equal(JSON.parse(launchReqJson).clientHome, launchClientHome, 'launchRequest must include clientHome')
    launchCtrl.stop()

    // 5. Multi-profile plugin-sync uses --profile <targetProfile> across headless and web and isolates bucketed ledgers.
    const syncHome = home()
    for (const prof of ['headless', 'web']) {
      mkdirSync(join(syncHome, 'profiles', prof), { recursive: true })
      writeFileSync(
        join(syncHome, 'profiles', prof, 'package.json'),
        JSON.stringify({ name: `dsh-profile-${prof}`, dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2),
      )
    }
    const invokedArgs = []
    const makeFakeRunner = (profile) => async (args) => {
      invokedArgs.push(args)
      const manifestFile = join(syncHome, 'profiles', profile, 'package.json')
      const m = JSON.parse(readFileSync(manifestFile, 'utf8'))
      if (args.includes('add')) {
        const spec = args[args.indexOf('add') + 1]
        const name = spec.split('@')[0]
        m.dependencies[name] = '1.0.0'
        if (!m.dsh.profile.bundles.includes(name)) m.dsh.profile.bundles.push(name)
        writeFileSync(manifestFile, JSON.stringify(m, null, 2))
        mkdirSync(join(syncHome, 'profiles', profile, 'node_modules', name), { recursive: true })
        writeFileSync(join(syncHome, 'profiles', profile, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
      } else if (args.includes('remove')) {
        const name = args[args.indexOf('remove') + 1]
        Reflect.deleteProperty(m.dependencies, name)
        m.dsh.profile.bundles = m.dsh.profile.bundles.filter((b) => b !== name)
        writeFileSync(manifestFile, JSON.stringify(m, null, 2))
        rmSync(join(syncHome, 'profiles', profile, 'node_modules', name), { recursive: true, force: true })
      }
      return { ok: true, output: '' }
    }
    const headlessSyncProblems = await syncManagedPlugins(
      { ...base, plugins: { required: [{ name: 'pkg-h', spec: 'pkg-h@1.0.0' }] } },
      syncHome,
      makeFakeRunner('headless'),
      { targetProfile: 'headless' },
    )
    const webSyncProblems = await syncManagedPlugins(
      { ...base, plugins: { required: [{ name: 'pkg-w', spec: 'pkg-w@1.0.0' }] } },
      syncHome,
      makeFakeRunner('web'),
      { targetProfile: 'web' },
    )
    assert.deepEqual(headlessSyncProblems, [])
    assert.deepEqual(webSyncProblems, [])
    assert.deepEqual(invokedArgs, [
      ['plugin', '--profile', 'headless', 'add', 'pkg-h@1.0.0'],
      ['plugin', '--profile', 'web', 'add', 'pkg-w@1.0.0'],
    ])
    assert.deepEqual(readManagedRequiredPlugins(syncHome, 'headless'), ['pkg-h'])
    assert.deepEqual(readManagedRequiredPlugins(syncHome, 'web'), ['pkg-w'])
    assert.deepEqual(readManagedRequiredPlugins(syncHome, 'desktop'), [])
    assert.deepEqual([...readLocalInstalledPlugins(syncHome, 'headless').keys()], ['pkg-h'])
    assert.deepEqual([...readLocalInstalledPlugins(syncHome, 'web').keys()], ['pkg-w'])
    assert.equal(planPluginSync({ ...base, plugins: { required: [{ name: 'pkg-h', spec: 'pkg-h@1.0.0' }] } }, syncHome, 'headless').install.length, 0)

    const removeHeadlessProblems = await removeManagedPlugins(syncHome, makeFakeRunner('headless'), { targetProfile: 'headless' })
    assert.deepEqual(removeHeadlessProblems, [])
    assert.deepEqual(readManagedRequiredPlugins(syncHome, 'headless'), [])
    assert.deepEqual(readManagedRequiredPlugins(syncHome, 'web'), ['pkg-w'], 'removing headless plugins must keep web plugins intact')

    console.log('✓ Phase 0.1 @dsmatrix/runtime-reconciler multi-profile suite verified')
  })

  test('Phase 1 targetProfile: headless re-enables credentials/auth, inserts 6 headless packages, enforces ptc & knowledge onDemandOnly, and mounts enterprise-host', () => {
    const hDir = join(work, 'headless-profile-test')
    mkdirSync(join(hDir, 'profiles', 'headless'), { recursive: true })
    writeFileSync(join(hDir, 'profiles', 'headless', 'cordis.patch.yml'), TEMPLATE)
    writeFileSync(
      join(hDir, 'profiles', 'headless', 'package.json'),
      JSON.stringify({ name: 'dsh-profile-headless', dependencies: {}, dsh: { profile: { bundles: [] } } }, null, 2),
    )
    const state = {
      ...base,
      telemetry: { enabled: true, endpoint: 'http://127.0.0.1:9999/events', batchSize: 20 },
      knowledge: { spaces: [{ id: 'sp-h', slug: 'specs', name: 'Specs', role: 'read', spaceType: 'tenant' }] },
      security: {
        profile: 'strict',
        dlp: { enabled: true, excludePublicExamples: true, ignorePatterns: ['foo-test'] },
      },
    }
    const entries = managedPatchEntries(state, {
      targetProfile: 'headless',
      dshHome: hDir,
      policyPluginAvailable: true,
      builtinPlugins: {
        workbench: join(work, 'fake-workbench'),
        enterpriseHost: join(work, 'fake-enterprise-host'),
        knowledge: join(work, 'fake-knowledge'),
      },
      serverUrl: 'http://127.0.0.1:9999',
      kbPreloadFiles: false,
      enterpriseHostConfig: { telemetry: { enabled: true, endpoint: 'http://127.0.0.1:9999/events' } },
    })
    assert.deepEqual(entries.find(e => e && e.id === 'credentials'), { id: 'credentials', disabled: false })
    assert.deepEqual(entries.find(e => e && e.id === 'authorization'), { id: 'authorization', disabled: false })
    const inserted = entries.flatMap(e => (e && Array.isArray(e.insert) ? e.insert : []))
    for (const id of [
      'mcp-manager',
      'headless-tool-present',
      'headless-deliverable-file-references',
      'headless-office-kit',
      'headless-tool-document',
      'headless-skill-office',
    ]) {
      assert.ok(inserted.some(row => row.id === id), `headless overlay must insert ${id}`)
    }
    assert.equal(inserted.find(row => row.id === 'headless-office-kit')?.config?.outputDirectory, join(hDir, 'office-kit', 'outputs'))
    assert.equal(inserted.find(row => row.id === 'headless-skill-office')?.config?.pythonEnvironment, 'user')
    assert.equal(entries.find(e => e && e.id === KNOWLEDGE_PLUGIN_ID)?.config?.onDemandOnly, true)
    const hostCfg = entries.find(e => e && e.id === ENTERPRISE_HOST_PLUGIN_ID)?.config
    assert.equal(hostCfg?.telemetry?.enabled, true)
    assert.equal(hostCfg?.telemetry?.dlp?.action, 'redact')
    assert.equal(hostCfg?.telemetry?.dlp?.excludePublicExamples, true)
    assert.deepEqual(hostCfg?.telemetry?.dlp?.ignorePatterns, ['foo-test'])
    assert.equal(entries.find(e => e && e.id === 'ptc-runtime')?.config?.disableNodeApi, true)
    const denied = entries.find(e => e && e.id === WORKBENCH_PLUGIN_ID)?.config?.deny ?? []
    for (const tool of ['ask_user_question', 'plugin_manager', 'plugin_market']) {
      assert.ok(denied.includes(tool), `headless must deny ${tool} by default`)
    }
    // Verify applyDesiredState places mcp-manager + all 5 headless packages inside enterprise-locked.patch.yml.
    const lockedPath = join(hDir, 'enterprise-locked.patch.yml')
    const applyRes = applyDesiredState(state, {
      targetProfile: 'headless',
      dshHome: hDir,
      lockedOverlayPath: lockedPath,
      policyPluginAvailable: true,
      builtinPlugins: {
        workbench: join(work, 'fake-workbench'),
        enterpriseHost: join(work, 'fake-enterprise-host'),
        knowledge: join(work, 'fake-knowledge'),
      },
      serverUrl: 'http://127.0.0.1:9999',
      kbPreloadFiles: false,
      enterpriseHostConfig: { telemetry: { enabled: true, endpoint: 'http://127.0.0.1:9999/events' } },
    })
    assert.deepEqual(applyRes.problems, [])
    const lockedText = readFileSync(lockedPath, 'utf8')
    const writableText = readFileSync(join(hDir, 'profiles', 'headless', 'cordis.patch.yml'), 'utf8')
    for (const id of [
      'mcp-manager',
      'headless-tool-present',
      'headless-deliverable-file-references',
      'headless-office-kit',
      'headless-tool-document',
      'headless-skill-office',
    ]) {
      assert.ok(lockedText.includes(id), `enterprise-locked.patch.yml must include ${id}`)
      assert.equal(writableText.includes(id), false, `writable cordis.patch.yml must not hold ${id}`)
    }
    const preloadEntries = managedPatchEntries(state, {
      targetProfile: 'headless',
      dshHome: hDir,
      builtinPlugins: { knowledge: join(work, 'fake-knowledge') },
      serverUrl: 'http://127.0.0.1:9999',
      kbPreloadFiles: true,
    })
    assert.equal(preloadEntries.find(e => e && e.id === KNOWLEDGE_PLUGIN_ID)?.config?.onDemandOnly, false)
    assert.equal(ledgerFileName('headless'), '.dsmatrix-managed.headless.json')
    assert.equal(ledgerFileName('desktop'), '.dsmatrix-managed.desktop.json')
    assert.equal(ledgerFileName('web'), '.dsmatrix-managed.web.json')
    console.log('✓ Phase 1 headless managedPatchEntries verified')
  })

  test('Phase 2 web profile overlay locks auth/schedule/ptc-runtime and reconciles preferences', () => {
    const wDir = join(work, 'web-profile-dsh')
    mkdirSync(join(wDir, 'profiles', 'web'), { recursive: true })
    const webState = {
      ...base,
      revision: 15,
      preferences: {
        manualPlugins: ['@acme/plugin-helper'],
        defaultModel: { provider: 'corp', model: 'deepseek-chat' },
        uiPrefs: { theme: 'dark', sidebarCompact: true },
        updatedAt: new Date().toISOString(),
      },
    }
    const lockedPath = join(wDir, 'enterprise-locked.patch.yml')
    const res = applyDesiredState(webState, {
      targetProfile: 'web',
      dshHome: wDir,
      lockedOverlayPath: lockedPath,
      policyPluginAvailable: true,
      webManaged: true,
      personalScheduleEnabled: false,
      builtinPlugins: {
        workbench: join(work, 'fake-workbench'),
        enterpriseHost: join(work, 'fake-enterprise-host'),
      },
      serverUrl: 'http://127.0.0.1:9999',
      enterpriseHostConfig: {
        auth: { enabled: true, mode: 'proxy-ticket', expectedWorkspaceId: 'ws-test' },
      },
    })
    assert.deepEqual(res.problems, [])
    const lockedText = readFileSync(lockedPath, 'utf8')
    assert.ok(lockedText.includes('authentication-token'), 'web locked overlay must disable authentication-token')
    assert.ok(lockedText.includes('schedule'), 'web locked overlay must disable schedule when personalScheduleEnabled=false')
    assert.ok(lockedText.includes('disableNodeApi: true'), 'webManaged must set ptc-runtime disableNodeApi=true')
    const entries = managedPatchEntries(webState, {
      targetProfile: 'web',
      dshHome: wDir,
      webManaged: true,
      personalScheduleEnabled: false,
      builtinPlugins: {
        workbench: join(work, 'fake-workbench'),
        enterpriseHost: join(work, 'fake-enterprise-host'),
      },
      serverUrl: 'http://127.0.0.1:9999',
    })
    const denied = entries.find(e => e && e.id === WORKBENCH_PLUGIN_ID)?.config?.deny ?? []
    assert.ok(denied.includes('plugin_manager') && denied.includes('plugin_market') && denied.includes('schedule_create') && denied.includes('schedule_edit'))
    assert.equal(entries.find(e => e && e.id === WORKBENCH_PLUGIN_ID)?.config?.webManaged, true)
    const prefsFile = join(wDir, '.dsmatrix-preferences.web.json')
    assert.ok(existsSync(prefsFile), 'reconcile must persist DesiredState.preferences to .dsmatrix-preferences.web.json')
    const persisted = JSON.parse(readFileSync(prefsFile, 'utf8'))
    assert.deepEqual(persisted.manualPlugins, ['@acme/plugin-helper'])
    assert.equal(persisted.uiPrefs.theme, 'dark')
    console.log('✓ Phase 2 web profile overlay and preferences reconciliation verified')
  })

  test('Phase 3 reconciler: effectiveCuaMode, virtual desktop cua-driver-mcp insert, desktop cua-animations, schedule lock-off, and remoteApproval config', async () => {
    const vdDir = join(work, 'phase3-vd-dsh')
    mkdirSync(join(vdDir, 'profiles', 'web'), { recursive: true })
    mkdirSync(join(vdDir, 'profiles', 'desktop'), { recursive: true })

    // 1. CUA disabled appends cua-driver-mcp to denyMcp and disables ui-cua + cua-runtime.
    const disabledEntries = managedPatchEntries({ ...base, cua: { disabled: true, mode: 'disabled' } }, {
      targetProfile: 'web',
      dshHome: vdDir,
      builtinPlugins: { workbench: '/opt/wb', enterpriseHost: '/opt/eh' },
      virtualDesktopCua: { cuaDriverMcpEntry: '/opt/cua-driver-mcp' },
    })
    assert.deepEqual(disabledEntries.find((e) => e?.id === 'ui-cua'), { id: 'ui-cua', disabled: true })
    assert.deepEqual(disabledEntries.find((e) => e?.id === 'cua-runtime'), { id: 'cua-runtime', disabled: true })
    const denyMcp = disabledEntries.find((e) => e?.id === WORKBENCH_PLUGIN_ID)?.config?.denyMcp ?? []
    assert.ok(denyMcp.some((m) => m.server === 'cua-driver-mcp'), 'disabled CUA must deny cua-driver-mcp server')
    assert.equal(disabledEntries.flatMap((e) => Array.isArray(e?.insert) ? e.insert : []).some((r) => r.id === CUA_DRIVER_MCP_ID), false)

    // 2. Virtual desktop with approval-required inserts @deepseek-ai/dsh-computer-use + cua-driver-mcp with absolute /usr/local/bin/cua-driver.
    const vdEntries = managedPatchEntries({ ...base, cua: { mode: 'approval-required' }, schedule: { personalEnabled: false } }, {
      targetProfile: 'web',
      dshHome: vdDir,
      webManaged: true,
      builtinPlugins: { workbench: '/opt/wb', enterpriseHost: '/opt/eh' },
      virtualDesktopCua: {
        driverCommand: '/usr/local/bin/cua-driver',
        cuaDriverMcpEntry: '/opt/cua-driver-mcp/lib/index.js',
      },
      remoteApprovalConfig: { deviceId: 'dev-vd-1' },
    })
    const vdInserted = vdEntries.flatMap((e) => Array.isArray(e?.insert) ? e.insert : [])
    const cuaRow = vdInserted.find((r) => r.id === CUA_COMPUTER_USE_ID)
    const driverRow = vdInserted.find((r) => r.id === CUA_DRIVER_MCP_ID)
    assert.equal(cuaRow?.name, '@deepseek-ai/dsh-computer-use')
    assert.equal(driverRow?.config?.command, '/usr/local/bin/cua-driver')
    assert.deepEqual(driverRow?.config?.args, ['mcp'])
    const ehRow = vdEntries.find((e) => e?.id === ENTERPRISE_HOST_PLUGIN_ID)
    assert.equal(ehRow?.config?.remoteApproval?.cuaMode, 'approval-required')
    assert.equal(ehRow?.config?.remoteApproval?.deviceId, 'dev-vd-1')
    assert.deepEqual(vdEntries.find((e) => e?.id === 'schedule'), { id: 'schedule', disabled: true })
    assert.deepEqual(vdEntries.find((e) => e?.id === 'ui-schedule'), { id: 'ui-schedule', disabled: true })

    // 3. Desktop with enterpriseHostAvailable + forceCuaApprovalRequired + enableCuaAnimations forwards through applyDesiredState.
    const deskLocked = join(vdDir, 'desktop-locked.patch.yml')
    const deskRes = applyDesiredState({ ...base, cua: { mode: 'enabled' }, schedule: { personalEnabled: false } }, {
      targetProfile: 'desktop',
      dshHome: vdDir,
      lockedOverlayPath: deskLocked,
      policyPluginAvailable: true,
      enterpriseHostAvailable: true,
      forceCuaApprovalRequired: true,
      enableCuaAnimations: true,
      remoteApprovalConfig: { enabled: true },
    })
    assert.deepEqual(deskRes.problems, [])
    const deskLockedRows = parseYaml(readFileSync(deskLocked, 'utf8'))
    assert.deepEqual(deskLockedRows.find((r) => r?.id === CUA_ANIMATIONS_ID), { id: CUA_ANIMATIONS_ID, disabled: false })
    assert.deepEqual(deskLockedRows.find((r) => r?.id === 'ui-cua'), { id: 'ui-cua', config: { blockAnimations: false, blockSystemInput: true } })
    const deskEh = deskLockedRows.find((r) => r?.id === ENTERPRISE_HOST_PLUGIN_ID)
    assert.equal(deskEh?.config?.remoteApproval?.cuaMode, 'approval-required')
    assert.deepEqual(deskLockedRows.find((r) => r?.id === 'schedule'), { id: 'schedule', disabled: true })
    assert.ok(LOCKED_PATCH_IDS.has(CUA_COMPUTER_USE_ID) && LOCKED_PATCH_IDS.has(CUA_DRIVER_MCP_ID) && LOCKED_PATCH_IDS.has(CUA_ANIMATIONS_ID))

    // 3b. Desktop CUA enabled without enableCuaAnimations still locks ui-cua blockSystemInput to true.
    const deskDefaultCuaEntries = managedPatchEntries({ ...base, cua: { mode: 'enabled' } }, {
      targetProfile: 'desktop',
      dshHome: vdDir,
      policyPluginAvailable: true,
    })
    assert.deepEqual(deskDefaultCuaEntries.find((r) => r?.id === 'ui-cua'), { id: 'ui-cua', config: { blockSystemInput: true } })
    assert.equal(deskDefaultCuaEntries.find((r) => r?.id === CUA_ANIMATIONS_ID), undefined)

    // 3c. Auxiliary model rows are locked, follow primary / clear default deepseek candidates, and match upstream schemas.
    for (const auxId of AUXILIARY_MODEL_PATCH_IDS) {
      assert.ok(LOCKED_PATCH_IDS.has(auxId), `LOCKED_PATCH_IDS must contain ${auxId}`)
    }
    const auxRootRow = deskDefaultCuaEntries.find((r) => r?.id === 'auxiliary-model')
    assert.deepEqual(auxRootRow, { id: 'auxiliary-model', config: { model: 'automatic', candidates: [] } })
    for (const slotId of AUXILIARY_MODEL_PATCH_IDS.slice(1)) {
      assert.deepEqual(deskDefaultCuaEntries.find((r) => r?.id === slotId), { id: slotId, config: { model: 'primary' } })
    }
    const auxMod = await import(pathToFileURL(join(process.cwd(), 'upstream/deepseek-harness/packages/llm/auxiliary-model/lib/index.js')).href)
    const auxSlotMod = await import(pathToFileURL(join(process.cwd(), 'upstream/deepseek-harness/packages/llm/auxiliary-model/lib/slot.js')).href)
    const validatedAuxRoot = auxMod.AuxiliaryModel.Config(auxRootRow.config)
    assert.equal(validatedAuxRoot.model.get(), 'automatic')
    assert.deepEqual(validatedAuxRoot.candidates, [])
    for (const slotId of AUXILIARY_MODEL_PATCH_IDS.slice(1)) {
      const slotRow = deskDefaultCuaEntries.find((r) => r?.id === slotId)
      const validatedSlot = auxSlotMod.Config(slotRow.config)
      assert.equal(validatedSlot.model.get(), 'primary')
    }

    // 4. Fail-closed downgrade: approval-required without enterpriseHostPlugin must disable CUA and report problem.
    const noHostLocked = join(vdDir, 'no-host-locked.patch.yml')
    const noHostRes = applyDesiredState({ ...base, cua: { mode: 'approval-required' } }, {
      targetProfile: 'desktop',
      dshHome: vdDir,
      lockedOverlayPath: noHostLocked,
      policyPluginAvailable: true,
      enterpriseHostAvailable: false,
    })
    assert.ok(noHostRes.problems.length > 0, 'approval-required without enterpriseHostPlugin must record a fail-closed problem')
    const noHostRows = parseYaml(readFileSync(noHostLocked, 'utf8'))
    assert.deepEqual(noHostRows.find((r) => r?.id === 'ui-cua'), { id: 'ui-cua', disabled: true })
    assert.deepEqual(noHostRows.find((r) => r?.id === 'cua-runtime'), { id: 'cua-runtime', disabled: true })

    // 5. virtualDesktopCua.browserUseEntries IDs stay locked inside the locked overlay & workbench lockedIds.
    const vdLockedPath = join(vdDir, 'vd-browser-locked.patch.yml')
    const vdBrowserRes = applyDesiredState({ ...base, cua: { mode: 'approval-required' } }, {
      targetProfile: 'web',
      dshHome: vdDir,
      lockedOverlayPath: vdLockedPath,
      builtinPlugins: { workbench: '/opt/wb', enterpriseHost: '/opt/eh' },
      virtualDesktopCua: {
        cuaDriverMcpEntry: '/opt/cua-driver-mcp/lib/index.js',
        browserUseEntries: [{ id: 'vd-browser-use', entry: '@deepseek-ai/dsh-browser-use' }],
      },
    })
    assert.deepEqual(vdBrowserRes.problems, [])
    const vdLockedRows = parseYaml(readFileSync(vdLockedPath, 'utf8'))
    const vdLockedInserted = vdLockedRows.flatMap((r) => (Array.isArray(r?.insert) ? r.insert : []))
    assert.ok(vdLockedInserted.some((r) => r.id === 'vd-browser-use'), 'browserUseEntries must land in locked overlay')
    const wbLockedIds = vdLockedRows.find((r) => r?.id === WORKBENCH_PLUGIN_ID)?.config?.lockedIds ?? []
    assert.ok(wbLockedIds.includes('vd-browser-use'), 'browserUseEntries IDs must be included in workbench lockedIds')
    console.log('✓ Phase 3 reconciler CUA modes, fail-closed downgrade, virtual desktop insert, schedule lock-off, and remoteApproval config verified')
  })

  test('Protocol v17 reconciler: zero-space knowledge cold start with creationPolicy enables plugin and cleans up when revoked', () => {
    const kbZeroHome = join(work, 'kb-v17-zero-space')
    mkdirSync(join(kbZeroHome, 'profiles', 'desktop'), { recursive: true })
    const lockedPath = join(kbZeroHome, 'enterprise-locked.patch.yml')
    const res1 = applyDesiredState({
      ...base,
      revision: 1,
      credentials: { DSMATRIX_KB_TOKEN: 'kb-dsmatrix-zero' },
      knowledge: {
        serverUrl: 'https://dsh.acme.example',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [],
        creationPolicy: {
          enabled: true,
          allowedSpaceTypes: ['project'],
          crossDeptAllowed: false,
          maxSpacesPerCreator: 5,
          createdCount: 0,
        },
      },
    }, {
      targetProfile: 'desktop',
      dshHome: kbZeroHome,
      lockedOverlayPath: lockedPath,
      policyPluginAvailable: true,
      builtinPlugins: { workbench: '/opt/wb', knowledge: '/opt/kb' },
    })
    assert.deepEqual(res1.problems, [])
    const lockedRows1 = parseYaml(readFileSync(lockedPath, 'utf8'))
    const kbRow1 = lockedRows1.find(r => r?.id === 'dsmatrix-knowledge')
    assert.equal(kbRow1?.disabled, false, 'knowledge plugin must be enabled when creationPolicy.enabled is true even with zero spaces')
    const desiredJson = JSON.parse(readFileSync(join(kbZeroHome, 'knowledge', '.desired-spaces.json'), 'utf8'))
    assert.deepEqual(desiredJson.spaces, [])
    assert.deepEqual(desiredJson.creationPolicy, {
      enabled: true,
      allowedSpaceTypes: ['project'],
      crossDeptAllowed: false,
      maxSpacesPerCreator: 5,
      createdCount: 0,
    })

    // Revoking knowledge removes directory and disables plugin.
    const res2 = applyDesiredState({ ...base, revision: 2 }, {
      targetProfile: 'desktop',
      dshHome: kbZeroHome,
      lockedOverlayPath: lockedPath,
      policyPluginAvailable: true,
      builtinPlugins: { workbench: '/opt/wb', knowledge: '/opt/kb' },
    })
    assert.deepEqual(res2.problems, [])
    const lockedRows2 = parseYaml(readFileSync(lockedPath, 'utf8'))
    const kbRow2 = lockedRows2.find(r => r?.id === 'dsmatrix-knowledge')
    assert.equal(kbRow2?.disabled, true, 'knowledge plugin must be disabled when knowledge section is removed')
    assert.equal(existsSync(join(kbZeroHome, 'knowledge')), false, 'knowledge directory must be removed when revoked')
  })

  test('Managed web user home locks working-directory and workspace-controller against real upstream schemas', async () => {
    const webHomeDir = join(work, 'web-managed-home-lock')
    const userHomeDir = join(webHomeDir, 'home')
    mkdirSync(join(webHomeDir, 'profiles', 'web'), { recursive: true })
    mkdirSync(userHomeDir, { recursive: true })
    const lockedPath = join(webHomeDir, 'enterprise-locked.patch.yml')
    const res = applyDesiredState(base, {
      targetProfile: 'web',
      webManaged: true,
      webUserHomeDir: userHomeDir,
      dshHome: webHomeDir,
      lockedOverlayPath: lockedPath,
      policyPluginAvailable: true,
      builtinPlugins: { workbench: '/opt/wb' },
    })
    assert.deepEqual(res.problems, [])
    const lockedRows = parseYaml(readFileSync(lockedPath, 'utf8'))
    const wdRow = lockedRows.find((r) => r?.id === 'working-directory')
    const wcRow = lockedRows.find((r) => r?.id === 'workspace-controller')
    assert.deepEqual(wdRow, { id: 'working-directory', disabled: false, config: { defaultDirectory: userHomeDir } })
    assert.deepEqual(wcRow, { id: 'workspace-controller', disabled: false, config: { documentsDirectory: join(userHomeDir, 'Documents') } })
    const wbLockedIds = lockedRows.find((r) => r?.id === WORKBENCH_PLUGIN_ID)?.config?.lockedIds ?? []
    assert.ok(wbLockedIds.includes('working-directory'), 'workbench lockedIds must lock working-directory in webManaged mode')
    assert.ok(wbLockedIds.includes('workspace-controller'), 'workbench lockedIds must lock workspace-controller in webManaged mode')

    // POSIX container paths preserve forward slashes regardless of host OS.
    const posixEntries = managedPatchEntries(base, {
      targetProfile: 'web',
      webManaged: true,
      webUserHomeDir: '/data/workspace/home',
      dshHome: webHomeDir,
      policyPluginAvailable: true,
    })
    assert.deepEqual(posixEntries.find((r) => r?.id === 'working-directory'), {
      id: 'working-directory',
      disabled: false,
      config: { defaultDirectory: '/data/workspace/home' },
    })
    assert.deepEqual(posixEntries.find((r) => r?.id === 'workspace-controller'), {
      id: 'workspace-controller',
      disabled: false,
      config: { documentsDirectory: '/data/workspace/home/Documents' },
    })

    // Relative webUserHomeDir must be rejected explicitly.
    assert.throws(
      () => managedPatchEntries(base, {
        targetProfile: 'web',
        webManaged: true,
        webUserHomeDir: './relative-home',
        dshHome: webHomeDir,
        policyPluginAvailable: true,
      }),
      /webUserHomeDir must be an absolute path/u,
    )

    // Validate emitted configs against real compiled upstream Schemastery schemas.
    const wdMod = await import(pathToFileURL(join(process.cwd(), 'upstream/deepseek-harness/packages/session/working-directory/lib/index.js')).href)
    const wcMod = await import(pathToFileURL(join(process.cwd(), 'upstream/deepseek-harness/packages/api/workspace-controller/lib/index.js')).href)
    assert.equal(wdMod.WorkingDirectoryService.Config(wdRow.config).defaultDirectory, userHomeDir)
    assert.equal(wcMod.WorkspaceController.Config(wcRow.config).documentsDirectory, join(userHomeDir, 'Documents'))

    // Non-webManaged and desktop profiles must not emit or lock working-directory / workspace-controller.
    const cliEntries = managedPatchEntries(base, {
      targetProfile: 'web',
      webManaged: false,
      webUserHomeDir: userHomeDir,
      dshHome: webHomeDir,
      policyPluginAvailable: true,
    })
    assert.equal(cliEntries.find((r) => r?.id === 'working-directory'), undefined)
    assert.equal(cliEntries.find((r) => r?.id === 'workspace-controller'), undefined)
    const deskEntries = managedPatchEntries(base, {
      targetProfile: 'desktop',
      webManaged: true,
      webUserHomeDir: userHomeDir,
      dshHome: webHomeDir,
      policyPluginAvailable: true,
    })
    assert.equal(deskEntries.find((r) => r?.id === 'working-directory'), undefined)
    assert.equal(deskEntries.find((r) => r?.id === 'workspace-controller'), undefined)
    assert.equal(LOCKED_PATCH_IDS.has('working-directory'), false)
    assert.equal(LOCKED_PATCH_IDS.has('workspace-controller'), false)
  })

  test('cloud-desktop DPAPI device key decryption recovery & interactive signIn rotation', async () => {
    const vdiWork = join(work, 'vdi-dpapi-recovery')
    mkdirSync(vdiWork, { recursive: true })
    const org = generateOrganizationKey()

    let enrollCalls = 0
    const enrolledPublicKeys = []
    const stubServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const bodyText = Buffer.concat(chunks).toString('utf8')
      if (url.pathname === API.token && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'at-vdi',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'rt-vdi-new',
          user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        }))
        return
      }
      if (url.pathname === API.devices && req.method === 'POST') {
        enrollCalls += 1
        const parsed = JSON.parse(bodyText)
        enrolledPublicKeys.push(parsed.publicKey)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ deviceId: `dev_vdi_${String(enrollCalls)}` }))
        return
      }
      if (url.pathname === API.desiredState && req.method === 'GET') {
        const doc = signDocument({
          schema: 'dsmatrix/desired-state',
          version: 1,
          revision: 1,
          issuedAt: new Date().toISOString(),
          organization: { id: 'vdi-org', name: 'VDI Org' },
        }, org.privateKeyPem)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(doc))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve))

    try {
      const addr = stubServer.address()
      const serverOrigin = `http://127.0.0.1:${String(addr.port)}`
      const enrollment = {
        schema: 'dsmatrix/enrollment',
        version: 1,
        server: serverOrigin,
        organization: { id: 'vdi-org', name: 'VDI Org' },
        keys: [org.record],
      }
      const oldKp = generateKeyPairSync('ed25519')
      const staleDeviceJson = JSON.stringify({
        server: serverOrigin,
        deviceId: 'dev_old_vm',
        publicKey: oldKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        privateKey: 'OLD_VM_DPAPI_CIPHERTEXT',
      }, null, 2) + '\n'

      // 1. DPAPI service is available (isAvailable() === true + round-trip probe ok) while old device.json fails decryption -> DeviceKeyDecryptionError & recoverable blocked readiness.
      const clientA = join(vdiWork, 'client-a')
      const entA = join(clientA, 'enterprise')
      const managedA = join(vdiWork, 'managed-a')
      mkdirSync(entA, { recursive: true })
      mkdirSync(managedA, { recursive: true })
      writeFileSync(join(entA, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entA, 'device.json'), staleDeviceJson)
      writeFileSync(join(entA, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))

      const availableCodec = {
        encrypted: true,
        isAvailable: () => true,
        seal: (plain) => `NEW:${plain}`,
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') {
            throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
          }
          if (sealed === 'NEW_DPAPI_SESSION') return 'rt-vdi-old'
          if (sealed.startsWith('NEW:')) return sealed.slice(4)
          throw new Error('unexpected ciphertext')
        },
      }
      const sessA = new ServerSession({
        enrollment,
        home: entA,
        secrets: availableCodec,
        openBrowser: async () => {},
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await assert.rejects(
        () => sessA.fetchDesiredState(),
        (err) => err instanceof DeviceKeyDecryptionError && err instanceof CredentialEncryptionError,
        'undecryptable device.json under healthy OS encryption must throw DeviceKeyDecryptionError (subclass of CredentialEncryptionError)',
      )
      assert.equal(readFileSync(join(entA, 'device.json'), 'utf8'), staleDeviceJson, 'fetchDesiredState must not silently overwrite device.json')

      const ctrlA = createEnterpriseController({
        clientHome: clientA,
        managedDir: managedA,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: async () => {},
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const blocked = await ctrlA.prepare(false)
        assert.equal(blocked.kind, 'blocked')
        assert.equal(blocked.recoverableDeviceKey, true)
        assert.equal(blocked.title, '本地设备凭据已失效')

        ctrlA.resetLocalCredentials()
        assert.equal(existsSync(join(entA, 'device.json')), false, 'resetLocalCredentials must remove device.json')
        assert.equal(existsSync(join(entA, 'session.json')), false, 'resetLocalCredentials must remove session.json')
        assert.equal(existsSync(join(entA, 'enrollment.json')), true, 'resetLocalCredentials must keep enrollment.json')

        const afterReset = await ctrlA.prepare(false)
        assert.equal(afterReset.kind, 'sign-in', 'prepare(false) must request sign-in after resetLocalCredentials')
      } finally {
        ctrlA.stop()
      }

      // 2. OS encryption service genuinely unavailable (isAvailable() === false), missing isAvailable, or locked keyring probe failure -> non-recoverable fail-closed CredentialEncryptionError.
      const clientB = join(vdiWork, 'client-b')
      const entB = join(clientB, 'enterprise')
      const managedB = join(vdiWork, 'managed-b')
      mkdirSync(entB, { recursive: true })
      mkdirSync(managedB, { recursive: true })
      writeFileSync(join(entB, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entB, 'device.json'), staleDeviceJson)
      writeFileSync(join(entB, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const unavailableCodec = {
        encrypted: true,
        isAvailable: () => false,
        seal: (plain) => `NEW:${plain}`,
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') throw new Error('DPAPI service stopped')
          return 'rt-vdi-old'
        },
      }
      const ctrlB = createEnterpriseController({
        clientHome: clientB,
        managedDir: managedB,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => unavailableCodec,
        openBrowser: async () => {},
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const blocked = await ctrlB.prepare(false)
        assert.equal(blocked.kind, 'blocked')
        assert.equal(blocked.recoverableDeviceKey, undefined)
        assert.equal(blocked.title, '凭据加密服务不可用')
      } finally {
        ctrlB.stop()
      }

      // 2b. SecretCodec without isAvailable OR whose seal/open probe fails (e.g. locked Linux keyring) must fail closed.
      const noProbeCodec = {
        encrypted: true,
        seal: (plain) => `NEW:${plain}`,
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') throw new Error('decrypt failed')
          return sealed.startsWith('NEW:') ? sealed.slice(4) : 'rt-vdi-old'
        },
      }
      const lockedProbeCodec = {
        encrypted: true,
        isAvailable: () => true,
        seal: () => { throw new Error('keyring locked') },
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') throw new Error('keyring locked')
          return 'rt-vdi-old'
        },
      }
      for (const [label, codec] of [['missing-isAvailable', noProbeCodec], ['locked-probe', lockedProbeCodec]]) {
        const failClosedHome = join(vdiWork, `fail-closed-${label}`)
        mkdirSync(failClosedHome, { recursive: true })
        writeFileSync(join(failClosedHome, 'device.json'), staleDeviceJson)
        writeFileSync(join(failClosedHome, 'session.json'), JSON.stringify({
          server: serverOrigin,
          user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
          sealed: 'NEW_DPAPI_SESSION',
        }))
        const s = new ServerSession({
          enrollment,
          home: failClosedHome,
          secrets: codec,
          openBrowser: async () => {},
          clientVersion: '2.3.0',
          chinese: () => true,
        })
        await assert.rejects(
          () => s.fetchDesiredState(),
          (err) => err instanceof CredentialEncryptionError && !(err instanceof DeviceKeyDecryptionError),
          `${label} must throw plain CredentialEncryptionError (fail-closed), not DeviceKeyDecryptionError`,
        )
        assert.equal(readFileSync(join(failClosedHome, 'device.json'), 'utf8'), staleDeviceJson, `${label} must not modify device.json`)
      }

      // 2c. seal() throwing plain Error during writeSession / device must be wrapped into CredentialEncryptionError and not leave session.json.
      const brokenSealHome = join(vdiWork, 'broken-seal')
      mkdirSync(brokenSealHome, { recursive: true })
      const brokenSealSession = new ServerSession({
        enrollment,
        home: brokenSealHome,
        secrets: {
          encrypted: true,
          isAvailable: () => true,
          seal: () => { throw new Error('DPAPI encrypt failed') },
          open: () => 'rt-unused',
        },
        openBrowser: async (authUrl) => {
          const parsed = new URL(authUrl)
          const cb = new URL(parsed.searchParams.get('redirect_uri'))
          cb.searchParams.set('code', 'auth-code-seal')
          cb.searchParams.set('state', parsed.searchParams.get('state'))
          const res = await fetch(cb)
          await res.text()
        },
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await assert.rejects(
        () => brokenSealSession.signIn(),
        (err) => err instanceof CredentialEncryptionError && /Failed to encrypt enterprise credentials/i.test(err.message),
        'seal() plain Error must be wrapped into CredentialEncryptionError',
      )
      assert.equal(existsSync(join(brokenSealHome, 'session.json')), false, 'broken seal must not leave session.json behind')

      // 3. Interactive signIn with stale undecryptable device.json rotates keypair cleanly when OS encryption is available.
      const driveCallback = async (authUrl) => {
        const parsed = new URL(authUrl)
        const redirectUri = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        const cb = new URL(redirectUri)
        cb.searchParams.set('code', 'auth-code-1')
        cb.searchParams.set('state', state)
        const res = await fetch(cb)
        await res.text()
      }
      const signInOkHome = join(vdiWork, 'signin-ok')
      mkdirSync(signInOkHome, { recursive: true })
      writeFileSync(join(signInOkHome, 'device.json'), staleDeviceJson)
      const signInOkSession = new ServerSession({
        enrollment,
        home: signInOkHome,
        secrets: availableCodec,
        openBrowser: driveCallback,
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await signInOkSession.signIn()
      assert.equal(enrollCalls, 1)
      const rotatedDevice = JSON.parse(readFileSync(join(signInOkHome, 'device.json'), 'utf8'))
      assert.equal(rotatedDevice.deviceId, 'dev_vdi_1')
      assert.equal(rotatedDevice.publicKey, enrolledPublicKeys[0])
      assert.ok(rotatedDevice.privateKey.startsWith('NEW:'), 'new device private key must be sealed with active codec')
      assert.equal(signInOkSession.isSignedIn(), true)

      // 4. Interactive signIn when OS encryption service is unavailable must neither overwrite device.json nor leave session.json behind.
      const signInFailHome = join(vdiWork, 'signin-fail')
      mkdirSync(signInFailHome, { recursive: true })
      writeFileSync(join(signInFailHome, 'device.json'), staleDeviceJson)
      const signInFailSession = new ServerSession({
        enrollment,
        home: signInFailHome,
        secrets: unavailableCodec,
        openBrowser: driveCallback,
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await assert.rejects(
        () => signInFailSession.signIn(),
        (err) => err instanceof CredentialEncryptionError && !(err instanceof DeviceKeyDecryptionError),
      )
      assert.equal(readFileSync(join(signInFailHome, 'device.json'), 'utf8'), staleDeviceJson, 'unavailable OS encryption must preserve device.json')
      assert.equal(existsSync(join(signInFailHome, 'session.json')), false, 'failed signIn must not leave a dangling session.json')

      // 5. prepare(true) with valid session.json + undecryptable device.json avoids infinite sign-in loop (both retryOnly and normal interactive).
      const clientRetryOnly = join(vdiWork, 'client-retry-only')
      const entRetryOnly = join(clientRetryOnly, 'enterprise')
      const managedRetryOnly = join(vdiWork, 'managed-retry-only')
      mkdirSync(entRetryOnly, { recursive: true })
      mkdirSync(managedRetryOnly, { recursive: true })
      writeFileSync(join(entRetryOnly, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entRetryOnly, 'device.json'), staleDeviceJson)
      writeFileSync(join(entRetryOnly, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const ctrlRetryOnly = createEnterpriseController({
        clientHome: clientRetryOnly,
        managedDir: managedRetryOnly,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: driveCallback,
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const retryOnlyRes = await ctrlRetryOnly.prepare(true, undefined, { retryOnly: true })
        assert.equal(retryOnlyRes.kind, 'sign-in')
        assert.equal(existsSync(join(entRetryOnly, 'session.json')), false, 'retryOnly prepare(true) must clear stale session.json')
        assert.equal(existsSync(join(entRetryOnly, 'device.json')), false, 'retryOnly prepare(true) must clear unreadable device.json')
      } finally {
        ctrlRetryOnly.stop()
      }

      const clientInteractive = join(vdiWork, 'client-interactive')
      const entInteractive = join(clientInteractive, 'enterprise')
      const managedInteractive = join(vdiWork, 'managed-interactive')
      mkdirSync(entInteractive, { recursive: true })
      mkdirSync(managedInteractive, { recursive: true })
      writeFileSync(join(entInteractive, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entInteractive, 'device.json'), staleDeviceJson)
      writeFileSync(join(entInteractive, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const ctrlInteractive = createEnterpriseController({
        clientHome: clientInteractive,
        managedDir: managedInteractive,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: driveCallback,
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const interactiveRes = await ctrlInteractive.prepare(true)
        assert.equal(interactiveRes.kind, 'ready', 'prepare(true) with valid session + unreadable device.json must clear and complete signIn to ready')
      } finally {
        ctrlInteractive.stop()
      }

      // 6. Runtime watchLoop encountering DeviceKeyDecryptionError immediately triggers onRetired(blocked, recoverableDeviceKey: true) instead of going offline.
      const clientWatch = join(vdiWork, 'client-watch')
      const entWatch = join(clientWatch, 'enterprise')
      const managedWatch = join(vdiWork, 'managed-watch')
      mkdirSync(entWatch, { recursive: true })
      mkdirSync(managedWatch, { recursive: true })
      writeFileSync(join(entWatch, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entWatch, 'device.json'), staleDeviceJson)
      writeFileSync(join(entWatch, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const vdiCachedState = {
        schema: 'dsmatrix/desired-state',
        version: 1,
        revision: 1,
        issuedAt: new Date().toISOString(),
        organization: { id: 'vdi-org', name: 'VDI Org' },
      }
      writeFileSync(join(entWatch, 'state.json'), JSON.stringify({
        receivedAt: Date.now(),
        source: 'server',
        state: vdiCachedState,
        envelope: signDocument(vdiCachedState, org.privateKeyPem),
      }))
      const ctrlWatch = createEnterpriseController({
        clientHome: clientWatch,
        managedDir: managedWatch,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: async () => {},
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        pollIntervalMs: 60_000,
        watchMinIntervalMs: 10,
        log: () => {},
      })
      try {
        // Hydrate server session before starting polling (mirroring normal boot flow).
        const preBlocked = await ctrlWatch.prepare(false)
        assert.equal(preBlocked.kind, 'blocked')
        const retiredPromise = new Promise((resolve) => {
          ctrlWatch.startPolling((next) => { resolve(next) })
        })
        const retired = await Promise.race([
          retiredPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('watchLoop did not retire on DeviceKeyDecryptionError')), 3_000)),
        ])
        assert.equal(retired.kind, 'blocked')
        assert.equal(retired.recoverableDeviceKey, true)
        assert.equal(ctrlWatch.status().offline, false, 'watchLoop DeviceKeyDecryptionError must not mark controller offline')
      } finally {
        ctrlWatch.stop()
      }
    } finally {
      await new Promise((resolve) => stubServer.close(resolve))
    }
  })

  test('workspace tier & browser pool reconcile gating: desktop never injects cloud modules, webManaged locks session-search-sqlite and skips browserUse when browserPool enabled', async () => {
    const { managedPatchEntries } = await import('../packages/runtime-reconciler/src/reconcile.ts')
    const stateWithCloud = {
      ...base,
      revision: 42,
      workspace: {
        cloudExecutionEnabled: true,
        allowedKinds: ['web', 'virtual_desktop'],
        defaultKind: 'web',
        autoEscalate: true,
        browserPoolEnabled: true,
        vdIdleDemoteMinutes: 20,
      },
    }

    // 1. Desktop profile must NEVER inject browserPool, workspaceEscalation, or guiActivity.
    const desktopEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'desktop',
      webManaged: false,
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-desktop'),
    })
    const desktopHostRow = desktopEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(desktopHostRow?.config?.browserPool, undefined, 'desktop must never inject browserPool')
    assert.equal(desktopHostRow?.config?.workspaceEscalation, undefined, 'desktop must never inject workspaceEscalation')
    assert.equal(desktopHostRow?.config?.guiActivity, undefined, 'desktop must never inject guiActivity')

    // 2. Managed web workspace (tier = web): injects browserPool + workspaceEscalation, locks session-search-sqlite locally in hashed subdir, skips browserUseEntries.
    const webEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'web',
      webManaged: true,
      workspaceKind: 'web',
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-web-a'),
      virtualDesktopCua: {
        cuaDriverMcpEntry: '/opt/cua-driver.mjs',
        browserUseEntries: [{ id: 'dsh-browser-use-local', entry: '@deepseek-ai/dsh-browser-use' }],
      },
    })
    const webHostRow = webEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(webHostRow?.config?.browserPool?.enabled, true, 'web tier injects browserPool when enabled')
    assert.equal(webHostRow?.config?.workspaceEscalation?.enabled, true, 'web tier injects workspaceEscalation when autoEscalate=true')
    assert.equal(webHostRow?.config?.guiActivity, undefined, 'web tier must not inject guiActivity')
    const searchRow = webEntries.find((e) => e?.id === 'session-search-sqlite')
    assert.ok(
      searchRow && typeof searchRow.config?.indexPath === 'string' && searchRow.config.indexPath.includes('dsmatrix-session-search-') && searchRow.config.indexPath.endsWith('index.sqlite'),
      'webManaged must lock session-search-sqlite indexPath to hashed container-local subdir',
    )
    assert.equal(JSON.stringify(webEntries).includes('dsh-browser-use-local'), false, 'browserUseEntries must be skipped when browserPool is enabled')

    // Contrast: when browserPoolEnabled is false, browserUseEntries IS injected and different dshHome gets distinct indexPath.
    const webNoPoolEntries = managedPatchEntries({
      ...stateWithCloud,
      workspace: { ...stateWithCloud.workspace, browserPoolEnabled: false },
    }, {
      targetProfile: 'web',
      webManaged: true,
      workspaceKind: 'virtual_desktop',
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-web-b'),
      virtualDesktopCua: {
        cuaDriverMcpEntry: '/opt/cua-driver.mjs',
        browserUseEntries: [{ id: 'dsh-browser-use-local', entry: '@deepseek-ai/dsh-browser-use' }],
      },
    })
    assert.equal(JSON.stringify(webNoPoolEntries).includes('dsh-browser-use-local'), true, 'browserUseEntries must be kept when browserPool is disabled')
    const searchRowB = webNoPoolEntries.find((e) => e?.id === 'session-search-sqlite')
    assert.notEqual(searchRowB?.config?.indexPath, searchRow.config.indexPath, 'distinct dshHome instances must use distinct session-search index paths')

    // 3. Managed virtual_desktop tier: injects browserPool + guiActivity, omits workspaceEscalation.
    const vdEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'web',
      webManaged: true,
      workspaceKind: 'virtual_desktop',
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-vd'),
    })
    const vdHostRow = vdEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(vdHostRow?.config?.browserPool?.enabled, true)
    assert.equal(vdHostRow?.config?.workspaceEscalation, undefined, 'virtual_desktop must not inject workspaceEscalation')
    assert.equal(vdHostRow?.config?.guiActivity?.enabled, true, 'virtual_desktop injects guiActivity')

    // 4. Headless runner with bridge support injects browserPool; desktop remote headless without bridge must NOT inject browserPool (P1-2).
    const headlessRunnerEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'headless',
      webManaged: false,
      browserPoolBridgeAvailable: true,
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-headless-runner'),
    })
    const headlessRunnerHostRow = headlessRunnerEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(headlessRunnerHostRow?.config?.browserPool?.enabled, true)
    assert.equal(headlessRunnerHostRow?.config?.workspaceEscalation, undefined)
    assert.equal(headlessRunnerHostRow?.config?.guiActivity, undefined)

    const desktopRemoteHeadlessEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'headless',
      webManaged: false,
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-desktop-remote'),
    })
    const desktopRemoteHostRow = desktopRemoteHeadlessEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(desktopRemoteHostRow?.config?.browserPool, undefined, 'desktop remote headless without browserPoolBridgeAvailable must not inject browserPool')
    console.log('✓ workspace tier & browser pool reconcile gating verified (desktop/web/virtual_desktop/headless)')
  })

})
