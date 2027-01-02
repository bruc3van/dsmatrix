/**
 * The built-in model gateway (DSMATRIX_GATEWAY=direct), end to end: the real
 * management server on SQLite, a fake OpenAI-compatible upstream, and the
 * desktop client's real ServerSession for sign-in.
 *
 * Covers: personal keys delivered in the document and stored only as hashes,
 * the upstream key never leaving the server, model allow-lists read from the
 * person's profiles at request time, streamed and plain responses passed
 * through, usage counted per person, and keys refused once a person is
 * disabled.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateDesiredState, validateEnrollment } from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { costOf, periodWindow, tokensFrom } from '../apps/server/src/metering.ts'
import { migrate } from '../apps/server/src/migrations.ts'
import { assertSafeOutboundUrl, isCloudMetadataIp, isHostInPrivateAllowlist, parseAllowedPrivateHosts } from '../apps/server/src/outbound-guard.ts'
import { PLAIN_CODEC, ServerSession } from '../src/pro/enterprise/server-session.ts'

// Calendar windows follow the organisation's time zone: 2026-11-15 10:00 in Shanghai is a Sunday.
{
  const now = Date.UTC(2026, 10, 15, 2, 0)
  assert.deepEqual(periodWindow('day', now, 'Asia/Shanghai'), { start: Date.UTC(2026, 10, 14, 16), reset: Date.UTC(2026, 10, 15, 16), rolling: false })
  assert.equal(periodWindow('week', now, 'Asia/Shanghai').start, Date.UTC(2026, 10, 8, 16), 'weeks start on Monday')
  assert.deepEqual([periodWindow('month', now, 'Asia/Shanghai').start, periodWindow('month', now, 'Asia/Shanghai').reset], [Date.UTC(2026, 9, 31, 16), Date.UTC(2026, 10, 30, 16)])
  assert.equal(periodWindow('5h', now, 'UTC').start, now - 5 * 3_600_000)
  const afterSpringChange = Date.parse('2025-03-09T16:00:00Z')
  const spring = periodWindow('day', afterSpringChange, 'America/New_York')
  assert.deepEqual([spring.start, spring.reset], [Date.UTC(2025, 2, 9, 5), Date.UTC(2025, 2, 10, 4)], 'both daily boundaries follow the local clock across DST')
  const fall = periodWindow('month', Date.parse('2025-11-03T16:00:00Z'), 'America/New_York')
  assert.deepEqual([fall.start, fall.reset], [Date.UTC(2025, 10, 1, 4), Date.UTC(2025, 11, 1, 5)])
  assert.deepEqual(tokensFrom({ prompt_tokens: 100, prompt_cache_hit_tokens: 30, completion_tokens: 10 }), { input: 70, cacheRead: 30, output: 10, reasoning: 0 })
  assert.deepEqual(tokensFrom({ input_tokens: 50, input_tokens_details: { cached_tokens: 20 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } }), { input: 30, cacheRead: 20, output: 5, reasoning: 3 })
  assert.equal(costOf({ input: 1, cacheRead: 0, output: 1, reasoning: 0 }, { input: null, output: null, cacheRead: null }), null, 'a model without a price has no cost, not zero')
  console.log('✓ calendar windows follow the time zone; Chat, Responses and DeepSeek token counts are read')
}

const work = mkdtempSync(join(tmpdir(), 'dsh-gateway-check-'))
const seen = []
const redirectTrapHits = []
const redirectTrap = createServer((req, res) => {
  redirectTrapHits.push({ url: req.url, authorization: req.headers.authorization })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{"trap":true}')
})
await new Promise(resolve => redirectTrap.listen(0, '127.0.0.1', resolve))
const redirectTrapUrl = 'http://127.0.0.1:' + String(redirectTrap.address().port) + '/steal'
const upstream = createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    const json = JSON.parse(body || '{}')
    seen.push({ path: req.url, authorization: req.headers.authorization, body: json })
    const content = json.messages?.[0]?.content
    if (content === 'redirect-302') {
      res.writeHead(302, { location: redirectTrapUrl })
      res.end()
      return
    }
    if (content === 'abort-before-first-byte') {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'late' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }))
        }
      }, 500)
      timer.unref()
      req.on('close', () => clearTimeout(timer))
      return
    }
    if (json.stream === true) {
      if (content === 'mixed-case-sse') {
        res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8' })
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'mixed' }, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 3 } }) + '\n\n')
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (content === 'disconnect-after-done' || content === 'disconnect-before-done' || content === 'disconnect-after-usage-before-done') {
        if (content === 'disconnect-after-done') {
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n')
          res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 1 } }) + '\n\n')
          res.write('data: [DONE]\n\n')
        } else if (content === 'disconnect-after-usage-before-done') {
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'complete-text' }, finish_reason: 'stop' }] }) + '\n\n')
          res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 80 } }) + '\n\n')
        } else {
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'half' } }] }) + '\n\n')
        }
        const timer = setTimeout(() => { if (!res.writableEnded) res.end() }, 5000)
        timer.unref()
        res.on('close', () => { clearTimeout(timer); if (!res.writableEnded) res.end() })
        return
      }
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'he' } }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'llo' } }] }) + '\n\n')
      if (json.stream_options?.include_usage === true) {
        res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }) + '\n\n')
      }
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'hello' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }))
  })
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
// A second model service, added in the console's model catalog.
const vendorSeen = []
const vendor = createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'vendor-model' }, { id: 'vendor-mini' }] })); return }
    const json = JSON.parse(body || '{}')
    vendorSeen.push({ authorization: req.headers.authorization, model: json.model })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ model: json.model + '-v2', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens: 200 } }))
  })
})
await new Promise(resolve => vendor.listen(0, '127.0.0.1', resolve))
const vendorUrl = 'http://127.0.0.1:' + String(vendor.address().port) + '/v1'

const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'acme', DSMATRIX_TENANT_NAME: 'Acme', DSMATRIX_DEV_LOGIN: '1', DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1', DSMATRIX_BOOTSTRAP_TOKEN: 'bootstrap-secret',
  DSMATRIX_GATEWAY: 'direct', DSMATRIX_UPSTREAM_URL: 'http://127.0.0.1:' + String(upstream.address().port) + '/v1', DSMATRIX_UPSTREAM_KEY: 'sk-real-upstream',
})
// DSMATRIX_CHECK_DATABASE_URL=postgres://… runs the same checks against PostgreSQL (an empty database).
const app = await createApp({ config, db: await openDb(process.env.DSMATRIX_CHECK_DATABASE_URL ?? 'sqlite:' + join(work, 'server.sqlite')) })
const base = await app.listen()
config.publicUrl = base

let cookie = ''
async function admin(method, path, body) {
  const response = await fetch(base + path, { method, headers: { cookie, ...body !== undefined && { 'content-type': 'application/json' } }, ...body !== undefined && { body: JSON.stringify(body) } })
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
const llm = (key, path, body) => fetch(base + '/llm/v1/' + path, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
  ...body !== undefined && { body: JSON.stringify(body) },
})

try {
  const login = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'bootstrap-secret' }) })
  cookie = login.headers.get('set-cookie').split(';')[0]
  const me = (await admin('GET', '/admin/api/me')).body
  assert.equal(me.gateway, 'direct')
  assert.equal(me.gatewayUrl, base + '/llm/v1', 'the console shows the address profiles route to')
  await admin('POST', '/admin/api/users', { name: 'Alice', email: 'alice@acme.example' })
  await admin('PUT', '/admin/api/catalog/models/deepseek-chat', { name: 'DeepSeek Chat', upstreamId: 'default', upstreamModel: 'deepseek-chat', prices: { input: null, output: null } })
  await admin('PUT', '/admin/api/catalog/models/deepseek-reasoner', { name: 'DeepSeek Reasoner', upstreamId: 'default', upstreamModel: 'deepseek-reasoner', prices: { input: null, output: null } })
  const profile = (await admin('POST', '/admin/api/profiles', { name: 'Company', spec: {
    models: { providers: { company: { api: 'openai-completions', baseURL: me.gatewayUrl, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }] } }, default: { provider: 'company', model: 'deepseek-chat' } },
  } })).body
  await admin('POST', '/admin/api/bindings', { profileId: profile.id, targetType: 'tenant' })

  const enrollment = validateEnrollment((await admin('GET', '/admin/api/enrollment')).body).value
  const session = new ServerSession({ enrollment, home: join(work, 'alice'), secrets: PLAIN_CODEC, openBrowser: browserFor('alice@acme.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
  await session.signIn()
  const state = await session.fetchDesiredState()
  const key = state.credentials.DSMATRIX_ORG_GATEWAY_KEY
  assert.match(key, /^sk-dsmatrix-/, 'a personal key of the built-in gateway is delivered')
  assert.equal(JSON.stringify(state).includes('sk-real-upstream'), false, 'the upstream key never reaches the client')
  const stored = await app.store.db.all('SELECT key_hash FROM proxy_keys')
  assert.equal(stored.length, 1)
  assert.notEqual(stored[0].key_hash, key, 'personal keys are stored only as hashes')
  console.log('✓ the document carries a personal gateway key; the upstream key stays on the server')

  assert.deepEqual((await (await llm(key, 'models')).json()).data.map(model => model.id), ['deepseek-chat'])
  const plain = await llm(key, 'chat/completions', { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(plain.status, 200)
  assert.equal((await plain.json()).choices[0].message.content, 'hello')
  assert.equal(seen.at(-1).authorization, 'Bearer sk-real-upstream', 'the upstream sees the organisation key')
  assert.equal(seen.at(-1).path, '/v1/chat/completions')
  const streamed = await llm(key, 'chat/completions', { model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.match(streamed.headers.get('content-type'), /event-stream/)
  const text = await streamed.text()
  assert.match(text, /"he"[\s\S]*"llo"[\s\S]*\[DONE\]/, 'a stream passes through in order')
  assert.deepEqual(seen.at(-1).body.stream_options, { include_usage: true }, 'streamed chat asks for usage')
  console.log('✓ plain and streamed chat completions pass through to the upstream')

  const refused = await llm(key, 'chat/completions', { model: 'gpt-secret', messages: [] })
  assert.equal(refused.status, 400)
  assert.equal((await refused.json()).error.type, 'model_not_allowed')
  assert.equal((await llm('sk-dsmatrix-forged', 'chat/completions', { model: 'deepseek-chat' })).status, 401)
  // A profile change applies to the next request, without reissuing keys.
  await admin('PUT', '/admin/api/profiles/' + profile.id, { spec: { models: { providers: { company: { api: 'openai-completions', baseURL: me.gatewayUrl, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] } } } } })
  const reasoned = await llm(key, 'chat/completions', { model: 'deepseek-reasoner', messages: [] })
  assert.equal(reasoned.status, 200)
  // The gateway records a request before it ends the response, not before it
  // sends the headers: read to the end, or the count below races the record.
  await reasoned.text()
  console.log('✓ only models the person\'s profiles route here are allowed, read at request time')

  const usage = (await admin('GET', '/admin/api/usage')).body.rows
  assert.equal(usage.length, 1)
  assert.deepEqual([usage[0].requests, usage[0].prompt_tokens, usage[0].completion_tokens], [3, 17, 4])
  console.log('✓ requests and tokens are counted per person and day')

  // Concurrent streamed requests for the same user commit accurately through batched gateway_requests + gateway_usage writes.
  {
    const beforeUsage = (await admin('GET', '/admin/api/usage')).body.rows[0]
    const beforeCount = (await app.store.db.get('SELECT COUNT(*) AS n FROM gateway_requests WHERE tenant_id = $1', [app.store.tenantId])).n
    const concurrentStreams = await Promise.all(Array.from({ length: 6 }, async () => {
      const res = await llm(key, 'chat/completions', { model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'burst' }] })
      assert.equal(res.status, 200)
      await res.text()
    }))
    assert.equal(concurrentStreams.length, 6)
    const afterUsage = (await admin('GET', '/admin/api/usage')).body.rows[0]
    const afterCount = (await app.store.db.get('SELECT COUNT(*) AS n FROM gateway_requests WHERE tenant_id = $1', [app.store.tenantId])).n
    assert.equal(afterCount - beforeCount, 6, 'all concurrent requests are persisted in gateway_requests')
    assert.equal(afterUsage.requests - beforeUsage.requests, 6, 'all concurrent requests are aggregated in gateway_usage')
    assert.equal(afterUsage.prompt_tokens - beforeUsage.prompt_tokens, 6 * 7)
    assert.equal(afterUsage.completion_tokens - beforeUsage.completion_tokens, 6 * 2)
    console.log('✓ concurrent streamed requests aggregate accurately via batched writes')
  }

  // ---- model catalog: a second upstream, names people use, prices ----
  const preview = await admin('POST', '/admin/api/catalog/upstreams/test', { baseUrl: vendorUrl, apiKey: 'sk-vendor' })
  assert.deepEqual(preview.body.models, ['vendor-model', 'vendor-mini'])
  assert.equal((await admin('GET', '/admin/api/catalog')).body.upstreams.length, 1, 'preview leaves no saved provider')
  const invalid = await admin('POST', '/admin/api/catalog/upstreams', {
    name: 'Rolled back', baseUrl: vendorUrl, models: [{ upstreamModel: 'rolled-back-model' }, { upstreamModel: '' }],
  })
  assert.equal(invalid.status, 400)
  let catalog = (await admin('GET', '/admin/api/catalog')).body
  assert.ok(!catalog.upstreams.some(upstream => upstream.name === 'Rolled back'))
  assert.ok(!catalog.models.some(model => model.id === 'rolled-back-model'))

  const selection = [{ upstreamModel: 'shared-model', name: 'Shared model' }]
  const first = (await admin('POST', '/admin/api/catalog/upstreams', { name: 'First provider', baseUrl: vendorUrl, models: selection })).body
  const second = (await admin('POST', '/admin/api/catalog/upstreams', { name: 'Second provider', baseUrl: vendorUrl, models: selection })).body
  assert.equal(first.models, 1)
  assert.equal(second.models, 1)
  const repeated = await admin('PATCH', '/admin/api/catalog/upstreams/' + second.id, { models: selection })
  assert.equal(repeated.body.models, 1)
  const conflict = await admin('PUT', '/admin/api/catalog/models/shared-model', { upstreamId: second.id, createOnly: true })
  assert.equal(conflict.status, 409)
  catalog = (await admin('GET', '/admin/api/catalog')).body
  assert.deepEqual(catalog.models.filter(model => model.upstreamModel === 'shared-model').map(model => [model.id, model.upstreamId]).sort(),
    [['shared-model', first.id], [second.id + '/shared-model', second.id]].sort())
  console.log('✓ model discovery leaves no saved provider, selection saves atomically, and provider conflicts preserve public model IDs')

  const added = (await admin('POST', '/admin/api/catalog/upstreams', { name: 'Vendor', baseUrl: vendorUrl, apiKey: 'sk-vendor' })).body
  assert.equal(added.hasKey, true)
  assert.equal(JSON.stringify((await admin('GET', '/admin/api/catalog')).body).includes('sk-vendor'), false, 'an upstream key is never sent back')
  assert.deepEqual((await admin('POST', '/admin/api/catalog/upstreams/' + added.id + '/test')).body.models, ['vendor-model', 'vendor-mini'])
  await admin('PUT', '/admin/api/catalog/models/company-chat', { name: 'Company chat', upstreamId: added.id, upstreamModel: 'vendor-model', prices: { input: 2, output: 8, cacheRead: 0.5 } })
  await admin('PUT', '/admin/api/catalog/models/cheap', { name: 'Cheap', upstreamId: added.id, upstreamModel: 'vendor-mini', prices: { input: 1, output: 2 } })
  await admin('PUT', '/admin/api/profiles/' + profile.id, { spec: { models: { providers: { company: { api: 'openai-completions', baseURL: me.gatewayUrl, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'company-chat' }] } } } } })
  const routed = await llm(key, 'chat/completions', { model: 'company-chat', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(routed.status, 200)
  await routed.text()
  assert.deepEqual(vendorSeen.at(-1), { authorization: 'Bearer sk-vendor', model: 'vendor-model' }, 'the catalog sends the request to its upstream, under the name that upstream knows')
  console.log('✓ the model catalog routes a model to its own upstream and key')

  const summary = (await admin('GET', '/admin/api/usage/summary')).body
  const byModel = summary.byModel.find(row => row.key === 'company-chat')
  // 600 uncached × 2 + 400 cached × 0.5 + 200 out × 8 yuan per million = 3000 micro-yuan
  assert.deepEqual([byModel.requests, byModel.input, byModel.cacheRead, byModel.output, byModel.costMicros], [1, 600, 400, 200, 3000])
  assert.ok(summary.totals.unpriced >= 3, 'calls to models without a price are counted apart, not as free')
  assert.ok(summary.totals.refused >= 1, 'refused calls are recorded too')
  assert.equal(summary.byUser.length, 1)
  assert.equal(summary.totals.activeMembers, 1)
  const latest = (await admin('GET', '/admin/api/usage/requests?limit=1')).body[0]
  assert.deepEqual([latest.model, latest.served_model, latest.status, latest.stop_reason], ['company-chat', 'vendor-model-v2', 'ok', 'stop'])
  const csv = await (await fetch(base + '/admin/api/usage/export', { headers: { cookie } })).text()
  assert.match(csv, /^\ufeff?time,member,email,department,model/)
  assert.match(csv, /Alice,alice@acme\.example,,company-chat,vendor-model-v2/)
  console.log('✓ each request is recorded with tokens, cache, cost and how it ended; usage exports as CSV')

  // Toggling model enabled state records distinct disable/enable audit actions.
  {
    const disabled = await admin('PUT', '/admin/api/catalog/models/company-chat', { enabled: false })
    assert.equal(disabled.status, 200)
    const afterDisable = (await admin('GET', '/admin/api/audit?limit=5')).body[0]
    assert.deepEqual([afterDisable.action, afterDisable.target], ['catalog.model.disabled', 'company-chat'])
    const enabled = await admin('PUT', '/admin/api/catalog/models/company-chat', { enabled: true })
    assert.equal(enabled.status, 200)
    const afterEnable = (await admin('GET', '/admin/api/audit?limit=5')).body[0]
    assert.deepEqual([afterEnable.action, afterEnable.target], ['catalog.model.enabled', 'company-chat'])
    console.log('✓ model disable and enable record distinct audit actions')
  }

  // ---- limits ----
  const person = (await admin('GET', '/admin/api/users')).body.find(user => user.email === 'alice@acme.example')
  const daily = (await admin('POST', '/admin/api/quotas', { scopeType: 'member_default', period: 'day', metric: 'tokens', amount: 1000, action: 'fallback', fallbackModel: 'cheap' })).body
  const fell = await llm(key, 'chat/completions', { model: 'company-chat', messages: [] })
  assert.equal(fell.status, 200)
  await fell.text()
  assert.equal(fell.headers.get('x-dsmatrix-fallback-model'), 'cheap')
  assert.equal(vendorSeen.at(-1).model, 'vendor-mini', 'a spent fallback limit sends the request to the cheaper model')
  assert.equal((await admin('GET', '/admin/api/usage/requests?limit=1')).body[0].fallback_from, 'company-chat')
  const own = (await admin('POST', '/admin/api/quotas', { scopeType: 'user', scopeId: person.id, period: 'day', metric: 'cost', amount: 0.001, action: 'block' })).body
  const blocked = await llm(key, 'chat/completions', { model: 'company-chat', messages: [] })
  assert.equal(blocked.status, 429)
  const blockedBody = await blocked.json()
  assert.equal(blockedBody.error.type, 'quota_exceeded')
  assert.equal(blockedBody.error.quota?.metric, 'cost')
  assert.equal(blockedBody.error.quota?.period, 'day')
  assert.equal(blockedBody.error.quota?.amount, 1000)
  assert.equal(blockedBody.error.quota?.resetAt, new Date(periodWindow('day', Date.now(), config.timeZone).reset).toISOString())
  assert.match(blockedBody.error.message, /重置|reset/i)
  assert.ok(Number(blocked.headers.get('retry-after')) > 0, 'a refused call says when to try again')
  const deviceQuotasRes = await session.call('GET', '/v1/quotas')
  const deviceQuotas = await deviceQuotasRes.json()
  assert.equal(deviceQuotas.timeZone, config.timeZone)
  assert.ok(deviceQuotas.quotas.some(q => q.id === own.id && q.spent === true && q.resetAt === blockedBody.error.quota.resetAt), 'FIX-008: /v1/quotas returns spent quota and resetAt')
  const status = (await admin('GET', '/admin/api/users/' + person.id + '/quotas')).body
  assert.deepEqual(status.map(item => [item.quota.metric, item.spent]).sort(), [['cost', true], ['tokens', true]])
  const overview = (await admin('GET', '/admin/api/quotas')).body
  assert.equal(overview.find(item => item.quota.id === daily.id).people[0].userId, person.id, 'the limits page lists people who used 80% or more')
  assert.equal(overview.find(item => item.quota.id === own.id).reset, periodWindow('day', Date.now(), config.timeZone).reset)
  await admin('DELETE', '/admin/api/quotas/' + own.id)
  await admin('DELETE', '/admin/api/quotas/' + daily.id)
  const reqDaily = (await admin('POST', '/admin/api/quotas', { scopeType: 'member_default', period: 'day', metric: 'requests', amount: 1, action: 'block' })).body
  const reqBlocked = await llm(key, 'chat/completions', { model: 'company-chat', messages: [] })
  assert.equal(reqBlocked.status, 429)
  const reqBlockedBody = await reqBlocked.json()
  assert.equal(reqBlockedBody.error.quota?.metric, 'requests')
  assert.equal(reqBlockedBody.error.quota?.amount, 1)
  assert.match(reqBlockedBody.error.message, /每天.*1\s*次.*重置/)
  await admin('DELETE', '/admin/api/quotas/' + reqDaily.id)
  assert.equal((await llm(key, 'chat/completions', { model: 'company-chat', messages: [] })).status, 200, 'lifting the limits lets requests through again')
  console.log('✓ limits per person: a spent one refuses with Retry-After, or falls back to a cheaper model')

  // A department budget counts everyone in it, sub-departments included.
  const sales = (await admin('POST', '/admin/api/departments', { name: 'Sales' })).body
  const east = (await admin('POST', '/admin/api/departments', { name: 'East', parentId: sales.id })).body
  await admin('PATCH', '/admin/api/users/' + person.id, { departmentId: east.id })
  const departmentCall = await llm(key, 'chat/completions', { model: 'company-chat', messages: [] })
  assert.equal(departmentCall.status, 200)
  await departmentCall.text()
  const budget = (await admin('POST', '/admin/api/quotas', { scopeType: 'department', scopeId: sales.id, period: 'minute', metric: 'requests', amount: 1, action: 'block' })).body
  assert.equal((await llm(key, 'chat/completions', { model: 'company-chat', messages: [] })).status, 429, 'a sub-department\'s requests count toward the parent\'s budget')
  await admin('DELETE', '/admin/api/quotas/' + budget.id)
  console.log('✓ department limits include sub-departments')

  // Disconnecting after [DONE] records ok; disconnecting mid-stream still records stream_interrupted.
  {
    const streamAndAbortOn = async (marker, content) => {
      const ac = new AbortController()
      const response = await fetch(base + '/llm/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content }] }),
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
    const knownIds = new Set((await admin('GET', '/admin/api/usage/requests?limit=20')).body.map(row => row.id))
    const waitForNewRequest = async () => {
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        const rows = (await admin('GET', '/admin/api/usage/requests?limit=10')).body
        const hit = rows.find(row => !knownIds.has(row.id))
        if (hit !== undefined) {
          knownIds.add(hit.id)
          return hit
        }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error('timed out waiting for gateway_requests row')
    }
    await streamAndAbortOn('[DONE]', 'disconnect-after-done')
    const afterDone = await waitForNewRequest()
    assert.equal(afterDone.status, 'ok')
    assert.equal(afterDone.error, null)
    assert.equal(afterDone.stop_reason, 'stop')
    assert.equal(afterDone.input_tokens, 9)
    assert.equal(afterDone.output_tokens, 1)

    await streamAndAbortOn('half', 'disconnect-before-done')
    const beforeDone = await waitForNewRequest()
    assert.equal(beforeDone.status, 'error')
    assert.equal(beforeDone.error, 'stream_interrupted')
    assert.ok(beforeDone.input_tokens + beforeDone.output_tokens > 0, 'S3-1: early abort before usage still records conservative token estimate')
    assert.equal(beforeDone.output_tokens, 1, 'SSE fallback estimates output from delta content bytes, not full SSE JSON framing')

    // S3-1: client passing stream_options.include_usage=false is overridden to true, and abort before [DONE] after usage counts against quota.
    const includeUsageFalseRes = await llm(key, 'chat/completions', {
      model: 'deepseek-chat', stream: true, stream_options: { include_usage: false },
      messages: [{ role: 'user', content: 'force-usage' }],
    })
    assert.equal(includeUsageFalseRes.status, 200)
    await includeUsageFalseRes.text()
    assert.equal(seen.at(-1).body.stream_options?.include_usage, true, 'S3-1: proxy must force include_usage: true')
    const forcedUsageRow = await waitForNewRequest()
    assert.equal(forcedUsageRow.input_tokens, 7)
    assert.equal(forcedUsageRow.output_tokens, 2)

    const usedBeforeInterrupt = (await admin('GET', '/admin/api/usage/summary')).body.totals.tokens
    const tokenQuota = (await admin('POST', '/admin/api/quotas', { scopeType: 'user', scopeId: person.id, period: 'day', metric: 'tokens', amount: usedBeforeInterrupt + 100, action: 'block' })).body
    const ac2 = new AbortController()
    const interruptedUsageRes = await fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'disconnect-after-usage-before-done' }] }),
      signal: ac2.signal,
    })
    assert.equal(interruptedUsageRes.status, 200)
    const r2 = interruptedUsageRes.body.getReader()
    const d2 = new TextDecoder()
    let buf2 = ''
    try {
      while (true) {
        const { done, value } = await r2.read()
        if (done) break
        buf2 += d2.decode(value, { stream: true })
        if (buf2.includes('"completion_tokens":80')) { ac2.abort(); break }
      }
    } catch (error) {
      if (!ac2.signal.aborted) throw error
    }
    const interruptedUsageRow = await waitForNewRequest()
    assert.equal(interruptedUsageRow.error, 'stream_interrupted')
    assert.equal(interruptedUsageRow.input_tokens, 120)
    assert.equal(interruptedUsageRow.output_tokens, 80)
    const blockedAfterInterrupt = await llm(key, 'chat/completions', { model: 'deepseek-chat', messages: [{ role: 'user', content: 'should-block' }] })
    assert.equal(blockedAfterInterrupt.status, 429, 'S3-1: stream_interrupted tokens must count against token quota')
    await admin('DELETE', '/admin/api/quotas/' + tokenQuota.id)
    console.log('✓ streamed completions force include_usage: true and count stream_interrupted/early-abort tokens against quota (S3-1)')
  }

  // FIX-004: disabling a catalog model bumps revision, filters it out of desired-state, and rejects calls with 400 + Chinese reason (never 403 AUTH).
  const revBeforeDisable = (await admin('GET', '/admin/api/me')).body.organization.revision
  await admin('PUT', '/admin/api/catalog/models/company-chat', { upstreamId: added.id, upstreamModel: 'vendor-model', enabled: false })
  const revAfterDisable = (await admin('GET', '/admin/api/me')).body.organization.revision
  assert.ok(revAfterDisable > revBeforeDisable, 'disabling a model bumps config revision')
  const stateAfterDisable = await session.fetchDesiredState()
  const disabledListedIds = Object.values(stateAfterDisable.models?.providers ?? {}).flatMap(route => route.models.map(m => m.id))
  assert.equal(disabledListedIds.includes('company-chat'), false, 'disabled model is excluded from desired state')
  const disabledCall = await llm(key, 'chat/completions', { model: 'company-chat', messages: [] })
  assert.equal(disabledCall.status, 400, 'disabled model refusal must not return 403 AUTH')
  const disabledErr = (await disabledCall.json()).error
  assert.equal(disabledErr.type, 'model_disabled')
  assert.match(disabledErr.message, /停用/)
  await admin('PUT', '/admin/api/catalog/models/company-chat', { upstreamId: added.id, upstreamModel: 'vendor-model', enabled: true })
  const revAfterEnable = (await admin('GET', '/admin/api/me')).body.organization.revision
  assert.ok(revAfterEnable > revAfterDisable, 're-enabling a model bumps config revision')
  const stateAfterEnable = await session.fetchDesiredState()
  assert.ok(Object.values(stateAfterEnable.models?.providers ?? {}).flatMap(route => route.models.map(m => m.id)).includes('company-chat'))
  console.log('✓ disabling a model bumps revision, filters desired state, and returns 400 with Chinese reason (FIX-004)')

  // Editing catalog model capabilities (name, contextWindow, maxTokens, input, reasoningEfforts)
  // syncs to existing profile assignments without re-saving the profile, while legacy proto<=4 clients strip new keys.
  {
    const updatedCatalog = await admin('PUT', '/admin/api/catalog/models/company-chat', {
      name: 'Company Chat Vision',
      contextWindow: 256000,
      maxTokens: 16384,
      input: ['text', 'image'],
      reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' },
    })
    assert.equal(updatedCatalog.status, 200)
    assert.deepEqual(updatedCatalog.body.input, ['text', 'image'])
    assert.equal(updatedCatalog.body.maxTokens, 16384)
    assert.deepEqual(updatedCatalog.body.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })
    const syncedState = await session.fetchDesiredState()
    const syncedModel = Object.values(syncedState.models?.providers ?? {}).flatMap(r => r.models).find(m => m.id === 'company-chat')
    assert.equal(syncedModel?.name, 'Company Chat Vision')
    assert.equal(syncedModel?.contextWindow, 256000)
    assert.equal(syncedModel?.maxTokens, 16384)
    assert.deepEqual(syncedModel?.input, ['text', 'image'])
    assert.deepEqual(syncedModel?.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })

    const proto4Doc = await app.composer.signedFor(person, session.deviceId(), { mcp: true, branding: true, modelCapabilities: false })
    const proto4Model = Object.values(proto4Doc.signed.payload.models?.providers ?? {}).flatMap(r => r.models).find(m => m.id === 'company-chat')
    assert.equal('input' in proto4Model, false, 'protocol<=4 devices do not receive input field')
    assert.equal('reasoningEfforts' in proto4Model, false, 'protocol<=4 devices do not receive reasoningEfforts field')
    assert.equal(validateDesiredState(proto4Doc.signed.payload).ok, true)

    // Invalid capability payloads (including non-numeric types) are refused at saveModel.
    assert.equal((await admin('PUT', '/admin/api/catalog/models/company-chat', { input: [] })).status, 400)
    assert.equal((await admin('PUT', '/admin/api/catalog/models/company-chat', { reasoningEfforts: { off: null } })).status, 400)
    assert.equal((await admin('PUT', '/admin/api/catalog/models/company-chat', { maxTokens: true })).status, 400)
    assert.equal((await admin('PUT', '/admin/api/catalog/models/company-chat', { contextWindow: [1024] })).status, 400)

    // Legacy tags input remains backward-compatible and clearing optional fields removes them from DesiredState.
    const legacySaved = await admin('PUT', '/admin/api/catalog/models/legacy-tags-compat', {
      name: 'Legacy Tags Model', upstreamId: 'default', upstreamModel: 'legacy-tags-compat',
      tags: ['vision', 'reasoning', 'code'],
    })
    assert.equal(legacySaved.status, 200)
    assert.deepEqual(legacySaved.body.input, ['text', 'image'])
    assert.deepEqual(legacySaved.body.reasoningEfforts, { off: null, low: 'low', medium: 'medium', high: 'high' })

    assert.equal((await admin('PUT', '/admin/api/catalog/models/company-chat', { reasoningEfforts: false })).status, 200)
    const falseReasoningState = await session.fetchDesiredState()
    const falseReasoningModel = Object.values(falseReasoningState.models?.providers ?? {}).flatMap(r => r.models).find(m => m.id === 'company-chat')
    assert.equal(falseReasoningModel?.reasoningEfforts, false)

    assert.equal((await admin('PUT', '/admin/api/catalog/models/company-chat', { reasoningEfforts: null, maxTokens: null })).status, 200)
    const clearedState = await session.fetchDesiredState()
    const clearedModel = Object.values(clearedState.models?.providers ?? {}).flatMap(r => r.models).find(m => m.id === 'company-chat')
    assert.equal('reasoningEfforts' in clearedModel, false)
    assert.equal('maxTokens' in clearedModel, false)

    // Adding a duplicate-named model via saveProvider & renaming an upstream both bump revision and update displayName.
    const revBeforeUpstream = (await admin('GET', '/admin/api/me')).body.organization.revision
    const dupUpstream = await admin('POST', '/admin/api/catalog/upstreams', {
      name: 'Mirror Vendor', baseUrl: vendorUrl, models: [{ upstreamModel: 'dup-vendor-model', name: 'Company Chat Vision' }],
    })
    assert.equal(dupUpstream.status, 200)
    const revAfterDupAdd = (await admin('GET', '/admin/api/me')).body.organization.revision
    assert.ok(revAfterDupAdd > revBeforeUpstream, 'adding upstream models bumps revision')
    const disambigState = await session.fetchDesiredState()
    const disambigModel = Object.values(disambigState.models?.providers ?? {}).flatMap(r => r.models).find(m => m.id === 'company-chat')
    assert.equal(disambigModel?.name, 'Company Chat Vision / Vendor')

    await admin('PATCH', '/admin/api/catalog/upstreams/' + added.id, { name: 'Vendor Renamed' })
    const revAfterRename = (await admin('GET', '/admin/api/me')).body.organization.revision
    assert.ok(revAfterRename > revAfterDupAdd, 'renaming upstream bumps revision')
    const renamedState = await session.fetchDesiredState()
    const renamedModel = Object.values(renamedState.models?.providers ?? {}).flatMap(r => r.models).find(m => m.id === 'company-chat')
    assert.equal(renamedModel?.name, 'Company Chat Vision / Vendor Renamed')

    // Non-gateway custom routes also strip input/reasoningEfforts for protocol<=4 clients.
    await admin('PUT', '/admin/api/profiles/' + profile.id, {
      spec: {
        models: {
          providers: {
            company: { api: 'openai-completions', baseURL: me.gatewayUrl, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'company-chat' }] },
            custom: { api: 'openai-completions', baseURL: vendorUrl, models: [{ id: 'custom-vision', name: 'Custom Vision', input: ['text', 'image'], reasoningEfforts: { off: null, low: 'low' } }] },
          },
        },
      },
    })
    const customP4 = await app.composer.signedFor(person, session.deviceId(), { mcp: true, branding: true, modelCapabilities: false })
    const customRouteP4 = customP4.signed.payload.models?.providers?.custom?.models?.[0]
    assert.equal(customRouteP4?.id, 'custom-vision')
    assert.equal('input' in customRouteP4, false, 'non-gateway custom route strips input on protocol<=4')
    assert.equal('reasoningEfforts' in customRouteP4, false, 'non-gateway custom route strips reasoningEfforts on protocol<=4')

    // Clean up temporary test models/upstreams and restore profile.
    await admin('DELETE', '/admin/api/catalog/models/legacy-tags-compat')
    await admin('DELETE', '/admin/api/catalog/models/dup-vendor-model')
    await admin('DELETE', '/admin/api/catalog/upstreams/' + dupUpstream.body.id)
    await admin('PATCH', '/admin/api/catalog/upstreams/' + added.id, { name: 'Vendor' })
    await admin('PUT', '/admin/api/profiles/' + profile.id, {
      spec: { models: { providers: { company: { api: 'openai-completions', baseURL: me.gatewayUrl, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'company-chat' }] } } } },
    })

    // Migration 17 backfills input_modalities and reasoning_efforts from legacy tags.
    const migDb = await openDb('sqlite:' + join(work, 'mig17.sqlite'))
    try {
      await migDb.run('CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at BIGINT NOT NULL)')
      await migDb.run('CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY)')
      await migDb.run('CREATE TABLE IF NOT EXISTS devices (tenant_id TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL, last_seen_at BIGINT NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, id))')
      await migDb.run('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at BIGINT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, prev_refresh_hash TEXT)')
      await migDb.run("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active')")
      await migDb.run('CREATE TABLE IF NOT EXISTS login_flows (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, expires_at BIGINT NOT NULL DEFAULT 0)')
      await migDb.run('CREATE TABLE IF NOT EXISTS auth_codes (code_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, expires_at BIGINT NOT NULL DEFAULT 0)')
      await migDb.run('CREATE TABLE IF NOT EXISTS access_tokens (token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL, expires_at BIGINT NOT NULL DEFAULT 0)')
      await migDb.run('CREATE TABLE IF NOT EXISTS external_identities (tenant_id TEXT NOT NULL, provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (tenant_id, provider, subject))')
      await migDb.run('CREATE TABLE IF NOT EXISTS profile_bindings (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, profile_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL)')
      await migDb.run('CREATE TABLE IF NOT EXISTS skill_subscriptions (tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, skill_id TEXT NOT NULL, PRIMARY KEY (tenant_id, user_id, skill_id))')
      await migDb.run('CREATE TABLE IF NOT EXISTS mcp_subscriptions (tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, mcp_id TEXT NOT NULL, PRIMARY KEY (tenant_id, user_id, mcp_id))')
      await migDb.run('CREATE TABLE IF NOT EXISTS market_skills (tenant_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (tenant_id, id))')
      await migDb.run('CREATE TABLE IF NOT EXISTS gateway_usage (tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (tenant_id, user_id, day))')
      await migDb.run('CREATE TABLE IF NOT EXISTS proxy_keys (key_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, device_id TEXT, created_at BIGINT NOT NULL DEFAULT 0)')
      await migDb.run('CREATE TABLE IF NOT EXISTS gateway_requests (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)')
      await migDb.run('CREATE TABLE IF NOT EXISTS mcp_requests (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)')
      await migDb.run('CREATE TABLE IF NOT EXISTS audit_events (seq BIGINT NOT NULL, tenant_id TEXT NOT NULL, at BIGINT NOT NULL, action TEXT NOT NULL, received_at BIGINT, PRIMARY KEY (tenant_id, seq))')
      await migDb.run(`CREATE TABLE IF NOT EXISTS catalog_models (
        tenant_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, upstream_id TEXT NOT NULL, upstream_model TEXT NOT NULL,
        input_price BIGINT, output_price BIGINT, cache_read_price BIGINT, context_window BIGINT, tags TEXT NOT NULL,
        recommended INTEGER NOT NULL, enabled INTEGER NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, id))`)
      for (let id = 1; id <= 16; id += 1) await migDb.run('INSERT INTO schema_migrations (id, applied_at) VALUES ($1, 0)', [id])
      await migDb.run(`INSERT INTO catalog_models VALUES ('acme', 'legacy-vl', 'Legacy VL', 'default', 'legacy-vl', NULL, NULL, NULL, 128000, '["vision","reasoning","code"]', 1, 1, 0, 0)`)
      await migrate(migDb)
      const migratedRow = await migDb.get('SELECT input_modalities, reasoning_efforts FROM catalog_models WHERE id = $1', ['legacy-vl'])
      assert.deepEqual(JSON.parse(migratedRow.input_modalities), ['text', 'image'])
      assert.deepEqual(JSON.parse(migratedRow.reasoning_efforts), { off: null, low: 'low', medium: 'medium', high: 'high' })
    } finally {
      await migDb.close()
    }
    console.log('✓ catalog model capabilities sync live to desired-state, gate by protocol, and backfill via migration 17')
  }

  // Each device has its own key: allow 2 concurrent devices first, then verify revoking one leaves the person's other working.
  await admin('PATCH', '/admin/api/organization', { maxDevicesPerUser: 2 })
  const laptop = new ServerSession({ enrollment, home: join(work, 'alice-laptop'), secrets: PLAIN_CODEC, openBrowser: browserFor('alice@acme.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
  await laptop.signIn()
  const laptopKey = (await laptop.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
  assert.notEqual(laptopKey, key, 'a second device gets its own key')
  await admin('POST', '/admin/api/devices/' + session.deviceId() + '/revoke')
  assert.equal((await llm(key, 'chat/completions', { model: 'deepseek-chat', messages: [] })).status, 401, 'a revoked device key stops working at once')
  assert.equal((await llm(laptopKey, 'chat/completions', { model: 'deepseek-chat', messages: [] })).status, 200, 'the other device of the person keeps working')
  console.log('✓ gateway keys belong to a device: revoking one ends only its key')

  const profileBeforeFallbackQuota = (await admin('GET', '/admin/api/profiles/' + profile.id)).body.current_version
  const fallbackQuota = (await admin('POST', '/admin/api/quotas', { scopeType: 'member_default', period: 'day', metric: 'requests', amount: 100, action: 'fallback', fallbackModel: 'cheap' })).body
  assert.equal((await admin('DELETE', '/admin/api/catalog/models/deepseek-chat')).status, 409, 'FIX-009: model referenced by a profile cannot be deleted')
  assert.equal((await admin('DELETE', '/admin/api/catalog/models/cheap')).status, 409, 'FIX-009: model referenced as a quota fallback cannot be deleted')
  await admin('DELETE', '/admin/api/quotas/' + fallbackQuota.id)

  await admin('PUT', '/admin/api/catalog/models/temp-uncatalogued-check', { name: 'Temp', upstreamId: 'default', upstreamModel: 'temp' })
  const revBeforeDelete = (await admin('GET', '/admin/api/me')).body.organization.revision
  assert.equal((await admin('DELETE', '/admin/api/catalog/models/temp-uncatalogued-check')).status, 200, 'unused catalog model can be deleted')
  assert.ok((await admin('GET', '/admin/api/me')).body.organization.revision > revBeforeDelete, 'deleting a catalog model bumps revision')

  // Uncatalogued model listed in profile must be refused cleanly rather than falling back unpriced.
  await admin('PUT', '/admin/api/profiles/' + profile.id, { spec: { models: { providers: { company: { api: 'openai-completions', baseURL: me.gatewayUrl, credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'company-chat' }, { id: 'ghost-model' }] } } } } })
  const listedIds = (await (await llm(laptopKey, 'models')).json()).data.map(m => m.id)
  assert.equal(listedIds.includes('ghost-model'), false, 'FIX-009: /llm/v1/models excludes models not in catalog')
  const ghostRes = await llm(laptopKey, 'chat/completions', { model: 'ghost-model', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(ghostRes.status, 400, 'FIX-009: model not in catalog is rejected instead of falling back unpriced')
  assert.equal((await ghostRes.json()).error.type, 'model_not_in_catalog')
  assert.equal((await admin('GET', '/admin/api/profiles/' + profile.id)).body.current_version > profileBeforeFallbackQuota, true)

  // Keyset pagination remains complete when several requests share the same millisecond.
  const cursorStart = Date.now()
  for (let index = 0; index < 3; index += 1) {
    await app.metering.record({
      userId: person.id, departmentId: null, startedAt: cursorStart, endpoint: 'chat/completions', model: 'cursor-model',
      stream: false, status: 'ok', httpStatus: 200, tokens: { input: 0, cacheRead: 0, output: 0, reasoning: 0 }, costMicros: 0, durationMs: 1,
    })
  }
  const firstPage = (await admin('GET', '/admin/api/usage/requests?limit=2&model=cursor-model')).body
  assert.equal(firstPage.length, 2)
  assert.ok(firstPage.every(row => row.started_at === cursorStart))
  const cursor = firstPage.at(-1).started_at + ':' + firstPage.at(-1).id
  const secondPage = (await admin('GET', '/admin/api/usage/requests?limit=2&model=cursor-model&cursor=' + encodeURIComponent(cursor))).body
  assert.equal(secondPage.length, 1)
  assert.equal(secondPage[0].started_at, cursorStart)
  assert.equal(new Set([...firstPage, ...secondPage].map(row => row.id)).size, 3, 'equal timestamps must not hide or repeat rows')
  console.log('✓ usage request keyset pagination covers equal timestamps')

  // M9-1 / M9-5 / M9-6: mixed-case SSE Content-Type, 302 redirect rejection, and pre-first-byte client abort metering.
  {
    const mixedSseRes = await llm(laptopKey, 'chat/completions', {
      model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'mixed-case-sse' }],
    })
    assert.equal(mixedSseRes.status, 200)
    await mixedSseRes.text()
    const mixedRow = (await admin('GET', '/admin/api/usage/requests?limit=1')).body[0]
    assert.deepEqual([mixedRow.status, mixedRow.input_tokens, mixedRow.output_tokens], ['ok', 11, 3], 'M9-1: Text/Event-Stream extracts SSE usage and completion')

    const redirectRes = await llm(laptopKey, 'chat/completions', {
      model: 'deepseek-chat', messages: [{ role: 'user', content: 'redirect-302' }],
    })
    assert.equal(redirectRes.status, 502, 'M9-5: upstream 302 redirect must be rejected with 502')
    assert.equal((await redirectRes.json()).error.type, 'upstream_redirect_rejected')
    assert.equal(redirectTrapHits.length, 0, 'M9-5: gateway must not follow upstream redirects or leak headers')
    const redirectRow = (await admin('GET', '/admin/api/usage/requests?limit=1')).body[0]
    assert.deepEqual([redirectRow.status, redirectRow.http_status, redirectRow.error], ['error', 502, 'upstream_redirect_rejected'])

    const beforeAbortIds = new Set((await admin('GET', '/admin/api/usage/requests?limit=20')).body.map(row => row.id))
    const acEarly = new AbortController()
    const earlyPromise = fetch(base + '/llm/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + laptopKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'abort-before-first-byte' }] }),
      signal: acEarly.signal,
    })
    setTimeout(() => acEarly.abort(), 60)
    await assert.rejects(earlyPromise)
    let abortedRow
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const rows = (await admin('GET', '/admin/api/usage/requests?limit=10')).body
      abortedRow = rows.find(row => !beforeAbortIds.has(row.id) && row.error === 'client_aborted')
      if (abortedRow !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(abortedRow !== undefined, 'M9-6: pre-first-byte client abort must be recorded in gateway_requests')
    assert.equal(abortedRow.status, 'error')
    assert.equal(abortedRow.http_status, 499)
    assert.ok(abortedRow.input_tokens > 0, 'M9-6: pre-first-byte client abort estimates input tokens')
    console.log('✓ gateway handles mixed-case SSE Content-Type, rejects 302 redirects, and meters pre-first-byte aborts (M9-1/M9-5/M9-6)')
  }

  const alice = (await admin('GET', '/admin/api/users')).body.find(user => user.email === 'alice@acme.example')
  await admin('PATCH', '/admin/api/users/' + alice.id, { status: 'disabled' })
  assert.equal((await llm(laptopKey, 'chat/completions', { model: 'deepseek-chat', messages: [] })).status, 401)
  assert.equal((await llm(key, 'chat/completions', { model: 'deepseek-chat', messages: [] })).status, 401, 'a disabled person\'s key stops working at once')
  assert.equal((await app.store.db.all('SELECT key_hash FROM proxy_keys')).length, 0, 'and is deleted')
  console.log('✓ disabling a person revokes their gateway key immediately')

  // Equal timestamps across many pages exercise the same query used by finance exports.
  await app.store.db.run(`WITH RECURSIVE report(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM report WHERE n < 100001
  ) INSERT INTO gateway_requests (id, tenant_id, user_id, started_at, day, endpoint, model, stream, status, http_status,
    input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, duration_ms)
  SELECT 'csv-fixture-' || n, $1, $2, $3, $4, 'chat/completions', 'csv-fixture', 0, 'ok', 200, 1, 0, 1, 0, 1 FROM report`,
  [app.store.tenantId, person.id, cursorStart, (await admin('GET', '/admin/api/me')).body.today])
  const fullExport = await fetch(base + '/admin/api/usage/export?model=csv-fixture', { headers: { cookie } })
  assert.equal(fullExport.status, 200)
  assert.equal((await fullExport.text()).trimEnd().split('\r\n').length - 1, 100001, 'every matching record is exported')
  console.log('✓ CSV export streams past 100,000 matching requests without truncation')

  // Gateway stream idle timeout and DB pool config validation.
  {
    assert.equal(config.dbPoolMax, 25, 'default DSMATRIX_DB_POOL_MAX is 25')
    assert.equal(loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'x'.repeat(40),
      DSMATRIX_DB_POOL_MAX: '40',
    }).dbPoolMax, 40)
    for (const invalidPool of ['0', '-1', '201', 'abc']) {
      assert.throws(() => loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'x'.repeat(40),
        DSMATRIX_DB_POOL_MAX: invalidPool,
      }), /DSMATRIX_DB_POOL_MAX/)
    }
    assert.equal(config.gateway.streamIdleTimeoutMs, 300_000, 'default DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS aligns with llm-pi-ai (300000ms)')
    for (const invalidTimeout of ['0', '-1', 'abc', '2147483648']) {
      assert.throws(() => loadConfig({
        DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'x'.repeat(40),
        DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS: invalidTimeout,
      }), /DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS/)
    }

    const idleUpstream = createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const json = JSON.parse(body || '{}')
        const mode = json.messages?.[0]?.content
        if (mode === 'hang-headers') {
          const timer = setTimeout(() => { if (!res.writableEnded) { res.writeHead(200); res.end('{}') } }, 5000)
          timer.unref()
          req.on('close', () => clearTimeout(timer))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (mode === 'hang-mid-stream') {
          res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' } }] }) + '\n\n')
          const timer = setTimeout(() => { if (!res.writableEnded) res.end() }, 5000)
          timer.unref()
          res.on('close', () => { clearTimeout(timer); if (!res.writableEnded) res.end() })
          return
        }
        if (mode === 'slow-trickle') {
          const chunks = ['a', 'b', 'c', 'd']
          let idx = 0
          const iv = setInterval(() => {
            if (res.writableEnded) { clearInterval(iv); return }
            if (idx < chunks.length) {
              res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: chunks[idx] } }] }) + '\n\n')
              idx += 1
              return
            }
            clearInterval(iv)
            res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
            res.end('data: [DONE]\n\n')
          }, 70)
          iv.unref()
          res.on('close', () => clearInterval(iv))
          return
        }
        res.end('data: [DONE]\n\n')
      })
    })
    await new Promise(resolve => idleUpstream.listen(0, '127.0.0.1', resolve))
    const idleConfig = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'y'.repeat(40), PORT: '0', HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: 'idle-acme', DSMATRIX_TENANT_NAME: 'Idle Acme', DSMATRIX_DEV_LOGIN: '1', DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1', DSMATRIX_BOOTSTRAP_TOKEN: 'idle-bootstrap',
      DSMATRIX_GATEWAY: 'direct', DSMATRIX_GATEWAY_MAX_CONCURRENT: '1', DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS: '180',
      DSMATRIX_UPSTREAM_URL: 'http://127.0.0.1:' + String(idleUpstream.address().port) + '/v1', DSMATRIX_UPSTREAM_KEY: 'sk-idle-upstream',
    })
    const idleApp = await createApp({ config: idleConfig, db: await openDb('sqlite:' + join(work, 'idle-server.sqlite')) })
    try {
      assert.equal(idleApp.server.requestTimeout, 1_800_000, 'HTTP server requestTimeout stays explicit and >= headersTimeout')
      const idleBase = await idleApp.listen()
      idleConfig.publicUrl = idleBase
      const idleLogin = await fetch(idleBase + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'idle-bootstrap' }) })
      const idleCookie = idleLogin.headers.get('set-cookie').split(';')[0]
      const idleAdmin = async (method, path, body) => {
        const res = await fetch(idleBase + path, { method, headers: { cookie: idleCookie, ...body !== undefined && { 'content-type': 'application/json' } }, ...body !== undefined && { body: JSON.stringify(body) } })
        return { status: res.status, body: await res.json() }
      }
      const bob = (await idleAdmin('POST', '/admin/api/users', { name: 'Bob', email: 'bob@acme.example' })).body
      await idleAdmin('PUT', '/admin/api/catalog/models/deepseek-chat', { name: 'DeepSeek Chat', upstreamId: 'default', upstreamModel: 'deepseek-chat', prices: { input: null, output: null } })
      const idleProfile = (await idleAdmin('POST', '/admin/api/profiles', { name: 'Idle Profile', spec: {
        models: { providers: { company: { api: 'openai-completions', baseURL: idleBase + '/llm/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'deepseek-chat' }] } } },
      } })).body
      await idleAdmin('POST', '/admin/api/bindings', { profileId: idleProfile.id, targetType: 'tenant' })
      const idleEnrollment = validateEnrollment((await idleAdmin('GET', '/admin/api/enrollment')).body).value
      const idleSession = new ServerSession({
        enrollment: idleEnrollment, home: join(work, 'bob'), secrets: PLAIN_CODEC, clientVersion: '1.0.0', signInTimeoutMs: 3000,
        openBrowser: async (url) => {
          const page = await fetch(url, { redirect: 'manual' })
          const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
          const submitted = await fetch(idleBase + '/v1/auth/dev', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ flow, email: 'bob@acme.example' }) })
          await fetch(submitted.headers.get('location'))
        },
      })
      await idleSession.signIn()
      const bobKey = (await idleSession.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
      const bobLlm = (content) => fetch(idleBase + '/llm/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + bobKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content }] }),
      })

      const headerTimedOut = await bobLlm('hang-headers')
      assert.equal(headerTimedOut.status, 504)
      assert.equal((await headerTimedOut.json()).error.type, 'upstream_timeout')
      const headerRow = (await idleAdmin('GET', '/admin/api/usage/requests?limit=1')).body[0]
      assert.deepEqual([headerRow.status, headerRow.http_status, headerRow.error], ['error', 504, 'upstream_timeout'])

      const midStreamRes = await bobLlm('hang-mid-stream')
      assert.equal(midStreamRes.status, 200)
      const partialText = await midStreamRes.text()
      assert.match(partialText, /"partial"/)
      const midStreamRow = (await idleAdmin('GET', '/admin/api/usage/requests?limit=1')).body[0]
      assert.deepEqual([midStreamRow.status, midStreamRow.error], ['error', 'upstream_timeout'])
      assert.equal(midStreamRow.output_tokens, 2, 'mid-stream timeout estimates output tokens from delta text ("partial")')
      const midTimeoutQuota = (await idleAdmin('POST', '/admin/api/quotas', {
        scopeType: 'user', scopeId: bob.id, period: 'day', metric: 'tokens',
        amount: Math.max(1, midStreamRow.input_tokens + midStreamRow.output_tokens), action: 'block',
      })).body
      const blockedAfterTimeout = await bobLlm('should-block-after-timeout')
      assert.equal(blockedAfterTimeout.status, 429, 'upstream_timeout tokens must count against token quota')
      await idleAdmin('DELETE', '/admin/api/quotas/' + midTimeoutQuota.id)

      // Concurrency slot (maxConcurrent=1) was released after timeouts; trickle stream total > idleTimeout succeeds because each chunk rearms the timer.
      const trickleRes = await bobLlm('slow-trickle')
      assert.equal(trickleRes.status, 200)
      const trickleText = await trickleRes.text()
      assert.match(trickleText, /"a"[\s\S]*"b"[\s\S]*"c"[\s\S]*"d"[\s\S]*\[DONE\]/)
      const trickleRow = (await idleAdmin('GET', '/admin/api/usage/requests?limit=1')).body[0]
      assert.deepEqual([trickleRow.status, trickleRow.error], ['ok', null])
      console.log('✓ gateway stream idle timeout enforces header and chunk stalls, releases concurrency slots, and resets on activity')

      // --- Review Issue 27: metering summary() SQL/JS token parity (no reasoning double-count) & deterministic tie-breaking ---
      {
        const tieDay = '2026-06-15'
        const tieAt = Date.parse('2026-06-15T12:00:00Z')
        // Model A: 0 cost, 500 billable tokens (input 200 + output 300), 0 reasoning
        // Model B: 0 cost, 400 billable tokens (input 100 + output 300), 2000 reasoning (must NOT beat Model A in topN=1)
        // Models C & D: exact tie on cost/tokens/requests -> lexicographical tie-break ('model-c' before 'model-d')
        await idleApp.metering.record({
          userId: bob.id, departmentId: null, startedAt: tieAt, endpoint: 'chat/completions', model: 'model-a',
          stream: false, status: 'ok', httpStatus: 200, tokens: { input: 200, cacheRead: 0, output: 300, reasoning: 0 }, costMicros: 0, durationMs: 10,
        })
        await idleApp.metering.record({
          userId: bob.id, departmentId: null, startedAt: tieAt + 1, endpoint: 'chat/completions', model: 'model-b',
          stream: false, status: 'ok', httpStatus: 200, tokens: { input: 100, cacheRead: 0, output: 300, reasoning: 2000 }, costMicros: 0, durationMs: 10,
        })
        await idleApp.metering.record({
          userId: bob.id, departmentId: null, startedAt: tieAt + 2, endpoint: 'chat/completions', model: 'model-d',
          stream: false, status: 'ok', httpStatus: 200, tokens: { input: 50, cacheRead: 0, output: 50, reasoning: 0 }, costMicros: 0, durationMs: 10,
        })
        await idleApp.metering.record({
          userId: bob.id, departmentId: null, startedAt: tieAt + 3, endpoint: 'chat/completions', model: 'model-c',
          stream: false, status: 'ok', httpStatus: 200, tokens: { input: 50, cacheRead: 0, output: 50, reasoning: 0 }, costMicros: 0, durationMs: 10,
        })
        await idleApp.metering.flush()
        const top1 = await idleApp.metering.summary({ from: tieDay, to: tieDay }, 1)
        assert.equal(top1.byModel.length, 1)
        assert.equal(top1.byModel[0]?.key, 'model-a', 'Issue 27: reasoning_tokens must not inflate SQL ORDER BY rank over higher billable tokens')
        const top4 = await idleApp.metering.summary({ from: tieDay, to: tieDay }, 4)
        assert.deepEqual(
          top4.byModel.map((m) => m.key),
          ['model-a', 'model-b', 'model-c', 'model-d'],
          'Issue 27: summary() byModel must break ties deterministically by key ASC',
        )

        // MCP summary deterministic tie-breaking on equal calls & ok counts
        await idleApp.metering.recordMcp({
          userId: bob.id, departmentId: null, startedAt: tieAt, mcpId: 'mcp-z', method: 'tools/call', toolName: 'tool-z',
          status: 'ok', httpStatus: 200, durationMs: 5,
        })
        await idleApp.metering.recordMcp({
          userId: bob.id, departmentId: null, startedAt: tieAt + 1, mcpId: 'mcp-a', method: 'tools/call', toolName: 'tool-a',
          status: 'ok', httpStatus: 200, durationMs: 5,
        })
        const mcpTop1 = await idleApp.metering.mcpSummary({ from: tieDay, to: tieDay }, 1)
        assert.equal(mcpTop1.byMcp[0]?.key, 'mcp-a', 'Issue 27: mcpSummary byMcp tie-breaks deterministically by key ASC')
        assert.equal(mcpTop1.byTool[0]?.key, 'mcp-a/tool-a', 'Issue 27: mcpSummary byTool tie-breaks deterministically by mcp_id, tool_name ASC')
        // Blind #17: code-point sort parity (uppercase vs lowercase & hyphenated mcp_id/tool_name)
        await idleApp.metering.recordMcp({
          userId: bob.id, departmentId: null, startedAt: tieAt + 2, mcpId: 'a-b', method: 'tools/call', toolName: 'z',
          status: 'ok', httpStatus: 200, durationMs: 5,
        })
        await idleApp.metering.recordMcp({
          userId: bob.id, departmentId: null, startedAt: tieAt + 3, mcpId: 'a', method: 'tools/call', toolName: 'b',
          status: 'ok', httpStatus: 200, durationMs: 5,
        })
        const mcpTopAll = await idleApp.metering.mcpSummary({ from: tieDay, to: tieDay }, 10)
        const aIdx = mcpTopAll.byTool.findIndex((t) => t.key === 'a/b')
        const abIdx = mcpTopAll.byTool.findIndex((t) => t.key === 'a-b/z')
        assert.ok(aIdx >= 0 && abIdx >= 0 && aIdx < abIdx, `Blind #17: byTool must sort by (mcpId, toolName) matching SQL, got a/b=${aIdx}, a-b/z=${abIdx}`)

        // Blind #18: upsertSessionCatalog rejects/clamps out-of-range timestamps without breaking listSessionCatalog
        const idleDevs = (await idleAdmin('GET', '/admin/api/devices')).body
        const devId18 = (Array.isArray(idleDevs) ? idleDevs[0]?.id : undefined) ?? 'dev_cat_18'
        await idleApp.webWorkspaceStore.upsertSessionCatalog(bob.id, devId18, [
          { dshSessionId: 'sess_huge_ts_18', title: 'Huge TS', turnCount: 1, updatedAt: 9e15, deletedAt: 9e15, revision: 1 },
        ])
        const listed18 = await idleApp.webWorkspaceStore.listSessionCatalog(bob.id, { includeDeleted: true })
        const hugeRow = listed18.find((r) => r.dshSessionId === 'sess_huge_ts_18')
        assert.ok(hugeRow !== undefined && !Number.isNaN(Date.parse(hugeRow.updatedAt)), 'Blind #18: listSessionCatalog must return valid ISO timestamp even for out-of-range input')

        console.log('✓ Review Issue 27 & blind-review regressions (#17, #18) verified')
      }

      // Review rc.14 Issue 07: SSE in-stream error and clean EOF without termination marker must be recorded as error,
      // while valid finish_reason + clean EOF records ok.
      let sseCase = 'err'
      const sseStub = createServer((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (sseCase === 'err') {
          res.end('data: {"error":{"code":"model_unavailable","message":"upstream overloaded"}}\n\ndata: [DONE]\n\n')
        } else if (sseCase === 'partial') {
          res.end('data: {"choices":[{"delta":{"content":"half text"}}]}\n\n')
        } else {
          res.end('data: {"choices":[{"delta":{"content":"done text"},"finish_reason":"stop"}]}\n\n')
        }
      })
      await new Promise((ok) => sseStub.listen(0, '127.0.0.1', ok))
      const sseStubUrl = `http://127.0.0.1:${String(sseStub.address().port)}/v1`
      try {
        const sseUpstream = (await idleAdmin('POST', '/admin/api/catalog/upstreams', {
          name: 'sse-rc14',
          baseUrl: sseStubUrl,
          apiKey: 'sk-sse-rc14',
        })).body
        await idleAdmin('PUT', '/admin/api/catalog/models/sse-rc14-model', {
          name: 'SSE RC14',
          upstreamId: sseUpstream.id,
          upstreamModel: 'sse-rc14-model',
          enabled: true,
        })
        const sseProfile = (await idleAdmin('POST', '/admin/api/profiles', {
          name: 'sse-rc14-prof',
          spec: {
            models: {
              providers: {
                gw: { api: 'openai-completions', baseURL: idleBase + '/llm/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'sse-rc14-model' }] },
              },
              default: { provider: 'gw', model: 'sse-rc14-model' },
            },
          },
        })).body
        await idleAdmin('POST', '/admin/api/bindings', { profileId: sseProfile.id, targetType: 'user', targetId: bob.id })
        const runSseCase = async (modeName) => {
          sseCase = modeName
          const resp = await fetch(idleBase + '/llm/v1/chat/completions', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + bobKey, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'sse-rc14-model', stream: true, messages: [{ role: 'user', content: modeName }] }),
          })
          assert.equal(resp.status, 200)
          await resp.text()
          return (await idleAdmin('GET', '/admin/api/usage/requests?limit=1')).body[0]
        }
        const errRow = await runSseCase('err')
        assert.equal(errRow?.status, 'error', 'Issue 07: SSE in-stream error must record status=error')
        assert.equal(errRow?.error, 'model_unavailable')
        const partialRow = await runSseCase('partial')
        assert.equal(partialRow?.status, 'error', 'Issue 07: truncated SSE without [DONE]/finish_reason must record status=error')
        assert.equal(partialRow?.error, 'stream_incomplete')
        const okFinishRow = await runSseCase('finish')
        assert.equal(okFinishRow?.status, 'ok', 'Issue 07: clean EOF with finish_reason must record status=ok')
        assert.equal(okFinishRow?.stop_reason, 'stop')
        console.log('✓ Review rc.14 gateway SSE regression (07) verified')
      } finally {
        sseStub.closeAllConnections()
        await new Promise((ok) => sseStub.close(ok))
      }
    } finally {
      await idleApp.close()
      idleUpstream.closeAllConnections()
      idleUpstream.close()
    }
  }

  // Verify disabled members who had requests in the last 30 days remain in totals.people
  // but are excluded from totals.activeMembers so the overview KPI numerator never exceeds active staff.
  {
    const bob = (await admin('POST', '/admin/api/users', { name: 'Bob-Active', email: 'bob-active@acme.example' })).body
    const carol = (await admin('POST', '/admin/api/users', { name: 'Carol-Disabled', email: 'carol-disabled@acme.example' })).body
    const bobSession = new ServerSession({ enrollment, home: join(work, 'bob-active'), secrets: PLAIN_CODEC, openBrowser: browserFor(bob.email), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
    const carolSession = new ServerSession({ enrollment, home: join(work, 'carol-disabled'), secrets: PLAIN_CODEC, openBrowser: browserFor(carol.email), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
    await bobSession.signIn()
    await carolSession.signIn()
    const bobKey = (await bobSession.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
    const carolKey = (await carolSession.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
    const beforePeople = (await admin('GET', '/admin/api/usage/summary')).body.totals.people
    const beforeActive = (await admin('GET', '/admin/api/usage/summary')).body.totals.activeMembers
    await (await llm(bobKey, 'chat/completions', { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] })).text()
    await (await llm(carolKey, 'chat/completions', { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] })).text()
    const disableCarol = await admin('PATCH', '/admin/api/users/' + carol.id, { status: 'disabled' })
    assert.equal(disableCarol.status, 200)
    const afterDisableSummary = (await admin('GET', '/admin/api/usage/summary')).body
    assert.equal(afterDisableSummary.totals.people, beforePeople + 2, 'totals.people retains historical count including disabled account')
    assert.equal(afterDisableSummary.totals.activeMembers, beforeActive + 1, 'totals.activeMembers must exclude disabled account')
    const activeHumans = (await admin('GET', '/admin/api/users')).body.filter(u => u.status === 'active').length
    assert.ok(afterDisableSummary.totals.activeMembers <= activeHumans, 'activeMembers must never exceed active human member count')
    console.log('✓ usage summary activeMembers excludes disabled accounts while retaining historical totals.people')
  }

  // Verify DSMATRIX_ALLOWED_PRIVATE_HOSTS, DSMATRIX_OUTBOUND_POLICY=intranet, IPv6 metadata guards, and .env upstream auto-allowlist.
  {
    assert.deepEqual(
      parseAllowedPrivateHosts('Host.Docker.Internal:3425, vllm.internal., [::1]:8000, host.docker.internal:3425, a.internal:80, b.internal:443'),
      ['host.docker.internal:3425', 'vllm.internal', '[::1]:8000', 'a.internal:80', 'b.internal:443'],
    )
    assert.equal(isHostInPrivateAllowlist(new URL('http://a.internal/v1'), ['a.internal:80']), true)
    assert.equal(isHostInPrivateAllowlist(new URL('http://a.internal:8080/v1'), ['a.internal:80']), false)
    assert.equal(isHostInPrivateAllowlist(new URL('https://b.internal/v1'), ['b.internal:443']), true)
    assert.equal(isHostInPrivateAllowlist(new URL('http://b.internal/v1'), ['b.internal:443']), false)
    for (const bad of [
      'http://foo:8080', 'foo/path', 'foo\\bar', 'foo:', '[::1]:', '*.internal', 'user@foo:8080', 'foo:99999',
      '169.254.169.254', '169.254.169.254:80', '[::ffff:169.254.169.254]', '[::ffff:a9fe:a9fe]',
      '[::169.254.169.254]', '[::ffff:0:169.254.169.254]', '[64:ff9b::169.254.169.254]', '[2002:a9fe:a9fe::]', '[fd00:0ec2::254]',
    ]) {
      assert.throws(() => parseAllowedPrivateHosts(bad), /DSMATRIX_ALLOWED_PRIVATE_HOSTS/, `must reject invalid entry ${bad}`)
    }
    for (const metaIp of [
      '169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:0ec2::254%eth0',
      '0:0:0:0:0:ffff:169.254.169.254', '::ffff:a9fe:a9fe', '64:ff9b::169.254.169.254',
      '64:ff9b:1::169.254.169.254', '2002:a9fe:a9fe::1', '2001:0:4136:e378:8000:63bf:5601:5601',
    ]) {
      assert.equal(isCloudMetadataIp(metaIp), true, `must detect metadata IP ${metaIp}`)
    }
    // intranet mode allows RFC1918 while strictly blocking loopback, cloud metadata, IPv6 transition/deprecated ranges, and control-plane sidecars (including K8s FQDN, Compose net, dynamic config).
    await assert.doesNotReject(() => assertSafeOutboundUrl('http://10.1.2.3:8000/v1', { outboundPolicy: 'intranet' }))
    await assert.rejects(() => assertSafeOutboundUrl('http://127.0.0.1:8080/v1', { outboundPolicy: 'intranet' }), /blocked_outbound_host|blocked address/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://169.254.169.254/latest', { outboundPolicy: 'intranet' }), /blocked_outbound_host|blocked address/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://[64:ff9b:1::127.0.0.1]:8080/v1', { outboundPolicy: 'intranet' }), /blocked_outbound_host|blocked address/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://[2001:0:4136:e378:8000:63bf:5601:5601]/latest', { outboundPolicy: 'intranet' }), /blocked_outbound_host|blocked address/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://[fec0::1]:8080/v1', { outboundPolicy: 'intranet' }), /blocked_outbound_host|blocked address/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://[100::1]:8080/v1', { outboundPolicy: 'intranet' }), /blocked_outbound_host|blocked address/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://orchestrator:8091/v1', { outboundPolicy: 'intranet' }), /control-plane/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://dsmatrix-orchestrator.dsmatrix.svc.cluster.local:8091/v1', { outboundPolicy: 'intranet' }), /control-plane/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://orchestrator.dsmatrix_dsmatrix-app-net:8091/v1', { outboundPolicy: 'intranet' }), /control-plane/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://acme-pg:5432/', { outboundPolicy: 'intranet', databaseUrl: 'postgres://u:p@acme-pg:5432/db' }), /control-plane/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://acme-orch.dsmatrix_dsmatrix-app-net:8091/v1', { outboundPolicy: 'intranet', orchestrator: { url: 'http://acme-orch:8091' } }), /control-plane/u)
    await assert.rejects(() => assertSafeOutboundUrl('http://acme-orch:8091/v1', { outboundPolicy: 'intranet', orchestrator: { url: 'http://acme-orch.dsmatrix.svc.cluster.local:8091' } }), /control-plane/u)

    // Public DSMATRIX_UPSTREAM_URL must NOT pollute allowedPrivateHosts.
    const pubUpstreamCfg = loadConfig({
      DSMATRIX_PUBLIC_URL: 'https://dsmatrix.example.com', DSMATRIX_SERVER_SECRET: 'p'.repeat(40),
      DSMATRIX_GATEWAY: 'direct', DSMATRIX_UPSTREAM_URL: 'https://api.deepseek.com/v1', DSMATRIX_UPSTREAM_KEY: 'sk-pub-test',
    })
    assert.equal(pubUpstreamCfg.allowedPrivateHosts, undefined, 'public DSMATRIX_UPSTREAM_URL must not enter allowedPrivateHosts')

    const allowedPort = upstream.address().port
    const blockedPort = vendor.address().port
    // .env DSMATRIX_UPSTREAM_URL automatically allowlists its own host:port even without DSMATRIX_ALLOWED_PRIVATE_HOSTS.
    const scopedCfg = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'z'.repeat(40), PORT: '0', HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: 'scoped-acme', DSMATRIX_TENANT_NAME: 'Scoped Acme', DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_BOOTSTRAP_TOKEN: 'scoped-bootstrap', DSMATRIX_GATEWAY: 'direct',
      DSMATRIX_UPSTREAM_URL: `http://127.0.0.1:${String(allowedPort)}/v1`, DSMATRIX_UPSTREAM_KEY: 'sk-upstream-real',
    })
    const scopedApp = await createApp({ config: scopedCfg, db: await openDb('sqlite:' + join(work, 'scoped-server.sqlite')) })
    try {
      const scopedBase = await scopedApp.listen()
      scopedCfg.publicUrl = scopedBase
      const scopedLogin = await fetch(scopedBase + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'scoped-bootstrap' }) })
      const scopedCookie = scopedLogin.headers.get('set-cookie').split(';')[0]
      const scopedAdmin = async (method, path, body) => {
        const res = await fetch(scopedBase + path, {
          method,
          headers: { cookie: scopedCookie, ...body !== undefined && { 'content-type': 'application/json' } },
          ...body !== undefined && { body: JSON.stringify(body) },
        })
        return { status: res.status, body: await res.json() }
      }
      const cat = (await scopedAdmin('GET', '/admin/api/catalog')).body
      assert.deepEqual(cat.outboundPolicy, { mode: 'public', allowPrivateEndpoints: false, allowedPrivateHosts: [`127.0.0.1:${String(allowedPort)}`] })

      // Verify GET /admin/api/runtime-config returns redacted snapshot with zero secret plaintext.
      const rtRes = await scopedAdmin('GET', '/admin/api/runtime-config')
      assert.equal(rtRes.status, 200)
      assert.equal(rtRes.body.schemaVersion, 1)
      assert.equal(rtRes.body.summary.outboundPolicy, 'public')
      assert.equal(rtRes.body.summary.gatewayKind, 'direct')
      const rtJson = JSON.stringify(rtRes.body)
      assert.equal(rtJson.includes('z'.repeat(40)), false, 'runtime-config must never leak DSMATRIX_SERVER_SECRET')
      assert.equal(rtJson.includes('sk-upstream-real'), false, 'runtime-config must never leak DSMATRIX_UPSTREAM_KEY')
      assert.equal(rtJson.includes('scoped-bootstrap'), false, 'runtime-config must never leak DSMATRIX_BOOTSTRAP_TOKEN')
      assert.equal(rtRes.body.items.find(i => i.key === 'DSMATRIX_UPSTREAM_KEY')?.effectiveValue, 'configured')
      assert.equal(rtRes.body.items.find(i => i.key === 'DSMATRIX_ALLOWED_PRIVATE_HOSTS')?.source, 'derived')

      const okProbe = (await scopedAdmin('POST', '/admin/api/catalog/upstreams/test', { baseUrl: `http://127.0.0.1:${String(allowedPort)}/v1`, apiKey: 'sk-upstream-real' })).body
      assert.equal(okProbe.ok, true, 'allowlisted host:port probe must succeed')

      const blockedProbe = (await scopedAdmin('POST', '/admin/api/catalog/upstreams/test', { baseUrl: `http://127.0.0.1:${String(blockedPort)}/v1`, apiKey: 'sk-vendor-real' })).body
      assert.equal(blockedProbe.ok, false)
      assert.equal(blockedProbe.errorCode, 'upstream_blocked')
      assert.equal(blockedProbe.blockedHost, `127.0.0.1:${String(blockedPort)}`)

      const blockedUp = (await scopedAdmin('POST', '/admin/api/catalog/upstreams', { name: 'Blocked', baseUrl: `http://127.0.0.1:${String(blockedPort)}/v1`, apiKey: 'sk-vendor-real' })).body
      await scopedAdmin('PUT', '/admin/api/catalog/models/allowed-m', { name: 'Allowed', upstreamId: 'default', upstreamModel: 'deepseek-chat', enabled: true })
      await scopedAdmin('PUT', '/admin/api/catalog/models/blocked-m', { name: 'Blocked', upstreamId: blockedUp.id, upstreamModel: 'vendor-chat', enabled: true })
      const user = (await scopedAdmin('POST', '/admin/api/users', { name: 'Dana', email: 'dana@acme.example' })).body
      const prof = (await scopedAdmin('POST', '/admin/api/profiles', {
        name: 'Scoped',
        spec: { models: { providers: { company: { api: 'openai-completions', baseURL: scopedBase + '/llm/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'allowed-m' }, { id: 'blocked-m' }] } } } },
      })).body
      await scopedAdmin('POST', '/admin/api/bindings', { profileId: prof.id, targetType: 'user', targetId: user.id })
      const scopedEnroll = validateEnrollment((await scopedAdmin('GET', '/admin/api/enrollment')).body).value
      const danaSess = new ServerSession({
        enrollment: scopedEnroll, home: join(work, 'dana'), secrets: PLAIN_CODEC, clientVersion: '1.0.0', signInTimeoutMs: 3000,
        openBrowser: async (url) => {
          const page = await fetch(url, { redirect: 'manual' })
          const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
          const submitted = await fetch(scopedBase + '/v1/auth/dev', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ flow, email: 'dana@acme.example' }) })
          await fetch(submitted.headers.get('location'))
        },
      })
      await danaSess.signIn()
      const danaKey = (await danaSess.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
      const okCall = await fetch(scopedBase + '/llm/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + danaKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'allowed-m', messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(okCall.status, 200, 'LLM proxy must allow host:port listed in DSMATRIX_ALLOWED_PRIVATE_HOSTS')
      const blockedCall = await fetch(scopedBase + '/llm/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + danaKey, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'blocked-m', messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(blockedCall.status, 502)
      assert.equal((await blockedCall.json()).error.code, 'upstream_blocked')
      console.log('✓ DSMATRIX_ALLOWED_PRIVATE_HOSTS fine-grained allowlist, catalog outboundPolicy, and probe diagnostics verified')
    } finally {
      await scopedApp.close()
    }
  }
} finally {
  await app.close()
  upstream.close()
  vendor.close()
  redirectTrap.close()
  rmSync(work, { recursive: true, force: true })
}
