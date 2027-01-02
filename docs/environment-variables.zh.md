# DSMatrix 环境变量参考手册

本文档收录 DSMatrix（`2.3.0` 基线）全部公开环境变量、默认值、取值范围与安全说明，与源码元数据目录 [apps/server/src/env-catalog.ts](../apps/server/src/env-catalog.ts) 保持同步（由 `node scripts/check-env-catalog.mjs` 自动校验）。

- **快速生成配置**：在 `deploy/` 目录执行 `./init-env.sh --profiles core`（按需追加 `web,browser,im,runner,litellm`），脚本会自动生成独立随机密钥与最小 `.env`。
- **在线核对当前生效值**：服务端启动后，管理员可在控制台「系统 → 运行配置」（`#/runtime-config`）实时只读查看各环境变量的生效值、来源与风险提示（所有敏感凭据自动脱敏，不回传明文）。

---

## 1. 管理服务端（`dsmatrix-server`）

### 1.1 核心与数据库

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_PUBLIC_URL` | 必填 | `http(s)://host[:port]` | — | 对外可访问的完整服务根地址（客户端、浏览器、SSO 回调统一使用） |
| `DSMATRIX_SERVER_SECRET` | 必填 | `>= 32 bytes` | 是 | 加密密钥，用于保护存储凭据与派生会话密钥；请务必离线备份 |
| `DATABASE_URL` | `sqlite:./data/dsmatrix-server.sqlite` | `postgres://... \| sqlite:...` | 是 | 数据库连接串（生产环境须使用 PostgreSQL） |
| `PORT` | `8080` | `1–65535` | — | 管理服务端容器内监听端口 |
| `HOST` | `0.0.0.0` | IP / 主机名 | — | 管理服务端绑定网卡地址 |
| `DSMATRIX_TENANT_ID` | `default` | 字母数字及 `._-`（≤128） | — | 组织租户唯一标识 |
| `DSMATRIX_TENANT_NAME` | `My Organisation` | 字符串 | — | 首次初始化写入的默认组织名称（后续可在控制台修改） |
| `DSMATRIX_TIMEZONE` | `Asia/Shanghai` | IANA 时区 | — | 周期额度统计与日程计算的时区 |
| `DSMATRIX_DB_POOL_MAX` | `25` | `1–200` | — | PostgreSQL 连接池最大连接数 |
| `DSMATRIX_DB_STATEMENT_TIMEOUT_MS` | `60000` | `>= 0 ms` | — | PostgreSQL 单条 SQL 执行超时（`0` 表示不限） |
| `DSMATRIX_CONSOLE_DIR` | 内置 `apps/console/dist` | 目录路径 | — | 自定义管理控制台静态构建目录路径 |

