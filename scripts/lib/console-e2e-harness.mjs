import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sanitizedElectronEnv } from './electron-env.mjs'

let cachedPlaywright = null
async function loadPlaywright() {
  if (cachedPlaywright === null) {
    cachedPlaywright = await import('playwright-core')
  }
  return cachedPlaywright
}

const DEFAULT_ROOT = resolve(import.meta.dirname, '..', '..')
const ALLOWED_ENGINES = new Set(['auto', 'chromium', 'electron'])

export const CONSOLE_CHROMIUM_LAUNCH_ARGS = [
  '--disable-gpu',
  '--no-first-run',
  '--disable-dev-shm-usage',
]

const ELECTRON_NO_THROTTLE_ARGS = [
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
]

async function safePlaywrightChromiumPath() {
  try {
    const { chromium } = await loadPlaywright()
    return chromium.executablePath()
  } catch (_playwrightBinaryUnavailable) {
    // playwright-core may not be installed or may not have a downloaded browser binary on this host.
    return ''
  }
}

function platformChromiumCandidates(platform, env) {
  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? env.PROGRAMFILES ?? ''
    const pf86 = env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'] ?? ''
    const localAppData = env.LOCALAPPDATA ?? env.LocalAppData ?? ''
    return [
      pf ? join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      pf86 ? join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      localAppData ? join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      pf86 ? join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
      pf ? join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    ].filter(Boolean)
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ]
}

export function resolveConsoleBrowserEngine({
  env = process.env,
  platform = process.platform,
  pathExists = existsSync,
  playwrightChromiumPath,
} = {}) {
  const engine = (env.DSMATRIX_CONSOLE_E2E_ENGINE ?? 'auto').trim().toLowerCase() || 'auto'
  if (!ALLOWED_ENGINES.has(engine)) {
    throw new Error(
      `console-e2e-harness: invalid DSMATRIX_CONSOLE_E2E_ENGINE ${JSON.stringify(engine)} (expected auto, chromium, or electron)`,
    )
  }
  if (engine === 'electron') {
    return { mode: 'electron', engine }
  }

  const wsEndpoint = (env.DSMATRIX_CONSOLE_E2E_WS_ENDPOINT ?? '').trim()
  if (wsEndpoint !== '') {
    return { mode: 'ws', engine, wsEndpoint }
  }

  const pwPath = playwrightChromiumPath !== undefined ? playwrightChromiumPath : ''
  const candidates = [
    (env.DSMATRIX_CONSOLE_E2E_CHROME_PATH ?? '').trim(),
    (env.CHROME_BIN ?? '').trim(),
    pwPath,
    ...platformChromiumCandidates(platform, env),
  ].filter(Boolean)

  for (const executablePath of candidates) {
    if (pathExists(executablePath)) {
      return { mode: 'chromium', engine, executablePath }
    }
  }

  if (engine === 'chromium') {
    throw new Error(
      'console-e2e-harness: DSMATRIX_CONSOLE_E2E_ENGINE=chromium requested, but no Chromium/Chrome/Edge binary was found',
    )
  }
  return { mode: 'electron', engine }
}

