import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as parseYaml } from 'js-yaml'
import { API, DEVICE_PROOF_HEADER, generateOrganizationKey, signDocument, verifyDeviceProof } from '@dsmatrix/protocol'
import { applyDesiredState, LEDGER_FILE, MANAGED_BLOCK_START, WORKBENCH_PLUGIN_ID, planPluginSync, removeManagedPlugins, syncManagedPlugins } from '@dsmatrix/runtime-reconciler'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { PLAIN_CODEC, ServerSession } from '../../../src/pro/enterprise/server-session.ts'
import { assertManagedMcpEdit, installManagedMcpGuard } from '../../../src/pro/enterprise/policy-plugin.ts'
import { work, TEMPLATE, home, read, base, state } from './harness.mjs'

export function registerOfflineAndSyncTests() {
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

  test('enterprise pythonMode defaults to bundled and honours explicit local-first / bundled policy', async () => {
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
    assert.equal(defaultCtrl.pythonMode(), 'bundled', 'enterprise pythonMode defaults to bundled when unspecified')
    defaultCtrl.stop()

    const modeDirLocalFirst = join(work, 'python-mode-local-first')
    const modeClientLocalFirst = join(work, 'python-mode-local-first-client')
    mkdirSync(modeDirLocalFirst, { recursive: true })
    mkdirSync(modeClientLocalFirst, { recursive: true })
    writeFileSync(join(modeDirLocalFirst, 'managed.json'), JSON.stringify({ ...state, agentRuntime: { python: 'local-first' } }))
    const localFirstCtrl = createEnterpriseController({
      clientHome: modeClientLocalFirst, managedDir: modeDirLocalFirst, clientVersion: '1.0.0', chinese: () => true,
      policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }), dshVersion: () => undefined, log: () => {},
    })
    assert.equal(localFirstCtrl.pythonMode(), 'local-first', 'explicit agentRuntime.python = local-first enables auto mode')
    localFirstCtrl.stop()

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
    assert.equal(bundledCtrl.pythonMode(), 'bundled', 'explicit agentRuntime.python = bundled enforces bundled mode')
    bundledCtrl.stop()
    console.log('✓ enterprise pythonMode defaults to bundled and honours explicit local-first / bundled policy')
  })

  test('listSessionCatalog and SessionTransport sign canonical pathname without query string', async () => {
    const org = generateOrganizationKey()
    const kp = generateKeyPairSync('ed25519')
    const seenQueries = []
    const proofServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (reqUrl.pathname === API.token) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'at-sess-cat',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'rt-sess-cat-2',
          user: { id: 'u1', email: 'u@example.com', name: 'U' },
        }))
        return
      }
      if (reqUrl.pathname === API.sessionsIndex) {
        const proof = String(req.headers[DEVICE_PROOF_HEADER] ?? '')
        const verified = verifyDeviceProof(kp.publicKey, proof, req.method ?? 'GET', reqUrl.pathname, Date.now(), '')
        if (!verified.ok) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_device_proof' }))
          return
        }
        seenQueries.push(reqUrl.search)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          sessions: [{
            id: 's1',
            deviceId: reqUrl.searchParams.get('deviceId') ?? 'dev_1',
            dshSessionId: 'dsh-s1',
            title: 'Demo',
            updatedAt: '2027-01-01T00:00:00.000Z',
          }],
        }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })
    await new Promise(resolve => proofServer.listen(0, '127.0.0.1', resolve))
    const baseUrl = 'http://127.0.0.1:' + String(proofServer.address().port)
    const sessionHome = join(work, 'session-catalog-proof')
    mkdirSync(sessionHome, { recursive: true })
    writeFileSync(join(sessionHome, 'session.json'), JSON.stringify({
      server: baseUrl,
      user: { id: 'u1', email: 'u@example.com', name: 'U' },
      sealed: PLAIN_CODEC.seal('rt-sess-cat-1'),
      encrypted: false,
    }))
    writeFileSync(join(sessionHome, 'device.json'), JSON.stringify({
      server: baseUrl,
      deviceId: 'dev_1',
      publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: PLAIN_CODEC.seal(kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }))
    const session = new ServerSession({
      enrollment: { schema: 'dsmatrix/enrollment', version: 1, server: baseUrl, organization: { id: 'acme', name: 'Acme' }, keys: [org.record] },
      home: sessionHome,
      secrets: PLAIN_CODEC,
      openBrowser: async () => {},
      clientVersion: '2.3.0',
    })
    try {
      const listed = await session.listSessionCatalog({ deviceId: 'dev_1', limit: 50 })
      assert.equal(listed.sessions.length, 1)
      assert.equal(listed.sessions[0].deviceId, 'dev_1')
      const directRes = await session.call('GET', `${API.sessionsIndex}?deviceId=dev_2&limit=10`)
      assert.equal(directRes.status, 200)
      assert.deepEqual(seenQueries, ['?deviceId=dev_1&limit=50', '?deviceId=dev_2&limit=10'])
      assert.equal(existsSync(join(sessionHome, 'session.json')), true, 'valid query requests must not invalidate local session')
      console.log('✓ listSessionCatalog and SessionTransport sign canonical pathname without query string')
    } finally {
      proofServer.closeAllConnections()
      await new Promise(resolve => proofServer.close(resolve))
    }
  })

}
