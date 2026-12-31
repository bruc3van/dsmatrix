import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifySandboxedPreloadBundle } from './lib/verify-sandboxed-preload.mjs'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const UPSTREAM_DESKTOP_DIR = join(ROOT_DIR, 'upstream', 'deepseek-harness', 'apps', 'desktop')

function assert(condition, message) {
  if (!condition) throw new Error(`smoke-upstream-desktop: ${message}`)
}

const MAC_CPU_TYPE = {
  arm64: 0x0100000c,
  x64: 0x01000007,
}

export const REQUIRED_DISABLED_OVERLAY_IDS = [
  'remote-config',
  'desktop-product-telemetry',
  'product-analytics',
  'otel',
  'session-telemetry-otel',
  'session-log-deepseek',
  'command-feedback',
  'message-feedback',
  'ui-message-feedback',
  'ui-settings-session-log',
]

export async function assertProOverlayDisabledEntries(overlayContent) {
  const yaml = await import('js-yaml')
  const parsed = yaml.load(overlayContent)
  assert(Array.isArray(parsed), 'pro-overlay.patch.yml must parse to a YAML array')
  for (const disabledId of REQUIRED_DISABLED_OVERLAY_IDS) {
    const entry = parsed.find((item) => item && typeof item === 'object' && item.id === disabledId)
    assert(entry !== undefined, `overlay missing disabled entry ${disabledId}`)
    assert(entry.disabled === true, `overlay entry ${disabledId} must have disabled: true (got ${String(entry.disabled)})`)
  }
}

const SUPPORTED_SMOKE_TARGETS = new Map([
  ['mac-arm64', { target: 'mac-arm64', platform: 'darwin', arch: 'arm64' }],
  ['mac-x64', { target: 'mac-x64', platform: 'darwin', arch: 'x64' }],
  ['win-x64', { target: 'win-x64', platform: 'win32', arch: 'x64' }],
  ['linux-x64', { target: 'linux-x64', platform: 'linux', arch: 'x64' }],
])

export function resolveSmokeTarget(
  argv = process.argv.slice(2),
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
) {
  let raw
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--target') {
      raw = argv[++i]
      if (!raw) throw new Error('smoke-upstream-desktop: --target requires one of mac-arm64, mac-x64, win-x64, linux-x64')
    } else if (arg.startsWith('--target=')) {
      raw = arg.slice('--target='.length)
    } else if (arg !== '--') {
      throw new Error(`smoke-upstream-desktop: unsupported argument ${JSON.stringify(arg)}`)
    }
  }
  if (raw !== undefined) {
    const matched = SUPPORTED_SMOKE_TARGETS.get(raw)
    if (matched === undefined) {
      throw new Error(`smoke-upstream-desktop: unsupported target ${JSON.stringify(raw)} (expected one of: ${[...SUPPORTED_SMOKE_TARGETS.keys()].join(', ')})`)
    }
    return matched
  }
  const envPlatform = env.DSH_DESKTOP_TARGET_PLATFORM?.trim() || hostPlatform
  const envArch = env.DSH_DESKTOP_TARGET_ARCH?.trim() || (envPlatform === 'win32' ? 'x64' : hostArch)
  const osLabel = envPlatform === 'darwin' ? 'mac' : envPlatform === 'win32' ? 'win' : envPlatform
  const candidate = `${osLabel}-${envArch}`
  const matched = SUPPORTED_SMOKE_TARGETS.get(candidate)
  if (matched === undefined) {
    throw new Error(`smoke-upstream-desktop: unsupported target ${JSON.stringify(candidate)} (expected one of: ${[...SUPPORTED_SMOKE_TARGETS.keys()].join(', ')})`)
  }
  return matched
}

export function resolveSmokeTargetArch(
  argv = process.argv.slice(2),
  env = process.env,
  hostArch = process.arch,
) {
  const resolved = resolveSmokeTarget(argv, { ...env, DSH_DESKTOP_TARGET_PLATFORM: 'darwin' }, 'darwin', hostArch)
  if (resolved.platform !== 'darwin') {
    throw new Error(`smoke-upstream-desktop: unsupported macOS target ${JSON.stringify(resolved.target)} (expected mac-arm64 or mac-x64)`)
  }
  return resolved.arch
}

