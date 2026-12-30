import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API, generateOrganizationKey, signDocument } from '@dsmatrix/protocol'
import { createEnterpriseController } from '../../../src/pro/enterprise/controller.ts'
import { ServerSession } from '../../../src/pro/enterprise/server-session.ts'
import { CredentialEncryptionError, DeviceKeyDecryptionError } from '../../../src/pro/security/secret-codec.ts'
import { work, base } from './harness.mjs'

export function registerCloudAndTiersTests() {
  test('cloud-desktop DPAPI device key decryption recovery & interactive signIn rotation', async () => {
    const vdiWork = join(work, 'vdi-dpapi-recovery')
    mkdirSync(vdiWork, { recursive: true })
    const org = generateOrganizationKey()

    let enrollCalls = 0
    const enrolledPublicKeys = []
    const stubServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const bodyText = Buffer.concat(chunks).toString('utf8')
      if (url.pathname === API.token && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          access_token: 'at-vdi',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'rt-vdi-new',
          user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        }))
        return
      }
      if (url.pathname === API.devices && req.method === 'POST') {
        enrollCalls += 1
        const parsed = JSON.parse(bodyText)
        enrolledPublicKeys.push(parsed.publicKey)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ deviceId: `dev_vdi_${String(enrollCalls)}` }))
        return
      }
      if (url.pathname === API.desiredState && req.method === 'GET') {
        const doc = signDocument({
          schema: 'dsmatrix/desired-state',
          version: 1,
          revision: 1,
          issuedAt: new Date().toISOString(),
          organization: { id: 'vdi-org', name: 'VDI Org' },
        }, org.privateKeyPem)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(doc))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve))

    try {
      const addr = stubServer.address()
      const serverOrigin = `http://127.0.0.1:${String(addr.port)}`
      const enrollment = {
        schema: 'dsmatrix/enrollment',
        version: 1,
        server: serverOrigin,
        organization: { id: 'vdi-org', name: 'VDI Org' },
        keys: [org.record],
      }
      const oldKp = generateKeyPairSync('ed25519')
      const staleDeviceJson = JSON.stringify({
        server: serverOrigin,
        deviceId: 'dev_old_vm',
        publicKey: oldKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        privateKey: 'OLD_VM_DPAPI_CIPHERTEXT',
      }, null, 2) + '\n'

      // 1. DPAPI service is available (isAvailable() === true + round-trip probe ok) while old device.json fails decryption -> DeviceKeyDecryptionError & recoverable blocked readiness.
      const clientA = join(vdiWork, 'client-a')
      const entA = join(clientA, 'enterprise')
      const managedA = join(vdiWork, 'managed-a')
      mkdirSync(entA, { recursive: true })
      mkdirSync(managedA, { recursive: true })
      writeFileSync(join(entA, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entA, 'device.json'), staleDeviceJson)
      writeFileSync(join(entA, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))

      const availableCodec = {
        encrypted: true,
        isAvailable: () => true,
        seal: (plain) => `NEW:${plain}`,
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') {
            throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
          }
          if (sealed === 'NEW_DPAPI_SESSION') return 'rt-vdi-old'
          if (sealed.startsWith('NEW:')) return sealed.slice(4)
          throw new Error('unexpected ciphertext')
        },
      }
      const sessA = new ServerSession({
        enrollment,
        home: entA,
        secrets: availableCodec,
        openBrowser: async () => {},
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await assert.rejects(
        () => sessA.fetchDesiredState(),
        (err) => err instanceof DeviceKeyDecryptionError && err instanceof CredentialEncryptionError,
        'undecryptable device.json under healthy OS encryption must throw DeviceKeyDecryptionError (subclass of CredentialEncryptionError)',
      )
      assert.equal(readFileSync(join(entA, 'device.json'), 'utf8'), staleDeviceJson, 'fetchDesiredState must not silently overwrite device.json')

      const ctrlA = createEnterpriseController({
        clientHome: clientA,
        managedDir: managedA,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: async () => {},
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const blocked = await ctrlA.prepare(false)
        assert.equal(blocked.kind, 'blocked')
        assert.equal(blocked.recoverableDeviceKey, true)
        assert.equal(blocked.title, '本地设备凭据已失效')

        ctrlA.resetLocalCredentials()
        assert.equal(existsSync(join(entA, 'device.json')), false, 'resetLocalCredentials must remove device.json')
        assert.equal(existsSync(join(entA, 'session.json')), false, 'resetLocalCredentials must remove session.json')
        assert.equal(existsSync(join(entA, 'enrollment.json')), true, 'resetLocalCredentials must keep enrollment.json')

        const afterReset = await ctrlA.prepare(false)
        assert.equal(afterReset.kind, 'sign-in', 'prepare(false) must request sign-in after resetLocalCredentials')
      } finally {
        ctrlA.stop()
      }

      // 2. OS encryption service genuinely unavailable (isAvailable() === false), missing isAvailable, or locked keyring probe failure -> non-recoverable fail-closed CredentialEncryptionError.
      const clientB = join(vdiWork, 'client-b')
      const entB = join(clientB, 'enterprise')
      const managedB = join(vdiWork, 'managed-b')
      mkdirSync(entB, { recursive: true })
      mkdirSync(managedB, { recursive: true })
      writeFileSync(join(entB, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entB, 'device.json'), staleDeviceJson)
      writeFileSync(join(entB, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const unavailableCodec = {
        encrypted: true,
        isAvailable: () => false,
        seal: (plain) => `NEW:${plain}`,
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') throw new Error('DPAPI service stopped')
          return 'rt-vdi-old'
        },
      }
      const ctrlB = createEnterpriseController({
        clientHome: clientB,
        managedDir: managedB,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => unavailableCodec,
        openBrowser: async () => {},
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const blocked = await ctrlB.prepare(false)
        assert.equal(blocked.kind, 'blocked')
        assert.equal(blocked.recoverableDeviceKey, undefined)
        assert.equal(blocked.title, '凭据加密服务不可用')
      } finally {
        ctrlB.stop()
      }

      // 2b. SecretCodec without isAvailable OR whose seal/open probe fails (e.g. locked Linux keyring) must fail closed.
      const noProbeCodec = {
        encrypted: true,
        seal: (plain) => `NEW:${plain}`,
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') throw new Error('decrypt failed')
          return sealed.startsWith('NEW:') ? sealed.slice(4) : 'rt-vdi-old'
        },
      }
      const lockedProbeCodec = {
        encrypted: true,
        isAvailable: () => true,
        seal: () => { throw new Error('keyring locked') },
        open: (sealed) => {
          if (sealed === 'OLD_VM_DPAPI_CIPHERTEXT') throw new Error('keyring locked')
          return 'rt-vdi-old'
        },
      }
      for (const [label, codec] of [['missing-isAvailable', noProbeCodec], ['locked-probe', lockedProbeCodec]]) {
        const failClosedHome = join(vdiWork, `fail-closed-${label}`)
        mkdirSync(failClosedHome, { recursive: true })
        writeFileSync(join(failClosedHome, 'device.json'), staleDeviceJson)
        writeFileSync(join(failClosedHome, 'session.json'), JSON.stringify({
          server: serverOrigin,
          user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
          sealed: 'NEW_DPAPI_SESSION',
        }))
        const s = new ServerSession({
          enrollment,
          home: failClosedHome,
          secrets: codec,
          openBrowser: async () => {},
          clientVersion: '2.3.0',
          chinese: () => true,
        })
        await assert.rejects(
          () => s.fetchDesiredState(),
          (err) => err instanceof CredentialEncryptionError && !(err instanceof DeviceKeyDecryptionError),
          `${label} must throw plain CredentialEncryptionError (fail-closed), not DeviceKeyDecryptionError`,
        )
        assert.equal(readFileSync(join(failClosedHome, 'device.json'), 'utf8'), staleDeviceJson, `${label} must not modify device.json`)
      }

      // 2c. seal() throwing plain Error during writeSession / device must be wrapped into CredentialEncryptionError and not leave session.json.
      const brokenSealHome = join(vdiWork, 'broken-seal')
      mkdirSync(brokenSealHome, { recursive: true })
      const brokenSealSession = new ServerSession({
        enrollment,
        home: brokenSealHome,
        secrets: {
          encrypted: true,
          isAvailable: () => true,
          seal: () => { throw new Error('DPAPI encrypt failed') },
          open: () => 'rt-unused',
        },
        openBrowser: async (authUrl) => {
          const parsed = new URL(authUrl)
          const cb = new URL(parsed.searchParams.get('redirect_uri'))
          cb.searchParams.set('code', 'auth-code-seal')
          cb.searchParams.set('state', parsed.searchParams.get('state'))
          const res = await fetch(cb)
          await res.text()
        },
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await assert.rejects(
        () => brokenSealSession.signIn(),
        (err) => err instanceof CredentialEncryptionError && /Failed to encrypt enterprise credentials/i.test(err.message),
        'seal() plain Error must be wrapped into CredentialEncryptionError',
      )
      assert.equal(existsSync(join(brokenSealHome, 'session.json')), false, 'broken seal must not leave session.json behind')

      // 3. Interactive signIn with stale undecryptable device.json rotates keypair cleanly when OS encryption is available.
      const driveCallback = async (authUrl) => {
        const parsed = new URL(authUrl)
        const redirectUri = parsed.searchParams.get('redirect_uri')
        const state = parsed.searchParams.get('state')
        const cb = new URL(redirectUri)
        cb.searchParams.set('code', 'auth-code-1')
        cb.searchParams.set('state', state)
        const res = await fetch(cb)
        await res.text()
      }
      const signInOkHome = join(vdiWork, 'signin-ok')
      mkdirSync(signInOkHome, { recursive: true })
      writeFileSync(join(signInOkHome, 'device.json'), staleDeviceJson)
      const signInOkSession = new ServerSession({
        enrollment,
        home: signInOkHome,
        secrets: availableCodec,
        openBrowser: driveCallback,
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await signInOkSession.signIn()
      assert.equal(enrollCalls, 1)
      const rotatedDevice = JSON.parse(readFileSync(join(signInOkHome, 'device.json'), 'utf8'))
      assert.equal(rotatedDevice.deviceId, 'dev_vdi_1')
      assert.equal(rotatedDevice.publicKey, enrolledPublicKeys[0])
      assert.ok(rotatedDevice.privateKey.startsWith('NEW:'), 'new device private key must be sealed with active codec')
      assert.equal(signInOkSession.isSignedIn(), true)

      // 4. Interactive signIn when OS encryption service is unavailable must neither overwrite device.json nor leave session.json behind.
      const signInFailHome = join(vdiWork, 'signin-fail')
      mkdirSync(signInFailHome, { recursive: true })
      writeFileSync(join(signInFailHome, 'device.json'), staleDeviceJson)
      const signInFailSession = new ServerSession({
        enrollment,
        home: signInFailHome,
        secrets: unavailableCodec,
        openBrowser: driveCallback,
        clientVersion: '2.3.0',
        chinese: () => true,
      })
      await assert.rejects(
        () => signInFailSession.signIn(),
        (err) => err instanceof CredentialEncryptionError && !(err instanceof DeviceKeyDecryptionError),
      )
      assert.equal(readFileSync(join(signInFailHome, 'device.json'), 'utf8'), staleDeviceJson, 'unavailable OS encryption must preserve device.json')
      assert.equal(existsSync(join(signInFailHome, 'session.json')), false, 'failed signIn must not leave a dangling session.json')

      // 5. prepare(true) with valid session.json + undecryptable device.json avoids infinite sign-in loop (both retryOnly and normal interactive).
      const clientRetryOnly = join(vdiWork, 'client-retry-only')
      const entRetryOnly = join(clientRetryOnly, 'enterprise')
      const managedRetryOnly = join(vdiWork, 'managed-retry-only')
      mkdirSync(entRetryOnly, { recursive: true })
      mkdirSync(managedRetryOnly, { recursive: true })
      writeFileSync(join(entRetryOnly, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entRetryOnly, 'device.json'), staleDeviceJson)
      writeFileSync(join(entRetryOnly, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const ctrlRetryOnly = createEnterpriseController({
        clientHome: clientRetryOnly,
        managedDir: managedRetryOnly,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: driveCallback,
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const retryOnlyRes = await ctrlRetryOnly.prepare(true, undefined, { retryOnly: true })
        assert.equal(retryOnlyRes.kind, 'sign-in')
        assert.equal(existsSync(join(entRetryOnly, 'session.json')), false, 'retryOnly prepare(true) must clear stale session.json')
        assert.equal(existsSync(join(entRetryOnly, 'device.json')), false, 'retryOnly prepare(true) must clear unreadable device.json')
      } finally {
        ctrlRetryOnly.stop()
      }

      const clientInteractive = join(vdiWork, 'client-interactive')
      const entInteractive = join(clientInteractive, 'enterprise')
      const managedInteractive = join(vdiWork, 'managed-interactive')
      mkdirSync(entInteractive, { recursive: true })
      mkdirSync(managedInteractive, { recursive: true })
      writeFileSync(join(entInteractive, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entInteractive, 'device.json'), staleDeviceJson)
      writeFileSync(join(entInteractive, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const ctrlInteractive = createEnterpriseController({
        clientHome: clientInteractive,
        managedDir: managedInteractive,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: driveCallback,
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        log: () => {},
      })
      try {
        const interactiveRes = await ctrlInteractive.prepare(true)
        assert.equal(interactiveRes.kind, 'ready', 'prepare(true) with valid session + unreadable device.json must clear and complete signIn to ready')
      } finally {
        ctrlInteractive.stop()
      }

      // 6. Runtime watchLoop encountering DeviceKeyDecryptionError immediately triggers onRetired(blocked, recoverableDeviceKey: true) instead of going offline.
      const clientWatch = join(vdiWork, 'client-watch')
      const entWatch = join(clientWatch, 'enterprise')
      const managedWatch = join(vdiWork, 'managed-watch')
      mkdirSync(entWatch, { recursive: true })
      mkdirSync(managedWatch, { recursive: true })
      writeFileSync(join(entWatch, 'enrollment.json'), JSON.stringify(enrollment))
      writeFileSync(join(entWatch, 'device.json'), staleDeviceJson)
      writeFileSync(join(entWatch, 'session.json'), JSON.stringify({
        server: serverOrigin,
        user: { id: 'u-vdi', email: 'vdi@example.test', name: 'VDI User' },
        sealed: 'NEW_DPAPI_SESSION',
      }))
      const vdiCachedState = {
        schema: 'dsmatrix/desired-state',
        version: 1,
        revision: 1,
        issuedAt: new Date().toISOString(),
        organization: { id: 'vdi-org', name: 'VDI Org' },
      }
      writeFileSync(join(entWatch, 'state.json'), JSON.stringify({
        receivedAt: Date.now(),
        source: 'server',
        state: vdiCachedState,
        envelope: signDocument(vdiCachedState, org.privateKeyPem),
      }))
      const ctrlWatch = createEnterpriseController({
        clientHome: clientWatch,
        managedDir: managedWatch,
        clientVersion: '2.3.0',
        chinese: () => true,
        policyPluginAvailable: () => true,
        secrets: () => availableCodec,
        openBrowser: async () => {},
        runPluginCommand: async () => ({ ok: true, output: '' }),
        dshVersion: () => '0.4.0',
        pollIntervalMs: 60_000,
        watchMinIntervalMs: 10,
        log: () => {},
      })
      try {
        // Hydrate server session before starting polling (mirroring normal boot flow).
        const preBlocked = await ctrlWatch.prepare(false)
        assert.equal(preBlocked.kind, 'blocked')
        const retiredPromise = new Promise((resolve) => {
          ctrlWatch.startPolling((next) => { resolve(next) })
        })
        const retired = await Promise.race([
          retiredPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('watchLoop did not retire on DeviceKeyDecryptionError')), 3_000)),
        ])
        assert.equal(retired.kind, 'blocked')
        assert.equal(retired.recoverableDeviceKey, true)
        assert.equal(ctrlWatch.status().offline, false, 'watchLoop DeviceKeyDecryptionError must not mark controller offline')
      } finally {
        ctrlWatch.stop()
      }
    } finally {
      await new Promise((resolve) => stubServer.close(resolve))
    }
  })

  test('workspace tier & browser pool reconcile gating: desktop never injects cloud modules, webManaged locks session-search-sqlite and skips browserUse when browserPool enabled', async () => {
    const { managedPatchEntries } = await import('../../../packages/runtime-reconciler/src/reconcile.ts')
    const stateWithCloud = {
      ...base,
      revision: 42,
      workspace: {
        cloudExecutionEnabled: true,
        allowedKinds: ['web', 'virtual_desktop'],
        defaultKind: 'web',
        autoEscalate: true,
        browserPoolEnabled: true,
        vdIdleDemoteMinutes: 20,
      },
    }

    // 1. Desktop profile must NEVER inject browserPool, workspaceEscalation, or guiActivity.
    const desktopEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'desktop',
      webManaged: false,
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-desktop'),
    })
    const desktopHostRow = desktopEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(desktopHostRow?.config?.browserPool, undefined, 'desktop must never inject browserPool')
    assert.equal(desktopHostRow?.config?.workspaceEscalation, undefined, 'desktop must never inject workspaceEscalation')
    assert.equal(desktopHostRow?.config?.guiActivity, undefined, 'desktop must never inject guiActivity')

    // 2. Managed web workspace (tier = web): injects browserPool + workspaceEscalation, locks session-search-sqlite locally in hashed subdir, skips browserUseEntries.
    const webEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'web',
      webManaged: true,
      workspaceKind: 'web',
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-web-a'),
      virtualDesktopCua: {
        cuaDriverMcpEntry: '/opt/cua-driver.mjs',
        browserUseEntries: [{ id: 'dsh-browser-use-local', entry: '@deepseek-ai/dsh-browser-use' }],
      },
    })
    const webHostRow = webEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(webHostRow?.config?.browserPool?.enabled, true, 'web tier injects browserPool when enabled')
    assert.equal(webHostRow?.config?.workspaceEscalation?.enabled, true, 'web tier injects workspaceEscalation when autoEscalate=true')
    assert.equal(webHostRow?.config?.guiActivity, undefined, 'web tier must not inject guiActivity')
    const searchRow = webEntries.find((e) => e?.id === 'session-search-sqlite')
    assert.ok(
      searchRow && typeof searchRow.config?.indexPath === 'string' && searchRow.config.indexPath.includes('dsmatrix-session-search-') && searchRow.config.indexPath.endsWith('index.sqlite'),
      'webManaged must lock session-search-sqlite indexPath to hashed container-local subdir',
    )
    assert.equal(JSON.stringify(webEntries).includes('dsh-browser-use-local'), false, 'browserUseEntries must be skipped when browserPool is enabled')

    // Contrast: when browserPoolEnabled is false, browserUseEntries IS injected and different dshHome gets distinct indexPath.
    const webNoPoolEntries = managedPatchEntries({
      ...stateWithCloud,
      workspace: { ...stateWithCloud.workspace, browserPoolEnabled: false },
    }, {
      targetProfile: 'web',
      webManaged: true,
      workspaceKind: 'virtual_desktop',
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-web-b'),
      virtualDesktopCua: {
        cuaDriverMcpEntry: '/opt/cua-driver.mjs',
        browserUseEntries: [{ id: 'dsh-browser-use-local', entry: '@deepseek-ai/dsh-browser-use' }],
      },
    })
    assert.equal(JSON.stringify(webNoPoolEntries).includes('dsh-browser-use-local'), true, 'browserUseEntries must be kept when browserPool is disabled')
    const searchRowB = webNoPoolEntries.find((e) => e?.id === 'session-search-sqlite')
    assert.notEqual(searchRowB?.config?.indexPath, searchRow.config.indexPath, 'distinct dshHome instances must use distinct session-search index paths')

    // 3. Managed virtual_desktop tier: injects browserPool + guiActivity, omits workspaceEscalation.
    const vdEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'web',
      webManaged: true,
      workspaceKind: 'virtual_desktop',
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-vd'),
    })
    const vdHostRow = vdEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(vdHostRow?.config?.browserPool?.enabled, true)
    assert.equal(vdHostRow?.config?.workspaceEscalation, undefined, 'virtual_desktop must not inject workspaceEscalation')
    assert.equal(vdHostRow?.config?.guiActivity?.enabled, true, 'virtual_desktop injects guiActivity')

    // 4. Headless runner with bridge support injects browserPool; desktop remote headless without bridge must NOT inject browserPool (P1-2).
    const headlessRunnerEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'headless',
      webManaged: false,
      browserPoolBridgeAvailable: true,
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-headless-runner'),
    })
    const headlessRunnerHostRow = headlessRunnerEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(headlessRunnerHostRow?.config?.browserPool?.enabled, true)
    assert.equal(headlessRunnerHostRow?.config?.workspaceEscalation, undefined)
    assert.equal(headlessRunnerHostRow?.config?.guiActivity, undefined)

    const desktopRemoteHeadlessEntries = managedPatchEntries(stateWithCloud, {
      targetProfile: 'headless',
      webManaged: false,
      enterpriseHostAvailable: true,
      dshHome: join(tmpdir(), 'dsmatrix-reconcile-desktop-remote'),
    })
    const desktopRemoteHostRow = desktopRemoteHeadlessEntries.find((e) => e?.id === 'dsmatrix-enterprise-host')
    assert.equal(desktopRemoteHostRow?.config?.browserPool, undefined, 'desktop remote headless without browserPoolBridgeAvailable must not inject browserPool')
    console.log('✓ workspace tier & browser pool reconcile gating verified (desktop/web/virtual_desktop/headless)')
  })
}
