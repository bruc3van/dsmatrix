/**
 * Shared SSRF guard for server-initiated outbound HTTP requests (model proxy,
 * MCP proxy, market index fetches, OIDC discovery/token/userinfo, and upstream probes).
 *
 * Outbound policy modes (`DSMATRIX_OUTBOUND_POLICY`):
 * - `public` (default): blocks loopback, RFC1918, link-local, CGNAT, cloud metadata,
 *   and reserved ranges unless explicitly allowlisted via `DSMATRIX_ALLOWED_PRIVATE_HOSTS`.
 * - `intranet`: allows RFC1918/ULA enterprise intranet targets while strictly blocking
 *   cloud metadata IPs, loopback, link-local, unspecified addresses, and DSMatrix
 *   control-plane sidecar hostnames (unless explicitly allowlisted).
 * - `allow-all` (or `DSMATRIX_ALLOW_PRIVATE_ENDPOINTS=1`): allows private endpoints for
 *   isolated offline/local-dev environments while still rejecting embedded URL credentials
 *   and honoring custom enterprise CA (`DSMATRIX_TLS_CA_FILE`).
 *
 * @module @dsmatrix/server/outbound-guard
 */

import dns from 'node:dns'
import dnsPromises from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { Readable, Transform } from 'node:stream'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { assertSafeImEndpointUrl, isBlockedIpAddress } from '@dsmatrix/im-adapters'
import { HttpError } from './http.ts'

export type OutboundPolicyMode = 'public' | 'intranet' | 'allow-all'

export interface OutboundPolicyConfigLike {
  readonly allowPrivateEndpoints?: boolean
  readonly outboundPolicy?: OutboundPolicyMode
  readonly allowedPrivateHosts?: readonly string[]
  readonly tlsCaPem?: string
  readonly databaseUrl?: string
  readonly orchestrator?: { readonly url: string; readonly internalServerUrl?: string }
  readonly browserPool?: { readonly url: string }
  readonly imGateway?: { readonly url: string }
}

export interface OutboundGuardOptions extends OutboundPolicyConfigLike {
  readonly allowedProtocols?: readonly string[]
  readonly extraControlPlaneHosts?: readonly string[]
}

const CLOUD_METADATA_IPV4 = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.170.23',
  '100.100.100.200',
])

const CLOUD_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
])

export function isCloudMetadataHost(rawHostname: string): boolean {
  return CLOUD_METADATA_HOSTS.has(normalizeHost(rawHostname))
}

const INTERNAL_CONTROL_PLANE_HOSTS = new Set([
  'localhost',
  'postgres',
  'dsmatrix-postgres',
  'orchestrator',
  'dsmatrix-orchestrator',
  'browser-pool',
  'dsmatrix-browser-pool',
  'im-gateway',
  'dsmatrix-im-gateway',
  'server',
  'dsmatrix-server',
  'runner',
  'dsmatrix-runner',
])

function normalizeHost(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
}

function stripZoneId(rawIp: string): string {
  const zoneIdx = rawIp.indexOf('%')
  return zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp
}

function formatAuthority(cleanHost: string, port: string): string {
  const formattedHost = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
  return port !== '' ? `${formattedHost}:${port}` : formattedHost
}

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  const nums = parts.map((p) => (/^\d{1,3}$/u.test(p) ? Number(p) : -1))
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
  return [nums[0] as number, nums[1] as number, nums[2] as number, nums[3] as number]
}

