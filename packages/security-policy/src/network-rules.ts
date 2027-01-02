import { isIP } from 'node:net'
import type { NetworkAddressClass, NetworkEgressPolicy, RuleEffect } from './catalog.ts'

export interface NetworkEvaluationResult {
  effect: RuleEffect
  ruleId: string
  ruleNameZh: string
  ruleNameEn: string
  hostname: string
  protocol: string
  addressClass?: NetworkAddressClass
  onNonInteractive: 'deny' | 'allow'
  allowSessionRemember?: boolean
}

function parseIpv4(ip: string): number | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  let out = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return undefined
    const n = Number(part)
    if (n < 0 || n > 255) return undefined
    out = ((out << 8) | n) >>> 0
  }
  return out
}

function expandIpv6(ip: string): bigint | undefined {
  let clean = ip.trim().toLowerCase()
  const zoneIdx = clean.indexOf('%')
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx)
  if (clean.startsWith('[') && clean.endsWith(']')) clean = clean.slice(1, -1)

  const mappedIpv4Match = /^(.*):(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(clean)
  if (mappedIpv4Match !== null) {
    const v4 = parseIpv4(mappedIpv4Match[2] ?? '')
    if (v4 === undefined) return undefined
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    clean = `${mappedIpv4Match[1] ?? ''}:${hi}:${lo}`
  }

  const sides = clean.split('::')
  if (sides.length > 2) return undefined
  const left = sides[0] === '' ? [] : (sides[0] ?? '').split(':')
  const right = sides.length === 2 && (sides[1] ?? '') !== '' ? (sides[1] ?? '').split(':') : []
  const missing = 8 - (left.length + right.length)
  if (sides.length === 1 && missing !== 0) return undefined
  if (sides.length === 2 && missing < 0) return undefined

  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right]
  if (groups.length !== 8) return undefined
  let value = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/u.test(g)) return undefined
    value = (value << 16n) | BigInt(Number.parseInt(g, 16))
  }
  return value
}

function ipv4InCidr(ipNum: number, networkIp: string, prefixLen: number): boolean {
  const net = parseIpv4(networkIp)
  if (net === undefined || prefixLen < 0 || prefixLen > 32) return false
  if (prefixLen === 0) return true
  const mask = (0xffffffff << (32 - prefixLen)) >>> 0
  return (ipNum & mask) === (net & mask)
}

function ipv6InCidr(ipVal: bigint, networkIp: string, prefixLen: number): boolean {
  const net = expandIpv6(networkIp)
  if (net === undefined || prefixLen < 0 || prefixLen > 128) return false
  if (prefixLen === 0) return true
  const shift = BigInt(128 - prefixLen)
  return (ipVal >> shift) === (net >> shift)
}

const CIDR_PREFIX_RE = /^(?:0|[1-9]\d{0,2})$/u

export function isValidCidr(cidr: string): boolean {
  const slash = cidr.indexOf('/')
  if (slash <= 0 || slash !== cidr.lastIndexOf('/')) return false
  const netPart = cidr.slice(0, slash).trim()
  const prefixRaw = cidr.slice(slash + 1).trim()
  if (!CIDR_PREFIX_RE.test(prefixRaw)) return false
  const prefixLen = Number(prefixRaw)
  const netVer = isIP(netPart)
  if (netVer === 4) return prefixLen >= 0 && prefixLen <= 32
  if (netVer === 6) return prefixLen >= 0 && prefixLen <= 128
  return false
}

function stripIpv6Zone(rawIp: string): string {
  const bare = rawIp.trim().replace(/^\[|\]$/gu, '')
  const zoneIdx = bare.indexOf('%')
  return zoneIdx >= 0 ? bare.slice(0, zoneIdx) : bare
}

