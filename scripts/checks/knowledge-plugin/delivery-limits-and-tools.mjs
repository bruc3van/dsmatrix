import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { API, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, pkceChallenge, PROTOCOL_HEADER, PROTOCOL_VERSION, verifyDocument } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'
import { Context as CordisContext } from '../../../upstream/deepseek-harness/vendor/cordis/lib/index.js'
import { assertObjectJsonSchema, assertSupportedJsonSchema } from '../../../upstream/deepseek-harness/packages/core/tools/lib/index.js'
import { registerKnowledgeAtSource } from '../../../packages/knowledge-plugin/src/client/at-source.ts'
import { zh as kbZhLocale } from '../../../packages/knowledge-plugin/src/client/locales.ts'
import { pluginDir, work } from './harness.mjs'

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function enrollForKbToken(base, email, keys) {
  const verifier = 'v'.repeat(48)
  const start = await fetch(base + `${API.authorize}?response_type=code&client_id=dsmatrix&redirect_uri=${encodeURIComponent('http://127.0.0.1:43219/callback')}&state=st1&code_challenge=${pkceChallenge(verifier)}&code_challenge_method=S256`, { redirect: 'manual' })
  const flowCookie = start.headers.get('set-cookie')?.split(';')[0] ?? ''
  const html = await start.text()
  const flowId = /name="flow" value="([^"]+)"/.exec(html)?.[1] ?? ''
  assert.ok(flowId !== '')
  const loginRes = await fetch(base + '/v1/auth/dev', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: flowCookie },
    body: new URLSearchParams({ flow: flowId, email }),
    redirect: 'manual',
  })
  const code = new URL(loginRes.headers.get('location')).searchParams.get('code')
  const tokens = await (await fetch(base + API.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:43219/callback', client_id: 'dsmatrix' }),
  })).json()
  const kp = generateKeyPairSync('ed25519')
  const pub = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const enrolled = await (await fetch(base + API.devices, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokens.access_token, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
    body: JSON.stringify({ publicKey: pub, platform: 'darwin', arch: 'arm64', clientVersion: '2.3.0', hostname: 'dlt-host' }),
  })).json()
  const proof = createDeviceProof(kp.privateKey, 'GET', API.desiredState, Date.now(), '')
  const envelope = await (await fetch(base + API.desiredState, {
    method: 'GET',
    headers: {
      authorization: 'Bearer ' + tokens.access_token,
      [DEVICE_ID_HEADER]: enrolled.deviceId,
      [DEVICE_PROOF_HEADER]: proof,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
  })).json()
  const verified = verifyDocument(envelope, keys)
  assert.equal(verified.ok, true)
  const kbToken = verified.value.credentials?.DSMATRIX_KB_TOKEN
  assert.ok(typeof kbToken === 'string' && kbToken.startsWith('kb-dsmatrix-'))
  return { kbToken, desired: verified.value }
}

async function mountKnowledgeHostPlugin(hostMod, options) {
  const registeredTools = new Map()
  const promptEntries = new Map()
  const hostCtx = new CordisContext()
  hostCtx.provide('credentials', { resolve: async () => options.kbToken })
  hostCtx.provide('typert', { register: () => () => {} })
  hostCtx.provide('sessions', { get: (id) => (id === 'sess-dlt' ? { id: 'sess-dlt' } : undefined) })
  hostCtx.provide('workingDirectory', { get: () => options.workspaceDir })
  hostCtx.provide('systemPrompt', {
    context: (entry) => {
      promptEntries.set(entry.name, entry)
      return () => { promptEntries.delete(entry.name) }
    },
  })
  hostCtx.provide('tools', {
    register: (definition) => {
      assertObjectJsonSchema(definition.parameters)
      assertSupportedJsonSchema(definition.output.schema)
      assert.equal(typeof definition.output.render, 'function')
      registeredTools.set(definition.name, definition)
      return () => { registeredTools.delete(definition.name) }
    },
  })
  const fiber = hostCtx.plugin(hostMod, {
    enabled: true,
    serverUrl: options.serverUrl,
    credential: 'DSMATRIX_KB_TOKEN',
    knowledgeDir: options.knowledgeDir,
    desiredFile: options.desiredFile,
    dshHome: options.dshHome,
    ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
    ...(options.autoSyncMaxFileBytes !== undefined ? { autoSyncMaxFileBytes: options.autoSyncMaxFileBytes } : {}),
    ...(options.onDemandOnly === true ? { onDemandOnly: true } : {}),
  })
  if (fiber?.ready instanceof Promise) {
    await fiber.ready
  }
  const deadline = Date.now() + 5000
  let service = hostCtx.get('dsmatrixKnowledge')
  while (service === undefined && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 10))
    service = hostCtx.get('dsmatrixKnowledge')
  }
  assert.ok(service, 'Cordis must provide dsmatrixKnowledge service')
  return { fiber, service, registeredTools, promptEntries }
}

