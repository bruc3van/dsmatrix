# 企业部署指南

[English](enterprise.md) | 中文

这份指南写给 IT 管理员：怎样让公司员工装好 **DSMatrix（DS矩阵）** 就能直接用，模型、插件、Skill 和工具权限都由 IT 统一配置。

DSMatrix 基于 DeepSeek Harness（`dsh`）构建，采用 [DSMatrix 开源许可证](../LICENSE)（[中文版](../LICENSE.zh.md)，基于 Apache-2.0 附加商业条款）：单一组织在保留 DSMatrix 品牌与 Logo 的前提下可免费内部私有化部署且不限人数；如需品牌/Logo/徽标白标替换、多租户或 OEM 转售、或使用商业模块，须另行获取商业授权。

## 两种管理方式

| | 文件模式 | 服务端模式 |
|---|---|---|
| 适合 | 几十人以内、配置很少变的团队 | 需要统一登录、按部门下发、离职回收、审计的组织 |
| 需要部署 | 不需要 | 管理服务端（Docker，自带模型网关），需要时再加 LiteLLM |
| 员工登录 | 不需要 | 公司 SSO（任意 OpenID Connect） |
| 模型 Key | 全团队共用一个网关 Key | 每台设备一个网关 Key，吊销设备或停用成员即失效 |
| 配置更新 | 重新分发文件 | 控制台修改，在线设备几秒内生效 |

两种方式用的是同一份「期望状态」配置格式，客户端用同一套逻辑应用它，所以可以先用文件模式试点，之后无缝换成服务端模式。

### 内网架构与请求路径

在服务端模式下，管理员通过控制台（`/console/`）配置岗位权限。员工登录后，客户端自动同步可用的模型和工具，并使用设备专属的网关密钥发起请求。

[![DSMatrix 内网架构。虚线表示控制台下发的策略与授权，实线表示客户端经管理服务端访问内网模型和 MCP 服务的请求。](images/dsmatrix-architecture.png)](images/dsmatrix-architecture.png)

使用内置网关时，模型请求发往 `/llm/v1/*`，启用代理的远程 MCP 请求发往 `/mcp/:id`。网关校验设备身份和权限，按策略检查调用额度，再使用服务端保存的上游凭据转发请求。

## 员工那边会发生什么

只要电脑上有企业配置，客户端就进入**企业模式**：

- 首次打开时：文件模式直接可用；服务端模式显示「登录 XX」，写明登录后会配好什么，在系统浏览器里完成公司 SSO 登录。
- 默认模型已经选好，不会弹出要求填 API Key 的窗口。
- 运行时固定用安装包内置的 DSH（IT 测过的版本），数据放在客户端自己的目录（`~/.dsmatrix/enterprise/dsh`），**不碰员工个人的 `~/.dsh` 或个人模式目录 `~/.dsmatrix/dsh`**。
- 运行时环境与托管数据目录由组织统一管理，设置里会显示「由 XX 统一管理」。
- 托盘菜单多出「导出诊断信息…」，员工可以把诊断文件发给 IT；里面只有名称和状态，不含任何密钥。服务端模式还有「退出企业账号…」。
- 断网时继续用上次的配置，宽限期默认 7 天，可以配置。

### 能不能改用个人模式

- **服务端模式**：组织默认允许已接入设备切换个人模式（`allow_personal = 1`）。如需公司设备在登录后全程受企业策略管控，请在控制台「安全防护 → 访问与治理」中将个人模式策略设为**禁止**；若同时希望在首次登录前隐藏登录页的个人模式入口，再通过 MDM 部署禁止个人模式的 `enrollment.json`（仅部署 MDM `enrollment.json` 而未在控制台设为禁止时，员工登录后拉取服务端策略会覆盖初始设置）。
- **文件模式**：默认不允许切换个人模式；如需在员工自带电脑（BYOD）上允许，在 `managed.json` 中显式设置 `"allowPersonal": true`。

开启允许切换后：

- 登录页、托盘菜单和桌面设置里会出现「改用个人模式」。
- 个人模式和没装企业配置时一样：员工用自己的模型 Key，数据在独立的 `~/.dsmatrix/dsh`，不应用任何组织配置。
- 组织的会话和配置原样保留在企业数据目录里，从托盘或设置选「使用 XX 账号登录」即可切回。
- 控制台的设备列表会把这台设备标成「员工改用了个人模式」，审计日志里也有记录。

没有企业配置的电脑完全不受影响，客户端行为和个人版一模一样。

## 配置放在哪里

IT 把文件放进系统目录（普通用户没有写权限）。可以用 MDM、配置描述文件、软件分发工具，或者直接打进安装包：

| 系统 | 目录 |
|---|---|
| macOS | `/Library/Application Support/DSMatrix/` |
| Windows | `%ProgramData%\DSMatrix\` |
| Linux | `/etc/dsmatrix/` |

- 有 `enrollment.json` → 服务端模式。
- 只有 `managed.json` → 文件模式。
- 文件存在但内容有误时，客户端**拒绝启动**，并提示联系 IT，不会悄悄退回个人模式。

### 没有 MDM：员工自己加入

服务端模式也可以不分发任何文件。控制台「终端与工作区 → 员工接入」里有一个**加入地址**，形如 `https://dsmatrix.example.com/#key=7F3A-92C1-…`（也可点击 `dsmatrix://join` 链接），末尾是组织签名公钥的校验码。把它通过企业微信、邮件等渠道发给员工。员工装好客户端后，打开「桌面设置 → 企业组织」，粘贴加入地址，点「登录并加入」：

1. 客户端弹出确认框，写明组织名称和服务端地址。
2. 浏览器打开公司登录页，员工用公司账号登录。
3. 登录成功后，客户端才从服务端取回组织的签名公钥，并用加入地址里的校验码核对，对得上才重启进入企业模式，不用再登录一次。

**内网没有 HTTPS**：服务端可以用 HTTP，但员工必须用带校验码的加入地址，手打的 `http://` 地址会被拒绝。校验码保证员工拿到的是组织自己的公钥，同网段的人冒充不了。登录令牌和网关 Key 在内网里仍是明文传输，条件允许时请改用 HTTPS。客户端托管更新清单（`/v1/client-updates/dsmatrix-latest.json`）已由组织 Ed25519 私钥签名并附带 `revision` 防重放校验，`v2.0.6` 及以上客户端验签通过后可直接通过已登记的同源内网 HTTP 地址下载并校验安装包 SHA-256（实现自动更新与强制升级）；若服务端从旧数据库备份回退导致 `config_revision` 低于客户端已见修订号，客户端会拒绝更新清单直至修订号追平。`v2.0.5` 及更早版本客户端仍强制要求 HTTPS，须先手动覆盖升级一次或临时经 HTTPS 反向代理分发。