export function matchCidr(rawIp: string, cidr: string): boolean {
  const slash = cidr.indexOf('/')
  if (slash <= 0 || slash !== cidr.lastIndexOf('/')) return false
  const netPart = cidr.slice(0, slash).trim()
  const prefixRaw = cidr.slice(slash + 1).trim()
  if (!CIDR_PREFIX_RE.test(prefixRaw)) return false
  const prefixLen = Number(prefixRaw)
  if (!Number.isInteger(prefixLen)) return false

  const bareIp = stripIpv6Zone(rawIp)
  const ipVer = isIP(bareIp)
  const netVer = isIP(netPart)
  if (ipVer === 4 && netVer === 4) {
    const ipNum = parseIpv4(bareIp)
    return ipNum !== undefined && ipv4InCidr(ipNum, netPart, prefixLen)
  }
  if (ipVer === 6 && netVer === 6) {
    const ipVal = expandIpv6(bareIp)
    return ipVal !== undefined && ipv6InCidr(ipVal, netPart, prefixLen)
  }
  if (ipVer === 6 && netVer === 4) {
    const ipVal = expandIpv6(bareIp)
    if (ipVal !== undefined && (ipVal >> 32n) === 0xffffn) {
      return ipv4InCidr(Number(ipVal & 0xffffffffn), netPart, prefixLen)
    }
  }
  return false
}

function formatIpv4FromUint32(v4: number): string {
  return `${String((v4 >>> 24) & 0xff)}.${String((v4 >>> 16) & 0xff)}.${String((v4 >>> 8) & 0xff)}.${String(v4 & 0xff)}`
}

function unwrapEmbeddedIpv4(val: bigint, includeTransitionPrefixes = false): string | undefined {
  // Unwrap IPv4-mapped (::ffff:0:0/96), NAT64 well-known (64:ff9b::/96), IPv4-translated (::ffff:0:0:0/96),
  // and deprecated IPv4-compatible (::/96, excluding :: and ::1).
  if (val === 0n || val === 1n) return undefined
  if (
    (val >> 32n) === 0xffffn
    || ipv6InCidr(val, '64:ff9b::', 96)
    || ipv6InCidr(val, '::ffff:0:0:0', 96)
    || (val >> 32n) === 0n
  ) {
    return formatIpv4FromUint32(Number(val & 0xffffffffn))
  }
  if (!includeTransitionPrefixes) return undefined
  // RFC 8215 NAT64 local-use (64:ff9b:1::/48)
  if (ipv6InCidr(val, '64:ff9b:1::', 48)) {
    return formatIpv4FromUint32(Number(val & 0xffffffffn))
  }
  // 6to4 (2002::/16): embedded IPv4 in bits 16..47
  if (ipv6InCidr(val, '2002::', 16)) {
    return formatIpv4FromUint32(Number((val >> 80n) & 0xffffffffn))
  }
  // Teredo (2001:0000::/32): obfuscated IPv4 stored bitwise-inverted in lowest 32 bits
  if (ipv6InCidr(val, '2001::', 32)) {
    return formatIpv4FromUint32((Number(val & 0xffffffffn) ^ 0xffffffff) >>> 0)
  }
  return undefined
}

export function classifyIpAddress(rawIp: string): NetworkAddressClass | undefined {
  const bare = stripIpv6Zone(rawIp)
  const ver = isIP(bare)
  if (ver === 4) {
    const num = parseIpv4(bare)
    if (num === undefined) return undefined
    if (ipv4InCidr(num, '127.0.0.0', 8)) return 'loopback'
    if (ipv4InCidr(num, '10.0.0.0', 8) || ipv4InCidr(num, '172.16.0.0', 12) || ipv4InCidr(num, '192.168.0.0', 16)) {
      return 'private'
    }
    if (ipv4InCidr(num, '169.254.0.0', 16)) return 'link-local'
    if (ipv4InCidr(num, '100.64.0.0', 10)) return 'cgnat'
    if (ipv4InCidr(num, '198.18.0.0', 15)) return 'benchmarking'
    if (ipv4InCidr(num, '224.0.0.0', 4)) return 'multicast'
    if (
      ipv4InCidr(num, '0.0.0.0', 8)
      || ipv4InCidr(num, '192.0.0.0', 24)
      || ipv4InCidr(num, '192.0.2.0', 24)
      || ipv4InCidr(num, '198.51.100.0', 24)
      || ipv4InCidr(num, '203.0.113.0', 24)
      || ipv4InCidr(num, '240.0.0.0', 4)
    ) {
      return 'reserved'
    }
    return 'public'
  }
  if (ver === 6) {
    const val = expandIpv6(bare)
    if (val === undefined) return undefined
    if (val === 1n) return 'loopback'
    if (val === 0n) return 'reserved'
    const embedded = unwrapEmbeddedIpv4(val)
    if (embedded !== undefined) return classifyIpAddress(embedded)
    // RFC 8215 local-use NAT64 prefix (64:ff9b:1::/48) must never be treated as public.
    if (ipv6InCidr(val, 'fc00::', 7) || ipv6InCidr(val, 'fec0::', 10) || ipv6InCidr(val, '64:ff9b:1::', 48)) return 'private'
    if (ipv6InCidr(val, 'fe80::', 10)) return 'link-local'
    if (ipv6InCidr(val, 'ff00::', 8)) return 'multicast'
    if (
      ipv6InCidr(val, '2001:db8::', 32)
      || ipv6InCidr(val, '100::', 64)
      || ipv6InCidr(val, '2001:2::', 48)
      || ipv6InCidr(val, '2002::', 16)
      || ipv6InCidr(val, '2001::', 32)
    ) {
      return 'reserved'
    }
    return 'public'
  }
  return undefined
}

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu

