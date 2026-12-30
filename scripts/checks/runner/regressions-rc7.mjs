import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { createLeaseMonitor, executeDeviceLeasedRun, executeLeasedRun, registerRunnerNode } from '../../../packages/runner/src/index.ts'
import { ROOT_DIR, reqJson } from './harness.mjs'

export function registerRegressionsRc7Tests() {
  test('2.3.0-rc.7 regression: shared runner remoteApproval, lease expiry before spawn during slow skill prefetch, and completion 503 retry (Issues 9, 10, 25, 26)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-runner-rc7-'))
    const { generateOrganizationKey, signDocument } = await import('@dsmatrix/protocol')
    const orgKey = generateOrganizationKey()
    const runnerKp = generateKeyPairSync('ed25519')
    const runnerPrivPem = runnerKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    let db
    let app
    let retryStub
    try {
      // --- Issue 9: shared runner receives remoteApproval.enabled=true and completes approval round-trip via control bridge ---
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'approval.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: 's'.repeat(40),
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.rc7.local',
        DSMATRIX_TENANT_ID: `t_rnr_rc7_${randomBytes(3).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-runner-rc7-0123456789abcdef',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const serverUrl = await app.listen()
      config.publicUrl = serverUrl

      const boot = await reqJson(serverUrl, 'POST', '/admin/api/session', { token: 'boot-runner-rc7-0123456789abcdef' })
      assert.equal(boot.status, 200)
      const adminHdr = { cookie: boot.setCookie.map((c) => c.split(';')[0]).join('; ') }
      const owner = (await reqJson(serverUrl, 'POST', '/admin/api/users', { name: '审批人', email: 'approver@rc7.test' }, adminHdr)).json
      const svc = (await reqJson(serverUrl, 'POST', '/admin/api/service-accounts', { name: 'SvcAppr', ownerUserId: owner.id }, adminHdr)).json
      const prof = (await reqJson(serverUrl, 'POST', '/admin/api/profiles', {
        name: 'Strict CUA Profile',
        spec: {
          models: {
            providers: {
              gw: { api: 'openai-completions', baseURL: 'https://model.example/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'model-a' }] },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
          cua: { mode: 'approval-required' },
        },
      }, adminHdr)).json
      await reqJson(serverUrl, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant' }, adminHdr)

      const tok = (await reqJson(serverUrl, 'POST', '/admin/api/runners/tokens', { name: 'rc7-tok', labels: ['rc7'] }, adminHdr)).json
      const regState = await registerRunnerNode({
        serverUrl,
        token: tok.token,
        name: 'rc7-runner',
        labels: ['rc7'],
        maxConcurrency: 1,
        stateFile: join(work, 'runner-state.enc.json'),
        masterKey: randomBytes(32),
      })
      const job = (await reqJson(serverUrl, 'POST', '/admin/api/schedules', {
        name: 'Remote Approval Job',
        ownerUserId: svc.id,
        prompt: 'need remote approval',
        permissionMode: 'workspace-write',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
        runnerLabels: ['rc7'],
      }, adminHdr)).json
      const trig = (await reqJson(serverUrl, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      assert.ok(trig.id)

      const { pollOnceForRun } = await import('../../../packages/runner/src/daemon.ts')
      const polled = await pollOnceForRun({ state: regState, availableSlots: 1 })
      assert.ok(polled.run !== null)
      assert.equal(polled.run.signedDesiredState.payload.remoteApproval?.enabled, true, 'Issue 9: shared runner must receive remoteApproval.enabled=true on protocol 18')
      assert.equal(polled.run.signedDesiredState.payload.cua?.mode, undefined, 'Issue 9: desktop cua.mode remains stripped on shared runner')

      const approvalChild = join(work, 'approval-child.mjs')
      writeFileSync(approvalChild, `
import { readFileSync } from 'node:fs'
import http from 'node:http'
const overlay = readFileSync(process.argv[2], 'utf8')
if (!overlay.includes('remoteApproval')) {
  console.error('missing remoteApproval in locked overlay')
  process.exit(2)
}
const sock = process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
const tok = process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
const callBridge = (method, path, body) => new Promise((resolveReq, rejectReq) => {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const opts = sock.startsWith('http://')
    ? (() => { const u = new URL(path, sock); return { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: { authorization: 'Bearer ' + tok, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } } })()
    : { socketPath: sock, path, method, headers: { authorization: 'Bearer ' + tok, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } }
  const req = http.request(opts, (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolveReq({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }))
  })
  req.on('error', rejectReq)
  if (payload) req.write(payload)
  req.end()
})
const created = await callBridge('POST', '/approvals', { kind: 'tool_approval', toolName: 'bash', reason: 'Issue 9 test approval', payload: { cmd: 'echo ok' } })
if (created.status !== 201 && created.status !== 200) {
  console.error('create approval failed', created.status, created.json)
  process.exit(3)
}
const decided = await callBridge('GET', '/approvals/' + encodeURIComponent(created.json.id) + '?waitMs=5000')
if (decided.json?.status !== 'approved') {
  console.error('approval not approved', decided.json)
  process.exit(4)
}
console.log(JSON.stringify({ type: 'result', text: 'approved_and_completed' }))
process.exit(0)
`, 'utf8')

      // Background approver approves the pending approval created by the child.
      let approveStop = false
      const approveTask = (async () => {
        const deadline = Date.now() + 8_000
        while (!approveStop && Date.now() < deadline) {
          const pending = await app.approvalStore.listApprovals({ status: 'pending', runId: polled.run.runId })
          if (pending.length > 0) {
            await app.approvalStore.decideApproval(
              pending[0].id,
              { userId: owner.id, isAdmin: false, isAuditor: false, ownedServiceAccountIds: [svc.id] },
              { action: 'approve', note: 'lgtm' },
            )
            return
          }
          await new Promise((r) => setTimeout(r, 40))
        }
        if (!approveStop) throw new Error('timed out waiting for runner approval request')
      })()

      let apprExecRes
      try {
        apprExecRes = await executeLeasedRun({
          serverUrl,
          runnerId: regState.runnerId,
          privateKeyPem: regState.privateKeyPem,
          trustedKeys: regState.keys,
          run: polled.run,
          runRoot: join(work, 'runs-appr'),
          cacheDir: join(work, 'cache-appr'),
          builtinPlugins: {
            enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
          },
          spawnSpec: {
            command: process.execPath,
            args: (p) => [approvalChild, p.lockedOverlayPath],
          },
        })
      } finally {
        approveStop = true
      }
      await approveTask
      assert.equal(apprExecRes.exitCode, 0, `Issue 9: approval child failed: ${apprExecRes.errorSummary ?? ''}`)
      assert.equal(apprExecRes.completionStatus, 'delivered')

      // --- Issues 10, 25, 26: Slow skill prefetch lease loss + 503 completion retry ---
      let stubMode = 'slow_skill'
      let completeAttempts = 0
      const completedPayloads = []
      retryStub = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (req.url?.includes('/skills/bundles/') || req.url?.includes('/skills/blobs/')) {
            setTimeout(() => {
              if (!res.destroyed) {
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ files: { 'SKILL.md': '# slow' } }))
              }
            }, 800)
            return
          }
          if (req.url?.endsWith('/heartbeat')) {
            if (stubMode === 'slow_skill') {
              res.writeHead(409, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: 'lease_expired_or_mismatch' }))
              return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, leaseExpiresAt: Date.now() + 60_000, leaseTtlMs: 60_000, cancelled: false }))
            return
          }
          if (req.url?.endsWith('/complete')) {
            completeAttempts += 1
            completedPayloads.push(JSON.parse(raw || '{}'))
            if (completeAttempts === 1) {
              res.writeHead(503, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: 'temporary_unavailable' }))
              return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, status: 'succeeded' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        })
      })
      await new Promise((ok) => retryStub.listen(0, '127.0.0.1', ok))
      const stubBase = `http://127.0.0.1:${String(retryStub.address().port)}`

      const slowDigest = 'a'.repeat(64)
      const signedWithSkill = signDocument({
        schema: DESIRED_STATE_SCHEMA,
        version: DESIRED_STATE_VERSION,
        revision: 1,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        organization: { id: 'org-rc7', name: 'RC7 Org' },
        skills: [{ name: 'slow-skill', bundle: { sha256: slowDigest, fileCount: 1, totalBytes: 6 } }],
      }, orgKey.privateKeyPem, orgKey.record.keyId)

      let runnerChildSpawned = false
      const runnerLeaseLossRes = await executeLeasedRun({
        serverUrl: stubBase,
        runnerId: 'rnr-slow-skill',
        privateKeyPem: runnerPrivPem,
        trustedKeys: [orgKey.record],
        run: {
          runId: 'run-slow-skill',
          jobId: null,
          leaseToken: 'lease-slow-skill',
          leaseExpiresAt: Date.now() + 250,
          leaseTtlMs: 250,
          prompt: 'must not spawn',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedWithSkill,
        },
        runRoot: join(work, 'runs-slow'),
        cacheDir: join(work, 'cache-slow'),
        heartbeatIntervalMs: 80,
        spawnSpec: {
          command: process.execPath,
          args: () => { runnerChildSpawned = true; return ['-e', 'process.exit(0)'] },
        },
      })
      assert.equal(runnerChildSpawned, false, 'Issue 10: runner must never spawn child when lease expires during skill prefetch')
      assert.equal(runnerLeaseLossRes.finalReason, 'lease_lost')
      assert.equal(runnerLeaseLossRes.completionStatus, 'lease_lost')

      // Issue 10 (DeviceExecutor path): slow skill prefetch aborts before spawn
      let deviceChildSpawned = false
      const devLeaseLossRes = await executeDeviceLeasedRun({
        run: {
          runId: 'run-dev-slow-skill',
          jobId: null,
          leaseToken: 'lease-dev-slow',
          leaseExpiresAt: Date.now() + 250,
          leaseTtlMs: 250,
          prompt: 'must not spawn on device',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedWithSkill,
        },
        deviceId: 'dev-rc7',
        serverUrl: stubBase,
        trustedKeys: [orgKey.record],
        deviceDshHome: join(work, 'dev-home'),
        runRoot: join(work, 'dev-runs-slow'),
        workDir: join(work, 'dev-work-slow'),
        skillCacheDir: join(work, 'dev-cache-slow'),
        heartbeatIntervalMs: 80,
        builtinPlugins: {
          workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
          enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
        },
        callbacks: {
          heartbeat: async () => { throw Object.assign(new Error('lease_expired_or_mismatch'), { status: 409 }) },
          postEvents: async () => ({ accepted: 0, duplicates: 0 }),
          complete: async () => undefined,
          uploadArtifact: async () => ({ sha256: '', sizeBytes: 0 }),
          fetchSkillBundle: async (_digest, signal) => await new Promise((resolveFetch, rejectFetch) => {
            const timer = setTimeout(() => resolveFetch({ 'SKILL.md': '# slow' }), 800)
            signal?.addEventListener('abort', () => { clearTimeout(timer); rejectFetch(new Error('aborted')) }, { once: true })
          }),
        },
        spawnSpec: {
          command: process.execPath,
          args: () => { deviceChildSpawned = true; return ['-e', 'process.exit(0)'] },
        },
      })
      assert.equal(deviceChildSpawned, false, 'Issue 10: DeviceExecutor must never spawn child when lease expires during skill prefetch')
      assert.equal(devLeaseLossRes.finalReason, 'lease_lost')

      // Issue 25: Runner /complete retries HTTP 503 and preserves exitCode=0 without throwing
      stubMode = 'retry_complete'
      completeAttempts = 0
      completedPayloads.length = 0
      const signedSimple = signDocument({
        schema: DESIRED_STATE_SCHEMA,
        version: DESIRED_STATE_VERSION,
        revision: 1,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        organization: { id: 'org-rc7', name: 'RC7 Org' },
      }, orgKey.privateKeyPem, orgKey.record.keyId)
      const retryRunnerRes = await executeLeasedRun({
        serverUrl: stubBase,
        runnerId: 'rnr-retry-503',
        privateKeyPem: runnerPrivPem,
        trustedKeys: [orgKey.record],
        run: {
          runId: 'run-retry-503',
          jobId: null,
          leaseToken: 'lease-retry-503',
          leaseExpiresAt: Date.now() + 60_000,
          leaseTtlMs: 60_000,
          prompt: 'succeed then 503 complete',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedSimple,
        },
        runRoot: join(work, 'runs-retry'),
        cacheDir: join(work, 'cache-retry'),
        spawnSpec: {
          command: process.execPath,
          args: () => ['-e', 'console.log(JSON.stringify({type:"result",text:"ok"})); process.exit(0)'],
        },
      })
      assert.equal(retryRunnerRes.exitCode, 0, 'Issue 25: exitCode must remain 0 after 503 retry')
      assert.equal(retryRunnerRes.completionStatus, 'delivered')
      assert.equal(completeAttempts, 2, 'Issue 25: runner must retry transient HTTP 503 on /complete')
      assert.equal(completedPayloads[1].exitCode, 0)

      // Issue 26: DeviceExecutor /complete retries transient 503 error and preserves exitCode=0
      let devCompleteAttempts = 0
      const devRetryRes = await executeDeviceLeasedRun({
        run: {
          runId: 'run-dev-retry-503',
          jobId: null,
          leaseToken: 'lease-dev-retry',
          leaseExpiresAt: Date.now() + 60_000,
          leaseTtlMs: 60_000,
          prompt: 'device succeed then 503 complete',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedSimple,
        },
        deviceId: 'dev-rc7',
        serverUrl: stubBase,
        trustedKeys: [orgKey.record],
        deviceDshHome: join(work, 'dev-home-retry'),
        runRoot: join(work, 'dev-runs-retry'),
        workDir: join(work, 'dev-work-retry'),
        skillCacheDir: join(work, 'dev-cache-retry'),
        builtinPlugins: {
          workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
          enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
        },
        callbacks: {
          heartbeat: async () => ({ ok: true, leaseExpiresAt: Date.now() + 60_000, leaseTtlMs: 60_000, cancelled: false }),
          postEvents: async () => ({ accepted: 0, duplicates: 0 }),
          complete: async () => {
            devCompleteAttempts += 1
            if (devCompleteAttempts === 1) throw Object.assign(new Error('HTTP 503 service_unavailable'), { status: 503 })
          },
          uploadArtifact: async () => ({ sha256: '', sizeBytes: 0 }),
          fetchSkillBundle: async () => ({}),
        },
        spawnSpec: {
          command: process.execPath,
          args: () => ['-e', 'console.log(JSON.stringify({type:"result",text:"dev_ok"})); process.exit(0)'],
        },
      })
      assert.equal(devRetryRes.exitCode, 0, 'Issue 26: DeviceExecutor exitCode must remain 0 after 503 retry')
      assert.equal(devRetryRes.completionStatus, 'delivered')
      assert.equal(devCompleteAttempts, 2, 'Issue 26: DeviceExecutor must retry transient HTTP 503 on /complete')

      // --- Blind-review regressions (Issues 2, 8, 9, 11) ---
      // Issue 11: createLeaseMonitor anchors next deadline to pre-request monotonic time, not response arrival time.
      const rttMonitor = createLeaseMonitor({
        initialLeaseExpiresAt: Date.now() + 1000,
        initialLeaseTtlMs: 1000,
        heartbeatIntervalMs: 800,
        sendHeartbeat: async () => {
          await new Promise((r) => setTimeout(r, 400))
          return { leaseExpiresAt: Date.now() + 1000, leaseTtlMs: 1000, cancel: false }
        },
        onCancel: () => {},
        onLeaseLost: () => {},
      })
      try {
        const hbOk = await rttMonitor.verifyNow()
        assert.equal(hbOk, true)
        const remAfterSlowHb = rttMonitor.remainingMs()
        assert.ok(remAfterSlowHb <= 650, `Issue 11: deadline must be anchored before 400ms RTT (got remainingMs=${remAfterSlowHb})`)
      } finally {
        rttMonitor.stop()
      }

      // Issue 2 (Runner & DeviceExecutor): background 409 heartbeat during /complete 503 retry must NOT abort /complete.
      let devHbCallsAfterExit = 0
      let devCompleteRaceAttempts = 0
      const devCompleteRaceRes = await executeDeviceLeasedRun({
        run: {
          runId: 'run-dev-409-complete-race',
          jobId: null,
          leaseToken: 'lease-dev-409-race',
          leaseExpiresAt: Date.now() + 60_000,
          leaseTtlMs: 60_000,
          prompt: 'complete race',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedSimple,
        },
        deviceId: 'dev-rc7',
        serverUrl: stubBase,
        trustedKeys: [orgKey.record],
        deviceDshHome: join(work, 'dev-home-409race'),
        runRoot: join(work, 'dev-runs-409race'),
        workDir: join(work, 'dev-work-409race'),
        skillCacheDir: join(work, 'dev-cache-409race'),
        heartbeatIntervalMs: 250,
        builtinPlugins: {
          workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
          enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
        },
        callbacks: {
          heartbeat: async () => {
            if (devCompleteRaceAttempts >= 1) {
              devHbCallsAfterExit += 1
              throw Object.assign(new Error('lease_expired_or_mismatch'), { status: 409 })
            }
            return { ok: true, leaseExpiresAt: Date.now() + 60_000, leaseTtlMs: 60_000, cancel: false }
          },
          postEvents: async () => ({ accepted: 0, duplicates: 0 }),
          complete: async () => {
            devCompleteRaceAttempts += 1
            if (devCompleteRaceAttempts === 1) {
              await new Promise((r) => setTimeout(r, 300))
              throw Object.assign(new Error('HTTP 503'), { status: 503 })
            }
          },
          uploadArtifact: async () => ({ sha256: '', sizeBytes: 0 }),
          fetchSkillBundle: async () => ({}),
        },
        spawnSpec: {
          command: process.execPath,
          args: () => ['-e', 'console.log(JSON.stringify({type:"result",text:"race_ok"})); process.exit(0)'],
        },
      })
      assert.equal(devCompleteRaceRes.exitCode, 0, 'Issue 2: DeviceExecutor must preserve exitCode=0 across /complete retry')
      assert.equal(devCompleteRaceRes.completionStatus, 'delivered', 'Issue 2: monitor stopped before /complete so 409 heartbeat cannot abort retry')
      assert.equal(devCompleteRaceAttempts, 2)
      assert.equal(devHbCallsAfterExit, 0, 'Issue 2: heartbeat monitor must already be stopped before /complete starts')

      // Issue 8: Host-session DeviceExecutor tolerates transient 503 during pre-dispatch verifyNow when lease still has remainingMs > 0.
      let hostSessionInvoked = false
      let hostSessionHbCount = 0
      let hostSessionCompleted = null
      const hostSessionRes = await executeDeviceLeasedRun({
        run: {
          runId: 'run-host-session-503-verify',
          jobId: null,
          dshSessionId: 'sess-hs-503',
          leaseToken: 'lease-host-503',
          leaseExpiresAt: Date.now() + 60_000,
          leaseTtlMs: 60_000,
          prompt: 'host session verifyNow 503',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedSimple,
        },
        deviceId: 'dev-rc7',
        serverUrl: stubBase,
        trustedKeys: [orgKey.record],
        deviceDshHome: join(work, 'dev-home-hs503'),
        runRoot: join(work, 'dev-runs-hs503'),
        workDir: join(work, 'dev-work-hs503'),
        skillCacheDir: join(work, 'dev-cache-hs503'),
        heartbeatIntervalMs: 250,
        leasedAtMono: performance.now() - 1_000,
        builtinPlugins: {
          workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
          enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
        },
        callbacks: {
          hasHostSessionRunner: () => true,
          dispatchHostRun: async () => {
            hostSessionInvoked = true
            return {
              dshSessionId: 'sess-hs-503',
              assistantReplyText: 'host_session_ok',
              exitCode: 0,
              timedOut: false,
              cancelled: false,
            }
          },
          heartbeat: async () => {
            hostSessionHbCount += 1
            throw Object.assign(new Error('HTTP 503 transient'), { status: 503 })
          },
          postEvents: async () => ({ accepted: 0, duplicates: 0 }),
          complete: async (_runId, _leaseToken, body) => { hostSessionCompleted = body },
          uploadArtifact: async () => ({ sha256: '', sizeBytes: 0 }),
          fetchSkillBundle: async () => ({}),
        },
      })
      assert.equal(hostSessionInvoked, true, 'Issue 8: transient 503 on verifyNow must not abort host-session dispatch while lease remains valid')
      assert.ok(hostSessionHbCount >= 1, 'Issue 8: pre-dispatch verifyNow must have attempted heartbeat')
      assert.equal(hostSessionRes.mode, 'host_session')
      assert.equal(hostSessionRes.exitCode, 0)
      assert.equal(hostSessionRes.completionStatus, 'delivered')
      assert.equal(hostSessionCompleted?.exitCode, 0)

      // Issue 9: Local abort before spawn reports cancelled=true to /complete and retries transient 503 even when options.signal is aborted.
      const preAbortedRunner = new AbortController()
      preAbortedRunner.abort()
      completeAttempts = 0
      completedPayloads.length = 0
      const runnerFailEarlyCancel = await executeLeasedRun({
        serverUrl: stubBase,
        runnerId: 'rnr-cancel-early',
        privateKeyPem: runnerPrivPem,
        trustedKeys: [orgKey.record],
        signal: preAbortedRunner.signal,
        run: {
          runId: 'run-cancel-early',
          jobId: null,
          leaseToken: 'lease-cancel-early',
          leaseExpiresAt: Date.now() + 60_000,
          leaseTtlMs: 60_000,
          prompt: 'aborted before spawn',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedSimple,
        },
        runRoot: join(work, 'runs-cancel-early'),
        cacheDir: join(work, 'cache-cancel-early'),
        spawnSpec: {
          command: process.execPath,
          args: () => ['-e', 'process.exit(0)'],
        },
      })
      assert.equal(runnerFailEarlyCancel.cancelled, true, 'Issue 9: runner failEarly must set cancelled=true on local abort')
      assert.equal(runnerFailEarlyCancel.finalReason, 'cancelled')
      assert.equal(runnerFailEarlyCancel.completionStatus, 'delivered', 'Issue 9: failEarly must retry /complete even when signal is aborted')
      assert.equal(completeAttempts, 2)
      assert.equal(completedPayloads[1].cancelled, true, 'Issue 9: runner failEarly must report cancelled=true to /complete')

      const preAbortedDev = new AbortController()
      preAbortedDev.abort()
      let devCancelAttempts = 0
      const devCancelPayloads = []
      const devFailEarlyCancel = await executeDeviceLeasedRun({
        run: {
          runId: 'run-dev-cancel-early',
          jobId: null,
          leaseToken: 'lease-dev-cancel-early',
          leaseExpiresAt: Date.now() + 60_000,
          leaseTtlMs: 60_000,
          prompt: 'device aborted before spawn',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState: signedSimple,
        },
        deviceId: 'dev-rc7',
        serverUrl: stubBase,
        trustedKeys: [orgKey.record],
        deviceDshHome: join(work, 'dev-home-cancel-early'),
        runRoot: join(work, 'dev-runs-cancel-early'),
        workDir: join(work, 'dev-work-cancel-early'),
        skillCacheDir: join(work, 'dev-cache-cancel-early'),
        signal: preAbortedDev.signal,
        builtinPlugins: {
          workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
          enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
        },
        callbacks: {
          heartbeat: async () => ({ ok: true, leaseExpiresAt: Date.now() + 60_000, leaseTtlMs: 60_000, cancel: false }),
          postEvents: async () => ({ accepted: 0, duplicates: 0 }),
          complete: async (_runId, _leaseToken, body) => {
            devCancelAttempts += 1
            devCancelPayloads.push(body)
            if (devCancelAttempts === 1) throw Object.assign(new Error('HTTP 503'), { status: 503 })
          },
          uploadArtifact: async () => ({ sha256: '', sizeBytes: 0 }),
          fetchSkillBundle: async () => ({}),
        },
        spawnSpec: {
          command: process.execPath,
          args: () => ['-e', 'process.exit(0)'],
        },
      })
      assert.equal(devFailEarlyCancel.cancelled, true, 'Issue 9: DeviceExecutor failEarly must set cancelled=true on local abort')
      assert.equal(devFailEarlyCancel.finalReason, 'cancelled')
      assert.equal(devFailEarlyCancel.completionStatus, 'delivered', 'Issue 9: DeviceExecutor failEarly must retry /complete on 503')
      assert.equal(devCancelAttempts, 2)
      assert.equal(devCancelPayloads[1].cancelled, true, 'Issue 9: DeviceExecutor failEarly must send cancelled=true')

      console.log('✓ 2.3.0-rc.7 runner & device-executor regressions verified (Issues 9, 10, 25, 26 + blind-review 2, 8, 9, 11)')
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      retryStub?.closeAllConnections?.()
      if (retryStub) await new Promise((ok) => retryStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
