import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { checkLegacyWorkbench } from '../../lib/legacy-workbench.mjs'
import { build } from 'esbuild'
import { logoToSafeImageUrl, validateSafeLogoSvg } from '@dsmatrix/protocol'
import { APP_DIR, clientBundle, tempDir } from './harness.mjs'

export async function runDesktopPanelsCorePhase(ctx) {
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
  assert.equal(deterministicHostFail.error, 'wb.kb.err.forbidden', 'deterministic 403 host error maps to forbidden key instead of connectionError')
  mockKbListError = { code: 'gateway/internal', message: 'file exceeds limit of 52428800 bytes' }
  const oversizedHostFail = await mainProps.knowledgeActions.listSpaceDocuments('kbs_viewonly')
  assert.equal(oversizedHostFail.ok, false)
  assert.equal(oversizedHostFail.error, 'wb.kb.err.fileTooLargeWithLimit', 'oversized host error maps to formatted file limit key')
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


  Object.assign(ctx, { enterpriseStatus, events, fakeDocument, helpers, jsxStub, mainProps, mainReg, renderDeep, statusListener, useEnterpriseWorkbench })
}