export async function runDeliveryLimitsAndToolsPhase(_ctx) {
  const phaseDir = join(work, 'delivery-limits-tools')
  mkdirSync(phaseDir, { recursive: true })
  const cfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'q'.repeat(40),
    DATABASE_URL: 'sqlite:' + join(phaseDir, 'server.sqlite'),
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: 'kb-plugin-dlt',
    DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
    DSMATRIX_GATEWAY: 'none',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-dlt',
    DSMATRIX_DEV_LOGIN: '1',
    DSMATRIX_KNOWLEDGE_DIR: join(phaseDir, 'blobs'),
  })
  const hostMod = await import(pathToFileURL(join(pluginDir, 'lib', 'index.js')).href)
  const fibers = []
  let db
  let app
  let legacyStub
  try {
    db = await openDb(cfg.databaseUrl)
    app = await createApp({ config: cfg, db })
    const base = await app.listen()
    cfg.publicUrl = base
    const login = await fetch(base + '/admin/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'boot-dlt' }),
    })
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const adminCall = async (method, path, body, extraHeaders = {}) => {
      const isBuf = Buffer.isBuffer(body)
      const res = await fetch(base + path, {
        method,
        headers: {
          cookie,
          ...(isBuf ? { 'content-type': 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: isBuf ? body : JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }

    const alice = (await adminCall('POST', '/admin/api/users', { name: 'Alice', email: 'alice@dlt.test', role: 'member' })).body
    const space = (await adminCall('POST', '/admin/api/kb/spaces', { name: '研发资料', slug: 'eng-docs', syncPolicy: 'auto' })).body
    await adminCall('PUT', `/admin/api/kb/spaces/${space.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: alice.id, permission: 'maintain' }],
    })
    const optSpace = (await adminCall('POST', '/admin/api/kb/spaces', { name: '选修手册', slug: 'opt-handbook', syncPolicy: 'optional' })).body
    await adminCall('PUT', `/admin/api/kb/spaces/${optSpace.id}/permissions`, {
      permissions: [{ targetType: 'user', targetId: alice.id, permission: 'read' }],
    })

    const smallBuf = Buffer.from('small-guide-content\n'.repeat(3200))
    const largeLines = Array.from({ length: 8000 }, (_, i) => `LINE_${String(i).padStart(5, '0')}_PAYLOAD_DATA_BLOCK_CONTENT\n`).join('')
    const largeBuf = Buffer.from(largeLines, 'utf8')
    const optDocBuf = Buffer.from('optional space unique handbook keyword: ORBITAL_MANUAL_2026\n', 'utf8')
    assert.ok(largeBuf.length > 250 * 1024)
    await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, smallBuf, {
      'X-KB-Rel-Path': encodeURIComponent('guides/small.txt'),
    })
    await adminCall('POST', `/admin/api/kb/spaces/${space.id}/documents`, largeBuf, {
      'X-KB-Rel-Path': encodeURIComponent('reports/large.txt'),
    })
    await adminCall('POST', `/admin/api/kb/spaces/${optSpace.id}/documents`, optDocBuf, {
      'X-KB-Rel-Path': encodeURIComponent('manual/orbital.md'),
    })

    // Configure autoSyncMaxFileBytes = 128 KB so small.txt auto-syncs and large.txt is deferred.
    await adminCall('PATCH', '/admin/api/kb/quota', {
      maxFileBytes: 5 * 1024 * 1024,
      autoSyncMaxFileBytes: 128 * 1024,
    })

    const keys = (await adminCall('GET', '/admin/api/enrollment')).body.keys
    const { kbToken } = await enrollForKbToken(base, 'alice@dlt.test', keys)
    const dshHome = join(phaseDir, 'dsh-home')
    const knowledgeDir = join(dshHome, 'knowledge')
    const workspaceDir = join(phaseDir, 'workspace')
    const desiredFile = join(knowledgeDir, '.desired-spaces.json')
    mkdirSync(knowledgeDir, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })
    writeFileSync(desiredFile, JSON.stringify({
      spaces: [
        {
          id: space.id,
          slug: space.slug,
          name: space.name,
          syncPolicy: 'auto',
          permission: 'maintain',
          allowContributions: false,
        },
        {
          id: optSpace.id,
          slug: optSpace.slug,
          name: optSpace.name,
          syncPolicy: 'optional',
          subscribed: false,
          permission: 'read',
          allowContributions: false,
        },
      ],
    }))

    const host1 = await mountKnowledgeHostPlugin(hostMod, {
      serverUrl: base,
      kbToken,
      knowledgeDir,
      desiredFile,
      dshHome,
      workspaceDir,
      maxFileBytes: 5 * 1024 * 1024,
      autoSyncMaxFileBytes: 128 * 1024,
    })
    fibers.push(host1.fiber)

    // ── Phase 2: autoSyncMaxFileBytes deferral ───────────────────────────
    const snap1 = await host1.service.syncNow()
    const s1 = snap1.spaces.find(s => s.id === space.id)
    assert.ok(s1)
    assert.equal(s1.status, 'synced', 'space with deferred large files must remain synced')
    assert.equal(s1.syncedFiles, 1, 'only small.txt should be auto-synced')
    assert.equal(s1.onDemandFiles, 1, 'large.txt should be deferred on-demand')
    assert.equal(existsSync(join(knowledgeDir, 'eng-docs', 'guides', 'small.txt')), true)
    assert.equal(existsSync(join(knowledgeDir, 'eng-docs', 'reports', 'large.txt')), false)

    // ── Phase 2: dsmatrix:knowledge-spaces prompt + dsmatrix_kb_list + dsmatrix_kb_read ─
    const spacesPromptEntry = host1.promptEntries.get('dsmatrix:knowledge-spaces')
    assert.ok(spacesPromptEntry, 'dsmatrix:knowledge-spaces prompt context must be registered')
    const promptText = typeof spacesPromptEntry.text === 'function'
      ? spacesPromptEntry.text({ agent: { session: { id: 'sess-dlt' } } })
      : spacesPromptEntry.text
    assert.ok(promptText.includes('[eng-docs]'))
    assert.ok(promptText.includes('1 large file(s) on-demand'))
    assert.ok(promptText.includes('dsmatrix_kb_list'))
    assert.ok(promptText.includes('materializeOnly: true'))

    const listTool = host1.registeredTools.get('dsmatrix_kb_list')
    const readTool = host1.registeredTools.get('dsmatrix_kb_read')
    assert.ok(listTool && readTool, 'dsmatrix_kb_list and dsmatrix_kb_read must be registered')

    const listSpaces = await listTool.execute({}, {})
    assert.ok(listSpaces.includes('[eng-docs]') && listSpaces.includes('onDemandFiles: 1'))
    const listRoot = await listTool.execute({ spaceId: 'eng-docs' }, {})
    assert.ok(listRoot.includes('[dir] reports/'))
    const listReports = await listTool.execute({ spaceId: 'eng-docs', prefix: 'reports' }, {})
    assert.ok(listReports.includes('[file] reports/large.txt') && listReports.includes('on-demand'))

    const matText = await readTool.execute({ spaceId: 'eng-docs', relPath: 'reports/large.txt', materializeOnly: true }, {})
    const matMatch = /^Local Path \(read-only\): (.+)$/m.exec(matText)
    assert.ok(matMatch?.[1] && existsSync(matMatch[1].trim()), `materializeOnly must return existing localPath, got:\n${matText}`)
    assert.equal(readFileSync(matMatch[1].trim()).equals(largeBuf), true)
    assert.equal(matText.includes('LINE_00000_'), false, 'materializeOnly must not inline file text content')

    const offsetTarget = largeBuf.indexOf('LINE_02000_')
    assert.ok(offsetTarget > 0)
    const sliceText = await readTool.execute({
      spaceId: 'eng-docs',
      relPath: 'reports/large.txt',
      offsetBytes: offsetTarget,
      maxChars: 256,
    }, {})
    assert.ok(sliceText.includes('Byte Offset: ' + String(offsetTarget)))
    assert.ok(sliceText.includes('LINE_02000_'), `expected slice at offsetBytes, got:\n${sliceText.slice(0, 300)}`)

    // ── Phase 2: @ mention includes deferred large files & unsubscribed optional spaces and materializes on demand ─
    let atSourceDef
    const openedResources = []
    const notified = []
    let materializeCalls = 0
    const materializeOverride = { fn: undefined }
    const atRemote = {
      async searchFiles(query, limit, targetSpaceId, signal) {
        return { ok: true, value: await host1.service.searchFiles(query, limit, targetSpaceId, signal) }
      },
      async materializeDocument(targetSpaceId, relPath, signal) {
        materializeCalls += 1
        if (materializeOverride.fn !== undefined) {
          return materializeOverride.fn(targetSpaceId, relPath, signal)
        }
        try {
          return { ok: true, value: await host1.service.materializeDocument(targetSpaceId, relPath, signal) }
        } catch (err) {
          return { ok: false, error: { message: err instanceof Error ? err.message : String(err) } }
        }
      },
    }
    let activeMountedSession = 'sess-dlt'
    const disposeAt = registerKnowledgeAtSource(
      {
        inputTriggers: {
          registerSource(def) {
            atSourceDef = def
            return () => {}
          },
        },
        sidebarRight: {
          mounted: { getSnapshot: () => activeMountedSession },
          openResource(address) {
            if (activeMountedSession === undefined) {
              throw new Error('sidebarRight: no session surface is mounted')
            }
            openedResources.push(address)
          },
          openTab() {},
        },
        contextMenus: {
          notify(message, ok) {
            notified.push({ message, ok })
          },
        },
        remote: { knowledge: atRemote },
      },
      (key) => kbZhLocale[key] ?? key,
    )
    assert.ok(atSourceDef, '@ mention source must register')
    const emptyCandidates = await atSourceDef.candidates({}, { query: '' })
    const largeCand = emptyCandidates.find((c) => c.name === 'large.txt')
    assert.ok(largeCand, '@ candidates must include deferred large.txt')
    assert.ok(largeCand.description.includes(kbZhLocale['mention.onDemand']), 'deferred file candidate must show on-demand label')
    assert.ok(largeCand.value.startsWith('kb-ondemand:'), 'deferred file candidate must use kb-ondemand ref')

    const pickedLarge = atSourceDef.onPick({ candidate: largeCand })
    assert.equal(pickedLarge.insert.ref, largeCand.value)
    const serializedLarge = await atSourceDef.codec.serialize(pickedLarge.insert.ref)
    assert.equal(materializeCalls, 1, 'first serialize must invoke materializeDocument')
    const matLargePath = serializedLarge.replace(/^@"?|"?$/gu, '')
    assert.ok(existsSync(matLargePath), `serialized on-demand mention must point to materialized file: ${serializedLarge}`)
    assert.equal(readFileSync(matLargePath).equals(largeBuf), true)

    // Second serialize re-validates via host (never serves stale/evicted/revoked client cache).
    const serializedLargeAgain = await atSourceDef.codec.serialize(pickedLarge.insert.ref)
    assert.equal(serializedLargeAgain, serializedLarge)
    assert.equal(materializeCalls, 2, 'second serialize must re-check host materializeDocument')

    // AbortSignal must propagate and rethrow rather than degrading to text hint.
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    await assert.rejects(() => atSourceDef.codec.serialize(pickedLarge.insert.ref, abortCtrl.signal), { name: 'AbortError' })

    const optCandidates = await atSourceDef.candidates({}, { query: 'ORBITAL_MANUAL_2026' })
    const optCand = optCandidates.find((c) => c.name === 'orbital.md')
    assert.ok(optCand, '@ candidates must include unsubscribed optional space document via server search')
    assert.ok(optCand.description.includes(kbZhLocale['mention.onDemand']))
    assert.equal(atSourceDef.openReference({ sessionId: 'sess-dlt' }, { ref: optCand.value, appearance: 'file' }), true)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(openedResources.length, 1, 'openReference on on-demand ref must materialize and open resource')
    assert.ok(openedResources[0].startsWith('dsh-resource://file/session/sess-dlt/'))

    // Failure degradation: unknown space must degrade cleanly in serialize and notify in openReference
    const fallbackSerialized = await atSourceDef.codec.serialize('kb-ondemand:missing-space:doc.txt')
    assert.ok(fallbackSerialized.includes('missing-space') && fallbackSerialized.includes('doc.txt'))
    assert.equal(atSourceDef.openReference({ sessionId: 'sess-dlt' }, { ref: 'kb-ondemand:missing-space:doc.txt', appearance: 'file' }), true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(notified.length, 1, 'openReference failure must notify user')
    assert.equal(notified[0].ok, false)

    // Session switch during async materialization must suppress stale openResource
    materializeOverride.fn = async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
      return { ok: true, value: { localPath: matLargePath } }
    }
    assert.equal(atSourceDef.openReference({ sessionId: 'sess-dlt' }, { ref: optCand.value, appearance: 'file' }), true)
    activeMountedSession = 'sess-other'
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(openedResources.length, 1, 'openReference must not open file after switching sessions')

    // Navigating to a global main panel unmounts sidebarRight (mounted === undefined); must not throw or call openResource.
    activeMountedSession = 'sess-dlt'
    assert.equal(atSourceDef.openReference({ sessionId: 'sess-dlt' }, { ref: optCand.value, appearance: 'file' }), true)
    activeMountedSession = undefined
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(openedResources.length, 1, 'async openReference must not call openResource when sidebarRight is unmounted')
    assert.equal(
      atSourceDef.openReference({ sessionId: 'sess-dlt' }, { ref: matLargePath, appearance: 'file' }),
      false,
      'sync openReference must return false without throwing when sidebarRight is unmounted',
    )
    const matCallsBeforeUnmountedOnDemand = materializeCalls
    assert.equal(
      atSourceDef.openReference({ sessionId: 'sess-dlt' }, { ref: optCand.value, appearance: 'file' }),
      false,
      'on-demand openReference must return false immediately without materializing when sidebarRight is unmounted',
    )
    assert.equal(materializeCalls, matCallsBeforeUnmountedOnDemand, 'unmounted on-demand openReference must not invoke materializeDocument')
    disposeAt()

    // ── Phase 2: Raising autoSyncMaxFileBytes triggers automatic reclassification ─
    await adminCall('PATCH', '/admin/api/kb/quota', {
      maxFileBytes: 5 * 1024 * 1024,
      autoSyncMaxFileBytes: 1024 * 1024,
    })
    const snap2 = await host1.service.syncNow()
    const s2 = snap2.spaces.find(s => s.id === space.id)
    assert.equal(s2.status, 'synced')
    assert.equal(s2.syncedFiles, 2)
    assert.equal(s2.onDemandFiles ?? 0, 0)
    assert.equal(existsSync(join(knowledgeDir, 'eng-docs', 'reports', 'large.txt')), true)

    // ── Phase 1: Lowering maxFileBytes below existing doc size does not break sync/materialize ─
    await adminCall('PATCH', '/admin/api/kb/quota', { maxFileBytes: 100 * 1024 })
    const freshHome = join(phaseDir, 'fresh-home')
    const freshKb = join(freshHome, 'knowledge')
    const freshDesired = join(freshKb, '.desired-spaces.json')
    mkdirSync(freshKb, { recursive: true })
    writeFileSync(freshDesired, readFileSync(desiredFile))
    const hostFresh = await mountKnowledgeHostPlugin(hostMod, {
      serverUrl: base,
      kbToken,
      knowledgeDir: freshKb,
      desiredFile: freshDesired,
      dshHome: freshHome,
      workspaceDir,
      maxFileBytes: 100 * 1024,
    })
    fibers.push(hostFresh.fiber)
    const freshSnap = await hostFresh.service.syncNow()
    assert.equal(freshSnap.spaces.find(s => s.id === space.id)?.status, 'synced')
    assert.equal(freshSnap.maxFileBytes, 100 * 1024)
    assert.equal(freshSnap.limits?.autoSyncMaxFileBytes, 1024 * 1024, 'autoSyncMaxFileBytes must remain independent of tightened maxFileBytes')
    assert.equal(
      existsSync(join(freshKb, 'eng-docs', 'reports', 'large.txt')),
      true,
      'existing file below autoSyncMaxFileBytes must stay auto-synced when upload maxFileBytes is tightened',
    )
    const matBig = await hostFresh.service.materializeDocument(space.id, 'reports/large.txt')
    assert.equal(existsSync(matBig.localPath), true)
    assert.equal(readFileSync(matBig.localPath).equals(largeBuf), true)

    // ── Phase 3: Host >8 MB uploadFileStream + remote.ts streaming pass-through ─
    await adminCall('PATCH', '/admin/api/kb/quota', {
      maxFileBytes: 20 * 1024 * 1024,
      autoSyncMaxFileBytes: 20 * 1024 * 1024,
    })
    const raisedSnap = await host1.service.syncNow()
    assert.equal(raisedSnap.maxFileBytes, 20 * 1024 * 1024, 'sync must pick up raised maxFileBytes dynamically')

    const nineMbBuf = Buffer.alloc(9 * 1024 * 1024)
    for (let i = 0; i < nineMbBuf.length; i += 4096) nineMbBuf.writeUInt32LE(i, i)
    const nineMbPath = join(workspaceDir, 'nine-mb.bin')
    writeFileSync(nineMbPath, nineMbBuf)

    const uploadedDirect = await host1.service.submitDocumentFromSession(
      'sess-dlt',
      nineMbPath,
      space.id,
      'big/via-stream.bin',
      'via-stream.bin',
    )
    assert.equal(uploadedDirect.ok, true)
    assert.ok(uploadedDirect.id)
    const directMeta = await adminCall('GET', `/admin/api/kb/documents/${encodeURIComponent(uploadedDirect.id)}`)
    assert.equal(directMeta.body.sha256, sha256Hex(nineMbBuf))
    assert.equal(directMeta.body.sizeBytes, nineMbBuf.length)

    // Verify remote.ts StreamingServerPartUploader pass-through (>8 MB in 1 MB RPC chunks)
    const started = await host1.service.beginUpload(space.id, 'big/via-rpc-stream.bin', 'via-rpc-stream.bin', undefined, nineMbBuf.length)
    assert.ok(started.uploadId)
    const rpcChunk = 1024 * 1024
    for (let off = 0; off < nineMbBuf.length; off += rpcChunk) {
      const chunk = nineMbBuf.subarray(off, Math.min(nineMbBuf.length, off + rpcChunk))
      await host1.service.appendUploadChunk(started.uploadId, chunk.toString('base64'))
    }
    const doneRpc = await host1.service.finishUpload(started.uploadId)
    assert.equal(doneRpc.ok, true)
    const rpcMeta = await adminCall('GET', `/admin/api/kb/documents/${encodeURIComponent(doneRpc.id)}`)
    assert.equal(rpcMeta.status, 200)
    assert.equal(rpcMeta.body.sha256, sha256Hex(nineMbBuf))
    assert.equal(rpcMeta.body.sizeBytes, nineMbBuf.length)

    // ── Phase 3: Legacy server 404 fallback on /v1/knowledge/uploads ────
    let singlePostHits = 0
    let singlePostLastBytes = 0
    legacyStub = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/knowledge/uploads') {
        req.resume()
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      if (req.method === 'POST' && req.url?.startsWith('/v1/knowledge/spaces/')) {
        let len = 0
        req.on('data', chunk => { len += chunk.length })
        req.on('end', () => {
          singlePostHits += 1
          singlePostLastBytes = len
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'kbd_legacy_' + singlePostHits }))
        })
        return
      }
      if (req.method === 'GET' && req.url === '/v1/knowledge/spaces') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ spaces: [] }))
        return
      }
      req.resume()
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
    })
    await new Promise(resolve => legacyStub.listen(0, '127.0.0.1', resolve))
    const legacyBase = `http://127.0.0.1:${legacyStub.address().port}`
    const fbHome = join(phaseDir, 'fb-home')
    const fbKb = join(fbHome, 'knowledge')
    const fbDesired = join(fbKb, '.desired-spaces.json')
    mkdirSync(fbKb, { recursive: true })
    writeFileSync(fbDesired, JSON.stringify({
      spaces: [{ id: 'sp_legacy', slug: 'legacy', name: 'Legacy', syncPolicy: 'auto', permission: 'maintain', allowContributions: false }],
    }))
    const hostFallback = await mountKnowledgeHostPlugin(hostMod, {
      serverUrl: legacyBase,
      kbToken: 'kb-dsmatrix-stub',
      knowledgeDir: fbKb,
      desiredFile: fbDesired,
      dshHome: fbHome,
      workspaceDir,
      maxFileBytes: 20 * 1024 * 1024,
      onDemandOnly: true,
    })
    fibers.push(hostFallback.fiber)

    const fbStreamRes = await hostFallback.service.submitDocumentFromSession(
      'sess-dlt',
      nineMbPath,
      'sp_legacy',
      'legacy/direct.bin',
    )
    assert.equal(fbStreamRes.ok, true)
    assert.equal(singlePostHits, 1, '404 on /v1/knowledge/uploads must fall back to single POST')
    assert.equal(singlePostLastBytes, nineMbBuf.length)

    const st = await hostFallback.service.beginUpload('sp_legacy', 'legacy/rpc.bin', 'rpc.bin', undefined, nineMbBuf.length)
    for (let off = 0; off < nineMbBuf.length; off += rpcChunk) {
      await hostFallback.service.appendUploadChunk(st.uploadId, nineMbBuf.subarray(off, Math.min(nineMbBuf.length, off + rpcChunk)).toString('base64'))
    }
    const doneFb = await hostFallback.service.finishUpload(st.uploadId)
    assert.equal(doneFb.ok, true)
    assert.equal(singlePostHits, 2, 'remote streaming uploader must fall back to local temp + single POST on 404')
    assert.equal(singlePostLastBytes, nineMbBuf.length)

    // ── Domain 3 Security: on-demand tamper self-heal, symlink defense, stream abort cleanup, traversal rejection ─
    // 1. beginUpload rejects path traversal upfront without staging temp files
    await assert.rejects(
      () => host1.service.beginUpload(space.id, '../escape.txt', 'bad', undefined, 16),
      /invalid document path/,
      'beginUpload must reject path traversal relPath upfront',
    )

    // 2. On-demand cache same-length corruption must be detected and replaced on re-materialize (and keep 0o444 on POSIX)
    await adminCall('PATCH', '/admin/api/kb/quota', { autoSyncMaxFileBytes: 100 * 1024 })
    await hostFresh.service.syncNow()
    const matBeforeTamper = await hostFresh.service.materializeDocument(space.id, 'reports/large.txt')
    if (process.platform !== 'win32') {
      assert.equal(statSync(matBeforeTamper.localPath).mode & 0o222, 0, 'materialized on-demand cache file must be read-only (0o444)')
      chmodSync(matBeforeTamper.localPath, 0o644)
    }
    const tamperedSameSize = Buffer.alloc(largeBuf.length, 0x58)
    writeFileSync(matBeforeTamper.localPath, tamperedSameSize)
    const matAfterTamper = await hostFresh.service.materializeDocument(space.id, 'reports/large.txt')
    assert.equal(
      readFileSync(matAfterTamper.localPath).equals(largeBuf),
      true,
      'same-size tampered on-demand cache file must be replaced with verified server content',
    )
    if (process.platform !== 'win32') {
      assert.equal(statSync(matAfterTamper.localPath).mode & 0o222, 0, 'repaired on-demand cache file must restore read-only (0o444)')
    }

    // 3. Symlink defense on .on-demand/<spaceId> and .objects (POSIX)
    if (process.platform !== 'win32') {
      const symTarget = join(phaseDir, 'symlink-outside-target')
      mkdirSync(symTarget, { recursive: true })
      const symOnDemandSpaceDir = join(freshKb, '.on-demand', space.id.replace(/[^a-zA-Z0-9_-]/g, '_'))
      chmodSync(matAfterTamper.localPath, 0o644)
      rmSync(symOnDemandSpaceDir, { recursive: true, force: true })
      symlinkSync(symTarget, symOnDemandSpaceDir, 'dir')
      await assert.rejects(
        () => hostFresh.service.materializeDocument(space.id, 'reports/large.txt'),
        /symbolic link/,
        'materializeDocument must refuse to write through a symlinked .on-demand space directory',
      )
      assert.equal(readdirSync(symTarget).length, 0, 'symlink target must remain untouched after rejected materializeDocument')
      rmSync(symOnDemandSpaceDir, { force: true })

      const symObjHome = join(phaseDir, 'sym-obj-home')
      const symObjKb = join(symObjHome, 'knowledge')
      const symObjDesired = join(symObjKb, '.desired-spaces.json')
      mkdirSync(symObjKb, { recursive: true })
      writeFileSync(symObjDesired, readFileSync(desiredFile))
      symlinkSync(symTarget, join(symObjKb, '.objects'), 'dir')
      const hostSymObj = await mountKnowledgeHostPlugin(hostMod, {
        serverUrl: base,
        kbToken,
        knowledgeDir: symObjKb,
        desiredFile: symObjDesired,
        dshHome: symObjHome,
        workspaceDir,
        maxFileBytes: 20 * 1024 * 1024,
      })
      fibers.push(hostSymObj.fiber)
      const symObjSnap = await hostSymObj.service.syncNow()
      const symObjSpace = symObjSnap.spaces.find(s => s.id === space.id)
      assert.equal(symObjSpace?.status, 'error', 'sync must fail when .objects is replaced with a symbolic link')
      assert.match(String(symObjSpace?.lastError ?? ''), /symbolic link/i)
      assert.equal(readdirSync(symTarget).length, 0, '.objects symlink target must remain untouched')

      // Ancestor symlink above KB root (e.g. macOS /var -> /private/var or symlinked home) must NOT false-positive.
      const { ensureSafeParentDirectories } = await import('../../../packages/knowledge-plugin/src/host/fs-store.ts')
      const realAncestor = join(phaseDir, 'real-ancestor-home')
      const symAncestor = join(phaseDir, 'sym-ancestor-home')
      mkdirSync(realAncestor, { recursive: true })
      symlinkSync(realAncestor, symAncestor, 'dir')
      const kbRootUnderSym = join(symAncestor, 'knowledge', '.on-demand')
      ensureSafeParentDirectories(kbRootUnderSym, join(kbRootUnderSym, 'space1', 'sub', 'file.txt'), true)
      assert.equal(existsSync(join(realAncestor, 'knowledge', '.on-demand', 'space1', 'sub')), true)
    }

    // 4. Clean stream abort cleanup in streamResponseToTempFile (no leaked temp file or hanging read)
    const { streamResponseToTempFile } = await import('../../../packages/knowledge-plugin/src/host/stream-download.ts')
    let serverStreamClosed = false
    const stalledServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.write(Buffer.alloc(4096, 0x61))
      res.on('close', () => { serverStreamClosed = true })
    })
    await new Promise(resolve => stalledServer.listen(0, '127.0.0.1', resolve))
    try {
      const stalledUrl = `http://127.0.0.1:${stalledServer.address().port}/slow`
      const abortTmpPath = join(phaseDir, 'aborted-stream.tmp')
      const abortCtrl2 = new AbortController()
      const stalledRes = await fetch(stalledUrl)
      setTimeout(() => abortCtrl2.abort(new Error('user_cancelled_stream')), 40)
      await assert.rejects(
        () => streamResponseToTempFile(stalledRes, abortTmpPath, { maxBytes: 1024 * 1024, signal: abortCtrl2.signal }),
        /user_cancelled_stream|aborted/i,
      )
      assert.equal(existsSync(abortTmpPath), false, 'aborted streamResponseToTempFile must delete temp file')
      const closeDeadline = Date.now() + 2000
      while (!serverStreamClosed && Date.now() < closeDeadline) {
        await new Promise(r => setTimeout(r, 20))
      }
      assert.equal(serverStreamClosed, true, 'aborting streamResponseToTempFile must cancel underlying HTTP stream')
    } finally {
      stalledServer.closeAllConnections?.()
      await new Promise(resolve => stalledServer.close(resolve))
    }

    // Verify .on-demand root replaced by a symlink is unlinked safely without touching target files.
    const victimDir = join(phaseDir, 'ondemand-symlink-victim')
    mkdirSync(victimDir, { recursive: true })
    writeFileSync(join(victimDir, 'precious.txt'), 'do-not-delete')
    const symKbDir = join(phaseDir, 'ondemand-symlink-root-kb')
    mkdirSync(symKbDir, { recursive: true })
    const symOnDemand = join(symKbDir, '.on-demand')
    try {
      symlinkSync(victimDir, symOnDemand, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (_symlinkUnsupported) {
      // Skip when platform does not allow symlink creation.
    }
    if (existsSync(symOnDemand)) {
      const { cleanupOnDemandCache } = await import('../../../packages/knowledge-plugin/src/host/cache-manager.ts')
      cleanupOnDemandCache({
        onDemandCacheDir: symOnDemand,
        onDemandAccessTimes: new Map(),
        pinnedOnDemandPaths: new Map(),
      })
      assert.equal(existsSync(symOnDemand), false, '.on-demand root symlink itself must be unlinked')
      assert.equal(readFileSync(join(victimDir, 'precious.txt'), 'utf8'), 'do-not-delete', 'target directory behind .on-demand symlink must remain untouched')
    }

    console.log('✓ delivery-limits-and-tools phase passed')
  } finally {
    for (const fiber of fibers) {
      await fiber.dispose().catch(() => undefined)
    }
    if (legacyStub !== undefined) {
      legacyStub.closeAllConnections?.()
      await new Promise(resolve => legacyStub.close(resolve))
    }
    if (app !== undefined) {
      await app.close()
    } else if (db !== undefined) {
      await db.close?.()
    }
  }
}
