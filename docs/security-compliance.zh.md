# DSMatrix 企业内网安全扫描与合规说明

本文档面向企业 IT 运维与信息安全评审团队，说明 DSMatrix 服务端、容器编排及桌面客户端已实施的安全控制基线、内网生产部署核对项，以及在 DAST、SAST、SCA、容器基线与终端 EDR 扫描中可能触发的受控告警及其技术依据。

## 1. 安全架构基线总览

| 安全域 | 已实施机制 |
|---|---|
| 数据访问与注入防护 | 服务端全部 SQL 查询均采用参数化占位符（PostgreSQL / SQLite 可移植子集）；管理控制台前端零 `innerHTML` / `eval` 调用；上传 SVG 经严格白名单解析；知识库 HTML/SVG 预览强制降级为 `text/plain` + `sandbox` CSP；插件 tarball 与压缩包解压执行路径穿越、符号链接及解压体积上限校验。 |
| 身份认证与会话控制 | 本地密码使用 `scrypt`（`N=16384, r=8, p=1, keylen=64`）+ 并发队列限流 + 恒定时间比对；设备认证采用 Ed25519 签名证明 + 5 分钟时间窗 + 双层防重放；Refresh Token 单次轮换并在复用时吊销关联会话与设备密钥；写操作与文件下载启用 `Origin` / `Sec-Fetch-Site` 跨站拦截。 |
| 凭据与审计完整性 | 上游模型与远程 MCP 密钥经 HKDF + AES-256-GCM 加密留存服务端网关，按设备/运行实例签发 `sk-dsmatrix-*` 代理密钥；桌面端本地凭据默认 fail-closed 接入系统密钥链（DPAPI / Keychain / libsecret）；管理变更与拦截事件写入 SHA-256 哈希链审计日志。 |
| 出站 SSRF 与隔离 | 市场源拉取、OIDC 发现、LLM 代理与 MCP 代理统一经 DNS 钉选的 `safeOutboundFetch` 拦截回环、RFC1918 私网、链路本地、云元数据（含 IPv4-mapped / NAT64 `64:ff9b:1::/48` / Teredo `2001::/32` / 废弃 site-local / 丢弃段）及控制面侧车（数据库、编排器、浏览器池、IM 网关）地址；浏览器池内置受控出口代理并在 TCP 连接阶段固定已校验 IP；IM 适配器对入站附件执行 OOXML/ZIP64 宏与压缩炸弹校验，并对私有化 IM 端点执行 DNS/IP 钉扎。 |
| 端侧策略与执行边界 | 企业模式由服务端强制置位 `security.locked = true` 单一事实来源（不叠加本地个人护栏或信任白名单），新初始化租户默认开启云端网关 DLP 仅审计模式；个人模式独立管控 `.env` 读/写/删保护，持久化信任白名单（`security-trusted-allowances.json`）严格限定只读并防篡改；自主运行令牌实施模型/MCP/知识库交集围栏，VNC 接管限定 `RFB 003.008` + 单次 HMAC 票据，知识库大文件下载采用 120 秒短时票据鉴权。 |
| HTTP 响应基线 | 服务端默认输出 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: same-origin`、`Cache-Control: no-store`、`Permissions-Policy`、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin` 及默认 API CSP；当 `DSMATRIX_PUBLIC_URL` 为 HTTPS 时自动启用 `Strict-Transport-Security`。 |
| 容器运行基线 | 全部核心与侧车镜像默认以非 root 用户 `10001:10001` 运行；Compose 核心服务（`server`/`runner`/`orchestrator`/`browser-pool`/`im-gateway`）默认配置 `cap_drop: [ALL]`、`read_only: true`、`no-new-privileges:true` 与 `pids_limit`，K8s 工作负载默认启用 `runAsNonRoot`、`readOnlyRootFilesystem: true`、`allowPrivilegeEscalation: false` 及 `capabilities.drop: [ALL]`（`postgres`/`litellm` 与一次性数据目录属主初始化容器按组件要求最小化配置）；主服务端镜像通过 `--no-optional` 排除 `playwright-core`。 |

---

## 2. 企业内网生产部署安全核对项

在执行内网安全扫描或正式上线前，运维人员应确认以下配置：

