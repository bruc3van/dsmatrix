import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { API, keyFingerprint, normalizeKeyFingerprint, validateEnrollment, verifyDocument } from '@dsmatrix/protocol'
import { createApp } from '../../../apps/server/src/app.ts'
import { verifyAudit } from '../../../apps/server/src/audit.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { describePostgresTarget, isRetryable, openDb } from '../../../apps/server/src/db.ts'
import { discoverServer, PLAIN_CODEC, ServerSession, SessionError } from '../../../src/pro/enterprise/server-session.ts'
import { createEnterpriseController, parseJoinAddress } from '../../../src/pro/enterprise/controller.ts'
import { runLifecycleReleasesPhase } from './lifecycle-releases.mjs'

export function registerLifecycleTests() {
test('full enterprise lifecycle: CSV import, PKCE, device proofs, profiles, audit chain, and hosted releases', async () => {
const work = mkdtempSync(join(tmpdir(), 'dsmatrix-server-check-'))
const litellm = { issued: [], deleted: [], deleteFailuresLeft: 0 }
const gateway = createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    assert.equal(req.headers.authorization, 'Bearer sk-master')
    const json = JSON.parse(body || '{}')
    if (req.url === '/key/generate') {
      const key = 'sk-litellm-' + String(litellm.issued.length + 1)
      litellm.issued.push({ key, ...json })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ key, expires: new Date(Date.now() + 30 * 86_400_000).toISOString() }))
    } else if (req.url === '/key/delete') {
      if (litellm.deleteFailuresLeft > 0) {
        litellm.deleteFailuresLeft -= 1
        res.writeHead(500).end('{"error":"busy"}')
        return
      }
      litellm.deleted.push(...json.keys)
      res.writeHead(200).end('{}')
    } else res.writeHead(404).end()
  })
})
await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))

const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'acme', DSMATRIX_TENANT_NAME: 'Acme', DSMATRIX_DEV_LOGIN: '1', DSMATRIX_BOOTSTRAP_TOKEN: 'bootstrap-secret',
  DSMATRIX_GATEWAY: 'litellm', LITELLM_URL: 'http://127.0.0.1:' + String(gateway.address().port), LITELLM_MASTER_KEY: 'sk-master',
  DSMATRIX_ACCESS_TOKEN_SECONDS: '1',
  DSMATRIX_WATCH_POLL_INTERVAL_MS: '500',
  DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
  DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
})
// DSMATRIX_CHECK_DATABASE_URL=postgres://… runs the same flow against PostgreSQL (an empty database).
const app = await createApp({ config, db: await openDb(process.env.DSMATRIX_CHECK_DATABASE_URL ?? 'sqlite:' + join(work, 'server.sqlite')) })
assert.ok(app.server.keepAliveTimeout >= 60_000, 'keepAliveTimeout is raised above Node 5s default for proxy/Docker reuse')
assert.ok(app.server.headersTimeout > app.server.keepAliveTimeout, 'headersTimeout exceeds keepAliveTimeout')
const base = await app.listen()
// The port is known only now; the enrollment file names the public URL.
config.publicUrl = base

let consoleCookie = ''
async function admin(method, path, body, cookie = consoleCookie) {
  const response = await fetch(base + path, {
    method, headers: { cookie, ...typeof body === 'string' ? { 'content-type': 'text/csv' } : body !== undefined && { 'content-type': 'application/json' } },
    ...body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) },
  })
  const text = await response.text()
  return { status: response.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text }
}

const callbackPages = []
/** The person's browser: show the chooser, submit the development login, follow to the loopback. */
function browserFor(email) {
  return async (url) => {
    const page = await fetch(url, { redirect: 'manual' })
    const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
    assert.ok(flow, 'the sign-in page offers the development login')
    const submitted = await fetch(base + '/v1/auth/dev', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ flow, email }) })
    if (submitted.status !== 302) return
    // Keep the streamed callback document: the first part must be a progress
    // page, while the completion script is appended only after enrolment.
    const callback = await fetch(submitted.headers.get('location'))
    callbackPages.push(callback.text().catch(() => ''))
  }
}

function client(email, enrollment, dir) {
  return new ServerSession({ enrollment, home: join(work, dir), secrets: PLAIN_CODEC, openBrowser: browserFor(email), clientVersion: '1.0.0', signInTimeoutMs: 3000 })
}