**内网自签 HTTPS 与企业私有 CA**：
- **自动继承系统根 CA**：`v2.0.6` 及以上桌面客户端在主进程（Electron `net.fetch`）与 Host / 插件子进程（默认注入 `NODE_USE_SYSTEM_CA=1`）全链路自动继承操作系统根证书库。若企业已通过 AD 域控或 MDM 推送内网根 CA 或 SSL 审计网关根证书，客户端无需额外配置。
- **免导系统证书库的应用内企业 CA**：无 AD 域控推送条件时，在服务端设置 `DSMATRIX_TLS_CA_FILE` 指向内网根 CA PEM 文件（服务端证书须包含与 `DSMATRIX_PUBLIC_URL` 一致的 DNS 或 IP SAN）。服务端启动时严格校验该文件（有效 PEM、最多 16 张证书、不超过 256 KiB、当前在有效期内且为 CA 或自签名证书），任一校验失败将直接终止启动。校验通过后，服务端在 `/v1/tls-ca` 提供经组织 Ed25519 私钥签名的 CA 文档，并在 `/admin/api/tls-ca.pem` 提供管理员下载。员工通过带 `#key=` 校验码的加入地址首次接入时，客户端验签后将根 CA 写入本地私有目录（`<DSMATRIX_HOME>/enterprise/ca.pem`），通过 `session.setCertificateVerifyProc` 仅对企业服务端主机校验该 CA，并经 `NODE_EXTRA_CA_CERTS` 注入 Host 与插件子进程（不修改操作系统全局信任库，不影响公网域名 TLS 校验）；MDM 部署可将下载的 `ca.pem` 与 `enrollment.json` 置于同一系统托管目录，但若 `ca.pem` 格式无效，客户端会按 fail-closed 拒绝启动。使用外部系统浏览器完成登录时，如系统未信任该自签 CA，浏览器仍会提示一次证书确认。

只有控制台里的成员能登录，所以只有组织成员能加入。自己加入的员工随时可以在设置或托盘里「离开组织」，回到个人使用；组织的对话记录留在这台电脑上。系统目录里有 IT 放的配置时，以 IT 的为准，设置里也不再显示加入入口。Linux 客户端加入组织需要系统密钥环（GNOME Keyring / KWallet / `libsecret`）加密保存凭据，无可用密钥环时会拒绝加入并提示先启用密钥环服务。设计考虑见 [ADR-0009](adr/0009-join-from-settings.md)。

## 文件模式

`managed.json` 就是一份期望状态文档，示例：

```json
{
  "schema": "dsmatrix/desired-state",
  "version": 1,
  "revision": 1,
  "issuedAt": "2026-11-15T00:00:00Z",
  "organization": { "id": "dsmatrix", "name": "迪思矩阵科技有限公司" },
  "models": {
    "providers": {
      "company-gateway": {
        "displayName": "公司模型网关",
        "api": "openai-completions",
        "baseURL": "https://llm.dsmatrix.example/v1",
        "credential": "DSMATRIX_ORG_GATEWAY_KEY",
        "models": [{ "id": "deepseek-chat", "name": "DeepSeek Chat" }]
      }
    },
    "default": { "provider": "company-gateway", "model": "deepseek-chat" }
  },
  "credentials": { "DSMATRIX_ORG_GATEWAY_KEY": "sk-团队网关虚拟Key" },
  "plugins": { "indexes": ["https://dsh-market-pro.com/index.json"] },
  "tools": { "deny": ["bash", "pwsh", "run_code"], "message": "公司 IT 已禁用此工具" }
}
```

**签名（推荐）**：防止有人改了 `managed.json` 绕开策略。

```bash
node scripts/org-key.mjs generate ./org-keys
```

```bash
node scripts/org-key.mjs sign managed.json ./org-keys/organization-key.pem
```

把签好的 `managed.json` 和 `organization-keys.json` 一起分发。私钥 `organization-key.pem` 留在 IT 手里，不要放到员工电脑上。目录里有 `organization-keys.json` 时，客户端只接受签过名、且签名能验证通过的 `managed.json`。

## 服务端模式

### 离线部署

在 Linux x86-64 主机上，按[离线安装包说明](../deploy/offline/README.zh.md)导入 DSMatrix 和 PostgreSQL 16 镜像。离线包默认将服务端口绑定到 `127.0.0.1:8080`。请在主机上单独配置 HTTPS 反向代理，将请求转发到该地址，并将 `DSMATRIX_PUBLIC_URL` 设为员工实际访问的 HTTPS 地址。

[![DSMatrix 单机离线部署。Docker Compose 运行服务端和 PostgreSQL 16，数据库保存配置、用量与审计记录，/data 卷保存知识文档、客户端安装包与运行时。](images/dsmatrix-deployment.png)](images/dsmatrix-deployment.png)

升级前备份 `.env`、PostgreSQL 数据库和挂载到 `/data` 的文件卷。

### 部署与可选执行平面

从仓库构建服务端时，推荐使用交互式初始化脚本 `deploy/init-env.sh` 生成 `.env`，再配合 `deploy/docker-compose.yml` 启动：

```bash
cd deploy
./init-env.sh --profiles core
# 按需组合云端工作区、隔离浏览器池、IM 长连接网关与无头执行节点：
# ./init-env.sh --profiles core,web,browser,im,runner
docker compose up -d --build
```

- **可选执行平面 Profile**：默认仅启动 `server` + `postgres`；按需通过 `--profile web`（`dsmatrix-orchestrator` + `dsmatrix-web` + `dsmatrix-virtual-desktop`，含限时 noVNC 接管）、`--profile browser`（`dsmatrix-browser-pool`）、`--profile im`（`dsmatrix-im-gateway`，支持飞书/Lark、钉钉、企微与个人微信长连接）、`--profile runner`（`dsmatrix-runner` 无头执行节点）与 `--profile litellm` 启用对应模块。Kubernetes 生产集群见 [deploy/k8s/README.zh.md](../deploy/k8s/README.zh.md)，离线按需打包支持 `scripts/package-offline-server.sh --profiles core|web|runner|browser|im|all <版本> <目录>`。
- **内网出站 SSRF 策略**：默认 `DSMATRIX_OUTBOUND_POLICY=public` 拦截私网与云元数据地址（`.env` 中私网 `DSMATRIX_UPSTREAM_URL` / `LITELLM_URL` / `OIDC_ISSUER` 自动放行）；对接少量内网模型/MCP/OIDC 时推荐精确白名单 `DSMATRIX_ALLOWED_PRIVATE_HOSTS=host:port,...`，全内网私有化部署可设 `DSMATRIX_OUTBOUND_POLICY=intranet`（放行 RFC1918 并始终硬拦截云元数据、回环与内部侧车）。完整变量见 [环境变量参考手册](environment-variables.zh.md)，安全基线与合规核对项见 [企业内网安全扫描与合规说明](security-compliance.zh.md)。

`.env` 里至少要填：`DSMATRIX_PUBLIC_URL`（员工电脑访问服务端的地址）、`DSMATRIX_SERVER_SECRET`（32 位以上随机字符，用来加密存储的 Key，**务必备份**）、`POSTGRES_PASSWORD`，以及首次初始化用的 `DSMATRIX_BOOTSTRAP_TOKEN`（或预先配置一种登录方式）。

