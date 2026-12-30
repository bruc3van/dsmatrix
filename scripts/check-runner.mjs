/**
 * End-to-end integration test for `@dsmatrix/runner` against a real SQLite server,
 * real Ed25519 signing, real local control bridge, real `@dsmatrix/plugin-enterprise-host`
 * child bundle, real Skill CAS cache, safe symlink-aware cleanup, orthogonal timeout
 * reporting (`SIGTERM` + exit 0 -> `timed_out`), and heartbeat cancellation.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { API, DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION } from '@dsmatrix/protocol'
const waitUntil = async (predicate, label, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`timeout waiting for ${label}`)
}

import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import {
  createLeaseMonitor,
  executeDeviceLeasedRun,
  executeLeasedRun,
  pruneSkillBundleCache,
  pruneStaleRunDirectories,
  readSealedState,
  registerRunnerNode,
  resolveMasterKey,
  resolveRecordedSessionCwd,
  resolveWebHostSession,
  runRunnerDaemon,
  sealJson,
  startUserControlBridge,
  unsealJson,
  UserSessionClient,
  writeSealedState,
  writeUserSealedState,
} from '../packages/runner/src/index.ts'
import { startAuthenticatedVncBridge, VNC_TICKET_HEADER } from '../packages/runner/src/vnc-bridge.ts'
import { attachHostSessionRunnerModule } from '../packages/enterprise-host-plugin/src/host-session-runner.ts'
import { rebaseDesiredStateServerOrigin } from '../packages/runner/src/server-origin-rebase.ts'

const ROOT_DIR = resolve(import.meta.dirname, '..')

async function reqJson(base, method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text, setCookie: res.headers.getSetCookie?.() ?? [] }
}

async function startFakeLlmUpstream() {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ok', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
    })
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const addr = server.address()
  return { url: `http://127.0.0.1:${String(addr.port)}/v1`, close: () => new Promise((ok) => server.close(ok)) }
}

describe('@dsmatrix/runner end-to-end integration', () => {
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
    const session = { id: 'sess-host-1', seq: 10, header: { version: 2 } }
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
    const controller = {
      resolveAgent: async (sid) => {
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
        return { accepted: true }
      },
      cancel: () => undefined,
    }
    const ctx = {
      get: (k) => {
        if (k === 'sessionController') return controller
        if (k === 'permissionPresets') {
          return {
            get: () => currentPreset,
            set: (_s, p) => { currentPreset = p },
          }
        }
        return undefined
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

  test('host-session-runner readiness gate, aborted TurnEndReason, two-phase escalation, browser-pool tools, and gui-activity modules', async () => {
    const { attachWorkspaceEscalationModule } = await import('../packages/enterprise-host-plugin/src/workspace-escalation.ts')
    const { attachBrowserPoolToolsModule } = await import('../packages/enterprise-host-plugin/src/browser-pool-tools.ts')
    const { attachGuiActivityModule } = await import('../packages/enterprise-host-plugin/src/gui-activity.ts')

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

      const { pollOnceForRun } = await import('../packages/runner/src/daemon.ts')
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

  test('host-session-runner artifact fence, digest re-upload, bridge drain & browser screenshot capture (P0 #1, P1 #10-14)', async () => {
    const { startUserControlBridge } = await import('../packages/runner/src/user-control-bridge.ts')
    const { attachHostSessionRunnerModule } = await import('../packages/enterprise-host-plugin/src/host-session-runner.ts')
    const { attachBrowserPoolToolsModule } = await import('../packages/enterprise-host-plugin/src/browser-pool-tools.ts')
    const { isSensitiveArtifactName, uploadBufferToBridgeArtifact } = await import('../packages/enterprise-host-plugin/src/artifact-upload.ts')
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
                // 4. Subagent calls dsmatrix_browser_screenshot -> auto-uploads via parent session's active run (P1 #14).
                const shotTool = registeredTools.get('dsmatrix_browser_screenshot')
                assert.ok(shotTool, 'dsmatrix_browser_screenshot tool must be registered')
                slowUploadDelayMs = 120
                const subagent = {
                  session: { id: 'sess_sub_1', header: { id: 'sess_sub_1', parentSessionId: 'sess_art_1' } },
                  parent: { session: sessionObj },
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
    const { attachTelemetryModule } = await import('../packages/enterprise-host-plugin/src/telemetry.ts')
    const { createLeaseMonitor } = await import('../packages/runner/src/lease-guard.ts')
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
})