export function assertMachOArch(binaryPath, targetArch) {
  const expectedCpuType = MAC_CPU_TYPE[targetArch]
  if (expectedCpuType === undefined) {
    throw new Error(`smoke-upstream-desktop: unsupported Mach-O target arch ${JSON.stringify(targetArch)}`)
  }
  const buf = readFileSync(binaryPath)
  assert(buf.length >= 8, `binary too small to inspect Mach-O header: ${binaryPath}`)
  const magicLE = buf.readUInt32LE(0)
  if (magicLE === 0xfeedfacf) {
    const cpuType = buf.readUInt32LE(4)
    assert(
      cpuType === expectedCpuType,
      `Mach-O arch mismatch for ${binaryPath}: expected ${targetArch} (0x${expectedCpuType.toString(16)}), got 0x${cpuType.toString(16)}`,
    )
    return
  }
  const magicBE = buf.readUInt32BE(0)
  if (magicBE === 0xcafebabe) {
    const nfatArch = buf.readUInt32BE(4)
    assert(buf.length >= 8 + nfatArch * 20, `truncated Fat Mach-O header: ${binaryPath}`)
    const cpuTypes = []
    for (let i = 0; i < nfatArch; i++) {
      cpuTypes.push(buf.readUInt32BE(8 + i * 20))
    }
    assert(
      cpuTypes.includes(expectedCpuType),
      `Fat Mach-O missing ${targetArch} slice (0x${expectedCpuType.toString(16)}) in ${binaryPath}; found [${cpuTypes.map((c) => `0x${c.toString(16)}`).join(', ')}]`,
    )
    return
  }
  throw new Error(`unexpected Mach-O magic in ${binaryPath}: 0x${magicLE.toString(16)}`)
}

function defaultAppBundle({ target, platform, arch }) {
  const pkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'))
  const artifactsDir = join(UPSTREAM_DESKTOP_DIR, '.desktop-build', 'targets', target, 'unsigned-artifacts')
  const expectedVersion = process.env.DSH_PRO_APP_VERSION?.trim() || pkg.version
  if (platform === 'darwin') {
    const archDir = arch === 'arm64' ? 'mac-arm64' : 'mac'
    const appPath = join(artifactsDir, archDir, 'DSMatrix.app')
    return {
      appPath,
      resources: join(appPath, 'Contents', 'Resources'),
      electronBin: join(appPath, 'Contents', 'MacOS', 'DSMatrix'),
      expectedVersion,
    }
  }
  if (platform === 'win32') {
    const appPath = join(artifactsDir, 'win-unpacked')
    return {
      appPath,
      resources: join(appPath, 'resources'),
      electronBin: join(appPath, 'DSMatrix.exe'),
      expectedVersion,
    }
  }
  const appPath = join(artifactsDir, 'linux-unpacked')
  return {
    appPath,
    resources: join(appPath, 'resources'),
    electronBin: join(appPath, 'dsmatrix'),
    expectedVersion,
  }
}

function readPlistJson(plistPath) {
  const stdout = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' })
  return JSON.parse(stdout)
}

function findCuaHelperBundles(dshUnpackedRoot) {
  const base = join(dshUnpackedRoot, 'node_modules', '@deepseek-ai', 'dsh-cua-macos', 'native', 'bin')
  const bundles = []
  for (const archDir of readdirSync(base)) {
    const archPath = join(base, archDir)
    const currentPath = join(archPath, 'current.json')
    if (!existsSync(currentPath)) continue
    const { bundle } = JSON.parse(readFileSync(currentPath, 'utf8'))
    const appPath = join(archPath, bundle, 'DSH Computer Use.app')
    if (existsSync(appPath)) bundles.push(appPath)
  }
  return bundles
}

export function readAsarHeader(asarPath) {
  const buf = readFileSync(asarPath)
  // Chromium Pickle aligns the header string payload to 4-byte boundaries; payload starts at byte 8.
  const headerPickleSize = buf.readUInt32LE(4)
  const headerSize = buf.readUInt32LE(12)
  const header = JSON.parse(buf.subarray(16, 16 + headerSize).toString('utf8'))
  return { buf, dataOffset: 8 + headerPickleSize, header }
}

