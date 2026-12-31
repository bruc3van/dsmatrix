import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hasOnePxNeutralBorder, isHoverHoverMedia, scanJsxOpeningTags } from '../../lib/ui-guard-utils.mjs'
import { build } from 'esbuild'
import { APP_DIR, clientBundle, tempDir } from './harness.mjs'

export async function runUiGuardrailsAndTabsPhase(ctx) {
  const { hostModule, localeDictionaries } = ctx
    const { createServer } = await import('node:http')
    const { Context: CordisContext } = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'vendor', 'cordis', 'lib', 'index.js')).href)
    const { TypertRegistry } = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'typert', 'registry', 'lib', 'index.js')).href)
    const TypertGatewayMod = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'api', 'gateway', 'lib', 'index.js')).href)
    const TypertGatewayService = TypertGatewayMod.default ?? TypertGatewayMod.TypertGatewayService
    const TypertRegistryClient = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'typert', 'registry', 'lib', 'client.node.js')).href)
    const GatewayClient = await import(pathToFileURL(join(APP_DIR, 'upstream', 'deepseek-harness', 'packages', 'api', 'gateway', 'lib', 'client.node.js')).href)
    const { createWorkbenchRemoteContribution } = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'shared', 'remote-contract.ts')).href)
    const { createWorkbenchRemoteService } = await import(pathToFileURL(join(APP_DIR, 'src', 'workbench-plugin', 'host', 'workbench-rpc.ts')).href)

    const bridgeToken = 'wb-rpc-real-bridge-token-0123456789'
    const bridgeHits = []
    const bridgeServer = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'unauthorized' }))
        return
      }
      bridgeHits.push(`${req.method} ${req.url}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/status') {
        res.end(JSON.stringify({ mode: 'enterprise', runtimeEnvironment: 'web_managed', enterprise: { mode: 'server', webManaged: true, organization: '迪思矩阵科技有限公司' } }))
        return
      }
      if (req.url === '/skills/submissions' && req.method === 'GET') {
        res.end(JSON.stringify({ submissions: [{ id: 'sub-1', skillId: 'demo-skill', title: 'Demo Skill', status: 'pending', createdAt: new Date().toISOString() }] }))
        return
      }
      if (req.url === '/skills/submissions' && req.method === 'POST') {
        res.end(JSON.stringify({ submissions: [{ id: 'sub-1', skillId: 'demo-skill', title: 'Demo Skill', status: 'pending', createdAt: new Date().toISOString() }, { id: 'sub-2', skillId: 'new-skill', title: 'New Skill', status: 'pending', createdAt: new Date().toISOString() }] }))
        return
      }
      if (req.url === '/skills/submissions/sub-2' && req.method === 'DELETE') {
        res.end(JSON.stringify({ submissions: [{ id: 'sub-1', skillId: 'demo-skill', title: 'Demo Skill', status: 'pending', createdAt: new Date().toISOString() }] }))
        return
      }
      if (req.url === '/sessions/index') {
        res.end(JSON.stringify({ sessions: [{ dshSessionId: 'sess-real-1', title: 'Typert 联调会话' }] }))
        return
      }
      if (req.url === '/preferences') {
        res.end(JSON.stringify({ manualPlugins: ['@acme/a'], defaultModel: null, uiPrefs: {} }))
        return
      }
      if (req.url === '/computer-nodes') {
        res.end(JSON.stringify({ nodes: [{ deviceId: 'dev-vd-1', hostname: 'vd-host', platform: 'linux', arch: 'x64', deviceKind: 'web_managed', workspaceId: 'ws-1', workspaceKind: 'virtual_desktop', vncAvailable: true, remoteDispatchEnabled: true, online: true, lastSeenAt: new Date().toISOString() }] }))
        return
      }
      if (req.url?.startsWith('/approvals')) {
        res.end(JSON.stringify({ approvals: [{ id: 'apr-1', runId: 'run-1', userId: 'u-1', approverUserId: 'u-1', deviceId: 'dev-vd-1', runnerId: null, kind: 'desktop_takeover', toolName: 'request_human_takeover', reason: 'CAPTCHA verification', payload: {}, screenshotSha256: null, status: 'pending', decision: null, decidedBy: null, createdAt: Date.now(), expiresAt: Date.now() + 60_000, decidedAt: null, vncAvailable: true }] }))
        return
      }
      if (req.url === '/workspace') {
        res.end(JSON.stringify({
          workspaceId: 'ws-1',
          workspaceKind: 'web',
          pendingWorkspaceKind: null,
          status: 'running',
          provisioned: true,
          cloudExecutionEnabled: true,
          allowedKinds: ['web', 'virtual_desktop'],
          autoEscalate: true,
          browserPoolEnabled: true,
          lockedByAdmin: false,
          virtualDesktopAvailable: true,
          quota: { webActive: 1, virtualDesktopActive: 0, virtualDesktopMaxActive: 5, totalActive: 1, totalMaxActive: 20 },
        }))
        return
      }
      if (req.url === '/schedules') {
        res.end(JSON.stringify({
          schedules: [{ id: 'sch-personal-1', name: 'Personal Daily', scheduleKind: 'daily', scheduleExpr: '09:00', timeZone: 'UTC', enabled: true }],
          ownedServiceJobs: [{ id: 'sch-svc-1', name: 'Finance Nightly', serviceAccountId: 'svc-fin', serviceAccountName: '财务报表', scheduleKind: 'cron', scheduleExpr: '0 9 * * *', timeZone: 'Asia/Shanghai', enabled: true, nextRunAt: null, lastRunStatus: 'succeeded' }],
        }))
        return
      }
      if (req.url?.startsWith('/runs')) {
        res.end(JSON.stringify({
          runs: [],
          ownedServiceRuns: [{
            id: 'run-svc-1',
            prompt: 'generate report',
            status: 'queued',
            serviceAccountId: 'svc-fin',
            serviceAccountName: '财务报表',
            jobName: 'Finance Nightly',
            queueDiagnostic: { code: 'no_matching_label_runner', matchedOnlineRunners: 0, totalOnlineRunners: 1, totalRegisteredRunners: 1, missingLabels: ['gpu'] },
          }],
        }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise((ok) => bridgeServer.listen(0, '127.0.0.1', ok))
    const bridgeUrl = `http://127.0.0.1:${String(bridgeServer.address().port)}`

    const prevSock = process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
    const prevTok = process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
    process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = bridgeUrl
    process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = bridgeToken
    try {
      const rpcConfig = { enterprise: true, webManaged: true, clientHome: tempDir }
      const hostService = createWorkbenchRemoteService(rpcConfig)
      assert.equal(hostService.typertRemote?.serviceKey, 'dsmatrixWorkbench')
      assert.equal(hostService.typertRemote?.namespace, 'workbench')

      let intercepted
      const hostCtx = new CordisContext()
      hostCtx.provide('remoteAccess', { decide: () => ({ kind: 'allow' }) })
      hostCtx.provide('connection', {
        rpc: {
          intercept: (_base, claims, handler) => {
            intercepted = { claims, handler }
            return () => {}
          },
        },
      })
      // Mount the built host bundle BEFORE TypertRegistry to verify deferred ctx.inject(['typert']) registration.
      let wbHostFiber = hostCtx.plugin(hostModule, rpcConfig)
      hostCtx.plugin(TypertRegistry)
      hostCtx.plugin(TypertGatewayService)
      await new Promise((r) => setTimeout(r, 60))

      const contrib = createWorkbenchRemoteContribution()
      for (const phase3Method of ['listComputerNodes', 'listRuns', 'getRunDetail', 'createRun', 'cancelRun', 'listApprovals', 'decideApproval', 'getApprovalScreenshot', 'requestVncTicket', 'requestArtifactDownloadTicket']) {
        assert.ok(contrib.descriptors.some((d) => d.method === phase3Method), `remote-contract must declare ${phase3Method}`)
      }
      const hostTypert = hostCtx.get('typert')
      assert.ok(hostTypert?.getPackage('@dsmatrix/workbench-plugin', 'host') !== undefined, 'host TypertRegistry must register @dsmatrix/workbench-plugin#host')
      assert.ok(hostCtx.get('dsmatrixWorkbench') !== undefined, 'host Cordis context must provide dsmatrixWorkbench service')
      assert.equal(hostTypert.local.list().length, contrib.descriptors.length, 'all workbench descriptors must be registered in host TypertRegistry.local')
      assert.ok(intercepted !== undefined, 'host TypertGatewayService must intercept connection.rpc')
      for (const desc of contrib.descriptors) {
        const endpoint = `${desc.namespace}/${desc.method}`
        assert.ok(hostTypert.local.get(endpoint) !== undefined, `host TypertRegistry.local missing ${endpoint}`)
        assert.equal(intercepted.claims(endpoint), true, `host TypertGatewayService must claim ${endpoint}`)
      }

      const ownerPeer = { principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal }
      const clientCtx = new CordisContext()
      clientCtx.plugin(TypertRegistryClient)
      clientCtx.provide('connection', {
        interactions: 'answer',
        isLoopback: true,
        generation: { getSnapshot: () => ({ host: { home: tempDir } }), subscribe: () => () => {} },
        registerGenerationSource: () => () => {},
        start: () => ({ stop() {} }),
        openWebSocket: () => { throw new Error('unused') },
        rpc: {
          call: async (_base, endpoint, payload, signal) => {
            assert.equal(intercepted.claims(endpoint), true, `host gateway must claim ${endpoint}`)
            return intercepted.handler(endpoint, payload, signal, ownerPeer)
          },
          open: () => { throw new Error('unused') },
        },
      })
      clientCtx.plugin(GatewayClient)
      await new Promise((r) => setTimeout(r, 60))

      const remote = clientCtx.get('remote')
      assert.ok(remote !== undefined && typeof remote.$mount === 'function', 'real GatewayClient must provide remote.$mount')
      const unmount = await remote.$mount(contrib)
      try {
        const statusRes = await remote.workbench.getStatus()
        assert.equal(statusRes.ok, true)
        assert.equal(statusRes.value.runtimeEnvironment, 'web_managed')
        const sessionsRes = await remote.workbench.listSessions(undefined)
        assert.equal(sessionsRes.ok, true)
        assert.equal(sessionsRes.value.sessions[0]?.title, 'Typert 联调会话')
        const prefsRes = await remote.workbench.getPreferences()
        assert.equal(prefsRes.ok, true)
        assert.deepEqual(prefsRes.value.preferences?.manualPlugins, ['@acme/a'])
        const lockedRes = await remote.workbench.enterpriseAction('sign-out')
        assert.equal(lockedRes.ok, true)
        assert.equal(lockedRes.value.error, 'web_managed_locked')
        const nodesRes = await remote.workbench.listComputerNodes()
        assert.equal(nodesRes.ok, true)
        assert.equal(nodesRes.value.nodes[0]?.workspaceKind, 'virtual_desktop')
        const approvalsRes = await remote.workbench.listApprovals('pending', undefined)
        assert.equal(approvalsRes.ok, true)
        assert.equal(approvalsRes.value.approvals[0]?.kind, 'desktop_takeover')
        const wsRes = await remote.workbench.getWorkspace()
        assert.equal(wsRes.ok, true)
        assert.equal(wsRes.value.ok, true)
        assert.equal(wsRes.value.workspace?.workspaceKind, 'web')
        assert.equal(wsRes.value.workspace?.cloudExecutionEnabled, true)
        assert.deepEqual(bridgeHits, ['GET /status', 'GET /sessions/index', 'GET /preferences', 'GET /computer-nodes', 'GET /approvals?status=pending', 'GET /workspace'])
        const schedulesRes = await remote.workbench.listSchedules(undefined)
        assert.equal(schedulesRes.ok, true)
        assert.equal(schedulesRes.value.schedules?.length, 1)
        assert.equal(schedulesRes.value.ownedServiceJobs?.[0]?.id, 'sch-svc-1', 'Typert listSchedules must propagate ownedServiceJobs')
        const runsRes = await remote.workbench.listRuns(undefined, undefined)
        assert.equal(runsRes.ok, true)
        assert.deepEqual(runsRes.value.runs, [])
        assert.equal(runsRes.value.ownedServiceRuns?.[0]?.id, 'run-svc-1', 'Typert listRuns must propagate ownedServiceRuns')
        assert.equal(runsRes.value.ownedServiceRuns?.[0]?.queueDiagnostic?.code, 'no_matching_label_runner', 'Typert listRuns must preserve queueDiagnostic')
        assert.deepEqual(runsRes.value.ownedServiceRuns?.[0]?.queueDiagnostic?.missingLabels, ['gpu'])
        const securityRes = await remote.workbench.getSecurityState()
        assert.equal(securityRes.ok, true)
        assert.equal(securityRes.value.enterprise, true)
        const listSubRes = await remote.workbench.listSkillSubmissions()
        assert.equal(listSubRes.ok, true)
        assert.equal(listSubRes.value.submissions[0]?.id, 'sub-1')
        const submitSubRes = await remote.workbench.submitSkill({ skillId: 'new-skill', title: 'New Skill', files: { 'SKILL.md': '# New Skill' } })
        assert.equal(submitSubRes.ok, true)
        assert.equal(submitSubRes.value.submissions.length, 2)
        const withdrawSubRes = await remote.workbench.withdrawSkillSubmission('sub-2')
        assert.equal(withdrawSubRes.ok, true)
        assert.equal(withdrawSubRes.value.submissions.length, 1)

        // Verify clean host disposal withdraws descriptors & service, and remount re-registers cleanly.
        await wbHostFiber.dispose()
        wbHostFiber = undefined
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(hostTypert.local.list().length, 0, 'host disposal must withdraw workbench endpoints')
        assert.equal(hostTypert.getPackage('@dsmatrix/workbench-plugin', 'host'), undefined, 'host disposal must withdraw @dsmatrix/workbench-plugin#host package record')
        assert.equal(hostCtx.get('dsmatrixWorkbench'), undefined, 'host disposal must withdraw dsmatrixWorkbench service')

        wbHostFiber = hostCtx.plugin(hostModule, rpcConfig)
        await new Promise((r) => setTimeout(r, 60))
        assert.equal(hostTypert.local.list().length, contrib.descriptors.length, 'host remount must re-register all workbench endpoints')
        const statusAfterRemount = await remote.workbench.getStatus()
        assert.equal(statusAfterRemount.ok, true)
        assert.equal(statusAfterRemount.value.runtimeEnvironment, 'web_managed')
      } finally {
        await unmount()
        await wbHostFiber?.dispose()
      }
      await clientCtx.stop?.()
      await hostCtx.stop?.()

      // Verify ExecutionApprovalsTab + AccountOrgSection keep LocalExecutionModeSection as a single source of truth under Account & devices, delegate VNC/artifact actions to bridge.connection, keep schedules section, and maintain zh/en parity.
      const execTabSrc = [
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ExecutionApprovalsTab.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'execution-tab-helpers.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'execution-tab-approvals-view.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'execution-tab-main-view.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ExecutionDispatchModal.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ExecutionRunDrawer.tsx'), 'utf8'),
      ].join('\n')
      const localModeSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'LocalExecutionModeSection.tsx'), 'utf8')
      const accountOrgSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'AccountOrgSection.tsx'), 'utf8')
      const desktopSettingsSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'DesktopSettingsTab.tsx'), 'utf8')
      const kbMoveSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeMoveModal.tsx'), 'utf8')
      const kbTabSrc = [
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'KnowledgeTab.tsx'), 'utf8'),
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'knowledge-tab-helpers.tsx'), 'utf8'),
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'knowledge-tab-views.tsx'), 'utf8'),
      readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'knowledge-tab-modals.tsx'), 'utf8'),
    ].join('\n')
      const bridgeSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'bridge.ts'), 'utf8')
      assert.equal(execTabSrc.includes('dsh_wb_switch'), false, 'ExecutionApprovalsTab must not reference nonexistent dsh_wb_switch class')
      assert.equal(execTabSrc.includes('__on_demand_cloud_workspace__'), false, 'ExecutionApprovalsTab must not use legacy __on_demand_cloud_workspace__ sentinel')
      assert.ok(execTabSrc.includes('cloud-workspace:on-demand'), 'ExecutionApprovalsTab must use canonical cloud-workspace:on-demand sentinel')
      assert.ok(execTabSrc.includes('wb.exec.nodeOnDemandTitle'), 'ExecutionApprovalsTab must localize on-demand cloud workspace node title')
      assert.equal(execTabSrc.includes('<LocalExecutionModeSection'), false, 'ExecutionApprovalsTab must not duplicate LocalExecutionModeSection')
      assert.equal(desktopSettingsSrc.includes('<LocalExecutionModeSection'), false, 'DesktopSettingsTab general section must not duplicate LocalExecutionModeSection')
      assert.ok(accountOrgSrc.includes('<LocalExecutionModeSection'), 'AccountOrgSection must host LocalExecutionModeSection as single source of truth')
      assert.ok(localModeSrc.includes('dsh_wb_seg') && localModeSrc.includes('emergencyStopShortcut'), 'LocalExecutionModeSection must provide 3-mode segmented selector and shortcut editing')
      assert.equal(kbMoveSrc.includes('wb.kb.rootFolder'), false, 'KnowledgeMoveModal must not reference missing wb.kb.rootFolder key')
      assert.equal(kbTabSrc.includes('wb.kb.rootFolder'), false, 'KnowledgeTab must not reference missing wb.kb.rootFolder key')
      assert.ok(execTabSrc.includes('openEnterpriseTakeoverVnc'), 'ExecutionApprovalsTab must delegate takeover VNC open to bridge.connection')
      assert.ok(execTabSrc.includes('downloadEnterpriseRunArtifact'), 'ExecutionApprovalsTab must delegate artifact download to bridge.connection')
      const confirmModalSrc = readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ConfirmModal.tsx'), 'utf8')
      assert.ok(confirmModalSrc.includes('data-modal-autofocus'), 'ConfirmModal must set data-modal-autofocus on initial focus target')
      assert.ok(confirmModalSrc.includes('dsh_wb_modalTitleIcon'), 'ConfirmModal must render warning icon for danger/warning tones')
      assert.ok(bridgeSrc.includes('/v1/computer-nodes/'), 'bridge.ts must allow /v1/computer-nodes/ VNC URLs')
      assert.ok(bridgeSrc.includes('/v1/artifacts/'), 'bridge.ts must allow /v1/artifacts/ download URLs')
      assert.ok(execTabSrc.includes('enterpriseSchedules'), 'ExecutionApprovalsTab must render personal schedules section')
      assert.ok(clientBundle.includes('dsh_wb_toggle') && clientBundle.includes('wb.exec.schedulesTitle'), 'built client bundle must include toggle class and schedules section')
      const zhExecKeys = Object.keys(localeDictionaries.zh).filter((k) => k === 'wb.tab.execution' || k.startsWith('wb.exec.')).sort()
      const enExecKeys = Object.keys(localeDictionaries.en).filter((k) => k === 'wb.tab.execution' || k.startsWith('wb.exec.')).sort()
      assert.ok(zhExecKeys.length >= 40, 'wb.exec.* translations must be populated')
      assert.deepEqual(zhExecKeys, enExecKeys, 'wb.exec.* zh and en dictionary keys must match 100%')

      // Verify createRemoteWorkbenchBridge origin allowlist in web_cli mode (different local UI origin vs enterprise targetUrl origin).
      const bridgeOut = join(tempDir, 'remote-bridge.mjs')
      await build({
        entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'bridge.ts')],
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        outfile: bridgeOut,
      })
      const { createRemoteWorkbenchBridge, createWorkbenchController } = await import(pathToFileURL(bridgeOut).href)
      const prevWindow = globalThis.window
      const openedUrls = []
      globalThis.window = {
        location: { origin: 'http://127.0.0.1:4100' },
        open: (url, target, features) => { openedUrls.push({ url, target, features }); return null },
      }
      try {
        let vncResp = { ok: true, value: { ok: true, url: '/v1/computer-nodes/dev-1/vnc?ticket=abc' } }
        let artResp = { ok: true, value: { ok: true, url: '/v1/artifacts/art-1?ticket=xyz' } }
        const remoteBridge = createRemoteWorkbenchBridge({
          getStatus: async () => ({ ok: true, value: { mode: 'enterprise', targetUrl: 'https://enterprise.example.com/dsh', enterprise: { webManaged: false } } }),
          enterpriseAction: async () => ({ ok: true, value: { ok: true } }),
          getSkills: async () => ({ ok: true, value: { ok: true, skills: [] } }),
          setSkillSubscription: async () => ({ ok: true, value: { ok: true } }),
          getMcps: async () => ({ ok: true, value: { ok: true, mcps: [] } }),
          setMcpSubscription: async () => ({ ok: true, value: { ok: true } }),
          getPlugins: async () => ({ ok: true, value: { ok: true, plugins: [] } }),
          getQuotas: async () => ({ ok: true, value: { ok: true, quotas: [] } }),
          getAccount: async () => ({ ok: true, value: { ok: true, account: null } }),
          listSessions: async () => ({ ok: true, value: { ok: true, sessions: [] } }),
          getPreferences: async () => ({ ok: true, value: { ok: true, preferences: null } }),
          revokeDevice: async () => ({ ok: true, value: { ok: true } }),
          changePassword: async () => ({ ok: true, value: { ok: true } }),
          getSecurityState: async () => ({ ok: true, value: {} }),
          requestVncTicket: async () => vncResp,
          requestArtifactDownloadTicket: async () => artResp,
        })
        const st = await remoteBridge.connection.getStatus()
        assert.equal(st.runtimeEnvironment, 'web_cli')
        assert.deepEqual(await remoteBridge.connection.openEnterpriseTakeoverVnc('apr-1'), { ok: true })
        assert.deepEqual(await remoteBridge.connection.downloadEnterpriseRunArtifact('art-1'), { ok: true })
        assert.deepEqual(openedUrls.map((item) => item.url), [
          'https://enterprise.example.com/v1/computer-nodes/dev-1/vnc?ticket=abc',
          'https://enterprise.example.com/v1/artifacts/art-1?ticket=xyz',
        ])
        vncResp = { ok: true, value: { ok: true, url: 'https://evil.example.org/v1/computer-nodes/dev-1/vnc?ticket=abc' } }
        artResp = { ok: true, value: { ok: true, url: 'https://evil.example.org/v1/artifacts/art-1?ticket=xyz' } }
        assert.deepEqual(await remoteBridge.connection.openEnterpriseTakeoverVnc('apr-1'), { ok: false, error: 'invalid_vnc_url' })
        assert.deepEqual(await remoteBridge.connection.downloadEnterpriseRunArtifact('art-1'), { ok: false, error: 'invalid_artifact_url' })
        assert.equal(openedUrls.length, 2, 'untrusted origins must not call window.open')

        // Verify controller loads workspaceSummary only in web_managed mode and clears it outside web_managed.
        let wsSummaryCalls = 0
        const webManagedBridge = createRemoteWorkbenchBridge({
          getStatus: async () => ({
            ok: true,
            value: {
              mode: 'enterprise',
              targetUrl: 'https://enterprise.example.com/dsh',
              runtimeEnvironment: 'web_managed',
              enterprise: { mode: 'server', user: 'ada@acme.example', webManaged: true, problems: [] },
            },
          }),
          enterpriseAction: async () => ({ ok: true, value: { ok: true } }),
          getSkills: async () => ({ ok: true, value: { ok: true, skills: [] } }),
          setSkillSubscription: async () => ({ ok: true, value: { ok: true } }),
          getMcps: async () => ({ ok: true, value: { ok: true, mcps: [] } }),
          setMcpSubscription: async () => ({ ok: true, value: { ok: true } }),
          getPlugins: async () => ({ ok: true, value: { ok: true, plugins: [] } }),
          getQuotas: async () => ({ ok: true, value: { ok: true, quotas: [] } }),
          getAccount: async () => ({ ok: true, value: { ok: true, account: null } }),
          listSessions: async () => ({ ok: true, value: { ok: true, sessions: [] } }),
          getPreferences: async () => ({ ok: true, value: { ok: true, preferences: null } }),
          revokeDevice: async () => ({ ok: true, value: { ok: true } }),
          changePassword: async () => ({ ok: true, value: { ok: true } }),
          getSecurityState: async () => ({ ok: true, value: {} }),
          getWorkspace: async () => {
            wsSummaryCalls += 1
            return {
              ok: true,
              value: {
                ok: true,
                workspace: {
                  workspaceKind: 'virtual_desktop',
                  pendingWorkspaceKind: null,
                  workspaceKindLocked: true,
                  status: 'running',
                  browserPoolEnabled: true,
                  cloudExecutionEnabled: true,
                  virtualDesktopIdleDemoteMinutes: 15,
                },
              },
            }
          },
        })
        const wsCtrl = createWorkbenchController(webManagedBridge)
        await wsCtrl.init()
        assert.equal(wsSummaryCalls, 1, 'web_managed controller init must fetch enterpriseWorkspace once')
        assert.equal(wsCtrl.store.getSnapshot().workspaceSummary?.workspaceKind, 'virtual_desktop')
        assert.equal(wsCtrl.store.getSnapshot().workspaceSummary?.workspaceKindLocked, true)
        wsCtrl.dispose()
      } finally {
        if (prevWindow === undefined) delete globalThis.window
        else globalThis.window = prevWindow
      }

      // Verify CloudHandoffButton gating helpers and zh/en dictionary parity for handoff & workspace tier keys.
      const handoffOut = join(tempDir, 'cloud-handoff.mjs')
      await build({
        entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'CloudHandoffButton.tsx')],
        bundle: true,
        format: 'esm',
        platform: 'node',
        jsx: 'automatic',
        external: ['react', 'react/jsx-runtime', 'react-dom'],
        plugins: [{
          name: 'stub-react-handoff',
          setup(pluginBuild) {
            pluginBuild.onResolve({ filter: /^react(\/jsx-runtime|-dom)?$/ }, args => ({ path: args.path, namespace: 'stub-react-handoff' }))
            pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-handoff' }, args => ({
              contents: args.path === 'react/jsx-runtime'
                ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
                : args.path === 'react-dom'
                  ? 'export const createPortal = (node, container) => ({ __portal: true, node, container });'
                  : 'export const useCallback = (fn) => fn; export const useEffect = () => {}; export const useRef = (v) => ({ current: v }); export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
              loader: 'js',
            }))
          },
        }],
        outfile: handoffOut,
        logLevel: 'silent',
      })
      const handoffMod = await import(pathToFileURL(handoffOut).href)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'plain', draft: 'Analyze report' }, false), true)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'plain', draft: '   ' }, false), false)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'claimed', draft: '/help' }, false), false)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'sending', draft: 'Analyze report' }, false), false)
      assert.equal(handoffMod.isCloudHandoffButtonEnabled({ phase: 'plain', draft: 'Analyze report' }, true), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Pure cloud query', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '帮我整理本周业务汇总', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '请 @张明 复核本周方案', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Ask @alice about Q3 roadmap', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Email alice@example.com or bob.smith+1@corp.co.uk', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Upgrade @deepseek-ai/dsh and @types/node', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '请 @alice.wang 和 @john.doe 确认', occurrences: [], attachmentIds: [] }), false)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '分析 @report.pdf 中的关键指标', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Read @src/index.ts', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '请检查@src/app.ts中的权限校验', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '检查（@Makefile）和 `@Dockerfile` 配置', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '排查 @.env 配置差异', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: '读取 @文档/季度报告.docx 并总结', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Read @"C:\\My Docs\\report.pdf"', occurrences: [], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Analyze', occurrences: [{ kind: 'file' }], attachmentIds: [] }), true)
      assert.equal(handoffMod.hasLocalHandoffRisk({ draft: 'Analyze', occurrences: [], attachmentIds: ['att-1'] }), true)
      const zhHandoffKeys = Object.keys(localeDictionaries.zh).filter((k) => k.startsWith('wb.handoff.') || k.startsWith('wb.overview.workspace')).sort()
      const enHandoffKeys = Object.keys(localeDictionaries.en).filter((k) => k.startsWith('wb.handoff.') || k.startsWith('wb.overview.workspace')).sort()
      assert.ok(zhHandoffKeys.length >= 15, 'workspace tier & handoff translations populated')
      assert.ok(zhHandoffKeys.includes('wb.handoff.errorTitle') && zhHandoffKeys.includes('wb.handoff.close'), 'handoff error modal translations populated')
      assert.deepEqual(zhHandoffKeys, enHandoffKeys, 'workspace tier & handoff zh/en keys must match 100%')

      // Issue 14: ExecutionApprovalsTab coalesces in-flight polls and schedules serial setTimeout instead of overlapping setInterval.
      const execTabPollingSrc = [
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ExecutionApprovalsTab.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'execution-tab-helpers.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'execution-tab-approvals-view.tsx'), 'utf8'),
        readFileSync(join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'execution-tab-main-view.tsx'), 'utf8'),
      ].join('\n')
      assert.equal(/setInterval\s*\(/u.test(execTabPollingSrc), false, 'Issue 14: ExecutionApprovalsTab must not use overlapping setInterval polling')
      assert.match(execTabPollingSrc, /inFlightRefreshRef/u, 'Issue 14: ExecutionApprovalsTab must coalesce overlapping refreshAll requests')
      assert.match(execTabPollingSrc, /inFlightDetailRef/u, 'Issue 14: ExecutionApprovalsTab must coalesce overlapping loadRunDetail requests')

      // Blind-review Issue 10: emergencyStopLatched alert banner & retry copy present in zh/en and ExecutionApprovalsTab.
      assert.ok(typeof localeDictionaries.zh['wb.exec.emergencyStopLatchedWarn'] === 'string' && localeDictionaries.zh['wb.exec.emergencyStopLatchedWarn'].length > 0)
      assert.ok(typeof localeDictionaries.en['wb.exec.emergencyStopLatchedWarn'] === 'string' && localeDictionaries.en['wb.exec.emergencyStopLatchedWarn'].length > 0)
      assert.ok(typeof localeDictionaries.zh['wb.exec.emergencyStopRetryBtn'] === 'string' && localeDictionaries.zh['wb.exec.emergencyStopRetryBtn'].length > 0)
      assert.ok(typeof localeDictionaries.en['wb.exec.emergencyStopRetryBtn'] === 'string' && localeDictionaries.en['wb.exec.emergencyStopRetryBtn'].length > 0)
      assert.ok(execTabPollingSrc.includes('emergencyStopLatched') && execTabPollingSrc.includes('wb.exec.emergencyStopLatchedWarn'), 'Issue 10: ExecutionApprovalsTab must surface latched emergency-stop state')

      // Verify shared workbench-helpers pure functions (permission gating, device quota partitioning, default dispatch target, countdowns, cancelling state).
      {
        const helpersOut = join(tempDir, 'workbench-helpers.mjs')
        await build({
          entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'workbench-helpers.ts')],
          bundle: true,
          format: 'esm',
          platform: 'node',
          outfile: helpersOut,
          logLevel: 'silent',
        })
        const helpers = await import(pathToFileURL(helpersOut).href)

        const partitioned = helpers.partitionAccountDevices([
          { id: 'd1', hostname: 'Mac', platform: 'darwin', arch: 'arm64', clientVersion: '2.0.0', deviceKind: 'desktop', createdAt: '', lastSeenAt: '', current: true },
          { id: 'd2', hostname: 'Node', platform: 'linux', arch: 'x64', clientVersion: '2.0.0', deviceKind: 'computer_node', createdAt: '', lastSeenAt: '', current: false },
          { id: 'd3', hostname: 'CLI', platform: 'linux', arch: 'x64', clientVersion: '2.0.0', deviceKind: 'web_cli', createdAt: '', lastSeenAt: '', current: false },
          { id: 'd4', hostname: 'CloudWS', platform: 'linux', arch: 'x64', clientVersion: '2.0.0', deviceKind: 'web_managed', createdAt: '', lastSeenAt: '', current: false },
        ])
        assert.equal(partitioned.localDevices.length, 3, 'partitionAccountDevices separates non-web_managed devices')
        assert.equal(partitioned.cloudWorkspaces.length, 1, 'partitionAccountDevices isolates web_managed cloud workspaces')
        assert.equal(partitioned.quotaDeviceCount, 2, 'quotaDeviceCount includes desktop + computer_node only')

        assert.equal(helpers.shouldShowKnowledgeTab({ mode: 'server', signedIn: false, knowledgeEnabled: undefined, knowledgeAvailable: true, knowledgeAuthError: null, knowledgeSpacesCount: 0, canCreateSpace: false }), false)
        assert.equal(helpers.shouldShowKnowledgeTab({ mode: 'server', knowledgeEnabled: false, knowledgeAvailable: true, knowledgeAuthError: null, knowledgeSpacesCount: 0, canCreateSpace: false }), false)
        assert.equal(helpers.shouldShowKnowledgeTab({ mode: 'server', knowledgeEnabled: false, knowledgeAvailable: false, knowledgeAuthError: 'HTTP 401', knowledgeSpacesCount: 0, canCreateSpace: false }), true)
        assert.equal(helpers.shouldShowKnowledgeTab({ mode: 'server', knowledgeEnabled: false, knowledgeAvailable: false, knowledgeAuthError: null, knowledgeSpacesCount: 1, canCreateSpace: false }), true)
        assert.equal(helpers.shouldShowKnowledgeTab({ mode: 'server', knowledgeEnabled: true, knowledgeAvailable: false, knowledgeAuthError: null, knowledgeSpacesCount: 0, canCreateSpace: false }), true)

        assert.equal(helpers.shouldShowTasksTab({ mode: 'server', signedIn: true, cloudExecutionEnabled: false, remoteNodesCount: 0, hasRuns: false, hasApprovals: false, hasOwnedService: false, hasSchedules: false, personalScheduleEnabled: false }), false)
        assert.equal(helpers.shouldShowTasksTab({ mode: 'server', signedIn: true, cloudExecutionEnabled: false, remoteNodesCount: 1, hasRuns: false, hasApprovals: false, hasOwnedService: false, hasSchedules: false, personalScheduleEnabled: false }), true)
        assert.equal(helpers.shouldShowTasksTab({ mode: 'server', signedIn: true, cloudExecutionEnabled: false, remoteNodesCount: 0, hasRuns: true, hasApprovals: false, hasOwnedService: false, hasSchedules: false, personalScheduleEnabled: false }), true)
        assert.equal(helpers.shouldShowTasksTab({ mode: 'server', signedIn: true, cloudExecutionEnabled: true, remoteNodesCount: 0, hasRuns: false, hasApprovals: false, hasOwnedService: false, hasSchedules: false, personalScheduleEnabled: false }), true)

        assert.equal(helpers.shouldShowSchedulesSubTab({ personalScheduleEnabled: false, schedulesCount: 0 }), false)
        assert.equal(helpers.shouldShowSchedulesSubTab({ personalScheduleEnabled: false, schedulesCount: 2 }), true)
        assert.equal(helpers.shouldShowSchedulesSubTab({ personalScheduleEnabled: true, schedulesCount: 0 }), true)

        assert.equal(helpers.shouldShowImSection({ mode: 'server', signedIn: true, cloudExecutionEnabled: false, personalIm: { gatewayConfigured: false, personalDmEnabled: false, personalWeixinEnabled: false, replyBodyMode: 'summary', tenantBots: [], personalAccounts: [] }, personalImLoaded: true }), false)
        assert.equal(helpers.shouldShowImSection({ mode: 'server', signedIn: true, cloudExecutionEnabled: true, personalIm: { gatewayConfigured: true, personalDmEnabled: false, personalWeixinEnabled: false, replyBodyMode: 'summary', tenantBots: [{ id: 'b1', provider: 'wecom', label: 'Bot', status: 'active', identityMatched: false }], personalAccounts: [] }, personalImLoaded: true }), false, 'tenantBots alone without personalDmEnabled must not expose IM section')
        assert.equal(helpers.shouldShowImSection({ mode: 'server', signedIn: true, cloudExecutionEnabled: false, personalIm: { gatewayConfigured: true, personalDmEnabled: false, personalWeixinEnabled: false, replyBodyMode: 'summary', tenantBots: [], personalAccounts: [{ id: 'a1', provider: 'weixin', label: 'wx', externalBotId: null, status: 'connected', lastConnectedAt: null, lastError: null, updatedAt: '' }] }, personalImLoaded: true }), true)
        assert.equal(helpers.shouldShowImSection({ mode: 'server', signedIn: true, cloudExecutionEnabled: true, personalIm: { gatewayConfigured: true, personalDmEnabled: true, personalWeixinEnabled: false, replyBodyMode: 'summary', tenantBots: [], personalAccounts: [] }, personalImLoaded: true }), true)

        assert.equal(helpers.isNodeDispatchable({ deviceId: 'ws-starting', hostname: 'Cloud', platform: 'linux', arch: 'x64', deviceKind: 'web_managed', workspaceId: 'ws-1', workspaceKind: 'web', workspaceStatus: 'starting', vncAvailable: false, remoteDispatchEnabled: true, online: false, lastSeenAt: '' }), true)
        assert.equal(helpers.isNodeDispatchable({ deviceId: 'ws-error', hostname: 'Cloud', platform: 'linux', arch: 'x64', deviceKind: 'web_managed', workspaceId: 'ws-1', workspaceKind: 'web', workspaceStatus: 'error', vncAvailable: false, remoteDispatchEnabled: true, online: false, lastSeenAt: '' }), true)

        assert.equal(helpers.pickDefaultDispatchNodeId([
          { deviceId: 'local-1', hostname: 'Local', platform: 'win32', arch: 'x64', deviceKind: 'desktop', workspaceId: null, workspaceKind: null, vncAvailable: false, remoteDispatchEnabled: true, online: true, lastSeenAt: '' },
          { deviceId: 'cloud-1', hostname: 'Cloud', platform: 'linux', arch: 'x64', deviceKind: 'web_managed', workspaceId: 'ws-1', workspaceKind: 'web', workspaceStatus: 'sleeping', vncAvailable: false, remoteDispatchEnabled: true, online: false, lastSeenAt: '' },
        ], 'local-1'), 'cloud-1', 'pickDefaultDispatchNodeId prioritizes wakeable cloud workspace over local desktop')
        assert.equal(helpers.pickDefaultDispatchNodeId([
          { deviceId: 'local-1', hostname: 'Local', platform: 'win32', arch: 'x64', deviceKind: 'desktop', workspaceId: null, workspaceKind: null, vncAvailable: false, remoteDispatchEnabled: true, online: true, lastSeenAt: '' },
          { deviceId: 'cloud-workspace:on-demand', hostname: 'OnDemand', platform: 'linux', arch: 'x64', deviceKind: 'web_managed', workspaceId: null, workspaceKind: 'web', workspaceProvisioning: 'on_demand', vncAvailable: false, remoteDispatchEnabled: true, online: true, lastSeenAt: '' },
        ], 'local-1'), 'cloud-workspace:on-demand', 'pickDefaultDispatchNodeId selects server-provided on-demand cloud workspace over local desktop')
        assert.equal(helpers.pickDefaultDispatchNodeId([
          { deviceId: 'local-1', hostname: 'Local', platform: 'win32', arch: 'x64', deviceKind: 'desktop', workspaceId: null, workspaceKind: null, vncAvailable: false, remoteDispatchEnabled: true, online: true, lastSeenAt: '' },
        ], 'local-1'), 'local-1', 'pickDefaultDispatchNodeId never synthesizes absent on-demand sentinel; falls back to local desktop')

        assert.equal(helpers.isRunCancelling({ status: 'running', cancelled: true }), true)
        assert.equal(helpers.isRunCancelling({ status: 'cancelled', cancelled: true }), false)
        assert.equal(helpers.isRunCancelling({ status: 'running', cancelled: false }), false)
        const now = 1_750_000_000_000
        const cdUrgent = helpers.formatApprovalCountdown(now + 120_000, now, true)
        assert.equal(cdUrgent?.urgent, true)
        assert.equal(cdUrgent?.expired, false)
        const cdSubSec = helpers.formatApprovalCountdown(now + 500, now, true)
        assert.equal(cdSubSec?.expired, false, 'sub-second remaining approval must not report expired early')
        const cdExpired = helpers.formatApprovalCountdown(now - 1_000, now, false)
        assert.equal(cdExpired?.expired, true)
        assert.equal(helpers.formatRelativeRunTime(0, now, true), '', 'zero timestamp must be treated as invalid')
        assert.equal(helpers.formatRelativeRunTime(now - 30_000, now, true), '刚刚')
        assert.equal(helpers.formatRelativeRunTime(now - 180_000, now, false), '3m ago')

        // Verify reconcileFirstPage drops removed page-1 items, preserves deeper pages, and maintains sort order.
        const inspectorOut = join(tempDir, 'run-detail-inspector.mjs')
        await build({
          entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'use-run-detail-inspector.ts')],
          bundle: true,
          format: 'esm',
          platform: 'node',
          plugins: [{
            name: 'stub-react-inspector',
            setup(pluginBuild) {
              pluginBuild.onResolve({ filter: /^react$/ }, (args) => ({ path: args.path, namespace: 'stub-react-inspector' }))
              pluginBuild.onLoad({ filter: /.*/, namespace: 'stub-react-inspector' }, () => ({
                contents: 'export const useCallback = (fn) => fn; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useRef = (v) => ({ current: v }); export const useState = (v) => [typeof v === "function" ? v() : v, () => {}];',
                loader: 'js',
              }))
            },
          }],
          outfile: inspectorOut,
          logLevel: 'silent',
        })
        const { reconcileFirstPage } = await import(pathToFileURL(inspectorOut).href)
        const reconciled = reconcileFirstPage(
          [{ id: 'a1', exp: 10 }, { id: 'a2', exp: 20 }, { id: 'a3', exp: 30 }],
          [{ id: 'a4', exp: 5 }, { id: 'a2', exp: 20 }],
          2,
          (a, b) => a.exp - b.exp,
        )
        assert.deepEqual(reconciled.map((x) => x.id), ['a4', 'a2', 'a3'], 'reconcileFirstPage must drop decided page-1 item a1, keep page-2 item a3, and preserve sort')

        // Verify Desktop IPC status allowlist includes semantic filters and desktop-runner-bridge forwards pagination opts.
        const ipcSrc = readFileSync(join(APP_DIR, 'src', 'pro', 'ipc-handlers.ts'), 'utf8')
        assert.ok(ipcSrc.includes("'active', 'completed', 'abnormal'"), 'Desktop IPC VALID_RUN_STATUSES must accept semantic status filters')
        const desktopBridgeSrc = readFileSync(join(APP_DIR, 'src', 'pro', 'desktop-runner-bridge.ts'), 'utf8')
        assert.ok(desktopBridgeSrc.includes('listRuns: (status, opts) => ent().listRuns(status, opts)'), 'desktop-runner-bridge must forward pagination opts for listRuns')
        assert.ok(desktopBridgeSrc.includes('listApprovals: (status, opts) => ent().listApprovals(status, opts)'), 'desktop-runner-bridge must forward pagination opts for listApprovals')

        // Stateful hook regression test: verify ExecutionApprovalsTab mount + state updates trigger refreshAll exactly once (no infinite fetch loop).
        const execMountOut = join(tempDir, 'exec-tab-mount.mjs')
        await build({
          entryPoints: [join(APP_DIR, 'src', 'workbench-plugin', 'client', 'components', 'ExecutionApprovalsTab.tsx')],
          bundle: true,
          format: 'esm',
          platform: 'node',
          jsx: 'automatic',
          plugins: [{
            name: 'stateful-react-exec-mount',
            setup(pluginBuild) {
              pluginBuild.onResolve({ filter: /^react(?:-dom|\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'stateful-react-exec' }))
              pluginBuild.onLoad({ filter: /.*/, namespace: 'stateful-react-exec' }, (args) => ({
                contents: args.path === 'react/jsx-runtime'
                  ? 'export const jsx = (type, props) => ({ type, props }); export const jsxs = (type, props) => ({ type, props }); export const Fragment = Symbol("Fragment");'
                  : args.path === 'react-dom'
                    ? 'export const createPortal = (node) => node;'
                    : `
                      const hookState = () => globalThis.__execHookRuntime;
                      const depsChanged = (prev, next) => !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));
                      export const useState = (init) => {
                        const rt = hookState(); const idx = rt.cursor++;
                        if (!(idx in rt.slots)) {
                          const slot = {
                            value: typeof init === 'function' ? init() : init,
                            setter: (val) => {
                              const nextVal = typeof val === 'function' ? val(slot.value) : val;
                              if (!Object.is(slot.value, nextVal)) { slot.value = nextVal; rt.scheduleRender(); }
                            },
                          };
                          rt.slots[idx] = slot;
                        }
                        return [rt.slots[idx].value, rt.slots[idx].setter];
                      };
                      export const useRef = (init) => {
                        const rt = hookState(); const idx = rt.cursor++;
                        if (!(idx in rt.slots)) rt.slots[idx] = { current: init };
                        return rt.slots[idx];
                      };
                      export const useMemo = (fn, deps) => {
                        const rt = hookState(); const idx = rt.cursor++;
                        const prev = rt.slots[idx];
                        if (!prev || depsChanged(prev.deps, deps)) rt.slots[idx] = { value: fn(), deps };
                        return rt.slots[idx].value;
                      };
                      export const useCallback = (fn, deps) => useMemo(() => fn, deps);
                      export const useEffect = (fn, deps) => {
                        const rt = hookState(); const idx = rt.cursor++;
                        const prev = rt.slots[idx];
                        if (!prev || depsChanged(prev.deps, deps)) {
                          rt.slots[idx] = { deps, cleanup: prev?.cleanup };
                          rt.pendingEffects.push({ idx, fn });
                        }
                      };
                    `,
                loader: 'js',
              }))
            },
          }],
          outfile: execMountOut,
          logLevel: 'silent',
        })
        const { ExecutionApprovalsTab } = await import(pathToFileURL(execMountOut).href)
        let runsFetchCount = 0
        let approvalsFetchCount = 0
        let renderCount = 0
        const mockProps = {
          status: { mode: 'enterprise', runtimeEnvironment: 'desktop', targetUrl: '', desktopVersion: '2.3.0', dshVersion: '0.3.0', canSwitch: false, enterprise: { mode: 'server', user: 'alice@example.com' } },
          sessionsCatalog: [],
          t: (k) => k,
          onRefreshStatus: async () => {},
          onPendingApprovalsChange: () => {},
          onExecutionPresenceChange: () => {},
          bridge: {
            platform: 'win32',
            versions: { electron: '', chrome: '', node: '' },
            connection: {
              enterpriseComputerNodes: async () => ({ ok: true, nodes: [] }),
              enterpriseSchedules: async () => ({ ok: true, schedules: [], ownedServiceJobs: [] }),
              enterpriseApprovals: async () => { approvalsFetchCount += 1; return { ok: true, approvals: [] } },
              enterpriseRuns: async () => { runsFetchCount += 1; return { ok: true, runs: [{ id: 'run-1', status: 'succeeded', prompt: 'Hello' }], ownedServiceRuns: [] } },
            },
            update: { getStatus: async () => ({}), check: async () => ({ hasUpdate: false }), install: async () => ({ started: false }), dismiss: async () => {} },
          },
        }
        const rt = {
          slots: [],
          cursor: 0,
          pendingEffects: [],
          scheduled: false,
          render() {
            if (renderCount >= 20) return
            renderCount += 1
            rt.cursor = 0
            rt.pendingEffects = []
            ExecutionApprovalsTab({ ...mockProps })
            const effects = rt.pendingEffects.splice(0)
            for (const eff of effects) {
              rt.slots[eff.idx]?.cleanup?.()
              const nextCleanup = eff.fn()
              if (typeof nextCleanup === 'function') rt.slots[eff.idx].cleanup = nextCleanup
            }
          },
          scheduleRender() {
            if (rt.scheduled) return
            rt.scheduled = true
            queueMicrotask(() => {
              rt.scheduled = false
              rt.render()
            })
          },
          unmount() {
            for (const slot of rt.slots) slot?.cleanup?.()
          },
        }
        globalThis.__execHookRuntime = rt
        try {
          rt.render()
          await new Promise((r) => setTimeout(r, 80))
          assert.equal(runsFetchCount, 1, `ExecutionApprovalsTab must fetch runs exactly once on mount, got ${String(runsFetchCount)} (renders=${String(renderCount)})`)
          assert.equal(approvalsFetchCount, 1, `ExecutionApprovalsTab must fetch approvals exactly once on mount, got ${String(approvalsFetchCount)}`)
        } finally {
          rt.unmount()
          delete globalThis.__execHookRuntime
        }
      }

      // Workbench UI design-guide static compliance guard (docs/ui-design-guide.md)
      {
        const wbClientDir = join(APP_DIR, 'src', 'workbench-plugin', 'client')
        const { CSS: wbRuntimeCss } = await import(pathToFileURL(join(wbClientDir, 'styles.ts')).href)
        assert.equal(typeof wbRuntimeCss, 'string', 'workbench styles.ts must export string CSS')
        assert.ok(wbRuntimeCss.length > 0, 'workbench styles.ts must define non-empty CSS')
        const cleanCss = wbRuntimeCss.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, ' '))
        const cssLines = cleanCss.split(/\r?\n/)
        const colorViolations = []
        const staticTokenViolations = []
        const themeSelectorViolations = []
        const weightViolations = []
        const radiusViolations = []
        const cornerViolations = []
        const borderViolations = []
        const hoverViolations = []
        const hasViolations = []
        const stack = []
        let pending = ''
        let pendingLine = 1
        for (let idx = 0; idx < cssLines.length; idx += 1) {
          const line = cssLines[idx]
          const stripped = line.replace(/url\([^)]*\)/g, 'url(...)')
          if (/(#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\()/i.test(stripped) || /:\s*(?:white|black)\b/i.test(stripped)) {
            colorViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          if (/--dsw-static-/.test(stripped)) staticTokenViolations.push(`L${idx + 1}: ${line.trim()}`)
          if (/\[data-(?:theme|ds-dark-theme)\b|prefers-color-scheme/.test(stripped)) themeSelectorViolations.push(`L${idx + 1}: ${line.trim()}`)
          for (const m of stripped.matchAll(/font-weight:\s*(\d+|bold|bolder)/gi)) {
            const val = m[1].toLowerCase()
            if (val === 'bold' || val === 'bolder' || Number(val) > 500) weightViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          for (const m of stripped.matchAll(/border-radius:\s*([^;}]+)/gi)) {
            const val = m[1].trim()
            if (val === '0' || val === 'inherit') continue
            if (!val.includes('var(--dsw-radius-') && !/(?:50%|100%|999px|9999px)/.test(val)) radiusViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          if (hasOnePxNeutralBorder(stripped)) {
            borderViolations.push(`L${idx + 1}: ${line.trim()}`)
          }
          if (/:has\(/.test(stripped)) hasViolations.push(`L${idx + 1}: ${line.trim()}`)
          for (let c = 0; c < stripped.length; c += 1) {
            const ch = stripped[c]
            if (ch === '{') {
              const prelude = pending.trim()
              const isAt = prelude.startsWith('@')
              const isHover = isAt && isHoverHoverMedia(prelude)
              if (!isAt && prelude.includes(':hover') && !stack.some((f) => f.isHover)) {
                hoverViolations.push(`L${pendingLine}: ${prelude}`)
              }
              stack.push({ isAt, isHover, startLine: pendingLine, body: '' })
              pending = ''
            } else if (ch === '}') {
              const frame = stack.pop()
              if (frame && !frame.isAt) {
                const body = frame.body + pending
                if (/border-radius:\s*[^;}]*(?:50%|100%|999px|9999px)/.test(body) && !/corner-shape:\s*round/.test(body)) {
                  cornerViolations.push(`L${frame.startLine}: missing corner-shape: round`)
                }
              }
              pending = ''
            } else if (ch === ';') {
              if (stack.length > 0 && !stack[stack.length - 1].isAt) stack[stack.length - 1].body += pending + ';'
              pending = ''
            } else {
              if (pending === '' && !/\s/.test(ch)) pendingLine = idx + 1
              pending += ch
            }
          }
          if (pending !== '') pending += '\n'
        }
        assert.deepEqual(colorViolations, [], 'workbench styles.ts must not hardcode literal colors:\n' + colorViolations.join('\n'))
        assert.deepEqual(staticTokenViolations, [], 'workbench styles.ts must not reference --dsw-static-*:\n' + staticTokenViolations.join('\n'))
        assert.deepEqual(themeSelectorViolations, [], 'workbench styles.ts must not contain theme selectors:\n' + themeSelectorViolations.join('\n'))
        assert.deepEqual(weightViolations, [], 'workbench styles.ts must keep font-weight <= 500:\n' + weightViolations.join('\n'))
        assert.deepEqual(radiusViolations, [], 'workbench styles.ts must use --dsw-radius-* tokens:\n' + radiusViolations.join('\n'))
        assert.deepEqual(cornerViolations, [], 'workbench styles.ts circular/pill radii must pair with corner-shape: round:\n' + cornerViolations.join('\n'))
        assert.deepEqual(borderViolations, [], 'workbench styles.ts neutral borders must use 0.5px:\n' + borderViolations.join('\n'))
        assert.deepEqual(hoverViolations, [], 'workbench styles.ts :hover rules must be wrapped in @media (hover: hover):\n' + hoverViolations.join('\n'))
        assert.deepEqual(hasViolations, [], 'workbench styles.ts must not use :has():\n' + hasViolations.join('\n'))

        const collectTsx = (dir, prefix = '') => {
          const out = []
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name
            const full = join(dir, entry.name)
            if (entry.isDirectory()) out.push(...collectTsx(full, rel))
            else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push({ rel, full })
          }
          return out
        }
        const rawSelectViolations = []
        const rawCheckRadioViolations = []
        const nativeTitleViolations = []
        for (const { rel, full } of collectTsx(wbClientDir)) {
          const src = readFileSync(full, 'utf8')
          if (/<select\b/.test(src)) rawSelectViolations.push(rel)
          for (const tag of scanJsxOpeningTags(src)) {
            if (tag.tagName === 'input' && /\btype\s*=\s*['"](?:checkbox|radio)['"]/.test(tag.attrsText)) {
              if (!/\bclassName\s*=\s*['"][^'"]*(?:dsh_wb_kb_checkboxInput|dsh_wb_radioInput)/.test(tag.attrsText)) {
                rawCheckRadioViolations.push(`${rel}:L${tag.line}: ${tag.raw.slice(0, 100)}`)
              }
            }
            if (tag.tagName !== 'iframe' && /(?<![.\w-])title\s*=(?!=)/.test(tag.attrsText)) {
              nativeTitleViolations.push(`${rel}:L${tag.line}: <${tag.tagName} title=...>`)
            }
          }
        }
        assert.deepEqual(rawSelectViolations, [], 'workbench TSX must use SelectMenu instead of native <select>:\n' + rawSelectViolations.join('\n'))
        assert.deepEqual(rawCheckRadioViolations, [], 'workbench checkbox/radio inputs must use monochrome styled classes:\n' + rawCheckRadioViolations.join('\n'))
        assert.deepEqual(nativeTitleViolations, [], 'workbench HTML elements must use Tooltip instead of native title:\n' + nativeTitleViolations.join('\n'))
      }

      console.log('✓ Phase 2+3 workbench TypertRegistry + GatewayClient descriptor validation, execution tab, UI design-guide static guard, and live RPC round-trip verified')
      if (ctx._runImAndRegressions) await ctx._runImAndRegressions(ctx)
    } finally {
      if (prevSock === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
      else process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = prevSock
      if (prevTok === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
      else process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = prevTok
      bridgeServer.closeAllConnections?.()
      await new Promise((ok) => bridgeServer.close(ok))
    }

  Object.assign(ctx, { createServer })
}
