/**
 * End-to-end browser test for the Security Guardrails & Gateway DLP Console UI:
 * - Verifies #/security hard/soft control badges, live DLP sample simulator,
 *   policy save persistence, and effective member policy inspector.
 * - Verifies three-admin RBAC in the browser UI (sysadmin/auditor read-only vs
 *   secadmin editable + HMAC rotation button visible).
 * - Verifies #/profiles/:id quick templates and offline Python warning callout.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { apiJson, captureConsoleFailureArtifacts, launchConsoleWindow } from './lib/console-e2e-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'dsmatrix-security-console-e2e-'))
let db
let server
let browser
let page
let pageErrors = []
let consoleErrors = []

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

  const launched = await launchConsoleWindow({
    work,
    consoleUrl: base + '/console/',
    rootDir: root,
    logConsoleErrors: true,
  })
  browser = launched.browser
  page = launched.page
  pageErrors = launched.pageErrors
  consoleErrors = launched.consoleErrors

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

  // 3. Verify default Cloud DLP observe-only mode (enabled=true, action=audit), switch to 自动脱敏, verify duplicate custom DLP rule ID guard & dirty scope across hashchange, then save
  const gwEnableSwitch = page.getByRole('switch', { name: '启用云端防泄漏' })
  assert.equal(await gwEnableSwitch.getAttribute('aria-checked'), 'true', 'new tenant must default Cloud DLP to enabled (observe mode)')
  assert.equal(
    await page.getByRole('group', { name: '默认处置方式' }).getByRole('button', { name: '仅记录（观察）' }).getAttribute('aria-pressed'),
    'true',
    'new tenant Cloud DLP default mode must be audit',
  )
  await page.getByRole('button', { name: '切换为自动脱敏' }).click()
  assert.equal(
    await page.getByRole('group', { name: '默认处置方式' }).getByRole('button', { name: '自动脱敏' }).getAttribute('aria-pressed'),
    'true',
    'guidance CTA must switch draft mode to 自动脱敏',
  )

  // Verify openAddCustomRuleDialog blocks duplicate rule IDs and focuses the ID input (M11-5)
  await page.getByRole('button', { name: '新增自定义规则' }).click()
  const customRuleDialog1 = page.locator('dialog[open]')
  await customRuleDialog1.waitFor()
  await customRuleDialog1.getByPlaceholder('corp-secret-token').fill('corp-tok-1')
  await customRuleDialog1.getByPlaceholder('CORP-TOK-[0-9A-Z]{16}').fill('CORP-TOK-[0-9A-Z]{16}')
  await customRuleDialog1.getByRole('button', { name: '添加规则' }).click()
  await customRuleDialog1.waitFor({ state: 'hidden' })

  await page.getByRole('button', { name: '新增自定义规则' }).click()
  const customRuleDialog2 = page.locator('dialog[open]')
  await customRuleDialog2.waitFor()
  const dupIdInput = customRuleDialog2.getByPlaceholder('corp-secret-token')
  await dupIdInput.fill('corp-tok-1')
  await customRuleDialog2.getByPlaceholder('CORP-TOK-[0-9A-Z]{16}').fill('CORP-TOK-[0-9A-Z]{16}')
  await customRuleDialog2.getByRole('button', { name: '添加规则' }).click()
  await customRuleDialog2.getByText('已存在相同规则 ID，请使用其他标识', { exact: true }).waitFor()
  assert.equal(await dupIdInput.getAttribute('aria-invalid'), 'true', 'duplicate custom DLP rule ID must mark ID input invalid')
  assert.equal(await dupIdInput.evaluate(el => el === document.activeElement), true, 'duplicate custom DLP rule ID must focus ID input')
  await customRuleDialog2.getByRole('button', { name: '取消' }).click()
  await customRuleDialog2.waitFor({ state: 'detached' })

  // Verify dirty scope '#/security' survives hashchange navigation inside #/security/* without leave prompt
  await page.evaluate(() => { location.hash = '#/security/overview' })
  await page.getByText('近 7 天无敏感信息命中', { exact: true }).waitFor()
  await page.locator('.savebar').waitFor()
  assert.equal(await page.locator('dialog[open]').count(), 0, 'in-scope #/security hashchange must not trigger leave confirmation')
  await page.evaluate(() => { location.hash = '#/security/dlp' })
  await page.getByText('云端防泄漏（网关检测）', { exact: true }).waitFor()
  assert.equal(await page.getByRole('switch', { name: '启用云端防泄漏' }).getAttribute('aria-checked'), 'true', 'unsaved DLP draft must survive #/security hashchange')

  await page.locator('.tabs a', { hasText: '客户端规则' }).click()
  await page.getByText('客户端默认安全规则', { exact: true }).waitFor()
  // PTC script isolation switch must be auto-locked enabled when default file/network guardrails are active
  const ptcSwitch = page.getByRole('switch', { name: '禁止脚本直接读写系统' })
  assert.equal(await ptcSwitch.getAttribute('aria-checked'), 'true')
  assert.equal(await ptcSwitch.isDisabled(), true, 'PTC isolation switch must be locked on while file/network guardrails depend on it')
  await page.getByRole('group', { name: '默认防护级别' }).getByRole('button', { name: '宽松' }).click()
  await page.getByRole('switch', { name: '保护敏感文件与凭据目录' }).click()
  assert.equal(await page.getByRole('switch', { name: '禁止脚本直接读写系统' }).isDisabled(), false, 'PTC isolation switch unlocks once file/network guardrails are off')
  await page.getByRole('group', { name: '默认防护级别' }).getByRole('button', { name: '标准' }).click()
  await page.getByText('显式拒绝优先于白名单；evil.com 仅匹配裸域、*.evil.com 仅匹配子域名，如需同时覆盖两者请同时填写', { exact: true }).waitFor()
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

  // 5. Profile editor unified permission modes, offline Python warning, security tier card & fine-tool linkage
  await page.evaluate((id) => { location.hash = '#/profiles/' + id + '/tools' }, profileId)
  await page.getByRole('heading', { name: '安全测试场景包' }).waitFor()
  const readonlyModeBtn = page.getByRole('button', { name: /只读问答/ })
  await readonlyModeBtn.click()
  assert.equal(await readonlyModeBtn.getAttribute('aria-pressed'), 'true', 'selected permission mode card must set aria-pressed=true')
  await page.getByText('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本').waitFor()
  // Fine-grained tool details stay collapsed by default; opening shows domain-covered lock badges.
  const fineDetails = page.locator('details.schedule-advanced', { hasText: '精细工具例外与拦截提示' })
  assert.equal(await fineDetails.getAttribute('open'), null, 'fine-grained tool exceptions must be collapsed by default')
  await fineDetails.locator('summary').click()
  const lockedBashCard = fineDetails.locator('label.check', { hasText: '禁用运行终端命令' })
  await lockedBashCard.getByText('已由能力域禁用', { exact: true }).waitFor()
  assert.equal(await lockedBashCard.locator('input[type="checkbox"]').isDisabled(), true, 'domain-covered tool checkbox must be locked disabled')
  // Independent security tier card reflects tenant default (strict saved in step 3).
  await page.getByRole('group', { name: '客户端安全防护级别' }).getByRole('button', { name: '沿用默认（严格）' }).waitFor()
  const docOfficeModeBtn = page.getByRole('button', { name: /文档分析与办公/ })
  await docOfficeModeBtn.click()
  assert.equal(await docOfficeModeBtn.getAttribute('aria-pressed'), 'true', 'switching mode card must update aria-pressed')
  assert.equal(
    await page.getByText('禁用命令行与代码执行后，依赖离线 Python 运行时的文档和表格处理技能将无法执行脚本').count(),
    0,
    'offline Python warning callout must hide when terminal capability is allowed',
  )
  // Filesystem partial state allows clicking '允许读写' directly to recover.
  await fineDetails.locator('label.check', { hasText: '禁用写入文件' }).locator('input[type="checkbox"]').click()
  await page.locator('.setting-row', { hasText: '文件系统与文档' }).getByText('部分受限', { exact: true }).waitFor()
  await page.getByRole('group', { name: '文件系统与文档' }).getByRole('button', { name: '允许读写', exact: true }).click()
  assert.equal(await page.locator('.setting-row', { hasText: '文件系统与文档' }).getByText('部分受限', { exact: true }).count(), 0)
  // CUA approval-required resets cleanly via '重置为不限制'.
  await page.getByRole('group', { name: '桌面操控策略' }).getByRole('button', { name: '需审批', exact: true }).click()
  await page.getByRole('button', { name: '重置为不限制', exact: true }).click()
  assert.equal(
    await page.getByRole('group', { name: '桌面操控策略' }).getByRole('button', { name: '允许', exact: true }).getAttribute('aria-pressed'),
    'true',
    'reset to unrestricted must clear cua approval-required back to enabled',
  )
  // Narrow viewport (390px) must stack setting rows without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 })
  const narrowOverflow = await page.evaluate(() => {
    const main = document.querySelector('main.main') ?? document.documentElement
    return main.scrollWidth - main.clientWidth
  })
  assert.ok(narrowOverflow <= 2, `narrow 390px profile tools view must not overflow horizontally, got ${narrowOverflow}px`)
  await page.setViewportSize({ width: 1280, height: 800 })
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
  assert.equal(await page.getByRole('switch', { name: '模型出站响应敏感信息观察审计' }).isDisabled(), true, 'sysadmin cannot toggle observeResponses')
  assert.equal(await page.getByRole('button', { name: '轮换脱敏指纹密钥' }).count(), 0, 'sysadmin cannot see rotate key button')

  // auditor: read-only + sees 7-day DLP stats panel on overview tab
  await signInAs('aud@sec.example')
  await page.getByText('当前角色仅可只读查看安全策略与统计；修改策略、治理开关或轮换密钥需由安全保密管理员执行').waitFor()
  await page.getByText('近 7 天网关防泄漏命中统计', { exact: true }).waitFor()
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  assert.equal(await page.getByRole('switch', { name: '启用云端防泄漏' }).isDisabled(), true, 'auditor cannot toggle gateway DLP')
  assert.equal(await page.getByRole('switch', { name: '模型出站响应敏感信息观察审计' }).isDisabled(), true, 'auditor cannot toggle observeResponses')

  // secadmin: full edit + observeResponses toggle persistence + rotate key button visible on Cloud DLP tab
  await signInAs('sec@sec.example')
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  assert.equal(await page.getByRole('switch', { name: '启用云端防泄漏' }).isDisabled(), false, 'secadmin can toggle gateway DLP')
  const observeSwitch = page.getByRole('switch', { name: '模型出站响应敏感信息观察审计' })
  assert.equal(await observeSwitch.isDisabled(), false, 'secadmin can toggle observeResponses')
  assert.equal(await observeSwitch.getAttribute('aria-checked'), 'false')
  await observeSwitch.click()
  await page.getByRole('button', { name: '保存' }).click()
  await page.getByText('安全策略已保存').waitFor()
  await page.reload()
  await page.locator('.shell').waitFor()
  await page.locator('.tabs a', { hasText: '云端防泄漏' }).click()
  assert.equal(
    await page.getByRole('switch', { name: '模型出站响应敏感信息观察审计' }).getAttribute('aria-checked'),
    'true',
    'observeResponses toggle must persist across reload',
  )
  await page.getByRole('button', { name: '轮换脱敏指纹密钥' }).waitFor()

  assert.equal(pageErrors.length, 0, `unexpected browser page errors: ${pageErrors.map(e => e.message).join('; ')}`)
  console.log('✓ console #/security E2E (badges, DLP simulator, persistence, inspector, profiles warning, three-admin RBAC) verified')
} catch (error) {
  await captureConsoleFailureArtifacts('console-security', { page, pageErrors, consoleErrors, rootDir: root })
  throw error
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (server) await server.close().catch(() => undefined)
  if (db) await db.close().catch(() => undefined)
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
