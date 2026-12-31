import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { ROOT_DIR, scratch, bundleAndImport } from './harness.mjs'
import { runAgentRuntimeClosureChecks } from './agent-runtime-closure.mjs'

export async function runRegressionsPhase(ctx) {
  const { enterpriseIndexMod, guardMod, ipcChannelsMod, marketMod, policyCacheMod, runtimeMod, updaterHelpers, updaterMod, watchMod } = ctx
    // M2-4: shell modal-controller dispose() race & post-dispose open() rejection
    const modalStubState = { createdWindows: 0, handlers: new Map() }
    const modalMod = await bundleAndImport('src/pro/shell-pages/modal-controller.ts', 'modal-controller-dispose', {
      external: [],
      plugins: [{
        name: 'electron-stub-modal',
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub-modal' }))
          buildCtx.onLoad({ filter: /.*/, namespace: 'electron-stub-modal' }, () => ({
            contents: `
              import { EventEmitter } from 'node:events';
              export const app = { isPackaged: false };
              export const nativeTheme = { shouldUseDarkColors: false };
              export const shell = { showItemInFolder() {}, openExternal: async () => {} };
              export const ipcMain = {
                handle(ch, fn) { globalThis.__modalTestState.handlers.set(ch, fn); },
                removeHandler(ch) { globalThis.__modalTestState.handlers.delete(ch); },
              };
              export class BrowserWindow extends EventEmitter {
                constructor() {
                  super();
                  globalThis.__modalTestState.createdWindows += 1;
                  this._destroyed = false;
                  this.webContents = Object.assign(new EventEmitter(), {
                    id: globalThis.__modalTestState.createdWindows,
                    mainFrame: { url: '' },
                    setWindowOpenHandler() {},
                  });
                }
                isDestroyed() { return this._destroyed; }
                removeMenu() {}
                setContentSize() {}
                loadURL(url) {
                  this.webContents.mainFrame.url = String(url ?? '');
                  return Promise.resolve();
                }
                close() {
                  if (this._destroyed) return;
                  this._destroyed = true;
                  setTimeout(() => this.emit('closed'), 10);
                }
              }
            `,
            loader: 'js',
          }))
        },
      }],
    })
    globalThis.__modalTestState = modalStubState
    try {
      const modalHome = join(scratch, 'modal-dispose-home')
      const modalCtrl = modalMod.createShellModalController({
        clientHome: modalHome,
        preloadImportMetaUrl: import.meta.url,
        enterprise: { active: () => false, personalOption: () => undefined, prepare: async () => ({ kind: 'ready' }), choosePersonal: async () => true },
        updater: { getState: () => ({ phase: 'idle' }), getDownloadedFile: () => undefined, dismiss() {} },
        isChineseLocale: () => false,
        resolveBrandName: () => 'DSMatrix',
        hasBridgeContext: () => true,
        getMainWindow: () => undefined,
        acquireBootKeepAlive: () => {},
        bringWindowToFront: () => {},
        setCreatingInternalWindow: () => {},
        renderShellRouteHtml: () => '<html></html>',
        getActiveShellError: () => ({}),
        getActiveShellEnterprise: () => ({}),
        setActiveShellEnterprise: () => {},
        patchSettings: () => {},
        loadSettings: () => ({}),
        applyProxyToAllSessions: async () => undefined,
        setResolvedSystemProxy: () => {},
        handleJoinOrganisation: async () => ({ saved: false }),
        disableThirdPartyPluginsSafely: () => {},
        openShellConfirmModal: async () => 0,
        exportEnterpriseDiagnostics: async () => ({}),
        restoreWindowsAfterUpdateFailure: () => {},
        relaunchClient: () => {},
        quitClient: () => {},
      })
      const firstOpen = modalCtrl.open('onboarding')
      await new Promise((r) => setTimeout(r, 5))
      assert.equal(modalStubState.createdWindows, 1)
      const replaceOpen = modalCtrl.open('error', { replace: true })
      await Promise.resolve()
      modalCtrl.dispose()
      assert.equal(await firstOpen, 'replaced')
      assert.equal(await replaceOpen, null, 'M2-4: in-flight replace open aborted by dispose() must return null without creating orphan window')
      assert.equal(modalStubState.createdWindows, 1, 'M2-4: no orphan window created after dispose()')
      assert.equal(modalStubState.handlers.size, 0, 'M2-4: all modal IPC handlers removed on dispose()')
      assert.equal(await modalCtrl.open('onboarding'), null, 'M2-4: open() after dispose() returns null')
      assert.equal(modalStubState.handlers.size, 0, 'M2-4: open() after dispose() does not re-register IPC handlers')
    } finally {
      Reflect.deleteProperty(globalThis, '__modalTestState')
    }

    // M3-1: watch-loop abort() mid-watch does not throw undefined.signal and prevents duplicate concurrent run()
    let abortableStopped = false
    let watchAttempt = 0
    const abortableRunner = watchMod.createWatchLoopRunner({
      isStopped: () => abortableStopped,
      isRetired: () => false,
      getServerSession: () => ({
        isSignedIn: () => true,
        watch: async (_rev, signal) => {
          watchAttempt += 1
          if (watchAttempt === 1) {
            abortableRunner.abort()
            assert.equal(signal.aborted, true)
            throw new Error('transient network error after abort')
          }
          abortableStopped = true
          return { changed: false }
        },
      }),
      getCachedRevision: () => 1,
      isOffline: () => false,
      hasUsableServerCache: () => true,
      triggerMissingSession: async () => {},
      onBackOnline: () => {},
      onWentOffline: () => {},
      onChecked: () => {},
      uploadDenials: async () => {},
      offlineRetryBaseMs: 1,
      watchMinIntervalMs: 1,
    })
    const run1 = abortableRunner.run(async () => 'unchanged', async () => {})
    const run2 = abortableRunner.run(async () => 'unchanged', async () => {})
    assert.equal(run1, run2, 'M3-1: concurrent run() calls must share one active watch loop')
    await run1
    assert.equal(watchAttempt, 2, 'M3-1: abort() mid-watch must not crash reading watchAbort.signal')

    // M3-8: plugin-policy-cache keyHex validation & plugin-manager-guard seat name restriction
    assert.throws(
      () => policyCacheMod.computeDesktopPluginPolicyHmac({ available: true, blocked: [], required: [], lockedIds: [] }, 'short-key'),
      /64-character hex/,
      'M3-8: computeDesktopPluginPolicyHmac must reject invalid keyHex',
    )
    assert.equal(
      policyCacheMod.verifyDesktopPluginPolicyHmac({ available: true, blocked: [], required: [], lockedIds: [], hmac: 'a'.repeat(64) }, 'short-key'),
      false,
      'M3-8: verifyDesktopPluginPolicyHmac must reject invalid keyHex',
    )
    await assert.rejects(() => guardMod.detachBundledSeat(scratch, '../escape'), /bundled market seat/)
    await assert.rejects(() => guardMod.removeBundledSeat(scratch, 'other-plugin'), /bundled market seat/)

    // M4-2 & M4-4: sanitizeSubprocessEnv, safe archive metadata validation, and installEnterpriseCustomRuntime hardening
    const cleanSubEnv = runtimeMod.sanitizeSubprocessEnv({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      DSH_DESKTOP_PLUGIN_POLICY_KEY: 'a'.repeat(64),
      OPENAI_API_KEY: 'sk-secret',
      MY_CUSTOM_SECRET: 's1',
      AUTH_TOKEN: 't1',
      PROXY_PASSWORD: 'p1',
    })
    assert.equal(cleanSubEnv.PATH, '/usr/bin')
    assert.equal(cleanSubEnv.DSH_DESKTOP_PLUGIN_POLICY_KEY, undefined)
    assert.equal(cleanSubEnv.OPENAI_API_KEY, undefined)
    assert.equal(cleanSubEnv.MY_CUSTOM_SECRET, undefined)
    assert.equal(cleanSubEnv.AUTH_TOKEN, undefined)
    assert.equal(cleanSubEnv.PROXY_PASSWORD, undefined)

    runtimeMod.assertSafeArchiveMetadata([
      { path: 'dependencies/python/bin/python3.12', kind: 'file', size: 100 },
      { path: 'dependencies/python/bin/python3', kind: 'symlink', linkTarget: 'python3.12' },
    ])
    assert.throws(() => runtimeMod.assertSafeArchiveMetadata([
      { path: 'hard', kind: 'hardlink', linkTarget: 'runtime.json' },
    ]), /hardlink/)
    assert.throws(() => runtimeMod.assertSafeArchiveMetadata([
      { path: 'escape', kind: 'symlink', linkTarget: '../outside' },
    ]), /escapes staging/)
    assert.throws(() => runtimeMod.assertSafeArchiveMetadata([
      { path: 'dir-link', kind: 'symlink', linkTarget: 'real-dir' },
      { path: 'dir-link/payload.txt', kind: 'file', size: 10 },
    ]), /traverses symlink parent/)

    const buildTarGz = (entries) => {
      const blocks = []
      for (const entry of entries) {
        const header = Buffer.alloc(512)
        const payload = entry.data !== undefined ? Buffer.from(entry.data) : Buffer.alloc(0)
        header.write(entry.name, 0, 100, 'utf8')
        header.write('0000755\0', 100, 8, 'ascii')
        header.write('0000000\0', 108, 8, 'ascii')
        header.write('0000000\0', 116, 8, 'ascii')
        header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
        header.write('00000000000\0', 136, 12, 'ascii')
        header.fill(0x20, 148, 156)
        header.write(entry.typeFlag ?? '0', 156, 1, 'ascii')
        if (entry.linkName) header.write(entry.linkName, 157, 100, 'utf8')
        header.write('ustar\0', 257, 6, 'ascii')
        header.write('00', 263, 2, 'ascii')
        let sum = 0
        for (let i = 0; i < 512; i += 1) sum += header[i]
        header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
        blocks.push(header)
        if (payload.length > 0) {
          blocks.push(payload)
          const pad = (512 - (payload.length % 512)) % 512
          if (pad > 0) blocks.push(Buffer.alloc(pad))
        }
      }
      blocks.push(Buffer.alloc(1024))
      return gzipSync(Buffer.concat(blocks))
    }

    const rtHome = join(scratch, 'custom-rt-home')
    mkdirSync(rtHome, { recursive: true })
    await assert.rejects(() => runtimeMod.installEnterpriseCustomRuntime({
      clientHome: rtHome,
      version: '../escape',
      url: 'https://corp.example/rt.tar.gz',
      sha256: 'a'.repeat(64),
    }), /invalid custom agent runtime version/)

    const outsideMarker = join(rtHome, 'runtimes', 'outside-escape-target')
    mkdirSync(outsideMarker, { recursive: true })
    const evilTar = buildTarGz([
      { name: 'escape', typeFlag: '2', linkName: '../../outside-escape-target' },
      { name: 'escape/pwned.txt', typeFlag: '0', data: 'evil' },
    ])
    const evilSha = createHash('sha256').update(evilTar).digest('hex')
    await assert.rejects(() => runtimeMod.installEnterpriseCustomRuntime({
      clientHome: rtHome,
      version: '1.0.0',
      url: 'https://corp.example/evil.tar.gz',
      sha256: evilSha,
      fetchFn: async () => new Response(evilTar, { status: 200 }),
    }), /escapes staging|traverses symlink parent/)
    assert.equal(existsSync(join(outsideMarker, 'pwned.txt')), false, 'M4-4: pre-extraction validation must prevent TOCTOU write outside stagingDir')

    // M4-3, M4-8, M4-9: updater dismiss during checking, same-version mirror missing sha256 fallback, intranet HTTP binding enforcement, pending-install validation
    const pendingInvalidDir = join(scratch, 'pending-m4-9')
    mkdirSync(pendingInvalidDir, { recursive: true })
    const fakeInstallerSubdir = join(pendingInvalidDir, 'subdir-not-file')
    mkdirSync(fakeInstallerSubdir, { recursive: true })
    updaterHelpers.writePendingInstall(pendingInvalidDir, {
      targetVersion: 'not-a-semver',
      fromVersion: '2.1.0',
      installerFile: join(pendingInvalidDir, 'setup.exe'),
      fileName: 'setup.exe',
      startedAt: 1_700_000_000_000,
    })
    assert.equal(updaterHelpers.readPendingInstall(pendingInvalidDir), undefined, 'M4-9: non-semver targetVersion must be rejected')
    updaterHelpers.writePendingInstall(pendingInvalidDir, {
      targetVersion: '2.2.0',
      fromVersion: '2.1.0',
      installerFile: fakeInstallerSubdir,
      fileName: 'subdir-not-file',
      startedAt: 1_700_000_000_000,
    })
    assert.equal(
      updaterHelpers.evaluatePendingInstall({ downloadDir: pendingInvalidDir, currentVersion: '2.1.0', now: 1_700_000_060_000 }).kind,
      'cleared',
      'M4-9: directory installer target must be rejected',
    )

    let releaseSecondCheck
    const secondCheckGate = new Promise((r) => { releaseSecondCheck = r })
    let checkFetchCount = 0
    let updaterPersisted = {}
    const platformKeyNow = updaterMod.platformFeedKey(process.platform, process.arch, undefined)
    const validSha = 'b'.repeat(64)
    const dismissUpdater = new updaterHelpers.ProUpdater({
      currentVersion: '2.0.0',
      downloadDir: join(scratch, 'updater-dismiss-dl'),
      chinese: () => false,
      loadPersistence: () => updaterPersisted,
      savePersistence: (next) => { updaterPersisted = next },
      fetchImpl: async (url) => {
        checkFetchCount += 1
        const href = String(url)
        if (checkFetchCount === 1) {
          return new Response(JSON.stringify({
            version: '2.1.0',
            platforms: { [platformKeyNow]: { url: 'https://downloads.dsmatrix.app/desktop/dsmatrix-2.1.0.exe', sha256: validSha } },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        await secondCheckGate
        if (href.includes('downloads.dsmatrix.app')) {
          // Same version 2.1.0 but missing sha256 on mirror -> must fall back to GitHub with valid sha256
          return new Response(JSON.stringify({
            version: '2.1.0',
            platforms: { [platformKeyNow]: { url: 'https://downloads.dsmatrix.app/desktop/dsmatrix-2.1.0.exe' } },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({
          version: '2.1.0',
          platforms: { [platformKeyNow]: { url: 'https://github.com/bruc3van/dsmatrix/releases/download/v2.1.0/dsmatrix-2.1.0.exe', sha256: validSha } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    const firstState = await dismissUpdater.checkForUpdates(false)
    assert.equal(firstState.phase, 'available')
    const secondCheckPromise = dismissUpdater.checkForUpdates(false)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(dismissUpdater.getState().phase, 'checking')
    dismissUpdater.dismiss()
    releaseSecondCheck()
    const afterDismissCheck = await secondCheckPromise
    assert.equal(afterDismissCheck.phase, 'available', 'M4-3: dismiss() during checking must not stall state machine in checking')
    assert.equal(afterDismissCheck.dismissed, true, 'M4-3: dismiss intent must be preserved after check settles')
    assert.equal(afterDismissCheck.info?.sha256, validSha, 'M4-8: same-version mirror lacking SHA-256 must fall back to GitHub feed with valid SHA-256')

    // M4-9: intranet HTTP feed missing revision/server/organizationId rejected when trust requires them
    const { generateOrganizationKey, signClientUpdateFeed } = await import('@dsmatrix/protocol')
    const feedOrgKey = generateOrganizationKey()
    const missingRevFeed = signClientUpdateFeed({
      version: '2.5.0',
      platforms: { [platformKeyNow]: { url: 'http://intranet.corp.local/dsmatrix-2.5.0.exe', sha256: validSha } },
    }, feedOrgKey.privateKeyPem, feedOrgKey.record.keyId)
    const intranetUpdater = new updaterHelpers.ProUpdater({
      currentVersion: '2.0.0',
      downloadDir: join(scratch, 'updater-intranet-dl'),
      chinese: () => false,
      loadPersistence: () => ({}),
      savePersistence: () => {},
      managedPolicy: () => ({ feedUrl: 'http://intranet.corp.local/update.json' }),
      managedUpdateTrust: () => ({
        serverOrigin: 'http://intranet.corp.local',
        organizationId: 'org-acme',
        keys: [feedOrgKey.record],
        minRevision: 5,
      }),
      fetchImpl: async () => new Response(JSON.stringify(missingRevFeed), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    const intranetState = await intranetUpdater.checkForUpdates(false)
    assert.equal(intranetState.phase, 'error', 'M4-9: intranet HTTP feed missing revision when trust.minRevision is set must be rejected')
    assert.match(intranetState.error ?? '', /revision/i)

    // M4-11: bundled-market handles corrupt package.json gracefully and quotes YAML special chars in URL
    const corruptMarketDir = join(scratch, 'corrupt-market-pkg')
    const corruptMarketHome = join(scratch, 'corrupt-market-home')
    mkdirSync(corruptMarketDir, { recursive: true })
    mkdirSync(join(corruptMarketHome, 'profiles', 'desktop'), { recursive: true })
    writeFileSync(join(corruptMarketDir, 'package.json'), '{not-valid-json')
    writeFileSync(join(corruptMarketHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
    const corruptMarketOut = marketMod.seatBundledMarketForDesktop({
      dshHome: corruptMarketHome,
      pluginDir: corruptMarketDir,
      runtimeAnchor: import.meta.url,
    })
    assert.equal(corruptMarketOut.seated, false)
    assert.equal(corruptMarketOut.error, 'invalid bundled market manifest', 'M4-11: corrupt bundled market package.json returns structured error')
    const specialYamlPatch = marketMod.patchWithMarketRow('[]\n', 'https://idx.example/path?a=1#frag:special')
    assert.ok(specialYamlPatch !== undefined && specialYamlPatch.includes('"https://idx.example/path?a=1#frag:special"'), 'M4-11: patchWithMarketRow must JSON-quote URL')

    // Blind-review Issue 10: PRO_IPC.enterpriseNodeModeSet calls onReenableRemoteDispatch when re-enabling remote dispatch / computerNodeMode.
    const registeredIpc = new Map()
    const ipcHandlersMod = await bundleAndImport('src/pro/ipc-handlers.ts', 'ipc-handlers-issue10', {
      external: [],
      plugins: [{
        name: 'electron-stub-issue10',
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub-issue10' }))
          buildCtx.onLoad({ filter: /.*/, namespace: 'electron-stub-issue10' }, () => ({
            contents: 'export const app = { getVersion() { return "2.3.0" }, relaunch() {}, quit() {} }; export const BrowserWindow = { fromWebContents() { return null } }; export const dialog = {}; export const ipcMain = { handle(ch, fn) { globalThis.__DSMATRIX_TEST_IPC__.set(ch, fn) }, on() {}, removeHandler() {} }; export const shell = { async openExternal() {}, async openPath() { return "" }, showItemInFolder() {} };',
            loader: 'js',
          }))
        },
      }],
    })
    globalThis.__DSMATRIX_TEST_IPC__ = registeredIpc
    const issue10Events = []
    let savedNodeMode = { allowRemoteDispatch: false, computerNodeMode: false }
    try {
      ipcHandlersMod.registerProIpcHandlers({
        assertProductSender: () => {},
        isChineseLocale: () => false,
        loadSettings: () => savedNodeMode,
        patchSettings: (patch) => { savedNodeMode = { ...savedNodeMode, ...patch } },
        broadcastStatus: () => {},
        enterprise: {
          active: () => true,
          currentDeviceId: () => undefined,
        },
        reapplyEnterpriseOverlay: () => false,
        onReenableRemoteDispatch: async () => { issue10Events.push('clearLatch'); return { ok: true } },
        syncDeviceRunPoller: () => { issue10Events.push('syncPoller') },
        syncEmergencyStopShortcut: () => {},
      })
      const nodeModeHandler = registeredIpc.get(ipcChannelsMod.PRO_IPC.enterpriseSetNodeMode)
      assert.equal(typeof nodeModeHandler, 'function')
      await nodeModeHandler({}, { allowRemoteDispatch: false, computerNodeMode: false })
      assert.deepEqual(issue10Events, ['syncPoller'], 'Issue 10: disabling must not invoke onReenableRemoteDispatch')
      issue10Events.length = 0
      const reenableRes = await nodeModeHandler({}, { allowRemoteDispatch: true })
      assert.equal(reenableRes.ok, true)
      assert.deepEqual(issue10Events, ['clearLatch', 'syncPoller'], 'Issue 10: re-enabling allowRemoteDispatch must clear latch before syncing poller')
    } finally {
      delete globalThis.__DSMATRIX_TEST_IPC__
    }
    const extIssue10Src = [
      readFileSync(join(ROOT_DIR, 'src/pro/extension.ts'), 'utf8'),
      readFileSync(join(ROOT_DIR, 'src/pro/desktop-runner-bridge.ts'), 'utf8'),
      readFileSync(join(ROOT_DIR, 'src/pro/desktop-diagnostics.ts'), 'utf8'),
    ].join('\n')
    assert.ok(
      extIssue10Src.includes('emergencyStopLatched') && extIssue10Src.includes('emergencyStopLastError'),
      'Issue 10: buildStatusSnapshot must expose emergencyStopLatched & emergencyStopLastError',
    )
    assert.match(extIssue10Src, /console\.warn\([^\n]*emergency stop/iu, 'Issue 10: global shortcut failure must log warning')

    // Blind-review Issue 13: legacy emergencyStopDeviceRuns tracks personalDone/ownedDone independently & uses limit=200 without re-fetching page 1.
    const { ServerSession, PLAIN_CODEC } = enterpriseIndexMod
    const legacyHome = join(scratch, 'legacy-estop-home')
    mkdirSync(legacyHome, { recursive: true })
    const legacyHits = []
    const cancelledIds = []
    const legacyServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        if (req.method === 'POST' && url.pathname.endsWith('/token')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            access_token: 'legacy-acc-tok',
            refresh_token: 'legacy-ref-tok',
            expires_in: 3600,
            user: { id: 'u_leg', email: 'leg@test.local', name: 'Leg', role: 'member' },
          }))
          return
        }
        if (req.method === 'POST' && url.pathname === '/v1/device/runs/emergency-stop') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'not_found' }))
          return
        }
        if (req.method === 'GET' && url.pathname === '/v1/runs') {
          const status = url.searchParams.get('status')
          const limit = url.searchParams.get('limit')
          const cursor = url.searchParams.get('cursor')
          const ownedCursor = url.searchParams.get('ownedCursor')
          legacyHits.push({ status, limit, cursor, ownedCursor })
          res.writeHead(200, { 'content-type': 'application/json' })
          const alive = (items) => items.filter((item) => !cancelledIds.includes(item.id))
          if (status === 'queued') {
            if (ownedCursor === null) {
              const p1 = alive([{ id: 'run_p_1', status: 'queued', device_id: 'dev_leg' }])
              const s1 = alive([{ id: 'run_s_1', status: 'queued', device_id: 'dev_leg' }])
              const s2Alive = alive([{ id: 'run_s_2', status: 'queued', device_id: 'dev_leg' }]).length > 0
              res.end(JSON.stringify({
                runs: p1,
                hasMore: false,
                nextCursor: null,
                ownedServiceRuns: s1,
                ownedServiceHasMore: s2Alive,
                ownedServiceNextCursor: s2Alive ? 'owned_cur_2' : null,
              }))
              return
            }
            if (ownedCursor === 'owned_cur_2') {
              assert.equal(cursor, null, 'Issue 13: cursor must not be sent after personal side drained (ownedCursor page 2)')
              res.end(JSON.stringify({
                runs: [],
                hasMore: false,
                nextCursor: null,
                ownedServiceRuns: alive([{ id: 'run_s_2', status: 'queued', device_id: 'dev_leg' }]),
                ownedServiceHasMore: false,
                ownedServiceNextCursor: null,
              }))
              return
            }
          }
          res.end(JSON.stringify({
            runs: [],
            hasMore: false,
            nextCursor: null,
            ownedServiceRuns: [],
            ownedServiceHasMore: false,
            ownedServiceNextCursor: null,
          }))
          return
        }
        const cancelMatch = /^\/v1\/runs\/([^/]+)\/cancel$/u.exec(url.pathname)
        if (req.method === 'POST' && cancelMatch) {
          cancelledIds.push(decodeURIComponent(cancelMatch[1]))
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise((r) => legacyServer.listen(0, '127.0.0.1', r))
    const legacyBase = `http://127.0.0.1:${String(legacyServer.address().port)}`
    try {
      writeFileSync(join(legacyHome, 'session.json'), JSON.stringify({
        server: legacyBase,
        user: { id: 'u_leg', email: 'leg@test.local', name: 'Leg', role: 'member' },
        sealed: 'legacy-ref-tok',
        encrypted: false,
      }))
      const { generateKeyPairSync } = await import('node:crypto')
      const legKp = generateKeyPairSync('ed25519')
      writeFileSync(join(legacyHome, 'device.json'), JSON.stringify({
        server: legacyBase,
        deviceId: 'dev_leg',
        publicKey: legKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        privateKey: legKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }))
      const legSession = new ServerSession({
        home: legacyHome,
        enrollment: { server: legacyBase, organization: { id: 'org-leg', name: '迪思矩阵科技有限公司' }, keys: [] },
        secrets: PLAIN_CODEC,
        openBrowser: async () => {},
      })
      const estopRes = await legSession.emergencyStopDeviceRuns('user_emergency_stop')
      assert.equal(estopRes.cancelled, 3, 'Issue 13: must cancel all 3 runs across personal + 2 pages of owned service runs')
      assert.deepEqual(cancelledIds.sort(), ['run_p_1', 'run_s_1', 'run_s_2'])
      const queuedCancelHits = legacyHits.filter((h) => h.status === 'queued')
      assert.ok(queuedCancelHits.every((h) => h.limit === '200'), 'Issue 13: legacy fallback must request limit=200')
      const secondQueuedHit = queuedCancelHits[1]
      assert.equal(secondQueuedHit?.ownedCursor, 'owned_cur_2', 'Issue 13: second page must advance ownedCursor')
      assert.equal(secondQueuedHit?.cursor, null, 'Issue 13: drained personal cursor must not trigger re-fetch of personal page 1')
    } finally {
      legacyServer.closeAllConnections?.()
      await new Promise((r) => legacyServer.close(r))
    }

    // Regression: behavioral verification of pre-boot enterprise login modal session preservation,
    // prepare(false) fallback when live session is absent, and lockedServer enforcement in modal-controller.
    {
      const shellDialogsMod = await bundleAndImport('src/pro/shell-dialogs.ts', 'shell-dialogs-before-boot', {
        external: [],
        plugins: [{
          name: 'electron-stub-shell-dialogs',
          setup(buildCtx) {
            buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub-shell-dialogs' }))
            buildCtx.onLoad({ filter: /.*/, namespace: 'electron-stub-shell-dialogs' }, () => ({
              contents: `
                export const app = { isPackaged: false };
                export const dialog = { async showMessageBox() { return { response: 0 }; } };
                export const net = {};
                export const nativeTheme = { shouldUseDarkColors: false };
                export const shell = { showItemInFolder() {}, openPath: async () => '' };
                export class BrowserWindow {}
              `,
              loader: 'js',
            }))
          },
        }],
      })

      const runBeforeBootScenario = async (name, scenario) => {
        const home = join(scratch, `before-boot-${name}`)
        const dshHome = join(home, 'dsh')
        mkdirSync(home, { recursive: true })
        let reloadCalls = 0
        let prepareCalls = 0
        let quitCalls = 0
        const entState = {
          active: true,
          user: undefined,
          deviceId: undefined,
          desiredState: scenario.initialDesiredState,
        }
        const fakeEnterprise = {
          active: () => entState.active,
          needsStartupSecrets: () => false,
          activeEnterpriseCa: () => undefined,
          reloadManagedSource: () => {
            reloadCalls += 1
            entState.user = undefined
            entState.deviceId = undefined
          },
          status: () => ({
            mode: entState.active ? 'server' : 'personal',
            problems: [],
            ...(entState.user !== undefined ? { user: entState.user } : {}),
          }),
          currentDeviceId: () => entState.deviceId,
          currentDesiredState: () => entState.desiredState,
          agentRuntimePolicy: () => undefined,
          prepare: async () => {
            prepareCalls += 1
            return scenario.onPrepare(prepareCalls, entState)
          },
          choosePersonal: async () => {
            entState.active = false
            return true
          },
          resetLocalCredentials: () => {},
        }
        const dialogs = shellDialogsMod.createShellDialogs({
          clientHome: home,
          userHome: home,
          desktopVersion: '2.3.0-rc.12',
          state: {
            activeShellError: { message: '' },
            activeShellEnterprise: {},
            activeDshHome: undefined,
            activeBundledDshVersion: '0.4.0-rc.2',
            activePrimaryRuntimeDir: '',
            lastEnterpriseRuntimeSig: '',
            resolvedSystemProxy: undefined,
            activeEnterpriseCa: undefined,
            creatingInternalWindow: false,
            mandatoryUpdateEnforcing: false,
            enterpriseRetiring: false,
            signingOut: false,
            signOutPrompting: false,
            fatalErrorShowing: false,
          },
          isChineseLocale: () => true,
          resolveBrandName: () => 'DSMatrix',
          loadSettings: () => ({ onboardingCompleted: true }),
          patchSettings: () => {},
          hasSettingsFile: () => true,
          enterprise: () => fakeEnterprise,
          updater: { getState: () => ({ phase: 'idle', mandatory: false }) },
          diagnosticsRecorder: { markMilestone() {} },
          electronOmitCredsFetch: globalThis.fetch,
          secretCodec: async () => ({}),
          showNativePermissionBox: async () => ({ response: 0 }),
          applyProxyToAllSessions: async () => undefined,
          applyEnterpriseTlsToAllSessions: () => {},
          computeEffectiveDshHome: () => dshHome,
          legacyScope: () => (entState.active ? 'enterprise' : 'personal'),
          matchesLegacyTarget: () => false,
          refreshActiveAgentRuntime: () => undefined,
          enterpriseRuntimeSignature: () => 'sig-1',
          syncEnterprisePreBootControls: () => {},
          showBootSplash: () => {},
          closeBootSplash: () => {},
          releaseBootKeepAlive: () => {},
          bringWindowToFront: () => {},
          restoreWindowsAfterUpdateFailure: () => {},
          relaunchClient: () => {},
          quitClient: () => { quitCalls += 1 },
          getMainWindow: () => undefined,
          getShellWindow: () => undefined,
          openShellModal: async (route) => scenario.onModal(route, entState),
          stopHostAndRecord: async () => {},
          acquireBootKeepAlive: () => {},
          syncPolicySnapshot: () => '',
          syncTray: () => {},
          broadcastStatus: () => {},
          unregisterEmergencyStopShortcut: () => {},
          stopDeviceRunPoller: async () => {},
        })
        const result = await dialogs.runBeforeBoot({
          bundledDshVersion: '0.4.0-rc.2',
          defaultPrimaryRuntime: join(home, 'runtime'),
        })
        return { result, reloadCalls, prepareCalls, quitCalls, dshHome }
      }

      // Case A: modal returns 'enterprise' with live session + desiredState -> keep session, skip reloadManagedSource & second prepare(false).
      const caseA = await runBeforeBootScenario('live-session', {
        initialDesiredState: undefined,
        onPrepare: () => ({ kind: 'sign-in', server: 'https://ent.example', organization: '迪思矩阵科技有限公司', personalAllowed: true }),
        onModal: (route, entState) => {
          assert.equal(route, 'enterprise')
          entState.user = 'ada@ent.example'
          entState.deviceId = 'dev-live-1'
          entState.desiredState = { schema: 'dsmatrix/desired-state', version: 1, revision: 3 }
          return 'enterprise'
        },
      })
      assert.equal(caseA.reloadCalls, 0, 'enterprise login returning live session must not drop session via reloadManagedSource()')
      assert.equal(caseA.prepareCalls, 1, 'ready live session after modal must skip redundant prepare(false)')
      assert.equal(caseA.quitCalls, 0)
      assert.equal(caseA.result.dshHome, caseA.dshHome)

      // Case B: modal returns 'enterprise' without live session (cached desiredState only) -> must run prepare(false) again.
      const caseB = await runBeforeBootScenario('missing-live-session', {
        initialDesiredState: { schema: 'dsmatrix/desired-state', version: 1, revision: 2 },
        onPrepare: (callNo, entState) => {
          if (callNo === 1) {
            return { kind: 'sign-in', server: 'https://ent.example', organization: '迪思矩阵科技有限公司', personalAllowed: true }
          }
          entState.user = 'ada@ent.example'
          entState.deviceId = 'dev-live-2'
          return { kind: 'ready' }
        },
        onModal: () => 'enterprise',
      })
      assert.equal(caseB.reloadCalls, 0)
      assert.equal(caseB.prepareCalls, 2, 'cached desiredState without live session must still invoke prepare(false)')
      assert.equal(caseB.quitCalls, 0)

      // Case C: modal returns 'personal' -> must reloadManagedSource() and proceed in personal mode.
      const caseC = await runBeforeBootScenario('switch-personal', {
        initialDesiredState: undefined,
        onPrepare: () => ({ kind: 'sign-in', server: 'https://ent.example', organization: '迪思矩阵科技有限公司', personalAllowed: true }),
        onModal: (_route, entState) => {
          entState.active = false
          return 'personal'
        },
      })
      assert.equal(caseC.reloadCalls, 1, 'non-enterprise modal choice must reloadManagedSource()')
      assert.equal(caseC.prepareCalls, 1)
      assert.equal(caseC.quitCalls, 0)

      // Case D: modal-controller enforces lockedServer: true on PRO_IPC.shellEnterpriseConnect.
      const lockedState = { createdWindows: 0, handlers: new Map() }
      globalThis.__modalTestState = lockedState
      let joinCalls = 0
      try {
        const lockedCtrl = modalMod.createShellModalController({
          clientHome: join(scratch, 'modal-locked-server-home'),
          preloadImportMetaUrl: import.meta.url,
          enterprise: { active: () => true, personalOption: () => undefined, prepare: async () => ({ kind: 'ready' }), choosePersonal: async () => false },
          updater: { getState: () => ({ phase: 'idle' }), getDownloadedFile: () => undefined, dismiss() {} },
          isChineseLocale: () => true,
          resolveBrandName: () => 'DSMatrix',
          hasBridgeContext: () => true,
          getMainWindow: () => undefined,
          acquireBootKeepAlive: () => {},
          bringWindowToFront: () => {},
          setCreatingInternalWindow: () => {},
          renderShellRouteHtml: () => '<html></html>',
          getActiveShellError: () => ({}),
          getActiveShellEnterprise: () => ({ serverUrl: 'https://ent.example', lockedServer: true }),
          setActiveShellEnterprise: () => {},
          patchSettings: () => {},
          loadSettings: () => ({}),
          applyProxyToAllSessions: async () => undefined,
          setResolvedSystemProxy: () => {},
          handleJoinOrganisation: async () => { joinCalls += 1; return { saved: true } },
          disableThirdPartyPluginsSafely: () => {},
          openShellConfirmModal: async () => 0,
          exportEnterpriseDiagnostics: async () => ({}),
          restoreWindowsAfterUpdateFailure: () => {},
          relaunchClient: () => {},
          quitClient: () => {},
        })
        const openPromise = lockedCtrl.open('enterprise')
        await new Promise((r) => setImmediate(r))
        const win = lockedCtrl.getWindow()
        assert.ok(win !== undefined, 'locked enterprise modal window must be mounted')
        const connectHandler = lockedState.handlers.get(ipcChannelsMod.PRO_IPC.shellEnterpriseConnect)
        assert.equal(typeof connectHandler, 'function', 'shellEnterpriseConnect handler must be registered')
        const rejectedRes = await connectHandler(
          { sender: win.webContents, senderFrame: win.webContents.mainFrame },
          'https://other-server.example',
        )
        assert.equal(rejectedRes.ok, false, 'lockedServer=true must reject a different server URL')
        assert.equal(joinCalls, 0, 'lockedServer=true must not invoke handleJoinOrganisation')
        lockedCtrl.dispose()
        assert.equal(await openPromise, null)
      } finally {
        Reflect.deleteProperty(globalThis, '__modalTestState')
      }
    }
  await runAgentRuntimeClosureChecks(ctx)
}
