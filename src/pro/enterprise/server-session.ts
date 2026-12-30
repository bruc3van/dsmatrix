/**
 * The client side of server mode: sign-in, device identity, and fetching the
 * signed desired state.
 *
 * Sign-in is OAuth 2.0 authorization code with PKCE in the system browser,
 * redirected to a one-shot loopback listener — the person's company SSO page
 * runs in their real browser, never inside this app. The device gets its own
 * Ed25519 key on first sign-in; every API call carries a proof made with it,
 * so a token lifted from this machine does not work elsewhere.
 *
 * Secrets at rest (refresh token, device private key) go through the
 * `SecretCodec` the caller supplies — Electron's safeStorage in the app. This
 * module has no Electron dependency, so it runs under plain Node in tests.
 * @module dsmatrix/enterprise/server-session
 */

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto'
import { createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { hostname as osHostname } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { CredentialEncryptionError, DeviceKeyDecryptionError, MacKeychainAccessError } from '../security/secret-codec.ts'
import { hostTokensCss } from '../shell-pages/tokens.ts'
import { readJsonCapped, readTextCapped, ResponseTooLargeError } from './bounded-fetch.ts'
import {
  API, canonicalJson, createDeviceProof, DEVICE_ID_HEADER, DEVICE_PROOF_HEADER, isValidPluginPackageName, isValidPluginRegistryUrl, isValidPluginSpec, MAX_SKILL_BUNDLE_BYTES, OAUTH_CLIENT_ID, pkceChallenge, PLUGIN_INSTALL_POLICIES, PROTOCOL_HEADER, PROTOCOL_VERSION, RUNNER_LEASE_HEADER,
  validateDesiredState, validateEnrollment, validateSkillFiles, verifyDocument,
  type ApprovalRequestRecord, type AuditEventInput, type ClientAccountOverview, type ClientSkillSubmission, type CompanyMcpServer, type CompanyPluginItem, type CompanySkill, type ComputerNodeRecord, type CreateApprovalRequestInput, type CreateMemberRunRequest, type DecideApprovalRequestInput, type DesiredState, type DeviceRunPollResponse, type DiscoveryResponse, type Enrollment, type EnrollResponse, type PersonalScheduleSyncChunkRequest, type PersonalScheduleSyncChunkResponse, type PersonalScheduleSyncRequest, type PersonalScheduleSyncResponse, type PluginInstallPolicy, type QuotaListResponse, type RunnerCompleteRequest, type RunnerEventsBatchRequest, type RunnerHeartbeatRequest, type SessionCatalogEntry, type SessionCatalogEntryInput, type SkillSubmissionListResponse, type StatusReport, type TokenResponse, type UserPreferencesPayload, type UserPreferencesResponse, type WatchResponse,
} from '@dsmatrix/protocol'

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

function parseRetryAfterMs(header: string | null): number | undefined {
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

type ChinesePreference = (() => boolean) | undefined

function zh(chinese: ChinesePreference, chineseText: string, englishText: string): string {
  return chinese?.() === true ? chineseText : englishText
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

function errorDetail(error: unknown): string {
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
function withDetail(message: string, detail: string): string {
  return detail === '' ? message : message + ' (' + detail + ')'
}

function unreachableMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '无法连接企业服务器。请检查网络或公司 VPN 后重试；如果仍然失败，请联系管理员/IT。',
    'The organisation server cannot be reached. Check your network or company VPN and try again; if it still fails, contact your administrator/IT.'), detail)
}

function malformedServerMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器返回了无法识别的数据。请稍后重试；如果仍然失败，请联系管理员/IT。',
    'The organisation server returned data this client could not understand. Try again later; if it still fails, contact your administrator/IT.'), detail)
}

function serverUnavailableMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器暂时无法完成请求。请稍后重试；如果仍然失败，请联系管理员/IT。',
    'The organisation server cannot complete the request right now. Try again later; if it still fails, contact your administrator/IT.'), detail)
}

function signInAgainMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '登录状态已失效。请重新登录；如果仍然失败，请联系管理员/IT。',
    'Your sign-in is no longer valid. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

function signInRefusedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器没有接受这次登录。请重新登录；如果仍然失败，请联系管理员/IT。',
    'The organisation server refused this sign-in. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

function accessRefusedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业服务器拒绝了这次访问。请重新登录；如果仍然失败，请联系管理员/IT。',
    'The organisation server refused this request. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

function retiredMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号或这台设备已被管理员停用。请联系管理员/IT。',
    'Your account or this device was retired by an administrator. Contact your administrator/IT.'), detail)
}

function idleExpiredMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '长时间未活跃，登录状态已自动失效。请重新登录；如果仍然失败，请联系管理员/IT。',
    'Your sign-in expired due to inactivity. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

function deviceEvictedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号已在其他设备登录，当前设备已下线。请重新登录；如果仍然失败，请联系管理员/IT。',
    'Your account signed in on another device, so this device was signed out. Sign in again; if it still fails, contact your administrator/IT.'), detail)
}

function deviceLimitMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '已达到企业允许的最大同时在线设备数限制。请先在旧设备退出登录，或联系管理员/IT 在控制台解绑设备后重试。',
    'You have reached the maximum number of active devices allowed by your organisation. Sign out from an older device or ask your administrator/IT to revoke a device.'), detail)
}

function clockSkewMessage(chinese: ChinesePreference, serverTime?: number): string {
  const diffMin = typeof serverTime === 'number' && Number.isFinite(serverTime)
    ? Math.max(1, Math.round(Math.abs(Date.now() - serverTime) / 60_000))
    : undefined
  const detail = diffMin !== undefined ? `clock_skew (~${String(diffMin)} min)` : 'clock_skew'
  return withDetail(zh(chinese,
    '本机系统时间与企业服务器偏差超过 5 分钟，安全校验无法通过。请校准本机系统时间后重试。',
    'This device clock differs from the organisation server by more than 5 minutes. Correct your system clock and try again.'), detail)
}

function passwordResetMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号密码已被重置，当前登录已失效。请重新登录。',
    'Your password was reset by an administrator. Sign in again.'), detail)
}

function passwordChangedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '你的账号密码已在其他设备修改，当前设备已下线。请重新登录。',
    'Your password was changed on another device, so this device was signed out. Sign in again.'), detail)
}

function emailChangedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '管理员已变更你的账号邮箱，当前登录已失效。请重新登录。',
    'Your account email was changed by an administrator. Sign in again.'), detail)
}

function refreshReusedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '检测到登录凭据异常重复使用，会话已自动保护性终止。请重新登录；如频繁出现请联系管理员/IT。',
    'A rotated sign-in credential was reused, so this session was ended for safety. Sign in again; if this keeps happening, contact your administrator/IT.'), detail)
}

function sessionExpiredMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '登录有效期已届满，请重新登录。',
    'Your sign-in has expired. Sign in again.'), detail)
}

function deviceMismatchMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '当前设备登记状态与企业服务器不一致，需要重新登录并重新登记设备。',
    'This device registration no longer matches the organisation server. Sign in again to re-enrol this device.'), detail)
}

const TERMINAL_SESSION_ERROR_CODES = new Set([
  'session_idle_expired',
  'device_evicted',
  'password_reset',
  'password_changed',
  'email_changed',
  'refresh_reused',
  'session_expired',
  'session_revoked',
])

function terminalSessionError(chinese: ChinesePreference, code: string, httpStatus: number): SessionError {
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

function desiredStateRejectedMessage(chinese: ChinesePreference, detail: string): string {
  return withDetail(zh(chinese,
    '企业配置没有通过安全校验，客户端没有应用它。请联系管理员/IT 检查服务端配置。',
    'The organisation configuration failed its safety checks and was not applied. Contact your administrator/IT to check the server configuration.'), detail)
}

interface DeviceFile { server: string; deviceId?: string; publicKey: string; privateKey: string }
interface SessionFile { server: string; refreshToken: string; user: TokenResponse['user'] }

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

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

function writePrivate(file: string, content: string): void {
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

function fileStamp(file: string): string | undefined {
  try {
    const info = statSync(file, { bigint: true })
    return `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`
  } catch {
    return undefined
  }
}

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T } catch { return undefined }
}

async function drainResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Best effort: releasing an unused body keeps undici's HTTP/1.1 pool healthy.
  }
}

const CALLBACK_TICK = '<path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'
const CALLBACK_CROSS = '<path d="M8.5 8.5l7 7m0-7-7 7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'
const CALLBACK_WAIT = '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".25"/><path d="M12 7v5l3.5 2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>'

