/**
 * Shared SSRF guard for server-initiated outbound HTTP requests (model proxy,
 * MCP proxy, market index fetches, OIDC discovery/token/userinfo, and upstream probes).
 * Blocks loopback, RFC1918, link-local, CGNAT, cloud metadata, and IPv4-mapped
 * IPv6 addresses unless explicitly allowed via `DSMATRIX_ALLOWED_PRIVATE_HOSTS`
 * (preferred, host/port-scoped) or `DSMATRIX_ALLOW_PRIVATE_ENDPOINTS=1`.
 * @module @dsmatrix/server/outbound-guard
 */

import dns from 'node:dns'
import dnsPromises from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { Readable } from 'node:stream'
import { assertSafeImEndpointUrl, isBlockedIpAddress } from '@dsmatrix/im-adapters'
import { HttpError } from './http.ts'

export interface OutboundGuardOptions {
  readonly allowedProtocols?: readonly string[]
  readonly allowPrivateEndpoints?: boolean
  readonly allowedPrivateHosts?: readonly string[]
}

export interface OutboundPolicyConfigLike {
  readonly allowPrivateEndpoints?: boolean
  readonly allowedPrivateHosts?: readonly string[]
}

const CLOUD_METADATA_IPV4 = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
])

const CLOUD_METADATA_IPV6 = new Set([
  'fd00:ec2::254',
])

function normalizeHost(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
}

function formatAuthority(cleanHost: string, port: string): string {
  const formattedHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
  return port !== '' ? `${formattedHost}:${port}` : formattedHost
}

export function isCloudMetadataIp(rawIp: string): boolean {
  const ip = normalizeHost(rawIp)
  if (CLOUD_METADATA_IPV4.has(ip)) return true
  if (CLOUD_METADATA_IPV6.has(ip)) return true
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length)
    if (CLOUD_METADATA_IPV4.has(mapped)) return true
  }
  return false
}

/**
 * Parse and validate `DSMATRIX_ALLOWED_PRIVATE_HOSTS` (comma-separated `host` or
 * `host:port` entries). Fails closed on malformed entries, schemes, paths,
 * credentials, wildcards, or cloud metadata literals.
 */
export function parseAllowedPrivateHosts(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawPart of raw.split(',')) {
    const entry = rawPart.trim()
    if (entry === '') continue
    if (
      entry.includes('://')
      || entry.includes('/')
      || entry.includes('?')
      || entry.includes('#')
      || entry.includes('@')
      || entry.includes('*')
      || /\s/u.test(entry)
    ) {
      throw new Error(`DSMATRIX_ALLOWED_PRIVATE_HOSTS contains invalid host entry: ${entry}`)
    }
    let parsed: URL
    try {
      parsed = new URL(`http://${entry}`)
    } catch (_badEntry) {
      throw new Error(`DSMATRIX_ALLOWED_PRIVATE_HOSTS contains invalid host entry: ${entry}`)
    }
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error(`DSMATRIX_ALLOWED_PRIVATE_HOSTS contains invalid host entry: ${entry}`)
    }
    const cleanHost = normalizeHost(parsed.hostname)
    if (cleanHost === '') {
      throw new Error(`DSMATRIX_ALLOWED_PRIVATE_HOSTS contains invalid host entry: ${entry}`)
    }
    if (net.isIP(cleanHost) !== 0 && isCloudMetadataIp(cleanHost)) {
      throw new Error(`DSMATRIX_ALLOWED_PRIVATE_HOSTS must not allow cloud metadata address: ${entry}`)
    }
    // Preserve explicit `:80` (which WHATWG URL strips under http://) by checking under https:// as well.
    let explicitPort = parsed.port
    if (explicitPort === '') {
      try {
        explicitPort = new URL(`https://${entry}`).port
      } catch (_ignoreHttpsParse) {
        // Already validated under http:// above.
      }
    }
    if (explicitPort !== '') {
      const portNum = Number(explicitPort)
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        throw new Error(`DSMATRIX_ALLOWED_PRIVATE_HOSTS contains invalid port in entry: ${entry}`)
      }
    }
    const canonical = formatAuthority(cleanHost, explicitPort)
    if (!seen.has(canonical)) {
      seen.add(canonical)
      out.push(canonical)
    }
  }
  return out
}