function parseIpv6Groups(raw: string): number[] | undefined {
  const addr = stripZoneId(normalizeHost(raw))
  const halves = addr.split('::')
  if (halves.length > 2) return undefined
  const parseSide = (side: string): number[] | undefined => {
    if (side === '') return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? ''
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return undefined
        const octets = parseIpv4Octets(tok)
        if (octets === undefined) return undefined
        out.push((octets[0] << 8) | octets[1])
        out.push((octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/iu.test(tok)) return undefined
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }
  const left = parseSide(halves[0] ?? '')
  if (left === undefined) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined
  const right = parseSide(halves[1] ?? '')
  if (right === undefined) return undefined
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return undefined
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${String((hi >> 8) & 0xff)}.${String(hi & 0xff)}.${String((lo >> 8) & 0xff)}.${String(lo & 0xff)}`
}

function extractEmbeddedIpv4FromIpv6(groups: readonly number[]): string | undefined {
  const g0 = groups[0] as number
  const g1 = groups[1] as number
  const g2 = groups[2] as number
  const g3 = groups[3] as number
  const g4 = groups[4] as number
  const g5 = groups[5] as number
  const g6 = groups[6] as number
  const g7 = groups[7] as number
  // IPv4-mapped (::ffff:a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return groupsToIpv4(g6, g7)
  }
  // IPv4-compatible (::a.b.c.d, excluding :: and ::1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && (g6 !== 0 || g7 > 1)) {
    return groupsToIpv4(g6, g7)
  }
  // IPv4-translated (::ffff:0:a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return groupsToIpv4(g6, g7)
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return groupsToIpv4(g6, g7)
  }
  // NAT64 local-use prefix (RFC 8215, 64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return groupsToIpv4(g6, g7)
  }
  // 6to4 (2002:aabb:ccdd::/48)
  if (g0 === 0x2002) {
    return groupsToIpv4(g1, g2)
  }
  // Teredo (RFC 4380, 2001:0000::/32; obfuscated IPv4 stored bitwise-inverted in g6/g7)
  if (g0 === 0x2001 && g1 === 0) {
    return groupsToIpv4(g6 ^ 0xffff, g7 ^ 0xffff)
  }
  return undefined
}

export function isCloudMetadataIp(rawIp: string): boolean {
  const ip = stripZoneId(normalizeHost(rawIp))
  if (CLOUD_METADATA_IPV4.has(ip)) return true
  if (net.isIP(ip) === 6) {
    const groups = parseIpv6Groups(ip)
    if (groups === undefined) return true
    // AWS IPv6 IMDS: fd00:ec2::254
    if (
      groups[0] === 0xfd00 && groups[1] === 0x0ec2
      && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0
      && groups[7] === 0x0254
    ) {
      return true
    }
    const embedded = extractEmbeddedIpv4FromIpv6(groups)
    if (embedded !== undefined && CLOUD_METADATA_IPV4.has(embedded)) return true
  }
  return false
}

function isIntranetDisallowedIpv4(ip: string): boolean {
  if (CLOUD_METADATA_IPV4.has(ip)) return true
  const octets = parseIpv4Octets(ip)
  if (octets === undefined) return true
  const [a, b] = octets
  // Unspecified (0.0.0.0/8), loopback (127.0.0.0/8), link-local (169.254.0.0/16), multicast/reserved (>=224)
  if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224) return true
  return false
}

/**
 * In `intranet` mode, allow RFC1918/ULA/CGNAT private enterprise ranges and public IPs,
 * while strictly blocking cloud metadata, loopback, unspecified, link-local, and multicast.
 */
export function isIntranetDisallowedIp(rawIp: string): boolean {
  if (isCloudMetadataIp(rawIp)) return true
  const ip = stripZoneId(normalizeHost(rawIp))
  const ver = net.isIP(ip)
  if (ver === 4) return isIntranetDisallowedIpv4(ip)
  if (ver === 6) {
    const groups = parseIpv6Groups(ip)
    if (groups === undefined) return true
    const g0 = groups[0] as number
    const g7 = groups[7] as number
    // Unspecified (::) and loopback (::1)
    if (g0 === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && (g7 === 0 || g7 === 1)) {
      return true
    }
    // Link-local (fe80::/10), deprecated site-local (fec0::/10), multicast (ff00::/8),
    // discard-only (100::/64), NAT64 local-use (64:ff9b:1::/48), Teredo (2001:0000::/32)
    if (
      (g0 & 0xffc0) === 0xfe80
      || (g0 & 0xffc0) === 0xfec0
      || (g0 & 0xff00) === 0xff00
      || (g0 === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0)
      || (g0 === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001)
      || (g0 === 0x2001 && groups[1] === 0)
    ) {
      return true
    }
    const embedded = extractEmbeddedIpv4FromIpv6(groups)
    if (embedded !== undefined) return isIntranetDisallowedIpv4(embedded)
    return false
  }
  return true
}

export function isInternalControlPlaneHost(
  rawHostname: string,
  extraControlPlaneHosts?: readonly string[],
): boolean {
  const host = normalizeHost(rawHostname)
  if (host === '' || INTERNAL_CONTROL_PLANE_HOSTS.has(host) || host.endsWith('.localhost')) return true
  const bareIp = stripZoneId(host)
  let embeddedIpv4: string | undefined
  if (net.isIP(bareIp) === 6) {
    const groups = parseIpv6Groups(bareIp)
    if (groups !== undefined) embeddedIpv4 = extractEmbeddedIpv4FromIpv6(groups)
  }
  const extraServiceLabels = new Set<string>()
  if (extraControlPlaneHosts !== undefined) {
    for (const extra of extraControlPlaneHosts) {
      const cleanExtra = normalizeHost(extra)
      if (cleanExtra === '') continue
      if (host === cleanExtra || (embeddedIpv4 !== undefined && embeddedIpv4 === cleanExtra)) return true
      if (net.isIP(stripZoneId(cleanExtra)) !== 0) continue
      const extraLabels = cleanExtra.split('.')
      const extraFirst = extraLabels[0] ?? ''
      if (
        extraFirst !== ''
        && (extraLabels.length <= 2 || cleanExtra.endsWith('.svc') || cleanExtra.endsWith('.svc.cluster.local'))
      ) {
        extraServiceLabels.add(extraFirst)
      }
    }
  }
  const labels = host.split('.')
  const firstLabel = labels[0] ?? ''
  if (extraServiceLabels.has(host)) return true
  if (INTERNAL_CONTROL_PLANE_HOSTS.has(firstLabel) || extraServiceLabels.has(firstLabel)) {
    // Match Kubernetes service FQDNs (`<svc>.<ns>.svc[.cluster.local]`) and Docker Compose `<svc>.<network>`
    if (host.endsWith('.svc') || host.endsWith('.svc.cluster.local') || labels.length === 2) {
      return true
    }
  }
  return false
}

export function resolveOutboundPolicyMode(config: OutboundPolicyConfigLike): OutboundPolicyMode {
  if (config.allowPrivateEndpoints === true || config.outboundPolicy === 'allow-all') return 'allow-all'
  if (config.outboundPolicy === 'intranet') return 'intranet'
  return 'public'
}

export function parseOutboundPolicyMode(raw: string | undefined): OutboundPolicyMode | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'public' || lower === 'intranet' || lower === 'allow-all') return lower
  throw new Error(`DSMATRIX_OUTBOUND_POLICY must be public, intranet, or allow-all: ${raw}`)
}

/**
 * Parse and validate `DSMATRIX_ALLOWED_PRIVATE_HOSTS` (comma-separated `host` or
 * `host:port` entries). Fails closed on malformed entries, schemes, paths, backslashes,
 * trailing empty ports, credentials, wildcards, or cloud metadata literals.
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
      || entry.includes('\\')
      || entry.includes('?')
      || entry.includes('#')
      || entry.includes('@')
      || entry.includes('*')
      || entry.endsWith(':')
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
    if (isCloudMetadataHost(cleanHost) || (net.isIP(stripZoneId(cleanHost)) !== 0 && isCloudMetadataIp(cleanHost))) {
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

export function isPrivateOrIntranetHost(cleanHost: string): boolean {
  const bare = stripZoneId(normalizeHost(cleanHost))
  if (net.isIP(bare) !== 0) {
    return isBlockedIpAddress(bare)
  }
  return bare === 'localhost'
    || bare.endsWith('.localhost')
    || bare.endsWith('.local')
    || bare.endsWith('.internal')
    || !bare.includes('.')
}

function collectDynamicControlPlaneHosts(config: OutboundPolicyConfigLike): string[] {
  const urls: Array<string | undefined> = [
    config.orchestrator?.url,
    config.orchestrator?.internalServerUrl,
    config.browserPool?.url,
    config.imGateway?.url,
  ]
  if (typeof config.databaseUrl === 'string' && /^postgres(?:ql)?:\/\//iu.test(config.databaseUrl.trim())) {
    urls.push(config.databaseUrl.trim())
  }
  const out = new Set<string>()
  for (const raw of urls) {
    if (raw === undefined || raw === '') continue
    let parsed: URL | undefined
    try {
      parsed = new URL(raw)
    } catch (_badUrl) {
      // Ignore unparseable optional URLs.
    }
    const host = parsed !== undefined ? normalizeHost(parsed.hostname) : ''
    if (host !== '') out.add(host)
  }
  return [...out]
}

/**
 * Determine whether a non-loopback `http://` or private-network URL is permitted
 * by the active outbound policy (used by OIDC issuer/endpoint validation as well as HTTP egress).
 * Public internet domains still require HTTPS unless explicitly listed in `allowedPrivateHosts`.
 */
export function isPrivateHttpAllowedForUrl(parsed: URL, options: OutboundPolicyConfigLike = {}): boolean {
  const mode = resolveOutboundPolicyMode(options)
  const cleanHost = normalizeHost(parsed.hostname)
  if (mode !== 'allow-all' && (isCloudMetadataHost(cleanHost) || (net.isIP(stripZoneId(cleanHost)) !== 0 && isCloudMetadataIp(cleanHost)))) {
    return false
  }
  if (isHostInPrivateAllowlist(parsed, options.allowedPrivateHosts)) return true
  if (!isPrivateOrIntranetHost(cleanHost)) return false
  if (mode === 'allow-all') return true
  if (mode === 'intranet') {
    const extraHosts = collectDynamicControlPlaneHosts(options)
    if (isInternalControlPlaneHost(cleanHost, extraHosts)) return false
    if (net.isIP(stripZoneId(cleanHost)) !== 0) {
      return !isIntranetDisallowedIp(cleanHost)
    }
    return true
  }
  return false
}

export function extractOutboundHostPort(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim())
    const cleanHost = normalizeHost(parsed.hostname)
    if (cleanHost === '') return undefined
    const effectivePort = parsed.port !== ''
      ? parsed.port
      : (parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '')
    return formatAuthority(cleanHost, parsed.port !== '' ? parsed.port : effectivePort)
  } catch (_badUrl) {
    return undefined
  }
}

