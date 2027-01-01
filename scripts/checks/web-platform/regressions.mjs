import assert from 'node:assert/strict'
import { registerNoVncTakeoverE2eTests } from './novnc-takeover-e2e.mjs'
import { registerReviewRc14WebPlatformTests } from './review-rc14-regressions.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createBrowserPoolClient } from '@dsmatrix/browser-pool'
import { createDockerDriver, createKubernetesDriver } from '@dsmatrix/orchestrator'
import { defaultWorkspaceVolumeRef } from '../../../packages/orchestrator/src/driver-common.ts'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { ORCHESTRATOR_TOKEN, SERVER_SECRET } from './harness.mjs'

export function registerRegressionsTests() {
  test('2.3.0-rc.7 regression: Docker bindHost auto, Compose/Dockerfile/K8s hardening, browser-pool interact egress sync, WS session activity & revocation (Issues 15-18, 20-21, 30)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-rc7-'))
    const repoRoot = resolve(import.meta.dirname, '../../..')
    let dockerStub
    let k8sStub
    let poolStub
    let db
    let app
    try {
      // --- Issue 15: docker-driver bindHost='auto' resolves Docker bridge gateway vs loopback fallback ---
      const createdPortBindings = []
      const createdNetworks = []
      const containers = new Map()
      const networkState = {
        'dsmatrix-exec-net': { Name: 'dsmatrix-exec-net', Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } },
      }
      let nextNetworkCreateConflict = false
      dockerStub = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(body === undefined ? '' : JSON.stringify(body))
          }
          if (req.method === 'POST' && url.pathname === '/networks/create') {
            const spec = JSON.parse(raw)
            createdNetworks.push(spec)
            networkState[spec.Name] = { Name: spec.Name, Internal: spec.Internal === true, Options: spec.Options ?? {} }
            if (nextNetworkCreateConflict) {
              nextNetworkCreateConflict = false
              send(409, { message: `network with name ${spec.Name} already exists` })
              return
            }
            send(201, { Id: `net_${spec.Name}` })
            return
          }
          if (req.method === 'GET' && url.pathname === '/networks/bridge') {
            send(200, { Name: 'bridge', IPAM: { Config: [{ Subnet: '172.17.0.0/16', Gateway: '172.17.0.1' }] } })
            return
          }
          const netGetMatch = /^\/networks\/([^/]+)$/u.exec(url.pathname)
          if (req.method === 'GET' && netGetMatch !== null) {
            const netName = decodeURIComponent(netGetMatch[1])
            const netEntry = networkState[netName]
            if (netEntry === undefined) {
              send(404, { message: `network ${netName} not found` })
              return
            }
            send(200, netEntry)
            return
          }
          if (req.method === 'GET' && url.pathname.startsWith('/volumes/')) {
            send(404, { message: 'not found' })
            return
          }
          if (req.method === 'POST' && url.pathname === '/volumes/create') {
            send(201, { Name: JSON.parse(raw).Name })
            return
          }
          if (req.method === 'POST' && url.pathname === '/containers/create') {
            const name = url.searchParams.get('name')
            const spec = JSON.parse(raw)
            createdPortBindings.push({ name, bindings: spec.HostConfig.PortBindings })
            containers.set(name, { Id: `cid_${name}`, Config: { Labels: spec.Labels }, State: { Running: false } })
            send(201, { Id: `cid_${name}` })
            return
          }
          const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(url.pathname)
          if (req.method === 'POST' && startMatch) {
            const c = containers.get(decodeURIComponent(startMatch[1]))
            if (c) c.State.Running = true
            res.writeHead(204)
            res.end()
            return
          }
          const jsonMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
          if (req.method === 'GET' && jsonMatch) {
            const c = containers.get(decodeURIComponent(jsonMatch[1]))
            if (!c) { send(404, { message: 'not found' }); return }
            send(200, {
              ...c,
              NetworkSettings: { Ports: { '3080/tcp': [{ HostPort: '43080' }] } },
            })
            return
          }
          send(200, {})
        })
      })
      await new Promise((ok) => dockerStub.listen(0, '127.0.0.1', ok))
      const dockerBase = `http://127.0.0.1:${String(dockerStub.address().port)}`

      const mkEnsureReq = (wsId) => ({
        tenantId: 't1',
        userId: 'u1',
        workspaceId: wsId,
        volumeRef: defaultWorkspaceVolumeRef(wsId),
        image: 'dsmatrix-web:latest',
        cpus: 1,
        memoryLimitBytes: 512 * 1024 * 1024,
        diskQuotaBytes: 1024 * 1024 * 1024,
        pidsLimit: 128,
        publicUrl: 'https://dsmatrix.example.com',
        trustedHost: 'dsmatrix.example.com',
      })

      const linuxAutoDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        bindHost: 'auto',
        returnHost: 'host.docker.internal',
        dnsLookup: async () => '172.17.0.1',
        probeReady: async () => true,
      })
      await linuxAutoDriver.ensure(mkEnsureReq('ws_auto_linux'))
      assert.equal(createdPortBindings[0].bindings['3080/tcp'][0].HostIp, '172.17.0.1', 'Issue 15: Linux auto bindHost must bind matching bridge gateway IP')

      const desktopAutoDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        bindHost: 'auto',
        returnHost: 'host.docker.internal',
        dnsLookup: async () => '192.168.65.254',
        probeReady: async () => true,
      })
      await desktopAutoDriver.ensure(mkEnsureReq('ws_auto_desktop'))
      assert.equal(createdPortBindings[1].bindings['3080/tcp'][0].HostIp, '127.0.0.1', 'Issue 15: non-bridge returnHost must fall back to 127.0.0.1')

      // Blind-review Issue 6: transient DNS failure during auto bindHost lookup must NOT poison cache with 127.0.0.1.
      let transientDnsAttempts = 0
      const retryBindDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        bindHost: 'auto',
        returnHost: 'host.docker.internal',
        dnsLookup: async () => {
          transientDnsAttempts += 1
          if (transientDnsAttempts === 1) throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' })
          return '172.17.0.1'
        },
        probeReady: async () => true,
      })
      await retryBindDriver.ensure(mkEnsureReq('ws_auto_transient_1'))
      assert.equal(createdPortBindings[2].bindings['3080/tcp'][0].HostIp, '127.0.0.1', 'Issue 6: first call falls back to 127.0.0.1 on transient DNS error')
      await retryBindDriver.ensure(mkEnsureReq('ws_auto_transient_2'))
      assert.equal(createdPortBindings[3].bindings['3080/tcp'][0].HostIp, '172.17.0.1', 'Issue 6: subsequent call retries DNS and resolves bridge IP without cache poisoning')
      assert.equal(transientDnsAttempts, 2)

      // Missing exec network (e.g. Compose started with --profile web only) is auto-created with enable_icc=false and verified.
      delete networkState['dsmatrix-exec-net']
      const autoNetDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        probeReady: async () => true,
      })
      await autoNetDriver.ensure(mkEnsureReq('ws_auto_net'))
      assert.equal(createdNetworks.length, 1, 'missing exec network must be auto-created on 404')
      assert.equal(createdNetworks[0].Name, 'dsmatrix-exec-net')
      assert.equal(createdNetworks[0].Driver, 'bridge')
      assert.equal(createdNetworks[0].Internal, false)
      assert.equal(createdNetworks[0].Options?.['com.docker.network.bridge.enable_icc'], 'false')
      assert.equal(createdNetworks[0].Labels?.['dsmatrix.managed'], '1')

      // Concurrent creator 409 Conflict race still re-verifies GET /networks/:name and succeeds.
      delete networkState['dsmatrix-exec-net']
      nextNetworkCreateConflict = true
      const raceNetDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-net',
        probeReady: async () => true,
      })
      await raceNetDriver.ensure(mkEnsureReq('ws_race_net'))
      assert.equal(createdNetworks.length, 2)

      // Pre-existing misconfigured exec network (missing enable_icc=false or Internal=true) must still fail closed.
      networkState['dsmatrix-exec-bad-icc'] = { Name: 'dsmatrix-exec-bad-icc', Internal: false, Options: {} }
      const badIccDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-bad-icc',
        probeReady: async () => true,
      })
      await assert.rejects(
        () => badIccDriver.ensure(mkEnsureReq('ws_bad_icc')),
        /enable_icc=false/u,
        'pre-existing exec network without enable_icc=false must still fail closed',
      )
      networkState['dsmatrix-exec-internal'] = {
        Name: 'dsmatrix-exec-internal',
        Internal: true,
        Options: { 'com.docker.network.bridge.enable_icc': 'false' },
      }
      const internalNetDriver = createDockerDriver({
        httpBaseUrl: dockerBase,
        execNetwork: 'dsmatrix-exec-internal',
        probeReady: async () => true,
      })
      await assert.rejects(
        () => internalNetDriver.ensure(mkEnsureReq('ws_internal_net')),
        /must not be internal: true/u,
        'pre-existing internal exec network must still fail closed',
      )

      // --- Issues 15-18: Compose, Dockerfiles, K8s driver & K8s manifests ---
      const composeYml = readFileSync(join(repoRoot, 'deploy/docker-compose.yml'), 'utf8')
      const offlineComposeYml = readFileSync(join(repoRoot, 'deploy/offline/compose.yaml'), 'utf8')
      assert.match(composeYml, /dsmatrix-runner-net:/, 'Issue 15: docker-compose.yml must define dsmatrix-runner-net')
      assert.match(composeYml, /DSMATRIX_ORCHESTRATOR_BIND_HOST:\s*\$\{DSMATRIX_ORCHESTRATOR_BIND_HOST:-auto\}/)
      assert.match(offlineComposeYml, /dsmatrix-runner-net:/, 'Issue 15: offline compose.yaml must define dsmatrix-runner-net')
      assert.match(offlineComposeYml, /DSMATRIX_SERVER_URL:\s*\$\{DSMATRIX_SERVER_URL:-http:\/\/server:8080\}/, 'Issue 15: offline runner must target http://server:8080')
      for (const [label, yml] of [['docker-compose.yml', composeYml], ['offline/compose.yaml', offlineComposeYml]]) {
        assert.match(yml, /server-data-init:[\s\S]*network_mode:\s*none[\s\S]*cap_drop:[\s\S]*-\s*ALL[\s\S]*CHOWN[\s\S]*FOWNER[\s\S]*DAC_OVERRIDE[\s\S]*no-new-privileges:true/u, `Issue 7: ${label} must define hardened server-data-init`)
        assert.match(yml, /runner-data-init:[\s\S]*network_mode:\s*none[\s\S]*cap_drop:[\s\S]*-\s*ALL[\s\S]*CHOWN[\s\S]*FOWNER[\s\S]*DAC_OVERRIDE[\s\S]*no-new-privileges:true/u, `Issue 7: ${label} must define hardened runner-data-init`)
        assert.match(yml, /server-data-init:\s*\r?\n\s*condition:\s*service_completed_successfully/u, `Issue 7: ${label} server must wait for server-data-init`)
        assert.match(yml, /runner-data-init:\s*\r?\n\s*condition:\s*service_completed_successfully/u, `Issue 7: ${label} runner must wait for runner-data-init`)
        assert.equal(yml.includes('-maxdepth 2'), false, `${label} init containers must scan full volume tree rather than -maxdepth 2`)
        assert.match(yml, /find \/data -xdev \\\( ! -user 10001 -o ! -group 10001 \\\) -exec chown -h 10001:10001 \{\} \+/u, `${label} server-data-init must reconcile single filesystem with find -xdev -exec chown -h`)
        assert.match(yml, /find \/data\/runner -xdev \\\( ! -user 10001 -o ! -group 10001 \\\) -exec chown -h 10001:10001 \{\} \+/u, `${label} runner-data-init must reconcile single filesystem with find -xdev -exec chown -h`)
      }

      // Verify server startup storage permission preflight surfaces actionable chown guidance on EACCES
      // including nested sharded directories and non-KB storage roots, while skipping symlinks.
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const { symlinkSync } = await import('node:fs')
        const { checkStoragePermissions, formatStoragePreflightWarning } = await import('../../../apps/server/src/storage-preflight.ts')
        const preflightDir = join(work, 'preflight-data')
        const kbDefaultDir = join(preflightDir, 'knowledge-blobs', 'default')
        const kbDeepShard = join(kbDefaultDir, 'aa', 'bb')
        const runtimeLockedDir = join(preflightDir, 'runtime-packs', 'agent', 'locked')
        const externalLockedDir = join(work, 'external-locked-dir')
        mkdirSync(kbDeepShard, { recursive: true })
        mkdirSync(runtimeLockedDir, { recursive: true })
        mkdirSync(externalLockedDir, { recursive: true })
        symlinkSync(externalLockedDir, join(kbDefaultDir, 'outside-link'))
        chmodSync(externalLockedDir, 0o000)
        chmodSync(kbDeepShard, 0o000)
        chmodSync(runtimeLockedDir, 0o000)
        try {
          const preflightCfg = loadConfig({
            PORT: '0',
            DATABASE_URL: `sqlite:${join(preflightDir, 'test.sqlite')}`,
            DSMATRIX_SERVER_SECRET: SERVER_SECRET,
            DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:8080',
            DSMATRIX_TENANT_ID: 'default',
            DSMATRIX_KNOWLEDGE_DIR: join(preflightDir, 'knowledge-blobs'),
            DSMATRIX_RUNTIME_PACKS_DIR: join(preflightDir, 'runtime-packs'),
            DSMATRIX_CLIENT_RELEASES_DIR: join(preflightDir, 'client-releases'),
            DSMATRIX_ARTIFACTS_DIR: join(preflightDir, 'artifact-blobs'),
          })
          const deepIssues = checkStoragePermissions(preflightCfg)
          assert.ok(deepIssues.some((i) => i.path === kbDeepShard && i.code === 'EACCES'), 'preflight must detect deep sharded knowledge directory')
          assert.ok(deepIssues.some((i) => i.path === runtimeLockedDir && i.code === 'EACCES'), 'preflight must detect unreadable nested runtime-packs directory')
          assert.equal(deepIssues.some((i) => i.path.includes('outside-link') || i.path === externalLockedDir), false, 'preflight must skip symlinks')
          chmodSync(kbDeepShard, 0o700)
          chmodSync(runtimeLockedDir, 0o700)
          chmodSync(kbDefaultDir, 0o000)
          const issues = checkStoragePermissions(preflightCfg)
          assert.ok(issues.some((i) => i.path === kbDefaultDir && i.code === 'EACCES'), 'preflight must detect unreadable knowledge-blobs/default')
          const warning = formatStoragePreflightWarning(issues)
          assert.match(warning, /\[server:storage-preflight\]/u)
          assert.match(warning, /10001:10001/u)
          assert.match(warning, /chown -R -P -h 10001:10001 \/data/u)
          chmodSync(kbDefaultDir, 0o700)
          assert.deepEqual(checkStoragePermissions(preflightCfg), [], 'preflight must pass once directory permissions are restored')
        } finally {
          chmodSync(kbDefaultDir, 0o700)
          chmodSync(kbDeepShard, 0o700)
          chmodSync(runtimeLockedDir, 0o700)
          chmodSync(externalLockedDir, 0o700)
        }
      }
      const litellmSection = composeYml.split(/\r?\n  litellm:\r?\n/u)[1]?.split(/\r?\n  [a-z-]+:\r?\n/u)[0] ?? ''
      assert.equal(litellmSection.includes('server-data-init'), false, 'Issue 7: litellm must not depend on server-data-init')

      for (const df of [
        'apps/server/Dockerfile',
        'deploy/Dockerfile.orchestrator',
        'deploy/Dockerfile.runner',
        'deploy/Dockerfile.web',
        'deploy/Dockerfile.virtual-desktop',
      ]) {
        const content = readFileSync(join(repoRoot, df), 'utf8')
        assert.match(content, /^USER 10001:10001$/mu, `Issue 16: ${df} must run as numeric USER 10001:10001`)
        if (df === 'deploy/Dockerfile.web' || df === 'deploy/Dockerfile.virtual-desktop' || df === 'deploy/Dockerfile.runner') {
          assert.match(content, /TINI_SUBREAPER=1/u, `${df} must set TINI_SUBREAPER=1 for tini subreaper registration`)
        }
      }

      const k8sWorkloads = readFileSync(join(repoRoot, 'deploy/k8s/workloads.yaml'), 'utf8')
      const k8sRbac = readFileSync(join(repoRoot, 'deploy/k8s/rbac.yaml'), 'utf8')
      assert.match(k8sWorkloads, /kind: StatefulSet[\s\S]*name: dsmatrix-runner/, 'Issue 17: dsmatrix-runner must be a StatefulSet')
      assert.match(k8sWorkloads, /volumeClaimTemplates:[\s\S]*name: runner-data/, 'Issue 17: dsmatrix-runner must persist /data/runner via PVC')
      assert.equal((k8sWorkloads.match(/runAsUser:\s*10001/gu) ?? []).length >= 5, true, 'Issue 16: all K8s workloads must specify runAsUser: 10001')
      assert.match(k8sRbac, /resources:\s*\['persistentvolumeclaims'\][\s\S]*'patch'/, 'Issue 18: orchestrator RBAC must grant patch on persistentvolumeclaims')

      let capturedPodSpec = null
      k8sStub = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const send = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(JSON.stringify(body))
          }
          if (req.method === 'GET' && url.pathname.includes('/persistentvolumeclaims/')) {
            send(404, { code: 404 })
            return
          }
          if (req.method === 'POST' && url.pathname.endsWith('/persistentvolumeclaims')) {
            send(201, JSON.parse(raw))
            return
          }
          if (req.method === 'GET' && url.pathname.includes('/pods/')) {
            if (capturedPodSpec === null) { send(404, { code: 404 }); return }
            send(200, {
              ...capturedPodSpec,
              status: { phase: 'Running', podIP: '10.244.0.15', conditions: [{ type: 'Ready', status: 'True' }] },
            })
            return
          }
          if (req.method === 'POST' && url.pathname.endsWith('/pods')) {
            capturedPodSpec = JSON.parse(raw)
            send(201, capturedPodSpec)
            return
          }
          send(200, { items: [] })
        })
      })
      await new Promise((ok) => k8sStub.listen(0, '127.0.0.1', ok))
      const k8sDriver = createKubernetesDriver({
        apiBaseUrl: `http://127.0.0.1:${String(k8sStub.address().port)}`,
        namespace: 'dsmatrix-workspaces',
        bearerToken: 'test-k8s-token',
        probeReady: async () => true,
      })
      await k8sDriver.ensure(mkEnsureReq('ws_k8s_uid'))
      assert.equal(capturedPodSpec?.spec?.securityContext?.runAsUser, 10001, 'Issue 16: K8s workspace pod must set runAsUser=10001')
      assert.equal(capturedPodSpec?.spec?.securityContext?.runAsGroup, 10001, 'Issue 16: K8s workspace pod must set runAsGroup=10001')
      assert.equal(capturedPodSpec?.spec?.securityContext?.fsGroup, 10001, 'Issue 16: K8s workspace pod must set fsGroup=10001')

      // --- Issues 20, 21 & 30: browser-pool interact egress sync, web session activity & multi-replica revocation ---
      const poolCalls = []
      poolStub = createServer((req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          poolCalls.push({ path: req.url, body: parsed })
          res.writeHead(200, { 'content-type': 'application/json' })
          const poolResp = {
            browserSessionId: 'bps_egress_sync',
            finalUrl: parsed.url ?? 'https://a.example/',
            title: 'T',
            textSummary: 'ok',
            interactiveElements: [],
            blockedEvents: [],
            expiresAt: Date.now() + 30_000,
            sessionExpiresAt: Date.now() + 60_000,
          }
          res.end(JSON.stringify(poolResp))
        })
      })
      await new Promise((ok) => poolStub.listen(0, '127.0.0.1', ok))
      const poolStubUrl = `http://127.0.0.1:${String(poolStub.address().port)}`

      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'ws-rev.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.web-rc7.local',
        DSMATRIX_TENANT_ID: `t_web_rc7_${randomBytes(3).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-web-rc7-0123456789abcdef',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: poolStubUrl,
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        DSMATRIX_BROWSER_POOL_URL: poolStubUrl,
        DSMATRIX_BROWSER_POOL_TOKEN: 'bpool-rc7-token-0123456789abcdef',
        DSMATRIX_WEB_SESSION_IDLE_MINUTES: '10',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const revEvents = []
      const unlisten = app.revisionNotifier.subscribe((reason) => { revEvents.push(reason) })
      const base = await app.listen()
      config.publicUrl = base

      const boot = await fetch(`${base}/admin/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'boot-web-rc7-0123456789abcdef' }),
      })
      const adminCookie = (boot.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
      const uRes = await fetch(`${base}/admin/api/users`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Web用户', email: 'webu@rc7.test' }),
      })
      const webUser = await uRes.json()

      // Issue 20: real createBrowserGateway propagates tightened and cleared (null) egressPolicy on interact
      const { createBrowserGateway } = await import('../../../apps/server/src/browser-gateway.ts')
      const testGw = createBrowserGateway({
        db,
        config,
        store: app.store,
        securityStore: app.securityStore,
        composer: app.composer,
      })
      const caller = {
        kind: 'device',
        person: { id: webUser.id, tenant_id: app.store.tenantId, name: webUser.name, email: webUser.email, role: 'member', status: 'active', account_kind: 'human', department_id: null, owner_user_id: null, has_password: false, attributes: {} },
        deviceId: 'dev_rc7_egress',
        runnerId: null,
        runId: null,
        ownerKey: `user:${webUser.id}`,
        actorType: 'user',
        actorId: webUser.id,
        browserPoolEnabled: true,
        networkDenied: false,
      }
      await app.securityStore.updatePolicy({ clientGuardrails: { network: { egress: { allowDomains: ['a.example'] } } } }, 'sys')
      const navRes = await testGw.navigate(caller, { url: 'https://a.example/' })
      await app.securityStore.updatePolicy({ clientGuardrails: { network: { egress: { allowDomains: ['b.example'] } } } }, 'sys')
      await testGw.interact(caller, { browserSessionId: navRes.browserSessionId, action: 'click', selector: '#go' })
      await app.securityStore.updatePolicy({ clientGuardrails: { network: { egress: { allowDomains: [], denyDomains: [], allowedCidrs: [], hostnameAllowlist: [], intranetSuffixes: [], allowIntranetHttp: false } } } }, 'sys')
      await testGw.interact(caller, { browserSessionId: navRes.browserSessionId, action: 'click', selector: '#go2' })
      const directPoolClient = createBrowserPoolClient({
        baseUrl: poolStubUrl,
        token: 'bpool-rc7-token-0123456789abcdef',
      })
      await directPoolClient.interact({ browserSessionId: navRes.browserSessionId, action: 'click', selector: '#clear', egressPolicy: null })
      await testGw.shutdown()

      const interactCalls = poolCalls.filter((c) => c.path?.includes('/interact'))
      assert.equal(interactCalls.length, 3)
      assert.deepEqual(interactCalls[0].body.egressPolicy?.allowDomains, ['b.example'], 'Issue 20: interact must push updated egressPolicy')
      assert.deepEqual(interactCalls[1].body.egressPolicy?.allowDomains, [], 'Issue 20: interact must push cleared allowDomains')
      assert.equal(interactCalls[2].body.egressPolicy, null, 'Issue 20: browser-pool client must forward explicit null egressPolicy')

      // Issues 21 & 30: web session activity tracking + multi-replica ws_rev_s: revocation broadcast
      const { WEB_COOKIE } = await import('../../../apps/server/src/web-proxy.ts')
      const orgIdleRes = await fetch(`${base}/admin/api/organization`, {
        method: 'PATCH',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ idleTimeoutEnabled: true, idleTimeoutMinutes: 15 }),
      })
      assert.equal(orgIdleRes.status, 200)
      const sess = await app.auth.webSession(caller.person)
      const sidRow = await db.get('SELECT id, last_active_at, created_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sess.sessionId])
      assert.ok(sidRow?.id)
      assert.equal(await app.auth.checkWebSessionActive(sidRow.id), 'ok')
      const bumpedAt = Number(sidRow.last_active_at ?? sidRow.created_at) + 120_000
      assert.equal(await app.auth.touchWebSessionActivity(sidRow.id, bumpedAt), 'ok')
      const afterTouch = await db.get('SELECT last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sidRow.id])
      assert.equal(Number(afterTouch.last_active_at), bumpedAt, 'Issue 21: touchWebSessionActivity must refresh last_active_at')

      const logoutRes = await fetch(`${base}/v1/auth/web-logout`, {
        method: 'POST',
        headers: { cookie: `${WEB_COOKIE}=${sess.cookie}` },
      })
      assert.equal(logoutRes.status, 200)
      const revSessionId = `ws_rev_s:${sidRow.id}`
      const revDeadline = Date.now() + 2_000
      while (!revEvents.includes(revSessionId) && Date.now() < revDeadline) {
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.ok(revEvents.includes(revSessionId), 'Issue 30: web-logout must broadcast ws_rev_s: revocation event')

      // Idle timeout expiration also reports idle_expired and broadcasts ws_rev_s:
      const sess2 = await app.auth.webSession(caller.person)
      assert.equal(await app.auth.checkWebSessionActive(sess2.sessionId, Date.now() + 16 * 60_000), 'idle_expired', 'Issue 21: idle web session past idle TTL must be reported idle_expired')
      const revSessionId2 = `ws_rev_s:${sess2.sessionId}`
      const revDeadline2 = Date.now() + 2_000
      while (!revEvents.includes(revSessionId2) && Date.now() < revDeadline2) {
        await new Promise((r) => setTimeout(r, 30))
      }
      assert.ok(revEvents.includes(revSessionId2), 'Issue 21/30: idle expiry must broadcast ws_rev_s: revocation event')
      unlisten()

      // Blind-review Issue 3: upstream WS frames (>64B) must NOT bump sessions.last_active_at, whereas client WS frames (>64B) MUST bump it.
      const wsUpstreamSockets = new Set()
      let wsUpstreamReceivedClientFrame = false
      const wsUpstream = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
      wsUpstream.on('upgrade', (req, socket) => {
        const key = String(req.headers['sec-websocket-key'] ?? '')
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        wsUpstreamSockets.add(socket)
        socket.on('data', (buf) => {
          if (buf.length >= 66) wsUpstreamReceivedClientFrame = true
        })
        socket.on('close', () => wsUpstreamSockets.delete(socket))
      })
      await new Promise((ok) => wsUpstream.listen(0, '127.0.0.1', ok))
      const wsUpstreamUrl = `http://127.0.0.1:${String(wsUpstream.address().port)}`
      let clientSock
      try {
        const wsRec = await app.webWorkspaceStore.getOrCreateWorkspace(caller.person.id, {
          diskQuotaBytes: 1024 * 1024 * 1024,
          memoryLimitBytes: 512 * 1024 * 1024,
        })
        await app.webWorkspaceStore.updateWorkspace(wsRec.id, {
          status: 'running',
          internalEndpoint: wsUpstreamUrl,
          lastActiveAt: Date.now(),
        })
        const sessWs = await app.auth.webSession(caller.person)
        const baseParsed = new URL(base)
        const wsKey = randomBytes(16).toString('base64')
        clientSock = net.connect({ host: baseParsed.hostname, port: Number(baseParsed.port) })
        await new Promise((resolveConn, rejectConn) => {
          let headBuf = ''
          clientSock.once('error', rejectConn)
          clientSock.on('connect', () => {
            clientSock.write(
              `GET /app/${wsRec.id}/ws HTTP/1.1\r\n`
              + `Host: ${baseParsed.host}\r\n`
              + 'Upgrade: websocket\r\n'
              + 'Connection: Upgrade\r\n'
              + `Sec-WebSocket-Key: ${wsKey}\r\n`
              + 'Sec-WebSocket-Version: 13\r\n'
              + `Origin: ${baseParsed.origin}\r\n`
              + `Cookie: ${WEB_COOKIE}=${sessWs.cookie}\r\n\r\n`,
            )
          })
          const onData = (chunk) => {
            headBuf += chunk.toString('latin1')
            if (headBuf.includes('\r\n\r\n')) {
              clientSock.off('data', onData)
              if (!headBuf.startsWith('HTTP/1.1 101 ')) {
                rejectConn(new Error(`expected 101 upgrade, got: ${headBuf.slice(0, 200)}`))
                return
              }
              resolveConn()
            }
          }
          clientSock.on('data', onData)
          clientSock.once('close', () => rejectConn(new Error(`socket closed before 101: ${headBuf.slice(0, 200)}`)))
        })
        const upWaitEnd = Date.now() + 2_000
        while (wsUpstreamSockets.size === 0 && Date.now() < upWaitEnd) await new Promise((r) => setTimeout(r, 20))
        assert.equal(wsUpstreamSockets.size, 1)
        const backdatedActiveAt = Date.now() - 120_000
        await db.run('UPDATE sessions SET last_active_at = $1 WHERE tenant_id = $2 AND id = $3', [backdatedActiveAt, app.store.tenantId, sessWs.sessionId])

        // 1) Upstream pushes a 90-byte unmasked WS text frame -> must NOT bump last_active_at.
        const upPayload = Buffer.from('U'.repeat(90), 'utf8')
        const upFrame = Buffer.concat([Buffer.from([0x81, upPayload.length]), upPayload])
        const [upSock] = [...wsUpstreamSockets]
        upSock.write(upFrame)
        await new Promise((r) => setTimeout(r, 150))
        const afterUpstreamRow = await db.get('SELECT last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sessWs.sessionId])
        assert.equal(Number(afterUpstreamRow.last_active_at), backdatedActiveAt, 'Issue 3: upstream WS frame must NOT refresh web session idle timer')

        // 2) Client sends a 90-byte masked WS text frame -> MUST bump last_active_at.
        const cliPayload = Buffer.from('C'.repeat(90), 'utf8')
        const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
        const masked = Buffer.alloc(cliPayload.length)
        for (let i = 0; i < cliPayload.length; i += 1) masked[i] = cliPayload[i] ^ mask[i % 4]
        const cliFrame = Buffer.concat([Buffer.from([0x81, 0x80 | cliPayload.length]), mask, masked])
        clientSock.write(cliFrame)
        const bumpDeadline = Date.now() + 2_000
        let refreshedAt = backdatedActiveAt
        while (Date.now() < bumpDeadline) {
          const row = await db.get('SELECT last_active_at FROM sessions WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, sessWs.sessionId])
          refreshedAt = Number(row.last_active_at)
          if (refreshedAt > backdatedActiveAt) break
          await new Promise((r) => setTimeout(r, 30))
        }
        assert.equal(wsUpstreamReceivedClientFrame, true)
        assert.ok(refreshedAt > backdatedActiveAt, 'Issue 3: client WS frame must refresh web session idle timer')
      } finally {
        clientSock?.destroy()
        for (const s of wsUpstreamSockets) s.destroy()
        wsUpstream.closeAllConnections?.()
        await new Promise((ok) => wsUpstream.close(ok))
      }

      // --- Review Issue 05: session_catalog whole-row conditional precedence (no stale resurrection, delete-wins ties, revision ordering) ---
      const scUser = (await (await fetch(`${base}/admin/api/users`, {
        method: 'POST',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Catalog用户', email: 'catalog-i05@rc7.test' }),
      })).json())
      const scDeviceId = 'dev_sc_i05'
      const tBase = Date.now()
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: '重要分析会话',
        workspaceLabel: 'repo-a',
        preset: 'default',
        turnCount: 3,
        updatedAt: tBase + 100,
        deletedAt: null,
        revision: 10,
      }])
      // Newer delete arrives (revision 20)
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: 'Untitled',
        turnCount: 3,
        updatedAt: tBase + 100,
        deletedAt: tBase + 200,
        revision: 20,
      }])
      // Stale older live write (revision 15) must NOT resurrect deleted session
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: '旧标题回写',
        turnCount: 4,
        updatedAt: tBase + 150,
        deletedAt: null,
        revision: 15,
      }])
      const afterStale = await app.webWorkspaceStore.listSessionCatalog(scUser.id, { includeDeleted: true })
      const scRow1 = afterStale.find((s) => s.dshSessionId === 'sess_i05_1')
      assert.ok(scRow1?.deletedAt !== null, 'Issue 05: stale live write must not resurrect newer delete')
      assert.equal(scRow1?.title, '重要分析会话', 'Issue 05: placeholder title on delete must not overwrite real title')
      assert.equal(scRow1?.turnCount, 3, 'Issue 05: stale rejected write must not mutate turn_count')

      // Newer live re-create (revision 30) restores session
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_1',
        title: '恢复后的会话',
        turnCount: 5,
        updatedAt: tBase + 300,
        deletedAt: null,
        revision: 30,
      }])
      const afterRestore = await app.webWorkspaceStore.listSessionCatalog(scUser.id, { includeDeleted: false })
      const scRow1Restored = afterRestore.find((s) => s.dshSessionId === 'sess_i05_1')
      assert.equal(scRow1Restored?.title, '恢复后的会话')
      assert.equal(scRow1Restored?.turnCount, 5)

      // Legacy clients without revision (revision=0): same-ms delete beats live write, and same-ms live write cannot resurrect delete
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_tie',
        title: '同毫秒测试',
        turnCount: 1,
        updatedAt: tBase + 500,
        deletedAt: null,
      }])
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_tie',
        title: '同毫秒测试',
        turnCount: 1,
        updatedAt: tBase + 500,
        deletedAt: tBase + 500,
      }])
      await app.webWorkspaceStore.upsertSessionCatalog(scUser.id, scDeviceId, [{
        dshSessionId: 'sess_i05_tie',
        title: '同毫秒回写',
        turnCount: 2,
        updatedAt: tBase + 500,
        deletedAt: null,
      }])
      const afterTie = await app.webWorkspaceStore.listSessionCatalog(scUser.id, { includeDeleted: true })
      const tieRow = afterTie.find((s) => s.dshSessionId === 'sess_i05_tie')
      assert.ok(tieRow?.deletedAt !== null, 'Issue 05: same-ms delete must win and resist same-ms live resurrection')

      // --- Review Issue 33: DB-backed multi-replica browser_sessions (cross-replica ownership, shared quota, cross-replica closeByUser, rolling-restart shutdown) ---
      {
        const replicaConfig = {
          ...config,
          browserPool: {
            ...config.browserPool,
            maxSessions: 2,
            maxPerUser: 1,
            idleTimeoutMs: 30_000,
            sessionTtlMs: 60_000,
          },
        }
        const closedOnPool = []
        let nextPoolSid = 1
        let holdNavigateResolve
        const sharedPoolClient = {
          navigate: async (req) => {
            if (req.url === 'https://hold.example/') {
              await new Promise((r) => { holdNavigateResolve = r })
            }
            const sid = req.browserSessionId ?? `bs_replica_${String(nextPoolSid++)}`
            return {
              browserSessionId: sid,
              finalUrl: req.url,
              title: 'Replica Page',
              textSummary: 'ok',
              interactiveElements: [],
              expiresAt: Date.now() + 30_000,
              sessionExpiresAt: Date.now() + 60_000,
            }
          },
          interact: async (req) => ({
            browserSessionId: req.browserSessionId,
            finalUrl: 'https://a.example/after',
            title: 'After',
            textSummary: 'clicked',
            expiresAt: Date.now() + 30_000,
            sessionExpiresAt: Date.now() + 60_000,
          }),
          screenshot: async () => ({ browserSessionId: 'unused', pngBase64: '', width: 1, height: 1, finalUrl: '', title: '' }),
          closeSession: async (sid) => { closedOnPool.push(sid); return { closed: true } },
        }
        const gwA = createBrowserGateway({ db, config: replicaConfig, store: app.store, securityStore: app.securityStore, composer: app.composer, client: sharedPoolClient })
        const gwB = createBrowserGateway({ db, config: replicaConfig, store: app.store, securityStore: app.securityStore, composer: app.composer, client: sharedPoolClient })
        const repCaller = { ...caller, person: { ...caller.person, id: scUser.id }, actorId: scUser.id, deviceId: 'dev_replica_1', ownerKey: `user:${scUser.id}` }
        const openedOnA = await gwA.navigate(repCaller, { url: 'https://a.example/' })
        // Replica B must recognize session created on Replica A
        const interactedOnB = await gwB.interact(repCaller, { browserSessionId: openedOnA.browserSessionId, action: 'click', selector: '#ok' })
        assert.equal(interactedOnB.browserSessionId, openedOnA.browserSessionId, 'Issue 33: Replica B must interact with session opened on Replica A')
        // Shared maxPerUser=1 enforced across replicas
        await assert.rejects(
          () => gwB.navigate(repCaller, { url: 'https://a.example/second' }),
          (err) => err?.status === 429 && err?.code === 'browser_pool_quota_exceeded',
          'Issue 33: Replica B must enforce shared DB maxPerUser quota',
        )
        // Rolling restart of Replica A must preserve active session for Replica B
        await gwA.shutdown()
        const afterShutdownB = await gwB.interact(repCaller, { browserSessionId: openedOnA.browserSessionId, action: 'click', selector: '#still-alive' })
        assert.equal(afterShutdownB.browserSessionId, openedOnA.browserSessionId, 'Issue 33: Replica A shutdown must not destroy active DB sessions served by Replica B')
        // Cross-replica closeByUser revokes active session
        const gwC = createBrowserGateway({ db, config: replicaConfig, store: app.store, securityStore: app.securityStore, composer: app.composer, client: sharedPoolClient })
        assert.equal(await gwC.closeByUser(scUser.id), 1)
        assert.ok(closedOnPool.includes(openedOnA.browserSessionId))
        await assert.rejects(
          () => gwB.interact(repCaller, { browserSessionId: openedOnA.browserSessionId, action: 'click', selector: '#gone' }),
          (err) => err?.status === 403 && err?.code === 'browser_session_forbidden',
        )
        // Cross-replica closeByUser revokes an in-flight pending reservation before promotion
        const inFlightPromise = gwB.navigate(repCaller, { url: 'https://hold.example/' })
        const waitHoldEnd = Date.now() + 2_000
        while (holdNavigateResolve === undefined && Date.now() < waitHoldEnd) {
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.ok(holdNavigateResolve !== undefined, 'expected in-flight navigate to reach pool')
        await gwC.closeByUser(scUser.id)
        holdNavigateResolve()
        await assert.rejects(
          () => inFlightPromise,
          (err) => err?.status === 403 && err?.code === 'browser_session_revoked',
          'Issue 33: cross-replica closeByUser must revoke in-flight pending reservation and close newly created pool session',
        )
        await gwB.shutdown()
        await gwC.shutdown()
      }

      console.log('✓ 2.3.0-rc.7 web-platform, orchestrator, K8s & browser-pool regressions verified (Issues 15-18, 20-21, 30 + blind-review 3, 6, 7 + Review Issues 05, 33)')
    } finally {
      if (app !== undefined) await app.close().catch(() => undefined)
      else if (db !== undefined) await db.close().catch(() => undefined)
      dockerStub?.closeAllConnections?.()
      k8sStub?.closeAllConnections?.()
      poolStub?.closeAllConnections?.()
      if (dockerStub) await new Promise((ok) => dockerStub.close(ok))
      if (k8sStub) await new Promise((ok) => k8sStub.close(ok))
      if (poolStub) await new Promise((ok) => poolStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('M29-05 regression: web-proxy uses non-keep-alive upstream sockets, retries transient GET reset, closes on truncated HTML, and auth gates readiness on loader.await()', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-web-m29-05-'))
    let db
    let app
    let upstreamServer
    try {
      const seenConnections = []
      let flakyGetCount = 0
      let mode = 'normal'
      upstreamServer = createServer((req, res) => {
        if (req.url?.startsWith('/v1/volumes')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ volumes: [] }))
          return
        }
        seenConnections.push({ url: req.url, method: req.method, connection: req.headers['connection'] })
        if (req.url === '/flaky-get') {
          flakyGetCount += 1
          if (flakyGetCount === 1) {
            req.socket.destroy()
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, attempt: flakyGetCount }))
          return
        }
        if (req.url === '/' && mode === 'truncate-html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': '512' })
          res.write('<html><head><title>DSMatrix</title></head><body>partial')
          setTimeout(() => { req.socket.destroy() }, 30)
          return
        }
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          if (req.url === '/') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            res.end('<!doctype html><html><head><title>DSMatrix</title></head><body>ok</body></html>')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, method: req.method, bytes: Buffer.concat(chunks).byteLength }))
        })
      })
      await new Promise((ok) => upstreamServer.listen(0, '127.0.0.1', ok))
      const upstreamEndpoint = `http://127.0.0.1:${String(upstreamServer.address().port)}`

      db = await openDb(`sqlite:${join(work, 'server.sqlite')}`)
      const cfg = loadConfig({
        PORT: '0',
        DATABASE_URL: `sqlite:${join(work, 'server.sqlite')}`,
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:0',
        DSMATRIX_TENANT_ID: 'default',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_ORCHESTRATOR_URL: upstreamEndpoint,
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
      })
      app = await createApp({ db, config: cfg })
      const base = await app.listen()
      cfg.publicUrl = base

      const user = await app.store.createUser({ email: 'm29@example.com', name: 'M29 User', role: 'member' })
      const loginFlow = await fetch(`${base}/v1/auth/web-login?returnTo=${encodeURIComponent('/app/')}`)
      const loginHtml = await loginFlow.text()
      const flowMatch = /name="flow"\s+value="([^"]+)"/u.exec(loginHtml)
      assert.ok(flowMatch?.[1], 'expected web-login flow id')
      const devResp = await fetch(`${base}/v1/auth/dev`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ flow: flowMatch[1], email: user.email }).toString(),
        redirect: 'manual',
      })
      assert.equal(devResp.status, 302)
      const webCookie = (devResp.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('dsmatrix_web='))
      assert.ok(webCookie, 'expected dsmatrix_web cookie')

      const ws = await app.webWorkspaceStore.getOrCreateWorkspace(user.id, {
        memoryLimitBytes: 512 * 1024 * 1024,
        diskQuotaBytes: 1024 * 1024 * 1024,
      })
      await app.webWorkspaceStore.updateWorkspace(ws.id, {
        status: 'running',
        internalEndpoint: upstreamEndpoint,
      })

      // 1. Upstream requests must use non-keep-alive Connection: close, and bodyless POST (content-length: 0) must not hang.
      const postZeroRes = await fetch(`${base}/app/${ws.id}/api/workbench/getAccount`, {
        method: 'POST',
        headers: { cookie: webCookie, 'content-length': '0' },
      })
      assert.equal(postZeroRes.status, 200)
      assert.deepEqual(await postZeroRes.json(), { ok: true, method: 'POST', bytes: 0 })
      const postConn = seenConnections.find((c) => c.url === '/api/workbench/getAccount')
      assert.equal(postConn?.connection, 'close', 'web-proxy must send Connection: close to avoid stale keep-alive FIN races')

      // 1b. Blind-review 2 P2: GET with a non-zero Content-Length must still forward its body instead of closing early.
      const httpMod = await import('node:http')
      const getWithBodyResult = await new Promise((resolveReq, rejectReq) => {
        const bodyBuf = Buffer.from('{"q":1}', 'utf8')
        const targetUrl = new URL(`${base}/app/${ws.id}/get-with-body`)
        const req = httpMod.request({
          hostname: targetUrl.hostname,
          port: targetUrl.port,
          path: targetUrl.pathname,
          method: 'GET',
          headers: {
            cookie: webCookie,
            'content-type': 'application/json',
            'content-length': String(bodyBuf.byteLength),
          },
        }, (res) => {
          const parts = []
          res.on('data', (c) => parts.push(c))
          res.on('end', () => resolveReq({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString('utf8')) }))
        })
        req.on('error', rejectReq)
        req.end(bodyBuf)
      })
      assert.equal(getWithBodyResult.status, 200)
      assert.deepEqual(getWithBodyResult.body, { ok: true, method: 'GET', bytes: 7 })

      // 2. Transient ECONNRESET on bodyless GET retries once and succeeds.
      const flakyRes = await fetch(`${base}/app/${ws.id}/flaky-get`, {
        headers: { cookie: webCookie },
      })
      assert.equal(flakyRes.status, 200)
      assert.deepEqual(await flakyRes.json(), { ok: true, attempt: 2 })

      // 3. Truncated HTML upstream close during shouldRewriteHtml must return 502 promptly rather than hanging.
      mode = 'truncate-html'
      const tTrunc = Date.now()
      const truncRes = await fetch(`${base}/app/${ws.id}/`, {
        headers: { cookie: webCookie, accept: 'text/html' },
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(truncRes.status, 502, 'truncated upstream HTML must terminate with 502 instead of hanging')
      assert.ok(Date.now() - tTrunc < 4_000)

      // 4. enterprise-host-plugin proxy-ticket readiness gate returns 503 while loader.await() is pending,
      // then accepts requests and mints a session cookie via real HTTP server + ctx.inject(['webServer']).
      const { attachAuthModule } = await import('../../../packages/enterprise-host-plugin/src/auth.ts')
      const { signWorkspaceTicket } = await import('../../../apps/server/src/web-proxy/tickets.ts')
      const ticketSecret = 'test-secret-0123456789abcdef'
      let resolveLoader
      const loaderPromise = new Promise((r) => { resolveLoader = r })
      const reqMiddlewares = []
      const services = new Map([['loader', { await: () => loaderPromise }]])
      const pendingInjects = []
      const hostCtx = {
        get: (key) => services.get(key),
        on: (event, fn) => {
          if (event === 'webserver/request') {
            reqMiddlewares.push(fn)
            return () => {
              const idx = reqMiddlewares.indexOf(fn)
              if (idx >= 0) reqMiddlewares.splice(idx, 1)
            }
          }
          return () => undefined
        },
        inject: (deps, cb) => {
          let activeDisposer
          const tryMount = () => {
            if (activeDisposer !== undefined) return
            if (deps.every((d) => services.has(d))) {
              activeDisposer = cb(hostCtx)
            }
          }
          pendingInjects.push(tryMount)
          tryMount()
          return () => {
            const idx = pendingInjects.indexOf(tryMount)
            if (idx >= 0) pendingInjects.splice(idx, 1)
            if (typeof activeDisposer === 'function') activeDisposer()
            activeDisposer = undefined
          }
        },
      }

      let downstreamHits = 0
      const authHttpServer = createServer((req, res) => {
        const dispatch = async (index) => {
          if (index < reqMiddlewares.length) {
            await reqMiddlewares[index](req, res, () => dispatch(index + 1))
            return
          }
          downstreamHits += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, hits: downstreamHits }))
        }
        void dispatch(0).catch((err) => {
          if (!res.headersSent) res.writeHead(500)
          res.end(String(err))
        })
      })
      await new Promise((ok) => authHttpServer.listen(0, '127.0.0.1', ok))
      const authBase = `http://127.0.0.1:${String(authHttpServer.address().port)}`

      const authHandle = attachAuthModule(hostCtx, {
        enabled: true,
        mode: 'proxy-ticket',
        ticketSecret,
      })
      try {
        // Mount webServer after attachAuthModule so ctx.inject(['webServer']) path is exercised.
        services.set('webServer', { protocol: 'http:' })
        for (const tryMount of [...pendingInjects]) tryMount()
        assert.equal(reqMiddlewares.length, 1, 'ctx.inject([webServer]) must mount webserver/request hook')

        const beforeRes = await fetch(`${authBase}/`)
        assert.equal(beforeRes.status, 503, 'proxy-ticket auth must return 503 while Cordis loader.await() is pending')
        assert.equal(beforeRes.headers.get('retry-after'), '1')
        assert.equal(beforeRes.headers.get('cache-control'), 'no-store')
        assert.equal(await beforeRes.text(), 'workspace starting')
        assert.equal(downstreamHits, 0)

        resolveLoader()
        const validTicket = signWorkspaceTicket(ticketSecret, {
          v: 1,
          tenantId: 't_test',
          userId: 'u_test',
          workspaceId: 'ws_test',
          sessionId: 'sid_test_1',
          iat: Date.now(),
          exp: Date.now() + 60_000,
        })
        let afterRes
        const deadline = Date.now() + 2_000
        while (Date.now() < deadline) {
          const probe = await fetch(`${authBase}/`, {
            headers: { 'x-dsmatrix-ticket': validTicket },
          })
          if (probe.status !== 503) {
            afterRes = probe
            break
          }
          await new Promise((r) => setTimeout(r, 10))
        }
        assert.ok(afterRes !== undefined, 'proxy-ticket auth did not leave 503 after loader.await() settled')
        assert.equal(afterRes.status, 200, 'proxy-ticket auth must dispatch normally once Cordis loader.await() settles')
        assert.ok(
          (afterRes.headers.getSetCookie?.() ?? []).some((c) => c.startsWith('dsh_enterprise_session=')),
          'proxy-ticket auth must mint session cookie on first ready response',
        )
        assert.deepEqual(await afterRes.json(), { ok: true, hits: 1 })
      } finally {
        await authHandle.cleanup()
        assert.equal(reqMiddlewares.length, 0, 'authHandle.cleanup() must dispose injected webserver/request hook')
        authHttpServer.closeAllConnections?.()
        await new Promise((ok) => authHttpServer.close(ok))
      }

      console.log('✓ M29-05 web-proxy non-keep-alive, GET retry, truncated HTML close, and loader readiness gate verified')
    } finally {
      if (app !== undefined) await app.close().catch(() => undefined)
      else if (db !== undefined) await db.close().catch(() => undefined)
      upstreamServer?.closeAllConnections?.()
      if (upstreamServer) await new Promise((ok) => upstreamServer.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  registerReviewRc14WebPlatformTests()
  registerNoVncTakeoverE2eTests()
}
