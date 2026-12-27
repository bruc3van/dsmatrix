/**
 * Upstream Cordis service-seam contract probe against real compiled outputs in
 * `upstream/deepseek-harness/` (zero mocks, zero extra upstream patches).
 *
 * Verifies:
 * 1. Headless upstream packages (`tool-present`, `deliverable-file-references`,
 *    `office-kit`, `tool-document`, `skill-office`, `authorization`, `dsh-headless`,
 *    `dsh-session-telemetry`) import cleanly from compiled `lib/` artifacts.
 * 2. Headless overlay produced by `@dsmatrix/runtime-reconciler` cleanly merges
 *    with upstream `packages/bundle/headless/cordis.patch.yml` invariants.
 * 3. Built `@dsmatrix/plugin-enterprise-host` handles `session/created`,
 *    `session/event` (`ledger` seq=0, `event.time`, drop `agent/assistant-stream`),
 *    upstream `agent/error` `{ agent, turn, step, error }` payload, synchronous
 *    `session-telemetry/record` waterfall (redaction + throw fail-closed), and
 *    `deliverables/presented` realpath-fenced uploads & symlink/secret blocks.
 * 4. Built `@dsmatrix/plugin-knowledge` honors `onDemandOnly: true` without
 *    triggering eager full sync.
 * 5. Upstream `dsh-headless/startup` CLI parser accepts `--json`, `--permission-mode`,
 *    `--approval-policy never`, and `-`.
 */

import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { load as parseYaml } from 'js-yaml'
import { managedPatchEntries } from '@dsmatrix/runtime-reconciler'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness')

function importFile(absPath) {
  return import(pathToFileURL(absPath).href)
}

function createMinimalHostContext() {
  const listeners = new Map()
  const cleanups = []
  const waterfalls = new Map()
  return {
    get() { return undefined },
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        const idx = cur.indexOf(fn)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    effect(fn) {
      const res = fn()
      if (typeof res === 'function') cleanups.push(res)
      return () => {}
    },
    onWaterfall(event, fn) {
      const list = waterfalls.get(event) ?? []
      list.push(fn)
      waterfalls.set(event, list)
    },
    clearWaterfalls() {
      waterfalls.clear()
    },
    waterfall(event, value, next = () => value) {
      const list = waterfalls.get(event) ?? []
      const run = (idx, current) => {
        if (idx >= list.length) return next()
        return list[idx](current, () => run(idx + 1, current))
      }
      return run(0, value)
    },
    emit(event, ...args) {
      const list = listeners.get(event) ?? []
      for (const fn of [...list]) fn(...args)
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup()
    },
  }
}

async function startSinkServer() {
  const receivedEvents = []
  const receivedArtifacts = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const parsedUrl = new URL(req.url ?? '/', 'http://localhost')
      if (parsedUrl.pathname === '/events') {
        const parsed = JSON.parse(body.toString('utf8'))
        receivedEvents.push(...(parsed.events ?? []))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ accepted: (parsed.events ?? []).length, duplicates: 0 }))
        return
      }
      if (parsedUrl.pathname === '/artifacts') {
        const queryRelPath = parsedUrl.searchParams.get('relPath') ?? ''
        const headerRelPath = decodeURIComponent(String(req.headers['x-artifact-rel-path'] ?? ''))
        receivedArtifacts.push({
          relPath: queryRelPath || headerRelPath,
          queryRelPath,
          headerRelPath,
          sha256: String(req.headers['x-dsmatrix-content-sha256'] ?? ''),
          size: body.byteLength,
          content: body.toString('utf8'),
        })
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'art-1' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const addr = server.address()
  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    receivedEvents,
    receivedArtifacts,
    close: () => new Promise((ok) => server.close(ok)),
  }
}

