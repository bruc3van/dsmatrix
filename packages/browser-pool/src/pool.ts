import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  BrowserPoolInteractAction,
  BrowserPoolInteractiveElement,
} from '@dsmatrix/protocol'
import type { NetworkEgressPolicy } from '@dsmatrix/security-policy'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import {
  startEgressProxy,
  type BrowserEgressDnsLookup,
  type BrowserEgressTcpConnector,
  type EgressBlockedEvent,
  type EgressProxyHandle,
} from './egress-proxy.ts'

const MAX_TEXT_SUMMARY_CHARS = 24_000
const MAX_INTERACTIVE_ELEMENTS = 60
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_SESSIONS = 10
const DEFAULT_SESSION_TTL_MS = 120_000
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_NAV_TIMEOUT_MS = 30_000
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export class BrowserPoolServiceError extends Error {
  readonly status: number
  readonly code: string
  readonly blockedEvents?: readonly EgressBlockedEvent[]
  constructor(status: number, code: string, message?: string, blockedEvents?: readonly EgressBlockedEvent[]) {
    super(message ?? code)
    this.status = status
    this.code = code
    if (blockedEvents !== undefined && blockedEvents.length > 0) {
      this.blockedEvents = blockedEvents
    }
  }
}

export interface BrowserPoolOptions {
  maxSessions?: number
  sessionTtlMs?: number
  idleTimeoutMs?: number
  executablePath?: string
  dnsLookup?: BrowserEgressDnsLookup
  connectTcp?: BrowserEgressTcpConnector
  allowedPorts?: ReadonlySet<number>
  onEgressBlocked?: (event: EgressBlockedEvent) => void
}

export interface PoolNavigateInput {
  sessionId?: string
  url: string
  waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'
  timeoutMs?: number
  egressPolicy?: NetworkEgressPolicy
}

export interface PoolNavigateResult {
  browserSessionId: string
  finalUrl: string
  title: string
  textSummary: string
  interactiveElements: BrowserPoolInteractiveElement[]
  blockedEvents: EgressBlockedEvent[]
}

export interface PoolInteractInput {
  sessionId: string
  action: BrowserPoolInteractAction
  selector?: string
  text?: string
  key?: string
  deltaY?: number
  timeoutMs?: number
}

export interface PoolInteractResult {
  browserSessionId: string
  finalUrl: string
  title: string
  textSummary: string
  blockedEvents: EgressBlockedEvent[]
}

export interface PoolScreenshotInput {
  sessionId: string
  fullPage?: boolean
}

export interface PoolScreenshotResult {
  browserSessionId: string
  pngBase64: string
  width: number
  height: number
  bytes: number
  finalUrl: string
  title: string
  blockedEvents: EgressBlockedEvent[]
}

interface ActivePoolSession {
  readonly id: string
  readonly context: BrowserContext
  readonly page: Page
  readonly createdAt: number
  lastActiveAt: number
  closing: boolean
  opChain: Promise<unknown>
}

export interface BrowserPoolManager {
  readonly maxSessions: number
  activeSessionCount(): number
  navigate(input: PoolNavigateInput): Promise<PoolNavigateResult>
  interact(input: PoolInteractInput): Promise<PoolInteractResult>
  screenshot(input: PoolScreenshotInput): Promise<PoolScreenshotResult>
  closeSession(sessionId: string): Promise<boolean>
  close(): Promise<void>
}

export function resolveChromiumExecutablePath(explicit?: string): string | undefined {
  const candidates: string[] = []
  if (explicit !== undefined && explicit.trim() !== '') candidates.push(explicit.trim())
  const envPath = process.env['DSMATRIX_BROWSER_POOL_CHROMIUM_PATH']?.trim()
  if (envPath !== undefined && envPath !== '') candidates.push(envPath)
  let pwPath = ''
  try {
    pwPath = chromium.executablePath()
  } catch (_pwPathUnavailable) {
    // Playwright browser cache may not be installed; fall back to system binaries below.
  }
  if (pwPath !== '' && existsSync(pwPath)) candidates.push(pwPath)
  if (process.platform === 'linux') {
    candidates.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome')
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  } else if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] ?? 'C:\\Program Files'
    const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env['LOCALAPPDATA'] ?? ''
    candidates.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData !== '' ? [join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    )
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.byteLength < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new BrowserPoolServiceError(502, 'invalid_screenshot_png', 'Captured screenshot is not a valid PNG image')
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  }
}

