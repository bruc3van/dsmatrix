import assert from 'node:assert/strict'
import vm from 'node:vm'
import { clientBundle } from './harness.mjs'

export async function runWebBrandAndConcurrencyChecks({ jsxStub, remoteWorkbench, webExported }) {
  // 11. Organization name fallback & server-injected brand meta tag preservation.
  {
    const headChildren = []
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
    const brandMeta = makeEl('meta')
    brandMeta.setAttribute('name', 'dsmatrix-brand-name')
    brandMeta.setAttribute('content', '迪思矩阵科技有限公司')
    const revMeta = makeEl('meta')
    revMeta.setAttribute('name', 'dsmatrix-brand-revision')
    revMeta.setAttribute('content', '2')
    const fakeHead = {
      appendChild: (el) => { headChildren.push(el); el.parentNode = fakeHead; return el },
      querySelector: (sel) => {
        if (sel === 'meta[name="dsmatrix-brand-name"]') {
          return headChildren.find((el) => el.tagName === 'META' && el.getAttribute('name') === 'dsmatrix-brand-name') ?? null
        }
        if (sel === 'meta[name="dsmatrix-brand-revision"]') {
          return headChildren.find((el) => el.tagName === 'META' && el.getAttribute('name') === 'dsmatrix-brand-revision') ?? null
        }
        return null
      },
      querySelectorAll: (sel) => (sel === 'link[rel~="icon"]' ? headChildren.filter((el) => el.tagName === 'LINK') : []),
    }
    fakeHead.appendChild(brandMeta)
    fakeHead.appendChild(revMeta)
    let metaTitle = 'DSH 本地构建'
    const metaDoc = {
      head: fakeHead,
      documentElement: { lang: 'zh-CN' },
      createElement: (tag) => makeEl(tag),
      getElementById: () => null,
      querySelector: () => null,
      get title() { return metaTitle },
      set title(v) { metaTitle = String(v) },
    }
    let metaMod
    const metaWindow = {
      __ModuleLoader__: { load: (entry) => { metaMod = entry } },
      document: metaDoc,
      location: { href: 'http://127.0.0.1:8080/app/ws-1/', origin: 'http://127.0.0.1:8080', pathname: '/app/ws-1/', search: '' },
    }
    vm.runInNewContext(clientBundle, {
      window: metaWindow,
      globalThis: metaWindow,
      document: metaDoc,
      URL,
      setTimeout,
      clearTimeout,
      AbortController,
    })
    const metaExported = metaMod.factory((id) => {
      if (id === 'react') return { useState: (init) => [typeof init === 'function' ? init() : init, () => {}], useEffect: () => {}, useRef: () => ({ current: null }), useMemo: (fn) => fn(), useCallback: (fn) => fn, useSyncExternalStore: (sub, get) => get(), createElement: jsxStub, Fragment: 'Fragment' }
      if (id === 'react/jsx-runtime') return { jsx: jsxStub, jsxs: jsxStub, Fragment: 'Fragment' }
      return {}
    })
    let metaStatusResolve
    const metaStatusGate = new Promise((r) => { metaStatusResolve = r })
    const metaRegs = []
    const metaDisposers = []
    const metaCtx = {
      effect: (fn) => { const c = fn(); if (typeof c === 'function') metaDisposers.push(c); return () => {} },
      on: () => () => {},
      locale: { register: () => () => {}, bind: () => (k) => k, getSnapshot: () => ({ active: 'zh', revision: 1 }), subscribe: () => () => {} },
      layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanel: null }), subscribe: () => () => {} } },
      slots: { inject: (_k, cb) => cb(), register: (options, component) => { metaRegs.push({ options, component }); return () => {} } },
      inject: (deps, cb) => {
        if (deps.includes('remote')) {
          const cleanup = cb({
            ...metaCtx,
            remote: {
              workbench: {
                ...remoteWorkbench,
                getStatus: async () => {
                  await metaStatusGate
                  return { ok: true, value: { enterprise: { mode: 'server', revision: 1, organization: 'My Organisation' } } }
                },
              },
            },
          })
          if (typeof cleanup === 'function') metaDisposers.push(cleanup)
        }
      },
    }
    metaExported.apply(metaCtx)
    assert.equal(metaDoc.title, '迪思矩阵科技有限公司', 'meta brand tag must be adopted before getStatus resolves')
    metaStatusResolve()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(metaDoc.title, '迪思矩阵科技有限公司', 'stale initial getStatus must not overwrite server-injected meta brand')
    const metaMain = metaRegs.find((r) => r.options.name === 'main')
    assert.ok(metaMain !== undefined)
    const metaStore = metaMain.options.inject().hooks.workbench
    metaStore.patch({ sidebarPinned: true })
    assert.equal(metaDoc.title, '迪思矩阵科技有限公司', 'unrelated store patch must keep server-injected meta brand')
    metaStore.patch({ status: { enterprise: { mode: 'server', revision: 2, organization: 'My Organisation' } } })
    assert.equal(metaDoc.title, '迪思矩阵科技有限公司', 'status at same revision as server meta must preserve server brand')
    metaStore.patch({ status: { enterprise: { mode: 'server', revision: 3, organization: 'My Organisation' } } })
    assert.equal(metaDoc.title, 'DSMatrix', 'status strictly newer than meta revision must override server meta and reset to DSMatrix')
    metaStore.patch({ status: { enterprise: { mode: 'server', revision: 4, organization: '迪思矩阵科技有限公司' } } })
    assert.equal(metaDoc.title, '迪思矩阵科技有限公司', 'updated organization without appName must set document title')
    metaStore.patch({ status: { enterprise: { mode: 'server', revision: 5, organization: '迪思矩阵科技有限公司', branding: { appName: '矩阵工作台' } } } })
    assert.equal(metaDoc.title, '矩阵工作台', 'custom branding.appName must override organization name')
    metaStore.patch({ status: { enterprise: { mode: 'server', revision: 6, organization: 'My Organisation' } } })
    assert.equal(metaDoc.title, 'DSMatrix', 'default My Organisation without appName must fall back to DSMatrix')
    for (const d of metaDisposers.splice(0).reverse()) d()
    console.log('✓ organization name fallback and server meta brand preservation verified')
  }

  // 12. Web remote workbench bridge caps concurrent background read RPCs at 2 while keeping getStatus unthrottled.
  {
    let inFlightReads = 0
    let peakInFlightReads = 0
    const deferredReads = []
    const makeSlowRead = (value) => () => new Promise((resolve) => {
      inFlightReads += 1
      peakInFlightReads = Math.max(peakInFlightReads, inFlightReads)
      deferredReads.push(() => {
        inFlightReads -= 1
        resolve({ ok: true, value })
      })
    })
    const slowRemoteWb = {
      getStatus: async () => ({
        ok: true,
        value: {
          mode: 'enterprise',
          runtimeEnvironment: 'web_managed',
          targetUrl: 'https://dsmatrix.example/app/ws-cap/',
          enterprise: { mode: 'server', organization: '迪思矩阵科技有限公司', user: 'alice@dsmatrix.example', revision: 1, webManaged: true, problems: [] },
        },
      }),
      getSkills: makeSlowRead({ ok: true, skills: [] }),
      listSkillSubmissions: makeSlowRead({ ok: true, submissions: [] }),
      getMcps: makeSlowRead({ ok: true, mcps: [] }),
      getPlugins: makeSlowRead({ ok: true, plugins: [] }),
      getQuotas: makeSlowRead({ ok: true, timeZone: 'Asia/Shanghai', quotas: [] }),
      getAccount: makeSlowRead({ ok: true, account: null }),
      listSessions: makeSlowRead({ ok: true, sessions: [] }),
      getPreferences: makeSlowRead({ ok: true, preferences: {} }),
      listComputerNodes: makeSlowRead({ ok: true, nodes: [] }),
      getWorkspace: makeSlowRead({ ok: true, workspace: null }),
      getPersonalIm: makeSlowRead({ ok: true, im: null }),
      listSchedules: makeSlowRead({ ok: true, schedules: [], ownedServiceJobs: [] }),
      listRuns: makeSlowRead({ ok: true, runs: [], ownedServiceRuns: [] }),
      listApprovals: makeSlowRead({ ok: true, approvals: [] }),
      enterpriseAction: async () => ({ ok: true, value: { ok: false, error: 'web_managed_locked' } }),
      getSecurityState: async () => ({ ok: true, value: { enterprise: true, locked: true } }),
    }
    const capDisposers = []
    let capMounted = false
    const capCtx = {
      effect: (fn) => { const c = fn(); if (typeof c === 'function') capDisposers.push(c); return () => {} },
      on: () => () => {},
      locale: { register: () => () => {}, bind: () => (k) => k, getSnapshot: () => ({ active: 'zh', revision: 1 }), subscribe: () => () => {} },
      layout: { selectPanel: () => {}, panelInfo: { getSnapshot: () => ({ activePanel: null }), subscribe: () => () => {} } },
      slots: { inject: (_k, cb) => cb(), register: () => () => {} },
      inject: (deps, cb) => {
        if (deps.includes('remote')) {
          const cleanup = cb({ ...capCtx, remote: { workbench: slowRemoteWb } })
          if (typeof cleanup === 'function') capDisposers.push(cleanup)
          capMounted = true
        }
      },
    }
    webExported.apply(capCtx)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(capMounted, true)
    assert.ok(inFlightReads > 0 && inFlightReads <= 2, `initial web workbench reads must be capped at 2, got ${String(inFlightReads)}`)
    let safety = 0
    let drained = 0
    while (deferredReads.length > 0 && safety < 50) {
      safety += 1
      const releaseBatch = deferredReads.splice(0, deferredReads.length)
      drained += releaseBatch.length
      for (const fn of releaseBatch) fn()
      await new Promise((r) => setTimeout(r, 5))
      assert.ok(inFlightReads <= 2, `concurrent web workbench reads exceeded 2: ${String(inFlightReads)}`)
    }
    assert.ok(drained >= 10, `expected all background read RPCs to drain, drained ${String(drained)}`)
    assert.equal(peakInFlightReads, 2, `peak concurrent web workbench reads must equal 2, got ${String(peakInFlightReads)}`)
    for (const d of capDisposers.splice(0).reverse()) d()

    // 13. Priority queue: high-priority interactive reads jump ahead of queued normal background reads while keeping peak <= 2.
    {
      const { createConcurrencyLimiter } = await import('../../../src/workbench-plugin/client/bridge.ts')
      const limiter = createConcurrencyLimiter(2)
      const startedOrder = []
      const release = []
      const hold = (label, priority) => limiter(() => new Promise((resolve) => {
        startedOrder.push(label)
        release.push(() => resolve(label))
      }), priority)
      const p1 = hold('n1', 'normal')
      const p2 = hold('n2', 'normal')
      const p3 = hold('n3', 'normal')
      const p4 = hold('h1', 'high')
      assert.deepEqual(startedOrder, ['n1', 'n2'], 'first two tasks start immediately')
      release.shift()()
      await p1
      await Promise.resolve()
      assert.deepEqual(startedOrder, ['n1', 'n2', 'h1'], 'high-priority task must dequeue ahead of queued normal task')
      release.shift()()
      await p2
      await Promise.resolve()
      assert.deepEqual(startedOrder, ['n1', 'n2', 'h1', 'n3'])
      while (release.length > 0) release.shift()()
      await Promise.all([p3, p4])
    }
    console.log('✓ web remote workbench bridge concurrency cap (<=2) and priority queue verified')
  }
}
