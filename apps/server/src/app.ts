/**
 * The HTTP application: client API, sign-in pages, admin API and console.
 * @module @dsmatrix/server/app
 */

import { readFileSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { createHash, createHmac, createPublicKey, randomBytes, type KeyObject } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { createOrchestratorClient, type OrchestratorClient } from '@dsmatrix/orchestrator/client'
import type { BrowserPoolClient } from '@dsmatrix/browser-pool/client'
import {
  API, APPROVAL_REQUEST_KINDS, APPROVAL_REQUEST_STATUSES, DEVICE_ID_HEADER, DEVICE_KINDS, DEVICE_PROOF_HEADER, DEVICE_PROOF_WINDOW_MS, ENROLLMENT_SCHEMA, IM_PROVIDERS, isLoopbackHost, isScriptPath, KB_RUN_TOKEN_PREFIX, keyFingerprint, mergeProfiles, OAUTH_CLIENT_ID, ON_DEMAND_CLOUD_WORKSPACE_NODE_ID, PROTOCOL_HEADER, PROTOCOL_VERSION,
  RUNNER_ID_HEADER, RUNNER_LEASE_HEADER, RUNNER_PROOF_HEADER, SCHEDULE_KINDS,
  signClientUpdateFeed, signDocument, TLS_CA_SCHEMA, verifyDeviceProof,
  validateProfileSpec, type ApprovalRequestKind, type ApprovalRequestStatus, type AuditBatch, type ClientAccountOverview, type ClientSkillSubmission, type CompanyPluginItem, type ComputerNodeRecord, type CreateApprovalRequestInput, type DecideApprovalRequestInput, type DeviceAgentRuntimeReport, type DeviceKind, type DiscoveryResponse, type EnterpriseTlsCaDocument, type ImBindingTargetKind, type ImProvider, type ManagedMcpServer, type McpListResponse, type MemberWorkspaceSummary, type PersonalScheduleSyncChunkRequest, type PersonalScheduleSyncRequest, type PluginInstallPolicy, type PluginListResponse, type ProfileSpec, type QuotaListResponse, type RunnerCompleteRequest, type RunnerEventInput, type ScheduleKind, type SessionCatalogSyncRequest, type SkillListResponse, type SkillSubmissionListResponse, type Enrollment, type EnrollRequest, type StatusReport, type TaskRunPermissionMode, type WatchResponse, type WebWorkspaceKind, type WebWorkspaceStatus,
} from '@dsmatrix/protocol'
import {
  BUILTIN_DLP_RULES,
  buildEffectiveDlpRules,
  compileDlpEngine,
  SECURITY_PROFILE_PRESETS,
  TOOL_CAPABILITY_CATALOG,
  TOOL_QUICK_TEMPLATES,
  type DlpPolicyConfig,
  type TenantSecurityPolicyDoc,
} from '@dsmatrix/security-policy'
import { createApprovalStore, type ApprovalActor, type ApprovalStore } from './approval-store.ts'
import { appendAuditInTransaction, flushAudit, lockAuditChain, queryAudit, verifyAudit } from './audit.ts'
import { ATTRIBUTE_KEY_RE, CLAIM_PATH_RE, hasRequiredEmailIdentityHeader, normalizeUserAttributes, parseClaimMappings, validateIdentityHeaders } from './attributes.ts'
import { createAuth, isLoopbackRedirect, type Auth } from './auth.ts'
import { openArtifactStream, putArtifactBlobFromBuffer, putArtifactBlobFromStream, runAutomationRetention } from './artifacts.ts'
import { createAutomationStore, isRunnerOnline, isSafeScheduleEpochMs, previewScheduleRunsDetailed, RUNNER_ONLINE_WINDOW_MS, toSafeIsoString, type AutomationStore } from './automation-store.ts'
import {
  decodeRunEventCursor,
  DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
  DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES,
  DEFAULT_RUN_EVENTS_PAGE_MAX_BYTES,
  projectRunEvent,
  projectRunEventsPage,
} from './run-events-view.ts'
import { createImGatewayClient, type ImGatewayClient } from '@dsmatrix/im-gateway/client'
import { assertSafeImEndpointUrl, getImChannelDriver, listImChannelCapabilities, type CanonicalInboundEvent, type ReplyHandle } from '@dsmatrix/im-adapters'
import {
  createImDispatch,
  createImIdentityResolver,
  createImOutbound,
  createImStore,
  createWebhookSender,
  isEligibleImMember,
  verifyDingTalkWebhook,
  verifyFeishuWebhook,
  verifyWeComWebhook,
  webhookToCanonicalEvent,
  type ImDispatch,
  type ImOutbound,
  type ImStore,
} from './im/index.ts'
import { startAutomationScheduler, type SchedulerHandle } from './scheduler.ts'
import { AUTH_PAGES_CSS, changePasswordPage, detectVisitorPlatform, deviceConfirmPage, deviceVerifyPage, DOWNLOAD_PORTAL_CSS, DOWNLOAD_PORTAL_SCRIPT, downloadPortalPage, messagePage, pageLanguage, signInPage, WORKSPACE_WAKE_CSS, WORKSPACE_WAKE_POLL_SCRIPT, type MessageAction, type PageLanguage } from './pages.ts'
import { safeOutboundFetch } from './outbound-guard.ts'
import { generateInitialPassword, hashPassword, PasswordQueueFullError, validatePasswordStrength } from './password.ts'
import { createComposer, GATEWAY_KEY_RENEW_BEFORE_MS, resolveComposeCapabilities, resolveKnowledgeCreationPolicy, type Composer } from './compose.ts'
import { DEFAULT_VD_IDLE_DEMOTE_MINUTES, DEFAULT_WEB_MAX_ACTIVE_PER_TENANT, type DirectoryConfig, type OidcConfig, type ServerConfig } from './config.ts'
import { createSealer, newId, safeEqual, sha256 } from './crypto.ts'
import { csvCell, parseCsv, sendCsv } from './csv.ts'
import { createRevisionNotifier, isSerializationFailure, leaderLockId, retryTransaction, type Db } from './db.ts'
import { createBrowserGateway, type BrowserGatewayCaller } from './browser-gateway.ts'
import { createGateway } from './gateway.ts'
import { isEmergencyDlpBypassEnabled } from './gateway-dlp.ts'
import { identityConfigFingerprint } from './identity/fingerprint.ts'
import { createIdentitySources } from './identity/index.ts'
import { IdentityError } from './identity/types.ts'
import { createDirectorySync, type DirectorySync } from './identity/sync.ts'
import {
  bearer, cancelResponseBody, cookies, createRouter, HttpError, parseSingleRange, readBoundedText, readBuffer, readForm, readJson, readJsonObject, readMultipart, readText, redirect, securityHeaders, sendHtml, sendJson, sendJsonCompressed, setCookie, type Context,
} from './http.ts'
import { migrate } from './migrations.ts'
import { createMarket, isValidPackageName, SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS, SKILL_DISTRIBUTIONS, SKILL_SUBMISSION_STATUSES, SKILL_TOKEN_PREFIX, type LocalizedText, type Market, type SkillDistribution, type SkillMeta, type SkillSubmissionRecord, type SkillSubmissionStatus } from './market.ts'
import { MCP_SECRET_MASK, redactMcpConfig, restoreMaskedMcpSecrets } from './mcp-credentials.ts'
import { createMetering, localDay, type Metering } from './metering.ts'
import { OFFICE_SKILLS_CATALOG_VERSION, OFFICE_SKILLS_SOURCE, OFFICE_STARTER_SKILLS, officeCatalogEntries } from './office-catalog.ts'
import {
  PRESET_SKILLS, PRESET_SKILLS_BY_ID, PRESET_SKILLS_CATALOG_VERSION, PRESET_SKILLS_SOURCES, presetCatalogEntries,
} from './preset-skills-catalog.ts'
import { startRetention } from './retention.ts'
import { createClientReleaseStore, isClientUpdatePlatform, type ClientReleaseStore } from './client-releases.ts'
import { createDownloadLimiter } from './download-throttle.ts'
import {
  classifyPreview, collectDepartmentSubtreeIds, createKnowledgeStore, decodeKbHeader, formatRfc5987Attachment, KB_DEVICE_TOKEN_RENEW_BEFORE_MS, KB_TOKEN_PREFIX,
  matchesIfNoneMatch, normalizeFolderPrefix, normalizeRelPath, type KbPermissionInput,
} from './knowledge-store.ts'
import { createRuntimePackStore, type RuntimePackStore } from './runtime-packs.ts'
import { installMcpProxy, MCP_PROXY_PREFIX } from './mcp-proxy.ts'
import { createSharedGatewayBudget, installProxy, PROXY_PREFIX } from './proxy.ts'
import { createSecurityStore, validateSecurityPolicyUpdate, type SecurityStore } from './security-store.ts'
import { createStore, isFullOrSplitAdminRole, PASSWORD_LOGIN_MODES, passwordLoginModeOf, ROLES, tenantBranding, tenantClientDownloadPortal, tenantClientUpdatePolicy, tenantPluginRegistry, type BindingTarget, type PasswordLoginMode, type Role, type Store, type TenantRecord, type User } from './store.ts'
import { createWebProxy, signVncLaunchTicket, verifyVncLaunchTicket, VNC_SESSION_COOKIE, vncSessionCookieName, WEB_COOKIE, type VncLaunchTicketPayload, type WebProxy } from './web-proxy.ts'
import { createWebWorkspaceStore, resolveWorkspaceTierSpec, validateUserPreferencesInput, type WebWorkspaceRow, type WebWorkspaceStore } from './web-workspace-store.ts'
import { renderVncTakeoverPage, VNC_VIEWER_CSP, VNC_VIEWER_CSS, VNC_VIEWER_JS } from './vnc-page.ts'

function redactMcp<T extends { config: ManagedMcpServer }>(item: T): T {
  return { ...item, config: redactMcpConfig(item.config) } as T
}

function redactProfileSpec(spec: ProfileSpec): ProfileSpec {
  return spec.mcp === undefined ? spec : { ...spec, mcp: spec.mcp.map(redactMcpConfig) }
}

function normalizeOidcIssuer(value: string): string | undefined {
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) return undefined
  return url.href.replace(/\/$/, '')
}

const CONSOLE_COOKIE = 'dsmatrix_console'
const AUTH_AUDIENCE_COOKIE = 'dsmatrix_auth_aud'
const AUTH_FLOW_COOKIE = 'dsmatrix_auth_flow'
const LANG_COOKIE = 'dsmatrix_lang'

export const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

export interface AppOptions {
  config: ServerConfig
  db: Db
  fetchImpl?: typeof fetch
  orchestratorClient?: OrchestratorClient
  browserPoolClient?: BrowserPoolClient
}

export interface StartupSignInSummary {
  methods: Array<{ id: string; source: 'env' | 'database' | 'bootstrap'; detail?: string }>
  devLogin: boolean
  hasFormal: boolean
  bootstrapOpen: boolean
}

export interface App {
  server: Server
  store: Store
  metering: Metering
  market: Market
  runtimePacks: RuntimePackStore
  clientReleases: ClientReleaseStore
  auth: Auth
  composer: Composer
  securityStore: SecurityStore
  automationStore: AutomationStore
  approvalStore: ApprovalStore
  imStore: ImStore
  imOutbound: ImOutbound
  imDispatch: ImDispatch
  webWorkspaceStore: WebWorkspaceStore
  webProxy: WebProxy
  scheduler: SchedulerHandle
  revisionNotifier: ReturnType<typeof createRevisionNotifier>
  reconcileWorkspacesNow(now?: number, opts?: { graceMs?: number; staleStartingMs?: number }): Promise<{
    stoppedOrphans: number
    syncedToSleeping: number
    recoveredStarting: number
    cleanedTerminal: number
  }>
  runWorkspaceRetentionNow(now?: number, opts?: { orphanVolumeGraceMs?: number }): Promise<{
    purgedOffboarded: number
    purgedOrphanVolumes: number
  }>
  /** The upstream directory sync, when DSMATRIX_DIRECTORY is set. */
  directory: DirectorySync | undefined
  signInSummary(): Promise<StartupSignInSummary>
  listen(): Promise<string>
  close(): Promise<void>
}

/** The same shape the CSV import accepts: one @, no spaces. Intranet domains need no dot. */
const EMAIL = /^[^@\s]+@[^@\s]+$/

/** Chinese wording for the reasons a browser sign-in step can stop; other codes keep their own message. */
const SIGN_IN_ERRORS_ZH: Record<string, string> = {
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

const SIGN_IN_ERRORS_CONSOLE_ZH: Record<string, string> = {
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

const SIGN_IN_ERRORS_CONSOLE_EN: Record<string, string> = {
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

function passwordFormErrorText(lang: PageLanguage, code: string, lockedMinutes?: number): string {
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

function formatImErrorSummary(summary: string): string {
  const trimmed = summary.trim()
  if (trimmed === '') return ''
  if (trimmed === 'workspace_wake_failed' || trimmed.startsWith('Cloud workspace failed to start')) {
    return '云端工作区启动失败，请稍后重试或联系管理员。'
  }
  if (trimmed === 'workspace_escalation_failed') {
    return '升级至云端虚拟桌面失败，请稍后重试或联系管理员。'
  }
  if (trimmed === 'device_offline') return '目标执行设备离线，未能完成执行。'
  if (trimmed === 'timeout' || trimmed === 'timed_out') return '任务执行超时已自动中止。'
  if (trimmed === 'cancelled_by_admin' || trimmed === 'cancelled') return '任务已被取消。'
  return trimmed
}

function requestLang(req: { headers: Record<string, string | string[] | undefined> }, url: URL): PageLanguage {
  const preferred = url.searchParams.get('lang') ?? cookies(req as Parameters<typeof cookies>[0])[LANG_COOKIE]
  return pageLanguage(req.headers['accept-language'], preferred)
}

function str(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) throw new HttpError(400, 'invalid_' + field)
  return value.trim()
}

function bindingTarget(type: unknown, id: unknown): BindingTarget {
  if (type !== 'tenant' && type !== 'department' && type !== 'user') throw new HttpError(400, 'invalid_target_type')
  return { type, id: type === 'tenant' ? '' : str(id, 'target_id') }
}

export async function createApp(options: AppOptions): Promise<App> {
  const { config, db } = options
  const fetchImpl = options.fetchImpl ?? fetch
  await migrate(db)
  const sealer = createSealer(config.secret)

  // Verify existing org_keys BEFORE ensureTenant creates a fresh tenant or key.
  const tenantOrgKeyRows = await db.all<{ private_key_sealed: string }>(
    'SELECT private_key_sealed FROM org_keys WHERE tenant_id = $1 ORDER BY active DESC',
    [config.tenant.id],
  )
  if (tenantOrgKeyRows.length > 0) {
    for (const row of tenantOrgKeyRows) {
      try {
        sealer.open(row.private_key_sealed)
      } catch {
        throw new Error(
          'Existing organisation signing key could not be decrypted with the current DSMATRIX_SERVER_SECRET. '
          + 'If upgrading from a legacy database, run: docker compose run --rm server node src/migrate-legacy.ts',
        )
      }
    }
  } else {
    const otherOrgKey = await db.get<{ tenant_id: string; private_key_sealed: string }>(
      'SELECT tenant_id, private_key_sealed FROM org_keys LIMIT 1',
    )
    if (otherOrgKey !== undefined) {
      try {
        sealer.open(otherOrgKey.private_key_sealed)
      } catch {
        throw new Error(
          `Database already contains an undecryptable organisation signing key for tenant "${otherOrgKey.tenant_id}" `
          + `(configured DSMATRIX_TENANT_ID is "${config.tenant.id}"). `
          + 'Verify DSMATRIX_TENANT_ID and DSMATRIX_SERVER_SECRET, or if upgrading from a legacy database run: '
          + 'docker compose run --rm server node src/migrate-legacy.ts',
        )
      }
    }
  }

  const revisionNotifier = createRevisionNotifier(db, config.databaseUrl, config.tenant.id)
  const store = createStore(
    db,
    config.tenant.id,
    sealer,
    (reason, options) => { void revisionNotifier.notify(reason, options) },
    reason => revisionNotifier.formatPayload(reason),
  )
  await store.ensureTenant(config.tenant.name, { passwordLoginEnabled: config.passwordLogin })

  // Live identity settings: database overrides .env so IT can connect Feishu,
  // DingTalk, WeCom or OIDC right from the console without editing .env or restarting.
  interface StoredIdentity { directory?: DirectoryConfig; oidc?: OidcConfig }
  async function loadStoredIdentity(): Promise<StoredIdentity> {
    const row = await db.get<{ directory_sealed: string | null; oidc_sealed: string | null }>(
      'SELECT directory_sealed, oidc_sealed FROM identity_settings WHERE tenant_id = $1', [store.tenantId])
    if (row === undefined) return {}
    return {
      ...row.directory_sealed !== null && { directory: JSON.parse(sealer.open(row.directory_sealed)) as DirectoryConfig },
      ...row.oidc_sealed !== null && { oidc: JSON.parse(sealer.open(row.oidc_sealed)) as OidcConfig },
    }
  }
  async function saveStoredDirectory(nextDir: DirectoryConfig | undefined): Promise<void> {
    const dirSealed = nextDir === undefined ? null : sealer.seal(JSON.stringify(nextDir))
    const now = Date.now()
    await db.run(
      `INSERT INTO identity_settings (tenant_id, directory_sealed, oidc_sealed, updated_at) VALUES ($1, $2, NULL, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET directory_sealed = $2, updated_at = $3`,
      [store.tenantId, dirSealed, now],
    )
  }
  async function saveStoredOidc(nextOidc: OidcConfig | undefined): Promise<void> {
    const oidcSealed = nextOidc === undefined ? null : sealer.seal(JSON.stringify(nextOidc))
    const now = Date.now()
    await db.run(
      `INSERT INTO identity_settings (tenant_id, directory_sealed, oidc_sealed, updated_at) VALUES ($1, NULL, $2, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET oidc_sealed = $2, updated_at = $3`,
      [store.tenantId, oidcSealed, now],
    )
  }

  let storedIdentity = await loadStoredIdentity()
  const activeDirectoryConfig = (): DirectoryConfig | undefined => storedIdentity.directory ?? config.directory
  const activeOidcConfig = (): OidcConfig | undefined => storedIdentity.oidc ?? config.oidc
  const directoryFingerprintOf = (dirCfg: DirectoryConfig | undefined): string => (
    dirCfg === undefined ? '' : dirCfg.kind + ':' + identityConfigFingerprint(config.secret, dirCfg)
  )
  let activeDirectoryFingerprint = directoryFingerprintOf(activeDirectoryConfig())
  const effectiveIdentityConfig = (): ServerConfig => ({
    ...config,
    directory: activeDirectoryConfig(),
    oidc: activeOidcConfig(),
  })

  interface IdentityProof { provider: string; configHash: string }
  function identityProofs(directoryConfig: DirectoryConfig | undefined, oidcConfig: OidcConfig | undefined): IdentityProof[] {
    return [
      ...directoryConfig !== undefined ? [{ provider: directoryConfig.kind, configHash: identityConfigFingerprint(config.secret, directoryConfig) }] : [],
      ...oidcConfig !== undefined ? [{ provider: 'oidc', configHash: identityConfigFingerprint(config.secret, oidcConfig) }] : [],
    ]
  }

  async function recordIdentityVerification(provider: string, userId: string, configHash: string): Promise<void> {
    await db.run(
      `INSERT INTO auth_method_verifications (tenant_id, provider, user_id, config_hash, verified_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, provider, user_id) DO UPDATE SET config_hash = $4, verified_at = $5`,
      [store.tenantId, provider, userId, configHash, Date.now()],
    )
  }

  async function verifiedSsoAdminCount(proofs: readonly IdentityProof[], excludingAdminId?: string): Promise<number> {
    if (proofs.length === 0) return 0
    const params: string[] = [store.tenantId]
    const matches = proofs.map((proof) => {
      params.push(proof.provider, proof.configHash)
      return '(v.provider = $' + String(params.length - 1) + ' AND v.config_hash = $' + String(params.length) + ')'
    }).join(' OR ')
    let sql = `SELECT COUNT(DISTINCT v.user_id) AS n
      FROM auth_method_verifications v
      JOIN users u ON u.tenant_id = v.tenant_id AND u.id = v.user_id
      JOIN external_identities e ON e.tenant_id = v.tenant_id AND e.provider = v.provider AND e.user_id = v.user_id
      WHERE v.tenant_id = $1 AND u.role IN ('admin', 'sysadmin', 'secadmin') AND u.status = 'active' AND (${matches})`
    if (excludingAdminId !== undefined) {
      params.push(excludingAdminId)
      sql += ' AND v.user_id <> $' + String(params.length)
    }
    const row = await db.get<{ n: number }>(sql, params)
    return Number(row?.n ?? 0)
  }

  const initialIdentity = createIdentitySources(effectiveIdentityConfig(), fetchImpl)
  const webProxyRef: { current?: WebProxy } = {}
  const auth = createAuth(store, config, initialIdentity.signIn, {
    identityVerified: recordIdentityVerification,
    canOpenConsole: async (person) => {
      if (person.role !== 'member') return true
      if (person.can_create_kb_space) return true
      return (await knowledgeStore.managedSpaceIds(person)).size > 0
    },
    onRefreshReused: async ({ deviceId }) => {
      if (deviceId !== null && deviceId !== '') {
        await composer.revokeDeviceKey(deviceId)
        await knowledgeStore.revokeDeviceToken(deviceId)
        await market.revokeSkillDeviceToken(deviceId)
      }
      revisionNotifier.notify('refresh_reused')
    },
    onSessionRevoked: ({ sessionId, userId }) => {
      if (sessionId !== undefined) {
        webProxyRef.current?.revokeSession(sessionId)
        void revisionNotifier.notify(`ws_rev_s:${sessionId}`)
      } else if (userId !== undefined) {
        webProxyRef.current?.revokeUser(userId)
        void revisionNotifier.notify(`ws_rev_u:${userId}`)
      }
    },
  })
  const initialTenant = await store.tenant()
  const initialPasswordMode = passwordLoginModeOf(initialTenant)
  const initialBootstrapOpen = await auth.bootstrapOpen()
  if (
    activeDirectoryConfig() === undefined
    && activeOidcConfig() === undefined
    && initialPasswordMode === 'off'
    && !config.devLogin
    && !initialBootstrapOpen
  ) {
    throw new Error('configure a sign-in: DSMATRIX_DIRECTORY (feishu, dingtalk, wecom), OIDC_ISSUER, DSMATRIX_PASSWORD_LOGIN=1, DSMATRIX_BOOTSTRAP_TOKEN for first-time console setup, or DSMATRIX_DEV_LOGIN=1 for evaluation')
  }
  const market = createMarket(db, store.tenantId, config, fetchImpl, sealer, { storeCacheVersion: () => store.cacheVersion() })
  const runtimePacks = createRuntimePackStore(db, store.tenantId, config)
  const clientReleases = createClientReleaseStore(db, store.tenantId, config, () => {
    store.invalidateCache()
    void revisionNotifier.notify('client_release')
  })
  const downloadLimiter = createDownloadLimiter()
  const downloadPortalDefaults = {
    maxConcurrent: config.clientDownloadMaxConcurrent,
    rateLimitMbPerSec: config.clientDownloadRateLimitMbPerSec,
    totalRateLimitMbPerSec: config.clientDownloadTotalRateLimitMbPerSec,
  }
  function sendDownloadPortalHtml(res: import('node:http').ServerResponse, status: number, html: string): void {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; script-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      'accept-ch': 'Sec-CH-UA-Platform, Sec-CH-UA-Arch',
    })
    res.end(html)
  }
  const knowledgeStore = createKnowledgeStore(store, config, sealer)
  const securityStore = createSecurityStore(store, sealer)
  if (isEmergencyDlpBypassEnabled()) {
    await store.audit({
      actorType: 'system',
      action: 'gateway.dlp.emergency_bypass',
      target: store.tenantId,
      detail: { reason: 'env_DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS_enabled_at_startup' },
    })
  }
  await market.sealMcpConfigsAtRest()
  const metering = createMetering(db, store.tenantId, sealer, config, () => store.departments(), () => store.cacheVersion())
  const gatewayAdapter = createGateway(config.gateway, fetchImpl, db, store.tenantId)
  const webWorkspaceStore = createWebWorkspaceStore(db, store.tenantId, config.publicUrl, config)
  const orchestratorClient: OrchestratorClient | undefined = options.orchestratorClient
    ?? (config.orchestrator !== undefined
      ? createOrchestratorClient({ baseUrl: config.orchestrator.url, token: config.orchestrator.token, fetchImpl })
      : undefined)
  const composer = createComposer(
    store,
    config,
    sealer,
    gatewayAdapter,
    market,
    config.gateway.kind === 'direct'
      ? async () => ({ models: await metering.models(), upstreams: await metering.upstreams() })
      : undefined,
    () => clientReleases.publishedVersion(),
    knowledgeStore,
    securityStore,
    webWorkspaceStore,
  )
  const browserGateway = createBrowserGateway({
    db,
    config,
    store,
    securityStore,
    composer,
    ...(options.browserPoolClient !== undefined ? { client: options.browserPoolClient } : {}),
  })
  const escalationFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const inFlightEscalations = new Map<string, Promise<void>>()
  const resolvePersonApprovalActor = async (person: User): Promise<ApprovalActor> => {
    const [tenant, ownedSvcRows] = await Promise.all([
      store.tenant(),
      person.account_kind === 'human' && person.status === 'active' && person.role !== 'secadmin' && person.role !== 'auditor'
        ? db.all<{ id: string }>(
            "SELECT id FROM users WHERE tenant_id = $1 AND account_kind = 'service' AND owner_user_id = $2",
            [store.tenantId, person.id],
          )
        : Promise.resolve([] as Array<{ id: string }>),
    ])
    const caps = computeCapabilities({ id: person.id, name: person.name, role: person.role, hasPassword: person.has_password, person }, tenant, [])
    return {
      userId: person.id,
      isAdmin: caps.consoleScope === 'full',
      isAuditor: person.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
      ownedServiceAccountIds: ownedSvcRows.map((r) => r.id),
    }
  }
  const approvalStore: ApprovalStore = createApprovalStore(db, store.tenantId, {
    ...(config.orchestrator?.vncTakeoverTimeoutSeconds !== undefined
      ? { defaultTakeoverTimeoutSeconds: config.orchestrator.vncTakeoverTimeoutSeconds }
      : {}),
    dlpHmacSecret: config.secret,
    getTenantDlpEngine: async () => {
      const policy = await securityStore.getPolicy()
      const rules = buildEffectiveDlpRules(policy.gatewayDlp)
      return rules.length > 0 ? compileDlpEngine(rules) : undefined
    },
    onDecision: (row) => {
      webProxyRef.current?.closeTakeoverVnc(row.id)
    },
    onExpired: (row) => {
      webProxyRef.current?.closeTakeoverVnc(row.id)
    },
    onBroadcastWake: (approvalId) => {
      void revisionNotifier.notify(`apr_wake:${approvalId}`)
    },
  })
  const imStore: ImStore = createImStore(db, store.tenantId, sealer)
  const imIdentityResolver = createImIdentityResolver(store, imStore)
  const imWebhookSender = createWebhookSender(config, fetchImpl)
  const imGatewayClient: ImGatewayClient | undefined = config.imGateway !== undefined
    ? createImGatewayClient({ url: config.imGateway.url, token: config.imGateway.token, fetchImpl })
    : undefined
  interface ImProvisionOwner {
    readonly scope: 'user' | 'tenant'
    readonly ownerUserId: string
    readonly provider: ImProvider
    readonly label: string
    readonly endpoints?: Record<string, string>
    readonly expiresAt: number
  }
  const MAX_IM_PROVISION_SESSIONS = 1024
  const imProvisionSessions = new Map<string, ImProvisionOwner>()
  const imProvisionPolling = new Map<string, Promise<object>>()
  const pruneImProvisionSessions = (now = Date.now()): void => {
    for (const [sid, meta] of imProvisionSessions.entries()) {
      if (meta.expiresAt <= now) imProvisionSessions.delete(sid)
    }
    while (imProvisionSessions.size >= MAX_IM_PROVISION_SESSIONS) {
      const oldest = imProvisionSessions.keys().next().value
      if (oldest === undefined) break
      imProvisionSessions.delete(oldest)
    }
  }
  const parseAndValidateImEndpoints = (raw: unknown): Record<string, string> | undefined => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const endpoints: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== 'string' || v.trim() === '') continue
      const trimmed = v.trim()
      const allowedProtocols = k.toLowerCase().includes('ws') ? ['wss:'] : ['https:']
      try {
        assertSafeImEndpointUrl(trimmed, { allowedProtocols })
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : 'invalid_im_endpoint_url', 'IM endpoint URL rejected by SSRF guard')
      }
      endpoints[k] = trimmed
    }
    return Object.keys(endpoints).length > 0 ? endpoints : undefined
  }
  const imOutboundRef: { current?: ImOutbound } = {}
  const imDispatchRef: { current?: ImDispatch } = {}
  const automationStore = createAutomationStore({
    db,
    tenantId: store.tenantId,
    serverUrl: config.publicUrl,
    artifactsDir: config.artifactsDir,
    store,
    composer,
    metering,
    knowledgeStore,
    gateway: gatewayAdapter,
    sealer,
    approvalStore,
    queueTimeoutMs: config.retention.runQueueTimeoutMinutes * 60_000,
    onCloseRunBrowser: async (runId) => {
      await browserGateway.closeByRun(runId).catch(() => undefined)
    },
    onNotifyRunTerminal: async (run) => {
      if (run.status === 'handed_off') return
      await imOutboundRef.current?.notifyRunTerminal(run)
    },
    onAdvanceImSession: async (run) => {
      if (run.status === 'handed_off') return
      await imDispatchRef.current?.onSessionRunTerminal(run)
    },
    onRunEvents: async (run, events) => {
      await imOutboundRef.current?.notifyRunProgress(run, events).catch(() => undefined)
    },
  })
  const openImArtifactBuffer = async (sha256: string, maxBytes: number): Promise<Buffer | undefined> => {
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, sha256)
    if (opened === undefined) return undefined
    if (Number(opened.sizeBytes) > maxBytes) {
      opened.stream.destroy()
      return undefined
    }
    const chunks: Buffer[] = []
    let total = 0
    try {
      for await (const raw of opened.stream) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
        total += chunk.byteLength
        if (total > maxBytes) {
          opened.stream.destroy()
          return undefined
        }
        chunks.push(chunk)
      }
    } catch (_streamErr) {
      // Unreadable artifact blob returns undefined so outbox marks it dead cleanly.
      return undefined
    }
    return Buffer.concat(chunks)
  }
  const imOutbound: ImOutbound = createImOutbound({
    config,
    store,
    imStore,
    automationStore,
    webhookSender: imWebhookSender,
    getGatewayClient: () => imGatewayClient,
    redactText: (text: string) => approvalStore.redactText(text),
    redactTextFull: (text: string, scanOpts) => approvalStore.redactTextFull(text, scanOpts),
    resolveImPolicy: (person) => composer.effectiveImPolicy(person),
    isAdminRole: isFullOrSplitAdminRole,
    formatErrorSummary: formatImErrorSummary,
    openArtifactBuffer: openImArtifactBuffer,
    getArtifactById: (artifactId: string) => automationStore.getRunArtifactById(artifactId),
    onPollTick: async () => {
      await imDispatchRef.current?.drainIdleSessionQueues().catch(() => undefined)
    },
  })
  imOutboundRef.current = imOutbound
  imOutbound.startWorker()
  const resolveAdminSessionActor = async (req: IncomingMessage): Promise<{ actor: ApprovalActor; sessionId: string } | undefined> => {
    const cookie = cookies(req)[CONSOLE_COOKIE] ?? bearer(req) ?? ''
    if (cookie === '') return undefined
    if (cookie.startsWith('bootstrap:')) {
      const token = cookie.slice(10)
      const boot = await auth.authenticateBootstrap(token, { touch: false })
      if (boot.status === 'invalid') return undefined
      return {
        actor: { userId: 'bootstrap', isAdmin: true, isAuditor: false, canManageSystem: true, canManageSecurity: true },
        sessionId: `console:${sha256(token).slice(0, 24)}`,
      }
    }
    const found = await auth.authenticateConsole(cookie, { touch: false })
    if (found.status === 'invalid') return undefined
    const actor = await resolvePersonApprovalActor(found.person)
    return {
      actor,
      sessionId: `console:${sha256(cookie).slice(0, 24)}`,
    }
  }
  const runWithWorkspaceQuotaLock = async <T>(work: () => Promise<T>): Promise<T> => {
    if (db.withBlockingLock !== undefined) {
      let out!: T
      await db.withBlockingLock(leaderLockId(store.tenantId, 'workspace-tier-quota'), async () => {
        out = await work()
      })
      return out
    }
    return work()
  }
  const webProxy = createWebProxy({
    config,
    store,
    auth,
    workspaceStore: webWorkspaceStore,
    approvalStore,
    ...(orchestratorClient !== undefined ? { orchestrator: orchestratorClient } : {}),
    issueWorkspaceBootstrapToken: (userId: string, workspaceId: string) => auth.issueWorkspaceBootstrapToken(userId, workspaceId),
    onBroadcastRevocation: (info) => {
      if (info.sessionId !== undefined) void revisionNotifier.notify(`ws_rev_s:${info.sessionId}`)
      else if (info.userId !== undefined) void revisionNotifier.notify(`ws_rev_u:${info.userId}`)
      else if (info.workspaceId !== undefined) void revisionNotifier.notify(`ws_rev_w:${info.workspaceId}`)
    },
    resolveAdminActor: resolveAdminSessionActor,
    resolvePersonActor: resolvePersonApprovalActor,
    resolveWorkspacePolicy: (person) => composer.effectiveWorkspacePolicy(person),
    runWithWorkspaceQuotaLock,
    getRunTriggeredBy: async (runId: string): Promise<string | null> => {
      const run = await automationStore.getRun(runId)
      return run?.triggered_by ?? null
    },
  })
  webProxyRef.current = webProxy
  const imDispatch: ImDispatch = createImDispatch({
    db,
    tenantId: store.tenantId,
    config,
    store,
    imStore,
    identityResolver: imIdentityResolver,
    imOutbound,
    approvalStore,
    automationStore,
    webWorkspaceStore,
    resolvePersonApprovalActor,
    resolveWorkspacePolicy: (person) => composer.effectiveWorkspacePolicy(person),
    resolveImPolicy: (person) => composer.effectiveImPolicy(person),
    resolveWorkspaceTierSpec: (kind) => resolveWorkspaceTierSpec(config, kind),
    hasOrchestrator: () => orchestratorClient !== undefined,
    ensureWorkspaceRunning: (ws, opts) => webProxy.ensureWorkspaceRunning(ws, opts),
    isAdminRole: isFullOrSplitAdminRole,
  })
  imDispatchRef.current = imDispatch

  const clearEscalationTimer = (workspaceId: string): void => {
    const existing = escalationFallbackTimers.get(workspaceId)
    if (existing !== undefined) {
      clearTimeout(existing)
      escalationFallbackTimers.delete(workspaceId)
    }
  }

  const cancelPendingEscalationForWorkspace = async (workspaceId: string, reason: string, now = Date.now()): Promise<void> => {
    clearEscalationTimer(workspaceId)
    await webWorkspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null }, now).catch(() => undefined)
    const queuedEscalations = await db.all<{ id: string }>(
      `SELECT id FROM task_runs
       WHERE tenant_id = $1 AND target_workspace_id = $2 AND trigger_kind = 'escalation_resume' AND status = 'queued'`,
      [store.tenantId, workspaceId],
    )
    for (const row of queuedEscalations) {
      await automationStore.markQueuedRunFailed(row.id, 'workspace_escalation_cancelled', reason, now).catch(() => undefined)
    }
  }

  const executeEscalationSwap = (workspaceId: string, resumeRunId: string): Promise<void> => {
    clearEscalationTimer(workspaceId)
    const existing = inFlightEscalations.get(workspaceId)
    if (existing !== undefined) return existing
    const task = (async () => {
      const runSwap = async (): Promise<void> => {
        const ws = await webWorkspaceStore.getWorkspace(workspaceId)
        if (
          ws === undefined
          || ws.pending_workspace_kind !== 'virtual_desktop'
          || Number(ws.kind_locked_by_admin ?? 0) === 1
        ) {
          return
        }
        const resumeRun = await automationStore.getRun(resumeRunId)
        if (
          resumeRun === undefined
          || resumeRun.trigger_kind !== 'escalation_resume'
          || resumeRun.status !== 'queued'
          || resumeRun.cancelled === 1
        ) {
          await webWorkspaceStore.updateWorkspace(workspaceId, { pendingWorkspaceKind: null }).catch(() => undefined)
          return
        }
        const previousKind: WebWorkspaceKind = ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
        const previousTierSpec = resolveWorkspaceTierSpec(config, previousKind)
        try {
          const escalated = await webProxy.escalateWorkspaceInPlace(workspaceId, 'virtual_desktop')
          if (escalated !== undefined) {
            await store.audit({
              actorType: 'system',
              actorId: ws.user_id,
              action: 'workspace.escalated',
              target: workspaceId,
              detail: { targetKind: 'virtual_desktop', resumeRunId },
            }).catch(() => undefined)
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[escalation] workspace swap failed:', workspaceId, message)
          await webWorkspaceStore.updateWorkspace(workspaceId, {
            status: 'error',
            workspaceKind: previousKind,
            memoryLimitBytes: previousTierSpec.memoryLimitBytes,
            pendingWorkspaceKind: null,
            lastGuiActiveAt: null,
            internalEndpoint: null,
            vncInternalEndpoint: null,
            expectedStatus: 'starting',
          }).catch(() => undefined)
          await automationStore.markQueuedRunFailed(
            resumeRunId,
            'workspace_escalation_failed',
            `Virtual desktop escalation failed: ${message}`,
          ).catch(() => undefined)
          await store.audit({
            actorType: 'system',
            actorId: ws.user_id,
            action: 'workspace.escalation_failed',
            target: workspaceId,
            detail: { resumeRunId, reason: message.slice(0, 500) },
          }).catch(() => undefined)
        }
      }
      if (db.withBlockingLock !== undefined) {
        await db.withBlockingLock(leaderLockId(store.tenantId, `workspace-escalate:${workspaceId}`), runSwap)
      } else {
        await runSwap()
      }
    })().finally(() => {
      if (inFlightEscalations.get(workspaceId) === task) {
        inFlightEscalations.delete(workspaceId)
      }
    })
    inFlightEscalations.set(workspaceId, task)
    return task
  }
  const router = createRouter()
  /** The server's own address, named on browser pages so people can see who serves them. */
  const host = (): string => { try { return new URL(config.publicUrl).host } catch { return '' } }
  const secureCookies = config.publicUrl.startsWith('https:')
  /** Ends waiting long polls before the database closes. */
  let shuttingDown = false
  const parseBoundedInt = (raw: string | null, fallback: number, min: number, max: number): number => {
    if (raw === null || raw.trim() === '') return fallback
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return fallback
    return Math.max(min, Math.min(Math.floor(parsed), max))
  }
  const activeWatchWakers = new Set<() => void>()
  const activeWatchByDevice = new Map<string, () => void>()
  let activeWatchCount = 0
  const maxWatchConcurrent = config.watchMaxConcurrent ?? 2000
  const watchPollIntervalMs = config.watchPollIntervalMs ?? 10_000
  const runBounded = async <T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> => {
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

  const deleteWorkspaceCompletely = async (
    ws: WebWorkspaceRow,
    opts: { removeVolume: boolean; reason: string; actorType: 'admin' | 'system'; actorId?: string; now?: number },
  ): Promise<void> => {
    const now = opts.now ?? Date.now()
    await cancelPendingEscalationForWorkspace(ws.id, opts.reason, now)
    await automationStore.cancelRunsForWorkspaceOrDevice({
      workspaceId: ws.id,
      ...(ws.device_id !== null ? { deviceId: ws.device_id } : {}),
      reason: opts.reason,
      now,
    })
    if (ws.device_id !== null) {
      const pendingDeviceApprovals = await db.all<{ id: string }>(
        "SELECT id FROM approval_requests WHERE tenant_id = $1 AND device_id = $2 AND status = 'pending'",
        [store.tenantId, ws.device_id],
      )
      const cancelJson = JSON.stringify({ action: 'cancel', note: opts.reason })
      for (const apr of pendingDeviceApprovals) {
        const changed = await db.run(
          "UPDATE approval_requests SET status = 'cancelled', decision_json = $1, decided_at = $2 WHERE tenant_id = $3 AND id = $4 AND status = 'pending'",
          [cancelJson, now, store.tenantId, apr.id],
        )
        if (changed === 1) {
          webProxy.closeTakeoverVnc(apr.id)
          void revisionNotifier.notify(`apr_wake:${apr.id}`)
        }
      }
      await browserGateway.closeByDevice(ws.device_id).catch(() => undefined)
      const devRevoked = await db.run(
        "UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2 AND device_kind = 'web_managed' AND status = 'active'",
        [store.tenantId, ws.device_id],
      )
      if (devRevoked > 0) {
        await auth.revokeDeviceSessions(ws.device_id, 'device_revoked')
        await composer.revokeDeviceKey(ws.device_id)
        await knowledgeStore.revokeDeviceToken(ws.device_id)
        await market.revokeSkillDeviceToken(ws.device_id)
        void revisionNotifier.notify('device_revoked')
      }
    }
    await webProxy.removeWorkspace(ws, opts.removeVolume)
    await store.audit({
      actorType: opts.actorType,
      ...(opts.actorId !== undefined ? { actorId: opts.actorId } : {}),
      action: 'workspace.removed',
      target: ws.id,
      detail: { userId: ws.user_id, removeVolume: opts.removeVolume, reason: opts.reason },
    }).catch(() => undefined)
  }

  const reconcileWorkspaceRuntimes = async (
    now = Date.now(),
    opts?: { graceMs?: number; staleStartingMs?: number },
  ): Promise<{ stoppedOrphans: number; syncedToSleeping: number; recoveredStarting: number; cleanedTerminal: number }> => {
    if (orchestratorClient === undefined) {
      return { stoppedOrphans: 0, syncedToSleeping: 0, recoveredStarting: 0, cleanedTerminal: 0 }
    }
    const graceMs = opts?.graceMs ?? 120_000
    const staleStartingMs = opts?.staleStartingMs ?? 180_000
    const runtimes = await orchestratorClient.list()
    const runtimeByWsId = new Map(runtimes.map((rt) => [rt.workspaceId, rt]))
    const allRows = await webWorkspaceStore.listAllWorkspacesForReconcile()
    const rowById = new Map(allRows.map((row) => [row.id, row]))

    let stoppedOrphans = 0
    let syncedToSleeping = 0
    let recoveredStarting = 0
    let cleanedTerminal = 0

    // Pass A: Reconcile live orchestrator runtimes against DB truth.
    await runBounded(runtimes, 4, async (rt) => {
      if (webProxy.hasInFlightOp(rt.workspaceId) || inFlightEscalations.has(rt.workspaceId)) return
      const row = rowById.get(rt.workspaceId)
      if (rt.terminal === true) {
        if (row === undefined && rt.tenantId !== store.tenantId) return
        try {
          await orchestratorClient.stop(rt.workspaceId)
        } catch (stopErr) {
          console.warn('[reconcile] failed to stop terminal runtime:', rt.workspaceId, stopErr)
          return
        }
        cleanedTerminal += 1
        if (row !== undefined && (row.status === 'running' || row.status === 'starting')) {
          await webWorkspaceStore.updateWorkspace(row.id, {
            status: 'sleeping',
            internalEndpoint: null,
            vncInternalEndpoint: null,
            stoppedAt: now,
            expectedStatus: row.status,
            requireNoPendingEscalation: true,
          }, now).catch(() => undefined)
        }
        await store.audit({
          actorType: 'system',
          action: 'workspace.reconcile_cleaned_terminal',
          target: rt.workspaceId,
          detail: { status: rt.status },
        }).catch(() => undefined)
        return
      }
      if (row === undefined) {
        // Multi-tenant isolation: only stop orphan runtimes explicitly belonging to this tenant.
        if (rt.tenantId !== store.tenantId) return
        const ageAnchor = rt.startedAt ?? rt.createdAt ?? 0
        if (ageAnchor <= 0) {
          console.warn('[reconcile] skipping orphan workspace stop without age anchor:', rt.workspaceId)
          return
        }
        if (now - ageAnchor < graceMs) return
        try {
          await orchestratorClient.stop(rt.workspaceId)
        } catch (stopErr) {
          console.warn('[reconcile] failed to stop orphan runtime:', rt.workspaceId, stopErr)
          return
        }
        stoppedOrphans += 1
        await store.audit({
          actorType: 'system',
          action: 'workspace.reconcile_stopped_orphan',
          target: rt.workspaceId,
          detail: { reason: 'missing_db_row', status: rt.status },
        }).catch(() => undefined)
        return
      }
      if (row.user_status !== 'active') {
        if (rt.status === 'running' || rt.status === 'starting') {
          try {
            await webProxy.sleepWorkspace(row)
          } catch (sleepErr) {
            console.warn('[reconcile] failed to sleep inactive-owner runtime:', row.id, sleepErr)
            return
          }
          stoppedOrphans += 1
          await store.audit({
            actorType: 'system',
            action: 'workspace.reconcile_stopped_orphan',
            target: row.id,
            detail: { reason: 'owner_inactive' },
          }).catch(() => undefined)
        }
        return
      }
      if ((row.status === 'sleeping' || row.status === 'error') && (rt.status === 'running' || rt.status === 'starting')) {
        if (now - Number(row.updated_at) < graceMs) return
        const fresh = await webWorkspaceStore.getWorkspace(row.id)
        if (
          fresh === undefined
          || (fresh.status !== 'sleeping' && fresh.status !== 'error')
          || fresh.pending_workspace_kind !== null
          || webProxy.hasInFlightOp(fresh.id)
        ) {
          return
        }
        try {
          await webProxy.sleepWorkspace(fresh)
        } catch (sleepErr) {
          console.warn('[reconcile] failed to sleep drifted runtime:', fresh.id, sleepErr)
          return
        }
        stoppedOrphans += 1
        await store.audit({
          actorType: 'system',
          action: 'workspace.reconcile_stopped_orphan',
          target: fresh.id,
          detail: { reason: `db_status_${fresh.status}` },
        }).catch(() => undefined)
      }
    })

    // Pass B: Reconcile stale 'starting' and vanished 'running' DB rows.
    await runBounded(allRows, 4, async (row) => {
      if (webProxy.hasInFlightOp(row.id) || inFlightEscalations.has(row.id)) return
      if (row.status === 'starting' && now - Number(row.updated_at) >= staleStartingMs) {
        const rt = runtimeByWsId.get(row.id)
        const escalatingToVd = row.pending_workspace_kind === 'virtual_desktop'
        const vncReady = rt?.vncInternalEndpoint !== undefined && rt.vncInternalEndpoint !== ''
        if (
          rt !== undefined
          && rt.status === 'running'
          && rt.terminal !== true
          && rt.internalEndpoint !== undefined
          && rt.internalEndpoint !== ''
          && row.user_status === 'active'
          && (!escalatingToVd || vncReady)
        ) {
          const effectiveKind: WebWorkspaceKind = escalatingToVd
            ? 'virtual_desktop'
            : (row.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web')
          const isVd = effectiveKind === 'virtual_desktop'
          const updated = await webWorkspaceStore.updateWorkspace(row.id, {
            status: 'running',
            workspaceKind: effectiveKind,
            memoryLimitBytes: resolveWorkspaceTierSpec(config, effectiveKind).memoryLimitBytes,
            pendingWorkspaceKind: null,
            internalEndpoint: rt.internalEndpoint,
            vncInternalEndpoint: isVd ? (rt.vncInternalEndpoint ?? null) : null,
            startedAt: rt.startedAt ?? now,
            lastActiveAt: now,
            ...(isVd ? { lastGuiActiveAt: now } : {}),
            expectedStatus: 'starting',
          }, now)
          if (updated !== undefined) {
            recoveredStarting += 1
            await store.audit({
              actorType: 'system',
              action: 'workspace.reconcile_recovered_starting',
              target: row.id,
              detail: { outcome: 'recovered_running' },
            }).catch(() => undefined)
          }
          return
        }
        if (rt !== undefined) {
          await orchestratorClient.stop(row.id).catch(() => undefined)
        }
        if (row.pending_workspace_kind !== null) {
          await cancelPendingEscalationForWorkspace(row.id, 'workspace_starting_timeout', now)
        }
        const rollbackToWeb = escalatingToVd && Number(row.kind_locked_by_admin ?? 0) !== 1
        const marked = await webWorkspaceStore.updateWorkspace(row.id, {
          status: 'error',
          pendingWorkspaceKind: null,
          ...(rollbackToWeb ? { workspaceKind: 'web', memoryLimitBytes: resolveWorkspaceTierSpec(config, 'web').memoryLimitBytes, lastGuiActiveAt: null } : {}),
          internalEndpoint: null,
          vncInternalEndpoint: null,
          expectedStatus: 'starting',
        }, now)
        if (marked !== undefined) {
          recoveredStarting += 1
          await store.audit({
            actorType: 'system',
            action: 'workspace.reconcile_recovered_starting',
            target: row.id,
            detail: { outcome: 'marked_error' },
          }).catch(() => undefined)
        }
        return
      }
      if (row.status === 'running' && row.pending_workspace_kind === null && !runtimeByWsId.has(row.id)) {
        const startedAnchor = Number(row.started_at ?? row.updated_at)
        if (now - startedAnchor < graceMs) return
        let confirmed: Awaited<ReturnType<typeof orchestratorClient.status>> | undefined
        try {
          confirmed = await orchestratorClient.status(row.id)
        } catch (_statusErr) {
          // Transient orchestrator status failure must not falsely flip a running workspace to sleeping.
          return
        }
        const confirmedAbsentOrStopped = confirmed === null
          || confirmed.status === 'sleeping'
          || confirmed.status === 'error'
        if (!confirmedAbsentOrStopped) return
        const updated = await webWorkspaceStore.updateWorkspace(row.id, {
          status: 'sleeping',
          internalEndpoint: null,
          vncInternalEndpoint: null,
          stoppedAt: now,
          expectedStatus: 'running',
          requireNoPendingEscalation: true,
        }, now)
        if (updated !== undefined) {
          syncedToSleeping += 1
          await store.audit({
            actorType: 'system',
            action: 'workspace.reconcile_synced_sleeping',
            target: row.id,
            detail: { confirmedStatus: confirmed === null ? 'missing' : confirmed.status },
          }).catch(() => undefined)
        }
      }
    })

    return { stoppedOrphans, syncedToSleeping, recoveredStarting, cleanedTerminal }
  }

  const runWorkspaceRetention = async (
    now = Date.now(),
    opts?: { orphanVolumeGraceMs?: number },
  ): Promise<{ purgedOffboarded: number; purgedOrphanVolumes: number }> => {
    if (orchestratorClient === undefined) {
      return { purgedOffboarded: 0, purgedOrphanVolumes: 0 }
    }
    let purgedOffboarded = 0
    let purgedOrphanVolumes = 0

    if (config.retention.offboardedWorkspaceDays > 0) {
      const cutoff = now - config.retention.offboardedWorkspaceDays * 86_400_000
      const offboardedRows = await webWorkspaceStore.listOffboardedWorkspacesForPurge(cutoff)
      for (const ws of offboardedRows) {
        if (webProxy.hasInFlightOp(ws.id) || inFlightEscalations.has(ws.id)) continue
        try {
          await deleteWorkspaceCompletely(ws, {
            removeVolume: true,
            reason: 'offboarded_retention_purge',
            actorType: 'system',
            now,
          })
          purgedOffboarded += 1
        } catch (err) {
          console.warn('[retention] failed to purge offboarded workspace:', ws.id, err)
        }
      }
    }

    if (orchestratorClient.listVolumes !== undefined && orchestratorClient.removeVolume !== undefined) {
      const orphanVolumeGraceMs = opts?.orphanVolumeGraceMs ?? (24 * 60 * 60_000)
      let volumes: Awaited<ReturnType<NonNullable<typeof orchestratorClient.listVolumes>>> = []
      try {
        volumes = await orchestratorClient.listVolumes()
      } catch (err) {
        console.warn('[retention] failed to list orchestrator volumes:', err)
      }
      if (volumes.length > 0) {
        let liveRuntimes: Awaited<ReturnType<typeof orchestratorClient.list>>
        try {
          liveRuntimes = await orchestratorClient.list()
        } catch (listErr) {
          console.warn('[retention] aborting orphan volume GC because orchestrator list() failed:', listErr)
          return { purgedOffboarded, purgedOrphanVolumes }
        }
        const allRows = await webWorkspaceStore.listAllWorkspacesForReconcile()
        const knownVolumeRefs = new Set(allRows.map((r) => r.volume_ref))
        const knownWorkspaceIds = new Set(allRows.map((r) => r.id))
        const activeWorkspaceIds = new Set(liveRuntimes.map((r) => r.workspaceId))
        for (const vol of volumes) {
          if (vol.tenantId !== store.tenantId) continue
          if (knownVolumeRefs.has(vol.volumeRef)) continue
          if (
            vol.workspaceId !== undefined
            && (knownWorkspaceIds.has(vol.workspaceId) || activeWorkspaceIds.has(vol.workspaceId) || webProxy.hasInFlightOp(vol.workspaceId))
          ) {
            continue
          }
          if (vol.createdAt === undefined) {
            console.warn('[retention] skipping orphan volume without createdAt timestamp:', vol.volumeRef)
            continue
          }
          if (now - vol.createdAt < orphanVolumeGraceMs) continue
          try {
            await orchestratorClient.removeVolume(vol.volumeRef, {
              ...(vol.workspaceId !== undefined ? { workspaceId: vol.workspaceId } : {}),
              tenantId: store.tenantId,
            })
            purgedOrphanVolumes += 1
            await store.audit({
              actorType: 'system',
              action: 'workspace.orphan_volume_purged',
              target: vol.volumeRef,
              detail: { workspaceId: vol.workspaceId ?? '' },
            }).catch(() => undefined)
          } catch (err) {
            console.warn('[retention] failed to purge orphan volume:', vol.volumeRef, err)
          }
        }
      }
    }

    return { purgedOffboarded, purgedOrphanVolumes }
  }

  let lastReconcileAt = 0
  const stopRetention = startRetention(db, store.tenantId, {
    ...config.retention,
    tempDirs: [clientReleases.dir(), runtimePacks.dir(), config.artifactsDir],
    runKnowledgeRetention: (now) => knowledgeStore.runRetention(now).then(() => undefined),
    backfillKnowledgeSearch: () => knowledgeStore.backfillSearchIndexBatch(50).then(() => undefined),
    runAutomationRetention: (now) => runAutomationRetention(db, store.tenantId, config.artifactsDir, config.retention.runDays, now).then(() => undefined),
    runWorkspaceRetention: (now) => runWorkspaceRetention(now).then(() => undefined),
    runImRetention: (now) => imStore.pruneImRetention(now),
  })
  const scheduler = startAutomationScheduler(db, store.tenantId, automationStore, {
    onWorkspaceMaintenance: orchestratorClient === undefined
      ? undefined
      : async (now: number) => {
          let woken = 0
          let slept = 0
          const wokenIds = new Set<string>()
          const dueSpaces = await webWorkspaceStore.listSleepingWorkspacesDueForSchedule(now, 60_000)
          await runBounded(dueSpaces, 4, async (ws) => {
            try {
              await webProxy.ensureWorkspaceRunning(ws)
              wokenIds.add(ws.id)
              woken += 1
              await store.audit({
                actorType: 'system',
                actorId: ws.user_id,
                action: 'workspace.woken_for_schedule',
                target: ws.id,
              })
            } catch (err) {
              console.warn('[scheduler] failed to wake workspace for personal schedule:', ws.id, err)
            }
          })
          // Recover stale pending escalations left behind after multi-replica / server restart.
          const staleCutoffMs = now - 180_000
          const stalePending = await webWorkspaceStore.listStalePendingEscalations(staleCutoffMs)
          for (const staleWs of stalePending) {
            if (inFlightEscalations.has(staleWs.id) || webProxy.hasInFlightOp(staleWs.id)) continue
            const recoverStale = async (): Promise<void> => {
              if (inFlightEscalations.has(staleWs.id) || webProxy.hasInFlightOp(staleWs.id)) return
              const claimed = await webWorkspaceStore.claimStalePendingEscalation(staleWs.id, staleCutoffMs, now)
              if (claimed === undefined) return
              await cancelPendingEscalationForWorkspace(
                claimed.id,
                'Virtual desktop escalation timed out during server handoff',
                now,
              )
              if (claimed.status === 'starting') {
                await webProxy.sleepWorkspace(claimed).catch(() => undefined)
              }
              await store.audit({
                actorType: 'system',
                actorId: claimed.user_id,
                action: 'workspace.escalation_stale_recovered',
                target: claimed.id,
              }).catch(() => undefined)
            }
            if (db.withBlockingLock !== undefined) {
              await db.withBlockingLock(leaderLockId(store.tenantId, `workspace-escalate:${staleWs.id}`), recoverStale)
            } else {
              await recoverStale()
            }
          }
          // Tier 1: Demote idle virtual_desktop workspaces back to lightweight web tier.
          const defaultDemoteMinutes = config.orchestrator?.vdIdleDemoteMinutes ?? DEFAULT_VD_IDLE_DEMOTE_MINUTES
          const scanMinMinutes = Math.min(5, defaultDemoteMinutes)
          const demoteCandidates = await webWorkspaceStore.listRunningVirtualDesktopsForDemotion(
            now - scanMinMinutes * 60_000,
            now,
          )
          await runBounded(demoteCandidates, 4, async (ws) => {
            if (wokenIds.has(ws.id)) return
            if (webProxy.hasActiveVncTunnel(ws.id)) return
            const owner = await store.user(ws.user_id)
            if (owner === undefined) return
            const policy = await composer.effectiveWorkspacePolicy(owner)
            if (!policy.allowedKinds.includes('web')) return
            const effectiveMinutes = Math.max(5, policy.vdIdleDemoteMinutes)
            const checkNow = Date.now()
            const guiBeforeMs = checkNow - effectiveMinutes * 60_000
            const lastGui = Number(ws.last_gui_active_at ?? ws.started_at ?? ws.updated_at)
            if (lastGui > guiBeforeMs) return
            if (webProxy.hasActiveAppTunnel(ws.id)) {
              const lastBiz = webProxy.lastAppBusinessActivityAt(ws.id) ?? Number(ws.last_active_at ?? ws.started_at ?? ws.updated_at)
              const appQuietThresholdMs = Math.max(effectiveMinutes, 15) * 60_000
              if (checkNow - lastBiz < appQuietThresholdMs) return
            }
            // Fresh per-workspace SQL + tunnel check immediately before stopping to prevent TOCTOU.
            const fresh = await webWorkspaceStore.isWorkspaceStillIdle(ws.id, {
              now: checkNow,
              guiIdleBeforeMs: guiBeforeMs,
              requireVirtualDesktopUnlocked: true,
            })
            if (fresh === undefined || webProxy.hasActiveVncTunnel(fresh.id)) return
            try {
              const webTier = resolveWorkspaceTierSpec(config, 'web')
              const demoted = await webProxy.sleepWorkspace(fresh, {
                demoteToWeb: { memoryLimitBytes: webTier.memoryLimitBytes },
              })
              if (demoted !== undefined) {
                slept += 1
                await store.audit({
                  actorType: 'system',
                  actorId: fresh.user_id,
                  action: 'workspace.demoted_idle',
                  target: fresh.id,
                  detail: { fromKind: 'virtual_desktop', toKind: 'web', effectiveMinutes },
                })
              }
            } catch (err) {
              console.warn('[scheduler] failed to demote idle virtual_desktop workspace:', ws.id, err)
            }
          })

          // Tier 2: Sleep all idle running workspaces (an open browser tab with no business activity does not keep a container awake forever).
          const idleMinutes = config.orchestrator?.idleTimeoutMinutes ?? 30
          const idleThresholdMs = idleMinutes * 60_000
          const idleBeforeMs = now - idleThresholdMs
          const idleSpaces = await webWorkspaceStore.listIdleRunningWorkspaces(idleBeforeMs, now)
          await runBounded(idleSpaces, 4, async (ws) => {
            if (wokenIds.has(ws.id)) return
            if (webProxy.hasActiveVncTunnel(ws.id)) return
            const checkNow = Date.now()
            if (webProxy.hasActiveAppTunnel(ws.id)) {
              const lastBiz = webProxy.lastAppBusinessActivityAt(ws.id) ?? Number(ws.last_active_at ?? ws.started_at ?? ws.updated_at)
              if (checkNow - lastBiz < idleThresholdMs) return
            }
            const fresh = await webWorkspaceStore.isWorkspaceStillIdle(ws.id, {
              now: checkNow,
              activeIdleBeforeMs: checkNow - idleThresholdMs,
            })
            if (fresh === undefined || webProxy.hasActiveVncTunnel(fresh.id)) return
            if (webProxy.hasActiveAppTunnel(fresh.id)) {
              const lastBiz = webProxy.lastAppBusinessActivityAt(fresh.id) ?? Number(fresh.last_active_at ?? fresh.started_at ?? fresh.updated_at)
              if (Date.now() - lastBiz < idleThresholdMs) return
            }
            try {
              await webProxy.sleepWorkspace(fresh)
              slept += 1
              await store.audit({
                actorType: 'system',
                actorId: fresh.user_id,
                action: 'workspace.slept_idle',
                target: fresh.id,
              })
            } catch (err) {
              console.warn('[scheduler] failed to sleep idle workspace:', ws.id, err)
            }
          })

          if (now - lastReconcileAt >= 60_000) {
            lastReconcileAt = now
            await reconcileWorkspaceRuntimes(now).catch((err: unknown) => {
              console.warn('[scheduler] workspace runtime reconcile failed:', err)
            })
          }
          return { woken, slept }
        },
  })
  let directory: DirectorySync | undefined = initialIdentity.directory === undefined ? undefined
    : createDirectorySync({
      db, store, connector: initialIdentity.directory, config: config.directorySync,
      onDisabled: userId => offboard(userId),
      onTopologyChanged: async () => { await knowledgeStore.pruneUnauthorizedSubscriptions() },
    })
  directory?.start()

  // Identity reloads and writes are serialised as one critical section. Without
  // this, two console saves can both wait for the same worker to stop and then
  // start two directory sync loops, one of which is no longer referenced.
  let identityChain: Promise<unknown> = Promise.resolve()
  function mutateIdentity<T>(work: () => Promise<T>): Promise<T> {
    const run = identityChain.then(work)
    identityChain = run.catch(() => undefined)
    return run
  }

  async function reloadIdentity(nextStored: StoredIdentity = storedIdentity, startTimer = true): Promise<void> {
    const nextDirCfg = nextStored.directory ?? config.directory
    const nextOidcCfg = nextStored.oidc ?? config.oidc
    // Construct new connectors before touching live state or stopping the existing directory worker.
    const next = createIdentitySources({ ...config, directory: nextDirCfg, oidc: nextOidcCfg }, fetchImpl)
    const nextDirFp = directoryFingerprintOf(nextDirCfg)
    const dirChanged = nextDirFp !== activeDirectoryFingerprint || (next.directory !== undefined && directory === undefined) || (next.directory === undefined && directory !== undefined)
    storedIdentity = nextStored
    auth.setConnectors(next.signIn)
    if (dirChanged) {
      await directory?.stop()
      directory = next.directory === undefined ? undefined
        : createDirectorySync({
          db, store, connector: next.directory, config: config.directorySync,
          onDisabled: userId => offboard(userId),
          onTopologyChanged: async () => { await knowledgeStore.pruneUnauthorizedSubscriptions() },
        })
      activeDirectoryFingerprint = nextDirFp
      if (startTimer && !shuttingDown) directory?.start()
    }
  }

  /** Persist only the modified identity column before committing process state; roll back that column on failure. */
  async function commitIdentityColumn(
    column: 'directory' | 'oidc',
    previousStored: StoredIdentity,
    nextStored: StoredIdentity,
  ): Promise<void> {
    const saveColumn = (target: StoredIdentity): Promise<void> => (
      column === 'directory' ? saveStoredDirectory(target.directory) : saveStoredOidc(target.oidc)
    )
    await saveColumn(nextStored)
    try {
      await reloadIdentity(nextStored, true)
    } catch (error) {
      await saveColumn(previousStored).catch(() => undefined)
      await reloadIdentity(previousStored, true).catch(() => undefined)
      throw error
    }
    await revisionNotifier.notify('identity')
  }

  // In multi-instance PostgreSQL deployments, peer replicas emit pg_notify on revision
  // and identity changes; subscribe so caches invalidate and identity connectors hot-reload.
  const unsubscribeCacheInvalidation = db.engine === 'postgres'
    ? revisionNotifier.subscribe((reason, meta) => {
      if (!meta.remote) return
      if (reason.startsWith('ws_rev_s:')) {
        webProxyRef.current?.revokeSession(reason.slice('ws_rev_s:'.length))
        return
      }
      if (reason.startsWith('ws_rev_u:')) {
        webProxyRef.current?.revokeUser(reason.slice('ws_rev_u:'.length))
        return
      }
      if (reason.startsWith('ws_rev_w:')) {
        webProxyRef.current?.revokeWorkspace(reason.slice('ws_rev_w:'.length))
        return
      }
      if (reason.startsWith('apr_wake:')) {
        const aprId = reason.slice('apr_wake:'.length)
        approvalStore.notifyLocalWake(aprId)
        webProxyRef.current?.closeTakeoverVnc(aprId)
        return
      }
      store.invalidateCache()
      if (reason === 'identity' || reason === 'reconnect' || reason === 'connect') {
        void mutateIdentity(async () => {
          if (shuttingDown) return
          const fresh = await loadStoredIdentity()
          await reloadIdentity(fresh, true)
        }).catch((error: unknown) => {
          console.error('[identity] failed to hot-reload identity settings after notification:', error)
        })
      }
    })
    : undefined

  /**
   * The console authenticates with a cookie, so a change must come from the
   * console's own pages. Browsers name the page behind every write (Origin,
   * Sec-Fetch-Site); a write that another site's page sent is refused even
   * when SameSite let the cookie through. Scripts send neither header.
   */
  const authLoginIpHits = new Map<string, { count: number; resetAt: number }>()
  const authLoginRateLimitPerMin = (() => {
    const raw = Number.parseInt(process.env['DSMATRIX_AUTH_RATE_LIMIT_PER_MIN'] ?? '', 10)
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 120
  })()
  function checkAuthLoginRateLimit(req: { socket?: { remoteAddress?: string } }): void {
    const ip = req.socket?.remoteAddress ?? 'unknown'
    const now = Date.now()
    const windowMs = 60_000
    const entry = authLoginIpHits.get(ip)
    if (entry === undefined || entry.resetAt <= now) {
      if (authLoginIpHits.size > 10_000) {
        for (const [k, v] of authLoginIpHits) {
          if (v.resetAt <= now) authLoginIpHits.delete(k)
        }
        if (authLoginIpHits.size > 10_000) {
          const oldest = authLoginIpHits.keys().next().value
          if (oldest !== undefined) authLoginIpHits.delete(oldest)
        }
      }
      authLoginIpHits.set(ip, { count: 1, resetAt: now + windowMs })
      return
    }
    entry.count += 1
    if (entry.count > authLoginRateLimitPerMin) {
      throw new HttpError(429, 'rate_limited', 'Too many authentication attempts from this IP.')
    }
  }
  const AUTH_POST_PATHS = new Set(['/v1/auth/password', '/v1/auth/password/change', '/v1/auth/dev', '/v1/auth/device', '/v1/auth/device/decision', '/v1/auth/web-logout'])
  const deviceCodeIpHits = new Map<string, { count: number; resetAt: number }>()
  function checkDeviceCodeRateLimit(req: { socket?: { remoteAddress?: string } }): void {
    const ip = req.socket?.remoteAddress ?? 'unknown'
    const now = Date.now()
    const windowMs = 60_000
    const entry = deviceCodeIpHits.get(ip)
    if (entry === undefined || entry.resetAt <= now) {
      if (deviceCodeIpHits.size > 10_000) {
        for (const [k, v] of deviceCodeIpHits) {
          if (v.resetAt <= now) deviceCodeIpHits.delete(k)
        }
      }
      deviceCodeIpHits.set(ip, { count: 1, resetAt: now + windowMs })
      return
    }
    entry.count += 1
    if (entry.count > 30) {
      throw new HttpError(429, 'rate_limited', 'Too many device authorization requests from this IP.')
    }
  }
  const APPROVAL_DECISION_PATH_RE = /^\/v1\/approvals\/[^/]+\/decision$/u
  function isDeviceSignedRequest(headers: Record<string, string | string[] | undefined>): boolean {
    const authHeader = headers['authorization']
    return typeof authHeader === 'string' && authHeader.startsWith('Bearer ') && typeof headers[DEVICE_ID_HEADER] === 'string'
  }
  function isJsonContentType(headers: Record<string, string | string[] | undefined>): boolean {
    const raw = headers['content-type']
    const value = (Array.isArray(raw) ? raw[0] : raw) ?? ''
    const mediaType = value.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    return mediaType === 'application/json'
  }
  function crossSiteWrite(req: { method?: string; headers: Record<string, string | string[] | undefined> }, pathname: string): boolean {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET' || method === 'HEAD') return false
    const isApprovalDecision = APPROVAL_DECISION_PATH_RE.test(pathname)
    if (!pathname.startsWith('/admin/api/') && !AUTH_POST_PATHS.has(pathname) && !isApprovalDecision) return false
    if (isApprovalDecision && isDeviceSignedRequest(req.headers)) return false
    const origin = req.headers['origin']
    const site = req.headers['sec-fetch-site']
    // Read each time: tests (and the demo) learn their port only after start.
    if (typeof origin === 'string' && origin !== new URL(config.publicUrl).origin) return true
    return typeof site === 'string' && site !== 'same-origin' && site !== 'none'
  }

  function assertFlowCookie(ctx: Context, flowId: string): void {
    const cookie = cookies(ctx.req)[AUTH_FLOW_COOKIE] ?? ''
    if (flowId === '' || cookie === '' || !safeEqual(cookie, sha256(flowId))) {
      throw new HttpError(403, 'cross_site_request', 'Sign-in session check failed.')
    }
  }

  /**
   * Cookie-authenticated file downloads: SameSite=Lax lets a cross-site top-level
   * navigation carry the cookie. Refuse Sec-Fetch-Site: cross-site. Missing header
   * stays allowed so scripts and checks still work; same-origin <a href> is same-origin.
   */
  function crossSiteDownload(req: { method?: string; headers: Record<string, string | string[] | undefined> }, pathname: string): boolean {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return false
    const isKbDownload = /^\/admin\/api\/kb\/(?:documents\/[^/]+\/(?:download|preview)|submissions\/[^/]+\/(?:download|preview))$/.test(pathname)
    const isAdminClientDownload = /^\/admin\/api\/client-updates\/releases\/[^/]+\/assets\/[^/]+\/download$/.test(pathname)
    const isArtifactOrShot = /^\/v1\/artifacts\/[^/]+$/u.test(pathname)
      || /^\/admin\/api\/approvals\/[^/]+\/screenshot$/u.test(pathname)
    if (!isKbDownload && !isAdminClientDownload && !isArtifactOrShot && pathname !== '/admin/api/usage/export' && pathname !== '/admin/api/usage/mcp/export' && pathname !== '/admin/api/enrollment' && pathname !== '/admin/api/audit/export') return false
    const site = req.headers['sec-fetch-site']
    return typeof site === 'string' && site !== 'same-origin' && site !== 'none'
  }

  // ---------- client API ----------

  /** Protocol versions are capabilities, not passwords: absent or malformed means the safe legacy profile. */
  function requestedProtocol(value: string | string[] | undefined, fallback = 2): number {
    const raw = Array.isArray(value) ? value[0] : value
    const version = Number(raw)
    return Number.isInteger(version) && version >= 1 && version <= 99 ? version : fallback
  }

  /** Capability gate per negotiated protocol version. */
  function composeCapabilities(protocol: number) {
    return resolveComposeCapabilities(protocol)
  }

  router.get(API.discovery, async ({ req, res }) => {
    const [tenant, publicKeys] = await Promise.all([store.tenant(), store.publicKeys()])
    // Answer with the highest version both sides know. A protocol-2 client can
    // keep working because the server filters newer optional document sections;
    // a newer client still rejects a lower answer when it needs newer semantics.
    const protocol = Math.min(requestedProtocol(req.headers[PROTOCOL_HEADER], PROTOCOL_VERSION), PROTOCOL_VERSION)
    const branding = protocol >= 4 ? tenantBranding(tenant) : undefined
    // Keep pre-auth discovery lightweight: only expose appName before sign-in;
    // full logoSvg and workbenchTitle arrive in the signed desired-state.
    const discoveryBranding = branding?.appName !== undefined ? { appName: branding.appName } : undefined
    const body: DiscoveryResponse = {
      protocol,
      organization: { id: tenant.id, name: tenant.name },
      signIn: auth.signInMethods(passwordLoginModeOf(tenant), 'client'),
      keyFingerprint: keyFingerprint(publicKeys),
      ...discoveryBranding !== undefined && { branding: discoveryBranding },
    }
    sendJson(res, 200, body)
  })

  router.get(API.authorize, async ({ req, res, url }) => {
    const lang = requestLang(req, url)
    const zh = lang === 'zh'
    setCookie(res, AUTH_AUDIENCE_COOKIE, 'client', { secure: secureCookies, maxAge: 600 })
    const redirectUri = url.searchParams.get('redirect_uri') ?? ''
    if (url.searchParams.get('client_id') !== OAUTH_CLIENT_ID || !isLoopbackRedirect(redirectUri)) {
      // Never redirect to an unverified address: show the error here.
      sendHtml(res, 400, messagePage(lang, zh ? '无法开始登录' : 'This sign-in link is not valid', zh ? '请回到 DSMatrix，从客户端里点击登录。' : 'Go back to DSMatrix and sign in from there.', host()))
      return
    }
    if (url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256'
      || (url.searchParams.get('code_challenge') ?? '').length < 43) {
      sendHtml(res, 400, messagePage(lang, zh ? '无法开始登录' : 'This sign-in link is not valid', zh ? '这个客户端版本发起的登录请求不完整（缺少 PKCE），请更新 DSMatrix 后重试。' : 'This client sent an incomplete request (PKCE is missing). Update DSMatrix and try again.', host()))
      return
    }
    const flow = await auth.startFlow('client', { redirect: redirectUri, state: url.searchParams.get('state') ?? '', challenge: url.searchParams.get('code_challenge') ?? '' })
    setCookie(res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
    const tenant = await store.tenant()
    const passwordMode = passwordLoginModeOf(tenant)
    const passwordLogin = passwordMode === 'all'
    const methods = auth.signInMethods(passwordMode, 'client')
    // One real provider and no local password / development login: go straight to it.
    if (methods.length === 1 && methods[0] !== undefined && methods[0].id !== 'dev' && methods[0].id !== 'password') { redirect(res, await auth.redirectTo(methods[0].id, flow)); return }
    const branding = tenantBranding(tenant)
    sendHtml(res, 200, signInPage({ organization: tenant.name, ...branding !== undefined && { branding }, flowId: flow.id, methods, devLogin: config.devLogin, passwordLogin, audience: 'client', lang, host: host() }))
  })

  router.get('/v1/auth/start/:idp', async (ctx) => {
    const flowId = ctx.url.searchParams.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    redirect(ctx.res, await auth.redirectTo(ctx.params['idp'] ?? '', await auth.flow(flowId)))
  })

  function safeAppReturnTo(raw: string | null): string {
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

  function acceptsHtml(req: IncomingMessage): boolean {
    const accept = req.headers.accept
    return typeof accept === 'string' && accept.includes('text/html')
  }

  function signArtifactDownloadTicket(artifactId: string, userId: string, ttlMs = 120_000): { ticket: string; expiresAt: number } {
    const exp = Date.now() + ttlMs
    const secret = createHmac('sha256', config.secret).update('dsmatrix:artifact-download-ticket').digest('hex')
    const encoded = Buffer.from(JSON.stringify({ v: 1, kind: 'artifact', tenantId: store.tenantId, userId, artifactId, exp }), 'utf8').toString('base64url')
    const sig = createHmac('sha256', secret).update(encoded).digest('base64url')
    return { ticket: `${encoded}.${sig}`, expiresAt: exp }
  }

  function verifyArtifactDownloadTicket(token: string, expectedArtifactId: string, now = Date.now()): { userId: string } | undefined {
    const dot = token.indexOf('.')
    if (dot <= 0 || dot >= token.length - 1) return undefined
    const encoded = token.slice(0, dot)
    const sig = token.slice(dot + 1)
    const secret = createHmac('sha256', config.secret).update('dsmatrix:artifact-download-ticket').digest('hex')
    const expected = createHmac('sha256', secret).update(encoded).digest('base64url')
    if (!safeEqual(sig, expected)) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    } catch {
      return undefined
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const rec = parsed as Record<string, unknown>
    if (
      rec['v'] !== 1
      || rec['kind'] !== 'artifact'
      || rec['tenantId'] !== store.tenantId
      || rec['artifactId'] !== expectedArtifactId
      || typeof rec['userId'] !== 'string'
      || typeof rec['exp'] !== 'number'
      || rec['exp'] <= now
    ) {
      return undefined
    }
    return { userId: rec['userId'] }
  }

  async function finishLogin(ctx: Context, done: Awaited<ReturnType<Auth['callback']>>, options?: { closeBootstrap?: boolean }): Promise<void> {
    setCookie(ctx.res, AUTH_AUDIENCE_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    if ('errorCode' in done) {
      redirect(ctx.res, await auth.clientErrorRedirect(done.flow, done.errorCode))
      return
    }
    if (done.flow.kind === 'console') {
      const cookie = await auth.consoleSession(done.person, done.flow.id, options)
      setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
      redirect(ctx.res, '/console/')
      return
    }
    if (done.flow.kind === 'device') {
      const userCode = done.flow.client_state ?? ''
      const consumed = await db.run(
        'DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2',
        [store.tenantId, done.flow.id],
      )
      if (consumed !== 1) {
        throw new HttpError(400, 'login_expired', 'This sign-in link expired. Please try signing in again.')
      }
      const confirmFlow = await auth.startFlow('device', { redirect: done.person.id, state: userCode, challenge: 'confirm' })
      setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(confirmFlow.id), { secure: secureCookies, maxAge: 600 })
      const tenant = await store.tenant()
      const branding = tenantBranding(tenant)
      const lang = requestLang(ctx.req, ctx.url)
      sendHtml(ctx.res, 200, deviceConfirmPage({
        organization: tenant.name,
        ...(branding !== undefined ? { branding } : {}),
        userCode,
        userLabel: done.person.email ?? done.person.name,
        flowId: confirmFlow.id,
        lang,
        host: host(),
      }))
      return
    }
    if (done.flow.kind === 'web_app') {
      const { cookie } = await auth.webSession(done.person, done.flow.id)
      setCookie(ctx.res, WEB_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400, path: '/' })
      redirect(ctx.res, safeAppReturnTo(done.flow.client_redirect))
      return
    }
    redirect(ctx.res, await auth.issueCode(done.flow, done.person))
  }

  router.post('/v1/auth/device/decision', async (ctx) => {
    const form = await readForm(ctx.req)
    const flowId = form.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    const current = await auth.flow(flowId)
    if (current.kind !== 'device' || current.code_challenge !== 'confirm' || current.client_redirect === null || current.client_state === null) {
      throw new HttpError(400, 'login_state')
    }
    const person = await store.user(current.client_redirect)
    if (person === undefined || person.status !== 'active' || person.account_kind !== 'human') {
      throw new HttpError(403, 'user_disabled')
    }
    const approve = form.get('decision') === 'approve'
    await auth.completeDeviceCode(current.client_state, person, approve, current.id)
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    const lang = requestLang(ctx.req, ctx.url)
    const zh = lang === 'zh'
    sendHtml(ctx.res, 200, messagePage(
      lang,
      approve ? (zh ? '设备授权成功' : 'Device authorized') : (zh ? '已拒绝设备授权' : 'Device authorization denied'),
      approve
        ? (zh ? '终端已获授权，你可以关闭此页面并返回命令行继续操作。' : 'Your terminal device is now authorized. You may close this tab and return to the CLI.')
        : (zh ? '已拒绝该终端的登录请求。' : 'You denied the terminal sign-in request.'),
      host(),
    ))
  })

  router.post(API.deviceCode, async ({ req, res }) => {
    checkDeviceCodeRateLimit(req)
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    let clientId = ''
    if (contentType.includes('application/json')) {
      const body = await readJsonObject(req)
      clientId = typeof body['client_id'] === 'string' ? body['client_id'] : ''
    } else {
      const form = await readForm(req)
      clientId = form.get('client_id') ?? ''
    }
    sendJson(res, 200, await auth.startDeviceCode(clientId))
  })

  router.get(API.deviceVerify, async (ctx) => {
    const lang = requestLang(ctx.req, ctx.url)
    const tenant = await store.tenant()
    const branding = tenantBranding(tenant)
    const userCode = ctx.url.searchParams.get('user_code') ?? ''
    sendHtml(ctx.res, 200, deviceVerifyPage({
      organization: tenant.name,
      ...branding !== undefined && { branding },
      ...(userCode !== '' ? { userCode } : {}),
      lang,
      host: host(),
    }))
  })

  router.post(API.deviceVerify, async (ctx) => {
    checkDeviceCodeRateLimit(ctx.req)
    const lang = requestLang(ctx.req, ctx.url)
    const zh = lang === 'zh'
    const tenant = await store.tenant()
    const branding = tenantBranding(tenant)
    const form = await readForm(ctx.req)
    const rawCode = form.get('user_code') ?? ''
    const pending = await auth.lookupPendingDeviceCode(rawCode)
    if (pending === undefined) {
      sendHtml(ctx.res, 400, deviceVerifyPage({
        organization: tenant.name,
        ...branding !== undefined && { branding },
        userCode: rawCode,
        lang,
        host: host(),
        errorMessage: zh ? '授权码无效或已过期，请在终端重新生成' : 'Verification code is invalid or expired. Generate a new code in your terminal.',
      }))
      return
    }
    setCookie(ctx.res, AUTH_AUDIENCE_COOKIE, 'client', { secure: secureCookies, maxAge: 600 })
    const flow = await auth.startFlow('device', { redirect: '', state: pending.userCode, challenge: '' })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
    const passwordMode = passwordLoginModeOf(tenant)
    const passwordLogin = passwordMode === 'all'
    const methods = auth.signInMethods(passwordMode, 'client')
    if (methods.length === 1 && methods[0] !== undefined && methods[0].id !== 'dev' && methods[0].id !== 'password') {
      redirect(ctx.res, await auth.redirectTo(methods[0].id, flow))
      return
    }
    sendHtml(ctx.res, 200, signInPage({
      organization: tenant.name,
      ...branding !== undefined && { branding },
      flowId: flow.id,
      methods,
      devLogin: config.devLogin,
      passwordLogin,
      audience: 'device',
      lang,
      host: host(),
    }))
  })

  router.get('/v1/auth/web-login', async (ctx) => {
    const lang = requestLang(ctx.req, ctx.url)
    const returnTo = safeAppReturnTo(ctx.url.searchParams.get('returnTo'))
    const existing = await auth.authenticateWeb(cookies(ctx.req)[WEB_COOKIE], { touch: false })
    if (existing.status === 'ok') {
      redirect(ctx.res, returnTo)
      return
    }
    setCookie(ctx.res, AUTH_AUDIENCE_COOKIE, 'client', { secure: secureCookies, maxAge: 600 })
    const flow = await auth.startFlow('web_app', { redirect: returnTo, state: '', challenge: '' })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
    const tenant = await store.tenant()
    const branding = tenantBranding(tenant)
    const passwordMode = passwordLoginModeOf(tenant)
    const passwordLogin = passwordMode === 'all'
    const methods = auth.signInMethods(passwordMode, 'client')
    if (methods.length === 1 && methods[0] !== undefined && methods[0].id !== 'dev' && methods[0].id !== 'password') {
      redirect(ctx.res, await auth.redirectTo(methods[0].id, flow))
      return
    }
    sendHtml(ctx.res, 200, signInPage({
      organization: tenant.name,
      ...branding !== undefined && { branding },
      flowId: flow.id,
      methods,
      devLogin: config.devLogin,
      passwordLogin,
      audience: 'web_app',
      lang,
      host: host(),
    }))
  })

  router.post(API.webLogout, async (ctx) => {
    const cookie = cookies(ctx.req)[WEB_COOKIE]
    if (cookie !== undefined && cookie !== '') {
      const done = await auth.webLogout(cookie)
      if (done !== undefined) {
        webProxy.revokeSession(done.sessionId)
        await revisionNotifier.notify(`ws_rev_s:${done.sessionId}`)
      }
    }
    setCookie(ctx.res, WEB_COOKIE, '', { secure: secureCookies, maxAge: 0, path: '/' })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/v1/web/wake.css', ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(WORKSPACE_WAKE_CSS)
  })

  router.get('/v1/web/wake-poll.js', ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' })
    res.end(WORKSPACE_WAKE_POLL_SCRIPT)
  })

  router.post(API.webWorkspaceBootstrap, async (ctx) => {
    const body = await readJsonObject(ctx.req)
    const workspaceId = typeof body['workspaceId'] === 'string' ? body['workspaceId'].trim() : ''
    const bootstrapToken = typeof body['bootstrapToken'] === 'string' ? body['bootstrapToken'].trim() : ''
    const rawPublicKey = typeof body['publicKey'] === 'string' ? body['publicKey'].trim() : ''
    let parsedKey: KeyObject
    try {
      parsedKey = createPublicKey({ key: Buffer.from(rawPublicKey, 'base64'), format: 'der', type: 'spki' })
    } catch {
      throw new HttpError(400, 'invalid_key', 'Expected an Ed25519 SPKI DER public key encoded as base64.')
    }
    if (parsedKey.asymmetricKeyType !== 'ed25519') {
      throw new HttpError(400, 'invalid_key', 'Only Ed25519 device keys are accepted.')
    }
    const canonicalPublicKey = parsedKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const platform = String(body['platform'] ?? 'linux').slice(0, 40)
    const arch = String(body['arch'] ?? 'x64').slice(0, 40)
    const clientVersion = String(body['clientVersion'] ?? SERVER_VERSION).slice(0, 40)
    const hostname = `workspace-${workspaceId}`.slice(0, 200)
    const ws = await webWorkspaceStore.getWorkspace(workspaceId)
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const consumed = await auth.consumeWorkspaceBootstrapToken(bootstrapToken, workspaceId)
    if (consumed.person.id !== ws.user_id) {
      await auth.revokeSession(consumed.sessionId, 'workspace_forbidden')
      throw new HttpError(403, 'workspace_forbidden')
    }
    const now = Date.now()
    const deviceId = newId('dev')
    try {
      await retryTransaction(db, async (tx) => {
        await tx.run(
          "INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, client_version, status, created_at, last_seen_at, protocol, device_kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $9, $10, 'web_managed')",
          [deviceId, store.tenantId, consumed.person.id, canonicalPublicKey, platform, arch, hostname, clientVersion, now, PROTOCOL_VERSION],
        )
        await tx.run(
          'UPDATE sessions SET device_id = $1 WHERE tenant_id = $2 AND id = $3',
          [deviceId, store.tenantId, consumed.sessionId],
        )
        const boundWs = await tx.run(
          'UPDATE web_workspaces SET device_id = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND device_id IS NULL',
          [deviceId, now, store.tenantId, workspaceId],
        )
        if (boundWs !== 1) {
          throw new HttpError(409, 'workspace_already_bootstrapped', 'workspace already bound to an enrolled device')
        }
        await automationStore.bindQueuedRunsForWorkspace(tx, workspaceId, consumed.person.id, deviceId)
      })
    } catch (bootErr) {
      await auth.revokeSession(consumed.sessionId, 'bootstrap_failed').catch(() => undefined)
      throw bootErr
    }
    await store.audit({
      actorType: 'user',
      actorId: consumed.person.id,
      action: 'device.enrolled',
      target: deviceId,
      detail: { platform, hostname, deviceKind: 'web_managed', workspaceId },
    })
    sendJson(ctx.res, 200, {
      access_token: consumed.accessToken,
      token_type: 'Bearer',
      expires_in: consumed.expiresIn,
      refresh_token: consumed.refreshToken,
      deviceId,
      user: {
        id: consumed.person.id,
        name: consumed.person.name,
        ...(consumed.person.email !== null ? { email: consumed.person.email } : {}),
      },
      organization: {
        id: store.tenantId,
        name: (await store.tenant()).name,
      },
      keys: await store.publicKeys(),
    })
  })

  router.get('/v1/web/workspaces/:id/status', async (ctx) => {
    const sessionCheck = await auth.authenticateWeb(cookies(ctx.req)[WEB_COOKIE], { touch: true })
    if (sessionCheck.status !== 'ok') throw new HttpError(401, sessionCheck.code)
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    if (ws.user_id !== sessionCheck.person.id) throw new HttpError(403, 'workspace_forbidden')
    const wsKind: WebWorkspaceKind = ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    const pendingKind: WebWorkspaceKind | null = ws.pending_workspace_kind === 'virtual_desktop' || ws.pending_workspace_kind === 'web'
      ? ws.pending_workspace_kind
      : null
    const wakeError = ws.status !== 'running' ? webProxy.getLastWakeError(ws.id) : undefined
    sendJson(ctx.res, 200, {
      id: ws.id,
      status: wakeError !== undefined ? 'error' : ws.status,
      ...(wakeError !== undefined ? { error: wakeError } : {}),
      workspaceKind: wsKind,
      pendingWorkspaceKind: pendingKind,
      ready: ws.status === 'running' && pendingKind === null && ws.internal_endpoint !== null && ws.internal_endpoint !== '',
      appUrl: `${new URL(config.publicUrl).origin}/app/${encodeURIComponent(ws.id)}/`,
      updatedAt: new Date(Number(ws.updated_at)).toISOString(),
    })
  })

  // Each identity source returns here: `/v1/auth/<idp>/callback` is the address to register with it.
  router.get('/v1/auth/:idp/callback', async (ctx) => {
    assertFlowCookie(ctx, ctx.url.searchParams.get('state') ?? '')
    await finishLogin(ctx, await auth.callback(ctx.params['idp'] ?? '', ctx.url.searchParams))
  })
  router.post('/v1/auth/dev', async (ctx) => {
    const form = await readForm(ctx.req)
    await finishLogin(ctx, await auth.devLogin(form.get('flow') ?? '', str(form.get('email'), 'email')), { closeBootstrap: false })
  })

  router.post('/v1/auth/password', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    const form = await readForm(ctx.req)
    const flowId = form.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    const email = form.get('email') ?? ''
    const password = form.get('password') ?? ''
    let result: Awaited<ReturnType<Auth['passwordLogin']>>
    const ac = new AbortController()
    const onClose = (): void => { if (!ctx.res.writableEnded) ac.abort() }
    ctx.req.once('close', onClose)
    try {
      result = await auth.passwordLogin(flowId, email, password, ac.signal)
    } catch (error) {
      if (error instanceof PasswordQueueFullError) {
        throw new HttpError(503, 'password_auth_overloaded', 'Too many concurrent sign-in requests. Please try again shortly.')
      }
      throw error
    } finally {
      ctx.req.off('close', onClose)
    }
    const lang = requestLang(ctx.req, ctx.url)
    if (result.kind === 'retry') {
      const tenant = await store.tenant()
      const branding = tenantBranding(tenant)
      const passwordMode = passwordLoginModeOf(tenant)
      const passwordLogin = result.flow.kind === 'console' ? passwordMode !== 'off' : passwordMode === 'all'
      sendHtml(ctx.res, 401, signInPage({
        organization: tenant.name,
        ...branding !== undefined && { branding },
        flowId: result.flow.id,
        methods: auth.signInMethods(passwordMode, result.flow.kind === 'console' ? 'console' : 'client'),
        devLogin: config.devLogin,
        passwordLogin,
        audience: result.flow.kind,
        lang,
        host: host(),
        emailValue: result.email,
        errorMessage: passwordFormErrorText(lang, result.errorCode, result.lockedMinutes),
      }))
      return
    }
    if (result.kind === 'must_change_password') {
      const branding = tenantBranding(await store.tenant())
      sendHtml(ctx.res, 200, changePasswordPage({
        flowId: result.flow.id,
        email: result.person.email ?? email,
        ...branding !== undefined && { branding },
        lang,
        host: host(),
      }))
      return
    }
    if (result.kind === 'refused') {
      await finishLogin(ctx, { flow: result.flow, errorCode: result.errorCode })
      return
    }
    await finishLogin(ctx, { flow: result.flow, person: result.person })
  })

  router.post('/v1/auth/password/change', async (ctx) => {
    const form = await readForm(ctx.req)
    const flowId = form.get('flow') ?? ''
    assertFlowCookie(ctx, flowId)
    const newPassword = form.get('new_password') ?? ''
    const confirmPassword = form.get('confirm_password') ?? ''
    const result = await auth.completePasswordChange(flowId, newPassword, confirmPassword)
    if (result.kind === 'retry') {
      const lang = requestLang(ctx.req, ctx.url)
      const branding = tenantBranding(await store.tenant())
      sendHtml(ctx.res, 400, changePasswordPage({
        flowId: result.flow.id,
        email: result.person.email ?? '',
        ...branding !== undefined && { branding },
        lang,
        host: host(),
        errorMessage: passwordFormErrorText(lang, result.errorCode),
      }))
      return
    }
    await finishLogin(ctx, { flow: result.flow, person: result.person })
  })

  router.post(API.token, async ({ req, res }) => {
    sendJson(res, 200, await auth.token(await readForm(req)))
  })

  router.post(API.logout, async ({ req, res }) => {
    const loggedOut = await auth.logout((await readForm(req)).get('refresh_token') ?? '')
    if (loggedOut?.deviceId !== undefined && loggedOut.deviceId !== null && loggedOut.deviceId !== '') {
      await knowledgeStore.revokeDeviceToken(loggedOut.deviceId)
      await market.revokeSkillDeviceToken(loggedOut.deviceId)
    }
    sendJson(res, 200, { ok: true })
  })

  async function signedIn(ctx: Context): Promise<{ person: User; sessionId: string; deviceId: string | null; lastActiveAt: number | null }> {
    const found = await auth.authenticate(bearer(ctx.req))
    if (found.status === 'invalid') {
      if (found.code === 'device_revoked' || found.code === 'user_disabled') throw new HttpError(403, found.code)
      throw new HttpError(401, found.code)
    }
    if (found.person.status !== 'active') throw new HttpError(403, 'user_disabled')
    return { person: found.person, sessionId: found.sessionId, deviceId: found.deviceId, lastActiveAt: found.lastActiveAt }
  }

  /** Proofs already accepted, until they expire: each one is good for a single request. */
  const usedProofs = new Map<string, number>()
  const MAX_USED_PROOFS = 200_000
  const USED_PROOFS_PRUNE_MS = 10_000
  let lastProofPruneAt = 0
  function pruneUsedProofs(now: number, force = false): void {
    if (!force && now - lastProofPruneAt < USED_PROOFS_PRUNE_MS && usedProofs.size < MAX_USED_PROOFS) return
    lastProofPruneAt = now
    for (const [seen, until] of usedProofs) {
      if (until <= now) usedProofs.delete(seen)
    }
  }
  const usedProofsTimer = setInterval(() => pruneUsedProofs(Date.now(), true), USED_PROOFS_PRUNE_MS)
  usedProofsTimer.unref()
  let lastProofOverflowLogAt = 0

  const devicePublicKeys = new Map<string, { raw: string; key: KeyObject }>()
  const MAX_DEVICE_KEY_CACHE = 10_000
  const deviceLastSeen = new Map<string, { at: number; protocol: number }>()
  const MAX_DEVICE_LAST_SEEN = 50_000
  // `kick_oldest` device eviction orders by `last_seen_at`, so active devices share this 30s refresh granularity.
  const DEVICE_LAST_SEEN_THROTTLE_MS = 30_000

  function getDevicePublicKey(deviceId: string, rawKey: string): KeyObject {
    const cached = devicePublicKeys.get(deviceId)
    if (cached !== undefined && cached.raw === rawKey) return cached.key
    const key = createPublicKey({ key: Buffer.from(rawKey, 'base64'), format: 'der', type: 'spki' })
    if (devicePublicKeys.size >= MAX_DEVICE_KEY_CACHE && !devicePublicKeys.has(deviceId)) {
      const oldest = devicePublicKeys.keys().next().value
      if (oldest !== undefined) devicePublicKeys.delete(oldest)
    }
    devicePublicKeys.set(deviceId, { raw: rawKey, key })
    return key
  }

  /**
   * Bearer token plus a proof from the device key the server enrolled. The
   * proof signs the body too, so the body is read here and handed back parsed.
   */
  async function device(ctx: Context, options: { touchActivity?: boolean; maxBodyBytes?: number } = {}): Promise<{ person: User; deviceId: string; sessionId: string; body: unknown; protocol: number }> {
    const { person, sessionId, deviceId: sessionDeviceId, lastActiveAt } = await signedIn(ctx)
    const raw = ctx.method === 'GET' || ctx.method === 'HEAD' ? '' : await readText(ctx.req, options.maxBodyBytes ?? 1_000_000)
    const deviceId = String(ctx.req.headers[DEVICE_ID_HEADER] ?? '')
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER])
    const row = await db.get<{ user_id: string; public_key: string; status: string }>(
      'SELECT user_id, public_key, status FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
    if (row === undefined || row.user_id !== person.id) throw new HttpError(401, 'unknown_device')
    if (row.status === 'evicted') throw new HttpError(401, 'device_evicted', 'This device was signed out because the account signed in on another device.')
    if (row.status !== 'active') throw new HttpError(403, 'device_revoked')
    if (sessionDeviceId !== null && sessionDeviceId !== deviceId) throw new HttpError(401, 'session_device_mismatch')
    const key = getDevicePublicKey(deviceId, row.public_key)
    const proof = String(ctx.req.headers[DEVICE_PROOF_HEADER] ?? '')
    const now = Date.now()
    const verified = verifyDeviceProof(key, proof, ctx.method, ctx.url.pathname, now, raw)
    if (!verified.ok) {
      if (verified.reason === 'clock_skew') {
        throw new HttpError(401, 'clock_skew', 'Device clock differs from server time by more than 5 minutes.', { serverTime: now })
      }
      throw new HttpError(401, 'invalid_device_proof')
    }
    const proofParts = proof.split('.')
    const canonicalProof = proofParts.length === 3
      ? (proofParts[0] ?? '') + '.' + (proofParts[1] ?? '') + '.' + Buffer.from(proofParts[2] ?? '', 'base64').toString('base64')
      : proof
    const proofHash = createHash('sha256').update(canonicalProof).digest('base64url')
    pruneUsedProofs(now)
    if ((usedProofs.get(proofHash) ?? 0) > now) throw new HttpError(401, 'replayed_device_proof')
    if (usedProofs.size >= MAX_USED_PROOFS) {
      pruneUsedProofs(now, true)
      if (usedProofs.size >= MAX_USED_PROOFS) {
        if (now - lastProofOverflowLogAt >= 30_000) {
          lastProofOverflowLogAt = now
          console.warn('[server] usedProofs capacity reached (' + String(MAX_USED_PROOFS) + '); rejecting new device requests to preserve replay protection')
        }
        throw new HttpError(429, 'too_many_requests', 'Server replay-protection buffer is full; retry shortly.')
      }
    }
    const proofTs = Number(proof.split('.')[0])
    const validUntil = (Number.isFinite(proofTs) ? proofTs : now) + DEVICE_PROOF_WINDOW_MS + 5_000
    const insertedProof = await db.run(
      'INSERT INTO used_device_proofs (tenant_id, proof_hash, expires_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, proof_hash) DO NOTHING',
      [store.tenantId, proofHash, validUntil],
    )
    usedProofs.set(proofHash, validUntil)
    if (insertedProof === 0) throw new HttpError(401, 'replayed_device_proof')
    const seen = deviceLastSeen.get(deviceId)
    if (seen === undefined || seen.protocol !== protocol || now - seen.at >= DEVICE_LAST_SEEN_THROTTLE_MS) {
      await db.run('UPDATE devices SET last_seen_at = $1, protocol = $2 WHERE tenant_id = $3 AND id = $4', [now, protocol, store.tenantId, deviceId])
      if (deviceLastSeen.size >= MAX_DEVICE_LAST_SEEN && !deviceLastSeen.has(deviceId)) {
        const oldest = deviceLastSeen.keys().next().value
        if (oldest !== undefined) deviceLastSeen.delete(oldest)
      }
      deviceLastSeen.set(deviceId, { at: now, protocol })
    }
    if (sessionDeviceId === null) await auth.ensureSessionDevice(sessionId, deviceId)
    if (options.touchActivity === true) await auth.touchSession(sessionId, lastActiveAt, now)
    let body: unknown = {}
    if (raw !== '') {
      try { body = JSON.parse(raw) as unknown } catch { throw new HttpError(400, 'invalid_json') }
    }
    return { person, deviceId, sessionId, body, protocol }
  }

  /**
   * Same bearer + Ed25519 device proof verification as `device()`, but signs a caller-supplied
   * digest (e.g. `x-dsmatrix-content-sha256`) so binary upload streams can be piped without buffering.
   */
  async function deviceStream(
    ctx: Context,
    signedPayload: string,
    options: { touchActivity?: boolean } = {},
  ): Promise<{ person: User; deviceId: string; sessionId: string; protocol: number }> {
    const { person, sessionId, deviceId: sessionDeviceId, lastActiveAt } = await signedIn(ctx)
    const deviceId = String(ctx.req.headers[DEVICE_ID_HEADER] ?? '')
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER])
    const row = await db.get<{ user_id: string; public_key: string; status: string }>(
      'SELECT user_id, public_key, status FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, deviceId],
    )
    if (row === undefined || row.user_id !== person.id) throw new HttpError(401, 'unknown_device')
    if (row.status === 'evicted') throw new HttpError(401, 'device_evicted', 'This device was signed out because the account signed in on another device.')
    if (row.status !== 'active') throw new HttpError(403, 'device_revoked')
    if (sessionDeviceId !== null && sessionDeviceId !== deviceId) throw new HttpError(401, 'session_device_mismatch')
    const key = getDevicePublicKey(deviceId, row.public_key)
    const proof = String(ctx.req.headers[DEVICE_PROOF_HEADER] ?? '')
    const now = Date.now()
    const signedPath = ctx.url.pathname + ctx.url.search
    const verified = verifyDeviceProof(key, proof, ctx.method, signedPath, now, signedPayload)
    if (!verified.ok) {
      if (verified.reason === 'clock_skew') {
        throw new HttpError(401, 'clock_skew', 'Device clock differs from server time by more than 5 minutes.', { serverTime: now })
      }
      throw new HttpError(401, 'invalid_device_proof')
    }
    const proofParts = proof.split('.')
    const canonicalProof = proofParts.length === 3
      ? (proofParts[0] ?? '') + '.' + (proofParts[1] ?? '') + '.' + Buffer.from(proofParts[2] ?? '', 'base64').toString('base64')
      : proof
    const proofHash = createHash('sha256').update(canonicalProof).digest('base64url')
    pruneUsedProofs(now)
    if ((usedProofs.get(proofHash) ?? 0) > now) throw new HttpError(401, 'replayed_device_proof')
    if (usedProofs.size >= MAX_USED_PROOFS) {
      pruneUsedProofs(now, true)
      if (usedProofs.size >= MAX_USED_PROOFS) {
        if (now - lastProofOverflowLogAt >= 30_000) {
          lastProofOverflowLogAt = now
          console.warn('[server] usedProofs capacity reached (' + String(MAX_USED_PROOFS) + '); rejecting new device requests to preserve replay protection')
        }
        throw new HttpError(429, 'too_many_requests', 'Server replay-protection buffer is full; retry shortly.')
      }
    }
    const proofTs = Number(proof.split('.')[0])
    const validUntil = (Number.isFinite(proofTs) ? proofTs : now) + DEVICE_PROOF_WINDOW_MS + 5_000
    const insertedProof = await db.run(
      'INSERT INTO used_device_proofs (tenant_id, proof_hash, expires_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id, proof_hash) DO NOTHING',
      [store.tenantId, proofHash, validUntil],
    )
    usedProofs.set(proofHash, validUntil)
    if (insertedProof === 0) throw new HttpError(401, 'replayed_device_proof')
    if (sessionDeviceId === null) await auth.ensureSessionDevice(sessionId, deviceId)
    if (options.touchActivity === true) await auth.touchSession(sessionId, lastActiveAt, now)
    return { person, deviceId, sessionId, protocol }
  }

  /**
   * The enrollment for a person who joined from the client instead of being
   * enrolled by IT. Only a signed-in device gets it: the organisation's keys
   * and the fact that this machine belongs to it come after the person's own
   * sign-in. Never `allowPersonal` — that is IT's call for machines it manages,
   * and someone who joined can always leave again.
   */
  router.get(API.enrollment, async (ctx) => {
    const { person, deviceId } = await device(ctx)
    const tenant = await store.tenant()
    const enrollment: Enrollment = { schema: ENROLLMENT_SCHEMA, version: 1, server: new URL(config.publicUrl).origin, organization: { id: tenant.id, name: tenant.name }, keys: await store.publicKeys() }
    await store.audit({ actorType: 'device', actorId: person.id, action: 'device.joined', target: deviceId })
    sendJson(ctx.res, 200, enrollment)
  })

  router.post(API.devices, async (ctx) => {
    const { person, sessionId } = await signedIn(ctx)
    const body = await readJson(ctx.req) as Partial<EnrollRequest>
    const publicKey = str(body.publicKey, 'public_key', 1024)
    let canonicalPublicKey: string
    try {
      const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519')
      canonicalPublicKey = key.export({ type: 'spki', format: 'der' }).toString('base64')
    } catch {
      throw new HttpError(400, 'invalid_public_key')
    }
    const requestedDeviceId = typeof body.deviceId === 'string' && body.deviceId.trim() !== '' ? body.deviceId.trim() : undefined
    const rawDeviceKind = body.deviceKind
    let deviceKind: DeviceKind = 'desktop'
    if (rawDeviceKind !== undefined) {
      if (
        typeof rawDeviceKind !== 'string'
        || !(DEVICE_KINDS as readonly string[]).includes(rawDeviceKind)
        || rawDeviceKind === 'web_managed'
      ) {
        throw new HttpError(400, 'invalid_device_kind', 'deviceKind must be desktop, web_cli, or computer_node')
      }
      deviceKind = rawDeviceKind as DeviceKind
    }
    const platform = String(body.platform ?? '').slice(0, 40)
    const arch = String(body.arch ?? '').slice(0, 40)
    const hostname = String(body.hostname ?? '').slice(0, 200)
    const clientVersion = String(body.clientVersion ?? '').slice(0, 40)
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER])
    const now = Date.now()

    const outcome = await retryTransaction(db, async (tx) => {
      const sessionRow = await tx.get<{ id: string; device_id: string | null; revoked: number }>(
        'SELECT id, device_id, revoked FROM sessions WHERE tenant_id = $1 AND id = $2',
        [store.tenantId, sessionId],
      )
      if (sessionRow === undefined || Number(sessionRow.revoked) !== 0) {
        throw new HttpError(401, 'unauthorized')
      }
      const tenantRow = await tx.get<{ max_devices_per_user: number; device_limit_policy: string }>(
        'SELECT max_devices_per_user, device_limit_policy FROM tenants WHERE id = $1',
        [store.tenantId],
      )
      const maxDevices = Math.max(0, Number(tenantRow?.max_devices_per_user ?? 1))
      const limitPolicy = tenantRow?.device_limit_policy === 'reject' ? 'reject' : 'kick_oldest'

      const allActiveUserDevices = await tx.all<{ id: string; public_key: string; device_kind: string; last_seen_at: number; created_at: number }>(
        "SELECT id, public_key, device_kind, last_seen_at, created_at FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY last_seen_at ASC, created_at ASC, id ASC",
        [store.tenantId, person.id],
      )
      const activeDesktopDevices = allActiveUserDevices.filter(item => item.device_kind === 'desktop' || item.device_kind === 'computer_node')
      const sameKindDevices = allActiveUserDevices.filter(item => item.device_kind === deviceKind)
      const existing = (requestedDeviceId !== undefined
        ? sameKindDevices.find(item => item.id === requestedDeviceId && item.public_key === canonicalPublicKey)
        : undefined) ?? sameKindDevices.find(item => item.public_key === canonicalPublicKey)

      if (existing !== undefined) {
        if (sessionRow.device_id !== null && sessionRow.device_id !== existing.id) {
          if (allActiveUserDevices.some(item => item.id === sessionRow.device_id)) {
            throw new HttpError(409, 'session_already_bound')
          }
        }
        await tx.run(
          'UPDATE devices SET platform = $1, arch = $2, hostname = $3, client_version = $4, last_seen_at = $5, protocol = $6 WHERE tenant_id = $7 AND id = $8',
          [platform, arch, hostname, clientVersion, now, protocol, store.tenantId, existing.id],
        )
        const priorSessions = await tx.all<{ id: string }>(
          'SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND id <> $3 AND revoked = 0',
          [store.tenantId, existing.id, sessionId],
        )
        await tx.run(
          'UPDATE sessions SET revoked = 1 WHERE tenant_id = $1 AND device_id = $2 AND id <> $3 AND revoked = 0',
          [store.tenantId, existing.id, sessionId],
        )
        for (const prior of priorSessions) {
          await tx.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, prior.id])
        }
        await tx.run('UPDATE sessions SET device_id = $1 WHERE tenant_id = $2 AND id = $3', [existing.id, store.tenantId, sessionId])
        return { kind: 'reused' as const, deviceId: existing.id }
      }

      if (sessionRow.device_id !== null && allActiveUserDevices.some(item => item.id === sessionRow.device_id)) {
        throw new HttpError(409, 'session_already_bound')
      }

      const evictedIds: string[] = []
      if ((deviceKind === 'desktop' || deviceKind === 'computer_node') && maxDevices > 0 && activeDesktopDevices.length >= maxDevices) {
        if (limitPolicy === 'reject') {
          return { kind: 'rejected' as const, maxDevices, activeCount: activeDesktopDevices.length }
        }
        const evictCount = activeDesktopDevices.length - maxDevices + 1
        for (const victim of activeDesktopDevices.slice(0, evictCount)) {
          await tx.run("UPDATE devices SET status = 'evicted' WHERE tenant_id = $1 AND id = $2 AND status = 'active'", [store.tenantId, victim.id])
          const victimSessions = await tx.all<{ id: string }>(
            'SELECT id FROM sessions WHERE tenant_id = $1 AND device_id = $2 AND revoked = 0',
            [store.tenantId, victim.id],
          )
          await tx.run(
            "UPDATE sessions SET revoked = 1, revoked_reason = 'device_evicted' WHERE tenant_id = $1 AND device_id = $2 AND revoked = 0",
            [store.tenantId, victim.id],
          )
          for (const vs of victimSessions) {
            await tx.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, vs.id])
          }
          evictedIds.push(victim.id)
        }
        const legacySessions = await tx.all<{ id: string }>(
          "SELECT id FROM sessions WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND device_id IS NULL AND id <> $3 AND revoked = 0",
          [store.tenantId, person.id, sessionId],
        )
        await tx.run(
          "UPDATE sessions SET revoked = 1, revoked_reason = 'device_evicted' WHERE tenant_id = $1 AND user_id = $2 AND kind = 'client' AND device_id IS NULL AND id <> $3 AND revoked = 0",
          [store.tenantId, person.id, sessionId],
        )
        for (const ls of legacySessions) {
          await tx.run('DELETE FROM access_tokens WHERE tenant_id = $1 AND session_id = $2', [store.tenantId, ls.id])
        }
      }

      const id = newId('dev')
      await tx.run(
        'INSERT INTO devices (id, tenant_id, user_id, public_key, platform, arch, hostname, client_version, status, created_at, last_seen_at, protocol, device_kind) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12)',
        [id, store.tenantId, person.id, canonicalPublicKey, platform, arch, hostname, clientVersion, 'active', now, protocol, deviceKind],
      )
      await tx.run('UPDATE sessions SET device_id = $1 WHERE tenant_id = $2 AND id = $3', [id, store.tenantId, sessionId])
      return { kind: 'enrolled' as const, deviceId: id, evictedIds, maxDevices }
    })

    if (outcome.kind === 'rejected') {
      await auth.revokeSession(sessionId, 'device_limit_reached')
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'device.enroll_refused',
        detail: { reason: 'device_limit_reached', maxDevices: outcome.maxDevices, activeDevices: outcome.activeCount, platform, hostname },
      })
      throw new HttpError(403, 'device_limit_reached', 'Maximum active device limit reached.', {
        maxDevices: outcome.maxDevices,
        activeDevices: outcome.activeCount,
      })
    }

    if (outcome.kind === 'enrolled') {
      for (const victimId of outcome.evictedIds) {
        await composer.revokeDeviceKey(victimId)
        await knowledgeStore.revokeDeviceToken(victimId)
        await market.revokeSkillDeviceToken(victimId)
        revisionNotifier.notify('device_evicted')
        await store.audit({
          actorType: 'system',
          actorId: person.id,
          action: 'device.evicted',
          target: victimId,
          detail: { replacedBy: outcome.deviceId, maxDevices: outcome.maxDevices },
        })
      }
      await store.audit({ actorType: 'user', actorId: person.id, action: 'device.enrolled', target: outcome.deviceId, detail: { platform, hostname } })
    }

    sendJson(ctx.res, 200, { deviceId: outcome.deviceId })
  })

  router.post(API.leaveDevice, async (ctx) => {
    const { person, deviceId } = await device(ctx)
    const devRow = await db.get<{ device_kind: string }>('SELECT device_kind FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
    if (devRow?.device_kind === 'web_managed') {
      throw new HttpError(403, 'web_managed_locked', 'Managed web workspaces cannot leave the organisation.')
    }
    await db.run("UPDATE devices SET status = 'left', last_seen_at = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'active'",
      [Date.now(), store.tenantId, deviceId])
    await composer.revokeDeviceKey(deviceId)
    await knowledgeStore.revokeDeviceToken(deviceId)
    await market.revokeSkillDeviceToken(deviceId)
    revisionNotifier.notify('device_left')
    await store.audit({ actorType: 'device', actorId: person.id, action: 'device.left', target: deviceId })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.account, async (ctx) => {
    const { person, deviceId } = await device(ctx, { touchActivity: true })
    const [tenant, layers, allProfiles, rows] = await Promise.all([
      store.tenant(),
      store.profilesFor(person),
      store.profiles({ includeArchived: true }),
      db.all<{ id: string; hostname: string; platform: string; arch: string; client_version: string; device_kind: string | null; created_at: number; last_seen_at: number }>(
        "SELECT id, hostname, platform, arch, client_version, device_kind, created_at, last_seen_at FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY last_seen_at DESC, created_at DESC",
        [store.tenantId, person.id],
      ),
    ])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const payload: ClientAccountOverview = {
      user: {
        id: person.id,
        name: person.name,
        ...person.email !== null && { email: person.email },
        hasPassword: person.has_password,
      },
      passwordLoginMode: passwordLoginModeOf(tenant),
      profiles: layers.map(layer => ({
        id: layer.id,
        name: profileNames.get(layer.id) ?? layer.id,
        version: layer.version,
      })),
      deviceLimit: {
        max: Math.max(0, Number(tenant.max_devices_per_user ?? 1)),
        policy: tenant.device_limit_policy === 'reject' ? 'reject' : 'kick_oldest',
      },
      currentDeviceId: deviceId,
      devices: rows.map(row => ({
        id: row.id,
        hostname: row.hostname ?? '',
        platform: row.platform ?? '',
        arch: row.arch ?? '',
        clientVersion: row.client_version ?? '',
        ...(row.device_kind !== null ? { deviceKind: row.device_kind as DeviceKind } : {}),
        createdAt: new Date(Number(row.created_at)).toISOString(),
        lastSeenAt: new Date(Number(row.last_seen_at)).toISOString(),
        current: row.id === deviceId,
      })),
    }
    sendJson(ctx.res, 200, payload)
  })

  router.post(API.devices + '/:id/revoke', async (ctx) => {
    const { person, deviceId } = await device(ctx, { touchActivity: true })
    const targetId = ctx.params['id'] ?? ''
    if (targetId === '' || targetId === deviceId) {
      throw new HttpError(400, 'cannot_revoke_current_device')
    }
    const targetRow = await db.get<{ device_kind: string | null }>(
      "SELECT device_kind FROM devices WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'active'",
      [store.tenantId, targetId, person.id],
    )
    if (targetRow === undefined) throw new HttpError(404, 'device_not_found')
    if (targetRow.device_kind === 'web_managed') {
      throw new HttpError(403, 'web_managed_locked', 'Managed web workspaces cannot be revoked from self-service settings.')
    }
    const updated = await db.run(
      "UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2 AND user_id = $3 AND status = 'active'",
      [store.tenantId, targetId, person.id],
    )
    if (updated === 0) throw new HttpError(404, 'device_not_found')
    await auth.revokeDeviceSessions(targetId, 'device_revoked')
    await composer.revokeDeviceKey(targetId)
    await knowledgeStore.revokeDeviceToken(targetId)
    await market.revokeSkillDeviceToken(targetId)
    revisionNotifier.notify('device_revoked')
    await store.audit({ actorType: 'user', actorId: person.id, action: 'device.self_revoked', target: targetId, detail: { fromDevice: deviceId } })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.desiredState, async (ctx) => {
    const { person, deviceId, protocol } = await device(ctx)
    const { signed, fingerprint } = await composer.signedFor(person, deviceId, composeCapabilities(protocol))
    const served = await db.get<{ served_fingerprint: string | null }>('SELECT served_fingerprint FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
    // Record only a snapshot at least as new as what this device already has.
    // Same revision may still refresh the fingerprint (content/key can change).
    const recorded = await db.run(
      'UPDATE devices SET served_revision = $1, served_fingerprint = $2 WHERE tenant_id = $3 AND id = $4 AND (served_revision IS NULL OR served_revision <= $5)',
      [signed.payload.revision, fingerprint, store.tenantId, deviceId, signed.payload.revision])
    // Audited when the device is given something new, not on every fetch.
    if (recorded > 0 && served?.served_fingerprint !== fingerprint) {
      await store.audit({ actorType: 'device', actorId: person.id, action: 'desired-state.served', target: deviceId, detail: { revision: signed.payload.revision } })
    }
    await sendJsonCompressed(ctx.req, ctx.res, 200, signed)
  })

  /**
   * Long poll, so a change in the console reaches online devices within
   * seconds instead of at the next five-minute check. A device is woken when
   * what it should hold differs from what it was last given — a change for
   * someone else moves the revision but wakes nobody else. One query every two
   * seconds keeps it correct with several server instances behind one address.
   * Recompute the fingerprint when the revision, market token bucket or
   * device key changes. The last two can change without a revision bump.
   */
  router.get(API.watch, async (ctx) => {
    const { person, deviceId, sessionId, protocol } = await device(ctx)
    if (ctx.res.closed || ctx.res.destroyed) return
    const existingSupersede = activeWatchByDevice.get(deviceId)
    if (existingSupersede !== undefined) existingSupersede()
    if (activeWatchCount >= maxWatchConcurrent) {
      const retryAfter = 3 + Math.floor(Math.random() * 6)
      ctx.res.setHeader('retry-after', String(retryAfter))
      sendJson(ctx.res, 503, { error: 'watch_capacity_reached' })
      return
    }
    activeWatchCount += 1
    let slotReleased = false
    const releaseSlot = (): void => {
      if (slotReleased) return
      slotReleased = true
      activeWatchCount = Math.max(0, activeWatchCount - 1)
    }
    const deadline = Date.now() + 50_000
    let closed = false
    let superseded = false
    let wakeSleep: (() => void) | undefined
    let lastRevision = 0
    const cancelWatch = (isSupersede = false): void => {
      if (isSupersede) {
        superseded = true
        releaseSlot()
      }
      closed = true
      wakeSleep?.()
    }
    const supersedeWatch = (): void => {
      cancelWatch(true)
      if (!ctx.res.headersSent && !ctx.res.destroyed && !ctx.res.writableEnded) {
        try { sendJson(ctx.res, 200, { revision: lastRevision, changed: false } satisfies WatchResponse) } catch { /* socket already closed */ }
      }
    }
    const onClose = (): void => {
      cancelWatch(false)
    }
    activeWatchByDevice.set(deviceId, supersedeWatch)
    const unsubscribeRevision = revisionNotifier.subscribe(() => {
      wakeSleep?.()
    })
    const sleepWithWake = (ms: number): Promise<void> => new Promise<void>((resolve) => {
      if (closed || shuttingDown || ms <= 0) { resolve(); return }
      let done = false
      const wake = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        wakeSleep = undefined
        activeWatchWakers.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      wakeSleep = wake
      activeWatchWakers.add(wake)
    })
    let previous: {
      revision: number
      kbRevision: number
      marketBucket: number
      deviceKind: string | null
      remoteDispatchEnabled: number
      keyCreatedAt: number | null
      kbTokenHash: string | null
      skillTokenHash: string | null
      fingerprint: string | undefined
    } | undefined
    const trackKb = protocol >= 9
    ctx.res.on('close', onClose)
    try {
      for (;;) {
        if (closed) return
        if (shuttingDown) { if (!ctx.res.headersSent) sendJson(ctx.res, 503, { error: 'shutting_down' }); return }
        const row = await db.get<{
          revision: number
          kb_revision: number
          idle_timeout_enabled: number
          idle_timeout_minutes: number
          device_status: string | null
          device_kind: string | null
          remote_dispatch_enabled: number | null
          served_fingerprint: string | null
          person_status: string | null
          key_created_at: number | null
          key_expires_at: number | null
          kb_token_hash: string | null
          kb_token_created_at: number | null
          kb_token_expires_at: number | null
          skill_token_hash: string | null
          skill_token_created_at: number | null
          skill_token_expires_at: number | null
          session_revoked: number | null
          session_expires_at: number | null
          session_created_at: number | null
          session_last_active_at: number | null
        }>(
          `SELECT t.config_revision AS revision, t.kb_revision AS kb_revision, t.idle_timeout_enabled, t.idle_timeout_minutes,
            d.status AS device_status, d.device_kind AS device_kind, d.remote_dispatch_enabled AS remote_dispatch_enabled, d.served_fingerprint,
            u.status AS person_status, k.created_at AS key_created_at, k.expires_at AS key_expires_at,
            kt.token_hash AS kb_token_hash, kt.created_at AS kb_token_created_at, kt.expires_at AS kb_token_expires_at,
            st.token_hash AS skill_token_hash, st.created_at AS skill_token_created_at, st.expires_at AS skill_token_expires_at,
            s.revoked AS session_revoked, s.expires_at AS session_expires_at,
            s.created_at AS session_created_at, s.last_active_at AS session_last_active_at
          FROM tenants t
          LEFT JOIN devices d ON d.id = $2 AND d.tenant_id = t.id
          LEFT JOIN users u ON u.id = $3 AND u.tenant_id = t.id
          LEFT JOIN device_keys k ON k.tenant_id = t.id AND k.device_id = d.id AND k.gateway = $4
          LEFT JOIN kb_device_tokens kt ON kt.tenant_id = t.id AND kt.device_id = d.id
          LEFT JOIN skill_device_tokens st ON st.tenant_id = t.id AND st.device_id = d.id
          LEFT JOIN sessions s ON s.id = $5 AND s.tenant_id = t.id
          WHERE t.id = $1`,
          [store.tenantId, deviceId, person.id, config.gateway.kind, sessionId])
        if (closed) return
        const revision = row?.revision ?? 0
        lastRevision = revision
        const kbRevision = trackKb ? Number(row?.kb_revision ?? 0) : 0
        const now = Date.now()
        const idleEnabled = Number(row?.idle_timeout_enabled ?? 0) !== 0
        const idleTimeoutMs = Math.max(15, Number(row?.idle_timeout_minutes ?? 120) || 120) * 60_000
        const sessionIdleExpired = idleEnabled
          && row?.session_created_at !== null && row?.session_created_at !== undefined
          && now - Number(row.session_last_active_at ?? row.session_created_at) > idleTimeoutMs
        const sessionValid = row?.session_revoked !== null && row?.session_revoked !== undefined
          && Number(row.session_revoked) === 0
          && Number(row.session_expires_at ?? 0) >= now
          && !sessionIdleExpired
        if (sessionIdleExpired && Number(row?.session_revoked ?? 1) === 0) {
          await auth.checkClientSessionIdle(sessionId, now)
        }
        let changed = true
        if (row?.device_status === 'active' && row.person_status === 'active' && sessionValid) {
          const marketBucket = market.tokenBucket()
          const keyFresh = row.key_created_at !== null
            && (row.key_expires_at === null || Number(row.key_expires_at) - now > GATEWAY_KEY_RENEW_BEFORE_MS)
          const kbTokenFresh = trackKb
            && row.kb_token_hash !== null
            && row.kb_token_created_at !== null
            && row.kb_token_expires_at !== null
            && Number(row.kb_token_expires_at) - now > KB_DEVICE_TOKEN_RENEW_BEFORE_MS
          const skillTokenFresh = row.skill_token_hash !== null
            && row.skill_token_created_at !== null
            && row.skill_token_expires_at !== null
            && Number(row.skill_token_expires_at) - now > SKILL_DEVICE_TOKEN_RENEW_BEFORE_MS
          const keyCreatedAt = keyFresh ? row.key_created_at : null
          const kbTokenHash = kbTokenFresh ? row.kb_token_hash : null
          const skillTokenHash = skillTokenFresh ? row.skill_token_hash : null
          const deviceKind = row.device_kind ?? null
          const remoteDispatchEnabled = Number(row.remote_dispatch_enabled ?? 0)
          if (
            previous === undefined
            || previous.revision !== revision
            || previous.kbRevision !== kbRevision
            || previous.marketBucket !== marketBucket
            || previous.deviceKind !== deviceKind
            || previous.remoteDispatchEnabled !== remoteDispatchEnabled
            || previous.keyCreatedAt !== keyCreatedAt
            || previous.kbTokenHash !== kbTokenHash
            || previous.skillTokenHash !== skillTokenHash
          ) {
            const revisionChanged = previous !== undefined && (previous.revision !== revision || previous.kbRevision !== kbRevision)
            if (revisionChanged) {
              store.invalidateTenantCacheIfStale(revision, kbRevision)
            }
            const expected = await composer.expected([{
              id: deviceId,
              user_id: person.id,
              protocol,
              device_kind: deviceKind,
              remote_dispatch_enabled: remoteDispatchEnabled,
              prefetched: {
                ...(!revisionChanged ? { person } : {}),
                keyCreatedAt,
                keyExpiresAt: keyFresh ? row.key_expires_at : null,
                kbToken: kbTokenFresh && kbTokenHash !== null && row.kb_token_created_at !== null
                  ? { created_at: row.kb_token_created_at, token_hash: kbTokenHash, expires_at: row.kb_token_expires_at }
                  : undefined,
                skillToken: skillTokenFresh && skillTokenHash !== null && row.skill_token_created_at !== null
                  ? { created_at: row.skill_token_created_at, token_hash: skillTokenHash, expires_at: row.skill_token_expires_at }
                  : undefined,
              },
            }])
            previous = { revision, kbRevision, marketBucket, deviceKind, remoteDispatchEnabled, keyCreatedAt, kbTokenHash, skillTokenHash, fingerprint: expected.get(deviceId) }
          }
          changed = previous.fingerprint !== row.served_fingerprint
        }
        if (changed || closed || Date.now() >= deadline) {
          if (!superseded && !closed && !ctx.res.headersSent && !ctx.res.destroyed) {
            sendJson(ctx.res, 200, { revision, changed } satisfies WatchResponse)
          }
          return
        }
        const remaining = deadline - Date.now()
        const jitter = Math.floor(Math.random() * Math.max(50, Math.floor(watchPollIntervalMs * 0.5)))
        const pollDelay = Math.min(Math.max(0, remaining), watchPollIntervalMs + jitter)
        await sleepWithWake(pollDelay)
      }
    } finally {
      ctx.res.off('close', onClose)
      unsubscribeRevision()
      if (activeWatchByDevice.get(deviceId) === supersedeWatch) activeWatchByDevice.delete(deviceId)
      releaseSlot()
      wakeSleep?.()
    }
  })

  router.post(API.activity, async (ctx) => {
    await device(ctx, { touchActivity: true })
    const tenant = await store.tenant()
    sendJson(ctx.res, 200, {
      ok: true,
      idleTimeoutEnabled: tenant.idle_timeout_enabled !== 0,
      idleTimeoutMinutes: tenant.idle_timeout_minutes,
    })
  })

  router.post(API.changePassword, async (ctx) => {
    const { person, deviceId, sessionId, body: payload } = await device(ctx, { touchActivity: true })
    const body = payload as { currentPassword?: unknown; newPassword?: unknown }
    if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string') {
      throw new HttpError(400, 'invalid_password_payload')
    }
    const revokedDevices = await auth.changeOwnPassword(person.id, body.currentPassword, body.newPassword, sessionId)
    for (const revokedDeviceId of revokedDevices) {
      await composer.revokeDeviceKey(revokedDeviceId)
      await knowledgeStore.revokeDeviceToken(revokedDeviceId)
      await market.revokeSkillDeviceToken(revokedDeviceId)
    }
    await knowledgeStore.revokeOtherUserTokens(person.id, deviceId)
    await market.revokeOtherUserSkillTokens(person.id, deviceId)
    if (revokedDevices.length > 0) revisionNotifier.notify('password_changed')
    sendJson(ctx.res, 200, { ok: true })
  })

  function sanitizeAgentRuntimeReport(raw: unknown): DeviceAgentRuntimeReport | undefined {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const obj = raw as Record<string, unknown>
    const pythonKind = obj['pythonKind']
    if (pythonKind !== 'bundled' && pythonKind !== 'local' && pythonKind !== 'placeholder'
      && pythonKind !== 'installing' && pythonKind !== 'missing' && pythonKind !== 'unsupported') {
      return undefined
    }
    const mode = obj['mode'] === 'local-first' ? 'local-first' : obj['mode'] === 'bundled' ? 'bundled' : undefined
    if (mode === undefined) return undefined
    const integrity = obj['integrity']
    if (integrity !== 'ok' && integrity !== 'checking' && integrity !== 'corrupted' && integrity !== 'none') {
      return undefined
    }
    const str = (key: string, maxLen: number): string | undefined => {
      const v = obj[key]
      return typeof v === 'string' && v !== '' ? v.slice(0, maxLen) : undefined
    }
    const trust = obj['trust'] === 'official-signed' || obj['trust'] === 'org-pinned' ? obj['trust'] : undefined
    const officeLibraries = obj['officeLibraries'] === 'ready' || obj['officeLibraries'] === 'unavailable' || obj['officeLibraries'] === 'unknown'
      ? obj['officeLibraries']
      : undefined
    const pythonVersion = str('pythonVersion', 32)
    const installedVersion = str('installedVersion', 40)
    const bundledVersion = str('bundledVersion', 40)
    const corruptReason = str('corruptReason', 240)
    return {
      pythonKind,
      ...pythonVersion !== undefined && { pythonVersion },
      ...installedVersion !== undefined && { installedVersion },
      ...bundledVersion !== undefined && { bundledVersion },
      mode,
      ...trust !== undefined && { trust },
      integrity,
      ...corruptReason !== undefined && { corruptReason },
      ...officeLibraries !== undefined && { officeLibraries },
      ...obj['belowMinAllowed'] === true && { belowMinAllowed: true },
      ...obj['hardened'] === true && { hardened: true },
    }
  }

  router.post(API.status, async (ctx) => {
    const { person, deviceId, body } = await device(ctx)
    const report = body as Partial<StatusReport>
    const result = report.result === 'applied' || report.result === 'partial' || report.result === 'failed' ? report.result : 'failed'
    const problems = Array.isArray(report.problems) ? report.problems.filter((item): item is string => typeof item === 'string').map(item => item.slice(0, 500)).slice(0, 20) : []
    const revision = typeof report.revision === 'number' && Number.isSafeInteger(report.revision) && report.revision >= 0 ? report.revision : null
    const agentRuntime = sanitizeAgentRuntimeReport(report.agentRuntime)
    const agentRuntimeJson = agentRuntime !== undefined ? JSON.stringify(agentRuntime) : null
    const outcome = await retryTransaction(db, async (tx) => {
      const before = await tx.get<{ served_revision: number | null; served_fingerprint: string | null; applied_fingerprint: string | null; applied_result: string | null; applied_revision: number | null; agent_runtime: string | null }>(
        'SELECT served_revision, served_fingerprint, applied_fingerprint, applied_result, applied_revision, agent_runtime FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, deviceId])
      if (before === undefined) return { shouldAudit: false, runtimeCorrupted: false }
      // A newer document can already be in flight. Compare to the last
      // applied revision so intermediate reports still record progress.
      if (before.applied_revision !== null && (revision === null || revision < before.applied_revision)) {
        return { shouldAudit: false, runtimeCorrupted: false }
      }
      // A fingerprint only describes the revision it was recorded for.
      const applied = revision !== null && revision === before.served_revision
        ? before.served_fingerprint
        : revision === before.applied_revision ? before.applied_fingerprint : null
      await tx.run("UPDATE devices SET applied_revision = $1, applied_result = $2, applied_problems = $3, applied_at = $4, client_version = $5, dsh_version = $6, mode = 'organization', applied_fingerprint = $7, agent_runtime = COALESCE($8, agent_runtime) WHERE tenant_id = $9 AND id = $10", [
        revision, result, JSON.stringify(problems), Date.now(),
        String(report.clientVersion ?? '').slice(0, 40), String(report.dshVersion ?? '').slice(0, 40), applied, agentRuntimeJson, store.tenantId, deviceId,
      ])
      const prevRuntime = typeof before.agent_runtime === 'string'
        ? (() => { try { return JSON.parse(before.agent_runtime) as Partial<DeviceAgentRuntimeReport> } catch { return undefined } })()
        : undefined
      const runtimeCorrupted = agentRuntime?.integrity === 'corrupted' && prevRuntime?.integrity !== 'corrupted'
      return {
        shouldAudit: applied !== before.applied_fingerprint || result !== before.applied_result || result !== 'applied',
        runtimeCorrupted,
      }
    })
    // Audited when the outcome changes, not on every report.
    if (outcome.shouldAudit) {
      await store.audit({ actorType: 'device', actorId: person.id, action: 'desired-state.' + result, target: deviceId, detail: { revision, problems: problems.length } })
    }
    if (outcome.runtimeCorrupted && agentRuntime !== undefined) {
      await store.audit({
        actorType: 'device',
        actorId: person.id,
        action: 'agent-runtime.corrupted',
        target: deviceId,
        detail: {
          ...agentRuntime.corruptReason !== undefined && { reason: agentRuntime.corruptReason },
          ...agentRuntime.hardened === true && { hardened: true },
        },
      })
    }
    sendJson(ctx.res, 200, { ok: true })
  })

  function sanitizeClientAuditDetail(raw: unknown): Record<string, string | number | boolean> | undefined {
    if (raw === undefined) return undefined
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail must be a plain object.')
    }
    const proto = Object.getPrototypeOf(raw)
    if (proto !== Object.prototype && proto !== null) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail must be a plain object.')
    }
    const entries = Object.entries(raw as Record<string, unknown>)
    if (entries.length > 16) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail cannot exceed 16 keys.')
    }
    const clean: Record<string, string | number | boolean> = {}
    for (const [k, v] of entries) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail contains forbidden key.')
      }
      if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        clean[k] = v
      } else {
        throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail values must be scalar string, number, or boolean.')
      }
    }
    if (Buffer.byteLength(JSON.stringify(clean), 'utf8') > 2048) {
      throw new HttpError(400, 'invalid_audit_detail', 'Audit event detail exceeds 2048 bytes.')
    }
    return clean
  }

  router.post(API.audit, async (ctx) => {
    const { person, deviceId, body } = await device(ctx)
    const batch = body as Partial<AuditBatch>
    const events = Array.isArray(batch.events) ? batch.events.slice(0, 500) : []
    const toWrite: Parameters<Store['audit']>[0][] = []
    let switchedPersonal = false
    for (const event of events) {
      if (typeof event.action !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(event.action)) continue
      if (event.action === 'mode.personal') switchedPersonal = true
      const detail = sanitizeClientAuditDetail(event.detail)
      const at = Date.parse(String(event.at))
      toWrite.push({
        actorType: 'user', actorId: person.id, action: 'client.' + event.action, source: 'client', target: typeof event.target === 'string' ? event.target.slice(0, 200) : deviceId,
        ...Number.isFinite(at) && { at },
        ...detail !== undefined && { detail },
      })
    }
    if (switchedPersonal) {
      await db.run("UPDATE devices SET mode = 'personal' WHERE tenant_id = $1 AND id = $2", [store.tenantId, deviceId])
    }
    await store.auditBatch(toWrite)
    sendJson(ctx.res, 200, { accepted: events.length })
  })

  // ---------- console sign-in ----------

  async function hasActiveAdmin(): Promise<boolean> {
    const row = await db.get<{ found: number }>(
      "SELECT 1 AS found FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' LIMIT 1",
      [store.tenantId])
    return row !== undefined
  }

  async function activeAdminCount(): Promise<number> {
    const row = await db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active'",
      [store.tenantId])
    return Number(row?.n ?? 0)
  }

  async function activeRoleCount(role: Role): Promise<number> {
    const row = await db.get<{ n: number | string }>(
      "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role = $2 AND status = 'active'",
      [store.tenantId, role])
    return Number(row?.n ?? 0)
  }

  async function assertAdminChangeAllowed(actorId: string, target: User, nextRole: Role, nextStatus: 'active' | 'disabled'): Promise<void> {
    const tenant = await store.tenant()
    const three = tenant.three_admin_mode !== 0
    if (three && nextRole === 'admin' && target.role !== 'admin') {
      throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
    }
    if (target.id === actorId) {
      if (nextStatus === 'disabled') throw new HttpError(409, 'cannot_disable_self', 'You cannot disable your own account.')
      if (isFullOrSplitAdminRole(target.role) && nextRole !== target.role) {
        throw new HttpError(409, 'cannot_demote_self', 'You cannot remove your own administrator role.')
      }
    }
    if (three && target.status === 'active' && (nextRole !== target.role || nextStatus !== 'active')) {
      if (target.role === 'sysadmin' && await activeRoleCount('sysadmin') <= 1) {
        throw new HttpError(409, 'last_sysadmin', 'At least one active system administrator must remain.')
      }
      if (target.role === 'secadmin' && await activeRoleCount('secadmin') <= 1) {
        throw new HttpError(409, 'last_secadmin', 'At least one active security administrator must remain.')
      }
      if (target.role === 'auditor' && await activeRoleCount('auditor') <= 1) {
        throw new HttpError(409, 'last_auditor', 'At least one active auditor must remain.')
      }
    }
    if (isFullOrSplitAdminRole(target.role) && target.status === 'active' && (!isFullOrSplitAdminRole(nextRole) || nextStatus !== 'active')) {
      if (await activeAdminCount() <= 1) throw new HttpError(409, 'last_admin', 'At least one active administrator must remain.')
      await assertFormalLoginRemains({
        directory: activeDirectoryConfig(),
        oidc: activeOidcConfig(),
        passwordLoginMode: passwordLoginModeOf(tenant),
        excludingPasswordAdminId: target.id,
        excludingVerifiedAdminId: target.id,
      })
    }
  }

  router.get('/admin/login', async ({ req, res, url }) => {
    const lang = requestLang(req, url)
    setCookie(res, AUTH_AUDIENCE_COOKIE, 'console', { secure: secureCookies, maxAge: 600 })
    const flow = await auth.startFlow('console')
    setCookie(res, AUTH_FLOW_COOKIE, sha256(flow.id), { secure: secureCookies, maxAge: 600 })
    const tenant = await store.tenant()
    const passwordMode = passwordLoginModeOf(tenant)
    const passwordLogin = passwordMode !== 'off'
    const methods = auth.signInMethods(passwordMode, 'console')
    const requestedIdp = url.searchParams.get('idp') ?? ''
    if (requestedIdp !== '' && requestedIdp !== 'dev' && requestedIdp !== 'password' && methods.some(method => method.id === requestedIdp)) {
      redirect(res, await auth.redirectTo(requestedIdp, flow))
      return
    }
    if (requestedIdp === '' && methods.length === 1 && methods[0] !== undefined && methods[0].id !== 'dev' && methods[0].id !== 'password') {
      redirect(res, await auth.redirectTo(methods[0].id, flow))
      return
    }
    const preferredMethod = requestedIdp === 'password' || requestedIdp === 'dev' ? requestedIdp : undefined
    const branding = tenantBranding(tenant)
    sendHtml(res, 200, signInPage({ organization: tenant.name, ...branding !== undefined && { branding }, flowId: flow.id, methods, devLogin: config.devLogin, passwordLogin, audience: 'console', lang, host: host(), ...preferredMethod !== undefined && { preferredMethod } }))
  })

  interface AdminCapabilities {
    consoleScope: 'full' | 'kb_manager'
    threeAdminMode: boolean
    canManageSystem: boolean
    canManageSecurity: boolean
    canManageKbGlobal: boolean
    canCreateKbSpace: boolean
    canViewAudit: boolean
    managedSpaceIds: string[]
    kbCrossDeptAllowed: boolean
  }

  interface Admin {
    id: string
    name: string
    role: Role | 'bootstrap'
    sessionId?: string
    hasPassword?: boolean
    person?: User
  }

  function computeCapabilities(me: Admin, tenant: TenantRecord, managedIds: readonly string[]): AdminCapabilities {
    const three = tenant.three_admin_mode !== 0
    const crossDept = tenant.kb_space_manager_cross_dept !== 0
    if (me.role === 'bootstrap') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: true,
        canManageSecurity: true,
        canManageKbGlobal: true,
        canCreateKbSpace: true,
        canViewAudit: true,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'admin') {
      const allowed = !three
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: allowed,
        canManageSecurity: allowed,
        canManageKbGlobal: allowed,
        canCreateKbSpace: allowed,
        canViewAudit: allowed,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'sysadmin') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: true,
        canManageSecurity: false,
        canManageKbGlobal: true,
        canCreateKbSpace: true,
        canViewAudit: !three,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'secadmin') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: false,
        canManageSecurity: true,
        canManageKbGlobal: false,
        canCreateKbSpace: false,
        canViewAudit: !three,
        managedSpaceIds: [],
        kbCrossDeptAllowed: true,
      }
    }
    if (me.role === 'auditor') {
      return {
        consoleScope: 'full',
        threeAdminMode: three,
        canManageSystem: false,
        canManageSecurity: false,
        canManageKbGlobal: false,
        canCreateKbSpace: false,
        canViewAudit: true,
        managedSpaceIds: [...managedIds],
        kbCrossDeptAllowed: false,
      }
    }
    return {
      consoleScope: 'kb_manager',
      threeAdminMode: three,
      canManageSystem: false,
      canManageSecurity: false,
      canManageKbGlobal: false,
      canCreateKbSpace: me.person?.can_create_kb_space === true,
      canViewAudit: false,
      managedSpaceIds: [...managedIds],
      kbCrossDeptAllowed: crossDept,
    }
  }

  async function adminWithCaps(ctx: Context): Promise<{ me: Admin; caps: AdminCapabilities; tenant: TenantRecord }> {
    const { admin: current, errorCode } = await optionalAdmin(ctx, true)
    if (current === undefined) throw new HttpError(401, errorCode ?? 'unauthorized')
    const [tenant, managedSet] = await Promise.all([
      store.tenant(),
      current.person !== undefined ? knowledgeStore.managedSpaceIds(current.person) : Promise.resolve(new Set<string>()),
    ])
    return { me: current, caps: computeCapabilities(current, tenant, [...managedSet]), tenant }
  }

  async function optionalAdmin(ctx: Context, touch = true): Promise<{ admin?: Admin; errorCode?: 'unauthorized' | 'session_idle_expired' }> {
    const cookie = cookies(ctx.req)[CONSOLE_COOKIE] ?? bearer(ctx.req) ?? ''
    if (cookie === '') return { errorCode: 'unauthorized' }
    if (cookie.startsWith('bootstrap:')) {
      const boot = await auth.authenticateBootstrap(cookie.slice(10), { touch })
      if (boot.status === 'invalid') return { errorCode: boot.code }
      return { admin: { id: 'bootstrap', name: 'Bootstrap administrator', role: 'bootstrap', hasPassword: false } }
    }
    const found = await auth.authenticateConsole(cookie, { touch })
    if (found.status === 'invalid') return { errorCode: found.code }
    return { admin: { id: found.person.id, name: found.person.name, role: found.person.role, sessionId: found.sessionId, hasPassword: found.person.has_password, person: found.person } }
  }

  async function requireConsoleSession(ctx: Context): Promise<{ me: Admin; caps: AdminCapabilities; tenant: TenantRecord }> {
    return adminWithCaps(ctx)
  }

  async function requireFullRead(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    return me
  }

  async function requireSystemWrite(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem) throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    return me
  }

  async function requireSecurityWrite(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required.')
    return me
  }

  async function requireAuditRead(ctx: Context): Promise<Admin> {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (!caps.canViewAudit) throw new HttpError(403, 'audit_role_required', 'Auditor permission is required to view audit logs in three-admin mode.')
    return me
  }

  async function admin(ctx: Context, write = true): Promise<Admin> {
    return write ? requireSystemWrite(ctx) : requireFullRead(ctx)
  }

  // Unauthenticated by design: the console's sign-in page asks whether
  // first-run setup is still open, so it can point a first-time operator at
  // the bootstrap token. Reveals one bit of setup state, never the token.
  router.get('/admin/api/bootstrap', async (ctx) => {
    const [open, hasAdmin, tenant, { admin: current }] = await Promise.all([
      auth.bootstrapOpen(), hasActiveAdmin(), store.tenant(), optionalAdmin(ctx, false),
    ])
    const passwordLoginMode = passwordLoginModeOf(tenant)
    sendJson(ctx.res, 200, {
      open,
      hasAdmin,
      authenticated: current !== undefined,
      serverVersion: SERVER_VERSION,
      organization: { name: tenant.name },
      passwordLoginMode,
      devLogin: config.devLogin,
      signIn: auth.signInMethods(passwordLoginMode, 'console'),
    })
  })

  async function discardLoginFlow(flowId: string): Promise<void> {
    await db.run('DELETE FROM login_flows WHERE tenant_id = $1 AND id = $2', [store.tenantId, flowId]).catch(() => undefined)
  }

  router.post('/admin/api/login/password', async (ctx) => {
    checkAuthLoginRateLimit(ctx.req)
    const body = await readJsonObject(ctx.req)
    const email = typeof body['email'] === 'string' ? body['email'] : ''
    const password = typeof body['password'] === 'string' ? body['password'] : ''
    const tenant = await store.tenant()
    if (passwordLoginModeOf(tenant) === 'off') {
      throw new HttpError(403, 'password_login_disabled', 'Password sign-in is disabled for this organisation.')
    }
    if (email.trim() === '' || password === '') {
      sendJson(ctx.res, 401, { error: 'invalid_credentials' })
      return
    }
    const flow = await auth.startFlow('console')
    let result: Awaited<ReturnType<Auth['passwordLogin']>>
    const ac = new AbortController()
    const onClose = (): void => { if (!ctx.res.writableEnded) ac.abort() }
    ctx.req.once('close', onClose)
    try {
      result = await auth.passwordLogin(flow.id, email, password, ac.signal)
    } catch (error) {
      await discardLoginFlow(flow.id)
      if (error instanceof PasswordQueueFullError) {
        throw new HttpError(503, 'password_auth_overloaded', 'Too many concurrent sign-in requests. Please try again shortly.')
      }
      throw error
    } finally {
      ctx.req.off('close', onClose)
    }
    if (result.kind === 'retry') {
      await discardLoginFlow(flow.id)
      const status = result.errorCode === 'account_locked' ? 429 : 401
      sendJson(ctx.res, status, {
        error: result.errorCode,
        ...result.lockedMinutes !== undefined && { lockedMinutes: result.lockedMinutes },
      })
      return
    }
    if (result.kind === 'must_change_password') {
      setCookie(ctx.res, AUTH_FLOW_COOKIE, sha256(result.flow.id), { secure: secureCookies, maxAge: 600 })
      sendJson(ctx.res, 200, { status: 'must_change_password', flowId: result.flow.id, email: result.person.email ?? email.trim().toLowerCase() })
      return
    }
    if (result.kind === 'refused') {
      await discardLoginFlow(flow.id)
      throw new HttpError(403, result.errorCode)
    }
    let cookie: string
    try {
      cookie = await auth.consoleSession(result.person, result.flow.id, { closeBootstrap: true })
    } catch (error) {
      await discardLoginFlow(flow.id)
      throw error
    }
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(ctx.res, 200, { status: 'ok' })
  })

  router.post('/admin/api/login/password/change', async (ctx) => {
    const body = await readJsonObject(ctx.req)
    const flowId = typeof body['flowId'] === 'string' ? body['flowId'] : ''
    assertFlowCookie(ctx, flowId)
    const newPassword = typeof body['newPassword'] === 'string' ? body['newPassword'] : ''
    const confirmPassword = typeof body['confirmPassword'] === 'string' ? body['confirmPassword'] : ''
    const result = await auth.completePasswordChange(flowId, newPassword, confirmPassword, 'console')
    if (result.kind === 'retry') {
      sendJson(ctx.res, 400, { error: result.errorCode })
      return
    }
    const cookie = await auth.consoleSession(result.person, result.flow.id, { closeBootstrap: true })
    setCookie(ctx.res, AUTH_FLOW_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(ctx.res, 200, { status: 'ok' })
  })

  router.post('/admin/api/login/dev', async (ctx) => {
    if (!config.devLogin) throw new HttpError(404, 'not_found')
    const body = await readJsonObject(ctx.req)
    const email = str(body['email'], 'email')
    const flow = await auth.startFlow('console')
    let done: Awaited<ReturnType<Auth['devLogin']>>
    let cookie: string
    try {
      done = await auth.devLogin(flow.id, email)
      if ('errorCode' in done) {
        throw new HttpError(403, done.errorCode)
      }
      cookie = await auth.consoleSession(done.person, done.flow.id, { closeBootstrap: false })
    } catch (error) {
      await discardLoginFlow(flow.id)
      throw error
    }
    setCookie(ctx.res, CONSOLE_COOKIE, cookie, { secure: secureCookies, maxAge: config.refreshTokenDays * 86_400 })
    sendJson(ctx.res, 200, { status: 'ok' })
  })

  router.post('/admin/api/session', async ({ req, res }) => {
    checkAuthLoginRateLimit(req)
    // The bootstrap token is only for the first administrator.
    const body = await readJsonObject(req)
    const session = await auth.bootstrapSession(typeof body['token'] === 'string' ? body['token'] : '')
    setCookie(res, CONSOLE_COOKIE, 'bootstrap:' + session, { secure: secureCookies, maxAge: 8 * 3600 })
    await store.audit({ actorType: 'admin', actorId: 'bootstrap', action: 'console.login', detail: { method: 'bootstrap-token' } })
    sendJson(res, 200, { ok: true })
  })

  router.post('/admin/api/logout', async ({ req, res }) => {
    const cookie = cookies(req)[CONSOLE_COOKIE] ?? ''
    const rawTok = cookie.startsWith('bootstrap:') ? cookie.slice(10) : cookie
    if (rawTok !== '') {
      const consoleSessionId = `console:${sha256(rawTok).slice(0, 24)}`
      webProxy.revokeSession(consoleSessionId)
      void revisionNotifier.notify(`ws_rev_s:${consoleSessionId}`)
    }
    await auth.consoleLogout(rawTok)
    setCookie(res, CONSOLE_COOKIE, '', { secure: secureCookies, maxAge: 0 })
    sendJson(res, 200, { ok: true })
  })

  // ---------- admin API ----------

  async function authHealthSummary() {
    const proofs = identityProofs(activeDirectoryConfig(), activeOidcConfig())
    const [tenant, bootstrapOpen, activeAdminRow, passwordAdminRow, verifiedSsoAdmins] = await Promise.all([
      store.tenant(),
      auth.bootstrapOpen(),
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active'", [store.tenantId]),
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' AND password_hash IS NOT NULL AND password_hash <> ''", [store.tenantId]),
      verifiedSsoAdminCount(proofs),
    ])
    const passwordLoginMode = passwordLoginModeOf(tenant)
    return {
      devLoginEnabled: config.devLogin,
      bootstrapOpen,
      passwordLoginMode,
      formalSsoCount: proofs.length,
      activeAdminCount: Number(activeAdminRow?.n ?? 0),
      passwordAdminCount: Number(passwordAdminRow?.n ?? 0),
      verifiedSsoAdminCount: verifiedSsoAdmins,
    }
  }

  async function passwordAdminCount(excludingAdminId?: string): Promise<number> {
    const row = excludingAdminId !== undefined
      ? await db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' AND password_hash IS NOT NULL AND password_hash <> '' AND id <> $2",
          [store.tenantId, excludingAdminId],
        )
      : await db.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND role IN ('admin', 'sysadmin', 'secadmin') AND status = 'active' AND password_hash IS NOT NULL AND password_hash <> ''",
          [store.tenantId],
        )
    return Number(row?.n ?? 0)
  }

  async function assertFormalLoginRemains(next: {
    directory?: DirectoryConfig
    oidc?: OidcConfig
    passwordLoginMode: PasswordLoginMode
    excludingPasswordAdminId?: string
    excludingVerifiedAdminId?: string
  }): Promise<void> {
    if (await auth.bootstrapOpen()) return
    const proofs = identityProofs(next.directory, next.oidc)
    const hasSso = proofs.length > 0
    const hasPassword = next.passwordLoginMode !== 'off'
    const passwordAdmins = hasPassword ? await passwordAdminCount(next.excludingPasswordAdminId) : 0
    if (!hasSso) {
      if (!hasPassword) {
        throw new HttpError(409, 'last_sign_in_method', 'Cannot disable the last remaining formal sign-in method.')
      }
      if (passwordAdmins === 0) {
        throw new HttpError(409, 'last_password_admin', 'Cannot remove the last active administrator who can still sign in with a password while no SSO provider is configured.')
      }
      return
    }
    // With no password fallback left, the organisation relies entirely on SSO.
    // A saved SSO configuration is not proof that anyone can sign in with it:
    // require an active administrator who completed that exact configuration's
    // sign-in flow at least once.
    if (!hasPassword || passwordAdmins === 0) {
      const verifiedAdmins = await verifiedSsoAdminCount(proofs, next.excludingVerifiedAdminId)
      if (verifiedAdmins === 0) {
        throw new HttpError(409, 'sign_in_method_unverified', 'Cannot remove the last verified formal sign-in path. Keep a password fallback or another active administrator who has signed in with the current SSO configuration.')
      }
    }
  }

  /**
   * Editing SSO is safe while a password fallback exists. Without one, do not
   * let a save invalidate the last configuration somebody is proven to sign in
   * with; re-enable the administrators-only password fallback before rotating it.
   */
  async function assertVerifiedSsoContinuity(next: {
    directory?: DirectoryConfig
    oidc?: OidcConfig
    passwordLoginMode: PasswordLoginMode
  }): Promise<void> {
    if (await auth.bootstrapOpen()) return
    const passwordAdmins = next.passwordLoginMode === 'off' ? 0 : await passwordAdminCount()
    if (next.passwordLoginMode !== 'off' && passwordAdmins > 0) return
    const currentVerified = await verifiedSsoAdminCount(identityProofs(activeDirectoryConfig(), activeOidcConfig()))
    if (currentVerified === 0) return
    const nextVerified = await verifiedSsoAdminCount(identityProofs(next.directory, next.oidc))
    if (nextVerified === 0) {
      throw new HttpError(409, 'sso_reverification_required', 'Cannot replace the last verified SSO configuration while password fallback is unavailable. Re-enable administrators-only password sign-in before changing it.')
    }
  }

  async function adminMe(me: Admin, suppliedCaps?: AdminCapabilities) {
    const [tenant, authHealth, managedSet] = await Promise.all([
      store.tenant(),
      authHealthSummary(),
      suppliedCaps !== undefined
        ? Promise.resolve(new Set(suppliedCaps.managedSpaceIds))
        : (me.person !== undefined ? knowledgeStore.managedSpaceIds(me.person) : Promise.resolve(new Set<string>())),
    ])
    const capabilities = suppliedCaps ?? computeCapabilities(me, tenant, [...managedSet])
    const branding = tenantBranding(tenant)
    const passwordLoginMode = passwordLoginModeOf(tenant)
    return {
      id: me.id,
      name: me.name,
      role: me.role,
      hasPassword: me.hasPassword === true,
      serverVersion: SERVER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      capabilities,
      organization: {
        id: tenant.id,
        name: tenant.name,
        revision: tenant.config_revision,
        allowPersonal: tenant.allow_personal !== 0,
        maxDevicesPerUser: tenant.max_devices_per_user,
        deviceLimitPolicy: tenant.device_limit_policy,
        idleTimeoutEnabled: tenant.idle_timeout_enabled !== 0,
        idleTimeoutMinutes: tenant.idle_timeout_minutes,
        passwordLoginEnabled: passwordLoginMode === 'all',
        passwordLoginMode,
        threeAdminMode: tenant.three_admin_mode !== 0,
        kbSpaceManagerCrossDept: tenant.kb_space_manager_cross_dept !== 0,
        kbMaxSpacesPerCreator: tenant.kb_max_spaces_per_creator,
        ...branding !== undefined && { branding },
      },
      authHealth,
      gateway: config.gateway.kind,
      gatewayCredential: config.gateway.credential,
      publicUrl: config.publicUrl,
      features: {
        orchestrator: orchestratorClient !== undefined,
        virtualDesktop: config.orchestrator?.virtualDesktopImage !== undefined,
        browserPool: browserGateway.isConfigured(),
        imGateway: imGatewayClient !== undefined,
      },
      ...config.gateway.kind === 'direct' && {
        gatewayUrl: config.publicUrl + PROXY_PREFIX,
        mcpGatewayUrl: config.publicUrl + MCP_PROXY_PREFIX,
        ...config.gateway.upstreamUrl !== undefined && { upstream: new URL(config.gateway.upstreamUrl).host },
      },
      timeZone: config.timeZone,
      today: localDay(Date.now(), config.timeZone),
    }
  }

  router.get('/admin/api/me', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    sendJson(ctx.res, 200, await adminMe(me, caps))
  })

  /** One small shell payload: identity plus navigation counts, without downloading member/device/profile rows. */
  router.get('/admin/api/navigation', async (ctx) => {
    const { me: current, caps } = await requireConsoleSession(ctx)
    const count = async (sql: string): Promise<number> => Number((await db.get<{ n: number }>(sql, [store.tenantId]))?.n ?? 0)
    const isFull = caps.consoleScope === 'full'
    const [payload, members, devices, profiles, kbPendingSubmissions, skillPendingSubmissions, pendingApprovals] = await Promise.all([
      adminMe(current, caps),
      isFull ? count("SELECT COUNT(*) AS n FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND status = 'active'") : Promise.resolve(0),
      isFull ? count("SELECT COUNT(*) AS n FROM devices WHERE tenant_id = $1 AND status = 'active'") : Promise.resolve(0),
      isFull ? count('SELECT COUNT(*) AS n FROM profiles WHERE tenant_id = $1 AND archived_at IS NULL') : Promise.resolve(0),
      current.role === 'secadmin'
        ? Promise.resolve(0)
        : knowledgeStore.pendingSubmissionCount(isFull ? undefined : caps.managedSpaceIds),
      isFull && current.role !== 'secadmin'
        ? count("SELECT COUNT(*) AS n FROM skill_submissions WHERE tenant_id = $1 AND status = 'pending'")
        : Promise.resolve(0),
      isFull
        ? approvalStore.countVisiblePendingApprovalsForAdmin(current.id)
        : Promise.resolve(0),
    ])
    sendJson(ctx.res, 200, { me: payload, counts: { members, devices, profiles, kbPendingSubmissions, skillPendingSubmissions, pendingApprovals } })
  })
  router.patch('/admin/api/organization', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    const body = await readJson(ctx.req) as {
      name?: unknown
      allowPersonal?: unknown
      branding?: { appName?: unknown; workbenchTitle?: unknown; logoSvg?: unknown }
      maxDevicesPerUser?: unknown
      deviceLimitPolicy?: unknown
      idleTimeoutEnabled?: unknown
      idleTimeoutMinutes?: unknown
      passwordLoginEnabled?: unknown
      passwordLoginMode?: unknown
      threeAdminMode?: unknown
      selfRole?: unknown
      kbSpaceManagerCrossDept?: unknown
      kbMaxSpacesPerCreator?: unknown
    }
    const brandingPatch = body.branding !== undefined && typeof body.branding === 'object' && body.branding !== null && !Array.isArray(body.branding)
      ? body.branding
      : undefined
    if (body.branding !== undefined && brandingPatch === undefined) throw new HttpError(400, 'invalid_branding')
    const touchesSystem = body.name !== undefined || brandingPatch !== undefined
    const touchesDelegation = body.kbSpaceManagerCrossDept !== undefined || body.kbMaxSpacesPerCreator !== undefined
    const touchesThreeAdmin = body.threeAdminMode !== undefined
    const touchesSecurity = body.allowPersonal !== undefined
      || body.maxDevicesPerUser !== undefined
      || body.deviceLimitPolicy !== undefined
      || body.idleTimeoutEnabled !== undefined
      || body.idleTimeoutMinutes !== undefined
      || body.passwordLoginEnabled !== undefined
      || body.passwordLoginMode !== undefined
      || touchesThreeAdmin
      || touchesDelegation
    if (!touchesSystem && !touchesSecurity) {
      throw new HttpError(400, 'invalid_organization_name')
    }
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (touchesSystem && !caps.canManageSystem) throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    if (touchesSecurity && !caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required.')
    const mutatesPasswordPolicy = body.passwordLoginMode !== undefined || body.passwordLoginEnabled !== undefined || touchesThreeAdmin
    let selfConvertedRole: Role | undefined
    const applyTenantPatch = async () => {
      if (body.threeAdminMode !== undefined && typeof body.threeAdminMode !== 'boolean') {
        throw new HttpError(400, 'invalid_three_admin_mode')
      }
      if (body.threeAdminMode === false) {
        const currentTenant = await store.tenant()
        if (currentTenant.three_admin_mode !== 0) {
          throw new HttpError(
            403,
            'three_admin_disable_requires_cli',
            'Three-admin separation mode cannot be disabled over HTTP by a single role. Use the server CLI command `disable-three-admin`.',
          )
        }
      }
      if (body.threeAdminMode === true) {
        if (me.role === 'admin') {
          if (body.selfRole !== 'sysadmin' && body.selfRole !== 'secadmin') {
            throw new HttpError(400, 'invalid_self_role', 'Please select sysadmin or secadmin for your own account before enabling three-admin mode.')
          }
          selfConvertedRole = body.selfRole
        }
        const users = await store.users()
        const roleCounts: Record<string, number> = { admin: 0, sysadmin: 0, secadmin: 0, auditor: 0 }
        for (const u of users) {
          if (u.status !== 'active') continue
          const effectiveRole = (selfConvertedRole !== undefined && u.id === me.id) ? selfConvertedRole : u.role
          if (effectiveRole in roleCounts) roleCounts[effectiveRole] = (roleCounts[effectiveRole] ?? 0) + 1
        }
        const missingRoles: string[] = []
        if ((roleCounts['sysadmin'] ?? 0) < 1) missingRoles.push('sysadmin')
        if ((roleCounts['secadmin'] ?? 0) < 1) missingRoles.push('secadmin')
        if ((roleCounts['auditor'] ?? 0) < 1) missingRoles.push('auditor')
        const remainingAdmins = roleCounts['admin'] ?? 0
        if (missingRoles.length > 0 || remainingAdmins > 0) {
          throw new HttpError(
            409,
            'three_admin_roles_incomplete',
            'Enabling three-admin mode requires at least one active sysadmin, secadmin, and auditor, and no remaining legacy admin accounts.',
            { missingRoles, remainingAdmins },
          )
        }
      }
      if (body.passwordLoginMode !== undefined) {
        if (typeof body.passwordLoginMode !== 'string' || !(PASSWORD_LOGIN_MODES as readonly string[]).includes(body.passwordLoginMode)) {
          throw new HttpError(400, 'invalid_password_login_mode')
        }
        if (body.passwordLoginMode === 'off') {
          await assertFormalLoginRemains({
            directory: activeDirectoryConfig(),
            oidc: activeOidcConfig(),
            passwordLoginMode: 'off',
          })
        }
      } else if (body.passwordLoginEnabled !== undefined) {
        if (typeof body.passwordLoginEnabled !== 'boolean') throw new HttpError(400, 'invalid_password_login_enabled')
        if (!body.passwordLoginEnabled) {
          const currentMode = passwordLoginModeOf(await store.tenant())
          if (currentMode === 'admins_only') {
            throw new HttpError(400, 'password_login_mode_required', 'passwordLoginMode is required when changing the administrators-only password policy.')
          }
          await assertFormalLoginRemains({
            directory: activeDirectoryConfig(),
            oidc: activeOidcConfig(),
            passwordLoginMode: 'off',
          })
        }
      }
      return store.updateTenant({
        ...body.name !== undefined && { name: body.name },
        ...body.allowPersonal !== undefined && { allowPersonal: body.allowPersonal },
        ...brandingPatch !== undefined && { branding: brandingPatch },
        ...body.maxDevicesPerUser !== undefined && { maxDevicesPerUser: body.maxDevicesPerUser },
        ...body.deviceLimitPolicy !== undefined && { deviceLimitPolicy: body.deviceLimitPolicy },
        ...body.idleTimeoutEnabled !== undefined && { idleTimeoutEnabled: body.idleTimeoutEnabled },
        ...body.idleTimeoutMinutes !== undefined && { idleTimeoutMinutes: body.idleTimeoutMinutes },
        ...body.kbSpaceManagerCrossDept !== undefined && { kbSpaceManagerCrossDept: body.kbSpaceManagerCrossDept },
        ...body.kbMaxSpacesPerCreator !== undefined && { kbMaxSpacesPerCreator: body.kbMaxSpacesPerCreator },
        ...body.threeAdminMode !== undefined && { threeAdminMode: body.threeAdminMode },
        ...body.passwordLoginMode !== undefined
          ? { passwordLoginMode: body.passwordLoginMode }
          : body.passwordLoginEnabled !== undefined && { passwordLoginEnabled: body.passwordLoginEnabled },
      }, selfConvertedRole !== undefined ? { convertUserRole: { userId: me.id, role: selfConvertedRole } } : undefined)
    }
    const updated = mutatesPasswordPolicy ? await mutateIdentity(applyTenantPatch) : await applyTenantPatch()
    const allowPersonal = updated.allow_personal !== 0
    const branding = tenantBranding(updated)
    const passwordLoginMode = passwordLoginModeOf(updated)
    const threeAdminMode = updated.three_admin_mode !== 0
    const kbSpaceManagerCrossDept = updated.kb_space_manager_cross_dept !== 0
    if (touchesThreeAdmin) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'organization.three_admin_updated',
        target: updated.id,
        detail: { threeAdminMode, ...(selfConvertedRole !== undefined ? { selfRole: selfConvertedRole } : {}) },
      })
    }
    if (touchesDelegation) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'kb.delegation.updated',
        target: updated.id,
        detail: { kbSpaceManagerCrossDept, kbMaxSpacesPerCreator: updated.kb_max_spaces_per_creator },
      })
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'organization.updated',
      target: updated.id,
      detail: {
        name: updated.name,
        allowPersonal,
        maxDevicesPerUser: updated.max_devices_per_user,
        deviceLimitPolicy: updated.device_limit_policy,
        idleTimeoutEnabled: updated.idle_timeout_enabled !== 0,
        idleTimeoutMinutes: updated.idle_timeout_minutes,
        passwordLoginEnabled: passwordLoginMode === 'all',
        passwordLoginMode,
        threeAdminMode,
        kbSpaceManagerCrossDept,
        kbMaxSpacesPerCreator: updated.kb_max_spaces_per_creator,
        hasBranding: branding !== undefined,
      },
    })
    sendJson(ctx.res, 200, {
      id: updated.id,
      name: updated.name,
      revision: updated.config_revision,
      allowPersonal,
      maxDevicesPerUser: updated.max_devices_per_user,
      deviceLimitPolicy: updated.device_limit_policy,
      idleTimeoutEnabled: updated.idle_timeout_enabled !== 0,
      idleTimeoutMinutes: updated.idle_timeout_minutes,
      passwordLoginEnabled: passwordLoginMode === 'all',
      passwordLoginMode,
      threeAdminMode,
      kbSpaceManagerCrossDept,
      kbMaxSpacesPerCreator: updated.kb_max_spaces_per_creator,
      branding: branding ?? null,
    })
  })

  router.post('/admin/api/me/password', async (ctx) => {
    const { me } = await requireConsoleSession(ctx)
    if (me.role === 'bootstrap' || me.sessionId === undefined) throw new HttpError(400, 'password_not_set')
    const body = await readJson(ctx.req) as { currentPassword?: unknown; newPassword?: unknown }
    if (typeof body.currentPassword !== 'string' || typeof body.newPassword !== 'string') {
      throw new HttpError(400, 'invalid_password_payload')
    }
    const revokedDevices = await auth.changeOwnPassword(me.id, body.currentPassword, body.newPassword, me.sessionId)
    for (const revokedDeviceId of revokedDevices) {
      await composer.revokeDeviceKey(revokedDeviceId)
    }
    await knowledgeStore.revokeUserTokens(me.id)
    await market.revokeUserSkillTokens(me.id)
    if (revokedDevices.length > 0) revisionNotifier.notify('password_changed')
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/users', async (ctx) => {
    await admin(ctx, false)
    if (ctx.url.searchParams.get('paged') !== '1') {
      sendJson(ctx.res, 200, await store.users())
      return
    }
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 1_000_000)
    const status = ctx.url.searchParams.get('status')?.trim() ?? ''
    const dept = ctx.url.searchParams.get('departmentId')?.trim() ?? ''
    const q = ctx.url.searchParams.get('q')?.trim() ?? ''
    sendJson(ctx.res, 200, await store.usersPaged({
      limit,
      offset,
      ...(status !== '' ? { status } : {}),
      ...(dept !== '' ? { departmentId: dept } : {}),
      ...(q !== '' ? { q } : {}),
    }))
  })

  router.get('/admin/api/directory/lookup', async (ctx) => {
    await admin(ctx, false)
    const parseIds = (raw: string | null): string[] => {
      if (raw === null || raw.trim() === '') return []
      return [...new Set(raw.split(',').map(item => item.trim()).filter(Boolean))].slice(0, 200)
    }
    const userIds = parseIds(ctx.url.searchParams.get('userIds'))
    const deptIds = parseIds(ctx.url.searchParams.get('departmentIds'))
    const users: Record<string, string> = {}
    const departments: Record<string, string> = {}
    if (userIds.length > 0) {
      const ph = userIds.map((_, i) => '$' + String(i + 2)).join(', ')
      for (const row of await db.all<{ id: string; name: string }>(`SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${ph})`, [store.tenantId, ...userIds])) {
        users[row.id] = row.name
      }
    }
    if (deptIds.length > 0) {
      const ph = deptIds.map((_, i) => '$' + String(i + 2)).join(', ')
      for (const row of await db.all<{ id: string; name: string }>(`SELECT id, name FROM departments WHERE tenant_id = $1 AND id IN (${ph})`, [store.tenantId, ...deptIds])) {
        departments[row.id] = row.name
      }
    }
    sendJson(ctx.res, 200, { users, departments })
  })

  router.get('/admin/api/attribute-keys', async (ctx) => {
    await admin(ctx, false)
    const keys = new Set(await store.attributeKeys())
    for (const key of Object.keys(activeOidcConfig()?.claimMappings ?? {})) keys.add(key)
    sendJson(ctx.res, 200, [...keys].sort())
  })

  router.post('/admin/api/users', async (ctx) => {
    const { me, caps, tenant } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'system_role_required')
    const body = await readJson(ctx.req) as { name?: unknown; email?: unknown; role?: unknown; departmentId?: unknown; attributes?: unknown; password?: unknown; mustChangePassword?: unknown; canCreateKbSpace?: unknown }
    const role = (ROLES as readonly unknown[]).includes(body.role) ? body.role as Role : 'member'
    const canCreateKbSpace = body.canCreateKbSpace === true
    if ((role !== 'member' || canCreateKbSpace || (body.password !== undefined && body.password !== '')) && !caps.canManageSecurity) {
      throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to assign roles, passwords, or space creation privileges.')
    }
    if (tenant.three_admin_mode !== 0 && role === 'admin') {
      throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
    }
    const name = str(body.name, 'name')
    // The e-mail is how sign-in finds this person: a mistyped one locks them out silently.
    const email = typeof body.email === 'string' && body.email.trim() !== '' ? body.email.trim().toLowerCase() : null
    if (email !== null && (email.length > 254 || !EMAIL.test(email))) throw new HttpError(400, 'invalid_email')
    if (email !== null && await store.userByEmail(email) !== undefined) throw new HttpError(409, 'email_taken')
    let initialPasswordHash: string | undefined
    if (body.password !== undefined && body.password !== '') {
      if (email === null) throw new HttpError(400, 'email_required_for_password')
      const strength = validatePasswordStrength(body.password)
      if (!strength.ok) throw new HttpError(400, 'password_too_weak', 'Password must be 8–128 characters and include both letters and numbers.')
      initialPasswordHash = await hashPassword(strength.value)
    }
    const attributes = body.attributes !== undefined ? normalizeUserAttributes(body.attributes) : undefined
    const person = await store.createUser({
      name, email, role, canCreateKbSpace,
      departmentId: typeof body.departmentId === 'string' && body.departmentId !== '' ? body.departmentId : null,
      ...attributes !== undefined && { attributes },
      ...initialPasswordHash !== undefined && { password: { hash: initialPasswordHash, mustChangePassword: body.mustChangePassword !== false } },
    })
    await store.audit({
      actorType: 'admin', actorId: me.id, action: 'user.created', target: person.id,
      detail: { role, ...(canCreateKbSpace ? { canCreateKbSpace: true } : {}), ...initialPasswordHash !== undefined && { hasPassword: true }, ...attributes !== undefined && Object.keys(attributes).length > 0 && { attributeKeys: Object.keys(attributes).sort() } },
    })
    sendJson(ctx.res, 200, person)
  })

  router.post('/admin/api/users/:id/password', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const person = await store.user(id)
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    if (person.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
    if (person.email === null || person.email === '') throw new HttpError(400, 'email_required_for_password')
    const body = await readJson(ctx.req) as { password?: unknown; mustChangePassword?: unknown }
    const strength = validatePasswordStrength(body.password)
    if (!strength.ok) throw new HttpError(400, 'password_too_weak', 'Password must be 8–128 characters and include both letters and numbers.')
    const mustChange = body.mustChangePassword !== false
    await store.setUserPassword(id, await hashPassword(strength.value), mustChange)
    await auth.revokeUserSessions(id, 'password_reset')
    await composer.revokeGatewayKey(id)
    await knowledgeStore.revokeUserTokens(id)
    await market.revokeUserSkillTokens(id)
    revisionNotifier.notify('password_reset')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'user.password_reset', target: id, detail: { mustChangePassword: mustChange } })
    sendJson(ctx.res, 200, (await store.user(id)) ?? person)
  })

  router.delete('/admin/api/users/:id/password', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const person = await mutateIdentity(async () => {
      const target = await store.user(id)
      if (target === undefined) throw new HttpError(404, 'user_not_found')
      if (target.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
      if (isFullOrSplitAdminRole(target.role) && target.status === 'active' && target.has_password) {
        const tenant = await store.tenant()
        await assertFormalLoginRemains({
          directory: activeDirectoryConfig(),
          oidc: activeOidcConfig(),
          passwordLoginMode: passwordLoginModeOf(tenant),
          excludingPasswordAdminId: id,
        })
      }
      await store.clearUserPassword(id)
      return (await store.user(id)) ?? target
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'user.password_cleared', target: id })
    sendJson(ctx.res, 200, person)
  })

  router.post('/admin/api/users/:id/unlock', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const target = await store.user(id)
    if (target === undefined) throw new HttpError(404, 'user_not_found')
    if (target.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
    await store.unlockUser(id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'user.unlocked', target: id })
    sendJson(ctx.res, 200, (await store.user(id)) as User)
  })

  router.patch('/admin/api/users/:id', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'system_role_required')
    const id = ctx.params['id'] ?? ''
    const before = await store.user(id)
    if (before === undefined) throw new HttpError(404, 'user_not_found')
    if (before.account_kind !== 'human') throw new HttpError(400, 'service_account_operation_forbidden', 'Use the service accounts API for service accounts.')
    const body = await readJson(ctx.req) as { role?: unknown; status?: unknown; departmentId?: unknown; name?: unknown; email?: unknown; attributes?: unknown; canCreateKbSpace?: unknown }
    const patch: Parameters<Store['updateUser']>[1] = {}
    if (body.role !== undefined) { if (!(ROLES as readonly unknown[]).includes(body.role)) throw new HttpError(400, 'invalid_role'); patch.role = body.role as Role }
    if (body.status !== undefined) { if (body.status !== 'active' && body.status !== 'disabled') throw new HttpError(400, 'invalid_status'); patch.status = body.status }
    if (body.departmentId !== undefined) patch.departmentId = typeof body.departmentId === 'string' && body.departmentId !== '' ? body.departmentId : null
    if (body.name !== undefined) patch.name = str(body.name, 'name')
    if (body.email !== undefined) {
      if (typeof body.email !== 'string') throw new HttpError(400, 'invalid_email')
      const normalized = body.email.trim().toLowerCase()
      if (normalized === '' || normalized.length > 254 || !EMAIL.test(normalized)) throw new HttpError(400, 'invalid_email')
      patch.email = normalized
    }
    if (body.attributes !== undefined) patch.attributes = normalizeUserAttributes(body.attributes)
    if (body.canCreateKbSpace !== undefined) {
      if (typeof body.canCreateKbSpace !== 'boolean') throw new HttpError(400, 'invalid_can_create_kb_space')
      patch.canCreateKbSpace = body.canCreateKbSpace
    }
    const emailChanged = patch.email !== undefined && patch.email !== before.email
    const matchAttrKey = activeOidcConfig()?.matchAttribute
    const changedAttrKeys = patch.attributes === undefined
      ? []
      : [...new Set([...Object.keys(before.attributes), ...Object.keys(patch.attributes)])]
        .filter(k => before.attributes[k] !== patch.attributes?.[k])
    const mutatesSensitiveAttr = changedAttrKeys.length > 0
      && (before.role !== 'member' || (matchAttrKey !== undefined && changedAttrKeys.includes(matchAttrKey)))
    const mutatesSecurityFields = (patch.role !== undefined && patch.role !== before.role)
      || (patch.status !== undefined && patch.status !== before.status)
      || (patch.canCreateKbSpace !== undefined && patch.canCreateKbSpace !== before.can_create_kb_space)
      || emailChanged
      || mutatesSensitiveAttr
    if (mutatesSecurityFields && !caps.canManageSecurity) {
      throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify roles, account status, email, sensitive attributes, or space creation privileges.')
    }
    const mutatesAdminAccess = patch.role !== undefined || patch.status !== undefined
    const applyUserPatch = async () => {
      const latest = mutatesAdminAccess ? ((await store.user(id)) ?? before) : before
      await assertAdminChangeAllowed(me.id, latest, patch.role ?? latest.role, patch.status ?? latest.status)
      return store.updateUser(id, patch)
    }
    const person = mutatesAdminAccess ? await mutateIdentity(applyUserPatch) : await applyUserPatch()
    if (emailChanged) {
      await auth.revokeUserSessions(person.id, 'email_changed')
      await knowledgeStore.revokeUserTokens(person.id)
      await market.revokeUserSkillTokens(person.id)
      revisionNotifier.notify('email_changed')
    }
    if (patch.departmentId !== undefined && patch.departmentId !== before.department_id) {
      await knowledgeStore.pruneUnauthorizedSubscriptions(undefined, { userId: person.id })
    }
    if (patch.status === 'disabled') await offboard(person.id)
    const { attributes: nextAttrs, ...auditPatch } = patch
    await store.audit({
      actorType: 'admin', actorId: me.id, action: 'user.updated', target: person.id,
      detail: {
        ...auditPatch,
        ...nextAttrs !== undefined && { attributeKeys: Object.keys(nextAttrs).sort() },
        ...emailChanged && before.email !== null && { oldEmail: before.email },
      },
    })
    sendJson(ctx.res, 200, person)
  })

  /**
   * Off-boarding, the same for a manual disable and a directory sync: sessions
   * end now, every gateway key of the person stops working now, and devices are
   * told to remove the organisation's configuration.
   */
  router.get(API.preferences, async (ctx) => {
    const { person } = await device(ctx)
    sendJson(ctx.res, 200, await webWorkspaceStore.getPreferences(person.id))
  })

  router.put(API.preferences, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const patch = validateUserPreferencesInput(body)
    const saved = await webWorkspaceStore.upsertPreferences(person.id, patch)
    await store.bumpRevision()
    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: 'preferences.updated',
      target: deviceId,
      detail: {
        hasManualPlugins: patch.manualPlugins !== undefined,
        hasDefaultModel: patch.defaultModel !== undefined,
        hasUiPrefs: patch.uiPrefs !== undefined,
      },
    })
    sendJson(ctx.res, 200, saved)
  })

  router.get(API.sessionsIndex, async (ctx) => {
    const { person } = await device(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 200)
    const includeDeleted = ctx.url.searchParams.get('includeDeleted') === '1'
    const sessions = await webWorkspaceStore.listSessionCatalog(person.id, { limit, includeDeleted })
    sendJson(ctx.res, 200, { sessions })
  })

  router.put(API.sessionsIndex, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = body as Partial<SessionCatalogSyncRequest>
    if (!Array.isArray(payload.entries)) throw new HttpError(400, 'invalid_session_catalog')
    const synced = await webWorkspaceStore.upsertSessionCatalog(person.id, deviceId, payload.entries)
    sendJson(ctx.res, 200, { ok: true, synced })
  })

  router.put(API.schedulesSync, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = body as Partial<PersonalScheduleSyncRequest>
    const sourceDeviceId = typeof payload.sourceDeviceId === 'string' && payload.sourceDeviceId.trim() !== ''
      ? payload.sourceDeviceId.trim()
      : deviceId
    if (sourceDeviceId !== deviceId) {
      throw new HttpError(403, 'device_forbidden', 'sourceDeviceId must match the authenticated device')
    }
    if (!Array.isArray(payload.entries)) throw new HttpError(400, 'invalid_personal_schedules')
    const result = await automationStore.syncPersonalSchedules(
      person.id,
      deviceId,
      payload.entries,
      Array.isArray(payload.disableResults) ? payload.disableResults : undefined,
    )
    sendJson(ctx.res, 200, { ok: true, ...result })
  })

  router.put(API.schedulesSyncChunks, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = body as Partial<PersonalScheduleSyncChunkRequest>
    const sourceDeviceId = typeof payload.sourceDeviceId === 'string' && payload.sourceDeviceId.trim() !== ''
      ? payload.sourceDeviceId.trim()
      : deviceId
    if (sourceDeviceId !== deviceId) {
      throw new HttpError(403, 'device_forbidden', 'sourceDeviceId must match the authenticated device')
    }
    if (
      typeof payload.syncId !== 'string'
      || typeof payload.chunkIndex !== 'number'
      || typeof payload.totalChunks !== 'number'
      || !Array.isArray(payload.entries)
    ) {
      throw new HttpError(400, 'invalid_personal_schedules')
    }
    const result = await automationStore.syncPersonalScheduleChunk(person.id, deviceId, {
      syncId: payload.syncId,
      chunkIndex: payload.chunkIndex,
      totalChunks: payload.totalChunks,
      entries: payload.entries,
      ...(Array.isArray(payload.disableResults) ? { disableResults: payload.disableResults } : {}),
    })
    sendJson(ctx.res, 200, { ok: true, ...result })
  })

  // Phase 3: Member computer nodes, remote task dispatch, personal schedules, remote approvals & IM webhooks.
  router.get(API.computerNodes, async (ctx) => {
    const { person } = await device(ctx)
    const now = Date.now()
    const [devRows, ws, wsPolicy] = await Promise.all([
      db.all<{
        id: string
        hostname: string | null
        platform: string
        arch: string
        device_kind: string | null
        remote_dispatch_enabled: number | null
        last_seen_at: number
      }>(
        "SELECT id, hostname, platform, arch, device_kind, remote_dispatch_enabled, last_seen_at FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY last_seen_at DESC",
        [store.tenantId, person.id],
      ),
      webWorkspaceStore.getWorkspaceByUser(person.id),
      composer.effectiveWorkspacePolicy(person),
    ])
    const nodes: ComputerNodeRecord[] = devRows.map((d) => {
      const kind = (d.device_kind ?? 'desktop') as DeviceKind
      const isWsDevice = ws !== undefined && ws.device_id === d.id
      const wsKind = isWsDevice ? (ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web') : null
      const vncAvailable = isWsDevice && wsKind === 'virtual_desktop' && ws.status === 'running' && typeof ws.vnc_internal_endpoint === 'string' && ws.vnc_internal_endpoint !== ''
      const online = isWsDevice
        ? ws.status === 'running'
        : (now - Number(d.last_seen_at) <= 5 * 60_000)
      const remoteDispatchEnabled = kind === 'web_managed'
        ? wsPolicy.cloudExecutionEnabled
        : (kind === 'computer_node' || Number(d.remote_dispatch_enabled ?? 0) === 1)
      return {
        deviceId: d.id,
        hostname: d.hostname ?? d.id,
        platform: d.platform,
        arch: d.arch,
        deviceKind: kind,
        workspaceId: isWsDevice ? ws.id : null,
        workspaceKind: wsKind,
        workspaceStatus: isWsDevice ? ws.status : null,
        ...(isWsDevice ? { workspaceProvisioning: 'provisioned' as const } : {}),
        vncAvailable,
        remoteDispatchEnabled,
        online,
        lastSeenAt: new Date(Number(d.last_seen_at)).toISOString(),
      }
    })
    const hasEnrolledWorkspace = ws !== undefined && ws.device_id !== null && nodes.some((n) => n.deviceId === ws.device_id)
    if (wsPolicy.cloudExecutionEnabled && orchestratorClient !== undefined && !hasEnrolledWorkspace) {
      const kind: WebWorkspaceKind = ws !== undefined
        ? (ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web')
        : wsPolicy.defaultKind
      nodes.unshift({
        deviceId: ON_DEMAND_CLOUD_WORKSPACE_NODE_ID,
        hostname: 'cloud-workspace',
        platform: 'linux',
        arch: 'x64',
        deviceKind: 'web_managed',
        workspaceId: ws?.id ?? null,
        workspaceKind: kind,
        workspaceStatus: ws?.status ?? 'sleeping',
        workspaceProvisioning: 'on_demand',
        vncAvailable: false,
        remoteDispatchEnabled: true,
        online: true,
        lastSeenAt: new Date(ws !== undefined ? Number(ws.updated_at) : now).toISOString(),
      })
    }
    sendJson(ctx.res, 200, { nodes })
  })

  router.patch(API.computerNodes + '/:id', async (ctx) => {
    const { person, body } = await device(ctx, { touchActivity: true })
    const targetId = ctx.params['id'] ?? ''
    const existing = await db.get<{ id: string; user_id: string; status: string; device_kind: string | null; remote_dispatch_enabled: number | null }>(
      'SELECT id, user_id, status, device_kind, remote_dispatch_enabled FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, targetId],
    )
    if (existing === undefined || existing.status !== 'active') throw new HttpError(404, 'device_not_found')
    if (existing.user_id !== person.id) throw new HttpError(403, 'forbidden')
    const curKind = (existing.device_kind ?? 'desktop') as DeviceKind
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    let nextKind = curKind
    if (typeof payload['deviceKind'] === 'string') {
      if (curKind === 'web_managed' || payload['deviceKind'] === 'web_managed') {
        throw new HttpError(403, 'web_managed_locked', 'cannot change deviceKind to/from web_managed')
      }
      if (payload['deviceKind'] !== 'desktop' && payload['deviceKind'] !== 'computer_node') {
        throw new HttpError(400, 'invalid_device_kind')
      }
      nextKind = payload['deviceKind']
    }
    const nextRemote = typeof payload['remoteDispatchEnabled'] === 'boolean'
      ? (payload['remoteDispatchEnabled'] ? 1 : 0)
      : (nextKind === 'computer_node' ? 1 : Number(existing.remote_dispatch_enabled ?? 0))
    await retryTransaction(db, async (tx) => {
      if (nextKind === 'desktop' && curKind !== 'desktop') {
        const tenantRow = await tx.get<{ max_devices_per_user: number }>(
          'SELECT max_devices_per_user FROM tenants WHERE id = $1',
          [store.tenantId],
        )
        const maxDevices = Math.max(0, Number(tenantRow?.max_devices_per_user ?? 1))
        if (maxDevices > 0) {
          const activeCount = await tx.get<{ n: number }>(
            "SELECT COUNT(*) AS n FROM devices WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' AND device_kind IN ('desktop', 'computer_node')",
            [store.tenantId, person.id],
          )
          if (Number(activeCount?.n ?? 0) > maxDevices) {
            throw new HttpError(403, 'device_limit_reached', 'active device quota exceeded')
          }
        }
      }
      await tx.run(
        'UPDATE devices SET device_kind = $1, remote_dispatch_enabled = $2 WHERE tenant_id = $3 AND id = $4',
        [nextKind, nextRemote, store.tenantId, targetId],
      )
    })
    revisionNotifier.notify('device_mode_updated')
    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: 'device.node_mode_updated',
      target: targetId,
      detail: { deviceKind: nextKind, remoteDispatchEnabled: nextRemote === 1 },
    })
    sendJson(ctx.res, 200, { ok: true, deviceId: targetId, deviceKind: nextKind, remoteDispatchEnabled: nextRemote === 1 })
  })

  router.get('/v1/assets/vnc-viewer.js', async (ctx) => {
    ctx.res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    ctx.res.end(VNC_VIEWER_JS)
  })

  router.get('/v1/assets/auth-pages.css', ({ res }) => {
    res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    res.end(AUTH_PAGES_CSS)
  })

  router.get('/v1/assets/vnc-viewer.css', async (ctx) => {
    ctx.res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    ctx.res.end(VNC_VIEWER_CSS)
  })

  router.get(API.computerNodes + '/:id/vnc', async (ctx) => {
    const nodeId = ctx.params['id'] ?? ''
    const requestedApprovalId = ctx.url.searchParams.get('approvalId') ?? undefined
    const ticketParam = ctx.url.searchParams.get('ticket') ?? ''
    const reqCookies = cookies(ctx.req)
    let actor: ApprovalActor | undefined
    let isConsoleAuth = false
    let verifiedTicket: VncLaunchTicketPayload | undefined
    let authViaQueryTicket = false
    const scopedVncCookie = requestedApprovalId !== undefined && requestedApprovalId !== ''
      ? (reqCookies[vncSessionCookieName(requestedApprovalId)] ?? '')
      : ''
    const ticketCandidates: Array<{ value: string; fromQuery: boolean }> = [
      { value: ticketParam, fromQuery: true },
      { value: scopedVncCookie, fromQuery: false },
      { value: reqCookies[VNC_SESSION_COOKIE] ?? '', fromQuery: false },
    ]
    for (const candidate of ticketCandidates) {
      if (candidate.value === '' || actor !== undefined) continue
      const parsedTicket = verifyVncLaunchTicket(config.secret, candidate.value)
      if (
        parsedTicket !== undefined
        && parsedTicket.tenantId === store.tenantId
        && (requestedApprovalId === undefined || parsedTicket.approvalId === requestedApprovalId)
      ) {
        const person = await store.user(parsedTicket.userId)
        if (person !== undefined && person.status === 'active') {
          actor = await resolvePersonApprovalActor(person)
          verifiedTicket = parsedTicket
          authViaQueryTicket = candidate.fromQuery
        }
      }
    }
    if (actor === undefined) {
      const webToken = reqCookies[WEB_COOKIE]
      if (webToken !== undefined && webToken !== '') {
        const sessionCheck = await auth.authenticateWeb(webToken, { touch: true })
        if (sessionCheck.status === 'ok') {
          actor = await resolvePersonApprovalActor(sessionCheck.person)
        }
      }
    }
    if (actor === undefined) {
      const adminResolved = await resolveAdminSessionActor(ctx.req)
      if (adminResolved !== undefined) {
        actor = adminResolved.actor
        isConsoleAuth = true
      }
    }
    if (actor === undefined) {
      if (ticketParam === '' && acceptsHtml(ctx.req)) {
        const returnTo = safeAppReturnTo(ctx.url.pathname + ctx.url.search)
        redirect(ctx.res, `/v1/auth/web-login?returnTo=${encodeURIComponent(returnTo)}`)
        return
      }
      throw new HttpError(401, 'unauthorized')
    }
    const lang = pageLanguage(ctx.req.headers['accept-language'], ctx.url.searchParams.get('lang') ?? reqCookies[LANG_COOKIE])
    const zh = lang === 'zh'
    const denyVnc = (code: string, apiMsg: string, zhTitle: string, enTitle: string, zhMsg: string, enMsg: string): boolean => {
      if (acceptsHtml(ctx.req)) {
        sendHtml(ctx.res, 403, messagePage(lang, zh ? zhTitle : enTitle, zh ? zhMsg : enMsg, host()))
        return true
      }
      throw new HttpError(403, code, apiMsg)
    }
    if (actor.isAuditor === true) {
      denyVnc(
        'auditor_readonly',
        'auditor cannot access takeover VNC',
        '无权打开远程接管会话',
        'Remote takeover access denied',
        '安全审计员仅可只读查看记录，不能打开远程接管会话。',
        'Security auditors have read-only access and cannot open remote takeover sessions.',
      )
      return
    }
    const workspace = await webWorkspaceStore.getWorkspaceByDevice(nodeId) ?? await webWorkspaceStore.getWorkspace(nodeId)
    if (
      workspace === undefined
      || workspace.workspace_kind !== 'virtual_desktop'
      || workspace.status !== 'running'
      || workspace.device_id === null
      || workspace.vnc_internal_endpoint === null
      || workspace.vnc_internal_endpoint === ''
    ) {
      denyVnc(
        'vnc_unavailable',
        'virtual desktop VNC is not active',
        '远程接管暂不可用',
        'Remote takeover unavailable',
        '当前云端虚拟桌面未处于运行状态，暂时无法连接远程接管画面。',
        'This cloud virtual desktop is not running, so remote takeover is currently unavailable.',
      )
      return
    }
    if (verifiedTicket !== undefined && verifiedTicket.deviceId !== workspace.device_id) {
      denyVnc(
        'forbidden',
        'ticket does not match target virtual desktop',
        '无权访问该远程接管会话',
        'Remote takeover access denied',
        '该接管凭证与目标虚拟桌面不匹配，请从工作台重新打开。',
        'This takeover ticket does not match the target virtual desktop. Reopen it from the workbench.',
      )
      return
    }
    const effectiveApprovalId = requestedApprovalId ?? verifiedTicket?.approvalId
    const approval = await approvalStore.findActiveTakeoverForDevice(workspace.device_id, effectiveApprovalId)
    if (approval === undefined || approval.user_id !== workspace.user_id || approval.device_id !== workspace.device_id) {
      denyVnc(
        'forbidden',
        'no active takeover approval for this virtual desktop',
        '接管请求已结束或不存在',
        'Takeover request unavailable',
        '该远程接管请求已结束、超时或不存在，请返回工作台或控制台刷新查看。',
        'This remote takeover request has ended, expired, or does not exist. Return to your workbench or console to refresh.',
      )
      return
    }
    const runTriggeredBy = approval.run_id !== null ? (await automationStore.getRun(approval.run_id))?.triggered_by ?? null : null
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(approval.user_id)
    if (!approvalStore.canAccessTakeoverVnc(approval, subjectAccountKind, runTriggeredBy, actor)) {
      denyVnc(
        'forbidden',
        'not authorized to open takeover VNC',
        '无权访问该远程接管会话',
        'Remote takeover access denied',
        '当前账号无权打开该远程接管会话。',
        'Your account is not permitted to open this remote takeover session.',
      )
      return
    }
    const devRow = await db.get<{ hostname: string | null }>(
      'SELECT hostname FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, workspace.device_id],
    )
    const rawHost = devRow?.hostname ?? ''
    const deviceLabel = rawHost === '' || rawHost.startsWith('workspace-')
      ? (zh ? '云端虚拟桌面' : 'Cloud virtual desktop')
      : rawHost
    const canDecide = approvalStore.canDecideApproval(approval, subjectAccountKind, actor, 'resume')
    const decisionEndpoint = isConsoleAuth
      ? `/admin/api/approvals/${encodeURIComponent(approval.id)}/decision`
      : `/v1/approvals/${encodeURIComponent(approval.id)}/decision`
    if (authViaQueryTicket && verifiedTicket !== undefined) {
      const nowMs = Date.now()
      const expiresAtMs = Number(approval.expires_at)
      const maxAge = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000))
      const sessionCookieValue = signVncLaunchTicket(config.secret, {
        v: 1,
        tenantId: store.tenantId,
        userId: verifiedTicket.userId,
        deviceId: workspace.device_id,
        approvalId: approval.id,
        iat: nowMs,
        exp: expiresAtMs,
      })
      setCookie(ctx.res, vncSessionCookieName(approval.id), sessionCookieValue, {
        secure: secureCookies,
        maxAge,
        path: '/v1/',
        sameSite: 'Strict',
      })
    }
    const html = renderVncTakeoverPage({
      lang,
      deviceId: workspace.device_id,
      deviceLabel,
      approvalId: approval.id,
      reason: approval.reason,
      expiresAtMs: Number(approval.expires_at),
      decisionEndpoint,
      canDecide,
    })
    ctx.res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': VNC_VIEWER_CSP,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    })
    ctx.res.end(html)
  })

  const encodeTsIdCursor = (ts: number, id: string): string =>
    Buffer.from(JSON.stringify({ t: ts, i: id }), 'utf8').toString('base64url')

  const decodeTsIdCursor = (raw: string | null | undefined): { ts: number; id: string } | undefined => {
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

  const PERSONAL_SCHEDULES_RESPONSE_MAX_BYTES = 384 * 1024

  router.get(API.schedules, async (ctx) => {
    const { person } = await device(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 200, 1, 200)
    const cursor = decodeTsIdCursor(ctx.url.searchParams.get('cursor'))
    const sourceDeviceId = ctx.url.searchParams.get('sourceDeviceId')?.trim() || undefined
    const [ownRaw, ownedServiceJobs, summary] = await Promise.all([
      automationStore.listPersonalJobsByOwner(person.id, {
        ...(sourceDeviceId !== undefined ? { sourceDeviceId } : {}),
        ...(cursor !== undefined ? { cursor: { updatedAt: cursor.ts, id: cursor.id } } : {}),
        limit: limit + 1,
      }),
      automationStore.listManagedJobsByServiceOwner(person.id),
      automationStore.summarizePersonalJobDevices(person.id),
    ])
    const hasMoreFromDb = ownRaw.length > limit
    const candidateRows = ownRaw.slice(0, limit)
    const schedules: Array<{
      id: string
      name: string
      sourceDeviceId: string | null
      externalScheduleId: string | null
      scheduleKind: ScheduleKind
      scheduleExpr: string
      timeZone: string
      enabled: boolean
      nextRunAt: string | null
      lastRunStatus: string | null
    }> = []
    let usedBytes = 0
    let truncatedByBytes = false
    let lastIncludedRow: (typeof candidateRows)[number] | undefined
    for (const j of candidateRows) {
      const item = {
        id: j.id,
        name: j.name,
        sourceDeviceId: j.source_device_id,
        externalScheduleId: j.external_schedule_id,
        scheduleKind: j.schedule_kind,
        scheduleExpr: j.schedule_expr,
        timeZone: j.time_zone,
        enabled: j.enabled === 1,
        nextRunAt: toSafeIsoString(j.next_run_at),
        lastRunStatus: j.last_run_status,
      }
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
      if (schedules.length > 0 && usedBytes + itemBytes > PERSONAL_SCHEDULES_RESPONSE_MAX_BYTES) {
        truncatedByBytes = true
        break
      }
      schedules.push(item)
      usedBytes += itemBytes
      lastIncludedRow = j
    }
    const hasMore = hasMoreFromDb || truncatedByBytes || schedules.length < candidateRows.length
    const nextCursor = hasMore && lastIncludedRow !== undefined
      ? encodeTsIdCursor(Number(lastIncludedRow.updated_at), lastIncludedRow.id)
      : null
    sendJson(ctx.res, 200, {
      schedules,
      ownedServiceJobs: ownedServiceJobs.map((j) => ({
        id: j.id,
        name: j.name,
        serviceAccountId: j.owner_user_id,
        serviceAccountName: j.serviceAccountName,
        scheduleKind: j.schedule_kind,
        scheduleExpr: j.schedule_expr,
        timeZone: j.time_zone,
        enabled: j.enabled === 1,
        nextRunAt: toSafeIsoString(j.next_run_at),
        lastRunStatus: j.last_run_status,
      })),
      hasMore,
      nextCursor,
      totalCount: summary.totalCount,
      sourceDevices: summary.sourceDevices,
    })
  })

  const formatMemberRunBase = (
    r: NonNullable<Awaited<ReturnType<typeof automationStore.getRun>>>,
    protocol = PROTOCOL_VERSION,
  ) => {
    const legacy = protocol < 18
    const mappedStatus = legacy && r.status === 'handed_off' ? 'cancelled' : r.status
    const mappedTrigger = legacy && r.trigger_kind === 'escalation_resume' ? 'remote' : r.trigger_kind
    const mappedError = legacy && r.status === 'handed_off' && (r.error_summary === null || r.error_summary === '')
      ? 'handed_off_to_virtual_desktop'
      : r.error_summary
    return {
      ...r,
      status: mappedStatus,
      trigger_kind: mappedTrigger,
      error_summary: mappedError,
      parentRunId: r.parent_run_id ?? null,
      handedOffToRunId: r.handed_off_to_run_id ?? null,
      gateway_key_sealed: undefined,
      gateway_key_hash: undefined,
      lease_token: undefined,
    }
  }

  const MAX_MEMBER_RUN_LIST_PROMPT_CHARS = 512
  const MAX_MEMBER_RUN_LIST_ERROR_CHARS = 512
  const MAX_MEMBER_RUNS_LIST_BYTES = 768 * 1024

  const parseRunListCursor = (raw: string | null): { queuedAt: number; id: string } | undefined => {
    if (raw === null || raw.trim() === '') return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8'))
    } catch (_badCursor) {
      // Malformed cursor query parameter is rejected cleanly.
      throw new HttpError(400, 'invalid_cursor', 'invalid pagination cursor')
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'invalid_cursor', 'invalid pagination cursor')
    }
    const rec = parsed as Record<string, unknown>
    if (typeof rec['q'] !== 'number' || !Number.isSafeInteger(rec['q']) || rec['q'] < 0 || typeof rec['i'] !== 'string' || rec['i'].trim() === '') {
      throw new HttpError(400, 'invalid_cursor', 'invalid pagination cursor')
    }
    return { queuedAt: rec['q'], id: rec['i'].trim() }
  }

  const encodeRunListCursor = (row: { queued_at: number; id: string }): string =>
    Buffer.from(JSON.stringify({ q: Number(row.queued_at), i: row.id }), 'utf8').toString('base64url')

  const formatMemberRunListItem = (
    r: NonNullable<Awaited<ReturnType<typeof automationStore.getRun>>>,
    protocol = PROTOCOL_VERSION,
  ) => {
    const legacy = protocol < 18
    const mappedStatus = legacy && r.status === 'handed_off' ? 'cancelled' : r.status
    const mappedTrigger = legacy && r.trigger_kind === 'escalation_resume' ? 'remote' : r.trigger_kind
    const rawError = legacy && r.status === 'handed_off' && (r.error_summary === null || r.error_summary === '')
      ? 'handed_off_to_virtual_desktop'
      : r.error_summary
    const promptTruncated = r.prompt.length > MAX_MEMBER_RUN_LIST_PROMPT_CHARS
    const promptPreview = promptTruncated ? r.prompt.slice(0, MAX_MEMBER_RUN_LIST_PROMPT_CHARS) : r.prompt
    const errorPreview = rawError !== null && rawError.length > MAX_MEMBER_RUN_LIST_ERROR_CHARS
      ? rawError.slice(0, MAX_MEMBER_RUN_LIST_ERROR_CHARS)
      : rawError
    return {
      id: r.id,
      tenant_id: r.tenant_id,
      job_id: r.job_id,
      trigger_kind: mappedTrigger,
      triggered_by: r.triggered_by,
      user_id: r.user_id,
      runner_id: r.runner_id,
      device_id: r.device_id,
      target_workspace_id: r.target_workspace_id ?? null,
      parent_run_id: r.parent_run_id ?? null,
      handed_off_to_run_id: r.handed_off_to_run_id ?? null,
      parentRunId: r.parent_run_id ?? null,
      handedOffToRunId: r.handed_off_to_run_id ?? null,
      security_profile: r.security_profile,
      permission_mode: r.permission_mode ?? null,
      timeout_seconds: r.timeout_seconds ?? null,
      dsh_session_id: r.dsh_session_id,
      dshSessionId: r.dsh_session_id ?? null,
      im_provider: r.im_provider ?? null,
      imProvider: r.im_provider ?? null,
      im_session_id: r.im_session_id ?? null,
      imSessionId: r.im_session_id ?? null,
      prompt: promptPreview,
      promptTruncated,
      final_reply_text: null,
      hasFinalReply: typeof r.final_reply_text === 'string' && r.final_reply_text.trim() !== '',
      status: mappedStatus,
      attempt: r.attempt,
      max_attempts: r.max_attempts,
      exit_code: r.exit_code,
      exit_signal: r.exit_signal,
      timed_out: r.timed_out,
      cancelled: r.cancelled,
      final_reason: r.final_reason,
      error_summary: errorPreview,
      queued_at: r.queued_at,
      started_at: r.started_at,
      finished_at: r.finished_at,
      input_tokens: r.input_tokens,
      cache_read_tokens: r.cache_read_tokens,
      output_tokens: r.output_tokens,
      cost_micros: r.cost_micros,
      mcp_calls: r.mcp_calls,
      denial_count: r.denial_count,
    }
  }

  router.get(API.runs, async (ctx) => {
    const { person, protocol } = await device(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 200)
    const statusFilter = ctx.url.searchParams.get('status') ?? undefined
    const deviceIdFilter = ctx.url.searchParams.get('deviceId')?.trim() || undefined
    const cursor = parseRunListCursor(ctx.url.searchParams.get('cursor'))
    const ownedCursor = parseRunListCursor(ctx.url.searchParams.get('ownedCursor'))
    const ownedServiceAccounts = await automationStore.listOwnedServiceAccounts(person.id)
    const ownedServiceIds = ownedServiceAccounts.map((s) => s.id)
    const [rawRuns, ownedSvcResult] = await Promise.all([
      automationStore.listRuns({
        userId: person.id,
        includeTriggeredBy: true,
        excludeUserIds: ownedServiceIds.length > 0 ? ownedServiceIds : undefined,
        status: statusFilter,
        deviceId: deviceIdFilter,
        cursor,
        limit: limit + 1,
      }),
      ownedServiceIds.length > 0
        ? automationStore.listRunsForOwnedServiceAccounts(person.id, {
            status: statusFilter,
            deviceId: deviceIdFilter,
            cursor: ownedCursor,
            limit: limit + 1,
          })
        : Promise.resolve({ runs: [], serviceNameById: new Map<string, string>() }),
    ])
    let hasMore = rawRuns.length > limit
    const runs = hasMore ? rawRuns.slice(0, limit) : rawRuns
    let ownedServiceHasMore = ownedSvcResult.runs.length > limit
    const ownedServiceRuns = ownedServiceHasMore ? ownedSvcResult.runs.slice(0, limit) : ownedSvcResult.runs
    const ownedSvcRunIds = new Set(ownedServiceRuns.map((r) => r.id))
    const personalRuns = runs.filter((r) => !ownedSvcRunIds.has(r.id))
    const allRuns = [...personalRuns, ...ownedServiceRuns]
    const deviceIds = [...new Set(allRuns.map((r) => r.device_id).filter((v): v is string => v !== null))]
    const ownedJobIds = [...new Set(ownedServiceRuns.map((r) => r.job_id).filter((v): v is string => v !== null))]
    const [deviceRows, ownedJobs, queueDiagByRun] = await Promise.all([
      deviceIds.length > 0
        ? db.all<{ id: string; hostname: string | null }>(
            `SELECT id, hostname FROM devices WHERE tenant_id = $1 AND id IN (${deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [store.tenantId, ...deviceIds],
          )
        : Promise.resolve([] as Array<{ id: string; hostname: string | null }>),
      ownedJobIds.length > 0
        ? db.all<{ id: string; name: string }>(
            `SELECT id, name FROM scheduled_jobs WHERE tenant_id = $1 AND id IN (${ownedJobIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [store.tenantId, ...ownedJobIds],
          )
        : Promise.resolve([] as Array<{ id: string; name: string }>),
      automationStore.diagnoseQueuedRuns(allRuns),
    ])
    const deviceById = new Map(deviceRows.map((d) => [d.id, d.hostname ?? d.id]))
    const jobNameById = new Map(ownedJobs.map((j) => [j.id, j.name]))
    const runIds = [...new Set(allRuns.map((r) => r.id))]
    const artRows = runIds.length > 0
      ? await db.all<{ id: string; run_id: string; rel_path: string; size_bytes: number; mime_type: string | null }>(
          `SELECT id, run_id, rel_path, size_bytes, mime_type FROM task_run_artifacts WHERE tenant_id = $1 AND run_id IN (${runIds.map((_, i) => '$' + String(i + 2)).join(', ')}) ORDER BY created_at ASC`,
          [store.tenantId, ...runIds],
        )
      : []
    const artsByRun = new Map<string, Array<{ id: string; relPath: string; sizeBytes: number; mimeType: string | null; downloadUrl: string }>>()
    for (const a of artRows) {
      const list = artsByRun.get(a.run_id) ?? []
      list.push({
        id: a.id,
        relPath: a.rel_path,
        sizeBytes: Number(a.size_bytes),
        mimeType: a.mime_type,
        downloadUrl: `${API.artifacts}/${encodeURIComponent(a.id)}`,
      })
      artsByRun.set(a.run_id, list)
    }
    const formatItem = (r: typeof allRuns[number], extra?: { serviceAccountId: string; serviceAccountName: string; jobName: string | null }) => {
      const base = formatMemberRunListItem(r, protocol)
      return {
        ...base,
        ...(extra ?? {}),
        deviceId: r.device_id,
        targetDeviceId: r.device_id,
        deviceName: r.device_id !== null ? (deviceById.get(r.device_id) ?? r.device_id) : null,
        triggerKind: base.trigger_kind,
        errorSummary: base.error_summary,
        queueDiagnostic: queueDiagByRun.get(r.id) ?? null,
        queuedAt: new Date(Number(r.queued_at)).toISOString(),
        startedAt: r.started_at !== null ? new Date(Number(r.started_at)).toISOString() : null,
        finishedAt: r.finished_at !== null ? new Date(Number(r.finished_at)).toISOString() : null,
        artifacts: artsByRun.get(r.id) ?? [],
        timedOut: r.timed_out === 1,
        cancelled: r.cancelled === 1,
      }
    }
    const formattedPersonal = personalRuns.map((r) => formatItem(r))
    const formattedOwned = ownedServiceRuns.map((r) => formatItem(r, {
      serviceAccountId: r.user_id,
      serviceAccountName: ownedSvcResult.serviceNameById.get(r.user_id) ?? r.user_id,
      jobName: r.job_id !== null ? (jobNameById.get(r.job_id) ?? r.job_id) : null,
    }))
    // Enforce server-side response byte budget so list responses never exceed the desktop 1 MiB cap.
    let usedBytes = 256
    let personalBudgetTruncated = false
    const keptPersonal: typeof formattedPersonal = []
    const keptOwned: typeof formattedOwned = []
    for (const item of formattedPersonal) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
      if (keptPersonal.length > 0 && usedBytes + itemBytes > MAX_MEMBER_RUNS_LIST_BYTES) {
        hasMore = true
        personalBudgetTruncated = true
        break
      }
      keptPersonal.push(item)
      usedBytes += itemBytes
    }
    for (const item of formattedOwned) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2
      if (keptOwned.length > 0 && usedBytes + itemBytes > MAX_MEMBER_RUNS_LIST_BYTES) {
        ownedServiceHasMore = true
        break
      }
      keptOwned.push(item)
      usedBytes += itemBytes
    }
    // Use the raw pre-filter tail row when no byte truncation occurred so pages filtered completely into ownedSvcRunIds still advance.
    const personalCursorAnchor = personalBudgetTruncated && keptPersonal.length > 0
      ? keptPersonal[keptPersonal.length - 1]
      : (runs.length > 0 ? runs[runs.length - 1] : undefined)
    const lastOwned = keptOwned.length > 0 ? keptOwned[keptOwned.length - 1] : undefined
    sendJson(ctx.res, 200, {
      runs: keptPersonal,
      ownedServiceRuns: keptOwned,
      hasMore,
      nextCursor: hasMore && personalCursorAnchor !== undefined ? encodeRunListCursor(personalCursorAnchor) : null,
      ownedServiceHasMore,
      ownedServiceNextCursor: ownedServiceHasMore && lastOwned !== undefined ? encodeRunListCursor(lastOwned) : null,
    })
  })

  router.post(API.runs, async (ctx) => {
    const { person, body, protocol } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const targetCloudWorkspace = payload['targetCloudWorkspace'] === true
    const rawTargetDeviceId = typeof payload['targetDeviceId'] === 'string' ? payload['targetDeviceId'].trim() : ''
    const isOnDemandCloud = targetCloudWorkspace || rawTargetDeviceId === ON_DEMAND_CLOUD_WORKSPACE_NODE_ID
    const prompt = typeof payload['prompt'] === 'string' ? payload['prompt'] : ''
    const dshSessionId = typeof payload['dshSessionId'] === 'string' ? payload['dshSessionId'].trim() : undefined
    const permissionMode = typeof payload['permissionMode'] === 'string' ? payload['permissionMode'] as TaskRunPermissionMode : undefined
    const timeoutSeconds = typeof payload['timeoutSeconds'] === 'number' && Number.isFinite(payload['timeoutSeconds'])
      ? payload['timeoutSeconds']
      : undefined

    const wakeWorkspaceWithCompensation = (
      ws: NonNullable<Awaited<ReturnType<typeof webWorkspaceStore.getWorkspace>>>,
      runId: string,
    ): void => {
      if (orchestratorClient === undefined) return
      const needsWake = ws.status === 'sleeping'
        || ws.status === 'error'
        || ws.status === 'starting'
        || ws.device_id === null
        || (ws.status === 'running' && (ws.internal_endpoint === null || ws.internal_endpoint === ''))
      if (!needsWake) return
      void webProxy.ensureWorkspaceRunning(ws, ws.device_id === null ? { forceVerify: true } : undefined)
        .catch(async (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err)
          await automationStore.markQueuedRunFailed(
            runId,
            'workspace_wake_failed',
            `Cloud workspace failed to start: ${message}`,
          ).catch(() => undefined)
        })
    }

    if (isOnDemandCloud) {
      const wsPolicy = await composer.effectiveWorkspacePolicy(person)
      if (!wsPolicy.cloudExecutionEnabled) {
        throw new HttpError(403, 'cloud_execution_disabled', 'Hosted cloud workspace execution is disabled by your organisation policy')
      }
      if (orchestratorClient === undefined) {
        throw new HttpError(503, 'orchestrator_not_configured', 'Hosted workspace orchestrator is not configured')
      }
      let ws = await webWorkspaceStore.getWorkspaceByUser(person.id)
      if (ws === undefined) {
        const tierSpec = resolveWorkspaceTierSpec(config, wsPolicy.defaultKind)
        ws = await webWorkspaceStore.getOrCreateWorkspace(person.id, {
          diskQuotaBytes: tierSpec.diskQuotaBytes,
          memoryLimitBytes: tierSpec.memoryLimitBytes,
          workspaceKind: wsPolicy.defaultKind,
        })
      }
      if (ws.device_id === null && dshSessionId !== undefined && dshSessionId !== '') {
        throw new HttpError(400, 'session_requires_enrolled_device', 'cannot attach session before cloud workspace completes initial bootstrap')
      }
      const run = await automationStore.createMemberRun({
        userId: person.id,
        triggeredBy: person.id,
        ...(ws.device_id !== null ? { targetDeviceId: ws.device_id } : {}),
        targetWorkspaceId: ws.id,
        prompt,
        triggerKind: 'remote',
        ...(dshSessionId !== undefined && dshSessionId !== '' ? { dshSessionId } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      })
      wakeWorkspaceWithCompensation(ws, run.id)
      sendJson(ctx.res, 201, formatMemberRunBase(run, protocol))
      return
    }

    const wsByDevice = rawTargetDeviceId !== '' ? await webWorkspaceStore.getWorkspaceByDevice(rawTargetDeviceId) : undefined
    if (wsByDevice !== undefined) {
      const wsPolicy = await composer.effectiveWorkspacePolicy(person)
      if (!wsPolicy.cloudExecutionEnabled) {
        throw new HttpError(403, 'cloud_execution_disabled', 'Hosted cloud workspace execution is disabled by your organisation policy')
      }
    }
    const run = await automationStore.createMemberRun({
      userId: person.id,
      triggeredBy: person.id,
      targetDeviceId: rawTargetDeviceId,
      ...(wsByDevice !== undefined ? { targetWorkspaceId: wsByDevice.id } : {}),
      prompt,
      triggerKind: 'remote',
      ...(dshSessionId !== undefined && dshSessionId !== '' ? { dshSessionId } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    })
    if (wsByDevice !== undefined) {
      wakeWorkspaceWithCompensation(wsByDevice, run.id)
    }
    sendJson(ctx.res, 201, formatMemberRunBase(run, protocol))
  })

  const ACTIVE_DETAIL_USAGE_STATUSES = new Set(['leased', 'running', 'awaiting_approval', 'awaiting_takeover'])
  const shouldFetchLiveRunUsage = (r: { status: string; input_tokens: number; cache_read_tokens: number; output_tokens: number }): boolean => (
    r.status !== 'queued'
    && (
      ACTIVE_DETAIL_USAGE_STATUSES.has(r.status)
      || (Number(r.input_tokens) === 0 && Number(r.cache_read_tokens) === 0 && Number(r.output_tokens) === 0)
    )
  )
  const overlayLiveRunUsage = <T extends {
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

  router.get(API.runs + '/:id', async (ctx) => {
    const { person, protocol } = await device(ctx)
    const runId = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const isOwnedService = run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedService) {
      throw new HttpError(403, 'forbidden')
    }
    const channel = ctx.url.searchParams.get('channel') ?? undefined
    const eventOrder: 'asc' | 'desc' = (ctx.url.searchParams.get('eventOrder') ?? ctx.url.searchParams.get('order')) === 'desc' ? 'desc' : 'asc'
    const eventLimit = parseBoundedInt(
      ctx.url.searchParams.get('eventLimit') ?? ctx.url.searchParams.get('limit'),
      200,
      1,
      500,
    )
    const eventCursor = decodeRunEventCursor(ctx.url.searchParams.get('eventCursor'))
    const includePayload = ctx.url.searchParams.get('includePayload') === '1'
    const actor = await resolvePersonApprovalActor(person)
    const [rawEvents, totalEventCount, artifacts, approvals, queueDiagByRun, liveUsage] = await Promise.all([
      automationStore.listRunEvents(runId, {
        ...(channel !== undefined ? { channel } : {}),
        order: eventOrder,
        ...(eventCursor !== undefined ? { cursor: eventCursor } : {}),
        limit: eventLimit + 1,
      }),
      automationStore.countRunEvents(runId, channel),
      automationStore.listRunArtifacts(runId),
      approvalStore.listApprovals({
        runId,
        userId: person.id,
        approverUserId: person.id,
        ownedServiceAccountIds: actor.ownedServiceAccountIds,
        limit: 50,
      }),
      automationStore.diagnoseQueuedRuns([run]),
      shouldFetchLiveRunUsage(run) ? automationStore.summarizeRunUsage(run.id) : Promise.resolve(undefined),
    ])
    const { events, eventsMeta } = projectRunEventsPage(rawEvents, {
      limit: eventLimit,
      totalCount: totalEventCount,
      order: eventOrder,
      maxBytes: DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES,
      inlinePayloadMaxBytes: DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
      includePayload,
    })
    sendJson(ctx.res, 200, {
      run: {
        ...overlayLiveRunUsage(formatMemberRunBase(run, protocol), liveUsage),
        queueDiagnostic: queueDiagByRun.get(run.id) ?? null,
        timedOut: run.timed_out === 1,
        cancelled: run.cancelled === 1,
      },
      events,
      eventsMeta,
      artifacts: artifacts.map((a) => ({
        ...a,
        sizeBytes: Number(a.size_bytes),
        downloadUrl: API.artifacts + '/' + encodeURIComponent(a.id),
      })),
      approvals,
    })
  })

  router.get(API.runs + '/:id/events', async (ctx) => {
    const { person } = await device(ctx)
    const runId = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const isOwnedService = run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedService) {
      throw new HttpError(403, 'forbidden')
    }
    const channel = ctx.url.searchParams.get('channel') ?? undefined
    const order: 'asc' | 'desc' = ctx.url.searchParams.get('order') === 'desc' ? 'desc' : 'asc'
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 200, 1, 500)
    const cursor = decodeRunEventCursor(ctx.url.searchParams.get('cursor'))
    const includePayload = ctx.url.searchParams.get('includePayload') === '1'
    const [rawEvents, totalEventCount] = await Promise.all([
      automationStore.listRunEvents(runId, {
        ...(channel !== undefined ? { channel } : {}),
        order,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: limit + 1,
      }),
      automationStore.countRunEvents(runId, channel),
    ])
    const page = projectRunEventsPage(rawEvents, {
      limit,
      totalCount: totalEventCount,
      order,
      maxBytes: DEFAULT_RUN_EVENTS_PAGE_MAX_BYTES,
      inlinePayloadMaxBytes: DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
      includePayload,
    })
    sendJson(ctx.res, 200, page)
  })

  router.get(API.runs + '/:id/events/:eventId', async (ctx) => {
    const { person } = await device(ctx)
    const runId = ctx.params['id'] ?? ''
    const eventId = ctx.params['eventId'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const isOwnedService = run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedService) {
      throw new HttpError(403, 'forbidden')
    }
    const row = await automationStore.getRunEventById(runId, eventId)
    if (row === undefined) throw new HttpError(404, 'event_not_found')
    sendJson(ctx.res, 200, { event: projectRunEvent(row, { includePayload: true }) })
  })

  router.post(API.runs + '/:id/cancel', async (ctx) => {
    const { person, body, protocol } = await device(ctx, { touchActivity: true })
    const runId = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const canCancelOwnedSvc = person.role !== 'auditor' && person.role !== 'secadmin'
      && run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run.user_id !== person.id && run.triggered_by !== person.id && !canCancelOwnedSvc) {
      throw new HttpError(403, 'forbidden')
    }
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const reason = typeof payload['reason'] === 'string' && payload['reason'].trim() !== ''
      ? payload['reason'].trim().slice(0, 200)
      : 'user_cancelled'
    const cancelled = await automationStore.cancelRun(runId, person.id, reason, 'user')
    sendJson(ctx.res, 200, formatMemberRunBase(cancelled, protocol))
  })

  router.post(API.deviceRunsEmergencyStop, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const reason = typeof payload['reason'] === 'string' && payload['reason'].trim() !== ''
      ? payload['reason'].trim().slice(0, 128)
      : 'emergency_stop'
    const result = await automationStore.emergencyStopDeviceRuns(deviceId, person.id, reason)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'device.emergency_stop',
      target: deviceId,
      detail: {
        reason,
        cancelled: result.cancelled,
        remainingActive: result.remainingActive,
        failedCount: result.failedRunIds.length,
      },
    })
    sendJson(ctx.res, 200, {
      ok: result.failedRunIds.length === 0 && result.remainingActive === 0,
      cancelled: result.cancelled,
      remainingActive: result.remainingActive,
      failedRunIds: result.failedRunIds,
    })
  })

  // Hosted workspace tier inspection, autonomous two-phase escalation & GUI activity.
  router.get(API.workspace, async (ctx) => {
    let person: User | undefined
    const hasDeviceHeaders = bearer(ctx.req) !== undefined && typeof ctx.req.headers[DEVICE_ID_HEADER] === 'string'
    if (hasDeviceHeaders) {
      person = (await device(ctx)).person
    } else {
      const webToken = cookies(ctx.req)[WEB_COOKIE]
      if (webToken !== undefined && webToken !== '') {
        const check = await auth.authenticateWeb(webToken, { touch: true })
        if (check.status === 'ok') person = check.person
      }
    }
    if (person === undefined) throw new HttpError(401, 'unauthorized')
    const [ws, policy, counts] = await Promise.all([
      webWorkspaceStore.getWorkspaceByUser(person.id),
      composer.effectiveWorkspacePolicy(person),
      webWorkspaceStore.countActiveWorkspacesByKind(),
    ])
    const wsKind: WebWorkspaceKind = ws !== undefined
      ? (ws.workspace_kind === 'virtual_desktop' ? 'virtual_desktop' : 'web')
      : policy.defaultKind
    const pendingKind: WebWorkspaceKind | null = ws?.pending_workspace_kind === 'virtual_desktop' || ws?.pending_workspace_kind === 'web'
      ? ws.pending_workspace_kind
      : null
    const summary: MemberWorkspaceSummary = {
      workspaceId: ws?.id ?? null,
      workspaceKind: wsKind,
      pendingWorkspaceKind: pendingKind,
      status: ws?.status ?? null,
      provisioned: ws !== undefined && ws.device_id !== null,
      cloudExecutionEnabled: policy.cloudExecutionEnabled,
      allowedKinds: [...policy.allowedKinds],
      autoEscalate: policy.autoEscalate,
      browserPoolEnabled: policy.browserPoolEnabled && browserGateway.isConfigured(),
      lockedByAdmin: Number(ws?.kind_locked_by_admin ?? 0) === 1,
      virtualDesktopAvailable: config.orchestrator?.virtualDesktopImage !== undefined && policy.allowedKinds.includes('virtual_desktop'),
      quota: {
        webActive: counts.webActive,
        virtualDesktopActive: counts.virtualDesktopActive,
        virtualDesktopMaxActive: config.orchestrator?.virtualDesktopMaxActive ?? 5,
        totalActive: counts.totalActive,
        totalMaxActive: config.orchestrator?.maxActivePerTenant ?? DEFAULT_WEB_MAX_ACTIVE_PER_TENANT,
      },
    }
    sendJson(ctx.res, 200, summary)
  })

  router.post(API.workspaceEscalate, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    if (orchestratorClient === undefined) {
      throw new HttpError(503, 'orchestrator_not_configured', 'Hosted workspace orchestrator is not configured')
    }
    if (config.orchestrator?.virtualDesktopImage === undefined) {
      throw new HttpError(503, 'virtual_desktop_image_not_configured', 'Virtual desktop is not enabled on this server')
    }
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const targetKind = payload['targetKind'] === 'virtual_desktop' ? 'virtual_desktop' : undefined
    if (targetKind === undefined) {
      throw new HttpError(400, 'invalid_target_kind', 'targetKind must be virtual_desktop')
    }
    const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
    if (sessionId === '' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(sessionId)) {
      throw new HttpError(400, 'invalid_session_id', 'valid sessionId is required for escalation')
    }
    const reason = typeof payload['reason'] === 'string' ? payload['reason'].trim().slice(0, 1000) : ''
    if (reason === '') {
      throw new HttpError(400, 'invalid_reason', 'reason is required')
    }
    const currentRunId = typeof payload['currentRunId'] === 'string' && payload['currentRunId'].trim() !== ''
      ? payload['currentRunId'].trim()
      : null
    const customResumePrompt = typeof payload['resumePrompt'] === 'string' && payload['resumePrompt'].trim() !== ''
      ? payload['resumePrompt'].trim().slice(0, 3500)
      : ''
    const completionHeader = `The cloud workspace upgrade to the full virtual desktop (Xvfb + Linux GUI + CUA + timed noVNC takeover) is now COMPLETE and active (reason: ${reason}). Do NOT say that switching or upgrading is still in progress.`
    const resumePrompt = customResumePrompt !== ''
      ? `${completionHeader}\n\n${customResumePrompt}`
      : `${completionHeader} If the user requested a task requiring the virtual desktop, proceed directly with it; if the user only asked to start or open the virtual desktop, confirm that the virtual desktop is now ready and ask what they would like to do next.`

    const policy = await composer.effectiveWorkspacePolicy(person)
    if (!policy.autoEscalate || !policy.allowedKinds.includes('virtual_desktop')) {
      throw new HttpError(403, 'workspace_escalation_forbidden', 'Autonomous escalation to virtual desktop is disabled by policy')
    }

    const vdMaxActive = config.orchestrator.virtualDesktopMaxActive
    const now = Date.now()
    const outcome = await runWithWorkspaceQuotaLock(() =>
      retryTransaction(db, async (tx) => {
        const ws = await tx.get<{
          id: string
          user_id: string
          device_id: string | null
          workspace_kind: string
          kind_locked_by_admin: number
          pending_workspace_kind: string | null
          status: string
        }>(
          'SELECT id, user_id, device_id, workspace_kind, kind_locked_by_admin, pending_workspace_kind, status FROM web_workspaces WHERE tenant_id = $1 AND device_id = $2',
          [store.tenantId, deviceId],
        )
        if (ws === undefined || ws.user_id !== person.id) {
          throw new HttpError(403, 'workspace_forbidden', 'escalation must originate from your enrolled managed workspace')
        }
        if (ws.status !== 'running') {
          throw new HttpError(409, 'workspace_not_running', 'Workspace must be running to escalate')
        }
        if (Number(ws.kind_locked_by_admin ?? 0) === 1) {
          throw new HttpError(403, 'workspace_kind_locked', 'Workspace tier is locked by administrator')
        }
        if (ws.pending_workspace_kind !== null) {
          throw new HttpError(409, 'workspace_already_escalating', 'Workspace escalation is already in progress')
        }
        if (ws.workspace_kind === 'virtual_desktop') {
          throw new HttpError(409, 'workspace_already_virtual_desktop', 'Workspace is already running as virtual_desktop')
        }
        if (webProxy.hasActiveVncTunnel(ws.id)) {
          throw new HttpError(409, 'workspace_busy', 'Workspace has an active VNC tunnel')
        }

        let parentRun: {
          id: string
          job_id: string | null
          triggered_by: string | null
          user_id: string
          device_id: string | null
          parent_run_id: string | null
          status: string
          cancelled: number
          gateway_key_sealed: string | null
          im_provider: string | null
          im_chat_id: string | null
          im_account_id: string | null
          im_thread_id: string | null
          im_session_id: string | null
          im_session_version: number | null
          im_reply_handle_json: string | null
          required_labels_json: string
          allowed_models_json: string | null
          default_model: string | null
          allowed_mcp_ids_json: string | null
          allowed_skill_ids_json: string | null
          allowed_kb_space_ids_json: string | null
          kb_preload_files: number
          security_profile: string
          permission_mode: string
          timeout_seconds: number
        } | undefined
        if (currentRunId !== null) {
          parentRun = await tx.get(
            `SELECT id, job_id, triggered_by, user_id, device_id, parent_run_id, status, cancelled, gateway_key_sealed, im_provider, im_chat_id,
                    im_account_id, im_thread_id, im_session_id, im_session_version, im_reply_handle_json,
                    required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
                    allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
                    security_profile, permission_mode, timeout_seconds
             FROM task_runs WHERE tenant_id = $1 AND id = $2`,
            [store.tenantId, currentRunId],
          )
          if (parentRun === undefined || parentRun.user_id !== person.id || parentRun.device_id !== deviceId) {
            throw new HttpError(403, 'forbidden', 'currentRunId does not belong to this workspace')
          }
          if (Number(parentRun.cancelled) === 1) {
            throw new HttpError(409, 'run_cancelled', 'currentRunId has already been cancelled')
          }
          if (parentRun.parent_run_id !== null) {
            throw new HttpError(409, 'workspace_escalation_limit_reached', 'A single task chain may escalate at most once')
          }
          if (parentRun.status !== 'leased' && parentRun.status !== 'running') {
            throw new HttpError(409, 'run_not_active', 'currentRunId is not actively running')
          }
        }

        const otherRuns = currentRunId !== null
          ? await tx.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM task_runs
               WHERE tenant_id = $1
                 AND (device_id = $2 OR target_workspace_id = $3)
                 AND id <> $4
                 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
              [store.tenantId, deviceId, ws.id, currentRunId],
            )
          : await tx.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM task_runs
               WHERE tenant_id = $1
                 AND (device_id = $2 OR target_workspace_id = $3)
                 AND status IN ('queued', 'leased', 'running', 'awaiting_approval', 'awaiting_takeover')`,
              [store.tenantId, deviceId, ws.id],
            )
        if (Number(otherRuns?.n ?? 0) > 0) {
          throw new HttpError(409, 'workspace_busy', 'Workspace has other queued or active runs')
        }

        const pendingApprovals = await tx.get<{ n: number }>(
          "SELECT COUNT(*) AS n FROM approval_requests WHERE tenant_id = $1 AND device_id = $2 AND status = 'pending' AND expires_at > $3",
          [store.tenantId, deviceId, now],
        )
        if (Number(pendingApprovals?.n ?? 0) > 0) {
          throw new HttpError(409, 'workspace_busy', 'Workspace has pending approval requests')
        }

        const counts = await webWorkspaceStore.countActiveWorkspacesByKind(tx)
        if (counts.virtualDesktopActive >= vdMaxActive) {
          throw new HttpError(429, 'workspace_tier_quota_exceeded', 'Virtual desktop active concurrency quota reached')
        }

        await tx.run(
          'UPDATE web_workspaces SET pending_workspace_kind = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4',
          ['virtual_desktop', now, store.tenantId, ws.id],
        )
        await tx.run(
          `INSERT INTO session_catalog (tenant_id, user_id, device_id, dsh_session_id, title, workspace_label, preset, turn_count, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, NULL, NULL, 1, $6, NULL)
           ON CONFLICT (tenant_id, user_id, device_id, dsh_session_id) DO NOTHING`,
          [store.tenantId, person.id, deviceId, sessionId, 'Escalated session', now],
        )

        const resumeRunId = newId('run')
        await tx.run(
          `INSERT INTO task_runs (
             id, tenant_id, job_id, trigger_kind, triggered_by, user_id, runner_id, device_id, target_workspace_id,
             parent_run_id, handed_off_to_run_id, im_provider, im_chat_id, im_account_id, im_thread_id, im_session_id, im_session_version, im_reply_handle_json,
             required_labels_json, allowed_models_json, default_model, allowed_mcp_ids_json,
             allowed_skill_ids_json, allowed_kb_space_ids_json, kb_preload_files,
             security_profile, permission_mode, timeout_seconds, gateway_key_sealed, gateway_key_hash, dsh_session_id,
             prompt, status, attempt, max_attempts, queued_at
           ) VALUES ($1, $2, $3, 'escalation_resume', $4, $5, NULL, $6, $7, $8, NULL, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, NULL, NULL, $26, $27, 'queued', 0, 1, $28)`,
          [
            resumeRunId,
            store.tenantId,
            parentRun?.job_id ?? null,
            parentRun?.triggered_by ?? person.id,
            person.id,
            deviceId,
            ws.id,
            parentRun?.id ?? null,
            parentRun?.im_provider ?? null,
            parentRun?.im_chat_id ?? null,
            parentRun?.im_account_id ?? null,
            parentRun?.im_thread_id ?? null,
            parentRun?.im_session_id ?? null,
            parentRun?.im_session_version ?? null,
            parentRun?.im_reply_handle_json ?? null,
            parentRun?.required_labels_json ?? '[]',
            parentRun?.allowed_models_json ?? null,
            parentRun?.default_model ?? null,
            parentRun?.allowed_mcp_ids_json ?? null,
            parentRun?.allowed_skill_ids_json ?? null,
            parentRun?.allowed_kb_space_ids_json ?? null,
            parentRun?.kb_preload_files ?? 0,
            parentRun?.security_profile ?? 'strict',
            parentRun?.permission_mode ?? 'workspace-write',
            parentRun?.timeout_seconds ?? 1800,
            sessionId,
            resumePrompt,
            now,
          ],
        )

        if (parentRun?.im_session_id !== undefined && parentRun.im_session_id !== null && parentRun.im_session_id !== '') {
          await tx.run(
            'UPDATE im_chat_sessions SET active_run_id = $1, last_run_id = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND active_run_id = $5',
            [resumeRunId, now, store.tenantId, parentRun.im_session_id, parentRun.id],
          )
        }

        if (parentRun !== undefined) {
          const updatedParent = await tx.run(
            `UPDATE task_runs
             SET status = 'handed_off',
                 handed_off_to_run_id = $1,
                 final_reason = 'handed_off_to_virtual_desktop',
                 finished_at = $2,
                 lease_token = NULL,
                 lease_expires_at = NULL
             WHERE tenant_id = $3 AND id = $4 AND status IN ('leased', 'running') AND cancelled = 0`,
            [resumeRunId, now, store.tenantId, parentRun.id],
          )
          if (updatedParent !== 1) {
            throw new HttpError(409, 'run_not_active', 'currentRunId is no longer active for handoff')
          }
        }

        return {
          workspaceId: ws.id,
          resumeRunId,
          parentRunId: parentRun?.id ?? null,
          parentGatewayKeySealed: parentRun?.gateway_key_sealed ?? null,
          imProvider: parentRun?.im_provider ?? null,
          imChatId: parentRun?.im_chat_id ?? null,
          imAccountId: parentRun?.im_account_id ?? null,
          imThreadId: parentRun?.im_thread_id ?? null,
          imSessionId: parentRun?.im_session_id ?? null,
          imReplyHandleJson: parentRun?.im_reply_handle_json ?? null,
        }
      }),
    )

    if (outcome.parentRunId !== null) {
      await automationStore.finalizeHandedOffParentRun(outcome.parentRunId, outcome.parentGatewayKeySealed).catch(() => undefined)
    }

    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: 'workspace.agent_escalated',
      target: outcome.workspaceId,
      detail: {
        deviceId,
        sessionId,
        currentRunId: currentRunId ?? '',
        resumeRunId: outcome.resumeRunId,
        reason: reason.slice(0, 240),
      },
    })

    void imOutbound.notifyWorkspaceEscalating({
      imProvider: outcome.imProvider,
      imChatId: outcome.imChatId,
      imAccountId: outcome.imAccountId,
      imThreadId: outcome.imThreadId,
      imSessionId: outcome.imSessionId,
      replyHandleJson: outcome.imReplyHandleJson,
      streamKey: `run:${outcome.parentRunId ?? outcome.resumeRunId}`,
    }).catch(() => undefined)

    clearEscalationTimer(outcome.workspaceId)
    const fallbackTimer = setTimeout(() => {
      escalationFallbackTimers.delete(outcome.workspaceId)
      void executeEscalationSwap(outcome.workspaceId, outcome.resumeRunId)
    }, 5_000)
    fallbackTimer.unref()
    escalationFallbackTimers.set(outcome.workspaceId, fallbackTimer)

    sendJson(ctx.res, 202, {
      status: 'escalating',
      resumeRunId: outcome.resumeRunId,
    })
  })

  router.post(API.workspaceEscalateAck, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const resumeRunId = typeof payload['resumeRunId'] === 'string' ? payload['resumeRunId'].trim() : ''
    if (resumeRunId === '') throw new HttpError(400, 'invalid_resume_run_id', 'resumeRunId is required')
    const ws = await webWorkspaceStore.getWorkspaceByDevice(deviceId)
    if (ws === undefined || ws.user_id !== person.id) {
      throw new HttpError(403, 'workspace_forbidden')
    }
    if (ws.pending_workspace_kind !== 'virtual_desktop') {
      sendJson(ctx.res, 200, { ok: true, alreadyHandled: true })
      return
    }
    const resumeRun = await automationStore.getRun(resumeRunId)
    if (
      resumeRun === undefined
      || resumeRun.user_id !== person.id
      || resumeRun.target_workspace_id !== ws.id
      || resumeRun.trigger_kind !== 'escalation_resume'
      || resumeRun.status !== 'queued'
    ) {
      throw new HttpError(403, 'forbidden', 'resumeRunId is not a pending escalation_resume run for this workspace')
    }
    clearEscalationTimer(ws.id)
    void executeEscalationSwap(ws.id, resumeRunId)
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post(API.workspaceGuiActivity, async (ctx) => {
    const { person, deviceId } = await device(ctx)
    const ws = await webWorkspaceStore.getWorkspaceByDevice(deviceId)
    if (ws === undefined || ws.user_id !== person.id) {
      throw new HttpError(403, 'workspace_forbidden')
    }
    await webWorkspaceStore.touchGuiActivity(ws.id)
    sendJson(ctx.res, 200, { ok: true })
  })

  // Device-targeted run execution endpoints (computer_node / web_managed / remote-enabled desktop).
  router.post(API.deviceRunsPoll, async (ctx) => {
    const { person, deviceId, body, protocol } = await device(ctx, { touchActivity: true })
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const run = await automationStore.pollNextDeviceRun(deviceId, person.id, {
      skillBlobs: payload['skillBlobs'] !== false,
      protocol,
    })
    sendJson(ctx.res, 200, { run, pollIntervalMs: 3000 })
  })

  router.post(API.deviceRuns + '/:id/heartbeat', async (ctx) => {
    const { deviceId, body } = await device(ctx, { touchActivity: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const statusRaw = payload['status']
    const status = statusRaw === 'running' || statusRaw === 'awaiting_approval' || statusRaw === 'awaiting_takeover'
      ? statusRaw
      : undefined
    const dshSessionId = typeof payload['dshSessionId'] === 'string' && payload['dshSessionId'].trim() !== ''
      ? payload['dshSessionId'].trim()
      : undefined
    const out = await automationStore.heartbeatRun(
      ctx.params['id'] ?? '',
      { kind: 'device', id: deviceId },
      leaseToken,
      { ...(status !== undefined ? { status } : {}), ...(dshSessionId !== undefined ? { dshSessionId } : {}) },
    )
    sendJson(ctx.res, 200, out)
  })

  router.post(API.deviceRuns + '/:id/events', async (ctx) => {
    const { deviceId, body } = await device(ctx, { touchActivity: true, maxBodyBytes: 2 * 1024 * 1024 })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const payload = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    if (!Array.isArray(payload['events'])) throw new HttpError(400, 'invalid_events')
    const out = await automationStore.ingestRunEvents(
      ctx.params['id'] ?? '',
      { kind: 'device', id: deviceId },
      leaseToken,
      payload['events'] as RunnerEventInput[],
    )
    sendJson(ctx.res, 200, out)
  })

  router.post(API.deviceRuns + '/:id/artifacts', async (ctx) => {
    const relPath = ctx.url.searchParams.get('relPath') ?? ''
    const expectedSha256 = typeof ctx.req.headers['x-dsmatrix-content-sha256'] === 'string'
      ? ctx.req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
      : ''
    if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      ctx.req.resume()
      throw new HttpError(400, 'invalid_content_sha256', 'valid x-dsmatrix-content-sha256 header required')
    }
    let verifiedDeviceId: string
    try {
      const verified = await deviceStream(ctx, expectedSha256, { touchActivity: true })
      verifiedDeviceId = verified.deviceId
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const runId = ctx.params['id'] ?? ''
    let normalizedRelPath: string
    try {
      normalizedRelPath = await automationStore.verifyActiveLeaseForArtifact(runId, { kind: 'device', id: verifiedDeviceId }, leaseToken, relPath)
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const mimeType = typeof ctx.req.headers['content-type'] === 'string' ? ctx.req.headers['content-type'] : undefined
    const blob = await putArtifactBlobFromStream(db, store.tenantId, config.artifactsDir, ctx.req, expectedSha256)
    const artifact = await automationStore.attachRunArtifact(runId, { kind: 'device', id: verifiedDeviceId }, leaseToken, normalizedRelPath, blob, mimeType)
    sendJson(ctx.res, 201, {
      id: artifact.id,
      runId: artifact.run_id,
      relPath: artifact.rel_path,
      sha256: artifact.sha256,
      sizeBytes: Number(artifact.size_bytes),
      mimeType: artifact.mime_type,
      createdAt: Number(artifact.created_at),
    })
  })

  router.post(API.deviceRuns + '/:id/complete', async (ctx) => {
    const { deviceId, body } = await device(ctx, { touchActivity: true })
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const rec = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    const payload: RunnerCompleteRequest = {
      ...(typeof rec['dshSessionId'] === 'string' ? { dshSessionId: rec['dshSessionId'] } : {}),
      exitCode: typeof rec['exitCode'] === 'number' && Number.isSafeInteger(rec['exitCode']) ? rec['exitCode'] : null,
      exitSignal: typeof rec['exitSignal'] === 'string' ? rec['exitSignal'] : null,
      timedOut: rec['timedOut'] === true,
      cancelled: rec['cancelled'] === true,
      ...(typeof rec['finalReason'] === 'string' ? { finalReason: rec['finalReason'] } : {}),
      ...(typeof rec['errorSummary'] === 'string' ? { errorSummary: rec['errorSummary'] } : {}),
      ...(typeof rec['assistantReplyText'] === 'string' ? { assistantReplyText: rec['assistantReplyText'] } : {}),
    }
    const out = await automationStore.completeRun(ctx.params['id'] ?? '', { kind: 'device', id: deviceId }, leaseToken, payload)
    sendJson(ctx.res, 200, out)
  })

  const MAX_APPROVAL_SCREENSHOT_BYTES = 10 * 1024 * 1024
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const screenshotUploadWindows = new Map<string, { windowStart: number; count: number }>()
  const checkScreenshotRateLimit = (actorKey: string): void => {
    const now = Date.now()
    const entry = screenshotUploadWindows.get(actorKey)
    if (entry === undefined || now - entry.windowStart >= 60_000) {
      if (screenshotUploadWindows.size > 4096) screenshotUploadWindows.clear()
      screenshotUploadWindows.set(actorKey, { windowStart: now, count: 1 })
      return
    }
    entry.count += 1
    if (entry.count > 60) {
      throw new HttpError(429, 'too_many_requests', 'approval screenshot upload rate limit exceeded')
    }
  }

  // Member remote approvals & screenshot upload/download (/v1/approvals/*).
  router.get(API.approvals, async (ctx) => {
    const { person } = await device(ctx)
    const rawStatus = ctx.url.searchParams.get('status') ?? undefined
    const status = rawStatus !== undefined && (APPROVAL_REQUEST_STATUSES as readonly string[]).includes(rawStatus)
      ? rawStatus as ApprovalRequestStatus
      : undefined
    const runId = ctx.url.searchParams.get('runId') ?? undefined
    const rawSort = ctx.url.searchParams.get('sort')
    const sort: 'expires_asc' | 'created_desc' = rawSort === 'expires_asc' || rawSort === 'created_desc'
      ? rawSort
      : (status === 'pending' ? 'expires_asc' : 'created_desc')
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const cursor = decodeTsIdCursor(ctx.url.searchParams.get('cursor'))
    const actor = await resolvePersonApprovalActor(person)
    const rawApprovals = await approvalStore.listApprovals({
      userId: person.id,
      approverUserId: person.id,
      ownedServiceAccountIds: actor.ownedServiceAccountIds,
      ...(status !== undefined ? { status } : {}),
      ...(runId !== undefined ? { runId } : {}),
      sort,
      ...(cursor !== undefined ? { cursor } : {}),
      limit: limit + 1,
    })
    const hasMore = rawApprovals.length > limit
    const pageRows = rawApprovals.slice(0, limit)
    const approvals = await approvalStore.attachActorCapabilities(pageRows, actor)
    const last = approvals.length > 0 ? approvals[approvals.length - 1] : undefined
    const nextCursor = hasMore && last !== undefined
      ? encodeTsIdCursor(
          sort === 'expires_asc' ? Date.parse(last.expiresAt) : Date.parse(last.createdAt),
          last.id,
        )
      : null
    sendJson(ctx.res, 200, { approvals, hasMore, nextCursor })
  })

  router.post(API.approvals + '/screenshot', async (ctx) => {
    const expectedSha256 = typeof ctx.req.headers['x-dsmatrix-content-sha256'] === 'string'
      ? ctx.req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
      : ''
    if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      ctx.req.resume()
      throw new HttpError(400, 'invalid_content_sha256', 'valid x-dsmatrix-content-sha256 header required')
    }
    let uploaderPerson: User
    try {
      const verified = await deviceStream(ctx, expectedSha256, { touchActivity: true })
      uploaderPerson = verified.person
      checkScreenshotRateLimit(uploaderPerson.id)
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const rawBuf = await readBuffer(ctx.req, MAX_APPROVAL_SCREENSHOT_BYTES)
    if (rawBuf.byteLength < 8 || !rawBuf.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new HttpError(400, 'invalid_screenshot_format', 'approval screenshot must be a valid PNG image')
    }
    const actualSha256 = createHash('sha256').update(rawBuf).digest('hex')
    if (actualSha256 !== expectedSha256) {
      throw new HttpError(400, 'checksum_mismatch', 'screenshot sha256 mismatch')
    }
    const blob = await putArtifactBlobFromBuffer(db, store.tenantId, config.artifactsDir, rawBuf)
    await approvalStore.recordScreenshotUpload(blob.sha256, uploaderPerson.id)
    sendJson(ctx.res, 201, { sha256: blob.sha256, sizeBytes: blob.sizeBytes })
  })

  router.post(API.approvals, async (ctx) => {
    const { person, deviceId, body } = await device(ctx, { touchActivity: true })
    const rec = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>
    // Force deviceId to the authenticated device; reject cross-device spoofing.
    if (typeof rec['deviceId'] === 'string' && rec['deviceId'].trim() !== '' && rec['deviceId'].trim() !== deviceId) {
      throw new HttpError(403, 'forbidden', 'cannot create approval for another device')
    }
    const runId = typeof rec['runId'] === 'string' && rec['runId'].trim() !== '' ? rec['runId'].trim() : null
    if (runId !== null) {
      const runRow = await automationStore.getRun(runId)
      if (runRow === undefined) throw new HttpError(404, 'run_not_found')
      if (runRow.user_id !== person.id) throw new HttpError(403, 'forbidden', 'run belongs to another user')
      if (runRow.device_id !== null && runRow.device_id !== deviceId) {
        throw new HttpError(403, 'forbidden', 'run is bound to a different device')
      }
      if (runRow.status !== 'leased' && runRow.status !== 'running' && runRow.status !== 'awaiting_approval' && runRow.status !== 'awaiting_takeover') {
        throw new HttpError(409, 'run_not_active', 'cannot create approval for inactive run')
      }
    }
    const requestedApprover = typeof rec['approverUserId'] === 'string' && rec['approverUserId'].trim() !== ''
      ? rec['approverUserId'].trim()
      : null
    if (requestedApprover !== null && requestedApprover !== person.id) {
      throw new HttpError(403, 'forbidden', 'member devices cannot assign arbitrary approvers')
    }
    const input: CreateApprovalRequestInput = {
      runId,
      approverUserId: requestedApprover,
      deviceId,
      runnerId: null,
      kind: String(rec['kind'] ?? '') as ApprovalRequestKind,
      toolName: typeof rec['toolName'] === 'string' ? rec['toolName'] : null,
      reason: typeof rec['reason'] === 'string' ? rec['reason'] : '',
      payload: rec['payload'] !== null && typeof rec['payload'] === 'object' && !Array.isArray(rec['payload'])
        ? rec['payload'] as Record<string, unknown>
        : {},
      screenshotSha256: typeof rec['screenshotSha256'] === 'string' ? rec['screenshotSha256'] : null,
      ...(typeof rec['timeoutSeconds'] === 'number' ? { timeoutSeconds: rec['timeoutSeconds'] } : {}),
    }
    const created = await approvalStore.createApproval(person.id, input, Date.now(), {
      uploadedBy: person.id,
      requireActiveExecution: true,
    })
    await store.audit({
      actorType: 'device',
      actorId: person.id,
      action: created.kind === 'desktop_takeover' ? 'takeover.requested' : 'approval.requested',
      target: created.id,
      detail: {
        kind: created.kind,
        toolName: created.toolName ?? '',
        runId: created.runId ?? '',
        deviceId: created.deviceId ?? '',
      },
    })
    // Push async IM card uniformly through imOutbound (full DLP + persistent Outbox).
    const linkedRun = created.runId !== null ? await automationStore.getRun(created.runId) : undefined
    void imOutbound.notifyApprovalCreated(created, linkedRun).catch(() => undefined)
    sendJson(ctx.res, 201, created)
  })

  router.post(API.approvals + '/:id/vnc-ticket', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    if (row.device_id === null || row.kind !== 'desktop_takeover' || row.status !== 'pending' || Number(row.expires_at) <= Date.now()) {
      throw new HttpError(403, 'vnc_unavailable', 'no active desktop takeover for this approval')
    }
    const workspace = await webWorkspaceStore.getWorkspaceByDevice(row.device_id)
    if (
      workspace === undefined
      || workspace.workspace_kind !== 'virtual_desktop'
      || workspace.status !== 'running'
      || workspace.user_id !== row.user_id
      || workspace.vnc_internal_endpoint === null
      || workspace.vnc_internal_endpoint === ''
    ) {
      throw new HttpError(403, 'vnc_unavailable', 'virtual desktop is not running')
    }
    const actor = await resolvePersonApprovalActor(person)
    const runTriggeredBy = row.run_id !== null ? (await automationStore.getRun(row.run_id))?.triggered_by ?? null : null
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.canAccessTakeoverVnc(row, subjectAccountKind, runTriggeredBy, actor)) {
      throw new HttpError(403, 'forbidden')
    }
    const now = Date.now()
    const exp = Math.min(Number(row.expires_at), now + 120_000)
    const ticket = signVncLaunchTicket(config.secret, {
      v: 1,
      tenantId: store.tenantId,
      userId: person.id,
      deviceId: row.device_id,
      approvalId: row.id,
      iat: now,
      exp,
    })
    const url = `${config.publicUrl.replace(/\/+$/u, '')}/v1/computer-nodes/${encodeURIComponent(row.device_id)}/vnc?approvalId=${encodeURIComponent(row.id)}&ticket=${encodeURIComponent(ticket)}`
    sendJson(ctx.res, 200, { ticket, url, expiresAt: new Date(exp).toISOString() })
  })

  router.get(API.approvals + '/:id', async (ctx) => {
    const { person } = await device(ctx)
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor = await resolvePersonApprovalActor(person)
    const isOwnedSvcApproval = actor.ownedServiceAccountIds?.includes(row.user_id) === true
      && (row.approver_user_id === null || row.approver_user_id === person.id)
    if (row.user_id !== person.id && row.approver_user_id !== person.id && !isOwnedSvcApproval) {
      throw new HttpError(403, 'forbidden')
    }
    const waitMs = parseBoundedInt(ctx.url.searchParams.get('waitMs'), 0, 0, 25_000)
    if (waitMs > 0 && row.status === 'pending') {
      const ac = new AbortController()
      const onClose = (): void => ac.abort()
      ctx.req.once('close', onClose)
      try {
        const waited = await approvalStore.waitForDecision(id, waitMs, ac.signal)
        if (waited === undefined) throw new HttpError(404, 'approval_not_found')
        sendJson(ctx.res, 200, waited)
        return
      } finally {
        ctx.req.off('close', onClose)
      }
    }
    const hydrated = await approvalStore.getApproval(id)
    if (hydrated === undefined) throw new HttpError(404, 'approval_not_found')
    sendJson(ctx.res, 200, hydrated)
  })

  router.post(API.approvals + '/:id/decision', async (ctx) => {
    const id = ctx.params['id'] ?? ''
    let person: User | undefined
    let bodyObj: Record<string, unknown> = {}
    const hasDeviceHeaders = bearer(ctx.req) !== undefined && typeof ctx.req.headers[DEVICE_ID_HEADER] === 'string'
    if (hasDeviceHeaders) {
      const devCtx = await device(ctx, { touchActivity: true })
      person = devCtx.person
      bodyObj = (devCtx.body !== null && typeof devCtx.body === 'object' ? devCtx.body : {}) as Record<string, unknown>
    } else {
      if (!isJsonContentType(ctx.req.headers)) {
        throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json.')
      }
      const reqCookies = cookies(ctx.req)
      const scopedVncCookie = id !== '' ? (reqCookies[vncSessionCookieName(id)] ?? '') : ''
      const ticketCandidates = [
        ctx.url.searchParams.get('ticket') ?? '',
        scopedVncCookie,
        reqCookies[VNC_SESSION_COOKIE] ?? '',
      ]
      for (const candidate of ticketCandidates) {
        if (candidate === '' || person !== undefined) continue
        const verified = verifyVncLaunchTicket(config.secret, candidate)
        if (verified !== undefined && verified.tenantId === store.tenantId && verified.approvalId === id) {
          const ticketUser = await store.user(verified.userId)
          if (ticketUser !== undefined && ticketUser.status === 'active') person = ticketUser
        }
      }
      if (person === undefined) {
        const webToken = reqCookies[WEB_COOKIE]
        if (webToken !== undefined && webToken !== '') {
          const check = await auth.authenticateWeb(webToken, { touch: true })
          if (check.status === 'ok') person = check.person
        }
      }
      if (person === undefined) throw new HttpError(401, 'unauthorized')
      bodyObj = await readJsonObject(ctx.req)
    }
    const input: DecideApprovalRequestInput = {
      action: String(bodyObj['action'] ?? '') as DecideApprovalRequestInput['action'],
      ...(typeof bodyObj['note'] === 'string' ? { note: bodyObj['note'] } : {}),
      ...(Array.isArray(bodyObj['answers']) ? { answers: bodyObj['answers'] as DecideApprovalRequestInput['answers'] } : {}),
    }
    const actor = await resolvePersonApprovalActor(person)
    const decided = await approvalStore.decideApproval(id, actor, input)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: decided.kind === 'desktop_takeover' ? 'takeover.resumed' : 'approval.decided',
      target: decided.id,
      detail: { action: input.action, status: decided.status, runId: decided.runId ?? '' },
    })
    if ((input.action === 'approve' || input.action === 'resume' || input.action === 'answer') && decided.runId !== null && decided.runId !== '') {
      const linkedRun = await automationStore.getRun(decided.runId)
      if (linkedRun !== undefined) {
        void imOutbound.notifyRunResumed(linkedRun).catch(() => undefined)
      }
    }
    sendJson(ctx.res, 200, decided)
  })

  router.get(API.approvals + '/:id/screenshot', async (ctx) => {
    const { person } = await device(ctx)
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor = await resolvePersonApprovalActor(person)
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.canViewApprovalScreenshot(row, subjectAccountKind, actor)) {
      throw new HttpError(403, 'forbidden')
    }
    if (row.screenshot_sha256 === null) throw new HttpError(404, 'screenshot_not_found')
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, row.screenshot_sha256)
    if (opened === undefined) throw new HttpError(404, 'screenshot_blob_not_found')
    ctx.res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(opened.sizeBytes),
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
    })
    await pipeline(opened.stream, ctx.res)
  })

  // Enterprise IM unified webhook ingress (/v1/im/:provider/webhook), normalized into imDispatch.
  const assertImGatewayToken = (req: IncomingMessage): void => {
    const expected = config.imGateway?.token
    if (expected === undefined || expected === '') {
      throw new HttpError(404, 'im_gateway_not_configured')
    }
    const provided = bearer(req) ?? ''
    if (!safeEqual(provided, expected)) {
      throw new HttpError(401, 'unauthorized')
    }
  }

  router.post('/internal/im/reconcile', async (ctx) => {
    assertImGatewayToken(ctx.req)
    const body = await readJsonObject(ctx.req)
    const instanceId = typeof body['instanceId'] === 'string' ? body['instanceId'].trim() : ''
    if (instanceId === '') throw new HttpError(400, 'invalid_instance_id')
    const poolTag = typeof body['poolTag'] === 'string' ? body['poolTag'].trim() : 'default'
    const maxAccounts = typeof body['maxAccounts'] === 'number' && Number.isFinite(body['maxAccounts'])
      ? Math.max(1, Math.min(10_000, Math.floor(body['maxAccounts'])))
      : (config.imGateway?.maxPersonalAccounts ?? 100)
    const runningRevisions: Record<string, number> = {}
    if (body['runningRevisions'] !== null && typeof body['runningRevisions'] === 'object' && !Array.isArray(body['runningRevisions'])) {
      for (const [k, v] of Object.entries(body['runningRevisions'] as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) runningRevisions[k] = v
      }
    }
    const plan = await imStore.reconcileAccounts({ instanceId, poolTag, maxAccounts, runningRevisions })
    sendJson(ctx.res, 200, plan)
  })

  router.post('/internal/im/inbound', async (ctx) => {
    assertImGatewayToken(ctx.req)
    const body = await readJsonObject(ctx.req)
    const providerRaw = String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const accountId = typeof body['accountId'] === 'string' ? body['accountId'] : ''
    const instanceId = typeof body['instanceId'] === 'string' ? body['instanceId'].trim() : ''
    if (accountId !== '' && instanceId !== '') {
      const ownsLease = await imStore.verifyAccountLeaseOwner(accountId, instanceId)
      if (!ownsLease) {
        throw new HttpError(409, 'im_lease_lost', 'gateway instance no longer holds an active lease for this account')
      }
    } else if (accountId !== '') {
      throw new HttpError(400, 'missing_instance_id', 'instanceId is required when accountId is provided.')
    }
    const senderObj = body['sender'] !== null && typeof body['sender'] === 'object' && !Array.isArray(body['sender'])
      ? body['sender'] as Record<string, unknown>
      : {}
    const replyHandleObj = body['replyHandle'] !== null && typeof body['replyHandle'] === 'object' && !Array.isArray(body['replyHandle'])
      ? body['replyHandle'] as Record<string, unknown>
      : undefined
    const cardActionObj = body['cardAction'] !== null && typeof body['cardAction'] === 'object' && !Array.isArray(body['cardAction'])
      ? body['cardAction'] as Record<string, unknown>
      : undefined
    const replyKind = replyHandleObj?.['kind']
    const replyVal = replyHandleObj?.['value']
    const validReplyHandle: ReplyHandle | undefined = (replyKind === 'req_id' || replyKind === 'context_token' || replyKind === 'session_webhook' || replyKind === 'message_id') && typeof replyVal === 'string' && replyVal !== ''
      ? {
          kind: replyKind,
          value: replyVal,
          ...(typeof replyHandleObj?.['streamId'] === 'string' ? { streamId: replyHandleObj['streamId'] } : {}),
          ...(typeof replyHandleObj?.['expiresAt'] === 'number' ? { expiresAt: replyHandleObj['expiresAt'] } : {}),
        }
      : undefined
    const cardActionName = cardActionObj?.['action']
    const validCardAction: CanonicalInboundEvent['cardAction'] = (cardActionName === 'approve' || cardActionName === 'deny' || cardActionName === 'resume' || cardActionName === 'cancel' || cardActionName === 'answer')
      && typeof cardActionObj?.['approvalId'] === 'string' && cardActionObj['approvalId'] !== ''
      ? {
          approvalId: cardActionObj['approvalId'],
          action: cardActionName,
          ...(typeof cardActionObj['note'] === 'string' ? { note: cardActionObj['note'] } : {}),
        }
      : undefined
    const result = await imDispatch.handleInbound({
      provider: providerRaw,
      accountId: typeof body['accountId'] === 'string' ? body['accountId'] : '',
      transportMode: 'gateway',
      kind: body['kind'] === 'card_action' ? 'card_action' : 'message',
      chatType: body['chatType'] === 'group' ? 'group' : 'p2p',
      externalChatId: typeof body['externalChatId'] === 'string' ? body['externalChatId'] : '',
      threadId: typeof body['threadId'] === 'string' ? body['threadId'] : '',
      sender: {
        externalUserId: typeof senderObj['externalUserId'] === 'string' ? senderObj['externalUserId'] : '',
        ...(typeof senderObj['unionId'] === 'string' ? { unionId: senderObj['unionId'] } : {}),
        ...(typeof senderObj['staffId'] === 'string' ? { staffId: senderObj['staffId'] } : {}),
      },
      messageId: typeof body['messageId'] === 'string' ? body['messageId'] : '',
      text: typeof body['text'] === 'string' ? body['text'] : '',
      mentionedBot: body['mentionedBot'] !== false,
      ...(validReplyHandle !== undefined ? { replyHandle: validReplyHandle } : {}),
      ...(validCardAction !== undefined ? { cardAction: validCardAction } : {}),
      occurredAt: typeof body['occurredAt'] === 'number' ? body['occurredAt'] : Date.now(),
    })
    sendJson(ctx.res, 200, result)
  })

  router.post('/internal/im/status', async (ctx) => {
    assertImGatewayToken(ctx.req)
    const body = await readJsonObject(ctx.req)
    const instanceId = typeof body['instanceId'] === 'string' ? body['instanceId'].trim() : ''
    const rawReports = Array.isArray(body['reports']) ? body['reports'] : []
    const reports = rawReports
      .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof (r as Record<string, unknown>)['accountId'] === 'string')
      .map((r) => ({
        accountId: String(r['accountId']),
        status: (r['status'] === 'connected' || r['status'] === 'connecting' || r['status'] === 'error' ? r['status'] : 'disconnected') as 'connecting' | 'connected' | 'disconnected' | 'error',
        ...(r['lastError'] !== undefined ? { lastError: r['lastError'] === null ? null : String(r['lastError']) } : {}),
        ...(r['cursor'] !== null && typeof r['cursor'] === 'object' && !Array.isArray(r['cursor']) ? { cursor: r['cursor'] as Record<string, string> } : {}),
      }))
    await imStore.applyAccountStatusReports(instanceId, reports)
    sendJson(ctx.res, 200, { ok: true, updated: reports.length })
  })

  // Member personal IM routes (/v1/im/personal/*).
  router.get(API.imPersonal, async (ctx) => {
    const { person } = await device(ctx)
    const [policy, accounts] = await Promise.all([
      composer.effectiveImPolicy(person),
      imStore.listAccounts({ includeRevoked: false }),
    ])
    const tenantBots = await Promise.all(
      accounts
        .filter((a) => a.scope === 'tenant' && a.enabled)
        .map(async (a) => ({
          id: a.id,
          provider: a.provider,
          label: a.label,
          status: a.status,
          identityMatched: await imIdentityResolver.hasIdentityMatch(person.id, a.provider),
        })),
    )
    const personalAccounts = accounts
      .filter((a) => a.scope === 'user' && a.ownerUserId === person.id)
      .map((a) => ({
        id: a.id,
        provider: a.provider,
        label: a.label,
        externalBotId: a.externalBotId,
        status: a.status,
        lastConnectedAt: a.lastConnectedAt,
        lastError: a.lastError,
        updatedAt: a.updatedAt,
      }))
    sendJson(ctx.res, 200, {
      gatewayConfigured: imGatewayClient !== undefined,
      personalDmEnabled: policy.personalDmEnabled,
      personalWeixinEnabled: policy.personalWeixinEnabled,
      replyBodyMode: policy.replyBodyMode,
      tenantBots,
      personalAccounts,
    })
  })

  router.post(API.imPersonal + '/bind-code', async (ctx) => {
    const { person, body } = await device(ctx, { touchActivity: true })
    if (!isEligibleImMember(person)) {
      throw new HttpError(403, 'forbidden', 'current account is not eligible for personal IM binding')
    }
    const rec = body !== null && typeof body === 'object' ? body as Record<string, unknown> : {}
    const providerRaw = String(rec['provider'] ?? 'wecom')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const created = await imStore.createBindCode({
      kind: 'personal_identity',
      accountId: typeof rec['accountId'] === 'string' ? rec['accountId'] : '',
      provider: providerRaw as ImProvider,
      targetUserId: person.id,
      createdBy: person.id,
    })
    sendJson(ctx.res, 201, created)
  })

  router.post(API.imPersonal + '/weixin/qr/start', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    if (!isEligibleImMember(person)) {
      throw new HttpError(403, 'forbidden', 'current account is not eligible for personal Weixin binding')
    }
    if (imGatewayClient === undefined) {
      throw new HttpError(503, 'im_gateway_not_configured')
    }
    const policy = await composer.effectiveImPolicy(person)
    if (!policy.personalWeixinEnabled) {
      throw new HttpError(403, 'personal_weixin_disabled', 'personal Weixin binding is not enabled for your profile')
    }
    const activeCount = await imStore.countActivePersonalAccounts()
    if (activeCount >= (config.imGateway?.maxPersonalAccounts ?? 100)) {
      throw new HttpError(429, 'im_personal_quota_exceeded', 'personal IM account limit reached')
    }
    pruneImProvisionSessions()
    const label = `${person.name} 微信`
    const session = await imGatewayClient.startProvision({ provider: 'weixin', label })
    imProvisionSessions.set(session.sessionId, {
      scope: 'user',
      ownerUserId: person.id,
      provider: 'weixin',
      label,
      expiresAt: session.expiresAt,
    })
    sendJson(ctx.res, 201, session)
  })

  router.get(API.imPersonal + '/weixin/qr/poll/:id', async (ctx) => {
    const { person } = await device(ctx)
    if (!isEligibleImMember(person)) {
      throw new HttpError(403, 'forbidden', 'current account is not eligible for personal Weixin binding')
    }
    if (imGatewayClient === undefined) {
      throw new HttpError(503, 'im_gateway_not_configured')
    }
    const policy = await composer.effectiveImPolicy(person)
    if (!policy.personalWeixinEnabled) {
      throw new HttpError(403, 'personal_weixin_disabled')
    }
    pruneImProvisionSessions()
    const qrId = ctx.params['id'] ?? ''
    const meta = imProvisionSessions.get(qrId)
    if (meta === undefined || meta.scope !== 'user' || meta.ownerUserId !== person.id || meta.provider !== 'weixin') {
      throw new HttpError(404, 'qr_session_not_found')
    }
    const result = await imGatewayClient.pollProvision(qrId)
    if (result.status !== 'confirmed') {
      if (result.status === 'expired' || result.status === 'denied') imProvisionSessions.delete(qrId)
      sendJson(ctx.res, 200, result)
      return
    }
    imProvisionSessions.delete(qrId)
    const existing = (await imStore.listAccounts({ scope: 'user', provider: 'weixin', ownerUserId: person.id }))[0]
    if (existing !== undefined) {
      await imStore.revokeAccount(existing.id)
    }
    const created = await imStore.createAccount({
      provider: 'weixin',
      scope: 'user',
      ownerUserId: person.id,
      label: meta.label,
      transportMode: 'plugin_gateway',
      externalBotId: result.externalBotId ?? null,
      credentials: result.credentials,
      enabled: true,
      createdBy: person.id,
      maxPersonalAccounts: config.imGateway?.maxPersonalAccounts ?? 100,
    })
    void imGatewayClient.wake()
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'im_account.personal_bound',
      target: created.id,
      detail: { provider: 'weixin', externalBotId: created.externalBotId ?? '' },
    })
    sendJson(ctx.res, 200, { status: 'confirmed', account: created })
  })

  router.delete(API.imPersonal + '/accounts/:id', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    const id = ctx.params['id'] ?? ''
    const row = await imStore.getAccountRow(id)
    if (row === undefined || row.scope !== 'user' || row.owner_user_id !== person.id || row.revoked_at !== null) {
      throw new HttpError(404, 'im_account_not_found')
    }
    await imStore.revokeAccount(id)
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'im_account.personal_unbound',
      target: id,
      detail: { provider: row.provider },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.imWebhookBase + '/:provider/webhook', async (ctx) => {
    const provider = String(ctx.params['provider'] ?? '')
    if (provider !== 'wecom') throw new HttpError(405, 'method_not_allowed')
    const cfg = config.imWebhook?.wecom
    if (cfg === undefined) throw new HttpError(404, 'im_provider_not_configured')
    const msg = verifyWeComWebhook('', ctx.url.searchParams, cfg)
    ctx.res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' })
    ctx.res.end(msg.challenge ?? '')
  })

  router.post(API.imWebhookBase + '/:provider/webhook', async (ctx) => {
    const providerRaw = String(ctx.params['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(404, 'unknown_im_provider')
    }
    const provider = providerRaw as ImProvider
    const rawBody = await readText(ctx.req, 256_000)
    const imCfg = config.imWebhook
    let verified
    if (provider === 'feishu') {
      if (imCfg?.feishu === undefined) throw new HttpError(404, 'im_provider_not_configured')
      verified = verifyFeishuWebhook(rawBody, ctx.req.headers, imCfg.feishu)
      if (verified.challenge !== undefined) {
        sendJson(ctx.res, 200, { challenge: verified.challenge })
        return
      }
    } else if (provider === 'dingtalk') {
      if (imCfg?.dingtalk === undefined) throw new HttpError(404, 'im_provider_not_configured')
      verified = verifyDingTalkWebhook(rawBody, ctx.req.headers, imCfg.dingtalk)
    } else if (provider === 'wecom') {
      if (imCfg?.wecom === undefined) throw new HttpError(404, 'im_provider_not_configured')
      verified = verifyWeComWebhook(rawBody, ctx.url.searchParams, imCfg.wecom)
      if (verified.challenge !== undefined) {
        ctx.res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' })
        ctx.res.end(verified.challenge)
        return
      }
    } else {
      throw new HttpError(404, 'im_provider_not_configured')
    }
    const result = await imDispatch.handleInbound(webhookToCanonicalEvent(verified))
    sendJson(ctx.res, 200, result)
  })

  async function offboard(userId: string): Promise<void> {
    await auth.revokeUserSessions(userId, 'user_disabled')
    webProxy.revokeUser(userId)
    void revisionNotifier.notify(`ws_rev_u:${userId}`)
    await browserGateway.closeByUser(userId).catch(() => undefined)
    const ws = await webWorkspaceStore.getWorkspaceByUser(userId)
    if (ws !== undefined) {
      await cancelPendingEscalationForWorkspace(ws.id, 'user_disabled')
      if (ws.status !== 'sleeping') {
        await webProxy.sleepWorkspace(ws).catch(() => undefined)
      }
      const offboardedAt = Date.now()
      await webWorkspaceStore.updateWorkspace(ws.id, {
        deviceId: null,
        pendingWorkspaceKind: null,
        stoppedAt: offboardedAt,
      }, offboardedAt).catch(() => undefined)
    }
    await composer.revokeGatewayKey(userId)
    await knowledgeStore.revokeUserTokens(userId)
    await market.revokeUserSkillTokens(userId)
    const revokedAccountIds = await imStore.revokeUserAccounts(userId)
    if (revokedAccountIds.length > 0) {
      void imGatewayClient?.wake()
      await store.audit({
        actorType: 'system',
        actorId: userId,
        action: 'im_account.revoked_on_offboard',
        target: userId,
        detail: { accountIds: revokedAccountIds.join(',') },
      }).catch(() => undefined)
    }
    await imStore.deleteSessionsForUser(userId)
    await imStore.deleteUserLinksForUser(userId)
    await imStore.invalidateBindCodesForUser(userId)
    await imStore.disableBindingsForUser(userId)
    await automationStore.pauseAndRevokeForOffboard(userId)
    await db.run('DELETE FROM kb_subscriptions WHERE tenant_id = $1 AND user_id = $2', [store.tenantId, userId])
    await db.run("UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'", [store.tenantId, userId])
    revisionNotifier.notify('user_disabled')
  }

  async function mcpIdsWithRequiredEmailHeader(mcpIds: readonly string[]): Promise<string[]> {
    if (mcpIds.length === 0) return []
    const allMcps = await market.mcps()
    const idSet = new Set(mcpIds)
    return allMcps
      .filter(m => idSet.has(m.id) && m.proxy && hasRequiredEmailIdentityHeader(m.identityHeaders))
      .map(m => m.id)
  }

  async function profileHasRequiredEmailMcp(spec: ProfileSpec | undefined): Promise<boolean> {
    if (spec === undefined) return false
    const ids = new Set<string>(spec.mcpLibrary ?? [])
    for (const entry of spec.mcp ?? []) ids.add(entry.name)
    return (await mcpIdsWithRequiredEmailHeader([...ids])).length > 0
  }

  async function assertProfileSpecCompatibleWithServiceAccounts(profileId: string, spec: ProfileSpec | undefined): Promise<void> {
    if (!(await profileHasRequiredEmailMcp(spec))) return
    const [serviceAccounts, bindings] = await Promise.all([store.listServiceAccounts(), store.bindings()])
    const profileBindings = bindings.filter(b => b.profile_id === profileId)
    for (const svc of serviceAccounts) {
      if (svc.status !== 'active') continue
      for (const b of profileBindings) {
        if (
          b.target_type === 'tenant'
          || (b.target_type === 'user' && b.target_id === svc.id)
          || (b.target_type === 'department' && await automationStore.isUserInDepartmentSubtree(svc.department_id, b.target_id))
        ) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'This profile applies to service account "' + svc.name + '" and cannot include a proxied MCP requiring user.email.')
        }
      }
    }
  }

  async function assertBindingsCompatibleWithServiceAccounts(
    profileIds: readonly string[],
    targets: ReadonlyArray<{ type: 'tenant' | 'department' | 'user'; id: string }>,
  ): Promise<void> {
    if (profileIds.length === 0 || targets.length === 0) return
    const specs = await Promise.all(profileIds.map(pid => currentProfileSpec(pid)))
    let anyNeedsEmail = false
    for (const spec of specs) {
      if (await profileHasRequiredEmailMcp(spec)) {
        anyNeedsEmail = true
        break
      }
    }
    if (!anyNeedsEmail) return
    const serviceAccounts = await store.listServiceAccounts()
    for (const target of targets) {
      for (const svc of serviceAccounts) {
        if (svc.status !== 'active') continue
        if (target.type === 'user' && target.id === svc.id) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'Cannot bind a profile with a proxied MCP requiring user.email to service account "' + svc.name + '".')
        }
        if (target.type === 'tenant') {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'Tenant scope includes service account "' + svc.name + '", which lacks email for a proxied MCP in this profile.')
        }
        if (target.type === 'department' && await automationStore.isUserInDepartmentSubtree(svc.department_id, target.id)) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'Department scope includes service account "' + svc.name + '", which lacks email for a proxied MCP in this profile.')
        }
      }
    }
  }

  async function assertServiceAccountEmailHeadersCompatible(owner: Pick<User, 'id' | 'department_id' | 'account_kind'>, allowedMcpIds?: readonly string[]): Promise<void> {
    if (owner.account_kind !== 'service') return
    if (allowedMcpIds !== undefined) {
      const bad = await mcpIdsWithRequiredEmailHeader(allowedMcpIds)
      if (bad.length > 0) {
        throw new HttpError(400, 'service_account_email_header_incompatible', 'Service accounts do not have email; adjust identityHeaders for MCP(s): ' + bad.join(', '))
      }
      return
    }
    const profiles = await store.profilesFor(owner)
    for (const prof of profiles) {
      if (await profileHasRequiredEmailMcp(prof.spec)) {
        throw new HttpError(400, 'service_account_email_header_incompatible', 'Bound profile "' + prof.id + '" includes a proxied MCP requiring user.email, which service accounts do not have.')
      }
    }
  }

  // ---------- service accounts ----------

  router.get('/admin/api/service-accounts', async (ctx) => {
    await requireFullRead(ctx)
    const [accounts, jobs, humans, depts] = await Promise.all([
      store.listServiceAccounts(),
      automationStore.listJobs(),
      store.users(),
      store.departments(),
    ])
    const humanById = new Map(humans.map(u => [u.id, u]))
    const deptById = new Map(depts.map(d => [d.id, d.name]))
    const jobCountByOwner = new Map<string, number>()
    for (const job of jobs) jobCountByOwner.set(job.owner_user_id, (jobCountByOwner.get(job.owner_user_id) ?? 0) + 1)
    sendJson(ctx.res, 200, accounts.map(acc => ({
      ...acc,
      ownerName: acc.owner_user_id !== null ? humanById.get(acc.owner_user_id)?.name ?? acc.owner_user_id : null,
      departmentName: acc.department_id !== null ? deptById.get(acc.department_id) ?? null : null,
      jobCount: jobCountByOwner.get(acc.id) ?? 0,
    })))
  })

  router.post('/admin/api/service-accounts', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const name = str(body['name'], 'name')
    const ownerUserId = str(body['ownerUserId'], 'ownerUserId')
    const departmentId = typeof body['departmentId'] === 'string' && body['departmentId'].trim() !== '' ? body['departmentId'].trim() : null
    const attributes = body['attributes'] !== undefined ? normalizeUserAttributes(body['attributes']) : undefined
    await assertServiceAccountEmailHeadersCompatible({
      id: '__pending_service_account__',
      department_id: departmentId,
      account_kind: 'service',
    })
    const created = await store.createServiceAccount({
      name,
      ownerUserId,
      departmentId,
      ...(attributes !== undefined ? { attributes } : {}),
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'service_account.created', target: created.id, detail: { name, ownerUserId, departmentId } })
    sendJson(ctx.res, 201, created)
  })

  router.patch('/admin/api/service-accounts/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const before = await store.user(id)
    if (before === undefined || before.account_kind !== 'service') throw new HttpError(404, 'service_account_not_found')
    const body = await readJsonObject(ctx.req)
    const patch: Parameters<Store['updateServiceAccount']>[1] = {}
    if (body['name'] !== undefined) patch.name = str(body['name'], 'name')
    if (body['departmentId'] !== undefined) patch.departmentId = typeof body['departmentId'] === 'string' && body['departmentId'].trim() !== '' ? body['departmentId'].trim() : null
    if (body['ownerUserId'] !== undefined) patch.ownerUserId = str(body['ownerUserId'], 'ownerUserId')
    if (body['status'] !== undefined) {
      if (body['status'] !== 'active' && body['status'] !== 'disabled') throw new HttpError(400, 'invalid_status')
      patch.status = body['status']
    }
    if (body['attributes'] !== undefined) patch.attributes = normalizeUserAttributes(body['attributes'])
    const nextStatus = patch.status ?? before.status
    if (nextStatus === 'active') {
      await assertServiceAccountEmailHeadersCompatible({
        id: before.id,
        department_id: patch.departmentId !== undefined ? patch.departmentId : before.department_id,
        account_kind: 'service',
      })
    }
    const updated = await store.updateServiceAccount(id, patch)
    if (patch.status === 'disabled') {
      await automationStore.pauseAndRevokeForOffboard(id)
    }
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'service_account.updated', target: id, detail: { status: updated.status, ownerUserId: updated.owner_user_id } })
    sendJson(ctx.res, 200, updated)
  })

  router.post('/admin/api/service-accounts/:id/transfer', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const body = await readJsonObject(ctx.req)
    const newOwnerUserId = str(body['ownerUserId'], 'ownerUserId')
    const updated = await store.updateServiceAccount(id, { ownerUserId: newOwnerUserId })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'service_account.transferred', target: id, detail: { ownerUserId: newOwnerUserId } })
    sendJson(ctx.res, 200, updated)
  })

  router.get('/admin/api/service-accounts/:id/summary', async (ctx) => {
    await requireFullRead(ctx)
    const id = ctx.params['id'] ?? ''
    const acc = await store.user(id)
    if (acc === undefined || acc.account_kind !== 'service') {
      throw new HttpError(404, 'service_account_not_found')
    }
    const now = Date.now()
    const [
      depts,
      owner,
      allProfiles,
      allBindings,
      ownerJobs,
      kbSpaces,
      allRunners,
      activeByRunner,
      desired,
      dispatch,
    ] = await Promise.all([
      store.departments(),
      acc.owner_user_id !== null ? store.user(acc.owner_user_id) : Promise.resolve(undefined),
      store.profiles(),
      store.bindings(),
      automationStore.listJobs({ ownerUserId: acc.id }),
      knowledgeStore.listEffectiveSpacePermissions(acc),
      automationStore.listRunners(),
      automationStore.listActiveRunCountsByRunner(),
      composer.compose(acc).catch((_composeErr: unknown) => {
        // Preview composition may fail when no model routes exist; summary still returns profile & KB metadata.
        return undefined
      }),
      automationStore.diagnoseRunnerDispatch({
        ownerDeptId: acc.department_id,
        ownerStatus: acc.status,
        requiredLabels: [],
        now,
      }),
    ])
    const deptById = new Map(depts.map((d) => [d.id, d]))
    const deptChain = acc.department_id !== null ? await store.departmentChain(acc.department_id) : []
    const deptChainSet = new Set(deptChain)
    const profileById = new Map(allProfiles.map((p) => [p.id, p]))
    const effectiveProfiles: Array<{ id: string; name: string; sourceType: 'tenant' | 'department' | 'user'; sourceName: string | null }> = []
    const seenProfileIds = new Set<string>()
    for (const b of allBindings) {
      const prof = profileById.get(b.profile_id)
      if (prof === undefined || prof.archived_at !== null) continue
      let matched = false
      let sourceName: string | null = null
      if (b.target_type === 'tenant') {
        matched = true
      } else if (b.target_type === 'department' && b.target_id !== null && deptChainSet.has(b.target_id)) {
        matched = true
        sourceName = deptById.get(b.target_id)?.name ?? b.target_id
      } else if (b.target_type === 'user' && b.target_id === acc.id) {
        matched = true
      }
      if (!matched || seenProfileIds.has(prof.id)) continue
      seenProfileIds.add(prof.id)
      effectiveProfiles.push({
        id: prof.id,
        name: prof.name,
        sourceType: b.target_type,
        sourceName,
      })
    }

    const matchedRunners = allRunners
      .filter((r) => r.status !== 'revoked' && (r.department_id === null || r.department_id === '' || deptChainSet.has(r.department_id)))
      .map((r) => ({
        id: r.id,
        name: r.name,
        status: r.status,
        online: isRunnerOnline(r, now),
        departmentId: r.department_id,
        departmentName: r.department_id !== null ? (deptById.get(r.department_id)?.name ?? null) : null,
        labels: JSON.parse(r.labels_json) as string[],
        maxConcurrency: r.max_concurrency,
        activeRuns: activeByRunner.get(r.id) ?? 0,
      }))

    const jobs = ownerJobs.map((j) => ({
      id: j.id,
      name: j.name,
      enabled: j.enabled === 1,
      scheduleKind: j.schedule_kind,
      scheduleExpr: j.schedule_expr,
      timeZone: j.time_zone,
      nextRunAt: j.next_run_at,
      lastRunStatus: j.last_run_status,
    }))

    const modelIds = desired?.models?.providers !== undefined
      ? [...new Set(Object.values(desired.models.providers).flatMap((route) => route.models.map((m) => m.id)))]
      : []
    const mcpNames = (desired?.mcp ?? []).map((m) => m.name)
    const skillIds = (desired?.skills ?? []).map((s) => s.name)

    sendJson(ctx.res, 200, {
      account: {
        ...acc,
        ownerName: owner?.name ?? acc.owner_user_id,
        departmentName: acc.department_id !== null ? (deptById.get(acc.department_id)?.name ?? null) : null,
        jobCount: jobs.length,
      },
      effectiveProfiles,
      capabilities: {
        models: modelIds,
        mcps: mcpNames,
        skills: skillIds,
      },
      kbSpaces,
      jobs,
      dispatch,
      runners: matchedRunners,
    })
  })

  /** CSV columns: name,email,department[,role][,employee_id][,attr:<key>] — department as a path like Finance/Payables. */
  router.post('/admin/api/users/import', async (ctx) => {
    const { me, caps, tenant } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'system_role_required')
    const rows = parseCsv(await readText(ctx.req, 2_000_000))
    if (rows.length > 5_001) {
      throw new HttpError(400, 'csv_too_many_rows', 'CSV import supports at most 5,000 rows per upload.')
    }
    const rawHeader = rows[0]?.map(cell => cell.trim()) ?? []
    const header = rawHeader.map(cell => cell.toLowerCase())
    const column = (name: string): number => header.indexOf(name)
    if (column('name') < 0 || column('email') < 0) throw new HttpError(400, 'csv_header', 'The first row must name the columns: name,email,department,role')
    const attrColumns: Array<{ key: string; index: number }> = []
    for (let i = 0; i < rawHeader.length; i += 1) {
      const rawCol = rawHeader[i] ?? ''
      const lowerCol = header[i] ?? ''
      if (lowerCol.startsWith('attr:')) {
        const key = rawCol.slice(5).trim()
        if (!ATTRIBUTE_KEY_RE.test(key)) throw new HttpError(400, 'invalid_attributes', 'Invalid attribute column: ' + rawCol)
        attrColumns.push({ key, index: i })
      }
    }
    const employeeCol = column('employee_id')
    if (employeeCol >= 0 && !attrColumns.some(col => col.key === 'employee_id')) {
      attrColumns.push({ key: 'employee_id', index: employeeCol })
    }
    const generatePasswords = ctx.url.searchParams.get('generatePasswords') === '1'
    if (generatePasswords && !caps.canManageSecurity) {
      throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to generate initial passwords.')
    }
    const existingUsers = await store.users()
    const byEmail = new Map<string, User>()
    const projectedRoles = new Map<string, Role>()
    let hadActiveAdmin = false
    let hadSysadmin = false
    let hadSecadmin = false
    let hadAuditor = false
    for (const user of existingUsers) {
      if (user.email !== null) byEmail.set(user.email.toLowerCase(), user)
      if (user.status === 'active') {
        projectedRoles.set(user.id, user.role)
        if (isFullOrSplitAdminRole(user.role)) hadActiveAdmin = true
        if (user.role === 'sysadmin') hadSysadmin = true
        if (user.role === 'secadmin') hadSecadmin = true
        if (user.role === 'auditor') hadAuditor = true
      }
    }
    const matchAttrKey = activeOidcConfig()?.matchAttribute
    const simulatedEmailRoles = new Map<string, Role>()
    const simulatedNewAttrs = new Map<string, Record<string, string>>()
    const parsePrecheckAttrs = (row: string[]): Record<string, string> | undefined => {
      if (attrColumns.length === 0) return undefined
      const raw: Record<string, string> = {}
      for (const col of attrColumns) {
        const val = row[col.index]?.trim() ?? ''
        if (val !== '') raw[col.key] = val
      }
      if (Object.keys(raw).length === 0) return undefined
      try {
        return normalizeUserAttributes(raw)
      } catch {
        return undefined
      }
    }
    for (const row of rows.slice(1)) {
      const name = row[column('name')]?.trim() ?? ''
      const email = row[column('email')]?.trim().toLowerCase() ?? ''
      const rawRole = column('role') >= 0 ? (row[column('role')]?.trim().toLowerCase() ?? '') : ''
      if (!EMAIL.test(email) || (rawRole !== '' && !ROLES.includes(rawRole as Role))) continue
      const existing = byEmail.get(email)
      if (existing !== undefined) {
        const targetRole: Role = rawRole === '' ? (simulatedEmailRoles.get(email) ?? existing.role) : rawRole as Role
        const prevRole = simulatedEmailRoles.get(email) ?? existing.role
        if (targetRole !== prevRole || (rawRole !== '' && targetRole !== existing.role)) {
          if (!caps.canManageSecurity) {
            throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify roles.')
          }
          if (tenant.three_admin_mode !== 0 && targetRole === 'admin') {
            throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
          }
          if (existing.id === me.id && isFullOrSplitAdminRole(existing.role) && targetRole !== existing.role) {
            throw new HttpError(409, 'cannot_demote_self', 'You cannot remove your own administrator role.')
          }
        }
        if (!caps.canManageSecurity) {
          const preAttrs = parsePrecheckAttrs(row)
          if (preAttrs !== undefined) {
            const changedAttrKeys = Object.entries(preAttrs)
              .filter(([k, v]) => existing.attributes[k] !== v)
              .map(([k]) => k)
            if (changedAttrKeys.length > 0 && (existing.role !== 'member' || (matchAttrKey !== undefined && changedAttrKeys.includes(matchAttrKey)))) {
              throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify privileged user attributes or identity match attributes.')
            }
          }
        }
        simulatedEmailRoles.set(email, targetRole)
        if (existing.status === 'active') projectedRoles.set(existing.id, targetRole)
      } else {
        if (name === '' && !simulatedEmailRoles.has(email)) continue
        const targetRole: Role = rawRole === '' ? (simulatedEmailRoles.get(email) ?? 'member') : rawRole as Role
        if (targetRole !== 'member' && !caps.canManageSecurity) {
          throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to assign roles.')
        }
        if (tenant.three_admin_mode !== 0 && targetRole === 'admin') {
          throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
        }
        if (!caps.canManageSecurity) {
          const preAttrs = parsePrecheckAttrs(row)
          const priorNewAttrs = simulatedNewAttrs.get(email)
          if (priorNewAttrs !== undefined && preAttrs !== undefined) {
            if (matchAttrKey !== undefined && Object.hasOwn(preAttrs, matchAttrKey) && priorNewAttrs[matchAttrKey] !== preAttrs[matchAttrKey]) {
              throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify privileged user attributes or identity match attributes.')
            }
            simulatedNewAttrs.set(email, { ...priorNewAttrs, ...preAttrs })
          } else if (priorNewAttrs === undefined) {
            simulatedNewAttrs.set(email, preAttrs ?? {})
          }
        }
        simulatedEmailRoles.set(email, targetRole)
        projectedRoles.set('new:' + email, targetRole)
      }
    }
    const finalRoles = [...projectedRoles.values()]
    if (hadActiveAdmin && !finalRoles.some(isFullOrSplitAdminRole)) {
      throw new HttpError(409, 'last_admin', 'At least one active administrator must remain.')
    }
    if (tenant.three_admin_mode !== 0) {
      if (hadSysadmin && !finalRoles.includes('sysadmin')) {
        throw new HttpError(409, 'last_sysadmin', 'At least one active system administrator must remain.')
      }
      if (hadSecadmin && !finalRoles.includes('secadmin')) {
        throw new HttpError(409, 'last_secadmin', 'At least one active security administrator must remain.')
      }
      if (hadAuditor && !finalRoles.includes('auditor')) {
        throw new HttpError(409, 'last_auditor', 'At least one active auditor must remain.')
      }
    }
    let created = 0
    let updated = 0
    let needsRevisionBump = false
    const errors: string[] = []
    const credentials: Array<{ name: string; email: string; password: string }> = []
    const existingUsersByEmail = new Map<string, User>(byEmail)
    const departmentCache = new Map<string, string | null>()
    const resolveDepartmentId = async (path: string): Promise<{ ok: true; id: string | null } | { ok: false }> => {
      if (departmentCache.has(path)) {
        const cached = departmentCache.get(path) ?? null
        return caps.canManageSystem || cached !== null ? { ok: true, id: cached } : { ok: false }
      }
      const id = caps.canManageSystem
        ? await store.departmentByPath(path)
        : await store.findDepartmentByPath(path)
      departmentCache.set(path, id)
      if (!caps.canManageSystem && id === null) return { ok: false }
      return { ok: true, id }
    }
    try {
      for (const [index, row] of rows.slice(1).entries()) {
        const name = row[column('name')]?.trim() ?? ''
        const email = row[column('email')]?.trim().toLowerCase() ?? ''
        const rawRole = column('role') >= 0 ? (row[column('role')]?.trim().toLowerCase() ?? '') : ''
        const rawDept = column('department') >= 0 ? (row[column('department')]?.trim() ?? '') : ''
        if (!EMAIL.test(email) || (rawRole !== '' && !ROLES.includes(rawRole as Role))) {
          errors.push('row ' + String(index + 2) + ': invalid name, email or role')
          continue
        }
        const rawAttrs: Record<string, string> = {}
        for (const col of attrColumns) {
          const val = row[col.index]?.trim() ?? ''
          if (val !== '') rawAttrs[col.key] = val
        }
        let rowAttrs: Record<string, string> = {}
        if (Object.keys(rawAttrs).length > 0) {
          try {
            rowAttrs = normalizeUserAttributes(rawAttrs)
          } catch {
            errors.push('row ' + String(index + 2) + ': invalid attribute value')
            continue
          }
        }
        const existing = existingUsersByEmail.get(email)
        if (existing === undefined) {
          if (name === '') {
            errors.push('row ' + String(index + 2) + ': invalid name, email or role')
            continue
          }
          const role: Role = rawRole === '' ? 'member' : rawRole as Role
          if (role !== 'member' && !caps.canManageSecurity) {
            throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to assign roles.')
          }
          if (tenant.three_admin_mode !== 0 && role === 'admin') {
            throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
          }
          let departmentId: string | null = null
          if (rawDept !== '') {
            const resolvedDept = await resolveDepartmentId(rawDept)
            if (!resolvedDept.ok) {
              errors.push('row ' + String(index + 2) + ': department not found (system administrator permission required to create departments)')
              continue
            }
            departmentId = resolvedDept.id
          }
          const plainPassword = generatePasswords ? generateInitialPassword() : undefined
          const passwordHash = plainPassword !== undefined ? await hashPassword(plainPassword) : undefined
          const createdUser = await store.createUser({
            name,
            email,
            role,
            departmentId,
            bumpRevision: false,
            ...(Object.keys(rowAttrs).length > 0 ? { attributes: rowAttrs } : {}),
            ...(passwordHash !== undefined ? { password: { hash: passwordHash, mustChangePassword: true } } : {}),
          })
          existingUsersByEmail.set(email, createdUser)
          if (plainPassword !== undefined) {
            credentials.push({ name, email, password: plainPassword })
          }
          created += 1
          needsRevisionBump = true
        } else {
          const patch: Parameters<Store['updateUser']>[1] = {}
          if (rawRole !== '' && rawRole !== existing.role) {
            if (!caps.canManageSecurity) {
              throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify roles.')
            }
            if (tenant.three_admin_mode !== 0 && rawRole === 'admin') {
              throw new HttpError(400, 'admin_role_disabled_in_three_admin_mode', 'The legacy admin role cannot be assigned when three-admin separation mode is enabled.')
            }
            patch.role = rawRole as Role
          }
          // The directory owns name and department of the people it manages; the CSV can still set the role and extended attributes.
          if (existing.source === null) {
            if (name !== '' && name !== existing.name) patch.name = name
            if (rawDept !== '') {
              const resolvedDept = await resolveDepartmentId(rawDept)
              if (!resolvedDept.ok) {
                errors.push('row ' + String(index + 2) + ': department not found (system administrator permission required to create departments)')
                continue
              }
              if (resolvedDept.id !== existing.department_id) patch.departmentId = resolvedDept.id
            }
          }
          if (Object.keys(rowAttrs).length > 0) {
            let merged: Record<string, string>
            try {
              merged = normalizeUserAttributes({ ...existing.attributes, ...rowAttrs })
            } catch {
              errors.push('row ' + String(index + 2) + ': invalid or too many attributes')
              continue
            }
            const changedAttrKeys = Object.entries(rowAttrs)
              .filter(([k, v]) => existing.attributes[k] !== v)
              .map(([k]) => k)
            if (changedAttrKeys.length > 0) {
              if (!caps.canManageSecurity && (existing.role !== 'member' || (matchAttrKey !== undefined && changedAttrKeys.includes(matchAttrKey)))) {
                throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to modify privileged user attributes or identity match attributes.')
              }
              patch.attributes = merged
            }
          }
          if (Object.keys(patch).length > 0) {
            if (patch.role !== undefined) {
              try {
                const saved = await mutateIdentity(async () => {
                  const latest = (await store.user(existing.id)) ?? existing
                  await assertAdminChangeAllowed(me.id, latest, patch.role as Role, latest.status)
                  return store.updateUser(existing.id, patch, { bumpRevision: false })
                })
                existingUsersByEmail.set(email, saved)
                updated += 1
                needsRevisionBump = true
              } catch (error) {
                if (error instanceof HttpError && error.status === 409) {
                  errors.push('row ' + String(index + 2) + ': ' + error.message)
                  continue
                }
                throw error
              }
            } else {
              const saved = await store.updateUser(existing.id, patch, { bumpRevision: false })
              existingUsersByEmail.set(email, saved)
              updated += 1
              needsRevisionBump = true
            }
          }
        }
      }
    } finally {
      if (needsRevisionBump) await store.bumpRevision()
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'users.imported',
      detail: { created, updated, errors: errors.length, ...credentials.length > 0 && { generatedPasswords: credentials.length } },
    })
    sendJson(ctx.res, 200, { created, updated, errors, ...generatePasswords && { credentials } })
  })

  router.get('/admin/api/departments', async (ctx) => { await admin(ctx, false); sendJson(ctx.res, 200, await store.departments()) })
  router.post('/admin/api/departments', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { name?: unknown; parentId?: unknown }
    const department = await store.createDepartment(str(body.name, 'name'), typeof body.parentId === 'string' && body.parentId !== '' ? body.parentId : null)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'department.created', target: department.id })
    sendJson(ctx.res, 200, department)
  })

  router.get('/admin/api/profiles', async (ctx) => {
    await admin(ctx, false)
    const profiles = await store.profiles({ includeArchived: ctx.url.searchParams.get('includeArchived') === '1' })
    sendJson(ctx.res, 200, profiles.map(profile => ({ ...profile, spec: redactProfileSpec(profile.spec) })))
  })
  router.post('/admin/api/profiles', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { name?: unknown; description?: unknown; spec?: unknown }
    if (body.spec !== undefined && typeof body.spec === 'object' && body.spec !== null && !Array.isArray(body.spec)) {
      const checked = validateProfileSpec(body.spec)
      if (checked.ok) await knowledgeStore.assertProfileKnowledgeAllowed(checked.value.knowledgeLibrary)
    }
    const profile = await store.createProfile({ name: str(body.name, 'name'), ...typeof body.description === 'string' && { description: body.description }, spec: body.spec ?? {} }, me.id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.created', target: profile.id })
    sendJson(ctx.res, 200, profile)
  })
  router.get('/admin/api/profiles/:id', async (ctx) => {
    await admin(ctx, false)
    const profile = await store.profile(ctx.params['id'] ?? '')
    if (profile === undefined) throw new HttpError(404, 'profile_not_found')
    const versions = await store.profileVersions(profile.id)
    sendJson(ctx.res, 200, { ...profile, versions: versions.map(version => ({ ...version, spec: redactProfileSpec(version.spec) })) })
  })
  function profileKnowledgeSpaceIds(spec: ProfileSpec | undefined): string[] {
    if (spec?.knowledgeLibrary === undefined) return []
    return spec.knowledgeLibrary.map(entry => typeof entry === 'string' ? entry : entry.spaceId)
  }

  async function currentProfileSpec(profileId: string): Promise<ProfileSpec | undefined> {
    const row = await db.get<{ spec: string }>(
      'SELECT v.spec FROM profiles p JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version WHERE p.tenant_id = $1 AND p.id = $2',
      [store.tenantId, profileId],
    )
    return row === undefined ? undefined : JSON.parse(row.spec) as ProfileSpec
  }

  router.put('/admin/api/profiles/:id', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const body = await readJson(ctx.req) as { spec?: unknown; note?: unknown; name?: unknown; description?: unknown; baseVersion?: unknown }
    if (body.baseVersion !== undefined && (typeof body.baseVersion !== 'number' || !Number.isInteger(body.baseVersion) || body.baseVersion < 1)) {
      throw new HttpError(400, 'invalid_base_version')
    }
    let nextKnowledgeLibrary: ProfileSpec['knowledgeLibrary']
    let nextValidatedSpec: ProfileSpec | undefined
    if (body.spec !== undefined && typeof body.spec === 'object' && body.spec !== null && !Array.isArray(body.spec)) {
      const checked = validateProfileSpec(body.spec)
      if (checked.ok) {
        await knowledgeStore.assertProfileKnowledgeAllowed(checked.value.knowledgeLibrary)
        nextKnowledgeLibrary = checked.value.knowledgeLibrary
        nextValidatedSpec = checked.value
      }
    }
    if (nextValidatedSpec !== undefined) {
      await assertProfileSpecCompatibleWithServiceAccounts(profileId, nextValidatedSpec)
    }
    const prevSpec = await currentProfileSpec(profileId)
    const profile = await store.updateProfile(profileId, {
      spec: body.spec ?? {}, ...typeof body.note === 'string' && { note: body.note.slice(0, 500) },
      ...typeof body.name === 'string' && { name: body.name }, ...typeof body.description === 'string' && { description: body.description },
      ...body.baseVersion !== undefined && { baseVersion: body.baseVersion },
    }, me.id, { restoreMcpCredentials: true })
    if (JSON.stringify(prevSpec?.knowledgeLibrary ?? []) !== JSON.stringify(nextKnowledgeLibrary ?? [])) {
      const affectedSpaceIds = [
        ...profileKnowledgeSpaceIds(prevSpec),
        ...profileKnowledgeSpaceIds(nextKnowledgeLibrary !== undefined ? { knowledgeLibrary: nextKnowledgeLibrary } : undefined),
      ]
      await knowledgeStore.bumpMinIncrementalRevisions(affectedSpaceIds)
    }
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.updated', target: profile.id, detail: { version: profile.current_version } })
    sendJson(ctx.res, 200, profile)
  })
  /** Rollback writes the chosen version's spec as a new version: history stays linear. */
  router.post('/admin/api/profiles/:id/rollback', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const body = await readJson(ctx.req) as { version?: unknown }
    const [prevSpec, versions] = await Promise.all([currentProfileSpec(profileId), store.profileVersions(profileId)])
    const target = versions.find(entry => entry.version === body.version)
    if (target === undefined) throw new HttpError(404, 'version_not_found')
    await knowledgeStore.assertProfileKnowledgeAllowed(target.spec.knowledgeLibrary)
    await assertProfileSpecCompatibleWithServiceAccounts(profileId, target.spec)
    const profile = await store.updateProfile(profileId, { spec: target.spec, note: 'rollback to v' + String(target.version) }, me.id)
    if (JSON.stringify(prevSpec?.knowledgeLibrary ?? []) !== JSON.stringify(target.spec.knowledgeLibrary ?? [])) {
      await knowledgeStore.bumpMinIncrementalRevisions([
        ...profileKnowledgeSpaceIds(prevSpec),
        ...profileKnowledgeSpaceIds(target.spec),
      ])
    }
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.rolled-back', target: profile.id, detail: { to: target.version, version: profile.current_version } })
    sendJson(ctx.res, 200, profile)
  })
  router.post('/admin/api/profiles/:id/archive', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const prevSpec = await currentProfileSpec(profileId)
    const profile = await store.archiveProfile(profileId)
    await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(prevSpec))
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.archived', target: profile.id, detail: { name: profile.name } })
    sendJson(ctx.res, 200, profile)
  })
  router.post('/admin/api/profiles/:id/restore', async (ctx) => {
    const me = await admin(ctx)
    const profileId = ctx.params['id'] ?? ''
    const candidateSpec = await currentProfileSpec(profileId)
    await assertProfileSpecCompatibleWithServiceAccounts(profileId, candidateSpec)
    const profile = await store.restoreProfile(profileId)
    await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(candidateSpec))
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'profile.restored', target: profile.id, detail: { name: profile.name } })
    sendJson(ctx.res, 200, profile)
  })
  router.post('/admin/api/profiles/validate', async (ctx) => {
    await admin(ctx, false)
    const result = validateProfileSpec(await readJson(ctx.req))
    sendJson(ctx.res, 200, result.ok ? { ok: true } : result)
  })

  router.get('/admin/api/bindings', async (ctx) => { await admin(ctx, false); sendJson(ctx.res, 200, await store.bindings()) })
  router.post('/admin/api/bindings', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { profileId?: unknown; targetType?: unknown; targetId?: unknown; priority?: unknown }
    const target = bindingTarget(body.targetType, body.targetId)
    const profileId = str(body.profileId, 'profile')
    await assertBindingsCompatibleWithServiceAccounts([profileId], [target])
    const spec = await currentProfileSpec(profileId)
    const binding = await store.bind({
      profileId, targetType: target.type, targetId: target.id,
      ...typeof body.priority === 'number' && { priority: body.priority },
    }, me.id)
    await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(spec))
    sendJson(ctx.res, 200, binding)
  })
  router.put('/admin/api/bindings', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { profileId?: unknown; targets?: unknown; target?: { type?: unknown; id?: unknown }; profileIds?: unknown; baseIds?: unknown }
    if (!Array.isArray(body.baseIds)) throw new HttpError(400, 'invalid_bindings')
    const baseIds = body.baseIds.map(id => str(id, 'binding_id'))
    const selection = Array.isArray(body.targets) && body.profileIds === undefined
      ? { profileId: str(body.profileId, 'profile'), targets: body.targets.map((target: { type?: unknown; id?: unknown } | null) => bindingTarget(target?.type, target?.id)) }
      : Array.isArray(body.profileIds) && body.targets === undefined && body.target?.type !== 'tenant'
        ? { target: bindingTarget(body.target?.type, body.target?.id), profileIds: body.profileIds.map(id => str(id, 'profile')) }
        : undefined
    if (selection === undefined) throw new HttpError(400, 'invalid_bindings')
    if (selection.profileId !== undefined) {
      await assertBindingsCompatibleWithServiceAccounts([selection.profileId], selection.targets)
    } else {
      await assertBindingsCompatibleWithServiceAccounts(selection.profileIds, [selection.target])
    }
    const affectedProfileIds = new Set<string>()
    if (selection.profileId !== undefined) {
      affectedProfileIds.add(selection.profileId)
    } else {
      for (const pid of selection.profileIds) affectedProfileIds.add(pid)
      const currentBindings = await store.bindings()
      for (const b of currentBindings) {
        if (b.target_type === selection.target.type && b.target_id === selection.target.id) affectedProfileIds.add(b.profile_id)
      }
    }
    try {
      await store.replaceBindings(selection, baseIds, me.id)
    } catch (error) {
      if (isSerializationFailure(error)) throw new HttpError(409, 'binding_conflict')
      throw error
    }
    const affectedSpaces: string[] = []
    for (const pid of affectedProfileIds) {
      const spec = await currentProfileSpec(pid)
      affectedSpaces.push(...profileKnowledgeSpaceIds(spec))
    }
    await knowledgeStore.bumpMinIncrementalRevisions(affectedSpaces)
    sendJson(ctx.res, 200, { ok: true })
  })
  router.delete('/admin/api/bindings/:id', async (ctx) => {
    const me = await admin(ctx)
    const bindingId = ctx.params['id'] ?? ''
    const existingBinding = (await store.bindings()).find(b => b.id === bindingId)
    await store.unbind(bindingId, me.id)
    if (existingBinding !== undefined) {
      const spec = await currentProfileSpec(existingBinding.profile_id)
      await knowledgeStore.bumpMinIncrementalRevisions(profileKnowledgeSpaceIds(spec))
    }
    sendJson(ctx.res, 200, { ok: true })
  })

  /** What one person would receive now — credentials masked. */
  router.get('/admin/api/users/:id/desired-state', async (ctx) => {
    await admin(ctx, false)
    const person = await store.user(ctx.params['id'] ?? '')
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    const state = await composer.compose(person, undefined, composeCapabilities(PROTOCOL_VERSION))
    if (state.credentials !== undefined) state.credentials = Object.fromEntries(Object.keys(state.credentials).map(name => [name, MCP_SECRET_MASK]))
    if (state.mcp !== undefined) state.mcp = state.mcp.map(redactMcpConfig)
    await sendJsonCompressed(ctx.req, ctx.res, 200, state)
  })

  router.get('/admin/api/devices', async (ctx) => {
    await admin(ctx, false)
    const paged = ctx.url.searchParams.get('paged') === '1'
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 1_000_000)
    const statusFilter = ctx.url.searchParams.get('status')?.trim() ?? ''
    const stateFilter = ctx.url.searchParams.get('state')?.trim() ?? ''
    const userIdFilter = ctx.url.searchParams.get('userId')?.trim() ?? ''
    const includeSummary = ctx.url.searchParams.get('includeSummary') === '1'
    const q = ctx.url.searchParams.get('q')?.trim().toLowerCase() ?? ''
    const offlineCutoff = Date.now() - 3 * 86_400_000
    const params: Array<string | number> = [store.tenantId]
    let whereSql = 'd.tenant_id = $1'
    const needsInSyncFilter = paged && (stateFilter === 'current' || stateFilter === 'pending')
    if (paged) {
      if (stateFilter === 'left') {
        whereSql += " AND d.status = 'left'"
      } else if (stateFilter === 'evicted') {
        whereSql += " AND d.status = 'evicted'"
      } else if (stateFilter === 'revoked') {
        whereSql += " AND d.status NOT IN ('active', 'left', 'evicted')"
      } else if (stateFilter === 'personal') {
        whereSql += " AND d.status = 'active' AND d.mode = 'personal'"
      } else if (stateFilter === 'attention') {
        whereSql += " AND d.status = 'active' AND (d.mode IS NULL OR d.mode <> 'personal') AND d.applied_result IN ('failed', 'partial')"
      } else if (stateFilter === 'offline') {
        params.push(offlineCutoff)
        whereSql += " AND d.status = 'active' AND (d.mode IS NULL OR d.mode <> 'personal') AND (d.applied_result IS NULL OR d.applied_result NOT IN ('failed', 'partial')) AND d.last_seen_at < $" + String(params.length)
      } else if (stateFilter === 'current' || stateFilter === 'pending') {
        params.push(offlineCutoff)
        whereSql += " AND d.status = 'active' AND (d.mode IS NULL OR d.mode <> 'personal') AND (d.applied_result IS NULL OR d.applied_result NOT IN ('failed', 'partial')) AND d.last_seen_at >= $" + String(params.length)
      } else if (statusFilter === 'active' || statusFilter === 'revoked' || statusFilter === 'left' || statusFilter === 'evicted') {
        params.push(statusFilter)
        whereSql += ' AND d.status = $' + String(params.length)
      }
      if (userIdFilter !== '') {
        params.push(userIdFilter)
        whereSql += ' AND d.user_id = $' + String(params.length)
      }
      if (q !== '') {
        const escaped = q.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')
        params.push('%' + escaped + '%')
        const p = '$' + String(params.length)
        whereSql += ` AND (LOWER(COALESCE(d.hostname, '')) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(u.name, '')) LIKE ${p} ESCAPE '!' OR LOWER(COALESCE(u.email, '')) LIKE ${p} ESCAPE '!')`
      }
    }
    const baseSelect = 'SELECT d.id AS id, d.user_id AS user_id, u.name AS user_name, d.platform AS platform, d.arch AS arch, d.hostname AS hostname, d.client_version AS client_version, d.dsh_version AS dsh_version, d.status AS status, d.applied_revision AS applied_revision, d.applied_result AS applied_result, d.applied_problems AS applied_problems, d.applied_at AS applied_at, d.served_revision AS served_revision, d.last_seen_at AS last_seen_at, d.created_at AS created_at, d.mode AS mode, d.protocol AS protocol, d.device_kind AS device_kind, d.remote_dispatch_enabled AS remote_dispatch_enabled, d.agent_runtime AS agent_runtime, d.applied_fingerprint AS applied_fingerprint FROM devices d LEFT JOIN users u ON u.id = d.user_id AND u.tenant_id = d.tenant_id WHERE ' + whereSql
    let rawRows: Array<Record<string, unknown>>
    let totalCount = 0
    let precomputedExpected: Map<string, string> | undefined
    if (needsInSyncFilter) {
      const candidates = await db.all<Record<string, unknown>>(`${baseSelect} ORDER BY d.last_seen_at DESC, d.id ASC`, params)
      const fpInputs = candidates.map(row => ({
        id: String(row['id']),
        user_id: String(row['user_id']),
        protocol: row['protocol'] === null || row['protocol'] === undefined ? null : Number(row['protocol']),
        device_kind: row['device_kind'] === null || row['device_kind'] === undefined ? null : String(row['device_kind']),
        remote_dispatch_enabled: row['remote_dispatch_enabled'] === null || row['remote_dispatch_enabled'] === undefined ? 0 : Number(row['remote_dispatch_enabled']),
        applied_fingerprint: row['applied_fingerprint'] === null || row['applied_fingerprint'] === undefined ? null : String(row['applied_fingerprint']),
      }))
      precomputedExpected = await composer.expected(fpInputs)
      const matched = candidates.filter((row) => {
        const isCurrent = row['applied_result'] === 'applied'
          && row['applied_fingerprint'] !== null
          && row['applied_fingerprint'] === precomputedExpected?.get(String(row['id']))
        return stateFilter === 'current' ? isCurrent : !isCurrent
      })
      totalCount = matched.length
      rawRows = matched.slice(offset, offset + limit)
    } else {
      const [fetchedRows, countRow] = await Promise.all([
        db.all<Record<string, unknown>>(
          paged ? `${baseSelect} ORDER BY d.last_seen_at DESC, d.id ASC LIMIT ${String(limit)} OFFSET ${String(offset)}` : `${baseSelect} ORDER BY d.last_seen_at DESC`,
          params,
        ),
        paged ? db.get<{ n: number }>('SELECT COUNT(*) AS n FROM devices d LEFT JOIN users u ON u.id = d.user_id AND u.tenant_id = d.tenant_id WHERE ' + whereSql, params) : Promise.resolve(undefined),
      ])
      rawRows = fetchedRows
      totalCount = paged ? Number(countRow?.n ?? 0) : fetchedRows.length
    }
    const computeRolloutSummary = async () => {
      const activeRows = await db.all<{
        id: string; user_id: string; mode: string | null; protocol: number | null; device_kind: string | null; remote_dispatch_enabled: number | null; applied_result: string | null; applied_fingerprint: string | null; last_seen_at: number
      }>(
        "SELECT id, user_id, mode, protocol, device_kind, remote_dispatch_enabled, applied_result, applied_fingerprint, last_seen_at FROM devices WHERE tenant_id = $1 AND status = 'active'",
        [store.tenantId],
      )
      const summary = { current: 0, pending: 0, attention: 0, offline: 0, personal: 0 }
      const onlineCandidates: Array<{ id: string; user_id: string; protocol: number | null; device_kind: string | null; remote_dispatch_enabled: number | null; applied_result: string | null; applied_fingerprint: string | null }> = []
      for (const row of activeRows) {
        if (row.mode === 'personal') { summary.personal += 1; continue }
        if (row.applied_result === 'failed' || row.applied_result === 'partial') { summary.attention += 1; continue }
        if (Number(row.last_seen_at) < offlineCutoff) { summary.offline += 1; continue }
        onlineCandidates.push(row)
      }
      if (onlineCandidates.length > 0) {
        const expectedMap = await composer.expected(onlineCandidates)
        for (const row of onlineCandidates) {
          if (row.applied_result === 'applied' && row.applied_fingerprint !== null && row.applied_fingerprint === expectedMap.get(row.id)) {
            summary.current += 1
          } else {
            summary.pending += 1
          }
        }
      }
      return summary
    }
    const fingerprints = rawRows
      .filter(row => row['status'] === 'active')
      .map(row => ({
        id: String(row['id']),
        user_id: String(row['user_id']),
        protocol: row['protocol'] === null || row['protocol'] === undefined ? null : Number(row['protocol']),
        device_kind: row['device_kind'] === null || row['device_kind'] === undefined ? null : String(row['device_kind']),
        remote_dispatch_enabled: row['remote_dispatch_enabled'] === null || row['remote_dispatch_enabled'] === undefined ? 0 : Number(row['remote_dispatch_enabled']),
        applied_fingerprint: row['applied_fingerprint'] === null || row['applied_fingerprint'] === undefined ? null : String(row['applied_fingerprint']),
      }))
    const rows = rawRows.map(({ applied_fingerprint: _fp, ...rest }) => rest)
    const activeUserIds = [...new Set(
      rows
        .filter(r => r['status'] === 'active' && r['mode'] !== 'personal')
        .map(r => String(r['user_id'] ?? ''))
        .filter(Boolean),
    )]
    const [expected, users, allBindings, allDepartments, profileSummaries, rolloutSummary] = await Promise.all([
      precomputedExpected !== undefined ? Promise.resolve(precomputedExpected) : composer.expected(fingerprints),
      paged ? (activeUserIds.length === 0 ? Promise.resolve([]) : store.usersByIds(activeUserIds)) : store.users(),
      store.bindings(),
      store.departments(),
      db.all<{ id: string; name: string; current_version: number }>(
        'SELECT id, name, current_version FROM profiles WHERE tenant_id = $1 AND archived_at IS NULL', [store.tenantId]),
      paged && includeSummary ? computeRolloutSummary() : Promise.resolve(undefined),
    ])
    const inSync = new Map(fingerprints.map(row => [row.id, row.applied_fingerprint !== null && row.applied_fingerprint === expected.get(row.id)]))
    const userById = new Map(users.map(u => [u.id, u]))
    const departmentById = new Map(allDepartments.map(d => [d.id, d]))
    const profileById = new Map(profileSummaries.map(p => [p.id, { id: p.id, name: p.name, version: p.current_version }]))
    const tenantBindings = allBindings.filter(b => b.target_type === 'tenant')
    const bindingsByDept = new Map<string, typeof allBindings>()
    const bindingsByUser = new Map<string, typeof allBindings>()
    for (const binding of allBindings) {
      if (binding.target_type === 'department') {
        const list = bindingsByDept.get(binding.target_id) ?? []
        list.push(binding)
        bindingsByDept.set(binding.target_id, list)
      } else if (binding.target_type === 'user') {
        const list = bindingsByUser.get(binding.target_id) ?? []
        list.push(binding)
        bindingsByUser.set(binding.target_id, list)
      }
    }
    const profilesByUser = new Map<string, Array<{ id: string; name: string; version: number }>>()
    for (const userId of activeUserIds) {
      const person = userById.get(userId)
      if (!person) continue
      const chain: string[] = []
      let current = person.department_id
      while (current !== null && departmentById.has(current) && !chain.includes(current)) {
        chain.unshift(current)
        current = departmentById.get(current)?.parent_id ?? null
      }
      const ordered = [
        ...tenantBindings,
        ...chain.flatMap(dep => bindingsByDept.get(dep) ?? []),
        ...(bindingsByUser.get(person.id) ?? []),
      ]
      const resolved: Array<{ id: string; name: string; version: number }> = []
      const seen = new Set<string>()
      for (const binding of ordered) {
        if (seen.has(binding.profile_id)) continue
        const entry = profileById.get(binding.profile_id)
        if (entry === undefined) continue
        seen.add(binding.profile_id)
        resolved.push(entry)
      }
      profilesByUser.set(userId, resolved)
    }
    const formatted = rows.map(row => ({
      ...row,
      applied_problems: typeof row['applied_problems'] === 'string' ? JSON.parse(row['applied_problems']) as unknown : [],
      agent_runtime: typeof row['agent_runtime'] === 'string' ? JSON.parse(row['agent_runtime']) as unknown : null,
      in_sync: inSync.get(String(row['id'])) === true,
      profiles: row['status'] === 'active' && row['mode'] !== 'personal' && typeof row['user_id'] === 'string'
        ? (profilesByUser.get(row['user_id']) ?? [])
        : [],
    }))
    if (paged) {
      sendJson(ctx.res, 200, {
        items: formatted,
        total: totalCount,
        hasMore: offset + formatted.length < totalCount,
        ...(rolloutSummary !== undefined ? { rolloutSummary } : {}),
      })
      return
    }
    sendJson(ctx.res, 200, formatted)
  })
  router.post('/admin/api/devices/:id/revoke', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const devRow = await db.get<{ device_kind: string | null; user_id: string }>(
      'SELECT device_kind, user_id FROM devices WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, id],
    )
    if ((await db.run("UPDATE devices SET status = 'revoked' WHERE tenant_id = $1 AND id = $2", [store.tenantId, id])) === 0) throw new HttpError(404, 'device_not_found')
    await auth.revokeDeviceSessions(id, 'device_revoked')
    await automationStore.cancelRunsForWorkspaceOrDevice({ deviceId: id, reason: 'device_revoked' })
    await browserGateway.closeByDevice(id).catch(() => undefined)
    if (devRow?.device_kind === 'web_managed') {
      const ws = await webWorkspaceStore.getWorkspaceByUser(devRow.user_id)
      if (ws !== undefined && ws.device_id === id) {
        await cancelPendingEscalationForWorkspace(ws.id, 'device_revoked')
        await webProxy.sleepWorkspace(ws).catch(() => undefined)
        await webWorkspaceStore.updateWorkspace(ws.id, { deviceId: null, pendingWorkspaceKind: null })
      }
    }
    // The device's gateway key stops working now, wherever a copy of it went.
    await composer.revokeDeviceKey(id)
    await knowledgeStore.revokeDeviceToken(id)
    await market.revokeSkillDeviceToken(id)
    revisionNotifier.notify('device_revoked')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'device.revoked', target: id })
    sendJson(ctx.res, 200, { ok: true })
  })

  function parseAuditFilter(q: URLSearchParams) {
    const number = (name: string): number | undefined => {
      const raw = q.get(name)
      if (raw === null || raw === '') return undefined
      const parsed = Number(raw)
      return Number.isFinite(parsed) ? parsed : undefined
    }
    const sourceRaw = q.get('source')
    const source: 'server' | 'client' | undefined = sourceRaw === 'server' || sourceRaw === 'client' ? sourceRaw : undefined
    const search = q.get('q') ?? ''
    const riskOnly = q.get('risk') === '1'
    return {
      ...q.get('action') !== null && { action: q.get('action') ?? '' },
      ...q.get('actor') !== null && { actorId: q.get('actor') ?? '' },
      ...source !== undefined && { source },
      ...search.trim() !== '' && { search: search.trim() },
      ...riskOnly && { riskOnly: true },
      ...number('since') !== undefined && { since: number('since') },
      ...number('until') !== undefined && { until: number('until') },
      ...number('limit') !== undefined && { limit: number('limit') },
      ...number('before') !== undefined && { beforeSeq: number('before') },
    }
  }

  router.get('/admin/api/audit', async (ctx) => {
    await requireAuditRead(ctx)
    sendJson(ctx.res, 200, await queryAudit(db, store.tenantId, parseAuditFilter(ctx.url.searchParams)))
  })
  router.get('/admin/api/audit/export', async (ctx) => {
    const me = await requireAuditRead(ctx)
    const q = ctx.url.searchParams
    const format = q.get('format') === 'json' ? 'json' : 'csv'
    const baseFilter = parseAuditFilter(q)
    const maxRows = 10_000
    const pageSize = 1_000
    const dayTag = localDay(Date.now(), config.timeZone)
    const writeChunk = async (chunk: string): Promise<boolean> => {
      if (ctx.res.closed || ctx.res.destroyed || ctx.res.writableEnded) return false
      if (ctx.res.write(chunk)) return true
      let failed = false
      await new Promise<void>((resolve) => {
        const onDrain = (): void => { cleanup(); resolve() }
        const onClose = (): void => { cleanup(); resolve() }
        const onError = (): void => { failed = true; cleanup(); resolve() }
        const cleanup = (): void => {
          ctx.res.off('drain', onDrain)
          ctx.res.off('close', onClose)
          ctx.res.off('error', onError)
        }
        ctx.res.once('drain', onDrain)
        ctx.res.once('close', onClose)
        ctx.res.once('error', onError)
      })
      return !failed && !ctx.res.closed && !ctx.res.destroyed && !ctx.res.writableEnded
    }
    let writtenRows = 0
    let beforeSeq: number | undefined = baseFilter.beforeSeq

    if (format === 'json') {
      const [tenant, integrity] = await Promise.all([
        store.tenant(),
        verifyAudit(db, store.tenantId),
      ])
      const file = 'dsmatrix-audit-' + dayTag + '.json'
      ctx.res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="' + file + '"',
      })
      const prefix = '{"exportedAt":' + JSON.stringify(new Date().toISOString())
        + ',"organization":' + JSON.stringify({ id: tenant.id, name: tenant.name })
        + ',"integrity":' + JSON.stringify(integrity)
        + ',"events":['
      let ok = await writeChunk(prefix)
      while (ok && writtenRows < maxRows) {
        const page = await queryAudit(db, store.tenantId, {
          ...baseFilter,
          limit: Math.min(pageSize, maxRows - writtenRows),
          ...beforeSeq !== undefined && { beforeSeq },
        })
        if (page.length === 0) break
        let buf = ''
        for (const ev of page) {
          buf += (writtenRows === 0 ? '' : ',') + JSON.stringify(ev)
          writtenRows += 1
        }
        ok = await writeChunk(buf)
        const lastSeq = Number(page.at(-1)?.['seq'])
        if (page.length < pageSize || !Number.isFinite(lastSeq)) break
        beforeSeq = lastSeq
      }
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'audit.exported',
        detail: { format, rows: writtenRows },
      })
      if (ok && !ctx.res.closed && !ctx.res.destroyed) {
        ctx.res.end('],"count":' + String(writtenRows) + '}\n')
      }
      return
    }

    const file = 'dsmatrix-audit-' + dayTag + '.csv'
    const header = ['seq', 'time', 'actor_type', 'actor_id', 'actor_name', 'action', 'target', 'source', 'detail', 'hash']
    ctx.res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="' + file + '"',
    })
    const people = new Map<string, string>()
    let ok = await writeChunk('\ufeff' + header.join(',') + '\r\n')
    while (ok && writtenRows < maxRows) {
      const page = await queryAudit(db, store.tenantId, {
        ...baseFilter,
        limit: Math.min(pageSize, maxRows - writtenRows),
        ...beforeSeq !== undefined && { beforeSeq },
      })
      if (page.length === 0) break
      const missingIds = [...new Set(
        page
          .map(ev => (typeof ev['actorId'] === 'string' ? ev['actorId'] : ''))
          .filter(id => id !== '' && id !== 'bootstrap' && !people.has(id)),
      )]
      if (missingIds.length > 0) {
        const foundUsers = await store.usersByIds(missingIds)
        for (const u of foundUsers) people.set(u.id, u.name)
        for (const id of missingIds) {
          if (!people.has(id)) people.set(id, '')
        }
      }
      let buf = ''
      for (const ev of page) {
        const actorId = typeof ev['actorId'] === 'string' ? ev['actorId'] : ''
        const actorName = actorId === 'bootstrap' ? 'bootstrap' : (people.get(actorId) ?? '')
        buf += [
          ev['seq'],
          new Date(Number(ev['at'])).toISOString(),
          ev['actorType'] ?? '',
          actorId,
          actorName,
          ev['action'] ?? '',
          ev['target'] ?? '',
          ev['source'] ?? 'server',
          ev['detail'] === undefined ? '' : JSON.stringify(ev['detail']),
          ev['hash'] ?? '',
        ].map(csvCell).join(',') + '\r\n'
        writtenRows += 1
      }
      ok = await writeChunk(buf)
      const lastSeq = Number(page.at(-1)?.['seq'])
      if (page.length < pageSize || !Number.isFinite(lastSeq)) break
      beforeSeq = lastSeq
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'audit.exported',
      detail: { format, rows: writtenRows },
    })
    if (ok && !ctx.res.closed && !ctx.res.destroyed) {
      ctx.res.end()
    }
  })
  router.get('/admin/api/audit/verify', async (ctx) => { await requireAuditRead(ctx); sendJson(ctx.res, 200, await verifyAudit(db, store.tenantId)) })

  // ---------- identity sources ----------

  function safeDirectorySummary(cfg: DirectoryConfig | undefined, fromEnv: boolean) {
    if (cfg === undefined) return null
    if (cfg.kind === 'feishu') {
      return { kind: 'feishu', appId: cfg.feishu.appId, lark: cfg.feishu.apiUrl.includes('larksuite.com'), hasSecret: cfg.feishu.appSecret !== '', fromEnv }
    }
    if (cfg.kind === 'dingtalk') {
      return { kind: 'dingtalk', clientId: cfg.dingtalk.clientId, corpId: cfg.dingtalk.corpId, hasSecret: cfg.dingtalk.clientSecret !== '', fromEnv }
    }
    return { kind: 'wecom', corpId: cfg.wecom.corpId, agentId: cfg.wecom.agentId, hasSecret: cfg.wecom.secret !== '', fromEnv }
  }

  function safeOidcSummary(cfg: OidcConfig | undefined, fromEnv: boolean) {
    if (cfg === undefined) return null
    return {
      issuer: cfg.issuer,
      clientId: cfg.clientId,
      label: cfg.label,
      scopes: cfg.scopes,
      trustEmail: cfg.trustEmail,
      fetchUserInfo: cfg.fetchUserInfo !== false,
      nameClaim: cfg.nameClaim ?? '',
      emailClaim: cfg.emailClaim ?? '',
      claimMappings: cfg.claimMappings ?? {},
      captureExtraClaims: cfg.captureExtraClaims === true,
      matchAttribute: cfg.matchAttribute ?? '',
      hasSecret: Boolean(cfg.clientSecret),
      fromEnv,
    }
  }

  function parseDirectoryPayload(body: Record<string, unknown>, prev: DirectoryConfig | undefined): DirectoryConfig {
    const kind = typeof body['kind'] === 'string' ? body['kind'] : ''
    const pick = (key: string, fallback = ''): string => {
      const value = typeof body[key] === 'string' ? body[key].trim() : ''
      return value !== '' ? value : fallback
    }
    if (kind === 'feishu') {
      const appId = pick('appId')
      const appSecret = pick('appSecret', prev?.kind === 'feishu' ? prev.feishu.appSecret : '')
      if (appId === '' || appSecret === '') throw new HttpError(400, 'invalid_identity_config', 'App ID and App Secret are required')
      const lark = body['lark'] === true
      return {
        kind: 'feishu',
        feishu: {
          appId, appSecret,
          apiUrl: lark ? 'https://open.larksuite.com' : 'https://open.feishu.cn',
          accountsUrl: lark ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn',
        },
      }
    }
    if (kind === 'dingtalk') {
      const clientId = pick('clientId')
      const clientSecret = pick('clientSecret', prev?.kind === 'dingtalk' ? prev.dingtalk.clientSecret : '')
      const corpId = pick('corpId')
      if (clientId === '' || clientSecret === '' || corpId === '') throw new HttpError(400, 'invalid_identity_config', 'Client ID, Client Secret and Corp ID are required')
      return {
        kind: 'dingtalk',
        dingtalk: {
          clientId, clientSecret, corpId,
          apiUrl: 'https://api.dingtalk.com', oapiUrl: 'https://oapi.dingtalk.com', loginUrl: 'https://login.dingtalk.com',
        },
      }
    }
    if (kind === 'wecom') {
      const corpId = pick('corpId')
      const agentId = pick('agentId')
      const secret = pick('secret', prev?.kind === 'wecom' ? prev.wecom.secret : '')
      if (corpId === '' || agentId === '' || secret === '') throw new HttpError(400, 'invalid_identity_config', 'Corp ID, Agent ID and Secret are required')
      return {
        kind: 'wecom',
        wecom: { corpId, agentId, secret, apiUrl: 'https://qyapi.weixin.qq.com', loginUrl: 'https://login.work.weixin.qq.com' },
      }
    }
    throw new HttpError(400, 'invalid_identity_config', 'kind must be feishu, dingtalk or wecom')
  }

  function parseOidcPayload(body: Record<string, unknown>, prev: OidcConfig | undefined): OidcConfig {
    const issuerRaw = typeof body['issuer'] === 'string' ? body['issuer'].trim() : ''
    const clientId = typeof body['clientId'] === 'string' ? body['clientId'].trim() : ''
    const issuer = normalizeOidcIssuer(issuerRaw)
    if (issuer === undefined) throw new HttpError(400, 'invalid_oidc_issuer')
    if (clientId === '') throw new HttpError(400, 'invalid_identity_config', 'Client ID is required')
    const clientSecretRaw = typeof body['clientSecret'] === 'string' ? body['clientSecret'].trim() : ''
    if (prev !== undefined && prev.clientSecret !== undefined && prev.clientSecret !== '' && clientSecretRaw === '' && prev.issuer.replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) {
      throw new HttpError(400, 'oidc_credentials_changed_target', 'Changing OIDC issuer requires re-entering the client secret.')
    }
    const clientSecret = clientSecretRaw !== '' ? clientSecretRaw : prev?.clientSecret
    const label = typeof body['label'] === 'string' && body['label'].trim() !== '' ? body['label'].trim().slice(0, 60) : 'Company SSO'
    const rawScopes = typeof body['scopes'] === 'string' && body['scopes'].trim() !== '' ? body['scopes'].trim() : 'openid profile email'
    const scopeTokens = rawScopes.split(/\s+/).filter(Boolean)
    if (!scopeTokens.includes('openid')) scopeTokens.unshift('openid')
    const scopes = [...new Set(scopeTokens)].join(' ')
    const fetchUserInfo = body['fetchUserInfo'] === undefined ? true : body['fetchUserInfo'] === true
    const nameClaim = typeof body['nameClaim'] === 'string' ? body['nameClaim'].trim() : ''
    if (nameClaim !== '' && !CLAIM_PATH_RE.test(nameClaim)) throw new HttpError(400, 'invalid_oidc_claims', 'Invalid nameClaim')
    const emailClaim = typeof body['emailClaim'] === 'string' ? body['emailClaim'].trim() : ''
    if (emailClaim !== '' && !CLAIM_PATH_RE.test(emailClaim)) throw new HttpError(400, 'invalid_oidc_claims', 'Invalid emailClaim')
    const claimMappings = body['claimMappings'] !== undefined ? parseClaimMappings(body['claimMappings']) : {}
    const captureExtraClaims = body['captureExtraClaims'] === true
    const matchAttribute = typeof body['matchAttribute'] === 'string' ? body['matchAttribute'].trim() : ''
    if (matchAttribute !== '' && !ATTRIBUTE_KEY_RE.test(matchAttribute)) throw new HttpError(400, 'invalid_oidc_claims', 'Invalid matchAttribute')
    return {
      issuer, clientId, scopes, label, trustEmail: body['trustEmail'] === true, fetchUserInfo,
      ...nameClaim !== '' && { nameClaim },
      ...emailClaim !== '' && { emailClaim },
      ...Object.keys(claimMappings).length > 0 && { claimMappings },
      ...captureExtraClaims && { captureExtraClaims: true },
      ...matchAttribute !== '' && { matchAttribute },
      ...clientSecret !== undefined && clientSecret !== '' && { clientSecret },
    }
  }

  router.get('/admin/api/identity', async (ctx) => {
    await admin(ctx, false)
    const dirCfg = activeDirectoryConfig()
    const oidcCfg = activeOidcConfig()
    const [tenant, authHealth] = await Promise.all([store.tenant(), authHealthSummary()])
    const passwordLoginMode = passwordLoginModeOf(tenant)
    sendJson(ctx.res, 200, {
      passwordLoginEnabled: passwordLoginMode === 'all',
      passwordLoginMode,
      authHealth,
      signIn: auth.signInMethods(passwordLoginMode, 'console').map(method => ({ ...method, ...method.id !== 'dev' && method.id !== 'password' && { callbackUrl: auth.callbackUrl(method.id) } })),
      callbacks: {
        feishu: auth.callbackUrl('feishu'),
        dingtalk: auth.callbackUrl('dingtalk'),
        wecom: auth.callbackUrl('wecom'),
        oidc: auth.callbackUrl('oidc'),
      },
      configured: {
        directory: safeDirectorySummary(dirCfg, storedIdentity.directory === undefined && config.directory !== undefined),
        oidc: safeOidcSummary(oidcCfg, storedIdentity.oidc === undefined && config.oidc !== undefined),
      },
      directory: directory === undefined ? null : {
        source: directory.source,
        intervalMinutes: directory.intervalMinutes,
        maxDisablePercent: config.directorySync.maxDisablePercent,
        running: directory.isRunning(),
        runs: await directory.runs(20),
        managed: (await db.get<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND source = $2 AND status = 'active'", [store.tenantId, directory.source]))?.count ?? 0,
      },
    })
  })
  router.post('/admin/api/identity/directory/test', async (ctx) => {
    await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const nextDir = parseDirectoryPayload(body, activeDirectoryConfig())
    const built = createIdentitySources({ ...config, directory: nextDir, oidc: undefined }, fetchImpl)
    const connector = built.signIn.find(item => item.id === nextDir.kind)
    if (connector === undefined) throw new HttpError(400, 'invalid_identity_config')
    try {
      const result = await connector.test()
      sendJson(ctx.res, 200, { ok: true, summary: result.summary, summaries: result.summaries })
    } catch (error) {
      if (error instanceof IdentityError) throw new HttpError(error.status, error.code, error.message)
      throw error
    }
  })
  router.put('/admin/api/identity/directory', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    let savedDir!: DirectoryConfig
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      const nextDir = parseDirectoryPayload(body, fresh.directory ?? config.directory)
      const kind = nextDir.kind
      // Switching providers is not a configuration edit: external ids and department
      // trees do not translate automatically. Refuse it while legacy rows exist;
      // otherwise the first sync of the new source can duplicate the whole organisation.
      const legacy = await db.get<{ count: number }>(
        "SELECT (SELECT COUNT(*) FROM users WHERE tenant_id = $1 AND account_kind = 'human' AND source IS NOT NULL AND source <> $2) + (SELECT COUNT(*) FROM departments WHERE tenant_id = $1 AND source IS NOT NULL AND source <> $2) AS count",
        [store.tenantId, kind])
      if ((legacy?.count ?? 0) > 0) {
        throw new HttpError(409, 'identity_provider_switch', 'Refusing to switch directory provider while members or departments managed by the previous provider still exist.')
      }
      const nextOidc = fresh.oidc ?? config.oidc
      await assertVerifiedSsoContinuity({
        directory: nextDir,
        oidc: nextOidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      // Construct once before persisting, so malformed settings cannot leave the
      // database ahead of the connectors actually in use.
      createIdentitySources({ ...config, directory: nextDir, oidc: nextOidc }, fetchImpl)
      await commitIdentityColumn('directory', fresh, { ...fresh, directory: nextDir })
      savedDir = nextDir
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'identity.directory.saved', target: savedDir.kind })
    sendJson(ctx.res, 200, { ok: true, directory: safeDirectorySummary(savedDir, false) })
  })
  router.delete('/admin/api/identity/directory', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    let prevKind = ''
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      prevKind = fresh.directory?.kind ?? config.directory?.kind ?? ''
      await assertFormalLoginRemains({
        directory: config.directory,
        oidc: fresh.oidc ?? config.oidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      await commitIdentityColumn('directory', fresh, { ...fresh, directory: undefined })
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'identity.directory.removed', target: prevKind })
    sendJson(ctx.res, 200, { ok: true })
  })
  router.post('/admin/api/identity/oidc/test', async (ctx) => {
    await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const nextOidc = parseOidcPayload(body, activeOidcConfig())
    const built = createIdentitySources({ ...config, directory: undefined, oidc: nextOidc }, fetchImpl)
    const connector = built.signIn.find(item => item.id === 'oidc')
    if (connector === undefined) throw new HttpError(400, 'invalid_identity_config')
    try {
      const result = await connector.test()
      sendJson(ctx.res, 200, { ok: true, summary: result.summary, summaries: result.summaries })
    } catch (error) {
      if (error instanceof IdentityError) throw new HttpError(error.status, error.code, error.message)
      throw error
    }
  })
  router.put('/admin/api/identity/oidc', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req)
    let savedOidc!: OidcConfig
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      const nextOidc = parseOidcPayload(body, fresh.oidc ?? config.oidc)
      const nextDir = fresh.directory ?? config.directory
      await assertVerifiedSsoContinuity({
        directory: nextDir,
        oidc: nextOidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      createIdentitySources({ ...config, directory: nextDir, oidc: nextOidc }, fetchImpl)
      await commitIdentityColumn('oidc', fresh, { ...fresh, oidc: nextOidc })
      savedOidc = nextOidc
    })
    await store.audit({
      actorType: 'admin', actorId: me.id, action: 'identity.oidc.saved', target: savedOidc.issuer,
      detail: {
        scopes: savedOidc.scopes, fetchUserInfo: savedOidc.fetchUserInfo, captureExtraClaims: savedOidc.captureExtraClaims === true,
        ...savedOidc.claimMappings !== undefined && Object.keys(savedOidc.claimMappings).length > 0 && { mappedAttributes: Object.keys(savedOidc.claimMappings).sort() },
        ...savedOidc.matchAttribute !== undefined && { matchAttribute: savedOidc.matchAttribute },
      },
    })
    sendJson(ctx.res, 200, { ok: true, oidc: safeOidcSummary(savedOidc, false) })
  })
  router.delete('/admin/api/identity/oidc', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    await mutateIdentity(async () => {
      const fresh = await loadStoredIdentity()
      await assertFormalLoginRemains({
        directory: fresh.directory ?? config.directory,
        oidc: config.oidc,
        passwordLoginMode: passwordLoginModeOf(await store.tenant()),
      })
      await commitIdentityColumn('oidc', fresh, { ...fresh, oidc: undefined })
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'identity.oidc.removed', target: 'oidc' })
    sendJson(ctx.res, 200, { ok: true })
  })
  router.post('/admin/api/identity/directory/preview', async (ctx) => {
    await admin(ctx, false)
    if (directory === undefined) throw new HttpError(404, 'no_directory')
    sendJson(ctx.res, 200, await directory.preview())
  })
  router.post('/admin/api/identity/directory/sync', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (directory === undefined) throw new HttpError(404, 'no_directory')
    const body = await readJson(ctx.req) as { force?: unknown }
    const force = body.force === true
    if (force) {
      if (!caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required to force a directory sync.')
    } else if (!caps.canManageSystem) {
      throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    }
    sendJson(ctx.res, 200, await directory.run({ trigger: 'manual', force, actor: me.id }))
  })

  /** The file IT distributes with the installer. */
  router.get('/admin/api/enrollment', async (ctx) => {
    await admin(ctx, false)
    const tenant = await store.tenant()
    const enrollment: Enrollment = { schema: ENROLLMENT_SCHEMA, version: 1, server: config.publicUrl, organization: { id: tenant.id, name: tenant.name }, keys: await store.publicKeys() }
    // IT decides per distribution whether MDM enrollment.json grants pre-sign-in opt-out; DesiredState carries the live org toggle.
    if (ctx.url.searchParams.get('personal') === '1') enrollment.allowPersonal = true
    ctx.res.setHeader('content-disposition', 'attachment; filename="enrollment.json"')
    sendJson(ctx.res, 200, enrollment)
  })

  /**
   * The address people paste into the client to join by themselves. The
   * fragment carries the check code of the organisation's keys: browsers and
   * clients never send it to the server, and over plain HTTP it is what tells
   * the client the keys it received are this organisation's.
   */
  router.get(API.tlsCa, async (ctx) => {
    if (config.tlsCaPem === undefined) throw new HttpError(404, 'tls_ca_not_configured')
    const [tenant, publicKeys, key] = await Promise.all([store.tenant(), store.publicKeys(), store.signingKey()])
    const payload: EnterpriseTlsCaDocument = {
      schema: TLS_CA_SCHEMA,
      version: 1,
      server: new URL(config.publicUrl).origin,
      organization: { id: tenant.id, name: tenant.name },
      keys: publicKeys,
      caPem: config.tlsCaPem,
    }
    ctx.res.setHeader('cache-control', 'no-cache')
    sendJson(ctx.res, 200, signDocument(payload, key.privateKey, key.record.keyId))
  })

  router.get('/admin/api/tls-ca.pem', async (ctx) => {
    await admin(ctx, false)
    if (config.tlsCaPem === undefined) throw new HttpError(404, 'tls_ca_not_configured')
    ctx.res.writeHead(200, {
      'content-type': 'application/x-pem-file; charset=utf-8',
      'content-disposition': 'attachment; filename="ca.pem"',
      'cache-control': 'no-store',
    })
    ctx.res.end(config.tlsCaPem)
  })

  router.get('/admin/api/join-address', async (ctx) => {
    await admin(ctx, false)
    const [tenant, publicKeys, publishedVer] = await Promise.all([
      store.tenant(),
      store.publicKeys(),
      clientReleases.publishedVersion(),
    ])
    const fingerprint = keyFingerprint(publicKeys)
    const server = new URL(config.publicUrl).origin
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    sendJson(ctx.res, 200, {
      server,
      fingerprint,
      address: server + '/#key=' + fingerprint,
      secure: server.startsWith('https:'),
      hasCustomCa: config.tlsCaPem !== undefined,
      downloadPortal: {
        enabled: portal.enabled,
        url: server + '/download',
        publishedVersion: publishedVer ?? null,
      },
    })
  })

  /** Built-in gateway: requests per person over the last days. */
  router.get('/admin/api/usage', async (ctx) => {
    await admin(ctx, false)
    const days = Math.min(Math.max(Number(ctx.url.searchParams.get('days') ?? 30) || 30, 1), 365)
    const since = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10)
    const rows = await db.all<{ user_id: string; day: string; requests: number; prompt_tokens: number; completion_tokens: number }>(
      'SELECT user_id, day, requests, prompt_tokens, completion_tokens FROM gateway_usage WHERE tenant_id = $1 AND day >= $2 ORDER BY day', [store.tenantId, since])
    sendJson(ctx.res, 200, { since, rows: rows.map(row => ({ ...row, requests: Number(row.requests), prompt_tokens: Number(row.prompt_tokens), completion_tokens: Number(row.completion_tokens) })) })
  })

  // ---------- model catalog, usage and limits (built-in gateway) ----------

  const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
  const shiftDay = (day: string, days: number): string => new Date(Date.parse(day + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10)
  /** Range and filters from the query string; the last 30 days by default. */
  async function usageFilter(ctx: Context): Promise<Parameters<Metering['summary']>[0]> {
    const query = ctx.url.searchParams
    const today = localDay(Date.now(), config.timeZone)
    const to = DAY_PATTERN.test(query.get('to') ?? '') ? query.get('to') as string : today
    const from = DAY_PATTERN.test(query.get('from') ?? '') ? query.get('from') as string : shiftDay(to, -29)
    const filter: Parameters<Metering['summary']>[0] = { from: from <= to ? from : to, to }
    if (query.get('user')) filter.userId = query.get('user') as string
    if (query.get('department')) filter.departmentIds = await metering.subtree(query.get('department') as string)
    if (query.get('model')) filter.model = query.get('model') as string
    if (query.get('client')) filter.client = query.get('client') as string
    if (query.get('status')) filter.status = query.get('status') as string
    return filter
  }

  router.get('/admin/api/catalog', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, { upstreams: await metering.upstreams(), models: await metering.models() })
  })
  router.post('/admin/api/catalog/upstreams', async (ctx) => {
    const me = await admin(ctx)
    sendJson(ctx.res, 200, await saveProvider(me.id, undefined, await readJson(ctx.req) as Record<string, unknown>))
  })
  router.patch('/admin/api/catalog/upstreams/:id', async (ctx) => {
    const me = await admin(ctx)
    sendJson(ctx.res, 200, await saveProvider(me.id, ctx.params['id'], await readJson(ctx.req) as Record<string, unknown>))
  })
  async function saveProvider(actorId: string, id: string | undefined, body: Record<string, unknown>) {
    const selected = body['models'] ?? []
    if (!Array.isArray(selected) || selected.length > 200) throw new HttpError(400, 'invalid_models')
    const builtIn = id === 'default' && 'models' in body && !('name' in body || 'baseUrl' in body || 'apiKey' in body)
    const { saved, added } = await db.transaction(async (transaction) => {
      const catalog = createMetering(transaction, store.tenantId, sealer, config)
      const saved = builtIn ? (await catalog.upstreams()).find(item => item.id === id) : await catalog.saveUpstream(id, body)
      if (saved === undefined) throw new HttpError(404, 'upstream_not_found')
      return { saved, added: selected.length === 0 ? [] : await catalog.addUpstreamModels(saved.id, selected) }
    })
    metering.invalidateCache()
    await store.bumpRevision()
    if (!builtIn) {
      await store.audit({ actorType: 'admin', actorId, action: id === undefined ? 'catalog.upstream.created' : 'catalog.upstream.updated', target: saved.id,
        detail: { name: saved.name, baseUrl: saved.baseUrl, ...id !== undefined && { keyChanged: typeof body['apiKey'] === 'string' && body['apiKey'] !== '' } } })
    }
    for (const model of added) {
      await store.audit({ actorType: 'admin', actorId, action: 'catalog.model.saved', target: model.id,
        detail: { upstream: model.upstreamId, upstreamModel: model.upstreamModel, prices: model.prices, enabled: model.enabled } })
    }
    return { ...saved, models: saved.models + added.length }
  }
  router.delete('/admin/api/catalog/upstreams/:id', async (ctx) => {
    const me = await admin(ctx)
    await metering.deleteUpstream(ctx.params['id'] ?? '')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'catalog.upstream.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })
  /** List models before saving a new provider or changed connection settings. */
  router.post('/admin/api/catalog/upstreams/test', async (ctx) => {
    await admin(ctx)
    const body = await readJson(ctx.req) as Record<string, unknown>
    const key = typeof body['apiKey'] === 'string' ? body['apiKey'].trim() : ''
    await probeUpstream(ctx, { url: metering.baseUrl(body['baseUrl']), ...key && { key } })
  })
  router.post('/admin/api/catalog/upstreams/:id/test', async (ctx) => {
    await admin(ctx)
    const target = await metering.upstreamTarget(ctx.params['id'] ?? '')
    if (target === undefined) throw new HttpError(404, 'upstream_not_found')
    await probeUpstream(ctx, target)
  })
  async function probeUpstream(ctx: Context, target: { url: string; key?: string }) {
    const started = Date.now()
    try {
      const response = await safeOutboundFetch(
        target.url + '/models',
        {
          headers: target.key === undefined ? {} : { authorization: 'Bearer ' + target.key },
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        },
        {
          allowedProtocols: ['https:', 'http:'],
          allowPrivateEndpoints: config.allowPrivateEndpoints === true,
        },
        fetchImpl,
      )
      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBody(response)
        sendJson(ctx.res, 200, { ok: false, status: response.status, ms: Date.now() - started, models: [], error: 'upstream_redirect_rejected' })
        return
      }
      let body: { data?: Array<{ id?: unknown }> } | null = null
      try {
        const raw = await readBoundedText(response, 2 * 1024 * 1024, 'Upstream /models')
        body = JSON.parse(raw) as { data?: Array<{ id?: unknown }> } | null
      } catch {
        await cancelResponseBody(response)
      }
      const models = (body?.data ?? []).map(item => item.id).filter((id): id is string => typeof id === 'string').slice(0, 200)
      sendJson(ctx.res, 200, { ok: response.ok, status: response.status, ms: Date.now() - started, models })
    } catch (error) {
      sendJson(ctx.res, 200, { ok: false, ms: Date.now() - started, models: [], error: error instanceof Error ? error.message : String(error) })
    }
  }
  router.put('/admin/api/catalog/models/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const prev = await metering.model(id)
    const body = await readJson(ctx.req) as Record<string, unknown>
    const saved = await metering.saveModel(id, body, body['createOnly'] === true)
    await store.bumpRevision()
    const toggleOnly = prev !== undefined && body['enabled'] !== undefined && prev.enabled !== saved.enabled
      && Object.keys(body).every(key => key === 'enabled')
    const action = toggleOnly ? (saved.enabled ? 'catalog.model.enabled' : 'catalog.model.disabled') : 'catalog.model.saved'
    await store.audit({ actorType: 'admin', actorId: me.id, action, target: saved.id, detail: { name: saved.name, upstream: saved.upstreamId, upstreamModel: saved.upstreamModel, prices: saved.prices, enabled: saved.enabled } })
    sendJson(ctx.res, 200, saved)
  })
  router.delete('/admin/api/catalog/models/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const profilesUsingModel = (await store.profiles())
      .filter(profile => Object.values(profile.spec.models?.providers ?? {}).some(route => (route.models ?? []).some(model => model.id === id)))
      .map(profile => profile.name)
    const usedAsFallback = (await metering.quotas()).some(quota => quota.fallbackModel === id)
    if (profilesUsingModel.length > 0 || usedAsFallback) {
      throw new HttpError(409, 'model_in_use', 'model is still referenced by profiles or quotas')
    }
    await metering.deleteModel(id)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'catalog.model.deleted', target: id })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/usage/summary', async (ctx) => {
    await admin(ctx, false)
    const topN = parseBoundedInt(ctx.url.searchParams.get('topN'), 50, 1, 200)
    sendJson(ctx.res, 200, await metering.summary(await usageFilter(ctx), topN))
  })
  function usageCursor(url: URL): { at: number; id: string } | undefined {
    const raw = url.searchParams.get('cursor') ?? ''
    const separator = raw.indexOf(':')
    if (separator <= 0) return undefined
    const at = Number(raw.slice(0, separator))
    const id = raw.slice(separator + 1)
    return Number.isFinite(at) && at > 0 && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? { at, id } : undefined
  }
  function legacyBefore(url: URL): number | undefined {
    const before = Number(url.searchParams.get('before') ?? '')
    return Number.isFinite(before) && before > 0 ? before : undefined
  }
  router.get('/admin/api/usage/requests', async (ctx) => {
    await admin(ctx, false)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 500)
    sendJson(ctx.res, 200, await metering.requests(await usageFilter(ctx), limit, legacyBefore(ctx.url), usageCursor(ctx.url)))
  })
  async function mcpUsageFilter(ctx: Context): Promise<Parameters<Metering['mcpSummary']>[0]> {
    const query = ctx.url.searchParams
    const today = localDay(Date.now(), config.timeZone)
    const to = DAY_PATTERN.test(query.get('to') ?? '') ? query.get('to') as string : today
    const from = DAY_PATTERN.test(query.get('from') ?? '') ? query.get('from') as string : shiftDay(to, -29)
    const filter: Parameters<Metering['mcpSummary']>[0] = { from: from <= to ? from : to, to }
    if (query.get('user')) filter.userId = query.get('user') as string
    if (query.get('department')) filter.departmentIds = await metering.subtree(query.get('department') as string)
    if (query.get('mcp')) filter.mcpId = query.get('mcp') as string
    if (query.get('tool')) filter.toolName = query.get('tool') as string
    if (query.get('status')) filter.status = query.get('status') as string
    return filter
  }
  router.get('/admin/api/usage/mcp/summary', async (ctx) => {
    await admin(ctx, false)
    const topN = parseBoundedInt(ctx.url.searchParams.get('topN'), 50, 1, 200)
    sendJson(ctx.res, 200, await metering.mcpSummary(await mcpUsageFilter(ctx), topN))
  })
  router.get('/admin/api/usage/mcp/requests', async (ctx) => {
    await admin(ctx, false)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 50, 1, 500)
    sendJson(ctx.res, 200, await metering.mcpRequests(await mcpUsageFilter(ctx), limit, legacyBefore(ctx.url), usageCursor(ctx.url)))
  })
  /** Every request in the selected range, with only metadata. */
  async function exportUsage(ctx: Context, mcp: boolean): Promise<void> {
    const me = await admin(ctx, false)
    const [filter, users, deps] = await Promise.all([
      mcp ? mcpUsageFilter(ctx) : usageFilter(ctx),
      store.users({ accountKind: 'all' }),
      store.departments(),
    ])
    const people = new Map(users.map(user => [user.id, user]))
    const departments = new Map(deps.map(department => [department.id, department.name]))
    const fields = mcp
      ? ['mcp', 'tool', 'method', 'client', 'status', 'http_status', 'error', 'duration_ms']
      : ['model', 'served_model', 'fallback_from', 'upstream', 'client', 'endpoint', 'stream', 'status', 'http_status', 'error', 'stop_reason',
          'input_tokens', 'cache_read_tokens', 'output_tokens', 'reasoning_tokens', 'cost_yuan', 'ttft_ms', 'duration_ms']
    const read = mcp ? metering.mcpRequests : metering.requests
    const file = (mcp ? 'dsmatrix-mcp-usage-' : 'dsmatrix-usage-') + filter.from + '-' + filter.to + '.csv'
    await sendCsv(ctx.res, file, ['time', 'member', 'email', 'department', ...fields], (size, cursor) => read(filter, size, undefined, cursor), row => {
      const person = people.get(String(row['user_id']))
      const common = [
        new Date(Number(row['started_at'])).toISOString(), person?.name ?? row['user_id'], person?.email ?? '', departments.get(String(row['department_id'])) ?? '',
      ]
      if (mcp) return [...common, row['mcp_id'], row['tool_name'], row['method'], row['client'], row['status'], row['http_status'], row['error'], row['duration_ms']]
      return [...common, row['model'], row['served_model'], row['fallback_from'], row['upstream_id'], row['client'], row['endpoint'],
        Number(row['stream']) === 1 ? 'yes' : 'no', row['status'], row['http_status'], row['error'], row['stop_reason'],
        row['input_tokens'], row['cache_read_tokens'], row['output_tokens'], row['reasoning_tokens'],
        row['cost_micros'] === null ? '' : (Number(row['cost_micros']) / 1_000_000).toFixed(6), row['ttft_ms'], row['duration_ms']]
    }, rows => store.audit({ actorType: 'admin', actorId: me.id, action: 'usage.exported', detail: { ...mcp && { kind: 'mcp' }, from: filter.from, to: filter.to, rows } }))
  }
  router.get('/admin/api/usage/mcp/export', ctx => exportUsage(ctx, true))
  router.get('/admin/api/usage/export', ctx => exportUsage(ctx, false))

  router.get('/admin/api/quotas', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, await metering.overview())
  })
  router.post('/admin/api/quotas', async (ctx) => {
    const me = await admin(ctx)
    const saved = await metering.saveQuota(undefined, await readJson(ctx.req) as Record<string, unknown>)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'quota.created', target: saved.id, detail: { ...saved } })
    sendJson(ctx.res, 200, saved)
  })
  router.patch('/admin/api/quotas/:id', async (ctx) => {
    const me = await admin(ctx)
    const saved = await metering.saveQuota(ctx.params['id'], await readJson(ctx.req) as Record<string, unknown>)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'quota.updated', target: saved.id, detail: { ...saved } })
    sendJson(ctx.res, 200, saved)
  })
  router.delete('/admin/api/quotas/:id', async (ctx) => {
    const me = await admin(ctx)
    await metering.deleteQuota(ctx.params['id'] ?? '')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'quota.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })
  router.get('/admin/api/users/:id/quotas', async (ctx) => {
    await admin(ctx, false)
    const person = await store.user(ctx.params['id'] ?? '')
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    sendJson(ctx.res, 200, await metering.statusFor(person))
  })

  // ---------- organisation market ----------

  /** The approved plugins as a format 1 index, for the person the token names. */
  router.get('/v1/market/:token/index.json', async (ctx) => {
    const userId = market.tokenUser(ctx.params['token'] ?? '')
    const person = userId === undefined ? undefined : await store.user(userId)
    if (person === undefined || person.status !== 'active') throw new HttpError(404, 'not_found')
    const tenant = await store.tenant()
    ctx.res.setHeader('cache-control', 'private, max-age=60')
    sendJson(ctx.res, 200, await market.index(tenant.name, market.registryUrl(person.id)))
  })

  async function requireMarketPerson(token: string) {
    const userId = market.tokenUser(token)
    const person = userId === undefined ? undefined : await store.user(userId)
    if (person === undefined || person.status !== 'active') throw new HttpError(404, 'not_found')
    return person
  }

  function isSelfMarketUrl(url: string): boolean {
    try {
      const target = new URL(url)
      const pub = new URL(config.publicUrl)
      return target.origin === pub.origin && target.pathname.startsWith('/v1/market/')
    } catch {
      return false
    }
  }

  async function servePackument(ctx: Context, pkgName: string): Promise<void> {
    const person = await requireMarketPerson(ctx.params['token'] ?? '')
    if (!isValidPackageName(pkgName)) {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    const result = await market.packument(pkgName, market.registryUrl(person.id))
    if (result.status === 'blocked') {
      sendJson(ctx.res, 403, { error: 'Plugin is blocked by organisation policy' })
      return
    }
    if (result.status === 'ok') {
      ctx.res.setHeader('cache-control', 'private, max-age=60')
      sendJson(ctx.res, 200, result.document)
      return
    }
    const upstream = tenantPluginRegistry(await store.tenant()).registry
    if (upstream !== undefined && !isSelfMarketUrl(upstream)) {
      const encoded = pkgName.startsWith('@') ? '@' + encodeURIComponent(pkgName.slice(1)).replace(/%2F/i, '%2f') : encodeURIComponent(pkgName)
      redirect(ctx.res, upstream + encoded)
      return
    }
    sendJson(ctx.res, 404, { error: 'Not found' })
  }

  async function serveTarball(ctx: Context, pkgName: string, filename: string): Promise<void> {
    await requireMarketPerson(ctx.params['token'] ?? '')
    if (!isValidPackageName(pkgName)) {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    const meta = await market.tarballMeta(pkgName, filename)
    if (meta.status === 'blocked') {
      sendJson(ctx.res, 403, { error: 'Plugin is blocked by organisation policy' })
      return
    }
    if (meta.status === 'not_found') {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    const etag = '"' + meta.sha256 + '"'
    ctx.res.setHeader('etag', etag)
    ctx.res.setHeader('cache-control', 'private, max-age=3600')
    if (ctx.req.headers['if-none-match'] === etag) {
      ctx.res.writeHead(304)
      ctx.res.end()
      return
    }
    if (ctx.method === 'HEAD') {
      ctx.res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(meta.sizeBytes),
      })
      ctx.res.end()
      return
    }
    const buffer = await market.tarballBlob(pkgName, meta.version)
    if (buffer === undefined) {
      sendJson(ctx.res, 404, { error: 'Not found' })
      return
    }
    ctx.res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(meta.sizeBytes),
    })
    ctx.res.end(buffer)
  }

  router.get('/v1/market/:token/registry/:pkg', async (ctx) => {
    await servePackument(ctx, ctx.params['pkg'] ?? '')
  })
  router.get('/v1/market/:token/registry/:scope/:name', async (ctx) => {
    const scope = ctx.params['scope'] ?? ''
    if (!scope.startsWith('@')) throw new HttpError(404, 'not_found')
    await servePackument(ctx, scope + '/' + (ctx.params['name'] ?? ''))
  })
  router.get('/v1/market/:token/registry/:pkg/-/:filename', async (ctx) => {
    await serveTarball(ctx, ctx.params['pkg'] ?? '', ctx.params['filename'] ?? '')
  })
  router.get('/v1/market/:token/registry/:scope/:name/-/:filename', async (ctx) => {
    const scope = ctx.params['scope'] ?? ''
    if (!scope.startsWith('@')) throw new HttpError(404, 'not_found')
    await serveTarball(ctx, scope + '/' + (ctx.params['name'] ?? ''), ctx.params['filename'] ?? '')
  })

  async function profileSkillsForPerson(person: User): Promise<Map<string, string[]>> {
    const [layers, allProfiles] = await Promise.all([store.profilesFor(person), store.profiles({ includeArchived: true })])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const out = new Map<string, string[]>()
    for (const layer of layers) {
      const name = profileNames.get(layer.id) ?? layer.id
      for (const skillId of layer.spec.skillLibrary ?? []) {
        const list = out.get(skillId) ?? []
        if (!list.includes(name)) list.push(name)
        out.set(skillId, list)
      }
    }
    return out
  }

  async function profileMcpsForPerson(person: User): Promise<Map<string, string[]>> {
    const [layers, allProfiles] = await Promise.all([store.profilesFor(person), store.profiles({ includeArchived: true })])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const out = new Map<string, string[]>()
    for (const layer of layers) {
      const name = profileNames.get(layer.id) ?? layer.id
      const ids = new Set<string>([
        ...(layer.spec.mcpLibrary ?? []),
        ...(layer.spec.mcp ?? []).filter(entry => entry.enabled !== false).map(entry => entry.name),
      ])
      for (const mcpId of ids) {
        const list = out.get(mcpId) ?? []
        if (!list.includes(name)) list.push(name)
        out.set(mcpId, list)
      }
    }
    return out
  }

  function pickLocalizedText(value: LocalizedText | undefined): string | undefined {
    if (value === undefined) return undefined
    if (typeof value === 'string') return value
    if (typeof value['zh'] === 'string' && value['zh'] !== '') return value['zh']
    if (typeof value['en'] === 'string' && value['en'] !== '') return value['en']
    for (const item of Object.values(value)) {
      if (typeof item === 'string' && item !== '') return item
    }
    return undefined
  }

  function marketPluginInstallSpec(name: string, version: NonNullable<Awaited<ReturnType<Market['plugins']>>[number]['version']>): string {
    if (version.source.type === 'git') {
      const repo = version.source.url.replace(/\/+$/, '').replace(/\.git$/i, '')
      return 'git+' + repo + '.git#' + version.source.commit + (version.source.path !== undefined ? '&path:/' + version.source.path : '')
    }
    return name + '@' + version.version
  }

  async function profilePluginsForPerson(person: User): Promise<{
    assigned: Array<{ name: string; spec: string; policy: PluginInstallPolicy; sourceProfiles: string[] }>
    blocked: Set<string>
  }> {
    const [layers, allProfiles] = await Promise.all([store.profilesFor(person), store.profiles({ includeArchived: true })])
    const profileNames = new Map(allProfiles.map(item => [item.id, item.name]))
    const byName = new Map<string, { name: string; spec: string; policy: PluginInstallPolicy; sourceProfiles: string[] }>()
    const blocked = new Set<string>()
    for (const layer of layers) {
      const profileName = profileNames.get(layer.id) ?? layer.id
      for (const name of layer.spec.plugins?.blocked ?? []) blocked.add(name)
      for (const plugin of layer.spec.plugins?.required ?? []) {
        const existing = byName.get(plugin.name)
        const sourceProfiles = existing === undefined
          ? [profileName]
          : existing.sourceProfiles.includes(profileName)
            ? existing.sourceProfiles
            : [...existing.sourceProfiles, profileName]
        byName.set(plugin.name, {
          name: plugin.name,
          spec: plugin.spec,
          policy: plugin.policy ?? 'exact',
          sourceProfiles,
        })
      }
    }
    return {
      assigned: [...byName.values()].filter(item => !blocked.has(item.name)),
      blocked,
    }
  }

  function clientSkillSubmission(item: SkillSubmissionRecord): ClientSkillSubmission {
    const fileKeys = Object.keys(item.files)
    return {
      id: item.id,
      skillId: item.skillId,
      title: item.title,
      ...item.description !== null && { description: item.description },
      ...item.note !== null && { note: item.note },
      fileCount: fileKeys.length,
      scriptCount: fileKeys.filter(isScriptPath).length,
      status: item.status,
      ...item.reviewNote !== null && { reviewNote: item.reviewNote },
      createdAt: new Date(item.createdAt).toISOString(),
      ...item.reviewedAt !== null && { reviewedAt: new Date(item.reviewedAt).toISOString() },
    }
  }

  async function authenticateSkillAccess(
    ctx: Context,
    options: { parseBody?: boolean; maxBodyBytes?: number } = {},
  ): Promise<{ person: User; deviceId: string; body: unknown; channel: 'agent-tool' | 'workbench' }> {
    const rawBearer = bearer(ctx.req)
    if (rawBearer !== undefined && rawBearer.startsWith(SKILL_TOKEN_PREFIX)) {
      const authResult = await market.authenticateSkillToken(rawBearer)
      if (authResult === undefined) {
        throw new HttpError(401, 'unauthorized', 'skill token invalid or revoked')
      }
      const status = await auth.verifyAndTouchDeviceSession(authResult.deviceId, authResult.userId)
      if (status !== 'ok') {
        throw new HttpError(401, status === 'idle_expired' ? 'session_idle_expired' : 'unauthorized')
      }
      const person = await store.user(authResult.userId)
      if (person?.status !== 'active') {
        throw new HttpError(401, 'unauthorized', 'user is not active')
      }
      let body: unknown = {}
      if (options.parseBody === true) {
        const rawText = await readText(ctx.req, options.maxBodyBytes ?? 3_000_000)
        if (rawText !== '') {
          try { body = JSON.parse(rawText) as unknown } catch { throw new HttpError(400, 'invalid_json') }
        }
      }
      return { person, deviceId: authResult.deviceId, body, channel: 'agent-tool' }
    }
    const dev = await device(ctx, { touchActivity: true, maxBodyBytes: options.maxBodyBytes })
    return { person: dev.person, deviceId: dev.deviceId, body: dev.body, channel: 'workbench' }
  }

  router.get(API.skillBundles + '/:sha256', async (ctx) => {
    const digest = ctx.params['sha256'] ?? ''
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new HttpError(400, 'invalid_digest')
    const parseRunAllowedSkills = (raw: string | null): string[] | null => {
      if (raw === null || raw.trim() === '') return null
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed) || !parsed.every((x): x is string => typeof x === 'string')) {
          throw new HttpError(403, 'skill_not_allowed', 'run skill allowlist is malformed')
        }
        return parsed
      } catch (err) {
        if (err instanceof HttpError) throw err
        throw new HttpError(403, 'skill_not_allowed', 'run skill allowlist is corrupted')
      }
    }
    const activeRunStatuses = ['leased', 'running', 'awaiting_approval', 'awaiting_takeover']
    const runnerIdHeader = ctx.req.headers[RUNNER_ID_HEADER]
    const runnerProofHeader = ctx.req.headers[RUNNER_PROOF_HEADER]
    const leaseTokenHeader = ctx.req.headers[RUNNER_LEASE_HEADER]
    const deviceIdHeader = ctx.req.headers[DEVICE_ID_HEADER]
    const deviceProofHeader = ctx.req.headers[DEVICE_PROOF_HEADER]
    const rawBearer = bearer(ctx.req)
    let person: User
    let files: Record<string, string> | undefined
    if (typeof runnerIdHeader === 'string' && runnerIdHeader !== '' && typeof runnerProofHeader === 'string' && runnerProofHeader !== '') {
      const runner = await authenticateRunnerRequest(ctx, '')
      if (typeof leaseTokenHeader !== 'string' || leaseTokenHeader === '') {
        throw new HttpError(401, 'unauthorized', 'lease token required for runner skill download')
      }
      const runRow = await db.get<{ user_id: string; allowed_skill_ids_json: string | null; status: string; lease_expires_at: number | null; cancelled: number }>(
        `SELECT user_id, allowed_skill_ids_json, status, lease_expires_at, cancelled
         FROM task_runs
         WHERE tenant_id = $1 AND runner_id = $2 AND lease_token = $3`,
        [store.tenantId, runner.id, leaseTokenHeader],
      )
      if (
        runRow === undefined
        || !activeRunStatuses.includes(runRow.status)
        || Number(runRow.cancelled) !== 0
        || runRow.lease_expires_at === null
        || Number(runRow.lease_expires_at) <= Date.now()
      ) {
        throw new HttpError(401, 'unauthorized', 'invalid or expired run lease')
      }
      const found = await store.user(runRow.user_id)
      if (found === undefined || found.status !== 'active') throw new HttpError(401, 'unauthorized')
      person = found
      files = await composer.skillBundleFor(person, digest, parseRunAllowedSkills(runRow.allowed_skill_ids_json))
    } else if (typeof deviceIdHeader === 'string' && deviceIdHeader !== '' && typeof deviceProofHeader === 'string' && deviceProofHeader !== '') {
      const dev = await device(ctx)
      person = dev.person
      files = await composer.skillBundleFor(person, digest)
    } else if (rawBearer !== undefined && rawBearer !== '') {
      const tokenHash = sha256(rawBearer)
      let runAuthRow = await db.get<{ user_id: string; allowed_skill_ids_json: string | null; status: string; lease_expires_at: number | null; cancelled: number }>(
        `SELECT user_id, allowed_skill_ids_json, status, lease_expires_at, cancelled
         FROM task_runs
         WHERE tenant_id = $1 AND gateway_key_hash = $2`,
        [store.tenantId, tokenHash],
      )
      if (runAuthRow === undefined && rawBearer.startsWith('sk-dsmatrix-')) {
        const keyRow = await db.get<{ user_id: string; run_id: string | null; allowed_skill_ids_json: string | null; status: string | null; lease_expires_at: number | null; cancelled: number | null; run_user_id: string | null }>(
          `SELECT k.user_id, k.run_id, r.allowed_skill_ids_json, r.status, r.lease_expires_at, r.cancelled, r.user_id AS run_user_id
           FROM proxy_keys k
           LEFT JOIN task_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
           WHERE k.tenant_id = $1 AND k.key_hash = $2`,
          [store.tenantId, tokenHash],
        )
        if (keyRow !== undefined && keyRow.run_id !== null && keyRow.status !== null && keyRow.run_user_id === keyRow.user_id) {
          runAuthRow = {
            user_id: keyRow.user_id,
            allowed_skill_ids_json: keyRow.allowed_skill_ids_json,
            status: keyRow.status,
            lease_expires_at: keyRow.lease_expires_at,
            cancelled: Number(keyRow.cancelled ?? 0),
          }
        }
      }
      if (runAuthRow === undefined) {
        throw new HttpError(401, 'unauthorized', 'invalid or expired run key')
      }
      if (
        !activeRunStatuses.includes(runAuthRow.status)
        || Number(runAuthRow.cancelled) !== 0
        || runAuthRow.lease_expires_at === null
        || Number(runAuthRow.lease_expires_at) <= Date.now()
      ) {
        throw new HttpError(401, 'unauthorized', 'invalid or expired run key')
      }
      const found = await store.user(runAuthRow.user_id)
      if (found === undefined || found.status !== 'active') throw new HttpError(401, 'unauthorized')
      person = found
      files = await composer.skillBundleFor(person, digest, parseRunAllowedSkills(runAuthRow.allowed_skill_ids_json))
    } else {
      throw new HttpError(401, 'unauthorized', 'authentication required for skill bundle download')
    }
    if (files === undefined) throw new HttpError(404, 'skill_bundle_not_found')
    ctx.res.setHeader('cache-control', 'private, max-age=31536000, immutable')
    await sendJsonCompressed(ctx.req, ctx.res, 200, { sha256: digest, files })
  })
  router.get(API.skills, async (ctx) => {
    const { person } = await authenticateSkillAccess(ctx)
    sendJson(ctx.res, 200, { skills: await market.skillsForClient(person.id, await profileSkillsForPerson(person)) } satisfies SkillListResponse)
  })
  router.put(API.skills + '/:id/subscription', async (ctx) => {
    const { person, deviceId, body: payload } = await device(ctx, { touchActivity: true })
    const body = payload as { installed?: unknown }
    if (typeof body.installed !== 'boolean') throw new HttpError(400, 'invalid_installed')
    const id = ctx.params['id'] ?? ''
    if (await market.subscribe(person.id, id, body.installed)) {
      await store.bumpRevision()
      await store.audit({ actorType: 'user', actorId: person.id, action: body.installed ? 'skill.installed' : 'skill.removed', target: id, detail: { device: deviceId } })
    }
    sendJson(ctx.res, 200, { skills: await market.skillsForClient(person.id, await profileSkillsForPerson(person)) } satisfies SkillListResponse)
  })
  router.get(API.skillSubmissions, async (ctx) => {
    const { person } = await authenticateSkillAccess(ctx)
    const list = await market.mySkillSubmissions(person.id)
    sendJson(ctx.res, 200, { submissions: list.map(clientSkillSubmission) } satisfies SkillSubmissionListResponse)
  })
  router.post(API.skillSubmissions, async (ctx) => {
    const { person, deviceId, body: payload, channel } = await authenticateSkillAccess(ctx, { parseBody: true, maxBodyBytes: 3_000_000 })
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'invalid_skill')
    const created = await market.submitSkill(person.id, payload as Record<string, unknown>)
    const fileKeys = Object.keys(created.files)
    const scriptCount = fileKeys.filter(isScriptPath).length
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'skill.submission.created',
      target: created.skillId,
      detail: { submissionId: created.id, title: created.title, device: deviceId, fileCount: fileKeys.length, scriptCount, channel },
    })
    sendJson(ctx.res, 201, { submission: clientSkillSubmission(created) })
  })
  router.delete(API.skillSubmissions + '/:id', async (ctx) => {
    const { person, deviceId, channel } = await authenticateSkillAccess(ctx)
    const id = ctx.params['id'] ?? ''
    const withdrawn = await market.withdrawSkillSubmission(id, person.id)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'skill.submission.withdrawn',
      target: withdrawn.skillId,
      detail: { submissionId: withdrawn.id, title: withdrawn.title, device: deviceId, channel },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.mcp, async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    sendJson(ctx.res, 200, { mcps: await market.mcpsForClient(person.id, await profileMcpsForPerson(person)) } satisfies McpListResponse)
  })
  router.put(API.mcp + '/:id/subscription', async (ctx) => {
    const { person, deviceId, body: payload } = await device(ctx, { touchActivity: true })
    const body = payload as { installed?: unknown }
    if (typeof body.installed !== 'boolean') throw new HttpError(400, 'invalid_installed')
    const id = ctx.params['id'] ?? ''
    if (await market.subscribeMcp(person.id, id, body.installed)) {
      await store.bumpRevision()
      await store.audit({ actorType: 'user', actorId: person.id, action: body.installed ? 'mcp.installed' : 'mcp.removed', target: id, detail: { device: deviceId } })
    }
    sendJson(ctx.res, 200, { mcps: await market.mcpsForClient(person.id, await profileMcpsForPerson(person)) } satisfies McpListResponse)
  })

  router.get(API.plugins, async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    const tenant = await store.tenant()
    const [{ all: allMarketPlugins, hostedVersions }, profilePlugins] = await Promise.all([
      market.pluginCatalog(String(tenant.config_revision)),
      profilePluginsForPerson(person),
    ])
    const marketBlocked = allMarketPlugins.filter(item => item.status === 'blocked').map(item => item.name)
    const hasAnyHosted = allMarketPlugins.some(item => item.status === 'approved' && item.version?.source.type === 'hosted')
    const hostedRegistryUrl = hasAnyHosted ? market.registryUrl(person.id) : undefined
    const blocked = new Set<string>([...marketBlocked, ...profilePlugins.blocked])
    const marketByName = new Map(allMarketPlugins.map(item => [item.name, item]))
    const seen = new Set<string>()
    const assignedItems: CompanyPluginItem[] = []
    for (const entry of profilePlugins.assigned) {
      if (blocked.has(entry.name)) continue
      seen.add(entry.name)
      const meta = marketByName.get(entry.name)
      const approvedMeta = meta?.status === 'approved' ? meta : undefined
      const exactSpecVersion = entry.spec.startsWith(entry.name + '@') ? entry.spec.slice(entry.name.length + 1) : undefined
      const isGit = /^git\+/i.test(entry.spec)
      const isTarball = /^https?:\/\//i.test(entry.spec)
      const hostedAvailable = !isGit
        && !isTarball
        && exactSpecVersion !== undefined
        && approvedMeta?.version?.source.type === 'hosted'
        && hostedVersions.get(entry.name)?.has(exactSpecVersion) === true
      const sourceType: CompanyPluginItem['sourceType'] = isGit
        ? 'git'
        : hostedAvailable
          ? 'hosted'
          : 'npm'
      const registry = sourceType === 'hosted'
        ? hostedRegistryUrl
        : sourceType === 'npm' && !isTarball && approvedMeta?.version?.source.type === 'npm'
          ? approvedMeta.version.source.registry
          : undefined
      const version = exactSpecVersion ?? (
        isGit
          ? (entry.spec.split('#')[1]?.split('&')[0]?.slice(0, 7) ?? '')
          : isTarball
            ? ''
            : (approvedMeta?.version?.version ?? '')
      )
      const title = pickLocalizedText(approvedMeta?.title) ?? entry.name
      const description = pickLocalizedText(approvedMeta?.description)
      assignedItems.push({
        name: entry.name,
        title,
        ...description !== undefined && { description },
        version,
        spec: entry.spec,
        distribution: entry.policy,
        sourceProfiles: entry.sourceProfiles,
        sourceType,
        ...registry !== undefined && { registry },
        ...approvedMeta?.featured === true && { featured: true },
      })
    }
    const optionalItems: CompanyPluginItem[] = []
    for (const meta of allMarketPlugins) {
      if (meta.status !== 'approved' || meta.version === undefined || blocked.has(meta.name) || seen.has(meta.name)) continue
      const sourceType: CompanyPluginItem['sourceType'] = meta.version.source.type
      const registry = sourceType === 'hosted'
        ? hostedRegistryUrl
        : meta.version.source.type === 'npm'
          ? meta.version.source.registry
          : undefined
      const title = pickLocalizedText(meta.title) ?? meta.name
      const description = pickLocalizedText(meta.description)
      optionalItems.push({
        name: meta.name,
        title,
        ...description !== undefined && { description },
        version: meta.version.version,
        spec: marketPluginInstallSpec(meta.name, meta.version),
        distribution: 'optional',
        sourceType,
        ...registry !== undefined && { registry },
        ...meta.featured && { featured: true },
      })
    }
    optionalItems.sort((a, b) => Number(b.featured === true) - Number(a.featured === true) || a.name.localeCompare(b.name))
    sendJson(ctx.res, 200, { plugins: [...assignedItems, ...optionalItems] } satisfies PluginListResponse)
  })

  router.get(API.quotas, async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    if (config.gateway.kind !== 'direct') {
      sendJson(ctx.res, 200, { timeZone: metering.timeZone, quotas: [] } satisfies QuotaListResponse)
      return
    }
    const items = await metering.statusFor(person)
    sendJson(ctx.res, 200, {
      timeZone: metering.timeZone,
      quotas: items.map(({ quota, used, reset, spent }) => ({
        id: quota.id,
        targetType: quota.targetType,
        targetId: quota.targetId,
        scopeType: quota.scopeType,
        period: quota.period,
        metric: quota.metric,
        amount: quota.amount,
        used,
        resetAt: reset === null ? null : new Date(reset).toISOString(),
        spent,
        action: quota.action,
        fallbackModel: quota.fallbackModel,
      })),
    } satisfies QuotaListResponse)
  })

  router.get('/admin/api/market', async (ctx) => {
    await admin(ctx, false)
    const [plugins, sources, tenant, hostedVersions] = await Promise.all([
      market.plugins(),
      market.sources(),
      store.tenant(),
      market.hostedVersions(),
    ])
    sendJson(ctx.res, 200, {
      plugins,
      sources,
      settings: tenantPluginRegistry(tenant),
      hostedVersions,
      maxPackageBytes: config.marketPackageMaxBytes,
    })
  })
  router.patch('/admin/api/market/settings', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as { registry?: unknown; fallbackRegistries?: unknown }
    if (body.registry === undefined && body.fallbackRegistries === undefined) {
      throw new HttpError(400, 'invalid_registry')
    }
    const updated = await store.updateTenant({
      ...body.registry !== undefined && { pluginRegistry: body.registry },
      ...body.fallbackRegistries !== undefined && { pluginFallbackRegistries: body.fallbackRegistries },
    })
    const settings = tenantPluginRegistry(updated)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'market.settings.updated',
      target: updated.id,
      detail: {
        hasRegistry: settings.registry !== undefined,
        fallbackCount: settings.fallbackRegistries?.length ?? 0,
      },
    })
    sendJson(ctx.res, 200, settings)
  })
  /** The index as employees' clients read it. */
  router.get('/admin/api/market/index', async (ctx) => {
    await admin(ctx, false)
    const previewRegistry = config.publicUrl.replace(/\/$/, '') + '/v1/market/preview/registry/'
    sendJson(ctx.res, 200, await market.index((await store.tenant()).name, previewRegistry))
  })
  router.post('/admin/api/market/packages', async (ctx) => {
    const me = await admin(ctx)
    const contentType = (ctx.req.headers['content-type'] ?? '').toLowerCase()
    let raw: Buffer
    let uploadMeta: { title?: unknown; description?: unknown; note?: unknown; featured?: unknown; expectedName?: string } = {}
    if (contentType.startsWith('multipart/form-data')) {
      const form = await readMultipart(ctx.req, config.marketPackageMaxBytes + 256 * 1024)
      const filePart = form.files['file']
      if (filePart === undefined) throw new HttpError(400, 'invalid_package', 'missing package file')
      if (filePart.data.length > config.marketPackageMaxBytes) throw new HttpError(413, 'package_too_large')
      raw = filePart.data
      if (form.fields['metadata'] !== undefined && form.fields['metadata'] !== '') {
        let parsedMeta: unknown
        try { parsedMeta = JSON.parse(form.fields['metadata']) } catch { throw new HttpError(400, 'invalid_json') }
        if (parsedMeta !== null && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
          const metaObj = parsedMeta as Record<string, unknown>
          uploadMeta = {
            ...metaObj['title'] !== undefined && { title: metaObj['title'] },
            ...metaObj['description'] !== undefined && { description: metaObj['description'] },
            ...metaObj['note'] !== undefined && { note: metaObj['note'] },
            ...metaObj['featured'] !== undefined && { featured: metaObj['featured'] },
            ...typeof metaObj['expectedName'] === 'string' && { expectedName: metaObj['expectedName'] },
          }
        }
      }
    } else {
      raw = await readBuffer(ctx.req, config.marketPackageMaxBytes)
      const query = ctx.url.searchParams
      const featuredParam = query.get('featured')
      uploadMeta = {
        ...query.get('title') !== null && { title: query.get('title') },
        ...query.get('description') !== null && { description: query.get('description') },
        ...query.get('note') !== null && { note: query.get('note') },
        ...featuredParam !== null && { featured: featuredParam === '1' || featuredParam === 'true' },
        ...query.get('expectedName') !== null && { expectedName: query.get('expectedName') ?? undefined },
      }
    }
    const result = await market.uploadPackage(raw, uploadMeta, me.id)
    await store.bumpRevision()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'market.package.uploaded',
      target: result.package.name,
      detail: {
        version: result.package.version,
        sizeBytes: result.package.sizeBytes,
        replaced: result.package.replaced,
        externalDependencies: result.package.externalDependencies.length,
        ...result.plugin.note !== null && { note: result.plugin.note.slice(0, 200) },
      },
    })
    sendJson(ctx.res, 200, result)
  })
  router.post('/admin/api/market/sources', async (ctx) => {
    const me = await admin(ctx)
    const source = await market.addSource(await readJson(ctx.req) as Record<string, unknown>)
    await revisionNotifier.notify('market')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.source.added', target: source.id, detail: { url: source.url, plugins: source.pluginCount } })
    sendJson(ctx.res, 200, source)
  })
  router.post('/admin/api/market/sources/:id/refresh', async (ctx) => {
    await admin(ctx)
    const refreshed = await market.refreshSource(ctx.params['id'] ?? '')
    await revisionNotifier.notify('market')
    sendJson(ctx.res, 200, refreshed)
  })
  router.delete('/admin/api/market/sources/:id', async (ctx) => {
    const me = await admin(ctx)
    await market.deleteSource(ctx.params['id'] ?? '')
    await revisionNotifier.notify('market')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.source.removed', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })
  router.get('/admin/api/market/sources/:id/plugins', async (ctx) => {
    await admin(ctx, false)
    const query = ctx.url.searchParams
    const offset = Math.max(0, Math.floor(Number(query.get('offset') ?? 0)) || 0)
    sendJson(ctx.res, 200, await market.browse(ctx.params['id'] ?? '', (query.get('q') ?? '').slice(0, 200), offset, 20))
  })
  router.post('/admin/api/market/plugins', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJson(ctx.req) as Record<string, unknown>
    const previous = typeof body['name'] === 'string' ? await market.plugin(body['name']) : undefined
    const saved = await market.approve(body, me.id)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.plugin.approved', target: saved.name, detail: {
      version: saved.version?.version ?? '', source: saved.version?.source.type ?? '', ...previous?.version !== undefined && { previous: previous.version.version },
      ...saved.note !== null && { note: saved.note.slice(0, 200) },
    } })
    sendJson(ctx.res, 200, saved)
  })
  router.patch('/admin/api/market/plugins/:name', async (ctx) => {
    const me = await admin(ctx)
    const saved = await market.update(ctx.params['name'] ?? '', await readJson(ctx.req) as Record<string, unknown>, me.id)
    await revisionNotifier.notify('market')
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.plugin.updated', target: saved.name, detail: { featured: saved.featured } })
    sendJson(ctx.res, 200, saved)
  })
  router.post('/admin/api/market/blocked', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const saved = await market.block(await readJson(ctx.req) as Record<string, unknown>, me.id)
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'market.plugin.blocked', target: saved.name, detail: saved.note === null ? {} : { note: saved.note.slice(0, 200) } })
    sendJson(ctx.res, 200, saved)
  })
  router.delete('/admin/api/market/plugins/:name', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const name = ctx.params['name'] ?? ''
    const existingPlugin = await db.get<{ status: string }>(
      'SELECT status FROM market_plugins WHERE tenant_id = $1 AND name = $2',
      [store.tenantId, name],
    )
    if (existingPlugin === undefined) throw new HttpError(404, 'plugin_not_found')
    if (existingPlugin.status === 'blocked') {
      if (!caps.canManageSecurity) throw new HttpError(403, 'security_role_required', 'Security administrator permission is required.')
    } else if (!caps.canManageSystem) {
      throw new HttpError(403, 'system_role_required', 'System administrator permission is required.')
    }
    const cascade = ctx.url.searchParams.get('cascade') === '1'
    const outcome = await retryTransaction(db, async (tx) => {
      await lockAuditChain(tx, store.tenantId)
      const previous = await tx.get<{ status: string }>(
        'SELECT status FROM market_plugins WHERE tenant_id = $1 AND name = $2',
        [store.tenantId, name],
      )
      if (previous === undefined) throw new HttpError(404, 'plugin_not_found')
      const updated: Array<{ id: string; name: string; version: number }> = []
      const now = Date.now()
      const note = 'removed market plugin ' + name
      if (previous.status === 'approved') {
        const activeProfiles = await tx.all<{ id: string; name: string; current_version: number; spec: string }>(
          'SELECT p.id, p.name, p.current_version, v.spec FROM profiles p JOIN profile_versions v ON v.tenant_id = p.tenant_id AND v.profile_id = p.id AND v.version = p.current_version WHERE p.tenant_id = $1 AND p.archived_at IS NULL ORDER BY p.name',
          [store.tenantId],
        )
        const affected = activeProfiles
          .map(row => ({ ...row, parsed: JSON.parse(row.spec) as ProfileSpec }))
          .filter(row => (row.parsed.plugins?.required ?? []).some(req => req.name === name))
        if (affected.length > 0 && !cascade) {
          throw new HttpError(409, 'plugin_in_use', 'plugin is still required by profiles', {
            profiles: affected.map(profile => ({ id: profile.id, name: profile.name })),
          })
        }
        for (const profile of affected) {
          const remaining = (profile.parsed.plugins?.required ?? []).filter(req => req.name !== name)
          const nextPlugins = { ...profile.parsed.plugins }
          if (remaining.length > 0) nextPlugins.required = remaining
          else delete nextPlugins.required
          const nextSpec: ProfileSpec = { ...profile.parsed }
          if (Object.keys(nextPlugins).length > 0) nextSpec.plugins = nextPlugins
          else delete nextSpec.plugins
          const nextVersion = profile.current_version + 1
          const changed = await tx.run(
            'UPDATE profiles SET current_version = $1, updated_at = $2 WHERE tenant_id = $3 AND id = $4 AND current_version = $5',
            [nextVersion, now, store.tenantId, profile.id, profile.current_version],
          )
          if (changed !== 1) throw new HttpError(409, 'profile_conflict', 'profile was modified by another administrator')
          await tx.run(
            'INSERT INTO profile_versions (tenant_id, profile_id, version, spec, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [store.tenantId, profile.id, nextVersion, JSON.stringify(nextSpec), note, me.id, now],
          )
          updated.push({ id: profile.id, name: profile.name, version: nextVersion })
        }
      }
      const removed = await tx.run('DELETE FROM market_plugins WHERE tenant_id = $1 AND name = $2', [store.tenantId, name])
      if (removed === 0) throw new HttpError(404, 'plugin_not_found')
      await tx.run('DELETE FROM market_package_blobs WHERE tenant_id = $1 AND name = $2', [store.tenantId, name])
      await tx.run('DELETE FROM market_packages WHERE tenant_id = $1 AND name = $2', [store.tenantId, name])
      await store.bumpRevision(tx)
      for (const profile of updated) {
        await appendAuditInTransaction(tx, store.tenantId, {
          actorType: 'admin', actorId: me.id, action: 'profile.updated', target: profile.id,
          detail: { version: profile.version, note },
        })
      }
      await appendAuditInTransaction(tx, store.tenantId, {
        actorType: 'admin',
        actorId: me.id,
        action: previous.status === 'blocked' ? 'market.plugin.unblocked' : 'market.plugin.removed',
        target: name,
        ...updated.length > 0 && { detail: { cascadedProfiles: updated.map(profile => profile.id) } },
      })
      return { updated }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    sendJson(ctx.res, 200, cascade ? { ok: true, removedFromProfiles: outcome.updated } : { ok: true })
  })

  // ---------- offline Agent runtime pack hosting (Channel B) ----------

  router.get('/v1/runtime-packs/:sha256/:filename', async (ctx) => {
    const resolved = await runtimePacks.resolveDownload(ctx.params['sha256'] ?? '')
    if (resolved === undefined) throw new HttpError(404, 'runtime_pack_not_found')
    let fh: Awaited<ReturnType<typeof open>>
    try {
      fh = await open(resolved.filePath, 'r')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HttpError(404, 'runtime_pack_not_found')
      }
      throw err
    }
    let closedByStream = false
    try {
      const fileStat = await fh.stat()
      const etag = '"' + resolved.sha256 + '"'
      ctx.res.setHeader('etag', etag)
      ctx.res.setHeader('cache-control', 'public, max-age=31536000, immutable')
      if (ctx.req.headers['if-none-match'] === etag) {
        ctx.res.writeHead(304)
        ctx.res.end()
        return
      }
      const safeHeaderFilename = resolved.filename.replace(/["\\\r\n]/g, '_')
      ctx.res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(fileStat.size),
        'content-disposition': `attachment; filename="${safeHeaderFilename}"`,
      })
      if (ctx.method === 'HEAD') {
        ctx.res.end()
        return
      }
      closedByStream = true
      await pipeline(fh.createReadStream(), ctx.res)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET' && code !== 'EPIPE') {
        console.warn('[server] runtime pack stream error:', err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (!closedByStream) await fh.close().catch(() => undefined)
    }
  })

  router.get('/admin/api/runtime-packs', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, {
      packages: await runtimePacks.list(),
      maxBytes: config.runtimePackMaxBytes,
    })
  })

  router.post('/admin/api/runtime-packs', async (ctx) => {
    const me = await admin(ctx)
    const filename = ctx.url.searchParams.get('filename') ?? undefined
    const uploaded = await runtimePacks.uploadFromStream(ctx.req, filename, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'runtime-pack.uploaded',
      target: uploaded.sha256,
      detail: {
        platform: uploaded.platform,
        runtimeVersion: uploaded.runtimeVersion,
        pythonVersion: uploaded.pythonVersion,
        sizeBytes: uploaded.sizeBytes,
        signed: uploaded.signed,
      },
    })
    sendJson(ctx.res, 200, uploaded)
  })

  router.delete('/admin/api/runtime-packs/:sha256', async (ctx) => {
    const me = await admin(ctx)
    const force = ctx.url.searchParams.get('force') === '1'
    const removed = await runtimePacks.remove(ctx.params['sha256'] ?? '', force)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'runtime-pack.deleted',
      target: removed.sha256,
      detail: {
        platform: removed.platform,
        runtimeVersion: removed.runtimeVersion,
        filename: removed.filename,
        ...force && { forced: true },
      },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  // ---------- server-hosted desktop client updates & releases ----------

  router.get('/v1/client-updates/dsmatrix-latest.json', async (ctx) => {
    const [feed, tenant, key] = await Promise.all([clientReleases.publishedFeed(), store.tenant(), store.signingKey()])
    ctx.res.setHeader('cache-control', 'no-cache')
    sendJson(ctx.res, 200, signClientUpdateFeed({
      ...feed,
      server: new URL(config.publicUrl).origin,
      organizationId: tenant.id,
      revision: tenant.config_revision,
      issuedAt: new Date().toISOString(),
    }, key.privateKey, key.record.keyId))
  })

  async function streamClientAsset(
    ctx: Context,
    resolved: { sha256: string; filename: string; sizeBytes: number; filePath: string; contentType: string },
    options: { applyLimits: boolean; cacheControl: string },
  ): Promise<void> {
    let portalPolicy: ReturnType<typeof tenantClientDownloadPortal> | undefined
    let releaseSlot: (() => void) | undefined
    let fh: Awaited<ReturnType<typeof open>> | undefined
    let throttle: ReturnType<typeof downloadLimiter.createThrottleStream> | undefined
    let closedByStream = false
    try {
      if (options.applyLimits && ctx.method !== 'HEAD') {
        const tenant = await store.tenant()
        portalPolicy = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
        releaseSlot = downloadLimiter.tryAcquire(portalPolicy.maxConcurrent)
        if (releaseSlot === undefined) {
          ctx.res.writeHead(503, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'retry-after': '15',
          })
          ctx.res.end(JSON.stringify({ error: 'download_concurrency_limit', retryAfterSeconds: 15 }))
          return
        }
        ctx.res.once('finish', releaseSlot)
      }
      try {
        fh = await open(resolved.filePath, 'r')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new HttpError(404, 'client_asset_not_found')
        }
        throw err
      }
      const fileStat = await fh.stat()
      const etag = '"' + resolved.sha256 + '"'
      if (ctx.req.headers['if-none-match'] === etag) {
        ctx.res.writeHead(304, {
          etag,
          'cache-control': options.cacheControl,
          'accept-ranges': 'bytes',
        })
        ctx.res.end()
        return
      }
      const parsedRange = parseSingleRange(ctx.req.headers['range'], fileStat.size)
      if (parsedRange.kind === 'invalid') {
        ctx.res.writeHead(416, {
          'cache-control': 'no-store',
          'content-range': `bytes */${String(fileStat.size)}`,
        })
        ctx.res.end()
        return
      }
      const safeHeaderFilename = resolved.filename.replace(/["\\\r\n]/g, '_')
      const baseHeaders: Record<string, string> = {
        etag,
        'cache-control': options.cacheControl,
        'accept-ranges': 'bytes',
        'content-type': resolved.contentType,
        'content-disposition': `attachment; filename="${safeHeaderFilename}"`,
      }
      if (parsedRange.kind === 'partial') {
        baseHeaders['content-range'] = `bytes ${String(parsedRange.start)}-${String(parsedRange.end)}/${String(fileStat.size)}`
        baseHeaders['content-length'] = String(parsedRange.end - parsedRange.start + 1)
      } else {
        baseHeaders['content-length'] = String(fileStat.size)
      }
      if (ctx.method === 'HEAD') {
        ctx.res.writeHead(parsedRange.kind === 'partial' ? 206 : 200, baseHeaders)
        ctx.res.end()
        return
      }
      ctx.res.writeHead(parsedRange.kind === 'partial' ? 206 : 200, baseHeaders)
      const readStream = parsedRange.kind === 'partial'
        ? fh.createReadStream({ start: parsedRange.start, end: parsedRange.end })
        : fh.createReadStream()
      try {
        throttle = portalPolicy !== undefined
          ? downloadLimiter.createThrottleStream({
            perConnectionMbPerSec: portalPolicy.rateLimitMbPerSec,
            totalMbPerSec: portalPolicy.totalRateLimitMbPerSec,
          })
          : undefined
      } catch (err) {
        readStream.destroy()
        throw err
      }
      closedByStream = true
      if (throttle !== undefined) {
        await pipeline(readStream, throttle, ctx.res)
      } else {
        await pipeline(readStream, ctx.res)
      }
    } catch (err) {
      if (err instanceof HttpError) throw err
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET' && code !== 'EPIPE') {
        console.warn('[server] client installer stream error:', err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (throttle !== undefined && !throttle.destroyed) throttle.destroy()
      if (releaseSlot !== undefined) {
        ctx.res.off('finish', releaseSlot)
        releaseSlot()
      }
      if (fh !== undefined && !closedByStream) await fh.close().catch(() => undefined)
    }
  }

  router.get('/download/', ({ res }) => {
    redirect(res, '/download')
  })

  router.get('/download/portal.css', ({ res }) => {
    res.writeHead(200, {
      'content-type': 'text/css; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    })
    res.end(DOWNLOAD_PORTAL_CSS)
  })

  router.get('/download/portal.js', ({ res }) => {
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-cache',
    })
    res.end(DOWNLOAD_PORTAL_SCRIPT)
  })

  router.get('/download', async (ctx) => {
    const lang = requestLang(ctx.req, ctx.url)
    const zh = lang === 'zh'
    const serverOrigin = new URL(config.publicUrl).origin
    const host = new URL(config.publicUrl).host
    const tenant = await store.tenant()
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    if (!portal.enabled) {
      sendHtml(
        ctx.res,
        404,
        messagePage(
          lang,
          zh ? '下载门户未开启' : 'Download portal disabled',
          zh ? '当前组织未开启客户端下载门户，请联系 IT 管理员。' : 'The client download portal is currently disabled. Contact your IT administrator.',
          host,
        ),
      )
      return
    }
    const [release, publicKeys] = await Promise.all([
      clientReleases.publishedRelease(),
      portal.showJoinAddress ? store.publicKeys() : Promise.resolve(undefined),
    ])
    const branding = tenantBranding(tenant)
    const joinAddress = portal.showJoinAddress && publicKeys !== undefined
      ? serverOrigin + '/#key=' + keyFingerprint(publicKeys)
      : undefined
    const html = downloadPortalPage({
      organization: tenant.name,
      ...branding !== undefined && { branding },
      lang,
      host,
      serverOrigin,
      ...release !== undefined && {
        release: {
          version: release.version,
          publishedAt: release.publishedAt,
          assets: release.assets.map(asset => ({
            platform: asset.platform,
            filename: asset.filename,
            sha256: asset.sha256,
            sizeBytes: asset.sizeBytes,
            downloadUrl: asset.downloadUrl,
          })),
        },
      },
      visitor: detectVisitorPlatform(ctx.req.headers),
      showJoinAddress: portal.showJoinAddress,
      ...joinAddress !== undefined && { joinAddress },
      ...(config.orchestrator !== undefined ? { webWorkspaceUrl: '/app/' } : {}),
    })
    ctx.res.setHeader('cache-control', 'no-cache')
    sendDownloadPortalHtml(ctx.res, 200, html)
  })

  router.get('/download/latest/:platform', async (ctx) => {
    const tenant = await store.tenant()
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    if (!portal.enabled) throw new HttpError(404, 'download_portal_disabled')
    const rawPlatform = ctx.params['platform'] ?? ''
    if (!isClientUpdatePlatform(rawPlatform)) throw new HttpError(400, 'invalid_client_platform')
    const release = await clientReleases.publishedRelease()
    const asset = release?.assets.find(item => item.platform === rawPlatform && item.filePresent)
    if (asset === undefined) throw new HttpError(404, 'client_asset_not_found')
    ctx.res.setHeader('cache-control', 'no-store')
    redirect(ctx.res, asset.downloadUrl)
  })

  router.get('/v1/client-updates/files/:sha256/:filename', async (ctx) => {
    const resolved = await clientReleases.resolveDownload(ctx.params['sha256'] ?? '', { publishedOnly: true })
    if (resolved === undefined) throw new HttpError(404, 'client_asset_not_found')
    await streamClientAsset(ctx, resolved, {
      applyLimits: true,
      cacheControl: 'public, max-age=31536000, immutable',
    })
  })

  router.get('/admin/api/client-updates/releases/:version/assets/:platform/download', async (ctx) => {
    await admin(ctx, false)
    const resolved = await clientReleases.resolveAssetByVersionPlatform(ctx.params['version'] ?? '', ctx.params['platform'] ?? '')
    if (resolved === undefined) throw new HttpError(404, 'client_asset_not_found')
    await streamClientAsset(ctx, resolved, {
      applyLimits: false,
      cacheControl: 'no-store',
    })
  })

  router.get('/admin/api/client-updates', async (ctx) => {
    await admin(ctx, false)
    const [tenant, releases, activeDevices] = await Promise.all([
      store.tenant(),
      clientReleases.list(),
      db.all<{ platform: string | null; arch: string | null; client_version: string | null; protocol: number | null }>(
        "SELECT platform, arch, client_version, protocol FROM devices WHERE tenant_id = $1 AND status = 'active' AND (mode IS NULL OR mode <> 'personal')",
        [store.tenantId],
      ),
    ])
    const byVersion = new Map<string, number>()
    const byPlatform = new Map<string, { os: string; arch: string; count: number }>()
    let legacyProtocolCount = 0
    for (const dev of activeDevices) {
      const ver = (dev.client_version ?? '').trim() || 'unknown'
      byVersion.set(ver, (byVersion.get(ver) ?? 0) + 1)
      const os = (dev.platform ?? '').trim() || 'unknown'
      const arch = (dev.arch ?? '').trim() || 'unknown'
      const key = os + ':' + arch
      const existing = byPlatform.get(key)
      if (existing === undefined) byPlatform.set(key, { os, arch, count: 1 })
      else existing.count += 1
      if (Number(dev.protocol ?? 2) < 7) legacyProtocolCount += 1
    }
    const base = config.publicUrl.replace(/\/$/, '')
    const baseUrl = new URL(base)
    const portal = tenantClientDownloadPortal(tenant, downloadPortalDefaults)
    sendJson(ctx.res, 200, {
      policy: tenantClientUpdatePolicy(tenant),
      portal: {
        ...portal,
        url: base + '/download',
        defaults: downloadPortalDefaults,
      },
      hostedFeedUrl: base + '/v1/client-updates/dsmatrix-latest.json',
      hostedFeedSecure: baseUrl.protocol === 'https:',
      hostedFeedLoopback: isLoopbackHost(baseUrl.hostname),
      signedFeed: true,
      hasCustomCa: config.tlsCaPem !== undefined,
      serverVersion: SERVER_VERSION,
      maxBytes: config.clientReleaseMaxBytes,
      releases,
      fleet: {
        total: activeDevices.length,
        legacyProtocolCount,
        byVersion: [...byVersion.entries()].map(([version, count]) => ({ version, count })).sort((a, b) => b.count - a.count || a.version.localeCompare(b.version)),
        byPlatform: [...byPlatform.values()].sort((a, b) => b.count - a.count),
      },
    })
  })

  router.patch('/admin/api/client-updates/policy', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJsonObject(ctx.req) as {
      mode?: unknown
      autoCheck?: unknown
      force?: unknown
      minVersion?: unknown
    }
    const updated = await store.updateTenant({ clientUpdatePolicy: body })
    const policy = tenantClientUpdatePolicy(updated)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-update.policy.updated',
      target: updated.id,
      detail: {
        mode: policy.mode,
        force: policy.force,
        ...policy.minVersion !== undefined && { minVersion: policy.minVersion },
        ...policy.autoCheck !== undefined && { autoCheck: policy.autoCheck },
      },
    })
    sendJson(ctx.res, 200, { policy, revision: updated.config_revision })
  })

  router.patch('/admin/api/client-updates/portal', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJsonObject(ctx.req) as {
      enabled?: unknown
      showJoinAddress?: unknown
      maxConcurrent?: unknown
      rateLimitMbPerSec?: unknown
      totalRateLimitMbPerSec?: unknown
    }
    const before = tenantClientDownloadPortal(await store.tenant(), downloadPortalDefaults)
    const updated = await store.updateTenant({ clientDownloadPortal: body })
    const portal = tenantClientDownloadPortal(updated, downloadPortalDefaults)
    downloadLimiter.updateLimits({
      perConnectionMbPerSec: portal.rateLimitMbPerSec,
      totalMbPerSec: portal.totalRateLimitMbPerSec,
    })
    const changed = before.enabled !== portal.enabled
      || before.showJoinAddress !== portal.showJoinAddress
      || before.customMaxConcurrent !== portal.customMaxConcurrent
      || before.customRateLimitMbPerSec !== portal.customRateLimitMbPerSec
      || before.customTotalRateLimitMbPerSec !== portal.customTotalRateLimitMbPerSec
      || before.maxConcurrent !== portal.maxConcurrent
      || before.rateLimitMbPerSec !== portal.rateLimitMbPerSec
      || before.totalRateLimitMbPerSec !== portal.totalRateLimitMbPerSec
    if (changed) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'client-download-portal.updated',
        target: updated.id,
        detail: {
          enabled: portal.enabled,
          showJoinAddress: portal.showJoinAddress,
          maxConcurrent: portal.maxConcurrent,
          rateLimitMbPerSec: portal.rateLimitMbPerSec,
          totalRateLimitMbPerSec: portal.totalRateLimitMbPerSec,
        },
      })
    }
    const base = config.publicUrl.replace(/\/$/, '')
    sendJson(ctx.res, 200, {
      portal: {
        ...portal,
        url: base + '/download',
        defaults: downloadPortalDefaults,
      },
      revision: updated.config_revision,
    })
  })

  router.post('/admin/api/client-updates/releases', async (ctx) => {
    const me = await admin(ctx)
    const body = await readJsonObject(ctx.req) as { version?: unknown; notes?: unknown }
    const saved = await clientReleases.saveRelease(body.version, { notes: body.notes }, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.saved',
      target: saved.version,
      detail: { status: saved.status },
    })
    sendJson(ctx.res, 200, saved)
  })

  router.post('/admin/api/client-updates/releases/:version/assets', async (ctx) => {
    const me = await admin(ctx)
    const version = ctx.params['version'] ?? ''
    const platform = ctx.url.searchParams.get('platform') ?? ''
    const filename = ctx.url.searchParams.get('filename') ?? undefined
    const uploaded = await clientReleases.uploadAssetFromStream(ctx.req, { version, platform, filename }, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.asset.uploaded',
      target: uploaded.version + '/' + uploaded.platform,
      detail: {
        version: uploaded.version,
        platform: uploaded.platform,
        filename: uploaded.filename,
        sha256: uploaded.sha256,
        sizeBytes: uploaded.sizeBytes,
      },
    })
    sendJson(ctx.res, 200, uploaded)
  })

  router.delete('/admin/api/client-updates/releases/:version/assets/:platform', async (ctx) => {
    const me = await admin(ctx)
    const removed = await clientReleases.deleteAsset(ctx.params['version'] ?? '', ctx.params['platform'] ?? '')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.asset.deleted',
      target: removed.version + '/' + removed.platform,
      detail: { version: removed.version, platform: removed.platform, filename: removed.filename },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/client-updates/releases/:version/publish', async (ctx) => {
    const me = await admin(ctx)
    const published = await clientReleases.publishRelease(ctx.params['version'] ?? '')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.published',
      target: published.version,
      detail: { platforms: published.assets.filter(a => a.filePresent).map(a => a.platform).join(',') },
    })
    sendJson(ctx.res, 200, published)
  })

  router.post('/admin/api/client-updates/unpublish', async (ctx) => {
    const me = await admin(ctx)
    const result = await clientReleases.unpublishRelease()
    if (result.version !== null) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'client-release.unpublished',
        target: result.version,
      })
    }
    sendJson(ctx.res, 200, { ok: true, previousVersion: result.version })
  })

  router.delete('/admin/api/client-updates/releases/:version', async (ctx) => {
    const me = await admin(ctx)
    const removed = await clientReleases.deleteRelease(ctx.params['version'] ?? '')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'client-release.deleted',
      target: removed.version,
      detail: { assetsRemoved: removed.assetsRemoved },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  let skillMetasCache: { revision: number; list: Promise<SkillMeta[]> } | undefined
  async function cachedSkills(): Promise<SkillMeta[]> {
    const revision = (await store.tenant()).config_revision
    const cached = skillMetasCache
    if (cached !== undefined && cached.revision === revision) return cached.list
    const list = market.skillMetas()
    skillMetasCache = { revision, list }
    list.catch(() => {
      if (skillMetasCache?.revision === revision && skillMetasCache.list === list) skillMetasCache = undefined
    })
    return list
  }

  async function officeCatalogPayload() {
    return {
      catalogVersion: OFFICE_SKILLS_CATALOG_VERSION,
      source: OFFICE_SKILLS_SOURCE,
      skills: officeCatalogEntries(await cachedSkills()),
    }
  }

  router.get('/admin/api/office-skills', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, await officeCatalogPayload())
  })
  async function seedOfficeSkills(actor: string): Promise<{ created: string[]; skipped: string[] }> {
    const result = await retryTransaction(db, async transaction => {
      await lockAuditChain(transaction, store.tenantId)
      const txMarket = createMarket(transaction, store.tenantId, config, fetchImpl, sealer)
      const existing = new Set((await transaction.all<{ id: string }>('SELECT id FROM market_skills WHERE tenant_id = $1', [store.tenantId])).map(item => item.id))
      const created: string[] = []
      const skipped: string[] = []
      for (const item of OFFICE_STARTER_SKILLS) {
        const inserted = !existing.has(item.id) && await txMarket.createSkill(item.id, { ...item }, actor)
        if (inserted) created.push(item.id)
        else skipped.push(item.id)
      }
      if (created.length > 0) {
        await store.bumpRevision(transaction)
        await appendAuditInTransaction(transaction, store.tenantId, { actorType: 'admin', actorId: actor, action: 'office-skills.seeded', detail: {
          catalogVersion: OFFICE_SKILLS_CATALOG_VERSION, created, skipped,
        } })
      }
      return { created, skipped }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    return result
  }

  router.post('/admin/api/office-skills/seed', async (ctx) => {
    const me = await admin(ctx)
    const { created, skipped } = await seedOfficeSkills(me.id)
    sendJson(ctx.res, 200, { created, skipped, ...(await officeCatalogPayload()) })
  })

  async function presetCatalogPayload() {
    return {
      catalogVersion: PRESET_SKILLS_CATALOG_VERSION,
      sources: PRESET_SKILLS_SOURCES,
      skills: presetCatalogEntries(await cachedSkills()),
    }
  }

  router.get('/admin/api/preset-skills', async (ctx) => {
    await admin(ctx, false)
    await sendJsonCompressed(ctx.req, ctx.res, 200, await presetCatalogPayload())
  })

  router.get('/admin/api/preset-skills/:id', async (ctx) => {
    await admin(ctx, false)
    const found = PRESET_SKILLS_BY_ID.get(ctx.params['id'] ?? '')
    if (found === undefined) throw new HttpError(404, 'preset_skill_not_found')
    if (ctx.url.searchParams.get('preview') === '1') {
      const { files, ...meta } = found
      await sendJsonCompressed(ctx.req, ctx.res, 200, {
        ...meta,
        fileNames: Object.keys(files).sort(),
        files: { 'SKILL.md': files['SKILL.md'] ?? '' },
      })
      return
    }
    await sendJsonCompressed(ctx.req, ctx.res, 200, found)
  })

  router.post('/admin/api/preset-skills/seed', async (ctx) => {
    const me = await admin(ctx)
    const rawBody: unknown = await readJson(ctx.req)
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new HttpError(400, 'invalid_preset_ids', 'request body must be an object')
    }
    const input = rawBody as Record<string, unknown>
    const rawIds = input['ids']
    const maxSeedIds = Math.max(100, PRESET_SKILLS.length)
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > maxSeedIds) {
      throw new HttpError(400, 'invalid_preset_ids', 'ids must be a non-empty array of at most ' + String(maxSeedIds) + ' preset skill IDs')
    }
    const ids: string[] = []
    for (const raw of rawIds) {
      if (typeof raw !== 'string' || !PRESET_SKILLS_BY_ID.has(raw)) {
        throw new HttpError(400, 'unknown_preset_skill', 'unknown preset skill: ' + String(raw).slice(0, 64))
      }
      if (!ids.includes(raw)) ids.push(raw)
    }
    let distribution: SkillDistribution | undefined
    if (input['distribution'] !== undefined) {
      if (!(SKILL_DISTRIBUTIONS as readonly unknown[]).includes(input['distribution'])) {
        throw new HttpError(400, 'invalid_distribution')
      }
      distribution = input['distribution'] as SkillDistribution
    }
    const { created, skipped } = await retryTransaction(db, async (transaction) => {
      await lockAuditChain(transaction, store.tenantId)
      const txMarket = createMarket(transaction, store.tenantId, config, fetchImpl, sealer)
      const existing = new Set((await transaction.all<{ id: string }>('SELECT id FROM market_skills WHERE tenant_id = $1', [store.tenantId])).map(item => item.id))
      const createdIds: string[] = []
      const skippedIds: string[] = []
      for (const id of ids) {
        const item = PRESET_SKILLS_BY_ID.get(id)
        if (item === undefined) continue
        const inserted = !existing.has(id) && await txMarket.createSkill(id, {
          title: item.title,
          description: item.description,
          distribution: distribution ?? item.defaultDistribution,
          files: item.files,
        }, me.id)
        if (inserted) createdIds.push(id)
        else skippedIds.push(id)
      }
      if (createdIds.length > 0) {
        await store.bumpRevision(transaction)
        await appendAuditInTransaction(transaction, store.tenantId, {
          actorType: 'admin',
          actorId: me.id,
          action: 'preset-skills.seeded',
          detail: {
            catalogVersion: PRESET_SKILLS_CATALOG_VERSION,
            created: createdIds,
            skipped: skippedIds,
            ...distribution !== undefined && { distribution },
          },
        })
      }
      return { created: createdIds, skipped: skippedIds }
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    await sendJsonCompressed(ctx.req, ctx.res, 200, { created, skipped, ...(await presetCatalogPayload()) })
  })

  router.get('/admin/api/skills', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, (await cachedSkills()).map(({ fileNames, filesSha256: _sha, ...item }) => ({ ...item, files: fileNames })))
  })
  router.post('/admin/api/skills/batch', async (ctx) => {
    const me = await admin(ctx)
    const input = await readJsonObject(ctx.req, 25_000_000)
    const batch = market.validateSkillBatch(input)
    const result = await retryTransaction(db, async (transaction) => {
      await lockAuditChain(transaction, store.tenantId)
      const outcome = await market.importSkillBatchInTx(transaction, batch.items, me.id)
      if (outcome.created.length > 0 || outcome.updated.length > 0) {
        await store.bumpRevision(transaction)
        await appendAuditInTransaction(transaction, store.tenantId, {
          actorType: 'admin',
          actorId: me.id,
          action: 'skill.batch_imported',
          detail: {
            created: outcome.created,
            updated: outcome.updated,
            skipped: outcome.skipped,
            onConflict: batch.onConflict,
            ...batch.defaultDistribution !== undefined && { distribution: batch.defaultDistribution },
          },
        })
      }
      return outcome
    }, { isolation: 'read_committed' })
    store.invalidateCache()
    sendJson(ctx.res, 200, result)
  })
  router.get('/admin/api/skills/:id', async (ctx) => {
    await admin(ctx, false)
    const found = await market.skill(ctx.params['id'] ?? '')
    if (found === undefined) throw new HttpError(404, 'skill_not_found')
    sendJson(ctx.res, 200, { ...found, subscriberIds: await market.subscribers(found.id) })
  })
  router.put('/admin/api/skills/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const input = await readJson(ctx.req, 3_000_000) as Record<string, unknown>
    if (input['createOnly'] === true && !await market.createSkill(id, input, me.id)) throw new HttpError(409, 'skill_id_taken')
    const result = input['createOnly'] === true
      ? { created: true, skill: await market.skill(id) }
      : await market.saveSkill(id, input, me.id)
    if (result.skill === undefined) throw new HttpError(404, 'skill_not_found')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: result.created ? 'skill.created' : 'skill.updated', target: result.skill.id, detail: {
      version: result.skill.version, distribution: result.skill.distribution, files: Object.keys(result.skill.files).length,
    } })
    sendJson(ctx.res, 200, result.skill)
  })
  router.delete('/admin/api/skills/:id', async (ctx) => {
    const me = await admin(ctx)
    await market.deleteSkill(ctx.params['id'] ?? '')
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'skill.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/skill-submissions', async (ctx) => {
    await admin(ctx, false)
    const rawStatus = ctx.url.searchParams.get('status')
    const status: SkillSubmissionStatus | undefined = rawStatus !== null && (SKILL_SUBMISSION_STATUSES as readonly string[]).includes(rawStatus)
      ? rawStatus as SkillSubmissionStatus
      : undefined
    const items = await market.listSkillSubmissionSummaries(status)
    const userIds = new Set<string>()
    for (const item of items) {
      userIds.add(item.userId)
      if (item.reviewedBy !== null && item.reviewedBy !== 'bootstrap') userIds.add(item.reviewedBy)
    }
    const userNames = new Map<string, string>()
    if (userIds.size > 0) {
      const ids = [...userIds]
      const placeholders = ids.map((_, idx) => '$' + String(idx + 2)).join(', ')
      const rows = await db.all<{ id: string; name: string }>(
        `SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
        [store.tenantId, ...ids],
      )
      for (const row of rows) userNames.set(row.id, row.name)
    }
    sendJson(ctx.res, 200, items.map(item => ({
      ...item,
      userName: userNames.get(item.userId) ?? item.userId,
      reviewerName: item.reviewedBy === null ? null : (item.reviewedBy === 'bootstrap' ? 'bootstrap' : (userNames.get(item.reviewedBy) ?? item.reviewedBy)),
    })))
  })

  router.get('/admin/api/skill-submissions/:id', async (ctx) => {
    await admin(ctx, false)
    const id = ctx.params['id'] ?? ''
    const item = await market.skillSubmission(id)
    if (item === undefined) throw new HttpError(404, 'submission_not_found')
    const userIds = [item.userId]
    if (item.reviewedBy !== null && item.reviewedBy !== 'bootstrap' && item.reviewedBy !== item.userId) {
      userIds.push(item.reviewedBy)
    }
    const placeholders = userIds.map((_, idx) => '$' + String(idx + 2)).join(', ')
    const rows = await db.all<{ id: string; name: string }>(
      `SELECT id, name FROM users WHERE tenant_id = $1 AND id IN (${placeholders})`,
      [store.tenantId, ...userIds],
    )
    const userNames = new Map(rows.map(row => [row.id, row.name]))
    sendJson(ctx.res, 200, {
      ...item,
      userName: userNames.get(item.userId) ?? item.userId,
      reviewerName: item.reviewedBy === null ? null : (item.reviewedBy === 'bootstrap' ? 'bootstrap' : (userNames.get(item.reviewedBy) ?? item.reviewedBy)),
    })
  })

  router.post('/admin/api/skill-submissions/:id/approve', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const body = await readJsonObject(ctx.req)
    const rawDist = body['distribution']
    const distribution = typeof rawDist === 'string' && (SKILL_DISTRIBUTIONS as readonly string[]).includes(rawDist)
      ? rawDist as SkillDistribution
      : undefined
    const title = typeof body['title'] === 'string' ? body['title'] : undefined
    const description = typeof body['description'] === 'string' ? body['description'] : (body['description'] === null ? null : undefined)
    const reviewNote = typeof body['reviewNote'] === 'string' ? body['reviewNote'] : null
    const overwrite = body['overwrite'] === true
    const result = await market.approveSkillSubmission(id, me.id, {
      ...distribution !== undefined && { distribution },
      ...title !== undefined && { title },
      ...description !== undefined && { description },
      reviewNote,
      overwrite,
    })
    await store.bumpRevision()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'skill.submission.approved',
      target: result.skill.id,
      detail: { submissionId: result.submission.id, distribution: result.skill.distribution, submittedBy: result.submission.userId },
    })
    sendJson(ctx.res, 200, result)
  })

  router.post('/admin/api/skill-submissions/:id/reject', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const body = await readJsonObject(ctx.req)
    const rejected = await market.rejectSkillSubmission(id, me.id, body['reviewNote'])
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'skill.submission.rejected',
      target: rejected.skillId,
      detail: { submissionId: rejected.id, submittedBy: rejected.userId },
    })
    sendJson(ctx.res, 200, rejected)
  })

  router.get('/admin/api/mcps', async (ctx) => {
    await admin(ctx, false)
    sendJson(ctx.res, 200, (await market.mcps()).map(redactMcp))
  })
  router.get('/admin/api/mcps/:id', async (ctx) => {
    await admin(ctx, false)
    const found = await market.mcp(ctx.params['id'] ?? '')
    if (found === undefined) throw new HttpError(404, 'mcp_not_found')
    sendJson(ctx.res, 200, { ...redactMcp(found), subscriberIds: await market.mcpSubscribers(found.id) })
  })
  router.put('/admin/api/mcps/:id', async (ctx) => {
    const me = await admin(ctx)
    const id = ctx.params['id'] ?? ''
    const input = await readJsonObject(ctx.req)
    const createOnly = input['createOnly'] === true
    const currentMcp = !createOnly ? await market.mcp(id) : undefined
    const rawConfig = input['config'] !== null && typeof input['config'] === 'object' && !Array.isArray(input['config'])
      ? input['config'] as Record<string, unknown>
      : undefined
    let effectiveProxy = currentMcp?.proxy ?? false
    if (typeof input['proxy'] === 'boolean') effectiveProxy = input['proxy']
    else if (rawConfig?.['transport'] === 'stdio') effectiveProxy = false
    if (currentMcp !== undefined) {
      restoreMaskedMcpSecrets(input['config'], currentMcp.config, false, {
        currentProxy: currentMcp.proxy,
        nextProxy: effectiveProxy,
      })
    }
    const effectiveIdentityHeaders = input['identityHeaders'] !== undefined
      ? validateIdentityHeaders(input['identityHeaders'])
      : (currentMcp?.identityHeaders ?? [])
    if (effectiveProxy && hasRequiredEmailIdentityHeader(effectiveIdentityHeaders)) {
      const services = await store.listServiceAccounts()
      for (const svc of services) {
        if (svc.status !== 'active') continue
        const profiles = await store.profilesFor(svc)
        const referenced = profiles.some(p => (p.spec.mcpLibrary?.includes(id) === true) || (p.spec.mcp?.some(m => m.name === id) === true))
        if (referenced) {
          throw new HttpError(400, 'service_account_email_header_incompatible', 'MCP "' + id + '" is used by service account "' + svc.name + '" and cannot require user.email in identityHeaders.')
        }
      }
    }
    const result = await market.saveMcp(id, input, me.id, { createOnly })
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: result.created ? 'mcp.created' : 'mcp.updated', target: result.mcp.id, detail: {
      version: result.mcp.version, distribution: result.mcp.distribution, transport: result.mcp.config.transport, proxy: result.mcp.proxy,
    } })
    sendJson(ctx.res, 200, redactMcp(result.mcp))
  })
  router.delete('/admin/api/mcps/:id', async (ctx) => {
    const me = await admin(ctx)
    await market.deleteMcp(ctx.params['id'] ?? '')
    metering.invalidateCache()
    await store.bumpRevision()
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'mcp.deleted', target: ctx.params['id'] })
    sendJson(ctx.res, 200, { ok: true })
  })

  // ---------- enterprise security policy & DLP admin API ----------

  router.get('/admin/api/security/policy', async (ctx) => {
    await requireFullRead(ctx)
    const policy = await securityStore.getPolicy()
    sendJson(ctx.res, 200, {
      policy,
      builtinRules: BUILTIN_DLP_RULES.map(rule => ({
        id: rule.id,
        name: rule.name,
        confidence: rule.confidence,
        allowedActions: rule.allowedActions,
        defaultAction: rule.action,
      })),
      capabilities: TOOL_CAPABILITY_CATALOG,
      templates: TOOL_QUICK_TEMPLATES,
      profilePresets: SECURITY_PROFILE_PRESETS,
      gatewayKind: config.gateway.kind,
      emergencyBypass: isEmergencyDlpBypassEnabled(),
    })
  })

  router.put('/admin/api/security/policy', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const body = await readJsonObject(ctx.req) as Partial<TenantSecurityPolicyDoc>
    const err = validateSecurityPolicyUpdate(body)
    if (err !== undefined) throw new HttpError(400, 'invalid_security_policy', err)
    const policy = await securityStore.updatePolicy(body, me.id)
    sendJson(ctx.res, 200, { policy })
  })

  router.post('/admin/api/security/rotate-hmac-key', async (ctx) => {
    const me = await requireSecurityWrite(ctx)
    const result = await securityStore.rotateHmacKey(me.id)
    sendJson(ctx.res, 200, result)
  })

  router.get('/admin/api/security/dlp-stats', async (ctx) => {
    const { caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only', 'This account only has access to the knowledge base.')
    if (!caps.canManageSecurity && !caps.canViewAudit) {
      throw new HttpError(403, 'security_or_audit_role_required', 'Security administrator or auditor permission is required.')
    }
    const days = parseBoundedInt(ctx.url.searchParams.get('days'), 7, 1, 90)
    const stats = await securityStore.dlpStats(days)
    sendJson(ctx.res, 200, stats)
  })

  router.post('/admin/api/security/dlp-test', async (ctx) => {
    await requireFullRead(ctx)
    const body = await readJsonObject(ctx.req) as { sample?: unknown; config?: unknown }
    if (typeof body.sample !== 'string') throw new HttpError(400, 'invalid_sample', 'sample must be a string')
    if (body.sample.length > 64_000) throw new HttpError(400, 'sample_too_large', 'sample exceeds 64KB limit')
    const current = await securityStore.getPolicy()
    const testConfig: DlpPolicyConfig = body.config !== null && typeof body.config === 'object' && !Array.isArray(body.config)
      ? { ...current.gatewayDlp, ...(body.config as Partial<DlpPolicyConfig>), enabled: true }
      : { ...current.gatewayDlp, enabled: true }
    const err = validateSecurityPolicyUpdate({ gatewayDlp: testConfig })
    if (err !== undefined) throw new HttpError(400, 'invalid_security_policy', err)
    // Read-only preview: never persist a new HMAC key to the database on behalf of read-only callers.
    const hmacKey = (await securityStore.peekHmacKey()) ?? randomBytes(32).toString('hex')
    const engine = compileDlpEngine(buildEffectiveDlpRules(testConfig))
    const result = engine.scanText(body.sample, {
      hmacKey,
      excludePublicExamples: testConfig.excludePublicExamples !== false,
    })
    sendJson(ctx.res, 200, {
      matches: result.matches.map(m => ({
        ruleId: m.ruleId,
        ruleName: m.ruleName,
        confidence: m.confidence,
        action: m.action,
        hmacFingerprint: m.hmacFingerprint,
        placeholder: m.placeholder,
      })),
      redactedText: result.redactedText,
      highestAction: result.highestAction,
      timedOut: result.timedOut,
    })
  })

  router.get('/admin/api/security/effective/:userId', async (ctx) => {
    await requireFullRead(ctx)
    const userId = ctx.params['userId'] ?? ''
    const person = await store.user(userId)
    if (person === undefined) throw new HttpError(404, 'user_not_found')
    const layers = await store.profilesFor(person)
    const allProfiles = await store.profiles()
    const profileNames = new Map(allProfiles.map(p => [p.id, p.name]))
    const merged = mergeProfiles(layers.map(layer => layer.spec))
    const effective = await securityStore.effectiveClientSecurity(person, merged.securityProfile)
    const gatewayDlp = await securityStore.effectiveGatewayDlp(person)
    const composed = await composer.compose(person, undefined, resolveComposeCapabilities(PROTOCOL_VERSION))
    sendJson(ctx.res, 200, {
      user: { id: person.id, name: person.name, email: person.email, departmentId: person.department_id },
      profiles: layers.map(l => ({ id: l.id, name: profileNames.get(l.id) ?? l.id, version: l.version, securityProfile: l.spec.securityProfile ?? null })),
      security: composed.security ?? effective.security,
      tools: composed.tools ?? {},
      mcpPolicy: composed.mcpPolicy ?? { allowUserDefined: effective.mcpAllowUserDefined },
      gatewayDlp: { enabled: gatewayDlp.enabled, action: gatewayDlp.action },
      sources: effective.sources,
    })
  })

  const sharedGatewayBudget = createSharedGatewayBudget(config.gateway)
  installProxy(router, store, config, fetchImpl, metering, auth, sharedGatewayBudget, securityStore)
  installMcpProxy(router, store, config, fetchImpl, metering, market, auth, sharedGatewayBudget, securityStore)

  // ---------- enterprise knowledge base API (client + console) ----------

  function truncateAuditTarget(target: string): string {
    return target.length > 200 ? target.slice(0, 200) : target
  }

  async function authenticateKnowledgeToken(
    ctx: Context,
    touchActivity: boolean,
    options?: { write?: boolean; resumeOnReject?: boolean },
  ): Promise<{ deviceId: string | null; userId: string; person: User; runId?: string; allowedSpaceIds?: ReadonlySet<string> }> {
    const fail = (error: HttpError): HttpError => {
      if (options?.resumeOnReject === true) ctx.req.resume()
      return error
    }
    const raw = bearer(ctx.req)
    // Must check KB_RUN_TOKEN_PREFIX ('kb-dsmatrix-run-') before KB_TOKEN_PREFIX ('kb-dsmatrix-').
    if (raw !== undefined && raw.startsWith(KB_RUN_TOKEN_PREFIX)) {
      const runAuth = await knowledgeStore.authenticateRunToken(raw)
      if (runAuth === undefined) {
        throw fail(new HttpError(401, 'unauthorized', 'run knowledge token invalid or lease expired'))
      }
      if (options?.write === true) {
        await store.audit({
          actorType: 'user',
          actorId: runAuth.userId,
          action: 'kb.access.denied',
          target: truncateAuditTarget(ctx.url.pathname),
          detail: { reason: 'kb_run_read_only', runId: runAuth.runId },
        })
        throw fail(new HttpError(403, 'kb_run_read_only', 'run-scoped knowledge tokens are read-only'))
      }
      if (runAuth.person.role === 'secadmin') {
        throw fail(new HttpError(403, 'kb_forbidden', 'security administrators cannot access knowledge base content'))
      }
      return {
        deviceId: null,
        userId: runAuth.userId,
        person: runAuth.person,
        runId: runAuth.runId,
        allowedSpaceIds: runAuth.allowedSpaceIds,
      }
    }
    if (raw === undefined || !raw.startsWith(KB_TOKEN_PREFIX)) {
      throw fail(new HttpError(401, 'unauthorized', 'valid knowledge base token required'))
    }
    const authResult = await knowledgeStore.authenticateToken(raw)
    if (authResult === undefined) {
      throw fail(new HttpError(401, 'unauthorized', 'knowledge base token invalid or revoked'))
    }
    if (authResult.person.role === 'secadmin') {
      await store.audit({ actorType: 'user', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: 'secadmin_isolated' } })
      throw fail(new HttpError(403, 'kb_forbidden', 'security administrators cannot access knowledge base content'))
    }
    if (options?.write === true && authResult.person.role === 'auditor') {
      await store.audit({ actorType: 'user', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: 'auditor_read_only' } })
      throw fail(new HttpError(403, 'read_only', 'auditors have read-only access to the knowledge base'))
    }
    if (touchActivity) {
      const status = await auth.verifyAndTouchDeviceSession(authResult.deviceId, authResult.userId)
      if (status !== 'ok') {
        await store.audit({ actorType: 'device', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: status } })
        throw fail(new HttpError(401, status === 'idle_expired' ? 'session_idle_expired' : 'unauthorized'))
      }
    } else {
      const active = await auth.isDeviceSessionActive(authResult.deviceId, authResult.userId)
      if (!active) {
        await store.audit({ actorType: 'device', actorId: authResult.userId, action: 'kb.access.denied', target: truncateAuditTarget(ctx.url.pathname), detail: { reason: 'session_inactive' } })
        throw fail(new HttpError(401, 'unauthorized', 'device session expired or idle'))
      }
    }
    return authResult
  }

  function parseExpectedVersionHeader(ctx: Context): number | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-expected-version']) ?? ctx.url.searchParams.get('expectedVersion') ?? undefined
    if (raw === undefined || raw.trim() === '') return undefined
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) throw new HttpError(400, 'invalid_expected_version')
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new HttpError(400, 'invalid_expected_version')
    return parsed
  }

  function parseExpectedRevisionHeader(ctx: Context): number | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-expected-revision']) ?? ctx.url.searchParams.get('expectedRevision') ?? undefined
    if (raw === undefined || raw.trim() === '') return undefined
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) throw new HttpError(400, 'invalid_expected_revision')
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new HttpError(400, 'invalid_expected_revision')
    return parsed
  }

  function parseExpectedSpaceIdHeader(ctx: Context): string | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-expected-space-id']) ?? ctx.url.searchParams.get('expectedSpaceId') ?? undefined
    if (raw === undefined) return undefined
    const trimmed = raw.trim()
    return trimmed === '' ? undefined : trimmed
  }

  function parseOptionalSafeIntBody(value: unknown, code: string): number | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new HttpError(400, code)
    }
    return value
  }

  function parseOptionalNonEmptyStringBody(value: unknown, code: string): string | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || value.trim() === '') {
      throw new HttpError(400, code)
    }
    return value.trim()
  }

  function parseTagsHeader(ctx: Context): string[] | undefined {
    const raw = decodeKbHeader(ctx.req.headers['x-kb-tags'])
    if (raw === undefined) return undefined
    let parsed: unknown
    let isJson = false
    try {
      parsed = JSON.parse(raw) as unknown
      isJson = true
    } catch {
      parsed = undefined
    }
    if (isJson) return knowledgeStore.normalizeTags(parsed)
    return knowledgeStore.normalizeTags(raw.split(','))
  }

  async function serveDocumentPreview(ctx: Context, digest: string, relPath: string): Promise<void> {
    const { head, size } = await knowledgeStore.readBlobHead(digest, 32)
    const classified = classifyPreview(relPath, head, size)
    if (classified === undefined) {
      throw new HttpError(415, 'kb_preview_unsupported', 'inline preview is not supported for this file type or size')
    }
    await knowledgeStore.streamBlob(ctx.req, ctx.res, digest, {
      contentType: classified.contentType,
      frameOptions: classified.frameOptions,
      csp: classified.csp,
      ...(classified.maxBytes !== undefined ? { maxBytes: classified.maxBytes } : {}),
    })
  }

  function formatDocAdmin(doc: {
    id: string; space_id: string; rel_path: string; title: string; mime_type: string; sha256: string;
    size_bytes: number; current_version: number; doc_revision?: number; tags: string; summary: string | null;
    created_by: string | null; updated_by: string | null; created_at: number; updated_at: number; deleted_at: number | null;
  }) {
    return {
      id: doc.id,
      spaceId: doc.space_id,
      relPath: doc.rel_path,
      title: doc.title,
      mimeType: doc.mime_type,
      sha256: doc.sha256,
      sizeBytes: Number(doc.size_bytes),
      currentVersion: Number(doc.current_version),
      docRevision: Number(doc.doc_revision ?? doc.current_version),
      tags: knowledgeStore.parseTags(doc.tags),
      summary: doc.summary,
      createdBy: doc.created_by,
      updatedBy: doc.updated_by,
      createdAt: Number(doc.created_at),
      updatedAt: Number(doc.updated_at),
      deletedAt: doc.deleted_at === null ? null : Number(doc.deleted_at),
    }
  }

  async function assertRunAllowedSpace(
    allowedSpaceIds: ReadonlySet<string> | undefined,
    spaceId: string,
    actorId: string,
    runId?: string,
  ): Promise<void> {
    if (allowedSpaceIds !== undefined && !allowedSpaceIds.has(spaceId)) {
      await store.audit({
        actorType: 'user',
        actorId,
        action: 'kb.access.denied',
        target: truncateAuditTarget(spaceId),
        detail: { reason: 'space_not_in_run_allowlist', ...(runId !== undefined ? { runId } : {}) },
      }).catch(() => undefined)
      throw new HttpError(403, 'kb_forbidden', `space "${spaceId}" is outside run ${runId ?? ''} allowlist`)
    }
  }

  function assertNotRunKnowledgeToken(runId: string | undefined): void {
    if (runId !== undefined) {
      throw new HttpError(403, 'kb_run_read_only', 'run-scoped knowledge tokens are read-only')
    }
  }

  function isClientGlobalKbAdmin(person: User, tenant: TenantRecord): boolean {
    return person.account_kind === 'human'
      && person.status === 'active'
      && person.role === 'admin'
      && tenant.three_admin_mode === 0
  }

  async function buildClientOrgPicker(person: User, tenant: TenantRecord) {
    const [allDepts, allUsers] = await Promise.all([store.departments(), store.users()])
    const eligibleUsers = allUsers.filter(u => u.status === 'active' && u.account_kind === 'human' && u.role !== 'secadmin')
    const crossDeptAllowed = isClientGlobalKbAdmin(person, tenant) || tenant.kb_space_manager_cross_dept !== 0
    if (crossDeptAllowed) {
      return {
        departments: allDepts.map(d => ({ id: d.id, name: d.name, parentId: d.parent_id })),
        users: eligibleUsers.map(u => ({
          id: u.id,
          name: u.name,
          ...(u.email !== null && u.email !== '' ? { email: u.email } : {}),
          departmentId: u.department_id,
        })),
        crossDeptAllowed: true,
        selfUserId: person.id,
      }
    }
    const actorDeptId = person.department_id ?? null
    if (actorDeptId === null) {
      return { departments: [], users: [], crossDeptAllowed: false, selfUserId: person.id }
    }
    const allowedDeptIds = collectDepartmentSubtreeIds(allDepts, actorDeptId)
    return {
      departments: allDepts
        .filter(d => allowedDeptIds.has(d.id))
        .map(d => ({ id: d.id, name: d.name, parentId: d.parent_id !== null && allowedDeptIds.has(d.parent_id) ? d.parent_id : null })),
      users: eligibleUsers
        .filter(u => u.department_id !== null && allowedDeptIds.has(u.department_id))
        .map(u => ({
          id: u.id,
          name: u.name,
          ...(u.email !== null && u.email !== '' ? { email: u.email } : {}),
          departmentId: u.department_id,
        })),
      crossDeptAllowed: false,
      selfUserId: person.id,
    }
  }

  // Client plugin API (/v1/knowledge/*)
  router.get(API.knowledgeSpaces, async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const allSpaces = await knowledgeStore.resolveUserSpaces(person)
    const spaces = allowedSpaceIds === undefined ? allSpaces : allSpaces.filter(s => allowedSpaceIds.has(s.id))
    let creationPolicy: ReturnType<typeof resolveKnowledgeCreationPolicy> | undefined
    if (runId === undefined && person.account_kind === 'human' && person.status === 'active' && person.role !== 'auditor') {
      const [tenant, createdCount] = await Promise.all([
        store.tenant(),
        knowledgeStore.countActiveSpacesCreatedBy(person.id),
      ])
      creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    }
    sendJson(ctx.res, 200, { spaces, ...(creationPolicy !== undefined ? { creationPolicy } : {}) })
  })

  router.get(API.knowledgeOrgPicker, async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    if (person.account_kind !== 'human' || person.status !== 'active' || person.role === 'auditor') {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeOrgPicker, detail: { reason: 'org_picker_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'not allowed to list organization targets')
    }
    const [tenant, createdCount, managed] = await Promise.all([
      store.tenant(),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
      knowledgeStore.managedActiveProjectSpaceIds(person),
    ])
    const creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    if (!creationPolicy.enabled && managed.size === 0) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeOrgPicker, detail: { reason: 'org_picker_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'not allowed to list organization targets')
    }
    sendJson(ctx.res, 200, await buildClientOrgPicker(person, tenant))
  })

  router.post(API.knowledgeSpaces, async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    if (person.account_kind !== 'human' || person.status !== 'active') {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeSpaces, detail: { reason: 'create_space_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'permission to create knowledge spaces is required')
    }
    const [tenant, createdCount] = await Promise.all([
      store.tenant(),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
    ])
    const creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    if (!creationPolicy.enabled) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: API.knowledgeSpaces, detail: { reason: 'create_space_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'permission to create knowledge spaces is required')
    }
    const body = await readJsonObject(ctx.req)
    const rawSpaceType = body['spaceType']
    if (rawSpaceType !== undefined && rawSpaceType !== null && rawSpaceType !== '' && rawSpaceType !== 'project') {
      throw new HttpError(400, 'kb_client_project_space_only', 'only project knowledge spaces can be created from the client')
    }
    let initialMembers: Array<{ userId: unknown; permission: unknown }> | undefined
    if (body['initialMembers'] !== undefined) {
      if (!Array.isArray(body['initialMembers'])) {
        throw new HttpError(400, 'invalid_kb_permission', 'initialMembers must be an array')
      }
      initialMembers = body['initialMembers'].map((item) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          throw new HttpError(400, 'invalid_kb_permission', 'each initialMembers entry must be an object')
        }
        const rec = item as Record<string, unknown>
        return { userId: rec['userId'], permission: rec['permission'] }
      })
    }
    const isGlobalAdmin = isClientGlobalKbAdmin(person, tenant)
    const created = await knowledgeStore.createSpace(
      {
        slug: body['slug'],
        name: body['name'],
        description: body['description'],
        spaceType: 'project',
        syncPolicy: body['syncPolicy'],
        allowContributions: body['allowContributions'],
      },
      person.id,
      {
        autoGrantManagerUserId: person.id,
        maxSpacesForCreator: isGlobalAdmin ? 0 : tenant.kb_max_spaces_per_creator,
        ...(initialMembers !== undefined ? { initialMembers } : {}),
        actor: person,
        allowCrossDept: creationPolicy.crossDeptAllowed,
      },
    )
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.space.created',
      target: created.id,
      detail: {
        slug: created.slug,
        name: created.name,
        spaceType: 'project',
        selfCreated: true,
        source: 'client',
        initialMemberCount: initialMembers?.length ?? 0,
      },
    })
    const [spaces, nextCreatedCount] = await Promise.all([
      knowledgeStore.resolveUserSpaces(person),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
    ])
    const summary = spaces.find(s => s.id === created.id)
    const nextCreationPolicy = resolveKnowledgeCreationPolicy(person, tenant, nextCreatedCount)
    sendJson(ctx.res, 201, {
      space: summary ?? {
        id: created.id,
        slug: created.slug,
        name: created.name,
        ...(created.description !== null && created.description !== '' ? { description: created.description } : {}),
        spaceType: 'project',
        isManager: true,
        permission: 'maintain',
        syncPolicy: created.sync_policy,
        effectiveSyncMode: created.sync_policy,
        subscribed: created.sync_policy === 'auto',
        allowContributions: Number(created.allow_contributions) !== 0,
        manifestRevision: Number(created.manifest_revision),
        manifestHash: created.manifest_hash,
        fileCount: 0,
        totalBytes: 0,
        updatedAt: new Date(Number(created.updated_at)).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      },
      creationPolicy: nextCreationPolicy,
    })
  })

  router.put(API.knowledgeSpaces + '/:spaceId/subscription', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    let space
    try {
      space = await knowledgeStore.setSubscription(person, spaceId, true)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'subscription_forbidden' } })
      }
      throw error
    }
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.subscription.added', target: spaceId })
    sendJson(ctx.res, 200, space)
  })

  router.delete(API.knowledgeSpaces + '/:spaceId/subscription', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    let space
    try {
      space = await knowledgeStore.setSubscription(person, spaceId, false)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'subscription_forbidden' } })
      }
      throw error
    }
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.subscription.removed', target: spaceId })
    sendJson(ctx.res, 200, space)
  })

  router.get(API.knowledgeSpaces + '/:spaceId/manifest', async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const spaceId = ctx.params['spaceId'] ?? ''
    await assertRunAllowedSpace(allowedSpaceIds, spaceId, person.id, runId)
    let access: Awaited<ReturnType<typeof knowledgeStore.requireSpaceAccess>>
    try {
      access = await knowledgeStore.requireSpaceAccess(person, spaceId, 'read')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'manifest_forbidden' } })
      throw error
    }
    const ifNoneMatch = ctx.req.headers['if-none-match']
    if (ifNoneMatch !== undefined && access.readPrefixes?.length === 1 && access.readPrefixes[0] === '') {
      const space = await knowledgeStore.getSpaceRow(spaceId)
      if (space !== undefined && space.archived_at === null) {
        const fastEtag = `W/"${space.manifest_hash}"`
        if (matchesIfNoneMatch(ifNoneMatch, fastEtag)) {
          ctx.res.writeHead(304, { etag: fastEtag, 'cache-control': 'no-store' })
          ctx.res.end()
          return
        }
      }
    }
    const manifest = await knowledgeStore.buildManifest(spaceId, person)
    const etag = `W/"${manifest.manifestHash}"`
    if (matchesIfNoneMatch(ifNoneMatch, etag)) {
      ctx.res.writeHead(304, { etag, 'cache-control': 'no-store' })
      ctx.res.end()
      return
    }
    ctx.res.setHeader('etag', etag)
    await sendJsonCompressed(ctx.req, ctx.res, 200, manifest)
  })

  router.get(API.knowledgeSpaces + '/:spaceId/changes', async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const spaceId = ctx.params['spaceId'] ?? ''
    await assertRunAllowedSpace(allowedSpaceIds, spaceId, person.id, runId)
    const rawSince = ctx.url.searchParams.get('sinceRevision')
    const parsedSince = rawSince !== null && rawSince !== '' ? Number.parseInt(rawSince, 10) : 0
    if (rawSince !== null && rawSince !== '' && (!Number.isSafeInteger(parsedSince) || parsedSince < 0)) {
      throw new HttpError(400, 'invalid_since_revision', 'sinceRevision must be a non-negative integer')
    }
    const rawLimit = ctx.url.searchParams.get('limit')
    const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number.parseInt(rawLimit, 10) : 1000
    if (rawLimit !== null && rawLimit !== '' && (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1)) {
      throw new HttpError(400, 'invalid_limit', 'limit must be a positive integer')
    }
    const cursor = ctx.url.searchParams.get('cursor') ?? undefined
    if (cursor !== undefined && (cursor.includes('\0') || cursor.length > 256)) {
      throw new HttpError(400, 'invalid_cursor', 'invalid changes cursor')
    }
    try {
      const changes = await knowledgeStore.getSpaceChanges(spaceId, {
        sinceRevision: parsedSince,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: Math.min(1000, parsedLimit),
        person,
      })
      await sendJsonCompressed(ctx.req, ctx.res, 200, changes)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'changes_forbidden' } })
      }
      throw error
    }
  })

  router.get(API.knowledgeSearch, async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const rawQuery = ctx.url.searchParams.get('q') ?? ''
    if (rawQuery.includes('\0') || rawQuery.length > 1024) {
      throw new HttpError(400, 'invalid_query', 'search query is invalid or too long')
    }
    const query = rawQuery.trim().slice(0, 256)
    const rawSpaceId = ctx.url.searchParams.get('spaceId') ?? undefined
    if (rawSpaceId !== undefined && (rawSpaceId.includes('\0') || rawSpaceId.length > 128)) {
      throw new HttpError(400, 'invalid_space_id', 'spaceId is invalid or too long')
    }
    if (rawSpaceId !== undefined && rawSpaceId !== '') {
      await assertRunAllowedSpace(allowedSpaceIds, rawSpaceId, person.id, runId)
    }
    const rawPathPrefix = ctx.url.searchParams.get('pathPrefix') ?? undefined
    if (rawPathPrefix !== undefined && (rawPathPrefix.includes('\0') || rawPathPrefix.length > 512)) {
      throw new HttpError(400, 'invalid_path_prefix', 'pathPrefix is invalid or too long')
    }
    const pathPrefix = rawPathPrefix !== undefined && rawPathPrefix.trim() !== ''
      ? normalizeFolderPrefix(rawPathPrefix)
      : undefined
    const rawLimit = ctx.url.searchParams.get('limit')
    const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number.parseInt(rawLimit, 10) : 20
    const limit = Number.isSafeInteger(parsedLimit) && parsedLimit >= 1 ? Math.min(50, parsedLimit) : 20
    const payload = await knowledgeStore.searchDocuments(person, {
      query,
      ...(rawSpaceId !== undefined && rawSpaceId !== '' ? { spaceId: rawSpaceId } : {}),
      ...(pathPrefix !== undefined && pathPrefix !== '' ? { pathPrefix } : {}),
      ...(allowedSpaceIds !== undefined ? { allowedSpaceIds } : {}),
      limit,
    })
    sendJson(ctx.res, 200, payload)
  })

  router.get(API.knowledgeBlobs + '/:sha256', async (ctx) => {
    const { person, allowedSpaceIds, runId } = await authenticateKnowledgeToken(ctx, false)
    const digest = ctx.params['sha256'] ?? ''
    const allowed = await knowledgeStore.canReadBlob(person, digest, allowedSpaceIds)
    if (!allowed) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(digest), detail: { reason: 'blob_forbidden', ...(runId !== undefined ? { runId } : {}) } })
      throw new HttpError(403, 'kb_forbidden', 'access to blob denied')
    }
    await knowledgeStore.streamBlob(ctx.req, ctx.res, digest, {
      contentType: 'application/octet-stream',
    })
  })

  router.post(API.knowledgeSpaces + '/:spaceId/documents', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true, resumeOnReject: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const relPath = decodeKbHeader(ctx.req.headers['x-kb-rel-path']) ?? ctx.url.searchParams.get('relPath') ?? ''
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, relPath, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      ctx.req.resume()
      throw error
    }
    normalizeRelPath(relPath)
    await knowledgeStore.assertSpaceWritable(spaceId)
    const title = decodeKbHeader(ctx.req.headers['x-kb-title']) ?? ctx.url.searchParams.get('title') ?? undefined
    const note = decodeKbHeader(ctx.req.headers['x-kb-note']) ?? ctx.url.searchParams.get('note') ?? undefined
    const summary = decodeKbHeader(ctx.req.headers['x-kb-summary']) ?? undefined
    const tags = parseTagsHeader(ctx)
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const staged = await knowledgeStore.stageStreamToTemp(ctx.req, { spaceId, relPath })
    try {
      const { document, created } = await knowledgeStore.saveUploadedDocument({
        spaceId,
        relPath,
        ...(title !== undefined ? { title } : {}),
        ...(note !== undefined ? { changeNote: note } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        staged,
        actorId: person.id,
        bumpRevision: true,
      })
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: created ? 'kb.document.uploaded' : 'kb.document.updated',
        target: document.id,
        detail: { spaceId, relPath: document.rel_path, version: Number(document.current_version), sizeBytes: staged.sizeBytes },
      })
      sendJson(ctx.res, created ? 201 : 200, formatDocAdmin(document))
    } finally {
      await knowledgeStore.cleanupStagedBlob(staged)
    }
  })

  router.patch(API.knowledgeSpaces + '/:spaceId/documents/:docId', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const docId = ctx.params['docId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.space_id !== spaceId) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : spaceId
    const crossSpace = targetSpaceId !== spaceId
    const targetRelPath = body['relPath'] !== undefined ? body['relPath'] : existing.document.rel_path
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, existing.document.rel_path, 'maintain')
      if (crossSpace || body['relPath'] !== undefined) {
        await knowledgeStore.assertPathPermission(person, targetSpaceId, targetRelPath, 'maintain')
      }
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(crossSpace ? targetSpaceId : spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const expectedVersion = parseOptionalSafeIntBody(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parseOptionalSafeIntBody(body['expectedRevision'], 'invalid_expected_revision')
    const { document, moved } = await knowledgeStore.updateDocument({
      docId,
      spaceId,
      ...(crossSpace ? { targetSpaceId } : {}),
      ...(body['relPath'] !== undefined ? { relPath: body['relPath'] } : {}),
      ...(body['title'] !== undefined ? { title: body['title'] } : {}),
      ...(body['tags'] !== undefined ? { tags: body['tags'] } : {}),
      ...(body['summary'] !== undefined ? { summary: body['summary'] } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      actorId: person.id,
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: moved ? 'kb.document.moved' : 'kb.document.updated',
      target: document.id,
      detail: {
        spaceId: document.space_id,
        ...(crossSpace ? { fromSpaceId: spaceId } : {}),
        relPath: document.rel_path,
      },
    })
    sendJson(ctx.res, 200, formatDocAdmin(document))
  })

  router.delete(API.knowledgeSpaces + '/:spaceId/documents/:docId', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const docId = ctx.params['docId'] ?? ''
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.space_id !== spaceId) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, existing.document.rel_path, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const deleted = await knowledgeStore.deleteDocument(
      docId,
      spaceId,
      expectedVersion,
      expectedRevision !== undefined ? { expectedRevision } : undefined,
    )
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.document.deleted',
      target: deleted.id,
      detail: { spaceId, relPath: deleted.rel_path },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get(API.knowledgeSubmissions, async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const submissions = await knowledgeStore.listSubmissions({ userId: person.id })
    sendJson(ctx.res, 200, { submissions })
  })

  router.post(API.knowledgeSubmissions, async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true, resumeOnReject: true })
    const spaceId = decodeKbHeader(ctx.req.headers['x-kb-space-id']) ?? ctx.url.searchParams.get('spaceId') ?? ''
    const relPath = decodeKbHeader(ctx.req.headers['x-kb-rel-path']) ?? ctx.url.searchParams.get('relPath') ?? ''
    const title = decodeKbHeader(ctx.req.headers['x-kb-title']) ?? ctx.url.searchParams.get('title') ?? undefined
    const note = decodeKbHeader(ctx.req.headers['x-kb-note']) ?? ctx.url.searchParams.get('note') ?? undefined
    let precheck: { remainingUserBytes: number }
    try {
      precheck = await knowledgeStore.precheckSubmission(person, spaceId, relPath)
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) {
        await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: error.code } })
      }
      ctx.req.resume()
      throw error
    }
    const staged = await knowledgeStore.stageStreamToTemp(ctx.req, {
      spaceId,
      relPath,
      submissionUserId: person.id,
      maxBytes: precheck.remainingUserBytes,
      errorCode: 'kb_submission_limit',
    })
    try {
      const created = await knowledgeStore.createSubmission({
        person,
        spaceId,
        relPath,
        ...(title !== undefined ? { title } : {}),
        ...(note !== undefined ? { note } : {}),
        staged,
      })
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'kb.submission.created',
        target: created.id,
        detail: { spaceId, relPath: created.rel_path, sizeBytes: staged.sizeBytes },
      })
      sendJson(ctx.res, 201, {
        id: created.id,
        userId: created.user_id,
        spaceId: created.space_id,
        relPath: created.rel_path,
        title: created.title,
        mimeType: created.mime_type,
        sha256: created.sha256,
        sizeBytes: Number(created.size_bytes),
        status: created.status,
        ...(created.note !== null ? { note: created.note } : {}),
        createdAt: new Date(Number(created.created_at)).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      })
    } finally {
      await knowledgeStore.cleanupStagedBlob(staged)
    }
  })

  router.get(API.knowledgeSpaces + '/:spaceId/submissions', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    try {
      await knowledgeStore.requireSpaceAccess(person, spaceId, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const status = ctx.url.searchParams.get('status') ?? undefined
    const access = await knowledgeStore.requireSpaceAccess(person, spaceId, 'maintain')
    const submissions = await knowledgeStore.listSubmissions({ spaceId, ...(status !== undefined ? { status } : {}), pathPrefixes: access.maintainPrefixes })
    sendJson(ctx.res, 200, { submissions })
  })

  router.post(API.knowledgeSubmissions + '/:id/review', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const submissionId = ctx.params['id'] ?? ''
    const existing = await knowledgeStore.getSubmission(submissionId)
    if (existing === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    try {
      await knowledgeStore.assertPathPermission(person, existing.space_id, existing.rel_path, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: submissionId, detail: { reason: 'review_forbidden' } })
      throw error
    }
    const body = await readJsonObject(ctx.req)
    const decision = body['decision'] === 'approve' ? 'approve' : body['decision'] === 'reject' ? 'reject' : undefined
    if (decision === undefined) throw new HttpError(400, 'invalid_review_decision', 'decision must be approve or reject')
    const reviewNote = typeof body['reviewNote'] === 'string' ? body['reviewNote'] : undefined
    const result = await knowledgeStore.reviewSubmission({
      submissionId,
      decision,
      ...(reviewNote !== undefined ? { reviewNote } : {}),
      reviewerId: person.id,
      expectedSpaceId: existing.space_id,
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: decision === 'approve' ? 'kb.submission.approved' : 'kb.submission.rejected',
      target: submissionId,
      detail: { spaceId: existing.space_id, relPath: existing.rel_path },
    })
    sendJson(ctx.res, 200, {
      id: result.submission.id,
      status: result.submission.status,
      ...(result.document !== undefined ? { document: formatDocAdmin(result.document) } : {}),
    })
  })

  router.get(API.knowledgeSubmissions + '/:id/preview', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!await knowledgeStore.canAccessSubmission(person, sub)) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: id, detail: { reason: 'submission_preview_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    ctx.res.setHeader('x-kb-rel-path', encodeURIComponent(sub.rel_path))
    ctx.res.setHeader('x-kb-size-bytes', String(Number(sub.size_bytes)))
    ctx.res.setHeader('x-kb-mime-type', sub.mime_type || 'application/octet-stream')
    await serveDocumentPreview(ctx, sub.sha256, sub.rel_path)
  })

  router.get(API.knowledgeSubmissions + '/:id/download', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!await knowledgeStore.canAccessSubmission(person, sub)) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: id, detail: { reason: 'submission_download_forbidden' } })
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    const fileName = sub.rel_path.split('/').at(-1) ?? sub.title
    ctx.res.setHeader('x-kb-rel-path', encodeURIComponent(sub.rel_path))
    ctx.res.setHeader('x-kb-size-bytes', String(Number(sub.size_bytes)))
    ctx.res.setHeader('x-kb-mime-type', sub.mime_type || 'application/octet-stream')
    await knowledgeStore.streamBlob(ctx.req, ctx.res, sub.sha256, {
      contentType: sub.mime_type || 'application/octet-stream',
      contentDisposition: formatRfc5987Attachment(fileName),
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })

  router.delete(API.knowledgeSubmissions + '/:id', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const id = ctx.params['id'] ?? ''
    const withdrawn = await knowledgeStore.withdrawSubmission(id, person.id)
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.submission.withdrawn',
      target: withdrawn.id,
      detail: { spaceId: withdrawn.space_id, relPath: withdrawn.rel_path },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  async function requireClientSpaceManager(person: User, spaceId: string): Promise<void> {
    const managed = await knowledgeStore.managedSpaceIds(person)
    if (!managed.has(spaceId)) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'space_manager_required' } })
      throw new HttpError(403, 'kb_forbidden', 'space manager permission required')
    }
  }

  router.post(API.knowledgeSpaces + '/:spaceId/folders', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const rawPath = typeof body['path'] === 'string' ? body['path'] : ''
    const cleanPath = normalizeFolderPrefix(rawPath)
    if (cleanPath === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, cleanPath, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const created = await knowledgeStore.createFolder(spaceId, cleanPath, person.id)
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.folder.created', target: truncateAuditTarget(spaceId), detail: { spaceId, path: created.path } })
    sendJson(ctx.res, created.created ? 201 : 200, created)
  })

  router.post(API.knowledgeSpaces + '/:spaceId/folders/rename', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const body = await readJsonObject(ctx.req)
    if (typeof body['fromPrefix'] !== 'string' || typeof body['toPrefix'] !== 'string') {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix are required')
    }
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : spaceId
    const crossSpace = targetSpaceId !== spaceId
    const fromPrefix = normalizeFolderPrefix(body['fromPrefix'])
    const toPrefix = normalizeFolderPrefix(body['toPrefix'])
    if (fromPrefix === '' || toPrefix === '') {
      throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix must be non-empty')
    }
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, fromPrefix, 'maintain')
      await knowledgeStore.assertPathPermission(person, targetSpaceId, toPrefix, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(crossSpace ? targetSpaceId : spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const result = await knowledgeStore.renameFolder(
      spaceId,
      fromPrefix,
      toPrefix,
      person.id,
      { ...(crossSpace ? { targetSpaceId } : {}), allowCrossSpaceProfileRewrite: false },
    )
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.folder.renamed', target: truncateAuditTarget(spaceId), detail: { spaceId, ...result } })
    if (result.updatedProfileIds.length > 0) {
      await store.audit({
        actorType: 'user',
        actorId: person.id,
        action: 'profile.knowledge_rewritten',
        target: truncateAuditTarget(spaceId),
        detail: { sourceSpaceId: spaceId, targetSpaceId: result.targetSpaceId, fromPrefix: result.fromPrefix, toPrefix: result.toPrefix, profileIds: result.updatedProfileIds },
      })
    }
    sendJson(ctx.res, 200, result)
  })

  router.delete(API.knowledgeSpaces + '/:spaceId/folders', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    const rawPath = ctx.url.searchParams.get('path') ?? ''
    const cleanPath = normalizeFolderPrefix(rawPath)
    if (cleanPath === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const recursive = ctx.url.searchParams.get('recursive') === '1' || ctx.url.searchParams.get('recursive') === 'true'
    try {
      await knowledgeStore.assertPathPermission(person, spaceId, cleanPath, 'maintain')
    } catch (error) {
      await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.access.denied', target: truncateAuditTarget(spaceId), detail: { reason: 'maintain_required' } })
      throw error
    }
    const result = await knowledgeStore.deleteFolder(spaceId, cleanPath, { recursive })
    await store.audit({ actorType: 'user', actorId: person.id, action: 'kb.folder.deleted', target: truncateAuditTarget(spaceId), detail: { spaceId, ...result, recursive } })
    sendJson(ctx.res, 200, result)
  })

  router.patch(API.knowledgeSpaces + '/:spaceId', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const body = await readJsonObject(ctx.req)
    const hasUpdate = body['name'] !== undefined
      || body['description'] !== undefined
      || body['syncPolicy'] !== undefined
      || body['allowContributions'] !== undefined
    if (!hasUpdate) {
      throw new HttpError(400, 'invalid_kb_update', 'at least one editable field is required')
    }
    const updated = await knowledgeStore.updateSpace(
      spaceId,
      {
        ...(body['name'] !== undefined ? { name: body['name'] } : {}),
        ...(body['description'] !== undefined ? { description: body['description'] } : {}),
        ...(body['syncPolicy'] !== undefined ? { syncPolicy: body['syncPolicy'] } : {}),
        ...(body['allowContributions'] !== undefined ? { allowContributions: body['allowContributions'] } : {}),
      },
      { requireActive: true },
    )
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.space.updated',
      target: truncateAuditTarget(spaceId),
      detail: {
        name: updated.name,
        syncPolicy: updated.sync_policy,
        allowContributions: Number(updated.allow_contributions) !== 0,
        source: 'client',
      },
    })
    const spaces = await knowledgeStore.resolveUserSpaces(person)
    const summary = spaces.find(s => s.id === spaceId)
    sendJson(ctx.res, 200, { space: summary })
  })

  router.post(API.knowledgeSpaces + '/:spaceId/archive', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const archived = await knowledgeStore.archiveSpace(spaceId, { requireActive: true })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.space.archived',
      target: truncateAuditTarget(spaceId),
      detail: { name: archived.name, source: 'client' },
    })
    const [tenant, createdCount] = await Promise.all([
      store.tenant(),
      knowledgeStore.countActiveSpacesCreatedBy(person.id),
    ])
    const creationPolicy = resolveKnowledgeCreationPolicy(person, tenant, createdCount)
    sendJson(ctx.res, 200, { ok: true, creationPolicy })
  })

  router.get(API.knowledgeSpaces + '/:spaceId/members', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const tenant = await store.tenant()
    const crossDeptAllowed = isClientGlobalKbAdmin(person, tenant) || tenant.kb_space_manager_cross_dept !== 0
    const members = await knowledgeStore.listSpaceMembers(spaceId, { actor: person, crossDeptAllowed })
    sendJson(ctx.res, 200, { members })
  })

  router.put(API.knowledgeSpaces + '/:spaceId/members', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true, { write: true })
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const body = await readJsonObject(ctx.req)
    if (!Array.isArray(body['members'])) {
      throw new HttpError(400, 'invalid_kb_permission', 'members must be an array')
    }
    if (body['members'].length > 500) {
      throw new HttpError(400, 'invalid_kb_permission', 'members cannot exceed 500 entries')
    }
    const rules: KbPermissionInput[] = body['members'].map((item) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new HttpError(400, 'invalid_kb_permission', 'each members entry must be an object')
      }
      const entry = item as Record<string, unknown>
      return {
        targetType: 'user',
        targetId: typeof entry['userId'] === 'string' ? entry['userId'] : '',
        permission: entry['permission'] as KbPermissionInput['permission'],
        pathPrefix: '',
      }
    })
    const tenant = await store.tenant()
    const crossDeptAllowed = isClientGlobalKbAdmin(person, tenant) || tenant.kb_space_manager_cross_dept !== 0
    const saved = await knowledgeStore.replacePermissions(spaceId, rules, person.id, undefined, {
      actor: person,
      isGlobalSecurityAdmin: false,
      allowCrossDept: crossDeptAllowed,
      source: 'client_space_members',
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.permissions.updated',
      target: truncateAuditTarget(spaceId),
      detail: { source: 'client_members', memberCount: rules.length, rules: saved.length },
    })
    const members = await knowledgeStore.listSpaceMembers(spaceId, { actor: person, crossDeptAllowed })
    sendJson(ctx.res, 200, { members })
  })

  router.get(API.knowledgeSpaces + '/:spaceId/folder-permissions', async (ctx) => {
    const { person, runId } = await authenticateKnowledgeToken(ctx, true)
    assertNotRunKnowledgeToken(runId)
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const permissions = await knowledgeStore.listFolderPermissions(spaceId)
    sendJson(ctx.res, 200, { permissions })
  })

  router.put(API.knowledgeSpaces + '/:spaceId/folder-permissions', async (ctx) => {
    const { person } = await authenticateKnowledgeToken(ctx, true, { write: true })
    const spaceId = ctx.params['spaceId'] ?? ''
    await requireClientSpaceManager(person, spaceId)
    const body = await readJsonObject(ctx.req)
    const rawPrefix = typeof body['pathPrefix'] === 'string' ? body['pathPrefix'] : ''
    const pathPrefix = normalizeFolderPrefix(rawPrefix)
    if (pathPrefix === '') throw new HttpError(400, 'invalid_kb_folder_path', 'pathPrefix is required')
    if (!Array.isArray(body['userIds']) || !body['userIds'].every(item => typeof item === 'string')) {
      throw new HttpError(400, 'invalid_kb_permission', 'userIds must be an array of user ids')
    }
    const rules: KbPermissionInput[] = body['userIds'].map(userId => ({
      targetType: 'user',
      targetId: userId,
      permission: 'maintain',
      pathPrefix,
    }))
    await knowledgeStore.replacePermissions(spaceId, rules, person.id, pathPrefix, {
      actor: person,
      isGlobalSecurityAdmin: true,
      source: 'client_folder',
    })
    await store.audit({
      actorType: 'user',
      actorId: person.id,
      action: 'kb.permissions.updated',
      target: truncateAuditTarget(spaceId),
      detail: { scopePathPrefix: pathPrefix, sharerCount: rules.length, source: 'client' },
    })
    const permissions = await knowledgeStore.listFolderPermissions(spaceId)
    sendJson(ctx.res, 200, { permissions })
  })

  // ---------- automation runner API (/v1/runner/* & /v1/artifacts/:id) ----------

  function assertRunnerProofHeadersPresent(ctx: Context): void {
    const runnerId = ctx.req.headers[RUNNER_ID_HEADER]
    const proof = ctx.req.headers[RUNNER_PROOF_HEADER]
    if (typeof runnerId !== 'string' || runnerId.trim() === '' || typeof proof !== 'string' || proof.trim() === '') {
      ctx.req.resume()
      throw new HttpError(401, 'unauthorized', 'runner identity and proof headers required')
    }
  }

  async function authenticateRunnerRequest(ctx: Context, bodyText = '') {
    const runnerId = ctx.req.headers[RUNNER_ID_HEADER]
    const proof = ctx.req.headers[RUNNER_PROOF_HEADER]
    const pathWithQuery = ctx.url.pathname + ctx.url.search
    return automationStore.authenticateRunnerProof(
      typeof runnerId === 'string' ? runnerId : undefined,
      typeof proof === 'string' ? proof : undefined,
      ctx.method,
      pathWithQuery,
      bodyText,
    )
  }

  router.post(API.runnerRegister, async (ctx) => {
    const body = await readJsonObject(ctx.req)
    const runner = await automationStore.registerRunner({
      token: str(body['token'], 'token'),
      name: str(body['name'], 'name'),
      publicKey: str(body['publicKey'], 'publicKey'),
      labels: body['labels'],
      ...(typeof body['maxConcurrency'] === 'number' ? { maxConcurrency: body['maxConcurrency'] } : {}),
      ...(typeof body['version'] === 'string' ? { version: body['version'] } : {}),
    })
    const keys = await store.publicKeys()
    sendJson(ctx.res, 201, {
      runnerId: runner.id,
      tenantId: runner.tenant_id,
      departmentId: runner.department_id,
      name: runner.name,
      labels: JSON.parse(runner.labels_json) as string[],
      maxConcurrency: runner.max_concurrency,
      serverUrl: config.publicUrl,
      organization: { id: store.tenantId, name: (await store.tenant()).name },
      keys,
    })
  })

  router.post(API.runnerPoll, async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 64_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText)
    let body: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(bodyText)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>
        }
      } catch {
        throw new HttpError(400, 'invalid_json')
      }
    }
    if (typeof body['version'] === 'string' && body['version'].trim() !== '') {
      await db.run('UPDATE runners SET version = $1 WHERE tenant_id = $2 AND id = $3', [body['version'].trim().slice(0, 64), store.tenantId, runner.id])
    }
    const availableSlots = typeof body['availableSlots'] === 'number' ? body['availableSlots'] : 1
    if (availableSlots < 1) {
      sendJson(ctx.res, 200, { run: null, pollIntervalMs: 3000 })
      return
    }
    const protocol = requestedProtocol(ctx.req.headers[PROTOCOL_HEADER], 17)
    const run = await automationStore.pollNextRun(runner, { skillBlobs: body['skillBlobs'] !== false, protocol })
    sendJson(ctx.res, 200, { run, pollIntervalMs: run === null ? 3000 : 100 })
  })

  // Managed isolated browser pool gateway (/v1/browser/*) — dual auth (device or leased runner).
  async function authenticateBrowserCaller(ctx: Context): Promise<{ caller: BrowserGatewayCaller; body: Record<string, unknown> }> {
    const runnerIdHeader = ctx.req.headers[RUNNER_ID_HEADER]
    const runnerProofHeader = ctx.req.headers[RUNNER_PROOF_HEADER]
    const isRunner = typeof runnerIdHeader === 'string' && runnerIdHeader.trim() !== ''
      && typeof runnerProofHeader === 'string' && runnerProofHeader.trim() !== ''

    const rankSecurityProfile = (tier: 'relaxed' | 'standard' | 'strict' | undefined): number => {
      if (tier === 'strict') return 3
      if (tier === 'standard') return 2
      if (tier === 'relaxed') return 1
      return 0
    }
    const strictestSecurityProfile = (
      a: 'relaxed' | 'standard' | 'strict' | undefined,
      b: 'relaxed' | 'standard' | 'strict' | undefined,
    ): 'relaxed' | 'standard' | 'strict' | undefined => (rankSecurityProfile(a) >= rankSecurityProfile(b) ? a : b)

    const computePolicyForPerson = async (
      person: User,
      securityProfileOverride?: 'relaxed' | 'standard' | 'strict',
    ) => {
      const [profiles, wsPolicy] = await Promise.all([
        store.profilesFor(person),
        composer.effectiveWorkspacePolicy(person),
      ])
      const merged = mergeProfiles(profiles.map((p) => p.spec))
      const secTier = strictestSecurityProfile(merged.securityProfile, securityProfileOverride)
      const effectiveSec = await securityStore.effectiveClientSecurity(person, secTier)
      const networkDenied = merged.tools?.denyCapabilities?.includes('network') === true
        || merged.tools?.deny?.includes('dsmatrix_browser_navigate') === true
      return {
        browserPoolEnabled: wsPolicy.browserPoolEnabled,
        networkDenied,
        networkEgressPolicy: effectiveSec.security.network?.egress,
      }
    }

    if (isRunner) {
      const bodyText = await readText(ctx.req, 2 * 1024 * 1024)
      const runner = await authenticateRunnerRequest(ctx, bodyText)
      const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER].trim() : ''
      if (leaseToken === '') throw new HttpError(401, 'missing_lease_token', 'active runner lease token is required')
      const runRow = await db.get<{
        id: string
        user_id: string
        runner_id: string | null
        lease_token: string | null
        lease_expires_at: number | null
        status: string
        cancelled: number
        security_profile: string
      }>(
        `SELECT id, user_id, runner_id, lease_token, lease_expires_at, status, cancelled, security_profile
         FROM task_runs
         WHERE tenant_id = $1 AND runner_id = $2 AND lease_token = $3
           AND status IN ('leased', 'running', 'awaiting_approval', 'awaiting_takeover')
         LIMIT 1`,
        [store.tenantId, runner.id, leaseToken],
      )
      if (
        runRow === undefined
        || Number(runRow.cancelled) === 1
        || runRow.lease_expires_at === null
        || Number(runRow.lease_expires_at) <= Date.now()
      ) {
        throw new HttpError(403, 'invalid_run_lease', 'active run lease is required for browser pool access')
      }
      const person = await store.user(runRow.user_id)
      if (person === undefined || person.status !== 'active') throw new HttpError(403, 'user_disabled')
      let body: Record<string, unknown> = {}
      if (bodyText.trim() !== '') {
        try {
          const parsed: unknown = JSON.parse(bodyText)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>
          }
        } catch {
          throw new HttpError(400, 'invalid_json')
        }
      }
      const secProfile = runRow.security_profile === 'relaxed' || runRow.security_profile === 'standard' || runRow.security_profile === 'strict'
        ? runRow.security_profile
        : undefined
      const effective = await computePolicyForPerson(person, secProfile)
      return {
        caller: {
          kind: 'runner',
          person,
          deviceId: null,
          runnerId: runner.id,
          runId: runRow.id,
          ownerKey: person.id,
          actorType: 'system',
          actorId: runner.id,
          browserPoolEnabled: effective.browserPoolEnabled,
          networkDenied: effective.networkDenied,
          ...(effective.networkEgressPolicy !== undefined ? { networkEgressPolicy: effective.networkEgressPolicy } : {}),
        },
        body,
      }
    }

    const { person, deviceId, body } = await device(ctx, { touchActivity: true, maxBodyBytes: 2 * 1024 * 1024 })
    const bodyObj = body !== null && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {}
    const effective = await computePolicyForPerson(person)
    return {
      caller: {
        kind: 'device',
        person,
        deviceId,
        runnerId: null,
        runId: null,
        ownerKey: person.id,
        actorType: 'device',
        actorId: person.id,
        browserPoolEnabled: effective.browserPoolEnabled,
        networkDenied: effective.networkDenied,
        ...(effective.networkEgressPolicy !== undefined ? { networkEgressPolicy: effective.networkEgressPolicy } : {}),
      },
      body: bodyObj,
    }
  }

  router.post(API.browserNavigate, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.navigate(caller, body))
  })
  router.post(API.browserInteract, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.interact(caller, body))
  })
  router.post(API.browserScreenshot, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.screenshot(caller, body))
  })
  router.post(API.browserClose, async (ctx) => {
    const { caller, body } = await authenticateBrowserCaller(ctx)
    sendJson(ctx.res, 200, await browserGateway.close(caller, body))
  })

  router.post(API.runnerRuns + '/:id/heartbeat', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 64_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText)
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    let body: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try { body = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    }
    const statusRaw = body['status']
    const status = statusRaw === 'running' || statusRaw === 'awaiting_approval' || statusRaw === 'awaiting_takeover' ? statusRaw : undefined
    const dshSessionId = typeof body['dshSessionId'] === 'string' && body['dshSessionId'].trim() !== '' ? body['dshSessionId'].trim() : undefined
    const out = await automationStore.heartbeatRun(ctx.params['id'] ?? '', runner.id, leaseToken, { status, dshSessionId })
    sendJson(ctx.res, 200, out)
  })

  router.post(API.runnerRuns + '/:id/events', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 4 * 1024 * 1024)
    const runner = await authenticateRunnerRequest(ctx, bodyText)
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    let body: { events?: unknown }
    try { body = JSON.parse(bodyText) as { events?: unknown } } catch { throw new HttpError(400, 'invalid_json') }
    if (!Array.isArray(body.events)) throw new HttpError(400, 'invalid_events', 'events must be an array')
    const out = await automationStore.ingestRunEvents(ctx.params['id'] ?? '', runner.id, leaseToken, body.events as RunnerEventInput[])
    sendJson(ctx.res, 200, out)
  })

  router.post(API.runnerRuns + '/:id/artifacts', async (ctx) => {
    const rejectStream = (err: HttpError): never => {
      ctx.req.resume()
      throw err
    }
    const runnerId = ctx.req.headers[RUNNER_ID_HEADER]
    const proof = ctx.req.headers[RUNNER_PROOF_HEADER]
    const rawBodySha = ctx.req.headers['x-dsmatrix-content-sha256']
    if (typeof rawBodySha !== 'string' || !/^[0-9a-f]{64}$/i.test(rawBodySha.trim())) {
      rejectStream(new HttpError(400, 'invalid_content_sha256', 'x-dsmatrix-content-sha256 header must be a 64-char hex SHA-256 digest'))
    }
    const expectedSha256 = (rawBodySha as string).trim().toLowerCase()
    const queryRelPath = ctx.url.searchParams.get('relPath')
    const headerRelPath = decodeKbHeader(ctx.req.headers['x-artifact-rel-path'])
    if (queryRelPath !== null && headerRelPath !== undefined && queryRelPath !== headerRelPath) {
      rejectStream(new HttpError(400, 'invalid_artifact_path', 'relPath query parameter and x-artifact-rel-path header must match'))
    }
    const relPath = queryRelPath ?? headerRelPath ?? ''
    let runner: Awaited<ReturnType<typeof automationStore.authenticateRunnerProof>>
    try {
      runner = await automationStore.authenticateRunnerProof(
        typeof runnerId === 'string' ? runnerId : undefined,
        typeof proof === 'string' ? proof : undefined,
        ctx.method,
        ctx.url.pathname + ctx.url.search,
        expectedSha256,
      )
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    const runId = ctx.params['id'] ?? ''
    let normalizedRelPath: string
    try {
      normalizedRelPath = await automationStore.verifyActiveLeaseForArtifact(runId, runner.id, leaseToken, relPath)
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const mimeType = typeof ctx.req.headers['content-type'] === 'string' ? ctx.req.headers['content-type'] : undefined
    const blob = await putArtifactBlobFromStream(db, store.tenantId, config.artifactsDir, ctx.req, expectedSha256)
    const artifact = await automationStore.attachRunArtifact(runId, runner.id, leaseToken, normalizedRelPath, blob, mimeType)
    sendJson(ctx.res, 201, {
      id: artifact.id,
      runId: artifact.run_id,
      relPath: artifact.rel_path,
      sha256: artifact.sha256,
      sizeBytes: Number(artifact.size_bytes),
      mimeType: artifact.mime_type,
      createdAt: Number(artifact.created_at),
    })
  })

  router.post(API.runnerRuns + '/:id/complete', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 256_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText)
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    let body: Record<string, unknown>
    try { body = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    const payload: RunnerCompleteRequest = {
      ...(typeof body['dshSessionId'] === 'string' ? { dshSessionId: body['dshSessionId'] } : {}),
      exitCode: typeof body['exitCode'] === 'number' && Number.isSafeInteger(body['exitCode']) ? body['exitCode'] : null,
      exitSignal: typeof body['exitSignal'] === 'string' ? body['exitSignal'] : null,
      timedOut: body['timedOut'] === true,
      cancelled: body['cancelled'] === true,
      ...(typeof body['finalReason'] === 'string' ? { finalReason: body['finalReason'] } : {}),
      ...(typeof body['errorSummary'] === 'string' ? { errorSummary: body['errorSummary'] } : {}),
      ...(typeof body['assistantReplyText'] === 'string' ? { assistantReplyText: body['assistantReplyText'] } : {}),
    }
    const out = await automationStore.completeRun(ctx.params['id'] ?? '', runner.id, leaseToken, payload)
    sendJson(ctx.res, 200, out)
  })

  // Headless runner lease-authenticated remote approval endpoints (/v1/runner/runs/:id/approvals/*).
  router.post(API.runnerRuns + '/:id/approvals/screenshot', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const expectedSha256 = typeof ctx.req.headers['x-dsmatrix-content-sha256'] === 'string'
      ? ctx.req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
      : ''
    if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) {
      ctx.req.resume()
      throw new HttpError(400, 'invalid_content_sha256', 'valid x-dsmatrix-content-sha256 header required')
    }
    let runnerId: string
    const runId = ctx.params['id'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    try {
      const runner = await authenticateRunnerRequest(ctx, expectedSha256)
      runnerId = runner.id
      await automationStore.verifyActiveLeaseForArtifact(runId, runnerId, leaseToken, 'screenshot.png')
    } catch (err) {
      ctx.req.resume()
      throw err
    }
    const rawBuf = await readBuffer(ctx.req, MAX_APPROVAL_SCREENSHOT_BYTES)
    if (rawBuf.byteLength < 8 || !rawBuf.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new HttpError(400, 'invalid_screenshot_format', 'approval screenshot must be a valid PNG image')
    }
    const actualSha256 = createHash('sha256').update(rawBuf).digest('hex')
    if (actualSha256 !== expectedSha256) {
      throw new HttpError(400, 'checksum_mismatch', 'screenshot sha256 mismatch')
    }
    const blob = await putArtifactBlobFromBuffer(db, store.tenantId, config.artifactsDir, rawBuf)
    await approvalStore.recordScreenshotUpload(blob.sha256, `runner:${runnerId}`, runId)
    sendJson(ctx.res, 201, { sha256: blob.sha256, sizeBytes: blob.sizeBytes })
  })

  router.post(API.runnerRuns + '/:id/approvals', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 64_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText)
    const runId = ctx.params['id'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    await automationStore.requireActiveLease(runId, runner.id, leaseToken)
    const run = await automationStore.getRun(runId)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    let rec: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try { rec = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    }
    const created = await approvalStore.createApproval(run.user_id, {
      runId,
      deviceId: run.device_id,
      runnerId: runner.id,
      kind: String(rec['kind'] ?? '') as ApprovalRequestKind,
      toolName: typeof rec['toolName'] === 'string' ? rec['toolName'] : null,
      reason: typeof rec['reason'] === 'string' ? rec['reason'] : '',
      payload: rec['payload'] !== null && typeof rec['payload'] === 'object' && !Array.isArray(rec['payload'])
        ? rec['payload'] as Record<string, unknown>
        : {},
      screenshotSha256: typeof rec['screenshotSha256'] === 'string' ? rec['screenshotSha256'] : null,
      ...(typeof rec['timeoutSeconds'] === 'number' ? { timeoutSeconds: rec['timeoutSeconds'] } : {}),
    }, Date.now(), {
      uploadedBy: `runner:${runner.id}`,
      requireActiveExecution: true,
      expectedRunnerId: runner.id,
      ...(leaseToken !== undefined ? { expectedLeaseToken: leaseToken } : {}),
    })
    await store.audit({
      actorType: 'system',
      actorId: runner.id,
      action: 'approval.requested',
      target: created.id,
      detail: { kind: created.kind, runId, runnerId: runner.id, toolName: created.toolName ?? '' },
    })
    void imOutbound.notifyApprovalCreated(created, run).catch(() => undefined)
    sendJson(ctx.res, 201, created)
  })

  router.get(API.runnerRuns + '/:id/approvals/:approvalId', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const runner = await authenticateRunnerRequest(ctx, '')
    const runId = ctx.params['id'] ?? ''
    const approvalId = ctx.params['approvalId'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    await automationStore.requireActiveLease(runId, runner.id, leaseToken)
    const row = await approvalStore.getApprovalRow(approvalId)
    if (row === undefined || row.run_id !== runId || row.runner_id !== runner.id) {
      throw new HttpError(404, 'approval_not_found')
    }
    const waitMs = parseBoundedInt(ctx.url.searchParams.get('waitMs'), 0, 0, 25_000)
    if (waitMs > 0 && row.status === 'pending') {
      const ac = new AbortController()
      const onClose = (): void => ac.abort()
      ctx.req.once('close', onClose)
      try {
        const waited = await approvalStore.waitForDecision(approvalId, waitMs, ac.signal)
        if (waited === undefined) throw new HttpError(404, 'approval_not_found')
        sendJson(ctx.res, 200, waited)
        return
      } finally {
        ctx.req.off('close', onClose)
      }
    }
    const hydrated = await approvalStore.getApproval(approvalId)
    if (hydrated === undefined) throw new HttpError(404, 'approval_not_found')
    sendJson(ctx.res, 200, hydrated)
  })

  router.post(API.runnerRuns + '/:id/approvals/:approvalId/decision', async (ctx) => {
    assertRunnerProofHeadersPresent(ctx)
    const bodyText = await readText(ctx.req, 16_000)
    const runner = await authenticateRunnerRequest(ctx, bodyText)
    const runId = ctx.params['id'] ?? ''
    const approvalId = ctx.params['approvalId'] ?? ''
    const leaseToken = typeof ctx.req.headers[RUNNER_LEASE_HEADER] === 'string' ? ctx.req.headers[RUNNER_LEASE_HEADER] : undefined
    await automationStore.requireActiveLease(runId, runner.id, leaseToken)
    const row = await approvalStore.getApprovalRow(approvalId)
    if (row === undefined || row.run_id !== runId || row.runner_id !== runner.id) {
      throw new HttpError(404, 'approval_not_found')
    }
    let rec: Record<string, unknown> = {}
    if (bodyText.trim() !== '') {
      try { rec = JSON.parse(bodyText) as Record<string, unknown> } catch { throw new HttpError(400, 'invalid_json') }
    }
    // Runners may only cancel their own in-flight approvals on abort/timeout.
    if (rec['action'] !== 'cancel') {
      throw new HttpError(403, 'forbidden', 'runners may only cancel pending approvals')
    }
    const decided = await approvalStore.decideApproval(approvalId, { userId: `runner:${runner.id}`, runnerId: runner.id }, {
      action: 'cancel',
      ...(typeof rec['note'] === 'string' ? { note: rec['note'] } : {}),
    })
    await store.audit({
      actorType: 'system',
      actorId: runner.id,
      action: 'approval.decided',
      target: approvalId,
      detail: { action: 'cancel', runId, runnerId: runner.id },
    })
    sendJson(ctx.res, 200, decided)
  })

  router.post(API.artifacts + '/:id/download-ticket', async (ctx) => {
    const { person } = await device(ctx, { touchActivity: true })
    if (person.role === 'secadmin') {
      throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
    }
    const id = ctx.params['id'] ?? ''
    const art = await db.get<{ id: string; run_id: string }>(
      'SELECT id, run_id FROM task_run_artifacts WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, id],
    )
    if (art === undefined) throw new HttpError(404, 'artifact_not_found')
    const run = await automationStore.getRun(art.run_id)
    const isOwnedSvcRun = run !== undefined && run.user_id !== person.id && run.triggered_by !== person.id
      ? await automationStore.isServiceAccountOwnedBy(run.user_id, person.id)
      : false
    if (run === undefined || (run.user_id !== person.id && run.triggered_by !== person.id && !isOwnedSvcRun)) {
      throw new HttpError(403, 'forbidden')
    }
    const issued = signArtifactDownloadTicket(art.id, person.id)
    const url = `${config.publicUrl.replace(/\/+$/u, '')}${API.artifacts}/${encodeURIComponent(art.id)}?ticket=${encodeURIComponent(issued.ticket)}`
    sendJson(ctx.res, 200, { ticket: issued.ticket, url, expiresAt: new Date(issued.expiresAt).toISOString() })
  })

  router.get(API.artifacts + '/:id', async (ctx) => {
    // Authenticate BEFORE querying task_run_artifacts; allow device proof, signed download ticket, console admin (non-secadmin), or owning web user.
    const id = ctx.params['id'] ?? ''
    let actorType: 'admin' | 'user' = 'admin'
    let actorId: string | undefined
    let checkMemberOwnerId: string | undefined
    const hasDeviceHeaders = bearer(ctx.req) !== undefined && typeof ctx.req.headers[DEVICE_ID_HEADER] === 'string'
    const ticketParam = ctx.url.searchParams.get('ticket') ?? ''
    const webCookie = cookies(ctx.req)[WEB_COOKIE]
    const consoleCookie = cookies(ctx.req)[CONSOLE_COOKIE]
    if (hasDeviceHeaders) {
      const { person } = await device(ctx)
      if (person.role === 'secadmin') {
        throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
      }
      actorType = 'user'
      actorId = person.id
      checkMemberOwnerId = person.id
    } else if (ticketParam !== '') {
      const verified = verifyArtifactDownloadTicket(ticketParam, id)
      if (verified === undefined) throw new HttpError(401, 'invalid_download_ticket')
      const ticketUser = await store.user(verified.userId)
      if (ticketUser === undefined || ticketUser.status !== 'active') throw new HttpError(401, 'unauthorized')
      if (ticketUser.role === 'secadmin') {
        throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
      }
      actorType = 'user'
      actorId = ticketUser.id
      checkMemberOwnerId = ticketUser.id
    } else {
      let authedAdmin = false
      if (consoleCookie !== undefined && consoleCookie !== '') {
        try {
          const me = await requireFullRead(ctx)
          if (me.role !== 'secadmin') {
            actorType = 'admin'
            actorId = me.id
            authedAdmin = true
          } else if (webCookie === undefined || webCookie === '') {
            throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
          }
        } catch (adminErr) {
          if (webCookie === undefined || webCookie === '') throw adminErr
        }
      }
      if (!authedAdmin && webCookie !== undefined && webCookie !== '') {
        const webCheck = await auth.authenticateWeb(webCookie, { touch: true })
        if (webCheck.status !== 'ok') throw new HttpError(401, webCheck.code)
        if (webCheck.person.role === 'secadmin') {
          throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
        }
        actorType = 'user'
        actorId = webCheck.person.id
        checkMemberOwnerId = webCheck.person.id
      } else if (!authedAdmin) {
        const me = await requireFullRead(ctx)
        if (me.role === 'secadmin') {
          throw new HttpError(403, 'kb_forbidden', 'security administrators cannot download task run artifact content')
        }
        actorType = 'admin'
        actorId = me.id
      }
    }
    const art = await db.get<{ id: string; run_id: string; rel_path: string; sha256: string; mime_type: string | null }>(
      'SELECT id, run_id, rel_path, sha256, mime_type FROM task_run_artifacts WHERE tenant_id = $1 AND id = $2',
      [store.tenantId, id],
    )
    if (art === undefined) throw new HttpError(404, 'artifact_not_found')
    const run = await automationStore.getRun(art.run_id)
    if (checkMemberOwnerId !== undefined) {
      const isOwnedSvcRun = run !== undefined && run.user_id !== checkMemberOwnerId && run.triggered_by !== checkMemberOwnerId
        ? await automationStore.isServiceAccountOwnedBy(run.user_id, checkMemberOwnerId)
        : false
      if (run === undefined || (run.user_id !== checkMemberOwnerId && run.triggered_by !== checkMemberOwnerId && !isOwnedSvcRun)) {
        throw new HttpError(403, 'forbidden')
      }
    } else if (actorType === 'admin') {
      const runOwner = run !== undefined ? await store.user(run.user_id) : undefined
      if (run === undefined || (runOwner?.account_kind !== 'service' && run.user_id !== actorId && run.triggered_by !== actorId)) {
        throw new HttpError(403, 'member_content_private', 'member task artifacts are private to the owning member')
      }
    }
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, art.sha256)
    if (opened === undefined) throw new HttpError(404, 'artifact_blob_not_found')
    await store.audit({
      actorType,
      actorId,
      action: 'artifact.downloaded',
      target: art.id,
      detail: { runId: art.run_id, relPath: art.rel_path, sizeBytes: opened.sizeBytes },
    })
    const fileName = art.rel_path.split('/').at(-1) ?? art.rel_path
    ctx.res.writeHead(200, {
      'content-type': art.mime_type ?? 'application/octet-stream',
      'content-length': String(opened.sizeBytes),
      'content-disposition': formatRfc5987Attachment(fileName),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': 'private, max-age=3600',
    })
    try {
      await pipeline(opened.stream, ctx.res)
    } catch (streamErr) {
      const code = typeof streamErr === 'object' && streamErr !== null && 'code' in streamErr ? streamErr.code : undefined
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'EPIPE' && code !== 'ECONNRESET') {
        throw streamErr
      }
    }
  })

  // ---------- admin automation API (/admin/api/{runners,runner-tokens,schedules,runs}/*) ----------

  router.get('/admin/api/runners', async (ctx) => {
    await requireFullRead(ctx)
    const now = Date.now()
    const [runners, tokens, depts, activeByRunner] = await Promise.all([
      automationStore.listRunners(),
      automationStore.listRunnerTokens(),
      store.departments(),
      automationStore.listActiveRunCountsByRunner(),
    ])
    const deptById = new Map(depts.map(d => [d.id, d.name]))
    const enrichedRunners = runners.map(r => ({
      ...r,
      labels: JSON.parse(r.labels_json) as string[],
      departmentName: r.department_id !== null ? deptById.get(r.department_id) ?? null : null,
      online: isRunnerOnline(r, now),
      activeRuns: activeByRunner.get(r.id) ?? 0,
    }))
    sendJson(ctx.res, 200, {
      publicUrl: config.publicUrl,
      onlineCount: enrichedRunners.filter((r) => r.online).length,
      onlineWindowMs: RUNNER_ONLINE_WINDOW_MS,
      runners: enrichedRunners,
      tokens: tokens.map(t => ({
        ...t,
        labels: JSON.parse(t.labels_json) as string[],
        departmentName: t.department_id !== null ? deptById.get(t.department_id) ?? null : null,
      })),
    })
  })

  router.post('/admin/api/runners/tokens', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const created = await automationStore.createRunnerToken({
      name: str(body['name'], 'name'),
      departmentId: typeof body['departmentId'] === 'string' && body['departmentId'].trim() !== '' ? body['departmentId'].trim() : null,
      labels: body['labels'],
      maxUses: typeof body['maxUses'] === 'number' ? body['maxUses'] : null,
      expiresAt: typeof body['expiresAt'] === 'number' ? body['expiresAt'] : null,
      createdBy: me.id,
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'runner.token_created', target: created.record.id, detail: { name: created.record.name, departmentId: created.record.department_id } })
    sendJson(ctx.res, 201, {
      token: created.token,
      record: {
        ...created.record,
        labels: JSON.parse(created.record.labels_json) as string[],
      },
    })
  })

  router.delete('/admin/api/runners/tokens/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    await automationStore.revokeRunnerToken(id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'runner.token_revoked', target: id })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.patch('/admin/api/runners/:id', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const body = await readJsonObject(ctx.req)
    const status = body['status']
    if (status !== 'active' && status !== 'disabled' && status !== 'revoked') throw new HttpError(400, 'invalid_status')
    if (status === 'revoked') {
      if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'security_role_required')
    } else if (!caps.canManageSystem) {
      throw new HttpError(403, 'system_role_required')
    }
    const updated = await automationStore.updateRunnerStatus(ctx.params['id'] ?? '', status, me.id)
    sendJson(ctx.res, 200, updated)
  })

  const formatAdminScheduleBase = (j: Awaited<ReturnType<typeof automationStore.listJobs>>[number]) => {
    const isPersonal = j.source_kind === 'personal_synced'
    const safeNextRunAt = j.next_run_at !== null && isSafeScheduleEpochMs(Number(j.next_run_at))
      ? Number(j.next_run_at)
      : null
    const safeLastRunAt = j.last_run_at !== null && isSafeScheduleEpochMs(Number(j.last_run_at))
      ? Number(j.last_run_at)
      : null
    return {
      ...j,
      next_run_at: safeNextRunAt,
      last_run_at: safeLastRunAt,
      prompt: isPersonal ? '' : j.prompt,
      promptPrivate: isPersonal,
      enabled: j.enabled === 1,
    }
  }

  const formatAdminRunBase = (
    r: NonNullable<Awaited<ReturnType<typeof automationStore.getRun>>>,
    subjectAccountKind: 'human' | 'service',
  ) => {
    const contentPrivate = subjectAccountKind !== 'service'
    return {
      id: r.id,
      tenant_id: r.tenant_id,
      job_id: r.job_id,
      trigger_kind: r.trigger_kind,
      triggered_by: r.triggered_by,
      user_id: r.user_id,
      runner_id: r.runner_id,
      device_id: r.device_id,
      target_workspace_id: r.target_workspace_id ?? null,
      parent_run_id: r.parent_run_id ?? null,
      handed_off_to_run_id: r.handed_off_to_run_id ?? null,
      parentRunId: r.parent_run_id ?? null,
      handedOffToRunId: r.handed_off_to_run_id ?? null,
      security_profile: r.security_profile,
      permission_mode: r.permission_mode ?? null,
      timeout_seconds: r.timeout_seconds ?? null,
      kb_preload_files: r.kb_preload_files,
      dsh_session_id: r.dsh_session_id,
      status: r.status,
      attempt: r.attempt,
      max_attempts: r.max_attempts,
      exit_code: r.exit_code,
      exit_signal: r.exit_signal,
      timed_out: r.timed_out,
      timedOut: r.timed_out === 1,
      cancelled: r.cancelled === 1,
      final_reason: r.final_reason,
      queued_at: r.queued_at,
      started_at: r.started_at,
      finished_at: r.finished_at,
      input_tokens: r.input_tokens,
      cache_read_tokens: r.cache_read_tokens,
      output_tokens: r.output_tokens,
      cost_micros: r.cost_micros,
      mcp_calls: r.mcp_calls,
      denial_count: r.denial_count,
      prompt: contentPrivate ? null : r.prompt,
      error_summary: contentPrivate ? null : r.error_summary,
      final_reply_text: contentPrivate ? null : (r.final_reply_text ?? null),
      subjectAccountKind,
      contentPrivate,
    }
  }

  let cachedOrchestratorHealth: {
    expiresAt: number
    value: { capabilities?: { driver?: 'docker' | 'kubernetes'; diskQuotaEnforced?: boolean } } | null
  } | undefined

  const getCachedOrchestratorHealth = async () => {
    if (orchestratorClient?.health === undefined) return null
    const now = Date.now()
    if (cachedOrchestratorHealth !== undefined && cachedOrchestratorHealth.expiresAt > now) {
      return cachedOrchestratorHealth.value
    }
    const value = await orchestratorClient.health()
    cachedOrchestratorHealth = { expiresAt: now + 15_000, value }
    return value
  }

  const resolveScheduleTargetDeviceOwnerMismatch = async (
    jobs: ReadonlyArray<Awaited<ReturnType<typeof automationStore.listJobs>>[number]>,
  ): Promise<Map<string, boolean>> => {
    const out = new Map<string, boolean>()
    const deviceIds = [...new Set(jobs.map((j) => j.target_device_id).filter((id): id is string => id !== null && id !== ''))]
    if (deviceIds.length === 0) return out
    const placeholders = deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')
    const devRows = await db.all<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM devices WHERE tenant_id = $1 AND id IN (${placeholders})`,
      [store.tenantId, ...deviceIds],
    )
    const devOwnerById = new Map(devRows.map((d) => [d.id, d.user_id]))
    for (const j of jobs) {
      if (j.target_device_id === null || j.target_device_id === '') {
        out.set(j.id, false)
      } else {
        const ownerId = devOwnerById.get(j.target_device_id)
        out.set(j.id, ownerId === undefined || ownerId !== j.owner_user_id)
      }
    }
    return out
  }

  router.get('/admin/api/schedules', async (ctx) => {
    await requireFullRead(ctx)
    const [jobs, spaces] = await Promise.all([
      automationStore.listJobs(),
      knowledgeStore.listSpacesAdmin(false),
    ])
    const ownerIds = [...new Set(jobs.map(j => j.owner_user_id))]
    const [owners, mismatchByJob] = await Promise.all([
      ownerIds.length > 0 ? store.usersByIds(ownerIds) : Promise.resolve([]),
      resolveScheduleTargetDeviceOwnerMismatch(jobs),
    ])
    const ownerById = new Map(owners.map(u => [u.id, u]))
    const spaceById = new Map(spaces.map(s => [s.id, s]))
    sendJson(ctx.res, 200, jobs.map(j => ({
      ...formatAdminScheduleBase(j),
      targetDeviceOwnerMismatch: mismatchByJob.get(j.id) ?? false,
      ownerName: ownerById.get(j.owner_user_id)?.name ?? j.owner_user_id,
      archiveKbSpaceName: j.archive_kb_space_id !== null ? spaceById.get(j.archive_kb_space_id)?.name ?? null : null,
      runnerLabels: JSON.parse(j.runner_labels_json) as string[],
      allowedModels: j.allowed_models_json !== null ? JSON.parse(j.allowed_models_json) as string[] : null,
      allowedMcpIds: JSON.parse(j.allowed_mcp_ids_json) as string[],
      allowedSkillIds: j.allowed_skill_ids_json !== null ? JSON.parse(j.allowed_skill_ids_json) as string[] : null,
      allowedKbSpaceIds: JSON.parse(j.allowed_kb_space_ids_json) as string[],
      kbPreloadFiles: j.kb_preload_files === 1,
    })))
  })

  router.post('/admin/api/schedules', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const saved = await automationStore.saveJob(undefined, body, me.id, me.person, (owner, allowedMcps) => assertServiceAccountEmailHeadersCompatible(owner, allowedMcps))
    const mismatchByJob = await resolveScheduleTargetDeviceOwnerMismatch([saved])
    sendJson(ctx.res, 201, {
      ...formatAdminScheduleBase(saved),
      targetDeviceOwnerMismatch: mismatchByJob.get(saved.id) ?? false,
    })
  })

  router.put('/admin/api/schedules/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const saved = await automationStore.saveJob(ctx.params['id'] ?? '', body, me.id, me.person, (owner, allowedMcps) => assertServiceAccountEmailHeadersCompatible(owner, allowedMcps))
    const mismatchByJob = await resolveScheduleTargetDeviceOwnerMismatch([saved])
    sendJson(ctx.res, 200, {
      ...formatAdminScheduleBase(saved),
      targetDeviceOwnerMismatch: mismatchByJob.get(saved.id) ?? false,
    })
  })

  router.delete('/admin/api/schedules/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    await automationStore.deleteJob(ctx.params['id'] ?? '', me.id)
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/schedules/preview', async (ctx) => {
    await requireFullRead(ctx)
    const body = await readJsonObject(ctx.req)
    const scheduleKindRaw = typeof body['scheduleKind'] === 'string' ? body['scheduleKind'].trim() : 'cron'
    const scheduleExpr = typeof body['scheduleExpr'] === 'string' ? body['scheduleExpr'].trim() : ''
    const timeZone = typeof body['timeZone'] === 'string' && body['timeZone'].trim() !== '' ? body['timeZone'].trim() : 'Asia/Shanghai'
    const ownerUserId = typeof body['ownerUserId'] === 'string' && body['ownerUserId'].trim() !== '' ? body['ownerUserId'].trim() : null
    const runnerLabels = Array.isArray(body['runnerLabels'])
      ? body['runnerLabels'].filter((v): v is string => typeof v === 'string').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : []
    const archiveKbSpaceId = typeof body['archiveKbSpaceId'] === 'string' && body['archiveKbSpaceId'].trim() !== '' ? body['archiveKbSpaceId'].trim() : null
    const archiveKbPrefix = typeof body['archiveKbPrefix'] === 'string' && body['archiveKbPrefix'].trim() !== '' ? body['archiveKbPrefix'].trim() : null

    let valid = false
    let error: string | undefined
    let nextRuns: number[] = []
    let noFutureRunReason: string | undefined
    if ((SCHEDULE_KINDS as readonly string[]).includes(scheduleKindRaw) && scheduleExpr !== '') {
      try {
        const preview = previewScheduleRunsDetailed(scheduleKindRaw as ScheduleKind, scheduleExpr, timeZone, 3)
        nextRuns = preview.runs
        noFutureRunReason = preview.noFutureRunReason
        valid = true
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
    } else if (scheduleExpr !== '') {
      error = 'invalid_schedule_kind'
    }

    let dispatch = undefined
    let archivePermissionOk: boolean | undefined
    if (ownerUserId !== null) {
      const owner = await store.user(ownerUserId)
      if (owner !== undefined) {
        dispatch = await automationStore.diagnoseRunnerDispatch({
          ownerDeptId: owner.department_id,
          ownerStatus: owner.status,
          requiredLabels: runnerLabels,
        })
        if (archiveKbSpaceId !== null) {
          archivePermissionOk = await automationStore.checkArchiveMaintainPermission(owner, archiveKbSpaceId, archiveKbPrefix)
        }
      }
    }

    sendJson(ctx.res, 200, {
      valid,
      ...(error !== undefined ? { error } : {}),
      nextRuns,
      ...(noFutureRunReason !== undefined ? { noFutureRunReason } : {}),
      ...(dispatch !== undefined ? { dispatch } : {}),
      ...(archivePermissionOk !== undefined ? { archivePermissionOk } : {}),
    })
  })

  router.post('/admin/api/schedules/:id/trigger', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const job = await automationStore.getJob(ctx.params['id'] ?? '')
    if (job === undefined) throw new HttpError(404, 'schedule_not_found')
    if (job.source_kind === 'personal_synced') {
      throw new HttpError(400, 'personal_schedule_not_triggerable', 'personal_synced schedules run on the member device and cannot be manually triggered from the console')
    }
    const owner = await store.user(job.owner_user_id)
    if (owner === undefined || owner.status !== 'active') {
      throw new HttpError(400, 'service_account_disabled', 'owner account is disabled or missing')
    }
    const run = await automationStore.enqueueRunForJob(job, 'manual', me.id)
    const diagByRun = await automationStore.diagnoseQueuedRuns([run])
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'run.triggered', target: run.id, detail: { jobId: job.id } })
    sendJson(ctx.res, 201, {
      ...formatAdminRunBase(run, owner.account_kind === 'service' ? 'service' : 'human'),
      queueDiagnostic: diagByRun.get(run.id) ?? null,
    })
  })

  router.post('/admin/api/schedules/:id/disable-personal', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (!caps.canManageSystem && !caps.canManageSecurity) {
      throw new HttpError(403, 'forbidden')
    }
    const updated = await automationStore.requestDisablePersonalSchedule(ctx.params['id'] ?? '', me.id)
    sendJson(ctx.res, 200, formatAdminScheduleBase(updated))
  })

  router.get('/admin/api/workspaces', async (ctx) => {
    await requireFullRead(ctx)
    const rawStatus = ctx.url.searchParams.get('status') ?? undefined
    const status = rawStatus === 'starting' || rawStatus === 'running' || rawStatus === 'sleeping' || rawStatus === 'error'
      ? rawStatus as WebWorkspaceStatus
      : undefined
    const userId = ctx.url.searchParams.get('userId')?.trim() || undefined
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 500)
    const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 100_000)
    const [workspaces, orchestratorHealth, counts] = await Promise.all([
      webWorkspaceStore.listWorkspaces({
        ...(status !== undefined ? { status } : {}),
        ...(userId !== undefined ? { userId } : {}),
        limit,
        offset,
      }),
      getCachedOrchestratorHealth(),
      webWorkspaceStore.countActiveWorkspacesByKind(),
    ])
    sendJson(ctx.res, 200, {
      publicUrl: config.publicUrl,
      workspaces,
      orchestratorConfigured: orchestratorClient !== undefined,
      virtualDesktopConfigured: config.orchestrator?.virtualDesktopImage !== undefined,
      browserPoolConfigured: browserGateway.isConfigured(),
      orchestratorDriver: orchestratorHealth?.capabilities?.driver ?? null,
      diskQuotaEnforced: orchestratorHealth?.capabilities?.diskQuotaEnforced ?? null,
      vdIdleDemoteMinutes: config.orchestrator?.vdIdleDemoteMinutes ?? DEFAULT_VD_IDLE_DEMOTE_MINUTES,
      tierSummary: {
        webActive: counts.webActive,
        virtualDesktopActive: counts.virtualDesktopActive,
        virtualDesktopMaxActive: config.orchestrator?.virtualDesktopMaxActive ?? 5,
        totalActive: counts.totalActive,
        totalMaxActive: config.orchestrator?.maxActivePerTenant ?? DEFAULT_WEB_MAX_ACTIVE_PER_TENANT,
      },
    })
  })

  router.post('/admin/api/workspaces', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const userId = typeof body['userId'] === 'string' ? body['userId'].trim() : ''
    const kindRaw: WebWorkspaceKind = body['workspaceKind'] === 'virtual_desktop' ? 'virtual_desktop' : 'web'
    if (userId === '') throw new HttpError(400, 'invalid_user_id')
    const targetUser = await store.user(userId)
    if (targetUser === undefined || targetUser.status !== 'active' || targetUser.account_kind !== 'human') {
      throw new HttpError(400, 'workspace_owner_inactive', 'workspace must bind to an active human member')
    }
    if (kindRaw === 'virtual_desktop' && config.orchestrator !== undefined && config.orchestrator.virtualDesktopImage === undefined) {
      throw new HttpError(400, 'virtual_desktop_image_not_configured', 'DSMATRIX_VIRTUAL_DESKTOP_IMAGE is not configured')
    }
    const tierSpec = resolveWorkspaceTierSpec(config, kindRaw)
    const existing = await webWorkspaceStore.getWorkspaceByUser(userId)
    let ws = existing
    if (ws === undefined) {
      ws = await webWorkspaceStore.getOrCreateWorkspace(userId, {
        diskQuotaBytes: tierSpec.diskQuotaBytes,
        memoryLimitBytes: tierSpec.memoryLimitBytes,
        workspaceKind: kindRaw,
      })
    } else if (ws.workspace_kind !== kindRaw) {
      if (ws.status === 'running' || ws.status === 'starting') {
        await webProxy.sleepWorkspace(ws)
      }
      ws = (await webWorkspaceStore.updateWorkspace(ws.id, {
        workspaceKind: kindRaw,
        memoryLimitBytes: tierSpec.memoryLimitBytes,
        lastGuiActiveAt: null,
        vncInternalEndpoint: null,
      })) ?? ws
    }
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'workspace.configured',
      target: ws.id,
      detail: { userId, workspaceKind: kindRaw },
    })
    sendJson(ctx.res, existing === undefined ? 201 : 200, webWorkspaceStore.formatWorkspace(ws, { name: targetUser.name, email: targetUser.email }))
  })

  router.patch('/admin/api/workspaces/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const body = await readJsonObject(ctx.req)
    const hasKind = body['workspaceKind'] !== undefined
    const hasLock = body['kindLockedByAdmin'] !== undefined
    if (!hasKind && !hasLock) {
      throw new HttpError(400, 'invalid_workspace_patch', 'workspaceKind or kindLockedByAdmin is required')
    }
    let nextKind: WebWorkspaceKind | undefined
    if (hasKind) {
      if (body['workspaceKind'] !== 'web' && body['workspaceKind'] !== 'virtual_desktop') {
        throw new HttpError(400, 'invalid_workspace_kind', 'workspaceKind must be web or virtual_desktop')
      }
      nextKind = body['workspaceKind']
      if (nextKind === 'virtual_desktop' && config.orchestrator !== undefined && config.orchestrator.virtualDesktopImage === undefined) {
        throw new HttpError(400, 'virtual_desktop_image_not_configured', 'DSMATRIX_VIRTUAL_DESKTOP_IMAGE is not configured')
      }
    }
    let nextLock: boolean | undefined
    if (hasLock) {
      if (typeof body['kindLockedByAdmin'] !== 'boolean') {
        throw new HttpError(400, 'invalid_workspace_lock', 'kindLockedByAdmin must be a boolean')
      }
      nextLock = body['kindLockedByAdmin']
    }
    const applyPatch = async (): Promise<WebWorkspaceRow> => webProxy.runSerializedForWorkspace(ws.id, async () => {
      const latest = await webWorkspaceStore.getWorkspace(ws.id)
      if (latest === undefined) throw new HttpError(404, 'workspace_not_found')
      if (latest.pending_workspace_kind !== null && (nextLock === true || nextKind !== undefined)) {
        await cancelPendingEscalationForWorkspace(latest.id, 'Cancelled by administrator workspace tier update')
      }
      if (nextKind !== undefined && latest.workspace_kind !== nextKind && latest.status !== 'sleeping') {
        await webProxy.sleepWorkspaceWithinLock(latest)
      }
      const patch: Parameters<WebWorkspaceStore['updateWorkspace']>[1] = {
        ...(nextKind !== undefined
          ? {
              workspaceKind: nextKind,
              memoryLimitBytes: resolveWorkspaceTierSpec(config, nextKind).memoryLimitBytes,
              lastGuiActiveAt: null,
              vncInternalEndpoint: null,
            }
          : {}),
        ...(nextLock !== undefined ? { kindLockedByAdmin: nextLock } : {}),
      }
      return (await webWorkspaceStore.updateWorkspace(latest.id, patch)) ?? latest
    })
    let updated!: WebWorkspaceRow
    if (db.withBlockingLock !== undefined) {
      await db.withBlockingLock(leaderLockId(store.tenantId, `workspace-escalate:${ws.id}`), async () => {
        updated = await applyPatch()
      })
    } else {
      const pendingEsc = inFlightEscalations.get(ws.id)
      if (pendingEsc !== undefined) await pendingEsc.catch(() => undefined)
      updated = await applyPatch()
    }
    if (nextKind !== undefined) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'workspace.configured',
        target: ws.id,
        detail: { userId: ws.user_id, workspaceKind: nextKind },
      })
    }
    if (nextLock !== undefined) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'workspace.lock_updated',
        target: ws.id,
        detail: { userId: ws.user_id, kindLockedByAdmin: nextLock },
      })
      void revisionNotifier.notify('workspace_lock_updated')
    }
    sendJson(ctx.res, 200, webWorkspaceStore.formatWorkspace(updated))
  })

  router.post('/admin/api/workspaces/:id/wake', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    if (orchestratorClient === undefined) throw new HttpError(503, 'orchestrator_not_configured')
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const owner = await store.user(ws.user_id)
    if (owner === undefined || owner.status !== 'active' || owner.account_kind !== 'human') {
      throw new HttpError(400, 'workspace_owner_inactive')
    }
    const updated = await webProxy.ensureWorkspaceRunning(ws, { forceVerify: true })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'workspace.woken', target: ws.id, detail: { userId: ws.user_id } })
    sendJson(ctx.res, 200, updated !== undefined ? webWorkspaceStore.formatWorkspace(updated) : webWorkspaceStore.formatWorkspace(ws))
  })

  router.post('/admin/api/workspaces/:id/sleep', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (!caps.canManageSystem && !caps.canManageSecurity) {
      throw new HttpError(403, 'forbidden')
    }
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    if (ws.pending_workspace_kind !== null) {
      await cancelPendingEscalationForWorkspace(ws.id, 'Cancelled by administrator workspace sleep')
    }
    const updated = await webProxy.sleepWorkspace(ws)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'workspace.slept', target: ws.id, detail: { userId: ws.user_id } })
    sendJson(ctx.res, 200, updated !== undefined ? webWorkspaceStore.formatWorkspace(updated) : webWorkspaceStore.formatWorkspace(ws))
  })

  router.delete('/admin/api/workspaces/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const ws = await webWorkspaceStore.getWorkspace(ctx.params['id'] ?? '')
    if (ws === undefined) throw new HttpError(404, 'workspace_not_found')
    const removeVolume = ctx.url.searchParams.get('removeVolume') !== '0'
    await deleteWorkspaceCompletely(ws, {
      removeVolume,
      reason: 'workspace_removed',
      actorType: 'admin',
      actorId: me.id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/runs', async (ctx) => {
    await requireFullRead(ctx)
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const rawCursor = ctx.url.searchParams.get('cursor')
    const cursor = decodeTsIdCursor(rawCursor)
    const paginated = ctx.url.searchParams.get('paginated') === '1' || (rawCursor !== null && rawCursor.trim() !== '')
    const rawRuns = await automationStore.listRuns({
      status: ctx.url.searchParams.get('status') ?? undefined,
      jobId: ctx.url.searchParams.get('jobId') ?? undefined,
      userId: ctx.url.searchParams.get('userId') ?? undefined,
      runnerId: ctx.url.searchParams.get('runnerId') ?? undefined,
      deniedOnly: ctx.url.searchParams.get('deniedOnly') === '1',
      ...(cursor !== undefined ? { cursor: { queuedAt: cursor.ts, id: cursor.id } } : {}),
      limit: limit + 1,
    })
    const hasMore = rawRuns.length > limit
    const runs = rawRuns.slice(0, limit)
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined
    const nextCursor = hasMore && last !== undefined
      ? encodeTsIdCursor(Number(last.queued_at), last.id)
      : null
    const deviceIds = [...new Set(runs.map((r) => r.device_id).filter((v): v is string => v !== null))]
    const [jobs, runners, accounts, deviceRows, queueDiagByRun] = await Promise.all([
      automationStore.listJobs(),
      automationStore.listRunners(),
      store.usersByIds([...new Set(runs.map(r => r.user_id))]),
      deviceIds.length > 0
        ? db.all<{ id: string; hostname: string | null }>(
            `SELECT id, hostname FROM devices WHERE tenant_id = $1 AND id IN (${deviceIds.map((_, i) => '$' + String(i + 2)).join(', ')})`,
            [store.tenantId, ...deviceIds],
          )
        : Promise.resolve([]),
      automationStore.diagnoseQueuedRuns(runs),
    ])
    const jobById = new Map(jobs.map(j => [j.id, j.name]))
    const runnerById = new Map(runners.map(r => [r.id, r.name]))
    const userById = new Map(accounts.map(u => [u.id, u.name]))
    const accountKindById = new Map(accounts.map(u => [u.id, u.account_kind === 'service' ? 'service' as const : 'human' as const]))
    const deviceById = new Map(deviceRows.map(d => [d.id, d.hostname ?? d.id]))
    const mapped = runs.map(r => {
      const subjectAccountKind = accountKindById.get(r.user_id) ?? 'human'
      return {
        ...formatAdminRunBase(r, subjectAccountKind),
        jobName: r.job_id !== null ? jobById.get(r.job_id) ?? r.job_id : null,
        runnerName: r.runner_id !== null ? runnerById.get(r.runner_id) ?? r.runner_id : null,
        deviceName: r.device_id !== null ? deviceById.get(r.device_id) ?? r.device_id : null,
        userName: userById.get(r.user_id) ?? r.user_id,
        kbPreloadFiles: r.kb_preload_files === 1,
        queueDiagnostic: queueDiagByRun.get(r.id) ?? null,
      }
    })
    ctx.res.setHeader('x-has-more', hasMore ? '1' : '0')
    if (nextCursor !== null) ctx.res.setHeader('x-next-cursor', nextCursor)
    if (paginated) {
      sendJson(ctx.res, 200, { runs: mapped, hasMore, nextCursor })
      return
    }
    sendJson(ctx.res, 200, mapped)
  })

  router.get('/admin/api/runs/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(id)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
    const channel = ctx.url.searchParams.get('channel') ?? undefined
    const eventOrder: 'asc' | 'desc' = (ctx.url.searchParams.get('eventOrder') ?? ctx.url.searchParams.get('order')) === 'desc' ? 'desc' : 'asc'
    const eventLimit = parseBoundedInt(
      ctx.url.searchParams.get('eventLimit') ?? ctx.url.searchParams.get('limit'),
      200,
      1,
      500,
    )
    const eventCursor = decodeRunEventCursor(ctx.url.searchParams.get('eventCursor'))
    const includePayload = ctx.url.searchParams.get('includePayload') === '1'
    const [user, job, runner, devRow, queueDiagByRun] = await Promise.all([
      store.user(run.user_id),
      run.job_id !== null ? automationStore.getJob(run.job_id) : Promise.resolve(undefined),
      run.runner_id !== null ? automationStore.getRunner(run.runner_id) : Promise.resolve(undefined),
      run.device_id !== null
        ? db.get<{ hostname: string | null }>('SELECT hostname FROM devices WHERE tenant_id = $1 AND id = $2', [store.tenantId, run.device_id])
        : Promise.resolve(undefined),
      automationStore.diagnoseQueuedRuns([run]),
    ])
    const queueDiagnostic = queueDiagByRun.get(run.id) ?? null
    const subjectAccountKind: 'human' | 'service' = user?.account_kind === 'service' ? 'service' : 'human'
    const isPrivateMemberRun = subjectAccountKind !== 'service'
    const liveUsagePromise = shouldFetchLiveRunUsage(run)
      ? automationStore.summarizeRunUsage(run.id)
      : Promise.resolve(undefined)
    if (isPrivateMemberRun) {
      const [artifactCountRow, rawApprovals, liveUsage] = await Promise.all([
        db.get<{ n: number }>('SELECT COUNT(*) AS n FROM task_run_artifacts WHERE tenant_id = $1 AND run_id = $2', [store.tenantId, id]),
        approvalStore.listApprovals({ runId: id, adminScopeForUserId: me.id, limit: 50 }),
        liveUsagePromise,
      ])
      const approvals = await approvalStore.attachActorCapabilities(rawApprovals, actor)
      sendJson(ctx.res, 200, {
        run: {
          ...overlayLiveRunUsage(formatAdminRunBase(run, subjectAccountKind), liveUsage),
          userName: user?.name ?? run.user_id,
          jobName: job?.name ?? null,
          runnerName: runner?.name ?? null,
          deviceName: run.device_id !== null ? (devRow?.hostname ?? run.device_id) : null,
          queueDiagnostic,
        },
        events: [],
        eventsMeta: {
          totalCount: 0,
          returnedCount: 0,
          truncatedCount: 0,
          hasMore: false,
          nextCursor: null,
          order: eventOrder,
          truncatedByBytes: false,
        },
        artifacts: [],
        artifactCount: Number(artifactCountRow?.n ?? 0),
        approvals,
      })
      return
    }
    const [rawEvents, totalEventCount, artifacts, rawApprovals, liveUsage] = await Promise.all([
      automationStore.listRunEvents(id, {
        ...(channel !== undefined ? { channel } : {}),
        order: eventOrder,
        ...(eventCursor !== undefined ? { cursor: eventCursor } : {}),
        limit: eventLimit + 1,
      }),
      automationStore.countRunEvents(id, channel),
      automationStore.listRunArtifacts(id),
      approvalStore.listApprovals({ runId: id, adminScopeForUserId: me.id, limit: 50 }),
      liveUsagePromise,
    ])
    const { events, eventsMeta } = projectRunEventsPage(rawEvents, {
      limit: eventLimit,
      totalCount: totalEventCount,
      order: eventOrder,
      maxBytes: DEFAULT_RUN_DETAIL_EVENTS_MAX_BYTES,
      inlinePayloadMaxBytes: DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
      includePayload,
    })
    const approvals = await approvalStore.attachActorCapabilities(rawApprovals, actor)
    sendJson(ctx.res, 200, {
      run: {
        ...overlayLiveRunUsage(formatAdminRunBase(run, subjectAccountKind), liveUsage),
        userName: user?.name ?? run.user_id,
        jobName: job?.name ?? null,
        runnerName: runner?.name ?? null,
        deviceName: run.device_id !== null ? (devRow?.hostname ?? run.device_id) : null,
        queueDiagnostic,
      },
      events,
      eventsMeta,
      artifacts: artifacts.map(a => ({
        ...a,
        sizeBytes: Number(a.size_bytes),
        downloadUrl: API.artifacts + '/' + encodeURIComponent(a.id),
      })),
      artifactCount: artifacts.length,
      approvals,
    })
  })

  router.get('/admin/api/runs/:id/events', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const run = await automationStore.getRun(id)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const user = await store.user(run.user_id)
    const subjectAccountKind: 'human' | 'service' = user?.account_kind === 'service' ? 'service' : 'human'
    const order: 'asc' | 'desc' = ctx.url.searchParams.get('order') === 'desc' ? 'desc' : 'asc'
    if (subjectAccountKind !== 'service') {
      sendJson(ctx.res, 200, {
        events: [],
        eventsMeta: {
          totalCount: 0,
          returnedCount: 0,
          truncatedCount: 0,
          hasMore: false,
          nextCursor: null,
          order,
          truncatedByBytes: false,
        },
      })
      return
    }
    const channel = ctx.url.searchParams.get('channel') ?? undefined
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 200, 1, 500)
    const cursor = decodeRunEventCursor(ctx.url.searchParams.get('cursor'))
    const includePayload = ctx.url.searchParams.get('includePayload') === '1'
    const [rawEvents, totalEventCount] = await Promise.all([
      automationStore.listRunEvents(id, {
        ...(channel !== undefined ? { channel } : {}),
        order,
        ...(cursor !== undefined ? { cursor } : {}),
        limit: limit + 1,
      }),
      automationStore.countRunEvents(id, channel),
    ])
    const page = projectRunEventsPage(rawEvents, {
      limit,
      totalCount: totalEventCount,
      order,
      maxBytes: DEFAULT_RUN_EVENTS_PAGE_MAX_BYTES,
      inlinePayloadMaxBytes: DEFAULT_INLINE_EVENT_PAYLOAD_MAX_BYTES,
      includePayload,
    })
    sendJson(ctx.res, 200, page)
  })

  router.get('/admin/api/runs/:id/events/:eventId', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const eventId = ctx.params['eventId'] ?? ''
    const run = await automationStore.getRun(id)
    if (run === undefined) throw new HttpError(404, 'run_not_found')
    const user = await store.user(run.user_id)
    const subjectAccountKind: 'human' | 'service' = user?.account_kind === 'service' ? 'service' : 'human'
    if (subjectAccountKind !== 'service') {
      throw new HttpError(403, 'member_content_private', 'member task events are private to the owning member')
    }
    const row = await automationStore.getRunEventById(id, eventId)
    if (row === undefined) throw new HttpError(404, 'event_not_found')
    sendJson(ctx.res, 200, { event: projectRunEvent(row, { includePayload: true }) })
  })

  router.post('/admin/api/runs/:id/cancel', async (ctx) => {
    const { me, caps } = await adminWithCaps(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'security_role_required')
    const body = await readJsonObject(ctx.req).catch(() => ({} as Record<string, unknown>))
    const reason = typeof body['reason'] === 'string' && body['reason'].trim() !== '' ? body['reason'].trim().slice(0, 200) : 'admin_cancelled'
    const cancelled = await automationStore.cancelRun(ctx.params['id'] ?? '', me.id, reason)
    const owner = await store.user(cancelled.user_id)
    const subjectAccountKind: 'human' | 'service' = owner?.account_kind === 'service' ? 'service' : 'human'
    sendJson(ctx.res, 200, formatAdminRunBase(cancelled, subjectAccountKind))
  })

  // Phase 3 Admin Approvals & IM Channel Bindings APIs.
  router.get('/admin/api/approvals', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const rawStatus = ctx.url.searchParams.get('status') ?? undefined
    const status = rawStatus !== undefined && (APPROVAL_REQUEST_STATUSES as readonly string[]).includes(rawStatus)
      ? rawStatus as ApprovalRequestStatus
      : undefined
    const rawKind = ctx.url.searchParams.get('kind') ?? undefined
    const kind = rawKind !== undefined && (APPROVAL_REQUEST_KINDS as readonly string[]).includes(rawKind)
      ? rawKind as ApprovalRequestKind
      : undefined
    const rawSort = ctx.url.searchParams.get('sort')
    const sort: 'expires_asc' | 'created_desc' = rawSort === 'expires_asc' || rawSort === 'created_desc'
      ? rawSort
      : (status === 'pending' ? 'expires_asc' : 'created_desc')
    const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 200)
    const cursor = decodeTsIdCursor(ctx.url.searchParams.get('cursor'))
    const rawApprovals = await approvalStore.listApprovals({
      adminScopeForUserId: me.id,
      ...(status !== undefined ? { status } : {}),
      ...(kind !== undefined ? { kind } : {}),
      sort,
      ...(cursor !== undefined ? { cursor } : {}),
      limit: limit + 1,
    })
    const hasMore = rawApprovals.length > limit
    const pageRows = rawApprovals.slice(0, limit)
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
    const approvals = await approvalStore.attachActorCapabilities(pageRows, actor)
    const last = approvals.length > 0 ? approvals[approvals.length - 1] : undefined
    const nextCursor = hasMore && last !== undefined
      ? encodeTsIdCursor(
          sort === 'expires_asc' ? Date.parse(last.expiresAt) : Date.parse(last.createdAt),
          last.id,
        )
      : null
    sendJson(ctx.res, 200, { approvals, hasMore, nextCursor })
  })

  router.get('/admin/api/approvals/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const id = ctx.params['id'] ?? ''
    const row = await approvalStore.getApprovalRow(id)
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.isApprovalVisibleToAdmin(row, subjectAccountKind, actor)) {
      throw new HttpError(403, 'member_content_private', 'member task approvals are private to the owning member')
    }
    const item = await approvalStore.getApproval(id)
    if (item === undefined) throw new HttpError(404, 'approval_not_found')
    const [enriched] = await approvalStore.attachActorCapabilities([item], actor)
    sendJson(ctx.res, 200, enriched)
  })

  router.get('/admin/api/approvals/:id/screenshot', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    const row = await approvalStore.getApprovalRow(ctx.params['id'] ?? '')
    if (row === undefined) throw new HttpError(404, 'approval_not_found')
    const actor: ApprovalActor = {
      userId: me.id,
      isAdmin: true,
      isAuditor: me.role === 'auditor',
      canManageSystem: caps.canManageSystem,
      canManageSecurity: caps.canManageSecurity,
    }
    const subjectAccountKind = await approvalStore.getSubjectAccountKind(row.user_id)
    if (!approvalStore.canViewApprovalScreenshot(row, subjectAccountKind, actor)) {
      if (subjectAccountKind === 'human') {
        throw new HttpError(403, 'member_content_private', 'member desktop screenshots are private to the owning member')
      }
      throw new HttpError(403, 'kb_forbidden', 'security administrators cannot view desktop screenshots')
    }
    if (row.screenshot_sha256 === null) throw new HttpError(404, 'screenshot_not_found')
    const opened = await openArtifactStream(db, store.tenantId, config.artifactsDir, row.screenshot_sha256)
    if (opened === undefined) throw new HttpError(404, 'screenshot_blob_not_found')
    ctx.res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(opened.sizeBytes),
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
    })
    await pipeline(opened.stream, ctx.res)
  })

  router.post('/admin/api/approvals/:id/decision', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (caps.consoleScope !== 'full') throw new HttpError(403, 'kb_manager_scope_only')
    if (me.role === 'auditor') throw new HttpError(403, 'auditor_readonly', 'auditor cannot decide approvals')
    if (!caps.canManageSystem && !caps.canManageSecurity) throw new HttpError(403, 'forbidden')
    const body = await readJsonObject(ctx.req)
    const input: DecideApprovalRequestInput = {
      action: String(body['action'] ?? '') as DecideApprovalRequestInput['action'],
      ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
      ...(Array.isArray(body['answers']) ? { answers: body['answers'] as DecideApprovalRequestInput['answers'] } : {}),
    }
    const decided = await approvalStore.decideApproval(
      ctx.params['id'] ?? '',
      {
        userId: me.id,
        isAdmin: true,
        isAuditor: false,
        canManageSystem: caps.canManageSystem,
        canManageSecurity: caps.canManageSecurity,
      },
      input,
    )
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: decided.kind === 'desktop_takeover' ? 'takeover.resumed' : 'approval.decided',
      target: decided.id,
      detail: { action: input.action, status: decided.status, runId: decided.runId ?? '' },
    })
    if ((input.action === 'approve' || input.action === 'resume' || input.action === 'answer') && decided.runId !== null && decided.runId !== '') {
      const linkedRun = await automationStore.getRun(decided.runId)
      if (linkedRun !== undefined) {
        void imOutbound.notifyRunResumed(linkedRun).catch(() => undefined)
      }
    }
    sendJson(ctx.res, 200, decided)
  })

  router.get('/admin/api/im-channels', async (ctx) => {
    await requireFullRead(ctx)
    const [accounts, personalCount] = await Promise.all([
      imStore.listAccounts({ includeRevoked: false }),
      imStore.countActivePersonalAccounts(),
    ])
    const dir = activeDirectoryConfig()
    const reusableIdentityProviders: Record<string, Record<string, unknown>> = {}
    if (dir?.kind === 'feishu') {
      const isLark = dir.feishu.apiUrl.toLowerCase().includes('larksuite')
      reusableIdentityProviders['feishu'] = {
        configured: true,
        appId: dir.feishu.appId,
        platform: isLark ? 'lark' : 'feishu',
        apiUrl: dir.feishu.apiUrl,
        accountsUrl: dir.feishu.accountsUrl,
      }
    } else if (dir?.kind === 'dingtalk') {
      reusableIdentityProviders['dingtalk'] = {
        configured: true,
        clientId: dir.dingtalk.clientId,
        apiUrl: dir.dingtalk.apiUrl,
        oapiUrl: dir.dingtalk.oapiUrl,
      }
    }
    sendJson(ctx.res, 200, {
      gatewayConfigured: imGatewayClient !== undefined,
      maxPersonalAccounts: config.imGateway?.maxPersonalAccounts ?? 100,
      activePersonalAccounts: personalCount,
      capabilities: listImChannelCapabilities(),
      reusableIdentityProviders,
      accounts,
    })
  })

  router.post('/admin/api/im-channels', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const providerRaw = String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const driver = getImChannelDriver(providerRaw)
    if (driver === undefined || !driver.capabilities.scopes.includes('tenant')) {
      throw new HttpError(400, 'tenant_scope_not_supported', 'This IM provider does not support tenant-level channel accounts')
    }
    const credentials: Record<string, string> = {}
    let endpoints: Record<string, string> | undefined
    const reusedIdentity = body['reuseIdentity'] === true
    if (reusedIdentity) {
      // Never accept caller-supplied endpoints when reusing secadmin-owned identity source credentials.
      const dir = activeDirectoryConfig()
      if (providerRaw === 'feishu') {
        if (dir?.kind !== 'feishu') {
          throw new HttpError(400, 'identity_provider_not_configured', 'Feishu directory identity source is not configured')
        }
        const isLark = dir.feishu.apiUrl.toLowerCase().includes('larksuite')
        credentials['appId'] = dir.feishu.appId
        credentials['appSecret'] = dir.feishu.appSecret
        credentials['platform'] = isLark ? 'lark' : 'feishu'
        const rawDirEndpoints: Record<string, string> = {
          ...(dir.feishu.apiUrl !== '' ? { apiBase: dir.feishu.apiUrl } : {}),
          ...(dir.feishu.accountsUrl !== '' ? { accountsBase: dir.feishu.accountsUrl } : {}),
        }
        endpoints = parseAndValidateImEndpoints(rawDirEndpoints)
      } else if (providerRaw === 'dingtalk') {
        if (dir?.kind !== 'dingtalk') {
          throw new HttpError(400, 'identity_provider_not_configured', 'DingTalk directory identity source is not configured')
        }
        credentials['clientId'] = dir.dingtalk.clientId
        credentials['clientSecret'] = dir.dingtalk.clientSecret
        const rawDirEndpoints: Record<string, string> = {
          ...(dir.dingtalk.apiUrl !== '' ? { apiBase: dir.dingtalk.apiUrl } : {}),
          ...(dir.dingtalk.oapiUrl !== '' ? { oapiBase: dir.dingtalk.oapiUrl } : {}),
        }
        endpoints = parseAndValidateImEndpoints(rawDirEndpoints)
      } else {
        throw new HttpError(400, 'identity_reuse_not_supported', 'Only Feishu and DingTalk support reusing identity source credentials')
      }
      if (body['credentials'] !== null && typeof body['credentials'] === 'object' && !Array.isArray(body['credentials'])) {
        const extra = body['credentials'] as Record<string, unknown>
        if (providerRaw === 'dingtalk' && typeof extra['cardTemplateId'] === 'string' && extra['cardTemplateId'].trim() !== '') {
          credentials['cardTemplateId'] = extra['cardTemplateId'].trim()
        }
      }
    } else {
      endpoints = parseAndValidateImEndpoints(body['endpoints'])
      const credEndpointOverrides: Record<string, string> = {}
      if (body['credentials'] !== null && typeof body['credentials'] === 'object' && !Array.isArray(body['credentials'])) {
        for (const [k, v] of Object.entries(body['credentials'] as Record<string, unknown>)) {
          if (typeof v !== 'string' || v.trim() === '') continue
          const trimmed = v.trim()
          if (k === 'wsUrl' || k === 'apiBase' || k === 'oapiBase' || k === 'accountsBase' || k === 'cdnBase') {
            credEndpointOverrides[k] = trimmed
          }
          credentials[k] = trimmed
        }
      }
      if (Object.keys(credEndpointOverrides).length > 0) {
        parseAndValidateImEndpoints(credEndpointOverrides)
      }
      const requiredKeys: readonly string[] = providerRaw === 'wecom'
        ? ['botId', 'secret']
        : providerRaw === 'feishu'
          ? ['appId', 'appSecret']
          : ['clientId', 'clientSecret']
      if (requiredKeys.some((k) => !credentials[k])) {
        throw new HttpError(400, 'missing_im_credentials', `Missing required credentials: ${requiredKeys.join(', ')}`)
      }
    }
    const created = await imStore.createAccount({
      provider: providerRaw as ImProvider,
      scope: 'tenant',
      label: typeof body['label'] === 'string' ? body['label'] : providerRaw,
      transportMode: 'plugin_gateway',
      externalBotId: typeof body['externalBotId'] === 'string' && body['externalBotId'].trim() !== ''
        ? body['externalBotId'].trim()
        : (credentials['botId'] ?? credentials['appId'] ?? credentials['clientId'] ?? null),
      credentials,
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(reusedIdentity ? { reusedIdentity: true } : {}),
      enabled: body['enabled'] !== false,
      poolTag: typeof body['poolTag'] === 'string' ? body['poolTag'] : 'default',
      createdBy: me.id,
    })
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.created',
      target: created.id,
      detail: { provider: created.provider, scope: created.scope, label: created.label, reusedIdentity },
    })
    sendJson(ctx.res, 201, created)
  })

  router.put('/admin/api/im-channels/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const existingRow = await imStore.getAccountRow(id)
    if (existingRow === undefined || existingRow.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (existingRow.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'personal IM accounts cannot be modified by administrators; use /revoke instead')
    }
    const existingCfg = imStore.unsealAccountConfig(existingRow)
    const body = await readJsonObject(ctx.req)
    let credentials: Record<string, string> | undefined
    const clearCredentialKeys: string[] = []
    const credEndpointOverrides: Record<string, string> = {}
    if (body['credentials'] !== null && typeof body['credentials'] === 'object' && !Array.isArray(body['credentials'])) {
      credentials = {}
      for (const [k, v] of Object.entries(body['credentials'] as Record<string, unknown>)) {
        if (existingRow.provider === 'dingtalk' && k === 'cardTemplateId' && typeof v === 'string' && v.trim() === '') {
          clearCredentialKeys.push('cardTemplateId')
          continue
        }
        if (typeof v === 'string' && v.trim() !== '') {
          const trimmed = v.trim()
          if (k === 'wsUrl' || k === 'apiBase' || k === 'oapiBase' || k === 'accountsBase' || k === 'cdnBase') {
            credEndpointOverrides[k] = trimmed
          }
          credentials[k] = trimmed
        }
      }
      if (Object.keys(credentials).length === 0) credentials = undefined
    }
    const validatedCredEndpoints = Object.keys(credEndpointOverrides).length > 0
      ? parseAndValidateImEndpoints(credEndpointOverrides)
      : undefined
    const endpoints = parseAndValidateImEndpoints(body['endpoints'])
    if (endpoints !== undefined || validatedCredEndpoints !== undefined) {
      if (existingCfg.reusedIdentity === true) {
        throw new HttpError(403, 'reused_identity_endpoints_locked', 'Endpoints of identity-reused channels are managed by the identity source')
      }
      const hasNewSecret = credentials !== undefined && (
        (existingRow.provider === 'wecom' && credentials['secret'] !== undefined)
        || (existingRow.provider === 'feishu' && credentials['appSecret'] !== undefined)
        || (existingRow.provider === 'dingtalk' && credentials['clientSecret'] !== undefined)
      )
      if (!hasNewSecret) {
        throw new HttpError(400, 'credentials_required_for_endpoint_change', 'Changing endpoints requires re-entering the channel secret')
      }
    }
    const updated = await imStore.updateAccount(id, {
      ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
      ...(typeof body['externalBotId'] === 'string' ? { externalBotId: body['externalBotId'].trim() } : {}),
      ...(credentials !== undefined ? { credentials } : {}),
      ...(clearCredentialKeys.length > 0 ? { clearCredentialKeys } : {}),
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
      ...(typeof body['poolTag'] === 'string' ? { poolTag: body['poolTag'] } : {}),
    })
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.updated',
      target: updated.id,
      detail: { provider: updated.provider, enabled: updated.enabled, revision: updated.revision },
    })
    sendJson(ctx.res, 200, updated)
  })

  router.delete('/admin/api/im-channels/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const existingRow = await imStore.getAccountRow(id)
    if (existingRow === undefined || existingRow.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (existingRow.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'personal IM accounts must be revoked via /revoke')
    }
    const ok = await imStore.revokeAccount(id)
    if (!ok) throw new HttpError(404, 'im_account_not_found')
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.deleted',
      target: id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/im-channels/:id/revoke', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (!caps.canManageSystem && !caps.canManageSecurity) {
      throw new HttpError(403, 'forbidden', 'only system or security administrators may revoke IM channel accounts')
    }
    const id = ctx.params['id'] ?? ''
    const ok = await imStore.revokeAccount(id)
    if (!ok) throw new HttpError(404, 'im_account_not_found')
    void imGatewayClient?.wake()
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_account.revoked',
      target: id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/im-channels/:id/doctor', async (ctx) => {
    await requireSystemWrite(ctx)
    if (imGatewayClient === undefined) throw new HttpError(503, 'im_gateway_not_configured')
    const id = ctx.params['id'] ?? ''
    const row = await imStore.getAccountRow(id)
    if (row === undefined || row.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (row.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'cannot run diagnostics on personal IM accounts')
    }
    const cfg = imStore.unsealAccountConfig(row)
    const report = await imGatewayClient.doctor({
      accountId: row.id,
      provider: row.provider,
      credentials: cfg.credentials,
      ...(cfg.endpoints !== undefined ? { endpoints: cfg.endpoints } : {}),
    })
    sendJson(ctx.res, 200, report)
  })

  router.get('/admin/api/im-channels/:id/chats', async (ctx) => {
    await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const row = await imStore.getAccountRow(id)
    if (row === undefined || row.revoked_at !== null) throw new HttpError(404, 'im_account_not_found')
    if (row.scope !== 'tenant') {
      throw new HttpError(403, 'forbidden', 'cannot list chats for personal IM accounts')
    }
    if (imGatewayClient === undefined) {
      sendJson(ctx.res, 200, { groups: [] })
      return
    }
    try {
      const groups = await imGatewayClient.listGroups(id)
      sendJson(ctx.res, 200, { groups })
    } catch (err) {
      throw new HttpError(502, 'im_gateway_list_groups_failed', err instanceof Error ? err.message : String(err))
    }
  })

  router.post('/admin/api/im-channels/provision/start', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    if (imGatewayClient === undefined) throw new HttpError(503, 'im_gateway_not_configured')
    const body = await readJsonObject(ctx.req)
    const providerRaw = String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const driver = getImChannelDriver(providerRaw)
    if (driver === undefined || !driver.capabilities.scopes.includes('tenant') || !driver.capabilities.provisionModes.includes('qr')) {
      throw new HttpError(400, 'qr_provision_not_supported', 'This provider does not support tenant-level QR provisioning')
    }
    const label = typeof body['label'] === 'string' && body['label'].trim() !== '' ? body['label'].trim() : providerRaw
    const endpoints = parseAndValidateImEndpoints(body['endpoints'])
    const product = body['product'] === 'lark' ? 'lark' : body['product'] === 'feishu' ? 'feishu' : undefined
    pruneImProvisionSessions()
    const session = await imGatewayClient.startProvision({
      provider: providerRaw,
      label,
      ...(product !== undefined ? { product } : {}),
      ...(endpoints !== undefined ? { endpoints } : {}),
    })
    imProvisionSessions.set(session.sessionId, {
      scope: 'tenant',
      ownerUserId: me.id,
      provider: providerRaw as ImProvider,
      label,
      ...(endpoints !== undefined ? { endpoints } : {}),
      expiresAt: session.expiresAt,
    })
    sendJson(ctx.res, 201, session)
  })

  router.get('/admin/api/im-channels/provision/poll/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    if (imGatewayClient === undefined) throw new HttpError(503, 'im_gateway_not_configured')
    pruneImProvisionSessions()
    const qrId = ctx.params['id'] ?? ''
    const existingPoll = imProvisionPolling.get(qrId)
    if (existingPoll !== undefined) {
      sendJson(ctx.res, 200, await existingPoll)
      return
    }
    const meta = imProvisionSessions.get(qrId)
    if (meta === undefined || meta.scope !== 'tenant') {
      throw new HttpError(404, 'provision_session_not_found')
    }
    const pollTask = (async (): Promise<object> => {
      const result = await imGatewayClient.pollProvision(qrId)
      if (result.status !== 'confirmed') {
        if (result.status === 'expired' || result.status === 'denied') imProvisionSessions.delete(qrId)
        return result
      }
      imProvisionSessions.delete(qrId)
      const resolvedEndpoints = result.endpoints !== undefined
        ? parseAndValidateImEndpoints(result.endpoints)
        : meta.endpoints
      // Seal credentials server-side; never expose plaintext tokens to the console browser.
      const created = await imStore.createAccount({
        provider: meta.provider,
        scope: 'tenant',
        label: meta.label,
        transportMode: 'plugin_gateway',
        externalBotId: result.externalBotId ?? null,
        credentials: result.credentials,
        ...(resolvedEndpoints !== undefined ? { endpoints: resolvedEndpoints } : {}),
        enabled: true,
        createdBy: me.id,
      })
      void imGatewayClient.wake()
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'im_account.created',
        target: created.id,
        detail: { provider: created.provider, scope: created.scope, label: created.label },
      })
      return { status: 'confirmed', account: created }
    })()
    imProvisionPolling.set(qrId, pollTask)
    try {
      sendJson(ctx.res, 200, await pollTask)
    } finally {
      imProvisionPolling.delete(qrId)
    }
  })

  router.post('/admin/api/im-bind-codes', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const accountId = typeof body['accountId'] === 'string' ? body['accountId'].trim() : ''
    const account = accountId !== '' ? await imStore.getAccountRow(accountId) : undefined
    if (accountId !== '' && (account === undefined || account.scope !== 'tenant' || account.revoked_at !== null)) {
      throw new HttpError(404, 'im_account_not_found')
    }
    const providerRaw = account?.provider ?? String(body['provider'] ?? '')
    if (!(IM_PROVIDERS as readonly string[]).includes(providerRaw)) {
      throw new HttpError(400, 'invalid_im_provider')
    }
    const targetKind = String(body['targetKind'] ?? '') as ImBindingTargetKind
    if (targetKind !== 'service_job' && targetKind !== 'computer_node') {
      throw new HttpError(400, 'invalid_target_kind', 'group bind code only supports service_job or computer_node')
    }
    const allowedUserIds = Array.isArray(body['allowedUserIds']) ? body['allowedUserIds'].map(String).filter(Boolean) : []
    const allowedDeptIds = Array.isArray(body['allowedDeptIds']) ? body['allowedDeptIds'].map(String).filter(Boolean) : []
    if (targetKind === 'computer_node' && allowedUserIds.length === 0 && allowedDeptIds.length === 0) {
      throw new HttpError(400, 'group_allowlist_required', 'computer_node group bind code requires allowedUserIds or allowedDeptIds')
    }
    const created = await imStore.createBindCode({
      kind: 'group_binding',
      accountId,
      provider: providerRaw as ImProvider,
      targetKind,
      targetUserId: typeof body['targetUserId'] === 'string' ? body['targetUserId'] : null,
      targetJobId: typeof body['targetJobId'] === 'string' ? body['targetJobId'] : null,
      targetDeviceId: typeof body['targetDeviceId'] === 'string' ? body['targetDeviceId'] : null,
      allowedUserIds,
      allowedDeptIds,
      allowPromptOverride: body['allowPromptOverride'] === true,
      createdBy: me.id,
    })
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_bind_code.created',
      target: created.id,
      detail: { provider: providerRaw, accountId, targetKind },
    })
    sendJson(ctx.res, 201, created)
  })

  router.get('/admin/api/im-bindings', async (ctx) => {
    await requireFullRead(ctx)
    const rawProvider = ctx.url.searchParams.get('provider') ?? undefined
    const provider = rawProvider !== undefined && (IM_PROVIDERS as readonly string[]).includes(rawProvider)
      ? rawProvider as ImProvider
      : undefined
    const bindings = await imStore.listBindings(provider)
    const imCfg = config.imWebhook
    const configured = {
      feishu: Boolean(imCfg?.feishu && (imCfg.feishu.encryptKey || imCfg.feishu.verificationToken)),
      dingtalk: Boolean(imCfg?.dingtalk?.signSecret),
      wecom: Boolean(imCfg?.wecom && imCfg.wecom.callbackToken && imCfg.wecom.callbackAesKey && imCfg.wecom.corpId),
    }
    sendJson(ctx.res, 200, { bindings, configured, gatewayConfigured: imGatewayClient !== undefined, publicUrl: config.publicUrl })
  })

  router.post('/admin/api/im-bindings', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const saved = await imStore.saveBinding({
      provider: String(body['provider'] ?? '') as ImProvider,
      accountId: typeof body['accountId'] === 'string' ? body['accountId'] : '',
      externalChatId: String(body['externalChatId'] ?? ''),
      externalUserId: typeof body['externalUserId'] === 'string' ? body['externalUserId'] : null,
      targetKind: String(body['targetKind'] ?? '') as ImBindingTargetKind,
      targetUserId: String(body['targetUserId'] ?? ''),
      targetDeviceId: typeof body['targetDeviceId'] === 'string' ? body['targetDeviceId'] : null,
      targetJobId: typeof body['targetJobId'] === 'string' ? body['targetJobId'] : null,
      allowedUserIds: Array.isArray(body['allowedUserIds']) ? body['allowedUserIds'].map(String) : undefined,
      allowedDeptIds: Array.isArray(body['allowedDeptIds']) ? body['allowedDeptIds'].map(String) : undefined,
      allowPromptOverride: body['allowPromptOverride'] === true,
      enabled: body['enabled'] !== false,
    }, me.id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_binding.created',
      target: saved.id,
      detail: { provider: saved.provider, accountId: saved.accountId, externalChatId: saved.externalChatId, targetKind: saved.targetKind },
    })
    sendJson(ctx.res, 201, saved)
  })

  router.put('/admin/api/im-bindings/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const id = ctx.params['id'] ?? ''
    const hasExternalUserId = Object.prototype.hasOwnProperty.call(body, 'externalUserId') && body['externalUserId'] !== undefined
    const saved = await imStore.saveBinding({
      provider: String(body['provider'] ?? '') as ImProvider,
      accountId: typeof body['accountId'] === 'string' ? body['accountId'] : '',
      externalChatId: String(body['externalChatId'] ?? ''),
      ...(hasExternalUserId ? { externalUserId: typeof body['externalUserId'] === 'string' ? body['externalUserId'] : null } : {}),
      targetKind: String(body['targetKind'] ?? '') as ImBindingTargetKind,
      targetUserId: String(body['targetUserId'] ?? ''),
      targetDeviceId: typeof body['targetDeviceId'] === 'string' ? body['targetDeviceId'] : null,
      targetJobId: typeof body['targetJobId'] === 'string' ? body['targetJobId'] : null,
      allowedUserIds: Array.isArray(body['allowedUserIds']) ? body['allowedUserIds'].map(String) : undefined,
      allowedDeptIds: Array.isArray(body['allowedDeptIds']) ? body['allowedDeptIds'].map(String) : undefined,
      allowPromptOverride: body['allowPromptOverride'] === true,
      enabled: body['enabled'] !== false,
    }, me.id, id)
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_binding.updated',
      target: saved.id,
      detail: { provider: saved.provider, enabled: saved.enabled },
    })
    sendJson(ctx.res, 200, saved)
  })

  router.delete('/admin/api/im-bindings/:id', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const id = ctx.params['id'] ?? ''
    const deleted = await imStore.deleteBinding(id)
    if (!deleted) throw new HttpError(404, 'im_binding_not_found')
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'im_binding.deleted',
      target: id,
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  // Admin console API (/admin/api/kb/*)
  router.get('/admin/api/kb/org-picker', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const canPick = caps.canManageSecurity || caps.canManageKbGlobal || caps.managedSpaceIds.length > 0 || caps.consoleScope === 'full'
    if (!canPick) throw new HttpError(403, 'kb_forbidden', 'not allowed to list organization targets')
    const [allDepts, allUsers, serviceAccounts] = await Promise.all([store.departments(), store.users(), store.listServiceAccounts()])
    const activeUsers = allUsers.filter(u => u.status === 'active')
    const activeServices = serviceAccounts.filter(u => u.status === 'active')
    const restrictToOwnDept = caps.consoleScope === 'kb_manager' && !caps.kbCrossDeptAllowed
    if (!restrictToOwnDept) {
      sendJson(ctx.res, 200, {
        departments: allDepts.map(d => ({ id: d.id, name: d.name, parent_id: d.parent_id })),
        users: activeUsers.map(u => ({ id: u.id, name: u.name, email: u.email, department_id: u.department_id, status: u.status })),
        serviceAccounts: activeServices.map(u => ({ id: u.id, name: u.name, department_id: u.department_id, owner_user_id: u.owner_user_id, status: u.status })),
        allowTenant: true,
        crossDeptAllowed: true,
      })
      return
    }
    const actorDeptId = me.person?.department_id ?? null
    if (actorDeptId === null) {
      sendJson(ctx.res, 200, { departments: [], users: [], serviceAccounts: [], allowTenant: false, crossDeptAllowed: false })
      return
    }
    const allowedDeptIds = collectDepartmentSubtreeIds(allDepts, actorDeptId)
    const scopedDepts = allDepts
      .filter(d => allowedDeptIds.has(d.id))
      .map(d => ({ id: d.id, name: d.name, parent_id: d.parent_id !== null && allowedDeptIds.has(d.parent_id) ? d.parent_id : null }))
    const scopedUsers = activeUsers
      .filter(u => u.department_id !== null && allowedDeptIds.has(u.department_id))
      .map(u => ({ id: u.id, name: u.name, email: u.email, department_id: u.department_id, status: u.status }))
    const scopedServices = activeServices
      .filter(u => u.department_id !== null && allowedDeptIds.has(u.department_id))
      .map(u => ({ id: u.id, name: u.name, department_id: u.department_id, owner_user_id: u.owner_user_id, status: u.status }))
    sendJson(ctx.res, 200, {
      departments: scopedDepts,
      users: scopedUsers,
      serviceAccounts: scopedServices,
      allowTenant: false,
      crossDeptAllowed: false,
    })
  })

  router.get('/admin/api/kb/quota', async (ctx) => {
    await requireConsoleSession(ctx)
    sendJson(ctx.res, 200, await knowledgeStore.quotaInfo())
  })

  router.patch('/admin/api/kb/quota', async (ctx) => {
    const me = await requireSystemWrite(ctx)
    const body = await readJsonObject(ctx.req)
    const patch: { quotaBytes?: number | null; maxFileBytes?: number | null } = {}
    if (body['quotaBytes'] === null || typeof body['quotaBytes'] === 'number') patch.quotaBytes = body['quotaBytes']
    if (body['maxFileBytes'] === null || typeof body['maxFileBytes'] === 'number') patch.maxFileBytes = body['maxFileBytes']
    const quota = await knowledgeStore.updateQuota(patch)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.quota.updated', detail: { quotaBytes: quota.quotaBytes, maxFileBytes: quota.maxFileBytes } })
    sendJson(ctx.res, 200, quota)
  })

  router.get('/admin/api/kb/spaces', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const includeArchived = ctx.url.searchParams.get('includeArchived') !== '0'
    const includeFolders = ctx.url.searchParams.get('includeFolders') === '1'
    const filterIds = caps.consoleScope === 'full' ? undefined : new Set(caps.managedSpaceIds)
    const spaces = await knowledgeStore.listSpacesAdmin(includeArchived, filterIds)
    if (!includeFolders) {
      sendJson(ctx.res, 200, spaces)
      return
    }
    const readableIds = spaces.filter(s => canReadKbSpaceContent(me, caps, s.id)).map(s => s.id)
    const foldersBySpace = await knowledgeStore.listFoldersBySpace(readableIds)
    sendJson(ctx.res, 200, spaces.map(space => ({
      ...space,
      folders: foldersBySpace.get(space.id) ?? [],
    })))
  })

  router.post('/admin/api/kb/spaces', async (ctx) => {
    const { me, caps, tenant } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!caps.canManageKbGlobal && !caps.canCreateKbSpace) {
      throw new HttpError(403, 'kb_forbidden', 'permission to create knowledge spaces is required')
    }
    const body = await readJsonObject(ctx.req)
    const isSelfCreator = !caps.canManageKbGlobal
    const created = await knowledgeStore.createSpace(
      {
        slug: body['slug'],
        name: body['name'],
        description: body['description'],
        spaceType: body['spaceType'],
        syncPolicy: body['syncPolicy'],
        allowContributions: body['allowContributions'],
        ...(body['quotaBytes'] !== undefined ? { quotaBytes: body['quotaBytes'] } : {}),
        ...(body['retentionDays'] !== undefined ? { retentionDays: body['retentionDays'] } : {}),
      },
      me.id,
      isSelfCreator ? { autoGrantManagerUserId: me.id, maxSpacesForCreator: tenant.kb_max_spaces_per_creator } : undefined,
    )
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.created', target: created.id, detail: { slug: created.slug, name: created.name, spaceType: created.space_type, selfCreated: isSelfCreator } })
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([created.id]))
    sendJson(ctx.res, 201, all[0] ?? created)
  })

  const canReadKbContentGlobal = (me: Admin, caps: AdminCapabilities): boolean => (
    caps.canManageKbGlobal || me.role === 'auditor'
  )

  const canReadKbSpaceContent = (me: Admin, caps: AdminCapabilities, spaceId: string): boolean => (
    me.role !== 'secadmin' && (canReadKbContentGlobal(me, caps) || caps.managedSpaceIds.includes(spaceId))
  )

  const canManageKbSpaceContent = (me: Admin, caps: AdminCapabilities, spaceId: string): boolean => (
    me.role !== 'auditor' && me.role !== 'secadmin' && (caps.canManageKbGlobal || caps.managedSpaceIds.includes(spaceId))
  )

  router.get('/admin/api/kb/spaces/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    const isSpaceManager = caps.managedSpaceIds.includes(spaceId)
    if (caps.consoleScope !== 'full' && !isSpaceManager) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([spaceId]))
    const space = all[0]
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    const canReadContent = canReadKbSpaceContent(me, caps, spaceId)
    const [permissions, allDepts, foldersBySpace] = await Promise.all([
      knowledgeStore.listPermissions(spaceId),
      store.departments(),
      canReadContent ? knowledgeStore.listFoldersBySpace([spaceId]) : Promise.resolve(new Map<string, string[]>()),
    ])
    const activeDocPaths = canReadContent
      ? await knowledgeStore.existingDocPaths(spaceId, permissions.map(p => normalizeFolderPrefix(p.path_prefix ?? '')))
      : new Set<string>()
    const userIds = [...new Set(permissions.filter(p => p.target_type === 'user').map(p => p.target_id))]
    const users = userIds.length === 0 ? [] : await store.usersByIds(userIds)
    const userById = new Map(users.map(u => [u.id, u]))
    const deptById = new Map(allDepts.map(d => [d.id, d]))
    const isAuditor = me.role === 'auditor'
    sendJson(ctx.res, 200, {
      ...space,
      folders: foldersBySpace.get(spaceId) ?? [],
      canManage: canManageKbSpaceContent(me, caps, spaceId),
      canManagePermissions: !isAuditor && (caps.canManageSecurity || isSpaceManager),
      canDelegateManagers: !isAuditor && caps.canManageSecurity,
      permissions: permissions.map((p) => {
        const pathPrefix = normalizeFolderPrefix(p.path_prefix ?? '')
        const pathKind: 'space' | 'folder' | 'file' = pathPrefix === ''
          ? 'space'
          : (activeDocPaths.has(pathPrefix.toLowerCase()) ? 'file' : 'folder')
        const targetUser = p.target_type === 'user' ? userById.get(p.target_id) : undefined
        const targetDept = p.target_type === 'department' ? deptById.get(p.target_id) : undefined
        const targetName = targetUser?.name ?? targetDept?.name
        return {
          id: p.id,
          targetType: p.target_type,
          targetId: p.target_id,
          permission: p.permission,
          pathPrefix,
          pathKind,
          ...(targetName !== undefined ? { targetName } : {}),
          ...(targetUser !== undefined ? { targetStatus: targetUser.status, targetAccountKind: targetUser.account_kind } : {}),
        }
      }),
    })
  })

  router.patch('/admin/api/kb/spaces/:id', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    const updated = await knowledgeStore.updateSpace(spaceId, {
      ...(body['name'] !== undefined ? { name: body['name'] } : {}),
      ...(body['description'] !== undefined ? { description: body['description'] } : {}),
      ...(body['syncPolicy'] !== undefined ? { syncPolicy: body['syncPolicy'] } : {}),
      ...(body['allowContributions'] !== undefined ? { allowContributions: body['allowContributions'] } : {}),
      ...(body['quotaBytes'] !== undefined ? { quotaBytes: body['quotaBytes'] } : {}),
      ...(body['retentionDays'] !== undefined ? { retentionDays: body['retentionDays'] } : {}),
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.updated', target: spaceId, detail: { name: updated.name, quotaBytes: updated.quota_bytes, retentionDays: updated.retention_days } })
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([spaceId]))
    sendJson(ctx.res, 200, all[0])
  })

  router.post('/admin/api/kb/spaces/:id/archive', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const archived = await knowledgeStore.archiveSpace(spaceId)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.archived', target: spaceId, detail: { name: archived.name } })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.post('/admin/api/kb/spaces/:id/restore', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const restored = await knowledgeStore.restoreSpace(spaceId)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.space.restored', target: spaceId, detail: { name: restored.name } })
    const all = await knowledgeStore.listSpacesAdmin(true, new Set([spaceId]))
    sendJson(ctx.res, 200, all[0])
  })

  router.post('/admin/api/kb/spaces/:id/commit', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const space = await knowledgeStore.getSpaceRow(spaceId)
    if (space === undefined) throw new HttpError(404, 'kb_space_not_found', 'knowledge space not found')
    await knowledgeStore.commitBatchRevision()
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/kb/spaces/:id/permissions', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (caps.consoleScope !== 'full' && !caps.managedSpaceIds.includes(spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const permissions = await knowledgeStore.listPermissions(spaceId)
    sendJson(ctx.res, 200, permissions.map(p => ({
      id: p.id,
      targetType: p.target_type,
      targetId: p.target_id,
      permission: p.permission,
      pathPrefix: p.path_prefix ?? '',
      ...(p.target_account_kind === 'service' || p.target_account_kind === 'human' ? { targetAccountKind: p.target_account_kind } : {}),
    })))
  })

  router.put('/admin/api/kb/spaces/:id/permissions', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const isSpaceManager = caps.managedSpaceIds.includes(spaceId)
    if (!caps.canManageSecurity && !isSpaceManager) {
      throw new HttpError(403, 'kb_forbidden', 'security administrator or space manager permission required')
    }
    const body = await readJsonObject(ctx.req)
    if (!Array.isArray(body['permissions'])) {
      throw new HttpError(400, 'invalid_kb_permission', 'permissions must be an array')
    }
    const rules: KbPermissionInput[] = body['permissions'].map((item) => {
      const entry = (item ?? {}) as Record<string, unknown>
      return {
        targetType: entry['targetType'] as KbPermissionInput['targetType'],
        targetId: typeof entry['targetId'] === 'string' ? entry['targetId'] : '',
        permission: entry['permission'] as KbPermissionInput['permission'],
        ...(typeof entry['pathPrefix'] === 'string' ? { pathPrefix: entry['pathPrefix'] } : {}),
      }
    })
    const scopePathPrefix = typeof body['pathPrefix'] === 'string' ? body['pathPrefix'] : undefined
    const saved = await knowledgeStore.replacePermissions(spaceId, rules, me.id, scopePathPrefix, {
      actor: me.person,
      isGlobalSecurityAdmin: caps.canManageSecurity,
      source: 'console',
    })
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.permissions.updated', target: spaceId, detail: { rules: saved.length, scopePathPrefix: scopePathPrefix ?? null } })
    sendJson(ctx.res, 200, saved.map(p => ({
      id: p.id,
      targetType: p.target_type,
      targetId: p.target_id,
      permission: p.permission,
      pathPrefix: p.path_prefix ?? '',
      ...(p.target_account_kind === 'service' || p.target_account_kind === 'human' ? { targetAccountKind: p.target_account_kind } : {}),
    })))
  })

  router.post('/admin/api/kb/spaces/:id/folders', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    const rawPath = typeof body['path'] === 'string' ? body['path'] : ''
    const cleanPath = normalizeFolderPrefix(rawPath)
    if (cleanPath === '') throw new HttpError(400, 'invalid_kb_folder_path', 'folder path is required')
    const created = await knowledgeStore.createFolder(spaceId, cleanPath, me.id)
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.folder.created', target: spaceId, detail: { spaceId, path: created.path } })
    sendJson(ctx.res, created.created ? 201 : 200, created)
  })

  router.post('/admin/api/kb/spaces/:id/folders/rename', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    if (typeof body['fromPrefix'] !== 'string' || typeof body['toPrefix'] !== 'string') throw new HttpError(400, 'invalid_kb_folder_rename', 'fromPrefix and toPrefix are required')
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : spaceId
    const crossSpace = targetSpaceId !== spaceId
    if (crossSpace && !canManageKbSpaceContent(me, caps, targetSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required for target space')
    }
    const result = await knowledgeStore.renameFolder(
      spaceId,
      body['fromPrefix'],
      body['toPrefix'],
      me.id,
      { ...(crossSpace ? { targetSpaceId } : {}), allowCrossSpaceProfileRewrite: caps.consoleScope === 'full' },
    )
    await store.audit({ actorType: 'admin', actorId: me.id, action: 'kb.folder.renamed', target: spaceId, detail: result })
    if (result.updatedProfileIds.length > 0) {
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: 'profile.knowledge_rewritten',
        target: spaceId,
        detail: { sourceSpaceId: spaceId, targetSpaceId: result.targetSpaceId, fromPrefix: result.fromPrefix, toPrefix: result.toPrefix, profileIds: result.updatedProfileIds },
      })
    }
    sendJson(ctx.res, 200, result)
  })

  router.get('/admin/api/kb/spaces/:id/effective-access', async (ctx) => {
    const { caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (caps.consoleScope !== 'full' && !caps.managedSpaceIds.includes(spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const userId = ctx.url.searchParams.get('userId') ?? ''
    const person = await store.user(userId)
    if (person === undefined) throw new HttpError(404, 'user_not_found', 'user not found')
    sendJson(ctx.res, 200, await knowledgeStore.effectiveAccess(person, spaceId))
  })

  router.get('/admin/api/kb/spaces/:id/documents', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (!canReadKbSpaceContent(me, caps, spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const rawSearch = ctx.url.searchParams.get('q') ?? undefined
    if (rawSearch !== undefined && (rawSearch.includes('\0') || rawSearch.length > 1024)) {
      throw new HttpError(400, 'invalid_query', 'search query is invalid or too long')
    }
    const rawPrefix = ctx.url.searchParams.get('prefix') ?? undefined
    if (rawPrefix !== undefined && (rawPrefix.includes('\0') || rawPrefix.length > 512)) {
      throw new HttpError(400, 'invalid_path_prefix', 'prefix is invalid or too long')
    }
    const search = rawSearch !== undefined ? rawSearch.slice(0, 256) : undefined
    const prefix = rawPrefix
    if (ctx.url.searchParams.get('paged') === '1') {
      const limit = parseBoundedInt(ctx.url.searchParams.get('limit'), 100, 1, 500)
      const offset = parseBoundedInt(ctx.url.searchParams.get('offset'), 0, 0, 1_000_000)
      const baseQuery = { ...(search !== undefined ? { search } : {}), ...(prefix !== undefined ? { prefix } : {}) }
      const [total, docs] = await Promise.all([
        knowledgeStore.countDocuments(spaceId, baseQuery),
        knowledgeStore.listDocuments(spaceId, { ...baseQuery, limit, offset }),
      ])
      sendJson(ctx.res, 200, { items: docs.map(formatDocAdmin), total, hasMore: offset + docs.length < total })
      return
    }
    const docs = await knowledgeStore.listDocuments(spaceId, {
      ...(search !== undefined ? { search } : {}),
      ...(prefix !== undefined ? { prefix } : {}),
    })
    sendJson(ctx.res, 200, docs.map(formatDocAdmin))
  })

  router.post('/admin/api/kb/spaces/:id/documents', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const spaceId = ctx.params['id'] ?? ''
    if (me.role === 'auditor') { ctx.req.resume(); throw new HttpError(403, 'read_only') }
    if (!canManageKbSpaceContent(me, caps, spaceId)) {
      ctx.req.resume()
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const relPath = decodeKbHeader(ctx.req.headers['x-kb-rel-path']) ?? ctx.url.searchParams.get('relPath') ?? ''
    normalizeRelPath(relPath)
    await knowledgeStore.assertSpaceWritable(spaceId)
    const title = decodeKbHeader(ctx.req.headers['x-kb-title']) ?? ctx.url.searchParams.get('title') ?? undefined
    const note = decodeKbHeader(ctx.req.headers['x-kb-note']) ?? ctx.url.searchParams.get('note') ?? undefined
    const summary = decodeKbHeader(ctx.req.headers['x-kb-summary']) ?? undefined
    const tags = parseTagsHeader(ctx)
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const batchCommit = ctx.url.searchParams.get('batchCommit')
    const bumpRevision = batchCommit !== '0'
    const staged = await knowledgeStore.stageStreamToTemp(ctx.req, { spaceId, relPath })
    try {
      const { document, created } = await knowledgeStore.saveUploadedDocument({
        spaceId,
        relPath,
        ...(title !== undefined ? { title } : {}),
        ...(note !== undefined ? { changeNote: note } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        staged,
        actorId: me.id,
        bumpRevision,
      })
      await store.audit({
        actorType: 'admin',
        actorId: me.id,
        action: created ? 'kb.document.uploaded' : 'kb.document.updated',
        target: document.id,
        detail: { spaceId, relPath: document.rel_path, version: Number(document.current_version), sizeBytes: staged.sizeBytes },
      })
      sendJson(ctx.res, created ? 201 : 200, formatDocAdmin(document))
    } finally {
      await knowledgeStore.cleanupStagedBlob(staged)
    }
  })

  router.get('/admin/api/kb/documents/:docId', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const docId = ctx.params['docId'] ?? ''
    const found = await knowledgeStore.getDocument(docId)
    if (found === undefined) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (!canReadKbSpaceContent(me, caps, found.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to document denied')
    }
    sendJson(ctx.res, 200, {
      ...formatDocAdmin(found.document),
      versions: found.versions.map(v => ({
        version: Number(v.version),
        sha256: v.sha256,
        sizeBytes: Number(v.size_bytes),
        mimeType: v.mime_type,
        changeNote: v.change_note,
        createdBy: v.created_by,
        createdAt: Number(v.created_at),
      })),
    })
  })

  router.patch('/admin/api/kb/documents/:docId', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const docId = ctx.params['docId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const expectedSpaceId = parseOptionalNonEmptyStringBody(body['expectedSpaceId'], 'invalid_kb_space')
    if (expectedSpaceId !== undefined && !canManageKbSpaceContent(me, caps, expectedSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (expectedSpaceId !== undefined && existing.document.space_id !== expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    if (!canManageKbSpaceContent(me, caps, existing.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const rawTargetSpaceId = body['targetSpaceId']
    if (rawTargetSpaceId !== undefined && (typeof rawTargetSpaceId !== 'string' || rawTargetSpaceId.trim() === '')) {
      throw new HttpError(400, 'invalid_kb_space', 'targetSpaceId must be a non-empty string')
    }
    const targetSpaceId = typeof rawTargetSpaceId === 'string' ? rawTargetSpaceId.trim() : existing.document.space_id
    const crossSpace = targetSpaceId !== existing.document.space_id
    if (crossSpace && !canManageKbSpaceContent(me, caps, targetSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required for target space')
    }
    const expectedVersion = parseOptionalSafeIntBody(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parseOptionalSafeIntBody(body['expectedRevision'], 'invalid_expected_revision')
    const { document, moved } = await knowledgeStore.updateDocument({
      docId,
      ...(expectedSpaceId !== undefined ? { expectedSpaceId } : { spaceId: existing.document.space_id }),
      ...(crossSpace ? { targetSpaceId } : {}),
      ...(body['relPath'] !== undefined ? { relPath: body['relPath'] } : {}),
      ...(body['title'] !== undefined ? { title: body['title'] } : {}),
      ...(body['tags'] !== undefined ? { tags: body['tags'] } : {}),
      ...(body['summary'] !== undefined ? { summary: body['summary'] } : {}),
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      actorId: me.id,
    })
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: moved ? 'kb.document.moved' : 'kb.document.updated',
      target: document.id,
      detail: {
        spaceId: document.space_id,
        ...(crossSpace ? { fromSpaceId: existing.document.space_id } : {}),
        relPath: document.rel_path,
      },
    })
    sendJson(ctx.res, 200, formatDocAdmin(document))
  })

  router.delete('/admin/api/kb/documents/:docId', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const docId = ctx.params['docId'] ?? ''
    const expectedSpaceId = parseExpectedSpaceIdHeader(ctx)
    if (expectedSpaceId !== undefined && !canManageKbSpaceContent(me, caps, expectedSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (expectedSpaceId !== undefined && existing.document.space_id !== expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    if (!canManageKbSpaceContent(me, caps, existing.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const expectedVersion = parseExpectedVersionHeader(ctx)
    const expectedRevision = parseExpectedRevisionHeader(ctx)
    const deleted = await knowledgeStore.deleteDocument(
      docId,
      expectedSpaceId !== undefined ? undefined : existing.document.space_id,
      expectedVersion,
      {
        ...(expectedSpaceId !== undefined ? { expectedSpaceId } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    )
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'kb.document.deleted',
      target: deleted.id,
      detail: { spaceId: deleted.space_id, relPath: deleted.rel_path },
    })
    sendJson(ctx.res, 200, { ok: true })
  })

  router.get('/admin/api/kb/documents/:docId/preview', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const docId = ctx.params['docId'] ?? ''
    const found = await knowledgeStore.getDocument(docId)
    if (found === undefined || found.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (!canReadKbSpaceContent(me, caps, found.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to document denied')
    }
    await serveDocumentPreview(ctx, found.document.sha256, found.document.rel_path)
  })

  router.get('/admin/api/kb/documents/:docId/download', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const docId = ctx.params['docId'] ?? ''
    const found = await knowledgeStore.getDocument(docId)
    if (found === undefined || found.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (!canReadKbSpaceContent(me, caps, found.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to document denied')
    }
    const fileName = found.document.rel_path.split('/').at(-1) ?? found.document.title
    await knowledgeStore.streamBlob(ctx.req, ctx.res, found.document.sha256, {
      contentType: found.document.mime_type || 'application/octet-stream',
      contentDisposition: formatRfc5987Attachment(fileName),
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })

  router.post('/admin/api/kb/documents/:docId/rollback', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const docId = ctx.params['docId'] ?? ''
    const body = await readJsonObject(ctx.req)
    const expectedSpaceId = parseOptionalNonEmptyStringBody(body['expectedSpaceId'], 'invalid_kb_space')
    if (expectedSpaceId !== undefined && !canManageKbSpaceContent(me, caps, expectedSpaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const existing = await knowledgeStore.getDocument(docId)
    if (existing === undefined || existing.document.deleted_at !== null) throw new HttpError(404, 'kb_document_not_found', 'document not found')
    if (expectedSpaceId !== undefined && existing.document.space_id !== expectedSpaceId) {
      throw new HttpError(409, 'kb_version_conflict', 'document moved or space mismatch')
    }
    if (!canManageKbSpaceContent(me, caps, existing.document.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const targetVersion = body['version']
    if (typeof targetVersion !== 'number' || !Number.isInteger(targetVersion) || targetVersion < 1) {
      throw new HttpError(400, 'invalid_version', 'version must be a positive integer')
    }
    const expectedVersion = parseOptionalSafeIntBody(body['expectedVersion'], 'invalid_expected_version')
    const expectedRevision = parseOptionalSafeIntBody(body['expectedRevision'], 'invalid_expected_revision')
    const updated = await knowledgeStore.rollbackDocument(
      docId,
      targetVersion,
      expectedVersion,
      me.id,
      expectedSpaceId !== undefined ? undefined : existing.document.space_id,
      {
        ...(expectedSpaceId !== undefined ? { expectedSpaceId } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
    )
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: 'kb.document.rolled_back',
      target: updated.id,
      detail: { spaceId: updated.space_id, relPath: updated.rel_path, targetVersion, newVersion: Number(updated.current_version) },
    })
    sendJson(ctx.res, 200, formatDocAdmin(updated))
  })

  router.get('/admin/api/kb/submissions', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'secadmin') {
      throw new HttpError(403, 'kb_forbidden', 'security administrators cannot access knowledge base submissions')
    }
    const status = ctx.url.searchParams.get('status') ?? undefined
    const spaceId = ctx.url.searchParams.get('spaceId') ?? undefined
    const globalRead = canReadKbContentGlobal(me, caps)
    if (!globalRead && spaceId !== undefined && !caps.managedSpaceIds.includes(spaceId)) {
      throw new HttpError(403, 'kb_forbidden', 'access to knowledge space denied')
    }
    const submissions = await knowledgeStore.listSubmissions({
      ...(status !== undefined ? { status } : {}),
      ...(spaceId !== undefined ? { spaceId } : {}),
      ...(!globalRead ? { spaceIds: caps.managedSpaceIds } : {}),
    })
    sendJson(ctx.res, 200, { submissions })
  })

  router.get('/admin/api/kb/submissions/:id/preview', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!canReadKbSpaceContent(me, caps, sub.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    await serveDocumentPreview(ctx, sub.sha256, sub.rel_path)
  })

  router.get('/admin/api/kb/submissions/:id/download', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    const id = ctx.params['id'] ?? ''
    const sub = await knowledgeStore.getSubmission(id)
    if (sub === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!canReadKbSpaceContent(me, caps, sub.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'access to submission denied')
    }
    const fileName = sub.rel_path.split('/').at(-1) ?? sub.title
    await knowledgeStore.streamBlob(ctx.req, ctx.res, sub.sha256, {
      contentType: sub.mime_type || 'application/octet-stream',
      contentDisposition: formatRfc5987Attachment(fileName),
      frameOptions: 'DENY',
      csp: "default-src 'none'; sandbox",
    })
  })

  router.post('/admin/api/kb/submissions/:id/review', async (ctx) => {
    const { me, caps } = await requireConsoleSession(ctx)
    if (me.role === 'auditor') throw new HttpError(403, 'read_only')
    const submissionId = ctx.params['id'] ?? ''
    const existing = await knowledgeStore.getSubmission(submissionId)
    if (existing === undefined) throw new HttpError(404, 'kb_submission_not_found', 'submission not found')
    if (!canManageKbSpaceContent(me, caps, existing.space_id)) {
      throw new HttpError(403, 'kb_forbidden', 'manage permission required')
    }
    const body = await readJsonObject(ctx.req)
    const decision = body['decision'] === 'approve' ? 'approve' : body['decision'] === 'reject' ? 'reject' : undefined
    if (decision === undefined) throw new HttpError(400, 'invalid_review_decision', 'decision must be approve or reject')
    const reviewNote = typeof body['reviewNote'] === 'string' ? body['reviewNote'] : undefined
    const result = await knowledgeStore.reviewSubmission({
      submissionId,
      decision,
      ...(reviewNote !== undefined ? { reviewNote } : {}),
      reviewerId: me.id,
      expectedSpaceId: existing.space_id,
    })
    await store.audit({
      actorType: 'admin',
      actorId: me.id,
      action: decision === 'approve' ? 'kb.submission.approved' : 'kb.submission.rejected',
      target: submissionId,
      detail: { spaceId: result.submission.space_id, relPath: result.submission.rel_path },
    })
    sendJson(ctx.res, 200, {
      id: result.submission.id,
      status: result.submission.status,
      ...(result.document !== undefined ? { document: formatDocAdmin(result.document) } : {}),
    })
  })

  // ---------- console static files ----------

  const consoleDir = resolve(config.consoleDir ?? join(import.meta.dirname, '..', '..', 'console', 'dist'))
  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }
  async function serveConsole(ctx: Context): Promise<void> {
    const relative = ctx.url.pathname.replace(/^\/console\/?/, '') || 'index.html'
    const file = normalize(join(consoleDir, relative))
    if (!file.startsWith(consoleDir + sep)) throw new HttpError(404, 'not_found')
    let body: Buffer
    try { body = await readFile(file) } catch { throw new HttpError(404, 'not_found') }
    ctx.res.writeHead(200, {
      'content-type': types[extname(file)] ?? 'application/octet-stream',
      // Files are re-read from disk per request; without this header browsers
      // heuristically cache them and deployments appear not to take effect.
      'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    })
    ctx.res.end(body)
  }
  router.get('/console', ({ res }) => { redirect(res, '/console/') })
  router.get('/console/', serveConsole)
  router.get('/console/:file', serveConsole)
  router.get('/', ({ res }) => { redirect(res, '/console/') })
  router.get('/healthz', async ({ res }) => { await db.get('SELECT 1 AS ok'); sendJson(res, 200, { ok: true, version: SERVER_VERSION }) })

  let cachedOriginUrl = ''
  let cachedOrigin = ''
  const getExpectedOrigin = (): string => {
    if (cachedOriginUrl !== config.publicUrl) {
      cachedOriginUrl = config.publicUrl
      cachedOrigin = new URL(config.publicUrl).origin
    }
    return cachedOrigin
  }
  const server = createServer((req, res) => {
    securityHeaders(res)
    let url: URL
    try {
      const rawUrl = req.url ?? '/'
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.startsWith('/\\')) {
        sendJson(res, 400, { error: 'bad_request' })
        return
      }
      url = new URL(rawUrl, config.publicUrl)
      if (url.origin !== getExpectedOrigin()) {
        sendJson(res, 400, { error: 'bad_request' })
        return
      }
    } catch {
      sendJson(res, 400, { error: 'bad_request' })
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    if (url.pathname === '/app' || url.pathname.startsWith('/app/')) {
      void webProxy.handleAppHttpRequest(req, res, url).catch((error: unknown) => {
        console.error('[web-proxy]', error)
        if (!res.headersSent) {
          if (acceptsHtml(req)) {
            const lang = requestLang(req, url)
            const zh = lang === 'zh'
            sendHtml(res, 502, messagePage(
              lang,
              zh ? '云端工作区连接异常' : 'Cloud workspace connection error',
              zh ? '连接云端工作区时发生异常，请稍候刷新重试；如持续出现请联系管理员。' : 'An error occurred while connecting to your cloud workspace. Refresh shortly or contact your administrator.',
              host(),
            ))
          } else {
            sendJson(res, 502, { error: 'workspace_proxy_error' })
          }
        }
        else if (!res.writableEnded && !res.destroyed) res.destroy()
      })
      return
    }
    const found = router.match(method, url.pathname)
    if (found === 'bad_request') { sendJson(res, 400, { error: 'bad_request' }); return }
    if (found === undefined) { sendJson(res, 404, { error: 'not_found' }); return }
    if (found === 'method') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
    if (crossSiteWrite(req, url.pathname) || crossSiteDownload(req, url.pathname)) { sendJson(res, 403, { error: 'cross_site_request' }); return }
    Promise.resolve(found.handler({ req, res, url, params: found.params, method })).catch(async (error: unknown) => {
      if (res.headersSent) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (!res.destroyed && !res.closed && code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          if (error instanceof PasswordQueueFullError) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 503, { error: 'password_auth_overloaded', message: 'Too many concurrent password operations. Please try again shortly.' })
        }
        return
      }
      console.error('[server]', error)
        }
        if (!res.writableEnded && !res.destroyed) res.destroy()
        return
      }
      if (error instanceof HttpError) {
        // Browser-facing sign-in steps answer with a page; APIs answer with JSON.
        const browserStep = (method === 'GET' && (url.pathname.startsWith('/v1/auth/') || url.pathname === '/admin/login'))
          || (method === 'POST' && (url.pathname === '/v1/auth/dev' || url.pathname === '/v1/auth/password' || url.pathname === '/v1/auth/password/change' || url.pathname === '/v1/auth/device' || url.pathname === '/v1/auth/device/decision'))
        if (browserStep) {
          const lang = requestLang(req, url)
          const zh = lang === 'zh'
          const isConsole = url.pathname === '/admin/login' || error.code === 'not_an_administrator' || cookies(req)[AUTH_AUDIENCE_COOKIE] === 'console'
          let reason = zh ? SIGN_IN_ERRORS_ZH[error.code] ?? error.message : error.message
          const actions: MessageAction[] = []
          if (isConsole) {
            const consoleCopy = zh ? SIGN_IN_ERRORS_CONSOLE_ZH[error.code] : SIGN_IN_ERRORS_CONSOLE_EN[error.code]
            if (consoleCopy !== undefined) reason = consoleCopy
            const needsInit = (error.code === 'not_a_member' || error.code === 'not_an_administrator')
              && await auth.bootstrapOpen() && !(await hasActiveAdmin())
            if (needsInit) {
              reason = zh
                ? '尚未创建管理员账号。首次部署请返回控制台，使用初始管理员令牌登录并创建首位管理员。'
                : 'No administrator account exists yet. Return to the console and sign in with the bootstrap token to create the first administrator.'
              actions.push(
                { label: zh ? '使用初始管理员令牌登录' : 'Sign in with bootstrap token', href: '/console/', primary: true },
                { label: zh ? '重新登录' : 'Try again', href: '/admin/login' },
              )
            } else {
              const retryLabel = error.code === 'not_an_administrator' || error.code === 'not_a_member' || error.code === 'email_unverified'
                ? (zh ? '换其他账号登录' : 'Sign in with another account')
                : (zh ? '重新登录' : 'Try again')
              actions.push(
                { label: retryLabel, href: '/admin/login', primary: true },
                { label: zh ? '返回控制台' : 'Back to console', href: '/console/' },
              )
            }
          }
          sendHtml(res, error.status, messagePage(lang, zh ? '登录没有完成' : 'Sign-in did not complete', reason, host(), actions))
        }
        else {
          if (error.status === 413 && !req.complete) {
            // Drain bounded in-flight bytes before answering 413 so Node's HTTP server
            // does not tear down an unread socket with TCP RST (notably on Windows loopback).
            const drained = req.destroyed
              ? false
              : await new Promise<boolean>((resolve) => {
                  let discarded = 0
                  const maxDrainBytes = 2 * 1024 * 1024
                  let settled = false
                  const finish = (ok: boolean): void => {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    req.off('data', onData)
                    req.off('end', onEnd)
                    req.off('close', onClose)
                    req.off('error', onClose)
                    if (!ok && !req.destroyed) req.pause()
                    resolve(ok)
                  }
                  const onEnd = (): void => { finish(true) }
                  const onClose = (): void => { finish(false) }
                  const onData = (chunk: Buffer): void => {
                    discarded += chunk.length
                    if (discarded > maxDrainBytes) finish(false)
                  }
                  const timer = setTimeout(() => { finish(false) }, 500)
                  timer.unref()
                  req.on('data', onData)
                  req.once('end', onEnd)
                  req.once('close', onClose)
                  req.once('error', onClose)
                  req.resume()
                })
            if (!drained) {
              res.setHeader('connection', 'close')
              res.once('finish', () => { if (!req.destroyed) req.destroy() })
            }
          }
          if (!res.headersSent && !res.destroyed) {
            sendJson(res, error.status, { error: error.code, message: error.message, ...error.detail })
          }
        }
        return
      }
      if (error instanceof PasswordQueueFullError) {
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 503, { error: 'password_auth_overloaded', message: 'Too many concurrent password operations. Please try again shortly.' })
        }
        return
      }
      console.error('[server]', error)
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal' })
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy()
      }
    }).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' })
      else if (!res.writableEnded && !res.destroyed) res.destroy()
    })
  })
  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url ?? '/'
    const isVnc = rawUrl.startsWith('/v1/computer-nodes/') && rawUrl.includes('/vnc')
    const handler = isVnc
      ? webProxy.handleVncUpgrade(req, socket, head)
      : webProxy.handleAppUpgrade(req, socket, head)
    void handler.catch((error: unknown) => {
      console.error(isVnc ? '[web-proxy:vnc-upgrade]' : '[web-proxy:upgrade]', error)
      if (!socket.destroyed) socket.destroy()
    })
  })
  // Keep idle HTTP/1.1 sockets open longer than client/proxy reuse windows
  // (e.g. Docker Desktop port forwarding), avoiding 5s FIN races.
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 70_000
  server.requestTimeout = 300_000

  return {
    server, store, metering, market, runtimePacks, clientReleases, auth, composer, securityStore, automationStore, approvalStore, imStore, imOutbound, imDispatch, webWorkspaceStore, webProxy, scheduler, revisionNotifier,
    reconcileWorkspacesNow: reconcileWorkspaceRuntimes,
    runWorkspaceRetentionNow: runWorkspaceRetention,
    get directory() { return directory },
    signInSummary: async () => {
      const [tenant, bootstrapOpen] = await Promise.all([store.tenant(), auth.bootstrapOpen()])
      const methods: StartupSignInSummary['methods'] = []
      const dir = activeDirectoryConfig()
      if (dir !== undefined) methods.push({ id: dir.kind, source: storedIdentity.directory !== undefined ? 'database' : 'env' })
      if (activeOidcConfig() !== undefined) methods.push({ id: 'oidc', source: storedIdentity.oidc !== undefined ? 'database' : 'env' })
      const mode = passwordLoginModeOf(tenant)
      if (mode !== 'off') methods.push({ id: 'password', source: 'database', detail: mode })
      if (config.devLogin) methods.push({ id: 'dev', source: 'env' })
      if (bootstrapOpen) methods.push({ id: 'bootstrap', source: 'bootstrap' })
      return {
        methods,
        devLogin: config.devLogin,
        hasFormal: dir !== undefined || activeOidcConfig() !== undefined || mode !== 'off',
        bootstrapOpen,
      }
    },
    listen: () => new Promise((resolve) => {
      server.listen(config.port, config.host, () => {
        const address = server.address()
        resolve('http://' + (config.host === '0.0.0.0' ? '127.0.0.1' : config.host) + ':' + String(typeof address === 'object' && address !== null ? address.port : config.port))
      })
    }),
    close: async () => {
      shuttingDown = true
      for (const timer of escalationFallbackTimers.values()) clearTimeout(timer)
      escalationFallbackTimers.clear()
      webProxy.closeAll()
      for (const wake of [...activeWatchWakers]) wake()
      clearInterval(usedProofsTimer)
      unsubscribeCacheInvalidation?.()
      await revisionNotifier.close()
      const closing = new Promise<void>(resolve => { server.close(() => { resolve() }) })
      // Long polls wake immediately; idle keep-alive sockets close now so no new identity writes enqueue.
      server.closeIdleConnections()
      await closing
      await scheduler.stop()
      await imOutbound.stopWorker()
      imProvisionSessions.clear()
      await stopRetention()
      await identityChain
      await directory?.stop()
      await webProxy.drainInFlightOps(10_000)
      if (inFlightEscalations.size > 0) {
        let escTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.allSettled([...inFlightEscalations.values()]),
          new Promise<void>((resolve) => {
            escTimer = setTimeout(resolve, 10_000)
            escTimer.unref()
          }),
        ]).finally(() => {
          if (escTimer !== undefined) clearTimeout(escTimer)
        })
      }
      await browserGateway.shutdown()
      await metering.flush()
      await flushAudit(db, store.tenantId)
      await db.close()
    },
  }
}