function callbackDocument(tone: 'progress' | 'success' | 'error', title: string, detail: string, lang: string, close: boolean): string {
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
const CALLBACK_HTML = (ok: boolean, title: string, detail: string, lang: string): string => callbackDocument(ok ? 'success' : 'error', title, detail, lang, true)

/** Progress is streamed first; the completion script arrives on the same response once enrollment is settled. */
const CALLBACK_PROGRESS_HTML = (title: string, detail: string, lang: string): string => callbackDocument('progress', title, detail, lang, false)

function javascriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

function callbackFinishScript(ok: boolean, title: string, detail: string): string {
  return '<script>(()=>{const ok=' + JSON.stringify(ok) + ',title=' + javascriptString(title) + ',detail=' + javascriptString(detail) + ',tick=' + javascriptString(CALLBACK_TICK) + ',cross=' + javascriptString(CALLBACK_CROSS) + ';'
    + 'document.title=title+" · DSMatrix";'
    + 'const mark=document.getElementById("callback-mark"),icon=document.getElementById("callback-icon"),heading=document.getElementById("callback-title"),note=document.getElementById("callback-detail");'
    + 'if(mark){const tone=ok?"var(--dsw-alias-state-success-primary)":"var(--dsw-alias-state-error-primary)";mark.style.color=tone;mark.style.background="color-mix(in srgb,"+tone+" 12%,transparent)"}'
    + 'if(icon)icon.innerHTML=ok?tick:cross;'
    + 'if(heading)heading.textContent=title;'
    + 'if(note){note.textContent=detail;note.hidden=detail===""}'
    + '})()</script></html>'
}

async function skillList(response: Response, chinese?: () => boolean): Promise<CompanySkill[]> {
  const body = await readJsonCapped<{ skills?: unknown }>(response, 4 * 1024 * 1024, 'skill list').catch(() => undefined)
  if (!Array.isArray(body?.skills)) throw new SessionError('invalid-response', malformedServerMessage(chinese, 'the skill list is malformed'))
  return body.skills.filter((item): item is CompanySkill => item !== null && typeof item === 'object'
    && typeof (item as CompanySkill).id === 'string' && typeof (item as CompanySkill).title === 'string' && typeof (item as CompanySkill).installed === 'boolean')
    .map(item => {
      const sourceProfiles = Array.isArray(item.sourceProfiles)
        ? item.sourceProfiles.filter((name): name is string => typeof name === 'string' && name.trim() !== '').slice(0, 12)
        : undefined
      return {
        id: item.id, title: item.title.slice(0, 120), ...typeof item.description === 'string' && { description: item.description.slice(0, 500) },
        distribution: item.distribution === 'optional' ? 'optional' : item.distribution === 'profile' ? 'profile' : 'everyone',
        ...sourceProfiles !== undefined && sourceProfiles.length > 0 && { sourceProfiles },
        version: Number(item.version) || 1,
        updatedAt: String(item.updatedAt), installed: item.installed,
      }
    })
}

/** Validate the employee-facing MCP list before the settings UI trusts it. */
async function mcpList(response: Response, chinese?: () => boolean): Promise<CompanyMcpServer[]> {
  const body = await readJsonCapped<{ mcps?: unknown }>(response, 4 * 1024 * 1024, 'MCP list').catch(() => undefined)
  if (!Array.isArray(body?.mcps)) throw new SessionError('invalid-response', malformedServerMessage(chinese, 'the MCP list is malformed'))
  return body.mcps.filter((item): item is CompanyMcpServer => item !== null && typeof item === 'object'
    && typeof (item as CompanyMcpServer).id === 'string' && typeof (item as CompanyMcpServer).title === 'string' && typeof (item as CompanyMcpServer).installed === 'boolean')
    .map(item => {
      const sourceProfiles = Array.isArray(item.sourceProfiles)
        ? item.sourceProfiles.filter((name): name is string => typeof name === 'string' && name.trim() !== '').slice(0, 12)
        : undefined
      return {
        id: item.id, title: item.title.slice(0, 120), ...typeof item.description === 'string' && { description: item.description.slice(0, 500) },
        transport: item.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
        distribution: item.distribution === 'optional' ? 'optional' : item.distribution === 'profile' ? 'profile' : 'everyone',
        ...sourceProfiles !== undefined && sourceProfiles.length > 0 && { sourceProfiles },
        version: Number(item.version) || 1,
        updatedAt: String(item.updatedAt), installed: item.installed,
      }
    })
}

async function pluginList(response: Response, chinese?: () => boolean): Promise<CompanyPluginItem[]> {
  const body = await readJsonCapped<{ plugins?: unknown }>(response, 4 * 1024 * 1024, 'plugin list').catch(() => undefined)
  if (!Array.isArray(body?.plugins)) throw new SessionError('invalid-response', malformedServerMessage(chinese, 'the plugin list is malformed'))
  const allowedDist = new Set<string>([...PLUGIN_INSTALL_POLICIES, 'optional'])
  return body.plugins.filter((item): item is CompanyPluginItem => item !== null && typeof item === 'object'
    && isValidPluginPackageName((item as CompanyPluginItem).name)
    && isValidPluginSpec((item as CompanyPluginItem).name, (item as CompanyPluginItem).spec)
    && typeof (item as CompanyPluginItem).title === 'string')
    .map((item) => {
      const sourceProfiles = Array.isArray(item.sourceProfiles)
        ? item.sourceProfiles.filter((name): name is string => typeof name === 'string' && name.trim() !== '').slice(0, 12)
        : undefined
      const distribution: PluginInstallPolicy | 'optional' = typeof item.distribution === 'string' && allowedDist.has(item.distribution)
        ? item.distribution as PluginInstallPolicy | 'optional'
        : 'exact'
      const sourceType: CompanyPluginItem['sourceType'] = item.sourceType === 'hosted' || item.sourceType === 'git' ? item.sourceType : 'npm'
      return {
        name: item.name,
        title: item.title.slice(0, 200),
        ...typeof item.description === 'string' && { description: item.description.slice(0, 1000) },
        version: typeof item.version === 'string' ? item.version.slice(0, 120) : '',
        spec: item.spec,
        distribution,
        ...sourceProfiles !== undefined && sourceProfiles.length > 0 && { sourceProfiles },
        sourceType,
        ...isValidPluginRegistryUrl(item.registry) && { registry: item.registry },
        ...item.featured === true && { featured: true },
      }
    })
}

/**
 * The public face of a management server: its organisation and protocol.
 * Asked before a person joins, so the confirmation can name the organisation;
 * nothing here is trusted beyond that — the signing keys come later, from
 * the signed-in device (`ServerSession.fetchEnrollment`).
 */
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

export class ServerSession {
  private readonly options: ServerSessionOptions
  private readonly fetch: typeof fetch
  private accessToken: string | undefined
  private accessExpiresAt = 0
  private sessionEpoch = 0
  private signInInFlight: Promise<void> | undefined
  private activitySupported = true
  private sessionDecryptedCache: { stamp: string; value: SessionFile | undefined } | undefined
  private deviceDecryptedCache: { stamp: string; value: { record: DeviceFile; privateKey: KeyObject } } | undefined
  private deviceIdCache: { stamp: string; value: string | undefined } | undefined

  constructor(options: ServerSessionOptions) {
    this.options = options
    this.fetch = options.fetchImpl ?? fetch
  }

  private get server(): string { return this.options.enrollment.server }
  private get deviceFile(): string { return join(this.options.home, 'device.json') }
  private get sessionFile(): string { return join(this.options.home, LOCAL_SESSION_FILE) }

  credentialProtection(): 'os' | 'file-permissions' { return this.options.secrets.encrypted ? 'os' : 'file-permissions' }

  private readSession(): SessionFile | undefined {
    const stamp = fileStamp(this.sessionFile)
    if (stamp === undefined) {
      this.sessionDecryptedCache = undefined
      return undefined
    }
    if (this.sessionDecryptedCache !== undefined && this.sessionDecryptedCache.stamp === stamp) {
      return this.sessionDecryptedCache.value
    }
    const stored = readJson<SessionFile & { sealed?: string }>(this.sessionFile)
    if (stored?.server !== this.server || typeof stored.sealed !== 'string') {
      this.sessionDecryptedCache = { stamp, value: undefined }
      return undefined
    }
    try {
      const value: SessionFile = { server: stored.server, user: stored.user, refreshToken: this.options.secrets.open(stored.sealed) }
      this.sessionDecryptedCache = { stamp, value }
      return value
    } catch {
      this.sessionDecryptedCache = { stamp, value: undefined }
      return undefined
    }
  }

  private sealSecret(plain: string): string {
    try {
      return this.options.secrets.seal(plain)
    } catch (error) {
      if (error instanceof CredentialEncryptionError) throw error
      throw new CredentialEncryptionError('Failed to encrypt enterprise credentials: ' + errorDetail(error), { cause: error })
    }
  }

  private isCodecHealthyForDeviceKeyRecovery(): boolean {
    if (!this.options.secrets.encrypted || typeof this.options.secrets.isAvailable !== 'function') {
      return false
    }
    try {
      if (!this.options.secrets.isAvailable()) return false
      const probe = 'dsmatrix-credential-probe'
      const sealed = this.options.secrets.seal(probe)
      return this.options.secrets.open(sealed) === probe
    } catch {
      return false
    }
  }

  private writeSession(session: SessionFile): void {
    writePrivate(this.sessionFile, JSON.stringify({
      server: session.server, user: session.user, sealed: this.sealSecret(session.refreshToken),
      encrypted: this.options.secrets.encrypted,
    }, undefined, 2) + '\n')
    const stamp = fileStamp(this.sessionFile)
    this.sessionDecryptedCache = stamp !== undefined ? { stamp, value: session } : undefined
  }

  /** The device key for this server, created on first use. */
  private device(): { record: DeviceFile; privateKey: KeyObject } {
    let stamp: string | undefined
    try {
      const info = statSync(this.deviceFile, { bigint: true })
      stamp = `${String(info.ino)}:${String(info.mtimeNs)}:${String(info.size)}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new CredentialEncryptionError('Failed to inspect enterprise device key file: ' + errorDetail(error))
      }
      stamp = undefined
    }
    if (stamp !== undefined && this.deviceDecryptedCache !== undefined && this.deviceDecryptedCache.stamp === stamp) {
      return this.deviceDecryptedCache.value
    }
    let stored: DeviceFile | undefined
    if (stamp !== undefined) {
      let raw: string
      try {
        raw = readFileSync(this.deviceFile, 'utf8')
      } catch (error) {
        throw new CredentialEncryptionError('Failed to read enterprise device key file: ' + errorDetail(error))
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        const message = 'Enterprise device key file is corrupted: ' + errorDetail(error)
        if (this.isCodecHealthyForDeviceKeyRecovery()) {
          throw new DeviceKeyDecryptionError(message)
        }
        throw new CredentialEncryptionError(message)
      }
      if (
        parsed === null
        || typeof parsed !== 'object'
        || Array.isArray(parsed)
        || typeof (parsed as DeviceFile).server !== 'string'
        || typeof (parsed as DeviceFile).privateKey !== 'string'
      ) {
        const message = 'Enterprise device key file has an invalid structure'
        if (this.isCodecHealthyForDeviceKeyRecovery()) {
          throw new DeviceKeyDecryptionError(message)
        }
        throw new CredentialEncryptionError(message)
      }
      stored = parsed as DeviceFile
    }
    if (stored?.server === this.server) {
      try {
        const value = { record: stored, privateKey: createPrivateKey(this.options.secrets.open(stored.privateKey)) }
        if (stamp !== undefined) this.deviceDecryptedCache = { stamp, value }
        return value
      } catch (error) {
        if (error instanceof CredentialEncryptionError || error instanceof MacKeychainAccessError) throw error
        const message = 'Failed to decrypt enterprise device private key: ' + errorDetail(error)
        if (this.isCodecHealthyForDeviceKeyRecovery()) {
          throw new DeviceKeyDecryptionError(message)
        }
        throw new CredentialEncryptionError(message)
      }
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const record: DeviceFile = {
      server: this.server,
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey: this.sealSecret(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    }
    writePrivate(this.deviceFile, JSON.stringify(record, undefined, 2) + '\n')
    const nextStamp = fileStamp(this.deviceFile)
    const value = { record, privateKey }
    this.deviceDecryptedCache = nextStamp !== undefined ? { stamp: nextStamp, value } : undefined
    this.deviceIdCache = undefined
    return value
  }

  isSignedIn(): boolean { return this.readSession() !== undefined }
  user(): TokenResponse['user'] | undefined { return this.readSession()?.user }
  deviceId(): string | undefined {
    const stamp = fileStamp(this.deviceFile)
    if (stamp === undefined) {
      this.deviceIdCache = undefined
      this.deviceDecryptedCache = undefined
      return undefined
    }
    if (this.deviceIdCache !== undefined && this.deviceIdCache.stamp === stamp) {
      return this.deviceIdCache.value
    }
    const value = readJson<DeviceFile>(this.deviceFile)?.deviceId
    this.deviceIdCache = { stamp, value }
    return value
  }

  /** Sign in through the system browser. Concurrent calls share one attempt. */
  signIn(signal?: AbortSignal): Promise<void> {
    this.signInInFlight ??= this.runSignIn(signal).finally(() => { this.signInInFlight = undefined })
    return this.signInInFlight
  }

  private async runSignIn(signal?: AbortSignal): Promise<void> {
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(16).toString('base64url')
    const copy = {
      done: 'Signed in',
      failed: 'Sign-in did not complete',
      doneDetail: 'You can return to DSMatrix.',
      failedDetail: 'Return to DSMatrix and sign in again.',
      working: 'Finishing sign-in…',
      workingDetail: 'Keep this tab open while DSMatrix confirms your account and enrols this device.',
      lang: 'en',
      ...this.options.callbackPage,
    }
    let server: Server | undefined
    const callbackResponses = new Set<ServerResponse>()
    // Once the outcome is decided, a late or repeated callback (a reload, a
    // redirect arriving after a timeout) gets the final page at once instead of
    // a progress stream nothing would ever finish.
    let settled: boolean | undefined
    let settledDetail: string | undefined
    const finishCallback = (ok: boolean, detailOverride?: string): void => {
      // Token exchange and device enrolment happen after the redirect. The
      // response stays open so the browser cannot claim success before both have finished.
      if (settled !== undefined) return
      settled = ok
      settledDetail = detailOverride
      const detail = ok ? (copy.doneDetail ?? '') : (detailOverride ?? copy.failedDetail ?? '')
      const script = callbackFinishScript(ok, ok ? copy.done : copy.failed, detail)
      for (const response of callbackResponses) {
        if (!response.destroyed && !response.writableEnded) response.end(script)
      }
      callbackResponses.clear()
    }
    if (signal?.aborted === true) {
      throw new SessionError('cancelled', withDetail(zh(this.options.chinese,
        '登录没有完成。请回到客户端重新登录。',
        'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled'))
    }
    try {
      const code = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const cleanup = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
          signal?.removeEventListener('abort', abort)
        }
        const abort = (): void => {
          cleanup()
          reject(new SessionError('cancelled', withDetail(zh(this.options.chinese,
            '登录没有完成。请回到客户端重新登录。',
            'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled')))
        }
        timer = setTimeout(() => {
          cleanup()
          reject(new SessionError('cancelled', withDetail(zh(this.options.chinese,
            '等待浏览器登录超时。请回到客户端重新登录；如果企业登录页无法打开，请检查网络或公司 VPN。',
            'Waiting for browser sign-in timed out. Return to the client and sign in again; if the organisation sign-in page did not open, check your network or company VPN.'), 'sign-in timed out')))
        }, this.options.signInTimeoutMs ?? 5 * 60_000)
        signal?.addEventListener('abort', abort, { once: true })
        server = createServer((req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          if (url.pathname !== '/callback') { res.writeHead(404).end(); return }
          const stateMatched = url.searchParams.get('state') === state
          const callbackError = stateMatched ? url.searchParams.get('error') : null
          if (callbackError !== null) {
            const errorCode = url.searchParams.get('error_description') ?? callbackError
            const detail = errorCode === 'user_disabled'
              ? zh(this.options.chinese, '你的账号已被管理员停用，请联系 IT 管理员。', 'Your account has been disabled by your administrator. Please contact IT.')
              : errorCode === 'email_unverified'
                ? zh(this.options.chinese, '身份提供商未返回已验证的邮箱地址，无法完成账号匹配。请先完成邮箱验证，或联系 IT 管理员。', 'Your identity provider did not return a verified email address. Verify your email or contact IT.')
                : errorCode === 'not_a_member' || errorCode === 'not_in_directory'
                ? zh(this.options.chinese, '你的账号尚未开通本组织权限，请联系 IT 管理员。', 'Your account is not enabled for this organisation. Please contact IT.')
                : errorCode === 'wrong_organization'
                  ? zh(this.options.chinese, '请使用公司指定的组织账号登录。', 'Please sign in with your organisation account.')
                  : signInRefusedMessage(this.options.chinese, errorCode)
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            res.end(CALLBACK_HTML(false, copy.failed, detail, copy.lang))
            cleanup()
            reject(new SessionError(errorCode === 'user_disabled' ? 'device-revoked' : 'sign-in-required', detail))
            return
          }
          const ok = stateMatched && url.searchParams.get('code') !== null
          res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          if (!ok) {
            res.end(CALLBACK_HTML(false, copy.failed, copy.failedDetail ?? '', copy.lang))
            return
          }
          if (settled !== undefined) {
            res.end(CALLBACK_HTML(settled, settled ? copy.done : copy.failed, settled ? copy.doneDetail ?? '' : (settledDetail ?? copy.failedDetail ?? ''), copy.lang))
            return
          }
          res.write(CALLBACK_PROGRESS_HTML(copy.working ?? 'Finishing sign-in…', copy.workingDetail ?? '', copy.lang))
          callbackResponses.add(res)
          res.on('close', () => { callbackResponses.delete(res) })
          cleanup()
          const address = server?.address()
          resolve({ code: url.searchParams.get('code') ?? '', redirectUri: 'http://127.0.0.1:' + String(typeof address === 'object' && address !== null ? address.port : 0) + '/callback' })
        })
        server.on('error', (error) => {
          cleanup()
          reject(new SessionError('network', withDetail(zh(this.options.chinese,
            '无法在本机接收浏览器登录结果。请检查安全软件、代理或浏览器设置后重试；如果仍然失败，请联系管理员/IT。',
            'The browser sign-in result could not be received on this computer. Check security software, proxy or browser settings and try again; if it still fails, contact your administrator/IT.'), 'loopback listener failed: ' + error.message)))
        })
        server.listen(0, '127.0.0.1', () => {
          const address = server?.address()
          const port = typeof address === 'object' && address !== null ? address.port : 0
          const authorize = new URL(API.authorize, this.server)
          authorize.searchParams.set('response_type', 'code')
          authorize.searchParams.set('client_id', OAUTH_CLIENT_ID)
          authorize.searchParams.set('redirect_uri', 'http://127.0.0.1:' + String(port) + '/callback')
          authorize.searchParams.set('code_challenge', pkceChallenge(verifier))
          authorize.searchParams.set('code_challenge_method', 'S256')
          authorize.searchParams.set('state', state)
          Promise.resolve(this.options.openBrowser(authorize.href)).catch((error: unknown) => {
            cleanup()
            reject(new SessionError('network', withDetail(zh(this.options.chinese,
              '无法打开浏览器完成登录。请检查默认浏览器设置后重试；如果仍然失败，请联系管理员/IT。',
              'The browser could not be opened for sign-in. Check the default browser setting and try again; if it still fails, contact your administrator/IT.'), 'could not open the browser: ' + errorDetail(error))))
          })
        })
      })
      const token = await this.tokenRequest({
        grant_type: 'authorization_code', code: code.code, code_verifier: verifier, redirect_uri: code.redirectUri, client_id: OAUTH_CLIENT_ID,
      }, signal)
      try {
        this.device()
      } catch (error) {
        if (error instanceof DeviceKeyDecryptionError) {
          this.forgetDevice()
        } else {
          throw error
        }
      }
      // Invalidate any pre-sign-in in-flight refresh so it cannot overwrite or wipe the fresh session.
      this.sessionEpoch += 1
      this.acceptToken(token)
      try {
        await this.ensureEnrolled(signal)
      } catch (error) {
        if (error instanceof CredentialEncryptionError) {
          this.forgetSession()
        }
        throw error
      }
      finishCallback(true)
    } catch (error) {
      // A timeout or cancellation after the browser already received the
      // progress page must not leave it spinning: settle it as failed.
      finishCallback(false, error instanceof SessionError || error instanceof CredentialEncryptionError ? error.message : undefined)
      throw error
    } finally {
      server?.close()
    }
  }

  private async tokenRequest(body: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> {
    if (signal?.aborted === true) {
      throw new SessionError('cancelled', withDetail(zh(this.options.chinese,
        '登录没有完成。请回到客户端重新登录。',
        'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled'))
    }
    const timeoutSignal = AbortSignal.timeout(20_000)
    const requestSignal = signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
    let response: Response
    try {
      response = await this.fetch(new URL(API.token, this.server), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
        body: new URLSearchParams(body).toString(),
        signal: requestSignal,
      })
    } catch (error) {
      if (isAborted(signal)) {
        throw new SessionError('cancelled', withDetail(zh(this.options.chinese,
          '登录没有完成。请回到客户端重新登录。',
          'Sign-in did not complete. Return to the client and sign in again.'), 'sign-in cancelled'))
      }
      throw new SessionError('network', unreachableMessage(this.options.chinese, 'cannot reach ' + this.server + ': ' + errorDetail(error)))
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      const reason = await readJsonCapped<{ error?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string }))
      const code = reason.error
      if (code === 'user_disabled' || code === 'device_revoked') {
        throw new SessionError('device-revoked', retiredMessage(this.options.chinese, code), { httpStatus: response.status, code })
      }
      if (code !== undefined && TERMINAL_SESSION_ERROR_CODES.has(code)) {
        throw terminalSessionError(this.options.chinese, code, response.status)
      }
      if (body['grant_type'] === 'refresh_token' && code === 'invalid_grant') {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, code), { httpStatus: response.status, code })
      }
      const detail = code !== undefined && code !== '' ? code : 'the server refused the sign-in (HTTP ' + String(response.status) + ')'
      throw new SessionError('sign-in-required', signInRefusedMessage(this.options.chinese, detail), { httpStatus: response.status, ...code !== undefined && { code } })
    }
    if (!response.ok) {
      await drainResponse(response)
      throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'token endpoint answered HTTP ' + String(response.status)))
    }
    const token = await readJsonCapped<Partial<TokenResponse>>(response, 256 * 1024, 'token response').catch(() => undefined)
    if (token === undefined || typeof token.access_token !== 'string' || typeof token.refresh_token !== 'string' || typeof token.user?.id !== 'string') {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the token response is incomplete'))
    }
    return token as TokenResponse
  }

  private acceptToken(token: TokenResponse): void {
    this.accessToken = token.access_token
    this.accessExpiresAt = Date.now() + Math.max(30, token.expires_in - 30) * 1000
    this.writeSession({ server: this.server, refreshToken: token.refresh_token, user: token.user })
  }

  /**
   * One refresh at a time. The server rotates the refresh token on every use
   * and treats an already-used one as stolen (it ends the session), so two
   * calls refreshing side by side would sign this device out.
   */
  private refreshing: Promise<void> | undefined

  private async bearer(): Promise<string> {
    if (this.accessToken !== undefined && Date.now() < this.accessExpiresAt) return this.accessToken
    this.refreshing ??= this.refresh().finally(() => { this.refreshing = undefined })
    await this.refreshing
    return this.accessToken ?? ''
  }

  private async refresh(): Promise<void> {
    const epoch = this.sessionEpoch
    const session = this.readSession()
    if (session === undefined) throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'not signed in'))
    try {
      const token = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: session.refreshToken, client_id: OAUTH_CLIENT_ID })
      if (this.sessionEpoch !== epoch) {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'signed out while refreshing'))
      }
      this.acceptToken(token)
    } catch (error) {
      if (error instanceof SessionError && error.kind === 'sign-in-required' && this.sessionEpoch === epoch) this.forgetSession()
      throw error
    }
  }

  private forgetSession(): void {
    this.sessionEpoch += 1
    this.accessToken = undefined
    this.accessExpiresAt = 0
    rmSync(this.sessionFile, { force: true })
    this.sessionDecryptedCache = undefined
  }

  private enrolling: Promise<void> | undefined

  private async ensureEnrolled(signal?: AbortSignal): Promise<void> {
    this.enrolling ??= this.runEnsureEnrolled(signal).finally(() => { this.enrolling = undefined })
    await this.enrolling
  }

  private async runEnsureEnrolled(signal?: AbortSignal): Promise<void> {
    const { record } = this.device()
    const kind = this.options.deviceKind?.()
    const body = {
      publicKey: record.publicKey,
      ...record.deviceId !== undefined && { deviceId: record.deviceId },
      ...kind !== undefined && { deviceKind: kind },
      platform: this.options.platform ?? process.platform,
      arch: this.options.arch ?? process.arch,
      clientVersion: this.options.clientVersion,
      hostname: osHostname().slice(0, 200),
    }
    const response = await this.call('POST', API.devices, body, { proof: false, returnClientError: true, signal })
    if (response.status === 409) {
      await drainResponse(response)
      this.forgetSession()
      throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'session bound to another device'))
    }
    if (!response.ok) {
      await drainResponse(response)
      throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'POST ' + API.devices + ' answered HTTP ' + String(response.status)))
    }
    const enrolled = await readJsonCapped<Partial<EnrollResponse>>(response, 256 * 1024, 'enrollment response').catch(() => undefined)
    if (enrolled === undefined || typeof enrolled.deviceId !== 'string') throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'enrollment returned no device id'))
    if (enrolled.deviceId !== record.deviceId) {
      writePrivate(this.deviceFile, JSON.stringify({ ...record, deviceId: enrolled.deviceId }, undefined, 2) + '\n')
      this.deviceDecryptedCache = undefined
      this.deviceIdCache = undefined
    }
  }

  /** One authenticated API call, refreshing the access token once on a 401. */
  private async call(method: string, path: string, body?: unknown, options: { proof?: boolean; query?: string; timeoutMs?: number; returnClientError?: boolean; signal?: AbortSignal } = {}): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (options.signal?.aborted === true) {
        throw new SessionError('cancelled', 'request aborted')
      }
      const usedToken = await this.bearer()
      const headers: Record<string, string> = {
        authorization: 'Bearer ' + usedToken,
        [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      }
      if (body !== undefined) headers['content-type'] = 'application/json'
      // The proof signs these exact bytes, so they are serialised once.
      const text = body === undefined ? undefined : JSON.stringify(body)
      if (options.proof !== false) {
        let device = this.device()
        if (device.record.deviceId === undefined) {
          await this.ensureEnrolled(options.signal)
          device = this.device()
        }
        if (device.record.deviceId === undefined) {
          this.forgetSession()
          throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'this device is not enrolled'))
        }
        headers[DEVICE_ID_HEADER] = device.record.deviceId
        headers[DEVICE_PROOF_HEADER] = createDeviceProof(device.privateKey, method, path, Date.now(), text ?? '')
      }
      let response: Response
      const externalSignal = options.signal
      const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 30_000)
      const requestSignal = externalSignal !== undefined ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal
      try {
        // The device proof covers the path; a query only tunes the request.
        response = await this.fetch(new URL(path + (options.query ?? ''), this.server), {
          method, headers, signal: requestSignal,
          ...text !== undefined && { body: text },
        })
      } catch (error) {
        if (externalSignal?.aborted === true) {
          throw new SessionError('cancelled', 'request aborted')
        }
        throw new SessionError('network', unreachableMessage(this.options.chinese, 'cannot reach ' + this.server + ': ' + errorDetail(error)))
      }
      if (response.status === 401) {
        const reason = await readJsonCapped<{ error?: string; serverTime?: number }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; serverTime?: number }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'clock_skew') {
          const serverTime = typeof reason.serverTime === 'number' && Number.isFinite(reason.serverTime) ? reason.serverTime : undefined
          throw new SessionError('network', clockSkewMessage(this.options.chinese, serverTime), {
            httpStatus: 401,
            code: 'clock_skew',
            ...serverTime !== undefined && { serverTime },
          })
        }
        if (code === 'replayed_device_proof') {
          if (attempt === 0) continue
          throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'replayed_device_proof'), { httpStatus: 401, code: 'replayed_device_proof' })
        }
        if (code === 'unknown_device' || code === 'session_device_mismatch') {
          this.forgetDevice()
          throw new SessionError('sign-in-required', deviceMismatchMessage(this.options.chinese, code), { httpStatus: 401, code })
        }
        if (code === 'invalid_device_proof') {
          if (attempt === 0) continue
          // Keep device.json so transient or proxy-induced proof failures do not mint extra active devices against maxDevicesPerUser.
          this.forgetSession()
          throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, code), { httpStatus: 401, code })
        }
        if (code !== undefined && TERMINAL_SESSION_ERROR_CODES.has(code)) {
          this.forgetSession()
          throw terminalSessionError(this.options.chinese, code, 401)
        }
        if (attempt === 0) {
          // Only clear the cached access token if this request actually used it; concurrent requests may have already refreshed.
          if (this.accessToken === usedToken) {
            this.accessToken = undefined
            this.accessExpiresAt = 0
          }
          continue
        }
        this.forgetSession()
        const detail = code ?? 'the session is no longer valid'
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, detail), { httpStatus: 401, code: code ?? 'unauthorized' })
      }
      if (response.status === 403) {
        const reason = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'device_revoked' || code === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(this.options.chinese, code), { httpStatus: 403, code })
        }
        if (code === 'device_limit_reached') {
          this.forgetSession()
          throw new SessionError('sign-in-required', deviceLimitMessage(this.options.chinese, code), { httpStatus: 403, code })
        }
        if (code === 'session_revoked' || code === 'token_revoked' || code === 'invalid_device_proof') {
          this.forgetSession()
          throw new SessionError('sign-in-required', accessRefusedMessage(this.options.chinese, 'forbidden: ' + code), { httpStatus: 403, code })
        }
        if (options.returnClientError === true) {
          return new Response(JSON.stringify(reason), { status: 403, headers: { 'content-type': 'application/json' } })
        }
        throw new SessionError('sign-in-required', accessRefusedMessage(this.options.chinese, 'forbidden: ' + String(code ?? 'unknown')), { httpStatus: 403, ...code !== undefined && { code } })
      }
      if (!response.ok) {
        if (options.returnClientError === true && response.status >= 400 && response.status < 500) {
          return response
        }
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
        await drainResponse(response)
        throw new SessionError('network', serverUnavailableMessage(this.options.chinese, method + ' ' + path + ' answered HTTP ' + String(response.status)), {
          httpStatus: response.status,
          ...retryAfterMs !== undefined && { retryAfterMs },
        })
      }
      return response
    }
    throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'the session is no longer valid'))
  }

  /**
   * The organisation's enrollment, for a person joining from the client. It
   * must name this server and the organisation the person agreed to join.
   */
  async fetchEnrollment(signal?: AbortSignal): Promise<Enrollment> {
    const response = await this.call('GET', API.enrollment, undefined, { signal })
    const enrollment = validateEnrollment(await readJsonCapped(response, 256 * 1024, 'enrollment').catch(() => undefined))
    if (!enrollment.ok) throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'enrollment ' + enrollment.path + ' ' + enrollment.reason))
    if (enrollment.value.server !== new URL(this.server).origin) throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the enrollment names another server'))
    if (enrollment.value.organization.id !== this.options.enrollment.organization.id) throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the enrollment is for another organisation'))
    Reflect.deleteProperty(enrollment.value, 'allowPersonal')
    return enrollment.value
  }

  /** Fetch a content-addressed skill bundle (protocol >= 10) and verify its SHA-256 digest and file rules. */
  async fetchSkillBundle(sha256Hex: string): Promise<Record<string, string>> {
    if (!/^[0-9a-f]{64}$/.test(sha256Hex)) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'invalid skill bundle digest'))
    }
    const response = await this.call('GET', API.skillBundles + '/' + sha256Hex)
    let body: { sha256?: unknown; files?: unknown }
    try {
      body = await readJsonCapped<{ sha256?: unknown; files?: unknown }>(response, MAX_SKILL_BUNDLE_BYTES + 2 * 1024 * 1024, 'skill bundle')
    } catch (error) {
      const detail = error instanceof ResponseTooLargeError ? 'skill bundle exceeds size limit' : 'skill bundle payload is invalid JSON'
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, detail))
    }
    if (body === null || typeof body !== 'object') {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'skill bundle payload is malformed'))
    }
    const checked = validateSkillFiles(body.files, '$.files')
    if (!checked.ok) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'skill bundle failed validation: ' + checked.path + ' ' + checked.reason))
    }
    const files = checked.value
    const actual = createHash('sha256').update(canonicalJson(files)).digest('hex')
    if (actual !== sha256Hex) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'skill bundle digest mismatch'))
    }
    return files
  }

  /** The current signed document and its verified envelope, verified against the pinned keys. */
  async fetchSignedDesiredState(signal?: AbortSignal): Promise<{ state: DesiredState; envelope: unknown }> {
    let raw: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await this.call('GET', API.desiredState, undefined, { signal })
      let text: string
      try {
        text = await readTextCapped(response, 32 * 1024 * 1024, 'desired state')
      } catch (error) {
        if (error instanceof ResponseTooLargeError) {
          throw new SessionError('invalid-response', desiredStateRejectedMessage(this.options.chinese, error.message))
        }
        if (attempt === 0) continue
        throw new SessionError('network', unreachableMessage(this.options.chinese, 'interrupted while reading desired state: ' + errorDetail(error)))
      }
      if (text.trim() === '') {
        if (attempt === 0) continue
        throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'empty desired state response (HTTP ' + String(response.status) + ')'))
      }
      try {
        raw = JSON.parse(text) as unknown
        break
      } catch (error) {
        const contentType = response.headers.get('content-type') ?? 'unknown'
        if (attempt === 0 && contentType.toLowerCase().includes('json')) continue
        throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'desired state is not valid JSON (' + contentType + ', ' + String(text.length) + ' chars): ' + errorDetail(error)))
      }
    }
    const verified = verifyDocument(raw, this.options.enrollment.keys)
    if (!verified.ok) throw new SessionError('invalid-response', desiredStateRejectedMessage(this.options.chinese, 'desired state signature ' + verified.path + ' ' + verified.reason))
    const state = validateDesiredState(verified.value)
    if (!state.ok) throw new SessionError('invalid-response', desiredStateRejectedMessage(this.options.chinese, 'desired state ' + state.path + ' ' + state.reason))
    if (state.value.organization.id !== this.options.enrollment.organization.id) {
      throw new SessionError('invalid-response', desiredStateRejectedMessage(this.options.chinese, 'desired state is for another organisation'))
    }
    return { state: state.value, envelope: raw }
  }

  /** The current signed document, verified against the pinned keys. */
  async fetchDesiredState(signal?: AbortSignal): Promise<DesiredState> {
    const { state } = await this.fetchSignedDesiredState(signal)
    return state
  }

  async reportStatus(report: StatusReport): Promise<void> {
    const response = await this.call('POST', API.status, report)
    await drainResponse(response)
  }

  /** Wait (about a minute at most) for the server to say the document may have changed. */
  async watch(revision: number, signal?: AbortSignal): Promise<WatchResponse> {
    const response = await this.call('GET', API.watch, undefined, { query: '?revision=' + String(revision), timeoutMs: 90_000, signal })
    let raw: unknown
    try {
      raw = await readJsonCapped(response, 64 * 1024, 'watch response')
    } catch (error) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'watch response is invalid: ' + errorDetail(error)))
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || typeof (raw as Record<string, unknown>)['changed'] !== 'boolean') {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'watch response is malformed'))
    }
    const body = raw as Partial<WatchResponse>
    return { revision: typeof body.revision === 'number' ? body.revision : revision, changed: body.changed === true }
  }

  /** Report active user presence so the server's idle-session timer stays fresh. */
  async reportActivity(): Promise<void> {
    if (!this.activitySupported) return
    try {
      const response = await this.call('POST', API.activity)
      await drainResponse(response)
    } catch (error) {
      if (error instanceof SessionError && error.kind === 'network' && /HTTP 404\b/.test(error.message)) {
        this.activitySupported = false
        return
      }
      throw error
    }
  }

  /** The organisation's skill library and which of its skills this person has. */
  async listSkills(): Promise<CompanySkill[]> {
    return skillList(await this.call('GET', API.skills), this.options.chinese)
  }

  /** Install or remove an optional skill; the next desired state carries the change. */
  async setSkill(id: string, installed: boolean): Promise<CompanySkill[]> {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) {
      throw new SessionError('invalid-response', withDetail(zh(this.options.chinese,
        'Skill 请求无效。请刷新后重试；如果仍然失败，请联系管理员/IT。',
        'The skill request is invalid. Refresh and try again; if it still fails, contact your administrator/IT.'), 'not a skill id'))
    }
    return skillList(await this.call('PUT', API.skills + '/' + id + '/subscription', { installed }), this.options.chinese)
  }

  /** The organisation's MCP library and which of its servers this person has. */
  async listMcps(): Promise<CompanyMcpServer[]> {
    return mcpList(await this.call('GET', API.mcp), this.options.chinese)
  }

  /** Enable or disable an optional MCP server; the next desired state carries the change. */
  async setMcp(id: string, installed: boolean): Promise<CompanyMcpServer[]> {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
      throw new SessionError('invalid-response', withDetail(zh(this.options.chinese,
        'MCP 请求无效。请刷新后重试；如果仍然失败，请联系管理员/IT。',
        'The MCP request is invalid. Refresh and try again; if it still fails, contact your administrator/IT.'), 'not an MCP id'))
    }
    return mcpList(await this.call('PUT', API.mcp + '/' + id + '/subscription', { installed }), this.options.chinese)
  }

  /** Company plugins configured via profiles and approved in the organisation's market. */
  async listPlugins(): Promise<CompanyPluginItem[] | undefined> {
    try {
      return pluginList(await this.call('GET', API.plugins), this.options.chinese)
    } catch (error) {
      if (error instanceof SessionError && error.kind === 'network' && /HTTP 404\b/.test(error.message)) {
        return undefined
      }
      throw error
    }
  }

  async sendAudit(events: AuditEventInput[]): Promise<void> {
    if (events.length === 0) return
    const response = await this.call('POST', API.audit, { events })
    await drainResponse(response)
  }

  /** Tell the server this device is leaving the organisation before forgetting credentials. */
  async leave(): Promise<void> {
    if (this.readSession() === undefined) return
    const response = await this.call('POST', API.leaveDevice).catch(() => undefined)
    if (response !== undefined) await drainResponse(response)
  }

  /** Usage limits applying to this person, with spent amount and reset time. */
  async listQuotas(): Promise<QuotaListResponse> {
    const response = await this.call('GET', API.quotas)
    const body = await readJsonCapped<Partial<QuotaListResponse>>(response, 4 * 1024 * 1024, 'quota list').catch(() => undefined)
    if (typeof body?.timeZone !== 'string' || !Array.isArray(body.quotas)) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the quota list is malformed'))
    }
    return { timeZone: body.timeZone, quotas: body.quotas }
  }

  /** Account overview: effective profiles, active devices, password status. */
  async getAccount(): Promise<ClientAccountOverview> {
    const response = await this.call('GET', API.account)
    const body = await readJsonCapped<Partial<ClientAccountOverview>>(response, 256 * 1024, 'account overview').catch(() => undefined)
    if (body?.user === undefined || !Array.isArray(body.profiles) || !Array.isArray(body.devices)) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the account overview is malformed'))
    }
    return body as ClientAccountOverview
  }

  /** Self-revoke one of the current user's other active devices. */
  async revokeDevice(id: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new Error(zh(this.options.chinese, '设备 ID 无效', 'Invalid device id'))
    }
    const response = await this.call('POST', API.devices + '/' + id + '/revoke', undefined, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      if (err.error === 'cannot_revoke_current_device') {
        throw new Error(zh(this.options.chinese, '当前设备不能在这里移除，请使用下方的「退出企业账号」或「离开组织」。', 'You cannot remove the current device here; use Sign out or Leave organisation below.'))
      }
      if (err.error === 'device_not_found') {
        throw new Error(zh(this.options.chinese, '该设备已下线或不存在。', 'That device is no longer active.'))
      }
      throw new Error(err.message ?? zh(this.options.chinese, '移除设备失败，请稍后重试。', 'Could not remove that device. Try again.'))
    }
    await drainResponse(response)
  }

  /** Change the current user's local password (also signs out their other devices). */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const response = await this.call('POST', API.changePassword, { currentPassword, newPassword }, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      const map: Record<string, [string, string]> = {
        invalid_current_password: ['当前密码不正确，请重新输入。', 'Current password is incorrect.'],
        password_not_set: ['当前账号未设置本地密码，请联系管理员。', 'No local password is set for this account.'],
        password_too_short: ['新密码长度至少为 8 位。', 'New password must be at least 8 characters.'],
        password_too_long: ['新密码长度不能超过 128 位。', 'New password must be at most 128 characters.'],
        password_too_weak: ['新密码须为 8–128 位，且同时包含字母和数字。', 'New password must be 8–128 characters and include both letters and digits.'],
        password_unchanged: ['新密码不能与当前密码相同。', 'New password must differ from your current password.'],
        account_locked: ['尝试失败次数过多，账号已暂时锁定，请稍后再试。', 'Too many failed attempts; account is temporarily locked.'],
      }
      const mapped = err.error !== undefined ? map[err.error] : undefined
      throw new Error(mapped !== undefined ? zh(this.options.chinese, mapped[0], mapped[1]) : (err.message ?? zh(this.options.chinese, '修改密码失败，请稍后重试。', 'Could not change password.')))
    }
    await drainResponse(response)
  }

  /** List skill submissions sent by the current employee. */
  async listSkillSubmissions(): Promise<ClientSkillSubmission[]> {
    const response = await this.call('GET', API.skillSubmissions)
    const body = await readJsonCapped<Partial<SkillSubmissionListResponse>>(response, 4 * 1024 * 1024, 'submission list').catch(() => undefined)
    if (!Array.isArray(body?.submissions)) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the submission list is malformed'))
    }
    return body.submissions
  }

  /** Submit a skill proposal to the organisation for administrator review. */
  async submitSkill(input: { skillId: string; title: string; description?: string; files: Record<string, string>; note?: string }): Promise<ClientSkillSubmission> {
    const response = await this.call('POST', API.skillSubmissions, input, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      const map: Record<string, [string, string]> = {
        invalid_skill: ['Skill 标识或内容格式有误：标识须以小写字母或数字开头，仅含小写字母、数字和 . _ -，并包含有效的 SKILL.md。', 'Invalid skill ID or content: ID must start with a lowercase letter/digit (only a-z, 0-9, ., _, -) and include a valid SKILL.md.'],
        invalid_title: ['请填写有效的 Skill 名称（1–120 个字符）。', 'Please enter a valid skill title (1–120 characters).'],
        body_too_large: ['Skill 投稿体积超过服务端限制（最多 2 MB 文本，200 个文件）。', 'Skill submission exceeds server size limit (max 2 MB text, 200 files).'],
        sensitive_skill_file: ['检测到敏感文件或疑似硬编码密钥，已阻止提交，请移除后重试。', 'Sensitive file or potential hardcoded credential detected; submission blocked.'],
        too_many_pending_submissions: ['待审核的 Skill 投稿过多，请等待管理员处理后再提交。', 'Too many pending skill submissions; please wait for administrator review.'],
      }
      const mapped = err.error !== undefined ? map[err.error] : undefined
      throw new Error(mapped !== undefined ? zh(this.options.chinese, mapped[0], mapped[1]) : (err.message ?? err.error ?? zh(this.options.chinese, '提交 Skill 审核失败，请检查填写内容。', 'Could not submit skill for review.')))
    }
    const body = await readJsonCapped<{ submission?: ClientSkillSubmission }>(response, 4 * 1024 * 1024, 'submit skill response').catch(() => undefined)
    if (body?.submission === undefined) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the submitted skill response is malformed'))
    }
    return body.submission
  }

  /** Withdraw a pending skill submission created by the current employee. */
  async withdrawSkillSubmission(id: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id)) {
      throw new Error(zh(this.options.chinese, '无效的 Skill 投稿标识。', 'Invalid skill submission identifier.'))
    }
    const response = await this.call('DELETE', `${API.skillSubmissions}/${encodeURIComponent(id)}`, undefined, { returnClientError: true })
    if (!response.ok) {
      const err = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, 'error response').catch(() => ({} as { error?: string; message?: string }))
      throw new Error(err.message ?? err.error ?? zh(this.options.chinese, '撤回 Skill 投稿失败。', 'Could not withdraw skill submission.'))
    }
    await drainResponse(response)
  }

  private normalizePreferencesResponse(body: Partial<UserPreferencesResponse> | undefined): UserPreferencesResponse {
    if (body === undefined || typeof body !== 'object') {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the preferences response is malformed'))
    }
    const rawDefault = body.defaultModel
    const defaultModel = rawDefault !== null && rawDefault !== undefined && typeof rawDefault === 'object'
      && typeof rawDefault.provider === 'string' && typeof rawDefault.model === 'string'
      ? { provider: rawDefault.provider, model: rawDefault.model }
      : null
    const uiPrefs: Record<string, string | number | boolean> = {}
    if (body.uiPrefs !== null && body.uiPrefs !== undefined && typeof body.uiPrefs === 'object' && !Array.isArray(body.uiPrefs)) {
      for (const [key, val] of Object.entries(body.uiPrefs)) {
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
          uiPrefs[key] = val
        }
      }
    }
    return {
      manualPlugins: Array.isArray(body.manualPlugins) ? body.manualPlugins.filter((v): v is string => typeof v === 'string') : [],
      defaultModel,
      uiPrefs,
      updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : null,
    }
  }

  /** Cross-surface user preferences (protocol >= 15). */
  async getPreferences(): Promise<UserPreferencesResponse> {
    const response = await this.call('GET', API.preferences)
    const body = await readJsonCapped<Partial<UserPreferencesResponse>>(response, 256 * 1024, 'preferences').catch(() => undefined)
    return this.normalizePreferencesResponse(body)
  }

  /** Update cross-surface user preferences (protocol >= 15). */
  async updatePreferences(patch: UserPreferencesPayload): Promise<UserPreferencesResponse> {
    const response = await this.call('PUT', API.preferences, patch)
    const body = await readJsonCapped<Partial<UserPreferencesResponse>>(response, 256 * 1024, 'preferences').catch(() => undefined)
    return this.normalizePreferencesResponse(body)
  }

  /** Cross-device session metadata catalog (protocol >= 15). */
  async listSessionCatalog(): Promise<{ sessions: SessionCatalogEntry[] }> {
    const response = await this.call('GET', API.sessionsIndex)
    const body = await readJsonCapped<{ sessions?: unknown }>(response, 1024 * 1024, 'session catalog').catch(() => undefined)
    if (!Array.isArray(body?.sessions)) {
      throw new SessionError('invalid-response', malformedServerMessage(this.options.chinese, 'the session catalog is malformed'))
    }
    return { sessions: body.sessions as SessionCatalogEntry[] }
  }

  /** Upload this device's lightweight session catalog entries (protocol >= 15). */
  async syncSessionCatalog(entries: SessionCatalogEntryInput[]): Promise<{ ok: true; synced: number }> {
    const response = await this.call('PUT', API.sessionsIndex, { entries })
    const body = await readJsonCapped<{ synced?: unknown }>(response, 64 * 1024, 'session sync').catch(() => undefined)
    return { ok: true, synced: typeof body?.synced === 'number' ? body.synced : entries.length }
  }

  /** Sync this device's personal dsh schedules and receive admin remote-disable directives (protocol >= 15). */
  async syncPersonalSchedules(payload: PersonalScheduleSyncRequest): Promise<PersonalScheduleSyncResponse> {
    const response = await this.call('PUT', API.schedulesSync, payload)
    const body = await readJsonCapped<Partial<PersonalScheduleSyncResponse>>(response, 512 * 1024, 'schedule sync').catch(() => undefined)
    return {
      ok: true,
      synced: typeof body?.synced === 'number' ? body.synced : 0,
      disableExternalIds: Array.isArray(body?.disableExternalIds)
        ? body.disableExternalIds.filter((v): v is string => typeof v === 'string')
        : [],
    }
  }

  /** Sync one chunk of a large (>512 KiB) personal schedule snapshot. */
  async syncPersonalScheduleChunk(payload: PersonalScheduleSyncChunkRequest): Promise<PersonalScheduleSyncChunkResponse> {
    const response = await this.call('PUT', API.schedulesSyncChunks, payload, { returnClientError: true })
    const body = await this.unwrapBusinessJson<Partial<PersonalScheduleSyncChunkResponse>>(response, 512 * 1024, 'schedule sync chunk')
    return {
      ok: true,
      staged: body?.staged === true,
      receivedChunks: typeof body?.receivedChunks === 'number' ? body.receivedChunks : 0,
      totalChunks: typeof body?.totalChunks === 'number' ? body.totalChunks : payload.totalChunks,
      ...(typeof body?.synced === 'number' ? { synced: body.synced } : {}),
      ...(Array.isArray(body?.disableExternalIds)
        ? { disableExternalIds: body.disableExternalIds.filter((v): v is string => typeof v === 'string') }
        : {}),
    }
  }

  private async unwrapBusinessJson<T>(response: Response, maxBytes: number, label: string): Promise<T> {
    if (!response.ok) {
      const errBody = await readJsonCapped<{ error?: string; message?: string }>(response, 64 * 1024, label).catch(() => ({} as { error?: string; message?: string }))
      const msg = typeof errBody.error === 'string' && errBody.error !== ''
        ? errBody.error
        : typeof errBody.message === 'string' && errBody.message !== ''
          ? errBody.message
          : `HTTP ${String(response.status)}`
      throw Object.assign(new Error(msg), { httpStatus: response.status, code: errBody.error })
    }
    return readJsonCapped<T>(response, maxBytes, label)
  }

  /** List online computer nodes & virtual desktops belonging to the current member (protocol >= 16). */
  async listComputerNodes(): Promise<{ nodes: ComputerNodeRecord[] }> {
    const response = await this.call('GET', API.computerNodes, undefined, { returnClientError: true })
    const body = await this.unwrapBusinessJson<{ nodes?: unknown }>(response, 512 * 1024, 'computer nodes')
    return { nodes: Array.isArray(body?.nodes) ? body.nodes as ComputerNodeRecord[] : [] }
  }

  /** List synced personal schedules and owned service-account jobs for the current member (protocol >= 16). */
  async listSchedules(options?: { cursor?: string; limit?: number; sourceDeviceId?: string }): Promise<{
    schedules: unknown[]
    ownedServiceJobs: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    totalCount?: number
    sourceDevices?: unknown[]
  }> {
    const params = new URLSearchParams()
    if (options?.cursor !== undefined && options.cursor !== '') params.set('cursor', options.cursor)
    if (options?.sourceDeviceId !== undefined && options.sourceDeviceId !== '') params.set('sourceDeviceId', options.sourceDeviceId)
    if (options?.limit !== undefined && Number.isFinite(options.limit)) params.set('limit', String(Math.floor(options.limit)))
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await this.call('GET', API.schedules, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    const body = await this.unwrapBusinessJson<{
      schedules?: unknown
      ownedServiceJobs?: unknown
      hasMore?: unknown
      nextCursor?: unknown
      totalCount?: unknown
      sourceDevices?: unknown
    }>(response, 1024 * 1024, 'personal schedules')
    return {
      schedules: Array.isArray(body?.schedules) ? body.schedules : [],
      ownedServiceJobs: Array.isArray(body?.ownedServiceJobs) ? body.ownedServiceJobs : [],
      ...(typeof body?.hasMore === 'boolean' ? { hasMore: body.hasMore } : {}),
      ...(typeof body?.nextCursor === 'string' || body?.nextCursor === null ? { nextCursor: body.nextCursor } : {}),
      ...(typeof body?.totalCount === 'number' ? { totalCount: body.totalCount } : {}),
      ...(Array.isArray(body?.sourceDevices) ? { sourceDevices: body.sourceDevices } : {}),
    }
  }

  /** Update remote-dispatch / device-kind settings for one of the member's devices (protocol >= 16). */
  async updateComputerNode(deviceId: string, patch: { remoteDispatchEnabled?: boolean; deviceKind?: 'desktop' | 'computer_node' }): Promise<{ ok: boolean }> {
    const response = await this.call('PATCH', `${API.computerNodes}/${encodeURIComponent(deviceId)}`, patch, { returnClientError: true })
    const body = await this.unwrapBusinessJson<{ ok?: unknown }>(response, 64 * 1024, 'update computer node')
    return { ok: body?.ok !== false }
  }

  /** Fetch member hosted workspace tier & capability summary (protocol >= 18). */
  async getWorkspace(): Promise<Record<string, unknown>> {
    const response = await this.call('GET', API.workspace, undefined, { returnClientError: true })
    return await this.unwrapBusinessJson<Record<string, unknown>>(response, 128 * 1024, 'workspace summary')
  }

  async getPersonalIm(): Promise<Record<string, unknown>> {
    const response = await this.call('GET', API.imPersonal, undefined, { returnClientError: true })
    return await this.unwrapBusinessJson<Record<string, unknown>>(response, 128 * 1024, 'personal IM status')
  }

  async createPersonalImBindCode(provider: string, accountId?: string): Promise<Record<string, unknown>> {
    const response = await this.call('POST', `${API.imPersonal}/bind-code`, {
      provider,
      ...(accountId !== undefined && accountId !== '' ? { accountId } : {}),
    }, { returnClientError: true })
    return await this.unwrapBusinessJson<Record<string, unknown>>(response, 64 * 1024, 'personal IM bind code')
  }

  async startPersonalWeixinQr(): Promise<Record<string, unknown>> {
    const response = await this.call('POST', `${API.imPersonal}/weixin/qr/start`, {}, { returnClientError: true })
    return await this.unwrapBusinessJson<Record<string, unknown>>(response, 64 * 1024, 'personal Weixin QR start')
  }

  async pollPersonalWeixinQr(qrId: string): Promise<Record<string, unknown>> {
    const response = await this.call('GET', `${API.imPersonal}/weixin/qr/poll/${encodeURIComponent(qrId)}`, undefined, { returnClientError: true })
    return await this.unwrapBusinessJson<Record<string, unknown>>(response, 64 * 1024, 'personal Weixin QR poll')
  }

  async unbindPersonalImAccount(accountId: string): Promise<{ ok: boolean }> {
    const response = await this.call('DELETE', `${API.imPersonal}/accounts/${encodeURIComponent(accountId)}`, undefined, { returnClientError: true })
    const body = await this.unwrapBusinessJson<{ ok?: unknown }>(response, 64 * 1024, 'unbind personal IM account')
    return { ok: body?.ok !== false }
  }

  /** List personal runs and owned service-account runs for the current member (protocol >= 16). */
  async listRuns(
    status?: string,
    options?: { deviceId?: string; cursor?: string; ownedCursor?: string; limit?: number },
  ): Promise<{
    runs: unknown[]
    ownedServiceRuns: unknown[]
    hasMore?: boolean
    nextCursor?: string | null
    ownedServiceHasMore?: boolean
    ownedServiceNextCursor?: string | null
  }> {
    const params = new URLSearchParams()
    if (status !== undefined && status !== '') params.set('status', status)
    if (options?.deviceId !== undefined && options.deviceId !== '') params.set('deviceId', options.deviceId)
    if (options?.cursor !== undefined && options.cursor !== '') params.set('cursor', options.cursor)
    if (options?.ownedCursor !== undefined && options.ownedCursor !== '') params.set('ownedCursor', options.ownedCursor)
    if (options?.limit !== undefined && Number.isFinite(options.limit)) params.set('limit', String(Math.floor(options.limit)))
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await this.call('GET', API.runs, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    const body = await this.unwrapBusinessJson<{
      runs?: unknown
      ownedServiceRuns?: unknown
      hasMore?: unknown
      nextCursor?: unknown
      ownedServiceHasMore?: unknown
      ownedServiceNextCursor?: unknown
    }>(response, 1024 * 1024, 'runs list')
    return {
      runs: Array.isArray(body?.runs) ? body.runs : [],
      ownedServiceRuns: Array.isArray(body?.ownedServiceRuns) ? body.ownedServiceRuns : [],
      ...(typeof body?.hasMore === 'boolean' ? { hasMore: body.hasMore } : {}),
      ...(typeof body?.nextCursor === 'string' || body?.nextCursor === null ? { nextCursor: body.nextCursor } : {}),
      ...(typeof body?.ownedServiceHasMore === 'boolean' ? { ownedServiceHasMore: body.ownedServiceHasMore } : {}),
      ...(typeof body?.ownedServiceNextCursor === 'string' || body?.ownedServiceNextCursor === null ? { ownedServiceNextCursor: body.ownedServiceNextCursor } : {}),
    }
  }

  /** Fetch detailed run events, artifacts, and linked approvals (protocol >= 16). */
  async getRunDetail(
    runId: string,
    options?: { eventOrder?: 'asc' | 'desc'; eventCursor?: string; eventLimit?: number; channel?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams()
    if (options?.eventOrder !== undefined) params.set('eventOrder', options.eventOrder)
    if (options?.eventCursor !== undefined && options.eventCursor !== '') params.set('eventCursor', options.eventCursor)
    if (options?.eventLimit !== undefined && Number.isFinite(options.eventLimit)) params.set('eventLimit', String(Math.floor(options.eventLimit)))
    if (options?.channel !== undefined && options.channel !== '') params.set('channel', options.channel)
    const qs = params.toString()
    const query = qs !== '' ? `?${qs}` : undefined
    const response = await this.call('GET', `${API.runs}/${encodeURIComponent(runId)}`, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    return await this.unwrapBusinessJson<unknown>(response, 2 * 1024 * 1024, 'run detail')
  }

  /** Dispatch a remote execution run to one of the member's online computer nodes (protocol >= 16). */
  async createRun(input: CreateMemberRunRequest): Promise<unknown> {
    const response = await this.call('POST', API.runs, input, { returnClientError: true })
    return await this.unwrapBusinessJson<unknown>(response, 256 * 1024, 'create run')
  }

  /** Cancel an active personal run (protocol >= 16). */
  async cancelRun(runId: string, reason?: string): Promise<unknown> {
    const response = await this.call('POST', `${API.runs}/${encodeURIComponent(runId)}/cancel`, reason !== undefined ? { reason } : {}, { returnClientError: true })
    return await this.unwrapBusinessJson<unknown>(response, 128 * 1024, 'cancel run')
  }

  /** Atomically cancel all active runs targeting this device (protocol >= 18), with paginated fallback for older servers. */
  async emergencyStopDeviceRuns(reason = 'emergency_stop'): Promise<{
    ok: boolean
    cancelled: number
    remainingActive: number
    failedRunIds: string[]
    error?: string
  }> {
    const response = await this.call('POST', API.deviceRunsEmergencyStop, { reason }, { returnClientError: true })
    if (response.status !== 404) {
      const body = await this.unwrapBusinessJson<{
        ok?: unknown
        cancelled?: unknown
        remainingActive?: unknown
        failedRunIds?: unknown
      }>(response, 128 * 1024, 'emergency stop device runs')
      const cancelled = typeof body?.cancelled === 'number' ? body.cancelled : 0
      const remainingActive = typeof body?.remainingActive === 'number' ? body.remainingActive : 0
      const failedRunIds = Array.isArray(body?.failedRunIds)
        ? body.failedRunIds.filter((v): v is string => typeof v === 'string')
        : []
      return {
        ok: body?.ok === true && remainingActive === 0 && failedRunIds.length === 0,
        cancelled,
        remainingActive,
        failedRunIds,
      }
    }
    await drainResponse(response)
    const currentDevId = this.device().record.deviceId ?? ''
    if (currentDevId === '') {
      return { ok: false, cancelled: 0, remainingActive: 0, failedRunIds: [], error: 'device_not_enrolled' }
    }
    const activeStatuses = ['queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover'] as const
    const seen = new Set<string>()
    let cancelled = 0
    const failedRunIds: string[] = []
    let paginationTruncated = false
    for (const status of activeStatuses) {
      let cursor: string | undefined
      let ownedCursor: string | undefined
      let personalDone = false
      let ownedDone = false
      for (let page = 0; page < 20; page += 1) {
        const res = await this.listRuns(status, {
          deviceId: currentDevId,
          limit: 200,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(ownedCursor !== undefined ? { ownedCursor } : {}),
        })
        const items = [
          ...(!personalDone ? res.runs : []),
          ...(!ownedDone ? res.ownedServiceRuns : []),
        ]
        for (const item of items) {
          const rec = item !== null && typeof item === 'object' ? item as Record<string, unknown> : undefined
          const runId = typeof rec?.['id'] === 'string' ? rec['id'] : ''
          const targetDev = typeof rec?.['deviceId'] === 'string'
            ? rec['deviceId']
            : typeof rec?.['device_id'] === 'string'
              ? rec['device_id']
              : ''
          if (runId === '' || targetDev !== currentDevId || seen.has(runId)) continue
          seen.add(runId)
          try {
            await this.cancelRun(runId, reason)
            cancelled += 1
          } catch (_cancelFailed) {
            // Track failed run ID so caller does not report false success.
            failedRunIds.push(runId)
          }
        }
        if (!personalDone) {
          const nextP = res.hasMore === true && typeof res.nextCursor === 'string' ? res.nextCursor : undefined
          if (nextP === undefined) personalDone = true
          else cursor = nextP
        }
        if (!ownedDone) {
          const nextO = res.ownedServiceHasMore === true && typeof res.ownedServiceNextCursor === 'string' ? res.ownedServiceNextCursor : undefined
          if (nextO === undefined) ownedDone = true
          else ownedCursor = nextO
        }
        if (personalDone && ownedDone) break
      }
      if (!(personalDone && ownedDone)) {
        paginationTruncated = true
      }
    }
    let remainingActive = 0
    const remainingSeen = new Set<string>()
    for (const status of activeStatuses) {
      let cursor: string | undefined
      let ownedCursor: string | undefined
      let personalDone = false
      let ownedDone = false
      for (let page = 0; page < 5; page += 1) {
        const check = await this.listRuns(status, {
          deviceId: currentDevId,
          limit: 200,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(ownedCursor !== undefined ? { ownedCursor } : {}),
        })
        const items = [
          ...(!personalDone ? check.runs : []),
          ...(!ownedDone ? check.ownedServiceRuns : []),
        ]
        for (const item of items) {
          const rec = item !== null && typeof item === 'object' ? item as Record<string, unknown> : undefined
          const runId = typeof rec?.['id'] === 'string' ? rec['id'] : ''
          const targetDev = typeof rec?.['deviceId'] === 'string'
            ? rec['deviceId']
            : typeof rec?.['device_id'] === 'string'
              ? rec['device_id']
              : ''
          if (targetDev === currentDevId && (runId === '' || !remainingSeen.has(runId))) {
            if (runId !== '') remainingSeen.add(runId)
            remainingActive += 1
          }
        }
        if (!personalDone) {
          const nextP = check.hasMore === true && typeof check.nextCursor === 'string' ? check.nextCursor : undefined
          if (nextP === undefined) personalDone = true
          else cursor = nextP
        }
        if (!ownedDone) {
          const nextO = check.ownedServiceHasMore === true && typeof check.ownedServiceNextCursor === 'string' ? check.ownedServiceNextCursor : undefined
          if (nextO === undefined) ownedDone = true
          else ownedCursor = nextO
        }
        if (personalDone && ownedDone) break
      }
      if (!(personalDone && ownedDone)) {
        paginationTruncated = true
      }
    }
    if (paginationTruncated) {
      return {
        ok: false,
        cancelled,
        remainingActive,
        failedRunIds,
        error: 'emergency_stop_pagination_truncated',
      }
    }
    return {
      ok: failedRunIds.length === 0 && remainingActive === 0,
      cancelled,
      remainingActive,
      failedRunIds,
    }
  }

  /** Poll for the next queued device-targeted run on this desktop/computer_node. */
  async pollDeviceRun(signal?: AbortSignal): Promise<DeviceRunPollResponse> {
    const response = await this.call('POST', API.deviceRunsPoll, { skillBlobs: true }, { returnClientError: true, signal })
    return await this.unwrapBusinessJson<DeviceRunPollResponse>(response, 4 * 1024 * 1024, 'poll device run')
  }

  private async callWithLeaseHeader(
    method: 'POST',
    path: string,
    leaseToken: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const rawBody = JSON.stringify(body)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usedToken = await this.bearer()
      const dev = this.device()
      if (dev.record.deviceId === undefined) {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'device not enrolled'), { httpStatus: 401, code: 'unauthorized' })
      }
      const proof = createDeviceProof(dev.privateKey, method, path, Date.now(), rawBody)
      const res = await this.fetch(new URL(path, this.server), {
        method,
        headers: {
          authorization: 'Bearer ' + usedToken,
          [DEVICE_ID_HEADER]: dev.record.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [RUNNER_LEASE_HEADER]: leaseToken,
          'content-type': 'application/json',
        },
        body: rawBody,
        signal: signal !== undefined ? AbortSignal.any([AbortSignal.timeout(20_000), signal]) : AbortSignal.timeout(20_000),
      })
      if (res.status === 401) {
        const reason = await readJsonCapped<{ error?: string; serverTime?: number }>(res, 64 * 1024, 'error response').catch(() => ({} as { error?: string; serverTime?: number }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'clock_skew') {
          const serverTime = typeof reason.serverTime === 'number' && Number.isFinite(reason.serverTime) ? reason.serverTime : undefined
          throw new SessionError('network', clockSkewMessage(this.options.chinese, serverTime), {
            httpStatus: 401,
            code: 'clock_skew',
            ...serverTime !== undefined && { serverTime },
          })
        }
        if (code === 'replayed_device_proof') {
          if (attempt === 0) continue
          throw new SessionError('network', serverUnavailableMessage(this.options.chinese, 'replayed_device_proof'), { httpStatus: 401, code: 'replayed_device_proof' })
        }
        if (attempt === 0) {
          if (this.accessToken === usedToken) {
            this.accessToken = undefined
            this.accessExpiresAt = 0
          }
          continue
        }
        if (code === 'unknown_device' || code === 'session_device_mismatch') {
          this.forgetDevice()
          throw new SessionError('sign-in-required', deviceMismatchMessage(this.options.chinese, code), { httpStatus: 401, code })
        }
        this.forgetSession()
        if (code !== undefined && TERMINAL_SESSION_ERROR_CODES.has(code)) {
          throw terminalSessionError(this.options.chinese, code, 401)
        }
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, code ?? 'unauthorized'), { httpStatus: 401, code: code ?? 'unauthorized' })
      }
      if (res.status === 403) {
        const cloned = res.clone()
        const reason = await readJsonCapped<{ error?: string }>(cloned, 64 * 1024, 'error response').catch(() => ({} as { error?: string }))
        const code = typeof reason.error === 'string' && reason.error !== '' ? reason.error : undefined
        if (code === 'device_revoked' || code === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(this.options.chinese, code), { httpStatus: 403, code })
        }
        if (code === 'session_revoked' || code === 'token_revoked' || code === 'invalid_device_proof') {
          this.forgetSession()
          throw terminalSessionError(this.options.chinese, code, 403)
        }
      }
      return res
    }
    throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'session invalid'), { httpStatus: 401, code: 'unauthorized' })
  }

  async heartbeatDeviceRun(runId: string, leaseToken: string, body: RunnerHeartbeatRequest, signal?: AbortSignal): Promise<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }> {
    const res = await this.callWithLeaseHeader('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/heartbeat`, leaseToken, body, signal)
    return await this.unwrapBusinessJson<{ ok: true; leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }>(res, 64 * 1024, 'device run heartbeat')
  }

  async postDeviceRunEvents(runId: string, leaseToken: string, body: RunnerEventsBatchRequest): Promise<{ accepted: number; duplicates: number }> {
    const res = await this.callWithLeaseHeader('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/events`, leaseToken, body)
    return await this.unwrapBusinessJson<{ accepted: number; duplicates: number }>(res, 64 * 1024, 'device run events')
  }

  async completeDeviceRun(runId: string, leaseToken: string, body: RunnerCompleteRequest): Promise<unknown> {
    const res = await this.callWithLeaseHeader('POST', `${API.deviceRuns}/${encodeURIComponent(runId)}/complete`, leaseToken, body)
    return await this.unwrapBusinessJson<unknown>(res, 128 * 1024, 'device run complete')
  }

  async uploadDeviceRunArtifact(
    runId: string,
    leaseToken: string,
    relPath: string,
    data: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<unknown> {
    const digest = createHash('sha256').update(data).digest('hex')
    const pathWithQuery = `${API.deviceRuns}/${encodeURIComponent(runId)}/artifacts?relPath=${encodeURIComponent(relPath)}`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usedToken = await this.bearer()
      const dev = this.device()
      if (dev.record.deviceId === undefined) {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'device not enrolled'), { httpStatus: 401, code: 'unauthorized' })
      }
      const proof = createDeviceProof(dev.privateKey, 'POST', pathWithQuery, Date.now(), digest)
      const res = await this.fetch(new URL(pathWithQuery, this.server), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + usedToken,
          [DEVICE_ID_HEADER]: dev.record.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          [RUNNER_LEASE_HEADER]: leaseToken,
          'content-type': contentType,
          'x-dsmatrix-content-sha256': digest,
        },
        body: new Uint8Array(data),
        signal: AbortSignal.timeout(60_000),
      })
      if (res.status === 401 && attempt === 0) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'device run artifact error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'replayed_device_proof') continue
        if (this.accessToken === usedToken) {
          this.accessToken = undefined
          this.accessExpiresAt = 0
        }
        continue
      }
      if (res.status === 403) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'device run artifact error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'device_revoked' || errBody.error === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(this.options.chinese, errBody.error), { httpStatus: 403, code: errBody.error })
        }
        throw new Error(errBody.error ?? 'forbidden')
      }
      return await this.unwrapBusinessJson<unknown>(res, 128 * 1024, 'device run artifact')
    }
    throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'session invalid'), { httpStatus: 401, code: 'unauthorized' })
  }

  /** List pending or recent remote approval / takeover requests for this member (protocol >= 16). */
  async listApprovals(status?: string): Promise<{ approvals: ApprovalRequestRecord[] }> {
    const query = status !== undefined && status !== '' ? `?status=${encodeURIComponent(status)}` : undefined
    const response = await this.call('GET', API.approvals, undefined, { ...(query !== undefined ? { query } : {}), returnClientError: true })
    const body = await this.unwrapBusinessJson<{ approvals?: unknown }>(response, 1024 * 1024, 'approvals list')
    return { approvals: Array.isArray(body?.approvals) ? body.approvals as ApprovalRequestRecord[] : [] }
  }

  /** Create a remote approval / user-question / desktop-takeover request (protocol >= 16). */
  async createApproval(input: CreateApprovalRequestInput): Promise<ApprovalRequestRecord> {
    const response = await this.call('POST', API.approvals, input, { returnClientError: true })
    return await this.unwrapBusinessJson<ApprovalRequestRecord>(response, 256 * 1024, 'create approval')
  }

  /** Long-poll or fetch a single approval request (protocol >= 16). */
  async getApproval(id: string, waitMs = 0, signal?: AbortSignal): Promise<ApprovalRequestRecord> {
    const query = waitMs > 0 ? `?waitMs=${String(waitMs)}` : undefined
    const response = await this.call('GET', `${API.approvals}/${encodeURIComponent(id)}`, undefined, {
      ...(query !== undefined ? { query } : {}),
      timeoutMs: Math.max(20_000, waitMs + 10_000),
      returnClientError: true,
      signal,
    })
    return await this.unwrapBusinessJson<ApprovalRequestRecord>(response, 256 * 1024, 'get approval')
  }

  /** Decide an approval / user-question / desktop-takeover request (protocol >= 16). */
  async decideApproval(id: string, input: DecideApprovalRequestInput): Promise<ApprovalRequestRecord> {
    const response = await this.call('POST', `${API.approvals}/${encodeURIComponent(id)}/decision`, input, { returnClientError: true })
    return await this.unwrapBusinessJson<ApprovalRequestRecord>(response, 256 * 1024, 'decide approval')
  }

  /** Request a short-lived signed URL for opening timed noVNC takeover in the system browser. */
  async requestVncTicket(approvalId: string): Promise<{ ticket: string; url: string; expiresAt: string }> {
    const response = await this.call('POST', `${API.approvals}/${encodeURIComponent(approvalId)}/vnc-ticket`, {}, { returnClientError: true })
    return await this.unwrapBusinessJson<{ ticket: string; url: string; expiresAt: string }>(response, 64 * 1024, 'request vnc ticket')
  }

  /** Authenticated stream download of a task run artifact to a local file path. */
  async downloadRunArtifact(artifactId: string, destPath: string, signal?: AbortSignal): Promise<{ sizeBytes: number }> {
    const response = await this.call('GET', `${API.artifacts}/${encodeURIComponent(artifactId)}`, undefined, {
      returnClientError: true,
      timeoutMs: 120_000,
      signal,
    })
    if (!response.ok) {
      await this.unwrapBusinessJson(response, 64 * 1024, 'download run artifact')
    }
    if (response.body === null) throw new Error('empty_artifact_body')
    mkdirSync(dirname(destPath), { recursive: true })
    let sizeBytes = 0
    const MAX_ARTIFACT_DOWNLOAD_BYTES = 100 * 1024 * 1024
    const reader = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)
    reader.on('data', (chunk: Buffer) => {
      sizeBytes += chunk.byteLength
      if (sizeBytes > MAX_ARTIFACT_DOWNLOAD_BYTES) {
        reader.destroy(new Error('artifact_too_large'))
      }
    })
    await pipeline(reader, createWriteStream(destPath, { mode: 0o600 }))
    return { sizeBytes }
  }

  /** Upload a PNG screenshot for an approval/takeover request (protocol >= 16). */
  async uploadApprovalScreenshot(png: Buffer, signal?: AbortSignal): Promise<{ sha256: string; sizeBytes: number }> {
    const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
    if (png.byteLength === 0 || png.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error('screenshot_size_invalid')
    }
    const digest = createHash('sha256').update(png).digest('hex')
    const path = `${API.approvals}/screenshot`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usedToken = await this.bearer()
      let dev = this.device()
      if (dev.record.deviceId === undefined) {
        await this.ensureEnrolled(signal)
        dev = this.device()
      }
      if (dev.record.deviceId === undefined) {
        throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'device not enrolled'), { httpStatus: 401, code: 'unauthorized' })
      }
      const proof = createDeviceProof(dev.privateKey, 'POST', path, Date.now(), digest)
      const res = await this.fetch(new URL(path, this.server), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + usedToken,
          [DEVICE_ID_HEADER]: dev.record.deviceId,
          [DEVICE_PROOF_HEADER]: proof,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
          'content-type': 'image/png',
          'x-dsmatrix-content-sha256': digest,
        },
        body: new Uint8Array(png),
        signal: signal !== undefined ? AbortSignal.any([AbortSignal.timeout(20_000), signal]) : AbortSignal.timeout(20_000),
      })
      if (res.status === 401 && attempt === 0) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'upload screenshot error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'replayed_device_proof') continue
        if (this.accessToken === usedToken) {
          this.accessToken = undefined
          this.accessExpiresAt = 0
        }
        continue
      }
      if (res.status === 403) {
        const errBody = await readJsonCapped<{ error?: string }>(res, 16 * 1024, 'upload screenshot error').catch(() => ({} as { error?: string }))
        if (errBody.error === 'device_revoked' || errBody.error === 'user_disabled') {
          throw new SessionError('device-revoked', retiredMessage(this.options.chinese, errBody.error), { httpStatus: 403, code: errBody.error })
        }
        throw new Error(errBody.error ?? 'forbidden')
      }
      return await this.unwrapBusinessJson<{ sha256: string; sizeBytes: number }>(res, 64 * 1024, 'upload screenshot')
    }
    throw new SessionError('sign-in-required', signInAgainMessage(this.options.chinese, 'session invalid'))
  }

  /** Fetch an approval screenshot as a bounded bitmap data URL (or null if none attached). */
  async fetchApprovalScreenshotDataUrl(id: string, signal?: AbortSignal): Promise<string | null> {
    const response = await this.call('GET', `${API.approvals}/${encodeURIComponent(id)}/screenshot`, undefined, { returnClientError: true, signal })
    if (response.status === 404) {
      await drainResponse(response)
      return null
    }
    if (!response.ok) {
      await this.unwrapBusinessJson(response, 64 * 1024, 'screenshot fetch')
    }
    const rawCt = (response.headers.get('content-type') ?? 'image/png').split(';')[0]?.trim().toLowerCase() ?? ''
    if (rawCt !== 'image/png' && rawCt !== 'image/jpeg' && rawCt !== 'image/webp') {
      await drainResponse(response)
      throw new Error('unsupported_screenshot_content_type')
    }
    const MAX_SHOT_BYTES = 8 * 1024 * 1024
    const chunks: Buffer[] = []
    let total = 0
    if (response.body !== null) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined) {
          total += value.byteLength
          if (total > MAX_SHOT_BYTES) {
            await reader.cancel().catch(() => undefined)
            throw new Error('screenshot_too_large')
          }
          chunks.push(Buffer.from(value))
        }
      }
    }
    const buf = Buffer.concat(chunks)
    const isPng = buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    const isJpeg = buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    const isWebp = buf.byteLength >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
    if (!isPng && !isJpeg && !isWebp) {
      throw new Error('invalid_screenshot_magic')
    }
    const verifiedMime = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : 'image/webp'
    return `data:${verifiedMime};base64,${buf.toString('base64')}`
  }

  /** Revoke the refresh token on the server (best effort) and forget it locally. */
  async signOut(): Promise<void> {
    const session = this.readSession()
    if (session !== undefined) {
      const response = await this.fetch(new URL(API.logout, this.server), {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
        body: new URLSearchParams({ refresh_token: session.refreshToken }).toString(), signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined)
      if (response !== undefined) await drainResponse(response)
    }
    this.forgetSession()
  }

  /** Forget the device identity too: the next sign-in enrolls a new device. */
  forgetDevice(): void {
    this.forgetSession()
    rmSync(this.deviceFile, { force: true })
    this.deviceDecryptedCache = undefined
    this.deviceIdCache = undefined
  }

  /** Clear local session and device private key without touching enrollment or workspace data. */
  resetLocalCredentials(): void {
    this.forgetDevice()
  }
}
