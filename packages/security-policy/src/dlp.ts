import { createHmac } from 'node:crypto'
import {
  buildDynamicBacktrackProbes,
  hasNestedQuantifier,
  hasZeroWidthChars,
  mapCleanSpanToOrig,
  stripZeroWidthWithMap,
} from './dlp-normalize.ts'
import {
  tightenDlpAction,
  type DlpAction,
  type DlpConfidence,
  type DlpPolicyConfig,
  type DlpRule,
} from './catalog.ts'

export interface DlpMatch {
  ruleId: string
  ruleName: string
  confidence: DlpConfidence
  action: DlpAction
  start: number
  end: number
  secretStart: number
  secretEnd: number
  hmacFingerprint: string
  placeholder: string
}

export interface DlpScanResult {
  matches: DlpMatch[]
  redactedText: string
  highestAction: DlpAction | null
  blockedRuleIds: string[]
  redactedRuleIds: string[]
  detectedRuleIds: string[]
  timedOut: boolean
  truncated: boolean
}

export interface DlpScanOptions {
  hmacKey: string | Buffer
  maxScanBytes?: number
  maxScanMs?: number
  maxRuleMs?: number
  excludePublicExamples?: boolean
  extraIgnorePatterns?: readonly string[]
  actionOverride?: DlpAction
}

export const BUILTIN_HIGH_CONFIDENCE_DLP_RULES: readonly DlpRule[] = [
  {
    id: 'pem-private-key',
    name: 'PEM Private Key',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['PRIVATE KEY-----'],
    pattern: '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]{16,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]{16,4096}$|(?:[A-Za-z0-9+/=\\r\\n]{16,4096})-----END [A-Z0-9 ]*PRIVATE KEY-----',
  },
  {
    id: 'dsmatrix-gateway-key',
    name: 'DSMatrix Gateway Key',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['sk-dsmatrix-', 'kb-dsmatrix-'],
    pattern: '(?<![A-Za-z0-9])(?:sk|kb)-dsmatrix-[A-Za-z0-9._-]{4,}',
  },
  {
    id: 'aws-access-key',
    name: 'AWS Access Key ID',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['AKIA', 'ASIA'],
    pattern: '(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])',
  },
  {
    id: 'gcp-service-account-key',
    name: 'GCP API / Service Account Key',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['AIza', 'private_key'],
    pattern: '(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9])|"private_key"\\s*:\\s*"(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^"]{16,8192})"',
    secretGroup: 1,
  },
  {
    id: 'github-token',
    name: 'GitHub Access Token',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'],
    pattern: '(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22,}',
  },
  {
    id: 'slack-token',
    name: 'Slack Token',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['xox'],
    pattern: '(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}',
  },
  {
    id: 'openai-anthropic-sk',
    name: 'Model Provider API Key (sk-*)',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['sk-'],
    pattern: '(?<![A-Za-z0-9])sk-(?!dsmatrix-)(?:ant-api\\d{2}-|proj-)?[A-Za-z0-9_-]{16,}',
  },
  {
    id: 'aliyun-access-key',
    name: 'Alibaba Cloud AccessKey ID',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['LTAI'],
    pattern: '(?<![A-Za-z0-9])LTAI[A-Za-z0-9]{12,24}(?![A-Za-z0-9])',
  },
  {
    id: 'tencent-secret-id',
    name: 'Tencent Cloud SecretId',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['AKID'],
    pattern: '(?<![A-Za-z0-9])AKID[A-Za-z0-9]{20,40}(?![A-Za-z0-9])',
  },
  {
    id: 'jwt-token',
    name: 'JSON Web Token (JWT)',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['eyJ'],
    pattern: '(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])',
  },
  {
    id: 'uri-userinfo',
    name: 'URI / Database Connection Credentials',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['://'],
    pattern: '(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\\+srv)?|redis|rediss|amqp|amqps|https?|ftp|sftp|mssql|sqlserver)://([^/\\s:@?#]{1,64}:[^/\\s@?#]{4,128})@',
    secretGroup: 1,
  },
  {
    id: 'http-auth-header',
    name: 'HTTP Authorization / Cookie Header',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['authorization', 'cookie', 'set-cookie'],
    pattern: '"(?:authorization|cookie|set-cookie)\\s*:[ \\t]*(?!\\[REDACTED:|<REDACTED|(?:bearer|basic)[ \\t]*")(\\S[^"\\r\\n]{7,4095})"|\'(?:authorization|cookie|set-cookie)\\s*:[ \\t]*(?!\\[REDACTED:|<REDACTED|(?:bearer|basic)[ \\t]*\')(\\S[^\'\\r\\n]{7,4095})\'|(?<![A-Za-z0-9])(?:authorization|cookie|set-cookie)\\s*:[ \\t]*(?!\\[REDACTED:|<REDACTED|(?:bearer|basic)[ \\t]*(?:\\r|\\n|$))(\\S[^\\r\\n]{7,4095})',
  },
  {
    id: 'auth-bearer-basic',
    name: 'Bearer / Basic Auth Credential',
    source: 'builtin',
    enabled: true,
    confidence: 'high',
    allowedActions: ['audit', 'redact', 'block'],
    action: 'redact',
    keywords: ['bearer ', 'basic '],
    pattern: '(?<![A-Za-z0-9])(?:Bearer|Basic)\\s+(?!\\[REDACTED:|<REDACTED)([A-Za-z0-9._~+/=-]{12,4096})',
    secretGroup: 1,
  },
] as const

