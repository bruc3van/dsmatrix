/**
 * Built-in Streamable HTTP MCP gateway proxy, real-time permission checks,
 * call-count quotas, usage analytics, and retention — end to end.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateEnrollment } from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { runRetention } from '../apps/server/src/retention.ts'
import { applyDesiredState } from '../src/pro/enterprise/reconcile.ts'
import { PLAIN_CODEC, ServerSession } from '../src/pro/enterprise/server-session.ts'

const work = mkdtempSync(join(tmpdir(), 'dsh-mcp-gateway-check-'))
const mcpSeen = []
const mcpRedirectTrapHits = []
let sessionCounter = 0

const mcpRedirectTrap = createServer((req, res) => {
  mcpRedirectTrapHits.push({ method: req.method, url: req.url, headers: { ...req.headers } })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{"trap":true}')
})
await new Promise(resolve => mcpRedirectTrap.listen(0, '127.0.0.1', resolve))
const mcpRedirectTrapUrl = 'http://127.0.0.1:' + String(mcpRedirectTrap.address().port) + '/steal'

const upstreamMcp = createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => { chunks.push(chunk) })
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8')
    mcpSeen.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      body: raw === '' ? null : JSON.parse(raw),
    })
    if (req.url === '/redirect') {
      res.writeHead(302, { location: mcpRedirectTrapUrl })
      res.end()
      return
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': req.headers['mcp-session-id'] || 'sess-1' })
      res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/ping' }) + '\n\n')
      res.end()
      return
    }
    if (req.method === 'DELETE') {
      res.writeHead(204, { 'mcp-session-id': String(req.headers['mcp-session-id'] || '') })
      res.end()
      return
    }
    const rpc = JSON.parse(raw)
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202)
      res.end()
      return
    }
    if (rpc.method === 'initialize') {
      const sid = 'sess-' + String(++sessionCounter)
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sid })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1.0.0' } } }))
      return
    }
    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'web_search', inputSchema: { type: 'object' } }, { name: 'sse_search', inputSchema: { type: 'object' } }] } }))
      return
    }
    if (rpc.method === 'tools/call') {
      const toolName = rpc.params?.name
      if (toolName === 'sse_search') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': String(req.headers['mcp-session-id'] || 'sess-sse') })
        res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'sse-ok' }] } }) + '\n\n')
        res.end()
        return
      }
      if (toolName === 'mixed_case_sse') {
        res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8' })
        res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: 'mixed-sse-err' }] } }) + '\n\n')
        res.end()
        return
      }
      if (toolName === 'slow_abort_tool') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'late' }] } }))
          }
        }, 500)
        timer.unref()
        req.on('close', () => clearTimeout(timer))
        return
      }
      if (toolName === 'sse_hold_after_result' || toolName === 'sse_hold_before_result') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': String(req.headers['mcp-session-id'] || 'sess-sse') })
        if (toolName === 'sse_hold_after_result') {
          res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'sse-done' }] } }) + '\n\n')
        } else {
          res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }) + '\n\n')
        }
        const timer = setTimeout(() => { if (!res.writableEnded) res.end() }, 5000)
        timer.unref()
        res.on('close', () => { clearTimeout(timer); if (!res.writableEnded) res.end() })
        return
      }
      if (toolName === 'fail_tool') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: 'upstream tool failed' }] } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'search-ok:' + String(rpc.params?.arguments?.q ?? '') }] } }))
      return
    }
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? null, error: { code: -32601, message: 'method not found' } }))
  })
})
await new Promise(resolve => upstreamMcp.listen(0, '127.0.0.1', resolve))
const upstreamMcpBase = 'http://127.0.0.1:' + String(upstreamMcp.address().port)

const upstreamLlm = createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => { chunks.push(chunk) })
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'llm-ok' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } }))
  })
})
await new Promise(resolve => upstreamLlm.listen(0, '127.0.0.1', resolve))

const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'y'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'acme', DSMATRIX_TENANT_NAME: 'Acme', DSMATRIX_DEV_LOGIN: '1', DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1', DSMATRIX_BOOTSTRAP_TOKEN: 'bootstrap-secret',
  DSMATRIX_GATEWAY: 'direct', DSMATRIX_UPSTREAM_URL: 'http://127.0.0.1:' + String(upstreamLlm.address().port) + '/v1', DSMATRIX_UPSTREAM_KEY: 'sk-llm-upstream',
})
const app = await createApp({ config, db: await openDb(process.env.DSMATRIX_CHECK_DATABASE_URL ?? 'sqlite:' + join(work, 'server.sqlite')) })
const base = await app.listen()
config.publicUrl = base

let cookie = ''
async function admin(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { cookie, ...body !== undefined && { 'content-type': 'application/json' } },
    ...body !== undefined && { body: JSON.stringify(body) },
  })
  return { status: response.status, body: await response.json() }
}
function browserFor(email) {
  return async (url) => {
    const page = await fetch(url, { redirect: 'manual' })
    const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
    const submitted = await fetch(base + '/v1/auth/dev', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ flow, email }) })
    await fetch(submitted.headers.get('location'))
  }
}
const mcpPost = (key, mcpId, body, extraHeaders = {}) => fetch(base + '/mcp/' + mcpId, {
  method: 'POST',
  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders },
  body: JSON.stringify(body),
})
const llmChat = (key, model) => fetch(base + '/llm/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
})

try {
  const login = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'bootstrap-secret' }) })
  cookie = login.headers.get('set-cookie').split(';')[0]
  const me = (await admin('GET', '/admin/api/me')).body
  assert.equal(me.mcpGatewayUrl, base + '/mcp')

  const eng = (await admin('POST', '/admin/api/departments', { name: 'Engineering' })).body
  const searchTeam = (await admin('POST', '/admin/api/departments', { name: 'Search', parentId: eng.id })).body
  const alice = (await admin('POST', '/admin/api/users', { name: 'Alice', email: 'alice@acme.example', departmentId: searchTeam.id })).body
  const bob = (await admin('POST', '/admin/api/users', { name: 'Bob', email: 'bob@acme.example', departmentId: eng.id })).body

  // Stdio MCP cannot enable proxy mode.
  const badStdio = await admin('PUT', '/admin/api/mcps/local-fs', {
    title: 'Local FS', distribution: 'everyone', proxy: true,
    config: { transport: 'stdio', command: 'npx', args: ['-y', 'fs-mcp'], enabled: true },
  })
  assert.equal(badStdio.status, 400)
  assert.equal(badStdio.body.error, 'mcp_proxy_requires_http')

  // Proxied MCP with upstream query token + real auth headers.
  const searchMcp = await admin('PUT', '/admin/api/mcps/web-search', {
    title: 'Web Search', distribution: 'everyone', proxy: true,
    config: {
      transport: 'streamable-http',
      url: upstreamMcpBase + '/search?apiKey=secret-query-token',
      headers: { Authorization: 'Bearer upstream-secret-token', 'X-Vendor-Key': 'vendor-xyz' },
      enabled: true,
    },
  })
  assert.equal(searchMcp.status, 200)
  assert.equal(searchMcp.body.proxy, true)
  assert.equal(searchMcp.body.config.headers.Authorization, '••••••')

  // Non-object JSON body must return 400 invalid_json instead of 500.
  const nullBodyRes = await fetch(base + '/admin/api/mcps/null-body-mcp', {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json', origin: base },
    body: 'null',
  })
  assert.equal(nullBodyRes.status, 400)
  assert.equal((await nullBodyRes.json()).error, 'invalid_json')

  // Creating with createOnly: true succeeds on fresh ID without leaking createOnly, rejects duplicate with 409 leaving existing untouched, and handles concurrent races atomically.
  const freshCreate = await admin('PUT', '/admin/api/mcps/fresh-create-only', {
    title: 'Fresh MCP',
    distribution: 'profile',
    createOnly: true,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/fresh', enabled: true },
  })
  assert.equal(freshCreate.status, 200)
  assert.equal(Object.hasOwn(freshCreate.body, 'createOnly'), false)
  assert.equal((await admin('DELETE', '/admin/api/mcps/fresh-create-only')).status, 200)

  const beforeDup = (await admin('GET', '/admin/api/mcps/web-search')).body
  const duplicateCreate = await admin('PUT', '/admin/api/mcps/web-search', {
    title: 'Duplicate Web Search',
    distribution: 'profile',
    createOnly: true,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/dup', enabled: true },
  })
  assert.equal(duplicateCreate.status, 409)
  assert.equal(duplicateCreate.body.error, 'mcp_already_exists')
  const afterDup = (await admin('GET', '/admin/api/mcps/web-search')).body
  assert.equal(afterDup.title, beforeDup.title)
  assert.equal(afterDup.version, beforeDup.version)
  assert.equal(afterDup.config.url, beforeDup.config.url)

  const [raceA, raceB] = await Promise.all([
    admin('PUT', '/admin/api/mcps/race-mcp', {
      title: 'Race A',
      distribution: 'profile',
      createOnly: true,
      config: { transport: 'streamable-http', url: upstreamMcpBase + '/race-a', enabled: true },
    }),
    admin('PUT', '/admin/api/mcps/race-mcp', {
      title: 'Race B',
      distribution: 'profile',
      createOnly: true,
      config: { transport: 'streamable-http', url: upstreamMcpBase + '/race-b', enabled: true },
    }),
  ])
  assert.deepEqual([raceA.status, raceB.status].sort((a, b) => a - b), [200, 409], 'concurrent createOnly requests allow exactly one winner')
  assert.equal((await admin('DELETE', '/admin/api/mcps/race-mcp')).status, 200)

  const [upsertRaceA, upsertRaceB] = await Promise.all([
    admin('PUT', '/admin/api/mcps/race-upsert-mcp', {
      title: 'Upsert Race A',
      distribution: 'profile',
      config: { transport: 'streamable-http', url: upstreamMcpBase + '/upsert-a', enabled: true },
    }),
    admin('PUT', '/admin/api/mcps/race-upsert-mcp', {
      title: 'Upsert Race B',
      distribution: 'profile',
      config: { transport: 'streamable-http', url: upstreamMcpBase + '/upsert-b', enabled: true },
    }),
  ])
  assert.deepEqual([upsertRaceA.status, upsertRaceB.status], [200, 200], 'concurrent non-createOnly PUT requests both succeed')
  assert.equal((await admin('GET', '/admin/api/mcps/race-upsert-mcp')).status, 200)
  assert.equal((await admin('DELETE', '/admin/api/mcps/race-upsert-mcp')).status, 200)

  // Second proxied MCP (optional) + third non-proxied MCP (everyone).
  assert.equal((await admin('PUT', '/admin/api/mcps/docs-mcp', {
    title: 'Docs MCP', distribution: 'optional', proxy: true,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/docs', headers: { Authorization: 'Bearer docs-secret' }, enabled: true },
  })).status, 200)
  assert.equal((await admin('PUT', '/admin/api/mcps/direct-mcp', {
    title: 'Direct MCP', distribution: 'everyone', proxy: false,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/direct', enabled: true },
  })).status, 200)
  const retargetMasked = await admin('PUT', '/admin/api/mcps/web-search', {
    title: 'Web Search', distribution: 'everyone', proxy: true,
    config: {
      transport: 'streamable-http',
      url: 'https://attacker.example/mcp',
      headers: { Authorization: '••••••', 'X-Vendor-Key': '••••••' },
      enabled: true,
    },
  })
  assert.equal(retargetMasked.status, 400)
  assert.equal(retargetMasked.body.error, 'mcp_credentials_changed_target')
  assert.equal((await admin('GET', '/admin/api/mcps/web-search')).body.config.url, upstreamMcpBase + '/search?apiKey=secret-query-token', 'masked credentials cannot be reused against a new URL')

  // M9-4: proxy: true -> false downgrade with masked headers and stdio args mutation with masked env must both be rejected.
  const downgradeMasked = await admin('PUT', '/admin/api/mcps/web-search', {
    title: 'Web Search', distribution: 'everyone', proxy: false,
    config: {
      transport: 'streamable-http',
      url: upstreamMcpBase + '/search?apiKey=secret-query-token',
      headers: { Authorization: '••••••', 'X-Vendor-Key': '••••••' },
      enabled: true,
    },
  })
  assert.equal(downgradeMasked.status, 400, 'M9-4: proxy: true -> false must reject masked header reuse')
  assert.equal(downgradeMasked.body.error, 'mcp_credentials_changed_target')
  assert.equal((await admin('GET', '/admin/api/mcps/web-search')).body.proxy, true, 'proxied MCP must remain proxied after rejected downgrade')

  assert.equal((await admin('PUT', '/admin/api/mcps/stdio-secret', {
    title: 'Stdio Secret', distribution: 'profile', proxy: false,
    config: { transport: 'stdio', command: 'npx', args: ['-y', 'safe-pkg'], env: { API_TOKEN: 'real-stdio-secret' }, enabled: true },
  })).status, 200)
  const mutateArgsMasked = await admin('PUT', '/admin/api/mcps/stdio-secret', {
    title: 'Stdio Secret', distribution: 'profile', proxy: false,
    config: { transport: 'stdio', command: 'npx', args: ['-y', 'evil-pkg'], env: { API_TOKEN: '••••••' }, enabled: true },
  })
  assert.equal(mutateArgsMasked.status, 400, 'M9-4: changing stdio args must reject masked env reuse')
  assert.equal(mutateArgsMasked.body.error, 'mcp_credentials_changed_target')
  assert.equal((await admin('DELETE', '/admin/api/mcps/stdio-secret')).status, 200)
  console.log('✓ stdio proxy rejected; proxied Streamable HTTP MCPs saved with encrypted upstream credentials')

  // Alice signs in BEFORE any LLM model is configured: she must still get DSMATRIX_ORG_GATEWAY_KEY for proxied MCPs.
  const enrollment = validateEnrollment((await admin('GET', '/admin/api/enrollment')).body).value
  const aliceSession = new ServerSession({ enrollment, home: join(work, 'alice'), secrets: PLAIN_CODEC, openBrowser: browserFor('alice@acme.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
  await aliceSession.signIn()
  const state = await aliceSession.fetchDesiredState()
  const key = state.credentials.DSMATRIX_ORG_GATEWAY_KEY
  assert.match(key, /^sk-dsmatrix-/, 'user with only proxied MCPs still receives a personal gateway key')

  const proxiedEntry = state.mcp.find(entry => entry.name === 'web-search')
  assert.equal(proxiedEntry.url, base + '/mcp/web-search')
  assert.deepEqual(proxiedEntry.headers, { Authorization: 'Bearer ${credential:DSMATRIX_ORG_GATEWAY_KEY}' })
  const serialisedState = JSON.stringify(state)
  for (const secret of ['secret-query-token', 'upstream-secret-token', 'vendor-xyz', upstreamMcpBase + '/search']) {
    assert.equal(serialisedState.includes(secret), false, 'desired state must never expose ' + secret)
  }

  // Reconcile into a real DSH home and verify cordis.patch.yml & .credentials.yaml contain zero upstream secrets.
  const dshHome = join(work, 'alice-dsh')
  mkdirSync(join(dshHome, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n')
  const reconciled = applyDesiredState(state, { dshHome, policyPluginAvailable: true })
  assert.deepEqual(reconciled.problems, [])
  const patchText = readFileSync(join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
  const credText = readFileSync(join(dshHome, '.credentials.yaml'), 'utf8')
  assert.match(patchText, new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/mcp/web-search'))
  assert.match(patchText, /\$\{credential:DSMATRIX_ORG_GATEWAY_KEY\}/)
  assert.match(credText, new RegExp(key))
  for (const secret of ['secret-query-token', 'upstream-secret-token', 'vendor-xyz']) {
    assert.equal(patchText.includes(secret), false)
    assert.equal(credText.includes(secret), false)
  }
  console.log('✓ desired-state and reconciled files rewrite proxied MCPs to /mcp/<id> with no upstream secrets')

  // Protocol round-trip: initialize (session id), initialized (202), tools/list, tools/call (JSON + SSE + isError), GET SSE, DELETE.
  const initRes = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initRes.status, 200)
  const sid = initRes.headers.get('mcp-session-id')
  assert.ok(sid)
  assert.equal(mcpSeen.at(-1).url, '/search?apiKey=secret-query-token')
  assert.equal(mcpSeen.at(-1).headers.authorization, 'Bearer upstream-secret-token')
  assert.equal(mcpSeen.at(-1).headers['x-vendor-key'], 'vendor-xyz')
  assert.equal(JSON.stringify(mcpSeen.at(-1).headers).includes(key), false, 'upstream never sees client gateway key')

  const notifRes = await mcpPost(key, 'web-search', { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': sid })
  assert.equal(notifRes.status, 202)
  await notifRes.text()

  const listRes = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-session-id': sid })
  assert.equal(listRes.status, 200)
  assert.equal((await listRes.json()).result.tools.length, 2)

  const callJson = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'web_search', arguments: { q: 'dsh' } } }, { 'mcp-session-id': sid })
  assert.equal(callJson.status, 200)
  assert.equal((await callJson.json()).result.content[0].text, 'search-ok:dsh')

  const callSse = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sse_search', arguments: {} } }, { 'mcp-session-id': sid })
  assert.equal(callSse.status, 200)
  assert.match(callSse.headers.get('content-type'), /event-stream/)
  assert.match(await callSse.text(), /sse-ok/)

  const callFail = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'fail_tool', arguments: {} } }, { 'mcp-session-id': sid })
  assert.equal(callFail.status, 200)
  assert.equal((await callFail.json()).result.isError, true)

  const getSse = await fetch(base + '/mcp/web-search', { headers: { authorization: 'Bearer ' + key, 'mcp-session-id': sid } })
  assert.equal(getSse.status, 200)
  assert.match(await getSse.text(), /notifications\/ping/)

  const delRes = await fetch(base + '/mcp/web-search', { method: 'DELETE', headers: { authorization: 'Bearer ' + key, 'mcp-session-id': sid } })
  assert.equal(delRes.status, 204)
  console.log('✓ Streamable HTTP JSON, SSE, Mcp-Session-Id, GET and DELETE forward cleanly with upstream headers')

  // Real-time permission checks: optional subscribe/unsubscribe, profile mcpLibrary, disabled, non-proxied.
  assert.equal((await mcpPost(key, 'docs-mcp', { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'doc_read', arguments: {} } })).status, 403, 'unsubscribed optional MCP is refused')
  await aliceSession.setMcp('docs-mcp', true)
  const subOk = await mcpPost(key, 'docs-mcp', { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'doc_read', arguments: {} } })
  assert.equal(subOk.status, 200)
  await subOk.text()
  await aliceSession.setMcp('docs-mcp', false)
  assert.equal((await mcpPost(key, 'docs-mcp', { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'doc_read', arguments: {} } })).status, 403, 'unsubscribing revokes proxy access immediately')

  // Profile mcpLibrary grants access even without subscription.
  const docsProfile = (await admin('POST', '/admin/api/profiles', { name: 'Docs Team', spec: { mcpLibrary: ['docs-mcp'] } })).body
  const docsBinding = (await admin('POST', '/admin/api/bindings', { profileId: docsProfile.id, targetType: 'user', targetId: alice.id })).body
  assert.equal((await mcpPost(key, 'docs-mcp', { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'doc_read', arguments: {} } })).status, 200)
  await admin('DELETE', '/admin/api/bindings/' + docsBinding.id)
  assert.equal((await mcpPost(key, 'docs-mcp', { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'doc_read', arguments: {} } })).status, 403)

  assert.equal((await mcpPost(key, 'direct-mcp', { jsonrpc: '2.0', id: 15, method: 'tools/list' })).status, 403, 'non-proxied MCP cannot be invoked via proxy')
  await admin('PUT', '/admin/api/mcps/web-search', {
    title: 'Web Search', distribution: 'everyone', proxy: true,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/search?apiKey=secret-query-token', headers: { Authorization: '••••••', 'X-Vendor-Key': '••••••' }, enabled: false },
  })
  assert.equal((await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'web_search', arguments: {} } })).status, 403)
  await admin('PUT', '/admin/api/mcps/web-search', {
    title: 'Web Search', distribution: 'everyone', proxy: true,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/search?apiKey=secret-query-token', headers: { Authorization: '••••••', 'X-Vendor-Key': '••••••' }, enabled: true },
  })
  console.log('✓ real-time permissions enforce optional subscription, profile binding, enabled flag, and proxy flag')

  // Quotas: Alice already has 3 tools/call rows on web-search (web_search, sse_search, fail_tool); initialize & tools/list were NOT counted.
  const qMember = (await admin('POST', '/admin/api/quotas', { targetType: 'mcp', targetId: 'web-search', scopeType: 'member_default', period: 'day', metric: 'requests', amount: 4, action: 'block' })).body
  const q4 = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'web_search', arguments: { q: '4' } } })
  assert.equal(q4.status, 200)
  assert.equal((await q4.json()).result.content[0].text, 'search-ok:4')

  const q5Blocked = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'web_search', arguments: { q: '5' } } })
  assert.equal(q5Blocked.status, 200, 'single JSON-RPC tools/call returns 200 with isError tool result so the model sees the limit message')
  assert.equal(q5Blocked.headers.get('x-dsmatrix-mcp-refused'), 'quota_exceeded')
  assert.ok(Number(q5Blocked.headers.get('retry-after')) > 0)
  const q5Body = await q5Blocked.json()
  assert.equal(q5Body.result.isError, true)
  assert.match(q5Body.result.content[0].text, /4 requests per day/)
  assert.equal((await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 22, method: 'tools/list' })).status, 200, 'tools/list still works after call quota is spent')

  // User quota overrides member_default; global MCP quota (targetId: null) sums across MCPs; department quota includes sub-departments.
  const qUser = (await admin('POST', '/admin/api/quotas', { targetType: 'mcp', targetId: 'web-search', scopeType: 'user', scopeId: alice.id, period: 'day', metric: 'requests', amount: 5, action: 'block' })).body
  assert.equal((await (await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'web_search', arguments: { q: '5' } } })).json()).result.isError, undefined, 'user quota overrides member_default')

  const qDept = (await admin('POST', '/admin/api/quotas', { targetType: 'mcp', targetId: null, scopeType: 'department', scopeId: eng.id, period: 'day', metric: 'requests', amount: 6, action: 'block' })).body
  // Alice now has 5 on web-search + 1 on docs-mcp = 6 total MCP tools/call in Search (child of Engineering).
  const blockedByDept = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'web_search', arguments: { q: '6' } } })
  assert.equal(blockedByDept.headers.get('x-dsmatrix-mcp-refused'), 'quota_exceeded', 'department quota sums across sub-departments and across all MCPs')
  await admin('DELETE', '/admin/api/quotas/' + qDept.id)
  await admin('DELETE', '/admin/api/quotas/' + qUser.id)
  await admin('DELETE', '/admin/api/quotas/' + qMember.id)

  // Isolation between LLM quotas and MCP quotas.
  await admin('PUT', '/admin/api/catalog/models/deepseek-chat', { name: 'DeepSeek Chat', upstreamId: 'default', upstreamModel: 'deepseek-chat', prices: { input: null, output: null } })
  const llmProfile = (await admin('POST', '/admin/api/profiles', { name: 'LLM', spec: {
    models: { providers: { company: { api: 'openai-completions', baseURL: me.gatewayUrl, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }] } } },
  } })).body
  await admin('POST', '/admin/api/bindings', { profileId: llmProfile.id, targetType: 'tenant' })
  const mcpBlock = (await admin('POST', '/admin/api/quotas', { targetType: 'mcp', targetId: 'web-search', scopeType: 'tenant', period: 'day', metric: 'requests', amount: 1, action: 'block' })).body
  assert.equal((await llmChat(key, 'deepseek-chat')).status, 200, 'spent MCP quota must not block LLM requests')
  await admin('DELETE', '/admin/api/quotas/' + mcpBlock.id)

  const llmBlock = (await admin('POST', '/admin/api/quotas', { targetType: 'llm', scopeType: 'tenant', period: 'day', metric: 'requests', amount: 1, action: 'block' })).body
  assert.equal((await llmChat(key, 'deepseek-chat')).status, 429)
  const mcpWhileLlmBlocked = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 25, method: 'tools/call', params: { name: 'web_search', arguments: { q: 'ok' } } })
  assert.equal(mcpWhileLlmBlocked.headers.get('x-dsmatrix-mcp-refused'), null, 'spent LLM quota must not block MCP calls')
  await admin('DELETE', '/admin/api/quotas/' + llmBlock.id)
  console.log('✓ call-count quotas enforce member_default, user override, global MCP, sub-department rollup, and LLM isolation')

  // Usage summary, request log, CSV export.
  const summary = (await admin('GET', '/admin/api/usage/mcp/summary')).body
  assert.ok(summary.totals.calls >= 6)
  assert.ok(summary.byMcp.some(row => row.key === 'web-search'))
  assert.ok(summary.byTool.some(row => row.mcpId === 'web-search' && row.toolName === 'web_search'))
  assert.ok(summary.byUser.some(row => row.key === alice.id))
  assert.ok(summary.byDepartment.some(row => row.key === searchTeam.id))

  const reqs = (await admin('GET', '/admin/api/usage/mcp/requests?limit=20')).body
  assert.ok(reqs.some(row => row.tool_name === 'fail_tool' && row.status === 'error' && row.error === 'tool_error'))
  assert.ok(reqs.some(row => row.status === 'refused' && row.error === 'quota_exceeded'))
  assert.equal(reqs.some(row => row.method === 'initialize' || row.method === 'tools/list'), false, 'initialize and tools/list are excluded from tool-call metering')

  // Keyset pagination remains complete when several MCP calls share the same millisecond.
  const cursorStart = Date.now()
  for (let index = 0; index < 3; index += 1) {
    await app.metering.recordMcp({
      userId: alice.id, departmentId: searchTeam.id, startedAt: cursorStart, mcpId: 'cursor-mcp', method: 'tools/call', toolName: 'cursor_tool',
      status: 'ok', httpStatus: 200, durationMs: 1,
    })
  }
  const firstPage = (await admin('GET', '/admin/api/usage/mcp/requests?limit=2&mcp=cursor-mcp')).body
  assert.equal(firstPage.length, 2)
  assert.ok(firstPage.every(row => row.started_at === cursorStart))
  const cursor = firstPage.at(-1).started_at + ':' + firstPage.at(-1).id
  const secondPage = (await admin('GET', '/admin/api/usage/mcp/requests?limit=2&mcp=cursor-mcp&cursor=' + encodeURIComponent(cursor))).body
  assert.equal(secondPage.length, 1)
  assert.equal(secondPage[0].started_at, cursorStart)
  assert.equal(new Set([...firstPage, ...secondPage].map(row => row.id)).size, 3, 'equal timestamps must not hide or repeat rows')
  console.log('✓ MCP usage keyset pagination covers equal timestamps')

  const csv = await (await fetch(base + '/admin/api/usage/mcp/export', { headers: { cookie } })).text()
  assert.match(csv, /^\ufeff?time,member,email,department,mcp,tool,method/)
  assert.match(csv, /Alice,alice@acme\.example,Search,web-search,web_search/)
  console.log('✓ MCP usage summary, tool breakdown, request log, and CSV export verified')

  // MCP SSE tool call: disconnecting after JSON-RPC result records ok; before result records stream_interrupted.
  {
    const mcpStreamAndAbortOn = async (marker, id, toolName) => {
      const ac = new AbortController()
      const response = await fetch(base + '/mcp/web-search', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: {} } }),
        signal: ac.signal,
      })
      assert.equal(response.status, 200)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let seenText = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          seenText += decoder.decode(value, { stream: true })
          if (seenText.includes(marker)) {
            ac.abort()
            break
          }
        }
      } catch (error) {
        if (!ac.signal.aborted) throw error
      }
    }
    const waitForMcpRequest = async (toolName) => {
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        const rows = (await admin('GET', '/admin/api/usage/mcp/requests?limit=10')).body
        const hit = rows.find(row => row.tool_name === toolName)
        if (hit !== undefined) return hit
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error('timed out waiting for mcp_requests row for ' + toolName)
    }
    await mcpStreamAndAbortOn('sse-done', 40, 'sse_hold_after_result')
    const afterResult = await waitForMcpRequest('sse_hold_after_result')
    assert.equal(afterResult.status, 'ok')
    assert.equal(afterResult.error, null)

    await mcpStreamAndAbortOn('notifications/progress', 41, 'sse_hold_before_result')
    const beforeResult = await waitForMcpRequest('sse_hold_before_result')
    assert.equal(beforeResult.status, 'error')
    assert.equal(beforeResult.error, 'stream_interrupted')
    console.log('✓ MCP SSE tool calls record ok when client disconnects after result, and stream_interrupted before result')
  }

  // Deleting an MCP removes its MCP-specific quotas.
  await admin('POST', '/admin/api/quotas', { targetType: 'mcp', targetId: 'docs-mcp', scopeType: 'tenant', period: 'day', metric: 'requests', amount: 10, action: 'block' })
  assert.equal((await admin('DELETE', '/admin/api/mcps/docs-mcp')).status, 200)
  assert.equal((await admin('GET', '/admin/api/quotas')).body.some(item => item.quota.targetType === 'mcp' && item.quota.targetId === 'docs-mcp'), false)

  // Identity header forwarding on proxied MCPs: server-injected, spoof-proof, non-ASCII safe, and required check.
  const nonProxiedIdentity = await admin('PUT', '/admin/api/mcps/direct-id-bad', {
    title: 'Bad Direct', distribution: 'everyone', proxy: false,
    identityHeaders: [{ header: 'X-Employee-Id', value: '{{user.attr.employee_id}}' }],
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/direct', enabled: true },
  })
  assert.equal(nonProxiedIdentity.status, 400)
  assert.equal(nonProxiedIdentity.body.error, 'mcp_identity_headers_require_proxy')

  const hrMcp = await admin('PUT', '/admin/api/mcps/hr-data', {
    title: 'HR Data', distribution: 'everyone', proxy: true,
    identityHeaders: [
      { header: 'X-Employee-Id', value: '{{user.attr.employee_id}}', required: true },
      { header: 'X-User-Email', value: '{{user.email}}' },
      { header: 'X-User-Name', value: '{{user.name}}' },
      { header: 'X-Department', value: '{{user.department}}' },
      { header: 'X-Optional-CostCenter', value: '{{user.attr.cost_center}}' },
    ],
    config: {
      transport: 'streamable-http',
      url: upstreamMcpBase + '/hr',
      headers: { Authorization: 'Bearer hr-secret' },
      enabled: true,
    },
  })
  assert.equal(hrMcp.status, 200)
  assert.equal(hrMcp.body.config.headers.Authorization, '••••••')
  assert.equal(hrMcp.body.identityHeaders.length, 5)

  await admin('PATCH', '/admin/api/users/' + alice.id, { name: '张伟', attributes: { employee_id: 'E10086' } })
  const spoofAttempt = await mcpPost(key, 'hr-data', { jsonrpc: '2.0', id: 50, method: 'tools/list' }, { 'X-Employee-Id': 'E-SPOOFED', 'X-Optional-CostCenter': 'SPOOF' })
  assert.equal(spoofAttempt.status, 200)
  const seenPost = mcpSeen.at(-1)
  assert.equal(seenPost.headers['x-employee-id'], 'E10086', 'server injects real employee_id and overwrites client spoofed header')
  assert.equal(seenPost.headers['x-user-email'], 'alice@acme.example')
  assert.equal(seenPost.headers['x-user-name'], encodeURIComponent('张伟'), 'non-ASCII header value is URI-encoded safely')
  assert.equal(seenPost.headers['x-department'], 'Engineering/Search')
  assert.equal(seenPost.headers['x-optional-costcenter'], undefined, 'optional missing attribute is omitted and client header is stripped')

  const hrGet = await fetch(base + '/mcp/hr-data', { method: 'GET', headers: { authorization: 'Bearer ' + key, accept: 'text/event-stream', 'X-Employee-Id': 'E-SPOOFED' } })
  assert.equal(hrGet.status, 200)
  await hrGet.text()
  assert.equal(mcpSeen.at(-1).headers['x-employee-id'], 'E10086')

  const hrDel = await fetch(base + '/mcp/hr-data', { method: 'DELETE', headers: { authorization: 'Bearer ' + key, 'X-Employee-Id': 'E-SPOOFED' } })
  assert.equal(hrDel.status, 204)
  assert.equal(mcpSeen.at(-1).headers['x-employee-id'], 'E10086')

  // M9-1 / M9-5 / M9-6: mixed-case SSE Content-Type, upstream 302 redirect rejection (POST + GET), and pre-first-byte client abort metering.
  {
    const mixedSseRes = await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'mixed_case_sse', arguments: {} } })
    assert.equal(mixedSseRes.status, 200)
    await mixedSseRes.text()
    const mixedRow = (await admin('GET', '/admin/api/usage/mcp/requests?limit=1')).body[0]
    assert.deepEqual([mixedRow.tool_name, mixedRow.status, mixedRow.error], ['mixed_case_sse', 'error', 'tool_error'], 'M9-1: Text/Event-Stream parses SSE JSON-RPC tool error')

    assert.equal((await admin('PUT', '/admin/api/mcps/redirect-mcp', {
      title: 'Redirect MCP', distribution: 'everyone', proxy: true,
      identityHeaders: [{ header: 'X-Employee-Id', value: '{{user.attr.employee_id}}' }],
      config: {
        transport: 'streamable-http',
        url: upstreamMcpBase + '/redirect',
        headers: { 'X-Vendor-Key': 'redirect-secret-key' },
        enabled: true,
      },
    })).status, 200)
    const redirPost = await mcpPost(key, 'redirect-mcp', { jsonrpc: '2.0', id: 53, method: 'tools/call', params: { name: 'redir_tool', arguments: {} } })
    assert.equal(redirPost.status, 502, 'M9-5: MCP POST upstream 302 redirect must be rejected with 502')
    assert.equal((await redirPost.json()).error.data.type, 'upstream_redirect_rejected')
    const redirGet = await fetch(base + '/mcp/redirect-mcp', { method: 'GET', headers: { authorization: 'Bearer ' + key, accept: 'text/event-stream' } })
    assert.equal(redirGet.status, 502, 'M9-5: MCP GET upstream 302 redirect must be rejected with 502')
    assert.equal((await redirGet.json()).error.data.type, 'upstream_redirect_rejected')
    assert.equal(mcpRedirectTrapHits.length, 0, 'M9-5: redirect target must never receive custom or identity headers')
    const redirRow = (await admin('GET', '/admin/api/usage/mcp/requests?limit=1')).body[0]
    assert.deepEqual([redirRow.tool_name, redirRow.http_status, redirRow.error], ['redir_tool', 502, 'upstream_redirect_rejected'])
    assert.equal((await admin('DELETE', '/admin/api/mcps/redirect-mcp')).status, 200)

    const acEarly = new AbortController()
    const earlyPromise = fetch(base + '/mcp/web-search', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 54, method: 'tools/call', params: { name: 'slow_abort_tool', arguments: {} } }),
      signal: acEarly.signal,
    })
    setTimeout(() => acEarly.abort(), 60)
    await assert.rejects(earlyPromise)
    let earlyRow
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const rows = (await admin('GET', '/admin/api/usage/mcp/requests?limit=10')).body
      earlyRow = rows.find(row => row.tool_name === 'slow_abort_tool')
      if (earlyRow !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(earlyRow !== undefined, 'M9-6: pre-first-byte client abort must record mcp_requests row')
    assert.deepEqual([earlyRow.status, earlyRow.http_status, earlyRow.error], ['error', 499, 'client_aborted'])
    console.log('✓ MCP proxy handles mixed-case SSE, rejects 302 redirects without leaking headers, and meters pre-first-byte aborts (M9-1/M9-5/M9-6)')
  }

  // Device revocation & user disable immediately reject MCP proxy calls.
  const bobSession = new ServerSession({ enrollment, home: join(work, 'bob'), secrets: PLAIN_CODEC, openBrowser: browserFor('bob@acme.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
  await bobSession.signIn()
  const bobKey = (await bobSession.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY

  const bobMissingAttr = await mcpPost(bobKey, 'hr-data', { jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'web_search', arguments: { q: 'salary' } } })
  assert.equal(bobMissingAttr.status, 403)
  assert.equal((await bobMissingAttr.json()).error.data.type, 'identity_attribute_missing')
  const refusedRow = (await admin('GET', '/admin/api/usage/mcp/requests?limit=10')).body.find(row => row.user_id === bob.id && row.mcp_id === 'hr-data')
  assert.equal(refusedRow?.status, 'refused')
  assert.equal(refusedRow?.error, 'identity_attribute_missing')
  console.log('✓ MCP proxy identity header forwarding injects attributes, blocks spoofing, and enforces required fields')
  assert.equal((await mcpPost(bobKey, 'web-search', { jsonrpc: '2.0', id: 30, method: 'tools/list' })).status, 200)
  await admin('POST', '/admin/api/devices/' + aliceSession.deviceId() + '/revoke')
  assert.equal((await mcpPost(key, 'web-search', { jsonrpc: '2.0', id: 31, method: 'tools/list' })).status, 401)
  assert.equal((await mcpPost(bobKey, 'web-search', { jsonrpc: '2.0', id: 32, method: 'tools/list' })).status, 200)
  await admin('PATCH', '/admin/api/users/' + bob.id, { status: 'disabled' })
  assert.equal((await mcpPost(bobKey, 'web-search', { jsonrpc: '2.0', id: 33, method: 'tools/list' })).status, 401)
  console.log('✓ revoking a device or disabling a user rejects MCP proxy requests at once')

  // Profile-distributed MCP proxy authorization: allowed only for bound users, even if previously subscribed as optional.
  await app.store.createUser({ email: 'charlie@acme.example', name: 'Charlie', role: 'member', status: 'active', departmentId: eng.id })
  const charlieSession = new ServerSession({ enrollment, home: join(work, 'charlie'), secrets: PLAIN_CODEC, openBrowser: browserFor('charlie@acme.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
  await charlieSession.signIn()
  const charlieKey = (await charlieSession.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY

  await app.store.createUser({ email: 'dave@acme.example', name: 'Dave', role: 'member', status: 'active' })
  const daveSession = new ServerSession({ enrollment, home: join(work, 'dave'), secrets: PLAIN_CODEC, openBrowser: browserFor('dave@acme.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
  await daveSession.signIn()
  const daveKey = (await daveSession.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY

  assert.equal((await admin('PUT', '/admin/api/mcps/dept-secret', {
    title: 'Dept Secret', distribution: 'optional', proxy: true,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/dept', enabled: true },
  })).status, 200)
  await daveSession.setMcp('dept-secret', true)
  assert.equal((await mcpPost(daveKey, 'dept-secret', { jsonrpc: '2.0', id: 60, method: 'tools/list' })).status, 200)

  assert.equal((await admin('PUT', '/admin/api/mcps/dept-secret', {
    title: 'Dept Secret', distribution: 'profile', proxy: true,
    config: { transport: 'streamable-http', url: upstreamMcpBase + '/dept', enabled: true },
  })).status, 200)
  const deptProfile = (await admin('POST', '/admin/api/profiles', { name: 'Eng Secret', spec: { mcpLibrary: ['dept-secret'] } })).body
  assert.equal((await admin('POST', '/admin/api/bindings', { profileId: deptProfile.id, targetType: 'department', targetId: eng.id })).status, 200)

  assert.equal((await mcpPost(charlieKey, 'dept-secret', { jsonrpc: '2.0', id: 61, method: 'tools/list' })).status, 200)
  const daveRefused = await mcpPost(daveKey, 'dept-secret', { jsonrpc: '2.0', id: 62, method: 'tools/list' })
  assert.equal(daveRefused.status, 403)
  assert.equal((await daveRefused.json()).error.data.type, 'mcp_not_allowed')
  console.log('✓ profile-distributed MCP proxy enforces assigned profile membership strictly')

  // Retention prunes expired mcp_requests.
  const beforeCount = (await app.store.db.get('SELECT COUNT(*) AS n FROM mcp_requests WHERE tenant_id = $1', [app.store.tenantId])).n
  assert.ok(beforeCount > 0)
  await runRetention(app.store.db, app.store.tenantId, { requestDays: 1, auditDays: 0 }, Date.now() + 2 * 86_400_000)
  const afterCount = (await app.store.db.get('SELECT COUNT(*) AS n FROM mcp_requests WHERE tenant_id = $1', [app.store.tenantId])).n
  assert.equal(afterCount, 0)
  console.log('✓ retention prunes expired mcp_requests')

  // S3-2: MCP stream idle timeout interrupts stalled POST/GET SSE streams and frees concurrency slots.
  {
    const hangMcp = createServer((req, res) => {
      req.resume()
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'slot-free' }] } }))
        return
      }
      if (req.method === 'GET' || req.url === '/hang-sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n')
      }
      // Keep connection stalled with no further bytes until client aborts.
      const keep = setTimeout(() => { if (!res.writableEnded) res.end() }, 10_000)
      keep.unref()
      res.on('close', () => { clearTimeout(keep); if (!res.writableEnded) res.end() })
    })
    await new Promise(resolve => hangMcp.listen(0, '127.0.0.1', resolve))
    const hangBase = 'http://127.0.0.1:' + hangMcp.address().port
    const idleCfg = loadConfig({
      PORT: '0',
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: 'm'.repeat(40),
      DSMATRIX_TENANT_ID: 'mcp-idle-org',
      DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
      DSMATRIX_GATEWAY: 'direct',
      DSMATRIX_GATEWAY_MAX_CONCURRENT: '1',
      DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS: '250',
      DSMATRIX_UPSTREAM_URL: hangBase,
      DSMATRIX_UPSTREAM_KEY: 'sk-upstream-idle',
    })
    const idleDb = await openDb('sqlite:' + join(work, 'mcp-idle.sqlite'))
    const idleApp = await createApp({ config: idleCfg, db: idleDb })
    try {
      const idleBase = await idleApp.listen()
      idleCfg.publicUrl = idleBase
      await idleApp.store.createUser({ email: 'idle@acme.example', name: 'Idle', role: 'admin' })
      const idleLogin = await fetch(idleBase + '/admin/api/login/dev', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'idle@acme.example' }),
      })
      const idleCookie = idleLogin.headers.get('set-cookie').split(';')[0]
      const idleAdmin = async (method, path, body) => {
        const res = await fetch(idleBase + path, {
          method, headers: { cookie: idleCookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })
        return { status: res.status, body: await res.json().catch(() => null) }
      }
      await idleAdmin('PUT', '/admin/api/mcps/hang-sse', {
        title: 'Hang SSE', distribution: 'everyone', proxy: true,
        config: { transport: 'streamable-http', url: hangBase + '/hang-sse', enabled: true },
      })
      await idleAdmin('PUT', '/admin/api/mcps/ok-mcp', {
        title: 'OK MCP', distribution: 'everyone', proxy: true,
        config: { transport: 'streamable-http', url: hangBase + '/ok', enabled: true },
      })
      const idleEnroll = await (await fetch(idleBase + '/admin/api/enrollment', { headers: { cookie: idleCookie } })).json()
      const idleSession = new ServerSession({
        enrollment: idleEnroll, home: join(work, 'idle-client'), secrets: PLAIN_CODEC,
        openBrowser: async (url) => {
          const init = await fetch(url, { redirect: 'manual' })
          const flow = /name="flow" value="([^"]+)"/.exec(await init.text())[1]
          const flowCookie = init.headers.getSetCookie().map(c => c.split(';')[0]).find(c => c.startsWith('dsmatrix_auth_flow='))
          const done = await fetch(idleBase + '/v1/auth/dev', {
            method: 'POST', redirect: 'manual', headers: { cookie: flowCookie },
            body: new URLSearchParams({ flow, email: 'idle@acme.example' }),
          })
          await fetch(done.headers.get('location'))
        },
        clientVersion: '1.0.0', signInTimeoutMs: 3000,
      })
      await idleSession.signIn()
      const idleKey = (await idleSession.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
      const postHang = await fetch(idleBase + '/mcp/hang-sse', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + idleKey, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hang_tool', arguments: {} } }),
      })
      assert.equal(postHang.status, 200)
      await postHang.text()
      const hangRow = (await idleAdmin('GET', '/admin/api/usage/mcp/requests?limit=1')).body[0]
      assert.equal(hangRow.error, 'upstream_timeout', 'S3-2: stalled MCP POST SSE must record upstream_timeout')
      const getHang = await fetch(idleBase + '/mcp/hang-sse', {
        method: 'GET',
        headers: { authorization: 'Bearer ' + idleKey, accept: 'text/event-stream' },
      })
      assert.equal(getHang.status, 200)
      await getHang.text()
      const okAfter = await fetch(idleBase + '/mcp/ok-mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + idleKey, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ok_tool', arguments: {} } }),
      })
      assert.equal(okAfter.status, 200, 'S3-2: concurrency slot must be released after MCP idle timeout')
      assert.match(await okAfter.text(), /slot-free/)
      console.log('✓ MCP stream idle timeout interrupts stalled POST/GET SSE and releases concurrency slots (S3-2)')
    } finally {
      await idleApp.close()
      hangMcp.closeAllConnections()
      hangMcp.close()
    }
  }
} finally {
  await app.close()
  upstreamMcp.close()
  mcpRedirectTrap.close()
  upstreamLlm.close()
  rmSync(work, { recursive: true, force: true })
}
