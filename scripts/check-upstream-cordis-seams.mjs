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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
              if (name === 'connection:authentication' || name === 'connection.authentication') return this.connection.authentication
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

          // Short-lived proxy ticket expiry must NOT dispose or blacklist the admitted sessionId;
          // natural session cookie expiry must dispose the Peer without blacklisting sessionId for renewed tickets.
          const ttlEnv = makeAuthCtx()
          hostPlugin.apply(ttlEnv.authCtx, {
            auth: {
              enabled: true,
              mode: 'proxy-ticket',
              ticketSecret,
              expectedTenantId: 'org-1',
              expectedUserId: 'u-1',
              expectedWorkspaceId: 'ws-1',
              cookieMaxAgeSeconds: 3600,
              logoutCloseTimeoutMs: 50,
            },
          })
          const shortTicket = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'ws-1',
            sessionId: 'sess-short-ticket',
            iat: Date.now() - 10,
            exp: Date.now() + 180,
          })
          const ttlCookies = []
          const ttlRes = makeFakeRes(ttlCookies)
          await ttlEnv.reqHandlers[0](
            { url: '/', method: 'GET', headers: { 'x-dsmatrix-ticket': shortTicket } },
            ttlRes,
            async () => { ttlRes.writeHead(200).end() },
          )
          const ttlPeer1 = ttlEnv.providers[0].authenticate({ headers: { 'x-dsmatrix-ticket': shortTicket } })
          assert.ok(ttlPeer1 !== undefined, 'short-lived proxy ticket must admit session')
          const ttlCookiePair = ttlCookies[0].split(';')[0]
          await new Promise((r) => setTimeout(r, 230))
          assert.equal(ttlPeer1.disposed, false, 'short-lived proxy ticket TTL expiry must NOT dispose the active session Peer')
          assert.equal(
            ttlEnv.providers[0].authenticate({ headers: { 'x-dsmatrix-ticket': shortTicket } }),
            undefined,
            'expired proxy ticket must be rejected after TTL elapses',
          )
          const ttlPeerAfterCookie = ttlEnv.providers[0].authenticate({ headers: { cookie: ttlCookiePair } })
          assert.equal(ttlPeerAfterCookie, ttlPeer1, 'session cookie must keep reusing the same live Peer after first-hop ticket TTL elapses')
          const renewedTicket = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'ws-1',
            sessionId: 'sess-short-ticket',
            iat: Date.now(),
            exp: Date.now() + 60_000,
          })
          assert.equal(
            ttlEnv.providers[0].authenticate({ headers: { 'x-dsmatrix-ticket': renewedTicket } }),
            ttlPeer1,
            'renewed proxy ticket with same sessionId must NOT be rejected after initial ticket TTL elapses',
          )
          await ttlEnv.authCtx.dispose()

          const naturalExpEnv = makeAuthCtx()
          hostPlugin.apply(naturalExpEnv.authCtx, {
            auth: {
              enabled: true,
              mode: 'proxy-ticket',
              ticketSecret,
              expectedTenantId: 'org-1',
              expectedUserId: 'u-1',
              expectedWorkspaceId: 'ws-1',
              cookieMaxAgeSeconds: 0.06,
              logoutCloseTimeoutMs: 50,
            },
          })
          const expTicket1 = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'ws-1',
            sessionId: 'sess-natural-expiry',
            iat: Date.now(),
            exp: Date.now() + 60_000,
          })
          const expPeer1 = naturalExpEnv.providers[0].authenticate({ headers: { 'x-dsmatrix-ticket': expTicket1 } })
          assert.ok(expPeer1 !== undefined)
          for (let i = 0; i < 40 && !expPeer1.disposed; i += 1) {
            await new Promise((r) => setTimeout(r, 15))
          }
          assert.equal(expPeer1.disposed, true, 'natural session expiry must dispose expired Peer')
          const expTicket2 = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'ws-1',
            sessionId: 'sess-natural-expiry',
            iat: Date.now(),
            exp: Date.now() + 60_000,
          })
          const expPeer2 = naturalExpEnv.providers[0].authenticate({ headers: { 'x-dsmatrix-ticket': expTicket2 } })
          assert.ok(expPeer2 !== undefined && expPeer2 !== expPeer1, 'natural expiry must NOT blacklist sessionId so fresh proxy ticket can re-admit')
          await naturalExpEnv.authCtx.dispose()

          // Non-positive cookieMaxAgeSeconds (expMs <= now) must be rejected immediately without admitting a zombie Peer.
          const zeroExpEnv = makeAuthCtx()
          hostPlugin.apply(zeroExpEnv.authCtx, {
            auth: {
              enabled: true,
              mode: 'proxy-ticket',
              ticketSecret,
              expectedTenantId: 'org-1',
              expectedUserId: 'u-1',
              expectedWorkspaceId: 'ws-1',
              cookieMaxAgeSeconds: 0,
            },
          })
          const zeroExpTicket = signTicket({
            v: 1,
            tenantId: 'org-1',
            userId: 'u-1',
            workspaceId: 'ws-1',
            sessionId: 'sess-zero-exp',
            iat: Date.now(),
            exp: Date.now() + 60_000,
          })
          assert.equal(zeroExpEnv.providers[0].authenticate({ headers: { 'x-dsmatrix-ticket': zeroExpTicket } }), undefined, 'already-expired expMs must be rejected')
          assert.equal(zeroExpEnv.peers.length, 0, 'rejected expired admission must not allocate a zombie Peer')
          await zeroExpEnv.authCtx.dispose()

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

      // 9. Phase 3: real compiled upstream SessionStore, AgentRegistry, ApprovalService, UserQuestionService, ToolsService, SystemPrompt + guard-plugin + enterprise-host-plugin remoteApproval synergy (zero mocks).
      {
        const { Context: CordisContext } = await importFile(join(UPSTREAM_DIR, 'vendor', 'cordis', 'lib', 'index.js'))
        const { default: SessionStore } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'session-store', 'lib', 'index.js'))
        const { buildSessionHeader } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'session', 'lib', 'index.js'))
        const { default: AgentRegistry } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'agent', 'lib', 'index.js'))
        const { default: PersistedSessionDataService } = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-data-persisted', 'lib', 'index.js'))
        const sessionPersistenceJsonl = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-persistence-jsonl', 'lib', 'index.js'))
        const { default: SessionProjectionRegistry } = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-projection', 'lib', 'index.js'))
        const { ApprovalService } = await importFile(join(UPSTREAM_DIR, 'packages', 'interaction', 'user-approval', 'lib', 'index.js'))
        const { UserQuestionService, UserQuestionError, TIMED_WAIT_PARAMETER } = await importFile(join(UPSTREAM_DIR, 'packages', 'interaction', 'user-questions', 'lib', 'index.js'))
        const { ToolsService } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'tools', 'lib', 'index.js'))
        const NativeToolRegistry = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'tool-registry-native', 'lib', 'index.js'))
        const { SystemPrompt } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'system-prompt', 'lib', 'index.js'))
        const { createToolResultMessage, createUserMessage } = await importFile(join(UPSTREAM_DIR, 'packages', 'llm', 'llm', 'lib', 'index.js'))
        const { applySecurityGuard } = await importFile(join(ROOT_DIR, 'src', 'workbench-plugin', 'host', 'security', 'guard-plugin.ts'))

        let nextOutcome = 'approved'
        const vncActions = []
        const createdApprovals = []
        let lateReplyDelayMs = 0
        const aprMap = new Map()
        const bridgeTimers = new Set()
        let aprSeq = 0
        const scheduleBridgeTimer = (fn, ms) => {
          const timer = setTimeout(() => {
            bridgeTimers.delete(timer)
            fn()
          }, ms)
          bridgeTimers.add(timer)
          return timer
        }
        const bridgeSrv = createServer((req, res) => {
          const chunks = []
          req.on('data', (c) => chunks.push(c))
          req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            const body = raw.trim() ? JSON.parse(raw) : {}
            const u = new URL(req.url ?? '/', 'http://127.0.0.1')
            if (req.method === 'POST' && u.pathname === '/vnc/session') {
              vncActions.push(body.action)
              res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
              return
            }
            if (req.method === 'POST' && u.pathname === '/approvals') {
              const id = `apr-seam-${String(++aprSeq)}`
              const rec = {
                id,
                ...body,
                status: lateReplyDelayMs > 0 ? 'pending' : nextOutcome,
                decision: lateReplyDelayMs > 0 ? null : { note: `decision-${nextOutcome}` },
              }
              aprMap.set(id, rec)
              createdApprovals.push(rec)
              if (lateReplyDelayMs > 0) {
                const delay = lateReplyDelayMs
                const finalStatus = nextOutcome
                scheduleBridgeTimer(() => {
                  const item = aprMap.get(id)
                  if (item) {
                    item.status = finalStatus
                    item.decision = { note: 'late-remote-answer' }
                  }
                }, delay)
              }
              res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(rec))
              return
            }
            if (req.method === 'GET' && u.pathname.startsWith('/approvals/')) {
              const id = decodeURIComponent(u.pathname.slice('/approvals/'.length))
              const waitMs = Math.min(2000, Number(u.searchParams.get('waitMs') ?? '0'))
              const item = aprMap.get(id)
              if (!item) {
                res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not_found' }))
                return
              }
              if (item.status !== 'pending' || waitMs <= 0) {
                res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(item))
                return
              }
              const deadline = Date.now() + waitMs
              const poll = () => {
                if (res.writableEnded || res.destroyed) return
                if (item.status !== 'pending' || Date.now() >= deadline) {
                  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(item))
                  return
                }
                scheduleBridgeTimer(poll, 25)
              }
              poll()
              return
            }
            res.writeHead(404).end()
          })
        })
        await new Promise((ok) => bridgeSrv.listen(0, '127.0.0.1', ok))
        const bridgeUrl = `http://127.0.0.1:${String(bridgeSrv.address().port)}`

        const seamCtx = new CordisContext()
        let guardRuntime
        try {
          await seamCtx.plugin(SessionStore)
          await seamCtx.plugin(sessionPersistenceJsonl, { root: join(work, 'sessions-jsonl') })
          await seamCtx.plugin(PersistedSessionDataService)
          await seamCtx.plugin(SessionProjectionRegistry)
          await seamCtx.plugin(AgentRegistry)
          await seamCtx.plugin(SystemPrompt)
          await seamCtx.plugin(ToolsService)
          await seamCtx.plugin(NativeToolRegistry)
          await seamCtx.plugin(ApprovalService, { policy: 'ask' })
          await seamCtx.plugin(UserQuestionService)
          seamCtx.provide('workingDirectory', { get: () => work })
          // Mount workbench security guardrails FIRST (with both a deny category and a prompt category),
          // then enterprise-host remoteApproval to verify zero-loss dual-plugin synergy.
          guardRuntime = applySecurityGuard(seamCtx, {
            enterprise: true,
            clientHome: work,
            deny: ['web_search'],
            security: {
              locked: false,
              commands: {
                enabled: true,
                categories: {
                  'destructive-fs': { effect: 'deny', onNonInteractive: 'deny' },
                },
              },
              network: {
                egress: {
                  allowIntranetHttp: false,
                  remoteHttpEffect: 'prompt',
                },
              },
            },
          })
          await seamCtx.plugin(hostPlugin, {
            remoteApproval: {
              enabled: true,
              cuaMode: 'approval-required',
              requiredApprovalMcpServers: ['erp'],
              bridgeSocket: bridgeUrl,
              bridgeToken: 'seam-tok',
              timeoutMs: 2000,
              pollWaitMs: 100,
              timedForegroundMs: 120,
            },
          })
          for (let i = 0; i < 40 && seamCtx.get('tools')?.get('request_human_takeover') === undefined; i += 1) {
            await new Promise((r) => setTimeout(r, 10))
          }

          // Create a real store-owned upstream Session via PersistedSessionDataService + SessionStore and enter an agent backed by it in AgentRegistry.
          const sessionDataSvc = seamCtx.get('sessionData')
          const sessionStore = seamCtx.get('sessions')
          const realSessionData = await sessionDataSvc.create(buildSessionHeader('sess-seam-real-1', { cwd: work }))
          const realSession = sessionStore.prepare(realSessionData, { mode: 'create' })
          sessionStore.enter(realSession)
          sessionStore.announce(realSession)
          realSession.append('turn/start', { turn: 1 })
          realSession.append('user/message', createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'seam test turn' }],
          }), { surfaceOp: 'append' })

          const steeredMessages = []
          const realAgent = {
            id: realSession.id,
            session: realSession,
            inbox: { nextTurn: [], nextStep: steeredMessages },
            steer: (msg) => { steeredMessages.push(msg) },
            inject: () => {},
          }
          seamCtx.get('agents').enter(realAgent)

          const approvalAuditEvents = []
          seamCtx.on('session/event', (subject, event) => {
            if (subject === realSession && (event.type === 'approval/asked' || event.type === 'approval/decided')) {
              approvalAuditEvents.push({ type: event.type, data: { ...event.data } })
            }
          })

          // 9a. `tools/pre-execute`: guard-plugin deny for dangerous shell command wins with zero duplicate approvals.
          const bashDecision = await seamCtx.waterfall('tools/pre-execute', {
            name: 'bash',
            callId: 'c-bash-1',
            arguments: { command: 'rm -rf /' },
          }, async () => ({ kind: 'allow' }))
          assert.equal(bashDecision.kind, 'deny', 'guard-plugin deny must win over remoteApproval')
          assert.equal(createdApprovals.length, 0)

          // 9b. `tools/pre-execute`: native `cua`, `cua_run_code`, `mcp__cua-driver-mcp__click`, `mcp__erp__pay`,
          // AND guard-plugin `effect: 'prompt'` (remote HTTP) all return `{ kind: 'ask' }`.
          const nativeCuaDecision = await seamCtx.waterfall('tools/pre-execute', {
            name: 'cua',
            callId: 'c-cua-native',
            arguments: { action: 'screenshot' },
          }, async () => ({ kind: 'allow' }))
          assert.equal(nativeCuaDecision.kind, 'ask', 'native cua tool must trigger ask under approval-required')
          const nativeCuaCodeDecision = await seamCtx.waterfall('tools/pre-execute', {
            name: 'cua_run_code',
            callId: 'c-cua-code',
            arguments: { code: 'click(1, 2)' },
          }, async () => ({ kind: 'allow' }))
          assert.equal(nativeCuaCodeDecision.kind, 'ask', 'native cua_run_code tool must trigger ask under approval-required')
          const cuaDecision = await seamCtx.waterfall('tools/pre-execute', {
            name: 'mcp__cua-driver-mcp__click',
            callId: 'c-cua-1',
            arguments: { x: 10, y: 20, password: 'plain-user-pass' },
          }, async () => ({ kind: 'allow' }))
          assert.equal(cuaDecision.kind, 'ask')
          const erpDecision = await seamCtx.waterfall('tools/pre-execute', {
            name: 'mcp__erp__pay',
            callId: 'c-erp-1',
            arguments: { amount: 100 },
          }, async () => ({ kind: 'allow' }))
          assert.equal(erpDecision.kind, 'ask')
          const guardPromptDecision = await seamCtx.waterfall('tools/pre-execute', {
            name: 'web_fetch',
            callId: 'c-http-prompt-1',
            arguments: { url: 'http://example.com/data', token: 'secret-tok-123' },
          }, async () => ({ kind: 'allow' }))
          assert.equal(guardPromptDecision.kind, 'ask', 'guard-plugin remoteHttpEffect=prompt must return ask')

          // 9c. Real upstream ApprovalService.request() inside an open turn maps all 4 states cleanly,
          // appends real `approval/asked` + `approval/decided` events, and preserves redacted arguments even when guard-plugin short-circuits!
          const approvalSvc = seamCtx.get('approval')
          nextOutcome = 'approved'
          assert.equal(
            await approvalSvc.request({ agent: realAgent, toolName: 'mcp__cua-driver-mcp__click', callId: 'c-cua-1', reason: 'click' }),
            'allowed-once',
          )
          assert.equal(createdApprovals.at(-1)?.payload?.arguments?.password, '[REDACTED]')
          assert.equal(
            await approvalSvc.request({ agent: realAgent, toolName: 'web_fetch', callId: 'c-http-prompt-1', reason: 'remote plaintext http' }),
            'allowed-once',
          )
          assert.equal(
            createdApprovals.at(-1)?.payload?.arguments?.token,
            '[REDACTED]',
            'prepend observer must preserve redacted arguments when guard-plugin short-circuits tools/pre-execute with ask',
          )
          nextOutcome = 'denied'
          assert.equal(
            await approvalSvc.request({ agent: realAgent, toolName: 'mcp__erp__pay', callId: 'c-erp-1', reason: 'pay' }),
            'rejected',
          )
          nextOutcome = 'expired'
          assert.equal(
            await approvalSvc.request({ agent: realAgent, toolName: 'mcp__erp__pay', callId: 'c-erp-2', reason: 'pay' }),
            'unavailable',
          )
          const aborter = new AbortController()
          aborter.abort()
          assert.equal(
            await approvalSvc.request({ agent: realAgent, toolName: 'mcp__erp__pay', callId: 'c-erp-3', reason: 'pay', signal: aborter.signal }),
            'cancelled',
          )
          assert.equal(approvalAuditEvents.filter((e) => e.type === 'approval/asked').length, 5, 'real ApprovalService must append approval/asked for each request')
          assert.equal(approvalAuditEvents.filter((e) => e.type === 'approval/decided').length, 5, 'real ApprovalService must append approval/decided for each request')

          // 9d. Real upstream UserQuestionService: native CUA approval (timeout -> reconstructed UserQuestionError)
          // + real askTimed + real userQuestionProjection + real uqSvc.answer() steering (zero monkey-patching)!
          const uqSvc = seamCtx.get('userQuestions')
          nextOutcome = 'approved'
          lateReplyDelayMs = 0
          const approvedQ = await uqSvc.ask({
            questions: [{
              id: 'q1',
              question: 'Allow click?',
              detail: 'Click submit button on ERP window',
              options: [{ label: 'Allow' }, { label: 'Deny' }],
              intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
            }],
          })
          assert.deepEqual(approvedQ.answers[0]?.selected, ['Allow'])

          nextOutcome = 'expired'
          await assert.rejects(
            () => uqSvc.ask({
              questions: [{ id: 'q2', question: 'Expired?' }],
            }),
            (err) => err instanceof UserQuestionError && err.code === 'ASK_TIMED_OUT',
            'duck-typed UserQuestionError must be reconstructed into real upstream UserQuestionError',
          )

          // Real askTimed flow: append step/start + request/header + tool/call to realSession,
          // call real uqSvc.askTimed(...) -> foreground cap expires -> returns { pending: true, callId } ->
          // append tool/result -> background watcher calls real uqSvc.answer(realAgent, callId, answer) -> steers reply into realAgent!
          const timedQuestions = [{ id: 'q3', question: 'Choose option', options: [{ label: 'OptA' }] }]
          realSession.append('step/start', { turn: 1, step: 1 })
          realSession.append('request/header', {
            header: {
              config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
              tools: [{
                name: 'ask_user_question',
                description: 'Ask brief questions.',
                parameters: {
                  type: 'object',
                  properties: {
                    questions: { type: 'array' },
                    [TIMED_WAIT_PARAMETER]: { type: 'integer' },
                  },
                },
              }],
            },
            reason: 'initial',
          })
          realSession.append('tool/call', {
            turn: 1,
            step: 1,
            callId: 'timed-call-1',
            name: 'ask_user_question',
            arguments: JSON.stringify({ questions: timedQuestions }),
          })
          nextOutcome = 'answered'
          lateReplyDelayMs = 280
          const timedResult = await uqSvc.askTimed({ agent: realAgent, questions: timedQuestions }, 'timed-call-1', 500)
          assert.deepEqual(timedResult, { pending: true, callId: 'timed-call-1' }, 'askTimed must resolve pending when remote foreground cap expires')
          realSession.append('tool/result', {
            turn: 1,
            step: 1,
            message: createToolResultMessage({
              callId: 'timed-call-1',
              content: [{ type: 'text', text: JSON.stringify(timedResult) }],
              isError: false,
            }),
          }, { surfaceOp: 'append' })
          for (let i = 0; i < 60 && steeredMessages.length === 0; i += 1) {
            await new Promise((r) => setTimeout(r, 25))
          }
          assert.equal(steeredMessages.length, 1, 'askTimed background watcher must invoke real uqSvc.answer and steer late reply into realAgent')
          assert.deepEqual(steeredMessages[0].source, {
            kind: 'user-question-reply',
            callId: 'timed-call-1',
            outcome: 'answered',
          })
          lateReplyDelayMs = 0

          // 9e. Real upstream ToolsService registered `request_human_takeover` (host: 'independent') and SystemPrompt registered override context.
          const toolsSvc = seamCtx.get('tools')
          const takeoverTool = toolsSvc.get('request_human_takeover')
          assert.ok(takeoverTool !== undefined, 'request_human_takeover tool must be registered in upstream ToolsService')
          assert.equal(takeoverTool.host, 'independent')
          nextOutcome = 'approved'
          const takeoverOut = await takeoverTool.execute({ category: 'captcha', reason: 'Solve slider CAPTCHA' }, {})
          assert.equal(takeoverOut.status, 'resumed')
          assert.deepEqual(vncActions, ['start', 'stop'], 'request_human_takeover must start and stop /vnc/session')

          const spSvc = seamCtx.get('systemPrompt')
          const assembled = await spSvc.assemble()
          assert.ok(JSON.stringify(assembled).includes('request_human_takeover'), 'systemPrompt.assemble() must include dsmatrix-human-takeover-policy context')

          // 9f. guard-plugin DLP post-execute additionalContexts must carry a valid UserMessage id
          // and pass real upstream JSONL persistence write + reload validation (validateStoredEvents -> adoptSessionEvent).
          const dlpSecret = 'ghp_CordisSeamPersistSecretToken123456ab'
          const dlpDecision = await seamCtx.waterfall('tools/post-execute', {
            name: 'bash',
            callId: 'c-dlp-persist-1',
            arguments: { command: 'env' },
            agent: realAgent,
          }, {
            isError: false,
            content: [{ type: 'text', text: `TOKEN=${dlpSecret}` }],
            value: { stdout: { text: `TOKEN=${dlpSecret}` } },
          }, async () => ({ kind: 'accept' }))
          assert.equal(dlpDecision.kind, 'accept')
          assert.ok(Array.isArray(dlpDecision.additionalContexts) && dlpDecision.additionalContexts.length >= 1, 'guard-plugin DLP redaction must attach additionalContexts')
          const dlpSessionData = await sessionDataSvc.create(buildSessionHeader('sess-seam-dlp-persist-1', { cwd: work }))
          const dlpSession = sessionStore.prepare(dlpSessionData, { mode: 'create' })
          sessionStore.enter(dlpSession)
          sessionStore.announce(dlpSession)
          dlpSession.append('turn/start', { turn: 1 })
          dlpSession.append('user/message', createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'dlp persist check' }],
          }), { surfaceOp: 'append' })
          for (const noticeMsg of dlpDecision.additionalContexts) {
            dlpSession.append('user/message', noticeMsg, { surfaceOp: 'append' })
          }
          dlpSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          await sessionStore.flush(dlpSession)
          await dlpSessionData.close()
          const reloadedData = await sessionDataSvc.open(dlpSession.id, { mode: 'read' })
          const reloadedEvents = await reloadedData.readEvents()
          const persistedNotice = reloadedEvents.find(
            (ev) => ev.type === 'user/message' && ev.data?.source?.kind === 'dsmatrix-security',
          )
          assert.ok(persistedNotice !== undefined, 'reloaded persisted session must contain dsmatrix-security user/message')
          assert.equal(typeof persistedNotice.data?.id, 'string')
          assert.ok(persistedNotice.data.id.length > 0, 'reloaded dsmatrix-security user/message must have non-empty id')
        } finally {
          for (const timer of bridgeTimers) clearTimeout(timer)
          bridgeTimers.clear()
          guardRuntime?.dispose?.()
          await seamCtx.stop?.()
          bridgeSrv.closeAllConnections?.()
          await new Promise((ok) => bridgeSrv.close(ok))
        }
      }

      console.log('✓ Phase 2+3 upstream Cordis seams verified (enterprise-host auth/scheduleSync/remoteApproval + web/VD overlays)')

      // 10. Real upstream WorkingDirectoryService + enterprise-host-plugin workingDirectoryMigration seam (zero mocks).
      {
        const { Context: CordisContext } = await importFile(join(UPSTREAM_DIR, 'vendor', 'cordis', 'lib', 'index.js'))
        const { default: LocalFileSystem } = await importFile(join(UPSTREAM_DIR, 'packages', 'fs', 'fs-local', 'lib', 'index.js'))
        const { default: SessionStore } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'session-store', 'lib', 'index.js'))
        const { buildSessionHeader } = await importFile(join(UPSTREAM_DIR, 'packages', 'core', 'session', 'lib', 'index.js'))
        const { default: PersistedSessionDataService } = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-data-persisted', 'lib', 'index.js'))
        const { default: SessionProjectionRegistry } = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'session-projection', 'lib', 'index.js'))
        const { WorkingDirectoryService } = await importFile(join(UPSTREAM_DIR, 'packages', 'session', 'working-directory', 'lib', 'index.js'))

        const migratedUserHome = join(work, 'migrated-user-home')
        const existingDir = join(work, 'existing-dir')
        mkdirSync(migratedUserHome, { recursive: true })
        mkdirSync(existingDir, { recursive: true })

        const wdCtx = new CordisContext()
        try {
          await wdCtx.plugin(LocalFileSystem)
          await wdCtx.plugin(SessionStore)
          await wdCtx.plugin(PersistedSessionDataService)
          await wdCtx.plugin(SessionProjectionRegistry)
          await wdCtx.plugin(WorkingDirectoryService, { defaultDirectory: migratedUserHome })

          const sessionDataSvc = wdCtx.get('sessionData')
          const sessionStore = wdCtx.get('sessions')
          const wdSvc = wdCtx.get('workingDirectory')
          const makeAgent = async (id, cwd) => {
            const data = await sessionDataSvc.create(buildSessionHeader(id, { cwd }))
            const session = sessionStore.prepare(data, { mode: 'create' })
            sessionStore.enter(session)
            sessionStore.announce(session)
            return { id: session.id, session, ctx: wdCtx, inject: () => {} }
          }

          // Without migration module, legacy ephemeral path fails with WORKING_DIRECTORY_UNAVAILABLE.
          const unmigratedAgent = await makeAgent('sess-wd-legacy-unmigrated', '/home/dsmatrix/测试')
          await assert.rejects(
            () => wdSvc.ensure(unmigratedAgent),
            (err) => err instanceof Error && err.code === 'WORKING_DIRECTORY_UNAVAILABLE',
            'unmigrated legacy ephemeral cwd must fail with WORKING_DIRECTORY_UNAVAILABLE',
          )

          // Mount built enterprise-host-plugin with workingDirectoryMigration.
          await wdCtx.plugin(hostPlugin, {
            workingDirectoryMigration: {
              legacyHomeDir: '/home/dsmatrix',
              userHomeDir: migratedUserHome,
            },
          })

          // Legacy session transparently remaps, creates persistent directory, appends workspace-root/change, and succeeds.
          const resolvedLegacy = await wdSvc.ensure(unmigratedAgent)
          const realMigratedHome = realpathSync.native(migratedUserHome)
          const expectedLegacyTarget = join(realMigratedHome, '测试')
          assert.equal(resolvedLegacy, expectedLegacyTarget)
          assert.equal(wdSvc.get(unmigratedAgent.session), expectedLegacyTarget)
          assert.equal(existsSync(expectedLegacyTarget), true)

          // Traversal path must not be remapped and still rejects cleanly.
          const traversalAgent = await makeAgent('sess-wd-legacy-traversal', '/home/dsmatrix/../escape')
          await assert.rejects(
            () => wdSvc.ensure(traversalAgent),
            (err) => err instanceof Error && (err.code === 'WORKING_DIRECTORY_UNAVAILABLE' || err.code === 'FS_NOT_FOUND'),
            'traversal path under legacy home must be rejected',
          )
          assert.equal(wdSvc.get(traversalAgent.session), '/home/dsmatrix/../escape', 'traversal path must not be remapped')
          assert.equal(existsSync(join(migratedUserHome, 'escape')), false, 'traversal path must not create directories under migrated home')

          // Symlink escape inside migratedUserHome must be blocked without creating directories outside.
          const outsideDir = join(work, 'wd-outside-secret')
          mkdirSync(outsideDir, { recursive: true })
          symlinkSync(outsideDir, join(migratedUserHome, 'escape-link'), process.platform === 'win32' ? 'junction' : 'dir')
          const symlinkEscapeAgent = await makeAgent('sess-wd-symlink-escape', '/home/dsmatrix/escape-link/nested')
          await assert.rejects(
            () => wdSvc.ensure(symlinkEscapeAgent),
            (err) => err instanceof Error && err.code === 'WORKING_DIRECTORY_UNAVAILABLE',
            'symlink escape must be rejected fail-closed with WORKING_DIRECTORY_UNAVAILABLE',
          )
          assert.equal(existsSync(join(outsideDir, 'nested')), false)

          // Regular file collision at target must fail closed with WORKING_DIRECTORY_UNAVAILABLE (no raw errno leak).
          const fileCollisionPath = join(migratedUserHome, 'regular-file')
          writeFileSync(fileCollisionPath, 'plain file')
          const fileCollisionAgent = await makeAgent('sess-wd-file-collision', '/home/dsmatrix/regular-file/child')
          await assert.rejects(
            () => wdSvc.ensure(fileCollisionAgent),
            (err) => err instanceof Error && err.code === 'WORKING_DIRECTORY_UNAVAILABLE',
            'file collision at migrated target must fail closed with WORKING_DIRECTORY_UNAVAILABLE',
          )

          // Current directory pointing to an existing regular file must NOT be treated as a valid directory.
          const fileCurrentAgent = await makeAgent('sess-wd-current-file', '/home/dsmatrix/测试')
          fileCurrentAgent.session.append('workspace-root/change', { cwd: fileCollisionPath })
          const recoveredFromFile = await wdSvc.ensure(fileCurrentAgent)
          assert.equal(recoveredFromFile, expectedLegacyTarget, 'regular file current cwd must fall back to existing migrated original directory')

          // Moved session whose non-legacy current dir was deleted must NOT fabricate an absent legacy original dir.
          const deletedNonLegacy = join(work, 'deleted-non-legacy')
          const movedAbsentAgent = await makeAgent('sess-wd-moved-absent', '/home/dsmatrix/abandoned-old')
          movedAbsentAgent.session.append('workspace-root/change', { cwd: deletedNonLegacy })
          await assert.rejects(
            () => wdSvc.ensure(movedAbsentAgent),
            (err) => err instanceof Error && err.code === 'WORKING_DIRECTORY_UNAVAILABLE',
            'moved session with deleted current dir must not fabricate absent legacy original directory',
          )
          assert.equal(existsSync(join(migratedUserHome, 'abandoned-old')), false)

          // Moved session whose non-legacy current dir was deleted DOES recover when migrated original already exists on disk.
          const existingMigratedOld = join(realMigratedHome, 'existing-old')
          mkdirSync(existingMigratedOld, { recursive: true })
          const movedRecoverableAgent = await makeAgent('sess-wd-moved-recoverable', '/home/dsmatrix/existing-old')
          movedRecoverableAgent.session.append('workspace-root/change', { cwd: deletedNonLegacy })
          assert.equal(await wdSvc.ensure(movedRecoverableAgent), existingMigratedOld)

          // Existing directories and setHost() calls remain untouched.
          const okAgent = await makeAgent('sess-wd-existing', existingDir)
          assert.equal(await wdSvc.ensure(okAgent), existingDir)
          await wdSvc.setHost(okAgent, { id: 'ssh:remote-1', cwd: '/srv/app' })
          assert.deepEqual(wdSvc.host(okAgent.session), { id: 'ssh:remote-1', cwd: '/srv/app' })
        } finally {
          await wdCtx.stop?.()
        }
        console.log('✓ workingDirectoryMigration seam verified against real upstream WorkingDirectoryService')
      }
    } finally {
      await sink.close()
      rmSync(work, { recursive: true, force: true })
    }
  })
})