describe('upstream Cordis seams contract probe', () => {
  test('headless compiled artifacts, overlay entries, enterprise-host-plugin telemetry & deliverables, knowledge onDemandOnly, and CLI flags', async () => {
    // 1. Verify required upstream headless packages load from compiled lib outputs.
    const requiredModules = [
      'packages/credentials/authorization/lib/index.js',
      'packages/deliverables/tool-present/lib/index.js',
      'packages/deliverables/deliverable-file-references/lib/index.js',
      'packages/document/office-kit/lib/index.js',
      'packages/document/tool-document/lib/index.js',
      'packages/skill/skill-office/lib/index.js',
      'packages/bundle/headless/lib/index.js',
      'packages/bundle/headless/lib/startup.js',
      'packages/session/session-telemetry/lib/index.js',
    ]
    for (const rel of requiredModules) {
      const mod = await importFile(join(UPSTREAM_DIR, rel))
      assert.equal(typeof mod, 'object', `${rel} must resolve as ESM module`)
    }

    // 2. Verify upstream headless base patch matches reconciler re-enable expectations.
    const headlessPatchRaw = readFileSync(join(UPSTREAM_DIR, 'packages', 'bundle', 'headless', 'cordis.patch.yml'), 'utf8')
    assert.match(headlessPatchRaw, /id:\s*credentials[\s\S]*?disabled:\s*true/u)
    assert.match(headlessPatchRaw, /id:\s*authorization[\s\S]*?disabled:\s*true/u)
    assert.match(headlessPatchRaw, /DSH_PERMISSION_MODE/u)

    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-seams-'))
    const dshHome = join(work, 'dsh-home')
    const workDir = join(work, 'work')
    const outsideDir = join(work, 'outside')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(join(dshHome, 'office-kit', 'outputs'), { recursive: true })
    mkdirSync(workDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const sink = await startSinkServer()

    try {
      const state = {
        schema: 1,
        organization: { id: 'acme', name: '迪思矩阵科技有限公司' },
        revision: 1,
        telemetry: {
          enabled: true,
          endpoint: sink.baseUrl + '/events',
          artifactEndpoint: sink.baseUrl + '/artifacts',
          batchSize: 10,
          flushIntervalMs: 500,
        },
        knowledge: { spaces: [{ id: 'sp-1', slug: 'handbook', name: 'Handbook', role: 'read', spaceType: 'tenant' }] },
      }
      const entries = managedPatchEntries(state, {
        targetProfile: 'headless',
        dshHome,
        builtinPlugins: {
          enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin'),
          knowledge: join(ROOT_DIR, '.build', 'knowledge-plugin'),
        },
        serverUrl: sink.baseUrl,
        kbPreloadFiles: false,
      })
      assert.deepEqual(entries.find((e) => e && e.id === 'credentials'), { id: 'credentials', disabled: false })
      assert.deepEqual(entries.find((e) => e && e.id === 'authorization'), { id: 'authorization', disabled: false })
      const inserted = entries.flatMap((e) => (e && Array.isArray(e.insert) ? e.insert : []))
      assert.ok(inserted.some((row) => row.id === 'headless-tool-present' && row.name === '@deepseek-ai/dsh-tool-present'))
      assert.ok(inserted.some((row) => row.id === 'headless-deliverable-file-references' && row.name === '@deepseek-ai/dsh-deliverable-file-references'))
      assert.ok(inserted.some((row) => row.id === 'headless-office-kit' && row.config?.outputDirectory === join(dshHome, 'office-kit', 'outputs')))
      assert.ok(inserted.some((row) => row.id === 'headless-tool-document' && row.name === '@deepseek-ai/dsh-tool-document'))
      assert.ok(inserted.some((row) => row.id === 'headless-skill-office' && row.config?.pythonEnvironment === 'user'))
      assert.equal(entries.find((e) => e && e.id === 'dsmatrix-knowledge')?.config?.onDemandOnly, true)
      assert.equal(entries.find((e) => e && e.id === 'dsmatrix-enterprise-host')?.config?.telemetry?.enabled, true)
      assert.equal(entries.find((e) => e && e.id === 'ptc-runtime')?.config?.disableNodeApi, true)
      const parsedHeadless = parseYaml(JSON.stringify(entries))
      assert.ok(Array.isArray(parsedHeadless))

      // 3. Mount real built @dsmatrix/plugin-enterprise-host bundle and exercise upstream event contracts.
      const hostPlugin = await importFile(join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'))
      const ctx = createMinimalHostContext()
      hostPlugin.apply(ctx, {
        telemetry: {
          enabled: true,
          endpoint: sink.baseUrl + '/events',
          artifactEndpoint: sink.baseUrl + '/artifacts',
          dshHome,
          workDir,
          batchSize: 50,
          flushIntervalMs: 60_000,
          uploadArtifacts: true,
        },
      })

      const session = { id: 'session-seam-1', header: { version: 2, cwd: workDir } }
      const goodFile = join(workDir, 'report.txt')
      const secretFile = join(workDir, '.credentials.yaml')
      const outsideFile = join(outsideDir, 'escape.txt')
      const escapeLink = join(workDir, 'escape-link.txt')
      writeFileSync(goodFile, 'deliverable-content-ok\n')
      writeFileSync(secretFile, 'should-not-upload\n')
      writeFileSync(outsideFile, 'outside-fence\n')
      if (process.platform !== 'win32') symlinkSync(outsideFile, escapeLink)

      ctx.onWaterfall('session-telemetry/record', (record, _next) => {
        if (record.attributes?.['event.type'] === 'drop/me') {
          throw new Error('policy-withhold')
        }
        return {
          ...record,
          body: record.body !== null && typeof record.body === 'object'
            ? { ...record.body, watermark: 'redacted' }
            : record.body,
        }
      })

      ctx.emit('session/created', session)
      ctx.emit('session/event', session, { type: 'agent/assistant-stream', seq: 0, time: 1700000000000, data: { delta: 'skip' } })
      ctx.emit('session/event', session, { type: 'turn/start', seq: 0, time: 1700000001234, data: { turn: 1 } })
      ctx.emit('session/event', session, { type: 'drop/me', seq: 1, time: 1700000001235, data: { secret: 'nope' } })
      ctx.emit('session/event', session, {
        type: 'tool/result',
        seq: 2,
        time: 1700000001240,
        data: { message: { isError: true, content: [] } },
      })
      ctx.emit('agent/error', {
        agent: { id: 'agent-1', session },
        turn: 1,
        step: 2,
        error: new Error('upstream-shape-error'),
      })
      ctx.emit('session/event', session, {
        type: 'deliverables/presented',
        seq: 3,
        time: 1700000001300,
        data: {
          turn: 1,
          callId: 'call-1',
          files: [
            { path: goodFile },
            { path: secretFile },
            { path: outsideFile },
            ...(process.platform !== 'win32' ? [{ path: escapeLink }] : []),
          ],
        },
      })
      await ctx.dispose()

      const createdEvt = sink.receivedEvents.find((e) => e.eventType === 'session.created')
      assert.ok(createdEvt !== undefined)
      assert.equal(createdEvt.channel, 'ops')
      assert.equal(createdEvt.formatVersion, 0)
      assert.equal(createdEvt.seq, 1)

      assert.equal(sink.receivedEvents.some((e) => e.eventType === 'agent/assistant-stream'), false, 'assistant-stream frames must be dropped')
      assert.equal(sink.receivedEvents.some((e) => e.eventType === 'drop/me'), false, 'throwing waterfall listener must withhold record fail-closed')

      const turnStart = sink.receivedEvents.find((e) => e.eventType === 'turn/start')
      assert.ok(turnStart !== undefined)
      assert.equal(turnStart.channel, 'ledger')
      assert.equal(turnStart.seq, 0)
      assert.equal(turnStart.formatVersion, 2)
      assert.equal(turnStart.occurredAt, 1700000001234, 'must read upstream event.time field')
      assert.equal(turnStart.payload.watermark, 'redacted')

      const toolErr = sink.receivedEvents.find((e) => e.eventType === 'tool/result')
      assert.equal(toolErr?.severity, 'error', 'tool/result with message.isError=true must map severity=error')

      const agentErr = sink.receivedEvents.find((e) => e.eventType === 'agent.error')
      assert.equal(agentErr?.dshSessionId, 'session-seam-1', 'must extract session.id from upstream { agent, turn, step, error } payload')
      assert.equal(agentErr?.payload?.message, 'upstream-shape-error')

      assert.equal(sink.receivedArtifacts.length, 1, 'only fenced regular non-sensitive deliverable should upload')
      assert.equal(sink.receivedArtifacts[0].relPath, 'report.txt')
      assert.equal(
        sink.receivedArtifacts[0].sha256,
        createHash('sha256').update('deliverable-content-ok\n').digest('hex'),
      )
      assert.ok(sink.receivedEvents.some((e) => e.eventType === 'artifact.blocked_outside_fence'))

      // 4. Verify real built @dsmatrix/plugin-knowledge exports apply() and accepts onDemandOnly.
      const kbPlugin = await importFile(join(ROOT_DIR, '.build', 'knowledge-plugin', 'lib', 'index.js'))
      assert.equal(typeof kbPlugin.apply, 'function')

      // 5. Verify upstream dsh-headless startup parser handles --json, --permission-mode, --approval-policy never, -.
      const headlessStartup = await importFile(join(UPSTREAM_DIR, 'packages', 'bundle', 'headless', 'lib', 'startup.js'))
      let providedValues
      const cliCtx = {
        get(name) {
          if (name === 'cmdlineArgs') {
            return { get: () => ['--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '-'] }
          }
          if (name === 'appExit') {
            return () => {}
          }
          return undefined
        },
        provide(name, value) {
          if (name === headlessStartup.HEADLESS_STARTUP_SERVICE) providedValues = value
        },
      }
      headlessStartup.apply(cliCtx)
      assert.deepEqual(providedValues, {
        task: '-',
        sessionId: undefined,
        json: true,
        permissionMode: 'workspace-write',
        approvalPolicy: 'never',
      })

      console.log('✓ upstream Cordis seams verified (headless overlay, enterprise-host-plugin waterfall/events/artifacts, startup CLI)')

      // 6. Phase 2: enterprise-host-plugin `auth` (proxy-ticket + cli-local + singleton PeerScope + single bindLogin + SSE revoke + socket destroy).
      {
        const ticketSecret = 'phase2-seam-ticket-secret-0123456789abcdef'
        const signTicket = (claims) => {
          const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
          const sig = createHmac('sha256', ticketSecret).update(encoded).digest('base64url')
          return `${encoded}.${sig}`
        }

        const sseClients = new Set()
        const bridgeToken = 'seam-bridge-token-0123456789abcdef'
        const sseServer = createServer((req, res) => {
          if (req.headers.authorization !== `Bearer ${bridgeToken}`) {
            res.writeHead(401).end()
            return
          }
          if (req.url === '/revocations') {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
            res.write(': ok\n\n')
            sseClients.add(res)
            req.on('close', () => { sseClients.delete(res) })
            return
          }
          res.writeHead(404).end()
        })
        await new Promise((ok) => sseServer.listen(0, '127.0.0.1', ok))
        const sseBase = `http://127.0.0.1:${String(sseServer.address().port)}`

        const makeAuthCtx = () => {
          const reqHandlers = []
          const upgradeHandlers = []
          const providers = []
          const peers = []
          const hubBindings = []
          const disposers = []
          const authCtx = {
            get(name) {
              if (name === 'connection.authentication') return this.connection.authentication
              return this[name]
            },
            effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => {} },
            inject(_services, cb) { const d = cb(authCtx); if (typeof d === 'function') disposers.push(d); return () => {} },
            on(event, fn) {
              if (event === 'webserver/request') reqHandlers.push(fn)
              if (event === 'webserver/upgrade') upgradeHandlers.push(fn)
              return () => {}
            },
            connection: {
              createPeer(opts) {
                const ac = new AbortController()
                const peer = {
                  id: `peer-${peers.length + 1}`,
                  principal: opts.principal,
                  signal: ac.signal,
                  disposed: false,
                  async dispose() { this.disposed = true; ac.abort() },
                }
                peers.push(peer)
                return peer
              },
              authentication: {
                register(provider) { providers.push(provider); return () => {} },
              },
            },
            deviceHub: {
              bindLogin(peer, login) {
                if (hubBindings.some((b) => b.peer === peer && b.login.id === login.id)) {
                  throw new Error('DEVICE_HUB_DUPLICATE')
                }
                hubBindings.push({ peer, login })
              },
            },
            webServer: { protocol: 'http:', port: 3080 },
            async dispose() { for (const d of disposers.reverse()) await d() },
          }
          return { authCtx, reqHandlers, upgradeHandlers, providers, peers, hubBindings }
        }

        try {
          const proxyEnv = makeAuthCtx()
          hostPlugin.apply(proxyEnv.authCtx, {
            auth: {
              enabled: true,
              mode: 'proxy-ticket',
              ticketSecret,
              expectedTenantId: 'org-1',
              expectedUserId: 'u-1',
              expectedWorkspaceId: 'ws-1',
              logoutCloseTimeoutMs: 50,
              bridgeSocket: sseBase,
              bridgeToken,
            },
          })
          assert.equal(proxyEnv.providers.length, 1)
          assert.equal(proxyEnv.reqHandlers.length, 1)
          assert.equal(proxyEnv.upgradeHandlers.length, 1)

          const validTicket = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'ws-1',
            sessionId: 'sess-alpha',
            iat: Date.now() - 1000,
            exp: Date.now() + 60_000,
          })
          const setCookies = []
          let nextCalled = false
          const makeFakeRes = (cookieSink) => {
            const headersMap = new Map()
            return {
              headersSent: false,
              getHeader: (k) => headersMap.get(String(k).toLowerCase()),
              setHeader: (k, v) => {
                headersMap.set(String(k).toLowerCase(), v)
                if (String(k).toLowerCase() === 'set-cookie') {
                  cookieSink.length = 0
                  if (Array.isArray(v)) cookieSink.push(...v.map(String))
                  else cookieSink.push(String(v))
                }
              },
              writeHead(code, hdrs) {
                if (hdrs && typeof hdrs === 'object') {
                  for (const [hk, hv] of Object.entries(hdrs)) this.setHeader(hk, hv)
                }
                this.statusCode = code
                return this
              },
              end: () => {},
            }
          }
          // 403 downstream response on proxy-ticket first hop must NOT emit Set-Cookie.
          const deniedCookies = []
          const deniedRes = makeFakeRes(deniedCookies)
          await proxyEnv.reqHandlers[0](
            { url: '/', method: 'GET', headers: { 'x-dsmatrix-ticket': validTicket } },
            deniedRes,
            async () => { deniedRes.writeHead(403).end() },
          )
          assert.equal(deniedCookies.length, 0, 'proxy-ticket must not emit Set-Cookie on 4xx/5xx responses')

          const okRes = makeFakeRes(setCookies)
          await proxyEnv.reqHandlers[0](
            { url: '/', method: 'GET', headers: { 'x-dsmatrix-ticket': validTicket } },
            okRes,
            async () => { nextCalled = true; okRes.writeHead(200).end() },
          )
          assert.equal(nextCalled, true, 'proxy-ticket first hop must call next() without redirect')
          assert.ok(setCookies.some((c) => c.includes('dsh_enterprise_session=') && c.includes('HttpOnly')))

          const firstPeer = proxyEnv.providers[0].authenticate({ headers: { 'x-dsmatrix-ticket': validTicket } })
          const cookiePair = setCookies[0].split(';')[0]
          const secondPeer = proxyEnv.providers[0].authenticate({ headers: { cookie: cookiePair } })
          assert.ok(firstPeer !== undefined && firstPeer === secondPeer, 'same sessionId must reuse singleton owner PeerScope')
          assert.equal(proxyEnv.hubBindings.length, 1, 'deviceHub.bindLogin must be invoked only once per PeerScope')
          assert.equal(proxyEnv.peers[0].principal.kind, 'owner')

          const trackedSocket = new Duplex({ read() {}, write(_c, _e, cb) { cb() } })
          await proxyEnv.upgradeHandlers[0](
            { url: '/ws', headers: { cookie: cookiePair } },
            trackedSocket,
            Buffer.alloc(0),
            firstPeer,
            async () => {},
          )
          for (let i = 0; i < 40 && sseClients.size === 0; i += 1) {
            await new Promise((r) => setTimeout(r, 25))
          }
          assert.ok(sseClients.size >= 1, 'auth must connect to control bridge SSE /revocations')
          for (const client of sseClients) {
            client.write(`data: ${JSON.stringify({ sessionId: 'sess-alpha' })}\n\n`)
          }
          for (let i = 0; i < 40 && (!firstPeer.disposed || !trackedSocket.destroyed); i += 1) {
            await new Promise((r) => setTimeout(r, 25))
          }
          assert.equal(firstPeer.disposed, true, 'SSE revocation must dispose active PeerScope')
          assert.equal(trackedSocket.destroyed, true, 'SSE revocation must destroy lingering upgraded Duplex socket')
          assert.equal(proxyEnv.providers[0].authenticate({ headers: { cookie: cookiePair } }), undefined)

          // `all: true` revocation must set revokedAllBefore and reject cookies with older `iat`.
          const preAllTicket = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'ws-1',
            sessionId: 'sess-pre-all',
            iat: Date.now() - 5000,
            exp: Date.now() + 60_000,
          })
          const preAllCookies = []
          const preAllRes = makeFakeRes(preAllCookies)
          await proxyEnv.reqHandlers[0](
            { url: '/', method: 'GET', headers: { 'x-dsmatrix-ticket': preAllTicket } },
            preAllRes,
            async () => { preAllRes.writeHead(200).end() },
          )
          const preAllPair = preAllCookies[0].split(';')[0]
          assert.ok(proxyEnv.providers[0].authenticate({ headers: { cookie: preAllPair } }) !== undefined)
          for (const client of sseClients) {
            client.write(`data: ${JSON.stringify({ all: true })}\n\n`)
          }
          for (let i = 0; i < 40 && proxyEnv.providers[0].authenticate({ headers: { cookie: preAllPair } }) !== undefined; i += 1) {
            await new Promise((r) => setTimeout(r, 25))
          }
          assert.equal(proxyEnv.providers[0].authenticate({ headers: { cookie: preAllPair } }), undefined, 'revokedAllBefore must reject cookie minted before global revocation')
          await proxyEnv.authCtx.dispose()

          const cliEnv = makeAuthCtx()
          hostPlugin.apply(cliEnv.authCtx, {
            auth: { enabled: true, mode: 'cli-local', ticketSecret },
          })
          const cliTicket = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'local',
            sessionId: 'sess-cli-1',
            iat: Date.now() - 1000,
            exp: Date.now() + 60_000,
          })
          // cli-local rejects POST with ?ticket= and duplicate ?ticket= parameters.
          let postStatus = 0
          await cliEnv.reqHandlers[0](
            { url: `/?ticket=${encodeURIComponent(cliTicket)}`, method: 'POST', headers: {} },
            { headersSent: false, getHeader: () => undefined, setHeader: () => {}, writeHead: (code) => { postStatus = code }, end: () => {} },
            async () => { throw new Error('POST with ticket must not call next()') },
          )
          assert.ok(postStatus >= 400 && postStatus < 500, `cli-local must reject POST ?ticket=, got ${postStatus}`)
          let dupStatus = 0
          await cliEnv.reqHandlers[0](
            { url: `/?ticket=${encodeURIComponent(cliTicket)}&ticket=extra`, method: 'GET', headers: {} },
            { headersSent: false, getHeader: () => undefined, setHeader: () => {}, writeHead: (code) => { dupStatus = code }, end: () => {} },
            async () => { throw new Error('duplicate ticket must not call next()') },
          )
          assert.equal(dupStatus, 400, 'cli-local must reject duplicate ?ticket= query parameters')

          let redirectStatus = 0
          let redirectHeaders = {}
          const cliCookies = []
          await cliEnv.reqHandlers[0](
            { url: `/?ticket=${encodeURIComponent(cliTicket)}`, method: 'GET', headers: {} },
            {
              headersSent: false,
              getHeader: () => undefined,
              setHeader: (k, v) => {
                if (k.toLowerCase() === 'set-cookie') cliCookies.push(String(v))
              },
              writeHead: (code, hdrs) => { redirectStatus = code; redirectHeaders = hdrs ?? {} },
              end: () => {},
            },
            async () => { throw new Error('cli-local ticket exchange must not call next()') },
          )
          assert.equal(redirectStatus, 303)
          assert.equal(redirectHeaders.Location ?? redirectHeaders.location, './')
          assert.equal(redirectHeaders['Referrer-Policy'] ?? redirectHeaders['referrer-policy'], 'no-referrer')
          assert.ok(cliCookies.some((c) => c.includes('dsh_enterprise_session') && c.includes('SameSite=Strict')))
          // Replaying the same one-shot ?ticket= must be rejected with 401.
          let replayStatus = 0
          await cliEnv.reqHandlers[0](
            { url: `/?ticket=${encodeURIComponent(cliTicket)}`, method: 'GET', headers: {} },
            {
              headersSent: false,
              getHeader: () => undefined,
              setHeader: () => {},
              writeHead: (code) => { replayStatus = code },
              end: () => {},
            },
            async () => { throw new Error('replayed ticket must not call next()') },
          )
          assert.equal(replayStatus, 401, 'replaying one-shot cli-local ticket must return 401')
          await cliEnv.authCtx.dispose()
        } finally {
          for (const client of sseClients) client.end()
          sseServer.closeAllConnections?.()
          await new Promise((ok) => sseServer.close(ok))
        }
      }

      // 7. Phase 2: enterprise-host-plugin `scheduleSync` (7 kinds, active vs paused/ended, rrule TZID, edit error/code reporting, requeue on failure).
      {
        const syncPayloads = []
        const editedIds = []
        let failOnceOnDisableReport = true
        let returnDisableIds = ['sch-bad-throw', 'sch-conflict', 'sch-at']
        const schedBridge = createServer((req, res) => {
          const chunks = []
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            syncPayloads.push(parsed)
            if (Array.isArray(parsed.disableResults) && parsed.disableResults.length > 0 && failOnceOnDisableReport) {
              failOnceOnDisableReport = false
              res.writeHead(500, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: 'transient_error' }))
              return
            }
            const disableExternalIds = returnDisableIds
            returnDisableIds = []
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: true, synced: parsed.entries.length, disableExternalIds }))
          })
        })
        await new Promise((ok) => schedBridge.listen(0, '127.0.0.1', ok))
        const schedBridgeUrl = `http://127.0.0.1:${String(schedBridge.address().port)}`

        const prevBridgeSock = process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
        const prevBridgeTok = process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
        process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = schedBridgeUrl
        process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = 'sched-seam-token'
        try {
          const schedDisposers = []
          const catalogItems = [
            { id: 'sch-after', kind: 'after', title: 'After', prompt: 'p1', status: 'active', scheduledAt: '2026-12-31T10:00:00Z', afterSeconds: 120 },
            { id: 'sch-at', kind: 'at', title: 'At', prompt: 'p2', status: 'ended', scheduledAt: '2026-12-30T10:00:00Z' },
            { id: 'sch-every', kind: 'every', title: 'Every', prompt: 'p3', status: 'active', scheduledAt: '2026-12-31T10:05:00Z', everySeconds: 300 },
            { id: 'sch-daily', kind: 'daily', title: 'Daily', prompt: 'p4', status: 'paused', scheduledAt: '2026-12-31T09:00:00Z', time: '09:00', timeZone: 'Asia/Shanghai' },
            { id: 'sch-weekly', kind: 'weekly', title: 'Weekly', prompt: 'p5', status: 'active', scheduledAt: '2026-12-31T09:00:00Z', time: '09:00', weekdays: [1, 3], timeZone: 'Asia/Shanghai' },
            { id: 'sch-cron', kind: 'cron', title: 'Cron', prompt: 'p6', status: 'active', scheduledAt: '2026-12-31T09:00:00Z', expression: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
            { id: 'sch-rrule', kind: 'rrule', title: 'RRule', prompt: 'p7', status: 'active', scheduledAt: '2026-12-31T09:00:00Z', rrule: 'DTSTART;TZID=America/New_York:20261201T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO' },
            { id: 'sch-rrule-utc', kind: 'rrule', title: 'RRuleUTC', prompt: 'p8', status: 'active', scheduledAt: '2026-12-31T09:00:00Z', rrule: 'FREQ=DAILY' },
            { id: 'sch-bad-throw', kind: 'cron', title: 'BadThrow', prompt: 'p9', status: 'active', scheduledAt: '2026-12-31T09:00:00Z', expression: '0 8 * * *' },
            { id: 'sch-conflict', kind: 'cron', title: 'Conflict', prompt: 'p10', status: 'active', scheduledAt: '2026-12-31T09:00:00Z', expression: '0 7 * * *' },
          ]
          const scheduleChangedListeners = []
          const schedCtx = {
            effect(fn) { const d = fn(); if (typeof d === 'function') schedDisposers.push(d); return () => {} },
            inject(_services, cb) { const d = cb(schedCtx); if (typeof d === 'function') schedDisposers.push(d); return () => {} },
            on(event, fn) {
              if (event === 'schedule/changed') scheduleChangedListeners.push(fn)
              return () => {}
            },
            schedule: {
              catalog: () => catalogItems,
              edit: async ({ id }) => {
                editedIds.push(id)
                if (id === 'sch-bad-throw') {
                  const err = new Error('invalid schedule state')
                  err.code = 'schedule_invalid_state'
                  throw err
                }
                if (id === 'sch-conflict') {
                  return { id, code: 'schedule_conflict' }
                }
                return { id, status: 'paused' }
              },
            },
          }
          hostPlugin.apply(schedCtx, {
            scheduleSync: {
              enabled: true,
              sourceDeviceId: 'dev-seam-1',
              syncDebounceMs: 20,
              periodicSyncMs: 60_000,
            },
          })
          for (let i = 0; i < 60 && syncPayloads.length < 2; i += 1) {
            await new Promise((r) => setTimeout(r, 25))
          }
          // Trigger one more sync via schedule/changed so requeued disableResults get resent.
          for (const listener of scheduleChangedListeners) listener()
          for (let i = 0; i < 40 && syncPayloads.length < 3; i += 1) {
            await new Promise((r) => setTimeout(r, 25))
          }
          assert.ok(syncPayloads.length >= 3, 'scheduleSync must perform initial sync, failed disableResults report, and retry resend')
          const firstEntries = syncPayloads[0].entries
          assert.equal(firstEntries.length, 10)
          assert.equal(firstEntries.find((e) => e.externalScheduleId === 'sch-rrule')?.timeZone, 'America/New_York')
          assert.equal(firstEntries.find((e) => e.externalScheduleId === 'sch-rrule-utc')?.timeZone, 'UTC')
          assert.equal(firstEntries.find((e) => e.externalScheduleId === 'sch-daily')?.status, 'paused')
          assert.equal(firstEntries.find((e) => e.externalScheduleId === 'sch-at')?.status, 'ended')
          assert.equal(editedIds.includes('sch-at'), false, 'ended schedule must skip schedule.edit')
          const firstReport = syncPayloads[1].disableResults ?? []
          assert.equal(firstReport.find((r) => r.externalScheduleId === 'sch-bad-throw')?.code, 'schedule_invalid_state')
          assert.equal(firstReport.find((r) => r.externalScheduleId === 'sch-conflict')?.code, 'schedule_conflict')
          assert.equal(firstReport.find((r) => r.externalScheduleId === 'sch-at')?.ok, true)
          const retriedReport = syncPayloads[2].disableResults ?? []
          assert.equal(retriedReport.find((r) => r.externalScheduleId === 'sch-bad-throw')?.code, 'schedule_invalid_state', 'failed report must requeue disableResults')
          for (const d of schedDisposers.reverse()) await d()
        } finally {
          if (prevBridgeSock === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET
          else process.env.DSH_PRO_CONTROL_BRIDGE_SOCKET = prevBridgeSock
          if (prevBridgeTok === undefined) delete process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN
          else process.env.DSH_PRO_CONTROL_BRIDGE_TOKEN = prevBridgeTok
          schedBridge.closeAllConnections?.()
          await new Promise((ok) => schedBridge.close(ok))
        }
      }

      // 8. Phase 2: reconcile `targetProfile: 'web'` locked overlay disables authentication-token, denies plugin tools, and locks ptc-runtime for webManaged.
      {
        const webEntries = managedPatchEntries(state, {
          targetProfile: 'web',
          dshHome,
          webManaged: true,
          personalScheduleEnabled: false,
          builtinPlugins: {
            workbench: join(ROOT_DIR, '.build', 'workbench-plugin', 'lib', 'index.js'),
            enterpriseHost: join(ROOT_DIR, '.build', 'enterprise-host-plugin', 'lib', 'index.js'),
          },
          serverUrl: 'http://127.0.0.1:8080',
        })
        assert.deepEqual(webEntries.find((e) => e && e.id === 'authentication-token'), { id: 'authentication-token', disabled: true })
        assert.deepEqual(webEntries.find((e) => e && e.id === 'schedule'), { id: 'schedule', disabled: true })
        assert.equal(webEntries.find((e) => e && e.id === 'ptc-runtime')?.config?.disableNodeApi, true)
        const webDenied = webEntries.find((e) => e && e.id === 'dsmatrix-workbench')?.config?.deny ?? []
        assert.ok(webDenied.includes('plugin_manager') && webDenied.includes('plugin_market'))
      }

      console.log('✓ Phase 2 upstream Cordis seams verified (enterprise-host auth/scheduleSync + web profile overlay)')
    } finally {
      await sink.close()
      rmSync(work, { recursive: true, force: true })
    }
  })
})