export function readAsarText(asar, fileParts) {
  let node = asar.header
  for (const part of fileParts) {
    node = node?.files?.[part]
    if (!node) return undefined
  }
  const offset = Number(node.offset)
  return asar.buf.subarray(asar.dataOffset + offset, asar.dataOffset + offset + node.size).toString('utf8')
}

async function verifyDesktopHostOverlayAndSubprocess({ electronBin, dshRoot, primaryRuntime, proOverlay, workbenchEntryPath }) {
  const subprocessEntry = pathToFileURL(join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-subprocess', 'lib', 'index.js')).href
  const probeScript = [
    `const { scrubbedParentEnv } = await import(${JSON.stringify(subprocessEntry)});`,
    "const scrubbed = scrubbedParentEnv();",
    "if (Object.hasOwn(scrubbed, 'ELECTRON_RUN_AS_NODE')) {",
    "  throw new Error('ELECTRON_RUN_AS_NODE leaked in scrubbedParentEnv');",
    '}',
    "console.log('subprocess-env-ok');",
  ].join('\n')

  const scratch = mkdtempSync(join(tmpdir(), 'dsmatrix-smoke-'))
  let child = null
  try {
    const probePath = join(scratch, 'probe.mjs')
    writeFileSync(probePath, probeScript, 'utf8')
    const probeOut = execFileSync(electronBin, ['--expose-internals', probePath], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    assert(probeOut.includes('subprocess-env-ok'), 'ELECTRON_RUN_AS_NODE check failed')

    const dshHome = join(scratch, 'dsh-home')
    const profileDir = join(dshHome, 'profiles', 'desktop')
    mkdirSync(profileDir, { recursive: true })

    const hostEntry = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
    const officialBundlesEntry = pathToFileURL(join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-official-bundles', 'lib', 'index.js')).href
    const initBundlesScript = `import { PROFILE_TEMPLATES } from ${JSON.stringify(officialBundlesEntry)}; console.log(JSON.stringify([...PROFILE_TEMPLATES.web.bundles, '@deepseek-ai/dsh-desktop-host']));`
    const initScriptPath = join(scratch, 'bundles.mjs')
    writeFileSync(initScriptPath, initBundlesScript, 'utf8')
    const bundlesJson = execFileSync(electronBin, ['--expose-internals', initScriptPath], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    }).trim()
    writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-desktop-runtime', private: true, version: '0.0.0', dsh: { profile: { bundles: JSON.parse(bundlesJson) } } }),
      'utf8',
    )
    const workbenchOverlay = join(scratch, 'workbench-overlay.patch.yml')
    writeFileSync(
      workbenchOverlay,
      `- insert:\n    - id: dsmatrix-workbench\n      name: ${JSON.stringify(workbenchEntryPath.replaceAll('\\', '/'))}\n`,
      'utf8',
    )
    const secret = randomBytes(32).toString('base64url')
    const ready = await new Promise((resolveReady, rejectReady) => {
      child = spawn(
        electronBin,
        ['--expose-internals', hostEntry, dshRoot, profileDir, primaryRuntime, '--patch-file', proOverlay, '--patch-file', workbenchOverlay],
        {
          cwd: profileDir,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            DSH_HOME: dshHome,
            HOME: scratch,
            USERPROFILE: scratch,
            DSH_CLIENT_VERSION: '0.4.0-rc.2',
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          detached: process.platform !== 'win32',
        },
      )
      let stderr = ''
      let readyMsg = null
      let settled = false
      let shutdownTimer
      const settleResolve = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (shutdownTimer) clearTimeout(shutdownTimer)
        resolveReady(value)
      }
      const settleReject = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (shutdownTimer) clearTimeout(shutdownTimer)
        rejectReady(error)
      }
      child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
      const timer = setTimeout(() => {
        forceKillProcessTree(child)
        settleReject(new Error(`desktop-host timed out waiting for ready; stderr=${stderr}`))
      }, 45_000)

      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'starting') {
          child.send({ type: 'desktop-auth', secret })
        } else if (msg.type === 'ready') {
          readyMsg = msg
          clearTimeout(timer)
          child.send({ type: 'shutdown' })
          shutdownTimer = setTimeout(() => {
            forceKillProcessTree(child)
          }, 5_000)
          shutdownTimer.unref()
        } else if (msg.type === 'fatal') {
          forceKillProcessTree(child)
          settleReject(new Error(`desktop-host fatal: ${msg.message}\n${msg.diagnostic ?? stderr}`))
        }
      })
      child.once('error', (error) => {
        settleReject(error)
      })
      child.once('close', (code, signal) => {
        if (readyMsg !== null) {
          settleResolve(readyMsg)
          return
        }
        settleReject(new Error(`desktop-host exited early with ${String(code ?? signal)}; stderr=${stderr}`))
      })
    })
    assert(typeof ready.url === 'string' && ready.url.startsWith('http://127.0.0.1:'), `unexpected host url: ${String(ready.url)}`)
  } finally {
    if (child) {
      forceKillProcessTree(child)
      await waitForProcessExit(child, 5_000)
    }
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

function forceKillProcessTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  if (process.platform === 'win32' && typeof proc.pid === 'number') {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(proc.pid)], { stdio: 'ignore' })
    return
  }
  if (typeof proc.pid === 'number') {
    try {
      process.kill(-proc.pid, 'SIGKILL')
      return
    } catch (err) {
      if (err?.code === 'ESRCH') return
    }
  }
  try {
    proc.kill('SIGKILL')
  } catch (_alreadyExited) {
    // Process exited between status check and kill signal.
  }
}

