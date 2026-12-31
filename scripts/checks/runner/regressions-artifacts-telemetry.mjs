import assert from 'node:assert/strict'
import { registerReviewRc14RunnerTests } from './review-rc14-regressions.mjs'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION } from '@dsmatrix/protocol'
import { executeLeasedRun } from '../../../packages/runner/src/index.ts'
import { waitUntil } from './harness.mjs'

export function registerRegressionsArtifactsTelemetryTests() {
  test('host-session-runner artifact fence, digest re-upload, bridge drain & browser screenshot capture (P0 #1, P1 #10-14)', async () => {
    const { startUserControlBridge } = await import('../../../packages/runner/src/user-control-bridge.ts')
    const { attachHostSessionRunnerModule } = await import('../../../packages/enterprise-host-plugin/src/host-session-runner.ts')
    const { attachBrowserPoolToolsModule } = await import('../../../packages/enterprise-host-plugin/src/browser-pool-tools.ts')
    const { isSensitiveArtifactName, uploadBufferToBridgeArtifact } = await import('../../../packages/enterprise-host-plugin/src/artifact-upload.ts')
    const { generateOrganizationKey, signDocument } = await import('@dsmatrix/protocol')

    // Sensitive path/basename fence (P2 #6).
    for (const bad of [
      '/home/u/.aws/credentials',
      'C:\\Users\\u\\.kube\\config',
      '/repo/.git/config',
      '/home/u/.ssh/config',
      '/data/user-state.enc.json',
      '/home/u/id_ecdsa',
      '/data/.dsmatrix-managed-prod.json',
    ]) {
      assert.equal(isSensitiveArtifactName(bad), true, `must block sensitive artifact path: ${bad}`)
    }

    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-host-art-'))
    const leakedCwdFile = join(process.cwd(), `.dsm-cwd-fence-test-${randomBytes(4).toString('hex')}.txt`)
    let bridge
    let hostRunner
    let browserTools
    try {
      const sessionCwd = join(work, 'session-project')
      mkdirSync(sessionCwd, { recursive: true })
      const reportPath = join(sessionCwd, 'report.md')
      writeFileSync(reportPath, 'report v1', 'utf8')
      writeFileSync(leakedCwdFile, 'outside session cwd secret', 'utf8')

      const uploaded = []
      let uploadAttempts = 0
      let failNextUpload = false
      let slowUploadDelayMs = 0
      let onPromptStarted = null
      bridge = await startUserControlBridge({
        socketDir: join(work, 'bridge'),
        backend: {
          getStatus: async () => ({ ok: true }),
          getSkills: async () => ({ skills: [] }),
          setSkillSubscription: async () => ({ ok: true }),
          browserProxy: async () => ({
            status: 200,
            data: {
              browserSessionId: 'bs_1',
              finalUrl: 'https://dsmatrix.app',
              width: 100,
              height: 80,
              bytes: 16,
              pngBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).toString('base64'),
            },
          }),
        },
      })

      const listeners = new Map()
      const registeredTools = new Map()
      const activeRunsBySession = new Map()
      const sessionObj = { id: 'sess_art_1', seq: 1, header: { id: 'sess_art_1', version: 1, cwd: sessionCwd } }
      let agentIdle = false
      let resolveIdle = () => {}
      const markIdle = () => {
        agentIdle = true
        resolveIdle()
      }
      const fakeCtx = {
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, new Set())
          listeners.get(ev).add(fn)
          return () => listeners.get(ev)?.delete(fn)
        },
        get(name) {
          if (name === 'sessionController') {
            return {
              async resolveAgent(sid) {
                assert.equal(sid, 'sess_art_1')
                agentIdle = false
                return {
                  agent: {
                    status: 'idle',
                    session: sessionObj,
                    whenIdle: () => (agentIdle ? Promise.resolve() : new Promise((r) => { resolveIdle = r })),
                  },
                }
              },
              async prompt(req) {
                agentIdle = false
                if (req.content?.[0]?.text === 'no art') {
                  onPromptStarted?.()
                  return
                }
                const emitEvent = (type, data) => {
                  sessionObj.seq += 1
                  for (const fn of listeners.get('session/event') ?? []) {
                    fn(sessionObj, { type, seq: sessionObj.seq, time: Date.now(), data })
                  }
                }
                // 1. Attempt to present a file inside process.cwd() (outside session.header.cwd) -> MUST BE BLOCKED (P0 #1).
                emitEvent('deliverables/presented', { files: [{ path: leakedCwdFile }] })
                // 2. Present report.md v1 while server fails once -> must NOT be cached as uploaded (P1 #11).
                failNextUpload = true
                emitEvent('deliverables/presented', { files: [{ path: reportPath }] })
                await waitUntil(() => uploadAttempts >= 1, 'failed first upload attempt')
                // 3. Re-present report.md v1 (succeeds), then overwrite with v2 and present again -> BOTH uploaded (P1 #12).
                emitEvent('deliverables/presented', { files: [{ path: reportPath }] })
                await waitUntil(() => uploaded.filter((u) => u.relPath === 'report.md').length === 1, 'report v1 uploaded')
                writeFileSync(reportPath, 'report v2 updated', 'utf8')
                emitEvent('deliverables/presented', { files: [{ path: reportPath }] })
                await waitUntil(() => uploaded.filter((u) => u.relPath === 'report.md').length === 2, 'report v2 uploaded')
                // 4. Subagent calls dsmatrix_browser_screenshot -> auto-uploads via upstream session.header.parentSession (P1 #14).
                const shotTool = registeredTools.get('dsmatrix_browser_screenshot')
                assert.ok(shotTool, 'dsmatrix_browser_screenshot tool must be registered')
                slowUploadDelayMs = 120
                const subagent = {
                  session: { id: 'sess_sub_1', header: { id: 'sess_sub_1', parentSession: 'sess_art_1' } },
                }
                await shotTool.execute({ browserSessionId: 'bs_1' }, { agent: subagent })
                emitEvent('turn/end', { reason: { kind: 'completed' } })
                markIdle()
              },
              cancel() {},
            }
          }
          if (name === 'tools') {
            return {
              register(def) {
                registeredTools.set(def.name, def)
                return () => registeredTools.delete(def.name)
              },
              get(n) { return registeredTools.get(n) },
            }
          }
          return undefined
        },
      }

      hostRunner = attachHostSessionRunnerModule(
        fakeCtx,
        { enabled: true, bridgeSocket: bridge.socketEndpoint, bridgeToken: bridge.token },
        activeRunsBySession,
      )
      browserTools = attachBrowserPoolToolsModule(
        fakeCtx,
        { enabled: true, bridgeSocket: bridge.socketEndpoint, bridgeToken: bridge.token },
        activeRunsBySession,
      )
      await bridge.waitForHostSessionRunner(5_000)

      // First verify P1 #11: without onArtifact hook, bridge returns 501 (unreachable before fix).
      const promptStarted = new Promise((r) => { onPromptStarted = r })
      const runNoArt = bridge.dispatchHostRun(
        { runId: 'run_no_art', dshSessionId: 'sess_art_1', prompt: 'no art' },
        {},
      )
      await promptStarted
      const res501 = await uploadBufferToBridgeArtifact(
        { endpoint: bridge.socketEndpoint, token: bridge.token },
        '/host-runs/run_no_art/artifacts',
        'x.txt',
        Buffer.from('hi'),
        'text/plain',
      )
      assert.equal(res501.status, 501, 'P1 #11: bridge must return 501 when onArtifact hook is absent')
      markIdle()
      await runNoArt

      // Now run full artifact capture with onArtifact hook & slow drain verification (P0 #1, P1 #11-14).
      const result = await bridge.dispatchHostRun(
        { runId: 'run_art_1', dshSessionId: 'sess_art_1', prompt: 'produce report and screenshot' },
        {
          onArtifact: async (relPath, data, contentType) => {
            uploadAttempts += 1
            if (failNextUpload) {
              failNextUpload = false
              throw Object.assign(new Error('simulated_server_500'), { status: 500 })
            }
            if (slowUploadDelayMs > 0) {
              const d = slowUploadDelayMs
              slowUploadDelayMs = 0
              await new Promise((r) => setTimeout(r, d))
            }
            uploaded.push({ relPath, content: data.toString('utf8'), bytes: data.byteLength, contentType })
          },
        },
      )
      assert.equal(result.exitCode, 0, `host run failed: ${result.finalReason ?? ''} ${result.errorSummary ?? ''}`)
      assert.equal(
        uploaded.some((u) => u.content.includes('outside session cwd secret')),
        false,
        'P0 #1: host-session-runner must never upload files from process.cwd() outside session.header.cwd',
      )
      const reportUploads = uploaded.filter((u) => u.relPath === 'report.md')
      assert.equal(reportUploads.length, 2, 'P1 #11 & #12: failed upload must retry and overwritten file must re-upload with new digest')
      assert.equal(reportUploads[0].content, 'report v1')
      assert.equal(reportUploads[1].content, 'report v2 updated')
      const shotUploads = uploaded.filter((u) => u.relPath.startsWith('screenshots/browser-') && u.contentType === 'image/png')
      assert.equal(shotUploads.length, 1, 'P1 #13 & #14: subagent screenshot must auto-upload and drain before /complete resolves')

      // Verify standalone headless runner (executor.ts) injects DSMATRIX_RUN_ID into childEnv (P1 #14).
      const orgKey = generateOrganizationKey()
      const runnerKp = generateKeyPairSync('ed25519')
      const envStub = createServer((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, leaseExpiresAt: Date.now() + 60_000, leaseTtlMs: 60_000 }))
      })
      await new Promise((ok) => envStub.listen(0, '127.0.0.1', ok))
      try {
        const signed = signDocument({
          schema: DESIRED_STATE_SCHEMA,
          version: DESIRED_STATE_VERSION,
          revision: 1,
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          organization: { id: 'org-env', name: 'Env Org' },
        }, orgKey.privateKeyPem, orgKey.record.keyId)
        const envCheckChild = join(work, 'check-run-id-env.mjs')
        writeFileSync(envCheckChild, 'if (process.env.DSMATRIX_RUN_ID !== "run_headless_env_1") process.exit(7); process.exit(0);', 'utf8')
        const envRes = await executeLeasedRun({
          serverUrl: `http://127.0.0.1:${String(envStub.address().port)}`,
          runnerId: 'rnr-env',
          privateKeyPem: runnerKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          trustedKeys: [orgKey.record],
          run: {
            runId: 'run_headless_env_1',
            jobId: null,
            leaseToken: 'lt_env',
            leaseExpiresAt: Date.now() + 60_000,
            leaseTtlMs: 60_000,
            prompt: 'check env',
            permissionMode: 'read-only',
            securityProfile: 'strict',
            timeoutSeconds: 30,
            gatewayKey: 'sk-dsmatrix-dummy',
            kbRunToken: null,
            signedDesiredState: signed,
          },
          runRoot: join(work, 'runs-env'),
          cacheDir: join(work, 'cache-env'),
          spawnSpec: { command: process.execPath, args: () => [envCheckChild] },
        })
        assert.equal(envRes.exitCode, 0, 'P1 #14: standalone headless executor must inject DSMATRIX_RUN_ID into childEnv')
      } finally {
        envStub.closeAllConnections?.()
        await new Promise((ok) => envStub.close(ok))
      }

      console.log('✓ host-session-runner artifact fence, digest re-upload, bridge drain & screenshot capture verified')
    } finally {
      await browserTools?.cleanup().catch(() => undefined)
      await hostRunner?.cleanup().catch(() => undefined)
      await bridge?.close().catch(() => undefined)
      rmSync(leakedCwdFile, { force: true, maxRetries: 5, retryDelay: 100 })
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Review Issues 19 & 26: telemetry oversized event isolation + dropped summary and fail-closed lease window guard', async () => {
    const { attachTelemetryModule } = await import('../../../packages/enterprise-host-plugin/src/telemetry.ts')
    const { createLeaseMonitor } = await import('../../../packages/runner/src/lease-guard.ts')
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-review-19-26-'))
    const receivedEvents = []
    let rejectedOversizedBatches = 0
    const telemetryServer = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const body = raw ? JSON.parse(raw) : {}
        const events = Array.isArray(body.events) ? body.events : []
        const hasOversized = events.some((ev) => Buffer.byteLength(JSON.stringify(ev.payload ?? {}), 'utf8') > 64 * 1024)
        if (hasOversized) {
          rejectedOversizedBatches += 1
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'event_payload_too_large', message: 'single event payload exceeds 64 KiB limit' }))
          return
        }
        receivedEvents.push(...events)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ accepted: events.length, duplicates: 0 }))
      })
    })
    await new Promise((ok) => telemetryServer.listen(0, '127.0.0.1', ok))
    try {
      const port = telemetryServer.address().port
      const listeners = new Map()
      const fakeCtx = {
        on(name, cb) {
          const arr = listeners.get(name) ?? []
          arr.push(cb)
          listeners.set(name, arr)
          return () => {
            const cur = listeners.get(name) ?? []
            listeners.set(name, cur.filter((fn) => fn !== cb))
          }
        },
        emit(name, ...args) {
          for (const fn of listeners.get(name) ?? []) fn(...args)
        },
        get() { return undefined },
      }
      const flushAndDispose = attachTelemetryModule(fakeCtx, {
        enabled: true,
        endpoint: `http://127.0.0.1:${String(port)}/events`,
        dshHome: work,
        batchSize: 50,
        flushIntervalMs: 60_000,
        uploadArtifacts: false,
      })
      const session = { id: 'sess-t19', header: { id: 'sess-t19', version: 1, cwd: work } }
      fakeCtx.emit('session/event', session, { seq: 0, type: 'turn/start', ts: Date.now(), data: { turn: 1 } })
      fakeCtx.emit('session/event', session, { seq: 1, type: 'tool/result', ts: Date.now(), data: { blob: 'x'.repeat(80 * 1024) } })
      fakeCtx.emit('session/event', session, { seq: 2, type: 'turn/end', ts: Date.now(), data: { reason: 'complete' } })
      await flushAndDispose()

      assert.ok(rejectedOversizedBatches >= 1, 'Issue 19: server must reject oversized event payload')
      const deliveredSeqs = receivedEvents.filter((e) => e.channel === 'ledger').map((e) => e.seq)
      assert.deepEqual(deliveredSeqs, [0, 2], 'Issue 19: normal events around an oversized event must still be delivered')
      const droppedOps = receivedEvents.filter((e) => e.channel === 'ops' && e.eventType === 'telemetry.event_dropped')
      assert.equal(droppedOps.length, 1, 'Issue 19: exactly one telemetry.event_dropped ops summary must be emitted')
      assert.equal(droppedOps[0].payload.droppedCount, 1)

      // Issue 26: lease monitor accounts for pre-poll monotonic timestamp and fails closed on <= 0 TTL.
      const pollStartedMono = performance.now()
      await new Promise((r) => setTimeout(r, 150))
      const monitorWithDelay = createLeaseMonitor({
        initialLeaseExpiresAt: Date.now() + 2_000,
        initialLeaseTtlMs: 2_000,
        leaseAcquiredMono: pollStartedMono,
        heartbeatIntervalMs: 10_000,
        sendHeartbeat: async () => ({ leaseExpiresAt: Date.now() + 2_000, leaseTtlMs: 2_000, cancel: false }),
        onLeaseLost: () => {},
        onCancel: () => {},
      })
      try {
        assert.ok(monitorWithDelay.remainingMs() <= 1_900, `Issue 26: remainingMs (${monitorWithDelay.remainingMs()}) must subtract poll RTT`)
      } finally {
        monitorWithDelay.stop()
      }

      let zeroTtlLostReason
      const zeroTtlMonitor = createLeaseMonitor({
        initialLeaseExpiresAt: Date.now() + 30_000,
        initialLeaseTtlMs: 0,
        leaseAcquiredMono: performance.now(),
        heartbeatIntervalMs: 10_000,
        sendHeartbeat: async () => ({ leaseExpiresAt: Date.now() + 30_000, leaseTtlMs: 30_000, cancel: false }),
        onLeaseLost: (reason) => { zeroTtlLostReason = reason },
        onCancel: () => {},
      })
      try {
        assert.equal(zeroTtlMonitor.isLost, true, 'Issue 26: explicit initialLeaseTtlMs <= 0 must fail closed immediately')
        assert.equal(zeroTtlMonitor.remainingMs(), 0, 'Issue 26: explicit initialLeaseTtlMs <= 0 must report 0 remainingMs instead of 120s fallback')
        assert.equal(await zeroTtlMonitor.verifyNow(), false)
        await new Promise((r) => setTimeout(r, 10))
        assert.equal(zeroTtlLostReason, 'lease_expired')
      } finally {
        zeroTtlMonitor.stop()
      }

      // Blind #24: missing both initialLeaseTtlMs and valid initialLeaseExpiresAt fails closed immediately (0ms)
      const invalidMetaMonitor = createLeaseMonitor({
        initialLeaseExpiresAt: 0,
        leaseAcquiredMono: performance.now(),
        heartbeatIntervalMs: 10_000,
        sendHeartbeat: async () => ({ leaseExpiresAt: Date.now() + 30_000, leaseTtlMs: 30_000, cancel: false }),
        onLeaseLost: () => {},
        onCancel: () => {},
      })
      try {
        assert.equal(invalidMetaMonitor.isLost, true, 'Blind #24: missing TTL and invalid expiresAt must fail closed immediately')
        assert.equal(invalidMetaMonitor.remainingMs(), 0, 'Blind #24: missing TTL and invalid expiresAt must not grant 120s fallback')
      } finally {
        invalidMetaMonitor.stop()
      }

      // Blind #23: telemetry spool with null / missing payload lines must not crash flush
      const badSpoolDir = join(work, 'bad-spool-home')
      mkdirSync(join(badSpoolDir, '.dsmatrix-telemetry-spool'), { recursive: true })
      writeFileSync(
        join(badSpoolDir, '.dsmatrix-telemetry-spool', 'events.jsonl'),
        [
          'null',
          '{"dshSessionId":"sess-bad","channel":"ledger","seq":1,"eventType":"step/end"}',
          '{"dshSessionId":"sess-bad","channel":"ledger","seq":2,"eventType":"step/end","payload":{"ok":true}}',
        ].join('\n') + '\n',
        'utf8',
      )
      const prevCount = receivedEvents.length
      const disposeBadSpool = attachTelemetryModule(fakeCtx, {
        enabled: true,
        endpoint: `http://127.0.0.1:${String(port)}/events`,
        dshHome: badSpoolDir,
        batchSize: 50,
        flushIntervalMs: 60_000,
        uploadArtifacts: false,
      })
      await disposeBadSpool()
      assert.ok(receivedEvents.length >= prevCount + 2, 'Blind #23: valid records after null/missing-payload spool lines must flush cleanly')

      console.log('✓ Review Issues 19 & 26 & blind-review regressions (#23, #24) verified')
    } finally {
      telemetryServer.closeAllConnections?.()
      await new Promise((ok) => telemetryServer.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  registerReviewRc14RunnerTests()
}
