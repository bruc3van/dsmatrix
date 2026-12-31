/**
 * End-to-end browser test for the Enterprise Knowledge Base console UI:
 * creates a space, uploads PDF/PNG/Markdown/CSV/HTML, verifies safe previews
 * (no XSS, PDF iframe, image preview, markdown, CSV table, escaped HTML),
 * assigns permissions via org tree, links via profile (blocks archive 409),
 * approves an employee submission, and checks audit logs & overview.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { captureConsoleFailureArtifacts, launchConsoleWindow } from './lib/console-e2e-harness.mjs'

export const KNOWLEDGE_CONSOLE_SECTIONS = [
  'core-preview',
  'folder-tree',
  'permissions-settings',
  'governance-audit',
  'scoped-manager',
  'project-space',
  'move-dialog',
  'auditor-readonly',
]

const SECTION_DEPENDENCIES = {
  'core-preview': [],
  'folder-tree': ['core-preview'],
  'permissions-settings': ['core-preview'],
  'governance-audit': ['core-preview'],
  'scoped-manager': ['core-preview', 'permissions-settings'],
  'project-space': ['core-preview', 'permissions-settings'],
  'move-dialog': ['core-preview', 'folder-tree', 'project-space'],
  'auditor-readonly': ['core-preview', 'permissions-settings', 'scoped-manager'],
}

export function parseKnowledgeConsoleArgs(argv = process.argv.slice(2)) {
  const requested = []
  let listSections = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--list-sections') {
      listSections = true
    } else if (arg === '--section') {
      const value = argv[++i] ?? ''
      requested.push(...value.split(',').map((s) => s.trim()).filter(Boolean))
    } else if (arg.startsWith('--section=')) {
      requested.push(...arg.slice('--section='.length).split(',').map((s) => s.trim()).filter(Boolean))
    } else {
      throw new Error(`check-knowledge-console: unknown argument ${JSON.stringify(arg)}`)
    }
  }
  const allowed = new Set(KNOWLEDGE_CONSOLE_SECTIONS)
  for (const name of requested) {
    if (!allowed.has(name)) {
      throw new Error(
        `check-knowledge-console: unknown section ${JSON.stringify(name)} (expected one of: ${KNOWLEDGE_CONSOLE_SECTIONS.join(', ')})`,
      )
    }
  }
  if (requested.length === 0) {
    return { listSections, sections: new Set(KNOWLEDGE_CONSOLE_SECTIONS) }
  }
  const expanded = new Set()
  const addWithDeps = (name) => {
    if (expanded.has(name)) return
    for (const dep of SECTION_DEPENDENCIES[name] ?? []) addWithDeps(dep)
    expanded.add(name)
  }
  for (const name of requested) addWithDeps(name)
  return { listSections, sections: expanded }
}

async function main() {
  const { listSections, sections } = parseKnowledgeConsoleArgs(process.argv.slice(2))
  if (listSections) {
    console.log(KNOWLEDGE_CONSOLE_SECTIONS.join('\n'))
    return
  }

const root = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'dsmatrix-kb-console-e2e-'))
let db
let server
let browser
let page
let pageErrors = []
let consoleErrors = []
let profRes = null
let projId = ''

try {
  const cfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'e'.repeat(40),
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: 'kb-console-e2e',
    DSMATRIX_TENANT_NAME: 'KB Console E2E',
    DSMATRIX_GATEWAY: 'none',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-kb-e2e',
    DSMATRIX_DEV_LOGIN: '1',
    DSMATRIX_KNOWLEDGE_DIR: join(work, 'blobs'),
  })
  db = await openDb('sqlite:' + join(work, 'server.sqlite'))
  server = await createApp({ config: cfg, db })
  const base = await server.listen()
  cfg.publicUrl = base

  const launched = await launchConsoleWindow({ work, consoleUrl: base + '/console/', rootDir: root })
  browser = launched.browser
  page = launched.page
  pageErrors = launched.pageErrors
  consoleErrors = launched.consoleErrors

  await page.locator('#bootstrap-token').waitFor({ timeout: 30_000 })
  const forcedLang = process.env.DSMATRIX_CONSOLE_LANG
  if (forcedLang === 'zh' || forcedLang === 'en') {
    await page.evaluate((code) => {
      localStorage.setItem('dsmatrix-console-lang', code)
    }, forcedLang)
    await page.reload()
    await page.locator('#bootstrap-token').waitFor({ timeout: 30_000 })
  }
  await page.locator('#bootstrap-token').fill('boot-kb-e2e')
  await page.getByRole('button', { name: /登录并开始初始化|Sign in to start setup/ }).click()
  await page.locator('.shell').waitFor()

  // Navigate to Knowledge Base
  await page.locator('aside.sidebar nav a[data-nav-id="knowledge"]').click()
  await page.getByRole('heading', { level: 1, name: /知识库|Knowledge base/ }).waitFor()

  // Create space via UI (verify auto-generated slug from Chinese name, then manual override)
  await page.getByRole('button', { name: /新建知识库|New knowledge base/ }).first().click()
  const dlg = page.locator('dialog[open]')
  await dlg.waitFor()
  await dlg.locator('input').nth(0).fill('研发知识库')
  assert.equal(await dlg.locator('input').nth(1).inputValue(), 'eng-kb', 'slug should auto-generate from Chinese space name')
  await dlg.locator('input').nth(1).fill('custom-eng-kb')
  await dlg.locator('input').nth(0).fill('研发知识库二期')
  assert.equal(await dlg.locator('input').nth(1).inputValue(), 'custom-eng-kb', 'manual slug edit must not be overwritten')
  await dlg.locator('input').nth(1).fill('eng-kb')
  await dlg.getByRole('button', { name: /创建|Create/ }).click()
  await page.waitForURL(/#\/knowledge\/kbs_/)
  const spaceId = /#\/knowledge\/(kbs_[^/?]+)/.exec(page.url())[1]

  // Upload PDF, PNG, Markdown, CSV, and XSS HTML via real filechooser UI
  const pdfPath = join(work, 'guide.pdf')
  const pngPath = join(work, 'pixel.png')
  const mdPath = join(work, 'readme.md')
  const csvPath = join(work, 'team.csv')
  const htmlPath = join(work, 'danger.html')
  writeFileSync(pdfPath, '%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n')
  writeFileSync(pngPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64'))
  writeFileSync(mdPath, '# 研发规范\n- **规则一**\n- `code`')
  writeFileSync(csvPath, 'name,role\nAlice,admin\nBob,member\n')
  writeFileSync(htmlPath, '<script>window.__kbXss = true</script><div>raw</div>')

  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: /^(上传文档|Upload files)$/ }).click(),
  ])
  await chooser.setFiles([pdfPath, pngPath, mdPath, csvPath, htmlPath])
  await page.getByText('guide.pdf').first().waitFor({ timeout: 15_000 })
  await page.getByText('danger.html').first().waitFor()

  // Verify previews (PDF HTTP 200, PNG naturalWidth > 0, Markdown, CSV styled table.data, escaped HTML)
  const previewRow = async (name) => {
    const row = page.locator('tr', { hasText: name }).first()
    await row.getByRole('button', { name: /预览|Preview/ }).click()
    await page.locator('dialog[open]').waitFor()
  }
  const closeDlg = async () => {
    await page.locator('dialog[open]').getByRole('button', { name: /关闭|Close/ }).last().click()
    await page.locator('dialog[open]').waitFor({ state: 'hidden' })
  }

  const pdfRespPromise = page.waitForResponse(res => res.url().includes('/preview') && res.request().method() === 'HEAD')
  await previewRow('guide.pdf')
  const pdfHead = await pdfRespPromise
  assert.equal(pdfHead.status(), 200, 'PDF preview HEAD must return 200')
  await page.locator('iframe.kb-pdf-frame').waitFor()
  await closeDlg()

  await previewRow('pixel.png')
  const imgLocator = page.locator('img.kb-image-preview')
  await imgLocator.waitFor()
  await page.waitForFunction(() => {
    const img = document.querySelector('img.kb-image-preview')
    return img !== null && img.complete && img.naturalWidth > 0
  })
  await closeDlg()

  await previewRow('readme.md')
  await page.locator('.kb-markdown strong').waitFor()
  await closeDlg()

  await previewRow('team.csv')
  await page.locator('.kb-csv-wrap table.data td', { hasText: 'Alice' }).waitFor()
  await closeDlg()

  await previewRow('danger.html')
  await page.locator('.kb-source-code').waitFor()
  const xssTriggered = await page.evaluate(() => window.__kbXss === true)
  assert.equal(xssTriggered, false, 'HTML preview must not execute script')
  await closeDlg()

  if (sections.has('folder-tree')) {
  // Verify nested folder tree creation, breadcrumbs, expand/collapse, and uploading into a nested folder
  await page.locator('.kb-tree-sidebar').getByRole('button', { name: /新建文件夹|New folder/ }).click()
  const folderDlg = page.locator('dialog[open]')
  await folderDlg.waitFor()
  await folderDlg.locator('input').fill('guides/2026')
  await folderDlg.getByRole('button', { name: /创建|Create/ }).click()
  await folderDlg.waitFor({ state: 'detached' })

  const guidesNode = page.locator('.kb-tree-row[data-folder-path="guides"]')
  const guides2026Node = page.locator('.kb-tree-row[data-folder-path="guides/2026"]')
  await guidesNode.waitFor()
  await guides2026Node.waitFor()
  assert.match(await page.locator('.kb-breadcrumbs').innerText(), /^(根目录|Root)\s*\/\s*guides\s*\/\s*2026$/)

  // Case-insensitive conflict on createFolder returns HTTP 200 with canonical existing path and created=false
  const dupFolderRes = await page.evaluate(async (sid) => {
    const res = await fetch(`/admin/api/kb/spaces/${encodeURIComponent(sid)}/folders`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'GUIDES/2026' }),
    })
    return { status: res.status, body: await res.json() }
  }, spaceId)
  assert.equal(dupFolderRes.status, 200, 'case-insensitive duplicate folder must return 200')
  assert.equal(dupFolderRes.body.path, 'guides/2026', 'duplicate folder must return canonical casing')
  assert.equal(dupFolderRes.body.created, false, 'duplicate folder must return created=false')

  // Collapse & expand parent folder in the tree
  await guidesNode.locator('.kb-tree-toggle').click()
  assert.equal(await guides2026Node.count(), 0, 'collapsing parent folder hides nested child node')
  await guidesNode.locator('.kb-tree-toggle').click()
  await guides2026Node.waitFor()
  await guides2026Node.click()

  const nestedNotePath = join(work, 'release-notes.md')
  writeFileSync(nestedNotePath, '# Release Notes 2026')
  const [nestedChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: /^(上传文档|Upload files)$/ }).click(),
  ])
  await nestedChooser.setFiles([nestedNotePath])
  await page.locator('.kb-tree-row[data-folder-path="guides/2026"] .kb-tree-count', { hasText: '1' }).waitFor({ timeout: 15_000 })
  await page.locator('.kb-tree-row[data-folder-path="guides"] .kb-tree-count', { hasText: '1' }).waitFor()
  await page.locator('.kb-tree-row[data-folder-path="guides/2026"]').click()
  await page.locator('.kb-tree-row[data-folder-path="guides/2026"] .kb-tree-toggle').click()
  await page.locator('.kb-tree-row.kb-tree-leaf', { hasText: 'release-notes.md' }).waitFor()
  assert.equal(await page.locator('.kb-tree-row.kb-tree-leaf', { hasText: 'release-notes.md' }).count(), 1)
  console.log('✓ nested knowledge base folder tree, breadcrumbs, collapse/expand, and subtree upload verified')
  }

  if (sections.has('permissions-settings')) {
  // Create auditor user & member user, then assign permission via orgTreePicker UI and save
  await page.evaluate(async () => {
    await fetch('/admin/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Auditor', email: 'aud@kb.e2e', role: 'auditor', password: 'Password123' }),
    })
  })
  await page.locator(`a[href="#/knowledge/${spaceId}/permissions"]`).click()
  await page.getByRole('group', { name: /知识库权限角色|Knowledge base permission roles/ }).getByRole('button', { name: /访问权限|Viewers/ }).click()
  await page.locator('.org-picker').first().waitFor()
  await page.locator('.org-picker-row.root').click()
  await page.locator('.savebar').getByRole('button', { name: /保存权限设置|Save permissions/ }).click()
  await page.getByText(/已保存权限设置|Permissions saved/).waitFor()

  // Profile links space -> archive button shows profile name in toast
  profRes = await page.evaluate(async (sid) => {
    const res = await fetch('/admin/api/profiles', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Eng KB Profile', spec: { knowledgeLibrary: [sid] } }),
    })
    return { status: res.status, body: await res.json() }
  }, spaceId)
  assert.equal(profRes.status, 200)
  await page.locator(`a[href="#/knowledge/${spaceId}/settings"]`).click()
  assert.equal(await page.getByLabel(/允许客户端下载文档|Allow clients to download documents/).count(), 0, 'download control checkbox must not be rendered')
  const descField = page.getByLabel(/简介|Description/)
  await descField.waitFor()
  await descField.fill('Updated KB description')
  await page.getByRole('button', { name: /保存设置|Save settings|保存/ }).click()
  await page.getByText(/已保存知识库设置|Knowledge base settings saved/).waitFor()
  await page.reload()
  await page.getByLabel(/简介|Description/).waitFor()
  assert.equal(await page.getByLabel(/简介|Description/).inputValue(), 'Updated KB description', 'updated space settings persist across reload')
  await page.getByRole('button', { name: /归档知识库|Archive knowledge base/ }).click()
  await page.locator('dialog[open]').getByRole('button', { name: /归档|Archive/ }).click()
  await page.getByText(/Eng KB Profile/).first().waitFor()

  // Create a real employee submission and verify review UI + download link
  await page.evaluate(async (sid) => {
    const memberRes = await fetch('/admin/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alice', email: 'alice@kb.e2e', role: 'member' }),
    })
    const member = await memberRes.json()
    await fetch(`/admin/api/kb/spaces/${sid}/permissions`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ permissions: [{ targetType: 'user', targetId: member.id, permission: 'read' }] }),
    })
  }, spaceId)
  }

  if (sections.has('governance-audit')) {
  // Verify overview, volume free metric, governance panels under Security -> Access & governance, and audit pages
  await page.locator('aside.sidebar nav a[data-nav-id="knowledge"]').click()
  await page.locator('.kb-quota-strip').getByText(/挂载卷余量|Volume free/).waitFor()
  await page.locator('aside.sidebar nav a[href="#/devices"]').click()
  await page.locator('.tabs a[href="#/distribution"]').click()
  await page.locator('a[href="#/security/governance"]').click()
  await page.locator('section.panel .panel-head h2', { hasText: /三员分立治理模式|Three-admin separation mode/ }).waitFor()
  await page.locator('section.panel .panel-head h2', { hasText: /知识库委派治理策略|Knowledge delegation policy/ }).waitFor()
  const switches = page.locator('button[role="switch"]')
  assert.equal(await switches.count(), 3, 'governance tab must render 3 standard Switch controls (personal mode, idle timeout, cross-department)')
  const personalSwitch = page.getByRole('switch', { name: /允许员工切换回个人模式|Allow switching to personal mode/ })
  const beforePersonal = await personalSwitch.getAttribute('aria-checked')
  await personalSwitch.click()
  const toastNode = page.locator('.toasts .toast').last()
  await toastNode.waitFor()
  const expectedAfter = beforePersonal === 'true' ? 'false' : 'true'
  await page.waitForFunction(
    (expected) => {
      const buttons = [...document.querySelectorAll('button[role="switch"]')]
      const target = buttons.find(el => /允许员工切换回个人模式|Allow switching to personal mode/.test(el.getAttribute('aria-label') ?? ''))
      return target !== undefined && target.getAttribute('aria-checked') === expected
    },
    expectedAfter,
  )
  await personalSwitch.click()
  await page.waitForFunction(
    (expected) => {
      const buttons = [...document.querySelectorAll('button[role="switch"]')]
      const target = buttons.find(el => /允许员工切换回个人模式|Allow switching to personal mode/.test(el.getAttribute('aria-label') ?? ''))
      return target !== undefined && target.getAttribute('aria-checked') === expected
    },
    beforePersonal,
  )
  await page.locator('nav a[href="#/overview"]').click()
  await page.locator('main.content').getByRole('heading', { level: 1, name: /概览|Overview/ }).waitFor()
  await page.locator('nav a[href="#/audit"]').click()
  await page.locator('main.content tbody tr', { hasText: /创建了知识库|Created a knowledge base/ }).waitFor()
  }

  if (sections.has('scoped-manager')) {
  // Verify scoped space manager login only sees Knowledge base nav item
  const mgrLoginStatus = await page.evaluate(async (sid) => {
    const uRes = await fetch('/admin/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'SpaceMgr', email: 'mgr@kb.e2e', role: 'member' }),
    })
    const mgr = await uRes.json()
    const dept = await (await fetch('/admin/api/departments', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'AuditDept' }),
    })).json()
    const users = await (await fetch('/admin/api/users', { credentials: 'same-origin' })).json()
    const audUser = users.find(u => u.email === 'aud@kb.e2e')
    if (audUser) {
      await fetch(`/admin/api/users/${audUser.id}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ departmentId: dept.id }),
      })
    }
    await fetch(`/admin/api/kb/spaces/${sid}/permissions`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pathPrefix: '',
        permissions: [
          { targetType: 'user', targetId: mgr.id, permission: 'manage', pathPrefix: '' },
          { targetType: 'department', targetId: dept.id, permission: 'manage', pathPrefix: '' },
        ],
      }),
    })
    const loginRes = await fetch('/admin/api/login/dev', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'mgr@kb.e2e' }),
    })
    return loginRes.status
  }, spaceId)
  assert.equal(mgrLoginStatus, 200, 'delegated space manager login should succeed')
  await page.goto(`${base}/console/#/overview`)
  await page.reload()
  await page.waitForURL(/#\/knowledge/)
  await page.getByText(/知识库管理员|KB manager/).waitFor()
  assert.equal(await page.locator('aside.sidebar nav a').count(), 1, 'scoped manager only sees knowledge base nav')
  assert.equal(await page.locator('aside.sidebar nav a[data-nav-id="knowledge"]').count(), 1)
  await page.goto(`${base}/console/#/knowledge/${spaceId}/documents`)
  await page.locator('tbody tr', { hasText: 'guide.pdf' }).getByRole('button', { name: /操作|actions/i }).click()
  assert.equal(await page.getByRole('menuitem', { name: /文档权限|Document permissions/ }).count(), 0, 'console must not expose document/folder permission editing')
  await page.keyboard.press('Escape')

  // Verify permissions page shows read-only folder sharers section
  await page.goto(`${base}/console/#/knowledge/${spaceId}/permissions`)
  await page.getByText(/文件夹分享人授权（只读）|Folder sharers \(read-only\)/).waitFor()
  }

  if (sections.has('project-space')) {
  // Verify project space creation, user-only permission model, and exclusion from profile KB picker
  projId = await page.evaluate(async () => {
    const res = await fetch('/admin/api/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'boot-kb-e2e' }),
    })
    if (res.status !== 200) return ''
    const created = await fetch('/admin/api/kb/spaces', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Project X', slug: 'project-x', spaceType: 'project', syncPolicy: 'auto' }),
    })
    return (await created.json()).id ?? ''
  })
  assert.ok(projId, 'project space should be created')
  await page.goto(`${base}/console/#/knowledge`)
  await page.reload()
  const typeFilterGroup = page.getByRole('group', { name: /知识库类型筛选|Filter by knowledge base type/ })
  await typeFilterGroup.waitFor()
  await typeFilterGroup.getByRole('button', { name: /项目知识库|Project KB/ }).click()
  await page.locator('tbody tr', { hasText: 'Project X' }).waitFor()
  assert.equal(await page.locator('tbody tr').count(), 1, 'project type filter shows only project spaces')
  await typeFilterGroup.getByRole('button', { name: /部门知识库|Department KB/ }).click()
  assert.equal(await page.locator('tbody tr', { hasText: 'Project X' }).count(), 0, 'department type filter hides project spaces')
  await typeFilterGroup.getByRole('button', { name: /全部|All/ }).click()
  await page.locator('tbody tr', { hasText: 'Project X' }).waitFor()

  await page.goto(`${base}/console/#/knowledge/${projId}/settings`)
  await page.locator('.field', { hasText: /知识库类型|Knowledge base type/ }).getByText(/项目知识库|Project KB/).waitFor()
  await page.goto(`${base}/console/#/knowledge/${projId}/permissions`)
  await page.reload()
  await page.getByText(/项目知识库仅支持显式成员池授权|Project knowledge bases use explicit member pools only/).waitFor()
  await page.getByText(/文件夹分享人授权（只读）|Folder sharers \(read-only\)/).waitFor()

  // Verify service accounts appear in knowledge space Maintain permission picker so admins can grant archive permission directly.
  const kbSvcId = await page.evaluate(async () => {
    const usersRes = await fetch('/admin/api/users', { credentials: 'same-origin' })
    const users = await usersRes.json()
    const activeOwner = users.find((u) => u.status === 'active' && u.role !== 'auditor' && u.role !== 'secadmin')
    if (!activeOwner) return ''
    const created = await fetch('/admin/api/service-accounts', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '归档专用机器人', ownerUserId: activeOwner.id }),
    })
    return (await created.json()).id ?? ''
  })
  assert.ok(kbSvcId, 'service account should be created for KB picker verification')
  await page.goto(`${base}/console/#/knowledge/${spaceId}/permissions`)
  await page.reload()
  await page.getByRole('button', { name: /维护权限|Editors|Maintain/ }).click()
  await page.getByText(/归档专用机器人（服务账号）|归档专用机器人 \(service account\)/i).waitFor()

  // Verify profile KB picker greys out project spaces with explicit disabled state & reason while keeping department spaces selectable
  await page.goto(`${base}/console/#/profiles/${profRes.body.id}/extensions`)
  await page.reload()
  await page.getByRole('button', { name: /从知识库选择|Select from knowledge base/ }).click()
  const kbPickerDialog = page.locator('dialog[open]')
  await kbPickerDialog.waitFor()
  const disabledProjectCard = kbPickerDialog.locator('.check.disabled', { hasText: 'Project X' })
  await disabledProjectCard.waitFor()
  assert.equal(await disabledProjectCard.locator('input[type="checkbox"]').isDisabled(), true, 'project space checkbox must be disabled in profile KB picker')
  await disabledProjectCard.getByText(/项目知识库仅通过成员池授权，不支持绑定到场景包|Project knowledge bases use explicit member pools only and cannot be linked to profiles/).waitFor()
  await kbPickerDialog.locator('.dialog-foot').getByRole('button', { name: /取消|Cancel/ }).click()
  await kbPickerDialog.waitFor({ state: 'hidden' })
  }

  if (sections.has('move-dialog')) {
  // Verify Move-to directory tree dialog (same-space move into nested folder + cross-space move into Project X)
  await page.goto(`${base}/console/#/knowledge/${spaceId}/documents`)
  await page.reload()
  await page.locator('tbody tr', { hasText: 'readme.md' }).waitFor()
  await page.locator('tbody tr', { hasText: 'readme.md' }).getByRole('button', { name: /操作|actions/i }).click()
  await page.getByRole('menuitem', { name: /移动到…|Move to…/ }).click()
  const moveDlg = page.locator('dialog[open]')
  await moveDlg.waitFor()
  await moveDlg.locator('.kb-move-tree [role="treeitem"][data-folder-path="guides"] .kb-tree-toggle').click()
  await moveDlg.locator('.kb-move-tree [role="treeitem"][data-folder-path="guides/2026"]').click()
  await moveDlg.locator('.dialog-foot').getByRole('button', { name: /移动到此处|Move here/ }).click()
  await moveDlg.waitFor({ state: 'detached' })
  const guidesRowAfterMove = page.locator('.kb-tree-row[data-folder-path="guides"]')
  await guidesRowAfterMove.waitFor()
  if (await guidesRowAfterMove.getAttribute('aria-expanded') === 'false') {
    await guidesRowAfterMove.locator('.kb-tree-toggle').click()
  }
  await page.locator('.kb-tree-row[data-folder-path="guides/2026"]').click()
  await page.locator('tbody tr', { hasText: 'readme.md' }).waitFor()

  await page.locator('tbody tr', { hasText: 'readme.md' }).getByRole('button', { name: /操作|actions/i }).click()
  await page.getByRole('menuitem', { name: /移动到…|Move to…/ }).click()
  const crossMoveDlg = page.locator('dialog[open]')
  await crossMoveDlg.waitFor()
  await crossMoveDlg.locator('select').selectOption(projId)
  await crossMoveDlg.locator('.kb-move-tree [role="treeitem"][data-folder-path=""]').waitFor()
  await crossMoveDlg.locator('.dialog-foot').getByRole('button', { name: /移动到此处|Move here/ }).click()
  await crossMoveDlg.waitFor({ state: 'detached' })
  await page.goto(`${base}/console/#/knowledge/${projId}/documents`)
  await page.reload()
  await page.locator('tbody tr', { hasText: 'readme.md' }).waitFor()
  console.log('✓ console knowledge directory-tree move dialog (same-space and cross-space) verified')
  }

  if (sections.has('auditor-readonly')) {
  // Verify auditor sees read-only permissions view even if inheriting space manage via department
  const audStatus = await page.evaluate(async () => {
    const res = await fetch('/admin/api/login/dev', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'aud@kb.e2e' }),
    })
    return res.status
  })
  assert.equal(audStatus, 200, 'auditor login should succeed')
  await page.goto(`${base}/console/#/knowledge/${spaceId}/permissions`)
  await page.reload()
  await page.locator('.tabs a[aria-current="page"]', { hasText: /访问与维护权限|Permissions/ }).waitFor()
  assert.equal(await page.locator('.org-picker').count(), 0, 'auditor must not see interactive orgTreePicker')
  assert.equal(await page.getByRole('button', { name: /保存权限设置|Save permissions/ }).count(), 0, 'auditor must not see save permissions button')
  }

  assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.map(String).join('; ')}`)
  console.log(`✓ enterprise knowledge base console E2E passed (sections=${[...sections].join(',')})`)
} catch (error) {
  await captureConsoleFailureArtifacts('knowledge-console', { page, pageErrors, consoleErrors, rootDir: root })
  throw error
} finally {
  if (browser !== undefined) await browser.close().catch(() => undefined)
  if (server !== undefined) await server.close().catch(() => undefined)
  else if (db !== undefined) await db.close().catch(() => undefined)
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await main()
}
