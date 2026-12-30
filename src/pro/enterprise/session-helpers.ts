import { hostTokensCss } from '../shell-pages/tokens.ts'
import { readJsonCapped } from './bounded-fetch.ts'
import { API, type DiscoveryResponse, type Enrollment, PROTOCOL_HEADER, PROTOCOL_VERSION, type TokenResponse } from '@dsmatrix/protocol'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface SecretCodec {
  /** Whether values are encrypted by the OS; false means file-permission protection only. */
  readonly encrypted: boolean
  /** Optional live probe reporting whether the OS credential encryption service itself is currently available. */
  isAvailable?(): boolean
  seal(plain: string): string
  open(sealed: string): string
}

/** Plain codec for platforms without an OS keyring; the files are still 0600. */
export const PLAIN_CODEC: SecretCodec = { encrypted: false, seal: plain => plain, open: sealed => sealed }
export const LOCAL_SESSION_FILE = 'session.json'

export type SessionErrorKind = 'sign-in-required' | 'device-revoked' | 'network' | 'invalid-response' | 'cancelled'

export interface SessionErrorOptions extends ErrorOptions {
  httpStatus?: number
  retryAfterMs?: number
  code?: string
  serverTime?: number
}

export class SessionError extends Error {
  readonly kind: SessionErrorKind
  readonly httpStatus: number | undefined
  readonly retryAfterMs: number | undefined
  readonly code: string | undefined
  readonly serverTime: number | undefined
  constructor(kind: SessionErrorKind, message: string, options?: SessionErrorOptions) {
    super(message, options)
    this.kind = kind
    this.httpStatus = options?.httpStatus
    this.retryAfterMs = options?.retryAfterMs
    this.code = options?.code
    this.serverTime = options?.serverTime
  }
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined
  const trimmed = header.trim()
  if (trimmed === '') return undefined
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(300_000, seconds * 1_000)
    return undefined
  }
  const at = Date.parse(trimmed)
  if (!Number.isFinite(at)) return undefined
  return Math.min(300_000, Math.max(0, at - Date.now()))
}

export type ChinesePreference = (() => boolean) | undefined

export function zh(chinese: ChinesePreference, chineseText: string, englishText: string): string {
  return chinese?.() === true ? chineseText : englishText
}

export function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

export function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause
  if (cause !== undefined && cause !== null && typeof cause === 'object') {
    const record = cause as { code?: unknown; message?: unknown }
    const detail = typeof record.code === 'string' && record.code !== ''
      ? record.code
      : typeof record.message === 'string' && record.message !== ''
        ? record.message
        : ''
    if (detail !== '') return `${error.message}: ${detail}`
  }
  return error.message
}

/** Employee-facing copy first; the precise protocol fact stays available for support in parentheses. */
export function withDetail(message: string, detail: string): string {
  return detail === '' ? message : message + ' (' + detail + ')'
}

export function unreachableMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '无法连接企业服务器。请检查网络或公司 VPN 后重试；如果仍然失败，请联系管理员/IT。',
    'The organisation server cannot be reached. Check your network or company VPN and try again; if it still fails, contact your administrator/IT.'), detail)
}

export function malformedServerMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器返回了无法识别的数据。请稍后重试；如果仍然失败，请联系管理员/IT。',
    'The organisation server returned data this client could not understand. Try again later; if it still fails, contact your administrator/IT.'), detail)
}

export function serverUnavailableMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器暂时无法完成请求。请稍后重试；如果仍然失败，请联系管理员/IT。',
    'The organisation server cannot complete the request right now. Try again later; if it still fails, contact your administrator/IT.'), detail)
}

export function signInAgainMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '登录状态已失效。请重新登录；如果仍然失败，请联系管理员/IT。',
    'Your sign-in is no longer valid. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

export function signInRefusedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器没有接受这次登录。请重新登录；如果仍然失败，请联系管理员/IT。',
    'The organisation server refused this sign-in. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

export function accessRefusedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器拒绝了这次访问。请重新登录；如果仍然失败，请联系管理员/IT。',
    'The organisation server refused this request. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

