import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { generateOrganizationKey, signDocument } from '@dsmatrix/protocol'
import { applyDesiredState, LEDGER_FILE, MANAGED_BLOCK_END, MANAGED_BLOCK_START, managedPatchEntries, patchWithManagedBlock, removeManagedConfiguration, planPluginSync, pluginRegistries, runPluginSync } from '@dsmatrix/runtime-reconciler'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { PLAIN_CODEC } from '../../../src/pro/enterprise/server-session.ts'
import { loadManagedSource } from '../../../src/pro/enterprise/managed-source.ts'
import { createGuard, DEFAULT_MESSAGE, maskableNames } from '../../../src/pro/enterprise/policy-plugin.ts'
import { createPluginPolicyReader } from '../../../src/pro/enterprise/plugin-policy-cache.ts'
import { work, TEMPLATE, home, read, base, state } from './harness.mjs'

export function registerCoreReconcileTests() {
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
    const { formatDeniedTools } = await import('../../../src/pro/enterprise/tool-labels.ts')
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

}
