/**
 * Trusted reverse-proxy parsing and canonical client IP extraction for auth
 * rate limiting. Fail-closed by default (`off`): forwarded headers are ignored
 * unless the immediate TCP peer matches the configured trust policy.
 * @module @dsmatrix/server/client-ip
 */

interface Ipv4Cidr {
  readonly network: number
  readonly mask: number
}

interface Ipv6Cidr {
  readonly network: bigint
  readonly mask: bigint
}

export interface TrustProxyPolicy {
  readonly mode: 'off' | 'loopback' | 'private' | 'custom'
  readonly allowLoopback: boolean
  readonly allowPrivate: boolean
  readonly exactIps: ReadonlySet<string>
  readonly ipv4Cidrs: readonly Ipv4Cidr[]
  readonly ipv6Cidrs: readonly Ipv6Cidr[]
  readonly raw: string
}

export const OFF_TRUST_PROXY: TrustProxyPolicy = {
  mode: 'off',
  allowLoopback: false,
  allowPrivate: false,
  exactIps: new Set<string>(),
  ipv4Cidrs: [],
  ipv6Cidrs: [],
  raw: 'off',
}

function parseIpv4Uint32(ip: string): number | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  let out = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    if (part.length > 1 && part.startsWith('0')) return undefined
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
    out = (out * 256) + n
  }
  return out >>> 0
}

function uint32ToIpv4(v4: number): string {
  return `${String((v4 >>> 24) & 0xff)}.${String((v4 >>> 16) & 0xff)}.${String((v4 >>> 8) & 0xff)}.${String(v4 & 0xff)}`
}

function parseIpv6Groups(raw: string): number[] | undefined {
  if (!raw.includes(':')) return undefined
  const zoneIdx = raw.indexOf('%')
  const addr = (zoneIdx > 0 ? raw.slice(0, zoneIdx) : raw).toLowerCase()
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
        const v4 = parseIpv4Uint32(tok)
        if (v4 === undefined) return undefined
        out.push((v4 >>> 16) & 0xffff)
        out.push(v4 & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(tok)) return undefined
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

function groupsToBigInt(groups: readonly number[]): bigint {
  let acc = 0n
  for (const g of groups) {
    acc = (acc << 16n) | BigInt(g & 0xffff)
  }
  return acc
}

function formatRfc5952(groups: readonly number[]): string {
  // Collapse the longest run of >= 2 zero groups (leftmost wins ties).
  let bestStart = -1
  let bestLen = 0
  let curStart = -1
  let curLen = 0
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i
      curLen += 1
      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    } else {
      curStart = -1
      curLen = 0
    }
  }
  const hex = groups.map(g => g.toString(16))
  if (bestLen < 2) return hex.join(':')
  const left = hex.slice(0, bestStart).join(':')
  const right = hex.slice(bestStart + bestLen).join(':')
  return `${left}::${right}`
}

export function normalizeIpLiteral(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  let candidate = raw.trim()
  if (candidate === '') return undefined
  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1).trim()
    if (!candidate.includes(':')) return undefined
  }
  if (candidate.includes(':')) {
    const groups = parseIpv6Groups(candidate)
    if (groups === undefined) return undefined
    // Canonicalize all IPv4-mapped IPv6 forms (::ffff:a.b.c.d, ::ffff:x:y, 0:0:0:0:0:ffff:...).
    if (
      groups[0] === 0 && groups[1] === 0 && groups[2] === 0
      && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
    ) {
      const v4 = (((groups[6] ?? 0) << 16) | (groups[7] ?? 0)) >>> 0
      return uint32ToIpv4(v4)
    }
    return formatRfc5952(groups)
  }
  const v4 = parseIpv4Uint32(candidate)
  return v4 !== undefined ? uint32ToIpv4(v4) : undefined
}

function isLoopbackIp(ip: string): boolean {
  if (ip === '::1') return true
  const v4 = parseIpv4Uint32(ip)
  if (v4 === undefined) return false
  return ((v4 >>> 24) & 0xff) === 127
}