function isAllowedNavigationScheme(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
}

async function extractPageSnapshot(page: Page): Promise<{
  finalUrl: string
  title: string
  textSummary: string
  interactiveElements: BrowserPoolInteractiveElement[]
}> {
  const finalUrl = page.url()
  let title = ''
  try {
    title = await page.title()
  } catch (_titleErr) {
    // Navigating or error pages may transiently reject title queries.
  }
  let extracted: { text: string; els: BrowserPoolInteractiveElement[] } | undefined
  try {
    extracted = await page.evaluate((limits: { maxChars: number; maxEls: number }) => {
      const bodyText = (document.body?.innerText ?? '').replace(/\s+/gu, ' ').trim()
      const text = bodyText.slice(0, limits.maxChars)
      const nodes = Array.from(document.querySelectorAll('a[href], button, input, select, textarea, [role="button"], [role="link"]'))
      const els: Array<{ tag: string; role?: string; text: string; selector: string; type?: string; href?: string }> = []
      for (const el of nodes) {
        if (els.length >= limits.maxEls) break
        const htmlEl = el as HTMLElement
        const rect = htmlEl.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) continue
        const tag = el.tagName.toLowerCase()
        const id = el.getAttribute('id')?.trim()
        const nameAttr = el.getAttribute('name')?.trim()
        const ariaLabel = el.getAttribute('aria-label')?.trim()
        const placeholder = el.getAttribute('placeholder')?.trim()
        const rawText = (htmlEl.innerText || ariaLabel || placeholder || el.getAttribute('value') || '').replace(/\s+/gu, ' ').trim().slice(0, 120)
        let selector = tag
        if (id && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(id)) {
          selector = `#${id}`
        } else if (nameAttr && /^[A-Za-z0-9_.-]{1,64}$/u.test(nameAttr)) {
          selector = `${tag}[name="${nameAttr}"]`
        } else if (ariaLabel && !ariaLabel.includes('"') && ariaLabel.length <= 64) {
          selector = `${tag}[aria-label="${ariaLabel}"]`
        }
        const role = el.getAttribute('role')?.trim() || undefined
        const type = el.getAttribute('type')?.trim() || undefined
        const href = tag === 'a' ? (el.getAttribute('href')?.trim().slice(0, 256) || undefined) : undefined
        els.push({
          tag,
          ...(role !== undefined ? { role } : {}),
          text: rawText,
          selector,
          ...(type !== undefined ? { type } : {}),
          ...(href !== undefined ? { href } : {}),
        })
      }
      return { text, els }
    }, { maxChars: MAX_TEXT_SUMMARY_CHARS, maxEls: MAX_INTERACTIVE_ELEMENTS })
  } catch (_extractErr) {
    // Pages with restricted scripting or detached frames return empty extracted summary.
  }
  const textSummary = extracted?.text ?? ''
  const interactiveElements: BrowserPoolInteractiveElement[] = extracted?.els ?? []
  return { finalUrl, title, textSummary, interactiveElements }
}