export const BUILTIN_LOW_CONFIDENCE_DLP_RULES: readonly DlpRule[] = [
  {
    id: 'kv-secret-heuristic',
    name: 'Credential Key-Value Assignment (Heuristic)',
    source: 'builtin',
    enabled: true,
    confidence: 'low',
    allowedActions: ['audit'],
    action: 'audit',
    pattern: '(?:["\']?(?:api[_-]?(?:key|secret)|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret[_-]?key|app[_-]?secret|密码|口令|密钥)["\']?\\s*[:=：]\\s*)(?!\\[REDACTED:|<REDACTED)(?:"([^"\\r\\n]{8,256})"|\'([^\'\\r\\n]{8,256})\'|(\\$\\{[^}\\r\\n]+\\}|\\{\\{[^}\\r\\n]+\\}\\}|<[^>\\r\\n]+>|[^\\s&,;"\'}\\]\\r\\n]{8,256}))',
    minLength: 8,
    minEntropy: 2.6,
  },
] as const

export const BUILTIN_DLP_RULES: readonly DlpRule[] = [
  ...BUILTIN_HIGH_CONFIDENCE_DLP_RULES,
  ...BUILTIN_LOW_CONFIDENCE_DLP_RULES,
]

export const BUILTIN_PUBLIC_EXAMPLE_EXCLUSIONS: readonly RegExp[] = [
  /^AKIAIOSFODNN7EXAMPLE$/u,
  /^wJalrXUtnFEMI\/K7MDENG\/bPxRfiCYEXAMPLEKEY$/u,
  /^eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ\.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c$/u,
  /^sk-(?:(?:ant-api\d{2}|proj)-)?(?:test|example|placeholder|dummy|fake|sample|your)[-_A-Za-z0-9]*$/iu,
  /^gh[pousr]_(?:0{20,}|example[A-Za-z0-9_]*|test[A-Za-z0-9_]*)$/iu,
  /^xox[abprs]-(?:0{6,}|example|test)[A-Za-z0-9-]*$/iu,
  /^(?:LTAI|AKID)(?:EXAMPLE|TEST|0{10,})[A-Za-z0-9]*$/iu,
  /^(?:your[-_]|my[-_]|example[-_]|sample[-_]|dummy[-_]|placeholder|changeme|replace[-_]me)[A-Za-z0-9._-]*$/iu,
  /^\[REDACTED:[^\]]+\]$/u,
  /^<REDACTED[^>]*>$/u,
]

