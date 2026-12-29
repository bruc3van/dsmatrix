/**
 * SSRF guard for operator-configured and upstream-returned IM channel endpoints.
 * Rejects plaintext non-allowlisted schemes and loopback/link-local/RFC1918/metadata
 * destinations unless explicitly allowlisted via `DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS`.
 * @module @dsmatrix/im-adapters/endpoint-guard
 */

import net from 'node:net'

function parseAllowedHosts(envValue: string | undefined): Set<string> {
  const out = new Set<string>()
  if (typeof envValue !== 'string' || envValue.trim() === '') return out
  for (const part of envValue.split(',')) {
    const item = part.trim().toLowerCase()
    if (item !== '') out.add(item)
  }
  return out
}

function isHostAllowlisted(parsed: URL, allowlist: Set<string>): boolean {
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  const hostPort = parsed.port !== '' ? `${host}:${parsed.port}` : host
  return allowlist.has(host) || allowlist.has(hostPort)
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const a = parts[0] as number
  const b = parts[1] as number
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function isBlockedHostnameOrIp(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  const ipVer = net.isIP(host)
  if (ipVer === 4) return isBlockedIpv4(host)
  if (ipVer === 6) {
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true
    if (host.startsWith('fe80:') || host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
      return true
    }
    if (host.startsWith('fc') || host.startsWith('fd')) return true
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice(7)
      if (net.isIP(mapped) === 4) return isBlockedIpv4(mapped)
      const hexParts = mapped.split(':')
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0] ?? '', 16)
        const lo = Number.parseInt(hexParts[1] ?? '', 16)
        if (Number.isInteger(hi) && Number.isInteger(lo)) {
          const ipv4 = `${String((hi >> 8) & 0xff)}.${String(hi & 0xff)}.${String((lo >> 8) & 0xff)}.${String(lo & 0xff)}`
          return isBlockedIpv4(ipv4)
        }
      }
      return true
    }
  }
  return false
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
  const allowlist = parseAllowedHosts(options.allowFromEnvList ?? process.env['DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS'])
  const allowlisted = isHostAllowlisted(parsed, allowlist)
  const proto = parsed.protocol.toLowerCase()
  const secureMatch = options.allowedProtocols.includes(proto)
  const allowlistedPlaintext = allowlisted && (proto === 'http:' || proto === 'ws:')
  if (!secureMatch && !allowlistedPlaintext) {
    throw new Error('invalid_im_endpoint_protocol')
  }
  if (!allowlisted && isBlockedHostnameOrIp(parsed.hostname)) {
    throw new Error('blocked_im_endpoint_host')
  }
  return parsed
}

export function isSafeWeixinBaseUrl(candidateUrl: string, currentApiBase: string): boolean {
  let candidate: URL
  let current: URL
  try {
    candidate = new URL(candidateUrl.trim())
    current = new URL(currentApiBase.trim())
  } catch (_badBaseUrl) {
    // Reject malformed baseurl overrides from upstream QR responses.
    return false
  }
  if (candidate.username !== '' || candidate.password !== '') return false
  if (candidate.origin === current.origin) return true
  if (candidate.protocol !== 'https:') return false
  const host = candidate.hostname.toLowerCase()
  return host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
}