- **标准首次部署（推荐）**：只需设置 `DSMATRIX_BOOTSTRAP_TOKEN` 即可启动服务端，登录控制台后按总览页三步初始化向导接入企业 SSO（支持保存前「测试连接」）或开启账号密码登录，建好正式管理员并完成一次正式登录验证后，`DSMATRIX_BOOTSTRAP_TOKEN` 会永久失效，再从 `.env` 删除即可。
- **公司 SSO**：任意 OpenID Connect 提供方都可以，比如 Azure AD / Entra ID、Okta、Keycloak、Authing。在 IdP 里登记回调地址 `<DSMATRIX_PUBLIC_URL>/v1/auth/oidc/callback`，再填写 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`（也可在控制台直接配置）。
  - Issuer 必须使用 `https://`，且不能带凭据、查询参数或 fragment；`http://` 只允许指向 `localhost`、`127.0.0.0/8` 或 `::1` 的本机开发 IdP。
  - OIDC「测试连接」只验证服务端到 Discovery 与 JWKS 的连通性，**不能**验证 Client Secret、Redirect URI 注册、scope 授权或完整登录流程；飞书 / 钉钉 / 企业微信测试也只覆盖应用凭证与通讯录权限。保存后必须完成一次真实管理员登录，才算验证 SSO 可用。
  - 成员第一次登录时靠邮箱认人，**只认 IdP 标明已验证（`email_verified`）的邮箱**；之后靠 IdP 的用户 ID 认人。特权角色（非普通成员）已绑定任一外部身份源后，禁止经其他身份源按邮箱或属性自动认领（拒绝时返回 `identity_conflict` 并记入 `privileged_cross_provider_claim` 审计）；如需跨身份源迁移管理员账号，须先核查或解除旧绑定。有些 IdP（例如部分 Entra ID 配置）不发送 `email_verified`，如果你的 IdP 里邮箱只能由管理员设置，可以设 `OIDC_TRUST_EMAIL=1`；否则任何能在 IdP 注册账号的人都可能冒用成员的邮箱。
  - **工号与扩展属性采集**：支持自定义 `OIDC_SCOPES`（控制台可配），默认在登录时自动请求 `userinfo_endpoint` 与 `id_token` 合并；可通过 `OIDC_CLAIM_MAPPINGS`（如 `employee_id=employeeNumber`）显式映射，或开启「自动收录所有自定义声明」（`OIDC_CAPTURE_EXTRA_CLAIMS=1`）自动接收所有非保留标量字段。也支持可选的首次登录属性匹配（`OIDC_MATCH_ATTRIBUTE=employee_id`）。采集到的属性可在「MCP 库 → 服务端代理」中配置为请求头（如 `X-Employee-Id: {{user.attr.employee_id}}`），由服务端按当前调用人实时注入并覆盖客户端自带同名头，安全串接企业底层数据底座。
- **账号密码登录（含管理员应急通道）**：在控制台「登录与通讯录」可在「关闭 / 仅管理员应急 / 全员启用」三态之间切换。搭配企业 SSO 时推荐选择「仅管理员应急」，仅允许 `admin`、`sysadmin`、`secadmin` 通过本地密码应急登录控制台（不包括 `auditor`、委托知识库管理员与普通员工），普通员工客户端不显示密码入口。初始令牌关闭后，如果要移除最后的密码应急通道，服务端会要求至少一名活跃管理员已经通过**当前 SSO 配置**成功登录；仅保存过 SSO 配置或连接测试通过不算数，修改 SSO 配置后也需要重新验证；如果密码应急通道已经不可用，服务端会阻止替换最后一个已验证的 SSO 配置，需先恢复「仅管理员应急」通道。存量纯 SSO 部署升级至包含迁移 22 的版本后，请先由至少一位活跃管理员通过当前 SSO 重新登录一次以回填验证记录。旧版布尔字段 `passwordLoginEnabled: true` 仍表示「全员启用」，但在「仅管理员应急」模式下写入 `false` 会被拒绝，自动化应改用三态字段 `passwordLoginMode`。
- **本地开发 / 试用**：`DSMATRIX_DEV_LOGIN=1` 会提供一个只填邮箱的免密登录入口，**只能在本机或内网试用时开**，开启期间控制台全站顶部会持续显示不可关闭的高危告警横幅；免密登录不计入正式登录方式，也不会绕过防锁死保护。配置好并验证正式登录方式后，将 `DSMATRIX_DEV_LOGIN=0` 并重启即可。

正式使用时请在前面加一层 HTTPS 反向代理。

**数据库与无 Docker 源码启动**：正式部署只支持 PostgreSQL。若服务器不使用 Docker，可直接从源码运行管理服务端，前置要求为 **Node.js 24** 与 **`corepack pnpm`**（仓库声明的 pnpm 版本）：

```bash
corepack enable
pnpm install --frozen-lockfile
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/dsmatrix \
  DSMATRIX_PUBLIC_URL=https://dsmatrix.example.com \
  DSMATRIX_SERVER_SECRET=$(openssl rand -base64 48) \
  DSMATRIX_BOOTSTRAP_TOKEN=change-me \
  pnpm run server
```

单机试用或演示可省略 `DATABASE_URL` 使用内置 SQLite（不承诺 SQLite 升级路径和备份恢复）：

```bash
DSMATRIX_PUBLIC_URL=http://127.0.0.1:8080 DSMATRIX_SERVER_SECRET=$(openssl rand -base64 48) DSMATRIX_DEV_LOGIN=1 DSMATRIX_BOOTSTRAP_TOKEN=change-me pnpm run server
```

### 身份源：飞书、钉钉、企业微信

接入公司的飞书、钉钉或企业微信后，**成员从通讯录来**：入职自动出现，调岗自动换部门，离职自动停用（结束登录、吊销所有设备的网关 Key、吊销设备），员工用同一个应用登录。一个组织只接一个通讯录（`DSMATRIX_DIRECTORY`）。设计和取舍见 [ADR-0008](adr/0008-identity-sources.md)。

**规则**

- 人只靠平台自己的人员 ID 对应（飞书 `union_id`、钉钉 `unionId`、企业微信 `userid`），**不靠邮箱**：飞书的邮箱是管理员录入、未经验证的，企业微信新建的应用拿不到邮箱。
- 用飞书、钉钉、企业微信登录的人，必须已经在同步过来的通讯录里；不在的人登录会被拒绝，也不会被自动创建。
- 控制台里已有的成员，如果邮箱和通讯录里某人相同，第一次同步时会被**认领**：保留角色、设备和历史，之后由通讯录管理。
- 受通讯录管理的成员，姓名、邮箱、部门只读，在平台里改；角色、停用、场景包仍在控制台改。
- 离职或从应用的可见范围消失 → 停用，不删除；重新出现会自动恢复。管理员手动停用的人不会被同步恢复。
- 每 `DSMATRIX_DIRECTORY_SYNC_MINUTES` 分钟（默认 15）全量对一次账，控制台「成员与身份 → 登录与通讯录」页可以预览和立即同步。
- **防误停**：一次同步要停用的人超过受管理在职人数的 `DSMATRIX_DIRECTORY_MAX_DISABLE_PERCENT`（默认 20%，至少 3 人），或会停用所有人时，这次同步不执行，等管理员预览后强制执行。常见原因是应用的通讯录范围被改小。

**飞书**（`DSMATRIX_DIRECTORY=feishu`）

1. 在飞书开放平台创建**企业自建应用**，开启「网页应用」，记下 App ID 和 App Secret。
2. 「安全设置」里添加重定向 URL：`<DSMATRIX_PUBLIC_URL>/v1/auth/feishu/callback`。
3. 「权限管理」里开通通讯录的只读权限：部门信息、成员基本信息、成员所属部门、成员状态（在职/离职）、邮箱（可选）。权限名称以开放平台后台为准。
4. 把应用的**通讯录权限范围**设为全部成员，然后发布应用版本。当前实现从根部门 `0` 递归读取，飞书对部分范围会返回 `40004 no dept authority error`。
5. `.env`：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`。国际版 Lark 另设 `FEISHU_API_URL=https://open.larksuite.com`、`FEISHU_ACCOUNTS_URL=https://accounts.larksuite.com`。

