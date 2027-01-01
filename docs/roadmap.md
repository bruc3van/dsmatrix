# DSMatrix（DS矩阵）产品与架构路线图

- 当前基线：已正式发布 `v2.2.0` / `console-v2.2.0`；当前开发主干 `v2.3.0-rc.14` / `console-v2.3.0-rc.14`（`PROTOCOL_VERSION = 20`，`Migration 47`，上游子模块锁定 `dsh-v0.3.0-rc.5`）
- 关联文档：[桌面客户端架构](desktop-client-architecture.zh.md)、[统一执行节点、Web 工作台与自主任务调度技术设计](unified-execution-and-automation-design.md)、[企业安全护栏与网关防泄漏技术设计](security-guardrails-design.md)、[企业知识库模块技术设计](enterprise-knowledge-base-design.md)、[AI-Native 控制面、变更集治理与控制台原生配置整栏技术方案](ai-native-control-plane-design-2027-01-01.md)、[用户需求记录（2026-12-18）](user-requirements-2026-12-18.md)

---

## 一、已交付基线（至 v2.2.0）

- **统一桌面底座与双模式隔离**：基于官方 `upstream/deepseek-harness` 桌面外壳与 7 份受控最小补丁，支持单安装包个人模式与企业模式隔离运行。
- **企业身份治理与网关硬管控**：支持飞书、钉钉、企业微信、OIDC SSO 与账密认证，内置模型网关与远程 MCP 代理网关、入出站硬 DLP 脱敏/阻断、周期配额与并发限流、三员分立权限及租户级哈希链审计。
- **高可用存储与端侧安全护栏**：支持 PostgreSQL 多实例咨询锁、修订广播与设备证明防重放；内置工具能力域、敏感路径读取防护、命令风险分类与外连域名检查。
- **企业知识库一体化**：支持空间与目录级权限、员工投稿审核、硬链接/CoW 去重与分页增量同步、PostgreSQL GIN / SQLite FTS5 跨空间全文检索及 `dsmatrix_kb_search` / `dsmatrix_kb_read` 工具。

---

## 二、近期推进（P1）

### 1. 统一执行节点、Web 工作台与自主任务调度（阶段零至阶段三已完成主体与工程收尾）

对应设计见 [unified-execution-and-automation-design.md](unified-execution-and-automation-design.md)（协议演进 `PROTOCOL_VERSION = 14–16`，数据库演进 `Migration 36–38`）：

- **已完成**：
  - **阶段零（0.1 / 0.2）**：抽离纯 Node 对账包 `packages/runtime-reconciler`；`apps/console` 迁移至 TypeScript + `esbuild` 编译链路。
  - **阶段一（`PROTOCOL_VERSION = 14`、`Migration 36`）**：服务账号全路径隔离、部门私有 Runner 池、定时任务与运行级双分支鉴权、独立产物 CAS、`@dsmatrix/runner`、`@dsmatrix/plugin-enterprise-host`（`telemetry`）与 `deploy/Dockerfile.runner`。
  - **阶段二（`PROTOCOL_VERSION = 15`、`Migration 37`）**：设备码登录与无桌面服务器 Web CLI、`packages/orchestrator`（Docker + Kubernetes 双驱动）、`deploy/k8s/` 部署清单、`/app/:workspaceId/*` 反向代理与唤醒过渡页、`scheduleSync` 与跨端 `user_preferences`/`session_catalog` 同步。
  - **阶段三（`PROTOCOL_VERSION = 16–18`、`Migration 38–40`）**：`deploy/Dockerfile.virtual-desktop`、限时鉴权远程接管、桌面客户端专职执行节点模式与紧急停止热键、`remoteApproval` + `request_human_takeover`、工作台「执行与审批」页、企业 IM Webhook 路由与按 `notify_policy` 的终态异步回推、项目知识空间自助管理、云端工作区原地升级与 `dsmatrix-browser-pool` 云端隔离浏览器服务，以及 6 份容器镜像的 CI/Release 流水线与冒烟脚本。
  - **主干增量演进（`PROTOCOL_VERSION = 19–20`、`Migration 41–47`）**：解耦 IM 调度网关（微信 iLink、企微 AI Bot、飞书与钉钉扫码/长连接）、知识库分片上传与自动同步单文件限额、工作区卷回收状态跟踪及任务输入附件持久化。
- **待随发版推进**：打标发布前在 `v*` / `console-v*` 正式流程汇总 `[Unreleased]` 变更日志，并评估同步官网（`dsmatrix-web`）部署与特性说明。

### 2. 企业安全护栏（阶段二）

详见 [security-guardrails-design.md](security-guardrails-design.md) 阶段二演进范围：

