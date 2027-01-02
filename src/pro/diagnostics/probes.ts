import { lookup as dnsLookup } from 'node:dns/promises'
import type { Redactor } from './redactor.ts'
import type { DiagnosticsProbeResult } from './types.ts'

export interface ConnectivityProbeTarget {
  readonly target: DiagnosticsProbeResult['target']
  readonly url?: string
  readonly fallbackUrl?: string
  readonly method?: 'HEAD' | 'GET'
  readonly acceptAuthStatus?: boolean
}

export interface RunConnectivityProbesOptions {
  readonly targets: readonly ConnectivityProbeTarget[]
  readonly fetchImpl?: typeof fetch
  readonly lookupImpl?: (hostname: string) => Promise<unknown>
  readonly resolveProxy?: (url: string) => Promise<string | undefined>
  readonly timeoutMs?: number
  readonly includeRequestId?: boolean
  readonly redactor: Redactor
}

const DEFAULT_PROBE_TIMEOUT_MS = 4_000

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]'
}

function extractRequestId(headers: Headers): string | undefined {
  const raw = headers.get('x-request-id') ?? headers.get('x-correlation-id') ?? headers.get('cf-ray')
  if (raw === null) return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed.slice(0, 128)
}

function extractErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown_error'
  const directCode = (error as { code?: unknown }).code
  if (typeof directCode === 'string' && directCode !== '') return directCode
  const cause = error.cause
  if (cause !== undefined && cause !== null && typeof cause === 'object') {
    const causeCode = (cause as { code?: unknown }).code
    if (typeof causeCode === 'string' && causeCode !== '') return causeCode
  }
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'TIMEOUT'
  return error.name || 'fetch_error'
}

