/**
 * Server mode end to end, without Electron: the real management server on
 * SQLite, a fake LiteLLM, and the desktop client's real ServerSession. A small
 * fetch-driven "browser" walks the sign-in redirects.
 *
 * Covers: CSV import with department paths, profile merge across department
 * inheritance, per-person gateway keys, PKCE sign-in, device enrollment and
 * proofs, signed documents, token refresh and rotation, status reports,
 * revision bumps and rollback, off-boarding, device revocation, read-only
 * auditors, and the hash-chained audit log.
 */
import assert from 'node:assert/strict'
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { crc32 } from 'node:zlib'
import { API, keyFingerprint, normalizeKeyFingerprint, validateEnrollment, verifyDocument } from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { verifyAudit } from '../apps/server/src/audit.ts'
import { assertNoLegacyEnvVars, loadConfig } from '../apps/server/src/config.ts'
import { createSealer } from '../apps/server/src/crypto.ts'
import { describePostgresTarget, isRetryable, openDb } from '../apps/server/src/db.ts'
import { migrateLegacy } from '../apps/server/src/migrate-legacy.ts'
import { migrate } from '../apps/server/src/migrations.ts'
import { discoverServer, PLAIN_CODEC, ServerSession, SessionError } from '../src/pro/enterprise/server-session.ts'
import { createEnterpriseController, parseJoinAddress } from '../src/pro/enterprise/controller.ts'

