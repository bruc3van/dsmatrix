import { resolveComposeCapabilities } from './compose.ts'
import { cookies, HttpError } from './http.ts'
import { redactMcpConfig } from './mcp-credentials.ts'
import { isPrivateHttpAllowedForUrl, type OutboundPolicyConfigLike } from './outbound-guard.ts'
import { pageLanguage, type PageLanguage } from './pages.ts'
import type { BindingTarget } from './store.ts'
import { isLoopbackHost, type ManagedMcpServer, type ProfileSpec } from '@dsmatrix/protocol'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'

export const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0'
  } catch (_readPkgFailed) {
    // Package metadata unreadable; fall back to default semver sentinel.
    return '0.0.0'
  }
})()

export function parseJsonUnknown(raw: string): unknown {
  return JSON.parse(raw)
}

export function redactMcp<T extends { config: ManagedMcpServer }>(item: T): T {
  return { ...item, config: redactMcpConfig(item.config) } as T
}

export function redactProfileSpec(spec: ProfileSpec): ProfileSpec {
  return spec.mcp === undefined ? spec : { ...spec, mcp: spec.mcp.map(redactMcpConfig) }
}

export function normalizeOidcIssuer(value: string, outboundPolicy?: OutboundPolicyConfigLike): string | undefined {
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  const httpAllowed = url.protocol === 'http:' && (isLoopbackHost(url.hostname) || isPrivateHttpAllowedForUrl(url, outboundPolicy))
  if (url.protocol !== 'https:' && !httpAllowed) return undefined
  return url.href.replace(/\/$/, '')
}

export const CONSOLE_COOKIE = 'dsmatrix_console'
export const AUTH_AUDIENCE_COOKIE = 'dsmatrix_auth_aud'
export const AUTH_FLOW_COOKIE = 'dsmatrix_auth_flow'
export const LANG_COOKIE = 'dsmatrix_lang'

export const EMAIL = /^[^@\s]+@[^@\s]+$/

/** Chinese wording for the reasons a browser sign-in step can stop; other codes keep their own message. */
export const SIGN_IN_ERRORS_ZH: Record<string, string> = {
  not_a_member: '你的账号还没有开通 DSMatrix，请联系公司 IT 管理员添加。',
  email_unverified: '身份提供商未返回已验证的邮箱地址，无法完成账号匹配。请先完成邮箱验证，或联系公司 IT 管理员核对身份源配置。',
  user_disabled: '你的 DSMatrix 账号已被停用，请联系公司 IT 管理员。',
  not_an_administrator: '只有管理员和审计员可以打开控制台。',
  login_expired: '这个登录链接已过期，请回到 DSMatrix 重新点击登录。',
  login_state: '登录步骤不完整，请回到 DSMatrix 重新点击登录。',
  idp_error: '公司登录系统拒绝了这次登录，请重试，或联系公司 IT 管理员。',
  idp_token: '公司登录系统没有返回登录凭据，请稍后重试，或联系公司 IT 管理员。',
  idp_nonce: '登录校验没有通过，请回到 DSMatrix 重新点击登录。',
  oidc_disabled: '这台服务端没有配置公司登录，请联系公司 IT 管理员。',
  idp_disabled: '这台服务端没有开启这种登录方式，请联系公司 IT 管理员。',
  idp_refused: '登录被取消或被拒绝，请回到 DSMatrix 重新点击登录。',
  idp_unreachable: '暂时连不上公司的登录服务，请稍后重试。',
  not_in_directory: '你的账号不在这台服务端同步的公司通讯录里。如果刚入职，请等几分钟再试，或联系公司 IT 管理员。',
  wrong_organization: '你登录的不是本公司的账号，请切换到公司账号后重试。',
  ambiguous_identity: '有多个组织成员匹配到同一身份属性，无法自动登录，请联系公司 IT 管理员核对。',
  identity_conflict: '匹配到的组织成员已关联其他登录账号，请联系公司 IT 管理员核对。',
  password_login_disabled: '当前组织未启用账号密码登录，请使用企业 SSO 登录或联系公司 IT 管理员。',
  cross_site_request: '登录页面状态已失效，请回到登录入口重新开始。',
  rate_limited: '操作过于频繁，请稍后再试。',
  expired_token: '授权码已过期，请回到终端重新发起登录。',
  invalid_user_code: '授权码无效或已使用，请核对后重试。',
  service_account_operation_forbidden: '服务账号不支持直接登录，请改用个人企业账号。',
}

export const SIGN_IN_ERRORS_CONSOLE_ZH: Record<string, string> = {
  not_an_administrator: '你的账号当前是普通成员，只有管理员和审计员可以打开控制台。请联系公司 IT 管理员调整角色。',
  email_unverified: '身份提供商未返回已验证的邮箱地址，无法完成账号匹配。请先完成邮箱验证，或联系公司 IT 管理员核对身份源配置。',
  login_expired: '这个登录链接已过期，请重新登录控制台。',
  login_state: '登录步骤不完整，请重新登录控制台。',
  idp_nonce: '登录校验没有通过，请重新登录控制台。',
  idp_refused: '登录被取消或被拒绝，请重新登录控制台。',
  ambiguous_identity: '有多个组织成员匹配到同一身份属性，请联系公司 IT 管理员核对。',
  identity_conflict: '匹配到的组织成员已关联其他登录账号，请联系公司 IT 管理员核对。',
  password_login_disabled: '当前组织未启用账号密码登录，请使用其他方式登录。',
  cross_site_request: '登录页面状态已失效，请回到登录入口重新开始。',
}