export function validateHostnameRulePattern(pattern: string): { ok: boolean; reason?: string } {
  const trimmed = pattern.trim()
  if (trimmed === '') {
    return { ok: false, reason: '域名规则不能为空' }
  }
  if (trimmed.length > 255) {
    return { ok: false, reason: '域名规则长度不能超过 255 字符' }
  }
  if (/\s/u.test(trimmed) || trimmed.includes('://') || trimmed.includes('/') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes(':')) {
    return { ok: false, reason: `域名规则「${trimmed}」仅允许填写主机名或 *.domain.com，不能包含协议头、端口或路径` }
  }
  const normalized = trimmed.toLowerCase().replace(/\.+$/u, '')
  const body = normalized.startsWith('*.') ? normalized.slice(2) : normalized
  if (body.includes('*')) {
    return { ok: false, reason: `域名规则「${trimmed}」仅支持前缀 *. 通配子域名` }
  }
  const labels = body.split('.')
  if (labels.length === 0 || (normalized.startsWith('*.') && labels.length < 2)) {
    return { ok: false, reason: `域名规则「${trimmed}」格式无效，通配规则须为 *.domain.com 形式` }
  }
  if (!labels.every(label => HOSTNAME_LABEL_RE.test(label))) {
    return { ok: false, reason: `域名规则「${trimmed}」包含非法主机名字符` }
  }
  return { ok: true }
}

export function matchHostnamePattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  const pat = pattern.trim().toLowerCase().replace(/\.+$/u, '')
  if (host === '' || pat === '') return false
  if (pat === host) return true
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1)
    return host.endsWith(suffix) && host.length > suffix.length
  }
  return false
}

export const DEFAULT_INTRANET_SUFFIXES = ['.local', '.internal', '.corp', '.lan', '.intranet'] as const
export const CLOUD_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog'])
export const CLOUD_METADATA_IPS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.170.23',
  '100.100.100.200',
  'fd00:ec2::254',
])
export const DEFAULT_BROWSER_POOL_PORTS = new Set<number>([80, 443])

export function isCloudMetadataTarget(hostname: string, addressClass: NetworkAddressClass | undefined): boolean {
  if (addressClass === 'link-local') return true
  const bare = stripIpv6Zone(hostname).toLowerCase()
  if (CLOUD_METADATA_HOSTS.has(bare)) return true
  if (CLOUD_METADATA_IPS.has(bare)) return true
  if (isIP(bare) === 6) {
    const val = expandIpv6(bare)
    if (val !== undefined) {
      const awsImds = expandIpv6('fd00:ec2::254')
      if (awsImds !== undefined && val === awsImds) return true
      const embedded = unwrapEmbeddedIpv4(val, true)
      if (embedded !== undefined) {
        if (CLOUD_METADATA_IPS.has(embedded)) return true
        if (classifyIpAddress(embedded) === 'link-local') return true
      }
    }
  }
  return false
}

export function matchesIntranetSuffix(hostname: string, rawSuffix: string): boolean {
  const cleaned = rawSuffix.trim().toLowerCase().replace(/\.+$/u, '')
  if (cleaned === '' || cleaned === '.') return false
  const withDot = cleaned.startsWith('.') ? cleaned : '.' + cleaned
  const bare = withDot.slice(1)
  return hostname === bare || (hostname.endsWith(withDot) && hostname.length > withDot.length)
}

