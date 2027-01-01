import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createDockerDriver, createKubernetesDriver, createOrchestratorClient, createOrchestratorServer } from '@dsmatrix/orchestrator'
import { defaultWorkspaceVolumeRef, isWorkspaceReadyProbeStatus, probeWorkspaceHttpOnce, VOLUME_REF_RE, waitForEndpointReady } from '../../../packages/orchestrator/src/driver-common.ts'
import { ORCHESTRATOR_TOKEN } from './harness.mjs'

export function registerOrchestratorDriversTests() {
  test('standalone orchestrator enforces auth, allowlist, quotas, Docker Engine security options, single-flight ensure, and maxActiveContainers', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-orch-e2e-'))
    const dockerSock = process.platform === 'win32'
      ? `\\\\.\\pipe\\dsmatrix-orch-e2e-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2)}`
      : join(work, 'docker.sock')
    const createdPayloads = []
    const containerStates = new Map()
    const volumes = new Map()
    let createDelayMs = 40

    // Real HTTP-over-Unix-Socket Docker Engine protocol stub.
    const dockerStub = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://docker')
      const method = (req.method ?? 'GET').toUpperCase()
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const body = raw !== '' ? JSON.parse(raw) : {}
        const send = (status, data) => {
          const out = Buffer.from(JSON.stringify(data), 'utf8')
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(out.byteLength) })
          res.end(out)
        }
        if (method === 'GET' && url.pathname === '/networks/dsmatrix-exec-net') {
          send(200, { Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } })
          return
        }
        if (method === 'GET' && url.pathname === '/containers/json') {
          const all = [...containerStates.values()].map((c) => ({
            Id: c.id,
            Names: [`/${c.name}`],
            Labels: c.labels ?? {},
            State: c.running ? 'running' : 'exited',
            Ports: [{ PrivatePort: 3080, PublicPort: c.hostPort }],
          }))
          send(200, all)
          return
        }
        const logsMatch = /^\/containers\/([^/]+)\/logs$/u.exec(url.pathname)
        if (method === 'GET' && logsMatch !== null) {
          const name = decodeURIComponent(logsMatch[1])
          const entry = containerStates.get(name)
          if (entry === undefined) {
            send(404, { message: 'no such container' })
            return
          }
          const logBuf = Buffer.from(entry.logs ?? '', 'utf8')
          const header = Buffer.alloc(8)
          header[0] = 2
          header.writeUInt32BE(logBuf.byteLength, 4)
          const framed = Buffer.concat([header, logBuf])
          res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream', 'content-length': String(framed.byteLength) })
          res.end(framed)
          return
        }
        const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
        if (method === 'GET' && inspectMatch !== null) {
          const name = decodeURIComponent(inspectMatch[1])
          const entry = containerStates.get(name)
          if (entry === undefined) {
            send(404, { message: 'no such container' })
            return
          }
          send(200, {
            Id: entry.id,
            Config: { Labels: entry.labels },
            State: {
              Running: entry.running,
              Status: entry.running ? 'running' : 'exited',
              ExitCode: entry.exitCode ?? 0,
            },
            NetworkSettings: { Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(entry.hostPort) }] } },
          })
          return
        }
        if (method === 'POST' && url.pathname === '/volumes/create') {
          volumes.set(body.Name, { Name: body.Name, Driver: body.Driver, DriverOpts: body.DriverOpts, Labels: body.Labels ?? {} })
          send(201, { Name: body.Name })
          return
        }
        const volGetMatch = /^\/volumes\/([^/]+)$/u.exec(url.pathname)
        if (method === 'GET' && volGetMatch !== null) {
          const volName = decodeURIComponent(volGetMatch[1])
          const entry = volumes.get(volName)
          if (entry === undefined) {
            send(404, { message: 'no such volume' })
            return
          }
          send(200, entry)
          return
        }
        if (method === 'POST' && url.pathname === '/containers/create') {
          const name = url.searchParams.get('name') ?? ''
          setTimeout(() => {
            createdPayloads.push({ name, body })
            const id = `ctr_${createdPayloads.length}`
            const hostPort = 41000 + createdPayloads.length
            containerStates.set(name, { id, name, hostPort, labels: body.Labels ?? {}, running: false })
            send(201, { Id: id })
          }, createDelayMs)
          return
        }
        const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(url.pathname)
        if (method === 'POST' && startMatch !== null) {
          const name = decodeURIComponent(startMatch[1])
          const entry = containerStates.get(name)
          if (entry !== undefined) entry.running = true
          res.writeHead(204).end()
          return
        }
        const waitMatch = /^\/containers\/([^/]+)\/wait$/u.exec(url.pathname)
        if (method === 'POST' && waitMatch !== null) {
          const name = decodeURIComponent(waitMatch[1])
          const entry = containerStates.get(name)
          if (entry !== undefined) entry.running = false
          send(200, { StatusCode: 0 })
          return
        }
        const stopMatch = /^\/containers\/([^/]+)\/stop$/u.exec(url.pathname)
        if (method === 'POST' && stopMatch !== null) {
          const name = decodeURIComponent(stopMatch[1])
          const entry = containerStates.get(name)
          if (entry !== undefined) entry.running = false
          res.writeHead(204).end()
          return
        }
        const delMatch = /^\/containers\/([^/]+)$/u.exec(url.pathname)
        if (method === 'DELETE' && delMatch !== null) {
          const name = decodeURIComponent(delMatch[1])
          containerStates.delete(name)
          res.writeHead(204).end()
          return
        }
        if (method === 'DELETE' && url.pathname.startsWith('/volumes/')) {
          res.writeHead(204).end()
          return
        }
        send(404, { message: 'unhandled docker route' })
      })
    })
    await new Promise((ok) => dockerStub.listen(dockerSock, ok))

    const driver = createDockerDriver({
      socketPath: dockerSock,
      containerRuntime: 'runsc',
      execNetwork: 'dsmatrix-exec-net',
      probeReady: async () => true,
    })
    const orchServer = createOrchestratorServer(
      {
        host: '127.0.0.1',
        port: 0,
        token: ORCHESTRATOR_TOKEN,
        allowedImages: ['dsmatrix-web:latest'],
        maxActiveContainers: 1,
        maxCpus: 4,
        maxMemoryBytes: 4 * 1024 * 1024 * 1024,
        maxDiskQuotaBytes: 10 * 1024 * 1024 * 1024,
        maxPidsLimit: 512,
      },
      driver,
    )
    const orchBase = await orchServer.listen()
    const client = createOrchestratorClient({ baseUrl: orchBase, token: ORCHESTRATOR_TOKEN })

    try {
      // 1. Missing/wrong Bearer token rejected with 401.
      const noAuthRes = await fetch(orchBase + '/v1/workspaces/ws-a/status')
      assert.equal(noAuthRes.status, 401)
      const wrongAuthRes = await fetch(orchBase + '/v1/workspaces/ws-a/status', {
        headers: { authorization: 'Bearer wrong-token-012345678901234567890123' },
      })
      assert.equal(wrongAuthRes.status, 401)

      const baseReq = {
        tenantId: 'org-demo',
        userId: 'usr-1',
        workspaceId: 'ws-alpha',
        volumeRef: 'dsmatrix-workspace-alpha',
        image: 'dsmatrix-web:latest',
        cpus: 2,
        memoryLimitBytes: 2 * 1024 * 1024 * 1024,
        diskQuotaBytes: 2 * 1024 * 1024 * 1024,
        pidsLimit: 256,
        publicUrl: 'https://dsmatrix.example/app/ws-alpha/',
        trustedHost: 'dsmatrix.example',
      }

      // 2. Non-allowlisted image -> 403; out-of-range quota -> 400.
      await assert.rejects(
        () => client.ensure({ ...baseReq, image: 'evil/image:latest' }),
        (err) => err.status === 403 && err.code === 'image_not_allowed',
      )
      await assert.rejects(
        () => client.ensure({ ...baseReq, cpus: 16 }),
        (err) => err.status === 400 && err.code === 'quota_exceeded',
      )

      // 3. Disallowed env keys fail closed; concurrent ensure for same workspaceId deduplicates via single-flight (only 1 Docker create).
      await assert.rejects(
        () => client.ensure({ ...baseReq, env: { DSMATRIX_WORKSPACE_ID: 'ws-alpha', EVIL_OVERRIDE: '1' } }),
        /Disallowed environment variable.*EVIL_OVERRIDE/u,
      )
      const [r1, r2] = await Promise.all([
        client.ensure({ ...baseReq, env: { DSMATRIX_WORKSPACE_ID: 'ws-alpha' } }),
        client.ensure({ ...baseReq, env: { DSMATRIX_WORKSPACE_ID: 'ws-alpha' } }),
      ])
      assert.equal(createdPayloads.length, 1, 'concurrent ensure for same workspace must single-flight to 1 container creation')
      assert.equal(r1.status, 'running')
      assert.equal(r2.internalEndpoint, r1.internalEndpoint)
      assert.equal(
        (createdPayloads[0].body.Env ?? []).some((e) => String(e).startsWith('EVIL_OVERRIDE=')),
        false,
        'orchestrator docker driver must never pass non-allowlisted env keys',
      )

      // 4. Verify Docker Engine security hardening payload invariants and standardized dsmatrix-workspace-* naming.
      assert.equal(createdPayloads[0].name, 'dsmatrix-workspace-alpha', 'workspace container must strip ws- prefix and use dsmatrix-workspace-*')
      const hc = createdPayloads[0].body.HostConfig
      assert.equal(hc.Runtime, 'runsc')
      assert.equal(hc.NetworkMode, 'dsmatrix-exec-net')
      assert.equal(hc.Init, true)
      assert.equal(hc.ExtraHosts, undefined, 'do not inject host-gateway unless DSMATRIX_SERVER_URL targets host.docker.internal')
      await driver.ensure({ ...baseReq, workspaceId: 'ws-host-gw', volumeRef: 'dsmatrix-workspace-host-gw', env: { DSMATRIX_SERVER_URL: 'http://host.docker.internal:8080' } })
      const gwPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-host-gw')
      assert.deepEqual(gwPayload?.body?.HostConfig?.ExtraHosts, ['host.docker.internal:host-gateway'], 'inject host-gateway when hostname is exactly host.docker.internal')
      await driver.remove('ws-host-gw', { removeVolume: true, volumeRef: 'dsmatrix-workspace-host-gw' })
      await driver.ensure({ ...baseReq, workspaceId: 'ws-host-spoof', volumeRef: 'dsmatrix-workspace-host-spoof', env: { DSMATRIX_SERVER_URL: 'https://evil.example/host.docker.internal' } })
      const spoofPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-host-spoof')
      assert.equal(spoofPayload?.body?.HostConfig?.ExtraHosts, undefined, 'do not inject host-gateway for substring match outside hostname')
      await driver.remove('ws-host-spoof', { removeVolume: true, volumeRef: 'dsmatrix-workspace-host-spoof' })
      assert.deepEqual(hc.SecurityOpt, ['no-new-privileges:true'])
      assert.deepEqual(hc.CapDrop, ['ALL'])
      assert.equal(hc.NanoCpus, 2 * 1_000_000_000)
      assert.equal(hc.Memory, 2 * 1024 * 1024 * 1024)
      assert.equal(hc.MemorySwap, 2 * 1024 * 1024 * 1024)
      assert.equal(hc.PidsLimit, 256)
      assert.deepEqual(hc.Binds, ['dsmatrix-workspace-alpha:/data/workspace'])
      assert.deepEqual(hc.PortBindings['3080/tcp'], [{ HostIp: '127.0.0.1', HostPort: '' }])

      // Issue #14: default local Docker driver reports diskQuotaEnforced=false via /healthz,
      // while quota-capable driver options pass Driver/DriverOpts/StorageOpt and report diskQuotaEnforced=true.
      const defaultHealth = await client.health()
      assert.equal(defaultHealth?.ok, true)
      assert.deepEqual(defaultHealth?.capabilities, { driver: 'docker', diskQuotaEnforced: false })

      const quotaDriver = createDockerDriver({
        socketPath: dockerSock,
        containerRuntime: 'runsc',
        execNetwork: 'dsmatrix-exec-net',
        volumeDriver: 'xfs-quota',
        volumeSizeOption: 'size',
        storageOptSize: true,
        probeReady: async () => true,
      })
      assert.deepEqual(quotaDriver.capabilities, { driver: 'docker', diskQuotaEnforced: true })
      const quotaRes = await quotaDriver.ensure({
        ...baseReq,
        workspaceId: 'ws-quota-test',
        volumeRef: 'dsmatrix-workspace-quota-test',
        diskQuotaBytes: 3 * 1024 * 1024 * 1024,
      })
      assert.equal(quotaRes.status, 'running')
      const quotaVol = volumes.get('dsmatrix-workspace-quota-test')
      assert.equal(quotaVol?.Driver, 'xfs-quota')
      assert.equal(quotaVol?.DriverOpts?.size, '3072M')
      const quotaCtrPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-quota-test')
      assert.deepEqual(quotaCtrPayload?.body?.HostConfig?.StorageOpt, { size: '3072M' })
      assert.throws(
        () => {
          createDockerDriver({
            socketPath: dockerSock,
            containerRuntime: 'runsc',
            execNetwork: 'dsmatrix-exec-net',
            volumeDriver: 'local',
            volumeSizeOption: 'size',
            probeReady: async () => true,
          })
        },
        /local volume driver does not support volumeSizeOption/u,
      )
      await quotaDriver.remove('ws-quota-test', { removeVolume: true, volumeRef: 'dsmatrix-workspace-quota-test' })

      // 4b. Fail fast with container exit code and decoded Docker logs when a workspace container crashes during boot.
      let crashProbeCount = 0
      const crashDriver = createDockerDriver({
        socketPath: dockerSock,
        containerRuntime: 'runsc',
        execNetwork: 'dsmatrix-exec-net',
        readyTimeoutMs: 5_000,
        probeReady: async () => {
          crashProbeCount += 1
          const entry = containerStates.get('dsmatrix-workspace-crash-test')
          if (entry !== undefined && crashProbeCount >= 2) {
            entry.running = false
            entry.exitCode = 1
            entry.logs = '[dsmatrix-runner] Initial desired-state sync failed: test crash reason\n'
          }
          return false
        },
      })
      const crashStart = Date.now()
      await assert.rejects(
        () => crashDriver.ensure({
          ...baseReq,
          workspaceId: 'ws-crash-test',
          volumeRef: 'dsmatrix-workspace-crash-test',
        }),
        (err) => err instanceof Error
          && /exited before becoming ready/u.test(err.message)
          && /exitCode=1/u.test(err.message)
          && /test crash reason/u.test(err.message),
      )
      assert.ok(Date.now() - crashStart < 4_000, 'crashed workspace container must fail fast instead of waiting full readyTimeoutMs')

      // 4c. Backward compatibility: legacy `dsmatrix-ws-<id>` container and `dsm-ws-*` volume migrate smoothly on ensure().
      containerStates.set('dsmatrix-ws-ws_legacy01', {
        id: 'ctr_legacy01',
        name: 'dsmatrix-ws-ws_legacy01',
        hostPort: 41999,
        labels: {
          'dsmatrix.managed': '1',
          'dsmatrix.workspace_id': 'ws_legacy01',
          'dsmatrix.volume_ref': 'dsm-ws-default-ws_legacy01',
        },
        running: true,
      })
      volumes.set('dsm-ws-default-ws_legacy01', {
        Name: 'dsm-ws-default-ws_legacy01',
        Labels: { 'dsmatrix.workspace_id': 'ws_legacy01' },
      })
      const legacyStatus = await driver.status('ws_legacy01')
      assert.equal(legacyStatus?.status, 'running', 'status() must fall back to legacy dsmatrix-ws-* container')
      assert.equal(legacyStatus?.volumeRef, 'dsm-ws-default-ws_legacy01')
      const migrated = await driver.ensure({
        ...baseReq,
        workspaceId: 'ws_legacy01',
        volumeRef: 'dsm-ws-default-ws_legacy01',
      })
      assert.equal(migrated.status, 'running')
      assert.equal(containerStates.has('dsmatrix-ws-ws_legacy01'), false, 'ensure() must replace legacy dsmatrix-ws-* container')
      assert.equal(containerStates.has('dsmatrix-workspace-legacy01'), true, 'ensure() must create standardized dsmatrix-workspace-* container')
      const migratedPayload = createdPayloads.find((p) => p.name === 'dsmatrix-workspace-legacy01')
      assert.deepEqual(migratedPayload?.body?.HostConfig?.Binds, ['dsm-ws-default-ws_legacy01:/data/workspace'], 'legacy volumeRef must stay mounted across rename')
      const volfixPayload = createdPayloads.find((p) => p.name.startsWith('dsmatrix-volfix-legacy01-'))
      assert.ok(volfixPayload !== undefined, 'legacy volume without dsmatrix.uid=10001 must run hardened volume UID reconciliation helper')
      assert.equal(volfixPayload.body.User, '0:0')
      assert.equal(volfixPayload.body.HostConfig.NetworkMode, 'none')
      assert.deepEqual(volfixPayload.body.HostConfig.Binds, ['dsm-ws-default-ws_legacy01:/data/workspace'])
      assert.deepEqual(volfixPayload.body.HostConfig.CapDrop, ['ALL'])
      assert.deepEqual(volfixPayload.body.HostConfig.CapAdd, ['CHOWN', 'FOWNER', 'DAC_OVERRIDE'])
      assert.deepEqual(volfixPayload.body.HostConfig.SecurityOpt, ['no-new-privileges:true'])
      assert.equal(volfixPayload.body.Labels['dsmatrix.managed'], undefined, 'reconcile helper must omit dsmatrix.managed=1')
      assert.equal(volfixPayload.body.Labels['dsmatrix.helper'], 'volume-uid-reconcile')
      assert.equal(containerStates.has(volfixPayload.name), false, 'reconcile helper container must be deleted after completion')
      assert.equal(volumes.get('dsmatrix-workspace-alpha')?.Labels?.['dsmatrix.uid'], '10001', 'newly created workspace volume must be stamped with dsmatrix.uid=10001')
      assert.equal(
        createdPayloads.some((p) => p.name.startsWith('dsmatrix-volfix-alpha-')),
        false,
        'newly created volume stamped with dsmatrix.uid=10001 must not spawn reconcile helper',
      )
      await driver.remove('ws_legacy01', { removeVolume: true, volumeRef: 'dsm-ws-default-ws_legacy01' })

      // 4d. Fallback volumeRef stays valid under VOLUME_REF_RE even for base64url leading `-`/`_` or 1-char suffix workspace IDs.
      for (const edgeWorkspaceId of ['ws_-AbCd1234', 'ws__AbCd1234', 'ws-a', 'ws_normal01']) {
        const ref = defaultWorkspaceVolumeRef(edgeWorkspaceId)
        assert.match(ref, VOLUME_REF_RE, `defaultWorkspaceVolumeRef(${edgeWorkspaceId}) must satisfy VOLUME_REF_RE, got ${ref}`)
      }

      // 5. Exceeding maxActiveContainers=1 returns 503 workspace_capacity_exceeded,
      //    and cross-workspace concurrent ensure serializes admission atomically.
      createDelayMs = 0
      await assert.rejects(
        () => client.ensure({ ...baseReq, workspaceId: 'ws-beta', volumeRef: 'dsmatrix-workspace-beta' }),
        (err) => err.status === 503 && err.code === 'workspace_capacity_exceeded',
      )

      // Sleep frees capacity so concurrent ensure for two distinct workspaces allows exactly 1 and rejects the other with 503.
      const slept = await client.stop('ws-alpha')
      assert.equal(slept.status, 'sleeping')
      createDelayMs = 30
      const raceResults = await Promise.allSettled([
        client.ensure({ ...baseReq, workspaceId: 'ws-beta', volumeRef: 'dsmatrix-workspace-beta' }),
        client.ensure({ ...baseReq, workspaceId: 'ws-gamma', volumeRef: 'dsmatrix-workspace-gamma' }),
      ])
      const fulfilled = raceResults.filter((r) => r.status === 'fulfilled')
      const rejected = raceResults.filter((r) => r.status === 'rejected')
      assert.equal(fulfilled.length, 1, 'concurrent cross-workspace ensure must admit exactly 1 container under maxActiveContainers=1')
      assert.equal(rejected.length, 1)
      assert.equal(rejected[0].reason.status, 503)
      assert.equal(rejected[0].reason.code, 'workspace_capacity_exceeded')
      const winnerId = fulfilled[0].value.workspaceId
      await client.remove(winnerId, { removeVolume: true, volumeRef: winnerId === 'ws-beta' ? 'dsmatrix-workspace-beta' : 'dsmatrix-workspace-gamma' })

      // Verify real orchestrator CLI subprocess honors DSMATRIX_ORCHESTRATOR_HOST / PORT / TOKEN.
      const { spawn } = await import('node:child_process')
      const cliPort = 18091 + Math.floor(Math.random() * 1000)
      const cliProc = spawn(process.execPath, [join(import.meta.dirname, '../../..', 'packages', 'orchestrator', 'src', 'cli.ts')], {
        env: {
          ...process.env,
          DSMATRIX_ORCHESTRATOR_HOST: '127.0.0.1',
          DSMATRIX_ORCHESTRATOR_PORT: String(cliPort),
          DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      try {
        let cliHealthy = false
        for (let i = 0; i < 40; i += 1) {
          let hr = null
          try {
            hr = await fetch(`http://127.0.0.1:${String(cliPort)}/healthz`)
          } catch (_starting) {
            // Wait for CLI HTTP listener.
          }
          if (hr !== null && hr.status === 200) { cliHealthy = true; break }
          await new Promise((r) => setTimeout(r, 50))
        }
        assert.equal(cliHealthy, true, 'orchestrator CLI subprocess must listen on DSMATRIX_ORCHESTRATOR_HOST:PORT')
      } finally {
        cliProc.kill('SIGTERM')
        await new Promise((r) => cliProc.once('exit', r))
      }
      console.log('✓ orchestrator auth, image allowlist, quota bounds, Docker hardening payload, single-flight ensure, cross-workspace race, env allowlist, CLI env, and maxActiveContainers verified')
    } finally {
      await orchServer.close()
      dockerStub.closeAllConnections?.()
      await new Promise((ok) => dockerStub.close(ok))
      rmSync(work, { recursive: true, force: true })
    }
  })

  test('kubernetes orchestrator driver enforces PVC quotas, hardened Pod spec, gvisor runtimeClass, env allowlist, stop/remove PVC semantics, and label list filtering', async () => {
    const k8sPods = new Map()
    const k8sPvcs = new Map()
    const seenAuth = []
    let lastPodManifest = null
    let lastPvcManifest = null

    const k8sStub = createServer(async (req, res) => {
      seenAuth.push(req.headers['authorization'] ?? '')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw.trim() !== '' ? JSON.parse(raw) : {}
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }

      const pvcMatch = /^\/api\/v1\/namespaces\/([^/]+)\/persistentvolumeclaims(?:\/([^/]+))?$/u.exec(url.pathname)
      if (pvcMatch) {
        const name = pvcMatch[2]
        if (req.method === 'GET' && name) {
          const item = k8sPvcs.get(name)
          return item ? send(200, item) : send(404, { kind: 'Status', code: 404 })
        }
        if (req.method === 'POST' && !name) {
          lastPvcManifest = body
          const pvcName = body.metadata.name
          k8sPvcs.set(pvcName, body)
          return send(201, body)
        }
        if (req.method === 'DELETE' && name) {
          k8sPvcs.delete(name)
          return send(200, { kind: 'Status', status: 'Success' })
        }
      }

      const podMatch = /^\/api\/v1\/namespaces\/([^/]+)\/pods(?:\/([^/]+))?$/u.exec(url.pathname)
      if (podMatch) {
        const name = podMatch[2]
        if (req.method === 'GET' && !name) {
          const selector = url.searchParams.get('labelSelector') ?? ''
          assert.ok(selector.includes('app.kubernetes.io/managed-by=dsmatrix-orchestrator'))
          return send(200, { apiVersion: 'v1', kind: 'PodList', items: [...k8sPods.values()] })
        }
        if (req.method === 'GET' && name) {
          const item = k8sPods.get(name)
          if (!item) return send(404, { kind: 'Status', code: 404 })
          // Issue #12: simulate kubelet readinessProbe transitioning Ready False -> True.
          item._reads = (item._reads ?? 0) + 1
          const readyStatus = item._reads >= 2 ? 'True' : 'False'
          return send(200, {
            ...item,
            status: {
              phase: 'Running',
              podIP: '10.244.1.42',
              conditions: [{ type: 'Ready', status: readyStatus }],
            },
          })
        }
        if (req.method === 'POST' && !name) {
          lastPodManifest = body
          const podName = body.metadata.name
          const stored = {
            ...body,
            metadata: { ...body.metadata, uid: 'uid-' + podName },
            status: { phase: 'Pending', conditions: [{ type: 'Ready', status: 'False' }] },
          }
          k8sPods.set(podName, stored)
          return send(201, stored)
        }
        if (req.method === 'DELETE' && name) {
          k8sPods.delete(name)
          return send(200, { kind: 'Status', status: 'Success' })
        }
      }
      send(404, { kind: 'Status', code: 404 })
    })

    await new Promise((ok) => k8sStub.listen(0, '127.0.0.1', ok))
    const k8sUrl = `http://127.0.0.1:${String(k8sStub.address().port)}`
    try {
      // Omit probeReady override to verify Kubernetes driver relies on Pod Ready=True condition (Issue #12)
      // instead of cross-pod HTTP probing blocked by NetworkPolicy.
      const driver = createKubernetesDriver({
        apiBaseUrl: k8sUrl,
        namespace: 'dsmatrix-workspaces',
        bearerToken: 'test-sa-token',
        storageClassName: 'fast-ssd',
        workspaceServiceAccount: 'dsmatrix-workspace',
        containerRuntime: 'runsc',
        readyTimeoutMs: 5_000,
      })
      assert.deepEqual(driver.capabilities, { driver: 'kubernetes', diskQuotaEnforced: true })

      await assert.rejects(
        () => driver.ensure({
          tenantId: 't1',
          userId: 'u1',
          workspaceId: 'ws_k8s_alice',
          volumeRef: 'dsmatrix-workspace-t1-k8s-alice',
          image: 'dsmatrix-virtual-desktop:latest',
          cpus: 2,
          memoryLimitBytes: 4 * 1024 * 1024 * 1024,
          diskQuotaBytes: 5 * 1024 * 1024 * 1024,
          pidsLimit: 256,
          enableVnc: true,
          vncPort: 6080,
          publicUrl: 'https://dsmatrix.example/app/ws_k8s_alice/',
          trustedHost: 'dsmatrix.example',
          env: {
            DSMATRIX_SERVER_URL: 'http://dsmatrix-server.dsmatrix.svc.cluster.local:8080',
            DSMATRIX_VIRTUAL_DESKTOP: '1',
            FORBIDDEN_SECRET_KEY: 'must-not-be-forwarded',
          },
        }),
        /Disallowed environment variable.*FORBIDDEN_SECRET_KEY/u,
      )

      const ensured = await driver.ensure({
        tenantId: 't1',
        userId: 'u1',
        workspaceId: 'ws_k8s_alice',
        volumeRef: 'dsmatrix-workspace-t1-k8s-alice',
        image: 'dsmatrix-virtual-desktop:latest',
        cpus: 2,
        memoryLimitBytes: 4 * 1024 * 1024 * 1024,
        diskQuotaBytes: 5 * 1024 * 1024 * 1024,
        pidsLimit: 256,
        enableVnc: true,
        vncPort: 6080,
        publicUrl: 'https://dsmatrix.example/app/ws_k8s_alice/',
        trustedHost: 'dsmatrix.example',
        env: {
          DSMATRIX_SERVER_URL: 'http://dsmatrix-server.dsmatrix.svc.cluster.local:8080',
          DSMATRIX_VIRTUAL_DESKTOP: '1',
        },
      })
      assert.equal(ensured.status, 'running')
      assert.equal(ensured.internalEndpoint, 'http://10.244.1.42:3080')
      assert.equal(ensured.vncInternalEndpoint, 'http://10.244.1.42:6080')
      assert.ok(seenAuth.every((a) => a === 'Bearer test-sa-token'))
      assert.equal(lastPodManifest.metadata.name, 'dsmatrix-workspace-k8s-alice', 'k8s Pod must use dsmatrix-workspace-* without ws prefix duplication')
      assert.equal(lastPvcManifest.metadata.name, 'dsmatrix-workspace-pvc-t1-k8s-alice', 'k8s PVC must use dsmatrix-workspace-pvc-* for standardized volumeRef')
      assert.equal(lastPvcManifest.spec.storageClassName, 'fast-ssd')
      assert.equal(lastPvcManifest.spec.resources.requests.storage, '5120Mi')
      assert.equal(lastPodManifest.spec.automountServiceAccountToken, false)
      assert.equal(lastPodManifest.spec.runtimeClassName, 'gvisor')
      assert.equal(lastPodManifest.spec.serviceAccountName, 'dsmatrix-workspace')
      assert.equal(lastPodManifest.spec.securityContext.runAsNonRoot, true)
      assert.equal(lastPodManifest.spec.securityContext.seccompProfile.type, 'RuntimeDefault')
      assert.deepEqual(lastPodManifest.spec.containers[0].securityContext.capabilities.drop, ['ALL'])
      const envNames = lastPodManifest.spec.containers[0].env.map((e) => e.name)
      assert.ok(envNames.includes('DSMATRIX_SERVER_URL'))
      assert.ok(envNames.includes('DSMATRIX_VIRTUAL_DESKTOP'))
      assert.ok(envNames.includes('DSMATRIX_WORKSPACE_ID'))
      assert.ok(envNames.includes('DSMATRIX_PUBLIC_URL'), 'k8s driver must pass DSMATRIX_PUBLIC_URL matching web CLI contract')
      assert.ok(envNames.includes('DSMATRIX_TRUSTED_HOST'), 'k8s driver must pass DSMATRIX_TRUSTED_HOST matching web CLI contract')
      assert.ok(envNames.includes('DSMATRIX_WEB_PORT'))
      assert.ok(envNames.includes('DSMATRIX_WEB_DATA_DIR'))
      assert.ok(envNames.includes('DSH_TELEMETRY_DISABLED'))
      assert.equal(envNames.includes('DSMATRIX_WEB_PUBLIC_URL'), false, 'deprecated misspelled DSMATRIX_WEB_PUBLIC_URL must not be emitted')
      assert.equal(envNames.includes('DSMATRIX_WEB_TRUSTED_HOST'), false, 'deprecated misspelled DSMATRIX_WEB_TRUSTED_HOST must not be emitted')
      assert.equal(envNames.includes('FORBIDDEN_SECRET_KEY'), false, 'kubernetes driver must filter non-allowlisted env keys')
      assert.deepEqual(lastPodManifest.spec.containers[0].readinessProbe?.tcpSocket, { port: 3080 }, 'k8s Pod must define kubelet tcpSocket readinessProbe on containerPort')
      assert.ok(lastPodManifest.spec.volumes.some((v) => v.name === 'dshm' && v.emptyDir?.medium === 'Memory'))

      // Verify deploy/k8s/network-policy.yaml permits dsmatrix-orchestrator on TCP 3080 only (NOT 6080)
      // within the specific workspaces-allow-server-proxy YAML document.
      const netpolText = readFileSync(resolve(import.meta.dirname, '../../..', 'deploy', 'k8s', 'network-policy.yaml'), 'utf8')
      const netpolDocs = netpolText.split(/^---$/mu)
      const wsDoc = netpolDocs.find((d) => d.includes('name: workspaces-allow-server-proxy'))
      assert.ok(wsDoc !== undefined, 'network-policy.yaml must define workspaces-allow-server-proxy')
      const orchBlockIdx = wsDoc.indexOf('app.kubernetes.io/name: dsmatrix-orchestrator')
      assert.ok(orchBlockIdx > 0, 'workspaces-allow-server-proxy must include ingress rule for dsmatrix-orchestrator')
      const orchBlock = wsDoc.slice(orchBlockIdx)
      assert.ok(orchBlock.includes('port: 3080'), 'orchestrator ingress rule must allow port 3080')
      assert.equal(orchBlock.includes('port: 6080'), false, 'orchestrator ingress rule must NOT expose VNC port 6080')

      // Verify remove() refuses deleting PVC when workspace label mismatches.
      k8sPvcs.set('dsm-pvc-dsm-ws-wrong-owner', {
        metadata: { name: 'dsm-pvc-dsm-ws-wrong-owner', labels: { 'dsmatrix.app/workspace-id': 'ws-other-user' } },
      })
      await assert.rejects(
        () => driver.remove('ws-k8s-bob', { removeVolume: true, volumeRef: 'dsm-ws-wrong-owner' }),
        /workspace label mismatch/u,
      )
      assert.equal(k8sPvcs.has('dsm-pvc-dsm-ws-wrong-owner'), true, 'mismatched PVC must never be deleted')
      k8sPvcs.delete('dsm-pvc-dsm-ws-wrong-owner')

      const listed = await driver.list()
      assert.equal(listed.length, 1)
      assert.equal(listed[0].workspaceId, 'ws_k8s_alice')

      const stopped = await driver.stop('ws_k8s_alice')
      assert.equal(stopped.status, 'sleeping')
      assert.equal(k8sPods.size, 0, 'stop must delete Pod')
      assert.equal(k8sPvcs.size, 1, 'stop must retain PVC for Scale-to-Zero')

      await driver.remove('ws_k8s_alice', { removeVolume: true, volumeRef: 'dsmatrix-workspace-t1-k8s-alice' })
      assert.equal(k8sPvcs.size, 0, 'remove(removeVolume: true) must delete PVC')
      console.log('✓ kubernetes orchestrator driver verified')
    } finally {
      k8sStub.closeAllConnections?.()
      await new Promise((ok) => k8sStub.close(ok))
    }
  })

  test('isWorkspaceReadyProbeStatus accepts only 2xx/3xx/401 and rejects 403/404/5xx', () => {
    assert.equal(isWorkspaceReadyProbeStatus(200), true)
    assert.equal(isWorkspaceReadyProbeStatus(302), true)
    assert.equal(isWorkspaceReadyProbeStatus(401), true)
    assert.equal(isWorkspaceReadyProbeStatus(403), false)
    assert.equal(isWorkspaceReadyProbeStatus(404), false)
    assert.equal(isWorkspaceReadyProbeStatus(500), false)
    assert.equal(isWorkspaceReadyProbeStatus(502), false)
    assert.equal(isWorkspaceReadyProbeStatus(503), false)
  })

  test('Docker driver readiness probe sends Host=trustedHost to satisfy dsh web DNS-rebinding fence and reports lastProbe on timeout', async () => {
    const seenHosts = []
    const workspaceStub = createServer((req, res) => {
      const host = String(req.headers.host ?? '')
      seenHosts.push(host)
      if (host !== 'dsmatrix.example:8080') {
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('forbidden')
        return
      }
      res.writeHead(401, { 'content-type': 'text/html' })
      res.end('<!doctype html>unauthorized')
    })
    await new Promise((ok) => workspaceStub.listen(0, '127.0.0.1', ok))
    const wsPort = workspaceStub.address().port
    const wsEndpoint = `http://127.0.0.1:${String(wsPort)}`

    const containers = new Map()
    const volumes = new Map()
    const dockerStub = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://docker')
      const method = (req.method ?? 'GET').toUpperCase()
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const body = raw !== '' ? JSON.parse(raw) : {}
        const send = (status, data) => {
          const out = Buffer.from(JSON.stringify(data), 'utf8')
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(out.byteLength) })
          res.end(out)
        }
        if (method === 'GET' && url.pathname === '/networks/dsmatrix-exec-net') {
          send(200, { Internal: false, Options: { 'com.docker.network.bridge.enable_icc': 'false' } })
          return
        }
        const volMatch = /^\/volumes\/([^/]+)$/u.exec(url.pathname)
        if (method === 'GET' && volMatch !== null) {
          const entry = volumes.get(decodeURIComponent(volMatch[1]))
          if (entry === undefined) return send(404, { message: 'no such volume' })
          return send(200, entry)
        }
        if (method === 'POST' && url.pathname === '/volumes/create') {
          volumes.set(body.Name, { Name: body.Name, Labels: body.Labels ?? {} })
          return send(201, { Name: body.Name })
        }
        if (method === 'DELETE' && volMatch !== null) {
          volumes.delete(decodeURIComponent(volMatch[1]))
          res.writeHead(204).end()
          return
        }
        const logsMatch = /^\/containers\/([^/]+)\/logs$/u.exec(url.pathname)
        if (method === 'GET' && logsMatch !== null) {
          res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' }).end()
          return
        }
        const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
        if (method === 'GET' && inspectMatch !== null) {
          const entry = containers.get(decodeURIComponent(inspectMatch[1]))
          if (entry === undefined) return send(404, { message: 'no such container' })
          return send(200, {
            Id: entry.id,
            Config: { Labels: entry.labels },
            State: { Running: entry.running, Status: entry.running ? 'running' : 'exited', ExitCode: 0 },
            NetworkSettings: { Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(wsPort) }] } },
          })
        }
        if (method === 'POST' && url.pathname === '/containers/create') {
          const name = url.searchParams.get('name') ?? ''
          containers.set(name, { id: `ctr_${name}`, name, labels: body.Labels ?? {}, running: false })
          return send(201, { Id: `ctr_${name}` })
        }
        const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(url.pathname)
        if (method === 'POST' && startMatch !== null) {
          const entry = containers.get(decodeURIComponent(startMatch[1]))
          if (entry !== undefined) entry.running = true
          res.writeHead(204).end()
          return
        }
        const delMatch = /^\/containers\/([^/]+)$/u.exec(url.pathname)
        if (method === 'DELETE' && delMatch !== null) {
          containers.delete(decodeURIComponent(delMatch[1]))
          res.writeHead(204).end()
          return
        }
        send(404, { message: 'unhandled' })
      })
    })
    await new Promise((ok) => dockerStub.listen(0, '127.0.0.1', ok))
    const dockerUrl = `http://127.0.0.1:${String(dockerStub.address().port)}`

    try {
      // Without trustedHost, Host defaults to 127.0.0.1:<port> and the Host fence returns 403.
      const untrusted = await probeWorkspaceHttpOnce(wsEndpoint, '/')
      assert.equal(untrusted.status, 403)
      assert.equal(untrusted.ready, false)

      // With trustedHost, Host matches the Host fence and returns 401 (ready).
      const trusted = await probeWorkspaceHttpOnce(wsEndpoint, '/', { trustedHost: 'dsmatrix.example:8080' })
      assert.equal(trusted.status, 401)
      assert.equal(trusted.ready, true)

      const driver = createDockerDriver({
        httpBaseUrl: dockerUrl,
        containerRuntime: 'runc',
        execNetwork: 'dsmatrix-exec-net',
        returnHost: '127.0.0.1',
        readyTimeoutMs: 700,
      })

      const okStatus = await driver.ensure({
        tenantId: 't1',
        userId: 'u1',
        workspaceId: 'ws_probe_ok',
        volumeRef: 'dsmatrix-workspace-probe-ok',
        image: 'dsmatrix-web:latest',
        cpus: 1,
        memoryLimitBytes: 512 * 1024 * 1024,
        diskQuotaBytes: 1024 * 1024 * 1024,
        pidsLimit: 128,
        publicUrl: 'http://dsmatrix.example:8080/app/ws_probe_ok/',
        trustedHost: 'dsmatrix.example:8080',
      })
      assert.equal(okStatus.status, 'running')
      assert.equal(okStatus.internalEndpoint, wsEndpoint)
      assert.ok(seenHosts.includes('dsmatrix.example:8080'))

      await assert.rejects(
        () => driver.ensure({
          tenantId: 't1',
          userId: 'u1',
          workspaceId: 'ws_probe_403',
          volumeRef: 'dsmatrix-workspace-probe-403',
          image: 'dsmatrix-web:latest',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          publicUrl: 'http://wrong.example:8080/app/ws_probe_403/',
          trustedHost: 'wrong.example:8080',
        }),
        /lastProbe=HTTP 403/u,
      )

      // Verify waitForEndpointReady forwards trustedHost and IPv6 endpoints strip brackets before http.request.
      await waitForEndpointReady(wsEndpoint, '/', 1_000, undefined, undefined, 'dsmatrix.example:8080')
      const ipv6Stub = createServer((req, res) => {
        res.writeHead(String(req.headers.host ?? '') === 'dsmatrix.example:8080' ? 401 : 403)
        res.end()
      })
      try {
        await new Promise((ok, fail) => {
          ipv6Stub.once('error', fail)
          ipv6Stub.listen(0, '::1', ok)
        })
        const ipv6Endpoint = `http://[::1]:${String(ipv6Stub.address().port)}`
        const ipv6Probe = await probeWorkspaceHttpOnce(ipv6Endpoint, '/', { trustedHost: 'dsmatrix.example:8080' })
        assert.equal(ipv6Probe.status, 401)
        assert.equal(ipv6Probe.ready, true)
      } catch (ipv6Err) {
        if (ipv6Err?.code !== 'EADDRNOTAVAIL' && ipv6Err?.code !== 'EAFNOSUPPORT') throw ipv6Err
      } finally {
        ipv6Stub.closeAllConnections?.()
        if (ipv6Stub.listening) await new Promise((ok) => ipv6Stub.close(ok))
      }
    } finally {
      dockerStub.closeAllConnections?.()
      workspaceStub.closeAllConnections?.()
      await Promise.all([
        new Promise((ok) => dockerStub.close(ok)),
        new Promise((ok) => workspaceStub.close(ok)),
      ])
    }
  })

}