const PUBLIC_EXAMPLE_TOKEN_PREFIX_RE = /^(?:sk-(?!dsmatrix-)(?:ant-api\d{2}-|proj-)?|gh[pousr]_|github_pat_|xox[abprs]-|LTAI|AKID|AKIA|ASIA|AIza(?:Sy)?)/u
const AUTH_SCHEME_VALUE_RE = /^(?:Bearer|Basic)\s+([^\s"']+)$/iu
const AUTHORIZATION_HEADER_MATCH_RE = /^["']?\s*authorization\s*:/iu
const CANONICAL_PLACEHOLDER_SEQUENCES = [
  '0123456789',
  '1234567890',
  '9876543210',
  '0987654321',
  '0123456789abcdef',
  '1234567890abcdef',
  'fedcba9876543210',
  'fedcba0987654321',
  'abcdefghijklmnopqrstuvwxyz',
  'zyxwvutsrqponmlkjihgfedcba',
]

function isLowComplexityTokenPlaceholder(secretValue: string): boolean {
  const prefixMatch = PUBLIC_EXAMPLE_TOKEN_PREFIX_RE.exec(secretValue)
  if (prefixMatch === null) return false
  const body = secretValue.slice(prefixMatch[0].length)
  if (body.length < 12) return false
  const core = body.replace(/[-_]/gu, '')
  if (core.length < 12) return false

  const isUniformCase = core === core.toLowerCase() || core === core.toUpperCase()
  const lower = core.toLowerCase()

  if (new Set(lower).size === 1) return true

  if (isUniformCase) {
    for (const seq of CANONICAL_PLACEHOLDER_SEQUENCES) {
      const tiled = seq.repeat(Math.ceil(lower.length / seq.length) + 1)
      if (tiled.includes(lower)) return true
    }
  }

  // Exact periodic repetition of a short motif (e.g. deadbeef*4 or 1234567890abcdef*2).
  // Restrict periods > 4 to uniform-case strings of length >= 16 so mixed-case random keys never match.
  const maxPeriod = Math.min(16, Math.floor(core.length / 2))
  for (let period = 1; period <= maxPeriod; period += 1) {
    if (period > 4 && (!isUniformCase || core.length < 16)) continue
    const motif = core.slice(0, period)
    if (motif.repeat(Math.ceil(core.length / period)).slice(0, core.length) === core) {
      return true
    }
  }
  return false
}

const GENERIC_PLACEHOLDER_PREFIX_RE = /^(?:your[-_]|my[-_]|example[-_]|sample[-_]|dummy[-_]|placeholder|changeme|replace[-_]me)[A-Za-z0-9._-]*$/iu
const COOKIE_HEADER_MATCH_RE = /^["']?\s*(?:set-)?cookie\s*:/iu

function matchesDirectPublicExample(secretValue: string, allowGenericPrefix = true): boolean {
  for (const re of BUILTIN_PUBLIC_EXAMPLE_EXCLUSIONS) {
    if (!allowGenericPrefix && re.source === GENERIC_PLACEHOLDER_PREFIX_RE.source) continue
    if (re.test(secretValue)) return true
  }
  return isLowComplexityTokenPlaceholder(secretValue)
}

export interface PublicExampleCheckContext {
  ruleId?: string
  fullMatch?: string
}

export function isPublicExampleSecret(secretValue: string, context?: PublicExampleCheckContext): boolean {
  if (context?.ruleId === 'uri-userinfo') {
    const colonIdx = secretValue.indexOf(':')
    if (colonIdx >= 0) {
      const passwordPart = secretValue.slice(colonIdx + 1)
      return matchesDirectPublicExample(passwordPart, true)
    }
    return matchesDirectPublicExample(secretValue, false)
  }
  if (
    context?.ruleId === 'http-auth-header'
    && context.fullMatch !== undefined
    && COOKIE_HEADER_MATCH_RE.test(context.fullMatch)
  ) {
    return matchesDirectPublicExample(secretValue, false)
  }
  if (matchesDirectPublicExample(secretValue, true)) return true
  if (
    context?.ruleId === 'http-auth-header'
    && context.fullMatch !== undefined
    && AUTHORIZATION_HEADER_MATCH_RE.test(context.fullMatch)
  ) {
    const schemeMatch = AUTH_SCHEME_VALUE_RE.exec(secretValue.trim())
    if (schemeMatch !== null && schemeMatch[1] !== undefined) {
      return matchesDirectPublicExample(schemeMatch[1], true)
    }
  }
  return false
}

const TEMPLATE_INTERPOLATION_RE = /^\$\{[^}]+\}$|^\{\{[^}]+\}\}$|^<[^<>]+>$|^%[A-Za-z0-9_]+%$|^\$[A-Za-z_][A-Za-z0-9_]*$|^[A-Z][A-Z0-9_]{5,}$/u
const BASE64_DATA_URI_PREFIX_RE = /^data:([^;,\s]+)((?:;[^;,\s]+)*);base64,([\s\S]*)$/iu
const STRICT_BASE64_COMPACT_RE = /^[A-Za-z0-9+/]+={0,2}$/u
const HORIZONTAL_WHITESPACE_RE = /[ \t\f\v]/u
const INLINE_BINARY_DATA_URL_RE = /data:(?:image\/(?!svg\+xml(?:[;,\s]|$))[a-z0-9.+-]+|(?:audio|video)\/[a-z0-9.+-]+)(?:;[^;,\s]+)*;base64,[A-Za-z0-9+/]{64,}={0,2}(?=$|[^A-Za-z0-9+/=_-])|data:application\/(?:pdf|zip|x-zip-compressed|msword|vnd\.ms-[a-z0-9.+-]+|vnd\.openxmlformats-officedocument\.[a-z0-9.+-]+)(?:;[^;,\s]+)*;base64,[A-Za-z0-9+/]{64,}={0,2}(?=$|[^A-Za-z0-9+/=_-])/giu
const SIMPLE_SEQ_SAMPLES = ['0123456789', '9876543210', 'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba', 'qwertyuiopasdfghjklzxcvbnm']
const COMMON_NON_SECRETS = new Set(['password', 'password123', 'passw0rd', 'changeme', '12345678', '123456789', '1234567890', 'qwertyui', 'abcdefgh', 'your_password', 'secret_key', 'undefined', 'null'])

export interface ParsedBase64DataUri {
  mime: string
  params: string
  base64: string
  prefix: string
}

export function isStrictBase64Payload(value: string): boolean {
  if (value.length === 0 || HORIZONTAL_WHITESPACE_RE.test(value)) return false
  const compact = value.replace(/[\r\n]/gu, '')
  if (compact.length < 4 || compact.length % 4 === 1) return false
  return STRICT_BASE64_COMPACT_RE.test(compact)
}

export function parseBase64DataUri(value: string): ParsedBase64DataUri | null {
  if (!/^data:/iu.test(value)) return null
  const match = BASE64_DATA_URI_PREFIX_RE.exec(value)
  if (match === null || match[1] === undefined || match[3] === undefined) return null
  const rawMime = match[1]
  const params = match[2] ?? ''
  const base64 = match[3]
  return {
    mime: rawMime.trim().toLowerCase(),
    params,
    base64,
    prefix: `data:${rawMime}${params};base64,`,
  }
}

export function isTextDataUriMime(mime: string): boolean {
  const m = mime.trim().toLowerCase()
  if (m.startsWith('text/')) return true
  if (
    m === 'application/json'
    || m.endsWith('+json')
    || m === 'application/xml'
    || m.endsWith('+xml')
    || m === 'application/javascript'
    || m === 'application/x-javascript'
    || m === 'application/ecmascript'
    || m === 'application/x-yaml'
    || m === 'application/yaml'
    || m === 'application/sql'
    || m === 'application/x-sql'
    || m === 'application/toml'
    || m === 'application/x-sh'
    || m === 'application/x-shellscript'
  ) {
    return true
  }
  return false
}

export function isBinaryAttachmentMime(mime: string): boolean {
  const m = mime.trim().toLowerCase()
  if (m === 'image/svg+xml' || m.endsWith('+xml') || m.endsWith('+json')) return false
  if (m.startsWith('image/') || m.startsWith('audio/') || m.startsWith('video/')) return true
  if (
    m === 'application/pdf'
    || m === 'application/zip'
    || m === 'application/x-zip-compressed'
    || m === 'application/msword'
    || m.startsWith('application/vnd.ms-')
    || m.startsWith('application/vnd.openxmlformats-officedocument.')
    || m === 'application/octet-stream'
  ) {
    return true
  }
  return false
}

export function shannonEntropy(text: string): number {
  if (text.length === 0) return 0
  const freq = new Map<string, number>()
  for (const ch of text) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1)
  }
  let entropy = 0
  for (const count of freq.values()) {
    const p = count / text.length
    entropy -= p * Math.log2(p)
  }
  return entropy
}