function sanitizeProxyResult(raw: string | undefined, redactor: Redactor): string | undefined {
  if (typeof raw !== 'string') return undefined
  const first = raw.split(';')[0]?.trim()
  if (first === undefined || first === '') return undefined
  if (/^DIRECT$/iu.test(first)) return 'DIRECT'
  const match = /^(PROXY|HTTPS|SOCKS4|SOCKS5|SOCKS)\s+(\S+)$/iu.exec(first)
  if (match === null) return redactor.redactString(first, 64)
  const scheme = match[1]?.toUpperCase() ?? 'PROXY'
  const authority = match[2] ?? ''
  const host = redactor.redactUrlHost(`http://${authority}`).replace(/^http:\/\//u, '')
  return `${scheme} ${host}`
}

async function probeOnce(
  entry: ConnectivityProbeTarget,
  fetchImpl: typeof fetch,
  lookupImpl: (hostname: string) => Promise<unknown>,
  resolveProxy: ((url: string) => Promise<string | undefined>) | undefined,
  timeoutMs: number,
  includeRequestId: boolean,
  redactor: Redactor,
): Promise<DiagnosticsProbeResult> {
  if (entry.url === undefined || entry.url.trim() === '') {
    return {
      target: entry.target,
      ok: false,
      skipped: true,
      reason: 'not_configured',
      totalMs: 0,
    }
  }
  let parsed: URL
  try {
    parsed = new URL(entry.url)
  } catch {
    return {
      target: entry.target,
      ok: false,
      skipped: true,
      reason: 'invalid_url',
      totalMs: 0,
    }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      target: entry.target,
      ok: false,
      skipped: true,
      reason: 'unsupported_protocol',
      totalMs: 0,
    }
  }

  const hostLabel = redactor.redactUrlHost(entry.url)
  const startedAt = performance.now()
  let proxyResolved: string | undefined
  if (resolveProxy !== undefined) {
    try {
      const rawProxy = await Promise.race([
        resolveProxy(entry.url),
        new Promise<undefined>(resolve => { setTimeout(() => resolve(undefined), 1_000).unref() }),
      ])
      proxyResolved = sanitizeProxyResult(rawProxy, redactor)
    } catch {
      proxyResolved = undefined
    }
  }

  let dnsMs: number | undefined
  let dnsErrorCode: string | undefined
  const usesProxy = proxyResolved !== undefined && proxyResolved !== 'DIRECT'
  if (!isLoopbackHost(parsed.hostname) && !usesProxy) {
    const dnsStart = performance.now()
    try {
      await Promise.race([
        lookupImpl(parsed.hostname),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(Object.assign(new Error('dns timeout'), { code: 'DNS_TIMEOUT' })), Math.min(2_000, timeoutMs)).unref()
        }),
      ])
      dnsMs = Math.round(performance.now() - dnsStart)
    } catch (error) {
      dnsMs = Math.round(performance.now() - dnsStart)
      dnsErrorCode = extractErrorCode(error)
    }
  }

  const executeFetch = async (url: string, method: 'HEAD' | 'GET'): Promise<Response> => {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort(Object.assign(new Error('probe timeout'), { name: 'TimeoutError' })) }, timeoutMs)
    timer.unref()
    try {
      return await fetchImpl(url, { method, redirect: 'manual', credentials: 'omit', signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  const primaryMethod = entry.method ?? 'GET'
  try {
    let response = await executeFetch(entry.url, primaryMethod)
    let requestId = includeRequestId ? extractRequestId(response.headers) : undefined
    let httpStatus = response.status
    await response.body?.cancel().catch(() => undefined)

    if (httpStatus === 405 && primaryMethod === 'HEAD' && entry.acceptAuthStatus !== true) {
      response = await executeFetch(entry.url, 'GET')
      httpStatus = response.status
      requestId = includeRequestId ? (extractRequestId(response.headers) ?? requestId) : undefined
      await response.body?.cancel().catch(() => undefined)
    }

    if (httpStatus === 404 && entry.fallbackUrl !== undefined) {
      let fallbackParsed: URL | undefined
      try {
        fallbackParsed = new URL(entry.fallbackUrl)
      } catch {
        fallbackParsed = undefined
      }
      if (fallbackParsed !== undefined && (fallbackParsed.protocol === 'http:' || fallbackParsed.protocol === 'https:')) {
        response = await executeFetch(entry.fallbackUrl, 'GET')
        httpStatus = response.status
        requestId = includeRequestId ? (extractRequestId(response.headers) ?? requestId) : undefined
        await response.body?.cancel().catch(() => undefined)
      }
    }

    const ok = (httpStatus >= 200 && httpStatus < 400)
      || (entry.acceptAuthStatus === true && (httpStatus === 401 || httpStatus === 403 || httpStatus === 405))
    return {
      target: entry.target,
      ok,
      hostLabel,
      ...(proxyResolved !== undefined ? { proxyResolved } : {}),
      ...(dnsMs !== undefined ? { dnsMs } : {}),
      ...(dnsErrorCode !== undefined ? { dnsErrorCode } : {}),
      totalMs: Math.round(performance.now() - startedAt),
      httpStatus,
      ...(requestId !== undefined ? { requestId } : {}),
    }
  } catch (error) {
    return {
      target: entry.target,
      ok: false,
      hostLabel,
      ...(proxyResolved !== undefined ? { proxyResolved } : {}),
      ...(dnsMs !== undefined ? { dnsMs } : {}),
      ...(dnsErrorCode !== undefined ? { dnsErrorCode } : {}),
      totalMs: Math.round(performance.now() - startedAt),
      errorCode: extractErrorCode(error),
    }
  }
}

export interface DesktopManagedProbeUrlsInput {
  readonly enterpriseActive: boolean
  readonly enterpriseMode?: string
  readonly managedUpdateFeedUrl?: string
  readonly managedPluginRegistry?: string
  readonly managedPluginFallbackRegistries?: readonly string[]
  readonly personalRegistryMode: 'auto' | 'official' | 'npmmirror' | 'custom'
  readonly personalRegistryUrl?: string
}

export function resolveDesktopManagedProbeUrls(input: DesktopManagedProbeUrlsInput): {
  readonly updateFeedUrl?: string
  readonly pluginRegistryUrl?: string
} {
  let updateFeedUrl: string | undefined
  if (input.managedUpdateFeedUrl !== undefined && input.managedUpdateFeedUrl !== '') {
    updateFeedUrl = input.managedUpdateFeedUrl
  } else if (!(input.enterpriseActive && input.enterpriseMode === 'file')) {
    updateFeedUrl = 'https://downloads.dsmatrix.app/desktop/dsmatrix-latest.json'
  }

  let pluginRegistryUrl: string | undefined
  if (input.enterpriseActive) {
    if (input.managedPluginRegistry !== undefined && input.managedPluginRegistry !== '') {
      pluginRegistryUrl = input.managedPluginRegistry
    } else if (Array.isArray(input.managedPluginFallbackRegistries)) {
      pluginRegistryUrl = input.managedPluginFallbackRegistries.find(url => url.trim() !== '')
    } else {
      pluginRegistryUrl = input.personalRegistryMode === 'official'
        ? 'https://registry.npmjs.org'
        : input.personalRegistryMode === 'custom' && input.personalRegistryUrl !== undefined
          ? input.personalRegistryUrl
          : 'https://registry.npmmirror.com'
    }
  } else {
    pluginRegistryUrl = input.personalRegistryMode === 'official'
      ? 'https://registry.npmjs.org'
      : input.personalRegistryMode === 'custom' && input.personalRegistryUrl !== undefined
        ? input.personalRegistryUrl
        : 'https://registry.npmmirror.com'
  }
  return {
    ...(updateFeedUrl !== undefined ? { updateFeedUrl } : {}),
    ...(pluginRegistryUrl !== undefined ? { pluginRegistryUrl } : {}),
  }
}

export async function runConnectivityProbes(options: RunConnectivityProbesOptions): Promise<DiagnosticsProbeResult[]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const lookupImpl = options.lookupImpl ?? dnsLookup
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const includeRequestId = options.includeRequestId !== false
  const settled = await Promise.allSettled(
    options.targets.map(target => probeOnce(target, fetchImpl, lookupImpl, options.resolveProxy, timeoutMs, includeRequestId, options.redactor)),
  )
  return settled.map((result, index) => {
    if (result.status === 'fulfilled') return result.value
    const target = options.targets[index]?.target ?? 'enterprise-server'
    return {
      target,
      ok: false,
      totalMs: 0,
      errorCode: extractErrorCode(result.reason),
    }
  })
}
