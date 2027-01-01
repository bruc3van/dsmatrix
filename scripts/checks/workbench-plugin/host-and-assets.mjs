import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startUserControlBridge } from '@dsmatrix/runner'
import { createWorkbenchRemoteService } from '../../../src/workbench-plugin/host/workbench-rpc.ts'
import { PLUGIN_DIR, loadHostModule, manifest } from './harness.mjs'

export async function runHostAndAssetsPhase(ctx) {
  assert.equal(manifest.name, '@dsmatrix/workbench-plugin')
  const rootPkg = JSON.parse(readFileSync(join(PLUGIN_DIR, '..', '..', 'package.json'), 'utf8'))
  assert.equal(manifest.version, rootPkg.version, 'built workbench-plugin manifest version must match root package.json')
  assert.notEqual(manifest.version, '0.1.0', 'built workbench-plugin manifest version must not stay hardcoded to 0.1.0')
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.equal(manifest.exports?.['./client'], './lib/client.js')
  const hostModule = await loadHostModule()
assert.equal(typeof hostModule.apply, 'function')

{
  // Host entry in personal mode is a strict no-op (never injects tools/configEditor/settingsController/credentialsController).
  const personalInjects = []
  hostModule.apply({
    inject: (services) => { personalInjects.push(...services) },
  }, undefined)
  hostModule.apply({
    inject: (services) => { personalInjects.push(...services) },
  }, { enterprise: false, deny: ['bash'] })
  assert.deepEqual(personalInjects, [], 'personal mode host apply must not inject enterprise services or guards')

  // Host entry in enterprise mode attaches tools, configEditor, settingsController, and credentialsController guards.
  const injectedServices = []
  const guards = []
  let agentCreatedListener
  let deniedRestricted = []
  let settingsRawOpenCalls = 0
  let credSetCalls = 0
  let editorEditCalls = 0
  const hostEditor = {
    edit: async (_entry, change) => {
      change({ servers: { corp: { transport: 'stdio', command: 'x' } } }, {})
      editorEditCalls += 1
    },
    remove: async () => {},
    insert: async () => {},
  }
  const hostSettings = {
    describe: () => ({ writable: true, hasDocument: true, namespaces: [] }),
    openSettingsDocument: async () => { settingsRawOpenCalls += 1 },
  }
  const hostCreds = {
    describe: async (refs) => Object.fromEntries(refs.map(r => [r, { configured: true, writable: true }])),
    set: async () => { credSetCalls += 1 },
    unset: async () => { credSetCalls += 1 },
  }
  const hostTools = {
    guard: (fn) => { guards.push(fn); return () => {} },
    get: (name) => name === 'bash' ? { name: 'bash' } : undefined,
  }
  const hostCtx = {
    inject: (services, cb) => {
      injectedServices.push(...services)
      const disposers = []
      const child = {
        effect: (fn) => {
          const d = fn()
          if (typeof d === 'function') disposers.push(d)
        },
        tools: hostTools,
        on: (event, listener) => {
          if (event === 'agent/created') agentCreatedListener = listener
        },
        configEditor: hostEditor,
        settingsController: hostSettings,
        credentialsController: hostCreds,
      }
      cb(child)
    },
  }
  hostModule.apply(hostCtx, {
    enterprise: true,
    deny: ['bash'],
    managedMcps: ['corp'],
    lockedIds: ['plugin-market', 'dsmatrix-workbench'],
    managedCredentials: ['DSMATRIX_ORG_KEY'],
    disableSettingsDocument: true,
  })
  assert.ok(injectedServices.includes('tools') && injectedServices.includes('configEditor') && injectedServices.includes('settingsController') && injectedServices.includes('credentialsController'))
  assert.equal(guards.length, 1)
  assert.ok(typeof guards[0]({ name: 'bash' }) === 'string')
  assert.equal(guards[0]({ name: 'read' }), undefined)
  agentCreatedListener({ agent: { ctx: { tools: { restrict: (f) => { deniedRestricted = f.deny } } } } })
  assert.deepEqual(deniedRestricted, ['bash'])
  await assert.rejects(() => hostEditor.edit({ options: { id: 'plugin-market' } }, () => ({})), /插件索引源由企业管理/)
  await assert.rejects(() => hostEditor.remove({ options: { id: 'dsmatrix-workbench' } }), /dsmatrix-workbench/)
  await assert.rejects(() => hostEditor.insert({ id: 'plugin-market' }), /插件索引源由企业管理/)
  await assert.rejects(() => hostEditor.edit({ options: { id: 'mcp-manager' } }, () => ({ servers: {} })), /corp/)
  assert.equal(editorEditCalls, 0)
  assert.equal(hostSettings.describe().hasDocument, false)
  await assert.rejects(() => hostSettings.openSettingsDocument(), /配置文件由企业管理/)
  assert.equal(settingsRawOpenCalls, 0)
  assert.equal((await hostCreds.describe(['DSMATRIX_ORG_KEY', 'OWN'])).DSMATRIX_ORG_KEY.writable, false)
  assert.equal((await hostCreds.describe(['DSMATRIX_ORG_KEY', 'OWN'])).OWN.writable, true)
  await assert.rejects(() => hostCreds.set('DSMATRIX_ORG_KEY', 'x'), /DSMATRIX_ORG_KEY/)
  assert.equal(credSetCalls, 0)
}
console.log('✓ .build/workbench-plugin host dual-mode (personal no-op + enterprise policy guards) verified')

const clientBundle = readFileSync(join(PLUGIN_DIR, 'lib', 'client.js'), 'utf8')
assert.match(clientBundle, /^window\.__ModuleLoader__\.load\(\{\s*id:\s*'@dsmatrix\/workbench-plugin'/, 'client bundle uses ModuleLoader handshake')
assert.ok(clientBundle.includes('require("react")') || clientBundle.includes("require('react')"), 'client bundle keeps react external')
assert.ok(clientBundle.includes('require("react/jsx-runtime")') || clientBundle.includes("require('react/jsx-runtime')"), 'client bundle keeps jsx-runtime external')
console.log('✓ .build/workbench-plugin artifacts and ModuleLoader handshake verified')

{
  // Verify Host RPC plugin install/remove/installAll/sync forward to local UserControlBridge and invoke HMR reconcileProfile.
  const bridgeTmp = mkdtempSync(join(tmpdir(), 'dsmatrix-wb-rpc-plugins-'))
  const prevSocket = process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']
  const prevToken = process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']
  const bridgeCalls = []
  let hmrReconciles = 0
  let bridge
  try {
    bridge = await startUserControlBridge({
      socketDir: bridgeTmp,
      webManaged: true,
      backend: {
        webManaged: true,
        getStatus: async () => ({ mode: 'enterprise' }),
        getSkills: async () => ({ skills: [] }),
        setSkillSubscription: async () => ({ saved: true }),
        getMcps: async () => ({ mcps: [] }),
        setMcpSubscription: async () => ({ saved: true }),
        getPlugins: async () => ({ plugins: [] }),
        installPlugin: async (name) => {
          bridgeCalls.push(['install', name])
          return { installed: true, plugins: [{ name, installed: true, satisfied: true }] }
        },
        removePlugin: async (name) => {
          bridgeCalls.push(['remove', name])
          return { removed: true, plugins: [] }
        },
        installAllPlugins: async () => {
          bridgeCalls.push(['installAll'])
          return { ok: true, attempted: 1, succeeded: 1, failed: 0, errors: [], plugins: [] }
        },
        getQuotas: async () => ({ quotas: [] }),
        getAccount: async () => ({}),
        revokeDevice: async () => ({}),
        changePassword: async () => ({ ok: true }),
        getPreferences: async () => ({}),
        updatePreferences: async () => ({}),
        listSessions: async () => ({ sessions: [] }),
        syncSessions: async () => ({ ok: true, synced: 0 }),
        syncPersonalSchedules: async () => ({ ok: true, synced: 0, disabledExternalIds: [] }),
        syncNow: async () => ({ ok: true }),
        enterpriseAction: async (action) => {
          bridgeCalls.push(['action', action])
          return { ok: true }
        },
      },
    })
    const fallbackRpc = createWorkbenchRemoteService({ enterprise: true, webManaged: true })
    delete process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']
    const fallbackStatus = await fallbackRpc.getStatus()
    assert.equal(fallbackStatus.desktopVersion, manifest.version, 'workbench-rpc fallback desktopVersion must match release version')
    process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET'] = bridge.socketEndpoint
    process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN'] = bridge.token
    const fakeHmrCtx = {
      get: (key) => key === 'hmr'
        ? {
            runExclusive: async (fn) => fn(),
            reconcileProfile: async () => {
              hmrReconciles += 1
              return { warnings: [], pending: [] }
            },
          }
        : undefined,
    }
    const rpc = createWorkbenchRemoteService({ enterprise: true, webManaged: true }, () => fakeHmrCtx)
    const inst = await rpc.installPlugin('dsh-context')
    assert.equal(inst.installed, true)
    const rem = await rpc.removePlugin('dsh-context')
    assert.equal(rem.removed, true)
    const all = await rpc.installAllPlugins()
    assert.equal(all.succeeded, 1)
    const syncRes = await rpc.enterpriseAction('sync')
    assert.equal(syncRes.ok, true)
    assert.deepEqual(bridgeCalls, [['install', 'dsh-context'], ['remove', 'dsh-context'], ['installAll'], ['action', 'sync']])
    assert.equal(hmrReconciles, 4, 'successful plugin install/remove/installAll/sync must trigger HMR profile reconciliation')
    console.log('✓ workbench-rpc plugin mutations and HMR live reconcile trigger verified')
  } finally {
    if (prevSocket === undefined) delete process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']
    else process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET'] = prevSocket
    if (prevToken === undefined) delete process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']
    else process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN'] = prevToken
    await bridge?.close()
    rmSync(bridgeTmp, { recursive: true, force: true })
  }
}

  Object.assign(ctx, { hostModule })
}
