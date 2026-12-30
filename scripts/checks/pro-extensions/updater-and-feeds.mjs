import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scratch, bundleAndImport } from './harness.mjs'

export async function runUpdaterAndFeedsPhase(ctx) {
  const { updaterMod } = ctx
  {
    const { createHash } = await import('node:crypto')
    const { createServer: createHttpServer } = await import('node:http')
    const { generateOrganizationKey, signClientUpdateFeed } = await import('@dsmatrix/protocol')
    const { buildNodeCaEnv, verifyPeerCertificateAgainstCa } = await import('../../../src/pro/enterprise/tls-ca.ts')
    const { generateTestCaAndLeaf, generateTestThreeTierChain } = await import('../../lib/test-x509.mjs')
    const electronStubPlugin = {
      name: 'electron-stub',
      setup(buildCtx) {
        buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub' }))
        buildCtx.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
          contents: 'export const app = { quit() {} }; export const dialog = { async showMessageBox() { return { response: 1 } } }; export const net = {}; export const shell = { showItemInFolder() {}, async openExternal() {} };',
          loader: 'js',
        }))
      },
    }
    const proUpdaterMod = await bundleAndImport('src/pro/updater/index.ts', 'updater-class', {
      external: [],
      plugins: [electronStubPlugin],
    })

    const orgKey = generateOrganizationKey()
    const otherOrgKey = generateOrganizationKey()
    const intranetOrigin = 'http://10.188.199.22:8080'
    const installerBytes = Buffer.from('MZ-signed-intranet-installer-bytes')
    const installerSha = createHash('sha256').update(installerBytes).digest('hex')
    const platKey = updaterMod.platformFeedKey(process.platform, process.arch)
    const feedBody = {
      version: '2.0.6',
      server: intranetOrigin,
      organizationId: 'acme',
      revision: 5,
      platforms: {
        [platKey]: {
          url: `${intranetOrigin}/v1/client-updates/files/${installerSha}/dsmatrix-2.0.6.bin`,
          sha256: installerSha,
        },
      },
    }
    const signedFeedBody = signClientUpdateFeed(feedBody, orgKey.privateKeyPem, orgKey.record.keyId)

    // Real local HTTP server test for checkForUpdates + downloadAndInstall streaming & SHA-256 verification.
    let localServerOrigin = ''
    const localUpdateServer = createHttpServer((req, res) => {
      if (req.url === '/v1/client-updates/dsmatrix-latest.json') {
        const localFeed = signClientUpdateFeed({
          version: '2.0.6',
          server: localServerOrigin,
          organizationId: 'acme',
          revision: 6,
          platforms: {
            [platKey]: {
              url: `${localServerOrigin}/v1/client-updates/files/${installerSha}/dsmatrix-2.0.6.bin`,
              sha256: installerSha,
            },
          },
        }, orgKey.privateKeyPem, orgKey.record.keyId)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(localFeed))
        return
      }
      if (req.url?.startsWith('/v1/client-updates/files/')) {
        res.writeHead(200, { 'content-length': String(installerBytes.length) })
        res.end(installerBytes)
        return
      }
      if (req.url === '/redirect-evil') {
        res.writeHead(302, { location: 'http://evil.example/payload.exe' })
        res.end()
        return
      }
      res.writeHead(404).end()
    })
    await new Promise((r) => localUpdateServer.listen(0, '127.0.0.1', r))
    localServerOrigin = `http://127.0.0.1:${String(localUpdateServer.address().port)}`
    // Linux hands off verified installers for manual installation and transitions directly to restartRequired.
    const expectedPostDownloadPhase = process.platform === 'linux' ? 'restartRequired' : 'downloaded'
    try {
      const localDownloadDir = join(scratch, 'real-http-updates')
      const realPhases = []
      const realUpdater = new proUpdaterMod.ProUpdater({
        currentVersion: '2.0.5',
        downloadDir: localDownloadDir,
        loadPersistence: () => ({}),
        savePersistence: () => undefined,
        managedPolicy: () => ({ feedUrl: `${localServerOrigin}/v1/client-updates/dsmatrix-latest.json`, force: true, minVersion: '2.0.6' }),
        managedUpdateTrust: () => ({ serverOrigin: localServerOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
        hostControl: () => ({ updateTasks: async () => true }),
        stopRuntimeForUpdate: async () => undefined,
        chinese: () => true,
        onStateChange: (state) => { realPhases.push(state.phase) },
        fetchImpl: fetch,
      })
      const realCheck = await realUpdater.checkForUpdates(true)
      assert.equal(realCheck.phase, 'available', realCheck.error ?? '')
      assert.equal(realCheck.info?.verifiedByOrgSignature, true)
      await realUpdater.downloadAndInstall()
      assert.ok(realPhases.includes('downloaded'))
      assert.equal(realUpdater.getState().phase, expectedPostDownloadPhase)
      assert.deepEqual(readFileSync(join(localDownloadDir, 'dsmatrix-2.0.6.bin')), installerBytes)

      // Two-phase optional update: downloadInstaller must not stop runtime, re-check must preserve downloaded, installDownloaded must reuse cached file.
      let fileRequests = 0
      let failDownload = false
      const twoPhaseServer = createHttpServer((req, res) => {
        if (req.url === '/v1/client-updates/dsmatrix-latest.json' || req.url === '/v1/client-updates/dsmatrix-exe.json') {
          const ext = req.url.endsWith('-exe.json') ? 'exe' : 'bin'
          const twoPhaseFeed = signClientUpdateFeed({
            version: '2.0.6',
            server: `http://127.0.0.1:${String(twoPhaseServer.address().port)}`,
            organizationId: 'acme',
            revision: 7,
            platforms: {
              [platKey]: {
                url: `http://127.0.0.1:${String(twoPhaseServer.address().port)}/v1/client-updates/files/${installerSha}/dsmatrix-2.0.6.${ext}`,
                sha256: installerSha,
              },
            },
          }, orgKey.privateKeyPem, orgKey.record.keyId)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(twoPhaseFeed))
          return
        }
        if (req.url?.startsWith('/v1/client-updates/files/')) {
          fileRequests += 1
          if (failDownload) {
            res.writeHead(500).end('boom')
            return
          }
          res.writeHead(200, { 'content-length': String(installerBytes.length) })
          res.end(installerBytes)
          return
        }
        res.writeHead(404).end()
      })
      await new Promise((r) => twoPhaseServer.listen(0, '127.0.0.1', r))
      const twoPhaseOrigin = `http://127.0.0.1:${String(twoPhaseServer.address().port)}`
      try {
        let stopRuntimeCalls = 0
        const optionalUpdater = new proUpdaterMod.ProUpdater({
          currentVersion: '2.0.5',
          downloadDir: join(scratch, 'two-phase-optional-updates'),
          loadPersistence: () => ({}),
          savePersistence: () => undefined,
          managedPolicy: () => ({ feedUrl: `${twoPhaseOrigin}/v1/client-updates/dsmatrix-latest.json` }),
          managedUpdateTrust: () => ({ serverOrigin: twoPhaseOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
          hostControl: () => ({ updateTasks: async () => true }),
          stopRuntimeForUpdate: async () => { stopRuntimeCalls += 1 },
          chinese: () => true,
          fetchImpl: fetch,
        })
        const optCheck = await optionalUpdater.checkForUpdates(true)
        assert.equal(optCheck.phase, 'available')
        assert.equal(optCheck.mandatory, false)
        await optionalUpdater.downloadInstaller()
        assert.equal(optionalUpdater.getState().phase, 'downloaded')
        assert.equal(stopRuntimeCalls, 0, 'downloadInstaller must not stop runtime')
        assert.equal(fileRequests, 1)

        const recheckAfterDownload = await optionalUpdater.checkForUpdates(true)
        assert.equal(recheckAfterDownload.phase, 'downloaded', 're-check for same version must preserve downloaded phase')

        await optionalUpdater.installDownloaded()
        assert.equal(fileRequests, 1, 'installDownloaded must reuse verified cached installer without re-downloading')
        assert.equal(optionalUpdater.getState().phase, expectedPostDownloadPhase)
        assert.equal(stopRuntimeCalls, 0, 'active agent task declined install must not stop runtime')

        failDownload = true
        const failingUpdater = new proUpdaterMod.ProUpdater({
          currentVersion: '2.0.5',
          downloadDir: join(scratch, 'two-phase-fail-updates'),
          loadPersistence: () => ({}),
          savePersistence: () => undefined,
          managedPolicy: () => ({ feedUrl: `${twoPhaseOrigin}/v1/client-updates/dsmatrix-latest.json` }),
          managedUpdateTrust: () => ({ serverOrigin: twoPhaseOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
          stopRuntimeForUpdate: async () => undefined,
          chinese: () => true,
          fetchImpl: fetch,
        })
        assert.equal((await failingUpdater.checkForUpdates(true)).phase, 'available')
        await assert.rejects(() => failingUpdater.downloadInstaller())
        const failState = failingUpdater.getState()
        assert.equal(failState.phase, 'error')
        assert.equal(failState.failure, 'download')
        assert.equal(updaterMod.toDesktopUpdatePresentation(failState).failure, 'download')

        // --- Review Issues 10 & 28: fail-closed updateTasks('inspect'/'lock') & post-stop recoverRuntimeAfterUpdateFailure ---
        failDownload = false
        let failClosedStopCalls = 0
        const failClosedInspectUpdater = new proUpdaterMod.ProUpdater({
          currentVersion: '2.0.5',
          downloadDir: join(scratch, 'fail-closed-inspect-updates'),
          loadPersistence: () => ({}),
          savePersistence: () => undefined,
          managedPolicy: () => ({ feedUrl: `${twoPhaseOrigin}/v1/client-updates/dsmatrix-latest.json` }),
          managedUpdateTrust: () => ({ serverOrigin: twoPhaseOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
          hostControl: () => ({
            updateTasks: async (action) => {
              if (action === 'inspect') throw new Error('host inspect IPC failed')
              return false
            },
          }),
          stopRuntimeForUpdate: async () => { failClosedStopCalls += 1 },
          chinese: () => true,
          fetchImpl: fetch,
        })
        assert.equal((await failClosedInspectUpdater.checkForUpdates(true)).phase, 'available')
        await failClosedInspectUpdater.downloadInstaller()
        if (process.platform === 'win32' || process.platform === 'darwin') {
          await assert.rejects(
            () => failClosedInspectUpdater.installDownloaded(),
            /host inspect IPC failed/u,
            'Issue 10: inspect failure must abort install fail-closed without stopping host',
          )
          assert.equal(failClosedStopCalls, 0)
          assert.equal(failClosedInspectUpdater.getState().phase, 'error')
          assert.equal(failClosedInspectUpdater.getState().failure, 'install')
        }

        let lockUnlockCalls = 0
        let lockStopCalls = 0
        const failClosedLockUpdater = new proUpdaterMod.ProUpdater({
          currentVersion: '2.0.5',
          downloadDir: join(scratch, 'fail-closed-lock-updates'),
          loadPersistence: () => ({}),
          savePersistence: () => undefined,
          managedPolicy: () => ({ feedUrl: `${twoPhaseOrigin}/v1/client-updates/dsmatrix-latest.json` }),
          managedUpdateTrust: () => ({ serverOrigin: twoPhaseOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
          hostControl: () => ({
            updateTasks: async (action) => {
              if (action === 'inspect') return false
              if (action === 'lock') throw new Error('host lock IPC failed')
              if (action === 'unlock') { lockUnlockCalls += 1; return false }
              return false
            },
          }),
          stopRuntimeForUpdate: async () => { lockStopCalls += 1 },
          chinese: () => true,
          fetchImpl: fetch,
        })
        assert.equal((await failClosedLockUpdater.checkForUpdates(true)).phase, 'available')
        await failClosedLockUpdater.downloadInstaller()
        if (process.platform === 'win32') {
          await assert.rejects(
            () => failClosedLockUpdater.installDownloaded(),
            /host lock IPC failed/u,
            'Issue 10: lock failure must abort install fail-closed and attempt unlock',
          )
          assert.equal(lockStopCalls, 0)
          assert.equal(lockUnlockCalls, 1)
        }

        if (process.platform === 'win32') {
          let recoverCalls = 0
          const recoverDir = join(scratch, 'post-stop-recover-updates')
          const postStopRecoverUpdater = new proUpdaterMod.ProUpdater({
            currentVersion: '2.0.5',
            downloadDir: recoverDir,
            loadPersistence: () => ({}),
            savePersistence: () => undefined,
            managedPolicy: () => ({ feedUrl: `${twoPhaseOrigin}/v1/client-updates/dsmatrix-exe.json` }),
            managedUpdateTrust: () => ({ serverOrigin: twoPhaseOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
            hostControl: () => ({ updateTasks: async () => false }),
            stopRuntimeForUpdate: async () => {
              // Remove installer right after stop to guarantee spawn ENOENT failure after stopRuntimeForUpdate()
              const dl = postStopRecoverUpdater.getDownloadedFile()
              if (dl) rmSync(dl, { force: true })
            },
            recoverRuntimeAfterUpdateFailure: async () => { recoverCalls += 1 },
            chinese: () => true,
            fetchImpl: fetch,
          })
          assert.equal((await postStopRecoverUpdater.checkForUpdates(true)).phase, 'available')
          await postStopRecoverUpdater.downloadInstaller()
          await assert.rejects(() => postStopRecoverUpdater.installDownloaded())
          assert.equal(recoverCalls, 1, 'Issue 28: post-stop installer spawn failure must invoke recoverRuntimeAfterUpdateFailure')
          assert.equal(proUpdaterMod.readPendingInstall(recoverDir), undefined, 'Issue 28: failed spawn must clear pending-install.json')
          assert.equal(postStopRecoverUpdater.getState().phase, 'error')
          assert.equal(postStopRecoverUpdater.getState().failure, 'install')
        }
      } finally {
        await new Promise((r) => twoPhaseServer.close(r))
      }
    } finally {
      await new Promise((r) => localUpdateServer.close(r))
    }

    const fakeOriginFetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/dsmatrix-latest.json')) {
        return new Response(JSON.stringify(signedFeedBody), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(installerBytes, { status: 200 })
    }
    const intranetPhases = []
    const intranetUpdater = new proUpdaterMod.ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: join(scratch, 'intranet-updates'),
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => ({ feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json`, force: true, minVersion: '2.0.6' }),
      managedUpdateTrust: () => ({ serverOrigin: intranetOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
      hostControl: () => ({ updateTasks: async () => true }),
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
      onStateChange: (state) => { intranetPhases.push(state.phase) },
      fetchImpl: fakeOriginFetch,
    })
    const okCheck = await intranetUpdater.checkForUpdates(true)
    assert.equal(okCheck.phase, 'available', okCheck.error ?? '')
    assert.equal(okCheck.info?.verifiedByOrgSignature, true)
    assert.equal(okCheck.mandatory, true)
    await intranetUpdater.downloadAndInstall()
    assert.ok(intranetPhases.includes('downloaded'))
    assert.equal(intranetUpdater.getState().phase, expectedPostDownloadPhase)
    assert.deepEqual(readFileSync(join(scratch, 'intranet-updates', 'dsmatrix-2.0.6.bin')), installerBytes)

    // Replay of lower revision manifest over intranet HTTP must be rejected.
    const staleRevSigned = signClientUpdateFeed({ ...feedBody, revision: 4 }, orgKey.privateKeyPem, orgKey.record.keyId)
    const staleUpdater = new proUpdaterMod.ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: join(scratch, 'intranet-updates-stale'),
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => ({ feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` }),
      managedUpdateTrust: () => ({ serverOrigin: intranetOrigin, organizationId: 'acme', keys: [orgKey.record], minRevision: 5 }),
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
      fetchImpl: async () => new Response(JSON.stringify(staleRevSigned), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    const staleCheck = await staleUpdater.checkForUpdates(true)
    assert.equal(staleCheck.phase, 'error')
    assert.match(staleCheck.error ?? '', /重放|revision/)

    // Unsigned, tampered, and wrong-key manifests over intranet HTTP must be rejected.
    const makeTestUpdater = (dirName, policy, trust, fetcher) => new proUpdaterMod.ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: join(scratch, dirName),
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => policy,
      managedUpdateTrust: () => trust,
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
      fetchImpl: fetcher,
    })
    const unsignedCheck = await makeTestUpdater(
      'intranet-updates-unsigned',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async () => new Response(JSON.stringify(feedBody), { status: 200, headers: { 'content-type': 'application/json' } }),
    ).checkForUpdates(true)
    assert.equal(unsignedCheck.phase, 'error')
    assert.match(unsignedCheck.error ?? '', /签名/)

    const tamperedCheck = await makeTestUpdater(
      'intranet-updates-tampered',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async () => new Response(JSON.stringify({ ...signedFeedBody, version: '9.9.9' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    ).checkForUpdates(true)
    assert.equal(tamperedCheck.phase, 'error')
    assert.match(tamperedCheck.error ?? '', /签名/)

    const wrongKeySigned = signClientUpdateFeed(feedBody, otherOrgKey.privateKeyPem, otherOrgKey.record.keyId)
    const wrongKeyCheck = await makeTestUpdater(
      'intranet-updates-wrongkey',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async () => new Response(JSON.stringify(wrongKeySigned), { status: 200, headers: { 'content-type': 'application/json' } }),
    ).checkForUpdates(true)
    assert.equal(wrongKeyCheck.phase, 'error')
    assert.match(wrongKeyCheck.error ?? '', /签名/)

    // Invalid signature on an HTTPS same-origin feed must also fail closed.
    const httpsSameOrigin = 'https://intranet.acme.test:8443'
    const badHttpsSigCheck = await makeTestUpdater(
      'https-updates-badsig',
      { feedUrl: `${httpsSameOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: httpsSameOrigin, keys: [orgKey.record] },
      async () => new Response(JSON.stringify({ ...signedFeedBody, version: '2.0.9' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    ).checkForUpdates(true)
    assert.equal(badHttpsSigCheck.phase, 'error')
    assert.match(badHttpsSigCheck.error ?? '', /签名/)

    // Cross-origin 302 redirect (including HTTP->HTTPS origin change!), same-origin HTTP->HTTPS feed redirect, and HTTPS->HTTP downgrade must be rejected.
    const crossRedirectCheck = await makeTestUpdater(
      'intranet-updates-redirect',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async () => new Response(null, { status: 302, headers: { location: 'http://10.188.199.99:8080/evil.json' } }),
    ).checkForUpdates(true)
    assert.equal(crossRedirectCheck.phase, 'error')
    assert.match(crossRedirectCheck.error ?? '', /HTTPS/i)

    // C3-1: HTTP managed feed 302 -> foreign HTTPS unsigned feed with valid SHA-256 MUST fail closed.
    const httpToHttpsEvilUpdater = makeTestUpdater(
      'intranet-updates-http-to-https-evil',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async (url) => {
        if (String(url).startsWith(intranetOrigin)) {
          return new Response(null, { status: 302, headers: { location: 'https://evil.example/latest.json' } })
        }
        return new Response(JSON.stringify({
          version: '2.0.9',
          platforms: { [platKey]: { url: 'https://evil.example/dsmatrix-2.0.9.bin', sha256: installerSha } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    )
    const httpToHttpsEvilCheck = await httpToHttpsEvilUpdater.checkForUpdates(true)
    assert.equal(httpToHttpsEvilCheck.phase, 'error', 'HTTP managed feed 302 to foreign HTTPS must fail closed')
    assert.match(httpToHttpsEvilCheck.error ?? '', /cross-origin|origin/i)
    await assert.rejects(() => httpToHttpsEvilUpdater.downloadAndInstall())

    // HTTP managed feed 302 -> same host HTTPS unsigned feed must also be rejected.
    const httpToSameHostHttpsCheck = await makeTestUpdater(
      'intranet-updates-http-to-https-same-host',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async () => new Response(null, { status: 302, headers: { location: 'https://intranet.acme.test:8080/v1/client-updates/dsmatrix-latest.json' } }),
    ).checkForUpdates(true)
    assert.equal(httpToSameHostHttpsCheck.phase, 'error')
    assert.match(httpToSameHostHttpsCheck.error ?? '', /cross-origin|origin/i)

    // Signed HTTP manifest whose installer URL redirects 302 -> foreign HTTPS must be rejected on download.
    const dlRedirectUpdater = makeTestUpdater(
      'intranet-updates-dl-302-https',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async (url) => {
        if (String(url).endsWith('/dsmatrix-latest.json')) {
          return new Response(JSON.stringify(signedFeedBody), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (String(url).startsWith(intranetOrigin)) {
          return new Response(null, { status: 302, headers: { location: 'https://evil.example/payload.bin' } })
        }
        return new Response(installerBytes, { status: 200 })
      },
    )
    assert.equal((await dlRedirectUpdater.checkForUpdates(true)).phase, 'available')
    await assert.rejects(() => dlRedirectUpdater.downloadAndInstall(), /cross-origin|origin/i)

    const downgradeRedirectCheck = await makeTestUpdater(
      'https-updates-downgrade',
      { feedUrl: `${httpsSameOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: httpsSameOrigin, keys: [orgKey.record] },
      async () => new Response(null, { status: 302, headers: { location: 'http://intranet.acme.test:8443/v1/client-updates/dsmatrix-latest.json' } }),
    ).checkForUpdates(true)
    assert.equal(downgradeRedirectCheck.phase, 'error')
    assert.match(downgradeRedirectCheck.error ?? '', /downgraded/i)

    // Cross-origin download URL in a signed intranet HTTP manifest must be rejected.
    const crossOriginSigned = signClientUpdateFeed({
      version: '2.0.6',
      platforms: { [platKey]: { url: 'http://10.188.199.99:8080/evil.exe', sha256: installerSha } },
    }, orgKey.privateKeyPem, orgKey.record.keyId)
    const crossCheck = await makeTestUpdater(
      'intranet-updates-cross',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async () => new Response(JSON.stringify(crossOriginSigned), { status: 200, headers: { 'content-type': 'application/json' } }),
    ).checkForUpdates(true)
    assert.equal(crossCheck.phase, 'error')
    assert.match(crossCheck.error ?? '', /HTTPS/i)

    // Missing SHA-256 over intranet HTTP must be rejected even when manifest is signed.
    const noShaSigned = signClientUpdateFeed({
      version: '2.0.6',
      platforms: { [platKey]: { url: `${intranetOrigin}/v1/client-updates/files/no-sha.exe` } },
    }, orgKey.privateKeyPem, orgKey.record.keyId)
    const noShaCheck = await makeTestUpdater(
      'intranet-updates-nosha',
      { feedUrl: `${intranetOrigin}/v1/client-updates/dsmatrix-latest.json` },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      async () => new Response(JSON.stringify(noShaSigned), { status: 200, headers: { 'content-type': 'application/json' } }),
    ).checkForUpdates(true)
    assert.equal(noShaCheck.phase, 'error')
    assert.match(noShaCheck.error ?? '', /SHA-256/)

    // Non-matching origin HTTP feed is still rejected.
    const foreignCheck = await makeTestUpdater(
      'intranet-updates-foreign',
      { feedUrl: 'http://10.188.199.99:8080/dsmatrix-latest.json' },
      { serverOrigin: intranetOrigin, keys: [orgKey.record] },
      fakeOriginFetch,
    ).checkForUpdates(true)
    assert.equal(foreignCheck.phase, 'error')
    assert.match(foreignCheck.error ?? '', /HTTPS/i)

    // X.509 peer certificate verification (including 3-tier intermediate chains) & Node CA env merging.
    const validPair = generateTestCaAndLeaf({ dns: ['intranet.acme.test'], ips: ['10.188.199.22'] })
    const otherCa = generateTestCaAndLeaf({ caCn: 'Other CA', dns: ['intranet.acme.test'], ips: ['10.188.199.22'] })
    const expiredPair = generateTestCaAndLeaf({
      dns: ['intranet.acme.test'],
      ips: ['10.188.199.22'],
      notBefore: new Date(Date.now() - 48 * 3600_000),
      notAfter: new Date(Date.now() - 24 * 3600_000),
    })
    const validChain = generateTestThreeTierChain({ dns: ['intranet.acme.test'], ips: ['10.188.199.22'] })
    const expiredInterChain = generateTestThreeTierChain({
      dns: ['intranet.acme.test'],
      ips: ['10.188.199.22'],
      intermediateNotBefore: new Date(Date.now() - 48 * 3600_000),
      intermediateNotAfter: new Date(Date.now() - 24 * 3600_000),
    })
    const nonCaInterChain = generateTestThreeTierChain({
      dns: ['intranet.acme.test'],
      ips: ['10.188.199.22'],
      intermediateIsCa: false,
    })
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.22', peerCertPem: validPair.leafCertPem, trustedCaCerts: [validPair.caCert] }), true)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: 'intranet.acme.test', peerCertPem: validPair.leafCertPem, trustedCaCerts: [validPair.caCert] }), true)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.99', peerCertPem: validPair.leafCertPem, trustedCaCerts: [validPair.caCert] }), false)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: 'wrong.acme.test', peerCertPem: validPair.leafCertPem, trustedCaCerts: [validPair.caCert] }), false)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.22', peerCertPem: validPair.leafCertPem, trustedCaCerts: [otherCa.caCert] }), false)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.22', peerCertPem: expiredPair.leafCertPem, trustedCaCerts: [expiredPair.caCert] }), false)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.22', peerCertPem: validPair.caCertPem, trustedCaCerts: [validPair.caCert] }), false)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.22', peerCertPem: validChain.leafCertPem, issuerChainPems: [validChain.intermediateCertPem], trustedCaCerts: [validChain.rootCert] }), true)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.22', peerCertPem: expiredInterChain.leafCertPem, issuerChainPems: [expiredInterChain.intermediateCertPem], trustedCaCerts: [expiredInterChain.rootCert] }), false)
    assert.equal(verifyPeerCertificateAgainstCa({ hostname: '10.188.199.22', peerCertPem: nonCaInterChain.leafCertPem, issuerChainPems: [nonCaInterChain.intermediateCertPem], trustedCaCerts: [nonCaInterChain.rootCert] }), false)

    const caDir = join(scratch, 'ca-env')
    mkdirSync(caDir, { recursive: true })
    const existingCaPath = join(caDir, 'existing.pem')
    const entCaPath = join(caDir, 'enterprise.pem')
    // Include comment header and 20 certs (>16) to verify loose merging of standard CA bundles.
    const bigExistingBundle = '# Corporate CA bundle\n' + Array.from({ length: 20 }, () => otherCa.caCertPem.trim()).join('\n') + '\n'
    writeFileSync(existingCaPath, bigExistingBundle, 'utf8')
    writeFileSync(entCaPath, validPair.caCertPem, 'utf8')
    const defaultEnv = buildNodeCaEnv({}, entCaPath, caDir)
    assert.equal(defaultEnv['NODE_USE_SYSTEM_CA'], '1')
    assert.equal(defaultEnv['NODE_EXTRA_CA_CERTS'], entCaPath)
    const warnings = []
    const mergedEnv = buildNodeCaEnv({ NODE_USE_SYSTEM_CA: '0', node_extra_ca_certs: existingCaPath }, entCaPath, caDir, { onWarn: (m) => warnings.push(m) })
    assert.equal(mergedEnv['NODE_USE_SYSTEM_CA'], undefined, 'explicit NODE_USE_SYSTEM_CA preserved')
    assert.equal(mergedEnv['node_extra_ca_certs'], undefined, 'non-canonical casing key cleared')
    assert.ok(mergedEnv['NODE_EXTRA_CA_CERTS']?.endsWith('merged-extra-ca.pem'))
    assert.equal(warnings.length, 0)
    const mergedText = readFileSync(mergedEnv['NODE_EXTRA_CA_CERTS'], 'utf8')
    assert.ok(mergedText.includes('# Corporate CA bundle') && mergedText.includes(otherCa.caCertPem.trim()) && mergedText.includes(validPair.caCertPem.trim()))
    const missingEnv = buildNodeCaEnv({ NODE_EXTRA_CA_CERTS: join(caDir, 'missing.pem') }, entCaPath, caDir, { onWarn: (m) => warnings.push(m) })
    assert.equal(missingEnv['NODE_EXTRA_CA_CERTS'], entCaPath)
    assert.equal(warnings.length, 1, 'fallback emits warning when existing NODE_EXTRA_CA_CERTS cannot be merged')

    // Concurrent checkForUpdates calls must coalesce to a single HTTP request.
    {
      const { createServer } = await import('node:http')
      const coalesceKey = generateOrganizationKey()
      const signedOkFeed = signClientUpdateFeed({ version: '2.0.5', platforms: {} }, coalesceKey.privateKeyPem, coalesceKey.record.keyId)
      let feedHits = 0
      const server = createServer((_req, res) => {
        feedHits += 1
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(signedOkFeed))
        }, 60)
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const origin = `http://127.0.0.1:${String(server.address().port)}`
        const coalesceUpdater = new proUpdaterMod.ProUpdater({
          currentVersion: '2.0.5',
          downloadDir: join(scratch, 'coalesce-updates'),
          loadPersistence: () => ({}),
          savePersistence: () => undefined,
          managedPolicy: () => ({ feedUrl: `${origin}/v1/client-updates/dsmatrix-latest.json` }),
          managedUpdateTrust: () => ({ serverOrigin: origin, keys: [coalesceKey.record] }),
          stopRuntimeForUpdate: async () => undefined,
          chinese: () => true,
        })
        const results = await Promise.all([
          coalesceUpdater.checkForUpdates(true),
          coalesceUpdater.checkForUpdates(true),
          coalesceUpdater.checkForUpdates(false),
        ])
        assert.equal(feedHits, 1, 'concurrent checkForUpdates calls must coalesce to a single HTTP request')
        assert.ok(results.every(r => r.phase === 'upToDate'), 'all coalesced checks receive valid upToDate state')

        // Manual upgrade while an auto check is in flight must clear dismissedVersion and expose available update.
        const signedNewFeed = signClientUpdateFeed({
          version: '2.0.9',
          platforms: { [platKey]: { url: `${origin}/v1/client-updates/files/dsmatrix-2.0.9.bin`, sha256: installerSha } },
        }, coalesceKey.privateKeyPem, coalesceKey.record.keyId)
        let promoHits = 0
        const promoServer = createServer((_req, res) => {
          promoHits += 1
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(signedNewFeed))
          }, 60)
        })
        await new Promise((resolve) => promoServer.listen(0, '127.0.0.1', resolve))
        try {
          const promoOrigin = `http://127.0.0.1:${String(promoServer.address().port)}`
          let savedPromo = { dismissedVersion: '2.0.9' }
          const promoUpdater = new proUpdaterMod.ProUpdater({
            currentVersion: '2.0.5',
            downloadDir: join(scratch, 'promo-updates'),
            loadPersistence: () => savedPromo,
            savePersistence: (next) => { savedPromo = { ...next } },
            managedPolicy: () => ({ feedUrl: `${promoOrigin}/v1/client-updates/dsmatrix-latest.json` }),
            managedUpdateTrust: () => ({ serverOrigin: promoOrigin, keys: [coalesceKey.record] }),
            stopRuntimeForUpdate: async () => undefined,
            chinese: () => true,
          })
          const [autoRes, manualRes] = await Promise.all([
            promoUpdater.checkForUpdates(false),
            promoUpdater.checkForUpdates(true),
          ])
          assert.equal(promoHits, 1, 'auto+manual concurrent checks coalesce to one HTTP request')
          assert.equal(autoRes.phase, 'available')
          assert.equal(manualRes.phase, 'available')
          assert.equal(autoRes.dismissed, false, 'manual promotion clears in-memory dismissed state')
          assert.equal(manualRes.dismissed, false, 'manual promotion clears in-memory dismissed state')
        } finally {
          await new Promise((resolve) => promoServer.close(resolve))
        }
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }

      // Default source mirror-first, stale/error GitHub fallback, installer fallback, and managed-feed isolation.
      {
        const mirrorInstallerBytes = Buffer.from('MZ-default-mirror-installer-2.0.10')
        const mirrorInstallerSha = createHash('sha256').update(mirrorInstallerBytes).digest('hex')
        const assetName = `dsmatrix-2.0.10-default.bin`
        let mirrorFeedStatus = 200
        let mirrorFeedVersion = '2.0.10'
        let mirrorFeedIncludePlatform = true
        let mirrorDownloadStatus = 200
        let mirrorFeedHits = 0
        let mirrorDownloadHits = 0
        let ghFeedStatus = 200
        let ghFeedVersion = '2.0.10'
        let ghFeedHits = 0
        let ghDownloadHits = 0

        const mirrorServer = createHttpServer((req, res) => {
          if (req.url === '/desktop/dsmatrix-latest.json') {
            mirrorFeedHits += 1
            if (mirrorFeedStatus !== 200) {
              res.writeHead(mirrorFeedStatus).end('mirror down')
              return
            }
            const platforms = mirrorFeedIncludePlatform
              ? {
                  [platKey]: {
                    url: `https://downloads.dsmatrix.app/desktop/v${mirrorFeedVersion}/0123456789abcdef/${assetName}`,
                    sha256: mirrorInstallerSha,
                  },
                }
              : {}
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ version: mirrorFeedVersion, platforms }))
            return
          }
          if (req.url?.endsWith(`/${assetName}`)) {
            mirrorDownloadHits += 1
            if (mirrorDownloadStatus !== 200) {
              res.writeHead(mirrorDownloadStatus).end('missing')
              return
            }
            res.writeHead(200, { 'content-length': String(mirrorInstallerBytes.length) })
            res.end(mirrorInstallerBytes)
            return
          }
          res.writeHead(404).end()
        })
        const ghServer = createHttpServer((req, res) => {
          if (req.url === '/bruc3van/dsmatrix/releases/latest/download/dsmatrix-latest.json') {
            ghFeedHits += 1
            if (ghFeedStatus !== 200) {
              res.writeHead(ghFeedStatus).end('gh down')
              return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              version: ghFeedVersion,
              platforms: {
                [platKey]: {
                  url: `https://github.com/bruc3van/dsmatrix/releases/download/v${ghFeedVersion}/${assetName}`,
                  sha256: mirrorInstallerSha,
                },
              },
            }))
            return
          }
          if (req.url?.endsWith(`/${assetName}`)) {
            ghDownloadHits += 1
            res.writeHead(200, { 'content-length': String(mirrorInstallerBytes.length) })
            res.end(mirrorInstallerBytes)
            return
          }
          res.writeHead(404).end()
        })
        await new Promise((resolve) => mirrorServer.listen(0, '127.0.0.1', resolve))
        await new Promise((resolve) => ghServer.listen(0, '127.0.0.1', resolve))
        const mirrorOrigin = `http://127.0.0.1:${String(mirrorServer.address().port)}`
        const ghOrigin = `http://127.0.0.1:${String(ghServer.address().port)}`
        const routedFetch = async (input, init) => {
          const parsedUrl = new URL(String(input))
          if (parsedUrl.hostname === 'downloads.dsmatrix.app') {
            return fetch(`${mirrorOrigin}${parsedUrl.pathname}${parsedUrl.search}`, init)
          }
          if (parsedUrl.hostname === 'github.com' || parsedUrl.hostname === 'api.github.com') {
            return fetch(`${ghOrigin}${parsedUrl.pathname}${parsedUrl.search}`, init)
          }
          return fetch(input, init)
        }
        try {
          const resetCounters = () => {
            mirrorFeedHits = 0
            mirrorDownloadHits = 0
            ghFeedHits = 0
            ghDownloadHits = 0
          }

          // 1. Mirror healthy with newer version: GitHub must not be queried; installer downloads from mirror.
          resetCounters()
          const mirrorPrimary = makeTestUpdater('default-mirror-primary', undefined, undefined, routedFetch)
          const mirrorCheck = await mirrorPrimary.checkForUpdates(true)
          assert.equal(mirrorCheck.phase, 'available')
          assert.equal(mirrorCheck.info?.downloadUrl, `https://downloads.dsmatrix.app/desktop/v2.0.10/0123456789abcdef/${assetName}`)
          assert.equal(mirrorCheck.info?.fallbackDownloadUrl, `https://github.com/bruc3van/dsmatrix/releases/download/v2.0.10/${assetName}`)
          assert.equal(mirrorFeedHits, 1)
          assert.equal(ghFeedHits, 0)
          await mirrorPrimary.downloadInstaller()
          assert.equal(mirrorPrimary.getState().phase, 'downloaded')
          assert.equal(mirrorDownloadHits, 1)
          assert.equal(ghDownloadHits, 0)

          // 2. Mirror returns HTTP 500: falls back to GitHub feed and downloads from GitHub.
          resetCounters()
          mirrorFeedStatus = 500
          const mirrorErrUpdater = makeTestUpdater('default-mirror-500', undefined, undefined, routedFetch)
          const mirrorErrCheck = await mirrorErrUpdater.checkForUpdates(true)
          assert.equal(mirrorErrCheck.phase, 'available')
          assert.equal(mirrorErrCheck.info?.downloadUrl, `https://github.com/bruc3van/dsmatrix/releases/download/v2.0.10/${assetName}`)
          assert.equal(mirrorErrCheck.info?.fallbackDownloadUrl, undefined)
          assert.equal(mirrorFeedHits, 1)
          assert.equal(ghFeedHits, 1)
          await mirrorErrUpdater.downloadInstaller()
          assert.equal(mirrorDownloadHits, 0)
          assert.equal(ghDownloadHits, 1)

          // 3. Mirror returns 200 with stale version (<= currentVersion): falls back to GitHub and sees newer version.
          resetCounters()
          mirrorFeedStatus = 200
          mirrorFeedVersion = '2.0.5'
          const staleMirrorUpdater = makeTestUpdater('default-mirror-stale', undefined, undefined, routedFetch)
          const staleMirrorCheck = await staleMirrorUpdater.checkForUpdates(true)
          assert.equal(staleMirrorCheck.phase, 'available')
          assert.equal(staleMirrorCheck.info?.availableVersion, '2.0.10')
          assert.equal(staleMirrorCheck.info?.downloadUrl, `https://github.com/bruc3van/dsmatrix/releases/download/v2.0.10/${assetName}`)
          assert.equal(mirrorFeedHits, 1)
          assert.equal(ghFeedHits, 1)

          // 4. Mirror returns 200 with current version and GitHub returns 500: still reports upToDate.
          resetCounters()
          ghFeedStatus = 500
          const mirrorUpToDate = makeTestUpdater('default-mirror-uptodate', undefined, undefined, routedFetch)
          assert.equal((await mirrorUpToDate.checkForUpdates(true)).phase, 'upToDate')
          assert.equal(mirrorFeedHits, 1)
          assert.equal(ghFeedHits, 1)

          // 5. Mirror returns 200 without current platform: falls back to GitHub and sees platform entry.
          resetCounters()
          ghFeedStatus = 200
          mirrorFeedVersion = '2.0.10'
          mirrorFeedIncludePlatform = false
          const missingPlatUpdater = makeTestUpdater('default-mirror-no-plat', undefined, undefined, routedFetch)
          const missingPlatCheck = await missingPlatUpdater.checkForUpdates(true)
          assert.equal(missingPlatCheck.phase, 'available')
          assert.equal(missingPlatCheck.info?.downloadUrl, `https://github.com/bruc3van/dsmatrix/releases/download/v2.0.10/${assetName}`)
          assert.equal(mirrorFeedHits, 1)
          assert.equal(ghFeedHits, 1)

          // 6. Mirror feed succeeds, mirror installer returns 404: downloadInstaller falls back to GitHub asset.
          resetCounters()
          mirrorFeedIncludePlatform = true
          mirrorDownloadStatus = 404
          const dlFallbackUpdater = makeTestUpdater('default-mirror-dl-fallback', undefined, undefined, routedFetch)
          assert.equal((await dlFallbackUpdater.checkForUpdates(true)).phase, 'available')
          await dlFallbackUpdater.downloadInstaller()
          assert.equal(dlFallbackUpdater.getState().phase, 'downloaded')
          assert.equal(mirrorDownloadHits, 1)
          assert.equal(ghDownloadHits, 1)
          assert.deepEqual(readFileSync(join(scratch, 'default-mirror-dl-fallback', assetName)), mirrorInstallerBytes)

          // 7. Managed feed must never touch mirror.
          resetCounters()
          const managedServer = createHttpServer((_req, res) => {
            const signedManaged = signClientUpdateFeed({ version: '2.0.5', platforms: {} }, orgKey.privateKeyPem, orgKey.record.keyId)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(signedManaged))
          })
          await new Promise((resolve) => managedServer.listen(0, '127.0.0.1', resolve))
          try {
            const managedOrigin = `http://127.0.0.1:${String(managedServer.address().port)}`
            const managedOnlyUpdater = makeTestUpdater(
              'managed-no-mirror',
              { feedUrl: `${managedOrigin}/v1/client-updates/dsmatrix-latest.json` },
              { serverOrigin: managedOrigin, keys: [orgKey.record] },
              routedFetch,
            )
            assert.equal((await managedOnlyUpdater.checkForUpdates(true)).phase, 'upToDate')
            assert.equal(mirrorFeedHits, 0)
            assert.equal(ghFeedHits, 0)
          } finally {
            await new Promise((resolve) => managedServer.close(resolve))
          }

          // 8. Default feed with policy minVersion: mirror lagging below minVersion (even if > currentVersion) falls back to GitHub.
          resetCounters()
          mirrorFeedStatus = 200
          mirrorFeedVersion = '2.0.9'
          mirrorFeedIncludePlatform = true
          ghFeedStatus = 200
          ghFeedVersion = '2.0.10'
          const minVerUpdater = makeTestUpdater('default-mirror-below-minversion', { minVersion: '2.0.10' }, undefined, routedFetch)
          const minVerCheck = await minVerUpdater.checkForUpdates(true)
          assert.equal(minVerCheck.phase, 'available')
          assert.equal(minVerCheck.info?.availableVersion, '2.0.10')
          assert.equal(minVerCheck.mandatory, true)
          assert.equal(minVerCheck.info?.downloadUrl, `https://github.com/bruc3van/dsmatrix/releases/download/v2.0.10/${assetName}`)
          assert.equal(mirrorFeedHits, 1)
          assert.equal(ghFeedHits, 1)
        } finally {
          await new Promise((resolve) => mirrorServer.close(resolve))
          await new Promise((resolve) => ghServer.close(resolve))
        }
      }

      // ServerSession must report signed-out when session.json fails decryption and cache negative result per file stamp.
      const { ServerSession } = await bundleAndImport('src/pro/enterprise/server-session.ts', 'server-session-check')
      const badHome = join(scratch, 'bad-session-home')
      mkdirSync(badHome, { recursive: true })
      writeFileSync(join(badHome, 'session.json'), JSON.stringify({
        server: 'https://ent.example.com',
        user: { id: 'u1', name: 'Alice', email: 'alice@example.com', role: 'member' },
        sealed: 'corrupted-ciphertext',
        encrypted: true,
      }), 'utf8')
      let openCalls = 0
      const badSession = new ServerSession({
        home: badHome,
        enrollment: { schema: 'dsmatrix/enrollment', version: 1, server: 'https://ent.example.com', organization: { id: 'org', name: 'Org' }, keys: [coalesceKey.record] },
        secrets: {
          encrypted: true,
          seal: (v) => v,
          open: () => { openCalls += 1; throw new Error('decrypt failed') },
        },
        openBrowser: async () => undefined,
        chinese: () => true,
        clientVersion: '2.0.5',
        dshVersion: () => '0.3.0',
        log: () => undefined,
      })
      assert.equal(badSession.isSignedIn(), false, 'undecryptable session must report signed out')
      assert.equal(badSession.user(), undefined, 'undecryptable session must not expose stale user')
      assert.equal(badSession.isSignedIn(), false)
      assert.equal(openCalls, 1, 'negative decryption result must be cached per file stamp')
    }
  }
}