1. **TLS 终结与暴露面收敛**
   - `deploy/docker-compose.yml` 默认将管理服务端绑定至 `127.0.0.1:${DSMATRIX_PORT:-8080}:8080`，须在其前置 HTTPS 反向代理（Nginx / Envoy / 企业负载均衡）终结 TLS，并将 `DSMATRIX_PUBLIC_URL` 配置为 `https://` 地址，以同时启用 `Secure` Cookie 与 HSTS。
   - 若企业使用内部私有 CA 签发证书，应通过只读卷挂载根 CA 证书并设置 `DSMATRIX_TLS_CA_FILE`；该 CA 同时供管理服务端自身出站 HTTPS 请求（模型上游、MCP、市场源、OIDC）信任与桌面客户端结合带外 `#key=` 指纹完成应用内信任引导。
2. **禁止在生产环境开启调试开关**
   - 保持 `DSMATRIX_DEV_LOGIN=0`、`DSMATRIX_GATEWAY_DLP_EMERGENCY_BYPASS=0`；
   - 服务端默认采用 `DSMATRIX_OUTBOUND_POLICY=public` 出站 SSRF 防护，拒绝访问回环、RFC1918、链路本地、CGNAT 及云元数据地址（`.env` 中运维显式填写且指向私网/内网/回环主机的 `DSMATRIX_UPSTREAM_URL` / `LITELLM_URL` / `OIDC_ISSUER` 主机端口自动加入白名单）。
   - 针对公网/混合部署确需访问少量内网服务的场景，**优先配置精确白名单** `DSMATRIX_ALLOWED_PRIVATE_HOSTS=vllm.internal:8000`（逗号分隔 `host` 或 `host:port`）；针对企业内网私有化部署（多内网模型/MCP/OIDC），可设为 `DSMATRIX_OUTBOUND_POLICY=intranet`（离线部署包默认开启），放行 RFC1918 内网目标的同时**始终硬拦截云元数据 IP（含 IPv4-mapped / NAT64 `64:ff9b:1::/48` / Teredo `2001::/32` / 6to4 等 IPv6 形态）、回环地址、链路本地及动态推导的控制面内部主机（数据库、编排器、浏览器池、IM 网关）**；仅在完全隔离的纯内网或本机演示环境下按需开启全量开关 `DSMATRIX_ALLOW_PRIVATE_ENDPOINTS=1`；
   - 部署后可在控制台「系统 → 运行配置」（`#/runtime-config`）只读核对当前生效的出站策略、私有 CA 状态与高危开关告警（完整变量见 [环境变量参考手册](environment-variables.zh.md)）；
   - 完成首位正式管理员初始化后，确认初始引导令牌（`DSMATRIX_BOOTSTRAP_TOKEN`）已自动失效并从部署配置中移除。
3. **数据库最小权限隔离与限流参数**
   - 启用 LiteLLM 网关（`--profile litellm`）时，应同时配置 `LITELLM_DB_USER` 与 `LITELLM_DB_PASSWORD`（`deploy/init-env.sh` 自动生成），由 `deploy/postgres-init-roles.sh` 创建仅拥有 `litellm` 数据库权限的独立非超级用户角色，禁止与管理服务端复用同一 PostgreSQL 凭据。若从存量已初始化的 `postgres` 数据卷升级启用独立角色，需手工执行以下 SQL 完成建角与赋权后再更新环境变量：
     ```sql
     CREATE ROLE litellm LOGIN PASSWORD '<LITELLM_DB_PASSWORD>';
     ALTER DATABASE litellm OWNER TO litellm;
     REVOKE ALL ON DATABASE litellm FROM PUBLIC;
     REVOKE ALL ON DATABASE dsmatrix FROM PUBLIC;
     REVOKE ALL ON DATABASE dsmatrix FROM litellm;
     ```
   - 跨主机部署数据库或内部侧车时，应启用 PostgreSQL TLS（`sslmode=require`）及集群底层加密网络（如 Cilium WireGuard / IPsec 或服务网格 mTLS）。
   - 在反向代理后全部用户共享单一来源 IP 场景下，可按企业规模通过 `DSMATRIX_AUTH_RATE_LIMIT_PER_MIN`（密码/登录尝试，默认 `120`）与 `DSMATRIX_AUTH_TOKEN_RATE_LIMIT_PER_MIN`（Token 兑换与登录流页，默认 `600`）调整限流阈值。
