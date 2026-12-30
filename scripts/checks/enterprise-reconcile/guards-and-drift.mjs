import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as parseYaml } from 'js-yaml'
import { API, generateOrganizationKey, keyFingerprint, PROTOCOL_VERSION, signDocument } from '@dsmatrix/protocol'
import { applyDesiredState, LOCKED_PATCH_IDS, MANAGED_BLOCK_END, MANAGED_BLOCK_START, managedPatchEntries, removeManagedConfiguration, WORKBENCH_PLUGIN_ID } from '@dsmatrix/runtime-reconciler'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { PLAIN_CODEC } from '../../../src/pro/enterprise/server-session.ts'
import { installConfigEditorGuard, installCredentialsGuard, installSettingsDocumentGuard } from '../../../src/pro/enterprise/policy-plugin.ts'
import { serializeDesktopPluginPolicy } from '../../../src/pro/enterprise/plugin-policy-cache.ts'
import { work, TEMPLATE, home, read, base, state } from './harness.mjs'

export function registerGuardsAndDriftTests() {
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

}