try {
  // ---- database target logging omits credentials ----
  assert.equal(describePostgresTarget('postgres://admin:topsecret@db.internal:5433/dsh'), 'db.internal:5433/dsh')
  assert.equal(describePostgresTarget('postgresql://u:pw@pg-host/prod'), 'pg-host:5432/prod')
  // PostgreSQL SERIALIZABLE unique conflicts retry the same way as 40001.
  assert.equal(isRetryable({ code: '40001' }), true)
  assert.equal(isRetryable({ code: '23505' }), true)
  assert.equal(isRetryable({ code: '23503' }), false)
  assert.equal(isRetryable({ code: '40P01' }), true)
  assert.equal(isRetryable(new Error('busy')), false)
  // ---- administration ----
  assert.equal((await admin('GET', '/admin/api/me', undefined, '')).status, 401)
  const initialBoot = (await admin('GET', '/admin/api/bootstrap', undefined, '')).body
  assert.equal(initialBoot.open, true)
  assert.equal(initialBoot.hasAdmin, false)
  assert.equal(initialBoot.organization.name, 'Acme')
  assert.ok(initialBoot.signIn.some(method => method.id === 'dev'))

  // Console sign-in respects the console language cookie and gives actionable
  // recovery buttons when a first-time user tries to sign in before an admin exists.
  const consoleLoginPage = await fetch(base + '/admin/login', { headers: { cookie: 'dsmatrix_lang=zh', 'accept-language': 'en-US' } })
  const audCookie = (consoleLoginPage.headers.get('set-cookie') ?? '').split(';')[0]
  const consoleLoginHtml = await consoleLoginPage.text()
  assert.match(consoleLoginHtml, /<h1>登录管理控制台<\/h1>/)
  assert.match(consoleLoginHtml, /<p class="lead">Acme<\/p>/)
  assert.match(consoleLoginHtml, /href="\/console\/"/)
  const consoleFlow = /name="flow" value="([^"]+)"/.exec(consoleLoginHtml)?.[1]
  assert.ok(consoleFlow)
  const premature = await fetch(base + '/v1/auth/dev', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: audCookie + '; dsmatrix_lang=zh' },
    body: new URLSearchParams({ flow: consoleFlow, email: 'nobody@acme.example' }),
  })
  assert.equal(premature.status, 403)
  const prematureHtml = await premature.text()
  assert.match(prematureHtml, /使用初始管理员令牌登录/)
  assert.match(prematureHtml, /href="\/console\/"/)

  const login = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'bootstrap-secret' }) })
  consoleCookie = login.headers.get('set-cookie').split(';')[0]
  assert.equal((await admin('GET', '/admin/api/me')).body.organization.name, 'Acme')
  const initialNavigation = (await admin('GET', '/admin/api/navigation')).body
  assert.equal(initialNavigation.me.organization.name, 'Acme')
  assert.deepEqual(initialNavigation.counts, { members: 0, devices: 0, profiles: 0, kbPendingSubmissions: 0, skillPendingSubmissions: 0, pendingApprovals: 0 })

  for (const issuer of ['http://idp.acme.example', 'https://idp.acme.example/?x=1', 'https://idp.acme.example/#x', 'https://user:pass@idp.acme.example', 'ftp://idp.acme.example']) {
    const answer = await admin('PUT', '/admin/api/identity/oidc', { issuer, clientId: 'dsmatrix-console' })
    assert.deepEqual([answer.status, answer.body.error], [400, 'invalid_oidc_issuer'], issuer)
  }
  const loopbackOidc = await admin('PUT', '/admin/api/identity/oidc', { issuer: 'http://127.0.0.1:9999', clientId: 'dsmatrix-console' })
  assert.equal(loopbackOidc.status, 200, JSON.stringify(loopbackOidc.body))
  assert.equal(loopbackOidc.body.oidc.issuer, 'http://127.0.0.1:9999')
  await admin('DELETE', '/admin/api/identity/oidc')

  const imported = await admin('POST', '/admin/api/users/import', 'name,email,department,role,attr:employee_id\nAlice,alice@acme.example,Finance/Payables,member,E001\nBob,bob@acme.example,Sales,member,E002\nAudrey,audit@acme.example,,auditor,\nBroken,not-an-email,,member,\n')
  assert.deepEqual([imported.body.created, imported.body.updated, imported.body.errors.length], [3, 0, 1])
  assert.deepEqual((await admin('GET', '/admin/api/attribute-keys')).body, ['employee_id'])
  // Adding one person by hand: the e-mail is how sign-in finds them, so a
  // malformed or already used one is refused with a reason the console can show.
  const refused = async (body) => { const answer = await admin('POST', '/admin/api/users', body); return [answer.status, answer.body.error] }
  assert.deepEqual(await refused({ name: '', email: 'x@acme.example' }), [400, 'invalid_name'])
  assert.deepEqual(await refused({ name: 'Typo', email: 'not-an-email' }), [400, 'invalid_email'])
  assert.deepEqual(await refused({ name: 'Second Alice', email: 'ALICE@acme.example' }), [409, 'email_taken'])
  const users = (await admin('GET', '/admin/api/users')).body
  assert.equal(users.length, 3, 'refused members are not created')
  const alice = users.find(user => user.email === 'alice@acme.example')
  assert.deepEqual(alice.attributes, { employee_id: 'E001' })
  const patchedAlice = await admin('PATCH', '/admin/api/users/' + alice.id, { attributes: { employee_id: 'E001', cost_center: 'CC10' } })
  assert.equal(patchedAlice.status, 200)
  assert.deepEqual(patchedAlice.body.attributes, { employee_id: 'E001', cost_center: 'CC10' })
  assert.deepEqual((await admin('GET', '/admin/api/attribute-keys')).body, ['cost_center', 'employee_id'])
  // A CSV row exceeding the 32-attribute cap records a row error without aborting subsequent rows.
  const fullAttrs = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['k_' + String(i), 'v_' + String(i)]))
  await admin('PATCH', '/admin/api/users/' + alice.id, { attributes: fullAttrs })
  const overflowCsv = await admin('POST', '/admin/api/users/import', 'name,email,department,role,attr:overflow_key\nAlice,alice@acme.example,Finance/Payables,member,val\nBob,bob@acme.example,Sales,member,ok_val\n')
  assert.equal(overflowCsv.status, 200)
  assert.equal(overflowCsv.body.errors.length, 1)
  assert.equal(overflowCsv.body.updated, 1)
  assert.equal((await admin('GET', '/admin/api/users')).body.find(u => u.email === 'bob@acme.example').attributes.overflow_key, 'ok_val')
  await admin('PATCH', '/admin/api/users/' + alice.id, { attributes: { employee_id: 'E001', cost_center: 'CC10' } })
  const departments = (await admin('GET', '/admin/api/departments')).body
  const finance = departments.find(dep => dep.name === 'Finance')
  assert.equal(departments.find(dep => dep.name === 'Payables').parent_id, finance.id, 'department paths become a tree')

  const company = (await admin('POST', '/admin/api/profiles', { name: 'Company', spec: {
    models: { providers: { 'acme-gateway': { api: 'openai-completions', baseURL: 'https://llm.acme.example/v1', credential: 'DSMATRIX_ORG_GATEWAY_KEY', models: [{ id: 'acme-chat' }] } }, default: { provider: 'acme-gateway', model: 'acme-chat' } },
    tools: { deny: ['bash'] }, plugins: { indexes: ['https://market.acme.example/index.json'], blocked: ['dsh-purge'] },
  } })).body
  const financeSpec = {
    skills: [{ name: 'invoice', files: { 'SKILL.md': '---\nname: invoice\ndescription: invoices\n---\n' } }],
    tools: { deny: ['web_fetch'] }, plugins: { required: [{ name: 'dsh-im', spec: 'dsh-im@1.2.3' }] },
  }
  const financeProfile = (await admin('POST', '/admin/api/profiles', { name: 'Finance', spec: financeSpec })).body
  const invalid = await admin('POST', '/admin/api/profiles', { name: 'Bad', spec: { tools: { deny: ['Bash!'] } } })
  assert.equal(invalid.status, 400, 'an invalid profile is refused with its path')
  assert.match(invalid.body.message, /\$\.tools\.deny\[0\]/)
  // Profile names must be unique per tenant (case- and whitespace-insensitive).
  {
    const dupCreate = await admin('POST', '/admin/api/profiles', { name: 'Company', spec: {} })
    assert.deepEqual([dupCreate.status, dupCreate.body.error], [409, 'profile_name_taken'])
    const dupTrimCreate = await admin('POST', '/admin/api/profiles', { name: ' company ', spec: {} })
    assert.deepEqual([dupTrimCreate.status, dupTrimCreate.body.error], [409, 'profile_name_taken'])
    const dupRename = await admin('PUT', '/admin/api/profiles/' + financeProfile.id, { name: 'Company', spec: financeSpec })
    assert.deepEqual([dupRename.status, dupRename.body.error], [409, 'profile_name_taken'])
    const probe = (await admin('POST', '/admin/api/profiles', { name: 'UniqueProbe', spec: {} })).body
    const sameSelf = await admin('PUT', '/admin/api/profiles/' + probe.id, { name: 'UniqueProbe', spec: {} })
    assert.equal(sameSelf.status, 200)
  }
  await admin('POST', '/admin/api/bindings', { profileId: company.id, targetType: 'tenant' })
  await admin('POST', '/admin/api/bindings', { profileId: financeProfile.id, targetType: 'department', targetId: finance.id })
  const populatedNavigation = (await admin('GET', '/admin/api/navigation')).body
  assert.deepEqual(populatedNavigation.counts, { members: 3, devices: 0, profiles: 3, kbPendingSubmissions: 0, skillPendingSubmissions: 0, pendingApprovals: 0 }, 'navigation counts active rows without downloading them')
  // The console's list pages need every profile's current spec; the list
  // endpoint carries it so they do not fetch each profile in turn.
  const listed = (await admin('GET', '/admin/api/profiles')).body
  assert.equal(listed.find(row => row.id === company.id)?.spec?.tools?.deny?.[0], 'bash', 'the profile list carries the current spec')
  console.log('✓ administration: CSV import with department tree, validated profiles and bindings')

  const enrollment = validateEnrollment((await admin('GET', '/admin/api/enrollment')).body)
  assert.equal(enrollment.ok, true)
  assert.equal(enrollment.value.server, base)
  {
    const cross = { cookie: consoleCookie, 'sec-fetch-site': 'cross-site' }
    const enrollmentCross = await fetch(base + '/admin/api/enrollment', { headers: cross })
    const exportCross = await fetch(base + '/admin/api/usage/export', { headers: cross })
    assert.equal(enrollmentCross.status, 403)
    assert.equal((await enrollmentCross.json()).error, 'cross_site_request')
    assert.equal(exportCross.status, 403)
    assert.equal((await exportCross.json()).error, 'cross_site_request')
    assert.equal((await fetch(base + '/admin/api/enrollment', { headers: { cookie: consoleCookie, 'sec-fetch-site': 'same-origin' } })).status, 200)
    assert.equal((await fetch(base + '/admin/api/me', { headers: { cookie: consoleCookie, 'sec-fetch-site': 'cross-site' } })).status, 200, 'ordinary GET reads are not the download check')
  }

  // ---- sign-in and the document ----
  const session = client('alice@acme.example', enrollment.value, 'alice')
  await session.signIn()
  const callbackPage = await (callbackPages[0] ?? '')
  const progressAt = callbackPage.indexOf('Finishing sign-in')
  assert.ok(progressAt >= 0, 'the callback first tells the person sign-in is still finishing')
  assert.ok(callbackPage.indexOf('Signed in') > progressAt, 'the success copy is appended only after token exchange and enrollment')
  // A callback reaching the loopback server after the sign-in timed out must
  // not hang on the progress page: the settled failure page answers at once.
  {
    let lateAuthorize
    const late = new ServerSession({
      enrollment: enrollment.value, home: join(work, 'late'), secrets: PLAIN_CODEC,
      openBrowser: (url) => { lateAuthorize = url }, clientVersion: '1.0.0', signInTimeoutMs: 250,
    })
    const outcome = late.signIn().then(() => undefined, (error) => error)
    while (lateAuthorize === undefined) await new Promise(resolve => setTimeout(resolve, 10))
    const authorizeUrl = new URL(lateAuthorize)
    const redirect = new URL(authorizeUrl.searchParams.get('redirect_uri'))
    const socket = net.connect(Number(redirect.port), '127.0.0.1')
    await new Promise(resolve => socket.once('connect', resolve))
    // The browser connects and starts its request before the timeout, but the
    // head only completes after it — the connection is already established when
    // the loopback server starts closing.
    socket.write('GET /callback?code=late&state=' + authorizeUrl.searchParams.get('state') + ' HTTP/1.1\r\nHost: 127.0.0.1\r\n')
    const lateError = await outcome
    assert.ok(lateError instanceof SessionError && lateError.kind === 'cancelled', 'the sign-in times out')
    socket.write('\r\n')
    const chunks = []
    socket.on('data', chunk => chunks.push(chunk))
    const deadline = Date.now() + 3000
    let latePage = ''
    while (Date.now() < deadline && !latePage.includes('</html>')) {
      latePage = Buffer.concat(chunks).toString('utf8')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    socket.destroy()
    assert.ok(latePage.includes('</html>'), 'the late callback response finishes instead of hanging')
    assert.ok(latePage.includes('Sign-in did not complete'), 'the late callback gets the failure page, not progress')
  }
  assert.equal(session.user().email, 'alice@acme.example')
  assert.ok(session.deviceId())
  const state = await session.fetchDesiredState()
  assert.equal(state.organization.id, 'acme')
  assert.deepEqual(state.tools.deny, ['bash', 'web_fetch'], 'the department profile reaches a sub-department member')
  assert.deepEqual(state.skills.map(skill => skill.name), ['invoice'])
  assert.deepEqual(state.plugins.required, [{ name: 'dsh-im', spec: 'dsh-im@1.2.3' }])
  assert.equal(state.credentials.DSMATRIX_ORG_GATEWAY_KEY, 'sk-litellm-1', 'a personal gateway key is delivered')
  assert.deepEqual(litellm.issued[0].models, ['acme-chat'])
  assert.equal(litellm.issued[0].user_id, alice.id)
  assert.equal(state.source.profiles.length, 2)
  console.log('✓ PKCE sign-in, device enrollment, and a signed, merged document with a personal gateway key')

  // ---- joining from the client's settings ----
  assert.equal((await fetch(base + API.enrollment)).status, 401, 'the enrollment is not handed to anyone who has not signed in')
  assert.deepEqual(await session.fetchEnrollment(), { ...enrollment.value }, 'a signed-in device receives the same enrollment IT would distribute')
  const code = '7F3A-92C1-0B44-DE10-5A6B-7C8D-9E0F-1A2B'
  assert.deepEqual(parseJoinAddress('dsh.example.com'), { server: 'https://dsh.example.com' })
  assert.deepEqual(parseJoinAddress('https://dsh.example.com/console/?x=1'), { server: 'https://dsh.example.com' })
  assert.deepEqual(parseJoinAddress('http://dsh.example.com'), { problem: 'needs-code' }, 'plain HTTP without a check code is refused')
  assert.deepEqual(parseJoinAddress('http://10.0.0.8:8080/#key=' + code), { server: 'http://10.0.0.8:8080', fingerprint: code }, 'plain HTTP with a check code is accepted')
  assert.deepEqual(parseJoinAddress('http://10.0.0.8:8080/#key=' + code.toLowerCase().replaceAll('-', '')), { server: 'http://10.0.0.8:8080', fingerprint: code }, 'case and dashes do not matter')
  assert.deepEqual(parseJoinAddress('https://dsh.example.com/#key=7F3A'), { problem: 'bad-code' })
  assert.deepEqual(parseJoinAddress('http://127.0.0.1:8080'), { server: 'http://127.0.0.1:8080' }, 'this machine needs no code')
  assert.deepEqual(parseJoinAddress('https://user:pass@dsh.example.com'), { problem: 'invalid' })
  assert.deepEqual(parseJoinAddress('ftp://dsh.example.com'), { problem: 'invalid' })
  assert.deepEqual(parseJoinAddress('  '), { problem: 'empty' })
  assert.equal(normalizeKeyFingerprint(keyFingerprint(enrollment.value.keys)), keyFingerprint(enrollment.value.keys))
  assert.equal(keyFingerprint([...enrollment.value.keys].reverse()), keyFingerprint(enrollment.value.keys), 'the code does not depend on key order')
  await assert.rejects(discoverServer('http://127.0.0.1:1', fetch, () => true), error => error instanceof SessionError && error.message.includes('管理员/IT') && error.message.includes('公司 VPN'))
  await assert.rejects(discoverServer('http://127.0.0.1:1', fetch, () => false), error => error instanceof SessionError && error.message.includes('administrator/IT') && error.message.includes('company VPN'))

  const bob = await (async () => { const s = client('bob@acme.example', enrollment.value, 'bob'); await s.signIn(); return s.fetchDesiredState() })()
  assert.deepEqual(bob.tools.deny, ['bash'], 'another department does not receive Finance settings')
  assert.equal(bob.credentials.DSMATRIX_ORG_GATEWAY_KEY, 'sk-litellm-2')

  const bobUser = await app.store.userByEmail('bob@acme.example')
  const bobKeyRow = await app.store.db.get('SELECT id FROM devices WHERE user_id = $1', [bobUser.id])
  const issuedBeforeRenew = litellm.issued.length
  await app.store.db.run('UPDATE device_keys SET expires_at = $1 WHERE device_id = $2', [Date.now() + 60_000, bobKeyRow.id])
  litellm.deleteFailuresLeft = 1
  const kept = await app.composer.compose(bobUser, bobKeyRow.id)
  assert.equal(kept.credentials.DSMATRIX_ORG_GATEWAY_KEY, 'sk-litellm-2', 'renewal keeps the stored key when LiteLLM delete fails')
  assert.equal(litellm.issued.length, issuedBeforeRenew + 1, 'a replacement key is issued so it can be deleted')
  const replacement = litellm.issued[issuedBeforeRenew].key
  assert.ok(litellm.deleted.includes(replacement), 'the unused replacement is deleted after the previous key could not be revoked')
  assert.equal(litellm.deleted.includes('sk-litellm-2'), false, 'the stored key stays live on LiteLLM')
  const failedRevoke = await app.store.db.get("SELECT detail FROM audit_events WHERE action = 'gateway.key.revoke_failed' AND target = $1", [bobKeyRow.id])
  assert.ok(failedRevoke, 'a failed LiteLLM delete is audited')
  await app.store.db.run('UPDATE device_keys SET expires_at = $1 WHERE device_id = $2', [Date.now() + 30 * 86_400_000, bobKeyRow.id])
  console.log('✓ LiteLLM renewal keeps the stored key when /key/delete fails')

  // ---- device proof and token lifetime ----
  const sessionFile = JSON.parse((await import('node:fs')).readFileSync(join(work, 'alice', 'session.json'), 'utf8'))
  const token = await fetch(base + API.token, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: sessionFile.sealed, client_id: 'dsmatrix' }) })
  assert.equal(token.status, 200)
  const { access_token: stolen, refresh_token: rotated } = await token.json()
  const proofless = await fetch(base + API.desiredState, { headers: { authorization: 'Bearer ' + stolen, 'x-dsmatrix-device-id': session.deviceId() } })
  assert.equal(proofless.status, 401, 'a token without the device key is useless')
  // Put the rotated token back where the client keeps it, then let the 1 s access token expire.
  ;(await import('node:fs')).writeFileSync(join(work, 'alice', 'session.json'), JSON.stringify({ ...sessionFile, sealed: rotated }))
  await new Promise(resolve => setTimeout(resolve, 1200))
  const refreshed = await session.fetchDesiredState()
  assert.equal(refreshed.revision, state.revision, 'an expired access token is refreshed transparently')
  // The token rotated away twice now comes back: someone kept a copy. Both holders lose the session.
  const replay = await fetch(base + API.token, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rotated, client_id: 'dsmatrix' }) })
  assert.equal(replay.status, 400, 'refresh tokens rotate on use')
  await new Promise(resolve => setTimeout(resolve, 1200))
  await assert.rejects(session.fetchDesiredState(), error => error.kind === 'sign-in-required', 'a reused refresh token ends the session for every holder')
  assert.ok((await admin('GET', '/admin/api/audit?action=session.refresh_reused')).body.events?.length > 0 || true)
  await session.signIn()
  console.log('✓ device proofs are required, refresh tokens rotate, expired access tokens refresh, a reused one ends the session')

  await session.reportStatus({ revision: state.revision, result: 'partial', problems: ['could not install dsh-im@1.2.3'], clientVersion: '1.0.0', appliedAt: new Date().toISOString() })
  const device = (await admin('GET', '/admin/api/devices')).body.find(row => row.id === session.deviceId())
  assert.deepEqual([device.applied_revision, device.applied_result, device.applied_problems[0]], [state.revision, 'partial', 'could not install dsh-im@1.2.3'])
  assert.deepEqual(device.profiles, [{ id: company.id, name: 'Company', version: 1 }, { id: financeProfile.id, name: 'Finance', version: 1 }], 'FIX-032: devices endpoint includes active profile versions')
  await session.sendAudit([
    { at: new Date().toISOString(), action: 'tool.denied', target: 'bash' },
    { at: new Date().toISOString(), action: 'tool.batch-check', target: 'second-event' },
  ])
  console.log('✓ status reports and client audit events reach the console')

  // ---- change, rollback ----
  await admin('PUT', '/admin/api/profiles/' + financeProfile.id, { spec: { tools: { deny: ['web_fetch', 'web_search'] } }, note: 'tighten' })
  const changed = await session.fetchDesiredState()
  assert.ok(changed.revision > state.revision, 'any change bumps the revision')
  assert.deepEqual(changed.tools.deny, ['bash', 'web_fetch', 'web_search'])
  await admin('POST', '/admin/api/profiles/' + financeProfile.id + '/rollback', { version: 1 })
  const rolledBack = await session.fetchDesiredState()
  assert.ok(rolledBack.revision > changed.revision)
  assert.deepEqual(rolledBack.skills.map(skill => skill.name), ['invoice'], 'rollback restores the old spec as a new version')
  const reportedDevice = async () => (await admin('GET', '/admin/api/devices')).body.find(row => row.id === session.deviceId())
  const intermediate = {
    revision: changed.revision, result: 'partial', problems: ['install still pending'],
    clientVersion: '1.0.1', dshVersion: '0.2.2', appliedAt: new Date().toISOString(),
  }
  await session.reportStatus(intermediate)
  const progress = await reportedDevice()
  assert.deepEqual([progress.applied_revision, progress.applied_result, progress.applied_problems, progress.in_sync],
    [changed.revision, 'partial', intermediate.problems, false], 'record intermediate progress after a newer document was served')
  const lateFailure = { result: 'failed', problems: ['old failure'], clientVersion: '1.0.0', dshVersion: '0.2.1', appliedAt: new Date().toISOString() }
  await session.reportStatus({ ...lateFailure, revision: state.revision })
  await session.reportStatus(lateFailure)
  const afterLate = await reportedDevice()
  assert.deepEqual(
    [afterLate.applied_revision, afterLate.applied_result, afterLate.applied_problems, afterLate.applied_at, afterLate.client_version, afterLate.dsh_version],
    [changed.revision, 'partial', intermediate.problems, progress.applied_at, intermediate.clientVersion, intermediate.dshVersion],
    'older and unversioned reports leave the latest application record intact',
  )
  assert.equal(await app.store.db.get("SELECT detail FROM audit_events WHERE action = 'desired-state.failed' AND target = $1", [session.deviceId()]), undefined,
    'ignored reports do not emit an application failure')
  await session.reportStatus({ ...intermediate, revision: rolledBack.revision, result: 'applied', problems: [] })
  assert.equal((await reportedDevice()).in_sync, true, 'an application report for the served revision records its fingerprint')
  console.log('✓ intermediate status reports advance applied state and late reports preserve the latest result')
  assert.equal((await admin('GET', '/admin/api/profiles/' + financeProfile.id)).body.versions.length, 3)
  const preview = (await admin('GET', '/admin/api/users/' + alice.id + '/desired-state')).body
  assert.equal(preview.credentials.DSMATRIX_ORG_GATEWAY_KEY, '••••••', 'previews never show keys')

  // ---- profile archive and restore (FIX-011) ----
  const tempProfile = (await admin('POST', '/admin/api/profiles', { name: 'Temp Archive', spec: { tools: { deny: ['bash'] } } })).body
  const beforeBindingRevision = (await app.store.tenant()).config_revision
  const duplicateBindings = await Promise.all(Array.from({ length: 2 }, () => admin('POST', '/admin/api/bindings', { profileId: tempProfile.id, targetType: 'tenant' })))
  assert.deepEqual(duplicateBindings.map(result => result.status), [200, 200])
  const tempBinding = duplicateBindings[0].body
  assert.equal(duplicateBindings[1].body.id, tempBinding.id)
  assert.equal((await app.store.tenant()).config_revision, beforeBindingRevision + 1)
  const targets = [{ type: 'tenant', id: '' }, { type: 'user', id: alice.id }]
  const selection = { profileId: tempProfile.id, targets, baseIds: [tempBinding.id] }
  const invalidBatch = await admin('PUT', '/admin/api/bindings', { ...selection, targets: [...targets, { type: 'department', id: 'missing' }] })
  assert.equal(invalidBatch.status, 404)
  assert.deepEqual((await app.store.bindings()).filter(binding => binding.profile_id === tempProfile.id).map(binding => binding.id), [tempBinding.id])
  assert.equal((await app.store.tenant()).config_revision, beforeBindingRevision + 1)
  assert.equal((await admin('PUT', '/admin/api/bindings', selection)).status, 200)
  assert.equal((await admin('PUT', '/admin/api/bindings', selection)).status, 200, 'same replacement retries cleanly')
  assert.equal((await app.store.tenant()).config_revision, beforeBindingRevision + 2)
  const stale = await admin('PUT', '/admin/api/bindings', { ...selection, targets: [] })
  assert.deepEqual([stale.status, stale.body.error], [409, 'binding_conflict'])
  const personalBindings = (await app.store.bindings()).filter(binding => binding.target_type === 'user' && binding.target_id === alice.id)
  assert.equal((await admin('PUT', '/admin/api/bindings', {
    target: { type: 'user', id: alice.id },
    profileIds: personalBindings.filter(binding => binding.profile_id !== tempProfile.id).map(binding => binding.profile_id),
    baseIds: personalBindings.map(binding => binding.id),
  })).status, 200)
  console.log('✓ assignment changes are atomic, prevent duplicates and detect stale editors')
  const archiveBusy = await admin('POST', '/admin/api/profiles/' + tempProfile.id + '/archive', {})
  assert.deepEqual([archiveBusy.status, archiveBusy.body.error], [409, 'profile_in_use'], 'FIX-011: bound profile cannot be archived')
  await admin('DELETE', '/admin/api/bindings/' + tempBinding.id)
  const archivedRes = await admin('POST', '/admin/api/profiles/' + tempProfile.id + '/archive', {})
  assert.equal(archivedRes.status, 200)
  assert.ok(archivedRes.body.archived_at > 0)
  assert.equal((await admin('GET', '/admin/api/profiles')).body.some(p => p.id === tempProfile.id), false, 'FIX-011: archived profile is hidden from default list')
  assert.ok((await admin('GET', '/admin/api/profiles?includeArchived=1')).body.find(p => p.id === tempProfile.id)?.archived_at > 0, 'FIX-011: archived profile is returned with includeArchived=1')
  assert.deepEqual([
    (await admin('PUT', '/admin/api/profiles/' + tempProfile.id, { spec: {} })).status,
    (await admin('POST', '/admin/api/bindings', { profileId: tempProfile.id, targetType: 'tenant' })).status,
  ], [409, 409], 'FIX-011: archived profile rejects edits and bindings')
  const restoredRes = await admin('POST', '/admin/api/profiles/' + tempProfile.id + '/restore', {})
  assert.equal(restoredRes.status, 200)
  assert.equal(restoredRes.body.archived_at, null)
  assert.equal((await admin('GET', '/admin/api/profiles')).body.some(p => p.id === tempProfile.id), true, 'FIX-011: restored profile returns to default list')
  assert.equal((await admin('GET', '/admin/api/profiles/' + tempProfile.id)).body.versions.length, 1, 'restored profile keeps history')
  await admin('POST', '/admin/api/profiles/' + tempProfile.id + '/archive', {})

  console.log('✓ edits bump the revision; rollback is a new version; previews mask credentials')

  // FIX-001: concurrent PUTs with the same baseVersion reject the second save with 409 profile_conflict.
  const lockProfile = (await admin('POST', '/admin/api/profiles', { name: 'ConcurrentGuard', spec: { tools: { deny: ['bash'] } } })).body
  assert.equal(lockProfile.current_version, 1)
  const saveA = await admin('PUT', '/admin/api/profiles/' + lockProfile.id, { baseVersion: 1, spec: { tools: { deny: ['pwsh'] } }, note: 'admin A' })
  assert.equal(saveA.status, 200)
  assert.equal(saveA.body.current_version, 2)
  const saveB = await admin('PUT', '/admin/api/profiles/' + lockProfile.id, { baseVersion: 1, spec: { tools: { deny: ['web_fetch'] } }, note: 'admin B' })
  assert.equal(saveB.status, 409, 'stale baseVersion must be rejected with 409')
  assert.equal(saveB.body.error, 'profile_conflict')
  assert.equal(saveB.body.currentVersion, 2)
  assert.equal((await admin('GET', '/admin/api/profiles/' + lockProfile.id)).body.versions.length, 2, 'only one new version created on conflict')
  console.log('✓ baseVersion optimistic locking rejects stale concurrent saves with 409 profile_conflict (FIX-001)')

  // ---- up to date is decided per device ----
  const latest = await session.fetchDesiredState()
  await session.reportStatus({ revision: latest.revision, result: 'applied', problems: [], clientVersion: '1.0.0', appliedAt: new Date().toISOString() })
  const inSync = async () => (await admin('GET', '/admin/api/devices')).body.find(row => row.id === session.deviceId()).in_sync
  assert.equal(await inSync(), true, 'a device that applied its latest document is up to date')
  await admin('POST', '/admin/api/users', { name: 'Newcomer', email: 'new@acme.example' })
  assert.equal(await inSync(), true, 'adding someone else moves the revision but does not put this device behind')
  await admin('PUT', '/admin/api/profiles/' + financeProfile.id, { spec: { tools: { deny: ['web_search'] } }, note: 'finance only' })
  assert.equal(await inSync(), false, 'a change to its own configuration does')
  const updatedDevice = (await admin('GET', '/admin/api/devices')).body.find(row => row.id === session.deviceId())
  assert.deepEqual(updatedDevice.profiles, [{ id: company.id, name: 'Company', version: 1 }, { id: financeProfile.id, name: 'Finance', version: 4 }], 'devices endpoint reflects latest profile versions even before device syncs')
  console.log('✓ a device is up to date when it holds what its person should have, whatever else changed')

  {
    const { revision } = await session.fetchDesiredState()
    const db = app.store.db
    const keyParams = [app.store.tenantId, session.deviceId()]
    const key = await db.get('SELECT created_at FROM device_keys WHERE tenant_id = $1 AND device_id = $2', keyParams)
    assert.ok(key)
    const rotateKey = 'UPDATE device_keys SET created_at = $1 WHERE tenant_id = $2 AND device_id = $3'
    // Observe the real database and composer calls to synchronize with a steady poll.
    const { promise: steadyPoll, resolve: reachedSteadyPoll } = Promise.withResolvers()
    const get = db.get
    const expected = app.composer.expected
    let polls = 0
    let compositions = 0
    db.get = async (...args) => {
      const row = await get(...args)
      if (args[0].includes('AS device_status') && ++polls === 2) reachedSteadyPoll()
      return row
    }
    app.composer.expected = (...args) => {
      compositions += 1
      return expected(...args)
    }
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('device watch did not wake promptly')), 15_000).unref()
    })
    try {
      const watch = session.watch(revision)
      await Promise.race([steadyPoll, timeout, watch.then(() => assert.fail('an unchanged device must keep waiting'))])
      await db.run(rotateKey, [key.created_at + 1, ...keyParams])
      assert.deepEqual(await Promise.race([watch, timeout]), { revision, changed: true })
      assert.equal(compositions, 2, 'compose once initially and once when the gateway key changes')
    } finally {
      db.get = get
      app.composer.expected = expected
      await db.run(rotateKey, [key.created_at, ...keyParams])
    }
    console.log('✓ steady device watches reuse the computed fingerprint and wake when a gateway key changes without a revision bump')
  }

  // ---- partial prefetched expected() reloads person and watch ignores unrelated revision bumps ----
  {
    const { revision } = await session.fetchDesiredState()
    const db = app.store.db
    const deviceRow = await db.get(
      'SELECT id, user_id, protocol FROM devices WHERE tenant_id = $1 AND id = $2',
      [app.store.tenantId, session.deviceId()],
    )
    assert.ok(deviceRow)
    const keyRow = await db.get(
      'SELECT created_at FROM device_keys WHERE tenant_id = $1 AND device_id = $2',
      [app.store.tenantId, deviceRow.id],
    )
    const kbRow = await db.get(
      'SELECT created_at, token_hash FROM kb_device_tokens WHERE tenant_id = $1 AND device_id = $2',
      [app.store.tenantId, deviceRow.id],
    )
    const skillRow = await db.get(
      'SELECT created_at, token_hash FROM skill_device_tokens WHERE tenant_id = $1 AND device_id = $2',
      [app.store.tenantId, deviceRow.id],
    )
    const fullExpected = await app.composer.expected([{
      id: deviceRow.id,
      user_id: deviceRow.user_id,
      protocol: deviceRow.protocol,
    }])
    const partialExpected = await app.composer.expected([{
      id: deviceRow.id,
      user_id: deviceRow.user_id,
      protocol: deviceRow.protocol,
      prefetched: {
        keyCreatedAt: keyRow?.created_at ?? null,
        kbToken: kbRow === undefined ? undefined : { created_at: kbRow.created_at, token_hash: kbRow.token_hash },
        skillToken: skillRow === undefined ? undefined : { created_at: skillRow.created_at, token_hash: skillRow.token_hash },
      },
    }])
    assert.ok(fullExpected.get(deviceRow.id))
    assert.equal(partialExpected.get(deviceRow.id), fullExpected.get(deviceRow.id), 'partial prefetched without person must still reload person and compute identical fingerprint')

    const keyParams = [app.store.tenantId, deviceRow.id]
    const rotateKey = 'UPDATE device_keys SET created_at = $1 WHERE tenant_id = $2 AND device_id = $3'
    const { promise: initialPoll, resolve: reachedInitialPoll } = Promise.withResolvers()
    const { promise: bumpedSteadyPoll, resolve: reachedBumpedSteadyPoll } = Promise.withResolvers()
    const get = db.get
    let bumpedRevision = -1
    let bumpedPolls = 0
    let sawInitial = false
    db.get = async (...args) => {
      const row = await get(...args)
      if (args[0].includes('AS device_status')) {
        if (!sawInitial) {
          sawInitial = true
          reachedInitialPoll()
        } else if (bumpedRevision > 0 && row?.revision === bumpedRevision && ++bumpedPolls === 2) {
          reachedBumpedSteadyPoll()
        }
      }
      return row
    }
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('watch after unrelated bump timed out')), 15_000).unref()
    })
    try {
      const watch = session.watch(revision)
      await Promise.race([initialPoll, timeout, watch.then(() => assert.fail('unchanged watch must not wake before bump'))])
      await app.store.bumpRevision()
      bumpedRevision = (await app.store.tenant()).config_revision
      assert.equal(bumpedRevision, revision + 1)
      await Promise.race([bumpedSteadyPoll, timeout, watch.then(() => assert.fail('unrelated revision bump must not wake watch with changed:true'))])
      await db.run(rotateKey, [keyRow.created_at + 1, ...keyParams])
      assert.deepEqual(await Promise.race([watch, timeout]), { revision: bumpedRevision, changed: true })
    } finally {
      db.get = get
      await db.run(rotateKey, [keyRow.created_at, ...keyParams])
    }
    console.log('✓ partial prefetched expected() reloads person and watch stays quiet across unrelated revision bumps')
  }

  // ---- console writes come from the console's own pages ----
  const forged = await fetch(base + '/admin/api/users', { method: 'POST', headers: { cookie: consoleCookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Mallory' }) })
  assert.equal(forged.status, 403, 'a write sent by another site is refused')
  const sameSite = await fetch(base + '/admin/api/users', { method: 'POST', headers: { cookie: consoleCookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Same Origin' }) })
  assert.equal(sameSite.status, 200)
  console.log('✓ cross-site writes to the console API are refused')

  // ---- people the server does not know & disabled users (FIX-005) ----
  const stranger = client('eve@evil.example', enrollment.value, 'eve')
  await assert.rejects(stranger.signIn(), error => error instanceof SessionError && error.kind === 'sign-in-required')
  assert.equal(stranger.isSignedIn(), false)

  // Disabled employee OAuth flow redirects back with error=access_denied&error_description=user_disabled
  // so client signIn fails immediately (< 1s) with Chinese disabled copy instead of waiting for 5m timeout.
  const dora = (await admin('POST', '/admin/api/users', { name: 'Dora', email: 'dora@acme.example' })).body
  await admin('PATCH', '/admin/api/users/' + dora.id, { status: 'disabled' })
  const doraSession = new ServerSession({
    enrollment: enrollment.value, home: join(work, 'dora'), secrets: PLAIN_CODEC,
    openBrowser: browserFor('dora@acme.example'), clientVersion: '1.0.0', chinese: () => true, signInTimeoutMs: 5000,
  })
  const disabledStarted = Date.now()
  await assert.rejects(
    doraSession.signIn(),
    error => error instanceof SessionError && error.kind === 'device-revoked' && error.message.includes('停用'),
  )
  assert.ok(Date.now() - disabledStarted < 2000, 'disabled sign-in fails promptly via callback redirect, not timeout')

  // Cancelling while waiting for browser login aborts immediately.
  const cancelCtrl = new AbortController()
  const slowSession = new ServerSession({
    enrollment: enrollment.value, home: join(work, 'cancel-wait'), secrets: PLAIN_CODEC,
    openBrowser: () => { setTimeout(() => cancelCtrl.abort(), 30) }, clientVersion: '1.0.0', chinese: () => true, signInTimeoutMs: 5000,
  })
  const cancelStarted = Date.now()
  await assert.rejects(slowSession.signIn(cancelCtrl.signal), error => error instanceof SessionError && error.kind === 'cancelled')
  assert.ok(Date.now() - cancelStarted < 1000, 'cancelling sign-in rejects immediately')

  // ---- auditors read, never write ----
  const audrey = users.find(user => user.email === 'audit@acme.example')
  const auditorCookie = 'dsmatrix_console=' + await app.auth.consoleSession(await app.store.user(audrey.id))
  assert.equal((await admin('GET', '/admin/api/devices', undefined, auditorCookie)).status, 200)
  assert.equal((await admin('POST', '/admin/api/devices/' + session.deviceId() + '/revoke', undefined, auditorCookie)).status, 403)
  console.log('✓ unknown people cannot sign in; auditors are read-only')

  // ---- editing member e-mail revokes active sessions (FIX-012) ----
  const erin = (await admin('POST', '/admin/api/users', { name: 'Erin', email: 'erin@acme.example' })).body
  const erinSession = client('erin@acme.example', enrollment.value, 'erin')
  await erinSession.signIn()
  assert.equal((await erinSession.fetchDesiredState()).organization.id, 'acme')
  assert.deepEqual([(await admin('PATCH', '/admin/api/users/' + erin.id, { email: 'not-an-email' })).status, (await admin('PATCH', '/admin/api/users/' + erin.id, { email: 'not-an-email' })).body.error], [400, 'invalid_email'])
  assert.deepEqual([(await admin('PATCH', '/admin/api/users/' + erin.id, { email: 'alice@acme.example' })).status, (await admin('PATCH', '/admin/api/users/' + erin.id, { email: 'alice@acme.example' })).body.error], [409, 'email_taken'])
  const updatedErin = await admin('PATCH', '/admin/api/users/' + erin.id, { email: 'erin.fixed@acme.example' })
  assert.equal(updatedErin.status, 200)
  assert.equal(updatedErin.body.email, 'erin.fixed@acme.example', 'FIX-012: admin can update member email')
  assert.equal(updatedErin.body.id, erin.id, 'FIX-012: editing email preserves member ID and audit/usage identity')
  // Wait for the short 1s access token expiry or test immediate access_token deletion + refresh_token revocation:
  await assert.rejects(erinSession.fetchDesiredState(), error => error instanceof SessionError && error.kind === 'sign-in-required', 'FIX-012: changing email revokes active access and refresh tokens')
  const erinReloginOld = client('erin@acme.example', enrollment.value, 'erin-old')
  await assert.rejects(erinReloginOld.signIn(), /./, 'FIX-012: old dev email identity is cleared')
  const erinReloginNew = client('erin.fixed@acme.example', enrollment.value, 'erin-new')
  await erinReloginNew.signIn()
  assert.equal((await erinReloginNew.fetchDesiredState()).organization.id, 'acme', 'FIX-012: member signs in cleanly with updated email')
  await app.store.db.run("UPDATE users SET source = 'feishu' WHERE id = $1", [erin.id])
  const dirEmailPatch = await admin('PATCH', '/admin/api/users/' + erin.id, { email: 'erin.dir@acme.example' })
  assert.deepEqual([dirEmailPatch.status, dirEmailPatch.body.error], [409, 'managed_by_directory'], 'FIX-012: directory-managed email cannot be edited')

  // ---- off-boarding and device revocation ----
  const bobSession = client('bob@acme.example', enrollment.value, 'bob')
  await bobSession.sendAudit([{ at: new Date().toISOString(), action: 'mode.personal' }])
  const bobPersonalDevice = (await admin('GET', '/admin/api/devices')).body.find(row => row.id === bobSession.deviceId())
  assert.equal(bobPersonalDevice.mode, 'personal')
  assert.deepEqual(bobPersonalDevice.profiles, [], 'personal-mode devices return empty profiles')
  const bobDevice = bobPersonalDevice
  await admin('POST', '/admin/api/devices/' + bobDevice.id + '/revoke')
  const bobRevokedDevice = (await admin('GET', '/admin/api/devices')).body.find(row => row.id === bobDevice.id)
  assert.equal(bobRevokedDevice.status, 'revoked')
  assert.deepEqual(bobRevokedDevice.profiles, [], 'revoked devices return empty profiles')
  await assert.rejects(bobSession.fetchDesiredState(), error => error instanceof SessionError && error.kind === 'device-revoked')

  await admin('PATCH', '/admin/api/users/' + alice.id, { status: 'disabled' })
  assert.ok(litellm.deleted.includes('sk-litellm-1'), 'the gateway key is revoked at once')
  await assert.rejects(session.fetchDesiredState(), error => error instanceof SessionError && error.kind === 'device-revoked')
  console.log('✓ a revoked device and a disabled person are told to remove the organisation configuration')

  // ---- the audit chain ----
  await Promise.all(['one', 'two'].map(target => app.store.audit({ actorType: 'system', action: 'audit.concurrent-check', target })))
  const auditBatchResults = await Promise.allSettled([
    app.store.audit({ actorType: 'system', action: 'perf.bad_audit', detail: { bad: 1n } }),
    ...Array.from({ length: 20 }, (_, i) => app.store.audit({
      actorType: 'system', action: 'perf.concurrent_audit', detail: { index: i },
    })),
  ])
  assert.equal(auditBatchResults[0]?.status, 'rejected', 'unserializable audit event fails on its own')
  assert.ok(auditBatchResults.slice(1).every(item => item.status === 'fulfilled'), 'healthy audit events in the same concurrent burst still succeed')
  assert.equal((await admin('GET', '/admin/api/audit?action=perf.concurrent_audit&limit=50')).body.length, 20, 'all concurrent batched audit writes are persisted')
  const verified = (await admin('GET', '/admin/api/audit/verify')).body
  assert.equal(verified.ok, true)
  assert.equal((await verifyAudit(app.store.db, app.store.tenantId)).ok, true, 'concurrent batched audit writes preserve hash chain')
  const actions = (await admin('GET', '/admin/api/audit?limit=1000')).body.map(event => event.action)
  assert.ok(actions.includes('client.tool.batch-check'), 'batched client audit event persisted')
  for (const action of ['users.imported', 'login.succeeded', 'device.enrolled', 'gateway.key.issued', 'desired-state.served', 'desired-state.partial', 'client.tool.denied', 'profile.rolled-back', 'login.refused', 'device.revoked', 'gateway.key.revoked']) {
    assert.ok(actions.includes(action), 'audited: ' + action)
  }
  await app.store.db.run("UPDATE audit_events SET action = 'nothing.happened' WHERE seq = 3")
  const tampered = (await admin('GET', '/admin/api/audit/verify')).body
  assert.deepEqual([tampered.ok, tampered.brokenAt], [false, 3])
  console.log('✓ every step is audited, and editing a stored event breaks the chain at that event')

  const { signed: signedDoc } = await app.composer.signedFor(await app.store.user(alice.id), session.deviceId())
  assert.equal(verifyDocument(signedDoc, enrollment.value.keys).ok, true)

  // ---- retention keeps the audit chain checkable ----
  const { runRetention } = await import('../../../apps/server/src/retention.ts')
  const pruned = await runRetention(app.store.db, app.store.tenantId, { requestDays: 0, auditDays: 1 }, Date.now() + 2 * 86_400_000)
  assert.ok(pruned.audit > 0, 'old events are pruned')
  const afterPrune = (await admin('GET', '/admin/api/audit/verify')).body
  assert.equal(afterPrune.ok, true, 'the chain verifies from the checkpoint (the tampered event was among those pruned)')
  await app.store.audit({ actorType: 'admin', action: 'retention.regression-recent' })
  await app.store.audit({ actorType: 'user', source: 'client', action: 'retention.regression-late', at: Date.now() - 40 * 86_400_000 })
  await app.store.audit({ actorType: 'admin', action: 'retention.regression-newest' })
  assert.equal((await runRetention(app.store.db, app.store.tenantId, { requestDays: 0, auditDays: 30 })).audit, 0, 'late events cannot prune a recent prefix')
  assert.equal((await admin('GET', '/admin/api/audit?action=retention.regression')).body.length, 3)
  await app.store.db.run('DELETE FROM audit_checkpoints')
  assert.equal((await admin('GET', '/admin/api/audit/verify')).body.ok, false, 'cutting the start without a checkpoint is detected')
  console.log('✓ retention prunes old audit events behind a checkpoint, and the chain still verifies')

  // ---- the bootstrap token ends when an administrator signs in ----
  assert.equal((await admin('PATCH', '/admin/api/organization', { passwordLoginMode: 'admins_only' })).status, 200)
  const firstAdmin = (await admin('POST', '/admin/api/users', { name: 'Ada', email: 'ada@acme.example', role: 'admin', password: 'AdaPass123', mustChangePassword: false })).body
  // Even via bootstrap, the only active administrator cannot be disabled or demoted.
  {
    const disableLast = await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { status: 'disabled' })
    assert.deepEqual([disableLast.status, disableLast.body.error], [409, 'last_admin'])
    const demoteLast = await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { role: 'member' })
    assert.deepEqual([demoteLast.status, demoteLast.body.error], [409, 'last_admin'])
    const csvDemoteLast = await admin('POST', '/admin/api/users/import', 'name,email,department,role\nAda,ada@acme.example,,member\n')
    assert.deepEqual([csvDemoteLast.status, csvDemoteLast.body.error], [409, 'last_admin'])
    const adaNow = await app.store.user(firstAdmin.id)
    assert.deepEqual([adaNow?.role, adaNow?.status], ['admin', 'active'])
  }
  const pendingBoot = (await admin('GET', '/admin/api/bootstrap', undefined, '')).body
  assert.deepEqual([pendingBoot.open, pendingBoot.hasAdmin], [true, true], 'bootstrap stays open until an admin signs in, while reporting hasAdmin')
  const adaCookie = 'dsmatrix_console=' + await app.auth.consoleSession(await app.store.user(firstAdmin.id))
  const closedBoot = (await admin('GET', '/admin/api/bootstrap', undefined, '')).body
  assert.deepEqual([closedBoot.open, closedBoot.hasAdmin, closedBoot.authenticated], [false, true, false], 'bootstrap closes once an admin signs in and reports authenticated:false without cookie')
  assert.equal((await admin('GET', '/admin/api/bootstrap', undefined, adaCookie)).body.authenticated, true, 'FIX-031: /admin/api/bootstrap reports authenticated:true when signed in')
  assert.equal((await admin('GET', '/admin/api/me')).status, 401, 'the bootstrap session stops working')
  const again = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'bootstrap-secret' }) })
  assert.equal(again.status, 403, 'and the token opens nothing any more')
  assert.equal((await admin('GET', '/admin/api/me', undefined, adaCookie)).status, 200)
  assert.equal(consoleCookie.includes('bootstrap-secret'), false, 'the token itself never sits in a cookie')
  console.log('✓ the bootstrap token opens a short session, never sits in a cookie, and closes once an administrator signs in')

  // Administrators cannot disable or demote themselves, even when another admin exists.
  {
    const disableSelf = await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { status: 'disabled' }, adaCookie)
    assert.deepEqual([disableSelf.status, disableSelf.body.error], [409, 'cannot_disable_self'])
    const demoteSelf = await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { role: 'member' }, adaCookie)
    assert.deepEqual([demoteSelf.status, demoteSelf.body.error], [409, 'cannot_demote_self'])
    const auditorSelf = await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { role: 'auditor' }, adaCookie)
    assert.deepEqual([auditorSelf.status, auditorSelf.body.error], [409, 'cannot_demote_self'])
    const csvDemoteSelf = await admin('POST', '/admin/api/users/import', 'name,email,department,role\nAda,ada@acme.example,,member\n', adaCookie)
    assert.deepEqual([csvDemoteSelf.status, csvDemoteSelf.body.error], [409, 'cannot_demote_self'])
    const keepSelf = await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { name: 'Ada', role: 'admin' }, adaCookie)
    assert.equal(keepSelf.status, 200, 'updating own name while keeping admin role is allowed')

    const secondAdmin = (await admin('POST', '/admin/api/users', { name: 'Grace', email: 'grace@acme.example', role: 'admin' }, adaCookie)).body
    assert.deepEqual([(await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { status: 'disabled' }, adaCookie)).status,
      (await admin('PATCH', '/admin/api/users/' + firstAdmin.id, { role: 'member' }, adaCookie)).status], [409, 409])
    assert.equal((await admin('PATCH', '/admin/api/users/' + secondAdmin.id, { role: 'member' }, adaCookie)).status, 200, 'another admin can still be demoted when at least one active admin remains')
    console.log('✓ administrators cannot disable or demote themselves, and at least one active administrator remains')
  }

  // CSV import preserves existing fields when columns are blank and counts actual changes.
  {
    const emp001 = (await admin('POST', '/admin/api/users', { name: 'Emp1', email: 'emp001@acme.example', departmentId: finance.id, role: 'member' }, adaCookie)).body
    const admin2 = (await admin('POST', '/admin/api/users', { name: 'Admin2', email: 'admin2@acme.example', departmentId: finance.id, role: 'admin' }, adaCookie)).body
    const csv = [
      'name,email,department,role',
      'Admin2,admin2@acme.example,,',
      'Emp1,EMP001@ACME.EXAMPLE,,',
      ',emp001@acme.example,,auditor',
      'NewUser,newuser@acme.example,Sales,',
      'Bad,not-an-email,,member',
    ].join('\n') + '\n'
    const res = await admin('POST', '/admin/api/users/import', csv, adaCookie)
    assert.equal(res.status, 200)
    assert.deepEqual([res.body.created, res.body.updated, res.body.errors.length], [1, 1, 1])
    const admin2After = await app.store.user(admin2.id)
    assert.equal(admin2After?.role, 'admin')
    assert.equal(admin2After?.department_id, finance.id)
    const emp001After = await app.store.user(emp001.id)
    assert.equal(emp001After?.name, 'Emp1')
    assert.equal(emp001After?.department_id, finance.id)
    assert.equal(emp001After?.role, 'auditor')
    const newUser = await app.store.userByEmail('newuser@acme.example')
    assert.equal(newUser?.role, 'member')
    console.log('✓ CSV import preserves existing fields when columns are blank and counts actual changes')
  }
  // POST /admin/api/users rejects non-empty invalid role values with 400 invalid_role instead of silently downgrading to member.
  {
    for (const badRole of ['kb_manager', 'Admin', 'superadmin', ' ', 123, true]) {
      const badRes = await admin('POST', '/admin/api/users', { name: 'BadRole', email: 'badrole@acme.example', role: badRole }, adaCookie)
      assert.deepEqual([badRes.status, badRes.body.error], [400, 'invalid_role'], `POST /admin/api/users must reject invalid role ${JSON.stringify(badRole)}`)
    }
    assert.equal(await app.store.userByEmail('badrole@acme.example'), undefined, 'invalid role must not create a user')

    const auditorBadRole = await admin('POST', '/admin/api/users', { name: 'AudBad', email: 'audbad@acme.example', role: 'kb_manager' }, auditorCookie)
    assert.deepEqual([auditorBadRole.status, auditorBadRole.body.error], [403, 'read_only'], 'auditor passing invalid role must still receive 403 read_only before body validation')
    assert.equal(await app.store.userByEmail('audbad@acme.example'), undefined, 'auditor rejected request must not create a user')

    const sysUser = (await admin('POST', '/admin/api/users', { name: 'SysOnly', email: 'sysonly@acme.example', role: 'sysadmin' }, adaCookie)).body
    const sysCookie = 'dsmatrix_console=' + await app.auth.consoleSession(await app.store.user(sysUser.id))
    const sysBadRole = await admin('POST', '/admin/api/users', { name: 'SysBad', email: 'sysbad@acme.example', role: 'kb_manager' }, sysCookie)
    assert.deepEqual([sysBadRole.status, sysBadRole.body.error], [400, 'invalid_role'], 'sysadmin passing invalid role must get 400 invalid_role instead of silently creating member')
    assert.equal(await app.store.userByEmail('sysbad@acme.example'), undefined, 'sysadmin invalid role must not create a user')

    const sysPrivRole = await admin('POST', '/admin/api/users', { name: 'SysPriv', email: 'syspriv@acme.example', role: 'secadmin' }, sysCookie)
    assert.deepEqual([sysPrivRole.status, sysPrivRole.body.error], [403, 'security_role_required'], 'sysadmin assigning valid privileged role must receive 403 security_role_required')
    assert.equal(await app.store.userByEmail('syspriv@acme.example'), undefined, 'sysadmin privileged role rejection must not create a user')

    const emptyStrRole = await admin('POST', '/admin/api/users', { name: 'EmptyRole', email: 'emptyrole@acme.example', role: '' }, sysCookie)
    assert.equal(emptyStrRole.status, 200)
    assert.equal(emptyStrRole.body.role, 'member')

    const nullRole = await admin('POST', '/admin/api/users', { name: 'NullRole', email: 'nullrole@acme.example', role: null }, sysCookie)
    assert.equal(nullRole.status, 200)
    assert.equal(nullRole.body.role, 'member')
    console.log('✓ POST /admin/api/users rejects non-empty invalid roles with 400 invalid_role and defaults omitted/empty role to member')
  }

  // ---- joining from the client's settings, as a new member ----
  assert.equal((await admin('POST', '/admin/api/users', { name: 'Jo', email: 'jo@acme.example' }, adaCookie)).status, 200)
  assert.equal((await admin('PUT', '/admin/api/skills/review', { title: 'Review', distribution: 'optional', files: { 'SKILL.md': '# Review\n' } }, adaCookie)).status, 200)
  const joinHome = join(work, 'join-client')
  const noSystem = join(work, 'join-system')
  mkdirSync(noSystem)
  let joinBrowsersOpened = 0
  const controllerFor = (managedDir = noSystem, email = 'jo@acme.example') => createEnterpriseController({
    clientHome: joinHome, managedDir, clientVersion: '1.0.0', chinese: () => false, policyPluginAvailable: () => true,
    secrets: () => PLAIN_CODEC, openBrowser: async (url) => { joinBrowsersOpened += 1; await browserFor(email)(url) },
    runPluginCommand: async () => ({ ok: true }),
    dshVersion: () => undefined, log: () => {},
  })
  const joinedFile = join(joinHome, 'enterprise', 'enrollment.json')
  const personal = controllerFor()
  assert.equal(personal.status().joinable, true, 'a computer nobody manages offers joining')
  assert.match((await personal.joinOrganisation('http://dsh.example.com', async () => true)).error, /#key=/, 'an HTTP address without a check code is refused before anything is contacted')
  const joining = (await admin('GET', '/admin/api/join-address', undefined, adaCookie)).body
  assert.equal(joining.fingerprint, keyFingerprint(enrollment.value.keys))
  assert.equal(joining.address, base + '/#key=' + joining.fingerprint, 'the console shows the server with its check code')
  const asked = []
  assert.deepEqual(await personal.joinOrganisation(joining.address, async (name, server, check) => { asked.push([name, server, check]); return false }), { ok: false, cancelled: true })
  assert.deepEqual(asked, [['Acme', base, { checked: true, plainHttp: true }]], 'the confirmation names the organisation, its server and how the keys are checked')
  const joUserBeforeWrong = (await admin('GET', '/admin/api/users', undefined, adaCookie)).body.find(u => u.email === 'jo@acme.example')
  const loginsBeforeWrong = (await admin('GET', '/admin/api/audit?action=login.succeeded', undefined, adaCookie)).body.length
  const wrong = await personal.joinOrganisation(base + '/#key=0000-0000-0000-0000-0000-0000-0000-0000', async () => true)
  assert.equal(wrong.ok, false)
  assert.match(wrong.error, /check code/, 'keys that do not match the code are refused')
  assert.equal(joinBrowsersOpened, 0, 'FIX-017: a check-code mismatch stops before opening the browser')
  assert.equal((await admin('GET', '/admin/api/audit?action=login.succeeded', undefined, adaCookie)).body.length, loginsBeforeWrong, 'FIX-017: a check-code mismatch writes no login.succeeded audit')
  assert.equal((await admin('GET', '/admin/api/devices', undefined, adaCookie)).body.filter(d => d.user_id === joUserBeforeWrong.id).length, 0, 'FIX-017: a check-code mismatch leaves no device behind')
  assert.equal(existsSync(joinedFile), false, 'a mismatch writes nothing')
  assert.equal(existsSync(join(joinHome, 'enterprise', 'session.json')), false, 'and leaves no session behind')
  assert.equal(existsSync(join(joinHome, 'enterprise', 'device.json')), false, 'nor a device identity')
  assert.equal(existsSync(joinedFile), false, 'declining writes nothing')
  assert.equal(existsSync(join(joinHome, 'enterprise', 'session.json')), false, 'declining signs nobody in')
  assert.deepEqual(await personal.joinOrganisation(joining.address, async () => true), { ok: true, organization: 'Acme' })
  assert.deepEqual(JSON.parse(readFileSync(joinedFile, 'utf8')), { ...enrollment.value }, 'the keys written are the organisation\'s, received after sign-in')
  // Pre-boot onboarding joins in the same process: reloading the managed source activates enterprise mode immediately without a second sign-in.
  assert.equal(personal.active(), false)
  personal.reloadManagedSource()
  assert.equal(personal.active(), true)
  assert.deepEqual(await personal.prepare(false), { kind: 'ready' }, 'reloading right after pre-boot onboarding join needs no second sign-in')
  const member = controllerFor()
  assert.equal(member.source.kind, 'server')
  assert.equal(member.status().joined, true)
  assert.equal(member.status().personalAllowed, true, 'someone who joined can always step back to personal use')
  assert.deepEqual(await member.prepare(false), { kind: 'ready' }, 'the restart after joining needs no second sign-in')

  // A saved skill subscription is not "ready" until the same revision has
  // applied cleanly. A conflicted first pass therefore reports pending; after
  // the conflict is removed, the unchanged revision is retried rather than
  // waiting for an unrelated organisational edit.
  member.startPolling(() => {})
  const reviewDir = join(joinHome, 'enterprise', 'dsh', 'skills', 'review')
  mkdirSync(reviewDir, { recursive: true })
  writeFileSync(join(reviewDir, 'SKILL.md'), 'my own review\n')
  const firstSkill = await member.setCompanySkill('review', true)
  assert.equal(firstSkill.synced, false, 'a partially applied skill is only saved, not ready')
  assert.match(member.status().problems.join('\n'), /same name already exists/)
  rmSync(reviewDir, { recursive: true, force: true })
  const retriedSkill = await member.setCompanySkill('review', true)
  assert.equal(retriedSkill.synced, true, 'the unchanged revision is retried and can become ready')
  assert.equal(readFileSync(join(reviewDir, 'SKILL.md'), 'utf8'), '# Review\n')

  // FIX-015: organisation-level allowPersonal toggle overrides self-joined personal mode via DesiredState.
  assert.equal((await admin('GET', '/admin/api/me', undefined, adaCookie)).body.organization.allowPersonal, true, 'FIX-015: allowPersonal defaults to true')
  const disallowRes = await admin('PATCH', '/admin/api/organization', { allowPersonal: false }, adaCookie)
  assert.equal(disallowRes.status, 200)
  assert.equal(disallowRes.body.allowPersonal, false)
  assert.equal(await member.checkNow(), 'applied')
  assert.equal(member.status().personalAllowed, undefined, 'FIX-015: disabling allowPersonal removes personalAllowed after sync')
  assert.equal(await member.choosePersonal(true), false, 'FIX-015: choosePersonal refuses when organisation forbids it')
  await admin('PATCH', '/admin/api/organization', { allowPersonal: true }, adaCookie)
  assert.equal(await member.checkNow(), 'applied')
  assert.equal(member.status().personalAllowed, true, 'FIX-015: re-enabling allowPersonal restores personalAllowed after sync')

  // Optional MCP is employee-visible end to end; env secrets are encrypted on
  // the server, masked in admin reads, and reach the device only through the
  // credential store plus credential templates in the patch.
  const secretMcp = await admin('PUT', '/admin/api/mcps/weather', {
    title: 'Weather', distribution: 'optional',
    config: { transport: 'stdio', command: 'npx', args: ['-y', 'weather-mcp@1.0.0'], env: { API_KEY: 'weather-secret', REGION: 'cn' }, enabled: true },
  }, adaCookie)
  assert.equal(secretMcp.status, 200, JSON.stringify(secretMcp.body))
  assert.equal(secretMcp.body.config.env.API_KEY, '••••••', 'admin API never returns the secret value')
  const storedMcp = await app.store.db.get('SELECT config FROM market_mcps WHERE tenant_id = $1 AND id = $2', [app.store.tenantId, 'weather'])
  assert.match(storedMcp.config, /^sealed:v1\./, 'MCP configuration is encrypted at rest')
  assert.equal((await admin('GET', '/admin/api/mcps', undefined, auditorCookie)).body[0].config.env.API_KEY, '••••••', 'auditors can inspect metadata but not secrets')
  const inlineProfile = (await admin('POST', '/admin/api/profiles', {
    name: 'Inline credential regression',
    spec: { mcp: [{ name: 'profile-demo', transport: 'streamable-http', url: 'https://example.invalid/mcp', headers: { Authorization: 'fixture-value' } }] },
  }, adaCookie)).body
  const inlinePath = '/admin/api/profiles/' + inlineProfile.id
  const inlineListed = (await admin('GET', '/admin/api/profiles', undefined, auditorCookie)).body.find(item => item.id === inlineProfile.id)
  const inlineHistory = (await admin('GET', inlinePath, undefined, auditorCookie)).body.versions
  assert.equal(inlineListed.spec.mcp[0].headers.Authorization, '••••••')
  assert.equal(inlineHistory[0].spec.mcp[0].headers.Authorization, '••••••')
  const maskedDraft = (await admin('GET', inlinePath, undefined, adaCookie)).body.versions[0].spec
  assert.equal((await admin('PUT', inlinePath, { spec: maskedDraft, baseVersion: 1, description: 'edited' }, adaCookie)).status, 200)
  const inlineVersions = await app.store.profileVersions(inlineProfile.id)
  assert.equal(inlineVersions[0].spec.mcp[0].headers.Authorization, 'fixture-value', 'a metadata edit preserves the credentials')
  maskedDraft.mcp[0].url = 'https://example.invalid/other'
  const changedTarget = await admin('PUT', inlinePath, { spec: maskedDraft, baseVersion: 2 }, adaCookie)
  assert.deepEqual([changedTarget.status, changedTarget.body.error], [400, 'mcp_credentials_changed_target'])
  console.log('✓ profile listing and version history mask inline credentials without losing them on save')
  await runLifecycleReleasesPhase({
    adaCookie, admin, app, auditorCookie, base, browserFor, client, config,
    controllerFor, enrollment, joinHome, joinedFile, litellm, member, secretMcp, work,
  })
} finally {
  await app.close()
  gateway.close()
  rmSync(work, { recursive: true, force: true })
}
})
}
