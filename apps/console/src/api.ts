// Server access and the vocabulary shared by every page.
import { lang, t, tf } from './i18n.ts'
import type { ConsoleDeviceRecord, DeviceStateKey, RoleName } from './types.ts'

export * from './api-labels.ts'

export type UnauthorizedHandler = (path: string, code?: string) => void

export class ApiError extends Error {
  status: number
  code?: string
  currentVersion?: number
  profiles?: unknown[]
  lockedMinutes?: number

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    if (code !== undefined) this.code = code
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}

export function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

let unauthorizedHandler: UnauthorizedHandler | null = null
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = typeof handler === 'function' ? handler : null
}

export function handleUnauthorized(path: string, code?: string): void {
  if (unauthorizedHandler) unauthorizedHandler(path, code)
}

interface RawErrorPayload {
  error?: unknown
  message?: unknown
  currentVersion?: unknown
  profiles?: unknown
  lockedMinutes?: unknown
}

function asErrorPayload(data: unknown): RawErrorPayload | null {
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? data as RawErrorPayload
    : null
}

function formatByteLimit(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  const mb = bytes / (1024 * 1024)
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
}

export function mapApiError(data: unknown, status: number): ApiError {
  const payload = asErrorPayload(data)
  const code = typeof payload?.error === 'string' ? payload.error : undefined
  const messageText = typeof payload?.message === 'string' ? payload.message : undefined
  let known = code !== undefined ? KNOWN_ERRORS[code] : undefined
  if (code === 'kb_file_too_large' && messageText !== undefined) {
    const match = /\blimit of (\d+) bytes\b/i.exec(messageText)
    if (match?.[1] !== undefined) {
      const limitBytes = Number(match[1])
      if (Number.isFinite(limitBytes) && limitBytes > 0) {
        known = tf('文件体积超过单文件上限（{limit}）', { limit: formatByteLimit(limitBytes) })
      }
    }
  }
  const message = known ?? (messageText && messageText !== code ? messageText : describeError(code, status))
  const error = new ApiError(message, status, code)
  if (payload !== null && typeof payload.currentVersion === 'number') error.currentVersion = payload.currentVersion
  if (payload !== null && Array.isArray(payload.profiles)) error.profiles = payload.profiles
  if (payload !== null && typeof payload.lockedMinutes === 'number') error.lockedMinutes = payload.lockedMinutes
  return error
}

const DEFAULT_API_TIMEOUT_MS = 30_000

export interface RequestSignalHandle {
  signal: AbortSignal | undefined
  cleanup: () => void
  isTimeout: () => boolean
}

export function createRequestSignal(externalSignal?: AbortSignal, timeoutMs?: number): RequestSignalHandle {
  const hasTimeout = typeof timeoutMs === 'number' && timeoutMs > 0
  if (!externalSignal && !hasTimeout) return { signal: undefined, cleanup: () => {}, isTimeout: () => false }
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const onAbort = () => {
    controller.abort(externalSignal?.reason)
  }
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true })
    }
  }
  if (hasTimeout && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('timeout'))
    }, timeoutMs)
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer)
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort)
    },
    isTimeout: () => timedOut,
  }
}

export interface ApiRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
  options: ApiRequestOptions = {},
): Promise<T> {
  const { signal: externalSignal, timeoutMs = DEFAULT_API_TIMEOUT_MS } = options
  const reqSignal = createRequestSignal(externalSignal, timeoutMs)
  let response: Response
  let text: string
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': typeof body === 'string' ? 'text/csv' : 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      signal: reqSignal.signal,
    })
    text = await response.text()
  } catch (error) {
    if (reqSignal.isTimeout()) {
      throw new ApiError(t('请求超时，请检查网络连接后重试'), 0, 'timeout')
    }
    throw error
  } finally {
    reqSignal.cleanup()
  }
  let data: unknown = null
  try {
    data = text === '' ? null : JSON.parse(text)
  } catch {
    data = null
  }
  if (!response.ok) {
    const payload = asErrorPayload(data)
    const code = typeof payload?.error === 'string' ? payload.error : undefined
    if (response.status === 401 && unauthorizedHandler) unauthorizedHandler(path, code)
    throw mapApiError(data, response.status)
  }
  return data as T
}