export function retiredMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号或这台设备已被管理员停用。请联系管理员/IT。',
    'Your account or this device was retired by an administrator. Contact your administrator/IT.'), detail)
}

export function idleExpiredMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '长时间未活跃，登录状态已自动失效。请重新登录；如果仍然失败，请联系管理员/IT。',
    'Your sign-in expired due to inactivity. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

export function deviceEvictedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号已在其他设备登录，当前设备已下线。请重新登录；如果仍然失败，请联系管理员/IT。',
    'Your account signed in on another device, so this device was signed out. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

export function deviceLimitMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '已达到企业允许的最大同时在线设备数限制。请先在旧设备退出登录，或联系管理员/IT 在控制台解绑设备后重试。',
    'You have reached the maximum number of active devices allowed by your organisation. Sign out from an older device or ask your administrator/IT to revoke a device.'), detail)
}

export function clockSkewMessage(chinese: ChinesePreference, serverTime?: number): string {
  const diffMin = typeof serverTime === 'number' && Number.isFinite(serverTime)
    ? Math.max(1, Math.round(Math.abs(Date.now() - serverTime) / 60_000))
    : undefined
  const detail = diffMin !== undefined ? `clock_skew (~${String(diffMin)} min)` : 'clock_skew'
  return withDetail(zh(chinese,
    '本机系统时间与企业服务器偏差超过 5 分钟，安全校验无法通过。请校准本机系统时间后重试。',
    'This device clock differs from the organisation server by more than 5 minutes. Correct your system clock and try again.'), detail)
}

export function passwordResetMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号密码已被重置，当前登录已失效。请重新登录。',
    'Your password was reset by an administrator. Sign in again.'), detail)
}

export function passwordChangedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号密码已在其他设备修改，当前设备已下线。请重新登录。',
    'Your password was changed on another device, so this device was signed out. Sign in again.'), detail)
}

export function emailChangedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '管理员已变更你的账号邮箱，当前登录已失效。请重新登录。',
    'Your account email was changed by an administrator. Sign in again.'), detail)
}

export function refreshReusedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '检测到登录凭据异常重复使用，会话已自动保护性终止。请重新登录；如频繁出现请联系管理员/IT。',
    'A rotated sign-in credential was reused, so this session was ended for safety. Sign in again; if this keeps happening, contact your administrator/IT.'), detail)
}

export function sessionExpiredMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '登录有效期已届满，请重新登录。',
    'Your sign-in has expired. Sign in again.'), detail)
}

export function deviceMismatchMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '当前设备登记状态与企业服务器不一致，需要重新登录并重新登记设备。',
    'This device registration no longer matches the organisation server. Sign in again to re-enrol this device.'), detail)
}

export const TERMINAL_SESSION_ERROR_CODES = new Set([
  'session_idle_expired',
  'device_evicted',
  'password_reset',
  'password_changed',
  'email_changed',
  'refresh_reused',
  'session_expired',
  'session_revoked',
])

export function terminalSessionError(chinese: ChinesePreference, code: string, httpStatus: number): SessionError {
  const options: SessionErrorOptions = { httpStatus, code }
  if (code === 'session_idle_expired') return new SessionError('sign-in-required', idleExpiredMessage(chinese, code), options)
  if (code === 'device_evicted') return new SessionError('sign-in-required', deviceEvictedMessage(chinese, code), options)
  if (code === 'password_reset') return new SessionError('sign-in-required', passwordResetMessage(chinese, code), options)
  if (code === 'password_changed') return new SessionError('sign-in-required', passwordChangedMessage(chinese, code), options)
  if (code === 'email_changed') return new SessionError('sign-in-required', emailChangedMessage(chinese, code), options)
  if (code === 'refresh_reused') return new SessionError('sign-in-required', refreshReusedMessage(chinese, code), options)
  if (code === 'session_expired') return new SessionError('sign-in-required', sessionExpiredMessage(chinese, code), options)
  return new SessionError('sign-in-required', signInAgainMessage(chinese, code), options)
}

