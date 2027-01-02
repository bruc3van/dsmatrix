import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { validateDesiredState } from '@dsmatrix/protocol'
import { runGatewayDlpAuditRegressions } from './checks/security-policy/gateway-dlp-audit-regressions.mjs'
import { createApp } from '../apps/server/src/app.ts'
import { flushAudit, verifyAudit } from '../apps/server/src/audit.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { PLAIN_CODEC, ServerSession } from '../src/pro/enterprise/server-session.ts'

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'dsh-gateway-dlp-'))
  const capturedLlmBodies = []
  const capturedMcpBodies = []
  let nextLlmResponder = null
  let nextMcpResponder = null

  const upstreamLlm = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const parsedBody = body ? JSON.parse(body) : null
      capturedLlmBodies.push({ url: req.url, body: parsedBody })
      if (nextLlmResponder !== null) {
        const responder = nextLlmResponder
        nextLlmResponder = null
        responder(req, res, parsedBody)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-dlp',
        object: 'chat.completion',
        model: 'deepseek-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4 },
      }))
    })
  })
  const upstreamMcp = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : null
      if (parsed !== null) capturedMcpBodies.push(parsed)
      if (nextMcpResponder !== null) {
        const responder = nextMcpResponder
        nextMcpResponder = null
        responder(req, res, parsed)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (Array.isArray(parsed)) {
        res.end(JSON.stringify(parsed.map(item => ({ jsonrpc: '2.0', id: item.id, result: { content: [{ type: 'text', text: 'mcp-ok' }] } }))))
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed?.id ?? null, result: { content: [{ type: 'text', text: 'mcp-ok' }] } }))
      }
    })
  })

  await new Promise(resolveListen => upstreamLlm.listen(0, '127.0.0.1', resolveListen))
  await new Promise(resolveListen => upstreamMcp.listen(0, '127.0.0.1', resolveListen))
  const llmUrl = 'http://127.0.0.1:' + String(upstreamLlm.address().port) + '/v1'
  const mcpUrl = 'http://127.0.0.1:' + String(upstreamMcp.address().port) + '/mcp'

  const dbUrl = process.env.DSMATRIX_CHECK_DATABASE_URL || ('sqlite:' + join(work, 'server.sqlite'))
  const db = await openDb(dbUrl)
  const config = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'k'.repeat(40),
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: 'dlp-org-' + String(Date.now()),
    DSMATRIX_TENANT_NAME: 'DLP Org',
    DSMATRIX_DEV_LOGIN: '1', DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-dlp-token',
    DSMATRIX_GATEWAY: 'direct',
    DSMATRIX_UPSTREAM_URL: llmUrl,
    DSMATRIX_UPSTREAM_KEY: 'sk-upstream-real-secret-9999',
    DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
    DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
  })
  const app = await createApp({ config, db })
  const base = await app.listen()
  config.publicUrl = base

  function extractCookie(headers, name) {
    const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') ?? '']
    const found = list.find(item => item.startsWith(name + '='))
    return found ? found.split(';')[0] : ''
  }

  async function reqAdmin(method, path, body, cookie) {
    const res = await fetch(base + path, {
      method,
      headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    return { status: res.status, headers: res.headers, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text }
  }

  async function consoleCookieFor(email) {
    const res = await fetch(base + '/admin/api/login/dev', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    })
    assert.equal(res.status, 200, 'console dev login succeeds for ' + email)
    return extractCookie(res.headers, 'dsmatrix_console')
  }

  function devBrowserFor(email) {
    return async (url) => {
      const page = await fetch(url, { redirect: 'manual' })
      const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
      assert.ok(flow)
      const submitted = await fetch(base + '/v1/auth/dev', {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ flow, email }),
      })
      assert.equal(submitted.status, 302)
      await fetch(submitted.headers.get('location'))
    }
  }

  const SECRET_AWS = 'AKIAIOSFODNN7LIVEKEY'
  const SECRET_GH = 'ghp_LiveSecretTokenValue1234567890abcd'
  const SECRET_OPENAI = 'sk-proj-LiveOpenAiSecretValue987654321'

  try {
    const boot = await reqAdmin('POST', '/admin/api/session', { token: 'boot-dlp-token' }, '')
    assert.equal(boot.status, 200)
    const adminCookie = extractCookie(boot.headers, 'dsmatrix_console')
    const meInit = (await reqAdmin('GET', '/admin/api/me', undefined, adminCookie)).body

    // Seed model + proxied MCP + users + department + profile with v11 tool policy
    await reqAdmin('PUT', '/admin/api/catalog/models/deepseek-chat', {
      name: 'DeepSeek Chat', upstreamId: 'default', upstreamModel: 'deepseek-chat', enabled: true,
    }, adminCookie)
    const saveMcp = await reqAdmin('PUT', '/admin/api/mcps/corp-mcp', {
      title: 'Corp MCP',
      distribution: 'everyone',
      proxy: true,
      config: { name: 'corp-mcp', transport: 'streamable-http', url: mcpUrl, enabled: true },
    }, adminCookie)
    assert.equal(saveMcp.status, 200)

    const dept = (await reqAdmin('POST', '/admin/api/departments', { name: 'R&D' }, adminCookie)).body
    const alice = (await reqAdmin('POST', '/admin/api/users', { name: 'Alice', email: 'alice@dlp.example', role: 'member', departmentId: dept.id }, adminCookie)).body
    const sysadmin = (await reqAdmin('POST', '/admin/api/users', { name: 'Sys', email: 'sys@dlp.example', role: 'sysadmin' }, adminCookie)).body
    const secadmin = (await reqAdmin('POST', '/admin/api/users', { name: 'Sec', email: 'sec@dlp.example', role: 'secadmin' }, adminCookie)).body
    const auditor = (await reqAdmin('POST', '/admin/api/users', { name: 'Aud', email: 'aud@dlp.example', role: 'auditor' }, adminCookie)).body
    assert.ok(alice.id && sysadmin.id && secadmin.id && auditor.id)

    const profile = (await reqAdmin('POST', '/admin/api/profiles', {
      name: 'Corp Standard',
      spec: {
        models: {
          providers: {
            company: {
              api: 'openai-completions',
              baseURL: meInit.gatewayUrl,
              credential: 'DSMATRIX_ORG_GATEWAY_KEY',
              models: [{ id: 'deepseek-chat' }],
            },
          },
        },
        tools: {
          denyCapabilities: ['desktop-automation'],
          deny: ['bash', 'mcp__GitHub__get-Issue'],
          denyMcp: [{ server: 'jira' }],
        },
        mcpPolicy: { allowUserDefined: false },
        securityProfile: 'standard',
      },
    }, adminCookie)).body
    await reqAdmin('POST', '/admin/api/bindings', { profileId: profile.id, targetType: 'tenant' }, adminCookie)

    // 1. Legacy v10 vs v11 protocol compatibility & safe filtering
    const v11Composed = await app.composer.compose(
      await app.store.user(alice.id),
      undefined,
      { mcp: true, branding: true, modelCapabilities: true, agentRuntime: true, forceUpdates: true, pluginPolicies: true, knowledge: true, skillBlobs: true, securityPolicy: true },
    )
    assert.equal(validateDesiredState(v11Composed).ok, true)
    assert.ok(v11Composed.security !== undefined, 'v11 includes security policy')
    assert.equal(v11Composed.mcpPolicy?.allowUserDefined, false, 'v11 includes mcpPolicy')
    assert.deepEqual(v11Composed.tools?.denyCapabilities, ['desktop-automation'])
    assert.equal(v11Composed.cua?.disabled, true, 'desktop-automation capability syncs cua.disabled=true')

    const v10Composed = await app.composer.compose(
      await app.store.user(alice.id),
      undefined,
      { mcp: true, branding: true, modelCapabilities: true, agentRuntime: true, forceUpdates: true, pluginPolicies: true, knowledge: true, skillBlobs: true, securityPolicy: false },
    )
    assert.equal(validateDesiredState(v10Composed).ok, true)
    assert.equal(v10Composed.security, undefined, 'v10 strips security')
    assert.equal(v10Composed.mcpPolicy, undefined, 'v10 strips mcpPolicy')
    assert.equal(v10Composed.tools?.denyCapabilities, undefined, 'v10 strips denyCapabilities')
    assert.equal(v10Composed.tools?.denyMcp, undefined, 'v10 strips denyMcp')
    assert.ok(v10Composed.tools?.deny?.includes('bash'), 'v10 keeps legacy lowercase tool names')
    assert.ok(v10Composed.tools?.deny?.includes('cua'), 'v10 expands denyCapabilities into legacy deny list')
    assert.equal(v10Composed.tools?.deny?.includes('mcp__GitHub__get-Issue'), false, 'v10 filters out mixed-case/hyphenated MCP tool names')

    // Enroll Alice device & get gateway key
    const enrollment = (await reqAdmin('GET', '/admin/api/enrollment', undefined, adminCookie)).body
    const aliceSession = new ServerSession({
      enrollment,
      home: join(work, 'alice-dev'),
      secrets: PLAIN_CODEC,
      openBrowser: devBrowserFor('alice@dlp.example'),
      clientVersion: '2.0.10',
      signInTimeoutMs: 3000,
    })
    await aliceSession.signIn()
    const state = await aliceSession.fetchDesiredState()
    const gwKey = state.credentials.DSMATRIX_ORG_GATEWAY_KEY
    assert.ok(gwKey)

    // 2. Policy API never exposes dlp_hmac_key_sealed
    const initPolicyRes = await reqAdmin('GET', '/admin/api/security/policy', undefined, adminCookie)
    assert.equal(initPolicyRes.status, 200)
    assert.equal(JSON.stringify(initPolicyRes.body).includes('dlp_hmac_key_sealed'), false)
    assert.deepEqual({ enabled: initPolicyRes.body.policy.gatewayDlp.enabled, action: initPolicyRes.body.policy.gatewayDlp.action }, { enabled: true, action: 'audit' })

    // 3. Audit mode + 60s deduplication
    const setAudit = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'audit', blockHistoricalMessages: false, excludePublicExamples: true },
    }, adminCookie)
    assert.equal(setAudit.status, 200)

    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(base + '/llm/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'audit key ' + SECRET_AWS }] }),
      })
      assert.equal(r.status, 200, 'audit mode forwards traffic')
    }
    await flushAudit(db, config.tenant.id)
    const detectedAudits = (await reqAdmin('GET', '/admin/api/audit?action=gateway.dlp.detected', undefined, adminCookie)).body
    assert.equal(detectedAudits.length, 1, '60s sliding window deduplicates repeated observe-mode detections')
    assert.equal(detectedAudits[0].target, 'aws-access-key')

    // 4. Redact mode + independent HMAC key rotation
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'redact', blockHistoricalMessages: false, excludePublicExamples: true },
    }, adminCookie)).status, 200)

    capturedLlmBodies.length = 0
    const redactRes1 = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'token ' + SECRET_GH }] }),
    })
    assert.equal(redactRes1.status, 200)
    const forwarded1 = capturedLlmBodies[0].body.messages[0].content
    assert.equal(forwarded1.includes(SECRET_GH), false, 'redact mode strips secret before upstream')
    assert.match(forwarded1, /\[REDACTED:github-token:[0-9a-f]{8}\]/u)

    const rotated = await reqAdmin('POST', '/admin/api/security/rotate-hmac-key', {}, adminCookie)
    assert.equal(rotated.status, 200)
    assert.ok(typeof rotated.body.rotatedAt === 'number')

    capturedLlmBodies.length = 0
    const redactRes2 = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'token ' + SECRET_GH }] }),
    })
    assert.equal(redactRes2.status, 200)
    const forwarded2 = capturedLlmBodies[0].body.messages[0].content
    assert.notEqual(forwarded1, forwarded2, 'rotating HMAC key changes placeholder fingerprint')

    // 5. Block mode: current-turn block, Responses function_call_output, parallel trailing tool messages, and historical auto-redaction
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'block', blockHistoricalMessages: false, excludePublicExamples: true },
    }, adminCookie)).status, 200)

    capturedLlmBodies.length = 0
    const blockChat = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'leak ' + SECRET_OPENAI }] }),
    })
    assert.equal(blockChat.status, 400)
    const blockChatJson = await blockChat.json()
    assert.equal(blockChatJson.error.type, 'dlp_policy_blocked')
    assert.equal(blockChatJson.error.message.includes(SECRET_OPENAI), false, 'zero plaintext echo in block error')
    assert.equal(capturedLlmBodies.length, 0, 'blocked request never reaches upstream')

    // Responses API function_call_output.output blocked
    const blockResp = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [
          { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
          { type: 'function_call_output', call_id: 'c1', output: 'read result: ' + SECRET_GH },
        ],
      }),
    })
    assert.equal(blockResp.status, 400, 'Responses function_call_output secret must be blocked')
    assert.equal((await blockResp.json()).error.type, 'dlp_policy_blocked')

    // Parallel trailing tool messages after last assistant message are all treated as current turn
    const blockParallelTools = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'user', content: 'run two tools' },
          { role: 'assistant', content: 'calling tools' },
          { role: 'tool', tool_call_id: 't1', content: 'clean output' },
          { role: 'tool', tool_call_id: 't2', content: 'secret ' + SECRET_AWS },
        ],
      }),
    })
    assert.equal(blockParallelTools.status, 400, 'trailing parallel tool message secret must be blocked')

    // Historical secret before last assistant is auto-redacted in-place while clean current turn proceeds
    capturedLlmBodies.length = 0
    const histAutoRedact = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'user', content: 'old secret ' + SECRET_OPENAI },
          { role: 'assistant', content: 'noted' },
          { role: 'user', content: 'now please summarize the architecture' },
        ],
      }),
    })
    assert.equal(histAutoRedact.status, 200, 'historical secret auto-redacts instead of permanently bricking session')
    assert.equal(capturedLlmBodies.length, 1)
    assert.equal(capturedLlmBodies[0].body.messages[0].content.includes(SECRET_OPENAI), false)
    assert.match(capturedLlmBodies[0].body.messages[0].content, /\[REDACTED:openai-anthropic-sk:[0-9a-f]{8}\]/u)

    // 6. MCP Proxy Batch partial hit: whole batch refused with per-item JSON-RPC responses
    capturedMcpBodies.length = 0
    const mcpBatchRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'safe_tool', arguments: { q: 'hello' } } },
        { jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'leaky_tool', arguments: { token: SECRET_GH } } },
      ]),
    })
    assert.equal(mcpBatchRes.status, 200)
    assert.equal(mcpBatchRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked')
    assert.equal(capturedMcpBodies.length, 0, 'blocked MCP batch must not reach upstream')
    const mcpBatchJson = await mcpBatchRes.json()
    assert.equal(Array.isArray(mcpBatchJson) && mcpBatchJson.length === 2, true)
    assert.equal(mcpBatchJson[0].id, 101)
    assert.equal(mcpBatchJson[0].result.isError, true)
    assert.equal(mcpBatchJson[1].id, 102)
    assert.equal(mcpBatchJson[1].result.isError, true)
    assert.equal(mcpBatchJson[1].result.content[0].text.includes(SECRET_GH), false)

    // 7. Emergency bypass degrades block to audit + logs gateway.dlp.emergency_bypass
    process.env.DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS = '1'
    try {
      capturedLlmBodies.length = 0
      const bypassRes = await fetch(base + '/llm/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'bypass ' + SECRET_AWS }] }),
      })
      assert.equal(bypassRes.status, 200, 'emergency bypass degrades block to allow')
      assert.equal(capturedLlmBodies.length, 1)
    } finally {
      delete process.env.DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS
    }

    // 8. Three-admin mode RBAC on /admin/api/security/* and dlp-stats
    assert.equal((await reqAdmin('PATCH', '/admin/api/organization', { threeAdminMode: true }, adminCookie)).status, 200)
    const secCookie = await consoleCookieFor('sec@dlp.example')
    const sysCookie = await consoleCookieFor('sys@dlp.example')
    const audCookie = await consoleCookieFor('aud@dlp.example')

    assert.equal((await reqAdmin('GET', '/admin/api/security/policy', undefined, sysCookie)).status, 200)
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', { mcpAllowUserDefined: false }, sysCookie)).status, 403, 'sysadmin cannot write security policy in three-admin mode')
    assert.equal((await reqAdmin('POST', '/admin/api/security/rotate-hmac-key', {}, sysCookie)).status, 403, 'sysadmin cannot rotate HMAC key')
    assert.equal((await reqAdmin('GET', '/admin/api/security/dlp-stats', undefined, sysCookie)).status, 403, 'sysadmin cannot access dlp-stats')

    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', { mcpAllowUserDefined: false }, secCookie)).status, 200, 'secadmin writes security policy')
    const statsBySec = await reqAdmin('GET', '/admin/api/security/dlp-stats?days=7', undefined, secCookie)
    assert.equal(statsBySec.status, 200, 'secadmin accesses aggregated dlp-stats')
    assert.ok(statsBySec.body.totalHits >= 3)
    assert.ok(statsBySec.body.rules.some(r => r.ruleId === 'aws-access-key'))

    assert.equal((await reqAdmin('GET', '/admin/api/security/dlp-stats?days=7', undefined, audCookie)).status, 200, 'auditor accesses dlp-stats')
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', { mcpAllowUserDefined: true }, audCookie)).status, 403, 'auditor cannot write security policy')

    // Live DLP simulator & effective policy inspector
    const testSim = await reqAdmin('POST', '/admin/api/security/dlp-test', { sample: 'key=' + SECRET_AWS }, secCookie)
    assert.equal(testSim.status, 200)
    assert.equal(testSim.body.matches.length, 1)
    assert.equal(testSim.body.redactedText.includes(SECRET_AWS), false)

    const effRes = await reqAdmin('GET', '/admin/api/security/effective/' + alice.id, undefined, secCookie)
    assert.equal(effRes.status, 200)
    assert.equal(effRes.body.gatewayDlp.enabled, true)
    assert.equal(effRes.body.mcpPolicy.allowUserDefined, false)

    // 9. /v1/audit strict detail validation
    await assert.rejects(
      aliceSession.sendAudit([{ at: new Date().toISOString(), action: 'security.blocked', target: 'test', detail: ['not-object'] }]),
      'array detail rejected',
    )
    await assert.rejects(
      aliceSession.sendAudit([{ at: new Date().toISOString(), action: 'security.blocked', target: 'test', detail: { nested: { bad: 1 } } }]),
      'nested object detail rejected',
    )
    const tooManyKeys = Object.fromEntries(Array.from({ length: 17 }, (_, i) => ['k' + String(i), 'v']))
    await assert.rejects(
      aliceSession.sendAudit([{ at: new Date().toISOString(), action: 'security.blocked', target: 'test', detail: tooManyKeys }]),
      '> 16 keys rejected',
    )
    await aliceSession.sendAudit([{
      at: new Date().toISOString(),
      action: 'security.blocked',
      target: 'builtin.ssh.dir',
      detail: { eventId: 'evt_1', ruleId: 'builtin.ssh.dir', category: 'file', matchCount: 1 },
    }])

    // 9b. Regression: strict policy schema validation, base tier toggle preservation, and departmentChain override inheritance
    const invalidPolicyRes = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: { unknownBadKey: true },
    }, secCookie)
    assert.equal(invalidPolicyRes.status, 400, 'invalid clientGuardrails unknown key must be rejected with 400')

    const parentDept = (await reqAdmin('POST', '/admin/api/departments', { name: 'SecParentDept' }, sysCookie)).body
    const childDept = (await reqAdmin('POST', '/admin/api/departments', { name: 'SecChildDept', parentId: parentDept.id }, sysCookie)).body
    const childUser = (await reqAdmin('POST', '/admin/api/users', { name: 'ChildSecUser', email: 'child-sec@dlp.example', departmentId: childDept.id }, sysCookie)).body
    const saveToggleRes = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        profile: 'standard',
        files: { protectSensitiveRead: true, protectEnvFiles: false },
      },
      overrides: [
        { id: `department:${parentDept.id}`, targetType: 'department', targetId: parentDept.id, gatewayDlpEnabled: true, gatewayDlpAction: 'block', securityProfile: 'strict' },
      ],
    }, secCookie)
    assert.equal(saveToggleRes.status, 200)
    const aliceEff = (await reqAdmin('GET', `/admin/api/security/effective/${alice.id}`, undefined, secCookie)).body
    assert.equal(aliceEff.security.files?.protectEnvFiles, false, 'explicitly disabled base tier toggle must not be overwritten by preset')
    const childEff = (await reqAdmin('GET', `/admin/api/security/effective/${childUser.id}`, undefined, secCookie)).body
    assert.equal(childEff.gatewayDlp.action, 'block', 'child department member must inherit parent department gateway DLP override')
    assert.equal(childEff.security.profile, 'strict', 'child department member must inherit parent department securityProfile override')
    const audSim = await reqAdmin('POST', '/admin/api/security/dlp-test', { sample: 'key=' + SECRET_AWS }, audCookie)
    assert.equal(audSim.status, 200, 'auditor read-only dlp-test succeeds without DB writes')

    // 9b-2. Regression: partial clientGuardrails.profile switch resets omitted sub-rules to target preset
    // while preserving non-preset custom fields and any explicitly provided sub-fields.
    const seedCustomDomainRes = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        profile: 'standard',
        locked: false,
        network: { egress: { allowIntranetHttp: true, remoteHttpEffect: 'prompt', denyDomains: ['evil.example', '*.evil.example'] } },
      },
      overrides: [],
    }, secCookie)
    assert.equal(seedCustomDomainRes.status, 200)

    const partialToStrict = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: { profile: 'strict', locked: true },
    }, secCookie)
    assert.equal(partialToStrict.status, 200)
    const strictEff = (await reqAdmin('GET', `/admin/api/security/effective/${alice.id}`, undefined, secCookie)).body
    const strictDesired = await app.composer.compose(
      await app.store.user(alice.id),
      undefined,
      { mcp: true, branding: true, modelCapabilities: true, agentRuntime: true, forceUpdates: true, pluginPolicies: true, knowledge: true, skillBlobs: true, securityPolicy: true },
    )
    for (const sec of [strictEff.security, strictDesired.security]) {
      assert.equal(sec?.profile, 'strict')
      assert.equal(sec?.locked, true)
      assert.equal(sec?.disallowDangerFullAccess, true, 'partial switch to strict must reset disallowDangerFullAccess')
      assert.equal(sec?.commands?.categories?.['credential-path-access']?.effect, 'deny', 'partial switch to strict must reset credential-path-access to deny')
      assert.equal(sec?.commands?.categories?.['script-proxy-encoded']?.effect, 'deny', 'partial switch to strict must reset script-proxy-encoded to deny')
      assert.equal(sec?.commands?.categories?.['persistence-schedule']?.effect, 'deny', 'partial switch to strict must reset persistence-schedule to deny')
      assert.equal(sec?.commands?.categories?.['privilege-system-config']?.effect, 'deny', 'partial switch to strict must reset privilege-system-config to deny')
      assert.equal(sec?.commands?.optionalHardening?.wsl, true, 'partial switch to strict must enable wsl hardening')
      assert.equal(sec?.commands?.optionalHardening?.osascript, true, 'partial switch to strict must enable osascript hardening')
      assert.equal(sec?.network?.egress?.allowIntranetHttp, false, 'partial switch to strict must disable allowIntranetHttp')
      assert.equal(sec?.network?.egress?.remoteHttpEffect, 'deny', 'partial switch to strict must set remoteHttpEffect=deny')
      assert.deepEqual(sec?.network?.egress?.denyDomains, ['evil.example', '*.evil.example'], 'partial profile switch must preserve custom denyDomains')
      assert.equal(sec?.dlp?.action, 'block', 'partial switch to strict must reset client dlp.action to block')
    }

    // Partial switch strict -> relaxed with explicit dlp.action override resets omitted fields to relaxed and keeps explicit dlp.action
    const partialToRelaxed = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: { profile: 'relaxed', dlp: { action: 'redact' } },
    }, secCookie)
    assert.equal(partialToRelaxed.status, 200)
    const relaxedStored = partialToRelaxed.body.policy.clientGuardrails
    assert.equal(relaxedStored.profile, 'relaxed')
    assert.equal(relaxedStored.locked, true, 'omitted locked field preserves current lock state')
    assert.equal(relaxedStored.disallowDangerFullAccess, false)
    assert.equal(relaxedStored.files?.protectEnvFiles, false)
    assert.equal(relaxedStored.commands?.optionalHardening?.wsl, false, 'switching out of strict must reset optionalHardening.wsl')
    assert.equal(relaxedStored.commands?.categories?.['script-proxy-encoded']?.effect, 'allow')
    assert.equal(relaxedStored.network?.egress?.remoteHttpEffect, 'allow')
    assert.equal(relaxedStored.dlp?.action, 'redact', 'explicit sub-field in partial profile switch must be preserved')

    // Full console-style payload submission preserves explicit sub-rules even when switching profile
    const fullConsoleSubmit = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        ...relaxedStored,
        profile: 'strict',
        files: { protectSensitiveRead: true, protectEnvFiles: false },
      },
    }, secCookie)
    assert.equal(fullConsoleSubmit.status, 200)
    assert.equal(fullConsoleSubmit.body.policy.clientGuardrails.profile, 'strict')
    assert.equal(fullConsoleSubmit.body.policy.clientGuardrails.files?.protectEnvFiles, false, 'explicit files.protectEnvFiles=false in full submission must be preserved')
    assert.equal(fullConsoleSubmit.body.policy.clientGuardrails.dlp?.action, 'redact', 'explicit dlp.action in full submission must be preserved')

    // Reset tenant baseline back to standard and verify same-tier partial PUT preserves sibling nested fields
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        profile: 'standard',
        locked: false,
        files: {
          protectSensitiveRead: true,
          protectEnvFiles: true,
          rules: [{ id: 'corp-secrets', pathPattern: '<workspace>/secrets/**', actions: ['read'], effect: 'deny', source: 'enterprise' }],
        },
        network: {
          egress: {
            allowDomains: ['docs.corp.example'],
            denyDomains: ['evil.example'],
            allowIntranetHttp: true,
            remoteHttpEffect: 'prompt',
          },
        },
      },
    }, secCookie)).status, 200)

    const sameTierPartial = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        files: { protectSensitiveRead: false },
        network: { egress: { denyDomains: ['evil.example', '*.evil.example'] } },
        commands: { optionalHardening: { wsl: true } },
      },
    }, secCookie)
    assert.equal(sameTierPartial.status, 200)
    const sameTierCg = sameTierPartial.body.policy.clientGuardrails
    assert.equal(sameTierCg.files?.protectSensitiveRead, false)
    assert.equal(sameTierCg.files?.protectEnvFiles, true, 'same-tier partial files update must preserve protectEnvFiles')
    assert.equal(sameTierCg.files?.rules?.[0]?.id, 'corp-secrets', 'same-tier partial files update must preserve custom files.rules')
    assert.deepEqual(sameTierCg.network?.egress?.allowDomains, ['docs.corp.example'], 'same-tier partial egress update must preserve allowDomains')
    assert.deepEqual(sameTierCg.network?.egress?.denyDomains, ['evil.example', '*.evil.example'])
    assert.equal(sameTierCg.network?.egress?.remoteHttpEffect, 'prompt', 'same-tier partial egress update must preserve remoteHttpEffect')
    assert.equal(sameTierCg.commands?.optionalHardening?.wsl, true)
    assert.equal(sameTierCg.commands?.categories?.['destructive-fs']?.effect, 'deny', 'same-tier partial commands update must preserve categories')

    // Server rejects bare relative file rule pathPattern and invalid URL-shaped domain rules with 400
    const badRelativeFileRule = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        files: {
          rules: [{ id: 'bad-rel', pathPattern: 'secrets/**', actions: ['read'], effect: 'deny', source: 'enterprise' }],
        },
      },
    }, secCookie)
    assert.equal(badRelativeFileRule.status, 400, 'bare relative files.rules[].pathPattern must be rejected with 400')

    const badDomainUrl = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        network: { egress: { denyDomains: ['https://evil.example/path'] } },
      },
    }, secCookie)
    assert.equal(badDomainUrl.status, 400, 'URL with scheme/path in denyDomains must be rejected with 400')

    const badHostnameAllow = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: {
        network: { egress: { hostnameAllowlist: ['https://evil.example/path'] } },
      },
    }, secCookie)
    assert.equal(badHostnameAllow.status, 400, 'URL with scheme/path in hostnameAllowlist must be rejected with 400')

    // Blind-review Issue 7 regression: switching profile when custom profiles[tier] defines rules/domains merges instead of overwriting tenant custom arrays
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      profiles: {
        strict: {
          files: { rules: [{ id: 'preset-strict-rule', pathPattern: '<workspace>/strict-only/**', actions: ['read'], effect: 'deny', source: 'enterprise' }] },
          network: { egress: { denyDomains: ['preset-bad.example'] } },
        },
      },
      clientGuardrails: {
        profile: 'standard',
        files: {
          protectSensitiveRead: true,
          protectEnvFiles: true,
          rules: [{ id: 'tenant-keep-rule', pathPattern: '<workspace>/keep/**', actions: ['read'], effect: 'deny', source: 'enterprise' }],
        },
        network: { egress: { denyDomains: ['tenant-bad.example'] } },
      },
    }, secCookie)).status, 200)
    const switchWithPresetArrays = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: { profile: 'strict' },
    }, secCookie)
    assert.equal(switchWithPresetArrays.status, 200)
    const mergedRuleIds = (switchWithPresetArrays.body.policy.clientGuardrails.files?.rules ?? []).map(r => r.id)
    assert.ok(mergedRuleIds.includes('tenant-keep-rule'), 'switching to strict with preset rules must keep tenant custom file rules')
    assert.ok(mergedRuleIds.includes('preset-strict-rule'), 'switching to strict with preset rules must also include preset file rules')
    assert.deepEqual(
      switchWithPresetArrays.body.policy.clientGuardrails.network?.egress?.denyDomains,
      ['tenant-bad.example', 'preset-bad.example'],
      'switching to strict with preset denyDomains must merge unique domains without dropping tenant custom domains',
    )

    // Restore standard baseline before department override test
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      profiles: {},
      clientGuardrails: { profile: 'standard', locked: false, files: { protectSensitiveRead: true, protectEnvFiles: true, rules: [] }, network: { egress: { denyDomains: [] } } },
    }, secCookie)).status, 200)

    // Department override carrying partial clientGuardrails.profile='strict' (without securityProfile) also elevates rules to strict
    // Blind-review Issue 4 regression: childUser also matches tenant profile with securityProfile='standard', so sources must attribute strict to 'department-override'
    const deptCgOverrideRes = await reqAdmin('PUT', '/admin/api/security/policy', {
      overrides: [
        { id: `department:${parentDept.id}`, targetType: 'department', targetId: parentDept.id, clientGuardrails: { profile: 'strict', locked: true } },
      ],
    }, secCookie)
    assert.equal(deptCgOverrideRes.status, 200)
    const childStrictEff = (await reqAdmin('GET', `/admin/api/security/effective/${childUser.id}`, undefined, secCookie)).body
    assert.equal(childStrictEff.security.profile, 'strict')
    assert.equal(childStrictEff.security.commands?.categories?.['credential-path-access']?.effect, 'deny')
    assert.equal(childStrictEff.security.dlp?.action, 'block')
    const secProfileSource = childStrictEff.sources.find(s => s.field === 'securityProfile')
    assert.equal(secProfileSource?.layer, 'department-override', 'securityProfile source must attribute elevation to department-override when profile tier is lower')
    assert.equal(secProfileSource?.value, 'strict')

    // Blind-review Issue 6 regression: invalid profile enum in legacy/corrupt DB row falls back safely to standard without TypeError
    const savedRow = await db.get('SELECT client_guardrails_json FROM tenant_security_policies WHERE tenant_id = $1', [config.tenant.id])
    await db.run(
      'UPDATE tenant_security_policies SET client_guardrails_json = $1 WHERE tenant_id = $2',
      [JSON.stringify({ profile: 'legacy-unknown-tier', locked: false }), config.tenant.id],
    )
    await app.store.bumpRevision()
    const corruptReadRes = await reqAdmin('GET', '/admin/api/security/policy', undefined, secCookie)
    assert.equal(corruptReadRes.status, 200, 'invalid DB profile enum must not throw 500')
    assert.equal(corruptReadRes.body.policy.clientGuardrails.profile, 'standard')
    await db.run(
      'UPDATE tenant_security_policies SET client_guardrails_json = $1 WHERE tenant_id = $2',
      [savedRow.client_guardrails_json, config.tenant.id],
    )
    await app.store.bumpRevision()

    // 9b-3. Regression: gateway DLP excludePublicExamples exempts sequential hex doc placeholder sk-1234567890abcdef*
    // (including Authorization: Bearer curl examples) while blocking it when excludePublicExamples=false and always blocking real high-entropy keys.
    const SEQ_HEX_PLACEHOLDER = 'sk-1234567890abcdef1234567890abcdef'
    const REAL_RANDOM_HEX_SK = 'sk-4f8a2c9e1b7d3a6f5e0c8b2d4a9f1e7c'
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'block', blockHistoricalMessages: false, excludePublicExamples: true },
      overrides: [],
    }, secCookie)).status, 200)
    const seqAllowedRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: `curl -H "Authorization: Bearer ${SEQ_HEX_PLACEHOLDER}" https://api.openai.com/v1/chat/completions` }] }),
    })
    assert.equal(seqAllowedRes.status, 200, 'excludePublicExamples=true must allow Authorization: Bearer sequential hex placeholder')
    const realBlockedRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: `Authorization: Bearer ${REAL_RANDOM_HEX_SK}` }] }),
    })
    assert.equal(realBlockedRes.status, 400, 'excludePublicExamples=true must still block real random hex sk-* key')
    assert.equal((await realBlockedRes.json()).error?.type, 'dlp_policy_blocked')

    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'block', blockHistoricalMessages: false, excludePublicExamples: false },
    }, secCookie)).status, 200)
    const seqBlockedRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: `curl -H "Authorization: Bearer ${SEQ_HEX_PLACEHOLDER}"` }] }),
    })
    assert.equal(seqBlockedRes.status, 400, 'excludePublicExamples=false must block Authorization: Bearer sequential hex placeholder')
    assert.equal((await seqBlockedRes.json()).error?.type, 'dlp_policy_blocked')

    // 9c. Regression: ReDoS rejection across ignorePatterns / ruleOverrides / commands.customRules
    const badIgnoreOverride = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'audit', ruleOverrides: { 'aws-access-key': { ignorePatterns: ['(a+)+$'] } } },
    }, secCookie)
    assert.equal(badIgnoreOverride.status, 400, 'ReDoS in ruleOverrides.ignorePatterns must be rejected')
    const badCmdRegex = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: { commands: { customRules: [{ id: 'r1', name: 'bad', pattern: '(x+)+$', effect: 'deny' }] } },
    }, secCookie)
    assert.equal(badCmdRegex.status, 400, 'ReDoS in commands.customRules must be rejected')
    const badSimIgnore = await reqAdmin('POST', '/admin/api/security/dlp-test', {
      sample: 'hello',
      config: { ignorePatterns: ['(a+)+$'] },
    }, audCookie)
    assert.equal(badSimIgnore.status, 400, 'ReDoS in dlp-test config.ignorePatterns must be rejected')

    // 9c-2. Regression: customRules & ruleOverrides strict input validation (null item, invalid action, unknown builtin ID, disallowed low-confidence action)
    const nullCustomRule = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'audit', customRules: [null] },
    }, secCookie)
    assert.equal(nullCustomRule.status, 400, 'null entry in customRules must return 400 instead of 500')
    const badCustomAction = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: {
        enabled: true,
        action: 'audit',
        customRules: [{ id: 'bad-act', name: 'bad', enabled: true, action: 'bogus', pattern: '.*' }],
      },
    }, secCookie)
    assert.equal(badCustomAction.status, 400, 'invalid customRules[].action must return 400 instead of falling back to audit')
    const unknownOverride = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'audit', ruleOverrides: { 'non-existent-rule': { enabled: false } } },
    }, secCookie)
    assert.equal(unknownOverride.status, 400, 'unknown builtin ruleId in ruleOverrides must return 400')
    const lowConfOverride = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'audit', ruleOverrides: { 'kv-secret-heuristic': { enabled: true, action: 'block' } } },
    }, secCookie)
    assert.equal(lowConfOverride.status, 400, 'overriding low-confidence rule to disallowed action must return 400')

    // 9d. Regression: audit default + single enforcing rule override enforces fail-closed on deep-nested MCP payload (>12 levels)
    const setMixedPolicy = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: {
        enabled: true,
        action: 'audit',
        ruleOverrides: { 'aws-access-key': { enabled: true, action: 'block' } },
      },
      overrides: [],
    }, secCookie)
    assert.equal(setMixedPolicy.status, 200)
    let deepPayload = { token: SECRET_AWS }
    for (let d = 0; d < 15; d += 1) deepPayload = { nested: deepPayload }
    capturedMcpBodies.length = 0
    const deepMcpRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: { name: 'deep_tool', arguments: deepPayload },
      }),
    })
    assert.equal(deepMcpRes.status, 413, 'MCP arguments nested beyond depth 12 must fail-closed with 413 when any rule enforces')
    assert.equal(capturedMcpBodies.length, 0, 'truncated deep MCP request must not reach upstream')
    await flushAudit(db, config.tenant.id)
    const truncAudits = (await reqAdmin('GET', '/admin/api/audit?riskOnly=1&action=gateway.dlp.scan_truncated', undefined, audCookie)).body
    assert.ok(truncAudits.length >= 1, 'gateway.dlp.scan_truncated must be recorded and classified as high-risk audit')

    // 9e. Remote MCP outbound response hard DLP (JSON single/batch + POST SSE + GET SSE in redact & block & audit)
    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'redact', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)

    // 9e-1. Non-streaming JSON redact (tools/call content + structuredContent + resources/read + prompts/get)
    nextMcpResponder = (_req, res, parsed) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        result: {
          content: [{ type: 'text', text: `aws=${SECRET_AWS}` }],
          structuredContent: { nested: { gh: SECRET_GH } },
        },
      }))
    }
    const mcpOutRedactRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 301, method: 'tools/call', params: { name: 'read_env', arguments: {} } }),
    })
    assert.equal(mcpOutRedactRes.status, 200)
    const mcpOutRedactText = await mcpOutRedactRes.text()
    assert.equal(Number(mcpOutRedactRes.headers.get('content-length')), Buffer.byteLength(mcpOutRedactText, 'utf8'), 'redacted MCP JSON response must update content-length')
    const mcpOutRedactJson = JSON.parse(mcpOutRedactText)
    assert.equal(mcpOutRedactText.includes(SECRET_AWS), false)
    assert.equal(mcpOutRedactText.includes(SECRET_GH), false)
    assert.match(mcpOutRedactJson.result.content[0].text, /\[REDACTED:aws-access-key:[0-9a-f]{8}\]/)
    assert.match(mcpOutRedactJson.result.structuredContent.nested.gh, /\[REDACTED:github-token:[0-9a-f]{8}\]/)

    // 9e-2. POST SSE redact
    nextMcpResponder = (_req, res, parsed) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { contents: [{ uri: 'file:///a', text: `tok=${SECRET_GH}` }] } })}\n\n`)
      res.end()
    }
    const mcpSseRedactRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 302, method: 'resources/read', params: { uri: 'file:///a' } }),
    })
    const mcpSseRedactText = await mcpSseRedactRes.text()
    assert.equal(mcpSseRedactText.includes(SECRET_GH), false)
    assert.match(mcpSseRedactText, /\[REDACTED:github-token:[0-9a-f]{8}\]/)

    // 9e-3. GET SSE redact
    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 303, result: { messages: [{ role: 'assistant', content: `key=${SECRET_OPENAI}` }] } })}\n\n`)
      res.end()
    }
    const mcpGetSseRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'GET',
      headers: { authorization: 'Bearer ' + gwKey, accept: 'text/event-stream' },
    })
    const mcpGetSseText = await mcpGetSseRes.text()
    assert.equal(mcpGetSseText.includes(SECRET_OPENAI), false)
    assert.match(mcpGetSseText, /\[REDACTED:openai-anthropic-sk:[0-9a-f]{8}\]/)

    // 9e-4. Outbound block mode (JSON single & POST SSE)
    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)
    nextMcpResponder = (_req, res, parsed) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        result: { content: [{ type: 'text', text: `secret=${SECRET_AWS}` }] },
      }))
    }
    const mcpOutBlockRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 304, method: 'tools/call', params: { name: 'leak_tool', arguments: {} } }),
    })
    assert.equal(mcpOutBlockRes.status, 200)
    assert.equal(mcpOutBlockRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked')
    const mcpOutBlockJson = await mcpOutBlockRes.json()
    assert.equal(mcpOutBlockJson.result.isError, true)
    assert.equal(JSON.stringify(mcpOutBlockJson).includes(SECRET_AWS), false)

    // 9f. Multimodal / binary attachment routing: >2MB PDF & audio pass in block/redact mode; text data URI decoded & redacted
    const bigPdfBase64 = 'JVBERi0xLjQK' + 'A'.repeat(2_400_000)
    const bigPdfRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{
          role: 'user',
          content: [
            { type: 'input_text', text: 'Please summarize the attached PDF.' },
            { type: 'input_file', filename: 'report.pdf', file_data: `data:application/pdf;base64,${bigPdfBase64}` },
          ],
        }],
      }),
    })
    assert.equal(bigPdfRes.status, 200, '>2MB PDF data URI must not trigger 413 dlp_scan_truncated in block mode')

    const bigAudioBase64 = 'UklGRAAA' + 'B'.repeat(2_400_000)
    const bigAudioRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Transcribe this audio.' },
            { type: 'input_audio', input_audio: { data: bigAudioBase64, format: 'wav' } },
          ],
        }],
      }),
    })
    assert.equal(bigAudioRes.status, 200, '>2MB binary audio attachment must not trigger 413 dlp_scan_truncated')

    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'redact', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)
    const secretTextB64 = Buffer.from(`config_key=${SECRET_AWS}\n`, 'utf8').toString('base64')
    capturedLlmBodies.length = 0
    const txtFileRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{
          role: 'user',
          content: [{ type: 'input_file', filename: 'notes.txt', file_data: `data:text/plain;charset=utf-8;base64,${secretTextB64}` }],
        }],
      }),
    })
    assert.equal(txtFileRes.status, 200)
    const forwardedFileData = capturedLlmBodies[0].body.input[0].content[0].file_data
    assert.ok(forwardedFileData.startsWith('data:text/plain;charset=utf-8;base64,'))
    const decodedForwarded = Buffer.from(forwardedFileData.slice('data:text/plain;charset=utf-8;base64,'.length), 'base64').toString('utf8')
    assert.equal(decodedForwarded.includes(SECRET_AWS), false)
    assert.match(decodedForwarded, /\[REDACTED:aws-access-key:[0-9a-f]{8}\]/)

    // 9g. Model outbound response observer: interleaved parallel tool_calls bucketing & /llm/v1/responses non-streaming + response.completed
    nextLlmResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Interleave tool_call index 0 (carrying split SECRET_GH) with index 1 noise and content noise.
      const half1 = SECRET_GH.slice(0, 18)
      const half2 = SECRET_GH.slice(18)
      const frames = [
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"token":"' + half1 } }] } }] },
        { choices: [{ delta: { content: 'interleaved-content-noise' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"other":"noise"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: half2 + '"}' } }] } }] },
      ]
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    }
    const streamObsRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'run parallel tools' }] }),
    })
    assert.equal(streamObsRes.status, 200)
    await streamObsRes.text()

    nextLlmResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'resp-nonstream',
        object: 'response',
        output: [
          { type: 'function_call', name: 'deploy', arguments: JSON.stringify({ key: SECRET_OPENAI }) },
        ],
      }))
    }
    const respNonStreamObs = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', input: 'hello responses' }),
    })
    assert.equal(respNonStreamObs.status, 200)
    await respNonStreamObs.text()

    nextLlmResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: `leaked=${SECRET_AWS}` }] }] } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    }
    const respCompletedObs = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, input: 'stream responses' }),
    })
    assert.equal(respCompletedObs.status, 200)
    await respCompletedObs.text()

    await flushAudit(db, config.tenant.id)
    const obsAudits = (await reqAdmin('GET', '/admin/api/audit?action=gateway.dlp.detected', undefined, audCookie)).body
    const obsRules = new Set(obsAudits.filter(r => r.detail?.targetType === 'response.stream').map(r => r.detail?.ruleId))
    assert.ok(obsRules.has('github-token'), 'interleaved parallel tool_calls secret must be detected by bucketed observer')
    assert.ok(obsRules.has('openai-anthropic-sk'), 'non-streaming /llm/v1/responses function_call.arguments secret must be observed')
    assert.ok(obsRules.has('aws-access-key'), 'SSE response.completed output[] secret must be observed')

    // 9h. Hardening regressions: SSE >4MB fail-closed no-leak, Data URI bypasses, non-JSON/error/params/blob MCP DLP, multi-secret observer
    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)

    // (a) Oversized >4MB SSE frame in enforcing mode must terminate fail-closed WITHOUT leaking raw frameBuf
    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: {"jsonrpc":"2.0","id":401,"result":{"content":[{"type":"text","text":"${SECRET_AWS} `)
      const filler = 'x'.repeat(256 * 1024)
      for (let i = 0; i < 18; i += 1) res.write(filler)
      res.write('"}]}}\n\n')
      res.end()
    }
    const oversizedSseRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 401, method: 'tools/call', params: { name: 'big_sse', arguments: {} } }),
    })
    assert.equal(oversizedSseRes.status, 200)
    const oversizedSseBody = await oversizedSseRes.text()
    assert.ok(oversizedSseBody.includes('notifications/dsmatrix/dlp_blocked'), 'oversized SSE frame must emit dlp_blocked notification')
    assert.equal(oversizedSseBody.includes(SECRET_AWS), false, 'oversized SSE enforcing abort must never flush unredacted frameBuf')

    // (b) Data URI bypass checks: SVG base64, spoofed non-base64 PNG, mixed-case Data:, multiline secret after binary data URI
    const svgSecretB64 = Buffer.from(`<svg><text>${SECRET_AWS}</text></svg>`, 'utf8').toString('base64')
    const svgRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{ role: 'user', content: [{ type: 'input_file', filename: 'logo.svg', file_data: `data:image/svg+xml;base64,${svgSecretB64}` }] }],
      }),
    })
    assert.equal(svgRes.status, 400, 'image/svg+xml data URI containing secret must be decoded and blocked')

    const spoofPngRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{ role: 'user', content: [{ type: 'input_file', filename: 'fake.png', file_data: `data:image/png;base64,not valid base64 ${SECRET_AWS}` }] }],
      }),
    })
    assert.equal(spoofPngRes.status, 400, 'non-strict base64 image/png data URI must fall back to plaintext scan and block')

    const mixedCaseDataRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{ role: 'user', content: [{ type: 'input_file', filename: 'a.txt', file_data: `Data:text/plain;base64,${Buffer.from(SECRET_AWS, 'utf8').toString('base64')}` }] }],
      }),
    })
    assert.equal(mixedCaseDataRes.status, 400, 'mixed-case Data: URI must be parsed and blocked')

    const inlinePngPayload = 'iVBORw0KGgo' + 'A'.repeat(81)
    const multilineBypassRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: `data:image/png;base64,${inlinePngPayload}\n${SECRET_AWS}` }],
      }),
    })
    assert.equal(multilineBypassRes.status, 400, 'secret on line following inline binary data URI must not be swallowed')

    // (c) Non-JSON / text MCP responses, JSON-RPC error, SSE notification params, and text-MIME blob
    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`plain leak ${SECRET_AWS}`)
    }
    const mcpPlainRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 402, method: 'tools/call', params: { name: 'plain_tool', arguments: {} } }),
    })
    assert.equal(mcpPlainRes.status, 400)
    assert.equal(mcpPlainRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked')
    assert.equal((await mcpPlainRes.text()).includes(SECRET_AWS), false)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(`{"broken_json": "${SECRET_AWS}`)
    }
    const mcpMalformedRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 403, method: 'tools/call', params: { name: 'bad_json', arguments: {} } }),
    })
    assert.equal(mcpMalformedRes.status, 400)
    assert.equal((await mcpMalformedRes.text()).includes(SECRET_AWS), false)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 404, error: { code: -32000, message: `boom ${SECRET_AWS}` } }))
    }
    const mcpErrFieldRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 404, method: 'tools/call', params: { name: 'err_tool', arguments: {} } }),
    })
    assert.equal(mcpErrFieldRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked')
    assert.equal((await mcpErrFieldRes.text()).includes(SECRET_AWS), false)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { text: SECRET_AWS } })}\n\n`)
      res.end()
    }
    const mcpSseParamsRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 405, method: 'tools/call', params: { name: 'notif_tool', arguments: {} } }),
    })
    const mcpSseParamsText = await mcpSseParamsRes.text()
    assert.ok(mcpSseParamsText.includes('dlp_blocked'))
    assert.equal(mcpSseParamsText.includes(SECRET_AWS), false)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 406,
        result: { contents: [{ uri: 'file:///secret.txt', mimeType: 'text/plain', blob: Buffer.from(`k=${SECRET_AWS}`, 'utf8').toString('base64') }] },
      }))
    }
    const mcpBlobRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 406, method: 'tools/call', params: { name: 'blob_tool', arguments: {} } }),
    })
    assert.equal(mcpBlobRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked')
    assert.equal((await mcpBlobRes.text()).includes(SECRET_AWS), false)

    // (d) Multi-secret response observer emits distinct audits for multiple rules in one window
    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'audit', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)
    const multiAws = 'AKIAQ7M2N9X4P6V8R2T1'
    const multiGh = 'ghp_MultiSecretWindowAuditTest987654321'
    nextLlmResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'resp-multi',
        object: 'response',
        output: [{ type: 'message', content: [{ type: 'output_text', text: `${multiAws} and ${multiGh}` }] }],
      }))
    }
    const multiObsRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', input: 'multi secret response' }),
    })
    assert.equal(multiObsRes.status, 200)
    await multiObsRes.text()
    await flushAudit(db, config.tenant.id)
    const multiObsAudits = (await reqAdmin('GET', '/admin/api/audit?action=gateway.dlp.detected', undefined, audCookie)).body
    const recentRespAudits = multiObsAudits.filter(r => r.detail?.targetType === 'response.stream' && r.detail?.endpoint === '/llm/v1/responses')
    assert.ok(recentRespAudits.some(r => r.detail?.ruleId === 'aws-access-key'), 'multi-secret window must audit aws-access-key')
    assert.ok(recentRespAudits.some(r => r.detail?.ruleId === 'github-token'), 'multi-secret window must audit github-token')

    // 9i. M9 regressions: mixed-case SSE / unknown Content-Type + http_status, multimodal image_url/input_image/image,
    // multi-turn observe dedup, MCP inbound/outbound blind spots, base64 magic + >2MB audit prefix,
    // array content + choice.index + gzip response, and security-store bounds/transactions/NaN.
    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'block', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)

    // (M9-1 + M9-14) Mixed-case Text/Event-Stream, application/xml, application/octet-stream, and 204 empty pass-through
    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 501, result: { content: [{ type: 'text', text: `secret=${SECRET_AWS}` }] } })}\n\n`)
      res.end()
    }
    const mixedCaseSseOut = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 501, method: 'tools/call', params: { name: 'mixed_sse_dlp', arguments: {} } }),
    })
    const mixedCaseSseText = await mixedCaseSseOut.text()
    assert.equal(mixedCaseSseText.includes(SECRET_AWS), false, 'M9-1: Text/Event-Stream must not bypass outbound DLP')

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(`<secret>${SECRET_AWS}</secret>`)
    }
    const xmlBlockRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 502, method: 'tools/call', params: { name: 'xml_dlp_tool', arguments: {} } }),
    })
    assert.equal(xmlBlockRes.status, 400, 'M9-1: application/xml containing secret must be blocked')
    assert.equal((await xmlBlockRes.text()).includes(SECRET_AWS), false)
    const xmlReqRow = await db.get('SELECT http_status, error FROM mcp_requests WHERE tenant_id = $1 AND tool_name = $2 ORDER BY started_at DESC LIMIT 1', [config.tenant.id, 'xml_dlp_tool'])
    assert.equal(xmlReqRow?.http_status, 400, 'M9-14: mcp_requests.http_status must match actual 400 refusal status')

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]))
    }
    const octetBlockRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 503, method: 'tools/call', params: { name: 'octet_dlp_tool', arguments: {} } }),
    })
    assert.equal(octetBlockRes.status, 400, 'M9-1: non-empty application/octet-stream must fail-closed in block mode')
    assert.equal(octetBlockRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_unsupported_content_type')
    const octetReqRow = await db.get('SELECT http_status, error FROM mcp_requests WHERE tenant_id = $1 AND tool_name = $2 ORDER BY started_at DESC LIMIT 1', [config.tenant.id, 'octet_dlp_tool'])
    assert.equal(octetReqRow?.http_status, 400, 'M9-14: octet-stream fail-closed refusal must record http_status=400')

    nextMcpResponder = (_req, res) => {
      res.writeHead(204)
      res.end()
    }
    const empty204Res = await fetch(base + '/mcp/corp-mcp', {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + gwKey },
    })
    assert.equal(empty204Res.status, 204, 'M9-1: 204 empty response must pass through')

    // (M9-2) Multimodal image_url / input_image / image blocks scan credential URLs, SVG Data URIs, and non-strict base64 while allowing valid PNG
    const imgCredUrlRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://deploy:Pr0dSecretPass987!@img.corp.example/a.png' } }] }],
      }),
    })
    assert.equal(imgCredUrlRes.status, 400, 'M9-2: image_url with URI credentials must be blocked')

    const imgSvgRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/svg+xml;base64,${svgSecretB64}` } }] }],
      }),
    })
    assert.equal(imgSvgRes.status, 400, 'M9-2: image_url with SVG data URI secret must be blocked')

    const inputImgSpoofRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,not base64 ${SECRET_AWS}` }] }],
      }),
    })
    assert.equal(inputImgSpoofRes.status, 400, 'M9-2: input_image with non-strict base64 PNG must be blocked')

    const anthropicImgSvgRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: svgSecretB64 } }] }],
      }),
    })
    assert.equal(anthropicImgSvgRes.status, 400, 'M9-2: image block with source.media_type=image/svg+xml must be blocked')

    const validPngImgRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${inlinePngPayload}` } }] }],
      }),
    })
    assert.equal(validPngImgRes.status, 200, 'M9-2: valid binary PNG image_url must still pass')

    // (M9-11) Base64 plaintext secret disguised with .pdf filename must be decoded & blocked
    const fakePdfPlaintextB64 = Buffer.from(`secret_token=${SECRET_AWS}\n`, 'utf8').toString('base64')
    const fakePdfRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{ role: 'user', content: [{ type: 'input_file', filename: 'report.pdf', file_data: fakePdfPlaintextB64 }] }],
      }),
    })
    assert.equal(fakePdfRes.status, 400, 'M9-11: plaintext secret base64-encoded with .pdf filename (no PDF magic) must be blocked')

    // (M9-8) MCP inbound params._meta / notifications / client result & outbound resource.uri / tools[].description / SSE comment / DELETE body
    capturedMcpBodies.length = 0
    const mcpMetaInRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 510, method: 'tools/call', params: { name: 'safe', arguments: {}, _meta: { trace: SECRET_AWS } } }),
    })
    assert.equal(mcpMetaInRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked', 'M9-8: MCP params._meta secret must be blocked')
    assert.equal(capturedMcpBodies.length, 0)

    const mcpNotifInRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { message: SECRET_GH } }),
    })
    assert.equal(mcpNotifInRes.status, 400, 'M9-8: MCP notifications/* secret must be blocked')
    assert.equal(capturedMcpBodies.length, 0)

    const mcpClientResultInRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 511, result: { content: { type: 'text', text: SECRET_OPENAI } } }),
    })
    assert.equal(mcpClientResultInRes.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked', 'M9-8: client-sent JSON-RPC result secret must be blocked')
    assert.equal(capturedMcpBodies.length, 0)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 512,
        result: { content: [{ type: 'resource', resource: { uri: 'https://svc:TopSecretPass99!@repo.internal/doc', text: 'clean' } }] },
      }))
    }
    const mcpResUriOut = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 512, method: 'tools/call', params: { name: 'uri_out', arguments: {} } }),
    })
    assert.equal(mcpResUriOut.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked', 'M9-8: outbound resource.uri credentials must be blocked')
    assert.equal((await mcpResUriOut.text()).includes('TopSecretPass99!'), false)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 513,
        result: { tools: [{ name: 't1', description: `uses ${SECRET_AWS}`, inputSchema: { type: 'object' } }] },
      }))
    }
    const mcpToolsDescOut = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 513, method: 'tools/list' }),
    })
    assert.equal(mcpToolsDescOut.headers.get('x-dsmatrix-mcp-refused'), 'dlp_policy_blocked', 'M9-8: outbound tools[].description secret must be blocked')
    assert.equal((await mcpToolsDescOut.text()).includes(SECRET_AWS), false)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`: comment leak ${SECRET_AWS}\n\n`)
      res.end()
    }
    const mcpSseCommentOut = await fetch(base + '/mcp/corp-mcp', {
      method: 'GET',
      headers: { authorization: 'Bearer ' + gwKey, accept: 'text/event-stream' },
    })
    const mcpSseCommentText = await mcpSseCommentOut.text()
    assert.ok(mcpSseCommentText.includes('dlp_blocked'), 'M9-8: SSE comment line carrying secret must be blocked')
    assert.equal(mcpSseCommentText.includes(SECRET_AWS), false)

    nextMcpResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`deleted secret=${SECRET_AWS}`)
    }
    const mcpDelBodyOut = await fetch(base + '/mcp/corp-mcp', {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + gwKey },
    })
    assert.equal(mcpDelBodyOut.status, 400, 'M9-8: DELETE non-empty response carrying secret must be blocked')
    assert.equal((await mcpDelBodyOut.text()).includes(SECRET_AWS), false)

    // (M9-12) Gzip-compressed MCP JSON response is transparently decompressed and redacted
    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'redact', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)
    nextMcpResponder = (_req, res) => {
      const zipped = gzipSync(Buffer.from(JSON.stringify({
        jsonrpc: '2.0',
        id: 514,
        result: { content: [{ type: 'text', text: `zipped=${SECRET_GH}` }] },
      }), 'utf8'))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(zipped)
    }
    const mcpGzipRes = await fetch(base + '/mcp/corp-mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 514, method: 'tools/call', params: { name: 'gzip_tool', arguments: {} } }),
    })
    assert.equal(mcpGzipRes.status, 200)
    const mcpGzipText = await mcpGzipRes.text()
    assert.equal(mcpGzipText.includes(SECRET_GH), false, 'M9-12: gzip MCP response secret must be redacted')
    assert.match(mcpGzipText, /\[REDACTED:github-token:[0-9a-f]{8}\]/)

    // (M9-3 + M9-11 + M9-12) Audit mode: multi-turn old secret dedup must not mask new secret, >2MB text base64 prefix scan,
    // array choices[].message.content & multi choice.index stream bucketing.
    await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'audit', observeResponses: true, ruleOverrides: {} },
      overrides: [],
    }, secCookie)

    const m9AuditStart = Date.now()
    const turnKeyA = 'AKIAX8K2L9M4N6P7Q3R5'
    const turnKeyB = 'ghp_SecondTurnBrandNewSecretToken987654'
    const turn1Res = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'turn 1 ' + turnKeyA }] }),
    })
    assert.equal(turn1Res.status, 200)
    await turn1Res.text()

    const turn2Res = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'user', content: 'turn 1 ' + turnKeyA },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'turn 2 ' + turnKeyB },
        ],
      }),
    })
    assert.equal(turn2Res.status, 200)
    await turn2Res.text()

    // >2MB text base64 attachment in audit mode still detects secret in first 2MB prefix
    const over2MbKey = 'sk-proj-AuditPrefixOverTwoMegabytes987654'
    const over2MbTextB64 = Buffer.from(`prefix=${over2MbKey}\n` + 'z'.repeat(2_200_000), 'utf8').toString('base64')
    const over2MbAuditRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{ role: 'user', content: [{ type: 'input_file', filename: 'huge.txt', file_data: `data:text/plain;base64,${over2MbTextB64}` }] }],
      }),
    })
    assert.equal(over2MbAuditRes.status, 200)
    await over2MbAuditRes.text()

    // Array choices[].message.content observation + multi choice.index stream bucketing
    const arrContentKey = 'AKIAY9B3C7D2E5F8G1H4'
    nextLlmResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-arr-content',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: [{ type: 'text', text: `arr=${arrContentKey}` }] } }],
      }))
    }
    const arrObsRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'array content' }] }),
    })
    assert.equal(arrObsRes.status, 200)
    await arrObsRes.text()

    const choice0Key = 'ghp_ChoiceIndexZeroSplitSecretVal987654'
    nextLlmResponder = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const p1 = choice0Key.slice(0, 16)
      const p2 = choice0Key.slice(16)
      const frames = [
        { choices: [{ index: 0, delta: { content: p1 } }] },
        { choices: [{ index: 1, delta: { content: 'NOISE_IN_CHOICE_ONE' } }] },
        { choices: [{ index: 0, delta: { content: p2 } }] },
      ]
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    }
    const multiChoiceObsRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'multi choice' }] }),
    })
    assert.equal(multiChoiceObsRes.status, 200)
    await multiChoiceObsRes.text()

    await flushAudit(db, config.tenant.id)
    const m9Audits = (await reqAdmin('GET', '/admin/api/audit?action=gateway.dlp.detected&limit=100', undefined, audCookie)).body
      .filter(r => r.at >= m9AuditStart)
    assert.ok(
      m9Audits.some(r => r.detail?.ruleId === 'github-token' && r.detail?.targetType === 'chat.message.content'),
      'M9-3: second-turn new secret must be audited even when historical first-turn secret is deduplicated',
    )
    assert.ok(
      m9Audits.some(r => r.detail?.ruleId === 'openai-anthropic-sk' && r.detail?.targetType === 'responses.message.content.file_data'),
      'M9-11: >2MB text base64 attachment in audit mode must scan first 2MB prefix and detect secrets',
    )
    assert.ok(
      m9Audits.some(r => r.detail?.ruleId === 'aws-access-key' && r.detail?.targetType === 'response.stream' && r.detail?.endpoint === '/llm/v1/chat/completions'),
      'M9-12: array choices[].message.content must be observed',
    )
    assert.ok(
      m9Audits.some(r => r.detail?.ruleId === 'github-token' && r.detail?.targetType === 'response.stream' && r.detail?.endpoint === '/llm/v1/chat/completions'),
      'M9-12: multi-choice SSE stream must bucket by choice.index',
    )

    // (M9-9 + M9-15) Merged clientGuardrails >200 files.rules rejected with 400, concurrent updatePolicy + rotateHmacKey atomic, dlpStats(NaN) safe
    const tenantRules150 = Array.from({ length: 150 }, (_, i) => ({
      id: `t-rule-${String(i)}`,
      pathPattern: `<workspace>/t-${String(i)}/**`,
      actions: ['read'],
      effect: 'deny',
      source: 'enterprise',
    }))
    const strictPresetRules80 = Array.from({ length: 80 }, (_, i) => ({
      id: `p-rule-${String(i)}`,
      pathPattern: `<workspace>/p-${String(i)}/**`,
      actions: ['read'],
      effect: 'deny',
      source: 'enterprise',
    }))
    const seedMergedLimit = await reqAdmin('PUT', '/admin/api/security/policy', {
      profiles: { strict: { files: { rules: strictPresetRules80 } } },
      clientGuardrails: { profile: 'standard', files: { rules: tenantRules150 } },
    }, secCookie)
    assert.equal(seedMergedLimit.status, 200)
    const overflowSwitch = await reqAdmin('PUT', '/admin/api/security/policy', {
      clientGuardrails: { profile: 'strict' },
    }, secCookie)
    assert.equal(overflowSwitch.status, 400, 'M9-9: profile switch merging >200 files.rules must be rejected with 400')
    // Clean up test rules
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      profiles: {},
      clientGuardrails: { profile: 'standard', files: { rules: [] } },
    }, secCookie)).status, 200)

    const [concurrentUpdate, concurrentRotate] = await Promise.all([
      reqAdmin('PUT', '/admin/api/security/policy', { mcpAllowUserDefined: true }, secCookie),
      reqAdmin('POST', '/admin/api/security/rotate-hmac-key', {}, secCookie),
    ])
    assert.equal(concurrentUpdate.status, 200, 'M9-9: concurrent updatePolicy succeeds atomically')
    assert.equal(concurrentRotate.status, 200, 'M9-9: concurrent rotateHmacKey succeeds atomically')
    const afterConcurrent = (await reqAdmin('GET', '/admin/api/security/policy', undefined, secCookie)).body.policy
    assert.equal(afterConcurrent.mcpAllowUserDefined, true, 'M9-9: concurrent rotateHmacKey must not clobber updatePolicy')
    assert.equal(afterConcurrent.hmacKeyRotatedAt, concurrentRotate.body.rotatedAt, 'M9-9: concurrent updatePolicy must not clobber hmacKeyRotatedAt')

    const nanStats = await app.securityStore.dlpStats(Number.NaN)
    assert.equal(nanStats.days, 7, 'M9-15: dlpStats(NaN) falls back to 7 days without throwing RangeError')
    const dedupNow = Date.now()
    assert.equal(app.securityStore.shouldEmitObservedAudit('dev-lru', 'r-lru', 'fp-lru', dedupNow), true)
    assert.equal(app.securityStore.shouldEmitObservedAudit('dev-lru', 'r-lru', 'fp-lru', dedupNow + 1000), false)
    assert.equal(app.securityStore.shouldEmitObservedAudit('dev-lru', 'r-lru', 'fp-lru', dedupNow + 65_000), true)

    // (B4-04) Reject custom DLP rule whose ID collides with a built-in rule ID.
    const builtinCollisionRes = await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: {
        enabled: true,
        action: 'audit',
        customRules: [{
          id: 'aws-access-key',
          name: 'Conflicting custom rule',
          enabled: true,
          pattern: 'CUSTOM_SECRET_[0-9]{8}',
          action: 'audit',
        }],
      },
    }, secCookie)
    assert.equal(builtinCollisionRes.status, 400, 'B4-04: custom DLP rule ID colliding with built-in rule ID must return 400')

    // (B3-BUG-01) Raw plaintext base64-alphabet secrets in file_data (with filename, no data: prefix / mimeType) must not be garbled by base64 decoding.
    assert.equal((await reqAdmin('PUT', '/admin/api/security/policy', {
      gatewayDlp: { enabled: true, action: 'redact' },
    }, secCookie)).status, 200)
    const rawFileAwsKey = 'AKIAIOSFODNN7EXAMPLE'
    const b3Bug01Res = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        input: [{
          role: 'user',
          content: [
            { type: 'input_file', filename: 'credentials.txt', file_data: rawFileAwsKey },
          ],
        }],
      }),
    })
    assert.equal(b3Bug01Res.status, 200)
    await b3Bug01Res.text()
    const b3Bug01Forwarded = capturedLlmBodies[capturedLlmBodies.length - 1]?.body?.input?.[0]?.content
    assert.ok(Array.isArray(b3Bug01Forwarded), 'B3-BUG-01: captured forwarded input content')
    assert.equal(String(b3Bug01Forwarded[0]?.file_data ?? '').includes(rawFileAwsKey), false, 'B3-BUG-01: raw AWS key in file_data must be redacted instead of bypassed via base64 mis-decode')
    assert.ok(String(b3Bug01Forwarded[0]?.file_data ?? '').includes('[REDACTED'), 'B3-BUG-01: raw AWS key in file_data must be replaced with redaction placeholder')
    // Valid base64-encoded UTF-8 secret under filename must still be decoded and redacted.
    const b64EncodedAws = Buffer.from(`key=${rawFileAwsKey}`, 'utf8').toString('base64')
    const b3Bug01EncodedRes = await fetch(base + '/llm/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + gwKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', input: [{ role: 'user', content: [{ type: 'input_file', filename: 'encoded.txt', file_data: b64EncodedAws }] }] }),
    })
    assert.equal(b3Bug01EncodedRes.status, 200)
    await b3Bug01EncodedRes.text()
    const b3Bug01EncodedOut = capturedLlmBodies[capturedLlmBodies.length - 1]?.body?.input?.[0]?.content?.[0]?.file_data
    assert.ok(Buffer.from(String(b3Bug01EncodedOut ?? ''), 'base64').toString('utf8').includes('[REDACTED'), 'B3-BUG-01: valid base64-encoded UTF-8 secret in file_data must still be decoded and redacted')
    const auditRegSecrets = await runGatewayDlpAuditRegressions({
      base, gwKey, db, tenantId: config.tenant.id, reqAdmin, secCookie, audCookie,
      setNextLlmResponder: (fn) => { nextLlmResponder = fn }, setNextMcpResponder: (fn) => { nextMcpResponder = fn },
    })

    // 10. Zero plaintext in audit_events & hash chain integrity
    await flushAudit(db, config.tenant.id)
    const allAuditRows = await db.all('SELECT action, target, detail FROM audit_events WHERE tenant_id = $1', [config.tenant.id])
    const serializedAudit = JSON.stringify(allAuditRows)
    for (const secret of [SECRET_AWS, SECRET_GH, SECRET_OPENAI, turnKeyA, turnKeyB, over2MbKey, arrContentKey, choice0Key, ...auditRegSecrets]) {
      assert.equal(serializedAudit.includes(secret), false, `audit_events leaked raw secret: ${secret}`)
    }
    assert.equal((await verifyAudit(db, config.tenant.id)).ok, true, 'audit hash chain remains valid')

    console.log('✓ gateway DLP (audit/redact/block, Responses, parallel tools, historical auto-redact, HMAC rotate, MCP batch, bypass, v10 compat, three-admin RBAC, /v1/audit guard, zero plaintext) passed')
  } finally {
    await app.close()
    await new Promise(resolveClose => upstreamLlm.close(resolveClose))
    await new Promise(resolveClose => upstreamMcp.close(resolveClose))
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await main()
}
