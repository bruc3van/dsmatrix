import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateRawSync, gzipSync } from 'node:zlib'
import { ROOT_DIR, scratch, bundleAndImport } from './harness.mjs'

export async function runOverlayAndHardeningPhase(ctx) {
  const { runtimeMod, secretCodecMod, shellMod } = ctx
    const agentRtMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'agent-runtime', 'index.ts')).href)
    assert.equal(agentRtMod.currentRuntimePlatformKey('win32', 'x64'), 'win-x64')
    assert.equal(agentRtMod.currentRuntimePlatformKey('darwin', 'arm64'), 'mac-arm64')
    assert.equal(agentRtMod.currentRuntimePlatformKey('darwin', 'x64'), 'mac-x64')
    assert.equal(agentRtMod.currentRuntimePlatformKey('linux', 'x64'), 'linux-x64')
    const sampleState = {
      primaryRuntimeDir: scratch,
      effectivePrimaryRuntime: scratch,
      pythonExecutable: join(scratch, 'python3'),
      bundledReady: true,
      pythonVersion: '3.12.8',
      mode: 'bundled',
      packages: { pdfplumber: '0.11.0' },
      legacyCleanup: { legacyDir: join(scratch, 'legacy'), present: false },
    }
    const darwinReport = agentRtMod.buildDeviceAgentRuntimeReport(sampleState, undefined, undefined, 'darwin', 'x64')
    const linuxReport = agentRtMod.buildDeviceAgentRuntimeReport(sampleState, undefined, undefined, 'linux', 'x64')
    assert.equal(darwinReport.trust, 'official-signed')
    assert.equal(linuxReport.trust, 'official-signed')
    assert.equal(darwinReport.officeLibraries, 'partial', 'bundled runtime with only 1/5 office packages reports partial')

    const linuxSandboxMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'diagnostics', 'linux-sandbox.ts')).href)
    assert.equal(linuxSandboxMod.shouldDisableLinuxAppImageSandbox({
      platform: 'linux',
      env: { APPIMAGE: '/tmp/DSMatrix.AppImage' },
      readText: () => '1\n',
      fileExists: () => false,
    }), true)
    assert.equal(linuxSandboxMod.shouldDisableLinuxAppImageSandbox({
      platform: 'linux',
      env: { APPIMAGE: '/tmp/DSMatrix.AppImage' },
      readText: () => '1\n',
      fileExists: () => true,
    }), false, 'external AppArmor profile exempts AppImage from --no-sandbox fallback')
    assert.equal(linuxSandboxMod.shouldDisableLinuxAppImageSandbox({
      platform: 'linux',
      env: { APPIMAGE: '/tmp/DSMatrix.AppImage' },
      readText: () => '0\n',
      fileExists: () => false,
    }), false)
    assert.equal(linuxSandboxMod.shouldDisableLinuxAppImageSandbox({
      platform: 'darwin',
      env: { APPIMAGE: '/tmp/DSMatrix.AppImage' },
      readText: () => '1\n',
      fileExists: () => false,
    }), false)

    const debHookSrc = readFileSync(join(ROOT_DIR, 'resources', 'deb-after-install.sh'), 'utf8').replace(/\r\n/gu, '\n')
    assert.equal(
      debHookSrc.includes('apparmor_parser --replace --write-cache --skip-read-cache "$profile_target" >/dev/null 2>&1; then\n            if [ -f \'/opt/DSMatrix/chrome-sandbox\' ]; then\n                chmod 0755 \'/opt/DSMatrix/chrome-sandbox\'\n            fi\n            apparmor_loaded=1'),
      true,
      'deb-after-install.sh must strip chrome-sandbox SUID only after AppArmor profile successfully loads',
    )
    assert.equal(
      debHookSrc.includes('if [ "$apparmor_loaded" -eq 0 ] && [ -f \'/opt/DSMatrix/chrome-sandbox\' ]; then\n    chown root:root \'/opt/DSMatrix/chrome-sandbox\'\n    chmod 4755 \'/opt/DSMatrix/chrome-sandbox\''),
      true,
      'deb-after-install.sh must restore root:root 4755 SUID fallback when AppArmor profile is not loaded',
    )
    const linesBeforeParser = debHookSrc.split('apparmor_parser --replace')[0] ?? ''
    assert.equal(linesBeforeParser.includes('chmod 0755'), false, 'deb-after-install.sh must not unconditionally chmod 0755 chrome-sandbox')

    const updaterHelpers = await bundleAndImport('src/pro/updater/index.ts', 'updater-a4-helpers', {
      external: [],
      plugins: [{
        name: 'electron-stub-a4',
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub-a4' }))
          buildCtx.onLoad({ filter: /.*/, namespace: 'electron-stub-a4' }, () => ({
            contents: 'export const app = { quit() {} }; export const dialog = { async showMessageBox() { return { response: 1 } } }; export const net = {}; export const shell = { showItemInFolder() {}, async openExternal() {}, async openPath() { return "" } };',
            loader: 'js',
          }))
        },
      }],
    })
    assert.equal(updaterHelpers.checkMacTargetWritable('/Volumes/DSMatrix/DSMatrix.app/Contents/MacOS/DSMatrix').ok, false)
    assert.equal(updaterHelpers.checkMacTargetWritable('/usr/local/bin/dsmatrix').ok, false)
    const writableAppExec = join(scratch, 'writable-apps', 'DSMatrix.app', 'Contents', 'MacOS', 'DSMatrix')
    mkdirSync(dirname(writableAppExec), { recursive: true })
    assert.equal(updaterHelpers.checkMacTargetWritable(writableAppExec).ok, true)

    const pendingDir = join(scratch, 'pending-updates')
    mkdirSync(pendingDir, { recursive: true })
    const installerPath = join(pendingDir, 'dsmatrix-2.2.0-win-x64.exe')
    writeFileSync(installerPath, 'fake-installer')
    updaterHelpers.writePendingInstall(pendingDir, {
      targetVersion: '2.2.0',
      fromVersion: '2.1.3',
      installerFile: installerPath,
      fileName: 'dsmatrix-2.2.0-win-x64.exe',
      startedAt: 1_700_000_000_000,
    })
    assert.equal(updaterHelpers.evaluatePendingInstall({
      downloadDir: pendingDir,
      currentVersion: '2.1.3',
      now: 1_700_000_060_000,
    }).kind, 'stuck', 'old version relaunch with existing installer reports stuck pending install')
    assert.equal(updaterHelpers.evaluatePendingInstall({
      downloadDir: pendingDir,
      currentVersion: '2.2.0',
      now: 1_700_000_060_000,
    }).kind, 'cleared', 'upgraded version clears pending-install.json')
    assert.equal(existsSync(join(pendingDir, updaterHelpers.PENDING_INSTALL_FILENAME)), false)

    // Path traversal or expired record must be silently cleared.
    updaterHelpers.writePendingInstall(pendingDir, {
      targetVersion: '2.2.0',
      fromVersion: '2.1.3',
      installerFile: join(scratch, 'outside.exe'),
      fileName: 'outside.exe',
      startedAt: 1_700_000_000_000,
    })
    const traversalEval = updaterHelpers.evaluatePendingInstall({
      downloadDir: pendingDir,
      currentVersion: '2.1.3',
      now: 1_700_000_060_000,
    })
    assert.equal(traversalEval.kind, 'cleared')
    assert.equal(traversalEval.reason, 'missing-installer')

    const personalOverlayYaml = readFileSync(join(ROOT_DIR, 'src', 'pro', 'pro-overlay.patch.yml'), 'utf8')
    for (const id of [
      'remote-config', 'desktop-product-telemetry', 'product-analytics',
      'otel', 'session-telemetry-otel', 'session-log-deepseek', 'command-feedback',
      'message-feedback', 'ui-message-feedback', 'ui-settings-session-log',
    ]) {
      assert.ok(personalOverlayYaml.includes(`id: ${id}`), `pro-overlay.patch.yml must disable ${id}`)
    }
    assert.equal(personalOverlayYaml.includes('id: deepseek-chat-import'), false, 'personal overlay must keep deepseek-chat-import enabled')
    assert.equal(personalOverlayYaml.includes('id: remote-connection'), false, 'personal overlay must keep remote-connection enabled')
    const extSrc = [
      readFileSync(join(ROOT_DIR, 'src', 'pro', 'extension.ts'), 'utf8'),
      readFileSync(join(ROOT_DIR, 'src', 'pro', 'host-launch.ts'), 'utf8'),
      readFileSync(join(ROOT_DIR, 'src', 'pro', 'shell-dialogs.ts'), 'utf8'),
    ].join('\n')
    assert.ok(extSrc.includes("DSH_TELEMETRY_DISABLED: '1'"), 'extension.ts must inject DSH_TELEMETRY_DISABLED=1')

    // Batch B2: verify extracted streaming host-output redactor (>16KB newline-free & chunk-split tokens).
    const redactorMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'host-output-redactor.ts')).href)
    for (const prefix of ['?token=', '&token=', 'https://example.test/callback?token=', 'https://example.test/callback?state=abc&token=']) {
      const secret = 'leak-sentinel-' + 's'.repeat(20_000) + '-end'
      const redactor = redactorMod.createHostOutputRedactor()
      const line = prefix + secret
      const out = redactor.write(line.slice(0, 4096)) + redactor.write(line.slice(4096)) + redactor.end()
      assert.equal(out, prefix + '[redacted]')
      assert.equal(out.includes('leak-sentinel'), false)
    }
    const splitSecret = 'chunk-split-secret'
    const splitLine = 'https://example.test/cb?state=abc&token=' + splitSecret + '\n'
    for (let cut = 1; cut < splitLine.length; cut += 1) {
      const redactor = redactorMod.createHostOutputRedactor()
      const out = redactor.write(splitLine.slice(0, cut)) + redactor.write(splitLine.slice(cut)) + redactor.end()
      assert.equal(out, 'https://example.test/cb?state=abc&token=[redacted]\n', `chunk split at ${cut}`)
    }
    const emptyTokenRedactor = redactorMod.createHostOutputRedactor()
    assert.equal(emptyTokenRedactor.write('?token=&next=1') + emptyTokenRedactor.end(), '?token=&next=1')
    const anchorRedactor = redactorMod.createHostOutputRedactor()
    assert.equal(anchorRedactor.write('foo?t') + anchorRedactor.write('ext=1') + anchorRedactor.end(), 'foo?text=1')

    // Hardening regressions: non-localhost file:// rejection, non-64-hex HMAC key rejection, and watch-loop isRetired exit
    const ipcValMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'ipc-validation.ts')).href)
    assert.equal(
      ipcValMod.isAllowedModalNavigationUrl('file://evil.example/tmp/onboarding.html', 'file:///tmp/onboarding.html'),
      false,
      'non-localhost file:// host must be rejected by normalizeModalRouteUrl',
    )
    assert.equal(
      ipcValMod.isAllowedModalNavigationUrl('file://localhost/tmp/onboarding.html', 'file:///tmp/onboarding.html'),
      true,
      'file://localhost/ must normalize cleanly',
    )

    const guardMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'enterprise', 'plugin-manager-guard.ts')).href)
    const badKeyPolicyPath = join(scratch, 'bad-key-policy.json')
    writeFileSync(badKeyPolicyPath, JSON.stringify({ available: true, blocked: [], required: [], lockedIds: [], hmac: 'a'.repeat(64) }))
    const prevPolicyEnv = process.env[guardMod.DESKTOP_PLUGIN_POLICY_ENV]
    const prevKeyEnv = process.env[guardMod.DESKTOP_PLUGIN_POLICY_KEY_ENV]
    try {
      process.env[guardMod.DESKTOP_PLUGIN_POLICY_ENV] = badKeyPolicyPath
      process.env[guardMod.DESKTOP_PLUGIN_POLICY_KEY_ENV] = 'not-64-hex-key'
      const badPolicy = guardMod.readDesktopPluginPolicy({ policy: { available: false, blocked: new Set(), required: new Set(), lockedIds: new Set() } })
      assert.equal(badPolicy?.available, false, 'non-64-hex HMAC key must fail-closed')
    } finally {
      if (prevPolicyEnv === undefined) Reflect.deleteProperty(process.env, guardMod.DESKTOP_PLUGIN_POLICY_ENV)
      else process.env[guardMod.DESKTOP_PLUGIN_POLICY_ENV] = prevPolicyEnv
      if (prevKeyEnv === undefined) Reflect.deleteProperty(process.env, guardMod.DESKTOP_PLUGIN_POLICY_KEY_ENV)
      else process.env[guardMod.DESKTOP_PLUGIN_POLICY_KEY_ENV] = prevKeyEnv
    }

    const watchMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'enterprise', 'watch-loop.ts')).href)
    let watchCalls = 0
    const retiredRunner = watchMod.createWatchLoopRunner({
      isStopped: () => false,
      isRetired: () => true,
      getServerSession: () => ({ isSignedIn: () => true, watch: async () => { watchCalls += 1; return { changed: false } } }),
      getCachedRevision: () => 1,
      isOffline: () => false,
      hasUsableServerCache: () => true,
      triggerMissingSession: async () => {},
      onBackOnline: () => {},
      onWentOffline: () => {},
      onChecked: () => {},
      uploadDenials: async () => {},
    })
    await retiredRunner.run(async () => 'unchanged', async () => {})
    assert.equal(watchCalls, 0, 'watch loop must exit immediately when isRetired() is true')

    // Batch B2: verify main-process createBrandTitleGuard tracks per-window lastAppliedBrandName independently.
    const ipcMod = await bundleAndImport('src/pro/ipc-handlers.ts', 'ipc-handlers-brand-guard', {
      external: [],
      plugins: [{
        name: 'electron-stub-b2',
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub-b2' }))
          buildCtx.onLoad({ filter: /.*/, namespace: 'electron-stub-b2' }, () => ({
            contents: 'export const app = { getAppPath() { return "" } }; export const ipcMain = { handle() {}, on() {} }; export const shell = { showItemInFolder() {} };',
            loader: 'js',
          }))
        },
      }],
    })
    const { rewriteBrandTitle } = await import(pathToFileURL(join(ROOT_DIR, 'src', 'workbench-plugin', 'client', 'shared', 'brand-title.ts')).href)
    let activeBrand = 'Acme AI'
    const guard = ipcMod.createBrandTitleGuard({
      applyBrandTitle: (raw, prevBrand) => {
        const res = rewriteBrandTitle(raw, activeBrand, prevBrand)
        return { title: res.title, matched: res.matched, brandName: activeBrand }
      },
    })
    const winEmitter = new EventEmitter()
    const wcEmitter = new EventEmitter()
    let winTitle = '工作区 — DSH 本地构建'
    const fakeWin = {
      isDestroyed: () => false,
      getTitle: () => winTitle,
      setTitle: (t) => { winTitle = t },
      on: (ev, fn) => winEmitter.on(ev, fn),
      once: (ev, fn) => winEmitter.once(ev, fn),
      off: (ev, fn) => winEmitter.off(ev, fn),
      webContents: { on: (ev, fn) => wcEmitter.on(ev, fn), off: (ev, fn) => wcEmitter.off(ev, fn) },
    }
    const winEmitter2 = new EventEmitter()
    const wcEmitter2 = new EventEmitter()
    let winTitle2 = '工作区 2 — DeepSeek Harness'
    const fakeWin2 = {
      isDestroyed: () => false,
      getTitle: () => winTitle2,
      setTitle: (t) => { winTitle2 = t },
      on: (ev, fn) => winEmitter2.on(ev, fn),
      once: (ev, fn) => winEmitter2.once(ev, fn),
      off: (ev, fn) => winEmitter2.off(ev, fn),
      webContents: { on: (ev, fn) => wcEmitter2.on(ev, fn), off: (ev, fn) => wcEmitter2.off(ev, fn) },
    }
    guard.attach(fakeWin)
    guard.attach(fakeWin2)
    assert.equal(winTitle, '工作区 — Acme AI')
    assert.equal(winTitle2, '工作区 2 — Acme AI')
    let prevented = false
    winEmitter.emit('page-title-updated', { preventDefault: () => { prevented = true } }, 'DeepSeek Harness')
    assert.equal(prevented, true)
    assert.equal(winTitle, 'Acme AI')
    activeBrand = 'DeepSeek Harness Enterprise'
    guard.refreshAll()
    assert.equal(winTitle, 'DeepSeek Harness Enterprise')
    assert.equal(winTitle2, '工作区 2 — DeepSeek Harness Enterprise')
    winEmitter.emit('closed')
    winEmitter2.emit('closed')
    assert.equal(winEmitter.listenerCount('page-title-updated'), 0)

    // M2-1, M2-5, M2-7: shell page inline JSON XSS escape, strict CSP with matching SHA-256 script hashes, manual install re-enable
    const xssPayload = 'https://evil.example/</script><script>alert(1)</script>&\u2028\u2029'
    const xssEnterpriseHtml = shellMod.renderEnterpriseLoginHtml({
      chinese: true,
      dark: false,
      lockedServer: true,
      serverUrl: xssPayload,
    })
    const scriptMatches = [...xssEnterpriseHtml.matchAll(/<script>([\s\S]*?)<\/script>/gu)]
    assert.equal(scriptMatches.length, 1, 'M2-1: enterprise login page must contain exactly one <script> tag even with </script> payload')
    assert.equal(xssEnterpriseHtml.includes('</script><script>alert(1)'), false, 'M2-1: unescaped </script> must not appear in HTML')
    assert.ok(shellMod.safeInlineJson(xssPayload).includes('\\u003c/script\\u003e'))

    const allShellPages = [
      { name: 'onboarding', html: shellMod.renderOnboardingHtml({ chinese: true, dark: false }), hasScript: true },
      { name: 'error', html: shellMod.renderErrorHtml({ chinese: false, dark: true, message: 'boom' }), hasScript: true },
      { name: 'enterprise', html: xssEnterpriseHtml, hasScript: true },
      {
        name: 'update',
        html: shellMod.renderUpdateDialogHtml({
          chinese: true,
          dark: false,
          currentVersion: '2.0.0',
          availableVersion: '2.1.0',
          phase: 'restartRequired',
          manualInstallReason: 'linux',
        }),
        hasScript: true,
      },
      {
        name: 'splash',
        html: shellMod.renderBootSplashHtml({ chinese: true, dark: false, brandName: 'DSMatrix', version: '2.1.0' }),
        hasScript: false,
      },
    ]
    for (const page of allShellPages) {
      const csp = shellMod.extractShellPageCsp(page.html)
      assert.ok(typeof csp === 'string' && csp.includes("default-src 'none'"), `M2-7: ${page.name} must declare strict CSP meta`)
      if (page.hasScript) {
        const scriptBody = /<script>([\s\S]*?)<\/script>/u.exec(page.html)?.[1]
        assert.ok(scriptBody !== undefined, `${page.name} should include inline script`)
        const expectedDigest = createHash('sha256').update(scriptBody, 'utf8').digest('base64')
        assert.ok(csp.includes(`'sha256-${expectedDigest}'`), `M2-7: ${page.name} CSP script-src hash must match inline script`)
      } else {
        assert.equal(csp, "default-src 'none'; style-src 'unsafe-inline'", 'M2-7: boot splash CSP forbids scripts')
      }
    }
    const manualUpdateHtml = allShellPages.find(p => p.name === 'update').html
    assert.ok(manualUpdateHtml.includes('.finally(') && manualUpdateHtml.includes('installBtn.disabled = false'), 'M2-5: manual install button must re-enable after invoke')

    // M2-3 & M2-2: pure Node atomic-file writeAtomicFile & safe symlink/junction removal
    const atomicMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'atomic-file.ts')).href)
    const atomicDir = join(scratch, 'atomic-file-test')
    mkdirSync(atomicDir, { recursive: true })
    const atomicTarget = join(atomicDir, 'config.json')
    atomicMod.writeAtomicFile(atomicTarget, '{"v":1}\n')
    assert.equal(readFileSync(atomicTarget, 'utf8'), '{"v":1}\n')
    atomicMod.writeAtomicFile(atomicTarget, '{"v":2}\n')
    assert.equal(readFileSync(atomicTarget, 'utf8'), '{"v":2}\n')
    assert.deepEqual(readdirSync(atomicDir), ['config.json'], 'M2-3: writeAtomicFile must leave no stray temp or backup files')
    const dirCollision = join(atomicDir, 'existing-dir')
    mkdirSync(dirCollision, { recursive: true })
    writeFileSync(join(dirCollision, 'keep.txt'), 'safe')
    assert.throws(() => atomicMod.writeAtomicFile(dirCollision, 'cannot-overwrite-dir'))
    assert.equal(readFileSync(join(dirCollision, 'keep.txt'), 'utf8'), 'safe', 'M2-3: failed writeAtomicFile must never remove existing target')

    const linkTargetDir = join(atomicDir, 'real-target-dir')
    mkdirSync(linkTargetDir, { recursive: true })
    writeFileSync(join(linkTargetDir, 'stay.txt'), 'intact')
    const testLink1 = join(atomicDir, 'link-sync')
    const testLink2 = join(atomicDir, 'link-async')
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(linkTargetDir, testLink1, dirLinkType)
    symlinkSync(linkTargetDir, testLink2, dirLinkType)
    atomicMod.removeSymlinkOnlySync(linkTargetDir)
    assert.equal(existsSync(join(linkTargetDir, 'stay.txt')), true, 'removeSymlinkOnlySync must never delete a real directory')
    atomicMod.removeSymlinkOnlySync(testLink1)
    assert.equal(lstatSync(testLink1, { throwIfNoEntry: false }), undefined, 'removeSymlinkOnlySync removes symlink/junction')
    await atomicMod.removeSymlinkOnly(testLink2)
    assert.equal(lstatSync(testLink2, { throwIfNoEntry: false }), undefined, 'removeSymlinkOnly removes symlink/junction asynchronously')
    assert.equal(existsSync(join(linkTargetDir, 'stay.txt')), true, 'link removal preserves target directory contents')

    // M2-8: macOS keychain denial escalates to restartRequired: true on second consecutive denial
    const doubleDenyCodec = secretCodecMod.createPlatformSecretCodecManager({
      platform: 'darwin',
      isEncryptionAvailable: () => false,
      encryptString: (plain) => Buffer.from(plain),
      decryptString: (buf) => buf.toString(),
      applicationName: 'DSMatrix',
      chinese: () => false,
      confirmAuthorization: async () => 1,
      openKeychain: () => ({
        silently: (fn) => fn(),
        needsAuthorization: () => false,
      }),
    })
    await assert.rejects(
      () => Promise.resolve(doubleDenyCodec()),
      (error) => error instanceof secretCodecMod.MacKeychainAccessError && error.restartRequired === false,
      'M2-8: first keychain denial allows in-process retry',
    )
    await assert.rejects(
      () => Promise.resolve(doubleDenyCodec()),
      (error) => error instanceof secretCodecMod.MacKeychainAccessError && error.restartRequired === true,
      'M2-8: second consecutive denial must escalate to restartRequired: true',
    )

    // M2-9, M2-10, M2-12: host-overlays assembly, tracker restart detection, packaged guard path resolution, extension wiring
    const overlaysMod = await import(pathToFileURL(join(ROOT_DIR, 'src', 'pro', 'host-overlays.ts')).href)
    const { writeLocalSecurityGuardrails } = await import(pathToFileURL(join(ROOT_DIR, 'src', 'workbench-plugin', 'host', 'security', 'policy-store.ts')).href)
    const overlayHome = join(scratch, 'overlay-test')
    const overlayDsh = join(overlayHome, 'dsh')
    const overlayProfile = join(overlayDsh, 'profiles', 'desktop')
    mkdirSync(overlayProfile, { recursive: true })
    const overlayBaseInput = {
      clientHome: overlayHome,
      dshHome: overlayDsh,
      profileDir: overlayProfile,
      enterpriseActive: false,
      requiredPluginNames: [],
      lockedOverlayPath: join(overlayHome, 'enterprise', 'enterprise-locked.patch.yml'),
      workbenchPluginEntry: '/fake/workbench.mjs',
    }
    const overlayTracker = new overlaysMod.HostOverlayTracker()
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: false, protectEnvFiles: false, promptRemotePlaintextHttp: false })
    const ov1 = overlaysMod.assembleHostOverlays(overlayBaseInput)
    overlayTracker.recordLaunched(ov1.contentHash)
    assert.equal(overlayTracker.needsRestart(ov1.contentHash), false)
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: true })
    const ov2 = overlaysMod.assembleHostOverlays(overlayBaseInput)
    assert.equal(overlayTracker.needsRestart(ov2.contentHash), true, 'M2-10: toggling protectSensitiveRead must change overlay hash and require restart')
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: false, protectEnvFiles: true })
    const ov2Env = overlaysMod.assembleHostOverlays(overlayBaseInput)
    assert.equal(overlayTracker.needsRestart(ov2Env.contentHash), true, 'toggling protectEnvFiles alone must change overlay hash and require restart')
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: false, protectEnvFiles: false })
    const ov3 = overlaysMod.assembleHostOverlays(overlayBaseInput)
    assert.equal(overlayTracker.needsRestart(ov3.contentHash), false, 'M2-10: toggling back restores original overlay hash')

    // BUG-3: syncDesktopPluginsOverlay leaves desktop-runtime-network.patch.yml untouched and removes empty plugins overlay
    const netOverlayPath = join(overlayHome, 'desktop-runtime-network.patch.yml')
    const pluginsOverlayPath = join(overlayHome, 'desktop-plugins-overlay.patch.yml')
    writeFileSync(netOverlayPath, '# user-updated-registry\n- id: plugin-manager\n')
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: true })
    overlaysMod.syncDesktopPluginsOverlay({
      clientHome: overlayHome,
      dshHome: overlayDsh,
      profileDir: overlayProfile,
      enterpriseActive: false,
      requiredPluginNames: [],
      workbenchPluginEntry: '/fake/workbench.mjs',
    })
    assert.equal(readFileSync(netOverlayPath, 'utf8'), '# user-updated-registry\n- id: plugin-manager\n', 'BUG-3: syncDesktopPluginsOverlay must not overwrite desktop-runtime-network.patch.yml')
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: false, protectEnvFiles: false, promptRemotePlaintextHttp: false })
    const emptyOverlayPath = overlaysMod.syncDesktopPluginsOverlay({
      clientHome: overlayHome,
      dshHome: overlayDsh,
      profileDir: overlayProfile,
      enterpriseActive: false,
      requiredPluginNames: [],
    })
    assert.equal(emptyOverlayPath, undefined, 'BUG-3: empty plugins overlay returns undefined')
    assert.equal(existsSync(pluginsOverlayPath), false, 'BUG-3: empty plugins overlay removes stale file')

    // SUG-3: removeSymlinkOnly must propagate non-ENOENT lstat errors (e.g. ENOTDIR)
    const notDirBase = join(overlayHome, 'not-a-dir')
    writeFileSync(notDirBase, 'file')
    if (process.platform !== 'win32') {
      await assert.rejects(
        () => atomicMod.removeSymlinkOnly(join(notDirBase, 'child')),
        (err) => err?.code === 'ENOTDIR',
        'SUG-3: POSIX must rethrow ENOTDIR from lstat',
      )
    } else {
      await atomicMod.removeSymlinkOnly(join(overlayHome, 'missing-symlink'))
    }

    // BUG-1, NIT-6, BUG-5: tar PAX multibyte offset, strict pax size, zip64 offset bounds, symlink deflate cap
    const makeTarHeader = (name, typeFlag, size) => {
      const h = Buffer.alloc(512)
      Buffer.from(name, 'utf8').copy(h, 0)
      Buffer.from('0000755\0', 'ascii').copy(h, 100)
      Buffer.from('0000000\0', 'ascii').copy(h, 108)
      Buffer.from('0000000\0', 'ascii').copy(h, 116)
      Buffer.from(size.toString(8).padStart(11, '0') + '\0', 'ascii').copy(h, 124)
      Buffer.from('00000000000\0', 'ascii').copy(h, 136)
      h.fill(0x20, 148, 156)
      h[156] = typeFlag.charCodeAt(0)
      Buffer.from('ustar\0', 'ascii').copy(h, 257)
      Buffer.from('00', 'ascii').copy(h, 263)
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += h[i]
      Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(h, 148)
      return h
    }
    const padTarBlock = (buf) => {
      const rem = buf.length % 512
      return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)])
    }
    const makePaxRecord = (key, val) => {
      const body = Buffer.from(` ${key}=${val}\n`, 'utf8')
      let len = body.length + String(body.length).length
      while (String(len).length + body.length !== len) len = String(len).length + body.length
      return Buffer.concat([Buffer.from(String(len), 'ascii'), body])
    }
    const installArchiveForCheck = async (archiveBuf, ext) => {
      const sha = createHash('sha256').update(archiveBuf).digest('hex')
      await runtimeMod.installEnterpriseCustomRuntime({
        clientHome: join(scratch, `archive-check-${sha.slice(0, 8)}`),
        version: '1.0.0',
        url: `https://example.invalid/runtime.${ext}`,
        sha256: sha,
        fetchFn: async () => new Response(archiveBuf, { status: 200 }),
      })
    }

    const paxEscapePayload = Buffer.concat([
      makePaxRecord('path', '中文目录/链接'),
      makePaxRecord('linkpath', '../../escape'),
    ])
    const paxEscapeTarGz = gzipSync(Buffer.concat([
      makeTarHeader('PaxHeaders/link', 'x', paxEscapePayload.length),
      padTarBlock(paxEscapePayload),
      makeTarHeader('link', '2', 0),
      Buffer.alloc(1024),
    ]))
    await assert.rejects(
      () => installArchiveForCheck(paxEscapeTarGz, 'tar.gz'),
      /escapes staging directory/i,
      'BUG-1: multibyte PAX record must not shift subsequent linkpath offset',
    )

    const badPaxSizePayload = makePaxRecord('size', '100abc')
    const badPaxSizeTarGz = gzipSync(Buffer.concat([
      makeTarHeader('PaxHeaders/file', 'x', badPaxSizePayload.length),
      padTarBlock(badPaxSizePayload),
      makeTarHeader('file.txt', '0', 0),
      Buffer.alloc(1024),
    ]))
    await assert.rejects(
      () => installArchiveForCheck(badPaxSizeTarGz, 'tar.gz'),
      /invalid pax entry size/i,
      'NIT-6: non-numeric PAX size must be rejected',
    )

    const badZip64 = Buffer.alloc(42)
    badZip64.writeUInt32LE(0x07064b50, 0) // ZIP64 EOCD locator
    badZip64.writeBigUInt64LE(BigInt(999_999), 8) // out-of-bounds offset
    badZip64.writeUInt32LE(0x06054b50, 20) // EOCD
    badZip64.writeUInt32LE(0xffffffff, 32)
    badZip64.writeUInt32LE(0xffffffff, 36)
    await assert.rejects(
      () => installArchiveForCheck(badZip64, 'zip'),
      /zip64 EOCD offset out of bounds/i,
      'BUG-5: out-of-bounds zip64EocdOffset must be rejected',
    )

    // High-compression DEFLATE symlink target (> 16 KiB uncompressed)
    const linkName = Buffer.from('sym', 'utf8')
    const bigTargetCompressed = deflateRawSync(Buffer.alloc(64 * 1024, 'a'))
    assert.ok(bigTargetCompressed.length <= 4096)
    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(8, 8)
    localHeader.writeUInt32LE(bigTargetCompressed.length, 18)
    localHeader.writeUInt32LE(64 * 1024, 22)
    localHeader.writeUInt16LE(linkName.length, 26)
    const cdEntry = Buffer.alloc(46)
    cdEntry.writeUInt32LE(0x02014b50, 0)
    cdEntry.writeUInt16LE(8, 10)
    cdEntry.writeUInt32LE(bigTargetCompressed.length, 20)
    cdEntry.writeUInt32LE(64 * 1024, 24)
    cdEntry.writeUInt16LE(linkName.length, 28)
    cdEntry.writeUInt32LE((0o120777 << 16) >>> 0, 38)
    cdEntry.writeUInt32LE(0, 42)
    const cdOffset = localHeader.length + linkName.length + bigTargetCompressed.length
    const cdSize = cdEntry.length + linkName.length
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(cdSize, 12)
    eocd.writeUInt32LE(cdOffset, 16)
    const zipBombSymlink = Buffer.concat([localHeader, linkName, bigTargetCompressed, cdEntry, linkName, eocd])
    await assert.rejects(
      () => installArchiveForCheck(zipBombSymlink, 'zip'),
      /output length|maxOutputLength|Cannot create a Buffer|ERR_BUFFER_TOO_LARGE/i,
      'BUG-5: inflateRawSync must enforce maxOutputLength for zip symlinks',
    )
    assert.equal(
      overlaysMod.resolvePluginManagerGuardPath(import.meta.url, join(scratch, 'nonexistent-resources'), true),
      undefined,
      'M2-9: packaged resolvePluginManagerGuardPath must only trust resourcesPath',
    )
    assert.ok(extSrc.includes("Reflect.deleteProperty(baseEnv, 'DSH_PRO_PLUGIN_MANAGER_GUARD')"), 'M2-9: extension must strip inherited guard env var when unavailable')
    assert.ok(extSrc.includes('brandName: () => resolveBrandName()'), 'M2-12: extension brandName hook must delegate to resolveBrandName()')
    assert.ok(extSrc.includes("app.off('open-url', openUrlListener)"), 'M2-12: extension dispose() must unbind open-url listener')
    assert.ok(extSrc.includes("'content-security-policy': csp"), 'M2-7: dsh-app://shell must emit matching CSP response header')

    // B-24: desktop-runner-bridge control-bridge single-flight/epoch close race & device-run poller stop synchronization
    let bridgeStartCalls = 0
    let bridgeCloseCalls = 0
    let resolveBridgeStart
    const runnerBridgeMod = await bundleAndImport('src/pro/desktop-runner-bridge.ts', 'desktop-runner-bridge-b24', {
      external: [],
      plugins: [{
        name: 'b24-stubs',
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'b24-electron' }))
          buildCtx.onLoad({ filter: /.*/, namespace: 'b24-electron' }, () => ({
            contents: 'export const app = { isPackaged: false, isReady() { return false } }; export const globalShortcut = { register() { return false }, unregister() {} };',
            loader: 'js',
          }))
          buildCtx.onResolve({ filter: /^@dsmatrix\/runner\/user-control-bridge$/ }, () => ({ path: 'ucb', namespace: 'b24-ucb' }))
          buildCtx.onLoad({ filter: /.*/, namespace: 'b24-ucb' }, () => ({
            contents: 'export function startUserControlBridge() { return globalThis.__b24StartBridge() }',
            loader: 'js',
          }))
          buildCtx.onResolve({ filter: /^@dsmatrix\/runner\/device-executor$/ }, () => ({ path: 'de', namespace: 'b24-de' }))
          buildCtx.onLoad({ filter: /.*/, namespace: 'b24-de' }, () => ({
            contents: 'export async function executeDeviceLeasedRun() { return { finalReason: "ok" } }',
            loader: 'js',
          }))
        },
      }],
    })
    globalThis.__b24StartBridge = () => {
      bridgeStartCalls += 1
      return new Promise((resolve) => {
        resolveBridgeStart = () => resolve({
          close: async () => { bridgeCloseCalls += 1 },
          hasHostSessionRunner: () => false,
          dispatchHostRun: async () => { throw new Error('unused') },
        })
      })
    }
    let releasePoll
    let pollStartedResolve
    const pollStarted = new Promise((resolve) => { pollStartedResolve = resolve })
    const bridge = runnerBridgeMod.createDesktopRunnerBridge({
      clientHome: join(scratch, 'b24-client'),
      state: { activeDshHome: undefined, activeRuntimeAnchor: '', resolvedSystemProxy: undefined, nodeModeRestartRequired: false },
      enterprise: () => ({
        active: () => true,
        source: { kind: 'server' },
        pollDeviceRun: async () => {
          pollStartedResolve()
          await new Promise((resolve) => { releasePoll = resolve })
          return { run: null, pollIntervalMs: 5000 }
        },
      }),
      loadSettings: () => ({ allowRemoteDispatch: true, computerNodeMode: false }),
      buildStatusSnapshot: () => ({}),
      broadcastStatus: () => {},
      applyCaEnvToTarget: () => {},
      getMainWindow: () => undefined,
    })
    try {
      const e1 = bridge.ensureControlBridge()
      const e2 = bridge.ensureControlBridge()
      assert.equal(bridgeStartCalls, 1, 'B-24: concurrent ensureControlBridge must share single in-flight start')
      const closing = bridge.closeControlBridge()
      resolveBridgeStart()
      await Promise.all([e1, e2, closing])
      assert.equal(bridgeCloseCalls, 1, 'B-24: closeControlBridge during startup must close resolved handle')
      assert.equal(bridge.getActiveControlBridge(), undefined, 'B-24: activeControlBridge remains undefined after raced close')

      bridge.syncDeviceRunPoller()
      await pollStarted
      let stop1Done = false
      let stop2Done = false
      const s1 = bridge.stopDeviceRunPoller().then(() => { stop1Done = true })
      const s2 = bridge.stopDeviceRunPoller().then(() => { stop2Done = true })
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(stop1Done || stop2Done, false, 'B-24: concurrent stopDeviceRunPoller callers must both wait for in-flight poll')
      releasePoll()
      await Promise.all([s1, s2])
      assert.equal(stop1Done && stop2Done, true, 'B-24: stopDeviceRunPoller resolves once in-flight poll exits')
    } finally {
      Reflect.deleteProperty(globalThis, '__b24StartBridge')
    }


    // C1 + C2: package-desktop env validation and patched upstream packageTarget skip-typecheck + pack concurrency behavior.
    const pkgDesktopMod = await import(pathToFileURL(join(ROOT_DIR, 'scripts', 'package-desktop.mjs')).href)
    assert.equal(pkgDesktopMod.resolvePackageDesktopCompiler({}), 'typescript6')
    assert.equal(pkgDesktopMod.resolvePackageDesktopCompiler({ DSH_TYPESCRIPT_COMPILER: '  ' }), 'typescript6')
    assert.equal(pkgDesktopMod.resolvePackageDesktopCompiler({ DSH_PACKAGE_SKIP_TYPECHECK: '1' }), 'typescript7')
    assert.equal(
      pkgDesktopMod.resolvePackageDesktopCompiler({ DSH_PACKAGE_SKIP_TYPECHECK: '1', DSH_TYPESCRIPT_COMPILER: '  ' }),
      'typescript7',
    )
    assert.equal(pkgDesktopMod.resolvePackageDesktopCompiler({ DSH_TYPESCRIPT_COMPILER: 'typescript7' }), 'typescript7')
    assert.equal(
      pkgDesktopMod.resolvePackageDesktopCompiler({ DSH_PACKAGE_SKIP_TYPECHECK: '1', DSH_TYPESCRIPT_COMPILER: 'typescript6' }),
      'typescript6',
    )
    assert.equal(pkgDesktopMod.resolvePackageDesktopCompiler({ DSH_TYPESCRIPT_COMPILER: 'tsrs' }), 'tsrs')
    assert.throws(() => pkgDesktopMod.resolvePackageDesktopCompiler({ DSH_TYPESCRIPT_COMPILER: 'tsc5' }), /invalid DSH_TYPESCRIPT_COMPILER/u)

    assert.equal(pkgDesktopMod.resolvePackageDesktopSkipTypecheck({}), false)
    assert.equal(pkgDesktopMod.resolvePackageDesktopSkipTypecheck({ DSH_PACKAGE_SKIP_TYPECHECK: '  ' }), false)
    assert.equal(pkgDesktopMod.resolvePackageDesktopSkipTypecheck({ DSH_PACKAGE_SKIP_TYPECHECK: '0' }), false)
    assert.equal(pkgDesktopMod.resolvePackageDesktopSkipTypecheck({ DSH_PACKAGE_SKIP_TYPECHECK: '1' }), true)
    assert.throws(() => pkgDesktopMod.resolvePackageDesktopSkipTypecheck({ DSH_PACKAGE_SKIP_TYPECHECK: 'true' }), /invalid DSH_PACKAGE_SKIP_TYPECHECK/u)

    const upstreamNodeModules = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'node_modules')
    const tsxCli = join(upstreamNodeModules, 'tsx', 'dist', 'cli.mjs')
    const packageTargetEntry = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop', 'scripts', 'package-target.ts')
    assert.equal(existsSync(packageTargetEntry), true, `missing upstream package-target.ts at ${packageTargetEntry}`)
    if (existsSync(upstreamNodeModules)) {
      assert.equal(existsSync(tsxCli), true, `missing upstream tsx CLI at ${tsxCli}`)
      const probePath = join(scratch, 'c1-package-target-probe.mts')
      writeFileSync(
        probePath,
        `import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const mod = await import(pathToFileURL(process.env.TARGET_SCRIPT!).href)
process.env.npm_execpath = 'fixture-pnpm.cjs'

async function runCase(
  argv: string[],
  env: Record<string, string>,
  hostPlatform: 'linux' | 'darwin' | 'win32' = 'linux',
  hostArch = 'x64',
) {
  const stages: string[] = []
  const run = {
    directory: 'fixture-dir',
    finish() {},
    async run(stage: string) {
      stages.push(stage)
      if (stage.startsWith('run release:pack --family vendor')) {
        throw new Error('STOP_BEFORE_FS_MUTATION')
      }
    },
  }
  const invocation = mod.parseDesktopPackageInvocation(argv, hostPlatform, hostArch)
  await assert.rejects(() => mod.packageTarget(invocation, env, run), /STOP_BEFORE_FS_MUTATION/u)
  return stages
}

const skipLocal = await runCase(['linux-x64', '--unsigned'], { DSH_PACKAGE_SKIP_TYPECHECK: '1' })
assert.equal(skipLocal[0], 'exec tsx scripts/build.ts --scope artifacts --profile local --stage-dsh-docs')
assert.ok(skipLocal.some((s) => s.startsWith('exec tsx apps/desktop/scripts/pack-local-packages.ts') && s.endsWith('--concurrency 4')))
assert.ok(skipLocal.some((s) => s.startsWith('run release:pack --family vendor') && s.endsWith('--concurrency 4')))

const skipOfficial = await runCase(['linux-x64', '--prepare-only'], { DSH_PACKAGE_SKIP_TYPECHECK: '1' })
assert.equal(skipOfficial[0], 'exec tsx scripts/build.ts --scope artifacts --profile official --stage-dsh-docs')
assert.ok(skipOfficial.some((s) => s.startsWith('run release:pack --family dsh') && s.endsWith('--concurrency 4')))

const fullLocal = await runCase(['linux-x64', '--unsigned'], { DSH_PACKAGE_SKIP_TYPECHECK: '0' })
assert.equal(fullLocal[0], 'run build --profile local')

const fullOfficial = await runCase(['linux-x64', '--prepare-only'], { DSH_PACKAGE_SKIP_TYPECHECK: '0' })
assert.equal(fullOfficial[0], 'run build:official')

// B1 regression guard: ambient process.env.DSH_PACKAGE_SKIP_TYPECHECK must not leak into an isolated environment.
process.env.DSH_PACKAGE_SKIP_TYPECHECK = '1'
const isolatedLocal = await runCase(['linux-x64', '--unsigned'], {})
assert.equal(isolatedLocal[0], 'run build --profile local')
delete process.env.DSH_PACKAGE_SKIP_TYPECHECK

// Explicit macOS pack concurrency override must not be overwritten by Linux ?? 4 fallback.
const macCustomConcurrency = await runCase(
  ['mac-arm64', '--prepare-only'],
  { DSH_DESKTOP_MACOS_PACK_CONCURRENCY: '2', DSH_PACKAGE_SKIP_TYPECHECK: '1' },
  'darwin',
  'arm64',
)
assert.equal(macCustomConcurrency[0], 'exec tsx scripts/build.ts --scope artifacts --profile official --stage-dsh-docs')
assert.ok(macCustomConcurrency.some((s) => s.startsWith('run release:pack --family dsh') && s.endsWith('--concurrency 2')))
assert.ok(macCustomConcurrency.some((s) => s.startsWith('run release:pack --family vendor') && s.endsWith('--concurrency 2')))

console.log('C1_PACKAGE_TARGET_PROBE_OK')
`,
        'utf8',
      )
      const probeRes = spawnSync(process.execPath, [tsxCli, probePath], {
        cwd: join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop'),
        env: { ...process.env, TARGET_SCRIPT: packageTargetEntry },
        encoding: 'utf8',
      })
      assert.equal(
        probeRes.status,
        0,
        `C1 package-target probe failed (${probeRes.error?.message ?? `status=${String(probeRes.status)}`}):\n${probeRes.stdout}\n${probeRes.stderr}`,
      )
      assert.match(probeRes.stdout, /C1_PACKAGE_TARGET_PROBE_OK/u)
    }

  Object.assign(ctx, { guardMod, linkName, updaterHelpers, watchMod })
}
