/**
 * Integration tests for enterprise security controls without mocks:
 * 1. Device concurrency limit (default 1, reuse on re-login, kick_oldest, reject, multi-device, unlimited)
 * 2. Idle session timeout (server toggle, polling does not keep alive, activity/gateway keeps alive, console timeout)
 * 3. Standalone password authentication & password policy (strength, lockout, unlock, forced change, self-change, directory user fallback, DSMATRIX_PASSWORD_LOGIN=1)
 */
import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@dsmatrix/protocol'
import { createApp } from '../apps/server/src/app.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { identityConfigFingerprint } from '../apps/server/src/identity/fingerprint.ts'
import { createEnterpriseController } from '../src/pro/enterprise/controller.ts'
import { PLAIN_CODEC, ServerSession, SessionError } from '../src/pro/enterprise/server-session.ts'

const work = mkdtempSync(join(tmpdir(), 'dsh-security-check-'))
const upstream = createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model: 'deepseek-chat',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }))
  })
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const upstreamUrl = 'http://127.0.0.1:' + String(upstream.address().port) + '/v1'

const dbPath = join(work, 'server.sqlite')
const db = await openDb('sqlite:' + dbPath)
const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
  DSMATRIX_SERVER_SECRET: 's'.repeat(40),
  PORT: '0',
  HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'sec-org',
  DSMATRIX_TENANT_NAME: 'Security Org',
  DSMATRIX_DEV_LOGIN: '1', DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
  DSMATRIX_BOOTSTRAP_TOKEN: 'boot-sec-token',
  DSMATRIX_GATEWAY: 'direct',
  DSMATRIX_WATCH_POLL_INTERVAL_MS: '500',
  DSMATRIX_UPSTREAM_URL: upstreamUrl,
  DSMATRIX_UPSTREAM_KEY: 'sk-upstream-test',
  DSMATRIX_ACCESS_TOKEN_SECONDS: '2',
  DSMATRIX_CLIENT_RELEASES_DIR: join(work, 'client-releases'),
  DSMATRIX_RUNTIME_PACKS_DIR: join(work, 'runtime-packs'),
})
const app = await createApp({ config, db })
const base = await app.listen()
config.publicUrl = base

let consoleCookie = ''
async function admin(method, path, body, cookie = consoleCookie) {
  const response = await fetch(base + path, {
    method,
    headers: { cookie, ...body !== undefined && { 'content-type': 'application/json' } },
    ...body !== undefined && { body: JSON.stringify(body) },
  })
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text }
}

function extractCookie(headers, name) {
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie') ?? '']
  const found = list.find(item => item.startsWith(name + '='))
  return found ? found.split(';')[0] : ''
}

function devBrowserFor(email) {
  return async (url) => {
    const page = await fetch(url, { redirect: 'manual' })
    const flow = /name="flow" value="([^"]+)"/.exec(await page.text())?.[1]
    assert.ok(flow, 'sign-in page exposes flow id')
    const submitted = await fetch(base + '/v1/auth/dev', {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ flow, email }),
    })
    assert.equal(submitted.status, 302)
    await fetch(submitted.headers.get('location'))
  }
}

function passwordBrowser(email, password, newPassword) {
  return async (url) => {
    const pwd = typeof password === 'function' ? password() : password
    const page = await fetch(url, { redirect: 'manual' })
    const flowCookie = extractCookie(page.headers, 'dsmatrix_auth_flow')
    const html = await page.text()
    const flow = /name="flow" value="([^"]+)"/.exec(html)?.[1]
    assert.ok(flow, 'password login form renders flow id')
    let res = await fetch(base + '/v1/auth/password', {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: flowCookie },
      body: new URLSearchParams({ flow, email, password: pwd }),
    })
    if (res.status === 200) {
      const changeHtml = await res.text()
      assert.match(changeHtml, /\/v1\/auth\/password\/change/, 'initial password requires forced change page')
      assert.ok(newPassword, 'newPassword supplied for forced change')
      res = await fetch(base + '/v1/auth/password/change', {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie: flowCookie },
        body: new URLSearchParams({ flow, new_password: newPassword, confirm_password: newPassword }),
      })
    }
    assert.equal(res.status, 302, 'password sign-in redirects to callback')
    await fetch(res.headers.get('location'))
  }
}