export async function createBrowserPoolManager(options: BrowserPoolOptions = {}): Promise<BrowserPoolManager> {
  const maxSessions = Math.max(1, Math.min(500, options.maxSessions ?? DEFAULT_MAX_SESSIONS))
  const sessionTtlMs = Math.max(10_000, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS)
  const idleTimeoutMs = Math.max(5_000, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)

  const egressProxy: EgressProxyHandle = await startEgressProxy({
    ...(options.dnsLookup !== undefined ? { dnsLookup: options.dnsLookup } : {}),
    ...(options.connectTcp !== undefined ? { connectTcp: options.connectTcp } : {}),
    ...(options.allowedPorts !== undefined ? { allowedPorts: options.allowedPorts } : {}),
    ...(options.onEgressBlocked !== undefined ? { onBlocked: options.onEgressBlocked } : {}),
  })

  let browserPromise: Promise<Browser> | null = null
  let closed = false
  let pendingCreates = 0
  const sessions = new Map<string, ActivePoolSession>()

  const destroySession = async (sessionId: string): Promise<boolean> => {
    const entry = sessions.get(sessionId)
    if (entry === undefined) return false
    if (entry.closing) return true
    entry.closing = true
    sessions.delete(sessionId)
    egressProxy.unregisterSession(sessionId)
    try {
      await entry.context.close()
    } catch (_ctxCloseErr) {
      // Context may already be closed when browser restarts or session expires.
    }
    return true
  }

  const getBrowser = async (): Promise<Browser> => {
    if (closed) throw new BrowserPoolServiceError(503, 'browser_pool_closed', 'Browser pool is shut down')
    if (browserPromise !== null) {
      const existing = await browserPromise.catch(() => null)
      if (existing !== null && existing.isConnected()) return existing
      browserPromise = null
    }
    if (browserPromise === null) {
      const executablePath = resolveChromiumExecutablePath(options.executablePath)
      const launchArgs = [
        `--proxy-server=${egressProxy.proxyUrl}`,
        '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-extensions',
        '--disable-sync',
        '--metrics-recording-only',
        '--no-first-run',
        '--disable-gpu',
        ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      ]
      const launchedPromise = chromium.launch({
        headless: true,
        ...(executablePath !== undefined ? { executablePath } : {}),
        proxy: { server: egressProxy.proxyUrl },
        args: launchArgs,
      }).then((browser) => {
        browser.once('disconnected', () => {
          if (browserPromise === launchedPromise) {
            browserPromise = null
          }
          for (const id of [...sessions.keys()]) {
            void destroySession(id)
          }
        })
        return browser
      }).catch((err: unknown) => {
        if (browserPromise === launchedPromise) {
          browserPromise = null
        }
        throw err
      })
      browserPromise = launchedPromise
    }
    return browserPromise
  }

  const reapExpired = async (): Promise<void> => {
    const now = Date.now()
    const expiredIds: string[] = []
    for (const [id, s] of sessions.entries()) {
      if (now - s.createdAt >= sessionTtlMs || now - s.lastActiveAt >= idleTimeoutMs) {
        expiredIds.push(id)
      }
    }
    for (const id of expiredIds) {
      await destroySession(id)
    }
  }

  const reaperTimer = setInterval(() => {
    void reapExpired()
  }, 5_000)
  reaperTimer.unref()

  const createSession = async (egressPolicy?: NetworkEgressPolicy): Promise<ActivePoolSession> => {
    if (closed) {
      throw new BrowserPoolServiceError(503, 'browser_pool_closed', 'Browser pool is shut down')
    }
    if (sessions.size + pendingCreates >= maxSessions) {
      await reapExpired()
      if (sessions.size + pendingCreates >= maxSessions) {
        throw new BrowserPoolServiceError(429, 'browser_pool_capacity_exceeded', 'Browser pool max concurrent sessions reached')
      }
    }
    pendingCreates += 1
    const sessionId = `bp_${randomBytes(12).toString('hex')}`
    const proxySecret = randomBytes(24).toString('base64url')
    let context: BrowserContext | undefined
    try {
      const browser = await getBrowser()
      if (closed) {
        throw new BrowserPoolServiceError(503, 'browser_pool_closed', 'Browser pool is shut down')
      }
      egressProxy.registerSession(sessionId, proxySecret, egressPolicy)
      context = await browser.newContext({
        proxy: {
          server: egressProxy.proxyUrl,
          username: sessionId,
          password: proxySecret,
        },
        serviceWorkers: 'block',
        acceptDownloads: false,
        ignoreHTTPSErrors: false,
        viewport: { width: 1280, height: 800 },
      })
      await context.route('**/*', (route) => {
        const reqUrl = route.request().url()
        if (reqUrl === 'about:blank' || isAllowedNavigationScheme(reqUrl)) {
          void route.continue().catch(() => undefined)
          return
        }
        void route.abort('blockedbyclient').catch(() => undefined)
      })
      const page = await context.newPage()
      context.on('page', (popup) => {
        if (popup !== page) {
          void popup.close().catch(() => undefined)
        }
      })
      page.on('download', (download) => {
        void download.cancel().catch(() => undefined)
      })
      if (closed) {
        throw new BrowserPoolServiceError(503, 'browser_pool_closed', 'Browser pool is shut down')
      }
      const now = Date.now()
      const session: ActivePoolSession = {
        id: sessionId,
        context,
        page,
        createdAt: now,
        lastActiveAt: now,
        closing: false,
        opChain: Promise.resolve(),
      }
      sessions.set(sessionId, session)
      return session
    } catch (err) {
      egressProxy.unregisterSession(sessionId)
      if (context !== undefined) {
        await context.close().catch(() => undefined)
      }
      throw err
    } finally {
      pendingCreates -= 1
    }
  }

  const runSerialized = <T>(session: ActivePoolSession, work: () => Promise<T>): Promise<T> => {
    const next = session.opChain.catch(() => undefined).then(() => {
      if (session.closing || !sessions.has(session.id)) {
        throw new BrowserPoolServiceError(404, 'browser_session_not_found', `Browser session closed: ${session.id}`)
      }
      return work()
    })
    session.opChain = next.then(() => undefined, () => undefined)
    return next
  }

  const requireSession = (sessionId: string): ActivePoolSession => {
    const session = sessions.get(sessionId)
    if (session === undefined || session.closing) {
      throw new BrowserPoolServiceError(404, 'browser_session_not_found', `Browser session not found: ${sessionId}`)
    }
    session.lastActiveAt = Date.now()
    return session
  }

  return {
    maxSessions,
    activeSessionCount() {
      return sessions.size
    },
    async navigate(input: PoolNavigateInput): Promise<PoolNavigateResult> {
      if (!isAllowedNavigationScheme(input.url)) {
        throw new BrowserPoolServiceError(403, 'browser_egress_blocked', 'Only http:// and https:// URLs are allowed')
      }
      const requestedId = input.sessionId?.trim() ?? ''
      const createdNew = requestedId === ''
      const session = createdNew
        ? await createSession(input.egressPolicy)
        : requireSession(requestedId)
      return runSerialized(session, async () => {
        if (!createdNew && input.egressPolicy !== undefined) {
          egressProxy.updateSessionPolicy(session.id, input.egressPolicy)
        }
        // Clear stale blocked events before this operation.
        egressProxy.takeBlockedEvents(session.id)

        const timeout = Math.max(1_000, Math.min(60_000, input.timeoutMs ?? DEFAULT_NAV_TIMEOUT_MS))
        const waitUntil = input.waitUntil ?? 'domcontentloaded'
        try {
          const resp = await session.page.goto(input.url, { waitUntil, timeout })
          session.lastActiveAt = Date.now()
          const blocked = egressProxy.takeBlockedEvents(session.id)
          const responseRule = resp?.headers()['x-dsmatrix-egress-rule']
          if ((resp !== null && resp.status() === 403 && responseRule !== undefined) || (resp === null && blocked.length > 0)) {
            const primaryReason = blocked[0]?.reason ?? `Blocked by egress policy (${responseRule ?? 'egress_denied'})`
            if (createdNew) await destroySession(session.id)
            throw new BrowserPoolServiceError(403, 'browser_egress_blocked', primaryReason, blocked)
          }
          const snap = await extractPageSnapshot(session.page)
          return {
            browserSessionId: session.id,
            finalUrl: snap.finalUrl,
            title: snap.title,
            textSummary: snap.textSummary,
            interactiveElements: snap.interactiveElements,
            blockedEvents: blocked,
          }
        } catch (err) {
          if (err instanceof BrowserPoolServiceError) throw err
          const blocked = egressProxy.takeBlockedEvents(session.id)
          if (createdNew) await destroySession(session.id)
          if (blocked.length > 0) {
            throw new BrowserPoolServiceError(403, 'browser_egress_blocked', blocked[0]?.reason ?? 'Blocked by egress proxy', blocked)
          }
          throw new BrowserPoolServiceError(502, 'browser_navigation_failed', err instanceof Error ? err.message : String(err))
        }
      })
    },
    async interact(input: PoolInteractInput): Promise<PoolInteractResult> {
      const session = requireSession(input.sessionId)
      return runSerialized(session, async () => {
        egressProxy.takeBlockedEvents(session.id)
        const timeout = Math.max(1_000, Math.min(30_000, input.timeoutMs ?? 15_000))
        try {
          switch (input.action) {
            case 'click': {
              if (!input.selector) throw new BrowserPoolServiceError(400, 'missing_selector', 'selector is required for click')
              await session.page.click(input.selector, { timeout })
              break
            }
            case 'fill': {
              if (!input.selector) throw new BrowserPoolServiceError(400, 'missing_selector', 'selector is required for fill')
              await session.page.fill(input.selector, input.text ?? '', { timeout })
              break
            }
            case 'type': {
              if (!input.selector) throw new BrowserPoolServiceError(400, 'missing_selector', 'selector is required for type')
              await session.page.locator(input.selector).pressSequentially(input.text ?? '', { timeout })
              break
            }
            case 'press': {
              if (!input.key) throw new BrowserPoolServiceError(400, 'missing_key', 'key is required for press')
              if (input.selector) {
                await session.page.press(input.selector, input.key, { timeout })
              } else {
                await session.page.keyboard.press(input.key)
              }
              break
            }
            case 'scroll': {
              const deltaY = typeof input.deltaY === 'number' && Number.isFinite(input.deltaY) ? input.deltaY : 500
              await session.page.mouse.wheel(0, deltaY)
              break
            }
            case 'wait_for_selector': {
              if (!input.selector) throw new BrowserPoolServiceError(400, 'missing_selector', 'selector is required for wait_for_selector')
              await session.page.waitForSelector(input.selector, { timeout })
              break
            }
            default: {
              const exhaustive: never = input.action
              throw new BrowserPoolServiceError(400, 'invalid_action', `Unsupported action: ${String(exhaustive)}`)
            }
          }
          session.lastActiveAt = Date.now()
          const blocked = egressProxy.takeBlockedEvents(session.id)
          const snap = await extractPageSnapshot(session.page)
          return {
            browserSessionId: session.id,
            finalUrl: snap.finalUrl,
            title: snap.title,
            textSummary: snap.textSummary,
            blockedEvents: blocked,
          }
        } catch (err) {
          if (err instanceof BrowserPoolServiceError) throw err
          const blocked = egressProxy.takeBlockedEvents(session.id)
          if (blocked.length > 0) {
            throw new BrowserPoolServiceError(403, 'browser_egress_blocked', blocked[0]?.reason ?? 'Blocked by egress proxy', blocked)
          }
          throw new BrowserPoolServiceError(400, 'browser_interact_failed', err instanceof Error ? err.message : String(err))
        }
      })
    },
    async screenshot(input: PoolScreenshotInput): Promise<PoolScreenshotResult> {
      const session = requireSession(input.sessionId)
      return runSerialized(session, async () => {
        const buf = await session.page.screenshot({ type: 'png', fullPage: input.fullPage === true })
        session.lastActiveAt = Date.now()
        if (buf.byteLength > MAX_SCREENSHOT_BYTES) {
          throw new BrowserPoolServiceError(413, 'screenshot_too_large', `Screenshot exceeded ${String(MAX_SCREENSHOT_BYTES)} bytes`)
        }
        const dims = readPngDimensions(buf)
        const blocked = egressProxy.takeBlockedEvents(session.id)
        const finalUrl = session.page.url()
        let title = ''
        try {
          title = await session.page.title()
        } catch (_titleErr) {
          // Title lookup is best-effort on screenshot capture.
        }
        return {
          browserSessionId: session.id,
          pngBase64: buf.toString('base64'),
          width: dims.width,
          height: dims.height,
          bytes: buf.byteLength,
          finalUrl,
          title,
          blockedEvents: blocked,
        }
      })
    },
    closeSession(sessionId: string): Promise<boolean> {
      return destroySession(sessionId)
    },
    async close(): Promise<void> {
      closed = true
      clearInterval(reaperTimer)
      for (const id of [...sessions.keys()]) {
        await destroySession(id)
      }
      if (browserPromise !== null) {
        const browser = await browserPromise.catch(() => null)
        browserPromise = null
        if (browser !== null) {
          await browser.close().catch(() => undefined)
        }
      }
      await egressProxy.close()
    },
  }
}
