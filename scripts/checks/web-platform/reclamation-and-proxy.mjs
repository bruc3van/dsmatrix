import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBrowserPoolManager, createBrowserPoolServer, resolveChromiumExecutablePath } from '@dsmatrix/browser-pool'
import { createDockerDriver, createOrchestratorClient, createOrchestratorServer } from '@dsmatrix/orchestrator'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { ORCHESTRATOR_TOKEN, SERVER_SECRET, mergeCookies, adminJson, webDevSignIn, openRawWsTunnel } from './harness.mjs'

export function registerReclamationAndProxyTests() {
  test('cloud resource reclamation hardening: orchestrator rollback/volumes, reconciler, Tier 2 idle app tab, delete cascade & offboard purge', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-reclaim-hardening-'))
    let sockDir
    let fakeDockerServer
    let orchServer
    let fakeOrchServer
    let app
    let db
    try {
      // 1. Real Unix-socket Docker Engine stub testing create-failure volume rollback, restart-failure stop rollback, and volume GC.
      if (process.platform !== 'win32') {
        sockDir = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dsm-rb-'))
        const sockPath = join(sockDir, 'd.sock')
        const containers = new Map()
        const volumes = new Map()
        let failStartFor = 'ws_fail_create'
        let mappedHostPort = 1
        let stopCalls = []

        fakeDockerServer = createServer(async (req, res) => {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const rawBody = Buffer.concat(chunks).toString('utf8')
          const url = new URL(req.url ?? '/', 'http://docker')
          const path = url.pathname
          const json = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(JSON.stringify(body))
          }

          if (req.method === 'GET' && path === '/networks/dsmatrix-exec-net') {
            json(200, {
              Name: 'dsmatrix-exec-net',
              Driver: 'bridge',
              Options: { 'com.docker.network.bridge.enable_icc': 'false' },
            })
            return
          }
          if (req.method === 'POST' && path === '/volumes/create') {
            const body = JSON.parse(rawBody || '{}')
            volumes.set(body.Name, { Name: body.Name, Labels: body.Labels ?? {}, CreatedAt: new Date(Date.now() - 48 * 3_600_000).toISOString() })
            json(201, volumes.get(body.Name))
            return
          }
          if (req.method === 'GET' && path === '/volumes') {
            json(200, { Volumes: [...volumes.values()] })
            return
          }
          const volMatch = /^\/volumes\/([^/]+)$/u.exec(path)
          if (volMatch !== null) {
            const name = decodeURIComponent(volMatch[1])
            if (req.method === 'GET') {
              const v = volumes.get(name)
              if (v === undefined) { json(404, { message: 'not found' }); return }
              json(200, v)
              return
            }
            if (req.method === 'DELETE') {
              if (!volumes.has(name)) { json(404, { message: 'not found' }); return }
              volumes.delete(name)
              res.writeHead(204)
              res.end()
              return
            }
          }
          if (req.method === 'GET' && path === '/containers/json') {
            json(200, [...containers.values()].map((c) => ({
              Id: c.Id,
              Names: ['/' + c.Name],
              State: c.Running ? 'running' : 'exited',
              Created: Math.floor(c.CreatedAt / 1000),
              Labels: c.Labels,
              NetworkSettings: { Networks: { 'dsmatrix-exec-net': { IPAddress: c.Ip } } },
            })))
            return
          }
          if (req.method === 'POST' && path === '/containers/create') {
            const name = url.searchParams.get('name')
            const body = JSON.parse(rawBody || '{}')
            const rec = {
              Id: 'cid_' + name,
              Name: name,
              Running: false,
              CreatedAt: Date.now(),
              StartedAt: new Date().toISOString(),
              Labels: body.Labels ?? {},
              Ip: '127.0.0.1',
            }
            containers.set(name, rec)
            json(201, { Id: rec.Id })
            return
          }
          const inspectMatch = /^\/containers\/([^/]+)\/json$/u.exec(path)
          if (req.method === 'GET' && inspectMatch !== null) {
            const name = decodeURIComponent(inspectMatch[1])
            const rec = containers.get(name)
            if (rec === undefined) { json(404, { message: 'no such container' }); return }
            json(200, {
              Id: rec.Id,
              Name: '/' + rec.Name,
              Created: new Date(rec.CreatedAt).toISOString(),
              State: { Running: rec.Running, Status: rec.Running ? 'running' : 'exited', StartedAt: rec.StartedAt },
              Config: { Labels: rec.Labels },
              NetworkSettings: {
                Networks: { 'dsmatrix-exec-net': { IPAddress: rec.Ip } },
                Ports: { '3080/tcp': [{ HostIp: '127.0.0.1', HostPort: String(mappedHostPort) }] },
              },
            })
            return
          }
          const startMatch = /^\/containers\/([^/]+)\/start$/u.exec(path)
          if (req.method === 'POST' && startMatch !== null) {
            const name = decodeURIComponent(startMatch[1])
            const rec = containers.get(name)
            if (rec === undefined) { json(404, { message: 'missing' }); return }
            if (rec.Labels['dsmatrix.workspace_id'] === failStartFor) {
              json(500, { message: 'simulated_start_failure' })
              return
            }
            rec.Running = true
            rec.StartedAt = new Date().toISOString()
            res.writeHead(204)
            res.end()
            return
          }
          const stopMatch = /^\/containers\/([^/]+)\/stop$/u.exec(path)
          if (req.method === 'POST' && stopMatch !== null) {
            const name = decodeURIComponent(stopMatch[1])
            const rec = containers.get(name)
            stopCalls.push(name)
            if (rec !== undefined) rec.Running = false
            res.writeHead(204)
            res.end()
            return
          }
          const delMatch = /^\/containers\/([^/]+)$/u.exec(path)
          if (req.method === 'DELETE' && delMatch !== null) {
            const name = decodeURIComponent(delMatch[1])
            containers.delete(name)
            res.writeHead(204)
            res.end()
            return
          }
          json(404, { message: 'unhandled ' + req.method + ' ' + path })
        })
        await new Promise((ok) => fakeDockerServer.listen(sockPath, ok))

        const driver = createDockerDriver({
          socketPath: sockPath,
          execNetwork: 'dsmatrix-exec-net',
          allowedImages: ['dsmatrix-web:latest'],
          returnHost: '127.0.0.1',
          readyTimeoutMs: 300,
        })

        // 1a. Start failure on freshly created workspace rolls back BOTH container and freshly created volume.
        await assert.rejects(
          () => driver.ensure({
            tenantId: 't_rb',
            userId: 'u_1',
            workspaceId: 'ws_fail_create',
            volumeRef: 'dsmatrix-workspace-trb-failcreate',
            image: 'dsmatrix-web:latest',
            cpus: 1,
            memoryLimitBytes: 512 * 1024 * 1024,
            diskQuotaBytes: 1024 * 1024 * 1024,
            pidsLimit: 128,
            publicUrl: 'http://127.0.0.1/app/ws_fail_create/',
            trustedHost: '127.0.0.1',
            env: {},
          }),
          /simulated_start_failure/u,
        )
        assert.equal(containers.size, 0, 'failed create must force-remove container')
        assert.equal(volumes.size, 0, 'failed create must roll back freshly created volume')

        // 1b. Restarting an existing stopped container whose readiness probe times out must stop the container.
        failStartFor = ''
        await assert.rejects(
          () => driver.ensure({
            tenantId: 't_rb',
            userId: 'u_1',
            workspaceId: 'ws_timeout_restart',
            volumeRef: 'dsmatrix-workspace-trb-timeout',
            image: 'dsmatrix-web:latest',
            cpus: 1,
            memoryLimitBytes: 512 * 1024 * 1024,
            diskQuotaBytes: 1024 * 1024 * 1024,
            pidsLimit: 128,
            publicUrl: 'http://127.0.0.1/app/ws_timeout_restart/',
            trustedHost: '127.0.0.1',
            env: {},
          }),
          /did not become ready/u,
        )
        // Freshly created container & volume were cleaned up on initial create timeout too.
        assert.equal(containers.size, 0)
        assert.equal(volumes.size, 0)

        // Pre-seed a stopped container + volume with matching specHash, then trigger restart readiness timeout.
        const restartReq = {
          tenantId: 't_rb',
          userId: 'u_1',
          workspaceId: 'ws_existing_stopped',
          volumeRef: 'dsmatrix-workspace-trb-existing',
          image: 'dsmatrix-web:latest',
          cpus: 1,
          memoryLimitBytes: 512 * 1024 * 1024,
          diskQuotaBytes: 1024 * 1024 * 1024,
          pidsLimit: 128,
          publicUrl: 'http://127.0.0.1/app/ws_existing_stopped/',
          trustedHost: '127.0.0.1',
          env: {},
        }
        // Start a temporary listening port so initial create succeeds, then close it so restart readiness times out.
        const tempTarget = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
        await new Promise((ok) => tempTarget.listen(0, '127.0.0.1', ok))
        const tempPort = tempTarget.address().port
        mappedHostPort = tempPort
        const driverWithPort = createDockerDriver({
          socketPath: sockPath,
          execNetwork: 'dsmatrix-exec-net',
          allowedImages: ['dsmatrix-web:latest'],
          returnHost: '127.0.0.1',
          readyTimeoutMs: 300,
        })
        try {
          await driverWithPort.ensure(restartReq)
          await driverWithPort.stop('ws_existing_stopped')
        } finally {
          tempTarget.closeAllConnections?.()
          await new Promise((ok) => tempTarget.close(ok))
        }
        stopCalls = []
        await assert.rejects(() => driverWithPort.ensure(restartReq), /did not become ready/u)
        assert.equal(stopCalls.length, 1, 'restart readiness failure must stop the restarted container')
        assert.equal(containers.get('dsmatrix-workspace-existing_stopped')?.Running, false, 'restarted container must be stopped after rollback')
        assert.equal(volumes.has('dsmatrix-workspace-trb-existing'), true, 'existing volume must be preserved on restart failure')

        // 1c. listVolumes & removeVolume via orchestrator HTTP server.
        orchServer = createOrchestratorServer({
          host: '127.0.0.1',
          port: 0,
          token: ORCHESTRATOR_TOKEN,
          allowedImages: ['dsmatrix-web:latest'],
          maxActiveContainers: 1,
        }, driverWithPort)
        const orchBase = await orchServer.listen()
        const orchClient = createOrchestratorClient({ baseUrl: orchBase, token: ORCHESTRATOR_TOKEN })
        const listedVols = await orchClient.listVolumes()
        assert.equal(listedVols.length, 1)
        assert.equal(listedVols[0].volumeRef, 'dsmatrix-workspace-trb-existing')
        assert.equal(listedVols[0].tenantId, 't_rb')
        await orchClient.remove('ws_existing_stopped', { removeVolume: false })
        await orchClient.removeVolume('dsmatrix-workspace-trb-existing', { workspaceId: 'ws_existing_stopped' })
        assert.equal((await orchClient.listVolumes()).length, 0, 'removeVolume must delete orphan Docker volume')
      }

      // 2. Control-plane reconciler, Tier 2 idle app tab sleep, delete cascade, and offboard/orphan volume retention.
      const fakeRuntimes = new Map()
      const fakeVolumes = new Map()
      const orchCalls = []
      fakeOrchServer = createServer(async (req, res) => {
        const chunks = []
        for await (const c of req) chunks.push(c)
        const body = Buffer.concat(chunks).toString('utf8')
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const json = (status, data) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(data))
        }
        if (req.method === 'GET' && url.pathname === '/healthz') {
          json(200, { ok: true, capabilities: { driver: 'docker', diskQuotaEnforced: false } })
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/workspaces') {
          json(200, { workspaces: [...fakeRuntimes.values()] })
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/volumes') {
          json(200, { volumes: [...fakeVolumes.values()] })
          return
        }
        const delVol = /^\/v1\/volumes\/([^/]+)$/u.exec(url.pathname)
        if (req.method === 'DELETE' && delVol !== null) {
          const ref = decodeURIComponent(delVol[1])
          orchCalls.push(`removeVolume:${ref}`)
          fakeVolumes.delete(ref)
          json(200, { ok: true })
          return
        }
        const stMatch = /^\/v1\/workspaces\/([^/]+)\/status$/u.exec(url.pathname)
        if (req.method === 'GET' && stMatch !== null) {
          const id = decodeURIComponent(stMatch[1])
          const rt = fakeRuntimes.get(id)
          if (rt === undefined) { json(404, { error: 'workspace_not_found' }); return }
          json(200, rt)
          return
        }
        const stopMatch = /^\/v1\/workspaces\/([^/]+)\/stop$/u.exec(url.pathname)
        if (req.method === 'POST' && stopMatch !== null) {
          const id = decodeURIComponent(stopMatch[1])
          orchCalls.push(`stop:${id}`)
          fakeRuntimes.delete(id)
          json(200, { workspaceId: id, status: 'sleeping' })
          return
        }
        const delWs = /^\/v1\/workspaces\/([^/]+)$/u.exec(url.pathname)
        if (req.method === 'DELETE' && delWs !== null) {
          const id = decodeURIComponent(delWs[1])
          const rmVol = url.searchParams.get('removeVolume') === '1'
          const volRef = url.searchParams.get('volumeRef')
          orchCalls.push(`remove:${id}:rmVol=${String(rmVol)}`)
          fakeRuntimes.delete(id)
          if (rmVol && volRef) fakeVolumes.delete(volRef)
          json(200, { ok: true })
          return
        }
        const ensMatch = /^\/v1\/workspaces\/([^/]+)\/ensure$/u.exec(url.pathname)
        if (req.method === 'POST' && ensMatch !== null) {
          const id = decodeURIComponent(ensMatch[1])
          const parsed = JSON.parse(body || '{}')
          const rt = {
            workspaceId: id,
            tenantId: parsed.tenantId,
            status: 'running',
            internalEndpoint: 'http://127.0.0.1:19999',
            startedAt: Date.now(),
          }
          fakeRuntimes.set(id, rt)
          fakeVolumes.set(parsed.volumeRef, { volumeRef: parsed.volumeRef, workspaceId: id, tenantId: parsed.tenantId, createdAt: Date.now() })
          json(200, rt)
          return
        }
        json(404, { error: 'route_not_found' })
      })
      await new Promise((ok) => fakeOrchServer.listen(0, '127.0.0.1', ok))
      const fakeOrchBase = `http://127.0.0.1:${String(fakeOrchServer.address().port)}`

      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'reclaim.sqlite')}`
      db = await openDb(dbUrl)
      const tenantId = 't-reclaim-' + String(Date.now())
      const bootToken = 'boot-reclaim-hardening-0123456789abcdef'
      const config = loadConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:8080',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DATABASE_URL: dbUrl,
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: bootToken,
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ORCHESTRATOR_URL: fakeOrchBase,
        DSMATRIX_ORCHESTRATOR_TOKEN: ORCHESTRATOR_TOKEN,
        DSMATRIX_WEB_IDLE_MINUTES: '10',
        DSMATRIX_OFFBOARDED_WORKSPACE_RETENTION_DAYS: '7',
      })
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const bootResp = await adminJson(base, null, 'POST', '/admin/api/session', { token: bootToken })
      assert.equal(bootResp.status, 200)
      const bootCookie = mergeCookies('', bootResp.cookies)

      const alice = (await adminJson(base, bootCookie, 'POST', '/admin/api/users', { name: 'Alice', email: 'alice@reclaim.example' })).json
      const bob = (await adminJson(base, bootCookie, 'POST', '/admin/api/users', { name: 'Bob', email: 'bob@reclaim.example' })).json
      const carol = (await adminJson(base, bootCookie, 'POST', '/admin/api/users', { name: 'Carol', email: 'carol@reclaim.example' })).json

      // Reconciler cases:
      // - Orphan runtime for this tenant -> stopped; orphan runtime for other-tenant -> untouched.
      // - Terminal Pod runtime -> cleaned.
      // - Stale 'starting' DB row with missing container -> marked 'error'.
      // - Vanished 'running' DB row -> confirmed via /status 404 and synced to 'sleeping'.
      const now = Date.now()
      const wsAlice = await app.webWorkspaceStore.getOrCreateWorkspace(alice.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 })
      const wsBob = await app.webWorkspaceStore.getOrCreateWorkspace(bob.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 })
      const wsCarol = await app.webWorkspaceStore.getOrCreateWorkspace(carol.id, { diskQuotaBytes: 1e9, memoryLimitBytes: 1e9 })
      await app.webWorkspaceStore.updateWorkspace(wsAlice.id, { status: 'starting' }, now - 300_000)
      await app.webWorkspaceStore.updateWorkspace(wsBob.id, { status: 'running', internalEndpoint: 'http://127.0.0.1:1', startedAt: now - 300_000 }, now - 300_000)

      fakeRuntimes.set('ws_orphan_mine', { workspaceId: 'ws_orphan_mine', tenantId, status: 'running', startedAt: now - 300_000 })
      fakeRuntimes.set('ws_orphan_other', { workspaceId: 'ws_orphan_other', tenantId: 'other-tenant', status: 'running', startedAt: now - 300_000 })
      fakeRuntimes.set('ws_terminal_pod', { workspaceId: 'ws_terminal_pod', tenantId, status: 'error', terminal: true })

      const rec = await app.reconcileWorkspacesNow(now, { graceMs: 60_000, staleStartingMs: 120_000 })
      assert.equal(rec.stoppedOrphans, 1, 'must stop own-tenant orphan runtime only')
      assert.equal(rec.cleanedTerminal, 1, 'must clean terminal Pod runtime')
      assert.equal(rec.recoveredStarting, 1, 'must recover stale starting row to error')
      assert.equal(rec.syncedToSleeping, 1, 'must sync vanished running row to sleeping')
      assert.equal(fakeRuntimes.has('ws_orphan_mine'), false)
      assert.equal(fakeRuntimes.has('ws_orphan_other'), true, 'other-tenant runtime must never be stopped')
      assert.equal((await app.webWorkspaceStore.getWorkspace(wsAlice.id))?.status, 'error')
      assert.equal((await app.webWorkspaceStore.getWorkspace(wsBob.id))?.status, 'sleeping')

      // Tier 2 idle app tab sleep (F-06): an open app WebSocket tunnel with no recent business activity
      // must NOT keep the workspace running forever past DSMATRIX_WEB_IDLE_MINUTES (10m).
      const wsUpstreamSockets = new Set()
      const wsUpstream = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
      wsUpstream.on('upgrade', (_req, socket) => {
        wsUpstreamSockets.add(socket)
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        socket.resume()
        socket.once('end', () => socket.destroy())
        socket.once('close', () => wsUpstreamSockets.delete(socket))
        socket.on('error', () => socket.destroy())
      })
      await new Promise((ok) => wsUpstream.listen(0, '127.0.0.1', ok))
      const wsUpstreamPort = wsUpstream.address().port
      let wsAppSocket
      let clearWsCloseGuard = () => undefined
      try {
        await app.webWorkspaceStore.updateWorkspace(wsAlice.id, {
          status: 'running',
          internalEndpoint: `http://127.0.0.1:${String(wsUpstreamPort)}`,
          startedAt: now,
          lastActiveAt: now,
        }, now)
        fakeRuntimes.set(wsAlice.id, { workspaceId: wsAlice.id, tenantId, status: 'running', internalEndpoint: `http://127.0.0.1:${String(wsUpstreamPort)}`, startedAt: now })
        const aliceWebCookie = await webDevSignIn(base, 'alice@reclaim.example')
        const tunnel = await openRawWsTunnel(base, `/app/${encodeURIComponent(wsAlice.id)}/ws`, aliceWebCookie)
        wsAppSocket = tunnel.socket
        assert.ok(tunnel.headers.startsWith('HTTP/1.1 101'), `expected 101 Switching Protocols, got: ${tunnel.headers}`)
        const wsClientClosedPromise = new Promise((resolveClosed, rejectClosed) => {
          const guard = setTimeout(() => {
            rejectClosed(new Error('timed out waiting for client WS socket to close on workspace sleep'))
          }, 3_000)
          clearWsCloseGuard = () => clearTimeout(guard)
          wsAppSocket.once('close', () => {
            clearTimeout(guard)
            resolveClosed(true)
          })
        })
        wsAppSocket.resume()
        assert.equal(app.webProxy.hasActiveAppTunnel(wsAlice.id), true, 'app WS tunnel must be active before idle sleep')
        // Simulate 20 minutes of idle tab (past 10m idle timeout) with no business frames.
        // Wait for the fire-and-forget WS-connect touchWorkspaceActivity() write to settle on PostgreSQL
        // before backdating last_active_at, and verify the backdated value was not overwritten.
        await new Promise((r) => setTimeout(r, 80))
        const idleBackdated = Date.now() - 20 * 60_000
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await db.run(
            'UPDATE web_workspaces SET last_active_at = $1, started_at = $1, updated_at = $1 WHERE tenant_id = $2 AND id = $3',
            [idleBackdated, tenantId, wsAlice.id],
          )
          const rowAfterUpdate = await app.webWorkspaceStore.getWorkspace(wsAlice.id)
          if (rowAfterUpdate?.last_active_at === idleBackdated) break
          await new Promise((r) => setTimeout(r, 40))
        }
        const tickRes = await app.scheduler.tickNow(Date.now())
        assert.ok(tickRes.sleptWorkspaces >= 1, 'Tier 2 idle sleep must sleep workspace with idle app WS tunnel')
        assert.equal((await app.webWorkspaceStore.getWorkspace(wsAlice.id))?.status, 'sleeping')
        assert.equal(app.webProxy.hasActiveAppTunnel(wsAlice.id), false, 'idle app WS tunnel must be torn down on sleep')
        const wsClientClosed = await wsClientClosedPromise
        assert.equal(wsClientClosed, true, 'client WS socket must close when workspace sleeps')
      } finally {
        clearWsCloseGuard()
        wsAppSocket?.destroy()
        for (const s of [...wsUpstreamSockets]) s.destroy()
        wsUpstreamSockets.clear()
        wsUpstream.closeAllConnections?.()
        await new Promise((ok) => wsUpstream.close(ok))
      }

      // Delete cascade (F-05, F-09): default DELETE removes volume, cancels queued runs, and revokes bound web_managed device.
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'bob-ws', 'web_managed', 1, 'active', $4, $4)`,
        ['dev_bob_ws', tenantId, bob.id, now],
      )
      await app.webWorkspaceStore.updateWorkspace(wsBob.id, { deviceId: 'dev_bob_ws' })
      fakeVolumes.set(wsBob.volume_ref, { volumeRef: wsBob.volume_ref, workspaceId: wsBob.id, tenantId, createdAt: now })
      const bobQueuedRun = await app.automationStore.createMemberRun({
        userId: bob.id,
        triggeredBy: bob.id,
        targetDeviceId: 'dev_bob_ws',
        targetWorkspaceId: wsBob.id,
        prompt: 'queued before delete',
        now,
      })
      const delRes = await adminJson(base, bootCookie, 'DELETE', `/admin/api/workspaces/${wsBob.id}`)
      assert.equal(delRes.status, 200)
      assert.ok(orchCalls.includes(`remove:${wsBob.id}:rmVol=true`), 'DELETE workspace must default removeVolume=true')
      assert.equal(fakeVolumes.has(wsBob.volume_ref), false, 'workspace volume must be removed on default DELETE')
      assert.equal((await app.automationStore.getRun(bobQueuedRun.id))?.status, 'cancelled', 'queued run must be cancelled on workspace delete')
      const bobDevAfter = await db.get('SELECT status FROM devices WHERE tenant_id = $1 AND id = $2', [tenantId, 'dev_bob_ws'])
      assert.equal(bobDevAfter?.status, 'revoked', 'bound web_managed device must be revoked on workspace delete')

      // Offboard cascade (F-09) + offboarded retention purge & orphan volume GC (F-05).
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'carol-ws', 'web_managed', 1, 'active', $4, $4)`,
        ['dev_carol_ws', tenantId, carol.id, now],
      )
      await app.webWorkspaceStore.updateWorkspace(wsCarol.id, {
        status: 'error',
        deviceId: 'dev_carol_ws',
        pendingWorkspaceKind: 'virtual_desktop',
        stoppedAt: now - 60 * 86_400_000,
      })
      fakeRuntimes.set(wsCarol.id, { workspaceId: wsCarol.id, tenantId, status: 'running' })
      fakeVolumes.set(wsCarol.volume_ref, { volumeRef: wsCarol.volume_ref, workspaceId: wsCarol.id, tenantId, createdAt: now - 10 * 86_400_000 })
      fakeVolumes.set('dsmatrix-workspace-orphan-mine', { volumeRef: 'dsmatrix-workspace-orphan-mine', workspaceId: 'ws_gone_1', tenantId, createdAt: now - 48 * 3_600_000 })
      fakeVolumes.set('dsmatrix-workspace-orphan-other', { volumeRef: 'dsmatrix-workspace-orphan-other', workspaceId: 'ws_gone_2', tenantId: 'other-tenant', createdAt: now - 48 * 3_600_000 })

      const offCarol = await adminJson(base, bootCookie, 'PATCH', `/admin/api/users/${carol.id}`, { status: 'disabled' })
      assert.equal(offCarol.status, 200)
      const carolWsAfterOff = await app.webWorkspaceStore.getWorkspace(wsCarol.id)
      assert.equal(carolWsAfterOff?.status, 'sleeping', 'offboard must sleep workspaces in error status too')
      assert.equal(carolWsAfterOff?.device_id, null, 'offboard must clear web_workspaces.device_id')
      assert.equal(carolWsAfterOff?.pending_workspace_kind, null, 'offboard must clear pending_workspace_kind')
      assert.ok((carolWsAfterOff?.stopped_at ?? 0) >= now, 'offboard must refresh stopped_at so retention starts from offboard time')

      // Running retention on the same day must NOT purge a freshly offboarded user's workspace even if it had an old stopped_at before offboard.
      const sameDayRet = await app.runWorkspaceRetentionNow(now, { orphanVolumeGraceMs: 24 * 3_600_000 })
      assert.equal(sameDayRet.purgedOffboarded, 0, 'freshly offboarded workspace must respect retention window')
      assert.ok(await app.webWorkspaceStore.getWorkspace(wsCarol.id), 'workspace must remain before retention expires')
      assert.equal(fakeVolumes.has(wsCarol.volume_ref), true, 'volume must remain before retention expires')

      const retRes = await app.runWorkspaceRetentionNow(now + 10 * 86_400_000, { orphanVolumeGraceMs: 24 * 3_600_000 })
      assert.equal(retRes.purgedOffboarded, 1, 'offboarded workspace past retention days must be purged with volume')
      assert.equal(sameDayRet.purgedOrphanVolumes + retRes.purgedOrphanVolumes, 1, 'own-tenant orphan volume past grace period must be purged once')
      assert.equal(await app.webWorkspaceStore.getWorkspace(wsCarol.id), undefined)
      assert.equal(fakeVolumes.has(wsCarol.volume_ref), false)
      assert.equal(fakeVolumes.has('dsmatrix-workspace-orphan-mine'), false)
      assert.equal(fakeVolumes.has('dsmatrix-workspace-orphan-other'), true, 'other-tenant orphan volume must be preserved')

      console.log('✓ cloud resource reclamation hardening verified (Docker rollback/volume GC, reconciler, delete cascade, offboard & orphan volume purge)')
    } finally {
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      if (orchServer !== undefined) await orchServer.close()
      if (fakeOrchServer !== undefined) {
        fakeOrchServer.closeAllConnections?.()
        await new Promise((ok) => fakeOrchServer.close(ok))
      }
      if (fakeDockerServer !== undefined) {
        fakeDockerServer.closeAllConnections?.()
        await new Promise((ok) => fakeDockerServer.close(ok))
      }
      if (sockDir !== undefined) rmSync(sockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('browser pool & egress proxy hardening: unregister aborts slow dial, client abort destroys fresh session, gateway closeByUser/closeByRun', async () => {
    const { startEgressProxy } = await import('../../../packages/browser-pool/src/egress-proxy.ts')
    const { createBrowserGateway } = await import('../../../apps/server/src/browser-gateway.ts')

    // 1. Egress proxy tracks sockets BEFORE TCP connect completes so unregisterSession immediately aborts slow dials.
    let dialedSockDestroyed = false
    let resolveDialStarted = () => undefined
    let clearDialStartedGuard = () => undefined
    const dialStartedPromise = new Promise((resolveStarted, rejectStarted) => {
      const guard = setTimeout(() => {
        rejectStarted(new Error('timed out waiting for egress proxy CONNECT dial to start'))
      }, 3_000)
      clearDialStartedGuard = () => clearTimeout(guard)
      resolveDialStarted = () => {
        clearTimeout(guard)
        resolveStarted()
      }
    })
    let resolveDialClosed = () => undefined
    let clearDialClosedGuard = () => undefined
    const dialClosedPromise = new Promise((resolveClosed, rejectClosed) => {
      const guard = setTimeout(() => {
        rejectClosed(new Error('timed out waiting for in-flight dialing socket to close on unregisterSession'))
      }, 3_000)
      clearDialClosedGuard = () => clearTimeout(guard)
      resolveDialClosed = () => {
        clearTimeout(guard)
        resolveClosed()
      }
    })
    const rawProxy = await startEgressProxy({
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      connectTcp: () => {
        // Return a real never-connecting socket wrapper (no connect event emitted until destroyed).
        const s = new net.Socket()
        s.once('close', () => {
          dialedSockDestroyed = true
          resolveDialClosed()
        })
        resolveDialStarted()
        return s
      },
    })
    let dialClient
    try {
      rawProxy.registerSession('sess_dial', 'sec_dial', {})
      const authHdr = 'Basic ' + Buffer.from('sess_dial:sec_dial', 'utf8').toString('base64')
      dialClient = net.connect(rawProxy.port, '127.0.0.1', () => {
        dialClient.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: ${authHdr}\r\n\r\n`)
      })
      dialClient.on('error', () => undefined)
      await dialStartedPromise
      rawProxy.unregisterSession('sess_dial')
      await dialClosedPromise
      assert.equal(dialedSockDestroyed, true, 'unregisterSession must immediately destroy an in-flight dialing socket')
    } finally {
      clearDialStartedGuard()
      clearDialClosedGuard()
      dialClient?.destroy()
      await rawProxy.close()
    }

    // 2. BrowserGateway lifecycle hooks (closeByUser, closeByDevice, closeByRun, shutdown) via real HTTP browser-pool server.
    const closedPoolIds = []
    let seq = 0
    const fakePoolHttp = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const json = (status, data) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(data))
      }
      if (req.method === 'POST' && url.pathname === '/v1/sessions/navigate') {
        seq += 1
        const now = Date.now()
        json(200, {
          browserSessionId: `bp_${String(seq).padStart(24, '0')}`,
          finalUrl: 'http://example.com/',
          title: 'Example',
          textSummary: 'ok',
          interactiveElements: [],
          expiresAt: now + 30_000,
          sessionExpiresAt: now + 60_000,
        })
        return
      }
      const delMatch = /^\/v1\/sessions\/([^/]+)$/u.exec(url.pathname)
      if (req.method === 'DELETE' && delMatch !== null) {
        const id = decodeURIComponent(delMatch[1])
        closedPoolIds.push(id)
        json(200, { closed: true, browserSessionId: id })
        return
      }
      json(404, { error: 'not_found' })
    })
    await new Promise((ok) => fakePoolHttp.listen(0, '127.0.0.1', ok))
    const fakePoolUrl = `http://127.0.0.1:${String(fakePoolHttp.address().port)}`
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-bgw-hardening-'))
    let db
    let app
    let gw
    try {
      db = await openDb(`sqlite:${join(work, 'bgw.sqlite')}`)
      const config = loadConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:8080',
        DSMATRIX_SERVER_SECRET: SERVER_SECRET,
        DATABASE_URL: `sqlite:${join(work, 'bgw.sqlite')}`,
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_BROWSER_POOL_URL: fakePoolUrl,
        DSMATRIX_BROWSER_POOL_TOKEN: 'bpool-test-token-0123456789abcdef012345',
        DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS: '30000',
        DSMATRIX_BROWSER_POOL_SESSION_TTL_MS: '60000',
      })
      app = await createApp({ db, config })
      gw = createBrowserGateway({
        db,
        config,
        store: app.store,
        securityStore: app.securityStore,
        composer: app.composer,
      })
      const mkCaller = (userId, deviceId, runId) => ({
        kind: runId !== null ? 'runner' : 'device',
        person: { id: userId, tenant_id: app.store.tenantId, name: userId, email: `${userId}@example.com`, role: 'member', status: 'active', account_kind: 'human', department_id: null, owner_user_id: null, has_password: false, attributes: {} },
        deviceId,
        runnerId: runId !== null ? 'runr_1' : null,
        runId,
        ownerKey: runId !== null ? `run:${runId}` : `user:${userId}`,
        actorType: 'user',
        actorId: userId,
        browserPoolEnabled: true,
        networkDenied: false,
      })
      const s1 = await gw.navigate(mkCaller('u_a', 'dev_1', null), { url: 'http://example.com/' })
      const s2 = await gw.navigate(mkCaller('u_a', null, 'run_1'), { url: 'http://example.com/' })
      const s3 = await gw.navigate(mkCaller('u_b', 'dev_2', null), { url: 'http://example.com/' })

      assert.equal(await gw.closeByRun('run_1'), 1)
      assert.ok(closedPoolIds.includes(s2.browserSessionId))
      assert.equal(await gw.closeByDevice('dev_1'), 1)
      assert.ok(closedPoolIds.includes(s1.browserSessionId))
      assert.equal(await gw.closeByUser('u_b'), 1)
      assert.ok(closedPoolIds.includes(s3.browserSessionId))
      await gw.shutdown()

      // 3. Real browser-pool server client-abort cleanup (F-08): aborting an in-flight fresh navigate destroys the newly created session.
      const chromePath = resolveChromiumExecutablePath()
      if (chromePath !== undefined) {
        let slowTargetHits = 0
        let resolveSlowTargetEntered = () => undefined
        let rejectSlowTargetEntered = () => undefined
        const slowTargetEnteredPromise = new Promise((resolveEntered, rejectEntered) => {
          const guard = setTimeout(() => {
            rejectEntered(new Error('timed out waiting for browser navigate to reach slowTarget'))
          }, 20_000)
          resolveSlowTargetEntered = () => {
            clearTimeout(guard)
            resolveEntered()
          }
          rejectSlowTargetEntered = (err) => {
            clearTimeout(guard)
            rejectEntered(err)
          }
        })
        const slowTarget = createServer((_req, _res) => {
          slowTargetHits += 1
          resolveSlowTargetEntered()
          // Intentionally hang response to simulate slow site during client disconnect.
        })
        await new Promise((ok) => slowTarget.listen(0, '127.0.0.1', ok))
        const slowPort = slowTarget.address().port
        const abortPoolToken = 'bpool-abort-test-token-0123456789abcdef'
        const abortManager = await createBrowserPoolManager({
          maxSessions: 4,
          executablePath: chromePath,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          connectTcp: () => net.connect(slowPort, '127.0.0.1'),
        })
        const abortServer = createBrowserPoolServer({ host: '127.0.0.1', port: 0, token: abortPoolToken }, abortManager)
        const abortBase = await abortServer.listen()
        try {
          const ac = new AbortController()
          const navPromise = fetch(`${abortBase}/v1/sessions/navigate`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${abortPoolToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ url: 'http://slow-abort.example/', timeoutMs: 30_000 }),
            signal: ac.signal,
          })
          navPromise.then(
            (res) => {
              if (!ac.signal.aborted) {
                rejectSlowTargetEntered(new Error(`navigate unexpectedly resolved with HTTP ${String(res.status)} before reaching slowTarget`))
              }
            },
            (err) => {
              if (!ac.signal.aborted) {
                rejectSlowTargetEntered(err)
              }
            },
          )
          await slowTargetEnteredPromise
          assert.equal(abortManager.activeSessionCount(), 1, 'browser session must be active once navigate reaches slowTarget')
          ac.abort()
          await assert.rejects(() => navPromise)
          assert.ok(slowTargetHits >= 1, 'navigate request must have reached slowTarget before abort')
          const waitDeadline = Date.now() + 3_000
          while (abortManager.activeSessionCount() > 0 && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 50))
          }
          assert.equal(abortManager.activeSessionCount(), 0, 'aborting fresh navigate must destroy newly created browser session')
        } finally {
          resolveSlowTargetEntered()
          await abortServer.close()
          await abortManager.close()
          slowTarget.closeAllConnections?.()
          await new Promise((ok) => slowTarget.close(ok))
        }
      }

      console.log('✓ egress proxy early-dial tracking, client-abort session cleanup, and browser gateway cascade close verified')
    } finally {
      await gw?.shutdown()
      if (app !== undefined) await app.close()
      else if (db !== undefined) await db.close()
      fakePoolHttp.closeAllConnections?.()
      await new Promise((ok) => fakePoolHttp.close(ok))
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

}
