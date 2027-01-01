/**
 * Sign-in through a real OpenID Connect exchange against a local identity
 * provider: discovery, PKCE, a signed ID token checked against the provider's
 * keys, and how the server decides who a person is.
 *
 * The point it pins down: an e-mail address only identifies a member when the
 * provider says it verified it. Otherwise anyone able to create an account at
 * the provider with a member's address would sign in as that member.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createApp } from '../apps/server/src/app.ts'
import { normalizeOidcIssuer } from '../apps/server/src/app-helpers.ts'
import { loadConfig } from '../apps/server/src/config.ts'
import { openDb } from '../apps/server/src/db.ts'
import { identityConfigFingerprint } from '../apps/server/src/identity/fingerprint.ts'
import { createOidc } from '../apps/server/src/identity/oidc.ts'
import { IdentityError } from '../apps/server/src/identity/types.ts'

const requireFromServer = createRequire(new URL('../apps/server/package.json', import.meta.url))
const { SignJWT, exportJWK, generateKeyPair } = await import(pathToFileURL(requireFromServer.resolve('jose')).href)

const work = mkdtempSync(join(tmpdir(), 'dsh-oidc-check-'))
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwk = { ...await exportJWK(publicKey), kid: 'test', alg: 'RS256', use: 'sig' }

/** What the provider says about the next person who signs in. */
let next = { sub: '', email: '', email_verified: undefined }
const pending = new Map()
const accessTokens = new Map()
let lastAuthorizeScope = ''
const idp = createServer((req, res) => {
  const url = new URL(req.url, issuer)
  if (url.pathname === '/.well-known/openid-configuration') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', jwks_uri: issuer + '/jwks',
      userinfo_endpoint: issuer + '/userinfo',
    }))
  } else if (url.pathname === '/jwks') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }))
  } else if (url.pathname === '/authorize') {
    lastAuthorizeScope = url.searchParams.get('scope') ?? ''
    const code = randomBytes(8).toString('hex')
    pending.set(code, { nonce: url.searchParams.get('nonce'), challenge: url.searchParams.get('code_challenge'), who: next })
    const back = new URL(url.searchParams.get('redirect_uri'))
    back.searchParams.set('code', code)
    back.searchParams.set('state', url.searchParams.get('state'))
    res.writeHead(302, { location: back.href }).end()
  } else if (url.pathname === '/token') {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', async () => {
      const form = new URLSearchParams(body)
      const grant = pending.get(form.get('code'))
      const verifier = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
      if (grant === undefined || verifier !== grant.challenge) { res.writeHead(400).end('{}'); return }
      const claims = {
        nonce: grant.nonce,
        ...grant.who.email !== undefined && { email: grant.who.email },
        name: grant.who.name ?? (grant.who.email ? grant.who.email.split('@')[0] : grant.who.sub),
        ...grant.who.email_verified !== undefined && { email_verified: grant.who.email_verified },
        ...grant.who.idClaims,
      }
      const idToken = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer(issuer).setAudience('dsh-console')
        .setSubject(grant.who.sub).setIssuedAt().setExpirationTime('5m').sign(privateKey)
      const accessToken = randomBytes(16).toString('hex')
      accessTokens.set(accessToken, { sub: grant.who.sub, omitSub: grant.who.omitUserInfoSub === true, claims: grant.who.userInfoClaims ?? {} })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id_token: idToken, access_token: accessToken, token_type: 'Bearer' }))
    })
  } else if (url.pathname === '/userinfo') {
    const authz = req.headers.authorization ?? ''
    const token = authz.startsWith('Bearer ') ? authz.slice(7) : ''
    const entry = accessTokens.get(token)
    if (entry === undefined) { res.writeHead(401).end('{}'); return }
    const payload = entry.omitSub ? { ...entry.claims } : { sub: entry.sub, ...entry.claims }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
  } else {
    res.writeHead(404).end()
  }
})
await new Promise(resolve => idp.listen(0, '127.0.0.1', resolve))
const issuer = 'http://127.0.0.1:' + String(idp.address().port)