export const SIGN_IN_ERRORS_CONSOLE_EN: Record<string, string> = {
  not_an_administrator: 'Your account is a regular member. Only administrators and auditors can open the console. Ask an administrator to update your role.',
  email_unverified: 'Your identity provider did not return a verified email address. Verify your email or ask your IT administrator to check the identity source configuration.',
  login_expired: 'This sign-in link expired. Please try signing in to the console again.',
  login_state: 'The sign-in flow was incomplete. Please try signing in again.',
  idp_nonce: 'Sign-in verification failed. Please try signing in again.',
  idp_refused: 'Sign-in was cancelled or refused. Please try signing in again.',
  ambiguous_identity: 'Multiple organisation members share the matched sign-in attribute. Ask your IT administrator.',
  identity_conflict: 'The matched organisation member is already linked to another sign-in account. Ask your IT administrator.',
  password_login_disabled: 'Password sign-in is disabled for this organisation.',
  cross_site_request: 'Sign-in session check failed. Please start signing in again.',
}

export function passwordFormErrorText(lang: PageLanguage, code: string, lockedMinutes?: number): string {
  const zh = lang === 'zh'
  if (code === 'account_locked') {
    const mins = String(lockedMinutes ?? 15)
    return zh
      ? '连续输错密码次数过多，账号已暂时锁定（约 ' + mins + ' 分钟后解锁，或联系管理员解锁）。'
      : 'Too many failed attempts. Account locked for about ' + mins + ' minutes.'
  }
  if (code === 'password_mismatch') return zh ? '两次输入的新密码不一致。' : 'The two passwords do not match.'
  if (code === 'password_too_weak') return zh ? '密码须为 8–128 位，且同时包含英文字母与数字。' : 'Password must be 8–128 characters and include both letters and numbers.'
  if (code === 'password_unchanged') return zh ? '新密码不能与当前密码相同。' : 'New password must differ from current password.'
  return zh ? '邮箱或密码错误。' : 'Invalid email or password.'
}

const IM_ERROR_ANSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'gu')
const IM_ERROR_STACK_LINE_RE = /^\s*(?:at\s+.+\(.+\)|at\s+(?:async\s+)?\S+:\d+:\d+|File\s+"[^"]+",\s+line\s+\d+(?:,\s+in\s+.+)?|Traceback\s+\(most recent call last\):|Node\.js\s+v\d+\.\d+\.\d+)\s*$/u
const MAX_IM_ERROR_SUMMARY_CHARS = 320

function sliceSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let cut = maxChars
  const lastCode = text.charCodeAt(cut - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) cut -= 1
  return text.slice(0, cut).trimEnd()
}

export function formatImErrorSummary(summary: string): string {
  const trimmed = summary.replace(/\r\n?/gu, '\n').replace(IM_ERROR_ANSI_RE, '').trim()
  if (trimmed === '') return ''
  if (trimmed === 'workspace_wake_failed' || trimmed.startsWith('Cloud workspace failed to start')) {
    return '云端工作区启动失败，请稍后重试或联系管理员。'
  }
  if (trimmed === 'workspace_escalation_failed') {
    return '升级至云端虚拟桌面失败，请稍后重试或联系管理员。'
  }
  if (trimmed === 'device_offline') return '目标执行设备离线，未能完成执行。'
  if (trimmed === 'target_unavailable') return '目标执行节点当前不可用，请稍后重试或联系管理员。'
  if (trimmed === 'queue_timeout') return '任务排队等待超时，未能开始执行，请稍后重试。'
  if (trimmed === 'timeout' || trimmed === 'timed_out') return '任务执行超时已自动中止。'
  if (trimmed === 'cancelled_by_admin' || trimmed === 'cancelled' || trimmed === 'cancelled_via_im') return '任务已被取消。'
  if (trimmed === 'runner_revoked') return '执行节点已被停用，任务已中止。'
  if (trimmed === 'owner_offboarded') return '任务所属账号已停用，任务已中止。'
  if (trimmed === 'lease_lost' || trimmed.startsWith('lease_lost:')) return '执行节点连接中断，任务未能完成，请稍后重试。'
  if (trimmed === 'turn_error' || trimmed === 'host_session_error') return '对话执行过程中发生异常，请稍后重试。'

  const meaningfulLines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !IM_ERROR_STACK_LINE_RE.test(line))
  if (meaningfulLines.length === 0) {
    return '任务执行过程中发生异常，请稍后重试。'
  }
  const joined = meaningfulLines.join('\n')
  if (joined.length <= MAX_IM_ERROR_SUMMARY_CHARS) return joined
  return `${sliceSurrogateSafe(joined, MAX_IM_ERROR_SUMMARY_CHARS - 1)}…`
}

