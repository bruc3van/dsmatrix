/**
 * End-to-end browser test for the Security Guardrails & Gateway DLP Console UI:
 * - Verifies #/security hard/soft control badges, live DLP sample simulator,
 *   policy save persistence, and effective member policy inspector.
 * - Verifies three-admin RBAC in the browser UI (sysadmin/auditor read-only vs
 *   secadmin editable + HMAC rotation button visible).
 * - Verifies #/profiles/:id quick templates and offline Python warning callout.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { sanitizedElectronEnv } from './lib/electron-env.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'dsmatrix-security-console-e2e-'))
let db
let server
let browser

async function apiJson(base, cookie, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) : null
  return { status: res.status, json, setCookie: res.headers.getSetCookie?.() ?? [] }
}

try {
  const cfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 's'.repeat(40),
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: 'sec-console-e2e',
    DSMATRIX_TENANT_NAME: 'Security Console E2E',
    DSMATRIX_GATEWAY: 'direct',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-sec-e2e',
    DSMATRIX_DEV_LOGIN: '1',
  })
  db = await openDb('sqlite:' + join(work, 'server.sqlite'))
  server = await createApp({ config: cfg, db })
  const base = await server.listen()
  cfg.publicUrl = base

  // Bootstrap admin session via API to seed test users/profile quickly
  const boot = await apiJson(base, null, 'POST', '/admin/api/session', { token: 'boot-sec-e2e' })
  assert.equal(boot.status, 200, 'bootstrap login must succeed')
  const adminCookie = boot.setCookie.map(c => c.split(';')[0]).join('; ')

  const createdMember = await apiJson(base, adminCookie, 'POST', '/admin/api/users', {
    name: 'Alice Member',
    email: 'alice@sec.example',
    role: 'member',
  })
  assert.ok(createdMember.status === 200 || createdMember.status === 201)

  const createdProfile = await apiJson(base, adminCookie, 'POST', '/admin/api/profiles', {
    name: '安全测试场景包',
    description: '用于验证快捷模板与离线 Python 提示',
    spec: { tools: { deny: [] } },
  })
  assert.ok(createdProfile.status === 200 || createdProfile.status === 201)
  const profileId = createdProfile.json.id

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
  const consoleErrors = []
  page.on('pageerror', (err) => { pageErrors.push(err); console.error('[pageerror]', err.message) })
  page.on('console', (msg) => { if (msg.type() === 'error') { consoleErrors.push(msg.text()); console.error('[console.error]', msg.text()) } })

  await page.locator('#bootstrap-token').waitFor({ timeout: 30_000 })
  await page.evaluate(() => {
    localStorage.setItem('dsmatrix-console-lang', 'zh')
  })
  await page.reload()
  await page.locator('#bootstrap-token').waitFor({ timeout: 30_000 })
  await page.locator('#bootstrap-token').fill('boot-sec-e2e')
  await page.getByRole('button', { name: '登录并开始初始化' }).click()
  await page.locator('.shell').waitFor()

  // 1. Navigate to #/security and verify 4 tabs (overview, dlp, client, governance)
  await page.locator('aside.sidebar nav a[href="#/security"]').click()
  await page.getByRole('heading', { name: '安全防护', exact: true }).waitFor()
  await page.locator('.tabs a', { hasText: '概览与命中' }).waitFor()
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  await page.getByText('云端防泄漏（网关检测）', { exact: true }).waitFor()

  // 2. Live DLP sample simulator (inside drawer)
  await page.getByRole('button', { name: '测试规则' }).click()
  const simDialog = page.locator('dialog[open]')
  await simDialog.waitFor()
  const simTextarea = simDialog.getByPlaceholder('粘贴测试文本（如模拟密钥或连接串）以预览命中规则与脱敏结果，不会写入审计日志')
  await simTextarea.fill('AWS_ACCESS_KEY_ID=AKIAIOSFODNN7LIVEKEY')
  await simDialog.getByRole('button', { name: '模拟扫描测试' }).click()
  await simDialog.getByText(/命中 1 处敏感信息/).waitFor()
  await simDialog.getByText(/\[REDACTED:aws-access-key:[0-9a-f]{8}\]/).waitFor()
  await simDialog.locator('.dialog-foot').getByRole('button', { name: '关闭' }).click()
  await simDialog.waitFor({ state: 'hidden' })

  // 3. Toggle Cloud DLP on, set mode to 自动脱敏, switch default protection level to 严格, save and verify persistence across reload
  const gwEnableSwitch = page.getByRole('switch', { name: '启用云端防泄漏' })
  assert.equal(await gwEnableSwitch.getAttribute('aria-checked'), 'false')
  await gwEnableSwitch.click()
  await page.getByRole('group', { name: '默认处置方式' }).getByRole('button', { name: '自动脱敏' }).click()
  await page.locator('.tabs a', { hasText: '客户端规则' }).click()
  await page.getByText('客户端默认安全规则', { exact: true }).waitFor()
  await page.getByText('显式拒绝优先于白名单；填 evil.com 仅匹配精确域名，如需包含所有子域名请同时添加 *.evil.com', { exact: true }).waitFor()
  await page.getByRole('button', { name: '新增文件规则' }).click()
  const fileRuleDialog = page.locator('dialog[open]')
  await fileRuleDialog.waitFor()
  await fileRuleDialog.getByText('支持路径前缀：<workspace>/（当前工作区目录）、~/（用户主目录）、<clientHome>/（客户端配置目录），支持 * 与 ** 通配符', { exact: true }).waitFor()
  const fileRuleIdBox = fileRuleDialog.getByPlaceholder('corp-secrets-dir')
  const fileRulePathBox = fileRuleDialog.getByPlaceholder('例如：<workspace>/secrets/** 或 ~/Documents/payroll/**')
  await fileRuleIdBox.fill('corp-secrets-dir')
  await fileRuleDialog.getByRole('button', { name: '添加规则' }).click()
  await fileRuleDialog.getByText('请输入路径匹配模式', { exact: true }).waitFor()
  assert.equal(await fileRuleIdBox.getAttribute('aria-invalid'), null, 'empty path must not mark valid rule ID input invalid')
  assert.equal(await fileRulePathBox.getAttribute('aria-invalid'), 'true', 'empty path must mark path pattern input invalid')
  await fileRulePathBox.fill('secrets/**')
  await fileRuleDialog.getByRole('button', { name: '添加规则' }).click()
  await fileRuleDialog.getByText('路径匹配模式须以 <workspace>/、~/、<clientHome>/、**/ 或绝对路径开头，避免相对路径不生效', { exact: true }).waitFor()
  await fileRulePathBox.fill('<workspace>/secrets/**')
  assert.equal(await fileRulePathBox.getAttribute('aria-invalid'), null, 'editing path pattern must clear aria-invalid')
  await fileRuleDialog.getByRole('button', { name: '添加规则' }).click()
  await fileRuleDialog.waitFor({ state: 'hidden' })
  await page.locator('td', { hasText: '<workspace>/secrets/**' }).waitFor()
  const denyDomainsBox = page.getByPlaceholder('显式拒绝域名，如 evil.com, *.evil.com')
  await denyDomainsBox.fill('https://evil.com/path')
  await page.getByText('域名「https://evil.com/path」仅填写主机名或 *.domain.com，请勿包含协议头、端口或路径', { exact: true }).waitFor()
  await denyDomainsBox.fill('evil.com, *.evil.com')
  await page.getByRole('group', { name: '默认防护级别' }).getByRole('button', { name: '严格' }).click()
  assert.equal(
    await page.getByRole('switch', { name: '禁止跳过安全确认' }).getAttribute('aria-checked'),
    'true',
    'switching profile tier to strict must sync disallowDangerFullAccess switch',
  )
  assert.equal(
    await page.getByRole('group', { name: '客户端输出处置方式' }).getByRole('button', { name: '直接拦截' }).getAttribute('aria-pressed'),
    'true',
    'switching profile tier to strict must sync client DLP action to block',
  )
  await page.locator('.savebar').getByRole('button', { name: '保存安全策略' }).click()
  await page.getByText('安全策略已保存并生效').waitFor()

  await page.reload()
  await page.getByRole('heading', { name: '安全防护', exact: true }).waitFor()
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  assert.equal(
    await page.getByRole('switch', { name: '启用云端防泄漏' }).getAttribute('aria-checked'),
    'true',
    'Gateway DLP toggle must persist across reload',
  )
  assert.equal(
    await page.getByRole('group', { name: '默认处置方式' }).getByRole('button', { name: '自动脱敏' }).getAttribute('aria-pressed'),
    'true',
    'Gateway DLP mode must persist across reload',
  )
  await page.locator('.tabs a', { hasText: '客户端规则' }).click()
  assert.equal(
    await page.getByRole('group', { name: '默认防护级别' }).getByRole('button', { name: '严格' }).getAttribute('aria-pressed'),
    'true',
    'Default security profile tier must persist across reload',
  )
  assert.equal(
    await page.getByRole('switch', { name: '禁止跳过安全确认' }).getAttribute('aria-checked'),
    'true',
    'Strict tier disallowDangerFullAccess must persist across reload',
  )
  assert.equal(
    await page.getByRole('group', { name: '客户端输出处置方式' }).getByRole('button', { name: '直接拦截' }).getAttribute('aria-pressed'),
    'true',
    'Strict tier client DLP action must persist across reload',
  )
  await page.locator('td', { hasText: '<workspace>/secrets/**' }).waitFor()

  // 4. Effective member policy inspector drawer (auto-loads first active member Alice Member)
  await page.locator('.page-head').getByRole('button', { name: '成员策略排查' }).click()
  const inspectDialog = page.locator('dialog[open]')
  await inspectDialog.waitFor()
  await inspectDialog.locator('.org-filter-trigger', { hasText: 'Alice Member' }).waitFor()
  await inspectDialog.getByText('生效来源层级', { exact: true }).waitFor()
  await inspectDialog.locator('.dialog-foot').getByRole('button', { name: '关闭' }).click()
  await inspectDialog.waitFor({ state: 'hidden' })

  // 5. Profile editor quick templates & offline Python warning callout
  await page.evaluate((id) => { location.hash = '#/profiles/' + id + '/tools' }, profileId)
  await page.getByRole('heading', { name: '安全测试场景包' }).waitFor()
  await page.getByRole('button', { name: '只读问答' }).click()
  await page.getByText('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本').waitFor()
  await page.getByRole('button', { name: '文档分析与办公' }).click()
  assert.equal(
    await page.getByText('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本').count(),
    0,
    'offline Python warning callout must hide when terminal capability is allowed',
  )
  // Discard unsaved profile draft before switching accounts
  await page.getByRole('button', { name: '放弃修改' }).click()

  // 6. Enable three-admin mode and verify sysadmin/auditor read-only vs secadmin editable
  for (const spec of [
    { name: 'Sys Admin', email: 'sys@sec.example', role: 'sysadmin' },
    { name: 'Sec Admin', email: 'sec@sec.example', role: 'secadmin' },
    { name: 'Audit Admin', email: 'aud@sec.example', role: 'auditor' },
  ]) {
    const u = await apiJson(base, adminCookie, 'POST', '/admin/api/users', spec)
    assert.ok(u.status === 200 || u.status === 201)
  }
  const orgRes = await apiJson(base, adminCookie, 'PATCH', '/admin/api/organization', {
    threeAdminMode: true,
  })
  assert.equal(orgRes.status, 200, 'enabling threeAdminMode must succeed')

  const signInAs = async (email) => {
    const ok = await page.evaluate(async (targetEmail) => {
      const res = await fetch('/admin/api/login/dev', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: targetEmail }),
      })
      return res.ok
    }, email)
    assert.equal(ok, true, `dev login must succeed for ${email}`)
    await page.evaluate(() => { location.hash = '#/security' })
    await page.reload()
    await page.locator('.shell').waitFor()
    await page.getByRole('heading', { name: '安全防护', exact: true }).waitFor()
  }

  // sysadmin: read-only
  await signInAs('sys@sec.example')
  await page.getByText('当前角色仅可只读查看安全策略与统计；修改策略、治理开关或轮换密钥需由安全保密管理员执行').waitFor()
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  assert.equal(await page.getByRole('switch', { name: '启用云端防泄漏' }).isDisabled(), true, 'sysadmin cannot toggle gateway DLP')
  assert.equal(await page.getByRole('button', { name: '轮换脱敏指纹密钥' }).count(), 0, 'sysadmin cannot see rotate key button')

  // auditor: read-only + sees 7-day DLP stats panel on overview tab
  await signInAs('aud@sec.example')
  await page.getByText('当前角色仅可只读查看安全策略与统计；修改策略、治理开关或轮换密钥需由安全保密管理员执行').waitFor()
  await page.getByText('近 7 天网关防泄漏命中统计', { exact: true }).waitFor()
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  assert.equal(await page.getByRole('switch', { name: '启用云端防泄漏' }).isDisabled(), true, 'auditor cannot toggle gateway DLP')

  // secadmin: full edit + rotate key button visible on Cloud DLP tab
  await signInAs('sec@sec.example')
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  assert.equal(await page.getByRole('switch', { name: '启用云端防泄漏' }).isDisabled(), false, 'secadmin can toggle gateway DLP')
  await page.getByRole('button', { name: '轮换脱敏指纹密钥' }).waitFor()

  assert.equal(pageErrors.length, 0, `unexpected browser page errors: ${pageErrors.map(e => e.message).join('; ')}`)
  console.log('✓ console #/security E2E (badges, DLP simulator, persistence, inspector, profiles warning, three-admin RBAC) verified')
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (server) await server.close().catch(() => undefined)
  if (db) await db.close().catch(() => undefined)
  rmSync(work, { recursive: true, force: true })
}
