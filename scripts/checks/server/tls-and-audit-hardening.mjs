import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../../../apps/server/src/app.ts'
import { verifyAudit } from '../../../apps/server/src/audit.ts'
import { loadConfig } from '../../../apps/server/src/config.ts'
import { openDb } from '../../../apps/server/src/db.ts'

export function registerTlsAndAuditHardeningTests() {
test('self-signed HTTPS + DSMATRIX_TLS_CA_FILE end-to-end join, download, and MDM precedence', async () => {
  const { createServer: createHttpsServer } = await import('node:https')
  const { request: httpReq } = await import('node:http')
  const { generateTestCaAndLeaf } = await import('../../lib/test-x509.mjs')
  const { keyFingerprint, verifyEnterpriseTlsCaBundle } = await import('@dsmatrix/protocol')
  const { createEnterpriseController } = await import('../../../src/pro/enterprise/controller.ts')
  const { ENTERPRISE_CA_FILE } = await import('../../../src/pro/enterprise/tls-ca.ts')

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
    const { fetchSignedTlsCaUntrusted, createNodeCaFetch } = await import('../../../src/pro/enterprise/tls-ca.ts')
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
    const { loadManagedSource } = await import('../../../src/pro/enterprise/managed-source.ts')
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
    const { resolveComposeCapabilities } = await import('../../../apps/server/src/compose.ts')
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
}