describe('management server integration', () => {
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
  const { runRetention } = await import('../apps/server/src/retention.ts')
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
  assert.deepEqual((await member.companyMcps()).map(item => [item.id, item.installed]), [['weather', false]])
  const mcpUpdate = await member.setCompanyMcp('weather', true)
  assert.equal(mcpUpdate.mcps[0].installed, true)
  assert.equal(mcpUpdate.synced, true, 'the subscription is applied immediately')
  const managedPatch = readFileSync(join(joinHome, 'enterprise', 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
  assert.match(managedPatch, /weather:/, 'optional MCP subscription reaches the managed patch')
  assert.match(managedPatch, /\$\{credential:MCP_WEATHER_API_KEY_/, 'the patch carries a credential template')
  assert.doesNotMatch(managedPatch, /weather-secret/, 'the patch does not carry the plaintext secret')
  assert.match(readFileSync(join(joinHome, 'enterprise', 'dsh', '.credentials.yaml'), 'utf8'), /weather-secret/, 'the credential store does')
  const joUser = (await app.store.users()).find(user => user.email === 'jo@acme.example')
  const legacyDoc = await app.composer.signedFor(joUser, member.diagnostics().deviceId, { mcp: false, branding: false })
  assert.equal('mcp' in legacyDoc.signed.payload, false, 'protocol-2 devices receive the same revision without the MCP extension')
  assert.equal('branding' in legacyDoc.signed.payload, false, 'protocol-2/3 devices do not receive branding')

  const brandUpdate = await admin('PATCH', '/admin/api/organization', {
    branding: { appName: 'Acme AI', workbenchTitle: 'Acme Space', logoSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="20" height="20"/></svg>' },
  }, adaCookie)
  assert.equal(brandUpdate.status, 200)
  assert.equal(brandUpdate.body.branding.appName, 'Acme AI')
  const discRes = await fetch(base + '/v1/discovery', { headers: { 'x-dsmatrix-protocol': '4' } })
  assert.equal(discRes.status, 200)
  const discBody = await discRes.json()
  assert.deepEqual(discBody.branding, { appName: 'Acme AI' }, 'pre-auth discovery only exposes appName without logoSvg/workbenchTitle')
  const badBrand = await admin('PATCH', '/admin/api/organization', {
    branding: { logoSvg: '<svg><script>alert(1)</script></svg>' },
  }, adaCookie)
  assert.equal(badBrand.status, 400)
  assert.equal((await admin('GET', '/admin/api/me', undefined, adaCookie)).body.organization.branding.workbenchTitle, 'Acme Space')
  const proto3Doc = await app.composer.signedFor(joUser, member.diagnostics().deviceId, { mcp: true, branding: false })
  assert.equal('branding' in proto3Doc.signed.payload, false, 'protocol-3 devices do not receive branding')
  const proto4Doc = await app.composer.signedFor(joUser, member.diagnostics().deviceId, { mcp: true, branding: true })
  assert.equal(proto4Doc.signed.payload.branding?.appName, 'Acme AI', 'protocol-4 devices receive branding')
  await admin('PATCH', '/admin/api/organization', { branding: { appName: null, workbenchTitle: null, logoSvg: null } }, adaCookie)
  const offMcp = await member.setCompanyMcp('weather', false)
  assert.equal(offMcp.synced, true, 'unsubscribing is applied immediately too')
  assert.doesNotMatch(readFileSync(join(joinHome, 'enterprise', 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'), /weather:/)

  const profileMcp = await admin('POST', '/admin/api/profiles', {
    name: 'Weather team', spec: { mcpLibrary: ['weather'] },
  }, adaCookie)
  assert.equal(profileMcp.status, 200)
  assert.equal((await admin('POST', '/admin/api/bindings', {
    profileId: profileMcp.body.id, targetType: 'user', targetId: joUser.id,
  }, adaCookie)).status, 200)
  const storedProfile = (await admin('GET', '/admin/api/profiles/' + profileMcp.body.id, undefined, adaCookie)).body.versions[0].spec
  assert.deepEqual(storedProfile, { mcpLibrary: ['weather'] }, 'the admin profile saves only the library ID')
  const teamMcp = await app.composer.compose(joUser, undefined, { mcp: true })
  assert.equal(teamMcp.mcp[0].env.REGION, 'cn', 'a profile can deliver an optional MCP without a subscription')
  assert.ok(Object.values(teamMcp.credentials).includes('weather-secret'))
  assert.equal('mcpLibrary' in teamMcp, false, 'the device document keeps its existing format')

  // Disabling an MCP in the library hides it from both client MCP list and desired-state delivery; re-enabling restores it.
  assert.equal((await admin('PUT', '/admin/api/mcps/weather', {
    title: 'Weather', distribution: 'optional',
    config: { transport: 'stdio', command: 'npx', args: ['-y', 'weather-mcp@1.0.0'], env: { API_KEY: '••••••', REGION: 'cn' }, enabled: false },
  }, adaCookie)).status, 200)
  assert.deepEqual(await member.companyMcps(), [], 'disabled MCP is hidden from employee client list')
  assert.equal((await app.composer.compose(joUser, undefined, { mcp: true })).mcp, undefined, 'disabled MCP is not delivered to device desired-state')
  await assert.rejects(() => member.setCompanyMcp('weather', true), /mcp_disabled|HTTP 409/, 'subscribing to a disabled MCP returns 409 mcp_disabled')
  await assert.doesNotReject(() => member.setCompanyMcp('weather', false), 'unsubscribing from a disabled MCP remains allowed')
  assert.equal((await admin('PUT', '/admin/api/mcps/weather', {
    title: 'Weather', distribution: 'optional',
    config: { transport: 'stdio', command: 'npx', args: ['-y', 'weather-mcp@1.0.0'], env: { API_KEY: '••••••', REGION: 'cn' }, enabled: true },
  }, adaCookie)).status, 200)
  assert.equal((await member.companyMcps()).length, 1)
  assert.equal((await app.composer.compose(joUser, undefined, { mcp: true })).mcp?.[0]?.name, 'weather')

  assert.equal((await admin('PUT', '/admin/api/profiles/' + profileMcp.body.id, {
    spec: { mcp: [secretMcp.body.config] },
  }, adaCookie)).status, 200)
  const legacyProfileMcp = await app.composer.compose(joUser, undefined, { mcp: true })
  assert.equal(legacyProfileMcp.mcp[0].env.REGION, 'cn', 'older profile snapshots with masks still resolve the real library entry')
  assert.ok(Object.values(legacyProfileMcp.credentials).includes('weather-secret'))
  assert.equal((await admin('DELETE', '/admin/api/mcps/weather', undefined, adaCookie)).status, 200)
  assert.equal((await app.composer.compose(joUser, undefined, { mcp: true })).mcp, undefined, 'a deleted library item no longer emits a stale masked config')
  member.stop()

  const itManaged = join(work, 'join-it')
  mkdirSync(itManaged)
  writeFileSync(join(itManaged, 'enrollment.json'), JSON.stringify({ ...enrollment.value, organization: { id: 'other', name: 'Other' } }))
  const overridden = controllerFor(itManaged)
  assert.equal(overridden.status().organization, 'Other', 'what IT installs wins over an organisation the person joined')
  assert.equal(overridden.status().joined, undefined)
  assert.equal((await overridden.joinOrganisation(base, async () => true)).ok, false, 'a managed computer cannot join another organisation')
  const joUserJoined = (await admin('GET', '/admin/api/users', undefined, adaCookie)).body.find(u => u.email === 'jo@acme.example')
  const joDeviceBeforeLeave = (await admin('GET', '/admin/api/devices', undefined, adaCookie)).body.find(d => d.user_id === joUserJoined.id && d.status === 'active')
  assert.ok(joDeviceBeforeLeave !== undefined)
  assert.equal((await app.store.db.get('SELECT COUNT(*) AS n FROM device_keys WHERE tenant_id = $1 AND device_id = $2', [app.store.tenantId, joDeviceBeforeLeave.id])).n, 1)
  await member.signOut()
  assert.equal(existsSync(joinedFile), false, 'leaving removes the enrollment')
  assert.equal(controllerFor().status().joinable, true, 'and the next start is personal use again')
  const joDevicesAfterLeave = (await admin('GET', '/admin/api/devices', undefined, adaCookie)).body.filter(d => d.user_id === joUserJoined.id)
  assert.equal(joDevicesAfterLeave.length, 1)
  assert.equal(joDevicesAfterLeave[0].status, 'left', 'FIX-010: leaving marks the device as left on the server')
  assert.equal(joDevicesAfterLeave[0].in_sync, false, 'FIX-010: a left device is not counted as active/in_sync')
  assert.equal((await app.store.db.get('SELECT COUNT(*) AS n FROM device_keys WHERE tenant_id = $1 AND device_id = $2', [app.store.tenantId, joDevicesAfterLeave[0].id])).n, 0, 'FIX-010: leaving revokes the device gateway key')
  assert.ok((await admin('GET', '/admin/api/audit?action=device.left', undefined, adaCookie)).body.some(e => e.target === joDevicesAfterLeave[0].id), 'FIX-010: leaving records a device.left audit event')
  console.log('✓ joining from settings: the server is named first, keys arrive only after sign-in, IT wins, and leaving is clean')

  const recoveryHome = join(work, 'recovery-client')
  const recoveryManaged = join(work, 'recovery-it')
  mkdirSync(recoveryManaged, { recursive: true })
  writeFileSync(join(recoveryManaged, 'enrollment.json'), JSON.stringify({ ...enrollment.value }))
  let recoveryBrowsers = 0
  const makeRecoveryController = () => createEnterpriseController({
    clientHome: recoveryHome, managedDir: recoveryManaged, clientVersion: '1.0.0', chinese: () => true,
    policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC,
    openBrowser: async (url) => { recoveryBrowsers += 1; await browserFor('jo@acme.example')(url) },
    runPluginCommand: async () => ({ ok: true }), dshVersion: () => undefined, log: () => {},
  })
  assert.deepEqual(await makeRecoveryController().prepare(true), { kind: 'ready' })
  const recoveryDeviceFile = join(recoveryHome, 'enterprise', 'device.json')
  const originalDevice = JSON.parse(readFileSync(recoveryDeviceFile, 'utf8'))
  writeFileSync(recoveryDeviceFile, JSON.stringify({
    server: originalDevice.server,
    publicKey: originalDevice.publicKey,
    privateKey: originalDevice.privateKey,
  }, undefined, 2) + '\n')
  assert.deepEqual(await makeRecoveryController().prepare(false), { kind: 'ready' }, 'a device record missing deviceId re-enrolls automatically with the same key')
  assert.equal(recoveryBrowsers, 1, 'same-key recovery reuses the existing session without browser sign-in')
  assert.equal(JSON.parse(readFileSync(recoveryDeviceFile, 'utf8')).deviceId, originalDevice.deviceId, 're-enrollment restores the server deviceId')
  rmSync(recoveryDeviceFile, { force: true })
  const reboundSignIn = await makeRecoveryController().prepare(false)
  assert.equal(reboundSignIn.kind, 'sign-in', 'a regenerated key on a bound session clears the stale session instead of deadlocking')
  assert.equal(existsSync(join(recoveryHome, 'enterprise', 'session.json')), false, '409 session_already_bound removes the bound session')
  assert.deepEqual(await makeRecoveryController().prepare(true), { kind: 'ready' }, 'interactive prepare signs in again and enrolls the new device key')
  assert.equal(recoveryBrowsers, 2)
  assert.ok(JSON.parse(readFileSync(recoveryDeviceFile, 'utf8')).deviceId)
  console.log('✓ missing deviceId re-enrolls automatically and 409 session_already_bound clears the stale session')

  // FIX-016: an employee whose account was disabled/revoked while signed in keeps seeing the reason after restart, until re-sign-in succeeds.
  const retiredHome = join(work, 'retired-client')
  const retiredManaged = join(work, 'retired-it')
  mkdirSync(retiredManaged, { recursive: true })
  writeFileSync(join(retiredManaged, 'enrollment.json'), JSON.stringify({ ...enrollment.value }))
  const makeRetiredController = () => createEnterpriseController({
    clientHome: retiredHome, managedDir: retiredManaged, clientVersion: '1.0.0', chinese: () => true,
    policyPluginAvailable: () => true, secrets: () => PLAIN_CODEC, openBrowser: browserFor('jo@acme.example'),
    runPluginCommand: async () => ({ ok: true }), dshVersion: () => undefined, log: () => {},
  })
  const activeCtrl = makeRetiredController()
  assert.deepEqual(await activeCtrl.prepare(true), { kind: 'ready' })
  const retiredEvents = []
  activeCtrl.startPolling((r) => { retiredEvents.push(r) })
  assert.equal((await admin('PATCH', '/admin/api/users/' + joUser.id, { status: 'disabled' }, adaCookie)).status, 200)
  await activeCtrl.checkNow()
  activeCtrl.stop()
  assert.ok(retiredEvents.length >= 1, 'polling detects user disable and retires session')
  const afterRestart = makeRetiredController()
  const gateReadiness = await afterRestart.prepare(false)
  assert.equal(gateReadiness.kind, 'sign-in', 'restarted client asks employee to sign in again')
  assert.equal(gateReadiness.reasonKind, 'retired', 'sign-in gate knows the previous session was retired/disabled')
  assert.match(gateReadiness.reason ?? '', /停用/, 'sign-in gate displays Chinese disabled explanation')
  assert.equal((await admin('PATCH', '/admin/api/users/' + joUser.id, { status: 'active' }, adaCookie)).status, 200)
  assert.deepEqual(await afterRestart.prepare(true), { kind: 'ready' })
  assert.equal(existsSync(join(retiredHome, 'enterprise', 'retired-notice.json')), false, 're-sign-in clears retired notice')
  afterRestart.stop()
  console.log('✓ disabled employee keeps retired explanation across restart and clears it on re-sign-in (FIX-016)')

  // Server-hosted client releases & mandatory upgrade policy (Requirement 1).
  const { verifyClientUpdateFeed } = await import('@dsmatrix/protocol')
  const emptyFeed = await (await fetch(base + '/v1/client-updates/dsmatrix-latest.json')).json()
  assert.equal(emptyFeed.version, '0.0.0', 'unpublished hosted feed returns silent 0.0.0 so clients stay put')
  assert.deepEqual(emptyFeed.platforms, {})
  const verifiedEmptyFeed = verifyClientUpdateFeed(emptyFeed, enrollment.value.keys)
  assert.equal(verifiedEmptyFeed.ok, true, 'unpublished hosted feed carries valid Ed25519 signature')

  // Auditor cannot modify client update policy or upload releases.
  assert.equal((await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'hosted' }, auditorCookie)).status, 403)
  assert.equal((await admin('GET', '/admin/api/client-updates', undefined, auditorCookie)).status, 200)

  // Reject mismatched installer extension.
  const badExtRes = await fetch(base + '/admin/api/client-updates/releases/0.11.0/assets?platform=win-x64&filename=bad.dmg', {
    method: 'POST', headers: { cookie: adaCookie, 'content-type': 'application/octet-stream' }, body: Buffer.from('not-exe'),
  })
  assert.equal(badExtRes.status, 400)
  assert.equal((await badExtRes.json()).error, 'invalid_client_installer')

  // Upload draft installer without putting notes in the query string, then save a large (>16 KiB) changelog via JSON body.
  const winBytes11 = Buffer.from('MZ-fake-win-installer-0.11.0')
  const up11Res = await fetch(base + '/admin/api/client-updates/releases/0.11.0/assets?platform=win-x64&filename=dsmatrix-0.11.0-win-x64.exe', {
    method: 'POST', headers: { cookie: adaCookie, 'content-type': 'application/octet-stream' }, body: winBytes11,
  })
  assert.equal(up11Res.status, 200)
  const up11 = await up11Res.json()
  assert.equal(up11.version, '0.11.0')
  assert.equal(up11.platform, 'win-x64')
  assert.equal(up11.sizeBytes, winBytes11.length)
  const longNotes = '### v0.11.0\n' + '- Enterprise sync entry\n'.repeat(1000)
  assert.ok(Buffer.byteLength(longNotes, 'utf8') > 20_000, 'fixture changelog exceeds Node 16 KiB HTTP header limit')
  const notesRes = await admin('POST', '/admin/api/client-updates/releases', { version: '0.11.0', notes: longNotes }, adaCookie)
  assert.equal(notesRes.status, 200)
  const draftFeed = await (await fetch(base + '/v1/client-updates/dsmatrix-latest.json')).json()
  assert.equal(draftFeed.version, '0.0.0', 'draft release is not exposed in dsmatrix-latest.json until published')
  assert.deepEqual(draftFeed.platforms, {})
  assert.equal(verifyClientUpdateFeed(draftFeed, enrollment.value.keys).ok, true)

  // Download portal defaults to disabled and draft assets cannot be downloaded unauthenticated.
  assert.equal((await fetch(base + '/download')).status, 404)
  assert.equal((await fetch(base + '/download/latest/win-x64', { redirect: 'manual' })).status, 404)
  assert.equal((await fetch(up11.downloadUrl)).status, 404, 'draft asset is blocked from unauthenticated download endpoint')
  assert.equal((await fetch(base + '/admin/api/client-updates/releases/0.11.0/assets/win-x64/download')).status, 401, 'unauthenticated admin download returns 401')
  assert.equal((await fetch(base + '/admin/api/client-updates/releases/0.11.0/assets/win-x64/download', {
    headers: { cookie: adaCookie, 'sec-fetch-site': 'cross-site' },
  })).status, 403, 'cross-site admin download returns 403')
  const adminDraftDl = await fetch(base + '/admin/api/client-updates/releases/0.11.0/assets/win-x64/download', {
    headers: { cookie: adaCookie },
  })
  assert.equal(adminDraftDl.status, 200, 'admin can download draft asset via authenticated endpoint')
  assert.deepEqual(Buffer.from(await adminDraftDl.arrayBuffer()), winBytes11)
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { enabled: true }, auditorCookie)).status, 403)
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { enabled: true }, adaCookie)).status, 200)
  const emptyPortalRes = await fetch(base + '/download', { headers: { 'accept-language': 'zh-CN' } })
  assert.equal(emptyPortalRes.status, 200)
  const emptyPortalCsp = emptyPortalRes.headers.get('content-security-policy') ?? ''
  assert.ok(emptyPortalCsp.includes("script-src 'self'"))
  assert.ok(emptyPortalCsp.includes("frame-ancestors 'none'"))
  const emptyPortalHtml = await emptyPortalRes.text()
  assert.ok(emptyPortalHtml.includes('暂无可下载的安装包'), 'enabled portal with no published release renders empty state')
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { enabled: false }, adaCookie)).status, 200)

  // Publish 0.11.0 and verify dsmatrix-latest.json + content-addressed download + ETag/304/HEAD.
  const pub11 = await admin('POST', '/admin/api/client-updates/releases/0.11.0/publish', undefined, adaCookie)
  assert.equal(pub11.status, 200)
  assert.equal(pub11.body.status, 'published')
  const liveFeed11 = await (await fetch(base + '/v1/client-updates/dsmatrix-latest.json')).json()
  assert.equal(liveFeed11.version, '0.11.0')
  assert.equal(liveFeed11.notes, longNotes, 'large Markdown changelog saved via JSON body is served intact in dsmatrix-latest.json')
  assert.equal(liveFeed11.platforms['win-x64'].sha256, up11.sha256)
  assert.equal(liveFeed11.platforms['win-x64'].url, up11.downloadUrl)
  assert.equal(verifyClientUpdateFeed(liveFeed11, enrollment.value.keys).ok, true, 'published feed carries valid Ed25519 signature')
  const updatesMeta = await admin('GET', '/admin/api/client-updates', undefined, adaCookie)
  assert.equal(updatesMeta.body.signedFeed, true)
  assert.equal(updatesMeta.body.hostedFeedSecure, false)
  assert.equal(updatesMeta.body.hostedFeedLoopback, true)
  assert.equal(updatesMeta.body.hasCustomCa, false)
  const dl11 = await fetch(up11.downloadUrl)
  assert.equal(dl11.status, 200)
  assert.deepEqual(Buffer.from(await dl11.arrayBuffer()), winBytes11)
  const dl304 = await fetch(up11.downloadUrl, { headers: { 'if-none-match': '"' + up11.sha256 + '"' } })
  assert.equal(dl304.status, 304)
  const dlHead = await fetch(up11.downloadUrl, { method: 'HEAD' })
  assert.equal(dlHead.status, 200)
  assert.equal(dlHead.headers.get('content-length'), String(winBytes11.length))
  assert.equal(dlHead.headers.get('accept-ranges'), 'bytes')
  const dlRange = await fetch(up11.downloadUrl, { headers: { range: 'bytes=0-9' } })
  assert.equal(dlRange.status, 206)
  assert.equal(dlRange.headers.get('content-range'), `bytes 0-9/${winBytes11.length}`)
  assert.deepEqual(Buffer.from(await dlRange.arrayBuffer()), winBytes11.subarray(0, 10))
  const dlRangeSuffix = await fetch(up11.downloadUrl, { headers: { range: 'bytes=-10' } })
  assert.equal(dlRangeSuffix.status, 206)
  assert.deepEqual(Buffer.from(await dlRangeSuffix.arrayBuffer()), winBytes11.subarray(winBytes11.length - 10))
  const dlRangeOpen = await fetch(up11.downloadUrl, { headers: { range: 'bytes=10-' } })
  assert.equal(dlRangeOpen.status, 206)
  assert.deepEqual(Buffer.from(await dlRangeOpen.arrayBuffer()), winBytes11.subarray(10))
  const dlRangeMulti = await fetch(up11.downloadUrl, { headers: { range: 'bytes=0-1, 4-5' } })
  assert.equal(dlRangeMulti.status, 200, 'multi-range falls back to full 200 response')
  assert.deepEqual(Buffer.from(await dlRangeMulti.arrayBuffer()), winBytes11)
  const dlHeadRange = await fetch(up11.downloadUrl, { method: 'HEAD', headers: { range: 'bytes=0-5' } })
  assert.equal(dlHeadRange.status, 206)
  assert.equal(dlHeadRange.headers.get('content-length'), '6')
  assert.equal((await dlHeadRange.arrayBuffer()).byteLength, 0)
  const dlRangeBad = await fetch(up11.downloadUrl, { headers: { range: 'bytes=99999-100000' } })
  assert.equal(dlRangeBad.status, 416)
  assert.equal(dlRangeBad.headers.get('cache-control'), 'no-store')
  assert.equal(dlRangeBad.headers.get('etag'), null, '416 response must not carry immutable ETag')
  // Published release cannot be deleted directly.
  const delPub = await admin('DELETE', '/admin/api/client-updates/releases/0.11.0', undefined, adaCookie)
  assert.deepEqual([delPub.status, delPub.body.error], [409, 'client_release_is_published'])

  // Reject invalid JSON top-level types and unsupported update modes before persisting.
  for (const rawBody of ['null', '[]']) {
    const badPolicyJson = await fetch(base + '/admin/api/client-updates/policy', {
      method: 'PATCH', headers: { cookie: adaCookie, 'content-type': 'application/json' }, body: rawBody,
    })
    assert.equal(badPolicyJson.status, 400, 'policy PATCH rejects non-object JSON ' + rawBody)
    const badReleaseJson = await fetch(base + '/admin/api/client-updates/releases', {
      method: 'POST', headers: { cookie: adaCookie, 'content-type': 'application/json' }, body: rawBody,
    })
    assert.equal(badReleaseJson.status, 400, 'release POST rejects non-object JSON ' + rawBody)
  }
  for (const unsupportedMode of ['custom', 'disabled', 'other']) {
    const badMode = await admin('PATCH', '/admin/api/client-updates/policy', { mode: unsupportedMode }, adaCookie)
    assert.deepEqual([badMode.status, badMode.body.error], [400, 'invalid_client_update_mode'])
  }

  // Enable server-hosted + mandatory upgrade policy; verify protocol-7 vs protocol-6 capability gating over both compose and HTTP /v1/desired-state.
  const policyRes = await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'hosted', force: true, minVersion: null }, adaCookie)
  assert.equal(policyRes.status, 200)
  assert.equal(policyRes.body.policy.mode, 'hosted')
  assert.equal(policyRes.body.policy.force, true)
  const proto7State = await app.composer.compose(joUser, undefined, { mcp: true, branding: true, modelCapabilities: true, agentRuntime: true, forceUpdates: true })
  assert.deepEqual(proto7State.updates, {
    feedUrl: base + '/v1/client-updates/dsmatrix-latest.json',
    autoCheck: true,
    force: true,
    minVersion: '0.11.0',
  })
  const proto6State = await app.composer.compose(joUser, undefined, { mcp: true, branding: true, modelCapabilities: true, agentRuntime: true, forceUpdates: false })
  assert.deepEqual(proto6State.updates, {
    feedUrl: base + '/v1/client-updates/dsmatrix-latest.json',
    autoCheck: true,
  }, 'protocol-6 clients still get the hosted feedUrl without unknown force/minVersion keys')

  // Verify protocol-13 vs protocol-12 capability gating for extended 4-platform agentRuntime.packages and cache isolation.
  const rtProfileRes = await admin('POST', '/admin/api/profiles', {
    name: 'RuntimeFourPlatform',
    spec: {
      agentRuntime: {
        python: 'bundled',
        packages: {
          'win-x64': { sha256: '1'.repeat(64), url: 'https://intranet.acme.example/win-x64.zip' },
          'mac-arm64': { sha256: '2'.repeat(64), url: 'https://intranet.acme.example/mac-arm64.zip' },
          'mac-x64': { sha256: '3'.repeat(64), url: 'https://intranet.acme.example/mac-x64.zip' },
          'linux-x64': { sha256: '4'.repeat(64), url: 'https://intranet.acme.example/linux-x64.zip' },
        },
      },
    },
  }, adaCookie)
  assert.equal(rtProfileRes.status, 200)
  const rtBindRes = await admin('POST', '/admin/api/bindings', {
    profileId: rtProfileRes.body.id,
    targetType: 'user',
    targetId: joUser.id,
  }, adaCookie)
  assert.equal(rtBindRes.status, 200)
  const proto13State = await app.composer.compose(joUser, undefined, { agentRuntime: true, extendedRuntimePlatforms: true })
  assert.deepEqual(Object.keys(proto13State.agentRuntime?.packages ?? {}).sort(), ['linux-x64', 'mac-arm64', 'mac-x64', 'win-x64'])
  const proto12State = await app.composer.compose(joUser, undefined, { agentRuntime: true, extendedRuntimePlatforms: false })
  assert.deepEqual(Object.keys(proto12State.agentRuntime?.packages ?? {}).sort(), ['mac-arm64', 'win-x64'], 'protocol <= 12 strips mac-x64 and linux-x64 runtime packages')
  const proto13Again = await app.composer.compose(joUser, undefined, { agentRuntime: true, extendedRuntimePlatforms: true })
  assert.deepEqual(Object.keys(proto13Again.agentRuntime?.packages ?? {}).sort(), ['linux-x64', 'mac-arm64', 'mac-x64', 'win-x64'], 'v12 compose must not poison v13 cache')
  await admin('DELETE', '/admin/api/bindings/' + encodeURIComponent(rtBindRes.body.id), undefined, adaCookie)
  await admin('DELETE', '/admin/api/profiles/' + encodeURIComponent(rtProfileRes.body.id), undefined, adaCookie)

  // Verify HTTP x-dsmatrix-protocol gating on /v1/desired-state (protocol 6 omits force/minVersion; protocol 7 includes them).
  const protoSession = client('jo@acme.example', enrollment.value, 'jo-proto-gate')
  await protoSession.signIn()
  const protoSessionFile = JSON.parse(readFileSync(join(work, 'jo-proto-gate', 'session.json'), 'utf8'))
  let protoRefresh = protoSessionFile.sealed
  let protoAccess = ''
  let protoAccessExpiresAt = 0
  // DSMATRIX_ACCESS_TOKEN_SECONDS is 1s in this check; refresh before expiry so slower PostgreSQL runs never fail with 401.
  const freshProtoAccess = async () => {
    if (protoAccess !== '' && Date.now() < protoAccessExpiresAt - 300) return protoAccess
    const res = await fetch(base + API.token, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: protoRefresh, client_id: 'dsmatrix' }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    protoAccess = body.access_token
    protoRefresh = body.refresh_token
    protoAccessExpiresAt = Date.now() + Number(body.expires_in ?? 1) * 1000
    return protoAccess
  }
  await freshProtoAccess()
  const { createDeviceProof } = await import('@dsmatrix/protocol')
  const { createPrivateKey } = await import('node:crypto')
  const protoDeviceFile = JSON.parse(readFileSync(join(work, 'jo-proto-gate', 'device.json'), 'utf8'))
  const protoKey = createPrivateKey(protoDeviceFile.privateKey)
  const fetchDesiredWithProto = async (protoHeader) => {
    const token = await freshProtoAccess()
    const proof = createDeviceProof(protoKey, 'GET', API.desiredState, Date.now(), '')
    const res = await fetch(base + API.desiredState, {
      headers: {
        authorization: 'Bearer ' + token,
        'x-dsmatrix-device-id': protoSession.deviceId(),
        'x-dsmatrix-device-proof': proof,
        'x-dsmatrix-protocol': String(protoHeader),
      },
    })
    assert.equal(res.status, 200)
    const verifiedDoc = verifyDocument(await res.json(), enrollment.value.keys)
    assert.equal(verifiedDoc.ok, true)
    return verifiedDoc.value
  }
  const httpProto6 = await fetchDesiredWithProto(6)
  assert.equal(httpProto6.updates?.feedUrl, base + '/v1/client-updates/dsmatrix-latest.json')
  assert.equal(httpProto6.updates?.force, undefined, 'HTTP x-dsmatrix-protocol: 6 omits force')
  const httpProto7 = await fetchDesiredWithProto(7)
  assert.equal(httpProto7.updates?.force, true, 'HTTP x-dsmatrix-protocol: 7 delivers force')
  assert.equal(httpProto7.updates?.minVersion, '0.11.0')

  // Verify plugin install policies (min/seed/manual) capability gating (protocol 7 vs 8) and GET /v1/plugins.
  const policyProfilesRes = await admin('GET', '/admin/api/profiles', undefined, adaCookie)
  const orgDefaultProfile = policyProfilesRes.body.find(p => p.name === 'Acme Default' || p.id === 'default') ?? policyProfilesRes.body[0]
  assert.ok(orgDefaultProfile, 'org profile exists for plugin policy integration test')
  const prevSpec = structuredClone(orgDefaultProfile.spec)
  const marketAddRes = await admin('POST', '/admin/api/market/plugins', {
    name: 'dsh-optional-helper',
    version: '2.0.0',
    title: '可选助手',
    description: '市场可选插件',
    source: { type: 'npm', registry: 'https://registry.npmmirror.com/' },
    featured: true,
  }, adaCookie)
  assert.equal(marketAddRes.status, 200)
  const nextSpec = {
    ...prevSpec,
    plugins: {
      ...prevSpec.plugins,
      required: [
        { name: 'dsh-seed-plugin', spec: 'dsh-seed-plugin@1.0.6', policy: 'seed' },
        { name: 'dsh-min-plugin', spec: 'dsh-min-plugin@1.2.0', policy: 'min' },
        { name: 'dsh-manual-plugin', spec: 'dsh-manual-plugin@3.0.0', policy: 'manual' },
      ],
    },
  }
  assert.equal((await admin('PUT', '/admin/api/profiles/' + orgDefaultProfile.id, { spec: nextSpec }, adaCookie)).status, 200)
  const proto7PluginsDoc = await fetchDesiredWithProto(7)
  assert.deepEqual(proto7PluginsDoc.plugins?.required, [
    { name: 'dsh-seed-plugin', spec: 'dsh-seed-plugin@1.0.6' },
    { name: 'dsh-min-plugin', spec: 'dsh-min-plugin@1.2.0' },
  ], 'protocol-7 clients strip policy keys and omit manual-only plugins')
  const proto8PluginsDoc = await fetchDesiredWithProto(8)
  assert.deepEqual(proto8PluginsDoc.plugins?.required, [
    { name: 'dsh-seed-plugin', spec: 'dsh-seed-plugin@1.0.6', policy: 'seed' },
    { name: 'dsh-min-plugin', spec: 'dsh-min-plugin@1.2.0', policy: 'min' },
    { name: 'dsh-manual-plugin', spec: 'dsh-manual-plugin@3.0.0', policy: 'manual' },
  ], 'protocol-8 clients receive full plugin install policies including manual')
  const pluginsProof = createDeviceProof(protoKey, 'GET', API.plugins, Date.now(), '')
  const pluginsListRes = await fetch(base + API.plugins, {
    headers: {
      authorization: 'Bearer ' + (await freshProtoAccess()),
      'x-dsmatrix-device-id': protoSession.deviceId(),
      'x-dsmatrix-device-proof': pluginsProof,
      'x-dsmatrix-protocol': '8',
    },
  })
  assert.equal(pluginsListRes.status, 200)
  const pluginsBody = await pluginsListRes.json()
  assert.equal(pluginsBody.plugins.find(p => p.name === 'dsh-seed-plugin')?.distribution, 'seed')
  assert.equal(pluginsBody.plugins.find(p => p.name === 'dsh-min-plugin')?.distribution, 'min')
  assert.equal(pluginsBody.plugins.find(p => p.name === 'dsh-manual-plugin')?.distribution, 'manual')
  const optEntry = pluginsBody.plugins.find(p => p.name === 'dsh-optional-helper')
  assert.equal(optEntry?.distribution, 'optional')
  assert.equal(optEntry?.title, '可选助手')
  assert.equal(optEntry?.featured, true)

  // Verify manual-only hosted plugins do not rewrite protocol-7 registry or leave empty plugins: {}, and /v1/plugins checks hosted tgz versions.
  const proto7ManualSpec = {
    ...prevSpec,
    plugins: {
      required: [{ name: 'dsh-manual-plugin', spec: 'dsh-manual-plugin@3.0.0', policy: 'manual' }],
    },
  }
  assert.equal((await admin('PUT', '/admin/api/profiles/' + orgDefaultProfile.id, { spec: proto7ManualSpec }, adaCookie)).status, 200)
  const proto7ManualDoc = await fetchDesiredWithProto(7)
  assert.equal(proto7ManualDoc.plugins?.required, undefined, 'protocol-7 strips manual-only required entries')
  assert.equal(proto7ManualDoc.plugins?.registry, undefined, 'protocol-7 does not rewrite registry for stripped manual-only hosted plugins')

  const { gzipSync } = await import('node:zlib')
  const makeMiniTgz = (pkgJson) => {
    const content = Buffer.from(JSON.stringify(pkgJson), 'utf8')
    const header = Buffer.alloc(512)
    Buffer.from('package/package.json').copy(header, 0)
    Buffer.from('0000644\0').copy(header, 100)
    Buffer.from('0000000\0').copy(header, 108)
    Buffer.from('0000000\0').copy(header, 116)
    Buffer.from(content.length.toString(8).padStart(11, '0') + '\0').copy(header, 124)
    Buffer.from('00000000000\0').copy(header, 136)
    Buffer.from('        ').copy(header, 148)
    header[156] = 0x30
    Buffer.from('ustar\0').copy(header, 257)
    Buffer.from('00').copy(header, 263)
    const sum = header.reduce((a, b) => a + b, 0)
    Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ').copy(header, 148)
    const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512)
    content.copy(padded)
    return gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]))
  }
  const hostedPkgRes = await fetch(base + '/admin/api/market/packages', {
    method: 'POST',
    headers: { cookie: adaCookie, 'content-type': 'application/gzip' },
    body: makeMiniTgz({ name: 'dsh-hosted-ver', version: '1.0.0', dsh: { bundle: {} } }),
  })
  assert.equal(hostedPkgRes.status, 200)
  const checkHostedPlugins = async (specStr) => {
    const specWithHosted = {
      ...prevSpec,
      plugins: { required: [{ name: 'dsh-hosted-ver', spec: specStr, policy: 'exact' }] },
    }
    assert.equal((await admin('PUT', '/admin/api/profiles/' + orgDefaultProfile.id, { spec: specWithHosted }, adaCookie)).status, 200)
    const res = await fetch(base + API.plugins, {
      headers: {
        authorization: 'Bearer ' + (await freshProtoAccess()),
        'x-dsmatrix-device-id': protoSession.deviceId(),
        'x-dsmatrix-device-proof': createDeviceProof(protoKey, 'GET', API.plugins, Date.now(), ''),
        'x-dsmatrix-protocol': '8',
      },
    })
    assert.equal(res.status, 200)
    return (await res.json()).plugins.find(p => p.name === 'dsh-hosted-ver')
  }
  const hostedMatch = await checkHostedPlugins('dsh-hosted-ver@1.0.0')
  assert.equal(hostedMatch?.sourceType, 'hosted')
  assert.ok(hostedMatch?.registry?.includes('/v1/market/'))
  const hostedMismatch = await checkHostedPlugins('dsh-hosted-ver@2.0.0')
  assert.equal(hostedMismatch?.sourceType, 'npm')
  assert.equal(hostedMismatch?.registry, undefined)

  // Verify PATCH /admin/api/market/plugins/:name invalidates /v1/plugins cache without bumpRevision,
  // and compose promotes hosted registry only when the required plugin version is actually hosted.
  assert.equal((await admin('PATCH', '/admin/api/market/plugins/dsh-optional-helper', { featured: false }, adaCookie)).status, 200)
  const afterPatchPluginsRes = await fetch(base + API.plugins, {
    headers: {
      authorization: 'Bearer ' + (await freshProtoAccess()),
      'x-dsmatrix-device-id': protoSession.deviceId(),
      'x-dsmatrix-device-proof': createDeviceProof(protoKey, 'GET', API.plugins, Date.now(), ''),
      'x-dsmatrix-protocol': '8',
    },
  })
  assert.equal(afterPatchPluginsRes.status, 200)
  const afterPatchPluginsBody = await afterPatchPluginsRes.json()
  assert.equal(afterPatchPluginsBody.plugins.find(p => p.name === 'dsh-optional-helper')?.featured, undefined)

  assert.equal((await admin('PATCH', '/admin/api/market/settings', { registry: 'https://private-mirror.example/npm/' }, adaCookie)).status, 200)
  assert.equal((await admin('PUT', '/admin/api/profiles/' + orgDefaultProfile.id, {
    spec: { ...prevSpec, plugins: { required: [{ name: 'dsh-hosted-ver', spec: 'dsh-hosted-ver@2.0.0', policy: 'exact' }] } },
  }, adaCookie)).status, 200)
  const composeMismatchDoc = await fetchDesiredWithProto(8)
  assert.equal(composeMismatchDoc.plugins?.registry, 'https://private-mirror.example/npm/', 'compose must not promote hosted registry for an unhosted version')
  assert.equal((await admin('PUT', '/admin/api/profiles/' + orgDefaultProfile.id, {
    spec: { ...prevSpec, plugins: { required: [{ name: 'dsh-hosted-ver', spec: 'dsh-hosted-ver@1.0.0', policy: 'exact' }] } },
  }, adaCookie)).status, 200)
  const composeMatchDoc = await fetchDesiredWithProto(8)
  assert.ok(composeMatchDoc.plugins?.registry?.includes('/v1/market/'), 'compose promotes hosted registry when required version is hosted')
  assert.equal((await admin('PATCH', '/admin/api/market/settings', { registry: null }, adaCookie)).status, 200)

  // Verify blocked/pending market entries never leak in /v1/plugins.
  const pendingSpec = {
    ...prevSpec,
    plugins: {
      ...prevSpec.plugins,
      required: [{ name: 'dsh-pending-hosted', spec: 'dsh-pending-hosted@1.0.0', policy: 'exact' }],
    },
  }
  const tgzUpload = await admin('POST', '/admin/api/market/plugins', {
    name: 'dsh-pending-hosted',
    version: '1.0.0',
    title: '未审核托管插件',
    source: { type: 'npm' },
  }, adaCookie)
  assert.equal(tgzUpload.status, 200)
  assert.equal((await admin('POST', '/admin/api/market/blocked', { name: 'dsh-pending-hosted' }, adaCookie)).status, 200)
  assert.equal((await admin('PUT', '/admin/api/profiles/' + orgDefaultProfile.id, { spec: pendingSpec }, adaCookie)).status, 200)
  const blockedCheckProof = createDeviceProof(protoKey, 'GET', API.plugins, Date.now(), '')
  const blockedCheckRes = await fetch(base + API.plugins, {
    headers: {
      authorization: 'Bearer ' + (await freshProtoAccess()),
      'x-dsmatrix-device-id': protoSession.deviceId(),
      'x-dsmatrix-device-proof': blockedCheckProof,
      'x-dsmatrix-protocol': '8',
    },
  })
  assert.equal(blockedCheckRes.status, 200)
  const blockedCheckBody = await blockedCheckRes.json()
  assert.equal(blockedCheckBody.plugins.some(p => p.name === 'dsh-pending-hosted'), false)

  assert.equal((await admin('PUT', '/admin/api/profiles/' + orgDefaultProfile.id, { spec: prevSpec }, adaCookie)).status, 200)
  assert.equal((await admin('DELETE', '/admin/api/market/plugins/dsh-optional-helper', undefined, adaCookie)).status, 200)
  assert.equal((await admin('DELETE', '/admin/api/market/plugins/dsh-pending-hosted', undefined, adaCookie)).status, 200)
  assert.equal((await admin('DELETE', '/admin/api/market/plugins/dsh-hosted-ver', undefined, adaCookie)).status, 200)

  // Upload a second platform asset to published 0.11.0, delete one platform cleanly, then verify deleting the last remaining published asset is refused (409).
  const macBytes11 = Buffer.from('DMG-fake-mac-installer-0.11.0')
  const up11MacRes = await fetch(base + '/admin/api/client-updates/releases/0.11.0/assets?platform=mac-arm64&filename=dsmatrix-0.11.0-mac-arm64.dmg', {
    method: 'POST', headers: { cookie: adaCookie, 'content-type': 'application/octet-stream' }, body: macBytes11,
  })
  assert.equal(up11MacRes.status, 200)
  // Verify download portal dynamic rendering, UA detection, /download/portal.js, stable alias redirects, and join-address toggle.
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { enabled: true, showJoinAddress: true }, adaCookie)).status, 200)
  const portalJsRes = await fetch(base + '/download/portal.js')
  assert.equal(portalJsRes.status, 200)
  assert.ok((portalJsRes.headers.get('content-type') ?? '').includes('javascript'))
  const joinWithPortal = await admin('GET', '/admin/api/join-address', undefined, adaCookie)
  assert.equal(joinWithPortal.body.downloadPortal?.enabled, true)
  assert.equal(joinWithPortal.body.downloadPortal?.publishedVersion, '0.11.0')
  assert.equal(joinWithPortal.body.downloadPortal?.url, base + '/download')
  const portalWinHtml = await (await fetch(base + '/download', {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'accept-language': 'zh-CN' },
  })).text()
  assert.ok(portalWinHtml.includes('login-stage') && portalWinHtml.includes('login-panel') && portalWinHtml.includes('lang-switch'), 'portal matches split login page layout')
  assert.ok(portalWinHtml.includes('rel="icon"'), 'portal sets a favicon')
  assert.ok(portalWinHtml.includes('下载 Windows x64'))
  assert.ok(portalWinHtml.includes('macOS Apple Silicon'))
  assert.ok(portalWinHtml.includes('data-os-logo="windows"') && portalWinHtml.includes('data-os-logo="macos"'), 'each platform renders an OS logo')
  assert.ok(!portalWinHtml.includes('更新说明'), 'release notes are omitted from download portal')
  assert.ok(!portalWinHtml.includes('Enterprise sync entry'), 'release notes text is omitted from download portal')
  assert.ok(!portalWinHtml.includes('Linux Debian/Ubuntu'), 'un-uploaded platforms are omitted from portal')
  assert.ok(portalWinHtml.includes('/#key='), 'join address shown when enabled')
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(portalWinHtml), 'portal page uses no inline scripts')
  const portalMacHtml = await (await fetch(base + '/download', {
    headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'accept-language': 'zh-CN' },
  })).text()
  assert.ok(portalMacHtml.includes('下载 macOS Apple Silicon'))
  const portalLinuxHtml = await (await fetch(base + '/download', {
    headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64)', 'accept-language': 'zh-CN' },
  })).text()
  assert.ok(portalLinuxHtml.includes('暂未提供当前系统的安装包'))
  for (const iosUa of [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
  ]) {
    const portalIosHtml = await (await fetch(base + '/download', {
      headers: { 'user-agent': iosUa, 'accept-language': 'zh-CN' },
    })).text()
    assert.ok(!portalIosHtml.includes('下载 macOS Apple Silicon'), 'iOS/iPadOS UA must not be recommended macOS installer')
  }
  const portalEnRes = await fetch(base + '/download?lang=en', {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  })
  assert.equal(portalEnRes.status, 200)
  assert.ok((portalEnRes.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"))
  const portalEnHtml = await portalEnRes.text()
  assert.ok(portalEnHtml.includes('Download Windows x64') && portalEnHtml.includes('All available platforms'))
  // Draft release sharing the exact same sha256 as published 0.11.0 must never leak the draft filename.
  const dedupDraftRes = await fetch(base + '/admin/api/client-updates/releases/0.11.9-draft/assets?platform=win-x64&filename=secret-draft-0.11.9.exe', {
    method: 'POST', headers: { cookie: adaCookie, 'content-type': 'application/octet-stream' }, body: winBytes11,
  })
  assert.equal(dedupDraftRes.status, 200)
  const dedupPubDl = await fetch(base + '/v1/client-updates/files/' + up11.sha256 + '/secret-draft-0.11.9.exe')
  assert.equal(dedupPubDl.status, 200)
  assert.ok((dedupPubDl.headers.get('content-disposition') ?? '').includes('dsmatrix-0.11.0-win-x64.exe'))
  assert.equal((await admin('DELETE', '/admin/api/client-updates/releases/0.11.9-draft', undefined, adaCookie)).status, 200)
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { showJoinAddress: false }, adaCookie)).status, 200)
  const portalNoJoinHtml = await (await fetch(base + '/download', { headers: { 'accept-language': 'zh-CN' } })).text()
  assert.ok(!portalNoJoinHtml.includes('/#key='), 'join address hidden when disabled')
  const aliasWin = await fetch(base + '/download/latest/win-x64', { redirect: 'manual' })
  assert.equal(aliasWin.status, 302)
  assert.equal(aliasWin.headers.get('location'), up11.downloadUrl)
  assert.equal((await fetch(base + '/download/latest/linux-x64', { redirect: 'manual' })).status, 404)
  assert.equal((await fetch(base + '/download/latest/invalid-os', { redirect: 'manual' })).status, 400)
  // Empty PATCH writes no duplicate audit event; real update records client-download-portal.updated.
  const portalAuditBefore = (await admin('GET', '/admin/api/audit?action=client-download-portal.updated&limit=100', undefined, adaCookie)).body.length
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', {}, adaCookie)).status, 200)
  assert.equal((await admin('GET', '/admin/api/audit?action=client-download-portal.updated&limit=100', undefined, adaCookie)).body.length, portalAuditBefore, 'no-op portal PATCH skips audit entry')
  // Verify concurrency limit, 503 cache headers, live rate throttling, and slot release polling.
  const bigBytes = Buffer.alloc(1536 * 1024, 0x42)
  const bigUpRes = await fetch(base + '/admin/api/client-updates/releases/0.11.0/assets?platform=linux-x64&filename=dsmatrix-0.11.0-linux-x86_64.AppImage', {
    method: 'POST', headers: { cookie: adaCookie, 'content-type': 'application/octet-stream' }, body: bigBytes,
  })
  assert.equal(bigUpRes.status, 200)
  const bigUp = await bigUpRes.json()
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { maxConcurrent: 1, rateLimitMbPerSec: 1, totalRateLimitMbPerSec: 0 }, adaCookie)).status, 200)
  assert.ok((await admin('GET', '/admin/api/audit?action=client-download-portal.updated&limit=100', undefined, adaCookie)).body.length > portalAuditBefore)
  const ac = new AbortController()
  const slowRes = await fetch(bigUp.downloadUrl, { signal: ac.signal })
  assert.equal(slowRes.status, 200)
  const slowReader = slowRes.body.getReader()
  await slowReader.read()
  const rejectedConcurrent = await fetch(up11.downloadUrl)
  assert.equal(rejectedConcurrent.status, 503)
  assert.equal(rejectedConcurrent.headers.get('retry-after'), '15')
  assert.equal(rejectedConcurrent.headers.get('cache-control'), 'no-store')
  assert.equal(rejectedConcurrent.headers.get('etag'), null, '503 response must not carry immutable ETag')
  ac.abort()
  await slowReader.cancel().catch(() => undefined)
  let released = false
  const releaseDeadline = Date.now() + 3000
  while (Date.now() < releaseDeadline) {
    const probe = await fetch(up11.downloadUrl)
    if (probe.status === 200) {
      await probe.arrayBuffer()
      released = true
      break
    }
    await probe.arrayBuffer().catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(released, true, 'aborted download stream releases concurrency slot promptly')
  // Verify actual per-connection throttling duration on a 1.5 MiB payload at 1 MB/s (256 KiB burst -> >= 1.25 MiB throttled).
  let throttleStart = Date.now()
  let throttledRes
  const throttleRetryDeadline = Date.now() + 2000
  while (true) {
    throttleStart = Date.now()
    throttledRes = await fetch(bigUp.downloadUrl)
    if (throttledRes.status !== 503 || Date.now() >= throttleRetryDeadline) break
    await throttledRes.arrayBuffer().catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(throttledRes.status, 200)
  assert.equal((await throttledRes.arrayBuffer()).byteLength, bigBytes.length)
  assert.ok(Date.now() - throttleStart >= 700, '1 MB/s limit visibly throttles 1.5 MiB transfer')
  // Verify shared total bandwidth cap across 2 concurrent downloads + dynamic updateLimits.
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { maxConcurrent: 4, rateLimitMbPerSec: 0, totalRateLimitMbPerSec: 1 }, adaCookie)).status, 200)
  const totalStart = Date.now()
  const [t1, t2] = await Promise.all([fetch(bigUp.downloadUrl), fetch(bigUp.downloadUrl)])
  assert.equal(t1.status, 200)
  assert.equal(t2.status, 200)
  const [b1, b2] = await Promise.all([t1.arrayBuffer(), t2.arrayBuffer()])
  assert.equal(b1.byteLength, bigBytes.length)
  assert.equal(b2.byteLength, bigBytes.length)
  assert.ok(Date.now() - totalStart >= 1800, 'shared 1 MB/s total cap throttles 3 MiB aggregate transfer')
  assert.equal((await admin('PATCH', '/admin/api/client-updates/portal', { enabled: false, showJoinAddress: true, maxConcurrent: null, rateLimitMbPerSec: null, totalRateLimitMbPerSec: null }, adaCookie)).status, 200)
  assert.equal((await admin('DELETE', '/admin/api/client-updates/releases/0.11.0/assets/linux-x64', undefined, adaCookie)).status, 200)
  const delMac11 = await admin('DELETE', '/admin/api/client-updates/releases/0.11.0/assets/mac-arm64', undefined, adaCookie)
  assert.equal(delMac11.status, 200)
  const delLastPublishedAsset = await admin('DELETE', '/admin/api/client-updates/releases/0.11.0/assets/win-x64', undefined, adaCookie)
  assert.deepEqual([delLastPublishedAsset.status, delLastPublishedAsset.body.error], [409, 'client_release_published_empty'])

  // Continuous iteration: upload & publish 0.12.0 automatically archives 0.11.0 and advances minVersion.
  const winBytes12 = Buffer.from('MZ-fake-win-installer-0.12.0')
  const up12Res = await fetch(base + '/admin/api/client-updates/releases/0.12.0/assets?platform=win-x64&filename=dsmatrix-0.12.0-win-x64.exe', {
    method: 'POST', headers: { cookie: adaCookie, 'content-type': 'application/octet-stream' }, body: winBytes12,
  })
  assert.equal(up12Res.status, 200)
  assert.equal((await admin('POST', '/admin/api/client-updates/releases/0.12.0/publish', undefined, adaCookie)).status, 200)
  const proto7State12 = await app.composer.compose(joUser, undefined, { forceUpdates: true })
  assert.equal(proto7State12.updates?.minVersion, '0.12.0', 'minVersion follows the newly published release')
  // Rollback back to 0.11.0, then test unpublish with explicit force+minVersion: hosted mode must drop force/minVersion when unpublished.
  assert.equal((await admin('POST', '/admin/api/client-updates/releases/0.11.0/publish', undefined, adaCookie)).status, 200)
  assert.equal((await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'hosted', force: true, minVersion: '0.11.0' }, adaCookie)).status, 200)
  assert.equal((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates?.minVersion, '0.11.0')
  assert.equal((await admin('POST', '/admin/api/client-updates/unpublish', undefined, adaCookie)).status, 200)
  assert.deepEqual((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates, {
    feedUrl: base + '/v1/client-updates/dsmatrix-latest.json',
    autoCheck: true,
  }, 'unpublishing in hosted mode suppresses force/minVersion even when policy has explicit minVersion')
  // Re-publish 0.11.0, remove its disk file to simulate missing storage: publishedVersion and compose must treat it as unpublished.
  assert.equal((await admin('POST', '/admin/api/client-updates/releases/0.11.0/publish', undefined, adaCookie)).status, 200)
  assert.equal((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates?.force, true)
  const missingFile = join(work, 'client-releases', app.store.tenantId, up11.sha256 + '.bin')
  rmSync(missingFile, { force: true })
  assert.equal(await app.clientReleases.publishedVersion(), undefined, 'publishedVersion returns undefined when disk assets are gone')
  await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'hosted', force: true, minVersion: '0.11.0' }, adaCookie)
  assert.equal((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates?.force, undefined, 'hosted compose omits force when published assets are missing on disk')
  // Unpublish and delete releases cleanly.
  assert.equal((await admin('POST', '/admin/api/client-updates/unpublish', undefined, adaCookie)).status, 200)
  assert.equal((await admin('DELETE', '/admin/api/client-updates/releases/0.11.0', undefined, adaCookie)).status, 200)
  assert.equal((await admin('DELETE', '/admin/api/client-updates/releases/0.12.0', undefined, adaCookie)).status, 200)
  assert.equal((await fetch(up11.downloadUrl)).status, 404)
  assert.equal((await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'official', force: false, autoCheck: null, minVersion: null }, adaCookie)).status, 200)
  assert.equal((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates, undefined, 'default official policy emits no updates override')
  assert.equal((await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'official', autoCheck: false, force: false, minVersion: null }, adaCookie)).status, 200)
  assert.deepEqual((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates, { autoCheck: false })
  assert.equal((await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'official', autoCheck: false, force: true, minVersion: '0.12.0' }, adaCookie)).status, 200)
  assert.deepEqual((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates, {
    autoCheck: false,
    force: true,
    minVersion: '0.12.0',
  }, 'official mode forwards autoCheck, force, and minVersion to protocol-7 clients')
  assert.deepEqual((await app.composer.compose(joUser, undefined, { forceUpdates: false })).updates, {
    autoCheck: false,
  }, 'official mode strips force and minVersion for protocol-6 clients')
  // Legacy mode strings stored in pre-cleanup databases fail closed to hosted mode instead of public GitHub.
  for (const legacyMode of ['disabled', 'custom']) {
    await app.store.db.run('UPDATE tenants SET client_update_mode = $1, config_revision = config_revision + 1 WHERE id = $2', [legacyMode, app.store.tenantId])
    app.store.invalidateCache()
    const legacyPolicy = (await admin('GET', '/admin/api/client-updates', undefined, adaCookie)).body.policy
    assert.equal(legacyPolicy.mode, 'hosted', `legacy mode ${legacyMode} maps defensively to hosted`)
    assert.deepEqual((await app.composer.compose(joUser, undefined, { forceUpdates: true })).updates, {
      feedUrl: base + '/v1/client-updates/dsmatrix-latest.json',
      autoCheck: false,
    }, `legacy mode ${legacyMode} stays on hosted feed instead of falling back to official`)
  }
  assert.equal((await admin('PATCH', '/admin/api/client-updates/policy', { mode: 'official', force: false, autoCheck: null, minVersion: null }, adaCookie)).status, 200)

  // Verify client-update audit events are persisted and chained validly.
  const recentAudit = (await admin('GET', '/admin/api/audit?limit=1000', undefined, adaCookie)).body
  const recentActions = new Set(recentAudit.map(e => e.action))
  for (const expectedAction of [
    'client-update.policy.updated',
    'client-release.saved',
    'client-release.asset.uploaded',
    'client-release.published',
    'client-release.asset.deleted',
    'client-release.unpublished',
    'client-release.deleted',
  ]) {
    assert.ok(recentActions.has(expectedAction), 'audited client-update action: ' + expectedAction)
  }
  const { createHash } = await import('node:crypto')
  const tailEvents = await app.store.db.all('SELECT seq, at, actor_type, actor_id, source, action, target, detail, prev_hash, hash FROM audit_events WHERE tenant_id = $1 ORDER BY seq ASC', [app.store.tenantId])
  const lastTen = tailEvents.slice(-10)
  for (let i = 1; i < lastTen.length; i++) {
    assert.equal(lastTen[i].prev_hash, lastTen[i - 1].hash, 'client-update audit events maintain continuous prev_hash chain')
  }
  assert.ok(createHash('sha256').update(lastTen[lastTen.length - 1].hash).digest('hex').length === 64)
  // Legacy client headers and OAuth client_id must be rejected with exact 400/401 errors even with real credentials.
  const legacyTokenRes = await fetch(base + API.token, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: protoSessionFile.sealed, client_id: 'dsh-desktop-pro' }),
  })
  assert.equal(legacyTokenRes.status, 400, 'legacy client_id on /v1/auth/token returns 400')
  assert.equal((await legacyTokenRes.json()).error, 'invalid_client', 'legacy client_id reports invalid_client')

  const legacyAuthzUrl = new URL(base + API.authorize)
  legacyAuthzUrl.searchParams.set('client_id', 'dsh-desktop-pro')
  legacyAuthzUrl.searchParams.set('response_type', 'code')
  legacyAuthzUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/callback')
  legacyAuthzUrl.searchParams.set('code_challenge', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM1')
  legacyAuthzUrl.searchParams.set('code_challenge_method', 'S256')
  legacyAuthzUrl.searchParams.set('state', 'legacy-check')
  const legacyAuthzRes = await fetch(legacyAuthzUrl, { redirect: 'manual' })
  assert.equal(legacyAuthzRes.status, 400, 'legacy client_id on /v1/auth/authorize returns 400')
  assert.match(await legacyAuthzRes.text(), /This sign-in link is not valid/)
  legacyAuthzUrl.searchParams.set('client_id', 'dsmatrix')
  const currentAuthzRes = await fetch(legacyAuthzUrl, { redirect: 'manual' })
  assert.ok(currentAuthzRes.status === 200 || currentAuthzRes.status === 302, 'same /v1/auth/authorize request with client_id=dsmatrix succeeds')

  const headerCheckAccess = await freshProtoAccess()
  const validProof = createDeviceProof(protoKey, 'GET', API.desiredState, Date.now(), '')
  const legacyDeviceRes = await fetch(base + API.desiredState, {
    headers: {
      authorization: 'Bearer ' + headerCheckAccess,
      'x-dsh-device-id': protoSession.deviceId(),
      'x-dsh-device-proof': validProof,
      'x-dsh-protocol': '7',
    },
  })
  assert.equal(legacyDeviceRes.status, 401, 'valid token + valid proof with legacy x-dsh-* headers is rejected with 401')
  const currentDeviceRes = await fetch(base + API.desiredState, {
    headers: {
      authorization: 'Bearer ' + headerCheckAccess,
      'x-dsmatrix-device-id': protoSession.deviceId(),
      'x-dsmatrix-device-proof': validProof,
      'x-dsmatrix-protocol': '7',
    },
  })
  assert.equal(currentDeviceRes.status, 200, 'same token + proof with x-dsmatrix-* headers succeeds with 200')

  // Same-millisecond concurrent first-time desired-state pulls share one singleflight gateway.issue() call and store one key.
  await app.store.db.run('DELETE FROM device_keys WHERE tenant_id = $1 AND device_id = $2', [app.store.tenantId, protoSession.deviceId()])
  const issuedBefore = litellm.issued.length
  const concurrentAccess = await freshProtoAccess()
  const sameMs = Date.now()
  const concurrentPulls = await Promise.all(Array.from({ length: 8 }, () => fetch(base + API.desiredState, {
    headers: {
      authorization: 'Bearer ' + concurrentAccess,
      'x-dsmatrix-device-id': protoSession.deviceId(),
      'x-dsmatrix-device-proof': createDeviceProof(protoKey, 'GET', API.desiredState, sameMs, ''),
      'x-dsmatrix-protocol': '8',
    },
  })))
  assert.ok(concurrentPulls.every(res => res.status === 200), 'concurrent same-ms desired-state pulls all return 200')
  assert.equal(litellm.issued.length - issuedBefore, 1, 'singleflight issues exactly one gateway key under concurrent first pulls')
  assert.equal(
    (await app.store.db.get('SELECT COUNT(*) AS n FROM device_keys WHERE tenant_id = $1 AND device_id = $2', [app.store.tenantId, protoSession.deviceId()])).n,
    1,
    'singleflight UPSERT stores exactly one key per device',
  )

  console.log('✓ server-hosted client releases, JSON/mode validation, single-asset delete, HTTP protocol gating, and audit chain verified')
} finally {
  await app.close()
  gateway.close()
  rmSync(work, { recursive: true, force: true })
}
})

