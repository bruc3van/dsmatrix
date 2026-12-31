/**
 * End-to-end browser test for batch uploading a folder of skills in the console:
 * signs in via bootstrap token, seeds one pre-existing skill, selects a real
 * disk folder containing multiple skill subfolders (with nested scripts, .git
 * metadata, node_modules, and a non-skill directory), previews and uploads them,
 * and verifies persisted files in the skill detail view.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { captureConsoleFailureArtifacts, launchConsoleWindow } from './lib/console-e2e-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'dsmatrix-console-skills-batch-'))
const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
  DSMATRIX_SERVER_SECRET: 'd'.repeat(40),
  PORT: '0',
  HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'skills-batch-e2e',
  DSMATRIX_TENANT_NAME: 'Skills Batch E2E',
  DSMATRIX_GATEWAY: 'none',
  DSMATRIX_BOOTSTRAP_TOKEN: 'boot-skills-batch',
  DSMATRIX_DEV_LOGIN: '1',
  DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
})
const server = await createApp({ config, db: await openDb('sqlite:' + join(work, 'server.sqlite')) })
let browser
let page
let pageErrors = []
let consoleErrors = []

try {
  const base = await server.listen()
  config.publicUrl = base

  // Prepare real skill folders on disk
  const bundleDir = join(work, 'skill-bundle')
  const write = (rel, content) => {
    const file = join(bundleDir, rel)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, content)
  }
  write('code-review/SKILL.md', '---\nname: code-review\ndescription: Automated PR checklist\n---\n\n# Code Review\n')
  write('code-review/scripts/lint.py', 'print("lint ok")\n')
  write('code-review/.git/config', '[core]\n\trepositoryformatversion = 0\n')
  write('sql-audit/SKILL.md', '---\nname: sql-audit\ndescription: Check SQL migrations\n---\n\n# SQL Audit\n')
  write('sql-audit/scripts/check.sh', '#!/usr/bin/env bash\necho ok\n')
  write('existing-skill/SKILL.md', '---\nname: existing-skill\ndescription: Newer version\n---\n\n# Existing Updated\n')
  write('notes/readme.txt', 'not a skill directory\n')
  write('.git/HEAD', 'ref: refs/heads/main\n')
  write('node_modules/ignored-pkg/SKILL.md', '# Ignored\n')

  // Prepare a clean folder with no ignored files and no non-skill directories
  const cleanBundleDir = join(work, 'clean-skill-bundle')
  mkdirSync(join(cleanBundleDir, 'clean-skill'), { recursive: true })
  writeFileSync(
    join(cleanBundleDir, 'clean-skill', 'SKILL.md'),
    '---\nname: clean-skill\ndescription: Clean folder test\n---\n\n# Clean Skill\n',
  )

  const launched = await launchConsoleWindow({ work, consoleUrl: base + '/console/', rootDir: root })
  browser = launched.browser
  page = launched.page
  pageErrors = launched.pageErrors
  consoleErrors = launched.consoleErrors

  await page.locator('#bootstrap-token').waitFor({ timeout: 30_000 })
  await page.locator('#bootstrap-token').fill('boot-skills-batch')
  await page.getByRole('button', { name: /登录并开始初始化|Sign in to start setup/ }).click()
  await page.locator('.shell').waitFor()

  // Seed one pre-existing skill via console session fetch so conflict detection triggers
  await page.evaluate(async () => {
    const res = await fetch('/admin/api/skills/existing-skill', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Existing Skill',
        distribution: 'optional',
        files: { 'SKILL.md': '# Existing Old\n' },
      }),
    })
    if (!res.ok) throw new Error('seed failed: ' + res.status)
  })

  await page.evaluate(() => { location.hash = '#/skills' })
  const batchBtn = page.getByRole('button', { name: /批量导入文件夹|Batch import folder/ })
  await batchBtn.waitFor()

  const officePanel = page.locator('section.panel', { has: page.locator('h2', { hasText: /内置办公安全核心包|Built-in safe office core/ }) })
  await officePanel.waitFor()
  await officePanel.getByRole('button', { name: /启用 4 个办公 Skill|Enable 4 office skills/ }).waitFor()
  const officePanelText = await officePanel.innerText()
  assert.equal(
    /查看上游快照|View upstream snapshot|许可证：|License:|office-core-|seed 不会覆盖|will not be overwritten/u.test(officePanelText),
    false,
    'office panel must not render upstream snapshot/license footer or seed jargon warning',
  )

  const chooserPromise = page.waitForEvent('filechooser')
  await batchBtn.click()
  const chooser = await chooserPromise
  await chooser.setFiles(bundleDir)

  const dialog = page.locator('dialog').last()
  await dialog.waitFor()
  const dialogText = await dialog.innerText()
  assert.match(dialogText, /code-review/)
  assert.match(dialogText, /sql-audit/)
  assert.match(dialogText, /existing-skill/)
  assert.match(dialogText, /\.git/)
  assert.match(dialogText, /notes/)
  assert.equal(/\b(?:null|false)\b/u.test(await dialog.locator('.skill-batch-summary').innerText()), false, 'batch summary must not render literal null/false')
  assert.equal(/\b(?:null|false)\b/u.test(await dialog.locator('.skill-batch-toolbar').innerText()), false, 'batch toolbar must not render literal null/false')

  // Re-pick a clean folder (no ignored files, no non-skill directories, no conflicts) and confirm no literal null/false renders
  const cleanChooserPromise = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: /重新选择文件夹|Choose another folder/ }).click()
  const cleanChooser = await cleanChooserPromise
  await cleanChooser.setFiles(cleanBundleDir)
  await dialog.getByText('clean-skill', { exact: true }).waitFor()
  assert.equal(/\b(?:null|false)\b/u.test(await dialog.locator('.skill-batch-summary').innerText()), false, 'clean batch summary must not render literal null/false')
  assert.equal(/\b(?:null|false)\b/u.test(await dialog.locator('.skill-batch-toolbar').innerText()), false, 'clean batch toolbar must not render literal null/false')

  // Re-pick the main bundle folder to continue the upload verification
  const repickPromise = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: /重新选择文件夹|Choose another folder/ }).click()
  const repickChooser = await repickPromise
  await repickChooser.setFiles(bundleDir)
  await dialog.getByText('code-review', { exact: true }).waitFor()

  // Expand file list of the first item to confirm script is included and .git is excluded
  const firstDetails = dialog.locator('.skill-batch-files').first()
  await firstDetails.locator('summary').click()
  const fileListText = await firstDetails.innerText()
  assert.match(fileListText, /scripts\/lint\.py/)
  assert.equal(fileListText.includes('.git'), false)

  // Default selection only picks the 2 new skills (skipping existing-skill)
  const uploadBtn = dialog.getByRole('button', { name: /上传 2 个 Skill|Upload 2 skill\(s\)/ })
  await uploadBtn.waitFor()
  await uploadBtn.click()
  await page.locator('dialog').waitFor({ state: 'detached' })

  // Verify the newly created skills appear on the list and carry scripts
  await page.getByText('code-review').waitFor()
  await page.getByText('sql-audit').waitFor()

  await page.evaluate(() => { location.hash = '#/skills/code-review' })
  await page.getByRole('tab', { name: 'scripts/lint.py' }).waitFor()
  await page.getByRole('tab', { name: 'scripts/lint.py' }).click()
  const editorVal = await page.locator('textarea.skill').inputValue()
  assert.equal(editorVal, 'print("lint ok")\n')
  assert.equal(await page.getByRole('tab', { name: '.git/config' }).count(), 0)

  // Verify existing-skill was not overwritten
  const existingDetail = await page.evaluate(async () => {
    const res = await fetch('/admin/api/skills/existing-skill', { credentials: 'same-origin' })
    return res.json()
  })
  assert.equal(existingDetail.files['SKILL.md'], '# Existing Old\n')

  // Seed a multi-file script submission through the real market.submitSkill service path
  const createdUser = await page.evaluate(async () => {
    const createUser = await fetch('/admin/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Submitter', email: 'sub@corp.example', role: 'member' }),
    })
    if (!createUser.ok) throw new Error('create user failed: ' + createUser.status)
    return createUser.json()
  })
  await server.market.submitSkill(createdUser.id, {
    skillId: 'script-sync-demo',
    title: 'Script Sync Demo',
    description: 'Automated script submission',
    files: {
      'SKILL.md': '---\nname: script-sync-demo\ndescription: Sync demo\n---\n# Sync Demo\n',
      'scripts/sync.py': 'import urllib.request\nprint("sync")\n',
      'scripts/run.sh': '#!/usr/bin/env bash\npython3 scripts/sync.py\n',
    },
    note: 'Please review scripts',
  })
  await page.evaluate(() => { location.hash = '#/skills?tab=submissions' })
  await page.getByText('Script Sync Demo').waitFor()
  await page.getByText('Script Sync Demo').click()
  const reviewDialog = page.locator('dialog').last()
  await reviewDialog.waitFor()
  const reviewText = await reviewDialog.innerText()
  assert.match(reviewText, /2 个脚本文件|2 script file/)
  assert.match(reviewText, /网络请求|Network access/)
  await reviewDialog.getByRole('tab', { name: /scripts\/sync\.py/ }).click()
  assert.match(await reviewDialog.locator('pre.submission-code').innerText(), /urllib\.request/)
  // Switching back to a non-script file must not render literal "null" in the file header.
  await reviewDialog.getByRole('tab', { name: /^SKILL\.md$/ }).click()
  const headerText = await reviewDialog.locator('.submission-file-editor .subsection-head').innerText()
  assert.equal(headerText.trim(), 'SKILL.md', 'non-script file tab header must not render literal null')
  const dialogBox = await reviewDialog.boundingBox()
  assert.ok(dialogBox !== null && dialogBox.width >= 900, `wide review dialog should be >= 900px on 1280px viewport, got ${dialogBox?.width}`)
  assert.ok(await reviewDialog.getByRole('button', { name: /下载 \.zip 审计|Download \.zip for audit/ }).isVisible())
  await reviewDialog.getByRole('button', { name: /审核通过并上架|Approve & Publish/ }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })

  const published = await page.evaluate(async () => {
    const res = await fetch('/admin/api/skills/script-sync-demo', { credentials: 'same-origin' })
    return res.json()
  })
  assert.equal(published.files['scripts/sync.py'], 'import urllib.request\nprint("sync")\n')
  assert.equal(published.files['scripts/run.sh'], '#!/usr/bin/env bash\npython3 scripts/sync.py\n')

  // Submit an update to an existing skill and verify overwrite diff fetches full files (not array indices)
  await server.market.submitSkill(createdUser.id, {
    skillId: 'script-sync-demo',
    title: 'Script Sync Demo v2',
    description: 'Updated scripts',
    files: {
      'SKILL.md': '---\nname: script-sync-demo\ndescription: Sync demo\n---\n# Sync Demo\n',
      'scripts/sync.py': 'import urllib.request\nprint("sync v2")\n',
      'references/notes.md': '# Notes\n',
    },
    note: 'Update sync script',
  })
  await page.evaluate(() => { location.hash = '#/skills' })
  await page.evaluate(() => { location.hash = '#/skills?tab=submissions' })
  await page.getByText('Script Sync Demo v2').waitFor()
  await page.getByText('Script Sync Demo v2').click()
  const overwriteDialog = page.locator('dialog').last()
  await overwriteDialog.waitFor()
  await overwriteDialog.getByText(/新增 1 个，修改 1 个，删除 1 个|1 added, 1 modified, 1 removed/).waitFor()
  await overwriteDialog.locator('footer.dialog-foot').getByRole('button', { name: /关闭|Close/ }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })

  // Issue #52 regression: picking plugins from a market source must load initial entries after dialog mount.
  const marketIndexServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({
      format: 1,
      title: { en: 'Local Market Source', zh: '本地插件来源' },
      plugins: [
        {
          name: 'dsh-demo-pick',
          title: { en: 'Demo Picker Plugin', zh: '演示挑选插件' },
          description: { en: 'Verifies browseDialog loads after DOM mount.', zh: '验证挑选插件弹窗在挂载后加载首屏列表。' },
          author: 'DSMatrix',
          versions: [
            {
              version: '1.0.0',
              publishTimestamp: 1735000000,
              engines: { dsh: '>=0.1.0' },
              source: { type: 'npm' },
            },
          ],
        },
      ],
    }))
  })
  await new Promise((resolve) => marketIndexServer.listen(0, '127.0.0.1', resolve))
  try {
    const marketIndexUrl = `http://127.0.0.1:${marketIndexServer.address().port}/index.json`
    const addSourceRes = await page.evaluate(async (url) => {
      const res = await fetch('/admin/api/market/sources', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url }),
      })
      return { ok: res.ok, status: res.status }
    }, marketIndexUrl)
    assert.equal(addSourceRes.ok, true, `adding local market index source must succeed (got ${addSourceRes.status})`)
    await page.evaluate(() => { location.hash = '#/market/sources' })
    await page.getByText(/本地插件来源|Local Market Source/).waitFor()
    await page.getByRole('button', { name: /挑选插件|Pick plugins/ }).click()
    const pickDialog = page.locator('dialog[open]').last()
    await pickDialog.waitFor()
    await pickDialog.locator('.pick-row', { hasText: /演示挑选插件|Demo Picker Plugin/ }).waitFor()
    await pickDialog.locator('footer.dialog-foot').getByRole('button', { name: /关闭|Close/ }).click()
    await page.locator('dialog').waitFor({ state: 'detached' })
  } finally {
    marketIndexServer.close()
  }

  // Once all built-in office skills exist (even when customized), the onboarding panel and callouts must stay hidden.
  const officeState = await page.evaluate(async () => {
    const seedRes = await fetch('/admin/api/office-skills/seed', { method: 'POST', credentials: 'same-origin' })
    if (!seedRes.ok) throw new Error('office seed failed: ' + seedRes.status)
    const detailRes = await fetch('/admin/api/skills/docx', { credentials: 'same-origin' })
    if (!detailRes.ok) throw new Error('fetch docx failed: ' + detailRes.status)
    const detail = await detailRes.json()
    const putRes = await fetch('/admin/api/skills/docx', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: detail.title,
        description: detail.description,
        distribution: 'optional',
        files: detail.files,
      }),
    })
    if (!putRes.ok) throw new Error('customize docx failed: ' + putRes.status)
    const catalogRes = await fetch('/admin/api/office-skills', { credentials: 'same-origin' })
    if (!catalogRes.ok) throw new Error('fetch office catalog failed: ' + catalogRes.status)
    return catalogRes.json()
  })
  assert.equal(officeState.skills.filter(item => item.status === 'missing').length, 0)
  assert.equal(officeState.skills.find(item => item.id === 'docx')?.status, 'customized')

  await page.evaluate(() => { location.hash = '#/skills' })
  await page.locator('.resource-grid').getByText('Word 文档', { exact: true }).waitFor()
  assert.equal(
    await page.locator('section.panel', { has: page.locator('h2', { hasText: /内置办公安全核心包|Built-in safe office core/ }) }).count(),
    0,
    'office onboarding panel must not render when all built-in office skills already exist',
  )
  assert.equal(await page.locator('.callout').count(), 0, 'skills library must not render lingering callout banners when all office skills exist')

  assert.deepEqual(pageErrors, [], 'console must not emit uncaught page errors')
  console.log('console-skills-batch: PASS')
} catch (error) {
  await captureConsoleFailureArtifacts('console-skills-batch', { page, pageErrors, consoleErrors, rootDir: root })
  throw error
} finally {
  if (browser !== undefined) await browser.close().catch(() => undefined)
  await server.close().catch(() => undefined)
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
