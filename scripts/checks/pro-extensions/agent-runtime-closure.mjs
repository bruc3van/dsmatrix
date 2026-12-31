import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT_DIR, bundleAndImport, scratch } from './harness.mjs'

function makeElectronStubPlugin(name, handlersGlobalKey) {
  return {
    name,
    setup(buildCtx) {
      buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: name }))
      buildCtx.onLoad({ filter: /.*/, namespace: name }, () => ({
        contents: `
          const store = globalThis[${JSON.stringify(handlersGlobalKey)}];
          export const ipcMain = {
            handle(channel, fn) { store.handlers.set(channel, fn); },
            removeHandler(channel) { store.handlers.delete(channel); },
          };
          export const app = {
            isPackaged: false,
            getLocale: () => 'zh-CN',
            getPath: () => store.userDataDir || '/tmp',
            getAppMetrics: () => [],
          };
          export const clipboard = { writeText() {} };
          export const dialog = { async showSaveDialog() { return { canceled: true }; } };
          export const session = { defaultSession: { async resolveProxy() { return 'DIRECT'; } } };
          export const shell = { async openExternal() {}, showItemInFolder() {} };
          export const nativeTheme = { shouldUseDarkColors: false };
          export const net = {};
          export class BrowserWindow {}
        `,
        loader: 'js',
      }))
    },
  }
}