export async function apiBinary<T = Record<string, unknown>>(
  method: string,
  path: string,
  body: BodyInit,
  contentType = 'application/gzip',
  extraHeaders?: Record<string, string>,
  options: ApiRequestOptions = {},
): Promise<T> {
  const baseHeaders: Record<string, string> = typeof FormData !== 'undefined' && body instanceof FormData
    ? {}
    : { 'content-type': contentType }
  const headers: Record<string, string> = extraHeaders ? { ...baseHeaders, ...extraHeaders } : baseHeaders
  const { signal: externalSignal, timeoutMs = 0 } = options
  const reqSignal = createRequestSignal(externalSignal, timeoutMs)
  let response: Response
  let text: string
  try {
    response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body,
      signal: reqSignal.signal,
    })
    text = await response.text()
  } catch (error) {
    if (reqSignal.isTimeout()) {
      throw new ApiError(t('上传或请求超时，请检查网络连接后重试'), 0, 'timeout')
    }
    throw error
  } finally {
    reqSignal.cleanup()
  }
  let data: unknown = null
  try {
    data = text === '' ? null : JSON.parse(text)
  } catch {
    data = null
  }
  if (!response.ok) {
    const payload = asErrorPayload(data)
    const code = typeof payload?.error === 'string' ? payload.error : undefined
    if (response.status === 401 && unauthorizedHandler) unauthorizedHandler(path, code)
    throw mapApiError(data, response.status)
  }
  return data as T
}

function tryDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch (_malformedUri) {
    // Malformed percent-encoding falls back to plain filename parameter below.
    return null
  }
}

function parseContentDispositionFilename(header: string | null): string {
  if (typeof header !== 'string' || header === '') return ''
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(header)
  if (utf8Match?.[1]) {
    const decoded = tryDecodeUriComponent(utf8Match[1])
    if (decoded !== null) return decoded
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header)
  return (plainMatch?.[1] ?? plainMatch?.[2] ?? '').trim()
}

function triggerAnchorDownload(href: string, filename: string): void {
  const link = document.createElement('a')
  link.href = href
  if (filename) link.download = filename
  link.className = 'visually-hidden'
  document.body.append(link)
  link.click()
  link.remove()
}

/** Fetch small/medium exports through 401 handling before triggering a Blob download. */
export async function apiDownload(path: string, fallbackFilename = ''): Promise<void> {
  const response = await fetch(path, { credentials: 'same-origin' })
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => null)
    const payload = asErrorPayload(data)
    if (response.status === 401) handleUnauthorized(path, typeof payload?.error === 'string' ? payload.error : undefined)
    throw mapApiError(data, response.status)
  }
  const filename = parseContentDispositionFilename(response.headers.get('content-disposition')) || fallbackFilename
  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  triggerAnchorDownload(url, filename)
  setTimeout(() => { URL.revokeObjectURL(url) }, 1000)
}

const activeDownloadTriggers = new WeakSet<HTMLElement>()

/** Prevent duplicate concurrent downloads triggered by repeated clicks on an anchor or menu action. */
export async function guardDownload<T>(triggerEl: HTMLElement | null | undefined, task: () => Promise<T>): Promise<T | undefined> {
  if (triggerEl && activeDownloadTriggers.has(triggerEl)) return undefined
  if (triggerEl) {
    activeDownloadTriggers.add(triggerEl)
    triggerEl.setAttribute('aria-busy', 'true')
    triggerEl.dataset.downloading = '1'
  }
  try {
    return await task()
  } finally {
    if (triggerEl) {
      activeDownloadTriggers.delete(triggerEl)
      triggerEl.removeAttribute('aria-busy')
      Reflect.deleteProperty(triggerEl.dataset, 'downloading')
    }
  }
}

/** Verify the console session before starting a native streaming download for large files. */
export async function verifiedDownload(path: string, filename = ''): Promise<void> {
  await api('GET', '/admin/api/me')
  triggerAnchorDownload(path, filename)
}

