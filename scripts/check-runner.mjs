/**
 * End-to-end integration test for `@dsmatrix/runner` against a real SQLite server,
 * real Ed25519 signing, real local control bridge, real `@dsmatrix/plugin-enterprise-host`
 * child bundle, real Skill CAS cache, safe symlink-aware cleanup, orthogonal timeout
 * reporting (`SIGTERM` + exit 0 -> `timed_out`), and heartbeat cancellation.
 */

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import {
  readSealedState,
  registerRunnerNode,
  resolveMasterKey,
  runRunnerDaemon,
  sealJson,
  unsealJson,
} from '../packages/runner/src/index.ts'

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
      assert.equal(resTimeout.exitCode, 0)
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
})
