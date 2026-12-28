# DSMatrix（DS矩阵）产品与架构路线图

- 当前基线：`v2.2.0` / `console-v2.2.0`（`PROTOCOL_VERSION = 13`，`Migration 35`，上游子模块锁定 `dsh-v0.3.0-rc.5`）
- 关联文档：[桌面客户端架构](desktop-client-architecture.zh.md)、[统一执行节点、Web 工作台与自主任务调度技术设计](unified-execution-and-automation-design.md)、[企业安全护栏与网关防泄漏技术设计](security-guardrails-design.md)、[企业知识库模块技术设计](enterprise-knowledge-base-design.md)、[用户需求记录（2026-12-18）](user-requirements-2026-12-18.md)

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

---

## 四、持续工程治理（P3）

- **技术债基线清零**：分批消除 [empty-catch.baseline.json](../scripts/empty-catch.baseline.json) 与 [no-unknown-casts.baseline.json](../scripts/no-unknown-casts.baseline.json) 中的历史存量项并持续执行 `--prune` 收紧。
- **旧版过渡代码退役**：待存量 `0.13.x` / `1.x`（原 `dsh-desktop-pro`）完成升级窗口后，有序移除 [apps/server/src/migrate-legacy.ts](../apps/server/src/migrate-legacy.ts)、[scripts/write-legacy-update-feed.mjs](../scripts/write-legacy-update-feed.mjs) 及桌面旧版导入兼容模块。
- **上游版本跟进与能力吸收**：跟随 `upstream/deepseek-harness` 稳定发布升级子模块，持续审计并回收可由上游原生能力替代的扩展逻辑，维持 7 份最小补丁预算约束。
