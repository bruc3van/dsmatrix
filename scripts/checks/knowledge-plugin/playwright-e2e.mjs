import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { build } from 'esbuild'
import { _electron as electron } from 'playwright-core'
import { sanitizedElectronEnv } from '../../lib/electron-env.mjs'
import { root, work } from './harness.mjs'

export async function runPlaywrightE2ePhase(_ctx) {
  {
    const uiThemeDir = join(root, 'upstream', 'deepseek-harness', 'packages', 'client', 'ui-theme', 'src', 'styles')
    const themeCss = ['base.css', 'design-platform.css', 'corner-shape.css', 'focus.css', 'scrollbar.css']
      .map(name => readFileSync(join(uiThemeDir, name), 'utf8'))
      .join('\n')
    const sessionPanelCss = readFileSync(
      join(root, 'upstream', 'deepseek-harness', 'packages', 'client', 'ui-session-panel', 'src', 'client', 'SessionPanel.module.css'),
      'utf8',
    )
    const upstreamReq = createRequire(join(root, 'upstream', 'deepseek-harness', 'packages', 'client', 'ui-primitives', 'package.json'))
    const reactEntry = upstreamReq.resolve('react')
    const reactDomEntry = upstreamReq.resolve('react-dom')
    const reactDomClientEntry = upstreamReq.resolve('react-dom/client')
    const reactJsxRuntimeEntry = upstreamReq.resolve('react/jsx-runtime')
    const uiBundleOut = join(work, 'kb-ui-harness.js')
    await build({
      stdin: {
        contents: `
          import React, { useMemo } from 'react'
          import { createRoot } from 'react-dom/client'
          import { Context as CordisContext, Service as CordisService } from './upstream/deepseek-harness/vendor/cordis/lib/index.js'
          import { AttachModal } from './packages/knowledge-plugin/src/client/components/AttachModal.tsx'
          import { AttachPicker } from './packages/knowledge-plugin/src/client/components/AttachPicker.tsx'
          import { KnowledgePanel } from './packages/knowledge-plugin/src/client/components/KnowledgePanel.tsx'
          import { SessionKnowledgeSection, SessionKnowledgeSectionActions } from './packages/knowledge-plugin/src/client/components/SessionKnowledgeSection.tsx'
          import { ensureStyles } from './packages/knowledge-plugin/src/client/styles.ts'
          import { KnowledgeClientStore } from './packages/knowledge-plugin/src/client/store.ts'
          import { zh } from './packages/knowledge-plugin/src/client/locales.ts'

          ensureStyles()
          const spaces = [
            {
              id: 'sp-1',
              slug: 'product-c1',
              name: '产品材料',
              spaceType: 'project',
              isManager: true,
              permission: 'maintain',
              syncPolicy: 'auto',
              subscribed: true,
              status: 'synced',
              fileCount: 4,
              totalBytes: 68000000,
              syncedFiles: 4,
            },
            {
              id: 'sp-2',
              slug: 'specs',
              name: '研发规范',
              permission: 'read',
              syncPolicy: 'auto',
              subscribed: true,
              allowContributions: false,
              maintainPrefixes: ['backend'],
              status: 'synced',
              fileCount: 55,
              totalBytes: 1200000,
              syncedFiles: 55,
            },
            {
              id: 'sp-3',
              slug: 'single-acl',
              name: '单文件授权',
              permission: 'read',
              syncPolicy: 'auto',
              subscribed: true,
              allowContributions: false,
              maintainPrefixes: ['reports/spec.md'],
              status: 'synced',
              fileCount: 1,
              totalBytes: 256,
              syncedFiles: 1,
            },
            {
              id: 'sp-4',
              slug: 'opt-cloud',
              name: '云端可选库',
              permission: 'read',
              syncPolicy: 'optional',
              subscribed: false,
              allowContributions: false,
              status: 'idle',
              fileCount: 0,
              totalBytes: 0,
              syncedFiles: 0,
            },
          ]
          const noiseEntries = Array.from({ length: 55 }, (_, idx) => ({
            kind: 'file',
            id: 'd-noise-' + idx,
            spaceId: 'sp-2',
            slug: 'specs',
            relPath: 'backend/spec-45652-' + idx + '.md',
            absPath: '/kb/specs/backend/spec-45652-' + idx + '.md',
            name: 'spec-45652-' + idx + '.md',
            sizeBytes: 1024,
          }))
          const tree = {
            'sp-1:': [
              { kind: 'directory', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标', absPath: '/kb/product-c1/国标', name: '国标', sizeBytes: 0 },
              { kind: 'file', id: 'd-wp', spaceId: 'sp-1', slug: 'product-c1', relPath: '产品白皮书.pdf', absPath: '/kb/product-c1/产品白皮书.pdf', name: '产品白皮书.pdf', sizeBytes: 2457600 },
            ],
            'sp-1:国标': [
              { kind: 'file', id: 'd-1', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf', absPath: '/kb/product-c1/国标/1.pdf', name: 'GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf', sizeBytes: 15400000 },
              { kind: 'file', id: 'd-2', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45652-2025《网络安全技术 生成式人工智能预训练和优化训练数据安全规范》.pdf', absPath: '/kb/product-c1/国标/2.pdf', name: 'GBT 45652-2025《网络安全技术 生成式人工智能预训练和优化训练数据安全规范》.pdf', sizeBytes: 560000 },
              { kind: 'file', id: 'd-3', spaceId: 'sp-1', slug: 'product-c1', relPath: '国标/GBT 45654-2025《网络安全技术 生成式人工智能服务安全基本要求》.pdf', absPath: '/kb/product-c1/国标/3.pdf', name: 'GBT 45654-2025《网络安全技术 生成式人工智能服务安全基本要求》.pdf', sizeBytes: 38800000 },
            ],
            'sp-2:': [
              { kind: 'directory', spaceId: 'sp-2', slug: 'specs', relPath: 'backend', absPath: '/kb/specs/backend', name: 'backend', sizeBytes: 0 },
            ],
            'sp-2:backend': noiseEntries.slice(0, 5),
            'sp-3:': [
              { kind: 'directory', spaceId: 'sp-3', slug: 'single-acl', relPath: 'reports', absPath: '/kb/single-acl/reports', name: 'reports', sizeBytes: 0 },
            ],
            'sp-3:reports': [
              { kind: 'file', id: 'd-single', spaceId: 'sp-3', slug: 'single-acl', relPath: 'reports/spec.md', absPath: '/kb/single-acl/reports/spec.md', name: 'spec.md', sizeBytes: 256 },
            ],
          }
          const db = { workspace: new Map(), session: new Map() }
          const dedupe = (items) => {
            const seen = new Map()
            for (const item of items) seen.set(item.spaceId + '\\0' + item.kind + '\\0' + item.relPath, item)
            return [...seen.values()]
          }
          const t = (key, params) => {
            let text = zh[key] ?? key
            if (params) {
              for (const [k, v] of Object.entries(params)) text = text.replaceAll('{' + k + '}', String(v))
            }
            return text
          }
          const snapshot = {
            enabled: true,
            knowledgeDir: '/kb',
            syncing: false,
            spaces,
            creationPolicy: {
              enabled: true,
              allowedSpaceTypes: ['project'],
              crossDeptAllowed: false,
              maxSpacesPerCreator: 10,
              createdCount: 1,
            },
            updatedAt: 1,
          }
          const rpcCounts = {
            listEntries: 0,
            listSpaceDocuments: 0,
            searchFiles: 0,
            abortUpload: 0,
            setFolderSharers: 0,
            getOrgPicker: 0,
            createSpace: 0,
            updateSpace: 0,
            archiveSpace: 0,
            updateSpaceMembers: 0,
          }
          window.__kbRpcCounts = rpcCounts
          window.__kbLastSharersPayload = null
          window.__kbLastCreateSpacePayload = null
          window.__kbLastUpdateMembersPayload = null
          window.__kbLastUpdateSpacePayload = null
          let failNextSetSharers = true
          let failNextListMembers = false
          const snapshotListeners = new Set()
          const pushSnapshot = (nextSnap) => {
            Object.assign(snapshot, nextSnap, { updatedAt: snapshot.updatedAt + 1 })
            for (const notify of snapshotListeners) notify({ ...snapshot })
          }
          window.__kbFailNextListMembers = () => { failNextListMembers = true }
          window.__kbSetMaxSpaces = (max) => {
            pushSnapshot({ creationPolicy: { ...snapshot.creationPolicy, maxSpacesPerCreator: max } })
          }
          let folderPermsState = [
            { id: 'fp-stale', pathPrefix: '国标', targetType: 'user', targetId: 'u-removed', permission: 'maintain' },
            { id: 'fp-promoted', pathPrefix: '国标', targetType: 'user', targetId: 'u-mnt', permission: 'maintain' },
          ]
          let spaceMembersFixture = [
            { id: 'u-mgr', name: '王五', email: 'wang@test.local', departmentId: 'd-1', departmentName: '产品部', spacePermission: 'manage' },
            { id: 'u-mnt', name: '李四', email: 'li@test.local', departmentId: 'd-1', departmentName: '产品部', spacePermission: 'maintain' },
            { id: 'u-mem', name: '张三', email: 'zhang@test.local', departmentId: 'd-2', departmentName: '研发部', spacePermission: 'read' },
          ]
          const orgPickerFixture = {
            departments: [
              { id: 'd-1', name: '产品部', parentId: null },
              { id: 'd-2', name: '研发部', parentId: null },
            ],
            users: [
              { id: 'u-mnt', name: '李四', email: 'li@test.local', departmentId: 'd-1' },
              { id: 'u-mem', name: '张三', email: 'zhang@test.local', departmentId: 'd-2' },
              { id: 'u-new', name: '赵六', email: 'zhao@test.local', departmentId: 'd-1' },
            ],
            crossDeptAllowed: false,
          }
          const remote = {
            getSnapshot: async () => ({ ok: true, value: { ...snapshot } }),
            watch: async function* (signal) {
              yield { ...snapshot }
              while (!signal?.aborted) {
                const next = await new Promise((resolveFn) => {
                  const onUpdate = (val) => {
                    snapshotListeners.delete(onUpdate)
                    resolveFn(val)
                  }
                  snapshotListeners.add(onUpdate)
                  signal?.addEventListener('abort', () => {
                    snapshotListeners.delete(onUpdate)
                    resolveFn(null)
                  }, { once: true })
                })
                if (next !== null) yield next
              }
            },
            listEntries: async (spaceId, prefix = '') => {
              rpcCounts.listEntries += 1
              return { ok: true, value: tree[spaceId + ':' + prefix] ?? [] }
            },
            listSpaceDocuments: async (spaceId) => {
              rpcCounts.listSpaceDocuments += 1
              return {
                ok: true,
                value: spaceId === 'sp-3'
                  ? [{ id: 'd-single', relPath: 'reports/spec.md', title: 'spec.md', mimeType: 'text/markdown', sizeBytes: 256, version: 1 }]
                  : [],
              }
            },
            listSubmissions: async () => ({ ok: true, value: [] }),
            listSpaceMembers: async () => {
              if (failNextListMembers) {
                failNextListMembers = false
                return { ok: false, error: { code: 'kb_load_fail', message: '成员加载失败' } }
              }
              return { ok: true, value: spaceMembersFixture }
            },
            listFolderPermissions: async () => ({ ok: true, value: folderPermsState }),
            setFolderSharers: async (spaceId, pathPrefix, userIds) => {
              rpcCounts.setFolderSharers += 1
              window.__kbLastSharersPayload = { spaceId, pathPrefix, userIds: [...userIds] }
              if (failNextSetSharers) {
                failNextSetSharers = false
                return { ok: false, error: { code: 'kb_save_conflict', message: '目录分享人保存冲突' } }
              }
              folderPermsState = [
                ...folderPermsState.filter(p => p.pathPrefix !== pathPrefix),
                ...userIds.map((uid, idx) => ({
                  id: 'fp-' + idx,
                  pathPrefix,
                  targetType: 'user',
                  targetId: uid,
                  permission: 'maintain',
                })),
              ]
              return { ok: true, value: { ok: true } }
            },
            getOrgPicker: async () => {
              rpcCounts.getOrgPicker += 1
              return { ok: true, value: orgPickerFixture }
            },
            createSpace: async (payload) => {
              rpcCounts.createSpace += 1
              window.__kbLastCreateSpacePayload = payload
              const created = {
                id: 'sp-created',
                slug: payload.slug,
                name: payload.name,
                description: payload.description,
                spaceType: 'project',
                isManager: true,
                permission: 'maintain',
                syncPolicy: payload.syncPolicy ?? 'auto',
                subscribed: true,
                allowContributions: payload.allowContributions !== false,
                status: 'synced',
                fileCount: 0,
                totalBytes: 0,
                syncedFiles: 0,
              }
              tree['sp-created:'] = []
              pushSnapshot({
                spaces: [...snapshot.spaces, created],
                creationPolicy: { ...snapshot.creationPolicy, createdCount: snapshot.creationPolicy.createdCount + 1 },
              })
              return { ok: true, value: { space: created, snapshot: { ...snapshot } } }
            },
            updateSpace: async (spaceId, patch) => {
              rpcCounts.updateSpace += 1
              window.__kbLastUpdateSpacePayload = { spaceId, patch }
              const nextSpaces = snapshot.spaces.map(s => (s.id === spaceId ? {
                ...s,
                ...(patch.name !== undefined ? { name: patch.name } : {}),
                ...(patch.description !== undefined ? { description: patch.description ?? undefined } : {}),
                ...(patch.syncPolicy !== undefined ? { syncPolicy: patch.syncPolicy } : {}),
                ...(patch.allowContributions !== undefined ? { allowContributions: patch.allowContributions } : {}),
              } : s))
              pushSnapshot({ spaces: nextSpaces })
              const updated = nextSpaces.find(s => s.id === spaceId)
              return { ok: true, value: { space: updated, snapshot: { ...snapshot } } }
            },
            archiveSpace: async (spaceId) => {
              rpcCounts.archiveSpace += 1
              pushSnapshot({
                spaces: snapshot.spaces.filter(s => s.id !== spaceId),
                creationPolicy: { ...snapshot.creationPolicy, createdCount: Math.max(0, snapshot.creationPolicy.createdCount - 1) },
              })
              return { ok: true, value: { ok: true, snapshot: { ...snapshot } } }
            },
            updateSpaceMembers: async (spaceId, members) => {
              rpcCounts.updateSpaceMembers += 1
              window.__kbLastUpdateMembersPayload = { spaceId, members }
              spaceMembersFixture = [
                spaceMembersFixture[0],
                ...members.map((m) => {
                  const u = orgPickerFixture.users.find(item => item.id === m.userId)
                  return {
                    id: m.userId,
                    name: u?.name ?? m.userId,
                    email: u?.email,
                    departmentId: u?.departmentId ?? null,
                    spacePermission: m.permission,
                  }
                }),
              ]
              return { ok: true, value: spaceMembersFixture }
            },
            abortUpload: async () => {
              rpcCounts.abortUpload += 1
              return { ok: true, value: true }
            },
            searchFiles: async (q, limit = 50, spaceId) => {
              rpcCounts.searchFiles += 1
              const ql = q.toLowerCase()
              const unsyncedCloudEntry = {
                kind: 'file',
                id: 'd-cloud-1',
                spaceId: 'sp-4',
                slug: 'opt-cloud',
                relPath: 'handbook/cloud-guide.md',
                absPath: '/kb/opt-cloud/handbook/cloud-guide.md',
                name: 'cloud-guide.md',
                sizeBytes: 512,
                snippet: 'CloudOnlySearchToken excerpt',
                synced: false,
              }
              const all = [...noiseEntries, ...tree['sp-1:'].filter(e => e.kind === 'file'), ...tree['sp-1:国标'], unsyncedCloudEntry]
              return {
                ok: true,
                value: all
                  .filter(e => (!spaceId || e.spaceId === spaceId) && (e.name.toLowerCase().includes(ql) || e.relPath.toLowerCase().includes(ql) || (e.snippet && e.snippet.toLowerCase().includes(ql))))
                  .slice(0, limit),
              }
            },
            getAttachments: async (sid, ws) => {
              const w = ws ? (db.workspace.get(ws) ?? []) : []
              const s = sid ? (db.session.get(sid) ?? []) : []
              return { ok: true, value: { workspace: w, session: s, effective: dedupe([...w, ...s]) } }
            },
            setAttachments: async (scope, key, items) => {
              const bucket = scope === 'workspace' ? db.workspace : db.session
              if (items.length === 0) bucket.delete(key)
              else bucket.set(key, items)
              return { ok: true, value: items }
            },
          }
          const rootCtx = new CordisContext()
          class RemoteSvc extends CordisService {
            constructor(c) {
              super(c, 'remote')
              this.$stream = (opts) => {
                const controller = new AbortController()
                return {
                  dispose() {
                    controller.abort()
                  },
                  async *[Symbol.asyncIterator]() {
                    const source = opts.open(controller.signal)
                    for await (const value of source) {
                      if (controller.signal.aborted) break
                      yield { value, accept() {} }
                    }
                  },
                }
              }
            }
          }
          class KnowledgeRemoteSvc extends CordisService {
            constructor(c) {
              super(c, 'remote:knowledge')
              Object.assign(this, remote)
            }
          }
          class SessionsSvc extends CordisService {
            constructor(c) {
              super(c, 'sessions')
              this.list = { getSnapshot: () => ({ ids: ['s-1'], byId: { 's-1': { cwd: '/repo/demo' } }, projectionsBySession: {} }) }
            }
          }
          class SidebarRightSvc extends CordisService {
            constructor(c) {
              super(c, 'sidebarRight')
              this.openResource = () => {}
              this.mounted = { getSnapshot: () => 's-1' }
            }
          }
          new RemoteSvc(rootCtx)
          new KnowledgeRemoteSvc(rootCtx)
          new SessionsSvc(rootCtx)
          new SidebarRightSvc(rootCtx)
          const ctx = rootCtx.extend({})
          window.__kbCordisProxyVerified = (ctx.remote.knowledge !== ctx.remote.knowledge) && (ctx.get('sidebarRight') !== ctx.get('sidebarRight'))
          const store = new KnowledgeClientStore(ctx)
          void store.start()
          function App() {
            const stableCtx = useMemo(() => ctx, [])
            return (
              <div className="host-layout">
                <div className="host-main">
                  <aside className="panel" data-session-panel="docked">
                    <section className="section" data-session-panel-section="environment">
                      <div className="head"><h2 className="titleHeading"><span className="title">环境</span></h2></div>
                      <div className="body"><div data-slot="env"><div data-session-panel-row=""><span data-row-part="body"><span data-row-part="content">demo</span></span></div></div></div>
                    </section>
                    <section className="section" data-session-panel-section="dsmatrix-knowledge">
                      <div className="head">
                        <h2 className="titleHeading"><span className="title">{t('section.title')}</span></h2>
                        <div className="actions"><div data-slot="actions"><SessionKnowledgeSectionActions sessionId="s-1" ctx={stableCtx} store={store} t={t} /></div></div>
                        <span className="grip" aria-hidden="true" data-session-panel-grip="">≡</span>
                      </div>
                      <div className="body">
                        <div data-slot="kb"><SessionKnowledgeSection sessionId="s-1" ctx={stableCtx} store={store} t={t} /></div>
                      </div>
                    </section>
                    <section className="section" data-session-panel-section="subagents">
                      <div className="head">
                        <h2 className="titleHeading"><span className="title">Subagents</span></h2>
                        <span className="grip" aria-hidden="true" data-session-panel-grip="">≡</span>
                      </div>
                      <div className="body">
                        <div data-session-panel-activities=""><div data-session-panel-row=""><span data-row-part="body"><span data-row-part="content">worker-1</span></span></div></div>
                      </div>
                    </section>
                  </aside>
                  <div className="composer-bar">
                    <div className="composer-tools">
                      <button type="button" className="composer-plus" aria-label="添加命令" onClick={() => store.openAttachModal('s-1')}>+</button>
                      <span className="composer-fake-pill">工作区内修改</span>
                      <AttachPicker sessionId="s-1" ctx={stableCtx} store={store} t={t} />
                    </div>
                  </div>
                </div>
                <div className="host-rightbar">
                  <KnowledgePanel sessionId="s-1" ctx={stableCtx} store={store} t={t} />
                </div>
                <AttachModal ctx={stableCtx} store={store} t={t} />
              </div>
            )
          }
          createRoot(document.getElementById('root')).render(<App />)
        `,
        resolveDir: root,
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      alias: {
        react: reactEntry,
        'react-dom': reactDomEntry,
        'react-dom/client': reactDomClientEntry,
        'react/jsx-runtime': reactJsxRuntimeEntry,
      },
      outfile: uiBundleOut,
      logLevel: 'silent',
    })
    const uiJs = readFileSync(uiBundleOut, 'utf8')
    const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>${themeCss}
${sessionPanelCss}
body { margin: 0; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); }
.host-layout { display: grid; grid-template-columns: minmax(0, 1fr) 360px; height: 100vh; width: 100vw; overflow: hidden; }
.host-main { position: relative; display: flex; flex-direction: column; justify-content: flex-end; padding: 20px; background: var(--dsw-alias-bg-base); }
.host-main .panel { position: absolute; top: 16px; right: 16px; width: 300px; max-height: calc(100vh - 160px); }
.host-rightbar { border-left: 0.5px solid var(--dsw-alias-border-l3); height: 100vh; overflow: hidden; background: var(--dsw-alias-bg-base); }
.composer-bar { border-radius: var(--dsw-radius-panel); background: var(--dsw-specific-input-major); box-shadow: var(--dsw-elevation-soft); padding: 44px 14px 10px; }
.composer-tools { display: flex; align-items: center; gap: 10px; container-type: inline-size; }
.composer-plus { width: 32px; height: 32px; border: 0; border-radius: 999px; corner-shape: round; background: var(--dsw-specific-selector); color: var(--dsw-alias-label-primary); font-size: 16px; cursor: pointer; }
.composer-fake-pill { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-secondary); padding: 4px 8px; }
</style></head><body><div id="root"></div><script>${uiJs}</script></body></html>`
    const uiServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    })
    await new Promise(resolveFn => uiServer.listen(0, '127.0.0.1', resolveFn))
    const uiPort = uiServer.address().port
    const mainScript = join(work, 'kb-ui-main.cjs')
    writeFileSync(mainScript, `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(work, 'kb-ui-chromium'))});
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1280, height: 800, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(${JSON.stringify(`http://127.0.0.1:${uiPort}/`)});
});
`)
    let uiBrowser
    try {
      const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
      uiBrowser = await electron.launch({
        args: headlessLinux ? ['--ozone-platform=headless', mainScript] : [mainScript],
        env: sanitizedElectronEnv({}),
        cwd: root,
      })
      const page = await uiBrowser.firstWindow()
      const pageErrors = []
      page.on('pageerror', err => pageErrors.push(err))

      const plusBtn = page.getByRole('button', { name: '添加命令' })
      await plusBtn.waitFor({ timeout: 20_000 })

      // Initial state: zero references -> NO button in input.left, NO rows in session panel
      assert.equal(await page.getByRole('button', { name: '附加企业知识库引用' }).count(), 0, 'input.left must render nothing when 0 references are attached')
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 0, 'session panel section must render no rows when empty')

      // Open modal via command menu entry -> select root -> expand 国标 -> uncheck 1 -> session scope add 产品白皮书.pdf -> apply
      await plusBtn.click()
      const dialog = page.getByRole('dialog', { name: '附加知识库引用' })
      await dialog.waitFor()
      const spaceCb = dialog.getByRole('checkbox', { name: '产品材料' })
      await spaceCb.waitFor()
      await spaceCb.check()
      await dialog.locator('[data-kb-node="space:sp-1"]').getByRole('button', { name: '展开' }).click()
      await dialog.locator('[data-kb-node="dir:sp-1:国标"]').getByRole('button', { name: '展开' }).click()
      const gb1Cb = dialog.getByRole('checkbox', { name: 'GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf' })
      await gb1Cb.waitFor()
      await gb1Cb.uncheck()
      await dialog.getByRole('tab', { name: /仅当前会话/ }).click()
      await dialog.getByRole('checkbox', { name: '产品白皮书.pdf' }).check()
      await dialog.getByRole('button', { name: '应用附加' }).click()
      await dialog.waitFor({ state: 'hidden' })

      // Active-state chip appears with deduped count 3, session panel shows 3 native rows + read-only count 3
      const activeChip = page.getByRole('button', { name: '附加企业知识库引用' })
      await activeChip.waitFor()
      assert.equal(await activeChip.locator('[data-kb-count]').textContent(), '3')
      await page.locator('[data-kb-panel-row]').nth(2).waitFor()
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 3)
      assert.equal(await page.locator('[data-kb-section-count]').textContent(), '3')

      // Verify hovering section header hides read-only .actions in multi-section panel while bottom manage row stays visible & clickable
      const kbSection = page.locator('[data-session-panel-section="dsmatrix-knowledge"]')
      await kbSection.locator('.head').hover()
      const actionsVisibility = await kbSection.locator('.actions').evaluate(el => getComputedStyle(el).visibility)
      assert.equal(actionsVisibility, 'hidden', 'upstream SessionPanel hides .actions on hover when multiple sortable sections exist')
      assert.equal(await kbSection.locator('[data-kb-panel-manage] button').isVisible(), true, 'bottom manage row stays reachable on hover')

      // Remove one item from SessionPanel -> chip count updates to 2
      await page.getByRole('button', { name: '移除引用: 产品材料/产品白皮书.pdf' }).click()
      await page.waitForFunction(() => document.querySelector('[data-kb-count]')?.textContent === '2')
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 2)
      assert.equal(await page.locator('[data-kb-section-count]').textContent(), '2')

      // Right sidebar KnowledgePanel: verify project space & manager role badges, folder sharer modal, expand 国标, and quick-attach
      const rightbar = page.locator('.host-rightbar')
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge', { hasText: '项目知识库' }).waitFor()
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge.is-ok', { hasText: '知识库管理员' }).waitFor()
      const dirSharersBtn = rightbar.getByRole('button', { name: '配置分享人（已指定 2 人）: 国标' })
      await dirSharersBtn.waitFor()
      await dirSharersBtn.click()
      const sharersModal = page.getByRole('dialog', { name: '配置文件夹分享人' })
      await sharersModal.waitFor()
      assert.equal(
        await sharersModal.evaluate(el => el.closest('.host-rightbar') === null && el.parentElement?.parentElement === document.body),
        true,
        'sharers modal must mount into document.body via createPortal outside rightbar stacking context',
      )
      await sharersModal.getByText('王五').waitFor()
      await sharersModal.locator('.dsh_kb_badge.is-ok', { hasText: '知识库管理员' }).waitFor()
      await sharersModal.locator('.dsh_kb_badge', { hasText: '可维护' }).waitFor()
      assert.equal(
        await sharersModal.locator('.dsh_kb_footerSummary').textContent(),
        '已选 0 项',
        'stale/removed and promoted space-maintainer IDs must be filtered out from selectedIds',
      )
      // First save fails -> error renders visibly inside modal alert without closing dialog
      const memberCb = sharersModal.locator('label.dsh_kb_memberRow', { hasText: '张三' }).locator('input[type="checkbox"]')
      await memberCb.check()
      await sharersModal.getByRole('button', { name: '保存' }).click()
      await sharersModal.getByRole('alert').filter({ hasText: '目录分享人保存冲突' }).waitFor()
      assert.equal(await sharersModal.isVisible(), true, 'sharers modal stays open when save fails')
      // Retry save succeeds -> payload only contains active read-only member u-mem
      await sharersModal.getByRole('button', { name: '保存' }).click()
      await sharersModal.waitFor({ state: 'hidden' })
      await rightbar.locator('[data-kb-panel-node="dir:sp-1:国标"] .dsh_kb_sharerCount', { hasText: '1' }).waitFor()
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.setFolderSharers), 2, 'KnowledgePanel sharers modal retries setFolderSharers')
      assert.deepEqual(
        await page.evaluate(() => window.__kbLastSharersPayload),
        { spaceId: 'sp-1', pathPrefix: '国标', userIds: ['u-mem'] },
        'setFolderSharers must submit target spaceId and filtered selectable userIds only',
      )

      await rightbar.locator('[data-kb-panel-node="dir:sp-1:国标"]').getByRole('button', { name: '国标', exact: true }).click()
      const folderUploadBtn = rightbar.getByRole('button', { name: '上传到此目录: 国标' })
      await folderUploadBtn.waitFor()
      const quickAttachBtn = rightbar.getByRole('button', { name: '附加到当前对话: GB 45438-2025《网络安全技术 人工智能生成合成内容标识办法》.pdf' })
      await quickAttachBtn.waitFor()

      // Verify self-contained Tooltip renders on hover of pure icon button
      const searchToggleBtn = rightbar.getByRole('button', { name: '搜索文档' })
      await searchToggleBtn.hover()
      const tooltipEl = page.getByRole('tooltip', { name: '搜索文档' })
      await tooltipEl.waitFor()

      // Save optional screenshots showing active chip, populated SessionPanel, and attached/unattached KnowledgePanel rows
      const shotsDir = process.env.DSMATRIX_KB_UI_SHOTS_DIR
      if (shotsDir) {
        mkdirSync(shotsDir, { recursive: true })
        await page.waitForTimeout(200)
        await page.screenshot({ path: join(shotsDir, 'kb-plan-a-light.png') })
        await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', '') })
        await page.waitForTimeout(200)
        await page.screenshot({ path: join(shotsDir, 'kb-plan-a-dark.png') })
        await page.evaluate(() => { document.body.removeAttribute('data-ds-dark-theme') })
      }

      await quickAttachBtn.click()
      await page.waitForFunction(() => document.querySelector('[data-kb-count]')?.textContent === '1')
      assert.equal(await page.locator('[data-kb-panel-row]').count(), 1)
      assert.ok((await page.locator('[data-kb-panel-row]').textContent())?.includes('国标'))

      // Right sidebar inline search filters by activeSpaceId (finds sp-1 result even though sp-2 has 55 matching files)
      await searchToggleBtn.click()
      const rightSearch = rightbar.getByRole('textbox', { name: '搜索文档…' })
      await rightSearch.fill('45652')
      await rightbar.locator('[data-kb-search-node="sp-1:国标/GBT 45652-2025《网络安全技术 生成式人工智能预训练和优化训练数据安全规范》.pdf"] .dsh_kb_panelRowMain').waitFor()
      await rightbar.getByRole('button', { name: '清空搜索' }).click()
      await searchToggleBtn.click()

      // Verify maintainPrefixes-only read space (sp-2) shows department + read badges, exposes toolbar upload button, and hides folder sharers
      await rightbar.getByRole('tab', { name: '研发规范' }).click()
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge', { hasText: '部门知识库' }).waitFor()
      await rightbar.locator('.dsh_kb_spaceMetaBadges .dsh_kb_badge', { hasText: '只读' }).waitFor()
      await rightbar.getByRole('button', { name: '上传文档' }).waitFor()
      assert.equal(await rightbar.getByRole('button', { name: /配置分享人/ }).count(), 0, 'non-manager space must not render folder sharers button')
      const fileInputMultiple = await rightbar.locator('input[type="file"]').getAttribute('multiple')
      assert.notEqual(fileInputMultiple, null, 'knowledge panel file input must allow multiple files')

      // C5-2: single-file maintainPrefixes (sp-3: reports/spec.md) must NOT expose toolbar upload button
      await rightbar.getByRole('tab', { name: '单文件授权' }).click()
      await rightbar.locator('[data-kb-panel-node="dir:sp-3:reports"]').waitFor()
      assert.equal(await rightbar.getByRole('button', { name: '上传文档' }).count(), 0, 'C5-2: single-file maintainPrefixes must not become default upload directory')

      // Unsynced optional space (sp-4): inline search must render server hits with unsynced badge and NO Pin button
      await rightbar.getByRole('tab', { name: '云端可选库' }).click()
      await rightbar.getByText('该可选知识库尚未同步到本地').waitFor()
      await rightbar.getByRole('button', { name: '搜索文档' }).click()
      await rightbar.getByRole('textbox', { name: '搜索文档…' }).fill('CloudOnlySearchToken')
      const unsyncedRow = rightbar.locator('[data-kb-search-node="sp-4:handbook/cloud-guide.md"]')
      await unsyncedRow.waitFor()
      await unsyncedRow.locator('.dsh_kb_unsyncedBadge').waitFor()
      assert.equal(await unsyncedRow.locator('.dsh_kb_rowActBtn').count(), 0, 'unsynced search hit must not render Pin or Delete buttons')
      await rightbar.getByRole('button', { name: '清空搜索' }).click()
      await rightbar.getByRole('button', { name: '搜索文档' }).click()

      // Open modal via SessionPanel bottom manage row, verify drag-out release does not close, then Escape closes
      await kbSection.locator('[data-kb-panel-manage]').getByRole('button', { name: '管理知识库引用' }).click()
      await dialog.waitFor()
      const overflow = await dialog.evaluate(el => el.scrollWidth > el.clientWidth + 1)
      assert.equal(overflow, false, 'attach modal must not overflow horizontally')
      const box = await dialog.boundingBox()
      assert.ok(box !== null)
      await page.mouse.move(box.x + box.width / 2, box.y + 24)
      await page.mouse.down()
      await page.mouse.move(4, 4)
      await page.mouse.up()
      assert.equal(await dialog.isVisible(), true, 'dragging from inside modal to backdrop must not close modal')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })

      // Self-service project space UI flow: dirty close guard -> create -> members load failure guard -> members save -> settings -> archive confirm -> quota tooltip reachability
      await rightbar.getByRole('button', { name: '新建项目知识库' }).click()
      const createDialog = page.getByRole('dialog', { name: '新建项目知识库' })
      await createDialog.waitFor()
      await createDialog.getByPlaceholder('例如：Q4 客户交付项目').fill('待放弃草稿')
      await page.keyboard.press('Escape')
      await createDialog.getByRole('button', { name: '放弃更改' }).waitFor()
      assert.equal(await createDialog.isVisible(), true, 'Escape on dirty create form must show discard bar instead of closing immediately')
      await createDialog.getByRole('button', { name: '放弃更改' }).click()
      await createDialog.waitFor({ state: 'hidden' })

      await rightbar.getByRole('button', { name: '新建项目知识库' }).click()
      await createDialog.waitFor()
      await createDialog.getByPlaceholder('例如：Q4 客户交付项目').fill('客户交付方案')
      assert.equal(await createDialog.getByPlaceholder('小写字母、数字和连字符').count(), 0, 'slug input must stay collapsed under advanced options by default')
      await createDialog.getByRole('button', { name: /高级选项：目录标识与同步策略/u }).click()
      const autoSlugVal = await createDialog.getByPlaceholder('小写字母、数字和连字符').inputValue()
      assert.ok(autoSlugVal.length > 0 && /^[a-z0-9-]+$/.test(autoSlugVal), `expected valid auto slug, got "${autoSlugVal}"`)
      await createDialog.getByRole('button', { name: '创建项目知识库' }).click()
      await createDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.createSpace), 1)
      await rightbar.getByRole('tab', { name: '客户交付方案' }).waitFor()

      await page.evaluate(() => window.__kbFailNextListMembers())
      await rightbar.getByRole('button', { name: '成员管理' }).click()
      const membersDialog = page.getByRole('dialog', { name: '管理项目知识库成员' })
      await membersDialog.waitFor()
      await membersDialog.getByRole('alert').waitFor()
      assert.equal(await membersDialog.getByRole('button', { name: '保存' }).isDisabled(), true, 'members Save button must stay disabled when loading members fails')
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.updateSpaceMembers), 0)
      await membersDialog.getByRole('button', { name: '取消' }).click()
      await membersDialog.waitFor({ state: 'hidden' })

      await rightbar.getByRole('button', { name: '成员管理' }).click()
      await membersDialog.waitFor()
      await membersDialog.getByRole('checkbox', { name: '赵六' }).check()
      await membersDialog.getByRole('button', { name: '保存' }).click()
      await membersDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.updateSpaceMembers), 1)
      assert.ok((await page.evaluate(() => window.__kbLastUpdateMembersPayload.members)).some(m => m.userId === 'u-new'))

      await page.evaluate(() => window.__kbSetMaxSpaces(2))
      const createQuotaBtn = rightbar.getByRole('button', { name: '新建项目知识库' })
      assert.equal(await createQuotaBtn.getAttribute('aria-disabled'), 'true')
      assert.equal(await createQuotaBtn.getAttribute('disabled'), null, 'quota-disabled create button must remain hoverable for Tooltip')
      await createQuotaBtn.hover()
      await page.getByRole('tooltip').filter({ hasText: '上限' }).waitFor()
      await page.mouse.move(10, 10)
      await page.evaluate(() => window.__kbSetMaxSpaces(10))

      await rightbar.getByRole('button', { name: '知识库设置' }).click()
      const settingsDialog = page.getByRole('dialog', { name: '知识库设置' })
      await settingsDialog.waitFor()
      await settingsDialog.getByLabel('知识库名称').fill('客户交付方案 v2')
      await settingsDialog.getByPlaceholder('简要说明项目目标或资料范围（最多 500 字）').fill('更新后的说明')
      await settingsDialog.getByRole('button', { name: '保存' }).click()
      await settingsDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.updateSpace), 1)
      assert.equal(await page.evaluate(() => window.__kbLastUpdateSpacePayload.patch.name), '客户交付方案 v2')
      assert.equal(await page.evaluate(() => window.__kbLastUpdateSpacePayload.patch.description), '更新后的说明')
      await rightbar.getByRole('tab', { name: '客户交付方案 v2' }).waitFor()

      await rightbar.getByRole('button', { name: '知识库设置' }).click()
      await settingsDialog.waitFor()
      await settingsDialog.getByRole('button', { name: '归档此知识库' }).click()
      const archiveDialog = page.getByRole('dialog', { name: '确认归档知识库？' })
      await archiveDialog.waitFor()
      await archiveDialog.getByRole('button', { name: '确认归档' }).click()
      await archiveDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.__kbRpcCounts.archiveSpace), 1)
      assert.equal(await rightbar.getByRole('tab', { name: '客户交付方案 v2' }).count(), 0)

      assert.equal(await page.evaluate(() => window.__kbCordisProxyVerified), true, 'E2E harness must exercise real Cordis non-identical Service proxies')
      const countsBeforeIdle = await page.evaluate(() => ({ ...window.__kbRpcCounts }))
      await page.waitForTimeout(300)
      const countsAfterIdle = await page.evaluate(() => ({ ...window.__kbRpcCounts }))
      assert.ok(countsAfterIdle.listEntries <= 25, `unexpected listEntries RPC storm: ${countsAfterIdle.listEntries}`)
      assert.ok(countsAfterIdle.listSpaceDocuments <= 10, `unexpected listSpaceDocuments RPC storm: ${countsAfterIdle.listSpaceDocuments}`)
      assert.ok(countsAfterIdle.searchFiles <= 10, `unexpected searchFiles RPC storm: ${countsAfterIdle.searchFiles}`)
      assert.equal(countsAfterIdle.abortUpload, 0, `unexpected abortUpload call: ${countsAfterIdle.abortUpload}`)
      assert.equal(countsAfterIdle.listEntries, countsBeforeIdle.listEntries, 'listEntries must not keep firing during idle period')
      assert.equal(countsAfterIdle.listSpaceDocuments, countsBeforeIdle.listSpaceDocuments, 'listSpaceDocuments must not keep firing during idle period')

      assert.equal(pageErrors.length, 0, `unexpected UI page errors: ${pageErrors.map(e => e.message).join('; ')}`)
    } finally {
      await uiBrowser?.close()
      await new Promise(resolveFn => uiServer.close(resolveFn))
    }
  }
  console.log('✓ Playwright E2E UI test (Plan A: commandUi, active chip, SessionPanel section, KnowledgePanel quick-attach & search) verified')
}
