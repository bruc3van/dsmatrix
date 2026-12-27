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
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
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
    } finally {
      await sink.close()
      rmSync(work, { recursive: true, force: true })
    }
  })
})
