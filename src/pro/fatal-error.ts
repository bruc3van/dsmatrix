const MAX_FAILURE_PATH_CHARS = 4096

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isOptionalPosition(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

function isValidIssue(value: unknown): boolean {
  if (!isPlainRecord(value)) return false
  switch (value['kind']) {
    case 'syntax':
      return isOptionalPosition(value['line']) && isOptionalPosition(value['column'])
    case 'version':
    case 'content':
      return true
    case 'entry':
      return (value['section'] === 'refs' || value['section'] === 'records')
        && isOptionalPosition(value['line'])
        && isOptionalPosition(value['column'])
    default:
      return false
  }
}

function matchesCredentialsDocumentInvalid(value: Error): boolean {
  if (value.name !== 'CredentialsDocumentError') return false
  if (!('code' in value) || value.code !== 'CREDENTIALS_DOCUMENT_INVALID') return false
  const path = 'path' in value ? value.path : undefined
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_FAILURE_PATH_CHARS) return false
  const issue = 'issue' in value ? value.issue : undefined
  return isValidIssue(issue)
}

// Mirror upstream `credentialsDocumentFailureOf` without statically importing `@deepseek-ai/*`,
// so Pro can hand malformed credentials-document startup failures back to DesktopFatalRecovery.
export function isCredentialsDocumentInvalidError(error: unknown): boolean {
  const seen = new Set<unknown>()
  function visit(value: unknown): boolean {
    if (!(value instanceof Error) || seen.has(value)) return false
    seen.add(value)
    if (matchesCredentialsDocumentInvalid(value)) return true
    if (visit(value.cause)) return true
    if (value instanceof AggregateError) {
      for (const item of value.errors) {
        if (visit(item)) return true
      }
    }
    return false
  }
  return visit(error)
}

export interface FormattedFatalError {
  readonly title?: string
  readonly message: string
  readonly detail: string
  readonly logSummary: string
}

const MAX_FATAL_DETAIL_CHARS = 12 * 1024
const FATAL_DETAIL_HEAD_CHARS = 4 * 1024
const FATAL_DETAIL_TAIL_CHARS = 8 * 1024

