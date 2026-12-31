import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT_DIR, scratch, bundleAndImport } from './harness.mjs'

export async function runHooksAndNetworkPhase(ctx) {
  const [dataHomeMod, settingsMod, networkMod, runtimeMod, marketMod, shellMod, reconcileMod, policyCacheMod, enterpriseIndexMod, secretCodecMod, ipcChannelsMod, ipcValidationMod, updaterMod, runtimeCopyMod, appMenuMod, brandMarkMod, fatalErrorMod] = await Promise.all([
    bundleAndImport('src/pro/data-home.ts', 'data-home'),
    bundleAndImport('src/pro/client-settings.ts', 'client-settings'),
    bundleAndImport('src/pro/network/index.ts', 'network'),
    bundleAndImport('src/pro/agent-runtime/index.ts', 'agent-runtime'),
    bundleAndImport('src/pro/bundled-market/index.ts', 'bundled-market'),
    bundleAndImport('src/pro/shell-pages/index.ts', 'shell-pages'),
    bundleAndImport('src/pro/enterprise/reconcile.ts', 'enterprise-reconcile'),
    bundleAndImport('src/pro/enterprise/plugin-policy-cache.ts', 'enterprise-policy-cache'),
    bundleAndImport('src/pro/enterprise/index.ts', 'enterprise-index'),
    bundleAndImport('src/pro/security/secret-codec.ts', 'security-secret-codec'),
    bundleAndImport('src/pro/ipc-channels.ts', 'ipc-channels'),
    bundleAndImport('src/pro/ipc-validation.ts', 'ipc-validation'),
    bundleAndImport('src/pro/updater/feed.ts', 'updater'),
    bundleAndImport('src/workbench-plugin/client/shared/agent-runtime-copy.ts', 'agent-runtime-copy'),
    bundleAndImport('src/pro/application-menu.ts', 'application-menu'),
    bundleAndImport('src/pro/brand-mark.ts', 'brand-mark'),
    bundleAndImport('src/pro/fatal-error.ts', 'fatal-error'),
  ])
  const { applyProBuilderOverlay } = await import('../../pro-builder-overlay.mjs')

  const resolveRoot = join(scratch, 'resolve-home')
  mkdirSync(resolveRoot, { recursive: true })
  assert.equal(
    dataHomeMod.resolveClientHome({ DSMATRIX_HOME: '/custom/pro-home' }, resolveRoot),
    resolve('/custom/pro-home'),
  )
  const relHomeResolved = dataHomeMod.resolveClientHome({ DSMATRIX_HOME: './rel-home' }, resolveRoot)
  assert.equal(isAbsolute(relHomeResolved), true, 'M2-6: relative DSMATRIX_HOME must be resolved to an absolute path')
  assert.equal(relHomeResolved, resolve('./rel-home'))
  const resolvedDefaultHome = dataHomeMod.resolveClientHome({}, resolveRoot)
  assert.equal(resolvedDefaultHome, join(resolveRoot, '.dsmatrix'))

  // C1-2: resolveEffectiveDshHome freezes enterprise dshHome regardless of DSH_HOME, and ignores DSH_HOME when packaged.
  const entDsh = join(resolveRoot, 'enterprise', 'dsh')
  assert.deepEqual(
    dataHomeMod.resolveEffectiveDshHome({
      clientHome: resolveRoot,
      enterpriseActive: true,
      enterpriseDshHome: entDsh,
      env: { DSH_HOME: '/tmp/personal-dsh' },
      isPackaged: false,
    }),
    { dshHome: entDsh, overridden: false },
  )
  assert.deepEqual(
    dataHomeMod.resolveEffectiveDshHome({
      clientHome: resolveRoot,
      enterpriseActive: false,
      enterpriseDshHome: entDsh,
      env: { DSH_HOME: '/tmp/personal-dsh' },
      isPackaged: true,
    }),
    { dshHome: join(resolveRoot, 'dsh'), overridden: false },
  )
  assert.deepEqual(
    dataHomeMod.resolveEffectiveDshHome({
      clientHome: resolveRoot,
      enterpriseActive: false,
      enterpriseDshHome: entDsh,
      env: { DSH_HOME: join(resolveRoot, 'dev-dsh') },
      isPackaged: false,
    }),
    { dshHome: join(resolveRoot, 'dev-dsh'), overridden: true },
  )
  // C1-1: network proxy and plugin registry signatures track host restart requirements.
  assert.notEqual(
    networkMod.networkProxySignature('direct'),
    networkMod.networkProxySignature('custom', 'http://127.0.0.1:7890'),
  )
  assert.notEqual(
    networkMod.pluginRegistrySignature('npmmirror'),
    networkMod.pluginRegistrySignature('official'),
  )
  const extFixSource = [
    readFileSync(join(ROOT_DIR, 'src/pro/extension.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src/pro/shell-dialogs.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src/pro/window-lifecycle.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src/pro/host-launch.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src/pro/ipc-handlers.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src/pro/shell-pages/modal-controller.ts'), 'utf8'),
  ].join('\n')
  assert.match(extFixSource, /openShellModal\('error',\s*\{\s*replace:\s*true\s*\}\)/, 'C1-3: fatal error must replace existing shell modal')
  assert.match(extFixSource, /choice !== 'replaced'/, 'C1-3: mandatory update modal must not quit when replaced by fatal error')
  assert.match(extFixSource, /choice !== 'enterprise' && choice !== 'replaced' && !(?:ext\.|shared\.)?fatalErrorShowing/, 'C1-3: enterprise retired modal must not quit when replaced')
  assert.match(extFixSource, /applied:\s*!restartRequired,\s*restartRequired/, 'C1-1: proxy/registry save must report restartRequired when host env differs')
  assert.match(extFixSource, /filterApplicationMenu\s*\(/, 'enterprise mode must expose application menu filter hook')
  assert.match(extFixSource, /createEnterpriseDevToolsGuard\s*\(/, 'enterprise mode must wire web-contents-created DevTools guard')
  assert.match(extFixSource, /syncEnterprisePreBootControls\s*\(\)/, 'enterprise mode must apply pre-boot menu and DevTools guard before shell modals')
  assert.match(extFixSource, /onSecondInstance\s*\(\s*argv,\s*_workingDirectory,\s*focusPrimaryWindow\s*\)\s*\{[\s\S]*?focusAndRaisePrimaryWindow\(\s*focusPrimaryWindow\s*\)/, 'onSecondInstance must forward focusPrimaryWindow for Wayland restore')
  assert.match(extFixSource, /hasActiveTray:\s*\(\)\s*=>\s*trayController\.hasActiveTray\(\)/, 'brandingAndBridge must expose hasActiveTray for Linux close dismissal')
  assert.match(extFixSource, /onFatalError\s*\(\s*error,\s*source\s*\)\s*\{[\s\S]*?source !== 'main'[\s\S]*?isCredentialsDocumentInvalidError\(\s*error\s*\)/, 'onFatalError must intercept main and hand off invalid credentials document failures to upstream recovery')
  assert.match(extFixSource, /hasVisibleMainWindow\s*=\s*mainWindow !== undefined[\s\S]*?mainWindow\.isVisible\(\)[\s\S]*?!mainWindow\.isMinimized\(\)/, 'shell modal controller must only attach modal/parent when mainWindow is visible and not minimized')
  assert.match(extFixSource, /openShellModal\('error',\s*\{\s*replace:\s*true\s*\}\)\.then\(async \(choice\)[\s\S]*?choice === 'quit' \|\| !(?:ext\.|shared\.)?mainWindowRaised[\s\S]*?releaseBootKeepAlive\(true\)[\s\S]*?quitClient\(\)/, 'dismissing startup fatal error modal must stop host, release keepAlive, and quit')
  assert.match(extFixSource, /recoverableDeviceKey:\s*round === 0 && readiness\.recoverableDeviceKey === true/, 'beforeBoot second round must not display non-functional reset button')
  assert.match(extFixSource, /promptEnterpriseBlockedRecovery[\s\S]*?recoverableDeviceKey[\s\S]*?resetLocalCredentials\(\)/, 'blocked enterprise recovery must offer resetLocalCredentials when recoverableDeviceKey is set')
  assert.match(extFixSource, /networkProxyMode \?\? 'system'\) !== 'direct'\)[\s\S]*?ensureLoopbackNoProxyEnv\(env\)/, 'hostLaunchOptions must preserve loopback NO_PROXY for child host processes')

  const docRecoveryMod = await import(pathToFileURL(join(ROOT_DIR, 'upstream/deepseek-harness/packages/credentials/credentials-local/lib/types/document-recovery.js')).href)
  const credSyntaxErr = docRecoveryMod.invalidCredentialsDocument('/tmp/credentials.yaml', { kind: 'syntax', line: 3, column: 2 }, 'invalid yaml')
  const credEntryErr = docRecoveryMod.invalidCredentialsDocument('/tmp/credentials.yaml', { kind: 'entry', section: 'refs', key: 'API_KEY' }, 'invalid entry')
  const credResetErr = new docRecoveryMod.CredentialsDocumentError('reset failed', 'CREDENTIALS_DOCUMENT_RESET_FAILED', { path: '/tmp/credentials.yaml' })
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(credSyntaxErr), true, 'matches direct upstream CredentialsDocumentError')
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(new Error('boot failed', { cause: credEntryErr })), true, 'matches wrapped cause CredentialsDocumentError')
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(new AggregateError([new Error('other'), credSyntaxErr], 'multi')), true, 'matches AggregateError CredentialsDocumentError')
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(new Error('ordinary')), false, 'ignores plain Error')
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(credResetErr), false, 'ignores CREDENTIALS_DOCUMENT_RESET_FAILED')
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(Object.assign(new Error('missing path'), { name: 'CredentialsDocumentError', code: 'CREDENTIALS_DOCUMENT_INVALID', issue: { kind: 'version' } })), false, 'rejects missing path')
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(Object.assign(new Error('bad section'), { name: 'CredentialsDocumentError', code: 'CREDENTIALS_DOCUMENT_INVALID', path: '/tmp/credentials.yaml', issue: { kind: 'entry', section: 'other' } })), false, 'rejects invalid entry section')
  const cyclicErr = new Error('cycle')
  cyclicErr.cause = cyclicErr
  assert.equal(fatalErrorMod.isCredentialsDocumentInvalidError(cyclicErr), false, 'handles cyclic error cause safely')

  const ipcBootFetchErr = new Error("Error invoking remote method 'dsh-desktop:boot': TypeError: fetch failed")
  const formattedZh = fatalErrorMod.formatFatalErrorForDisplay(ipcBootFetchErr, 'web-boot', true)
  assert.match(formattedZh.message, /无法连接本地运行服务/u)
  assert.equal(formattedZh.message.includes('dsh-desktop'), false, 'user-facing subtitle must strip dsh-desktop IPC channel')
  assert.equal(formattedZh.detail.includes('dsh-desktop:boot'), false, 'detail must sanitize dsh-desktop IPC wrapper')
  const formattedEn = fatalErrorMod.formatFatalErrorForDisplay(ipcBootFetchErr, 'web-boot', false)
  assert.match(formattedEn.message, /Unable to connect to the local runtime service/u)

  const connRefusedCause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:41234'), { code: 'ECONNREFUSED' })
  const loopbackMainErr = new Error('local host request failed (/api/settings/describe): ECONNREFUSED', { cause: connRefusedCause })
  const formattedMain = fatalErrorMod.formatFatalErrorForDisplay(loopbackMainErr, 'main', true)
  assert.match(formattedMain.message, /无法连接本地运行服务/u)
  assert.equal(formattedMain.message.includes('ECONNREFUSED'), false, 'user-facing message must omit raw OS error code')
  assert.match(formattedMain.detail, /Caused by:[\s\S]*ECONNREFUSED/u)
  assert.match(formattedMain.logSummary, /ECONNREFUSED/u)

  const hostExitFormatted = fatalErrorMod.formatFatalErrorForDisplay(new Error('dsh desktop host exited with 1'), 'host', true)
  assert.match(hostExitFormatted.message, /本地运行服务异常退出/u)
  assert.equal(hostExitFormatted.message.includes('dsh desktop host'), false)

  const addrInUseFormatted = fatalErrorMod.formatFatalErrorForDisplay(new Error('dsh desktop host exited with 1: listen EADDRINUSE 127.0.0.1:8080'), 'host', true)
  assert.match(addrInUseFormatted.message, /端口被占用/u)
  assert.equal(addrInUseFormatted.message.includes('EADDRINUSE'), false, 'user-facing message must omit raw EADDRINUSE code')
  assert.match(addrInUseFormatted.detail, /EADDRINUSE/u)
  assert.match(addrInUseFormatted.logSummary, /EADDRINUSE/u)

  const remoteMainErr = new Error('connect ETIMEDOUT https://remote.example/api?token=secret12345')
  const remoteMainFormatted = fatalErrorMod.formatFatalErrorForDisplay(remoteMainErr, 'main', true)
  assert.equal(/无法连接本地运行服务/u.test(remoteMainFormatted.message), false, 'remote non-loopback error in main must not be misclassified as local service failure')
  assert.equal(remoteMainFormatted.detail.includes('secret12345'), false, 'sensitive query token must be redacted')

  const secretLeakErr = new Error(
    "Error invoking remote method 'dsh-welcome:start': DeepSeek Harness failed http://alice:s3cr3t@proxy.local:8080 Bearer tok_abc12345 sk-dsmatrix-abcdef123456 cookie: dsh-desktop-session=topsecretval",
  )
  const redactedFormatted = fatalErrorMod.formatFatalErrorForDisplay(secretLeakErr, 'main', false)
  for (const leaked of ['s3cr3t', 'tok_abc12345', 'sk-dsmatrix-abcdef123456', 'topsecretval', 'dsh-welcome', 'DeepSeek Harness']) {
    assert.equal(redactedFormatted.message.includes(leaked), false, `message must redact/sanitize ${leaked}`)
    assert.equal(redactedFormatted.detail.includes(leaked), false, `detail must redact/sanitize ${leaked}`)
    assert.equal(redactedFormatted.logSummary.includes(leaked), false, `logSummary must redact/sanitize ${leaked}`)
  }

  const hugeDetailErr = new Error(`HEAD_MARKER ${'x'.repeat(20_000)} TAIL_MARKER`)
  const cappedFormatted = fatalErrorMod.formatFatalErrorForDisplay(hugeDetailErr, 'host', false)
  assert.ok(cappedFormatted.detail.length < 13_000, 'detail must be capped near 12 KiB')
  assert.ok(cappedFormatted.detail.includes('HEAD_MARKER') && cappedFormatted.detail.includes('TAIL_MARKER') && cappedFormatted.detail.includes('truncated'))

  const cyclicFormatted = fatalErrorMod.formatFatalErrorForDisplay(cyclicErr, 'main', true)
  assert.equal(cyclicFormatted.message, 'cycle')
  assert.ok(cyclicFormatted.detail.includes('cycle'))
  assert.equal((extFixSource.match(/devTools:\s*!app\.isPackaged \|\| !(?:(?:deps\.)?enterprise|ent\(\))\.active\(\)/g) ?? []).length, 3, 'all three internal shell BrowserWindows must disable webPreferences.devTools in packaged enterprise mode')

  const winPackagedMenu = [
    { label: '关于 DSMatrix' },
    { type: 'separator' },
    { label: '设置…' },
    { type: 'separator' },
    { label: '检查更新…' },
    { label: '管理 dsh 命令…' },
    { type: 'separator' },
    { role: 'toggleDevTools', label: '开发者工具' },
    { type: 'separator' },
    { role: 'quit', label: '退出' },
  ]
  const summarizeMenu = (items) => items.map((item) => item.label ?? item.role ?? item.type)
  assert.deepEqual(
    summarizeMenu(appMenuMod.filterApplicationMenuItems(winPackagedMenu, { enterpriseActive: true, cliCommandLabel: '管理 dsh 命令…' })),
    ['关于 DSMatrix', 'separator', '设置…', 'separator', '检查更新…', 'separator', '退出'],
    'enterprise Windows application menu must omit Manage dsh Command and Developer Tools without adjacent separators',
  )
  assert.deepEqual(
    summarizeMenu(appMenuMod.filterApplicationMenuItems(winPackagedMenu, { enterpriseActive: false, cliCommandLabel: '管理 dsh 命令…' })),
    summarizeMenu(winPackagedMenu),
    'personal Windows application menu must preserve Manage dsh Command and Developer Tools',
  )
  assert.deepEqual(
    appMenuMod.filterApplicationMenuItems([
      { role: 'toggleDevTools', visible: false },
      { role: 'toggledevtools', visible: false, accelerator: 'F12' },
    ], { enterpriseActive: true, cliCommandLabel: '管理 dsh 命令…' }),
    [],
    'enterprise mode must strip hidden Windows DevTools shortcuts',
  )
  const winDevMenu = [
    { label: '关于 DSMatrix' },
    { type: 'separator' },
    { label: '检查更新…' },
    { label: '管理 dsh 命令…' },
    { type: 'separator' },
    { label: '重新加载页面', role: 'reload' },
    { label: '重启应用主程序' },
    { role: 'toggleDevTools', label: '开发者工具' },
    { type: 'separator' },
    { role: 'quit', label: '退出' },
  ]
  assert.deepEqual(
    summarizeMenu(appMenuMod.filterApplicationMenuItems(winDevMenu, { enterpriseActive: true, cliCommandLabel: '管理 dsh 命令…' })),
    ['关于 DSMatrix', 'separator', '检查更新…', 'separator', '重新加载页面', '重启应用主程序', 'separator', '退出'],
    'enterprise development menu must keep dev reload/restart items with clean separators',
  )
  const linuxPackagedMenu = [
    { label: 'About DSMatrix', role: 'about' },
    { type: 'separator' },
    { label: 'Settings…' },
    { type: 'separator' },
    { label: 'Check for Updates…' },
    { type: 'separator' },
    { role: 'toggleDevTools', label: 'Developer Tools' },
    { type: 'separator' },
    { role: 'quit' },
    { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
  ]
  assert.deepEqual(
    summarizeMenu(appMenuMod.filterApplicationMenuItems(linuxPackagedMenu, { enterpriseActive: true, cliCommandLabel: 'Manage dsh Command…' })),
    ['About DSMatrix', 'separator', 'Settings…', 'separator', 'Check for Updates…', 'separator', 'quit'],
    'enterprise Linux application menu must omit Developer Tools and hidden F12 shortcut without duplicate separators',
  )
  assert.deepEqual(
    summarizeMenu(appMenuMod.filterApplicationMenuItems([
      { type: 'separator' },
      { label: 'dsh コマンドを管理…' },
      { type: 'separator' },
      { type: 'separator' },
      { label: '設定…' },
      { type: 'separator' },
      { role: 'toggleDevTools', label: 'デベロッパー ツール' },
      { type: 'separator' },
    ], { enterpriseActive: true, cliCommandLabel: 'dsh コマンドを管理…' })),
    ['設定…'],
    'enterprise menu filter must trim leading, trailing, and repeated separators across locales',
  )
  const nestedMenu = [
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools', label: 'Toggle Developer Tools' },
      ],
    },
    {
      label: 'Application',
      submenu: [
        { label: 'About DSMatrix', role: 'about' },
        { type: 'separator' },
        { label: 'Manage dsh Command…' },
        { role: 'toggleDevTools', label: 'Developer Tools' },
        { type: 'separator' },
        { role: 'quit', label: 'Quit' },
      ],
    },
  ]
  const filteredNested = appMenuMod.filterApplicationMenuItems(nestedMenu, { enterpriseActive: true, cliCommandLabel: 'Manage dsh Command…' })
  assert.equal(filteredNested.length, 1, 'empty nested submenu parent must be dropped')
  assert.deepEqual(
    summarizeMenu(filteredNested[0].submenu),
    ['About DSMatrix', 'separator', 'Quit'],
    'nested submenu must recursively filter blocked items and normalize separators',
  )
  const macPackagedMenu = [
    { label: 'About DSMatrix', role: 'about' },
    { type: 'separator' },
    { label: 'Settings…' },
    { type: 'separator' },
    { label: 'Check for Updates…' },
    { label: 'Manage dsh Command…' },
    { type: 'separator' },
    { role: 'toggleDevTools', label: 'Developer Tools' },
    { type: 'separator' },
    { role: 'hide', label: 'Hide DSMatrix' },
    { role: 'hideOthers', label: 'Hide Others' },
    { role: 'unhide', label: 'Show All' },
    { type: 'separator' },
    { role: 'quit', label: 'Quit DSMatrix' },
    { role: 'toggleDevTools', visible: false, accelerator: 'F12' },
  ]
  assert.deepEqual(
    summarizeMenu(appMenuMod.filterApplicationMenuItems(macPackagedMenu, { enterpriseActive: true, cliCommandLabel: 'Manage dsh Command…' })),
    ['About DSMatrix', 'separator', 'Settings…', 'separator', 'Check for Updates…', 'separator', 'Hide DSMatrix', 'Hide Others', 'Show All', 'separator', 'Quit DSMatrix'],
    'enterprise macOS application menu must omit Manage dsh Command, Developer Tools, and hidden F12 shortcut',
  )

  assert.equal(
    appMenuMod.buildEnterprisePreBootMenuTemplate({ platform: 'win32', appName: 'DSMatrix', chinese: true }),
    null,
    'Windows pre-boot enterprise menu must return null to remove default menu bar',
  )
  const darwinPreBoot = appMenuMod.buildEnterprisePreBootMenuTemplate({ platform: 'darwin', appName: 'DSMatrix', chinese: true })
  assert.ok(Array.isArray(darwinPreBoot) && darwinPreBoot.length === 2)
  assert.equal(JSON.stringify(darwinPreBoot).toLowerCase().includes('toggledevtools'), false)
  const linuxPreBoot = appMenuMod.buildEnterprisePreBootMenuTemplate({ platform: 'linux', appName: 'DSMatrix', chinese: false })
  assert.ok(Array.isArray(linuxPreBoot) && linuxPreBoot.length === 2)
  assert.equal(JSON.stringify(linuxPreBoot).toLowerCase().includes('toggledevtools'), false)

  const createWebContentsNode = ({ type = 'window', opened = false } = {}) => {
    const emitter = new EventEmitter()
    let destroyed = false
    let devToolsOpened = opened
    let closeCalls = 0
    return {
      emitter,
      get closeCalls() { return closeCalls },
      isDestroyed: () => destroyed,
      getType: () => type,
      isDevToolsOpened: () => devToolsOpened,
      closeDevTools: () => {
        if (destroyed) throw new Error('closeDevTools called on destroyed WebContents')
        closeCalls += 1
        devToolsOpened = false
      },
      on: (event, listener) => {
        if (destroyed) throw new Error('on called on destroyed WebContents')
        emitter.on(event, listener)
      },
      off: (event, listener) => {
        if (destroyed) throw new Error('off called on destroyed WebContents')
        emitter.off(event, listener)
      },
      once: (event, listener) => {
        if (destroyed) throw new Error('once called on destroyed WebContents')
        emitter.once(event, listener)
      },
      openDevTools: () => {
        devToolsOpened = true
        emitter.emit('devtools-opened')
      },
      destroy: () => {
        destroyed = true
        emitter.emit('destroyed')
      },
    }
  }
  const fakeApp = new EventEmitter()
  const allContents = []
  let packagedFlag = true
  let enterpriseFlag = false
  const devToolsGuard = appMenuMod.createEnterpriseDevToolsGuard({
    app: fakeApp,
    getAllWebContents: () => allContents,
    isPackaged: () => packagedFlag,
    isEnterpriseActive: () => enterpriseFlag,
  })
  const viewContents = createWebContentsNode({ type: 'window', opened: false })
  allContents.push(viewContents)
  fakeApp.emit('web-contents-created', {}, viewContents)
  viewContents.openDevTools()
  assert.equal(viewContents.closeCalls, 0, 'personal mode must allow DevTools')

  enterpriseFlag = true
  devToolsGuard.enforceExisting()
  assert.equal(viewContents.closeCalls, 1, 'enforceExisting must close already-open DevTools once enterprise becomes active')

  const overlayView = createWebContentsNode({ type: 'browserView', opened: true })
  allContents.push(overlayView)
  fakeApp.emit('web-contents-created', {}, overlayView)
  assert.equal(overlayView.closeCalls, 1, 'newly created WebContentsView with DevTools open must be closed immediately')
  overlayView.openDevTools()
  assert.equal(overlayView.closeCalls, 2, 'devtools-opened on WebContentsView must be closed in packaged enterprise mode')

  const devToolsSelf = createWebContentsNode({ type: 'devtools', opened: true })
  allContents.push(devToolsSelf)
  fakeApp.emit('web-contents-created', {}, devToolsSelf)
  assert.equal(devToolsSelf.closeCalls, 0, 'devtools type WebContents must be skipped')

  packagedFlag = false
  overlayView.openDevTools()
  assert.equal(overlayView.closeCalls, 2, 'unpackaged development mode must not force-close DevTools')

  packagedFlag = true
  viewContents.destroy()
  assert.equal(viewContents.emitter.listenerCount('devtools-opened'), 1)
  devToolsGuard.dispose()
  assert.equal(fakeApp.listenerCount('web-contents-created'), 0, 'dispose must detach web-contents-created listener')
  assert.equal(overlayView.emitter.listenerCount('devtools-opened'), 0, 'dispose must detach active WebContents listeners without touching destroyed ones')

  const assertLayeredDotMatrixSvg = (svgMarkup, label) => {
    const lowCount = (svgMarkup.match(/fill-opacity="(?:0)?\.38"/g) ?? []).length
    const midCount = (svgMarkup.match(/fill-opacity="(?:0)?\.72"/g) ?? []).length
    assert.equal(lowCount, 2, `${label} must render 2 corner dots at 0.38 fill-opacity`)
    assert.equal(midCount, 4, `${label} must render 4 adjacent dots at 0.72 fill-opacity`)
  }
  assert.equal(brandMarkMod.PRO_BRAND_MARK_DOTS.length, 9, 'brand mark must define 9 dot-matrix cells')
  assertLayeredDotMatrixSvg(brandMarkMod.PRO_WELCOME_BRAND_SVG, 'PRO_WELCOME_BRAND_SVG')
  assertLayeredDotMatrixSvg(shellMod.renderOnboardingHtml({ chinese: true, dark: false }), 'shell onboarding page')
  assertLayeredDotMatrixSvg(shellMod.renderBootSplashHtml({ chinese: true, dark: false, brandName: 'DSMatrix', version: '2.0.10' }), 'shell boot splash')
  assertLayeredDotMatrixSvg(readFileSync(join(ROOT_DIR, 'resources/icon.svg'), 'utf8'), 'resources/icon.svg')
  assertLayeredDotMatrixSvg(readFileSync(join(ROOT_DIR, 'apps/console/logo.svg'), 'utf8'), 'apps/console/logo.svg')
  assertLayeredDotMatrixSvg(readFileSync(join(ROOT_DIR, 'apps/server/src/pages.ts'), 'utf8'), 'apps/server/src/pages.ts')

  const unavailableCodec = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'darwin',
    isEncryptionAvailable: () => false,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => true,
    openKeychain: () => { throw new Error('keychain locked') },
  })
  await assert.rejects(() => Promise.resolve(unavailableCodec()), secretCodecMod.MacKeychainAccessError)

  const cancelPrompts = []
  const cancelledCodec = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'darwin',
    isEncryptionAvailable: () => false,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => false,
    openKeychain: () => ({ silently: (fn) => fn(), needsAuthorization: () => true }),
    confirmAuthorization: async (opts) => { cancelPrompts.push(opts); return 0 },
  })
  await assert.rejects(
    () => Promise.resolve(cancelledCodec()),
    (error) => error instanceof secretCodecMod.MacKeychainAccessError
      && error.cancelled === true
      && error.restartRequired === false,
  )
  assert.ok(cancelPrompts[0]?.detail.includes('Always Allow'), 'English keychain guidance must recommend Always Allow')

  const zhPrompts = []
  const cancelledZhCodec = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'darwin',
    isEncryptionAvailable: () => false,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => true,
    openKeychain: () => ({ silently: (fn) => fn(), needsAuthorization: () => true }),
    confirmAuthorization: async (opts) => { zhPrompts.push(opts); return 0 },
  })
  await assert.rejects(
    () => Promise.resolve(cancelledZhCodec()),
    (error) => error instanceof secretCodecMod.MacKeychainAccessError
      && error.cancelled === true
      && error.restartRequired === false,
  )
  assert.ok(zhPrompts[0]?.detail.includes('始终允许'), 'Chinese keychain guidance must recommend 始终允许')

  let allowOnRetry = false
  let silentlyCalls = 0
  let interactiveCalls = 0
  const deniedSafeStorageCodec = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'darwin',
    isEncryptionAvailable: () => {
      interactiveCalls += 1
      return allowOnRetry
    },
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => false,
    openKeychain: () => ({
      silently: (fn) => {
        silentlyCalls += 1
        return fn()
      },
      needsAuthorization: () => false,
    }),
  })
  await assert.rejects(
    () => Promise.resolve(deniedSafeStorageCodec()),
    (error) => error instanceof secretCodecMod.MacKeychainAccessError
      && error.restartRequired === false
      && error.cancelled === false,
  )
  assert.equal(silentlyCalls, 1, 'initial check runs silently when needsAuthorization is false')
  allowOnRetry = true
  const retriedCodec = await Promise.resolve(deniedSafeStorageCodec())
  assert.equal(retriedCodec.encrypted, true, 'keychain retry succeeds without requiring client restart')
  assert.equal(silentlyCalls, 1, 'retry after denial skips silently() so macOS can re-prompt')
  assert.equal(interactiveCalls, 2)

  const clientHome = join(scratch, 'client-home')
  mkdirSync(clientHome, { recursive: true })
  writeFileSync(
    join(clientHome, 'settings.json'),
    JSON.stringify({
      trayIconEnabled: false,
      networkProxyMode: 'custom',
      networkProxyUrl: 'http://127.0.0.1:7890',
    }),
    'utf8',
  )
  const store = settingsMod.createClientSettingsStore(clientHome)
  const loaded = store.loadSettings()
  assert.equal(loaded.trayIconEnabled, false)
  assert.equal(loaded.networkProxyMode, 'custom')
  assert.equal(
    settingsMod.shouldShowOnboarding({ hasSettingsFile: false, enterpriseActive: false, joinable: true }),
    true,
  )

  const overlayCfg = networkMod.buildPluginManagerOverlayConfig({
    enterpriseActive: false,
    chinese: true,
    registryMode: 'auto',
    userNpmRegistry: 'https://registry.npmjs.org/',
  })
  assert.equal(overlayCfg.registry, networkMod.NPMMIRROR_REGISTRY)
  const overlayFile = networkMod.writeRuntimeNetworkOverlayPatch(clientHome, overlayCfg)
  assert.ok(readFileSync(overlayFile, 'utf8').includes('id: plugin-manager'))

  const legacyDir = join(clientHome, 'runtimes', 'agent')
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(join(legacyDir, 'marker'), 'old', 'utf8')
  const bundledRuntime = join(scratch, 'primary-runtime')
  mkdirSync(join(bundledRuntime, 'dependencies', 'python', 'bin'), { recursive: true })
  writeFileSync(join(bundledRuntime, 'dependencies', 'python', 'bin', 'python3'), '#!/bin/sh\n', 'utf8')
  writeFileSync(join(bundledRuntime, 'dependencies', 'python', 'python.exe'), 'exe', 'utf8')
  const fullOfficePackages = {
    'python-docx': '1.1.2',
    openpyxl: '3.1.5',
    'python-pptx': '1.0.2',
    pdfplumber: '0.11.0',
    pandas: '2.2.3',
  }
  writeFileSync(
    join(bundledRuntime, 'runtime.json'),
    JSON.stringify({ desktopVersion: '0.13.1', platform: process.platform, arch: process.arch, python: '3.12.16', pythonPackages: fullOfficePackages }),
    'utf8',
  )
  const rtState = runtimeMod.resolveEffectiveAgentRuntime({ clientHome, bundledPrimaryRuntime: bundledRuntime })
  assert.equal(rtState.legacyCleanup.present, true)
  assert.equal(runtimeMod.cleanupLegacyAgentRuntime(clientHome), true)
  assert.equal(existsSync(legacyDir), false)

  const bundledBinDir = join(bundledRuntime, 'dependencies', 'python', 'bin')
  if (process.platform !== 'win32') chmodSync(join(bundledBinDir, 'python3'), 0o755)
  const systemBinDir = join(scratch, 'system-python-bin')
  mkdirSync(systemBinDir, { recursive: true })
  const systemPython = join(systemBinDir, 'python3')
  writeFileSync(
    systemPython,
    '#!/bin/sh\nif [ "$1" = "-c" ]; then if [ "$DSH_PROBE_ENV_CHECK" = "override" ]; then echo "3 15 1"; else echo "3 14 4"; fi; exit 0; fi\nexit 0\n',
    'utf8',
  )
  if (process.platform !== 'win32') chmodSync(systemPython, 0o755)

  const oldBinDir = join(scratch, 'old-python-bin')
  mkdirSync(oldBinDir, { recursive: true })
  const oldPython = join(oldBinDir, 'python3')
  writeFileSync(oldPython, '#!/bin/sh\nif [ "$1" = "-c" ]; then echo "3 9 18"; exit 0; fi\nexit 0\n', 'utf8')
  if (process.platform !== 'win32') chmodSync(oldPython, 0o755)

  const bundledState = runtimeMod.resolveEffectiveAgentRuntime({
    clientHome,
    bundledPrimaryRuntime: bundledRuntime,
    preferredMode: 'bundled',
    platform: 'darwin',
  })
  const bundledLaunch = runtimeMod.buildAgentRuntimeLaunchEnv({
    state: bundledState,
    baseEnv: { PATH: `${systemBinDir}:/usr/bin:/bin` },
    platform: 'darwin',
  })
  assert.equal(bundledLaunch.effectivePython, 'bundled')
  assert.ok(bundledLaunch.env.PATH.startsWith(`${bundledBinDir}:`))
  assert.equal(bundledLaunch.env.PYTHONNOUSERSITE, '1')
  assert.equal(bundledLaunch.env.PYTHONDONTWRITEBYTECODE, '1')
  assert.equal(bundledLaunch.env.PYTHONUTF8, '1')
  assert.equal(bundledLaunch.env.MPLBACKEND, 'Agg')

  if (process.platform !== 'win32') {
    const resolvedPython = execFileSync('/bin/sh', ['-c', 'command -v python3'], {
      env: bundledLaunch.env,
      encoding: 'utf8',
    }).trim()
    assert.equal(resolvedPython, join(bundledBinDir, 'python3'))

    const filteredProbe = runtimeMod.detectLocalPython({
      env: { PATH: `${oldBinDir}:${systemBinDir}`, DSH_PROBE_ENV_CHECK: 'override' },
      platform: 'darwin',
      excludeDirs: [bundledBinDir],
    })
    assert.equal(filteredProbe.kind, 'found')
    assert.equal(filteredProbe.version, '3.15.1')
    assert.equal(filteredProbe.path, systemPython)

    const tooOldOnlyProbe = runtimeMod.detectLocalPython({
      env: { PATH: oldBinDir },
      platform: 'darwin',
    })
    assert.equal(tooOldOnlyProbe.kind, 'none')
  }

  const winBundledRuntime = join(scratch, 'win-primary-runtime')
  mkdirSync(join(winBundledRuntime, 'dependencies', 'python', 'Scripts'), { recursive: true })
  writeFileSync(join(winBundledRuntime, 'dependencies', 'python', 'python.exe'), 'exe', 'utf8')
  writeFileSync(
    join(winBundledRuntime, 'runtime.json'),
    JSON.stringify({ desktopVersion: '0.13.1', platform: 'win32', arch: 'x64', python: '3.12.16', pythonPackages: fullOfficePackages }),
    'utf8',
  )
  const winState = runtimeMod.resolveEffectiveAgentRuntime({
    clientHome,
    bundledPrimaryRuntime: winBundledRuntime,
    preferredMode: 'bundled',
    platform: 'win32',
  })
  assert.equal(winState.bundledReady, true)
  assert.equal(
    runtimeMod.readPathEnv({ Path: '', PATH: '"C:\\Program Files\\Python312";C:\\Windows\\System32' }, 'win32'),
    '"C:\\Program Files\\Python312";C:\\Windows\\System32',
  )
  const winApplied = runtimeMod.applyPathEntries(
    { Path: '', PATH: '"C:\\Program Files\\Python312";C:\\Windows\\System32' },
    runtimeMod.resolvePythonBinDirs(winBundledRuntime, 'win32'),
    'prepend',
    'win32',
  )
  assert.equal(Object.keys(winApplied).filter((key) => key.toUpperCase() === 'PATH').length, 1)
  assert.ok(String(winApplied.PATH).startsWith(`${join(winBundledRuntime, 'dependencies', 'python')};`))
  assert.ok(String(winApplied.PATH).includes('C:\\Program Files\\Python312'))

  const localFirstState = runtimeMod.resolveEffectiveAgentRuntime({
    clientHome,
    bundledPrimaryRuntime: bundledRuntime,
    preferredMode: 'local-first',
    platform: 'darwin',
  })
  const injectedLocalProbe = { kind: 'found', version: '3.14.4', path: systemPython }
  const localHitLaunch = runtimeMod.buildAgentRuntimeLaunchEnv({
    state: localFirstState,
    baseEnv: { PATH: `${systemBinDir}:${bundledBinDir}:/usr/bin:/bin` },
    ...(process.platform === 'win32' ? { localPython: injectedLocalProbe } : {}),
    platform: 'darwin',
  })
  assert.equal(localHitLaunch.effectivePython, 'local')
  assert.equal(localHitLaunch.localPython?.kind, 'found')
  assert.equal(localHitLaunch.localPython?.path, systemPython)
  assert.equal(localHitLaunch.env.PYTHONNOUSERSITE, undefined)
  assert.ok(localHitLaunch.env.PATH.startsWith(`${systemBinDir}:`))
  assert.equal(localHitLaunch.env.PATH.split(':').includes(bundledBinDir), false)

  if (process.platform !== 'win32') {
    const resolvedLocalPython = execFileSync(
      '/bin/sh',
      ['-c', 'command -v python3; command -v python || echo NO_PYTHON'],
      { env: localHitLaunch.env, encoding: 'utf8' },
    ).trim().split(/\r?\n/)
    assert.equal(resolvedLocalPython[0], systemPython)
    assert.equal(resolvedLocalPython[1] === join(bundledBinDir, 'python'), false)
  }

  // Verify policy precedence: local-first allows user opt-in to bundled; bundled cannot be downgraded.
  const orgLocalFirstUserBundled = runtimeMod.resolveEffectiveAgentRuntime({
    clientHome,
    bundledPrimaryRuntime: bundledRuntime,
    policy: { python: 'local-first' },
    preferredMode: 'bundled',
    platform: 'darwin',
  })
  assert.equal(orgLocalFirstUserBundled.mode, 'bundled')
  const orgBundledCannotDowngrade = runtimeMod.resolveEffectiveAgentRuntime({
    clientHome,
    bundledPrimaryRuntime: bundledRuntime,
    policy: { python: 'bundled' },
    preferredMode: 'local-first',
    platform: 'darwin',
  })
  assert.equal(orgBundledCannotDowngrade.mode, 'bundled')

  // Option A: local Python + bundled office libs keeps workspace-dependencies active (no disable overlay).
  const localOverlayPath = runtimeMod.syncAgentRuntimeOverlayPatch(clientHome, 'local', { bundledOfficeAvailable: false })
  assert.ok(localOverlayPath && existsSync(localOverlayPath))
  const localOverlayContent = readFileSync(localOverlayPath, 'utf8')
  assert.ok(localOverlayContent.includes('id: workspace-dependencies') && localOverlayContent.includes('disabled: true'))
  assert.ok(localOverlayContent.includes('id: skill-office') && localOverlayContent.includes('pythonEnvironment: user'))

  assert.equal(runtimeMod.renderAgentRuntimeOverlayPatchYaml('local', { bundledOfficeAvailable: true }), undefined)
  assert.equal(runtimeMod.syncAgentRuntimeOverlayPatch(clientHome, 'local', { bundledOfficeAvailable: true }), undefined)
  assert.equal(existsSync(localOverlayPath), false)

  const missingOverlayYaml = runtimeMod.renderAgentRuntimeOverlayPatchYaml('missing')
  assert.ok(missingOverlayYaml?.includes('id: workspace-dependencies') && missingOverlayYaml.includes('pythonEnvironment: user'))

  assert.equal(runtimeMod.syncAgentRuntimeOverlayPatch(clientHome, 'bundled'), undefined)
  assert.equal(existsSync(localOverlayPath), false)

  // Option A: localFirstState with bundled office libs reports officeSource='bundled' and officeLibraries='ready'.
  const localOptionADiagnostics = runtimeMod.buildAgentRuntimeDiagnosticsView({
    state: localFirstState,
    enterpriseActive: true,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    autoImportDisabled: false,
    localPython: localHitLaunch.localPython,
    localOfficeReady: false,
  })
  assert.equal(localOptionADiagnostics.python.kind, 'local')
  assert.equal(localOptionADiagnostics.python.version, '3.14.4')
  assert.equal(localOptionADiagnostics.officeSource, 'bundled')
  assert.equal(localOptionADiagnostics.officeLibraries, 'ready')
  assert.deepEqual(localOptionADiagnostics.capabilities, { word: true, excel: true, ppt: true, pdf: true, data: true })
  const localOptionAReport = runtimeMod.buildDeviceAgentRuntimeReport(localFirstState, localHitLaunch.localPython, false)
  assert.equal(localOptionAReport.pythonKind, 'local')
  assert.equal(localOptionAReport.officeLibraries, 'ready')

  // Without bundled office libraries, diagnostics & reports reflect local Python office library status precisely.
  const localFirstNoBundledOfficeState = { ...localFirstState, packages: {} }
  const localDiagnostics = runtimeMod.buildAgentRuntimeDiagnosticsView({
    state: localFirstNoBundledOfficeState,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    autoImportDisabled: false,
    localPython: localHitLaunch.localPython,
    localOfficeReady: false,
  })
  assert.equal(localDiagnostics.python.kind, 'local')
  assert.equal(localDiagnostics.python.version, '3.14.4')
  assert.equal(localDiagnostics.officeSource, 'local')
  assert.equal(localDiagnostics.officeLibraries, 'unavailable')

  const localReportMissingOffice = runtimeMod.buildDeviceAgentRuntimeReport(localFirstNoBundledOfficeState, localHitLaunch.localPython, false)
  assert.equal(localReportMissingOffice.pythonKind, 'local')
  assert.equal(localReportMissingOffice.pythonVersion, '3.14.4')
  assert.equal(localReportMissingOffice.officeLibraries, 'unavailable')
  const localReportReadyOffice = runtimeMod.buildDeviceAgentRuntimeReport(localFirstNoBundledOfficeState, localHitLaunch.localPython, true)
  assert.equal(localReportReadyOffice.officeLibraries, 'ready')

  // Verify summarizeOfficeLibraries and probeLocalOfficeDetails (all 5 capabilities + PEP 668).
  assert.equal(runtimeMod.summarizeOfficeLibraries({ word: true, excel: true, ppt: true, pdf: true, data: true }), 'ready')
  assert.equal(runtimeMod.summarizeOfficeLibraries({ word: true, excel: true, ppt: true, pdf: true, data: false }), 'partial')
  assert.equal(runtimeMod.summarizeOfficeLibraries({ word: false, excel: false, ppt: false, pdf: false, data: false }), 'unavailable')
  if (process.platform !== 'win32') {
    const stubCapsPy = join(scratch, 'stub-caps-python.sh')
    writeFileSync(stubCapsPy, '#!/bin/sh\necho "sitecustomize banner"\necho "DSMATRIX_CAPS:1,1,1,0,1"\necho "DSMATRIX_PEP668:1"\n', { mode: 0o755 })
    const details = runtimeMod.probeLocalOfficeDetails(stubCapsPy)
    assert.deepEqual(details, {
      capabilities: { word: true, excel: true, ppt: true, pdf: false, data: true },
      externallyManaged: true,
    })
    assert.deepEqual(runtimeMod.probeLocalOfficeCapabilities(stubCapsPy), details.capabilities)
    assert.equal(runtimeMod.probeLocalOfficeLibraries(stubCapsPy), false, 'partial 4/5 capabilities must not report full office readiness')
    const stubFullPy = join(scratch, 'stub-caps-full.sh')
    writeFileSync(stubFullPy, '#!/bin/sh\necho "DSMATRIX_CAPS:1,1,1,1,1"\n', { mode: 0o755 })
    assert.equal(runtimeMod.probeLocalOfficeLibraries(stubFullPy), true)
    assert.equal(runtimeMod.probeLocalOfficeDetails(stubFullPy).externallyManaged, false)
    const stubPlainPy = join(scratch, 'stub-caps-plain.sh')
    writeFileSync(stubPlainPy, '#!/bin/sh\necho "1,1,1,0,1"\n', { mode: 0o755 })
    assert.deepEqual(runtimeMod.probeLocalOfficeCapabilities(stubPlainPy), details.capabilities)
    const partialDiag = runtimeMod.buildAgentRuntimeDiagnosticsView({
      state: localFirstNoBundledOfficeState,
      enterpriseActive: false,
      enterpriseEnforced: false,
      personalPythonSource: 'auto',
      autoImportDisabled: false,
      localPython: localHitLaunch.localPython,
      localOfficeReady: false,
      localOfficeCapabilities: details.capabilities,
      localExternallyManaged: details.externallyManaged,
    })
    assert.equal(partialDiag.officeSource, 'local')
    assert.equal(partialDiag.officeLibraries, 'partial')
    assert.equal(partialDiag.localExternallyManaged, true)
    assert.deepEqual(partialDiag.capabilities, details.capabilities)
    const partialReport = runtimeMod.buildDeviceAgentRuntimeReport(
      localFirstNoBundledOfficeState,
      localHitLaunch.localPython,
      false,
      undefined,
      undefined,
      details.capabilities,
    )
    assert.equal(partialReport.officeLibraries, 'partial')
  }

  // B2: Verify PEP 503 normalization & partial bundled runtime evaluation.
  const pep503State = {
    ...bundledState,
    packages: { Python_Docx: '1.1', OpenPyXL: '3.1', python_pptx: '1.0', PDFPlumber: '0.11', Pandas: '2.2' },
  }
  assert.equal(runtimeMod.hasBundledOfficeLibraries(pep503State), true)
  assert.equal(runtimeMod.buildDeviceAgentRuntimeReport(pep503State).officeLibraries, 'ready')
  const partialBundledState = {
    ...bundledState,
    packages: { 'python-docx': '1.1', openpyxl: '3.1', 'python-pptx': '1.0', pandas: '2.2' },
  }
  assert.equal(runtimeMod.hasBundledOfficeLibraries(partialBundledState), false)
  const partialBundledReport = runtimeMod.buildDeviceAgentRuntimeReport(partialBundledState)
  assert.equal(partialBundledReport.officeLibraries, 'partial')
  const partialBundledLocalView = runtimeMod.buildAgentRuntimeDiagnosticsView({
    state: { ...partialBundledState, mode: 'local-first' },
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    autoImportDisabled: false,
    localPython: localHitLaunch.localPython,
    localOfficeReady: false,
  })
  assert.equal(partialBundledLocalView.officeSource, 'local')
  assert.equal(partialBundledLocalView.officeLibraries, 'unavailable')

  // B1 / Gap 3: Real Python + real venv execution of LOCAL_OFFICE_PROBE_SCRIPT must never misreport PEP 668 inside venv.
  const realPythonProbe = runtimeMod.detectLocalPython({ env: process.env, excludeDirs: [bundledBinDir, systemBinDir, oldBinDir] })
  if (realPythonProbe.kind === 'found') {
    const realDetails = runtimeMod.probeLocalOfficeDetails(realPythonProbe.path, process.env)
    assert.equal(typeof realDetails.externallyManaged, 'boolean')
    const venvDir = join(scratch, 'real-py-venv')
    const venvRes = spawnSync(realPythonProbe.path, ['-m', 'venv', '--without-pip', venvDir], { stdio: 'pipe', timeout: 15_000 })
    if (venvRes.status === 0 && venvRes.error === undefined) {
      const venvPy = process.platform === 'win32'
        ? join(venvDir, 'Scripts', 'python.exe')
        : (existsSync(join(venvDir, 'bin', 'python3')) ? join(venvDir, 'bin', 'python3') : join(venvDir, 'bin', 'python'))
      assert.equal(existsSync(venvPy), true)
      const venvDetails = runtimeMod.probeLocalOfficeDetails(venvPy, process.env)
      assert.equal(venvDetails.externallyManaged, false, 'venv interpreter must never be flagged as PEP 668 externally managed')
    }
  }

  const emptyBinDir = join(scratch, 'empty-bin')
  mkdirSync(emptyBinDir, { recursive: true })
  const localMissLaunch = runtimeMod.buildAgentRuntimeLaunchEnv({
    state: localFirstState,
    baseEnv: { PATH: emptyBinDir },
    platform: 'darwin',
  })
  assert.equal(localMissLaunch.effectivePython, 'bundled')
  assert.equal(localMissLaunch.localPython?.kind, 'none')
  assert.ok(localMissLaunch.env.PATH.startsWith(bundledBinDir))

  const missingBundledState = { ...localFirstState, bundledReady: false }
  const placeholderReport = runtimeMod.buildDeviceAgentRuntimeReport(missingBundledState, { kind: 'placeholder' })
  assert.equal(placeholderReport.pythonKind, 'placeholder')
  const bundledReport = runtimeMod.buildDeviceAgentRuntimeReport(bundledState)
  assert.equal(bundledReport.pythonKind, 'bundled')
  assert.equal(bundledReport.officeLibraries, 'ready')

  const fallbackDiagnostics = runtimeMod.buildAgentRuntimeDiagnosticsView({
    state: localFirstState,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    autoImportDisabled: false,
    localPython: localMissLaunch.localPython,
  })
  assert.equal(fallbackDiagnostics.python.kind, 'bundled')
  assert.equal(fallbackDiagnostics.officeLibraries, 'ready')

  const diagnosticsView = runtimeMod.buildAgentRuntimeDiagnosticsView({
    state: rtState,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'bundled',
    autoImportDisabled: false,
  })
  assert.equal(diagnosticsView.python.kind, 'bundled')
  assert.equal(diagnosticsView.python.version, '3.12.16')
  assert.equal(diagnosticsView.officeLibraries, 'ready')
  const runtimeUi = runtimeCopyMod.describeAgentRuntime(diagnosticsView, true)
  assert.ok(runtimeUi.pythonLabel.includes('3.12.16'))
  assert.equal(runtimeUi.officeTone, 'ok')

  const debResDir = join(scratch, 'deb-res')
  mkdirSync(debResDir, { recursive: true })
  writeFileSync(join(debResDir, 'package-type'), 'deb\n', 'utf8')
  assert.equal(updaterMod.platformFeedKey('darwin', 'arm64'), 'mac-arm64')
  assert.equal(updaterMod.platformFeedKey('darwin', 'x64'), 'mac-x64')
  assert.equal(updaterMod.platformFeedKey('win32', 'x64'), 'win-x64')
  assert.equal(updaterMod.platformFeedKey('linux', 'x64'), 'linux-x64')
  assert.equal(updaterMod.platformFeedKey('linux', 'x64', debResDir), 'linux-deb-x64')
  assert.equal(updaterMod.fallbackReleaseAssetName('0.14.0', 'darwin', 'arm64'), 'dsmatrix-0.14.0-mac-arm64.dmg')
  assert.equal(updaterMod.fallbackReleaseAssetName('0.14.0', 'win32', 'x64'), 'dsmatrix-0.14.0-win-x64.exe')
  assert.equal(updaterMod.fallbackReleaseAssetName('0.14.0', 'linux', 'x64'), 'dsmatrix-0.14.0-linux-x86_64.AppImage')
  assert.equal(updaterMod.fallbackReleaseAssetName('0.14.0', 'linux', 'x64', debResDir), 'dsmatrix-0.14.0-linux-amd64.deb')

  const overlayApplied = applyProBuilderOverlay(
    { files: ['lib/main.js'], extraResources: [{ from: 'upstream/tray.ico', to: 'tray.ico' }] },
    { ...process.env, DSH_DESKTOP_UNSIGNED: '1', DSH_DESKTOP_TARGET_PLATFORM: 'win32' },
  )
  const proLibEntry = overlayApplied.files.find((entry) => typeof entry === 'object' && entry.to === 'lib')
  assert.ok(proLibEntry && Array.isArray(proLibEntry.filter), 'pro-builder-overlay must package .build pro artifacts via directory + filter')
  assert.ok(proLibEntry.filter.includes('pro-extension.mjs') && proLibEntry.filter.includes('pro-shell-preload.cjs'))
  assert.equal(proLibEntry.filter.includes('pro-preload.cjs'), false, 'pro-preload.cjs is inlined into preload-app.cjs and must not ship separately in app.asar')
  const welcomeSvgPath = join(ROOT_DIR, '.build', 'welcome-brand.svg')
  assert.ok(existsSync(welcomeSvgPath), 'missing .build/welcome-brand.svg (run pnpm run build:pro)')
  const welcomeSvgContent = readFileSync(welcomeSvgPath, 'utf8')
  assert.ok(welcomeSvgContent.includes('DSMatrix'), '.build/welcome-brand.svg must include DSMatrix branding')
  assert.ok(
    overlayApplied.files.includes('!renderer/assets/welcome-brand.svg'),
    'pro-builder-overlay must exclude upstream renderer/assets/welcome-brand.svg',
  )
  assert.ok(
    overlayApplied.files.some(
      (entry) => typeof entry === 'object'
        && entry.to === 'renderer/assets'
        && Array.isArray(entry.filter)
        && entry.filter.includes('welcome-brand.svg'),
    ),
    'pro-builder-overlay must replace renderer/assets/welcome-brand.svg with Pro branding',
  )
  const emptyBuildDir = join(scratch, 'empty-build')
  mkdirSync(emptyBuildDir, { recursive: true })
  assert.throws(
    () => applyProBuilderOverlay(
      { files: ['lib/main.js'], extraResources: [] },
      { ...process.env, DSH_PRO_REQUIRE_ARTIFACTS: '1' },
      { buildDir: emptyBuildDir },
    ),
    /missing required Pro packaging artifacts/u,
    'pro-builder-overlay must fail fast when required Pro artifacts are missing',
  )
  assert.throws(
    () => applyProBuilderOverlay(
      { files: ['lib/main.js'], extraResources: [] },
      { ...process.env, DSH_PRO_RELEASE: '1' },
      { buildDir: emptyBuildDir },
    ),
    /missing required Pro packaging artifacts/u,
    'pro-builder-overlay must still fail fast in release mode by default',
  )
  const metadataOnlyOverlay = applyProBuilderOverlay(
    { files: ['lib/main.js'], extraResources: [] },
    { ...process.env, DSH_PRO_RELEASE: '1' },
    { buildDir: emptyBuildDir, requireArtifacts: false },
  )
  assert.equal(metadataOnlyOverlay.appId, 'app.dsmatrix.desktop', 'metadata-only overlay evaluation must succeed without packaging artifacts')
  assert.ok(overlayApplied.deb.fpm.some((rule) => rule.includes('linux-package-type=/opt/DSMatrix/resources/package-type')))
  assert.ok(
    typeof overlayApplied.deb.appArmorProfile === 'string' && overlayApplied.deb.appArmorProfile.endsWith('dsmatrix-deb.apparmor'),
    'deb.appArmorProfile must stage dsmatrix-deb.apparmor into resources/apparmor-profile without being shadowed by electron-builder defaults',
  )
  assert.equal(
    overlayApplied.deb.fpm.some((rule) => rule.includes('/opt/DSMatrix/resources/apparmor-profile') || rule.includes('/etc/apparmor.d/')),
    false,
    'deb.fpm must not duplicate resources/apparmor-profile or write directly to /etc/apparmor.d/',
  )
  assert.ok(Array.isArray(overlayApplied.deb.depends) && overlayApplied.deb.depends.includes('libsecret-1-0') && overlayApplied.deb.depends.includes('apparmor'))
  assert.deepEqual(overlayApplied.appImage.executableArgs, [])
  assert.ok(overlayApplied.mac.extendInfo.NSMicrophoneUsageDescription.includes('DSMatrix'))
  assert.ok(overlayApplied.extraResources.some((entry) => typeof entry === 'object' && entry.to === 'tray.ico' && entry.from.endsWith('tray-pro.ico')))
  assert.equal(overlayApplied.extraResources.some((entry) => typeof entry === 'object' && entry.to === 'policy-plugin.mjs'), false, 'unified plugin removes standalone policy-plugin.mjs resource')
  if (existsSync(join(process.cwd(), '.build', 'workbench-plugin'))) {
    assert.ok(overlayApplied.extraResources.some((entry) => typeof entry === 'object' && entry.to === 'workbench-plugin'))
  }

  // P0 hardening regression checks: non-macOS secret codec fail-closed & opt-in plaintext
  const linuxLockedCodec = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'linux',
    isEncryptionAvailable: () => false,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => false,
    allowPlaintextFallback: false,
  })
  await assert.rejects(
    async () => await linuxLockedCodec(),
    (error) => error instanceof secretCodecMod.CredentialEncryptionError
      && /GNOME Keyring/.test(error.message)
      && /KWallet/.test(error.message)
      && /libsecret-1-0/.test(error.message),
  )
  const linuxLockedCodecZh = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'linux',
    isEncryptionAvailable: () => false,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => true,
    allowPlaintextFallback: false,
  })
  await assert.rejects(
    async () => await linuxLockedCodecZh(),
    (error) => error instanceof secretCodecMod.CredentialEncryptionError
      && /GNOME Keyring/.test(error.message)
      && /libsecret-1-0/.test(error.message),
  )
  const winLockedCodec = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'win32',
    isEncryptionAvailable: () => false,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => false,
    allowPlaintextFallback: false,
  })
  await assert.rejects(
    async () => await winLockedCodec(),
    (error) => error instanceof secretCodecMod.CredentialEncryptionError && /DPAPI/.test(error.message),
  )

  const linuxOptInCodec = secretCodecMod.createPlatformSecretCodecManager({
    platform: 'linux',
    isEncryptionAvailable: () => false,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (buf) => buf.toString(),
    applicationName: 'DSMatrix',
    chinese: () => false,
    allowPlaintextFallback: true,
  })
  const plainCodec = await linuxOptInCodec()
  assert.equal(plainCodec.encrypted, false)
  assert.equal(plainCodec.open(plainCodec.seal('tok-123')), 'tok-123')

  // P0 hardening regression checks: updater URL allowlist, SHA-256, filename sanitization, macOS rollback script & mandatory update
  const validSha = 'a'.repeat(64)
  assert.equal(updaterMod.isValidSha256(validSha), true)
  assert.equal(updaterMod.isValidSha256('not-a-sha256'), false)
  assert.equal(
    updaterMod.validateUpdateUrl('https://github.com/bruc3van/dsmatrix/releases/download/v0.15.0/app.dmg'),
    'https://github.com/bruc3van/dsmatrix/releases/download/v0.15.0/app.dmg',
  )
  assert.throws(
    () => updaterMod.validateUpdateUrl('http://github.com/bruc3van/dsmatrix/releases/download/v0.15.0/app.dmg'),
    /HTTPS/i,
  )
  assert.throws(
    () => updaterMod.validateUpdateUrl('http://10.188.199.22:8080/v1/client-updates/dsmatrix-latest.json', { allowHttpLoopback: true }),
    /HTTPS/i,
  )
  assert.equal(
    updaterMod.validateUpdateUrl('http://10.188.199.22:8080/v1/client-updates/dsmatrix-latest.json', {
      allowHttpOrigins: new Set(['http://10.188.199.22:8080']),
    }),
    'http://10.188.199.22:8080/v1/client-updates/dsmatrix-latest.json',
  )
  assert.throws(
    () => updaterMod.validateUpdateUrl('https://evil.example/app.dmg', { allowedHosts: updaterMod.DEFAULT_ALLOWED_UPDATE_HOSTS }),
    /allowed|host/i,
  )

  // Intranet HTTP signed feed integration & enterprise X.509 CA verification checks.

  Object.assign(ctx, { bundledRuntime, clientHome, diagnosticsView, enterpriseIndexMod, ipcChannelsMod, ipcValidationMod, legacyDir, marketMod, missingBundledState, policyCacheMod, reconcileMod, runtimeMod, secretCodecMod, shellMod, updaterMod })
}