4. **镜像版本与供应链校验**
   - 仓库内 Dockerfile 保持 Node/基础系统大版本标签以在构建期获取上游安全补丁；在向企业内网交付正式版本或离线部署包时，应记录发布构建产出的实际镜像 `@sha256:` Digest 与 SBOM 清单并纳入企业镜像仓库准入校验。
   - 启用浏览器池时，在满足内核 userns / seccomp 条件的环境中建议显式开启 `DSMATRIX_BROWSER_ENABLE_SANDBOX=1` 以启用 Chromium OS 沙箱。

---

## 3. 执行平面与容器沙箱选型说明

### 3.1 Docker Compose 模式下的 `/var/run/docker.sock`

当使用 `deploy/docker-compose.yml --profile web` 启用云端托管工作区时，`orchestrator` 容器挂载 `/var/run/docker.sock` 以创建和回收用户工作区容器。

- **隔离边界**：`/var/run/docker.sock` 严格隔离在独立的 `orchestrator` 服务内，`apps/server` 及工作区容器均不挂载该套接字；`orchestrator` 实施镜像白名单、命名卷前缀校验、无宿主机 bind mount、环境变量白名单与 `CapDrop: ALL`。
- **高安全内网替代方案**：Docker Bench 与 Trivy 会将宿主机 Docker Socket 挂载标记为严重风险。对多租户强隔离有合规要求的企业，建议采用以下任一方案：
  1. **Kubernetes 驱动 + gVisor（推荐）**：使用 `deploy/k8s/` 清单部署，`orchestrator` 通过最小权限 RBAC（仅限 `dsmatrix-workspaces` 命名空间）调度工作区 Pod，并在节点启用 `RuntimeClass: gvisor`（`runsc`），结合命名空间 Pod Security Admission（`restricted`）与 `NetworkPolicy` 实现内核级与网络级双层隔离；
  2. **Rootless Docker 或受限 Socket 代理**：在单机 Docker 环境下使用 Rootless Docker，或在 `orchestrator` 与宿主机 Docker 守护进程之间前置仅放行容器/卷/网络必要 API 的代理层。

### 3.2 Runner 信任锚与内网传输

- 独立无头执行器（`packages/runner`）在本地以 AES-256-GCM（`0o600`）封装配置与组织 Ed25519 公钥，所有下发策略均先验签后生效。
- 非回环地址场景下，Runner 拒绝通过明文 HTTP 刷新组织签名公钥，且公钥轮换要求新旧公钥集合具备交集连续性（若跳过期会输出限频告警日志）。生产环境向 Runner 下发的 `DSMATRIX_SERVER_URL` 应使用 HTTPS；在完全隔离的受控内网测试环境确需允许 HTTP 刷新时，须显式设置 `DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH=1`。

---

## 4. 桌面客户端合规与终端 EDR 指引

1. **二进制签名边界与内网重签名**
   - DSMatrix 开源发行版不包含商业 Windows Authenticode 签名及 Apple Developer ID / Notarization 公证，macOS 版本采用仓库固定的自签名证书指纹以保留系统目录授权（TCC）并保护内嵌预公证组件封条。
   - 企业内网分发前，建议通过企业内部代码签名证书（PKI / Intune / Jamf）对安装包重签名，或将官方发布的 SHA-256 校验值加入 Windows Defender / WDAC / AppLocker / EDR 白名单。
2. **Windows 安装与卸载行为**
   - Windows 常规版本升级时的旧协议（`dsh://`）清理采用原生 NSIS 注册表指令执行，不调用 PowerShell。
   - 用户执行完整卸载时，上游安装框架会调用 `$SYSDIR\WindowsPowerShell\v1.0\powershell.exe` 执行 `uninstall-registration.ps1`，用于安全校验并移除 PATH 环境变量、快捷方式及卸载项（避免误删其他安装实例）。若企业 EDR 拦截卸载脚本，可将对应安装路径或卸载程序哈希加入运维白名单。
3. **Linux 终端沙箱配置**
   - 企业 Linux 终端优先使用 `.deb` 安装包，其内置 `resources/dsmatrix-deb.apparmor` AppArmor 策略以在启用非特权 userns 限制的发行版上保持 Chromium 沙箱开启。
   - 若必须使用 AppImage，建议由 IT 预先下发 `/etc/apparmor.d/dsmatrix-appimage` 策略文件，避免客户端因内核 userns 限制自动回退至 `--no-sandbox`。