### 1.2 网络、出站 SSRF 策略与企业私有 CA

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_OUTBOUND_POLICY` | `public` | `public \| intranet \| allow-all` | — | 出站 SSRF 策略：`public` 仅公网；`intranet` 放行 RFC1918 内网并硬拦截云元数据、回环与内部侧车；`allow-all` 放行全部私网（仅纯离线/本地演示） |
| `DSMATRIX_ALLOWED_PRIVATE_HOSTS` | 空 | 逗号分隔 `host[:port]` | — | 精确放行指定内网出站目标（始终拦截云元数据）；`.env` 中的私网 `DSMATRIX_UPSTREAM_URL`、`LITELLM_URL`、`OIDC_ISSUER` 会隐式加入 |
| `DSMATRIX_ALLOW_PRIVATE_ENDPOINTS` | `0` | `0 \| 1` | — | 兼容开关；设为 `1` 等价于 `DSMATRIX_OUTBOUND_POLICY=allow-all` |
| `DSMATRIX_TLS_CA_FILE` | 空 | PEM 文件路径 | — | 企业私有根 CA PEM 路径，同时用于服务端出站 HTTPS 与客户端 `/v1/tls-ca` 引导 |
| `DSMATRIX_TRUST_PROXY` | `off` | `off \| loopback \| private \| IP/CIDR列表` | — | 信任前置反向代理转发头（`X-Forwarded-For` / `X-Real-IP`）的来源白名单（支持 IPv4/IPv6 单地址与 CIDR，逗号分隔）；生产环境建议填写精确代理 IP/CIDR（如 `loopback,172.16.0.0/12`），避免使用宽泛 `private` |
| `DSMATRIX_REQUEST_TIMEOUT_MS` | `1800000` | `0` 或 `>= 70000 ms` | — | Node HTTP 服务整请求超时上限（毫秒，默认 30 分钟，适配低速内网大体积安装包与运行时包上传；`0` 表示不限制） |

### 1.3 身份认证、OIDC 与通讯录

> 飞书、钉钉、企业微信、OIDC 与密码策略均推荐在管理控制台「成员与身份 → 登录与通讯录」在线配置；环境变量仅作为首次引导或覆盖入口（控制台保存的配置优先）。

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_BOOTSTRAP_TOKEN` | 空 | 随机字符串 | 是 | 首次初始化控制台的一次性引导令牌（首位正式管理员登录后自动失效，建议移除） |
| `DSMATRIX_PASSWORD_LOGIN` | `0` | `0 \| 1` | — | 首次建库时的默认全员密码登录开关（后续可在控制台调整三态策略） |
| `DSMATRIX_AUTO_PROVISION` | `0` | `0 \| 1` | — | 允许未导入成员在首次 SSO 登录时自动建档 |
| `DSMATRIX_DEV_LOGIN` | `0` | `0 \| 1` | — | 开发评估免密登录开关（**生产环境严禁开启**） |
| `DSMATRIX_ACCESS_TOKEN_SECONDS` | `3600` | 秒 | — | 访问令牌（Access Token）有效期 |
| `DSMATRIX_REFRESH_TOKEN_DAYS` | `30` | 天 | — | 刷新令牌（Refresh Token）有效期 |
| `DSMATRIX_AUTH_RATE_LIMIT_PER_MIN` | `120` | `>= 1` | — | 单来源 IP 每分钟登录尝试限流上限 |
| `DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN` | `600` | `>= 1` | — | 单来源 IP 每分钟令牌兑换与登录流页限流上限 |
| `DSMATRIX_DIRECTORY` | 空 | `feishu \| dingtalk \| wecom` | — | 环境变量引导通讯录类型 |
| `DSMATRIX_DIRECTORY_SYNC_MINUTES` | `15` | `>= 1` | — | 通讯录定时同步周期（分钟） |
| `DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT` | `20` | `0–100` | — | 单次通讯录同步允许停用成员的最大比例阈值（%），防止接口异常误停全员 |
| `OIDC_ISSUER` | 空 | URL | — | OIDC 身份提供方 Issuer URL |
| `OIDC_CLIENT_ID` | 空 | 字符串 | — | OIDC Client ID（设置 `OIDC_ISSUER` 时必填） |
| `OIDC_CLIENT_SECRET` | 空 | 字符串 | 是 | OIDC Client Secret（机密客户端） |
| `OIDC_LABEL` | `SSO` | 字符串 | — | 登录页展示的 OIDC 按钮名称 |
| `OIDC_SCOPES` | `openid profile email` | 空格分隔 | — | OIDC 请求 Scope 列表（自动补齐 `openid`） |
| `OIDC_TRUST_EMAIL` | `0` | `0 \| 1` | — | 是否信任未带 `email_verified=true` 标记的 OIDC 邮箱声明 |
| `OIDC_FETCH_USERINFO` | `1` | `0 \| 1` | — | 登录后是否拉取 `userinfo_endpoint` 补全用户声明 |
| `OIDC_NAME_CLAIM` | `name` | 声明路径 | — | OIDC 显示名声明路径 |
| `OIDC_EMAIL_CLAIM` | `email` | 声明路径 | — | OIDC 邮箱声明路径 |
| `OIDC_CLAIM_MAPPINGS` | 空 | `key=claimPath,...` | — | OIDC 声明到成员扩展属性映射（如 `employee_id=employeeNumber`） |
| `OIDC_CAPTURE_EXTRA_CLAIMS` | `0` | `0 \| 1` | — | 是否采集非保留标量 OIDC 声明到成员属性 |
| `OIDC_MATCH_ATTRIBUTE` | 空 | 属性名 | — | 首次 OIDC 登录匹配已有账号的成员属性名（如 `employee_id`） |
| `FEISHU_APP_ID` | 空 | 字符串 | — | 飞书应用 App ID（通讯录/扫码/Webhook） |
| `FEISHU_APP_SECRET` | 空 | 字符串 | 是 | 飞书应用 App Secret |
| `FEISHU_API_URL` | `https://open.feishu.cn` | URL | — | 飞书开放平台 API 根地址（国际版 Lark 可覆盖） |
| `FEISHU_ACCOUNTS_URL` | `https://accounts.feishu.cn` | URL | — | 飞书账号授权页根地址 |
| `DINGTALK_CLIENT_ID` | 空 | 字符串 | — | 钉钉应用 Client ID / AppKey |
| `DINGTALK_CLIENT_SECRET` | 空 | 字符串 | 是 | 钉钉应用 Client Secret / AppSecret |
| `DINGTALK_CORP_ID` | 空 | 字符串 | — | 钉钉组织 CorpId |
| `DINGTALK_API_URL` | `https://api.dingtalk.com` | URL | — | 钉钉新版 API 根地址 |
| `DINGTALK_OAPI_URL` | `https://oapi.dingtalk.com` | URL | — | 钉钉旧版 OAPI 根地址 |
| `DINGTALK_LOGIN_URL` | `https://login.dingtalk.com` | URL | — | 钉钉扫码登录页根地址 |
| `WECOM_CORP_ID` | 空 | 字符串 | — | 企业微信 CorpId |
| `WECOM_AGENT_ID` | 空 | 字符串 | — | 企业微信自建应用 AgentId |
| `WECOM_SECRET` | 空 | 字符串 | 是 | 企业微信应用 Secret |
| `WECOM_API_URL` | `https://qyapi.weixin.qq.com` | URL | — | 企业微信 API 根地址 |
| `WECOM_LOGIN_URL` | `https://login.work.weixin.qq.com` | URL | — | 企业微信扫码登录根地址 |