export function outboundGuardOptions(
  config: OutboundPolicyConfigLike,
  allowedProtocols: readonly string[] = ['https:', 'http:'],
): OutboundGuardOptions {
  const mode = resolveOutboundPolicyMode(config)
  const extraControlPlaneHosts = collectDynamicControlPlaneHosts(config)
  return {
    allowedProtocols,
    outboundPolicy: mode,
    allowPrivateEndpoints: mode === 'allow-all',
    ...(config.allowedPrivateHosts !== undefined && config.allowedPrivateHosts.length > 0
      ? { allowedPrivateHosts: config.allowedPrivateHosts }
      : {}),
    ...(config.tlsCaPem !== undefined && config.tlsCaPem !== '' ? { tlsCaPem: config.tlsCaPem } : {}),
    ...(extraControlPlaneHosts.length > 0 ? { extraControlPlaneHosts } : {}),
  }
}

export function assertNoEmbeddedUrlCredentials(url: URL, errorCode: string, message: string): void {
  if (url.username !== '' || url.password !== '') throw new HttpError(400, errorCode, message)
}

export function isOutboundBlockedError(error: unknown): boolean {
  return error instanceof HttpError && (error.code === 'blocked_outbound_host' || error.code === 'invalid_url')
}

type IpCheckMode = 'allow-all' | 'allowlisted' | 'intranet' | 'public'

