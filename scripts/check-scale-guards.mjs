/**
 * Regression checks for scale, memory, and blind-review security guards.
 * Uses real SQLite or PostgreSQL (via DSMATRIX_CHECK_DATABASE_URL), real HTTP server,
 * real ServerSession, and real console modules (no mocks), organized with node:test.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  API, canonicalJson, createDeviceProof, DESIRED_STATE_SCHEMA, DESIRED_STATE_VERSION, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION,
  validateDesiredState, validateProfileSpec, validateSkillFiles,
} from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { leaderLockId, openDb } from '../apps/server/src/db.ts'
import { createSealer } from '../apps/server/src/crypto.ts'
import { migrate } from '../apps/server/src/migrations.ts'
import { pruneStaleTempFiles } from '../apps/server/src/retention.ts'
import { createStore } from '../apps/server/src/store.ts'
import { applyDesiredState } from '@dsmatrix/runtime-reconciler'
import { createGuard, applyEnterprisePolicy } from '../src/pro/enterprise/policy-plugin.ts'
import { readEnterpriseCaPemFile } from '../src/pro/enterprise/tls-ca.ts'
import { PLAIN_CODEC, ServerSession } from '../src/pro/enterprise/server-session.ts'

Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => 'zh', setItem: () => undefined } })
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' } })
Object.defineProperty(globalThis, 'document', { value: { documentElement: {}, cookie: '' } })

const { parseMarkdownInline } = await import('../apps/console/src/markdown.ts')
const { parsePastedConfig } = await import('../apps/console/src/paste.ts')
const { parseMcpJson } = await import('../apps/console/src/mcp-json.ts')

const secret = 'scale-guard-test-secret-must-be-long-enough-123456'
const bootstrapToken = 'scale-guard-bootstrap-token-1234567890'

function resolveLegacyDbUrl(workDir) {
  if (process.env.DSMATRIX_CHECK_LEGACY_DATABASE_URL) {
    return process.env.DSMATRIX_CHECK_LEGACY_DATABASE_URL
  }
  if (process.env.DSMATRIX_CHECK_DATABASE_URL) {
    const parsed = new URL(process.env.DSMATRIX_CHECK_DATABASE_URL)
    parsed.pathname = '/check_scale_guards_legacy'
    return parsed.toString()
  }
  return 'sqlite:' + join(workDir, 'legacy-attr.sqlite')
}

async function postChunkedOversized(baseUrl, path, totalBytes, cookie = '') {
  const url = new URL(path, baseUrl)
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
        ...(cookie ? { cookie, origin: baseUrl } : {}),
      },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
      res.on('error', reject)
    })
    req.on('error', reject)
    const chunk = Buffer.alloc(64 * 1024, 0x61)
    let sent = 0
    while (sent < totalBytes) {
      const toSend = Math.min(chunk.length, totalBytes - sent)
      req.write(toSend === chunk.length ? chunk : chunk.subarray(0, toSend))
      sent += toSend
    }
    req.end()
  })
}

async function enrollViaDevLogin(baseUrl, enrollment, email, sessionDir) {
  mkdirSync(sessionDir, { recursive: true })
  const session = new ServerSession({
    enrollment,
    home: sessionDir,
    secrets: PLAIN_CODEC,
    clientVersion: '2.0.8',
    signInTimeoutMs: 5_000,
    openBrowser: async (url) => {
      const page = await fetch(url, { redirect: 'manual' })
      const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
      assert.ok(flow, 'sign-in page must contain flow token')
      const submitted = await fetch(baseUrl + '/v1/auth/dev', {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ flow, email }),
      })
      assert.equal(submitted.status, 302)
      const callback = await fetch(submitted.headers.get('location') ?? '')
      await callback.text().catch(() => '')
    },
  })
  await session.signIn()
  return session
}

describe('scale and security guards', () => {
  test('protocol skill bundle limits, reconcile path traversal/symlink guards, parser caps, and denial log rotation', (t) => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-scale-pure-'))
    t.after(() => {
      rmSync(work, { recursive: true, force: true })
    })

    assert.equal(validateSkillFiles({ '../evil.sh': '#!/bin/sh\necho hi', 'SKILL.md': '# ok' }).ok, false)
    assert.equal(validateSkillFiles({ '.dsmatrix-managed': 'spoof', 'SKILL.md': '# ok' }).ok, false)
    const protoObj = JSON.parse('{"__proto__":"bad","SKILL.md":"# ok"}')
    assert.equal(validateSkillFiles(protoObj).ok, false)
    assert.equal(validateProfileSpec({
      skills: [{ name: 'bundled-only', bundle: { sha256: 'a'.repeat(64), fileCount: 1, totalBytes: 10 } }],
    }).ok, false)

    const emptySha = createHash('sha256').update(canonicalJson({ 'SKILL.md': '' })).digest('hex')
    assert.equal(validateDesiredState({
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 1,
      issuedAt: '2026-01-01T00:00:00Z',
      organization: { id: 'org-1', name: 'Org' },
      skills: [{ name: 'empty-skill', bundle: { sha256: emptySha, fileCount: 1, totalBytes: 0 } }],
    }).ok, true)

    const cjkFiles = {
      'SKILL.md': '中'.repeat(160_000),
      'a.md': '中'.repeat(160_000),
      'b.md': '中'.repeat(160_000),
      'c.md': '中'.repeat(160_000),
      'd.md': '中'.repeat(160_000),
    }
    const cjkTotalBytes = Object.values(cjkFiles).reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0)
    assert.equal(cjkTotalBytes, 2_400_000)
    const cjkSha = createHash('sha256').update(canonicalJson(cjkFiles)).digest('hex')
    assert.equal(validateDesiredState({
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 2,
      issuedAt: '2026-01-01T00:00:00Z',
      organization: { id: 'org-1', name: 'Org' },
      skills: [{ name: 'cjk-skill', bundle: { sha256: cjkSha, fileCount: 5, totalBytes: cjkTotalBytes } }],
    }).ok, true)

    const tooManyChars = validateSkillFiles({
      'SKILL.md': 'a'.repeat(500_000),
      'f1.md': 'a'.repeat(500_000),
      'f2.md': 'a'.repeat(500_000),
      'f3.md': 'a'.repeat(500_000),
      'f4.md': 'a',
    })
    assert.equal(tooManyChars.ok, false)
    assert.match(tooManyChars.reason, /2000000 characters/)

    const cjkHome = join(work, 'reconcile-cjk-home')
    const cjkBlobsDir = join(work, 'reconcile-cjk-blobs')
    mkdirSync(join(cjkHome, 'skills'), { recursive: true })
    mkdirSync(cjkBlobsDir, { recursive: true })
    writeFileSync(join(cjkBlobsDir, cjkSha + '.json'), JSON.stringify(cjkFiles))
    const cjkState = {
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 2,
      issuedAt: '2026-01-01T00:00:00Z',
      organization: { id: 'org-1', name: 'Org' },
      skills: [{ name: 'cjk-skill', bundle: { sha256: cjkSha, fileCount: 5, totalBytes: cjkTotalBytes } }],
    }
    const cjkFirst = applyDesiredState(cjkState, { dshHome: cjkHome, skillBlobsDir: cjkBlobsDir, policyPluginAvailable: true })
    assert.equal(cjkFirst.changed, true)
    assert.equal(cjkFirst.problems.length, 0)
    const cjkSecond = applyDesiredState(cjkState, { dshHome: cjkHome, skillBlobsDir: cjkBlobsDir, policyPluginAvailable: true })
    assert.equal(cjkSecond.changed, false, '2.4MB UTF-8 CJK skill must remain idempotent across sync passes')
    assert.equal(cjkSecond.problems.length, 0)

    const mixedHome = join(work, 'reconcile-mixed-home')
    mkdirSync(join(mixedHome, 'skills'), { recursive: true })
    const mixedRes = applyDesiredState({
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 3,
      issuedAt: '2026-01-01T00:00:00Z',
      organization: { id: 'org-1', name: 'Org' },
      skills: [
        { name: 'bad-inline', files: { '../escape.txt': 'nope', 'SKILL.md': '# bad' } },
        { name: 'good-after-bad', files: { 'SKILL.md': '# good' } },
      ],
    }, { dshHome: mixedHome, policyPluginAvailable: false })
    assert.ok(mixedRes.problems.some(p => p.includes('bad-inline')))
    assert.equal(existsSync(join(mixedHome, 'skills', 'bad-inline')), false)
    assert.equal(readFileSync(join(mixedHome, 'skills', 'good-after-bad', 'SKILL.md'), 'utf8'), '# good')

    const dshHome = join(work, 'reconcile-home')
    const blobsDir = join(work, 'reconcile-blobs')
    mkdirSync(join(dshHome, 'skills'), { recursive: true })
    mkdirSync(blobsDir, { recursive: true })
    const evilFiles = { '../../escape.txt': 'pwn', 'SKILL.md': '# evil' }
    const evilSha = createHash('sha256').update(canonicalJson(evilFiles)).digest('hex')
    writeFileSync(join(blobsDir, evilSha + '.json'), JSON.stringify(evilFiles))
    const evilRes = applyDesiredState({
      schema: DESIRED_STATE_SCHEMA,
      version: DESIRED_STATE_VERSION,
      revision: 1,
      issuedAt: '2026-01-01T00:00:00Z',
      organization: { id: 'org-1', name: 'Org' },
      skills: [{ name: 'evil-skill', bundle: { sha256: evilSha, fileCount: 2, totalBytes: 10 } }],
    }, { dshHome, skillBlobsDir: blobsDir, policyPluginAvailable: false })
    assert.ok(evilRes.problems.some(p => p.includes('evil-skill')), `expected evil-skill problem, got: ${JSON.stringify(evilRes.problems)}`)
    assert.equal(existsSync(join(dshHome, 'skills', 'evil-skill')), false)
    assert.equal(existsSync(join(dshHome, 'escape.txt')), false)

    const realBlob = join(blobsDir, 'real.json')
    const symFiles = { 'SKILL.md': '# ok' }
    const symSha = createHash('sha256').update(canonicalJson(symFiles)).digest('hex')
    writeFileSync(realBlob, JSON.stringify(symFiles))
    let canTestSymlink = true
    try {
      symlinkSync(realBlob, join(blobsDir, symSha + '.json'))
    } catch (error) {
      if (process.platform === 'win32' && error?.code === 'EPERM') {
        canTestSymlink = false
      } else {
        throw error
      }
    }
    if (canTestSymlink) {
      const symRes = applyDesiredState({
        schema: DESIRED_STATE_SCHEMA,
        version: DESIRED_STATE_VERSION,
        revision: 2,
        issuedAt: '2026-01-01T00:00:00Z',
        organization: { id: 'org-1', name: 'Org' },
        skills: [{ name: 'sym-skill', bundle: { sha256: symSha, fileCount: 1, totalBytes: 4 } }],
      }, { dshHome, skillBlobsDir: blobsDir, policyPluginAvailable: false })
      assert.ok(symRes.problems.some(p => p.includes('sym-skill')), `expected sym-skill problem, got: ${JSON.stringify(symRes.problems)}`)
      assert.equal(existsSync(join(dshHome, 'skills', 'sym-skill')), false)
    }

    const t0 = performance.now()
    parseMarkdownInline('`'.repeat(4_000))
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 100, `parseMarkdownInline took ${elapsedMs.toFixed(1)}ms`)

    const huge = 'a'.repeat(300 * 1024)
    assert.equal(parsePastedConfig(huge), null)
    assert.equal(parseMcpJson(huge), null)

    const hugePem = join(work, 'huge-ca.pem')
    writeFileSync(hugePem, 'A'.repeat(600 * 1024))
    const caRes = readEnterpriseCaPemFile(hugePem)
    assert.equal(caRes?.ok, false)

    const denialLog = join(work, 'denials.ndjson')
    writeFileSync(denialLog, (JSON.stringify({ at: '2026-01-01T00:00:00Z', tool: 'shell_exec' }) + '\n').repeat(25_000))
    assert.ok(statSync(denialLog).size > 1 * 1024 * 1024)
    let capturedGuard
    applyEnterprisePolicy({
      tools: {
        guard(fn) { capturedGuard = fn; return () => {} },
        get() { return undefined },
      },
    }, { enterprise: true, deny: ['shell_exec'], log: denialLog })
    assert.equal(typeof capturedGuard, 'function')
    capturedGuard({ name: 'shell_exec' })
    const rotatedSize = statSync(denialLog).size
    assert.ok(rotatedSize < 512 * 1024, `expected rotated denial log < 512KB, got ${rotatedSize}`)
    assert.ok(readFileSync(denialLog, 'utf8').trim().endsWith('}'))
    assert.equal(typeof createGuard({ deny: ['x'] }), 'function')
  })

  test('userByAttribute full backfill detects legacy unindexed duplicate conflicts', async (t) => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-scale-legacy-'))
    const legacyDb = await openDb(resolveLegacyDbUrl(work))
    t.after(async () => {
      await legacyDb.close()
      rmSync(work, { recursive: true, force: true })
    })

    await migrate(legacyDb)
    const legacyStore = createStore(legacyDb, 'default', createSealer(secret))
    await legacyStore.ensureTenant('Legacy Org')
    const now = Date.now()
    await legacyDb.run(
      "INSERT INTO users (id, tenant_id, name, email, role, status, attributes, created_at, updated_at) VALUES ($1, 'default', $2, $3, 'member', 'active', $4, $5, $5)",
      ['u-leg-1', 'Alice', 'a@legacy.test', JSON.stringify({ employee_id: 'E999' }), now],
    )
    await legacyDb.run(
      "INSERT INTO users (id, tenant_id, name, email, role, status, attributes, created_at, updated_at) VALUES ($1, 'default', $2, $3, 'member', 'active', $4, $5, $5)",
      ['u-leg-2', 'Bob', 'b@legacy.test', JSON.stringify({ employee_id: 'E999' }), now],
    )
    await legacyStore.updateUser('u-leg-1', { name: 'Alice Updated' })
    const lookup = await legacyStore.userByAttribute('employee_id', 'E999')
    assert.equal(lookup.ambiguous, true, 'must still detect duplicate legacy attribute across unindexed rows')
  })

  test('HTTP server scale limits: chunked 413, watch capacity & supersede, MCP batch cap, paged queries, and streaming audit export', async (t) => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-scale-http-'))
    const mainDbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || ('sqlite:' + join(work, 'server.sqlite'))
    const config = loadConfig({
      DSMATRIX_DATABASE_URL: mainDbUrl,
      DSMATRIX_SERVER_SECRET: secret,
      DSMATRIX_BOOTSTRAP_TOKEN: bootstrapToken,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_GATEWAY: 'direct',
      DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_WATCH_MAX_CONCURRENT: '10',
      DSMATRIX_WATCH_POLL_INTERVAL_MS: '500',
      DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb'),
      DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
      DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
    })
    const db = await openDb(mainDbUrl)
    const runtimeConfig = { ...config, watchMaxConcurrent: 2 }
    const app = await createApp({ config: runtimeConfig, db })
    t.after(async () => {
      await app.close()
      rmSync(work, { recursive: true, force: true })
    })

    const baseUrl = await app.listen()
    runtimeConfig.publicUrl = baseUrl

    const bootRes = await fetch(baseUrl + '/admin/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: bootstrapToken }),
    })
    assert.equal(bootRes.status, 200)
    const adminCookie = bootRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
    const adminCall = async (method, path, body) => {
      const res = await fetch(baseUrl + path, {
        method,
        headers: {
          cookie: adminCookie,
          origin: baseUrl,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const text = await res.text()
      return { status: res.status, headers: res.headers, text, body: text ? JSON.parse(text) : null }
    }

    const u1 = (await adminCall('POST', '/admin/api/users', { name: 'Alice', email: 'alice@scale.test', role: 'admin' })).body
    const u2 = (await adminCall('POST', '/admin/api/users', { name: 'Bob', email: 'bob@scale.test', role: 'member' })).body
    const u3 = (await adminCall('POST', '/admin/api/users', { name: 'Carol', email: 'carol@scale.test', role: 'member' })).body
    const enrollment = (await adminCall('GET', '/admin/api/enrollment')).body

    const s1 = await enrollViaDevLogin(baseUrl, enrollment, 'alice@scale.test', join(work, 's1'))
    const s2 = await enrollViaDevLogin(baseUrl, enrollment, 'bob@scale.test', join(work, 's2'))
    const s3 = await enrollViaDevLogin(baseUrl, enrollment, 'carol@scale.test', join(work, 's3'))

    for (const s of [s1, s2, s3]) {
      const ds = await s.fetchDesiredState()
      await s.reportStatus({ revision: ds.revision, result: 'applied', problems: [], appliedAt: new Date().toISOString() })
    }

    const chunked413 = await postChunkedOversized(baseUrl, '/admin/api/users', 1_200_000, adminCookie)
    assert.equal(chunked413.status, 413, `expected 413 for oversized chunked body, got ${chunked413.status}`)
    assert.equal(JSON.parse(chunked413.body).error, 'body_too_large')

    const ds1 = await s1.fetchDesiredState()
    const ds2 = await s2.fetchDesiredState()
    const ds3 = await s3.fetchDesiredState()
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const w1 = s1.watch(ds1.revision, ac1.signal)
    const w2 = s2.watch(ds2.revision, ac2.signal)
    await new Promise(resolve => setTimeout(resolve, 150))

    let got503 = false
    let retryAfterMs
    try {
      await s3.watch(ds3.revision, AbortSignal.timeout(3_000))
    } catch (err) {
      got503 = err?.httpStatus === 503
      retryAfterMs = err?.retryAfterMs
    }
    assert.equal(got503, true, '3rd concurrent watch must be refused with SessionError httpStatus=503')
    assert.ok(typeof retryAfterMs === 'number' && retryAfterMs >= 1_000, `expected retryAfterMs >= 1000, got ${String(retryAfterMs)}`)

    const ac1b = new AbortController()
    const w1b = s1.watch(ds1.revision, ac1b.signal)
    const supersededResult = await Promise.race([
      w1,
      new Promise((_, reject) => setTimeout(() => reject(new Error('superseded watch hung')), 2_000)),
    ])
    assert.equal(supersededResult.changed, false, 'superseded watch must immediately return changed: false')
    ac1b.abort()
    ac2.abort()
    ac1.abort()
    await Promise.allSettled([w1b, w2])

    const mcpCreated = (await adminCall('PUT', '/admin/api/mcps/batch-test', {
      title: 'Batch Test',
      distribution: 'everyone',
      proxy: true,
      config: { name: 'batch-test', transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', enabled: true },
    })).body
    assert.equal(mcpCreated.id, 'batch-test')
    const ds1WithKey = await s1.fetchDesiredState()
    const gwKey = ds1WithKey.credentials?.DSMATRIX_ORG_GATEWAY_KEY
    assert.ok(typeof gwKey === 'string' && gwKey.startsWith('sk-dsmatrix-'))
    const batchPayload = Array.from({ length: 65 }, (_, i) => ({
      jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'ping', arguments: {} },
    }))
    const mcpRes = await fetch(baseUrl + '/mcp/batch-test', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify(batchPayload),
    })
    assert.equal(mcpRes.status, 400)
    const mcpJson = await mcpRes.json()
    assert.equal(mcpJson.error?.data?.type ?? mcpJson.error?.type, 'batch_too_large')
    const mcpCount = await db.get('SELECT COUNT(*) AS n FROM mcp_requests')
    assert.equal(Number(mcpCount?.n ?? 0), 0, 'rejected MCP batch must write 0 rows to mcp_requests')

    const subRes = await s1.submitSkill({
      skillId: 'scale-skill',
      title: 'Scale Skill',
      description: 'Multi-file skill',
      files: {
        'SKILL.md': '# Scale Skill',
        'scripts/run.sh': '#!/bin/sh\necho ok\n',
      },
    })
    assert.equal(subRes.skillId, 'scale-skill')
    const subList = (await adminCall('GET', '/admin/api/skill-submissions')).body
    assert.ok(Array.isArray(subList) && subList.length >= 1)
    assert.equal(subList[0].files, undefined, 'submission list must omit full files')
    assert.equal(subList[0].fileCount, 2)
    assert.equal(subList[0].scriptCount, 1)
    const subDetail = (await adminCall('GET', '/admin/api/skill-submissions/' + encodeURIComponent(subList[0].id))).body
    assert.equal(subDetail.files['SKILL.md'], '# Scale Skill')

    const approve1 = await adminCall('POST', '/admin/api/skill-submissions/' + encodeURIComponent(subList[0].id) + '/approve', {
      distribution: 'optional',
    })
    assert.equal(approve1.status, 200)
    const subRes2 = await s1.submitSkill({
      skillId: 'scale-skill',
      title: 'Scale Skill v2',
      description: 'Updated multi-file skill',
      files: {
        'SKILL.md': '# Scale Skill v2',
        'notes/guide.md': 'updated',
      },
    })
    const approve2 = await adminCall('POST', '/admin/api/skill-submissions/' + encodeURIComponent(subRes2.id) + '/approve', {
      distribution: 'optional',
      overwrite: true,
    })
    assert.equal(approve2.status, 200)
    const expectedV2Sha = createHash('sha256').update(canonicalJson({
      'SKILL.md': '# Scale Skill v2',
      'notes/guide.md': 'updated',
    })).digest('hex')
    const skillsList = (await adminCall('GET', '/admin/api/skills')).body
    const updatedSkill = skillsList.find(item => item.id === 'scale-skill')
    assert.ok(updatedSkill !== undefined)
    assert.deepEqual(updatedSkill.files, ['SKILL.md', 'notes/guide.md'])
    const dbMeta = await db.get('SELECT files_sha256, file_names FROM market_skills WHERE id = $1', ['scale-skill'])
    assert.equal(dbMeta?.files_sha256, expectedV2Sha)
    assert.equal(dbMeta?.file_names, JSON.stringify(['SKILL.md', 'notes/guide.md']))

    const pagedUsers = await adminCall('GET', '/admin/api/users?paged=1&limit=2&offset=0')
    assert.equal(pagedUsers.status, 200)
    assert.equal(pagedUsers.body.items.length, 2)
    assert.equal(pagedUsers.body.total, 3)
    const sampleUser = pagedUsers.body.items[0]
    for (const key of ['disabled_by', 'has_password', 'must_change_password', 'password_updated_at', 'locked_until']) {
      assert.ok(Object.hasOwn(sampleUser, key), `paged user missing field: ${key}`)
    }
    assert.equal((await adminCall('GET', '/admin/api/users?paged=1&limit=10.5&offset=Infinity')).status, 200)
    assert.equal((await adminCall('GET', '/admin/api/devices?paged=1&limit=10.5&offset=Infinity')).status, 200)
    assert.equal((await adminCall('GET', '/admin/api/usage/requests?limit=10.5')).status, 200)

    const devRows = await db.all('SELECT id, user_id FROM devices')
    const devForU2 = devRows.find(r => r.user_id === u2.id)
    const devForU3 = devRows.find(r => r.user_id === u3.id)
    await adminCall('POST', '/admin/api/devices/' + encodeURIComponent(devForU2.id) + '/revoke')
    await db.run('UPDATE devices SET last_seen_at = $1 WHERE id = $2', [Date.now() - 5 * 86_400_000, devForU3.id])
    const revokedPage = (await adminCall('GET', '/admin/api/devices?paged=1&state=revoked&includeSummary=1')).body
    assert.equal(revokedPage.total, 1)
    assert.equal(revokedPage.items[0].id, devForU2.id)
    assert.ok(revokedPage.rolloutSummary !== undefined)
    assert.equal(revokedPage.rolloutSummary.offline, 1)
    const offlinePage = (await adminCall('GET', '/admin/api/devices?paged=1&state=offline')).body
    assert.equal(offlinePage.total, 1)
    assert.equal(offlinePage.items[0].id, devForU3.id)
    const userPage = (await adminCall('GET', '/admin/api/devices?paged=1&userId=' + encodeURIComponent(u1.id))).body
    assert.equal(userPage.total, 1)
    assert.equal(userPage.items[0].user_id, u1.id)

    const jsonExp = await adminCall('GET', '/admin/api/audit/export?format=json')
    assert.equal(jsonExp.status, 200)
    assert.equal(jsonExp.text.includes('\n  '), false, 'audit JSON export must be compact')
    assert.equal(jsonExp.body.integrity.ok, true)
    assert.ok(jsonExp.body.count >= 1)
    const csvExp = await fetch(baseUrl + '/admin/api/audit/export?format=csv', { headers: { cookie: adminCookie } })
    assert.equal(csvExp.status, 200)
    const csvText = await csvExp.text()
    assert.ok(csvText.startsWith('\uFEFFseq,time,actor_type,actor_id,actor_name') || csvText.startsWith('seq,time,actor_type,actor_id,actor_name'))
    const latestAudit = (await adminCall('GET', '/admin/api/audit?action=audit.exported')).body
    assert.ok(latestAudit.length >= 2, 'audit.exported must be persisted before response completes')

    assert.ok(PROTOCOL_VERSION >= 13)
  })

  test('multi-instance HA: leader locks, stale temp pruning, cross-instance proof replay, atomic password lockout, and live cache/identity sync', async (t) => {
    const haDir = mkdtempSync(join(tmpdir(), 'dsmatrix-ha-guards-'))
    const haDbUrl = process.env.DSMATRIX_CHECK_HA_DATABASE_URL
      ? process.env.DSMATRIX_CHECK_HA_DATABASE_URL
      : process.env.DSMATRIX_CHECK_DATABASE_URL
        ? (() => {
          const parsed = new URL(process.env.DSMATRIX_CHECK_DATABASE_URL)
          parsed.pathname = '/check_scale_guards_ha'
          return parsed.toString()
        })()
        : 'sqlite:' + join(haDir, 'ha.sqlite')

    if (!process.env.DSMATRIX_CHECK_HA_DATABASE_URL && (haDbUrl.startsWith('postgres://') || haDbUrl.startsWith('postgresql://'))) {
      const pg = await import('pg')
      const adminUrl = new URL(haDbUrl)
      const targetDb = adminUrl.pathname.replace(/^\//, '')
      adminUrl.pathname = '/postgres'
      const adminClient = new pg.default.Client({ connectionString: adminUrl.toString() })
      await adminClient.connect()
      try {
        await adminClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [targetDb]).catch(() => undefined)
        await adminClient.query(`DROP DATABASE IF EXISTS "${targetDb}"`)
        await adminClient.query(`CREATE DATABASE "${targetDb}"`)
      } finally {
        await adminClient.end()
      }
    }

    const dbA = await openDb(haDbUrl)
    // On SQLite inside one single-threaded Node process, two DatabaseSync handles would deadlock
    // synchronous busy_timeout; share the handle with a non-closing proxy while PG opens two real pools.
    const dbB = haDbUrl.startsWith('sqlite:')
      ? { ...dbA, close: () => Promise.resolve() }
      : await openDb(haDbUrl)
    await migrate(dbA)
    const makeCfg = () => loadConfig({
      DATABASE_URL: haDbUrl,
      DSMATRIX_SERVER_SECRET: secret,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_GATEWAY: 'direct',
      DSMATRIX_TENANT_ID: 'ha-org',
      DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
      DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_BOOTSTRAP_TOKEN: bootstrapToken,
      DSMATRIX_PASSWORD_LOGIN: '1',
      DSMATRIX_KNOWLEDGE_DIR: join(haDir, 'kb'),
      DSMATRIX_CLIENT_RELEASES_DIR: join(haDir, 'releases'),
      DSMATRIX_RUNTIME_PACKS_DIR: join(haDir, 'runtime-packs'),
    })
    const cfgA = makeCfg()
    const cfgB = makeCfg()
    const appA = await createApp({ config: cfgA, db: dbA })
    const appB = await createApp({ config: cfgB, db: dbB })
    const baseA = await appA.listen()
    const baseB = await appB.listen()
    cfgA.publicUrl = baseA
    cfgB.publicUrl = baseB

    let releaseFirst
    t.after(async () => {
      releaseFirst?.()
      await appA.close().catch(() => undefined)
      await appB.close().catch(() => undefined)
      rmSync(haDir, { recursive: true, force: true })
    })

    // 1. Non-blocking leader lock: cross-connection on PG, in-process mutex on SQLite
    const lockKey = leaderLockId('ha-org', 'unit-test-lock')
    const peerLockDb = dbA.engine === 'postgres' ? dbB : dbA
    const firstEntered = new Promise(resolve => {
      void dbA.withLeaderLock(lockKey, async () => {
        resolve(true)
        await new Promise(done => { releaseFirst = done })
      })
    })
    await firstEntered
    let secondRan = false
    const secondAcquired = await peerLockDb.withLeaderLock(lockKey, async () => { secondRan = true })
    assert.equal(secondAcquired, false, 'second worker must skip when leader lock is held')
    assert.equal(secondRan, false)
    releaseFirst()
    releaseFirst = undefined
    let reacquired = false
    for (let i = 0; i < 20; i += 1) {
      if (await peerLockDb.withLeaderLock(lockKey, async () => { reacquired = true })) break
      await new Promise(r => setTimeout(r, 25))
    }
    assert.equal(reacquired, true, 'leader lock must be releasable and re-acquirable')

    // 2. pruneStaleTempFiles preserves active (< 1h) temp files and deletes stale (> 1h) ones
    const tmpUploadDir = join(haDir, 'shared-tmp')
    mkdirSync(tmpUploadDir, { recursive: true })
    const freshTmp = join(tmpUploadDir, '.tmp-active.bin')
    const staleTmp = join(tmpUploadDir, '.tmp-stale.bin')
    const realFile = join(tmpUploadDir, 'artifact.bin')
    writeFileSync(freshTmp, 'in-progress')
    writeFileSync(staleTmp, 'interrupted')
    writeFileSync(realFile, 'committed')
    const oldTime = new Date(Date.now() - 2 * 3_600_000)
    utimesSync(staleTmp, oldTime, oldTime)
    const staleDir = join(tmpUploadDir, '.tmp-stale-dir')
    mkdirSync(staleDir, { recursive: true })
    utimesSync(staleDir, oldTime, oldTime)
    const pruned = await pruneStaleTempFiles(tmpUploadDir, 3_600_000, Date.now())
    assert.equal(pruned, 1)
    assert.equal(existsSync(freshTmp), true, 'fresh .tmp-* upload must not be deleted')
    assert.equal(existsSync(staleTmp), false, 'stale .tmp-* upload must be removed')
    assert.equal(existsSync(staleDir), true, 'stale .tmp-* directory must not be removed')
    assert.equal(existsSync(realFile), true, 'committed artifact must not be touched')

    // Bootstrap admin & create user
    const bootRes = await fetch(baseA + '/admin/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: bootstrapToken }),
    })
    assert.equal(bootRes.status, 200)
    const cookieA = bootRes.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
    const adminCallA = async (method, path, body) => {
      const res = await fetch(baseA + path, {
        method,
        headers: { cookie: cookieA, origin: baseA, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() }
    }
    const uRes = await adminCallA('POST', '/admin/api/users', { name: 'HA Member', email: 'member@ha.example', role: 'member' })
    assert.equal(uRes.status, 200)
    const memberId = uRes.body.id

    // 3. Atomic password failure lockout across concurrent calls + expired lockout reset
    const baseNow = Date.now()
    const results = await Promise.all([
      appA.store.recordPasswordFailure(memberId, baseNow),
      appB.store.recordPasswordFailure(memberId, baseNow),
      appA.store.recordPasswordFailure(memberId, baseNow),
      appB.store.recordPasswordFailure(memberId, baseNow),
      appA.store.recordPasswordFailure(memberId, baseNow),
      appB.store.recordPasswordFailure(memberId, baseNow),
    ])
    const newlyLockedCount = results.filter(r => r.newlyLocked).length
    assert.equal(newlyLockedCount, 1, 'exactly one concurrent failure should transition account to locked')
    const afterLock = await appA.store.userAuthRecord(memberId)
    assert.equal(afterLock.failed_login_attempts, 5)
    assert.ok(afterLock.locked_until !== null && afterLock.locked_until > baseNow)
    const clearWhileLocked = await appB.store.clearPasswordFailuresIfUnlocked(memberId, baseNow + 1000)
    assert.equal(clearWhileLocked.ok, false, 'concurrent success unlock must refuse while locked')
    const afterExpiry = await appB.store.recordPasswordFailure(memberId, afterLock.locked_until + 1000)
    assert.equal(afterExpiry.attempts, 1, 'expired lockout resets failure count to 1')
    assert.equal(afterExpiry.lockedUntil, null)

    // 4. Cross-instance device proof replay protection
    const enrollDoc = (await adminCallA('GET', '/admin/api/enrollment')).body
    const devSession = await enrollViaDevLogin(baseA, enrollDoc, 'member@ha.example', join(haDir, 'dev-ha'))
    const { createPrivateKey } = await import('node:crypto')
    const devFile = JSON.parse(readFileSync(join(haDir, 'dev-ha', 'device.json'), 'utf8'))
    const devPriv = createPrivateKey(devFile.privateKey)
    const tokRefresh = JSON.parse(readFileSync(join(haDir, 'dev-ha', 'session.json'), 'utf8')).sealed
    const tokRes = await fetch(baseA + API.token, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokRefresh, client_id: 'dsmatrix' }),
    })
    assert.equal(tokRes.status, 200)
    const accessTok = (await tokRes.json()).access_token
    const devRow = await dbA.get('SELECT id FROM devices WHERE tenant_id = $1 AND user_id = $2', ['ha-org', memberId])
    const replayProof = createDeviceProof(devPriv, 'GET', API.account, Date.now(), '')
    const reqHeaders = {
      authorization: 'Bearer ' + accessTok,
      [DEVICE_ID_HEADER]: devRow.id,
      [DEVICE_PROOF_HEADER]: replayProof,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    }
    const firstCall = await fetch(baseA + API.account, { headers: reqHeaders })
    assert.equal(firstCall.status, 200)
    const replayCall = await fetch(baseB + API.account, { headers: reqHeaders })
    assert.equal(replayCall.status, 401, 'proof accepted on replica A must be rejected on replica B')
    assert.equal((await replayCall.json()).error, 'replayed_device_proof')

    // M7-1: Non-canonical Base64 proof variants (stripped '=' padding or tweaked trailing pad bits) must be rejected.
    const proofSegments = replayProof.split('.')
    const unpaddedProof = `${proofSegments[0]}.${proofSegments[1]}.${proofSegments[2].replace(/=+$/, '')}`
    const unpaddedRes = await fetch(baseB + API.account, {
      headers: { ...reqHeaders, [DEVICE_PROOF_HEADER]: unpaddedProof },
    })
    assert.equal(unpaddedRes.status, 401, 'unpadded Base64 variant of used proof must be rejected')
    const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const sigStr = proofSegments[2]
    const char86Idx = b64Alphabet.indexOf(sigStr[85])
    const tweakedSig = sigStr.slice(0, 85) + b64Alphabet[char86Idx ^ 1] + sigStr.slice(86)
    const tweakedProof = `${proofSegments[0]}.${proofSegments[1]}.${tweakedSig}`
    const tweakedRes = await fetch(baseB + API.account, {
      headers: { ...reqHeaders, [DEVICE_PROOF_HEADER]: tweakedProof },
    })
    assert.equal(tweakedRes.status, 401, 'non-zero trailing pad bits variant of used proof must be rejected')

    // M7-2: Stale config_revision detection via invalidateTenantCacheIfStale must invalidate compose cache & sub-caches.
    const memberPerson = await appB.store.user(memberId)
    const preState = await appB.composer.compose(memberPerson, undefined, { mcp: true, branding: true, securityPolicy: true })
    const pCreated = await adminCallA('POST', '/admin/api/profiles', {
      name: 'HA-Cache-Profile',
      spec: { updates: { autoCheck: false } },
    })
    assert.equal(pCreated.status, 200)
    const bCreated = await adminCallA('POST', '/admin/api/bindings', {
      profileId: pCreated.body.id, targetType: 'tenant',
    })
    assert.equal(bCreated.status, 200)
    const latestTenantA = await appA.store.tenant()
    appB.store.invalidateTenantCacheIfStale(latestTenantA.config_revision, latestTenantA.kb_revision)
    const postState = await appB.composer.compose(memberPerson, undefined, { mcp: true, branding: true, securityPolicy: true })
    assert.equal(postState.revision, latestTenantA.config_revision)
    assert.equal(postState.updates?.autoCheck, false, 'replica B compose cache must pick up newly bound profile after stale revision invalidation')
    assert.notEqual(postState.revision, preState.revision)
    void devSession

    // 5. Cross-instance PG cache invalidation (metering quotas) + live identity hot-reload
    if (dbA.engine === 'postgres') {
      // Prime appB quota cache
      const beforeQuotas = await appB.metering.quotas()
      assert.equal(beforeQuotas.length, 0)
      const qCreated = await adminCallA('POST', '/admin/api/quotas', {
        targetType: 'llm', scopeType: 'tenant', period: 'day', metric: 'requests', amount: 100, action: 'block',
      })
      assert.equal(qCreated.status, 200)
      let syncedQuotas = []
      for (let i = 0; i < 40; i += 1) {
        syncedQuotas = await appB.metering.quotas()
        if (syncedQuotas.length === 1) break
        await new Promise(r => setTimeout(r, 25))
      }
      assert.equal(syncedQuotas.length, 1, 'quota creation on replica A must invalidate replica B cache via pg_notify')

      // Save OIDC identity config on replica A -> replica B discovery advertises oidc without restart
      const oidcSave = await adminCallA('PUT', '/admin/api/identity/oidc', {
        issuer: 'https://idp.ha.example',
        clientId: 'dsmatrix-ha',
        clientSecret: 'ha-secret',
        label: 'HA SSO',
      })
      assert.equal(oidcSave.status, 200)
      let hasOidc = false
      for (let i = 0; i < 40; i += 1) {
        const disc = await (await fetch(baseB + API.discovery)).json()
        if (Array.isArray(disc.signIn) && disc.signIn.some(m => m.id === 'oidc')) {
          hasOidc = true
          break
        }
        await new Promise(r => setTimeout(r, 25))
      }
      assert.equal(hasOidc, true, 'OIDC update on replica A must hot-reload replica B via pg_notify')
    }
  })
})
