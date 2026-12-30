import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { API, generateOrganizationKey, keyFingerprint, PROTOCOL_VERSION, signDocument } from '@dsmatrix/protocol'
import { allowedRegistriesForPluginItem, DENIAL_LOG_FILE, isCuaEffectivelyDisabled, LEDGER_FILE, managedPatchEntries, readManagedRequiredPlugins, readManagedSeededPlugins, removeManagedConfiguration, WORKBENCH_PLUGIN_ID, compareSemver, installSinglePlugin, isPluginPolicySatisfied, planPluginSync, readLocalInstalledPlugins, removeManagedPlugins, removeSinglePlugin, syncManagedPluginsDetailed } from '@dsmatrix/runtime-reconciler'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { PLAIN_CODEC, ServerSession, SessionError } from '../../../src/pro/enterprise/server-session.ts'
import { loadManagedSource } from '../../../src/pro/enterprise/managed-source.ts'
import { createPluginPolicyReader, serializeDesktopPluginPolicy } from '../../../src/pro/enterprise/plugin-policy-cache.ts'
import { work, TEMPLATE, home, base } from './harness.mjs'

export function registerPluginPoliciesTests() {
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
    assert.equal(serializedPolicy.lockedIds.includes('ui-cua'), false, 'CUA-enabled policy must unlock ui-cua in desktop plugin policy')
    assert.equal(
      serializeDesktopPluginPolicy({ ...policyState, cua: { mode: 'disabled' } }).lockedIds.includes('ui-cua'),
      true,
      'CUA-disabled policy must keep ui-cua locked in desktop plugin policy',
    )
    assert.equal(
      serializeDesktopPluginPolicy(undefined).lockedIds.includes('ui-cua'),
      true,
      'unavailable policy must keep ui-cua locked fail-closed',
    )
    const approvalCuaState = { ...policyState, cua: { mode: 'approval-required' } }
    assert.equal(isCuaEffectivelyDisabled(approvalCuaState), true)
    assert.equal(isCuaEffectivelyDisabled(approvalCuaState, { enterpriseHostAvailable: true }), false)
    assert.equal(isCuaEffectivelyDisabled(policyState, { forceCuaApprovalRequired: true, enterpriseHostAvailable: false }), true)
    assert.equal(isCuaEffectivelyDisabled(policyState, { forceCuaApprovalRequired: true, enterpriseHostAvailable: true }), false)
    const approvalFailClosedPolicy = serializeDesktopPluginPolicy(approvalCuaState, { enterpriseHostAvailable: false })
    assert.equal(approvalFailClosedPolicy.lockedIds.includes('ui-cua') && approvalFailClosedPolicy.lockedIds.includes('cua-runtime'), true, 'B-09: approval-required without enterprise-host locks ui-cua and cua-runtime')
    assert.equal(serializeDesktopPluginPolicy(approvalCuaState, { enterpriseHostAvailable: true }).lockedIds.includes('ui-cua'), false, 'B-09: approval-required with enterprise-host unlocks ui-cua')
    assert.equal(serializeDesktopPluginPolicy(policyState, { forceCuaApprovalRequired: true, enterpriseHostAvailable: false }).lockedIds.includes('ui-cua'), true, 'B-09: forceCuaApprovalRequired without enterprise-host locks ui-cua')

    // B-08: self-hosted plugin without item.registry must never fall back to public fallbackRegistries.
    const marketReg = 'https://ent.example/v1/market/tok123/registry/'
    assert.deepEqual(
      allowedRegistriesForPluginItem({ sourceType: 'hosted', registry: marketReg }, { ...base, revision: 1, plugins: { fallbackRegistries: ['https://registry.npmjs.org/'] } }),
      [marketReg],
    )
    assert.deepEqual(
      allowedRegistriesForPluginItem({ sourceType: 'hosted' }, { ...base, revision: 1, plugins: { registry: marketReg, fallbackRegistries: ['https://registry.npmjs.org/'] } }),
      [marketReg],
    )
    assert.deepEqual(
      allowedRegistriesForPluginItem({ sourceType: 'hosted' }, { ...base, revision: 1, plugins: { registry: 'https://mirror.example/npm/', fallbackRegistries: ['https://registry.npmjs.org/'] } }),
      [],
      'B-08: hosted plugin with non-market registry must return [] instead of falling back to public npm',
    )
    assert.deepEqual(allowedRegistriesForPluginItem({ sourceType: 'hosted' }, undefined), [])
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
          try { statusReports.push(JSON.parse(raw)) } catch (_malformedStatusBody) { /* malformed status report body ignored in test stub */ }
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

  test('B-07 wipe denial drain, S-05 callWithLeaseHeader terminal errors, and S-06 waitIdle report tracking verified', async () => {
    const org = generateOrganizationKey()
    const kp = generateKeyPairSync('ed25519')
    const pubB64 = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const tokenPayload = { access_token: 'at-1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-2', user: { id: 'u1', name: 'U' } }
    const seedDir = (dir, devId) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'device.json'), JSON.stringify({ server: 'https://ent.invalid', deviceId: devId, publicKey: pubB64, privateKey: PLAIN_CODEC.seal(privPem) }))
      writeFileSync(join(dir, 'session.json'), JSON.stringify({ server: 'https://ent.invalid', user: { id: 'u1', email: 'u@example.com', name: 'U' }, sealed: PLAIN_CODEC.seal('rt-1') }))
    }
    const enrollment = { schema: 'dsmatrix/enrollment', version: 1, server: 'https://ent.invalid', organization: { id: 'acme', name: 'Acme' }, keys: [org.record] }

    // S-05: callWithLeaseHeader fails immediately on terminal 401 and wraps network/abort errors as SessionError.
    for (const errCode of ['unknown_device', 'session_device_mismatch', 'session_revoked']) {
      const s05Home = join(work, `s05-${errCode}`)
      seedDir(s05Home, 'dev-s05')
      let leaseCalls = 0
      const sess = new ServerSession({
        enrollment, home: s05Home, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '1.0.0',
        fetchImpl: async (url) => String(url).endsWith('/v1/auth/token') ? jsonRes(tokenPayload) : (leaseCalls += 1, jsonRes({ error: errCode }, 401)),
      })
      await assert.rejects(() => sess.heartbeatDeviceRun('run-1', 'lease-1', {}), (e) => e instanceof SessionError && e.kind === 'sign-in-required' && e.code === errCode)
      assert.equal(leaseCalls, 1, `S-05: ${errCode} must fail on attempt 0 without retry`)
      assert.equal(existsSync(join(s05Home, errCode === 'session_revoked' ? 'session.json' : 'device.json')), false)
    }
    const s05NetHome = join(work, 's05-network')
    seedDir(s05NetHome, 'dev-s05')
    const netSess = new ServerSession({
      enrollment, home: s05NetHome, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '1.0.0',
      fetchImpl: async (url) => { if (String(url).endsWith('/v1/auth/token')) return jsonRes(tokenPayload); throw new TypeError('fetch failed') },
    })
    await assert.rejects(() => netSess.heartbeatDeviceRun('run-1', 'lease-1', {}), (e) => e instanceof SessionError && e.kind === 'network')
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    await assert.rejects(() => netSess.heartbeatDeviceRun('run-1', 'lease-1', {}, abortCtrl.signal), (e) => e instanceof SessionError && e.kind === 'cancelled')

    // B-07 & S-06: waitIdle tracks activity + agentRuntime reports; signOut/wipe awaits in-flight denial upload and cleans *.sending/.lock without restoring.
    const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
    const auditStarted = deferred(), auditGate = deferred()
    const activityStarted = deferred(), activityGate = deferred()
    const runtimeStarted = deferred(), runtimeGate = deferred()
    const b07Client = join(work, 'b07-s06-client')
    const b07Managed = join(work, 'b07-s06-managed')
    const b07Dsh = join(b07Client, 'enterprise', 'dsh')
    mkdirSync(join(b07Dsh, 'profiles', 'desktop'), { recursive: true })
    mkdirSync(b07Managed, { recursive: true })
    writeFileSync(join(b07Dsh, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }))
    writeFileSync(join(b07Dsh, 'profiles', 'desktop', 'cordis.patch.yml'), TEMPLATE)
    writeFileSync(join(b07Client, 'enterprise', 'enrollment.json'), JSON.stringify(enrollment))
    seedDir(join(b07Client, 'enterprise'), 'dev-b07')
    let runtimeVer = '3.12.8', statusCalls = 0, auditCalls = 0, activityFinished = false, runtimeFinished = false
    const makeCtrl = (rev, extra = {}) => createEnterpriseController({
      clientHome: b07Client, managedDir: b07Managed, clientVersion: '1.0.0', chinese: () => false, policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC, openBrowser: async () => {}, runPluginCommand: async () => ({ ok: true, output: '' }), dshVersion: () => '0.3.0',
      fetchImpl: async (url, init) => {
        const pathname = new URL(String(url)).pathname
        if (pathname === API.token) return jsonRes(tokenPayload)
        if (pathname === API.desiredState) return jsonRes(signDocument({ ...base, revision: rev }, org.privateKeyPem))
        if (pathname === API.watch) await new Promise((_, reject) => { init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }) })
        if (pathname === API.status) { statusCalls += 1; if (statusCalls === 2) { runtimeStarted.resolve(); await runtimeGate.promise; runtimeFinished = true } return jsonRes({}) }
        if (pathname === API.activity) { activityStarted.resolve(); await activityGate.promise; activityFinished = true; return jsonRes({}) }
        if (pathname === API.audit) { auditCalls += 1; auditStarted.resolve(); await auditGate.promise; return jsonRes({ error: 'server_down' }, 500) }
        return jsonRes({})
      },
      log: () => {},
      ...extra,
    })
    const ctrlB07 = makeCtrl(1, {
      pollIntervalMs: 60_000, activityIntervalMs: 20, systemIdleSeconds: () => 0,
      agentRuntimeReport: () => ({ pythonKind: 'bundled', integrity: 'ok', pythonVersion: runtimeVer, trust: 'official-signed', mode: 'bundled', platform: 'win-x64' }),
    })
    try {
      await ctrlB07.prepare(false)
      await ctrlB07.afterRuntimeReady()
      ctrlB07.startPolling(() => {})
      await activityStarted.promise
      runtimeVer = '3.12.9'
      ctrlB07.reportAgentRuntimeChange()
      await runtimeStarted.promise
      let idleDone = false
      const idlePromise = ctrlB07.waitIdle().then(() => { idleDone = true })
      ctrlB07.stop()
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(idleDone, false, 'S-06: waitIdle must wait for in-flight activity & agentRuntime reports')
      activityGate.resolve()
      runtimeGate.resolve()
      await idlePromise
      assert.equal(activityFinished && runtimeFinished, true, 'S-06: both reports completed before waitIdle resolved')

      writeFileSync(join(b07Dsh, DENIAL_LOG_FILE), JSON.stringify({ at: new Date().toISOString(), tool: 'bash' }) + '\n')
      writeFileSync(join(b07Dsh, `${DENIAL_LOG_FILE}.999.deadbeef.sending`), JSON.stringify({ at: new Date().toISOString(), tool: 'write' }) + '\n')
      const ctrlWipe = makeCtrl(2)
      await ctrlWipe.prepare(false)
      const applyPromise = ctrlWipe.afterRuntimeReady()
      await auditStarted.promise
      writeFileSync(join(b07Dsh, `${DENIAL_LOG_FILE}.lock`), '999')
      const signOutPromise = ctrlWipe.signOut()
      auditGate.resolve()
      await Promise.all([applyPromise, signOutPromise])
      assert.equal(auditCalls >= 1, true)
      assert.equal(existsSync(join(b07Dsh, DENIAL_LOG_FILE)), false, 'B-07: failed upload during wipe must not restore denial log')
      assert.equal(existsSync(join(b07Dsh, `${DENIAL_LOG_FILE}.lock`)), false, 'B-07: wipe removes denial .lock file')
      assert.equal(existsSync(join(b07Dsh, `${DENIAL_LOG_FILE}.999.deadbeef.sending`)), false, 'B-07: wipe removes *.sending batch files')
    } finally {
      activityGate.resolve()
      runtimeGate.resolve()
      auditGate.resolve()
      ctrlB07.stop()
    }
    console.log('✓ B-07 wipe denial drain, S-05 callWithLeaseHeader terminal errors, and S-06 waitIdle report tracking verified')
  })

}
