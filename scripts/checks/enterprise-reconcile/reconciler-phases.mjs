import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as parseYaml } from 'js-yaml'
import { applyDesiredState, AUXILIARY_MODEL_PATCH_IDS, CUA_ANIMATIONS_ID, CUA_COMPUTER_USE_ID, CUA_DRIVER_MCP_ID, ENTERPRISE_HOST_PLUGIN_ID, KNOWLEDGE_PACKAGE_NAME, KNOWLEDGE_PLUGIN_ID, LEDGER_FILE, ledgerFileName, LEGACY_LEDGER_FILE, LOCKED_PATCH_IDS, managedPatchEntries, readManagedRequiredPlugins, removeManagedConfiguration, WORKBENCH_PLUGIN_ID, planPluginSync, readLocalInstalledPlugins, removeManagedPlugins, syncManagedPlugins } from '@dsmatrix/runtime-reconciler'
import { writeAtomic } from '../../../packages/runtime-reconciler/src/atomic-file.ts'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { PLAIN_CODEC } from '../../../src/pro/enterprise/server-session.ts'
import { work, TEMPLATE, home, read, base, state } from './harness.mjs'

export function registerReconcilerPhasesTests() {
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
    assert.equal(deskLockedRows.find((r) => r?.id === 'ui-cua'), undefined)
    const deskWb = deskLockedRows.find((r) => r?.id === WORKBENCH_PLUGIN_ID)
    assert.equal(deskWb?.config?.lockedIds?.includes('ui-cua'), false)
    const deskEh = deskLockedRows.find((r) => r?.id === ENTERPRISE_HOST_PLUGIN_ID)
    assert.equal(deskEh?.config?.remoteApproval?.cuaMode, 'approval-required')
    assert.deepEqual(deskLockedRows.find((r) => r?.id === 'schedule'), { id: 'schedule', disabled: true })
    assert.ok(LOCKED_PATCH_IDS.has(CUA_COMPUTER_USE_ID) && LOCKED_PATCH_IDS.has(CUA_DRIVER_MCP_ID) && LOCKED_PATCH_IDS.has(CUA_ANIMATIONS_ID))

    // 3b. Desktop CUA enabled leaves ui-cua unlocked so local preferences (blockSystemInput/blockPreview/blockAnimations/enabled) can be saved and preserved.
    const deskDefaultCuaEntries = managedPatchEntries({ ...base, cua: { mode: 'enabled' } }, {
      targetProfile: 'desktop',
      dshHome: vdDir,
      policyPluginAvailable: true,
    })
    assert.equal(deskDefaultCuaEntries.find((r) => r?.id === 'ui-cua'), undefined)
    assert.equal(deskDefaultCuaEntries.find((r) => r?.id === WORKBENCH_PLUGIN_ID)?.config?.lockedIds?.includes('ui-cua'), false)
    assert.equal(deskDefaultCuaEntries.find((r) => r?.id === CUA_ANIMATIONS_ID), undefined)
    const deskUserPatch = join(vdDir, 'profiles', 'desktop', 'cordis.patch.yml')
    writeFileSync(
      deskUserPatch,
      '- id: ui-cua\n  name: "@deepseek-ai/dsh-cua"\n  config:\n    blockSystemInput: false\n    blockPreview: true\n    blockAnimations: true\n',
      'utf8',
    )
    const deskPrefRes = applyDesiredState({ ...base, cua: { mode: 'enabled' } }, {
      targetProfile: 'desktop',
      dshHome: vdDir,
      lockedOverlayPath: deskLocked,
      policyPluginAvailable: true,
    })
    assert.deepEqual(deskPrefRes.problems, [])
    const deskSavedUserRows = parseYaml(readFileSync(deskUserPatch, 'utf8'))
    assert.deepEqual(
      deskSavedUserRows.find((r) => r?.id === 'ui-cua')?.config,
      { blockSystemInput: false, blockPreview: true, blockAnimations: true },
    )
    const deskPrefLockedRows = parseYaml(readFileSync(deskLocked, 'utf8'))
    assert.equal(deskPrefLockedRows.find((r) => r?.id === 'ui-cua'), undefined)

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

}
