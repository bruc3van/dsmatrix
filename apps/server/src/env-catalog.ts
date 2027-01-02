/**
 * Declarative L0 metadata catalog for public DSMatrix environment variables.
 * Serves as the single source of truth shared by:
 * - Admin Console read-only runtime configuration (`GET /admin/api/runtime-config`)
 * - Automated documentation & source-code coverage gate (`scripts/check-env-catalog.mjs`)
 * - Future AI-Native Control Plane L0 Code-as-Truth product KB extraction
 * @module @dsmatrix/server/env-catalog
 */

export type EnvComponent =
  | 'server'
  | 'orchestrator'
  | 'browser-pool'
  | 'im-gateway'
  | 'runner'
  | 'compose'
  | 'desktop'

export type EnvCategory =
  | 'core'
  | 'network_tls'
  | 'auth_identity'
  | 'gateway'
  | 'storage_knowledge'
  | 'retention_limits'
  | 'workspaces_orchestrator'
  | 'browser_pool'
  | 'im_gateway'
  | 'runner'
  | 'compose_deploy'
  | 'desktop'

export interface EnvVarSpec {
  readonly name: string
  readonly component: EnvComponent
  readonly category: EnvCategory
  readonly defaultValue: string
  readonly rangeOrFormat?: string
  readonly required?: boolean
  readonly sensitive?: boolean
  readonly summaryZh: string
  readonly summaryEn: string
}

function spec(
  name: string,
  component: EnvComponent,
  category: EnvCategory,
  defaultValue: string,
  summaryZh: string,
  summaryEn: string,
  extra: Pick<EnvVarSpec, 'rangeOrFormat' | 'required' | 'sensitive'> = {},
): EnvVarSpec {
  return { name, component, category, defaultValue, summaryZh, summaryEn, ...extra }
}