### 1.4 模型与 MCP 代理网关

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_GATEWAY` | `direct` | `direct \| litellm \| none` | — | 模型代理网关模式（默认内置 `direct` 网关） |
| `DSMATRIX_UPSTREAM_URL` | 空 | URL | — | 内置网关默认 OpenAI 兼容上游基址（控制台可配置多上游） |
| `DSMATRIX_UPSTREAM_KEY` | 空 | API Key | 是 | 内置网关默认上游 API Key（设置 `DSMATRIX_UPSTREAM_URL` 时必填） |
| `LITELLM_URL` | 空 | URL | — | LiteLLM 网关基址（`DSMATRIX_GATEWAY=litellm` 时必填） |
| `LITELLM_MASTER_KEY` | 空 | API Key | 是 | LiteLLM Master Key（`DSMATRIX_GATEWAY=litellm` 时必填） |
| `DSMATRIX_GATEWAY_CREDENTIAL` | `DSMATRIX_ORG_GATEWAY_KEY` | 凭据名 | — | 下发到客户端的虚拟网关密钥凭据名 |
| `DSMATRIX_GATEWAY_KEY_DURATION` | `30d` | LiteLLM 时长 | — | LiteLLM 虚拟密钥有效期 |
| `DSMATRIX_GATEWAY_MAX_BUDGET` | 空 | 美元 | — | LiteLLM 单用户预算上限（可选） |
| `DSMATRIX_GATEWAY_MAX_CONCURRENT` | `16` | `>= 1` | — | 内置网关单用户最大并发请求数 |
| `DSMATRIX_GATEWAY_MAX_TOTAL_CONCURRENT` | `max(64, maxConcurrent*16)` | `1–10000` | — | 服务端进程级模型与 MCP 代理总并发请求上限 |
| `DSMATRIX_GATEWAY_MAX_TOTAL_BUFFER_MB` | `256` | `16–4096` | — | 在途 LLM/MCP 请求体总缓冲内存上限（MiB） |
| `DSMATRIX_MCP_MAX_SSE_TOTAL` | `1000` | `16–50000` | — | 服务端同时保持的 MCP GET SSE 流数量上限 |
| `DSMATRIX_GATEWAY_STREAM_IDLE_TIMEOUT_MS` | `300000` | `1–2147483647` | — | 等待上游响应头或下一流式分块的空闲超时（毫秒） |
| `DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS` | `0` | `0 \| 1` | — | 网关硬 DLP 紧急降级为仅审计开关（仅应急，触发高危审计） |

### 1.5 存储、知识库、产物与分发限流

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_KNOWLEDGE_DIR` | `./data/knowledge-blobs` | 目录路径 | — | 企业知识库内容寻址文件存储目录 |
| `DSMATRIX_KNOWLEDGE_MAX_FILE_MB` | `50` | `1–500` | — | 知识库单文件上传大小上限（MiB） |
| `DSMATRIX_KNOWLEDGE_AUTO_SYNC_MAX_FILE_MB` | `50` | `1–500` | — | 客户端自动同步单文件大小阈值（MiB，超限转为按需拉取） |
| `DSMATRIX_KNOWLEDGE_CLIENT_MAX_LOCAL_GB` | `10` | `1–100` | — | 单台终端知识库本地缓存容量上限（GiB） |
| `DSMATRIX_KNOWLEDGE_DEFAULT_QUOTA_GB` | `10` | `1–10000` | — | 租户知识库默认物理存储配额（GiB） |
| `DSMATRIX_KNOWLEDGE_TRASH_RETENTION_DAYS` | `30` | `>= 0` | — | 知识库回收站软删除文档保留天数（`0` 表示永久保留） |
| `DSMATRIX_KNOWLEDGE_MAX_VERSIONS` | `50` | `1–500` | — | 单个知识库文档最大保留历史版本数 |
| `DSMATRIX_MARKET_PACKAGE_MAX_MB` | `32` | `1–100` | — | 插件市场 `.tgz` 上传包体积上限（MiB） |
| `DSMATRIX_RUNTIME_PACKS_DIR` | `./data/runtime-packs` | 目录路径 | — | 离线 Agent Python 运行时托管目录 |
| `DSMATRIX_RUNTIME_PACK_MAX_MB` | `512` | `10–1024` | — | 离线运行时压缩包上传体积上限（MiB） |
| `DSMATRIX_CLIENT_RELEASES_DIR` | `./data/client-releases` | 目录路径 | — | 客户端托管安装包存储目录 |
| `DSMATRIX_CLIENT_RELEASE_MAX_MB` | `512` | `10–2048` | — | 客户端安装包上传体积上限（MiB） |
| `DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT` | `32` | `0–1000` | — | 下载门户与自动更新默认最大并发下载数（`0` 不限） |
| `DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS` | `0` | `0–10000` | — | 单连接客户端安装包下载限速（MB/s，`0` 不限） |
| `DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS` | `0` | `0–10000` | — | 全局汇总客户端安装包下载限速（MB/s，`0` 不限） |
| `DSMATRIX_ARTIFACTS_DIR` | `./data/artifact-blobs` | 目录路径 | — | 任务运行交付产物内容寻址存储目录 |