function characterClassCount(value: string): number {
  let classes = 0
  if (/[a-z]/u.test(value)) classes += 1
  if (/[A-Z]/u.test(value)) classes += 1
  if (/\d/u.test(value)) classes += 1
  if (/[^A-Za-z0-9]/u.test(value)) classes += 1
  return classes
}

function isTrivialSequence(value: string): boolean {
  if (value.length === 0) return true
  if (new Set(value).size <= 2) return true
  const lower = value.toLowerCase()
  if (COMMON_NON_SECRETS.has(lower)) return true
  return SIMPLE_SEQ_SAMPLES.some(seq => seq.includes(lower))
}

export function passesLowConfidenceNoiseFilter(
  secretValue: string,
  options: { minLength?: number; minEntropy?: number; ignoreRegexes?: readonly RegExp[] } = {},
): boolean {
  const trimmed = secretValue.trim()
  const minLength = options.minLength ?? 8
  const minEntropy = options.minEntropy ?? 2.6
  if (trimmed.length < minLength) return false
  if (TEMPLATE_INTERPOLATION_RE.test(trimmed)) return false
  if (isTrivialSequence(trimmed)) return false
  if (characterClassCount(trimmed) < 2 && shannonEntropy(trimmed) < minEntropy) return false
  if (shannonEntropy(trimmed) < Math.min(2.2, minEntropy)) return false
  for (const re of options.ignoreRegexes ?? []) {
    re.lastIndex = 0
    if (re.test(trimmed)) return false
  }
  return true
}

export function hmacFingerprint(hmacKey: string | Buffer, secret: string): string {
  return createHmac('sha256', hmacKey).update(secret, 'utf8').digest('hex').slice(0, 8)
}

export function formatRedactedPlaceholder(ruleId: string, fingerprint: string): string {
  return `[REDACTED:${ruleId}:${fingerprint}]`
}

const SMOKE_CORPUS: readonly string[] = [
  '你好，请帮我总结一下这份季度的项目进度报告，重点关注交付时间节点。',
  'Please help me refactor this TypeScript function to avoid nested callbacks.',
  'const user = { id: "usr_1001", name: "Zhang Wei", role: "engineer", status: "active" }',
  'SELECT id, name, department_id FROM users WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50',
  'https://docs.example.com/guide/getting-started?page=2&lang=zh',
  'npm install --save-dev typescript esbuild oxlint',
  'git commit -m "fix(server): handle timeout on idle upstream stream"',
  'The quarterly revenue grew by 18.4% year-over-year across 12 regional teams.',
  'export const DEFAULT_TIMEOUT_MS = 30_000; // milliseconds',
  '会议纪要：下周三上午十点评审企业安全护栏与网关防泄漏架构方案。',
]

const MAX_CUSTOM_PATTERN_LENGTH = 512

const BACKTRACK_SMOKE_PROBES: readonly string[] = [
  'a'.repeat(28) + '!',
  '0'.repeat(28) + '!',
  'ab'.repeat(16) + '!',
]

export interface CustomPatternValidationResult {
  ok: boolean
  reason?: string
  smokeHitCount?: number
  smokeTotal?: number
}

export interface SafeRegexValidationResult {
  ok: boolean
  reason?: string
}