export function isHostInPrivateAllowlist(parsed: URL, allowedPrivateHosts?: readonly string[]): boolean {
  if (allowedPrivateHosts === undefined || allowedPrivateHosts.length === 0) return false
  const cleanHost = normalizeHost(parsed.hostname)
  if (cleanHost === '') return false
  const effectivePort = parsed.port !== ''
    ? parsed.port
    : (parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '')
  const hostOnly = formatAuthority(cleanHost, '')
  const hostWithPort = formatAuthority(cleanHost, effectivePort)
  for (const rawAllowed of allowedPrivateHosts) {
    const allowed = rawAllowed.trim().toLowerCase()
    if (allowed === '') continue
    if (allowed === hostOnly || allowed === cleanHost || allowed === hostWithPort) return true
  }
  return false
}

export function extractOutboundHostPort(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim())
    const cleanHost = normalizeHost(parsed.hostname)
    if (cleanHost === '') return undefined
    return formatAuthority(cleanHost, parsed.port)
  } catch (_badUrl) {
    return undefined
  }
}

export function outboundGuardOptions(
  config: OutboundPolicyConfigLike,
  allowedProtocols: readonly string[] = ['https:', 'http:'],
): OutboundGuardOptions {
  return {
    allowedProtocols,
    allowPrivateEndpoints: config.allowPrivateEndpoints === true,
    ...(config.allowedPrivateHosts !== undefined && config.allowedPrivateHosts.length > 0
      ? { allowedPrivateHosts: config.allowedPrivateHosts }
      : {}),
  }
}

export function assertNoEmbeddedUrlCredentials(url: URL, errorCode: string, message: string): void {
  if (url.username !== '' || url.password !== '') throw new HttpError(400, errorCode, message)
}

export function isOutboundBlockedError(error: unknown): boolean {
  return error instanceof HttpError && (error.code === 'blocked_outbound_host' || error.code === 'invalid_url')
}

export async function assertSafeOutboundUrl(rawUrl: string, options: OutboundGuardOptions = {}): Promise<URL> {
  const allowedProtocols = options.allowedProtocols ?? ['https:', 'http:']
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch (_badUrl) {
    throw new HttpError(400, 'invalid_url', 'Invalid outbound endpoint URL')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new HttpError(400, 'invalid_url', 'Outbound endpoint URL must not embed credentials')
  }
  if (!allowedProtocols.includes(parsed.protocol.toLowerCase())) {
    throw new HttpError(400, 'invalid_url', `Unsupported outbound protocol: ${parsed.protocol}`)
  }
  if (options.allowPrivateEndpoints === true) {
    return parsed
  }
  const cleanHost = normalizeHost(parsed.hostname)
  if (isHostInPrivateAllowlist(parsed, options.allowedPrivateHosts)) {
    if (net.isIP(cleanHost) !== 0 && isCloudMetadataIp(cleanHost)) {
      throw new HttpError(400, 'blocked_outbound_host', 'Outbound target resolves to a cloud metadata address')
    }
    return parsed
  }
  try {
    // Isolate from IM-specific host allowlist env so generic outbound requests never inherit IM exceptions.
    assertSafeImEndpointUrl(parsed.href, { allowedProtocols, allowFromEnvList: '' })
  } catch (err) {
    const code = err instanceof Error ? err.message : 'blocked_outbound_host'
    throw new HttpError(400, 'blocked_outbound_host', `Outbound target blocked by SSRF guard: ${code}`)
  }
  if (net.isIP(cleanHost) !== 0) {
    if (isBlockedIpAddress(cleanHost)) {
      throw new HttpError(400, 'blocked_outbound_host', 'Outbound target resolves to a private or reserved address')
    }
    return parsed
  }
  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await dnsPromises.lookup(cleanHost, { all: true })
  } catch (_dnsFail) {
    throw new HttpError(502, 'outbound_dns_failed', 'Could not resolve outbound endpoint hostname')
  }
  if (addresses.length === 0) {
    throw new HttpError(400, 'blocked_outbound_host', 'Outbound hostname resolved to no addresses')
  }
  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      throw new HttpError(400, 'blocked_outbound_host', 'Outbound hostname resolves to a private or reserved address')
    }
  }
  return parsed
}

function createPinnedLookup(allowPrivate: boolean): net.LookupFunction {
  return (hostname, options, callback) => {
    const cleanHost = normalizeHost(hostname)
    const wantAll = options.all === true
    dns.lookup(cleanHost, { all: true, verbatim: options.verbatim }, (err, addresses) => {
      if (err !== null) {
        callback(err, wantAll ? [] : '', 0)
        return
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(new HttpError(400, 'blocked_outbound_host', 'Outbound hostname resolved to no addresses'), wantAll ? [] : '', 0)
        return
      }
      for (const entry of addresses) {
        if (allowPrivate ? isCloudMetadataIp(entry.address) : isBlockedIpAddress(entry.address)) {
          callback(new HttpError(400, 'blocked_outbound_host', 'Outbound hostname resolves to a blocked address'), wantAll ? [] : '', 0)
          return
        }
      }
      if (wantAll) {
        callback(null, addresses)
      } else {
        const first = addresses[0] as dns.LookupAddress
        callback(null, first.address, first.family)
      }
    })
  }
}