### 1.6 数据留存与长轮询限流

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_REQUEST_RETENTION_DAYS` | `400` | `>= 0` | — | 网关调用请求明细留存天数（`0` 永久留存） |
| `DSMATRIX_AUDIT_RETENTION_DAYS` | `0` | `>= 0` | — | 审计日志留存天数（默认 `0` 永久留存） |
| `DSMATRIX_RUN_RETENTION_DAYS` | `90` | `>= 0` | — | 自主任务运行记录与产物留存天数（`0` 永久留存） |
| `DSMATRIX_OFFBOARDED_WORKSPACE_RETENTION_DAYS` | `30` | `>= 0` | — | 离职/停用成员云端工作区卷宽限保留天数 |
| `DSMATRIX_RUN_QUEUE_TIMEOUT_MINUTES` | `1440` | `1–43200` | — | 任务排队等待分配执行节点的超时时间（分钟） |
| `DSMATRIX_WATCH_MAX_CONCURRENT` | `2000` | `10–100000` | — | 单服务端进程 `/v1/desired-state/watch` 长轮询并发上限 |
| `DSMATRIX_WATCH_POLL_INTERVAL_MS` | `10000` | `100–60000` | — | 长轮询无推送通知时的兜底检查间隔（毫秒） |

### 1.7 服务端对接执行面、浏览器池与 IM

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_ORCHESTRATOR_URL` | 空 | URL | — | 云端工作区编排器服务地址（设置后启用云端工作区） |
| `DSMATRIX_ORCHESTRATOR_TOKEN` | 空 | `>= 32 bytes` | 是 | 服务端与编排器内部鉴权令牌（勿复用 `DSMATRIX_SERVER_SECRET`） |
| `DSMATRIX_INTERNAL_SERVER_URL` | 空 | URL | — | 云端工作区容器回连管理服务端的内部地址 |
| `DSMATRIX_WEB_IMAGE` | `dsmatrix-web:latest` | 镜像名 | — | 云端 Web 工作区默认镜像名 |
| `DSMATRIX_VIRTUAL_DESKTOP_IMAGE` | 空 | 镜像名 | — | 云端虚拟桌面镜像名（配置后启用虚拟桌面与接管） |
| `DSMATRIX_WEB_CPUS` | `2` | `1–32` | — | 云端 Web 工作区默认 CPU 核数 |
| `DSMATRIX_WEB_MEMORY_MB` | `2048` | `256–65536` | — | 云端 Web 工作区默认内存上限（MiB） |
| `DSMATRIX_WEB_DISK_QUOTA_MB` | `5120` | `256–512000` | — | 云端 Web 工作区默认磁盘配额（MiB） |
| `DSMATRIX_WEB_IDLE_MINUTES` | `30` | `1–1440` | — | 云端 Web 工作区闲置自动休眠时间（分钟） |
| `DSMATRIX_WEB_MAX_ACTIVE` | `50` | `1–1000` | — | 单租户同时活跃云端工作区数量上限 |
| `DSMATRIX_VIRTUAL_DESKTOP_CPUS` | `2` | `1–32` | — | 云端虚拟桌面默认 CPU 核数 |
| `DSMATRIX_VIRTUAL_DESKTOP_MEMORY_MB` | `4096` | `512–65536` | — | 云端虚拟桌面默认内存上限（MiB） |
| `DSMATRIX_VIRTUAL_DESKTOP_MAX_ACTIVE` | `5` | `1–1000` | — | 单租户同时活跃虚拟桌面数量上限 |
| `DSMATRIX_VD_IDLE_DEMOTE_MINUTES` | `15` | `5–1440` | — | 虚拟桌面闲置自动降级回 Web 工作区时间（分钟） |
| `DSMATRIX_VNC_TAKEOVER_TIMEOUT_SECONDS` | `600` | `30–3600` | — | 虚拟桌面限时 HTML5 noVNC 接管默认超时（秒） |
| `DSMATRIX_WEB_RUNTIME_CLASS` | 空 | 字符串 | — | 云端 Web 工作区容器 RuntimeClass（如 `gvisor`） |
| `DSMATRIX_VIRTUAL_DESKTOP_RUNTIME_CLASS` | 空 | 字符串 | — | 云端虚拟桌面容器 RuntimeClass |
| `DSMATRIX_WEB_TICKET_TTL_SECONDS` | `60` | `10–300` | — | `/app/:workspaceId/*` 短时 HMAC 票据有效期（秒） |
| `DSMATRIX_BROWSER_POOL_URL` | 空 | URL | — | 隔离浏览器池服务内部地址 |
| `DSMATRIX_BROWSER_POOL_TOKEN` | 空 | `>= 32 bytes` | 是 | 服务端与浏览器池鉴权令牌 |
| `DSMATRIX_BROWSER_POOL_MAX_SESSIONS` | `10` | `1–500` | — | 隔离浏览器池全局并发会话上限 |
| `DSMATRIX_BROWSER_POOL_MAX_PER_USER` | `2` | `1–50` | — | 单用户隔离浏览器池并发会话上限 |
| `DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS` | `180000` | `5000–600000` | — | 隔离浏览器会话无操作自动回收时间（毫秒） |
| `DSMATRIX_BROWSER_POOL_SESSION_TTL_MS` | `600000` | `10000–1800000` | — | 隔离浏览器会话最长存活时间（毫秒） |
| `DSMATRIX_IM_GATEWAY_URL` | 空 | URL | — | 独立 IM 长连接网关内部地址 |
| `DSMATRIX_IM_GATEWAY_TOKEN` | 空 | `>= 32 bytes` | 是 | 服务端与 IM 网关内部鉴权令牌 |
| `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` | `100` | `1–10000` | — | 租户个人微信/IM 绑定账号数量上限 |
| `FEISHU_VERIFICATION_TOKEN` | 空 | 字符串 | 是 | 飞书旧版 Webhook 回调校验令牌 |
| `FEISHU_ENCRYPT_KEY` | 空 | 字符串 | 是 | 飞书旧版 Webhook 回调解密密钥 |
| `FEISHU_BOT_APP_ID` | 回退 `FEISHU_APP_ID` | 字符串 | — | 飞书机器人独立 App ID（可选） |
| `FEISHU_BOT_APP_SECRET` | 回退 `FEISHU_APP_SECRET` | 字符串 | 是 | 飞书机器人独立 App Secret |
| `FEISHU_API_BASE` | 回退 `FEISHU_API_URL` | URL | — | 飞书 Webhook 出站 API 根地址 |
| `DINGTALK_WEBHOOK_SIGN_SECRET` | 空 | 字符串 | 是 | 钉钉 Webhook 回调验签密钥 |
| `DINGTALK_API_BASE` | 回退 `DINGTALK_API_URL` | URL | — | 钉钉 Webhook 出站 API 根地址 |
| `WECOM_CALLBACK_TOKEN` | 空 | 字符串 | 是 | 企业微信 Webhook 回调 Token |
| `WECOM_CALLBACK_AES_KEY` | 空 | 字符串 | 是 | 企业微信 Webhook 回调 EncodingAESKey |
| `WECOM_API_BASE` | 回退 `WECOM_API_URL` | URL | — | 企业微信 Webhook 出站 API 根地址 |

