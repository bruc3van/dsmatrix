import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import {
  BUILTIN_HIGH_CONFIDENCE_DLP_RULES,
  classifyIpAddress,
  compileDlpEngine,
} from '@dsmatrix/security-policy'
import type { DiagnosticsPrivacyLevel, RedactionCategory, RedactionReport } from './types.ts'

export interface RedactorOptions {
  readonly privacyLevel: DiagnosticsPrivacyLevel
  readonly chinese?: boolean
  readonly userHome?: string
  readonly clientHome?: string
  readonly dshHome?: string
  readonly managedDir?: string
  readonly tmpDir?: string
  readonly hostname?: string
  readonly enterpriseServerOrigin?: string
  readonly knownUserStrings?: readonly string[]
  readonly salt?: string
}

export interface Redactor {
  redactString(text: string, maxLen?: number): string
  redactUrlHost(rawUrl: string): string
  hashTag(prefix: string, raw: string): string
  redactRecord(value: unknown, maxDepth?: number): unknown
  report(): RedactionReport
}

const DEFAULT_MAX_LEN = 2_000

const EXCLUDED_DATA_NOTICE_ZH = [
  '对话内容、提示词与模型回复正文',
  '知识库文档正文、文件名与目录结构',
  '本地工作区文件列表与业务配置参数',
  'Cookie、API Key、访问令牌、账号密码与私钥',
  '全量环境变量明细（仅白名单检查是否存在）',
]

const EXCLUDED_DATA_NOTICE_EN = [
  'Chat content, prompts, and model responses',
  'Knowledge base document contents, file names, and directory structures',
  'Local workspace file listings and business configuration parameters',
  'Cookies, API keys, access tokens, passwords, and private keys',
  'Full environment variable values (allowlisted presence flags only)',
]

