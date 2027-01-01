import assert from 'node:assert/strict'
import vm from 'node:vm'
import { clientBundle } from './harness.mjs'
import { runWebBrandAndConcurrencyChecks } from './web-brand-and-concurrency.mjs'

export async function runWebManagedModePhase(ctx) {
  const { fakeDocument, jsxStub, renderDeep } = ctx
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
            protectEnvFiles: true,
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
    assert.equal(webOverviewJson.includes('wb.overview.sessionsCard'), false, 'OverviewTab must not render long cross-device sessions catalog card')
    assert.equal(webProps.hooks.workbench.getSnapshot().sessionsCatalog[0]?.title, '季度财务复盘', 'controller must still load cross-device session catalog for remote dispatch modal')
    assert.ok(webOverviewJson.includes('wb.settingsBtn'), 'Enterprise workbench header must expose right-aligned Settings button')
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
    console.log('✓ Phase 2 non-Electron Web workbench remote mount, webManaged/web_cli lockouts, read-only plugins fallback/security, and cross-device session catalog verified')

    // Verify web runtime renders and wires plugin install/remove/batch-install when host exposes plugin RPC methods.
    const pluginRpcCalls = []
    const webRegsWithPlugins = []
    const pluginEnabledRemote = {
      ...remoteWorkbench,
      installPlugin: async (name) => {
        pluginRpcCalls.push(['install', name])
        return {
          ok: true,
          value: {
            installed: true,
            plugins: [{
              name,
              title: 'Acme Required',
              version: '1.0.0',
              spec: `${name}@1.0.0`,
              distribution: 'exact',
              sourceType: 'npm',
              installed: true,
              active: true,
              installedVersion: '1.0.0',
              satisfied: true,
              actionRequired: false,
              canUninstall: false,
            }],
          },
        }
      },
      removePlugin: async (name) => {
        pluginRpcCalls.push(['remove', name])
        return { ok: true, value: { removed: true, plugins: [] } }
      },
      installAllPlugins: async () => {
        pluginRpcCalls.push(['installAll'])
        return { ok: true, value: { ok: true, attempted: 1, succeeded: 1, failed: 0, errors: [], plugins: [] } }
      },
    }
    const webCtxWithPlugins = {
      ...webCtx,
      inject: (deps, cb) => {
        if (deps.includes('remote:knowledge')) return () => {}
        if (deps.includes('remote')) {
          return cb({
            ...webCtxWithPlugins,
            remote: {
              $mount: async () => () => {},
              workbench: pluginEnabledRemote,
            },
          })
        }
        return cb(webCtxWithPlugins)
      },
      slots: {
        inject: (_key, cb) => cb(),
        register: (options, component) => {
          webRegsWithPlugins.push({ options, component })
          return () => {}
        },
      },
    }
    webExported.apply(webCtxWithPlugins)
    await new Promise((r) => setTimeout(r, 30))
    const webMainPlugins = webRegsWithPlugins.find((r) => r.options.name === 'main')
    assert.ok(webMainPlugins !== undefined)
    const webPluginProps = webMainPlugins.options.inject()
    const useWebPluginsWb = (selector) => selector(webPluginProps.hooks.workbench.getSnapshot())
    webPluginProps.hooks.workbench.patch({
      activeTab: 'capabilities',
      capabilitiesSubTab: 'all',
      pluginsLoaded: true,
      plugins: [
        {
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
        },
        {
          name: '@acme/optional-web',
          title: 'Acme Optional',
          version: '1.0.0',
          spec: '@acme/optional-web@1.0.0',
          distribution: 'optional',
          sourceType: 'npm',
          installed: true,
          active: true,
          installedVersion: '1.0.0',
          satisfied: true,
          actionRequired: false,
          canUninstall: true,
        },
      ],
    })
    const capAllEnabledJson = JSON.stringify(renderDeep(webMainPlugins.component({ ...webPluginProps, useWorkbench: useWebPluginsWb, t: (k) => k })))
    assert.equal(capAllEnabledJson.includes('wb.plugins.installAllBtn'), true, 'web CapabilitiesTab must render batch install button when remote supports installAllPlugins')
    assert.equal(capAllEnabledJson.includes('wb.plugins.installBtn'), true, 'web CapabilitiesTab must render install button when remote supports installPlugin')
    webPluginProps.hooks.workbench.patch({ activeTab: 'plugins' })
    const pluginsEnabledJson = JSON.stringify(renderDeep(webMainPlugins.component({ ...webPluginProps, useWorkbench: useWebPluginsWb, t: (k) => k })))
    assert.equal(pluginsEnabledJson.includes('wb.plugins.installAllBtn'), true, 'web PluginsTab must render batch install button when remote supports installAllPlugins')
    assert.equal(pluginsEnabledJson.includes('wb.plugins.installBtn'), true, 'web PluginsTab must render install button when remote supports installPlugin')
    assert.equal(pluginsEnabledJson.includes('wb.plugins.removeBtn'), true, 'web PluginsTab must render remove button for removable installed plugin')
    const installOut = await webPluginProps.onInstallPlugin({ name: '@acme/required-web' })
    assert.equal(installOut.installed, true)
    assert.equal(webPluginProps.hooks.workbench.getSnapshot().plugins[0]?.satisfied, true)
    const removeOut = await webPluginProps.onRemovePlugin({ name: '@acme/optional-web' })
    assert.equal(removeOut.removed, true)
    const batchOut = await webPluginProps.onInstallAllPlugins()
    assert.equal(batchOut.succeeded, 1)
    assert.deepEqual(pluginRpcCalls, [['install', '@acme/required-web'], ['remove', '@acme/optional-web'], ['installAll']])
    console.log('✓ Web workbench plugin install/remove/batch-install RPC wiring and UI controls verified')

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

      // Verify webManaged /app/ in-page workspace transition, reconnect, sleeping wake, error retry, release-change fallback, connection/reset workbench refresh, and post-reload session restore.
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
        let currentConnGen = { id: 1 }
        let reconnectCalls = 0
        const connListeners = new Set()
        let currentReleaseChange = undefined
        const releaseChangeListeners = new Set()
        let sessionsById = {
          sess_active_1: { id: 'sess_active_1', retainedBy: { mainView: 1 } },
        }
        const sessionsListeners = new Set()
        const openedSessions = []
        const makeManagedCtx = (opts = {}) => {
          const cleanups = []
          const overlayRegs = []
          const resetListeners = new Set()
          const ctx = {
            effect: (fn) => {
              const c = fn()
              if (typeof c === 'function') cleanups.push(c)
              return () => {}
            },
            on: (event, listener) => {
              if (event === 'connection/reset') {
                resetListeners.add(listener)
                return () => { resetListeners.delete(listener) }
              }
              return () => {}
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
                overlayRegs.push({ options, component })
                return () => {}
              },
            },
            connection: {
              state: {
                getSnapshot: () => currentConnState,
                subscribe: (cb) => {
                  connListeners.add(cb)
                  return () => { connListeners.delete(cb) }
                },
              },
              generation: {
                getSnapshot: () => currentConnGen,
                subscribe: () => () => {},
              },
              reconnect: () => { reconnectCalls += 1 },
            },
            inject: (deps, fn) => {
              if (deps.includes('remote:knowledge')) return () => {}
              if (deps.includes('remote')) {
                if (!opts.remoteWorkbench) return () => {}
                const c = fn({
                  ...ctx,
                  remote: {
                    $mount: async () => () => {},
                    workbench: opts.remoteWorkbench,
                  },
                })
                if (typeof c === 'function') cleanups.push(c)
                return () => {}
              }
              const child = {
                ...ctx,
                modules: {
                  entries: {
                    releaseChange: {
                      getSnapshot: () => currentReleaseChange,
                      subscribe: (cb) => {
                        releaseChangeListeners.add(cb)
                        return () => { releaseChangeListeners.delete(cb) }
                      },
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
          const getBanner = () => overlayRegs.find((r) => r.options.id === 'dsmatrix.workspace-transition')
          const renderBanner = () => {
            const entry = getBanner()
            assert.ok(entry !== undefined, 'workspace transition banner must register in shell.overlay')
            const props = entry.options.inject()
            const useWorkspaceTransition = (sel) => sel(props.hooks.workspaceTransition.getSnapshot())
            return {
              props,
              state: props.hooks.workspaceTransition.getSnapshot(),
              rendered: renderDeep(entry.component({ ...props, useWorkspaceTransition, t: (k, p) => (p?.sec !== undefined ? `${k}:${p.sec}` : k) })),
            }
          }
          return {
            ctx,
            overlayRegs,
            getBanner,
            renderBanner,
            emitConnectionReset: () => { for (const cb of [...resetListeners]) cb() },
            disposeAll: () => { for (const c of cleanups.splice(0)) c() },
          }
        }

        let statusProbePayload = { status: 'running', pendingWorkspaceKind: null, ready: true, workspaceKind: 'web' }
        let statusProbeHttpStatus = 200
        let appFetchResponse = new Response('{}', { status: 200 })
        const probeUrls = []
        const wakeCalls = []
        const routedRawFetch = async (input, init) => {
          const urlStr = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
          if (urlStr === '/v1/web/workspaces/ws_demo/status') {
            probeUrls.push(urlStr)
            return new Response(JSON.stringify(statusProbePayload), {
              status: statusProbeHttpStatus,
              headers: { 'content-type': 'application/json' },
            })
          }
          if (urlStr === '/app/ws_demo/' && init?.headers?.accept === 'application/json') {
            wakeCalls.push(urlStr)
            return new Response(JSON.stringify({ error: 'workspace_starting', status: 'sleeping' }), {
              status: 503,
              headers: { 'content-type': 'application/json', 'x-dsmatrix-workspace-status': 'starting' },
            })
          }
          return appFetchResponse
        }
        webWindow.fetch = routedRawFetch

        // 1. Plain 503, cross-origin 503, and non-/app/ 503 must stay idle with zero reload.
        let harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        appFetchResponse = new Response('unavailable', { status: 503 })
        await webWindow.fetch('api/session/list')
        assert.equal(harness.renderBanner().state.phase, 'idle', 'plain 503 without x-dsmatrix-workspace-status must stay idle')
        assert.equal(reloadCount, 0)

        appFetchResponse = new Response('{}', { status: 503, headers: { 'x-dsmatrix-workspace-status': 'escalating' } })
        await webWindow.fetch('https://evil.example/app/ws_demo/api/session/list')
        await webWindow.fetch('/v1/status')
        assert.equal(harness.renderBanner().state.phase, 'idle', 'cross-origin or non-/app/ 503 must stay idle')
        assert.equal(reloadCount, 0)

        // 2. Same-origin /app/ 503 escalating enters in-page transition banner WITHOUT reloading.
        await webWindow.fetch('api/session/list')
        const esc503 = harness.renderBanner()
        assert.equal(reloadCount, 0, '503 escalating must NOT reload the page')
        assert.equal(esc503.state.phase, 'transitioning')
        assert.equal(esc503.state.kind, 'escalating_virtual_desktop')
        assert.ok(JSON.stringify(esc503.rendered).includes('wb.wsTransition.escalatingTitle'), 'banner must render escalating title in-page')
        harness.disposeAll()
        assert.equal(webWindow.fetch, routedRawFetch, 'disposeAll must restore original window.fetch')

        // 3. Connection drop with ready=true stays idle; full in-page escalation recovery calls reconnect() and completes without reload.
        reloadCount = 0
        reconnectCalls = 0
        probeUrls.length = 0
        currentConnState = 'connected'
        currentReleaseChange = undefined
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)

        statusProbeHttpStatus = 200
        statusProbePayload = { status: 'running', pendingWorkspaceKind: null, ready: true, workspaceKind: 'web' }
        currentConnState = 'connecting'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.equal(probeUrls.length, 1, 'connection drop must probe /v1/web/workspaces/:id/status')
        assert.equal(harness.renderBanner().state.phase, 'idle', 'connection drop while ready=true must stay idle')
        assert.equal(reloadCount, 0)

        currentConnState = 'connected'
        for (const cb of [...connListeners]) cb()
        statusProbePayload = { status: 'starting', pendingWorkspaceKind: 'virtual_desktop', ready: false, workspaceKind: 'web' }
        currentConnState = 'disconnected'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.equal(reloadCount, 0, 'connection drop during virtual_desktop escalation must stay in-page')
        assert.equal(harness.renderBanner().state.phase, 'transitioning')
        assert.equal(harness.renderBanner().state.kind, 'escalating_virtual_desktop')

        // Next status poll observes ready=true -> enters reconnecting and immediately calls connection.reconnect().
        statusProbePayload = { status: 'running', pendingWorkspaceKind: null, ready: true, workspaceKind: 'virtual_desktop' }
        await new Promise((ok) => setTimeout(ok, 1650))
        assert.equal(harness.renderBanner().state.phase, 'reconnecting', 'ready status must transition banner to reconnecting')
        assert.equal(reconnectCalls, 1, 'ready status must call connection.reconnect() immediately to bypass backoff')
        assert.equal(reloadCount, 0)

        // Connection recovers -> banner transitions to ready confirmation without reload.
        currentConnState = 'connected'
        for (const cb of [...connListeners]) cb()
        const readyView = harness.renderBanner()
        assert.equal(readyView.state.phase, 'ready', 'connected state must complete in-page recovery')
        assert.ok(JSON.stringify(readyView.rendered).includes('wb.wsTransition.readyVdTitle'), 'ready banner must show virtual desktop ready confirmation')
        assert.equal(reloadCount, 0)
        harness.disposeAll()

        // 4. Sleeping workspace triggers single non-HTML wake fetch and stays in-page.
        wakeCalls.length = 0
        reloadCount = 0
        currentConnState = 'connected'
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        statusProbePayload = { status: 'sleeping', pendingWorkspaceKind: null, ready: false, workspaceKind: 'web' }
        currentConnState = 'disconnected'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.equal(harness.renderBanner().state.phase, 'transitioning')
        assert.equal(harness.renderBanner().state.kind, 'waking')
        assert.deepEqual(wakeCalls, ['/app/ws_demo/'], 'sleeping workspace must fire one non-HTML wake fetch')
        assert.equal(reloadCount, 0)
        harness.disposeAll()

        // 5. Error state renders tier-quota error, supports Retry, and supports manual Reload fallback with session persistence.
        storageMap.delete('dsmatrix:restore-session:ws_demo')
        reloadCount = 0
        wakeCalls.length = 0
        currentConnState = 'connected'
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        statusProbePayload = { status: 'error', error: 'workspace_tier_quota_exceeded', pendingWorkspaceKind: null, ready: false }
        currentConnState = 'disconnected'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        const errView = harness.renderBanner()
        assert.equal(errView.state.phase, 'error')
        assert.ok(JSON.stringify(errView.rendered).includes('wb.wsTransition.errTierQuota'), 'error banner must map workspace_tier_quota_exceeded')
        assert.equal(reloadCount, 0)

        statusProbePayload = { status: 'starting', pendingWorkspaceKind: 'virtual_desktop', ready: false }
        errView.props.onRetry()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.equal(harness.renderBanner().state.phase, 'transitioning', 'onRetry must resume transitioning state')
        assert.equal(wakeCalls.length, 1, 'onRetry must trigger wake fetch')

        errView.props.onReload()
        assert.equal(reloadCount, 1, 'onReload must reload the page as explicit fallback')
        const storedRestore = JSON.parse(storageMap.get('dsmatrix:restore-session:ws_demo') ?? 'null')
        assert.equal(storedRestore?.sessionId, 'sess_active_1', 'manual reload fallback must persist active mainView sessionId')
        harness.disposeAll()

        // 6. ReleaseChangeGate fallback: mismatched Host release upon recovery persists session and reloads once.
        storageMap.delete('dsmatrix:restore-session:ws_demo')
        reloadCount = 0
        currentConnState = 'connected'
        currentReleaseChange = { page: { version: '1.0.0' }, host: { version: '1.1.0' } }
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        statusProbePayload = { status: 'starting', pendingWorkspaceKind: 'virtual_desktop', ready: false }
        currentConnState = 'disconnected'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        statusProbePayload = { status: 'running', pendingWorkspaceKind: null, ready: true, workspaceKind: 'virtual_desktop' }
        currentConnState = 'connected'
        for (const cb of [...connListeners]) cb()
        await new Promise((ok) => setTimeout(ok, 20))
        assert.equal(reloadCount, 1, 'release mismatch upon recovery must fall back to session-preserving reload')
        const releaseRestore = JSON.parse(storageMap.get('dsmatrix:restore-session:ws_demo') ?? 'null')
        assert.equal(releaseRestore?.sessionId, 'sess_active_1', 'release-change reload must persist active mainView sessionId')
        currentReleaseChange = undefined
        harness.disposeAll()

        // 7. Post-reload session restore opens saved session once listed.
        storageMap.set('dsmatrix:restore-session:ws_demo', JSON.stringify({ sessionId: 'sess_active_1', ts: Date.now() }))
        sessionsById = {}
        openedSessions.length = 0
        harness = makeManagedCtx()
        webExported.apply(harness.ctx)
        assert.equal(storageMap.has('dsmatrix:restore-session:ws_demo'), false, 'restore-session key must be consumed on startup')
        sessionsById = { sess_active_1: { id: 'sess_active_1', retainedBy: { mainView: 0 } } }
        for (const cb of [...sessionsListeners]) cb()
        assert.deepEqual(openedSessions, ['sess_active_1'], 'post-reload startup must restore saved session via uiWorkspace.openSession')
        harness.disposeAll()

        // 8. 401 from status probe still redirects to web-login.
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

        // 9. connection/reset refreshes WorkbenchController workspaceSummary (web -> virtual_desktop) without reload.
        statusProbeHttpStatus = 200
        statusProbePayload = { status: 'running', pendingWorkspaceKind: null, ready: true, workspaceKind: 'virtual_desktop' }
        let currentWsKind = 'web'
        const reconnectRemoteWorkbench = {
          ...remoteWorkbench,
          getWorkspace: async () => ({
            ok: true,
            value: {
              ok: true,
              workspace: {
                workspaceId: 'ws_demo',
                workspaceKind: currentWsKind,
                pendingWorkspaceKind: null,
                status: 'running',
                provisioned: true,
                cloudExecutionEnabled: true,
                allowedKinds: ['web', 'virtual_desktop'],
                autoEscalate: true,
                browserPoolEnabled: false,
                lockedByAdmin: false,
                virtualDesktopAvailable: true,
                quota: { webActive: 1, virtualDesktopActive: 0, virtualDesktopMaxActive: 5, totalActive: 1, totalMaxActive: 50 },
              },
            },
          }),
        }
        currentConnGen = { id: 1 }
        harness = makeManagedCtx({ remoteWorkbench: reconnectRemoteWorkbench })
        webExported.apply(harness.ctx)
        await new Promise((ok) => setTimeout(ok, 30))
        const mainPanel = harness.overlayRegs.find((r) => r.options.name === 'main')
        assert.ok(mainPanel !== undefined, 'main workbench panel must mount in managed web reconnect test')
        const wbStore = mainPanel.options.inject().hooks.workbench
        assert.equal(wbStore.getSnapshot().workspaceSummary?.workspaceKind, 'web', 'initial workspaceSummary must be web')
        currentWsKind = 'virtual_desktop'
        currentConnGen = { id: 2 }
        harness.emitConnectionReset()
        await new Promise((ok) => setTimeout(ok, 30))
        assert.equal(wbStore.getSnapshot().workspaceSummary?.workspaceKind, 'virtual_desktop', 'connection/reset must refresh workspaceSummary to virtual_desktop')
        harness.disposeAll()
        console.log('✓ webManaged /app/ in-page workspace transition, reconnect(), sleeping wake, error/retry, release-change fallback, connection/reset workbench refresh, and session restore verified')

        // 10. Built workbench client bundle Web document title & favicon runtime brand sync (end-to-end via apply() in isolated VM, no globalThis mutation).
        {
          const headChildren = []
          const headObservers = []
          const titleObservers = []
          const makeEl = (tagName) => {
            const attrs = new Map()
            const el = {
              tagName: tagName.toUpperCase(),
              parentNode: null,
              getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
              setAttribute: (k, v) => { attrs.set(k, String(v)) },
              removeAttribute: (k) => { attrs.delete(k) },
              remove: () => {
                const idx = headChildren.indexOf(el)
                if (idx >= 0) headChildren.splice(idx, 1)
                el.parentNode = null
              },
            }
            return el
          }
          const titleEl = makeEl('title')
          const serverIcon = makeEl('link')
          serverIcon.setAttribute('rel', 'icon')
          serverIcon.setAttribute('href', '/console/logo.svg')
          serverIcon.setAttribute('type', 'image/svg+xml')
          serverIcon.setAttribute('data-dsmatrix-favicon', '1')
          const strayIcon = makeEl('link')
          strayIcon.setAttribute('rel', 'icon')
          strayIcon.setAttribute('href', '/favicon.svg')

          const fakeHead = {
            appendChild: (el) => {
              if (!headChildren.includes(el)) headChildren.push(el)
              el.parentNode = fakeHead
              for (const obs of headObservers) obs.trigger([{ target: fakeHead, addedNodes: [el], removedNodes: [] }])
              return el
            },
            querySelector: (selector) => {
              if (selector === 'title') return headChildren.find((el) => el.tagName === 'TITLE') ?? null
              return null
            },
            querySelectorAll: (selector) => {
              if (selector !== 'link[rel~="icon"]') return []
              return headChildren.filter((el) => el.tagName === 'LINK' && String(el.getAttribute('rel') ?? '').split(/\s+/u).includes('icon'))
            },
          }
          fakeHead.appendChild(titleEl)
          fakeHead.appendChild(serverIcon)
          fakeHead.appendChild(strayIcon)

          let titleVal = 'DSH 本地构建'
          const brandDoc = {
            head: fakeHead,
            documentElement: { lang: 'zh-CN' },
            createElement: (tag) => makeEl(tag),
            getElementById: (id) => headChildren.find((el) => el.id === id) ?? null,
            querySelector: () => null,
            get title() { return titleVal },
            set title(next) {
              titleVal = String(next)
              for (const obs of titleObservers) obs.trigger([{ target: titleEl, addedNodes: [], removedNodes: [] }])
            },
          }
          class SandboxMutationObserver {
            constructor(cb) {
              this.cb = cb
              this.active = false
            }
            observe(target) {
              this.active = true
              if (target === titleEl) titleObservers.push(this)
              else headObservers.push(this)
            }
            disconnect() {
              this.active = false
            }
            trigger(records) {
              if (this.active) this.cb(records)
            }
          }

          let brandLoadedModule
          const brandWindow = {
            __ModuleLoader__: { load: (entry) => { brandLoadedModule = entry } },
            document: brandDoc,
            location: { href: 'http://127.0.0.1:8080/console/', origin: 'http://127.0.0.1:8080', pathname: '/console/', search: '' },
          }
          vm.runInNewContext(clientBundle, {
            window: brandWindow,
            globalThis: brandWindow,
            document: brandDoc,
            MutationObserver: SandboxMutationObserver,
            URL,
            setTimeout,
            clearTimeout,
            AbortController,
          })
          const brandExported = brandLoadedModule.factory((id) => {
            if (id === 'react') return { useState: (init) => [typeof init === 'function' ? init() : init, () => {}], useEffect: () => {}, useRef: () => ({ current: null }), useMemo: (fn) => fn(), useCallback: (fn) => fn, useSyncExternalStore: (sub, get) => get(), createElement: jsxStub, Fragment: 'Fragment' }
            if (id === 'react/jsx-runtime') return { jsx: jsxStub, jsxs: jsxStub, Fragment: 'Fragment' }
            return {}
          })

          const currentRemoteStatus = {
            enterprise: {
              mode: 'server',
              branding: {
                appName: '迪思矩阵科技有限公司',
                logoSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#2563eb"/></svg>',
              },
            },
          }
          let statusResolve
          const statusGate = new Promise((r) => { statusResolve = r })
          const brandDisposers = []
          const brandRegs = []
          const brandRemoteWb = {
            ...remoteWorkbench,
            getStatus: async () => {
              await statusGate
              return { ok: true, value: currentRemoteStatus }
            },
          }
          const brandCtx = {
            effect: (fn) => {
              const c = fn()
              if (typeof c === 'function') brandDisposers.push(c)
              return () => {}
            },
            on: () => () => {},
            locale: { register: () => () => {}, bind: () => (k) => k, getSnapshot: () => ({ active: 'zh', revision: 1 }), subscribe: () => () => {} },
            layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanel: null }), subscribe: () => () => {} } },
            slots: {
              inject: (_k, cb) => cb(),
              register: (options, component) => {
                brandRegs.push({ options, component })
                return () => {}
              },
            },
            inject: (deps, cb) => {
              if (deps.includes('remote')) {
                const sub = { ...brandCtx, remote: { workbench: brandRemoteWb } }
                const cleanup = cb(sub)
                if (typeof cleanup === 'function') brandDisposers.push(cleanup)
              }
            },
          }

          brandExported.apply(brandCtx)
          // Before status resolves: title rewritten to DSMatrix, server-injected favicon preserved without flickering to default, stray icon stripped.
          assert.equal(brandDoc.title, 'DSMatrix', 'initial DSH 本地构建 title must be rewritten to DSMatrix')
          let activeIcons = fakeHead.querySelectorAll('link[rel~="icon"]')
          assert.equal(activeIcons.length, 1, 'stray upstream favicon must be stripped')
          assert.equal(activeIcons[0], serverIcon, 'server-injected data-dsmatrix-favicon node must be adopted')
          assert.equal(activeIcons[0].getAttribute('href'), '/console/logo.svg', 'server-injected favicon must not be overwritten before status resolves')

          // Resolve enterprise status: title & SVG favicon update dynamically.
          statusResolve()
          await new Promise((r) => setTimeout(r, 30))
          assert.equal(brandDoc.title, '迪思矩阵科技有限公司')
          activeIcons = fakeHead.querySelectorAll('link[rel~="icon"]')
          assert.equal(activeIcons.length, 1)
          assert.ok(String(activeIcons[0].getAttribute('href') ?? '').startsWith('data:image/svg+xml;charset=utf-8,'))
          assert.equal(activeIcons[0].getAttribute('type'), 'image/svg+xml')

          // Upstream DocumentTitle updates session title, including titles starting with DSMatrix/brand name.
          brandDoc.title = 'DSMatrix 部署手册 — DSH 本地构建'
          assert.equal(brandDoc.title, 'DSMatrix 部署手册 — 迪思矩阵科技有限公司')

          // Non-DSH custom title stays untouched.
          brandDoc.title = 'Custom Standalone Page'
          assert.equal(brandDoc.title, 'Custom Standalone Page')

          // Switching branding to raster PNG clears type="image/svg+xml"; clearing appName/logoSvg or switching to personal restores DSMatrix defaults.
          const brandMainReg = brandRegs.find((r) => r.options.name === 'main')
          assert.ok(brandMainReg !== undefined, 'brand test must capture main slot registration')
          const brandWbStore = brandMainReg.options.inject().hooks.workbench
          const pngLogoUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='
          brandWbStore.patch({
            status: {
              ...currentRemoteStatus,
              enterprise: { mode: 'server', branding: { appName: '迪思矩阵科技有限公司', logoSvg: pngLogoUrl } },
            },
          })
          activeIcons = fakeHead.querySelectorAll('link[rel~="icon"]')
          assert.equal(activeIcons.length, 1)
          assert.equal(activeIcons[0].getAttribute('href'), pngLogoUrl, 'PNG logo data URL must be applied as favicon href')
          assert.equal(activeIcons[0].getAttribute('type'), null, 'PNG favicon must remove type="image/svg+xml"')

          brandDoc.title = '周报汇总 — 迪思矩阵科技有限公司'
          brandWbStore.patch({
            status: {
              ...currentRemoteStatus,
              enterprise: { mode: 'server', branding: { appName: '', logoSvg: '' } },
            },
          })
          assert.equal(brandDoc.title, '周报汇总 — DSMatrix', 'clearing custom appName must restore DSMatrix suffix')
          activeIcons = fakeHead.querySelectorAll('link[rel~="icon"]')
          assert.equal(activeIcons.length, 1)
          assert.ok(String(activeIcons[0].getAttribute('href') ?? '').startsWith('data:image/svg+xml;charset=utf-8,'), 'clearing logoSvg must restore default DSMatrix SVG favicon')
          assert.equal(activeIcons[0].getAttribute('type'), 'image/svg+xml')

          brandWbStore.patch({ status: currentRemoteStatus })
          assert.equal(brandDoc.title, '周报汇总 — 迪思矩阵科技有限公司')
          brandWbStore.patch({
            status: {
              ...currentRemoteStatus,
              enterprise: { mode: 'personal' },
            },
          })
          assert.equal(brandDoc.title, '周报汇总 — DSMatrix', 'switching to personal mode must restore DSMatrix title')
          activeIcons = fakeHead.querySelectorAll('link[rel~="icon"]')
          assert.ok(String(activeIcons[0].getAttribute('href') ?? '').startsWith('data:image/svg+xml;charset=utf-8,'), 'switching to personal mode must restore default DSMatrix SVG favicon')
          assert.equal(activeIcons[0].getAttribute('type'), 'image/svg+xml')

          // Re-injecting an unmanaged upstream icon triggers headObserver cleanup.
          const reinjected = makeEl('link')
          reinjected.setAttribute('rel', 'icon')
          reinjected.setAttribute('href', '/favicon-dark.svg')
          fakeHead.appendChild(reinjected)
          assert.equal(fakeHead.querySelectorAll('link[rel~="icon"]').length, 1, 're-injected unmanaged icon must be stripped by MutationObserver')

          // Dispose restores server-injected icon attributes (does not delete it) and stops rewriting titles.
          for (const d of brandDisposers.splice(0).reverse()) d()
          assert.equal(serverIcon.parentNode, fakeHead, 'dispose must preserve server-injected favicon node')
          assert.equal(serverIcon.getAttribute('href'), '/console/logo.svg', 'dispose must restore server-injected favicon href')
          brandDoc.title = 'DSH 本地构建'
          assert.equal(brandDoc.title, 'DSH 本地构建', 'disposed brand sync must stop rewriting titles')
          console.log('✓ built workbench bundle Web document title & favicon runtime brand sync verified end-to-end')
        }

        await runWebBrandAndConcurrencyChecks({ jsxStub, remoteWorkbench, webExported })
      } finally {
        webWindow.sessionStorage = prevSessionStorage
      }
    } finally {
      webWindow.location = prevWebLocation
      webWindow.fetch = prevWebFetch
    }
  }
}