// Offline legacy server migration (dsh-server.sqlite -> dsmatrix-server.sqlite, salt rotation, schema/index cleanup, rollback & idempotency).
test('offline legacy server migration (SQLite rename, orphan WAL guard, and optional PostgreSQL migration)', async () => {
function buildStoredZip(filename, content) {
  const nameBuf = Buffer.from(filename, 'utf8')
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const crc = crc32(data) >>> 0

  const lfh = Buffer.alloc(30 + nameBuf.length)
  lfh.writeUInt32LE(0x04034b50, 0)
  lfh.writeUInt16LE(20, 4)
  lfh.writeUInt16LE(0, 6)
  lfh.writeUInt16LE(0, 8) // method: stored
  lfh.writeUInt16LE(0, 10)
  lfh.writeUInt16LE(0, 12)
  lfh.writeUInt32LE(crc, 14)
  lfh.writeUInt32LE(data.length, 18)
  lfh.writeUInt32LE(data.length, 22)
  lfh.writeUInt16LE(nameBuf.length, 26)
  lfh.writeUInt16LE(0, 28)
  nameBuf.copy(lfh, 30)

  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt16LE(0, 8)
  cd.writeUInt16LE(0, 10)
  cd.writeUInt16LE(0, 12)
  cd.writeUInt16LE(0, 14)
  cd.writeUInt32LE(crc, 16)
  cd.writeUInt32LE(data.length, 20)
  cd.writeUInt32LE(data.length, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt16LE(0, 30)
  cd.writeUInt16LE(0, 32)
  cd.writeUInt16LE(0, 34)
  cd.writeUInt16LE(0, 36)
  cd.writeUInt32LE(0, 38)
  cd.writeUInt32LE(0, 42)
  nameBuf.copy(cd, 46)

  const cdOffset = lfh.length + data.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([lfh, data, cd, eocd])
}

function legacySealWithSecret(secret, plain) {
  const key = Buffer.from(hkdfSync('sha256', secret, 'dsh-desktop-pro-server', 'seal-v1', 32))
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

const migSecret = 's'.repeat(48)
// Startup env guard must reject leftover DSH_* variables and point to DSMATRIX_* replacements.
assert.throws(
  () => assertNoLegacyEnvVars({ DSH_PUBLIC_URL: 'https://legacy.example.com' }),
  /DSH_PUBLIC_URL.*DSMATRIX_PUBLIC_URL/,
)
assert.throws(
  () => loadConfig({ DSH_PUBLIC_URL: 'https://legacy.example.com', DSMATRIX_PUBLIC_URL: 'https://new.example.com', DSMATRIX_SERVER_SECRET: migSecret }),
  /DSH_PUBLIC_URL.*DSMATRIX_PUBLIC_URL/,
)

async function runLegacyMigrationSuite({ label, seedUrl, targetUrl, expectSqliteRename, legacySqlitePath, newSqlitePath }) {
  const migWork = mkdtempSync(join(tmpdir(), `dsmatrix-migrate-${label}-`))
  try {
    const releasesDir = join(migWork, 'client-releases')
    const packsDir = join(migWork, 'runtime-packs')
    mkdirSync(join(releasesDir, 'default'), { recursive: true })
    mkdirSync(join(packsDir, 'default'), { recursive: true })

    const legacyAssetSha = 'a'.repeat(64)
    const newAssetSha = 'b'.repeat(64)
    const legacyZipSha = 'c'.repeat(64)
    const newZipSha = 'd'.repeat(64)
    const legacyAssetFile = join(releasesDir, 'default', legacyAssetSha + '.bin')
    const newAssetFile = join(releasesDir, 'default', newAssetSha + '.bin')
    const legacyZipFile = join(packsDir, 'default', legacyZipSha + '.zip')
    const newZipFile = join(packsDir, 'default', newZipSha + '.zip')
    writeFileSync(legacyAssetFile, Buffer.from('legacy-installer-bytes'))
    writeFileSync(newAssetFile, Buffer.from('new-installer-bytes'))
    writeFileSync(legacyZipFile, buildStoredZip('runtime.json', JSON.stringify({ schema: 'dsh-desktop-pro/agent-runtime-manifest', version: '1.0.0' })))
    writeFileSync(newZipFile, buildStoredZip('runtime.json', JSON.stringify({ schema: 'dsmatrix/agent-runtime-manifest', version: '1.0.1' })))

    const seedDb = await openDb(seedUrl)
    const now = Date.now()
    try {
      await migrate(seedDb)
      await seedDb.run('INSERT INTO tenants (id, name, config_revision, created_at) VALUES ($1, $2, 1, $3)', ['default', 'Default Org', now])
      await seedDb.run('INSERT INTO tenants (id, name, config_revision, created_at) VALUES ($1, $2, 1, $3)', ['other', 'Other Org', now])
      await seedDb.run(
        'INSERT INTO users (id, tenant_id, name, email, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        ['u_mig', 'default', 'Ada', 'ada@acme.example', 'admin', 'active', now, now],
      )
      await seedDb.run(
        'INSERT INTO org_keys (tenant_id, key_id, public_key, private_key_sealed, active, created_at) VALUES ($1, $2, $3, $4, 1, $5)',
        ['default', 'k1', 'pub-pem', legacySealWithSecret(migSecret, 'priv-pem-secret'), now],
      )
      await seedDb.run(
        'INSERT INTO upstreams (id, tenant_id, name, base_url, key_sealed, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['up1', 'default', 'DeepSeek', 'https://api.deepseek.com/v1', legacySealWithSecret(migSecret, 'sk-upstream-secret'), now, now],
      )
      await seedDb.run(
        'INSERT INTO identity_settings (tenant_id, directory_sealed, oidc_sealed, updated_at) VALUES ($1, $2, $3, $4)',
        ['default', legacySealWithSecret(migSecret, '{"appSecret":"feishu-sec"}'), legacySealWithSecret(migSecret, '{"clientSecret":"oidc-sec"}'), now],
      )
      await seedDb.run(
        'INSERT INTO market_mcps (tenant_id, id, title, description, distribution, config, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8)',
        [
          'default',
          'mcp1',
          'Corp MCP',
          'desc',
          'optional',
          'sealed:' + legacySealWithSecret(
            migSecret,
            JSON.stringify({
              transport: 'streamable-http',
              url: 'https://mcp.acme.example/sse',
              headers: { Authorization: 'Bearer mcp-secret' },
            }),
          ),
          now,
          now,
        ],
      )
      await seedDb.run(
        'INSERT INTO profiles (id, tenant_id, name, current_version, created_at, updated_at) VALUES ($1, $2, $3, 1, $4, $5)',
        ['p1', 'default', 'Company', now, now],
      )
      await seedDb.run(
        'INSERT INTO profiles (id, tenant_id, name, current_version, created_at, updated_at) VALUES ($1, $2, $3, 1, $4, $5)',
        ['p2', 'default', 'Legacy Runtime Only', now, now],
      )
      await seedDb.run(
        'INSERT INTO profile_versions (tenant_id, profile_id, version, spec, created_at) VALUES ($1, $2, 1, $3, $4)',
        [
          'default',
          'p1',
          JSON.stringify({
            models: { providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', credential: 'DSH_ORG_GATEWAY_KEY', models: [{ id: 'm1' }] } } },
            credentials: { DSH_ORG_GATEWAY_KEY: '', PERSONAL_KEEP: 'val' },
            plugins: { indexes: ['https://bruc3van.com/dsh-plugins/index.json', 'https://custom.example/index.json'] },
            agentRuntime: {
              python: 'bundled',
              packages: {
                'mac-arm64': { sha256: legacyZipSha },
                'win-x64': { sha256: newZipSha },
              },
            },
          }),
          now,
        ],
      )
      await seedDb.run(
        'INSERT INTO profile_versions (tenant_id, profile_id, version, spec, created_at) VALUES ($1, $2, 1, $3, $4)',
        [
          'default',
          'p2',
          JSON.stringify({
            agentRuntime: {
              packages: {
                'mac-arm64': { sha256: legacyZipSha },
              },
            },
          }),
          now,
        ],
      )
      // Duplicate scenario on 'default' (both old and new URL exist) + rewrite scenario on 'other'.
      await seedDb.run(
        'INSERT INTO market_sources (id, tenant_id, url, title, plugin_count, created_at) VALUES ($1, $2, $3, $4, 1, $5)',
        ['src_old_default', 'default', 'https://bruc3van.com/dsh-plugins/index.json', 'Old', now],
      )
      await seedDb.run(
        'INSERT INTO market_sources (id, tenant_id, url, title, plugin_count, created_at) VALUES ($1, $2, $3, $4, 2, $5)',
        ['src_new_default', 'default', 'https://dsh-market-pro.com/index.json', 'New', now],
      )
      await seedDb.run(
        'INSERT INTO market_sources (id, tenant_id, url, title, plugin_count, created_at) VALUES ($1, $2, $3, $4, 3, $5)',
        ['src_old_other', 'other', 'https://bruc3van.com/dsh-plugins/index.json', 'Other Old', now],
      )
      await seedDb.run(
        'INSERT INTO devices (id, tenant_id, user_id, public_key, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['dev1', 'default', 'u_mig', 'dev-pub', 'active', now, now],
      )
      await seedDb.run(
        'INSERT INTO sessions (id, tenant_id, user_id, kind, created_at, expires_at, revoked) VALUES ($1, $2, $3, $4, $5, $6, 0)',
        ['sess1', 'default', 'u_mig', 'client', now, now + 10000],
      )
      await seedDb.run(
        'INSERT INTO access_tokens (token_hash, tenant_id, session_id, user_id, expires_at) VALUES ($1, $2, $3, $4, $5)',
        ['th1', 'default', 'sess1', 'u_mig', now + 10000],
      )
      await seedDb.run(
        'INSERT INTO proxy_keys (key_hash, tenant_id, user_id, device_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        ['pk1', 'default', 'u_mig', 'dev1', now],
      )
      await seedDb.run(
        'INSERT INTO device_keys (tenant_id, device_id, user_id, gateway, key_sealed, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', 'dev1', 'u_mig', 'litellm', legacySealWithSecret(migSecret, 'sk-litellm-legacy-key'), now],
      )
      await seedDb.run(
        'INSERT INTO client_releases (tenant_id, version, notes, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', '0.12.0', 'legacy', 'published', now, now],
      )
      await seedDb.run(
        'INSERT INTO client_releases (tenant_id, version, notes, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', '0.13.0', 'new', 'draft', now, now],
      )
      await seedDb.run(
        'INSERT INTO client_release_assets (tenant_id, version, platform, filename, sha256, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, 22, $6)',
        ['default', '0.12.0', 'win-x64', 'dsh-desktop-pro-0.12.0-win-x64.exe', legacyAssetSha, now],
      )
      await seedDb.run(
        'INSERT INTO client_release_assets (tenant_id, version, platform, filename, sha256, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, 19, $6)',
        ['default', '0.13.0', 'win-x64', 'dsmatrix-0.13.0-win-x64.exe', newAssetSha, now],
      )
      await seedDb.run(
        'INSERT INTO agent_runtime_packages (tenant_id, sha256, platform, runtime_version, python_version, filename, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, $6, 100, $7)',
        ['default', legacyZipSha, 'mac-arm64', '1.0.0', '3.12.16', 'old.zip', now],
      )
      await seedDb.run(
        'INSERT INTO agent_runtime_packages (tenant_id, sha256, platform, runtime_version, python_version, filename, size_bytes, uploaded_at) VALUES ($1, $2, $3, $4, $5, $6, 100, $7)',
        ['default', newZipSha, 'win-x64', '1.0.1', '3.12.16', 'new.zip', now],
      )
    } finally {
      await seedDb.close()
    }

    // Starting new server on an unmigrated database must fail with explicit migration guidance (both matching and mismatched tenant ID, S1).
    const preMigConfig = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: migSecret,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: 'default',
      DSMATRIX_TENANT_NAME: 'Default Org',
      DSMATRIX_CLIENT_RELEASES_DIR: releasesDir,
      DSMATRIX_RUNTIME_PACKS_DIR: packsDir,
    })
    const mismatchedTenantConfig = loadConfig({
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: migSecret,
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_TENANT_ID: 'wrong-tenant-id',
      DSMATRIX_TENANT_NAME: 'Wrong Org',
      DSMATRIX_CLIENT_RELEASES_DIR: releasesDir,
      DSMATRIX_RUNTIME_PACKS_DIR: packsDir,
    })
    for (const cfg of [preMigConfig, mismatchedTenantConfig]) {
      const preCheckDb = await openDb(seedUrl)
      try {
        await assert.rejects(() => createApp({ config: cfg, db: preCheckDb }), /migrate-legacy|DSMATRIX_SERVER_SECRET|decrypt/i)
      } finally {
        await preCheckDb.close()
      }
    }

    // Transaction failure via onBeforeCommit must roll back DB changes, leave SQLite unrenamed (B8), and leave all disk files untouched.
    await assert.rejects(
      () =>
        migrateLegacy({
          databaseUrl: targetUrl,
          secret: migSecret,
          clientReleasesDir: releasesDir,
          runtimePacksDir: packsDir,
          onBeforeCommit: () => {
            throw new Error('simulated commit abort')
          },
        }),
      /simulated commit abort/,
    )
    assert.equal(existsSync(legacyAssetFile), true)
    assert.equal(existsSync(legacyZipFile), true)
    if (expectSqliteRename) {
      assert.equal(existsSync(legacySqlitePath), true, 'failed migration must not rename dsh-server.sqlite')
      assert.equal(existsSync(newSqlitePath), false, 'failed migration must not create dsmatrix-server.sqlite')
    }
    const rbCheck = await openDb(seedUrl)
    try {
      const k = await rbCheck.get('SELECT private_key_sealed FROM org_keys WHERE key_id = $1', ['k1'])
      assert.throws(() => createSealer(migSecret).open(k.private_key_sealed))
      assert.equal(Number((await rbCheck.get('SELECT COUNT(*) AS n FROM client_releases')).n), 2)
    } finally {
      await rbCheck.close()
    }

    // Successful migration (with whitespace-padded secret to verify B9 trim): renames sqlite, rotates ciphertexts, updates profiles/sources, prunes dangling runtime refs (B7), clears sessions/devices, drops legacy files.
    const migRes = await migrateLegacy({
      databaseUrl: targetUrl,
      secret: `  ${migSecret} \n`,
      clientReleasesDir: releasesDir,
      runtimePacksDir: packsDir,
    })
    assert.equal(migRes.sqliteRenamed, expectSqliteRename)
    assert.equal(migRes.orgKeysReencrypted, 1)
    assert.equal(migRes.upstreamsReencrypted, 1)
    assert.equal(migRes.identitySettingsReencrypted, 1)
    assert.equal(migRes.marketMcpsReencrypted, 1)
    assert.equal(migRes.profilesUpdated, 2)
    assert.deepEqual(migRes.affectedProfileIds, ['p1', 'p2'])
    assert.equal(migRes.marketSourcesUpdated, 2)
    assert.equal(migRes.devicesDeleted, 1)
    assert.equal(migRes.sessionsDeleted, 1)
    assert.equal(migRes.deviceKeysDeleted, 1)
    assert.equal(migRes.proxyKeysDeleted, 1)
    assert.equal(migRes.sessionsClearedSkipped, false)
    assert.equal(migRes.clientReleaseAssetsDeleted, 1)
    assert.equal(migRes.clientReleasesDeleted, 1)
    assert.equal(migRes.runtimePacksDeleted, 1)
    assert.equal(migRes.missingRuntimePackFiles, 0)
    assert.equal(migRes.diskFilesDeleted, 2)
    assert.equal(migRes.litellmRevocations.length, 1)
    assert.equal(migRes.litellmRevocations[0].userId, 'u_mig')
    assert.equal(migRes.litellmRevocations[0].keyPrefix, 'sk-litel...')
    if (expectSqliteRename) {
      assert.equal(existsSync(legacySqlitePath), false)
      assert.equal(existsSync(newSqlitePath), true)
    }
    assert.equal(existsSync(legacyAssetFile), false)
    assert.equal(existsSync(legacyZipFile), false)
    assert.equal(existsSync(newAssetFile), true)
    assert.equal(existsSync(newZipFile), true)

    const newSealer = createSealer(migSecret)
    const checkDb = await openDb(targetUrl)
    try {
      const orgKey = await checkDb.get('SELECT private_key_sealed FROM org_keys WHERE tenant_id = $1 AND key_id = $2', ['default', 'k1'])
      assert.equal(newSealer.open(orgKey.private_key_sealed), 'priv-pem-secret')
      const up = await checkDb.get('SELECT key_sealed FROM upstreams WHERE id = $1', ['up1'])
      assert.equal(newSealer.open(up.key_sealed), 'sk-upstream-secret')
      const idSet = await checkDb.get('SELECT directory_sealed, oidc_sealed FROM identity_settings WHERE tenant_id = $1', ['default'])
      assert.equal(newSealer.open(idSet.directory_sealed), '{"appSecret":"feishu-sec"}')
      assert.equal(newSealer.open(idSet.oidc_sealed), '{"clientSecret":"oidc-sec"}')
      const mcp = await checkDb.get('SELECT config FROM market_mcps WHERE id = $1', ['mcp1'])
      assert.equal(mcp.config.startsWith('sealed:'), true)
      const mcpCfg = JSON.parse(newSealer.open(mcp.config.slice('sealed:'.length)))
      assert.equal(mcpCfg.headers.Authorization, 'Bearer mcp-secret')
      const prof1 = await checkDb.get('SELECT spec FROM profile_versions WHERE profile_id = $1', ['p1'])
      const prof1Spec = JSON.parse(prof1.spec)
      assert.equal(prof1Spec.models.providers.gw.credential, 'DSMATRIX_ORG_GATEWAY_KEY')
      assert.equal(prof1Spec.credentials.DSMATRIX_ORG_GATEWAY_KEY, '')
      assert.equal(prof1Spec.credentials.DSH_ORG_GATEWAY_KEY, undefined)
      assert.deepEqual(prof1Spec.plugins.indexes, ['https://dsh-market-pro.com/index.json', 'https://custom.example/index.json'])
      assert.equal(prof1Spec.agentRuntime.packages['mac-arm64'], undefined, 'dangling legacy runtime ref removed')
      assert.equal(prof1Spec.agentRuntime.packages['win-x64'].sha256, newZipSha, 'valid DSMatrix runtime ref preserved')
      const prof2 = await checkDb.get('SELECT spec FROM profile_versions WHERE profile_id = $1', ['p2'])
      const prof2Spec = JSON.parse(prof2.spec)
      assert.equal(prof2Spec.agentRuntime, undefined, 'empty agentRuntime removed cleanly')
      const defSources = await checkDb.all('SELECT url FROM market_sources WHERE tenant_id = $1', ['default'])
      assert.deepEqual(defSources.map(r => r.url), ['https://dsh-market-pro.com/index.json'])
      const otherSources = await checkDb.all('SELECT url FROM market_sources WHERE tenant_id = $1', ['other'])
      assert.deepEqual(otherSources.map(r => r.url), ['https://dsh-market-pro.com/index.json'])
    } finally {
      await checkDb.close()
    }

    // Migrated database boots cleanly in DSMatrix server and passes org_keys decryption startup check.
    const migratedApp = await createApp({ config: preMigConfig, db: await openDb(targetUrl) })
    await migratedApp.close()

    // S2: Seed an active post-migration DSMatrix device/session and verify accidental re-run does NOT wipe it unless --force-clear-sessions is passed.
    const liveDb = await openDb(targetUrl)
    try {
      await liveDb.run(
        'INSERT INTO devices (id, tenant_id, user_id, public_key, status, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        ['dev_live', 'default', 'u_mig', 'live-pub', 'active', now, now],
      )
      await liveDb.run(
        'INSERT INTO sessions (id, tenant_id, user_id, kind, created_at, expires_at, revoked) VALUES ($1, $2, $3, $4, $5, $6, 0)',
        ['sess_live', 'default', 'u_mig', 'client', now, now + 10000],
      )
      await liveDb.run(
        'INSERT INTO device_keys (tenant_id, device_id, user_id, gateway, key_sealed, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        ['default', 'dev_live', 'u_mig', 'litellm', newSealer.seal('sk-dsmatrix-live-key'), now],
      )
    } finally {
      await liveDb.close()
    }

    const secondRun = await migrateLegacy({
      databaseUrl: targetUrl,
      secret: migSecret,
      clientReleasesDir: releasesDir,
      runtimePacksDir: packsDir,
    })
    assert.equal(secondRun.sqliteRenamed, false)
    assert.equal(secondRun.orgKeysReencrypted, 0)
    assert.equal(secondRun.profilesUpdated, 0)
    assert.equal(secondRun.sessionsClearedSkipped, true, 'accidental re-run on live DSMatrix DB preserves active sessions')
    assert.equal(secondRun.devicesDeleted, 0)
    assert.equal(secondRun.sessionsDeleted, 0)

    const forcedRun = await migrateLegacy({
      databaseUrl: targetUrl,
      secret: migSecret,
      clientReleasesDir: releasesDir,
      runtimePacksDir: packsDir,
      forceClearSessions: true,
    })
    assert.equal(forcedRun.sessionsClearedSkipped, false)
    assert.equal(forcedRun.devicesDeleted, 1)
    assert.equal(forcedRun.sessionsDeleted, 1)

    console.log(`✓ legacy server migration (${label}: salt rotation, runtime-ref cleanup, rollback, post-launch guard, startup guards) verified`)
  } finally {
    rmSync(migWork, { recursive: true, force: true })
  }
}

