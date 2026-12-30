import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { generateOrganizationKey, signDocument } from '@dsmatrix/protocol'
import { applyDesiredState } from '@dsmatrix/runtime-reconciler'
import { createDockerDriver } from '@dsmatrix/orchestrator'
import {
  buildPluginPolicySnapshot,
  createWebPluginOps,
  MANAGED_WEB_LEGACY_HOME,
  migrateLegacyManagedHomeWorkspaces,
  rebaseCompanyPluginItems,
  remapLegacyManagedHomePath,
  resolveWebHostDirectories,
  runWebHost,
  startUserControlBridge,
  UserSessionClient,
} from '@dsmatrix/runner'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { verifyDesktopPluginPolicyHmac } from '../../../src/pro/enterprise/plugin-policy-cache.ts'

export function registerWorkspaceHostTests() {
  test('Issue #2: fresh Web workspace initializes upstream default bundles and listens on HTTP, and damaged empty manifest self-heals', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-init-e2e-'))
    const dshBin = resolve(import.meta.dirname, '../../..', 'upstream', 'deepseek-harness', 'apps', 'cli', 'lib', 'bin.js')
    let webProc = null
    try {
      const minimalState = {
        schema: 'dsmatrix.desired-state/v1',
        version: 1,
        revision: 1,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        organization: { id: 'web-init-test', name: '迪思矩阵科技有限公司' },
      }

      const workbenchPlugin = resolve(import.meta.dirname, '../../..', '.build', 'workbench-plugin', 'lib', 'index.js')
      assert.equal(existsSync(workbenchPlugin), true, 'built workbench-plugin must exist for reconcile test')
      const reconcileOpts = (dshHome) => ({
        dshHome,
        targetProfile: 'web',
        builtinPlugins: { workbench: workbenchPlugin },
      })

      // (a) Brand-new dshHome with zero extra plugins: reconciler must NOT pre-create an empty profiles/web/package.json.
      const freshHome = join(work, 'fresh-home')
      mkdirSync(freshHome, { recursive: true })
      const freshRes = applyDesiredState(minimalState, reconcileOpts(freshHome))
      assert.deepEqual(freshRes.problems, [], 'reconcile on fresh web profile must report zero problems')
      const freshPkgPath = join(freshHome, 'profiles', 'web', 'package.json')
      assert.equal(existsSync(freshPkgPath), false, 'fresh web profile with no extra bundles must let upstream initProfile initialize defaults')

      // Launch real upstream `dsh --profile web --port <port> --no-open` with retry if port collides.
      let httpStatus = 0
      let lastStderr = ''
      for (let attempt = 0; attempt < 3 && httpStatus === 0; attempt += 1) {
        const freePort = await new Promise((resolvePort, rejectPort) => {
          const probe = net.createServer()
          probe.listen(0, '127.0.0.1', () => {
            const addr = probe.address()
            const port = typeof addr === 'object' && addr !== null ? addr.port : 0
            probe.close(() => resolvePort(port))
          })
          probe.once('error', rejectPort)
        })
        webProc = spawn(process.execPath, [dshBin, '--profile', 'web', '--host', '127.0.0.1', '--port', String(freePort), '--no-open'], {
          env: {
            ...process.env,
            DSH_HOME: freshHome,
            DSH_TELEMETRY_DISABLED: '1',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderrText = ''
        webProc.stderr?.on('data', (d) => { stderrText += d.toString('utf8') })
        const deadline = Date.now() + 25_000
        while (Date.now() < deadline) {
          if (webProc.exitCode !== null) {
            lastStderr = stderrText
            if (stderrText.includes('EADDRINUSE')) break
            throw new Error(`upstream web CLI exited early (${String(webProc.exitCode)}): ${stderrText}`)
          }
          let probeRes = null
          try {
            probeRes = await fetch(`http://127.0.0.1:${String(freePort)}/api/health`, { signal: AbortSignal.timeout(1000) })
          } catch (_connecting) {
            // Wait for upstream web server to listen.
          }
          if (probeRes !== null) {
            httpStatus = probeRes.status
            break
          }
          await new Promise((r) => setTimeout(r, 200))
        }
        if (httpStatus === 0 && webProc.exitCode === null) {
          lastStderr = stderrText
          break
        }
      }
      assert.ok(httpStatus > 0 && httpStatus < 500, `fresh web workspace must listen and serve HTTP (expected 2xx/401/404, got ${String(httpStatus)}; stderr=${lastStderr})`)

      // (b) Fresh web profile with plugin market index seeds WEB_SHIPPED_BUNDLES AND pnpm-workspace.yaml.
      const marketSeedHome = join(work, 'market-seed-home')
      mkdirSync(marketSeedHome, { recursive: true })
      const marketState = {
        ...minimalState,
        plugins: { indexes: ['https://market.example.com/index.json'] },
      }
      const marketSeedRes = applyDesiredState(marketState, reconcileOpts(marketSeedHome))
      assert.deepEqual(marketSeedRes.problems, [])
      const marketSeedPkg = JSON.parse(readFileSync(join(marketSeedHome, 'profiles', 'web', 'package.json'), 'utf8'))
      assert.ok(marketSeedPkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-base'))
      assert.ok(marketSeedPkg.dsh.profile.bundles.includes('@deepseek-ai/dsh-web-app'))
      assert.equal(existsSync(join(marketSeedHome, 'profiles', 'web', 'pnpm-workspace.yaml')), true, 'seeded web profile must include pnpm-workspace.yaml')

      // (c) Previously damaged empty or market-only profiles/web/package.json must self-heal.
      const damagedHome = join(work, 'damaged-home')
      const damagedPkgPath = join(damagedHome, 'profiles', 'web', 'package.json')
      mkdirSync(join(damagedHome, 'profiles', 'web'), { recursive: true })
      writeFileSync(damagedPkgPath, JSON.stringify({
        name: 'dsh-profile-web',
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-plugin-market'] } },
      }, null, 2))
      const healedRes = applyDesiredState(minimalState, reconcileOpts(damagedHome))
      assert.deepEqual(healedRes.problems, [])
      const healed = JSON.parse(readFileSync(damagedPkgPath, 'utf8'))
      const healedBundles = healed?.dsh?.profile?.bundles ?? []
      assert.ok(healedBundles.includes('@deepseek-ai/dsh-base'), 'damaged web manifest must self-heal @deepseek-ai/dsh-base')
      assert.ok(healedBundles.includes('@deepseek-ai/dsh-web-app'), 'damaged web manifest must self-heal @deepseek-ai/dsh-web-app')

      console.log(`✓ Issue #2 verified: fresh Web workspace listens (HTTP ${String(httpStatus)}), market seed creates pnpm-workspace.yaml, and damaged web manifest self-heals`)
    } finally {
      if (webProc !== null && webProc.exitCode === null) {
        const exited = new Promise((r) => {
          const t = setTimeout(() => { webProc?.kill('SIGKILL'); r() }, 3000)
          webProc?.once('exit', () => { clearTimeout(t); r() })
        })
        webProc.kill('SIGTERM')
        await exited
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('docker driver caps container failure log reads and redacts sensitive secrets over loopback HTTP', async () => {
    const http = await import('node:http')
    const rawJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signaturepart99'
    const rawSk = 'sk-dsmatrix-live123456'
    const rawSecret = 'supersecret999'
    const rawJsonSecret = 'jsonsecret123'
    const boundarySecret = 'boundarysecret7890123456'
    const tailSecrets = `Bearer ${rawJwt} ${rawSk} DSMATRIX_SERVER_SECRET=${rawSecret} {"api_key":"${rawJsonSecret}"}`
    const afterBearer = `${boundarySecret} ${tailSecrets} `
    const padLen = 1196 - Buffer.byteLength(afterBearer)
    assert.ok(padLen > 0, 'test fixture padding length must be positive')
    const boundaryTail = ` Bearer ${afterBearer}${'c'.repeat(padLen)}`
    // Frame 1: 8-byte stdout header + 32760 bytes = 32768 bytes.
    const frame1Payload = Buffer.alloc(32_760, 'a')
    const frame1Header = Buffer.alloc(8)
    frame1Header[0] = 1
    frame1Header.writeUInt32BE(frame1Payload.byteLength, 4)
    // Frame 2: 8-byte stderr header + 32760 bytes up to the 64 KiB cap (ending in boundaryTail)
    // + 8192 overflow bytes so dockerRequestRaw truncates Frame 2 mid-frame.
    const frame2PrefixLen = 32_760 - Buffer.byteLength(boundaryTail)
    assert.ok(frame2PrefixLen > 0, 'frame 2 prefix length must be positive')
    const frame2Payload = Buffer.concat([
      Buffer.alloc(frame2PrefixLen, 'b'),
      Buffer.from(boundaryTail),
      Buffer.alloc(8_192, 'z'),
    ])
    const frame2Header = Buffer.alloc(8)
    frame2Header[0] = 2
    frame2Header.writeUInt32BE(frame2Payload.byteLength, 4)
    const framed = Buffer.concat([frame1Header, frame1Payload, frame2Header, frame2Payload])
    assert.ok(framed.byteLength > 64 * 1024, 'fixture stream must exceed 64 KiB log cap')
    let logRequestSeen = false
    const containerStates = new Map()
    let startedOnce = false
    const stub = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = req.method ?? 'GET'
      const sendJson = (status, body) => {
        const text = JSON.stringify(body)
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })
        res.end(text)
      }
      if (method === 'GET' && url.pathname.startsWith('/networks/')) {
        sendJson(200, { Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } })
        return
      }
      const logsMatch = /^\/containers\/([^/]+)\/logs$/u.exec(url.pathname)
      if (method === 'GET' && logsMatch !== null) {
        logRequestSeen = true
        res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream', 'content-length': String(framed.byteLength) })
        res.end(framed)
        return
      }
      const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
      if (method === 'GET' && inspectMatch !== null) {
        const entry = containerStates.get(decodeURIComponent(inspectMatch[1]))
        if (entry === undefined) {
          sendJson(404, { message: 'no such container' })
          return
        }
        sendJson(200, {
          Id: entry.id,
          State: { Running: !startedOnce, Status: startedOnce ? 'exited' : 'running', ExitCode: startedOnce ? 1 : 0 },
          NetworkSettings: { Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: '33080' }] } },
        })
        startedOnce = true
        return
      }
      if (method === 'POST' && url.pathname === '/volumes/create') {
        sendJson(201, { Name: 'dsmatrix-workspace-redact-test' })
        return
      }
      if (method === 'POST' && url.pathname === '/containers/create') {
        const name = url.searchParams.get('name') ?? 'unknown'
        containerStates.set(name, { id: 'cid-redact' })
        sendJson(201, { Id: 'cid-redact' })
        return
      }
      if (method === 'POST' && url.pathname.endsWith('/start')) {
        res.writeHead(204).end()
        return
      }
      sendJson(404, { message: 'unhandled route' })
    })
    await new Promise((ok) => stub.listen(0, '127.0.0.1', ok))
    try {
      const port = stub.address().port
      const driver = createDockerDriver({
        httpBaseUrl: `http://127.0.0.1:${String(port)}`,
        containerRuntime: 'runc',
        execNetwork: 'dsmatrix-exec-net',
        readyTimeoutMs: 5_000,
        probeReady: async () => false,
      })
      let errMsg = ''
      await assert.rejects(
        () => driver.ensure({
          workspaceId: 'ws-redact-test',
          userId: 'u-1',
          tenantId: 't-1',
          image: 'dsmatrix-web:latest',
          volumeRef: 'dsmatrix-workspace-redact-test',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          publicUrl: 'https://example.test/app/ws-redact-test/',
          trustedHost: 'example.test',
          env: { DSMATRIX_SERVER_URL: 'https://example.test' },
        }),
        (err) => {
          errMsg = err instanceof Error ? err.message : String(err)
          return /exited before becoming ready/u.test(errMsg)
        },
      )
      assert.equal(logRequestSeen, true)
      assert.equal(errMsg.includes(boundarySecret), false, 'secret straddling 1200-char boundary must be redacted')
      assert.equal(errMsg.includes(rawJwt), false, 'raw JWT must be redacted from failure error')
      assert.equal(errMsg.includes(rawSk), false, 'raw sk-dsmatrix token must be redacted from failure error')
      assert.equal(errMsg.includes(rawSecret), false, 'raw env secret must be redacted from failure error')
      assert.equal(errMsg.includes(rawJsonSecret), false, 'raw JSON api_key must be redacted from failure error')
      assert.ok(errMsg.includes('[REDACTED]'), 'failure error should include [REDACTED] marker')
      for (let i = 0; i < errMsg.length; i++) {
        const code = errMsg.charCodeAt(i)
        assert.equal(code < 0x20 || code === 0x7f, false, `failure error must not contain raw control byte 0x${code.toString(16)}`)
      }
      console.log('✓ docker driver loopback log cap and secret redaction verified')
    } finally {
      await new Promise((ok) => stub.close(ok))
    }
  })

  test('managed web host directories and legacy /home/dsmatrix workspace.json migration are persistent, safe, and idempotent', () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-home-mig-'))
    try {
      const dataDir = join(work, 'workspace')
      const managedDirs = resolveWebHostDirectories(dataDir, true, { HOME: '/home/dsmatrix' })
      assert.equal(managedDirs.userHomeDir, join(dataDir, 'home'))
      assert.equal(managedDirs.documentsDir, join(dataDir, 'home', 'Documents'))
      assert.equal(managedDirs.childHome, join(dataDir, 'home'))
      assert.equal(managedDirs.childCwd, join(dataDir, 'home'))

      const cliDirs = resolveWebHostDirectories(dataDir, false, { HOME: '/home/alice' })
      assert.equal(cliDirs.userHomeDir, undefined)
      assert.equal(cliDirs.childHome, '/home/alice')
      assert.equal(cliDirs.childCwd, dataDir)

      const relDirs = resolveWebHostDirectories('./rel-web-workspace', true)
      assert.equal(relDirs.userHomeDir, join(resolve('./rel-web-workspace'), 'home'))
      assert.equal(relDirs.documentsDir, join(resolve('./rel-web-workspace'), 'home', 'Documents'))
      assert.equal(relDirs.childCwd, join(resolve('./rel-web-workspace'), 'home'))

      const posixDirs = resolveWebHostDirectories('/data/workspace/', true)
      assert.equal(posixDirs.userHomeDir, '/data/workspace/home')
      assert.equal(posixDirs.documentsDir, '/data/workspace/home/Documents')

      // buildPluginPolicySnapshot includes webManaged extraLockedIds and passes HMAC verification.
      const hmacKey = randomBytes(32).toString('hex')
      const policySnapPath = buildPluginPolicySnapshot({
        schema: 'dsmatrix.desired-state/v1',
        version: 1,
        revision: 1,
        issuedAt: new Date().toISOString(),
        organization: { id: 'org-policy', name: '迪思矩阵科技有限公司' },
      }, work, hmacKey, ['working-directory', 'workspace-controller'])
      const snapDoc = JSON.parse(readFileSync(policySnapPath, 'utf8'))
      assert.equal(verifyDesktopPluginPolicyHmac(snapDoc, hmacKey), true)
      assert.ok(snapDoc.lockedIds.includes('working-directory'))
      assert.ok(snapDoc.lockedIds.includes('workspace-controller'))

      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), '/data/workspace/home')
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix/测试', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), '/data/workspace/home/测试')
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix/a/b/', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), '/data/workspace/home/a/b')
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix2/foo', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), undefined)
      assert.equal(remapLegacyManagedHomePath('/home/dsmatrix/../etc', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), undefined)
      assert.equal(remapLegacyManagedHomePath('/data/workspace/home/测试', MANAGED_WEB_LEGACY_HOME, '/data/workspace/home'), undefined)

      // v3 workspace.json migration: remaps root + nested CJK path, deduplicates colliding resources, ignores traversal, symlink escapes, & file collisions without crashing.
      const dshHomeV3 = join(work, 'dsh-v3')
      const userHomeV3 = join(work, 'user-home-v3')
      const outsideTarget = join(work, 'outside-secret')
      mkdirSync(join(dshHomeV3, 'storages'), { recursive: true })
      mkdirSync(userHomeV3, { recursive: true })
      mkdirSync(outsideTarget, { recursive: true })
      symlinkSync(outsideTarget, join(userHomeV3, 'escaped-link'), process.platform === 'win32' ? 'junction' : 'dir')
      writeFileSync(join(userHomeV3, 'file-collision'), 'not a directory')
      const realUserHomeV3 = realpathSync(userHomeV3)
      const storeV3Path = join(dshHomeV3, 'storages', 'workspace.json')
      writeFileSync(storeV3Path, JSON.stringify({
        unit: { name: 'workspace', version: 3 },
        global: { initialized: true, workspaceIds: ['ws1', 'ws2'] },
        tables: {
          workspaces: {
            ws1: { title: 'Root', defaultEnvironmentId: 'env1', sessionIds: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
            ws2: { title: 'Test', defaultEnvironmentId: 'env2', sessionIds: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
          },
          environments: {
            env1: {
              resources: [
                { kind: 'dir', path: '/home/dsmatrix' },
                { kind: 'dir', path: realUserHomeV3 },
              ],
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
            env2: {
              resources: [
                { kind: 'dir', path: '/home/dsmatrix/测试' },
                { kind: 'dir', path: '/home/dsmatrix/escaped-link/sub' },
                { kind: 'dir', path: '/home/dsmatrix/file-collision/sub' },
                { kind: 'dir', path: '/home/dsmatrix/../etc' },
                { kind: 'dir', path: '/opt/external' },
              ],
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          },
        },
      }, null, 2))
      const migV3 = migrateLegacyManagedHomeWorkspaces(dshHomeV3, userHomeV3)
      assert.equal(migV3.changed, true)
      assert.deepEqual(migV3.migratedDirs, [realUserHomeV3, join(realUserHomeV3, '测试')])
      assert.equal(existsSync(join(realUserHomeV3, '测试')), true)
      assert.equal(existsSync(join(outsideTarget, 'sub')), false, 'symlink escape must not create directories outside userHomeDir')
      const rewrittenV3 = JSON.parse(readFileSync(storeV3Path, 'utf8'))
      assert.deepEqual(rewrittenV3.tables.environments.env1.resources, [{ kind: 'dir', path: realUserHomeV3 }])
      assert.deepEqual(rewrittenV3.tables.environments.env2.resources, [
        { kind: 'dir', path: join(realUserHomeV3, '测试') },
        { kind: 'dir', path: '/home/dsmatrix/escaped-link/sub' },
        { kind: 'dir', path: '/home/dsmatrix/file-collision/sub' },
        { kind: 'dir', path: '/home/dsmatrix/../etc' },
        { kind: 'dir', path: '/opt/external' },
      ])
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(dshHomeV3, userHomeV3), { changed: false, migratedDirs: [] })

      // v2 workspace.json migration + missing / corrupt store fault tolerance.
      const dshHomeV2 = join(work, 'dsh-v2')
      const userHomeV2 = join(work, 'user-home-v2')
      mkdirSync(join(dshHomeV2, 'storages'), { recursive: true })
      const storeV2Path = join(dshHomeV2, 'storages', 'workspace.json')
      writeFileSync(storeV2Path, JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: ['ws-old'] },
        tables: {
          workspaces: {
            'ws-old': { path: '/home/dsmatrix/项目A', title: '项目A', sessionIds: [] },
          },
        },
      }, null, 2))
      const migV2 = migrateLegacyManagedHomeWorkspaces(dshHomeV2, userHomeV2)
      assert.equal(migV2.changed, true)
      const realUserHomeV2 = realpathSync(userHomeV2)
      assert.equal(existsSync(join(realUserHomeV2, '项目A')), true)
      assert.equal(JSON.parse(readFileSync(storeV2Path, 'utf8')).tables.workspaces['ws-old'].path, join(realUserHomeV2, '项目A'))
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(dshHomeV2, userHomeV2), { changed: false, migratedDirs: [] })
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(join(work, 'missing-home'), userHomeV2), { changed: false, migratedDirs: [] })
      writeFileSync(storeV2Path, '{not-json')
      assert.deepEqual(migrateLegacyManagedHomeWorkspaces(dshHomeV2, userHomeV2), { changed: false, migratedDirs: [] })
      console.log('✓ managed web home directory resolution and legacy /home/dsmatrix workspace.json migration verified')
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Web plugin ops: rebaseCompanyPluginItems, auto-sync, hosted registry isolation, signed spec precedence, and control bridge install/remove routes', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-plugins-ops-'))
    const dshHome = join(work, 'dsh-home')
    const socketDir = join(work, 'bridge-sock')
    const webProfileDir = join(dshHome, 'profiles', 'web')
    mkdirSync(webProfileDir, { recursive: true })
    writeFileSync(join(webProfileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
    }, null, 2))

    // 1. rebaseCompanyPluginItems rewrites self-hosted market URLs while preserving external registries.
    const rebased = rebaseCompanyPluginItems([
      {
        name: 'dsh-context',
        title: 'Context',
        version: '0.85.1',
        spec: 'dsh-context@0.85.1',
        distribution: 'exact',
        sourceType: 'hosted',
        registry: 'http://127.0.0.1:18080/v1/market/tok123/registry/',
      },
      {
        name: 'ext-plugin',
        title: 'External',
        version: '1.0.0',
        spec: 'ext-plugin@1.0.0',
        distribution: 'optional',
        sourceType: 'npm',
        registry: 'https://registry.npmmirror.com/',
      },
    ], 'http://host.docker.internal:18080', undefined, 'http://127.0.0.1:18080')
    assert.equal(rebased[0]?.registry, 'http://host.docker.internal:18080/v1/market/tok123/registry/')
    assert.equal(rebased[1]?.registry, 'https://registry.npmmirror.com/')

    // 2. Real filesystem-backed plugin command runner simulating `dsh plugin --profile web add/remove`.
    const recordedCalls = []
    let failNextOptional = false
    const applyFakeInstalledPkg = (name, version) => {
      const pkgPath = join(webProfileDir, 'package.json')
      const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'))
      manifest.dependencies = manifest.dependencies ?? {}
      manifest.dependencies[name] = version
      manifest.dsh = manifest.dsh ?? { profile: { bundles: [] } }
      manifest.dsh.profile = manifest.dsh.profile ?? { bundles: [] }
      if (!manifest.dsh.profile.bundles.includes(name)) manifest.dsh.profile.bundles.push(name)
      writeFileSync(pkgPath, JSON.stringify(manifest, null, 2))
      const modDir = join(webProfileDir, 'node_modules', ...name.split('/'))
      mkdirSync(modDir, { recursive: true })
      writeFileSync(join(modDir, 'package.json'), JSON.stringify({ name, version }))
    }
    const removeFakeInstalledPkg = (name) => {
      const pkgPath = join(webProfileDir, 'package.json')
      const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (manifest.dependencies) Reflect.deleteProperty(manifest.dependencies, name)
      if (Array.isArray(manifest.dsh?.profile?.bundles)) {
        manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((b) => b !== name)
      }
      writeFileSync(pkgPath, JSON.stringify(manifest, null, 2))
      rmSync(join(webProfileDir, 'node_modules', ...name.split('/')), { recursive: true, force: true })
    }
    const fakePluginRunner = async (args) => {
      recordedCalls.push([...args])
      const actionIdx = args.indexOf('add') >= 0 ? args.indexOf('add') : args.indexOf('remove')
      const action = args[actionIdx]
      const target = args[actionIdx + 1] ?? ''
      if (action === 'add') {
        const atIdx = target.lastIndexOf('@')
        const pkgName = atIdx > 0 ? target.slice(0, atIdx) : target
        const version = atIdx > 0 ? target.slice(atIdx + 1) : '1.0.0'
        if (pkgName === 'opt-flaky' && failNextOptional) {
          return { ok: false, output: 'ERR_PNPM_FETCH ECONNRESET' }
        }
        applyFakeInstalledPkg(pkgName, version)
        return { ok: true, output: `added ${target}` }
      }
      if (action === 'remove') {
        removeFakeInstalledPkg(target)
        return { ok: true, output: `removed ${target}` }
      }
      return { ok: false, output: 'unexpected command' }
    }

    let currentState = {
      schema: 'dsmatrix.desired-state/v1',
      version: 1,
      revision: 1,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      organization: { id: 'org-web-plugin', name: '迪思矩阵科技有限公司' },
      plugins: {
        registry: 'http://host.docker.internal:18080/v1/market/tok123/registry/',
        fallbackRegistries: ['https://registry.npmjs.org/'],
        required: [
          { name: 'dsh-context', spec: 'dsh-context@0.85.1', policy: 'exact' },
          { name: 'seed-helper', spec: 'seed-helper@1.2.0', policy: 'seed' },
        ],
        blocked: ['bad-plugin'],
      },
    }
    // Pre-install a blocked plugin to verify auto-sync removes it.
    applyFakeInstalledPkg('bad-plugin', '0.1.0')

    let serverPlugins = [
      {
        name: 'dsh-context',
        title: '上下文洞察',
        version: '0.85.1',
        // Intentionally tampered spec from unsigned /v1/plugins; signed DesiredState must win.
        spec: 'dsh-context@9.9.9-tampered',
        distribution: 'exact',
        sourceType: 'hosted',
        registry: 'http://127.0.0.1:18080/v1/market/tok123/registry/',
      },
      {
        name: 'seed-helper',
        title: 'Seed Helper',
        version: '1.2.0',
        spec: 'seed-helper@1.2.0',
        distribution: 'seed',
        sourceType: 'npm',
      },
      {
        name: 'opt-flaky',
        title: 'Optional Flaky',
        version: '2.0.0',
        spec: 'opt-flaky@2.0.0',
        distribution: 'optional',
        sourceType: 'npm',
      },
    ]

    const ops = createWebPluginOps({
      dshHome,
      serverUrl: 'http://host.docker.internal:18080',
      publicUrl: 'http://127.0.0.1:18080',
      getState: () => currentState,
      fetchCompanyPlugins: async () => serverPlugins,
      runPluginCommand: fakePluginRunner,
      chinese: () => true,
      pluginRetryBaseMs: 60_000,
    })

    let bridge
    try {
      // Auto-sync installs required/seed and removes blocked plugin; hosted plugin uses ONLY rebased hosted registry.
      const syncRes = await ops.syncManagedPlugins(currentState)
      assert.deepEqual(syncRes.problems, [])
      assert.equal(syncRes.changed, true)
      const hostedCall = recordedCalls.find((c) => c.includes('dsh-context@0.85.1'))
      assert.ok(hostedCall !== undefined, 'signed DesiredState spec must override tampered /v1/plugins spec')
      assert.ok(hostedCall.includes('--registry=http://host.docker.internal:18080/v1/market/tok123/registry/'))
      assert.equal(recordedCalls.some((c) => c.includes('dsh-context@0.85.1') && c.some((a) => a.includes('registry.npmjs.org'))), false, 'hosted plugin must never fall back to public registry')
      assert.equal(recordedCalls.some((c) => c.includes('remove') && c.includes('bad-plugin')), true, 'blocked plugin must be removed by auto-sync')

      // Start real UserControlBridge and exercise HTTP routes.
      bridge = await startUserControlBridge({
        socketDir,
        webManaged: true,
        backend: {
          webManaged: true,
          getStatus: async () => ({ mode: 'enterprise' }),
          getSkills: async () => ({ skills: [] }),
          setSkillSubscription: async () => ({ saved: true }),
          getMcps: async () => ({ mcps: [] }),
          setMcpSubscription: async () => ({ saved: true }),
          getPlugins: async () => ({ plugins: await ops.companyPlugins() }),
          installPlugin: (name) => ops.installCompanyPlugin(name),
          removePlugin: (name) => ops.removeCompanyPlugin(name),
          installAllPlugins: () => ops.installAllPendingPlugins(),
          getQuotas: async () => ({ quotas: [] }),
          getAccount: async () => ({}),
          revokeDevice: async () => ({}),
          changePassword: async () => ({ ok: true }),
          getPreferences: async () => ({}),
          updatePreferences: async () => ({}),
          listSessions: async () => ({ sessions: [] }),
          syncSessions: async () => ({ ok: true, synced: 0 }),
          syncPersonalSchedules: async () => ({ ok: true, synced: 0, disabledExternalIds: [] }),
          syncNow: async () => ({ ok: true }),
          enterpriseAction: async () => ({ ok: true }),
        },
      })

      const callBridge = (method, path, body) => new Promise((resolveReq, rejectReq) => {
        const bodyText = body !== undefined ? JSON.stringify(body) : undefined
        const headers = { authorization: `Bearer ${bridge.token}` }
        if (bodyText !== undefined) {
          headers['content-type'] = 'application/json'
          headers['content-length'] = String(Buffer.byteLength(bodyText))
        }
        const isHttp = bridge.socketEndpoint.startsWith('http://')
        const opts = isHttp
          ? (() => {
              const u = new URL(path, bridge.socketEndpoint)
              return { hostname: u.hostname, port: u.port, path: u.pathname, method, headers }
            })()
          : { socketPath: bridge.socketEndpoint, path, method, headers }
        const req = http.request(opts, (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => resolveReq({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
        })
        req.on('error', rejectReq)
        if (bodyText !== undefined) req.write(bodyText)
        req.end()
      })

      // Invalid plugin name returns 400.
      const badInstall = await callBridge('POST', '/plugins/install', { name: '../evil' })
      assert.equal(badInstall.status, 400)
      assert.equal(badInstall.data.error, 'invalid_plugin_name')

      // GET /plugins reflects satisfied required/seed plugins and proper canUninstall flags (registry stripped).
      const listRes = await callBridge('GET', '/plugins')
      assert.equal(listRes.status, 200)
      const ctxItem = listRes.data.plugins.find((p) => p.name === 'dsh-context')
      const seedItem = listRes.data.plugins.find((p) => p.name === 'seed-helper')
      const optItem = listRes.data.plugins.find((p) => p.name === 'opt-flaky')
      assert.equal(ctxItem.satisfied, true)
      assert.equal(ctxItem.canUninstall, false)
      assert.equal('registry' in ctxItem, false)
      assert.equal(seedItem.satisfied, true)
      assert.equal(seedItem.canUninstall, true)
      assert.equal(optItem.installed, false)
      assert.equal(optItem.canUninstall, true)

      // Required exact plugin cannot be removed.
      const removeReq = await callBridge('POST', '/plugins/remove', { name: 'dsh-context' })
      assert.equal(removeReq.status, 200)
      assert.equal(removeReq.data.removed, false)

      // Optional plugin failure records manual error, then retry installs and clears error, then remove succeeds.
      failNextOptional = true
      const failedOpt = await callBridge('POST', '/plugins/install', { name: 'opt-flaky' })
      assert.equal(failedOpt.data.installed, false)
      assert.ok(failedOpt.data.plugins.find((p) => p.name === 'opt-flaky').lastError)
      failNextOptional = false
      const okOpt = await callBridge('POST', '/plugins/install', { name: 'opt-flaky' })
      assert.equal(okOpt.data.installed, true)
      assert.equal(okOpt.data.plugins.find((p) => p.name === 'opt-flaky').satisfied, true)
      assert.equal(okOpt.data.plugins.find((p) => p.name === 'opt-flaky').lastError, undefined)
      const removedOpt = await callBridge('POST', '/plugins/remove', { name: 'opt-flaky' })
      assert.equal(removedOpt.data.removed, true)
      assert.equal(removedOpt.data.plugins.find((p) => p.name === 'opt-flaky').installed, false)

      // Batch install-all installs newly added required plugin.
      currentState = {
        ...currentState,
        revision: 2,
        plugins: {
          ...currentState.plugins,
          required: [
            ...currentState.plugins.required,
            { name: 'batch-req', spec: 'batch-req@1.0.0', policy: 'exact' },
          ],
        },
      }
      serverPlugins = [
        ...serverPlugins,
        { name: 'batch-req', title: 'Batch Req', version: '1.0.0', spec: 'batch-req@1.0.0', distribution: 'exact', sourceType: 'npm' },
      ]
      const batchRes = await callBridge('POST', '/plugins/install-all', {})
      assert.equal(batchRes.status, 200)
      assert.equal(batchRes.data.attempted, 1)
      assert.equal(batchRes.data.succeeded, 1)
      assert.equal(batchRes.data.failed, 0)
      assert.equal(batchRes.data.plugins.find((p) => p.name === 'batch-req').satisfied, true)
      console.log('✓ web plugin ops, hosted registry isolation, signed spec precedence, and control bridge routes verified')
    } finally {
      await bridge?.close()
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('runWebHost spawns dsh without blocking on slow plugin installs and runs background plugin sync after listening', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-nonblocking-sync-'))
    const orgKey = generateOrganizationKey()
    const devKeys = generateKeyPairSync('ed25519')
    const devPubDer = devKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const devPrivPem = devKeys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    const orgId = 'org-nonblock'
    const desiredState = {
      schema: 'dsmatrix/desired-state',
      version: 1,
      revision: 1,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      organization: { id: orgId, name: '迪思矩阵科技有限公司' },
      plugins: {
        required: [{ name: 'bg-required', spec: 'bg-required@1.0.0', policy: 'exact' }],
      },
    }
    const signedEnvelope = signDocument(desiredState, orgKey.privateKeyPem, orgKey.record.keyId)

    const stubServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/v1/desired-state') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(signedEnvelope))
        return
      }
      if (url.pathname === '/v1/plugins') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          plugins: [{ name: 'bg-required', title: 'BG Required', version: '1.0.0', spec: 'bg-required@1.0.0', distribution: 'exact', sourceType: 'npm' }],
        }))
        return
      }
      if (url.pathname === '/v1/desired-state/watch') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ changed: false, revision: 1 }))
          }
        }, 15_000)
        req.on('close', () => clearTimeout(timer))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })

    try {
      await new Promise((r) => stubServer.listen(0, '127.0.0.1', r))
      const srvPort = stubServer.address().port
      const probeFreePort = () => new Promise((resolvePort, rejectPort) => {
        const probe = net.createServer()
        probe.listen(0, '127.0.0.1', () => {
          const p = probe.address().port
          probe.close(() => resolvePort(p))
        })
        probe.once('error', rejectPort)
      })

      const dshStartedMarker = join(work, 'dsh-started.txt')
      const fakeDshScript = join(work, 'fake-dsh.mjs')
      writeFileSync(fakeDshScript, `
import http from 'node:http'
import { writeFileSync } from 'node:fs'
const portIdx = process.argv.indexOf('--port')
const port = Number(process.argv[portIdx + 1])
const srv = http.createServer((_req, res) => { res.writeHead(200); res.end('ok') })
srv.once('error', (err) => {
  if (err && err.code === 'EADDRINUSE') process.exit(42)
  throw err
})
srv.listen(port, '127.0.0.1', () => {
  writeFileSync(${JSON.stringify(dshStartedMarker)}, String(Date.now()))
})
process.on('SIGTERM', () => { srv.close(() => process.exit(0)) })
setTimeout(() => { srv.close(() => process.exit(0)) }, 20000)
`)

      const session = new UserSessionClient({
        state: {
          serverUrl: `http://127.0.0.1:${String(srvPort)}`,
          organization: { id: orgId, name: '迪思矩阵科技有限公司' },
          user: { id: 'u1', name: '马明', email: 'maming@dsmatrix.example' },
          deviceId: 'dev-web-1',
          deviceKind: 'web_cli',
          privateKeyPem: devPrivPem,
          publicKeyDerBase64: devPubDer,
          refreshToken: 'rt-1',
          keys: [orgKey.record],
        },
        accessToken: 'at-1',
        accessExpiresInSeconds: 3600,
        stateFile: join(work, 'user-state.enc.json'),
        masterKey: randomBytes(32),
      })

      let dshStartedBeforePluginSync = false
      let pluginSyncRan = false
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const freeDshPort = await probeFreePort()
        rmSync(dshStartedMarker, { force: true })
        dshStartedBeforePluginSync = false
        pluginSyncRan = false
        const ac = new AbortController()
        let runDone = false
        const runPromise = runWebHost({
          session,
          dataDir: join(work, `data-${String(attempt)}`),
          builtinPlugins: {},
          host: '127.0.0.1',
          port: freeDshPort,
          webManaged: false,
          dshBin: fakeDshScript,
          signal: ac.signal,
          runPluginCommand: async (args) => {
            dshStartedBeforePluginSync = existsSync(dshStartedMarker)
            pluginSyncRan = args.includes('bg-required@1.0.0')
            ac.abort()
            return { ok: true, output: 'ok' }
          },
        }).finally(() => { runDone = true })

        const deadline = Date.now() + 10_000
        while (!pluginSyncRan && !runDone && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50))
        }
        ac.abort()
        const hostOutcome = await runPromise
        if (pluginSyncRan || hostOutcome.exitCode !== 42) break
      }
      assert.equal(pluginSyncRan, true, 'background plugin sync must run after dsh starts')
      assert.equal(dshStartedBeforePluginSync, true, 'dsh must spawn and listen before background plugin sync runs')
      console.log('✓ runWebHost non-blocking startup and post-listen background plugin sync verified')
    } finally {
      stubServer.closeAllConnections?.()
      await new Promise((r) => stubServer.close(r))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Server market packument and index honor allowlisted orchestrator.internalServerUrl without reflecting untrusted Host headers', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-market-origin-'))
    const padOctal = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0'
    const tarHeader = (name, size) => {
      const h = Buffer.alloc(512, 0)
      Buffer.from(name, 'utf8').copy(h, 0, 0, 100)
      Buffer.from(padOctal(0o644, 8)).copy(h, 100)
      Buffer.from(padOctal(0, 8)).copy(h, 108)
      Buffer.from(padOctal(0, 8)).copy(h, 116)
      Buffer.from(padOctal(size, 12)).copy(h, 124)
      Buffer.from(padOctal(Math.floor(Date.now() / 1000), 12)).copy(h, 136)
      h.fill(0x20, 148, 156)
      h[156] = '0'.charCodeAt(0)
      Buffer.from('ustar\0').copy(h, 257)
      Buffer.from('00').copy(h, 263)
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += h[i]
      Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ').copy(h, 148)
      return h
    }
    const pkgJson = Buffer.from(JSON.stringify({
      name: 'hosted-ctx',
      version: '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    const pad = Buffer.alloc((512 - (pkgJson.length % 512)) % 512, 0)
    const tgz = gzipSync(Buffer.concat([tarHeader('package/package.json', pkgJson.length), pkgJson, pad, Buffer.alloc(1024, 0)]))

    const config = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:18080',
      DSMATRIX_SERVER_SECRET: 's'.repeat(64),
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: 'tenant-market-origin',
      DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
      DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_BOOTSTRAP_TOKEN: 'boot-token-1',
      DSMATRIX_ORCHESTRATOR_URL: 'http://127.0.0.1:19999',
      DSMATRIX_ORCHESTRATOR_TOKEN: 'o'.repeat(40),
      DSMATRIX_INTERNAL_SERVER_URL: 'http://host.docker.internal:18080',
    })
    let db
    let app
    try {
      db = await openDb(`sqlite:${join(work, 'server.db')}`)
      app = await createApp({ config, db })
      const base = await app.listen()
      const port = Number(new URL(base).port)
      const user = await app.store.createUser({ email: 'member@dsmatrix.example', name: '马明', role: 'member' })
      await app.market.uploadPackage(tgz, {}, 'admin')
      const pubReg = app.market.registryUrl(user.id)
      const tokenPath = new URL(pubReg).pathname
      const indexPath = new URL(app.market.indexUrl(user.id)).pathname

      const getWithHost = (path, hostHeader) => new Promise((resolveReq, rejectReq) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path,
          method: 'GET',
          headers: { host: hostHeader },
        }, (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => resolveReq({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
        })
        req.on('error', rejectReq)
        req.end()
      })

      const internalPack = await getWithHost(`${tokenPath}hosted-ctx`, 'host.docker.internal:18080')
      assert.equal(internalPack.status, 200)
      assert.ok(internalPack.body.versions['1.0.0'].dist.tarball.startsWith('http://host.docker.internal:18080/v1/market/'))

      const publicPack = await getWithHost(`${tokenPath}hosted-ctx`, '127.0.0.1:18080')
      assert.equal(publicPack.status, 200)
      assert.ok(publicPack.body.versions['1.0.0'].dist.tarball.startsWith('http://127.0.0.1:18080/v1/market/'))

      const spoofedPack = await getWithHost(`${tokenPath}hosted-ctx`, 'evil.example:18080')
      assert.equal(spoofedPack.status, 200)
      assert.ok(spoofedPack.body.versions['1.0.0'].dist.tarball.startsWith('http://127.0.0.1:18080/v1/market/'), 'untrusted Host header must never be reflected in packument tarball URL')

      const internalIndex = await getWithHost(indexPath, 'host.docker.internal:18080')
      assert.equal(internalIndex.status, 200)
      assert.ok(internalIndex.body.plugins[0].versions[0].source.registry.startsWith('http://host.docker.internal:18080/v1/market/'))
      const spoofedIndex = await getWithHost(indexPath, 'evil.example:18080')
      assert.equal(spoofedIndex.status, 200)
      assert.ok(spoofedIndex.body.plugins[0].versions[0].source.registry.startsWith('http://127.0.0.1:18080/v1/market/'))
      console.log('✓ server market packument and index internalServerUrl allowlist and Host spoofing protection verified')
    } finally {
      if (app !== undefined) {
        await app.close()
      } else if (db !== undefined) {
        await db.close()
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