---

## 2. 容器编排器（`dsmatrix-orchestrator`）

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_ORCHESTRATOR_TOKEN` | 必填 | `>= 32 bytes` | 是 | 编排器 API 鉴权令牌（须与服务端一致） |
| `DSMATRIX_ORCHESTRATOR_HOST` | `0.0.0.0` | IP / 主机名 | — | 编排器 HTTP 监听地址 |
| `DSMATRIX_ORCHESTRATOR_PORT` | `8091` | `1–65535` | — | 编排器 HTTP 监听端口 |
| `DSMATRIX_ORCHESTRATOR_DRIVER` | `docker` | `docker \| kubernetes` | — | 容器调度驱动 |
| `DSMATRIX_CONTAINER_RUNTIME` | `runc` | `runc \| runsc` | — | 容器运行时（`runsc` 对应 gVisor） |
| `DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES` | `dsmatrix-web:latest` | 逗号分隔镜像名 | — | 允许拉起的工作区镜像白名单（未显式设置时回退 `DSMATRIX_WEB_IMAGE`） |
| `DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES` | 空 | 逗号分隔名称 | — | 允许调度的容器 RuntimeClass 白名单 |
| `DSMATRIX_EXEC_NETWORK` | `dsmatrix-exec-net` | 网络名 | — | 隔离工作区使用的 Docker 桥接网络名（`enable_icc=false`） |
| `DSMATRIX_ORCHESTRATOR_RETURN_HOST` | `host.docker.internal` | 主机名 | — | 返回给服务端的工作区访问主机名 |
| `DSMATRIX_ORCHESTRATOR_BIND_HOST` | `auto` | `auto \| IP` | — | 工作区容器宿主机映射地址（`auto` 自动探测或指定 IP/`0.0.0.0`/`127.0.0.1`） |
| `DSMATRIX_ORCHESTRATOR_MAX_ACTIVE` | `50` | `1–1000` | — | 编排器硬上限：同时运行的工作区容器总数 |
| `DSMATRIX_ORCHESTRATOR_MAX_MEMORY_MB` | `8192` | `256–65536` | — | 编排器硬上限：单工作区最大内存（MiB） |
| `DSMATRIX_ORCHESTRATOR_MAX_CPUS` | `8` | `1–64` | — | 编排器硬上限：单工作区最大 CPU 核数 |
| `DSMATRIX_ORCHESTRATOR_MAX_DISK_MB` | `20480` | `256–512000` | — | 编排器硬上限：单工作区最大磁盘配额（MiB） |
| `DSMATRIX_ORCHESTRATOR_MAX_PIDS` | `512` | `64–4096` | — | 编排器硬上限：单工作区最大进程数 |
| `DSMATRIX_ORCHESTRATOR_READY_TIMEOUT_MS` | `60000` | `1000–180000` | — | 等待新工作区容器就绪探测的超时时间（毫秒） |
| `DOCKER_SOCKET_PATH` | `/var/run/docker.sock` | 路径 | — | Docker 驱动连接的守护进程套接字路径 |
| `DSMATRIX_DOCKER_VOLUME_DRIVER` | 默认 `local` | 驱动名 | — | Docker 命名卷存储驱动（支持配额时可指定） |
| `DSMATRIX_DOCKER_VOLUME_SIZE_OPT` | 非 `local` 默认 `size` | 键名 | — | 传递给自定义卷驱动的磁盘配额参数名 |
| `DSMATRIX_DOCKER_STORAGE_OPT_SIZE` | `0` | `0 \| 1` | — | 是否对工作区根文件系统启用 Docker `storage-opt size` 限额 |
| `DSMATRIX_K8S_API_URL` | 集群内自动发现 | URL | — | Kubernetes API Server 地址 |
| `DSMATRIX_K8S_NAMESPACE` | `dsmatrix-workspaces` | 命名空间 | — | Kubernetes 工作区 Pod 所在命名空间 |
| `DSMATRIX_K8S_STORAGE_CLASS` | 集群默认 | StorageClass | — | Kubernetes 工作区 PVC 使用的 StorageClass |
| `DSMATRIX_K8S_RUNTIME_CLASS` | 空 | RuntimeClass | — | Kubernetes 默认 Pod RuntimeClass（如 `gvisor`） |
| `DSMATRIX_K8S_ALLOWED_RUNTIME_CLASSES` | 回退 `DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES` | 逗号分隔 | — | Kubernetes 允许的 RuntimeClass 白名单 |
| `DSMATRIX_K8S_TOKEN_FILE` | `/var/run/secrets/kubernetes.io/serviceaccount/token` | 文件路径 | — | Kubernetes ServiceAccount Token 文件路径 |
| `DSMATRIX_K8S_CA_FILE` | `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` | 文件路径 | — | Kubernetes API 根 CA 证书文件路径 |
| `DSMATRIX_K8S_WORKSPACE_SA` | `dsmatrix-workspace` | SA 名称 | — | 工作区 Pod 绑定的最小权限 ServiceAccount |

---

## 3. 隔离浏览器池（`dsmatrix-browser-pool`）

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_BROWSER_POOL_TOKEN` | 必填 | `>= 32 bytes` | 是 | 浏览器池 API 鉴权令牌（须与服务端一致） |
| `DSMATRIX_BROWSER_POOL_HOST` | `0.0.0.0` | IP / 主机名 | — | 浏览器池 HTTP 监听地址 |
| `DSMATRIX_BROWSER_POOL_PORT` | `8092` | `1–65535` | — | 浏览器池 HTTP 监听端口 |
| `DSMATRIX_BROWSER_POOL_MAX_SESSIONS` | `10` | `1–500` | — | 浏览器池进程级并发会话上限 |
| `DSMATRIX_BROWSER_POOL_IDLE_TIMEOUT_MS` | `180000` | `5000–600000` | — | 单会话闲置回收超时（毫秒） |
| `DSMATRIX_BROWSER_POOL_SESSION_TTL_MS` | `600000` | `10000–1800000` | — | 单会话最大生命周期（毫秒） |
| `DSMATRIX_BROWSER_POOL_CHROMIUM_PATH` | 自动探测 | 可执行文件路径 | — | 自定义 Chromium 可执行文件路径 |
| `DSMATRIX_BROWSER_ENABLE_SANDBOX` | `0` | `0 \| 1` | — | 是否启用 Chromium OS 沙箱（容器支持 userns 时建议设 `1`） |