export function desiredStateRejectedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业配置没有通过安全校验，客户端没有应用它。请联系管理员/IT 检查服务端配置。',
    'The organisation configuration failed its safety checks and was not applied. Contact your administrator/IT to check the server configuration.'), detail)
}

export interface DeviceFile { server: string; deviceId?: string; publicKey: string; privateKey: string }
export interface SessionFile { server: string; refreshToken: string; user: TokenResponse['user'] }

export interface ServerSessionOptions {
  enrollment: Enrollment
  /** Private directory for this organisation's files, e.g. `<client home>/enterprise`. */
  home: string
  secrets: SecretCodec
  openBrowser: (url: string) => void | Promise<void>
  clientVersion: string
  /** Employee-facing errors follow the host UI language. */
  chinese?: () => boolean
  /** Device kind sent during device enrollment (`desktop` or `computer_node`). */
  deviceKind?: () => 'desktop' | 'computer_node'
  platform?: string
  arch?: string
  fetchImpl?: typeof fetch
  /** How long the browser sign-in may take. */
  signInTimeoutMs?: number
  /** Copy for the page the browser lands on after the redirect. */
  callbackPage?: { done: string; failed: string; doneDetail?: string; failedDetail?: string; working?: string; workingDetail?: string; lang?: string }
}

export const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
export const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

export function writePrivate(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temporary, content, { mode: 0o600 })
  const maxAttempts = process.platform === 'win32' ? 5 : 1
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        renameSync(temporary, file)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt + 1 < maxAttempts && code !== undefined && TRANSIENT_RENAME_CODES.has(code)) {
          Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, 25 * (attempt + 1))
          continue
        }
        throw error
      }
    }
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

export function fileStamp(file: string): string | undefined {
  try {
    const info = statSync(file, { bigint: true })
    return `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`
  } catch {
    return undefined
  }
}

export function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T } catch { return undefined }
}

export async function drainResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch (_cancelFailed) {
    // Best effort: releasing an unused body keeps undici's HTTP/1.1 pool healthy.
  }
}

export const CALLBACK_TICK = '<path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'
export const CALLBACK_CROSS = '<path d="M8.5 8.5l7 7m0-7-7 7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'
export const CALLBACK_WAIT = '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".25"/><path d="M12 7v5l3.5 2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'