function isIpRejected(ip: string, mode: IpCheckMode): boolean {
  if (mode === 'allow-all') return false
  if (mode === 'allowlisted') return isCloudMetadataIp(ip)
  if (mode === 'intranet') return isIntranetDisallowedIp(ip)
  return isBlockedIpAddress(stripZoneId(normalizeHost(ip)))
}

function effectiveIpCheckMode(parsed: URL, options: OutboundGuardOptions): IpCheckMode {
  const policy = resolveOutboundPolicyMode(options)
  if (policy === 'allow-all') return 'allow-all'
  if (isHostInPrivateAllowlist(parsed, options.allowedPrivateHosts)) return 'allowlisted'
  if (policy === 'intranet') return 'intranet'
  return 'public'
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
  const mode = effectiveIpCheckMode(parsed, options)
  if (mode === 'allow-all') return parsed

  const cleanHost = normalizeHost(parsed.hostname)
  if (isCloudMetadataHost(cleanHost)) {
    throw new HttpError(400, 'blocked_outbound_host', 'Outbound target points to a cloud metadata host')
  }
  const extraHosts = options.extraControlPlaneHosts ?? collectDynamicControlPlaneHosts(options)
  if (mode === 'intranet' && isInternalControlPlaneHost(cleanHost, extraHosts)) {
    throw new HttpError(400, 'blocked_outbound_host', 'Outbound target points to an internal control-plane host')
  }
  if (mode === 'public') {
    try {
      // Isolate from IM-specific host allowlist env so generic outbound requests never inherit IM exceptions.
      assertSafeImEndpointUrl(parsed.href, { allowedProtocols, allowFromEnvList: '' })
    } catch (err) {
      const code = err instanceof Error ? err.message : 'blocked_outbound_host'
      throw new HttpError(400, 'blocked_outbound_host', `Outbound target blocked by SSRF guard: ${code}`)
    }
  }
  if (net.isIP(stripZoneId(cleanHost)) !== 0) {
    if (isIpRejected(cleanHost, mode)) {
      throw new HttpError(400, 'blocked_outbound_host', 'Outbound target resolves to a blocked address')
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
    if (isIpRejected(entry.address, mode)) {
      throw new HttpError(400, 'blocked_outbound_host', 'Outbound hostname resolves to a blocked address')
    }
  }
  return parsed
}

function createPinnedLookup(mode: IpCheckMode): net.LookupFunction {
  return (hostname, options, callback) => {
    const cleanHost = normalizeHost(hostname)
    const wantAll = options.all === true
    const lookupOpts: dns.LookupAllOptions = {
      all: true,
      ...(options.family === 4 || options.family === 6 ? { family: options.family } : {}),
      ...(options.hints !== undefined ? { hints: options.hints } : {}),
      ...(options.verbatim !== undefined ? { verbatim: options.verbatim } : {}),
      ...(options.order !== undefined ? { order: options.order } : {}),
    }
    dns.lookup(cleanHost, lookupOpts, (err, addresses) => {
      if (err !== null) {
        callback(err, wantAll ? [] : '', 0)
        return
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(new HttpError(400, 'blocked_outbound_host', 'Outbound hostname resolved to no addresses'), wantAll ? [] : '', 0)
        return
      }
      for (const entry of addresses) {
        if (isIpRejected(entry.address, mode)) {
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

function getCustomCaBundle(tlsCaPem: string): readonly string[] {
  const tlsWithGetCa = tls as typeof tls & {
    getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => readonly string[]
  }
  const baseCas = typeof tlsWithGetCa.getCACertificates === 'function'
    ? tlsWithGetCa.getCACertificates('default')
    : tls.rootCertificates
  return [...baseCas, tlsCaPem]
}

const SUPPORTED_ENCODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br'])
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024
const BOMB_RATIO_MIN_BYTES = 4 * 1024 * 1024
const SSE_BOMB_RATIO_MIN_BYTES = 16 * 1024 * 1024
const MAX_DECOMPRESSION_RATIO = 100

function maybeDecompressResponseStream(
  res: http.IncomingMessage,
  headers: Headers,
): { stream: Readable; destroy: (reason: Error) => void; decompressed: boolean } {
  const rawEncoding = headers.get('content-encoding')
  if (rawEncoding === null || rawEncoding.trim() === '') {
    return { stream: res, destroy: (reason) => { res.destroy(reason) }, decompressed: false }
  }
  const encodings = rawEncoding
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(part => part !== '' && part !== 'identity')
  if (encodings.length === 0) {
    headers.delete('content-encoding')
    return { stream: res, destroy: (reason) => { res.destroy(reason) }, decompressed: false }
  }
  if (encodings.length > 3 || !encodings.every(enc => SUPPORTED_ENCODINGS.has(enc))) {
    // Keep unsupported encodings intact so downstream enforcing DLP can fail closed.
    return { stream: res, destroy: (reason) => { res.destroy(reason) }, decompressed: false }
  }

  const isEventStream = (headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')
  const ratioCheckThreshold = isEventStream ? SSE_BOMB_RATIO_MIN_BYTES : BOMB_RATIO_MIN_BYTES
  let compressedBytes = 0
  let decompressedBytes = 0
  let pipelineStarted = false
  let destroyed = false
  const decoders: Array<ReturnType<typeof zlib.createGunzip> | ReturnType<typeof zlib.createInflate> | ReturnType<typeof zlib.createBrotliDecompress>> = []

  const destroyAll = (reason?: Error): void => {
    if (destroyed) return
    destroyed = true
    res.destroy(reason)
    for (const dec of decoders) dec.destroy(reason)
  }

  const failPipeline = (err: Error): void => {
    destroyAll(err)
    if (!output.destroyed) output.destroy(err)
  }

  const output = new Transform({
    transform(chunk, _enc, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
      decompressedBytes += buf.byteLength
      if (
        (!isEventStream && decompressedBytes > MAX_DECOMPRESSED_BYTES)
        || (decompressedBytes > ratioCheckThreshold && decompressedBytes > Math.max(1, compressedBytes) * MAX_DECOMPRESSION_RATIO)
      ) {
        const bombErr = new HttpError(502, 'outbound_decompression_limit', 'Upstream compressed response exceeded decompression safety limit')
        destroyAll(bombErr)
        callback(bombErr)
        return
      }
      callback(null, buf)
    },
  })

  const ensureDecoderPipeline = (): ReturnType<typeof zlib.createGunzip> | ReturnType<typeof zlib.createInflate> | ReturnType<typeof zlib.createBrotliDecompress> => {
    if (pipelineStarted) return decoders[0] as ReturnType<typeof zlib.createGunzip>
    pipelineStarted = true
    for (let i = encodings.length - 1; i >= 0; i -= 1) {
      const enc = encodings[i]
      const decoder = enc === 'br'
        ? zlib.createBrotliDecompress()
        : enc === 'deflate'
          ? zlib.createInflate()
          : zlib.createGunzip()
      decoder.on('error', (err) => { failPipeline(err instanceof Error ? err : new Error(String(err))) })
      decoders.push(decoder)
    }
    for (let i = 0; i < decoders.length - 1; i += 1) {
      const curr = decoders[i]
      const next = decoders[i + 1]
      if (curr !== undefined && next !== undefined) curr.pipe(next)
    }
    const last = decoders[decoders.length - 1]
    if (last !== undefined) last.pipe(output)
    return decoders[0] as ReturnType<typeof zlib.createGunzip>
  }

  // Defer zlib initialization until the first non-empty byte arrives so empty 200/202 responses
  // carrying Content-Encoding: gzip/deflate/br resolve cleanly instead of throwing Z_BUF_ERROR.
  res.on('data', (chunk: Buffer | string) => {
    if (destroyed) return
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (buf.byteLength === 0) return
    compressedBytes += buf.byteLength
    const first = ensureDecoderPipeline()
    if (!first.write(buf)) {
      res.pause()
      first.once('drain', () => {
        if (!destroyed) res.resume()
      })
    }
  })
  res.once('end', () => {
    if (destroyed) return
    if (!pipelineStarted) {
      output.end()
      return
    }
    decoders[0]?.end()
  })
  res.once('error', (err) => {
    failPipeline(err instanceof Error ? err : new Error(String(err)))
  })
  res.once('close', () => {
    if (!destroyed && !res.readableEnded) {
      failPipeline(new Error('upstream_stream_closed_prematurely'))
    }
  })
  output.once('close', () => {
    if (!destroyed) destroyAll()
  })

  headers.delete('content-encoding')
  headers.delete('content-length')
  return {
    stream: output,
    destroy: (reason) => {
      failPipeline(reason)
    },
    decompressed: true,
  }
}

/**
 * Outbound HTTP request helper that binds DNS SSRF validation directly to socket
 * connection establishment (no DNS rebinding TOCTOU), disables keep-alive pooling so
 * pinned DNS lookup runs per connection, refuses 3xx redirects, transparently decodes
 * standard HTTP compressions, and honors an optional custom enterprise root CA (`tlsCaPem`).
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
  const mode = effectiveIpCheckMode(parsed, options)
  const isHttps = parsed.protocol === 'https:'
  const hasCustomCa = isHttps && typeof options.tlsCaPem === 'string' && options.tlsCaPem.trim() !== ''
  if (baseFetch !== fetch || (mode === 'allow-all' && !hasCustomCa)) {
    return baseFetch(parsed.href, { ...init, redirect: init.redirect === 'manual' ? 'manual' : 'error' })
  }
  const cleanHost = normalizeHost(parsed.hostname)
  if (net.isIP(stripZoneId(cleanHost)) !== 0 && isIpRejected(cleanHost, mode)) {
    throw new HttpError(400, 'blocked_outbound_host', 'Outbound target resolves to a blocked address')
  }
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
    else if (init.body instanceof ArrayBuffer) buf = Buffer.from(init.body)
    else throw new HttpError(400, 'invalid_body', 'Unsupported outbound request body type')
    bodyBuf = buf
    reqHeaders['content-length'] = String(buf.byteLength)
  }

  return new Promise<Response>((resolveRes, rejectRes) => {
    let settled = false
    let destroyResponse: ((reason: Error) => void) | undefined
    const onAbort = (): void => {
      const reason = init.signal?.reason instanceof Error ? init.signal.reason : new Error('request_aborted')
      req.destroy(reason)
      destroyResponse?.(reason)
    }
    const cleanupAbort = (): void => {
      init.signal?.removeEventListener('abort', onAbort)
    }
    const reqMethod = (init.method ?? 'GET').toUpperCase()
    const req = requester({
      hostname: cleanHost,
      port: Number(parsed.port) || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: reqMethod,
      headers: reqHeaders,
      agent: false,
      ...(mode !== 'allow-all' ? { lookup: createPinnedLookup(mode) } : {}),
      ...(isHttps && net.isIP(stripZoneId(cleanHost)) === 0 ? { servername: cleanHost } : {}),
      ...(hasCustomCa ? { ca: [...getCustomCaBundle(options.tlsCaPem as string)] } : {}),
    }, (res) => {
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && init.redirect !== 'manual') {
        res.destroy()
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
      const nullBody = reqMethod === 'HEAD' || status === 101 || status === 204 || status === 205 || status === 304
      let webStream: ReadableStream<Uint8Array> | null = null
      let decompressedStream = false
      if (nullBody) {
        res.resume()
        destroyResponse = (reason) => { res.destroy(reason) }
      } else {
        const decoded = maybeDecompressResponseStream(res, headers)
        decompressedStream = decoded.decompressed
        destroyResponse = decoded.destroy
        webStream = Readable.toWeb(decoded.stream) as ReadableStream<Uint8Array>
        decoded.stream.once('end', cleanupAbort)
        decoded.stream.once('close', cleanupAbort)
      }
      if (!settled) {
        settled = true
        if (!decompressedStream) {
          res.once('end', cleanupAbort)
          res.once('close', cleanupAbort)
        }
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