const config = loadConfig({
  DSMATRIX_PUBLIC_URL: 'http://127.0.0.1', DSMATRIX_SERVER_SECRET: 'x'.repeat(40), PORT: '0', HOST: '127.0.0.1',
  DSMATRIX_TENANT_ID: 'acme', DSMATRIX_TENANT_NAME: 'Acme', DSMATRIX_GATEWAY: 'none', DSMATRIX_BOOTSTRAP_TOKEN: 'boot-secret',
  OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'dsh-console', OIDC_CLIENT_SECRET: 'secret',
  OIDC_SCOPES: 'openid profile email employee',
  OIDC_CLAIM_MAPPINGS: 'employee_id=employeeNumber,dept_code=ext.deptCode',
  DSMATRIX_ALLOW_PRIVATE_ENDPOINTS: '1',
})
// DSMATRIX_CHECK_DATABASE_URL=postgres://… runs the same checks against PostgreSQL (an empty database).
const app = await createApp({ config, db: await openDb(process.env.DSMATRIX_CHECK_DATABASE_URL ?? 'sqlite:' + join(work, 'server.sqlite')) })
const base = await app.listen()
config.publicUrl = base

/** The desktop client's sign-in, walked by a fetch "browser": where does it end? */
async function signIn(who, options = {}) {
  next = who
  const verifier = randomBytes(32).toString('base64url')
  const authorize = new URL(base + '/v1/auth/authorize')
  authorize.search = new URLSearchParams({
    client_id: 'dsmatrix', response_type: 'code', code_challenge_method: 'S256', state: 'xyz',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), redirect_uri: 'http://127.0.0.1:5599/callback',
  }).toString()
  const cookieJar = new Map()
  const collectCookies = (res, targetUrl) => {
    if (!targetUrl.startsWith(base)) return
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    for (const raw of setCookies) {
      const pair = raw.split(';')[0] ?? ''
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const val = pair.slice(eq + 1).trim()
      if (val === '' || /max-age=0/i.test(raw)) cookieJar.delete(name)
      else cookieJar.set(name, val)
    }
  }
  let response = await fetch(authorize, { redirect: 'manual' })
  collectCookies(response, authorize.href)
  for (let hops = 0; hops < 5 && response.status === 302; hops += 1) {
    const location = response.headers.get('location')
    if (location.startsWith('http://127.0.0.1:5599/')) {
      const cb = new URL(location)
      if (cb.searchParams.has('code')) return { signedIn: true, location }
      return {
        signedIn: false,
        status: response.status,
        error: cb.searchParams.get('error'),
        errorDescription: cb.searchParams.get('error_description'),
        location,
      }
    }
    const nextUrl = new URL(location, base).href
    const headers = {}
    if (!options.omitFlowCookie && nextUrl.startsWith(base) && cookieJar.size > 0) {
      headers.cookie = [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    }
    response = await fetch(nextUrl, { redirect: 'manual', headers })
    collectCookies(response, nextUrl)
  }
  return { signedIn: false, status: response.status, page: await response.text() }
}

