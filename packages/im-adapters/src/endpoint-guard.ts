/**
 * SSRF guard for operator-configured and upstream-returned IM channel endpoints.
 * Rejects plaintext non-allowlisted schemes and loopback/link-local/RFC1918/metadata
 * destinations unless explicitly allowlisted via `DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS`.
 * @module @dsmatrix/im-adapters/endpoint-guard
 */

import dns from 'node:dns'
import net from 'node:net'

function normalizeHostname(rawHostname: string): string {
  return rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
}

function normalizeAllowlistEntry(raw: string): string[] {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '') return []
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(trimmed)
  if (bracketed?.[1] !== undefined) {
    const host = bracketed[1].replace(/\.+$/u, '')
    if (host === '') return []
    const port = bracketed[2]
    return port !== undefined ? [`${host}:${port}`, `[${host}]:${port}`] : [host]
  }
  const stripped = trimmed.replace(/\.+$/u, '')
  return stripped !== '' && stripped !== trimmed ? [trimmed, stripped] : [trimmed]
}

function parseAllowedHosts(envValue: string | undefined): Set<string> {
  const out = new Set<string>()
  if (typeof envValue !== 'string' || envValue.trim() === '') return out
  for (const part of envValue.split(',')) {
    for (const entry of normalizeAllowlistEntry(part)) {
      out.add(entry)
    }
  }
  return out
}

function defaultPortForProtocol(protocol: string): string {
  const p = protocol.toLowerCase()
  if (p === 'https:' || p === 'wss:') return '443'
  if (p === 'http:' || p === 'ws:') return '80'
  return ''
}

