import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import { sanitizedElectronEnv } from './electron-env.mjs'

const DEFAULT_ROOT = resolve(import.meta.dirname, '..', '..')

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
  const mainPath = join(work, 'console-e2e-main.cjs')
  writeFileSync(
    mainPath,
    `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(work, 'chromium'))});
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: ${String(width)}, height: ${String(height)}, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(process.env.CONSOLE_URL);
});
`,
    'utf8',
  )

  const headlessLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
  const browser = await electron.launch({
    args: headlessLinux ? ['--ozone-platform=headless', mainPath] : [mainPath],
    env: sanitizedElectronEnv({ CONSOLE_URL: consoleUrl }),
    cwd: rootDir,
  })
  const page = await browser.firstWindow()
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

  return { browser, page, pageErrors, consoleErrors }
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