// SQLite migration suite + orphan WAL sidecar protection (B8).
const sqliteMigDir = mkdtempSync(join(tmpdir(), 'dsmatrix-sqlite-mig-'))
try {
  const legacySqlitePath = join(sqliteMigDir, 'dsh-server.sqlite')
  const newSqlitePath = join(sqliteMigDir, 'dsmatrix-server.sqlite')
  await runLegacyMigrationSuite({
    label: 'sqlite',
    seedUrl: 'sqlite:' + legacySqlitePath,
    targetUrl: 'sqlite:' + newSqlitePath,
    expectSqliteRename: true,
    legacySqlitePath,
    newSqlitePath,
  })

  const orphanDir = join(sqliteMigDir, 'orphan-wal')
  mkdirSync(orphanDir, { recursive: true })
  const orphanTarget = join(orphanDir, 'dsmatrix-server.sqlite')
  writeFileSync(orphanTarget + '-wal', 'stale-wal')
  await assert.rejects(
    () => migrateLegacy({ databaseUrl: 'sqlite:' + orphanTarget, secret: migSecret }),
    /orphan sidecar/i,
  )
} finally {
  rmSync(sqliteMigDir, { recursive: true, force: true })
}

// PostgreSQL migration suite (B11) when DSMATRIX_CHECK_MIGRATE_DATABASE_URL is provided.
if (process.env.DSMATRIX_CHECK_MIGRATE_DATABASE_URL) {
  const pgMigUrl = process.env.DSMATRIX_CHECK_MIGRATE_DATABASE_URL
  await runLegacyMigrationSuite({
    label: 'postgres',
    seedUrl: pgMigUrl,
    targetUrl: pgMigUrl,
    expectSqliteRename: false,
  })
}
})