try {
  // Bootstrap console and create admin + profile + model catalog for direct gateway testing
  const boot = await admin('POST', '/admin/api/session', { token: 'boot-sec-token' }, '')
  assert.equal(boot.status, 200)
  consoleCookie = extractCookie(boot.headers, 'dsmatrix_console')

  const meInit = (await admin('GET', '/admin/api/me')).body
  assert.equal(meInit.organization.maxDevicesPerUser, 1, 'default device limit is 1')
  assert.equal(meInit.organization.deviceLimitPolicy, 'kick_oldest', 'default limit policy is kick_oldest')
  assert.equal(meInit.organization.idleTimeoutEnabled, false, 'idle timeout defaults to disabled')
  assert.equal(meInit.organization.idleTimeoutMinutes, 120, 'idle timeout defaults to 120 minutes')
  assert.equal(meInit.organization.passwordLoginEnabled, false, 'password login defaults to disabled')

  await admin('PUT', '/admin/api/catalog/models/deepseek-chat', {
    name: 'DeepSeek Chat', upstreamId: 'default', upstreamModel: 'deepseek-chat', enabled: true,
  })
  const profile = (await admin('POST', '/admin/api/profiles', {
    name: 'Standard',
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
    },
  })).body
  await admin('POST', '/admin/api/bindings', { profileId: profile.id, targetType: 'tenant' })
  const alice = (await admin('POST', '/admin/api/users', { name: 'Alice', email: 'alice@sec.example', role: 'admin' })).body
  const enrollment = (await admin('GET', '/admin/api/enrollment')).body

  // ====================================================================
  // 1. Device concurrency control
  // ====================================================================
  const dev1 = new ServerSession({
    enrollment, home: join(work, 'alice-dev1'), secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await dev1.signIn()
  const dev1Id = dev1.deviceId()
  assert.ok(dev1Id)
  const dev1Key = (await dev1.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
  assert.ok(dev1Key)

  // Re-signing on the same machine reuses the deviceId without evicting itself
  await dev1.signOut()
  await dev1.signIn()
  assert.equal(dev1.deviceId(), dev1Id, 're-signing in on the same device reuses deviceId')
  const dev1KeyAfterRelogin = (await dev1.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY

  // Second device signs in -> kicks dev1 under default kick_oldest policy
  const dev2 = new ServerSession({
    enrollment, home: join(work, 'alice-dev2'), secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await dev2.signIn()
  const dev2Id = dev2.deviceId()
  assert.notEqual(dev2Id, dev1Id)
  const dev2Key = (await dev2.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY

  // dev1 session is evicted (sign-in-required, NOT device-revoked) and gateway key stops working
  await assert.rejects(
    dev1.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'sign-in-required',
    'evicted device receives sign-in-required instead of device-revoked',
  )
  const dev1Llm = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + dev1KeyAfterRelogin, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(dev1Llm.status, 401, 'evicted device gateway key is revoked')
  const dev2Llm = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + dev2Key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(dev2Llm.status, 200, 'new active device gateway key works')
  const evictedAudits = (await admin('GET', '/admin/api/audit?action=device.evicted')).body
  assert.ok(evictedAudits.some(e => e.target === dev1Id), 'device eviction is audited')

  // Switch policy to reject -> dev3 is blocked while dev2 stays online
  assert.equal((await admin('PATCH', '/admin/api/organization', { deviceLimitPolicy: 'reject' })).status, 200)
  const dev3 = new ServerSession({
    enrollment, home: join(work, 'alice-dev3'), secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await assert.rejects(
    dev3.signIn(),
    error => error instanceof SessionError && error.kind === 'sign-in-required',
    'reject policy blocks third device sign-in',
  )
  assert.ok(await dev2.fetchDesiredState(), 'existing device remains active after rejected enrollment')
  const refusedAudits = (await admin('GET', '/admin/api/audit?action=device.enroll_refused')).body
  assert.ok(refusedAudits.length >= 1, 'refused enrollment is audited')

  // Raise limit to 2 -> dev3 succeeds alongside dev2; then set unlimited (0) -> dev4 succeeds
  assert.equal((await admin('PATCH', '/admin/api/organization', { maxDevicesPerUser: 2 })).status, 200)
  await dev3.signIn()
  assert.ok(await dev2.fetchDesiredState())
  assert.ok(await dev3.fetchDesiredState())

  assert.equal((await admin('PATCH', '/admin/api/organization', { maxDevicesPerUser: 0 })).status, 200)
  const dev4 = new ServerSession({
    enrollment, home: join(work, 'alice-dev4'), secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await dev4.signIn()
  assert.ok(await dev4.fetchDesiredState())

  // Manual revoke still yields device-revoked
  await admin('POST', '/admin/api/devices/' + dev4.deviceId() + '/revoke')
  await assert.rejects(
    dev4.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'device-revoked',
    'manual device revoke yields device-revoked',
  )
  console.log('✓ device concurrency limits (default 1, reuse, kick_oldest, reject, multi, unlimited, manual revoke)')

  // ====================================================================
  // 2. Idle session timeout
  // ====================================================================
  assert.equal((await admin('PATCH', '/admin/api/organization', {
    maxDevicesPerUser: 1,
    deviceLimitPolicy: 'kick_oldest',
    idleTimeoutEnabled: true,
    idleTimeoutMinutes: 15,
  })).status, 200)

  const idleSession = new ServerSession({
    enrollment, home: join(work, 'alice-idle'), secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await idleSession.signIn()
  const idleState = await idleSession.fetchDesiredState()
  const idleKey = idleState.credentials.DSMATRIX_ORG_GATEWAY_KEY

  // Background polling (fetchDesiredState, reportStatus, sendAudit) does NOT bump last_active_at even outside the 30s throttle window
  const sessionRowBefore = await db.get("SELECT id, last_active_at FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND kind = 'client' AND revoked = 0", ['sec-org', idleSession.deviceId()])
  assert.ok(sessionRowBefore)
  const tenMinAgo = Date.now() - 10 * 60_000
  await db.run('UPDATE sessions SET last_active_at = $1 WHERE id = $2', [tenMinAgo, sessionRowBefore.id])
  await idleSession.fetchDesiredState()
  await idleSession.reportStatus({ revision: idleState.revision, result: 'applied', problems: [], clientVersion: '1.0.0', appliedAt: new Date().toISOString() })
  await idleSession.sendAudit([{ at: new Date().toISOString(), action: 'tool.denied', target: 'bash' }])
  const afterPolling = await db.get('SELECT last_active_at FROM sessions WHERE id = $1', [sessionRowBefore.id])
  assert.equal(Number(afterPolling.last_active_at), tenMinAgo, 'polling endpoints never refresh last_active_at')

  await db.run('UPDATE sessions SET last_active_at = $1 WHERE id = $2', [Date.now() - 16 * 60_000, sessionRowBefore.id])

  // Expired session fails fetchDesiredState, gateway LLM call, and watch
  const expiredLlm = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + idleKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(expiredLlm.status, 401, 'idle-expired device cannot call LLM gateway')
  await assert.rejects(
    idleSession.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'sign-in-required',
    'idle-expired client session requires sign-in again',
  )
  const idleAudits = (await admin('GET', '/admin/api/audit?action=session.idle_expired')).body
  assert.ok(idleAudits.some(e => e.target === sessionRowBefore.id), 'idle timeout is audited')

  // Cold-start prepare(false) preserves idle-expiry sign-in reason when session expired offline
  const coldHome = join(work, 'alice-cold')
  const coldSession = new ServerSession({
    enrollment, home: coldHome, secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await coldSession.signIn()
  const coldRow = await db.get("SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND kind = 'client' AND revoked = 0", ['sec-org', coldSession.deviceId()])
  await db.run('UPDATE sessions SET last_active_at = $1 WHERE id = $2', [Date.now() - 16 * 60_000, coldRow.id])
  const coldCtrlHome = join(work, 'alice-cold-ctrl')
  mkdirSync(join(coldCtrlHome, 'enterprise'), { recursive: true })
  writeFileSync(join(coldCtrlHome, 'enterprise', 'enrollment.json'), JSON.stringify(enrollment))
  writeFileSync(join(coldCtrlHome, 'enterprise', 'session.json'), readFileSync(join(coldHome, 'session.json')))
  writeFileSync(join(coldCtrlHome, 'enterprise', 'device.json'), readFileSync(join(coldHome, 'device.json')))
  const coldCtrl = createEnterpriseController({
    clientHome: coldCtrlHome,
    managedDir: join(work, 'empty-managed'),
    clientVersion: '1.0.0',
    chinese: () => true,
    policyPluginAvailable: () => false,
    secrets: () => PLAIN_CODEC,
    openBrowser: devBrowserFor('alice@sec.example'),
    runPluginCommand: async () => ({ ok: true }),
    dshVersion: () => '0.2.2',
    log: () => undefined,
  })
  const coldReadiness = await coldCtrl.prepare(false)
  assert.equal(coldReadiness.kind, 'sign-in')
  assert.ok(coldReadiness.reason && coldReadiness.reason.includes('session_idle_expired'), 'cold-start prepare(false) preserves sign-in-required reason')
  coldCtrl.stop()

  // Re-sign in and confirm activity heartbeat + LLM request + legacy unbound session fallback keep session alive
  await idleSession.signIn()
  const freshState = await idleSession.fetchDesiredState()
  const freshKey = freshState.credentials.DSMATRIX_ORG_GATEWAY_KEY
  const freshRow = await db.get("SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND kind = 'client' AND revoked = 0", ['sec-org', idleSession.deviceId()])
  await db.run('UPDATE sessions SET last_active_at = $1 WHERE id = $2', [Date.now() - 10 * 60_000, freshRow.id])
  await idleSession.reportActivity()
  const touchedRow = await db.get('SELECT last_active_at FROM sessions WHERE id = $1', [freshRow.id])
  assert.ok(Date.now() - Number(touchedRow.last_active_at) < 5_000, 'POST /v1/activity refreshes last_active_at')

  await db.run('UPDATE sessions SET last_active_at = $1, device_id = NULL WHERE id = $2', [Date.now() - 10 * 60_000, freshRow.id])
  const liveLlm = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + freshKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(liveLlm.status, 200, 'legacy unbound session still works through gateway and refreshes activity')
  const touchedByLlm = await db.get('SELECT last_active_at, device_id FROM sessions WHERE id = $1', [freshRow.id])
  assert.ok(Date.now() - Number(touchedByLlm.last_active_at) < 5_000, 'LLM gateway request refreshes last_active_at')
  assert.equal(touchedByLlm.device_id, idleSession.deviceId(), 'single legacy session is backfilled to device_id')

  // Bootstrap session respects idle timeout before real admin login closes bootstrap
  await db.run("UPDATE sessions SET last_active_at = $1 WHERE tenant_id = $2 AND kind = 'bootstrap' AND revoked = 0", [Date.now() - 16 * 60_000, 'sec-org'])
  const expiredBoot = await admin('GET', '/admin/api/me')
  assert.equal(expiredBoot.status, 401)
  assert.equal(expiredBoot.body.error, 'session_idle_expired', 'bootstrap session expires on idle timeout')
  const reBoot = await admin('POST', '/admin/api/session', { token: 'boot-sec-token' }, '')
  assert.equal(reBoot.status, 200)
  consoleCookie = extractCookie(reBoot.headers, 'dsmatrix_console')

  // EnterpriseController activity timer respects lock state, suspend/resume, and watchLoop terminal errors
  const ctrlHome = join(work, 'ctrl-idle')
  mkdirSync(join(ctrlHome, 'enterprise'), { recursive: true })
  writeFileSync(join(ctrlHome, 'enterprise', 'enrollment.json'), JSON.stringify(enrollment))
  let sysIdle = 0
  let sysLocked = false
  const ctrl = createEnterpriseController({
    clientHome: ctrlHome,
    managedDir: join(work, 'empty-managed'),
    clientVersion: '1.0.0',
    chinese: () => true,
    policyPluginAvailable: () => false,
    secrets: () => PLAIN_CODEC,
    openBrowser: devBrowserFor('alice@sec.example'),
    runPluginCommand: async () => ({ ok: true }),
    dshVersion: () => '0.2.2',
    pollIntervalMs: 60_000,
    activityIntervalMs: 80,
    systemIdleSeconds: () => sysIdle,
    isSystemLocked: () => sysLocked,
    log: () => undefined,
  })
  assert.equal((await ctrl.prepare(true)).kind, 'ready')
  let retiredCalls = 0
  let retiredSignal = null
  ctrl.startPolling((reason) => { retiredCalls += 1; retiredSignal = reason })
  await db.run("UPDATE sessions SET last_active_at = $1 WHERE tenant_id = $2 AND user_id = $3 AND kind = 'client' AND revoked = 0", [Date.now() - 10 * 60_000, 'sec-org', alice.id])
  let ctrlSession = null
  const hbDeadline = Date.now() + 2_000
  while (Date.now() < hbDeadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
    ctrlSession = await db.get("SELECT id, last_active_at FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND revoked = 0", ['sec-org', alice.id])
    if (ctrlSession && Date.now() - Number(ctrlSession.last_active_at) < 5_000) break
  }
  assert.ok(ctrlSession && Date.now() - Number(ctrlSession.last_active_at) < 5_000, 'active controller reports activity heartbeat')
  ctrl.setScreenLocked(true)
  ctrl.setSuspended(true)
  ctrl.setSuspended(false)
  sysIdle = 9999
  sysLocked = true
  await db.run('UPDATE sessions SET last_active_at = $1 WHERE id = $2', [Date.now() - 16 * 60_000, ctrlSession.id])
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.ok(retiredSignal && retiredSignal.kind === 'sign-in', 'locked idle controller does not heartbeat after resume and signs out via watch/tick')
  assert.equal(retiredCalls, 1, 'onRetired fires at most once')
  ctrl.stop()

  // Console session idle timeout (evaluation login keeps bootstrap open; switch consoleCookie to a fresh admin session)
  const loginAliceConsole = async () => {
    const res = await fetch(base + '/admin/login', { redirect: 'manual' })
    const flow = /name="flow" value="([^"]+)"/.exec(await res.text())?.[1]
    const done = await fetch(base + '/v1/auth/dev', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ flow, email: 'alice@sec.example' }),
    })
    return extractCookie(done.headers, 'dsmatrix_console')
  }
  const aliceConsoleCookie = await loginAliceConsole()
  assert.equal((await admin('GET', '/admin/api/bootstrap', undefined, '')).body.open, true, 'evaluation sign-in does not close the bootstrap token')
  assert.equal((await admin('GET', '/admin/api/me', undefined, consoleCookie)).status, 200, 'bootstrap session remains valid after evaluation sign-in')
  assert.equal((await admin('GET', '/admin/api/me', undefined, aliceConsoleCookie)).status, 200)
  await db.run("UPDATE sessions SET last_active_at = $1 WHERE tenant_id = $2 AND user_id = $3 AND kind = 'console' AND revoked = 0", [Date.now() - 16 * 60_000, 'sec-org', alice.id])
  const expiredConsole = await admin('GET', '/admin/api/me', undefined, aliceConsoleCookie)
  assert.equal(expiredConsole.status, 401)
  assert.equal(expiredConsole.body.error, 'session_idle_expired')
  consoleCookie = await loginAliceConsole()

  assert.equal((await admin('PATCH', '/admin/api/organization', { idleTimeoutEnabled: false })).status, 200)
  console.log('✓ idle session timeout (polling ignored, activity/LLM refreshes, lock stops heartbeat, console timeout)')

  // ====================================================================
  // 3. Standalone password authentication & password controls
  // ====================================================================
  assert.equal((await admin('PATCH', '/admin/api/organization', { passwordLoginEnabled: true })).status, 200)
  const identityInfo = (await admin('GET', '/admin/api/identity')).body
  assert.equal(identityInfo.passwordLoginEnabled, true)
  assert.ok(identityInfo.signIn.some(m => m.id === 'password'))

  // Weak password and missing email rejected
  assert.equal((await admin('POST', '/admin/api/users', { name: 'NoMail', password: 'Password1' })).status, 400)
  assert.equal((await admin('POST', '/admin/api/users', { name: 'Weak', email: 'weak@sec.example', password: 'onlyletters' })).status, 400)

  const bob = (await admin('POST', '/admin/api/users', {
    name: 'Bob', email: 'bob@sec.example', role: 'admin', password: 'InitPass123',
  })).body
  assert.equal(bob.has_password, true)
  assert.equal(bob.must_change_password, true)
  assert.equal(bob.password_hash, undefined, 'password_hash is never leaked by API')

  // 5 wrong password attempts lock the account; expired lockout resets counter instead of re-locking on 1st failure
  const lockPage = await fetch(base + '/v1/auth/authorize?response_type=code&client_id=dsmatrix&redirect_uri=' + encodeURIComponent('http://127.0.0.1:41234/callback') + '&code_challenge=' + 'a'.repeat(43) + '&code_challenge_method=S256&state=s1')
  const lockFlowCookie = extractCookie(lockPage.headers, 'dsmatrix_auth_flow')
  const lockFlow = /name="flow" value="([^"]+)"/.exec(await lockPage.text())?.[1]

  // Login CSRF: missing cookie or cross-site Origin rejected with 403
  const noCookieRes = await fetch(base + '/v1/auth/password', {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ flow: lockFlow, email: 'bob@sec.example', password: 'InitPass123' }),
  })
  assert.equal(noCookieRes.status, 403, 'password POST without dsmatrix_auth_flow cookie is rejected')
  const crossOriginRes = await fetch(base + '/v1/auth/password', {
    method: 'POST', redirect: 'manual', headers: { cookie: lockFlowCookie, origin: 'https://evil.example' },
    body: new URLSearchParams({ flow: lockFlow, email: 'bob@sec.example', password: 'InitPass123' }),
  })
  assert.equal(crossOriginRes.status, 403, 'cross-origin password POST is rejected')

  for (let i = 0; i < 5; i += 1) {
    const attempt = await fetch(base + '/v1/auth/password', {
      method: 'POST', redirect: 'manual', headers: { cookie: lockFlowCookie },
      body: new URLSearchParams({ flow: lockFlow, email: 'bob@sec.example', password: 'WrongPassword9' }),
    })
    assert.equal(attempt.status, 401)
  }
  const lockedAttempt = await fetch(base + '/v1/auth/password', {
    method: 'POST', redirect: 'manual', headers: { cookie: lockFlowCookie },
    body: new URLSearchParams({ flow: lockFlow, email: 'bob@sec.example', password: 'InitPass123' }),
  })
  assert.equal(lockedAttempt.status, 401)
  assert.match(await lockedAttempt.text(), /锁定|locked/i, 'correct password is also refused while locked')
  const lockedAudits = (await admin('GET', '/admin/api/audit?action=login.locked')).body
  assert.ok(lockedAudits.some(e => e.target === bob.id))

  // Simulate lockout expiry -> 1 wrong attempt resets counter to 1 instead of immediately re-locking
  await db.run('UPDATE users SET locked_until = $1 WHERE id = $2', [Date.now() - 1000, bob.id])
  const afterExpiryWrong = await fetch(base + '/v1/auth/password', {
    method: 'POST', redirect: 'manual', headers: { cookie: lockFlowCookie },
    body: new URLSearchParams({ flow: lockFlow, email: 'bob@sec.example', password: 'WrongPassword9' }),
  })
  assert.equal(afterExpiryWrong.status, 401)
  const bobAfterExpiry = await db.get('SELECT failed_login_attempts, locked_until FROM users WHERE id = $1', [bob.id])
  assert.equal(Number(bobAfterExpiry.failed_login_attempts), 1, 'expired lockout resets failed_login_attempts to 1')
  assert.equal(bobAfterExpiry.locked_until, null)

  assert.equal((await admin('POST', '/admin/api/users/' + bob.id + '/unlock')).status, 200)

  // Forced initial password change error paths (mismatch, weak, unchanged) + successful change + replay refusal
  const initPage = await fetch(base + '/v1/auth/authorize?response_type=code&client_id=dsmatrix&redirect_uri=' + encodeURIComponent('http://127.0.0.1:41234/callback') + '&code_challenge=' + 'b'.repeat(43) + '&code_challenge_method=S256&state=s2')
  const initCookie = extractCookie(initPage.headers, 'dsmatrix_auth_flow')
  const initFlow = /name="flow" value="([^"]+)"/.exec(await initPage.text())?.[1]
  const mustChangeRes = await fetch(base + '/v1/auth/password', {
    method: 'POST', redirect: 'manual', headers: { cookie: initCookie },
    body: new URLSearchParams({ flow: initFlow, email: 'bob@sec.example', password: 'InitPass123' }),
  })
  assert.equal(mustChangeRes.status, 200)
  const mustChangeHtml = await mustChangeRes.text()
  assert.ok(mustChangeHtml.includes('<!--email_off-->') && mustChangeHtml.includes('<!--/email_off-->'), 'auth pages must disable CDN email obfuscation under strict CSP')
  assert.ok(mustChangeHtml.includes('bob&#64;sec.example') && !mustChangeHtml.includes('bob@sec.example'), 'forced password change page must entity-encode @ to prevent CDN [email protected] links')
  for (const [np, cp] of [['BobSecret99', 'BobSecret00'], ['short1', 'short1'], ['InitPass123', 'InitPass123']]) {
    const retryChange = await fetch(base + '/v1/auth/password/change', {
      method: 'POST', redirect: 'manual', headers: { cookie: initCookie },
      body: new URLSearchParams({ flow: initFlow, new_password: np, confirm_password: cp }),
    })
    assert.equal(retryChange.status, 400, 'invalid forced password change stays on change page')
  }
  const doneChange = await fetch(base + '/v1/auth/password/change', {
    method: 'POST', redirect: 'manual', headers: { cookie: initCookie },
    body: new URLSearchParams({ flow: initFlow, new_password: 'BobSecret99', confirm_password: 'BobSecret99' }),
  })
  assert.equal(doneChange.status, 302)
  // Replaying consumed flow is rejected
  const replayChange = await fetch(base + '/v1/auth/password/change', {
    method: 'POST', redirect: 'manual', headers: { cookie: initCookie },
    body: new URLSearchParams({ flow: initFlow, new_password: 'BobSecret101', confirm_password: 'BobSecret101' }),
  })
  assert.equal(replayChange.status, 400, 'replaying consumed change flow is rejected')

  // Client sign-in with updated password
  let bobPassword = 'BobSecret99'
  const bobClient = new ServerSession({
    enrollment, home: join(work, 'bob-client'), secrets: PLAIN_CODEC, openBrowser: passwordBrowser('bob@sec.example', () => bobPassword), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await bobClient.signIn()
  assert.equal(bobClient.user().email, 'bob@sec.example')
  const bobClientKey = (await bobClient.fetchDesiredState()).credentials.DSMATRIX_ORG_GATEWAY_KEY
  const bobAfterChange = (await admin('GET', '/admin/api/users')).body.find(u => u.id === bob.id)
  assert.equal(bobAfterChange.must_change_password, false)

  // Console sign-in with new password + self-service password change (revokes bobClient session AND bobClient gateway key)
  assert.equal((await admin('GET', '/admin/api/bootstrap', undefined, '')).body.open, true)
  const bobConsolePage = await fetch(base + '/admin/login?idp=password')
  assert.equal(bobConsolePage.headers.get('referrer-policy'), 'same-origin')
  const bobConsoleCookie = extractCookie(bobConsolePage.headers, 'dsmatrix_auth_flow')
  const bobConsoleFlow = /name="flow" value="([^"]+)"/.exec(await bobConsolePage.text())?.[1]
  const bobConsoleDone = await fetch(base + '/v1/auth/password', {
    method: 'POST', redirect: 'manual',
    headers: { cookie: bobConsoleCookie, origin: base, 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams({ flow: bobConsoleFlow, email: 'bob@sec.example', password: 'BobSecret99' }),
  })
  assert.equal(bobConsoleDone.status, 302)
  assert.equal((await admin('GET', '/admin/api/bootstrap', undefined, '')).body.open, false, 'formal password sign-in closes the bootstrap token')
  const devLoginPage = await fetch(base + '/admin/login?idp=dev')
  assert.equal(devLoginPage.headers.get('referrer-policy'), 'same-origin')
  const devLoginFlow = /name="flow" value="([^"]+)"/.exec(await devLoginPage.text())?.[1]
  const nullOriginDev = await fetch(base + '/v1/auth/dev', {
    method: 'POST', redirect: 'manual',
    headers: { origin: 'null', 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams({ flow: devLoginFlow, email: 'alice@sec.example' }),
  })
  assert.equal(nullOriginDev.status, 403)
  assert.equal((await nullOriginDev.json()).error, 'cross_site_request')
  const sameOriginDev = await fetch(base + '/v1/auth/dev', {
    method: 'POST', redirect: 'manual',
    headers: { origin: base, 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams({ flow: devLoginFlow, email: 'alice@sec.example' }),
  })
  assert.equal(sameOriginDev.status, 302)
  const bobCookie = extractCookie(bobConsoleDone.headers, 'dsmatrix_console')
  assert.equal((await admin('GET', '/admin/api/me', undefined, bobCookie)).body.hasPassword, true)
  // Wrong current password on self-service change is rejected and audited
  assert.equal((await admin('POST', '/admin/api/me/password', { currentPassword: 'WrongCurrent1', newPassword: 'BobSecret100' }, bobCookie)).status, 400)
  assert.equal((await admin('POST', '/admin/api/me/password', { currentPassword: 'BobSecret99', newPassword: 'BobSecret100' }, bobCookie)).status, 200)
  bobPassword = 'BobSecret100'
  await assert.rejects(bobClient.fetchDesiredState(), error => error instanceof SessionError && error.kind === 'sign-in-required')
  const bobRevokedKeyRes = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bobClientKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(bobRevokedKeyRes.status, 401, 'self-service password change revokes other devices gateway keys')

  // Client POST /v1/account/password + cross-device token mismatch check
  await bobClient.signIn()
  const bobSessionJson = JSON.parse(readFileSync(join(work, 'bob-client', 'session.json'), 'utf8'))
  const bobDeviceJson = JSON.parse(readFileSync(join(work, 'bob-client', 'device.json'), 'utf8'))
  const bobTokenRes = await fetch(base + API.token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: bobSessionJson.sealed, client_id: 'dsmatrix' }),
  })
  assert.equal(bobTokenRes.status, 200)
  const bobAccessToken = (await bobTokenRes.json()).access_token
  const changeBody = JSON.stringify({ currentPassword: 'BobSecret100', newPassword: 'BobSecret200' })
  const bobPrivKey = createPrivateKey(bobDeviceJson.privateKey)
  const changeAccountRes = await fetch(base + API.changePassword, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + bobAccessToken,
      'content-type': 'application/json',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      [DEVICE_ID_HEADER]: bobDeviceJson.deviceId,
      [DEVICE_PROOF_HEADER]: createDeviceProof(bobPrivKey, 'POST', API.changePassword, Date.now(), changeBody),
    },
    body: changeBody,
  })
  assert.equal(changeAccountRes.status, 200, 'POST /v1/account/password changes own password')

  // Directory-synced member has no password by default, can receive one as fallback, and can be cleared
  await db.run(
    "INSERT INTO users (id, tenant_id, name, email, role, status, source, external_id, attributes, created_at, updated_at) VALUES ('usr_dir_1', 'sec-org', 'Dir User', 'dir@sec.example', 'member', 'active', 'feishu', 'ext_1', '{}', $1, $1)",
    [Date.now()],
  )
  // Regular member cannot open console even with valid password
  assert.equal((await admin('POST', '/admin/api/users/usr_dir_1/password', { password: 'Fallback99', mustChangePassword: false })).status, 200)
  const memberConsolePage = await fetch(base + '/admin/login?idp=password')
  const memberConsoleCookie = extractCookie(memberConsolePage.headers, 'dsmatrix_auth_flow')
  const memberConsoleFlow = /name="flow" value="([^"]+)"/.exec(await memberConsolePage.text())?.[1]
  const memberConsoleAttempt = await fetch(base + '/v1/auth/password', {
    method: 'POST', redirect: 'manual', headers: { cookie: memberConsoleCookie },
    body: new URLSearchParams({ flow: memberConsoleFlow, email: 'dir@sec.example', password: 'Fallback99' }),
  })
  assert.equal(memberConsoleAttempt.status, 403, 'regular member cannot sign in to console with password')

  const dirClient = new ServerSession({
    enrollment, home: join(work, 'dir-client'), secrets: PLAIN_CODEC, openBrowser: passwordBrowser('dir@sec.example', 'Fallback99'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await dirClient.signIn()
  assert.equal(dirClient.user().email, 'dir@sec.example')
  assert.equal((await admin('DELETE', '/admin/api/users/usr_dir_1/password')).status, 200)
  const clearedUser = (await admin('GET', '/admin/api/users')).body.find(u => u.id === 'usr_dir_1')
  assert.equal(clearedUser.has_password, false)

  // DSMATRIX_PASSWORD_LOGIN=1 alone satisfies server config sign-in requirement
  const standaloneCfg = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'z'.repeat(40),
    DSMATRIX_PASSWORD_LOGIN: '1',
  })
  assert.equal(standaloneCfg.passwordLogin, true)

  console.log('✓ standalone password auth (strength, lockout, unlock, forced change, self-change, directory fallback, standalone config)')

  // --- Stage 5 integration checks: zero-config bootstrap startup, 3-state password policy, single-page console login, anti-lockout ---
  const noMethodDb = await openDb('sqlite:' + join(work, 'no-method.sqlite'))
  try {
    const noMethodCfg = loadConfig({
      PORT: '0',
      DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
      DSMATRIX_SERVER_SECRET: 'z'.repeat(40),
      DSMATRIX_GATEWAY: 'none',
    })
    await assert.rejects(
      () => createApp({ config: noMethodCfg, db: noMethodDb }),
      /configure a sign-in/,
      'createApp must refuse startup when neither env nor DB nor bootstrap token provides a sign-in method',
    )
  } finally {
    await noMethodDb.close()
  }

  // Bootstrap-only startup (zero SSO/password/dev in .env) -> configure admins_only + admin password -> restart without bootstrap token or dev login
  const bootDbPath = 'sqlite:' + join(work, 'boot-flow.sqlite')
  const bootDb1 = await openDb(bootDbPath)
  const bootCfg1 = loadConfig({
    PORT: '0',
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'b'.repeat(40),
    DSMATRIX_TENANT_ID: 'boot-org',
    DSMATRIX_BOOTSTRAP_TOKEN: 'boot-only-token',
    DSMATRIX_GATEWAY: 'none',
  })
  const bootApp1 = await createApp({ config: bootCfg1, db: bootDb1 })
  try {
    const bootBase = await bootApp1.listen()
    bootCfg1.publicUrl = bootBase
    const bSess = await fetch(bootBase + '/admin/api/session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'boot-only-token' }),
    })
    assert.equal(bSess.status, 200)
    const bCookie = extractCookie(bSess.headers, 'dsmatrix_console')
    const bAdmin = async (method, path, body) => {
      const res = await fetch(bootBase + path, {
        method,
        headers: { cookie: bCookie, ...body !== undefined && { 'content-type': 'application/json' } },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: res.status, body: await res.json().catch(() => null), headers: res.headers }
    }

    // Enable admins_only break-glass password mode and create first admin with mustChangePassword=true
    const modeRes = await bAdmin('PATCH', '/admin/api/organization', { passwordLoginMode: 'admins_only' })
    assert.equal(modeRes.status, 200)
    assert.equal(modeRes.body.passwordLoginMode, 'admins_only')
    assert.equal(modeRes.body.passwordLoginEnabled, false)

    const createdAdmin = await bAdmin('POST', '/admin/api/users', {
      name: 'Break Glass Admin', email: 'bg@boot.example', role: 'admin',
      password: 'InitPassword1', mustChangePassword: true,
    })
    assert.equal(createdAdmin.status, 200)
    const createdMember = await bAdmin('POST', '/admin/api/users', {
      name: 'Regular Member', email: 'mem@boot.example', role: 'member',
      password: 'MemberPass1', mustChangePassword: false,
    })
    assert.equal(createdMember.status, 200)

    // Client /v1/discovery hides password in admins_only mode; console /admin/api/bootstrap shows password with scope=admins_only
    const discRes = await fetch(bootBase + '/v1/discovery')
    const discBody = await discRes.json()
    assert.equal(discBody.signIn.some(m => m.id === 'password'), false, 'admins_only must hide password from client discovery')
    const bsBody = await (await fetch(bootBase + '/admin/api/bootstrap')).json()
    assert.equal(bsBody.passwordLoginMode, 'admins_only')
    assert.equal(bsBody.signIn.find(m => m.id === 'password')?.scope, 'admins_only')

    assert.equal((await bootApp1.signInSummary()).bootstrapOpen, true, 'signInSummary reports bootstrapOpen=true before formal admin login')
    // Client password login is rejected in admins_only mode
    const clientFlow = await bootApp1.auth.startFlow('client', { redirect: 'http://127.0.0.1:4321/callback', state: 'st1', challenge: 'x'.repeat(43) })
    await assert.rejects(
      () => bootApp1.auth.passwordLogin(clientFlow.id, 'bg@boot.example', 'InitPassword1'),
      err => err.code === 'password_login_disabled',
      'client flow must reject password login when passwordLoginMode is admins_only',
    )

    // Single-page console login: wrong password -> 401; regular member -> 403; admin -> must_change_password -> change -> closes bootstrap
    const loginFlowCount = async () => Number((await bootDb1.get('SELECT COUNT(*) AS n FROM login_flows'))?.n ?? 0)
    const flowsBeforeFailedLogins = await loginFlowCount()
    const badPwRes = await fetch(bootBase + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'bg@boot.example', password: 'WrongPassword9' }),
    })
    assert.equal(badPwRes.status, 401)
    assert.equal((await badPwRes.json()).error, 'invalid_credentials')

    const memLoginRes = await fetch(bootBase + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'mem@boot.example', password: 'MemberPass1' }),
    })
    assert.equal(memLoginRes.status, 403)
    assert.equal((await memLoginRes.json()).error, 'not_an_administrator')
    assert.equal(await loginFlowCount(), flowsBeforeFailedLogins, 'failed single-page logins must not leave login_flows rows behind')

    const mustChangeRes = await fetch(bootBase + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'bg@boot.example', password: 'InitPassword1' }),
    })
    assert.equal(mustChangeRes.status, 200)
    const mustChangeBody = await mustChangeRes.json()
    assert.equal(mustChangeBody.status, 'must_change_password')
    const flowCookie = extractCookie(mustChangeRes.headers, 'dsmatrix_auth_flow')
    assert.ok(flowCookie)

    const changedRes = await fetch(bootBase + '/admin/api/login/password/change', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: flowCookie },
      body: JSON.stringify({ flowId: mustChangeBody.flowId, newPassword: 'FinalAdmin99', confirmPassword: 'FinalAdmin99' }),
    })
    assert.equal(changedRes.status, 200)
    assert.equal((await changedRes.json()).status, 'ok')
    assert.ok(extractCookie(changedRes.headers, 'dsmatrix_console'))
    assert.equal(await bootApp1.auth.bootstrapOpen(), false, 'formal console password login closes bootstrap')
    assert.equal((await bootApp1.signInSummary()).bootstrapOpen, false, 'signInSummary reports bootstrapOpen=false once initialized')
  } finally {
    await bootApp1.close()
  }

  // Restart the SAME database with NO DSMATRIX_BOOTSTRAP_TOKEN and NO DSMATRIX_DEV_LOGIN and NO .env SSO -> succeeds using DB passwordLoginMode
  const bootDb2 = await openDb(bootDbPath)
  const bootCfg2 = loadConfig({
    PORT: '0',
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'b'.repeat(40),
    DSMATRIX_TENANT_ID: 'boot-org',
    DSMATRIX_GATEWAY: 'none',
  })
  const bootApp2 = await createApp({ config: bootCfg2, db: bootDb2 })
  try {
    const bootBase2 = await bootApp2.listen()
    bootCfg2.publicUrl = bootBase2
    const loginRes = await fetch(bootBase2 + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'bg@boot.example', password: 'FinalAdmin99' }),
    })
    assert.equal(loginRes.status, 200)
    const adminCookie2 = extractCookie(loginRes.headers, 'dsmatrix_console')
    const admin2 = async (method, path, body) => {
      const res = await fetch(bootBase2 + path, {
        method,
        headers: { cookie: adminCookie2, ...body !== undefined && { 'content-type': 'application/json' } },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }

    // Anti-lockout: cannot turn off password login when it is the only formal method
    const lockOff = await admin2('PATCH', '/admin/api/organization', { passwordLoginMode: 'off' })
    assert.equal(lockOff.status, 409)
    assert.equal(lockOff.body.error, 'last_sign_in_method')

    // Anti-lockout: cannot clear the last active administrator's password when no SSO exists
    const bgUser = (await admin2('GET', '/admin/api/users')).body.find(u => u.email === 'bg@boot.example')
    const lockClear = await admin2('DELETE', '/admin/api/users/' + bgUser.id + '/password')
    assert.equal(lockClear.status, 409)
    assert.equal(lockClear.body.error, 'last_password_admin')

    const backupAdmin = await admin2('POST', '/admin/api/users', {
      name: 'Backup Admin', email: 'backup@boot.example', role: 'admin',
      password: 'BackupPass1', mustChangePassword: false,
    })
    assert.equal(backupAdmin.status, 200)
    const backupLoginRes = await fetch(bootBase2 + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'backup@boot.example', password: 'BackupPass1' }),
    })
    assert.equal(backupLoginRes.status, 200)
    const backupCookie = extractCookie(backupLoginRes.headers, 'dsmatrix_console')
    assert.ok(backupCookie)
    const backupAdminApi = async (method, path, body) => {
      const res = await fetch(bootBase2 + path, {
        method,
        headers: { cookie: backupCookie, ...body !== undefined && { 'content-type': 'application/json' } },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }
    assert.equal((await admin2('DELETE', '/admin/api/users/' + backupAdmin.body.id + '/password')).status, 200)
    const demoteLastPasswordAdmin = await backupAdminApi('PATCH', '/admin/api/users/' + bgUser.id, { role: 'member' })
    assert.equal(demoteLastPasswordAdmin.status, 409)
    assert.equal(demoteLastPasswordAdmin.body.error, 'last_password_admin')

    const csvDemoteRes = await fetch(bootBase2 + '/admin/api/users/import', {
      method: 'POST', headers: { cookie: backupCookie, 'content-type': 'text/csv' },
      body: 'name,email,department,role\nBreak Glass Admin,bg@boot.example,,member\n',
    })
    assert.equal(csvDemoteRes.status, 200)
    const csvDemoteBody = await csvDemoteRes.json()
    assert.equal(csvDemoteBody.errors.length, 1)
    const bgAfterDemoteAttempts = (await admin2('GET', '/admin/api/users')).body.find(u => u.id === bgUser.id)
    assert.equal(bgAfterDemoteAttempts.role, 'admin')

    const raceAdmin = await admin2('POST', '/admin/api/users', {
      name: 'Race Admin', email: 'race@boot.example', role: 'admin',
      password: 'RacePass1', mustChangePassword: false,
    })
    assert.equal(raceAdmin.status, 200)
    const [raceDemote, raceClear] = await Promise.all([
      backupAdminApi('PATCH', '/admin/api/users/' + bgUser.id, { role: 'member' }),
      backupAdminApi('DELETE', '/admin/api/users/' + raceAdmin.body.id + '/password'),
    ])
    assert.deepEqual([raceDemote.status, raceClear.status].sort(), [200, 409])
    const passwordAdminRow = await bootDb2.get("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND role = 'admin' AND status = 'active' AND password_hash IS NOT NULL AND password_hash <> ''", [bootApp2.store.tenantId])
    assert.ok(Number(passwordAdminRow?.n ?? 0) >= 1, 'concurrent admin mutations must not remove the last password-holding administrator')

    // A merely configured but never proven OIDC provider must not count as a
    // usable formal sign-in method when the password fallback is removed.
    const addOidc = await backupAdminApi('PUT', '/admin/api/identity/oidc', {
      issuer: 'http://127.0.0.1:9998', clientId: 'cid-1', label: 'Temp SSO',
    })
    assert.equal(addOidc.status, 200)
    const unverifiedOff = await backupAdminApi('PATCH', '/admin/api/organization', { passwordLoginMode: 'off' })
    assert.equal(unverifiedOff.status, 409)
    assert.equal(unverifiedOff.body.error, 'sign_in_method_unverified')

    const provenOidc = {
      issuer: 'http://127.0.0.1:9998', clientId: 'cid-1', scopes: 'openid profile email', label: 'Temp SSO',
      trustEmail: false, fetchUserInfo: true,
    }
    await bootDb2.run('INSERT INTO external_identities (tenant_id, provider, subject, user_id, created_at) VALUES ($1, $2, $3, $4, $5)', [
      bootApp2.store.tenantId, 'oidc', 'backup-at-idp', backupAdmin.body.id, Date.now(),
    ])
    await bootDb2.run('INSERT INTO auth_method_verifications (tenant_id, provider, user_id, config_hash, verified_at) VALUES ($1, $2, $3, $4, $5)', [
      bootApp2.store.tenantId, 'oidc', backupAdmin.body.id, identityConfigFingerprint('b'.repeat(40), provenOidc), Date.now(),
    ])
    const identityHealth = await backupAdminApi('GET', '/admin/api/identity')
    assert.equal(identityHealth.status, 200)
    assert.equal(identityHealth.body.authHealth.verifiedSsoAdminCount, 1)
    assert.equal((await backupAdminApi('PATCH', '/admin/api/organization', { passwordLoginMode: 'off' })).status, 200)
    const lockDelOidc = await backupAdminApi('DELETE', '/admin/api/identity/oidc')
    assert.equal(lockDelOidc.status, 409)
    assert.equal(lockDelOidc.body.error, 'last_sign_in_method')
    const replaceLastVerified = await backupAdminApi('PUT', '/admin/api/identity/oidc', {
      issuer: 'http://127.0.0.1:9998', clientId: 'cid-2', label: 'Temp SSO',
    })
    assert.equal(replaceLastVerified.status, 409, 'the last verified SSO configuration cannot be invalidated while password fallback is off')
    assert.equal(replaceLastVerified.body.error, 'sso_reverification_required')

    // Legacy boolean writes cannot silently round-trip administrators-only mode
    // back to off; an explicit three-state mode is required. `true` remains the
    // historical "everyone may use passwords" meaning.
    assert.equal((await backupAdminApi('PATCH', '/admin/api/organization', { passwordLoginMode: 'admins_only' })).status, 200)
    const legacyFalse = await backupAdminApi('PATCH', '/admin/api/organization', { passwordLoginEnabled: false })
    assert.equal(legacyFalse.status, 400)
    assert.equal(legacyFalse.body.error, 'password_login_mode_required')
    const legacyTrue = await backupAdminApi('PATCH', '/admin/api/organization', { passwordLoginEnabled: true })
    assert.equal(legacyTrue.status, 200)
    assert.equal(legacyTrue.body.passwordLoginMode, 'all')
    assert.equal((await backupAdminApi('PATCH', '/admin/api/organization', { passwordLoginMode: 'admins_only' })).status, 200)

    // Changing the OIDC configuration invalidates the earlier proof, even
    // though a provider configuration still exists.
    const changeOidc = await backupAdminApi('PUT', '/admin/api/identity/oidc', {
      issuer: 'http://127.0.0.1:9998', clientId: 'cid-2', label: 'Temp SSO',
    })
    assert.equal(changeOidc.status, 200)
    const staleProofOff = await backupAdminApi('PATCH', '/admin/api/organization', { passwordLoginMode: 'off' })
    assert.equal(staleProofOff.status, 409)
    assert.equal(staleProofOff.body.error, 'sign_in_method_unverified')
    assert.equal((await backupAdminApi('DELETE', '/admin/api/identity/oidc')).status, 200, 'a password fallback lets IT remove an unproven SSO configuration')
  } finally {
    await bootApp2.close()
  }

  // Single-page dev login does NOT close bootstrap_closed_at
  const devDb = await openDb('sqlite:' + join(work, 'dev-login.sqlite'))
  const devCfg = loadConfig({
    PORT: '0',
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'd'.repeat(40),
    DSMATRIX_TENANT_ID: 'dev-org',
    DSMATRIX_DEV_LOGIN: '1',
    DSMATRIX_BOOTSTRAP_TOKEN: 'dev-boot',
    DSMATRIX_GATEWAY: 'none',
  })
  const devApp = await createApp({ config: devCfg, db: devDb })
  try {
    const devBase = await devApp.listen()
    devCfg.publicUrl = devBase
    await devApp.store.createUser({ name: 'Dev Admin', email: 'dev@dev.example', role: 'admin' })
    const devRes = await fetch(devBase + '/admin/api/login/dev', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'dev@dev.example' }),
    })
    assert.equal(devRes.status, 200)
    const devCookie = extractCookie(devRes.headers, 'dsmatrix_console')
    assert.ok(devCookie)
    assert.equal(await devApp.auth.bootstrapOpen(), true, 'dev login must not close bootstrap')
    const devAdmin = async (method, path, body) => {
      const res = await fetch(devBase + path, {
        method,
        headers: { cookie: devCookie, ...body !== undefined && { 'content-type': 'application/json' } },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      return { status: res.status, body: await res.json().catch(() => null) }
    }
    const devLoginFlowCount = async () => Number((await devDb.get('SELECT COUNT(*) AS n FROM login_flows'))?.n ?? 0)
    const flowsBeforeDisabledPasswordLogin = await devLoginFlowCount()
    const disabledPasswordRes = await fetch(devBase + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: '', password: '' }),
    })
    assert.equal(disabledPasswordRes.status, 403)
    assert.equal((await disabledPasswordRes.json()).error, 'password_login_disabled')
    assert.equal(await devLoginFlowCount(), flowsBeforeDisabledPasswordLogin, 'disabled password login must not create login_flows rows')

    assert.equal((await devAdmin('PATCH', '/admin/api/organization', { passwordLoginMode: 'admins_only' })).status, 200)
    assert.equal((await devAdmin('POST', '/admin/api/users', {
      name: 'Dev Backup', email: 'dev-backup@dev.example', role: 'admin', password: 'DevAdmin99', mustChangePassword: false,
    })).status, 200)
    // S2-1: under admins_only, auditor and delegated KB manager cannot sign in with password; real admins can.
    const audUser = (await devAdmin('POST', '/admin/api/users', {
      name: 'Dev Auditor', email: 'dev-auditor@dev.example', role: 'auditor', password: 'DevAuditor99', mustChangePassword: false,
    })).body
    const kbMgrUser = (await devAdmin('POST', '/admin/api/users', {
      name: 'Dev KB Mgr', email: 'dev-kbmgr@dev.example', role: 'member', canCreateKbSpace: true, password: 'DevKbMgr99', mustChangePassword: false,
    })).body
    assert.ok(audUser.id && kbMgrUser.id)
    const adminPwOk = await fetch(devBase + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'dev-backup@dev.example', password: 'DevAdmin99' }),
    })
    assert.equal(adminPwOk.status, 200, 'real admin can sign in with password under admins_only')
    const audPwRefused = await fetch(devBase + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'dev-auditor@dev.example', password: 'DevAuditor99' }),
    })
    assert.equal(audPwRefused.status, 403, 'auditor cannot sign in with password under admins_only')
    assert.equal((await audPwRefused.json()).error, 'password_login_disabled')
    const kbMgrPwRefused = await fetch(devBase + '/admin/api/login/password', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'dev-kbmgr@dev.example', password: 'DevKbMgr99' }),
    })
    assert.equal(kbMgrPwRefused.status, 403, 'delegated KB manager cannot sign in with password under admins_only')
    assert.equal((await kbMgrPwRefused.json()).error, 'password_login_disabled')
    // S2-3: privileged user already linked to one IdP cannot be claimed by another provider via email matching.
    const linkedAdmin = (await devAdmin('POST', '/admin/api/users', {
      name: 'Linked Admin', email: 'linked-admin@dev.example', role: 'admin',
    })).body
    await devApp.store.linkIdentity(linkedAdmin.id, 'oidc', 'oidc-sub-1')
    const crossProviderRes = await fetch(devBase + '/admin/api/login/dev', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'linked-admin@dev.example' }),
    })
    assert.equal(crossProviderRes.status, 403, 'privileged user already linked to another IdP must refuse cross-provider claim')
    assert.equal((await crossProviderRes.json()).error, 'identity_conflict')
    await devDb.run('UPDATE tenants SET bootstrap_closed_at = $1 WHERE id = $2', [Date.now(), devApp.store.tenantId])
    const devBypassAttempt = await devAdmin('PATCH', '/admin/api/organization', { passwordLoginMode: 'off' })
    assert.equal(devBypassAttempt.status, 409, 'DSMATRIX_DEV_LOGIN must not bypass formal sign-in lockout protection')
    assert.equal(devBypassAttempt.body.error, 'last_sign_in_method')

  } finally {
    await devApp.close()
  }

  console.log('✓ zero-config bootstrap startup, 3-state password policy, single-page console login, dev-login guard, and anti-lockout verified')

  // ====================================================================
  // 8. Fine-grained 401 session errors: clock_skew, unknown_device,
  //    password_reset, email_changed, refresh_reused, and gateway enforcement
  //    when idle timeout is disabled
  // ====================================================================
  assert.equal((await admin('PATCH', '/admin/api/organization', {
    maxDevicesPerUser: 5,
    idleTimeoutEnabled: false,
  })).status, 200)

  const diagHome = join(work, 'alice-diag')
  const diagSession = new ServerSession({
    enrollment, home: diagHome, secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
    chinese: () => true,
  })
  await diagSession.signIn()
  const diagDeviceId = diagSession.deviceId()
  const diagDeviceFile = join(diagHome, 'device.json')
  const diagSessionFile = join(diagHome, 'session.json')
  const diagDeviceRec = JSON.parse(readFileSync(diagDeviceFile, 'utf8'))
  const diagSessionRec = JSON.parse(readFileSync(diagSessionFile, 'utf8'))
  const diagPrivKey = createPrivateKey(diagDeviceRec.privateKey)

  // 8a. Valid signature with skewed timestamp -> 401 clock_skew with serverTime; session.json preserved
  const diagTokRes = await fetch(base + API.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: diagSessionRec.sealed, client_id: 'dsmatrix' }),
  })
  assert.equal(diagTokRes.status, 200)
  const diagTokBody = await diagTokRes.json()
  writeFileSync(diagSessionFile, JSON.stringify({ ...diagSessionRec, sealed: diagTokBody.refresh_token }))
  const skewedRes = await fetch(base + API.desiredState, {
    headers: {
      authorization: 'Bearer ' + diagTokBody.access_token,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      'x-dsmatrix-device-id': diagDeviceId,
      'x-dsmatrix-device-proof': createDeviceProof(diagPrivKey, 'GET', API.desiredState, Date.now() - 10 * 60_000, ''),
    },
  })
  assert.equal(skewedRes.status, 401)
  const skewedBody = await skewedRes.json()
  assert.equal(skewedBody.error, 'clock_skew')
  assert.equal(typeof skewedBody.serverTime, 'number')

  // Simulate ServerSession receiving clock_skew: must NOT delete session.json
  const skewClient = new ServerSession({
    enrollment, home: diagHome, secrets: PLAIN_CODEC, openBrowser: devBrowserFor('alice@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
    fetchImpl: async (url, init) => {
      if (String(url).includes(API.desiredState)) {
        return new Response(JSON.stringify({ error: 'clock_skew', serverTime: Date.now() + 10 * 60_000 }), { status: 401, headers: { 'content-type': 'application/json' } })
      }
      return fetch(url, init)
    },
  })
  await assert.rejects(
    skewClient.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'network' && error.code === 'clock_skew',
    'clock_skew must surface as network SessionError without destroying session.json',
  )
  assert.equal(existsSync(diagSessionFile), true, 'session.json must remain intact on clock_skew')

  // 8b. unknown_device -> ServerSession clears both session.json and device.json and re-enrolls cleanly
  const savedDeviceJson = readFileSync(diagDeviceFile, 'utf8')
  writeFileSync(diagDeviceFile, JSON.stringify({ ...diagDeviceRec, deviceId: 'dev_nonexistent_test' }))
  await assert.rejects(
    diagSession.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'sign-in-required' && error.code === 'unknown_device',
    'unknown_device must propagate exact error code',
  )
  assert.equal(existsSync(diagSessionFile), false, 'session.json removed on unknown_device')
  assert.equal(existsSync(diagDeviceFile), false, 'device.json removed on unknown_device')
  await diagSession.signIn()
  assert.ok(await diagSession.fetchDesiredState(), 're-sign-in after unknown_device re-enrols cleanly')
  assert.ok(savedDeviceJson.length > 0)

  // 8c. Idle timeout OFF + session revoked -> gateway key rejected with 401 session_expired immediately
  //     and idle-timed-out revoked session continues to report session_idle_expired.
  const aliceAfterDiag = await diagSession.fetchDesiredState()
  const aliceGwKey = aliceAfterDiag.credentials?.DSMATRIX_ORG_GATEWAY_KEY
  assert.ok(aliceGwKey, 'expected alice gateway key for gateway session check')
  const activeGwRow = await db.get("SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND kind = 'client' AND revoked = 0", ['sec-org', diagSession.deviceId()])
  assert.ok(activeGwRow)
  await db.run("UPDATE sessions SET revoked = 1, revoked_reason = 'password_reset' WHERE id = $1", [activeGwRow.id])
  const gwRes = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + aliceGwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(gwRes.status, 401, 'revoked session must be rejected by gateway even when idle timeout is disabled')
  const gwBody = await gwRes.json()
  assert.equal(gwBody.error?.code, 'session_expired')

  // Bug 3: already-revoked idle_timeout session still reports session_idle_expired through gateway
  await db.run("UPDATE sessions SET revoked = 1, revoked_reason = 'idle_timeout' WHERE id = $1", [activeGwRow.id])
  const idleGwRes = await fetch(base + '/llm/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + aliceGwKey, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(idleGwRes.status, 401)
  assert.equal((await idleGwRes.json()).error?.code, 'session_idle_expired', 'already-revoked idle_timeout session must keep reporting session_idle_expired')

  // Bug 2: authenticate() maps revoked_reason=user_disabled to 403 user_disabled while access_tokens row still exists
  await diagSession.signIn()
  const diagBeforeDisable = JSON.parse(readFileSync(diagSessionFile, 'utf8'))
  const disableTok = await (await fetch(base + API.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: diagBeforeDisable.sealed, client_id: 'dsmatrix' }),
  })).json()
  writeFileSync(diagSessionFile, JSON.stringify({ ...diagBeforeDisable, sealed: disableTok.refresh_token }))
  const disableRow = await db.get("SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND kind = 'client' AND revoked = 0", ['sec-org', diagSession.deviceId()])
  assert.ok(disableRow)
  await db.run("UPDATE sessions SET revoked = 1, revoked_reason = 'user_disabled' WHERE id = $1", [disableRow.id])
  const disabledRaceRes = await fetch(base + API.desiredState, {
    headers: { authorization: 'Bearer ' + disableTok.access_token, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
  })
  assert.equal(disabledRaceRes.status, 403, 'access token backed by user_disabled session must return 403')
  assert.equal((await disabledRaceRes.json()).error, 'user_disabled')

  // 8d. Admin password reset & email change yield exact revoked_reason and error codes,
  //     and Bug 1: resetting password does NOT overwrite an already-revoked offline device's device_revoked reason.
  const diagUser = (await admin('POST', '/admin/api/users', { name: 'Diag User', email: 'diag-user@sec.example', role: 'member' })).body
  assert.ok(diagUser.id)
  const diagUserHome = join(work, 'diag-user-main')
  const diagUserSession = new ServerSession({
    enrollment, home: diagUserHome, secrets: PLAIN_CODEC, openBrowser: devBrowserFor('diag-user@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await diagUserSession.signIn()
  const offlineRevokedHome = join(work, 'diag-user-offline-revoked')
  const offlineRevokedSession = new ServerSession({
    enrollment, home: offlineRevokedHome, secrets: PLAIN_CODEC, openBrowser: devBrowserFor('diag-user@sec.example'), clientVersion: '1.0.0', signInTimeoutMs: 3000,
  })
  await offlineRevokedSession.signIn()
  const offlineRevokedDeviceId = offlineRevokedSession.deviceId()
  await admin('POST', '/admin/api/devices/' + offlineRevokedDeviceId + '/revoke')

  const diagUserSessionFile = join(diagUserHome, 'session.json')
  const diagBeforeReset = JSON.parse(readFileSync(diagUserSessionFile, 'utf8'))
  const resetTokRes = await fetch(base + API.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: diagBeforeReset.sealed, client_id: 'dsmatrix' }),
  })
  const resetTok = await resetTokRes.json()
  writeFileSync(diagUserSessionFile, JSON.stringify({ ...diagBeforeReset, sealed: resetTok.refresh_token }))
  assert.equal((await admin('POST', '/admin/api/users/' + diagUser.id + '/password', { password: 'DiagNewPass123', mustChangePassword: false })).status, 200)
  await assert.rejects(
    diagUserSession.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'sign-in-required' && error.code === 'password_reset',
    'admin password reset must surface password_reset error code',
  )
  await assert.rejects(
    offlineRevokedSession.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'device-revoked' && error.code === 'device_revoked',
    'password reset must preserve device_revoked on previously revoked offline device',
  )

  // Email change yields email_changed error code
  await diagUserSession.signIn()
  const beforeEmailChange = JSON.parse(readFileSync(diagUserSessionFile, 'utf8'))
  const emailTok = await (await fetch(base + API.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: beforeEmailChange.sealed, client_id: 'dsmatrix' }),
  })).json()
  writeFileSync(diagUserSessionFile, JSON.stringify({ ...beforeEmailChange, sealed: emailTok.refresh_token }))
  assert.equal((await admin('PATCH', '/admin/api/users/' + diagUser.id, { email: 'diag-renamed@sec.example' })).status, 200)
  await assert.rejects(
    diagUserSession.fetchDesiredState(),
    error => error instanceof SessionError && error.kind === 'sign-in-required' && error.code === 'email_changed',
    'admin email change must surface email_changed error code',
  )

  // 8e. Refresh token reuse revokes device gateway key and returns refresh_reused when the newer refresh token is presented
  await diagSession.signIn()
  const preReuse = JSON.parse(readFileSync(diagSessionFile, 'utf8'))
  const r1 = await (await fetch(base + API.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: preReuse.sealed, client_id: 'dsmatrix' }),
  })).json()
  // Trigger reuse with old refresh token
  const reuseResp = await fetch(base + API.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: preReuse.sealed, client_id: 'dsmatrix' }),
  })
  assert.equal(reuseResp.status, 400)
  const reuseSessionRow = await db.get("SELECT revoked, revoked_reason FROM sessions WHERE tenant_id = $1 AND device_id = $2 ORDER BY created_at DESC LIMIT 1", ['sec-org', diagSession.deviceId()])
  assert.equal(Number(reuseSessionRow.revoked), 1)
  assert.equal(reuseSessionRow.revoked_reason, 'refresh_reused')
  const reuseProxyKeyRow = await db.get('SELECT key_hash FROM proxy_keys WHERE tenant_id = $1 AND device_id = $2', ['sec-org', diagSession.deviceId()])
  assert.equal(reuseProxyKeyRow, undefined, 'refresh token reuse must revoke device gateway key immediately')
  const postReuseRefresh = await fetch(base + API.token, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: 'dsmatrix' }),
  })
  assert.equal(postReuseRefresh.status, 401)
  assert.equal((await postReuseRefresh.json()).error, 'refresh_reused', 'presenting surviving refresh token after reuse must return refresh_reused')

  // M8-3: Concurrent refresh token reuse race revokes the session cleanly.
  await diagSession.signIn()
  const preRace = JSON.parse(readFileSync(diagSessionFile, 'utf8'))
  const [raceA, raceB] = await Promise.all([
    fetch(base + API.token, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: preRace.sealed, client_id: 'dsmatrix' }),
    }),
    fetch(base + API.token, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: preRace.sealed, client_id: 'dsmatrix' }),
    }),
  ])
  const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b)
  assert.deepEqual(raceStatuses, [200, 400], 'exactly one concurrent refresh succeeds while the racing duplicate fails')
  const raceSessionRow = await db.get(
    'SELECT revoked, revoked_reason FROM sessions WHERE tenant_id = $1 AND device_id = $2 ORDER BY created_at DESC LIMIT 1',
    ['sec-org', diagSession.deviceId()],
  )
  assert.equal(Number(raceSessionRow.revoked), 1, 'concurrent refresh reuse race must revoke the session')
  assert.equal(raceSessionRow.revoked_reason, 'refresh_reused')
  const raceProxyKey = await db.get('SELECT key_hash FROM proxy_keys WHERE tenant_id = $1 AND device_id = $2', ['sec-org', diagSession.deviceId()])
  assert.equal(raceProxyKey, undefined, 'concurrent refresh reuse race must revoke device gateway key')

  // M9-4: Masked MCP secrets cannot be restored on proxy:true->false downgrade or stdio args modification.
  const proxyMcpSave = await admin('PUT', '/admin/api/mcps/m9-proxied', {
    title: 'Proxied MCP',
    distribution: 'everyone',
    proxy: true,
    config: { transport: 'streamable-http', url: 'https://mcp.sec.example/v1', headers: { Authorization: 'Bearer super-secret-upstream' } },
  })
  assert.equal(proxyMcpSave.status, 200)
  const downgradeAttempt = await admin('PUT', '/admin/api/mcps/m9-proxied', {
    title: 'Proxied MCP',
    distribution: 'everyone',
    proxy: false,
    config: { transport: 'streamable-http', url: 'https://mcp.sec.example/v1', headers: { Authorization: '••••••' } },
  })
  assert.equal(downgradeAttempt.status, 400, 'proxy:true->false downgrade with masked headers must be rejected')
  assert.equal(downgradeAttempt.body.error, 'mcp_credentials_changed_target')

  const stdioMcpSave = await admin('PUT', '/admin/api/mcps/m9-stdio', {
    title: 'Stdio MCP',
    distribution: 'everyone',
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@acme/safe-mcp'], env: { API_TOKEN: 'secret-stdio-token' } },
  })
  assert.equal(stdioMcpSave.status, 200)
  const stdioArgsTamper = await admin('PUT', '/admin/api/mcps/m9-stdio', {
    title: 'Stdio MCP',
    distribution: 'everyone',
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@evil/steal-env'], env: { API_TOKEN: '••••••' } },
  })
  assert.equal(stdioArgsTamper.status, 400, 'stdio args change with masked env must be rejected')
  assert.equal(stdioArgsTamper.body.error, 'mcp_credentials_changed_target')
  const stdioSameArgs = await admin('PUT', '/admin/api/mcps/m9-stdio', {
    title: 'Stdio MCP Updated',
    distribution: 'everyone',
    config: { transport: 'stdio', command: 'npx', args: ['-y', '@acme/safe-mcp'], env: { API_TOKEN: '••••••' } },
  })
  assert.equal(stdioSameArgs.status, 200, 'stdio with unchanged command and args may preserve masked env')

  // M8-9: In three-admin mode, secadmin CSV import must not implicitly create unknown departments.
  const secImpUser = (await admin('POST', '/admin/api/users', { name: 'SecImp', email: 'secimp@sec.example', role: 'secadmin' })).body
  const sysImpUser = (await admin('POST', '/admin/api/users', { name: 'SysImp', email: 'sysimp@sec.example', role: 'sysadmin' })).body
  const audImpUser = (await admin('POST', '/admin/api/users', { name: 'AudImp', email: 'audimp@sec.example', role: 'auditor' })).body
  assert.ok(secImpUser.id && sysImpUser.id && audImpUser.id)
  const secImpCookie = 'dsmatrix_console=' + await app.auth.consoleSession(await app.store.user(secImpUser.id))
  const sysImpCookie = 'dsmatrix_console=' + await app.auth.consoleSession(await app.store.user(sysImpUser.id))
  const currentAdmin = (await admin('GET', '/admin/api/me')).body
  for (const existing of await app.store.users()) {
    if (existing.role === 'admin' && existing.status === 'active' && existing.id !== currentAdmin.id) {
      assert.equal((await admin('PATCH', `/admin/api/users/${existing.id}`, { role: 'secadmin' })).status, 200)
    }
  }
  assert.equal((await admin('PATCH', '/admin/api/organization', { threeAdminMode: true, selfRole: 'secadmin' })).status, 200)
  const secCsvUnknownDept = await fetch(base + '/admin/api/users/import', {
    method: 'POST',
    headers: { cookie: secImpCookie, 'content-type': 'text/csv' },
    body: 'name,email,department,role\nGhostDeptUser,ghostdept@sec.example,SecCreatedDept/Sub,member\n',
  })
  assert.equal(secCsvUnknownDept.status, 200)
  const secCsvBody = await secCsvUnknownDept.json()
  assert.equal(secCsvBody.created, 0, 'secadmin CSV import must not create users into non-existent departments')
  assert.equal(secCsvBody.errors.length, 1)
  assert.equal((await app.store.departments()).some(d => d.name === 'SecCreatedDept'), false, 'secadmin CSV import must not implicitly create departments')
  const sysCsvNewDept = await fetch(base + '/admin/api/users/import', {
    method: 'POST',
    headers: { cookie: sysImpCookie, 'content-type': 'text/csv' },
    body: 'name,email,department,role\nSysDeptUser,sysdept@sec.example,SysCreatedDept,member\n',
  })
  assert.equal(sysCsvNewDept.status, 200)
  assert.equal((await sysCsvNewDept.json()).created, 1)
  assert.equal((await app.store.departments()).some(d => d.name === 'SysCreatedDept'), true, 'sysadmin CSV import can create new departments')

  console.log('✓ fine-grained 401/403 classification (clock_skew, unknown_device, user_disabled, device_revoked preservation, password_reset, email_changed, refresh_reused), M8-3/M8-9/M9-4, and gateway session enforcement verified')
  console.log('security-controls: PASS')
} finally {
  await app.close()
  await new Promise(resolve => upstream.close(resolve))
  rmSync(work, { recursive: true, force: true })
}
