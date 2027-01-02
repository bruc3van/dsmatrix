import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { API, verifyDocument } from '@dsmatrix/protocol'
import { PLAIN_CODEC } from '../../../src/pro/enterprise/server-session.ts'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'

export async function runLifecycleReleasesPhase(ctx) {
  const {
    adaCookie, admin, app, auditorCookie, base, browserFor, client,
    controllerFor, enrollment, joinHome, joinedFile, litellm, member, secretMcp, work,
  } = ctx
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

  // Verify POST /v1/status preserves officeLibraries: 'partial' and mode on GET /admin/api/devices.
  const statusPayload = JSON.stringify({
    revision: 1,
    result: 'applied',
    problems: [],
    clientVersion: '2.3.0',
    appliedAt: new Date().toISOString(),
    agentRuntime: {
      pythonKind: 'local',
      pythonVersion: '3.14.4',
      installedVersion: '3.12.14',
      bundledVersion: '3.12.14',
      mode: 'local-first',
      trust: 'official-signed',
      integrity: 'ok',
      officeLibraries: 'partial',
    },
  })
  const statusAccess = await freshProtoAccess()
  const statusRes = await fetch(base + API.status, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + statusAccess,
      'content-type': 'application/json',
      'x-dsmatrix-device-id': protoSession.deviceId(),
      'x-dsmatrix-device-proof': createDeviceProof(protoKey, 'POST', API.status, Date.now(), statusPayload),
      'x-dsmatrix-protocol': '20',
    },
    body: statusPayload,
  })
  assert.equal(statusRes.status, 200, 'POST /v1/status with partial officeLibraries returns 200')
  const devicesRes = await admin('GET', '/admin/api/devices?userId=' + encodeURIComponent(joUser.id), undefined, adaCookie)
  assert.equal(devicesRes.status, 200)
  const reportedDevice = devicesRes.body.find(item => item.id === protoSession.deviceId())
  assert.equal(reportedDevice?.agent_runtime?.officeLibraries, 'partial', 'GET /admin/api/devices returns partial officeLibraries')
  assert.equal(reportedDevice?.agent_runtime?.mode, 'local-first', 'GET /admin/api/devices returns runtime mode')

  // P0-1 & P0-3: Trusted proxy canonical IP parsing (IPv4/IPv6 CIDR, RFC 5952, zone-ID rejection, link-local exclusion),
  // intranet zero-outbound defaults, proxy-aware rate limiting, runtime-config warnings, and stalled upload 408 timeout.
  const { parseTrustProxy, resolveClientIp } = await import('../../../apps/server/src/client-ip.ts')
  const { loadConfig, DEFAULT_REQUEST_TIMEOUT_MS } = await import('../../../apps/server/src/config.ts')
  const { createApp } = await import('../../../apps/server/src/app.ts')
  const { openDb } = await import('../../../apps/server/src/db.ts')
  const { buildRuntimeConfigSnapshot } = await import('../../../apps/server/src/runtime-config.ts')
  const { defaultClientUpdateModeFor, tenantClientUpdatePolicy } = await import('../../../apps/server/src/store.ts')
  const { PassThrough } = await import('node:stream')

  const makeReqIp = (remoteAddress, xff, xRealIp) => ({
    socket: { remoteAddress },
    headers: {
      ...(xff !== undefined ? { 'x-forwarded-for': xff } : {}),
      ...(xRealIp !== undefined ? { 'x-real-ip': xRealIp } : {}),
    },
  })
  const tpLoopback = parseTrustProxy('loopback')
  const tpPrivate = parseTrustProxy('private')
  const tpCidr = parseTrustProxy('10.0.0.0/8, fd00::/8, 2001:0db8:0:0:0:0:0:1')
  assert.equal(resolveClientIp(makeReqIp('127.0.0.1', '1.2.3.4%foo'), tpLoopback), '127.0.0.1', 'IPv4 with %zone suffix must be rejected')
  assert.equal(resolveClientIp(makeReqIp('0:0:0:0:0:0:0:1', '198.51.100.20'), tpLoopback), '198.51.100.20', 'expanded IPv6 loopback normalizes to ::1')
  assert.equal(resolveClientIp(makeReqIp('::ffff:7f00:1', '198.51.100.21'), tpLoopback), '198.51.100.21', 'hex IPv4-mapped IPv6 loopback normalizes to 127.0.0.1')
  assert.equal(resolveClientIp(makeReqIp('0:0:0:0:0:ffff:10.0.0.1', '198.51.100.22'), tpPrivate), '198.51.100.22', 'expanded IPv4-mapped RFC1918 peer is trusted')
  assert.equal(
    resolveClientIp(makeReqIp('127.0.0.1', '2001:0db8:0:0:0:0:0:1'), tpLoopback),
    '2001:db8::1',
    'IPv6 client IP is canonicalized per RFC 5952 so rate-limit buckets cannot be split',
  )
  assert.equal(resolveClientIp(makeReqIp('fd12:3456::1', '198.51.100.23'), tpCidr), '198.51.100.23', 'IPv6 CIDR fd00::/8 trusts matching peer')
  assert.equal(resolveClientIp(makeReqIp('fe80::1%eth0', '198.51.100.24'), tpCidr), 'fe80::1', 'non-matching IPv6 peer ignores forwarded headers')
  assert.equal(resolveClientIp(makeReqIp('169.254.169.254', '198.51.100.25'), tpPrivate), '169.254.169.254', 'link-local IPv4 is not trusted under private')
  assert.equal(resolveClientIp(makeReqIp('fe80::1', '198.51.100.26'), tpPrivate), 'fe80::1', 'link-local IPv6 is not trusted under private')
  assert.equal(
    resolveClientIp(makeReqIp('127.0.0.1', '198.51.100.99, 203.0.113.5:54321'), tpLoopback),
    '203.0.113.5',
    'ipv4:port appended by trusted proxy is parsed instead of falling through to spoofed left hop',
  )
  assert.equal(
    resolveClientIp(makeReqIp('127.0.0.1', '198.51.100.99, [2001:0db8::2]:8443'), tpLoopback),
    '2001:db8::2',
    '[ipv6]:port appended by trusted proxy is parsed and canonicalized',
  )
  assert.equal(
    resolveClientIp(makeReqIp('127.0.0.1', '198.51.100.99, malformed_hop'), tpLoopback),
    '127.0.0.1',
    'malformed right-side XFF hop must stop stripping and fall back to peer rather than trusting spoofed left hop',
  )
  assert.equal(
    resolveClientIp(makeReqIp('127.0.0.1', undefined, '203.0.113.9:12345'), tpLoopback),
    '203.0.113.9',
    'x-real-ip supports ipv4:port',
  )

  // Verify DSMATRIX_REQUEST_TIMEOUT_MS bounds & default (30 min = 1_800_000 ms).
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 1_800_000)
  const baseEnv = {
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1:8080',
    DSMATRIX_SERVER_SECRET: 'z'.repeat(40),
  }
  assert.equal(loadConfig(baseEnv).requestTimeoutMs, 1_800_000)
  assert.equal(loadConfig({ ...baseEnv, DSMATRIX_REQUEST_TIMEOUT_MS: '0' }).requestTimeoutMs, 0)
  assert.throws(() => loadConfig({ ...baseEnv, DSMATRIX_REQUEST_TIMEOUT_MS: '60000' }), /DSMATRIX_REQUEST_TIMEOUT_MS/)

  // Verify broad DSMATRIX_TRUST_PROXY=private emits runtime-config warning.
  const privateCfg = loadConfig({ ...baseEnv, DSMATRIX_TRUST_PROXY: 'private' })
  const privateSnap = buildRuntimeConfigSnapshot({
    config: privateCfg,
    env: { ...baseEnv, DSMATRIX_TRUST_PROXY: 'private' },
    tenant: await app.store.tenant(),
  })
  assert.equal(privateSnap.items.find(item => item.key === 'DSMATRIX_TRUST_PROXY')?.status, 'warn')
  assert.ok(privateSnap.warnings.some(w => w.code === 'trust_proxy_broad_private'), 'broad private trustProxy raises warning')

  // Verify intranet server defaults (client_update_mode=hosted, fallbackRegistries=[], no public npm registries)
  // plus trusted proxy rate-limit isolation and stalled upload 408 timeout.
  const intranetDir = join(work, 'intranet-server')
  mkdirSync(intranetDir, { recursive: true })
  const intranetConfig = loadConfig({
    DSMATRIX_PUBLIC_URL: 'http://127.0.0.1',
    DSMATRIX_SERVER_SECRET: 'i'.repeat(40),
    PORT: '0',
    HOST: '127.0.0.1',
    DSMATRIX_TENANT_ID: 'intranet',
    DSMATRIX_TENANT_NAME: 'Intranet Corp',
    DSMATRIX_OUTBOUND_POLICY: 'intranet',
    DSMATRIX_TRUST_PROXY: 'loopback',
    DSMATRIX_AUTH_RATE_LIMIT_PER_MIN: '2',
    DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN: '2',
    DSMATRIX_PASSWORD_LOGIN: '1',
    DSMATRIX_CLIENT_RELEASES_DIR: join(intranetDir, 'client-releases'),
    DSMATRIX_RUNTIME_PACKS_DIR: join(intranetDir, 'runtime-packs'),
  })
  const prevTokRateLimit = process.env['DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN']
  process.env['DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN'] = '2'
  let intranetApp
  try {
    intranetApp = await createApp({
      config: intranetConfig,
      db: await openDb('sqlite:' + join(intranetDir, 'intranet.sqlite')),
    })
  } finally {
    if (prevTokRateLimit === undefined) delete process.env['DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN']
    else process.env['DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN'] = prevTokRateLimit
  }
  const intranetBase = await intranetApp.listen()
  try {
    const intranetUser = await intranetApp.store.createUser({
      email: 'intra@corp.local', name: 'Intra User', role: 'member',
    })
    const intranetPolicy = tenantClientUpdatePolicy(await intranetApp.store.tenant(), {
      defaultMode: defaultClientUpdateModeFor(intranetConfig.outboundPolicy),
    })
    assert.equal(intranetPolicy.mode, 'hosted', 'intranet outbound policy defaults client_update_mode to hosted')
    const intranetState = await intranetApp.composer.compose(intranetUser, undefined, { forceUpdates: true })
    assert.equal(intranetState.updates?.feedUrl, intranetConfig.publicUrl + '/v1/client-updates/dsmatrix-latest.json', 'intranet compose emits hosted feedUrl by default')
    assert.deepEqual(intranetState.plugins?.fallbackRegistries, [], 'intranet compose locks fallbackRegistries to [] without public npm registries')

    // Proxy-aware rate limiting on API.token (limit=2/min) and API.deviceCode (limit=30/min).
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const r = await fetch(intranetBase + API.token, {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.10' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'invalid', client_id: 'dsmatrix' }),
      })
      assert.notEqual(r.status, 429, `token attempt ${attempt + 1} from .10 is not rate-limited`)
    }
    const rTokBlocked = await fetch(intranetBase + API.token, {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'invalid', client_id: 'dsmatrix' }),
    })
    assert.equal(rTokBlocked.status, 429, '3rd token request from .10 hits rate limit')
    const rTokOther = await fetch(intranetBase + API.token, {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.11' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'invalid', client_id: 'dsmatrix' }),
    })
    assert.notEqual(rTokOther.status, 429, 'distinct X-Forwarded-For client .11 has its own token rate-limit bucket')

    for (let attempt = 0; attempt < 30; attempt += 1) {
      const r = await fetch(intranetBase + API.deviceCode, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.50' },
        body: JSON.stringify({ client_id: 'dsmatrix' }),
      })
      assert.equal(r.status, 200, `deviceCode attempt ${attempt + 1} from .50 succeeds`)
    }
    const rDevBlocked = await fetch(intranetBase + API.deviceCode, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.50' },
      body: JSON.stringify({ client_id: 'dsmatrix' }),
    })
    assert.equal(rDevBlocked.status, 429, '31st deviceCode request from .50 hits rate limit')
    const rDevOther = await fetch(intranetBase + API.deviceCode, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.51' },
      body: JSON.stringify({ client_id: 'dsmatrix' }),
    })
    assert.equal(rDevOther.status, 200, 'distinct X-Forwarded-For client .51 has its own deviceCode bucket')

    // Stalled upload streams abort with 408 upload_timeout instead of hanging indefinitely.
    assert.equal(intranetApp.server.requestTimeout, 1_800_000, 'HTTP server applies config.requestTimeoutMs')
    const stalledClientStream = new PassThrough()
    stalledClientStream.headers = {}
    await assert.rejects(
      () => intranetApp.clientReleases.uploadAssetFromStream(stalledClientStream, {
        version: '2.3.1', platform: 'win-x64', filename: 'stalled.exe', idleTimeoutMs: 80,
      }, 'admin'),
      err => err?.status === 408 && err?.code === 'upload_timeout',
      'stalled client installer upload rejects with 408 upload_timeout',
    )
    stalledClientStream.destroy()
    const stalledRuntimeStream = new PassThrough()
    stalledRuntimeStream.headers = {}
    await assert.rejects(
      () => intranetApp.runtimePacks.uploadFromStream(stalledRuntimeStream, 'stalled.zip', 'admin', { idleTimeoutMs: 80 }),
      err => err?.status === 408 && err?.code === 'upload_timeout',
      'stalled runtime pack upload rejects with 408 upload_timeout',
    )
    stalledRuntimeStream.destroy()
  } finally {
    await intranetApp.close()
  }

  console.log('✓ server-hosted client releases, intranet defaults, trusted proxy rate limits, stalled upload 408, and audit chain verified')
}