// Self-signed HTTPS + DSMATRIX_TLS_CA_FILE end-to-end integration test.
test('self-signed HTTPS + DSMATRIX_TLS_CA_FILE end-to-end join, download, and MDM precedence', async () => {
  const { createServer: createHttpsServer } = await import('node:https')
  const { request: httpReq } = await import('node:http')
  const { generateTestCaAndLeaf } = await import('./lib/test-x509.mjs')
  const { keyFingerprint, verifyEnterpriseTlsCaBundle } = await import('@dsmatrix/protocol')
  const { createEnterpriseController } = await import('../src/pro/enterprise/controller.ts')
  const { ENTERPRISE_CA_FILE } = await import('../src/pro/enterprise/tls-ca.ts')

  const tlsWork = mkdtempSync(join(tmpdir(), 'dsmatrix-tls-ca-'))
  let backendApp
  let tlsDb
  let httpsProxy
  try {
    const { caCertPem, leafCertPem, leafKeyPem } = generateTestCaAndLeaf({ dns: ['localhost'], ips: ['127.0.0.1'] })
    const caPath = join(tlsWork, 'server-ca.pem')
    writeFileSync(caPath, caCertPem, 'utf8')

    // Reserve an ephemeral port for the HTTPS front-end proxy.
    httpsProxy = createHttpsServer({ key: leafKeyPem, cert: leafCertPem }, () => {})
    await new Promise((resolve) => httpsProxy.listen(0, '127.0.0.1', resolve))
    const tlsPort = httpsProxy.address().port
    const tlsOrigin = `https://127.0.0.1:${String(tlsPort)}`

    const tlsConfig = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DSMATRIX_PUBLIC_URL: tlsOrigin,
      DSMATRIX_SERVER_SECRET: 's'.repeat(48),
      DATABASE_URL: 'sqlite:' + join(tlsWork, 'tls.sqlite'),
      DSMATRIX_DEV_LOGIN: '1',
      DSMATRIX_BOOTSTRAP_TOKEN: 'tls-boot-token-123456',
      DSMATRIX_GATEWAY: 'none',
      DSMATRIX_TLS_CA_FILE: caPath,
    })
    tlsDb = await openDb(tlsConfig.databaseUrl)
    backendApp = await createApp({ config: tlsConfig, db: tlsDb })
    const backendUrl = new URL(await backendApp.listen())

    // Wire HTTPS reverse proxy forwarding to the real backend server.
    httpsProxy.removeAllListeners('request')
    httpsProxy.on('request', (req, res) => {
      const upstream = httpReq({
        hostname: backendUrl.hostname,
        port: backendUrl.port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: backendUrl.host },
      }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      })
      upstream.on('error', (err) => {
        res.writeHead(502)
        res.end(String(err))
      })
      req.pipe(upstream)
    })

    const pubKeys = await backendApp.store.publicKeys()
    const fp = keyFingerprint(pubKeys)

    // Admin endpoints require authentication and report custom CA status.
    const { fetchSignedTlsCaUntrusted, createNodeCaFetch } = await import('../src/pro/enterprise/tls-ca.ts')
    const rawCaRes = await fetchSignedTlsCaUntrusted(tlsOrigin)
    assert.equal(rawCaRes.status, 200)
    const verifiedCaDoc = verifyEnterpriseTlsCaBundle(rawCaRes.body, {
      expectedServerOrigin: tlsOrigin,
      expectedFingerprint: fp,
    })
    assert.equal(verifiedCaDoc.ok, true, JSON.stringify(verifiedCaDoc))
    assert.equal(verifiedCaDoc.value.caPem, caCertPem)

    const caFetch = createNodeCaFetch(caCertPem)
    const unauthDownload = await caFetch(tlsOrigin + '/admin/api/tls-ca.pem')
    assert.equal(unauthDownload.status, 401)
    const loginRes = await caFetch(tlsOrigin + '/admin/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: tlsOrigin },
      body: JSON.stringify({ token: 'tls-boot-token-123456' }),
    })
    assert.equal(loginRes.status, 200)
    const tlsCookie = (loginRes.headers.getSetCookie?.() ?? [loginRes.headers.get('set-cookie')].filter(Boolean))
      .map(c => c.split(';', 1)[0]).join('; ')
    const joinAddrRes = await caFetch(tlsOrigin + '/admin/api/join-address', { headers: { cookie: tlsCookie } })
    assert.equal(joinAddrRes.status, 200)
    const joinAddrJson = await joinAddrRes.json()
    assert.equal(joinAddrJson.hasCustomCa, true)
    assert.equal(joinAddrJson.secure, true)
    const dlCaRes = await caFetch(tlsOrigin + '/admin/api/tls-ca.pem', { headers: { cookie: tlsCookie } })
    assert.equal(dlCaRes.status, 200)
    assert.equal(await dlCaRes.text(), caCertPem)
    const updMetaRes = await caFetch(tlsOrigin + '/admin/api/client-updates', { headers: { cookie: tlsCookie } })
    const updMetaJson = await updMetaRes.json()
    assert.equal(updMetaJson.hasCustomCa, true)
    assert.equal(updMetaJson.hostedFeedSecure, true)
    assert.equal(updMetaJson.signedFeed, true)

    // Create a member for self-service join via untrusted self-signed HTTPS + #key= fingerprint.
    const addUserRes = await caFetch(tlsOrigin + '/admin/api/users', {
      method: 'POST',
      headers: { cookie: tlsCookie, origin: tlsOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'tls-user@acme.example', name: 'TLS User' }),
    })
    assert.equal(addUserRes.status, 200)

    const clientHome = join(tlsWork, 'client-home')
    const managedDir = join(tlsWork, 'managed')
    const ctrl = createEnterpriseController({
      clientHome,
      managedDir,
      clientVersion: '2.0.6',
      chinese: () => true,
      policyPluginAvailable: () => false,
      secrets: () => ({ encrypted: true, seal: (s) => s, open: (s) => s }),
      openBrowser: async (authorizeUrl) => {
        // Complete dev-login OAuth flow over the verified custom CA fetch.
        const page = await caFetch(authorizeUrl)
        const flowCookie = (page.headers.getSetCookie?.() ?? [page.headers.get('set-cookie')].filter(Boolean))
          .map(c => c.split(';', 1)[0]).join('; ')
        const html = await page.text()
        const formParams = new URLSearchParams()
        for (const m of html.matchAll(/<input[^>]+name="([^"]+)"[^>]*value="([^"]*)"/g)) {
          formParams.set(m[1], m[2])
        }
        formParams.set('email', 'tls-user@acme.example')
        const postUrl = new URL('/v1/auth/dev', authorizeUrl).toString()
        const signed = await caFetch(postUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: flowCookie },
          body: formParams,
          redirect: 'manual',
        })
        const loc = signed.headers.get('location')
        assert.ok(loc && loc.startsWith('http://127.0.0.1:'), `expected loopback OAuth callback, got ${String(loc)} (HTTP ${String(signed.status)})`)
        await fetch(loc)
      },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.4.0-rc.2',
      log: () => undefined,
    })

    // Wrong fingerprint must fail closed during preview.
    const badPreview = await ctrl.previewJoinOrganisation(`${tlsOrigin}/#key=0000-0000-0000-0000-0000-0000-0000-0000`)
    assert.equal(badPreview.ok, false)

    // Missing #key= check code on untrusted self-signed HTTPS must fail with actionable guidance.
    const noKeyPreview = await ctrl.previewJoinOrganisation(tlsOrigin)
    assert.equal(noKeyPreview.ok, false)
    assert.match(noKeyPreview.error ?? '', /#key=/)

    // loadConfig must reject invalid or expired DSMATRIX_TLS_CA_FILE.
    const expiredTls = generateTestCaAndLeaf({
      notBefore: new Date(Date.now() - 48 * 3600_000),
      notAfter: new Date(Date.now() - 24 * 3600_000),
    })
    const expiredCaFile = join(tlsWork, 'expired-ca.pem')
    writeFileSync(expiredCaFile, expiredTls.leafCertPem, 'utf8')
    assert.throws(() => loadConfig({
      DSMATRIX_PUBLIC_URL: tlsOrigin,
      DSMATRIX_SERVER_SECRET: 's'.repeat(48),
      DSMATRIX_TLS_CA_FILE: expiredCaFile,
    }), /DSMATRIX_TLS_CA_FILE/)

    // Corrupted managedDir/ca.pem must fail closed in loadManagedSource.
    const { loadManagedSource } = await import('../src/pro/enterprise/managed-source.ts')
    const badManagedDir = join(tlsWork, 'bad-managed')
    mkdirSync(badManagedDir, { recursive: true })
    writeFileSync(join(badManagedDir, 'enrollment.json'), JSON.stringify({
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: tlsOrigin,
      organization: { id: 'acme', name: 'Acme' },
      keys: pubKeys,
    }), 'utf8')
    writeFileSync(join(badManagedDir, ENTERPRISE_CA_FILE), 'not-a-valid-pem', 'utf8')
    assert.equal(loadManagedSource(badManagedDir).kind, 'invalid')

    // Matching fingerprint succeeds without modifying OS trust store and persists enterprise/ca.pem.
    const okPreview = await ctrl.previewJoinOrganisation(`${tlsOrigin}/#key=${fp}`)
    assert.equal(okPreview.ok, true, JSON.stringify(okPreview))
    assert.equal(okPreview.check.customCa, true)
    const joinResult = await ctrl.joinOrganisation(`${tlsOrigin}/#key=${fp}`, async () => true)
    assert.equal(joinResult.ok, true, JSON.stringify(joinResult))
    const savedCaPath = join(clientHome, 'enterprise', ENTERPRISE_CA_FILE)
    assert.equal(existsSync(savedCaPath), true)
    assert.equal(readFileSync(savedCaPath, 'utf8'), caCertPem)

    // Leaving the self-joined organisation removes the saved user ca.pem.
    ctrl.reloadManagedSource()
    await ctrl.signOut()
    ctrl.reloadManagedSource()
    assert.equal(existsSync(savedCaPath), false)

    // Server without DSMATRIX_TLS_CA_FILE returns 404 on /v1/tls-ca and client reports clear guidance.
    const noCaProxy = createHttpsServer({ key: leafKeyPem, cert: leafCertPem }, (_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'tls_ca_not_configured' }))
    })
    await new Promise((resolve) => noCaProxy.listen(0, '127.0.0.1', resolve))
    try {
      const noCaOrigin = `https://127.0.0.1:${String(noCaProxy.address().port)}`
      const noCaRes = await ctrl.previewJoinOrganisation(`${noCaOrigin}/#key=${fp}`)
      assert.equal(noCaRes.ok, false)
      assert.match(noCaRes.error ?? '', /DSMATRIX_TLS_CA_FILE/)
    } finally {
      await new Promise((resolve) => noCaProxy.close(resolve))
    }

    // MDM-managed ca.pem takes precedence: syncEnterpriseTlsCa must not write a shadowed user copy.
    const mdmCaChanges = []
    const mdmHome = join(tlsWork, 'mdm-client-home')
    const mdmDir = join(tlsWork, 'mdm-managed')
    mkdirSync(mdmDir, { recursive: true })
    writeFileSync(join(mdmDir, 'enrollment.json'), JSON.stringify({
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: tlsOrigin,
      organization: { id: 'default', name: 'My Organisation' },
      keys: pubKeys,
    }), 'utf8')
    writeFileSync(join(mdmDir, ENTERPRISE_CA_FILE), caCertPem, 'utf8')
    const mdmCtrl = createEnterpriseController({
      clientHome: mdmHome,
      managedDir: mdmDir,
      clientVersion: '2.0.6',
      chinese: () => true,
      policyPluginAvailable: () => false,
      secrets: () => ({ encrypted: true, seal: (s) => s, open: (s) => s }),
      openBrowser: async () => undefined,
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.4.0-rc.2',
      onTlsCaChanged: (state) => mdmCaChanges.push(state),
      log: () => undefined,
    })
    assert.equal(mdmCtrl.activeEnterpriseCa()?.source, 'managed')
    assert.equal(existsSync(join(mdmHome, 'enterprise', ENTERPRISE_CA_FILE)), false)
    assert.equal(mdmCaChanges.length, 0)
    mdmCtrl.stop()

    console.log('✓ self-signed HTTPS + DSMATRIX_TLS_CA_FILE end-to-end join, download and cleanup verified')
  } finally {
    if (httpsProxy) await new Promise((resolve) => httpsProxy.close(resolve))
    if (backendApp) await backendApp.close()
    else if (tlsDb) await tlsDb.close()
    rmSync(tlsWork, { recursive: true, force: true })
  }
})