export function validateSafeRegexPattern(
  pattern: string,
  options: { flags?: string; maxLength?: number } = {},
): SafeRegexValidationResult {
  const maxLength = options.maxLength ?? MAX_CUSTOM_PATTERN_LENGTH
  const flags = options.flags ?? 'u'
  if (typeof pattern !== 'string' || pattern.trim() === '') {
    return { ok: false, reason: '正则表达式不能为空 / Pattern must not be empty' }
  }
  if (pattern.length > maxLength) {
    return { ok: false, reason: `正则表达式长度超过上限（${String(maxLength)} 字符）` }
  }
  if (hasNestedQuantifier(pattern)) {
    return { ok: false, reason: '正则表达式包含嵌套量词，存在 ReDoS 回溯风险' }
  }
  if (/\\[1-9]/u.test(pattern)) {
    return { ok: false, reason: '自定义正则不允许使用反向引用' }
  }
  const repeatMatches = pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/gu)
  for (const match of repeatMatches) {
    const min = Number(match[1])
    const max = match[2] !== undefined && match[2] !== '' ? Number(match[2]) : min
    if (min > 256 || max > 4096) {
      return { ok: false, reason: '正则表达式重复次数上限过高' }
    }
  }
  let compiled: RegExp
  try {
    compiled = new RegExp(pattern, flags)
  } catch (error) {
    return { ok: false, reason: '无效正则表达式：' + (error instanceof Error ? error.message : String(error)) }
  }
  const startedAt = performance.now()
  const probes = [...SMOKE_CORPUS, ...BACKTRACK_SMOKE_PROBES, ...buildDynamicBacktrackProbes(pattern)]
  for (const sample of probes) {
    compiled.lastIndex = 0
    compiled.test(sample)
    if (performance.now() - startedAt > 50) {
      return { ok: false, reason: '正则表达式冒烟执行超时，存在性能风险' }
    }
  }
  return { ok: true }
}

export function validateCustomDlpPattern(
  pattern: string,
  targetAction: DlpAction = 'audit',
): CustomPatternValidationResult {
  const safety = validateSafeRegexPattern(pattern, { flags: 'gu', maxLength: MAX_CUSTOM_PATTERN_LENGTH })
  if (!safety.ok) return safety

  const compiled = new RegExp(pattern, 'gu')
  let smokeHitCount = 0
  const startedAt = performance.now()
  for (const sample of SMOKE_CORPUS) {
    compiled.lastIndex = 0
    if (compiled.test(sample)) smokeHitCount += 1
    if (performance.now() - startedAt > 50) {
      return { ok: false, reason: '正则表达式冒烟执行超时，存在性能风险' }
    }
  }
  // Excessive hits on benign text indicate an overly broad pattern that must not redact or block traffic.
  if (targetAction !== 'audit' && smokeHitCount >= 2) {
    return {
      ok: false,
      reason: `正则在常规中英文与代码样本集上误命中 ${String(smokeHitCount)}/${String(SMOKE_CORPUS.length)} 条，禁止保存为 ${targetAction} 动作`,
      smokeHitCount,
      smokeTotal: SMOKE_CORPUS.length,
    }
  }
  return { ok: true, smokeHitCount, smokeTotal: SMOKE_CORPUS.length }
}

interface CompiledDlpRule {
  rule: DlpRule
  regex: RegExp
  keywordsLower: string[]
  ignoreRegexes: RegExp[]
}

export interface CompiledDlpEngine {
  readonly rules: readonly DlpRule[]
  scanText(text: string, options: DlpScanOptions): DlpScanResult
}

function compileIgnorePatterns(patterns: readonly string[] | undefined): RegExp[] {
  const out: RegExp[] = []
  for (const raw of patterns ?? []) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    if (!validateSafeRegexPattern(raw, { flags: 'iu' }).ok) continue
    try {
      out.push(new RegExp(raw, 'iu'))
    } catch (_invalidIgnorePattern) {
      // Skip invalid ignore pattern entries without failing the entire ruleset.
    }
  }
  return out
}

export function buildEffectiveDlpRules(config: DlpPolicyConfig | undefined): DlpRule[] {
  const effective: DlpRule[] = []
  const defaultAction = config?.action ?? 'audit'
  const overrides = config?.ruleOverrides ?? {}

  for (const builtin of BUILTIN_DLP_RULES) {
    const override = overrides[builtin.id]
    const enabled = override?.enabled ?? builtin.enabled
    let action = override?.action ?? (builtin.confidence === 'low' ? builtin.action : defaultAction)
    if (!builtin.allowedActions.includes(action)) {
      action = builtin.allowedActions[0] ?? 'audit'
    }
    const ignorePatterns = [
      ...(builtin.ignorePatterns ?? []),
      ...(override?.ignorePatterns ?? []),
      ...(config?.ignorePatterns ?? []),
    ]
    effective.push({
      ...builtin,
      enabled,
      action,
      ...(ignorePatterns.length > 0 ? { ignorePatterns } : {}),
    })
  }

  for (const custom of config?.customRules ?? []) {
    if (custom.id.trim() === '' || custom.pattern.trim() === '') continue
    const validation = validateCustomDlpPattern(custom.pattern, custom.action)
    if (!validation.ok) continue
    effective.push({
      id: custom.id,
      name: custom.name || custom.id,
      source: 'custom',
      enabled: custom.enabled,
      confidence: custom.confidence ?? 'medium',
      allowedActions: ['audit', 'redact', 'block'],
      action: custom.action,
      pattern: custom.pattern,
      ...(custom.secretGroup !== undefined ? { secretGroup: custom.secretGroup } : {}),
      ...(custom.minLength !== undefined ? { minLength: custom.minLength } : {}),
      ...(custom.minEntropy !== undefined ? { minEntropy: custom.minEntropy } : {}),
      ignorePatterns: [
        ...(custom.ignorePatterns ?? []),
        ...(config?.ignorePatterns ?? []),
      ],
    })
  }

  return effective
}

function collectSkippedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  INLINE_BINARY_DATA_URL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_BINARY_DATA_URL_RE.exec(text)) !== null) {
    ranges.push([match.index, match.index + match[0].length])
    if (match[0].length === 0) INLINE_BINARY_DATA_URL_RE.lastIndex += 1
  }
  return ranges
}

function isInsideSkipped(start: number, end: number, skipped: readonly [number, number][]): boolean {
  for (const [s, e] of skipped) {
    if (start >= s && end <= e) return true
  }
  return false
}

function extractSecretSlice(match: RegExpExecArray, rule: DlpRule): { value: string; offsetInMatch: number } | undefined {
  if (rule.secretGroup !== undefined) {
    const groupValue = match[rule.secretGroup]
    if (typeof groupValue === 'string' && groupValue.length > 0) {
      const idx = match[0].indexOf(groupValue)
      return { value: groupValue, offsetInMatch: idx >= 0 ? idx : 0 }
    }
    if (rule.id === 'gcp-service-account-key') {
      return { value: match[0], offsetInMatch: 0 }
    }
    return undefined
  }
  if (rule.id === 'kv-secret-heuristic' || rule.id === 'http-auth-header') {
    const captured = match[1] ?? match[2] ?? match[3]
    if (typeof captured !== 'string' || captured.length === 0) return undefined
    const idx = match[0].lastIndexOf(captured)
    return { value: captured, offsetInMatch: idx >= 0 ? idx : 0 }
  }
  return { value: match[0], offsetInMatch: 0 }
}

const DEFAULT_MAX_SCAN_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_SCAN_MS = 120
const DEFAULT_MAX_RULE_MS = 25
const CHUNK_SIZE_CHARS = 65_536
const CHUNK_OVERLAP_CHARS = 4_096