const KNOWN_ERRORS: Record<string, string> = {
  invalid_token: t('初始令牌不正确，请核对服务端环境变量 DSMATRIX_BOOTSTRAP_TOKEN'),
  skill_id_taken: t('此 Skill ID 已存在，请换一个 ID 或打开已有 Skill 编辑'),
  binding_conflict: t('场景包分配已被其他操作更新，请刷新页面后重试'),
  mcp_credentials_changed_target: t('MCP 的连接目标已修改，请重新填写凭据'),
  bootstrap_closed: t('已有管理员使用企业账号登录，初始令牌已失效，请改用企业账号登录'),
  invalid_package: t('安装包格式无效，请上传通过 npm pack 或 pnpm pack 打包的 .tgz 文件'),
  not_dsh_plugin: t('该安装包不是有效的 DSH 插件（package.json 缺少 dsh.bundle 声明）'),
  package_too_large: t('安装包体积超过服务端允许的上限'),
  body_too_large: t('上传文件体积超过服务端允许的上限'),
  csv_too_many_rows: t('CSV 超过 5000 行上限，请拆分后导入'),
  package_name_mismatch: t('上传的插件包名与当前更新的插件不一致'),
  plugin_in_use: t('该插件仍被场景包设为必装，请先从相关场景包移除，或确认同步移除后下架'),
  invalid_runtime_pack: t('运行时包格式无效，请上传通过构建脚本生成的 .zip 文件（必须包含有效的 runtime.json）'),
  runtime_pack_not_found: t('未找到指定的托管运行时包'),
  runtime_pack_in_use: t('该运行时包仍被场景包引用，请先从相关场景包移除或确认强制删除'),
  invalid_client_update_mode: t('客户端更新源模式无效'),
  invalid_client_update_auto_check: t('自动检查更新设置无效'),
  invalid_client_update_force: t('强制升级设置无效'),
  invalid_client_update_min_version: t('最低客户端版本号格式无效（例如 0.11.0）'),
  invalid_release_version: t('客户端版本号格式无效（例如 0.11.0）'),
  invalid_client_platform: t('不支持的目标平台'),
  invalid_client_installer: t('客户端安装包格式与所选平台不匹配或文件为空'),
  client_release_not_found: t('未找到指定的客户端版本'),
  client_asset_not_found: t('未找到指定的客户端安装包'),
  client_release_no_assets: t('该版本尚未上传任何有效的安装包，无法发布'),
  client_release_is_published: t('当前正在发布的版本不能直接删除，请先取消发布或切换至其他版本'),
  client_release_published_empty: t('当前正在发布的版本至少需要保留一个平台安装包；如需停用请先取消发布'),
  session_idle_expired: t('长时间未活跃，登录状态已自动退出，请重新登录'),
  invalid_max_devices_per_user: t('单人最大设备数须为 0（不限）或 1–100 的整数'),
  invalid_device_limit_policy: t('设备超限策略无效'),
  invalid_idle_timeout_enabled: t('静默超时开关无效'),
  invalid_idle_timeout_minutes: t('静默超时时长须为 15–1440 分钟的整数'),
  orchestrator_not_configured: t('服务端尚未配置云端工作区编排服务（DSMATRIX_ORCHESTRATOR_URL）'),
  workspace_not_found: t('未找到指定的云端工作区'),
  workspace_capacity_exceeded: t('当前活跃云端工作区数量已达上限，请稍后重试或先休眠闲置工作区'),
  invalid_password_login_enabled: t('账号密码登录开关无效'),
  invalid_password_login_mode: t('账号密码登录策略无效'),
  invalid_device_kind: t('终端形态筛选参数无效'),
  password_login_mode_required: t('当前处于「仅管理员应急」模式，请使用三态密码登录策略明确变更，避免旧字段误降级'),
  last_sign_in_method: t('至少需保留一种正式登录方式，无法关闭当前唯一的登录方式'),
  kb_space_in_use: t('该知识库仍被活跃场景包引用，请先从相关场景包移除后再归档'),
  kb_slug_exists: t('知识库标识已被使用，请换一个标识'),
  kb_path_conflict: t('目标路径与已有文件或目录前缀冲突'),
  kb_space_doc_limit: t('该知识库文档数量已达上限'),
  kb_folder_not_found: t('未找到指定的知识库目录'),
  kb_folder_not_empty: t('目录内仍包含文档，请勾选递归删除或先清空目录'),
  invalid_kb_folder_rename: t('目标目录前缀无效或与原目录相同'),
  kb_project_space_profile_forbidden: t('不能将已关联活跃场景包的目录移动到项目知识库'),
  kb_folder_profile_rewrite_forbidden: t('该目录已关联生效场景包，仅全量管理员可跨知识库移动'),
  kb_quota_exceeded: t('已超出企业知识库总存储配额，请清理历史文件或调高配额'),
  kb_space_quota_exceeded: t('已超出该知识库的容量上限，请清理文件或调高单库配额'),
  kb_creator_space_limit: t('已达到允许自助创建知识库的数量上限'),
  kb_cross_dept_forbidden: t('当前策略禁止跨部门授权，请选择本部门及子部门成员'),
  kb_manage_delegation_forbidden: t('仅安全保密管理员或全局管理员可调整知识库管理员'),
  invalid_kb_space_quota: t('单库容量上限须留空或在允许范围内'),
  invalid_kb_retention_days: t('文档自动过期天数须留空或为 1–3650 的整数'),
  three_admin_roles_incomplete: t('开启三员分立须至少各有 1 位在职系统管理员、安全保密管理员和安全审计员，且无残留普通管理员'),
  three_admin_disable_requires_cli: t('三员分立模式下禁止通过控制台单人关闭，请在服务端离线执行 dsmatrix-server disable-three-admin'),
  upstream_credentials_changed_target: t('更改模型上游服务地址时必须重新输入 API Key'),
  oidc_credentials_changed_target: t('更改 OIDC 签发者地址（Issuer）时必须重新输入 Client Secret'),
  last_sysadmin: t('三员分立模式下至少需要保留一位在职系统管理员'),
  last_secadmin: t('三员分立模式下至少需要保留一位在职安全保密管理员'),
  last_auditor: t('三员分立模式下至少需要保留一位在职安全审计员'),
  system_role_required: t('该操作需要系统管理员权限'),
  security_role_required: t('该操作需要安全保密管理员权限'),
  audit_role_required: t('三员分立模式下仅安全审计员可查看审计日志'),
  kb_manager_scope_only: t('当前账号仅被委派管理指定知识库'),
  admin_role_disabled_in_three_admin_mode: t('三员分立模式下禁止授予普通管理员角色，请选择三员角色'),
  kb_file_too_large: t('文件体积超过单文件上限'),
  kb_version_conflict: t('文档已被其他成员修改，请刷新后重试'),
  kb_submission_limit: t('待审核投稿数量或容量已达上限'),
  kb_contributions_disabled: t('该知识库已关闭员工共享投稿'),
  kb_preview_unsupported: t('该文件类型或体积暂不支持在线预览，请下载查看'),
  kb_submission_already_reviewed: t('该投稿已审核完成，无法重复操作'),
  invalid_kb_slug: t('知识库标识格式不合法或使用了保留名称'),
  invalid_kb_path: t('目标路径不合法（禁止绝对路径、..、Windows 非法字符或保留名）'),
  invalid_kb_name: t('知识库名称须为 1–120 个字符'),
  invalid_kb_quota: t('存储配额超出允许范围'),
  invalid_kb_max_file: t('单文件上限须在 1 KB 到 500 MB 之间'),
  invalid_kb_tags: t('标签格式不合法'),
  invalid_kb_permission: t('权限规则格式不合法（不支持为全员授予维护权限）'),
  invalid_kb_header: t('请求头元数据编码不合法'),
  kb_space_not_found: t('未找到指定的知识库'),
  kb_space_archived: t('该知识库已归档，无法修改文档'),
  kb_space_limit_reached: t('活跃知识库数量已达 200 个上限'),
  kb_document_not_found: t('未找到指定的知识文档'),
  kb_version_not_found: t('未找到指定的文档版本'),
  kb_preview_too_large: t('文本文件超过 1 MB 在线预览上限，请下载查看'),
  kb_submission_not_found: t('未找到指定的共享投稿'),
  kb_blob_not_found: t('未找到对应的文件内容对象'),
  kb_storage_full: t('知识库存储挂载卷剩余空间不足，请扩容磁盘或清理文件'),
  kb_storage_unwritable: t('知识库存储目录不可写，请检查服务端 DSMATRIX_KNOWLEDGE_DIR 配置与目录权限'),
  kb_self_delegation_forbidden: t('安全保密管理员不可为本人或本部门授予知识库管理权限'),
  kb_forbidden: t('无权访问该知识库或文档'),
  member_content_private: t('该内容属于员工个人任务，按隐私隔离策略仅对所属成员本人开放'),
  last_password_admin: t('当前未配置企业 SSO，不能移除最后一位仍可凭本地密码登录的活跃管理员'),
  sign_in_method_unverified: t('不能移除最后一个已验证的正式登录路径；请保留密码应急通道，或确保仍有活跃管理员已通过当前 SSO 配置成功登录'),
  sso_reverification_required: t('密码应急通道不可用，不能替换最后一个已验证的 SSO 配置；请先启用「仅管理员应急」密码登录并设置管理员密码'),
  invalid_credentials: t('邮箱或密码错误'),
  not_an_administrator: t('只有管理员、审计员或获委派的知识库管理员可以打开控制台'),
  user_disabled: t('该账号已被停用，请联系组织管理员'),
  password_mismatch: t('两次输入的新密码不一致'),
  email_required_for_password: t('设置密码前请先为成员配置邮箱'),
  password_too_weak: t('密码须为 8–128 位，且同时包含英文字母与数字'),
  invalid_current_password: t('当前密码不正确'),
  password_unchanged: t('新密码不能与当前密码相同'),
  password_not_set: t('当前账号未设置本地密码'),
  password_login_disabled: t('当前组织未启用账号密码登录'),
  account_locked: t('连续输错密码次数过多，账号已暂时锁定'),
  session_already_bound: t('当前会话已绑定其他活跃设备，请刷新后重试'),
  service_account_not_found: t('未找到该服务账号'),
  service_account_operation_forbidden: t('服务账号不支持该个人成员操作'),
  service_account_disabled: t('该服务账号已停用，无法触发运行'),
  service_account_owner_required: t('请为服务账号指定一名在职成员作为责任人'),
  owner_must_be_active_human: t('服务账号责任人必须是在职成员'),
  invalid_owner_user: t('执行身份账号不存在、已停用或不是有效的服务账号'),
  service_account_email_header_incompatible: t('服务账号无邮箱，无法关联必填 user.email 身份头的代理 MCP'),
  runner_token_invalid: t('节点注册令牌无效或已撤销'),
  runner_token_expired: t('节点注册令牌已过期'),
  runner_token_exhausted: t('节点注册令牌已达到使用次数上限'),
  runner_token_department_missing: t('该注册令牌绑定的部门已删除，请撤销后重新签发'),
  runner_token_not_found: t('未找到该注册令牌'),
  runner_not_found: t('未找到该执行节点'),
  runner_revoked: t('该执行节点已被吊销'),
  runner_already_revoked: t('已吊销的执行节点不可修改或重新启用'),
  runner_labels_not_allowed: t('节点声明的标签超出注册令牌允许范围'),
  department_not_found: t('目标部门不存在或已被删除'),
  invalid_runner_patch: t('执行节点更新参数无效，且吊销时不可同时调整作用域'),
  invalid_department_id: t('部门 ID 格式无效'),
  invalid_max_uses: t('最大注册次数须为 1–1000 的正整数'),
  invalid_labels: t('节点标签格式无效，仅支持小写字母、数字及 . _ : -'),
  schedule_not_found: t('未找到该定时任务'),
  invalid_schedule_kind: t('不支持的调度类型'),
  invalid_schedule_expr: t('调度表达式格式无效，请检查后重试'),
  schedule_no_future_run: t('该启用规则没有未来触发时间，请调整规则或先停用后再保存'),
  invalid_time_zone: t('时区标识无效，请填写有效的 IANA 时区名称'),
  invalid_prompt: t('任务指令须为 1–64000 个字符'),
  invalid_permission_mode: t('权限模式无效，或严格安全等级下禁止完全访问'),
  invalid_security_profile: t('安全防护等级无效'),
  invalid_overlap_policy: t('重叠策略无效'),
  invalid_max_concurrency: t('最大并发数须为 1–20 的整数'),
  invalid_max_attempts: t('最大尝试次数须为 1–5 的整数'),
  invalid_timeout_seconds: t('超时时间须为 30–86400 秒的整数'),
  invalid_notify_policy: t('通知策略无效'),
  kb_archive_forbidden: t('当前操作者对所选归档知识库或目录缺少维护权限'),
  run_not_found: t('未找到该运行记录'),
  lease_expired_or_mismatch: t('任务执行权已过期或已被其他节点接管'),
  artifact_not_found: t('未找到该输出文件'),
  artifact_blob_not_found: t('未找到输出文件数据'),
  artifact_too_large: t('输出文件超过 100 MB 单文件上限'),
  artifact_limit_exceeded: t('单次运行输出文件数量已达上限'),
  invalid_artifact_path: t('输出文件路径格式无效'),
  invalid_content_sha256: t('输出文件 SHA-256 校验头格式无效'),
  sha256_mismatch: t('输出文件内容哈希与校验头不匹配'),
  kb_run_read_only: t('运行级知识库令牌仅限只读检索与读取'),
  approval_not_found: t('未找到该审批或接管请求'),
  approval_already_decided: t('该审批请求已处理完成，无法重复操作'),
  approval_expired: t('该审批请求已过期失效'),
  approval_forbidden: t('当前角色无权处理审批或接管请求'),
  auditor_readonly: t('安全审计员仅支持只读查看，无权执行写操作'),
  invalid_decision_action: t('审批决定操作类型无效'),
  invalid_im_binding: t('IM 渠道绑定参数无效，请检查渠道类型与会话 ID'),
  invalid_im_provider: t('不支持的 IM 渠道平台'),
  invalid_target_kind: t('不支持的 IM 绑定目标类型'),
  invalid_external_chat_id: t('外部会话 ID 格式无效'),
  invalid_target_user: t('关联成员不存在或已停用'),
  target_device_required: t('目标类型为电脑节点时必须填写目标设备 ID'),
  target_device_not_found: t('未找到指定的目标电脑节点设备'),
  target_job_required: t('目标类型为企业定时任务时必须选择定时任务'),
  im_binding_not_found: t('未找到指定的 IM 渠道绑定'),
  im_binding_conflict: t('该 IM 渠道会话已存在绑定记录'),
  target_device_unavailable: t('目标电脑节点离线或未开启远程派单'),
  remote_dispatch_disabled: t('目标电脑节点未开启远程派单'),
  web_managed_locked: t('云端工作区受组织锁定，无法执行该操作'),
  forbidden: t('当前角色无权执行该操作'),
  virtual_desktop_image_not_configured: t('服务端尚未配置虚拟桌面镜像（DSMATRIX_VIRTUAL_DESKTOP_IMAGE）'),
  workspace_kind_invalid: t('工作区类型无效'),
  invalid_workspace_kind: t('工作区类型无效'),
  invalid_workspace_patch: t('请提供需要更新的工作区类型或锁定状态'),
  invalid_workspace_lock: t('工作区锁定参数无效'),
  cloud_execution_disabled: t('当前场景包策略已停用云端工作区执行'),
  workspace_escalation_forbidden: t('当前策略禁止自动升级至云端虚拟桌面'),
  workspace_kind_locked: t('该工作区类型已被管理员锁定，无法自动升级'),
  workspace_already_escalating: t('工作区正在升级切换中，请稍候'),
  workspace_already_virtual_desktop: t('该工作区当前已是云端虚拟桌面'),
  workspace_escalation_limit_reached: t('单条任务链仅允许自动升级一次'),
  workspace_busy: t('工作区存在运行中的任务、待审批请求或活跃接管会话，暂无法切换类型'),
  workspace_tier_quota_exceeded: t('当前活跃云端虚拟桌面数量已达上限，请稍后重试'),
  browser_pool_not_configured: t('服务端尚未配置云端隔离浏览器服务'),
  browser_pool_forbidden: t('当前策略禁止使用云端隔离浏览器'),
  browser_pool_quota_exceeded: t('云端隔离浏览器并发会话数已达上限，请稍后重试'),
  browser_session_forbidden: t('无权访问该浏览器会话或会话已过期'),
  session_requires_enrolled_device: t('云端工作区尚未完成首次初始化，暂不支持挂载已有会话'),
}