export async function runAgentRuntimeClosureChecks(ctx) {
  const { runtimeMod } = ctx
  const closureRoot = join(scratch, 'agent-runtime-closure')
  mkdirSync(closureRoot, { recursive: true })

  // Shared stub bundled runtime with full 5 office/data libraries.
  const fullBundledDir = join(closureRoot, 'primary-runtime-full')
  const fullBinDir = join(fullBundledDir, 'dependencies', 'python', 'bin')
  mkdirSync(fullBinDir, { recursive: true })
  writeFileSync(join(fullBinDir, 'python3'), '#!/bin/sh\n', 'utf8')
  writeFileSync(join(fullBundledDir, 'dependencies', 'python', 'python.exe'), 'exe', 'utf8')
  writeFileSync(join(fullBundledDir, 'runtime.json'), JSON.stringify({
    desktopVersion: '2.3.0',
    platform: process.platform,
    arch: process.arch,
    python: '3.12.14',
    pythonPackages: { 'python-docx': '1.1.2', openpyxl: '3.1.5', 'python-pptx': '1.0.2', pdfplumber: '0.11.0', pandas: '2.2.3' },
  }), 'utf8')

  // Minimal bundled runtime without office libraries.
  const bareBundledDir = join(closureRoot, 'primary-runtime-bare')
  const bareBinDir = join(bareBundledDir, 'dependencies', 'python', 'bin')
  mkdirSync(bareBinDir, { recursive: true })
  writeFileSync(join(bareBinDir, 'python3'), '#!/bin/sh\n', 'utf8')
  writeFileSync(join(bareBundledDir, 'dependencies', 'python', 'python.exe'), 'exe', 'utf8')
  writeFileSync(join(bareBundledDir, 'runtime.json'), JSON.stringify({
    desktopVersion: '2.3.0',
    platform: process.platform,
    arch: process.arch,
    python: '3.12.14',
    pythonPackages: {},
  }), 'utf8')

  const fakeLocalBin = join(closureRoot, 'fake-local-bin')
  mkdirSync(fakeLocalBin, { recursive: true })
  const fakeLocalPy = join(fakeLocalBin, 'python3')
  writeFileSync(fakeLocalPy, '#!/bin/sh\nif [ "$1" = "-c" ]; then echo "3 14 4"; exit 0; fi\nexit 0\n', 'utf8')
  if (process.platform !== 'win32') chmodSync(fakeLocalPy, 0o755)

  const settingsMod = await bundleAndImport('src/pro/client-settings.ts', 'closure-client-settings')
  const ipcChannelsMod = await bundleAndImport('src/pro/ipc-channels.ts', 'closure-ipc-channels')

  // Gap 6a: ClientSettings isolates agentPythonSource and enterpriseAgentPythonSource.
  const settingsHome = join(closureRoot, 'settings-home')
  const settingsStore = settingsMod.createClientSettingsStore(settingsHome)
  settingsStore.patchSettings({ agentPythonSource: 'auto', enterpriseAgentPythonSource: 'bundled' })
  assert.deepEqual(
    { personal: settingsStore.loadSettings().agentPythonSource, ent: settingsStore.loadSettings().enterpriseAgentPythonSource },
    { personal: 'auto', ent: 'bundled' },
  )
  settingsStore.patchSettings({}, ['enterpriseAgentPythonSource'])
  assert.equal(settingsStore.loadSettings().agentPythonSource, 'auto')
  assert.equal(settingsStore.loadSettings().enterpriseAgentPythonSource, undefined)

  // Gap 1: Direct execution of registerAgentRuntimeIpcHandlers (enforced rejection, local-first opt-in, deferred restart, revert & recheck).
  const ipcState = { handlers: new Map(), userDataDir: closureRoot }
  globalThis.__agentRuntimeIpcTest = ipcState
  try {
    const ipcMod = await bundleAndImport('src/pro/ipc-agent-runtime-handlers.ts', 'closure-ipc-agent-runtime', {
      external: [],
      plugins: [makeElectronStubPlugin('electron-stub-ipc-ar', '__agentRuntimeIpcTest')],
    })

    const ipcHome = join(closureRoot, 'ipc-home')
    const ipcSettings = settingsMod.createClientSettingsStore(ipcHome)
    ipcSettings.patchSettings({ agentPythonSource: 'auto' })
    const enterpriseActive = true
    let orgMode = 'bundled'
    let activeHostEffectivePython = 'bundled'
    let restartPending = false
    let relaunchCount = 0
    let reportCount = 0
    let activeTasks = true
    let localProbe = { kind: 'found', version: '3.14.4', path: fakeLocalPy }
    let cachedProbe = undefined
    let currentState = runtimeMod.resolveEffectiveAgentRuntime({
      clientHome: ipcHome,
      bundledPrimaryRuntime: fullBundledDir,
      preferredMode: 'bundled',
    })

    const makePolicy = () => (orgMode === 'local-first' ? { python: 'local-first' } : { python: 'bundled' })
    ipcMod.registerAgentRuntimeIpcHandlers({
      clientHome: ipcHome,
      enterprise: {
        active: () => enterpriseActive,
        pythonMode: () => (enterpriseActive ? orgMode : 'local-first'),
        reportAgentRuntimeChange: () => { reportCount += 1 },
      },
      assertProductSender: () => {},
      isChineseLocale: () => true,
      broadcastStatus: () => {},
      relaunchClient: () => { relaunchCount += 1 },
      loadSettings: () => ipcSettings.loadSettings(),
      patchSettings: (patch, unset) => ipcSettings.patchSettings(patch, unset),
      refreshActiveAgentRuntime: (s) => {
        const pref = !enterpriseActive
          ? (s.agentPythonSource === 'bundled' ? 'bundled' : 'local-first')
          : (orgMode === 'bundled' ? 'bundled' : (s.enterpriseAgentPythonSource === 'bundled' ? 'bundled' : 'local-first'))
        currentState = runtimeMod.resolveEffectiveAgentRuntime({
          clientHome: ipcHome,
          bundledPrimaryRuntime: fullBundledDir,
          policy: enterpriseActive ? makePolicy() : undefined,
          preferredMode: pref,
        })
        return currentState
      },
      clearLocalPythonCache: () => { cachedProbe = undefined },
      inspectQuit: async () => ({ activeTasks, scheduledTasks: false }),
      openShellConfirmModal: async () => 0,
      getAgentRuntimeRestartPending: () => restartPending,
      setAgentRuntimeRestartPending: (p) => { restartPending = p },
      warmLocalPythonObservation: async () => { cachedProbe = localProbe },
      getLocalPythonObservation: () => ({ probe: cachedProbe }),
      getActiveHostEffectivePython: () => activeHostEffectivePython,
      getActiveHostPrimaryRuntimeDir: () => fullBundledDir,
      getActiveHostBundledOfficeAvailable: () => true,
      copyDiagnosticsSummary: async () => ({ ok: true }),
    })

    const setSource = ipcState.handlers.get(ipcChannelsMod.PRO_IPC.agentRuntimeSetSource)
    const recheck = ipcState.handlers.get(ipcChannelsMod.PRO_IPC.agentRuntimeRecheck)
    assert.equal(typeof setSource, 'function')
    assert.equal(typeof recheck, 'function')

    // 1a. Enterprise enforced bundled rejects downgrade to auto.
    const rejected = await setSource({}, 'auto', { confirmInPage: true })
    assert.equal(rejected.saved, false)
    assert.equal(ipcSettings.loadSettings().enterpriseAgentPythonSource, undefined)

    // 1b. Enterprise explicit local-first running local Python: opt-in to bundled with activeTasks defers restart and does NOT prematurely report.
    orgMode = 'local-first'
    activeHostEffectivePython = 'local'
    reportCount = 0
    relaunchCount = 0
    const deferred = await setSource({}, 'bundled', { confirmInPage: true })
    assert.equal(deferred.saved, true)
    assert.equal(deferred.restartRequired, true)
    assert.equal(deferred.activeTasks, true)
    assert.equal(restartPending, true)
    assert.equal(relaunchCount, 0)
    assert.equal(reportCount, 0, 'deferred restart must not prematurely report unapplied runtime to server')
    assert.equal(ipcSettings.loadSettings().enterpriseAgentPythonSource, 'bundled')
    assert.equal(ipcSettings.loadSettings().agentPythonSource, 'auto', 'personal preference must remain untouched')

    // 1c. Reverting back to auto before restart matches activeHostEffectivePython='local' -> clears restartPending, zero relaunch!
    activeTasks = false
    const reverted = await setSource({}, 'auto', { confirmInPage: true })
    assert.equal(reverted.saved, true)
    assert.equal(reverted.restartRequired, undefined)
    assert.equal(restartPending, false)
    assert.equal(relaunchCount, 0, 'reverting back to running Host runtime must not relaunch')
    assert.equal(reportCount, 1)

    // 1d. Auto mode with NO local Python (running bundled): switching to bundled needs no restart.
    activeHostEffectivePython = 'bundled'
    localProbe = { kind: 'none' }
    const noRestartNeeded = await setSource({}, 'bundled', { confirmInPage: true })
    assert.equal(noRestartNeeded.saved, true)
    assert.equal(noRestartNeeded.restartRequired, undefined)
    assert.equal(restartPending, false)
    assert.equal(relaunchCount, 0)

    // 1e. Recheck sets restartPending when effective Python diverges, and clears it when matching running Host.
    ipcSettings.patchSettings({ enterpriseAgentPythonSource: 'auto' })
    localProbe = { kind: 'found', version: '3.14.4', path: fakeLocalPy }
    activeHostEffectivePython = 'bundled'
    const recheckDiff = await recheck({})
    assert.equal(recheckDiff.ok, true)
    assert.equal(recheckDiff.restartRequired, true)
    assert.equal(restartPending, true)

    activeHostEffectivePython = 'local'
    const recheckAligned = await recheck({})
    assert.equal(recheckAligned.ok, true)
    assert.equal(recheckAligned.restartRequired, false)
    assert.equal(restartPending, false, 'recheck must clear restartPending once target matches running Host')
  } finally {
    Reflect.deleteProperty(globalThis, '__agentRuntimeIpcTest')
  }

  // Gap 2: desktop-diagnostics.ts effectiveRuntimePreferredMode, enterpriseEnforced & syncLiveEnterpriseAgentRuntime.
  const diagStubState = { handlers: new Map(), userDataDir: closureRoot }
  globalThis.__desktopDiagTest = diagStubState
  try {
    const diagMod = await bundleAndImport('src/pro/desktop-diagnostics.ts', 'closure-desktop-diagnostics', {
      external: [],
      plugins: [makeElectronStubPlugin('electron-stub-diag', '__desktopDiagTest')],
    })
    const diagHome = join(closureRoot, 'diag-home')
    const diagSettings = settingsMod.createClientSettingsStore(diagHome)
    let entActive = true
    let entPolicy = undefined
    const sharedState = {
      activePrimaryRuntimeDir: fullBundledDir,
      activeHostPrimaryRuntimeDir: fullBundledDir,
      activeAgentRuntime: undefined,
      activeHostEffectivePython: 'bundled',
      activeHostBundledOfficeAvailable: true,
      activeHostRuntimeReport: undefined,
      activeHostProxySignature: undefined,
      activeHostRegistrySignature: undefined,
      nodeModeRestartRequired: false,
      lastEnterpriseRuntimeSig: '',
      agentRuntimeRestartPending: false,
      liveAgentRuntimeSyncChain: Promise.resolve(),
      lastHostBaseEnv: { PATH: fakeLocalBin },
      cachedLocalPython: undefined,
      localPythonWarmingKey: undefined,
      localPythonWarmingPromise: undefined,
      activeBundledDshVersion: '0.4.0',
      activeDshHome: join(diagHome, 'enterprise', 'dsh'),
      resolvedSystemProxy: undefined,
      activeShellError: { message: '' },
    }
    const diag = diagMod.createDesktopDiagnostics({
      clientHome: diagHome,
      desktopVersion: '2.3.0',
      defaultEmergencyStopShortcut: 'CommandOrControl+Alt+Shift+Escape',
      state: sharedState,
      isChineseLocale: () => true,
      resolveBrandName: () => 'DSMatrix',
      legacyScope: () => 'enterprise',
      loadSettings: () => diagSettings.loadSettings(),
      enterprise: () => ({
        active: () => entActive,
        agentRuntimePolicy: () => (entActive ? entPolicy : undefined),
        pythonMode: () => (!entActive ? 'local-first' : (entPolicy?.python ?? 'bundled')),
        status: () => ({ mode: entActive ? 'server' : 'personal' }),
        reportAgentRuntimeChange: () => {},
        diagnostics: () => null,
        source: { kind: 'none' },
        managedUpdates: () => undefined,
        activeEnterpriseCa: () => undefined,
      }),
      updater: () => ({ getState: () => ({ phase: 'idle' }) }),
      diagnosticsRecorder: {},
      electronOmitCredsFetch: fetch,
      broadcastStatus: () => {},
      flushRendererErrorSuppressed: () => {},
      computeEffectiveDshHome: () => join(diagHome, 'enterprise', 'dsh'),
      readDshEnvOverride: () => undefined,
      getMainWindow: () => undefined,
      getHostState: () => ({ pid: 12345 }),
      getShellWindow: () => undefined,
      isEmergencyStopLatched: () => false,
      getEmergencyStopLastError: () => undefined,
      isEmergencyStopShortcutRegistered: () => false,
    })

    // Default enterprise mode (unspecified policy) -> bundled & enterpriseEnforced=true.
    assert.equal(diag.effectiveRuntimePreferredMode(diagSettings.loadSettings()), 'bundled')
    const defaultSnap = diag.buildStatusSnapshot()
    assert.equal(defaultSnap.agentRuntime.mode, 'bundled')
    assert.equal(defaultSnap.agentRuntime.enterpriseEnforced, true)

    // Explicit local-first -> enterpriseEnforced=false, respects enterpriseAgentPythonSource.
    entPolicy = { python: 'local-first' }
    assert.equal(diag.effectiveRuntimePreferredMode(diagSettings.loadSettings()), 'local-first')
    const localFirstSnap = diag.buildStatusSnapshot()
    assert.equal(localFirstSnap.agentRuntime.enterpriseEnforced, false)
    diagSettings.patchSettings({ enterpriseAgentPythonSource: 'bundled' })
    assert.equal(diag.effectiveRuntimePreferredMode(diagSettings.loadSettings()), 'bundled')
    diagSettings.patchSettings({}, ['enterpriseAgentPythonSource'])

    // Live enterprise policy switch from bundled -> local-first populates cachedLocalPython asynchronously,
    // sets agentRuntimeRestartPending when local Python exists, and keeps overlay absent for Option A.
    diag.syncLiveEnterpriseAgentRuntime()
    await sharedState.liveAgentRuntimeSyncChain
    if (process.platform !== 'win32') {
      assert.equal(sharedState.cachedLocalPython?.probe.kind, 'found')
      assert.equal(sharedState.agentRuntimeRestartPending, true)
      assert.equal(existsSync(join(diagHome, 'desktop-agent-runtime.patch.yml')), false, 'Option A keeps overlay absent when bundled office libs ready')
    }

    // With bare bundled runtime (no office libs), live switch writes the disable overlay.
    sharedState.activePrimaryRuntimeDir = bareBundledDir
    sharedState.lastEnterpriseRuntimeSig = ''
    diag.syncLiveEnterpriseAgentRuntime()
    await sharedState.liveAgentRuntimeSyncChain
    if (process.platform !== 'win32') {
      assert.equal(existsSync(join(diagHome, 'desktop-agent-runtime.patch.yml')), true, 'bare bundled runtime writes user pythonEnvironment overlay')
    }

    // Personal mode follows agentPythonSource independently.
    entActive = false
    diagSettings.patchSettings({ agentPythonSource: 'bundled' })
    assert.equal(diag.effectiveRuntimePreferredMode(diagSettings.loadSettings()), 'bundled')
  } finally {
    Reflect.deleteProperty(globalThis, '__desktopDiagTest')
  }

  // Gap 5: Verify upstream web-app/cordis.patch.yml + desktop-agent-runtime.patch.yml Option A contract.
  const webAppPatch = readFileSync(
    join(ROOT_DIR, 'upstream', 'deepseek-harness', 'packages', 'bundle', 'web-app', 'cordis.patch.yml'),
    'utf8',
  )
  assert.ok(webAppPatch.includes('id: workspace-dependencies'), 'upstream web-app patch mounts workspace-dependencies')
  assert.ok(webAppPatch.includes('DSH_PRIMARY_RUNTIME'), 'upstream workspace-dependencies & skill-office gate on DSH_PRIMARY_RUNTIME')
  assert.ok(webAppPatch.includes("id: skill-office") && webAppPatch.includes("'workspace-dependencies' : 'user'"))
  const overlayHome = join(closureRoot, 'overlay-contract')
  mkdirSync(overlayHome, { recursive: true })
  assert.equal(runtimeMod.syncAgentRuntimeOverlayPatch(overlayHome, 'local', { bundledOfficeAvailable: true }), undefined)
  assert.equal(existsSync(join(overlayHome, 'desktop-agent-runtime.patch.yml')), false)
  const bareOverlay = runtimeMod.syncAgentRuntimeOverlayPatch(overlayHome, 'local', { bundledOfficeAvailable: false })
  assert.ok(bareOverlay && existsSync(bareOverlay))
  const bareYaml = readFileSync(bareOverlay, 'utf8')
  assert.ok(bareYaml.includes('id: workspace-dependencies') && bareYaml.includes('disabled: true'))
  assert.ok(bareYaml.includes('id: skill-office') && bareYaml.includes('pythonEnvironment: user'))

  // Gap 6b: confirmAndSignOutOrganisation clears enterpriseAgentPythonSource while preserving personal agentPythonSource.
  const dialogsStubState = { handlers: new Map(), userDataDir: closureRoot }
  globalThis.__shellDialogsTest = dialogsStubState
  try {
    const dialogsMod = await bundleAndImport('src/pro/shell-dialogs.ts', 'closure-shell-dialogs', {
      external: [],
      plugins: [makeElectronStubPlugin('electron-stub-dialogs', '__shellDialogsTest')],
    })
    const signOutHome = join(closureRoot, 'signout-home')
    const signOutSettings = settingsMod.createClientSettingsStore(signOutHome)
    signOutSettings.patchSettings({ agentPythonSource: 'bundled', enterpriseAgentPythonSource: 'bundled' })
    let signedOut = false
    let relaunched = false
    const dialogs = dialogsMod.createShellDialogs({
      clientHome: signOutHome,
      userHome: signOutHome,
      desktopVersion: '2.3.0',
      state: {
        activeDshHome: undefined,
        activeBundledDshVersion: '0.4.0',
        activePrimaryRuntimeDir: fullBundledDir,
        lastEnterpriseRuntimeSig: '',
        mandatoryUpdateEnforcing: false,
        mandatoryUpdatePromptOpen: false,
        signingOut: false,
        signOutPrompting: false,
        enterpriseRetiring: false,
        fatalErrorShowing: false,
        activeShellEnterprise: undefined,
        activeShellError: { message: '' },
      },
      isChineseLocale: () => true,
      resolveBrandName: () => 'DSMatrix',
      loadSettings: () => signOutSettings.loadSettings(),
      patchSettings: (patch, unset) => signOutSettings.patchSettings(patch, unset),
      hasSettingsFile: () => signOutSettings.hasSettingsFile(),
      enterprise: () => ({
        active: () => true,
        status: () => ({ mode: 'server', organization: 'Acme' }),
        stop: () => {},
        signOut: async () => { signedOut = true },
        source: { kind: 'server', enrollment: { server: 'https://acme.example' } },
      }),
      updater: { getState: () => ({ phase: 'idle' }) },
      diagnosticsRecorder: { markMilestone() {} },
      electronOmitCredsFetch: fetch,
      secretCodec: async () => ({ isAvailable: () => false, seal: (v) => v, open: (v) => v }),
      showNativePermissionBox: async () => ({ response: 0 }),
      applyProxyToAllSessions: async () => undefined,
      applyEnterpriseTlsToAllSessions: () => {},
      computeEffectiveDshHome: () => join(signOutHome, 'dsh'),
      legacyScope: () => 'enterprise',
      matchesLegacyTarget: () => false,
      refreshActiveAgentRuntime: () => undefined,
      enterpriseRuntimeSignature: () => '',
      syncEnterprisePreBootControls: () => {},
      showBootSplash: () => {},
      closeBootSplash: () => {},
      releaseBootKeepAlive: () => {},
      bringWindowToFront: () => {},
      restoreWindowsAfterUpdateFailure: () => {},
      relaunchClient: () => { relaunched = true },
      quitClient: () => {},
      getMainWindow: () => undefined,
      getShellWindow: () => undefined,
      openShellModal: async () => null,
      stopHostAndRecord: async () => {},
      acquireBootKeepAlive: () => {},
      syncPolicySnapshot: () => '',
      syncTray: () => {},
      broadcastStatus: () => {},
      unregisterEmergencyStopShortcut: () => {},
      stopDeviceRunPoller: async () => {},
    })
    const res = await dialogs.confirmAndSignOutOrganisation(true)
    assert.equal(res.ok, true)
    assert.equal(signedOut, true)
    assert.equal(relaunched, true)
    assert.equal(signOutSettings.loadSettings().enterpriseAgentPythonSource, undefined, 'sign-out must clear enterpriseAgentPythonSource')
    assert.equal(signOutSettings.loadSettings().agentPythonSource, 'bundled', 'sign-out must preserve personal agentPythonSource')
  } finally {
    Reflect.deleteProperty(globalThis, '__shellDialogsTest')
  }
}
