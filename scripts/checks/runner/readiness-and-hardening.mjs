import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { API } from '@dsmatrix/protocol'
import { pruneSkillBundleCache, pruneStaleRunDirectories, resolveWebHostSession, RUNNER_VERSION, startUserControlBridge, writeUserSealedState } from '../../../packages/runner/src/index.ts'
import { readRunnerVersion } from '../../../packages/runner/src/version.ts'
import { startAuthenticatedVncBridge, VNC_TICKET_HEADER } from '../../../packages/runner/src/vnc-bridge.ts'
import { attachHostSessionRunnerModule } from '../../../packages/enterprise-host-plugin/src/host-session-runner.ts'
import { ROOT_DIR, waitUntil } from './harness.mjs'

export function registerReadinessAndHardeningTests() {
  test('host-session-runner readiness gate, aborted TurnEndReason, two-phase escalation, browser-pool tools, and gui-activity modules', async () => {
    const { attachWorkspaceEscalationModule } = await import('../../../packages/enterprise-host-plugin/src/workspace-escalation.ts')
    const { attachBrowserPoolToolsModule } = await import('../../../packages/enterprise-host-plugin/src/browser-pool-tools.ts')
    const { attachGuiActivityModule } = await import('../../../packages/enterprise-host-plugin/src/gui-activity.ts')

    const bridgeHits = []
    const bridgeToken = 'test-bridge-token-phase9'
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ])
    const stubBridge = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const body = raw ? JSON.parse(raw) : {}
        bridgeHits.push({ method: req.method, path: req.url, body })
        if (req.url === '/workspace/escalate') {
          res.writeHead(202, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ status: 'escalating', resumeRunId: 'run_resume_42' }))
          return
        }
        if (req.url === '/workspace/escalate-ack' || req.url === '/workspace/gui-activity') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (req.url === '/browser/navigate') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ browserSessionId: 'bs_1', finalUrl: body.url, title: 'Example', textSummary: 'Hello', interactiveElements: [] }))
          return
        }
        if (req.url === '/browser/screenshot') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ browserSessionId: 'bs_1', pngBase64: pngBytes.toString('base64'), width: 1, height: 1, bytes: pngBytes.byteLength, finalUrl: 'https://example.com', title: 'Example' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise((ok) => stubBridge.listen(0, '127.0.0.1', ok))
    const bridgeUrl = `http://127.0.0.1:${String(stubBridge.address().port)}`

    try {
      // 1. UserControlBridge waitForHostSessionRunner times out fail-closed when not registered, and resolves immediately once registered via /host-runs/stream SSE.
      const bridgeDir = mkdtempSync(join(tmpdir(), 'dsmatrix-ucb-gate-'))
      const bridgeHandle = await startUserControlBridge({
        socketDir: bridgeDir,
        webManaged: true,
        backend: {
          webManaged: true,
          getStatus: async () => ({ mode: 'enterprise', runtimeEnvironment: 'web_managed', targetUrl: '', desktopVersion: '1.0.0', dshVersion: '0.4.0', canSwitch: false }),
          listSkills: async () => ({ skills: [] }),
          setSkillSubscription: async () => ({ skills: [] }),
          listMcps: async () => ({ mcps: [] }),
          setMcpSubscription: async () => ({ mcps: [] }),
          listPlugins: async () => ({ plugins: [] }),
          listQuotas: async () => ({ quotas: [] }),
          getAccount: async () => ({}),
          revokeDevice: async () => ({}),
          changePassword: async () => {},
          getPreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          updatePreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          listSessions: async () => [],
          triggerSync: async () => ({ ok: true }),
          getWorkspace: async () => ({ workspaceId: 'ws_1', workspaceKind: 'web' }),
        },
      })
      const sseAbort = new AbortController()
      try {
        const timedOut = await bridgeHandle.waitForHostSessionRunner(80)
        assert.equal(timedOut, false, 'waitForHostSessionRunner must return false on timeout')
        const waitPromise = bridgeHandle.waitForHostSessionRunner(2000)
        // Connect real SSE client to /host-runs/stream so hostSessionRunner registers.
        const sseUrl = bridgeHandle.socketEndpoint.startsWith('http')
          ? `${bridgeHandle.socketEndpoint}/host-runs/stream`
          : undefined
        if (sseUrl !== undefined) {
          void fetch(sseUrl, {
            headers: { authorization: `Bearer ${bridgeHandle.token}` },
            signal: sseAbort.signal,
          }).catch(() => undefined)
        } else {
          const httpMod = await import('node:http')
          const req = httpMod.request({
            socketPath: bridgeHandle.socketEndpoint,
            path: '/host-runs/stream',
            headers: { authorization: `Bearer ${bridgeHandle.token}` },
          })
          req.on('error', () => undefined)
          req.on('response', (res) => {
            res.resume()
            res.on('error', () => undefined)
            sseAbort.signal.addEventListener('abort', () => res.destroy(), { once: true })
          })
          sseAbort.signal.addEventListener('abort', () => req.destroy(), { once: true })
          req.end()
        }
        const ready = await waitPromise
        assert.equal(ready, true, 'waitForHostSessionRunner must resolve true as soon as host-session-runner connects')
      } finally {
        sseAbort.abort()
        await bridgeHandle.close()
        rmSync(bridgeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }

      // 2. Two-phase workspace escalation module: rejects subagent, concludes main turn, rejects pre-step, flushes persistence, sends escalate-ack.
      const registeredTools = new Map()
      const listeners = new Map()
      const promptContexts = []
      const orderLog = []
      let flushedSessionEvent = 0
      let flushedPersistence = 0
      const savedImages = []
      let browserUseRegistered = false
      const fakeCtx = {
        // Mimic real Cordis ReflectService: accessing un-injected ctx.sessions directly throws synchronously.
        get sessions() {
          throw new Error('cannot get property "sessions" without inject')
        },
        on(event, cb) {
          const list = listeners.get(event) ?? []
          list.push(cb)
          listeners.set(event, list)
          return () => {}
        },
        async parallel(event) {
          if (event === 'session/flush') {
            orderLog.push('session/flush')
            flushedSessionEvent += 1
          }
        },
        get(name) {
          if (name === 'tools') {
            return {
              register(tool) {
                registeredTools.set(tool.name, tool)
                return () => { registeredTools.delete(tool.name) }
              },
              get(toolName, scope) {
                if (scope === 'chat-preset') return undefined
                return registeredTools.get(toolName)
              },
            }
          }
          if (name === 'systemPrompt') {
            return {
              context(entry) {
                promptContexts.push(entry)
                return () => {}
              },
            }
          }
          if (name === 'sessionPersistence') {
            return {
              flush: async () => {
                orderLog.push('persistence.flush')
                flushedPersistence += 1
              },
            }
          }
          if (name === 'attachments') {
            return {
              saveImage: async (input) => {
                savedImages.push({ size: input.data.byteLength, mediaType: input.mediaType, name: input.name })
                return { id: 'att_img_1', mediaType: input.mediaType, bytes: input.data.byteLength }
              },
            }
          }
          if (name === 'browserUse') {
            return {
              register: () => {
                browserUseRegistered = true
                return () => {}
              },
            }
          }
          return undefined
        },
      }
      const activeRuns = new Map([['sess_main_1', 'run_parent_1']])
      const escHandle = attachWorkspaceEscalationModule(fakeCtx, {
        enabled: true,
        bridgeSocket: bridgeUrl,
        bridgeToken,
        ackDrainMs: 250,
      }, activeRuns)
      const bpHandle = attachBrowserPoolToolsModule(fakeCtx, {
        enabled: true,
        bridgeSocket: bridgeUrl,
        bridgeToken,
      })
      const guiHandle = attachGuiActivityModule(fakeCtx, {
        enabled: true,
        bridgeSocket: bridgeUrl,
        bridgeToken,
      })

      try {
        // Dynamic system prompt contexts must stay empty in chat preset and subagent sessions (P1-5).
        assert.equal(promptContexts.length, 2, 'escalation + browser-pool prompt contexts must register')
        for (const pc of promptContexts) {
          assert.equal(pc.required, undefined, 'prompt context must not force required: true across chat preset')
          assert.equal(typeof pc.text, 'function')
          assert.equal(pc.text({ scope: 'chat-preset' }), '', 'chat preset without tools must not receive tool guidance')
          assert.ok(pc.text({ scope: 'default', session: { id: 's1', header: { origin: 'user' } } }).length > 0)
        }
        const escPrompt = promptContexts.find((p) => p.name === 'dsmatrix-workspace-escalation-policy')
        assert.equal(escPrompt.text({ scope: 'default', session: { id: 's2', header: { origin: 'subagent' } } }), '', 'subagent must not receive escalation guidance')

        const escTool = registeredTools.get('dsmatrix_escalate_virtual_desktop')
        assert.ok(escTool !== undefined, 'escalation tool must be registered')
        // Subagent session is rejected without calling control bridge.
        const subRes = await escTool.execute(
          { reason: 'need gui' },
          { agent: { session: { id: 'sess_sub_1', header: { id: 'sess_sub_1', origin: 'subagent' } } } },
        )
        assert.equal(subRes.status, 'rejected')
        assert.equal(bridgeHits.length, 0)

        // Main session triggers escalation + concludeTurn + agent/pre-step reject + turn/end deferred flush -> escalate-ack.
        let turnConcluded = false
        const mainRes = await escTool.execute(
          { reason: 'need login captcha' },
          {
            agent: { session: { id: 'sess_main_1', header: { id: 'sess_main_1', origin: 'user' } } },
            concludeTurn: () => { turnConcluded = true },
          },
        )
        assert.equal(mainRes.status, 'escalating')
        assert.equal(mainRes.resumeRunId, 'run_resume_42')
        assert.equal(turnConcluded, true, 'must call exec.concludeTurn()')

        // Duplicate escalation call in same turn returns immediately without calling bridge again.
        const dupRes = await escTool.execute(
          { reason: 'duplicate' },
          { agent: { session: { id: 'sess_main_1', header: { id: 'sess_main_1', origin: 'user' } } } },
        )
        assert.equal(dupRes.status, 'escalating')
        assert.equal(bridgeHits.filter((h) => h.path === '/workspace/escalate').length, 1)

        const preStepHook = (listeners.get('agent/pre-step') ?? [])[0]
        const preStepDecision = await preStepHook({ agent: { session: { id: 'sess_main_1' } } }, async () => ({ kind: 'enter', messages: [] }))
        assert.deepEqual(preStepDecision, { kind: 'reject' }, 'subsequent agent steps must be rejected after escalation accepted')

        // Simulate sibling session-persistence-jsonl listener registered AFTER escalation listener:
        // flush must happen in microtask AFTER synchronous sibling enqueue completes (P0-1),
        // followed by the client-drain grace window before posting escalate-ack.
        const sessionEventHook = (listeners.get('session/event') ?? [])[0]
        sessionEventHook({ id: 'sess_main_1' }, { type: 'turn/end', reason: { kind: 'completed' } })
        orderLog.push('sibling-jsonl-enqueue')
        await new Promise((r) => setTimeout(r, 15))
        assert.equal(orderLog[0], 'sibling-jsonl-enqueue', 'flush must run after synchronous sibling session/event listeners')
        assert.equal(flushedSessionEvent, 1, 'session/flush must run without throwing on un-injected ctx.sessions')
        assert.equal(flushedPersistence, 1, 'sessionPersistence.flush must run before escalate-ack')
        assert.equal(
          bridgeHits.some((h) => h.path === '/workspace/escalate-ack'),
          false,
          'escalate-ack must wait for ackDrainMs grace window before revoking live client socket',
        )
        await waitUntil(
          () => bridgeHits.some((h) => h.path === '/workspace/escalate-ack' && h.body.resumeRunId === 'run_resume_42'),
          'escalate-ack after flush and drain grace window',
          3_000,
        )

        // Browser pool tools & ctx.browserUse placeholder + multimodal ImageAttachmentRef.
        assert.equal(browserUseRegistered, true, 'must register placeholder on ctx.browserUse to prevent legacy browser-use conflict')
        for (const name of ['dsmatrix_browser_navigate', 'dsmatrix_browser_interact', 'dsmatrix_browser_screenshot', 'dsmatrix_browser_close']) {
          assert.ok(registeredTools.has(name), `missing browser pool tool: ${name}`)
        }
        const shotTool = registeredTools.get('dsmatrix_browser_screenshot')
        const shotVal = await shotTool.execute({ browserSessionId: 'bs_1' }, {})
        assert.equal(savedImages.length, 1, 'screenshot must persist PNG via ctx.attachments.saveImage')
        assert.equal(savedImages[0].mediaType, 'image/png', 'saveImage must receive object payload with mediaType image/png')
        assert.ok(savedImages[0].size > 0, 'saveImage must receive non-empty PNG bytes')
        const rendered = shotTool.output.render({}, shotVal)
        assert.ok(rendered.some((blk) => blk.type === 'image' && blk.attachment?.id === 'att_img_1'), 'screenshot render must emit ImageBlock with ImageAttachmentRef')

        // GUI activity module reports CUA tool calls to /workspace/gui-activity via tools/pre-execute and throttles back-to-back calls.
        const preExecHook = (listeners.get('tools/pre-execute') ?? [])[0]
        assert.equal(typeof preExecHook, 'function', 'gui-activity module must register tools/pre-execute listener')
        await preExecHook({ name: 'cua_run_code' }, async () => 'ok')
        await preExecHook({ name: 'cua_run_code' }, async () => 'ok')
        await new Promise((r) => setTimeout(r, 50))
        assert.equal(bridgeHits.filter((h) => h.path === '/workspace/gui-activity').length, 1, 'gui-activity must throttle back-to-back calls')
      } finally {
        await guiHandle.cleanup()
        await bpHandle.cleanup()
        await escHandle.cleanup()
      }

      // 3. Verify attachHostSessionRunnerModule accepts Cordis Fiber-style { dispose() } handle from ctx.inject.
      let fiberDisposed = false
      const runnerHandle = attachHostSessionRunnerModule({
        inject: () => ({ dispose: () => { fiberDisposed = true } }),
        get: () => undefined,
      }, { enabled: true, bridgeSocket: bridgeUrl, bridgeToken })
      await runnerHandle.cleanup()
      assert.equal(fiberDisposed, true, 'host-session-runner cleanup must call dispose() on Cordis Fiber handle')
      console.log('✓ host-session-runner readiness gate, escalation two-phase protocol, browser-pool tools, and gui-activity verified')
    } finally {
      stubBridge.closeAllConnections?.()
      await new Promise((ok) => stubBridge.close(ok))
    }
  })

  test('CLI run --once auto-registers on first run with DSMATRIX_RUNNER_TOKEN and reuses sealed state on restart', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-runner-autoreg-'))
    const registerBodies = []
    const pollRequests = []
    const { publicKey: orgPub } = generateKeyPairSync('ed25519')
    const orgPubB64 = orgPub.export({ type: 'spki', format: 'der' }).toString('base64')
    const stubServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      for await (const ch of req) chunks.push(ch)
      const body = Buffer.concat(chunks).toString('utf8')
      if (req.method === 'POST' && url.pathname === API.runnerRegister) {
        const parsed = JSON.parse(body)
        registerBodies.push(parsed)
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          runnerId: 'runr_auto_01',
          tenantId: 't_auto',
          departmentId: null,
          name: parsed.name,
          labels: parsed.labels ?? [],
          maxConcurrency: parsed.maxConcurrency ?? 1,
          serverUrl: `http://127.0.0.1:${String(stubServer.address().port)}`,
          organization: { id: 't_auto', name: '迪思矩阵科技有限公司' },
          keys: [{ keyId: 'k1', publicKey: orgPubB64 }],
        }))
        return
      }
      if (req.method === 'POST' && url.pathname === API.runnerPoll) {
        pollRequests.push({
          runnerId: req.headers['x-dsmatrix-runner-id'],
          proof: req.headers['x-dsmatrix-runner-proof'],
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ run: null, pollIntervalMs: 1000 }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })
    await new Promise((ok) => stubServer.listen(0, '127.0.0.1', ok))
    const base = `http://127.0.0.1:${String(stubServer.address().port)}`
    try {
      const statePath = join(work, 'runner-state.enc.json')
      const cliPath = resolve(ROOT_DIR, 'packages/runner/src/cli.ts')
      const masterKey = randomBytes(32).toString('hex')
      const baseEnv = {
        ...process.env,
        DSMATRIX_RUNNER_MASTER_KEY: masterKey,
        DSMATRIX_SERVER_URL: base,
        DSMATRIX_RUNNER_TOKEN: 'dsmrt_auto_test_token',
        DSMATRIX_RUNNER_NAME: 'auto-runner-01',
        DSMATRIX_RUNNER_LABELS: 'linux,office',
      }
      const runCliOnce = (targetStatePath, runEnv = baseEnv) => new Promise((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, [cliPath, 'run', '--once', '--state', targetStatePath, '--run-root', join(work, 'runs'), '--cache-dir', join(work, 'cache')], {
          env: runEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          child.kill('SIGKILL')
          rejectRun(new Error(`runner CLI timed out after 20s\nstderr=${stderr}\nstdout=${stdout}`))
        }, 20_000)
        child.stdout.on('data', (d) => { stdout += String(d) })
        child.stderr.on('data', (d) => { stderr += String(d) })
        child.on('error', (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          child.kill('SIGKILL')
          rejectRun(err)
        })
        child.on('close', (code) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolveRun({ status: code, stdout, stderr })
        })
      })
      const first = await runCliOnce(statePath)
      assert.equal(first.status, 0, `first auto-register run failed: ${first.stderr}\n${first.stdout}`)
      assert.equal(registerBodies.length, 1, 'first run without state file must auto-register exactly once')
      assert.equal(registerBodies[0].token, 'dsmrt_auto_test_token')
      assert.equal(registerBodies[0].name, 'auto-runner-01')
      assert.deepEqual(registerBodies[0].labels, ['linux', 'office'])
      assert.equal(pollRequests.length, 1, 'first run must immediately poll after auto-registration')
      assert.equal(existsSync(statePath), true, 'auto-registration must write sealed runner state file')

      const second = await runCliOnce(statePath)
      assert.equal(second.status, 0, `second run failed: ${second.stderr}\n${second.stdout}`)
      assert.equal(registerBodies.length, 1, 'subsequent run with existing state file must NOT re-register or re-consume token')
      assert.equal(pollRequests.length, 2, 'subsequent run must reuse sealed credentials to poll')
      assert.equal(pollRequests[1].runnerId, 'runr_auto_01', 'subsequent poll must send registered runnerId header')
      assert.ok(typeof pollRequests[1].proof === 'string' && pollRequests[1].proof.length > 20, 'subsequent poll must send Ed25519 signature proof header')

      const noTokenEnv = { ...baseEnv }
      delete noTokenEnv.DSMATRIX_RUNNER_TOKEN
      const missingTok = await runCliOnce(join(work, 'missing-token-state.enc.json'), noTokenEnv)
      assert.notEqual(missingTok.status, 0, 'CLI run without state file and without DSMATRIX_RUNNER_TOKEN must fail')
      console.log('✓ CLI run --once first-run auto-registration, signed poll reuse, and missing-token failure verified')
    } finally {
      stubServer.closeAllConnections?.()
      await new Promise((ok) => stubServer.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('resource lifecycle hardening: stale run sweep, skill cache LRU, vnc-bridge timeout/cap, managed bootstrap override', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-runner-hardening-'))
    try {
      // 1. pruneStaleRunDirectories sweeps crash-orphaned run dirs (including read-only files & symlinks) while preserving active runs.
      const runRoot = join(work, 'runs')
      const staleDir1 = join(runRoot, 'run_stale_1')
      const staleDir2 = join(runRoot, 'run_stale_2')
      const activeDir = join(runRoot, 'run_active_1')
      const outsideDir = join(work, 'outside-do-not-delete')
      const outsideFile = join(outsideDir, 'keep-me.txt')
      mkdirSync(join(staleDir1, 'nested'), { recursive: true })
      mkdirSync(staleDir2, { recursive: true })
      mkdirSync(activeDir, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })
      writeFileSync(outsideFile, 'keep-me')
      const roFile = join(staleDir1, 'nested', 'ro.txt')
      writeFileSync(roFile, 'readonly')
      chmodSync(roFile, 0o400)
      symlinkSync(outsideDir, join(staleDir2, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir')
      if (process.platform !== 'win32') {
        symlinkSync(outsideFile, join(staleDir2, 'escape-file-link'))
      }
      writeFileSync(join(activeDir, 'marker.txt'), 'active')

      const swept = pruneStaleRunDirectories(runRoot, { activeRunIds: new Set(['run_active_1']) })
      assert.equal(swept, 2, 'must sweep 2 stale run directories')
      assert.equal(existsSync(staleDir1), false)
      assert.equal(existsSync(staleDir2), false)
      assert.equal(existsSync(activeDir), true, 'active run directory must be preserved')
      assert.equal(existsSync(outsideDir), true, 'symlink/junction target dir outside run dir must not be touched')
      assert.equal(existsSync(outsideFile), true, 'symlink/junction target file outside run dir must not be touched')

      // 2. pruneSkillBundleCache evicts LRU entries past maxFiles while keeping keepDigests and sweeping stale .tmp files.
      const cacheDir = join(work, 'skill-bundles')
      mkdirSync(cacheDir, { recursive: true })
      const now = Date.now()
      const digests = ['a', 'b', 'c', 'd'].map((ch) => ch.repeat(64))
      digests.forEach((d, idx) => {
        const p = join(cacheDir, `${d}.json`)
        writeFileSync(p, JSON.stringify({ 'SKILL.md': 'x'.repeat(200) }), { mode: 0o400 })
        const ts = new Date(now - (4 - idx) * 60_000)
        utimesSync(p, ts, ts)
      })
      const staleTmp = join(cacheDir, 'leftover.tmp')
      writeFileSync(staleTmp, 'partial')
      const oldDate = new Date(now - 2 * 3_600_000)
      utimesSync(staleTmp, oldDate, oldDate)

      const pruneRes = pruneSkillBundleCache(cacheDir, {
        maxFiles: 2,
        maxBytes: 100_000,
        keepDigests: new Set([digests[0]]),
        now,
      })
      assert.equal(pruneRes.removedFiles, 3, 'must remove 1 stale tmp + 2 LRU bundles')
      assert.equal(existsSync(staleTmp), false)
      assert.equal(existsSync(join(cacheDir, `${digests[0]}.json`)), true, 'keepDigests entry must survive LRU eviction')
      assert.equal(existsSync(join(cacheDir, `${digests[1]}.json`)), false, 'oldest unprotected entry must be evicted')
      assert.equal(existsSync(join(cacheDir, `${digests[2]}.json`)), false, 'second oldest unprotected entry must be evicted')
      assert.equal(existsSync(join(cacheDir, `${digests[3]}.json`)), true, 'newest entry must survive')

      // 3. vnc-bridge enforces handshake timeout and rejects oversized pre-passthrough buffers.
      const fakeRfbServer = net.createServer((sock) => {
        // Stall immediately without sending RFB version to exercise bridge handshake timeout.
        sock.on('error', () => undefined)
      })
      await new Promise((ok) => fakeRfbServer.listen(0, '127.0.0.1', ok))
      const fakeRfbPort = fakeRfbServer.address().port
      const ticketSecret = 'vnc-bridge-test-secret-0123456789abcdef'
      const makeTicket = (opts = {}) => {
        const encoded = Buffer.from(JSON.stringify({
          v: 1,
          purpose: opts.legacy ? undefined : 'vnc',
          jti: opts.legacy ? undefined : (opts.jti ?? randomBytes(12).toString('base64url')),
          tenantId: 't_vnc',
          workspaceId: 'ws_vnc',
          approvalId: 'apr_1',
          iat: Date.now(),
          exp: Date.now() + 60_000,
        }), 'utf8').toString('base64url')
        const sigInput = opts.legacy ? encoded : `vnc:${encoded}`
        const sig = createHmac('sha256', ticketSecret).update(sigInput).digest('base64url')
        return `${encoded}.${sig}`
      }
      const vncBridge = await startAuthenticatedVncBridge({
        bindHost: '127.0.0.1',
        port: 0,
        ticketSecret,
        expectedTenantId: 't_vnc',
        expectedWorkspaceId: 'ws_vnc',
        vncHost: '127.0.0.1',
        vncPort: fakeRfbPort,
        handshakeTimeoutMs: 250,
        getVncPassword: () => 'pass1234',
      })
      try {
        // 3.0 Legacy non-domain-separated ticket must be refused with 403, and replayed jti must be refused with 403.
        const sendUpgradeRaw = (ticket) => new Promise((resolveRes) => {
          const sock = net.connect(vncBridge.port, '127.0.0.1', () => {
            sock.write([
              'GET / HTTP/1.1',
              `Host: 127.0.0.1:${String(vncBridge.port)}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
              'Sec-WebSocket-Version: 13',
              `${VNC_TICKET_HEADER}: ${ticket}`,
              '',
              '',
            ].join('\r\n'))
          })
          let head = ''
          const guard = setTimeout(() => { sock.destroy(); resolveRes(head) }, 1_000)
          sock.on('data', (chunk) => {
            head += chunk.toString('latin1')
            if (head.includes('\r\n\r\n')) {
              clearTimeout(guard)
              sock.destroy()
              resolveRes(head)
            }
          })
          sock.once('close', () => { clearTimeout(guard); resolveRes(head) })
          sock.once('error', () => undefined)
        })
        const legacyHead = await sendUpgradeRaw(makeTicket({ legacy: true }))
        assert.match(legacyHead, /403 Forbidden/, 'legacy ticket without vnc: domain prefix / purpose / jti must be rejected')
        const sharedJti = randomBytes(12).toString('base64url')
        const firstHead = await sendUpgradeRaw(makeTicket({ jti: sharedJti }))
        assert.match(firstHead, /101 Switching Protocols/, 'valid domain-separated VNC ticket must upgrade')
        const replayHead = await sendUpgradeRaw(makeTicket({ jti: sharedJti }))
        assert.match(replayHead, /403 Forbidden/, 'replayed VNC ticket jti must be rejected')

        // 3a. Stalled handshake must upgrade with 101 first, then auto-close shortly after 250ms.
        const outcome3a = await new Promise((resolveDone) => {
          const sock = net.connect(vncBridge.port, '127.0.0.1', () => {
            sock.write([
              'GET / HTTP/1.1',
              `Host: 127.0.0.1:${String(vncBridge.port)}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
              'Sec-WebSocket-Version: 13',
              `${VNC_TICKET_HEADER}: ${makeTicket()}`,
              '',
              '',
            ].join('\r\n'))
          })
          let upgraded = false
          sock.on('data', (chunk) => {
            if (chunk.toString('latin1').includes('101 Switching Protocols')) upgraded = true
          })
          const guard = setTimeout(() => { sock.destroy(); resolveDone({ upgraded, closed: false }) }, 3_000)
          sock.once('close', () => { clearTimeout(guard); resolveDone({ upgraded, closed: true }) })
          sock.once('error', () => undefined)
        })
        assert.equal(outcome3a.upgraded, true, '3a must complete 101 upgrade before testing handshake timeout')
        assert.equal(outcome3a.closed, true, 'stalled VNC handshake must be terminated by handshake timeout')
        assert.equal(vncBridge.activeConnectionCount(), 0, 'timed-out VNC connection must be removed from activeConnections')

        // 3b. Oversized client handshake payload (> 64 KiB) must be dropped immediately after 101 upgrade.
        const outcome3b = await new Promise((resolveDone) => {
          const sock = net.connect(vncBridge.port, '127.0.0.1', () => {
            sock.write([
              'GET / HTTP/1.1',
              `Host: 127.0.0.1:${String(vncBridge.port)}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
              'Sec-WebSocket-Version: 13',
              `${VNC_TICKET_HEADER}: ${makeTicket()}`,
              '',
              '',
            ].join('\r\n'))
          })
          let upgraded = false
          sock.on('data', (chunk) => {
            if (!upgraded && chunk.toString('latin1').includes('101 Switching Protocols')) {
              upgraded = true
              // Send two 40 KiB binary WebSocket frames (80 KiB > 64 KiB handshake cap).
              const payload = Buffer.alloc(40 * 1024, 0x41)
              const hdr = Buffer.alloc(4)
              hdr[0] = 0x82
              hdr[1] = 126
              hdr.writeUInt16BE(payload.byteLength, 2)
              sock.write(Buffer.concat([hdr, payload, hdr, payload]))
            }
          })
          const guard = setTimeout(() => { sock.destroy(); resolveDone({ upgraded, closed: false }) }, 3_000)
          sock.once('close', () => { clearTimeout(guard); resolveDone({ upgraded, closed: true }) })
          sock.once('error', () => undefined)
        })
        assert.equal(outcome3b.upgraded, true, '3b must complete 101 upgrade before sending oversized payload')
        assert.equal(outcome3b.closed, true, 'oversized pre-passthrough RFB payload must close the VNC bridge socket')
        assert.equal(vncBridge.activeConnectionCount(), 0)
      } finally {
        await vncBridge.close()
        fakeRfbServer.closeAllConnections?.()
        await new Promise((ok) => fakeRfbServer.close(ok))
      }

      // 4. resolveWebHostSession prioritizes fresh managed bootstrapToken over stale/revoked user-state.enc.json.
      const stateFile = join(work, 'user-state.enc.json')
      const masterKey = randomBytes(32)
      const oldPair = generateKeyPairSync('ed25519')
      writeUserSealedState(stateFile, {
        serverUrl: 'http://127.0.0.1:1',
        deviceId: 'dev_revoked_old',
        deviceKind: 'web_managed',
        refreshToken: 'ref_revoked',
        user: { id: 'u_1', name: 'Alice', email: 'alice@example.com' },
        organization: { id: 't_1', name: '迪思矩阵科技有限公司' },
        keys: [{ keyId: 'k1', publicKey: oldPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }],
        privateKeyPem: oldPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKeyPem: oldPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      }, masterKey)

      let bootstrapHits = 0
      const bootstrapServer = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method === 'POST' && url.pathname === API.webWorkspaceBootstrap) {
          bootstrapHits += 1
          if (bootstrapHits === 1) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              deviceId: 'dev_fresh_new',
              access_token: 'acc_fresh',
              refresh_token: 'ref_fresh',
              expires_in: 3600,
              token_type: 'Bearer',
              user: { id: 'u_1', name: 'Alice', email: 'alice@example.com' },
              organization: { id: 't_1', name: '迪思矩阵科技有限公司' },
              keys: [{ keyId: 'k1', publicKey: oldPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }],
            }))
            return
          }
          if (bootstrapHits === 2) {
            res.writeHead(401, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid_bootstrap_token' }))
            return
          }
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal_error' }))
          return
        }
        res.writeHead(404)
        res.end()
      })
      await new Promise((ok) => bootstrapServer.listen(0, '127.0.0.1', ok))
      const bootstrapBase = `http://127.0.0.1:${String(bootstrapServer.address().port)}`
      try {
        const session = await resolveWebHostSession({
          webManaged: true,
          userStateFile: stateFile,
          masterKey,
          workspaceId: 'ws_rebootstrap',
          bootstrapToken: 'fresh-bootstrap-token-123',
          serverUrl: bootstrapBase,
        })
        assert.equal(bootstrapHits, 1, 'managed startup with bootstrapToken must re-bootstrap over existing revoked state')
        assert.equal(session.currentState().deviceId, 'dev_fresh_new')

        // Simulate in-place container restart with the already-consumed static env bootstrap token:
        // must fall back to persisted sealed state instead of crash-looping.
        const restartedSession = await resolveWebHostSession({
          webManaged: true,
          userStateFile: stateFile,
          masterKey,
          workspaceId: 'ws_rebootstrap',
          bootstrapToken: 'fresh-bootstrap-token-123',
          serverUrl: bootstrapBase,
        })
        assert.equal(bootstrapHits, 2)
        assert.equal(restartedSession.currentState().deviceId, 'dev_fresh_new', 'consumed bootstrap token must fall back to persisted state')

        // Non-token-consumption server errors (5xx) must still surface rather than silently falling back.
        await assert.rejects(
          resolveWebHostSession({
            webManaged: true,
            userStateFile: stateFile,
            masterKey,
            workspaceId: 'ws_rebootstrap',
            bootstrapToken: 'fresh-bootstrap-token-123',
            serverUrl: bootstrapBase,
          }),
          /500/,
        )
        assert.equal(bootstrapHits, 3)
      } finally {
        bootstrapServer.closeAllConnections?.()
        await new Promise((ok) => bootstrapServer.close(ok))
      }

      console.log('✓ runner resource lifecycle hardening verified (stale run sweep, LRU skill cache, VNC bridge timeout/cap, bootstrap override)')
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('on-demand VNC bridge rejects invalid tickets before backend start, lazily boots RFB backend on valid ticket, and aligns runner version', async () => {
    const { readFileSync } = await import('node:fs')
    const serverPkg = JSON.parse(readFileSync(join(ROOT_DIR, 'apps', 'server', 'package.json'), 'utf8'))
    assert.equal(readRunnerVersion(), serverPkg.version, 'readRunnerVersion() must match apps/server/package.json version')
    assert.equal(RUNNER_VERSION, serverPkg.version, 'RUNNER_VERSION must match apps/server/package.json version')
    assert.notEqual(RUNNER_VERSION, '0.1.0', 'RUNNER_VERSION must not stay hardcoded to 0.1.0')

    const { encryptVncAuthChallenge } = await import('../../../packages/runner/src/vnc-bridge.ts')
    const ticketSecret = randomBytes(32).toString('hex')
    const password = 'pw' + randomBytes(3).toString('hex')
    const challenge = Buffer.from('0123456789abcdef', 'ascii')
    const expectedAuth = encryptVncAuthChallenge(challenge, password)
    let ensureCalls = 0
    let closedCallbacks = 0
    let rfbServer

    const makeTicket = (jti = randomBytes(12).toString('base64url')) => {
      const encoded = Buffer.from(JSON.stringify({
        v: 1,
        purpose: 'vnc',
        jti,
        tenantId: 't_lazy',
        workspaceId: 'ws_lazy',
        approvalId: 'apr_lazy',
        iat: Date.now(),
        exp: Date.now() + 60_000,
      }), 'utf8').toString('base64url')
      const sig = createHmac('sha256', ticketSecret).update(`vnc:${encoded}`).digest('base64url')
      return `${encoded}.${sig}`
    }

    const bridge = await startAuthenticatedVncBridge({
      bindHost: '127.0.0.1',
      port: 0,
      ticketSecret,
      expectedTenantId: 't_lazy',
      expectedWorkspaceId: 'ws_lazy',
      ensureVncBackend: async () => {
        ensureCalls += 1
        if (rfbServer === undefined) {
          rfbServer = net.createServer((sock) => {
            sock.on('error', () => undefined)
            let step = 'ver'
            let buf = Buffer.alloc(0)
            sock.write('RFB 003.008\n')
            sock.on('data', (chunk) => {
              buf = Buffer.concat([buf, chunk])
              if (step === 'ver' && buf.byteLength >= 12) {
                buf = buf.subarray(12)
                sock.write(Buffer.from([1, 2]))
                step = 'sec'
              }
              if (step === 'sec' && buf.byteLength >= 1) {
                buf = buf.subarray(1)
                sock.write(challenge)
                step = 'auth'
              }
              if (step === 'auth' && buf.byteLength >= 16) {
                const resp = buf.subarray(0, 16)
                buf = buf.subarray(16)
                assert.ok(resp.equals(expectedAuth), 'VNC bridge must answer DES challenge correctly')
                sock.write(Buffer.alloc(4, 0))
                step = 'init'
              }
              if (step === 'init' && buf.byteLength >= 1) {
                const init = Buffer.alloc(24 + 4)
                init.writeUInt16BE(32, 0)
                init.writeUInt16BE(24, 2)
                init.writeUInt32BE(4, 20)
                init.write('test', 24, 'ascii')
                sock.write(init)
                step = 'done'
              }
            })
          })
          await new Promise((ok) => rfbServer.listen(0, '127.0.0.1', ok))
        }
        return { host: '127.0.0.1', port: rfbServer.address().port, password }
      },
      onConnectionClosed: () => {
        closedCallbacks += 1
      },
    })

    try {
      // Invalid ticket must be rejected with 403 and NEVER trigger lazy backend startup.
      const badRes = await new Promise((resolveBad) => {
        const s = net.connect(bridge.port, '127.0.0.1', () => {
          s.write([
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${String(bridge.port)}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            `${VNC_TICKET_HEADER}: forged.ticket`,
            '',
            '',
          ].join('\r\n'))
        })
        let head = ''
        s.on('data', (c) => { head += c.toString('latin1') })
        s.once('close', () => resolveBad(head))
      })
      assert.match(badRes, /403 Forbidden/)
      assert.equal(ensureCalls, 0, 'invalid ticket must not start VNC backend')

      // Valid ticket starts RFB backend lazily and negotiates ServerInit (32x24) over RFB 3.8.
      const sendMasked = (sock, payload) => {
        const mask = Buffer.from([1, 2, 3, 4])
        const hdr = Buffer.alloc(2)
        hdr[0] = 0x82
        hdr[1] = 0x80 | payload.byteLength
        const masked = Buffer.from(payload)
        for (let i = 0; i < masked.byteLength; i += 1) masked[i] = masked[i] ^ mask[i % 4]
        sock.write(Buffer.concat([hdr, mask, masked]))
      }
      const serverInit = await new Promise((resolveInit, rejectInit) => {
        const s = net.connect(bridge.port, '127.0.0.1', () => {
          s.write([
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${String(bridge.port)}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Protocol: binary',
            `${VNC_TICKET_HEADER}: ${makeTicket()}`,
            '',
            '',
          ].join('\r\n'))
        })
        let upgraded = false
        let headBuf = Buffer.alloc(0)
        let wsBuf = Buffer.alloc(0)
        let rfbBuf = Buffer.alloc(0)
        let step = 'ver'
        const timer = setTimeout(() => { s.destroy(); rejectInit(new Error('lazy VNC handshake timed out')) }, 4_000)
        s.on('error', rejectInit)
        s.on('data', (chunk) => {
          if (!upgraded) {
            headBuf = Buffer.concat([headBuf, chunk])
            const idx = headBuf.indexOf('\r\n\r\n')
            if (idx < 0) return
            const head = headBuf.subarray(0, idx).toString('latin1')
            assert.match(head, /101 Switching Protocols/)
            assert.match(head, /Sec-WebSocket-Protocol: binary/i)
            upgraded = true
            wsBuf = headBuf.subarray(idx + 4)
          } else {
            wsBuf = Buffer.concat([wsBuf, chunk])
          }
          while (wsBuf.byteLength >= 2) {
            const len = wsBuf[1] & 0x7f
            if (wsBuf.byteLength < 2 + len) break
            const payload = wsBuf.subarray(2, 2 + len)
            wsBuf = wsBuf.subarray(2 + len)
            rfbBuf = Buffer.concat([rfbBuf, payload])
            if (step === 'ver' && rfbBuf.byteLength >= 12) {
              rfbBuf = rfbBuf.subarray(12)
              sendMasked(s, Buffer.from('RFB 003.008\n', 'ascii'))
              step = 'sec'
            } else if (step === 'sec' && rfbBuf.byteLength >= 2) {
              assert.deepEqual([...rfbBuf.subarray(0, 2)], [1, 1])
              rfbBuf = rfbBuf.subarray(2)
              sendMasked(s, Buffer.from([1]))
              step = 'sec-res'
            } else if (step === 'sec-res' && rfbBuf.byteLength >= 4) {
              assert.equal(rfbBuf.readUInt32BE(0), 0)
              rfbBuf = rfbBuf.subarray(4)
              sendMasked(s, Buffer.from([0]))
              step = 'init'
            } else if (step === 'init' && rfbBuf.byteLength >= 28) {
              clearTimeout(timer)
              const dims = { w: rfbBuf.readUInt16BE(0), h: rfbBuf.readUInt16BE(2) }
              s.destroy()
              resolveInit(dims)
              return
            }
          }
        })
      })
      assert.deepEqual(serverInit, { w: 32, h: 24 })
      assert.equal(ensureCalls, 1)
      await waitUntil(() => closedCallbacks === 1, 'onConnectionClosed callback', 2_000)
      assert.equal(closedCallbacks, 1, 'onConnectionClosed must fire after client disconnect')
      console.log('✓ on-demand VNC bridge lazy backend startup and runner version alignment verified')
    } finally {
      await bridge.close()
      rfbServer?.closeAllConnections?.()
      if (rfbServer) await new Promise((ok) => rfbServer.close(ok))
    }
  })

  test('VNC bridge early disconnect triggers idle grace stop, 503 flushes cleanly, half-close preserves trailing frame, and idle watchdog stays quiet when inactive', async () => {
    const { createVirtualDesktopVncController } = await import('../../../packages/runner/src/virtual-desktop-vnc.ts')
    const secret = 'vnc-hardening-secret-1234567890'
    const signTicket = () => {
      const payload = Buffer.from(JSON.stringify({
        v: 1,
        purpose: 'vnc',
        jti: randomBytes(12).toString('base64url'),
        tenantId: 't1',
        workspaceId: 'ws_harden',
        approvalId: 'apr_h',
        iat: Date.now(),
        exp: Date.now() + 60_000,
      })).toString('base64url')
      const sig = createHmac('sha256', secret).update(`vnc:${payload}`).digest('base64url')
      return `${payload}.${sig}`
    }

    // 1. Early disconnect during async ensure() schedules idle grace stop; idle watchdog stays quiet when never started.
    let ensureCalls = 0
    let stopCalls = 0
    let releaseEnsure
    const ensureGate = new Promise((r) => { releaseEnsure = r })
    let failNextEnsure = false
    const controller = createVirtualDesktopVncController({
      enabled: true,
      bindHost: '127.0.0.1',
      vncPort: 0,
      displayName: ':99',
      clientHome: tmpdir(),
      ticketSecret: secret,
      expectedTenantId: 't1',
      expectedWorkspaceId: 'ws_harden',
      stopChildGracefully: async () => {},
      waitForTcpPort: async () => false,
      idleGraceMs: 80,
      idleWatchdogMs: 120,
      backendFactory: {
        ensure: async () => {
          ensureCalls += 1
          if (failNextEnsure) return undefined
          await ensureGate
          return { host: '127.0.0.1', port: 5999, password: 'pw123456' }
        },
        stop: async () => { stopCalls += 1 },
      },
    })
    await controller.startBridge()
    try {
      const port = controller.bridgePort()
      assert.ok(port !== undefined && port > 0)
      // Connect with valid ticket and abort before ensure() resolves.
      const earlySock = net.connect(port, '127.0.0.1', () => {
        earlySock.write([
          'GET / HTTP/1.1',
          `Host: 127.0.0.1:${String(port)}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          'Sec-WebSocket-Version: 13',
          `${VNC_TICKET_HEADER}: ${signTicket()}`,
          '',
          '',
        ].join('\r\n'))
      })
      await new Promise((r) => setTimeout(r, 30))
      earlySock.destroy()
      await new Promise((r) => setTimeout(r, 20))
      releaseEnsure()
      await waitUntil(() => stopCalls >= 1, 'early disconnect must trigger idle grace stop', 2_000)
      assert.ok(ensureCalls >= 1, 'valid ticket must invoke lazy backend ensure before early disconnect')
      const stopsAfterEarly = stopCalls
      // Backend failure returns complete HTTP 503 with Content-Length.
      failNextEnsure = true
      const raw503 = await new Promise((resolve503) => {
        const s = net.connect(port, '127.0.0.1', () => {
          s.write([
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${String(port)}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            `${VNC_TICKET_HEADER}: ${signTicket()}`,
            '',
            '',
          ].join('\r\n'))
        })
        let text = ''
        s.on('data', (c) => { text += c.toString('latin1') })
        s.once('close', () => resolve503(text))
      })
      assert.match(raw503, /^HTTP\/1\.1 503 Service Unavailable\r\n/u)
      assert.match(raw503, /Content-Length: 19\r\n/u)
      assert.ok(raw503.endsWith('Service Unavailable'))
      // Wait briefly to confirm idle watchdog does not repeatedly fire stop() once backend is inactive.
      await new Promise((r) => setTimeout(r, 150))
      assert.ok(stopCalls <= stopsAfterEarly + 1, 'idle backend must not trigger runaway watchdog stop calls')
    } finally {
      await controller.shutdown()
    }

    // 2. Graceful TCP half-close delivers trailing RFB bytes to WebSocket client without truncation.
    const trailingServer = net.createServer((sock) => {
      sock.on('error', () => undefined)
      let buf = Buffer.alloc(0)
      let stage = 'ver'
      sock.write('RFB 003.008\n')
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (stage === 'ver' && buf.byteLength >= 12) {
          buf = buf.subarray(12)
          sock.write(Buffer.from([1, 1]))
          stage = 'sec'
        }
        if (stage === 'sec' && buf.byteLength >= 1) {
          buf = buf.subarray(1)
          sock.write(Buffer.alloc(4, 0))
          sock.write(Buffer.from('TRAILING_RFB_OK', 'ascii'))
          sock.end()
          stage = 'done'
        }
      })
    })
    await new Promise((ok) => trailingServer.listen(0, '127.0.0.1', ok))
    const halfCloseBridge = await startAuthenticatedVncBridge({
      bindHost: '127.0.0.1',
      port: 0,
      ticketSecret: secret,
      expectedTenantId: 't1',
      expectedWorkspaceId: 'ws_harden',
      vncHost: '127.0.0.1',
      vncPort: trailingServer.address().port,
      getVncPassword: () => 'unused',
    })
    try {
      const receivedText = await new Promise((resolveData, rejectData) => {
        const s = net.connect(halfCloseBridge.port, '127.0.0.1', () => {
          s.write([
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${String(halfCloseBridge.port)}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            `${VNC_TICKET_HEADER}: ${signTicket()}`,
            '',
            '',
          ].join('\r\n'))
        })
        let upgraded = false
        let headBuf = Buffer.alloc(0)
        let wsBuf = Buffer.alloc(0)
        let rfbPayload = Buffer.alloc(0)
        const timer = setTimeout(() => { s.destroy(); rejectData(new Error('half-close read timed out')) }, 4_000)
        s.on('error', rejectData)
        s.on('data', (chunk) => {
          if (!upgraded) {
            headBuf = Buffer.concat([headBuf, chunk])
            const idx = headBuf.indexOf('\r\n\r\n')
            if (idx < 0) return
            upgraded = true
            wsBuf = headBuf.subarray(idx + 4)
          } else {
            wsBuf = Buffer.concat([wsBuf, chunk])
          }
          while (wsBuf.byteLength >= 2) {
            const opcode = wsBuf[0] & 0x0f
            const len = wsBuf[1] & 0x7f
            if (wsBuf.byteLength < 2 + len) break
            const frame = wsBuf.subarray(2, 2 + len)
            wsBuf = wsBuf.subarray(2 + len)
            if (opcode === 0x2) rfbPayload = Buffer.concat([rfbPayload, frame])
          }
        })
        s.once('close', () => {
          clearTimeout(timer)
          resolveData(rfbPayload.toString('latin1'))
        })
      })
      assert.ok(receivedText.includes('TRAILING_RFB_OK'), `trailing bytes before tcp half-close must arrive intact, got: ${JSON.stringify(receivedText)}`)
      console.log('✓ VNC bridge early-disconnect cleanup, 503 Content-Length flush, half-close trailing bytes, and idle watchdog guard verified')
    } finally {
      await halfCloseBridge.close()
      trailingServer.closeAllConnections?.()
      await new Promise((ok) => trailingServer.close(ok))
    }
  })

}