---

## 4. IM 长连接网关（`dsmatrix-im-gateway`）

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_IM_GATEWAY_TOKEN` | 必填 | `>= 32 bytes` | 是 | IM 网关 API 鉴权令牌（须与服务端一致） |
| `DSMATRIX_IM_GATEWAY_HOST` | `0.0.0.0` | IP / 主机名 | — | IM 网关监听地址 |
| `DSMATRIX_IM_GATEWAY_PORT` | `8093` | `1–65535` | — | IM 网关监听端口 |
| `DSMATRIX_IM_SERVER_CALLBACK_URL` | `http://server:8080` | URL | — | IM 网关向管理服务端投递入站消息的回调地址 |
| `DSMATRIX_SERVER_INTERNAL_URL` | 回退 `DSMATRIX_IM_SERVER_CALLBACK_URL` | URL | — | IM 网关回调地址的兼容回退变量 |
| `DSMATRIX_IM_GATEWAY_INSTANCE_ID` | 随机生成 / `im-gw-1` | 字符串 | — | IM 网关实例标识 |
| `DSMATRIX_IM_GATEWAY_POOL_TAG` | `default` | 字符串 | — | IM 网关实例池分组标签（用于多出口 IP 池扩容） |
| `DSMATRIX_IM_MAX_PERSONAL_ACCOUNTS` | `100` | `>= 1` | — | 单网关实例承载的个人 IM 账号上限 |
| `DSMATRIX_IM_ALLOWED_ENDPOINT_HOSTS` | 空 | 逗号分隔 `host[:port]` | — | 私有化 IM 服务端主机白名单（供私有飞书/钉钉/企微使用） |
| `DSMATRIX_TLS_CA_FILE` | 空 | PEM 文件路径 | — | IM 网关出站 HTTPS/WSS 信任的私有根 CA PEM 路径 |
| `DSMATRIX_WEIXIN_ILINK_API_BASE` | 官方默认地址 | URL | — | 个人微信 iLink API 基址覆盖 |
| `DSMATRIX_WEIXIN_CDN_BASE` | 官方默认地址 | URL | — | 个人微信媒体 CDN 基址覆盖 |
| `DSMATRIX_WEIXIN_TYPING_KEEPALIVE_MS` | 内置默认值 | 毫秒 | — | 个人微信输入中状态保活间隔 |