function waitForProcessExit(proc, maxWaitMs = 5_000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve()
  }
  return new Promise((resolveExit) => {
    const timer = setTimeout(resolveExit, maxWaitMs)
    timer.unref()
    proc.once('close', () => {
      clearTimeout(timer)
      resolveExit()
    })
  })
}

export async function verifyPackagedDesktopWindowBoot({ electronBin, target }) {
  if (process.env.DSMATRIX_SKIP_GUI_SMOKE === '1') {
    console.log('! skipping packaged desktop window boot check (DSMATRIX_SKIP_GUI_SMOKE=1)')
    return
  }
  const [{ _electron }, { sanitizedElectronEnv }] = await Promise.all([
    import('playwright-core'),
    import('./lib/electron-env.mjs'),
  ])
  const guiScratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsmatrix-gui-smoke-')))
  const homeDir = join(guiScratch, 'home')
  const clientHome = join(guiScratch, 'dsmatrix-home')
  const dshHome = join(guiScratch, 'dsh-home')
  const userDataDir = join(guiScratch, 'user-data')
  const journalDir = join(guiScratch, 'update-journal')
  for (const dir of [homeDir, clientHome, dshHome, userDataDir, journalDir]) {
    mkdirSync(dir, { recursive: true })
  }

  const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
  const launchArgs = [
    ...(headlessLinux ? ['--ozone-platform=headless'] : []),
    `--user-data-dir=${userDataDir}`,
  ]

  let electronApp = null
  const pageErrors = []
  const consoleErrors = []
  let stderr = ''
  try {
    electronApp = await _electron.launch({
      executablePath: electronBin,
      args: launchArgs,
      cwd: homeDir,
      timeout: 60_000,
      env: sanitizedElectronEnv({
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_CONFIG_HOME: join(homeDir, '.config'),
        APPDATA: join(homeDir, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
        DSMATRIX_HOME: clientHome,
        DSH_HOME: dshHome,
        DSH_DESKTOP_UPDATE_JOURNAL_DIR: journalDir,
        DSH_DESKTOP_OPEN_DEVTOOLS: '0',
      }),
    })

    const proc = electronApp.process()
    proc?.stderr?.on('data', (chunk) => { stderr += chunk.toString() })

    const attachWindowDiagnostics = (win) => {
      win.on('pageerror', (err) => { pageErrors.push(err) })
      win.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          consoleErrors.push(`[${msg.type()}] ${msg.text()}`)
        }
      })
    }
    electronApp.on('window', attachWindowDiagnostics)
    for (const existingWin of electronApp.windows()) {
      attachWindowDiagnostics(existingWin)
    }

    const readJournalText = () => {
      if (!existsSync(journalDir)) return ''
      return readdirSync(journalDir)
        .map((file) => {
          try {
            return readFileSync(join(journalDir, file), 'utf8')
          } catch (_readFailed) {
            return ''
          }
        })
        .join('\n')
    }

    const deadline = performance.now() + 45_000
    let readyWindow = null
    let onboardingCompleted = false
    while (performance.now() < deadline) {
      const journalText = readJournalText()
      if (journalText.includes('workspace-failed')) {
        throw new Error(`packaged desktop reported workspace-failed; stderr=${stderr}`)
      }
      if (!onboardingCompleted) {
        const onboardingWin = electronApp
          .windows()
          .find((candidate) => !candidate.isClosed() && /\/onboarding(?:-[0-9a-f]+)?\.html$/u.test(candidate.url()))
        if (onboardingWin) {
          const ignoreTargetClosed = (err) => {
            if (!/Target page, context or browser has been closed/u.test(String(err?.message ?? err))) {
              throw err
            }
          }
          await onboardingWin.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(ignoreTargetClosed)
          if (!onboardingWin.isClosed()) {
            const closedPromise = onboardingWin.waitForEvent('close', { timeout: 15_000 })
            await onboardingWin.locator('#personal-btn').waitFor({ state: 'visible', timeout: 10_000 }).catch(ignoreTargetClosed)
            if (!onboardingWin.isClosed()) {
              await onboardingWin.locator('#personal-btn').click({ timeout: 5_000 }).catch(ignoreTargetClosed)
            }
            const closedQuickly = await Promise.race([
              closedPromise.then(() => true, () => false),
              new Promise((resolveWait) => {
                const timer = setTimeout(() => resolveWait(false), 2_000)
                timer.unref()
              }),
            ])
            if (!closedQuickly && !onboardingWin.isClosed()) {
              // On Win32 headless sessions, the initial synthetic click during DWM topmost promotion can
              // activate the HWND without dispatching a DOM click; trigger DOM click if button was not engaged.
              await onboardingWin.evaluate(() => {
                const btn = document.getElementById('personal-btn')
                if (btn instanceof HTMLButtonElement && !btn.disabled) {
                  btn.click()
                }
              }).catch(ignoreTargetClosed)
            }
            try {
              await closedPromise
            } catch (closeErr) {
              let modalDiag = null
              if (!onboardingWin.isClosed()) {
                modalDiag = await onboardingWin.evaluate(() => ({
                  href: location.href,
                  disabled: document.getElementById('personal-btn')?.hasAttribute('disabled') ?? null,
                  status: document.getElementById('join-status')?.textContent ?? null,
                  hasShellBridge: typeof window.dsmatrixShell?.invoke === 'function',
                })).catch((evalErr) => ({ evalError: String(evalErr?.message ?? evalErr) }))
              }
              throw new Error(
                `onboarding modal did not close after choosing personal mode: ${String(closeErr?.message ?? closeErr)}; modal=${JSON.stringify(modalDiag)}; console=${JSON.stringify(consoleErrors)}; pageErrors=${JSON.stringify(pageErrors.map((e) => e.message))}; stderr=${stderr}`,
                { cause: closeErr },
              )
            }
          }
          onboardingCompleted = true
        }
      }
      const dshAppWin = electronApp.windows().find((candidate) => candidate.url().startsWith('dsh-app://'))
      if (journalText.includes('workspace-ready') && dshAppWin) {
        readyWindow = dshAppWin
        break
      }
      await new Promise((r) => setTimeout(r, 250))
    }

    assert(
      onboardingCompleted,
      `packaged desktop (${target}) did not render first-run onboarding shell window (#personal-btn)`,
    )
    assert(
      readyWindow !== null,
      `packaged desktop (${target}) did not reach workspace-ready with a dsh-app:// window within 45s; windows=${JSON.stringify(electronApp.windows().map((w) => w.url()))}; journal=${readJournalText()}; stderr=${stderr}`,
    )

    await readyWindow.waitForLoadState('domcontentloaded', { timeout: 15_000 })
    const brandNameLocator = readyWindow.locator('[data-slot="sidebar.brand.name"] .dsh_wb_brandName')
    try {
      await brandNameLocator.waitFor({ state: 'visible', timeout: 20_000 })
    } catch (brandErr) {
      const slotText = await readyWindow.evaluate(() => ({
        brandNameSlot: document.querySelector('[data-slot="sidebar.brand.name"]')?.textContent ?? null,
        hasCopyVersion: Boolean(document.querySelector('[data-copy-version]')),
        innerWidth: window.innerWidth,
        hasSidebarToggle: Boolean(document.querySelector('[data-sidebar-toggle]')),
      })).catch((evalErr) => ({ evalError: String(evalErr?.message ?? evalErr) }))
      throw new Error(
        `packaged desktop (${target}) did not render DSMatrix sidebar brand ([data-slot="sidebar.brand.name"] .dsh_wb_brandName): ${String(brandErr?.message ?? brandErr)}; slot=${JSON.stringify(slotText)}; console=${JSON.stringify(consoleErrors)}; pageErrors=${JSON.stringify(pageErrors.map((e) => e.message))}; stderr=${stderr}`,
        { cause: brandErr },
      )
    }
    const brandState = await readyWindow.evaluate(() => ({
      brandNameText: document.querySelector('[data-slot="sidebar.brand.name"] .dsh_wb_brandName')?.textContent?.trim() ?? '',
      brandNameSlotText: document.querySelector('[data-slot="sidebar.brand.name"]')?.textContent ?? '',
      hasBrandMark: Boolean(document.querySelector('[data-slot="sidebar.brand.mark"] .dsh_wb_brandMark')),
      hasCopyVersion: Boolean(document.querySelector('[data-copy-version]')),
    }))
    assert(
      brandState.brandNameText === 'DSMatrix',
      `packaged desktop (${target}) sidebar brand name expected "DSMatrix", got ${JSON.stringify(brandState)}`,
    )
    assert(
      brandState.hasBrandMark,
      `packaged desktop (${target}) sidebar brand mark (.dsh_wb_brandMark) missing: ${JSON.stringify(brandState)}`,
    )
    assert(
      !brandState.hasCopyVersion && brandState.brandNameSlotText.trim() === 'DSMatrix',
      `packaged desktop (${target}) fell back to upstream local-build brand: ${JSON.stringify(brandState)}`,
    )
    const activationErrors = consoleErrors.filter((entry) => /\bweb boot:\s*(?:warning:|\d+\s+required)|\bentr(?:y|ies) did not activate\b|@dsmatrix\/workbench-plugin:\s*(?:failed|pending|import failed)/iu.test(entry))
    assert(
      activationErrors.length === 0,
      `packaged desktop (${target}) reported web-boot plugin activation failure(s): ${JSON.stringify(activationErrors)}`,
    )
    const navIconLocator = readyWindow.locator('nav .dsh_wb_navIconWrap')
    await navIconLocator.waitFor({ state: 'visible', timeout: 15_000 })
    await navIconLocator.click({ timeout: 5_000 })
    await readyWindow.locator('.dsh_wb_page').waitFor({ state: 'visible', timeout: 15_000 })
    assert(
      !stderr.includes("No handler registered for 'dsh-desktop:"),
      `packaged desktop (${target}) emitted unregistered desktop IPC handler error in stderr: ${stderr}`,
    )
    const savedSettingsPath = join(clientHome, 'settings.json')
    assert(
      existsSync(savedSettingsPath) && JSON.parse(readFileSync(savedSettingsPath, 'utf8')).onboardingCompleted === true,
      `packaged desktop onboarding choice did not persist onboardingCompleted=true to ${savedSettingsPath}`,
    )
    const initializedProfile = join(clientHome, 'dsh', 'profiles', 'desktop', 'package.json')
    assert(
      existsSync(initializedProfile),
      `packaged desktop boot did not initialize isolated desktop profile at ${initializedProfile}`,
    )
    assert(
      pageErrors.length === 0,
      `packaged desktop window emitted uncaught pageerror(s): ${pageErrors.map((e) => e.message).join('; ')}`,
    )
  } finally {
    if (electronApp) {
      const proc = electronApp.process()
      let closeTimer = null
      try {
        await Promise.race([
          electronApp.close(),
          new Promise((_, rejectClose) => {
            closeTimer = setTimeout(() => rejectClose(new Error('electronApp.close timed out')), 10_000)
            closeTimer.unref()
          }),
        ])
      } catch (_closeFailed) {
        // Fall back to force-killing the process tree below if graceful Electron shutdown did not complete.
      } finally {
        if (closeTimer) clearTimeout(closeTimer)
      }
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        forceKillProcessTree(proc)
      }
      await waitForProcessExit(proc, 5_000)
    }
    try {
      rmSync(guiScratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
    } catch (_scratchCleanupBusy) {
      // Transient Windows file-handle release lag must not overwrite a primary assertion result.
    }
  }
}

