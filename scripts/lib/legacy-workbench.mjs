import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import electron from 'electron'
import { build } from 'esbuild'
import { _electron } from 'playwright-core'

export async function checkLegacyWorkbench(appDir, tempDir) {
  const home = join(tempDir, 'test-home')
  const client = join(home, 'client')
  const managed = join(home, 'managed')
  const enterprise = join(client, 'enterprise')
  const main = join(tempDir, 'launch.mjs')
  const preload = join(tempDir, 'preload.cjs')
  const migration = join(tempDir, 'migration.mjs')
  const renderer = join(tempDir, 'renderer.js')
  mkdirSync(enterprise, { recursive: true })
  mkdirSync(managed)
  writeFileSync(join(client, 'settings.json'), '{"onboardingCompleted":true,"trayIconEnabled":false}')
  writeFileSync(join(managed, 'managed.json'), JSON.stringify({
    schema: 'dsmatrix/desired-state', version: 1, revision: 1, issuedAt: new Date().toISOString(),
    organization: { id: 'test', name: 'Integration' }, plugins: { blocked: ['restricted-addon'] },
  }))
  await build({ entryPoints: [join(appDir, 'src/pro/migration/legacy-import.ts')], platform: 'node', format: 'esm', bundle: true, outfile: migration })
  const {
    legacyClientHome, writeRemovedLegacyPlugins, readPendingLegacyImport, writePendingLegacyImport,
    writePendingPluginReinstall, clearPendingPluginReinstall,
  } = await import(pathToFileURL(migration).href)
  const legacy = legacyClientHome(home)
  const sources = [join(legacy, 'enterprise', 'dsh'), join(legacy, 'dsh')]
  await build({
    stdin: {
      resolveDir: join(appDir, 'src/workbench-plugin/client'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { EnterpriseClientSettingsTab, PersonalDesktopPage } from './components/DesktopSettingsTab.tsx'
        import { EnterpriseStatusFooter } from './components/EnterpriseChrome.tsx'
        import { zh } from './locales.ts'
        import { adoptStyles } from './styles.ts'
        adoptStyles()
        const root = createRoot(document.getElementById('test'))
        let currentUpdate = null
        window.__setTestUpdate = (nextUpdate) => {
          currentUpdate = nextUpdate
          void refresh()
        }
        async function refresh() {
          const status = await window.desktop.connection.getStatus()
          const props = {
            useWorkbench: selector => selector({ status, quotas: [], update: currentUpdate }),
            bridge: window.desktop, t: key => zh[key] ?? key, isChinese: () => true, onRefreshStatus: refresh,
            onDismissRemovedPlugins: () => window.desktop.connection.dismissRemovedPlugins(),
          }
          const Settings = status.mode === 'enterprise' ? EnterpriseClientSettingsTab : PersonalDesktopPage
          root.render(<><Settings {...props} activeTab="connection" />
            <EnterpriseStatusFooter {...props} onOpenWorkbench={tab => location.hash = tab} />
          </>)
        }
        window.desktop.connection.subscribe(refresh)
        void refresh()
      `,
    },
    jsx: 'automatic', nodePaths: [join(appDir, 'upstream/deepseek-harness/apps/desktop/node_modules')],
    bundle: true, outfile: renderer, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const stubPrimaryRuntime = join(tempDir, 'primary-runtime')
  mkdirSync(join(stubPrimaryRuntime, 'dependencies', 'python', 'bin'), { recursive: true })
  writeFileSync(join(stubPrimaryRuntime, 'dependencies', 'python', 'bin', 'python3'), '#!/bin/sh\n')
  writeFileSync(join(stubPrimaryRuntime, 'dependencies', 'python', 'python.exe'), 'exe')
  writeFileSync(join(stubPrimaryRuntime, 'runtime.json'), JSON.stringify({
    desktopVersion: '1.0.0',
    platform: process.platform,
    arch: process.arch,
    python: '3.12.14',
    pythonPackages: { 'python-docx': '1.1.2', openpyxl: '3.1.5', 'python-pptx': '1.0.2', pdfplumber: '0.11.0', pandas: '2.2.3' },
  }))
  writeFileSync(preload, readFileSync(join(appDir, '.build/pro-preload.cjs'), 'utf8') + '\ninstallProPreload()\n')
  writeFileSync(main, `
    import { app, BrowserWindow, protocol } from 'electron'
    import { readFileSync } from 'node:fs'
    import { homedir } from 'node:os'
    import { createProExtension } from ${JSON.stringify(pathToFileURL(join(appDir, '.build/pro-extension.mjs')).href)}
    async function start() {
      if (homedir() !== ${JSON.stringify(home)}) throw new Error('Expected isolated home directory')
      app.setPath('userData', ${JSON.stringify(client)})
      protocol.registerSchemesAsPrivileged([{ scheme: 'dsh-app', privileges: { standard: true, secure: true } }])
      await app.whenReady()
      protocol.handle('dsh-app', request => request.url.endsWith('renderer.js')
        ? new Response(readFileSync(${JSON.stringify(renderer)}), { headers: { 'content-type': 'application/javascript' } })
        : new Response('<meta charset="utf-8"><div class="dsh_wb_page" id="test"></div><script src="/renderer.js"></script>', { headers: { 'content-type': 'text/html' } }))
      const pro = createProExtension()
      if (process.env.TEST_RESTART) {
        const { dshHome } = await pro.beforeBoot({ defaultPrimaryRuntime: ${JSON.stringify(stubPrimaryRuntime)}, bundledDshVersion: '1.0.0' })
        await pro.afterApplyRelease({ dshHome, bundledDshVersion: '1.0.0', runtimeAnchor: import.meta.filename })
      }
      const win = new BrowserWindow({ show: false, webPreferences: { preload: ${JSON.stringify(preload)} } })
      pro.brandingAndBridge({ getMainWindow: () => win, getHostState: () => ({}), restartHost: async () => app.quit() })
      app.on('before-quit', () => pro.dispose())
      await win.loadURL('dsh-app://app/')
    }
    start().catch(error => { console.error(error); app.exit(1) })
  `)
  const launch = async (restart = false, override) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, DSMATRIX_HOME: client, DSH_DESKTOP_MANAGED_DIR: managed, TEST_RESTART: restart ? '1' : '' }
    if (override) env.DSH_HOME = override
    else delete env.DSH_HOME
    delete env.ELECTRON_RUN_AS_NODE
    const application = await _electron.launch({ executablePath: electron, args: [main], env, timeout: 20000 })
    application.process().stderr.on('data', chunk => {
      if (/Error:|Exception/.test(String(chunk))) console.error(String(chunk))
    })
    return application
  }
  const getSettings = async (application, label = '网络代理') => {
    let page
    for (let attempt = 0; attempt < 100 && !page; attempt++) {
      page = application.windows().find(candidate => candidate.url().startsWith('dsh-app:'))
      if (!page) await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(page, 'settings window must load')
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => console.error(error.message))
    await page.getByText(label, { exact: true }).first().waitFor()
    return page
  }
  let application = await launch()
  try {
    const page = await getSettings(application)
    const sync = page.getByRole('button', { name: '同步旧版数据' })
    assert.equal(await sync.count(), 0)
    const backup = join(enterprise, 'dsh.backup-20260101')
    mkdirSync(backup)
    writeRemovedLegacyPlugins(enterprise, [{ name: 'old-addon', reason: 'blocked' }])
    await page.reload()
    await page.getByText(backup, { exact: true }).waitFor()
    await page.getByText('old-addon · 组织已禁用').first().waitFor()
    assert.equal(await sync.count(), 0)
    await page.locator('.dsh_wb_toastActions button').click()
    assert.equal(new URL(page.url()).hash, '#general')
    await page.getByRole('button', { name: '知道了' }).click()
    await page.getByText('old-addon · 组织已禁用').first().waitFor({ state: 'hidden' })
    writePendingPluginReinstall(enterprise, ['delayed-addon'])
    await page.reload()
    await page.getByText('将在下次启动重试的插件').first().waitFor()
    await page.getByText('delayed-addon', { exact: true }).first().waitFor()
    clearPendingPluginReinstall(enterprise)
    await page.reload()
    await page.getByText('将在下次启动重试的插件').first().waitFor({ state: 'hidden' })
    for (const [i, dir] of sources.entries()) {
      mkdirSync(join(dir, 'sessions'), { recursive: true })
      writeFileSync(join(dir, 'sessions', 'source'), String(i))
    }
    const profile = join(sources[1], 'profiles', 'desktop')
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'restricted-addon': '1.0.0' } }))
    await page.reload()
    await sync.click()
    const radios = page.getByRole('dialog').getByRole('radio')
    assert.equal(await radios.count(), 2)
    assert.equal(await radios.first().isChecked(), true)
    await radios.last().check()
    await page.keyboard.press('Escape')
    assert.equal(readPendingLegacyImport(client), null)
    await sync.click()
    assert.equal(await radios.first().isChecked(), true)
    await radios.last().check()
    const closed = application.waitForEvent('close', { timeout: 15000 })
    // The click relaunches the app, so Playwright may lose the page before the click action settles.
    await page.getByRole('button', { name: '确认同步并重启' }).click().catch((error) => {
      if (!/Target page, context or browser has been closed/.test(String(error?.message))) throw error
    })
    await closed
    assert.equal(readPendingLegacyImport(client)?.sourceDataDir, sources[1])
    application = await launch(true)
    const restarted = await getSettings(application)
    await restarted.locator('.dsh_wb_toastStack').getByText('restricted-addon · 组织已禁用').waitFor()
    await restarted.locator('.dsh_wb_toast').filter({ hasText: 'restricted-addon' }).locator('.dsh_wb_toastClose').click()
    await restarted.getByText('restricted-addon · 组织已禁用').first().waitFor({ state: 'hidden' })
    assert.equal(readPendingLegacyImport(client), null)
    assert.equal(readFileSync(join(enterprise, 'dsh', 'sessions', 'source'), 'utf8'), '1')
    assert.equal(existsSync(join(client, 'dsh', 'sessions', 'source')), false)
    await restarted.getByRole('tab', { name: '更新与关于' }).click()
    await restarted.evaluate(() => window.__setTestUpdate({
      phase: 'available',
      currentVersion: '2.0.4',
      info: {
        availableVersion: '2.0.5',
        notes: '### 新功能\n\n- **加粗说明** 与 [文档](https://dsmatrix.app)\n- <script>window.__xss = true</script>\n\n| 指标 | 前 | 后 |\n| --- | --- | --- |\n| 耗时 | 10ms | 5ms |',
      },
    }))
    const notesRegion = restarted.locator('.dsh_wb_updateNotes')
    await notesRegion.waitFor()
    assert.equal(await notesRegion.locator('h3').textContent(), '新功能')
    assert.equal(await notesRegion.locator('strong').textContent(), '加粗说明')
    assert.equal(await notesRegion.locator('a').getAttribute('href'), 'https://dsmatrix.app')
    assert.equal(await notesRegion.locator('table td').count(), 3)
    assert.equal(await notesRegion.locator('script').count(), 0)
    assert.equal(await restarted.evaluate(() => window.__xss === true), false)
    await application.close()
    rmSync(join(managed, 'managed.json'))
    writeFileSync(join(legacy, 'settings.json'), '{"dshDataMode":"isolated"}')
    writeRemovedLegacyPlugins(client, [{ name: 'personal-addon', reason: 'install_failed' }])
    application = await launch()
    const personal = await getSettings(application, '个人数据')
    await personal.locator('.dsh_wb_toastActions button').click()
    assert.equal(new URL(personal.url()).hash, '#general')
    await personal.getByText('personal-addon · 重装失败').first().waitFor()
    await personal.getByRole('button', { name: '同步旧版数据' }).click()
    const dialog = personal.getByRole('dialog')
    await dialog.getByText(sources[1], { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('radio').count(), 0)
    assert.equal(await dialog.getByText('旧版企业数据').count(), 0)
    await application.close()

    const override = join(home, 'override')
    mkdirSync(override)
    writePendingLegacyImport(client, { scope: 'personal', sourceDataDir: sources[1] })
    application = await launch(true, override)
    const custom = await getSettings(application, 'DSH_HOME')
    const info = await custom.evaluate(() => window.desktop.connection.getLegacyImportInfo())
    assert.equal(info.detection, null)
    assert.equal(await custom.getByRole('button', { name: '同步旧版数据' }).count(), 0)
    assert.equal(readPendingLegacyImport(client), null)
    const rejected = await custom.evaluate(sourceDataDir => window.desktop.connection.requestLegacyImport({ sourceDataDir }), sources[1])
    assert.equal(rejected.started, false)
    assert.match(rejected.error, /DSH_HOME/)
    assert.equal(readPendingLegacyImport(client), null)
    assert.equal(existsSync(join(override, 'sessions', 'source')), false)
    assert.equal(existsSync(join(client, 'dsh', 'sessions', 'source')), false)
    console.log('✓ personal and enterprise settings, scoped IPC, source selection, restart and DSH_HOME isolation verified in Electron')
  } finally {
    await application.close()
  }
}