---

## 5. 无头执行节点（`dsmatrix-runner`）

| 变量名 | 默认值 | 取值/格式 | 敏感 | 说明 |
| --- | --- | --- | :---: | --- |
| `DSMATRIX_RUNNER_MASTER_KEY` | 必填（或用 `_FILE`） | 32 字节 Hex | 是 | 封装 Runner 本地凭据与组织公钥的主密钥 |
| `DSMATRIX_RUNNER_MASTER_KEY_FILE` | 空 | 文件路径 | — | 从文件读取 Runner 主密钥（优先于环境变量，推荐 systemd/K8s） |
| `DSMATRIX_RUNNER_DATA_DIR` | `./.dsmatrix-runner` | 目录路径 | — | Runner 状态、运行目录与缓存根目录 |
| `DSMATRIX_SERVER_URL` | `http://server:8080` | URL | — | Runner 注册与拉取任务的管理服务端地址 |
| `DSMATRIX_RUNNER_TOKEN` | 空 | 一次性令牌 | 是 | 控制台生成的一次性 Runner 注册令牌（首次注册后清空） |
| `DSMATRIX_RUNNER_NAME` | 宿主机 hostname | 字符串 | — | 自动注册时使用的节点名称 |
| `DSMATRIX_RUNNER_LABELS` | 空 | 逗号分隔标签 | — | 自动注册时上报的节点能力标签 |
| `DSMATRIX_RUNNER_CONCURRENCY` | `1` | `>= 1` | — | 单 Runner 节点并发执行任务数 |
| `DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH` | `0` | `0 \| 1` | — | 仅受控测试内网使用：允许 Runner 通过明文 HTTP 刷新组织签名公钥 |

