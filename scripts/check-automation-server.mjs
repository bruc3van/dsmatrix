/**
 * Dual-engine (SQLite / PostgreSQL via DSMATRIX_CHECK_DATABASE_URL) integration
 * suite for Phase 1 automation control plane:
 * - PROTOCOL_VERSION 14 + Migration 36 schema
 * - Service account isolation across users/OIDC/passwords/market/KB/quotas/org-picker
 * - Attributes user.account_kind/user.owner_id + save-time user.email MCP guard
 * - Department-scoped runner pools + Ed25519 request proof replay protection
 * - LIMIT 10 candidate polling + parent job max_concurrency + overlap_policy
 * - Side-effect-free composeForRun intersections + run-scoped LLM/MCP/KB/Skill gateways
 * - Quota fallback outside run allowlist returns 429 quota_exceeded
 * - Idempotent task_run_events (ledger seq >= 0, ops format_version=0 seq >= 1)
 * - Artifact CAS GC 1-hour grace window + knowledge base archive permission recheck
 * - Orthogonal completion status (timedOut: true beats exitCode: 0)
 * - Owner offboard cascade + three-admin role read/write boundaries
 */

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  API,
  createDeviceProof,
  DEVICE_ID_HEADER,
  DEVICE_PROOF_HEADER,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  RUNNER_ID_HEADER,
  RUNNER_LEASE_HEADER,
  RUNNER_PROOF_HEADER,
} from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { putArtifactBlobFromBuffer, runAutomationRetention } from '../apps/server/src/artifacts.ts'
import { computeNextRunAt, validateScheduleExpr } from '../apps/server/src/automation-store.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'

async function reqJson(base, method, path, body, headers = {}) {
  const rawBody = body === undefined ? '' : JSON.stringify(body)
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: rawBody } : {}),
  })
  const text = await res.text()
  let json = null
  try { json = text === '' ? null : JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text, setCookie: res.headers.getSetCookie?.() ?? [] }
}

function signedRunnerHeaders(runnerId, privateKey, method, pathWithQuery, rawBody = '', leaseToken) {
  const proof = createDeviceProof(privateKey, method, pathWithQuery, Date.now(), rawBody)
  return {
    [RUNNER_ID_HEADER]: runnerId,
    [RUNNER_PROOF_HEADER]: proof,
    ...(leaseToken !== undefined ? { [RUNNER_LEASE_HEADER]: leaseToken } : {}),
  }
}