export function compileDlpEngine(rules: readonly DlpRule[]): CompiledDlpEngine {
  const compiled: CompiledDlpRule[] = []
  for (const rule of rules) {
    if (!rule.enabled) continue
    const flags = rule.id === 'http-auth-header' || rule.id === 'auth-bearer-basic' || rule.id === 'kv-secret-heuristic' || rule.id === 'uri-userinfo'
      ? 'giu'
      : 'gu'
    try {
      compiled.push({
        rule,
        regex: new RegExp(rule.pattern, flags),
        keywordsLower: (rule.keywords ?? []).map(kw => kw.toLowerCase()),
        ignoreRegexes: compileIgnorePatterns(rule.ignorePatterns),
      })
    } catch (_invalidRulePattern) {
      // Ignore uncompilable rules at runtime; patterns are validated at save time.
    }
  }

  return {
    rules,
    scanText(text: string, options: DlpScanOptions): DlpScanResult {
      if (text.length === 0 || compiled.length === 0) {
        return {
          matches: [],
          redactedText: text,
          highestAction: null,
          blockedRuleIds: [],
          redactedRuleIds: [],
          detectedRuleIds: [],
          timedOut: false,
          truncated: false,
        }
      }

      const maxScanBytes = options.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES
      const maxScanMs = options.maxScanMs ?? DEFAULT_MAX_SCAN_MS
      const maxRuleMs = options.maxRuleMs ?? DEFAULT_MAX_RULE_MS
      const excludePublicExamples = options.excludePublicExamples !== false
      const extraIgnore = compileIgnorePatterns(options.extraIgnorePatterns)
      const startedAt = performance.now()
      let timedOut = false
      let truncated = false

      let skippedRanges: Array<[number, number]>
      let scanLimit = Math.min(text.length, maxScanBytes)
      if (text.length > maxScanBytes) {
        const fullSkipped = collectSkippedRanges(text)
        let skippedTotal = 0
        for (const [s, e] of fullSkipped) skippedTotal += e - s
        if (text.length - skippedTotal <= maxScanBytes) {
          // Excess length comes solely from skipped binary data URIs; scan the full text without truncating.
          scanLimit = text.length
          skippedRanges = fullSkipped
        } else {
          truncated = true
          // Advance scanLimit past skipped binary Data URIs so they never consume the maxScanBytes text budget.
          let nonSkippedBudget = maxScanBytes
          let cursor = 0
          for (const [s, e] of fullSkipped) {
            if (s > cursor) {
              const gap = s - cursor
              if (gap >= nonSkippedBudget) {
                cursor += nonSkippedBudget
                nonSkippedBudget = 0
                break
              }
              nonSkippedBudget -= gap
            }
            if (e > cursor) cursor = e
          }
          if (nonSkippedBudget > 0) {
            cursor = Math.min(text.length, cursor + nonSkippedBudget)
          }
          scanLimit = cursor
          skippedRanges = fullSkipped.filter(([s]) => s < scanLimit)
        }
      } else {
        skippedRanges = collectSkippedRanges(text)
      }

      const rawMatches: DlpMatch[] = []
      const seenSpanKey = new Set<string>()

      for (let chunkStart = 0; chunkStart < scanLimit; chunkStart += CHUNK_SIZE_CHARS - CHUNK_OVERLAP_CHARS) {
        const chunkEnd = Math.min(scanLimit, chunkStart + CHUNK_SIZE_CHARS)
        if (skippedRanges.some(([s, e]) => chunkStart >= s && chunkEnd <= e)) {
          continue
        }
        const slice = text.slice(chunkStart, chunkEnd)
        const normalizedSlice = hasZeroWidthChars(slice) ? stripZeroWidthWithMap(slice) : undefined
        const scanSlice = normalizedSlice !== undefined ? normalizedSlice.clean : slice
        const indexMap = normalizedSlice?.toOrigIndex
        const sliceLower = scanSlice.toLowerCase()

        for (const entry of compiled) {
          if (performance.now() - startedAt > maxScanMs) {
            timedOut = true
            break
          }
          if (entry.keywordsLower.length > 0 && !entry.keywordsLower.some(kw => sliceLower.includes(kw))) {
            continue
          }
          const ruleStartedAt = performance.now()
          entry.regex.lastIndex = 0
          let match: RegExpExecArray | null
          while ((match = entry.regex.exec(scanSlice)) !== null) {
            if (performance.now() - ruleStartedAt > maxRuleMs || performance.now() - startedAt > maxScanMs) {
              timedOut = true
              break
            }
            if (match[0].length === 0) {
              entry.regex.lastIndex += 1
              continue
            }
            const extracted = extractSecretSlice(match, entry.rule)
            if (extracted === undefined || extracted.value.length === 0) continue

            const secretValue = extracted.value
            const localAbsStart = match.index
            const localAbsEnd = localAbsStart + match[0].length
            const localSecretStart = localAbsStart + extracted.offsetInMatch
            const localSecretEnd = localSecretStart + secretValue.length
            const mappedAbs = indexMap !== undefined ? mapCleanSpanToOrig(indexMap, localAbsStart, localAbsEnd, slice.length) : undefined
            const mappedSecret = indexMap !== undefined ? mapCleanSpanToOrig(indexMap, localSecretStart, localSecretEnd, slice.length) : undefined
            const absStart = chunkStart + (mappedAbs !== undefined ? mappedAbs.start : localAbsStart)
            const absEnd = chunkStart + (mappedAbs !== undefined ? mappedAbs.end : localAbsEnd)
            const secretStart = chunkStart + (mappedSecret !== undefined ? mappedSecret.start : localSecretStart)
            const secretEnd = chunkStart + (mappedSecret !== undefined ? mappedSecret.end : localSecretEnd)

            if (isInsideSkipped(secretStart, secretEnd, skippedRanges)) continue
            if (excludePublicExamples && isPublicExampleSecret(secretValue, { ruleId: entry.rule.id, fullMatch: match[0] })) continue

            const allIgnore = [...entry.ignoreRegexes, ...extraIgnore]
            if (allIgnore.some(re => { re.lastIndex = 0; return re.test(secretValue) })) continue

            if (entry.rule.confidence === 'low' || entry.rule.minLength !== undefined || entry.rule.minEntropy !== undefined) {
              if (!passesLowConfidenceNoiseFilter(secretValue, {
                minLength: entry.rule.minLength,
                minEntropy: entry.rule.minEntropy,
                ignoreRegexes: allIgnore,
              })) {
                continue
              }
            }

            const spanKey = `${String(secretStart)}:${String(secretEnd)}:${entry.rule.id}`
            if (seenSpanKey.has(spanKey)) continue
            seenSpanKey.add(spanKey)

            const effectiveAction = options.actionOverride !== undefined
              && entry.rule.allowedActions.includes(options.actionOverride)
              ? options.actionOverride
              : entry.rule.action
            const fp = hmacFingerprint(options.hmacKey, secretValue)
            rawMatches.push({
              ruleId: entry.rule.id,
              ruleName: entry.rule.name,
              confidence: entry.rule.confidence,
              action: effectiveAction,
              start: absStart,
              end: absEnd,
              secretStart,
              secretEnd,
              hmacFingerprint: fp,
              placeholder: formatRedactedPlaceholder(entry.rule.id, fp),
            })
          }
          if (timedOut) break
        }
        if (timedOut || chunkEnd >= scanLimit) break
      }

      // Deduplicate overlapping secret spans: prioritise stricter action (block > redact > audit)
      // and higher confidence so low-confidence audit heuristics never shadow high-confidence redactions/blocks.
      const actionRank: Record<DlpAction, number> = { block: 3, redact: 2, audit: 1 }
      const confidenceRank: Record<DlpConfidence, number> = { high: 3, medium: 2, low: 1 }
      rawMatches.sort((a, b) => {
        if (actionRank[b.action] !== actionRank[a.action]) {
          return actionRank[b.action] - actionRank[a.action]
        }
        if (confidenceRank[b.confidence] !== confidenceRank[a.confidence]) {
          return confidenceRank[b.confidence] - confidenceRank[a.confidence]
        }
        const spanDiff = (b.secretEnd - b.secretStart) - (a.secretEnd - a.secretStart)
        if (spanDiff !== 0) return spanDiff
        return a.secretStart - b.secretStart
      })

      const matches: DlpMatch[] = []
      for (const item of rawMatches) {
        const overlaps = matches.some(chosen => item.secretStart < chosen.secretEnd && item.secretEnd > chosen.secretStart)
        if (overlaps) continue
        matches.push(item)
      }
      matches.sort((a, b) => a.secretStart - b.secretStart)

      let highestAction: DlpAction | null = null
      const blockedRuleIds = new Set<string>()
      const redactedRuleIds = new Set<string>()
      const detectedRuleIds = new Set<string>()
      let redactedText = text

      if (matches.length > 0) {
        let cursor = 0
        const parts: string[] = []
        let modified = false
        for (const item of matches) {
          highestAction = tightenDlpAction(highestAction ?? undefined, item.action) ?? item.action
          if (item.action === 'block') blockedRuleIds.add(item.ruleId)
          else if (item.action === 'redact') redactedRuleIds.add(item.ruleId)
          else detectedRuleIds.add(item.ruleId)

          if (item.action === 'redact' || item.action === 'block') {
            parts.push(text.slice(cursor, item.secretStart))
            parts.push(item.placeholder)
            cursor = item.secretEnd
            modified = true
          }
        }
        if (modified) {
          parts.push(text.slice(cursor))
          redactedText = parts.join('')
        }
      }

      return {
        matches,
        redactedText,
        highestAction,
        blockedRuleIds: [...blockedRuleIds],
        redactedRuleIds: [...redactedRuleIds],
        detectedRuleIds: [...detectedRuleIds],
        timedOut,
        truncated,
      }
    },
  }
}

