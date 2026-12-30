import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { verifySandboxedPreloadBundle } from '../../lib/verify-sandboxed-preload.mjs'
import { ROOT_DIR, scratch } from './harness.mjs'

export async function runDialogsAndPreloadPhase(ctx) {
  const { enterpriseIndexMod, errorHtml, ipcChannelsMod, onboardingHtml, policyCacheMod, reconcileMod, shellMod } = ctx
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
    readFileSync(join(ROOT_DIR, 'src', 'pro', 'shell-dialogs.ts'), 'utf8'),
    readFileSync(join(ROOT_DIR, 'src', 'pro', 'window-lifecycle.ts'), 'utf8'),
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
  const shellDialogsSource = readFileSync(join(ROOT_DIR, 'src', 'pro', 'shell-dialogs.ts'), 'utf8')
  const confirmModalStart = shellDialogsSource.indexOf('const openShellConfirmModal =')
  assert.ok(confirmModalStart >= 0, 'openShellConfirmModal must be defined in src/pro/shell-dialogs.ts')
  const confirmModalEnd = shellDialogsSource.indexOf('const enforceMandatoryUpdateModal =', confirmModalStart)
  assert.ok(confirmModalEnd > confirmModalStart, 'openShellConfirmModal end boundary must precede enforceMandatoryUpdateModal in src/pro/shell-dialogs.ts')
  const confirmModalSource = shellDialogsSource.slice(confirmModalStart, confirmModalEnd)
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
    const { sanitizedElectronEnv } = await import('../../lib/electron-env.mjs')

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
}