**钉钉**（`DSMATRIX_DIRECTORY=dingtalk`）

1. 在钉钉开放平台创建**企业内部应用**，记下 Client ID（AppKey）、Client Secret 和企业的 CorpId。
2. 「开发配置 → 安全设置」里添加重定向 URL（回调域名）：`<DSMATRIX_PUBLIC_URL>/v1/auth/dingtalk/callback`。
3. 开通权限：通讯录部门信息读、通讯录部门成员读、个人信息读（`Contact.User.Read`）。通讯录授权范围与应用可使用范围都设为全部员工；不需要为登录额外申请手机号权限。
4. 权限或授权范围修改后创建并发布新版本。部门/成员不在范围内会返回 `50004` / `50002`，未开通接口权限会返回 `60011`。
5. `.env`：`DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET`、`DINGTALK_CORP_ID`。登录时选择了其他组织的人会被拒绝。

**企业微信**（`DSMATRIX_DIRECTORY=wecom`）

1. 在企业微信管理后台创建**自建应用**，记下 CorpID、AgentId、Secret。这里必须使用自建应用 Secret，不要使用「通讯录同步」Secret；应用的**可见范围**就是同步范围，建议设为全部成员。
2. 设置 OAuth 可信域名或「网页授权及 JS-SDK」可信域名为服务端的域名（企业微信要求域名的备案主体与企业相关）。登录回调地址是 `<DSMATRIX_PUBLIC_URL>/v1/auth/wecom/callback`。
3. 设置「企业可信 IP」为服务端访问企业微信接口时的出口 IP；漏配常见表现为 `60020`。
4. `.env`：`WECOM_CORP_ID`、`WECOM_AGENT_ID`、`WECOM_SECRET`。
5. 2022 年 6 月以后创建的应用拿不到成员邮箱，不影响登录和同步。

### 模型网关

不管用哪种网关，员工电脑上都只有服务端给他签发的个人 Key，真实的模型 Key 拿不到；员工停用后，个人 Key 立即失效。

**内置网关（`DSMATRIX_GATEWAY=direct`，默认）**：服务端自己做网关，对接任意 OpenAI 兼容接口，比如 DeepSeek、通义千问、Kimi、智谱，或者内网的 vLLM。上游可以在 `.env` 里设一个默认的，也可以在控制台「模型与网关」里添加多个：

```
DSMATRIX_GATEWAY=direct
# 可选：默认上游。不设时，在控制台「模型目录」里添加上游。
DSMATRIX_UPSTREAM_URL=https://api.deepseek.com/v1
DSMATRIX_UPSTREAM_KEY=sk-...
# 用量按天、周、月统计和重置所用的时区，默认 Asia/Shanghai。
DSMATRIX_TIMEZONE=Asia/Shanghai
```

- 在控制台的「场景包 → 模型」里按服务商选择可用模型。控制台会填入公司网关地址 `<DSMATRIX_PUBLIC_URL>/llm/v1` 及凭据 `DSMATRIX_ORG_GATEWAY_KEY`。工具策略在同一场景包的「工具权限」页签设置。
- 网关只放行这个人的场景包里列出的模型；改了场景包，下一个请求就按新的来。
- 每个请求都会记录：成员、设备、部门、模型、实际回答的模型、Token（输入、缓存命中、输出、推理）、费用、首字延迟、总耗时、结果和失败原因。**不记录对话内容。** 已产生输出的中断（`stream_interrupted`）和上游超时（`upstream_timeout`）流式请求同样计入 Token 与费用额度，上游 SSE 缺少 `usage` 字段时按流式输出字节估算。MCP 代理网关同步启用流式空闲超时与背压保护。
- 记账写不进数据库时，网关停止转发并返回 `503`，直到能记账为止：额度建立在记账之上。
- 每人同时进行的请求数有上限，默认 16（`DSMATRIX_GATEWAY_MAX_CONCURRENT`），超过时返回 `429`。

**模型与网关**（控制台「模型与网关」）：

- 上游：名称、接口地址和 API Key。Key 加密保存在服务端，控制台和员工都看不到；「测试连接」会列出上游提供的模型。
- 模型：员工用的模型 ID 和显示名、发往哪个上游、上游认的模型名、价格（元 / 百万 Token，分输入、输出、缓存命中）、上下文长度、标签。换模型版本时只改「上游的模型名」，员工那边不用动。
- 停用的模型立即不能用。不在目录里的模型发往默认上游，原样转发，不计费用。

**用量与额度**（控制台「用量与额度」）：按今天、7 天、30 天、90 天查看请求数、Token、缓存命中率、费用、活跃成员、首字延迟和输出速度；按天的趋势图；按成员、部门、模型、客户端排行；逐条请求明细，可按失败、被拦截、已降级筛选；导出 CSV 给财务对账或合规留档（导出本身也记入审计日志）。费用按目录价格估算，没有定价的模型单独标出。

**额度**（控制台「用量与额度 → 额度」）：

| 设置 | 可选 |
|---|---|
| 适用于 | 全公司合计、部门合计（含下级部门）、每位成员（默认）、指定成员 |
| 统计 | 费用（元）、Token 数、请求数 |
| 周期 | 每分钟、每 5 小时（滚动）、每天、每周（周一起）、每月（1 号起） |
| 用完后 | 拦截请求；或者改用指定的模型继续（通常是便宜的模型） |

- 一个请求要通过所有相关额度才放行。被拦截时，员工收到 `429`，错误里写明是哪条额度、什么时候重置，并带 `Retry-After`。
- 给某个人单独设了同周期、同指标的额度后，以他自己的为准，不再套用「每位成员（默认）」。
- 「额度」页列出个人额度用到 80% 以上的人；成员详情页能看到他的用量和每条生效额度的进度。

**LiteLLM（`DSMATRIX_GATEWAY=litellm`）**：已经在用 LiteLLM，或者需要内容审计、更多厂商协议时用。模型目录、用量分析和额度只对内置网关生效；用 LiteLLM 时请在它的管理界面里看用量、设预算。服务端通过 LiteLLM 的 `/key/generate` 给每个员工签发专属 Key，只放行场景包里列出的模型。真实的模型厂商 Key 只放在 LiteLLM 里（`deploy/litellm.env`）。`docker compose --profile litellm up -d` 会一起启动 LiteLLM。

**硬管控在网关**：模型白名单、预算、内容审计都在网关执行，员工绕不过去。客户端上的工具禁用、界面锁定属于软管控，作用是防止误操作，不是安全边界。

### 控制台

浏览器打开 `<DSMATRIX_PUBLIC_URL>/console/`。第一次登录用 `DSMATRIX_BOOTSTRAP_TOKEN`，它换来一个 8 小时的临时初始化会话。按总览页向导配置好正式登录方式（企业 SSO 或账号密码）并建好管理员账号，这位管理员**第一次通过正式方式（SSO 或本地密码）登录控制台后，初始令牌就永久失效**；之后把这个变量从 `.env` 删掉即可。