async function startFakeLlmUpstream() {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        model: parsed.model ?? 'model-a',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

describe('automation server (phase 1)', () => {
  test('enforces service account isolation, runner scoping, run-scoped gateways, idempotency, GC and offboard cascade', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-auto-srv-'))
    const pgUrl = process.env.DSMATRIX_CHECK_DATABASE_URL
    const databaseUrl = pgUrl && pgUrl.trim() !== '' ? pgUrl.trim() : 'sqlite:' + join(work, 'server.sqlite')
    const upstream = await startFakeLlmUpstream()
    let db
    let app

    try {
      const cfg = loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
        DSMATRIX_SERVER_SECRET: 's'.repeat(48),
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_TENANT_ID: 'dsmatrix-test',
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_GATEWAY: 'direct',
        DSMATRIX_UPSTREAM_URL: upstream.url,
        DSMATRIX_UPSTREAM_KEY: 'fake-upstream-key',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-auto-test',
        DSMATRIX_DEV_LOGIN: '1',
        DSMATRIX_KNOWLEDGE_DIR: join(work, 'kb-blobs'),
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifact-blobs'),
        DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
        DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
      })
      db = await openDb(databaseUrl)
      app = await createApp({ config: cfg, db })
      const base = await app.listen()
      cfg.publicUrl = base

      // Bootstrap admin session.
      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-auto-test' })
      assert.equal(boot.status, 200)
      const adminCookie = boot.setCookie.map(c => c.split(';')[0]).join('; ')
      const adminHdr = { cookie: adminCookie }

      // Verify protocol version >= 14 (exact version guarded by check-protocol.mjs).
      const me = await reqJson(base, 'GET', '/admin/api/me', undefined, adminHdr)
      assert.equal(me.status, 200)
      assert.equal(me.json.protocolVersion, PROTOCOL_VERSION)
      assert.ok(PROTOCOL_VERSION >= 14)

      // Seed departments (Finance & Engineering), human owner, models.
      const depFin = (await reqJson(base, 'POST', '/admin/api/departments', { name: '财务部' }, adminHdr)).json
      const depEng = (await reqJson(base, 'POST', '/admin/api/departments', { name: '研发部' }, adminHdr)).json
      const owner = (await reqJson(base, 'POST', '/admin/api/users', {
        name: '王明', email: 'wangming@dsmatrix.example', role: 'member', departmentId: depFin.id,
        attributes: { employee_id: 'E100' },
      }, adminHdr)).json

      await reqJson(base, 'PUT', '/admin/api/catalog/models/model-a', {
        name: 'Model A', upstreamId: 'default', upstreamModel: 'model-a', enabled: true, inputPrice: 1, outputPrice: 2,
      }, adminHdr)
      await reqJson(base, 'PUT', '/admin/api/catalog/models/model-b', {
        name: 'Model B', upstreamId: 'default', upstreamModel: 'model-b', enabled: true, inputPrice: 1, outputPrice: 2,
      }, adminHdr)

      // Create service account under Finance with same employee_id attribute (must not collide with human OIDC lookup).
      const svcRes = await reqJson(base, 'POST', '/admin/api/service-accounts', {
        name: '财务月结机器人', ownerUserId: owner.id, departmentId: depFin.id,
        attributes: { employee_id: 'E100', system_code: 'FIN-BOT' },
      }, adminHdr)
      assert.equal(svcRes.status, 201)
      const svc = svcRes.json
      assert.equal(svc.account_kind, 'service')
      assert.equal(svc.email, null)
      assert.equal(svc.role, 'member')

      // Service account must be excluded from /admin/api/users and blocked on single-user write endpoints.
      const usersList = (await reqJson(base, 'GET', '/admin/api/users', undefined, adminHdr)).json
      assert.equal(usersList.some(u => u.id === svc.id), false, 'service account hidden from /admin/api/users')
      const patchSvcAsUser = await reqJson(base, 'PATCH', `/admin/api/users/${svc.id}`, { name: 'bad' }, adminHdr)
      assert.equal(patchSvcAsUser.status, 400)
      assert.equal(patchSvcAsUser.json.error, 'service_account_operation_forbidden')

      // store.userByAttribute must ignore service accounts.
      const attrMatch = await app.store.userByAttribute('employee_id', 'E100')
      assert.equal(attrMatch.ambiguous, false)
      assert.equal(attrMatch.match?.id, owner.id)

      // Seed KB spaces (allowed vs forbidden).
      const spAllowed = (await reqJson(base, 'POST', '/admin/api/kb/spaces', { name: '财务规范', slug: 'fin-docs' }, adminHdr)).json
      const spOther = (await reqJson(base, 'POST', '/admin/api/kb/spaces', { name: '全员公开', slug: 'public-all' }, adminHdr)).json
      const p1 = await reqJson(base, 'PUT', `/admin/api/kb/spaces/${spOther.id}/permissions`, {
        permissions: [{ targetType: 'tenant', targetId: 'dsmatrix-test', permission: 'read' }],
      }, adminHdr)
      assert.equal(p1.status, 200)
      const p2 = await reqJson(base, 'PUT', `/admin/api/kb/spaces/${spAllowed.id}/permissions`, {
        permissions: [{ targetType: 'user', targetId: svc.id, permission: 'read' }, { targetType: 'user', targetId: owner.id, permission: 'maintain' }],
      }, adminHdr)
      assert.equal(p2.status, 200)

      // Service account must NOT inherit tenant-wide KB space.
      const svcSpaces = await app.store.user(svc.id).then(u => u)
      const orgPicker = (await reqJson(base, 'GET', '/admin/api/kb/org-picker', undefined, adminHdr)).json
      assert.equal(orgPicker.users.some(u => u.id === svc.id), false)
      assert.equal(orgPicker.serviceAccounts.some(u => u.id === svc.id), true)

      // Seed a proxied MCP with required user.email identity header and verify save-time block.
      const emailMcp = await reqJson(base, 'PUT', '/admin/api/mcps/email-mcp', {
        title: '需要邮箱MCP', distribution: 'optional', proxy: true,
        config: { name: 'email-mcp', transport: 'streamable-http', url: 'https://mcp.example.invalid/mcp', enabled: true },
        identityHeaders: [{ header: 'X-User-Email', value: '{{user.email}}', required: true }],
      }, adminHdr)
      assert.equal(emailMcp.status, 200)

      // Create profile with both model-a & model-b and allowed skill + bind to service account.
      await reqJson(base, 'PUT', '/admin/api/skills/fin-report', {
        title: '财务报表', distribution: 'everyone',
        files: { 'SKILL.md': '---\nname: fin-report\n---\n\n# 财务报表\n' },
      }, adminHdr)
      const prof = (await reqJson(base, 'POST', '/admin/api/profiles', {
        name: '财务机器人场景包',
        spec: {
          models: {
            providers: {
              gw: {
                api: 'openai-completions',
                baseURL: `${base}/llm/v1`,
                credential: 'DSMATRIX_ORG_GATEWAY_KEY',
                models: [{ id: 'model-a' }, { id: 'model-b' }],
              },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
          skillLibrary: ['fin-report'],
        },
      }, adminHdr)).json
      await reqJson(base, 'POST', '/admin/api/bindings', {
        profileId: prof.id, targetType: 'user', targetId: svc.id,
      }, adminHdr)

      // Schedule save referencing email-mcp for service account must be rejected.
      const badJob = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '阻断任务', ownerUserId: svc.id, prompt: 'test',
        scheduleKind: 'cron', scheduleExpr: '0 9 * * *', timeZone: 'Asia/Shanghai',
        allowedMcpIds: ['email-mcp'],
      }, adminHdr)
      assert.equal(badJob.status, 400)
      assert.equal(badJob.json.error, 'service_account_email_header_incompatible')

      // Binding a profile containing email-mcp to service account must be rejected.
      const badProf = (await reqJson(base, 'POST', '/admin/api/profiles', {
        name: '带邮箱MCP场景包',
        spec: { mcpLibrary: ['email-mcp'] },
      }, adminHdr)).json
      const badBind = await reqJson(base, 'POST', '/admin/api/bindings', {
        profileId: badProf.id, targetType: 'user', targetId: svc.id,
      }, adminHdr)
      assert.equal(badBind.status, 400)
      assert.equal(badBind.json.error, 'service_account_email_header_incompatible')

      // Create valid scheduled job narrowed strictly to model-a + spAllowed.
      const jobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '财务日报', ownerUserId: svc.id, prompt: '生成财务日报',
        scheduleKind: 'cron', scheduleExpr: '*/5 * * * *', timeZone: 'Asia/Shanghai',
        runnerLabels: ['linux'],
        allowedModels: ['model-a'], defaultModel: 'model-a',
        allowedMcpIds: [],
        allowedSkillIds: ['fin-report'],
        allowedKbSpaceIds: [spAllowed.id, spOther.id],
        maxConcurrency: 1, overlapPolicy: 'skip', maxAttempts: 1, timeoutSeconds: 300,
        permissionMode: 'workspace-write', securityProfile: 'strict',
        enabled: true,
      }, adminHdr)
      assert.equal(jobRes.status, 201)
      const job = jobRes.json

      // Trigger two manual runs to verify max_concurrency gating & queue diagnostics.
      const trig1 = (await reqJson(base, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      const trig2 = (await reqJson(base, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      assert.ok(trig1.id && trig2.id)
      assert.equal(trig1.queueDiagnostic?.code, 'no_registered_runners', 'trigger before any runner registered must diagnose no_registered_runners')

      // Schedule preview endpoint returns next 3 runs, runner dispatch diagnostic, and archive maintain permission check.
      const prevNoRunner = await reqJson(base, 'POST', '/admin/api/schedules/preview', {
        scheduleKind: 'cron',
        scheduleExpr: '*/5 * * * *',
        timeZone: 'Asia/Shanghai',
        ownerUserId: svc.id,
        runnerLabels: ['linux'],
        archiveKbSpaceId: spOther.id,
      }, adminHdr)
      assert.equal(prevNoRunner.status, 200)
      assert.equal(prevNoRunner.json.valid, true)
      assert.equal(prevNoRunner.json.nextRuns.length, 3, 'cron preview must compute next 3 runs')
      assert.equal(prevNoRunner.json.dispatch?.code, 'no_registered_runners')
      assert.equal(prevNoRunner.json.archivePermissionOk, false, 'service account without maintain permission on spOther must fail archive check')

      // Invalid cron preview returns valid=false; non-service account summary returns 404.
      const prevInvalid = await reqJson(base, 'POST', '/admin/api/schedules/preview', {
        scheduleKind: 'cron',
        scheduleExpr: 'invalid-cron-expr',
        timeZone: 'Asia/Shanghai',
      }, adminHdr)
      assert.equal(prevInvalid.status, 200)
      assert.equal(prevInvalid.json.valid, false, 'invalid cron preview must return valid=false')
      const nonSvcSummary = await reqJson(base, 'GET', `/admin/api/service-accounts/${owner.id}/summary`, undefined, adminHdr)
      assert.equal(nonSvcSummary.status, 404, 'human user must return 404 on service-account summary endpoint')

      // Service account summary endpoint exposes effective profiles, capabilities, KB spaces, jobs, and runner dispatch.
      const svcSummaryBefore = await reqJson(base, 'GET', `/admin/api/service-accounts/${svc.id}/summary`, undefined, adminHdr)
      assert.equal(svcSummaryBefore.status, 200)
      assert.equal(svcSummaryBefore.json.account?.id, svc.id)
      assert.ok(Array.isArray(svcSummaryBefore.json.capabilities?.models) && svcSummaryBefore.json.capabilities.models.includes('model-a'))
      assert.ok(svcSummaryBefore.json.jobs?.some((j) => j.id === job.id))
      assert.equal(svcSummaryBefore.json.dispatch?.code, 'no_registered_runners')

      // Register Engineering runner (must NOT lease Finance task) and verify department mismatch diagnostic.
      const engTok = (await reqJson(base, 'POST', '/admin/api/runners/tokens', {
        name: '研发私有令牌', departmentId: depEng.id, labels: ['linux'], maxUses: 1,
      }, adminHdr)).json
      const engKey = generateKeyPairSync('ed25519')
      const engReg = await reqJson(base, 'POST', API.runnerRegister, {
        token: engTok.token, name: 'eng-runner', labels: ['linux'],
        publicKey: engKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      })
      assert.equal(engReg.status, 201)
      const engPollBody = JSON.stringify({ version: '1.0.0', availableSlots: 1 })
      const engPoll = await reqJson(base, 'POST', API.runnerPoll, JSON.parse(engPollBody),
        signedRunnerHeaders(engReg.json.runnerId, engKey.privateKey, 'POST', API.runnerPoll, engPollBody))
      assert.equal(engPoll.status, 200)
      assert.equal(engPoll.json.run, null, 'engineering runner cannot lease finance task')
      const diagDeptRes = await reqJson(base, 'GET', `/admin/api/runs/${trig1.id}`, undefined, adminHdr)
      assert.equal(diagDeptRes.status, 200)
      assert.equal(diagDeptRes.json.run?.queueDiagnostic?.code, 'no_matching_department_runner', 'queued finance run with only online eng runner must diagnose no_matching_department_runner')

      // Register Finance runner and verify label mismatch diagnostic + ready state + runners online count.
      const finTok = (await reqJson(base, 'POST', '/admin/api/runners/tokens', {
        name: '财务私有令牌', departmentId: depFin.id, labels: ['linux'], maxUses: 1,
      }, adminHdr)).json
      const finKey = generateKeyPairSync('ed25519')
      const finReg = await reqJson(base, 'POST', API.runnerRegister, {
        token: finTok.token, name: 'fin-runner', labels: ['linux'], maxConcurrency: 2,
        publicKey: finKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      })
      assert.equal(finReg.status, 201)
      const finId = finReg.json.runnerId
      // Before leasing, verify ready diagnostic on preview once finance runner is online.
      const finWarmupBody = JSON.stringify({ version: '1.0.0', availableSlots: 0 })
      const finWarmup = await reqJson(base, 'POST', API.runnerPoll, JSON.parse(finWarmupBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', API.runnerPoll, finWarmupBody))
      assert.equal(finWarmup.status, 200)
      const prevReady = await reqJson(base, 'POST', '/admin/api/schedules/preview', {
        scheduleKind: 'cron',
        scheduleExpr: '*/5 * * * *',
        timeZone: 'Asia/Shanghai',
        ownerUserId: svc.id,
        runnerLabels: ['linux'],
      }, adminHdr)
      assert.equal(prevReady.status, 200)
      assert.equal(prevReady.json.dispatch?.code, 'ready', 'online matching runner must diagnose ready')

      const pollBody = JSON.stringify({ version: '1.0.0', availableSlots: 1, skillBlobs: true })
      const leaseRes = await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', API.runnerPoll, pollBody))
      assert.equal(leaseRes.status, 200)
      const leased = leaseRes.json.run
      assert.ok(leased, 'finance runner should lease run #1')
      assert.ok(leased.runId === trig1.id || leased.runId === trig2.id)
      const otherRunId = leased.runId === trig1.id ? trig2.id : trig1.id
      assert.ok(leased.gatewayKey.startsWith('sk-dsmatrix-'))
      assert.ok(leased.kbRunToken?.startsWith('kb-dsmatrix-run-'))
      assert.ok(svcSpaces !== undefined)

      // While run #1 is active on a 2-slot runner and job max_concurrency=1, run #2 must diagnose job_concurrency_full.
      const diagJobConc = await reqJson(base, 'GET', `/admin/api/runs/${otherRunId}`, undefined, adminHdr)
      assert.equal(diagJobConc.status, 200)
      assert.equal(diagJobConc.json.run?.queueDiagnostic?.code, 'job_concurrency_full', 'second queued run of max_concurrency=1 job must diagnose job_concurrency_full')

      const prevLabelMiss = await reqJson(base, 'POST', '/admin/api/schedules/preview', {
        scheduleKind: 'cron',
        scheduleExpr: '*/5 * * * *',
        timeZone: 'Asia/Shanghai',
        ownerUserId: svc.id,
        runnerLabels: ['linux', 'gpu'],
      }, adminHdr)
      assert.equal(prevLabelMiss.status, 200)
      assert.equal(prevLabelMiss.json.dispatch?.code, 'no_matching_label_runner')
      assert.deepEqual(prevLabelMiss.json.dispatch?.missingLabels, ['gpu'])

      const runnersAdmin = await reqJson(base, 'GET', '/admin/api/runners', undefined, adminHdr)
      assert.equal(runnersAdmin.status, 200)
      assert.ok(runnersAdmin.json.onlineCount >= 2, 'runners API must report onlineCount >= 2')
      assert.equal(runnersAdmin.json.runners.find((r) => r.id === finId)?.online, true)

      // max_concurrency=1 prevents leasing run #2 while run #1 is active.
      const lease2 = await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', API.runnerPoll, pollBody))
      assert.equal(lease2.json.run, null, 'max_concurrency=1 blocks second concurrent run')

      // Replayed runner proof must be rejected.
      const replayHdr = signedRunnerHeaders(finId, finKey.privateKey, 'POST', API.runnerPoll, pollBody)
      assert.equal((await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody), replayHdr)).status, 200)
      assert.equal((await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody), replayHdr)).status, 401)

      // Verify run-scoped LLM gateway: model-a allowed, model-b blocked.
      const okLlm = await reqJson(base, 'POST', '/llm/v1/chat/completions',
        { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] },
        { authorization: 'Bearer ' + leased.gatewayKey })
      assert.equal(okLlm.status, 200)
      const badLlm = await reqJson(base, 'POST', '/llm/v1/chat/completions',
        { model: 'model-b', messages: [{ role: 'user', content: 'hi' }] },
        { authorization: 'Bearer ' + leased.gatewayKey })
      assert.equal(badLlm.status, 400)
      assert.equal(badLlm.json.error.code, 'model_not_allowed')

      // Verify quota fallback to model-b (outside run allowlist) returns 429 quota_exceeded.
      const quotaRes = await reqJson(base, 'POST', '/admin/api/quotas', {
        targetType: 'llm', scopeType: 'user', scopeId: svc.id,
        period: 'day', metric: 'requests', amount: 1, action: 'fallback', fallbackModel: 'model-b',
      }, adminHdr)
      assert.equal(quotaRes.status, 200)
      await app.metering.flush()
      const fallbackBlocked = await reqJson(base, 'POST', '/llm/v1/chat/completions',
        { model: 'model-a', messages: [{ role: 'user', content: 'hi again' }] },
        { authorization: 'Bearer ' + leased.gatewayKey })
      assert.equal(fallbackBlocked.status, 429)
      assert.equal(fallbackBlocked.json.error.code, 'quota_exceeded')

      // Verify run-scoped KB token: allowed space readable, tenant space denied, writes forbidden.
      const kbSpacesRes = await reqJson(base, 'GET', API.knowledgeSpaces, undefined,
        { authorization: 'Bearer ' + leased.kbRunToken })
      assert.equal(kbSpacesRes.status, 200)
      assert.deepEqual(kbSpacesRes.json.spaces.map(s => s.id), [spAllowed.id])
      const kbDenied = await reqJson(base, 'GET', `${API.knowledgeSpaces}/${spOther.id}/manifest`, undefined,
        { authorization: 'Bearer ' + leased.kbRunToken })
      assert.equal(kbDenied.status, 403)
      const kbWriteDenied = await reqJson(base, 'PUT', `${API.knowledgeSpaces}/${spAllowed.id}/subscription`, {},
        { authorization: 'Bearer ' + leased.kbRunToken })
      assert.equal(kbWriteDenied.status, 403)
      assert.equal(kbWriteDenied.json.error, 'kb_run_read_only')

      // Verify skill bundle download works via both run-scoped gateway key and Runner Proof + Lease.
      const skillDigest = leased.signedDesiredState.payload.skills?.[0]?.bundle?.sha256
      assert.ok(skillDigest, 'skill bundle digest must be present')
      const skillRes = await reqJson(base, 'GET', `${API.skillBundles}/${skillDigest}`, undefined,
        { authorization: 'Bearer ' + leased.gatewayKey })
      assert.equal(skillRes.status, 200)
      assert.equal(skillRes.json.sha256, skillDigest)
      const skillProofPath = `${API.skillBundles}/${skillDigest}`
      const skillProofRes = await reqJson(base, 'GET', skillProofPath, undefined,
        signedRunnerHeaders(finId, finKey.privateKey, 'GET', skillProofPath, '', leased.leaseToken))
      assert.equal(skillProofRes.status, 200)
      assert.equal(skillProofRes.json.sha256, skillDigest)

      // Verify artifact streaming upload enforces SHA-256 verification, query relPath, and secadmin 403 isolation.
      const artContent = Buffer.from('quarterly report payload\n', 'utf8')
      const artSha = createHash('sha256').update(artContent).digest('hex')
      const badSha = '0'.repeat(64)
      const artPath = `${API.runnerRuns}/${leased.runId}/artifacts?relPath=${encodeURIComponent('reports/q1.txt')}`
      const badArtUpload = await fetch(base + artPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-dsmatrix-content-sha256': badSha,
          ...signedRunnerHeaders(finId, finKey.privateKey, 'POST', artPath, badSha, leased.leaseToken),
        },
        body: artContent,
      })
      assert.equal(badArtUpload.status, 400, 'mismatched artifact SHA-256 must be rejected')
      const okArtUpload = await fetch(base + artPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-dsmatrix-content-sha256': artSha,
          ...signedRunnerHeaders(finId, finKey.privateKey, 'POST', artPath, artSha, leased.leaseToken),
        },
        body: artContent,
      })
      assert.equal(okArtUpload.status, 201)
      const uploadedArt = await okArtUpload.json()
      assert.equal(uploadedArt.mimeType, 'text/plain; charset=utf-8', 'generic octet-stream falls back to extension inference')

      // Overwriting the same relPath updates cleanly.
      const artContent2 = Buffer.from('quarterly report payload v2\n', 'utf8')
      const artSha2 = createHash('sha256').update(artContent2).digest('hex')
      const overwriteUpload = await fetch(base + artPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-dsmatrix-content-sha256': artSha2,
          ...signedRunnerHeaders(finId, finKey.privateKey, 'POST', artPath, artSha2, leased.leaseToken),
        },
        body: artContent2,
      })
      assert.equal(overwriteUpload.status, 201)

      // Verify /v1/knowledge/search pushes allowedSpaceIds down to SQL.
      const kbSearch = await reqJson(base, 'GET', `${API.knowledgeSearch}?q=test`, undefined,
        { authorization: 'Bearer ' + leased.kbRunToken })
      assert.equal(kbSearch.status, 200)
      assert.equal(kbSearch.json.results.every(hit => hit.spaceId === spAllowed.id), true)

      // Verify sub-department service account is blocked when parent department binds an email-MCP profile via PUT /admin/api/bindings.
      const depFinSub = (await reqJson(base, 'POST', '/admin/api/departments', { name: '核算组', parentId: depFin.id }, adminHdr)).json
      const subSvc = (await reqJson(base, 'POST', '/admin/api/service-accounts', {
        name: '核算子部门机器人', ownerUserId: owner.id, departmentId: depFinSub.id,
      }, adminHdr)).json
      assert.ok(subSvc.id)
      const curBindings = (await reqJson(base, 'GET', '/admin/api/bindings', undefined, adminHdr)).json
      const badBulkBind = await reqJson(base, 'PUT', '/admin/api/bindings', {
        profileId: badProf.id,
        targets: [{ type: 'department', id: depFin.id }],
        baseIds: curBindings.filter(b => b.profile_id === badProf.id).map(b => b.id),
      }, adminHdr)
      assert.equal(badBulkBind.status, 400)
      assert.equal(badBulkBind.json.error, 'service_account_email_header_incompatible')

      // Verify schedule expressions across all 7 kinds (leap year Feb 29, 5-7 dow, invalid Feb 30, daily/weekly/every/after/rrule).
      assert.throws(() => validateScheduleExpr('cron', '0 9 30 2 *', 'UTC'), /invalid_schedule_expr|never occurs/)
      const leapNext = computeNextRunAt('cron', '0 9 29 2 *', 'UTC', Date.parse('2025-03-01T00:00:00Z'))
      assert.equal(leapNext, Date.parse('2028-02-29T09:00:00Z'))
      const sunNext = computeNextRunAt('cron', '0 9 * * 5-7', 'UTC', Date.parse('2026-01-03T10:00:00Z'))
      assert.equal(sunNext, Date.parse('2026-01-04T09:00:00Z'))
      const dailyNext = computeNextRunAt('daily', '09:00', 'UTC', Date.parse('2026-01-01T08:00:00Z'))
      assert.equal(dailyNext, Date.parse('2026-01-01T09:00:00Z'))
      const weeklyNext = computeNextRunAt('weekly', 'MON,WED 09:00', 'UTC', Date.parse('2026-01-04T00:00:00Z'))
      assert.equal(weeklyNext, Date.parse('2026-01-05T09:00:00Z'))
      const everyNext = computeNextRunAt('every', '15m', 'UTC', 1_000_000)
      assert.equal(everyNext, 1_900_000)
      const afterNext = computeNextRunAt('after', '10m', 'UTC', 1_000_000)
      assert.equal(afterNext, 1_600_000)
      const rruleNext = computeNextRunAt('rrule', 'FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9;BYMINUTE=0', 'UTC', Date.parse('2026-01-04T00:00:00Z'))
      assert.equal(rruleNext, Date.parse('2026-01-05T09:00:00Z'))

      // Verify strict profile forbids danger-full-access permission mode.
      const strictBadPerm = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '非法权限任务', ownerUserId: svc.id, prompt: 'test',
        scheduleKind: 'daily', scheduleExpr: '09:00', timeZone: 'Asia/Shanghai',
        securityProfile: 'strict', permissionMode: 'danger-full-access',
      }, adminHdr)
      assert.equal(strictBadPerm.status, 400)
      assert.equal(strictBadPerm.json.error, 'invalid_permission_mode')

      // Verify secadmin cannot download task run artifacts (3-admin isolation).
      const secUser = (await reqJson(base, 'POST', '/admin/api/users', {
        name: '安全员', email: 'secadmin@dsmatrix.example', role: 'secadmin',
      }, adminHdr)).json
      assert.ok(secUser.id)
      const secLogin = await reqJson(base, 'POST', '/admin/api/login/dev', { email: 'secadmin@dsmatrix.example' })
      assert.equal(secLogin.status, 200)
      const secCookie = secLogin.setCookie.map(c => c.split(';')[0]).join('; ')
      const secArtDownload = await reqJson(base, 'GET', `${API.artifacts}/${uploadedArt.id}`, undefined, { cookie: secCookie })
      assert.equal(secArtDownload.status, 403)
      assert.equal(secArtDownload.json.error, 'kb_forbidden')

      // Verify idempotent event ingestion (ledger seq >= 0, ops format_version=0 seq >= 1).
      const eventsPath = `${API.runnerRuns}/${leased.runId}/events`
      const eventsBody = JSON.stringify({
        events: [
          { dshSessionId: 'ses-1', channel: 'ledger', formatVersion: 4, seq: 0, eventType: 'session/start', severity: 'info', payload: {}, occurredAt: Date.now() },
          { dshSessionId: 'ses-1', channel: 'ops', formatVersion: 0, seq: 1, eventType: 'tool.denied', severity: 'warn', payload: { tool: 'bash' }, occurredAt: Date.now() },
        ],
      })
      const ev1 = await reqJson(base, 'POST', eventsPath, JSON.parse(eventsBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', eventsPath, eventsBody, leased.leaseToken))
      assert.equal(ev1.status, 200)
      assert.deepEqual(ev1.json, { accepted: 2, duplicates: 0 })
      const ev2 = await reqJson(base, 'POST', eventsPath, JSON.parse(eventsBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', eventsPath, eventsBody, leased.leaseToken))
      assert.equal(ev2.status, 200)
      assert.deepEqual(ev2.json, { accepted: 0, duplicates: 2 })

      // Verify artifact CAS GC 1h grace window keeps fresh unreferenced blobs.
      const freshBlob = await putArtifactBlobFromBuffer(db, 'dsmatrix-test', cfg.artifactsDir, Buffer.from('fresh-gc-test'))
      const gcRes = await runAutomationRetention(db, 'dsmatrix-test', cfg.artifactsDir, 90, Date.now())
      assert.equal(gcRes.deletedBlobs, 0, 'fresh orphan blob protected by 1h grace window')
      const gcAfter = await runAutomationRetention(db, 'dsmatrix-test', cfg.artifactsDir, 90, Date.now() + 2 * 3_600_000)
      assert.equal(gcAfter.deletedBlobs >= 1, true, 'expired orphan blob collected after grace window')
      assert.ok(freshBlob.sha256)

      // Complete run #1 with exitCode: 0 and timedOut: true -> status MUST be timed_out.
      const completePath = `${API.runnerRuns}/${leased.runId}/complete`
      const completeBody = JSON.stringify({
        dshSessionId: 'ses-1', exitCode: 0, exitSignal: 'SIGTERM', timedOut: true, cancelled: false, finalReason: 'timeout',
      })
      const compRes = await reqJson(base, 'POST', completePath, JSON.parse(completeBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', completePath, completeBody, leased.leaseToken))
      assert.equal(compRes.status, 200)
      assert.equal(compRes.json.status, 'timed_out')

      // Run-scoped gateway key must be revoked immediately after completion.
      const afterComplete = await reqJson(base, 'POST', '/llm/v1/chat/completions',
        { model: 'model-a', messages: [{ role: 'user', content: 'late' }] },
        { authorization: 'Bearer ' + leased.gatewayKey })
      assert.equal(afterComplete.status, 401)

      // Issue #5: `after` one-shot delayed schedule fires exactly once and clears next_run_at.
      // Editing non-schedule fields before firing must NOT push back the original due timestamp,
      // and local `at` expressions must honor the configured IANA timeZone.
      const atShMs = computeNextRunAt('at', '2030-06-15T09:00:00', 'Asia/Shanghai', Date.parse('2030-01-01T00:00:00Z'))
      assert.equal(atShMs, Date.parse('2030-06-15T01:00:00Z'), 'local `at` timestamp must apply Asia/Shanghai timeZone')
      const afterBaseNow = Date.now()
      const afterJobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '延迟单次巡检',
        ownerUserId: svc.id,
        prompt: 'once-only check',
        scheduleKind: 'after',
        scheduleExpr: '10m',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        permissionMode: 'read-only',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 60,
        enabled: true,
      }, adminHdr)
      assert.equal(afterJobRes.status, 201)
      const afterJobId = afterJobRes.json.id
      const origDueAt = afterJobRes.json.next_run_at
      assert.ok(typeof origDueAt === 'number' && origDueAt > afterBaseNow)
      const nonSchedEdit = await reqJson(base, 'PUT', `/admin/api/schedules/${afterJobId}`, {
        name: '延迟单次巡检（已改名）',
        ownerUserId: svc.id,
        prompt: 'once-only check updated',
        scheduleKind: 'after',
        scheduleExpr: '10m',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        permissionMode: 'read-only',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 60,
        enabled: true,
      }, adminHdr)
      assert.equal(nonSchedEdit.status, 200)
      assert.equal(nonSchedEdit.json.next_run_at, origDueAt, 'editing non-schedule fields must preserve un-fired after next_run_at')
      assert.equal(nonSchedEdit.json.enabled, true, 'PUT /admin/api/schedules/:id must return formatted boolean enabled')
      const tick1 = await app.automationStore.schedulerTick(afterBaseNow + 10 * 60_000 + 5_000)
      assert.equal(tick1.enqueued >= 1, true, 'after job must enqueue on first due tick')
      const afterJobAfter1 = await app.automationStore.getJob(afterJobId)
      assert.equal(afterJobAfter1?.next_run_at, null, 'after one-shot job must set next_run_at = null after first trigger')
      const runsAfter1 = await db.all('SELECT id FROM task_runs WHERE tenant_id = $1 AND job_id = $2', ['dsmatrix-test', afterJobId])
      assert.equal(runsAfter1.length, 1, 'after job must create exactly 1 run on first trigger')
      await app.automationStore.schedulerTick(afterBaseNow + 20 * 60_000 + 10_000)
      const runsAfter2 = await db.all('SELECT id FROM task_runs WHERE tenant_id = $1 AND job_id = $2', ['dsmatrix-test', afterJobId])
      assert.equal(runsAfter2.length, 1, 'after one-shot job must NEVER re-trigger after firing once')
      // Cancel that queued run so it doesn't interfere with Issue #6 polling below.
      await reqJson(base, 'POST', `/admin/api/runs/${runsAfter1[0].id}/cancel`, { reason: 'cleanup' }, adminHdr)

      // Issue #6: deleting a schedule preserves queued permission_mode & timeout_seconds,
      // and narrowing a live schedule applies the stricter value when polled.
      const roJobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '只读短超时任务',
        ownerUserId: svc.id,
        prompt: 'read-only check',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        permissionMode: 'read-only',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 30,
        enabled: true,
      }, adminHdr)
      assert.equal(roJobRes.status, 201)
      const roTrig = await reqJson(base, 'POST', `/admin/api/schedules/${roJobRes.json.id}/trigger`, {}, adminHdr)
      assert.equal(roTrig.status, 201)
      const roDel = await reqJson(base, 'DELETE', `/admin/api/schedules/${roJobRes.json.id}`, undefined, adminHdr)
      assert.equal(roDel.status, 200)
      // Also cancel run #2 from earlier job so finRunner leases roTrig deterministically.
      await reqJson(base, 'POST', `/admin/api/runs/${otherRunId}/cancel`, { reason: 'cleanup_before_ro' }, adminHdr)
      const roLeaseRes = await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', API.runnerPoll, pollBody))
      assert.equal(roLeaseRes.status, 200)
      assert.equal(roLeaseRes.json.run?.runId, roTrig.json.id, 'runner should lease queued run whose job was deleted')
      assert.equal(roLeaseRes.json.run?.permissionMode, 'read-only', 'deleting schedule must preserve queued read-only permissionMode')
      assert.equal(roLeaseRes.json.run?.timeoutSeconds, 30, 'deleting schedule must preserve queued 30s timeoutSeconds')
      const roCompletePath = `${API.runnerRuns}/${roTrig.json.id}/complete`
      const roCompleteBody = JSON.stringify({ exitCode: 0, exitSignal: null, timedOut: false, cancelled: false })
      await reqJson(base, 'POST', roCompletePath, JSON.parse(roCompleteBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', roCompletePath, roCompleteBody, roLeaseRes.json.run.leaseToken))

      // Narrowing live schedule while run is queued must intersect to strictest permission & shortest timeout.
      const narrowJobRes = await reqJson(base, 'POST', '/admin/api/schedules', {
        name: '动态收紧权限任务',
        ownerUserId: svc.id,
        prompt: 'narrowing check',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        permissionMode: 'workspace-write',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 600,
        enabled: true,
      }, adminHdr)
      assert.equal(narrowJobRes.status, 201)
      const narrowTrig = await reqJson(base, 'POST', `/admin/api/schedules/${narrowJobRes.json.id}/trigger`, {}, adminHdr)
      assert.equal(narrowTrig.status, 201)
      const narrowUpdate = await reqJson(base, 'PUT', `/admin/api/schedules/${narrowJobRes.json.id}`, {
        name: '动态收紧权限任务',
        ownerUserId: svc.id,
        prompt: 'narrowing check',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
        permissionMode: 'read-only',
        securityProfile: 'strict',
        maxConcurrency: 1,
        timeoutSeconds: 120,
        enabled: true,
      }, adminHdr)
      assert.equal(narrowUpdate.status, 200)
      const narrowLeaseRes = await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', API.runnerPoll, pollBody))
      assert.equal(narrowLeaseRes.status, 200)
      assert.equal(narrowLeaseRes.json.run?.runId, narrowTrig.json.id)
      assert.equal(narrowLeaseRes.json.run?.permissionMode, 'read-only', 'stricter live permissionMode must narrow queued run')
      assert.equal(narrowLeaseRes.json.run?.timeoutSeconds, 120, 'shorter live timeoutSeconds must narrow queued run')
      const narrowCompletePath = `${API.runnerRuns}/${narrowTrig.json.id}/complete`
      const narrowCompleteBody = JSON.stringify({ exitCode: 0, exitSignal: null, timedOut: false, cancelled: false })
      await reqJson(base, 'POST', narrowCompletePath, JSON.parse(narrowCompleteBody),
        signedRunnerHeaders(finId, finKey.privateKey, 'POST', narrowCompletePath, narrowCompleteBody, narrowLeaseRes.json.run.leaseToken))

      // Re-enqueue a run on `job` so owner offboard cascade verifies queued run cancellation.
      const trigForOffboard = (await reqJson(base, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      assert.ok(trigForOffboard.id)

      // Offboard owner -> service account disabled, scheduled job disabled, queued run cancelled.
      const offRes = await reqJson(base, 'PATCH', `/admin/api/users/${owner.id}`, { status: 'disabled' }, adminHdr)
      assert.equal(offRes.status, 200)
      const svcAfter = await app.store.user(svc.id)
      assert.equal(svcAfter?.status, 'disabled')
      const jobAfter = await app.automationStore.getJob(job.id)
      assert.equal(jobAfter?.enabled, 0)
      const run2After = await app.automationStore.getRun(trigForOffboard.id)
      assert.equal(run2After?.status, 'cancelled')
    } finally {
      await app?.close().catch(() => undefined)
      await upstream.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('queued run target-unavailable/timeout cleanup and LiteLLM credential revoke retry', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-auto-reclaim-'))
    const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'test.sqlite')}`
    let failNextDelete = true
    let deleteAttempts = 0
    const litellmStub = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/key/generate') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ key: 'sk-litellm-run-' + String(Date.now()) }))
          return
        }
        if (req.method === 'POST' && req.url === '/key/delete') {
          deleteAttempts += 1
          if (failNextDelete) {
            res.writeHead(503, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'litellm_temporarily_unavailable' }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ deleted_keys: ['ok'] }))
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise((ok) => litellmStub.listen(0, '127.0.0.1', ok))
    const litellmUrl = `http://127.0.0.1:${String(litellmStub.address().port)}`

    let db
    let app
    try {
      db = await openDb(dbUrl)
      const tenantId = 'dsmatrix-reclaim-' + String(Date.now())
      const config = loadConfig({
        PORT: '0',
        HOST: '127.0.0.1',
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:8080',
        DSMATRIX_SERVER_SECRET: 's'.repeat(48),
        DATABASE_URL: dbUrl,
        DSMATRIX_TENANT_ID: tenantId,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-reclaim-token-0123456789abcdef',
        DSMATRIX_GATEWAY: 'litellm',
        LITELLM_URL: litellmUrl,
        LITELLM_MASTER_KEY: 'sk-master-test',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
        DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES: '5',
      })
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-reclaim-token-0123456789abcdef' })
      assert.equal(boot.status, 200)
      const adminHdr = { cookie: boot.setCookie.map((c) => c.split(';')[0]).join('; ') }

      const owner = (await reqJson(base, 'POST', '/admin/api/users', { name: 'Owner', email: 'owner@reclaim.example' }, adminHdr)).json
      const svc = (await reqJson(base, 'POST', '/admin/api/service-accounts', { name: 'Svc', ownerUserId: owner.id }, adminHdr)).json
      const prof = (await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'LiteLLM Prof',
        spec: {
          models: {
            providers: {
              gw: { api: 'openai-completions', baseURL: `${litellmUrl}/v1`, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'model-a' }] },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
        },
      }, adminHdr)).json
      await reqJson(base, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant', targetId: '' }, adminHdr)

      const tok = (await reqJson(base, 'POST', '/admin/api/runners/tokens', { name: 'tok', labels: ['linux'] }, adminHdr)).json
      const rKey = generateKeyPairSync('ed25519')
      const rReg = (await reqJson(base, 'POST', API.runnerRegister, {
        token: tok.token,
        name: 'reclaim-runner',
        publicKey: rKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        labels: ['linux'],
      })).json
      const job = (await reqJson(base, 'POST', '/admin/api/schedules', {
        name: 'LiteLLM Job',
        ownerUserId: svc.id,
        prompt: 'check revoke retry',
        scheduleKind: 'daily',
        scheduleExpr: '23:55',
        timeZone: 'UTC',
        runnerLabels: ['linux'],
      }, adminHdr)).json

      // 1. Trigger, lease, and complete a run while LiteLLM /key/delete returns 503 -> gateway_key_sealed stays set for retry.
      const trig1 = (await reqJson(base, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      const pollBody = JSON.stringify({ availableSlots: 1, skillBlobs: false })
      const leased1 = (await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody),
        signedRunnerHeaders(rReg.runnerId, rKey.privateKey, 'POST', API.runnerPoll, pollBody))).json.run
      assert.equal(leased1.runId, trig1.id)
      const compPath = `${API.runnerRuns}/${trig1.id}/complete`
      const compBody = JSON.stringify({ exitCode: 0, exitSignal: null, timedOut: false, cancelled: false })
      const compRes = await reqJson(base, 'POST', compPath, JSON.parse(compBody),
        signedRunnerHeaders(rReg.runnerId, rKey.privateKey, 'POST', compPath, compBody, leased1.leaseToken))
      assert.equal(compRes.status, 200)
      const afterFailRevoke = await app.automationStore.getRun(trig1.id)
      assert.ok(afterFailRevoke?.gateway_key_sealed !== null, 'failed LiteLLM revoke must retain gateway_key_sealed for retry')
      assert.equal(deleteAttempts, 1)

      // 2. Restore LiteLLM /key/delete and run schedulerTick -> retry revokes key and clears gateway_key_sealed.
      failNextDelete = false
      await app.automationStore.schedulerTick(Date.now())
      const afterRetryRevoke = await app.automationStore.getRun(trig1.id)
      assert.equal(afterRetryRevoke?.gateway_key_sealed, null, 'schedulerTick must retry and clear gateway_key_sealed')
      assert.equal(deleteAttempts, 2)

      // 3. Queued run whose target device is revoked transitions to failed(target_unavailable) on schedulerTick.
      const now = Date.now()
      await db.run(
        `INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, device_kind, remote_dispatch_enabled, status, created_at, last_seen_at)
         VALUES ($1, $2, $3, 'pk', 'linux', 'x64', 'dev-host', 'web_managed', 1, 'active', $4, $4)`,
        ['dev_target_gone', tenantId, owner.id, now],
      )
      const devRun = await app.automationStore.createMemberRun({
        userId: owner.id,
        triggeredBy: owner.id,
        targetDeviceId: 'dev_target_gone',
        prompt: 'run on soon-revoked device',
        now,
      })
      await db.run("UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2", [tenantId, 'dev_target_gone'])
      await app.automationStore.schedulerTick(now + 1_000)
      const devRunAfter = await app.automationStore.getRun(devRun.id)
      assert.equal(devRunAfter?.status, 'failed')
      assert.equal(devRunAfter?.final_reason, 'target_unavailable')

      // 4. Queued run older than DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES (5m) times out with queue_timeout.
      const trigTimeout = (await reqJson(base, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      const tickRes = await app.automationStore.schedulerTick(Date.now() + 6 * 60_000)
      assert.ok(tickRes.timedOut >= 1)
      const timeoutRunAfter = await app.automationStore.getRun(trigTimeout.id)
      assert.equal(timeoutRunAfter?.status, 'timed_out')
      assert.equal(timeoutRunAfter?.timed_out, 1)
      assert.equal(timeoutRunAfter?.final_reason, 'queue_timeout')

      console.log('✓ queued run cleanup (target_unavailable + queue_timeout) and LiteLLM revoke retry verified')
    } finally {
      await app?.close().catch(() => undefined)
      litellmStub.closeAllConnections?.()
      await new Promise((ok) => litellmStub.close(ok))
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test('2.3.0-rc.7 regression: listRuns preview & byte budget, device emergency-stop, atomic heartbeat & cancel/complete race (Issues 7, 8, 27, 28)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'dsmatrix-auto-reg-'))
    let db
    let app
    try {
      const dbUrl = process.env['DSMATRIX_CHECK_DATABASE_URL'] || `sqlite:${join(work, 'reg.db')}`
      const config = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: dbUrl,
        DSMATRIX_SERVER_SECRET: 'auto-reg-secret-0123456789abcdef0123456789abcdef',
        DSMATRIX_PUBLIC_URL: 'https://dsmatrix.auto-reg.local',
        DSMATRIX_TENANT_ID: `t_auto_reg_${randomBytes(3).toString('hex')}`,
        DSMATRIX_TENANT_NAME: '迪思矩阵科技有限公司',
        DSMATRIX_BOOTSTRAP_TOKEN: 'boot-auto-reg-token-0123456789abcdef',
        DSMATRIX_GATEWAY: 'none',
        DSMATRIX_ARTIFACTS_DIR: join(work, 'artifacts'),
      })
      db = await openDb(config.databaseUrl)
      app = await createApp({ db, config })
      const base = await app.listen()
      config.publicUrl = base
      const tenantId = app.store.tenantId

      const boot = await reqJson(base, 'POST', '/admin/api/session', { token: 'boot-auto-reg-token-0123456789abcdef' })
      assert.equal(boot.status, 200)
      const adminHdr = { cookie: boot.setCookie.map((c) => c.split(';')[0]).join('; ') }

      const member = (await reqJson(base, 'POST', '/admin/api/users', { name: '张三', email: 'zhangsan@reg.example' }, adminHdr)).json
      const svc = (await reqJson(base, 'POST', '/admin/api/service-accounts', { name: 'SvcReg', ownerUserId: member.id }, adminHdr)).json
      const prof = (await reqJson(base, 'POST', '/admin/api/profiles', {
        name: 'Reg Model Prof',
        spec: {
          models: {
            providers: {
              gw: { api: 'openai-completions', baseURL: 'https://model.example/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'model-a' }] },
            },
            default: { provider: 'gw', model: 'model-a' },
          },
        },
      }, adminHdr)).json
      await reqJson(base, 'POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'tenant', targetId: '' }, adminHdr)
      await reqJson(base, 'PATCH', '/admin/api/organization', { maxDevicesPerUser: 5 }, adminHdr)
      const enrollDevice = async (hostname) => {
        const kp = generateKeyPairSync('ed25519')
        const tok = await app.auth.issueWorkspaceBootstrapToken(member.id, `ws_${hostname}`)
        const consumed = await app.auth.consumeWorkspaceBootstrapToken(tok, `ws_${hostname}`)
        const res = await reqJson(base, 'POST', API.devices, {
          publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
          deviceKind: 'desktop',
          platform: 'linux',
          arch: 'x64',
          hostname,
          clientVersion: '2.3.0',
          remoteDispatchEnabled: true,
        }, { authorization: `Bearer ${consumed.accessToken}` })
        assert.ok(res.status === 200 || res.status === 201, res.text)
        const deviceId = res.json.deviceId
        await db.run('UPDATE devices SET remote_dispatch_enabled = 1 WHERE tenant_id = $1 AND id = $2', [tenantId, deviceId])
        const signed = async (method, pathWithQuery, body) => {
          const raw = body === undefined ? '' : JSON.stringify(body)
          const pathname = new URL(pathWithQuery, 'http://localhost').pathname
          const proof = createDeviceProof(kp.privateKey, method, pathname, Date.now(), raw)
          return reqJson(base, method, pathWithQuery, body, {
            authorization: `Bearer ${consumed.accessToken}`,
            [DEVICE_ID_HEADER]: deviceId,
            [DEVICE_PROOF_HEADER]: proof,
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          })
        }
        return { deviceId, signed }
      }
      const devA = await enrollDevice('dev-a')
      const devB = await enrollDevice('dev-b')

      // --- Issue 7: 12 runs x 32,000 CJK chars return compact previews (< 1 MiB); detail returns full text ---
      const hugePrompt = '中'.repeat(32_000)
      const hugeReply = '答'.repeat(10_000)
      let sampleRunId = ''
      for (let i = 0; i < 12; i += 1) {
        const run = await app.automationStore.createMemberRun({
          userId: member.id,
          triggeredBy: member.id,
          targetDeviceId: devB.deviceId,
          prompt: hugePrompt,
        })
        await db.run(
          "UPDATE task_runs SET status = 'succeeded', final_reply_text = $1, finished_at = $2 WHERE tenant_id = $3 AND id = $4",
          [hugeReply, Date.now(), tenantId, run.id],
        )
        sampleRunId = run.id
      }
      const listRes = await devB.signed('GET', `${API.runs}?limit=20`)
      assert.equal(listRes.status, 200, listRes.text)
      assert.ok(Buffer.byteLength(listRes.text, 'utf8') < 1_000_000, 'Issue 7: GET /v1/runs response must stay well below 1 MiB')
      assert.equal(listRes.json.runs.length, 12)
      for (const item of listRes.json.runs) {
        assert.ok(item.prompt.length <= 512, 'Issue 7: list item prompt must be truncated to 512 chars')
        assert.equal(item.promptTruncated, true)
        assert.equal(item.final_reply_text, null, 'Issue 7: list item must omit full final_reply_text')
        assert.equal(item.hasFinalReply, true)
      }
      const detailRes = await devB.signed('GET', `${API.runs}/${encodeURIComponent(sampleRunId)}`)
      assert.equal(detailRes.status, 200)
      assert.equal(detailRes.json.run.prompt.length, 32_000, 'Issue 7: detail must return full prompt')
      assert.equal(detailRes.json.run.final_reply_text.length, 10_000, 'Issue 7: detail must return full final_reply_text')

      // --- Issue 8: 55 active/queued runs on devA all cancelled by POST /v1/device/runs/emergency-stop; devB untouched ---
      for (let i = 0; i < 55; i += 1) {
        await app.automationStore.createMemberRun({
          userId: member.id,
          triggeredBy: member.id,
          targetDeviceId: devA.deviceId,
          prompt: `stop-me-${i}`,
        })
      }
      const keepB1 = await app.automationStore.createMemberRun({ userId: member.id, triggeredBy: member.id, targetDeviceId: devB.deviceId, prompt: 'keep-b-1' })
      const keepB2 = await app.automationStore.createMemberRun({ userId: member.id, triggeredBy: member.id, targetDeviceId: devB.deviceId, prompt: 'keep-b-2' })

      const stopRes = await devA.signed('POST', API.deviceRunsEmergencyStop, { reason: 'user_emergency_stop' })
      assert.equal(stopRes.status, 200, stopRes.text)
      assert.equal(stopRes.json.cancelled, 55, 'Issue 8: all 55 runs on devA must be cancelled')
      assert.equal(stopRes.json.remainingActive, 0)
      assert.equal((await app.automationStore.getRun(keepB1.id))?.status, 'queued', 'Issue 8: devB run must remain untouched')
      assert.equal((await app.automationStore.getRun(keepB2.id))?.status, 'queued', 'Issue 8: devB run must remain untouched')

      // --- Issues 27 & 28: Atomic statusless heartbeat & concurrent cancel/complete + idempotent replay ---
      const tok = (await reqJson(base, 'POST', '/admin/api/runners/tokens', { name: 'tok-reg', labels: ['reg'] }, adminHdr)).json
      const rKey = generateKeyPairSync('ed25519')
      const rReg = (await reqJson(base, 'POST', API.runnerRegister, {
        token: tok.token,
        name: 'reg-runner',
        publicKey: rKey.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        labels: ['reg'],
      })).json
      const job = (await reqJson(base, 'POST', '/admin/api/schedules', {
        name: 'Race Job',
        ownerUserId: svc.id,
        prompt: 'race test',
        scheduleKind: 'daily',
        scheduleExpr: '23:30',
        timeZone: 'UTC',
        runnerLabels: ['reg'],
      }, adminHdr)).json

      // Issue 27: leased -> running on statusless heartbeat; awaiting_approval stays awaiting_approval on statusless heartbeat
      const trig1 = (await reqJson(base, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      const pollBody = JSON.stringify({ availableSlots: 1, skillBlobs: false })
      const leased1 = (await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody),
        signedRunnerHeaders(rReg.runnerId, rKey.privateKey, 'POST', API.runnerPoll, pollBody))).json.run
      assert.equal(leased1.runId, trig1.id)
      const hb1 = await app.automationStore.heartbeatRun(trig1.id, rReg.runnerId, leased1.leaseToken)
      assert.equal(hb1.cancel, false)
      assert.equal((await app.automationStore.getRun(trig1.id))?.status, 'running', 'Issue 27: statusless heartbeat transitions leased->running')
      await db.run("UPDATE task_runs SET status = 'awaiting_approval' WHERE tenant_id = $1 AND id = $2", [tenantId, trig1.id])
      await app.automationStore.heartbeatRun(trig1.id, rReg.runnerId, leased1.leaseToken)
      assert.equal((await app.automationStore.getRun(trig1.id))?.status, 'awaiting_approval', 'Issue 27: statusless heartbeat must not overwrite awaiting_approval')

      // Complete run + verify idempotent replay with same leaseToken (Issues 25/26/28)
      const comp1 = await app.automationStore.completeRun(trig1.id, rReg.runnerId, leased1.leaseToken, { exitCode: 0, exitSignal: null, timedOut: false, cancelled: false })
      assert.equal(comp1.status, 'succeeded')
      const compReplay = await app.automationStore.completeRun(trig1.id, rReg.runnerId, leased1.leaseToken, { exitCode: 0, exitSignal: null, timedOut: false, cancelled: false })
      assert.equal(compReplay.status, 'succeeded', 'Issue 25/26: idempotent completion replay with same leaseToken must succeed')

      // Issue 28: cancelRun before/concurrent with completeRun must keep status='cancelled' and cancelled=1
      const trig2 = (await reqJson(base, 'POST', `/admin/api/schedules/${job.id}/trigger`, {}, adminHdr)).json
      const leased2 = (await reqJson(base, 'POST', API.runnerPoll, JSON.parse(pollBody),
        signedRunnerHeaders(rReg.runnerId, rKey.privateKey, 'POST', API.runnerPoll, pollBody))).json.run
      await app.automationStore.cancelRun(trig2.id, 'sys', 'user_cancelled_race')
      const compAfterCancel = await app.automationStore.completeRun(trig2.id, rReg.runnerId, leased2.leaseToken, { exitCode: 0, exitSignal: null, timedOut: false, cancelled: false }).catch((err) => err)
      const finalRaceRow = await app.automationStore.getRun(trig2.id)
      assert.equal(finalRaceRow?.status, 'cancelled', `Issue 28: cancelled run must never flip back to succeeded (got ${String(compAfterCancel)})`)
      assert.equal(finalRaceRow?.cancelled, 1)

      // --- Blind-review Issue 4: GET /v1/runs pagination must advance cursor when page is filled with owned service runs ---
      const curUser = (await reqJson(base, 'POST', '/admin/api/users', { name: '分页成员', email: 'cur@reg.test', role: 'member' }, adminHdr)).json
      const curSvc = (await reqJson(base, 'POST', '/admin/api/service-accounts', { name: '分页服务号', ownerUserId: curUser.id }, adminHdr)).json
      const curKp = generateKeyPairSync('ed25519')
      const curTok = await app.auth.issueWorkspaceBootstrapToken(curUser.id, 'ws_cur')
      const curConsumed = await app.auth.consumeWorkspaceBootstrapToken(curTok, 'ws_cur')
      const curEnroll = await reqJson(base, 'POST', API.devices, {
        publicKey: curKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        deviceKind: 'desktop',
        platform: 'linux',
        arch: 'x64',
        hostname: 'cur-host',
        clientVersion: '2.3.0',
        remoteDispatchEnabled: true,
      }, { authorization: `Bearer ${curConsumed.accessToken}` })
      const curDevId = curEnroll.json.deviceId
      await db.run('UPDATE devices SET remote_dispatch_enabled = 1 WHERE tenant_id = $1 AND id = $2', [tenantId, curDevId])
      const curSigned = (method, pathWithQuery) => {
        const pathname = new URL(pathWithQuery, 'http://localhost').pathname
        return reqJson(base, method, pathWithQuery, undefined, {
          authorization: `Bearer ${curConsumed.accessToken}`,
          [DEVICE_ID_HEADER]: curDevId,
          [DEVICE_PROOF_HEADER]: createDeviceProof(curKp.privateKey, method, pathname, Date.now(), ''),
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        })
      }
      const olderPersonal = await app.automationStore.createMemberRun({ userId: curUser.id, triggeredBy: curUser.id, targetDeviceId: curDevId, prompt: 'older-personal' })
      await db.run('UPDATE task_runs SET queued_at = $1 WHERE tenant_id = $2 AND id = $3', [Date.now() - 30_000, tenantId, olderPersonal.id])
      const curSvcJob = (await reqJson(base, 'POST', '/admin/api/schedules', {
        name: 'Cur Svc Job',
        ownerUserId: curSvc.id,
        prompt: 'cur svc prompt',
        scheduleKind: 'daily',
        scheduleExpr: '23:30',
        timeZone: 'UTC',
        runnerLabels: ['reg'],
      }, adminHdr)).json
      const newerSvc1 = (await reqJson(base, 'POST', `/admin/api/schedules/${curSvcJob.id}/trigger`, {}, adminHdr)).json
      await db.run('UPDATE task_runs SET triggered_by = $1, queued_at = $2 WHERE tenant_id = $3 AND id = $4', [curUser.id, Date.now() - 20_000, tenantId, newerSvc1.id])
      const newerSvc2 = (await reqJson(base, 'POST', `/admin/api/schedules/${curSvcJob.id}/trigger`, {}, adminHdr)).json
      await db.run('UPDATE task_runs SET triggered_by = $1, queued_at = $2 WHERE tenant_id = $3 AND id = $4', [curUser.id, Date.now() - 10_000, tenantId, newerSvc2.id])

      const curPage1 = await curSigned('GET', `${API.runs}?limit=2`)
      assert.equal(curPage1.status, 200, curPage1.text)
      assert.deepEqual(curPage1.json.runs.map((r) => r.id), [olderPersonal.id], 'personal runs excludes owned service accounts in SQL so page 1 returns olderPersonal directly without duplicates')
      assert.equal(curPage1.json.ownedServiceRuns.length, 2)
      const ownedSvcSet = new Set(curPage1.json.ownedServiceRuns.map((r) => r.id))
      assert.ok(curPage1.json.runs.every((r) => !ownedSvcSet.has(r.id)), 'personal runs must not overlap ownedServiceRuns')
      const badFloatCursor = Buffer.from(JSON.stringify({ q: 1710000000000.5, id: 'run-x' }), 'utf8').toString('base64url')
      const badCursorRes = await curSigned('GET', `${API.runs}?limit=2&cursor=${encodeURIComponent(badFloatCursor)}`)
      assert.equal(badCursorRes.status, 400, 'non-integer cursor queuedAt must be rejected with 400')

      console.log('✓ 2.3.0-rc.7 automation server regressions verified (Issues 7, 8, 27, 28 + blind-review 4)')
    } finally {
      await app?.close().catch(() => undefined)
      if (!app && db) await db.close().catch(() => undefined)
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})