function isHostAllowlisted(parsed: URL, allowlist: Set<string>): boolean {
  const host = normalizeHostname(parsed.hostname)
  if (allowlist.has(host)) return true
  const effPort = parsed.port !== '' ? parsed.port : defaultPortForProtocol(parsed.protocol)
  if (effPort === '') return false
  return allowlist.has(`${host}:${effPort}`) || (host.includes(':') && allowlist.has(`[${host}]:${effPort}`))
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const a = parts[0] as number
  const b = parts[1] as number
  const c = parts[2] as number
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && c === 0) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function parseIpv6Groups(raw: string): number[] | undefined {
  const zoneIdx = raw.indexOf('%')
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw
  const halves = addr.split('::')
  if (halves.length > 2) return undefined
  const parseSide = (side: string): number[] | undefined => {
    if (side === '') return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? ''
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || net.isIP(tok) !== 4) return undefined
        const octets = tok.split('.').map((p) => Number(p))
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
        out.push(((octets[0] as number) << 8) | (octets[1] as number))
        out.push(((octets[2] as number) << 8) | (octets[3] as number))
      } else {
        if (!/^[0-9a-f]{1,4}$/iu.test(tok)) return undefined
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }
  const left = parseSide(halves[0] ?? '')
  if (left === undefined) return undefined
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined
  }
  const right = parseSide(halves[1] ?? '')
  if (right === undefined) return undefined
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return undefined
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${String((hi >> 8) & 0xff)}.${String(hi & 0xff)}.${String((lo >> 8) & 0xff)}.${String(lo & 0xff)}`
}

function isBlockedIpv6(host: string): boolean {
  const groups = parseIpv6Groups(host)
  if (groups === undefined) return true
  const g0 = groups[0] as number
  const g1 = groups[1] as number
  const g2 = groups[2] as number
  const g3 = groups[3] as number
  const g4 = groups[4] as number
  const g5 = groups[5] as number
  const g6 = groups[6] as number
  const g7 = groups[7] as number
  // Unspecified (::) and loopback (::1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true
  }
  // IPv4-compatible (::a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4(groupsToIpv4(g6, g7))
  }
  // IPv4-mapped (::ffff:a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isBlockedIpv4(groupsToIpv4(g6, g7))
  }
  // IPv4-translated (::ffff:0:a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isBlockedIpv4(groupsToIpv4(g6, g7))
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIpv4(groupsToIpv4(g6, g7))
  }
  // NAT64 local-use prefix (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true
  // 6to4 (2002::/16) and Teredo (2001:0000::/32) transition prefixes
  if (g0 === 0x2002) return true
  if (g0 === 0x2001 && g1 === 0) return true
  // Link-local (fe80::/10) and deprecated site-local (fec0::/10)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true
  // Unique local (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return true
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return true
  // Discard-only (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true
  return false
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = normalizeHostname(rawIp)
  const ipVer = net.isIP(ip)
  if (ipVer === 4) return isBlockedIpv4(ip)
  if (ipVer === 6) return isBlockedIpv6(ip)
  return true
}

export function isImEndpointHostAllowlisted(parsed: URL, allowFromEnvList?: string): boolean {
  const allowlist = parseAllowedHosts(allowFromEnvList ?? process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'])
  return isHostAllowlisted(parsed, allowlist)
}

export function createSafeDnsLookup(allowlistOrUrl?: URL | string): net.LookupFunction {
  const parsedArg = allowlistOrUrl instanceof URL
    ? allowlistOrUrl
    : (typeof allowlistOrUrl === 'string' && /^[a-z][a-z0-9+.-]*:\/\//iu.test(allowlistOrUrl.trim())
        ? tryParseUrl(allowlistOrUrl)
        : undefined)
  const explicitAllowEnv = typeof allowlistOrUrl === 'string' && parsedArg === undefined
    ? allowlistOrUrl
    : undefined
  const targetPort = parsedArg !== undefined
    ? (parsedArg.port !== '' ? parsedArg.port : defaultPortForProtocol(parsedArg.protocol))
    : ''

  return (hostname, options, callback) => {
    const cleanHost = normalizeHostname(hostname)
    const allowlist = parseAllowedHosts(explicitAllowEnv ?? process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'])
    const allowlisted = allowlist.has(cleanHost)
      || (targetPort !== '' && (allowlist.has(`${cleanHost}:${targetPort}`) || (cleanHost.includes(':') && allowlist.has(`[${cleanHost}]:${targetPort}`))))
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
        callback(new Error('blocked_im_endpoint_host'), wantAll ? [] : '', 0)
        return
      }
      if (!allowlisted) {
        if (isBlockedHostnameOrIp(cleanHost)) {
          callback(new Error('blocked_im_endpoint_host'), wantAll ? [] : '', 0)
          return
        }
        for (const entry of addresses) {
          if (isBlockedIpAddress(entry.address)) {
            callback(new Error('blocked_im_endpoint_host'), wantAll ? [] : '', 0)
            return
          }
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

function isBlockedHostnameOrIp(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname)
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  const ipVer = net.isIP(host)
  if (ipVer === 4) return isBlockedIpv4(host)
  if (ipVer === 6) return isBlockedIpv6(host)
  return false
}

function tryParseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw.trim())
  } catch (_badUrl) {
    // Reject malformed URLs cleanly without throwing during boolean checks.
    return undefined
  }
}

function isSafeOriginUrl(rawUrl: string): URL | undefined {
  try {
    return assertSafeImEndpointUrl(rawUrl, { allowedProtocols: ['https:'] })
  } catch (_unsafeOrigin) {
    // Untrusted base/CDN URLs cannot authorize same-origin matches.
    return undefined
  }
}

export interface AssertSafeEndpointOptions {
  readonly allowedProtocols: readonly string[]
  readonly allowFromEnvList?: string
}

export function assertSafeImEndpointUrl(rawUrl: string, options: AssertSafeEndpointOptions): URL {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch (_badUrl) {
    // Convert malformed URL errors into a structured validation error code.
    throw new Error('invalid_im_endpoint_url')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('invalid_im_endpoint_credentials')
  }
  if (parsed.origin === 'null') {
    throw new Error('invalid_im_endpoint_protocol')
  }
  const allowlist = parseAllowedHosts(options.allowFromEnvList ?? process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'])
  const allowlisted = isHostAllowlisted(parsed, allowlist)
  const proto = parsed.protocol.toLowerCase()
  const secureMatch = options.allowedProtocols.includes(proto)
  const allowlistedPlaintext = allowlisted && (
    (proto === 'http:' && options.allowedProtocols.includes('https:'))
    || (proto === 'ws:' && options.allowedProtocols.includes('wss:'))
  )
  if (!secureMatch && !allowlistedPlaintext) {
    throw new Error('invalid_im_endpoint_protocol')
  }
  if (!allowlisted && isBlockedHostnameOrIp(parsed.hostname)) {
    throw new Error('blocked_im_endpoint_host')
  }
  return parsed
}

export function isSafeWeixinBaseUrl(candidateUrl: string, currentApiBase: string): boolean {
  const candidate = tryParseUrl(candidateUrl)
  if (candidate === undefined || candidate.origin === 'null') return false
  if (candidate.username !== '' || candidate.password !== '') return false
  const allowlist = parseAllowedHosts(process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'])
  const allowlisted = isHostAllowlisted(candidate, allowlist)
  const validScheme = candidate.protocol === 'https:' || (allowlisted && candidate.protocol === 'http:')
  if (!validScheme) return false
  const safeCurrent = isSafeOriginUrl(currentApiBase)
  if (safeCurrent !== undefined && candidate.origin === safeCurrent.origin) return true
  if (candidate.protocol !== 'https:') return false
  if (isBlockedHostnameOrIp(candidate.hostname)) return false
  const host = normalizeHostname(candidate.hostname)
  return host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
}

export function isSafeWeixinCdnUrl(
  candidateUrl: string,
  apiBase: string,
  configuredCdnBase?: string,
): boolean {
  const candidate = tryParseUrl(candidateUrl)
  if (candidate === undefined || candidate.origin === 'null') return false
  if (candidate.username !== '' || candidate.password !== '') return false
  const allowlist = parseAllowedHosts(process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'])
  const allowlisted = isHostAllowlisted(candidate, allowlist)
  const validScheme = candidate.protocol === 'https:' || (allowlisted && candidate.protocol === 'http:')
  if (!validScheme) return false
  const safeApi = isSafeOriginUrl(apiBase)
  if (safeApi !== undefined && candidate.origin === safeApi.origin) return true
  if (configuredCdnBase !== undefined && configuredCdnBase.trim() !== '') {
    const safeCfg = isSafeOriginUrl(configuredCdnBase)
    if (safeCfg !== undefined && candidate.origin === safeCfg.origin) return true
  }
  if (allowlisted) return true
  if (candidate.protocol !== 'https:') return false
  if (isBlockedHostnameOrIp(candidate.hostname)) return false
  const host = normalizeHostname(candidate.hostname)
  return host === 'weixin.qq.com'
    || host.endsWith('.weixin.qq.com')
    || host.endsWith('.qpic.cn')
    || host.endsWith('.gtimg.cn')
}