- **成员与身份**：导入 CSV（`name,email,department,role`，部门用 `/` 分隔层级，比如 `财务部/应付组`）、管理部门树与登录/通讯录接入、修改角色、停用或恢复、预览某个人实际会收到的配置。
- **场景包**：用表单编辑一类人的配置（模型、工具与桌面操控 CUA 权限、插件、Skill、更新与离线、Python 运行时），也可以直接看和改 JSON；每次保存都是一个新版本，支持克隆与回滚；绑定到全员、部门或个人。
- **终端与工作区**：集中管理「本机设备」（配置生效状态、终端运行时与办公库就绪态、吊销设备）、「云端工作区」（在线容器状态与升/降级监控）、「员工接入」与「版本与升级」。「已生效」按设备算：别的成员或别的部门的修改不会让这台设备变成「等待同步」。
- **任务与审批 / 执行资源 / IM 机器人**：管理组织与个人定时任务、运行记录与交付产物、待审批队列、无头 Runner 与服务账号，以及多平台 IM 机器人绑定。
- **安全防护与审计日志**：配置云端网关硬 DLP（新初始化租户默认开启仅审计模式）、客户端默认安全规则（企业模式统一强制锁定 `locked: true`）、并发设备上限与静默超时；防篡改 SHA-256 哈希链审计日志支持条件筛选与完整性校验（默认永久保留，可设 `DSMATRIX_AUDIT_RETENTION_DAYS` 留检查点清理）。
- **模型与网关、用量与额度、能力中心（Skill / MCP / 插件市场）、知识库**：见对应分节。
- **品牌与个性化 / 运行配置**：在线同步组织品牌与 Logo 至桌面端及 `/app/` 云端工作区；在「系统 → 运行配置」（`#/runtime-config`）只读核对服务端当前生效的环境变量、出站策略、私有 CA 与风险提示。
- **终端与工作区 → 员工接入**：获取自助加入地址、开启或关闭**客户端下载门户**（默认关闭；开启后员工可免登录访问 `<DSMATRIX_PUBLIC_URL>/download` 或固定平台别名 `/download/latest/<platform>`，页面仅展示当前已发布版本且磁盘存在的文件，支持按系统识别推荐下载、一键复制 SHA-256 与加入地址、HTTP `Range` 断点续传）以及下载 `enrollment.json`（仅含服务地址和组织公钥，不含密钥，可以放心分发）。
- **终端与工作区 → 版本与升级**：上传并发布客户端版本、托管四平台自定义 Agent 运行时包、管理升级策略与强制升级，并配置下载并发与限速。未发布的草稿包和历史归档包仅允许控制台管理员鉴权下载。

下载并发与限速配置（同时作用于下载门户与应用内自动更新）：
- 控制台实时热调整：在「终端与工作区 → 版本与升级 → 客户端升级策略与下载流控」中修改最大并发下载数、单连接限速（MB/s）与总带宽上限（MB/s），无需重启服务；设为 `0` 表示不限制，留空跟随环境变量默认值。
- 环境变量默认值：`DSMATRIX_CLIENT_DOWNLOAD_MAX_CONCURRENT`（默认 `32`）、`DSMATRIX_CLIENT_DOWNLOAD_RATE_LIMIT_MBPS`（默认 `0`）、`DSMATRIX_CLIENT_DOWNLOAD_TOTAL_RATE_LIMIT_MBPS`（默认 `0`）。同时作用于安装包下载（`/v1/client-updates/files/`）与托管运行时包下载（`/v1/runtime-packs/`），均支持 HTTP `Range` 断点续传与 `ETag` 304 协商。
- 反向代理配置与缓存分流（内网生产推荐）：
  - 若经由 Nginx / Ingress / SLB 转发至管理服务端，须在服务端配置 `DSMATRIX_TRUST_PROXY` 为前置代理的精确地址或网段（如 `DSMATRIX_TRUST_PROXY=loopback,172.16.0.0/12`），避免多员工共享同一代理 IP 触发登录限流，同时防止内网任意客户端伪造 `X-Forwarded-For`（不建议在非隔离网络中使用宽泛 `private`）。
  - 管理控制台上传客户端安装包（最高 2 GiB）、运行时包（最高 1 GiB）、插件 `.tgz` 或知识库大文件时，反向代理须关闭请求缓冲并同步放宽上传体积与超时（与服务端默认 `DSMATRIX_REQUEST_TIMEOUT_MS=1800000` 对齐）。
  - 安装包与运行时包下载响应均带 `Cache-Control: public, max-age=31536000, immutable` 与 `ETag`，前置 Nginx 可开启磁盘分片缓存与内核态限速，避免大文件流量穿透服务端进程。
  - 注意 Nginx 的 `proxy_set_header` 规则：只要某 `location` 内定义了任意一条 `proxy_set_header`，该块将不再继承外层 `server` 的 `proxy_set_header`，因此下方每个含 `proxy_set_header` 的 `location` 均显式重复转发头。边缘单层反代应使用 `$remote_addr` 覆写 `X-Forwarded-For` 以剥离客户端伪造值（多级反代且已信任上游反代时再改为 `$proxy_add_x_forwarded_for`）：

```nginx
proxy_cache_path /var/cache/nginx/dsmatrix_installers levels=1:2 keys_zone=dsmatrix_dl:10m max_size=10g inactive=30d use_temp_path=off;

server {
  listen 443 ssl http2;
  server_name dsmatrix.corp.local;

  # 默认代理转发（普通 API 与控制台）
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
  }

  # 模型与 MCP 流式网关及运行产物上传（禁用响应缓冲并放宽流式空闲超时与请求体上限）
  location ~ ^/v1/(chat/completions|messages|responses|mcp/|device-runs/) {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 128m;
    proxy_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
  }

  # 大文件上传：安装包、运行时包、托管插件包与知识库分片上传
  location ~ ^/(admin/api/(client-updates/|runtime-packs($|/)|market/packages($|/)|kb/)|v1/knowledge/) {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 2048m;
    proxy_request_buffering off;
    proxy_read_timeout 1800s;
    proxy_send_timeout 1800s;
  }

  # 安装包与运行时包分片缓存与限速（客户端下载门户、自动更新、自定义运行时包）
  location ~ ^/v1/(client-updates/files|runtime-packs)/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    slice 1m;
    proxy_cache dsmatrix_dl;
    proxy_cache_key "$uri$is_args$args$slice_range";
    proxy_set_header Range $slice_range;
    proxy_cache_valid 200 206 30d;
    limit_rate 10m;
  }

  # 云端工作区与 noVNC WebSocket 代理
  location /app/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
  }
}
```

若 Nginx 未编译 `ngx_http_slice_module`，则须仅缓存 `200` 响应并让 `Range` 请求绕过缓存（`proxy_cache_valid 200 30d;`、`proxy_cache_key "$uri";`、`proxy_no_cache $http_range;`、`proxy_cache_bypass $http_range;`），避免局部 `206` 片段污染整包缓存键。

角色：默认单管理员模式下，**管理员**（`admin`）可修改所有配置，**审计员**（`auditor`）只读；开启可选的**三员分立**治理模式后，按**系统管理员**（`sysadmin`）、**安全保密管理员**（`secadmin`）与**安全审计员**（`auditor`）职责分离，审计日志仅对安全审计员开放；此外支持仅访问知识库模块的受限**知识库管理员**（见下文「知识库外挂盘 / NAS 部署与三员分立治理」）。

如果通讯录同步停用了最后一位管理员，服务端运维人员可以把一位仍在职、能通过组织登录的成员提升为管理员。先省略成员 ID 运行命令以列出可选成员，再用选定的成员 ID 执行恢复。

```sh
docker compose -f deploy/docker-compose.yml exec server node src/main.ts recover-admin <成员ID> [admin|sysadmin|secadmin]
```