try {
  await app.store.createUser({ name: 'Alice', email: 'alice@acme.example' })
  await app.store.createUser({ name: 'Bob', email: 'bob@acme.example' })

  const spoofed = await signIn({ sub: 'attacker-1', email: 'alice@acme.example', email_verified: false })
  assert.equal(spoofed.signedIn, false, 'an unverified e-mail does not sign anyone in as Alice')
  assert.deepEqual([spoofed.error, spoofed.errorDescription], ['access_denied', 'email_unverified'])
  const unverified = await app.store.db.get("SELECT detail FROM audit_events WHERE action = 'login.email_unverified'")
  assert.match(unverified.detail, /alice@acme\.example/, 'the attempt is audited')
  const silent = await signIn({ sub: 'attacker-2', email: 'alice@acme.example' })
  assert.equal(silent.signedIn, false, 'a provider that says nothing about verification is not trusted by default')
  console.log('✓ an e-mail the provider did not verify identifies nobody')

  const alice = await signIn({ sub: 'alice-at-idp', email: 'alice@acme.example', email_verified: true })
  assert.equal(alice.signedIn, true, 'a verified e-mail finds the member')
  const aliceUser = await app.store.userByEmail('alice@acme.example')
  const verification = await app.store.db.get(
    'SELECT config_hash FROM auth_method_verifications WHERE tenant_id = $1 AND provider = $2 AND user_id = $3',
    [app.store.tenantId, 'oidc', aliceUser.id],
  )
  const initialOidcFingerprint = identityConfigFingerprint('x'.repeat(40), {
    issuer, clientId: 'dsh-console', scopes: 'openid profile email employee', label: 'SSO', trustEmail: false, fetchUserInfo: true,
    claimMappings: { employee_id: 'employeeNumber', dept_code: 'ext.deptCode' }, clientSecret: 'secret',
  })
  assert.equal(verification?.config_hash, initialOidcFingerprint, 'a successful OIDC sign-in records proof for the exact configuration used')
  const relinked = await signIn({ sub: 'alice-at-idp', email: 'changed@elsewhere.example', email_verified: false })
  assert.equal(relinked.signedIn, true, 'once linked, the provider subject identifies the member whatever the e-mail says')
  const spuriousAudit = await app.store.db.get("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'login.email_unverified' AND detail LIKE '%changed@elsewhere.example%'")
  assert.equal(Number(spuriousAudit?.n ?? 0), 0, 'linked user signing in with unverified email must not emit login.email_unverified')
  const secondSub = await signIn({ sub: 'alice-other-sub', email: 'alice@acme.example', email_verified: true })
  assert.equal(secondSub.signedIn, false, 'a second verified subject cannot attach to a member already linked at this provider')
  assert.deepEqual([secondSub.error, secondSub.errorDescription], ['access_denied', 'identity_conflict'])
  assert.equal(await app.store.userByIdentity('oidc', 'alice-other-sub'), undefined)
  const refusedEmail = await app.store.db.get("SELECT detail FROM audit_events WHERE action = 'login.refused' AND detail LIKE '%email_already_linked%'")
  assert.ok(refusedEmail, 'the second-subject attempt is audited as email_already_linked')
  console.log('✓ a verified e-mail links the member; afterwards the provider subject is enough and a second sub is refused')

  config.oidc.trustEmail = true
  const trusted = await signIn({ sub: 'bob-at-idp', email: 'bob@acme.example' })
  assert.equal(trusted.signedIn, true, 'OIDC_TRUST_EMAIL accepts providers that never send email_verified')
  console.log('✓ OIDC_TRUST_EMAIL opts in for providers that do not send email_verified')

  // Console sign-in with one real provider and no dev login redirects straight to the IdP.
  const directConsole = await fetch(base + '/admin/login', { redirect: 'manual' })
  assert.equal(directConsole.status, 302)
  assert.ok((directConsole.headers.get('location') ?? '').startsWith(issuer + '/authorize'), 'console /admin/login auto-redirects when one real IdP is configured')
  console.log('✓ console /admin/login skips the chooser when a single OIDC provider is active')

  // Custom scopes + UserInfo endpoint + explicit claimMappings (including dot-paths) + stale key cleanup.
  const aliceSignIn = await signIn({
    sub: 'alice-at-idp', email: 'alice@acme.example', email_verified: true,
    idClaims: { employeeNumber: 'E10086' },
    userInfoClaims: { ext: { deptCode: 'FIN-01' }, extraIgnored: 'should-not-capture-yet' },
  })
  assert.equal(aliceSignIn.signedIn, true)
  assert.equal(lastAuthorizeScope, 'openid profile email employee')
  let aliceRecord = await app.store.userByEmail('alice@acme.example')
  assert.deepEqual(aliceRecord.attributes, { employee_id: 'E10086', dept_code: 'FIN-01' })

  // Mismatched UserInfo sub is ignored (OIDC Core §5.3.4), and missing mapped claim clears stale mapped key.
  await signIn({
    sub: 'alice-at-idp', email: 'alice@acme.example', email_verified: true,
    idClaims: { employeeNumber: 'E10086' },
    userInfoClaims: { sub: 'someone-else', ext: { deptCode: 'HIJACKED' } },
  })
  aliceRecord = await app.store.userByEmail('alice@acme.example')
  assert.deepEqual(aliceRecord.attributes, { employee_id: 'E10086' }, 'mismatched userinfo.sub is ignored and absent mapped claim clears stale value')
  console.log('✓ custom scopes, UserInfo merge, claimMappings, and sub-mismatch guard verified')

  // Auto-capture mode ("传什么收什么"): captures non-reserved scalar claims while excluding reserved OIDC fields.
  config.oidc.captureExtraClaims = true
  await signIn({
    sub: 'bob-at-idp', email: 'bob@acme.example',
    idClaims: { amr: ['pwd'], cost_center: 'CC-88' },
    userInfoClaims: { employeeNumber: 'E20001', job_title: 'Staff Engineer', nestedObj: { skip: true } },
  })
  const bobRecord = await app.store.userByEmail('bob@acme.example')
  assert.deepEqual(bobRecord.attributes, { employeeNumber: 'E20001', employee_id: 'E20001', cost_center: 'CC-88', job_title: 'Staff Engineer' })
  assert.equal('nonce' in bobRecord.attributes || 'amr' in bobRecord.attributes || 'nestedObj' in bobRecord.attributes, false)
  console.log('✓ captureExtraClaims auto-captures custom scalar claims while filtering reserved/non-scalar fields')

  // First-login attribute match (`matchAttribute`) + ambiguity/conflict refusal + cross-token email verification guard.
  const carol = await app.store.createUser({ name: 'Carol', email: null, attributes: { employee_id: 'E30001' } })
  config.oidc.matchAttribute = 'employee_id'
  const carolRes = await signIn({ sub: 'carol-at-idp', name: 'Carol', userInfoClaims: { employeeNumber: 'E30001' } })
  assert.equal(carolRes.signedIn, true, 'first OIDC login without email matches pre-imported member by employee_id')
  assert.equal((await app.store.userByIdentity('oidc', 'carol-at-idp')).id, carol.id)

  const carolConflict = await signIn({ sub: 'carol-other-sub', name: 'Carol Impostor', userInfoClaims: { employeeNumber: 'E30001' } })
  assert.equal(carolConflict.signedIn, false)
  assert.deepEqual([carolConflict.error, carolConflict.errorDescription], ['access_denied', 'identity_conflict'])

  await app.store.createUser({ name: 'Dup1', email: 'dup1@acme.example', attributes: { employee_id: 'E99999' } })
  await app.store.createUser({ name: 'Dup2', email: 'dup2@acme.example', attributes: { employee_id: 'E99999' } })
  const dupRes = await signIn({ sub: 'dup-at-idp', name: 'Dup', userInfoClaims: { employeeNumber: 'E99999' } })
  assert.equal(dupRes.signedIn, false)
  assert.deepEqual([dupRes.error, dupRes.errorDescription], ['access_denied', 'ambiguous_identity'])

  // UserInfo missing `sub` is ignored, and matchAttribute works even without an explicit claimMappings entry.
  const savedMappings = config.oidc.claimMappings
  const savedCapture = config.oidc.captureExtraClaims
  const savedTrust = config.oidc.trustEmail
  config.oidc.claimMappings = {}
  config.oidc.captureExtraClaims = false
  config.oidc.trustEmail = false
  const noSubRes = await signIn({ sub: 'alice-at-idp', email: 'alice@acme.example', email_verified: true, omitUserInfoSub: true, userInfoClaims: { ignored: 'no-sub' } })
  assert.equal(noSubRes.signedIn, true)
  assert.equal((await app.store.userByEmail('alice@acme.example')).attributes.ignored, undefined, 'userinfo missing sub is ignored')

  const dave = await app.store.createUser({ name: 'Dave', email: null, attributes: { employee_id: 'E40001' } })
  const daveRes = await signIn({ sub: 'dave-at-idp', name: 'Dave', idClaims: { employee_id: 'E40001' } })
  assert.equal(daveRes.signedIn, true, 'matchAttribute matches even when not duplicated in claimMappings')
  assert.equal((await app.store.userByIdentity('oidc', 'dave-at-idp')).id, dave.id)

  const crossEmailSpoof = await signIn({
    sub: 'attacker-cross-email',
    email: 'alice@acme.example',
    userInfoClaims: { email: 'other@attacker.example', email_verified: true },
  })
  assert.equal(crossEmailSpoof.signedIn, false, 'unverified id_token email cannot borrow email_verified from a different userinfo email')
  assert.deepEqual([crossEmailSpoof.error, crossEmailSpoof.errorDescription], ['access_denied', 'email_unverified'])
  config.oidc.claimMappings = savedMappings
  config.oidc.captureExtraClaims = savedCapture
  config.oidc.trustEmail = savedTrust
  console.log('✓ matchAttribute conflict/ambiguity, strict UserInfo sub, and cross-token email verification guards verified')

  // Console API connectivity probe: succeeds against local IdP, fails cleanly on unreachable loopback.
  const boot = await fetch(base + '/admin/api/session', { method: 'POST', body: JSON.stringify({ token: 'boot-secret' }) })
  const cookie = boot.headers.get('set-cookie').split(';')[0]
  const oidcTestOk = await fetch(base + '/admin/api/identity/oidc/test', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ issuer, clientId: 'dsh-console' }),
  })
  assert.equal(oidcTestOk.status, 200)
  const oidcTestBody = await oidcTestOk.json()
  assert.equal(oidcTestBody.ok, true)
  assert.match(oidcTestBody.summary, /Discovery 与 JWKS 连通性验证通过/)
  assert.match(oidcTestBody.summaries?.en ?? '', /OIDC Discovery and JWKS connectivity verified/)
  const oidcChangedTarget = await fetch(base + '/admin/api/identity/oidc/test', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ issuer: 'http://127.0.0.1:1', clientId: 'dsh-console' }),
  })
  assert.equal(oidcChangedTarget.status, 400)
  assert.equal((await oidcChangedTarget.json()).error, 'oidc_credentials_changed_target')
  const oidcTestFail = await fetch(base + '/admin/api/identity/oidc/test', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ issuer: 'http://127.0.0.1:1', clientId: 'dsh-console', clientSecret: 'new-secret' }),
  })
  assert.equal(oidcTestFail.status, 502)
  assert.equal((await oidcTestFail.json()).error, 'idp_unreachable')
  console.log('✓ console /admin/api/identity/oidc/test verifies discovery & JWKS connectivity without claiming full sign-in validation')

  // Console API round-trip for OIDC extended settings.
  const savedOidc = await fetch(base + '/admin/api/identity/oidc', {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      issuer, clientId: 'dsh-console', label: 'Corp SSO',
      scopes: 'profile email employee',
      trustEmail: true, fetchUserInfo: true, captureExtraClaims: true,
      claimMappings: 'employee_id=employeeNumber\nwork_city=city',
      matchAttribute: 'employee_id',
      nameClaim: 'display_name', emailClaim: 'work_email',
    }),
  })
  assert.equal(savedOidc.status, 200)
  const identityInfo = await (await fetch(base + '/admin/api/identity', { headers: { cookie } })).json()
  assert.equal(identityInfo.configured.oidc.scopes, 'openid profile email employee')
  assert.deepEqual(identityInfo.configured.oidc.claimMappings, { employee_id: 'employeeNumber', work_city: 'city' })
  assert.equal(identityInfo.configured.oidc.captureExtraClaims, true)
  assert.equal(identityInfo.configured.oidc.matchAttribute, 'employee_id')
  assert.equal(identityInfo.configured.oidc.nameClaim, 'display_name')
  assert.equal(identityInfo.configured.oidc.emailClaim, 'work_email')
  console.log('✓ console /admin/api/identity/oidc persists and returns extended claim settings')

  // M8-2: OAuth start & callback require matching dsmatrix_auth_flow cookie (anti-Login-CSRF).
  const noCookieCallback = await signIn({ sub: 'alice-at-idp', email: 'alice@acme.example', email_verified: true }, { omitFlowCookie: true })
  assert.equal(noCookieCallback.signedIn, false)
  assert.equal(noCookieCallback.status, 403, 'OIDC callback without flow cookie must return 403')
  const flowForStart = await app.auth.startFlow('console')
  const noCookieStart = await fetch(base + '/v1/auth/start/oidc?flow=' + encodeURIComponent(flowForStart.id), { redirect: 'manual' })
  assert.equal(noCookieStart.status, 403, 'OIDC start without flow cookie must return 403')
  console.log('✓ M8-2: OIDC /v1/auth/start/:idp and /v1/auth/:idp/callback reject missing flow cookie with 403')

  // B3-BUG-02: Trailing-slash difference between config.issuer and discovery/ID-token issuer must succeed in jwtVerify.
  const trailingSlashOidc = createOidc({
    issuer: issuer + '/',
    clientId: 'dsh-console',
    scopes: 'openid email',
    label: 'TrailingSlash',
    trustEmail: true,
    fetchUserInfo: false,
  }, fetch, { allowPrivateEndpoints: true })
  next = { sub: 'slash-user', email: 'slash@acme.example', email_verified: true }
  const slashVerifier = 'v-slash'
  const slashChallenge = createHash('sha256').update(slashVerifier).digest('base64url')
  const slashAuthUrl = new URL(await trailingSlashOidc.authorizeUrl({
    state: 's-slash',
    nonce: 'n-slash',
    challenge: slashChallenge,
    redirectUri: 'http://127.0.0.1/cb',
  }))
  const slashRedirect = await fetch(slashAuthUrl.href, { redirect: 'manual' })
  const slashCode = new URL(slashRedirect.headers.get('location')).searchParams.get('code')
  const slashIdentity = await trailingSlashOidc.complete(
    new URLSearchParams({ code: slashCode }),
    { nonce: 'n-slash', verifier: slashVerifier, redirectUri: 'http://127.0.0.1/cb' },
  )
  assert.equal(slashIdentity.subject, 'slash-user', 'B3-BUG-02: trailing slash in config.issuer must match normalized discovery issuer during jwtVerify')
  console.log('✓ B3-BUG-02: OIDC jwtVerify succeeds when config.issuer and metadata issuer differ only by trailing slash')

  // M8-5: Runtime discover() validates issuer & userinfo_endpoint; complete() wraps JSON.parse and jwtVerify errors as 502 IdentityError.
  // Use a real local HTTP server so outbound-guard DNS/SSRF checks remain intact and each failure mode is exercised directly.
  const faultIdp = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', faultBase)
    if (reqUrl.pathname === '/bad-issuer/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        issuer: 'https://attacker.example',
        authorization_endpoint: faultBase + '/bad-issuer/auth',
        token_endpoint: faultBase + '/bad-issuer/token',
        jwks_uri: faultBase + '/bad-issuer/jwks',
      }))
      return
    }
    if (reqUrl.pathname === '/bad-userinfo/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        issuer: faultBase + '/bad-userinfo',
        authorization_endpoint: faultBase + '/bad-userinfo/auth',
        token_endpoint: faultBase + '/bad-userinfo/token',
        jwks_uri: faultBase + '/bad-userinfo/jwks',
        userinfo_endpoint: 'http://internal.corp/userinfo',
      }))
      return
    }
    if (reqUrl.pathname === '/bad-json-token/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        issuer: faultBase + '/bad-json-token',
        authorization_endpoint: faultBase + '/bad-json-token/authorize',
        token_endpoint: faultBase + '/bad-json-token/token',
        jwks_uri: faultBase + '/bad-json-token/jwks',
      }))
      return
    }
    if (reqUrl.pathname === '/bad-json-token/token') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html>not json</html>')
      return
    }
    if (reqUrl.pathname === '/bad-jwt/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        issuer: faultBase + '/bad-jwt',
        authorization_endpoint: faultBase + '/bad-jwt/authorize',
        token_endpoint: faultBase + '/bad-jwt/token',
        jwks_uri: faultBase + '/bad-jwt/jwks',
      }))
      return
    }
    if (reqUrl.pathname === '/bad-jwt/token') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id_token: 'not.a.valid.jwt' }))
      return
    }
    if (reqUrl.pathname === '/bad-jwt/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(resolve => faultIdp.listen(0, '127.0.0.1', resolve))
  const faultBase = 'http://127.0.0.1:' + String(faultIdp.address().port)
  try {
    const badIssuerOidc = createOidc({
      issuer: faultBase + '/bad-issuer',
      clientId: 'cid',
      scopes: 'openid',
      label: 'Bad',
      trustEmail: false,
      fetchUserInfo: true,
    }, fetch, { allowPrivateEndpoints: true })
    await assert.rejects(
      () => badIssuerOidc.authorizeUrl({ state: 's', nonce: 'n', challenge: 'c', redirectUri: 'http://127.0.0.1/cb' }),
      err => err instanceof IdentityError && err.code === 'idp_error' && err.status === 502,
      'mismatched discovery issuer must be rejected at runtime with idp_error',
    )

    const badUserinfoOidc = createOidc({
      issuer: faultBase + '/bad-userinfo',
      clientId: 'cid',
      scopes: 'openid',
      label: 'BadUI',
      trustEmail: false,
      fetchUserInfo: true,
    }, fetch, { allowPrivateEndpoints: true })
    await assert.rejects(
      () => badUserinfoOidc.authorizeUrl({ state: 's', nonce: 'n', challenge: 'c', redirectUri: 'http://127.0.0.1/cb' }),
      err => err instanceof IdentityError && err.code === 'idp_error' && err.status === 502,
      'non-HTTPS non-loopback userinfo_endpoint must be rejected with idp_error',
    )

    // Unreachable local port must surface idp_unreachable (502), distinct from idp_error.
    const closedProbe = createServer((_req, res) => res.end())
    await new Promise(resolve => closedProbe.listen(0, '127.0.0.1', resolve))
    const closedPort = closedProbe.address().port
    await new Promise(resolve => closedProbe.close(resolve))
    const unreachableOidc = createOidc({
      issuer: 'http://127.0.0.1:' + String(closedPort),
      clientId: 'cid',
      scopes: 'openid',
      label: 'Unreachable',
      trustEmail: false,
      fetchUserInfo: false,
    }, fetch, { allowPrivateEndpoints: true })
    await assert.rejects(
      () => unreachableOidc.authorizeUrl({ state: 's', nonce: 'n', challenge: 'c', redirectUri: 'http://127.0.0.1/cb' }),
      err => err instanceof IdentityError && err.code === 'idp_unreachable' && err.status === 502,
      'unreachable discovery endpoint must fail with 502 idp_unreachable',
    )

    // Production default (allowPrivateEndpoints: false) keeps SSRF/DNS restrictions intact.
    const privateBlockedOidc = createOidc({
      issuer: 'https://127.0.0.1:443',
      clientId: 'cid',
      scopes: 'openid',
      label: 'PrivateBlocked',
      trustEmail: false,
      fetchUserInfo: false,
    })
    await assert.rejects(
      () => privateBlockedOidc.authorizeUrl({ state: 's', nonce: 'n', challenge: 'c', redirectUri: 'http://127.0.0.1/cb' }),
      err => err instanceof IdentityError && err.code === 'idp_error' && err.status === 502,
      'private IP issuer must be rejected when allowPrivateEndpoints is false',
    )

    const dnsUnreachableOidc = createOidc({
      issuer: 'https://missing.invalid',
      clientId: 'cid',
      scopes: 'openid',
      label: 'DnsUnreachable',
      trustEmail: false,
      fetchUserInfo: false,
    })
    await assert.rejects(
      () => dnsUnreachableOidc.authorizeUrl({ state: 's', nonce: 'n', challenge: 'c', redirectUri: 'http://127.0.0.1/cb' }),
      err => err instanceof IdentityError && err.code === 'idp_unreachable' && err.status === 502,
      'unresolvable RFC 6761 .invalid issuer must fail with 502 idp_unreachable',
    )

    const badJsonTokenOidc = createOidc({
      issuer: faultBase + '/bad-json-token',
      clientId: 'dsh-console',
      scopes: 'openid',
      label: 'BadJson',
      trustEmail: false,
      fetchUserInfo: false,
    }, fetch, { allowPrivateEndpoints: true })
    await assert.rejects(
      () => badJsonTokenOidc.complete(new URLSearchParams('code=abc'), { nonce: 'n', verifier: 'v', redirectUri: 'http://127.0.0.1/cb' }),
      err => err instanceof IdentityError && err.code === 'idp_token' && err.status === 502,
      'non-JSON HTTP 200 token response must convert to 502 idp_token',
    )

    const badJwtOidc = createOidc({
      issuer: faultBase + '/bad-jwt',
      clientId: 'dsh-console',
      scopes: 'openid',
      label: 'BadJwt',
      trustEmail: false,
      fetchUserInfo: false,
    }, fetch, { allowPrivateEndpoints: true })
    await assert.rejects(
      () => badJwtOidc.complete(new URLSearchParams('code=abc'), { nonce: 'n', verifier: 'v', redirectUri: 'http://127.0.0.1/cb' }),
      err => err instanceof IdentityError && err.code === 'idp_token' && err.status === 502,
      'invalid ID token must convert to 502 idp_token',
    )
    const allowlistedOidc = createOidc({
      issuer,
      clientId: 'dsh-console',
      scopes: 'openid',
      label: 'AllowlistedPrivate',
      trustEmail: false,
      fetchUserInfo: false,
    }, fetch, { allowedPrivateHosts: [new URL(issuer).host] })
    const allowlistedAuthUrl = await allowlistedOidc.authorizeUrl({ state: 's1', nonce: 'n1', challenge: 'c1', redirectUri: 'http://127.0.0.1/cb' })
    assert.ok(allowlistedAuthUrl.startsWith(issuer + '/authorize'), 'OIDC discovery must succeed when issuer host:port is in allowedPrivateHosts without allowPrivateEndpoints')
    assert.equal(normalizeOidcIssuer('http://10.10.1.20:8080/realms/corp'), undefined)
    assert.equal(normalizeOidcIssuer('http://10.10.1.20:8080/realms/corp', { outboundPolicy: 'intranet' }), 'http://10.10.1.20:8080/realms/corp')
    assert.equal(normalizeOidcIssuer('http://10.10.1.20:8080/realms/corp', { allowedPrivateHosts: ['10.10.1.20:8080'] }), 'http://10.10.1.20:8080/realms/corp')
    console.log('✓ M8-5: runtime discovery validation, SSRF/DNS guards, allowedPrivateHosts/intranet OIDC, and structured 502 error conversion verified')
  } finally {
    await new Promise(resolve => faultIdp.close(resolve))
  }

  // M8-7: Delegated KB manager (console-privileged member) cannot be cross-provider claimed via OIDC.
  const kbMgr = await app.store.createUser({ name: 'KbMgr', email: 'kbmgr@acme.example', role: 'member', canCreateKbSpace: true })
  await app.store.linkIdentity(kbMgr.id, 'feishu', 'fs-kbmgr')
  const kbMgrCrossClaim = await signIn({ sub: 'oidc-kbmgr-hijack', idClaims: { work_email: 'kbmgr@acme.example' }, email_verified: true })
  assert.equal(kbMgrCrossClaim.signedIn, false, 'delegated KB manager already linked to another provider cannot be cross-provider claimed')
  assert.deepEqual([kbMgrCrossClaim.error, kbMgrCrossClaim.errorDescription], ['access_denied', 'identity_conflict'])
  console.log('✓ M8-7: delegated KB manager cross-provider OIDC claim is refused with identity_conflict')
} finally {
  await app.close()
  idp.close()
  rmSync(work, { recursive: true, force: true })
}
