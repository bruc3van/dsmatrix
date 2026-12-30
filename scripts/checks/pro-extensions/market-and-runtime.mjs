import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT_DIR, scratch } from './harness.mjs'

export async function runMarketAndRuntimePhase(ctx) {
  const { bundledRuntime, clientHome, diagnosticsView, ipcValidationMod, marketMod, missingBundledState, runtimeMod, shellMod, updaterMod } = ctx
  const safeName = updaterMod.safeDownloadFileName('../../evil/app.dmg')
  assert.equal(safeName.includes('/') || safeName.includes('\\'), false)
  const macScript = updaterMod.buildMacInstallScript()
  assert.ok(macScript.includes('mv') && macScript.includes('previous.app'), 'macOS install script must support backup & rollback')
  assert.equal(updaterMod.isMandatoryUpdate({ minVersion: '0.15.0', disabled: false }, '0.14.0', '0.15.0'), true)
  assert.equal(updaterMod.isMandatoryUpdate({ minVersion: '0.14.0', disabled: false }, '0.14.0', '0.15.0'), false)

  // P0 hardening regression checks: IPC skill payload & modal sender validation
  const okSkill = ipcValidationMod.validateSkillSubmissionPayload({
    skillId: 'corp-skill_1',
    title: 'Corporate Skill',
    files: { 'SKILL.md': '# Hello' },
  })
  assert.equal(okSkill.ok, true)
  assert.equal(
    ipcValidationMod.validateSkillSubmissionPayload({
      skillId: '../bad',
      title: 'Bad',
      files: { 'SKILL.md': '# Bad' },
    }).ok,
    false,
  )
  assert.equal(
    ipcValidationMod.validateSkillSubmissionPayload({
      skillId: 'ok-skill',
      title: 'Traversal',
      files: { '../escape.txt': 'boom' },
    }).ok,
    false,
  )
  assert.equal(
    ipcValidationMod.validateSkillSubmissionPayload({
      skillId: 'ok-skill',
      title: 'Oversized Single File',
      files: { 'SKILL.md': '# Big\n' + 'A'.repeat(512 * 1024 + 64) },
    }).ok,
    false,
  )
  const expectedWc = { id: 1 }
  const expectedFrame = { url: 'file:///tmp/modal.html?x=1' }
  assert.equal(
    ipcValidationMod.isAllowedModalSender({
      sender: expectedWc,
      senderFrame: expectedFrame,
      expectedWebContents: expectedWc,
      expectedMainFrame: expectedFrame,
      allowedUrlPrefix: 'file:///tmp/modal.html',
    }),
    true,
  )
  const winDriveFrame = { url: 'file:///c:/Users/RUNNER%7E1/AppData/Local/Temp/onboarding.html#top' }
  assert.equal(
    ipcValidationMod.isAllowedModalSender({
      sender: expectedWc,
      senderFrame: winDriveFrame,
      expectedWebContents: expectedWc,
      expectedMainFrame: winDriveFrame,
      allowedUrlPrefix: 'file:///C:/Users/RUNNER~1/AppData/Local/Temp/onboarding.html',
    }),
    true,
  )
  const customSchemeFrame = { url: 'dsh-app://shell/pro/onboarding?lang=zh#start' }
  assert.equal(
    ipcValidationMod.isAllowedModalSender({
      sender: expectedWc,
      senderFrame: customSchemeFrame,
      expectedWebContents: expectedWc,
      expectedMainFrame: customSchemeFrame,
      allowedUrlPrefix: 'dsh-app://shell/pro/onboarding',
    }),
    true,
  )
  assert.equal(
    ipcValidationMod.isAllowedModalNavigationUrl(
      'dsh-app://shell/pro/onboarding-evil',
      'dsh-app://shell/pro/onboarding',
    ),
    false,
  )
  assert.equal(
    ipcValidationMod.isAllowedModalNavigationUrl(
      'file:///C:/Users/Temp/onboarding.html.evil',
      'file:///C:/Users/Temp/onboarding.html',
    ),
    false,
  )
  assert.equal(
    ipcValidationMod.isAllowedModalSender({
      sender: { id: 2 },
      senderFrame: expectedFrame,
      expectedWebContents: expectedWc,
      expectedMainFrame: expectedFrame,
      allowedUrlPrefix: 'file:///tmp/modal.html',
    }),
    false,
  )
  assert.equal(
    ipcValidationMod.isAllowedModalSender({
      sender: expectedWc,
      senderFrame: { url: 'https://evil.example/modal.html' },
      expectedWebContents: expectedWc,
      expectedMainFrame: expectedFrame,
      allowedUrlPrefix: 'file:///tmp/modal.html',
    }),
    false,
  )

  // P1 regression check: hasBuiltinPack reflects actual bundledReady
  const missingRuntimeDiag = runtimeMod.buildAgentRuntimeDiagnosticsView({
    state: missingBundledState,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
  })
  assert.equal(missingRuntimeDiag.hasBuiltinPack, false)
  assert.equal(diagnosticsView.hasBuiltinPack, true)

  // Blind-review regression check: stale custom-agent/active.json is ignored without matching policy pin
  const customRtDir = join(clientHome, 'runtimes', 'custom-agent', 'v1')
  mkdirSync(join(customRtDir, 'dependencies', 'python', 'bin'), { recursive: true })
  writeFileSync(join(customRtDir, 'dependencies', 'python', 'bin', 'python3'), '#!/bin/sh\n', 'utf8')
  writeFileSync(join(customRtDir, 'runtime.json'), JSON.stringify({ desktopVersion: '0.14.0', platform: 'darwin', arch: 'arm64', python: '3.12.16', pythonPackages: {} }), 'utf8')
  const pinSha = 'b'.repeat(64)
  writeFileSync(join(clientHome, 'runtimes', 'custom-agent', 'active.json'), JSON.stringify({ dir: customRtDir, version: '3.12.16-org', sha256: pinSha }), 'utf8')
  const unpinnedState = runtimeMod.resolveEffectiveAgentRuntime({
    clientHome,
    bundledPrimaryRuntime: bundledRuntime,
    platform: 'darwin',
  })
  assert.equal(unpinnedState.effectivePrimaryRuntime, bundledRuntime, 'unpinned/personal mode must ignore stale custom-agent runtime')
  const pinnedKey = runtimeMod.currentRuntimePlatformKey('darwin', 'arm64')
  assert.equal(pinnedKey, 'mac-arm64')
  const pinnedState = runtimeMod.resolveEffectiveAgentRuntime({
    clientHome,
    bundledPrimaryRuntime: bundledRuntime,
    platform: 'darwin',
    policy: { python: 'bundled', packages: { [pinnedKey]: { version: '3.12.16-org', url: 'https://example.com/rt.tgz', sha256: pinSha } } },
  })
  if (process.arch === 'arm64') {
    assert.equal(pinnedState.effectivePrimaryRuntime, customRtDir, 'matching policy pin must activate custom-agent runtime')
  }
  runtimeMod.clearCustomAgentRuntime(clientHome)
  assert.equal(existsSync(join(clientHome, 'runtimes', 'custom-agent')), false)

  // Blind-review regression check: custom runtime archive entry, zip URL detection & extracted symlink sanitization
  assert.equal(runtimeMod.isZipArchiveUrl('https://storage.corp.example/rt.zip?X-Amz-Signature=abc'), true)
  assert.equal(runtimeMod.isZipArchiveUrl('https://storage.corp.example/rt.ZIP#frag'), true)
  assert.equal(runtimeMod.isZipArchiveUrl('https://storage.corp.example/rt.tar.gz?token=1'), false)
  assert.doesNotThrow(() => runtimeMod.assertSafeArchiveEntries(['primary-runtime/runtime.json', 'primary-runtime/dependencies/python/bin/python3']))
  assert.throws(() => runtimeMod.assertSafeArchiveEntries(['../escape.txt']), /escapes/i)
  assert.throws(() => runtimeMod.assertSafeArchiveEntries(['/etc/passwd']), /absolute/i)
  assert.throws(() => runtimeMod.assertSafeArchiveEntries(['C:\\Windows\\evil.dll']), /absolute/i)
  assert.throws(() => runtimeMod.assertSafeArchiveEntries(['good\0bad']), /NUL/i)
  const safeTree = join(scratch, 'safe-tree')
  mkdirSync(join(safeTree, 'sub'), { recursive: true })
  writeFileSync(join(safeTree, 'sub', 'ok.txt'), 'ok', 'utf8')
  writeFileSync(join(safeTree, '..meta'), 'ok', 'utf8')
  if (process.platform !== 'win32') {
    symlinkSync('./ok.txt', join(safeTree, 'sub', 'internal-link'))
    symlinkSync('../..meta', join(safeTree, 'sub', 'dotdot-name-link'))
    assert.doesNotThrow(() => runtimeMod.assertSafeExtractedTree(safeTree))
    symlinkSync('/etc/hosts', join(safeTree, 'sub', 'escape-link'))
    assert.throws(() => runtimeMod.assertSafeExtractedTree(safeTree), /escapes/i)
  }

  // Regression check: update modal renders in-place progress element and restartRequired Close button
  const downloadingHtml = shellMod.renderUpdateDialogHtml({
    chinese: false,
    dark: true,
    currentVersion: '0.14.0',
    availableVersion: '0.15.0',
    phase: 'downloading',
    percent: 42,
    mandatory: true,
  })
  assert.ok(downloadingHtml.includes('id="progress-fill"'), 'downloading update modal must expose #progress-fill for in-place progress updates')
  const linuxManualHtml = shellMod.renderUpdateDialogHtml({
    chinese: false,
    dark: false,
    currentVersion: '0.14.0',
    availableVersion: '0.15.0',
    phase: 'restartRequired',
    mandatory: true,
  })
  assert.ok(linuxManualHtml.includes('id="later-btn"'), 'restartRequired update modal must keep Close button accessible even when mandatory')

  // Window policy matrix for shell modals.
  assert.deepEqual(
    shellMod.resolveShellModalWindowPolicy({ route: 'update', hasMainWindow: true, mandatoryUpdate: false }),
    { modal: false, attachParent: false, minimizable: true, maximizable: false },
  )
  assert.deepEqual(
    shellMod.resolveShellModalWindowPolicy({ route: 'update', hasMainWindow: true, mandatoryUpdate: true }),
    { modal: true, attachParent: true, minimizable: false, maximizable: false },
  )
  for (const route of ['enterprise', 'error', 'onboarding']) {
    assert.deepEqual(
      shellMod.resolveShellModalWindowPolicy({ route, hasMainWindow: true, mandatoryUpdate: false }),
      { modal: true, attachParent: true, minimizable: false, maximizable: false },
    )
    assert.deepEqual(
      shellMod.resolveShellModalWindowPolicy({ route, hasMainWindow: false, mandatoryUpdate: false }),
      { modal: false, attachParent: false, minimizable: true, maximizable: false },
    )
  }
  assert.deepEqual(
    shellMod.resolveShellModalWindowPolicy({ route: 'update', hasMainWindow: false, mandatoryUpdate: true }),
    { modal: false, attachParent: false, minimizable: true, maximizable: false },
  )

  // Optional vs mandatory update dialog copy and controls.
  const optAvailZh = shellMod.renderUpdateDialogHtml({ chinese: true, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'available', mandatory: false })
  assert.ok(optAvailZh.includes('下载更新') && optAvailZh.includes('id="later-btn"'))
  const optAvailEn = shellMod.renderUpdateDialogHtml({ chinese: false, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'available', mandatory: false })
  assert.ok(optAvailEn.includes('Download update') && optAvailEn.includes('id="later-btn"'))
  const optDownloadingZh = shellMod.renderUpdateDialogHtml({ chinese: true, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'downloading', percent: 35, mandatory: false })
  assert.ok(optDownloadingZh.includes('后台下载') && optDownloadingZh.includes('id="later-btn">后台下载</button>') && optDownloadingZh.includes('可关闭此窗口在后台继续下载'))
  const optDownloadingEn = shellMod.renderUpdateDialogHtml({ chinese: false, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'downloading', percent: 35, mandatory: false })
  assert.ok(optDownloadingEn.includes('Download in background') && optDownloadingEn.includes('id="later-btn">Download in background</button>'))
  const optDownloadedZh = shellMod.renderUpdateDialogHtml({ chinese: true, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'downloaded', mandatory: false })
  assert.ok(optDownloadedZh.includes('重启并安装') && optDownloadedZh.includes('稍后安装'))
  const optDownloadedEn = shellMod.renderUpdateDialogHtml({ chinese: false, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'downloaded', mandatory: false })
  assert.ok(optDownloadedEn.includes('Restart and install') && optDownloadedEn.includes('Install later'))
  const optInstallRetryZh = shellMod.renderUpdateDialogHtml({ chinese: true, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'error', failure: 'install', error: 'install failed', mandatory: false })
  assert.ok(optInstallRetryZh.includes('重试安装') && !optInstallRetryZh.includes('下载更新'))
  const optInstallRetryEn = shellMod.renderUpdateDialogHtml({ chinese: false, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'error', failure: 'install', error: 'install failed', mandatory: false })
  assert.ok(optInstallRetryEn.includes('Retry install') && !optInstallRetryEn.includes('Download update'))
  const mandAvailZh = shellMod.renderUpdateDialogHtml({ chinese: true, dark: false, currentVersion: '2.0.5', availableVersion: '2.0.6', phase: 'available', mandatory: true })
  assert.ok(mandAvailZh.includes('立即下载并安装') && !mandAvailZh.includes('id="later-btn"'))
  assert.equal(downloadingHtml.includes('id="later-btn"'), false, 'mandatory downloading update modal must hide #later-btn')

  // Tray/Dock update menu label helper.
  assert.equal(updaterMod.formatUpdateMenuLabel(true, undefined, 'idle'), '检查更新…')
  assert.equal(updaterMod.formatUpdateMenuLabel(false, undefined, 'idle'), 'Check for Updates…')
  assert.equal(updaterMod.formatUpdateMenuLabel(true, '2.0.6', 'available'), '更新到 v2.0.6')
  assert.equal(updaterMod.formatUpdateMenuLabel(false, '2.0.6', 'available'), 'Update to v2.0.6')
  assert.equal(updaterMod.formatUpdateMenuLabel(true, '2.0.6', 'downloading'), '正在下载更新…')
  assert.equal(updaterMod.formatUpdateMenuLabel(false, '2.0.6', 'downloading'), 'Downloading Update…')
  assert.equal(updaterMod.formatUpdateMenuLabel(true, '2.0.6', 'downloaded'), '重启以安装 v2.0.6')
  assert.equal(updaterMod.formatUpdateMenuLabel(false, '2.0.6', 'downloaded'), 'Restart to Install v2.0.6')
  assert.equal(updaterMod.formatUpdateMenuLabel(true, '2.0.6', 'installing'), '正在安装更新…')
  assert.equal(updaterMod.formatUpdateMenuLabel(false, '2.0.6', 'installing'), 'Installing Update…')
  assert.equal(updaterMod.formatUpdateMenuLabel(true, '2.0.6', 'restartRequired'), '查看已下载的安装包')
  assert.equal(updaterMod.formatUpdateMenuLabel(false, '2.0.6', 'restartRequired'), 'Show Downloaded Installer')

  const runtimeDir = join(scratch, 'dsh-runtime')
  const runtimeDshDir = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(runtimeDshDir, { recursive: true })
  const runtimeAnchor = join(runtimeDshDir, 'package.json')
  writeFileSync(runtimeAnchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.2' }), 'utf8')
  assert.equal(marketMod.compatibleMarketPeer('0.3.0-rc.5', '>=0.2.2-rc.1 <0.3.0'), true)
  assert.equal(marketMod.compatibleMarketPeer('0.4.0-rc.2', '>=0.2.2-rc.1 <0.5.0'), true)
  assert.equal(marketMod.compatibleMarketPeer('0.4.0-rc.2', '>=0.2.2-rc.1 <0.4.0'), true)

  const pluginFixtureDir = join(scratch, 'dsh-market-pro-src')
  mkdirSync(pluginFixtureDir, { recursive: true })
  writeFileSync(
    join(pluginFixtureDir, 'package.json'),
    JSON.stringify({ name: 'dsh-market-pro', version: '0.4.3', type: 'module', main: 'index.js', peerDependencies: { '@deepseek-ai/dsh': '>=0.2.2-rc.1 <0.4.0' } }),
    'utf8',
  )
  writeFileSync(join(pluginFixtureDir, 'index.js'), 'export const name = "dsh-market-pro";\n', 'utf8')

  const dshHome = join(scratch, 'dsh-home')
  const desktopProfile = join(dshHome, 'profiles', 'desktop')
  mkdirSync(desktopProfile, { recursive: true })
  writeFileSync(
    join(desktopProfile, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-desktop-runtime', version: '0.0.0', dsh: { profile: { bundles: [] } } }),
    'utf8',
  )
  const seated = marketMod.seatBundledMarketForDesktop({
    dshHome,
    profileName: 'desktop',
    pluginDir: pluginFixtureDir,
    runtimeAnchor,
  })
  assert.equal(seated.seated, true, seated.error ?? 'expected seated === true')
  const inspected = marketMod.inspectBundledMarketInstallation({ dshHome, profileName: 'desktop' })
  assert.equal(inspected.state, 'registered')
  assert.equal(inspected.owned, true)
  assert.equal(inspected.disabledInProfile, false)
  const desktopMarket = join(desktopProfile, 'node_modules', 'dsh-market-pro')
  const relativeOptions = { dshHome: relative(process.cwd(), dshHome), pluginDir: pluginFixtureDir, runtimeAnchor }
  rmSync(join(desktopMarket, 'index.js'))
  assert.equal(marketMod.inspectBundledMarketInstallation(relativeOptions).state, 'incomplete')
  assert.equal(marketMod.withdrawBundledPlugin(relativeOptions.dshHome), true)
  marketMod.clearBundledMarketUninstallRecord(relativeOptions.dshHome)
  assert.equal(marketMod.seatBundledMarketForDesktop(relativeOptions).owned, true)
  assert.equal((await import(pathToFileURL(join(desktopMarket, 'index.js')).href)).name, 'dsh-market-pro')
  const relocated = join(scratch, 'relocated')
  renameSync(dshHome, relocated)
  const moved = { ...relativeOptions, dshHome: relative(process.cwd(), relocated) }
  assert.equal(marketMod.seatBundledMarketForDesktop(moved).owned, true)
  assert.equal(marketMod.inspectBundledMarketInstallation(moved).state, 'registered')
  assert.equal(realpathSync(join(relocated, 'profiles', 'desktop', 'node_modules', 'dsh-market-pro')), realpathSync(join(relocated, 'profiles', 'desktop', '.dsmatrix-market')))
  renameSync(relocated, dshHome)
  assert.equal(marketMod.seatBundledMarketForDesktop(relativeOptions).owned, true)
  rmSync(desktopMarket, { recursive: true })
  assert.equal(marketMod.inspectBundledMarketInstallation({ dshHome }).state, 'missing')
  const restored = marketMod.seatBundledMarketForDesktop({ dshHome, pluginDir: pluginFixtureDir, runtimeAnchor })
  assert.equal(restored.seated, true)
  assert.equal(restored.added, false)
  assert.ok(existsSync(join(desktopMarket, 'index.js')))
  assert.equal(marketMod.withdrawBundledPlugin(dshHome), true)
  assert.equal(existsSync(desktopMarket), false)
  assert.equal(existsSync(join(desktopProfile, '.dsmatrix-market')), false)

  // Unmanaged .dsmatrix-market directory returns an error outcome instead of throwing or wiping existing files.
  marketMod.clearBundledMarketUninstallRecord(dshHome)
  const unmanagedCacheDir = join(desktopProfile, '.dsmatrix-market')
  mkdirSync(unmanagedCacheDir, { recursive: true })
  const sentinelFile = join(unmanagedCacheDir, 'keep.txt')
  writeFileSync(sentinelFile, 'user-data', 'utf8')
  const unmanagedOutcome = marketMod.seatBundledMarketForDesktop({ dshHome, pluginDir: pluginFixtureDir, runtimeAnchor })
  assert.equal(unmanagedOutcome.seated, false)
  assert.ok(typeof unmanagedOutcome.error === 'string' && unmanagedOutcome.error.includes('Unmanaged market directory'))
  assert.equal(readFileSync(sentinelFile, 'utf8'), 'user-data')
  rmSync(unmanagedCacheDir, { recursive: true, force: true })

  // Dangling owned link when disabled in profile reports consistent owned=true, uninstalled=false, disabledInProfile=true.
  const danglingReseated = marketMod.seatBundledMarketForDesktop({ dshHome, pluginDir: pluginFixtureDir, runtimeAnchor })
  assert.equal(danglingReseated.seated, true)
  const manifestBeforeDangling = JSON.parse(readFileSync(join(desktopProfile, 'package.json'), 'utf8'))
  manifestBeforeDangling.dsh.profile.bundles = []
  writeFileSync(join(desktopProfile, 'package.json'), `${JSON.stringify(manifestBeforeDangling, null, 2)}\n`, 'utf8')
  rmSync(desktopMarket, { recursive: true, force: true })
  rmSync(join(desktopProfile, '.dsmatrix-market'), { recursive: true, force: true })
  const tempLinkTarget = join(scratch, 'gone-target', '.dsmatrix-market')
  mkdirSync(tempLinkTarget, { recursive: true })
  symlinkSync(tempLinkTarget, desktopMarket, process.platform === 'win32' ? 'junction' : 'dir')
  rmSync(join(scratch, 'gone-target'), { recursive: true, force: true })
  mkdirSync(join(desktopProfile, '.dsmatrix-market'), { recursive: true })
  writeFileSync(join(desktopProfile, '.dsmatrix-market', '.dsmatrix-seat.json'), JSON.stringify({ owner: 'dsmatrix' }))
  const crossPlatformDangling = marketMod.inspectBundledMarketInstallation({ dshHome })
  assert.equal(crossPlatformDangling.state, 'missing')
  assert.equal(crossPlatformDangling.owned, true)
  assert.equal(crossPlatformDangling.uninstalled, false)
  assert.equal(crossPlatformDangling.disabledInProfile, true)
  assert.equal(marketMod.withdrawBundledPlugin(dshHome), true)
  assert.equal(existsSync(join(desktopProfile, '.dsmatrix-market')), false)

  if (process.platform === 'win32') {
    const flippedHome = dshHome[0] === dshHome[0].toLowerCase()
      ? dshHome[0].toUpperCase() + dshHome.slice(1)
      : dshHome[0].toLowerCase() + dshHome.slice(1)
    marketMod.clearBundledMarketUninstallRecord(dshHome)
    assert.equal(marketMod.seatBundledMarketForDesktop({ dshHome, pluginDir: pluginFixtureDir, runtimeAnchor }).seated, true)
    assert.equal(marketMod.inspectBundledMarketInstallation({ dshHome: flippedHome }).owned, true)
    assert.equal(marketMod.seatBundledMarketForDesktop({ dshHome: flippedHome, pluginDir: pluginFixtureDir, runtimeAnchor }).owned, true)
    assert.equal(marketMod.withdrawBundledPlugin(flippedHome), true)
    assert.equal(existsSync(join(desktopProfile, '.dsmatrix-market')), false)
  }
  const externalMarket = join(scratch, 'user-market')
  cpSync(pluginFixtureDir, externalMarket, { recursive: true })
  writeFileSync(join(externalMarket, '.dsmatrix-seat.json'), JSON.stringify({ owner: 'dsmatrix' }))
  symlinkSync(externalMarket, desktopMarket, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(marketMod.inspectBundledMarketInstallation({ dshHome }).owned, false)
  assert.equal(marketMod.withdrawBundledPlugin(dshHome), false)
  assert.ok(existsSync(join(desktopMarket, 'index.js')))

  // Simulate user disabling an installed market plugin in Plugins (removed from bundles, kept in dependencies).
  writeFileSync(
    join(desktopProfile, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh-desktop-runtime',
      version: '0.0.0',
      dependencies: { 'dsh-market-pro': '1.28.2' },
      dsh: { profile: { bundles: [] } },
    }),
    'utf8',
  )
  const disabledInspected = marketMod.inspectBundledMarketInstallation({ dshHome, profileName: 'desktop' })
  assert.equal(disabledInspected.state, 'unregistered')
  assert.equal(disabledInspected.disabledInProfile, true)
  assert.equal(disabledInspected.uninstalled, false)

  // User-installed market enabled in bundles must NOT be stripped when bundled market is withdrawn/disabled.
  writeFileSync(
    join(desktopProfile, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh-desktop-runtime',
      version: '0.0.0',
      dependencies: { 'dsh-market-pro': '1.28.2' },
      dsh: { profile: { bundles: ['dsh-market-pro'] } },
    }),
    'utf8',
  )
  assert.equal(marketMod.withdrawBundledPlugin(dshHome, 'desktop'), false)
  const afterWithdraw = JSON.parse(readFileSync(join(desktopProfile, 'package.json'), 'utf8'))
  assert.ok(afterWithdraw.dsh.profile.bundles.includes('dsh-market-pro'), 'withdrawBundledPlugin must not disable user-installed market')

  // Verify upstream PluginManager lists seated dsh-market-pro as installed/removable and uninstalls without pnpm remove.
  const pmHome = join(scratch, 'pm-bundled-home')
  const pmProfileDir = join(pmHome, 'profiles', 'desktop')
  const pmInstallAnchor = join(pmHome, 'installation-package.json')
  mkdirSync(pmProfileDir, { recursive: true })
  writeFileSync(pmInstallAnchor, JSON.stringify({ name: 'installation', dependencies: {} }), 'utf8')
  const pmSeatSrc = join(scratch, 'dsh-market-pro-pm-src')
  mkdirSync(pmSeatSrc, { recursive: true })
  writeFileSync(
    join(pmSeatSrc, 'package.json'),
    JSON.stringify({
      name: 'dsh-market-pro',
      version: '1.31.0',
      description: 'Market Pro',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      peerDependencies: { '@deepseek-ai/dsh': '>=0.2.2-rc.1 <0.4.0' },
    }),
    'utf8',
  )
  writeFileSync(join(pmSeatSrc, 'cordis.patch.yml'), '- id: market-pro-tab\n  name: ./plugin.mjs\n', 'utf8')
  writeFileSync(join(pmSeatSrc, 'plugin.mjs'), 'export function apply() {}\n', 'utf8')
  const pmCoreDir = join(pmHome, 'node_modules', 'core')
  mkdirSync(pmCoreDir, { recursive: true })
  writeFileSync(join(pmCoreDir, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }), 'utf8')
  writeFileSync(join(pmCoreDir, 'cordis.patch.yml'), '[]\n', 'utf8')
  writeFileSync(
    join(pmProfileDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-desktop-runtime', version: '0.0.0', dsh: { profile: { bundles: ['core'] } } }),
    'utf8',
  )
  writeFileSync(join(pmProfileDir, 'cordis.yml'), '[]\n', 'utf8')
  writeFileSync(join(pmProfileDir, 'pnpm-workspace.yaml'), 'packages: [.]\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  const pmMarket = join(pmProfileDir, 'node_modules', 'dsh-market-pro')
  cpSync(pmSeatSrc, pmMarket, { recursive: true })
  writeFileSync(join(pmMarket, '.dsmatrix-seat.json'), JSON.stringify({ owner: 'dsmatrix', version: '1.31.0' }))
  const pmSeatOutcome = marketMod.seatBundledMarketForDesktop({
    dshHome: pmHome,
    profileName: 'desktop',
    pluginDir: pmSeatSrc,
    runtimeAnchor,
  })
  assert.equal(pmSeatOutcome.seated, true, pmSeatOutcome.error ?? 'pm seat failed')
  assert.ok(lstatSync(pmMarket).isSymbolicLink(), 'migrate the previous same-version directory before pnpm runs')
  const [appBootMod, pmMod] = await Promise.all([
    import(pathToFileURL(join(ROOT_DIR, 'upstream', 'deepseek-harness', 'packages', 'boot', 'app-boot', 'lib', 'index.js')).href),
    import(pathToFileURL(join(ROOT_DIR, 'upstream', 'deepseek-harness', 'packages', 'boot', 'plugin-manager', 'lib', 'index.js')).href),
  ])
  const pmProfileCtx = {
    name: 'desktop',
    startedBundles: ['core'],
    dir: pmProfileDir,
    patchPath: join(pmProfileDir, 'cordis.patch.yml'),
    installAnchor: pmInstallAnchor,
    cwd: pmHome,
    home: pmHome,
    packageManager: process.env.DSMATRIX_TEST_PNPM
      ? { command: process.execPath, args: [process.env.DSMATRIX_TEST_PNPM] }
      : { command: 'pnpm' },
    overlayPaths: [],
    telemetryDisabledEnv: undefined,
  }
  const pmCtx = await appBootMod.boot('desktop', join(pmProfileDir, 'cordis.yml'), appBootMod.readProfilePatches('desktop', pmProfileCtx), (ctx) => {
    ctx.provide('appReady', { onReady: (listener) => { listener(); return () => {} } })
    ctx.provide('profileContext', pmProfileCtx)
    ctx.loader.builtins.manager = pmMod.default
  })
  try {
    await pmCtx.plugin(pmMod.default, {})
    const pmInstance = pmCtx.get('pluginManager')
    assert.ok(pmInstance, 'pluginManager service is registered')
    const listedSeated = await pmInstance.listBundles({ names: ['dsh-market-pro'] })
    assert.equal(listedSeated.length, 1)
    assert.equal(listedSeated[0].installed, true, 'bundled-seat dsh-market-pro must report installed=true')
    assert.equal(listedSeated[0].enabled, true)
    assert.equal(listedSeated[0].official, false)
    assert.equal(listedSeated[0].availability, 'profile')
    assert.equal(listedSeated[0].source, 'dsh-market-pro@1.31.0')
    assert.equal(listedSeated[0].removable, true)
    assert.equal(listedSeated[0].update, 'registry')

    const other = join(pmHome, 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'cordis.patch.yml'), '[]\n')
    for (const version of ['1.0.0', '1.0.1']) {
      writeFileSync(join(other, 'package.json'), JSON.stringify({
        name: 'other', version, dsh: { bundle: { patch: './cordis.patch.yml' } },
      }))
      const installed = await pmInstance.installBundle('file:./other', { enabled: false })
      assert.equal(installed.packageResult?.exitCode, 0, JSON.stringify(installed))
      assert.ok(existsSync(join(pmMarket, 'plugin.mjs')))
      const removed = await pmInstance.removeBundle('other')
      assert.equal(removed.packageResult?.exitCode, 0, JSON.stringify(removed))
      const [market] = await pmInstance.listBundles({ names: ['dsh-market-pro'] })
      assert.equal(market.installed, true)
      assert.equal(market.enabled, true)
      assert.equal(market.error, undefined)
      assert.equal(market.version, '1.31.0')
      assert.equal(appBootMod.resolveBundleDir('dsh', market.name, pmInstallAnchor, pmProfileDir), pmMarket)
    }

    await pmInstance.setBundleEnabled('dsh-market-pro', false)
    const disabledInspect = marketMod.inspectBundledMarketInstallation({ dshHome: pmHome, profileName: 'desktop' })
    assert.equal(disabledInspect.state, 'unregistered')
    assert.equal(disabledInspect.disabledInProfile, true, 'disabled bundled-seat reports disabledInProfile=true')
    assert.equal(disabledInspect.uninstalled, false, 'disabled bundled-seat must not report uninstalled=true')

    // Upgrading bundled-market version refreshes disabled seat copy without re-enabling it.
    writeFileSync(
      join(pmSeatSrc, 'package.json'),
      JSON.stringify({
        name: 'dsh-market-pro',
        version: '1.31.1',
        description: 'Market Pro',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        peerDependencies: { '@deepseek-ai/dsh': '>=0.2.2-rc.1 <0.4.0' },
      }),
      'utf8',
    )
    const upgradeDisabledOutcome = marketMod.seatBundledMarketForDesktop({
      dshHome: pmHome,
      profileName: 'desktop',
      pluginDir: pmSeatSrc,
      runtimeAnchor,
    })
    assert.equal(upgradeDisabledOutcome.seated, false)
    assert.equal(marketMod.inspectBundledMarketInstallation({ dshHome: pmHome, profileName: 'desktop' }).version, '1.31.1')

    const inspectDisabledRes = await pmInstance.inspect('dsh-market-pro@1.31.0')
    assert.deepEqual(inspectDisabledRes, { status: 'refused', problem: 'already-installed', reason: 'dsh-market-pro is already installed' })
    const installDisabledRes = await pmInstance.installBundle('dsh-market-pro@1.31.0')
    assert.equal(installDisabledRes.error?.code, 'already-installed')

    const listedDisabled = await pmInstance.listBundles({ names: ['dsh-market-pro'] })
    assert.equal(listedDisabled.length, 1)
    assert.equal(listedDisabled[0].installed, true, 'disabled bundled-seat dsh-market-pro stays visible in Installed list')
    assert.equal(listedDisabled[0].enabled, false)

    const removedRes = await pmInstance.removeBundle('dsh-market-pro')
    assert.equal(removedRes.changed, true, 'removing disabled bundled-seat reports changed=true')
    const listedRemoved = await pmInstance.listBundles({ names: ['dsh-market-pro'] })
    assert.deepEqual(listedRemoved, [], 'removeBundle removes bundled-seat directory without invoking pnpm remove')
    assert.equal(existsSync(join(pmProfileDir, 'node_modules', 'dsh-market-pro')), false)
    assert.equal(existsSync(join(pmProfileDir, '.dsmatrix-market')), false)
    assert.equal(existsSync(join(pmProfileDir, '.dsmatrix-market.json')), true, 'seed record remains so restart does not force-reinstall')
    const restarted = marketMod.seatBundledMarketForDesktop({ dshHome: pmHome, pluginDir: pmSeatSrc, runtimeAnchor })
    assert.equal(restarted.seated, false)
    assert.equal(existsSync(pmMarket), false)

    // Bundled-seat dsh-market-pro can list newer registry versions, roll back cleanly on tarball failure, and upgrade to a profile dependency.
    const pmUpHome = join(scratch, 'pm-bundled-update-home')
    const pmUpProfileDir = join(pmUpHome, 'profiles', 'desktop')
    mkdirSync(pmUpProfileDir, { recursive: true })
    writeFileSync(
      join(pmUpProfileDir, 'package.json'),
      JSON.stringify({ name: 'dsh-profile-desktop', private: true, dsh: { profile: { bundles: ['core'] } } }, null, 2),
      'utf8',
    )
    writeFileSync(join(pmUpProfileDir, 'cordis.yml'), '[]\n', 'utf8')
    writeFileSync(join(pmUpProfileDir, 'pnpm-workspace.yaml'), 'packages: [.]\nnodeLinker: hoisted\nautoInstallPeers: false\n')
    const pmUpSeatSrc = join(scratch, 'pm-up-seat-src')
    mkdirSync(pmUpSeatSrc, { recursive: true })
    writeFileSync(
      join(pmUpSeatSrc, 'package.json'),
      JSON.stringify({
        name: 'dsh-market-pro',
        version: '1.31.0',
        description: 'Market Pro',
        main: './plugin.mjs',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
        peerDependencies: { '@deepseek-ai/dsh': '>=0.2.2-rc.1 <0.4.0' },
      }),
      'utf8',
    )
    writeFileSync(join(pmUpSeatSrc, 'plugin.mjs'), 'export const name = "dsh-market-pro"; export function apply() {}\n', 'utf8')
    writeFileSync(join(pmUpSeatSrc, 'cordis.patch.yml'), '[]\n', 'utf8')
    const pmUpSeatOutcome = marketMod.seatBundledMarketForDesktop({
      dshHome: pmUpHome,
      profileName: 'desktop',
      pluginDir: pmUpSeatSrc,
      runtimeAnchor,
    })
    assert.equal(pmUpSeatOutcome.seated, true, pmUpSeatOutcome.error ?? 'pmUp seat failed')
    const pmUpMarket = join(pmUpProfileDir, 'node_modules', 'dsh-market-pro')
    assert.ok(lstatSync(pmUpMarket).isSymbolicLink())

    // Build a real npm tarball for dsh-market-pro@9.99.0 served by a local HTTP registry stub.
    const tarStage = join(scratch, 'pm-up-tar-stage')
    const tarPkgDir = join(tarStage, 'package')
    mkdirSync(tarPkgDir, { recursive: true })
    const newerManifest = {
      name: 'dsh-market-pro',
      version: '9.99.0',
      description: 'Market Pro Updated',
      main: './plugin.mjs',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      peerDependencies: { '@deepseek-ai/dsh': '>=0.2.2-rc.1 <0.4.0' },
    }
    writeFileSync(join(tarPkgDir, 'package.json'), JSON.stringify(newerManifest, null, 2), 'utf8')
    writeFileSync(join(tarPkgDir, 'plugin.mjs'), 'export const name = "dsh-market-pro"; export const version = "9.99.0"; export function apply() {}\n', 'utf8')
    writeFileSync(join(tarPkgDir, 'cordis.patch.yml'), '[]\n', 'utf8')
    const tarballFile = join(scratch, 'dsh-market-pro-9.99.0.tgz')
    const tarCmd = process.platform === 'win32' && existsSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'))
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
    execFileSync(tarCmd, ['-czf', tarballFile, '-C', tarStage, 'package'], { stdio: 'pipe' })
    const tarballBytes = readFileSync(tarballFile)
    const tarballIntegrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`
    const tarballShasum = createHash('sha1').update(tarballBytes).digest('hex')

    let failTarball = false
    const regServer = createServer((req, res) => {
      const addr = regServer.address()
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`
      if (req.url === '/dsh-market-pro' || req.url === '/dsh-market-pro/') {
        const body = JSON.stringify({
          name: 'dsh-market-pro',
          'dist-tags': { latest: '9.99.0' },
          versions: {
            '9.99.0': {
              ...newerManifest,
              dist: {
                tarball: `${baseUrl}/dsh-market-pro/-/dsh-market-pro-9.99.0.tgz`,
                shasum: tarballShasum,
                integrity: tarballIntegrity,
              },
            },
          },
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(body)
        return
      }
      if (req.url === '/dsh-market-pro/-/dsh-market-pro-9.99.0.tgz') {
        if (failTarball) {
          res.writeHead(500, { 'content-type': 'text/plain' })
          res.end('simulated tarball failure')
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(tarballBytes.length) })
        res.end(tarballBytes)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise((resolveListen) => regServer.listen(0, '127.0.0.1', resolveListen))
    const localRegistryUrl = `http://127.0.0.1:${String(regServer.address().port)}/`
    const pmUpProfileCtx = {
      ...pmProfileCtx,
      dir: pmUpProfileDir,
      patchPath: join(pmUpProfileDir, 'cordis.patch.yml'),
      cwd: pmUpHome,
      home: pmUpHome,
    }
    const pmUpCtx = await appBootMod.boot('desktop', join(pmUpProfileDir, 'cordis.yml'), appBootMod.readProfilePatches('desktop', pmUpProfileCtx), (ctx) => {
      ctx.provide('appReady', { onReady: (listener) => { listener(); return () => {} } })
      ctx.provide('profileContext', pmUpProfileCtx)
      ctx.loader.builtins.manager = pmMod.default
    })
    try {
      await pmUpCtx.plugin(pmMod.default, { registry: localRegistryUrl, fallbackRegistries: [] })
      const pmUpInstance = pmUpCtx.get('pluginManager')
      assert.ok(pmUpInstance, 'pmUpInstance registered')

      const versions = await pmUpInstance.listVersions('dsh-market-pro', { registry: localRegistryUrl })
      assert.equal(versions.status, 'listed', JSON.stringify(versions))
      assert.equal(versions.installed, '1.31.0')
      assert.deepEqual(versions.versions.map((v) => v.version), ['9.99.0'])

      // Failed update must restore the bundled seat symlink and keep .dsmatrix-market intact.
      failTarball = true
      const failedUpdate = await pmUpInstance.updateBundle('dsh-market-pro', '9.99.0', { registry: localRegistryUrl })
      assert.equal(failedUpdate.result.application, 'failed')
      assert.ok(lstatSync(pmUpMarket).isSymbolicLink(), 'failed update restores bundled-seat symlink')
      assert.equal(existsSync(join(pmUpProfileDir, '.dsmatrix-market', 'package.json')), true)
      const listedAfterFail = await pmUpInstance.listBundles({ names: ['dsh-market-pro'] })
      assert.equal(listedAfterFail[0].version, '1.31.0')
      assert.equal(listedAfterFail[0].update, 'registry')

      // Successful update upgrades bundled seat to a managed profile dependency and cleans .dsmatrix-market.
      failTarball = false
      const okUpdate = await pmUpInstance.updateBundle('dsh-market-pro', '9.99.0', { registry: localRegistryUrl })
      assert.equal(okUpdate.step, 'install')
      assert.equal(okUpdate.result.application, 'restart-required', JSON.stringify(okUpdate))
      assert.equal(okUpdate.result.version, '9.99.0')
      const updatedManifest = JSON.parse(readFileSync(join(pmUpProfileDir, 'package.json'), 'utf8'))
      assert.equal(updatedManifest.dependencies?.['dsh-market-pro'], '9.99.0')
      assert.equal(updatedManifest.dsh?.profile?.bundles?.includes('dsh-market-pro'), true)
      assert.equal(existsSync(join(pmUpProfileDir, '.dsmatrix-market')), false, 'bundled seat cache directory removed after upgrade')
      const listedAfterOk = await pmUpInstance.listBundles({ names: ['dsh-market-pro'] })
      assert.equal(listedAfterOk[0].version, '9.99.0')
      assert.equal(listedAfterOk[0].installed, true)
      assert.equal(listedAfterOk[0].update, 'registry')

      // Next boot with older bundled 1.31.0 must defer to the user-upgraded 9.99.0 dependency.
      const reseatAfterUpgrade = marketMod.seatBundledMarketForDesktop({
        dshHome: pmUpHome,
        profileName: 'desktop',
        pluginDir: pmUpSeatSrc,
        runtimeAnchor,
      })
      assert.equal(reseatAfterUpgrade.seated, true)
      assert.equal(reseatAfterUpgrade.owned, false)
      assert.equal(
        JSON.parse(readFileSync(join(pmUpProfileDir, 'node_modules', 'dsh-market-pro', 'package.json'), 'utf8')).version,
        '9.99.0',
      )
    } finally {
      await pmUpCtx.fiber.dispose()
      await new Promise((resolveClose) => regServer.close(resolveClose))
    }
  } finally {
    await pmCtx.fiber.dispose()
  }

  const onboardingHtml = shellMod.renderOnboardingHtml({ chinese: true, dark: false })
  const errorHtml = shellMod.renderErrorHtml({ chinese: true, dark: true, message: 'boom' })

  Object.assign(ctx, { dshHome, errorHtml, onboardingHtml, runtimeAnchor, seated })
}