源码部署可在仓库根目录用 `pnpm run server -- recover-admin <成员ID> [admin|sysadmin|secadmin]`，沿用该服务的数据库及组织配置。默认单管理员模式下仅在没有活跃管理员时允许恢复 `admin`；三员分立模式下仅支持恢复 `sysadmin`（默认）或 `secadmin`，且要求目标角色当前无活跃管理员，同时拒绝覆盖已持有其他分立角色的成员。操作会写入审计日志，恢复后接任管理员用组织账号正常登录。

### 插件市场与 Skill 库

**插件市场**：IT 审核过的插件清单。

- 先在「来源」里添加公开的插件索引（与发现页同一种格式，例如社区精选 `https://dsh-market-pro.com/index.json`），服务端读取后，在控制台里搜索、挑选。
- 每个插件上架一个固定版本，可以写审核备注、设为「公司推荐」。来源后来改了内容，已上架的插件不受影响；要更新，在这里换版本。
- **上传安装包（`.tgz`）**：企业自研或审核后的插件可通过 `npm pack` / `pnpm pack` 打成 `.tgz` 后直接上传至控制台，由服务端内置只读 npm 源托管分发，员工无需连接外网、Git 或额外搭建私服。单包上限默认为 32 MB（可通过环境变量 `DSMATRIX_MARKET_PACKAGE_MAX_MB` 调整）。如插件包含外部 npm 依赖，建议打入包内（`bundleDependencies` 或打包构建），或在控制台「镜像与源设置」中配置内部 npm 镜像站。
- **镜像与源设置**：在「插件市场 → 镜像与源设置」中可配置全员默认的内部 npm 镜像地址和备用镜像列表（纯内网推荐将备用镜像留空，避免客户端回退访问公网）。场景包中单独填写的 `npm 源` 或 `备用镜像源` 会优先覆盖组织默认配置。
- 公司内部的插件（内网 npm 私服或 Git 仓库）也可以手动添加，版本同样要写死，Git 要固定到提交。
- 上架了插件后，每位员工的发现页最前面会多一个「<公司名> 精选插件」列表。员工自己决定装不装；要给一类人强制安装，在场景包的「必装插件」里点「从插件市场选择」。
- 「禁用」的插件加入所有人的禁止列表：已装的会被卸载，场景包里设为必装的也不会安装；服务端内置源也会同步拒绝提供该包的下载。
- 员工的插件列表和内置源地址均使用每 24 小时轮换的个人令牌，员工被停用后立即失效。发现页列表本身不签名，只是推荐；必装和禁止以签名的配置为准。

**Skill 库**：公司的 Skill 集中放在这里，在控制台里直接编辑 `SKILL.md` 和附带文件。

- **离线预置与一键启用**：服务端镜像随包离线内置两部分校验过的 Skill 资源（纯内网部署不访问 GitHub，升级不会静默覆盖已有条目）：
  - **「内置办公安全核心包」**：Anthropic 官方 Word（`docx`）、Excel（`xlsx`）、PowerPoint（`pptx`）、PDF（`pdf`）4 个核心 Skill，默认按「全员下发」。
  - **「70 个纯开源预置 Skill 库」**（通过「从预置库导入」或「场景模板」按需入库）：涵盖飞书官方 `larksuite/cli`（MIT）、钉钉官方 `dingtalk-workspace-cli / dws`（Apache-2.0）、企业微信官方 `wecom-cli`（MIT）以及 `skills.sh` 高星规范开源仓库（全部分别附带原始 MIT / Apache-2.0 许可证与 SHA-256 清单），支持按分类与中英文检索并预览 `SKILL.md`。
- 内置或预置 Skill 中的脚本只作为文本下发，能否执行仍由场景包的工具权限控制。
- **三种下发方式与单源互通**：
  - 「按场景包下发」：保存在 Skill 库中，供各场景包通过 `spec.skillLibrary` 引用挂载；在 Skill 库改一次，所有引用它的场景包都会同步生效。场景包内原有的内嵌 Skill 也可一键「转入 Skill 库」。
  - 「全员下发」：每位员工的电脑都会装上，员工不能移除。
  - 「员工自选」：员工在客户端「企业工作台 → 能力中心 → Skill」里自己安装或移除，几秒内生效；控制台能看到谁装了。
- 改了文件，版本号加一，员工电脑在下次同步时更新。场景包里若另行保存了同名内嵌 Skill，则以场景包里的内嵌副本为准。

上架、下架、禁用、改 Skill、员工安装或移除 Skill，都记入审计日志。

### 场景包怎么合并

一个人可能同时适用多个场景包，按「全员 → 部门（从上级到下级）→ 个人」依次叠加：

- 模型路由、Skill、必装插件、更新设置：越具体的越优先。
- **禁用的工具、禁止的插件只会累加**：部门禁了 `bash`，个人场景包也取消不了。
- 离线宽限期取最短的那个。

### 离职和调岗

- **调岗**：在控制台改部门（或重新导入 CSV），员工电脑下次拉取配置时就会换成新部门的配置。
- **离职**：把成员停用。服务端会立即结束他的登录、吊销他所有设备的网关 Key、吊销他所有的设备。在线的员工电脑几秒内（离线的在下次联网时）会删掉组织下发的凭据、插件配置和 Skill，然后回到登录页。员工自己的会话记录会保留。

## 配置项一览

| 字段 | 作用 |
|---|---|
| `models.providers` | 模型路由（OpenAI 兼容 / Responses / Anthropic 协议），`credential` 填凭据的名字 |
| `models.default` | 新会话默认使用的模型 |
| `credentials` | 凭据的值，写进 DSH 自己的凭据文件，配置文件里只出现名字（服务端模式下由服务端为每个人生成） |
| `plugins.indexes` | 插件页「发现」里订阅的插件列表（服务端模式下，插件市场有上架插件时自动排在第一个） |
| `plugins.registry` / `fallbackRegistries` | 安装插件用的 npm 源，用于内网私服 |
| `plugins.required` | 必装插件，必须固定精确版本、Git 提交或内网 `.tgz` 包地址 |
| `plugins.blocked` | 禁止的插件，已装的会被卸载（服务端模式下包含插件市场里禁用的插件） |
| `skills` | 下发到 `<数据目录>/skills` 的 Skill（服务端模式下包含 Skill 库里给所有人的和员工自己装的） |
| `tools.deny` / `message` | 禁用的工具，以及告诉模型的原因 |
| `updates.feedUrl` / `autoCheck` | 内网更新源，或者关闭自动检查更新 |
| `offline.graceDays` | 断网后继续使用缓存配置的天数 |
| `allowPersonal` | 允许已接入设备改用个人模式：文件模式在 `managed.json` 中设置（默认 `false`）；服务端模式由控制台「安全防护 → 访问与治理」统一控制并随期望状态实时下发（默认 `true`），MDM `enrollment.json` 中的该字段仅控制首次登录前入口 |
| `agentRuntime.python` | 离线 Python 策略：`bundled`（企业默认，使用安装包内置扩展 `primary-runtime`）或 `local-first`（优先本机 Python 3.10+，且允许员工按需切换内置共存） |
| `agentRuntime.packages` | 可选按四平台（`win-x64` / `mac-arm64` / `mac-x64` / `linux-x64`）指定 `{ sha256, url? }` 覆盖客户端内置运行时包 |
| `security` / `cua` / `schedule` | 企业安全护栏策略（强制 `locked: true` 单一事实来源）、桌面操控三态策略（`cua.mode`：`disabled` / `approval` / `enabled`）与个人定时任务开关 |
| `knowledge` / `workspace` / `remoteApproval` | 企业知识库（含 `autoSyncMaxFileBytes` 自动同步阈值、目录/文件 ACL、项目空间策略）、云端工作区与远程审批配置 |