const ALL_ERROR_DESCRIPTIONS: Record<string, string> = {
  ...KNOWN_ERRORS,
  unauthorized: t('登录状态已过期，请重新登录'),
  read_only: t('审计员仅支持查看，无法修改配置'),
  invalid_profile: t('场景包配置格式有误，请检查后重试'),
  invalid_base_version: t('版本信息无效，请刷新页面后重试'),
  profile_conflict: t('该场景包已被其他管理员更新，请刷新核对后再保存'),
  schedule_conflict: t('该定时任务已被其他操作修改，请刷新后重试'),
  invalid_schedule_version: t('定时任务版本信息无效，请刷新页面后重试'),
  profile_not_found: t('未找到该场景包'),
  profile_in_use: t('该场景包仍有生效分配，请先在「分配与生效」中移除所有分配后再归档'),
  profile_archived: t('该场景包已归档，请先恢复后再编辑或分配'),
  profile_name_taken: t('已存在同名场景包，请使用其他名称'),
  user_not_found: t('未找到该成员'),
  invalid_name: t('请填写姓名'),
  invalid_email: t('邮箱格式不正确，例如 name@example.com'),
  invalid_role: t('成员角色无效，请选择有效的角色'),
  managed_by_directory: t('姓名、邮箱和部门由企业通讯录同步，请在企业通讯录中修改'),
  no_directory: t('尚未接入企业通讯录'),
  email_taken: t('该邮箱已被其他成员使用'),
  parent_not_found: t('未找到上级部门'),
  upstream_in_use: t('仍有模型归属该服务商，请先修改或删除相关模型'),
  upstream_not_found: t('未找到该模型服务商'),
  invalid_base_url: t('接口地址格式不正确，请以 http:// 或 https:// 开头'),
  invalid_model_id: t('模型 ID 须以字母或数字开头，仅支持字母、数字和 . _ : / @ -，最长 100 个字符'),
  model_id_taken: t('该模型 ID 已存在'),
  model_in_use: t('该模型仍被场景包或额度备用规则使用，请先移除引用后再删除'),
  invalid_price: t('单价必须为 0 或正数'),
  invalid_amount: t('上限必须大于 0'),
  invalid_scope_id: t('请选择部门或成员'),
  invalid_fallback_model: t('请选择超限后切换的备用模型'),
  builtin_upstream: t('默认服务商由服务端环境变量配置，无法在此修改'),
  invalid_url: t('地址格式不正确，请以 http:// 或 https:// 开头'),
  source_exists: t('该插件来源已存在'),
  source_not_found: t('未找到该插件来源'),
  index_unreachable: t('无法读取插件索引，请检查地址与服务端网络'),
  invalid_index: t('该地址返回的不是有效的 DSH 插件索引（format 1）'),
  plugin_not_in_source: t('该来源中已无此插件，请先刷新来源'),
  version_not_in_source: t('该来源中未找到此版本，请先刷新来源'),
  invalid_plugin_name: t('包名格式不正确，例如 my-plugin 或 @team/my-plugin'),
  invalid_plugin_version: t('请填写精确版本号（如 1.2.0）；Git 来源需填写 https 仓库地址与 40 位 Commit 哈希'),
  invalid_homepage: t('主页地址请以 http:// 或 https:// 开头'),
  plugin_not_found: t('未找到该插件'),
  invalid_registry: t('npm 镜像地址格式不正确，请以 http:// 或 https:// 开头且不要包含用户名、密码或参数'),
  invalid_fallback_registries: t('备用 npm 镜像地址列表无效，请填写有效的 http:// 或 https:// 地址'),
  invalid_title: t('请填写名称'),
  invalid_distribution: t('请选择下发方式'),
  invalid_skill: t('Skill 配置有误，请检查后重试'),
  invalid_skill_batch: t('批量导入数据无效（单批最多 100 个 Skill，且须包含有效内容）'),
  duplicate_skill_id: t('批量导入中包含重复的 Skill ID'),
  invalid_conflict_policy: t('批量导入冲突策略无效'),
  skill_not_found: t('未找到该 Skill'),
  skill_already_exists: t('公司 Skill 库中已存在同名 Skill，如需替换请确认覆盖'),
  too_many_pending_submissions: t('待审核的 Skill 投稿数量已达上限，请先处理现有投稿'),
  submission_not_found: t('未找到该 Skill 投稿记录'),
  submission_already_reviewed: t('该 Skill 投稿已审核处理，请刷新查看最新状态'),
  preset_skill_not_found: t('未找到该预置 Skill'),
  invalid_preset_ids: t('请选择要导入的预置 Skill'),
  unknown_preset_skill: t('包含未知的预置 Skill，请刷新页面后重试'),
  invalid_mcp: t('MCP 配置有误，请检查后重试'),
  mcp_not_found: t('未找到该 MCP 服务'),
  mcp_already_exists: t('MCP ID 已存在，请换一个 ID 或在列表编辑'),
  mcp_not_optional: t('该 MCP 为全员下发，无法单独取消'),
  mcp_proxy_requires_http: t('仅远程 Streamable HTTP 类型的 MCP 支持开启服务端代理'),
  mcp_proxy_requires_direct_gateway: t('仅内置托管模式（DSMATRIX_GATEWAY=direct）支持 MCP 服务端代理'),
  invalid_target_type: t('请选择有效的管控对象'),
  invalid_target_id: t('未找到目标 MCP 服务'),
  invalid_metric: t('MCP 额度仅支持按调用次数统计'),
  invalid_action: t('MCP 额度仅支持超限拦截'),
  invalid_organization_name: t('请填写 1–120 个字符的组织名称'),
  invalid_allow_personal: t('个人模式设置无效，请刷新页面后重试'),
  invalid_identity_config: t('请完整填写接入所需的必填凭据'),
  invalid_oidc_issuer: t('OIDC Issuer 须使用 https://；仅本机开发或已放行的内网地址可使用 http://，且不能包含凭据、查询参数或锚点'),
  invalid_attributes: t('扩展属性格式有误，键名须以字母开头（仅含字母、数字和 . _ -），单值不超过 256 字符'),
  invalid_oidc_claims: t('OIDC 字段映射配置格式有误，请检查属性名或声明路径'),
  invalid_identity_headers: t('身份头转发规则格式有误，请检查 Header 名称或模板变量'),
  mcp_identity_headers_require_proxy: t('仅开启服务端代理的 MCP 支持透传员工身份头'),
  ambiguous_identity: t('存在多个匹配同一属性的成员，请检查扩展属性是否重复'),
  identity_conflict: t('匹配到的成员已关联其他登录账号，请联系管理员核对'),
  identity_attribute_missing: t('当前成员缺少该 MCP 所需的必填身份属性'),
  identity_provider_switch: t('已存在由其他通讯录同步的成员或部门。为避免重复创建组织架构，无法直接切换服务商，请先按迁移指引清理或转移旧数据'),
  cannot_disable_self: t('不能停用当前登录的账号'),
  cannot_demote_self: t('不能取消自己的管理员角色'),
  last_admin: t('组织至少需要保留一位在职管理员'),
  invalid_kb_space_type: t('知识库类型无效，仅支持部门知识库或项目知识库'),
  invalid_kb_folder_path: t('文件夹路径不合法'),
  kb_project_space_user_only: t('项目知识库仅支持指定具体成员，不支持全员或部门动态授权'),
  kb_project_space_profile_forbidden: t('项目知识库禁止与场景包关联，请在项目知识库成员池中管理访问范围'),
  kb_folder_perms_client_managed: t('文件夹级分享人权限已移至桌面客户端，由知识库管理员在客户端配置'),
  kb_target_not_space_member: t('仅可从当前知识库已有成员中指定文件夹分享人'),
  kb_folder_not_empty: t('该文件夹内仍有文件，请先清理文件或确认连同文件一并删除'),
  run_not_cancellable: t('仅排队中或执行中的运行记录支持取消'),
  archive_kb_permission_denied: t('所选服务账号对归档知识库缺少维护权限'),
}