const SHARED_SECRET_DLP_ENGINE = compileDlpEngine(BUILTIN_HIGH_CONFIDENCE_DLP_RULES)
const DSMATRIX_TOKEN_RE = /\b(?:sk|kb)-dsmatrix-[A-Za-z0-9._-]{4,}/gu
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)(?!<REDACTED_AUTH>@|\[REDACTED:)[^/\s@?#]+@/giu
const HEADER_SECRET_RE = /(["']?\b(?:Set-)?Cookie|X-DSMatrix-(?:Device-Proof|Runner-Lease)\b["']?\s*:\s*)(?!<REDACTED_SECRET>|\[redacted\])(?:"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\r\n"}]+)/giu
const SESSION_COOKIE_KV_RE = /\b(dsh-(?:desktop-session|auth-[a-z0-9_-]*)=)(?!<REDACTED>)[^&#\s"'<>)\]},;]+/giu
const KV_SECRET_RE = /(["']?\b[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|hmac[_-]?key|password|passwd|secret|id[_-]?token|token)\b["']?\s*[:=]\s*)(?!<REDACTED|\[REDACTED:)(?:"([^"\r\n]{1,512})"|'([^'\r\n]{1,512})'|([^\s&,;"'}\]]{1,512}))/giu
const URL_QUERY_PARAM_RE = /([?&#](?:token|access_token|refresh_token|key|api_key|apikey|secret|sig|signature|auth|code|session|jwt|password)=)(?!<REDACTED>)([^&#\s"'<>)\]},;]+)/giu

const WIN_USER_HOME_RE = /[A-Za-z]:\\{1,2}Users\\{1,2}[^\\/:*?"<>|\s]+/giu
const WIN_USER_HOME_FWD_RE = /[A-Za-z]:\/Users\/[^/:*?"<>|\s]+/giu
const MAC_USER_HOME_RE = /\/Users\/[^/\s:'",)]+/gu
const LINUX_USER_HOME_RE = /\/home\/[^/\s:'",)]+/gu

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu

const PRIVATE_IPV4_RE = /(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})(?![\d.])/gu
const INTERNAL_HOST_RE = /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:local|internal|corp|lan|intranet)\b/giu

const SENSITIVE_KEY_RE = /(?:authorization|set-cookie|cookie|api[_-]?key|private[_-]?key|hmac[_-]?key|token|secret|password|passwd)/iu

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isPrivateIp(host: string): boolean {
  const bare = host.replace(/^\[|\]$/gu, '')
  if (isIP(bare) === 0) return false
  const cls = classifyIpAddress(bare)
  return cls === 'private' || cls === 'link-local' || cls === 'cgnat'
}

function isInternalDomain(host: string): boolean {
  INTERNAL_HOST_RE.lastIndex = 0
  return INTERNAL_HOST_RE.test(host)
}

function buildPathRules(options: RedactorOptions): Array<{ regex: RegExp; placeholder: string }> {
  const rawDirs: Array<{ dir: string | undefined; placeholder: string }> = [
    { dir: options.dshHome, placeholder: '<DSH_HOME>' },
    { dir: options.clientHome, placeholder: '<CLIENT_HOME>' },
    { dir: options.managedDir, placeholder: '<MANAGED_DIR>' },
    { dir: options.userHome, placeholder: '<HOME>' },
    { dir: options.tmpDir, placeholder: '<TMP>' },
  ]
  const rules: Array<{ len: number; regex: RegExp; placeholder: string }> = []
  for (const item of rawDirs) {
    if (typeof item.dir !== 'string') continue
    const trimmed = item.dir.trim().replace(/[\\/]+$/gu, '')
    if (trimmed.length < 3) continue
    const normalized = trimmed.replaceAll('\\', '/')
    const escapedFlex = escapeRegExp(normalized).replaceAll('/', '[\\\\/]{1,2}')
    const flags = /^[A-Za-z]:/u.test(normalized) ? 'giu' : 'gu'
    rules.push({
      len: trimmed.length,
      regex: new RegExp(escapedFlex, flags),
      placeholder: item.placeholder,
    })
  }
  rules.sort((a, b) => b.len - a.len)
  return rules.map(({ regex, placeholder }) => ({ regex, placeholder }))
}

function parseOriginHost(rawOrigin: string | undefined): string | undefined {
  if (typeof rawOrigin !== 'string' || rawOrigin.trim() === '') return undefined
  try {
    const parsed = new URL(rawOrigin)
    if (parsed.hostname === '' || parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') return undefined
    return parsed.hostname.toLowerCase()
  } catch {
    return undefined
  }
}

export function createRedactor(options: RedactorOptions): Redactor {
  const counts: Record<RedactionCategory, number> = {
    secret: 0,
    path: 0,
    identity: 0,
    privateHost: 0,
    urlParam: 0,
    truncated: 0,
  }
  const salt = options.salt ?? randomBytes(16).toString('hex')
  const pathRules = buildPathRules(options)
  const enterpriseHost = parseOriginHost(options.enterpriseServerOrigin)
  const enterpriseHostRe = enterpriseHost !== undefined && options.privacyLevel === 'anonymous'
    ? new RegExp(escapeRegExp(enterpriseHost), 'giu')
    : undefined

  const userLiteralRules: RegExp[] = []
  const seenLiterals = new Set<string>()
  for (const candidate of options.knownUserStrings ?? []) {
    const trimmed = candidate.trim()
    if (trimmed.length < 3) continue
    const lower = trimmed.toLowerCase()
    if (seenLiterals.has(lower)) continue
    seenLiterals.add(lower)
    userLiteralRules.push(new RegExp(escapeRegExp(trimmed), 'giu'))
  }

  const hostName = options.hostname?.trim()
  const hostNameRe = hostName !== undefined && hostName.length >= 3 && hostName.toLowerCase() !== 'localhost'
    ? new RegExp(escapeRegExp(hostName), 'giu')
    : undefined

  const bump = (category: RedactionCategory): void => {
    counts[category] += 1
  }

  const redactString = (input: string, maxLen = DEFAULT_MAX_LEN): string => {
    let text = input

    const dlpScan = SHARED_SECRET_DLP_ENGINE.scanText(text, {
      hmacKey: salt,
      excludePublicExamples: false,
      actionOverride: 'redact',
    })
    if (dlpScan.matches.length > 0) {
      for (let i = 0; i < dlpScan.matches.length; i += 1) bump('secret')
      text = dlpScan.redactedText
    }
    text = text.replace(DSMATRIX_TOKEN_RE, () => {
      bump('secret')
      return '<REDACTED_SECRET>'
    })
    text = text.replace(URL_USERINFO_RE, (_m, scheme: string) => {
      bump('secret')
      return `${scheme}<REDACTED_AUTH>@`
    })
    text = text.replace(HEADER_SECRET_RE, (_m, name: string, sep: string) => {
      bump('secret')
      return `${name}${sep}<REDACTED_SECRET>`
    })
    text = text.replace(SESSION_COOKIE_KV_RE, (_m, prefix: string) => {
      bump('secret')
      return `${prefix}<REDACTED>`
    })
    text = text.replace(KV_SECRET_RE, (_m, prefix: string, dq?: string, sq?: string) => {
      bump('secret')
      if (dq !== undefined) return `${prefix}"<REDACTED_SECRET>"`
      if (sq !== undefined) return `${prefix}'<REDACTED_SECRET>'`
      return `${prefix}<REDACTED_SECRET>`
    })
    text = text.replace(URL_QUERY_PARAM_RE, (_m, prefix: string) => {
      bump('urlParam')
      return `${prefix}<REDACTED>`
    })

    for (const rule of pathRules) {
      text = text.replace(rule.regex, () => {
        bump('path')
        return rule.placeholder
      })
    }
    text = text.replace(WIN_USER_HOME_RE, () => {
      bump('path')
      return '<USER_HOME>'
    })
    text = text.replace(WIN_USER_HOME_FWD_RE, () => {
      bump('path')
      return '<USER_HOME>'
    })
    text = text.replace(MAC_USER_HOME_RE, () => {
      bump('path')
      return '<USER_HOME>'
    })
    text = text.replace(LINUX_USER_HOME_RE, () => {
      bump('path')
      return '<USER_HOME>'
    })

    for (const userRe of userLiteralRules) {
      text = text.replace(userRe, () => {
        bump('identity')
        return '<REDACTED_USER>'
      })
    }
    text = text.replace(EMAIL_RE, () => {
      bump('identity')
      return '<REDACTED_EMAIL>'
    })
    if (hostNameRe !== undefined) {
      text = text.replace(hostNameRe, () => {
        bump('identity')
        return '<HOST>'
      })
    }

    if (options.privacyLevel === 'anonymous') {
      if (enterpriseHostRe !== undefined) {
        text = text.replace(enterpriseHostRe, () => {
          bump('privateHost')
          return '<PRIVATE_HOST>'
        })
      }
      text = text.replace(PRIVATE_IPV4_RE, () => {
        bump('privateHost')
        return '<PRIVATE_IP>'
      })
      text = text.replace(INTERNAL_HOST_RE, () => {
        bump('privateHost')
        return '<PRIVATE_HOST>'
      })
    }

    if (text.length > maxLen) {
      bump('truncated')
      return `${text.slice(0, maxLen)}…<TRUNCATED>`
    }
    return text
  }

  const redactUrlHost = (rawUrl: string): string => {
    const trimmed = rawUrl.trim()
    if (trimmed === '') return ''
    try {
      const parsed = new URL(trimmed)
      const protocol = parsed.protocol
      const host = parsed.hostname
      const port = parsed.port !== '' ? `:${parsed.port}` : ''
      if (parsed.username !== '' || parsed.password !== '') {
        bump('secret')
      }
      if (parsed.search !== '' || parsed.hash !== '') {
        URL_QUERY_PARAM_RE.lastIndex = 0
        const hasSensitiveSearch = parsed.search !== '' && URL_QUERY_PARAM_RE.test(parsed.search)
        URL_QUERY_PARAM_RE.lastIndex = 0
        const hasSensitiveHash = parsed.hash !== '' && URL_QUERY_PARAM_RE.test(parsed.hash)
        if (hasSensitiveSearch || hasSensitiveHash) {
          bump('urlParam')
        }
      }
      const lower = host.toLowerCase()
      const isLoopback = lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]'
      if (!isLoopback && options.privacyLevel === 'anonymous') {
        if (enterpriseHost !== undefined && lower === enterpriseHost) {
          bump('privateHost')
          return `${protocol}//<PRIVATE_HOST>${port}`
        }
        if (isPrivateIp(host)) {
          bump('privateHost')
          return `${protocol}//<PRIVATE_IP>${port}`
        }
        if (isInternalDomain(host)) {
          bump('privateHost')
          return `${protocol}//<PRIVATE_HOST>${port}`
        }
      }
      return `${protocol}//${host}${port}`
    } catch {
      return redactString(trimmed, 128)
    }
  }

  const hashTag = (prefix: string, raw: string): string => {
    const digest = createHash('sha256').update(`${salt}:${raw}`).digest('hex').slice(0, 8)
    return `${prefix}#${digest}`
  }

  const redactRecord = (value: unknown, maxDepth = 6): unknown => {
    if (value === null || value === undefined) return value
    if (typeof value === 'boolean' || typeof value === 'number') {
      return Number.isNaN(value) || (typeof value === 'number' && !Number.isFinite(value)) ? null : value
    }
    if (typeof value === 'string') return redactString(value)
    if (typeof value === 'bigint') return String(value)
    if (typeof value !== 'object') return undefined
    if (maxDepth <= 0) {
      bump('truncated')
      return '<MAX_DEPTH>'
    }
    if (value instanceof Error) {
      return {
        name: value.name,
        message: redactString(value.message),
      }
    }
    if (Array.isArray(value)) {
      const capped = value.slice(0, 100)
      if (value.length > capped.length) bump('truncated')
      return capped.map(item => redactRecord(item, maxDepth - 1))
    }
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value as Record<string, unknown>)
    for (const [key, item] of entries) {
      if (SENSITIVE_KEY_RE.test(key)) {
        bump('secret')
        out[key] = '<REDACTED_SECRET>'
        continue
      }
      const redacted = redactRecord(item, maxDepth - 1)
      if (redacted !== undefined) out[key] = redacted
    }
    return out
  }

  const report = (): RedactionReport => {
    const totalRedactions = Object.values(counts).reduce((sum, n) => sum + n, 0)
    const excluded = options.chinese === false ? EXCLUDED_DATA_NOTICE_EN : EXCLUDED_DATA_NOTICE_ZH
    return {
      privacyLevel: options.privacyLevel,
      totalRedactions,
      counts: { ...counts },
      excludedDataNotice: [...excluded],
    }
  }

  return { redactString, redactUrlHost, hashTag, redactRecord, report }
}
