import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDockerDriver, createKubernetesDriver, createOrchestratorServer } from '@dsmatrix/orchestrator'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { deriveWorkspaceTicketSecret } from '../../../apps/server/src/web-proxy/tickets.ts'
import { encryptVncAuthChallenge, startAuthenticatedVncBridge } from '../../../packages/runner/src/vnc-bridge.ts'
import { ORCHESTRATOR_TOKEN, SERVER_SECRET, webDevSignIn } from './harness.mjs'

function startMinimalRfbServer(password) {
  const challenge = Buffer.from('0123456789abcdef', 'ascii')
  const expectedResponse = encryptVncAuthChallenge(challenge, password)
  const server = net.createServer((sock) => {
    sock.on('error', () => undefined)
    let stage = 'ver'
    let buf = Buffer.alloc(0)
    sock.write('RFB 003.008\n')
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (true) {
        if (stage === 'ver') {
          if (buf.byteLength < 12) return
          buf = buf.subarray(12)
          sock.write(Buffer.from([1, 2]))
          stage = 'sec'
        } else if (stage === 'sec') {
          if (buf.byteLength < 1) return
          const chosen = buf[0]
          buf = buf.subarray(1)
          if (chosen !== 2) { sock.destroy(); return }
          sock.write(challenge)
          stage = 'auth'
        } else if (stage === 'auth') {
          if (buf.byteLength < 16) return
          const resp = buf.subarray(0, 16)
          buf = buf.subarray(16)
          if (!resp.equals(expectedResponse)) { sock.destroy(); return }
          sock.write(Buffer.alloc(4, 0))
          stage = 'ready'
        } else {
          return
        }
      }
    })
  })
  return new Promise((resolvePort, rejectPort) => {
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolvePort({ server, port: addr.port })
    })
  })
}

async function rawHttpExchange(host, port, rawReq) {
  return new Promise((resolveRes, rejectRes) => {
    const sock = net.connect(port, host, () => {
      sock.write(rawReq)
    })
    let data = ''
    const timer = setTimeout(() => {
      sock.destroy()
      resolveRes(data)
    }, 2_000)
    sock.on('data', (chunk) => {
      data += chunk.toString('latin1')
      if (data.includes('\r\n\r\n')) {
        clearTimeout(timer)
        sock.destroy()
        resolveRes(data)
      }
    })
    sock.once('error', (err) => {
      clearTimeout(timer)
      rejectRes(err)
    })
    sock.once('close', () => {
      clearTimeout(timer)
      resolveRes(data)
    })
  })
}

async function openRawWsAndWaitClose(host, port, rawReq) {
  return new Promise((resolveConn, rejectConn) => {
    const sock = net.connect(port, host, () => {
      sock.write(rawReq)
    })
    let head = ''
    let resolved = false
    let closedResolve
    const closedPromise = new Promise((r) => { closedResolve = r })
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true
        sock.destroy()
        rejectConn(new Error(`WS upgrade timed out: ${head}`))
      }
    }, 3_000)
    sock.on('data', (chunk) => {
      if (resolved) return
      head += chunk.toString('latin1')
      if (head.includes('\r\n\r\n')) {
        resolved = true
        clearTimeout(timer)
        resolveConn({ head, sock, closedPromise })
      }
    })
    sock.once('close', () => {
      clearTimeout(timer)
      closedResolve?.(true)
      if (!resolved) {
        resolved = true
        resolveConn({ head, sock, closedPromise })
      }
    })
    sock.once('error', (err) => {
      clearTimeout(timer)
      closedResolve?.(true)
      if (!resolved) {
        resolved = true
        rejectConn(err)
      }
    })
  })
}