export interface CrossChunkDlpBoundaryMatch {
  readonly match: DlpMatch
  readonly currentStart: number
  readonly currentEnd: number
}

const CROSS_CHUNK_CURRENT_PREFIX_CHARS = 16_384

/**
 * Scans the concatenation of a prior chunk's tail and the prefix of the current chunk,
 * returning matches whose full rule span starts in the prior chunk and whose secret ends
 * in the current chunk (including prefix-delimited secrets split right after the keyword).
 */
export function scanCrossChunkBoundary(
  engine: CompiledDlpEngine,
  prevTail: string,
  currentText: string,
  options: DlpScanOptions,
): { readonly matches: CrossChunkDlpBoundaryMatch[]; readonly timedOut: boolean } {
  if (prevTail.length === 0 || currentText.length === 0) {
    return { matches: [], timedOut: false }
  }
  const head = currentText.length > CROSS_CHUNK_CURRENT_PREFIX_CHARS
    ? currentText.slice(0, CROSS_CHUNK_CURRENT_PREFIX_CHARS)
    : currentText
  const boundaryIdx = prevTail.length
  const scan = engine.scanText(prevTail + head, options)
  const matches: CrossChunkDlpBoundaryMatch[] = []
  for (const match of scan.matches) {
    if (match.start < boundaryIdx && match.secretEnd > boundaryIdx) {
      const currentStart = Math.max(0, Math.min(currentText.length, match.secretStart - boundaryIdx))
      const currentEnd = Math.min(currentText.length, match.secretEnd - boundaryIdx)
      if (currentEnd > currentStart) {
        matches.push({ match, currentStart, currentEnd })
      }
    }
  }
  return { matches, timedOut: scan.timedOut }
}

const MCP_SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|BEARER|COOKIE|SESSION/i
const EXACT_CREDENTIAL_TEMPLATE_RE = /^\$\{credential:[A-Z][A-Z0-9_]{0,63}\}$/
const CONTAINS_CREDENTIAL_TEMPLATE_RE = /\$\{credential:[A-Z][A-Z0-9_]{0,63}\}/

const MCP_VALUE_ENGINE = compileDlpEngine(BUILTIN_HIGH_CONFIDENCE_DLP_RULES)

export function looksLikeSecretMcpEntry(key: string, value: string): boolean {
  if (value === '' || EXACT_CREDENTIAL_TEMPLATE_RE.test(value) || CONTAINS_CREDENTIAL_TEMPLATE_RE.test(value)) {
    return false
  }
  if (MCP_SECRET_KEY_RE.test(key)) return true
  const scan = MCP_VALUE_ENGINE.scanText(value, {
    hmacKey: 'mcp-secret-classifier',
    excludePublicExamples: false,
  })
  return scan.matches.length > 0
}
