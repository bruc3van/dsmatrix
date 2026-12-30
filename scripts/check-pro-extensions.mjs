import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { deflateRawSync, gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { verifySandboxedPreloadBundle } from './lib/verify-sandboxed-preload.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'dsmatrix-pro-ext-'))

async function bundleAndImport(relPath, outName, extraOptions = {}) {
  const out = join(scratch, `${outName}.mjs`)
  await build({
    entryPoints: [join(ROOT_DIR, relPath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['electron'],
    outfile: out,
    logLevel: 'silent',
    ...extraOptions,
  })
  return import(pathToFileURL(out).href)
}

describe('pro extensions integration', () => {
test('pro desktop hooks, data home, network, runtime, updater, shell pages, and Electron 302 updater probe', async () => {
try {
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
  const { applyProBuilderOverlay } = await import('./pro-builder-overlay.mjs')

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
    readFileSync(join(ROOT_DIR, 'src/pro/ipc-handlers.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src/pro/shell-pages/modal-controller.ts'), 'utf8'),
  ].join('\n')
  assert.match(extFixSource, /openShellModal\('error',\s*\{\s*replace:\s*true\s*\}\)/, 'C1-3: fatal error must replace existing shell modal')
  assert.match(extFixSource, /choice !== 'replaced'/, 'C1-3: mandatory update modal must not quit when replaced by fatal error')
  assert.match(extFixSource, /choice !== 'enterprise' && choice !== 'replaced' && !fatalErrorShowing/, 'C1-3: enterprise retired modal must not quit when replaced')
  assert.match(extFixSource, /applied:\s*!restartRequired,\s*restartRequired/, 'C1-1: proxy/registry save must report restartRequired when host env differs')
  assert.match(extFixSource, /filterApplicationMenu\s*\(/, 'enterprise mode must expose application menu filter hook')
  assert.match(extFixSource, /createEnterpriseDevToolsGuard\s*\(/, 'enterprise mode must wire web-contents-created DevTools guard')
  assert.match(extFixSource, /syncEnterprisePreBootControls\s*\(\)/, 'enterprise mode must apply pre-boot menu and DevTools guard before shell modals')
  assert.match(extFixSource, /onSecondInstance\s*\(\s*argv,\s*_workingDirectory,\s*focusPrimaryWindow\s*\)\s*\{[\s\S]*?focusAndRaisePrimaryWindow\(\s*focusPrimaryWindow\s*\)/, 'onSecondInstance must forward focusPrimaryWindow for Wayland restore')
  assert.match(extFixSource, /hasActiveTray:\s*\(\)\s*=>\s*trayController\.hasActiveTray\(\)/, 'brandingAndBridge must expose hasActiveTray for Linux close dismissal')
  assert.match(extFixSource, /onFatalError\s*\(\s*error,\s*source\s*\)\s*\{[\s\S]*?source !== 'main'[\s\S]*?isCredentialsDocumentInvalidError\(\s*error\s*\)/, 'onFatalError must intercept main and hand off invalid credentials document failures to upstream recovery')
  assert.match(extFixSource, /hasVisibleMainWindow\s*=\s*mainWindow !== undefined[\s\S]*?mainWindow\.isVisible\(\)[\s\S]*?!mainWindow\.isMinimized\(\)/, 'shell modal controller must only attach modal/parent when mainWindow is visible and not minimized')
  assert.match(extFixSource, /openShellModal\('error',\s*\{\s*replace:\s*true\s*\}\)\.then\(async \(choice\)[\s\S]*?choice === 'quit' \|\| !mainWindowRaised[\s\S]*?releaseBootKeepAlive\(true\)[\s\S]*?quitClient\(\)/, 'dismissing startup fatal error modal must stop host, release keepAlive, and quit')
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
  assert.equal((extFixSource.match(/devTools:\s*!app\.isPackaged \|\| !(?:deps\.)?enterprise\.active\(\)/g) ?? []).length, 3, 'all three internal shell BrowserWindows must disable webPreferences.devTools in packaged enterprise mode')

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
  writeFileSync(
    join(bundledRuntime, 'runtime.json'),
    JSON.stringify({ desktopVersion: '0.13.1', platform: process.platform, arch: process.arch, python: '3.12.16', pythonPackages: { pdfplumber: '0.11.0' } }),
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
    JSON.stringify({ desktopVersion: '0.13.1', platform: 'win32', arch: 'x64', python: '3.12.16', pythonPackages: { pdfplumber: '0.11.0' } }),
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

  const localOverlayPath = runtimeMod.syncAgentRuntimeOverlayPatch(clientHome, 'local')
  assert.ok(localOverlayPath && existsSync(localOverlayPath))
  const localOverlayContent = readFileSync(localOverlayPath, 'utf8')
  assert.ok(localOverlayContent.includes('id: workspace-dependencies') && localOverlayContent.includes('disabled: true'))
  assert.ok(localOverlayContent.includes('id: skill-office') && localOverlayContent.includes('pythonEnvironment: user'))

  const missingOverlayYaml = runtimeMod.renderAgentRuntimeOverlayPatchYaml('missing')
  assert.ok(missingOverlayYaml?.includes('id: workspace-dependencies') && missingOverlayYaml.includes('pythonEnvironment: user'))

  assert.equal(runtimeMod.syncAgentRuntimeOverlayPatch(clientHome, 'bundled'), undefined)
  assert.equal(existsSync(localOverlayPath), false)

  const localDiagnostics = runtimeMod.buildAgentRuntimeDiagnosticsView({
    state: localFirstState,
    enterpriseActive: false,
    enterpriseEnforced: false,
    personalPythonSource: 'auto',
    autoImportDisabled: false,
    localPython: localHitLaunch.localPython,
    localOfficeReady: false,
  })
  assert.equal(localDiagnostics.python.kind, 'local')
  assert.equal(localDiagnostics.python.version, '3.14.4')
  assert.equal(localDiagnostics.officeLibraries, 'unavailable')

  const localReportMissingOffice = runtimeMod.buildDeviceAgentRuntimeReport(localFirstState, localHitLaunch.localPython, false)
  assert.equal(localReportMissingOffice.pythonKind, 'local')
  assert.equal(localReportMissingOffice.pythonVersion, '3.14.4')
  assert.equal(localReportMissingOffice.officeLibraries, 'unavailable')
  const localReportReadyOffice = runtimeMod.buildDeviceAgentRuntimeReport(localFirstState, localHitLaunch.localPython, true)
  assert.equal(localReportReadyOffice.officeLibraries, 'ready')

  // Verify probeLocalOfficeCapabilities parses all 5 capability flags (including noisy multi-line stdout).
  if (process.platform !== 'win32') {
    const stubCapsPy = join(scratch, 'stub-caps-python.sh')
    writeFileSync(stubCapsPy, '#!/bin/sh\necho "sitecustomize banner"\necho "DSMATRIX_CAPS:1,1,1,0,1"\n', { mode: 0o755 })
    const caps = runtimeMod.probeLocalOfficeCapabilities(stubCapsPy)
    assert.deepEqual(caps, { word: true, excel: true, ppt: true, pdf: false, data: true })
    assert.equal(runtimeMod.probeLocalOfficeLibraries(stubCapsPy), true)
    const stubPlainPy = join(scratch, 'stub-caps-plain.sh')
    writeFileSync(stubPlainPy, '#!/bin/sh\necho "1,1,1,0,1"\n', { mode: 0o755 })
    assert.deepEqual(runtimeMod.probeLocalOfficeCapabilities(stubPlainPy), caps)
    const partialDiag = runtimeMod.buildAgentRuntimeDiagnosticsView({
      state: localFirstState,
      enterpriseActive: false,
      enterpriseEnforced: false,
      personalPythonSource: 'auto',
      autoImportDisabled: false,
      localPython: localHitLaunch.localPython,
      localOfficeReady: true,
      localOfficeCapabilities: caps,
    })
    assert.deepEqual(partialDiag.capabilities, caps)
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
  {
    const { createHash } = await import('node:crypto')
    const { createServer: createHttpServer } = await import('node:http')
    const { generateOrganizationKey, signClientUpdateFeed } = await import('@dsmatrix/protocol')
    const { buildNodeCaEnv, verifyPeerCertificateAgainstCa } = await import('../src/pro/enterprise/tls-ca.ts')
    const { generateTestCaAndLeaf, generateTestThreeTierChain } = await import('./lib/test-x509.mjs')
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
  const enterpriseHtml = shellMod.renderEnterpriseLoginHtml({ chinese: true, dark: false })
  for (const chinese of [true, false]) {
    const options = { chinese, dark: false }
    const prompt = chinese ? '请输入组织管理员提供的加入地址' : 'Enter the join address from your admin'
    for (const html of [shellMod.renderOnboardingHtml(options), shellMod.renderEnterpriseLoginHtml(options)]) {
      assert.ok(html.includes('placeholder="' + prompt + '"'))
      assert.doesNotMatch(html, /placeholder="https?:/)
    }
  }
  const lockedEnterpriseHtml = shellMod.renderEnterpriseLoginHtml({
    chinese: true,
    dark: false,
    orgName: 'Acme Corp',
    serverUrl: 'https://dsh.acme.example',
    personalAllowed: false,
    lockedServer: true,
  })
  const confirmHtml = shellMod.renderConfirmDialogHtml({
    chinese: true,
    dark: false,
    eyebrow: '加入企业组织',
    title: '加入企业组织',
    message: '确认加入「Acme <Corp>」？',
    badge: 'https://dsh.acme.example',
    detail: '将在浏览器中打开登录页',
    tone: 'default',
    buttons: [
      { label: '取消', variant: 'secondary' },
      { label: '继续并在浏览器登录', variant: 'primary' },
    ],
    defaultId: 1,
  })
  const updateHtml = shellMod.renderUpdateDialogHtml({
    chinese: true,
    dark: false,
    currentVersion: '0.13.1',
    availableVersion: '0.14.0',
    notes: '- **功能改进**：优化更新弹窗布局\n- 支持 `releaseNotesCss`',
    mandatory: true,
    phase: 'available',
  })
  assert.equal(updateHtml.includes('<div class="card">'), false, 'update modal must not wrap content in a nested card')
  assert.ok(updateHtml.includes('class="notes-scroll"'), 'update modal with notes must render .notes-scroll region')
  assert.ok(updateHtml.includes('.notes a{') || updateHtml.includes('.notes h3,.notes h4'), 'update modal must include shared releaseNotesCss rules')
  assert.equal(updateHtml.includes('当前版本 v0.13.1。'), false, 'update modal subtitle must not end with a Chinese period')
  assert.ok(updateHtml.includes('class="tag-warn"') && updateHtml.includes('必需更新'), 'mandatory update modal must show .tag-warn badge')
  assert.ok(updateHtml.includes('id="install-btn"'), 'update modal must expose #install-btn')
  const optionalUpdateHtml = shellMod.renderUpdateDialogHtml({ chinese: true, dark: false, currentVersion: '0.13.1', availableVersion: '0.14.0', phase: 'available' })
  assert.ok(optionalUpdateHtml.includes('id="later-btn"'), 'optional update modal must expose #later-btn')
  assert.ok(optionalUpdateHtml.includes(ipcChannelsMod.PRO_IPC.shellUpdateInstall))
  assert.ok(optionalUpdateHtml.includes(ipcChannelsMod.PRO_IPC.shellUpdateLater))
  assert.ok(onboardingHtml.includes(ipcChannelsMod.PRO_IPC.shellOnboardingChoose))
  assert.ok(onboardingHtml.includes(ipcChannelsMod.PRO_IPC.shellOnboardingJoin))
  assert.ok(onboardingHtml.includes('个人使用') && onboardingHtml.includes('加入组织'))
  assert.ok(onboardingHtml.includes('data-theme="light"') && onboardingHtml.includes('quitBtn.disabled = disabled') && onboardingHtml.includes('setDisabled(true)'))
  assert.ok(errorHtml.includes('data-theme="dark"'))
  assert.equal(errorHtml.includes('<div class="card">'), false, 'error modal must not wrap content in a nested card')
  const detailedErrorHtml = shellMod.renderErrorHtml({ chinese: true, dark: false, message: 'boom', detail: 'Error: ECONNREFUSED' })
  assert.ok(detailedErrorHtml.includes('class="detail-scroll"'), 'error modal with detail must render .detail-scroll region')
  assert.ok(errorHtml.includes('id="quit-app"') && errorHtml.includes("'quit'"), 'error modal must provide an explicit Quit button')
  assert.ok(errorHtml.includes(ipcChannelsMod.PRO_IPC.shellErrorAction))
  assert.equal(enterpriseHtml.includes('<div class="card">'), false, 'enterprise login modal must not wrap content in a nested card')
  assert.ok(enterpriseHtml.includes('class="actions"'), 'enterprise login modal must use right-aligned .actions bar')
  assert.ok(enterpriseHtml.includes(ipcChannelsMod.PRO_IPC.shellEnterpriseConnect))
  assert.ok(enterpriseHtml.includes(ipcChannelsMod.PRO_IPC.shellEnterpriseCancel))
  assert.ok(enterpriseHtml.includes(ipcChannelsMod.PRO_IPC.shellEnterpriseSwitchPersonal))
  assert.ok(enterpriseHtml.includes('id="waiting-note"') && enterpriseHtml.includes('id="cancel-btn"'), 'enterprise login modal must render waiting status note and cancel button')
  const clockSkewEnterpriseHtml = shellMod.renderEnterpriseLoginHtml({
    chinese: true,
    dark: false,
    serverUrl: 'https://dsh.acme.example',
    orgName: 'Acme',
    lockedServer: true,
    reasonCode: 'clock_skew',
    error: '本机系统时间与企业服务器偏差超过 5 分钟',
  })
  assert.ok(clockSkewEnterpriseHtml.includes('重试连接'), 'clock_skew locked modal must offer Retry connection button')
  assert.equal(clockSkewEnterpriseHtml.includes('const isClockSkew ='), false, 'enterprise modal inline script must not declare unused isClockSkew variable')
  const bootSplashHtml = shellMod.renderBootSplashHtml({ chinese: true, dark: false, brandName: 'DSMatrix', version: '2.0.1' })
  assert.equal(bootSplashHtml.includes('border: .5px solid var(--dsw-alias-border-l2)'), false, 'boot splash must not add square border on frameless window')
  assert.ok(updateHtml.includes('overflow-y: auto;'), 'shell modal main container must allow vertical scroll fallback on compact heights')
  const extSource = [
    readFileSync(join(ROOT_DIR, 'src', 'pro', 'extension.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src', 'pro', 'ipc-handlers.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src', 'pro', 'shell-pages', 'modal-controller.ts'), 'utf8'),
  ].join('\n')
  assert.match(
    extSource,
    /PRO_IPC\.shellEnterpriseConnect[\s\S]{0,1600}nextReadiness\.reasonCode === 'cancelled'[\s\S]{0,200}return \{ ok: false, cancelled: true \}/,
    'cancelling locked-server prepare() must preserve prior reasonCode (e.g. clock_skew) without reloading modal',
  )
  assert.ok(extSource.includes('useContentSize: true') && extSource.includes('win.setContentSize('), 'shell modals must use content sizing and resize on route reload')
  assert.ok(
    extSource.includes('resolveShellModalWindowPolicy(')
    && extSource.includes('minimizable: windowPolicy.minimizable')
    && extSource.includes('maximizable: windowPolicy.maximizable')
    && extSource.includes('modal: windowPolicy.modal')
    && extSource.includes('bringWindowToFront(activeSession.win)'),
    'openShellModal must apply resolveShellModalWindowPolicy and restore minimized window via bringWindowToFront',
  )
  assert.match(extSource, /PRO_IPC\.updateInstall[\s\S]{0,900}restoreWindowsAfterUpdateFailure\(\)/, 'settings update install failure path must restore hidden main window')
  const updaterSource = readFileSync(join(ROOT_DIR, 'src', 'pro', 'updater', 'index.ts'), 'utf8')
  assert.ok(updaterSource.includes('activeAtLock && !activeAtInspect'), 'updater must re-confirm if tasks started during macOS staging before stopping host')
  assert.equal(lockedEnterpriseHtml.includes('id="personal-btn"'), false, 'personalAllowed: false must hide Switch to Personal button')
  assert.equal(lockedEnterpriseHtml.includes('<input id="server-url"'), false, 'lockedServer: true must lock server input')
  assert.ok(lockedEnterpriseHtml.includes('https://dsh.acme.example'))
  assert.ok(confirmHtml.includes('dsmatrix-confirm:0') && confirmHtml.includes('dsmatrix-confirm:1'))
  assert.ok(confirmHtml.includes('--dsw-alias-button-primary-fill') && confirmHtml.includes('Acme &lt;Corp&gt;'))
  assert.equal(confirmHtml.includes('background: var(--dsw-alias-state-error-primary)'), false, 'confirm danger button must not use solid error fill')
  assert.match(confirmHtml, /a\.danger\s*\{[^}]*color:\s*color-mix\([^;]*--dsw-alias-state-error-primary/, 'confirm danger button must mix error text color for AA contrast')
  assert.ok(confirmHtml.includes('--dsw-alias-interactive-bg-hover-danger'), 'confirm danger button must keep hover-danger spec')
  assert.ok(confirmHtml.includes('font-variant-numeric: tabular-nums') && confirmHtml.includes('class="content-inner"') && confirmHtml.includes('--dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2)'), 'confirm dialog must expose tabular-nums, .content-inner, and l2 scrollbar tokens')
  const defaultConfirmHtml = shellMod.renderConfirmDialogHtml({
    chinese: true,
    dark: false,
    title: '检查更新',
    message: '当前已是最新版本',
    detail: 'DSMatrix v2.0.5',
    buttons: [{ label: '确定', variant: 'primary' }],
    defaultId: 0,
  })
  assert.equal(defaultConfirmHtml.includes('<div class="eyebrow">'), false, 'default confirm dialog without eyebrow must not render .eyebrow')
  assert.equal(defaultConfirmHtml.includes('class="tone-icon'), false, 'default confirm dialog must not render a tone icon')
  assert.match(defaultConfirmHtml, /\.eyebrow\s*\{[^}]*color:\s*var\(--dsw-alias-label-secondary\)/, 'confirm dialog .eyebrow must use neutral secondary label color')
  assert.doesNotMatch(defaultConfirmHtml, /\.eyebrow\s*\{[^}]*--dsw-alias-state-business-primary/, 'confirm dialog .eyebrow must not use blue business color')
  const warningConfirmHtml = shellMod.renderConfirmDialogHtml({
    chinese: true,
    dark: false,
    tone: 'warning',
    title: '提示',
    message: '注意',
    buttons: [{ label: '确定', variant: 'primary' }],
  })
  assert.ok(warningConfirmHtml.includes('class="tone-icon is-warning"') && warningConfirmHtml.includes('class="has-icon"'), 'warning confirm dialog must render warning icon')
  const errorConfirmHtml = shellMod.renderConfirmDialogHtml({
    chinese: true,
    dark: false,
    tone: 'error',
    title: '错误',
    message: '失败',
    buttons: [{ label: '确定', variant: 'primary' }],
  })
  const dangerConfirmHtml = shellMod.renderConfirmDialogHtml({
    chinese: true,
    dark: false,
    tone: 'danger',
    title: '危险操作',
    message: '确定离开？',
    buttons: [
      { label: '取消', variant: 'secondary' },
      { label: '离开', variant: 'danger' },
    ],
  })
  assert.ok(errorConfirmHtml.includes('class="tone-icon is-error"'), 'error confirm dialog must render error icon')
  assert.ok(dangerConfirmHtml.includes('class="tone-icon is-error"'), 'danger confirm dialog must render error icon')
  const confirmModalStart = extSource.indexOf('const openShellConfirmModal =')
  assert.ok(confirmModalStart >= 0, 'openShellConfirmModal must be defined in src/pro/extension.ts')
  const confirmModalEnd = extSource.indexOf('const openShellModal =', confirmModalStart)
  const confirmModalSource = extSource.slice(confirmModalStart, confirmModalEnd > confirmModalStart ? confirmModalEnd : confirmModalStart + 6000)
  assert.ok(confirmModalSource.includes('useContentSize: true') && confirmModalSource.includes('.content-inner') && confirmModalSource.includes('setContentSize(dialogWidth, fittedHeight)'), 'openShellConfirmModal must use content sizing and measure .content-inner height')
  assert.ok(shellMod.renderConfirmDialogHtml({
    chinese: false,
    dark: true,
    title: 'Confirm',
    message: 'Confirm?',
    buttons: [{ label: 'OK', variant: 'primary' }],
  }).includes('data-theme="dark"'))
  assert.ok(updateHtml.includes(ipcChannelsMod.PRO_IPC.shellUpdateInstall))
  assert.ok(updateHtml.includes(ipcChannelsMod.PRO_IPC.shellUpdateLater))
  for (const ch of ipcChannelsMod.PRO_SHELL_ALLOWED_CHANNELS) {
    assert.ok(
      onboardingHtml.includes(ch) || errorHtml.includes(ch) || enterpriseHtml.includes(ch) || updateHtml.includes(ch),
      `shell page button must invoke ${ch}`,
    )
  }

  assert.ok(reconcileMod.LOCKED_PATCH_IDS.has('ui-cua'))
  assert.ok(reconcileMod.LOCKED_PATCH_IDS.has('cua-runtime'))
  assert.ok(reconcileMod.LOCKED_PATCH_IDS.has('dsmatrix-workbench'))
  const entHome = join(scratch, 'ent-dsh-home')
  mkdirSync(join(entHome, 'profiles', 'desktop'), { recursive: true })
  const entState = {
    schema: 'dsmatrix/desired-state',
    version: 1,
    revision: 7,
    issuedAt: '2026-01-01T00:00:00Z',
    organization: { id: 'acme', name: 'Acme' },
    plugins: { blocked: ['bad-plugin'], required: [{ name: 'corp-plugin', spec: 'corp-plugin@1.0.0' }] },
    cua: { disabled: true },
  }
  const entOverlay = join(scratch, 'enterprise-locked.patch.yml')
  const applied = reconcileMod.applyDesiredState(entState, { dshHome: entHome, lockedOverlayPath: entOverlay, policyPluginAvailable: true })
  assert.equal(applied.changed, true)
  const overlayPatch = readFileSync(entOverlay, 'utf8')
  assert.ok(overlayPatch.includes('id: ui-cua') && overlayPatch.includes('disabled: true'))
  assert.ok(overlayPatch.includes('id: cua-runtime') && overlayPatch.includes('disabled: true'))
  assert.ok(overlayPatch.includes('id: dsmatrix-workbench') && overlayPatch.includes('enterprise: true'))
  const serializedPolicy = policyCacheMod.serializeDesktopPluginPolicy(entState)
  const policyOutFile = policyCacheMod.writeDesktopPluginPolicyFile(join(scratch, 'plugin-policy.json'), serializedPolicy)
  const parsedPolicy = JSON.parse(readFileSync(policyOutFile, 'utf8'))
  assert.equal(parsedPolicy.available, true)
  assert.ok(parsedPolicy.lockedIds.includes('ui-cua'))
  assert.deepEqual(parsedPolicy.blocked, ['bad-plugin'])

  const policyKey = policyCacheMod.createDesktopPluginPolicyKey()
  const sig = policyCacheMod.computeDesktopPluginPolicyHmac(serializedPolicy, policyKey)
  assert.equal(policyCacheMod.verifyDesktopPluginPolicyHmac({ ...serializedPolicy, hmac: sig }, policyKey), true)
  assert.equal(
    policyCacheMod.verifyDesktopPluginPolicyHmac({ ...serializedPolicy, blocked: [], hmac: sig }, policyKey),
    false,
    'tampered plugin policy payload must fail HMAC verification',
  )

  assert.equal(ipcChannelsMod.PRO_IPC.enterpriseJoinPreview, 'pro:enterprise:join-preview')
  assert.equal(typeof enterpriseIndexMod.createEnterpriseController, 'function')
  assert.equal(typeof enterpriseIndexMod.applyDesiredState, 'function')
  assert.equal(typeof enterpriseIndexMod.applyEnterprisePolicy, 'function')
  assert.equal(typeof enterpriseIndexMod.ServerSession, 'function')

  const kcBundleOut = join(scratch, 'kc-combined.mjs')
  await build({
    stdin: {
      contents: [
        "export { createEnterpriseController } from './src/pro/enterprise/controller.ts'",
        "export { CredentialEncryptionError, MacKeychainAccessError } from './src/pro/security/secret-codec.ts'",
      ].join('\n'),
      resolveDir: ROOT_DIR,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['electron'],
    outfile: kcBundleOut,
    logLevel: 'silent',
  })
  const kcCombined = await import(pathToFileURL(kcBundleOut).href)

  const kcClientHome = join(scratch, 'kc-client-home')
  const kcEnterpriseDir = join(kcClientHome, 'enterprise')
  mkdirSync(kcEnterpriseDir, { recursive: true })
  writeFileSync(join(kcEnterpriseDir, 'enrollment.json'), JSON.stringify({
    schema: 'dsmatrix/enrollment',
    version: 1,
    server: 'https://enterprise.example.test',
    organization: { id: 'kc-org', name: 'KC Org' },
    keys: [{ keyId: 'k1', publicKey: 'MCowBQYDK2VwAyEAuR/4p1B3hX+F5m5o7k4q3W0c1V9z8A6d2G7j9K1L3M5=' }],
  }))
  const kcController = kcCombined.createEnterpriseController({
    clientHome: kcClientHome,
    managedDir: join(scratch, 'kc-managed-empty'),
    clientVersion: '2.0.4',
    chinese: () => true,
    policyPluginAvailable: () => true,
    secrets: () => Promise.reject(new kcCombined.MacKeychainAccessError('keychain denied', { restartRequired: true })),
    openBrowser: async () => undefined,
    runPluginCommand: async () => ({ ok: true, output: '' }),
    dshVersion: () => '0.4.0-rc.2',
    log: () => undefined,
  })
  assert.equal(kcController.needsStartupSecrets(), false, 'needsStartupSecrets is false without session.json')
  writeFileSync(join(kcEnterpriseDir, 'session.json'), JSON.stringify({ server: 'https://enterprise.example.test', sealed: 'deadbeef' }))
  assert.equal(kcController.needsStartupSecrets(), true, 'needsStartupSecrets is true with session.json')
  const nonInteractiveReadiness = await kcController.prepare(false)
  assert.equal(nonInteractiveReadiness.kind, 'blocked')
  assert.equal(nonInteractiveReadiness.title, '需要钥匙串访问权限')
  assert.match(nonInteractiveReadiness.reason, /钥匙串/u)
  const interactiveReadiness = await kcController.prepare(true)
  assert.equal(interactiveReadiness.kind, 'sign-in')
  assert.match(interactiveReadiness.reason, /钥匙串/u)
  await kcController.signOut()
  assert.equal(existsSync(join(kcEnterpriseDir, 'session.json')), false, 'signOut clears session.json even when keychain is denied')
  kcController.stop()

  for (const [isChinese, expectedTitle] of [
    [true, '凭据加密服务不可用'],
    [false, 'Credential encryption unavailable'],
  ]) {
    const genericClientHome = join(scratch, isChinese ? 'generic-cred-zh' : 'generic-cred-en')
    const genericEnterpriseDir = join(genericClientHome, 'enterprise')
    mkdirSync(genericEnterpriseDir, { recursive: true })
    writeFileSync(join(genericEnterpriseDir, 'enrollment.json'), JSON.stringify({
      schema: 'dsmatrix/enrollment',
      version: 1,
      server: 'https://enterprise.example.test',
      organization: { id: 'cred-org', name: 'Cred Org' },
      keys: [{ keyId: 'k1', publicKey: 'MCowBQYDK2VwAyEAuR/4p1B3hX+F5m5o7k4q3W0c1V9z8A6d2G7j9K1L3M5=' }],
    }))
    writeFileSync(join(genericEnterpriseDir, 'session.json'), JSON.stringify({ server: 'https://enterprise.example.test', sealed: 'deadbeef' }))
    const genericController = kcCombined.createEnterpriseController({
      clientHome: genericClientHome,
      managedDir: join(scratch, isChinese ? 'generic-managed-zh' : 'generic-managed-en'),
      clientVersion: '2.0.4',
      chinese: () => isChinese,
      policyPluginAvailable: () => true,
      secrets: () => Promise.reject(new kcCombined.CredentialEncryptionError('dpapi unavailable')),
      openBrowser: async () => undefined,
      runPluginCommand: async () => ({ ok: true, output: '' }),
      dshVersion: () => '0.4.0-rc.2',
      log: () => undefined,
    })
    const genericReadiness = await genericController.prepare(false)
    assert.equal(genericReadiness.kind, 'blocked')
    assert.equal(genericReadiness.title, expectedTitle)
    if (isChinese) {
      assert.match(genericReadiness.reason, /凭据加密服务/u)
    } else {
      assert.equal(genericReadiness.reason, 'dpapi unavailable')
    }
    genericController.stop()
  }

  const upstreamDir = join(ROOT_DIR, 'upstream', 'deepseek-harness')
  const upstreamDesktopDir = join(upstreamDir, 'apps', 'desktop')
  const preloadAppJsPath = join(upstreamDesktopDir, 'lib', 'types', 'preload-app.js')
  const stagedProPreloadPath = join(upstreamDesktopDir, 'lib', 'types', 'pro-preload.cjs')
  assert.ok(
    existsSync(preloadAppJsPath),
    `missing ${preloadAppJsPath} (run pnpm run prepare:upstream-host first)`,
  )
  assert.ok(
    existsSync(stagedProPreloadPath),
    `missing ${stagedProPreloadPath} (run pnpm run build:pro first)`,
  )
  const bundleResult = spawnSync(
    'corepack',
    ['pnpm', '--filter', '@deepseek-ai/dsh-desktop', 'run', 'bundle'],
    {
      cwd: upstreamDir,
      env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
      shell: process.platform === 'win32',
      stdio: 'inherit',
    },
  )
  assert.equal(
    bundleResult.status,
    0,
    `@deepseek-ai/dsh-desktop bundle failed with status ${String(bundleResult.status ?? bundleResult.signal)}`,
  )
  const bundledPreloadApp = readFileSync(join(upstreamDesktopDir, 'lib', 'preload-app.cjs'), 'utf8')
  await verifySandboxedPreloadBundle(bundledPreloadApp, { label: 'apps/desktop/lib/preload-app.cjs' })

  // Real Electron main-process regression test: net.request follows validated 302 redirects
  // (both loopback HTTP and enterprise custom-CA HTTPS) and rejects forbidden redirects with clear errors.
  {
    const { spawn: spawnElectron } = await import('node:child_process')
    const { createHash: createHashElectron, generateKeyPairSync: genTlsKey, sign: signTls } = await import('node:crypto')
    const { default: electronBin } = await import('electron')
    const { sanitizedElectronEnv } = await import('./lib/electron-env.mjs')

    // Chromium/BoringSSL does not negotiate Ed25519 TLS leaf certificates; build an ECDSA P-256 test CA + leaf.
    const buildP256TestCaAndLeaf = () => {
      const derLen = (n) => {
        if (n < 0x80) return Buffer.from([n])
        const b = []
        for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff)
        return Buffer.from([0x80 | b.length, ...b])
      }
      const tag = (t, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([t]), derLen(body.length), body]) }
      const seq = (...p) => tag(0x30, ...p)
      const set = (...p) => tag(0x31, ...p)
      const ctx = (n, ...p) => tag(0xa0 | n, ...p)
      const derInt = (buf) => tag(0x02, (buf[0] & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), buf]) : buf)
      const oid = (s) => {
        const nums = s.split('.').map(Number)
        const out = [nums[0] * 40 + nums[1]]
        for (let i = 2; i < nums.length; i += 1) {
          const enc = []
          let v = nums[i]
          enc.unshift(v & 0x7f)
          v >>= 7
          while (v > 0) { enc.unshift((v & 0x7f) | 0x80); v >>= 7 }
          out.push(...enc)
        }
        return tag(0x06, Buffer.from(out))
      }
      const utf8 = (s) => tag(0x0c, Buffer.from(s, 'utf8'))
      const octet = (b) => tag(0x04, b)
      const bitStr = (b) => tag(0x03, Buffer.concat([Buffer.from([0]), b]))
      const bool = (v) => tag(0x01, Buffer.from([v ? 0xff : 0x00]))
      const genTime = (d) => {
        const p = (n) => String(n).padStart(2, '0')
        return tag(0x18, Buffer.from(`${String(d.getUTCFullYear())}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, 'ascii'))
      }
      const rdn = (cn) => seq(set(seq(oid('2.5.4.3'), utf8(cn))))
      const ecdsaSha256 = () => seq(oid('1.2.840.10045.4.3.2'))
      const toPem = (der) => `-----BEGIN CERTIFICATE-----\n${(der.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----\n`
      const buildCert = ({ subjectCn, issuerCn, publicKey, signerKey, serial, isCa, sanIp }) => {
        const exts = [seq(oid('2.5.29.19'), bool(true), octet(seq(...(isCa ? [bool(true)] : []))))]
        if (sanIp) exts.push(seq(oid('2.5.29.17'), octet(seq(tag(0x87, Buffer.from(sanIp.split('.').map(Number)))))))
        const now = Date.now()
        const tbs = seq(
          ctx(0, derInt(Buffer.from([2]))),
          derInt(Buffer.from([serial])),
          ecdsaSha256(),
          rdn(issuerCn),
          seq(genTime(new Date(now - 3600_000)), genTime(new Date(now + 86_400_000))),
          rdn(subjectCn),
          publicKey.export({ type: 'spki', format: 'der' }),
          ctx(3, seq(...exts)),
        )
        const sig = signTls('sha256', tbs, signerKey)
        return toPem(seq(tbs, ecdsaSha256(), bitStr(sig)))
      }
      const caKeys = genTlsKey('ec', { namedCurve: 'prime256v1' })
      const leafKeys = genTlsKey('ec', { namedCurve: 'prime256v1' })
      return {
        caCertPem: buildCert({ subjectCn: 'DSMatrix Updater Test CA', issuerCn: 'DSMatrix Updater Test CA', publicKey: caKeys.publicKey, signerKey: caKeys.privateKey, serial: 1, isCa: true }),
        leafCertPem: buildCert({ subjectCn: '127.0.0.1', issuerCn: 'DSMatrix Updater Test CA', publicKey: leafKeys.publicKey, signerKey: caKeys.privateKey, serial: 2, isCa: false, sanIp: '127.0.0.1' }),
        leafKeyPem: leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      }
    }

    const electronUpdaterEntry = join(scratch, 'electron-updater-entry.ts')
    writeFileSync(electronUpdaterEntry, [
      `export { ProUpdater, platformFeedKey } from ${JSON.stringify(join(ROOT_DIR, 'src/pro/updater/index.ts'))}`,
      `export { normalizeTlsHost, verifyPeerCertificateAgainstCa } from ${JSON.stringify(join(ROOT_DIR, 'src/pro/enterprise/tls-ca.ts'))}`,
    ].join('\n'))
    const electronUpdaterBundle = join(scratch, 'electron-updater-bundle.mjs')
    await build({
      entryPoints: [electronUpdaterEntry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['electron'],
      outfile: electronUpdaterBundle,
      logLevel: 'silent',
    })

    const testCa = buildP256TestCaAndLeaf()
    const probeDir = join(scratch, 'electron-updater-probe')
    mkdirSync(probeDir, { recursive: true })
    const probeConfigPath = join(probeDir, 'config.json')
    const probeResultPath = join(probeDir, 'result.json')
    const probeMainPath = join(probeDir, 'main.mjs')
    const installerPayload = Buffer.from('MZ-electron-net-request-302-installer-bytes')
    const installerSha256 = createHashElectron('sha256').update(installerPayload).digest('hex')
    writeFileSync(probeConfigPath, JSON.stringify({
      caPem: testCa.caCertPem,
      leafKeyPem: testCa.leafKeyPem,
      leafCertPem: testCa.leafCertPem,
      installerBase64: installerPayload.toString('base64'),
      installerSha256,
      downloadHttpDir: join(probeDir, 'dl-http'),
      downloadHttpsDir: join(probeDir, 'dl-https'),
      resultPath: probeResultPath,
    }))
    writeFileSync(probeMainPath, `
import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { join } from 'node:path'
import { app, session } from 'electron'
import { ProUpdater, normalizeTlsHost, platformFeedKey, verifyPeerCertificateAgainstCa } from ${JSON.stringify(pathToFileURL(electronUpdaterBundle).href)}

const cfg = JSON.parse(readFileSync(${JSON.stringify(probeConfigPath)}, 'utf8'))
const installerBytes = Buffer.from(cfg.installerBase64, 'base64')
const platKey = platformFeedKey(process.platform, process.arch)
const caCerts = [new X509Certificate(cfg.caPem)]

app.setPath('userData', join(${JSON.stringify(probeDir)}, 'user-data'))

function collectChainPems(cert) {
  const issuerChainPems = []
  let cursor = cert.issuerCert
  const seen = new Set([cert.data])
  while (cursor && cursor.data && !seen.has(cursor.data) && issuerChainPems.length < 8) {
    seen.add(cursor.data)
    issuerChainPems.push(cursor.data)
    cursor = cursor.issuerCert
  }
  return { peerCertPem: cert.data, issuerChainPems }
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server.address().port
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

async function run() {
  await app.whenReady()
  const hits = []
  let httpOrigin = ''
  let httpsOrigin = ''

  const httpServer = createHttpServer((req, res) => {
    hits.push('http:' + req.url)
    if (req.url === '/feed-redirect') {
      res.writeHead(302, { location: '/dsmatrix-latest.json' }).end()
      return
    }
    if (req.url === '/dsmatrix-latest.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        version: '9.9.9',
        notes: 'electron-302-test',
        platforms: { [platKey]: { url: httpOrigin + '/installer-redirect', sha256: cfg.installerSha256 } },
      }))
      return
    }
    if (req.url === '/installer-redirect') {
      res.writeHead(302, { location: '/files/dsmatrix-9.9.9.bin' }).end()
      return
    }
    if (req.url === '/files/dsmatrix-9.9.9.bin') {
      res.writeHead(200, { 'content-length': String(installerBytes.length) }).end(installerBytes)
      return
    }
    if (req.url === '/disallowed-redirect') {
      res.writeHead(302, { location: 'http://198.51.100.42/evil.json' }).end()
      return
    }
    if (req.url === '/loop-redirect') {
      res.writeHead(302, { location: '/loop-redirect' }).end()
      return
    }
    res.writeHead(404).end()
  })

  const httpsServer = createHttpsServer({ key: cfg.leafKeyPem, cert: cfg.leafCertPem }, (req, res) => {
    hits.push('https:' + req.url)
    if (req.url === '/https-feed-redirect') {
      res.writeHead(302, { location: '/https-feed.json' }).end()
      return
    }
    if (req.url === '/https-feed.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        version: '9.9.9',
        notes: 'electron-https-ca-302-test',
        platforms: { [platKey]: { url: httpsOrigin + '/https-installer-redirect', sha256: cfg.installerSha256 } },
      }))
      return
    }
    if (req.url === '/https-installer-redirect') {
      res.writeHead(302, { location: '/https-files/dsmatrix-9.9.9.bin' }).end()
      return
    }
    if (req.url === '/https-files/dsmatrix-9.9.9.bin') {
      res.writeHead(200, { 'content-length': String(installerBytes.length) }).end(installerBytes)
      return
    }
    if (req.url === '/https-downgrade') {
      res.writeHead(302, { location: httpOrigin + '/dsmatrix-latest.json' }).end()
      return
    }
    res.writeHead(404).end()
  })

  httpOrigin = 'http://127.0.0.1:' + String(await listen(httpServer))
  httpsOrigin = 'https://127.0.0.1:' + String(await listen(httpsServer))

  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    if (request.errorCode === 0) {
      callback(-3)
      return
    }
    if (normalizeTlsHost(request.hostname) !== '127.0.0.1') {
      callback(-3)
      return
    }
    const chain = collectChainPems(request.certificate)
    const ok = verifyPeerCertificateAgainstCa({
      hostname: request.hostname,
      peerCertPem: chain.peerCertPem,
      issuerChainPems: chain.issuerChainPems,
      trustedCaCerts: caCerts,
    })
    callback(ok ? 0 : -3)
  })

  try {
    // 1. Loopback HTTP with 302 redirects on both feed check and installer download (real net.request).
    const httpUpdater = new ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: cfg.downloadHttpDir,
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => ({ feedUrl: httpOrigin + '/feed-redirect' }),
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
    })
    const httpCheck = await httpUpdater.checkForUpdates(true)
    assert.equal(httpCheck.phase, 'available', httpCheck.error ?? '')
    assert.equal(httpCheck.info?.availableVersion, '9.9.9')
    assert.equal(httpCheck.error, null)
    const httpFile = await httpUpdater.downloadInstaller()
    assert.ok(httpFile, 'expected downloaded file path')
    assert.equal(httpUpdater.getState().phase, 'downloaded')
    const httpSaved = readFileSync(httpFile)
    assert.deepEqual(httpSaved, installerBytes)
    assert.equal(createHash('sha256').update(httpSaved).digest('hex'), cfg.installerSha256)

    // 2. Enterprise custom-CA HTTPS with 302 redirects on both feed check and installer download.
    const httpsUpdater = new ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: cfg.downloadHttpsDir,
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => ({ feedUrl: httpsOrigin + '/https-feed-redirect' }),
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
    })
    const httpsCheck = await httpsUpdater.checkForUpdates(true)
    assert.equal(httpsCheck.phase, 'available', httpsCheck.error ?? '')
    assert.equal(httpsCheck.info?.availableVersion, '9.9.9')
    assert.equal(httpsCheck.error, null)
    const httpsFile = await httpsUpdater.downloadInstaller()
    assert.ok(httpsFile, 'expected HTTPS downloaded file path')
    assert.equal(httpsUpdater.getState().phase, 'downloaded')
    assert.deepEqual(readFileSync(httpsFile), installerBytes)

    // 3. Disallowed non-loopback HTTP 302 redirect surfaces validation error (not 'Redirect was cancelled').
    const disallowedUpdater = new ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: cfg.downloadHttpDir,
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => ({ feedUrl: httpOrigin + '/disallowed-redirect' }),
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
    })
    const disallowedState = await disallowedUpdater.checkForUpdates(true)
    assert.equal(disallowedState.phase, 'error')
    assert.match(disallowedState.error ?? '', /must use HTTPS/i)
    assert.equal((disallowedState.error ?? '').includes('Redirect was cancelled'), false)

    // 4. HTTPS-to-HTTP downgrade 302 redirect is refused with downgrade message.
    const downgradeUpdater = new ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: cfg.downloadHttpsDir,
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => ({ feedUrl: httpsOrigin + '/https-downgrade' }),
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
    })
    const downgradeState = await downgradeUpdater.checkForUpdates(true)
    assert.equal(downgradeState.phase, 'error')
    assert.match(downgradeState.error ?? '', /downgraded from HTTPS to HTTP/i)
    assert.equal((downgradeState.error ?? '').includes('Redirect was cancelled'), false)

    // 5. Redirect loop stops with 'too many update redirects'.
    const loopUpdater = new ProUpdater({
      currentVersion: '2.0.5',
      downloadDir: cfg.downloadHttpDir,
      loadPersistence: () => ({}),
      savePersistence: () => undefined,
      managedPolicy: () => ({ feedUrl: httpOrigin + '/loop-redirect' }),
      stopRuntimeForUpdate: async () => undefined,
      chinese: () => true,
    })
    const loopState = await loopUpdater.checkForUpdates(true)
    assert.equal(loopState.phase, 'error')
    assert.match(loopState.error ?? '', /too many update redirects/i)

    assert.ok(hits.includes('http:/feed-redirect'))
    assert.ok(hits.includes('http:/dsmatrix-latest.json'))
    assert.ok(hits.includes('http:/installer-redirect'))
    assert.ok(hits.includes('http:/files/dsmatrix-9.9.9.bin'))
    assert.ok(hits.includes('https:/https-feed-redirect'))
    assert.ok(hits.includes('https:/https-feed.json'))
    assert.ok(hits.includes('https:/https-installer-redirect'))
    assert.ok(hits.includes('https:/https-files/dsmatrix-9.9.9.bin'))

    writeFileSync(cfg.resultPath, JSON.stringify({ ok: true, hits }), 'utf8')
  } finally {
    await Promise.all([closeServer(httpServer), closeServer(httpsServer)])
  }
  app.exit(0)
}

run().catch((err) => {
  console.error(err)
  app.exit(1)
})
`)

    const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
    const electronArgs = headlessLinux ? ['--ozone-platform=headless', probeMainPath] : [probeMainPath]
    const electronResult = await new Promise((resolveProbe, rejectProbe) => {
      const child = spawnElectron(electronBin, electronArgs, {
        cwd: probeDir,
        env: sanitizedElectronEnv({ HOME: probeDir, USERPROFILE: probeDir }),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGKILL')
        rejectProbe(new Error(`electron updater 302 probe timed out after 30000ms\nstdout=${stdout}\nstderr=${stderr}`))
      }, 30_000)
      child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
      child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
      child.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectProbe(err)
      })
      child.once('close', (code, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveProbe({ code, signal, stdout, stderr })
      })
    })
    assert.equal(
      electronResult.code,
      0,
      `electron updater 302 probe failed (code=${String(electronResult.code)}, signal=${String(electronResult.signal)})\nstdout=${electronResult.stdout}\nstderr=${electronResult.stderr}`,
    )
    assert.equal(existsSync(probeResultPath), true, 'electron updater 302 probe did not write result.json')
    const probeJson = JSON.parse(readFileSync(probeResultPath, 'utf8'))
    assert.equal(probeJson.ok, true)
  }

  // Batch A4 regressions: 4-platform runtime trust, Linux AppImage sandbox check, .deb hook, macOS write preflight, Windows pending-install, telemetry overlay.
  {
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
    assert.equal(agentRtMod.buildDeviceAgentRuntimeReport(sampleState, undefined, undefined, 'darwin', 'x64').trust, 'official-signed')
    assert.equal(agentRtMod.buildDeviceAgentRuntimeReport(sampleState, undefined, undefined, 'linux', 'x64').trust, 'official-signed')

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
    const extSrc = readFileSync(join(ROOT_DIR, 'src', 'pro', 'extension.ts'), 'utf8')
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
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: false, promptRemotePlaintextHttp: false })
    const ov1 = overlaysMod.assembleHostOverlays(overlayBaseInput)
    overlayTracker.recordLaunched(ov1.contentHash)
    assert.equal(overlayTracker.needsRestart(ov1.contentHash), false)
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: true })
    const ov2 = overlaysMod.assembleHostOverlays(overlayBaseInput)
    assert.equal(overlayTracker.needsRestart(ov2.contentHash), true, 'M2-10: toggling protectSensitiveRead must change overlay hash and require restart')
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: false })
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
    writeLocalSecurityGuardrails(overlayHome, { protectSensitiveRead: false, promptRemotePlaintextHttp: false })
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
                    mainFrame: {},
                    setWindowOpenHandler() {},
                  });
                }
                isDestroyed() { return this._destroyed; }
                removeMenu() {}
                setContentSize() {}
                loadURL() { return Promise.resolve(); }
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
    const extIssue10Src = readFileSync(join(ROOT_DIR, 'src/pro/extension.ts'), 'utf8')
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
  }

  console.log('✓ check-pro-extensions ok')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
})
})
