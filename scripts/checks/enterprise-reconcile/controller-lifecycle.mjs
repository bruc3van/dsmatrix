import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { API, generateOrganizationKey, PROTOCOL_VERSION, signDocument } from '@dsmatrix/protocol'
import { DENIAL_LOG_FILE, removeManagedConfiguration, planPluginSync, readLocalInstalledPlugins, syncManagedPluginsDetailed } from '@dsmatrix/runtime-reconciler'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { isServerCacheUsableOffline } from '../../../src/pro/enterprise/offline-policy.ts'
import { PLAIN_CODEC, ServerSession } from '../../../src/pro/enterprise/server-session.ts'
import { CredentialEncryptionError } from '../../../src/pro/security/secret-codec.ts'
import { work, home, base } from './harness.mjs'

export function registerControllerLifecycleTests() {
  test('controller terminal error routing, abortable sign-in/join, invalid_device_proof retry, clock_skew offline/expired handling, wipe code persistence, concurrent 401 dedup, and no double-browser loop verified', async () => {
    // Controller-level terminal session error handling, no double browser open on prepare(true), abortable signIn, and concurrent 401 single refresh.
    const { record, privateKeyPem } = generateOrganizationKey()
    const entHome = join(work, 'ent-terminal-test')
    const managedDir = join(work, 'ent-terminal-managed')
    mkdirSync(managedDir, { recursive: true })
    mkdirSync(join(entHome, 'enterprise'), { recursive: true })
    const enrollment = {
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: 'https://ent-term.example',
      organization: { id: 'org-term', name: 'Term Org' },
      keys: [record],
    }
    writeFileSync(join(managedDir, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(entHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
      sealed: 'rt-1',
      encrypted: false,
    }))
    const devKeys = generateKeyPairSync('ed25519')
    writeFileSync(join(entHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_1',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const desiredPayload = signDocument({
      schema: 'dsmatrix/desired-state',
      version: 1,
      revision: 1,
      issuedAt: new Date().toISOString(),
      organization: { id: 'org-term', name: 'Term Org' },
    }, privateKeyPem, record.keyId)

    let failSkills401 = false
    let refreshCount = 0
    let accessSeq = 0
    const ctrl = createEnterpriseController({
      clientHome: entHome,
      managedDir,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          refreshCount += 1
          accessSeq += 1
          return new Response(JSON.stringify({
            access_token: 'at-' + String(accessSeq),
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-' + String(accessSeq + 1),
            user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify(desiredPayload), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.skills)) {
          if (failSkills401) {
            return new Response(JSON.stringify({ error: 'password_reset' }), { status: 401, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({ skills: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ revision: 1, changed: false }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const readiness = await ctrl.prepare(false)
      assert.equal(readiness.kind, 'ready')
      let retiredEvent = null
      ctrl.startPolling((next) => { retiredEvent = next })
      // Trigger terminal 401 through companySkills() -> must fire onRetired immediately
      failSkills401 = true
      await assert.rejects(ctrl.companySkills(), error => error.code === 'password_reset')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(retiredEvent?.kind, 'sign-in', 'companySkills 401 must trigger controller onRetired callback')
      assert.equal(retiredEvent?.reasonCode, 'password_reset')
    } finally {
      ctrl.stop()
    }

    // Missing session checkNow() triggers onRetired cleanly on a fresh polling controller
    const missingHome = join(work, 'ent-missing-test')
    const missingManaged = join(work, 'ent-missing-managed')
    mkdirSync(missingManaged, { recursive: true })
    mkdirSync(join(missingHome, 'enterprise'), { recursive: true })
    writeFileSync(join(missingManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(missingHome, 'enterprise', 'state.json'), JSON.stringify({
      receivedAt: Date.now(),
      source: 'server',
      state: desiredPayload.payload,
      envelope: desiredPayload,
    }))
    const missingCtrl = createEnterpriseController({
      clientHome: missingHome,
      managedDir: missingManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
      log: () => {},
    })
    try {
      let missingRetired = null
      missingCtrl.startPolling((next) => { missingRetired = next })
      await missingCtrl.checkNow()
      assert.equal(missingRetired?.kind, 'sign-in', 'checkNow with missing session must trigger onRetired')
    } finally {
      missingCtrl.stop()
    }

    // Abortable signIn releases loopback immediately with cancelled kind
    const abortHome = join(work, 'ent-abort-test')
    mkdirSync(abortHome, { recursive: true })
    const abortSession = new ServerSession({
      enrollment, home: abortHome, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '2.0.9', signInTimeoutMs: 30_000,
    })
    const ac = new AbortController()
    const signInPromise = abortSession.signIn(ac.signal)
    setTimeout(() => { ac.abort() }, 20)
    await assert.rejects(signInPromise, error => error.kind === 'cancelled', 'aborting signIn signal must cancel immediately')

    // Concurrent 401 requests only refresh once when the first request refreshes the token
    const concHome = join(work, 'ent-conc-test')
    mkdirSync(concHome, { recursive: true })
    writeFileSync(join(concHome, 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice' },
      sealed: 'rt-c1',
      encrypted: false,
    }))
    writeFileSync(join(concHome, 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_c1',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let concRefreshes = 0
    let concAccess = 0
    let expireFirstToken = false
    let stale401Count = 0
    const concSession = new ServerSession({
      enrollment, home: concHome, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '2.0.9',
      fetchImpl: async (url, init) => {
        const href = String(url)
        if (href.includes(API.token)) {
          concRefreshes += 1
          concAccess += 1
          return new Response(JSON.stringify({
            access_token: 'conc-at-' + String(concAccess),
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'conc-rt-' + String(concAccess + 1),
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        const authHeader = new Headers(init?.headers).get('authorization')
        if (expireFirstToken && authHeader === 'Bearer conc-at-1') {
          stale401Count += 1
          await new Promise(resolve => setTimeout(resolve, 25))
          return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    await concSession.listSkills()
    assert.equal(concRefreshes, 1, 'warm-up must obtain conc-at-1 with a single refresh')
    expireFirstToken = true
    const [rA, rB] = await Promise.all([concSession.listSkills(), concSession.listSkills()])
    assert.deepEqual([rA, rB], [[], []])
    assert.equal(stale401Count, 2, 'both concurrent requests must hit 401 on the stale token')
    assert.equal(concRefreshes, 2, 'concurrent 401 on the same stale token must share a single refresh')

    // prepare(true) must not open the browser a second time when post-sign-in fetchDesiredState fails
    const noLoopHome = join(work, 'ent-noloop-test')
    const noLoopManaged = join(work, 'ent-noloop-managed')
    mkdirSync(noLoopManaged, { recursive: true })
    writeFileSync(join(noLoopManaged, 'enrollment.json'), JSON.stringify(enrollment))
    let openBrowserCalls = 0
    const noLoopCtrl = createEnterpriseController({
      clientHome: noLoopHome,
      managedDir: noLoopManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async (authUrl) => {
        openBrowserCalls += 1
        const parsed = new URL(authUrl)
        const redirectUri = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        void fetch(redirectUri + '?code=fake&state=' + encodeURIComponent(state)).catch(() => undefined)
      },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'nl-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'nl-rt',
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.devices)) {
          return new Response(JSON.stringify({ deviceId: 'dev_nl' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify({ error: 'clock_skew', serverTime: Date.now() + 12 * 60_000 }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const res = await noLoopCtrl.prepare(true)
      assert.equal(res.kind, 'sign-in')
      assert.equal(res.reasonCode, 'clock_skew')
      assert.equal(openBrowserCalls, 1, 'prepare(true) must not open browser a second time after signIn succeeds')
    } finally {
      noLoopCtrl.stop()
    }

    // Bug 6 + Suggestion 11: signedInThisCall prevents double browser open on sign-in-required,
    // and retryOnly prevents opening browser when retrying after clock_skew hits an expired session.
    const noLoopRevokedHome = join(work, 'ent-noloop-revoked')
    const noLoopRevokedManaged = join(work, 'ent-noloop-revoked-managed')
    mkdirSync(noLoopRevokedManaged, { recursive: true })
    writeFileSync(join(noLoopRevokedManaged, 'enrollment.json'), JSON.stringify(enrollment))
    let revokedBrowserCalls = 0
    const noLoopRevokedCtrl = createEnterpriseController({
      clientHome: noLoopRevokedHome,
      managedDir: noLoopRevokedManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async (authUrl) => {
        revokedBrowserCalls += 1
        const parsed = new URL(authUrl)
        const redirectUri = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        void fetch(redirectUri + '?code=fake&state=' + encodeURIComponent(state)).catch(() => undefined)
      },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'nl-rev-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'nl-rev-rt',
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.devices)) {
          return new Response(JSON.stringify({ deviceId: 'dev_nl_rev' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify({ error: 'session_revoked' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const revokedRes = await noLoopRevokedCtrl.prepare(true)
      assert.equal(revokedRes.kind, 'sign-in')
      assert.equal(revokedRes.reasonCode, 'session_revoked')
      assert.equal(revokedBrowserCalls, 1, 'signedInThisCall must stop retry loop on sign-in-required')
      const retryOnlyRes = await noLoopRevokedCtrl.prepare(true, undefined, { retryOnly: true })
      assert.equal(retryOnlyRes.kind, 'sign-in')
      assert.equal(revokedBrowserCalls, 1, 'retryOnly must never open browser when session is missing')
    } finally {
      noLoopRevokedCtrl.stop()
    }

    // Bug 4: wipe preserves RetiredNotice.code on disk
    const wipeCodeHome = join(work, 'ent-wipecode-home')
    const wipeCodeManaged = join(work, 'ent-wipecode-managed')
    mkdirSync(wipeCodeManaged, { recursive: true })
    mkdirSync(join(wipeCodeHome, 'enterprise'), { recursive: true })
    writeFileSync(join(wipeCodeManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(wipeCodeHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice' },
      sealed: 'rt-wc',
      encrypted: false,
    }))
    writeFileSync(join(wipeCodeHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_wc',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const wipeCodeCtrl = createEnterpriseController({
      clientHome: wipeCodeHome,
      managedDir: wipeCodeManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({ access_token: 'at-wc', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-wc2', user: { id: 'u1', name: 'Alice' } }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ error: 'device_revoked' }), { status: 403, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      const blocked = await wipeCodeCtrl.prepare(false)
      assert.equal(blocked.kind, 'blocked')
      const persistedNotice = JSON.parse(readFileSync(join(wipeCodeHome, 'enterprise', 'retired-notice.json'), 'utf8'))
      assert.equal(persistedNotice.code, 'device_revoked', 'wipe() must persist notice.code to retired-notice.json')
    } finally {
      wipeCodeCtrl.stop()
    }

    // Bug 5: joinOrganisation honours pre-aborted AbortSignal
    const joinAbortCtrl = createEnterpriseController({
      clientHome: join(work, 'ent-join-abort-home'),
      managedDir: join(work, 'ent-join-abort-managed'),
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => { throw new Error('must not open browser when signal is aborted') },
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async () => new Response('{}', { status: 200 }),
      log: () => {},
    })
    try {
      const aborted = new AbortController()
      aborted.abort()
      const joinAbortRes = await joinAbortCtrl.joinOrganisation('https://ent-term.example', async () => true, aborted.signal)
      assert.equal(joinAbortRes.ok, false)
      assert.equal(joinAbortRes.cancelled, true, 'joinOrganisation must cancel immediately when signal is aborted')
    } finally {
      joinAbortCtrl.stop()
    }

    // invalid_device_proof retries once before forgetting session only (keeping device.json intact)
    const proofHome = join(work, 'ent-proof-retry')
    mkdirSync(proofHome, { recursive: true })
    writeFileSync(join(proofHome, 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice' },
      sealed: 'rt-proof-1',
      encrypted: false,
    }))
    writeFileSync(join(proofHome, 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_proof',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let proofFailuresRemaining = 1
    let proofSkillCalls = 0
    const proofSession = new ServerSession({
      enrollment, home: proofHome, secrets: PLAIN_CODEC, openBrowser: async () => {}, clientVersion: '2.0.9',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'proof-at-1',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-proof-2',
            user: { id: 'u1', name: 'Alice' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        proofSkillCalls += 1
        if (proofFailuresRemaining > 0) {
          proofFailuresRemaining -= 1
          return new Response(JSON.stringify({ error: 'invalid_device_proof' }), { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ skills: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    assert.deepEqual(await proofSession.listSkills(), [], 'transient invalid_device_proof must recover on single retry')
    assert.equal(proofSkillCalls, 2)
    assert.equal(existsSync(join(proofHome, 'session.json')), true, 'session.json preserved after transient invalid_device_proof')
    assert.equal(existsSync(join(proofHome, 'device.json')), true, 'device.json preserved after transient invalid_device_proof')
    proofFailuresRemaining = 5
    await assert.rejects(
      proofSession.listSkills(),
      error => error.kind === 'sign-in-required' && error.code === 'invalid_device_proof',
      'persistent invalid_device_proof must fail after retry',
    )
    assert.equal(existsSync(join(proofHome, 'session.json')), false, 'session.json cleared after persistent invalid_device_proof')
    assert.equal(existsSync(join(proofHome, 'device.json')), true, 'device.json must stay intact after invalid_device_proof to avoid burning maxDevicesPerUser slots')

    // Poll tick on clock_skew stays offline while cache is usable, and opens clock_skew retry when cache is expired (keeping session.json).
    const skewTickHome = join(work, 'ent-skew-tick')
    const skewTickManaged = join(work, 'ent-skew-tick-managed')
    mkdirSync(skewTickManaged, { recursive: true })
    mkdirSync(join(skewTickHome, 'enterprise'), { recursive: true })
    writeFileSync(join(skewTickManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(skewTickHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
      sealed: 'rt-skew',
      encrypted: false,
    }))
    writeFileSync(join(skewTickHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_skew',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let returnSkewOnDesired = false
    const skewTickCtrl = createEnterpriseController({
      clientHome: skewTickHome,
      managedDir: skewTickManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'skew-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-skew-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          if (returnSkewOnDesired) {
            return new Response(JSON.stringify({ error: 'clock_skew', serverTime: Date.now() + 10 * 60_000 }), { status: 401, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify(desiredPayload), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ revision: 1, changed: false }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await skewTickCtrl.prepare(false)).kind, 'ready')
      let skewRetired = null
      skewTickCtrl.startPolling((next) => { skewRetired = next })
      returnSkewOnDesired = true
      await skewTickCtrl.checkNow()
      assert.equal(skewRetired, null, 'clock_skew while offline cache is still usable must stay offline without stopping host')
      // Expire the cached state beyond offline grace and re-check -> must emit clock_skew sign-in modal without deleting session.json
      const stateFile = join(skewTickHome, 'enterprise', 'state.json')
      const cachedState = JSON.parse(readFileSync(stateFile, 'utf8'))
      writeFileSync(stateFile, JSON.stringify({ ...cachedState, receivedAt: 0 }))
      await skewTickCtrl.checkNow()
      assert.equal(skewRetired?.kind, 'sign-in', 'clock_skew with expired cache must trigger clock_skew retry modal')
      assert.equal(skewRetired?.reasonCode, 'clock_skew')
      assert.equal(existsSync(join(skewTickHome, 'enterprise', 'session.json')), true, 'clock_skew retirement must keep session.json intact')
    } finally {
      skewTickCtrl.stop()
    }

    // Regression: checkNow() must await in-flight watchLoop retirement even after wipe() sets stopped=true.
    const retireRaceHome = join(work, 'ent-retire-race')
    const retireRaceManaged = join(work, 'ent-retire-race-managed')
    mkdirSync(retireRaceManaged, { recursive: true })
    mkdirSync(join(retireRaceHome, 'enterprise'), { recursive: true })
    writeFileSync(join(retireRaceManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(retireRaceHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
      sealed: 'rt-race',
      encrypted: false,
    }))
    writeFileSync(join(retireRaceHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_race',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let enteredWipeResolve
    const enteredWipePromise = new Promise((resolveEntered) => { enteredWipeResolve = resolveEntered })
    let releaseWipeResolve
    const releaseWipePromise = new Promise((resolveRelease) => { releaseWipeResolve = resolveRelease })
    let watchShouldRevoke = false
    let wakeWatchResolve
    const retireRaceCtrl = createEnterpriseController({
      clientHome: retireRaceHome,
      managedDir: retireRaceManaged,
      clientVersion: '2.0.9',
      chinese: () => true,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      beforeWipe: async () => {
        enteredWipeResolve()
        await releaseWipePromise
      },
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'race-at',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-race-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@term.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.watch)) {
          if (!watchShouldRevoke) {
            await new Promise((resolveWake) => { wakeWatchResolve = resolveWake })
          }
          return new Response(JSON.stringify({ error: 'device_revoked' }), { status: 403, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify(desiredPayload), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await retireRaceCtrl.prepare(false)).kind, 'ready')
      const raceRetiredEvents = []
      retireRaceCtrl.startPolling((next) => { raceRetiredEvents.push(next) })
      watchShouldRevoke = true
      wakeWatchResolve?.()
      await enteredWipePromise
      assert.equal(raceRetiredEvents.length, 0, 'callback has not fired yet while beforeWipe is still running')
      const checkNowDuringWipe = retireRaceCtrl.checkNow()
      setTimeout(() => { releaseWipeResolve() }, 40)
      await checkNowDuringWipe
      assert.equal(raceRetiredEvents.length, 1, 'checkNow() must await in-flight retirement callback completion')
      assert.equal(raceRetiredEvents[0]?.kind, 'blocked')
    } finally {
      releaseWipeResolve?.()
      wakeWatchResolve?.()
      retireRaceCtrl.stop()
    }
    console.log('✓ controller terminal error routing, abortable sign-in/join, invalid_device_proof retry, clock_skew offline/expired handling, wipe code persistence, checkNow retirement barrier, concurrent 401 dedup, and no double-browser loop verified')
  })

  test('M3 hardening regressions: clock rollback, symlink bundled seat, sync retireOnce, concurrent uploadDenials, stop/waitIdle, joinInFlight, device corruption, reloadManagedSource, idempotent knowledge removal', async () => {
    const orgKey = generateOrganizationKey()
    const devKeys = generateKeyPairSync('ed25519')
    const baseState = {
      ...base,
      issuedAt: new Date(1_700_000_000_000).toISOString(),
      expiresAt: new Date(1_700_000_000_000 + 7 * 86_400_000).toISOString(),
      offline: { graceDays: 3 },
    }

    // M3-2: isServerCacheUsableOffline rejects system clock rollback beyond tolerance
    const cachedDoc = { state: baseState, receivedAt: 1_700_000_000_000, source: 'server' }
    assert.equal(isServerCacheUsableOffline(cachedDoc, 1_700_000_000_000 + 60_000), true, 'normal forward time within grace is usable')
    assert.equal(isServerCacheUsableOffline(cachedDoc, 1_700_000_000_000 - 10 * 60_000), false, 'clock rollback > 5m before receivedAt must be rejected')
    assert.equal(isServerCacheUsableOffline(cachedDoc, 1_700_000_000_000 + 4 * 86_400_000), false, 'forward time past graceDays must be rejected')

    // M3-3: symlink/junction bundled seat recognition & cleanup in plugin-sync
    const seatHome = home({ bundles: ['@deepseek-ai/dsh-base', 'dsh-market-pro'] })
    const seatProfile = join(seatHome, 'profiles', 'desktop')
    const seatCache = join(seatProfile, '.dsmatrix-market')
    const seatLink = join(seatProfile, 'node_modules', 'dsh-market-pro')
    mkdirSync(seatCache, { recursive: true })
    mkdirSync(join(seatProfile, 'node_modules'), { recursive: true })
    writeFileSync(join(seatCache, '.dsmatrix-seat.json'), JSON.stringify({ owner: 'dsmatrix', version: '1.0.0' }))
    writeFileSync(join(seatCache, 'package.json'), JSON.stringify({ name: 'dsh-market-pro', version: '1.0.0' }))
    symlinkSync(seatCache, seatLink, process.platform === 'win32' ? 'junction' : 'dir')

    const installedMap = readLocalInstalledPlugins(seatHome)
    assert.equal(installedMap.get('dsh-market-pro')?.bundledSeat, true, 'symlink/junction bundled seat must be detected')
    const reqPlan = planPluginSync({
      ...base,
      plugins: { required: [{ name: 'dsh-market-pro', spec: 'dsh-market-pro@1.0.0', policy: 'exact' }] },
    }, seatHome)
    assert.deepEqual(reqPlan.install, [], 'required bundled seat symlink must satisfy exact policy without reinstall')

    const blockState = { ...base, plugins: { blocked: ['dsh-market-pro'] } }
    const blockPlan = planPluginSync(blockState, seatHome)
    assert.deepEqual(blockPlan.remove, ['dsh-market-pro'], 'blocked bundled seat symlink must be planned for removal')
    const syncOutcome = await syncManagedPluginsDetailed(blockState, seatHome, async () => ({ ok: true, output: '' }))
    assert.deepEqual(syncOutcome.problems, [], 'blocking symlink/junction bundled seat must remove cleanly without errors')
    assert.equal(lstatSync(seatLink, { throwIfNoEntry: false }), undefined, 'bundled seat link must be removed')
    assert.equal(existsSync(seatCache), false, '.dsmatrix-market cache must also be removed')

    // M3-4 & M3-6: synchronous onRetired callback re-entering checkNow() must not double-fire; stop() keeps startPolling inert; waitIdle() settles
    const syncRetireHome = join(work, 'm3-sync-retire')
    const syncRetireManaged = join(work, 'm3-sync-retire-managed')
    mkdirSync(syncRetireManaged, { recursive: true })
    mkdirSync(join(syncRetireHome, 'enterprise'), { recursive: true })
    const enrollment = {
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: 'https://m3.acme.example',
      organization: { id: 'acme', name: 'Acme' },
      keys: [orgKey.record],
    }
    const signedDesired = signDocument({ ...baseState, revision: 2 }, orgKey.privateKeyPem, orgKey.record.keyId)
    writeFileSync(join(syncRetireManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(syncRetireHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-m3',
      encrypted: false,
    }))
    writeFileSync(join(syncRetireHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_m3',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    let failAuth = false
    const syncRetireCtrl = createEnterpriseController({
      clientHome: syncRetireHome,
      managedDir: syncRetireManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          if (failAuth) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } })
          return new Response(JSON.stringify({
            access_token: 'at-m3',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-m3-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          if (failAuth) return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401, headers: { 'content-type': 'application/json' } })
          return new Response(JSON.stringify(signedDesired), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.watch)) {
          return new Promise(() => {})
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await syncRetireCtrl.prepare(false)).kind, 'ready')
      const fired = []
      syncRetireCtrl.startPolling((next) => {
        fired.push(next)
        // Synchronous re-entrant checkNow inside sign-in-required callback must not trigger a second retirement.
        void syncRetireCtrl.checkNow()
      })
      failAuth = true
      await syncRetireCtrl.checkNow()
      assert.equal(fired.length, 1, 'sign-in-required callback must fire exactly once even on synchronous re-entry')
      assert.equal(fired[0]?.kind, 'sign-in')
      syncRetireCtrl.stop()
      await syncRetireCtrl.waitIdle()
      // Calling startPolling after stop() must stay inert
      let postStopFired = 0
      syncRetireCtrl.startPolling(() => { postStopFired += 1 })
      assert.equal(postStopFired, 0)
    } finally {
      syncRetireCtrl.stop()
      await syncRetireCtrl.waitIdle()
    }

    // M3-5: concurrent uploadDenials preserves fresh events written during in-flight sendAudit (both success & failure rollback)
    const denialHome = join(work, 'm3-denials')
    const denialManaged = join(work, 'm3-denials-managed')
    mkdirSync(denialManaged, { recursive: true })
    mkdirSync(join(denialHome, 'enterprise'), { recursive: true })
    writeFileSync(join(denialManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(denialHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-denial',
      encrypted: false,
    }))
    writeFileSync(join(denialHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_denial',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const uploadedTargets = []
    let releaseFirstAudit
    const firstAuditEntered = new Promise((resolveEntered) => {
      releaseFirstAudit = { resolveEntered }
    })
    let allowFirstAuditFinish
    const firstAuditGate = new Promise((resolveGate) => { allowFirstAuditFinish = resolveGate })
    let auditCallCount = 0
    const denialCtrl = createEnterpriseController({
      clientHome: denialHome,
      managedDir: denialManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url, init) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'at-denial',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-denial-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          return new Response(JSON.stringify(signedDesired), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.audit)) {
          auditCallCount += 1
          const body = JSON.parse(String(init?.body ?? '{}'))
          for (const ev of body.events ?? []) uploadedTargets.push(ev.target)
          if (auditCallCount === 1) {
            releaseFirstAudit.resolveEntered()
            await firstAuditGate
          }
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    try {
      assert.equal((await denialCtrl.prepare(false)).kind, 'ready')
      const denialFile = join(denialCtrl.dshHome(), DENIAL_LOG_FILE)
      mkdirSync(denialCtrl.dshHome(), { recursive: true })
      // Seed a legacy leftover .sending file, an orphan pid.hex .sending batch, and an active log file
      const orphanSending = `${denialFile}.99999.aabbccddeeff.sending`
      writeFileSync(denialFile + '.sending', JSON.stringify({ at: new Date().toISOString(), tool: 'legacy-bash' }) + '\n')
      writeFileSync(orphanSending, JSON.stringify({ at: new Date().toISOString(), tool: 'orphan-bash' }) + '\n')
      writeFileSync(denialFile, JSON.stringify({ at: new Date().toISOString(), tool: 'first-bash' }) + '\n')
      const firstApply = denialCtrl.afterRuntimeReady()
      await firstAuditEntered
      // While first sendAudit is in flight, a new denial arrives and a second upload is triggered
      writeFileSync(denialFile, JSON.stringify({ at: new Date().toISOString(), tool: 'second-bash' }) + '\n')
      const secondApply = denialCtrl.afterRuntimeReady()
      allowFirstAuditFinish()
      await Promise.all([firstApply, secondApply])
      assert.ok(uploadedTargets.includes('legacy-bash'), 'legacy .sending file must be resumed')
      assert.ok(uploadedTargets.includes('orphan-bash'), 'orphan pid.hex .sending batch must be recovered and uploaded')
      assert.ok(uploadedTargets.includes('first-bash'), 'first batch denial must be uploaded')
      assert.ok(uploadedTargets.includes('second-bash'), 'concurrent fresh denial must not be overwritten or lost')
      assert.equal(existsSync(orphanSending), false, 'recovered orphan .sending batch must be removed after upload')
    } finally {
      denialCtrl.stop()
      await denialCtrl.waitIdle()
    }

    // M3-7: joinOrganisation rejects concurrent re-entry
    const joinHome = join(work, 'm3-join-reentry')
    const joinManaged = join(work, 'm3-join-reentry-managed')
    mkdirSync(joinManaged, { recursive: true })
    let releaseConfirm
    const confirmEntered = new Promise((r) => { releaseConfirm = { enter: r } })
    let finishConfirm
    const confirmGate = new Promise((r) => { finishConfirm = r })
    const joinCtrl = createEnterpriseController({
      clientHome: joinHome,
      managedDir: joinManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async () => new Response(JSON.stringify({
        protocol: PROTOCOL_VERSION,
        organization: { id: 'acme', name: 'Acme' },
        signIn: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
      log: () => {},
    })
    const firstJoin = joinCtrl.joinOrganisation('https://join.acme.example', async () => {
      releaseConfirm.enter()
      await confirmGate
      return false
    })
    await confirmEntered
    const secondJoin = await joinCtrl.joinOrganisation('https://join.acme.example', async () => true)
    assert.equal(secondJoin.ok, false, 'concurrent joinOrganisation must be rejected')
    assert.match(secondJoin.error ?? '', /already in progress/i)
    finishConfirm()
    const firstJoinRes = await firstJoin
    assert.equal(firstJoinRes.cancelled, true)

    // M3-9: ServerSession refuses to rotate keys when device.json exists but is corrupted; withdrawSkillSubmission validates id
    const corruptDevHome = join(work, 'm3-corrupt-device')
    mkdirSync(corruptDevHome, { recursive: true })
    writeFileSync(join(corruptDevHome, 'device.json'), '{truncated-json', 'utf8')
    writeFileSync(join(corruptDevHome, 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-corrupt',
      encrypted: false,
    }))
    const corruptSession = new ServerSession({
      enrollment,
      home: corruptDevHome,
      secrets: PLAIN_CODEC,
      openBrowser: async () => {},
      clientVersion: '2.1.0',
      chinese: () => false,
      fetchImpl: async (url) => {
        if (String(url).includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'at-c',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-c2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    await assert.rejects(() => corruptSession.fetchDesiredState(), CredentialEncryptionError, 'corrupted device.json must throw CredentialEncryptionError instead of silently rotating keys')
    assert.equal(readFileSync(join(corruptDevHome, 'device.json'), 'utf8'), '{truncated-json', 'corrupted device.json must not be overwritten')
    await assert.rejects(() => corruptSession.withdrawSkillSubmission('../escape'), /Invalid skill submission identifier/)
    await assert.rejects(() => corruptSession.withdrawSkillSubmission(''), /Invalid skill submission identifier/)

    // M3-10: reloadManagedSource rebuilds session even when server & org id are unchanged (e.g. rotated org keys)
    const reloadHome = join(work, 'm3-reload-source')
    const reloadManaged = join(work, 'm3-reload-source-managed')
    mkdirSync(reloadManaged, { recursive: true })
    mkdirSync(join(reloadHome, 'enterprise'), { recursive: true })
    writeFileSync(join(reloadManaged, 'enrollment.json'), JSON.stringify(enrollment))
    writeFileSync(join(reloadHome, 'enterprise', 'session.json'), JSON.stringify({
      server: enrollment.server,
      user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
      sealed: 'rt-reload',
      encrypted: false,
    }))
    writeFileSync(join(reloadHome, 'enterprise', 'device.json'), JSON.stringify({
      server: enrollment.server,
      deviceId: 'dev_reload',
      publicKey: devKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: devKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }))
    const newOrgKey = generateOrganizationKey()
    let serveNewKey = false
    const reloadCtrl = createEnterpriseController({
      clientHome: reloadHome,
      managedDir: reloadManaged,
      clientVersion: '2.1.0',
      chinese: () => false,
      policyPluginAvailable: () => true,
      secrets: () => PLAIN_CODEC,
      openBrowser: async () => {},
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.3.0',
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.includes(API.token)) {
          return new Response(JSON.stringify({
            access_token: 'at-reload',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-reload-2',
            user: { id: 'u1', name: 'Alice', email: 'alice@m3.example' },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (href.includes(API.desiredState)) {
          const doc = serveNewKey
            ? signDocument({ ...baseState, revision: 3 }, newOrgKey.privateKeyPem, newOrgKey.record.keyId)
            : signedDesired
          return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      log: () => {},
    })
    assert.equal((await reloadCtrl.prepare(false)).kind, 'ready')
    // Rotate org keys in enrollment.json keeping same server + org id
    writeFileSync(join(reloadManaged, 'enrollment.json'), JSON.stringify({ ...enrollment, keys: [newOrgKey.record] }))
    serveNewKey = true
    reloadCtrl.reloadManagedSource()
    assert.equal((await reloadCtrl.prepare(false)).kind, 'ready', 'reloadManagedSource must rebuild ServerSession with updated enrollment keys')
    reloadCtrl.stop()

    // M3-11: second removeManagedConfiguration with no knowledge dir returns changed === false
    const idemHome = home()
    const lockedPath = join(idemHome, 'enterprise-locked.patch.yml')
    removeManagedConfiguration({ dshHome: idemHome, lockedOverlayPath: lockedPath })
    const secondRemove = removeManagedConfiguration({ dshHome: idemHome, lockedOverlayPath: lockedPath })
    assert.equal(secondRemove.changed, false, 'idempotent removeManagedConfiguration with absent knowledge dir must report changed === false')

    console.log('✓ M3 hardening regressions verified')
  })

}