export const ENV_CATALOG: readonly EnvVarSpec[] = [
  // ==================== Server: Core & Database ====================
  spec('DSMATRIX_PUBLIC_URL', 'server', 'core', '—', '对外可访问的完整服务根地址（客户端、浏览器、SSO 回调统一使用）', 'Public origin URL used by clients, browsers, and SSO callbacks', { required: true, rangeOrFormat: 'http(s)://host[:port]' }),
  spec('DSMATRIX_SERVER_SECRET', 'server', 'core', '—', '加密密钥，用于保护存储凭据与派生会话密钥（至少 32 字节）', 'Master secret (>= 32 bytes) encrypting stored secrets and session keys', { required: true, sensitive: true, rangeOrFormat: '>= 32 bytes' }),
  spec('DATABASE_URL', 'server', 'core', 'sqlite:./data/dsmatrix-server.sqlite', '数据库连接串（PostgreSQL 或 SQLite）', 'Database connection URL (PostgreSQL or SQLite)', { sensitive: true, rangeOrFormat: 'postgres://... | sqlite:...' }),
  spec('PORT', 'server', 'core', '8080', '管理服务端监听端口', 'HTTP listening port of the management server', { rangeOrFormat: '1–65535' }),
  spec('HOST', 'server', 'core', '0.0.0.0', '管理服务端绑定网卡地址', 'Network bind address of the management server'),
  spec('DSMATRIX_TENANT_ID', 'server', 'core', 'default', '组织租户唯一标识（字母数字及 ._-，最长 128 字符）', 'Unique tenant identifier (alphanumeric and ._- up to 128 chars)'),
  spec('DSMATRIX_TENANT_NAME', 'server', 'core', 'My Organisation', '首次初始化写入的默认组织名称（后续可在控制台修改）', 'Initial organization display name (editable later in Console)'),
  spec('DSMATRIX_TIMEZONE', 'server', 'core', 'Asia/Shanghai', '周期额度统计与日程计算的 IANA 时区', 'IANA time zone for quotas, usage aggregation, and schedules'),
  spec('DSMATRIX_DB_POOL_MAX', 'server', 'core', '25', 'PostgreSQL 连接池最大连接数', 'Maximum PostgreSQL connection pool size', { rangeOrFormat: '1–200' }),
  spec('DSMATRIX_DB_STATEMENT_TIMEOUT_MS', 'server', 'core', '60000', 'PostgreSQL 单条 SQL 执行超时（毫秒，0 表示不限）', 'PostgreSQL per-statement timeout in milliseconds (0 disables)', { rangeOrFormat: '>= 0 ms' }),
  spec('DSMATRIX_CONSOLE_DIR', 'server', 'core', '内置 apps/console/dist', '自定义管理控制台静态构建目录路径', 'Custom static directory path for Admin Console assets'),

  // ==================== Server: Network, Outbound SSRF & Private CA ====================
  spec('DSMATRIX_OUTBOUND_POLICY', 'server', 'network_tls', 'public', '出站 SSRF 策略（public 仅公网 / intranet 放行 RFC1918 内网 / allow-all 放行全部私网）', 'Outbound SSRF policy (public, intranet for RFC1918, or allow-all)', { rangeOrFormat: 'public | intranet | allow-all' }),
  spec('DSMATRIX_ALLOWED_PRIVATE_HOSTS', 'server', 'network_tls', '空', '按 host 或 host:port 精确放行内网出站目标（逗号分隔，始终拦截云元数据）', 'Comma-separated private host or host:port allowlist (metadata always blocked)'),
  spec('DSMATRIX_ALLOW_PRIVATE_ENDPOINTS', 'server', 'network_tls', '0', '兼容全量放行私网出站开关（等价于 DSMATRIX_OUTBOUND_POLICY=allow-all）', 'Legacy flag enabling allow-all private outbound mode (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('DSMATRIX_TLS_CA_FILE', 'server', 'network_tls', '空', '企业私有根 CA PEM 路径，同时作用于服务端出站 HTTPS 与客户端 /v1/tls-ca 引导', 'Path to private root CA PEM used for server outbound HTTPS and client /v1/tls-ca'),
  spec('DSMATRIX_TRUST_PROXY', 'server', 'network_tls', 'off', '可信反向代理策略，决定是否从 X-Forwarded-For / X-Real-IP 解析真实客户端 IP 用于认证限流（off / loopback / private / 逗号分隔 IPv4 或 IPv6 IP 与 CIDR）', 'Trusted reverse-proxy policy for extracting client IP from X-Forwarded-For / X-Real-IP (off, loopback, private, or comma-separated IPv4/IPv6 IP or CIDR)', { rangeOrFormat: 'off | loopback | private | IP/CIDR,...' }),
  spec('DSMATRIX_REQUEST_TIMEOUT_MS', 'server', 'network_tls', '1800000', 'HTTP 服务端单次请求总超时（毫秒，默认 30 分钟适配大体积安装包上传；0 表示不限，非 0 须 >= 70000）', 'HTTP server total request timeout in milliseconds for large uploads (0 disables; non-zero >= 70000)', { rangeOrFormat: '0 | 70000–2147483647' }),

  // ==================== Server: Auth, Identity, OIDC & Directory ====================
  spec('DSMATRIX_BOOTSTRAP_TOKEN', 'server', 'auth_identity', '空', '首次初始化控制台一次性引导令牌（首位正式管理员登录后自动失效）', 'One-time bootstrap token for initial Console setup', { sensitive: true }),
  spec('DSMATRIX_PASSWORD_LOGIN', 'server', 'auth_identity', '0', '首次建库时的默认全员密码登录开关（后续可在控制台修改）', 'Initial password login toggle on first tenant creation (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('DSMATRIX_AUTO_PROVISION', 'server', 'auth_identity', '0', '允许未导入成员在首次 SSO 登录时自动建档', 'Auto-create member accounts on first SSO sign-in (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('DSMATRIX_DEV_LOGIN', 'server', 'auth_identity', '0', '开发评估免密登录开关（生产环境禁止开启）', 'Development passwordless login toggle (never enable in production)', { rangeOrFormat: '0 | 1' }),
  spec('DSMATRIX_ACCESS_TOKEN_SECONDS', 'server', 'auth_identity', '3600', '访问令牌（Access Token）有效期（秒）', 'Access token lifetime in seconds'),
  spec('DSMATRIX_REFRESH_TOKEN_DAYS', 'server', 'auth_identity', '30', '刷新令牌（Refresh Token）有效期（天）', 'Refresh token lifetime in days'),
  spec('DSMATRIX_AUTH_RATE_LIMIT_PER_MIN', 'server', 'auth_identity', '120', '单来源 IP 每分钟登录尝试限流上限', 'Per-IP login attempt rate limit per minute', { rangeOrFormat: '>= 1' }),
  spec('DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN', 'server', 'auth_identity', '600', '单来源 IP 每分钟令牌兑换与登录流页限流上限', 'Per-IP token exchange and sign-in flow rate limit per minute', { rangeOrFormat: '>= 1' }),
  spec('DSMATRIX_DIRECTORY', 'server', 'auth_identity', '空', '环境变量引导通讯录类型（feishu / dingtalk / wecom，推荐在控制台配置）', 'Bootstrap directory provider via env (feishu, dingtalk, wecom, or empty)'),
  spec('DSMATRIX_DIRECTORY_SYNC_MINUTES', 'server', 'auth_identity', '15', '通讯录定时同步周期（分钟）', 'Periodic directory sync interval in minutes', { rangeOrFormat: '>= 1' }),
  spec('DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT', 'server', 'auth_identity', '20', '单次通讯录同步允许停用成员的最大比例阈值（%）', 'Maximum percentage of active members a single directory sync may disable', { rangeOrFormat: '0–100' }),
  spec('OIDC_ISSUER', 'server', 'auth_identity', '空', 'OIDC 身份提供方 Issuer URL（环境变量引导，控制台优先）', 'OIDC issuer URL (env bootstrap; Console settings take precedence)'),
  spec('OIDC_CLIENT_ID', 'server', 'auth_identity', '空', 'OIDC Client ID（设置 OIDC_ISSUER 时必填）', 'OIDC client ID (required when OIDC_ISSUER is set)'),
  spec('OIDC_CLIENT_SECRET', 'server', 'auth_identity', '空', 'OIDC Client Secret（机密客户端）', 'OIDC client secret', { sensitive: true }),
  spec('OIDC_LABEL', 'server', 'auth_identity', 'SSO', '登录页展示的 OIDC 按钮名称', 'Display label for the OIDC sign-in button'),
  spec('OIDC_SCOPES', 'server', 'auth_identity', 'openid profile email', 'OIDC 请求 Scope 列表（自动补齐 openid）', 'Space-separated OIDC scopes (openid is always ensured)'),
  spec('OIDC_TRUST_EMAIL', 'server', 'auth_identity', '0', '是否信任未带 email_verified 标记的 OIDC 邮箱声明', 'Trust OIDC email claims without email_verified=true (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('OIDC_FETCH_USERINFO', 'server', 'auth_identity', '1', '登录后是否拉取 userinfo_endpoint 补全用户声明', 'Fetch OIDC userinfo endpoint and merge claims (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('OIDC_NAME_CLAIM', 'server', 'auth_identity', 'name', 'OIDC 显示名声明路径', 'Custom OIDC claim path for user display name'),
  spec('OIDC_EMAIL_CLAIM', 'server', 'auth_identity', 'email', 'OIDC 邮箱声明路径', 'Custom OIDC claim path for user email'),
  spec('OIDC_CLAIM_MAPPINGS', 'server', 'auth_identity', '空', 'OIDC 声明到成员扩展属性映射（如 employee_id=employeeNumber）', 'Mapping from member attributes to OIDC claim paths'),
  spec('OIDC_CAPTURE_EXTRA_CLAIMS', 'server', 'auth_identity', '0', '是否采集非保留标量 OIDC 声明到成员属性', 'Capture non-reserved scalar OIDC claims into user attributes (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('OIDC_MATCH_ATTRIBUTE', 'server', 'auth_identity', '空', '首次 OIDC 登录匹配已有账号的成员属性名（如 employee_id）', 'Member attribute key used to link accounts on first OIDC login'),
  spec('FEISHU_APP_ID', 'server', 'auth_identity', '空', '飞书应用 App ID（通讯录/扫码/Webhook）', 'Feishu app ID'),
  spec('FEISHU_APP_SECRET', 'server', 'auth_identity', '空', '飞书应用 App Secret', 'Feishu app secret', { sensitive: true }),
  spec('FEISHU_API_URL', 'server', 'auth_identity', 'https://open.feishu.cn', '飞书开放平台 API 根地址（国际版 Lark 可覆盖）', 'Feishu Open API origin (overridable for Lark)'),
  spec('FEISHU_ACCOUNTS_URL', 'server', 'auth_identity', 'https://accounts.feishu.cn', '飞书账号授权页根地址', 'Feishu accounts OAuth origin'),
  spec('DINGTALK_CLIENT_ID', 'server', 'auth_identity', '空', '钉钉应用 Client ID / AppKey', 'DingTalk client ID / AppKey'),
  spec('DINGTALK_CLIENT_SECRET', 'server', 'auth_identity', '空', '钉钉应用 Client Secret / AppSecret', 'DingTalk client secret', { sensitive: true }),
  spec('DINGTALK_CORP_ID', 'server', 'auth_identity', '空', '钉钉组织 CorpId', 'DingTalk CorpId'),
  spec('DINGTALK_API_URL', 'server', 'auth_identity', 'https://api.dingtalk.com', '钉钉新版 API 根地址', 'DingTalk API origin'),
  spec('DINGTALK_OAPI_URL', 'server', 'auth_identity', 'https://oapi.dingtalk.com', '钉钉旧版 OAPI 根地址', 'DingTalk legacy OAPI origin'),
  spec('DINGTALK_LOGIN_URL', 'server', 'auth_identity', 'https://login.dingtalk.com', '钉钉扫码登录页根地址', 'DingTalk login origin'),
  spec('WECOM_CORP_ID', 'server', 'auth_identity', '空', '企业微信企业 CorpId', 'WeCom CorpId'),
  spec('WECOM_AGENT_ID', 'server', 'auth_identity', '空', '企业微信自建应用 AgentId', 'WeCom AgentId'),
  spec('WECOM_SECRET', 'server', 'auth_identity', '空', '企业微信应用 Secret', 'WeCom app secret', { sensitive: true }),
  spec('WECOM_API_URL', 'server', 'auth_identity', 'https://qyapi.weixin.qq.com', '企业微信 API 根地址', 'WeCom API origin'),
  spec('WECOM_LOGIN_URL', 'server', 'auth_identity', 'https://login.work.weixin.qq.com', '企业微信扫码登录根地址', 'WeCom login origin'),

  // ==================== Server: Model & MCP Gateway ====================
  spec('DSMATRIX_GATEWAY', 'server', 'gateway', 'direct', '模型代理网关模式（direct 内置网关 / litellm 外置 / none 禁用）', 'Model gateway mode (direct, litellm, or none)', { rangeOrFormat: 'direct | litellm | none' }),
  spec('DSMATRIX_UPSTREAM_URL', 'server', 'gateway', '空', '内置网关默认 OpenAI 兼容上游基址（控制台可配置多上游）', 'Default OpenAI-compatible upstream base URL for direct gateway'),
  spec('DSMATRIX_UPSTREAM_KEY', 'server', 'gateway', '空', '内置网关默认上游 API Key（设置 DSMATRIX_UPSTREAM_URL 时必填）', 'API key for DSMATRIX_UPSTREAM_URL', { sensitive: true }),
  spec('LITELLM_URL', 'server', 'gateway', '空', 'LiteLLM 网关基址（DSMATRIX_GATEWAY=litellm 时必填）', 'LiteLLM gateway URL (required when DSMATRIX_GATEWAY=litellm)'),
  spec('LITELLM_MASTER_KEY', 'server', 'gateway', '空', 'LiteLLM Master Key（DSMATRIX_GATEWAY=litellm 时必填）', 'LiteLLM master key', { sensitive: true }),
  spec('DSMATRIX_GATEWAY_CREDENTIAL', 'server', 'gateway', 'DSMATRIX_ORG_GATEWAY_KEY', '下发到客户端的虚拟网关密钥凭据名', 'Credential reference name delivered to clients'),
  spec('DSMATRIX_GATEWAY_KEY_DURATION', 'server', 'gateway', '30d', 'LiteLLM 虚拟密钥有效期（LiteLLM duration 语法）', 'Lifetime of issued LiteLLM virtual keys'),
  spec('DSMATRIX_GATEWAY_MAX_BUDGET', 'server', 'gateway', '空', 'LiteLLM 单用户预算上限（美元，可选）', 'Optional per-user LiteLLM budget cap in USD'),
  spec('DSMATRIX_GATEWAY_MAX_CONCURRENT', 'server', 'gateway', '16', '内置网关单用户最大并发请求数', 'Per-user maximum concurrent LLM/MCP gateway requests', { rangeOrFormat: '>= 1' }),
  spec('DSMATRIX_GATEWAY_MAX_TOTAL_CONCURRENT', 'server', 'gateway', 'max(64, maxConcurrent*16)', '服务端进程级模型与 MCP 代理总并发请求上限', 'Server-wide maximum concurrent in-flight LLM/MCP requests', { rangeOrFormat: '1–10000' }),
  spec('DSMATRIX_GATEWAY_MAX_TOTAL_BUFFER_MB', 'server', 'gateway', '256', '在途 LLM/MCP 请求体总缓冲内存上限（MiB）', 'Total request-body buffering budget across in-flight proxy requests (MiB)', { rangeOrFormat: '16–4096' }),
  spec('DSMATRIX_MCP_MAX_SSE_TOTAL', 'server', 'gateway', '1000', '服务端同时保持的 MCP GET SSE 流数量上限', 'Maximum concurrent open MCP GET SSE streams', { rangeOrFormat: '16–50000' }),
  spec('DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS', 'server', 'gateway', '300000', '等待上游响应头或下一流式分块的空闲超时（毫秒）', 'Upstream header/stream chunk idle timeout in milliseconds', { rangeOrFormat: '1–2147483647' }),
  spec('DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS', 'server', 'gateway', '0', '网关硬 DLP 紧急降级为仅审计开关（仅应急使用，触发高危审计）', 'Emergency break-glass downgrading gateway DLP to audit-only (0/1)', { rangeOrFormat: '0 | 1' }),

  // ==================== Server: Storage, Knowledge Base & Distribution ====================
  spec('DSMATRIX_KNOWLEDGE_DIR', 'server', 'storage_knowledge', './data/knowledge-blobs', '企业知识库内容寻址文件存储目录', 'Directory for content-addressed knowledge base blobs'),
  spec('DSMATRIX_KNOWLEDGE_MAX_FILE_MB', 'server', 'storage_knowledge', '50', '知识库单文件上传大小上限（MiB）', 'Maximum single knowledge base file upload size (MiB)', { rangeOrFormat: '1–500' }),
  spec('DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB', 'server', 'storage_knowledge', '50', '客户端自动同步单文件大小阈值（MiB，超限转为按需拉取）', 'Single-file size threshold for eager client auto-sync (MiB)', { rangeOrFormat: '1–500' }),
  spec('DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB', 'server', 'storage_knowledge', '10', '单台终端知识库本地缓存容量上限（GiB）', 'Per-device local knowledge cache capacity cap (GiB)', { rangeOrFormat: '1–100' }),
  spec('DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB', 'server', 'storage_knowledge', '10', '租户知识库默认物理存储配额（GiB）', 'Default tenant knowledge storage quota (GiB)', { rangeOrFormat: '1–10000' }),
  spec('DSMATRIX_KNOWLEDGE_TRASH_RETENTION_DAYS', 'server', 'storage_knowledge', '30', '知识库回收站软删除文档保留天数（0 表示永久保留）', 'Knowledge trash retention days (0 keeps forever)', { rangeOrFormat: '>= 0' }),
  spec('DSMATRIX_KNOWLEDGE_MAX_VERSIONS', 'server', 'storage_knowledge', '50', '单个知识库文档最大保留历史版本数', 'Maximum retained historical versions per knowledge document', { rangeOrFormat: '1–500' }),
  spec('DSMATRIX_MARKET_PACKAGE_MAX_MB', 'server', 'storage_knowledge', '32', '插件市场 .tgz 上传包体积上限（MiB）', 'Maximum plugin market .tgz package upload size (MiB)', { rangeOrFormat: '1–100' }),
  spec('DSMATRIX_RUNTIME_PACKS_DIR', 'server', 'storage_knowledge', './data/runtime-packs', '离线 Agent Python 运行时托管目录', 'Directory storing hosted offline Agent runtime packs'),
  spec('DSMATRIX_RUNTIME_PACK_MAX_MB', 'server', 'storage_knowledge', '512', '离线运行时压缩包上传体积上限（MiB）', 'Maximum hosted Agent runtime zip upload size (MiB)', { rangeOrFormat: '10–1024' }),
  spec('DSMATRIX_CLIENT_RELEASES_DIR', 'server', 'storage_knowledge', './data/client-releases', '客户端托管安装包存储目录', 'Directory storing hosted desktop client installers'),
  spec('DSMATRIX_CLIENT_RELEASE_MAX_MB', 'server', 'storage_knowledge', '512', '客户端安装包上传体积上限（MiB）', 'Maximum desktop installer upload size (MiB)', { rangeOrFormat: '10–2048' }),
  spec('DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT', 'server', 'storage_knowledge', '32', '下载门户与自动更新默认最大并发下载数（0 表示不限）', 'Default max concurrent installer downloads (0 = unlimited)', { rangeOrFormat: '0–1000' }),
  spec('DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS', 'server', 'storage_knowledge', '0', '单连接客户端安装包下载限速（MB/s，0 表示不限）', 'Per-connection installer download rate limit in MB/s (0 = unlimited)', { rangeOrFormat: '0–10000' }),
  spec('DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS', 'server', 'storage_knowledge', '0', '全局汇总客户端安装包下载限速（MB/s，0 表示不限）', 'Aggregate installer download rate limit in MB/s (0 = unlimited)', { rangeOrFormat: '0–10000' }),
  spec('DSMATRIX_ARTIFACTS_DIR', 'server', 'storage_knowledge', './data/artifact-blobs', '任务运行交付产物内容寻址存储目录', 'Directory storing content-addressed task run artifacts'),

  // ==================== Server: Retention & Watch Limits ====================
  spec('DSMATRIX_REQUEST_RETENTION_DAYS', 'server', 'retention_limits', '400', '网关调用请求明细留存天数（0 表示永久留存）', 'Gateway request log retention days (0 keeps forever)', { rangeOrFormat: '>= 0' }),
  spec('DSMATRIX_AUDIT_RETENTION_DAYS', 'server', 'retention_limits', '0', '审计日志留存天数（默认 0 永久留存）', 'Audit log retention days (0 keeps forever)', { rangeOrFormat: '>= 0' }),
  spec('DSMATRIX_RUN_RETENTION_DAYS', 'server', 'retention_limits', '90', '自主任务运行记录与产物留存天数（0 表示永久留存）', 'Task run history and artifact retention days (0 keeps forever)', { rangeOrFormat: '>= 0' }),
  spec('DSMATRIX_OFFBOARDED_WORKSPACE_RETENTION_DAYS', 'server', 'retention_limits', '30', '离职/停用成员云端工作区卷宽限保留天数', 'Retention days for offboarded member cloud workspace volumes', { rangeOrFormat: '>= 0' }),
  spec('DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES', 'server', 'retention_limits', '1440', '任务排队等待分配执行节点的超时时间（分钟）', 'Queued task run timeout in minutes', { rangeOrFormat: '1–43200' }),
  spec('DSMATRIX_WATCH_MAX_CONCURRENT', 'server', 'retention_limits', '2000', '单服务端进程 /v1/desired-state/watch 长轮询并发上限', 'Max concurrent /v1/desired-state/watch long-poll connections', { rangeOrFormat: '10–100000' }),
  spec('DSMATRIX_WATCH_POLL_INTERVAL_MS', 'server', 'retention_limits', '10000', '长轮询无推送通知时的兜底检查间隔（毫秒）', 'Fallback watch polling interval in milliseconds', { rangeOrFormat: '100–60000' }),

  // ==================== Server: Cloud Workspaces, Browser Pool & IM Webhook ====================
  spec('DSMATRIX_ORCHESTRATOR_URL', 'server', 'workspaces_orchestrator', '空', '云端工作区编排器服务地址（设置后启用云端工作区）', 'Orchestrator internal URL enabling cloud workspaces'),
  spec('DSMATRIX_ORCHESTRATOR_TOKEN', 'server', 'workspaces_orchestrator', '空', '服务端与编排器内部鉴权令牌（至少 32 字节）', 'Internal auth token between server and orchestrator (>= 32 bytes)', { sensitive: true }),
  spec('DSMATRIX_INTERNAL_SERVER_URL', 'server', 'workspaces_orchestrator', '空', '云端工作区容器回连管理服务端的内部地址（覆盖默认解析）', 'Internal server URL reachable from managed workspace containers'),
  spec('DSMATRIX_WEB_IMAGE', 'server', 'workspaces_orchestrator', 'dsmatrix-web:latest', '云端 Web 工作区默认镜像名', 'Default container image for cloud Web workspaces'),
  spec('DSMATRIX_VIRTUAL_DESKTOP_IMAGE', 'server', 'workspaces_orchestrator', '空', '云端虚拟桌面镜像名（配置后启用虚拟桌面与接管）', 'Container image for cloud virtual desktop workspaces'),
  spec('DSMATRIX_WEB_CPUS', 'server', 'workspaces_orchestrator', '2', '云端 Web 工作区默认 CPU 核数', 'Default CPU cores for cloud Web workspaces', { rangeOrFormat: '1–32' }),
  spec('DSMATRIX_WEB_MEMORY_MB', 'server', 'workspaces_orchestrator', '2048', '云端 Web 工作区默认内存上限（MiB）', 'Default memory limit for cloud Web workspaces (MiB)', { rangeOrFormat: '256–65536' }),
  spec('DSMATRIX_WEB_DISK_QUOTA_MB', 'server', 'workspaces_orchestrator', '5120', '云端 Web 工作区默认磁盘配额（MiB）', 'Default disk quota for cloud Web workspaces (MiB)', { rangeOrFormat: '256–512000' }),
  spec('DSMATRIX_WEB_IDLE_MINUTES', 'server', 'workspaces_orchestrator', '30', '云端 Web 工作区闲置自动休眠时间（分钟）', 'Idle sleep timeout for cloud Web workspaces (minutes)', { rangeOrFormat: '1–1440' }),
  spec('DSMATRIX_WEB_MAX_ACTIVE', 'server', 'workspaces_orchestrator', '50', '单租户同时活跃云端工作区数量上限', 'Max active cloud workspaces per tenant', { rangeOrFormat: '1–1000' }),
  spec('DSMATRIX_VIRTUAL_DESKTOP_CPUS', 'server', 'workspaces_orchestrator', '2', '云端虚拟桌面默认 CPU 核数', 'Default CPU cores for cloud virtual desktops', { rangeOrFormat: '1–32' }),
  spec('DSMATRIX_VIRTUAL_DESKTOP_MEMORY_MB', 'server', 'workspaces_orchestrator', '4096', '云端虚拟桌面默认内存上限（MiB）', 'Default memory limit for cloud virtual desktops (MiB)', { rangeOrFormat: '512–65536' }),
  spec('DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE', 'server', 'workspaces_orchestrator', '5', '单租户同时活跃虚拟桌面数量上限', 'Max active virtual desktops per tenant', { rangeOrFormat: '1–1000' }),
  spec('DSMATRIX_VD_IDLE_DEMOTE_MINUTES', 'server', 'workspaces_orchestrator', '15', '虚拟桌面闲置自动降级回 Web 工作区时间（分钟）', 'Idle demotion timeout from virtual desktop to Web workspace (minutes)', { rangeOrFormat: '5–1440' }),
  spec('DSMATRIX_VNC_TAKEOVER_TIMEOUT_SECONDS', 'server', 'workspaces_orchestrator', '600', '虚拟桌面限时 HTML5 noVNC 接管默认超时（秒）', 'Default noVNC human takeover timeout (seconds)', { rangeOrFormat: '30–3600' }),
  spec('DSMATRIX_WEB_RUNTIME_CLASS', 'server', 'workspaces_orchestrator', '空', '云端 Web 工作区容器 RuntimeClass（如 gvisor）', 'Optional container RuntimeClass for cloud Web workspaces'),
  spec('DSMATRIX_VIRTUAL_DESKTOP_RUNTIME_CLASS', 'server', 'workspaces_orchestrator', '空', '云端虚拟桌面容器 RuntimeClass', 'Optional container RuntimeClass for cloud virtual desktops'),
  spec('DSMATRIX_WEB_TICKET_TTL_SECONDS', 'server', 'workspaces_orchestrator', '60', '/app/:workspaceId/* 短时 HMAC 票据有效期（秒）', 'TTL of short-lived HMAC X-DSMatrix-Ticket headers (seconds)', { rangeOrFormat: '10–300' }),
  spec('DSMATRIX_BROWSER_POOL_URL', 'server', 'browser_pool', '空', '隔离浏览器池服务内部地址', 'Internal URL of the isolated browser pool service'),
  spec('DSMATRIX_BROWSER_POOL_TOKEN', 'server', 'browser_pool', '空', '服务端与浏览器池鉴权令牌（至少 32 字节）', 'Internal auth token for browser pool (>= 32 bytes)', { sensitive: true }),
  spec('DSMATRIX_BROWSER_POOL_MAX_SESSIONS', 'server', 'browser_pool', '10', '隔离浏览器池全局并发会话上限', 'Global maximum concurrent browser pool sessions', { rangeOrFormat: '1–500' }),
  spec('DSMATRIX_BROWSER_POOL_MAX_PER_USER', 'server', 'browser_pool', '2', '单用户隔离浏览器池并发会话上限', 'Per-user maximum concurrent browser pool sessions', { rangeOrFormat: '1–50' }),
  spec('DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS', 'server', 'browser_pool', '180000', '隔离浏览器会话无操作自动回收时间（毫秒）', 'Browser session idle timeout in milliseconds', { rangeOrFormat: '5000–600000' }),
  spec('DSMATRIX_BROWSER_POOL_SESSION_TTL_MS', 'server', 'browser_pool', '600000', '隔离浏览器会话最长存活时间（毫秒）', 'Maximum browser session lifetime in milliseconds', { rangeOrFormat: '10000–1800000' }),
  spec('DSMATRIX_IM_GATEWAY_URL', 'server', 'im_gateway', '空', '独立 IM 长连接网关内部地址', 'Internal URL of the isolated IM long-connection gateway'),
  spec('DSMATRIX_IM_GATEWAY_TOKEN', 'server', 'im_gateway', '空', '服务端与 IM 网关内部鉴权令牌（至少 32 字节）', 'Internal auth token for IM gateway (>= 32 bytes)', { sensitive: true }),
  spec('DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS', 'server', 'im_gateway', '100', '租户个人微信/IM 绑定账号数量上限', 'Maximum personal IM account bindings per tenant', { rangeOrFormat: '1–10000' }),
  spec('FEISHU_VERIFICATION_TOKEN', 'server', 'im_gateway', '空', '飞书 Webhook 回调校验令牌（旧版 Webhook 入口）', 'Feishu webhook verification token', { sensitive: true }),
  spec('FEISHU_ENCRYPT_KEY', 'server', 'im_gateway', '空', '飞书 Webhook 回调解密密钥（旧版 Webhook 入口）', 'Feishu webhook encrypt key', { sensitive: true }),
  spec('FEISHU_BOT_APP_ID', 'server', 'im_gateway', '回退 FEISHU_APP_ID', '飞书机器人独立 App ID（可选，默认复用 FEISHU_APP_ID）', 'Optional dedicated Feishu bot App ID'),
  spec('FEISHU_BOT_APP_SECRET', 'server', 'im_gateway', '回退 FEISHU_APP_SECRET', '飞书机器人独立 App Secret', 'Optional dedicated Feishu bot App Secret', { sensitive: true }),
  spec('FEISHU_API_BASE', 'server', 'im_gateway', '回退 FEISHU_API_URL', '飞书 Webhook 出站 API 根地址', 'Feishu webhook outbound API origin'),
  spec('DINGTALK_WEBHOOK_SIGN_SECRET', 'server', 'im_gateway', '空', '钉钉 Webhook 回调验签密钥', 'DingTalk webhook signing secret', { sensitive: true }),
  spec('DINGTALK_API_BASE', 'server', 'im_gateway', '回退 DINGTALK_API_URL', '钉钉 Webhook 出站 API 根地址', 'DingTalk webhook outbound API origin'),
  spec('WECOM_CALLBACK_TOKEN', 'server', 'im_gateway', '空', '企业微信 Webhook 回调 Token', 'WeCom webhook callback token', { sensitive: true }),
  spec('WECOM_CALLBACK_AES_KEY', 'server', 'im_gateway', '空', '企业微信 Webhook 回调 EncodingAESKey', 'WeCom webhook callback AES key', { sensitive: true }),
  spec('WECOM_API_BASE', 'server', 'im_gateway', '回退 WECOM_API_URL', '企业微信 Webhook 出站 API 根地址', 'WeCom webhook outbound API origin'),

  // ==================== Orchestrator ====================
  spec('DSMATRIX_ORCHESTRATOR_TOKEN', 'orchestrator', 'workspaces_orchestrator', '—', '编排器 API 鉴权令牌（须与服务端一致，>= 32 字节）', 'Orchestrator API token (must match server, >= 32 bytes)', { required: true, sensitive: true }),
  spec('DSMATRIX_ORCHESTRATOR_HOST', 'orchestrator', 'workspaces_orchestrator', '0.0.0.0', '编排器 HTTP 监听地址', 'Orchestrator bind host'),
  spec('DSMATRIX_ORCHESTRATOR_PORT', 'orchestrator', 'workspaces_orchestrator', '8091', '编排器 HTTP 监听端口', 'Orchestrator listening port', { rangeOrFormat: '1–65535' }),
  spec('DSMATRIX_ORCHESTRATOR_DRIVER', 'orchestrator', 'workspaces_orchestrator', 'docker', '容器调度驱动（docker 或 kubernetes）', 'Container runtime driver (docker or kubernetes)', { rangeOrFormat: 'docker | kubernetes' }),
  spec('DSMATRIX_CONTAINER_RUNTIME', 'orchestrator', 'workspaces_orchestrator', 'runc', '容器运行时（runc 或 runsc / gVisor）', 'Container runtime (runc or runsc)', { rangeOrFormat: 'runc | runsc' }),
  spec('DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES', 'orchestrator', 'workspaces_orchestrator', 'dsmatrix-web:latest', '允许拉起的工作区镜像白名单（逗号分隔）', 'Comma-separated allowlist of workspace container images'),
  spec('DSMATRIX_WEB_IMAGE', 'orchestrator', 'workspaces_orchestrator', 'dsmatrix-web:latest', '未显式配置 ALLOWED_IMAGES 时的默认允许镜像', 'Fallback allowed image when ALLOWED_IMAGES is unset'),
  spec('DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES', 'orchestrator', 'workspaces_orchestrator', '空', '允许调度的容器 RuntimeClass 白名单（逗号分隔）', 'Comma-separated allowlist of permitted container RuntimeClasses'),
  spec('DSMATRIX_EXEC_NETWORK', 'orchestrator', 'workspaces_orchestrator', 'dsmatrix-exec-net', '隔离工作区使用的 Docker 桥接网络名（enable_icc=false）', 'Docker bridge network name for isolated workspaces'),
  spec('DSMATRIX_ORCHESTRATOR_RETURN_HOST', 'orchestrator', 'workspaces_orchestrator', 'host.docker.internal', '返回给服务端的工作区访问主机名', 'Host returned to server for reaching workspace containers'),
  spec('DSMATRIX_ORCHESTRATOR_BIND_HOST', 'orchestrator', 'workspaces_orchestrator', 'auto', '工作区容器宿主机映射地址（auto 自动探测或指定 IP/0.0.0.0/127.0.0.1）', 'Host bind address for workspace published ports (auto, 127.0.0.1, or IP)'),
  spec('DSMATRIX_ORCHESTRATOR_MAX_ACTIVE', 'orchestrator', 'workspaces_orchestrator', '50', '编排器硬上限：同时运行的工作区容器总数', 'Hard limit on concurrent active workspace containers', { rangeOrFormat: '1–1000' }),
  spec('DSMATRIX_ORCHESTRATOR_MAX_MEMORY_MB', 'orchestrator', 'workspaces_orchestrator', '8192', '编排器硬上限：单工作区最大内存（MiB）', 'Hard cap on per-workspace memory (MiB)', { rangeOrFormat: '256–65536' }),
  spec('DSMATRIX_ORCHESTRATOR_MAX_CPUS', 'orchestrator', 'workspaces_orchestrator', '8', '编排器硬上限：单工作区最大 CPU 核数', 'Hard cap on per-workspace CPU cores', { rangeOrFormat: '1–64' }),
  spec('DSMATRIX_ORCHESTRATOR_MAX_DISK_MB', 'orchestrator', 'workspaces_orchestrator', '20480', '编排器硬上限：单工作区最大磁盘配额（MiB）', 'Hard cap on per-workspace disk quota (MiB)', { rangeOrFormat: '256–512000' }),
  spec('DSMATRIX_ORCHESTRATOR_MAX_PIDS', 'orchestrator', 'workspaces_orchestrator', '512', '编排器硬上限：单工作区最大进程数', 'Hard cap on per-workspace PIDs limit', { rangeOrFormat: '64–4096' }),
  spec('DSMATRIX_ORCHESTRATOR_READY_TIMEOUT_MS', 'orchestrator', 'workspaces_orchestrator', '60000', '等待新工作区容器就绪探测的超时时间（毫秒）', 'Readiness probe timeout for starting workspaces (ms)', { rangeOrFormat: '1000–180000' }),
  spec('DOCKER_SOCKET_PATH', 'orchestrator', 'workspaces_orchestrator', 'Docker 守护进程默认套接字', 'Docker 驱动连接的守护进程套接字路径', 'Docker daemon socket path'),
  spec('DSMATRIX_DOCKER_VOLUME_DRIVER', 'orchestrator', 'workspaces_orchestrator', '默认 local', 'Docker 命名卷存储驱动（支持配额时可指定）', 'Optional Docker named volume driver'),
  spec('DSMATRIX_DOCKER_VOLUME_SIZE_OPT', 'orchestrator', 'workspaces_orchestrator', '非 local 默认 size', '传递给自定义卷驱动的磁盘配额参数名', 'Volume driver option key for disk quota size'),
  spec('DSMATRIX_DOCKER_STORAGE_OPT_SIZE', 'orchestrator', 'workspaces_orchestrator', '0', '是否对工作区根文件系统启用 Docker storage-opt size 限额', 'Enable Docker storage-opt rootfs size cap (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('DSMATRIX_K8S_API_URL', 'orchestrator', 'workspaces_orchestrator', '集群内自动发现', 'Kubernetes API Server 地址', 'Kubernetes API server base URL'),
  spec('DSMATRIX_K8S_NAMESPACE', 'orchestrator', 'workspaces_orchestrator', 'dsmatrix-workspaces', 'Kubernetes 工作区 Pod 所在命名空间', 'Kubernetes namespace for workspace Pods'),
  spec('DSMATRIX_K8S_STORAGE_CLASS', 'orchestrator', 'workspaces_orchestrator', '集群默认', 'Kubernetes 工作区 PVC 使用的 StorageClass', 'Kubernetes StorageClassName for workspace PVCs'),
  spec('DSMATRIX_K8S_RUNTIME_CLASS', 'orchestrator', 'workspaces_orchestrator', '空', 'Kubernetes 默认 Pod RuntimeClass（如 gvisor）', 'Default Kubernetes Pod RuntimeClassName'),
  spec('DSMATRIX_K8S_ALLOWED_RUNTIME_CLASSES', 'orchestrator', 'workspaces_orchestrator', '回退 ALLOWED_RUNTIME_CLASSES', 'Kubernetes 允许的 RuntimeClass 白名单', 'Kubernetes-specific RuntimeClass allowlist'),
  spec('DSMATRIX_K8S_TOKEN_FILE', 'orchestrator', 'workspaces_orchestrator', '/var/run/secrets/kubernetes.io/serviceaccount/token', 'Kubernetes ServiceAccount Token 文件路径', 'Kubernetes ServiceAccount token file path'),
  spec('DSMATRIX_K8S_CA_FILE', 'orchestrator', 'workspaces_orchestrator', '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt', 'Kubernetes API CA 证书文件路径', 'Kubernetes API root CA certificate path'),
  spec('DSMATRIX_K8S_WORKSPACE_SA', 'orchestrator', 'workspaces_orchestrator', 'dsmatrix-workspace', '工作区 Pod 绑定的最小权限 ServiceAccount', 'Least-privilege ServiceAccount attached to workspace Pods'),

  // ==================== Browser Pool ====================
  spec('DSMATRIX_BROWSER_POOL_TOKEN', 'browser-pool', 'browser_pool', '—', '浏览器池 API 鉴权令牌（须与服务端一致，>= 32 字节）', 'Browser pool API token (>= 32 bytes)', { required: true, sensitive: true }),
  spec('DSMATRIX_BROWSER_POOL_HOST', 'browser-pool', 'browser_pool', '0.0.0.0', '浏览器池 HTTP 监听地址', 'Browser pool bind host'),
  spec('DSMATRIX_BROWSER_POOL_PORT', 'browser-pool', 'browser_pool', '8092', '浏览器池 HTTP 监听端口', 'Browser pool listening port', { rangeOrFormat: '1–65535' }),
  spec('DSMATRIX_BROWSER_POOL_MAX_SESSIONS', 'browser-pool', 'browser_pool', '10', '浏览器池进程级并发会话上限', 'Max concurrent browser sessions in pool process', { rangeOrFormat: '1–500' }),
  spec('DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS', 'browser-pool', 'browser_pool', '180000', '单会话闲置回收超时（毫秒）', 'Session idle timeout in milliseconds', { rangeOrFormat: '5000–600000' }),
  spec('DSMATRIX_BROWSER_POOL_SESSION_TTL_MS', 'browser-pool', 'browser_pool', '600000', '单会话最大生命周期（毫秒）', 'Maximum session lifetime in milliseconds', { rangeOrFormat: '10000–1800000' }),
  spec('DSMATRIX_BROWSER_POOL_CHROMIUM_PATH', 'browser-pool', 'browser_pool', '自动探测', '自定义 Chromium 可执行文件路径', 'Custom Chromium executable path'),
  spec('DSMATRIX_BROWSER_ENABLE_SANDBOX', 'browser-pool', 'browser_pool', '0', '是否启用 Chromium OS 沙箱（容器支持 userns 时建议设 1）', 'Enable Chromium OS sandbox when container userns permits (0/1)', { rangeOrFormat: '0 | 1' }),

  // ==================== IM Gateway & IM Adapters ====================
  spec('DSMATRIX_IM_GATEWAY_TOKEN', 'im-gateway', 'im_gateway', '—', 'IM 网关 API 鉴权令牌（须与服务端一致，>= 32 字节）', 'IM gateway API token (>= 32 bytes)', { required: true, sensitive: true }),
  spec('DSMATRIX_IM_GATEWAY_HOST', 'im-gateway', 'im_gateway', '0.0.0.0', 'IM 网关监听地址', 'IM gateway bind host'),
  spec('DSMATRIX_IM_GATEWAY_PORT', 'im-gateway', 'im_gateway', '8093', 'IM 网关监听端口', 'IM gateway listening port', { rangeOrFormat: '1–65535' }),
  spec('DSMATRIX_IM_SERVER_CALLBACK_URL', 'im-gateway', 'im_gateway', 'http://server:8080', 'IM 网关向管理服务端投递入站消息的回调地址', 'Server callback URL for inbound IM events'),
  spec('DSMATRIX_SERVER_INTERNAL_URL', 'im-gateway', 'im_gateway', '回退 CALLBACK_URL', 'IM 网关回调地址的兼容回退变量', 'Fallback internal server callback URL'),
  spec('DSMATRIX_IM_GATEWAY_INSTANCE_ID', 'im-gateway', 'im_gateway', '随机生成 / im-gw-1', 'IM 网关实例标识', 'IM gateway instance identifier'),
  spec('DSMATRIX_IM_GATEWAY_POOL_TAG', 'im-gateway', 'im_gateway', 'default', 'IM 网关实例池分组标签', 'IM gateway pool tag'),
  spec('DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS', 'im-gateway', 'im_gateway', '100', '单网关实例承载的个人 IM 账号上限', 'Max personal IM accounts managed by this gateway instance', { rangeOrFormat: '>= 1' }),
  spec('DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS', 'im-gateway', 'im_gateway', '空', '私有化 IM 服务端主机白名单（逗号分隔 host 或 host:port，供私有飞书/钉钉/企微使用）', 'Comma-separated allowlist of private IM endpoint hosts'),
  spec('DSMATRIX_TLS_CA_FILE', 'im-gateway', 'im_gateway', '空', 'IM 网关出站 HTTPS/WSS 信任的私有根 CA PEM 路径', 'Custom root CA PEM for IM gateway outbound HTTPS/WSS'),
  spec('DSMATRIX_WEIXIN_ILINK_API_BASE', 'im-gateway', 'im_gateway', '官方默认地址', '个人微信 iLink API 基址覆盖', 'Override base URL for Weixin iLink API'),
  spec('DSMATRIX_WEIXIN_CDN_BASE', 'im-gateway', 'im_gateway', '官方默认地址', '个人微信媒体 CDN 基址覆盖', 'Override base URL for Weixin media CDN'),
  spec('DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS', 'im-gateway', 'im_gateway', '内置默认值', '个人微信输入中状态保活间隔（毫秒）', 'Weixin typing indicator keepalive interval in milliseconds'),

  // ==================== Runner ====================
  spec('DSMATRIX_RUNNER_MASTER_KEY', 'runner', 'runner', '—', '封装 Runner 本地凭据与组织公钥的 32 字节主密钥', '32-byte master key sealing runner state and keys', { sensitive: true }),
  spec('DSMATRIX_RUNNER_MASTER_KEY_FILE', 'runner', 'runner', '空', '从文件读取 Runner 主密钥（优先于环境变量，推荐 systemd/K8s）', 'File path containing runner master key'),
  spec('DSMATRIX_RUNNER_DATA_DIR', 'runner', 'runner', './.dsmatrix-runner', 'Runner 状态、运行目录与缓存根目录', 'Root data directory for runner state, runs, and cache'),
  spec('DSMATRIX_SERVER_URL', 'runner', 'runner', 'http://server:8080', 'Runner 注册与拉取任务的管理服务端地址', 'Management server URL for runner registration and polling'),
  spec('DSMATRIX_RUNNER_TOKEN', 'runner', 'runner', '空', '控制台生成的一次性 Runner 注册令牌（首次注册后清空）', 'One-time runner enrollment token from Console', { sensitive: true }),
  spec('DSMATRIX_RUNNER_NAME', 'runner', 'runner', '宿主机 hostname', '自动注册时使用的节点名称', 'Runner node name during auto-registration'),
  spec('DSMATRIX_RUNNER_LABELS', 'runner', 'runner', '空', '自动注册时上报的节点标签（逗号分隔）', 'Comma-separated runner capability labels'),
  spec('DSMATRIX_RUNNER_CONCURRENCY', 'runner', 'runner', '1', '单 Runner 节点并发执行任务数', 'Concurrent task execution limit per runner node', { rangeOrFormat: '>= 1' }),
  spec('DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH', 'runner', 'runner', '0', '仅受控测试内网使用：允许 Runner 通过明文 HTTP 刷新组织签名公钥', 'Allow insecure HTTP org public-key refresh on non-loopback hosts (0/1)', { rangeOrFormat: '0 | 1' }),

  // ==================== Docker Compose & Deployment ====================
  spec('POSTGRES_USER', 'compose', 'compose_deploy', 'dsmatrix', 'PostgreSQL 主库用户名', 'PostgreSQL primary username'),
  spec('POSTGRES_PASSWORD', 'compose', 'compose_deploy', '—', 'PostgreSQL 主库密码', 'PostgreSQL primary password', { required: true, sensitive: true }),
  spec('POSTGRES_DB', 'compose', 'compose_deploy', 'dsmatrix', 'PostgreSQL 主库名称', 'PostgreSQL primary database name'),
  spec('LITELLM_DB_USER', 'compose', 'compose_deploy', '空（建议 litellm）', 'LiteLLM 独立最小权限数据库角色名', 'Dedicated least-privilege PostgreSQL user for LiteLLM'),
  spec('LITELLM_DB_PASSWORD', 'compose', 'compose_deploy', '空', 'LiteLLM 独立数据库角色密码', 'Password for dedicated LiteLLM PostgreSQL role', { sensitive: true }),
  spec('DSMATRIX_BIND_HOST', 'compose', 'compose_deploy', '127.0.0.1', '宿主机端口映射网卡（前置反代保 127.0.0.1，局域网直连设 0.0.0.0）', 'Host bind interface for port mapping (127.0.0.1 or 0.0.0.0)'),
  spec('DSMATRIX_PORT', 'compose', 'compose_deploy', '8080', '宿主机对外映射的管理服务端端口', 'Host port mapped to management server'),
  spec('LITELLM_PORT', 'compose', 'compose_deploy', '4000', '宿主机对外映射的 LiteLLM 端口（仅绑定 127.0.0.1）', 'Host loopback port mapped to LiteLLM'),
  spec('DSMATRIX_CONTAINER_PREFIX', 'compose', 'compose_deploy', 'dsmatrix', 'Docker 容器名称前缀', 'Container name prefix for Compose services'),
  spec('DSMATRIX_IMAGE_PREFIX', 'compose', 'compose_deploy', '空（预构建填 ghcr.io/bruc3van/）', '容器镜像仓库前缀（需含尾部斜杠 /）', 'Container registry prefix with trailing slash'),
  spec('DSMATRIX_IMAGE_TAG', 'compose', 'compose_deploy', 'latest', '容器镜像版本标签', 'Container image version tag'),
  spec('DSMATRIX_PULL_POLICY', 'compose', 'compose_deploy', 'missing', 'Compose 拉取策略（missing / always / never / build）', 'Compose image pull policy'),
  spec('DSMATRIX_DOCKER_GID', 'compose', 'compose_deploy', '0', '宿主机 Docker 套接字所属 GID（Linux 用 stat -c %g 获取）', 'Host GID owning the Docker daemon socket'),

  // ==================== Desktop Client (Electron / src/pro) ====================
  spec('DSMATRIX_HOME', 'desktop', 'desktop', '~/.dsmatrix', '桌面客户端企业/个人数据根目录覆盖', 'Override root data directory for desktop client'),
  spec('DSH_HOME', 'desktop', 'desktop', '由模式决定', '底层 DSH 运行时数据目录覆盖', 'Override underlying DSH runtime data directory'),
  spec('DSH_DESKTOP_MANAGED_DIR', 'desktop', 'desktop', '系统托管目录', '覆盖 MDM enrollment.json / managed.json 搜索目录（开发排障）', 'Override system managed configuration directory'),
  spec('DSH_DESKTOP_ALLOW_PLAINTEXT_SECRETS', 'desktop', 'desktop', '0', '非 macOS 无系统密钥环时的明文回退开关（生产禁用）', 'Allow plaintext secret fallback when OS keyring is unavailable (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('DSMATRIX_APPARMOR_EXEMPT', 'desktop', 'desktop', '0', 'Linux 终端标记已配置 AppArmor 豁免，跳过降级检测', 'Mark Linux host as AppArmor-exempt for sandbox check (0/1)', { rangeOrFormat: '0 | 1' }),
  spec('NODE_EXTRA_CA_CERTS', 'desktop', 'desktop', '空', 'Node 子进程额外信任的根 CA PEM 路径', 'Additional root CA PEM path for Node child processes'),
  spec('HTTP_PROXY', 'desktop', 'desktop', '系统代理', 'HTTP 出口代理地址（客户端与 IM 网关均支持）', 'HTTP outbound proxy URL'),
  spec('HTTPS_PROXY', 'desktop', 'desktop', '系统代理', 'HTTPS 出口代理地址（客户端与 IM 网关均支持）', 'HTTPS outbound proxy URL'),
  spec('NO_PROXY', 'desktop', 'desktop', '空', '绕过出口代理的主机/网段白名单', 'Comma-separated hosts bypassing outbound proxy'),
]

export const SERVER_ENV_CATALOG: readonly EnvVarSpec[] = ENV_CATALOG.filter((entry) => entry.component === 'server')
export const ENV_CATALOG_BY_SERVER_KEY: ReadonlyMap<string, EnvVarSpec> = new Map(
  SERVER_ENV_CATALOG.map((entry) => [entry.name, entry]),
)