export function isPublicBrowserTargetIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  const addressClass = classifyIpAddress(cleaned)
  if (addressClass !== 'public') return false
  return !isCloudMetadataTarget(cleaned, addressClass)
}

export function evaluateBrowserPoolEgressHostname(
  rawHostname: string,
  rawProtocol: string,
  port: number,
  policy: NetworkEgressPolicy | undefined,
  allowedPorts: ReadonlySet<number> = DEFAULT_BROWSER_POOL_PORTS,
): NetworkEvaluationResult {
  const protocol = rawProtocol.trim().toLowerCase()
  const trimmedHost = rawHostname.trim()
  let hostname = ''
  if (trimmedHost !== '' && !/[\s/?#@\\]/u.test(trimmedHost)) {
    const bracketed = trimmedHost.includes(':') && !trimmedHost.startsWith('[') ? `[${trimmedHost}]` : trimmedHost
    try {
      const parsed = new URL(`http://${bracketed}/`)
      if (parsed.port === '' && parsed.pathname === '/' && parsed.username === '' && parsed.password === '') {
        hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
      }
    } catch (_invalidHost) {
      hostname = ''
    }
  }
  const addressClass = hostname !== '' ? classifyIpAddress(hostname) : undefined

  if (hostname === '') {
    return {
      effect: 'deny',
      ruleId: 'network.invalid-url',
      ruleNameZh: '无效的主机名',
      ruleNameEn: 'Invalid Hostname',
      hostname,
      protocol,
      onNonInteractive: 'deny',
    }
  }

  if (protocol !== 'http:' && protocol !== 'https:') {
    return {
      effect: 'deny',
      ruleId: 'network.unsupported-protocol',
      ruleNameZh: '受限网络协议',
      ruleNameEn: 'Unsupported Network Protocol',
      hostname,
      protocol,
      ...(addressClass !== undefined ? { addressClass } : {}),
      onNonInteractive: 'deny',
    }
  }

  if (!Number.isInteger(port) || !allowedPorts.has(port)) {
    return {
      effect: 'deny',
      ruleId: 'network.port-not-allowed',
      ruleNameZh: '禁止访问的非标准端口',
      ruleNameEn: 'Disallowed Target Port',
      hostname,
      protocol,
      ...(addressClass !== undefined ? { addressClass } : {}),
      onNonInteractive: 'deny',
    }
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return {
      effect: 'deny',
      ruleId: 'network.loopback-denied',
      ruleNameZh: '禁止访问回环地址',
      ruleNameEn: 'Loopback Target Denied',
      hostname,
      protocol,
      addressClass: 'loopback',
      onNonInteractive: 'deny',
    }
  }

  if (isCloudMetadataTarget(hostname, addressClass)) {
    return {
      effect: 'deny',
      ruleId: 'network.link-local-metadata',
      ruleNameZh: '链路本地与云元数据地址防护',
      ruleNameEn: 'Link-Local & Cloud Metadata Guard',
      hostname,
      protocol,
      ...(addressClass !== undefined ? { addressClass } : {}),
      onNonInteractive: 'deny',
    }
  }

  const suffixes = [...DEFAULT_INTRANET_SUFFIXES, ...(policy?.intranetSuffixes ?? [])]
  if (suffixes.some((suffix) => matchesIntranetSuffix(hostname, suffix))) {
    return {
      effect: 'deny',
      ruleId: 'network.intranet-suffix-denied',
      ruleNameZh: '禁止访问内网后缀域名',
      ruleNameEn: 'Intranet Suffix Denied',
      hostname,
      protocol,
      ...(addressClass !== undefined ? { addressClass } : {}),
      onNonInteractive: 'deny',
    }
  }

  if (addressClass !== undefined && !isPublicBrowserTargetIp(hostname)) {
    return {
      effect: 'deny',
      ruleId: 'network.non-public-ip',
      ruleNameZh: '禁止访问非公网 IP 地址',
      ruleNameEn: 'Non-Public IP Address Denied',
      hostname,
      protocol,
      addressClass,
      onNonInteractive: 'deny',
    }
  }

  for (const denied of policy?.denyDomains ?? []) {
    if (denied.trim() === '*' || matchHostnamePattern(hostname, denied)) {
      return {
        effect: 'deny',
        ruleId: 'network.domain-denied',
        ruleNameZh: '禁止访问的目标域名',
        ruleNameEn: 'Denied Target Domain',
        hostname,
        protocol,
        ...(addressClass !== undefined ? { addressClass } : {}),
        onNonInteractive: 'deny',
      }
    }
  }

  const allowlist = [
    ...(policy?.allowDomains ?? []),
    ...(policy?.hostnameAllowlist ?? []),
  ].filter((item) => item.trim() !== '')
  if (allowlist.length > 0 && !allowlist.some((pat) => matchHostnamePattern(hostname, pat))) {
    return {
      effect: 'deny',
      ruleId: 'network.domain-not-allowlisted',
      ruleNameZh: '目标域名不在允许列表中',
      ruleNameEn: 'Target Domain Not Allowlisted',
      hostname,
      protocol,
      ...(addressClass !== undefined ? { addressClass } : {}),
      onNonInteractive: 'deny',
    }
  }

  if (protocol === 'http:' && policy?.remoteHttpEffect === 'deny') {
    return {
      effect: 'deny',
      ruleId: 'network.plaintext-http',
      ruleNameZh: '远程明文 HTTP 访问限制',
      ruleNameEn: 'Remote Plaintext HTTP Restriction',
      hostname,
      protocol,
      ...(addressClass !== undefined ? { addressClass } : {}),
      onNonInteractive: 'deny',
    }
  }

  return {
    effect: 'allow',
    ruleId: 'network.allowed',
    ruleNameZh: '允许的网络访问',
    ruleNameEn: 'Allowed Network Access',
    hostname,
    protocol,
    ...(addressClass !== undefined ? { addressClass } : {}),
    onNonInteractive: 'allow',
  }
}

export function evaluateNetworkUrl(
  rawUrl: string,
  policy: NetworkEgressPolicy | undefined,
  options?: { readonly sessionAllowedHosts?: ReadonlySet<string> },
): NetworkEvaluationResult {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return {
      effect: 'deny',
      ruleId: 'network.invalid-url',
      ruleNameZh: '无效的 URL 地址',
      ruleNameEn: 'Invalid URL',
      hostname: '',
      protocol: '',
      onNonInteractive: 'deny',
    }
  }

  const protocol = parsed.protocol.toLowerCase()
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '')
  const addressClass = classifyIpAddress(hostname)
  const onNonInteractive = policy?.onNonInteractive ?? 'deny'

  if (protocol !== 'http:' && protocol !== 'https:') {
    return {
      effect: 'deny',
      ruleId: 'network.unsupported-protocol',
      ruleNameZh: '受限网络协议',
      ruleNameEn: 'Unsupported Network Protocol',
      hostname,
      protocol,
      ...(addressClass !== undefined ? { addressClass } : {}),
      onNonInteractive: 'deny',
    }
  }

  // Explicit deny overrides everything; '*' represents a fail-closed empty allowlist intersection.
  for (const denied of policy?.denyDomains ?? []) {
    if (denied.trim() === '*' || matchHostnamePattern(hostname, denied)) {
      return {
        effect: 'deny',
        ruleId: 'network.domain-denied',
        ruleNameZh: '禁止访问的目标域名',
        ruleNameEn: 'Denied Target Domain',
        hostname,
        protocol,
        ...(addressClass !== undefined ? { addressClass } : {}),
        onNonInteractive: 'deny',
      }
    }
  }

  // Cloud metadata addresses (link-local 169.254.169.254, AWS IPv6 IMDS fd00:ec2::254, Aliyun 100.100.100.200, GCP metadata.*)
  // are denied unless explicitly CIDR- or hostname-allowlisted.
  if (isCloudMetadataTarget(hostname, addressClass)) {
    const isMetadataHost = CLOUD_METADATA_HOSTS.has(hostname)
    const explicitlyAllowed = (addressClass !== undefined && (policy?.allowedCidrs ?? []).some(cidr => matchCidr(hostname, cidr)))
      || (policy?.hostnameAllowlist ?? []).some((pat) => {
        const cleaned = pat.trim().toLowerCase().replace(/\.+$/u, '')
        if (isMetadataHost && cleaned.startsWith('*.')) return false
        return matchHostnamePattern(hostname, pat)
      })
    if (!explicitlyAllowed) {
      return {
        effect: 'deny',
        ruleId: 'network.link-local-metadata',
        ruleNameZh: '链路本地与云元数据地址防护',
        ruleNameEn: 'Link-Local & Cloud Metadata Guard',
        hostname,
        protocol,
        ...(addressClass !== undefined ? { addressClass } : {}),
        onNonInteractive: 'deny',
      }
    }
  }

  const allowlist = [
    ...(policy?.allowDomains ?? []),
    ...(policy?.hostnameAllowlist ?? []),
  ].filter(item => item.trim() !== '')
  const cidrAllowlist = (policy?.allowedCidrs ?? []).filter(item => item.trim() !== '')
  if (allowlist.length > 0 || cidrAllowlist.length > 0) {
    const matchedDomain = allowlist.some(pat => matchHostnamePattern(hostname, pat))
    const matchedCidr = addressClass !== undefined && cidrAllowlist.some(cidr => matchCidr(hostname, cidr))
    if (!matchedDomain && !matchedCidr) {
      return {
        effect: 'deny',
        ruleId: 'network.domain-not-allowlisted',
        ruleNameZh: '目标域名不在允许列表中',
        ruleNameEn: 'Target Domain Not Allowlisted',
        hostname,
        protocol,
        ...(addressClass !== undefined ? { addressClass } : {}),
        onNonInteractive: 'deny',
      }
    }
  }

  if (protocol === 'http:') {
    const isLoopback = hostname === 'localhost' || hostname.endsWith('.localhost') || addressClass === 'loopback'
    if (isLoopback) {
      return {
        effect: 'allow',
        ruleId: 'network.loopback-http',
        ruleNameZh: '本机回环地址放行',
        ruleNameEn: 'Loopback HTTP Allowed',
        hostname,
        protocol,
        ...(addressClass !== undefined ? { addressClass } : {}),
        onNonInteractive: 'allow',
      }
    }

    const suffixes = policy?.intranetSuffixes ?? DEFAULT_INTRANET_SUFFIXES
    const isIntranetHost = addressClass === 'private'
      || suffixes.some(suffix => matchesIntranetSuffix(hostname, suffix))
    if (isIntranetHost && policy?.allowIntranetHttp !== false) {
      return {
        effect: 'allow',
        ruleId: 'network.intranet-http',
        ruleNameZh: '企业内网明文 HTTP 放行',
        ruleNameEn: 'Intranet Plaintext HTTP Allowed',
        hostname,
        protocol,
        ...(addressClass !== undefined ? { addressClass } : {}),
        onNonInteractive: 'allow',
      }
    }

    const remoteHttpEffect = policy?.remoteHttpEffect ?? 'allow'
    if (remoteHttpEffect !== 'allow') {
      if (remoteHttpEffect === 'prompt' && options?.sessionAllowedHosts?.has(hostname) === true) {
        return {
          effect: 'allow',
          ruleId: 'network.plaintext-http.session-allowed',
          ruleNameZh: '远程明文 HTTP 访问限制',
          ruleNameEn: 'Remote Plaintext HTTP Restriction',
          hostname,
          protocol,
          ...(addressClass !== undefined ? { addressClass } : {}),
          onNonInteractive: 'allow',
          allowSessionRemember: true,
        }
      }
      return {
        effect: remoteHttpEffect,
        ruleId: 'network.plaintext-http',
        ruleNameZh: '远程明文 HTTP 访问限制',
        ruleNameEn: 'Remote Plaintext HTTP Restriction',
        hostname,
        protocol,
        ...(addressClass !== undefined ? { addressClass } : {}),
        onNonInteractive,
        allowSessionRemember: remoteHttpEffect === 'prompt',
      }
    }
  }

  return {
    effect: 'allow',
    ruleId: 'network.allowed',
    ruleNameZh: '允许的网络访问',
    ruleNameEn: 'Allowed Network Access',
    hostname,
    protocol,
    ...(addressClass !== undefined ? { addressClass } : {}),
    onNonInteractive: 'allow',
  }
}