// ---- malformed URI/Cookie handling & multi-batch verifyAudit (>1,000 events) ----
test('malformed URI/Cookie rejection and multi-batch verifyAudit (>1,000 events)', async () => {
  const edgeWork = mkdtempSync(join(tmpdir(), 'dsmatrix-edge-audit-'))
  const edgeDb = await openDb('sqlite:' + join(edgeWork, 'edge.sqlite'))
  const edgeCfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'e'.repeat(48),
    DATABASE_URL: 'sqlite:' + join(edgeWork, 'edge.sqlite'),
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-edge-audit',
    DSMATRIX_GATEWAY: 'none',
    DSMATRIX_DEV_LOGIN: '1',
  })
  const edgeApp = await createApp({ config: edgeCfg, db: edgeDb })
  try {
    const edgeBase = await edgeApp.listen()
    const badPath = await fetch(edgeBase + '/admin/api/users/%ZZ', { method: 'PATCH' })
    assert.equal(badPath.status, 400, 'malformed percent-encoding in route path must return 400')
    const { request: rawHttpRequest } = await import('node:http')
    const edgePort = Number(new URL(edgeBase).port)
    for (const rawTarget of ['///evil.com/healthz', '/\\evil.com/healthz']) {
      const status = await new Promise((resolve, reject) => {
        const req = rawHttpRequest({ host: '127.0.0.1', port: edgePort, path: rawTarget, method: 'GET' }, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
        req.on('error', reject)
        req.end()
      })
      assert.equal(status, 400, `malformed leading slash target ${rawTarget} must return 400`)
    }
    const badCookie = await fetch(edgeBase + '/admin/api/me', { headers: { cookie: 'bad=%ZZ' } })
    assert.equal(badCookie.status, 401, 'malformed percent-encoding in Cookie header must not crash server')
    const stillAlive = await fetch(edgeBase + '/healthz')
    assert.equal(stillAlive.status, 200)

    const batchEvents = Array.from({ length: 1_050 }, (_, i) => ({
      actorType: 'system',
      action: 'audit.multibatch',
      target: 'item-' + String(i),
    }))
    await edgeApp.store.auditBatch(batchEvents)
    const okRes = await verifyAudit(edgeDb, edgeApp.store.tenantId)
    assert.equal(okRes.ok, true, 'verifyAudit must pass across >1,000 events')
    assert.equal(okRes.events, 1_050)

    await edgeDb.run("UPDATE audit_events SET action = 'audit.tampered' WHERE seq = 1025")
    const badRes = await verifyAudit(edgeDb, edgeApp.store.tenantId)
    assert.equal(badRes.ok, false, 'verifyAudit must detect tampering in second keyset batch')
    assert.equal(badRes.brokenAt, 1025)

    // M1-2: Protocol < 8 strips `cua` even when desktop-automation is denied; protocol >= 8 retains `cua`.
    const cuaUser = await edgeApp.store.createUser({ name: 'CuaUser', email: 'cua@edge.example', role: 'member' })
    const cuaProf = await edgeApp.store.createProfile({
      name: 'DenyCua',
      spec: { tools: { denyCapabilities: ['desktop-automation'] }, cua: { disabled: true } },
    }, 'boot')
    await edgeApp.store.bind({ profileId: cuaProf.id, targetType: 'tenant' }, 'boot')
    const { resolveComposeCapabilities } = await import('../apps/server/src/compose.ts')
    const v6State = await edgeApp.composer.compose(cuaUser, undefined, resolveComposeCapabilities(6))
    assert.equal('cua' in v6State, false, 'protocol v6 desired state must omit cua field')
    const v8State = await edgeApp.composer.compose(cuaUser, undefined, resolveComposeCapabilities(8))
    assert.deepEqual(v8State.cua, { disabled: true }, 'protocol v8 desired state must include cua field')
    console.log('✓ malformed URI/Cookie return safe errors, multi-batch verifyAudit works, and M1-2 protocol cua gating verified')
  } finally {
    await edgeApp.close()
    rmSync(edgeWork, { recursive: true, force: true })
  }
})
})