export async function launchSharedConsoleBrowserServer({
  env = process.env,
  platform = process.platform,
} = {}) {
  const pwPath = await safePlaywrightChromiumPath()
  const resolved = resolveConsoleBrowserEngine({
    env: { ...env, DSMATRIX_CONSOLE_E2E_WS_ENDPOINT: '' },
    platform,
    playwrightChromiumPath: pwPath,
  })
  if (resolved.mode !== 'chromium') return null
  try {
    const { chromium } = await loadPlaywright()
    return await chromium.launchServer({
      executablePath: resolved.executablePath,
      headless: true,
      args: CONSOLE_CHROMIUM_LAUNCH_ARGS,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[console-e2e] shared Chromium server unavailable (${message}); falling back to per-test browser launch`)
    return null
  }
}

function attachPageListeners(page, logConsoleErrors) {
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (error) => {
    pageErrors.push(error)
    if (logConsoleErrors) console.error('[pageerror]', error.message)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text())
      if (logConsoleErrors) console.error('[console.error]', msg.text())
    }
  })
  return { pageErrors, consoleErrors }
}

async function launchElectronWindow({ work, consoleUrl, rootDir, width, height, logConsoleErrors }) {
  const mainPath = join(work, 'console-e2e-main.cjs')
  writeFileSync(
    mainPath,
    `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(work, 'chromium'))});
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: ${String(width)}, height: ${String(height)}, show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.loadURL(process.env.CONSOLE_URL);
});
`,
    'utf8',
  )

  const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
  const launchArgs = [
    ...ELECTRON_NO_THROTTLE_ARGS,
    ...(headlessLinux ? ['--ozone-platform=headless'] : []),
    mainPath,
  ]
  const { _electron: electron } = await loadPlaywright()
  const browser = await electron.launch({
    args: launchArgs,
    env: sanitizedElectronEnv({ CONSOLE_URL: consoleUrl }),
    cwd: rootDir,
  })
  const page = await browser.firstWindow()
  const { pageErrors, consoleErrors } = attachPageListeners(page, logConsoleErrors)
  return { browser, page, pageErrors, consoleErrors }
}

async function openChromiumContextPage(browserInstance, { consoleUrl, width, height, logConsoleErrors }) {
  let context = null
  try {
    context = await browserInstance.newContext({ viewport: { width, height } })
    const page = await context.newPage()
    const { pageErrors, consoleErrors } = attachPageListeners(page, logConsoleErrors)
    await page.goto(consoleUrl, { waitUntil: 'domcontentloaded' })
    const handle = {
      async close() {
        try {
          await context.close()
        } catch (_contextAlreadyClosed) {
          // Context may already be closed when cleaning up after a failed test.
        }
        try {
          await browserInstance.close()
        } catch (_browserAlreadyClosed) {
          // Browser or WebSocket connection may already be closed.
        }
      },
    }
    return { browser: handle, page, pageErrors, consoleErrors }
  } catch (err) {
    if (context !== null) {
      try {
        await context.close()
      } catch (_cleanupContextErr) {
        // Best-effort cleanup after navigation or context startup failure.
      }
    }
    try {
      await browserInstance.close()
    } catch (_cleanupBrowserErr) {
      // Best-effort cleanup of browser process after navigation failure.
    }
    throw err
  }
}

export async function apiJson(base, cookie, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text && (text.startsWith('{') || text.startsWith('[')) ? JSON.parse(text) : null
  return { status: res.status, text, json, body: json, setCookie: res.headers.getSetCookie?.() ?? [] }
}

export async function launchConsoleWindow({
  work,
  consoleUrl,
  rootDir = DEFAULT_ROOT,
  width = 1280,
  height = 900,
  logConsoleErrors = false,
}) {
  if (consoleUrl.includes('/console/')) {
    const consoleIndex = join(rootDir, 'apps', 'console', 'dist', 'index.html')
    if (!existsSync(consoleIndex)) {
      throw new Error(`Console bundle missing at ${consoleIndex}. Run \`pnpm run build:console\` first.`)
    }
  }

  const pwPath = await safePlaywrightChromiumPath()
  const resolved = resolveConsoleBrowserEngine({ playwrightChromiumPath: pwPath })
  if (resolved.mode === 'ws') {
    const { chromium } = await loadPlaywright()
    const remoteBrowser = await chromium.connect(resolved.wsEndpoint)
    return openChromiumContextPage(remoteBrowser, { consoleUrl, width, height, logConsoleErrors })
  }

  if (resolved.mode === 'chromium') {
    let launchedBrowser = null
    try {
      const { chromium } = await loadPlaywright()
      launchedBrowser = await chromium.launch({
        executablePath: resolved.executablePath,
        headless: true,
        args: CONSOLE_CHROMIUM_LAUNCH_ARGS,
      })
    } catch (error) {
      if (resolved.engine === 'chromium') throw error
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[console-e2e] headless Chromium launch failed (${message}); falling back to Electron`)
    }
    if (launchedBrowser !== null) {
      return await openChromiumContextPage(launchedBrowser, { consoleUrl, width, height, logConsoleErrors })
    }
  }

  return launchElectronWindow({ work, consoleUrl, rootDir, width, height, logConsoleErrors })
}

function readPageContentWithTimeout(page, timeoutMs = 5_000) {
  let timer = null
  return Promise.race([
    page.content(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('page.content timed out')), timeoutMs)
      timer.unref()
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export async function captureConsoleFailureArtifacts(
  suiteName,
  { page, pageErrors = [], consoleErrors = [], rootDir = DEFAULT_ROOT },
) {
  if (!page) return null
  const outDir = join(rootDir, '.build', 'test-artifacts')
  mkdirSync(outDir, { recursive: true })
  const safeName = suiteName.replace(/[^a-zA-Z0-9_-]+/gu, '-')
  const screenshotPath = join(outDir, `${safeName}-failure.png`)
  const htmlPath = join(outDir, `${safeName}-failure.html`)
  const logPath = join(outDir, `${safeName}-console.log`)

  try {
    await page.screenshot({ path: screenshotPath, fullPage: true, timeout: 5_000 })
  } catch (_screenshotUnavailable) {
    // Window may already be closed or unresponsive during failure.
  }

  try {
    writeFileSync(htmlPath, `<!-- url: ${page.url()} -->\n${await readPageContentWithTimeout(page, 5_000)}`, 'utf8')
  } catch (_domSnapshotUnavailable) {
    // Page content cannot be read after renderer hang or termination.
  }

  const logLines = [
    `suite: ${suiteName}`,
    `url: ${page.url()}`,
    `capturedAt: ${new Date().toISOString()}`,
    `--- pageErrors (${pageErrors.length}) ---`,
    ...pageErrors.map((err) => (err instanceof Error ? err.stack || err.message : String(err))),
    `--- consoleErrors (${consoleErrors.length}) ---`,
    ...consoleErrors,
  ]
  try {
    writeFileSync(logPath, `${logLines.join('\n')}\n`, 'utf8')
  } catch (_logWriteFailed) {
    // Artifact log write failure must never mask the test assertion error.
  }

  console.error(`[console-e2e] failure artifacts saved under ${outDir} (${safeName}-failure.*)`)
  return { outDir, screenshotPath, htmlPath, logPath }
}
