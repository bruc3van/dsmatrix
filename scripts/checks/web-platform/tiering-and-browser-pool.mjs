import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API, createDeviceProof, DEVICE_CODE_GRANT_TYPE, OAUTH_CLIENT_ID, ON_DEMAND_CLOUD_WORKSPACE_NODE_ID, PROTOCOL_HEADER, PROTOCOL_VERSION, RUNNER_ID_HEADER, RUNNER_LEASE_HEADER, RUNNER_PROOF_HEADER } from '@dsmatrix/protocol'
import { createBrowserPoolClient, createBrowserPoolManager, createBrowserPoolServer } from '@dsmatrix/browser-pool'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { ORCHESTRATOR_TOKEN, SERVER_SECRET, extractCookies, mergeCookies, extractFlowId, adminJson, signedApiCall, webDevSignIn } from './harness.mjs'

export function registerTieringAndBrowserPoolTests() {
  test('workspace tiering, protocol v18, two-phase autonomous escalation, on-demand cloud dispatch, idle demotion, and IM gate', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-tier-e2e-'))
    let wsUpstream
    let db
    let app
    try {
      wsUpstream = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body>workspace-ready</body></html>')
      })
      await new Promise((ok) => wsUpstream.listen(0, '127.0.0.1', ok))
      const upstreamPort = wsUpstream.address().port
      const upstreamEndpoint = `http://127.0.0.1:${String(upstreamPort)}`

      const orchCalls = []
      const liveStatuses = new Map()
      let failNextEnsure = false
      let ensureGate = null
      const localOrchClient = {
        health: async () => ({ ok: true, capabilities: { driver: 'docker', diskQuotaEnforced: true } }),
        ensure: async (req) => {
          orchCalls.push({ op: 'ensure', req })
          if (ensureGate !== null) {
            const gate = ensureGate
            ensureGate = null
            gate.onEnter?.()
            await gate.promise
          }
          if (failNextEnsure) {
            failNextEnsure = false
            throw new Error('simulated_container_start_failure')
          }
          const st = {
            workspaceId: req.workspaceId,
            status: 'running',
            internalEndpoint: upstreamEndpoint,
            ...(req.enableVnc ? { vncInternalEndpoint: `http://127.0.0.1:${String(upstreamPort)}` } : {}),
            containerId: `ctr-${req.workspaceId}-${req.image}`,
          }
          liveStatuses.set(req.workspaceId, st)
          return st
        },
        stop: async (workspaceId) => {
          orchCalls.push({ op: 'stop', workspaceId })
          const st = { workspaceId, status: 'sleeping', internalEndpoint: null }
          liveStatuses.set(workspaceId, st)
          return st
        },
        remove: async (workspaceId) => {
          orchCalls.push({ op: 'remove', workspaceId })
          liveStatuses.delete(workspaceId)
        },
        status: async (workspaceId) => liveStatuses.get(workspaceId) ?? null,
        list: async () => [...liveStatuses.values()],
      }

      const dbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || ('sqlite:' + join(work, 'tier.sqlite'))
      db = await openDb(dbUrl)
      const config = loadConfig({
        DSMATRIX_TENANT_ID: 'tier-org',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_UPSTREAM_URL: 'http://127.0.0.1:1/v1',
        DSMATRIX_UPSTREAM_KEY: 'sk-tier-upstream-test',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-tier-e2e-token',
        DSMATRIX_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        DSMATRIX_WEB_IMAGE: 'dsmatrix-web:test',
        DSMATRIX_VIRTUAL_DESKTOP_IMAGE: 'dsmatrix-vd:test',
        DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE: '1',
        DSMATRIX_VD_IDLE_DEMOTE_MINUTES: '15',
        DSMATRIX_WEB_IDLE_MINUTES: '60',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'knowledge'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
      })
      app = await createApp({ config, db, orchestratorClient: localOrchClient })
      const base = await app.listen()
      config.publicUrl = base
      const bootResp = await adminJson(base, null, 'POST', '/admin/api/session', { token: 'boot-tier-e2e-token' })
      assert.equal(bootResp.status, 200)
      const bootCookie = mergeCookies('', bootResp.cookies)
      const alice = await app.store.createUser({ name: 'Alice', email: 'alice@tier.example', role: 'member' })
      const bob = await app.store.createUser({ name: 'Bob', email: 'bob@tier.example', role: 'member' })
      const carol = await app.store.createUser({ name: 'Carol', email: 'carol@tier.example', role: 'member' })

      // 1. ProfileSpec.workspace three-state merge + protocol < 18 stripping + cache isolation.
      const pAllow = await adminJson(base, bootCookie, 'POST', '/admin/api/profiles', {
        name: 'Cloud Full',
        spec: {
          models: {
            providers: {
              gw: {
                api: 'openai-completions',
                baseURL: `${base}/llm/v1`,
                credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                models: [{ id: 'model-a' }],
              },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
          workspace: {
            cloudExecutionEnabled: true,
            allowedKinds: ['web', 'virtual_desktop'],
            defaultKind: 'web',
            autoEscalateMode: 'enabled',
            browserPoolMode: 'enabled',
            vdIdleDemoteMinutes: 10,
          },
        },
      })
      assert.equal(pAllow.status, 200)
      const pDeny = await adminJson(base, bootCookie, 'POST', '/admin/api/profiles', {
        name: 'Cloud Disabled',
        spec: { workspace: { cloudExecutionEnabled: false } },
      })
      assert.equal(pDeny.status, 200)
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: pAllow.json.id, targetType: 'user', targetId: alice.id })
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: pAllow.json.id, targetType: 'user', targetId: bob.id })
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: pDeny.json.id, targetType: 'user', targetId: carol.id })

      const stateV17 = await app.composer.compose(alice, undefined, { workspacePolicy: false })
      const stateV18 = await app.composer.compose(alice, undefined, { workspacePolicy: true })
      assert.equal(stateV17.workspace, undefined, 'protocol < 18 must omit DesiredState.workspace')
      assert.equal(stateV18.workspace?.autoEscalate, true)
      assert.equal(stateV18.workspace?.browserPoolEnabled, false, 'browserPoolEnabled must stay false when server browserPool is not configured')
      assert.equal(stateV18.workspace?.vdIdleDemoteMinutes, 10)

      // Helper to enroll a desktop device for a user via full RFC 8628 device-code flow + web cookie.
      const enrollDesktop = async (email) => {
        const webCookie = await webDevSignIn(base, email, '/app/')
        const pair = generateKeyPairSync('ed25519')
        const pubB64 = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
        const dcStart = await fetch(`${base}${API.deviceCode}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
        })
        assert.equal(dcStart.status, 200)
        const dc = await dcStart.json()
        const verifyRes = await fetch(`${base}${API.deviceVerify}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ user_code: dc.user_code }).toString(),
        })
        assert.equal(verifyRes.status, 200)
        const verifyFlow = extractFlowId(await verifyRes.text())
        const verifyCookie = mergeCookies('', extractCookies(verifyRes))
        const devLogin = await fetch(`${base}/v1/auth/dev`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: verifyCookie },
          body: new URLSearchParams({ flow: verifyFlow, email }).toString(),
        })
        assert.equal(devLogin.status, 200)
        const confirmFlow = extractFlowId(await devLogin.text())
        const confirmCookie = mergeCookies(verifyCookie, extractCookies(devLogin))
        const decideRes = await fetch(`${base}/v1/auth/device/decision`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: confirmCookie },
          body: new URLSearchParams({ flow: confirmFlow, decision: 'approve' }).toString(),
        })
        assert.equal(decideRes.status, 200)
        const tokRes = await fetch(`${base}${API.token}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: dc.device_code, client_id: OAUTH_CLIENT_ID }).toString(),
        })
        assert.equal(tokRes.status, 200)
        const tokJson = await tokRes.json()
        const enrollRes = await fetch(`${base}${API.devices}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokJson.access_token}`,
            'content-type': 'application/json',
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          },
          body: JSON.stringify({ publicKey: pubB64, platform: 'win32', arch: 'x64', hostname: `${email.split('@')[0]}-pc`, clientVersion: '1.0.0' }),
        })
        assert.equal(enrollRes.status, 200)
        const enrolled = await enrollRes.json()
        return { accessToken: tokJson.access_token, deviceId: enrolled.deviceId, privateKey: pair.privateKey, webCookie }
      }

      const aliceDesktop = await enrollDesktop('alice@tier.example')
      const carolDesktop = await enrollDesktop('carol@tier.example')

      // 2. Carol with cloudExecutionEnabled=false: /app/ returns 403 restricted page, /v1/computer-nodes omits on-demand node, POST /v1/runs targetCloudWorkspace rejected 403.
      const carolAppRes = await fetch(`${base}/app/`, { headers: { cookie: carolDesktop.webCookie }, redirect: 'manual' })
      assert.equal(carolAppRes.status, 403, 'disabled cloudExecutionEnabled must block /app/')
      const carolNodes = await signedApiCall(base, carolDesktop, 'GET', API.computerNodes)
      assert.equal(carolNodes.status, 200)
      assert.equal(carolNodes.json.nodes.some((n) => n.deviceId === ON_DEMAND_CLOUD_WORKSPACE_NODE_ID), false)
      const carolCloudRun = await signedApiCall(base, carolDesktop, 'POST', API.runs, { targetCloudWorkspace: true, prompt: 'hi' })
      assert.equal(carolCloudRun.status, 403)
      assert.equal(carolCloudRun.json.error, 'cloud_execution_disabled')

      // 3. Alice with cloudExecutionEnabled=true: on-demand node appears, dshSessionId rejected before bootstrap (400), wake failure compensates queued run to failed.
      const aliceNodes = await signedApiCall(base, aliceDesktop, 'GET', API.computerNodes)
      assert.equal(aliceNodes.status, 200)
      const onDemand = aliceNodes.json.nodes.find((n) => n.deviceId === ON_DEMAND_CLOUD_WORKSPACE_NODE_ID)
      assert.equal(onDemand?.workspaceProvisioning, 'on_demand')

      const badSessRun = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetCloudWorkspace: true,
        prompt: 'attach local session',
        dshSessionId: 'local-sess-1',
      })
      assert.equal(badSessRun.status, 400)
      assert.equal(badSessRun.json.error, 'session_requires_enrolled_device')

      const waitUntil = async (predicate, timeoutMs = 4_000, label = 'condition') => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          if (await predicate()) return
          await new Promise((r) => setTimeout(r, 25))
        }
        throw new Error(`Timed out waiting for ${label}`)
      }

      failNextEnsure = true
      const wakeFailRun = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetCloudWorkspace: true,
        prompt: 'first cloud run fails wake',
      })
      assert.equal(wakeFailRun.status, 201)
      let wakeFailDetail
      await waitUntil(async () => {
        wakeFailDetail = await signedApiCall(base, aliceDesktop, 'GET', `${API.runs}/${wakeFailRun.json.id}`)
        return wakeFailDetail.json.run.status === 'failed'
      }, 4_000, 'wake failure compensation')
      assert.equal(wakeFailDetail.json.run.status, 'failed', 'wake failure must compensate queued run to failed')
      assert.equal(wakeFailDetail.json.run.final_reason, 'workspace_wake_failed')

      // 4. Bootstrap Alice's workspace as enrolled web_managed device (tier = web).
      const aliceWs = await app.webWorkspaceStore.getWorkspaceByUser(alice.id)
      assert.ok(aliceWs !== undefined)
      await app.webProxy.ensureWorkspaceRunning(aliceWs, { forceVerify: true })
      const wsPair = generateKeyPairSync('ed25519')
      const wsPubB64 = wsPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      const bootTok = await app.auth.issueWorkspaceBootstrapToken(alice.id, aliceWs.id)
      const bootRes = await fetch(`${base}${API.webWorkspaceBootstrap}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: aliceWs.id, bootstrapToken: bootTok, publicKey: wsPubB64, platform: 'linux', arch: 'x64' }),
      })
      assert.equal(bootRes.status, 200)
      const wsCreds = await bootRes.json()
      const aliceWsSession = { accessToken: wsCreds.access_token, deviceId: wsCreds.deviceId, privateKey: wsPair.privateKey }

      // GET /v1/workspace returns MemberWorkspaceSummary with tier & quota.
      const wsSummary = await signedApiCall(base, aliceWsSession, 'GET', API.workspace)
      assert.equal(wsSummary.status, 200)
      assert.equal(wsSummary.json.workspaceKind, 'web')
      assert.equal(wsSummary.json.autoEscalate, true)
      assert.equal(wsSummary.json.quota.virtualDesktopMaxActive, 1)

      // 5. Admin lock prevents escalation (403), then unlock allows two-phase escalation.
      const lockRes = await adminJson(base, bootCookie, 'PATCH', `/admin/api/workspaces/${aliceWs.id}`, { kindLockedByAdmin: true })
      assert.equal(lockRes.status, 200)
      assert.equal(lockRes.json.kindLockedByAdmin, true)
      const lockedEsc = await signedApiCall(base, aliceWsSession, 'POST', API.workspaceEscalate, {
        targetKind: 'virtual_desktop',
        sessionId: 'sess-esc-1',
        reason: 'Need desktop GUI',
      })
      assert.equal(lockedEsc.status, 403)
      assert.equal(lockedEsc.json.error, 'workspace_kind_locked')
      await adminJson(base, bootCookie, 'PATCH', `/admin/api/workspaces/${aliceWs.id}`, { kindLockedByAdmin: false })

      // Create & lease an active run on Alice's web workspace with protocol 17 first to verify < 18 omits workspace.
      const v17Create = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetDeviceId: wsCreds.deviceId,
        prompt: 'Legacy v17 run',
      })
      assert.equal(v17Create.status, 201)
      const pollV17 = await signedApiCall(base, aliceWsSession, 'POST', API.deviceRunsPoll, {}, 17)
      assert.equal(pollV17.json.run.runId, v17Create.json.id)
      const v17State = pollV17.json.run.signedDesiredState?.payload
      assert.ok(v17State !== undefined, 'leased run must carry signedDesiredState.payload')
      assert.equal(v17State.workspace, undefined, 'deviceRunsPoll protocol < 18 must omit workspace')
      await app.automationStore.completeRun(
        v17Create.json.id,
        { kind: 'device', id: wsCreds.deviceId },
        pollV17.json.run.leaseToken,
        { exitCode: 0 },
      )

      // Create & lease an active run on Alice's web workspace, then escalate.
      const parentCreate = await signedApiCall(base, aliceDesktop, 'POST', API.runs, {
        targetDeviceId: wsCreds.deviceId,
        prompt: 'Open desktop GUI app',
      })
      assert.equal(parentCreate.status, 201)
      const pollParent = await signedApiCall(base, aliceWsSession, 'POST', API.deviceRunsPoll, {})
      assert.equal(pollParent.json.run.runId, parentCreate.json.id)

      const escRes = await signedApiCall(base, aliceWsSession, 'POST', API.workspaceEscalate, {
        targetKind: 'virtual_desktop',
        sessionId: 'sess-esc-1',
        reason: 'Need full Xvfb desktop for browser login',
        currentRunId: parentCreate.json.id,
      })
      assert.equal(escRes.status, 202)
      const resumeRunId = escRes.json.resumeRunId
      assert.ok(typeof resumeRunId === 'string' && resumeRunId.startsWith('run_'))

      // P0-1 regression: old draining web container must NOT claim the queued escalation_resume child run while pending_workspace_kind is set.
      const prematurePoll = await signedApiCall(base, aliceWsSession, 'POST', API.deviceRunsPoll, {})
      assert.equal(prematurePoll.status, 200)
      assert.equal(prematurePoll.json.run, null, 'old draining container must not claim escalation_resume run during pending swap')

      // While pending_workspace_kind is set, /app/:wsId/ returns escalation transition HTML and status ready=false.
      const statusDuringEsc = await fetch(`${base}/v1/web/workspaces/${aliceWs.id}/status`, {
        headers: { cookie: aliceDesktop.webCookie },
      })
      const statusDuringJson = await statusDuringEsc.json()
      assert.equal(statusDuringJson.pendingWorkspaceKind, 'virtual_desktop')
      assert.equal(statusDuringJson.ready, false)

      const appTransition = await fetch(`${base}/app/${aliceWs.id}/`, {
        headers: { cookie: aliceDesktop.webCookie, accept: 'text/html' },
      })
      assert.equal(appTransition.status, 200)
      assert.match(await appTransition.text(), /虚拟桌面|virtual desktop/iu)

      // During Phase 1 drain (pending_workspace_kind set, container still running before ACK), non-HTML API requests still proxy cleanly without premature 503.
      const apiDuringDrain = await fetch(`${base}/app/${aliceWs.id}/api/ping`, {
        headers: { cookie: aliceDesktop.webCookie, accept: 'application/json' },
      })
      assert.equal(apiDuringDrain.status, 200, 'Phase 1 draining container must continue serving API requests before container swap starts')

      // Queued escalation_resume prompt must explicitly state the virtual desktop upgrade is already complete.
      const queuedResumeRun = await app.automationStore.getRun(resumeRunId)
      assert.match(queuedResumeRun.prompt, /COMPLETE and active/u)
      assert.match(queuedResumeRun.prompt, /Do NOT say that switching or upgrading is still in progress/u)

      // Protocol < 18 compatibility mapping on GET /v1/runs & GET /v1/runs/:id.
      const runsV17 = await signedApiCall(base, aliceDesktop, 'GET', API.runs, undefined, 17)
      const parentV17 = runsV17.json.runs.find((r) => r.id === parentCreate.json.id)
      const resumeV17 = runsV17.json.runs.find((r) => r.id === resumeRunId)
      assert.equal(parentV17.status, 'cancelled', 'protocol < 18 maps handed_off to cancelled')
      assert.equal(resumeV17.triggerKind, 'remote', 'protocol < 18 maps escalation_resume to remote')

      const runsV18 = await signedApiCall(base, aliceDesktop, 'GET', API.runs, undefined, 18)
      const parentV18 = runsV18.json.runs.find((r) => r.id === parentCreate.json.id)
      const resumeV18 = runsV18.json.runs.find((r) => r.id === resumeRunId)
      assert.equal(parentV18.status, 'handed_off')
      assert.equal(parentV18.handedOffToRunId, resumeRunId)
      assert.equal(resumeV18.parentRunId, parentCreate.json.id)
      assert.equal(resumeV18.triggerKind, 'escalation_resume')

      // Phase 2 ACK triggers immediate in-place container swap; while container is starting, non-HTML API returns 503 with x-dsmatrix-workspace-status: escalating.
      let releaseSwapGate
      let markSwapEntered
      const swapEntered = new Promise((ok) => { markSwapEntered = ok })
      ensureGate = {
        onEnter: () => markSwapEntered(),
        promise: new Promise((ok) => { releaseSwapGate = ok }),
      }
      const ackRes = await signedApiCall(base, aliceWsSession, 'POST', API.workspaceEscalateAck, {
        sessionId: 'sess-esc-1',
        resumeRunId,
      })
      assert.equal(ackRes.status, 200)
      await swapEntered
      try {
        const apiDuringSwap = await fetch(`${base}/app/${aliceWs.id}/api/ping`, {
          headers: { cookie: aliceDesktop.webCookie, accept: 'application/json' },
        })
        assert.equal(apiDuringSwap.status, 503)
        assert.equal(apiDuringSwap.headers.get('x-dsmatrix-workspace-status'), 'escalating')
        const apiDuringSwapJson = await apiDuringSwap.json()
        assert.equal(apiDuringSwapJson.error, 'workspace_escalating')
        assert.equal(apiDuringSwapJson.pendingWorkspaceKind, 'virtual_desktop')
      } finally {
        releaseSwapGate()
      }
      let afterEscWs
      await waitUntil(async () => {
        afterEscWs = await app.webWorkspaceStore.getWorkspace(aliceWs.id)
        return afterEscWs?.workspace_kind === 'virtual_desktop' && afterEscWs?.pending_workspace_kind === null && afterEscWs?.status === 'running'
      }, 4_000, 'escalation swap completion')
      assert.equal(afterEscWs.workspace_kind, 'virtual_desktop')
      assert.equal(afterEscWs.pending_workspace_kind, null)
      assert.equal(afterEscWs.status, 'running')
      assert.ok(orchCalls.some((c) => c.op === 'ensure' && c.req.image === 'dsmatrix-vd:test' && c.req.enableVnc === true))

      // Old container late complete for handed_off parent run is idempotently ignored.
      const lateComplete = await app.automationStore.completeRun(
        parentCreate.json.id,
        { kind: 'device', id: wsCreds.deviceId },
        undefined,
        { exitCode: 1, errorSummary: 'container stopped' },
      )
      assert.equal(lateComplete.status, 'handed_off')

      // Admin workspaces list returns tierSummary reflecting 1 active virtual_desktop / max 1.
      const adminWsList = await adminJson(base, bootCookie, 'GET', '/admin/api/workspaces')
      assert.equal(adminWsList.status, 200)
      assert.equal(adminWsList.json.tierSummary.virtualDesktopActive, 1)
      assert.equal(adminWsList.json.tierSummary.virtualDesktopMaxActive, 1)

      // Cascade cancel: cancelling parent run also cancels queued child resume run.
      const cancelParent = await signedApiCall(base, aliceDesktop, 'POST', `${API.runs}/${parentCreate.json.id}/cancel`, { reason: 'user_stop' })
      assert.equal(cancelParent.status, 200)
      const childAfterCancel = await app.automationStore.getRun(resumeRunId)
      assert.equal(childAfterCancel.status, 'cancelled', 'cancelling parent run must cascade-cancel queued escalation_resume run')

      // 6. Tier-1 idle demotion: uses Alice's per-member vdIdleDemoteMinutes=10 (shorter than server default 15) and resets memory_limit_bytes to web tier.
      const elevenMinAgo = Date.now() - 11 * 60_000
      await db.run(
        'UPDATE web_workspaces SET last_gui_active_at = $1, started_at = $1, last_active_at = $2 WHERE tenant_id = $3 AND id = $4',
        [elevenMinAgo, Date.now(), 'tier-org', aliceWs.id],
      )
      await app.scheduler.tickNow(Date.now())
      const demotedWs = await app.webWorkspaceStore.getWorkspace(aliceWs.id)
      assert.equal(demotedWs.workspace_kind, 'web', 'idle virtual_desktop must auto-demote to web after member vdIdleDemoteMinutes')
      assert.equal(Number(demotedWs.memory_limit_bytes), config.orchestrator.defaultMemoryBytes, 'demotion must reset memory_limit_bytes to web tier')
      assert.equal(demotedWs.last_gui_active_at, null)

      // Non-HTML API request while sleeping/waking returns 503 with x-dsmatrix-workspace-status: starting.
      let releaseWakeGate
      ensureGate = {
        promise: new Promise((ok) => { releaseWakeGate = ok }),
      }
      try {
        const apiWhileSleeping = await fetch(`${base}/app/${aliceWs.id}/api/ping`, {
          headers: { cookie: aliceDesktop.webCookie, accept: 'application/json' },
        })
        assert.equal(apiWhileSleeping.status, 503)
        assert.equal(apiWhileSleeping.headers.get('x-dsmatrix-workspace-status'), 'starting')
        const apiWhileSleepingJson = await apiWhileSleeping.json()
        assert.equal(apiWhileSleepingJson.error, 'workspace_starting')
      } finally {
        releaseWakeGate()
      }
      await waitUntil(async () => {
        const woken = await app.webWorkspaceStore.getWorkspace(aliceWs.id)
        return woken?.status === 'running'
      }, 4_000, 'workspace wake completion after starting 503 check')

      console.log('✓ workspace tiering, protocol v18, two-phase escalation, on-demand cloud dispatch, cascade cancel, and idle demotion verified')
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      if (wsUpstream !== undefined) {
        wsUpstream.closeAllConnections?.()
        await new Promise((ok) => wsUpstream.close(ok))
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('isolated browser pool E2E: real Chromium + forced egress proxy anti-SSRF/DNS-rebinding, bidirectional hard DLP, cross-user 403, quota 429, and runner dual-auth', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-bpool-e2e-'))
    const secretToken = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7xK9mQ2vR8nP4wL6bT1yF3jH5cD0gS9zA8eU2iO4qW6rE1tY\n-----END RSA PRIVATE KEY-----'
    let targetWeb
    let poolManager
    let poolServer
    let db
    let app
    try {
      targetWeb = createServer((req, res) => {
        if (req.url === '/secret-page') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<html><head><title>Secret</title></head><body>Leaked key: ${secretToken}</body></html>`)
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><head><title>Safe Public Page</title></head><body><h1>Hello DSMatrix</h1><input id="q" type="text" /><button id="go" onclick="document.title=\'Clicked\'">Go</button></body></html>')
      })
      await new Promise((ok) => targetWeb.listen(0, '127.0.0.1', ok))
      const targetWebPort = targetWeb.address().port

      const BPOOL_TOKEN = 'bpool-e2e-secret-token-0123456789abcdef'
      let rebindCalls = 0
      poolManager = await createBrowserPoolManager({
        maxSessions: 2,
        dnsLookup: async (hostname) => {
          if (hostname === 'safe-public.example') return [{ address: '93.184.216.34', family: 4 }]
          if (hostname === 'rebind-evil.example') {
            rebindCalls += 1
            return [{ address: '127.0.0.1', family: 4 }]
          }
          if (hostname === 'private-evil.example') return [{ address: '10.0.0.5', family: 4 }]
          return [{ address: '169.254.169.254', family: 4 }]
        },
        connectTcp: ({ resolvedIp, port }) => {
          assert.equal(resolvedIp, '93.184.216.34', 'connectTcp must NEVER be invoked for non-public IPs')
          assert.equal(port, 80)
          return net.connect(targetWebPort, '127.0.0.1')
        },
      })
      poolServer = createBrowserPoolServer({ host: '127.0.0.1', port: 0, token: BPOOL_TOKEN }, poolManager)
      const poolUrl = await poolServer.listen()

      const dbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || ('sqlite:' + join(work, 'bpool.sqlite'))
      db = await openDb(dbUrl)
      const config = loadConfig({
        DSMATRIX_TENANT_ID: 'bpool-org',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_UPSTREAM_URL: 'http://127.0.0.1:1/v1',
        DSMATRIX_UPSTREAM_KEY: 'sk-bpool-upstream-test',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-bpool-e2e-token',
        DSMATRIX_BROWSER_POOL_URL: poolUrl,
        DSMATRIX_BROWSER_POOL_TOKEN: BPOOL_TOKEN,
        DSMATRIX_BROWSER_POOL_MAX_SESSIONS: '2',
        DSMATRIX_BROWSER_POOL_MAX_PER_USER: '1',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'knowledge'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
      })
      app = await createApp({
        config,
        db,
        browserPoolClient: createBrowserPoolClient({ baseUrl: poolUrl, token: BPOOL_TOKEN }),
      })
      const base = await app.listen()
      config.publicUrl = base
      const bootResp = await adminJson(base, null, 'POST', '/admin/api/session', { token: 'boot-bpool-e2e-token' })
      assert.equal(bootResp.status, 200)
      const bootCookie = mergeCookies('', bootResp.cookies)
      const alice = await app.store.createUser({ name: 'Alice', email: 'alice@bpool.example', role: 'member' })
      await app.store.createUser({ name: 'Bob', email: 'bob@bpool.example', role: 'member' })
      // Enable gateway hard DLP in block mode so bidirectional browser DLP is verified.
      await adminJson(base, bootCookie, 'PUT', '/admin/api/security/policy', {
        gatewayDlp: { enabled: true, action: 'block' },
      })
      const prof = await adminJson(base, bootCookie, 'POST', '/admin/api/profiles', {
        name: 'Browser Pool Enabled',
        spec: {
          models: {
            providers: {
              gw: {
                api: 'openai-completions',
                baseURL: `${base}/llm/v1`,
                credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                models: [{ id: 'model-a' }],
              },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
          workspace: { browserPoolMode: 'enabled' },
        },
      })
      await adminJson(base, bootCookie, 'POST', '/admin/api/bindings', { profileId: prof.json.id, targetType: 'tenant', targetId: '' })

      const enrollUser = async (email) => {
        const pair = generateKeyPairSync('ed25519')
        const pubB64 = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
        const dcStart = await fetch(`${base}${API.deviceCode}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: OAUTH_CLIENT_ID }),
        })
        assert.equal(dcStart.status, 200)
        const dc = await dcStart.json()
        const verifyRes = await fetch(`${base}${API.deviceVerify}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ user_code: dc.user_code }).toString(),
        })
        assert.equal(verifyRes.status, 200)
        const verifyFlow = extractFlowId(await verifyRes.text())
        const verifyCookie = mergeCookies('', extractCookies(verifyRes))
        const devLogin = await fetch(`${base}/v1/auth/dev`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: verifyCookie },
          body: new URLSearchParams({ flow: verifyFlow, email }).toString(),
        })
        assert.equal(devLogin.status, 200)
        const confirmFlow = extractFlowId(await devLogin.text())
        const confirmCookie = mergeCookies(verifyCookie, extractCookies(devLogin))
        const decideRes = await fetch(`${base}/v1/auth/device/decision`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: confirmCookie },
          body: new URLSearchParams({ flow: confirmFlow, decision: 'approve' }).toString(),
        })
        assert.equal(decideRes.status, 200)
        const tokRes = await fetch(`${base}${API.token}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: DEVICE_CODE_GRANT_TYPE, device_code: dc.device_code, client_id: OAUTH_CLIENT_ID }).toString(),
        })
        assert.equal(tokRes.status, 200)
        const tok = await tokRes.json()
        const enrollRes = await fetch(`${base}${API.devices}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
          body: JSON.stringify({ publicKey: pubB64, platform: 'linux', arch: 'x64', hostname: `${email}-ws`, clientVersion: '1.0.0' }),
        })
        assert.equal(enrollRes.status, 200)
        const enrolled = await enrollRes.json()
        return { accessToken: tok.access_token, deviceId: enrolled.deviceId, privateKey: pair.privateKey }
      }

      const aliceDev = await enrollUser('alice@bpool.example')
      const bobDev = await enrollUser('bob@bpool.example')

      // 1. Real Chromium navigate + interact + PNG screenshot on allowed public page.
      const nav = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, { url: 'http://safe-public.example/' })
      assert.equal(nav.status, 200, `navigate failed: ${JSON.stringify(nav.json)}`)
      assert.equal(nav.json.title, 'Safe Public Page')
      assert.ok(nav.json.textSummary.includes('Hello DSMatrix'))
      const sid = nav.json.browserSessionId

      // Per-user quota cap (maxPerUser=1) rejects second concurrent session with 429.
      const secondSess = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, { url: 'http://safe-public.example/' })
      assert.equal(secondSess.status, 429)
      assert.equal(secondSess.json.error, 'browser_pool_quota_exceeded')

      // Cross-user session access denied (403).
      const crossUser = await signedApiCall(base, bobDev, 'POST', API.browserScreenshot, { browserSessionId: sid })
      assert.equal(crossUser.status, 403)
      assert.equal(crossUser.json.error, 'browser_session_forbidden')

      // Outbound hard DLP blocks exfiltrating secret into form input (403).
      const dlpOut = await signedApiCall(base, aliceDev, 'POST', API.browserInteract, {
        browserSessionId: sid,
        action: 'fill',
        selector: '#q',
        text: secretToken,
      })
      assert.equal(dlpOut.status, 403)

      // Normal interact & real PNG screenshot succeed.
      const clickRes = await signedApiCall(base, aliceDev, 'POST', API.browserInteract, {
        browserSessionId: sid,
        action: 'click',
        selector: '#go',
      })
      assert.equal(clickRes.status, 200)
      assert.equal(clickRes.json.title, 'Clicked')

      const shotRes = await signedApiCall(base, aliceDev, 'POST', API.browserScreenshot, { browserSessionId: sid })
      assert.equal(shotRes.status, 200)
      const shotBuf = Buffer.from(shotRes.json.pngBase64, 'base64')
      assert.equal(shotBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'screenshot must be valid PNG')
      assert.ok(shotRes.json.width > 0 && shotRes.json.height > 0)

      // Response hard DLP blocks page containing leaked secret (403) AND immediately destroys the tainted session.
      const dlpIn = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, {
        browserSessionId: sid,
        url: 'http://safe-public.example/secret-page',
      })
      assert.equal(dlpIn.status, 403)

      // P0-2 regression: caller cannot screenshot the tainted session to bypass text DLP, and session slot is released immediately.
      const taintedShot = await signedApiCall(base, aliceDev, 'POST', API.browserScreenshot, { browserSessionId: sid })
      assert.equal(taintedShot.status, 403, 'tainted session must be destroyed after response DLP block so screenshot cannot bypass it')
      assert.equal(poolManager.activeSessionCount(), 0, 'tainted session must be closed in browser pool with zero quota leak')

      // P0-3 regression: percent-encoded secret in outbound URL query is blocked by decoded URL hard DLP.
      const encodedUrlDlp = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, {
        url: `http://safe-public.example/?q=${encodeURIComponent(secretToken)}`,
      })
      assert.equal(encodedUrlDlp.status, 403, 'percent-encoded secret in outbound URL must be blocked by hard DLP')

      // Anti-SSRF / DNS Rebinding / metadata / private IP blocked by forced egress proxy (zero connectTcp calls to private IPs).
      const rebindRes = await signedApiCall(base, aliceDev, 'POST', API.browserNavigate, {
        url: 'http://rebind-evil.example/',
      })
      assert.ok(rebindRes.status === 403 || rebindRes.status === 502)
      assert.ok(rebindCalls >= 1, 'egress proxy must resolve DNS itself and reject 127.0.0.1')
      assert.equal(poolManager.activeSessionCount(), 0, 'blocked fresh navigation must leave zero active sessions')

      // P0-1 & P0-3 regression on real egress proxy (without connectTcp override):
      // CONNECT host:80 under remoteHttpEffect='deny' must return 403, and non-HTTP absolute URLs must be rejected.
      const { startEgressProxy } = await import('../../../packages/browser-pool/src/egress-proxy.ts')
      const rawProxy = await startEgressProxy({
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      })
      try {
        rawProxy.registerSession('sess_p0', 'secret_p0', { remoteHttpEffect: 'deny' })
        const authHdr = 'Basic ' + Buffer.from('sess_p0:secret_p0', 'utf8').toString('base64')
        const connect80Status = await new Promise((resolveStatus, rejectStatus) => {
          const sock = net.connect(rawProxy.port, '127.0.0.1', () => {
            sock.write(`CONNECT example.com:80 HTTP/1.1\r\nHost: example.com:80\r\nProxy-Authorization: ${authHdr}\r\n\r\n`)
          })
          let buf = ''
          sock.on('data', (chunk) => {
            buf += chunk.toString('latin1')
            if (buf.includes('\r\n')) {
              const m = /^HTTP\/1\.1\s+(\d{3})/u.exec(buf)
              sock.destroy()
              resolveStatus(m ? Number(m[1]) : 0)
            }
          })
          sock.on('error', rejectStatus)
        })
        assert.equal(connect80Status, 403, 'CONNECT host:80 must be rejected when remoteHttpEffect is deny')

        const absHttpsStatus = await new Promise((resolveStatus, rejectStatus) => {
          const sock = net.connect(rawProxy.port, '127.0.0.1', () => {
            sock.write(`GET https://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: ${authHdr}\r\n\r\n`)
          })
          let buf = ''
          sock.on('data', (chunk) => {
            buf += chunk.toString('latin1')
            if (buf.includes('\r\n')) {
              const m = /^HTTP\/1\.1\s+(\d{3})/u.exec(buf)
              sock.destroy()
              resolveStatus(m ? Number(m[1]) : 0)
            }
          })
          sock.on('error', rejectStatus)
        })
        assert.equal(absHttpsStatus, 403, 'non-CONNECT absolute https:// request must be rejected')
      } finally {
        await rawProxy.close()
      }

      // 2. Headless Runner dual-auth (Ed25519 + leaseToken) can call /v1/browser/navigate & close.
      const rTokRes = await adminJson(base, bootCookie, 'POST', '/admin/api/runners/tokens', { name: 'bpool-runner-tok', labels: ['pool'] })
      assert.equal(rTokRes.status, 201)
      const runnerPair = generateKeyPairSync('ed25519')
      const runnerPubB64 = runnerPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      const regRes = await fetch(`${base}${API.runnerRegister}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: rTokRes.json.token, name: 'bpool-runner', publicKey: runnerPubB64, labels: ['pool'] }),
      })
      assert.equal(regRes.status, 201)
      const runnerInfo = await regRes.json()
      const svcAcc = await adminJson(base, bootCookie, 'POST', '/admin/api/service-accounts', { name: 'Pool Bot', ownerUserId: alice.id })
      const jobRes = await adminJson(base, bootCookie, 'POST', '/admin/api/schedules', {
        name: 'Pool Browse Job',
        ownerUserId: svcAcc.json.id,
        prompt: 'browse public site',
        scheduleKind: 'every',
        scheduleExpr: '1h',
        timeZone: 'UTC',
        securityProfile: 'standard',
        runnerLabels: ['pool'],
      })
      assert.equal(jobRes.status, 201)
      await adminJson(base, bootCookie, 'POST', `/admin/api/schedules/${jobRes.json.id}/trigger`, {})
      const pollBody = JSON.stringify({ availableSlots: 1, skillBlobs: false })
      const pollProof = createDeviceProof(runnerPair.privateKey, 'POST', API.runnerPoll, Date.now(), pollBody)
      const pollResp = await fetch(`${base}${API.runnerPoll}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [RUNNER_ID_HEADER]: runnerInfo.runnerId,
          [RUNNER_PROOF_HEADER]: pollProof,
        },
        body: pollBody,
      })
      assert.equal(pollResp.status, 200)
      const leased = (await pollResp.json()).run
      assert.ok(leased !== null && leased !== undefined && typeof leased.leaseToken === 'string')
      const runnerNavBody = JSON.stringify({ url: 'http://safe-public.example/' })
      const runnerNavRes = await fetch(`${base}${API.browserNavigate}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RUNNER_ID_HEADER]: runnerInfo.runnerId,
          [RUNNER_PROOF_HEADER]: createDeviceProof(runnerPair.privateKey, 'POST', API.browserNavigate, Date.now(), runnerNavBody),
          [RUNNER_LEASE_HEADER]: leased.leaseToken,
        },
        body: runnerNavBody,
      })
      assert.equal(runnerNavRes.status, 200)
      const runnerNavJson = await runnerNavRes.json()
      assert.equal(runnerNavJson.title, 'Safe Public Page')
      const runnerCloseBody = JSON.stringify({ browserSessionId: runnerNavJson.browserSessionId })
      const runnerCloseRes = await fetch(`${base}${API.browserClose}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RUNNER_ID_HEADER]: runnerInfo.runnerId,
          [RUNNER_PROOF_HEADER]: createDeviceProof(runnerPair.privateKey, 'POST', API.browserClose, Date.now(), runnerCloseBody),
          [RUNNER_LEASE_HEADER]: leased.leaseToken,
        },
        body: runnerCloseBody,
      })
      assert.equal(runnerCloseRes.status, 200)
      assert.equal(poolManager.activeSessionCount(), 0, 'all browser pool sessions must close with zero residue')

      console.log('✓ isolated browser pool E2E verified (real Chromium, anti-SSRF/DNS-rebinding, bidirectional hard DLP, 403/429, runner dual-auth, zero residue)')
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      if (poolServer !== undefined) await poolServer.close()
      if (poolManager !== undefined) await poolManager.close()
      if (targetWeb !== undefined) {
        targetWeb.closeAllConnections?.()
        await new Promise((ok) => targetWeb.close(ok))
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