/**
 * Outbound HTTP request helper that binds DNS SSRF validation directly to socket
 * connection establishment (no DNS rebinding TOCTOU) and refuses 3xx redirects.
 * When callers pass a custom `fetchImpl` (e.g. local protocol stub in tests), it
 * validates the URL via `assertSafeOutboundUrl` and delegates with `redirect: 'error'`.
 */
export async function safeOutboundFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: OutboundGuardOptions = {},
  baseFetch: typeof fetch = fetch,
): Promise<Response> {
  const allowedProtocols = options.allowedProtocols ?? ['https:', 'http:']
  const parsed = await assertSafeOutboundUrl(rawUrl, { ...options, allowedProtocols })
  if (baseFetch !== fetch || options.allowPrivateEndpoints === true) {
    return baseFetch(parsed.href, { ...init, redirect: init.redirect === 'manual' ? 'manual' : 'error' })
  }
  const allowlistedPrivate = isHostInPrivateAllowlist(parsed, options.allowedPrivateHosts)
  const cleanHost = normalizeHost(parsed.hostname)
  if (net.isIP(cleanHost) !== 0 && (allowlistedPrivate ? isCloudMetadataIp(cleanHost) : isBlockedIpAddress(cleanHost))) {
    throw new HttpError(400, 'blocked_outbound_host', 'Outbound target resolves to a private or reserved address')
  }
  const isHttps = parsed.protocol === 'https:'
  const requester = isHttps ? https.request : http.request
  const reqHeaders: Record<string, string> = {}
  if (init.headers !== undefined) {
    new Headers(init.headers).forEach((value, key) => {
      reqHeaders[key] = value
    })
  }
  let bodyBuf: Buffer | undefined
  if (init.body !== undefined && init.body !== null) {
    let buf: Buffer
    if (typeof init.body === 'string') buf = Buffer.from(init.body, 'utf8')
    else if (init.body instanceof URLSearchParams) buf = Buffer.from(init.body.toString(), 'utf8')
    else if (Buffer.isBuffer(init.body)) buf = init.body
    else if (init.body instanceof Uint8Array) buf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
    else throw new HttpError(400, 'invalid_body', 'Unsupported outbound request body type')
    bodyBuf = buf
    reqHeaders['content-length'] = String(buf.byteLength)
  }

  return new Promise<Response>((resolveRes, rejectRes) => {
    let settled = false
    let activeRes: http.IncomingMessage | undefined
    const onAbort = (): void => {
      const reason = init.signal?.reason instanceof Error ? init.signal.reason : new Error('request_aborted')
      req.destroy(reason)
      activeRes?.destroy(reason)
    }
    const cleanupAbort = (): void => {
      init.signal?.removeEventListener('abort', onAbort)
    }
    const req = requester({
      hostname: cleanHost,
      port: Number(parsed.port) || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: init.method ?? 'GET',
      headers: reqHeaders,
      lookup: createPinnedLookup(allowlistedPrivate),
      ...(isHttps && net.isIP(cleanHost) === 0 ? { servername: cleanHost } : {}),
    }, (res) => {
      activeRes = res
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && init.redirect !== 'manual') {
        res.resume()
        if (!settled) {
          settled = true
          cleanupAbort()
          rejectRes(new HttpError(502, 'outbound_redirect_rejected', `Outbound redirect refused (HTTP ${String(status)})`))
        }
        return
      }
      const headers = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item)
        } else if (typeof v === 'string') {
          headers.set(k, v)
        }
      }
      const nullBody = status === 101 || status === 204 || status === 205 || status === 304
      const webStream = nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>)
      if (!settled) {
        settled = true
        res.once('end', cleanupAbort)
        res.once('close', cleanupAbort)
        resolveRes(new Response(webStream, { status, statusText: res.statusMessage ?? '', headers }))
      }
    })
    req.once('error', (err) => {
      if (!settled) {
        settled = true
        cleanupAbort()
        rejectRes(err)
      }
    })
    if (init.signal !== undefined && init.signal !== null) {
      if (init.signal.aborted) {
        onAbort()
        return
      }
      init.signal.addEventListener('abort', onAbort, { once: true })
    }
    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}