function isPrivateIp(ip: string): boolean {
  if (isLoopbackIp(ip)) return true
  const v4 = parseIpv4Uint32(ip)
  if (v4 !== undefined) {
    const a = (v4 >>> 24) & 0xff
    const b = (v4 >>> 16) & 0xff
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    return false
  }
  // IPv6 ULA fc00::/7 only; link-local (169.254.0.0/16, fe80::/10) is excluded by design.
  const groups = parseIpv6Groups(ip)
  if (groups === undefined) return false
  return (((groups[0] ?? 0) & 0xfe00) === 0xfc00)
}

function matchesTrustPolicy(ip: string, policy: TrustProxyPolicy): boolean {
  if (policy.mode === 'off') return false
  if (policy.allowLoopback && isLoopbackIp(ip)) return true
  if (policy.allowPrivate && isPrivateIp(ip)) return true
  if (policy.exactIps.has(ip)) return true
  const v4 = parseIpv4Uint32(ip)
  if (v4 !== undefined) {
    for (const cidr of policy.ipv4Cidrs) {
      if (((v4 & cidr.mask) >>> 0) === cidr.network) return true
    }
    return false
  }
  const groups = parseIpv6Groups(ip)
  if (groups !== undefined && policy.ipv6Cidrs.length > 0) {
    const val = groupsToBigInt(groups)
    for (const cidr of policy.ipv6Cidrs) {
      if ((val & cidr.mask) === cidr.network) return true
    }
  }
  return false
}

export function parseTrustProxy(raw: string | undefined): TrustProxyPolicy {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return OFF_TRUST_PROXY
  const lower = trimmed.toLowerCase()
  if (lower === '0' || lower === 'false' || lower === 'off' || lower === 'none') {
    return OFF_TRUST_PROXY
  }
  if (lower === '1' || lower === 'true' || lower === 'loopback') {
    return {
      mode: 'loopback',
      allowLoopback: true,
      allowPrivate: false,
      exactIps: new Set<string>(),
      ipv4Cidrs: [],
      ipv6Cidrs: [],
      raw: 'loopback',
    }
  }
  if (lower === 'private') {
    return {
      mode: 'private',
      allowLoopback: true,
      allowPrivate: true,
      exactIps: new Set<string>(),
      ipv4Cidrs: [],
      ipv6Cidrs: [],
      raw: 'private',
    }
  }

  let allowLoopback = false
  let allowPrivate = false
  const exactIps = new Set<string>()
  const ipv4Cidrs: Ipv4Cidr[] = []
  const ipv6Cidrs: Ipv6Cidr[] = []
  const normalizedTokens: string[] = []
  const tokens = trimmed.split(',').map(part => part.trim()).filter(Boolean)
  if (tokens.length === 0) return OFF_TRUST_PROXY

  for (const token of tokens) {
    const tokLower = token.toLowerCase()
    if (tokLower === 'loopback') {
      allowLoopback = true
      normalizedTokens.push('loopback')
      continue
    }
    if (tokLower === 'private') {
      allowLoopback = true
      allowPrivate = true
      normalizedTokens.push('private')
      continue
    }
    const slash = token.indexOf('/')
    if (slash !== -1) {
      const baseRaw = token.slice(0, slash).trim()
      const prefixRaw = token.slice(slash + 1).trim()
      if (!/^\d+$/.test(prefixRaw)) {
        throw new Error(`DSMATRIX_TRUST_PROXY contains invalid CIDR entry: ${token}`)
      }
      const prefix = Number(prefixRaw)
      const baseIp = normalizeIpLiteral(baseRaw)
      if (baseIp === undefined) {
        throw new Error(`DSMATRIX_TRUST_PROXY contains invalid CIDR base IP: ${token}`)
      }
      const baseV4 = parseIpv4Uint32(baseIp)
      if (baseV4 !== undefined) {
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
          throw new Error(`DSMATRIX_TRUST_PROXY contains invalid IPv4 CIDR prefix: ${token}`)
        }
        const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0)
        const network = (baseV4 & mask) >>> 0
        ipv4Cidrs.push({ network, mask })
        normalizedTokens.push(`${baseIp}/${String(prefix)}`)
        continue
      }
      const baseGroups = parseIpv6Groups(baseIp)
      if (baseGroups === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
        throw new Error(`DSMATRIX_TRUST_PROXY contains invalid IPv6 CIDR prefix: ${token}`)
      }
      const full128 = (1n << 128n) - 1n
      const mask = prefix === 0 ? 0n : ((full128 << BigInt(128 - prefix)) & full128)
      const network = groupsToBigInt(baseGroups) & mask
      ipv6Cidrs.push({ network, mask })
      normalizedTokens.push(`${baseIp}/${String(prefix)}`)
      continue
    }
    const normalized = normalizeIpLiteral(token)
    if (normalized === undefined) {
      throw new Error(`DSMATRIX_TRUST_PROXY contains invalid IP or keyword: ${token}`)
    }
    exactIps.add(normalized)
    normalizedTokens.push(normalized)
  }

  return {
    mode: 'custom',
    allowLoopback,
    allowPrivate,
    exactIps,
    ipv4Cidrs,
    ipv6Cidrs,
    raw: normalizedTokens.join(','),
  }
}