常见的工具名：`bash`、`pwsh`、`run_code`（代码执行）、`terminal_open` 等终端工具、`write` / `edit` / `apply_patch`（写文件）、`web_fetch` / `web_search`。

### 工具禁用怎么生效

- 被禁用的工具不会出现在模型的工具列表里。
- 万一被调用（比如运行中途装上的插件带来的工具），会被拦下，模型收到配置的原因；每次拦截都会上报到控制台的审计日志，只记工具名和时间，不记参数。
- `run_code`（代码模式的执行入口）没法从列表里去掉，只能拦截调用。
- 如果场景包禁用了 `bash` / `pwsh` 等终端工具，Agent 将无法执行 Python 脚本，这与是否配置离线 Python 运行时无关。

### Agent 离线运行时（Python + 办公库）

- **默认行为与平台覆盖**：全四平台（`win-x64`、`mac-arm64`、`mac-x64`、`linux-x64`）桌面安装包均基于上游 `primary-runtime` 离线集成 `Python 3.12.14`、`Node 24.22.3` 及办公库（Python 侧 `defusedxml`、`lxml`、`python-docx`、`openpyxl`、`python-pptx`、`pypdf`、`pdfplumber`、`reportlab`、`Pillow`、`pandas`、`numpy`、`matplotlib`；Node 侧 `docx`、`pptxgenjs`、`pdf-lib`、`sharp`、`react`、`react-dom`、`react-icons`）。企业模式默认采用 `bundled` 策略保障环境一致性；若场景包设为 `local-first`，优先本机 Python 3.10+ 且允许员工在「工作台设置 → 运行环境」按需启用内置办公库共存。
- **定位说明（软管控）**：强制内置用于保证团队 Python 与依赖版本一致，属于软管控而非安全边界（见 [ADR-0004](adr/0004-hard-and-soft-controls.md) 与 [agent-runtime-pack.md](agent-runtime-pack.md)）。
- **四平台自定义运行时托管**：可在控制台「终端与工作区 → 版本与升级」上传 `.zip` 或 `.tar.gz` 自定义运行时归档（`/admin/api/runtime-packs`，默认上限 `512 MiB`，可通过 `DSMATRIX_RUNTIME_PACK_MAX_MB` 调整），并在场景包的 `agentRuntime.packages` 为 `win-x64` / `mac-arm64` / `mac-x64` / `linux-x64` 固定 `sha256` 与下载地址。客户端流式下载后执行哈希、路径穿越与符号链接校验，原子解压至 `<clientHome>/runtimes/custom-agent/<version>-<sha12>/` 并经 `DSH_PRIMARY_RUNTIME` 生效。
- **设备状态上报**：客户端向控制台上报每台设备的 Python 运行时类型、版本、信任来源（`official-signed` / `org-pinned`）、完整性及 5 项办公依赖就绪状态，可在「终端与工作区 → 本机设备」详情抽屉查看。

## 已知限制

- 第一次启动时，必装插件要等运行时建好数据目录后才装，会晚一点生效；之后每次启动都在打开窗口前装好。
- 额度统计涵盖已完成请求，以及已产生输出但中断（`stream_interrupted`）或上游超时（`upstream_timeout`）的流式请求（上游 SSE 未返回 `usage` 时按流式输出字节估算）；同时发出的几个请求可能让用量略微超过上限（每人并发上限限制了超出的幅度）。
- 逐请求的用量记录默认保留 400 天（`DSMATRIX_REQUEST_RETENTION_DAYS`，0 表示永久）。
- 多实例 PostgreSQL 部署已通过咨询锁、`LISTEN/NOTIFY` 与 `used_device_proofs` 表实现跨实例设备证明防重放与状态同步（使用 PgBouncer 时须避免事务池模式）。
- 费用是按目录价格的估算，以上游厂商的账单为准。
- 员工的发现页会缓存插件列表约 10 分钟，上架、下架后可能要等一会儿才显示；禁用和必装随配置几秒内生效。
- 登录支持标准 OpenID Connect，以及飞书、钉钉、企业微信（含通讯录同步）。通讯录变更事件还没有接入，离职最晚在一个同步周期（默认 15 分钟）内生效；一人多部门时只取主部门。
- 灰度发布功能仍在后续版本规划中。
- **离线运行时已知限制**：桌面端安装包未内置 LibreOffice（`soffice`）和 Poppler（`pdftoppm`），依赖此类二进制的文档转换需宿主机另行安装或改由云端工作区/无头 Runner 容器执行（云端容器已内置）；内置运行时期间 `PYTHONNOUSERSITE=1` 会随进程环境传给 `dsh` 启动的 stdio MCP 服务（依赖本机用户级 Python 包的 MCP 建议写绝对解释器路径）。

## 存量部署升级（从旧版 DSH Desktop Pro 迁移至 DSMatrix）

DSMatrix 不向后兼容旧版服务端环境变量、加密 salt、旧版客户端协议及旧版客户端安装包，升级存量部署请按以下顺序操作：

1. **停止服务并备份**：停止旧版容器，完整备份 PostgreSQL（或 SQLite 数据文件）与 `/data` 持久卷。
2. **更新 `.env` 变量**：将 `.env` 中所有 `DSH_*` 环境变量改名为对应的 `DSMATRIX_*`（`DSMATRIX_SERVER_SECRET` 的值保持不变；如继续对接 `DSH_GATEWAY` 改名为 `DSMATRIX_GATEWAY`）。若发现残留未改名的 `DSH_*` 变量，新版服务端将拒绝启动。
3. **保留既有卷与库名**：在 `.env` 中显式保留：
   ```dotenv
   COMPOSE_PROJECT_NAME=dsh-desktop-pro
   POSTGRES_USER=dsh
   POSTGRES_DB=dsh
   ```
   使 Compose 继续挂载既有 PostgreSQL 数据卷与数据库（`deploy/docker-compose.yml` 通过上述变量覆盖默认 `dsmatrix` 命名）。
4. **切换服务端镜像**：将服务端镜像改为 `ghcr.io/bruc3van/dsmatrix-server`。
5. **执行离线数据迁移并启动**：
   ```bash
   docker compose -f deploy/docker-compose.yml run --rm server node src/migrate-legacy.ts
   docker compose -f deploy/docker-compose.yml up -d --build
   ```
   迁移脚本将在单个数据库事务内以新密钥重加密既有凭据与签名私钥、将预置索引与 `DSH_ORG_GATEWAY_KEY` 引用改写为新值、清除旧设备会话/设备网关 Key（若使用 `litellm`，输出待吊销的旧 Key 列表）、清理旧版安装包与旧运行时包，并在 SQLite 模式下将同目录 `dsh-server.sqlite` 自动重命名为 `dsmatrix-server.sqlite`。未执行迁移直接启动新版服务端时，若检测到旧库密文无法解密，服务端将报错退出并拒绝启动。
6. **控制台重上传与分发**：管理员登录控制台，重新上传新版 DSMatrix 客户端安装包与运行时包，下载新的 `enrollment.json` 或获取新的加入地址与校验码分发给员工。
7. **员工端重装加入**：员工安装 DSMatrix 客户端并重新加入组织。

