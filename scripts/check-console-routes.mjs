/**
 * End-to-end browser route smoke test across all 24 console page modules (`apps/console/src/page-*.ts`):
 * - Seeds realistic tenant fixtures under "迪思矩阵科技有限公司" (department, member, profile, skill,
 *   MCP service, knowledge space) on a real SQLite server with direct gateway enabled.
 * - Traverses every top-level and detail hash route in Chinese (`zh`), verifying headings,
 *   seeded entity rendering, theme switcher, about dialog, audit hash-chain verification,
 *   and 401 export redirect suppression without uncaught page or console errors.
 * - Switches console locale to English (`en`) and verifies translated headings across core routes.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { apiJson, captureConsoleFailureArtifacts, launchConsoleWindow } from './lib/console-e2e-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

describe('console full-route browser smoke (24 page modules)', () => {
  test('renders all 24 console page modules in zh/en, verifies audit chain, theme menu, three-admin matrix, and 401 export redirect', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-console-routes-e2e-'))
    let db
    let server
    let browser
    let page
    let pageErrors = []
    let consoleErrors = []

    try {
      const cfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: 'r'.repeat(40),
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_TENANT_ID: 'dsmatrix-demo',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-routes-e2e',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb-blobs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
      })
      db = await openDb('sqlite:' + join(work, 'server.sqlite'))
      server = await createApp({ config: cfg, db })
      const base = await server.listen()
      cfg.publicUrl = base

      const boot = await apiJson(base, null, 'POST', '/admin/api/session', { token: 'boot-routes-e2e' })
      assert.equal(boot.status, 200, 'bootstrap session must succeed')
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')

      const deptRes = await apiJson(base, adminCookie, 'POST', '/admin/api/departments', {
        name: '平台研发部',
      })
      assert.ok(deptRes.status === 200 || deptRes.status === 201)
      const deptId = deptRes.json.id

      const memberRes = await apiJson(base, adminCookie, 'POST', '/admin/api/users', {
        name: '李明',
        email: 'liming@dsmatrix.example',
        role: 'member',
        departmentId: deptId,
      })
      assert.ok(memberRes.status === 200 || memberRes.status === 201)
      const memberId = memberRes.json.id

      const profileRes = await apiJson(base, adminCookie, 'POST', '/admin/api/profiles', {
        name: '研发标准场景包',
        description: '用于验证全路由挂载与详情渲染',
        spec: { tools: { deny: ['cua'] } },
      })
      assert.ok(profileRes.status === 200 || profileRes.status === 201)
      const profileId = profileRes.json.id
      const bindProfileRes = await apiJson(base, adminCookie, 'POST', '/admin/api/bindings', {
        profileId, targetType: 'user', targetId: memberId,
      })
      assert.ok(bindProfileRes.status === 200 || bindProfileRes.status === 201)

      const skillRes = await apiJson(base, adminCookie, 'PUT', '/admin/api/skills/corp-coding-guide', {
        title: '企业编码规范指南',
        description: '统一代码风格与安全红线',
        distribution: 'optional',
        files: { 'SKILL.md': '---\nname: corp-coding-guide\n---\n\n# 企业编码规范指南\n' },
      })
      assert.equal(skillRes.status, 200)

      const mcpRes = await apiJson(base, adminCookie, 'PUT', '/admin/api/mcps/corp-search', {
        title: '企业知识检索服务',
        distribution: 'optional',
        proxy: false,
        config: {
          name: 'corp-search',
          transport: 'streamable-http',
          url: 'https://mcp.dsmatrix.example/mcp',
          enabled: true,
        },
      })
      assert.equal(mcpRes.status, 200)

      const kbRes = await apiJson(base, adminCookie, 'POST', '/admin/api/kb/spaces', {
        name: '技术架构知识库',
        slug: 'tech-arch',
        description: '研发架构设计文档空间',
      })
      assert.ok(kbRes.status === 200 || kbRes.status === 201)
      const spaceId = kbRes.json.id

      const svcRes = await apiJson(base, adminCookie, 'POST', '/admin/api/service-accounts', {
        name: '自动化巡检账号',
        ownerUserId: memberId,
        departmentId: deptId,
      })
      assert.equal(svcRes.status, 201)
      const svcId = svcRes.json.id

      const tokRes = await apiJson(base, adminCookie, 'POST', '/admin/api/runners/tokens', {
        name: '研发节点注册令牌',
        departmentId: deptId,
        labels: ['linux'],
        maxUses: 1,
      })
      assert.equal(tokRes.status, 201)
      const { generateKeyPairSync } = await import('node:crypto')
      const rKey = generateKeyPairSync('ed25519')
      const regRes = await apiJson(base, null, 'POST', '/v1/runner/register', {
        token: tokRes.json.token,
        name: 'runner-demo-01',
        labels: ['linux'],
        publicKey: rKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      })
      assert.equal(regRes.status, 201)

      const schedRes = await apiJson(base, adminCookie, 'POST', '/admin/api/schedules', {
        name: '每日研发巡检',
        ownerUserId: svcId,
        prompt: '执行研发巡检',
        scheduleKind: 'cron',
        scheduleExpr: '0 9 * * *',
        timeZone: 'Asia/Shanghai',
        runnerLabels: ['linux'],
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 600,
      })
      assert.equal(schedRes.status, 201)
      assert.ok(typeof schedRes.json.next_run_at === 'number' && schedRes.json.next_run_at > Date.now(), 'cron schedule must compute future next_run_at')
      const trigRes = await apiJson(base, adminCookie, 'POST', `/admin/api/schedules/${schedRes.json.id}/trigger`, {})
      assert.equal(trigRes.status, 201)
      const seededRunId = trigRes.json.id

      // Seed a managed virtual-desktop workspace, physical device, pending takeover approvals, IM binding, and personal_synced schedules.
      const nowMs = Date.now()
      const physAgentRuntime = JSON.stringify({
        pythonKind: 'local', pythonVersion: '3.14.4', installedVersion: '3.12.14', bundledVersion: '3.12.14',
        mode: 'local-first', trust: 'official-signed', integrity: 'ok', officeLibraries: 'partial',
      })
      await db.run(
        `INSERT INTO devices (
           id, tenant_id, user_id, public_key, platform, arch, client_version, hostname,
           status, created_at, last_seen_at, device_kind, remote_dispatch_enabled, agent_runtime
         ) VALUES
           ($1, $2, $3, 'pk-vd', 'linux', 'x64', '2.4.0', 'cloud-vd-01', 'active', $4, $4, 'web_managed', 1, NULL),
           ($5, $2, $3, 'pk-phys', 'darwin', 'arm64', '2.4.0', 'macbook-pro-01', 'active', $4, $4, 'desktop', 1, $8),
           ($6, $2, $7, 'pk-svc-vd', 'linux', 'x64', '2.4.0', 'svc-cloud-vd-01', 'active', $4, $4, 'web_managed', 1, NULL)`,
        ['dev-vd-demo-01', 'dsmatrix-demo', memberId, nowMs, 'dev-phys-demo-01', 'dev-svc-vd-01', svcId, physAgentRuntime],
      )
      await db.run(
        `INSERT INTO web_workspaces (
           id, tenant_id, user_id, device_id, workspace_kind, vnc_internal_endpoint, status, volume_ref,
           disk_quota_bytes, memory_limit_bytes, internal_endpoint,
           last_active_at, started_at, stopped_at, updated_at
         ) VALUES
           ($1, $2, $3, $4, 'virtual_desktop', 'http://127.0.0.1:6080', 'running', $5, 5368709120, 2147483648, 'http://127.0.0.1:18080', $6, $6, NULL, $6),
           ($7, $2, $8, $9, 'virtual_desktop', 'http://127.0.0.1:6081', 'running', $10, 5368709120, 2147483648, 'http://127.0.0.1:18081', $6, $6, NULL, $6)`,
        ['ws-demo-01', 'dsmatrix-demo', memberId, 'dev-vd-demo-01', 'dsmatrix-workspace-demo-01', nowMs - 60_000, 'ws-svc-vd-01', svcId, 'dev-svc-vd-01', 'dsmatrix-workspace-svc-vd-01'],
      )
      const humanRunId = 'run-human-demo-01'
      await db.run(
        `INSERT INTO task_runs (
           id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id,
           required_labels_json, allowed_models_json, allowed_mcp_ids_json, allowed_skill_ids_json, allowed_kb_space_ids_json,
           kb_preload_files, security_profile, prompt, status, attempt, max_attempts, timed_out, cancelled, queued_at,
           input_tokens, cache_read_tokens, output_tokens, cost_micros, mcp_calls, denial_count
         ) VALUES (
           $1, $2, NULL, 'manual', $3, $3, NULL, 'dev-vd-demo-01',
           '[]', '[]', '[]', '[]', '[]',
           0, 'strict', '机密个人任务提示词', 'running', 1, 1, 0, 0, $4,
           120, 0, 40, 0, 0, 0
         )`,
        [humanRunId, 'dsmatrix-demo', memberId, nowMs - 30_000],
      )
      // Verify managed service-account schedule rejects human-owned targetDeviceId (Issue #7)
      // while accepting service-account-owned targetDeviceId.
      const schedHumanTargetDenied = await apiJson(base, adminCookie, 'POST', '/admin/api/schedules', {
        name: '非法跨主体定向巡检',
        ownerUserId: svcId,
        prompt: '检查桌面状态',
        scheduleKind: 'cron',
        scheduleExpr: '0 10 * * *',
        timeZone: 'Asia/Shanghai',
        targetDeviceId: 'dev-vd-demo-01',
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 600,
      })
      assert.equal(schedHumanTargetDenied.status, 400, 'managed service-account schedule must reject human member targetDeviceId')
      assert.equal(schedHumanTargetDenied.json.error, 'target_device_owner_mismatch')
      const schedTargetRes = await apiJson(base, adminCookie, 'POST', '/admin/api/schedules', {
        name: '定向桌面巡检',
        ownerUserId: svcId,
        prompt: '检查桌面状态',
        scheduleKind: 'cron',
        scheduleExpr: '0 10 * * *',
        timeZone: 'Asia/Shanghai',
        targetDeviceId: 'dev-svc-vd-01',
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 600,
      })
      assert.equal(schedTargetRes.status, 201)
      assert.equal(schedTargetRes.json.target_device_id, 'dev-svc-vd-01', 'schedule save must persist service-account-owned targetDeviceId')
      const schedListRes = await apiJson(base, adminCookie, 'GET', '/admin/api/schedules')
      assert.equal(schedListRes.status, 200)
      assert.equal(
        schedListRes.json.find((j) => j.id === schedTargetRes.json.id)?.target_device_id,
        'dev-svc-vd-01',
        'schedule list must return persisted target_device_id',
      )
      await db.run(
        `INSERT INTO approval_requests (
           id, tenant_id, run_id, user_id, approver_user_id, device_id, runner_id, kind, tool_name,
           reason, payload_json, screenshot_sha256, status, created_at, expires_at
         ) VALUES
           ($1, $2, $3, $4, NULL, $5, NULL, 'desktop_takeover', 'request_human_takeover', '云端虚拟桌面验证码接管', '{}', NULL, 'pending', $6, $7),
           ($8, $2, $3, $4, NULL, $9, NULL, 'desktop_takeover', 'request_human_takeover', '物理桌面本地验证接管', '{}', NULL, 'pending', $6, $7),
           ($10, $2, $11, $12, $12, 'dev-vd-demo-01', NULL, 'tool_approval', 'mcp__personal__mail', '员工个人隐私审批测试', '{}', NULL, 'pending', $6, $7)`,
        ['apr-vd-demo-01', 'dsmatrix-demo', seededRunId, svcId, 'dev-svc-vd-01', nowMs, nowMs + 300_000, 'apr-phys-demo-01', 'dev-phys-demo-01', 'apr-human-private-01', humanRunId, memberId],
      )
      await db.run(
        `INSERT INTO im_channel_bindings (
           id, tenant_id, provider, external_chat_id, target_kind, target_user_id, target_job_id, target_device_id, enabled, created_at, updated_at
         ) VALUES ($1, $2, 'feishu', 'oc_demo_chat_01', 'web_workspace', $3, NULL, 'dev-vd-demo-01', 1, $4, $4)`,
        ['imb-demo-01', 'dsmatrix-demo', memberId, nowMs],
      )
      await db.run(
        `INSERT INTO scheduled_jobs (
           id, tenant_id, name, owner_user_id, prompt, schedule_kind, schedule_expr, time_zone,
           runner_labels_json, allowed_models_json, allowed_mcp_ids_json, allowed_skill_ids_json, allowed_kb_space_ids_json,
           kb_preload_files, permission_mode, security_profile, overlap_policy, max_concurrency, max_attempts, timeout_seconds,
           enabled, next_run_at, last_run_status, source_kind, source_device_id, external_schedule_id, created_at, updated_at
         ) VALUES
           ($1, $2, $3, $4, 'p', 'daily', '09:00', 'Asia/Shanghai', '[]', '[]', '[]', '[]', '[]', 0, 'workspace-write', 'strict', 'skip', 1, 1, 600, 1, $5, NULL, 'personal_synced', 'dev-demo-1', 'ext-active-1', $6, $6),
           ($7, $2, $8, $4, 'p', 'daily', '10:00', 'Asia/Shanghai', '[]', '[]', '[]', '[]', '[]', 0, 'workspace-write', 'strict', 'skip', 1, 1, 600, 1, $5, 'admin_disable_requested', 'personal_synced', 'dev-demo-1', 'ext-pending-1', $6, $6)`,
        ['sch-pers-active', 'dsmatrix-demo', '个人活跃日程', memberId, nowMs + 3_600_000, nowMs, 'sch-pers-pending', '个人待停用日程'],
      )

      const launched = await launchConsoleWindow({
        work,
        consoleUrl: base + '/console/',
        rootDir: root,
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
      await page.locator('#bootstrap-token').fill('boot-routes-e2e')
      await page.getByRole('button', { name: '登录并开始初始化', exact: true }).click()
      await page.locator('.shell').waitFor()
      await page.locator('.workspace-name', { hasText: '迪思矩阵科技有限公司' }).waitFor()

      // Capture persistent shell, sidebar, and scrollable nav DOM references to assert zero-flicker reuse across route transitions
      await page.evaluate(() => {
        const shellEl = document.querySelector('.shell')
        const sidebarEl = document.querySelector('aside.sidebar')
        const navEl = document.querySelector('aside.sidebar nav.nav')
        window.__dsmatrixShellRef = shellEl
        window.__dsmatrixSidebarRef = sidebarEl
        window.__dsmatrixNavRef = navEl
        if (sidebarEl && navEl) {
          sidebarEl.style.height = '320px'
          navEl.scrollTop = 64
        }
      })

      const assertPersistentShellIntact = async (label) => {
        const state = await page.evaluate(() => {
          const shellEl = document.querySelector('.shell')
          const sidebarEl = document.querySelector('aside.sidebar')
          const navEl = document.querySelector('aside.sidebar nav.nav')
          return {
            sameShell: shellEl !== null && shellEl === window.__dsmatrixShellRef,
            sameSidebar: sidebarEl !== null && sidebarEl === window.__dsmatrixSidebarRef,
            sameNav: navEl !== null && navEl === window.__dsmatrixNavRef,
            scrollTop: navEl ? navEl.scrollTop : -1,
          }
        })
        assert.equal(state.sameShell, true, `persistent .shell DOM node must be reused across navigation (${label})`)
        assert.equal(state.sameSidebar, true, `persistent aside.sidebar DOM node must be reused across navigation (${label})`)
        assert.equal(state.sameNav, true, `persistent aside.sidebar nav.nav DOM node must be reused across navigation (${label})`)
        assert.ok(state.scrollTop >= 40, `sidebar nav scrollTop must be preserved across navigation (${label}), got ${state.scrollTop}`)
      }

      const navigateAndVerify = async (hash, expectedHeading, extraCheck) => {
        await page.evaluate((nextHash) => {
          location.hash = nextHash
        }, hash)
        await page.getByRole('heading', { level: 1, name: expectedHeading, exact: true }).waitFor()
        if (extraCheck) await extraCheck()
      }

      // 1. page-overview.ts
      await navigateAndVerify('#/overview', '概览')
      await assertPersistentShellIntact('#/overview')

      // 2. page-profiles.ts (list + detail)
      await navigateAndVerify('#/profiles', '场景包', async () => {
        await page.getByText('研发标准场景包', { exact: true }).waitFor()
      })
      await assertPersistentShellIntact('#/profiles')
      await navigateAndVerify(`#/profiles/${profileId}`, '研发标准场景包', async () => {
        const nameEditBtn = page.getByRole('button', { name: '编辑名称', exact: true })
        await nameEditBtn.click()
        const dlg = page.getByRole('dialog', { name: '编辑名称与说明' })
        await dlg.waitFor()
        const nameInput = dlg.getByLabel('名称', { exact: true })
        const prevName = await nameInput.inputValue()
        await nameInput.fill(prevName + '（草稿）')
        await dlg.getByRole('button', { name: '确定', exact: true }).click()
        await dlg.waitFor({ state: 'detached' })
        const savebar = page.locator('.savebar')
        await savebar.waitFor({ state: 'visible' })
        const dockMetrics = await savebar.evaluate((el) => {
          const rect = el.getBoundingClientRect()
          const sidebarRight = document.querySelector('aside.sidebar')?.getBoundingClientRect().right ?? 0
          return { width: rect.width, bottomGap: window.innerHeight - rect.bottom, sidebarRight, innerWidth: window.innerWidth }
        })
        assert.ok(dockMetrics.bottomGap >= 8, `savebar must float above viewport bottom, got gap=${dockMetrics.bottomGap}`)
        assert.ok(dockMetrics.width < dockMetrics.innerWidth - dockMetrics.sidebarRight, `savebar must be compact floating dock, got width=${dockMetrics.width}`)
        await page.locator('.page-head .badge', { hasText: '未保存' }).waitFor({ state: 'visible' })
        await savebar.getByRole('button', { name: '放弃修改', exact: true }).click()
        await savebar.waitFor({ state: 'hidden' })
      })
      await assertPersistentShellIntact('#/profiles/:id')

      // 3. page-scene-packs.ts
      await navigateAndVerify('#/profiles/templates', '场景模板')

      // 4. page-models.ts
      await navigateAndVerify('#/models', '模型与网关', async () => {
        await page.locator('.kb-quota-strip').getByText('生效额度', { exact: true }).waitFor()
        await page.locator('.kb-quota-strip a[href="#/quotas"]', { hasText: '额度管控' }).waitFor()
      })
      await assertPersistentShellIntact('#/models')

      // 5. page-skills.ts (list + detail + tab stability)
      await navigateAndVerify('#/skills', '能力中心', async () => {
        await page.getByText('企业编码规范指南', { exact: true }).waitFor()
      })
      const skillsTabMetrics = await page.evaluate(() => {
        const htmlStyle = getComputedStyle(document.documentElement)
        const headRect = document.querySelector('.page-head')?.getBoundingClientRect()
        const tabsLink = document.querySelector('.tabs a.active')
        const inactiveLink = document.querySelector('.tabs a:not(.active)')
        const segActive = document.querySelector('.segmented a.active')
        const segInactive = document.querySelector('.segmented a:not(.active)')
        const tabsRect = document.querySelector('.tabs')?.getBoundingClientRect()
        const segRect = document.querySelector('.segmented')?.getBoundingClientRect()
        return {
          scrollbarGutter: htmlStyle.scrollbarGutter,
          headHeight: headRect ? Math.round(headRect.height) : 0,
          tabActiveWeight: tabsLink ? getComputedStyle(tabsLink).fontWeight : '',
          tabInactiveWeight: inactiveLink ? getComputedStyle(inactiveLink).fontWeight : '',
          segActiveWeight: segActive ? getComputedStyle(segActive).fontWeight : '',
          segInactiveWeight: segInactive ? getComputedStyle(segInactive).fontWeight : '',
          tabsWidth: tabsRect ? Math.round(tabsRect.width) : 0,
          segWidth: segRect ? Math.round(segRect.width) : 0,
        }
      })
      assert.equal(skillsTabMetrics.scrollbarGutter, 'stable', 'html must reserve stable scrollbar gutter')
      assert.ok(skillsTabMetrics.headHeight >= 36, `page-head must stay >= 36px, got ${skillsTabMetrics.headHeight}`)
      assert.equal(skillsTabMetrics.tabActiveWeight, '500', 'active tab font-weight must be 500')
      assert.equal(skillsTabMetrics.tabInactiveWeight, '500', 'inactive tab font-weight must be 500')
      assert.equal(skillsTabMetrics.segActiveWeight, '500', 'active segmented item font-weight must be 500')
      assert.equal(skillsTabMetrics.segInactiveWeight, '500', 'inactive segmented item font-weight must be 500')
      await navigateAndVerify('#/skills?tab=submissions', '能力中心', async () => {
        await page.getByText('暂无员工投稿', { exact: true }).waitFor()
      })
      const submissionsTabMetrics = await page.evaluate(() => ({
        headHeight: Math.round(document.querySelector('.page-head')?.getBoundingClientRect().height ?? 0),
        tabsWidth: Math.round(document.querySelector('.tabs')?.getBoundingClientRect().width ?? 0),
        segWidth: Math.round(document.querySelector('.segmented')?.getBoundingClientRect().width ?? 0),
      }))
      assert.equal(submissionsTabMetrics.headHeight, skillsTabMetrics.headHeight, 'page-head height must not jump when switching skill sub-tabs')
      assert.equal(submissionsTabMetrics.tabsWidth, skillsTabMetrics.tabsWidth, 'tabs width must not jump when switching skill sub-tabs')
      assert.equal(submissionsTabMetrics.segWidth, skillsTabMetrics.segWidth, 'segmented width must not jump when switching skill sub-tabs')
      await navigateAndVerify('#/skills/corp-coding-guide', '企业编码规范指南')

      // 6. page-mcps.ts
      await navigateAndVerify('#/mcps', '能力中心', async () => {
        await page.getByText('企业知识检索服务', { exact: true }).waitFor()
      })

      // 7. page-market.ts (approved, blocked, sources, settings)
      await navigateAndVerify('#/market', '能力中心', async () => {
        await page.locator('.tabs a.active[href="#/market"]').waitFor()
        await page.getByRole('group', { name: '插件状态筛选', exact: true }).getByRole('button', { name: /已上架/, pressed: true }).waitFor()
        await page.getByText('暂无已上架插件', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/market/blocked', '能力中心', async () => {
        await page.getByRole('group', { name: '插件状态筛选', exact: true }).getByRole('button', { name: /已禁用/, pressed: true }).waitFor()
        await page.getByText('暂无禁用插件', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/market/sources', '能力中心', async () => {
        await page.getByRole('group', { name: '来源与镜像设置', exact: true }).locator('a.active[href="#/market/sources"]').waitFor()
        await page.getByText('暂无插件来源', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/market/settings', '能力中心', async () => {
        await page.getByRole('group', { name: '来源与镜像设置', exact: true }).locator('a.active[href="#/market/settings"]').waitFor()
        await page.getByRole('button', { name: '保存设置', exact: true }).waitFor()
      })

      // 8. page-knowledge.ts (list + detail)
      await navigateAndVerify('#/knowledge', '知识库', async () => {
        await page.getByText('技术架构知识库', { exact: true }).waitFor()
      })
      await assertPersistentShellIntact('#/knowledge')
      await navigateAndVerify(`#/knowledge/${spaceId}`, '技术架构知识库')
      await page.evaluate(() => {
        const sidebarEl = document.querySelector('aside.sidebar')
        const navEl = document.querySelector('aside.sidebar nav.nav')
        if (sidebarEl) sidebarEl.style.height = ''
        if (navEl) navEl.scrollTop = 0
      })

      // 9. page-members.ts (list + detail)
      await navigateAndVerify('#/members', '成员与身份', async () => {
        await page.getByText('李明', { exact: true }).waitFor()
      })
      await navigateAndVerify(`#/members/${memberId}`, '李明')

      // 10. page-identity.ts
      await navigateAndVerify('#/identity', '成员与身份', async () => {
        await page.locator('.tabs a.active[href="#/identity"]').waitFor()
        await page.getByText('当前生效的登录方式', { exact: true }).waitFor()
      })

      // 11. page-devices.ts (flat 4-tab layout: 本机设备, 云端工作区, 员工接入, 版本与升级; local devices exclude web_managed)
      await navigateAndVerify('#/devices', '终端与工作区', async () => {
        const activeTab = page.locator('.tabs a.active[href="#/devices"]')
        await activeTab.waitFor()
        assert.equal((await activeTab.innerText()).trim(), '本机设备')
        await page.locator('.tabs a[href="#/workspaces"]', { hasText: '云端工作区' }).waitFor()
        await page.getByText('macbook-pro-01', { exact: true }).waitFor()
        await page.locator('tbody tr', { hasText: 'macbook-pro-01' }).getByText('本机 3.14.4 · 部分就绪', { exact: true }).waitFor()
        assert.equal(await page.getByText('cloud-vd-01', { exact: true }).count(), 0, 'web_managed cloud workspace must not appear in local devices list')
        assert.equal(await page.locator('.segmented a', { hasText: '云端工作区' }).count(), 0, 'devices page must not render duplicate second-level endpoint switcher')
        await page.locator('tbody tr', { hasText: 'macbook-pro-01' }).click()
        const devDrawer = page.getByRole('dialog', { name: 'macbook-pro-01' })
        await devDrawer.getByText('自动（本机 Python 优先）', { exact: true }).waitFor()
        await devDrawer.getByText('部分就绪', { exact: true }).waitFor()
        await devDrawer.getByRole('link', { name: '前往场景包配置' }).click()
        await page.getByText('Python 运行时策略', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => location.hash), `#/profiles/${profileId}/advanced`)
      })
      const apiDevicesRes = await apiJson(base, adminCookie, 'GET', '/admin/api/devices')
      assert.equal(apiDevicesRes.status, 200)
      assert.equal(
        apiDevicesRes.json.some((d) => d.device_kind === 'web_managed'),
        false,
        '/admin/api/devices must exclude web_managed devices by default',
      )
      const apiDevicesInvalidRes = await apiJson(base, adminCookie, 'GET', '/admin/api/devices?deviceKind=invalid')
      assert.equal(apiDevicesInvalidRes.status, 400, '/admin/api/devices must reject unknown deviceKind values with 400')
      const apiUpdatesRes = await apiJson(base, adminCookie, 'GET', '/admin/api/client-updates')
      assert.equal(apiUpdatesRes.status, 200)
      assert.equal(apiUpdatesRes.json.fleet.total, 1, '/admin/api/client-updates fleet must count desktop devices only and exclude web_managed')
      const apiWorkspacesRes = await apiJson(base, adminCookie, 'GET', '/admin/api/workspaces')
      assert.equal(apiWorkspacesRes.status, 200)
      assert.equal(
        apiWorkspacesRes.json.workspaces.some((ws) => ws.id === 'ws-svc-vd-01' && ws.userAccountKind === 'service'),
        true,
        '/admin/api/workspaces must include userAccountKind=service for service-account workspaces',
      )
      assert.ok(
        apiWorkspacesRes.json.workspaces.some((ws) => ws.id === 'ws-demo-01' && ws.deviceSync?.deviceId === 'dev-vd-demo-01'),
        '/admin/api/workspaces must include linked deviceSync metadata',
      )

      // 12. page-settings.ts (#/distribution)
      await navigateAndVerify('#/distribution', '终端与工作区', async () => {
        await page.locator('.tabs a.active[href="#/distribution"]').waitFor()
        await page.getByText('客户端下载门户', { exact: true }).waitFor()
        await page.getByText('加入地址', { exact: true }).waitFor()
        await page.getByText('员工通知模板', { exact: true }).waitFor()
      })

      // 13. page-updates.ts
      await navigateAndVerify('#/updates', '终端与工作区', async () => {
        await page.locator('.tabs a.active[href="#/updates"]').waitFor()
        await page.getByText('服务端托管客户端版本', { exact: true }).waitFor()
        await page.getByText('客户端升级策略与下载流控', { exact: true }).waitFor()
        // Dirty policy draft must survive saving download limits inside the same panel without losing savebar or causing a stale dirty lock.
        await page.getByLabel('自动检查更新', { exact: true }).selectOption('on')
        const saveBar = page.locator('.savebar')
        await saveBar.waitFor()
        const limitsBox = page.locator('details.details-box', { hasText: '下载并发与限速' })
        await limitsBox.locator('summary').click()
        await limitsBox.getByLabel('最大并发下载数', { exact: true }).fill('8')
        await limitsBox.getByRole('button', { name: '保存流控设置', exact: true }).click()
        await page.locator('.toasts .toast', { hasText: '已保存下载流控设置，实时生效' }).waitFor()
        assert.equal(await saveBar.isVisible(), true, 'saving download limits must preserve unsaved policy draft savebar')
        assert.ok((await limitsBox.locator('summary').innerText()).includes('并发 8'), 'limits summary must update in place after save')
        await saveBar.getByRole('button', { name: '放弃修改', exact: true }).click()
        await saveBar.waitFor({ state: 'hidden' })
      })

      // 14. page-security.ts (all 4 tabs)
      await navigateAndVerify('#/security', '安全防护', async () => {
        await page.locator('.tabs a.active[href="#/security"]').waitFor()
        await page.getByText('近 7 天无敏感信息命中', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/security/dlp', '安全防护', async () => {
        await page.locator('.tabs a.active[href="#/security/dlp"]').waitFor()
        await page.getByText('云端防泄漏（网关检测）', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/security/client', '安全防护', async () => {
        await page.locator('.tabs a.active[href="#/security/client"]').waitFor()
        await page.getByText('客户端默认安全规则', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/security/governance', '安全防护', async () => {
        await page.locator('.tabs a.active[href="#/security/governance"]').waitFor()
        await page.getByText('单人同时在线设备上限', { exact: true }).waitFor()
      })

      // 15. page-usage.ts (LLM & MCP usage)
      await navigateAndVerify('#/usage', '用量与额度', async () => {
        await page.locator('.tabs a.active[href="#/usage"]').waitFor()
        await page.getByText('暂无请求记录', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/usage/mcp', '用量与额度', async () => {
        await page.locator('.tabs a.active[href="#/usage/mcp"]').waitFor()
        await page.getByText('暂无 MCP 调用记录', { exact: true }).waitFor()
      })

      // 16. page-quotas.ts
      await navigateAndVerify('#/quotas', '用量与额度', async () => {
        await page.locator('.tabs a.active[href="#/quotas"]').waitFor()
        await page.getByText('推荐起步配置', { exact: true }).waitFor()
      })

      // 17. page-audit.ts (including real browser hash-chain verification)
      await navigateAndVerify('#/audit', '审计日志', async () => {
        await page.getByRole('button', { name: '校验日志完整性', exact: true }).click()
        await page.getByText(/校验通过：共 \d+ 条记录，链路完整/u).waitFor()
      })

      // 18. page-branding.ts
      await navigateAndVerify('#/branding', '品牌与个性化', async () => {
        await page.getByText('客户端品牌白标', { exact: true }).waitFor()
      })

      // 19-22. Phase 1 automation views + IA group verification (Plan A + dynamic warnHref)
      const navSnapshot = await page.evaluate(() => {
        const groups = [...document.querySelectorAll('aside.sidebar nav.nav .nav-group')].map((groupEl) => ({
          label: (groupEl.querySelector('.nav-group-label')?.textContent ?? '').trim(),
          ids: [...groupEl.querySelectorAll('a[data-nav-id]')].map((a) => a.getAttribute('data-nav-id') ?? ''),
          hrefs: [...groupEl.querySelectorAll('a[href]')].map((a) => a.getAttribute('href') ?? ''),
        }))
        return { groups }
      })
      const configGroup = navSnapshot.groups.find((g) => g.label === '配置与资产')
      const orgGroup = navSnapshot.groups.find((g) => g.label === '组织与接入')
      const autoGroup = navSnapshot.groups.find((g) => g.label === '自动执行')
      const securityGroup = navSnapshot.groups.find((g) => g.label === '安全与合规')
      assert.deepEqual(configGroup?.ids, ['profiles', 'skills', 'knowledge', 'models', 'usage'], '配置与资产 group must order 场景包, 能力中心, 知识库, 模型与网关, 用量与额度')
      assert.deepEqual(configGroup?.hrefs, ['#/profiles', '#/skills', '#/knowledge', '#/models', '#/usage'], '配置与资产 hrefs must stay canonical when no pending submissions exist')
      assert.deepEqual(orgGroup?.ids, ['members', 'devices', 'im-bindings'], '组织与接入 group must contain 成员与身份, 终端与工作区, IM 机器人')
      assert.deepEqual(orgGroup?.hrefs, ['#/members', '#/devices', '#/im-bindings'], '组织与接入 hrefs must map to #/members, #/devices, #/im-bindings')
      assert.deepEqual(autoGroup?.ids, ['schedules', 'runners'], '自动执行 group must contain 任务与审批 and 执行资源')
      assert.deepEqual(autoGroup?.hrefs, ['#/approvals', '#/runners'], '任务与审批 sidebar link must resolve to #/approvals when pendingApprovals > 0')
      assert.deepEqual(securityGroup?.ids, ['security', 'audit'], '安全与合规 group must contain 安全防护 and 审计日志')
      assert.deepEqual(securityGroup?.hrefs, ['#/security', '#/audit'], '安全与合规 hrefs must map to #/security and #/audit')

      // Clicking warning-badged 任务与审批 from another route lands directly on #/approvals, and switching to 定时任务 tab does not bounce back.
      const tasksNavLink = page.locator('aside.sidebar nav.nav a[data-nav-id="schedules"]')
      await tasksNavLink.click()
      await page.locator('tbody tr', { hasText: '云端虚拟桌面验证码接管' }).waitFor()
      assert.equal(await page.evaluate(() => location.hash), '#/approvals', 'clicking badged 任务与审批 must land directly on #/approvals')
      await page.locator('.tabs a[href="#/schedules"]').click()
      await page.locator('.tabs a.active[href="#/schedules"]').waitFor()
      assert.equal(await page.evaluate(() => location.hash), '#/schedules', 'explicitly clicking 定时任务 tab must stay on #/schedules without redirect loop')

      // Verify member quota override prefill & interaction hint using a temporary member_default rule.
      const tempQuotaResp = await apiJson(base, adminCookie, 'POST', '/admin/api/quotas', {
        targetType: 'llm',
        scopeType: 'member_default',
        period: 'day',
        metric: 'tokens',
        amount: 80000,
        action: 'block',
      })
      assert.equal(tempQuotaResp.status, 200, 'creating temporary member_default quota must succeed')
      const tempQuotaId = tempQuotaResp.json?.id
      assert.ok(tempQuotaId)
      try {
        await navigateAndVerify(`#/members/${memberId}/usage`, '李明', async () => {
          const overrideBtn = page.getByRole('button', { name: '单独覆盖', exact: true })
          await overrideBtn.waitFor()
          await overrideBtn.click()
          const dlg = page.getByRole('dialog', { name: '新建额度' })
          await dlg.waitFor()
          const activeTag = await page.evaluate(() => {
            const el = document.activeElement
            return el instanceof HTMLInputElement ? el.type : ''
          })
          assert.equal(activeTag, 'number', 'override dialog must focus the amount input initially')
          const scopeVal = await dlg.getByLabel('适用范围').inputValue()
          const periodSelect = dlg.getByLabel('统计周期')
          const periodVal = await periodSelect.inputValue()
          const metricVal = await dlg.getByLabel('统计指标').inputValue()
          assert.equal(scopeVal, 'user', 'override dialog must prefill scopeType=user')
          assert.equal(periodVal, 'day', 'override dialog must prefill period=day')
          assert.equal(metricVal, 'tokens', 'override dialog must prefill metric=tokens')
          await dlg.getByText(/保存后将覆盖「.*每位成员（默认）.*」，仅对该成员生效/u).waitFor()
          await periodSelect.focus()
          await periodSelect.selectOption('month')
          await dlg.getByText(/仍同时受「.*每位成员（默认）.*」约束/u).waitFor()
          const periodFocusedAfterChange = await periodSelect.evaluate((el) => document.activeElement === el)
          assert.equal(periodFocusedAfterChange, true, 'changing period must preserve focus without rebuilding the dialog form')
          await dlg.getByRole('button', { name: '取消', exact: true }).click()
          await dlg.waitFor({ state: 'detached' })
        })
      } finally {
        await apiJson(base, adminCookie, 'DELETE', `/admin/api/quotas/${encodeURIComponent(tempQuotaId)}`)
      }

      const meResp = await apiJson(base, adminCookie, 'GET', '/admin/api/me')
      assert.equal(meResp.status, 200)
      assert.equal(typeof meResp.json.features?.orchestrator, 'boolean', 'admin/api/me must expose features.orchestrator boolean')
      assert.equal(typeof meResp.json.features?.virtualDesktop, 'boolean', 'admin/api/me must expose features.virtualDesktop boolean')
      assert.equal(typeof meResp.json.features?.browserPool, 'boolean', 'admin/api/me must expose features.browserPool boolean')
      assert.equal(typeof meResp.json.features?.imGateway, 'boolean', 'admin/api/me must expose features.imGateway boolean')

      await navigateAndVerify('#/service-accounts', '执行资源', async () => {
        await page.getByText('自动化巡检账号', { exact: true }).waitFor()
        // Open 360° service account detail drawer and verify capability snapshot + edit/transfer actions.
        await page.locator('tbody tr', { hasText: '自动化巡检账号' }).getByRole('button', { name: '详情', exact: true }).click()
        const svcDrawer = page.locator('dialog[open]')
        await svcDrawer.waitFor()
        await svcDrawer.getByText('生效场景包与能力快照', { exact: true }).waitFor()
        await svcDrawer.getByText('可用执行节点', { exact: true }).waitFor()
        await svcDrawer.getByRole('button', { name: '移交责任人', exact: true }).waitFor()
        await page.keyboard.press('Escape')
        await svcDrawer.waitFor({ state: 'detached' })
      })
      await navigateAndVerify('#/runners', '执行资源', async () => {
        await page.getByText('runner-demo-01', { exact: true }).waitFor()
        await page.getByText('在线执行节点', { exact: true }).waitFor()
        const tokenDetails = page.locator('details.schedule-advanced', { hasText: '注册令牌管理' })
        await tokenDetails.waitFor()
        await tokenDetails.locator('summary').click()
        await page.getByText('研发节点注册令牌', { exact: true }).waitFor()
        // Enroll a runner via simplified UI modal and verify install-guide modal opens and switches deploy modes.
        await page.getByRole('button', { name: '接入执行节点', exact: true }).click()
        const createDlg = page.getByRole('dialog', { name: '接入执行节点' })
        await createDlg.waitFor()
        await createDlg.getByPlaceholder('例如：研发 Linux 节点').fill('UI 联调节点令牌')
        await createDlg.locator('details.schedule-advanced summary').click()
        await createDlg.getByPlaceholder('例如：linux, office').fill('linux')
        await createDlg.getByRole('button', { name: '生成接入命令', exact: true }).click()
        const guideDlg = page.getByRole('dialog', { name: '接入执行节点' })
        await guideDlg.waitFor()
        await guideDlg.getByRole('button', { name: '独立 Docker', exact: true }).click()
        await guideDlg.getByText('一键注册并启动（独立 Docker）', { exact: true }).waitFor()
        await guideDlg.getByRole('button', { name: 'Linux 主机', exact: true }).click()
        await guideDlg.getByText('第 1 步：注册执行节点', { exact: true }).waitFor()
        await guideDlg.getByRole('button', { name: '稍后接入', exact: true }).click()
        await guideDlg.waitFor({ state: 'detached' })
      })
      await navigateAndVerify('#/schedules', '任务与审批', async () => {
        await page.getByText('每日研发巡检', { exact: true }).waitFor()
        const schedRow = page.locator('tbody tr', { hasText: '每日研发巡检' })
        await schedRow.waitFor()
        const rowText = await schedRow.innerText()
        assert.match(rowText, /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/u, 'next_run_at must display exact timestamp rather than relative "刚刚"')
        assert.equal(rowText.includes('刚刚'), false, 'future next_run_at must never render as 刚刚')
        const pendingRow = page.locator('tbody tr', { hasText: '个人待停用日程' })
        await pendingRow.waitFor()
        const pendingText = await pendingRow.innerText()
        assert.ok(pendingText.includes('李明'), 'personal_synced schedule must display human owner name')
        assert.ok(pendingText.includes('待端侧停用'), 'admin_disable_requested must display 待端侧停用 badge')
        // Verify source filter pills isolate enterprise vs personal_synced schedules.
        await page.locator('.filter-pills').getByRole('button', { name: /^企业定时任务/u }).click()
        await page.locator('tbody tr', { hasText: '个人待停用日程' }).waitFor({ state: 'detached' })
        await page.locator('tbody tr', { hasText: '每日研发巡检' }).waitFor()
        assert.equal(await page.locator('tbody tr', { hasText: '个人待停用日程' }).count(), 0, 'enterprise filter must hide personal_synced schedules')
        await page.locator('.filter-pills').getByRole('button', { name: /^全部/u }).click()
        await page.locator('tbody tr', { hasText: '个人待停用日程' }).waitFor()
        const schedApi = await apiJson(base, adminCookie, 'GET', '/admin/api/schedules')
        assert.equal(schedApi.status, 200)
        const syncedItem = schedApi.json.find((j) => j.id === 'sch-pers-active')
        assert.equal(syncedItem?.prompt, '', 'personal_synced schedule prompt must be redacted from admin API')
        assert.equal(syncedItem?.promptPrivate, true, 'personal_synced schedule must set promptPrivate=true')
      })
      await navigateAndVerify('#/runs', '任务与审批', async () => {
        await page.getByText(seededRunId, { exact: true }).waitFor()
        const deniedBtn = page.getByRole('button', { name: '仅看策略拦截', exact: true })
        await deniedBtn.click()
        await page.waitForFunction(() => location.hash.includes('denied=1'))
        await page.getByRole('button', { name: '仅看策略拦截', exact: true }).click()
        await page.getByText(seededRunId, { exact: true }).waitFor()
      })
      await navigateAndVerify(`#/runs/${seededRunId}`, seededRunId, async () => {
        await page.getByText('运行摘要', { exact: true }).waitFor()
        await page.getByRole('button', { name: '时间线', exact: true }).waitFor()
        await page.getByRole('link', { name: '查看审计日志', exact: true }).waitFor()
      })
      await navigateAndVerify(`#/audit?q=${encodeURIComponent(seededRunId)}`, '审计日志', async () => {
        const auditSearch = page.getByRole('searchbox', { name: '按关键词、对象或详情搜索', exact: true })
        const searchVal = await auditSearch.inputValue()
        assert.equal(searchVal, seededRunId, '#/audit?q= must initialize search box from query parameter')
        await page.locator('main').getByText('正在读取…').waitFor({ state: 'detached' })
        const auditResultText = await page.locator('main .result').innerText()
        assert.match(auditResultText, /\d+\s*条/u, '#/audit?q= must finish loading filtered results')
      })
      await navigateAndVerify(`#/runs/${humanRunId}`, humanRunId, async () => {
        const detailText = await page.locator('main').innerText()
        assert.ok(detailText.includes('内容已按隐私策略隐藏'), 'human personal run detail must render privacy placeholder')
        assert.equal(detailText.includes('机密个人任务提示词'), false, 'human personal run prompt must never appear in console')
      })
      await navigateAndVerify('#/workspaces', '终端与工作区', async () => {
        const activeWsTab = page.locator('.tabs a.active[href="#/workspaces"]')
        await activeWsTab.waitFor()
        assert.equal((await activeWsTab.innerText()).trim(), '云端工作区')
        assert.equal(await page.locator('.segmented a', { hasText: '本机设备' }).count(), 0, 'workspaces page must not render duplicate second-level endpoint switcher')
        const wsRow = page.locator('tbody tr', { hasText: '李明' })
        await wsRow.waitFor()
        await page.locator('thead th', { hasText: '配置同步' }).waitFor()
        assert.equal(await wsRow.locator('.row-chevron').count(), 1, 'workspace row must display trailing chevron indicating drawer click target')
        const wsText = await wsRow.innerText()
        assert.match(wsText, /\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/u, 'workspace ISO timestamp must render formatted YYYY-MM-DD HH:MM rather than —')
        assert.ok(wsText.includes('虚拟桌面'), 'virtual_desktop workspace must render 虚拟桌面 badge')
        assert.ok(wsText.includes('仅成员本人可访问'), 'workspace URL cell must note owning member access and avoid direct admin 403 link')
        // Verify clicking workspace row opens the new detail drawer with runtime quotas + linked config sync.
        await wsRow.locator('td').first().click()
        const wsDrawer = page.locator('dialog[open]')
        await wsDrawer.waitFor()
        await wsDrawer.getByText('运行状态与配额', { exact: true }).waitFor()
        await wsDrawer.getByText('配置同步', { exact: true }).waitFor()
        await page.keyboard.press('Escape')
        await wsDrawer.waitFor({ state: 'detached' })
        // Service-account workspace drawer must link owner to #/service-accounts instead of broken #/members/:id.
        const svcWsRow = page.locator('tbody tr', { hasText: 'ws-svc-vd-01' })
        await svcWsRow.waitFor()
        await svcWsRow.locator('td').first().click()
        const svcWsDrawer = page.locator('dialog[open]')
        await svcWsDrawer.waitFor()
        assert.equal(await svcWsDrawer.locator('a[href="#/service-accounts"]').count(), 1, 'service-account workspace drawer must link to #/service-accounts')
        assert.equal(await svcWsDrawer.locator('a[href^="#/members/"]').count(), 0, 'service-account workspace drawer must not link to #/members/:id')
        await page.keyboard.press('Escape')
        await svcWsDrawer.waitFor({ state: 'detached' })
        // Verify compact workspace settings dialog consolidates type + lock controls.
        await wsRow.getByRole('button', { name: '设置', exact: true }).click()
        const wsDlg = page.locator('dialog[open]')
        await wsDlg.waitFor()
        await wsDlg.getByText('锁定工作区类型', { exact: true }).waitFor()
        await page.keyboard.press('Escape')
        await wsDlg.waitFor({ state: 'detached' })
        // Verify clicking workspace status filter pill updates hash and re-renders list.
        await page.locator('.filter-pills').getByRole('button', { name: '已休眠', exact: true }).click()
        await page.getByText('暂无云端工作区', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => location.hash), '#/workspaces?status=sleeping')
        await page.locator('.filter-pills').getByRole('button', { name: '全部', exact: true }).click()
        await page.locator('tbody tr', { hasText: '李明' }).waitFor()
      })
      await navigateAndVerify('#/approvals', '任务与审批', async () => {
        const navLink = page.locator('aside.sidebar nav.nav a[data-nav-id="schedules"]')
        const navBadge = await navLink.innerText()
        assert.equal(await navLink.getAttribute('href'), '#/approvals', 'sidebar tasks-and-approvals href must target #/approvals while pending approvals exist')
        assert.ok(navBadge.includes('2'), `sidebar tasks-and-approvals link must show pendingApprovals count badge (2), excluding human private approval, got: ${navBadge}`)
        const vdRow = page.locator('tbody tr', { hasText: '云端虚拟桌面验证码接管' })
        await vdRow.waitFor()
        assert.equal(await vdRow.locator('a[href*="/v1/computer-nodes/dev-svc-vd-01/vnc"]').count(), 1, 'service virtual desktop takeover must show noVNC link for admin')
        const physRow = page.locator('tbody tr', { hasText: '物理桌面本地验证接管' })
        await physRow.waitFor()
        assert.equal(await physRow.locator('a[href*="/vnc"]').count(), 0, 'physical desktop takeover must never show noVNC link')
        assert.equal(await page.locator('tbody').innerText().then((txt) => txt.includes('员工个人隐私审批测试')), false, 'active human member private approval must not appear in admin table')
        // Verify clicking approval status filter pill updates hash and re-renders list.
        await page.locator('.filter-pills').getByRole('button', { name: '已批准', exact: true }).click()
        await page.getByText('暂无审批与接管记录', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => location.hash), '#/approvals?status=approved')
        await page.locator('.filter-pills').getByRole('button', { name: '待处理', exact: true }).click()
        await page.locator('tbody tr', { hasText: '云端虚拟桌面验证码接管' }).waitFor()
      })
      await navigateAndVerify('#/im-bindings', 'IM 机器人', async () => {
        // Verify unified Connect Bot dialog supports platform switching and uses checkboxCard (not frozen switchControl).
        await page.locator('.page-head').getByRole('button', { name: '接入机器人', exact: true }).click()
        const botDlg = page.locator('dialog[open]')
        await botDlg.waitFor()
        assert.equal(await botDlg.locator('input[type="checkbox"]').count(), 1, 'Feishu bot dialog must use checkbox for submit-time enabled flag')
        const qrTab = botDlg.getByRole('button', { name: '扫码创建', exact: true })
        if (await qrTab.count() === 1) {
          await qrTab.click()
          assert.equal(await qrTab.getAttribute('aria-pressed'), 'true', 'Feishu QR mode button must update aria-pressed')
          assert.equal(await botDlg.locator('input[type="checkbox"]').count(), 0, 'Feishu QR mode must hide submit-time enabled checkbox')
          const manualTab = botDlg.getByRole('button', { name: '手工录入', exact: true })
          await manualTab.click()
          assert.equal(await manualTab.getAttribute('aria-pressed'), 'true', 'Feishu manual mode must be switchable back')
          assert.equal(await botDlg.locator('input[type="checkbox"]').count(), 1, 'Feishu manual mode must restore enabled checkbox')
        }
        await botDlg.getByRole('button', { name: '企业微信', exact: true }).click()
        assert.equal(await botDlg.locator('input[type="checkbox"]').count(), 1, 'WeCom bot mode must use checkbox for submit-time enabled flag')
        await page.keyboard.press('Escape')
        await botDlg.waitFor({ state: 'detached' })

        // Switch to 群聊绑定 view and verify binding list, orgTreePicker, and collapsed Webhook compatibility details.
        await page.locator('.im-view-bar').getByRole('button', { name: /^群聊绑定/u }).click()
        await page.getByText('oc_demo_chat_01', { exact: true }).waitFor()
        const webhookDetails = page.locator('details.schedule-advanced', { hasText: 'Webhook 兼容入口' })
        await webhookDetails.waitFor()
        await webhookDetails.locator('summary').click()
        const imText = await webhookDetails.innerText()
        assert.ok(imText.includes('未配置密钥') || imText.includes('已配置密钥'), 'IM webhook panel must display platform configuration status badges')
        assert.ok(imText.includes('FEISHU_VERIFICATION_TOKEN'), 'IM webhook hint must display canonical FEISHU_VERIFICATION_TOKEN env name')
        assert.equal(imText.includes('DSMATRIX_IM_FEISHU_'), false, 'IM webhook hint must not display stale DSMATRIX_IM_FEISHU_ env name')
      })

      // Mobile nav drawer must close automatically on programmatic route navigation
      await page.setViewportSize({ width: 600, height: 800 })
      await page.locator('button.nav-toggle').click()
      assert.equal(await page.evaluate(() => document.querySelector('.shell')?.classList.contains('nav-open')), true)
      await page.evaluate(() => { location.hash = '#/mcps' })
      await page.getByRole('heading', { level: 1, name: '能力中心', exact: true }).waitFor()
      assert.equal(await page.evaluate(() => document.querySelector('.shell')?.classList.contains('nav-open')), false, 'mobile nav drawer must close on programmatic route change')
      await page.setViewportSize({ width: 1280, height: 800 })

      // User menu: theme switch (light -> dark -> system) and About modal
      await page.locator('button.menu-trigger').click()
      const themeGroup = page.getByRole('group', { name: '外观模式', exact: true })
      await themeGroup.waitFor()
      await themeGroup.getByRole('button', { name: '深色', exact: true }).click()
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'dark')
      await themeGroup.getByRole('button', { name: '浅色', exact: true }).click()
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'light')
      await themeGroup.getByRole('button', { name: '自动', exact: true }).click()
      assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), null)
      await page.getByRole('menuitem', { name: '关于 DSMatrix', exact: true }).click()
      const aboutDialog = page.locator('dialog[open]')
      await aboutDialog.waitFor()
      await page.keyboard.press('Escape')
      await aboutDialog.waitFor({ state: 'detached' })

      // English locale traversal across primary routes
      await page.evaluate(() => {
        localStorage.setItem('dsmatrix-console-lang', 'en')
        location.hash = '#/overview'
      })
      await page.reload()
      await page.locator('.shell').waitFor()

      for (const [enRoute, enHeading] of [
        ['#/overview', 'Overview'],
        ['#/profiles', 'Profiles'],
        ['#/profiles/templates', 'Scene templates'],
        ['#/models', 'Models & gateway'],
        ['#/skills', 'Capabilities'],
        ['#/knowledge', 'Knowledge base'],
        ['#/members', 'Members & identity'],
        ['#/devices', 'Endpoints & workspaces'],
        ['#/distribution', 'Endpoints & workspaces'],
        ['#/updates', 'Endpoints & workspaces'],
        ['#/security', 'Security'],
        ['#/usage', 'Usage and limits'],
        ['#/audit', 'Audit log'],
        ['#/service-accounts', 'Execution resources'],
        ['#/runners', 'Execution resources'],
        ['#/schedules', 'Tasks & approvals'],
        ['#/runs', 'Tasks & approvals'],
        ['#/approvals', 'Tasks & approvals'],
        ['#/im-bindings', 'IM bots'],
        ['#/workspaces', 'Endpoints & workspaces'],
        ['#/branding', 'Branding & Customization'],
      ]) {
        await navigateAndVerify(enRoute, enHeading)
      }

      // Verify persistent shell mainNode focus restoration & busy/inert cleanup on in-page route transition.
      await navigateAndVerify(`#/profiles/${profileId}`, '研发标准场景包')
      const crumbLink = page.locator('nav.crumbs a[href="#/profiles"]')
      await crumbLink.focus()
      await crumbLink.click()
      await page.getByRole('heading', { level: 1, name: 'Profiles', exact: true }).waitFor()
      const mainState = await page.evaluate(() => {
        const mainEl = document.querySelector('main.content')
        return {
          tabIndex: mainEl?.getAttribute('tabindex'),
          ariaBusy: mainEl?.getAttribute('aria-busy'),
          inert: mainEl?.inert === true,
          focusedMain: document.activeElement === mainEl,
        }
      })
      assert.equal(mainState.tabIndex, '-1', 'main.content must set tabindex="-1" for programmatic focus restoration')
      assert.equal(mainState.ariaBusy, null, 'main.content must clear aria-busy after navigation')
      assert.equal(mainState.inert, false, 'main.content must clear inert after navigation')
      assert.equal(mainState.focusedMain, true, 'focus must move to main.content when detached breadcrumb link leaves focus on document.body')

      assert.deepEqual(
        pageErrors,
        [],
        `console emitted uncaught pageerror(s): ${pageErrors.map((e) => e.message).join('; ')}`,
      )
      assert.deepEqual(
        consoleErrors,
        [],
        `console emitted unexpected console.error(s): ${consoleErrors.join('; ')}`,
      )

      // Verify authenticated HTML5 noVNC takeover viewer page returns 200 for service-account pool approval and 403 for human member private approval.
      {
        const privateVncResp = await page.goto(`${base}/v1/computer-nodes/dev-vd-demo-01/vnc?approvalId=apr-human-private-01`, { waitUntil: 'domcontentloaded' })
        assert.equal(privateVncResp?.status(), 403, 'noVNC viewer page must return 403 to admin for human member personal desktop')
        await page.setViewportSize({ width: 1280, height: 720 })
        const vncResp = await page.goto(`${base}/v1/computer-nodes/dev-svc-vd-01/vnc?approvalId=apr-vd-demo-01`, { waitUntil: 'domcontentloaded' })
        assert.equal(vncResp?.status(), 200, 'noVNC viewer page must return 200 OK for authorized admin on service-account virtual desktop')
        assert.match(String(vncResp?.headers()['content-type'] ?? ''), /^text\/html/u)
        await page.locator('canvas#vnc-canvas').waitFor()
        const fitCheck = await page.evaluate(() => {
          const main = document.querySelector('main')
          const canvas = document.querySelector('canvas#vnc-canvas')
          if (!main || !canvas) return { ok: false }
          canvas.width = 1280
          canvas.height = 800
          const mr = main.getBoundingClientRect()
          const cr = canvas.getBoundingClientRect()
          return {
            ok: cr.top >= mr.top - 1 && cr.bottom <= mr.bottom + 1 && cr.left >= mr.left - 1 && cr.right <= mr.right + 1,
            mr: { top: mr.top, bottom: mr.bottom, left: mr.left, right: mr.right },
            cr: { top: cr.top, bottom: cr.bottom, left: cr.left, right: cr.right },
          }
        })
        assert.equal(fitCheck.ok, true, `noVNC canvas must fit inside 1280x720 main viewport without clipping: ${JSON.stringify(fitCheck)}`)
        await page.setViewportSize({ width: 1280, height: 800 })
        assert.deepEqual(pageErrors, [], `noVNC viewer page emitted pageerror(s): ${pageErrors.map((e) => e.message).join('; ')}`)
        await page.goto(`${base}/console/#/overview`, { waitUntil: 'domcontentloaded' })
        await page.locator('.shell').waitFor()
      }

      // Three-admin role matrix across automation pages (sysadmin / secadmin / auditor).
      for (const spec of [
        { name: '系统管理员', email: 'sysadmin@dsmatrix.example', role: 'sysadmin' },
        { name: '安全保密员', email: 'secadmin@dsmatrix.example', role: 'secadmin' },
        { name: '安全审计员', email: 'auditor@dsmatrix.example', role: 'auditor' },
      ]) {
        const uRes = await apiJson(base, adminCookie, 'POST', '/admin/api/users', spec)
        assert.ok(uRes.status === 200 || uRes.status === 201)
      }
      const threeAdminRes = await apiJson(base, adminCookie, 'PATCH', '/admin/api/organization', { threeAdminMode: true })
      assert.equal(threeAdminRes.status, 200)

      const signInRole = async (email) => {
        const ok = await page.evaluate(async (targetEmail) => {
          localStorage.setItem('dsmatrix-console-lang', 'zh')
          const res = await fetch('/admin/api/login/dev', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: targetEmail }),
          })
          return res.ok
        }, email)
        assert.equal(ok, true, `dev login for ${email} must succeed`)
        await page.evaluate(() => { location.hash = '#/service-accounts' })
        await page.reload()
        await page.locator('.shell').waitFor()
      }

      // secadmin: read-only on service-accounts/schedules, can revoke on runners with specific banner.
      await signInRole('secadmin@dsmatrix.example')
      await navigateAndVerify('#/service-accounts', '执行资源', async () => {
        await page.getByText('当前角色仅可只读查看服务账号；新建、编辑或移交需由系统管理员操作', { exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: '新建服务账号', exact: true }).count(), 0)
      })
      await navigateAndVerify('#/runners', '执行资源', async () => {
        await page.getByText('安全保密管理员可查看节点并在紧急情况下吊销节点；签发令牌与启停节点需由系统管理员操作', { exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: '接入执行节点', exact: true }).count(), 0)
        assert.equal(await page.locator('tbody tr', { hasText: 'runner-demo-01' }).getByRole('button', { name: '吊销', exact: true }).count(), 1)
      })
      await navigateAndVerify('#/schedules', '任务与审批', async () => {
        await page.getByText('安全保密管理员可查看定时任务并向个人定时任务下发远端停用指令；创建、触发或编辑企业定时任务需由系统管理员操作', { exact: true }).waitFor()
        assert.equal(await page.locator('tbody tr', { hasText: '个人活跃日程' }).getByRole('button', { name: '远端停用', exact: true }).count(), 1)
      })
      await navigateAndVerify('#/workspaces', '终端与工作区', async () => {
        await page.getByText('安全保密管理员可查看云端工作区并在应急处置时强制休眠；唤醒与删除需由系统管理员操作', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/approvals', '任务与审批', async () => {
        await page.getByText('安全保密管理员可查看审批记录与脱敏参数；成员业务截屏与远程接管会话按三员隔离不开放', { exact: true }).waitFor()
        assert.equal(await page.locator('tbody a[href*="/vnc"]').count(), 0, 'secadmin must see 0 noVNC takeover links on #/approvals')
        assert.equal(await page.locator('tbody button', { hasText: /恢复执行|批准|拒绝|终止/u }).count(), 0, 'secadmin must see 0 member takeover/decision buttons on #/approvals')
      })
      await navigateAndVerify('#/im-bindings', 'IM 机器人', async () => {
        await page.getByText('安全管理员可吊销成员个人微信接入，机器人通道与群聊绑定仅系统管理员可维护', { exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: '接入机器人', exact: true }).count(), 0)
      })

      // auditor: strictly read-only across all automation views.
      await signInRole('auditor@dsmatrix.example')
      await navigateAndVerify('#/schedules', '任务与审批', async () => {
        await page.getByText('当前角色仅可只读查看定时任务；创建、触发或编辑需由系统管理员操作', { exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: '远端停用', exact: true }).count(), 0)
        assert.equal(
          await page.locator('aside.sidebar nav.nav a[data-nav-id="schedules"]').getAttribute('href'),
          '#/schedules',
          'read-only auditor must keep canonical #/schedules nav href even when pending approvals exist',
        )
      })
      await navigateAndVerify('#/runners', '执行资源', async () => {
        await page.getByText('当前角色仅可只读查看执行节点与注册令牌', { exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: '吊销', exact: true }).count(), 0)
      })
      await navigateAndVerify('#/runs', '任务与审批', async () => {
        await page.getByText('当前角色仅可只读查看运行记录、事件与输出文件', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/workspaces', '终端与工作区', async () => {
        await page.getByText('当前角色仅可只读查看云端工作区；唤醒或删除需由系统管理员操作，应急休眠可由安全保密管理员操作', { exact: true }).waitFor()
      })
      await navigateAndVerify('#/approvals', '任务与审批', async () => {
        await page.getByText('安全审计员仅可只读查看审批与人工接管记录，不能执行审批决定或打开远程接管会话', { exact: true }).waitFor()
        assert.equal(await page.locator('tbody button', { hasText: /恢复执行|批准|拒绝|终止/u }).count(), 0, 'auditor must see 0 decision buttons on #/approvals')
        assert.equal(await page.locator('tbody a[href*="/vnc"]').count(), 0, 'auditor must see 0 noVNC takeover links on #/approvals')
      })
      await navigateAndVerify('#/im-bindings', 'IM 机器人', async () => {
        await page.getByText('仅系统管理员可维护 IM 机器人与群聊绑定；当前角色仅支持只读查看', { exact: true }).waitFor()
        assert.equal(await page.getByRole('button', { name: '接入机器人', exact: true }).count(), 0)
      })

      // sysadmin: full system write permissions on automation pages.
      await signInRole('sysadmin@dsmatrix.example')
      await navigateAndVerify('#/service-accounts', '执行资源', async () => {
        assert.equal(await page.getByRole('button', { name: '新建服务账号', exact: true }).count(), 1)
      })
      await navigateAndVerify('#/runners', '执行资源', async () => {
        assert.equal(await page.getByRole('button', { name: '接入执行节点', exact: true }).count(), 1)
      })
      await navigateAndVerify('#/im-bindings?view=bindings', 'IM 机器人', async () => {
        assert.equal(await page.getByRole('button', { name: '新增绑定', exact: true }).count(), 1)
        // Issues 4 & 6: editing a legacy binding preserves externalUserId via the advanced field, and uses orgTreePicker for allowlist.
        const createdLegacy = await page.evaluate(async () => {
          const usersRes = await fetch('/admin/api/users', { credentials: 'same-origin' })
          const usersData = await usersRes.json()
          const list = Array.isArray(usersData) ? usersData : (usersData.users ?? [])
          let targetUser = list.find((u) => u.account_kind === 'human' && u.status === 'active' && u.role !== 'secadmin' && u.role !== 'auditor')
          if (!targetUser) {
            const createU = await fetch('/admin/api/users', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: '绑定测试成员', email: 'imbind-member@dsmatrix.example', role: 'member' }),
            })
            targetUser = await createU.json()
          }
          const res = await fetch('/admin/api/im-bindings', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              provider: 'feishu',
              accountId: '',
              externalChatId: 'oc_ui_keep_sender',
              externalUserId: 'ext_ui_keep_01',
              targetKind: 'web_workspace',
              targetUserId: targetUser.id,
            }),
          })
          return { status: res.status, json: await res.json() }
        })
        assert.equal(createdLegacy.status, 201, JSON.stringify(createdLegacy.json))
        await page.reload()
        await page.getByRole('heading', { level: 1, name: 'IM 机器人', exact: true }).waitFor()
        const bindingRow = page.locator('tbody tr', { hasText: 'oc_ui_keep_sender' })
        await bindingRow.waitFor()
        await bindingRow.getByRole('button', { name: '编辑', exact: true }).click()
        const editModal = page.getByRole('dialog')
        await editModal.waitFor()
        assert.equal(await editModal.locator('.org-picker').count(), 1, 'IM binding modal must use orgTreePicker for member/department allowlist')
        const extUserInput = editModal.getByPlaceholder('留空不限发送人，填写则仅允许指定外部用户 ID 触发')
        assert.equal(await extUserInput.inputValue(), 'ext_ui_keep_01', 'Issue 6: edit binding modal must populate existing externalUserId')
        await editModal.getByRole('button', { name: '保存', exact: true }).click()
        await editModal.waitFor({ state: 'detached' })
        const afterSave = await page.evaluate(async (id) => {
          const res = await fetch('/admin/api/im-bindings', { credentials: 'same-origin' })
          const data = await res.json()
          const rows = Array.isArray(data) ? data : (data.bindings ?? [])
          return rows.find((b) => b.id === id)
        }, createdLegacy.json.id)
        assert.equal(afterSave?.externalUserId, 'ext_ui_keep_01', 'Issue 6: saving edited binding without changes must preserve externalUserId')
      })

      // Browser-level verification for 401 audit export: invalidating session and clicking Export CSV
      // must synchronously unmount the stale persistent .shell before /admin/api/bootstrap resolves,
      // then return cleanly to login without error toast duplication or pageerror.
      await signInRole('auditor@dsmatrix.example')
      await page.evaluate(async () => {
        localStorage.setItem('dsmatrix-console-lang', 'zh')
        location.hash = '#/audit'
      })
      await page.reload()
      await page.getByRole('heading', { level: 1, name: '审计日志', exact: true }).waitFor()
      const logoutStatus = await page.evaluate(async () => {
        const res = await fetch('/admin/api/logout', { method: 'POST', credentials: 'same-origin' })
        return res.status
      })
      assert.equal(logoutStatus, 200)
      let releaseBootstrap
      const bootstrapHeld = new Promise((resolveHold) => { releaseBootstrap = resolveHold })
      let markBootstrapDone
      const bootstrapDone = new Promise((resolveDone) => { markBootstrapDone = resolveDone })
      await page.route('**/admin/api/bootstrap', async (intercepted) => {
        await bootstrapHeld
        try {
          await intercepted.continue()
        } catch (_routeClosed) {
          // Request may already be aborted by navigation/unroute teardown.
        } finally {
          markBootstrapDone()
        }
      })
      await page.getByRole('button', { name: '导出 CSV', exact: true }).click()
      await page.locator('.shell').waitFor({ state: 'detached' })
      assert.equal(await page.locator('.shell').count(), 0, 'stale persistent .shell must be synchronously unmounted before /admin/api/bootstrap resolves')
      releaseBootstrap()
      await bootstrapDone
      await page.unroute('**/admin/api/bootstrap')
      await page.locator('main.login').waitFor()
      await page.locator('.toast.bad', { hasText: '登录状态已过期，请重新登录' }).waitFor()
      assert.equal(await page.locator('.toast.bad').count(), 1, '401 audit export must emit only the single session-expired toast without duplicate export toast')
      assert.deepEqual(pageErrors, [], '401 audit export redirect must emit zero pageerror')
    } catch (error) {
      await captureConsoleFailureArtifacts('console-routes', { page, pageErrors, consoleErrors, rootDir: root })
      throw error
    } finally {
      if (browser) await browser.close().catch(() => undefined)
      if (server) await server.close().catch(() => undefined)
      else if (db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})