4. **Electron 架构特性与本机监听端口**
   - 桌面客户端全部渲染窗口与 `<webview>` 均启用 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、`webSecurity: true`。
   - 为复用打包内置 Node 运行时驱动本地 Agent 宿主与子进程，客户端主可执行文件依赖 `ELECTRON_RUN_AS_NODE=1`（因此默认未关闭 Electron `RunAsNode` Fuse）。
   - 本机 OAuth 登录回调与 Windows 本地控制桥仅绑定 `127.0.0.1` 随机高端口（POSIX 平台控制桥使用 `0o600` Unix Domain Socket），控制桥通信使用 256 位随机 Bearer Token 并执行恒定时间比对，不对外暴露至局域网。

---

## 5. 自动化安全扫描常见受控告警与复核说明

以下条目可能被 SAST（SonarQube / Checkmarx / Semgrep / CodeQL）、DAST（AWVS / ZAP / Nessus）或 Electronegativity 自动标红，实际均存在明确安全边界或受外部协议规范约束，供安全评审复核参考：

| 扫描工具告警 | 对应代码位置 | 控制措施与技术说明 |
|---|---|---|
| TLS 证书校验绕过（`rejectUnauthorized: false` / `setCertificateVerifyProc`） | `src/pro/enterprise/tls-ca.ts`、`src/pro/electron-net.ts` | 仅在 HTTPS 连接遇到私有根证书错误且用户输入带外 `#key=<指纹>` 校验码时，于隔离临时会话中拉取 `/v1/tls-ca`；响应包强制经过 Ed25519 签名与 `#key=` 指纹验证及源匹配后，再注入自定义根 CA 并切换回 `rejectUnauthorized: true` 严格校验。 |
| 弱加密/弱哈希原语（AES-CBC 静态 IV、AES-ECB、MD5、SHA-1、单 DES） | `apps/server/src/im/webhooks.ts`、`packages/im-adapters/src/drivers/*`、`packages/runner/src/vnc-bridge.ts`、`apps/server/src/tarball.ts`、`src/pro/updater/index.ts` | 均为对接外部开放规范所必需：企业微信/微信/飞书回调与媒体加解密协议、RFB 3.8（仅限 `127.0.0.1:5900` 回环且前置单次 HMAC 票据认证）、RFC 6455 WebSocket 握手、npm `dist.shasum` 兼容校验与 macOS `codesign` 叶子指纹比对。内部自身加密与签名均使用 Ed25519、AES-256-GCM、HKDF-SHA256 与 scrypt。 |
| 密码登录锁定提示差异（潜在账号枚举） | `apps/server/src/auth.ts`、`apps/server/src/routes/auth.ts` | 正常密码错误与不存在账号均执行等耗时 dummy `scrypt` 并统一返回 `401 invalid_credentials`；仅在连续 5 次输错触发 15 分钟锁定后返回锁定提示（管理台 JSON 接口 `/admin/api/login/password` 返回 `429 account_locked`，表单页 `/v1/auth/password` 返回 `401` 并附锁定提示文案）以兼顾内部排障体验。企业生产环境建议优先启用 OIDC / 飞书 / 钉钉 / 企微 SSO 并关闭本地密码登录。 |
| 未鉴权引导与更新接口信息可见 | `GET /healthz`、`GET /v1/discovery`、`GET /v1/tls-ca`、`GET /v1/client-updates/dsmatrix-latest.json`、`GET /admin/api/bootstrap` | 仅返回客户端接入与自动更新必需的非敏感引导元数据（组织显示名、可用登录方式、签名公钥指纹、公开客户端版本及安装包哈希），不暴露用户列表、密钥、设备或策略内容。 |
| 公共渠道桌面更新校验方式 | `src/pro/updater/index.ts` | 企业内网托管更新源强制校验 Ed25519 组织签名；当更新清单包含 `revision` 字段时，客户端通过本地 `feed-revision.json` 与已签发 `desired-state` 修订号基线共同防范旧清单重放。面向个人模式的公共镜像源通过 HTTPS 与安装包 SHA-256 校验。企业模式终端建议统一配置企业内部更新源并关闭公共回退。 |
| `dangerouslySetInnerHTML` / `executeJavaScript` 静态告警 | `src/workbench-plugin/client/components/DesktopSettingsTab.tsx`、`src/pro/updater-bridge.ts`、`src/pro/shell-dialogs.ts` | 发行说明经 `release-notes.ts` 转义并严格限定 `http(s)://` 链接；进度条更新仅向沙箱化内部壳窗口传递经 `JSON.stringify` 序列化的文本与宽度值。 |
