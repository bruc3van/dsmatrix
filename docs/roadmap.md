# DSMatrix（DS矩阵）产品与架构路线图

- 当前基线：已正式发布 `v2.3.0` / `console-v2.3.0`（`PROTOCOL_VERSION = 20`，`Migration 47`，上游子模块锁定 `dsh-v0.4.0-rc.2`）
- 关联文档：[桌面客户端架构](desktop-client-architecture.zh.md)、[统一执行节点、Web 工作台与自主任务调度技术设计](unified-execution-and-automation-design.md)、[企业安全护栏与网关防泄漏技术设计](security-guardrails-design.md)、[企业知识库模块技术设计](enterprise-knowledge-base-design.md)、[AI-Native 控制面、变更集治理与控制台原生配置整栏技术方案](ai-native-control-plane-design-2027-01-01.md)、[用户需求记录（2026-12-18）](user-requirements-2026-12-18.md)

---

## 一、已交付基线（至 v2.3.0）

- **统一桌面底座与双模式隔离**：基于官方 `upstream/deepseek-harness`（`dsh-v0.4.0-rc.2`）桌面外壳与 7 份受控最小补丁，支持单安装包个人模式与企业模式隔离运行，个人模式支持本地安全护栏单会话临时放行，企业模式默认启用内置 Python 运行时并支持本地优先共存。
- **企业身份治理与网关硬管控**：支持飞书、钉钉、企业微信、OIDC SSO 与账密认证，内置模型网关与远程 MCP 代理网关、入出站硬 DLP 脱敏/阻断、周期配额与并发限流、三员分立权限及租户级哈希链审计；全链路容器镜像统一固定非 root `10001:10001`。
- **高可用存储与端侧安全护栏**：支持 PostgreSQL 多实例咨询锁、修订广播与设备证明防重放；内置工具能力域、敏感路径读取防护、命令风险分类与外连域名检查，支持桌面操控（CUA）三态策略。
- **企业知识库一体化**：支持部门/项目空间与目录级权限、自助项目空间管理、跨空间移动、可续传分片上传与 CAS 秒传、自动同步单文件上限与按需 `@` 物化、短时票据流式下载、硬链接/CoW 去重与分页增量同步、PostgreSQL GIN / SQLite FTS5 跨空间全文检索及 `dsmatrix_kb_search` / `dsmatrix_kb_list` / `dsmatrix_kb_read` 工具。
- **统一执行节点、云端工作区、自主调度与多平台 IM 网关**：交付 `@dsmatrix/runtime-reconciler`、服务账号与部门私有 Runner 池（`dsmatrix-runner`）、桌面专职执行节点与急停锁存、7 类日程定时任务与产物归档、`@dsmatrix/orchestrator`（Docker + Kubernetes 双驱动）、`/app/:workspaceId/` 云端 Web 工作区（`dsmatrix-web`）、云端虚拟桌面（`dsmatrix-virtual-desktop`）与限时 HTML5 noVNC 接管、云端隔离浏览器池（`dsmatrix-browser-pool`）、独立多平台 IM 长连接网关（`dsmatrix-im-gateway`，支持微信 iLink、企微 AI Bot、飞书/Lark 与钉钉，含串行队列、入站图片与白名单文档附件、交互询问与全动作短码审批），以及 TypeScript + `esbuild` 管理控制台。

---

## 二、近期推进（P1）

### 1. 企业安全护栏（阶段二）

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
