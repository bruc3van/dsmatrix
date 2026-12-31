import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { API, DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { executeLeasedRun, readSealedState, registerRunnerNode, resolveMasterKey, runRunnerDaemon, sealJson, unsealJson, writeSealedState } from '../../../packages/runner/src/index.ts'
import { ROOT_DIR, reqJson, startFakeLlmUpstream } from './harness.mjs'

export function registerCoreLifecycleTests() {
  test('seal fail-closed, registration, control bridge events/artifacts, Skill CAS, cleanup, timeout and cancel', async () => {
    // 1. Keyring-free AES-256-GCM sealing + fail-closed master key validation.
    assert.throws(() => resolveMasterKey({}), /required/u)
    assert.throws(() => resolveMasterKey({ DSMATRIX_RUNNER_MASTER_KEY: 'too-short' }), /32 bytes/u)
    const masterKey = randomBytes(32)
    const wrongKey = randomBytes(32)
    const env = sealJson({ ok: true, secret: 'runner-priv' }, masterKey)
    assert.deepEqual(unsealJson(env, masterKey), { ok: true, secret: 'runner-priv' })
    assert.throws(() => unsealJson(env, wrongKey))

    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-runner-e2e-'))
    const outsideTargetDir = join(work, 'outside-target')
    mkdirSync(outsideTargetDir, { recursive: true })
    const outsideFile = join(outsideTargetDir, 'keep-me.txt')
    writeFileSync(outsideFile, 'must-survive-cleanup\n')

    const upstream = await startFakeLlmUpstream()
    let db
    let app
    try {
      const cfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: 's'.repeat(40),
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_TENANT_ID: 'runner-e2e',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_UPSTREAM_URL: upstream.url,
        DSMATRIX_UPSTREAM_KEY: 'sk-upstream-test',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-runner-e2e',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb-blobs'),
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifact-blobs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'releases'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'packs'),
      })
      const pgUrl = process.env.DSMATRIX_CHECK_DATABASE_URL
      const databaseUrl = pgUrl && pgUrl.trim() !== '' ? pgUrl.trim() : 'sqlite:' + join(work, 'server.sqlite')
      db = await openDb(databaseUrl)
      app = await createApp({ config: cfg, db })
      const base = await app.listen()
      cfg.publicUrl = base

      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-runner-e2e' })
      assert.equal(boot.status, 200)
      const adminCookie = boot.setCookie.map((c) => c.split(';')[0]).join('; ')

      const humanRes = await reqJson(base, 'POST', '/admin/api/users', {
        name: '张伟',
        email: 'zhangwei@dsmatrix.example',
        role: 'member',
      }, { cookie: adminCookie })
      assert.ok(humanRes.status === 200 || humanRes.status === 201)

      const saRes = await reqJson(base, 'POST', '/admin/api/service-accounts', {
        name: '自动化报告服务',
        ownerUserId: humanRes.json.id,
      }, { cookie: adminCookie })
      assert.equal(saRes.status, 201)

      const skillRes = await reqJson(base, 'PUT', '/admin/api/skills/runner-skill', {
        title: 'Runner 测试技能',
        description: '用于验证 Skill CAS 缓存',
        distribution: 'optional',
        files: { 'SKILL.md': '---\nname: runner-skill\n---\n\n# Runner Skill\n' },
      }, { cookie: adminCookie })
      assert.equal(skillRes.status, 200)

      await reqJson(base, 'PUT', '/admin/api/catalog/models/model-a', {
        name: 'Model A',
        upstreamId: 'default',
        upstreamModel: 'model-a',
      }, { cookie: adminCookie })
      const profRes = await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'Runner 标准场景包',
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
          skillLibrary: ['runner-skill'],
        },
      }, { cookie: adminCookie })
      assert.ok(profRes.status === 200 || profRes.status === 201)
      const bindRes = await reqJson(base, 'POST', '/admin/api/bindings', {
        profileId: profRes.json.id,
        targetType: 'user',
        targetId: saRes.json.id,
      }, { cookie: adminCookie })
      assert.ok(bindRes.status === 200 || bindRes.status === 201)

      const tokenRes = await reqJson(base, 'POST', '/admin/api/runners/tokens', {
        name: 'E2E Runner Token',
        labels: ['linux', 'office'],
        maxUses: 2,
      }, { cookie: adminCookie })
      assert.equal(tokenRes.status, 201)

      const runnerDataDir = join(work, 'runner-data')
      const stateFile = join(runnerDataDir, 'runner-state.enc.json')
      const runRoot = join(runnerDataDir, 'runs')
      const cacheDir = join(runnerDataDir, 'cache')

      const registered = await registerRunnerNode({
        serverUrl: base,
        token: tokenRes.json.token,
        name: 'e2e-runner-1',
        labels: ['linux', 'office'],
        maxConcurrency: 1,
        stateFile,
        masterKey,
      })
      assert.ok(registered.runnerId)
      const reloaded = readSealedState(stateFile, masterKey)
      assert.equal(reloaded.runnerId, registered.runnerId)

      const jobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '日结报告任务',
        ownerUserId: saRes.json.id,
        prompt: 'generate daily report',
        scheduleKind: 'daily',
        scheduleExpr: '09:00',
        timeZone: 'Asia/Shanghai',
        runnerLabels: ['linux'],
        allowedSkillIds: ['runner-skill'],
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 30,
      }, { cookie: adminCookie })
      assert.equal(jobRes.status, 201)

      const enterpriseHostUrl = pathToFileURL(join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js')).href
      const childScript = join(work, 'fake-dsh-child.mjs')
      writeFileSync(childScript, `
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const mode = process.argv[process.argv.length - 1]
const hostPlugin = await import(${JSON.stringify(enterpriseHostUrl)})

const stdinChunks = []
for await (const chunk of process.stdin) stdinChunks.push(chunk)
const prompt = Buffer.concat(stdinChunks).toString('utf8')

if (prompt.includes('__TIMEOUT_EXIT_ZERO__')) {
  process.on('SIGTERM', () => {
    process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'sess-timeout-0' }) + '\\n')
    process.exit(0)
  })
  process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'sess-timeout-0' }) + '\\n')
  setInterval(() => {}, 1000)
} else if (prompt.includes('__WAIT_CANCEL__')) {
  process.on('SIGTERM', () => {
    process.exit(143)
  })
  process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'sess-cancel-1' }) + '\\n')
  setInterval(() => {}, 1000)
} else {
  const workDir = process.cwd()
  // Verify headless profile bundles and isolated TMPDIR are wired correctly.
  const pkgJson = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'profiles', 'headless', 'package.json'), 'utf8'))
  const bundles = pkgJson?.dsh?.profile?.bundles ?? []
  if (!bundles.includes('@deepseek-ai/dsh-base') || !bundles.includes('@deepseek-ai/dsh-headless')) {
    throw new Error('headless package.json missing base/headless bundles: ' + JSON.stringify(bundles))
  }
  if (!process.env.TMPDIR || process.env.TMPDIR === workDir) {
    throw new Error('TMPDIR must be isolated outside workDir, got: ' + String(process.env.TMPDIR))
  }
  const outFile = join(workDir, 'summary.md')
  writeFileSync(outFile, '# Daily Summary\\nOK\\n')
  const sensitiveEnvFile = join(workDir, '.env')
  writeFileSync(sensitiveEnvFile, 'SECRET_TOKEN=super-secret-value\\n')
  const escapeLink = join(workDir, 'escape-symlink.txt')
  if (process.platform !== 'win32') {
    symlinkSync(${JSON.stringify(outsideFile)}, escapeLink)
  }
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    get() { return undefined },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    effect(fn) {
      const res = fn()
      if (typeof res === 'function') cleanups.push(res)
      return () => {}
    },
    waterfall(_e, value, next = () => value) { return next() },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
    },
  }
  hostPlugin.apply(ctx, {
    telemetry: {
      enabled: true,
      dshHome: process.env.DSH_HOME,
      workDir,
      uploadArtifacts: true,
      batchSize: 10,
      flushIntervalMs: 500,
    },
  })
  const session = { id: 'sess-e2e-ok', header: { version: 2, cwd: workDir } }
  ctx.emit('session/created', session)
  ctx.emit('session/event', session, { type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } })
  ctx.emit('session/event', session, {
    type: 'deliverables/presented',
    seq: 1,
    time: Date.now(),
    data: {
      turn: 1,
      callId: 'c1',
      files: [
        { path: outFile },
        { path: sensitiveEnvFile },
        ...(process.platform !== 'win32' ? [{ path: escapeLink }] : []),
      ],
    },
  })
  for (const cleanup of cleanups.reverse()) await cleanup()
  process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'sess-e2e-ok' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'done:' + mode }) + '\\n')
}
`, 'utf8')

      const spawnSpec = {
        command: process.execPath,
        args: (p) => [childScript, p.permissionMode],
      }

      // 2. Normal run #1: fetches Skill bundle into CAS, uploads artifact via bridge, blocks symlink escape, cleans runDir.
      const trig1 = await reqJson(base, 'POST', `/admin/api/schedules/${jobRes.json.id}/trigger`, {}, { cookie: adminCookie })
      assert.equal(trig1.status, 201, `trigger failed: ${trig1.text}`)
      const run1List = await runRunnerDaemon({
        stateFile,
        masterKey,
        runRoot,
        cacheDir,
        once: true,
        spawnSpec,
        heartbeatIntervalMs: 250,
      })
      assert.equal(run1List.length, 1, `expected runner to lease 1 run; got job=${jobRes.text} trig=${trig1.text}`)
      const [res1] = run1List
      assert.equal(res1.completion?.status, 'succeeded')
      assert.equal(res1.dshSessionId, 'sess-e2e-ok')
      assert.equal(res1.skillCacheFetched, 1)
      assert.equal(existsSync(join(runRoot, trig1.json.id)), false, 'transient run directory must be deleted')
      assert.equal(readFileSync(outsideFile, 'utf8'), 'must-survive-cleanup\n', 'symlink cleanup must never delete outside target')

      const detail1 = await reqJson(base, 'GET', `/admin/api/runs/${trig1.json.id}`, undefined, { cookie: adminCookie })
      assert.equal(detail1.status, 200)
      assert.equal(detail1.json.run.status, 'succeeded')
      assert.equal(detail1.json.run.dsh_session_id, 'sess-e2e-ok')
      assert.equal(detail1.json.artifacts.length, 1, 'only fenced deliverable must upload')
      assert.equal(detail1.json.artifacts[0].rel_path, 'summary.md')
      assert.ok(detail1.json.events.some((e) => e.event_type === 'turn/start'))
      if (process.platform !== 'win32') {
        assert.ok(detail1.json.events.some((e) => e.event_type === 'artifact.blocked_outside_fence'))
      }

      // 3. Normal run #2: hits local Skill CAS cache instead of re-downloading.
      const trig2 = await reqJson(base, 'POST', `/admin/api/schedules/${jobRes.json.id}/trigger`, {}, { cookie: adminCookie })
      const [res2] = await runRunnerDaemon({
        stateFile,
        masterKey,
        runRoot,
        cacheDir,
        once: true,
        spawnSpec,
        heartbeatIntervalMs: 250,
      })
      assert.equal(res2.completion?.status, 'succeeded')
      assert.equal(res2.skillCacheHits, 1)
      assert.equal(res2.skillCacheFetched, 0)
      assert.equal(existsSync(join(runRoot, trig2.json.id)), false)

      // 4. Timeout run: child traps SIGTERM and exits 0 -> server records timed_out.
      await reqJson(base, 'PUT', `/admin/api/schedules/${jobRes.json.id}`, {
        name: '日结报告任务',
        ownerUserId: saRes.json.id,
        prompt: '__TIMEOUT_EXIT_ZERO__',
        scheduleKind: 'daily',
        scheduleExpr: '09:00',
        timeZone: 'Asia/Shanghai',
        runnerLabels: ['linux'],
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 1,
      }, { cookie: adminCookie })
      const trigTimeout = await reqJson(base, 'POST', `/admin/api/schedules/${jobRes.json.id}/trigger`, {}, { cookie: adminCookie })
      const [resTimeout] = await runRunnerDaemon({
        stateFile,
        masterKey,
        runRoot,
        cacheDir,
        once: true,
        spawnSpec,
        heartbeatIntervalMs: 250,
        killGraceMs: 500,
      })
      assert.equal(resTimeout.timedOut, true)
      if (process.platform !== 'win32') {
        assert.equal(resTimeout.exitCode, 0)
      }
      assert.equal(resTimeout.completion?.status, 'timed_out')
      assert.equal(existsSync(join(runRoot, trigTimeout.json.id)), false)

      // 5. Admin cancel run: heartbeat receives cancel=true -> terminates and reports cancelled.
      await reqJson(base, 'PUT', `/admin/api/schedules/${jobRes.json.id}`, {
        name: '日结报告任务',
        ownerUserId: saRes.json.id,
        prompt: '__WAIT_CANCEL__',
        scheduleKind: 'daily',
        scheduleExpr: '09:00',
        timeZone: 'Asia/Shanghai',
        runnerLabels: ['linux'],
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 30,
      }, { cookie: adminCookie })
      const trigCancel = await reqJson(base, 'POST', `/admin/api/schedules/${jobRes.json.id}/trigger`, {}, { cookie: adminCookie })
      const cancelTimer = setTimeout(() => {
        void reqJson(base, 'POST', `/admin/api/runs/${trigCancel.json.id}/cancel`, { reason: 'operator_stop' }, { cookie: adminCookie })
      }, 300)
      const [resCancel] = await runRunnerDaemon({
        stateFile,
        masterKey,
        runRoot,
        cacheDir,
        once: true,
        spawnSpec,
        heartbeatIntervalMs: 250,
        killGraceMs: 500,
      })
      clearTimeout(cancelTimer)
      assert.equal(resCancel.cancelled, true)
      assert.equal(resCancel.completion?.status, 'cancelled')
      assert.equal(existsSync(join(runRoot, trigCancel.json.id)), false)

      console.log('✓ @dsmatrix/runner E2E verified (seal, bridge, artifacts, symlink fence, Skill CAS, cleanup, timeout, cancel)')
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      await upstream.close()
      rmSync(work, { recursive: true, force: true })
    }
  })

  test('Issue #1: standalone idle runner daemon keeps event loop alive, polls repeatedly, and exits cleanly', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-runner-idle-'))
    let pollCount = 0
    const pollServer = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (req.url === API.runnerPoll) {
          pollCount += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ run: null }))
          return
        }
        res.writeHead(404).end()
      })
    })
    await new Promise((ok) => pollServer.listen(0, '127.0.0.1', ok))
    const serverUrl = `http://127.0.0.1:${String(pollServer.address().port)}`
    let child = null

    try {
      const masterKey = randomBytes(32)
      const stateFile = join(work, 'runner-state.enc.json')
      const kp = generateKeyPairSync('ed25519')
      writeSealedState(stateFile, {
        serverUrl,
        runnerId: 'rnr-idle-test',
        organizationId: 'idle-org',
        keys: [],
        privateKeyPem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKeyDerBase64: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        labels: ['linux'],
        maxConcurrency: 1,
      }, masterKey)

      const runnerEntryUrl = pathToFileURL(join(ROOT_DIR, 'packages', 'runner', 'src', 'index.ts')).href
      const runnerDriverScript = join(work, 'idle-daemon.mjs')
      writeFileSync(runnerDriverScript, `
import { runRunnerDaemon } from ${JSON.stringify(runnerEntryUrl)}
const ac = new AbortController()
if (process.platform !== 'win32') process.on('SIGTERM', () => ac.abort())
process.stdin.resume()
process.stdin.once('data', () => ac.abort())
await runRunnerDaemon({
  stateFile: ${JSON.stringify(stateFile)},
  masterKey: Buffer.from(${JSON.stringify(masterKey.toString('hex'))}, 'hex'),
  runRoot: ${JSON.stringify(join(work, 'runs'))},
  cacheDir: ${JSON.stringify(join(work, 'cache'))},
  pollIntervalMs: 100,
  once: false,
  signal: ac.signal,
})
process.exit(0)
`, 'utf8')

      child = spawn(process.execPath, [runnerDriverScript], {
        stdio: ['pipe', 'ignore', 'pipe'],
      })
      let stderr = ''
      child.stderr?.on('data', (d) => { stderr += d.toString('utf8') })

      const pollDeadline = Date.now() + 8_000
      while (pollCount < 3 && Date.now() < pollDeadline) {
        if (child.exitCode !== null) {
          throw new Error(`idle runner daemon exited early (${String(child.exitCode)}): ${stderr}`)
        }
        await new Promise((r) => setTimeout(r, 40))
      }
      assert.equal(child.exitCode, null, `idle runner daemon must stay alive instead of exiting early (stderr=${stderr})`)
      assert.ok(pollCount >= 3, `expected >= 3 idle polls, got ${String(pollCount)}`)

      const exitPromise = new Promise((resolveExit) => {
        if (child.exitCode !== null) resolveExit(child.exitCode)
        else child.once('exit', (code) => resolveExit(code))
      })
      if (process.platform === 'win32') {
        child.stdin.write('stop\n')
        child.stdin.end()
      } else {
        child.kill('SIGTERM')
      }
      const exitCode = await exitPromise
      assert.equal(exitCode, 0, `idle runner daemon must exit 0 cleanly (stderr=${stderr})`)
      console.log(`✓ Issue #1 verified: idle runner stayed alive across ${String(pollCount)} polls and exited 0 cleanly`)
    } finally {
      if (child !== null && child.exitCode === null) {
        const done = new Promise((r) => child.once('exit', r))
        child.kill('SIGKILL')
        await done
      }
      pollServer.closeAllConnections?.()
      await new Promise((ok) => pollServer.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Issue #10: executor terminates running child promptly on 409 lease loss and on lease deadline expiry during 503', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-runner-lease-loss-'))
    const { generateOrganizationKey, signDocument } = await import('@dsmatrix/protocol')
    const orgKey = generateOrganizationKey()
    const runnerKp = generateKeyPairSync('ed25519')
    let heartbeatMode = '409'
    let completeCalled = 0

    const leaseStub = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (req.url?.endsWith('/heartbeat')) {
          if (heartbeatMode === '409') {
            res.writeHead(409, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'lease_expired_or_mismatch' }))
            return
          }
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'service_unavailable' }))
          return
        }
        if (req.url?.endsWith('/complete')) {
          completeCalled += 1
          res.writeHead(409, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'lease_expired_or_mismatch' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise((ok) => leaseStub.listen(0, '127.0.0.1', ok))
    const serverUrl = `http://127.0.0.1:${String(leaseStub.address().port)}`

    try {
      const state = {
        serverUrl,
        runnerId: 'rnr-lease-test',
        organizationId: 'lease-org',
        keys: [orgKey.record],
        privateKeyPem: runnerKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKeyDerBase64: runnerKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        labels: ['linux'],
        maxConcurrency: 1,
      }
      const signedDesiredState = signDocument({
        schema: DESIRED_STATE_SCHEMA,
        version: DESIRED_STATE_VERSION,
        revision: 1,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        organization: { id: 'lease-org', name: 'Lease Org' },
      }, orgKey.privateKeyPem, orgKey.record.keyId)

      const sleepChild = join(work, 'sleep-child.mjs')
      writeFileSync(sleepChild, `
process.on('SIGTERM', () => process.exit(143))
setInterval(() => {}, 1000)
`, 'utf8')
      const spawnSpec = { command: process.execPath, args: () => [sleepChild] }

      // (a) Definite 409 lease_expired_or_mismatch terminates immediately (< 3s, well before 30s timeout).
      heartbeatMode = '409'
      const t0 = Date.now()
      const res409 = await executeLeasedRun({
        serverUrl: state.serverUrl,
        runnerId: state.runnerId,
        privateKeyPem: state.privateKeyPem,
        trustedKeys: state.keys,
        run: {
          runId: 'run-lease-409',
          jobId: null,
          leaseToken: 'lease-tok-409',
          leaseExpiresAt: Date.now() + 60_000,
          prompt: 'long task',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState,
        },
        runRoot: join(work, 'runs'),
        cacheDir: join(work, 'cache'),
        spawnSpec,
        heartbeatIntervalMs: 120,
        killGraceMs: 300,
      })
      const elapsed409 = Date.now() - t0
      assert.equal(res409.finalReason, 'lease_lost')
      assert.equal(res409.cancelled, true)
      assert.ok(elapsed409 < 4_000, `409 lease loss must kill child promptly, took ${String(elapsed409)}ms`)

      // (b) Transient 503 past leaseExpiresAt kills child once lease deadline expires.
      heartbeatMode = '503'
      const t1 = Date.now()
      const res503 = await executeLeasedRun({
        serverUrl: state.serverUrl,
        runnerId: state.runnerId,
        privateKeyPem: state.privateKeyPem,
        trustedKeys: state.keys,
        run: {
          runId: 'run-lease-503',
          jobId: null,
          leaseToken: 'lease-tok-503',
          leaseExpiresAt: Date.now() + 350,
          prompt: 'long task',
          permissionMode: 'read-only',
          securityProfile: 'strict',
          timeoutSeconds: 30,
          gatewayKey: 'sk-dsmatrix-dummy',
          kbRunToken: null,
          signedDesiredState,
        },
        runRoot: join(work, 'runs'),
        cacheDir: join(work, 'cache'),
        spawnSpec,
        heartbeatIntervalMs: 120,
        killGraceMs: 300,
      })
      const elapsed503 = Date.now() - t1
      assert.equal(res503.finalReason, 'lease_lost')
      assert.equal(res503.cancelled, true)
      assert.ok(elapsed503 < 4_000, `expired lease during 503 must kill child promptly, took ${String(elapsed503)}ms`)
      assert.equal(completeCalled, 0, 'definite lease loss should not wait on futile /complete calls')
      console.log(`✓ Issue #10 verified: 409 killed in ${String(elapsed409)}ms, 503+expiry killed in ${String(elapsed503)}ms`)
    } finally {
      leaseStub.closeAllConnections?.()
      await new Promise((ok) => leaseStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
