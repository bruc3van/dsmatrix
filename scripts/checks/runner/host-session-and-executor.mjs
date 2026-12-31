import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API, DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { appendInputAttachmentsToPrompt, createLeaseMonitor, executeDeviceLeasedRun, materializeRunInputAttachments, resolveRecordedSessionCwd, startUserControlBridge, UserSessionClient } from '../../../packages/runner/src/index.ts'
import { attachHostSessionRunnerModule } from '../../../packages/enterprise-host-plugin/src/host-session-runner.ts'
import { rebaseDesiredStateServerOrigin } from '../../../packages/runner/src/server-origin-rebase.ts'
import { ROOT_DIR, reqJson } from './harness.mjs'

export function registerHostSessionAndExecutorTests() {
  test('hostSessionRunner + UserControlBridge: mode=queue, DLP redaction, event drain, turn failure, preset restore, SSE disconnect & clock-skew lease monitor', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-host-session-e2e-'))
    const bridge = await startUserControlBridge({
      socketDir: join(work, 'bridge'),
      backend: {
        getStatus: async () => ({ ok: true }),
        getSkills: async () => ({ ok: true, skills: [] }),
        setSkillSubscription: async () => ({ saved: true }),
        getMcps: async () => ({ ok: true, mcps: [] }),
        setMcpSubscription: async () => ({ saved: true }),
        getPlugins: async () => ({ ok: true, plugins: [] }),
        getQuotas: async () => ({ ok: true, quotas: [] }),
        getAccount: async () => ({ ok: true, account: null }),
        revokeDevice: async () => ({ ok: true }),
        changePassword: async () => ({ ok: true }),
        getPreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
        updatePreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
        listSessions: async () => ({ sessions: [] }),
        syncSessions: async () => ({ ok: true, synced: 0 }),
        syncPersonalSchedules: async () => ({ ok: true, synced: 0, disableExternalIds: [] }),
        syncNow: async () => ({ ok: true }),
        enterpriseAction: async () => ({ ok: true }),
      },
    })

    const listeners = new Map()
    const emit = (event, ...args) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
    }
    let currentPreset = 'workspace-write'
    const promptCalls = []
    let nextTurnKind = 'completed'
    const appendedEvents = []
    const session = {
      id: 'sess-host-1',
      seq: 10,
      header: { version: 2 },
      append: (type, data) => { appendedEvents.push({ type, data }) },
    }
    const agent = {
      id: 'sess-host-1',
      status: 'idle',
      session,
      whenIdle: async () => {
        await new Promise((r) => setTimeout(r, 40))
        emit('session/event', session, {
          type: 'assistant/message',
          seq: 11,
          time: Date.now(),
          data: { text: 'token=sk-1234567890abcdefghijklmnop done' },
        })
        emit('session/event', session, {
          type: 'turn/end',
          seq: 12,
          time: Date.now(),
          data: { reason: nextTurnKind === 'completed' ? { kind: 'completed' } : { kind: 'error', error: { code: 'llm_fail', message: 'boom' } } },
        })
      },
    }
    const updateQueueCalls = []
    const cancelCalls = []
    const seenTelemetryEnvelopes = []
    const presetSetCalls = []
    let provideCustomServices = false
    let onPromptHook = null
    let resolveAgentHook = null
    const controller = {
      resolveAgent: async (sid) => {
        if (resolveAgentHook !== null) {
          await resolveAgentHook(sid)
        }
        if (sid === 'sess-host-1') return { agent }
        if (sid === 'sess-host-corrupt') {
          return {
            error: Object.assign(
              new Error('resume failed for session "sess-host-corrupt": SessionQueryError: stored session "sess-host-corrupt" is corrupt: stored session "sess-host-corrupt" failed validation: Error: session event at seq 398 lacks an identified message'),
              { code: 'gateway/internal' },
            ),
          }
        }
        if (sid === 'sess-host-missing') {
          return {
            error: Object.assign(
              new Error('session "sess-host-missing" not found'),
              { code: 'session/not-found' },
            ),
          }
        }
        return { error: new Error('not_found') }
      },
      prompt: async (req) => {
        promptCalls.push(req)
        onPromptHook?.(req)
        return { accepted: true }
      },
      updateQueue: async (req) => {
        updateQueueCalls.push(req)
        if (req.action?.kind !== 'remove') throw new Error(`unexpected updateQueue action: ${JSON.stringify(req.action)}`)
        return { accepted: true }
      },
      cancel: (req) => {
        cancelCalls.push(req)
      },
    }
    const ctx = {
      get: (k) => {
        if (k === 'sessionController') return controller
        if (k === 'permissionPresets') {
          return {
            current: () => currentPreset,
            set: (_s, p) => {
              presetSetCalls.push(p)
              if (p === 'custom') throw new Error('cannot set reserved custom preset')
              currentPreset = p
            },
          }
        }
        if (provideCustomServices && k === 'sandboxPolicy') {
          return { resolve: () => ({ mode: 'read-only' }) }
        }
        if (provideCustomServices && k === 'approval') {
          return { config: { policy: 'ask' }, overrideOf: () => 'never' }
        }
        return undefined
      },
      waterfall: (event, record, next) => {
        if (event === 'session-telemetry/record' && record?.sourceEvent?.envelope) {
          seenTelemetryEnvelopes.push(record.sourceEvent.envelope)
        }
        return next()
      },
      on: (event, fn) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {
          const cur = listeners.get(event)
          if (cur) listeners.set(event, cur.filter((x) => x !== fn))
        }
      },
    }

    const runner = attachHostSessionRunnerModule(ctx, {
      enabled: true,
      bridgeSocket: bridge.socketEndpoint,
      bridgeToken: bridge.token,
    })

    try {
      const waitDeadline = Date.now() + 3_000
      while (!bridge.hasHostSessionRunner() && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(bridge.hasHostSessionRunner(), true, 'hostSessionRunner must connect to bridge SSE')

      // (a) Normal completion: mode='queue', DLP redacts secrets, events drained before complete, preset restored.
      const seenEvents = []
      const okRes = await bridge.dispatchHostRun(
        { runId: 'run-host-ok', dshSessionId: 'sess-host-1', prompt: '你好，检查一下代码', permissionMode: 'read-only' },
        { onEvents: (evs) => { seenEvents.push(...evs) } },
      )
      assert.equal(okRes.exitCode, 0)
      assert.equal(okRes.finalReason, 'completed')
      assert.equal(promptCalls[0]?.mode, 'queue', 'controller.prompt must use mode=queue')
      assert.equal(currentPreset, 'workspace-write', 'previous session preset must be restored after run')
      assert.ok(seenEvents.length >= 2, 'events must be drained before complete resolves')
      assert.equal(JSON.stringify(seenEvents).includes('sk-1234567890abcdefghijklmnop'), false, 'DLP must redact secret in host session events')
      assert.ok(seenTelemetryEnvelopes.length > 0, 'session-telemetry/record waterfall must be invoked')
      assert.equal(seenTelemetryEnvelopes.every((env) => !('data' in env)), true, 'sourceEvent.envelope must omit unsanitized data')

      // (a2) When session preset is 'custom', restore must not call permissionPresets.set(session, 'custom')
      // and must restore the original custom sandbox/approval knobs when services are present.
      currentPreset = 'custom'
      presetSetCalls.length = 0
      appendedEvents.length = 0
      provideCustomServices = true
      const customRes = await bridge.dispatchHostRun({
        runId: 'run-host-custom-preset',
        dshSessionId: 'sess-host-1',
        prompt: 'run with custom preset',
        permissionMode: 'read-only',
      })
      assert.equal(customRes.exitCode, 0)
      assert.deepEqual(presetSetCalls, ['read-only'], 'must never attempt to restore reserved custom preset')
      assert.deepEqual(appendedEvents, [
        { type: 'sandbox/mode', data: { mode: 'read-only' } },
        { type: 'approval/policy', data: { policy: 'never' } },
      ], 'custom preset run must restore original sandbox/mode and approval/policy knobs')

      currentPreset = 'custom'
      provideCustomServices = false
      presetSetCalls.length = 0
      appendedEvents.length = 0
      const customNoSvcRes = await bridge.dispatchHostRun({
        runId: 'run-host-custom-preset-no-svc',
        dshSessionId: 'sess-host-1',
        prompt: 'run with custom preset without optional services',
        permissionMode: 'read-only',
      })
      assert.equal(customNoSvcRes.exitCode, 0)
      assert.deepEqual(presetSetCalls, ['read-only'])
      assert.deepEqual(appendedEvents, [])
      currentPreset = 'workspace-write'

      // (a3) Cancelling a queued run removes its inbox UUID via updateQueue({ kind: 'remove' }) without calling controller.cancel.
      const prevWhenIdle = agent.whenIdle
      agent.inbox = {
        nextTurn: [{ id: 'msg-uuid-queued-1', source: { kind: 'user', rpcId: 'dsm-run-run-host-queued-cancel' } }],
        nextStep: [],
      }
      agent.whenIdle = () => new Promise(() => undefined)
      updateQueueCalls.length = 0
      cancelCalls.length = 0
      let resolvePromptReady
      const promptReady = new Promise((r) => { resolvePromptReady = r })
      onPromptHook = (req) => {
        if (req.requestId === 'dsm-run-run-host-queued-cancel') resolvePromptReady()
      }
      const queuedAc = new AbortController()
      const queuedPromise = bridge.dispatchHostRun(
        { runId: 'run-host-queued-cancel', dshSessionId: 'sess-host-1', prompt: 'queued message' },
        { signal: queuedAc.signal, killGraceMs: 250 },
      )
      await promptReady
      onPromptHook = null
      queuedAc.abort()
      const queuedRes = await queuedPromise
      assert.equal(queuedRes.cancelled, true)
      assert.deepEqual(updateQueueCalls, [{
        sessionId: 'sess-host-1',
        itemId: 'msg-uuid-queued-1',
        action: { kind: 'remove' },
      }], 'queued cancel must target inbox message UUID with { kind: "remove" }')
      assert.equal(cancelCalls.length, 0, 'cancelling a queued item must not interrupt the active interactive turn')

      // (a3b) Cancelling while resolveAgent is still pending (before prompt submission) must not call controller.cancel.
      updateQueueCalls.length = 0
      cancelCalls.length = 0
      let resolveAgentEntered
      const agentResolveEntered = new Promise((r) => { resolveAgentEntered = r })
      let releaseResolveAgent
      const releaseResolveAgentPromise = new Promise((r) => { releaseResolveAgent = r })
      resolveAgentHook = async () => {
        resolveAgentEntered()
        await releaseResolveAgentPromise
      }
      const preSubmitAc = new AbortController()
      const preSubmitPromise = bridge.dispatchHostRun(
        { runId: 'run-host-cancel-before-prompt', dshSessionId: 'sess-host-1', prompt: 'cancel before prompt' },
        { signal: preSubmitAc.signal, killGraceMs: 5_000 },
      )
      await agentResolveEntered
      const promptCountBeforePreSubmit = promptCalls.length
      preSubmitAc.abort()
      // Traverse at least one full libuv poll phase after writing the SSE cancel frame so host-session-runner receives it before resolveAgent settles.
      await new Promise((r) => setTimeout(r, 40))
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(cancelCalls.length, 0, 'cancelling before prompt submission must not interrupt an active interactive turn')
      releaseResolveAgent()
      resolveAgentHook = null
      const preSubmitRes = await preSubmitPromise
      assert.equal(preSubmitRes.cancelled, true)
      assert.equal(promptCalls.length, promptCountBeforePreSubmit, 'cancelled pre-prompt run must not submit controller.prompt')
      assert.equal(cancelCalls.length, 0, 'pre-prompt cancellation must complete without calling controller.cancel')

      // (a3c) Interactive user/message & turn/start for another rpcId must not clear queued removal for our pending inbox item.
      agent.inbox = {
        nextTurn: [{ id: 'msg-uuid-queued-2', source: { kind: 'user', rpcId: 'dsm-run-run-host-queued-other-turn' } }],
        nextStep: [],
      }
      updateQueueCalls.length = 0
      cancelCalls.length = 0
      let resolveOtherTurnPrompt
      const otherTurnPromptReady = new Promise((r) => { resolveOtherTurnPrompt = r })
      onPromptHook = (req) => {
        if (req.requestId === 'dsm-run-run-host-queued-other-turn') resolveOtherTurnPrompt()
      }
      const otherTurnAc = new AbortController()
      const otherTurnPromise = bridge.dispatchHostRun(
        { runId: 'run-host-queued-other-turn', dshSessionId: 'sess-host-1', prompt: 'queued behind interactive turn' },
        { signal: otherTurnAc.signal, killGraceMs: 250 },
      )
      await otherTurnPromptReady
      onPromptHook = null
      emit('session/event', session, {
        type: 'user/message',
        seq: 11,
        time: Date.now(),
        data: { source: { kind: 'user', rpcId: 'interactive-turn-1' } },
      })
      emit('session/event', session, {
        type: 'turn/start',
        seq: 12,
        time: Date.now(),
        data: {},
      })
      otherTurnAc.abort()
      const otherTurnRes = await otherTurnPromise
      assert.equal(otherTurnRes.cancelled, true)
      assert.deepEqual(updateQueueCalls, [{
        sessionId: 'sess-host-1',
        itemId: 'msg-uuid-queued-2',
        action: { kind: 'remove' },
      }], 'interactive events for another rpcId must not skip queued inbox removal')
      assert.equal(cancelCalls.length, 0, 'cancelling after unrelated interactive turn events must not call controller.cancel')

      agent.whenIdle = prevWhenIdle
      delete agent.inbox

      // (b) turn/end error must report exitCode=1 rather than fake success.
      nextTurnKind = 'error'
      const errRes = await bridge.dispatchHostRun({
        runId: 'run-host-err',
        dshSessionId: 'sess-host-1',
        prompt: 'trigger failure',
      })
      assert.equal(errRes.exitCode, 1)
      assert.equal(errRes.finalReason, 'host_session_error')

      // (b2) Unrecoverable resolveAgent failures must classify into structured finalReason values.
      const corruptRes = await bridge.dispatchHostRun({
        runId: 'run-host-corrupt',
        dshSessionId: 'sess-host-corrupt',
        prompt: 'resume corrupt session',
      })
      assert.equal(corruptRes.exitCode, 1)
      assert.equal(corruptRes.finalReason, 'host_session_corrupt')

      const missingRes = await bridge.dispatchHostRun({
        runId: 'run-host-missing',
        dshSessionId: 'sess-host-missing',
        prompt: 'resume missing session',
      })
      assert.equal(missingRes.exitCode, 1)
      assert.equal(missingRes.finalReason, 'host_session_not_found')

      // (c) Pre-aborted signal must resolve immediately without sending execute.
      const preAc = new AbortController()
      preAc.abort()
      const preAborted = await bridge.dispatchHostRun(
        { runId: 'run-host-pre-abort', dshSessionId: 'sess-host-1', prompt: 'never sent' },
        { signal: preAc.signal },
      )
      assert.equal(preAborted.cancelled, true)
      assert.equal(promptCalls.some((c) => c.requestId === 'dsm-run-run-host-pre-abort'), false)

      // (d) Clock-skew immunity: local clock 4 min ahead of server with leaseTtlMs=120s must NOT falsely expire.
      let skewedLeaseLost = false
      const skewedMonitor = createLeaseMonitor({
        initialLeaseExpiresAt: Date.now() - 120_000,
        initialLeaseTtlMs: 120_000,
        heartbeatIntervalMs: 500,
        sendHeartbeat: async () => ({ leaseExpiresAt: Date.now() - 120_000, leaseTtlMs: 120_000, cancel: false }),
        onCancel: () => undefined,
        onLeaseLost: () => { skewedLeaseLost = true },
      })
      await new Promise((r) => setTimeout(r, 250))
      skewedMonitor.stop()
      assert.equal(skewedLeaseLost, false, 'monotonic leaseTtlMs monitor must survive +/-4m wall-clock skew')

      // (e) SSE disconnect while run pending settles cleanly as host_runner_disconnected.
      agent.whenIdle = () => new Promise(() => undefined)
      const disconnectPromise = bridge.dispatchHostRun(
        { runId: 'run-host-disc', dshSessionId: 'sess-host-1', prompt: 'hang until disconnect' },
        { killGraceMs: 250 },
      )
      await new Promise((r) => setTimeout(r, 80))
      await runner.cleanup()
      const discRes = await Promise.race([
        disconnectPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('dispatchHostRun hung after SSE disconnect')), 2_000)),
      ])
      assert.equal(discRes.finalReason, 'host_runner_disconnected')
      console.log('✓ hostSessionRunner + UserControlBridge verified (mode=queue, DLP, drain, turn/end error, preset restore, pre-abort, clock-skew, SSE disconnect)')
    } finally {
      await runner.cleanup().catch(() => undefined)
      await bridge.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Issues #3/#9/#13: unified device executor verifies signedDesiredState, runs real upstream headless CLI with per-run gatewayKey, and resumes multi-turn dshSessionId', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-device-exec-e2e-'))
    const dshBin = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'cli', 'lib', 'bin.js')
    const capturedRequests = []

    // Real OpenAI-compatible HTTP stub supporting both streaming SSE and non-streaming JSON.
    const llmStub = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        capturedRequests.push(parsed)
        const messagesText = JSON.stringify(parsed.messages ?? [])
        const replyText = messagesText.includes('Repeat the codeword from turn 1')
          ? 'TURN2_MARKER_BETA'
          : messagesText.includes('REMEMBER_CODEWORD_COBALT_42')
            ? 'TURN1_MARKER_ALPHA'
            : 'AUX_OK'
        if (parsed.stream === true) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
          })
          const c1 = {
            id: `chatcmpl-${String(capturedRequests.length)}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: parsed.model ?? 'deepseek-chat',
            choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
          }
          const c2 = {
            id: `chatcmpl-${String(capturedRequests.length)}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: parsed.model ?? 'deepseek-chat',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
          }
          res.write(`data: ${JSON.stringify(c1)}\n\n`)
          res.write(`data: ${JSON.stringify(c2)}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: `chatcmpl-${String(capturedRequests.length)}`,
          object: 'chat.completion',
          model: parsed.model ?? 'deepseek-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }))
      })
    })
    await new Promise((ok) => llmStub.listen(0, '127.0.0.1', ok))
    const llmUrl = `http://127.0.0.1:${String(llmStub.address().port)}/v1`

    let db
    let app
    try {
      const cfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: 'd'.repeat(48),
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_TENANT_ID: 'dev-exec-org',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_UPSTREAM_URL: llmUrl,
        DSMATRIX_UPSTREAM_KEY: 'sk-upstream-dev-exec',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-dev-exec',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
      })
      db = await openDb('sqlite:' + join(work, 'server.sqlite'))
      app = await createApp({ config: cfg, db })
      const base = await app.listen()
      cfg.publicUrl = base

      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-dev-exec' })
      assert.equal(boot.status, 200)
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')

      const aliceRes = await reqJson(base, 'POST', '/admin/api/users', {
        name: 'Alice',
        email: 'alice@dsmatrix.example',
        role: 'member',
      }, { cookie: adminCookie })
      assert.ok(aliceRes.status === 200 || aliceRes.status === 201)
      const aliceId = aliceRes.json.id

      // Add model & profile bound to tenant so run-scoped DesiredState routes to `/llm/v1`.
      const modelRes = await reqJson(base, 'PUT', '/admin/api/catalog/models/deepseek-chat', {
        name: 'DeepSeek Chat',
        upstreamId: 'default',
        upstreamModel: 'deepseek-chat',
      }, { cookie: adminCookie })
      assert.ok(modelRes.status === 200 || modelRes.status === 201, `model catalog put failed: ${modelRes.text}`)
      const profRes = await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'Device Exec Profile',
        spec: {
          models: {
            providers: {
              corp: {
                api: 'openai-completions',
                baseURL: `${base}/llm/v1`,
                credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                models: [{ id: 'deepseek-chat' }],
              },
            },
            default: { provider: 'corp', model: 'deepseek-chat' },
          },
          skills: [
            {
              name: 'corp-skill',
              files: { 'SKILL.md': '# Corp Skill\n' },
            },
          ],
        },
      }, { cookie: adminCookie })
      assert.ok(profRes.status === 200 || profRes.status === 201)
      await reqJson(base, 'POST', '/admin/api/bindings', {
        profileId: profRes.json.id,
        targetType: 'tenant',
      }, { cookie: adminCookie })

      // Enroll a real device for Alice and enable autonomous execution.
      const kp = generateKeyPairSync('ed25519')
      const pubB64 = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
      const bootTok = await app.auth.issueWorkspaceBootstrapToken(aliceId, 'ws-dev-exec')
      const consumed = await app.auth.consumeWorkspaceBootstrapToken(bootTok, 'ws-dev-exec')
      const enrolled = await reqJson(base, 'POST', API.devices, {
        publicKey: pubB64,
        platform: process.platform,
        arch: process.arch,
        clientVersion: '2.5.0',
        hostname: 'alice-dev-exec',
        deviceKind: 'desktop',
      }, { authorization: `Bearer ${consumed.accessToken}` })
      assert.ok(enrolled.status === 200 || enrolled.status === 201, `device enroll failed: ${enrolled.text}`)
      const deviceId = enrolled.json.deviceId
      await db.run('UPDATE devices SET remote_dispatch_enabled = 1 WHERE tenant_id = $1 AND id = $2', ['dev-exec-org', deviceId])

      const orgKeys = await app.store.publicKeys()
      const aliceClient = new UserSessionClient({
        state: {
          serverUrl: base,
          organizationId: 'dev-exec-org',
          organizationName: '迪思矩阵科技有限公司',
          deviceId,
          deviceKind: 'desktop',
          keys: orgKeys,
          user: { id: aliceId, name: 'Alice', email: 'alice@dsmatrix.example' },
          refreshToken: consumed.refreshToken,
          privateKeyPem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          publicKeyDerBase64: pubB64,
        },
        accessToken: consumed.accessToken,
        accessExpiresInSeconds: 3600,
      })

      const deviceDshHome = join(work, 'device-dsh-home')
      const deviceWorkDir = join(work, 'device-workspace')
      const deviceRunRoot = join(work, 'device-runs')
      const deviceCacheDir = join(work, 'device-cache')
      mkdirSync(deviceDshHome, { recursive: true })
      mkdirSync(deviceWorkDir, { recursive: true })

      const builtinPlugins = {
        workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
        enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
      }
      const callbacks = {
        heartbeat: (runId, leaseToken, body) => aliceClient.heartbeatDeviceRun(runId, leaseToken, body),
        postEvents: (runId, leaseToken, body) => aliceClient.postDeviceRunEvents(runId, leaseToken, body),
        uploadArtifact: (runId, leaseToken, relPath, buf, mimeType) => aliceClient.uploadDeviceRunArtifact(runId, leaseToken, relPath, buf, mimeType),
        complete: (runId, leaseToken, body) => aliceClient.completeDeviceRun(runId, leaseToken, body),
        fetchSkillBundle: (sha256) => aliceClient.fetchSkillBundle(sha256),
      }

      // Verify UserSessionClient.fetchSkillBundle unwraps `{ sha256, files }` from real server and rejects bad digests/tampered payloads.
      const { state: aliceDesiredState } = await aliceClient.fetchDesiredState()
      const bundledSkill = (aliceDesiredState.skills ?? []).find((s) => s.bundle?.sha256)
      assert.ok(bundledSkill?.bundle?.sha256, 'protocol >= 10 desiredState must include content-addressed skill bundle')
      const fetchedSkillFiles = await aliceClient.fetchSkillBundle(bundledSkill.bundle.sha256)
      assert.equal(fetchedSkillFiles['SKILL.md'], '# Corp Skill\n', 'UserSessionClient.fetchSkillBundle must unwrap and verify skill files')
      await assert.rejects(() => aliceClient.fetchSkillBundle('not-a-sha256'), /Invalid skill bundle digest/u)
      const badDigestClient = new UserSessionClient({
        state: aliceClient.currentState(),
        accessToken: await aliceClient.ensureAccessToken(),
        accessExpiresInSeconds: 3600,
        fetchImpl: async () => new Response(JSON.stringify({ sha256: bundledSkill.bundle.sha256, files: { 'SKILL.md': '# Tampered\n' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      })
      await assert.rejects(() => badDigestClient.fetchSkillBundle(bundledSkill.bundle.sha256), /digest mismatch/u)

      // (a) Tampered signedDesiredState must fail closed BEFORE spawning upstream CLI (#9).
      const runTamperCreate = await aliceClient.createRun({
        targetDeviceId: deviceId,
        prompt: 'should never run',
        permissionMode: 'read-only',
      })
      const { run: leasedTamper } = await aliceClient.pollDeviceRun()
      assert.equal(leasedTamper?.runId, runTamperCreate.id)
      const tamperedRun = {
        ...leasedTamper,
        signedDesiredState: {
          ...leasedTamper.signedDesiredState,
          payload: {
            ...leasedTamper.signedDesiredState.payload,
            revision: leasedTamper.signedDesiredState.payload.revision + 999,
          },
        },
      }
      const tamperResult = await executeDeviceLeasedRun({
        run: tamperedRun,
        deviceId,
        serverUrl: base,
        trustedKeys: orgKeys,
        deviceDshHome,
        workDir: deviceWorkDir,
        runRoot: deviceRunRoot,
        skillCacheDir: deviceCacheDir,
        dshBin,
        builtinPlugins,
        callbacks,
      })
      assert.equal(tamperResult.mode, 'rejected')
      assert.equal(tamperResult.finalReason, 'desired_state_signature_invalid')
      assert.equal(capturedRequests.length, 0, 'tampered signedDesiredState must never invoke model')

      // (b) Turn 1: real upstream `dsh --profile headless` executes with per-run gatewayKey, attributes usage to run_id,
      //     persists session JSONL in `<deviceDshHome>/sessions`, and auto-registers session_catalog (#3, #9, #13).
      const run1Create = await aliceClient.createRun({
        targetDeviceId: deviceId,
        prompt: 'REMEMBER_CODEWORD_COBALT_42',
        permissionMode: 'read-only',
      })
      const { run: leased1 } = await aliceClient.pollDeviceRun()
      assert.equal(leased1?.runId, run1Create.id)
      const res1 = await executeDeviceLeasedRun({
        run: leased1,
        deviceId,
        serverUrl: base,
        trustedKeys: orgKeys,
        deviceDshHome,
        workDir: deviceWorkDir,
        runRoot: deviceRunRoot,
        skillCacheDir: deviceCacheDir,
        dshBin,
        builtinPlugins,
        callbacks,
      })
      assert.equal(res1.exitCode, 0, `Turn 1 real headless CLI failed: ${JSON.stringify(res1)}`)
      assert.ok(typeof res1.dshSessionId === 'string' && res1.dshSessionId.length > 0, 'Turn 1 must capture real dshSessionId')
      const reqCountAfterTurn1 = capturedRequests.length
      assert.ok(reqCountAfterTurn1 >= 1, 'Turn 1 must call local model stub via per-run gatewayKey')
      await app.metering.flush()
      const gwRow = await db.get('SELECT run_id FROM gateway_requests WHERE tenant_id = $1 AND run_id = $2', ['dev-exec-org', run1Create.id])
      assert.equal(gwRow?.run_id, run1Create.id, 'gateway usage must be attributed to per-run run_id (#9)')
      const sessRow = await db.get('SELECT dsh_session_id, preset FROM session_catalog WHERE tenant_id = $1 AND device_id = $2 AND dsh_session_id = $3', ['dev-exec-org', deviceId, res1.dshSessionId])
      assert.equal(sessRow?.dsh_session_id, res1.dshSessionId, 'completed device run must register dshSessionId in session_catalog (#13)')
      assert.equal(sessRow?.preset, null)

      // (c) Turn 2: pass Turn 1's dshSessionId -> real upstream headless CLI resumes Turn 1 session via --session-id (#13).
      const run2Create = await aliceClient.createRun({
        targetDeviceId: deviceId,
        prompt: 'Repeat the codeword from turn 1',
        dshSessionId: res1.dshSessionId,
        permissionMode: 'read-only',
      })
      const { run: leased2 } = await aliceClient.pollDeviceRun()
      assert.equal(leased2?.runId, run2Create.id)
      assert.equal(leased2?.dshSessionId, res1.dshSessionId)
      assert.equal(leased2?.sessionPreset, null)
      const res2 = await executeDeviceLeasedRun({
        run: leased2,
        deviceId,
        serverUrl: base,
        trustedKeys: orgKeys,
        deviceDshHome,
        workDir: deviceWorkDir,
        runRoot: deviceRunRoot,
        skillCacheDir: deviceCacheDir,
        dshBin,
        builtinPlugins,
        callbacks,
      })
      assert.equal(res2.exitCode, 0, `Turn 2 real headless CLI resume failed: ${JSON.stringify(res2)}`)
      const turn2Requests = capturedRequests.slice(reqCountAfterTurn1)
      assert.ok(turn2Requests.length >= 1, 'Turn 2 must call local model stub')
      const turn2ChatReq = turn2Requests.find((r) => JSON.stringify(r.messages ?? []).includes('Repeat the codeword from turn 1'))
      assert.ok(turn2ChatReq !== undefined, 'Turn 2 must send Turn 2 user prompt to model')
      const turn2PayloadText = JSON.stringify(turn2ChatReq.messages ?? [])
      assert.ok(turn2PayloadText.includes('REMEMBER_CODEWORD_COBALT_42'), `Turn 2 model request must include Turn 1 user context: ${turn2PayloadText}`)
      assert.ok(turn2PayloadText.includes('TURN1_MARKER_ALPHA'), `Turn 2 model request must include Turn 1 assistant context: ${turn2PayloadText}`)
      console.log(`✓ Issues #3/#9/#13 verified: fail-closed desiredState, real headless CLI per-run gatewayKey attribution, and multi-turn --session-id (${res1.dshSessionId}) resume`)
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      llmStub.closeAllConnections?.()
      await new Promise((ok) => llmStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('rebaseDesiredStateServerOrigin rewrites management server URLs to container-reachable internal origin without touching external providers', () => {
    const original = {
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 12,
      issuedAt: '2026-12-28T00:00:00Z',
      organization: { id: 'default', name: '迪思矩阵科技有限公司' },
      models: {
        providers: {
          'org-gateway': {
            api: 'openai-completions',
            baseURL: 'http://127.0.0.1:18080/llm/v1',
            credential: 'DSMATRIX_ORG_GATEWAY_KEY',
            models: [{ id: 'deepseek-chat' }],
          },
          external: {
            api: 'openai-completions',
            baseURL: 'https://api.deepseek.com/v1',
            credential: 'EXTERNAL_KEY',
            models: [{ id: 'deepseek-reasoner' }],
          },
        },
        default: { provider: 'org-gateway', model: 'deepseek-chat' },
      },
      mcp: [
        { name: 'crm', transport: 'streamable-http', url: 'http://127.0.0.1:18080/mcp/crm' },
        { name: 'ext-mcp', transport: 'streamable-http', url: 'https://mcp.example.com/sse' },
      ],
      plugins: {
        indexes: ['http://127.0.0.1:18080/v1/market/u1.sig/index.json', 'https://dsh-market-pro.com/index.json'],
        registry: 'http://127.0.0.1:18080/v1/market/u1.sig/registry/',
        fallbackRegistries: ['https://registry.npmjs.org/'],
      },
      knowledge: {
        enabled: true,
        serverUrl: 'http://127.0.0.1:18080',
        credential: 'DSMATRIX_KB_TOKEN',
        spaces: [],
      },
      telemetry: {
        enabled: true,
        endpoint: 'http://127.0.0.1:18080/v1/runner/runs/run_1/events',
      },
    }

    const rebased = rebaseDesiredStateServerOrigin(
      original,
      'http://host.docker.internal:18080',
      'http://127.0.0.1:18080/app/ws_test/',
    )
    assert.equal(rebased.models.providers['org-gateway'].baseURL, 'http://host.docker.internal:18080/llm/v1')
    assert.equal(rebased.models.providers.external.baseURL, 'https://api.deepseek.com/v1')
    assert.equal(rebased.mcp[0].url, 'http://host.docker.internal:18080/mcp/crm')
    assert.equal(rebased.mcp[1].url, 'https://mcp.example.com/sse')
    assert.equal(rebased.plugins.indexes[0], 'http://host.docker.internal:18080/v1/market/u1.sig/index.json')
    assert.equal(rebased.plugins.indexes[1], 'https://dsh-market-pro.com/index.json')
    assert.equal(rebased.plugins.registry, 'http://host.docker.internal:18080/v1/market/u1.sig/registry/')
    assert.equal(rebased.plugins.fallbackRegistries[0], 'https://registry.npmjs.org/')
    assert.equal(rebased.knowledge.serverUrl, 'http://host.docker.internal:18080')
    assert.equal(rebased.telemetry.endpoint, 'http://host.docker.internal:18080/v1/runner/runs/run_1/events')
    // Must not mutate input object.
    assert.equal(original.models.providers['org-gateway'].baseURL, 'http://127.0.0.1:18080/llm/v1')
    // Same origin returns original object directly.
    const same = rebaseDesiredStateServerOrigin(original, 'http://127.0.0.1:18080', 'http://127.0.0.1:18080/app/ws_test/')
    assert.equal(same, original)

    // Origin detection without publicUrlHint/knowledge/telemetry/updates/models:
    // 1. Proxied /mcp/ entry carrying ${credential:DSMATRIX_...} header.
    const mcpOnly = {
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 13,
      issuedAt: '2026-12-28T00:00:00Z',
      organization: { id: 'default', name: '迪思矩阵科技有限公司' },
      mcp: [
        {
          name: 'crm',
          transport: 'streamable-http',
          url: 'https://mgmt.example.com/mcp/crm',
          headers: { Authorization: 'Bearer ${credential:DSMATRIX_MCP_CRM}' },
        },
        {
          name: 'ext',
          transport: 'streamable-http',
          url: 'https://mcp.example.com/mcp/ext',
        },
      ],
    }
    const rebasedMcpOnly = rebaseDesiredStateServerOrigin(mcpOnly, 'http://host.docker.internal:18080')
    assert.equal(rebasedMcpOnly.mcp[0].url, 'http://host.docker.internal:18080/mcp/crm')
    assert.equal(rebasedMcpOnly.mcp[1].url, 'https://mcp.example.com/mcp/ext')

    // 2. Hosted /v1/market/<sig>/registry/ entry without indexes.
    const registryOnly = {
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 14,
      issuedAt: '2026-12-28T00:00:00Z',
      organization: { id: 'default', name: '迪思矩阵科技有限公司' },
      plugins: {
        registry: 'https://mgmt.example.com/v1/market/u1.sig/registry/',
        fallbackRegistries: ['https://registry.npmjs.org/'],
      },
    }
    const rebasedRegistryOnly = rebaseDesiredStateServerOrigin(registryOnly, 'http://host.docker.internal:18080')
    assert.equal(rebasedRegistryOnly.plugins.registry, 'http://host.docker.internal:18080/v1/market/u1.sig/registry/')
    assert.equal(rebasedRegistryOnly.plugins.fallbackRegistries[0], 'https://registry.npmjs.org/')

    // 3. Unrelated loopback services on other ports must NOT be misclassified as the management server.
    const mixedLoopback = {
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 15,
      issuedAt: '2026-12-28T00:00:00Z',
      organization: { id: 'default', name: '迪思矩阵科技有限公司' },
      models: {
        providers: {
          'local-llm': {
            api: 'openai-completions',
            baseURL: 'http://127.0.0.1:4000/llm/v1',
            credential: 'LOCAL_OLLAMA_KEY',
            models: [{ id: 'local-model' }],
          },
          'same-port-llm': {
            api: 'openai-completions',
            baseURL: 'http://127.0.0.1:18080/llm/v1',
            models: [{ id: 'same-port-model' }],
          },
        },
        default: { provider: 'same-port-llm', model: 'same-port-model' },
      },
      mcp: [
        { name: 'sidecar-mcp', transport: 'streamable-http', url: 'http://127.0.0.1:9000/mcp/tools' },
        { name: 'same-port-mcp', transport: 'streamable-http', url: 'http://127.0.0.1:18080/mcp/crm' },
      ],
    }
    const rebasedMixedLoopback = rebaseDesiredStateServerOrigin(mixedLoopback, 'http://host.docker.internal:18080')
    assert.equal(rebasedMixedLoopback.models.providers['local-llm'].baseURL, 'http://127.0.0.1:4000/llm/v1')
    assert.equal(rebasedMixedLoopback.models.providers['same-port-llm'].baseURL, 'http://host.docker.internal:18080/llm/v1')
    assert.equal(rebasedMixedLoopback.mcp[0].url, 'http://127.0.0.1:9000/mcp/tools')
    assert.equal(rebasedMixedLoopback.mcp[1].url, 'http://host.docker.internal:18080/mcp/crm')
  })

  test('resolveRecordedSessionCwd migrates legacy /home/dsmatrix session headers with symlink fence protection', () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-recorded-cwd-'))
    try {
      const sessionsRoot = join(work, 'sessions')
      const userHome = join(work, 'home')
      const outside = join(work, 'outside')
      mkdirSync(sessionsRoot, { recursive: true })
      mkdirSync(userHome, { recursive: true })
      mkdirSync(outside, { recursive: true })
      symlinkSync(outside, join(userHome, 'bad-link'), process.platform === 'win32' ? 'junction' : 'dir')

      writeFileSync(
        join(sessionsRoot, 'sess-legacy-1.jsonl'),
        JSON.stringify({ type: 'session', id: 'sess-legacy-1', cwd: '/home/dsmatrix/测试' }) + '\n',
      )
      writeFileSync(
        join(sessionsRoot, 'sess-escape-1.jsonl'),
        JSON.stringify({ type: 'session', id: 'sess-escape-1', cwd: '/home/dsmatrix/bad-link/sub' }) + '\n',
      )

      // Without migration config, missing legacy path returns undefined.
      assert.equal(resolveRecordedSessionCwd(sessionsRoot, 'sess-legacy-1'), undefined)

      // With migration config, legacy path remaps and creates persistent directory.
      const migration = { legacyHomeDir: '/home/dsmatrix', userHomeDir: userHome }
      const resolved = resolveRecordedSessionCwd(sessionsRoot, 'sess-legacy-1', migration)
      const realUserHome = realpathSync.native(userHome)
      assert.equal(resolved, join(realUserHome, '测试'))
      assert.equal(existsSync(join(realUserHome, '测试')), true)

      // Symlink escape returns undefined and does not create directories outside userHome.
      assert.equal(resolveRecordedSessionCwd(sessionsRoot, 'sess-escape-1', migration), undefined)
      assert.equal(existsSync(join(outside, 'sub')), false)
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('materializeRunInputAttachments + hostSessionRunner multimodal image blocks and MODEL_DOES_NOT_SUPPORT_IMAGES fallback', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-runner-img-'))
    const workDir = join(work, 'ws')
    const outsideDir = join(work, 'outside')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=', 'base64')
    const pngSha = createHash('sha256').update(pngBytes).digest('hex')
    const outsideImg = join(outsideDir, 'secret.png')
    writeFileSync(outsideImg, pngBytes)

    let runner
    let bridge
    try {
      const items = await materializeRunInputAttachments({
        runId: 'run_img_1',
        workDir,
        attachments: [{ id: 'ria_1', fileName: '../evil.png', mimeType: 'image/png', sha256: pngSha, sizeBytes: pngBytes.length }],
        download: async () => pngBytes,
      })
      assert.equal(items.length, 1)
      assert.ok(items[0].relPath.startsWith('.im-attachments/run_img_1/'))
      assert.equal(existsSync(items[0].absPath), true)
      const annotated = appendInputAttachmentsToPrompt('描述图片', items)
      assert.ok(annotated.includes(items[0].relPath))
      assert.ok(annotated.includes('read_image'))

      await assert.rejects(() => materializeRunInputAttachments({
        runId: 'run_img_bad',
        workDir,
        attachments: [{ id: 'ria_bad', fileName: 'a.png', mimeType: 'image/png', sha256: pngSha, sizeBytes: pngBytes.length }],
        download: async () => Buffer.from('tampered'),
      }), /sha256_mismatch/u)

      await assert.rejects(() => materializeRunInputAttachments({
        runId: '../escape',
        workDir,
        attachments: [{ id: 'ria_esc', fileName: 'a.png', mimeType: 'image/png', sha256: pngSha, sizeBytes: pngBytes.length }],
        download: async () => pngBytes,
      }), /unsafe_run_id/u)

      bridge = await startUserControlBridge({
        socketDir: join(work, 'bridge'),
        backend: {
          getStatus: async () => ({ ok: true }),
          getSkills: async () => ({ ok: true, skills: [] }),
          setSkillSubscription: async () => ({ saved: true }),
          getMcps: async () => ({ ok: true, mcps: [] }),
          setMcpSubscription: async () => ({ saved: true }),
          getPlugins: async () => ({ ok: true, plugins: [] }),
          getQuotas: async () => ({ ok: true, quotas: [] }),
          getAccount: async () => ({ ok: true, account: null }),
          revokeDevice: async () => ({ ok: true }),
          changePassword: async () => ({ ok: true }),
          getPreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          updatePreferences: async () => ({ manualPlugins: [], defaultModel: null, uiPrefs: {}, updatedAt: null }),
          listSessions: async () => ({ sessions: [] }),
          syncSessions: async () => ({ ok: true, synced: 0 }),
          syncPersonalSchedules: async () => ({ ok: true, synced: 0, disableExternalIds: [] }),
          syncNow: async () => ({ ok: true }),
          enterpriseAction: async () => ({ ok: true }),
        },
      })

      const listeners = new Map()
      const emit = (event, ...args) => {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
      }
      const promptCalls = []
      let failFirstWithUnsupported = false
      const session = { id: 'sess-img-1', seq: 1, header: { version: 2, cwd: workDir } }
      const agent = {
        id: 'sess-img-1',
        status: 'idle',
        session,
        whenIdle: async () => {
          await new Promise((r) => setTimeout(r, 20))
          emit('session/event', session, { type: 'turn/end', seq: 2, time: Date.now(), data: { reason: { kind: 'completed' } } })
        },
      }
      const ctx = {
        get: (k) => (k === 'sessionController' ? {
          resolveAgent: async () => ({ agent }),
          prompt: async (req) => {
            promptCalls.push(req)
            if (failFirstWithUnsupported) {
              failFirstWithUnsupported = false
              throw Object.assign(new Error('attachment invalid'), { code: 'session/attachment-invalid', detail: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } })
            }
            return { accepted: true }
          },
          cancel: () => undefined,
        } : undefined),
        on: (event, fn) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          return () => {
            const cur = listeners.get(event)
            if (cur) listeners.set(event, cur.filter((x) => x !== fn))
          }
        },
      }

      runner = attachHostSessionRunnerModule(ctx, {
        enabled: true,
        workDir,
        bridgeSocket: bridge.socketEndpoint,
        bridgeToken: bridge.token,
      })
      const deadline = Date.now() + 3_000
      while (!bridge.hasHostSessionRunner() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(bridge.hasHostSessionRunner(), true)

      const res1 = await bridge.dispatchHostRun({
        runId: 'run-img-ok',
        dshSessionId: 'sess-img-1',
        prompt: annotated,
        inputImages: [
          { fileName: 'ok.png', mimeType: 'image/png', filePath: items[0].absPath },
          { fileName: 'secret.png', mimeType: 'image/png', filePath: outsideImg },
        ],
      })
      assert.equal(res1.exitCode, 0)
      assert.equal(promptCalls.length, 1)
      assert.equal(promptCalls[0].content.length, 2, 'must send text + in-workspace image and drop outside image')
      assert.equal(promptCalls[0].content[0].type, 'text')
      assert.equal(promptCalls[0].content[1].type, 'image')
      assert.equal(promptCalls[0].content[1].mediaType, 'image/png')
      assert.equal(promptCalls[0].content[1].data, pngBytes.toString('base64'))

      failFirstWithUnsupported = true
      const res2 = await bridge.dispatchHostRun({
        runId: 'run-img-fallback',
        dshSessionId: 'sess-img-1',
        prompt: annotated,
        inputImages: [{ fileName: 'ok.png', mimeType: 'image/png', filePath: items[0].absPath }],
      })
      assert.equal(res2.exitCode, 0)
      assert.equal(promptCalls.length, 3)
      assert.equal(promptCalls[2].content.length, 1)
      assert.equal(promptCalls[2].content[0].type, 'text')
      assert.ok(promptCalls[2].content[0].text.includes('不支持原生图片视觉输入'))
    } finally {
      await runner?.cleanup().catch(() => undefined)
      await bridge?.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
