/**
 * Browser-level regression for the single-page console sign-in and bootstrap
 * wizard in a real Chromium session: token bootstrap, first administrator,
 * inline password errors, forced password change, and bootstrap closure.
 *
 * The browser is Electron's Chromium pointed directly at the server-hosted
 * console; no client shell code is involved.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'
import { createApp, SERVER_VERSION } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { sanitizedElectronEnv } from './lib/electron-env.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'dsmatrix-console-login-'))
const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'c'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'console-e2e', DSMATRIX_TENANT_NAME: 'Console E2E', DSMATRIX_GATEWAY: 'none',
  DSMATRIX_BOOTSTRAP_TOKEN: 'boot-console-e2e', DSMATRIX_DEV_LOGIN: '1',
})
const server = await createApp({ config, db: await openDb('sqlite:' + join(work, 'server.sqlite')) })
let browser
try {
  const base = await server.listen()
  config.publicUrl = base

  const main = join(work, 'main.cjs')
  writeFileSync(main, `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(work, 'chromium'))});
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1280, height: 900, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(process.env.CONSOLE_URL);
});
`)

  const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
  browser = await electron.launch({
    args: headlessLinux ? ['--ozone-platform=headless', main] : [main],
    env: sanitizedElectronEnv({ CONSOLE_URL: base + '/console/' }),
    cwd: root,
  })
  const page = await browser.firstWindow()
  const pageErrors = []
  page.on('pageerror', (error) => { pageErrors.push(error) })

  await page.locator('#bootstrap-token').waitFor({ timeout: 30_000 })
  const loginPill = await page.locator('.login-brand-pill').innerText()
  assert.equal(loginPill, 'Console v' + SERVER_VERSION, 'login page displays server version pill')
  const loginFoot = await page.locator('.login-stage-foot').innerText()
  assert.match(loginFoot, /© 2026 DSMatrix/, 'login page displays copyright notice')
  assert.match(loginFoot, /DSMatrix License/, 'login page displays license label')
  await page.locator('#bootstrap-token').fill('boot-console-e2e')
  await page.getByRole('button', { name: /登录并开始初始化|Sign in to start setup/ }).click()
  await page.locator('.bootstrap-wizard').waitFor()
  await page.locator('.security-banner').waitFor()
  console.log('✓ bootstrap token signs the console into the initialization wizard (with dev-login banner)')

  await page.getByRole('button', { name: /一键开启账号密码登录|Enable password sign-in/ }).click()
  const createFirst = page.getByRole('button', { name: /新建首位管理员|Create first administrator/ })
  await createFirst.waitFor()
  await createFirst.click()
  const dialog = page.locator('dialog').last()
  await dialog.getByLabel(/姓名|Name/).fill('E2E Admin')
  await dialog.getByLabel(/邮箱|Email/).fill('e2e-admin@example.com')
  await dialog.getByLabel(/初始登录密码|Initial password/).fill('InitPass123')
  await dialog.getByLabel(/确认密码|Confirm password/).fill('InitPass123')
  await dialog.locator('.check input[type="checkbox"]').check()
  await dialog.getByRole('button', { name: /新建管理员|New administrator/ }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  console.log('✓ the wizard enables password sign-in and creates the first administrator')

  const switchButton = page.getByRole('button', { name: /退出并使用正式账号登录|Sign out & sign in with formal account/ })
  await switchButton.waitFor()
  await switchButton.click()
  await page.locator('main.login').waitFor()
  const loginForm = page.locator('.login-methods form').first()
  await loginForm.waitFor()
  await loginForm.locator('input[type="email"]').fill('e2e-admin@example.com')
  await loginForm.locator('input[type="password"]').fill('WrongPass123')
  await loginForm.getByRole('button', { name: /^登录$|^Sign-in$/i }).click()
  await page.getByText(/邮箱或密码错误|Invalid email or password/).waitFor()
  console.log('✓ a wrong password stays inline on the single-page console login')

  await loginForm.locator('input[type="password"]').fill('InitPass123')
  await loginForm.getByRole('button', { name: /^登录$|^Sign-in$/i }).click()
  await page.getByText(/首次使用密码登录须设置新密码|Set a new password before continuing/).waitFor()
  const newPasswords = page.locator('main.login input[autocomplete="new-password"]')
  await newPasswords.nth(0).fill('FinalPass123')
  await newPasswords.nth(1).fill('FinalPass123')
  await page.getByRole('button', { name: /保存并继续登录|Save and continue/ }).click()
  await page.locator('.shell').waitFor()
  const trigger = page.locator('.menu-trigger')
  for (const key of ['Escape', 'Enter']) {
    await trigger.press('Enter')
    await page.getByRole('menuitem', { name: /关于 DSMatrix|About DSMatrix/ }).press('Enter')
    const about = page.getByRole('dialog', { name: /关于 DSMatrix|About DSMatrix/ })
    await about.waitFor()
    if (key === 'Escape') await page.keyboard.press(key)
    else await about.locator('footer button').press(key)
    await about.waitFor({ state: 'detached' })
    assert.equal(await trigger.evaluate(element => element === document.activeElement), true)
  }
  const sidebarFoot = page.locator('aside.sidebar .sidebar-foot')
  await sidebarFoot.waitFor()
  const sidebarFootText = await sidebarFoot.innerText()
  assert.match(sidebarFootText, new RegExp('v' + SERVER_VERSION.replace(/\./g, '\\.')), 'sidebar footer shows server version')
  assert.match(sidebarFootText, /© 2026 DSMatrix/, 'sidebar footer shows copyright notice')
  const sidebarVersionBtn = sidebarFoot.locator('.sidebar-version')
  await sidebarVersionBtn.click()
  const aboutFromSidebar = page.getByRole('dialog', { name: /关于 DSMatrix|About DSMatrix/ })
  await aboutFromSidebar.waitFor()
  const aboutMetaText = await aboutFromSidebar.locator('.about-meta').innerText()
  assert.match(aboutMetaText, new RegExp('v' + SERVER_VERSION.replace(/\./g, '\\.')), 'about dialog shows server version')
  assert.match(aboutMetaText, /DSMatrix.*Apache-2\.0/, 'about dialog shows license')
  assert.match(aboutMetaText, /© 2026 DSMatrix/, 'about dialog shows copyright')
  await aboutFromSidebar.locator('footer button').click()
  await aboutFromSidebar.waitFor({ state: 'detached' })
  await page.locator('aside.sidebar nav a[href="#/branding"]').click()
  await page.getByRole('heading', { name: /品牌与个性化|Branding & Personalization/ }).waitFor()
  const brandingCallout = page.locator('.branding-main .callout.info')
  await brandingCallout.waitFor()
  const brandingCalloutText = await brandingCallout.innerText()
  assert.match(brandingCalloutText, /brucevan@foxmail\.com/, 'branding page shows licensing contact')
  assert.equal(await server.auth.bootstrapOpen(), false, 'the successful formal administrator login closes bootstrap')
  assert.equal(await page.locator('.bootstrap-wizard').count(), 0, 'the bootstrap wizard is gone for the formal administrator')
  console.log('✓ forced password change completes in-browser, enters the console, and closes bootstrap')

  await page.evaluate(() => { location.hash = '#/identity' })
  const oidcCard = page.locator('.im-card', { hasText: /OIDC SSO/ })
  await oidcCard.waitFor()
  await oidcCard.getByRole('button', { name: /接入|Connect/ }).click()
  const oidcDialog = page.locator('dialog').last()
  await oidcDialog.getByLabel(/Issuer/).fill('https://issuer.example.com')
  await oidcDialog.getByLabel(/Client ID/).fill('console-e2e-client')
  await oidcDialog.getByRole('button', { name: /^保存$|^Save$/ }).click()
  await page.getByText(/保存未通过验证的 OIDC 配置|Save an unverified OIDC configuration/).waitFor()
  const confirmDialog = page.locator('dialog').last()
  const confirmText = await confirmDialog.innerText()
  assert.match(confirmText, /Discovery\/JWKS|Client Secret|Redirect URI/, 'the warning explains the limited scope of the OIDC connectivity test')
  await confirmDialog.getByRole('button', { name: /^取消$|^Cancel$/ }).click()
  await page.getByText(/保存未通过验证的 OIDC 配置|Save an unverified OIDC configuration/).waitFor({ state: 'detached' })
  assert.equal(await page.locator('dialog').count(), 1, 'cancelling the risk confirmation returns to the OIDC editor')
  await page.locator('dialog').last().getByRole('button', { name: /^取消$|^Cancel$/ }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
  console.log('✓ saving an untested OIDC configuration opens a nested explicit-risk confirmation')

  // Multi-tab auth sync: dispatching a storage event for dsmatrix-console-auth-sync returns an authenticated tab to login.
  await page.evaluate(() => {
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'dsmatrix-console-auth-sync',
      newValue: JSON.stringify({ reason: 'logout', at: Date.now() }),
    }))
  })
  await page.locator('main.login').waitFor()
  await page.getByText(/已在其他标签页退出登录|Signed out in another tab/).waitFor()

  // Re-login and verify password_changed shows self-change wording rather than admin password_reset copy.
  const reloginForm = page.locator('.login-methods form').first()
  await reloginForm.waitFor()
  await reloginForm.locator('input[type="email"]').fill('e2e-admin@example.com')
  await reloginForm.locator('input[type="password"]').fill('FinalPass123')
  await reloginForm.getByRole('button', { name: /^登录$|^Sign-in$/i }).click()
  await page.locator('.shell').waitFor()
  await page.evaluate(() => {
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'dsmatrix-console-auth-sync',
      newValue: JSON.stringify({ reason: 'password_changed', at: Date.now() }),
    }))
  })
  await page.locator('main.login').waitFor()
  await page.getByText(/已在其他标签页修改密码|Password was changed in another tab/).waitFor()
  console.log('✓ multi-tab storage auth sync (logout and password_changed) returns the console to the login page')

  assert.deepEqual(pageErrors, [], 'console must not emit uncaught page errors')
  console.log('console-login: PASS')
} finally {
  if (browser !== undefined) await browser.close().catch(() => undefined)
  await server.close()
  rmSync(work, { recursive: true, force: true })
}