export function callbackDocument(tone: 'progress' | 'success' | 'error', title: string, detail: string, lang: string, close: boolean): string {
  const text = (value: string): string => value.replace(/[<>&"]/g, '')
  const color = tone === 'success' ? 'var(--dsw-alias-state-success-primary)' : tone === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-business-primary)'
  const icon = tone === 'success' ? CALLBACK_TICK : tone === 'error' ? CALLBACK_CROSS : CALLBACK_WAIT
  return '<!doctype html><html lang="' + text(lang) + '"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light dark"><title>' + text(title) + ' · DSMatrix</title>'
    + '<style>' + hostTokensCss()
    + '*{box-sizing:border-box;margin:0}body{min-height:100vh;display:grid;place-items:center;padding:24px}'
    + 'main{width:min(380px,100%);background:var(--dsw-alias-settings-card-fill);border:0;border-radius:var(--dsw-radius-panel);box-shadow:var(--dsw-elevation-prominent);padding:32px 24px 24px;text-align:center}'
    + '.mark{width:48px;height:48px;border-radius:50%;corner-shape:round;margin:0 auto 16px;display:grid;place-items:center;color:' + color + ';background:color-mix(in srgb,' + color + ' 12%,transparent)}.mark svg{width:24px;height:24px}'
    + 'h1{font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}p{margin-top:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}'
    + 'footer{margin-top:24px;padding-top:16px;border-top:.5px solid var(--dsw-alias-border-l2);font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}</style>'
    + '<main><div class="mark" id="callback-mark"><svg viewBox="0 0 24 24" aria-hidden="true" id="callback-icon">' + icon + '</svg></div>'
    + '<h1 id="callback-title">' + text(title) + '</h1><p id="callback-detail"' + (detail === '' ? ' hidden' : '') + '>' + text(detail) + '</p><footer>DSMatrix</footer></main>'
    + (close ? '</html>' : '')
}

/** The page the browser lands on after the redirect back to this client. */
export const CALLBACK_HTML = (ok: boolean, title: string, detail: string, lang: string): string => callbackDocument(ok ? 'success' : 'error', title, detail, lang, true)

/** Progress is streamed first; the completion script arrives on the same response once enrollment is settled. */
export const CALLBACK_PROGRESS_HTML = (title: string, detail: string, lang: string): string => callbackDocument('progress', title, detail, lang, false)

export function javascriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

export function callbackFinishScript(ok: boolean, title: string, detail: string): string {
  return '<script>(()=>{const ok=' + JSON.stringify(ok) + ',title=' + javascriptString(title) + ',detail=' + javascriptString(detail) + ',tick=' + javascriptString(CALLBACK_TICK) + ',cross=' + javascriptString(CALLBACK_CROSS) + ';'
    + 'document.title=title+" · DSMatrix";'
    + 'const mark=document.getElementById("callback-mark"),icon=document.getElementById("callback-icon"),heading=document.getElementById("callback-title"),note=document.getElementById("callback-detail");'
    + 'if(mark){const tone=ok?"var(--dsw-alias-state-success-primary)":"var(--dsw-alias-state-error-primary)";mark.style.color=tone;mark.style.background="color-mix(in srgb,"+tone+" 12%,transparent)"}'
    + 'if(icon)icon.innerHTML=ok?tick:cross;'
    + 'if(heading)heading.textContent=title;'
    + 'if(note){note.textContent=detail;note.hidden=detail===""}'
    + '})()</script></html>'
}

export async function discoverServer(server: string, fetchImpl: typeof fetch = fetch, chinese?: () => boolean): Promise<DiscoveryResponse> {
  let response: Response
  try {
    response = await fetchImpl(new URL(API.discovery, server), { headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }, signal: AbortSignal.timeout(15_000) })
  } catch (error) {
    throw new SessionError('network', unreachableMessage(chinese, 'cannot reach ' + server + ': ' + errorDetail(error)), { cause: error })
  }
  if (!response.ok) {
    await drainResponse(response)
    throw new SessionError('invalid-response', withDetail(zh(chinese,
      '这个地址不是 DSMatrix 企业服务器。请向管理员/IT 索取完整的加入地址。',
      'This address is not a DSMatrix organisation server. Ask your administrator/IT for the complete join address.'), server + ' is not a DSMatrix management server (HTTP ' + String(response.status) + ')'))
  }
  const body = await readJsonCapped<Partial<DiscoveryResponse>>(response, 256 * 1024, 'discovery').catch(() => undefined)
  const organization = body?.organization
  if (typeof body?.protocol !== 'number' || typeof organization?.id !== 'string' || typeof organization.name !== 'string') {
    throw new SessionError('invalid-response', withDetail(zh(chinese,
      '这个地址不是 DSMatrix 企业服务器。请向管理员/IT 索取完整的加入地址。',
      'This address is not a DSMatrix organisation server. Ask your administrator/IT for the complete join address.'), server + ' is not a DSMatrix management server'))
  }
  if (!Number.isInteger(body.protocol) || body.protocol < 9 || body.protocol > PROTOCOL_VERSION) {
    throw new SessionError('invalid-response', withDetail(zh(chinese,
      '企业服务器版本与这个客户端不兼容。请联系管理员/IT 检查服务器和客户端版本。',
      'The organisation server version is not compatible with this client. Contact your administrator/IT to check the server and client versions.'), 'protocol ' + String(body.protocol) + ' is not supported by this client (expects 9..' + String(PROTOCOL_VERSION) + ')'))
  }
  return {
    protocol: body.protocol,
    organization: { id: organization.id, name: organization.name.slice(0, 200) },
    signIn: Array.isArray(body.signIn) ? body.signIn : [],
    ...typeof body.keyFingerprint === 'string' && body.keyFingerprint !== '' && { keyFingerprint: body.keyFingerprint },
  }
}