export function requestLang(req: { headers: Record<string, string | string[] | undefined> }, url: URL): PageLanguage {
  const preferred = url.searchParams.get('lang') ?? cookies(req as Parameters<typeof cookies>[0])[LANG_COOKIE]
  return pageLanguage(req.headers['accept-language'], preferred)
}

export function str(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) throw new HttpError(400, 'invalid_' + field)
  return value.trim()
}

export function bindingTarget(type: unknown, id: unknown): BindingTarget {
  if (type !== 'tenant' && type !== 'department' && type !== 'user') throw new HttpError(400, 'invalid_target_type')
  return { type, id: type === 'tenant' ? '' : str(id, 'target_id') }
}

export   function requestedProtocol(value: string | string[] | undefined, fallback = 2): number {
    const raw = Array.isArray(value) ? value[0] : value
    const version = Number(raw)
    return Number.isInteger(version) && version >= 1 && version <= 99 ? version : fallback
  }

export   function composeCapabilities(protocol: number) {
    return resolveComposeCapabilities(protocol)
  }

export   function safeAppReturnTo(raw: string | null): string {
    if (raw === null || raw.trim() === '') return '/app/'
    const trimmed = raw.trim()
    if (trimmed.startsWith('//') || trimmed.includes('\\') || /[\r\n]/u.test(trimmed)) {
      return '/app/'
    }
    if (trimmed === '/app' || trimmed.startsWith('/app/')) {
      return trimmed
    }
    if (/^\/v1\/computer-nodes\/[A-Za-z0-9_-]{1,80}\/vnc(?:\?approvalId=[A-Za-z0-9_-]{1,80})?$/u.test(trimmed)) {
      return trimmed
    }
    return '/app/'
  }

export   function acceptsHtml(req: IncomingMessage): boolean {
    const accept = req.headers.accept
    return typeof accept === 'string' && accept.includes('text/html')
  }

export const encodeTsIdCursor = (ts: number, id: string): string =>
    Buffer.from(JSON.stringify({ t: ts, i: id }), 'utf8').toString('base64url')
export const decodeTsIdCursor = (raw: string | null | undefined): { ts: number; id: string } | undefined => {
    if (raw === null || raw === undefined) return undefined
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'))
    } catch (_badCursor) {
      throw new HttpError(400, 'invalid_cursor', 'malformed pagination cursor')
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'invalid_cursor', 'malformed pagination cursor')
    }
    const rec = parsed as Record<string, unknown>
    const t = rec['t'] ?? rec['q']
    const i = rec['i'] ?? rec['id']
    if (
      typeof t !== 'number' || !Number.isSafeInteger(t)
      || typeof i !== 'string' || i.trim() === '' || i.length > 128
    ) {
      throw new HttpError(400, 'invalid_cursor', 'invalid pagination cursor fields')
    }
    return { ts: t, id: i }
  }

export const ACTIVE_DETAIL_USAGE_STATUSES = new Set(['leased', 'running', 'awaiting_approval', 'awaiting_takeover'])
export const shouldFetchLiveRunUsage = (r: { status: string; input_tokens: number; cache_read_tokens: number; output_tokens: number }): boolean => (
    r.status !== 'queued'
    && (
      ACTIVE_DETAIL_USAGE_STATUSES.has(r.status)
      || (Number(r.input_tokens) === 0 && Number(r.cache_read_tokens) === 0 && Number(r.output_tokens) === 0)
    )
  )

export const overlayLiveRunUsage = <T extends {
  input_tokens: number
  cache_read_tokens: number
  output_tokens: number
  cost_micros: number
  mcp_calls: number
}>(
  runObj: T,
  usage: { inputTokens: number; cacheReadTokens: number; outputTokens: number; costMicros: number; mcpCalls: number } | undefined,
): T => {
  if (usage === undefined) return runObj
  return {
    ...runObj,
    input_tokens: Math.max(Number(runObj.input_tokens ?? 0), usage.inputTokens),
    cache_read_tokens: Math.max(Number(runObj.cache_read_tokens ?? 0), usage.cacheReadTokens),
    output_tokens: Math.max(Number(runObj.output_tokens ?? 0), usage.outputTokens),
    cost_micros: Math.max(Number(runObj.cost_micros ?? 0), usage.costMicros),
    mcp_calls: Math.max(Number(runObj.mcp_calls ?? 0), usage.mcpCalls),
  }
}

export const MAX_APPROVAL_SCREENSHOT_BYTES = 10 * 1024 * 1024
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export const parseBoundedInt = (raw: string | null, fallback: number, min: number, max: number): number => {
    if (raw === null || raw.trim() === '') return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    return Math.max(min, Math.min(Math.floor(parsed), max))
  }

export const runBounded = async <T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> => {
    if (items.length === 0) return
    const limit = Math.max(1, Math.min(concurrency, items.length))
    let cursor = 0
    await Promise.all(Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const idx = cursor
        cursor += 1
        const item = items[idx]
        if (item !== undefined) await work(item)
      }
    }))
  }

export   function truncateAuditTarget(target: string): string {
    return target.length > 200 ? target.slice(0, 200) : target
  }