**回滚方案**：若升级中断或需回退，先停止新版容器，恢复步骤 1 备份的数据库与 `/data` 卷，还原 `.env` 变量并启动旧版服务端镜像即可。

## 2.x 版本间升级与回滚说明

- **常规升级流程**：备份数据库与 `/data` 持久卷后拉取新版服务端与执行面镜像重启，启动时自动执行增量数据库迁移（`console-v2.3.0` 包含至 **Migration 47**）。协议版本升级时（如 `2.3.0` 升级至 **`PROTOCOL_VERSION = 20`**），须先升级管理服务端及执行面镜像，再升级桌面客户端；旧版桌面端通过服务端 `ComposeCapabilities` 自动向下兼容裁剪。启用内网 HTTP 签名更新或 `DSMATRIX_TLS_CA_FILE` 时，`v2.0.5` 及更早客户端须手动覆盖升级一次或经 HTTPS 反向代理过渡。
- **PostgreSQL 单语句超时保护**：PostgreSQL 连接池默认设置 `statement_timeout = 60000` 毫秒（启动迁移事务内自动放宽为无限制），可通过环境变量 `DSMATRIX_DB_STATEMENT_TIMEOUT_MS` 调整阈值或设为 `0` 关闭。若存在超大范围用量汇总、审计链校验或目录同步慢查询，可按需调大该值。
- **从 `console-v2.0.5` 跨版本升级至 `console-v2.0.6+`**：Docker 镜像与 `deploy/docker-compose.yml` 已将 `DSMATRIX_KNOWLEDGE_DIR` 默认指向 `/data/knowledge-blobs`。如原 PostgreSQL 容器曾将知识库文件写入相对路径 `./data/knowledge-blobs`，升级前须先迁移目录至持久卷挂载路径或显式将 `DSMATRIX_KNOWLEDGE_DIR` 固定为原路径。

- **从 `<= console-v2.3.0-rc.7` 原地升级至 UID `10001:10001`**：服务端与全部执行面容器镜像已将运行用户固定为非 root `10001:10001`（历史 Alpine 默认 `adduser -S` 为 `100:101`）。使用官方 `deploy/docker-compose.yml` 或 `deploy/offline/compose.yaml` 升级时，一次性最小权限初始化容器 `server-data-init` 与 `runner-data-init` 会通过 `find ... -xdev \( ! -user 10001 -o ! -group 10001 \) -exec chown -h 10001:10001 {} +` 仅在本地命名卷同一文件系统内完成增量属主迁移（不跟随符号链接、不跨越挂载点）。若在 `/data` 下单独挂载了外挂盘或 NAS 子挂载点，或沿用自定义 Compose、独立 `docker run` 或既有 Kubernetes PVC 原地升级，请先停止旧容器并按挂载点分别执行一次迁移后再启动新版：
  - Docker Compose（未启用 `server-data-init`）：`docker compose run --rm --user 0:0 --entrypoint sh server -c 'chown -R -P -h 10001:10001 /data'`
  - 独立容器 / 持久卷：`docker run --rm --user 0:0 -v <volume>:/data --entrypoint sh <server-image> -c 'chown -R -P -h 10001:10001 /data'`
  - 宿主机绑定目录 / K8s PVC：`chown -R -P -h 10001:10001 <data-dir>`（`runner-data` 同理）
- **回滚前提**：未开启三员分立模式且未在 `kb_permissions` 中写入 `manage` 权限时，可直接回滚至 `console-v2.0.6`。若已启用上述能力，回滚前须先在数据库中将 `sysadmin` / `secadmin` 角色还原为 `admin`，并清理 `kb_permissions.permission = 'manage'` 记录；若从旧备份恢复数据库导致 `config_revision` 回退，客户端签名更新清单防重放校验会拒绝旧清单，直至服务端修订号追平客户端已见值。

## 知识库外挂盘 / NAS 部署与三员分立治理

### 外挂数据盘 / NAS 存储规划

- **推荐拓扑**：将 SQLite 数据库文件（`DATABASE_URL`）或 PostgreSQL 数据目录放在本机 SSD 上（避免将 SQLite 数据库文件放在 NFS/SMB 上导致文件锁异常），将知识库内容寻址目录 `DSMATRIX_KNOWLEDGE_DIR` 指向挂载的大容量外挂数据盘或内网 NAS 路径（例如 `/mnt/nas/dsmatrix-knowledge` 或 `D:\dsmatrix-knowledge`）。
- **同挂载点原子写入**：服务端所有上传临时文件（`.tmp-*.bin`）均写入 `DSMATRIX_KNOWLEDGE_DIR/<tenant_id>/` 下，避免跨分区 `rename` 触发 `EXDEV`。
- **余量监控与备份**：控制台「知识库」页顶部实时展示 `DSMATRIX_KNOWLEDGE_DIR` 所在挂载卷的剩余容量，可用空间低于 10% 或 1 GB 时展示告警；备份时建议同时执行数据库导出与 `DSMATRIX_KNOWLEDGE_DIR` 目录快照。

### 知识库管理员委派与三员分立模式

- **知识库管理员（`manage`）与自助创建**：安全保密管理员或全局管理员可在知识库「访问与维护权限」中委派知识库管理员，或在「成员与组织」中为成员勾选「允许自助创建知识库」。受委派成员可登录受限控制台（仅可见「知识库」模块与自己管辖的知识库），管理文档、单库配额、自动过期天数及目录/单文件授权；跨部门授权受「安全防护 → 访问与治理 → 知识库委派治理策略」开关约束。
- **三员分立治理模式**：开启前需在「成员与组织」中确保至少各有 1 位在职的**系统管理员**（`sysadmin`，负责模型、场景包、插件/Skill/MCP 库、组织同步与知识库内容）、**安全保密管理员**（`secadmin`，负责身份认证、安全策略、成员角色、设备吊销、插件禁用与知识库管理员委派）和**安全审计员**（`auditor`，只读并独占审计日志查看与导出），且无残留普通全权管理员（`admin`）。传统中小企业可保持默认单管理员模式。

## 排错

- **核对当前生效的环境变量**：完整环境变量清单与默认值见 [环境变量参考手册](environment-variables.zh.md)；部署启动后可在管理控制台「系统 → 运行配置」（`#/runtime-config`）实时只读核对服务端当前生效值（密钥自动脱敏）。
- **服务端 `/healthz` 不通或启动后反复重启**：先执行 `docker compose logs server` 查看日志。服务端启动时会打印 `[db] connecting to database at <host>:<port>/<db>`（不含密码）；如果日志停在这里或报连接超时/拒绝连接，检查 PostgreSQL 容器是否已就绪、两者是否在同一 Docker Compose 网络下，以及 `DATABASE_URL` 中的主机名与端口是否可达。
- **单机 SQLite 启动失败**：确认 Node.js 版本满足 `>=24.0.0`（服务端与内置 `node:sqlite` 要求 Node 24+），且 `DATABASE_URL`（未设置时默认为 `sqlite:./data/dsmatrix-server.sqlite`）所在目录有写权限。
- **客户端提示签名或公钥问题**：在控制台「终端与工作区 → 员工接入」重新核对加入地址校验码或 `enrollment.json` 是否与当前服务端公钥一致；确认 `DSMATRIX_PUBLIC_URL` 与员工实际访问地址一致。