export function registerWebPlatformAuditHardeningTests() {
  test('Orchestrator Docker & K8s ownership isolation, VNC port fail-closed, and DELETE volumeRef validation', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-orch-audit-'))
    const dockerSock = process.platform === 'win32'
      ? `\\\\.\\pipe\\dsmatrix-orch-audit-${String(process.pid)}-${String(Date.now())}`
      : join(work, 'docker.sock')
    const containers = new Map()
    const deletedContainers = []
    const stoppedContainers = []
    let omitVncPortOnCreate = false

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
          send(200, [...containers.values()].map((c) => ({
            Id: c.id,
            Names: [`/${c.name}`],
            Labels: c.labels,
            State: c.running ? 'running' : 'exited',
            Ports: [{ PrivatePort: 3080, PublicPort: c.hostPort }],
          })))
          return
        }
        const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(url.pathname)
        if (method === 'GET' && inspectMatch !== null) {
          const name = decodeURIComponent(inspectMatch[1])
          const entry = containers.get(name)
          if (entry === undefined) { send(404, { message: 'no such container' }); return }
          const ports = { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(entry.hostPort) }] }
          if (entry.vncPort !== undefined) {
            ports['6080/tcp'] = [{ HostIp: '127.0.0.1', HostPort: String(entry.vncPort) }]
          }
          send(200, {
            Id: entry.id,
            Config: { Labels: entry.labels },
            State: { Running: entry.running, Status: entry.running ? 'running' : 'exited', ExitCode: 0 },
            NetworkSettings: { Ports: ports },
          })
          return
        }
        if (method === 'POST' && url.pathname === '/containers/create') {
          const name = url.searchParams.get('name') ?? ''
          if (containers.has(name)) { send(409, { message: 'conflict' }); return }
          containers.set(name, {
            id: `cid_${name}`,
            name,
            labels: body.Labels ?? {},
            running: false,
            hostPort: 41001,
            vncPort: omitVncPortOnCreate ? undefined : 41002,
          })
          send(201, { Id: `cid_${name}` })
          return
        }
        const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(url.pathname)
        if (method === 'POST' && startMatch !== null) {
          const name = decodeURIComponent(startMatch[1])
          const entry = containers.get(name)
          if (entry === undefined) { send(404, { message: 'not found' }); return }
          entry.running = true
          res.writeHead(204)
          res.end()
          return
        }
        const stopMatch = /^\/containers\/([^/]+)\/stop$/u.exec(url.pathname)
        if (method === 'POST' && stopMatch !== null) {
          const name = decodeURIComponent(stopMatch[1])
          stoppedContainers.push(name)
          const entry = containers.get(name)
          if (entry !== undefined) entry.running = false
          res.writeHead(204)
          res.end()
          return
        }
        const delMatch = /^\/containers\/([^/]+)$/u.exec(url.pathname)
        if (method === 'DELETE' && delMatch !== null) {
          const name = decodeURIComponent(delMatch[1])
          deletedContainers.push(name)
          containers.delete(name)
          res.writeHead(204)
          res.end()
          return
        }
        if (method === 'POST' && url.pathname === '/volumes/create') {
          send(201, { Name: body.Name })
          return
        }
        const volGet = /^\/volumes\/([^/]+)$/u.exec(url.pathname)
        if (method === 'GET' && volGet !== null) {
          send(404, { message: 'not found' })
          return
        }
        send(404, { message: `unhandled ${method} ${url.pathname}` })
      })
    })

    // Real HTTP K8s API stub.
    const k8sPods = new Map()
    const k8sDeletedPods = []
    const k8sStub = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = (req.method ?? 'GET').toUpperCase()
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const send = (status, data) => {
          const out = Buffer.from(JSON.stringify(data), 'utf8')
          res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(out.byteLength) })
          res.end(out)
        }
        const pvcMatch = /^\/api\/v1\/namespaces\/dsmatrix-workspaces\/persistentvolumeclaims\/([^/]+)$/u.exec(url.pathname)
        if (method === 'GET' && pvcMatch !== null) {
          send(200, {
            metadata: {
              name: decodeURIComponent(pvcMatch[1]),
              labels: {
                'app.kubernetes.io/managed-by': 'dsmatrix-orchestrator',
                'dsmatrix.app/workspace-id': 'ws-k8s-a',
              },
              annotations: {
                'dsmatrix.app/tenant-id': 'tenant_a',
                'dsmatrix.app/user-id': 'u_a',
              },
            },
            status: { phase: 'Bound' },
          })
          return
        }
        const podMatch = /^\/api\/v1\/namespaces\/dsmatrix-workspaces\/pods\/([^/]+)$/u.exec(url.pathname)
        if (method === 'GET' && podMatch !== null) {
          const name = decodeURIComponent(podMatch[1])
          const pod = k8sPods.get(name)
          if (pod === undefined) { send(404, { kind: 'Status', code: 404 }); return }
          send(200, pod)
          return
        }
        if (method === 'DELETE' && podMatch !== null) {
          const name = decodeURIComponent(podMatch[1])
          k8sDeletedPods.push(name)
          k8sPods.delete(name)
          send(200, { status: 'Success' })
          return
        }
        if (method === 'POST' && url.pathname === '/api/v1/namespaces/dsmatrix-workspaces/pods') {
          send(409, { kind: 'Status', code: 409, message: 'already exists' })
          return
        }
        send(404, { kind: 'Status', code: 404 })
      })
    })

    await new Promise((ok, fail) => { dockerStub.once('error', fail); dockerStub.listen(dockerSock, ok) })
    const k8sBase = await new Promise((ok, fail) => {
      k8sStub.once('error', fail)
      k8sStub.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${String(k8sStub.address().port)}`))
    })

    const dockerDriver = createDockerDriver({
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
        allowedImages: ['dsmatrix-web:latest', 'dsmatrix-vd:latest'],
        maxActiveContainers: 4,
        maxCpus: 4,
        maxMemoryBytes: 4 * 1024 * 1024 * 1024,
        maxDiskQuotaBytes: 10 * 1024 * 1024 * 1024,
        maxPidsLimit: 512,
      },
      dockerDriver,
    )
    const orchBase = await orchServer.listen()

    try {
      // 1. Colliding Docker container (same primary name dsmatrix-workspace-alpha, owned by ws_alpha / tenant_other)
      //    must never be adopted, stopped, or deleted by ws-alpha.
      containers.set('dsmatrix-workspace-alpha', {
        id: 'cid_foreign',
        name: 'dsmatrix-workspace-alpha',
        labels: {
          'dsmatrix.managed': 'true',
          'dsmatrix.workspace_id': 'ws_alpha',
          'dsmatrix.tenant_id': 'tenant_other',
        },
        running: true,
        hostPort: 49000,
      })

      assert.equal(await dockerDriver.status('ws-alpha'), null, 'status() must hide colliding container owned by another workspace')
      await assert.rejects(() => dockerDriver.stop('ws-alpha'), /ownership label mismatch/u)
      await assert.rejects(() => dockerDriver.remove('ws-alpha'), /ownership label mismatch/u)
      await assert.rejects(
        () => dockerDriver.ensure({
          tenantId: 'tenant_a',
          userId: 'u_a',
          workspaceId: 'ws-alpha',
          volumeRef: 'dsmatrix-workspace-tenant-a-alpha',
          image: 'dsmatrix-web:latest',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          env: {},
        }),
        /ownership label mismatch/u,
      )
      assert.equal(stoppedContainers.length, 0, 'colliding container must not be stopped')
      assert.equal(deletedContainers.length, 0, 'colliding container must not be deleted')
      assert.equal(containers.has('dsmatrix-workspace-alpha'), true, 'colliding container must remain intact')

      // 2. Docker ensure({ enableVnc: true }) without a mapped 6080/tcp port must fail closed and clean up created container.
      omitVncPortOnCreate = true
      await assert.rejects(
        () => dockerDriver.ensure({
          tenantId: 'tenant_a',
          userId: 'u_a',
          workspaceId: 'ws-vnc-missing',
          volumeRef: 'dsmatrix-workspace-tenant-a-vnc',
          image: 'dsmatrix-vd:latest',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          enableVnc: true,
          env: {},
        }),
        /mapped port/u,
      )
      assert.equal(containers.has('dsmatrix-workspace-vnc-missing'), false, 'container created without VNC port must be cleaned up')

      // 3. Orchestrator HTTP DELETE rejects invalid volumeRef query values with 400.
      const badVolRes = await fetch(`${orchBase}/v1/workspaces/ws-alpha?removeVolume=1&volumeRef=../escape`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${ORCHESTRATOR_TOKEN}` },
      })
      assert.equal(badVolRes.status, 400)
      const badVolJson = await badVolRes.json()
      assert.equal(badVolJson.error, 'invalid_volume_ref')

      // 4. K8s driver ownership isolation: colliding Pod (dsmatrix-workspace-k8s-a) owned by another tenant/workspace must never be adopted or deleted.
      const k8sDriver = createKubernetesDriver({
        apiBaseUrl: k8sBase,
        namespace: 'dsmatrix-workspaces',
        bearerToken: 'test-sa-token',
        storageClassName: 'fast-ssd',
        workspaceServiceAccount: 'dsmatrix-workspace',
        containerRuntime: 'runsc',
        readyTimeoutMs: 2_000,
      })
      // Legacy 2.3.0 Docker container without dsmatrix.tenant_id must remain readable via status().
      containers.set('dsmatrix-workspace-legacy-ok', {
        id: 'cid_legacy_ok',
        name: 'dsmatrix-workspace-legacy-ok',
        labels: {
          'dsmatrix.managed': '1',
          'dsmatrix.workspace_id': 'ws-legacy-ok',
        },
        running: true,
        hostPort: 49001,
      })
      const legacyDockerStatus = await dockerDriver.status('ws-legacy-ok')
      assert.equal(legacyDockerStatus?.status, 'running', 'legacy 2.3.0 Docker container without tenant label must remain visible')
      assert.equal(new URL(legacyDockerStatus?.internalEndpoint ?? '').port, '49001')

      // Legacy 2.3.0 K8s Pod without dsmatrix.app/tenant-id annotation must remain readable via status().
      k8sPods.set('dsmatrix-workspace-legacy-k8s', {
        metadata: {
          name: 'dsmatrix-workspace-legacy-k8s',
          labels: {
            'app.kubernetes.io/managed-by': 'dsmatrix-orchestrator',
            'dsmatrix.app/workspace-id': 'ws-legacy-k8s',
          },
        },
        status: { phase: 'Running', podIP: '10.244.0.88' },
      })
      const legacyK8sStatus = await k8sDriver.status('ws-legacy-k8s')
      assert.equal(legacyK8sStatus?.status, 'running', 'legacy 2.3.0 K8s Pod without tenant annotation must remain visible')
      assert.equal(legacyK8sStatus?.internalEndpoint, 'http://10.244.0.88:3080')

      k8sPods.set('dsmatrix-workspace-k8s-a', {
        metadata: {
          name: 'dsmatrix-workspace-k8s-a',
          labels: {
            'dsmatrix.io/managed': 'true',
            'dsmatrix.io/workspace-id': 'ws_k8s_other',
            'dsmatrix.io/tenant-id': 'tenant_other',
          },
        },
        status: { phase: 'Running', podIP: '10.244.0.99' },
      })
      assert.equal(await k8sDriver.status('ws-k8s-a'), null, 'K8s status() must hide colliding Pod')
      await assert.rejects(() => k8sDriver.stop('ws-k8s-a'), /ownership label mismatch/u)
      await assert.rejects(() => k8sDriver.remove('ws-k8s-a'), /ownership label mismatch/u)
      await assert.rejects(
        () => k8sDriver.ensure({
          tenantId: 'tenant_a',
          userId: 'u_a',
          workspaceId: 'ws-k8s-a',
          volumeRef: 'dsmatrix-workspace-t1-k8s-a',
          image: 'dsmatrix-web:latest',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          env: {},
        }),
        /ownership label mismatch/u,
      )
      assert.equal(k8sDeletedPods.length, 0, 'colliding K8s Pod must not be deleted')
      assert.equal(k8sPods.has('dsmatrix-workspace-k8s-a'), true)
    } finally {
      await orchServer.close().catch(() => undefined)
      dockerStub.closeAllConnections?.()
      await new Promise((ok) => dockerStub.close(ok))
      k8sStub.closeAllConnections?.()
      await new Promise((ok) => k8sStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('Web proxy WS/HTTP smuggling stripping, live VNC teardown on role/approval revocation, and tier/escalation serialization', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-proxy-audit-'))
    const tenantId = `t_proxy_audit_${randomBytes(3).toString('hex')}`
    const boot = randomBytes(24).toString('hex')
    const vncPassword = 'pw-' + randomBytes(6).toString('hex')
    let db
    let app
    let rfb
    let vncBridge
    let svcVncBridge
    const capturedHttpHeaders = []
    const capturedUpgradeHeaders = []
    const orchStopCalls = []
    let onOrchStop

    const upstreamAppStub = createServer((req, res) => {
      req.resume()
      capturedHttpHeaders.push({ ...req.headers })
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'close, X-Upstream-Hop',
        'x-upstream-hop': 'must-be-stripped',
      })
      res.end(JSON.stringify({ ok: true }))
    })
    upstreamAppStub.on('upgrade', (req, socket) => {
      capturedUpgradeHeaders.push({ ...req.headers })
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Sec-WebSocket-Accept: dummy\r\n\r\n',
      )
      socket.end()
    })
    const upstreamAppUrl = await new Promise((ok, fail) => {
      upstreamAppStub.once('error', fail)
      upstreamAppStub.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${String(upstreamAppStub.address().port)}`))
    })

    const orchStub = createServer((req, res) => {
      req.resume()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname.endsWith('/stop')) {
        orchStopCalls.push(url.pathname)
        if (onOrchStop !== undefined) {
          Promise.resolve(onOrchStop(url.pathname)).finally(() => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ status: 'stopped' }))
          })
          return
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'stopped' }))
    })
    const orchBase = await new Promise((ok, fail) => {
      orchStub.once('error', fail)
      orchStub.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${String(orchStub.address().port)}`))
    })

    try {
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'proxy-audit.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: boot,
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
        DSMATRIX_ORCHESTRATOR_URL: orchBase,
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const baseUrl = new URL(base)
      const port = Number(baseUrl.port)

      // Admin login cookie
      const adminBootRes = await fetch(`${base}/admin/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: boot }),
      })
      assert.equal(adminBootRes.status, 200)
      const adminCookie = (adminBootRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')

      // Create member + real web session cookie
      const now = Date.now()
      const member = await app.store.createUser({ name: '陈工', email: 'chengong@proxy-audit.example', role: 'member' })
      const memberCookie = await webDevSignIn(base, 'chengong@proxy-audit.example')

      // Provision running virtual_desktop workspace wired to our real upstream stub + real VNC bridge.
      const devKeys = generateKeyPairSync('ed25519')
      const deviceId = 'dev_proxy_audit'
      await db.run(
        "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, 'linux', 'x64', 'vd-audit', 'web_managed', 1, 'active', $5, $5)",
        [deviceId, tenantId, member.id, devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), now],
      )
      const ws = await app.webWorkspaceStore.getOrCreateWorkspace(member.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 }, now)
      rfb = await startMinimalRfbServer(vncPassword)
      vncBridge = await startAuthenticatedVncBridge({
        bindHost: '127.0.0.1',
        port: 0,
        ticketSecret: deriveWorkspaceTicketSecret(SERVER_SECRET, ws.id),
        expectedTenantId: tenantId,
        expectedWorkspaceId: ws.id,
        vncHost: '127.0.0.1',
        vncPort: rfb.port,
        getVncPassword: () => vncPassword,
      })
      await app.webWorkspaceStore.updateWorkspace(ws.id, {
        deviceId,
        workspaceKind: 'virtual_desktop',
        status: 'running',
        containerId: 'cid_ws_audit',
        internalEndpoint: upstreamAppUrl,
        vncInternalEndpoint: `http://127.0.0.1:${String(vncBridge.port)}`,
        startedAt: now,
        lastActiveAt: now,
      }, now)

      // 1. HTTP proxy strips Connection-nominated hop headers (both request and response) and VNC ticket header.
      const httpCheck = await new Promise((resolveRes, rejectRes) => {
        const req = httpRequest({
          hostname: '127.0.0.1',
          port,
          path: `/app/${encodeURIComponent(ws.id)}/ping`,
          method: 'GET',
          headers: {
            host: `127.0.0.1:${String(port)}`,
            cookie: memberCookie,
            connection: 'keep-alive, X-Hop-Secret',
            'x-hop-secret': 'should-not-leak',
            'x-dsmatrix-vnc-ticket': 'forged-ticket',
          },
        }, (res) => {
          res.resume()
          res.once('end', () => resolveRes({ status: res.statusCode, headers: res.headers }))
        })
        req.once('error', rejectRes)
        req.end()
      })
      assert.equal(httpCheck.status, 200)
      assert.equal(httpCheck.headers['x-upstream-hop'], undefined, 'upstream Connection-nominated response header must be stripped')
      assert.match(String(httpCheck.headers['content-type'] ?? ''), /application\/json/u)
      const lastHttpHdrs = capturedHttpHeaders.at(-1)
      assert.equal(lastHttpHdrs['x-hop-secret'], undefined, 'Connection-nominated hop header must be stripped')
      assert.equal(lastHttpHdrs['x-dsmatrix-vnc-ticket'], undefined, 'VNC ticket header must be stripped on app HTTP proxy')

      // 2. App WS upgrade rejects non-GET (405) and missing Sec-WebSocket-Key (400).
      const postWsHead = await rawHttpExchange('127.0.0.1', port, [
        `POST /app/${ws.id}/ws HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        `Cookie: ${memberCookie}`,
        '',
        '',
      ].join('\r\n'))
      assert.match(postWsHead, /^HTTP\/1\.1 405 /u, 'non-GET WebSocket upgrade must be rejected with 405')

      const noKeyHead = await rawHttpExchange('127.0.0.1', port, [
        `GET /app/${ws.id}/ws HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        `Cookie: ${memberCookie}`,
        '',
        '',
      ].join('\r\n'))
      assert.match(noKeyHead, /^HTTP\/1\.1 400 /u, 'WebSocket upgrade missing Sec-WebSocket-Key must be rejected with 400')

      // 3. Valid App WS upgrade strips Content-Length, Connection-nominated custom headers, and VNC ticket,
      //    while preserving Upgrade, Connection: Upgrade, and end-to-end sec-websocket-* headers.
      const wsTestKey = randomBytes(16).toString('base64')
      const cleanWsHead = await rawHttpExchange('127.0.0.1', port, [
        `GET /app/${ws.id}/ws HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        'Upgrade: websocket',
        'Connection: keep-alive, Upgrade, X-Smuggle, sec-websocket-key, sec-websocket-protocol',
        'X-Smuggle: hidden',
        'Content-Length: 10',
        'X-Dsmatrix-Vnc-Ticket: forged',
        `Sec-WebSocket-Key: ${wsTestKey}`,
        'Sec-WebSocket-Protocol: chat.v1',
        'Sec-WebSocket-Version: 13',
        `Cookie: ${memberCookie}`,
        '',
        '',
      ].join('\r\n'))
      assert.match(cleanWsHead, /^HTTP\/1\.1 101 /u)
      const upHdrs = capturedUpgradeHeaders.at(-1)
      assert.equal(upHdrs['content-length'], undefined, 'Content-Length must be stripped from WS upgrade')
      assert.equal(upHdrs['x-smuggle'], undefined, 'Connection-nominated header must be stripped from WS upgrade')
      assert.equal(upHdrs['x-dsmatrix-vnc-ticket'], undefined, 'VNC ticket header must be stripped from app WS upgrade')
      assert.equal(upHdrs['upgrade'], 'websocket')
      assert.equal(upHdrs['connection'], 'Upgrade')
      assert.equal(upHdrs['sec-websocket-key'], wsTestKey, 'Connection header must never strip Sec-WebSocket-Key')
      assert.equal(upHdrs['sec-websocket-protocol'], 'chat.v1', 'Connection header must never strip Sec-WebSocket-Protocol')

      // 4. Active noVNC WebSocket is forcibly torn down when user role becomes auditor or approval ends/expires.
      const apr = await app.approvalStore.createApproval(member.id, {
        deviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'need takeover',
        timeoutSeconds: 120,
      })
      const makeVncUpgradeReq = () => [
        `GET /v1/computer-nodes/${deviceId}/vnc?approvalId=${encodeURIComponent(apr.id)} HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        `Cookie: ${memberCookie}`,
        '',
        '',
      ].join('\r\n')

      const vncConn1 = await openRawWsAndWaitClose('127.0.0.1', port, makeVncUpgradeReq())
      assert.match(vncConn1.head, /^HTTP\/1\.1 101 /u, 'member must establish noVNC tunnel')
      await db.run("UPDATE users SET role = 'auditor' WHERE tenant_id = $1 AND id = $2", [tenantId, member.id])
      await app.webProxy.sweepExpiredAppSessions()
      const closedOnAuditor = await Promise.race([
        vncConn1.closedPromise,
        new Promise((r) => setTimeout(() => r(false), 1_500)),
      ])
      assert.equal(closedOnAuditor, true, 'active noVNC tunnel must be forcibly torn down when role becomes auditor')

      // Restore role to member before creating service account; verify bootstrap admin is denied human personal takeover
      // (403 privacy isolation), while bootstrap admin takeover of a service account survives sweep while pending and closes on expiry.
      await db.run("UPDATE users SET role = 'member' WHERE tenant_id = $1 AND id = $2", [tenantId, member.id])
      const makeAdminVncUpgradeReq = (targetDevId, targetAprId) => [
        `GET /v1/computer-nodes/${targetDevId}/vnc?approvalId=${encodeURIComponent(targetAprId)} HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        `Cookie: ${adminCookie}`,
        '',
        '',
      ].join('\r\n')
      const adminPersonalDeny = await rawHttpExchange('127.0.0.1', port, makeAdminVncUpgradeReq(deviceId, apr.id))
      assert.match(adminPersonalDeny, /^HTTP\/1\.1 403 /u, 'bootstrap admin must be denied human personal VNC takeover')

      const svc = await app.store.createServiceAccount({ name: 'VncAuditSvc', ownerUserId: member.id })
      const svcDeviceId = 'dev_proxy_audit_svc'
      await db.run(
        "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, 'linux', 'x64', 'vd-svc', 'web_managed', 1, 'active', $5, $5)",
        [svcDeviceId, tenantId, svc.id, devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), now],
      )
      const svcWs = await app.webWorkspaceStore.getOrCreateWorkspace(svc.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 }, now)
      svcVncBridge = await startAuthenticatedVncBridge({
        bindHost: '127.0.0.1',
        port: 0,
        ticketSecret: deriveWorkspaceTicketSecret(SERVER_SECRET, svcWs.id),
        expectedTenantId: tenantId,
        expectedWorkspaceId: svcWs.id,
        vncHost: '127.0.0.1',
        vncPort: rfb.port,
        getVncPassword: () => vncPassword,
      })
      await app.webWorkspaceStore.updateWorkspace(svcWs.id, {
        deviceId: svcDeviceId,
        workspaceKind: 'virtual_desktop',
        status: 'running',
        containerId: 'cid_ws_audit_svc',
        internalEndpoint: upstreamAppUrl,
        vncInternalEndpoint: `http://127.0.0.1:${String(svcVncBridge.port)}`,
        startedAt: now,
        lastActiveAt: now,
      }, now)
      const svcApr = await app.approvalStore.createApproval(svc.id, {
        deviceId: svcDeviceId,
        kind: 'desktop_takeover',
        toolName: 'request_human_takeover',
        reason: 'service account takeover',
        timeoutSeconds: 120,
      })
      // Unassigned service-account approval allows bootstrap system admin takeover.
      await db.run('UPDATE approval_requests SET approver_user_id = NULL WHERE tenant_id = $1 AND id = $2', [tenantId, svcApr.id])
      const adminVncConn = await openRawWsAndWaitClose('127.0.0.1', port, makeAdminVncUpgradeReq(svcDeviceId, svcApr.id))
      assert.match(adminVncConn.head, /^HTTP\/1\.1 101 /u, 'bootstrap admin must establish service-account noVNC tunnel')
      let adminVncClosed = false
      void adminVncConn.closedPromise.then(() => { adminVncClosed = true })
      await app.webProxy.sweepExpiredAppSessions()
      await new Promise((r) => setImmediate(r))
      assert.equal(adminVncClosed, false, 'bootstrap admin VNC tunnel must survive sweep while approval is pending')

      // Open a member VNC tunnel, then expire both approvals and verify sweep tears both down.
      const vncConn2 = await openRawWsAndWaitClose('127.0.0.1', port, makeVncUpgradeReq())
      assert.match(vncConn2.head, /^HTTP\/1\.1 101 /u)
      await db.run(
        "UPDATE approval_requests SET status = 'expired', expires_at = $1 WHERE tenant_id = $2 AND id IN ($3, $4)",
        [Date.now() - 1_000, tenantId, apr.id, svcApr.id],
      )
      await app.webProxy.sweepExpiredAppSessions()
      const closedOnExpire = await Promise.race([
        Promise.all([vncConn2.closedPromise, adminVncConn.closedPromise]).then(() => true),
        new Promise((r) => setTimeout(() => r(false), 1_500)),
      ])
      assert.equal(closedOnExpire, true, 'active member and bootstrap admin noVNC tunnels must be forcibly torn down when approval expires')

      // New VNC upgrade against an expired approval must be rejected immediately with 403.
      const expiredUpgradeHead = await rawHttpExchange('127.0.0.1', port, makeVncUpgradeReq())
      assert.match(expiredUpgradeHead, /^HTTP\/1\.1 403 /u, 'expired approval must fail VNC upgrade with 403')

      // 5. Pending escalation blocks concurrent wake and idle sleep, while POST /admin/api/workspaces serializes and clears pending escalation.
      const pendingWs = await app.webWorkspaceStore.updateWorkspace(ws.id, { pendingWorkspaceKind: 'virtual_desktop' })
      await app.webProxy.sleepWorkspace(pendingWs, { requireNoPendingEscalation: true })
      assert.equal(orchStopCalls.length, 0, 'idle sleep must skip workspace with pending escalation')
      assert.equal((await app.webWorkspaceStore.getWorkspace(ws.id))?.status, 'running')

      const sleepingWs = await app.webWorkspaceStore.updateWorkspace(ws.id, { status: 'sleeping' })
      await assert.rejects(
        () => app.webProxy.ensureWorkspaceRunning(sleepingWs),
        /workspace_escalating/u,
        'ensureWorkspaceRunning must reject while pending_workspace_kind is set',
      )

      await app.webWorkspaceStore.updateWorkspace(ws.id, { status: 'running' })
      const tierRes = await fetch(`${base}/admin/api/workspaces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ userId: member.id, workspaceKind: 'web' }),
      })
      assert.equal(tierRes.status, 200)
      const updatedWs = await app.webWorkspaceStore.getWorkspace(ws.id)
      assert.equal(updatedWs?.workspace_kind, 'web')
      assert.equal(updatedWs?.pending_workspace_kind, null, 'POST /admin/api/workspaces must clear pending escalation')
      assert.equal(updatedWs?.status, 'sleeping')
      assert.ok(orchStopCalls.length >= 1, 'POST /admin/api/workspaces tier switch must sleep running workspace inside lock')

      // 6. Fallback update inside sleepWorkspaceWithinLock must not clobber a concurrent 'starting' escalation row.
      await app.webWorkspaceStore.updateWorkspace(ws.id, { status: 'running', pendingWorkspaceKind: null })
      onOrchStop = async () => {
        await app.webWorkspaceStore.updateWorkspace(ws.id, { status: 'starting', pendingWorkspaceKind: 'virtual_desktop' })
      }
      const raceWs = await app.webWorkspaceStore.getWorkspace(ws.id)
      const raceResult = await app.webProxy.sleepWorkspace(raceWs, { requireNoPendingEscalation: true })
      onOrchStop = undefined
      assert.equal(raceResult, undefined)
      const afterRace = await app.webWorkspaceStore.getWorkspace(ws.id)
      assert.equal(afterRace?.status, 'starting', 'idle sleep fallback must preserve concurrent starting status')
      assert.equal(afterRace?.pending_workspace_kind, 'virtual_desktop')

      // 7. POST /admin/api/workspaces/:id/sleep clears pending escalation and sleeps cleanly under workspace locks.
      const sleepRes = await fetch(`${base}/admin/api/workspaces/${encodeURIComponent(ws.id)}/sleep`, {
        method: 'POST',
        headers: { cookie: adminCookie },
      })
      assert.equal(sleepRes.status, 200)
      const afterAdminSleep = await app.webWorkspaceStore.getWorkspace(ws.id)
      assert.equal(afterAdminSleep?.status, 'sleeping')
      assert.equal(afterAdminSleep?.pending_workspace_kind, null)

      // 8. VNC upgrade response head sanitizer must strip upstream Set-Cookie and internal x-dsmatrix-* headers.
      const { sanitizeVncUpgradeResponseHead } = await import('../../../apps/server/src/web-proxy/upgrade-handlers.ts')
      const rawVncHead = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
        'Set-Cookie: dsmatrix_console=spoofed; Path=/; HttpOnly',
        'set-cookie2: sid=evil',
        'X-DSMatrix-Internal: 1',
      ].join('\r\n')
      const cleanVncHead = sanitizeVncUpgradeResponseHead(rawVncHead)
      assert.ok(cleanVncHead.includes('Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo='))
      assert.equal(/set-cookie/iu.test(cleanVncHead), false, 'VNC upgrade response must strip Set-Cookie headers')
      assert.equal(/x-dsmatrix-/iu.test(cleanVncHead), false, 'VNC upgrade response must strip x-dsmatrix-* headers')
    } finally {
      await svcVncBridge?.close().catch(() => undefined)
      await vncBridge?.close().catch(() => undefined)
      rfb?.server.closeAllConnections?.()
      if (rfb !== undefined) await new Promise((ok) => rfb.server.close(ok))
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      upstreamAppStub.closeAllConnections?.()
      await new Promise((ok) => upstreamAppStub.close(ok))
      orchStub.closeAllConnections?.()
      await new Promise((ok) => orchStub.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
}