function describeError(code: string | undefined, status: number): string {
  const mapped = code !== undefined ? ALL_ERROR_DESCRIPTIONS[code] : undefined
  if (mapped !== undefined) return mapped
  if (status === 413) return t('请求体体积超过服务端或反向代理允许的上限（HTTP 413），请检查配额与代理配置')
  return tf('请求失败（HTTP {status}）', { status })
}

export const ROLE_LABEL: Record<RoleName, string> = {
  member: lang === 'en' ? 'Member' : '成员',
  admin: t('管理员'),
  sysadmin: t('系统管理员'),
  secadmin: t('安全保密管理员'),
  auditor: t('安全审计员'),
  bootstrap: t('初始管理员'),
}

export function deviceState(device: Pick<ConsoleDeviceRecord, 'status' | 'mode' | 'applied_result' | 'last_seen_at' | 'in_sync'>): DeviceStateKey {
  if (device.status === 'left') return 'left'
  if (device.status === 'evicted') return 'evicted'
  if (device.status !== 'active') return 'revoked'
  if (device.mode === 'personal') return 'personal'
  if (device.applied_result === 'failed' || device.applied_result === 'partial') return 'attention'
  if (Date.now() - device.last_seen_at > 3 * 86_400_000) return 'offline'
  if (device.in_sync === true && device.applied_result === 'applied') return 'current'
  return 'pending'
}

export const DEVICE_STATE: Record<DeviceStateKey, { label: string; tone: string; segment: string }> = {
  current: { label: t('已生效'), tone: 'ok', segment: 'seg-ok' },
  pending: { label: t('等待同步'), tone: '', segment: 'seg-wait' },
  attention: { label: t('配置异常'), tone: 'bad', segment: 'seg-bad' },
  offline: { label: t('超过 3 天未上线'), tone: '', segment: 'seg-idle' },
  evicted: { label: t('已下线'), tone: '', segment: '' },
  revoked: { label: t('已吊销'), tone: '', segment: '' },
  left: { label: t('已退出'), tone: '', segment: '' },
  personal: { label: t('个人模式'), tone: '', segment: 'seg-idle' },
}
