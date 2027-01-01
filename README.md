# DSMatrix（DS矩阵）

中文 | [English](README_EN.md)

**基于 DeepSeek Harness（`dsh`）的开源企业级桌面客户端与私有化管理平台。**  
面向组织提供统一身份认证、模型与远程 MCP 服务端代理、周期额度管控、企业知识库、场景包分发（Skill / 插件 / 工具与桌面操控策略）、云端 Web 工作区与虚拟桌面、自主执行节点与定时任务、多平台 IM 长连接网关、离线 Python 运行时、三员分立治理、内网更新托管与下载门户，以及防篡改链式审计；在无企业配置的设备上，同一安装包可直接作为个人桌面端运行。

[社区交流群](#社区交流群) · [适用组织与场景](#适用组织与典型场景) · [核心架构](#核心架构与版本模式) · [企业部署与 AI 辅助安装](#企业部署与接入) · [开源社区硬件版（预售）](#开源社区硬件版预售) · [下载安装与个人使用](#下载安装与个人使用) · [前提条件与已知限制](#前提条件与已知限制) · [文档与支持](#文档与支持)

![DSMatrix 企业管理控制台概览](docs/images/console-overview.png)

---

## 社区交流群

微信扫码加入 **DSMatrix（DS矩阵）交流群**，交流企业私有化部署、场景包配置、办公 IM 联动与使用反馈：

<img src="docs/images/wechat-group-qr.jpg" alt="DSMatrix 微信交流群" width="220" />

> 二维码 7 天内有效（1 月 7 日前）；如已过期，请提交 [GitHub Issue](https://github.com/bruc3van/dsmatrix/issues) 或发送邮件至 [brucevan@foxmail.com](mailto:brucevan@foxmail.com) 获取最新入群二维码。

---

## 适用组织与典型场景

DSMatrix 面向对数据安全、成本可控与全员落地有明确要求的组织，包括科研院所、机关单位、国有企业及民营企业。

| 组织诉求 | DSMatrix 对应方案 |
|---|---|
| **已认可 Harness 提效，要求私有化部署与数据不出内网**<br>单位已验证 WorkBuddy、DeepSeek Harness 等工具的办公与研发提效价值，需要将业务提示词、技能库、调用明细与审计日志留存在自有服务器与数据库中 | 核心全栈以 [DSMatrix 开源许可证](LICENSE)（[中文版](LICENSE.zh.md)，基于 Apache-2.0 附加商业条款）开源并支持纯内网私有化部署；管理服务端离线打包 74 个 MIT / Apache-2.0 开源 Skill，支持内网托管桌面安装包、Python 运行时与插件源，运行链路无需访问外部 SaaS。 |
| **需要面向普通岗位推广，降低逐机配置成本**<br>为非技术员工逐台安装配置 Node.js、Python、办公依赖与 API Key 实施成本高，员工自行搜索下载第三方工具存在安全隐患 | 全员统一分发单一安装包（内置固定版本官方 `@deepseek-ai/dsh` 运行时，全四平台 `win-x64` / `mac-arm64` / `mac-x64` / `linux-x64` 离线内置 `Python 3.12.14`、`Node 24.22.3` 及办公库），支持企业品牌白标与内网强制升级；员工登录组织账号即进入对应岗位的「企业工作台」。 |
| **担心普通岗位越权操作或 Agent 失控**<br>向非技术岗位下发 Agent 时，需防范误执行命令行、内网扫描、高危脚本或凭据泄露 | 通过场景包按全员、部门与个人叠加配置岗位工具权限（如「办公安全」禁用终端命令、「严格管控」同时拦截代码执行），结合真实上游密钥不出服务端、单人并发设备限制、静默超时退出与防篡改链式审计日志实现集中管控。 |
| **需要控制总体拥有成本，替代按人头高价订阅产品**<br>WorkBuddy 等商业产品按账号收费成本较高，员工自行充值报销难以核算且离职后密钥难以回收 | 个人模式及单一组织保留 DSMatrix 品牌标识的私有化部署免费不限人数，单位仅按实际算力消耗统一采购上游或私有模型；通过服务端模型/MCP 代理签发单设备密钥，配合四级周期额度（超限可自动降级至高性价比模型）与 UTF-8 CSV 财务对账导出控制预算。 |

---

## 核心架构与版本模式

DSMatrix 由两个独立发布但协同工作的组件构成：

- **桌面客户端（发布标签 `v*`）**：基于上游 `deepseek-harness` 官方桌面底座构建，内置固定版本官方 `@deepseek-ai/dsh` 运行时，无需终端单独安装 Node.js 或 `dsh` CLI，使用独立数据目录 `~/.dsmatrix`；Linux 无桌面环境同步提供 `dsmatrix login` / `dsmatrix web` 托管命令行入口。
- **管理服务端、Web 控制台与执行面容器（发布标签 `console-v*`）**：私有化管理后端（`apps/server`）与单页管理控制台（`apps/console`），负责身份同步、策略编排、代理网关、计量计费、包托管与审计日志；按需配套发布编排器（`dsmatrix-orchestrator`）、云端工作区（`dsmatrix-web`）、云端虚拟桌面（`dsmatrix-virtual-desktop`）、隔离浏览器池（`dsmatrix-browser-pool`）、无头执行节点（`dsmatrix-runner`）与独立 IM 长连接网关（`dsmatrix-im-gateway`）共 7 份双架构容器镜像（全链路非 root `10001:10001`）。

在[内网部署](docs/enterprise.zh.md#内网架构与请求路径)中，管理员按岗位分配模型、技能和工具。员工用单位账号登录后，客户端自动同步配置，无需逐台填写上游密钥。

[![DSMatrix 内网架构与请求路径。管理员通过控制台授权，员工桌面客户端经管理服务端访问内网模型和内部 MCP 服务。](docs/images/dsmatrix-architecture.png)](docs/images/dsmatrix-architecture.png)

### 企业模式与个人模式对比

| 能力维度 | 企业模式 | 个人模式 |
|---|---|---|
| **入口与品牌** | 侧边栏原生集成「企业工作台」（概览、任务与审批、知识库、能力中心与设置），支持自定义组织名、应用名、导航名与 Logo 并在线同步至桌面端与 `/app/` 云端工作区 | 默认「桌面设置」入口，加载官方 Web UI |
| **认证与接入** | 飞书 / 钉钉 / 企业微信 / OIDC SSO / 组织级三态账号密码登录、设备码登录，或下发签名 `managed.json` 离线接入 | 填入个人 API Key 即可使用，也可连接本机或自定义服务地址 |
| **模型与 MCP** | 服务端统一模型目录与远程 Streamable HTTP MCP 代理，真实上游密钥留存服务端，终端仅持单设备密钥，支持网关入出站硬 DLP | 使用个人 API Key 与本地或自定义 MCP |
| **Skill 与插件** | 19 套部门与办公 IM 场景模板、70 个开源预置 Skill、4 个内置办公文档 Skill、批量导入、多文件脚本型 Skill 投稿与 `/company-skill` 对话内投稿审核；插件四级分发策略与内网 `.tgz` 托管 | 预置精选插件索引订阅，内置 [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro) |
| **企业知识库** | 部门/项目知识库与目录树管理、内容寻址去重、跨空间全文检索与 Agent 工具、可续传分片上传与秒传、自动同步单文件上限与按需 `@` 拉取、单库配额与自动过期留存、目录与单文件级 ACL、自助项目空间与跨空间移动 | 使用本地工作区文件 |
| **云端工作区与自主执行** | `/app/` 云端 Web 工作区、云端虚拟桌面与限时 HTML5 noVNC 接管、隔离浏览器池、部门无头执行节点与桌面专职执行节点、服务账号、7 类定时任务、远程审批与交付产物归档 | 仅在本机交互式运行 |
| **多平台 IM 联动** | 独立隔离 IM 长连接网关，原生支持飞书/Lark、钉钉、企业微信与个人微信（iLink），支持群聊/私聊派单、入站图片与白名单文档附件、交互询问与全动作短码审批 | 无服务端 IM 网关 |
| **Python 运行时与更新** | 全四平台离线内置扩展 `primary-runtime`（`Python 3.12.14`、`Node 24.22.3` 及办公库），企业模式默认 `bundled` 并支持 `local-first` 共存切换与四平台自定义运行时内网分发；支持托管客户端安装包、免登录下载门户（断点续传与限速）、Ed25519 签名内网 HTTP 更新与强制升级 | 全四平台离线内置同款 `Python 3.12.14` 与办公库，支持本机优先 / 内置优先切换 |
| **额度、安全与审计** | 模型与 MCP 统一四级周期额度、超限拦截或降级、CSV 对账导出；桌面操控（CUA）三态策略、可选三员分立治理、设备并发限制、静默超时退出、应用内企业私有 CA 信任与链式审计日志 | 本机安全护栏（含独立 `.env` 保护开关）、单会话临时放行与跨重启只读信任白名单，无服务端集中额度与审计 |
| **数据目录** | 独立企业目录 `~/.dsmatrix/enterprise/dsh`，受组织「个人模式策略」控制 | 独立个人目录 `~/.dsmatrix/dsh` |

---

## 企业核心能力

### 1. 原生「企业工作台」与品牌配置

桌面客户端与 `/app/` 云端 Web 工作区在企业模式下通过官方插件槽位加载侧边栏「企业工作台」，提供「概览」「任务与审批」「知识库」「能力中心」4 项主视图及顶部「设置」入口，按场景包三态策略管控桌面操控（CUA：`禁用` / `需审批` / `启用`），并移除个人 API Key 引导与模型编辑入口：

- **概览与自助管理**：展示已分配方案、可用模型、受限工具、额度概览、云端工作区状态，以及底部 3 张状态卡片（`安全防护`、`运行环境`、`账号与组织`），支持查看当前安全防护状态、已登录设备（可自助移除旧设备）与本地密码修改。
- **能力中心与任务审批**：在「能力中心」统一搜索、浏览并切换公司 Skill、公司 MCP 与公司插件，支持员工向公司 Skill 库投稿待审；在「任务与审批」查看在线物理/云端执行节点、远程派单、按游标分页追踪运行详情与产物下载、处理工具审批/交互询问/限时接管卡片并管理个人 IM 绑定。
- **状态提示与白标同步**：设备处于离线宽限期、配置异常或阻断型额度耗尽时，底部自动显示提示条；管理员在控制台「品牌与个性化」保存组织名称、应用标题、导航名与经安全清洗的 Logo 后，在线桌面客户端与 `/app/` 云端 Web 工作区无需重启即实时同步页面标题与 Favicon。

![客户端原生企业工作台](docs/images/dsmatrix-workbench.png)

### 2. 场景包治理、Skill 库与工具边界

- **场景包合并下发**：将模型、MCP、插件策略、Skill、工具策略与 Agent Python 运行时策略组合为「场景包」，按全员、部门（递归继承子部门）或个人叠加下发，支持版本回滚、软归档与乐观锁防并发覆盖。在线设备通过长轮询快速应用配置修订，断网时在宽限期内延续既有配置。
- **19 套预置部门与办公 IM 模板**：覆盖全员通用（1 套）、办公 IM 联动（飞书 / 钉钉 / 企业微信官方开源 CLI，3 套）、职能部门（行政 / 人力 / 财务 / 法务 / 采购，5 套）、业务部门（销售 / 市场 / 客服 / 运营，4 套）及产品与技术（产品 / 设计 / 研发 / 测试 / 运维 / 数据，6 套）。创建时支持按部门名称关键词自动匹配组织树，并依据模型能力自动选配默认模型。
- **纯内网可用的开源 Skill 库与多文件脚本投稿**：管理服务端镜像离线打包 4 个 Anthropic 官方办公 Skill（Word / Excel / PPT / PDF）与 70 个精选开源 Skill（均采用 MIT 或 Apache-2.0 协议、锁定上游提交并附带 SHA-256 清单），启用与导入过程不访问外网。支持本地文件夹批量导入与员工投稿审核上架；投稿支持上传 `.zip` 压缩包、选择本地文件夹与在线编辑三种模式（上限 200 个文件、单文件 ≤ 512 KB、总计 ≤ 2 MB 文本），自动过滤无关目录并阻断敏感文件与硬编码密钥；企业服务端模式下内置 `/company-skill` 技能与 `dsmatrix_company_skill` 工具，支持对话内体检并经审批投稿；控制台审稿弹窗提供多文件源码预览、静态风险特征标记与 `.zip` 离线审计包下载。
- **三级岗位工具策略**：
  - `standard`（不限制工具）：保留命令行、终端与代码执行，适用于技术岗位及 IM CLI 联动场景。
  - `office`（办公安全）：禁用 `bash`、`pwsh` 及终端工具，保留代码执行能力。
  - `strict`（严格管控）：禁用命令行、终端与代码执行，仅保留阅读、写作与检索。

### 3. 模型库、远程 MCP 代理、插件托管与统一额度

- **模型代理网关**：集中对接任意 OpenAI 兼容上游或 LiteLLM，维护上下文窗口、最大输出 Token、输入模态（文本 / 图片）、推理等级与计价目录；未登记模型直接拒绝调用，停用仍在场景包或回退策略中引用的模型时触发依赖保护。
- **远程 Streamable HTTP MCP 代理**：新建 MCP 弹窗内置 JSON 粘贴导入区，兼容 Claude Desktop / Cursor 风格的 `mcpServers` JSON 及 Markdown 代码块围栏，支持多服务切换预览、一键批量导入及不支持传输方式（如旧版 SSE）告警，并按场景包隔离下发。开启内置网关代理后，真实上游 URL 与 Headers 加密存于服务端，终端仅通过 `/mcp/<mcpId>` 与单设备密钥调用，支持 JSON / SSE 流式响应、`Mcp-Session-Id` 透传，以及基于成员扩展属性和 OIDC 声明注入防篡改身份 HTTP Header。
- **内网插件市场与四级分发策略**：支持上传 `.tgz` 由服务端内置只读 npm 源托管，并配置组织或场景包级内部 npm 镜像源。场景包插件支持四种策略：`exact`（锁定版本必装）、`min`（最低版本必装）、`seed`（首次预装）与 `manual`（工作台按需安装）；市场索引使用 24 小时轮换的短期签名令牌，禁用高危插件后在线设备自动卸载。
- **统一额度与对账导出**：同一套额度体系覆盖模型调用（费用 / Token / 请求数，超限支持硬拦截或自动降级至备选模型）与代理 MCP 调用（仅对 `tools/call` 计数，`initialize` 与 `tools/list` 不计入）。支持全公司、部门（含子部门）、成员默认上限、指定成员覆盖四级范围，以及每分钟、每 5 小时滚动窗口、每日、每周、每月五种周期；模型与 MCP 用量明细均支持状态筛选与 UTF-8 CSV 导出。

### 4. 离线 Python 运行时与内网托管更新

- **离线 Python 与办公库运行时**：全四平台（`win-x64`、`mac-arm64`、`mac-x64`、`linux-x64`）桌面安装包基于上游 `primary-runtime` 离线集成 `Python 3.12.14`、`Node 24.22.3` 及常用办公与数据处理库（Python 侧 `defusedxml`、`lxml`、`python-docx`、`openpyxl`、`python-pptx`、`pypdf`、`pdfplumber`、`reportlab`、`Pillow`、`pandas`、`numpy`、`matplotlib`，Node 侧 `docx`、`pptxgenjs`、`pdf-lib`、`sharp` 等）；云端工作区与无头执行容器额外内置 LibreOffice 与 Poppler。
- **运行时策略下发与托管**：企业模式默认启用 `bundled`（内置 Python 运行时），场景包可按需切换为 `local-first`（优先本机 Python 3.10+，且允许端侧按需启用隔离内置运行时承载办公依赖）；服务端提供 `/admin/api/runtime-packs` 上传四平台自定义运行时包与 `/v1/runtime-packs` 认证流式下载，控制台「终端与工作区 → 本机设备」详情抽屉实时展示终端运行时策略与 5 项办公依赖就绪状态。
- **客户端版本托管、下载门户与强制升级**：控制台支持按平台上传客户端安装包（单包默认上限 `512 MiB`，可配置至 `2048 MiB`）、按 SHA-256 去重、核对设备平台覆盖率并发布或撤回版本。可选开启免登录客户端下载门户（`/download` 及平台别名 `/download/latest/:platform`），支持 HTTP `Range` 断点续传（`206` / `416`）、并发上限保护与单连接/总带宽限速实时热调整；草稿与历史版本安装包仅经管理员鉴权端点下载。组织升级策略支持「服务端托管（纯内网）」与「官方 GitHub 更新源」切换，内网托管更新清单附带 Ed25519 签名校验（`v2.0.6+` 可直接通过同源内网 HTTP 执行自动更新与强制升级），可选更新拆分为两阶段后台下载与独立非模态提醒窗口。
- **应用内企业私有 CA 信任**：服务端配置 `DSMATRIX_TLS_CA_FILE` 时，员工通过带 `#key=` 校验码的加入地址接入后自动拉取并验签 `/v1/tls-ca`，仅在客户端会话层与 Host/插件子进程信任该 CA，不修改操作系统全局信任库。

### 5. 企业知识库

- **多知识库、目录树、跨空间移动与在线预览**：支持创建部门知识库与项目知识库，维护多层目录树（新建多级目录、原地重命名、跨空间移动文档与文件夹并联动更新权限与场景包引用）、文件与文件夹拖拽上传、统一大文件安全在线预览（文本超 1 MB 截断提示、图片 20 MB、PDF 50 MB）及员工共享投稿审核；文档正文基于磁盘内容寻址存储（`knowledge-blobs/<tenant>/<sha256>`）去重保存。
- **跨空间全文检索、分片上传与按需同步**：内置 PostgreSQL GIN / SQLite FTS5 跨空间全文检索（支持 UTF-8 文本与 OpenXML/ZIP64 文档正文提取）并向 Agent 提供 `dsmatrix_kb_search`、`dsmatrix_kb_list` 与 `dsmatrix_kb_read`（含按需物化与分段读取）工具；支持大于 8 MB 文档可续传分片上传与基于权限校验的 CAS 秒传、120 秒短时票据 HTTP Range 流式下载，以及租户/空间级自动同步单文件上限（`autoSyncMaxFileBytes`），超限大文件与未订阅可选空间文档均可在侧栏或 `@` 引用中按需拉取。
- **配额、自动留存与存储卷监控**：支持为单个知识库配置独立存储配额与文档自动过期天数（`1–3650` 天，定时软删除过期文档并写入审计）；服务端通过 `statfs` 监控 `DSMATRIX_KNOWLEDGE_DIR` 所在外挂盘 / NAS 容量并在可用空间低于 10% 或 1 GB 时告警。
- **目录与单文件级 ACL、自助项目空间与同源权限管理**：权限规则通过 `path_prefix` 表达知识库、目录或单文件作用域，支持按全员、部门及子部门、成员或场景包授予只读、维护或管理（`manage`）权限；支持客户端与控制台自助创建及管理项目知识库，管理端与客户端复用同一套子目录分享人权限配置与父目录边界校验；桌面客户端通过独立 `kb-dsmatrix-*` 设备令牌执行分页增量同步与本地硬链接/CoW 去重。

### 6. 身份认证、设备会话管控与审计

- **多样化登录与防锁死**：支持飞书 / 钉钉 / 企业微信通讯录同步与扫码登录、OIDC SSO、CSV 批量导入（可生成随机初始密码与一次性分发清单）以及组织级三态密码策略（关闭 / 仅管理员应急 / 全员启用）。关闭最后一条密码应急通道前，服务端要求至少有一名活跃管理员已通过当前 SSO 配置完成真实登录验证。
- **可选三员分立治理模式**：组织开关 `three_admin_mode` 支持将管理员职责拆分为系统管理员（`sysadmin`）、安全保密管理员（`secadmin`）与安全审计员（`auditor`）三权互斥角色；特权账号禁止跨外部身份源按邮箱或属性自动认领，`admins_only` 模式下拒绝审计员与委派知识库管理员使用本地密码登录控制台。
- **并发设备与静默超时**：支持限制单成员同时在线设备数（默认 1 台，可设 `1–100` 台或不限制），超限时可选择踢出最旧设备或拒绝新设备登录；支持组织级静默超时退出（`15–1440` 分钟），仅实际交互与模型/MCP 业务请求续期，后台轮询不续期。
- **端侧凭据加固与链式审计**：每台设备持有独立访问密钥；macOS 静默校验钥匙串权限并在拒绝时阻止降级明文，非 macOS 平台默认采取 fail-closed 策略；插件策略缓存使用完整性签名保护。管理操作与端侧工具拦截记录写入防篡改链式审计日志，支持审计员只读视图、条件筛选与 CSV / 含哈希链 JSON 合规导出。

### 7. 云端工作区、自主执行节点与多平台 IM 联动

- **云端 Web 工作区、虚拟桌面与隔离浏览器池**：通过 `@dsmatrix/orchestrator`（支持 Docker 与 Kubernetes 双驱动）为员工按需拉起隔离的 `/app/:workspaceId/` 云端 Web 工作区（免装桌面端即可在浏览器使用），支持桌面对话一键转交云端执行、任务期间按需原地升档至云端虚拟桌面（`dsmatrix-virtual-desktop`）并自动续跑、闲置自动切回，以及云端隔离浏览器池（`dsmatrix-browser-pool`，内置出站防 SSRF/防泄漏代理）；遇到登录或验证码时开放受严格 CSP 与审计保护的限时 HTML5 noVNC 远程接管。
- **自主执行节点、服务账号、定时任务与远程审批**：支持按部门部署常驻无头执行节点（`dsmatrix-runner`）或将授权桌面端切换为专职执行节点（支持日常办公机 `approval-required` 保护与全局紧急停止锁存）；提供绑定责任人的服务账号、支持 7 类日程规则的组织与个人定时任务（含乐观锁冲突保护与产物自动归档知识库）、运行级双分支鉴权隔离，以及带现场截图与脱敏参数的远程工具审批和交互询问。
- **多平台 IM 长连接网关与 ChatOps**：独立隔离网关 `dsmatrix-im-gateway`（零第三方协议依赖）原生接入微信（iLink 扫码与长轮询）、企业微信智能机器人（WSS）、飞书/Lark（WebSocket）与钉钉（Stream），同时保留并增强既有 Webhook 入口；支持群聊与私聊串行队列派单、入站图片与 11 类白名单文档附件（PDF/DOCX/XLSX/PPTX/TXT 等）、多题结构化交互询问与 `/approve`、`/reject`、`/answer`、`/resume`、`/cancel` 双轨决策，所有出站内容均经完整 DLP 脱敏。

<details>
<summary>展开更多管理控制台与工作台界面截图</summary>

| 模块 | 截图 |
|---|---|
| 品牌与个性化 | ![控制台品牌与个性化实时侧边栏预览](docs/images/console-branding.png) |
| 企业工作台能力中心 | ![企业工作台统一能力中心（Skill、MCP 与插件）](docs/images/dsmatrix-workbench-plugins.png) |
| 企业工作台任务与审批 | ![企业工作台任务与审批（待审工具审批、云端工作区与运行历史）](docs/images/dsmatrix-workbench-execution.png) |
| 桌面设置（个人模式） | ![个人模式桌面设置横向分页视图](docs/images/dsmatrix-desktop-settings.png) |
| 桌面端安全防护 | ![桌面端安全防护（含独立 .env 保护与持久化信任白名单）](docs/images/dsmatrix-security.png) |
| 控制台安全防护与防泄漏 | ![控制台云端防泄漏与客户端默认安全规则](docs/images/console-security-policy.png) |
| 19 套预置场景包模板 | ![19 套企业部门与办公 IM 预置场景包模板](docs/images/console-templates.png) |
| Skill 库与内置办公包 | ![公司 Skill 库与内置办公安全核心包](docs/images/console-skills.png) |
| 开源预置 Skill 检索导入 | ![从开源预置库检索预览并一键导入 Skill](docs/images/console-preset-skills.png) |
| MCP 库与服务端代理 | ![MCP 库与服务端代理配置](docs/images/console-mcps.png) |
| MCP 用量与耗时分析 | ![MCP 调用统计与明细分析](docs/images/console-mcp-usage.png) |
| 模型与 MCP 统一额度 | ![模型与 MCP 统一额度管控](docs/images/console-quotas.png) |
| 设备与终端运行时状态 | ![已接入设备与终端 Agent 运行时状态（v2.3.0 / 内置 Python 3.12.14）](docs/images/console-devices.png) |
| 云端工作区与虚拟桌面 | ![控制台云端 Web 工作区与虚拟桌面会话管理](docs/images/console-workspaces.png) |
| 多平台 IM 长连接网关 | ![多平台 IM 机器人长连接与个人微信绑定管理](docs/images/console-im-bindings.png) |
| 自主定时任务与调度 | ![企业自主定时任务、触发周期与状态监控](docs/images/console-schedules.png) |
| 无头执行节点（Runner 池） | ![部门无头执行节点、并发上限与标签调度](docs/images/console-runners.png) |
| 企业知识库 | ![企业知识库目录树、配额与专项权限](docs/images/console-knowledge.png) |
| 客户端版本托管与升级 | ![企业客户端托管更新与强制升级策略](docs/images/console-updates.png) |
| 免登录客户端下载门户 | ![内网免登录客户端下载门户](docs/images/console-download-portal.png) |
| 成员与组织目录树 | ![成员与组织目录树管理](docs/images/console-members.png) |
| 登录与通讯录接入 | ![登录与通讯录接入及独立账号密码认证](docs/images/console-identity.png) |
| 设备并发、静默超时与三员分立 | ![单人在线设备数管控、静默超时退出与三员分立治理](docs/images/console-security.png) |
| 系统运行配置只读巡检 | ![服务端运行配置、协议版本、出站策略与执行面状态只读巡检](docs/images/console-runtime-config.png) |

</details>

---

## 企业部署与接入

管理模式支持服务端模式（推荐，启用完整控制台与网关能力）与文件模式（零服务端，通过签名的 `managed.json` 下发静态策略），完整配置见 [企业部署指南](docs/enterprise.zh.md)。

下图以 Linux x86-64 单机[离线部署](docs/enterprise.zh.md#离线部署)为例。管理员在主机上配置 HTTPS 反向代理，使用 Docker Compose 启动 DSMatrix 服务端和 PostgreSQL。

[![DSMatrix 离线部署拓扑。反向代理将请求转发到本机服务端，PostgreSQL 和文件卷分别保存业务数据和文件。](docs/images/dsmatrix-deployment.png)](docs/images/dsmatrix-deployment.png)

### 方式一：AI 原生部署（先备好文件并装客户端，再由 Harness 协助部署服务端）

针对内网环境（通常无法直连 GitHub 或外部镜像仓库），管理员可先在可联网环境下载所需文件并拷贝至本地目录，再通过 DSMatrix 个人模式驱动 Harness 读取本地文件完成部署：

1. **准备本地部署目录**：提前下载并拷贝以下文件到管理员电脑的同一文件夹（例如 `dsmatrix-deploy/`）：
   - 对应平台的 DSMatrix 桌面客户端安装包；
   - 本仓库压缩包并解压（确保包含 `docs/enterprise.zh.md`、`deploy/docker-compose.yml` 与 `deploy/.env.example`）；
   - 若内网服务器无法拉取公网镜像，提前在可联网环境导出容器镜像包并放入该目录：
     ```bash
     docker pull ghcr.io/bruc3van/dsmatrix-server:latest
     docker pull postgres:16-alpine
     docker save -o dsmatrix-server.tar ghcr.io/bruc3van/dsmatrix-server:latest
     docker save -o postgres-16-alpine.tar postgres:16-alpine
     ```
2. **安装个人端并打开部署目录**：安装 DSMatrix 客户端，先以个人身份配置可用模型接口（内网模型 API 或个人 API Key），并将上述部署目录作为工作区打开。
3. **下达部署任务**：在 DSMatrix 对话框中指示 Harness 基于当前工作区文件执行部署（部署至内网远程 Linux 服务器时，提前配置好本机到目标主机的 SSH 访问权限；涉及写入配置与执行命令时按桌面端审批提示逐项确认）：
   ```text
   请基于当前工作区目录内的文件，帮我部署 DSMatrix 私有化管理服务端（当前内网环境无需访问 GitHub）：
   1. 阅读工作区内的 docs/enterprise.zh.md、deploy/docker-compose.yml 和 deploy/.env.example；
   2. 检查目标环境（本机或指定 SSH 主机 <user@host>）的 Docker / Docker Compose 状态；若工作区包含离线镜像 .tar 文件，先传输并执行 docker load 导入，并将 docker-compose.yml 中 server 服务的 build 替换为已导入的预构建镜像；
   3. 复制 deploy/.env.example 为 deploy/.env，自动生成 32 位以上的 DSMATRIX_SERVER_SECRET、POSTGRES_PASSWORD 和 DSMATRIX_BOOTSTRAP_TOKEN，并按我指定的访问地址配置 DSMATRIX_PUBLIC_URL；
   4. 拉起 PostgreSQL 与 DSMatrix 管理服务端，验证 /healthz 与 /console/ 正常响应，最后把控制台地址、初始令牌和需要备份的密钥位置汇总给我。
   ```
4. **初始化与全员下发**：在浏览器打开 Harness 返回的 `/console/` 地址完成三步初始化，随后向全员分发客户端安装包与接入地址。管理员本机也可直接加入该组织并切换至企业模式。

### 方式二：单机评估试用（本机 Docker Desktop）

适合 IT 管理员先在 Windows / macOS 个人电脑上完整体验控制台、场景包与客户端接入流程，无需安装 Node.js 或手动配置数据库：

1. 安装并启动 [Docker Desktop](https://www.docker.com/products/docker-desktop/)。
2. 在本仓库 `deploy/` 目录准备本地试用配置并启动 PostgreSQL 与管理服务端：
   ```bash
   cd deploy
   cp .env.example .env
   # 编辑 .env，设置本地评估参数：
   #   DSMATRIX_PUBLIC_URL=http://127.0.0.1:8080
   #   DSMATRIX_SERVER_SECRET=<32位以上随机字符>
   #   POSTGRES_PASSWORD=<自定义数据库密码>
   #   DSMATRIX_BOOTSTRAP_TOKEN=<首次初始化令牌>
   #   DSMATRIX_DEV_LOGIN=1   # 可选，仅限本机评估试用免密体验，正式部署务必关闭
   docker compose up -d --build
   ```
3. 浏览器打开 `http://127.0.0.1:8080/console/` 完成控制台初始化，本机 DSMatrix 客户端即可接入体验。试用结束后可执行 `docker compose down` 停止服务。

### 方式三：生产服务器手动部署（Docker Compose + PostgreSQL）

在 Linux 服务器正式部署时，推荐使用交互式初始化脚本 `deploy/init-env.sh` 按需生成最小配置，并配合 [deploy/docker-compose.yml](deploy/docker-compose.yml) 启动（关闭 `DSMATRIX_DEV_LOGIN`，将 `DSMATRIX_PUBLIC_URL` 指向前置 HTTPS 反向代理地址，妥善备份 `DSMATRIX_SERVER_SECRET` 与 `server-data` / `postgres` 持久卷）：

```bash
cd deploy
./init-env.sh --profiles core
# 如需同时启用云端工作区、隔离浏览器、IM 长连接网关或无头执行节点，可按需组合：
#   ./init-env.sh --profiles core,web,browser,im,runner
docker compose up -d --build
```

说明：
- [deploy/docker-compose.yml](deploy/docker-compose.yml) 默认启动核心 `server` 与 `postgres` 服务，按需通过 `--profile web`、`--profile browser`、`--profile im`、`--profile runner` 启用云端工作区编排器、隔离浏览器池、IM 长连接网关与无头执行节点；健康检查端点为 `/healthz`。
- 若希望直接使用预构建双架构镜像（`linux/amd64` + `linux/arm64`），可在 `deploy/.env` 中配置 `DSMATRIX_IMAGE_PREFIX=ghcr.io/bruc3van/` 与 `DSMATRIX_IMAGE_TAG=<版本号>` 后直接拉取启动：
  ```bash
  docker compose pull && docker compose up -d --no-build
  ```
- 面向纯内网离线部署提供 `scripts/package-offline-server.sh --profiles core|web|runner|browser|im|all <版本号> <输出目录>` 按需导出离线镜像与编排包；面向 Kubernetes 集群提供 `deploy/k8s/` 全套命名空间、RBAC、工作负载与 `NetworkPolicy` 清单。
- 自 `2.3.0` 起，全部服务端与执行面容器镜像统一以固定非 root 用户 `10001:10001` 运行；使用官方 Compose 文件从 `<= console-v2.2.0`（或 `<= console-v2.3.0-rc.7`）原地升级时，`server-data-init` / `runner-data-init` 初始化容器会自动完成存量卷属主迁移（自定义部署与外挂 NAS 迁移命令见 [企业部署指南](docs/enterprise.zh.md#2x-版本间升级与回滚说明)）。
- 如需免 Docker 直接从源码调试（内置 SQLite，仅限本地开发演示），请参考 [企业部署指南](docs/enterprise.zh.md#部署)。

### 上线流程

1. **初始化控制台**：访问 `http://<服务端地址>:<端口>/console/`（本地默认 `http://127.0.0.1:8080/console/`），按三步向导接入飞书 / 钉钉 / 企业微信 / OIDC 或启用账号密码登录，并创建正式管理员。完成首次正式登录后，初始令牌自动失效。
2. **配置资源与策略**：在「模型库 / MCP 库」接入上游，在「Skill 库」启用内置办公文档 Skill，在「场景包 → 模板」初始化各部门策略，并按需配置品牌、设备并发上限、静默超时与托管更新源。
3. **员工接入使用**：向终端下发 `enrollment.json` 或分发加入地址与公钥指纹。员工打开客户端完成登录并返回，企业工作台与对应岗位策略立即生效。

---

## 开源社区硬件版（预售）

希望免去服务器采购、Linux 环境准备与离线打包环节，直接实现现场快速落地的组织，可选择预装 DSMatrix 的紧凑型私有化管理盒 **DSMatrix Box 开源社区硬件版**：

<img src="docs/images/dsmatrix-box-hero.jpg" alt="DSMatrix Box 开源社区硬件版概念渲染图" width="680" />

- **预售定价**：**¥6,999 / 台**（首批限量预售，确认订单后 15 天内完成预装测试并打包发货）。
- **包含完整开源能力**：精选全新商业级迷你主机硬件，预装 DSMatrix 开源版所有功能（网关 DLP 与端侧安全护栏、模型与 MCP 代理、四级额度、企业知识库、19 套场景模板、74 个离线 Skill、三员分立与链式审计），单一组织保留品牌标识内部使用不限人数，无按人头年费。
- **到场配网即用**：预装精简 Linux Server、PostgreSQL、全平台桌面端安装包与离线 Python 运行时；接入电源与企业内网、配置内网地址（提供 1 对 1 远程首配协助）后，全员打开内置免登录下载门户 `/download` 即可直接安装接入。
- **核心硬件基线**：紧凑型低功耗静音迷你主机，x86_64 多核处理器（4 核及以上，支持 AVX2）、16GB 内存、512GB / 1TB NVMe SSD（支持扩容或选配双盘位）及千兆/2.5GbE 有线网口；硬件享原厂质保（配图为概念示意渲染图，下单前确认具体机型）。

查看多视角产品渲染图、完整规格表与首批预售预约说明：[DSMatrix Box 开源社区硬件版（官网预售页）](https://dsmatrix.app/box/)

---

## 下载安装与个人使用

从 [GitHub Releases](https://github.com/bruc3van/dsmatrix/releases) 下载对应平台安装包（已内置固定版本官方 `@deepseek-ai/dsh` 运行时，首次启动无需联网执行 `npm install`）：

| 系统与架构 | 安装包后缀 | 首次打开说明 |
|---|---|---|
| macOS（Apple Silicon M 系列） | `mac-arm64.dmg` | 当前未完成 Apple 公证：拖入「应用程序」打开后，在 **系统设置 → 隐私与安全性** 点击 **仍要打开**；若提示已损坏可运行 `xattr -dr com.apple.quarantine "/Applications/DSMatrix.app"` |
| macOS（Intel） | `mac-x64.dmg` | 同上 |
| Windows（64 位 Intel/AMD） | `win-x64.exe` | 在 Microsoft Defender SmartScreen 点击 **更多信息 → 仍要运行** |
| Linux（64 位 Intel/AMD） | `linux-x86_64.AppImage` | 见 [使用指南 · Linux x64 安装](docs/user-guide.zh.md#linux-x64-安装) |
| Ubuntu 24.04（64 位安装版） | `linux-amd64.deb` | 见 [使用指南 · Linux x64 安装](docs/user-guide.zh.md#linux-x64-安装) |

![DSMatrix 个人桌面客户端](docs/images/dsmatrix-home.png)

在无企业配置的设备上，安装包直接作为个人桌面客户端运行：
- 首次启动填入 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) API Key（或连接本机 / 自定义服务地址）并选择工作区目录即可开始会话。
- 关闭窗口后在系统托盘 / 菜单栏持续运行；应用内自动更新通过 `dsmatrix-latest.json` 校验 HTTPS、域名白名单、签名延续性与 SHA-256。
- 首次启动默认添加精选插件索引订阅（`https://dsh-market-pro.com/index.json`，不自动安装插件）并内置 [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro) 管理插件、Skill 与精选 MCP。

> [!NOTE]
> **从旧版 DSH Desktop Pro（`0.13.x` / `console-v1.x`）升级属于破坏性变更**：DSMatrix 使用独立应用标识、环境变量前缀（`DSMATRIX_*`）与数据目录（`~/.dsmatrix`），与旧版并行安装且不自动覆盖。
> - **个人用户**：安装 DSMatrix 后，在「桌面设置 → 常规与网络 → 个人数据」执行 **同步旧版数据**，确认无误后再卸载旧版。
> - **企业部署**：请先备份数据库与 `/data` 卷，按 [企业部署指南 · 存量部署升级](docs/enterprise.zh.md#存量部署升级从旧版-dsh-desktop-pro-迁移至-dsmatrix) 调整环境变量并在服务端容器内运行一次性迁移脚本：
>   ```bash
>   docker compose -f deploy/docker-compose.yml run --rm server node src/migrate-legacy.ts
>   ```

---

## 前提条件与已知限制

在评估或生产上线前，请关注以下系统边界（完整说明见 [企业部署指南 · 已知限制](docs/enterprise.zh.md#已知限制)）：

- **发布与升级顺序**：桌面客户端（`v*`）与管理服务端（`console-v*`）独立发布，变更记录分别见 [客户端更新日志](CHANGELOG.md) 与 [控制台与管理服务端更新日志](apps/console/CHANGELOG.md)。跨版本升级时应先升级管理服务端及配套执行面镜像，再升级桌面客户端（例如 `2.3.0` 将协议演进至 `PROTOCOL_VERSION = 20`、新增 `Migration 36–47` 并将容器固定为非 root `UID 10001:10001`，均要求服务端先行升级）。生产部署请使用正式 Release 标签版本。
- **离职生效延迟**：在控制台手动停用成员时密钥与会话立即失效；通过飞书 / 钉钉 / 企业微信通讯录同步感知的离职，受同步周期（默认 15 分钟）约束，实时事件推送尚未接入。一人多部门时仅取主部门。
- **工具禁用边界**：`run_code` 无法从模型工具列表移除，由端侧在调用时拦截并上报；若场景包禁用了 `bash` / `pwsh` 等终端工具，Agent 将无法执行 Python 脚本（与是否配置离线 Python 运行时无关）。
- **离线 Python 运行时范围**：全四平台桌面安装包均已内置扩展 `primary-runtime`（`Python 3.12.14`、`Node 24.22.3` 及办公库），但桌面端未内置 LibreOffice（`soffice`）与 Poppler（`pdftoppm`），Excel 公式重算、PPT 缩略图与 Word 接受修订功能需宿主机另行安装或改由云端工作区/Runner 执行；内置运行时位于安装包与应用目录，属于环境一致性软管控。
- **额度与计费精度**：额度按已完成请求计入，高并发瞬间请求可能略微超出阈值；控制台费用基于目录单价估算，最终结算以上游账单为准。
- **多实例与基础设施**：正式部署仅支持 PostgreSQL，并需在前面配置 HTTPS 反向代理；多实例部署已支持 PostgreSQL 咨询锁、`LISTEN/NOTIFY` 修订广播与跨实例设备证明防重放（若使用 PgBouncer 须避开事务池模式以保持会话级咨询锁与监听可用）。

---

## 文档与支持

### 文档索引

- [企业部署指南](docs/enterprise.zh.md)：文件模式、Docker Compose / Kubernetes 部署、身份源对接、模型/MCP 网关、执行平面、离线运行时分发、旧版迁移与排错。
- [环境变量参考手册](docs/environment-variables.zh.md)：管理服务端、编排器、浏览器池、IM 网关、Runner、Compose 与桌面客户端全部公开环境变量与默认值对照（控制台「系统 → 运行配置」提供在线只读核对）。
- [企业内网安全扫描与合规说明](docs/security-compliance.zh.md)：安全基线、出站 SSRF 策略（`DSMATRIX_OUTBOUND_POLICY` / `DSMATRIX_ALLOWED_PRIVATE_HOSTS`）、容器沙箱选型与 DAST/SAST/EDR 复核说明。
- [个人使用指南](docs/user-guide.zh.md)：连接方式、数据目录、Linux 安装、安全护栏、后台运行、内置环境与预置订阅。
- [客户端更新日志](CHANGELOG.md) · [控制台与管理服务端更新日志](apps/console/CHANGELOG.md)
- [全栈架构总览](docs/architecture.zh.md) · [桌面客户端架构](docs/desktop-client-architecture.zh.md) · [开发指南](docs/development.zh.md) · [架构决策记录（ADR）](docs/adr) · [路线图](docs/roadmap.md) · [参与贡献](CONTRIBUTING.md)

### 常见问题

- **没有飞书、钉钉、企业微信或 OIDC，能否部署企业版？**  
  可以。仅配置 `DSMATRIX_BOOTSTRAP_TOKEN` 启动服务端，在控制台「成员与身份 → 登录与通讯录」开启「账号密码登录」（支持仅管理员应急或全员启用），即可在纯内网独立运行，支持强密码规则、连续 5 次错误锁定 15 分钟与首次登录强制改密。
- **企业模式会读取或修改个人数据吗？**  
  不会。企业模式使用独立目录 `~/.dsmatrix/enterprise/dsh`，与个人目录 `~/.dsmatrix/dsh` 及官方 `~/.dsh` 隔离。在组织允许切回个人模式时，原有个人会话与插件保持原样。
- **如何参与项目贡献？**  
  项目鼓励通过提交 [GitHub Issue](https://github.com/bruc3van/dsmatrix/issues) 参与贡献，包括缺陷报告、功能建议、私有化部署问题与真实岗位使用场景反馈，由维护者统一设计并实现；详见 [参与贡献](CONTRIBUTING.md)。
- **如何咨询商业授权与付费支持？**  
  DSMatrix 采用 [DSMatrix 开源许可证](LICENSE)（[中文版](LICENSE.zh.md)，基于 Apache-2.0 附加商业条款）：个人模式与单一组织保留 DSMatrix 品牌标识的内部私有化部署免费且不限人数。如需品牌/Logo/徽标白标替换授权、多租户或 OEM 授权、按需商业模块，或私有化部署协助、升级与故障响应等付费支持服务，请发送邮件至 [brucevan@foxmail.com](mailto:brucevan@foxmail.com) 联系（具体范围、价格与响应时限以实际约定为准）。

### 交流群与联系

- 微信交流群：见文首 [社区交流群](#社区交流群) 二维码。
- 问题反馈与建议：提交 [GitHub Issue](https://github.com/bruc3van/dsmatrix/issues)。
- 邮件联系：[brucevan@foxmail.com](mailto:brucevan@foxmail.com)。

### 相关项目与许可证

- [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)：官方 `dsh` 运行时与 Web UI 上游项目。
- [DSH Market Pro](https://github.com/bruc3van/dsh-market-pro)：随客户端内置的插件、Skill 与精选 MCP 市场。
- [awesome-dsh-plugin-pro](https://github.com/bruc3van/awesome-dsh-plugin-pro)：个人模式预置插件索引的数据来源。

本项目以 [DSMatrix 开源许可证](LICENSE)（[中文版](LICENSE.zh.md)，基于 Apache-2.0 附加商业条款）开源。本许可证适用于本仓库维护的代码与素材；内置 `@deepseek-ai/dsh` 运行时及第三方组件遵循各自许可证，相关名称和标识归各自权利人所有。