- 基于独立审查模型的语义行为审查与工具返回间接提示词注入检测；
- 传输层连接绑定 SSRF 防护（自定义 `undici` `connect.lookup`）；
- 完整 Shell AST 语法分析；
- 客户端本地历史审计检索界面与控制台细粒度自定义规则编辑器。

---

## 三、中期规划（P2）

### 1. 企业知识库增强

- **目录级维护权限下发至客户端 UI**：在协议层为 `ManagedKnowledgeSpace` 补充可选 `maintainPrefixes` / `readPrefixes` 字段（见 [目录级权限实施计划](archive/enterprise-knowledge-base-folder-permissions-plan.md) 第 4.2 节），使客户端在交互层直接感知上传与删除权限边界。
- **多格式文档解析与混合检索**：补充扫描件/图片 OCR、复杂表格版式解析与分块能力，并探索向量与关键词混合检索及结果溯源。

### 2. 多租户治理与信创适配

基于 [user-requirements-2026-12-18.md](user-requirements-2026-12-18.md) 第 1 节需求开展独立技术方案设计与落地：

- **服务端多租户运营**：依托现有全表 `tenant_id` 数据隔离基础（[ADR-0005](adr/0005-portable-storage-tenant-id.md)），建设租户级套餐配置、模型授权、终端席位上限、租户独立品牌与管理后台。
- **集团多部门品牌定制**：支持按组织架构/部门自定义客户端展示名称与视觉识别。
- **信创生态适配**：推进国产化操作系统与国产数据库方言适配。

### 3. AI-Native 控制面与控制台原生配置整栏

对应设计见 [ai-native-control-plane-design-2027-01-01.md](ai-native-control-plane-design-2027-01-01.md) 与 [ADR-0011](adr/0011-ai-native-control-plane-and-console-copilot.md)（阶段一保持 `PROTOCOL_VERSION = 20` 并新增 `Migration 48`；阶段二演进至 `PROTOCOL_VERSION = 21` 并新增 `Migration 49`）：

- **阶段一（单机与集群同构即刻闭环）**：沉淀 `Admin Action Facade`（`*InTx` 纯 SQL 原语与 `postCommitEffects`）与持久化声明式 `ChangeSet` 状态机（`ConfigSnapshotReader` 无锁仿真、混合乐观锁、分级回滚、`dual_role` 双签、分主体 `step_up_token`、`admin_copilot_usage` 独立计量与哈希链审计）；随镜像构建离线产品知识包（`product-kb.json`）并接入 `admin_search_docs`/`admin_read_doc` 与 `check:product-kb` 持续保鲜 CI 门禁；上线管理控制台右侧纯净原生整栏（独立样式表 `copilot.css`、路由直达芯片、兼容 `direct`/`litellm`/`none` 三网关模式）、前置 DLP 预检与基于 RFC 6902 `/diff` 的独立只读预览视图。
- **阶段二（端侧原生插件、全域覆盖、文档保鲜与外部标准 MCP）**：通过 `PROTOCOL_VERSION = 21` 门控交付双端插件 `@dsmatrix/plugin-admin-copilot`（原生 `ctx.tools` 经 POSIX UDS `UserControlBridge` + `tool.call.toolview` 跳转兜底），补齐全量 18 类配置域，新增模块化双语 `docs/product-guide/` 与 `watched_sources` PR 鲜度联动，新增 `Migration 49` 隔离 `session.kind = 'mcp_oauth'` 开放外部 OAuth 2.1 + PKCE `/v1/admin-mcp`（含 `dsmatrix://admin/docs/{docId}` Resource），并打通 `im-gateway` 待签批只读提醒。
- **阶段三（运维智能化、灰度编排与知识缺口闭环）**：上线变更集定向灰度分批下发、配置漂移与安全基线定期巡检、变更集模板复用，以及产品答疑匿名未解答缺口反馈统计。

---

## 四、持续工程治理（P3）

- **技术债基线清零**：分批消除 [empty-catch.baseline.json](../scripts/empty-catch.baseline.json) 与 [no-unknown-casts.baseline.json](../scripts/no-unknown-casts.baseline.json) 中的历史存量项并持续执行 `--prune` 收紧。
- **旧版过渡代码退役**：待存量 `0.13.x` / `1.x`（原 `dsh-desktop-pro`）完成升级窗口后，有序移除 [apps/server/src/migrate-legacy.ts](../apps/server/src/migrate-legacy.ts)、[scripts/write-legacy-update-feed.mjs](../scripts/write-legacy-update-feed.mjs) 及桌面旧版导入兼容模块。
- **上游版本跟进与能力吸收**：跟随 `upstream/deepseek-harness` 稳定发布升级子模块，持续审计并回收可由上游原生能力替代的扩展逻辑，维持 7 份最小补丁预算约束。