---

## 6. Docker Compose 部署编排变量（`deploy/docker-compose.yml`）

| 变量名 | 默认值 | 敏感 | 说明 |
| --- | --- | :---: | --- |
| `POSTGRES_USER` | `dsmatrix` | — | PostgreSQL 主库用户名 |
| `POSTGRES_PASSWORD` | 必填 | 是 | PostgreSQL 主库密码 |
| `POSTGRES_DB` | `dsmatrix` | — | PostgreSQL 主库名称 |
| `LITELLM_DB_USER` | 空（建议 `litellm`） | — | LiteLLM 独立最小权限数据库角色名 |
| `LITELLM_DB_PASSWORD` | 空 | 是 | LiteLLM 独立数据库角色密码 |
| `DSMATRIX_BIND_HOST` | `127.0.0.1` | — | 宿主机端口映射网卡（前置反代保持 `127.0.0.1`，局域网直连设 `0.0.0.0`） |
| `DSMATRIX_PORT` | `8080` | — | 宿主机对外映射的管理服务端端口 |
| `LITELLM_PORT` | `4000` | — | 宿主机对外映射的 LiteLLM 端口（仅绑定 `127.0.0.1`） |
| `DSMATRIX_CONTAINER_PREFIX` | `dsmatrix` | — | Docker 容器名称前缀 |
| `DSMATRIX_IMAGE_PREFIX` | 空（预构建填 `ghcr.io/bruc3van/`） | — | 容器镜像仓库前缀（需含尾部斜杠 `/`） |
| `DSMATRIX_IMAGE_TAG` | `latest` | — | 容器镜像版本标签 |
| `DSMATRIX_PULL_POLICY` | `missing` | — | Compose 拉取策略（`missing` / `always` / `never` / `build`） |
| `DSMATRIX_DOCKER_GID` | `0` | — | 宿主机 `/var/run/docker.sock` 所属 GID（Linux 用 `stat -c '%g' /var/run/docker.sock` 获取） |

---

## 7. 桌面客户端（Electron / `src/pro`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `DSMATRIX_HOME` | `~/.dsmatrix` | 桌面客户端企业/个人数据根目录覆盖 |
| `DSH_HOME` | 由模式决定 | 底层 DSH 运行时数据目录覆盖（打包版与企业模式下默认忽略外部覆盖，请统一用 `DSMATRIX_HOME`） |
| `DSH_DESKTOP_MANAGED_DIR` | 系统托管目录 | 覆盖 MDM `enrollment.json` / `managed.json` 搜索目录（开发排障） |
| `DSH_DESKTOP_ALLOW_PLAINTEXT_SECRETS` | `0` | 非 macOS 无系统密钥环时的明文回退开关（生产禁用） |
| `DSMATRIX_APPARMOR_EXEMPT` | `0` | Linux 终端标记已配置 AppArmor 豁免，跳过降级检测 |
| `NODE_EXTRA_CA_CERTS` | 空 | Node 子进程额外信任的根 CA PEM 路径 |
| `HTTP_PROXY` | 系统代理 | HTTP 出口代理地址（客户端与 IM 网关均支持） |
| `HTTPS_PROXY` | 系统代理 | HTTPS 出口代理地址（客户端与 IM 网关均支持） |
| `NO_PROXY` | 空 | 绕过出口代理的主机/网段白名单 |
