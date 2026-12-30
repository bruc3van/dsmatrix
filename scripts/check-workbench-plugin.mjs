/**
 * Verification for `.build/workbench-plugin`, SVG logo sanitization, and Agent runtime copy helpers.
 * @module desktop/scripts/check-workbench-plugin
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { checkLegacyWorkbench } from './lib/legacy-workbench.mjs'
import { hasOnePxNeutralBorder, isHoverHoverMedia, scanJsxOpeningTags } from './lib/ui-guard-utils.mjs'
import { build } from 'esbuild'
import { logoToSafeImageUrl, validateSafeLogoSvg } from '@dsmatrix/protocol'

const APP_DIR = fileURLToPath(new URL('..', import.meta.url))
const PLUGIN_DIR = join(APP_DIR, '.build', 'workbench-plugin')

assert.ok(existsSync(join(PLUGIN_DIR, 'package.json')), 'missing .build/workbench-plugin/package.json (run npm run build)')
assert.ok(existsSync(join(PLUGIN_DIR, 'lib', 'index.js')), 'missing .build/workbench-plugin/lib/index.js')
assert.ok(existsSync(join(PLUGIN_DIR, 'lib', 'client.js')), 'missing .build/workbench-plugin/lib/client.js')

const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
assert.equal(manifest.name, '@dsmatrix/workbench-plugin')
assert.equal(manifest.dsh?.client?.platform, 'web')
assert.equal(manifest.exports?.['./client'], './lib/client.js')

const hostModule = await import(pathToFileURL(join(PLUGIN_DIR, 'lib', 'index.js')).href)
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

const tempDir = mkdtempSync(join(tmpdir(), 'dsh-workbench-plugin-check-'))
try {
  const cleanSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0%" stop-color="#000"/></linearGradient></defs><circle fill="url(#g)" cx="12" cy="12" r="10"/></svg>'
  assert.equal(validateSafeLogoSvg('  ' + cleanSvg + '  '), cleanSvg)
  assert.ok(logoToSafeImageUrl('<svg viewBox="0 0 24 24"><rect width="20" height="20"/></svg>')?.startsWith('data:image/svg+xml;charset=utf-8,'))
  const cleanPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  assert.equal(validateSafeLogoSvg(cleanPng), cleanPng)
  for (const bad of [
    '<svg><script>alert(1)</script></svg>',
    '<svg onload="alert(1)"><rect width="10" height="10"/></svg>',
    '<svg><foreignObject><div>hi</div></foreignObject></svg>',
    '<svg><a href="javascript:alert(1)"><rect/></a></svg>',
    '<svg><a href="jav&#x61;script:alert(1)"><rect/></a></svg>',
    '<svg><rect fill="url(//evil.example/x)"/></svg>',
    '<svg><style>svg{background:red}</style></svg>',
    '<svg><animate attributeName="x" to="10"/></svg>',
    '<svg><set attributeName="x" to="10"/></svg>',
    '<svg><image href="https://evil.example/x.png"/></svg>',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'https://evil.example/logo.png',
    'not an svg',
    '<svg>' + 'a'.repeat(17_000) + '</svg>',
    'data:image/png;base64,' + 'A'.repeat(70_000),
  ]) {
    assert.throws(() => validateSafeLogoSvg(bad), 'must reject unsafe SVG: ' + bad.slice(0, 40))
  }
  console.log('✓ SVG/raster logo sanitizer accepts clean SVG & PNG/WebP data URLs and blocks XSS/external vectors')

  // Execute the built client ModuleLoader factory against DSH's real locale.getSnapshot() shape ({ active, revision }).
  let loadedModule
  const enterpriseStatus = {
    mode: 'local',
    targetUrl: 'http://127.0.0.1:3080',
    desktopVersion: '0.8.2',
    dshVersion: '0.2.2-rc.5',
    canSwitch: true,
    trayIconEnabled: true,
    legacyAgentRuntimePresent: true,
    bundledMarketEnabled: true,
    agentRuntime: {
      platform: 'win-x64',
      supportedPlatform: true,
      mode: 'bundled',
      enterpriseActive: true,
      enterpriseEnforced: true,
      personalPythonSource: 'auto',
      autoImportDisabled: false,
      python: { kind: 'bundled', version: '3.12.16', dir: 'C:\\Users\\ada\\dsh\\runtimes\\agent\\current' },
      officeLibraries: 'ready',
      bundledVersion: '3.12.16-r1',
      installedVersion: '3.12.16-r1',
      trust: 'official-signed',
      integrity: 'ok',
      repairing: false,
    },
    enterprise: {
      mode: 'server',
      organization: 'Acme Corp',
      user: 'ada@acme.example',
      revision: 3,
      problems: [],
      branding: { appName: 'Acme AI', workbenchTitle: 'Acme Space' },
    },
  }
  let statusListener
  let navigateListener
  let quotasCallCount = 0
  let quotasResponse = { ok: true, timeZone: 'UTC', quotas: [] }
  let pendingQuotasHandler = null
  const fakeStyles = new Map()
  const fakeDocument = {
    documentElement: { lang: 'en-US' },
    head: {
      tagName: 'HEAD',
      appendChild: (el) => { if (el.id) fakeStyles.set(el.id, el); return el },
    },
    getElementById: (id) => fakeStyles.get(id) ?? null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      remove() { if (this.id) fakeStyles.delete(this.id) },
    }),
  }
  const fakeWindow = {
    __ModuleLoader__: { load: (entry) => { loadedModule = entry } },
    document: fakeDocument,
    desktop: {
      platform: 'win32',
      versions: { electron: '44', chrome: '130', node: '22' },
      connection: {
        getStatus: async () => enterpriseStatus,
        enterpriseSkills: async () => ({ ok: true, skills: [] }),
        enterpriseMcps: async () => ({ ok: true, mcps: [] }),
        enterpriseQuotas: async () => {
          quotasCallCount += 1
          if (pendingQuotasHandler !== null) return pendingQuotasHandler()
          return quotasResponse
        },
        subscribe: (listener) => { statusListener = listener; return () => {} },
        setTrayIconEnabled: async (enabled) => ({ saved: true, trayIconEnabled: enabled }),
      },
      agentRuntime: {
        setSource: async () => ({ saved: true }),
        importZip: async () => ({ ok: true, version: '3.12.16-r1' }),
        cleanupLegacy: async () => ({ ok: true, removed: true }),
        installBuiltin: async () => ({ ok: true, version: '3.12.16-r1' }),
        recheck: async () => ({ ok: true }),
        repair: async () => ({ ok: true }),
        remove: async () => ({ ok: true }),
        copyInfo: async () => ({ ok: true }),
      },
      update: {
        getStatus: async () => ({ phase: 'idle', currentVersion: '0.8.2', info: null, progress: null, error: null, dismissed: false }),
        subscribe: () => () => {},
      },
      workbench: {
        notifyMounted: () => {},
        onNavigate: (listener) => { navigateListener = listener; return () => {} },
      },
    },
  }
  vm.runInNewContext(clientBundle, {
    window: fakeWindow,
    globalThis: fakeWindow,
    document: fakeDocument,
  })
  assert.ok(loadedModule !== undefined && typeof loadedModule.factory === 'function')

  const jsxStub = (type, props) => ({ type, props })
  const exportedClient = loadedModule.factory((id) => {
    if (id === 'react') {
      return {
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
        useMemo: (factory) => factory(),
        useCallback: (fn) => fn,
        useRef: (v) => ({ current: v }),
      }
    }
    if (id === 'react-dom') {
      return { createPortal: (node) => node }
    }
    if (id === 'react/jsx-runtime') {
      return { jsx: jsxStub, jsxs: jsxStub, Fragment: Symbol('Fragment') }
    }
    return {}
  })
  assert.equal(typeof exportedClient.apply, 'function')

  let currentLocale = { active: 'zh', revision: 1 }
  const registrations = []
  const events = []
  let mockKbSyncAuthError
  let mockKbListError
  let mockKbListThrow
  const fakeRemoteKnowledge = {
    getSnapshot: async () => ({
      ok: true,
      value: {
        enabled: true,
        knowledgeDir: '/tmp/kb',
        syncing: false,
        updatedAt: Date.now(),
        spaces: [{
          id: 'kbs_docs',
          slug: 'docs',
          name: 'Engineering Docs',
          permission: 'read',
          syncPolicy: 'auto',
          subscribed: true,
          status: 'synced',
          fileCount: 1,
          totalBytes: 12,
          syncedFiles: 1,
        }],
      },
    }),
    watch: async function * () {},
    syncNow: async () => ({
      ok: true,
      value: {
        enabled: true,
        knowledgeDir: '/tmp/kb',
        syncing: false,
        ...(mockKbSyncAuthError !== undefined ? { authError: mockKbSyncAuthError } : {}),
        updatedAt: Date.now(),
        spaces: [],
      },
    }),
    setSubscription: async () => ({
      ok: true,
      value: { enabled: true, knowledgeDir: '/tmp/kb', syncing: false, updatedAt: Date.now(), spaces: [] },
    }),
    listSpaceDocuments: async () => {
      if (mockKbListThrow !== undefined) throw mockKbListThrow
      return mockKbListError !== undefined
        ? { ok: false, error: mockKbListError }
        : { ok: true, value: [] }
    },
    previewDocument: async () => ({
      ok: true,
      value: { kind: 'markdown', fileName: 'secret.md', relPath: 'secret.md', mimeType: 'text/markdown', sizeBytes: 12, text: '# Secret' },
    }),
    downloadDocument: async () => ({
      ok: true,
      value: { fileName: 'secret.md', relPath: 'secret.md', mimeType: 'text/markdown', sizeBytes: 12, base64: 'IyBTZWNyZXQ=' },
    }),
  }
  let deferredKbMount
  const fakeCtx = {
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    inject: (deps, cb) => {
      if (deps.includes('remote:knowledge')) {
        deferredKbMount = () => cb({ ...fakeCtx, remote: { knowledge: fakeRemoteKnowledge } })
        return () => {}
      }
      return cb(fakeCtx)
    },
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
      getSnapshot: () => currentLocale,
      subscribe: () => () => {},
    },
    layout: {
      selectPanel: (id) => { events.push(`select:${id}`) },
      panelInfo: { getSnapshot: () => ({ activePanel: 'dsmatrix-workbench' }), subscribe: () => () => {} },
    },
    slots: {
      inject: (_key, cb) => cb(),
      register: (options, component) => {
        const key = options.key ?? options.id ?? ''
        events.push(`register:${options.name}:${key}`)
        const entry = { options, component }
        registrations.push(entry)
        return () => {
          events.push(`dispose:${options.name}:${key}`)
          const idx = registrations.indexOf(entry)
          if (idx >= 0) registrations.splice(idx, 1)
        }
      },
    },
  }
  exportedClient.apply(fakeCtx)
  await new Promise((resolve) => { setTimeout(resolve, 10) })

  const mainReg = registrations.find(r => r.options.name === 'main')
  const sidebarReg = registrations.find(r => r.options.name === 'sidebar.panellist')
  const brandMarkReg = registrations.find(r => r.options.name === 'sidebar.brand.mark')
  const brandNameReg = registrations.find(r => r.options.name === 'sidebar.brand.name')
  assert.ok(mainReg !== undefined && sidebarReg !== undefined, 'expected enterprise workbench slots registered')
  assert.ok(brandMarkReg !== undefined && brandNameReg !== undefined, 'expected sidebar brand slots registered')
  assert.equal(registrations.find(r => r.options.name === 'settings.section'), undefined, 'settings.section must never register in enterprise mode')
  assert.equal(sidebarReg.options.label(), 'Acme Space')

  // Verify rewriteBrandTitle directly (main-process page-title-updated owns live window title rewriting).
  const { rewriteBrandTitle } = await import(pathToFileURL(join(APP_DIR, 'src/workbench-plugin/client/shared/brand-title.ts')).href)
  assert.equal(rewriteBrandTitle('工作区 — DSH 本地构建', 'Acme AI').title, '工作区 — Acme AI')
  assert.equal(rewriteBrandTitle('DeepSeek Harness', 'Acme AI').title, 'Acme AI')
  assert.equal(rewriteBrandTitle('会话 A — DeepSeek Harness', 'DeepSeek Harness Enterprise', 'Acme AI').title, '会话 A — DeepSeek Harness Enterprise')
  assert.equal(rewriteBrandTitle('DeepSeek Harness Enterprise · Chat', 'DeepSeek Harness Enterprise', 'DeepSeek Harness Enterprise').title, 'DeepSeek Harness Enterprise · Chat')
  assert.equal(rewriteBrandTitle('DeepSeek Harness Enterprise: Settings', 'DeepSeek Harness Enterprise', 'DeepSeek Harness Enterprise').title, 'DeepSeek Harness Enterprise: Settings')
  assert.equal(rewriteBrandTitle('DSMatrix: Settings', 'DSMatrix Pro', 'DeepSeek Harness Enterprise').title, 'DSMatrix Pro: Settings')

  const mainProps = mainReg.options.inject()
  assert.equal(typeof mainProps.onRepinToSidebar, 'function')
  assert.equal(typeof mainProps.knowledgeActions?.listSpaceDocuments, 'function', 'knowledgeActions facade exists before remote.knowledge resolves')
  const beforeKbMount = await mainProps.knowledgeActions.listSpaceDocuments('kbs_viewonly')
  assert.equal(beforeKbMount.ok, false, 'facade returns unavailable before remote.knowledge mounts')
  assert.equal(typeof deferredKbMount, 'function', 'expected deferred remote.knowledge injection callback')
  deferredKbMount()
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  const afterKbMount = await mainProps.knowledgeActions.listSpaceDocuments('kbs_viewonly')
  assert.equal(afterKbMount.ok, true, 'cached facade delegates to live knowledgeActions after delayed mount')
  mockKbListError = { code: 'gateway/internal', message: 'client api: knowledge/listSpaceDocuments failed: Failed to fetch' }
  const transportFail = await mainProps.knowledgeActions.listSpaceDocuments('kbs_viewonly')
  assert.equal(transportFail.ok, false)
  assert.equal(transportFail.error, 'wb.kb.connectionError', 'gateway transport error maps to readable connectionError key')
  mockKbListError = { code: 'gateway/internal', message: 'manifest request failed (403)' }
  const deterministicHostFail = await mainProps.knowledgeActions.listSpaceDocuments('kbs_viewonly')
  assert.equal(deterministicHostFail.ok, false)
  assert.equal(deterministicHostFail.error, 'gateway/internal: manifest request failed (403)', 'deterministic host error must not be misclassified as connectionError')
  mockKbListError = undefined
  mockKbListThrow = new TypeError('Failed to fetch')
  const thrownFetchFail = await mainProps.knowledgeActions.listSpaceDocuments('kbs_viewonly')
  assert.equal(thrownFetchFail.ok, false)
  assert.equal(thrownFetchFail.error, 'wb.kb.connectionError', 'thrown Failed to fetch must be routed through formatRemoteError')
  mockKbListThrow = undefined
  mockKbSyncAuthError = 'HTTP 401'
  const syncAuthFail = await mainProps.knowledgeActions.syncNow()
  assert.equal(syncAuthFail.ok, false, 'syncNow returns ok: false when snapshot reports authError')
  assert.equal(syncAuthFail.error, 'wb.kb.authError')
  mockKbSyncAuthError = undefined
  assert.equal(mainProps.hooks.workbench.getSnapshot().sidebarPinned, true)
  // Switching to quotas / overview tab and navigating back refreshes /v1/quotas and deduplicates concurrent calls.
  const callsBeforeTab = quotasCallCount
  quotasResponse = {
    ok: true,
    timeZone: 'Asia/Shanghai',
    quotas: [{
      id: 'q-min-1',
      targetType: 'llm',
      targetId: null,
      scopeType: 'member_default',
      period: 'minute',
      metric: 'requests',
      amount: 1,
      used: 1,
      resetAt: null,
      spent: true,
      action: 'block',
      fallbackModel: null,
    }],
  }
  mainProps.onSelectTab('quotas')
  void mainProps.onLoadQuotas() // concurrent call must share in-flight promise
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  assert.equal(quotasCallCount, callsBeforeTab + 1, 'selecting quotas tab + concurrent call deduplicate to 1 fetch')
  assert.equal(mainProps.hooks.workbench.getSnapshot().quotas.length, 1)
  assert.equal(mainProps.hooks.workbench.getSnapshot().quotas[0].spent, true)
  mainProps.onSelectTab('overview')
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  assert.equal(quotasCallCount, callsBeforeTab + 2, 'switching back to overview tab refreshes quotas')
  navigateListener?.({ target: 'workbench' })
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  assert.equal(quotasCallCount, callsBeforeTab + 3, 'navigating to workbench on overview tab refreshes quotas')

  // Switching to personal mode while enterpriseQuotas is in flight must clear quotasInFlight so re-login still refreshes.
  let releaseInFlightQuotas
  pendingQuotasHandler = () => new Promise((resolve) => { releaseInFlightQuotas = resolve })
  const callsBeforeSwitch = quotasCallCount
  mainProps.onSelectTab('quotas')
  assert.equal(quotasCallCount, callsBeforeSwitch + 1)
  statusListener?.({ ...enterpriseStatus, mode: 'local', enterprise: { mode: 'personal', personalAllowed: true } })
  releaseInFlightQuotas(quotasResponse)
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  pendingQuotasHandler = null
  statusListener?.(enterpriseStatus)
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  const callsAfterReLogin = quotasCallCount
  const freshQuotaId = 'q-after-relogin'
  quotasResponse = {
    ok: true,
    timeZone: 'Asia/Shanghai',
    quotas: [{
      id: freshQuotaId,
      targetType: 'llm',
      targetId: null,
      scopeType: 'member_default',
      period: 'day',
      metric: 'requests',
      amount: 10,
      used: 2,
      resetAt: null,
      spent: false,
      action: 'block',
      fallbackModel: null,
    }],
  }
  mainProps.onSelectTab('quotas')
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  assert.equal(quotasCallCount, callsAfterReLogin + 1, 're-entering enterprise mode after in-flight cancellation must not stay stuck on stale quotasInFlight')
  assert.equal(mainProps.hooks.workbench.getSnapshot().quotas[0]?.id, freshQuotaId)
  assert.equal(mainProps.isChinese(), true)
  currentLocale = { active: 'en-US', revision: 2 }
  assert.equal(mainProps.isChinese(), false)
  const useEnterpriseWorkbench = (selector) => selector(mainProps.hooks.workbench.getSnapshot())
  assert.ok(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k }) !== null)

  // Simulate unpinned state in enterprise mode -> render header pin button -> click re-pin.
  mainProps.hooks.workbench.patch({ sidebarPinned: false })
  const unpinnedEnterpriseTree = mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })
  assert.ok(JSON.stringify(unpinnedEnterpriseTree).includes('wb.pinToSidebar'), 'enterprise header should render pin button when unpinned')
  events.length = 0
  mainProps.onRepinToSidebar()
  assert.equal(mainProps.hooks.workbench.getSnapshot().sidebarPinned, true, 'onRepinToSidebar should restore sidebarPinned = true')
  const selectIdx = events.indexOf('select:dsmatrix-workbench-1')
  const disposeIdx = events.indexOf('dispose:main:dsmatrix-workbench')
  assert.ok(selectIdx >= 0 && disposeIdx >= 0 && selectIdx < disposeIdx, 're-pin must select new epoch panel before disposing old panel')
  assert.ok(registrations.some(r => r.options.name === 'sidebar.panellist' && r.options.id === 'dsmatrix-workbench-1'))

  const renderDeep = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(renderDeep)
    if (typeof node.type === 'function') return renderDeep(node.type(node.props ?? {}))
    if (node.props && typeof node.props === 'object') {
      return { ...node, props: { ...node.props, children: renderDeep(node.props.children) } }
    }
    return node
  }

  // Verify Enterprise Client Settings dual-column sections render Updates/About and managed AgentRuntimeSection cleanly.
  mainProps.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'updates' })
  const enterpriseUpdatesJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(enterpriseUpdatesJson.includes('https://dsmatrix.app'))
  assert.ok(enterpriseUpdatesJson.includes('https://github.com/bruc3van/dsmatrix'))
  mainProps.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'runtime' })
  const enterpriseClientJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(enterpriseClientJson.includes('set.runtime.title'), 'enterprise client tab must render Agent runtime section')
  assert.ok(enterpriseClientJson.includes('set.runtime.importBtn'), 'enterprise client tab must expose runtime import action')
  assert.ok(enterpriseClientJson.includes('Managed'), 'enterprise client tab must show Managed badge')
  assert.ok(!enterpriseClientJson.includes('set.runtime.removeBtn'), 'enterprise mode must hide personal remove button')

  const enterpriseBrandMarkJson = JSON.stringify(renderDeep(brandMarkReg.component({ ...brandMarkReg.options.inject(), useWorkbench: useEnterpriseWorkbench })))
  const enterpriseBrandNameJson = JSON.stringify(renderDeep(brandNameReg.component({ ...brandNameReg.options.inject(), useWorkbench: useEnterpriseWorkbench })))
  assert.ok(enterpriseBrandMarkJson.includes('dsh_wb_brandMarkBadge') && enterpriseBrandMarkJson.includes('"children":"A"'), 'enterprise custom appName without logoSvg should render monogram badge')
  assert.ok(enterpriseBrandNameJson.includes('Acme AI'), 'enterprise custom appName should render in sidebar brand name')

  // Verify enterprise mode without branding.appName falls back to DSMatrix consistently in sidebar and window title.
  statusListener({
    ...enterpriseStatus,
    enterprise: {
      ...enterpriseStatus.enterprise,
      organization: 'Acme Corp',
      branding: undefined,
    },
  })
  const defaultEnterpriseBrandNameJson = JSON.stringify(renderDeep(brandNameReg.component({ ...brandNameReg.options.inject(), useWorkbench: useEnterpriseWorkbench })))
  assert.ok(defaultEnterpriseBrandNameJson.includes('DSMatrix'), 'enterprise mode without appName should fall back to DSMatrix')
  assert.ok(!defaultEnterpriseBrandNameJson.includes('Acme Corp'), 'enterprise mode without appName must not fall back to organization name')
  assert.equal(rewriteBrandTitle('DeepSeek Harness', 'DSMatrix').title, 'DSMatrix', 'enterprise window title without appName should fall back to DSMatrix')
  statusListener(enterpriseStatus)

  // Verify enterprise custom logoSvg renders as sanitized <img>.
  statusListener({
    ...enterpriseStatus,
    enterprise: {
      ...enterpriseStatus.enterprise,
      branding: {
        ...enterpriseStatus.enterprise.branding,
        logoSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
      },
    },
  })
  const enterpriseLogoJson = JSON.stringify(renderDeep(brandMarkReg.component({ ...brandMarkReg.options.inject(), useWorkbench: useEnterpriseWorkbench })))
  assert.ok(enterpriseLogoJson.includes('dsh_wb_brandMarkImg') && enterpriseLogoJson.includes('data:image/svg+xml;charset=utf-8,'), 'enterprise custom logoSvg should render sanitized img')

  assert.equal(typeof statusListener, 'function', 'expected controller to subscribe to connection status')
  statusListener({
    ...enterpriseStatus,
    agentRuntime: {
      ...enterpriseStatus.agentRuntime,
      mode: 'local-first',
      enterpriseActive: false,
      enterpriseEnforced: false,
      python: { kind: 'local', version: '3.14.0', path: 'C:\\Python314\\python.exe' },
    },
    enterprise: { mode: 'personal', joinable: true, problems: [] },
  })
  assert.equal(registrations.find(r => r.options.name === 'settings.section'), undefined, 'settings.section must remain unmounted in unified personal mode')
  assert.ok(registrations.some(r => r.options.name === 'sidebar.brand.mark') && registrations.some(r => r.options.name === 'sidebar.brand.name'), 'sidebar brand slots must remain registered in personal mode')
  const personalMainReg = registrations.find(r => r.options.name === 'main')
  const personalSidebarReg = registrations.find(r => r.options.name === 'sidebar.panellist')
  assert.ok(personalMainReg !== undefined && personalSidebarReg !== undefined, 'personal mode must mount unified Desktop Settings sidebar & main panel')
  assert.equal(personalSidebarReg.options.label(), 'nav.settings')
  const personalProps = personalMainReg.options.inject()
  assert.equal(typeof personalProps.onRepinToSidebar, 'function')
  assert.equal(personalProps.isChinese(), false)
  const usePersonalWorkbench = (selector) => selector(personalProps.hooks.workbench.getSnapshot())
  const personalBrandMarkJson = JSON.stringify(renderDeep(brandMarkReg.component({ ...brandMarkReg.options.inject(), useWorkbench: usePersonalWorkbench })))
  const personalBrandNameJson = JSON.stringify(renderDeep(brandNameReg.component({ ...brandNameReg.options.inject(), useWorkbench: usePersonalWorkbench })))
  assert.ok(personalBrandMarkJson.includes('dsh_wb_brandMark') && personalBrandMarkJson.includes('<svg') === false && personalBrandMarkJson.includes('"type":"svg"'), 'personal mode should render Pro SVG brand mark')
  assert.ok(
    personalBrandMarkJson.includes('"fillOpacity":0.38') && personalBrandMarkJson.includes('"fillOpacity":0.72'),
    'sidebar brand mark must preserve 3x3 diagonal dot-matrix opacity hierarchy (0.38 / 0.72 / 1)',
  )
  assert.ok(personalBrandNameJson.includes('DSMatrix'), 'personal mode should render DSMatrix brand name')
  assert.ok(personalMainReg.component({ ...personalProps, useWorkbench: usePersonalWorkbench, t: (k) => k }) !== null)
  personalProps.hooks.workbench.patch({ sidebarPinned: false })
  const unpinnedPersonalTree = renderDeep(personalMainReg.component({ ...personalProps, useWorkbench: usePersonalWorkbench, t: (k) => k }))
  assert.ok(JSON.stringify(unpinnedPersonalTree).includes('wb.pinToSidebar'), 'personal header should render pin button when unpinned')
  assert.ok(JSON.stringify(unpinnedPersonalTree).includes('set.nav.runtime'), 'personal Desktop Settings must expose Agent Runtime nav item')
  assert.ok(JSON.stringify(unpinnedPersonalTree).includes('set.nav.security'), 'personal Desktop Settings must expose Security Guardrails nav item')
  assert.ok(JSON.stringify(unpinnedPersonalTree).includes('set.nav.organization'), 'personal Desktop Settings must expose Organisation nav item')

  // Verify Personal Agent Runtime tab renders guided hero, capability pills, recheck, import and remove actions.
  personalProps.hooks.workbench.patch({ activeTab: 'runtime' })
  const personalRuntimeJson = JSON.stringify(renderDeep(personalMainReg.component({ ...personalProps, useWorkbench: usePersonalWorkbench, t: (k) => k })))
  assert.ok(personalRuntimeJson.includes('Local 3.14.0'), 'personal runtime tab must render formatted Python status')
  assert.ok(personalRuntimeJson.includes('set.runtime.recheckBtn'), 'personal runtime tab must render re-check button')
  assert.ok(personalRuntimeJson.includes('Word') && personalRuntimeJson.includes('Excel'), 'personal runtime tab must render capability pills')
  assert.ok(personalRuntimeJson.includes('set.runtime.importBtn'), 'personal runtime tab must render import runtime pack button')
  assert.ok(personalRuntimeJson.includes('set.runtime.removeBtn'), 'personal runtime tab must render remove button when installed')
  assert.ok(personalRuntimeJson.includes('set.runtime.legacyCleanupBtn'), 'personal runtime tab must render legacy cleanup button when legacy runtime exists')

  personalProps.hooks.workbench.patch({ activeTab: 'connection' })
  const personalConnJson = JSON.stringify(renderDeep(personalMainReg.component({ ...personalProps, useWorkbench: usePersonalWorkbench, t: (k) => k })))
  assert.ok(personalConnJson.includes('set.tray.label'), 'personal Desktop Settings must render tray icon toggle')
  assert.ok(!personalConnJson.includes('set.conn.probe'), 'personal Desktop Settings must not render legacy probe option')
  personalProps.hooks.workbench.patch({ activeTab: 'runtime' })

  // Verify enterprise mode does NOT show stale external-service warning, and unified runtime hides legacy pack buttons.
  statusListener({
    ...enterpriseStatus,
    mode: 'enterprise',
    agentRuntime: {
      ...enterpriseStatus.agentRuntime,
      hasBuiltinPack: true,
      mode: 'local-first',
      enterpriseActive: false,
      enterpriseEnforced: false,
      python: { kind: 'local', version: '3.14.0', path: 'C:\\Python314\\python.exe' },
      officeLibraries: 'unavailable',
      installedVersion: undefined,
    },
    enterprise: { mode: 'personal', joinable: true, problems: [] },
  })
  const guidedJson = JSON.stringify(renderDeep(personalMainReg.component({ ...personalProps, useWorkbench: usePersonalWorkbench, t: (k) => k })))
  assert.ok(!guidedJson.includes('set.runtime.externalNotice'), 'enterprise mode must not display stale external-service warning')
  assert.ok(guidedJson.includes('Enable Built-in Runtime'), 'local Python missing office libs must offer one-click Enable Built-in Runtime CTA')
  assert.ok(guidedJson.includes('set.runtime.installBtn'), 'legacy non-unified runtime without installedVersion exposes install button')

  statusListener({
    ...enterpriseStatus,
    mode: 'local',
    agentRuntime: {
      ...enterpriseStatus.agentRuntime,
      hasBuiltinPack: true,
      managedByUnifiedRuntime: true,
      mode: 'bundled',
      enterpriseActive: false,
      enterpriseEnforced: false,
      python: { kind: 'bundled', version: '3.12.16', dir: '/opt/primary-runtime' },
      officeLibraries: 'ready',
      installedVersion: '3.12.16',
    },
    enterprise: { mode: 'personal', joinable: true, problems: [] },
  })
  const unifiedJson = JSON.stringify(renderDeep(personalMainReg.component({ ...personalProps, useWorkbench: usePersonalWorkbench, t: (k) => k })))
  assert.ok(!unifiedJson.includes('set.runtime.importBtn'), 'unified runtime must hide unsupported manual zip import button')
  assert.ok(!unifiedJson.includes('set.runtime.repairBtn'), 'unified runtime must hide unsupported repair button')
  assert.ok(!unifiedJson.includes('set.runtime.removeBtn'), 'unified runtime must hide unsupported remove button')
  assert.ok(!unifiedJson.includes('set.runtime.installBtn'), 'unified runtime must hide unsupported install-builtin button')

  assert.equal(registrations.find(r => r.options.name === 'shell.bottom'), undefined, 'status toast must not occupy single slot shell.bottom')
  const footerReg = registrations.find(r => r.options.name === 'shell.overlay' && r.options.id === 'dsmatrix.status-toast')
  assert.ok(footerReg !== undefined, 'shell.overlay status toast must stay registered in personal mode for runtime onboarding progress')
  const footerProps = footerReg.options.inject()
  const useFooterWorkbench = (selector) => selector(footerProps.hooks.workbench.getSnapshot())
  assert.equal(footerReg.component({ ...footerProps, useWorkbench: useFooterWorkbench, t: (k) => k }), null, 'footer must stay invisible when runtime is not installing or broken')
  statusListener({
    ...enterpriseStatus,
    agentRuntime: {
      ...enterpriseStatus.agentRuntime,
      mode: 'local-first',
      enterpriseActive: false,
      enterpriseEnforced: false,
      python: { kind: 'installing', progress: 42, phase: 'extracting', doneFiles: 1200, totalFiles: 3000, etaSeconds: 9 },
    },
    enterprise: { mode: 'personal', joinable: true, problems: [] },
  })
  const installingFooterJson = JSON.stringify(renderDeep(footerReg.component({ ...footerProps, useWorkbench: useFooterWorkbench, t: (k) => k })))
  assert.ok(installingFooterJson.includes('dsh_wb_toastStack') && installingFooterJson.includes('dsh_wb_toastProgress') && installingFooterJson.includes('dsh_wb_toastClose'), 'transient runtime progress notifications must render as dismissible floating toast cards')
  assert.ok(installingFooterJson.includes('42%') && installingFooterJson.includes('1200 / 3000') && installingFooterJson.includes('~9s left'), 'toast must surface phase progress, file counts, and ETA')

  // Enterprise condition toasts (sync problem, quota exhausted, offline) must be dismissible and avoid misleading cross icons on the left.
  statusListener({
    ...enterpriseStatus,
    enterprise: {
      ...enterpriseStatus.enterprise,
      problems: ['desired state signature invalid'],
    },
  })
  const entProblemToastJson = JSON.stringify(renderDeep(footerReg.component({ ...footerProps, useWorkbench: useFooterWorkbench, t: (k) => k })))
  assert.ok(entProblemToastJson.includes('dsh_wb_toast is-err') && entProblemToastJson.includes('wb.footer.problemTitle'), 'enterprise sync errors must use the top-right floating toast style')
  assert.ok(entProblemToastJson.includes('dsh_wb_toastClose'), 'enterprise sync error toast must offer an explicit close button')
  assert.ok(!entProblemToastJson.includes('M7.5 7.5l5 5M12.5 7.5l-5 5') && entProblemToastJson.includes('M10 3.2L17.4 16'), 'error toast glyph must use a warning triangle instead of a misleading close cross')

  statusListener({
    ...enterpriseStatus,
    enterprise: {
      ...enterpriseStatus.enterprise,
      problems: [],
      offline: true,
    },
  })
  const entOfflineToastJson = JSON.stringify(renderDeep(footerReg.component({ ...footerProps, useWorkbench: useFooterWorkbench, t: (k) => k })))
  assert.ok(entOfflineToastJson.includes('wb.footer.offlineTitle') && entOfflineToastJson.includes('dsh_wb_toastClose'), 'enterprise offline toast must offer a close button')

  footerProps.hooks.workbench.patch({
    quotas: [{ id: 'q1', targetType: 'llm', targetId: null, scopeType: 'user', period: 'day', metric: 'cost', amount: 100, used: 100, resetAt: null, spent: true, action: 'block', fallbackModel: null }],
  })
  const entQuotaToastJson = JSON.stringify(renderDeep(footerReg.component({ ...footerProps, useWorkbench: useFooterWorkbench, t: (k) => k })))
  assert.ok(entQuotaToastJson.includes('wb.footer.quotaExhaustedTitle') && entQuotaToastJson.includes('dsh_wb_toastClose'), 'quota-exhausted toast must offer a close button')
  footerProps.hooks.workbench.patch({ quotas: [] })

  // Verify PluginsTab renders disabled status & Enable CTA for installed-but-disabled plugins, and update-needed for active older versions.
  mainProps.hooks.workbench.patch({
    activeTab: 'plugins',
    pluginsLoaded: true,
    plugins: [
      {
        name: 'disabled-plugin',
        title: 'Disabled Plugin',
        version: '1.0.0',
        spec: 'disabled-plugin@1.0.0',
        distribution: 'seed',
        sourceType: 'npm',
        installed: true,
        active: false,
        installedVersion: '1.0.0',
        satisfied: false,
        actionRequired: true,
        canUninstall: true,
      },
      {
        name: 'outdated-plugin',
        title: 'Outdated Plugin',
        version: '2.0.0',
        spec: 'outdated-plugin@2.0.0',
        distribution: 'min',
        sourceType: 'npm',
        installed: true,
        active: true,
        installedVersion: '1.0.0',
        satisfied: false,
        actionRequired: true,
        canUninstall: false,
      },
    ],
  })
  const pluginsTabJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k, params) => k + (params ? JSON.stringify(params) : '') })))
  assert.ok(pluginsTabJson.includes('wb.plugins.statusDisabled') && pluginsTabJson.includes('wb.plugins.enableBtn'), 'disabled plugin renders statusDisabled and enableBtn')
  assert.ok(pluginsTabJson.includes('wb.plugins.statusNeedsUpdate'), 'active outdated plugin renders statusNeedsUpdate')
  mainProps.hooks.workbench.patch({ activeTab: 'overview', plugins: [], pluginsLoaded: false })
  for (const [policy, expected] of [
    [{ models: [] }, 'wb.overview.noModels'],
    [{ models: ['Chat'] }, 'wb.kpi.noDefaultModel'],
    [{ models: ['Chat'], defaultModel: 'Chat' }, 'wb.kpi.modelsSub'],
  ]) {
    statusListener({ ...enterpriseStatus, enterprise: { ...enterpriseStatus.enterprise, policy: { ...policy, deniedTools: [] } } })
    const overview = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: k => k })))
    assert.ok(overview.includes(expected), expected)
    assert.equal(overview.includes('wb.overview.noModels'), policy.models.length === 0)
  }
  statusListener(enterpriseStatus)

  // Verify pure Agent runtime copy helpers formatAgentRuntimeError & describeAgentRuntime.
  const copyOut = join(tempDir, 'agent-runtime-copy.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'agent-runtime-copy.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: copyOut,
    logLevel: 'silent',
  })
  const helpers = await import(pathToFileURL(copyOut).href)
  for (const zhFlag of [true, false]) {
    assert.equal(typeof helpers.formatAgentRuntimeError, 'function')
    assert.equal(typeof helpers.describeAgentRuntime, 'function')

    const localNoOffice = helpers.describeAgentRuntime({
      platform: 'win-x64',
      supportedPlatform: true,
      hasBuiltinPack: true,
      mode: 'local-first',
      enterpriseActive: false,
      enterpriseEnforced: false,
      personalPythonSource: 'auto',
      autoImportDisabled: false,
      python: { kind: 'local', version: '3.11.4', path: 'C:\\Python311\\python.exe' },
      officeLibraries: 'unavailable',
      capabilities: { word: false, excel: false, ppt: false, pdf: false, data: false },
      integrity: 'none',
      repairing: false,
      lastError: 'invalid runtime manifest: manifest platform mac-arm64 does not match win-x64',
    }, zhFlag)
    assert.equal(localNoOffice.attention, true, 'local Python missing office libs must mark attention true')
    assert.equal(localNoOffice.pythonTone, 'warn', 'local Python missing office libs must use warn tone')
    assert.equal(localNoOffice.primaryCta, 'enable-builtin')
    if (zhFlag) {
      assert.ok(localNoOffice.friendlyLastError.includes('操作系统或芯片架构'), 'platform does-not-match must use platform copy, not hash mismatch')
      assert.ok(helpers.formatAgentRuntimeError('ZIP CRC or size mismatch for a.py', true).includes('压缩包结构或内容已损坏'))
      assert.ok(helpers.formatAgentRuntimeError('runtime zip sha256 mismatch', true).includes('哈希不匹配'))
    } else {
      assert.ok(localNoOffice.friendlyLastError.includes('operating system or CPU architecture'), 'platform does-not-match must use platform copy, not hash mismatch')
      assert.ok(helpers.formatAgentRuntimeError('ZIP CRC or size mismatch for a.py', false).includes('archive is corrupted'))
      assert.ok(helpers.formatAgentRuntimeError('runtime zip sha256 mismatch', false).includes('hash mismatch'))
    }

    const placeholderNoBuiltin = helpers.describeAgentRuntime({
      platform: 'win-x64',
      supportedPlatform: true,
      hasBuiltinPack: false,
      mode: 'local-first',
      enterpriseActive: false,
      enterpriseEnforced: false,
      personalPythonSource: 'auto',
      autoImportDisabled: false,
      python: { kind: 'placeholder', reason: 'Microsoft Store stub' },
      officeLibraries: 'unavailable',
      integrity: 'none',
      repairing: false,
    }, zhFlag)
    assert.equal(placeholderNoBuiltin.primaryCta, 'none')
    assert.ok(
      zhFlag ? !placeholderNoBuiltin.heroSummary.includes('点击即可一键安装') : !placeholderNoBuiltin.heroSummary.includes('in one click'),
      'placeholder copy without builtin pack must not promise one-click install',
    )
  }

  // Verify standalone shell-pages HTML renderers compile cleanly.
  const shellPagesOut = join(tempDir, 'shell-pages.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'pro', 'shell-pages', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: shellPagesOut,
    logLevel: 'silent',
  })
  const shellPages = await import(pathToFileURL(shellPagesOut).href)
  const onboarding = shellPages.renderOnboardingHtml({ chinese: true, dark: false })
  assert.ok(onboarding.includes('欢迎使用 DSMatrix'))
  assert.doesNotMatch(onboarding, /legacy-|旧版导入|同步旧版/)
  await checkLegacyWorkbench(APP_DIR, tempDir)
  const splashHtml = shellPages.renderBootSplashHtml({ chinese: true, dark: false, brandName: 'DSMatrix', version: '0.13.1' })
  assert.ok(splashHtml.includes('正在启动，请稍候…'))
  assert.ok(splashHtml.includes('viewBox="0 0 50 50"'), 'boot splash SVG must use 50x50 viewBox')
  assert.ok(splashHtml.includes('48.367 15.785 47.829 16.423 47.210 16.954Z'), 'boot splash SVG must use the complete Pro brand path')
  assert.ok(shellPages.renderErrorHtml({ chinese: false, dark: true, message: 'boom' }).includes('boom'))

  const marketCopyOut = join(tempDir, 'market-status-copy.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'market-status-copy.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: marketCopyOut,
    logLevel: 'silent',
  })
  const marketCopy = await import(pathToFileURL(marketCopyOut).href)
  const disabledCopy = marketCopy.formatMarketInstallationStatus(
    {
      mode: 'local',
      bundledMarketEnabled: true,
      bundledMarketInstallation: {
        state: 'unregistered',
        version: '1.28.2',
        owned: false,
        uninstalled: false,
        disabledInProfile: true,
      },
    },
    true,
  )
  assert.ok(disabledCopy.includes('未启用'), 'disabled user-installed market must report unregistered')
  assert.ok(disabledCopy.includes('当前已在插件管理中停用'), 'disabled market must display the disabledInProfile hint')
  assert.ok(!disabledCopy.includes('检测到手动安装的旧版本'), 'disabled market must not misreport leftover blocking copy')

  // Verify Personal Desktop Settings renders offerOrg return + leave button cleanly when switched from a joined org.
  statusListener({
    ...enterpriseStatus,
    enterprise: { mode: 'personal', available: 'Acme Corp', joined: true, problems: [] },
  })
  personalProps.hooks.workbench.patch({ activeTab: 'enterprise' })
  const offerOrgJson = JSON.stringify(renderDeep(personalMainReg.component({ ...personalProps, useWorkbench: usePersonalWorkbench, t: (k) => k })))
  assert.ok(offerOrgJson.includes('set.org.returnBtn') && offerOrgJson.includes('set.org.leaveBtn'), 'offerOrg with joined org must render return and leave buttons')

  // Verify Stage 3 in-page ConfirmModal component & modal.* zh/en locale parity.
  assert.ok(clientBundle.includes('dsh_wb_modalBackdrop') && clientBundle.includes('sign-out-confirmed') && clientBundle.includes('previewJoinOrganisation') && clientBundle.includes('confirmInPage'), 'client bundle includes in-page ConfirmModal and Stage 3 flows')

  const localesOut = join(tempDir, 'locales.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'locales.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: localesOut,
    logLevel: 'silent',
  })
  const localeDictionaries = await import(pathToFileURL(localesOut).href)
  const zhModalKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('modal.')).sort()
  const enModalKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('modal.')).sort()
  assert.ok(zhModalKeys.length >= 16, 'modal.* translations populated')
  assert.deepEqual(zhModalKeys, enModalKeys, 'modal.* zh and en dictionary keys match')

  const confirmModalOut = join(tempDir, 'confirm-modal.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ConfirmModal.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom'],
    plugins: [{
      name: 'stub-react',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime|-dom)?$/ }, args => ({ path: args.path, namespace: 'stub-react' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node, container) => ({ __portal: true, node, container });'
              : 'export const useEffect = (fn) => { const c = fn(); if (typeof c === "function") (globalThis.__modalCleanups ??= []).push(c); }; export const useRef = (v) => ({ current: v });',
          loader: 'js',
        }))
      },
    }],
    outfile: confirmModalOut,
    logLevel: 'silent',
  })
  const confirmModalMod = await import(pathToFileURL(confirmModalOut).href)
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const keyListeners = new Map()
  let restoredFocusCount = 0
  let modalFocusCount = 0
  globalThis.__modalCleanups = []
  globalThis.window = {
    addEventListener: (type, fn) => { keyListeners.set(type, fn) },
    removeEventListener: (type, fn) => { if (keyListeners.get(type) === fn) keyListeners.delete(type) },
  }
  globalThis.document = {
    activeElement: { focus: () => { restoredFocusCount += 1 } },
  }
  try {
    const closedModal = confirmModalMod.ConfirmModal({
      open: false,
      title: 'Join?',
      detail: 'Detail',
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel',
      onConfirm: () => {},
      onCancel: () => {},
    })
    assert.equal(closedModal, null, 'ConfirmModal returns null when closed')
    let modalConfirmed = 0
    let modalCancelled = 0
    const openTree = confirmModalMod.ConfirmModal({
      open: true,
      tone: 'danger',
      eyebrow: 'Leave',
      title: 'Leave Acme?',
      badge: 'https://dsh.acme.example',
      detail: 'All org config will be removed.',
      confirmLabel: 'Leave Organisation',
      cancelLabel: 'Cancel',
      onConfirm: () => { modalConfirmed += 1 },
      onCancel: () => { modalCancelled += 1 },
    })
    const openJson = JSON.stringify(openTree)
    assert.ok(openJson.includes('"role":"dialog"') && openJson.includes('"aria-modal":"true"'))
    assert.ok(openJson.includes('Leave Acme?') && openJson.includes('https://dsh.acme.example'))
    const dialogProps = openTree.props.children.props
    assert.ok(typeof dialogProps['aria-labelledby'] === 'string' && dialogProps['aria-labelledby'].length > 0, 'ConfirmModal must set unique aria-labelledby')
    assert.ok(typeof dialogProps['aria-describedby'] === 'string' && dialogProps['aria-describedby'].length > 0, 'ConfirmModal must set aria-describedby when detail is non-empty')
    assert.ok(openJson.includes(`"id":"${dialogProps['aria-describedby']}"`), 'ConfirmModal detail element must match aria-describedby')
    const fakeBackdrop = {}
    const fakeInner = {}
    // Drag-out from inside dialog onto backdrop must NOT close modal.
    openTree.props.onPointerDown({ target: fakeInner, currentTarget: fakeBackdrop })
    openTree.props.onClick({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    assert.equal(modalCancelled, 0, 'ConfirmModal drag-out onto backdrop must not invoke onCancel')
    // Direct pointerdown + click on backdrop invokes onCancel.
    openTree.props.onPointerDown({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    openTree.props.onClick({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    assert.equal(modalCancelled, 1, 'ConfirmModal direct backdrop click must invoke onCancel')
    const collectButtons = (node, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) { for (const child of node) collectButtons(child, out); return out }
      if (node.type === 'button') out.push(node)
      if (node.props?.children !== undefined) collectButtons(node.props.children, out)
      return out
    }
    const buttons = collectButtons(openTree)
    assert.equal(buttons.length, 2)
    assert.equal(buttons[1].props.className, 'dsh_wb_btn is-dangerSolid', 'danger ConfirmModal must render solid danger confirm button')
    assert.equal(openTree.props.children.props.tabIndex, -1, 'ConfirmModal dialog container must support programmatic focus')
    buttons[0].props.ref.current = { focus: () => { modalFocusCount += 1 } }
    buttons[0].props.onClick()
    buttons[1].props.onClick()
    assert.equal(modalCancelled, 2)
    assert.equal(modalConfirmed, 1)

    // Verify radio-group filtering and Tab / Shift+Tab focus trap cycling.
    let radio2Focused = 0
    let confirmFocused = 0
    const radio1 = { tagName: 'INPUT', type: 'radio', name: 'legacySource', checked: false, focus: () => { throw new Error('unchecked radio1 should not receive Tab wrap focus') } }
    const radio2 = { tagName: 'INPUT', type: 'radio', name: 'legacySource', checked: true, focus: () => { radio2Focused += 1 } }
    const radio3 = { tagName: 'INPUT', type: 'radio', name: 'legacySource', checked: false, focus: () => { throw new Error('unchecked radio3 should not receive Tab wrap focus') } }
    const confirmEl = { tagName: 'BUTTON', focus: () => { confirmFocused += 1 } }
    assert.deepEqual(
      confirmModalMod.filterTabbableElements([radio1, radio2, radio3, confirmEl]),
      [radio2, confirmEl],
      'radio group must keep only the checked radio in Tab cycle',
    )
    openTree.props.children.props.ref.current = {
      focus: () => {},
      querySelectorAll: () => [radio1, radio2, radio3, confirmEl],
    }
    let shiftPrevented = false
    globalThis.document.activeElement = radio2
    keyListeners.get('keydown')?.({ key: 'Tab', shiftKey: true, preventDefault: () => { shiftPrevented = true } })
    assert.equal(shiftPrevented, true, 'Shift+Tab on checked non-first radio must trap focus')
    assert.equal(confirmFocused, 1, 'Shift+Tab from active radio wraps to last button')

    let forwardPrevented = false
    globalThis.document.activeElement = confirmEl
    keyListeners.get('keydown')?.({ key: 'Tab', shiftKey: false, preventDefault: () => { forwardPrevented = true } })
    assert.equal(forwardPrevented, true, 'Tab on last button must wrap to checked radio')
    assert.equal(radio2Focused, 1, 'Tab wrap focuses the checked radio, not unchecked radio1')

    // Verify Escape closes when busy=false, and both Escape & backdrop are ignored when busy=true.
    keyListeners.get('keydown')?.({ key: 'Escape' })
    assert.equal(modalCancelled, 3, 'Escape invokes onCancel when not busy')
    for (const cleanup of globalThis.__modalCleanups.splice(0)) cleanup()
    assert.equal(restoredFocusCount, 1, 'ConfirmModal restores previous focus on close')

    const busyTree = confirmModalMod.ConfirmModal({
      open: true,
      title: 'Busy',
      detail: 'Working',
      confirmLabel: 'OK',
      cancelLabel: 'Cancel',
      busy: true,
      onConfirm: () => {},
      onCancel: () => { modalCancelled += 1 },
    })
    let busyContainerFocused = 0
    let busyTabPrevented = false
    busyTree.props.children.props.ref.current = {
      focus: () => { busyContainerFocused += 1 },
      querySelectorAll: () => [],
    }
    keyListeners.get('keydown')?.({ key: 'Tab', preventDefault: () => { busyTabPrevented = true } })
    assert.equal(busyTabPrevented, true, 'Tab while busy=true with zero focusables must preventDefault')
    assert.equal(busyContainerFocused, 1, 'Tab while busy=true keeps focus inside modal container')
    keyListeners.get('keydown')?.({ key: 'Escape' })
    busyTree.props.onPointerDown({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    busyTree.props.onClick({ target: fakeBackdrop, currentTarget: fakeBackdrop })
    assert.equal(modalCancelled, 3, 'Escape and backdrop click do nothing while busy=true')
    for (const cleanup of globalThis.__modalCleanups.splice(0)) cleanup()
    const stylesSource = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'styles.ts'), 'utf8')
    assert.match(
      stylesSource,
      /\.dsh_wb_btn\.is-dangerSolid:active:not\(:disabled\)\s*\{[^}]*background:\s*var\(--dsw-alias-state-error-primary\)/,
      'is-dangerSolid active state must re-declare solid error background to prevent generic :active override',
    )
  } finally {
    delete globalThis.__modalCleanups
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
  assert.equal(modalFocusCount, 0) // useEffect ran synchronously during render before ref assignment, cleanup/listener verified above

  // Verify real buildAgentRuntimeDiagnosticsView + buildDeviceAgentRuntimeReport + describeAgentRuntime consistency on Linux (bundled Python without offline office libs).
  const agentRuntimeOut = join(tempDir, 'agent-runtime.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'pro', 'agent-runtime', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: agentRuntimeOut,
    logLevel: 'silent',
  })
  const agentRuntimeMod = await import(pathToFileURL(agentRuntimeOut).href)
  const linuxBundledState = {
    primaryRuntimeDir: '/opt/DSMatrix/runtime/primary-runtime',
    effectivePrimaryRuntime: '/opt/DSMatrix/runtime/primary-runtime',
    pythonExecutable: '/opt/DSMatrix/runtime/primary-runtime/dependencies/python/bin/python3',
    bundledReady: true,
    pythonVersion: '3.12.14',
    mode: 'bundled',
    packages: {},
    legacyCleanup: { legacyDir: '/tmp/legacy', present: false },
  }
  const linuxReport = agentRuntimeMod.buildDeviceAgentRuntimeReport(linuxBundledState, undefined, undefined, 'linux', 'x64')
  const linuxView = agentRuntimeMod.buildAgentRuntimeDiagnosticsView({
    state: linuxBundledState,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
    platform: 'linux',
    arch: 'x64',
  })
  assert.equal(linuxView.supportedPlatform, true)
  assert.equal(linuxView.bundledHasOfficeLibraries, false)
  assert.equal(linuxView.trust, 'official-signed')
  assert.equal(linuxReport.trust, 'official-signed', 'device report and diagnostics view report official-signed on Linux x64')
  assert.equal(linuxReport.officeLibraries, linuxView.officeLibraries)
  const linuxBundledModel = helpers.describeAgentRuntime(linuxView, true)
  assert.equal(linuxBundledModel.sourceLocked, false, 'Linux bundled Python keeps source toggle unlocked')
  assert.equal(linuxBundledModel.trustLabel, '官方内置', 'Linux bundled Python reports official-signed badge')
  assert.equal(linuxBundledModel.sourceNote.includes('暂不提供'), false, 'Linux bundled Python does not say platform unsupported')
  assert.equal(linuxBundledModel.heroSummary.includes('完整 Word'), false, 'Linux bundled Python without office libs does not claim full office suite')

  // Linux auto mode with local Python missing office libs must NOT offer a contradictory switch-to-builtin loop.
  const linuxAutoLocalView = agentRuntimeMod.buildAgentRuntimeDiagnosticsView({
    state: { ...linuxBundledState, mode: 'local-first' },
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    autoImportDisabled: false,
    localPython: { kind: 'found', version: '3.12.3', path: '/usr/bin/python3' },
    localOfficeReady: false,
    platform: 'linux',
    arch: 'x64',
  })
  const linuxAutoModel = helpers.describeAgentRuntime(linuxAutoLocalView, true)
  assert.equal(linuxAutoModel.primaryCta, 'none', 'Linux without bundled office libs does not offer enable-builtin CTA')

  // Local Python with officeLibraries=ready but missing PDF & Data must warn and offer switch/guidance when bundled has office libs.
  const partialLocalBase = {
    platform: 'win-x64',
    supportedPlatform: true,
    hasBuiltinPack: true,
    bundledHasOfficeLibraries: true,
    managedByUnifiedRuntime: true,
    mode: 'local-first',
    enterpriseEnforced: false,
    autoImportDisabled: false,
    python: { kind: 'local', version: '3.13.5', path: 'C:\\Python313\\python.exe' },
    officeLibraries: 'ready',
    capabilities: { word: true, excel: true, ppt: true, pdf: false, data: false },
    bundledVersion: '3.12.14',
    integrity: 'ok',
    repairing: false,
  }
  const partialPersonal = helpers.describeAgentRuntime({ ...partialLocalBase, enterpriseActive: false, personalPythonSource: 'auto' }, true)
  assert.equal(partialPersonal.heroTone, 'warn')
  assert.equal(partialPersonal.officeTone, 'warn')
  assert.equal(partialPersonal.officeLabel, '部分就绪')
  assert.equal(partialPersonal.attention, true)
  assert.equal(partialPersonal.primaryCta, 'enable-builtin')
  assert.ok(partialPersonal.heroSummary.includes('PDF') && partialPersonal.heroSummary.includes('数据分析'))

  const partialPersonalEn = helpers.describeAgentRuntime({ ...partialLocalBase, enterpriseActive: false, personalPythonSource: 'auto' }, false)
  assert.equal(partialPersonalEn.officeTone, 'warn')
  assert.equal(partialPersonalEn.officeLabel, 'Partial')

  const legacyLocalView = { ...partialLocalBase, enterpriseActive: false, personalPythonSource: 'auto' }
  delete legacyLocalView.capabilities
  const legacyLocalModel = helpers.describeAgentRuntime(legacyLocalView, true)
  assert.equal(legacyLocalModel.heroTone, 'ok')
  assert.equal(legacyLocalModel.officeTone, 'ok')
  assert.equal(legacyLocalModel.attention, false)
  assert.equal(legacyLocalModel.primaryCta, 'none')

  const partialEnterprise = helpers.describeAgentRuntime({ ...partialLocalBase, enterpriseActive: true, personalPythonSource: 'auto' }, true)
  assert.equal(partialEnterprise.heroTone, 'warn')
  assert.equal(partialEnterprise.officeTone, 'warn')
  assert.equal(partialEnterprise.attention, true)
  assert.equal(partialEnterprise.primaryCta, 'none')
  assert.ok(partialEnterprise.heroSummary.includes('IT'))

  const fullLocal = helpers.describeAgentRuntime({
    ...partialLocalBase,
    enterpriseActive: false,
    personalPythonSource: 'auto',
    capabilities: { word: true, excel: true, ppt: true, pdf: true, data: true },
  }, true)
  assert.equal(fullLocal.heroTone, 'ok')
  assert.equal(fullLocal.officeTone, 'ok')
  assert.equal(fullLocal.attention, false)
  assert.equal(fullLocal.primaryCta, 'none')

  // Enterprise-locked Linux bundled runtime must not suggest switching back to Auto.
  const linuxEntView = agentRuntimeMod.buildAgentRuntimeDiagnosticsView({
    state: linuxBundledState,
    enterpriseActive: true,
    enterpriseEnforced: true,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
    platform: 'linux',
    arch: 'x64',
  })
  const linuxEntModel = helpers.describeAgentRuntime(linuxEntView, true)
  assert.equal(linuxEntModel.sourceLocked, true)
  assert.equal(linuxEntModel.heroSummary.includes('切回「自动」'), false, 'enterprise-locked Linux bundled runtime does not suggest switching to Auto')

  // Windows with bundledHasOfficeLibraries=true must mention offline office libraries in sourceNote even when running local Python without them.
  const winBundledPreferredView = {
    platform: 'win-x64',
    supportedPlatform: true,
    hasBuiltinPack: true,
    bundledHasOfficeLibraries: true,
    managedByUnifiedRuntime: true,
    mode: 'local-first',
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
    python: { kind: 'local', version: '3.12.3', path: 'C:\\Python312\\python.exe' },
    officeLibraries: 'unavailable',
    bundledVersion: '3.12.14',
    integrity: 'ok',
    repairing: false,
  }
  const winBundledModel = helpers.describeAgentRuntime(winBundledPreferredView, true)
  assert.equal(winBundledModel.sourceNote.includes('完整办公库'), true, 'Windows bundled source note mentions offline office libraries while restart is pending')
  assert.equal(linuxBundledModel.sourceNote.includes('完整办公库'), false, 'Linux bundled source note omits offline office libraries')

  // Verify stableProblemToastKey normalizes random operation-* log directories and PluginsTab renders/triggers callbacks.
  const chromeOut = join(tempDir, 'enterprise-chrome.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'EnterpriseChrome.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-chrome',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-chrome' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-chrome' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useEffect = () => {}; export const useRef = (v) => ({ current: v }); export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
          loader: 'js',
        }))
      },
    }],
    outfile: chromeOut,
    logLevel: 'silent',
  })
  const chromeMod = await import(pathToFileURL(chromeOut).href)
  const k1 = chromeMod.stableProblemToastKey('在配置的镜像源中未找到组织要求的插件（dsh-compact-manager@1.0.6）。（diagnostics: C:\\logs\\operation-3YAjlU\\pnpm.log）')
  const k2 = chromeMod.stableProblemToastKey('在配置的镜像源中未找到组织要求的插件（dsh-compact-manager@1.0.6）。（diagnostics: C:\\logs\\operation-9xKqP2\\pnpm.log）')
  assert.equal(k1, k2, 'stableProblemToastKey deduplicates random operation-* log directories')

  const pluginsTabOut = join(tempDir, 'plugins-tab.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'PluginsTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-pt',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-pt' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-pt' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useEffect = () => {}; export const useRef = (v) => ({ current: v }); export const useMemo = (fn) => fn(); export const useCallback = (fn) => fn; export const useState = (v) => [typeof v === "function" ? v() : v, (next) => { if (Array.isArray(globalThis.__ptSetStateCalls)) globalThis.__ptSetStateCalls.push(next) }];',
          loader: 'js',
        }))
      },
    }],
    outfile: pluginsTabOut,
    logLevel: 'silent',
  })
  const pluginsTabMod = await import(pathToFileURL(pluginsTabOut).href)
  const installedCalls = []
  let installAllCalls = 0
  const ptTree = pluginsTabMod.PluginsTab({
    mode: 'server',
    plugins: [
      {
        name: 'dsh-compact-manager',
        title: 'Compact Manager',
        version: '1.0.6',
        spec: 'dsh-compact-manager@1.0.6',
        distribution: 'seed',
        sourceType: 'npm',
        installed: false,
        satisfied: false,
        canUninstall: true,
        lastError: '404 Not Found',
        retryable: false,
      },
    ],
    loading: false,
    error: null,
    t: (k) => k,
    onRefresh: async () => {},
    onInstallPlugin: async (p) => { installedCalls.push(p.name); return { installed: true } },
    onRemovePlugin: async () => ({ removed: true }),
    onInstallAllPending: async () => { installAllCalls += 1; return { attempted: 1, succeeded: 1, failed: 0, errors: [] } },
  })
  const ptButtons = []
  const collectPtButtons = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const c of node) collectPtButtons(c); return }
    if (node.type === 'button') ptButtons.push(node)
    if (node.props?.children !== undefined) collectPtButtons(node.props.children)
  }
  collectPtButtons(ptTree)
  const installAllBtn = ptButtons.find(b => String(b.props?.children) === 'wb.plugins.installAllBtn')
  const retryBtn = ptButtons.find(b => String(b.props?.children) === 'wb.plugins.retryBtn')
  assert.ok(installAllBtn && retryBtn, 'PluginsTab renders batch install and retry buttons')
  await installAllBtn.props.onClick()
  await retryBtn.props.onClick()
  assert.equal(installAllCalls, 1)
  assert.deepEqual(installedCalls, ['dsh-compact-manager'])

  const passiveTree = pluginsTabMod.PluginsTab({
    mode: 'server',
    plugins: [
      {
        name: 'dsh-manual-only',
        title: 'Manual Only',
        version: '1.0.0',
        spec: 'dsh-manual-only@1.0.0',
        distribution: 'manual',
        sourceType: 'npm',
        installed: false,
        satisfied: false,
        actionRequired: false,
        canUninstall: true,
      },
      {
        name: 'dsh-seed-uninstalled',
        title: 'Seed Uninstalled',
        version: '1.0.0',
        spec: 'dsh-seed-uninstalled@1.0.0',
        distribution: 'seed',
        sourceType: 'npm',
        installed: false,
        satisfied: false,
        actionRequired: false,
        canUninstall: true,
      },
    ],
    loading: false,
    error: null,
    t: (k) => k,
    onRefresh: async () => {},
    onInstallPlugin: async () => ({ installed: true }),
    onRemovePlugin: async () => ({ removed: true }),
    onInstallAllPending: async () => ({ attempted: 0, succeeded: 0, failed: 0, errors: [] }),
  })
  const passiveButtons = []
  const collectPassiveButtons = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const c of node) collectPassiveButtons(c); return }
    if (node.type === 'button') passiveButtons.push(node)
    if (node.props?.children !== undefined) collectPassiveButtons(node.props.children)
  }
  collectPassiveButtons(passiveTree)
  assert.equal(
    passiveButtons.some(b => String(b.props?.children) === 'wb.plugins.installAllBtn'),
    false,
    'PluginsTab hides batch install button when only manual or uninstalled seed plugins remain',
  )

  // Verify handleInstallAll shows error feedback when ok === false and failed === 0.
  globalThis.__ptSetStateCalls = []
  try {
    const errStubReact = pluginsTabMod.PluginsTab({
      mode: 'server',
      plugins: [
        {
          name: 'dsh-compact-manager',
          title: 'Compact Manager',
          version: '1.0.6',
          spec: 'dsh-compact-manager@1.0.6',
          distribution: 'seed',
          sourceType: 'npm',
          installed: false,
          satisfied: false,
          actionRequired: true,
          canUninstall: true,
        },
      ],
      loading: false,
      error: null,
      t: (k) => k,
      onRefresh: async () => {},
      onInstallPlugin: async () => ({ installed: true }),
      onRemovePlugin: async () => ({ removed: true }),
      onInstallAllPending: async () => ({ ok: false, attempted: 0, succeeded: 0, failed: 0, errors: ['boom-precheck'] }),
    })
    const errButtons = []
    const collectErrButtons = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { for (const c of node) collectErrButtons(c); return }
      if (node.type === 'button') errButtons.push(node)
      if (node.props?.children !== undefined) collectErrButtons(node.props.children)
    }
    collectErrButtons(errStubReact)
    const errInstallAllBtn = errButtons.find(b => String(b.props?.children) === 'wb.plugins.installAllBtn')
    assert.ok(errInstallAllBtn)
    globalThis.__ptSetStateCalls.length = 0
    await errInstallAllBtn.props.onClick()
    assert.ok(globalThis.__ptSetStateCalls.some(v => v && v.text === 'boom-precheck' && v.isError === true))
  } finally {
    delete globalThis.__ptSetStateCalls
  }

  const zhPluginKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('wb.plugins.') || k.startsWith('wb.kpi.plugins') || k === 'wb.tab.plugins' || k === 'wb.filter.pending').sort()
  const enPluginKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('wb.plugins.') || k.startsWith('wb.kpi.plugins') || k === 'wb.tab.plugins' || k === 'wb.filter.pending').sort()
  assert.ok(zhPluginKeys.length >= 20)
  assert.deepEqual(zhPluginKeys, enPluginKeys, 'plugin workbench zh and en dictionary keys match')

  const zhKbKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('wb.kb.') || k.startsWith('wb.kpi.knowledge') || k === 'wb.tab.knowledge').sort()
  const enKbKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('wb.kb.') || k.startsWith('wb.kpi.knowledge') || k === 'wb.tab.knowledge').sort()
  assert.ok(zhKbKeys.length >= 25, 'expected full knowledge workbench dictionary keys')
  assert.deepEqual(zhKbKeys, enKbKeys, 'knowledge workbench zh and en dictionary keys match')

  assert.ok(!/require\(["'](?:node:|electron)/.test(clientBundle), 'built workbench client has no node:* or electron requires')

  // Verify Enterprise workbench renders Knowledge tab & refactored Overview status summary
  statusListener(enterpriseStatus)
  await new Promise((resolve) => { setTimeout(resolve, 20) })
  mainProps.hooks.workbench.patch({ activeTab: 'overview' })
  const overviewWithKb = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(overviewWithKb.includes('wb.tab.knowledge') && overviewWithKb.includes('wb.tab.capabilities'), 'enterprise header renders streamlined Capabilities and Knowledge tabs')
  assert.ok(overviewWithKb.includes('set.nav.runtime') && overviewWithKb.includes('set.nav.account'), 'overview renders runtime and account quick-jump status cards')
  mainProps.hooks.workbench.patch({ activeTab: 'knowledge' })
  const kbTabJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(kbTabJson.includes('Engineering Docs') && !kbTabJson.includes('wb.kb.viewOnly'), 'knowledge tab renders space without view-only badge')
  assert.ok(kbTabJson.includes('dsh_wb_input has-icon'), 'knowledge search input includes has-icon class')

  // Real non-empty KnowledgeTab assertions (row + preview modal with download button)
  const kbTabOut = join(tempDir, 'knowledge-tab.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-kb',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : `
              export const useEffect = () => {};
              export const useRef = (v) => ({ current: v });
              export const useMemo = (fn) => fn();
              export const useCallback = (fn) => fn;
              export const useState = (v) => {
                const idx = globalThis.__kbStateIdx++;
                const preset = globalThis.__kbStatePresets;
                const val = preset && idx in preset ? preset[idx] : (typeof v === 'function' ? v() : v);
                return [val, () => {}];
              };
            `,
          loader: 'js',
        }))
      },
    }],
    outfile: kbTabOut,
    logLevel: 'silent',
  })
  const kbTabMod = await import(pathToFileURL(kbTabOut).href)
  const sampleDocs = [{
    id: 'kbd_1', spaceId: 'kbs_1', slug: 'docs', relPath: 'secret.md', name: 'secret.md',
    title: 'Secret Guide', sizeBytes: 42, version: 1, mimeType: 'text/markdown',
    sha256: 'a'.repeat(64), updatedAt: '2026-12-20T00:00:00Z', tags: [],
  }]
  const renderKbWithState = (previewOpen) => {
    globalThis.__kbStateIdx = 0
    globalThis.__kbStatePresets = {
      1: sampleDocs,
      13: previewOpen,
      16: previewOpen ? { kind: 'markdown', fileName: 'secret.md', relPath: 'secret.md', mimeType: 'text/markdown', sizeBytes: 42, text: '# Hi' } : null,
      17: previewOpen ? 'kbs_1' : null,
    }
    try {
      return JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
        available: true,
        syncing: false,
        authError: null,
        spaces: [{
          id: 'kbs_1', slug: 'docs', name: 'Docs', permission: 'read', syncPolicy: 'auto',
          subscribed: true, status: 'synced', fileCount: 1, totalBytes: 42, syncedFiles: 1,
        }],
        actions: mainProps.knowledgeActions,
        t: (k) => k,
      })))
    } finally {
      delete globalThis.__kbStateIdx
      delete globalThis.__kbStatePresets
    }
  }
  const listJson = renderKbWithState(false)
  assert.ok(listJson.includes('Secret Guide') && listJson.includes('"wb.kb.download"'), 'non-empty row renders doc and download button')
  const modalJson = renderKbWithState(true)
  assert.ok(modalJson.includes('role":"dialog"') && modalJson.includes('"wb.kb.download"'), 'preview modal renders dialog role and download button')

  // Verify manager project space renders tree-node sharers button and current-folder toolbar sharers button
  globalThis.__kbStateIdx = 0
  globalThis.__kbStatePresets = {
    1: [{
      id: 'kbd_g1', spaceId: 'kbs_proj', slug: 'proj-x', relPath: 'guides/intro.md', name: 'intro.md',
      title: 'Intro', sizeBytes: 128, version: 1, mimeType: 'text/markdown',
      sha256: 'b'.repeat(64), updatedAt: '2026-12-24T00:00:00Z', tags: [],
    }],
    4: 'guides',
    5: new Set(['', 'guides']),
    23: [{ id: 'kbp_1', pathPrefix: 'guides', targetType: 'user', targetId: 'u_1', permission: 'maintain' }],
  }
  let managerKbJson = ''
  try {
    managerKbJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: null,
      spaces: [{
        id: 'kbs_proj', slug: 'proj-x', name: 'Project X', spaceType: 'project', isManager: true,
        permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
        fileCount: 1, totalBytes: 128, syncedFiles: 1, folders: ['guides'],
      }],
      actions: mainProps.knowledgeActions,
      t: (k, p) => (p && 'n' in p ? `${k}:${p.n}` : k),
    })))
  } finally {
    delete globalThis.__kbStateIdx
    delete globalThis.__kbStatePresets
  }
  assert.ok(managerKbJson.includes('wb.kb.spaceType.project') && managerKbJson.includes('wb.kb.role.manager'), 'workbench renders project space and space manager role badges')
  assert.ok(managerKbJson.includes('dsh_wb_tooltipAnchor') && managerKbJson.includes('dsh_wb_kb_treeAction has-count'), 'workbench directory tree renders folder sharers shortcut wrapped in Tooltip with count')
  assert.ok(managerKbJson.includes('"wb.kb.sharersCount:1"'), 'workbench current-folder toolbar renders folder sharers button with count')

  // Verify Protocol v17 self-service entry visibility: empty state create button, project manager shows Members + Settings, department manager shows Settings only.
  const slugMod = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'kb-slug.ts')).href)
  assert.equal(slugMod.suggestKnowledgeSpaceSlug('客户交付方案'), 'customer-jf-solution')
  assert.equal(slugMod.suggestKnowledgeSpaceSlug('objects'), 'objects-space')
  assert.equal(slugMod.suggestKnowledgeSpaceSlug('Demo', ['demo']), 'demo-2')

  const selfServiceActions = {
    ...mainProps.knowledgeActions,
    getOrgPicker: async () => ({ ok: true, data: { departments: [], users: [], crossDeptAllowed: false } }),
    createSpace: async () => ({ ok: true }),
    updateSpace: async () => ({ ok: true }),
    archiveSpace: async () => ({ ok: true }),
    updateSpaceMembers: async () => ({ ok: true, members: [] }),
  }
  const emptyCanCreateJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [],
    creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.ok(emptyCanCreateJson.includes('"wb.kb.createSpace"'), 'empty KnowledgeTab shows create project space button when creationPolicy.enabled is true')
  const emptyCannotCreateJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [],
    creationPolicy: { enabled: false, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.equal(emptyCannotCreateJson.includes('"wb.kb.createSpace"'), false, 'empty KnowledgeTab hides create button when creationPolicy.enabled is false')

  const projMgrToolbarJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [{
      id: 'kbs_proj', slug: 'proj-x', name: 'Project X', spaceType: 'project', isManager: true,
      permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
      fileCount: 0, totalBytes: 0, syncedFiles: 0,
    }],
    creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 1 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.ok(projMgrToolbarJson.includes('"wb.kb.spaceMembers"') && projMgrToolbarJson.includes('"wb.kb.spaceSettings"'), 'project space manager sees Members and Settings buttons')

  const deptMgrToolbarJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
    available: true,
    syncing: false,
    authError: null,
    spaces: [{
      id: 'kbs_dept', slug: 'dept-x', name: 'Dept X', spaceType: 'department', isManager: true,
      permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
      fileCount: 0, totalBytes: 0, syncedFiles: 0,
    }],
    creationPolicy: { enabled: false, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
    actions: selfServiceActions,
    t: (k) => k,
  })))
  assert.equal(deptMgrToolbarJson.includes('"wb.kb.spaceMembers"'), false, 'department space manager must not see client Members button')
  assert.ok(deptMgrToolbarJson.includes('"wb.kb.spaceSettings"'), 'department space manager still sees Space Settings button')

  // Verify Hook invocation order stays identical when KnowledgeTab switches from available=false to available=true (Issue 1 regression).
  globalThis.__kbStateIdx = 0
  let hooksCountUnavailable = 0
  try {
    kbTabMod.KnowledgeTab({
      available: false,
      syncing: false,
      authError: null,
      spaces: [],
      creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
      actions: selfServiceActions,
      t: (k) => k,
    })
    hooksCountUnavailable = globalThis.__kbStateIdx
  } finally {
    delete globalThis.__kbStateIdx
  }
  globalThis.__kbStateIdx = 0
  let hooksCountAvailable = 0
  try {
    kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: null,
      spaces: [],
      creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
      actions: selfServiceActions,
      t: (k) => k,
    })
    hooksCountAvailable = globalThis.__kbStateIdx
  } finally {
    delete globalThis.__kbStateIdx
  }
  assert.equal(hooksCountUnavailable, hooksCountAvailable, 'KnowledgeTab useState count must stay identical across available=false -> true')

  // Also test real KnowledgeTab + KnowledgeSpaceModals with deterministic Hook call-sequence tracker (catches useCallback/useMemo/useEffect ordering drift across available=false -> true).
  const kbHooksSeqOut = join(tempDir, 'kb-tab-hooks-seq.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'seq-track-react-kb',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'seq-react-kb' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'seq-react-kb' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : `
              const rec = (k) => { if (globalThis.__kbHookLog) globalThis.__kbHookLog.push(k); };
              export const useEffect = () => { rec('useEffect'); };
              export const useRef = (v) => { rec('useRef'); return { current: v }; };
              export const useMemo = (fn) => { rec('useMemo'); return fn(); };
              export const useCallback = (fn) => { rec('useCallback'); return fn; };
              export const useState = (v) => {
                rec('useState');
                const idx = globalThis.__kbStateIdx++;
                const preset = globalThis.__kbStatePresets;
                const val = preset && idx in preset ? preset[idx] : (typeof v === 'function' ? v() : v);
                return [val, () => {}];
              };
            `,
          loader: 'js',
        }))
      },
    }],
    outfile: kbHooksSeqOut,
    logLevel: 'silent',
  })
  const kbHooksSeqMod = await import(pathToFileURL(kbHooksSeqOut).href)
  const captureHookSequence = (available) => {
    globalThis.__kbHookLog = []
    globalThis.__kbStateIdx = 0
    try {
      kbHooksSeqMod.KnowledgeTab({
        available,
        syncing: false,
        authError: null,
        spaces: [],
        creationPolicy: { enabled: true, allowedSpaceTypes: ['project'], crossDeptAllowed: false, maxSpacesPerCreator: 5, createdCount: 0 },
        actions: selfServiceActions,
        t: (k) => k,
      })
      return [...globalThis.__kbHookLog]
    } finally {
      delete globalThis.__kbHookLog
      delete globalThis.__kbStateIdx
    }
  }
  assert.deepEqual(
    captureHookSequence(false),
    captureHookSequence(true),
    'KnowledgeTab full Hook sequence (useState/useRef/useMemo/useCallback/useEffect) must match across available=false and available=true',
  )

  // Verify KnowledgeSpaceModals keeps Save disabled when members are not loaded (Issue 2) and guards backdrop click via onPointerDown (Issue 7).
  const kbModalsOut = join(tempDir, 'kb-space-modals.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeSpaceModals.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-react-kb-modals',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb-modals' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb-modals' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : `
              export const useEffect = () => {};
              export const useRef = (v) => ({ current: v });
              export const useMemo = (fn) => fn();
              export const useCallback = (fn) => fn;
              export const useState = (v) => {
                const idx = globalThis.__kbStateIdx++;
                const preset = globalThis.__kbStatePresets;
                const val = preset && idx in preset ? preset[idx] : (typeof v === 'function' ? v() : v);
                return [val, () => {}];
              };
            `,
          loader: 'js',
        }))
      },
    }],
    outfile: kbModalsOut,
    logLevel: 'silent',
  })
  const kbModalsMod = await import(pathToFileURL(kbModalsOut).href)
  const findButtons = (node, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const item of node) findButtons(item, out)
      return out
    }
    if (node.type === 'button') out.push(node)
    if (node.props?.children !== undefined) findButtons(node.props.children, out)
    return out
  }
  globalThis.__kbStateIdx = 0
  let membersModalTree
  try {
    membersModalTree = kbModalsMod.KnowledgeSpaceModals({
      modal: {
        kind: 'members',
        space: {
          id: 'kbs_proj', slug: 'proj-x', name: 'Project X', spaceType: 'project', isManager: true,
          permission: 'maintain', syncPolicy: 'auto', subscribed: true, status: 'synced',
          fileCount: 0, totalBytes: 0, syncedFiles: 0,
        },
      },
      spaces: [],
      actions: selfServiceActions,
      t: (k) => k,
      onClose: () => {},
      onOpenArchive: () => {},
      onCreated: () => {},
      onUpdated: () => {},
      onArchived: () => {},
      onMembersSaved: () => {},
    })
  } finally {
    delete globalThis.__kbStateIdx
  }
  assert.equal(typeof membersModalTree?.props?.onPointerDown, 'function', 'KnowledgeSpaceModals backdrop must attach onPointerDown drag-out guard')
  const saveButtons = findButtons(membersModalTree).filter(btn => btn.props?.children === 'wb.kb.save')
  assert.equal(saveButtons.length, 1)
  assert.equal(saveButtons[0].props.disabled, true, 'KnowledgeSpaceModals Save button must be disabled before members are successfully loaded')

  // Verify create-space modal uses accessible button[aria-expanded] instead of controlled <details>
  globalThis.__kbStateIdx = 0
  let createModalTree
  try {
    createModalTree = kbModalsMod.KnowledgeSpaceModals({
      modal: { kind: 'create' },
      spaces: [],
      actions: selfServiceActions,
      t: (k) => k,
      onClose: () => {},
      onOpenArchive: () => {},
      onCreated: () => {},
      onUpdated: () => {},
      onArchived: () => {},
      onMembersSaved: () => {},
    })
  } finally {
    delete globalThis.__kbStateIdx
  }
  const advToggleBtns = findButtons(createModalTree).filter(btn => btn.props?.className === 'dsh_wb_kb_advancedSummary')
  assert.equal(advToggleBtns.length, 1, 'create-space modal must render button-based advanced section toggle')
  assert.equal(advToggleBtns[0].props['aria-expanded'], false, 'create-space advanced section starts collapsed')
  const kbModalsSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeSpaceModals.tsx'), 'utf8')
  assert.equal(/<details\b/u.test(kbModalsSrc), false, 'KnowledgeSpaceModals must not use controlled <details> toggle loop')
  assert.ok(kbModalsSrc.includes("res.errorCode === 'kb_slug_exists'"), 'KnowledgeSpaceModals must inspect structured errorCode for slug collision')

  // Verify authError renders localized wb.kb.authError copy and docsError includes retry button
  globalThis.__kbStateIdx = 0
  globalThis.__kbStatePresets = { 3: 'wb.kb.connectionError' }
  let errJson = ''
  try {
    errJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: 'HTTP 401',
      spaces: [{
        id: 'kbs_1', slug: 'docs', name: 'Docs', permission: 'read', syncPolicy: 'auto',
        subscribed: true, status: 'auth_error', fileCount: 0, totalBytes: 0, syncedFiles: 0,
      }],
      actions: mainProps.knowledgeActions,
      t: (k) => k,
    })))
  } finally {
    delete globalThis.__kbStateIdx
    delete globalThis.__kbStatePresets
  }
  assert.ok(errJson.includes('"wb.kb.authError"') && !errJson.includes('"HTTP 401"'), 'KnowledgeTab renders localized auth error copy instead of raw HTTP 401')
  assert.ok(errJson.includes('"wb.kb.retry"'), 'KnowledgeTab renders retry button alongside docsError')

  // Verify KnowledgeTab renders sync error banner (lastError) and separate rename + move buttons, plus KnowledgeMoveModal tree/conflict logic
  globalThis.__kbStateIdx = 0
  globalThis.__kbStatePresets = {
    1: [{
      id: 'kbd_err_1', spaceId: 'kbs_err', slug: 'erp', relPath: 'PMC/pmc-state.json', name: 'pmc-state.json',
      title: 'pmc-state.json', sizeBytes: 64, version: 1, mimeType: 'application/json',
      sha256: 'c'.repeat(64), updatedAt: '2026-12-29T00:00:00Z', tags: [],
    }],
    4: 'PMC',
    5: new Set(['', 'PMC']),
  }
  let syncErrKbJson = ''
  try {
    syncErrKbJson = JSON.stringify(renderDeep(kbTabMod.KnowledgeTab({
      available: true,
      syncing: false,
      authError: null,
      spaces: [{
        id: 'kbs_err', slug: 'erp', name: 'ERP', permission: 'maintain', isManager: true,
        syncPolicy: 'auto', subscribed: true, status: 'error', lastError: 'knowledge space parent path is not a directory',
        fileCount: 1, totalBytes: 64, syncedFiles: 0, folders: ['PMC'],
      }],
      actions: { ...mainProps.knowledgeActions, moveDocument: async () => ({ ok: true }), renameFolder: async () => ({ ok: true }) },
      t: (k, p) => (p && 'detail' in p ? `${k}:${p.detail}` : k),
    })))
  } finally {
    delete globalThis.__kbStateIdx
    delete globalThis.__kbStatePresets
  }
  assert.ok(syncErrKbJson.includes('wb.kb.syncErrorBanner:knowledge space parent path is not a directory'), 'KnowledgeTab must render space lastError banner when status=error')
  assert.ok(syncErrKbJson.includes('"wb.kb.rename"') && syncErrKbJson.includes('"wb.kb.move"'), 'KnowledgeTab must expose separate rename and move actions for maintainable documents')

  const kbMoveOut = join(tempDir, 'kb-move-modal.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeMoveModal.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-react-kb-move',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb-move' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb-move' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
          loader: 'js',
        }))
      },
    }],
    outfile: kbMoveOut,
    logLevel: 'silent',
  })
  const kbMoveMod = await import(pathToFileURL(kbMoveOut).href)
  assert.equal(kbMoveMod.validateSingleSegmentName('pmc-state.json'), null)
  assert.equal(kbMoveMod.validateSingleSegmentName('dir/pmc-state.json'), 'invalid')
  assert.equal(kbMoveMod.validateSingleSegmentName('..'), 'invalid')
  assert.equal(kbMoveMod.validateSingleSegmentName('   '), 'empty')
  const spA = { id: 'sp_a', slug: 'a', name: 'Space A', permission: 'maintain', isManager: true, syncPolicy: 'auto', subscribed: true, status: 'synced', fileCount: 1, totalBytes: 10, syncedFiles: 1, folders: ['docs', 'empty'] }
  const spB = { id: 'sp_b', slug: 'b', name: 'Space B', permission: 'maintain', maintainPrefixes: ['allowed'], syncPolicy: 'auto', subscribed: true, status: 'synced', fileCount: 0, totalBytes: 0, syncedFiles: 0, folders: ['allowed', 'readonly'] }
  const docInA = { id: 'd1', spaceId: 'sp_a', slug: 'a', relPath: 'docs/report.md', name: 'report.md', title: 'report.md', sizeBytes: 10, version: 1, mimeType: 'text/markdown', sha256: 'a'.repeat(64), updatedAt: '2026-12-29T00:00:00Z', tags: [] }
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' }, sourceSpaceId: 'sp_a', targetSpace: spA, targetFolder: 'docs', targetDocs: [docInA], targetFolders: ['docs'] }).reason, 'same_location')
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'folder', fromPath: 'docs', name: 'docs' }, sourceSpaceId: 'sp_a', targetSpace: spA, targetFolder: 'docs/sub', targetDocs: [docInA], targetFolders: ['docs/sub'] }).reason, 'self_subtree')
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' }, sourceSpaceId: 'sp_a', targetSpace: spB, targetFolder: 'readonly', targetDocs: [], targetFolders: ['allowed', 'readonly'] }).reason, 'not_writable')
  assert.equal(kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/empty', name: 'empty' }, sourceSpaceId: 'sp_a', targetSpace: spA, targetFolder: '', targetDocs: [docInA], targetFolders: ['empty'] }).reason, 'name_conflict')
  const validCross = kbMoveMod.evaluateMoveDestination({ target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' }, sourceSpaceId: 'sp_a', targetSpace: spB, targetFolder: 'allowed', targetDocs: [], targetFolders: ['allowed'] })
  assert.equal(validCross.canSubmit, true)
  assert.equal(validCross.crossSpace, true)
  assert.equal(validCross.destinationPath, 'allowed/report.md')
  const moveModalJson = JSON.stringify(renderDeep(kbMoveMod.KnowledgeMoveModal({
    target: { kind: 'doc', docId: 'd1', fromPath: 'docs/report.md', name: 'report.md' },
    sourceSpace: spA,
    sourceDocs: [docInA],
    spaces: [spA, spB],
    actions: mainProps.knowledgeActions,
    t: (k) => k,
    onClose: () => {},
    onMoved: () => {},
  })))
  assert.ok(
    moveModalJson.includes('dsh-wb-kb-move-title')
      && moveModalJson.includes('"role":"tree"')
      && moveModalJson.includes('"role":"combobox"')
      && moveModalJson.includes('"aria-haspopup":"listbox"')
      && moveModalJson.includes('Space A'),
    'KnowledgeMoveModal renders dialog title, directory tree, and SelectMenu multi-space combobox',
  )
  const kbMoveSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeMoveModal.tsx'), 'utf8')
  assert.equal(/\btitle=/.test(kbMoveSrc), false, 'KnowledgeMoveModal must not use native title attribute')
  assert.equal(/<select\b/.test(kbMoveSrc), false, 'KnowledgeMoveModal must use SelectMenu instead of native <select>')

  // Verify SelectMenu closed combobox & open listbox portal options + onChange callback.
  const selectMenuOut = join(tempDir, 'select-menu.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'SelectMenu.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-react-select-menu',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-select-menu' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-select-menu' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : 'export const useState = (v) => { const idx = (globalThis.__selStateIdx ?? 0); globalThis.__selStateIdx = idx + 1; const init = (globalThis.__selStatePresets && idx in globalThis.__selStatePresets) ? globalThis.__selStatePresets[idx] : (typeof v === "function" ? v() : v); return [init, () => {}]; }; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
          loader: 'js',
        }))
      },
    }],
    outfile: selectMenuOut,
    logLevel: 'silent',
  })
  const selectMenuMod = await import(pathToFileURL(selectMenuOut).href)
  const prevDoc = globalThis.document
  let chosenValue = null
  try {
    globalThis.document = { body: {} }
    globalThis.__selStateIdx = 0
    globalThis.__selStatePresets = { 0: true, 2: 1 }
    const openTree = renderDeep(selectMenuMod.SelectMenu({
      id: 'test-sel',
      value: 'sp_a',
      options: [
        { value: 'sp_a', label: 'Space A' },
        { value: 'sp_b', label: 'Space B' },
      ],
      onChange: (v) => { chosenValue = v },
    }))
    const openJson = JSON.stringify(openTree)
    assert.ok(openJson.includes('"role":"combobox"') && openJson.includes('"role":"listbox"') && openJson.includes('"role":"option"') && openJson.includes('Space B'), 'SelectMenu renders combobox trigger and listbox options when open')
    const findOptionButton = (node, label) => {
      if (node === null || typeof node !== 'object') return null
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findOptionButton(item, label)
          if (hit !== null) return hit
        }
        return null
      }
      if (node.props?.role === 'option' && JSON.stringify(node.props.children).includes(label)) return node
      return findOptionButton(node.props?.children, label)
    }
    const optB = findOptionButton(openTree, 'Space B')
    assert.ok(optB !== null && typeof optB.props?.onClick === 'function', 'SelectMenu option button exposes onClick handler')
    optB.props.onClick()
    assert.equal(chosenValue, 'sp_b', 'SelectMenu option click commits selected value')
  } finally {
    delete globalThis.__selStateIdx
    delete globalThis.__selStatePresets
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }

  // Verify SkillsTab in server mode renders AI chat submit button and multi-mode submission tabs.
  mainProps.hooks.workbench.patch({ activeTab: 'skills', skillsLoaded: true, skills: [] })
  const skillsTabJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(skillsTabJson.includes('wb.skills.chatSubmitBtn'), 'enterprise server skills tab must render AI chat submit button')
  assert.ok(skillsTabJson.includes('wb.skills.submitBtn'), 'enterprise server skills tab must render manual submit button')

  // Verify stageCompanySkillPrompt matches real upstream sessions.list / workspaces.list snapshot contracts
  // and preserves `this` receiver binding on class-prototype service methods (e.g. UiWorkspaceService.openWorkspace).
  const chatHandoffMod = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'chat-handoff.ts')).href)
  let openedWs = null
  let stagedPrompt = null
  class PrototypeUiWorkspace {
    constructor(sessionId) {
      this.sessionId = sessionId
    }
    async openWorkspace(wsId, onSession) {
      return this.openWorkspaceSession(wsId, onSession)
    }
    async openWorkspaceSession(wsId, onSession) {
      openedWs = wsId
      onSession?.(this.sessionId)
    }
  }
  class PrototypeSessions {
    constructor(byId) {
      this.list = { getSnapshot: () => ({ phase: 'ready', byId }) }
      this.tag = 'retained'
    }
    binding(sid) {
      assert.equal(this.tag, 'retained')
      return { sessionId: sid }
    }
  }
  class PrototypeInput {
    constructor() {
      this.tag = 'input'
    }
    requestDraftInitialization(_binding, opts) {
      assert.equal(this.tag, 'input')
      stagedPrompt = opts.prompt
      return 'applied'
    }
  }
  class PrototypeWorkspaces {
    constructor(items, onInitializeDefault) {
      this.list = { getSnapshot: () => ({ phase: 'ready', items }) }
      this.onInitializeDefault = onInitializeDefault
    }
    async initializeDefault() {
      return this.onInitializeDefault?.()
    }
  }
  const upstreamShapedServices = {
    sessions: new PrototypeSessions({ s1: { id: 's1', updatedAt: 1000, retainedBy: { mainView: 1 } } }),
    workspaces: new PrototypeWorkspaces([{ workspaceId: 'ws-main', sessionIds: ['s1'] }]),
    uiWorkspace: new PrototypeUiWorkspace('s1'),
    conversation: {
      input: new PrototypeInput(),
    },
  }
  const handoffOk = await chatHandoffMod.stageCompanySkillPrompt(upstreamShapedServices, '/company-skill demo')
  assert.deepEqual(handoffOk, { ok: true })
  assert.equal(openedWs, 'ws-main')
  assert.equal(stagedPrompt, '/company-skill demo')

  // Verify initializeDefault fallback when workspaces.list snapshot is empty.
  let initializedDefault = false
  const emptyWsServices = {
    sessions: new PrototypeSessions({}),
    workspaces: new PrototypeWorkspaces([], async () => {
      initializedDefault = true
      return { workspaceId: 'ws-default' }
    }),
    uiWorkspace: new PrototypeUiWorkspace('s-new'),
    conversation: {
      input: new PrototypeInput(),
    },
  }
  const handoffDefault = await chatHandoffMod.stageCompanySkillPrompt(emptyWsServices, '/company-skill default')
  assert.deepEqual(handoffDefault, { ok: true })
  assert.equal(initializedDefault, true)
  assert.equal(openedWs, 'ws-default')

  const zhDiagKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('set.diag.')).sort()
  const enDiagKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('set.diag.')).sort()
  assert.ok(zhDiagKeys.length >= 15, 'expected full diagnostics dictionary keys')
  assert.deepEqual(zhDiagKeys, enDiagKeys, 'diagnostics zh and en dictionary keys match')

  const diagOut = join(tempDir, 'diagnostics-section.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'DiagnosticsSection.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-diag',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-diag' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-diag' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
          loader: 'js',
        }))
      },
    }],
    outfile: diagOut,
    logLevel: 'silent',
  })
  const diagMod = await import(pathToFileURL(diagOut).href)
  const diagBridgeStub = {
    platform: 'darwin',
    versions: { electron: '44.7.0', chrome: '132', node: '24' },
    connection: { enterpriseAction: async () => ({ ok: true }) },
    diagnostics: {
      preview: async () => ({ ok: true, summary: '# ok', privacyLevel: 'anonymous', redaction: { privacyLevel: 'anonymous', totalRedactions: 1, counts: { secret: 1, path: 0, identity: 0, privateHost: 0, urlParam: 0, truncated: 0 }, excludedDataNotice: [] }, probeSummary: { total: 1, ok: 1, failed: 0, skipped: 0 } }),
      copySummary: async () => ({ ok: true, text: '# ok', redactionCount: 1 }),
      exportBundle: async () => ({ ok: true, sizeBytes: 1024, redactionCount: 1 }),
    },
    update: {},
  }
  const personalDiagJson = JSON.stringify(renderDeep(diagMod.DiagnosticsSection({ mode: 'local', t: (k) => k, bridge: diagBridgeStub })))
  assert.ok(personalDiagJson.includes('set.diag.anonOnlyNote') && !personalDiagJson.includes('set.diag.privacyIt'), 'personal mode enforces anonymous-only diagnostics UI')
  assert.ok(personalDiagJson.includes('role":"switch"') && personalDiagJson.includes('set.diag.copyBtn') && personalDiagJson.includes('set.diag.exportBtn') && personalDiagJson.includes('set.diag.previewBtn'))
  const enterpriseDiagJson = JSON.stringify(renderDeep(diagMod.DiagnosticsSection({ mode: 'enterprise', t: (k) => k, bridge: diagBridgeStub })))
  assert.ok(enterpriseDiagJson.includes('set.diag.privacyAnon') && enterpriseDiagJson.includes('set.diag.privacyIt') && enterpriseDiagJson.includes('role":"radiogroup"'), 'enterprise mode exposes privacy level segmented control')

  const zhSecKeys = Object.keys(localeDictionaries.zh).filter(k => k.startsWith('sec.')).sort()
  const enSecKeys = Object.keys(localeDictionaries.en).filter(k => k.startsWith('sec.')).sort()
  assert.ok(zhSecKeys.length >= 30, 'expected full security guardrails dictionary keys')
  assert.deepEqual(zhSecKeys, enSecKeys, 'security guardrails zh and en dictionary keys match')

  const secOut = join(tempDir, 'security-section.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'SecurityGuardrailsSection.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-sec',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react-sec' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-sec' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {};',
          loader: 'js',
        }))
      },
    }],
    outfile: secOut,
    logLevel: 'silent',
  })
  const secMod = await import(pathToFileURL(secOut).href)
  const secBridgeStub = {
    platform: 'darwin',
    versions: { electron: '44.7.0', chrome: '132', node: '24' },
    connection: { enterpriseAction: async () => ({ ok: true }) },
    security: {
      getState: async () => ({
        enterprise: false,
        locked: false,
        localGuardrails: {
          protectSensitiveRead: true,
          blockDangerousCommands: true,
          preventSecretLeakage: true,
          promptRemotePlaintextHttp: false,
        },
        effectivePolicy: { profile: 'standard' },
        gatewayDlpSummary: null,
        recentEvents: [],
      }),
      updateLocal: async () => ({ ok: false }),
      clearLocalAudit: async () => ({ ok: true, removed: 0 }),
    },
    update: {},
  }
  const personalSecJson = JSON.stringify(renderDeep(secMod.SecurityGuardrailsSection({ mode: 'personal', chinese: true, t: (k) => k, bridge: secBridgeStub })))
  assert.ok(personalSecJson.includes('sec.personalDesc') && !personalSecJson.includes('sec.sourcePersonalSoft'), 'personal mode renders clean heading without redundant source badge')
  assert.ok(personalSecJson.includes('sec.sw.protectSensitiveRead') && personalSecJson.includes('sec.sw.blockDangerousCommands') && personalSecJson.includes('sec.sw.preventSecretLeakage') && personalSecJson.includes('sec.sw.promptRemotePlaintextHttp'), 'personal mode renders all 4 guardrail switches')
  const enterpriseSecJson = JSON.stringify(renderDeep(secMod.SecurityGuardrailsSection({ mode: 'enterprise', chinese: true, t: (k) => k, bridge: secBridgeStub })))
  assert.ok(enterpriseSecJson.includes('sec.enterpriseDesc') && !enterpriseSecJson.includes('sec.sourceGatewayHard') && !enterpriseSecJson.includes('sec.sourceEnterpriseSoft'), 'enterprise mode omits redundant header badges already shown in policy facts')
  assert.ok(enterpriseSecJson.includes('sec.clearLocalAuditEnterpriseNote') && !enterpriseSecJson.includes('role":"switch"'), 'enterprise mode is read-only and clarifies local log clearing does not affect server audit')

  // M5-9: Enterprise file protection status must remain active when boundary, protectEnvFiles, or custom rules are active even if protectSensitiveRead=false
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: false, boundary: { mode: 'workspace' } }),
    true,
    'workspace boundary keeps enterprise file protection active when protectSensitiveRead=false',
  )
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: false, boundary: { mode: 'host' }, rules: [{ id: 'r1' }] }),
    true,
    'custom file rules keep enterprise file protection active',
  )
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: true, boundary: { mode: 'host' } }),
    true,
    'protectEnvFiles keeps enterprise file protection active',
  )
  assert.equal(
    secMod.isEnterpriseFileProtectionActive({ protectSensitiveRead: false, protectEnvFiles: false, boundary: { mode: 'host' } }),
    false,
    'file protection is off only when all file guardrails are disabled',
  )

  // M5-5 & M5-10: KnowledgeTab PDF dataUrlToBlobUrl fail-closed MIME enforcement, modal aria-labelledby, and zero native title on tree labels
  {
    const kbPdfTabOut = join(tempDir, 'knowledge-tab-pdf.mjs')
    await build({
      entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      plugins: [{
        name: 'stub-react-kb-tab',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-kb-tab' }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-kb-tab' }, args => ({
            contents: args.path === 'react/jsx-runtime'
              ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
              : args.path === 'react-dom'
                ? 'export const createPortal = (node) => node;'
                : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
            loader: 'js',
          }))
        },
      }],
      outfile: kbPdfTabOut,
      logLevel: 'silent',
    })
    const kbPdfTabMod = await import(pathToFileURL(kbPdfTabOut).href)
    assert.equal(kbPdfTabMod.dataUrlToBlobUrl('data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4='), null, 'PDF preview helper must reject text/html data URL')
    assert.equal(kbPdfTabMod.dataUrlToBlobUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), null, 'PDF preview helper must reject image/svg+xml data URL')
    assert.equal(kbPdfTabMod.dataUrlToBlobUrl('data:application/pdf,raw-not-base64'), null, 'PDF preview helper must reject non-base64 PDF data URL')
    const validPdfBlobUrl = kbPdfTabMod.dataUrlToBlobUrl('data:application/pdf;base64,JVBERi0xLjQ=')
    assert.ok(typeof validPdfBlobUrl === 'string' && validPdfBlobUrl.startsWith('blob:'), 'PDF preview helper accepts strict application/pdf base64 data URL')
    URL.revokeObjectURL(validPdfBlobUrl)
    const kbTabSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx'), 'utf8')
    for (const titleId of [
      'dsh-wb-kb-new-folder-title',
      'dsh-wb-kb-rename-title',
      'dsh-wb-kb-delete-title',
      'dsh-wb-kb-sharers-title',
    ]) {
      assert.ok(kbTabSrc.includes(`aria-labelledby="${titleId}"`), `KnowledgeTab management dialog must set aria-labelledby="${titleId}"`)
    }
    assert.equal(kbTabSrc.includes('className="dsh_wb_kb_treeLabel" title='), false, 'KnowledgeTab tree label must not use native title attribute')
  }

  // M5-8: DesktopSettingsTab updateActionText & hasUpdateAttention cover restartRequired (mac-permission / linux)
  {
    const desktopSettingsOut = join(tempDir, 'desktop-settings-tab.mjs')
    await build({
      entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'DesktopSettingsTab.tsx')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react/jsx-runtime'],
      plugins: [{
        name: 'stub-react-ds-tab',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-ds-tab' }))
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-ds-tab' }, args => ({
            contents: args.path === 'react/jsx-runtime'
              ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
              : args.path === 'react-dom'
                ? 'export const createPortal = (node) => node;'
                : 'export const useState = (v) => [typeof v === "function" ? v() : v, () => {}]; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useCallback = (fn) => fn;',
            loader: 'js',
          }))
        },
      }],
      outfile: desktopSettingsOut,
      logLevel: 'silent',
    })
    const dsTabMod = await import(pathToFileURL(desktopSettingsOut).href)
    const identityT = (k) => k
    assert.equal(dsTabMod.updateActionText({ phase: 'restartRequired', manualInstallReason: 'mac-permission' }, identityT), 'set.update.revealDmg')
    assert.equal(dsTabMod.updateActionText({ phase: 'restartRequired', manualInstallReason: 'linux' }, identityT), 'set.update.revealInstaller')
    assert.equal(dsTabMod.updateActionText({ phase: 'downloaded' }, identityT), 'set.update.restartInstall')
    assert.equal(dsTabMod.updateActionText({ phase: 'error', failure: 'install' }, identityT), 'set.update.retryInstall')
    assert.equal(dsTabMod.updateActionText({ phase: 'available', mandatory: true }, identityT), 'set.update.install')
    assert.equal(dsTabMod.updateActionText({ phase: 'available', mandatory: false }, identityT), 'set.update.download')
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'restartRequired', manualInstallReason: 'mac-permission' }), true, 'restartRequired must raise update nav attention badge')
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'available' }), true)
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'downloaded' }), true)
    assert.equal(dsTabMod.hasUpdateAttention({ phase: 'idle' }), false)
  }

  // Verify complete zh/en locale parity across all workbench keys.
  assert.deepEqual(
    Object.keys(localeDictionaries.zh).sort(),
    Object.keys(localeDictionaries.en).sort(),
    'all workbench zh and en locale keys must match',
  )

  // Verify backward-compatible setActiveTab routing and quotaHighlightEpoch lifecycle in both enterprise and personal modes.
  statusListener(enterpriseStatus)
  await new Promise((resolve) => { setTimeout(resolve, 10) })
  mainProps.onSelectTab('skills')
  assert.equal(mainProps.hooks.workbench.getSnapshot().activeTab, 'capabilities')
  assert.equal(mainProps.hooks.workbench.getSnapshot().capabilitiesSubTab, 'skills')
  mainProps.onSelectTab('mcps')
  assert.equal(mainProps.hooks.workbench.getSnapshot().capabilitiesSubTab, 'mcps')
  mainProps.onSelectTab('plugins')
  assert.equal(mainProps.hooks.workbench.getSnapshot().capabilitiesSubTab, 'plugins')
  mainProps.onSelectTab('quotas')
  assert.equal(mainProps.hooks.workbench.getSnapshot().activeTab, 'overview')
  assert.ok(mainProps.hooks.workbench.getSnapshot().quotaHighlightEpoch > 0, 'quotas navigation increments quotaHighlightEpoch')
  mainProps.onSelectTab('overview')
  assert.equal(mainProps.hooks.workbench.getSnapshot().quotaHighlightEpoch, 0, 'regular overview navigation clears quotaHighlightEpoch')
  for (const [legacyTab, expectedSection] of [
    ['connection', 'general'],
    ['general', 'general'],
    ['security', 'security'],
    ['runtime', 'runtime'],
    ['enterprise', 'account'],
    ['account', 'account'],
    ['diagnostics', 'diagnostics'],
    ['updates', 'updates'],
  ]) {
    mainProps.onSelectTab(legacyTab)
    assert.equal(mainProps.hooks.workbench.getSnapshot().activeTab, 'client')
    assert.equal(mainProps.hooks.workbench.getSnapshot().settingsSection, expectedSection)
  }

  // Verify CapabilitiesTab all-view, pending banner, search aria-label, and AccountOrgSection enterprise rendering.
  mainProps.hooks.workbench.patch({
    activeTab: 'capabilities',
    capabilitiesSubTab: 'all',
    skillsLoaded: true,
    skills: [{ id: 's1', title: 'Skill One', version: 1, distribution: 'optional', installed: false, updatedAt: '' }],
    mcpsLoaded: true,
    mcps: [{ id: 'm1', title: 'MCP One', version: 1, transport: 'stdio', distribution: 'everyone', installed: true, updatedAt: '' }],
    pluginsLoaded: true,
    plugins: [{ name: 'p1', title: 'Plugin One', version: '1.0.0', spec: 'p1@1.0.0', distribution: 'exact', sourceType: 'npm', installed: false, satisfied: false, actionRequired: true, canUninstall: false }],
  })
  const capAllJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(capAllJson.includes('wb.cap.searchPlaceholder') && capAllJson.includes('wb.cap.pendingPluginsBanner'), 'CapabilitiesTab renders unified search and pending plugin banner')
  assert.ok(capAllJson.includes('Skill One') && capAllJson.includes('MCP One') && capAllJson.includes('Plugin One'), 'CapabilitiesTab all-view aggregates skills, mcps, and plugins')
  assert.ok(capAllJson.includes('"role":"tabpanel"') && capAllJson.includes('dsh-wb-cap-panel-all'), 'CapabilitiesTab links sub-tabs with tabpanel')

  mainProps.hooks.workbench.patch({
    activeTab: 'client',
    settingsSection: 'account',
    account: {
      user: { id: 'u1', name: 'Ada', email: 'ada@acme.example', hasPassword: true },
      passwordLoginMode: 'all',
      profiles: [{ id: 'p1', name: 'Engineering', version: 1 }],
      deviceLimit: { max: 5, policy: 'reject' },
      currentDeviceId: 'd1',
      devices: [
        { id: 'd1', hostname: 'ADA-LAPTOP', platform: 'win32', arch: 'x64', clientVersion: '2.1.1', createdAt: '', lastSeenAt: new Date().toISOString(), current: true },
        { id: 'd2', hostname: 'ADA-MAC', platform: 'darwin', arch: 'arm64', clientVersion: '2.1.0', createdAt: '', lastSeenAt: new Date().toISOString(), current: false },
      ],
    },
  })
  const entAccountJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(entAccountJson.includes('ADA-LAPTOP') && entAccountJson.includes('wb.overview.deviceRevoke') && entAccountJson.includes('wb.password.changeBtn'), 'AccountOrgSection renders devices, revoke action, and password management')
  assert.ok(entAccountJson.includes('"role":"tabpanel"') && entAccountJson.includes('dsh-wb-settings-panel-account'), 'SettingsShell exposes linked tabpanel semantics')

  // Verify SkillsTab modal renders submitError inside dialog body rather than outside the backdrop.
  const skillsModalOut = join(tempDir, 'skills-modal.mjs')
  await build({
    entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'SkillsTab.tsx')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    plugins: [{
      name: 'stub-react-skills-modal',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^(?:react(?:-dom|\/jsx-runtime)?)$/ }, args => ({ path: args.path, namespace: 'stub-react-skills-modal' }))
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-skills-modal' }, args => ({
          contents: args.path === 'react/jsx-runtime'
            ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
            : args.path === 'react-dom'
              ? 'export const createPortal = (node) => node;'
              : `
              export const useEffect = () => {};
              export const useRef = (v) => ({ current: v });
              export const useMemo = (fn) => fn();
              export const useCallback = (fn) => fn;
              export const useState = (v) => {
                const idx = globalThis.__skStateIdx++;
                const preset = globalThis.__skStatePresets;
                const val = preset && idx in preset ? preset[idx] : (typeof v === 'function' ? v() : v);
                return [val, () => {}];
              };
            `,
          loader: 'js',
        }))
      },
    }],
    outfile: skillsModalOut,
    logLevel: 'silent',
  })
  const skillsModalMod = await import(pathToFileURL(skillsModalOut).href)
  globalThis.__skStateIdx = 0
  globalThis.__skStatePresets = {
    5: true,
    13: 'INVALID_SKILL_ID_ERR',
  }
  try {
    const modalTree = renderDeep(skillsModalMod.SkillsTab({
      mode: 'server',
      skills: [],
      submissions: [],
      loading: false,
      error: null,
      t: (k) => k,
      onRefresh: async () => {},
      onToggleSkill: async () => ({ saved: true }),
      onSubmitSkill: async () => ({ ok: false, error: 'boom' }),
    }))
    const findDialog = (node) => {
      if (!node || typeof node !== 'object') return null
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findDialog(child)
          if (hit !== null) return hit
        }
        return null
      }
      if (node.props?.role === 'dialog') return node
      return findDialog(node.props?.children)
    }
    const dialogNode = findDialog(modalTree)
    assert.ok(dialogNode !== null, 'SkillsTab renders role=dialog modal when submitOpen is true')
    assert.equal(dialogNode.props.tabIndex, -1, 'SkillsTab modal container supports programmatic focus')
    assert.ok(JSON.stringify(dialogNode).includes('INVALID_SKILL_ID_ERR'), 'SkillsTab renders submitError inside dialog body')
  } finally {
    delete globalThis.__skStateIdx
    delete globalThis.__skStatePresets
  }

  // Verify copyright & license attribution in both Enterprise Overview footer and Updates & About section.
  mainProps.hooks.workbench.patch({ activeTab: 'overview' })
  const entOverviewFooterJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(entOverviewFooterJson.includes('dsh_wb_pageFooter') && entOverviewFooterJson.includes('set.about.copyrightText') && entOverviewFooterJson.includes('set.about.footerLicense'), 'Enterprise workbench renders copyright and license footer')
  mainProps.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'updates' })
  const entAboutJson = JSON.stringify(renderDeep(mainReg.component({ ...mainProps, useWorkbench: useEnterpriseWorkbench, t: (k) => k })))
  assert.ok(entAboutJson.includes('set.about.copyrightTitle') && entAboutJson.includes('set.about.copyrightText') && entAboutJson.includes('set.about.licenseLink'), 'Enterprise AboutProSection renders copyright row and license button')

  // Phase 2: Non-Electron browser runtime mounts workbench via ctx.remote.$mount + ctx.remote.workbench,
  // hides desktop-only settings and webManaged sign-out/personal switch, and renders cross-device sessions.
  {
    let webLoadedModule
    const webWindow = {
      __ModuleLoader__: { load: (entry) => { webLoadedModule = entry } },
      document: fakeDocument,
    }
    vm.runInNewContext(clientBundle, {
      window: webWindow,
      globalThis: webWindow,
      document: fakeDocument,
      URL,
      setTimeout,
      clearTimeout,
      AbortController,
    })
    const webExported = webLoadedModule.factory((id) => {
      if (id === 'react') {
        return {
          useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
          useEffect: () => {},
          useMemo: (factory) => factory(),
          useCallback: (fn) => fn,
          useRef: (v) => ({ current: v }),
        }
      }
      if (id === 'react-dom') return { createPortal: (node) => node }
      if (id === 'react/jsx-runtime') return { jsx: jsxStub, jsxs: jsxStub, Fragment: Symbol('Fragment') }
      return {}
    })
    const webRegs = []
    let mountedContribution = null
    const remoteWorkbench = {
      getStatus: async () => ({
        ok: true,
        value: {
          mode: 'enterprise',
          runtimeEnvironment: 'web_managed',
          targetUrl: 'https://dsmatrix.example/app/ws-1/',
          desktopVersion: '2.2.0',
          dshVersion: '0.3.0',
          canSwitch: false,
          enterprise: {
            mode: 'server',
            organization: '迪思矩阵科技有限公司',
            user: 'alice@dsmatrix.example',
            revision: 7,
            webManaged: true,
            personalAllowed: true,
            problems: [],
          },
        },
      }),
      getSkills: async () => ({ ok: true, value: { ok: true, skills: [] } }),
      setSkillSubscription: async () => ({ ok: true, value: { saved: true, skills: [] } }),
      getMcps: async () => ({ ok: true, value: { ok: true, mcps: [] } }),
      setMcpSubscription: async () => ({ ok: true, value: { saved: true, mcps: [] } }),
      getPlugins: async () => ({ ok: true, value: { ok: true, plugins: [] } }),
      getQuotas: async () => ({ ok: true, value: { ok: true, timeZone: 'Asia/Shanghai', quotas: [] } }),
      getAccount: async () => ({ ok: true, value: { ok: true, account: null } }),
      revokeDevice: async () => ({ ok: true, value: { ok: true } }),
      changePassword: async () => ({ ok: true, value: { ok: true } }),
      getPreferences: async () => ({ ok: true, value: { ok: true, preferences: {} } }),
      updatePreferences: async () => ({ ok: true, value: { ok: true, preferences: {} } }),
      listSessions: async () => ({
        ok: true,
        value: {
          ok: true,
          sessions: [{
            dshSessionId: 'sess-desktop-99',
            deviceId: 'dev-mac-1',
            deviceHostname: 'MacBook-Pro',
            deviceKind: 'desktop',
            title: '季度财务复盘',
            workspaceLabel: '/work/finance',
            updatedAt: new Date().toISOString(),
          }],
        },
      }),
      enterpriseAction: async () => ({ ok: true, value: { ok: false, error: 'web_managed_locked' } }),
      getSecurityState: async () => ({
        ok: true,
        value: {
          enterprise: true,
          locked: true,
          localGuardrails: {
            protectSensitiveRead: true,
            blockDangerousCommands: true,
            preventSecretLeakage: true,
            promptRemotePlaintextHttp: true,
          },
          effectivePolicy: { locked: true, profile: 'strict' },
          gatewayDlpSummary: null,
          recentEvents: [],
        },
      }),
    }
    const webCtx = {
      effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
      inject: (deps, cb) => {
        if (deps.includes('remote:knowledge')) return () => {}
        if (deps.includes('remote')) {
          return cb({
            ...webCtx,
            remote: {
              $mount: async (contrib) => {
                mountedContribution = contrib
                return () => {}
              },
              workbench: remoteWorkbench,
            },
          })
        }
        return cb(webCtx)
      },
      locale: {
        register: () => () => {},
        bind: () => (key) => key,
        getSnapshot: () => ({ active: 'zh', revision: 1 }),
        subscribe: () => () => {},
      },
      layout: {
        selectPanel: () => {},
        panelInfo: { getSnapshot: () => ({ activePanel: 'dsmatrix-workbench' }), subscribe: () => () => {} },
      },
      slots: {
        inject: (_key, cb) => cb(),
        register: (options, component) => {
          const entry = { options, component }
          webRegs.push(entry)
          return () => {}
        },
      },
    }
    webExported.apply(webCtx)
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(mountedContribution !== null && mountedContribution.package === '@dsmatrix/workbench-plugin', 'non-Electron web client must call ctx.remote.$mount with workbench contribution')
    const webMain = webRegs.find((r) => r.options.name === 'main')
    assert.ok(webMain !== undefined, 'non-Electron web client must mount workbench main panel')
    const webProps = webMain.options.inject()
    const useWebWorkbench = (selector) => selector(webProps.hooks.workbench.getSnapshot())
    const webOverviewJson = JSON.stringify(renderDeep(webMain.component({ ...webProps, useWorkbench: useWebWorkbench, t: (k) => k })))
    assert.ok(webOverviewJson.includes('wb.overview.sessionsCard') && webOverviewJson.includes('季度财务复盘'), 'OverviewTab must render cross-device session catalog card')
    webProps.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'general' })
    const webClientJson = JSON.stringify(renderDeep(webMain.component({ ...webProps, useWorkbench: useWebWorkbench, t: (k) => k })))
    assert.equal(webClientJson.includes('set.nav.runtime'), false, 'non-desktop web runtime must hide Agent Runtime settings section')
    assert.equal(webClientJson.includes('set.nav.updates'), false, 'non-desktop web runtime must hide Desktop Updates section')
    assert.equal(webClientJson.includes('wb.overview.usePersonal'), false, 'webManaged workspace must hide switch-to-personal button')
    assert.equal(webClientJson.includes('wb.overview.signOut'), false, 'webManaged workspace must hide sign-out danger card')
    assert.ok(webClientJson.includes('wb.account.webManagedNote'), 'webManaged workspace must display managed notice')

    // Verify web_cli hides sign-out danger card without showing webManagedNote, and SecurityGuardrails hides clearLocalAudit on Web.
    const webManagedStatus = webProps.hooks.workbench.getSnapshot().status
    webProps.hooks.workbench.patch({
      status: {
        ...webManagedStatus,
        runtimeEnvironment: 'web_cli',
        enterprise: { ...webManagedStatus.enterprise, webManaged: false },
      },
      activeTab: 'client',
      settingsSection: 'account',
    })
    const webCliAccountJson = JSON.stringify(renderDeep(webMain.component({ ...webProps, useWorkbench: useWebWorkbench, t: (k) => k })))
    assert.equal(webCliAccountJson.includes('wb.overview.signOut'), false, 'web_cli runtime must hide desktop sign-out danger card')
    assert.equal(webCliAccountJson.includes('wb.account.webManagedNote'), false, 'web_cli runtime must not display webManagedNote')

    webProps.hooks.workbench.patch({ activeTab: 'client', settingsSection: 'security' })
    const webSecurityJson = JSON.stringify(renderDeep(webMain.component({ ...webProps, useWorkbench: useWebWorkbench, t: (k) => k })))
    assert.equal(webSecurityJson.includes('sec.clearLocalAudit'), false, 'web runtime must hide unsupported clearLocalAudit button and desktop note')

    // Verify web runtime hides non-functional plugin install/batch-install buttons even when a policy plugin is unsatisfied.
    webProps.hooks.workbench.patch({
      activeTab: 'capabilities',
      capabilitiesSubTab: 'all',
      pluginsLoaded: true,
      plugins: [{
        name: '@acme/required-web',
        title: 'Acme Required',
        version: '1.0.0',
        spec: '@acme/required-web@1.0.0',
        distribution: 'exact',
        sourceType: 'npm',
        installed: false,
        active: false,
        satisfied: false,
        actionRequired: true,
        canUninstall: false,
      }],
    })
    const webCapAllJson = JSON.stringify(renderDeep(webMain.component({ ...webProps, useWorkbench: useWebWorkbench, t: (k) => k })))
    assert.equal(webCapAllJson.includes('wb.plugins.installAllBtn'), false, 'web CapabilitiesTab must hide unsupported batch install button')
    assert.equal(webCapAllJson.includes('wb.plugins.installBtn'), false, 'web CapabilitiesTab must hide unsupported plugin install button')
    webProps.hooks.workbench.patch({ activeTab: 'plugins' })
    const webPluginsJson = JSON.stringify(renderDeep(webMain.component({ ...webProps, useWorkbench: useWebWorkbench, t: (k) => k })))
    assert.equal(webPluginsJson.includes('wb.plugins.installAllBtn'), false, 'web PluginsTab must hide unsupported batch install button')
    assert.equal(webPluginsJson.includes('wb.plugins.installBtn'), false, 'web PluginsTab must hide unsupported plugin install button')
    console.log('✓ Phase 2 non-Electron Web workbench remote mount, webManaged/web_cli lockouts, read-only plugins/security, and cross-device session catalog verified')

    // Verify webManaged /app/ fetch 401 x-dsmatrix-auth-required redirect, URL filtering, dedup, exact fetch restore, and chained-wrapper disposal.
    const prevWebLocation = webWindow.location
    const prevWebFetch = webWindow.fetch
    try {
      const redirects = []
      let nextResponse = new Response('{}', { status: 200 })
      const rawFetch = async () => nextResponse
      webWindow.location = {
        href: 'http://127.0.0.1:8080/app/ws_demo/?tab=1',
        origin: 'http://127.0.0.1:8080',
        pathname: '/app/ws_demo/',
        search: '?tab=1',
        assign: (url) => { redirects.push(url) },
      }
      webWindow.fetch = rawFetch
      const effectDisposers = []
      const redirectCtx = {
        effect: (fn) => {
          const cleanup = fn()
          if (typeof cleanup === 'function') effectDisposers.push(cleanup)
          return () => {}
        },
        inject: () => {},
      }
      webExported.apply(redirectCtx)
      assert.notEqual(webWindow.fetch, rawFetch, 'web /app/ apply must wrap window.fetch')

      // 401 without x-dsmatrix-auth-required must NOT redirect.
      nextResponse = new Response('unauthorized', { status: 401 })
      await webWindow.fetch('api/session/create')
      assert.equal(redirects.length, 0, '401 without x-dsmatrix-auth-required must not redirect')

      // 401 with x-dsmatrix-auth-required on cross-origin, non-/app/, or invalid object input must NOT redirect.
      nextResponse = new Response('{}', { status: 401, headers: { 'x-dsmatrix-auth-required': '1' } })
      await webWindow.fetch('https://evil.example/app/ws_demo/api/session/create')
      await webWindow.fetch('/v1/status')
      await webWindow.fetch({})
      assert.equal(redirects.length, 0, 'cross-origin, non-/app/, and malformed object inputs must not redirect')

      // Same-origin /app/ 401 with x-dsmatrix-auth-required: 1 redirects once (deduplicated).
      await webWindow.fetch('api/session/create')
      await webWindow.fetch('api/session/create')
      assert.deepEqual(redirects, ['/v1/auth/web-login?returnTo=%2Fapp%2Fws_demo%2F%3Ftab%3D1'])

      // Disposal restores exact original rawFetch reference (not a bound clone).
      for (const dispose of effectDisposers.splice(0)) dispose()
      assert.equal(webWindow.fetch, rawFetch, 'disposal must restore exact original window.fetch reference')

      // Edge cases: URL object, Request object, empty-string relative URL, rawFetch rejection recovery, and non-/app/ pathname no-op.
      redirects.length = 0
      let failOnce = true
      const flakyRawFetch = async () => {
        if (failOnce) {
          failOnce = false
          throw new Error('transient_network_error')
        }
        return new Response('{}', { status: 401, headers: { 'x-dsmatrix-auth-required': '1' } })
      }
      webWindow.fetch = flakyRawFetch
      webExported.apply(redirectCtx)
      await assert.rejects(() => webWindow.fetch(new URL('http://127.0.0.1:8080/app/ws_demo/api/ping')), /transient_network_error/)
      assert.equal(redirects.length, 0, 'failed rawFetch must not redirect or lock redirecting flag')
      await webWindow.fetch(new URL('http://127.0.0.1:8080/app/ws_demo/api/ping'))
      assert.equal(redirects.length, 1, 'URL instance same-origin /app/ 401 must redirect after prior rejection')
      for (const dispose of effectDisposers.splice(0)) dispose()

      redirects.length = 0
      webWindow.fetch = rawFetch
      webExported.apply(redirectCtx)
      await webWindow.fetch(new Request('http://127.0.0.1:8080/app/ws_demo/api/req'))
      assert.equal(redirects.length, 1, 'Request instance same-origin /app/ 401 must redirect')
      for (const dispose of effectDisposers.splice(0)) dispose()

      redirects.length = 0
      webWindow.fetch = rawFetch
      webExported.apply(redirectCtx)
      await webWindow.fetch('')
      assert.equal(redirects.length, 1, 'empty-string fetch resolving to /app/ must redirect on 401')
      for (const dispose of effectDisposers.splice(0)) dispose()

      // Non-/app/ pathname must not wrap window.fetch at all.
      webWindow.location = { href: 'http://127.0.0.1:8080/console/', origin: 'http://127.0.0.1:8080', pathname: '/console/', search: '', assign: (url) => { redirects.push(url) } }
      webWindow.fetch = rawFetch
      webExported.apply(redirectCtx)
      assert.equal(webWindow.fetch, rawFetch, 'non-/app/ pathname must not wrap window.fetch')
      webWindow.location = { href: 'http://127.0.0.1:8080/app/ws_demo/?tab=1', origin: 'http://127.0.0.1:8080', pathname: '/app/ws_demo/', search: '?tab=1', assign: (url) => { redirects.push(url) } }

      // Chained wrapper installed after plugin: disposal must deactivate inner interceptor so later 401s do not redirect.
      redirects.length = 0
      webExported.apply(redirectCtx)
      const innerWrapped = webWindow.fetch
      const outerWrapper = async (input, init) => innerWrapped(input, init)
      webWindow.fetch = outerWrapper
      for (const dispose of effectDisposers.splice(0)) dispose()
      assert.equal(webWindow.fetch, outerWrapper, 'disposal must not clobber a newer outer fetch wrapper')
      nextResponse = new Response('{}', { status: 401, headers: { 'x-dsmatrix-auth-required': '1' } })
      await webWindow.fetch('api/session/create')
      assert.equal(redirects.length, 0, 'disposed fetch interceptor must not redirect when invoked through an outer wrapper')
      console.log('✓ webManaged /app/ fetch 401 auth-redirect interceptor, URL guard, and safe disposal verified')

      // Verify webManaged /app/ 503 workspace-transition reload, connection drop status probe, cooldown guard, and post-reload session restoration.
      const prevSessionStorage = webWindow.sessionStorage
      try {
        const storageMap = new Map()
        webWindow.sessionStorage = {
          getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
          setItem: (k, v) => { storageMap.set(k, String(v)) },
          removeItem: (k) => { storageMap.delete(k) },
        }
        let reloadCount = 0
        redirects.length = 0
        webWindow.location = {
          href: 'http://127.0.0.1:8080/app/ws_demo/?tab=1',
          origin: 'http://127.0.0.1:8080',
          pathname: '/app/ws_demo/',
          search: '?tab=1',
          assign: (url) => { redirects.push(url) },
          reload: () => { reloadCount += 1 },
        }

        let currentConnState = 'connected'
        const connListeners = new Set()
        let sessionsById = {
          sess_active_1: { id: 'sess_active_1', retainedBy: { mainView: 1 } },
        }
        const sessionsListeners = new Set()
        const openedSessions = []
        const makeManagedCtx = () => {
          const cleanups = []
          const ctx = {
            effect: (fn) => {
              const c = fn()
              if (typeof c === 'function') cleanups.push(c)
              return () => {}
            },
            inject: (deps, fn) => {
              if (deps.includes('remote')) return () => {}
              const child = {
                effect: ctx.effect,
                connection: {
                  state: {
                    getSnapshot: () => currentConnState,
                    subscribe: (cb) => {
                      connListeners.add(cb)
                      return () => { connListeners.delete(cb) }
                    },
                  },
                },
                sessions: {
                  list: {
                    getSnapshot: () => ({ byId: sessionsById }),
                    subscribe: (cb) => {
                      sessionsListeners.add(cb)
                      return () => { sessionsListeners.delete(cb) }
                    },
                  },
                },
                uiWorkspace: {
                  openSession: (sid) => { openedSessions.push(sid) },
                },
              }
              const c = fn(child)
              if (typeof c === 'function') cleanups.push(c)
              return () => {}
            },
          }
          return { ctx, disposeAll: () => { for (const c of cleanups.splice(0)) c() } }
        }

        let statusProbePayload = { status: 'running', pendingWorkspaceKind: null, ready: true }
        let statusProbeHttpStatus = 200
        let appFetchResponse = new Response('{}', { status: 200 })
        const probeUrls = []
        const routedRawFetch = async (input) => {
          const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
          if (urlStr === '/v1/web/workspaces/ws_demo/status') {
            probeUrls.push(urlStr)
            return new Response(JSON.stringify(statusProbePayload), {
              status: statusProbeHttpStatus,
              headers: { 'content-type': 'application/json' },
            })
          }
          return appFetchResponse
        }
        webWindow.fetch = routedRawFetch

        let harness = makeManagedCtx()
        webExported.apply(harness.ctx)

        // 503 without x-dsmatrix-workspace-status must NOT reload.
        appFetchResponse = new Response('unavailable', { status: 503 })
        await webWindow.fetch('api/session/list')
        assert.equal(reloadCount, 0, 'plain 503 without x-dsmatrix-workspace-status must not reload')

        // Cross-origin or non-/app/ 503 with x-dsmatrix-workspace-status must NOT reload.
        appFetchResponse = new Response('{}', { status: 503, headers: { 'x-dsmatrix-workspace-status': 'escalating' } })
        await webWindow.fetch('https://evil.example/app/ws_demo/api/session/list')
        await webWindow.fetch('/v1/status')
        assert.equal(reloadCount, 0, 'cross-origin or non-/app/ 503 must not reload')

        // Same-origin /app/ 503 with x-dsmatrix-workspace-status: escalating reloads once and persists active session.
        await webWindow.fetch('api/session/list')
        await webWindow.fetch('api/session/list')
        assert.equal(reloadCount, 1, 'same-origin /app/ 503 escalating must reload once (deduplicated)')
        const storedRestore = JSON.parse(storageMap.get('dsmatrix:restore-session:ws_demo') ?? 'null')
        assert.equal(storedRestore?.sessionId, 'sess_active_1', 'transition must persist active mainView sessionId for post-reload restore')
        harness.disposeAll()

        // Cooldown guard in sessionStorage suppresses an immediate repeated reload within 2s.
        reloadCount = 0
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        appFetchResponse = new Response('{}', { status: 503, headers: { 'x-dsmatrix-workspace-status': 'starting' } })
        await webWindow.fetch('api/session/list')
        assert.equal(reloadCount, 0, 'cooldown guard must prevent immediate reload loop')
        harness.disposeAll()

        // Clearing cooldown allows starting 503 to reload once; also verify post-reload session restore opens saved session once listed.
        storageMap.delete('dsmatrix:ws-transition-ts:ws_demo')
        storageMap.set('dsmatrix:restore-session:ws_demo', JSON.stringify({ sessionId: 'sess_active_1', ts: Date.now() }))
        sessionsById = {}
        openedSessions.length = 0
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        assert.equal(storageMap.has('dsmatrix:restore-session:ws_demo'), false, 'restore-session key must be consumed on startup')
        sessionsById = { sess_active_1: { id: 'sess_active_1', retainedBy: { mainView: 0 } } }
        for (const cb of [...sessionsListeners]) cb()
        assert.deepEqual(openedSessions, ['sess_active_1'], 'post-reload startup must restore saved session via uiWorkspace.openSession')
        await webWindow.fetch('api/session/list')
        assert.equal(reloadCount, 1, 'same-origin /app/ 503 starting must reload once after cooldown clears')
        harness.disposeAll()

        // Connection state drop: ready=true does NOT reload; pendingWorkspaceKind=virtual_desktop reloads once; 401 redirects to web-login.
        storageMap.delete('dsmatrix:ws-transition-ts:ws_demo')
        storageMap.delete('dsmatrix:restore-session:ws_demo')
        reloadCount = 0
        redirects.length = 0
        probeUrls.length = 0
        currentConnState = 'connected'
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)

        statusProbeHttpStatus = 200
        statusProbePayload = { status: 'running', pendingWorkspaceKind: null, ready: true }
        currentConnState = 'connecting'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.equal(probeUrls.length, 1, 'connection drop must probe /v1/web/workspaces/:id/status')
        assert.equal(reloadCount, 0, 'connection drop while workspace is ready=true must not reload')

        currentConnState = 'connected'
        for (const cb of [...connListeners]) cb()
        statusProbePayload = { status: 'starting', pendingWorkspaceKind: 'virtual_desktop', ready: false }
        currentConnState = 'disconnected'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.equal(reloadCount, 1, 'connection drop during virtual_desktop escalation must reload into workspaceWakePage')
        harness.disposeAll()

        storageMap.delete('dsmatrix:ws-transition-ts:ws_demo')
        reloadCount = 0
        redirects.length = 0
        currentConnState = 'connected'
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        statusProbeHttpStatus = 401
        statusProbePayload = { error: 'unauthorized' }
        currentConnState = 'connecting'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.deepEqual(redirects, ['/v1/auth/web-login?returnTo=%2Fapp%2Fws_demo%2F%3Ftab%3D1'], '401 from status probe must redirect to web-login')
        harness.disposeAll()
        console.log('✓ webManaged /app/ 503 workspace-transition reload, connection drop probe, cooldown guard, and session restore verified')
      } finally {
        webWindow.sessionStorage = prevSessionStorage
      }
    } finally {
      webWindow.location = prevWebLocation
      webWindow.fetch = prevWebFetch
    }
  }

  // Phase 2: Validate workbench Typert descriptors & RPC invocation against real compiled upstream TypertRegistry + TypertGatewayService + GatewayClient + local HTTP control bridge (zero mocks).
  {
    const { createServer } = await import('node:http')
    const { Context: CordisContext } = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'vendor', 'cordis', 'lib', 'index.js')).href)
    const { TypertRegistry } = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'typert', 'registry', 'lib', 'index.js')).href)
    const TypertGatewayMod = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'api', 'gateway', 'lib', 'index.js')).href)
    const TypertGatewayService = TypertGatewayMod.default ?? TypertGatewayMod.TypertGatewayService
    const TypertRegistryClient = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'typert', 'registry', 'lib', 'client.node.js')).href)
    const GatewayClient = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'api', 'gateway', 'lib', 'client.node.js')).href)
    const { createWorkbenchRemoteContribution } = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'shared', 'remote-contract.ts')).href)
    const { createWorkbenchRemoteService } = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'host', 'workbench-rpc.ts')).href)

    const bridgeToken = 'wb-rpc-real-bridge-token-0123456789'
    const bridgeHits = []
    const bridgeServer = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'unauthorized' }))
        return
      }
      bridgeHits.push(`${req.method} ${req.url}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/status') {
        res.end(JSON.stringify({ mode: 'enterprise', runtimeEnvironment: 'web_managed', enterprise: { mode: 'server', webManaged: true, organization: '迪思矩阵科技有限公司' } }))
        return
      }
      if (req.url === '/skills/submissions' && req.method === 'GET') {
        res.end(JSON.stringify({ submissions: [{ id: 'sub-1', skillId: 'demo-skill', title: 'Demo Skill', status: 'pending', createdAt: new Date().toISOString() }] }))
        return
      }
      if (req.url === '/skills/submissions' && req.method === 'POST') {
        res.end(JSON.stringify({ submissions: [{ id: 'sub-1', skillId: 'demo-skill', title: 'Demo Skill', status: 'pending', createdAt: new Date().toISOString() }, { id: 'sub-2', skillId: 'new-skill', title: 'New Skill', status: 'pending', createdAt: new Date().toISOString() }] }))
        return
      }
      if (req.url === '/skills/submissions/sub-2' && req.method === 'DELETE') {
        res.end(JSON.stringify({ submissions: [{ id: 'sub-1', skillId: 'demo-skill', title: 'Demo Skill', status: 'pending', createdAt: new Date().toISOString() }] }))
        return
      }
      if (req.url === '/sessions/index') {
        res.end(JSON.stringify({ sessions: [{ dshSessionId: 'sess-real-1', title: 'Typert 联调会话' }] }))
        return
      }
      if (req.url === '/preferences') {
        res.end(JSON.stringify({ manualPlugins: ['@acme/a'], defaultModel: null, uiPrefs: {} }))
        return
      }
      if (req.url === '/computer-nodes') {
        res.end(JSON.stringify({ nodes: [{ deviceId: 'dev-vd-1', hostname: 'vd-host', platform: 'linux', arch: 'x64', deviceKind: 'web_managed', workspaceId: 'ws-1', workspaceKind: 'virtual_desktop', vncAvailable: true, remoteDispatchEnabled: true, online: true, lastSeenAt: new Date().toISOString() }] }))
        return
      }
      if (req.url?.startsWith('/approvals')) {
        res.end(JSON.stringify({ approvals: [{ id: 'apr-1', runId: 'run-1', userId: 'u-1', approverUserId: 'u-1', deviceId: 'dev-vd-1', runnerId: null, kind: 'desktop_takeover', toolName: 'request_human_takeover', reason: 'CAPTCHA verification', payload: {}, screenshotSha256: null, status: 'pending', decision: null, decidedBy: null, createdAt: Date.now(), expiresAt: Date.now() + 60_000, decidedAt: null, vncAvailable: true }] }))
        return
      }
      if (req.url === '/workspace') {
        res.end(JSON.stringify({
          workspaceId: 'ws-1',
          workspaceKind: 'web',
          pendingWorkspaceKind: null,
          status: 'running',
          provisioned: true,
          cloudExecutionEnabled: true,
          allowedKinds: ['web', 'virtual_desktop'],
          autoEscalate: true,
          browserPoolEnabled: true,
          lockedByAdmin: false,
          virtualDesktopAvailable: true,
          quota: { webActive: 1, virtualDesktopActive: 0, virtualDesktopMaxActive: 5, totalActive: 1, totalMaxActive: 20 },
        }))
        return
      }
      if (req.url === '/schedules') {
        res.end(JSON.stringify({
          schedules: [{ id: 'sch-personal-1', name: 'Personal Daily', scheduleKind: 'daily', scheduleExpr: '09:00', timeZone: 'UTC', enabled: true }],
          ownedServiceJobs: [{ id: 'sch-svc-1', name: 'Finance Nightly', serviceAccountId: 'svc-fin', serviceAccountName: '财务报表', scheduleKind: 'cron', scheduleExpr: '0 9 * * *', timeZone: 'Asia/Shanghai', enabled: true, nextRunAt: null, lastRunStatus: 'succeeded' }],
        }))
        return
      }
      if (req.url?.startsWith('/runs')) {
        res.end(JSON.stringify({
          runs: [],
          ownedServiceRuns: [{
            id: 'run-svc-1',
            prompt: 'generate report',
            status: 'queued',
            serviceAccountId: 'svc-fin',
            serviceAccountName: '财务报表',
            jobName: 'Finance Nightly',
            queueDiagnostic: { code: 'no_matching_label_runner', matchedOnlineRunners: 0, totalOnlineRunners: 1, totalRegisteredRunners: 1, missingLabels: ['gpu'] },
          }],
        }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise((ok) => bridgeServer.listen(0, '127.0.0.1', ok))
    const bridgeUrl = `http://127.0.0.1:${String(bridgeServer.address().port)}`

    const prevSock = process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
    const prevTok = process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
    process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = bridgeUrl
    process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = bridgeToken
    try {
      const rpcConfig = { enterprise: true, webManaged: true, clientHome: tempDir }
      const hostService = createWorkbenchRemoteService(rpcConfig)
      assert.equal(hostService.typertRemote?.serviceKey, 'dsmatrixWorkbench')
      assert.equal(hostService.typertRemote?.namespace, 'workbench')

      let intercepted
      const hostCtx = new CordisContext()
      hostCtx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
      hostCtx.provide('connection', {
        rpc: {
          intercept: (_base, claims, handler) => {
            intercepted = { claims, handler }
            return () => {}
          },
        },
      })
      // Mount the built host bundle BEFORE TypertRegistry to verify deferred ctx.inject(['typert']) registration.
      let wbHostFiber = hostCtx.plugin(hostModule, rpcConfig)
      hostCtx.plugin(TypertRegistry)
      hostCtx.plugin(TypertGatewayService)
      await new Promise((r) => setTimeout(r, 60))

      const contrib = createWorkbenchRemoteContribution()
      for (const phase3Method of ['listComputerNodes', 'listRuns', 'getRunDetail', 'createRun', 'cancelRun', 'listApprovals', 'decideApproval', 'getApprovalScreenshot', 'requestVncTicket', 'requestArtifactDownloadTicket']) {
        assert.ok(contrib.descriptors.some((d) => d.method === phase3Method), `remote-contract must declare ${phase3Method}`)
      }
      const hostTypert = hostCtx.get('typert')
      assert.ok(hostTypert?.getPackage('@dsmatrix/workbench-plugin', 'host') !== undefined, 'host TypertRegistry must register @dsmatrix/workbench-plugin#host')
      assert.ok(hostCtx.get('dsmatrixWorkbench') !== undefined, 'host Cordis context must provide dsmatrixWorkbench service')
      assert.equal(hostTypert.local.list().length, contrib.descriptors.length, 'all workbench descriptors must be registered in host TypertRegistry.local')
      assert.ok(intercepted !== undefined, 'host TypertGatewayService must intercept connection.rpc')
      for (const desc of contrib.descriptors) {
        const endpoint = `${desc.namespace}/${desc.method}`
        assert.ok(hostTypert.local.get(endpoint) !== undefined, `host TypertRegistry.local missing ${endpoint}`)
        assert.equal(intercepted.claims(endpoint), true, `host TypertGatewayService must claim ${endpoint}`)
      }

      const ownerPeer = { principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal }
      const clientCtx = new CordisContext()
      clientCtx.plugin(TypertRegistryClient)
      clientCtx.provide('connection', {
        interactions: 'answer',
        isLoopback: true,
        generation: { getSnapshot: () => ({ host: { home: tempDir } }), subscribe: () => () => {} },
        registerGenerationSource: () => () => {},
        start: () => ({ stop() {} }),
        openWebSocket: () => { throw new Error('unused') },
        rpc: {
          call: async (_base, endpoint, payload, signal) => {
            assert.equal(intercepted.claims(endpoint), true, `host gateway must claim ${endpoint}`)
            return intercepted.handler(endpoint, payload, signal, ownerPeer)
          },
          open: () => { throw new Error('unused') },
        },
      })
      clientCtx.plugin(GatewayClient)
      await new Promise((r) => setTimeout(r, 60))

      const remote = clientCtx.get('remote')
      assert.ok(remote !== undefined && typeof remote.$mount === 'function', 'real GatewayClient must provide remote.$mount')
      const unmount = await remote.$mount(contrib)
      try {
        const statusRes = await remote.workbench.getStatus()
        assert.equal(statusRes.ok, true)
        assert.equal(statusRes.value.runtimeEnvironment, 'web_managed')
        const sessionsRes = await remote.workbench.listSessions()
        assert.equal(sessionsRes.ok, true)
        assert.equal(sessionsRes.value.sessions[0]?.title, 'Typert 联调会话')
        const prefsRes = await remote.workbench.getPreferences()
        assert.equal(prefsRes.ok, true)
        assert.deepEqual(prefsRes.value.preferences?.manualPlugins, ['@acme/a'])
        const lockedRes = await remote.workbench.enterpriseAction('sign-out')
        assert.equal(lockedRes.ok, true)
        assert.equal(lockedRes.value.error, 'web_managed_locked')
        const nodesRes = await remote.workbench.listComputerNodes()
        assert.equal(nodesRes.ok, true)
        assert.equal(nodesRes.value.nodes[0]?.workspaceKind, 'virtual_desktop')
        const approvalsRes = await remote.workbench.listApprovals('pending')
        assert.equal(approvalsRes.ok, true)
        assert.equal(approvalsRes.value.approvals[0]?.kind, 'desktop_takeover')
        const wsRes = await remote.workbench.getWorkspace()
        assert.equal(wsRes.ok, true)
        assert.equal(wsRes.value.ok, true)
        assert.equal(wsRes.value.workspace?.workspaceKind, 'web')
        assert.equal(wsRes.value.workspace?.cloudExecutionEnabled, true)
        assert.deepEqual(bridgeHits, ['GET /status', 'GET /sessions/index', 'GET /preferences', 'GET /computer-nodes', 'GET /approvals?status=pending', 'GET /workspace'])
        const schedulesRes = await remote.workbench.listSchedules(undefined)
        assert.equal(schedulesRes.ok, true)
        assert.equal(schedulesRes.value.schedules?.length, 1)
        assert.equal(schedulesRes.value.ownedServiceJobs?.[0]?.id, 'sch-svc-1', 'Typert listSchedules must propagate ownedServiceJobs')
        const runsRes = await remote.workbench.listRuns(undefined)
        assert.equal(runsRes.ok, true)
        assert.deepEqual(runsRes.value.runs, [])
        assert.equal(runsRes.value.ownedServiceRuns?.[0]?.id, 'run-svc-1', 'Typert listRuns must propagate ownedServiceRuns')
        assert.equal(runsRes.value.ownedServiceRuns?.[0]?.queueDiagnostic?.code, 'no_matching_label_runner', 'Typert listRuns must preserve queueDiagnostic')
        assert.deepEqual(runsRes.value.ownedServiceRuns?.[0]?.queueDiagnostic?.missingLabels, ['gpu'])
        const securityRes = await remote.workbench.getSecurityState()
        assert.equal(securityRes.ok, true)
        assert.equal(securityRes.value.enterprise, true)
        const listSubRes = await remote.workbench.listSkillSubmissions()
        assert.equal(listSubRes.ok, true)
        assert.equal(listSubRes.value.submissions[0]?.id, 'sub-1')
        const submitSubRes = await remote.workbench.submitSkill({ skillId: 'new-skill', title: 'New Skill', files: { 'SKILL.md': '# New Skill' } })
        assert.equal(submitSubRes.ok, true)
        assert.equal(submitSubRes.value.submissions.length, 2)
        const withdrawSubRes = await remote.workbench.withdrawSkillSubmission('sub-2')
        assert.equal(withdrawSubRes.ok, true)
        assert.equal(withdrawSubRes.value.submissions.length, 1)

        // Verify clean host disposal withdraws descriptors & service, and remount re-registers cleanly.
        await wbHostFiber.dispose()
        wbHostFiber = undefined
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(hostTypert.local.list().length, 0, 'host disposal must withdraw workbench endpoints')
        assert.equal(hostTypert.getPackage('@dsmatrix/workbench-plugin', 'host'), undefined, 'host disposal must withdraw @dsmatrix/workbench-plugin#host package record')
        assert.equal(hostCtx.get('dsmatrixWorkbench'), undefined, 'host disposal must withdraw dsmatrixWorkbench service')

        wbHostFiber = hostCtx.plugin(hostModule, rpcConfig)
        await new Promise((r) => setTimeout(r, 60))
        assert.equal(hostTypert.local.list().length, contrib.descriptors.length, 'host remount must re-register all workbench endpoints')
        const statusAfterRemount = await remote.workbench.getStatus()
        assert.equal(statusAfterRemount.ok, true)
        assert.equal(statusAfterRemount.value.runtimeEnvironment, 'web_managed')
      } finally {
        await unmount()
        await wbHostFiber?.dispose()
      }
      await clientCtx.stop?.()
      await hostCtx.stop?.()

      // Verify Phase 3 ExecutionApprovalsTab + LocalExecutionModeSection use segmented 3-mode local execution selector, mirror it in DesktopSettingsTab, delegate VNC/artifact actions to bridge.connection, keep schedules section, and maintain zh/en parity.
      const execTabSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ExecutionApprovalsTab.tsx'), 'utf8')
      const localModeSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'LocalExecutionModeSection.tsx'), 'utf8')
      const desktopSettingsSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'DesktopSettingsTab.tsx'), 'utf8')
      const kbMoveSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeMoveModal.tsx'), 'utf8')
      const kbTabSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx'), 'utf8')
      const bridgeSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'bridge.ts'), 'utf8')
      assert.equal(execTabSrc.includes('dsh_wb_switch'), false, 'ExecutionApprovalsTab must not reference nonexistent dsh_wb_switch class')
      assert.equal(execTabSrc.includes('__on_demand_cloud_workspace__'), false, 'ExecutionApprovalsTab must not use legacy __on_demand_cloud_workspace__ sentinel')
      assert.ok(execTabSrc.includes('cloud-workspace:on-demand'), 'ExecutionApprovalsTab must use canonical cloud-workspace:on-demand sentinel')
      assert.ok(execTabSrc.includes('wb.exec.nodeOnDemandTitle'), 'ExecutionApprovalsTab must localize on-demand cloud workspace node title')
      assert.ok(execTabSrc.includes('LocalExecutionModeSection'), 'ExecutionApprovalsTab must embed LocalExecutionModeSection')
      assert.ok(localModeSrc.includes('dsh_wb_seg') && localModeSrc.includes('emergencyStopShortcut'), 'LocalExecutionModeSection must provide 3-mode segmented selector and shortcut editing')
      assert.ok(desktopSettingsSrc.includes('LocalExecutionModeSection'), 'DesktopSettingsTab must mirror LocalExecutionModeSection under general settings')
      assert.equal(kbMoveSrc.includes('wb.kb.rootFolder'), false, 'KnowledgeMoveModal must not reference missing wb.kb.rootFolder key')
      assert.equal(kbTabSrc.includes('wb.kb.rootFolder'), false, 'KnowledgeTab must not reference missing wb.kb.rootFolder key')
      assert.ok(execTabSrc.includes('openEnterpriseTakeoverVnc'), 'ExecutionApprovalsTab must delegate takeover VNC open to bridge.connection')
      assert.ok(execTabSrc.includes('downloadEnterpriseRunArtifact'), 'ExecutionApprovalsTab must delegate artifact download to bridge.connection')
      const confirmModalSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ConfirmModal.tsx'), 'utf8')
      assert.ok(confirmModalSrc.includes('data-modal-autofocus'), 'ConfirmModal must set data-modal-autofocus on initial focus target')
      assert.ok(confirmModalSrc.includes('dsh_wb_modalTitleIcon'), 'ConfirmModal must render warning icon for danger/warning tones')
      assert.ok(bridgeSrc.includes('/v1/computer-nodes/'), 'bridge.ts must allow /v1/computer-nodes/ VNC URLs')
      assert.ok(bridgeSrc.includes('/v1/artifacts/'), 'bridge.ts must allow /v1/artifacts/ download URLs')
      assert.ok(execTabSrc.includes('enterpriseSchedules'), 'ExecutionApprovalsTab must render personal schedules section')
      assert.ok(clientBundle.includes('dsh_wb_toggle') && clientBundle.includes('wb.exec.schedulesTitle'), 'built client bundle must include toggle class and schedules section')
      const zhExecKeys = Object.keys(localeDictionaries.zh).filter((k) => k === 'wb.tab.execution' || k.startsWith('wb.exec.')).sort()
      const enExecKeys = Object.keys(localeDictionaries.en).filter((k) => k === 'wb.tab.execution' || k.startsWith('wb.exec.')).sort()
      assert.ok(zhExecKeys.length >= 40, 'wb.exec.* translations must be populated')
      assert.deepEqual(zhExecKeys, enExecKeys, 'wb.exec.* zh and en dictionary keys must match 100%')

      // Verify createRemoteWorkbenchBridge origin allowlist in web_cli mode (different local UI origin vs enterprise targetUrl origin).
      const bridgeOut = join(tempDir, 'remote-bridge.mjs')
      await build({
        entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'bridge.ts')],
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        outfile: bridgeOut,
      })
      const { createRemoteWorkbenchBridge, createWorkbenchController } = await import(pathToFileURL(bridgeOut).href)
      const prevWindow = globalThis.window
      const openedUrls = []
      globalThis.window = {
        location: { origin: 'http://127.0.0.1:4100' },
        open: (url, target, features) => { openedUrls.push({ url, target, features }); return null },
      }
      try {
        let vncResp = { ok: true, value: { ok: true, url: '/v1/computer-nodes/dev-1/vnc?ticket=abc' } }
        let artResp = { ok: true, value: { ok: true, url: '/v1/artifacts/art-1?ticket=xyz' } }
        const remoteBridge = createRemoteWorkbenchBridge({
          getStatus: async () => ({ ok: true, value: { mode: 'enterprise', targetUrl: 'https://enterprise.example.com/dsh', enterprise: { webManaged: false } } }),
          enterpriseAction: async () => ({ ok: true, value: { ok: true } }),
          getSkills: async () => ({ ok: true, value: { ok: true, skills: [] } }),
          setSkillSubscription: async () => ({ ok: true, value: { ok: true } }),
          getMcps: async () => ({ ok: true, value: { ok: true, mcps: [] } }),
          setMcpSubscription: async () => ({ ok: true, value: { ok: true } }),
          getPlugins: async () => ({ ok: true, value: { ok: true, plugins: [] } }),
          getQuotas: async () => ({ ok: true, value: { ok: true, quotas: [] } }),
          getAccount: async () => ({ ok: true, value: { ok: true, account: null } }),
          listSessions: async () => ({ ok: true, value: { ok: true, sessions: [] } }),
          getPreferences: async () => ({ ok: true, value: { ok: true, preferences: null } }),
          revokeDevice: async () => ({ ok: true, value: { ok: true } }),
          changePassword: async () => ({ ok: true, value: { ok: true } }),
          getSecurityState: async () => ({ ok: true, value: {} }),
          requestVncTicket: async () => vncResp,
          requestArtifactDownloadTicket: async () => artResp,
        })
        const st = await remoteBridge.connection.getStatus()
        assert.equal(st.runtimeEnvironment, 'web_cli')
        assert.deepEqual(await remoteBridge.connection.openEnterpriseTakeoverVnc('apr-1'), { ok: true })
        assert.deepEqual(await remoteBridge.connection.downloadEnterpriseRunArtifact('art-1'), { ok: true })
        assert.deepEqual(openedUrls.map((item) => item.url), [
          'https://enterprise.example.com/v1/computer-nodes/dev-1/vnc?ticket=abc',
          'https://enterprise.example.com/v1/artifacts/art-1?ticket=xyz',
        ])
        vncResp = { ok: true, value: { ok: true, url: 'https://evil.example.org/v1/computer-nodes/dev-1/vnc?ticket=abc' } }
        artResp = { ok: true, value: { ok: true, url: 'https://evil.example.org/v1/artifacts/art-1?ticket=xyz' } }
        assert.deepEqual(await remoteBridge.connection.openEnterpriseTakeoverVnc('apr-1'), { ok: false, error: 'invalid_vnc_url' })
        assert.deepEqual(await remoteBridge.connection.downloadEnterpriseRunArtifact('art-1'), { ok: false, error: 'invalid_artifact_url' })
        assert.equal(openedUrls.length, 2, 'untrusted origins must not call window.open')

        // Verify controller loads workspaceSummary only in web_managed mode and clears it outside web_managed.
        let wsSummaryCalls = 0
        const webManagedBridge = createRemoteWorkbenchBridge({
          getStatus: async () => ({
            ok: true,
            value: {
              mode: 'enterprise',
              targetUrl: 'https://enterprise.example.com/dsh',
              runtimeEnvironment: 'web_managed',
              enterprise: { mode: 'server', user: 'ada@acme.example', webManaged: true, problems: [] },
            },
          }),
          enterpriseAction: async () => ({ ok: true, value: { ok: true } }),
          getSkills: async () => ({ ok: true, value: { ok: true, skills: [] } }),
          setSkillSubscription: async () => ({ ok: true, value: { ok: true } }),
          getMcps: async () => ({ ok: true, value: { ok: true, mcps: [] } }),
          setMcpSubscription: async () => ({ ok: true, value: { ok: true } }),
          getPlugins: async () => ({ ok: true, value: { ok: true, plugins: [] } }),
          getQuotas: async () => ({ ok: true, value: { ok: true, quotas: [] } }),
          getAccount: async () => ({ ok: true, value: { ok: true, account: null } }),
          listSessions: async () => ({ ok: true, value: { ok: true, sessions: [] } }),
          getPreferences: async () => ({ ok: true, value: { ok: true, preferences: null } }),
          revokeDevice: async () => ({ ok: true, value: { ok: true } }),
          changePassword: async () => ({ ok: true, value: { ok: true } }),
          getSecurityState: async () => ({ ok: true, value: {} }),
          getWorkspace: async () => {
            wsSummaryCalls += 1
            return {
              ok: true,
              value: {
                ok: true,
                workspace: {
                  workspaceKind: 'virtual_desktop',
                  pendingWorkspaceKind: null,
                  workspaceKindLocked: true,
                  status: 'running',
                  browserPoolEnabled: true,
                  cloudExecutionEnabled: true,
                  virtualDesktopIdleDemoteMinutes: 15,
                },
              },
            }
          },
        })
        const wsCtrl = createWorkbenchController(webManagedBridge)
        await wsCtrl.init()
        assert.equal(wsSummaryCalls, 1, 'web_managed controller init must fetch enterpriseWorkspace once')
        assert.equal(wsCtrl.store.getSnapshot().workspaceSummary?.workspaceKind, 'virtual_desktop')
        assert.equal(wsCtrl.store.getSnapshot().workspaceSummary?.workspaceKindLocked, true)
        wsCtrl.dispose()
      } finally {
        if (prevWindow === undefined) delete globalThis.window
        else globalThis.window = prevWindow
      }

      // Verify CloudHandoffButton gating helpers and zh/en dictionary parity for handoff & workspace tier keys.
      const handoffOut = join(tempDir, 'cloud-handoff.mjs')
      await build({
        entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'CloudHandoffButton.tsx')],
        bundle: true,
        format: 'esm',
        platform: 'node',
        jsx: 'automatic',
        external: ['react', 'react/jsx-runtime', 'react-dom'],
        plugins: [{
          name: 'stub-react-handoff',
          setup(pluginBuild) {
            pluginBuild.onResolve({ filter: /^react(\/jsx-runtime|-dom)?$/ }, args => ({ path: args.path, namespace: 'stub-react-handoff' }))
            pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-handoff' }, args => ({
              contents: args.path === 'react/jsx-runtime'
                ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
                : args.path === 'react-dom'
                  ? 'export const createPortal = (node, container) => ({ __portal: true, node, container });'
                  : 'export const useCallback = (fn) => fn; export const useEffect = () => {}; export const useRef = (v) => ({ current: v }); export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
              loader: 'js',
            }))
          },
        }],
        outfile: handoffOut,
        logLevel: 'silent',
      })
      const handoffMod = await import(pathToFileURL(handoffOut).href)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'plain', draft: 'Analyze report' }, false), true)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'plain', draft: '   ' }, false), false)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'claimed', draft: '/help' }, false), false)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'sending', draft: 'Analyze report' }, false), false)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'plain', draft: 'Analyze report' }, true), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Pure cloud query', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '帮我整理本周业务汇总', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '请 @张明 复核本周方案', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Ask @alice about Q3 roadmap', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Email alice@example.com or bob.smith+1@corp.co.uk', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Upgrade @deepseek-ai/dsh and @types/node', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '请 @alice.wang 和 @john.doe 确认', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '分析 @report.pdf 中的关键指标', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Read @src/index.ts', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '请检查@src/app.ts中的权限校验', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '检查（@Makefile）和 `@Dockerfile` 配置', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '排查 @.env 配置差异', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '读取 @文档/季度报告.docx 并总结', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Read @"C:\\My Docs\\report.pdf"', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Analyze', occurrences: [{ kind: 'file' }], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Analyze', occurrences: [], attachmentIds: ['att-1'] }), true)
      const zhHandoffKeys = Object.keys(localeDictionaries.zh).filter((k) => k.startsWith('wb.handoff.') || k.startsWith('wb.overview.workspace')).sort()
      const enHandoffKeys = Object.keys(localeDictionaries.en).filter((k) => k.startsWith('wb.handoff.') || k.startsWith('wb.overview.workspace')).sort()
      assert.ok(zhHandoffKeys.length >= 15, 'workspace tier & handoff translations populated')
      assert.ok(zhHandoffKeys.includes('wb.handoff.errorTitle') && zhHandoffKeys.includes('wb.handoff.close'), 'handoff error modal translations populated')
      assert.deepEqual(zhHandoffKeys, enHandoffKeys, 'workspace tier & handoff zh/en keys must match 100%')

      // Issue 14: ExecutionApprovalsTab coalesces in-flight polls and schedules serial setTimeout instead of overlapping setInterval.
      const execTabPollingSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ExecutionApprovalsTab.tsx'), 'utf8')
      assert.equal(/setInterval\s*\(/u.test(execTabPollingSrc), false, 'Issue 14: ExecutionApprovalsTab must not use overlapping setInterval polling')
      assert.match(execTabPollingSrc, /inFlightRefreshRef/u, 'Issue 14: ExecutionApprovalsTab must coalesce overlapping refreshAll requests')
      assert.match(execTabPollingSrc, /inFlightDetailRef/u, 'Issue 14: ExecutionApprovalsTab must coalesce overlapping loadRunDetail requests')

      // Blind-review Issue 10: emergencyStopLatched alert banner & retry copy present in zh/en and ExecutionApprovalsTab.
      assert.ok(typeof localeDictionaries.zh['wb.exec.emergencyStopLatchedWarn'] === 'string' && localeDictionaries.zh['wb.exec.emergencyStopLatchedWarn'].length > 0)
      assert.ok(typeof localeDictionaries.en['wb.exec.emergencyStopLatchedWarn'] === 'string' && localeDictionaries.en['wb.exec.emergencyStopLatchedWarn'].length > 0)
      assert.ok(typeof localeDictionaries.zh['wb.exec.emergencyStopRetryBtn'] === 'string' && localeDictionaries.zh['wb.exec.emergencyStopRetryBtn'].length > 0)
      assert.ok(typeof localeDictionaries.en['wb.exec.emergencyStopRetryBtn'] === 'string' && localeDictionaries.en['wb.exec.emergencyStopRetryBtn'].length > 0)
      assert.ok(execTabPollingSrc.includes('emergencyStopLatched') && execTabPollingSrc.includes('wb.exec.emergencyStopLatchedWarn'), 'Issue 10: ExecutionApprovalsTab must surface latched emergency-stop state')

      // Workbench UI design-guide static compliance guard (docs/ui-design-guide.md)
      {
        const wbClientDir = join(APP_DIR, 'src', 'workbench-plugin', 'client')
        const wbStylesRaw = readFileSync(join(wbClientDir, 'styles.ts'), 'utf8')
        const cssMatch = /const CSS = `([\s\S]*?)`/u.exec(wbStylesRaw)
        assert.ok(cssMatch !== null, 'workbench styles.ts must define CSS template literal')
        const cleanCss = cssMatch[1].replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
        const cssLines = cleanCss.split(/\r?\n/)
        const colorViolations = []
        const staticTokenViolations = []
        const themeSelectorViolations = []
        const weightViolations = []
        const radiusViolations = []
        const cornerViolations = []
        const borderViolations = []
        const hoverViolations = []
        const hasViolations = []
        const stack = []
        let pending = ''
        let pendingLine = 1
        for (let idx = 0; idx < cssLines.length; idx += 1) {
          const line = cssLines[idx]
          const stripped = line.replace(/url\([^)]*\)/g, 'url(...)')
          if (/(#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\()/i.test(stripped) || /:\s*(?:white|black)\b/i.test(stripped)) {
            colorViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          if (/--dsw-static-/.test(stripped)) staticTokenViolations.push(`L${idx + 1}: ${line.trim()}`)
          if (/\[data-(?:theme|ds-dark-theme)\b|prefers-color-scheme/.test(stripped)) themeSelectorViolations.push(`L${idx + 1}: ${line.trim()}`)
          for (const m of stripped.matchAll(/font-weight:\s*(\d+|bold|bolder)/gi)) {
            const val = m[1].toLowerCase()
            if (val === 'bold' || val === 'bolder' || Number(val) > 500) weightViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          for (const m of stripped.matchAll(/border-radius:\s*([^;}]+)/gi)) {
            const val = m[1].trim()
            if (val === '0' || val === 'inherit') continue
            if (!val.includes('var(--dsw-radius-') && !/(?:50%|100%|999px|9999px)/.test(val)) radiusViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          if (hasOnePxNeutralBorder(stripped)) {
            borderViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          if (/:has\(/.test(stripped)) hasViolations.push(`L${idx + 1}: ${line.trim()}`)
          for (let c = 0; c < stripped.length; c += 1) {
            const ch = stripped[c]
            if (ch === '{') {
              const prelude = pending.trim()
              const isAt = prelude.startsWith('@')
              const isHover = isAt && isHoverHoverMedia(prelude)
              if (!isAt && prelude.includes(':hover') && !stack.some((f) => f.isHover)) {
                hoverViolations.push(`L${pendingLine}: ${prelude}`)
              }
              stack.push({ isAt, isHover, startLine: pendingLine, body: '' })
              pending = ''
            } else if (ch === '}') {
              const frame = stack.pop()
              if (frame && !frame.isAt) {
                const body = frame.body + pending
                if (/border-radius:\s*[^;}]*(?:50%|100%|999px|9999px)/.test(body) && !/corner-shape:\s*round/.test(body)) {
                  cornerViolations.push(`L${frame.startLine}: missing corner-shape: round`)
                }
              }
              pending = ''
            } else if (ch === ';') {
              if (stack.length > 0 && !stack[stack.length - 1].isAt) stack[stack.length - 1].body += pending + ';'
              pending = ''
            } else {
              if (pending === '' && !/\s/.test(ch)) pendingLine = idx + 1
              pending += ch
            }
          }
          if (pending !== '') pending += '\n'
        }
        assert.deepEqual(colorViolations, [], 'workbench styles.ts must not hardcode literal colors:\n' + colorViolations.join('\n'))
        assert.deepEqual(staticTokenViolations, [], 'workbench styles.ts must not reference --dsw-static-*:\n' + staticTokenViolations.join('\n'))
        assert.deepEqual(themeSelectorViolations, [], 'workbench styles.ts must not contain theme selectors:\n' + themeSelectorViolations.join('\n'))
        assert.deepEqual(weightViolations, [], 'workbench styles.ts must keep font-weight <= 500:\n' + weightViolations.join('\n'))
        assert.deepEqual(radiusViolations, [], 'workbench styles.ts must use --dsw-radius-* tokens:\n' + radiusViolations.join('\n'))
        assert.deepEqual(cornerViolations, [], 'workbench styles.ts circular/pill radii must pair with corner-shape: round:\n' + cornerViolations.join('\n'))
        assert.deepEqual(borderViolations, [], 'workbench styles.ts neutral borders must use 0.5px:\n' + borderViolations.join('\n'))
        assert.deepEqual(hoverViolations, [], 'workbench styles.ts :hover rules must be wrapped in @media (hover: hover):\n' + hoverViolations.join('\n'))
        assert.deepEqual(hasViolations, [], 'workbench styles.ts must not use :has():\n' + hasViolations.join('\n'))

        const collectTsx = (dir, prefix = '') => {
          const out = []
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name
            const full = join(dir, entry.name)
            if (entry.isDirectory()) out.push(...collectTsx(full, rel))
            else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push({ rel, full })
          }
          return out
        }
        const rawSelectViolations = []
        const rawCheckRadioViolations = []
        const nativeTitleViolations = []
        for (const { rel, full } of collectTsx(wbClientDir)) {
          const src = readFileSync(full, 'utf8')
          if (/<select\b/.test(src)) rawSelectViolations.push(rel)
          for (const tag of scanJsxOpeningTags(src)) {
            if (tag.tagName === 'input' && /\btype\s*=\s*['"](?:checkbox|radio)['"]/.test(tag.attrsText)) {
              if (!/\bclassName\s*=\s*['"][^'"]*(?:dsh_wb_kb_checkboxInput|dsh_wb_radioInput)/.test(tag.attrsText)) {
                rawCheckRadioViolations.push(`${rel}:L${tag.line}: ${tag.raw.slice(0, 100)}`)
              }
            }
            if (tag.tagName !== 'iframe' && /(?<![.\w-])title\s*=(?!=)/.test(tag.attrsText)) {
              nativeTitleViolations.push(`${rel}:L${tag.line}: <${tag.tagName} title=...>`)
            }
          }
        }
        assert.deepEqual(rawSelectViolations, [], 'workbench TSX must use SelectMenu instead of native <select>:\n' + rawSelectViolations.join('\n'))
        assert.deepEqual(rawCheckRadioViolations, [], 'workbench checkbox/radio inputs must use monochrome styled classes:\n' + rawCheckRadioViolations.join('\n'))
        assert.deepEqual(nativeTitleViolations, [], 'workbench HTML elements must use Tooltip instead of native title:\n' + nativeTitleViolations.join('\n'))
      }

      console.log('✓ Phase 2+3 workbench TypertRegistry + GatewayClient descriptor validation, execution tab, UI design-guide static guard, and live RPC round-trip verified')

      // Verify IM session grouping, escalation headline/turn-count preservation, source filters & zh/en locale parity.
      {
        const { groupMemberRunsForDisplay, resolveImGroupDisplayMeta } = await import('../src/workbench-plugin/client/shared/exec-format.ts')
        const { zh, en } = await import('../src/workbench-plugin/client/locales.ts')
        const zhKeys = Object.keys(zh).sort()
        const enKeys = Object.keys(en).sort()
        assert.deepEqual(zhKeys, enKeys, 'workbench zh and en locale dictionaries must remain 100% symmetric')
        for (const reqKey of [
          'wb.exec.sourceFilterAria',
          'wb.exec.imEscalatedBadge',
          'wb.exec.escalationResumeTag',
          'wb.exec.imTurnCount',
        ]) {
          assert.ok(zh[reqKey] && en[reqKey], `missing bilingual locale key: ${reqKey}`)
        }

        const mixedRuns = [
          {
            id: 'run_esc_child',
            prompt: 'The cloud workspace upgrade to the full virtual desktop is now COMPLETE...',
            status: 'succeeded',
            triggerKind: 'escalation_resume',
            parentRunId: 'run_esc_parent',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_esc',
            dshSessionId: 'dsh_wx_esc',
            artifacts: [],
          },
          {
            id: 'run_esc_parent',
            prompt: '打开 dsmatrix.app 截图预售页面',
            status: 'handed_off',
            handedOffToRunId: 'run_esc_child',
            triggerKind: 'im',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_esc',
            dshSessionId: 'dsh_wx_esc',
            artifacts: [{ id: 'art_p1', relPath: 'screenshots/shot.png', downloadUrl: '/v1/member/runs/run_esc_parent/artifacts/art_p1' }],
          },
          {
            id: 'run_wx_t2',
            prompt: '第二轮追问',
            status: 'succeeded',
            triggerKind: 'im',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_chat',
            dshSessionId: 'dsh_wx_chat',
          },
          {
            id: 'run_regular',
            prompt: '常规网页任务',
            status: 'succeeded',
            triggerKind: 'remote',
          },
          {
            id: 'run_wx_t1',
            prompt: '第一轮提问',
            status: 'succeeded',
            triggerKind: 'im',
            imProvider: 'weixin',
            imSessionId: 'ims_wx_chat',
            dshSessionId: 'dsh_wx_chat',
          },
        ]

        const allGrouped = groupMemberRunsForDisplay(mixedRuns, 'all')
        assert.equal(allGrouped.length, 3, 'mixed runs must group into 1 escalated IM + 1 multi-turn IM + 1 regular task')
        assert.equal(groupMemberRunsForDisplay(mixedRuns, 'tasks').length, 1)
        assert.equal(groupMemberRunsForDisplay(mixedRuns, 'im').length, 2)

        const escEntry = allGrouped.find((e) => e.imSessionId === 'ims_wx_esc')
        assert.ok(escEntry && escEntry.runs.length === 2)
        const escMeta = resolveImGroupDisplayMeta(escEntry.runs)
        assert.equal(escMeta.headlineRun.id, 'run_esc_parent', 'P1 #16: escalated IM group headline must preserve user prompt instead of English system resume prompt')
        assert.equal(escMeta.naturalTurnCount, 1, 'P1 #16: single user turn + escalation_resume must report naturalTurnCount=1')
        assert.equal(escMeta.hasEscalationResume, true)
        assert.equal(escMeta.artifactRun.id, 'run_esc_parent', 'P1 #17: artifactRun must fall back to parent run artifacts when latest turn has none')

        const chatEntry = allGrouped.find((e) => e.imSessionId === 'ims_wx_chat')
        assert.ok(chatEntry && chatEntry.runs.length === 2)
        const chatMeta = resolveImGroupDisplayMeta(chatEntry.runs)
        assert.equal(chatMeta.naturalTurnCount, 2)
        assert.equal(chatMeta.headlineRun.id, 'run_wx_t2')

        // Verify run-detail projection & token fallback for realistic upstream ledger + ops events.
        const { parseRunDetailResponse, projectRunTimeline } = await import('../src/workbench-plugin/client/shared/run-detail-format.ts')
        const tZh = (key, vars) => {
          const raw = zh[key] ?? key
          if (!vars) return raw
          return raw.replace(/\{(\w+)\}/gu, (_, name) => String(vars[name] ?? `{${name}}`))
        }
        const t0 = 1767060000000
        const sampleDetail = parseRunDetailResponse({
          run: {
            id: 'run_weather_1',
            status: 'succeeded',
            prompt: '定时帮我拉取一下每天广州市天河区的天气情况',
            final_reply_text: '已为你配置每天早上 8:00 自动拉取广州市天河区天气。',
            started_at: t0,
            finished_at: t0 + 8200,
            input_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 0,
            denial_count: 1,
            dsh_session_id: 'sess_weather_001',
          },
          events: [
            { id: 'e1', channel: 'ops', seq: 1, event_type: 'session.created', severity: 'info', occurred_at: t0, payload: { formatVersion: 4 } },
            { id: 'e2', channel: 'ledger', seq: 1, event_type: 'turn/start', severity: 'info', occurred_at: t0 + 100, payload: { turn: 1 } },
            { id: 'e3', channel: 'ledger', seq: 2, event_type: 'step/start', severity: 'info', occurred_at: t0 + 120, payload: { turn: 1, step: 1 } },
            { id: 'e4', channel: 'ledger', seq: 3, event_type: 'user/message', severity: 'info', occurred_at: t0 + 130, payload: { turn: 1, step: 1 } },
            {
              id: 'e5',
              channel: 'ledger',
              seq: 4,
              event_type: 'assistant/message',
              severity: 'info',
              occurred_at: t0 + 900,
              payload: {
                turn: 1,
                step: 1,
                message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'web_search', arguments: '{"query":"广州市天河区 天气"}' }] },
                usage: { inputTokens: 800, cacheReadTokens: 2000, outputTokens: 120 },
              },
            },
            {
              id: 'e6',
              channel: 'ledger',
              seq: 5,
              event_type: 'tool/call',
              severity: 'info',
              occurred_at: t0 + 950,
              payload: { turn: 1, step: 1, callId: 'call_1', name: 'web_search', arguments: '{"query":"广州市天河区 天气"}' },
            },
            {
              id: 'e7',
              channel: 'ledger',
              seq: 6,
              event_type: 'job/registered',
              severity: 'info',
              occurred_at: t0 + 960,
              payload: { jobId: 'job_1', kind: 'web', label: 'search weather', startedAt: t0 + 960, toolCall: { callId: 'call_1', rootCallId: 'call_1' } },
            },
            {
              id: 'e8',
              channel: 'ledger',
              seq: 7,
              event_type: 'job/settled',
              severity: 'info',
              occurred_at: t0 + 2100,
              payload: { jobId: 'job_1', kind: 'web', label: 'search weather', startedAt: t0 + 960, finishedAt: t0 + 2100, status: 'completed', toolCall: { callId: 'call_1', rootCallId: 'call_1' } },
            },
            {
              id: 'e9',
              channel: 'ledger',
              seq: 8,
              event_type: 'tool/result',
              severity: 'info',
              occurred_at: t0 + 2150,
              payload: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '天河区今日晴，24°C' }] } },
            },
            { id: 'e10', channel: 'ledger', seq: 9, event_type: 'step/end', severity: 'info', occurred_at: t0 + 2200, payload: { turn: 1, step: 1 } },
            {
              id: 'e11',
              channel: 'ledger',
              seq: 10,
              event_type: 'job/registered',
              severity: 'info',
              occurred_at: t0 + 2500,
              payload: { jobId: 'job_bg', kind: 'bash', label: 'weather-sync-check', startedAt: t0 + 2500 },
            },
            {
              id: 'e12',
              channel: 'ledger',
              seq: 11,
              event_type: 'job/settled',
              severity: 'info',
              occurred_at: t0 + 4000,
              payload: { jobId: 'job_bg', kind: 'bash', label: 'weather-sync-check', startedAt: t0 + 2500, finishedAt: t0 + 4000, status: 'completed' },
            },
            {
              id: 'e13',
              channel: 'ledger',
              seq: 12,
              event_type: 'schedule/change',
              severity: 'info',
              occurred_at: t0 + 4500,
              payload: { action: 'create', name: '广州天河区每日天气', cron: '0 8 * * *' },
            },
            {
              id: 'e14',
              channel: 'ledger',
              seq: 13,
              event_type: 'deliverables/presented',
              severity: 'info',
              occurred_at: t0 + 5000,
              payload: { turn: 1, callId: 'call_2', files: [{ path: '/tmp/weather.md', description: '今日天气报告' }] },
            },
            {
              id: 'e15',
              channel: 'ops',
              seq: 2,
              event_type: 'tool.denied',
              severity: 'warn',
              occurred_at: t0 + 5200,
              payload: { toolName: 'bash', rule: 'no_curl_pipe', reason: '策略拦截危险命令' },
            },
            {
              id: 'e16',
              channel: 'ledger',
              seq: 14,
              event_type: 'assistant/message',
              severity: 'info',
              occurred_at: t0 + 8000,
              payload: {
                turn: 1,
                step: 2,
                message: { role: 'assistant', content: [{ type: 'text', text: '已为你配置每天早上 8:00 自动拉取广州市天河区天气。' }] },
                usage: { inputTokens: 900, cacheReadTokens: 2500, outputTokens: 180 },
              },
            },
            { id: 'e17', channel: 'ledger', seq: 15, event_type: 'turn/end', severity: 'info', occurred_at: t0 + 8100, payload: { turn: 1, reason: { kind: 'completed' } } },
          ],
          artifacts: [],
          approvals: [],
        })

        assert.equal(sampleDetail.inputTokens, 1700, 'fallback token sum must aggregate inputTokens from assistant/message events')
        assert.equal(sampleDetail.cacheReadTokens, 4500, 'fallback token sum must aggregate cacheReadTokens from assistant/message events')
        assert.equal(sampleDetail.outputTokens, 300, 'fallback token sum must aggregate outputTokens from assistant/message events')
        assert.equal(sampleDetail.finalReplyText, '已为你配置每天早上 8:00 自动拉取广州市天河区天气。')

        const projected = projectRunTimeline(sampleDetail.events, {
          runActive: false,
          finalReplyText: sampleDetail.finalReplyText,
          t: tZh,
        })
        assert.equal(projected.steps.length, 5, `expected 5 meaningful steps (tool, standalone job, schedule, deliverables, policy denial), got ${projected.steps.length}: ${projected.steps.map((s) => s.title).join(', ')}`)
        assert.equal(projected.steps[0]?.title, '网页搜索')
        assert.equal(projected.steps[0]?.status, 'ok')
        assert.equal(projected.steps[0]?.durationMs, 1200)
        assert.ok(projected.steps[0]?.summary?.includes('广州市天河区 天气'))
        assert.ok(projected.steps[0]?.detailOutput?.includes('天河区今日晴'))
        assert.equal(projected.steps[1]?.kind, 'job')
        assert.ok(projected.steps[1]?.summary?.includes('weather-sync-check'))
        assert.equal(projected.steps[2]?.kind, 'schedule')
        assert.ok(projected.steps[2]?.summary?.includes('广州天河区每日天气'))
        assert.equal(projected.steps[3]?.kind, 'deliverables')
        assert.ok(projected.steps[3]?.summary?.includes('weather.md'))
        assert.equal(projected.steps[4]?.kind, 'policy')
        assert.equal(projected.steps[4]?.status, 'error')
        assert.ok(projected.hiddenNoiseCount >= 10, 'internal plumbing and paired events must be counted as hidden noise')

        console.log('✓ Workbench IM session grouping, run detail timeline projection, token fallback & locale parity verified')
      }

      // --- Review Issues 30 & 31: session-catalog-sync turnCount hydration, upstream contracts, dispose drain & disk spool ---
      {
        const http = await import('node:http')
        const { attachSessionCatalogSync } = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'host', 'session-catalog-sync.ts')).href)
        const syncReceived = []
        let syncMode = 'ok'
        let slowDelayMs = 0
        const syncBridge = http.createServer((req, res) => {
          const chunks = []
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => {
            const respond = () => {
              if (syncMode === 'fail500') {
                res.writeHead(500, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ error: 'simulated_failure' }))
                return
              }
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              syncReceived.push(body.entries)
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ synced: body.entries.length }))
            }
            if (slowDelayMs > 0) setTimeout(respond, slowDelayMs)
            else respond()
          })
        })
        await new Promise((ok) => syncBridge.listen(0, '127.0.0.1', ok))
        const syncPort = syncBridge.address().port
        const prevSyncSock = process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
        const prevSyncTok = process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
        process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = `http://127.0.0.1:${String(syncPort)}`
        process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = 'sync-test-tok'
        const spoolHome = join(tempDir, 'session-catalog-spool')
        try {
          const makeMockCtx = (services = {}) => {
            const listeners = new Map()
            let disposer
            return {
              get: (name) => services[name],
              on: (event, fn) => {
                const list = listeners.get(event) ?? []
                list.push(fn)
                listeners.set(event, list)
                return () => {
                  const cur = listeners.get(event) ?? []
                  listeners.set(event, cur.filter((x) => x !== fn))
                }
              },
              effect: (fn) => {
                disposer = fn()
                return () => { void disposer?.() }
              },
              emit: (event, ...args) => {
                for (const fn of listeners.get(event) ?? []) fn(...args)
              },
              dispose: async () => { await disposer?.() },
            }
          }

          // 1) Reopened session turnCount via agents.turnBoundaryOf + SessionTitleSnapshot object + origin:'subagent' + { kind:'user' } + readEvents fallback + multi-batch dispose drain
          const ctx1 = makeMockCtx({
            sessionTitle: { get: (s) => s.id === 'sess_reopen_1' ? { title: '对象标题快照', source: { kind: 'provider' } } : undefined },
            agents: { turnBoundaryOf: (s) => s.id === 'sess_reopen_1' ? { lastTurn: 7, openTurnStartSeq: null } : undefined },
          })
          attachSessionCatalogSync(ctx1, { clientHome: spoolHome, drainTimeoutMs: 2_000 })
          // Subagent with origin: 'subagent' must be ignored
          ctx1.emit('session/created', { id: 'sess_sub_ignored', header: { origin: 'subagent', cwd: '/tmp/sub' } })
          // Reopened session with object title & boundary lastTurn=7
          const reopen1 = { id: 'sess_reopen_1', header: { cwd: '/tmp/proj-alpha', agentPreset: 'coder' } }
          ctx1.emit('session/created', reopen1)
          ctx1.emit('session/event', reopen1, { type: 'user/message', data: { source: { kind: 'user' } }, time: Date.now() })
          ctx1.emit('session/event', reopen1, { type: 'turn/start', data: { turn: 8 }, time: Date.now() + 10 })
          // Reopened session hydrated asynchronously via session.readEvents()
          const reopen2 = {
            id: 'sess_reopen_read_events',
            header: { cwd: '/tmp/proj-beta' },
            readEvents: async () => [
              { type: 'turn/start', data: { turn: 1 } },
              { type: 'turn/start', data: { turn: 2 } },
              { type: 'turn/start', data: { turn: 4 } },
            ],
          }
          ctx1.emit('session/created', reopen2)
          await new Promise((r) => setTimeout(r, 40))
          // Trigger an in-flight request via session/disposed while slowDelayMs > 0, then add more items and dispose()
          slowDelayMs = 60
          ctx1.emit('session/disposed', reopen1)
          await new Promise((r) => setTimeout(r, 15))
          // Add 105 more sessions to verify multi-batch (>100) dispose drain after awaiting active inFlight
          for (let i = 0; i < 105; i += 1) {
            ctx1.emit('session/created', { id: `sess_bulk_${String(i).padStart(3, '0')}`, header: { cwd: '/tmp/bulk' } })
          }
          await ctx1.dispose()
          slowDelayMs = 0

          const flat1 = syncReceived.flat()
          const byId1 = new Map(flat1.map((e) => [e.dshSessionId, e]))
          assert.equal(byId1.has('sess_sub_ignored'), false, 'Issue 30: origin=subagent session must be ignored')
          assert.equal(byId1.get('sess_reopen_1')?.title, '对象标题快照', 'Issue 30: SessionTitleSnapshot object title must be extracted')
          assert.equal(byId1.get('sess_reopen_1')?.turnCount, 8, 'Issue 30: turnBoundaryOf + explicit turn/start must track turnCount=8')
          assert.ok(typeof byId1.get('sess_reopen_1')?.revision === 'number' && byId1.get('sess_reopen_1').revision > 0, 'Issue 31: revision must be populated')
          assert.equal(byId1.get('sess_reopen_read_events')?.turnCount, 4, 'Issue 30: async session.readEvents() fallback must hydrate turnCount=4')
          assert.equal(byId1.size, 107, `Issue 31: dispose drain must flush all 107 sessions across multiple 100-item batches, got ${String(byId1.size)}`)
          assert.equal(existsSync(join(spoolHome, 'session-catalog-pending.json')), false, 'Issue 31: clean drain must not leave pending spool file')

          // 2) Failed flush / timed-out dispose writes pending spool file and replays on next startup
          syncReceived.length = 0
          syncMode = 'fail500'
          const ctx2 = makeMockCtx()
          attachSessionCatalogSync(ctx2, { clientHome: spoolHome, drainTimeoutMs: 500 })
          ctx2.emit('session/created', { id: 'sess_spool_persist', header: { cwd: '/tmp/spool' } })
          ctx2.emit('session/event', { id: 'sess_spool_persist' }, { type: 'session/title', data: { title: '离线缓存会话' }, time: Date.now() })
          await ctx2.dispose()
          const spoolFile = join(spoolHome, 'session-catalog-pending.json')
          assert.equal(existsSync(spoolFile), true, 'Issue 31: failed dispose drain must persist pending spool file')

          // Next startup hydrates and replays pending spool, then deletes spool file
          syncMode = 'ok'
          const ctx3 = makeMockCtx()
          attachSessionCatalogSync(ctx3, { clientHome: spoolHome, drainTimeoutMs: 2_000 })
          const replayDeadline = Date.now() + 2_000
          while (syncReceived.length === 0 && Date.now() < replayDeadline) {
            await new Promise((r) => setTimeout(r, 25))
          }
          await ctx3.dispose()
          const flat3 = syncReceived.flat()
          assert.ok(flat3.some((e) => e.dshSessionId === 'sess_spool_persist' && e.title === '离线缓存会话'), 'Issue 31: startup must replay persisted spool entry')
          assert.equal(existsSync(spoolFile), false, 'Issue 31: spool file must be removed once replayed cleanly')

          // Blind #3: scoped session-catalog spool fails closed on scope mismatch & deletes foreign spool
          syncReceived.length = 0
          syncMode = 'fail500'
          const scopedSpoolDir = join(tempDir, 'session-catalog-scoped-spool')
          const ctxOrgA = makeMockCtx()
          attachSessionCatalogSync(ctxOrgA, { spoolDir: scopedSpoolDir, scopeKey: 'org-a:dev-1', drainTimeoutMs: 300 })
          ctxOrgA.emit('session/created', { id: 'sess_org_a_secret', header: { cwd: '/tmp/org-a' } })
          ctxOrgA.emit('session/event', { id: 'sess_org_a_secret' }, { type: 'session/title', data: { title: '组织A私密会话' }, time: Date.now() })
          await ctxOrgA.dispose()
          const scopedSpoolFile = join(scopedSpoolDir, 'session-catalog-pending.json')
          assert.equal(existsSync(scopedSpoolFile), true, 'Blind #3: failed flush writes scoped pending spool')

          syncMode = 'ok'
          const ctxOrgB = makeMockCtx()
          attachSessionCatalogSync(ctxOrgB, { spoolDir: scopedSpoolDir, scopeKey: 'org-b:dev-2', drainTimeoutMs: 500 })
          await new Promise((r) => setTimeout(r, 150))
          await ctxOrgB.dispose()
          assert.equal(syncReceived.flat().some((e) => e.dshSessionId === 'sess_org_a_secret'), false, 'Blind #3: mismatched scopeKey must never replay foreign org spool')
          assert.equal(existsSync(scopedSpoolFile), false, 'Blind #3: mismatched scopeKey must remove foreign spool fail-closed')

          // Blind #1, #28, #45: formatDurationCompact, canonical eventsMeta, truncated assistant/message timeline visibility
          const {
            formatDurationCompact,
            parseRunDetailResponse,
            projectRunTimeline,
          } = await import('../src/workbench-plugin/client/shared/run-detail-format.ts')
          assert.equal(formatDurationCompact(59_600), '1m', 'Blind #45: 59_600ms must round to 1m')
          assert.equal(formatDurationCompact(119_600), '2m', 'Blind #45: 119_600ms must round to 2m')
          assert.equal(formatDurationCompact(61_400), '1m 1s', 'Blind #45: 61_400ms must format as 1m 1s')
          const parsedMetaDetail = parseRunDetailResponse({
            run: { status: 'succeeded' },
            events: [
              {
                id: 'ev_trunc_1',
                channel: 'ledger',
                seq: 1,
                event_type: 'assistant/message',
                severity: 'info',
                payload: { _truncated: true, preview: '这是被截断的超长回复预览内容' },
                payloadTruncated: true,
                payloadBytes: 32_000,
                occurred_at: Date.now(),
              },
            ],
            eventsMeta: {
              order: 'desc',
              returnedCount: 1,
              totalCount: 15,
              truncatedCount: 1,
              hasMore: true,
              nextCursor: 'cur_abc',
              truncatedByBytes: true,
            },
          })
          assert.equal(parsedMetaDetail.eventsMeta?.totalCount, 15, 'Blind #1: parseRunDetailResponse preserves canonical totalCount')
          assert.equal(parsedMetaDetail.eventsMeta?.returnedCount, 1)
          assert.equal(parsedMetaDetail.eventsMeta?.truncatedByBytes, true)
          assert.equal(parsedMetaDetail.eventsMeta?.truncatedCount, 1)
          const timeline = projectRunTimeline(parsedMetaDetail.events, { runActive: false, t: (k) => k })
          assert.equal(timeline.steps.length, 1, 'Blind #28: truncated assistant/message must remain visible in timeline')
          assert.match(timeline.steps[0]?.summary ?? '', /截断的超长回复预览/, 'Blind #28: truncated event preview must be extracted')

          console.log('✓ Review Issues 30 & 31 & blind-review regressions (#1, #3, #28, #45) verified')
        } finally {
          if (prevSyncSock === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
          else process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = prevSyncSock
          if (prevSyncTok === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
          else process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = prevSyncTok
          syncBridge.closeAllConnections?.()
          await new Promise((ok) => syncBridge.close(ok))
        }
      }
    } finally {
      if (prevSock === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
      else process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = prevSock
      if (prevTok === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
      else process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = prevTok
      bridgeServer.closeAllConnections?.()
      await new Promise((ok) => bridgeServer.close(ok))
    }
  }

  console.log('✓ client bundle runtime smoke check passed for unified enterprise and personal panels (including Agent runtime onboarding, KnowledgeTab, DiagnosticsSection, SecurityGuardrailsSection & ConfirmModal)')
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