const IPC_WRAPPER_RE = /^(?:Error:\s*)?Error invoking remote method 'dsh-(?:desktop|welcome|update-dialog):[^']+':\s*/iu
const IPC_WRAPPER_GLOBAL_RE = /Error invoking remote method 'dsh-(?:desktop|welcome|update-dialog):[^']+':\s*/giu
const UPSTREAM_HOST_RE = /\bdsh desktop host\b/giu
const UPSTREAM_DESKTOP_PREFIX_RE = /\bdsh desktop:\s*/giu
const UPSTREAM_IPC_CHANNEL_RE = /\bdsh-(?:desktop|welcome|update-dialog):[a-z0-9-]+\b/giu
const UPSTREAM_BRAND_RE = /\bDeepSeek Harness\b/gu
const REMOTE_NON_LOOPBACK_URL_RE = /https?:\/\/(?!127\.0\.0\.1(?::|\/|$)|localhost(?::|\/|$)|\[::1\](?::|\/|$))[^\s'"]+/iu

function redactSensitiveText(text: string): string {
  return text
    .replace(/(https?:\/\/)([^/@\s:]+):([^/@\s]+)@/giu, '$1<redacted>@')
    .replace(/\b(Bearer\s+)[^\s'",;]+/giu, '$1<redacted>')
    .replace(/\b(?:sk-dsmatrix-|kb-dsmatrix-|sk-)[A-Za-z0-9._-]{8,}\b/gu, '<redacted-key>')
    .replace(/\b((?:cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/giu, '$1<redacted>')
    .replace(/\b(dsh-(?:desktop-session|auth-[a-z0-9_-]*)=)[^;\s'"]+/giu, '$1<redacted>')
    .replace(/([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|code)=)[^&\s'"]+/giu, '$1<redacted>')
}

function sanitizeUpstreamText(text: string): string {
  return redactSensitiveText(text)
    .replace(IPC_WRAPPER_GLOBAL_RE, '')
    .replace(UPSTREAM_HOST_RE, 'DSMatrix')
    .replace(UPSTREAM_DESKTOP_PREFIX_RE, 'DSMatrix: ')
    .replace(UPSTREAM_IPC_CHANNEL_RE, 'desktop-ipc')
    .replace(UPSTREAM_BRAND_RE, 'DSMatrix')
    .trim()
}

function capFatalDetail(text: string, maxChars = MAX_FATAL_DETAIL_CHARS): string {
  if (text.length <= maxChars) return text
  const head = text.slice(0, FATAL_DETAIL_HEAD_CHARS)
  const tail = text.slice(-FATAL_DETAIL_TAIL_CHARS)
  const omitted = text.length - head.length - tail.length
  return `${head}\n... [truncated ${String(Math.max(1, omitted))} chars] ...\n${tail}`
}

function extractErrorCode(value: unknown): string | undefined {
  if (!isPlainRecord(value) && !(value instanceof Error)) return undefined
  const record = value as { code?: unknown }
  if (typeof record.code === 'string' && record.code.trim() !== '') {
    return record.code.trim()
  }
  return undefined
}

function collectErrorChain(error: unknown): {
  readonly messages: string[]
  readonly codes: string[]
  readonly detailBlocks: string[]
} {
  const seen = new Set<unknown>()
  const messages: string[] = []
  const codes: string[] = []
  const detailBlocks: string[] = []

  const visit = (value: unknown, prefix: string): void => {
    if (value === undefined || value === null) return
    if (typeof value === 'object') {
      if (seen.has(value)) return
      seen.add(value)
    }
    const code = extractErrorCode(value)
    if (code !== undefined && !codes.includes(code)) {
      codes.push(code)
    }
    if (value instanceof Error) {
      const msg = value.message || value.name
      if (msg !== '') messages.push(msg)
      const base = (value.stack ?? `${value.name}: ${value.message}`).trim()
      const withCode = code !== undefined && !base.includes(code) ? `[${code}] ${base}` : base
      detailBlocks.push(prefix === '' ? withCode : `${prefix}${withCode}`)
      if (value.cause !== undefined) {
        visit(value.cause, 'Caused by: ')
      }
      if (value instanceof AggregateError) {
        for (const item of value.errors) {
          visit(item, 'Nested error: ')
        }
      }
      return
    }
    const text = String(value).trim()
    if (text !== '') {
      messages.push(text)
      detailBlocks.push(prefix === '' ? text : `${prefix}${text}`)
    }
  }

  visit(error, '')
  return { messages, codes, detailBlocks }
}

function pickRootCode(codes: readonly string[], combinedText: string): string | undefined {
  if (codes.length > 0) {
    // Prefer the innermost OS/transport code from the cause chain over outer wrappers.
    return codes[codes.length - 1]
  }
  const match = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|EPIPE|ENOTFOUND|EADDRINUSE)\b/u.exec(combinedText)
  return match?.[1]
}

export function formatFatalErrorForDisplay(
  error: unknown,
  source: string,
  chinese: boolean,
): FormattedFatalError {
  const chain = collectErrorChain(error)
  const rawPrimary = error instanceof Error ? error.message : String(error)
  const coreMessage = rawPrimary.replace(IPC_WRAPPER_RE, '').trim()
  const combinedText = [coreMessage, ...chain.messages, ...chain.codes].join('\n')
  const rootCode = pickRootCode(chain.codes, combinedText)

  let message: string
  const isAddressInUse = rootCode === 'EADDRINUSE' || /\bEADDRINUSE\b/u.test(combinedText)
  const hasExplicitLocalHint = /local host request failed|desktop welcome|127\.0\.0\.1|localhost|\[::1\]/iu.test(combinedText)
  const hasRemoteUrl = REMOTE_NON_LOOPBACK_URL_RE.test(combinedText)
  const hasTransportFailure = /local host request failed|fetch failed|ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|EPIPE/iu.test(combinedText)
  const isLocalConnectionFailure = hasTransportFailure && (
    source === 'web-boot'
    || ((source === 'main' || source === 'backend') && (hasExplicitLocalHint || !hasRemoteUrl))
  )
  const isHostExited = /dsh desktop host (?:exited|stopped|sent|acknowledged|did not exit|authentication|became ready)|Desktop Host is unavailable/iu.test(combinedText)
  const isWebBootLoadFailure = /desktop web: failed to load|boot readiness is missing/iu.test(combinedText)

  if (isAddressInUse) {
    message = chinese
      ? '本地服务监听端口被占用，请关闭冲突进程后重试（EADDRINUSE）'
      : 'The local service port is already in use. Close the conflicting process and try again (EADDRINUSE).'
  } else if (isLocalConnectionFailure) {
    message = chinese
      ? `无法连接本地运行服务，请检查本机代理或安全软件设置后重试${rootCode !== undefined ? `（${rootCode}）` : ''}`
      : `Unable to connect to the local runtime service. Check your local proxy or security software settings and try again${rootCode !== undefined ? ` (${rootCode})` : ''}.`
  } else if (isHostExited) {
    message = chinese
      ? '本地运行服务异常退出，可尝试禁用第三方插件后重启'
      : 'The local runtime service exited unexpectedly. Try disabling third-party plugins and restarting.'
  } else if (isWebBootLoadFailure) {
    message = chinese
      ? '界面启动资源加载失败，请重启客户端或重置代理后重试'
      : 'Failed to load application startup resources. Restart the client or reset proxy settings and try again.'
  } else {
    const cleaned = sanitizeUpstreamText(coreMessage)
    const fallback = chinese ? '运行环境初始化失败' : 'Failed to initialize runtime'
    const base = cleaned !== '' ? cleaned : fallback
    message = rootCode !== undefined && !base.includes(rootCode)
      ? (chinese ? `${base}（${rootCode}）` : `${base} (${rootCode})`)
      : base
  }

  const rawDetail = chain.detailBlocks.join('\n\n')
  const detail = capFatalDetail(sanitizeUpstreamText(rawDetail !== '' ? rawDetail : rawPrimary))
  const cleanedSummary = sanitizeUpstreamText(coreMessage) || message
  const logSummary = rootCode !== undefined && !cleanedSummary.includes(rootCode)
    ? `${cleanedSummary} (${rootCode})`
    : cleanedSummary

  return { message, detail, logSummary }
}