export async function runSmoke(argv = process.argv.slice(2)) {
  const smokeTarget = resolveSmokeTarget(argv)
  const { target, platform, arch: targetArch } = smokeTarget
  assert(
    platform === process.platform,
    `target ${target} requires ${platform} host to execute packaged binary (current host: ${process.platform})`,
  )
  const { appPath, resources, electronBin, expectedVersion } = defaultAppBundle(smokeTarget)
  assert(existsSync(appPath), `missing app bundle at ${appPath}`)
  assert(existsSync(electronBin), `missing executable at ${electronBin}`)

  const proOverlay = join(resources, 'pro-overlay.patch.yml')
  const primaryRuntime = join(resources, 'runtime', 'primary-runtime')
  const dshRoot = join(resources, 'app.asar', 'dsh')
  const dshUnpackedRoot = join(resources, 'app.asar.unpacked', 'dsh')
  for (const required of [
    proOverlay,
    join(resources, 'pro-plugin-manager-guard.cjs'),
    join(resources, 'workbench-plugin', 'package.json'),
    join(resources, 'workbench-plugin', 'lib', 'index.js'),
    join(resources, 'workbench-plugin', 'lib', 'client.js'),
    join(resources, 'knowledge-plugin', 'package.json'),
    join(resources, 'knowledge-plugin', 'lib', 'index.js'),
    join(resources, 'knowledge-plugin', 'lib', 'client.js'),
    join(resources, 'bundled-plugins', 'dsh-market-pro', 'package.json'),
    join(resources, 'NOTICE'),
    join(resources, 'pro-icons'),
    join(primaryRuntime, 'runtime.json'),
    dshUnpackedRoot,
  ]) {
    assert(existsSync(required), `missing packaged resource: ${required}`)
  }

  let helperCount = 0
  if (platform === 'darwin') {
    const contents = join(appPath, 'Contents')
    assertMachOArch(electronBin, targetArch)

    const plist = readPlistJson(join(contents, 'Info.plist'))
    assert(plist.CFBundleIdentifier === 'app.dsmatrix.desktop', `unexpected CFBundleIdentifier: ${plist.CFBundleIdentifier}`)
    assert(plist.CFBundleName === 'DSMatrix', `unexpected CFBundleName: ${plist.CFBundleName}`)
    assert(plist.CFBundleShortVersionString === expectedVersion, `unexpected CFBundleShortVersionString: ${plist.CFBundleShortVersionString} !== ${expectedVersion}`)
    const schemes = (plist.CFBundleURLTypes ?? []).flatMap((item) => item.CFBundleURLSchemes ?? [])
    assert(schemes.includes('dsmatrix') && !schemes.includes('dsh'), `unexpected URL schemes: ${JSON.stringify(schemes)}`)

    const frameForwarding = join(resources, 'app.asar.unpacked', 'lib', 'native', `darwin-${targetArch}`, 'frame-forwarding.node')
    const cuaAnimator = join(dshUnpackedRoot, 'node_modules', '@deepseek-ai', 'dsh-cua-animations', 'native', 'bin', `darwin-${targetArch}`, 'dsh-cua-animator')
    for (const required of [frameForwarding, cuaAnimator]) {
      assert(existsSync(required), `missing macOS packaged resource: ${required}`)
    }

    execFileSync('/usr/bin/codesign', ['--verify', '--strict', appPath], { stdio: 'pipe' })
    const helperBundles = findCuaHelperBundles(dshUnpackedRoot)
    const expectedArchDir = `darwin-${targetArch}`
    assert(
      helperBundles.length === 1 && helperBundles[0].includes(expectedArchDir),
      `expected 1 ${expectedArchDir} DSH Computer Use.app helper bundle, found ${JSON.stringify(helperBundles)}`,
    )
    const cuaBinDirs = readdirSync(join(dshUnpackedRoot, 'node_modules', '@deepseek-ai', 'dsh-cua-macos', 'native', 'bin'))
    assert(
      cuaBinDirs.length === 1 && cuaBinDirs[0] === expectedArchDir,
      `expected only ${expectedArchDir} under dsh-cua-macos/native/bin, found ${JSON.stringify(cuaBinDirs)}`,
    )
    for (const helper of helperBundles) {
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', helper], { stdio: 'pipe' })
      execFileSync('/usr/bin/xcrun', ['stapler', 'validate', helper], { stdio: 'pipe' })
    }
    helperCount = helperBundles.length
  }

  const overlayContent = readFileSync(proOverlay, 'utf8')
  await assertProOverlayDisabledEntries(overlayContent)

  const runtimeManifest = JSON.parse(readFileSync(join(primaryRuntime, 'runtime.json'), 'utf8'))
  for (const pkg of ['defusedxml', 'pdfplumber', 'reportlab', 'matplotlib']) {
    assert(Object.hasOwn(runtimeManifest.pythonPackages, pkg), `primary-runtime missing ${pkg}`)
  }

  const pythonBin = platform === 'win32'
    ? join(primaryRuntime, 'dependencies', 'python', 'python.exe')
    : join(primaryRuntime, 'dependencies', 'python', 'bin', 'python3')
  const pythonScratch = mkdtempSync(join(tmpdir(), 'dsmatrix-python-smoke-'))
  const pythonEnv = platform === 'win32'
    ? {
        SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
        PATH: '',
        TEMP: pythonScratch,
        TMP: pythonScratch,
        MPLCONFIGDIR: pythonScratch,
      }
    : {
        PATH: '',
        TMPDIR: pythonScratch,
        MPLCONFIGDIR: pythonScratch,
      }
  try {
    execFileSync(
      pythonBin,
      ['-I', '-B', '-c', 'import defusedxml, pdfplumber, reportlab, matplotlib, numpy, pandas, docx, pptx, openpyxl, PIL, lxml, xlsxwriter, pypdf'],
      { env: pythonEnv, stdio: 'pipe' },
    )
  } finally {
    rmSync(pythonScratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }

  const workbenchEntryPath = join(resources, 'workbench-plugin', 'lib', 'index.js')
  const appAsarPath = join(resources, 'app.asar')
  const asar = readAsarHeader(appAsarPath)
  assert(Boolean(asar.header.files?.lib?.files?.['pro-extension.mjs']), 'app.asar missing lib/pro-extension.mjs')
  assert(Boolean(asar.header.files?.lib?.files?.['pro-shell-preload.cjs']), 'app.asar missing lib/pro-shell-preload.cjs')
  const preloadAppText = readAsarText(asar, ['lib', 'preload-app.cjs']) ?? ''
  await verifySandboxedPreloadBundle(preloadAppText, { label: 'app.asar lib/preload-app.cjs' })
  const welcomeBrandSvg = readAsarText(asar, ['renderer', 'assets', 'welcome-brand.svg'])
  assert(typeof welcomeBrandSvg === 'string', 'app.asar missing renderer/assets/welcome-brand.svg')
  assert(welcomeBrandSvg.includes('DSMatrix'), 'app.asar renderer/assets/welcome-brand.svg missing DSMatrix branding')
  assert(!welcomeBrandSvg.includes('clip0_2141_5628'), 'app.asar renderer/assets/welcome-brand.svg still contains upstream DeepSeek Harness artwork')

  await verifyDesktopHostOverlayAndSubprocess({ electronBin, dshRoot, primaryRuntime, proOverlay, workbenchEntryPath })
  await verifyPackagedDesktopWindowBoot({ electronBin, target })
  console.log(`smoke-upstream-desktop ok (target=${target}, app=${appPath}, version=${expectedVersion}, helpers=${helperCount})`)
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await runSmoke()
}