export function parseForwardedIpToken(raw: string | undefined): string | undefined {
  const direct = normalizeIpLiteral(raw)
  if (direct !== undefined) return direct
  if (typeof raw !== 'string') return undefined
  const candidate = raw.trim()
  if (candidate === '') return undefined

  const bracketed = /^\[([^\]]+)\]:(\d{1,5})$/u.exec(candidate)
  if (bracketed !== null) {
    const portStr = bracketed[2] ?? ''
    if (portStr.startsWith('0')) return undefined
    const port = Number(portStr)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
    return normalizeIpLiteral(`[${bracketed[1] ?? ''}]`)
  }

  const firstColon = candidate.indexOf(':')
  if (firstColon > 0 && firstColon === candidate.lastIndexOf(':')) {
    const hostPart = candidate.slice(0, firstColon)
    const portStr = candidate.slice(firstColon + 1)
    if (!/^[1-9]\d{0,4}$/u.test(portStr)) return undefined
    const port = Number(portStr)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
    const v4 = parseIpv4Uint32(hostPart)
    return v4 !== undefined ? uint32ToIpv4(v4) : undefined
  }
  return undefined
}

export function resolveClientIp(
  req: {
    socket?: { remoteAddress?: string }
    headers?: Record<string, string | string[] | undefined>
  },
  policy: TrustProxyPolicy = OFF_TRUST_PROXY,
): string {
  const peer = normalizeIpLiteral(req.socket?.remoteAddress) ?? req.socket?.remoteAddress ?? 'unknown'
  if (policy.mode === 'off' || peer === 'unknown' || !matchesTrustPolicy(peer, policy)) {
    return peer
  }

  const headers = req.headers
  if (headers !== undefined) {
    const rawXff = headers['x-forwarded-for']
    const xffHeader = Array.isArray(rawXff) ? rawXff.join(',') : rawXff
    if (typeof xffHeader === 'string' && xffHeader.trim() !== '') {
      const rawParts = xffHeader.split(',').map(part => part.trim())
      let leftmostTrusted: string | undefined
      let sawInvalidHop = false
      // Walk right-to-left stripping trusted proxy hops; stop immediately on any
      // malformed/unparseable hop so right-side non-IP tokens never let a client-spoofed
      // left-side entry bypass rate limiting.
      for (let idx = rawParts.length - 1; idx >= 0; idx -= 1) {
        const hop = parseForwardedIpToken(rawParts[idx])
        if (hop === undefined) {
          sawInvalidHop = true
          break
        }
        if (!matchesTrustPolicy(hop, policy)) return hop
        leftmostTrusted = hop
      }
      if (!sawInvalidHop && leftmostTrusted !== undefined) return leftmostTrusted
      if (sawInvalidHop) return peer
    }
    const rawRealIp = headers['x-real-ip']
    const realIpHeader = Array.isArray(rawRealIp) ? rawRealIp[0] : rawRealIp
    const realIp = parseForwardedIpToken(realIpHeader)
    if (realIp !== undefined) return realIp
  }
  return peer
}
